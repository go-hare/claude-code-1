import { getActiveTimeCounter as getActiveTimeCounterImpl } from '../bootstrap/state.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'
import { AwakeActiveTimeTracker } from './telemetry/events.js'

type ActivityManagerOptions = {
  getNow?: () => number
  getActiveTimeCounter?: typeof getActiveTimeCounterImpl
}

type ActivityManagerHostState = {
  instance: ActivityManager | null
}

const activityManagerHostSlot = new HostSlot<ActivityManagerHostState>(() => ({
  instance: null,
}))

function getActivityManagerHostState(): ActivityManagerHostState {
  return activityManagerHostSlot.of(getBootstrapSessionHost())
}

/**
 * ActivityManager handles generic activity tracking for both user and CLI operations.
 * It automatically deduplicates overlapping activities and provides separate metrics
 * for user vs CLI active time.
 */
export class ActivityManager {
  private activeOperations = new Set<string>()

  private lastUserActivityTime: number = 0 // Start with 0 to indicate no activity yet

  private isCLIActive: boolean = false

  private readonly USER_ACTIVITY_TIMEOUT_MS = 5000 // 5 seconds

  private readonly getNow: () => number
  private readonly getActiveTimeCounter: typeof getActiveTimeCounterImpl
  private readonly cliAwakeTracker: AwakeActiveTimeTracker

  constructor(options?: ActivityManagerOptions) {
    this.getNow = options?.getNow ?? (() => Date.now())
    this.getActiveTimeCounter =
      options?.getActiveTimeCounter ?? getActiveTimeCounterImpl
    // Official 2.1.345 (#335): track awake/monotonic elapsed time alongside
    // wall clock so OS sleep gaps are excluded from OTel active_time.
    // When tests inject a custom `getNow`, mirror it onto the monotonic clock
    // so deterministic fake-clock tests behave identically.
    this.cliAwakeTracker = new AwakeActiveTimeTracker({
      nowWall: this.getNow,
      ...(options?.getNow
        ? { nowMono: () => BigInt(Math.round(this.getNow() * 1_000_000)) }
        : {}),
    })
  }

  static getInstance(): ActivityManager {
    const slot = getActivityManagerHostState()
    if (!slot.instance) {
      slot.instance = new ActivityManager()
    }
    return slot.instance
  }

  /**
   * Reset the singleton instance (for testing purposes)
   */
  static resetInstance(): void {
    getActivityManagerHostState().instance = null
  }

  /**
   * Create a new instance with custom options (for testing purposes)
   */
  static createInstance(options?: ActivityManagerOptions): ActivityManager {
    const slot = getActivityManagerHostState()
    slot.instance = new ActivityManager(options)
    return slot.instance
  }

  /**
   * Called when user interacts with the CLI (typing, commands, etc.)
   */
  recordUserActivity(): void {
    // Don't record user time if CLI is active (CLI takes precedence)
    if (!this.isCLIActive && this.lastUserActivityTime !== 0) {
      const now = this.getNow()
      const timeSinceLastActivity = (now - this.lastUserActivityTime) / 1000

      if (timeSinceLastActivity > 0) {
        const activeTimeCounter = this.getActiveTimeCounter()
        if (activeTimeCounter) {
          const timeoutSeconds = this.USER_ACTIVITY_TIMEOUT_MS / 1000

          // Only record time if within the timeout window
          if (timeSinceLastActivity < timeoutSeconds) {
            activeTimeCounter.add(timeSinceLastActivity, { type: 'user' })
          }
        }
      }
    }

    // Update the last user activity timestamp
    this.lastUserActivityTime = this.getNow()
  }

  /**
   * Starts tracking CLI activity (tool execution, AI response, etc.)
   */
  startCLIActivity(operationId: string): void {
    // If operation already exists, it likely means the previous one didn't clean up
    // properly (e.g., component crashed/unmounted without calling end). Force cleanup
    // to avoid overestimating time - better to underestimate than overestimate.
    if (this.activeOperations.has(operationId)) {
      this.endCLIActivity(operationId)
    }

    const wasEmpty = this.activeOperations.size === 0
    this.activeOperations.add(operationId)

    if (wasEmpty) {
      this.isCLIActive = true
      this.cliAwakeTracker.sampleAndReset()
    }
  }

  /**
   * Stops tracking CLI activity
   */
  endCLIActivity(operationId: string): void {
    this.activeOperations.delete(operationId)

    if (this.activeOperations.size === 0) {
      // Last operation ended - CLI becoming inactive
      // Record the awake CLI time (excluding OS sleep) before switching to inactive
      const awakeSample = this.cliAwakeTracker.sampleAndReset()
      const timeSinceLastRecord = awakeSample.awakeElapsedMs / 1000

      if (timeSinceLastRecord > 0) {
        const activeTimeCounter = this.getActiveTimeCounter()
        if (activeTimeCounter) {
          activeTimeCounter.add(timeSinceLastRecord, { type: 'cli' })
        }
      }

      this.isCLIActive = false
    }
  }

  /**
   * Convenience method to track an async operation automatically (mainly for testing/debugging)
   */
  async trackOperation<T>(
    operationId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    this.startCLIActivity(operationId)
    try {
      return await fn()
    } finally {
      this.endCLIActivity(operationId)
    }
  }

  /**
   * Gets current activity states (mainly for testing/debugging)
   */
  getActivityStates(): {
    isUserActive: boolean
    isCLIActive: boolean
    activeOperationCount: number
  } {
    const now = this.getNow()
    const timeSinceUserActivity = (now - this.lastUserActivityTime) / 1000
    const isUserActive =
      timeSinceUserActivity < this.USER_ACTIVITY_TIMEOUT_MS / 1000

    return {
      isUserActive,
      isCLIActive: this.isCLIActive,
      activeOperationCount: this.activeOperations.size,
    }
  }
}

// Export per-host singleton proxy delegating to the active SessionHost's instance
export const activityManager: ActivityManager = new Proxy(
  new ActivityManager(),
  {
    get(_target, prop, _receiver) {
      const current = ActivityManager.getInstance()
      const value = Reflect.get(current, prop, current)
      return typeof value === 'function' ? value.bind(current) : value
    },
    set(_target, prop, value, _receiver) {
      const current = ActivityManager.getInstance()
      return Reflect.set(current, prop, value, current)
    },
    has(_target, prop) {
      return Reflect.has(ActivityManager.getInstance(), prop)
    },
    ownKeys() {
      return Reflect.ownKeys(ActivityManager.getInstance())
    },
    getOwnPropertyDescriptor(_target, prop) {
      return Reflect.getOwnPropertyDescriptor(
        ActivityManager.getInstance(),
        prop,
      )
    },
  },
)

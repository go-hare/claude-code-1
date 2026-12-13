import type { McpTaskState } from '../../tasks/McpTask/McpTask.js'

export function isMcpTask(task: unknown): task is McpTaskState {
  return (
    typeof task === 'object' &&
    task !== null &&
    'type' in task &&
    task.type === 'mcp_task'
  )
}

const MCP_TASK_ANSWER_GRACE_MS = 5_000
const deferredTaskElicitations = new WeakSet<object>()

/** Official `L2i` — mark an elicitation params object as answerable later. */
export function markDeferredTaskElicitation(params: object): void {
  deferredTaskElicitations.add(params)
}

/** Official `H2i` — check whether an elicitation params object uses "answer later". */
export function isDeferredTaskElicitation(params: unknown): boolean {
  return (
    typeof params === 'object' &&
    params !== null &&
    deferredTaskElicitations.has(params)
  )
}

/**
 * Official `rHn` (#2367) — sentinel returned when the user presses Esc on a
 * background MCP task's question. Nothing is sent to the server; the task
 * controller puts the question aside (`putAside`) so Enter in `/tasks` reopens
 * it.
 */
export const MCP_TASK_DEFERRED_CANCEL = Object.freeze({
  action: 'cancel' as const,
})

export type McpTaskQuestionSurfaceState = 'asking' | 'off_screen' | undefined

/**
 * Official `oys` (#2307 / #2367) — manages a background MCP task's question
 * lifecycle across `asking`, `off_screen` (Esc → "answer later"), and reopen
 * via Enter in `/tasks`.
 */
export class McpTaskQuestionController {
  #state: McpTaskQuestionSurfaceState = undefined
  #lastAnsweredAt = 0
  #reopenPending = false
  #held = false
  #putAsideKeys = new Set<string>()
  #wakeController = new AbortController()
  #onStateChange: (
    openFn: (() => void) | undefined,
    state: McpTaskQuestionSurfaceState,
  ) => void

  constructor(
    onStateChange: (
      openFn: (() => void) | undefined,
      state: McpTaskQuestionSurfaceState,
    ) => void,
  ) {
    this.#onStateChange = onStateChange
  }

  get state(): McpTaskQuestionSurfaceState {
    return this.#state
  }

  set(state: McpTaskQuestionSurfaceState): void {
    if (state !== this.#state) {
      this.#state = state
      this.#onStateChange(state === 'off_screen' ? this.open : undefined, state)
    }
  }

  open = (): void => {
    if (this.#state === 'off_screen' && !this.#reopenPending) {
      this.#reopenPending = true
      this.#wakeController.abort()
    }
  }

  takeOpen(): boolean {
    const pending = this.#reopenPending
    this.#reopenPending = false
    if (pending) {
      this.#held = false
      this.#putAsideKeys.clear()
    }
    return pending
  }

  putAside(requestKey: string): void {
    this.#held = true
    this.#putAsideKeys.add(requestKey)
    this.set('off_screen')
  }

  updateHold(activeKeys: readonly string[]): boolean {
    this.#held =
      activeKeys.length > 0 &&
      (this.#held || activeKeys.some(k => this.#putAsideKeys.has(k)))
    return this.#held
  }

  answered(now: number = Date.now()): void {
    this.#lastAnsweredAt = now
  }

  graceLeftMs(now: number = Date.now()): number {
    return this.#lastAnsweredAt + MCP_TASK_ANSWER_GRACE_MS - now
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    const signals = signal
      ? [signal, this.#wakeController.signal]
      : [this.#wakeController.signal]
    const combined = AbortSignal.any(signals)
    if (!combined.aborted) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => {
          combined.removeEventListener('abort', onAbort)
          resolve()
        }, ms)
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        combined.addEventListener('abort', onAbort, { once: true })
      })
    }
    if (this.#wakeController.signal.aborted) {
      this.#wakeController = new AbortController()
    }
  }
}

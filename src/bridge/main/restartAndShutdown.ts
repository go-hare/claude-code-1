import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { logForDebugging } from '../../utils/debug.js'
import { logForDiagnosticsNoPII } from '../../utils/diagLogs.js'
import { errorMessage } from '../../utils/errors.js'
import { sleep } from '../../utils/sleep.js'
import { BridgeFatalError, isSuppressible403 } from '../bridgeApi.js'
import {
  isPersistedStampFresh,
  MAX_PERSISTED_SESSION_IDS,
  PERSISTED_SESSION_RESUME_WINDOW_MS,
} from '../bridgePointer.js'
import { formatDuration } from '../bridgeStatusUtil.js'
import { isEnvironmentGone } from '../envReregister.js'
import { toInfraSessionId } from '../sessionIdCompat.js'
import type { BridgeApiClient, BridgeLogger, SessionHandle } from '../types.js'

/**
 * Official 2.1.328 #1613 (`chunk@315298418.js @148549`): attempt to re-queue
 * active sessions carried across a shutdown when the same environment is reused.
 * Emits `bridge_shutdown_requeue` when all requeues succeed or when env reuse
 * was declined; returns remaining/retryable IDs for `initialSessionRequeues`.
 */
export async function requeueCarriedSessionsOnStart(opts: {
  api: Pick<BridgeApiClient, 'reconnectSession'>
  environmentId: string
  reusedEnvironment: boolean
  carriedSessionIds: readonly string[]
  signal?: AbortSignal
  log?: (msg: string) => void
}): Promise<{
  carriedSessionIds: string[]
  initialSessionRequeues: string[]
  abortedRemaining: string[]
  retryLater: string[]
}> {
  const {
    api,
    environmentId,
    reusedEnvironment,
    carriedSessionIds,
    signal,
    log = logForDebugging,
  } = opts
  if (carriedSessionIds.length === 0) {
    return {
      carriedSessionIds: [],
      initialSessionRequeues: [],
      abortedRemaining: [],
      retryLater: [],
    }
  }
  if (!reusedEnvironment) {
    logEvent('bridge_shutdown_requeue', {
      outcome:
        'env_reuse_declined' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return {
      carriedSessionIds: [],
      initialSessionRequeues: [],
      abortedRemaining: [],
      retryLater: [],
    }
  }
  log(
    `[bridge:init] re-queuing ${carriedSessionIds.length} session(s) interrupted by the previous shutdown`,
  )
  let aborted = false
  let abortedRemaining: string[] = []
  const retryLater: string[] = []
  for (let idx = 0; idx < carriedSessionIds.length; idx++) {
    const sid = carriedSessionIds[idx]!
    if (signal?.aborted) {
      aborted = true
      abortedRemaining = carriedSessionIds.slice(idx)
      break
    }
    try {
      await api.reconnectSession(environmentId, toInfraSessionId(sid), signal)
      log(`[bridge:init] re-queue ${sid}: ok`)
    } catch (err) {
      if (signal?.aborted) {
        aborted = true
        abortedRemaining = carriedSessionIds.slice(idx)
        break
      }
      if (err instanceof BridgeFatalError) {
        log(`[bridge:init] re-queue ${sid}: dropped (${errorMessage(err)})`)
      } else {
        log(`[bridge:init] re-queue ${sid}: retry (${errorMessage(err)})`)
        retryLater.push(sid)
      }
    }
  }
  if (!aborted && retryLater.length === 0) {
    logEvent('bridge_shutdown_requeue', {
      outcome:
        'ok' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }
  return {
    carriedSessionIds: [...carriedSessionIds],
    initialSessionRequeues: [...abortedRemaining, ...retryLater],
    abortedRemaining,
    retryLater,
  }
}

/**
 * Official 2.1.328 #1613 (`chunk@315298418.js @102188`): build the shutdown
 * `activeSessionIds` snapshot ordered busy-first, then fresh pending requeues,
 * then idle active sessions, capped at 64.
 */
export function buildShutdownActiveSessionsSnapshot(opts: {
  activeSessionIds: readonly string[]
  busySessionIds: ReadonlySet<string>
  pendingInitialRequeues: readonly string[]
  initialRequeuesPersistedAt?: number
  nowMs?: number
}): { activeSessionIds: string[]; activeSessionIdsPersistedAt: number } {
  const nowMs = opts.nowMs ?? Date.now()
  const activeSet = new Set(opts.activeSessionIds.map(toInfraSessionId))
  const freshPending =
    opts.initialRequeuesPersistedAt !== undefined &&
    isPersistedStampFresh(
      opts.initialRequeuesPersistedAt,
      nowMs,
      PERSISTED_SESSION_RESUME_WINDOW_MS,
    )
      ? opts.pendingInitialRequeues.filter(
          id => !activeSet.has(toInfraSessionId(id)),
        )
      : []
  const ordered = [
    ...opts.activeSessionIds.filter(id => opts.busySessionIds.has(id)),
    ...freshPending,
    ...opts.activeSessionIds.filter(id => !opts.busySessionIds.has(id)),
  ].slice(0, MAX_PERSISTED_SESSION_IDS)
  const persistedAt =
    freshPending.length > 0 && opts.initialRequeuesPersistedAt !== undefined
      ? Math.min(nowMs, opts.initialRequeuesPersistedAt)
      : nowMs
  return {
    activeSessionIds: ordered,
    activeSessionIdsPersistedAt: persistedAt,
  }
}

const SECRET_RENEW_MIN_LEAD_MS = 900_000
const SECRET_RENEW_MAX_LEAD_MS = 86_400_000

/**
 * Official 2.1.328 (#376): decide whether a bridge worktree should be preserved
 * on shutdown / session end instead of deleted. When the server stops in
 * worktree mode (`sessionMayReturn: true`) for a non-hook git worktree, keep
 * the worktree so git-ignored files (e.g. `.env`) survive session resume.
 */
export function shouldKeepWorktreeOnBridgeShutdown(opts: {
  clean: boolean
  sessionMayReturn?: boolean
  hookBased?: boolean
}): { keep: boolean; reason?: string } {
  if (!opts.clean) {
    return { keep: true, reason: 'worktree has uncommitted changes' }
  }
  if (opts.sessionMayReturn && !opts.hookBased) {
    return { keep: true, reason: 'session can resume' }
  }
  return { keep: false }
}

/**
 * Official 2.1.323 #2115: bound disk I/O (worktree removal, pointer clear)
 * during session cleanup and bridge shutdown so an unresponsive filesystem
 * never leaves sessions running at shutdown or holds finished session slots.
 */
const UNRESPONSIVE_DISK_CLEANUP_DEADLINE_MS = 5_000

export async function raceDiskCleanupDeadline<T>(
  promise: Promise<T>,
  label: string,
  deadlineMs = UNRESPONSIVE_DISK_CLEANUP_DEADLINE_MS,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => {
          logForDebugging(
            `[bridge:disk] ${label} did not finish within ${deadlineMs}ms — continuing without blocking`,
            { level: 'warn' },
          )
          resolve(undefined)
        }, deadlineMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

const SECRET_RENEW_MIN_TTL_MS = 3_600_000
export const PROACTIVE_RENEW_MIN_BACKOFF_MS = 300_000
export const PROACTIVE_RENEW_MAX_BACKOFF_MS = 3_600_000
export const PROACTIVE_RENEW_MAX_ATTEMPTS = 3

/**
 * Official `Tno` — compute proactive credential renewal timestamp from
 * `environment_secret_expires_in` (seconds), leaving 10% (clamped to
 * [15m, 24h] with up to +25% jitter) before expiry.
 */
export function computeSecretRenewalAtMs(
  expiresInSec: number | undefined,
  nowMs: number = Date.now(),
  rand: () => number = Math.random,
): number | undefined {
  if (
    typeof expiresInSec !== 'number' ||
    !Number.isFinite(expiresInSec) ||
    expiresInSec * 1000 < SECRET_RENEW_MIN_TTL_MS
  ) {
    return undefined
  }
  const ttlMs = expiresInSec * 1000
  const leadMs =
    Math.min(
      Math.max(ttlMs / 10, SECRET_RENEW_MIN_LEAD_MS),
      SECRET_RENEW_MAX_LEAD_MS,
    ) *
    (1 + 0.25 * rand())
  return nowMs + ttlMs - leadMs
}

const CONNECTION_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENETUNREACH',
  'EHOSTUNREACH',
])

export function isConnectionError(err: unknown): boolean {
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof err.code === 'string' &&
    CONNECTION_ERROR_CODES.has(err.code)
  ) {
    return true
  }
  return false
}

/** Detect HTTP 5xx errors from axios (code: 'ERR_BAD_RESPONSE'). */
export function isServerError(err: unknown): boolean {
  return (
    !!err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof err.code === 'string' &&
    err.code === 'ERR_BAD_RESPONSE'
  )
}

/** Add ±25% jitter to a delay value. */
export function addJitter(ms: number): number {
  return Math.max(0, ms + ms * 0.25 * (2 * Math.random() - 1))
}

export function formatDelay(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
}

const FORCED_STOP_WINDOW_MS = 3_600_000
const FORCED_STOP_MAX_TRACKED_SESSIONS = 256

/**
 * #1924 / official `Er(h)` — sliding 1-hour crash counter per session ID
 * (bounded to 256 entries) to gate `stopWork(..., force=true)`.
 */
export class ForcedStopRateTracker {
  private readonly crashesBySession = new Map<string, number[]>()
  private readonly nowFn: () => number
  private readonly windowMs: number

  constructor(opts?: { nowFn?: () => number; windowMs?: number }) {
    this.nowFn = opts?.nowFn ?? Date.now
    this.windowMs = opts?.windowMs ?? FORCED_STOP_WINDOW_MS
  }

  record(sessionId: string): number {
    const now = this.nowFn()
    const key = toInfraSessionId(sessionId)
    const kept = (this.crashesBySession.get(key) ?? []).filter(
      ts => now - ts < this.windowMs,
    )
    kept.push(now)
    this.crashesBySession.delete(key)
    this.crashesBySession.set(key, kept)
    for (const oldKey of this.crashesBySession.keys()) {
      if (this.crashesBySession.size <= FORCED_STOP_MAX_TRACKED_SESSIONS) break
      this.crashesBySession.delete(oldKey)
    }
    return kept.length
  }
}

export const forcedStopTracker = new ForcedStopRateTracker()

/**
 * Retry stopWork with exponential backoff (3 attempts, 1s/2s/4s).
 * Ensures the server learns the work item ended, preventing server-side zombies.
 */
export async function stopWorkWithRetry(
  api: BridgeApiClient,
  environmentId: string,
  workId: string,
  logger: BridgeLogger,
  baseDelayMs = 1000,
  force = false,
): Promise<void> {
  const MAX_ATTEMPTS = 3

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await api.stopWork(environmentId, workId, force)
      logForDebugging(
        `[bridge:work] stopWork succeeded for workId=${workId} on attempt ${attempt}/${MAX_ATTEMPTS}`,
      )
      return
    } catch (err) {
      // Auth/permission errors won't be fixed by retrying
      if (err instanceof BridgeFatalError) {
        if (isSuppressible403(err)) {
          logForDebugging(
            `[bridge:work] Suppressed stopWork 403 for ${workId}: ${err.message}`,
          )
          logForDiagnosticsNoPII('warn', 'bridge_work_stop', {
            outcome: 'fatal_403',
          })
        } else if (isEnvironmentGone(err)) {
          logForDebugging(
            `[bridge:work] stopWork skipped for ${workId} \u2014 environment gone: ${err.message}`,
          )
          logForDiagnosticsNoPII('warn', 'bridge_work_stop', {
            outcome: 'env_gone',
          })
        } else {
          logger.logError(`Failed to stop work ${workId}: ${err.message}`)
          logForDiagnosticsNoPII('error', 'bridge_work_stop', {
            outcome:
              err.status === 401
                ? 'fatal_401'
                : err.status === 403
                  ? 'fatal_403'
                  : 'fatal_other',
          })
        }
        logForDiagnosticsNoPII('error', 'bridge_stop_work_failed', {
          attempts: attempt,
          fatal: true,
        })
        return
      }
      const errMsg = errorMessage(err)
      if (attempt < MAX_ATTEMPTS) {
        const delay = addJitter(baseDelayMs * 2 ** (attempt - 1))
        logger.logVerbose(
          `Failed to stop work ${workId} (attempt ${attempt}/${MAX_ATTEMPTS}), retrying in ${formatDelay(delay)}: ${errMsg}`,
        )
        await sleep(delay)
      } else {
        logger.logError(
          `Failed to stop work ${workId} after ${MAX_ATTEMPTS} attempts: ${errMsg}`,
        )
        logForDiagnosticsNoPII('error', 'bridge_stop_work_failed', {
          attempts: MAX_ATTEMPTS,
        })
      }
    }
  }
}

export function onSessionTimeout(
  sessionId: string,
  timeoutMs: number,
  logger: BridgeLogger,
  timedOutSessions: Set<string>,
  handle: SessionHandle,
): void {
  logForDebugging(
    `[bridge:session] sessionId=${sessionId} timed out after ${formatDuration(timeoutMs)}`,
  )
  logEvent('tengu_bridge_session_timeout', {
    timeout_ms: timeoutMs,
  })
  logger.logSessionFailed(
    sessionId,
    `Session timed out after ${formatDuration(timeoutMs)}`,
  )
  timedOutSessions.add(sessionId)
  handle.kill()
}

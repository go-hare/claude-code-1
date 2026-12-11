import { join } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { logForDebugging } from '../../utils/debug.js'
import { logForDiagnosticsNoPII } from '../../utils/diagLogs.js'
import { errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { sleep } from '../../utils/sleep.js'
import {
  BridgeFatalError,
  isExpiredErrorType,
  isSuppressible403,
} from '../bridgeApi.js'
import { formatDuration } from '../bridgeStatusUtil.js'
import { createCapacityWake } from '../capacityWake.js'
import { getChildLogsRoot } from '../childLogsDir.js'
import { describeAxiosError } from '../debugUtils.js'
import {
  drainPendingRequeues,
  formatExpiredReconnectMessage,
  formatOfflineCleanupMessages,
  isEnvironmentGone,
  MAX_ENV_REREGISTER_ATTEMPTS,
  reregisterEnvironment,
} from '../envReregister.js'
import { createTokenRefreshScheduler } from '../jwtUtils.js'
import { getPollIntervalConfig } from '../pollConfig.js'
import { rcLog } from '../rcDebugLog.js'
import { toInfraSessionId } from '../sessionIdCompat.js'
import { createTitleWriteScheduler } from '../titleWriteScheduler.js'
import type {
  BridgeApiClient,
  BridgeConfig,
  BridgeLogger,
  SessionHandle,
  SessionSpawner,
} from '../types.js'
import { decodeWorkSecret } from '../workSecret.js'
import { runBridgeLoopShutdown } from './loopShutdown.js'
import type { BridgeLoopContext } from './loopState.js'
import {
  addJitter,
  computeSecretRenewalAtMs,
  formatDelay,
  isConnectionError,
  isServerError,
  PROACTIVE_RENEW_MAX_ATTEMPTS,
  PROACTIVE_RENEW_MAX_BACKOFF_MS,
  PROACTIVE_RENEW_MIN_BACKOFF_MS,
  stopWorkWithRetry,
} from './restartAndShutdown.js'
import {
  createOnSessionDone,
  createStatusDisplayController,
  dispatchWorkItem,
} from './sessionLifecycle.js'
import {
  type BackoffConfig,
  type BridgeRestartConfig,
  DEFAULT_BACKOFF,
  pollSleepDetectionThresholdMs,
  type WorktreeEntry,
} from './types.js'

const MAX_BRIDGE_TRACKED_IDS = 1000
const MAX_BRIDGE_DERIVED_TITLES = 500

class BoundedSet<T> extends Set<T> {
  constructor(
    private readonly maxSize: number,
    iterable?: Iterable<T>,
  ) {
    super()
    if (iterable) {
      for (const item of iterable) this.add(item)
    }
  }
  override add(value: T): this {
    if (!this.has(value) && this.size >= this.maxSize) {
      const oldest = this.values().next().value
      if (oldest !== undefined) this.delete(oldest)
    }
    return super.add(value)
  }
}

class BoundedMap<K, V> extends Map<K, V> {
  constructor(private readonly maxSize: number) {
    super()
  }
  override set(key: K, value: V): this {
    if (!this.has(key) && this.size >= this.maxSize) {
      const oldest = this.keys().next().value
      if (oldest !== undefined) this.delete(oldest)
    }
    return super.set(key, value)
  }
}

export async function runBridgeLoop(
  config: BridgeConfig,
  environmentId: string,
  environmentSecret: string,
  api: BridgeApiClient,
  spawner: SessionSpawner,
  logger: BridgeLogger,
  signal: AbortSignal,
  backoffConfig: BackoffConfig = DEFAULT_BACKOFF,
  initialSessionId?: string,
  getAccessToken?: () => string | undefined | Promise<string | undefined>,
  initialSecretExpiresInSec?: number,
): Promise<void> {
  // Local abort controller so that onSessionDone can stop the poll loop.
  // Linked to the incoming signal so external aborts also work.
  const controller = new AbortController()
  const onExternalAbort = (): void => controller.abort()
  if (signal.aborted) {
    controller.abort()
  } else {
    signal.addEventListener('abort', onExternalAbort, { once: true })
  }
  try {
    const loopSignal = controller.signal
    // Official 2.1.340 (#169): stop Remote Control immediately if the machine
    // signs in to a different Claude account while running.
    const { BridgeAccountIdentityWatcher } = await import(
      '../wave345BridgeRuntime.js'
    )
    const {
      HOST_ACCOUNT_CHANGED_HINT,
      HELD_REPLY_ACCOUNT_CHANGED,
      classifyAccountIdentityChange,
    } = await import('../hostSignedOut.js')
    const { getOauthAccountInfoFromDisk } = await import(
      '../../utils/auth.js'
    ).catch(() => ({ getOauthAccountInfoFromDisk: () => null }))
    const accountIdentityWatcher = new BridgeAccountIdentityWatcher()
    let initialAcct:
      | {
          accountUuid?: string
          organizationUuid?: string
          emailAddress?: string
        }
      | null
      | undefined
    try {
      initialAcct = getOauthAccountInfoFromDisk()
      accountIdentityWatcher.recordInitialIdentity(initialAcct)
    } catch {
      // non-fatal when auth storage unavailable
    }
    // Official `B` — poll secret is replaced in-place after a 404 remint.
    let nextSecretRenewAtMs = computeSecretRenewalAtMs(
      initialSecretExpiresInSec,
    )
    let secretExpiresAtMs =
      typeof initialSecretExpiresInSec === 'number' &&
      Number.isFinite(initialSecretExpiresInSec)
        ? Date.now() + initialSecretExpiresInSec * 1000
        : undefined
    let proactiveRenewAttempts = 0
    // Official `A` / `ne` / `v` / `N` / `X` / `G` (densable 2.1.243 #55).
    let reregisterAttempts = 0
    let envJustReregistered = false
    const pendingRequeues = new Map<string, number>()
    const restartConfig = config as BridgeRestartConfig
    // Official 2.1.328 #1613 (`chunk@315298418.js @64847`): track carried and
    // initial-requeue sessions across restarts.
    const initialPendingRequeues = new Map<string, number>(
      (restartConfig.initialSessionRequeues ?? []).map(id => [id, 0]),
    )
    let anyInitialRequeueDropped = false
    const settleInitialRequeue = (sid: string, dropped: boolean): void => {
      const infra = toInfraSessionId(sid)
      let matched = false
      for (const key of [...initialPendingRequeues.keys()]) {
        if (toInfraSessionId(key) === infra) {
          initialPendingRequeues.delete(key)
          matched = true
        }
      }
      if (!matched) return
      if (dropped) anyInitialRequeueDropped = true
      if (initialPendingRequeues.size === 0) {
        logEvent('bridge_shutdown_requeue', {
          outcome: (anyInitialRequeueDropped
            ? 'requeue_dropped'
            : 'ok') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
      }
    }
    const carriedSessionIds = new BoundedSet<string>(
      MAX_BRIDGE_TRACKED_IDS,
      [
        ...(restartConfig.boundedResumeSessionIds ?? []),
        ...(restartConfig.initialSessionRequeues ?? []),
        ...(restartConfig.carriedSessionIds ?? []),
      ].map(toInfraSessionId),
    )
    const boundedResumeSessionIds = new Set<string>(
      (restartConfig.boundedResumeSessionIds ?? []).map(toInfraSessionId),
    )
    const busySessionIds = new Set<string>()
    const crashedSessionIds = new BoundedSet<string>(MAX_BRIDGE_TRACKED_IDS)
    const keptOfflineWorktrees = new Set<string>()

    const activeSessions = new Map<string, SessionHandle>()
    const sessionLastHeartbeatWall = new Map<string, number>()
    const sessionStartTimes = new Map<string, number>()
    const sessionWorkIds = new Map<string, string>()
    // Compat-surface ID (session_*) computed once at spawn and cached so
    // cleanup and status-update ticks use the same key regardless of whether
    // the tengu_bridge_repl_v2_cse_shim_enabled gate flips mid-session.
    const sessionCompatIds = new Map<string, string>()
    // Session ingress JWTs for heartbeat auth, keyed by sessionId.
    // Stored separately from handle.accessToken because the token refresh
    // scheduler overwrites that field with the OAuth token (~3h55m in).
    const sessionIngressTokens = new Map<string, string>()
    const sessionTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const completedWorkIds = new BoundedSet<string>(MAX_BRIDGE_TRACKED_IDS)
    const sessionWorktrees = new Map<string, WorktreeEntry>()
    // Track sessions killed by the timeout watchdog so onSessionDone can
    // distinguish them from server-initiated or shutdown interrupts.
    const timedOutSessions = new Set<string>()
    // Sessions that already have a title (server-set or bridge-derived) so
    // onFirstUserMessage doesn't clobber a user-assigned --name / web rename.
    // Keyed by compatSessionId to match logger.setSessionTitle's key.
    const titledSessions = new Set<string>()
    // densable 2.1.239 #39 `k` / `_ts` — titles we derived vs remote-adopted.
    const derivedTitles = new BoundedMap<string, Set<string>>(
      MAX_BRIDGE_DERIVED_TITLES,
    )
    const titleWriter = createTitleWriteScheduler({
      isOwnTitle: (sessionId, ownTitle) =>
        derivedTitles.get(sessionId)?.has(ownTitle) ?? false,
      onRemoteTitleAdopted: (sessionId, remoteTitle) =>
        logger.setSessionTitle(sessionId, remoteTitle),
    })
    // Signal to wake the at-capacity sleep early when a session completes,
    // so the bridge can immediately accept new work.
    const capacityWake = createCapacityWake(loopSignal)

    /**
     * Heartbeat all active work items.
     * Returns 'ok' if at least one heartbeat succeeded, 'auth_failed' if any
     * got a 401/403 (JWT expired — re-queued via reconnectSession so the next
     * poll delivers fresh work), or 'failed' if all failed for other reasons.
     */
    async function heartbeatActiveWorkItems(
      onlySessionIds?: ReadonlySet<string>,
    ): Promise<'ok' | 'auth_failed' | 'fatal' | 'failed'> {
      rcLog(`heartbeat: checking ${activeSessions.size} active session(s)`)
      let anySuccess = false
      let anyFatal = false
      const authFailedSessions: string[] = []
      for (const [sessionId] of activeSessions) {
        if (onlySessionIds && !onlySessionIds.has(sessionId)) {
          continue
        }
        const workId = sessionWorkIds.get(sessionId)
        const ingressToken = sessionIngressTokens.get(sessionId)
        if (!workId || !ingressToken) {
          continue
        }
        try {
          await api.heartbeatWork(environmentId, workId, ingressToken)
          sessionLastHeartbeatWall.set(sessionId, Date.now())
          anySuccess = true
        } catch (err) {
          logForDebugging(
            `[bridge:heartbeat] Failed for sessionId=${sessionId} workId=${workId}: ${errorMessage(err)}`,
          )
          if (err instanceof BridgeFatalError) {
            logEvent('tengu_bridge_heartbeat_error', {
              status:
                err.status as unknown as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              error_type: (err.status === 401 || err.status === 403
                ? 'auth_failed'
                : 'fatal') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            })
            if (err.status === 401 || err.status === 403) {
              authFailedSessions.push(sessionId)
            } else {
              // 404/410 = environment expired or deleted — no point retrying
              anyFatal = true
            }
          }
        }
      }
      // JWT expired → trigger server-side re-dispatch. Without this, work stays
      // ACK'd out of the Redis PEL and poll returns empty forever (CC-1263).
      // The existingHandle path below delivers the fresh token to the child.
      // sessionId is already in the format /bridge/reconnect expects: it comes
      // from work.data.id, which matches the server's EnvironmentInstance store
      // (cse_* under the compat gate, session_* otherwise).
      for (const sessionId of authFailedSessions) {
        logger.logVerbose(
          `Session ${sessionId} token expired — re-queuing via bridge/reconnect`,
        )
        try {
          await api.reconnectSession(environmentId, sessionId)
          logForDebugging(
            `[bridge:heartbeat] Re-queued sessionId=${sessionId} via bridge/reconnect`,
          )
        } catch (err) {
          if (isEnvironmentGone(err)) {
            logForDebugging(
              `[bridge:heartbeat] reconnectSession(${sessionId}) skipped — resource gone: ${errorMessage(err)}`,
            )
            continue
          }
          logger.logError(
            `Failed to refresh session ${sessionId} token: ${errorMessage(err)}`,
          )
          logForDebugging(
            `[bridge:heartbeat] reconnectSession(${sessionId}) failed: ${errorMessage(err)}`,
            { level: 'error' },
          )
        }
      }
      if (anyFatal) {
        return 'fatal'
      }
      if (authFailedSessions.length > 0) {
        return 'auth_failed'
      }
      return anySuccess ? 'ok' : 'failed'
    }

    // Sessions spawned with CCR v2 env vars. v2 children cannot use OAuth
    // tokens (CCR worker endpoints validate the JWT's session_id claim,
    // register_worker.go:32), so onRefresh triggers server re-dispatch
    // instead — the next poll delivers fresh work with a new JWT via the
    // existingHandle path below.
    const v2Sessions = new Set<string>()

    // Proactive token refresh: schedules a timer 5min before the session
    // ingress JWT expires. v1 delivers OAuth directly; v2 calls
    // reconnectSession to trigger server re-dispatch (CC-1263: without
    // this, v2 daemon sessions silently die at ~5h since the server does
    // not auto-re-dispatch ACK'd work on lease expiry).
    const tokenRefresh = getAccessToken
      ? createTokenRefreshScheduler({
          getAccessToken,
          onRefresh: (sessionId, oauthToken) => {
            const handle = activeSessions.get(sessionId)
            if (!handle) {
              return
            }
            if (v2Sessions.has(sessionId)) {
              logger.logVerbose(
                `Refreshing session ${sessionId} token via bridge/reconnect`,
              )
              void api
                .reconnectSession(environmentId, sessionId)
                .catch((err: unknown) => {
                  logger.logError(
                    `Failed to refresh session ${sessionId} token: ${errorMessage(err)}`,
                  )
                  logForDebugging(
                    `[bridge:token] reconnectSession(${sessionId}) failed: ${errorMessage(err)}`,
                    { level: 'error' },
                  )
                })
            } else {
              handle.updateAccessToken(oauthToken)
            }
          },
          label: 'bridge',
        })
      : null
    const loopStartTime = Date.now()
    // Track all in-flight cleanup promises (stopWork, worktree removal) so
    // the shutdown sequence can await them before process.exit().
    const pendingCleanups = new Set<Promise<unknown>>()
    function trackCleanup(p: Promise<unknown>): void {
      pendingCleanups.add(p)
      void p.finally(() => pendingCleanups.delete(p))
    }

    const ctx: BridgeLoopContext = {
      config,
      restartConfig,
      environmentId,
      api,
      spawner,
      logger,
      controller,
      loopSignal,
      backoffConfig,
      initialSessionId,
      loopStartTime,
      currentEnvironmentSecret: environmentSecret,
      sessionCrashed: false,
      fatalExit: false,
      activeSessions,
      sessionLastHeartbeatWall,
      sessionStartTimes,
      sessionWorkIds,
      sessionCompatIds,
      sessionIngressTokens,
      sessionTimers,
      completedWorkIds,
      sessionWorktrees,
      timedOutSessions,
      titledSessions,
      derivedTitles,
      v2Sessions,
      pendingCleanups,
      carriedSessionIds,
      boundedResumeSessionIds,
      busySessionIds,
      crashedSessionIds,
      keptOfflineWorktrees,
      initialPendingRequeues,
      titleWriter,
      capacityWake,
      tokenRefresh,
      settleInitialRequeue,
      trackCleanup,
    }

    let connBackoff = 0
    let generalBackoff = 0
    let connErrorStart: number | null = null
    let generalErrorStart: number | null = null
    let lastPollErrorTime: number | null = null

    logForDebugging(
      `[bridge:work] Starting poll loop spawnMode=${config.spawnMode} maxSessions=${config.maxSessions} environmentId=${environmentId}`,
    )
    logForDiagnosticsNoPII('info', 'bridge_loop_started', {
      max_sessions: config.maxSessions,
      spawn_mode: config.spawnMode,
    })

    // For ant users, show where session debug logs will land so they can tail them.
    // sessionRunner.ts uses the same base path. File appears once a session spawns.
    if (process.env.USER_TYPE === 'ant') {
      let debugGlob: string
      if (config.debugFile) {
        const ext = config.debugFile.lastIndexOf('.')
        debugGlob =
          ext > 0
            ? `${config.debugFile.slice(0, ext)}-*${config.debugFile.slice(ext)}`
            : `${config.debugFile}-*`
      } else {
        debugGlob = join(getChildLogsRoot(), 'bridge-session-*.log')
      }
      logger.setDebugLogPath(debugGlob)
    }

    logger.printBanner(config, environmentId)

    // Seed the logger's session count + spawn mode before any render. Without
    // this, setAttached() below renders with the logger's default sessionMax=1,
    // showing "Capacity: 0/1" until the status ticker kicks in (which is gated
    // by !initialSessionId and only starts after the poll loop picks up work).
    logger.updateSessionCount(0, config.maxSessions, config.spawnMode)

    // If an initial session was pre-created, show its URL from the start so
    // the user can click through immediately (matching /remote-control behavior).
    if (initialSessionId) {
      logger.setAttached(initialSessionId)
    }

    const statusDisplay = createStatusDisplayController(ctx)
    const onSessionDone = createOnSessionDone(ctx, statusDisplay)

    // Start the idle status display immediately — unless we have a pre-created
    // session, in which case setAttached() already set up the display and the
    // poll loop will start status updates when it picks up the session.
    if (!initialSessionId) {
      statusDisplay.startStatusUpdates()
    }

    const isSecretRenewalDue = (): boolean =>
      nextSecretRenewAtMs !== undefined && Date.now() >= nextSecretRenewAtMs

    const renewSecretProactively = async (): Promise<void> => {
      proactiveRenewAttempts++
      logger.logVerbose(
        "Renewing this computer's Remote Control credential before it expires",
      )
      const res = await reregisterEnvironment({
        api,
        config,
        environmentId,
        activeSessions,
        attempt: proactiveRenewAttempts,
        trigger: 'proactive',
        signal: loopSignal,
      })
      if (res.outcome === 'reregistered') {
        ctx.currentEnvironmentSecret = res.environmentSecret
        nextSecretRenewAtMs = computeSecretRenewalAtMs(
          res.environmentSecretExpiresIn,
        )
        secretExpiresAtMs =
          typeof res.environmentSecretExpiresIn === 'number' &&
          Number.isFinite(res.environmentSecretExpiresIn)
            ? Date.now() + res.environmentSecretExpiresIn * 1000
            : undefined
        proactiveRenewAttempts = 0
        logger.logVerbose('Remote Control credential renewed.')
        return
      }
      if (loopSignal.aborted) return
      const is401 =
        res.outcome === 'fatal' &&
        res.reason === 'register_rejected' &&
        res.status === 401
      if (
        res.outcome === 'transient' ||
        ((res.reason === 'replaced' || is401) &&
          proactiveRenewAttempts < PROACTIVE_RENEW_MAX_ATTEMPTS)
      ) {
        const backoff = Math.max(
          PROACTIVE_RENEW_MIN_BACKOFF_MS,
          Math.min(
            res.outcome === 'transient' ? (res.retryAfterMs ?? 0) : 0,
            PROACTIVE_RENEW_MAX_BACKOFF_MS,
          ),
        )
        nextSecretRenewAtMs = Date.now() + backoff * (1 + 0.25 * Math.random())
        logger.logVerbose(
          `Could not renew the Remote Control credential yet. The current one still works; trying again in about ${Math.ceil((nextSecretRenewAtMs - Date.now()) / 60_000)} minutes.`,
        )
        return
      }
      nextSecretRenewAtMs = undefined
      if (is401) {
        let expiryNote: string
        if (
          secretExpiresAtMs !== undefined &&
          secretExpiresAtMs <= Date.now()
        ) {
          expiryNote =
            "The connection's credential has already expired, so it stops unless the next try can sign in."
        } else {
          const minsLeft =
            secretExpiresAtMs === undefined
              ? undefined
              : Math.round((secretExpiresAtMs - Date.now()) / 60_000)
          const duration =
            minsLeft === undefined
              ? 'until its credential expires'
              : minsLeft < 5
                ? 'for a few more minutes'
                : minsLeft < 90
                  ? `for about ${minsLeft} minutes`
                  : `for about ${Math.round(minsLeft / 60)} hours`
          expiryNote = `The connection keeps working ${duration}; if it still cannot sign in then, it stops.`
        }
        logger.logError(
          `Remote Control could not renew this computer's connection: claude.ai did not accept the sign-in it uses. Run \`claude /login\` to sign in again. ${expiryNote}`,
        )
      } else {
        logger.logVerbose(
          'Could not renew the Remote Control credential. It keeps working until it expires, and Remote Control will try again then.',
        )
      }
    }

    while (!loopSignal.aborted) {
      // Official 2.1.340 (#169): verify signed-in account has not changed.
      try {
        const currentAcct = getOauthAccountInfoFromDisk()
        const acctCheck =
          accountIdentityWatcher.checkCurrentIdentity(currentAcct)
        const identityChange = initialAcct
          ? classifyAccountIdentityChange(initialAcct, currentAcct)
          : undefined
        if (acctCheck.changed || identityChange === 'identity_changed') {
          const lockReason = acctCheck.changed
            ? acctCheck.remoteControlLockReason
            : HELD_REPLY_ACCOUNT_CHANGED
          logger.logError(HOST_ACCOUNT_CHANGED_HINT)
          logger.updateFailedStatus(HOST_ACCOUNT_CHANGED_HINT)
          logForDebugging(
            `[bridge:poll] Account switched (${lockReason}) — stopping Remote Control`,
          )
          ctx.fatalExit = true
          controller.abort()
          break
        }
      } catch {
        // non-fatal when auth storage unavailable
      }
      // Fetched once per iteration — the GrowthBook cache refreshes every
      // 5 min, so a loop running at the at-capacity rate picks up config
      // changes within one sleep cycle.
      const pollConfig = getPollIntervalConfig()

      try {
        if (isSecretRenewalDue()) {
          await renewSecretProactively()
          if (loopSignal.aborted) break
        }
        rcLog(
          `poll: envId=${environmentId} activeSessions=${activeSessions.size}`,
        )
        const work = await api.pollForWork(
          environmentId,
          ctx.currentEnvironmentSecret,
          loopSignal,
          pollConfig.reclaim_older_than_ms,
        )

        // Log reconnection if we were previously disconnected
        const wasDisconnected =
          connErrorStart !== null || generalErrorStart !== null
        if (wasDisconnected) {
          const disconnectedMs =
            Date.now() - (connErrorStart ?? generalErrorStart ?? Date.now())
          logger.logReconnected(disconnectedMs)
          logForDebugging(
            `[bridge:poll] Reconnected after ${formatDuration(disconnectedMs)}`,
          )
          logEvent('tengu_bridge_reconnected', {
            disconnected_ms: disconnectedMs,
          })
        }

        connBackoff = 0
        generalBackoff = 0
        connErrorStart = null
        generalErrorStart = null
        lastPollErrorTime = null
        ctx.sessionCrashed = false
        if (envJustReregistered) {
          envJustReregistered = false
          logEvent('tengu_bridge_env_reregister', {
            attempt: reregisterAttempts,
            outcome:
              'recovered' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          logForDiagnosticsNoPII('info', 'bridge_env_reregister')
        }
        reregisterAttempts = 0

        // Null response = no work available in the queue.
        // Add a minimum delay to avoid hammering the server.
        if (!work) {
          for (const sid of sessionLastHeartbeatWall.keys()) {
            if (!activeSessions.has(sid)) {
              sessionLastHeartbeatWall.delete(sid)
            }
          }
          if (pendingRequeues.size > 0) {
            await drainPendingRequeues({
              pendingRequeues,
              activeSessions,
              api,
              environmentId,
              signal: loopSignal,
            })
          }
          // Use live check (not a snapshot) since sessions can end during poll.
          const atCap = activeSessions.size >= config.maxSessions
          if (atCap) {
            const atCapMs = pollConfig.multisession_poll_interval_ms_at_capacity
            // Heartbeat loops WITHOUT polling. When at-capacity polling is also
            // enabled (atCapMs > 0), the loop tracks a deadline and breaks out
            // to poll at that interval — heartbeat and poll compose instead of
            // one suppressing the other. We break out to poll when:
            //   - Poll deadline reached (atCapMs > 0 only)
            //   - Auth fails (JWT expired → poll refreshes tokens)
            //   - Capacity wake fires (session ended → poll for new work)
            //   - Loop aborted (shutdown)
            if (pollConfig.non_exclusive_heartbeat_interval_ms > 0) {
              logEvent('tengu_bridge_heartbeat_mode_entered', {
                active_sessions: activeSessions.size,
                heartbeat_interval_ms:
                  pollConfig.non_exclusive_heartbeat_interval_ms,
              })
              // Deadline computed once at entry — GB updates to atCapMs don't
              // shift an in-flight deadline (next entry picks up the new value).
              const pollDeadline = atCapMs > 0 ? Date.now() + atCapMs : null
              let hbResult: 'ok' | 'auth_failed' | 'fatal' | 'failed' = 'ok'
              let hbCycles = 0
              while (
                !loopSignal.aborted &&
                activeSessions.size >= config.maxSessions &&
                (pollDeadline === null || Date.now() < pollDeadline) &&
                !isSecretRenewalDue()
              ) {
                // Re-read config each cycle so GrowthBook updates take effect
                const hbConfig = getPollIntervalConfig()
                if (hbConfig.non_exclusive_heartbeat_interval_ms <= 0) break

                // Capture capacity signal BEFORE the async heartbeat call so
                // a session ending during the HTTP request is caught by the
                // subsequent sleep (instead of being lost to a replaced controller).
                const cap = capacityWake.signal()

                hbResult = await heartbeatActiveWorkItems()
                if (hbResult === 'auth_failed' || hbResult === 'fatal') {
                  cap.cleanup()
                  break
                }

                hbCycles++
                await sleep(
                  hbConfig.non_exclusive_heartbeat_interval_ms,
                  cap.signal,
                )
                cap.cleanup()
              }

              // Determine exit reason for telemetry
              const exitReason =
                hbResult === 'auth_failed' || hbResult === 'fatal'
                  ? hbResult
                  : loopSignal.aborted
                    ? 'shutdown'
                    : activeSessions.size < config.maxSessions
                      ? 'capacity_changed'
                      : pollDeadline !== null && Date.now() >= pollDeadline
                        ? 'poll_due'
                        : 'config_disabled'
              logEvent('tengu_bridge_heartbeat_mode_exited', {
                reason:
                  exitReason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                heartbeat_cycles: hbCycles,
                active_sessions: activeSessions.size,
              })
              if (exitReason === 'poll_due') {
                // bridgeApi throttles empty-poll logs (EMPTY_POLL_LOG_INTERVAL=100)
                // so the once-per-10min poll_due poll is invisible at counter=2.
                // Log it here so verification runs see both endpoints in the debug log.
                logForDebugging(
                  `[bridge:poll] Heartbeat poll_due after ${hbCycles} cycles — falling through to pollForWork`,
                )
              }

              // On auth_failed or fatal, sleep before polling to avoid a tight
              // poll+heartbeat loop. Auth_failed: heartbeatActiveWorkItems
              // already called reconnectSession — the sleep gives the server
              // time to propagate the re-queue. Fatal (404/410): may be a
              // single work item GCd while the environment is still valid.
              // Use atCapMs if enabled, else the heartbeat interval as a floor
              // (guaranteed > 0 here) so heartbeat-only configs don't tight-loop.
              if (hbResult === 'auth_failed' || hbResult === 'fatal') {
                const cap = capacityWake.signal()
                await sleep(
                  atCapMs > 0
                    ? atCapMs
                    : pollConfig.non_exclusive_heartbeat_interval_ms,
                  cap.signal,
                )
                cap.cleanup()
              }
            } else if (atCapMs > 0) {
              // Heartbeat disabled: slow poll as liveness signal.
              const cap = capacityWake.signal()
              await sleep(atCapMs, cap.signal)
              cap.cleanup()
            }
          } else {
            const hbInterval = pollConfig.non_exclusive_heartbeat_interval_ms
            if (activeSessions.size > 0 && hbInterval > 0) {
              const now = Date.now()
              const dueSessionIds = new Set(
                [...activeSessions.keys()].filter(
                  sid =>
                    now - (sessionLastHeartbeatWall.get(sid) ?? 0) >=
                    hbInterval,
                ),
              )
              if (dueSessionIds.size > 0) {
                await heartbeatActiveWorkItems(dueSessionIds)
              }
            }
            const interval =
              activeSessions.size > 0
                ? pollConfig.multisession_poll_interval_ms_partial_capacity
                : pollConfig.multisession_poll_interval_ms_not_at_capacity
            await sleep(interval, loopSignal)
          }
          continue
        }

        // At capacity — we polled to keep the heartbeat alive, but cannot
        // accept new work right now. We still enter the switch below so that
        // token refreshes for existing sessions are processed (the case
        // 'session' handler checks for existing sessions before the inner
        // capacity guard).
        const atCapacityBeforeSwitch = activeSessions.size >= config.maxSessions

        // Skip work items that have already been completed and stopped.
        // The server may re-deliver stale work before processing our stop
        // request, which would otherwise cause a duplicate session spawn.
        if (completedWorkIds.has(work.id)) {
          logForDebugging(
            `[bridge:work] Skipping already-completed workId=${work.id}`,
          )
          // Respect capacity throttle — without a sleep here, persistent stale
          // redeliveries would tight-loop at poll-request speed (the !work
          // branch above is the only sleep, and work != null skips it).
          if (atCapacityBeforeSwitch) {
            const cap = capacityWake.signal()
            if (pollConfig.non_exclusive_heartbeat_interval_ms > 0) {
              await heartbeatActiveWorkItems()
              await sleep(
                pollConfig.non_exclusive_heartbeat_interval_ms,
                cap.signal,
              )
            } else if (
              pollConfig.multisession_poll_interval_ms_at_capacity > 0
            ) {
              await sleep(
                pollConfig.multisession_poll_interval_ms_at_capacity,
                cap.signal,
              )
            }
            cap.cleanup()
          } else {
            await sleep(1000, loopSignal)
          }
          continue
        }

        // Decode the work secret for session spawning and to extract the JWT
        // used for the ack call below.
        let secret
        try {
          secret = decodeWorkSecret(work.secret)
        } catch (err) {
          const errMsg = errorMessage(err)
          logger.logError(
            `Failed to decode work secret for workId=${work.id}: ${errMsg}`,
          )
          logEvent('tengu_bridge_work_secret_failed', {})
          // Can't ack (needs the JWT we failed to decode). stopWork uses OAuth,
          // so it's callable here — prevents XAUTOCLAIM from re-delivering this
          // poisoned item every reclaim_older_than_ms cycle.
          completedWorkIds.add(work.id)
          trackCleanup(
            stopWorkWithRetry(
              api,
              environmentId,
              work.id,
              logger,
              backoffConfig.stopWorkBaseDelayMs,
            ),
          )
          // Respect capacity throttle before retrying — without a sleep here,
          // repeated decode failures at capacity would tight-loop at
          // poll-request speed (work != null skips the !work sleep above).
          if (atCapacityBeforeSwitch) {
            const cap = capacityWake.signal()
            if (pollConfig.non_exclusive_heartbeat_interval_ms > 0) {
              await heartbeatActiveWorkItems()
              await sleep(
                pollConfig.non_exclusive_heartbeat_interval_ms,
                cap.signal,
              )
            } else if (
              pollConfig.multisession_poll_interval_ms_at_capacity > 0
            ) {
              await sleep(
                pollConfig.multisession_poll_interval_ms_at_capacity,
                cap.signal,
              )
            }
            cap.cleanup()
          }
          continue
        }

        await dispatchWorkItem(ctx, work, secret, statusDisplay, onSessionDone)

        // When at capacity, throttle the loop. The switch above still runs so
        // existing-session token refreshes are processed, but we sleep here
        // to avoid busy-looping. Include the capacity wake signal so the
        // sleep is interrupted immediately when a session completes.
        if (atCapacityBeforeSwitch) {
          const cap = capacityWake.signal()
          if (pollConfig.non_exclusive_heartbeat_interval_ms > 0) {
            await heartbeatActiveWorkItems()
            await sleep(
              pollConfig.non_exclusive_heartbeat_interval_ms,
              cap.signal,
            )
          } else if (pollConfig.multisession_poll_interval_ms_at_capacity > 0) {
            await sleep(
              pollConfig.multisession_poll_interval_ms_at_capacity,
              cap.signal,
            )
          }
          cap.cleanup()
        }
      } catch (err) {
        if (loopSignal.aborted) {
          break
        }

        // Fatal errors (401/403) — no point retrying, auth won't fix itself.
        // Official 2.1.243 #55: mid-session poll 404 remints the same env
        // (`pn`) unless the last session already crashed idle (`N && empty`)
        // or the error is an expiry type. Official `An()` is an imported
        // sync predicate with no in-module body / no gate string — 243
        // product path is ON.
        if (err instanceof BridgeFatalError) {
          if (
            err.status === 404 &&
            !isExpiredErrorType(err.errorType) &&
            !(ctx.sessionCrashed && activeSessions.size === 0)
          ) {
            if (reregisterAttempts < MAX_ENV_REREGISTER_ATTEMPTS) {
              reregisterAttempts++
              logger.logVerbose(
                `Server no longer has this environment \u2014 re-registering (attempt ${reregisterAttempts}/${MAX_ENV_REREGISTER_ATTEMPTS})`,
              )
              const remint = await reregisterEnvironment({
                api,
                config,
                environmentId,
                activeSessions,
                attempt: reregisterAttempts,
                signal: loopSignal,
              })
              if (loopSignal.aborted) {
                break
              }
              if (remint.outcome !== 'fatal') {
                if (remint.outcome === 'reregistered') {
                  ctx.currentEnvironmentSecret = remint.environmentSecret
                  envJustReregistered = true
                  const previous = new Map(pendingRequeues)
                  pendingRequeues.clear()
                  for (const sessionId of remint.pendingRequeues) {
                    pendingRequeues.set(
                      sessionId,
                      (previous.get(sessionId) ?? 0) + 1,
                    )
                  }
                }
                logger.logVerbose(
                  remint.outcome === 'reregistered'
                    ? 'Environment re-registered; resuming poll.'
                    : 'Re-registration failed; retrying after backoff.',
                )
                await sleep(
                  Math.max(
                    addJitter(backoffConfig.connInitialMs * reregisterAttempts),
                    Math.min(
                      remint.outcome === 'transient'
                        ? (remint.retryAfterMs ?? 0)
                        : 0,
                      backoffConfig.connCapMs,
                    ),
                  ),
                  loopSignal,
                )
                continue
              }
            } else {
              logEvent('tengu_bridge_env_reregister', {
                attempt: reregisterAttempts,
                outcome:
                  'gave_up' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              })
              logForDiagnosticsNoPII('error', 'bridge_env_reregister', {
                outcome: 'gave_up',
              })
            }
          }
          ctx.fatalExit = true
          if (err.status !== 401 && isExpiredErrorType(err.errorType)) {
            logger.logStatus(formatExpiredReconnectMessage(err.message))
          } else if (isSuppressible403(err)) {
            // Cosmetic 403 errors (e.g., external_poll_sessions scope,
            // environments:manage permission) — don't show to user
            logForDebugging(
              `[bridge:work] Suppressed 403 error: ${err.message}`,
            )
          } else if (isEnvironmentGone(err) && crashedSessionIds.size > 0) {
            for (const line of formatOfflineCleanupMessages({
              crashedSessionCount: crashedSessionIds.size,
              keptWorktreePaths: [...keptOfflineWorktrees],
            })) {
              logger.logStatus(line)
            }
          } else {
            logger.logError(err.message)
            logError(err)
          }
          logEvent('tengu_bridge_fatal_error', {
            status: err.status,
            error_type:
              err.errorType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          logForDiagnosticsNoPII(
            isExpiredErrorType(err.errorType) ? 'info' : 'error',
            'bridge_fatal_error',
            { status: err.status, error_type: err.errorType },
          )
          break
        }

        const errMsg = describeAxiosError(err)
        rcLog(
          `poll error: ${errMsg}` +
            ` isConn=${isConnectionError(err)} isServer=${isServerError(err)}` +
            ` activeSessions=${activeSessions.size}`,
        )

        if (isConnectionError(err) || isServerError(err)) {
          const now = Date.now()

          // Detect system sleep/wake: if the gap since the last poll error
          // greatly exceeds the expected backoff, the machine likely slept.
          // Reset error tracking so the bridge retries with a fresh budget.
          if (
            lastPollErrorTime !== null &&
            now - lastPollErrorTime >
              pollSleepDetectionThresholdMs(backoffConfig)
          ) {
            logForDebugging(
              `[bridge:work] Detected system sleep (${Math.round((now - lastPollErrorTime) / 1000)}s gap), resetting error budget`,
            )
            logForDiagnosticsNoPII('info', 'bridge_poll_sleep_detected', {
              gapMs: now - lastPollErrorTime,
            })
            connErrorStart = null
            connBackoff = 0
            generalErrorStart = null
            generalBackoff = 0
          }
          lastPollErrorTime = now

          if (!connErrorStart) {
            connErrorStart = now
          }
          const elapsed = now - connErrorStart
          if (elapsed >= backoffConfig.connGiveUpMs) {
            logger.logError(
              `Server unreachable for ${Math.round(elapsed / 60_000)} minutes, giving up.`,
            )
            logEvent('tengu_bridge_poll_give_up', {
              error_type:
                'connection' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              elapsed_ms: elapsed,
            })
            logForDiagnosticsNoPII('error', 'bridge_poll_give_up', {
              error_type: 'connection',
              elapsed_ms: elapsed,
            })
            ctx.fatalExit = true
            break
          }

          // Reset the other track when switching error types
          generalErrorStart = null
          generalBackoff = 0

          connBackoff = connBackoff
            ? Math.min(connBackoff * 2, backoffConfig.connCapMs)
            : backoffConfig.connInitialMs
          const delay = addJitter(connBackoff)
          logger.logVerbose(
            `Connection error, retrying in ${formatDelay(delay)} (${Math.round(elapsed / 1000)}s elapsed): ${errMsg}`,
          )
          logger.updateReconnectingStatus(
            formatDelay(delay),
            formatDuration(elapsed),
          )
          // The poll_due heartbeat-loop exit leaves a healthy lease exposed to
          // this backoff path. Heartbeat before each sleep so /poll outages
          // (the VerifyEnvironmentSecretAuth DB path heartbeat was introduced
          // to avoid) don't kill the 300s lease TTL. No-op when activeSessions
          // is empty or heartbeat is disabled.
          if (getPollIntervalConfig().non_exclusive_heartbeat_interval_ms > 0) {
            await heartbeatActiveWorkItems()
          }
          await sleep(delay, loopSignal)
        } else {
          const now = Date.now()

          // Sleep detection for general errors (same logic as connection errors)
          if (
            lastPollErrorTime !== null &&
            now - lastPollErrorTime >
              pollSleepDetectionThresholdMs(backoffConfig)
          ) {
            logForDebugging(
              `[bridge:work] Detected system sleep (${Math.round((now - lastPollErrorTime) / 1000)}s gap), resetting error budget`,
            )
            logForDiagnosticsNoPII('info', 'bridge_poll_sleep_detected', {
              gapMs: now - lastPollErrorTime,
            })
            connErrorStart = null
            connBackoff = 0
            generalErrorStart = null
            generalBackoff = 0
          }
          lastPollErrorTime = now

          if (!generalErrorStart) {
            generalErrorStart = now
          }
          const elapsed = now - generalErrorStart
          if (elapsed >= backoffConfig.generalGiveUpMs) {
            logger.logError(
              `Persistent errors for ${Math.round(elapsed / 60_000)} minutes, giving up.`,
            )
            logEvent('tengu_bridge_poll_give_up', {
              error_type:
                'general' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              elapsed_ms: elapsed,
            })
            logForDiagnosticsNoPII('error', 'bridge_poll_give_up', {
              error_type: 'general',
              elapsed_ms: elapsed,
            })
            ctx.fatalExit = true
            break
          }

          // Reset the other track when switching error types
          connErrorStart = null
          connBackoff = 0

          generalBackoff = generalBackoff
            ? Math.min(generalBackoff * 2, backoffConfig.generalCapMs)
            : backoffConfig.generalInitialMs
          const delay = addJitter(generalBackoff)
          logger.logVerbose(
            `Poll failed, retrying in ${formatDelay(delay)} (${Math.round(elapsed / 1000)}s elapsed): ${errMsg}`,
          )
          logger.updateReconnectingStatus(
            formatDelay(delay),
            formatDuration(elapsed),
          )
          if (getPollIntervalConfig().non_exclusive_heartbeat_interval_ms > 0) {
            await heartbeatActiveWorkItems()
          }
          await sleep(delay, loopSignal)
        }
      }
    }

    await runBridgeLoopShutdown(ctx, statusDisplay)
  } finally {
    signal.removeEventListener('abort', onExternalAbort)
  }
}

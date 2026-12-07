import { join } from 'path'
import { getRemoteSessionUrl } from '../../constants/product.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { logForDebugging } from '../../utils/debug.js'
import { logForDiagnosticsNoPII } from '../../utils/diagLogs.js'
import { isEnvTruthy, isInProtectedNamespace } from '../../utils/envUtils.js'
import { errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { getSettingsForSource } from '../../utils/settings/settings.js'
import {
  createAgentWorktree,
  removeAgentWorktree,
} from '../../utils/worktree.js'
import { validateBridgeId } from '../bridgeApi.js'
import { deriveBridgeChildGrantRoles } from '../bridgeChildGrants.js'
import { formatDuration } from '../bridgeStatusUtil.js'
import { getChildLogsRoot } from '../childLogsDir.js'
import { getPollIntervalConfig } from '../pollConfig.js'
import { rcLog } from '../rcDebugLog.js'
import { registerWorkerWithRetry } from '../replBridgeTransport.js'
import { toCompatSessionId, toInfraSessionId } from '../sessionIdCompat.js'
import {
  parseSessionOriginRoles,
  readBridgeSessionTags,
} from '../sessionOriginTags.js'
import { safeFilenameId } from '../sessionRunner.js'
import {
  DEFAULT_SESSION_TIMEOUT_MS,
  type SessionDoneStatus,
  type SessionHandle,
  type WorkResponse,
  type WorkSecret,
} from '../types.js'
import {
  buildCCRv2SdkUrl,
  buildSdkUrl,
  registerWorker,
  sameSessionId,
} from '../workSecret.js'
import type { BridgeLoopContext, StatusDisplayController } from './loopState.js'
import {
  forcedStopTracker,
  onSessionTimeout,
  raceDiskCleanupDeadline,
  stopWorkWithRetry,
} from './restartAndShutdown.js'
import {
  deriveSessionTitle,
  fetchSessionTitle,
  STATUS_UPDATE_INTERVAL_MS,
  safeSpawn,
} from './types.js'

export function createStatusDisplayController(
  ctx: BridgeLoopContext,
): StatusDisplayController {
  const {
    config,
    logger,
    activeSessions,
    sessionCompatIds,
    sessionStartTimes,
  } = ctx
  let statusUpdateTimer: ReturnType<typeof setInterval> | null = null

  /** Refresh the inline status display. Shows idle or active depending on state. */
  function updateStatusDisplay(): void {
    // Push the session count (no-op when maxSessions === 1) so the
    // next renderStatusLine tick shows the current count.
    logger.updateSessionCount(
      activeSessions.size,
      config.maxSessions,
      config.spawnMode,
    )

    // Push per-session activity into the multi-session display.
    for (const [sid, handle] of activeSessions) {
      const act = handle.currentActivity
      if (act) {
        logger.updateSessionActivity(sessionCompatIds.get(sid) ?? sid, act)
      }
    }

    if (activeSessions.size === 0) {
      logger.updateIdleStatus()
      return
    }

    // Show the most recently started session that is still actively working.
    // Sessions whose current activity is 'result' or 'error' are between
    // turns — the CLI emitted its result but the process stays alive waiting
    // for the next user message.  Skip updating so the status line keeps
    // whatever state it had (Attached / session title).
    const [sessionId, handle] = [...activeSessions.entries()].pop()!
    const startTime = sessionStartTimes.get(sessionId)
    if (!startTime) return

    const activity = handle.currentActivity
    if (!activity || activity.type === 'result' || activity.type === 'error') {
      // Session is between turns — keep current status (Attached/titled).
      // In multi-session mode, still refresh so bullet-list activities stay current.
      if (config.maxSessions > 1) logger.refreshDisplay()
      return
    }

    const elapsed = formatDuration(Date.now() - startTime)

    // Build trail from recent tool activities (last 5)
    const trail = handle.activities
      .filter(a => a.type === 'tool_start')
      .slice(-5)
      .map(a => a.summary)

    logger.updateSessionStatus(sessionId, elapsed, activity, trail)
  }

  /** Stop the status display update ticker. */
  function stopStatusUpdates(): void {
    if (statusUpdateTimer) {
      clearInterval(statusUpdateTimer)
      statusUpdateTimer = null
    }
  }

  /** Start the status display update ticker. */
  function startStatusUpdates(): void {
    stopStatusUpdates()
    // Call immediately so the first transition (e.g. Connecting → Ready)
    // happens without delay, avoiding concurrent timer races.
    updateStatusDisplay()
    statusUpdateTimer = setInterval(
      updateStatusDisplay,
      STATUS_UPDATE_INTERVAL_MS,
    )
  }

  return {
    updateStatusDisplay,
    startStatusUpdates,
    stopStatusUpdates,
  }
}

export function createOnSessionDone(
  ctx: BridgeLoopContext,
  statusDisplay: StatusDisplayController,
): (
  sessionId: string,
  startTime: number,
  handle: SessionHandle,
) => (status: SessionDoneStatus) => void {
  const {
    config,
    environmentId,
    api,
    logger,
    controller,
    loopSignal,
    backoffConfig,
    activeSessions,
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
    crashedSessionIds,
    keptOfflineWorktrees,
    titleWriter,
    capacityWake,
    tokenRefresh,
    trackCleanup,
  } = ctx

  return function onSessionDone(
    sessionId: string,
    startTime: number,
    handle: SessionHandle,
  ): (status: SessionDoneStatus) => void {
    return (rawStatus: SessionDoneStatus): void => {
      const workId = sessionWorkIds.get(sessionId)
      rcLog(
        `session done: sessionId=${sessionId} workId=${workId ?? 'none'} status=${rawStatus}` +
          ` wasTimedOut=${timedOutSessions.has(sessionId)} duration=${Math.round((Date.now() - startTime) / 1000)}s` +
          ` stderr=${handle.lastStderr.length > 0 ? handle.lastStderr.join('\\n').slice(0, 500) : '(none)'}`,
      )
      activeSessions.delete(sessionId)
      sessionStartTimes.delete(sessionId)
      sessionWorkIds.delete(sessionId)
      sessionIngressTokens.delete(sessionId)
      const compatId = sessionCompatIds.get(sessionId) ?? sessionId
      sessionCompatIds.delete(sessionId)
      titleWriter.forget(compatId)
      logger.removeSession(compatId)
      titledSessions.delete(compatId)
      derivedTitles.delete(compatId)
      v2Sessions.delete(sessionId)
      // Clear per-session timeout timer
      const timer = sessionTimers.get(sessionId)
      if (timer) {
        clearTimeout(timer)
        sessionTimers.delete(sessionId)
      }
      // Clear token refresh timer
      tokenRefresh?.cancel(sessionId)
      // Wake the at-capacity sleep so the bridge can accept new work immediately
      capacityWake.wake()

      // If the session was killed by the timeout watchdog, treat it as a
      // failed session (not a server/shutdown interrupt) so we still call
      // stopWork and archiveSession below.
      const wasTimedOut = timedOutSessions.delete(sessionId)
      const status: SessionDoneStatus =
        wasTimedOut && rawStatus === 'interrupted' ? 'failed' : rawStatus
      const durationMs = Date.now() - startTime

      // Official `f` / `X` / `N` / `G` — crash keeps the worktree so an
      // offline env-gone fatal can tell the user where the files are.
      const crashedOffline =
        status === 'failed' && !loopSignal.aborted && !wasTimedOut
      // #1924 / official `Er(h)` + `forced_stops_per_hour`: when a child
      // crashes unexpectedly, call stopWork(..., force=true) within the hourly
      // crash budget so the server re-dispatches new messages promptly.
      const crashCountInLastHour =
        crashedOffline && workId ? forcedStopTracker.record(sessionId) : 0
      const forcedStopsLimit = getPollIntervalConfig().forced_stops_per_hour
      const shouldForceStop =
        crashCountInLastHour > 0 && crashCountInLastHour <= forcedStopsLimit

      logForDebugging(
        `[bridge:session] sessionId=${sessionId} workId=${workId ?? 'unknown'} exited status=${status} duration=${formatDuration(durationMs)}`,
      )
      logEvent('tengu_bridge_session_done', {
        status:
          status as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        duration_ms: durationMs,
        count: crashCountInLastHour,
        limit: forcedStopsLimit,
      })
      logForDiagnosticsNoPII('info', 'bridge_session_done', {
        status,
        duration_ms: durationMs,
      })

      // Clear the status display before printing final log
      logger.clearStatus()
      statusDisplay.stopStatusUpdates()

      // Build error message from stderr if available
      const stderrSummary =
        handle.lastStderr.length > 0 ? handle.lastStderr.join('\n') : undefined
      let failureMessage: string | undefined

      switch (status) {
        case 'completed':
          logger.logSessionComplete(sessionId, durationMs)
          break
        case 'failed':
          // Skip failure log during shutdown — the child exits non-zero when
          // killed, which is expected and not a real failure.
          // Also skip for timeout-killed sessions — the timeout watchdog
          // already logged a clear timeout message.
          if (!wasTimedOut && !loopSignal.aborted) {
            failureMessage = stderrSummary ?? 'Process exited with error'
            logger.logSessionFailed(sessionId, failureMessage)
            if (
              crashCountInLastHour > forcedStopsLimit &&
              forcedStopsLimit > 0
            ) {
              logger.logStatus(
                `session failed ${crashCountInLastHour} times in the last hour \u00B7 a new message may take up to 10 minutes to restart it`,
              )
            }
            logError(new Error(`Bridge session failed: ${failureMessage}`))
          }
          break
        case 'interrupted':
          logger.logVerbose(`Session ${sessionId} interrupted`)
          break
      }

      // Notify the server that this work item is done. Skip for interrupted
      // sessions — interrupts are either server-initiated (the server already
      // knows) or caused by bridge shutdown (which calls stopWork() separately).
      if (status !== 'interrupted' && workId) {
        trackCleanup(
          stopWorkWithRetry(
            api,
            environmentId,
            workId,
            logger,
            backoffConfig.stopWorkBaseDelayMs,
            shouldForceStop,
          ),
        )
        completedWorkIds.add(workId)
      }

      if (crashedOffline) {
        crashedSessionIds.add(sessionId)
        ctx.sessionCrashed = true
      }

      const wt = sessionWorktrees.get(sessionId)
      if (wt) {
        sessionWorktrees.delete(sessionId)
        if (crashedOffline) {
          logger.logStatus(
            `kept worktree ${wt.worktreePath} \u00b7 session crashed`,
          )
          if (failureMessage?.includes('transport closed')) {
            keptOfflineWorktrees.add(wt.worktreePath)
          }
        } else {
          trackCleanup(
            raceDiskCleanupDeadline(
              removeAgentWorktree(
                wt.worktreePath,
                wt.worktreeBranch,
                wt.gitRoot,
                wt.hookBased,
              ).catch((err: unknown) =>
                logger.logVerbose(
                  `Failed to remove worktree ${wt.worktreePath}: ${errorMessage(err)}`,
                ),
              ),
              `removeAgentWorktree(${wt.worktreePath})`,
            ),
          )
        }
      }

      // Lifecycle decision: in multi-session mode, keep the bridge running
      // after a session completes. In single-session mode, abort the poll
      // loop so the bridge exits cleanly.
      if (status !== 'interrupted' && !loopSignal.aborted) {
        if (config.spawnMode !== 'single-session') {
          // Multi-session: archive the completed session so it doesn't linger
          // as stale in the web UI. archiveSession is idempotent (409 if already
          // archived), so double-archiving at shutdown is safe.
          // sessionId arrived as cse_* from the work poll (infrastructure-layer
          // tag). archiveSession hits /v1/sessions/{id}/archive which is the
          // compat surface and validates TagSession (session_*). Re-tag — same
          // UUID underneath.
          trackCleanup(
            api
              .archiveSession(compatId)
              .catch((err: unknown) =>
                logger.logVerbose(
                  `Failed to archive session ${sessionId}: ${errorMessage(err)}`,
                ),
              ),
          )
          logForDebugging(
            `[bridge:session] Session ${status}, returning to idle (multi-session mode)`,
          )
        } else {
          // Single-session: coupled lifecycle — tear down environment
          logForDebugging(
            `[bridge:session] Session ${status}, aborting poll loop to tear down environment`,
          )
          controller.abort()
          return
        }
      }

      if (!loopSignal.aborted) {
        statusDisplay.startStatusUpdates()
      }
    }
  }
}

export async function dispatchWorkItem(
  ctx: BridgeLoopContext,
  work: WorkResponse,
  secret: WorkSecret,
  statusDisplay: StatusDisplayController,
  onSessionDone: (
    sessionId: string,
    startTime: number,
    handle: SessionHandle,
  ) => (status: SessionDoneStatus) => void,
): Promise<void> {
  const {
    config,
    restartConfig,
    environmentId,
    api,
    spawner,
    logger,
    loopSignal,
    backoffConfig,
    initialSessionId,
    activeSessions,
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
    carriedSessionIds,
    boundedResumeSessionIds,
    titleWriter,
    tokenRefresh,
    settleInitialRequeue,
    trackCleanup,
  } = ctx

  // Explicitly acknowledge after committing to handle the work — NOT
  // before. The at-capacity guard inside case 'session' can break
  // without spawning; acking there would permanently lose the work.
  // Ack failures are non-fatal: server re-delivers, and existingHandle
  // / completedWorkIds paths handle the dedup.
  const ackWork = async (): Promise<void> => {
    logForDebugging(`[bridge:work] Acknowledging workId=${work.id}`)
    try {
      await api.acknowledgeWork(
        environmentId,
        work.id,
        secret.session_ingress_token,
      )
    } catch (err) {
      logForDebugging(
        `[bridge:work] Acknowledge failed workId=${work.id}: ${errorMessage(err)}`,
      )
    }
  }

  const workType: string = work.data.type
  switch (work.data.type) {
    case 'healthcheck':
      await ackWork()
      logForDebugging('[bridge:work] Healthcheck received')
      logger.logVerbose('Healthcheck received')
      break
    case 'session': {
      const sessionId = work.data.id
      rcLog(
        `work received: type=session sessionId=${sessionId} workId=${work.id}`,
      )
      try {
        validateBridgeId(sessionId, 'session_id')
      } catch {
        await ackWork()
        logger.logError(`Invalid session_id received: ${sessionId}`)
        break
      }

      // If the session is already running, deliver the fresh token so
      // the child process can reconnect its WebSocket with the new
      // session ingress token. This handles the case where the server
      // re-dispatches work for an existing session after the WS drops.
      const existingHandle = activeSessions.get(sessionId)
      if (existingHandle) {
        existingHandle.updateAccessToken(secret.session_ingress_token)
        sessionIngressTokens.set(sessionId, secret.session_ingress_token)
        sessionWorkIds.set(sessionId, work.id)
        // Re-schedule next refresh from the fresh JWT's expiry. onRefresh
        // branches on v2Sessions so both v1 and v2 are safe here.
        tokenRefresh?.schedule(sessionId, secret.session_ingress_token)
        logForDebugging(
          `[bridge:work] Updated access token for existing sessionId=${sessionId} workId=${work.id}`,
        )
        await ackWork()
        break
      }

      // At capacity — token refresh for existing sessions is handled
      // above, but we cannot spawn new ones. The post-switch capacity
      // sleep will throttle the loop; just break here.
      if (activeSessions.size >= config.maxSessions) {
        logForDebugging(
          `[bridge:work] At capacity (${activeSessions.size}/${config.maxSessions}), cannot spawn new session for workId=${work.id}`,
        )
        break
      }

      await ackWork()
      const spawnStartTime = Date.now()

      // CCR v2 path: register this bridge as the session worker, get the
      // epoch, and point the child at /v1/code/sessions/{id}. The child
      // already has the full v2 client (SSETransport + CCRClient) — same
      // code path environment-manager launches in containers.
      //
      // v1 path: Session-Ingress WebSocket. Uses config.sessionIngressUrl
      // (not secret.api_base_url, which may point to a remote proxy tunnel
      // that doesn't know about locally-created sessions).
      let sdkUrl: string
      let useCcrV2 = false
      let workerEpoch: number | undefined
      // Server decides per-session via the work secret; env var is the
      // ant-dev override (e.g. forcing v2 before the server flag is on).
      if (
        secret.use_code_sessions === true ||
        isEnvTruthy(process.env.CLAUDE_BRIDGE_USE_CCR_V2)
      ) {
        sdkUrl = buildCCRv2SdkUrl(config.apiBaseUrl, sessionId)
        try {
          workerEpoch = await registerWorkerWithRetry(
            sdkUrl,
            secret.session_ingress_token,
            {
              signal: loopSignal,
              registerFn: registerWorker,
            },
          )
          useCcrV2 = true
          logForDebugging(
            `[bridge:session] CCR v2: registered worker sessionId=${sessionId} epoch=${workerEpoch}`,
          )
        } catch (err) {
          const errMsg = errorMessage(err)
          if (!loopSignal.aborted) {
            logger.logError(
              `CCR v2 worker registration failed for session ${sessionId}: ${errMsg}`,
            )
            logError(new Error(`registerWorker failed: ${errMsg}`))
          }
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
        }
        if (!useCcrV2) break
      } else {
        sdkUrl = buildSdkUrl(config.sessionIngressUrl, sessionId)
      }

      // In worktree mode, on-demand sessions get an isolated git worktree
      // so concurrent sessions don't interfere with each other's file
      // changes. The pre-created initial session (if any) runs in
      // config.dir so the user's first session lands in the directory they
      // invoked `rc` from — matching the old single-session UX.
      // In same-dir and single-session modes, all sessions share config.dir.
      // Capture spawnMode before the await below — the `w` key handler
      // mutates config.spawnMode directly, and createAgentWorktree can
      // take 1-2s, so reading config.spawnMode after the await can
      // produce contradictory analytics (spawn_mode:'same-dir', in_worktree:true).
      const spawnModeAtDecision = config.spawnMode
      let sessionDir = config.dir
      let worktreeCreateMs = 0
      if (
        spawnModeAtDecision === 'worktree' &&
        (initialSessionId === undefined ||
          !sameSessionId(sessionId, initialSessionId))
      ) {
        const wtStart = Date.now()
        try {
          const wt = await createAgentWorktree(
            `bridge-${safeFilenameId(sessionId)}`,
          )
          worktreeCreateMs = Date.now() - wtStart
          sessionWorktrees.set(sessionId, {
            worktreePath: wt.worktreePath,
            worktreeBranch: wt.worktreeBranch,
            headCommit: wt.headCommit,
            gitRoot: wt.gitRoot,
            hookBased: wt.hookBased,
          })
          sessionDir = wt.worktreePath
          logForDebugging(
            `[bridge:session] Created worktree for sessionId=${sessionId} at ${wt.worktreePath}`,
          )
        } catch (err) {
          const errMsg = errorMessage(err)
          logger.logError(
            `Failed to create worktree for session ${sessionId}: ${errMsg}`,
          )
          logError(new Error(`Worktree creation failed: ${errMsg}`))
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
          break
        }
      }

      logForDebugging(
        `[bridge:session] Spawning sessionId=${sessionId} sdkUrl=${sdkUrl}`,
      )

      // compat-surface session_* form for logger/Sessions-API calls.
      // Work poll returns cse_* under v2 compat; convert before spawn so
      // the onFirstUserMessage callback can close over it.
      const compatSessionId = toCompatSessionId(sessionId)

      rcLog(
        `spawning session: sessionId=${sessionId} sdkUrl=${sdkUrl}` +
          ` useCcrV2=${useCcrV2} workerEpoch=${workerEpoch}` +
          ` dir=${sessionDir}` +
          ` accessToken=${secret.session_ingress_token ? '[REDACTED]' : 'NONE'}`,
      )
      // densable RQt autoDefault/artifact/machineSettings — stamp child env on spawn only.
      let autoDefault = false
      let artifact = false
      let machineSettings = false
      try {
        const tags = await readBridgeSessionTags(sessionId, {
          baseUrl: config.apiBaseUrl,
        })
        const roles = parseSessionOriginRoles(tags)
        const modePinned =
          getSettingsForSource('policySettings')?.permissions?.defaultMode !==
          undefined
        const grantRoles = deriveBridgeChildGrantRoles({
          roles,
          modePinned,
        })
        autoDefault = grantRoles.autoDefault
        artifact = grantRoles.artifact
        machineSettings = grantRoles.machineSettings
      } catch (err) {
        logForDebugging(
          `[bridge:session] child grant derive failed: ${errorMessage(err)}`,
          { level: 'warn' },
        )
      }
      const boundResumedTurn = boundedResumeSessionIds.has(
        toInfraSessionId(sessionId),
      )
      const spawnResult = safeSpawn(
        spawner,
        {
          sessionId,
          sdkUrl,
          accessToken: secret.session_ingress_token,
          useCcrV2,
          workerEpoch,
          autoDefault,
          artifact,
          machineSettings,
          boundResumedTurn,
          ...(restartConfig.environmentRevivedAt !== undefined
            ? { resumedTurnNotBefore: restartConfig.environmentRevivedAt }
            : {}),
          onFirstUserMessage: text => {
            // Server-set titles (--name, web rename) win. fetchSessionTitle
            // runs concurrently; if it already populated titledSessions,
            // skip. If it hasn't resolved yet, the derived title sticks —
            // acceptable since the server had no title at spawn time.
            if (titledSessions.has(compatSessionId)) return
            titledSessions.add(compatSessionId)
            const title = deriveSessionTitle(text)
            logger.setSessionTitle(compatSessionId, title)
            logForDebugging(
              `[bridge:title] derived title for ${compatSessionId}: ${title}`,
            )
            derivedTitles.set(
              compatSessionId,
              (derivedTitles.get(compatSessionId) ?? new Set()).add(title),
            )
            void titleWriter
              .update(compatSessionId, title, {
                baseUrl: config.apiBaseUrl,
              })
              .catch(err =>
                logForDebugging(
                  `[bridge:title] failed to update title for ${compatSessionId}: ${err}`,
                  { level: 'error' },
                ),
              )
          },
          onSessionTitleChanged: ({ name, byUser, atStart }) => {
            // Official 2.1.336 (#153): propagate `SessionStart` hook titles
            // (`given_by === 'session_start'`) and user renames to claude.ai/mobile.
            if (!byUser && !atStart) return
            if (atStart && titledSessions.has(compatSessionId)) return
            titledSessions.add(compatSessionId)
            logger.setSessionTitle(compatSessionId, name)
            logForDebugging(
              `[bridge:title] ${atStart ? 'session_start' : 'user'} title for ${compatSessionId}: ${name}`,
            )
            void titleWriter
              .update(compatSessionId, name, {
                baseUrl: config.apiBaseUrl,
              })
              .catch(err =>
                logForDebugging(
                  `[bridge:title] failed to update ${atStart ? 'session_start' : 'user'} title for ${compatSessionId}: ${err}`,
                  { level: 'error' },
                ),
              )
          },
        },
        sessionDir,
      )
      if (typeof spawnResult === 'string') {
        logger.logError(`Failed to spawn session ${sessionId}: ${spawnResult}`)
        // Clean up worktree if one was created for this session
        const wt = sessionWorktrees.get(sessionId)
        if (wt) {
          sessionWorktrees.delete(sessionId)
          trackCleanup(
            removeAgentWorktree(
              wt.worktreePath,
              wt.worktreeBranch,
              wt.gitRoot,
              wt.hookBased,
            ).catch((err: unknown) =>
              logger.logVerbose(
                `Failed to remove worktree ${wt.worktreePath}: ${errorMessage(err)}`,
              ),
            ),
          )
        }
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
        break
      }
      const handle = spawnResult

      const spawnDurationMs = Date.now() - spawnStartTime
      logEvent('tengu_bridge_session_started', {
        active_sessions: activeSessions.size,
        spawn_mode:
          spawnModeAtDecision as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        in_worktree: sessionWorktrees.has(sessionId),
        spawn_duration_ms: spawnDurationMs,
        worktree_create_ms: worktreeCreateMs,
        inProtectedNamespace: isInProtectedNamespace(),
      })
      logForDiagnosticsNoPII('info', 'bridge_session_started', {
        spawn_mode: spawnModeAtDecision,
        in_worktree: sessionWorktrees.has(sessionId),
        spawn_duration_ms: spawnDurationMs,
        worktree_create_ms: worktreeCreateMs,
      })

      activeSessions.set(sessionId, handle)
      carriedSessionIds.add(toInfraSessionId(sessionId))
      settleInitialRequeue(sessionId, false)
      sessionWorkIds.set(sessionId, work.id)
      sessionIngressTokens.set(sessionId, secret.session_ingress_token)
      sessionCompatIds.set(sessionId, compatSessionId)

      const startTime = Date.now()
      sessionStartTimes.set(sessionId, startTime)

      // Use a generic prompt description since we no longer get startup_context
      logger.logSessionStart(sessionId, `Session ${sessionId}`)

      // Compute the actual debug file path (mirrors sessionRunner.ts logic)
      const safeId = safeFilenameId(sessionId)
      let sessionDebugFile: string | undefined
      if (config.debugFile) {
        const ext = config.debugFile.lastIndexOf('.')
        if (ext > 0) {
          sessionDebugFile = `${config.debugFile.slice(0, ext)}-${safeId}${config.debugFile.slice(ext)}`
        } else {
          sessionDebugFile = `${config.debugFile}-${safeId}`
        }
      } else if (config.verbose || process.env.USER_TYPE === 'ant') {
        sessionDebugFile = join(
          getChildLogsRoot(),
          `bridge-session-${safeId}.log`,
        )
      }

      if (sessionDebugFile) {
        logger.logVerbose(`Debug log: ${sessionDebugFile}`)
      }

      // Register in the sessions Map before starting status updates so the
      // first render tick shows the correct count and bullet list in sync.
      logger.addSession(
        compatSessionId,
        getRemoteSessionUrl(compatSessionId, config.sessionIngressUrl),
      )

      // Start live status updates and transition to "Attached" state.
      statusDisplay.startStatusUpdates()
      logger.setAttached(compatSessionId)

      // One-shot title fetch. If the session already has a title (set via
      // --name, web rename, or /remote-control), display it and mark as
      // titled so the first-user-message fallback doesn't overwrite it.
      // Otherwise onFirstUserMessage derives one from the first prompt.
      void fetchSessionTitle(compatSessionId, config.apiBaseUrl)
        .then(title => {
          if (title && activeSessions.has(sessionId)) {
            titledSessions.add(compatSessionId)
            logger.setSessionTitle(compatSessionId, title)
            titleWriter.noteRemoteTitle(compatSessionId, title)
            logForDebugging(
              `[bridge:title] server title for ${compatSessionId}: ${title}`,
            )
          }
        })
        .catch(err =>
          logForDebugging(
            `[bridge:title] failed to fetch title for ${compatSessionId}: ${err}`,
            { level: 'error' },
          ),
        )

      // Start per-session timeout watchdog
      const timeoutMs = config.sessionTimeoutMs ?? DEFAULT_SESSION_TIMEOUT_MS
      if (timeoutMs > 0) {
        const timer = setTimeout(
          onSessionTimeout,
          timeoutMs,
          sessionId,
          timeoutMs,
          logger,
          timedOutSessions,
          handle,
        )
        sessionTimers.set(sessionId, timer)
      }

      // Schedule proactive token refresh before the JWT expires.
      // onRefresh branches on v2Sessions: v1 delivers OAuth to the
      // child, v2 triggers server re-dispatch via reconnectSession.
      if (useCcrV2) {
        v2Sessions.add(sessionId)
      }
      tokenRefresh?.schedule(sessionId, secret.session_ingress_token)

      void handle.done.then(onSessionDone(sessionId, startTime, handle))
      break
    }
    default:
      await ackWork()
      // Gracefully ignore unknown work types. The backend may send new
      // types before the bridge client is updated.
      logForDebugging(`[bridge:work] Unknown work type: ${workType}, skipping`)
      break
  }
}

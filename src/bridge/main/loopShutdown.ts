import { logEvent } from '../../services/analytics/index.js'
import { logForDebugging } from '../../utils/debug.js'
import { logForDiagnosticsNoPII } from '../../utils/diagLogs.js'
import { errorMessage } from '../../utils/errors.js'
import { sleep } from '../../utils/sleep.js'
import {
  hasWorktreeChanges,
  removeAgentWorktree,
} from '../../utils/worktree.js'
import { BridgeFatalError } from '../bridgeApi.js'
import { isEnvironmentGone } from '../envReregister.js'
import { toCompatSessionId } from '../sessionIdCompat.js'
import type { BridgeApiClient } from '../types.js'
import type { BridgeLoopContext, StatusDisplayController } from './loopState.js'
import {
  buildShutdownActiveSessionsSnapshot,
  raceDiskCleanupDeadline,
  shouldKeepWorktreeOnBridgeShutdown,
} from './restartAndShutdown.js'

export async function runBridgeLoopShutdown(
  ctx: BridgeLoopContext,
  statusDisplay: StatusDisplayController,
): Promise<void> {
  const {
    config,
    restartConfig,
    environmentId,
    api,
    logger,
    controller,
    backoffConfig,
    initialSessionId,
    loopStartTime,
    activeSessions,
    sessionWorkIds,
    sessionCompatIds,
    sessionTimers,
    sessionWorktrees,
    pendingCleanups,
    busySessionIds,
    initialPendingRequeues,
    tokenRefresh,
  } = ctx

  // Clean up
  statusDisplay.stopStatusUpdates()
  logger.clearStatus()

  const loopDurationMs = Date.now() - loopStartTime
  logEvent('tengu_bridge_shutdown', {
    active_sessions: activeSessions.size,
    loop_duration_ms: loopDurationMs,
  })
  logForDiagnosticsNoPII('info', 'bridge_shutdown', {
    active_sessions: activeSessions.size,
    loop_duration_ms: loopDurationMs,
  })

  // Graceful shutdown: kill active sessions, report them as interrupted,
  // archive sessions, then deregister the environment so the web UI shows
  // the bridge as offline.

  // Collect all session IDs to archive on exit. This includes:
  // 1. Active sessions (snapshot before killing — onSessionDone clears maps)
  // 2. The initial auto-created session (may never have had work dispatched)
  // api.archiveSession is idempotent (409 if already archived), so
  // double-archiving is safe.
  const sessionsToArchive = new Set(activeSessions.keys())
  if (initialSessionId) {
    sessionsToArchive.add(initialSessionId)
  }
  // Snapshot before killing — onSessionDone clears sessionCompatIds.
  const compatIdSnapshot = new Map(sessionCompatIds)

  // Official 2.1.328 #1613 (`chunk@315298418.js @102089`): persist active and
  // still-pending carried session IDs into bridge-pointer.json before killing
  // children so a restart within 15m immediately re-queues them.
  if (
    config.ownsPointer &&
    config.preserveOnShutdown &&
    (activeSessions.size > 0 || initialPendingRequeues.size > 0)
  ) {
    try {
      const { readBridgePointer, writeBridgePointer } = await import(
        '../bridgePointer.js'
      )
      const snapshot = buildShutdownActiveSessionsSnapshot({
        activeSessionIds: [...activeSessions.keys()],
        busySessionIds,
        pendingInitialRequeues: [...initialPendingRequeues.keys()],
        initialRequeuesPersistedAt:
          restartConfig.initialSessionRequeuesPersistedAt,
      })
      const runWrite =
        restartConfig.enqueuePointerWrite ?? (<T>(fn: () => Promise<T>) => fn())
      await raceDiskCleanupDeadline(
        runWrite(async () => {
          const existing = await readBridgePointer(config.dir, {
            noClear: true,
          })
          if (!existing) return
          const { ageMs: _age, ...rest } = existing
          await writeBridgePointer(config.dir, {
            ...rest,
            ...snapshot,
            ...(restartConfig.environmentRevivedAt !== undefined
              ? { environmentRevivedAt: restartConfig.environmentRevivedAt }
              : {}),
          })
        }),
        'shutdown persist activeSessionIds',
      )
    } catch (err) {
      logForDebugging(
        `[bridge:shutdown] failed to persist activeSessionIds: ${errorMessage(err)}`,
        { level: 'warn' },
      )
    }
  }

  if (activeSessions.size > 0) {
    logForDebugging(
      `[bridge:shutdown] Shutting down ${activeSessions.size} active session(s)`,
    )
    logger.logStatus(
      `Shutting down ${activeSessions.size} active session(s)\u2026`,
    )

    // Snapshot work IDs before killing — onSessionDone clears the maps when
    // each child exits, so we need a copy for the stopWork calls below.
    const shutdownWorkIds = new Map(sessionWorkIds)

    for (const [sessionId, handle] of activeSessions.entries()) {
      logForDebugging(
        `[bridge:shutdown] Sending SIGTERM to sessionId=${sessionId}`,
      )
      handle.kill()
    }

    const timeout = new AbortController()
    await Promise.race([
      Promise.allSettled([...activeSessions.values()].map(h => h.done)),
      sleep(backoffConfig.shutdownGraceMs ?? 30_000, timeout.signal),
    ])
    timeout.abort()

    // SIGKILL any processes that didn't respond to SIGTERM within the grace window
    for (const [sid, handle] of activeSessions.entries()) {
      logForDebugging(`[bridge:shutdown] Force-killing stuck sessionId=${sid}`)
      handle.forceKill()
    }

    // Clear any remaining session timeout and refresh timers
    for (const timer of sessionTimers.values()) {
      clearTimeout(timer)
    }
    sessionTimers.clear()
    tokenRefresh?.cancelAll()

    // Clean up any remaining worktrees from active sessions.
    // Snapshot and clear the map first so onSessionDone (which may fire
    // during the await below when handle.done resolves) won't try to
    // remove the same worktrees again.
    // Official 2.1.328 (#376): when shutting down while worktree sessions may
    // resume (`sessionMayReturn`), preserve non-hook worktrees so git-ignored
    // files like `.env` are not deleted.
    if (sessionWorktrees.size > 0) {
      const remainingWorktrees = [...sessionWorktrees.values()]
      sessionWorktrees.clear()
      const sessionMayReturn = controller.signal.aborted
      const decisions = await Promise.all(
        remainingWorktrees.map(async wt => {
          let clean = false
          if (wt.headCommit) {
            let timeoutId: ReturnType<typeof setTimeout> | undefined
            try {
              const dirty = await Promise.race([
                hasWorktreeChanges(wt.worktreePath, wt.headCommit),
                new Promise<boolean>(resolve => {
                  timeoutId = setTimeout(() => resolve(true), 3_000)
                  timeoutId.unref?.()
                }),
              ])
              clean = !dirty
            } catch {
              clean = false
            } finally {
              if (timeoutId !== undefined) clearTimeout(timeoutId)
            }
          }
          const decision = shouldKeepWorktreeOnBridgeShutdown({
            clean,
            sessionMayReturn,
            hookBased: wt.hookBased,
          })
          return { wt, decision }
        }),
      )
      const toRemove: typeof remainingWorktrees = []
      for (const { wt, decision } of decisions) {
        if (decision.keep) {
          logger.logStatus(
            `kept worktree ${wt.worktreePath} \u00b7 ${decision.reason}`,
          )
        } else {
          toRemove.push(wt)
        }
      }
      if (toRemove.length > 0) {
        logForDebugging(
          `[bridge:shutdown] Cleaning up ${toRemove.length} worktree(s)`,
        )
        await Promise.allSettled(
          toRemove.map(wt =>
            raceDiskCleanupDeadline(
              removeAgentWorktree(
                wt.worktreePath,
                wt.worktreeBranch,
                wt.gitRoot,
                wt.hookBased,
              ),
              `shutdown removeAgentWorktree(${wt.worktreePath})`,
            ),
          ),
        )
      }
    }

    // Stop all active work items so the server knows they're done
    await Promise.allSettled(
      [...shutdownWorkIds.entries()].map(([sessionId, workId]) => {
        return api.stopWork(environmentId, workId, true).catch(err => {
          if (isEnvironmentGone(err)) {
            logForDiagnosticsNoPII('warn', 'bridge_work_stop', {
              outcome: 'env_gone',
            })
          } else {
            const status =
              err instanceof BridgeFatalError ? err.status : undefined
            logForDiagnosticsNoPII('error', 'bridge_work_stop', {
              outcome: status === 403 ? 'shutdown_403' : 'shutdown_failed',
            })
          }
          logger.logVerbose(
            `Failed to stop work ${workId} for session ${sessionId}: ${errorMessage(err)}`,
          )
        })
      }),
    )
  }

  // Ensure all in-flight cleanup (stopWork, worktree removal) from
  // onSessionDone completes before deregistering — otherwise
  // process.exit() can kill them mid-flight.
  if (pendingCleanups.size > 0) {
    await Promise.allSettled([...pendingCleanups])
  }

  // densable `preserveOnShutdown && !fatal`: leave env+session alive so the
  // next `claude remote-control` (pointer reuse) or `--session-id` can resume.
  // The backend GCs stale environments via a 4h TTL (BRIDGE_LAST_POLL_TTL).
  // Archiving or deregistering would make resume a lie. Skip on fatal exit
  // (env expired, auth failed, give-up).
  if (config.preserveOnShutdown && !ctx.fatalExit) {
    logger.logStatus(
      config.spawnMode === 'single-session' && initialSessionId
        ? `Resume this session by running \`claude remote-control ${config.ownsPointer ? '--continue' : `--session-id ${initialSessionId}`}\``
        : 'Environment preserved. Restart `claude remote-control` to reconnect existing sessions.',
    )
    logForDebugging(
      `[bridge:shutdown] Skipping archive+deregister to allow resume (env ${environmentId}, spawnMode ${config.spawnMode})`,
    )
    // Official 2.1.328 (`chunk@315298418.js @105160`): mark environment offline
    // on preserved shutdown unless reloading/upgrading in place.
    const shutdownCause = await restartConfig.awaitShutdownCause?.()
    if (shutdownCause !== 'upgrade' && shutdownCause !== 'reload') {
      const apiWithOffline = api as BridgeApiClient & {
        markEnvironmentOffline?: (
          envId: string,
          envSecret: string,
        ) => Promise<void>
      }
      if (apiWithOffline.markEnvironmentOffline) {
        try {
          await apiWithOffline.markEnvironmentOffline(
            environmentId,
            ctx.currentEnvironmentSecret,
          )
          logForDebugging('[bridge:shutdown] Environment marked offline')
        } catch (err) {
          logger.logVerbose(
            err instanceof BridgeFatalError && err.status === 401
              ? 'Failed to mark environment offline: the environment credential was rejected'
              : `Failed to mark environment offline: ${errorMessage(err)}`,
          )
        }
      }
    }
    return
  }

  // Archive all known sessions so they don't linger as idle/running on the
  // server after the bridge goes offline.
  if (sessionsToArchive.size > 0) {
    logForDebugging(
      `[bridge:shutdown] Archiving ${sessionsToArchive.size} session(s)`,
    )
    await Promise.allSettled(
      [...sessionsToArchive].map(sessionId =>
        api
          .archiveSession(
            compatIdSnapshot.get(sessionId) ?? toCompatSessionId(sessionId),
          )
          .catch(err =>
            logger.logVerbose(
              `Failed to archive session ${sessionId}: ${errorMessage(err)}`,
            ),
          ),
      ),
    )
  }

  // Deregister the environment so the web UI shows the bridge as offline
  // and the Redis stream is cleaned up.
  try {
    await api.deregisterEnvironment(environmentId)
    logForDebugging(
      `[bridge:shutdown] Environment deregistered, bridge offline`,
    )
    logger.logVerbose('Environment deregistered.')
  } catch (err) {
    logger.logVerbose(`Failed to deregister environment: ${errorMessage(err)}`)
  }

  // densable `ownsPointer`: only the writer clears the file. A deferred
  // (occupying) process must not steal the live writer's pointer.
  if (config.ownsPointer) {
    const { clearBridgePointer } = await import('../bridgePointer.js')
    await clearBridgePointer(config.dir)
  }

  logger.logVerbose('Environment offline.')
}

import { randomUUID } from 'crypto'
import { homedir, hostname } from 'os'
import stripAnsi from 'strip-ansi'
import { errorMessage } from '../../utils/errors.js'
import { createBridgeApiClient } from '../bridgeApi.js'
import {
  createBridgePointerWriteQueue,
  environmentRevivedAtAfter,
  getFreshActiveSessionIds,
  isPersistedStampFresh,
  PERSISTED_SESSION_RESUME_WINDOW_MS,
} from '../bridgePointer.js'
import { createSessionSpawner } from '../sessionRunner.js'
import { getTrustedDeviceToken } from '../trustedDevice.js'
import { BRIDGE_LOGIN_ERROR, type BridgeLogger } from '../types.js'
import { runBridgeLoop } from './bridgeLoop.js'
import { requeueCarriedSessionsOnStart } from './restartAndShutdown.js'
import {
  BridgeHeadlessPermanentError,
  type BridgeRestartConfig,
  type HeadlessBridgeOpts,
  spawnScriptArgs,
} from './types.js'

/**
 * Non-interactive bridge entrypoint for the `remoteControl` daemon worker.
 *
 * Linear subset of bridgeMain(): no readline dialogs, no stdin key handlers,
 * no TUI, no process.exit(). Config comes from the caller (daemon.json), auth
 * comes via IPC (supervisor's AuthManager), logs go to the worker's stdout
 * pipe. Throws on fatal errors — the worker catches and maps permanent vs
 * transient to the right exit code.
 *
 * Resolves cleanly when `signal` aborts and the poll loop tears down.
 */
export async function runBridgeHeadlessImpl(
  opts: HeadlessBridgeOpts,
  signal: AbortSignal,
): Promise<void> {
  const { dir, log } = opts

  // Worker inherits the supervisor's CWD. chdir first so git utilities
  // (getBranch/getRemoteUrl) — which read from bootstrap CWD state set
  // below — resolve against the right repo.
  process.chdir(dir)
  const { setOriginalCwd, setCwdState, getCwdState } = await import(
    '../../bootstrap/state.js'
  )
  setOriginalCwd(dir)
  setCwdState(dir)

  const { enableConfigs, checkHasTrustDialogAccepted } = await import(
    '../../utils/config.js'
  )
  enableConfigs()
  const { initSinks } = await import('../../utils/sinks.js')
  initSinks()

  // densable 2.1.214 #43 headless: Rdr.homedir()===At() with em-dash home copy
  if (!checkHasTrustDialogAccepted()) {
    const isHomeDir = homedir() === getCwdState()
    throw new BridgeHeadlessPermanentError(
      isHomeDir
        ? `Workspace not trusted: ${dir} is the home directory, whose trust is never saved \u2014 running \`claude\` there first won't help. Run Remote Control from a project directory instead.`
        : `Workspace not trusted: ${dir}. Run \`claude\` in that directory first to accept the trust dialog.`,
    )
  }

  if (!opts.getAccessToken()) {
    // Transient — supervisor's AuthManager may pick up a token on next cycle.
    throw new Error(BRIDGE_LOGIN_ERROR)
  }

  const { getBridgeBaseUrl } = await import('../bridgeConfig.js')
  const { isInsecureNonLocalhostHttpUrl } = await import('../debugUtils.js')
  const baseUrl = getBridgeBaseUrl()
  if (isInsecureNonLocalhostHttpUrl(baseUrl)) {
    throw new BridgeHeadlessPermanentError(
      'Remote Control base URL uses HTTP. Only HTTPS or localhost HTTP is allowed.',
    )
  }
  const sessionIngressUrl =
    process.env.CLAUDE_BRIDGE_SESSION_INGRESS_URL || baseUrl

  const { getBranch, getRemoteUrl, findGitRoot } = await import(
    '../../utils/git.js'
  )
  const { hasWorktreeCreateHook } = await import('../../utils/hooks.js')

  if (opts.spawnMode === 'worktree') {
    const worktreeAvailable =
      hasWorktreeCreateHook() || findGitRoot(dir) !== null
    if (!worktreeAvailable) {
      throw new BridgeHeadlessPermanentError(
        `Worktree mode requires a git repository or WorktreeCreate hooks. Directory ${dir} has neither.`,
      )
    }
  }

  const branch = await getBranch()
  const gitRepoUrl = await getRemoteUrl()
  const machineName = hostname()
  const bridgeId = randomUUID()

  // Official 2.1.328 #1613 (`chunk@315298418.js @146500-150500`): read prior
  // standalone pointer for env reuse, environmentRevivedAt, and carried active
  // sessions on daemon headless restart.
  let reuseEnvironmentId: string | undefined
  let priorRevivedAt: number | undefined
  let carriedActiveSessionIds: string[] = []
  let carriedActiveSessionIdsPersistedAt: number | undefined
  let deferPointerWrite = false
  {
    const { readBridgePointer, decideStandalonePointerReuse } = await import(
      '../bridgePointer.js'
    )
    const prior = await readBridgePointer(dir)
    const decision = await decideStandalonePointerReuse(prior)
    if (decision.kind === 'defer') {
      deferPointerWrite = true
      log(
        `pointer writer pid ${decision.pid} still running; registering fresh env`,
      )
    } else if (decision.kind === 'reuse' && prior) {
      const nowMs = Date.now()
      reuseEnvironmentId = decision.environmentId
      priorRevivedAt = environmentRevivedAtAfter(prior, nowMs)
      const fresh = getFreshActiveSessionIds(prior, nowMs)
      carriedActiveSessionIds = fresh.sessionIds
      carriedActiveSessionIdsPersistedAt = fresh.persistedAt
    }
  }

  const config: BridgeRestartConfig = {
    dir,
    machineName,
    branch,
    gitRepoUrl,
    maxSessions: opts.capacity,
    spawnMode: opts.spawnMode,
    verbose: false,
    sandbox: opts.sandbox,
    bridgeId,
    workerType: 'claude_code',
    environmentId: randomUUID(),
    reuseEnvironmentId,
    apiBaseUrl: baseUrl,
    sessionIngressUrl,
    sessionTimeoutMs: opts.sessionTimeoutMs,
  }

  const api = createBridgeApiClient({
    baseUrl,
    getAccessToken: opts.getAccessToken,
    runnerVersion: MACRO.VERSION,
    onDebug: log,
    onAuth401: opts.onAuth401,
    getTrustedDeviceToken,
  })

  let environmentId: string
  let environmentSecret: string
  let environmentSecretExpiresIn: number | undefined
  try {
    const reg = await api.registerBridgeEnvironment(config)
    environmentId = reg.environment_id
    environmentSecret = reg.environment_secret
    environmentSecretExpiresIn = reg.environment_secret_expires_in
  } catch (err) {
    // Transient — let supervisor backoff-retry.
    throw new Error(`Bridge registration failed: ${errorMessage(err)}`)
  }

  const reusedEnv =
    reuseEnvironmentId !== undefined && environmentId === reuseEnvironmentId
  if (reusedEnv && priorRevivedAt !== undefined) {
    config.environmentRevivedAt = priorRevivedAt
  }
  const requeued = await requeueCarriedSessionsOnStart({
    api,
    environmentId,
    reusedEnvironment: reusedEnv,
    carriedSessionIds: carriedActiveSessionIds,
    signal,
    log,
  })
  if (requeued.carriedSessionIds.length > 0) {
    config.carriedSessionIds = requeued.carriedSessionIds
  }
  if (requeued.initialSessionRequeues.length > 0) {
    config.initialSessionRequeues = requeued.initialSessionRequeues
    config.initialSessionRequeuesPersistedAt =
      carriedActiveSessionIdsPersistedAt
  }

  const spawner = createSessionSpawner({
    execPath: process.execPath,
    scriptArgs: spawnScriptArgs(),
    env: process.env,
    verbose: false,
    sandbox: opts.sandbox,
    permissionMode: opts.permissionMode,
    onDebug: log,
  })

  const logger = createHeadlessBridgeLogger(log)
  logger.printBanner(config, environmentId)

  let initialSessionId: string | undefined
  if (opts.createSessionOnStart) {
    const { createBridgeSession } = await import('../createSession.js')
    try {
      const sid = await createBridgeSession({
        environmentId,
        title: opts.name,
        ...(opts.forkFromTitle !== undefined
          ? { forkFromTitle: opts.forkFromTitle }
          : {}),
        events: [],
        gitRepoUrl,
        branch,
        signal,
        baseUrl,
        getAccessToken: opts.getAccessToken,
        permissionMode: opts.permissionMode,
      })
      if (sid) {
        initialSessionId = sid
        log(`created initial session ${sid}`)
      }
    } catch (err) {
      log(`session pre-creation failed (non-fatal): ${errorMessage(err)}`)
    }
  }

  let pointerRefreshTimer: ReturnType<typeof setInterval> | null = null
  if (!deferPointerWrite) {
    if (reuseEnvironmentId && !reusedEnv) {
      log(
        `env reuse mismatch: requested ${reuseEnvironmentId}, backend returned ${environmentId}; existing sessions will not reconnect`,
      )
    }
    const { writeBridgePointer } = await import('../bridgePointer.js')
    const { ownProcStartAsync } = await import(
      '../../utils/genericProcessUtils.js'
    )
    const pointerPayload: import('../bridgePointer.js').BridgePointer = {
      sessionId: initialSessionId ?? '',
      environmentId,
      source: 'standalone',
      pid: process.pid,
      procStart: await ownProcStartAsync(),
      ...(config.environmentRevivedAt !== undefined
        ? { environmentRevivedAt: config.environmentRevivedAt }
        : {}),
      ...(requeued.abortedRemaining.length > 0
        ? {
            activeSessionIds: requeued.abortedRemaining,
            activeSessionIdsPersistedAt: carriedActiveSessionIdsPersistedAt,
          }
        : {}),
    }
    if (await writeBridgePointer(dir, pointerPayload)) {
      config.preserveOnShutdown = true
      config.ownsPointer = true
      config.enqueuePointerWrite = createBridgePointerWriteQueue()
      const enqueueWrite = config.enqueuePointerWrite
      pointerRefreshTimer = setInterval(
        () => {
          void ownProcStartAsync().then(procStart =>
            enqueueWrite(() => {
              if (signal.aborted) return Promise.resolve(false)
              if (
                pointerPayload.activeSessionIds !== undefined &&
                (pointerPayload.activeSessionIdsPersistedAt === undefined ||
                  !isPersistedStampFresh(
                    pointerPayload.activeSessionIdsPersistedAt,
                    Date.now(),
                    PERSISTED_SESSION_RESUME_WINDOW_MS,
                  ))
              ) {
                delete pointerPayload.activeSessionIds
                delete pointerPayload.activeSessionIdsPersistedAt
              }
              return writeBridgePointer(dir, { ...pointerPayload, procStart })
            }),
          )
        },
        60 * 60 * 1000,
      )
      pointerRefreshTimer.unref?.()
    }
  }

  try {
    await runBridgeLoop(
      config,
      environmentId,
      environmentSecret,
      api,
      spawner,
      logger,
      signal,
      undefined,
      initialSessionId,
      async () => opts.getAccessToken(),
      environmentSecretExpiresIn,
    )
  } finally {
    if (pointerRefreshTimer !== null) {
      clearInterval(pointerRefreshTimer)
    }
  }
}

/** BridgeLogger adapter that routes everything to a single line-log fn (ANSI-stripped for log files, #337). */
function createHeadlessBridgeLogger(log: (s: string) => void): BridgeLogger {
  const cleanLog = (s: string): void => log(stripAnsi(s))
  const noop = (): void => {}
  return {
    printBanner: (cfg, envId) =>
      cleanLog(
        `registered environmentId=${envId} dir=${cfg.dir} spawnMode=${cfg.spawnMode} capacity=${cfg.maxSessions}`,
      ),
    logSessionStart: (id, _prompt) => cleanLog(`session start ${id}`),
    logSessionComplete: (id, ms) =>
      cleanLog(`session complete ${id} (${ms}ms)`),
    logSessionFailed: (id, err) => cleanLog(`session failed ${id}: ${err}`),
    logStatus: cleanLog,
    logVerbose: cleanLog,
    logError: s => cleanLog(`error: ${s}`),
    logReconnected: ms => cleanLog(`reconnected after ${ms}ms`),
    addSession: (id, _url) => cleanLog(`session attached ${id}`),
    removeSession: id => cleanLog(`session detached ${id}`),
    updateIdleStatus: noop,
    updateReconnectingStatus: noop,
    updateSessionStatus: noop,
    updateSessionActivity: noop,
    updateSessionCount: noop,
    updateFailedStatus: noop,
    setSpawnModeDisplay: noop,
    setRepoInfo: noop,
    setDebugLogPath: noop,
    setAttached: noop,
    setSessionTitle: noop,
    clearStatus: noop,
    toggleQr: noop,
    refreshDisplay: noop,
  }
}

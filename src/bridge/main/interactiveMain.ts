import { feature } from 'bun:bundle'
import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'
import { homedir, hostname } from 'os'
import { basename, resolve } from 'path'
import { shutdownDatadog } from '../../services/analytics/datadog.js'
import { shutdown1PEventLogging } from '../../services/analytics/firstPartyEventLogger.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
  logEventAsync,
} from '../../services/analytics/index.js'
import { logForDebugging } from '../../utils/debug.js'
import { logForDiagnosticsNoPII } from '../../utils/diagLogs.js'
import { errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { sleep } from '../../utils/sleep.js'
import {
  BridgeFatalError,
  createBridgeApiClient,
  stripGitUrlCredentials,
  validateBridgeId,
} from '../bridgeApi.js'
import { isInsecureNonLocalhostHttpUrl } from '../debugUtils.js'
import {
  createBridgePointerWriteQueue,
  environmentRevivedAtAfter,
  getFreshActiveSessionIds,
  isPersistedStampFresh,
  PERSISTED_SESSION_RESUME_WINDOW_MS,
} from '../bridgePointer.js'
import { createBridgeLogger } from '../bridgeUI.js'
import { getPollIntervalConfig } from '../pollConfig.js'
import { toInfraSessionId } from '../sessionIdCompat.js'
import {
  computeBridgeSettingsBinding,
  createSessionSpawner,
} from '../sessionRunner.js'
import { getTrustedDeviceToken } from '../trustedDevice.js'
import { BRIDGE_LOGIN_ERROR, type SpawnMode } from '../types.js'
import { sameSessionId } from '../workSecret.js'
import { runBridgeLoop } from './bridgeLoop.js'
import {
  askRemoteControlQuestion,
  formatUnansweredRemoteControlQuestion,
  parseArgs,
  printHelp,
} from './cliArgs.js'
import { requeueCarriedSessionsOnStart } from './restartAndShutdown.js'
import {
  BRIDGE_EXIT_CODE_REGISTRATION_FAILED,
  type BridgeRestartConfig,
  isMultiSessionSpawnEnabled,
  resolveBridgeExitCode,
  SPAWN_SESSIONS_DEFAULT,
  spawnScriptArgs,
} from './types.js'

export async function bridgeMainImpl(args: string[]): Promise<void> {
  const parsed = parseArgs(args)

  if (parsed.help) {
    await printHelp()
    return
  }
  if (parsed.error) {
    console.error(`Error: ${parsed.error}`)
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(1)
  }

  const {
    verbose,
    sandbox,
    debugFile,
    sessionTimeoutMs,
    permissionMode,
    chrome,
    name,
    spawnMode: parsedSpawnMode,
    capacity: parsedCapacity,
    createSessionInDir: parsedCreateSessionInDir,
    sessionId: parsedSessionId,
    settings: parsedSettings,
    continueSession,
  } = parsed

  // #1846: Validate --settings <file> and pin its SHA-256 binding so any later
  // modification prevents new sessions from starting until restart.
  let pinnedSettingsFile: string | undefined
  let pinnedSettingsBinding: string | undefined
  if (parsedSettings !== undefined) {
    const resolvedSettings = resolve(parsedSettings)
    try {
      const content = readFileSync(resolvedSettings, 'utf8')
      JSON.parse(content)
      pinnedSettingsFile = resolvedSettings
      pinnedSettingsBinding = computeBridgeSettingsBinding(
        resolvedSettings,
        content,
      )
      logForDiagnosticsNoPII('info', 'bridge_verb_settings')
    } catch (err) {
      logForDiagnosticsNoPII('error', 'bridge_verb_settings', {
        outcome: 'invalid_settings',
      })
      console.error(
        `Error: Remote Control did not start, because sessions would skip part or all of the --settings file ${parsedSettings}: ${errorMessage(err)}`,
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
  }
  // Mutable so --continue can set it from the pointer file. The #20460
  // resume flow below then treats it the same as an explicit --session-id.
  let resumeSessionId = parsedSessionId
  // When --continue found a pointer, this is the directory it came from
  // (may be a worktree sibling, not `dir`). On resume-flow deterministic
  // failure, clear THIS file so --continue doesn't keep hitting the same
  // dead session. Undefined for explicit --session-id (leaves pointer alone).
  let resumePointerDir: string | undefined

  const usedMultiSessionFeature =
    parsedSpawnMode !== undefined ||
    parsedCapacity !== undefined ||
    parsedCreateSessionInDir !== undefined

  // Validate permission mode early so the user gets an error before
  // the bridge starts polling for work.
  if (permissionMode !== undefined) {
    const { PERMISSION_MODES } = await import('../../types/permissions.js')
    const valid: readonly string[] = PERMISSION_MODES
    if (!valid.includes(permissionMode)) {
      console.error(
        `Error: Invalid permission mode '${permissionMode}'. Valid modes: ${valid.join(', ')}`,
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
  }

  const dir = resolve('.')

  // The bridge fast-path bypasses init.ts, so we must enable config reading
  // before any code that transitively calls getGlobalConfig()
  const { enableConfigs, checkHasTrustDialogAccepted } = await import(
    '../../utils/config.js'
  )
  enableConfigs()

  // Initialize analytics and error reporting sinks. The bridge bypasses the
  // setup() init flow, so we call initSinks() directly to attach sinks here.
  const { initSinks } = await import('../../utils/sinks.js')
  initSinks()

  // Gate-aware validation: --spawn / --capacity / --create-session-in-dir require
  // the multi-session gate. parseArgs has already validated flag combinations;
  // here we only check the gate since that requires an async GrowthBook call.
  // Runs after enableConfigs() (GrowthBook cache reads global config) and after
  // initSinks() so the denial event can be enqueued.
  const multiSessionEnabled = await isMultiSessionSpawnEnabled()
  if (usedMultiSessionFeature && !multiSessionEnabled) {
    await logEventAsync('tengu_bridge_multi_session_denied', {
      used_spawn: parsedSpawnMode !== undefined,
      used_capacity: parsedCapacity !== undefined,
      used_create_session_in_dir: parsedCreateSessionInDir !== undefined,
    })
    // logEventAsync only enqueues — process.exit() discards buffered events.
    // Flush explicitly, capped at 500ms to match gracefulShutdown.ts.
    // (sleep() doesn't unref its timer, but process.exit() follows immediately
    // so the ref'd timer can't delay shutdown.)
    await Promise.race([
      Promise.all([shutdown1PEventLogging(), shutdownDatadog()]),
      sleep(500, undefined, { unref: true }),
    ]).catch(() => {})
    console.error(
      'Error: Multi-session Remote Control is not enabled for your account yet.',
    )
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(1)
  }

  // Set the bootstrap CWD so that trust checks, project config lookups, and
  // git utilities (getBranch, getRemoteUrl) resolve against the correct path.
  const { setOriginalCwd, setCwdState, getCwdState } = await import(
    '../../bootstrap/state.js'
  )
  setOriginalCwd(dir)
  setCwdState(dir)

  // The bridge bypasses main.tsx (which renders the interactive TrustDialog via showSetupScreens).
  // Official 2.1.352 (#349): in interactive TTY terminals (outside the home dir),
  // prompt with a folder trust menu that starts on No; otherwise fail fast.
  if (!checkHasTrustDialogAccepted()) {
    const isHomeDir = homedir() === getCwdState()
    if (!isHomeDir && process.stdin.isTTY && process.stdout.isTTY) {
      const { promptCliFolderTrustMenu } = await import(
        '../../components/TrustDialog/cliTrustMenu.js'
      )
      const accepted = await promptCliFolderTrustMenu({
        folderPath: dir,
        commandName: 'remote-control',
      })
      if (accepted) {
        const { saveCurrentProjectConfig } = await import(
          '../../utils/config.js'
        )
        const { setSessionTrustAccepted } = await import(
          '../../bootstrap/state.js'
        )
        saveCurrentProjectConfig(current => ({
          ...current,
          hasTrustDialogAccepted: true,
        }))
        setSessionTrustAccepted(true)
      } else {
        console.error(
          "Remote Control didn't start because this folder isn't trusted.",
        )
        // eslint-disable-next-line custom-rules/no-process-exit
        process.exit(1)
      }
    } else {
      console.error(
        isHomeDir
          ? `Error: Workspace not trusted. ${dir} is your home directory, and for security home-directory trust is never saved, so running \`claude\` here first won't help. Run \`claude rc\` from a project directory instead (run \`claude\` there once to accept the trust dialog).`
          : `Error: Workspace not trusted. Please run \`claude\` in ${dir} first to review and accept the workspace trust dialog.`,
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
  }

  // Resolve auth
  const { clearOAuthTokenCache, checkAndRefreshOAuthTokenIfNeeded } =
    await import('../../utils/auth.js')
  const { getBridgeAccessToken, getBridgeBaseUrl } = await import(
    '../bridgeConfig.js'
  )

  const bridgeToken = getBridgeAccessToken()
  if (!bridgeToken) {
    console.error(BRIDGE_LOGIN_ERROR)
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(1)
  }

  // First-time remote dialog — explain what bridge does and get consent
  const {
    getGlobalConfig,
    saveGlobalConfig,
    getCurrentProjectConfig,
    saveCurrentProjectConfig,
  } = await import('../../utils/config.js')
  if (!getGlobalConfig().remoteDialogSeen) {
    console.log(
      '\nTake this session with you and pick up right where you left off on any device.\nOpen the Code tab in the Claude mobile app, or visit claude.ai/code in a browser.\n\nThe session keeps running on this machine. Use your other devices as a remote\ncontrol. Press Ctrl+C to stop.\n',
    )
    const answer = await askRemoteControlQuestion(
      'Enable Remote Control? (y/n) ',
    )
    if (answer === undefined) {
      const where = process.stdin.isTTY ? '' : ' at a terminal'
      console.error(
        formatUnansweredRemoteControlQuestion(
          'Enable Remote Control?',
          `Run \`claude remote-control\`${where} and answer y once; it won't ask again.`,
        ),
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
    const normalized = answer.trim().toLowerCase()
    if (normalized !== 'y' && normalized !== 'yes') {
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(0)
    }
    saveGlobalConfig(current => {
      if (current.remoteDialogSeen) return current
      return { ...current, remoteDialogSeen: true }
    })
  }

  // --continue: resolve the most recent session from the crash-recovery
  // pointer and chain into the #20460 --session-id flow. Worktree-aware:
  // checks current dir first (fast path, zero exec), then fans out to git
  // worktree siblings if that misses — the REPL bridge writes to
  // getOriginalCwd() which EnterWorktreeTool/activeWorktreeSession can
  // point at a worktree while the user's shell is at the repo root.
  // KAIROS-gated at parseArgs — continueSession is always false in external
  // builds, so this block tree-shakes.
  if (feature('KAIROS') && continueSession) {
    const { readBridgePointerAcrossWorktrees } = await import(
      '../bridgePointer.js'
    )
    const found = await readBridgePointerAcrossWorktrees(dir)
    if (!found) {
      console.error(
        `Error: No recent session found in this directory or its worktrees. Run \`claude remote-control\` to start a new one.`,
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
    const { pointer, dir: pointerDir } = found
    const ageMin = Math.round(pointer.ageMs / 60_000)
    const ageStr = ageMin < 60 ? `${ageMin}m` : `${Math.round(ageMin / 60)}h`
    const fromWt = pointerDir !== dir ? ` from worktree ${pointerDir}` : ''
    console.error(
      `Resuming session ${pointer.sessionId} (${ageStr} ago)${fromWt}\u2026`,
    )
    resumeSessionId = pointer.sessionId
    // Track where the pointer came from so the #20460 exit(1) paths below
    // clear the RIGHT file on deterministic failure — otherwise --continue
    // would keep hitting the same dead session. May be a worktree sibling.
    resumePointerDir = pointerDir
  }

  // In production, baseUrl is the Anthropic API (from OAuth config).
  // CLAUDE_BRIDGE_BASE_URL overrides this for ant local dev only.
  const baseUrl = getBridgeBaseUrl()

  // For non-localhost targets, require HTTPS to protect credentials.
  if (isInsecureNonLocalhostHttpUrl(baseUrl)) {
    console.error(
      'Error: Remote Control base URL uses HTTP. Only HTTPS or localhost HTTP is allowed.',
    )
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(1)
  }

  // Session ingress URL for WebSocket connections. In production this is the
  // same as baseUrl (Envoy routes /v1/session_ingress/* to session-ingress).
  // Locally, session-ingress runs on a different port (9413) than the
  // contain-provide-api (8211), so CLAUDE_BRIDGE_SESSION_INGRESS_URL must be
  // set explicitly. Ant-only, matching CLAUDE_BRIDGE_BASE_URL.
  const sessionIngressUrl =
    process.env.CLAUDE_BRIDGE_SESSION_INGRESS_URL || baseUrl

  const { getBranch, getRemoteUrl, findGitRoot } = await import(
    '../../utils/git.js'
  )

  // Precheck worktree availability for the first-run dialog and the `w`
  // toggle. Unconditional so we know upfront whether worktree is an option.
  const { hasWorktreeCreateHook } = await import('../../utils/hooks.js')
  const isGitRepo = findGitRoot(dir) !== null
  const worktreeAvailable = hasWorktreeCreateHook() || isGitRepo

  // Load saved per-project spawn-mode preference. Gated by multiSessionEnabled
  // so a GrowthBook rollback cleanly reverts users to single-session —
  // otherwise a saved pref would silently re-enable multi-session behavior
  // (worktree isolation, 32 max sessions, w toggle) despite the gate being off.
  // Also guard against a stale worktree pref left over from when this dir WAS
  // a git repo (or the user copied config) — clear it on disk so the warning
  // doesn't repeat on every launch.
  let savedSpawnMode = multiSessionEnabled
    ? getCurrentProjectConfig().remoteControlSpawnMode
    : undefined
  if (savedSpawnMode === 'worktree' && !worktreeAvailable) {
    console.error(
      'Warning: Saved spawn mode is worktree but this directory is not a git repository. Falling back to same-dir.',
    )
    savedSpawnMode = undefined
    saveCurrentProjectConfig(current => {
      if (current.remoteControlSpawnMode === undefined) return current
      return { ...current, remoteControlSpawnMode: undefined }
    })
  }

  // First-run spawn-mode choice: ask once per project when the choice is
  // meaningful (gate on, both modes available, no explicit override, not
  // resuming). Saves to ProjectConfig so subsequent runs skip this.
  if (
    multiSessionEnabled &&
    !savedSpawnMode &&
    worktreeAvailable &&
    parsedSpawnMode === undefined &&
    !resumeSessionId &&
    process.stdin.isTTY
  ) {
    // densable 2.1.218 first-run spawn dialog (SEA strings exact)
    console.log(
      `\nRemote Control is launching in spawn mode, which lets you start new sessions in this project from claude.ai/code or the Claude mobile app. Learn more: https://code.claude.com/docs/en/remote-control\n\n` +
        `Spawn mode for this project:\n` +
        `  [1] same-dir \u2014 sessions share the current directory (default)\n` +
        `  [2] worktree \u2014 each session gets an isolated git worktree\n\n` +
        `This can be changed later or explicitly set with --spawn=same-dir or --spawn=worktree.\n`,
    )
    const answer = await askRemoteControlQuestion('Choose [1/2] (default: 1): ')
    if (answer === undefined) {
      console.error(
        formatUnansweredRemoteControlQuestion(
          'Choose [1/2] (default: 1):',
          'Run `claude remote-control` again or pass `--spawn=same-dir` or `--spawn=worktree`.',
        ),
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
    const chosen: 'same-dir' | 'worktree' =
      answer.trim() === '2' ? 'worktree' : 'same-dir'
    savedSpawnMode = chosen
    logEvent('tengu_bridge_spawn_mode_chosen', {
      spawn_mode:
        chosen as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    saveCurrentProjectConfig(current => {
      if (current.remoteControlSpawnMode === chosen) return current
      return { ...current, remoteControlSpawnMode: chosen }
    })
  }

  // Determine effective spawn mode.
  // Precedence: resume > explicit --spawn > saved project pref > gate default
  // - resuming via --continue / --session-id: always single-session (resume
  //   targets one specific session in its original directory)
  // - explicit --spawn flag: use that value directly (does not persist)
  // - saved ProjectConfig.remoteControlSpawnMode: set by first-run dialog or `w`
  // - default with gate on: same-dir (persistent multi-session, shared cwd)
  // - default with gate off: single-session (unchanged legacy behavior)
  // Track how spawn mode was determined, for rollout analytics.
  type SpawnModeSource = 'resume' | 'flag' | 'saved' | 'gate_default'
  let spawnModeSource: SpawnModeSource
  let spawnMode: SpawnMode
  if (resumeSessionId) {
    spawnMode = 'single-session'
    spawnModeSource = 'resume'
  } else if (parsedSpawnMode !== undefined) {
    spawnMode = parsedSpawnMode
    spawnModeSource = 'flag'
  } else if (savedSpawnMode !== undefined) {
    spawnMode = savedSpawnMode
    spawnModeSource = 'saved'
  } else {
    spawnMode = multiSessionEnabled ? 'same-dir' : 'single-session'
    spawnModeSource = 'gate_default'
  }
  if (spawnModeSource === 'saved' && multiSessionEnabled) {
    console.log(
      `Spawn mode: ${spawnMode} (saved for this folder${process.stdin.isTTY === true ? '; press w to change' : ''})`,
    )
  }
  const maxSessions =
    spawnMode === 'single-session'
      ? 1
      : (parsedCapacity ?? SPAWN_SESSIONS_DEFAULT)
  // Pre-create an empty session on start so the user has somewhere to type
  // immediately, running in the current directory (exempted from worktree
  // creation in the spawn loop). On by default; --no-create-session-in-dir
  // opts out for a pure on-demand server where every session is isolated.
  // The effectiveResumeSessionId guard at the creation site handles the
  // resume case (skip creation when resume succeeded; fall through to
  // fresh creation on env-mismatch fallback).
  const preCreateSession = parsedCreateSessionInDir ?? true

  // densable `!S&&fe`: leftover standalone pointer is reused on the next
  // `claude remote-control` (no --session-id) so the next message reconnects.
  // Live writer pid → defer the write (fresh env, no split-brain). Do NOT
  // clear the leftover pointer — that was the opposite of crash-reuse.
  let leftoverReuseEnvironmentId: string | undefined
  let leftoverSessionId: string | undefined
  let leftoverEnvironmentRevivedAt: number | undefined
  let carriedActiveSessionIds: string[] = []
  let carriedActiveSessionIdsPersistedAt: number | undefined
  let deferPointerWrite = false
  let occupyingPointer: Awaited<
    ReturnType<typeof import('../bridgePointer.js').readBridgePointer>
  > = null
  if (!resumeSessionId && preCreateSession) {
    const { readBridgePointer, decideStandalonePointerReuse } = await import(
      '../bridgePointer.js'
    )
    const prior = await readBridgePointer(dir)
    const decision = await decideStandalonePointerReuse(prior)
    if (decision.kind === 'defer') {
      deferPointerWrite = true
      logForDebugging(
        `[bridge:init] Pointer writer pid ${decision.pid} still running; registering a fresh env and deferring pointer write`,
      )
    } else if (decision.kind === 'reuse') {
      leftoverReuseEnvironmentId = decision.environmentId
      leftoverSessionId = decision.sessionId
      if (prior) {
        const nowMs = Date.now()
        leftoverEnvironmentRevivedAt = environmentRevivedAtAfter(prior, nowMs)
        const fresh = getFreshActiveSessionIds(prior, nowMs)
        carriedActiveSessionIds = fresh.sessionIds
        carriedActiveSessionIdsPersistedAt = fresh.persistedAt
      }
      logForDebugging(
        `[bridge:init] Found prior environment ${leftoverReuseEnvironmentId} in pointer (ageMs=${decision.ageMs}); requesting reuse on registration`,
      )
    }
  }

  // Worktree mode requires either git or WorktreeCreate/WorktreeRemove hooks.
  // Only reachable via explicit --spawn=worktree (default is same-dir);
  // saved worktree pref was already guarded above.
  if (spawnMode === 'worktree' && !worktreeAvailable) {
    console.error(
      `Error: Worktree mode requires a git repository or WorktreeCreate hooks configured. Use --spawn=session for single-session mode.`,
    )
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(1)
  }

  const branch = await getBranch()
  const gitRepoUrl = await getRemoteUrl()
  const machineName = hostname()
  const bridgeId = randomUUID()

  const { handleOAuth401Error } = await import('../../utils/auth.js')
  const api = createBridgeApiClient({
    baseUrl,
    getAccessToken: getBridgeAccessToken,
    runnerVersion: MACRO.VERSION,
    onDebug: logForDebugging,
    onAuth401: handleOAuth401Error,
    getTrustedDeviceToken,
  })

  // When resuming a session via --session-id, fetch it to learn its
  // environment_id and reuse that for registration (idempotent on the
  // backend). Left undefined otherwise — the backend rejects
  // client-generated UUIDs and will allocate a fresh environment.
  // Leftover standalone pointer (no --session-id) also sets this so the
  // next `claude remote-control` reuses the crashed env.
  // feature('KAIROS') gate: --session-id is ant-only; parseArgs already
  // rejects the flag when the gate is off, so resumeSessionId is always
  // undefined here in external builds — this guard is for tree-shaking.
  let reuseEnvironmentId: string | undefined = leftoverReuseEnvironmentId
  if (feature('KAIROS') && resumeSessionId) {
    // Occupancy: another live remote-control already serving this session
    // or its environment → exit rather than split-brain. densable reads
    // with noClear so a stale file is not deleted mid-check.
    {
      const { readBridgePointer } = await import('../bridgePointer.js')
      const occupyDir = resumePointerDir ?? dir
      const candidate = await readBridgePointer(occupyDir, { noClear: true })
      occupyingPointer = null
      if (candidate?.pid !== undefined && candidate.pid !== process.pid) {
        const { isProcessRunning, isSameProcessAsync } = await import(
          '../../utils/genericProcessUtils.js'
        )
        if (
          isProcessRunning(candidate.pid) &&
          (await isSameProcessAsync(candidate.pid, candidate.procStart))
        ) {
          occupyingPointer = candidate
          if (sameSessionId(candidate.sessionId, resumeSessionId)) {
            console.error(
              `Error: Session ${resumeSessionId} is already being served by another \`claude remote-control\` instance (pid ${candidate.pid}) in ${occupyDir}. Use that terminal, or stop it first.`,
            )
            // eslint-disable-next-line custom-rules/no-process-exit
            process.exit(1)
          }
          deferPointerWrite = true
        }
      }
    }
    try {
      validateBridgeId(resumeSessionId, 'sessionId')
    } catch {
      console.error(
        `Error: Invalid session ID "${resumeSessionId}". Session IDs must not contain unsafe characters.`,
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
    // Proactively refresh the OAuth token — getBridgeSession uses raw axios
    // without the withOAuthRetry 401-refresh logic. An expired-but-present
    // token would otherwise produce a misleading "not found" error.
    await checkAndRefreshOAuthTokenIfNeeded()
    clearOAuthTokenCache()
    // densable getBridgeSessionOrStatus is not invented — local
    // getBridgeSessionWithNotFound already returns {session, notFound}.
    const { getBridgeSessionWithNotFound } = await import('../createSession.js')
    const { session, notFound } = await getBridgeSessionWithNotFound(
      resumeSessionId,
      {
        baseUrl,
        getAccessToken: getBridgeAccessToken,
      },
    )
    if (!session) {
      // Session gone on server → pointer is stale. Clear it so the user
      // isn't re-prompted next launch. (Explicit --session-id leaves the
      // pointer alone — it's an independent file they may not even have.)
      // resumePointerDir may be a worktree sibling — clear THAT file.
      if (notFound && resumePointerDir) {
        const { clearBridgePointer } = await import('../bridgePointer.js')
        await clearBridgePointer(resumePointerDir)
      }
      console.error(
        notFound
          ? `Error: Session ${resumeSessionId} not found. It may have been archived or expired.`
          : `Error: Could not reach the server to look up session ${resumeSessionId}. Check your network or run \`claude /login\`, then try again.`,
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
    if (!session.environment_id) {
      if (resumePointerDir) {
        const { clearBridgePointer } = await import('../bridgePointer.js')
        await clearBridgePointer(resumePointerDir)
      }
      console.error(
        `Error: Session ${resumeSessionId} has no environment_id. It may never have been attached to a bridge.`,
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
    reuseEnvironmentId = session.environment_id
    if (
      occupyingPointer &&
      occupyingPointer.pid !== undefined &&
      occupyingPointer.pid !== process.pid &&
      reuseEnvironmentId === occupyingPointer.environmentId
    ) {
      const occupyDir = resumePointerDir ?? dir
      console.error(
        `Error: Environment ${reuseEnvironmentId} is already being served by another \`claude remote-control\` instance (pid ${occupyingPointer.pid}) in ${occupyDir}. Use that terminal, or stop it first.`,
      )
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
    logForDebugging(
      `[bridge:init] Resuming session ${resumeSessionId} on environment ${reuseEnvironmentId}`,
    )
  }

  const config: BridgeRestartConfig = {
    dir,
    machineName,
    branch,
    gitRepoUrl,
    maxSessions,
    spawnMode,
    verbose,
    sandbox,
    bridgeId,
    workerType: 'claude_code',
    environmentId: randomUUID(),
    reuseEnvironmentId,
    apiBaseUrl: baseUrl,
    sessionIngressUrl,
    debugFile,
    sessionTimeoutMs,
    chrome,
  }

  logForDebugging(
    `[bridge:init] bridgeId=${bridgeId}${reuseEnvironmentId ? ` reuseEnvironmentId=${reuseEnvironmentId}` : ''} dir=${dir} branch=${branch} gitRepoUrl=${stripGitUrlCredentials(gitRepoUrl)} machine=${machineName}`,
  )
  logForDebugging(
    `[bridge:init] apiBaseUrl=${baseUrl} sessionIngressUrl=${sessionIngressUrl}`,
  )
  logForDebugging(
    `[bridge:init] sandbox=${sandbox}${debugFile ? ` debugFile=${debugFile}` : ''}`,
  )

  // Register the bridge environment before entering the poll loop.
  let environmentId: string
  let environmentSecret: string
  let environmentSecretExpiresIn: number | undefined
  try {
    const reg = await api.registerBridgeEnvironment(config)
    environmentId = reg.environment_id
    environmentSecret = reg.environment_secret
    environmentSecretExpiresIn = reg.environment_secret_expires_in
  } catch (err) {
    logEvent('tengu_bridge_registration_failed', {
      status: err instanceof BridgeFatalError ? err.status : undefined,
    })
    // Registration failures are fatal — print a clean message instead of a stack trace.
    console.error(
      err instanceof BridgeFatalError && err.status === 404
        ? 'Remote Control environments are not available for your account.'
        : `Error: ${errorMessage(err)}`,
    )
    // Official 2.1.325 #2350 (`SLa = 69`): exit with 69 (EX_UNAVAILABLE) when
    // registration fails so a service manager can restart `claude remote-control`.
    // eslint-disable-next-line custom-rules/no-process-exit
    process.exit(BRIDGE_EXIT_CODE_REGISTRATION_FAILED)
  }

  // Tracks whether the --session-id resume flow completed successfully.
  // Used below to skip fresh session creation and seed initialSessionId.
  // Cleared on env mismatch so we gracefully fall back to a new session.
  let effectiveResumeSessionId: string | undefined
  // densable `pe` — leftover standalone session adopted after env reuse
  // (no --session-id). Transient reconnect keeps the pointer; all-fatal
  // Hoe drops the adopted session and falls through to a fresh create.
  let adoptedSessionId: string | undefined
  let unattemptedRequeueIds: string[] = []
  if (leftoverReuseEnvironmentId) {
    if (environmentId !== leftoverReuseEnvironmentId) {
      if (carriedActiveSessionIds.length > 0) {
        await requeueCarriedSessionsOnStart({
          api,
          environmentId,
          reusedEnvironment: false,
          carriedSessionIds: carriedActiveSessionIds,
        })
      }
      logForDebugging(
        `Bridge env reuse mismatch: requested ${leftoverReuseEnvironmentId}, backend returned ${environmentId}.`,
        { level: 'warn' },
      )
      console.warn(
        'Warning: Could not reuse the previous environment. Existing claude.ai/code sessions from the previous run will not reconnect.',
      )
      const { clearBridgePointer } = await import('../bridgePointer.js')
      await clearBridgePointer(dir)
    } else {
      if (leftoverEnvironmentRevivedAt !== undefined) {
        config.environmentRevivedAt = leftoverEnvironmentRevivedAt
      }
      if (carriedActiveSessionIds.length > 0) {
        const requeued = await requeueCarriedSessionsOnStart({
          api,
          environmentId,
          reusedEnvironment: true,
          carriedSessionIds: carriedActiveSessionIds,
        })
        config.carriedSessionIds = requeued.carriedSessionIds
        if (requeued.initialSessionRequeues.length > 0) {
          config.initialSessionRequeues = requeued.initialSessionRequeues
          config.initialSessionRequeuesPersistedAt =
            carriedActiveSessionIdsPersistedAt
        }
        unattemptedRequeueIds = requeued.abortedRemaining
      }
      const { writeBridgePointer, readBridgePointer } = await import(
        '../bridgePointer.js'
      )
      const { ownProcStartAsync } = await import(
        '../../utils/genericProcessUtils.js'
      )
      const wrote = await writeBridgePointer(dir, {
        sessionId: leftoverSessionId ?? '',
        environmentId,
        source: 'standalone',
        pid: process.pid,
        procStart: await ownProcStartAsync(),
        ...(config.environmentRevivedAt !== undefined
          ? { environmentRevivedAt: config.environmentRevivedAt }
          : {}),
        ...(unattemptedRequeueIds.length > 0
          ? {
              activeSessionIds: unattemptedRequeueIds,
              activeSessionIdsPersistedAt: carriedActiveSessionIdsPersistedAt,
            }
          : {}),
      })
      config.preserveOnShutdown = wrote
      config.ownsPointer = wrote
      if (wrote) {
        const raced = await readBridgePointer(dir, { noClear: true })
        if (raced && raced.pid !== undefined && raced.pid !== process.pid) {
          logForDebugging(
            `[bridge:init] Lost pointer write race to pid ${raced.pid}; backing off`,
            { level: 'error' },
          )
          console.error(
            `Error: Another \`claude remote-control\` instance (pid ${raced.pid}) is already running in this directory. Exiting to avoid a split-brain conflict.`,
          )
          // eslint-disable-next-line custom-rules/no-process-exit
          process.exit(1)
        }
      }
      adoptedSessionId = leftoverSessionId
      if (adoptedSessionId) {
        const infraAdoptId = toInfraSessionId(adoptedSessionId)
        const adoptCandidates =
          infraAdoptId === adoptedSessionId
            ? [adoptedSessionId]
            : [adoptedSessionId, infraAdoptId]
        let adopted = false
        const adoptErrors: unknown[] = []
        for (const candidateId of adoptCandidates) {
          try {
            await api.reconnectSession(environmentId, candidateId)
            logForDebugging(
              `[bridge:init] Adopted session ${candidateId} re-queued via bridge/reconnect`,
            )
            adopted = true
            break
          } catch (err) {
            adoptErrors.push(err)
            logForDebugging(
              `[bridge:init] reconnectSession(${candidateId}) failed: ${errorMessage(err)}`,
            )
          }
        }
        if (!adopted) {
          if (
            adoptErrors.length > 0 &&
            adoptErrors.every(err => err instanceof BridgeFatalError)
          ) {
            adoptedSessionId = undefined
          } else {
            logForDebugging(
              '[bridge:init] reconnectSession transient failure; session will be picked up passively once its lease expires',
              { level: 'warn' },
            )
          }
        }
      }
    }
  }
  if (feature('KAIROS') && resumeSessionId) {
    if (reuseEnvironmentId && environmentId !== reuseEnvironmentId) {
      // Backend returned a different environment_id — the original env
      // expired or was reaped. Reconnect won't work against the new env
      // (session is bound to the old one). Log to sentry for visibility
      // and fall through to fresh session creation on the new env.
      logError(
        new Error(
          `Bridge resume env mismatch: requested ${reuseEnvironmentId}, backend returned ${environmentId}. Falling back to fresh session.`,
        ),
      )
      console.warn(
        `Warning: Could not resume session ${resumeSessionId} — its environment has expired. Creating a fresh session instead.`,
      )
      // Don't deregister — we're going to use this new environment.
      // effectiveResumeSessionId stays undefined → fresh session path below.
    } else {
      // Force-stop any stale worker instances for this session and re-queue
      // it so our poll loop picks it up. Must happen after registration so
      // the backend knows a live worker exists for the environment.
      //
      // The pointer stores a session_* ID but /bridge/reconnect looks
      // sessions up by their infra tag (cse_*) when ccr_v2_compat_enabled
      // is on. Try both; the conversion is a no-op if already cse_*.
      const infraResumeId = toInfraSessionId(resumeSessionId)
      const reconnectCandidates =
        infraResumeId === resumeSessionId
          ? [resumeSessionId]
          : [resumeSessionId, infraResumeId]
      let reconnected = false
      let lastReconnectErr: unknown
      for (const candidateId of reconnectCandidates) {
        try {
          await api.reconnectSession(environmentId, candidateId)
          logForDebugging(
            `[bridge:init] Session ${candidateId} re-queued via bridge/reconnect`,
          )
          effectiveResumeSessionId = resumeSessionId
          reconnected = true
          // --session-id resume preserves the env but does not claim the
          // pointer unless the later write (gated by !deferPointerWrite)
          // succeeds — a live occupying writer keeps ownsPointer=false.
          config.preserveOnShutdown = true
          config.ownsPointer = false
          break
        } catch (err) {
          lastReconnectErr = err
          logForDebugging(
            `[bridge:init] reconnectSession(${candidateId}) failed: ${errorMessage(err)}`,
          )
        }
      }
      if (!reconnected) {
        const err = lastReconnectErr

        // Do NOT deregister on transient reconnect failure — at this point
        // environmentId IS the session's own environment. Deregistering
        // would make retry impossible. The backend's 4h TTL cleans up.
        const isFatal = err instanceof BridgeFatalError
        // Clear pointer only on fatal reconnect failure. Transient failures
        // ("try running the same command again") should keep the pointer so
        // next launch re-prompts — that IS the retry mechanism.
        if (resumePointerDir && isFatal) {
          const { clearBridgePointer } = await import('../bridgePointer.js')
          await clearBridgePointer(resumePointerDir)
        }
        console.error(
          isFatal
            ? `Error: ${errorMessage(err)}`
            : `Error: Failed to reconnect session ${resumeSessionId}: ${errorMessage(err)}\nThe session may still be resumable — try running the same command again.`,
        )
        // eslint-disable-next-line custom-rules/no-process-exit
        process.exit(1)
      }
    }
  }

  logForDebugging(
    `[bridge:init] Registered, server environmentId=${environmentId}`,
  )
  const startupPollConfig = getPollIntervalConfig()
  logEvent('tengu_bridge_started', {
    max_sessions: config.maxSessions,
    has_debug_file: !!config.debugFile,
    sandbox: config.sandbox,
    verbose: config.verbose,
    heartbeat_interval_ms:
      startupPollConfig.non_exclusive_heartbeat_interval_ms,
    spawn_mode:
      config.spawnMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    spawn_mode_source:
      spawnModeSource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    multi_session_gate: multiSessionEnabled,
    pre_create_session: preCreateSession,
    worktree_available: worktreeAvailable,
  })
  logForDiagnosticsNoPII('info', 'bridge_started', {
    max_sessions: config.maxSessions,
    sandbox: config.sandbox,
    spawn_mode: config.spawnMode,
  })

  const logger = createBridgeLogger({ verbose })

  const spawner = createSessionSpawner({
    execPath: process.execPath,
    scriptArgs: spawnScriptArgs(),
    env: process.env,
    verbose,
    sandbox,
    debugFile,
    permissionMode,
    chrome,
    settingsFile: pinnedSettingsFile,
    settingsBinding: pinnedSettingsBinding,
    onDebug: logForDebugging,
    onActivity: (sessionId, activity) => {
      logForDebugging(
        `[bridge:activity] sessionId=${sessionId} ${activity.type} ${activity.summary}`,
      )
    },
    // Official 2.1.333 #290: surface held/released/dropped peer & script message notices in terminal.
    onChildWarning: (_sessionId, warning) => {
      if (logger.logWarning) {
        logger.logWarning(warning)
      } else {
        logger.logStatus(`Warning: ${warning}`)
      }
    },
    onPermissionRequest: (sessionId, request, _accessToken) => {
      logForDebugging(
        `[bridge:perm] sessionId=${sessionId} tool=${request.request.tool_name} request_id=${request.request_id} (not auto-approving)`,
      )
    },
  })
  const { parseGitHubRepository } = await import(
    '../../utils/detectRepository.js'
  )
  const ownerRepo = gitRepoUrl ? parseGitHubRepository(gitRepoUrl) : null
  // Use the repo name from the parsed owner/repo, or fall back to the dir basename
  const repoName = ownerRepo ? ownerRepo.split('/').pop()! : basename(dir)
  logger.setRepoInfo(repoName, isGitRepo ? branch : '')

  // `w` toggle is available iff we're in a multi-session mode AND worktree
  // is a valid option. When unavailable, the mode suffix and hint are hidden.
  const toggleAvailable = spawnMode !== 'single-session' && worktreeAvailable
  if (toggleAvailable) {
    // Safe cast: spawnMode is not single-session (checked above), and the
    // saved-worktree-in-non-git guard + exit check above ensure worktree
    // is only reached when available.
    logger.setSpawnModeDisplay(spawnMode as 'same-dir' | 'worktree')
  }

  // Listen for keys: space toggles QR code, w toggles spawn mode
  const onStdinData = (data: Buffer): void => {
    if (data[0] === 0x03 || data[0] === 0x04) {
      // Ctrl+C / Ctrl+D — trigger graceful shutdown
      process.emit('SIGINT')
      return
    }
    if (data[0] === 0x20 /* space */) {
      logger.toggleQr()
      return
    }
    if (data[0] === 0x77 /* 'w' */) {
      if (!toggleAvailable) return
      const newMode: 'same-dir' | 'worktree' =
        config.spawnMode === 'same-dir' ? 'worktree' : 'same-dir'
      config.spawnMode = newMode
      logEvent('tengu_bridge_spawn_mode_toggled', {
        spawn_mode:
          newMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      logger.logStatus(
        `${
          newMode === 'worktree'
            ? 'Spawn mode: worktree (new sessions get isolated git worktrees)'
            : 'Spawn mode: same-dir (new sessions share the current directory)'
        }. Saved for this folder; w switches back.`,
      )
      logger.setSpawnModeDisplay(newMode)
      logger.refreshDisplay()
      saveCurrentProjectConfig(current => {
        if (current.remoteControlSpawnMode === newMode) return current
        return { ...current, remoteControlSpawnMode: newMode }
      })
      return
    }
  }
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true)
    process.stdin.resume()
    process.stdin.on('data', onStdinData)
  }

  const controller = new AbortController()
  const onSigint = (): void => {
    logForDebugging('[bridge:shutdown] SIGINT received, shutting down')
    controller.abort()
  }
  const onSigterm = (): void => {
    logForDebugging('[bridge:shutdown] SIGTERM received, shutting down')
    controller.abort()
  }
  // Official 2.1.333 #245: handle SIGHUP and stdio stream errors gracefully
  // (detach terminal writes and trigger clean deregister shutdown instead of
  // crashing on EPIPE and leaving the machine shown as online).
  const onSighup = (): void => {
    logForDebugging('[bridge:shutdown] SIGHUP received, shutting down')
    logger.detachTerminal?.()
    process.stdin.off('data', onStdinData)
    process.stdin.pause()
    controller.abort()
  }
  const onStdioError = (err: unknown): void => {
    logger.detachTerminal?.()
    if (controller.signal.aborted) return
    controller.abort()
    const msg = `Stopping Remote Control: lost its input or output (${errorMessage(err)})`
    logForDebugging(`[bridge:shutdown] ${msg}`, { level: 'error' })
    try {
      process.stderr.write(`${msg}\n`)
    } catch {
      // stderr itself may be the closed pipe
    }
  }
  process.on('SIGINT', onSigint)
  process.on('SIGTERM', onSigterm)
  process.on('SIGHUP', onSighup)
  const watchedStreams = [process.stdin, process.stdout, process.stderr]
  for (const stream of watchedStreams) {
    stream.on('error', onStdioError)
  }

  // Auto-create an empty session so the user has somewhere to type
  // immediately (matching /remote-control behavior). Controlled by
  // preCreateSession: on by default; --no-create-session-in-dir opts out.
  // densable `fe&&!xt&&!pe`: skip when --session-id resume or leftover
  // adopt succeeded. Env-mismatch fallback still creates a fresh session.
  let initialSessionId: string | null =
    (feature('KAIROS') && effectiveResumeSessionId
      ? effectiveResumeSessionId
      : null) ??
    adoptedSessionId ??
    null
  if (preCreateSession && !effectiveResumeSessionId && !adoptedSessionId) {
    const { createBridgeSession } = await import('../createSession.js')
    try {
      initialSessionId = await createBridgeSession({
        environmentId,
        title: name,
        events: [],
        gitRepoUrl,
        branch,
        signal: controller.signal,
        baseUrl,
        getAccessToken: getBridgeAccessToken,
        permissionMode,
      })
      if (initialSessionId) {
        logForDebugging(
          `[bridge:init] Created initial session ${initialSessionId}`,
        )
      }
    } catch (err) {
      logForDebugging(
        `[bridge:init] Session creation failed (non-fatal): ${errorMessage(err)}`,
      )
    }
  }

  // densable `Vt!==null&&!ge`: write pid+procStart unless a live writer
  // owns the file. Hourly refresh restamps procStart. Write success claims
  // preserveOnShutdown + ownsPointer so clean shutdown skips archive.
  let pointerRefreshTimer: ReturnType<typeof setInterval> | null = null
  const pointerSessionId =
    initialSessionId ??
    (config.preserveOnShutdown ? (leftoverSessionId ?? '') : null)
  if (pointerSessionId !== null && !deferPointerWrite) {
    const { writeBridgePointer } = await import('../bridgePointer.js')
    const { ownProcStartAsync } = await import(
      '../../utils/genericProcessUtils.js'
    )
    const pointerPayload: import('../bridgePointer.js').BridgePointer = {
      sessionId: pointerSessionId,
      environmentId,
      source: 'standalone' as const,
      pid: process.pid,
      procStart: await ownProcStartAsync(),
      ...(config.environmentRevivedAt !== undefined
        ? { environmentRevivedAt: config.environmentRevivedAt }
        : {}),
      ...(unattemptedRequeueIds.length > 0
        ? {
            activeSessionIds: unattemptedRequeueIds,
            activeSessionIdsPersistedAt: carriedActiveSessionIdsPersistedAt,
          }
        : {}),
    }
    if (await writeBridgePointer(config.dir, pointerPayload)) {
      config.preserveOnShutdown = true
      config.ownsPointer = true
      config.enqueuePointerWrite = createBridgePointerWriteQueue()
      const enqueueWrite = config.enqueuePointerWrite
      pointerRefreshTimer = setInterval(
        (
          write: typeof writeBridgePointer,
          ownStart: typeof ownProcStartAsync,
          pointerDir: string,
          payload: import('../bridgePointer.js').BridgePointer,
          sig: AbortSignal,
        ) => {
          void ownStart().then(procStart =>
            enqueueWrite(() => {
              if (sig.aborted) return Promise.resolve(false)
              if (
                payload.activeSessionIds !== undefined &&
                (payload.activeSessionIdsPersistedAt === undefined ||
                  !isPersistedStampFresh(
                    payload.activeSessionIdsPersistedAt,
                    Date.now(),
                    PERSISTED_SESSION_RESUME_WINDOW_MS,
                  ))
              ) {
                delete payload.activeSessionIds
                delete payload.activeSessionIdsPersistedAt
              }
              return write(pointerDir, { ...payload, procStart })
            }),
          )
        },
        60 * 60 * 1000,
        writeBridgePointer,
        ownProcStartAsync,
        config.dir,
        pointerPayload,
        controller.signal,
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
      controller.signal,
      undefined,
      initialSessionId ?? undefined,
      async () => {
        // Clear the memoized OAuth token cache so we re-read from secure
        // storage, picking up tokens refreshed by child processes.
        clearOAuthTokenCache()
        // Proactively refresh the token if it's expired on disk too.
        await checkAndRefreshOAuthTokenIfNeeded()
        return getBridgeAccessToken()
      },
      environmentSecretExpiresIn,
    )
  } finally {
    if (pointerRefreshTimer !== null) {
      clearInterval(pointerRefreshTimer)
    }
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    process.off('SIGHUP', onSighup)
    for (const stream of watchedStreams) {
      stream.off('error', onStdioError)
    }
    process.stdin.off('data', onStdinData)
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false)
      } catch {
        // terminal may already be gone on SIGHUP/EPIPE
      }
    }
    process.stdin.pause()
  }

  // Official 2.1.325 #2350 (`bLa = 4`): exit with status 4 when `claude
  // remote-control` stops by itself (single-session runs and signal-aborted
  // shutdowns still exit 0), so a service manager can restart it.
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(
    resolveBridgeExitCode({
      signalAborted: controller.signal.aborted,
      spawnMode: config.spawnMode,
    }),
  )
}

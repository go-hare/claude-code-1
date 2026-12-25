/**
 * densable 2.1.224 session handler (rBh core) + child spawn (sjv core).
 *
 * Recovered path:
 *   validate session_id → issueSessionToken (Krr) → yjv + bjv →
 *   getSessionRemoteConfig → djv/pjv source map →
 *   registerWorker → WJl epoch fence →
 *   checkout hooks (H2h) OR built-in aWd/Fjy (+ sanitize/worktree) →
 *   outcome branches (Ojv/Djv/Pjv) → njv host seed → spawn (sjv) →
 *   push-on-release (Hjv) → Y2h on fail → M2h
 */
import { randomUUID } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import {
  classifyConflictError,
  isRetryableRunnerError,
  type SelfHostedRunnerApi,
  type ServerConflictKind,
} from './runnerApi.js'
import {
  DEFAULT_POST_SESSION_HOOK_TIMEOUT_MS,
  PUSH_OUTCOME_BUDGET_MS,
  SHUTDOWN_BUDGET_PAD_MS,
  readEnvMs,
  retryAsync,
  withTimeoutMs,
} from './rootRunner.js'
import {
  applyHideTokenFromSandboxEnv,
  buildSessionChildArgs,
  buildSessionChildEnv,
  maybeSpillArgsToSessionArgsFile,
  sessionIngressTokenPath,
  type ManagedRunnerAuthSettings,
} from './sessionChild.js'
import {
  computePostSessionDiskProbeTimeoutMs,
  DEFAULT_CHECKOUT_HOOK_TIMEOUT_MS,
  isCheckoutHookSourceType,
  mapSourcesForCheckout,
  parseGovernedGitConfig,
  resolveHookPath,
  runCheckoutHook,
  runPostSessionHook,
  sourceCanonicalPath,
  sourceCheckoutSlug,
  type MappedCheckoutSource,
} from './sessionHooks.js'
import { isSafeGitRevision, isSafeGitUrl } from './orchestrator.js'
import {
  StartupSilenceWatchdog,
  createActivityPipeState,
  disposeActivityPipeState,
  handleActivityLine,
  handleStderrInitMarker,
  snapshotBgTasks,
  type SessionActivityHandler,
} from './sessionActivity.js'
import {
  DEFAULT_MAX_LIFETIME_GRACE_MS,
  SessionChildSupervisor,
} from './sessionChildSupervisor.js'
import {
  areGitHubToolsRestrictedBySettings,
  BUILT_IN_GH_REASON_TEXT,
  GH_STANDIN_STANDALONE_PROXY,
  evaluateSessionBuiltInGhDecision,
  isThirdPartyProviderEnv,
  writeGhStandinShimIfMissing,
} from './ghStandin.js'
import {
  resolveRunnerModelDefaultsAndFallback,
  type HostConfigSnapshot,
} from './hostConfig.js'
import {
  checkNestedClaudeBinaryVersion,
  resolveSessionNestedModelAccess,
} from './nestedModelAccess.js'
import { execFileNoThrow } from '../utils/execFileNoThrow.js'
import {
  assertConfigDirOutsideGlobalTemp,
  assertRunnerPathNotSymlink,
  claudeConfigFileSuffix,
  ensureReadableSessionClaudeJson,
  resolveChildCwdAndAddDirs,
  resolveUnderSessionRoot,
  seedHostConfigIntoSession,
  seedPersistedWorkspaceTrust,
  writeDebugTokenFile,
  writeGovernedGitconfigSeed,
  writeRemoteMcpConfig,
  writeSessionIngressToken,
} from './sessionSeed.js'
import {
  acceptRemoteCwdUnderSession,
  cleanupSessionIngressToken,
  cleanupSessionSideFiles,
  createIngressFenceBgController,
  inferenceRefreshIntervalMs,
  initMilestoneEvent,
  startIntervalRefreshLoop,
  type IntervalRefreshLoop,
  type RefreshLoopErrorInfo,
} from './sessionRuntime.js'
import {
  createRunnerTokenRefreshScheduler,
  pushTokenToChild,
  sweepPendingTokenAcks,
  type PendingTokenAck,
  type TokenRefreshScheduler,
} from './tokenRefresh.js'
import {
  applyRepoSettingsConfine,
  type ConfineRepoSettings,
} from './sessionConfine.js'
import { materializeLauncherHooks } from './launcherHooks.js'
import {
  buildSessionGoneEndSessionLine,
  insteadOfRetryHintFromError,
  isEpochMismatchRunnerError,
  notifyChildSessionGone,
  postSessionFailureResult,
} from './sessionFailure.js'
import {
  buildGitTrustBundle,
  createGitTlsSessionState,
  formatCertificatesLeftOutWarning,
  formatRunnerMountTlsWarning,
  GOVERNED_GIT_DISABLE_PROACTIVE_AUTH_KEY,
  governedSigningEntries,
  governedGitSpawn,
  prepareGitTlsTrustBundle,
} from './gitConfigure.js'
import {
  buildSelfHostedSessionAppendPrompt,
  truncateSessionErrorText,
  type SkippedSessionRepository,
} from './sessionText.js'
import {
  addSessionWorktree,
  assertPushTargetRepoPathNotSymlink,
  checkResumedCommitAutoExecutedDiff,
  cleanupOutcomeBranch,
  cleanupSessionWorktrees,
  createOutcomeBranch,
  fetchOutcomeBranches,
  fetchPriorOutcomeBranch,
  formatPushOutcomeKeptDiskWarning,
  mapOutcomeBranchLists,
  shouldFetchOutcomeBranchOnResume,
  FetchRefNotFoundError,
  FetchThrottledError,
  REPOSITORY_THROTTLE_LABELS,
  RepositoryAccessError,
  mapPushTargetsFromRemote,
  prepareSources,
  prepClonePhaseEvent,
  prepStepEvent,
  PUSH_ON_RELEASE_RESUME_FETCH_MS,
  pushOutcomeBranch,
  resetGovernedOriginToUpstream,
  resetStaleGitProxyCredHelper,
  resolveRepositoryFolderPath,
  revParseVerify,
  sanitizeCanonicalGitState,
  sanitizePermanentRefWording,
  shouldSanitizeCanonical,
  unsetGitProxyRepoLocalCredHelper,
  wireGitProxyRepoLocalCredHelper,
  withCanonicalLock,
  type GitPrepareSource,
  type RepositoryFolderMapping,
  type SessionWorktree,
} from './gitPrepare.js'

export type SessionResult = 'completed' | 'failed' | 'interrupted' | 'abandoned'

/** Official 2.1.335 `gv` (#15) — graceful/signal child exit codes when session was taken/deassigned. */
export const TAKEN_EXIT_CODES: ReadonlySet<number> = new Set([1, 129, 130, 143])

/** densable rBh return shape (xBh reads failureReason / *FailureKind). */
export type HandleSessionResult = {
  result: SessionResult
  exitCode?: number | null
  failureReason?: string
  setupFailureKind?: string
  failureKind?: string
}

export type HandleSessionOpts = {
  apiClient: SelfHostedRunnerApi
  getRunnerToken: () => string
  baseDir: string
  execPath: string
  execArgs: string[]
  capacity: number
  healthPort?: number
  clientPlatform?: string
  onDebug: (msg: string) => void
  onStatus: (msg: string) => void
  onSessionTokenIssued?: (token: string) => void
  onChildLifecycle?: (
    state: 'spawned' | 'completed' | 'failed' | 'interrupted',
  ) => void
  /** densable onInitPhase for health metrics */
  onInitPhase?: (ev: {
    kind: 'start' | 'end' | 'exit-before-init'
    durationSec?: number
    failed?: boolean
  }) => void
  /** Official 2.1.337 (#390): child reported ready_idle or started work pre-init */
  onReadyIdle?: (ready: boolean, isResumed?: boolean) => void
  /** Official 2.1.335 (#15): called when server reports epoch_conflict ('taken') */
  onFenced?: () => void
  onSessionStartHookError?: () => void
  /** densable onSessionActivity — idle clock / retire release driver */
  onSessionActivity?: SessionActivityHandler
  /** densable onBgTaskLedger — non-monitor live task count */
  onBgTaskLedger?: (liveNonMonitor: number) => void
  /**
   * densable 2.1.228 #7 `C` — bg-result → follow-up hold keeps session busy
   * (rootRunner deferredHold) so retire/idle does not release mid-gap.
   */
  onBgResultFollowUpBusy?: (busy: boolean, childExited?: boolean) => void
  /** Official 2.1.323 #2172 — triggered at max-lifetime deadline to release session as paused. */
  onMaxLifetimeDeadline?: () => void
  hooksDir?: string
  gitSshRewriteHosts?: string[]
  gitHostRewrites?: Array<[string, string]>
  /** Official 2.1.328 (#548): per-repo folder overrides (`--repository-folder`). */
  repositoryFolders?: RepositoryFolderMapping[]
  pushOutcomeOnRelease?: boolean
  postSessionHookTimeoutMs?: number
  checkoutHookTimeoutMs?: number
  startupTimeoutMs?: number
  /** densable inject point used by xBh tests */
  spawnChild?: typeof spawnSessionChild
  /** skip child spawn after register (tests / dry-run) */
  skipSpawn?: boolean
  /** densable hostConfigSnapshot (Q2h) — njv seeds into session config dir */
  hostConfigSnapshot?: HostConfigSnapshot
  /**
   * densable `trustWorkspace` (D) — seed per-session `.claude.json` projects
   * with hasTrustDialogAccepted for child cwd / add-dirs / canonical repos.
   * Default true at azv/root (SELF_HOSTED_RUNNER_TRUST_WORKSPACE).
   */
  trustWorkspace?: boolean
  /**
   * #1826: `--remove-session-state` / `SELF_HOSTED_RUNNER_REMOVE_SESSION_STATE`.
   * Default false: keep failed session debug log & per-session state on host.
   */
  removeSessionState?: boolean
  /** densable governedGitConfigSeed (eBh) — written when governed git_config */
  governedGitConfigSeed?: string
  /**
   * densable `_t` / useAnthropicGitProxy — api base URL after qqv when proxy on
   * and governed git is not active for this session.
   */
  anthropicGitProxyBaseUrl?: string
  /** densable `k` — GIT_CONFIG_GLOBAL path for bjv restore */
  gitProxyGlobalConfigPath?: string
  /** densable `R` — startup snapshot of global gitconfig for bjv */
  gitProxyGlobalConfigSnapshot?: string
  /** densable `P` — git-proxy cred helper artifact */
  gitProxyCredHelper?: { path: string; content: string }
  /** densable `S` — shared canonical sanitize locks (ijv) */
  canonicalLocks?: Map<string, Promise<unknown>>
  /** densable debugTokenDir — F2h best-effort JWT dump */
  debugTokenDir?: string
  /** densable configureGitHookStubs (O) — capacity==1 only path uses yjv */
  configureGitHookStubs?: Array<{
    path: string
    content: string
    mode: number
  }>
  /** densable configureGitSigningArtifacts (H) */
  configureGitSigningArtifacts?: Array<{
    path: string
    content: string
    mode: number
  }>
  /**
   * densable `B` / confineRepoSettings — repo-committed settings confine guard.
   * Default densable rBh: `"enforce"`. Root CLI default is `"warn"`.
   */
  confineRepoSettings?: ConfineRepoSettings
  /** Official 2.1.326 #339: `--use-anthropic-gh` setting (default `'default'`). */
  useAnthropicGh?: import('./ghStandin.js').UseAnthropicGhSetting
  /** Official 2.1.345 (#361): per-step init duration observer */
  onInitStepDuration?: (step: string, durationSec: number) => void
  /** Official 2.1.345 (#260): refused/failed turn API request observer */
  onTurnApiError?: (errorKind: string) => void
  /** Official 2.1.345 (#361): PreToolUse hook failed to check a tool call */
  onPreToolUseUnchecked?: () => void
  /** Official 2.1.345 (#176): managed settings cloud provider & sign-in preservation */
  managedSettings?: ManagedRunnerAuthSettings
  /** Official 2.1.353: hide raw session token from Bash sandbox commands. */
  hideTokenFromSandbox?: boolean
  /** Official 2.1.348 (#508/#596): allow nested Claude Code model access. */
  nestedModelAccess?: boolean
  nestedModelAllow?: string[]
  /** Test seam for binary version check under `--nested-model-access` (#596). */
  readClaudeBinaryVersion?: (execPath: string) => Promise<string | null>
  /** Official 2.1.345 (#263): track child pids for fatal internal-error teardown */
  onChildSpawned?: (pid: number) => void
  onChildExited?: (pid: number) => void
}

/** Official 2.1.345 (#363, #371) — max hold window for a slow --push-outcome-on-release push (15 min) */
export const PUSH_OUTCOME_SLOW_MAX_MS = 900_000

/**
 * Official 2.1.345 (#264) — preserve session worktrees when the server or a
 * proxy refused the session (e.g. 409 epoch_conflict, transient proxy refusal,
 * or setup refusal before takeover) so commits/state are never deleted prematurely.
 */
export function shouldPreserveWorktreeOnSessionEnd(opts: {
  epochStale?: boolean
  serverOrProxyRefused?: boolean
}): boolean {
  return Boolean(opts.epochStale || opts.serverOrProxyRefused)
}

export { truncateSessionErrorText } from './sessionText.js'

/** densable `qrr` — axios-style HTTP status extraction */
export function extractErrorHttpStatus(err: unknown): number | undefined {
  if (err !== null && typeof err === 'object') {
    const e = err as {
      httpStatus?: unknown
      status?: unknown
      response?: { status?: unknown }
    }
    if (typeof e.httpStatus === 'number') return e.httpStatus
    if (typeof e.response?.status === 'number') return e.response.status
    if (typeof e.status === 'number') return e.status
  }
  return undefined
}

/**
 * densable `v4o` / SourceRefNotFound signals used for setupFailureKind.
 */
export function isSourceRefNotFoundMessage(msg: string): boolean {
  return (
    /SOURCE_REF_NOT_FOUND/i.test(msg) ||
    /could not find remote ref/i.test(msg) ||
    /pathspec .+ did not match/i.test(msg) ||
    /reference is not a tree/i.test(msg) ||
    /not a valid object name/i.test(msg) ||
    /ambiguous argument .+ unknown revision/i.test(msg)
  )
}

function classifyThrownFailure(
  err: unknown,
  prefix: 'setup threw' | 'pre-spawn threw',
): Pick<
  HandleSessionResult,
  'failureReason' | 'setupFailureKind' | 'failureKind'
> {
  const tr = truncateSessionErrorText(
    err instanceof Error ? err.message : String(err),
  )
  const status = extractErrorHttpStatus(err)
  const refMiss =
    err instanceof FetchRefNotFoundError ||
    (err instanceof Error &&
      (err.name === 'SourceRefNotFound' ||
        err.name === 'SourceRefNotFoundError' ||
        err.name === 'VJl'))
  const displayMsg = refMiss ? tr : sanitizePermanentRefWording(tr)
  let failureKind: string | undefined
  let setupFailureKind: string | undefined
  if (status !== undefined && status >= 500) {
    failureKind = 'SESSION_FAILURE_KIND_ANTHROPIC_CONTROL_PLANE_5XX'
  } else if (refMiss) {
    failureKind = 'SESSION_FAILURE_KIND_SESSION_CONFIG_ERROR'
  }
  if (refMiss) setupFailureKind = 'SETUP_FAILURE_KIND_SOURCE_REF_NOT_FOUND'
  return {
    failureReason: `${prefix}: ${displayMsg}`,
    setupFailureKind,
    failureKind,
  }
}

export type SessionChildResult = {
  result: 'completed' | 'failed' | 'interrupted'
  exitCode: number | null
  stderrTail: string
  /** Official 2.1.335 (#15): set when child failed to spawn/start */
  startError?: string
}

export type SpawnSessionChildOpts = {
  execPath: string
  execArgs: string[]
  apiBaseUrl: string
  sessionId: string
  sessionToken: string
  workerEpoch: number
  cwd: string
  configDir: string
  stageFileRoot: string
  debugFile: string
  capacity: number
  healthPort?: number
  clientPlatform?: string
  environmentVariables?: Record<string, string | undefined>
  inferenceAccessToken: string
  claudeCodeArgs?: Record<string, unknown>
  mcpConfigPath?: string
  /** densable `launcherSettingsPath` / Pe → child `--settings` */
  launcherSettingsPath?: string
  addDirs?: string[]
  /** densable `governedGit` / `governedGitConfigPath` for sjv env */
  governedGitConfig?: boolean
  governedGhPathShim?: boolean
  governedGitConfigPath?: string
  onDebug: (msg: string) => void
  onStatus: (msg: string) => void
  signal: AbortSignal
  postSessionHookTimeoutMs?: number
  startupTimeoutMs?: number
  pushOutcomeOnRelease?: boolean
  onSessionActivity?: SessionActivityHandler
  onBgTaskLedger?: (liveNonMonitor: number) => void
  /** densable 2.1.228 #7 follow-up hold busy latch */
  onBgResultFollowUpBusy?: (busy: boolean, childExited?: boolean) => void
  onSessionStartHookError?: () => void
  /** densable `onChildInit` — system/init or SDKStartup marker latches */
  onInitObserved?: () => void
  /** Official 2.1.337 (#390): child reported ready_idle or started work pre-init */
  onReadyIdle?: (ready: boolean, isResumed?: boolean) => void
  /** Official 2.1.323 #2172 — request paused release when maxLifetimeMs expires. */
  onMaxLifetimeDeadline?: () => void
  /** stdin write hook for token push (densable A) */
  onStdinReady?: (write: (line: string) => void) => void
  onTokenAck?: (requestId: string) => void
  /** #1781: Forward `--trust-workspace` to child env (`CLAUDE_CODE_IGNORE_PERSISTED_TRUST: '1'` when false). */
  trustWorkspace?: boolean
  /** Official 2.1.328 (#640/#661): appended system prompt notes for missing repos / resumed work verification. */
  appendSystemPrompt?: string
  /** Official 2.1.345 (#369): optional server-supplied replacement `--system-prompt` slot (distinct from `appendSystemPrompt`). */
  serverSystemPrompt?: string
  /** Official 2.1.345 (#367): runner baseDir for sandbox write protection */
  baseDir?: string
  /** Official 2.1.345 (#176): managed settings cloud provider & sign-in preservation */
  managedSettings?: ManagedRunnerAuthSettings
  /** Official 2.1.353: hide raw session token from Bash sandbox commands. */
  hideTokenFromSandbox?: boolean
  /** Official 2.1.348 (#508/#596): allow nested Claude Code model access. */
  nestedModelAccess?: boolean
  nestedModelAllow?: string[]
  /** Test seam for binary version check under `--nested-model-access` (#596). */
  readClaudeBinaryVersion?: (execPath: string) => Promise<string | null>
  /** Official 2.1.345 (#260): turn API error metric hook */
  onTurnApiError?: (errorKind: string) => void
  /** Official 2.1.345 (#361): PreToolUse unchecked tool call metric hook */
  onPreToolUseUnchecked?: () => void
  /** Official 2.1.345 (#263): track child pids for fatal teardown */
  onChildSpawned?: (pid: number) => void
  onChildExited?: (pid: number) => void
  /** Official 2.1.352 (#354): host MCP server names for init status warnings */
  hostMcpServerNames?: ReadonlySet<string>
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

/**
 * #1825 (2.1.319): Allocate a unique per-session checkout folder name under
 * `sessionDir` (case-insensitive), appending `-2`, `-3`, ... on collision so
 * multi-repo sessions never overwrite an earlier repo's `CLAUDE_RUNNER_CHECKOUT_PATH`.
 */
export function allocateCheckoutFolderName(
  slug: string,
  usedLowerNames: Set<string>,
): string {
  let candidate = slug
  for (let suffix = 2; usedLowerNames.has(candidate.toLowerCase()); suffix++) {
    candidate = `${slug}-${suffix}`
  }
  usedLowerNames.add(candidate.toLowerCase())
  return candidate
}

const RENEWAL_REFUSAL_WARN_THRESHOLD = 5
const RENEWAL_REFUSAL_MAX_SERVER_MSG = 300
const RENEWAL_REFUSAL_WARN_TAG = 'model_access_renewal_refused'
const RENEWAL_REFUSAL_RESUMED_TAG = 'model_access_renewal_resumed'

function getRunnerErrorHttpStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null) {
    const rec = err as { httpStatus?: unknown; status?: unknown }
    if (typeof rec.httpStatus === 'number') return rec.httpStatus
    if (typeof rec.status === 'number') return rec.status
  }
  return undefined
}

function getRunnerErrorServerMessage(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null) {
    const rec = err as { serverMessage?: unknown; message?: unknown }
    if (typeof rec.serverMessage === 'string' && rec.serverMessage.trim()) {
      return rec.serverMessage.trim()
    }
    if (typeof rec.message === 'string' && rec.message.trim()) {
      return rec.message.trim()
    }
  }
  return undefined
}

/**
 * #1769 (official `Cl`): Identify definite server refusals of `inference_token`
 * renewal (HTTP 400 with a server error response — not transient 5xx/429/401/403
 * or network errors).
 */
export function isDefiniteInferenceRenewalRefusal(err: unknown): boolean {
  const status = getRunnerErrorHttpStatus(err)
  return status === 400
}

export type InferenceRenewalRefusalReporter = {
  refused: (err: unknown, info: RefreshLoopErrorInfo) => void
  renewed: () => void
  idle: () => Promise<void>
}

function formatUtcHhMm(tsMs: number): string {
  return new Date(tsMs).toISOString().slice(11, 16)
}

function isPermanentPostFailure(err: unknown): boolean {
  const status = getRunnerErrorHttpStatus(err)
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    ![401, 403, 408, 409, 429].includes(status)
  )
}

/**
 * #1769 (official `Iu`): Tracks consecutive `inference_token` renewal refusals;
 * once the child's token is dead (`info.dead`) and consecutive refusals reach
 * `RENEWAL_REFUSAL_WARN_THRESHOLD`, emits `self_hosted_renewal_refused` /
 * `token_dead`, logs an ERROR status line, and posts an in-session warning.
 * When a later renewal succeeds, posts a resumed notice and resets state.
 */
export function createInferenceRenewalRefusalReporter(opts: {
  sessionId: string
  post: (event: Record<string, unknown>) => Promise<unknown>
  onStatus: (msg: string) => void
  over: () => boolean
  now?: () => number
  onTelemetry?: (
    outcome: 'token_dead' | 'resumed',
    meta: Record<string, number>,
  ) => void
}): InferenceRenewalRefusalReporter {
  const now = opts.now ?? Date.now
  let firstRefusedAt: number | undefined
  let reportedDead = false
  let pendingWarning: Record<string, unknown> | undefined
  let warningPosted: 'no' | 'maybe' | 'yes' = 'no'
  let pendingResumed: Record<string, unknown> | undefined
  let postingWarning = false
  let stopPosting = false
  let chain: Promise<void> = Promise.resolve()

  const enqueue = (
    description: string,
    retryHint: string,
    fn: () => Promise<void>,
  ): void => {
    chain = chain.then(fn).catch(err => {
      try {
        if (opts.over()) return
        const status = getRunnerErrorHttpStatus(err)
        stopPosting ||= isPermanentPostFailure(err)
        opts.onStatus(
          `[runner:session] could not post ${description} in ${opts.sessionId} (${status === undefined ? `no answer: ${errMsg(err)}` : `HTTP ${status}`}). ${stopPosting ? 'Posting nothing more about renewals in this session.' : `Trying again at ${retryHint}.`}`,
        )
      } catch {
        // best-effort status reporting
      }
    })
  }

  return {
    refused(err, info) {
      try {
        firstRefusedAt ??= now()
        pendingResumed = undefined
        if (
          !info.dead ||
          info.definiteSinceSuccess < RENEWAL_REFUSAL_WARN_THRESHOLD
        ) {
          return
        }
        const rawMsg = getRunnerErrorServerMessage(err)
        const clipped =
          rawMsg !== undefined && rawMsg.length > RENEWAL_REFUSAL_MAX_SERVER_MSG
            ? `${rawMsg.slice(0, RENEWAL_REFUSAL_MAX_SERVER_MSG)}…`
            : rawMsg
        const summary = `${info.definiteSinceSuccess} times since ${formatUtcHhMm(firstRefusedAt)} UTC`
        if (pendingWarning === undefined && warningPosted !== 'yes') {
          pendingWarning = {
            type: 'system',
            subtype: 'informational',
            level: 'warning',
            tag: RENEWAL_REFUSAL_WARN_TAG,
            uuid: randomUUID(),
            session_id: opts.sessionId,
            content: `The server has refused to renew this session's access to the model ${summary}${clipped === undefined ? '' : `. Its answer: "${clipped}"`}. Messages in this session will fail until a renewal succeeds. A new session may work. If it does not, or this keeps happening, tell whoever runs this self-hosted runner, and give them this session's id: ${opts.sessionId}`,
          }
        }
        if (
          pendingWarning !== undefined &&
          !postingWarning &&
          !stopPosting &&
          !opts.over()
        ) {
          postingWarning = true
          enqueue(
            'the warning that the server refuses to renew the inference_token',
            'the next refused renewal',
            async () => {
              try {
                const ev = pendingWarning
                if (ev === undefined || stopPosting || opts.over()) return
                await opts.post(ev)
                warningPosted = 'yes'
                if (pendingWarning === ev) pendingWarning = undefined
              } catch (postErr) {
                const status = getRunnerErrorHttpStatus(postErr)
                if ((status ?? 500) >= 500 && warningPosted === 'no') {
                  warningPosted = 'maybe'
                }
                throw postErr
              } finally {
                postingWarning = false
              }
            },
          )
        }
        if (!reportedDead) {
          reportedDead = true
          try {
            opts.onTelemetry?.('token_dead', {
              refusals: info.definiteSinceSuccess,
            })
            logEvent('tengu_self_hosted_renewal_refused', {
              outcome:
                'token_dead' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              refusals: info.definiteSinceSuccess,
            })
          } catch {
            // telemetry is best-effort
          }
          const status = getRunnerErrorHttpStatus(err)
          opts.onStatus(
            `[runner:session] ERROR: the server has refused to renew the inference_token for ${opts.sessionId} ${summary} (HTTP ${status ?? 'none'}${clipped === undefined ? '' : `: ${clipped}`}), and the child's token has expired. Its turns fail until a renewal succeeds. If new sessions are refused too, and no proxy or gateway of yours gave that answer, contact Anthropic support with this session id.`,
          )
        }
      } catch {
        // never crash refresh loop
      }
    },
    renewed() {
      try {
        const ts = now()
        if (reportedDead && firstRefusedAt !== undefined) {
          const runMs = ts - firstRefusedAt
          try {
            opts.onTelemetry?.('resumed', { run_ms: runMs })
            logEvent('tengu_self_hosted_renewal_refused', {
              outcome:
                'resumed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              run_ms: runMs,
            })
          } catch {
            // telemetry is best-effort
          }
        }
        firstRefusedAt = undefined
        reportedDead = false
        pendingWarning = undefined
        if (stopPosting || (warningPosted === 'no' && !postingWarning)) {
          return
        }
        enqueue(
          'the line that says the server renewed the inference_token',
          'the next renewal that succeeds',
          async () => {
            if (warningPosted === 'no' || stopPosting || opts.over()) return
            pendingResumed ??= {
              type: 'system',
              subtype: 'informational',
              level: 'notice',
              tag: RENEWAL_REFUSAL_RESUMED_TAG,
              uuid: randomUUID(),
              session_id: opts.sessionId,
              content: `The server renewed this session's access to the model at ${formatUtcHhMm(ts)} UTC. Try your message again.`,
            }
            try {
              await opts.post(pendingResumed)
            } catch (postErr) {
              const status = getRunnerErrorHttpStatus(postErr)
              if ((status ?? 500) >= 500) warningPosted = 'maybe'
              throw postErr
            }
            pendingResumed = undefined
            warningPosted = 'no'
          },
        )
      } catch {
        // best-effort
      }
    },
    idle: () => chain,
  }
}

/** densable `sjv` core — spawn Claude child with FD3 activity pipe. */
export async function spawnSessionChild(
  opts: SpawnSessionChildOpts,
): Promise<SessionChildResult> {
  if (!opts.inferenceAccessToken) {
    throw new Error(`/remote response is missing inference_auth.access_token`)
  }
  opts.onDebug(`[runner:session] inference_auth set`)

  const rawChildArgs = buildSessionChildArgs({
    execArgs: opts.execArgs,
    apiBaseUrl: opts.apiBaseUrl,
    sessionId: opts.sessionId,
    debugFile: opts.debugFile,
    mcpConfigPath: opts.mcpConfigPath,
    launcherSettingsPath: opts.launcherSettingsPath,
    addDirs: opts.addDirs,
    claudeCodeArgs: opts.claudeCodeArgs,
    appendSystemPrompt: opts.appendSystemPrompt,
    onDebug: opts.onDebug,
  })
  const childArgs = await maybeSpillArgsToSessionArgsFile({
    configDir: opts.configDir,
    argv: rawChildArgs,
    onDebug: opts.onDebug,
  })
  const serverSystemPrompt =
    opts.serverSystemPrompt ??
    (typeof opts.claudeCodeArgs?.['system-prompt'] === 'string' &&
    opts.claudeCodeArgs['system-prompt'].length > 0
      ? opts.claudeCodeArgs['system-prompt']
      : undefined)
  const serverAppendFromArgs =
    typeof opts.claudeCodeArgs?.['append-system-prompt'] === 'string' &&
    opts.claudeCodeArgs['append-system-prompt'].length > 0
      ? opts.claudeCodeArgs['append-system-prompt']
      : undefined
  const runnerAppend =
    opts.appendSystemPrompt && opts.appendSystemPrompt.trim().length > 0
      ? opts.appendSystemPrompt
      : undefined
  const serverAppendSystemPrompt =
    serverAppendFromArgs && runnerAppend
      ? `${serverAppendFromArgs}\n\n${runnerAppend}`
      : (serverAppendFromArgs ?? runnerAppend)
  const rawEnv = buildSessionChildEnv({
    sessionId: opts.sessionId,
    sessionToken: opts.sessionToken,
    workerEpoch: opts.workerEpoch,
    configDir: opts.configDir,
    stageFileRoot: opts.stageFileRoot,
    apiBaseUrl: opts.apiBaseUrl,
    environmentVariables: opts.environmentVariables,
    inferenceAccessToken: opts.inferenceAccessToken,
    capacity: opts.capacity,
    healthPort: opts.healthPort,
    clientPlatform: opts.clientPlatform,
    // densable sjv: u?.toolConfig.gitConfig / ghPathShim + GIT_CONFIG_GLOBAL:d
    governedGitConfig: opts.governedGitConfig,
    governedGhPathShim: opts.governedGhPathShim,
    governedGitConfigPath: opts.governedGitConfigPath,
    trustWorkspace: opts.trustWorkspace,
    baseDir: opts.baseDir,
    managedSettings: opts.managedSettings,
    serverSystemPrompt,
    serverAppendSystemPrompt,
  })
  // Official 2.1.353: replace raw session & inference tokens with deterministic
  // stand-in values when `--hide-token-from-sandbox` is enabled.
  let env = applyHideTokenFromSandboxEnv(rawEnv, {
    enabled: Boolean(opts.hideTokenFromSandbox),
    sessionId: opts.sessionId,
    rawToken: opts.inferenceAccessToken,
  }).env
  if (
    opts.hideTokenFromSandbox &&
    opts.sessionToken &&
    opts.sessionToken !== opts.inferenceAccessToken
  ) {
    env = applyHideTokenFromSandboxEnv(env, {
      enabled: true,
      sessionId: opts.sessionId,
      rawToken: opts.sessionToken,
    }).env
  }
  if (opts.nestedModelAccess) {
    env = {
      ...env,
      CLAUDE_CODE_NESTED_MODEL_ACCESS: '1',
      ...(opts.nestedModelAllow && opts.nestedModelAllow.length > 0
        ? { CLAUDE_CODE_NESTED_MODEL_ALLOW: opts.nestedModelAllow.join(',') }
        : {}),
    }
  } else {
    delete env.CLAUDE_CODE_NESTED_MODEL_ACCESS
    delete env.CLAUDE_CODE_NESTED_MODEL_ALLOW
  }

  opts.onDebug(
    `[runner:session] Spawning child: ${[opts.execPath, ...opts.execArgs].join(' ')} (${childArgs.length - opts.execArgs.length} args) ANTHROPIC_BASE_URL=${opts.apiBaseUrl} CLAUDE_CODE_WORKER_EPOCH=${opts.workerEpoch} cwd=${opts.cwd}`,
  )

  const child: ChildProcess = spawn(opts.execPath, childArgs, {
    cwd: opts.cwd,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    env,
    windowsHide: true,
    detached: true,
  })
  if (typeof child.pid === 'number') {
    opts.onChildSpawned?.(child.pid)
    const spawnedPid = child.pid
    child.once('close', () => opts.onChildExited?.(spawnedPid))
    child.once('error', () => opts.onChildExited?.(spawnedPid))
  }

  opts.onStatus(
    `[runner:session] ${opts.sessionId} child spawned pid=${child.pid} cwd=${opts.cwd}`,
  )

  // densable: activity pipe FD3 with stdout fallback (sjv)
  let activityStream = child.stdio[3] as NodeJS.ReadableStream | undefined
  try {
    activityStream?.on?.('error', (err: Error) => {
      opts.onDebug(
        `[runner:session] activity pipe error (${err.message}); falling back to stdout readline`,
      )
      activityStream = undefined
    })
  } catch (err) {
    opts.onDebug(
      `[runner:session] activity pipe unavailable (${err instanceof Error ? err.message : String(err)}); falling back to stdout readline`,
    )
    activityStream = undefined
  }

  if (opts.onStdinReady && child.stdin && !child.stdin.destroyed) {
    opts.onStdinReady((line: string) => {
      if (child.stdin && !child.stdin.destroyed) child.stdin.write(line)
    })
  }

  // densable T?.("startup") — arm idle clock for startup timeout
  opts.onSessionActivity?.('startup')

  const postHook =
    opts.postSessionHookTimeoutMs ??
    (readEnvMs('SELF_HOSTED_RUNNER_POST_SESSION_HOOK_TIMEOUT_MS') ||
      DEFAULT_POST_SESSION_HOOK_TIMEOUT_MS)
  const supervisor = new SessionChildSupervisor({
    child,
    sessionId: opts.sessionId,
    maxLifetimeMs: readEnvMs('SELF_HOSTED_RUNNER_MAX_LIFETIME_MS'),
    maxLifetimeGraceMs:
      readEnvMs('SELF_HOSTED_RUNNER_MAX_LIFETIME_GRACE_MS') ||
      DEFAULT_MAX_LIFETIME_GRACE_MS,
    sigkillGraceMs: Math.min(
      Math.max(
        readEnvMs('SELF_HOSTED_RUNNER_SIGKILL_GRACE_MS') || 30_000,
        postHook +
          (opts.pushOutcomeOnRelease ? PUSH_OUTCOME_BUDGET_MS : 0) +
          SHUTDOWN_BUDGET_PAD_MS,
      ),
      2_147_483_647,
    ),
    sigkillTimeoutMs:
      readEnvMs('SELF_HOSTED_RUNNER_SESSION_STOP_GRACE_MS') ||
      SessionChildSupervisor.SIGKILL_TIMEOUT_DEFAULT_MS,
    onDebug: opts.onDebug,
    onStatus: opts.onStatus,
    onMaxLifetimeDeadline: opts.onMaxLifetimeDeadline,
  })
  const onAbort = (): void => supervisor.terminate()
  opts.signal.addEventListener('abort', onAbort, { once: true })
  if (opts.signal.aborted) supervisor.terminate()

  const activityState = createActivityPipeState()
  const startupTimeoutMs =
    opts.startupTimeoutMs ?? readEnvMs('SELF_HOSTED_RUNNER_STARTUP_TIMEOUT_MS')
  const startupSilenceWatchdog = new StartupSilenceWatchdog(
    startupTimeoutMs,
    () =>
      opts.onSessionActivity?.('startup', {
        ...snapshotBgTasks(activityState),
        childSilent: true,
      }),
  )
  const hostMcpServerNames = opts.hostMcpServerNames
  const activityHandlers = {
    onSessionActivity: opts.onSessionActivity,
    onBgTaskLedger: opts.onBgTaskLedger,
    onTokenAck: opts.onTokenAck,
    onSessionStartHookError: opts.onSessionStartHookError,
    onInitObserved: opts.onInitObserved,
    onReadyIdle: opts.onReadyIdle,
    onTurnApiError: opts.onTurnApiError,
    onPreToolUseUnchecked: opts.onPreToolUseUnchecked,
    workerEpoch: opts.workerEpoch,
    onDebug: opts.onDebug,
    onStatus: opts.onStatus,
    sessionId: opts.sessionId,
    onBgResultFollowUpBusy: opts.onBgResultFollowUpBusy,
    startupSilenceWatchdog,
    startupTimeoutMs,
    onNoteTurnStart: () => supervisor.noteTurnStart(),
    ...(hostMcpServerNames ? { hostMcpServerNames } : {}),
  }
  const onActivityLine = (line: string): void => {
    handleActivityLine(line, activityState, activityHandlers)
    // densable ct.noteTurnStart / noteTurnEnd (qi spawn activity)
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      return
    }
    if (!parsed || typeof parsed !== 'object') return
    const msg = parsed as { type?: unknown; from_subagent?: unknown }
    if (msg.type === 'result') {
      supervisor.noteTurnEnd()
    } else if (msg.type === 'user' || msg.type === 'assistant') {
      if (msg.from_subagent === true) return
      supervisor.noteTurnStart()
    }
  }

  const stderrLines: string[] = []
  const maxStderr = 50
  if (child.stderr) {
    createInterface({ input: child.stderr }).on('line', line => {
      handleStderrInitMarker(line, activityState, activityHandlers)
      const trimmed = line.length > 500 ? `${line.slice(0, 500)}…` : line
      opts.onDebug(`[runner:session] stderr: ${trimmed}`)
      stderrLines.push(trimmed)
      if (stderrLines.length > maxStderr) stderrLines.shift()
    })
  }
  if (child.stdout) {
    createInterface({ input: child.stdout }).on('line', onActivityLine)
  }
  if (activityStream) {
    createInterface({ input: activityStream as never }).on(
      'line',
      onActivityLine,
    )
  }

  return await new Promise<SessionChildResult>(resolve => {
    let settled = false
    const finish = (result: SessionChildResult): void => {
      if (settled) return
      settled = true
      opts.signal.removeEventListener('abort', onAbort)
      // densable at("child exited", !1, !0) — drop follow-up hold on child exit
      // via dispose so onBgResultFollowUpBusy(false, true) always fires once.
      disposeActivityPipeState(
        activityState,
        {
          onDebug: opts.onDebug,
          onBgResultFollowUpBusy: opts.onBgResultFollowUpBusy,
          sessionId: opts.sessionId,
          startupSilenceWatchdog,
        },
        'child exited',
        true,
      )
      resolve(result)
    }

    child.on('close', (code, signal) => {
      opts.signal.removeEventListener('abort', onAbort)
      supervisor.stop()
      const tail = stderrLines.join('\n')
      if (supervisor.terminationRequested) {
        opts.onStatus(
          `[runner:session] ${opts.sessionId} child exited pid=${child.pid} code=${code} signal=${signal} (interrupted — we asked)`,
        )
        void supervisor.descendantsReaped.then(() =>
          finish({ result: 'interrupted', exitCode: code, stderrTail: tail }),
        )
        return
      }
      if (signal === 'SIGTERM' || signal === 'SIGINT') {
        opts.onStatus(
          `[runner:session] ${opts.sessionId} child exited pid=${child.pid} code=${code} signal=${signal} (interrupted)`,
        )
        finish({ result: 'interrupted', exitCode: code, stderrTail: tail })
        return
      }
      if (code === 0) {
        opts.onStatus(
          `[runner:session] ${opts.sessionId} child exited pid=${child.pid} code=0 (completed)`,
        )
        finish({ result: 'completed', exitCode: 0, stderrTail: tail })
        return
      }
      opts.onStatus(
        `[runner:session] ${opts.sessionId} child exited pid=${child.pid} code=${code} signal=${signal} (failed) — debug log at ${opts.debugFile}`,
      )
      finish({ result: 'failed', exitCode: code, stderrTail: tail })
    })

    child.on('error', err => {
      opts.signal.removeEventListener('abort', onAbort)
      supervisor.stop()
      opts.onDebug(
        `[runner:session] ${opts.sessionId} spawn error: ${err.message}`,
      )
      finish({
        result: 'failed',
        exitCode: null,
        stderrTail: `spawn error: ${err.message}`,
        startError: err.message,
      })
    })
  })
}

/**
 * Official 2.1.328 (#380): decide whether a JSONL stdin line carrying a
 * post-restart permission `control_response` should be dropped because the
 * session already stopped/settled or newer user input superseded it.
 */
export function shouldDropRunnerPermissionResponse(
  line: string,
  opts: {
    sessionStoppedAfterRestart?: boolean
    behindNewInput?: boolean
    alreadySettled?: boolean
  },
): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object') return false
  const msg = parsed as { type?: unknown; response?: { subtype?: unknown } }
  if (msg.type !== 'control_response') return false
  try {
    const { shouldDropOrphanedPermissionAfterStop } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../cli/headless/HeadlessControlPlane.js') as typeof import('../cli/headless/HeadlessControlPlane.js')
    return shouldDropOrphanedPermissionAfterStop(opts)
  } catch {
    return (
      opts.sessionStoppedAfterRestart === true ||
      opts.behindNewInput === true ||
      opts.alreadySettled === true
    )
  }
}

/**
 * densable `rBh` — handle one assigned session through spawn (core path).
 */
export async function handleSession(
  sessionId: string,
  opts: HandleSessionOpts,
  signal: AbortSignal,
): Promise<HandleSessionResult> {
  const {
    apiClient: rawApi,
    getRunnerToken,
    baseDir,
    execPath,
    execArgs,
    capacity,
    onDebug,
    onStatus,
  } = opts

  // Official 2.1.335 (#15): track last HTTP 409 conflict ('over' | 'taken')
  // across postWorkerEvents and session-gone handlers.
  let lastServerConflict: ServerConflictKind | undefined
  const api: SelfHostedRunnerApi = {
    ...rawApi,
    async postWorkerEvents(...args) {
      try {
        await rawApi.postWorkerEvents(...args)
        lastServerConflict = undefined
      } catch (err) {
        const conflict = classifyConflictError(err)
        if (conflict !== undefined) {
          lastServerConflict = conflict
          if (conflict === 'taken') {
            opts.onFenced?.()
          }
        }
        throw err
      }
    },
  }

  onDebug(`[runner:session] Handling session ${sessionId}`)

  if (!sessionId || !/^[a-zA-Z0-9_-]+$/.test(sessionId)) {
    throw new Error('Invalid session_id: contains unsafe characters')
  }

  const sessionDir = join(baseDir, '_sessions', sessionId)
  const configDir = join(baseDir, '_sessions', `${sessionId}.claude-config`)
  const gitconfigPath = join(baseDir, '_sessions', `${sessionId}.gitconfig`)
  const debugFile = join(configDir, 'claude-code-debug.txt')
  const stageFileRoot = join(baseDir, '_sessions', `${sessionId}.uploads`)
  // Note: do NOT call setOwnTaskListId(sessionId) here in the parent runner
  // process — handleSession spawns an isolated child `claude` process (which
  // sets its own task list ID from `--session-id` / restoreTaskListOnSelfHostedRunnerResume),
  // and mutating the parent singleton races under `--capacity > 1`.
  const multiCap = capacity > 1
  const restoreHooks = opts.configureGitHookStubs !== undefined && !multiCap
  const initStartedAt = Date.now()
  opts.onInitPhase?.({ kind: 'start' })
  let initEnded = false
  const endInitOk = (): void => {
    if (initEnded) return
    initEnded = true
    opts.onInitPhase?.({
      kind: 'end',
      durationSec: (Date.now() - initStartedAt) / 1000,
    })
  }
  const exitBeforeInit = (failed: boolean): void => {
    if (initEnded) return
    initEnded = true
    opts.onInitPhase?.({ kind: 'exit-before-init', failed })
  }

  let sessionTokenLive = ''
  let apiBaseUrlLive = ''
  let workerEpochLive: number | undefined
  // densable fe / nt / wr — finally cleanup + interval loops
  let fencePathLive: string | undefined
  let fenceWriteChain: Promise<unknown> = Promise.resolve()
  /** densable `re` — default `"failed"`; completed → unlink debug in finally */
  let exitResultForCleanup = 'failed'
  /** densable `de` — mcp-config.json path (always unlinked in finally) */
  let mcpConfigPathLive: string | undefined
  /** densable `Pe` — launcher-settings.json path */
  let launcherSettingsPathLive: string | undefined
  /** densable `_e` — staged launcher hook script paths + settings for finally unlink */
  const launcherCleanupPaths: string[] = []
  /** densable `Be` — repos where Tjv wrote local proxy credential.helper */
  let proxyCredTracksLive: Array<{ path: string; origin: string }> = []
  /** densable `Le` — worktrees cleaned in finally (even on abandoned) */
  const worktreesLive: SessionWorktree[] = []
  /** densable `qe` — outcome tracks cleaned in finally */
  type OutcomeTrack = {
    canonicalPath: string
    branch: string
    needsDetach: boolean
    createdSha?: string
    source: MappedCheckoutSource
  }
  const outcomeTracksLive: OutcomeTrack[] = []
  /** densable `Ue` — checkout-hook paths rm -rf in finally */
  const hookCheckoutPathsLive: string[] = []
  /** Official 2.1.326 #339 — per-session built-in `gh` stand-in root dir (`<sessionId>.gh`) */
  let ghStandinRootDirLive: string | undefined
  /**
   * densable `Ge` — epoch-stale / AKn fence trip: skip push-on-release
   * (another runner owns the session).
   */
  let epochStaleForCleanup = false
  let prepHeartbeat: IntervalRefreshLoop | undefined
  let inferenceRefresh: IntervalRefreshLoop | undefined
  let sessionEnding = false
  let childStdinWrite: ((line: string) => void) | undefined
  // densable ke / Ze / $e — session-gone once-only end_session to child
  let sessionGoneNotified = false
  const endSessionLine = buildSessionGoneEndSessionLine(sessionId)
  let sessionTokenRefresh: TokenRefreshScheduler | undefined
  const pendingTokenAcks = new Map<string, PendingTokenAck>()
  // densable ye/Zt — CKn timeout settle → re-WJl with q.current
  const fenceBg = createIngressFenceBgController({
    getFencePath: () => fencePathLive,
    getLatestToken: () => (sessionTokenLive ? sessionTokenLive : undefined),
    enqueueRewrite: (path, tok, onBg) => {
      fenceWriteChain = fenceWriteChain.then(() =>
        writeSessionIngressToken(path, tok, onStatus, onBg),
      )
    },
  })
  /** densable `$e` / 2.1.335 `Ha` (#15) */
  const handleSessionGone = (err: unknown, source: string): boolean => {
    const conflict = classifyConflictError(err)
    if (conflict !== undefined) {
      lastServerConflict = conflict
    }
    const r = notifyChildSessionGone({
      err,
      source,
      sessionId,
      alreadySent: sessionGoneNotified,
      endSessionLine,
      write: childStdinWrite,
      onStatus,
    })
    sessionGoneNotified = r.sent
    return r.gone
  }

  try {
    const tokenRes = await retryAsync(
      () => api.issueSessionToken(getRunnerToken(), sessionId, signal),
      {
        initialDelayMs: 500,
        maxDelayMs: 8000,
        maxAttempts: 5,
        shouldRetry: isRetryableRunnerError,
        signal,
        onRetry: (n, err) => {
          onDebug(
            `[runner:session] issueSessionToken attempt ${n} transient failure (${errMsg(err)}) — retrying`,
          )
        },
      },
    )
    if (!tokenRes) {
      exitBeforeInit(false)
      exitResultForCleanup = 'abandoned'
      return { result: 'abandoned' }
    }
    let sessionToken = String(tokenRes.session_token)
    sessionTokenLive = sessionToken
    // densable $: yjv clean-slate hooks when capacity==1 + configure-git stubs
    if (restoreHooks && opts.configureGitHookStubs) {
      const { restoreGitHookStubs } = await import('./gitConfigure.js')
      await restoreGitHookStubs(
        opts.configureGitHookStubs,
        opts.configureGitSigningArtifacts,
        onDebug,
      )
    }
    // densable A + bjv: set session access token + restore HOME git-proxy snapshot
    if (opts.anthropicGitProxyBaseUrl) {
      process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN = sessionToken
      if (
        opts.gitProxyGlobalConfigSnapshot !== undefined &&
        opts.gitProxyGlobalConfigPath
      ) {
        const { sanitizeGitProxyHomeState } = await import('./gitConfigure.js')
        const xdgHome =
          process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
        await sanitizeGitProxyHomeState(
          {
            globalConfigPath: opts.gitProxyGlobalConfigPath,
            globalConfigSnapshot: opts.gitProxyGlobalConfigSnapshot,
            homeGitconfigPath: join(homedir(), '.gitconfig'),
            xdgConfigPath: join(xdgHome, 'git', 'config'),
            credHelper: opts.gitProxyCredHelper,
            signingArtifacts: opts.configureGitSigningArtifacts,
          },
          onDebug,
          onStatus,
        )
      }
    }
    opts.onSessionTokenIssued?.(sessionToken)
    // densable F2h — best-effort dump session JWT when --debug-token-dir set
    if (opts.debugTokenDir) {
      await writeDebugTokenFile(
        opts.debugTokenDir,
        `session_token_${sessionId}.jwt`,
        sessionToken,
        onStatus,
      )
    }
    if (signal.aborted) {
      onDebug(
        `[runner:session] Aborted after issueSessionToken for ${sessionId} — skipping registration`,
      )
      exitBeforeInit(false)
      exitResultForCleanup = 'abandoned'
      return { result: 'abandoned' }
    }
    onDebug(`[runner:session] Issued session_token for ${sessionId}`)

    // densable `Y` — mutable; pre-spawn re-fetch does `Y=jt` (full replace)
    let remote = await retryAsync(
      () => api.getSessionRemoteConfig(sessionId, sessionToken, signal),
      {
        initialDelayMs: 500,
        maxDelayMs: 8000,
        maxAttempts: 5,
        shouldRetry: isRetryableRunnerError,
        signal,
        onRetry: (n, err) => {
          onDebug(
            `[runner:session] getSessionRemoteConfig attempt ${n} transient failure (${errMsg(err)}) — retrying`,
          )
        },
      },
    )
    if (!remote) {
      exitBeforeInit(false)
      exitResultForCleanup = 'abandoned'
      return { result: 'abandoned' }
    }
    if (signal.aborted) {
      onDebug(
        `[runner:session] Aborted after getSessionRemoteConfig for ${sessionId} — skipping registration`,
      )
      exitBeforeInit(false)
      exitResultForCleanup = 'abandoned'
      return { result: 'abandoned' }
    }

    const sources = (remote.sources as unknown[] | undefined) ?? []
    const pushTargets = (remote.push_targets as unknown[] | undefined) ?? []
    // densable Y.api_base_url — mutable; re-fetch `if(jt)Y=jt` re-reads Y.api_base_url
    // for sjv/Y2h/Fjv. Keep local `apiBaseUrl` in sync after full remote replace.
    let apiBaseUrl = String(
      remote.api_base_url ?? process.env.ANTHROPIC_BASE_URL ?? '',
    )
    apiBaseUrlLive = apiBaseUrl
    onDebug(
      `[runner:session] Fetched remote config: ${sources.length} source(s), ${pushTargets.length} push target(s), api_base_url=${apiBaseUrl}`,
    )

    // densable djv — governed git supersedes anthropic git-proxy
    const governed = parseGovernedGitConfig(
      remote.governed_git as
        | {
            git_mount_base_url?: string
            tool_config?: { git_config?: boolean; gh_path_shim?: boolean }
          }
        | undefined,
      () => {
        if (!sessionTokenLive) {
          throw new Error(
            'governed git credential requested but no session token is available — token issue/refresh failed?',
          )
        }
        return sessionTokenLive
      },
      onStatus,
    )
    if (governed) {
      onStatus(
        `[runner:session] governed git ACTIVE for ${sessionId}: pre-CLI clone via git mount, in-session git/gh via the session relay (git_config=${governed.toolConfig.gitConfig}, gh_path_shim=${governed.toolConfig.ghPathShim})` +
          (multiCap
            ? ' — capacity>1: shared-canonical prep relies on per-invocation git hardening (no cross-session sanitize)'
            : ''),
      )
      if (opts.anthropicGitProxyBaseUrl) {
        onStatus(
          "[runner:warn] governed git supersedes --use-anthropic-git-proxy for this session — the work item's environment has ccr_runner_governed_git enabled; the legacy git-proxy flag is ignored",
        )
      }
      if (opts.pushOutcomeOnRelease) {
        onStatus(
          '[runner:warn] --push-outcome-on-release under governed git pushes to the PLAIN upstream URL with customer-managed credentials (the governed mount is read-only and the session relay ends with the child). If no ambient git credential covers the push target, the release-time push will fail naming this flag.',
        )
      }
      const gitTlsState = createGitTlsSessionState(
        process.env,
        process.platform === 'win32',
        { mountBaseUrl: governed.mountBaseUrl },
        join(sessionDir, 'runner-trust-bundle.pem'),
        multiCap,
      )
      await prepareGitTlsTrustBundle(gitTlsState, (certFile, bundlePath) =>
        buildGitTrustBundle(certFile, bundlePath, onDebug),
      )
      const leftOutWarning = formatCertificatesLeftOutWarning([
        gitTlsState.trustBundle,
      ])
      if (leftOutWarning) onStatus(leftOutWarning)
      const mountTlsWarning = formatRunnerMountTlsWarning(gitTlsState)
      if (mountTlsWarning) onStatus(mountTlsWarning)
    }
    const anthropicProxy = governed ? undefined : opts.anthropicGitProxyBaseUrl

    // Official 2.1.325 #2381: refuse session if sessionDir is a symlink
    await assertRunnerPathNotSymlink(sessionDir, 'session folder')

    const hooksDir = opts.hooksDir ?? process.env.SELF_HOSTED_RUNNER_HOOKS_DIR
    const workspacePaths: string[] = []
    const checkoutHookPath = await resolveHookPath(hooksDir, 'checkout')
    if (checkoutHookPath && opts.pushOutcomeOnRelease) {
      onStatus(
        `[runner:warn] --push-outcome-on-release does not push repos checked out via the checkout lifecycle hook (${checkoutHookPath}); use the post-session hook to snapshot those`,
      )
    }

    // densable: map sources via full pjv (governed / proxy / legacy)
    let mapped: ReturnType<typeof mapSourcesForCheckout> = []
    if (sources.length > 0) {
      const rawSources = sources as Array<Record<string, unknown>>
      try {
        mapped = mapSourcesForCheckout(rawSources, {
          gitSshRewriteHosts: opts.gitSshRewriteHosts,
          gitHostRewrites: opts.gitHostRewrites,
          onDebug,
          anthropicGitProxy: anthropicProxy
            ? { apiBaseUrl: anthropicProxy, sessionId }
            : undefined,
          governedGit: governed
            ? {
                mountBaseUrl: governed.mountBaseUrl,
                getSessionToken: governed.getSessionToken,
              }
            : undefined,
        })
      } catch (err) {
        exitBeforeInit(true)
        throw err
      }
    }

    // densable: registerWorker + epoch fence BEFORE clone (rBh order).
    // Product previously cloned before register; densable posts prep events
    // with worker epoch, so register first then aWd/H2h.
    // Le/Ue/qe live arrays declared outer for densable finally cleanup.
    const worktrees = worktreesLive
    const hookCheckoutPaths = hookCheckoutPathsLive
    const outcomeTracks = outcomeTracksLive
    const pushBranchMap = mapOutcomeBranchLists(
      mapPushTargetsFromRemote(pushTargets),
    )
    const canonicalLocks =
      opts.canonicalLocks ?? new Map<string, Promise<unknown>>()

    const epoch = await retryAsync(
      () => api.registerWorker(apiBaseUrl, sessionId, sessionToken, signal),
      {
        initialDelayMs: 500,
        maxDelayMs: 8000,
        maxAttempts: 5,
        shouldRetry: isRetryableRunnerError,
        signal,
        onRetry: (n, err) => {
          onDebug(
            `[runner:session] registerWorker attempt ${n} transient failure (${errMsg(err)}) — retrying`,
          )
        },
      },
    )
    if (epoch === undefined) {
      exitBeforeInit(false)
      exitResultForCleanup = 'interrupted'
      return { result: 'interrupted' }
    }
    workerEpochLive = epoch
    onDebug(`[runner:session] Registered worker, epoch=${epoch}`)

    await retryAsync(
      () =>
        api.updateSessionWorkerState(
          apiBaseUrl,
          sessionId,
          sessionToken,
          epoch,
          undefined,
          signal,
        ),
      {
        initialDelayMs: 500,
        maxDelayMs: 8000,
        maxAttempts: 5,
        shouldRetry: isRetryableRunnerError,
        signal,
        onRetry: (n, err) => {
          onDebug(
            `[runner:session] updateSessionWorkerState attempt ${n} transient failure (${errMsg(err)}) — retrying`,
          )
        },
      },
    )
    if (signal.aborted) {
      exitBeforeInit(false)
      exitResultForCleanup = 'interrupted'
      return { result: 'interrupted' }
    }

    // densable WJl epoch fence + mkdir + njv host seed + governed gitconfig
    const fencePath = sessionIngressTokenPath(configDir, epoch)
    fencePathLive = fencePath
    await withTimeoutMs(
      mkdir(sessionDir, { recursive: true }),
      30_000,
      `[runner:stuck] mkdir ${sessionDir}`,
    )
    await withTimeoutMs(
      mkdir(configDir, { recursive: true, mode: 0o700 }),
      30_000,
      `[runner:stuck] mkdir ${configDir}`,
    )
    await withTimeoutMs(
      mkdir(stageFileRoot, { recursive: true }),
      30_000,
      `[runner:stuck] mkdir ${stageFileRoot}`,
    )
    fenceWriteChain = writeSessionIngressToken(
      fencePath,
      sessionToken,
      onStatus,
      fenceBg.onBackground,
    )
    await fenceWriteChain
    onDebug(
      `[runner:session] Epoch fence passed for ${sessionId} (epoch=${epoch})`,
    )
    // densable z2h prep heartbeat every 30s until spawn
    prepHeartbeat = startIntervalRefreshLoop({
      intervalMs: 30_000,
      signal,
      refresh: async () => {
        await api.heartbeat(apiBaseUrl, sessionId, sessionToken, epoch, signal)
        onDebug(`[runner:session] prep heartbeat sent for ${sessionId}`)
      },
      onError: err => {
        onDebug(`[runner:session] prep heartbeat failed: ${errMsg(err)}`)
      },
    })

    const configSeedStart = performance.now()
    await seedHostConfigIntoSession(
      configDir,
      opts.hostConfigSnapshot,
      onDebug,
      onStatus,
    )
    const configSeedMs = Math.round(performance.now() - configSeedStart)
    onDebug(
      `[runner:session] ${sessionId} runner_prep_config_seed_ms=${configSeedMs}`,
    )
    opts.onInitStepDuration?.('runner_prep_config_seed_ms', configSeedMs / 1000)

    if (governed?.toolConfig.gitConfig) {
      const gitProxyConfigStart = performance.now()
      await writeGovernedGitconfigSeed(
        gitconfigPath,
        opts.governedGitConfigSeed ?? '',
      )
      // Official 2.1.328 (#633): explicitly disable inherited http.proactiveAuth
      // in the governed gitconfig so host-level settings do not break fetch/push.
      await governedGitSpawn([
        'config',
        '--file',
        gitconfigPath,
        '--replace-all',
        GOVERNED_GIT_DISABLE_PROACTIVE_AUTH_KEY,
        'none',
      ]).catch(err =>
        onDebug(
          `[runner:session] governed git: could not set ${GOVERNED_GIT_DISABLE_PROACTIVE_AUTH_KEY}=none: ${errMsg(err)}`,
        ),
      )
      if (restoreHooks) {
        for (const [k, v] of governedSigningEntries(baseDir)) {
          await governedGitSpawn([
            'config',
            '--file',
            gitconfigPath,
            '--replace-all',
            k,
            v,
          ])
        }
      }
      const gitProxyConfigMs = Math.round(
        performance.now() - gitProxyConfigStart,
      )
      onDebug(
        `[runner:session] ${sessionId} runner_prep_git_proxy_config_ms=${gitProxyConfigMs}`,
      )
      opts.onInitStepDuration?.(
        'runner_prep_git_proxy_config_ms',
        gitProxyConfigMs / 1000,
      )
    }

    // densable Xt — step event helper (best-effort after register)
    const postStep = async (
      stepId: string,
      status: 'started' | 'completed' | 'failed',
      content: string,
      extra?: Record<string, string>,
    ): Promise<void> => {
      try {
        await api.postWorkerEvents(
          apiBaseUrl,
          sessionId,
          sessionTokenLive,
          epoch,
          [prepStepEvent(stepId, status, content, extra)],
          signal,
        )
      } catch (err) {
        // densable AKn — epoch mismatch aborts session
        if (isEpochMismatchRunnerError(err)) throw err
        onDebug(`[runner:session] step event post failed: ${errMsg(err)}`)
      }
    }
    // densable sr — Bjv init_milestone activity post
    const postMilestone = async (message: string): Promise<void> => {
      try {
        await api.postWorkerEvents(
          apiBaseUrl,
          sessionId,
          sessionTokenLive,
          epoch,
          [initMilestoneEvent(message)],
          signal,
        )
      } catch (err) {
        if (isEpochMismatchRunnerError(err)) throw err
        onDebug(`[runner:session] activity event post failed: ${errMsg(err)}`)
      }
    }
    await postStep('provision', 'completed', 'Runner registered', {
      expected_steps:
        mapped.length > 0 ? 'provision,clone,start_cc' : 'provision,start_cc',
    })

    // densable: prepare sources — H2h checkout hook OR aWd built-in clone
    const skippedRepositories: SkippedSessionRepository[] = []
    if (mapped.length > 0) {
      onStatus(
        `[runner:session] Preparing ${mapped.length} git ${
          mapped.length === 1 ? 'repository' : 'repositories'
        } (${
          checkoutHookPath
            ? 'checkout hook'
            : multiCap
              ? 'worktree'
              : 'canonical-direct'
        } mode)`,
      )
      const preparedRepos: string[] = []
      const preparedSources: MappedCheckoutSource[] = []
      const preparedUrls: string[] = []
      const preparedPaths: string[] = []
      // #1825: track used checkout folder names per session (case-insensitive)
      const usedCheckoutFolderNames = new Set<string>()
      let lastSkippedError: unknown
      let lastThrottledError: unknown

      for (const src of mapped) {
        if (!isCheckoutHookSourceType(src.type)) continue
        const slug = sourceCheckoutSlug(src)
        const defaultCanon = sourceCanonicalPath(baseDir, src)
        const canon = defaultCanon
          ? resolveRepositoryFolderPath(
              src.repo,
              opts.repositoryFolders,
              defaultCanon,
            )
          : undefined
        if (!slug || !canon) {
          exitBeforeInit(true)
          throw new Error(
            `Source '${src.url}' resolved to an unsafe repo path (slug='${src.repo}'). Check for path traversal in the URL.`,
          )
        }
        await postMilestone(`Preparing ${src.repo}...`)
        await postStep('clone', 'started', `Preparing ${src.repo}`, {
          step_detail: src.repo,
        })
        const isWorkRepo = (pushBranchMap.get(src.repo)?.length ?? 0) > 0
        // Official 2.1.328 (#681): refuse symbolic-link push-target repo paths
        // early before cloning/fetching at capacity 1.
        if (!multiCap && !checkoutHookPath && isWorkRepo) {
          await assertPushTargetRepoPathNotSymlink(canon, baseDir)
        }
        try {
          if (checkoutHookPath) {
            if (src.ref && !isSafeGitRevision(src.ref)) {
              exitBeforeInit(true)
              throw new Error(
                `[runner:session] refusing to pass unsafe ref to checkout hook: ${src.ref}`,
              )
            }
            const repoUrl =
              src.governedMount && src.upstreamUrl ? src.upstreamUrl : src.url
            if (!repoUrl || !isSafeGitUrl(repoUrl)) {
              exitBeforeInit(true)
              throw new Error(
                `[runner:session] refusing to pass unsafe repo URL to checkout hook: ${repoUrl}`,
              )
            }
            const folderName = allocateCheckoutFolderName(
              slug,
              usedCheckoutFolderNames,
            )
            if (folderName !== slug) {
              onStatus(
                `[runner:hook] the folder name ${slug} is already used in this session (ignoring case); ${src.repo} goes in ${folderName}`,
              )
            }
            const checkoutPath = join(sessionDir, folderName)
            await runCheckoutHook({
              hookPath: checkoutHookPath,
              sessionId,
              repoUrl,
              repoRef: src.ref,
              checkoutPath,
              apiBaseUrl,
              gitMountUrl: src.governedMount ? src.url : '',
              sessionAccessToken: sessionToken,
              cwd: sessionDir,
              onStatus,
              onDebug,
              signal,
              timeoutMs:
                opts.checkoutHookTimeoutMs ?? DEFAULT_CHECKOUT_HOOK_TIMEOUT_MS,
            })
            preparedPaths.push(checkoutPath)
            preparedRepos.push(src.repo)
            preparedSources.push(src)
            preparedUrls.push(src.url ?? '')
            hookCheckoutPaths.push(checkoutPath)
            workspacePaths.push(checkoutPath)
            await postStep('clone', 'completed', `Prepared ${src.repo}`, {
              step_detail: src.repo,
            })
            continue
          }

          // densable built-in aWd path (no checkout hook)
          // Official 2.1.325 #2381: refuse built-in repository path if it (or
          // any segment under sessionDir) is a symbolic link. Checkout-hook
          // checkouts above are intentionally exempt.
          const worktreePath = multiCap ? join(sessionDir, slug) : canon
          await assertRunnerPathNotSymlink(canon, 'repository path')
          if (worktreePath !== canon) {
            await assertRunnerPathNotSymlink(
              worktreePath,
              'repository path',
              sessionDir,
            )
          }
          await withCanonicalLock(
            canonicalLocks,
            canon,
            async () => {
              let didSanitize = false
              if (anthropicProxy || (governed && !multiCap)) {
                if (shouldSanitizeCanonical(onStatus, canon)) {
                  await sanitizeCanonicalGitState(canon, onDebug, src.url)
                  didSanitize = true
                }
              } else {
                await resetStaleGitProxyCredHelper(canon, onDebug, !multiCap)
              }
              const prepSource: GitPrepareSource = {
                type: src.type,
                repo: src.repo,
                ref: src.ref,
                url: src.url,
                getAuthToken: src.getAuthToken,
                governedMount: src.governedMount,
                upstreamUrl: src.upstreamUrl,
                ...(didSanitize && {
                  sanitized: { onIndexFromHead: () => {} },
                }),
              }
              await prepareSources({
                baseDir,
                repoPath: canon,
                repositoryFolders: opts.repositoryFolders,
                sources: [prepSource],
                alwaysFetch: true,
                skipReset: multiCap,
                skipValidation: Boolean(
                  process.env.CLAUDE_RUNNER_TRUST_CANONICAL_PREWARM &&
                    !multiCap,
                ),
                onDebug,
                onPhase: (phase, ms, extra) => {
                  api
                    .postWorkerEvents(
                      apiBaseUrl,
                      sessionId,
                      sessionToken,
                      epoch,
                      [prepClonePhaseEvent(src.repo, phase, ms, extra)],
                      signal,
                    )
                    .catch(err =>
                      onDebug(
                        `[runner:session] prep-phase event post failed: ${errMsg(err)}`,
                      ),
                    )
                },
                onProgress: (cmd, progress) => {
                  const detail =
                    progress.total !== undefined
                      ? ` (${progress.done}/${progress.total})`
                      : ''
                  void postStep(
                    'clone',
                    'started',
                    `${src.repo} — ${progress.label} ${progress.pct}%${detail}`,
                    {
                      step_detail: src.repo,
                      clone_sub: cmd,
                      progress_label: progress.label,
                      progress_pct: String(progress.pct),
                      ...(progress.done !== undefined
                        ? { progress_done: String(progress.done) }
                        : {}),
                      ...(progress.total !== undefined
                        ? { progress_total: String(progress.total) }
                        : {}),
                    },
                  )
                },
                signal,
              })
              if (multiCap) {
                await addSessionWorktree({
                  canonicalRepoPath: canon,
                  worktreePath,
                  ref: src.ref,
                  onDebug,
                  signal,
                })
              }
            },
            signal,
          )
          if (multiCap) {
            worktrees.push({
              canonicalRepoPath: canon,
              worktreePath,
            })
          }
          preparedPaths.push(worktreePath)
          preparedRepos.push(src.repo)
          preparedSources.push(src)
          preparedUrls.push(src.url ?? '')
          workspacePaths.push(worktreePath)
          await postStep('clone', 'completed', `Prepared ${src.repo}`, {
            step_detail: src.repo,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          if (
            err instanceof FetchRefNotFoundError ||
            (Boolean(checkoutHookPath) && isSourceRefNotFoundMessage(msg))
          ) {
            if (!isWorkRepo) {
              const refLabel = src.ref ? `'${src.ref}'` : 'the configured ref'
              skippedRepositories.push({
                repo: src.repo,
                reason: `source ref ${refLabel} no longer exists on remote`,
              })
              onDebug(
                `[runner:session] context source ${src.repo} ref ${refLabel} permanently not found on remote; skipping (not a work repo — no push_targets entry)`,
              )
              await postStep(
                'clone',
                'completed',
                `Skipped ${src.repo} — source ref ${refLabel} no longer exists on remote; continuing without this context repo`,
                { step_detail: src.repo },
              )
              continue
            }
            const e = new Error(msg)
            e.name = 'SourceRefNotFound'
            opts.onSessionStartHookError?.()
            exitBeforeInit(true)
            throw e
          }
          // densable 2.1.228 #6 — checkout hook fail on non-work context repo
          // (no push_targets): warn + skip instead of aborting the session.
          if (checkoutHookPath && !isWorkRepo && !signal.aborted) {
            skippedRepositories.push({
              repo: src.repo,
              reason: 'its checkout hook failed',
            })
            onDebug(
              `[runner:warn] checkout hook failed for context source ${src.repo} (context_source_checkout_hook_failed); not a work repo (no push_targets entry), skipping it: ${msg}`,
            )
            await postStep(
              'clone',
              'completed',
              `Skipped ${src.repo} — its checkout hook failed; continuing without this context repo`,
              { step_detail: src.repo },
            )
            continue
          }
          if (
            !isWorkRepo &&
            (err instanceof RepositoryAccessError ||
              err instanceof FetchThrottledError) &&
            err.throttle !== undefined &&
            !signal.aborted
          ) {
            lastSkippedError ??= err
            lastThrottledError ??= err
            skippedRepositories.push({
              repo: src.repo,
              reason: `told to try again later (${REPOSITORY_THROTTLE_LABELS[err.throttle]})`,
            })
            onDebug(
              `[runner:warn] could not read context source ${src.repo} (told to try again later: ${REPOSITORY_THROTTLE_LABELS[err.throttle]}); not a work repo (no push_targets entry), skipping it: ${msg}`,
            )
            await postStep(
              'clone',
              'completed',
              `Skipped ${src.repo} — after several tries this runner was still told to try again later; a rate limit is the usual cause. This session runs without it. It is tried again the next time this session starts.`,
              {
                step_detail: src.repo,
                skip_kind: 'context_source_throttled',
                skip_reason: err.throttle,
              },
            )
            continue
          }
          if (checkoutHookPath) opts.onSessionStartHookError?.()
          exitBeforeInit(true)
          throw err
        }
      }

      if (preparedPaths.length === 0 && lastSkippedError !== undefined) {
        throw lastThrottledError ?? lastSkippedError
      }

      await postStep('clone', 'completed', 'Finished preparing sources')

      // densable Tjv — wire repo-local git-proxy cred helper (Be tracks for finally unset)
      if (anthropicProxy) {
        let proxyOrigin = ''
        try {
          proxyOrigin = new URL(anthropicProxy).origin
        } catch {
          proxyOrigin = ''
        }
        for (let i = 0; i < preparedPaths.length; i++) {
          const src = preparedSources[i]
          const path = preparedPaths[i]!
          if (!src?.getAuthToken) continue
          if (hookCheckoutPaths.includes(path)) continue
          if (proxyOrigin) {
            proxyCredTracksLive.push({ path, origin: proxyOrigin })
          }
          await wireGitProxyRepoLocalCredHelper(
            path,
            anthropicProxy,
            onDebug,
            signal,
          )
        }
      }
      // densable vjv — governed: reset origin to plain upstream
      if (governed) {
        const seen = new Set<string>()
        for (let i = 0; i < preparedPaths.length; i++) {
          const src = preparedSources[i]
          const path = preparedPaths[i]!
          if (!src?.governedMount || !src.upstreamUrl) continue
          if (hookCheckoutPaths.includes(path)) continue
          const canon =
            worktrees.find(w => w.worktreePath === path)?.canonicalRepoPath ??
            path
          if (seen.has(canon)) continue
          seen.add(canon)
          const resetRemoteStart = performance.now()
          await resetGovernedOriginToUpstream(
            canon,
            src.upstreamUrl,
            onDebug,
            signal,
          )
          const resetRemoteMs = Math.round(performance.now() - resetRemoteStart)
          onDebug(
            `[runner:session] ${sessionId} runner_prep_reset_remote_ms=${resetRemoteMs}`,
          )
          opts.onInitStepDuration?.(
            'runner_prep_reset_remote_ms',
            resetRemoteMs / 1000,
          )
        }
      }

      // densable Ojv/Djv/Pjv — outcome branch prep + track for push-on-release
      for (let i = 0; i < preparedPaths.length; i++) {
        const repo = preparedRepos[i]!
        const branches = pushBranchMap.get(repo)
        if (!branches || branches.length === 0) continue
        const [primary, ...extra] = branches
        if (!primary) continue
        const path = preparedPaths[i]!
        const src = preparedSources[i]!
        const wt = worktrees.find(w => w.worktreePath === path)
        const canon = wt?.canonicalRepoPath ?? path
        if (extra.length > 0) {
          const useAuth = Boolean(
            src.getAuthToken && !hookCheckoutPaths.includes(path),
          )
          await fetchOutcomeBranches(
            path,
            extra,
            onDebug,
            signal,
            spawn,
            preparedUrls[i]!.startsWith('file://'),
            anthropicProxy && useAuth ? src.url : undefined,
            src.governedMount && useAuth
              ? { url: src.url, getToken: src.getAuthToken! }
              : undefined,
          )
        }
        let startPoint: string | undefined
        if (
          opts.pushOutcomeOnRelease &&
          epoch > 1 &&
          !hookCheckoutPaths.includes(path)
        ) {
          // Official 2.1.345 (#365): warn on kept-disk resume with --push-outcome-on-release
          // and skip fetching the outcome branch if the source branch already holds its last commit.
          const existingOutcomeTip = await revParseVerify(
            canon,
            `refs/heads/${primary}`,
          )
          const sourceHeadCommit = await revParseVerify(path, 'HEAD')
          if (existingOutcomeTip) {
            onStatus(formatPushOutcomeKeptDiskWarning(path, primary))
          }
          const shouldFetch = await shouldFetchOutcomeBranchOnResume(
            canon,
            existingOutcomeTip,
            sourceHeadCommit,
          )
          if (
            shouldFetch &&
            (await fetchPriorOutcomeBranch(
              canon,
              primary,
              {
                type: src.type,
                repo: src.repo,
                ref: src.ref,
                url: src.url,
                getAuthToken: src.getAuthToken,
                governedMount: src.governedMount,
                upstreamUrl: src.upstreamUrl,
              },
              PUSH_ON_RELEASE_RESUME_FETCH_MS,
              onDebug,
              signal,
            ))
          ) {
            const candidateStartPoint = `refs/remotes/origin/${primary}`
            if (sourceHeadCommit) {
              const diffCheck = await checkResumedCommitAutoExecutedDiff(
                {
                  repoPath: canon,
                  gitURL: src.url,
                  authURL: src.url,
                  onDebug,
                  signal,
                },
                canon,
                sourceHeadCommit,
                candidateStartPoint,
              ).catch(() => ({ safe: true, changedPaths: [] as string[] }))
              if (!diffCheck.safe) {
                onStatus(
                  `[runner:warn] Refusing to reuse prior outcome branch "${primary}" on resume: auto-executed repo files changed (${diffCheck.changedPaths.join(', ')})`,
                )
              } else {
                startPoint = candidateStartPoint
              }
            } else {
              startPoint = candidateStartPoint
            }
          }
        }
        await createOutcomeBranch(
          path,
          primary,
          onDebug,
          signal,
          Boolean(opts.anthropicGitProxyBaseUrl),
          startPoint,
        )
        if (hookCheckoutPaths.includes(path)) continue
        outcomeTracks.push({
          canonicalPath: canon,
          branch: primary,
          needsDetach: !wt,
          createdSha: opts.pushOutcomeOnRelease
            ? await revParseVerify(canon, `refs/heads/${primary}`)
            : undefined,
          source: src,
        })
      }
    }

    // densable G2h + xjv/Ijv remote.cwd gate (reject symlink / out-of-root)
    const remoteCwd = typeof remote.cwd === 'string' ? remote.cwd : undefined
    let { childCwd, addDirs } = resolveChildCwdAndAddDirs(
      sessionDir,
      workspacePaths,
      remoteCwd,
    )
    if (remoteCwd) {
      const accepted = await acceptRemoteCwdUnderSession(
        sessionDir,
        remoteCwd,
        resolveUnderSessionRoot,
      )
      if (accepted === null) {
        onDebug(
          `[runner:session] config.cwd=${remoteCwd} rejected (not under ${sessionDir}, a segment is a symlink, or fs op timed out)`,
        )
        ;({ childCwd, addDirs } = resolveChildCwdAndAddDirs(
          sessionDir,
          workspacePaths,
        ))
      }
    }
    if (addDirs.length > 0) {
      onDebug(`[runner:session] cwd=${childCwd} + ${addDirs.length} --add-dir`)
    }

    // densable rBh confine (EKn + kjv + outside-workspace) before spawn
    const confineMode: ConfineRepoSettings =
      opts.confineRepoSettings ?? 'enforce'
    const repoSettingsStart = performance.now()
    const confineResult = await applyRepoSettingsConfine({
      mode: confineMode,
      childCwd,
      addDirs,
      preparedPaths: workspacePaths,
      configDir,
      stageFileRoot,
      trustWorkspace: opts.trustWorkspace,
      onStatus,
    })
    const repoSettingsMs = Math.round(performance.now() - repoSettingsStart)
    onDebug(
      `[runner:session] ${sessionId} runner_prep_repo_settings_ms=${repoSettingsMs}`,
    )
    opts.onInitStepDuration?.(
      'runner_prep_repo_settings_ms',
      repoSettingsMs / 1000,
    )

    // densable post-confine EKn: session config dir vs global sG/Kw/f2t temps
    assertConfigDirOutsideGlobalTemp(configDir)

    // densable D: Set([ht, ...qt, ...Le.canonicalRepoPath])
    // ht=childCwd, qt=workspacePaths (prepared checkouts), Le=worktrees
    if (opts.trustWorkspace !== false) {
      const trustPaths = [
        childCwd,
        ...workspacePaths,
        ...worktrees.map(w => w.canonicalRepoPath),
      ]
      await seedPersistedWorkspaceTrust({
        configDir,
        trustPaths,
        hostMcpServers: opts.hostConfigSnapshot?.mcpServers,
        configSuffix: claudeConfigFileSuffix(),
        onDebug,
      })
    } else {
      // Official 2.1.328 (#636): even with `--trust-workspace false`, replace a
      // damaged `.claude.json` with clean defaults (MCP servers disabled) so the
      // session child does not abort on startup.
      await ensureReadableSessionClaudeJson({
        configDir,
        trustWorkspace: false,
        configSuffix: claudeConfigFileSuffix(),
        onStatus,
      })
    }

    // densable remote mcp_config.content (base64) → mcp-config.json
    let mcpConfigPath: string | undefined
    const mcpCfg = (remote as { mcp_config?: { content?: string } }).mcp_config
    if (typeof mcpCfg?.content === 'string' && mcpCfg.content.length > 0) {
      mcpConfigPath = await writeRemoteMcpConfig(
        configDir,
        mcpCfg.content,
        onDebug,
      )
      mcpConfigPathLive = mcpConfigPath
    }

    // densable 2.1.229 #2: X.launcher_hooks → yjw → Pe + --settings
    // if (X.launcher_hooks && (!Array.isArray || length>0)) materialize
    let launcherSettingsPath: string | undefined
    const launcherHooks = (remote as { launcher_hooks?: unknown })
      .launcher_hooks
    if (
      launcherHooks !== undefined &&
      (!Array.isArray(launcherHooks) || launcherHooks.length > 0)
    ) {
      const materialized = await materializeLauncherHooks(
        configDir,
        launcherHooks,
        launcherCleanupPaths,
        onDebug,
        onStatus,
      )
      if (materialized) {
        launcherSettingsPath = materialized.settingsPath
        launcherSettingsPathLive = launcherSettingsPath
        if (confineResult.repoDisablesAllHooks) {
          onStatus(
            '[runner:session] launcher_hooks materialized, but a repo .claude/settings.json or settings.local.json carries disableAllHooks:true — the child will drop every flagSettings hook (CCR-supplied Stop reply-gate included)',
          )
        } else if (confineResult.confineScanAborted) {
          // densable ke(…, self_hosted_launcher_hooks_confine_scan_aborted)
          onDebug(
            '[runner:session] launcher_hooks: confine scan aborted (warn mode) — hooks still wired via --settings',
          )
        }
      }
    }

    // densable: after git prep + mcp_config + launcher_hooks, abort before spawn
    if (signal.aborted) {
      onDebug(
        `[runner:session] Aborted after git prep for ${sessionId} — bailing before spawn`,
      )
      exitResultForCleanup = 'abandoned'
      return { result: 'abandoned' }
    }

    // densable: onChildInit ends init phase (Q=!0 + _.({kind:"end"})) — not pre-spawn
    // endInitOk is wired via spawn onInitObserved below

    const runPostHook = async (
      exitReason: string,
      optsExtra?: { sessionGone?: boolean; epochStale?: boolean },
    ): Promise<void> => {
      // densable finally: push-on-release before post-session hook
      // densable: M && Je && re!=="completed" && reason!=="deassign" && !Ge && qe.length
      if (
        opts.pushOutcomeOnRelease &&
        exitReason !== 'completed' &&
        !optsExtra?.sessionGone &&
        !optsExtra?.epochStale &&
        !epochStaleForCleanup &&
        outcomeTracks.length > 0 &&
        String((signal as AbortSignal & { reason?: unknown }).reason ?? '') !==
          'deassign'
      ) {
        onStatus(
          `[runner:session] ${sessionId} ${exitReason}: --push-outcome-on-release pushing ${outcomeTracks.length} outcome branch(es) to the source remote`,
        )
        // Official 2.1.345 (#363, #371): allow slow pushes up to 15 minutes
        // (PUSH_OUTCOME_SLOW_MAX_MS) unless the runner is shutting down
        // (signal.aborted), where it is capped by PUSH_OUTCOME_BUDGET_MS.
        const pushBudgetMs = signal.aborted
          ? PUSH_OUTCOME_BUDGET_MS
          : PUSH_OUTCOME_SLOW_MAX_MS
        const budgetEnd = Date.now() + pushBudgetMs
        for (const track of outcomeTracks) {
          let remain = budgetEnd - Date.now()
          if (remain <= 0) {
            onDebug(
              `[runner:session] push-on-release budget exhausted; skipping '${track.branch}' (best-effort)`,
            )
            continue
          }
          if (track.createdSha) {
            const head = await revParseVerify(
              track.canonicalPath,
              `refs/heads/${track.branch}`,
              remain,
            )
            if (head === track.createdSha) {
              onDebug(
                `[runner:session] push-on-release '${track.branch}' has no commits since creation; skipping (best-effort)`,
              )
              continue
            }
          }
          remain = budgetEnd - Date.now()
          if (remain <= 0) {
            onDebug(
              `[runner:session] push-on-release budget exhausted; skipping '${track.branch}' (best-effort)`,
            )
            continue
          }
          let slowPushTimer: ReturnType<typeof setTimeout> | undefined
          if (remain > PUSH_OUTCOME_BUDGET_MS) {
            slowPushTimer = setTimeout(() => {
              onStatus(
                `[runner:exit] waiting for the slow --push-outcome-on-release push of ${track.branch} (session ${sessionId}) — holding up to ${Math.round(PUSH_OUTCOME_SLOW_MAX_MS / 60_000)}m so commits are not lost`,
              )
            }, PUSH_OUTCOME_BUDGET_MS)
            slowPushTimer.unref?.()
          }
          try {
            await pushOutcomeBranch(
              track.canonicalPath,
              track.branch,
              {
                type: track.source.type,
                repo: track.source.repo,
                ref: track.source.ref,
                url: track.source.url,
                getAuthToken: track.source.getAuthToken,
                governedMount: track.source.governedMount,
                upstreamUrl: track.source.upstreamUrl,
              },
              remain,
              onDebug,
            )
          } finally {
            if (slowPushTimer) clearTimeout(slowPushTimer)
          }
        }
      }

      const postHookBudgetMs =
        opts.postSessionHookTimeoutMs ??
        (readEnvMs('SELF_HOSTED_RUNNER_POST_SESSION_HOOK_TIMEOUT_MS') ||
          DEFAULT_POST_SESSION_HOOK_TIMEOUT_MS)
      // Official 2.1.328 (#638): size the post-session disk/hook probe timeout
      // for slow mounts without consuming the final save budget.
      const diskProbeTimeoutMs = computePostSessionDiskProbeTimeoutMs(
        postHookBudgetMs,
        Boolean(hooksDir),
      )
      const postPath = await withTimeoutMs(
        resolveHookPath(hooksDir, 'post-session'),
        diskProbeTimeoutMs,
        '[runner:hook:post-session] hook probe',
      ).catch(err => {
        onDebug(
          `[runner:hook:post-session] hook probe failed/timed out after ${diskProbeTimeoutMs}ms: ${errMsg(err)}`,
        )
        return undefined
      })
      if (postPath) {
        await runPostSessionHook({
          hookPath: postPath,
          sessionId,
          exitReason,
          debugLogPath: debugFile,
          workspacePaths:
            workspacePaths.length > 0 ? workspacePaths : [sessionDir],
          apiBaseUrl,
          sessionAccessToken: sessionToken,
          cwd: sessionDir,
          timeoutMs: postHookBudgetMs,
          clientPlatform: opts.clientPlatform,
          onStatus,
          onDebug,
        }).catch(err => {
          onDebug(
            `[runner:hook:post-session] unexpected rejection (ignored): ${errMsg(err)}`,
          )
        })
      }

      // densable Fjv runs in outer finally (not Je-gated) — see finally below
    }

    if (opts.skipSpawn) {
      // densable skip path has no child init; close init metrics here
      endInitOk()
      exitResultForCleanup = 'completed'
      await runPostHook('completed')
      return { result: 'completed', exitCode: 0 }
    }

    const inferenceAuth = remote.inference_auth as
      | { access_token?: string; expires_in_seconds?: number }
      | undefined
    const accessToken = inferenceAuth?.access_token
    if (!accessToken) {
      throw new Error(
        `Session ${sessionId} /remote response is missing inference_auth.access_token`,
      )
    }
    if (inferenceAuth?.expires_in_seconds !== undefined) {
      onDebug(
        `[runner:session] inference_auth set (expires_in=${inferenceAuth.expires_in_seconds}s)`,
      )
    }

    // densable qUi/at — session_token refresh scheduler (before spawn)
    sessionTokenRefresh = createRunnerTokenRefreshScheduler({
      label: 'self-hosted-runner-session',
      getAccessToken: async () => {
        try {
          const res = await api.refreshToken(sessionTokenLive)
          return String(res.token)
        } catch (err) {
          if (handleSessionGone(err, 'refreshToken')) {
            sessionTokenRefresh?.cancel(sessionId)
          }
          throw err
        }
      },
      onRefresh: (sid, nextTok) => {
        sessionToken = nextTok
        sessionTokenLive = nextTok
        if (opts.anthropicGitProxyBaseUrl) {
          process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN = nextTok
        }
        if (fencePathLive) {
          const path = fencePathLive
          fenceWriteChain = fenceWriteChain.then(() =>
            writeSessionIngressToken(
              path,
              nextTok,
              onStatus,
              fenceBg.onBackground,
            ),
          )
        }
        sweepPendingTokenAcks({
          pendingAcks: pendingTokenAcks,
          sessionId: sid,
          onStatus,
        })
        pushTokenToChild({
          write: childStdinWrite,
          envVar: 'CLAUDE_CODE_SESSION_ACCESS_TOKEN',
          token: nextTok,
          sessionId: sid,
          label: 'session_token',
          onStatus,
          pendingAcks: pendingTokenAcks,
        })
      },
      onLog: (msg, meta) => {
        if (meta?.level === 'error') onStatus(msg)
        else onDebug(msg)
      },
    })
    sessionTokenRefresh.schedule(sessionId, sessionToken)

    // densable: re-fetch /remote for fresher config+token before spawn
    // SEA: if(jt)Y=jt  — full object replace (not inference_auth patch-only)
    try {
      const freshRemote = await retryAsync(
        () => api.getSessionRemoteConfig(sessionId, sessionToken, signal),
        {
          initialDelayMs: 1000,
          maxDelayMs: 30_000,
          maxAttempts: 5,
          shouldRetry: isRetryableRunnerError,
          signal,
          onRetry: (n, err) => {
            onDebug(
              `[runner:session] /remote re-fetch attempt ${n} failed: ${errMsg(err)}. Retrying.`,
            )
          },
        },
      )
      if (freshRemote) {
        remote = freshRemote
        // densable: after if(jt)Y=jt, spawn/Y2h/Fjv use Y.api_base_url (not frozen first fetch)
        apiBaseUrl = String(
          remote.api_base_url ?? process.env.ANTHROPIC_BASE_URL ?? '',
        )
        apiBaseUrlLive = apiBaseUrl
        const fa = remote.inference_auth as
          | { access_token?: string; expires_in_seconds?: number }
          | undefined
        onDebug(
          `[runner:session] Re-fetched /remote for fresh inference token (expires_in=${fa?.expires_in_seconds}s)`,
        )
        // densable F2h after Y=jt (not pre-refresh dump)
        if (opts.debugTokenDir && fa?.access_token) {
          await writeDebugTokenFile(
            opts.debugTokenDir,
            `inference_token_${sessionId}.txt`,
            fa.access_token,
            onStatus,
          )
        }
      } else {
        onDebug(
          '[runner:session] /remote re-fetch failed after retries — using stale step-2 token. Interval refresher will converge.',
        )
      }
    } catch (err) {
      if (handleSessionGone(err, '/remote')) {
        // densable: still proceed; child will be told end_session
      } else {
        onDebug(
          `[runner:session] /remote re-fetch error: ${errMsg(err)} — using stale step-2 token`,
        )
      }
    }

    const inferenceAuthLive = remote.inference_auth as
      | { access_token?: string; expires_in_seconds?: number }
      | undefined
    const accessTokenLive = inferenceAuthLive?.access_token ?? accessToken

    // #1769: Track consecutive inference_token renewal refusals and warn in-session once token is dead
    const renewalRefusalReporter = createInferenceRenewalRefusalReporter({
      sessionId,
      post: async event => {
        if (workerEpochLive === undefined) return
        await api.postWorkerEvents(
          apiBaseUrlLive,
          sessionId,
          sessionTokenLive,
          workerEpochLive,
          [event],
          signal,
        )
      },
      onStatus,
      over: () => sessionEnding || signal.aborted,
    })

    // densable z2h + W2h — inference token interval refresh via /remote + q2h/j2h
    const initialExpiresInSec =
      inferenceAuthLive?.expires_in_seconds ?? inferenceAuth?.expires_in_seconds
    inferenceRefresh = startIntervalRefreshLoop({
      intervalMs: inferenceRefreshIntervalMs(initialExpiresInSec),
      ttlMs:
        initialExpiresInSec && initialExpiresInSec > 0
          ? initialExpiresInSec * 1000
          : 1_800_000,
      signal,
      isDefiniteRefusal: isDefiniteInferenceRenewalRefusal,
      isTransient: err => {
        const status = getRunnerErrorHttpStatus(err)
        return isRetryableRunnerError(err) || status === 401 || status === 403
      },
      onSuccess: () => {
        renewalRefusalReporter.renewed()
      },
      refresh: async () => {
        const next = await api.getSessionRemoteConfig(
          sessionId,
          sessionTokenLive,
          signal,
        )
        const nextAuth = (
          next as {
            inference_auth?: {
              access_token?: string
              expires_in_seconds?: number
            }
          }
        ).inference_auth
        const nextTok = nextAuth?.access_token
        if (!nextTok) {
          throw new Error(
            'getSessionRemoteConfig returned no inference_auth.access_token',
          )
        }
        sweepPendingTokenAcks({
          pendingAcks: pendingTokenAcks,
          sessionId,
          onStatus,
        })
        pushTokenToChild({
          write: childStdinWrite,
          envVar: 'CLAUDE_CODE_OAUTH_TOKEN',
          token: nextTok,
          sessionId,
          label: 'inference_token',
          onStatus,
          expiresInSeconds: nextAuth?.expires_in_seconds,
          pendingAcks: pendingTokenAcks,
        })
        const nextExpiresSec = nextAuth?.expires_in_seconds
        return {
          intervalMs: inferenceRefreshIntervalMs(nextExpiresSec),
          ttlMs:
            nextExpiresSec && nextExpiresSec > 0
              ? nextExpiresSec * 1000
              : 1_800_000,
        }
      },
      onError: (err, info) => {
        // densable $e(err, "/remote") → cancel z2h permanently
        if (handleSessionGone(err, '/remote')) {
          inferenceRefresh?.cancel()
          return
        }
        const delayLabel =
          info.delayMs >= 120_000
            ? `${Math.round(info.delayMs / 60_000)}m`
            : `${Math.round(info.delayMs / 1000)}s`
        const isRefusal = isDefiniteInferenceRenewalRefusal(err)
        const reasonText = info.transient
          ? `Retrying shortly (in ${delayLabel})`
          : `${isRefusal ? `The server refused it, refusal ${info.definiteSinceSuccess} since the last success` : 'Not retrying early'} (HTTP ${getRunnerErrorHttpStatus(err) ?? 'none'}); next ${isRefusal ? '' : 'scheduled '}attempt in ${delayLabel}`
        const expiryText = info.expired
          ? " The child's current token has expired or is within a minute of expiring; its turns will fail until a refresh succeeds."
          : ''
        onStatus(
          `[runner:session] inference_token refresh failed for ${sessionId}: ${errMsg(err)}. ${reasonText}.${expiryText}`,
        )
        if (isRefusal) {
          renewalRefusalReporter.refused(err, info)
        }
      },
    })

    const rawEnvVars = (remote.environment_variables ?? {}) as Record<
      string,
      string | undefined
    >
    const rawClaudeCodeArgs = (remote.claude_code_args ?? {}) as Record<
      string,
      unknown
    >

    // Official 2.1.354 (#144 & #145): resolve runner default Opus/Sonnet model
    // overrides and fallbackModel (array or string) from host/managed settings.
    const requestedModel =
      typeof rawClaudeCodeArgs.model === 'string'
        ? rawClaudeCodeArgs.model
        : undefined
    const modelResolution = resolveRunnerModelDefaultsAndFallback({
      hostSnapshot: opts.hostConfigSnapshot,
      managedSettings: opts.managedSettings as
        | { env?: Record<string, unknown> | null; fallbackModel?: unknown }
        | null
        | undefined,
      procEnv: { ...process.env, ...rawEnvVars },
      requestedModel,
      gatewayLacksRequestedModel: Boolean(
        (remote as { gateway_lacks_requested_model?: unknown })
          .gateway_lacks_requested_model,
      ),
    })
    const envVars: Record<string, string | undefined> = { ...rawEnvVars }
    if (
      modelResolution.defaultOpusModel &&
      !envVars.ANTHROPIC_DEFAULT_OPUS_MODEL
    ) {
      envVars.ANTHROPIC_DEFAULT_OPUS_MODEL = modelResolution.defaultOpusModel
    }
    if (
      modelResolution.defaultSonnetModel &&
      !envVars.ANTHROPIC_DEFAULT_SONNET_MODEL
    ) {
      envVars.ANTHROPIC_DEFAULT_SONNET_MODEL =
        modelResolution.defaultSonnetModel
    }
    const claudeCodeArgs: Record<string, unknown> = { ...rawClaudeCodeArgs }
    const resolvedFallbackModel =
      modelResolution.gatewayFallbackForRequestedModel ??
      modelResolution.fallbackModels[0]
    if (
      resolvedFallbackModel &&
      claudeCodeArgs['fallback-model'] === undefined &&
      claudeCodeArgs.fallbackModel === undefined
    ) {
      claudeCodeArgs['fallback-model'] = resolvedFallbackModel
    }

    // Official 2.1.348 (#508) & 2.1.347 (#596): enforce per-session
    // `--nested-model-access` policy and verify nested Claude binary version.
    const hasServerManagedSettings = Boolean(
      (opts.managedSettings && Object.keys(opts.managedSettings).length > 0) ||
        Boolean((remote as { managed_settings?: unknown }).managed_settings),
    )
    const nestedAccessDecision = resolveSessionNestedModelAccess({
      nestedModelAccess: Boolean(opts.nestedModelAccess),
      hasServerManagedSettings,
      hasAnthropicManagedGit: Boolean(governed?.toolConfig.gitConfig),
      useAnthropicGitProxy: Boolean(opts.anthropicGitProxyBaseUrl),
    })
    if (opts.nestedModelAccess && hasServerManagedSettings) {
      const readVer =
        opts.readClaudeBinaryVersion ??
        (async (bin: string) => {
          const res = await execFileNoThrow(bin, ['--version'], {
            timeout: 5000,
          })
          return res.code === 0 ? res.stdout : null
        })
      const binaryVersionOutput = await readVer(execPath)
      const versionCheck = checkNestedClaudeBinaryVersion({
        nestedModelAccess: true,
        hasServerManagedSettings,
        binaryVersionOutput,
      })
      if (!versionCheck.allowed) {
        throw new Error(versionCheck.message)
      }
    }
    if (opts.nestedModelAccess && !nestedAccessDecision.allowed) {
      onStatus(`[runner:session] ${sessionId}: ${nestedAccessDecision.message}`)
    }

    // densable: cancel prep heartbeat before spawn (nt?.cancel())
    prepHeartbeat?.cancel()
    prepHeartbeat = undefined

    const spawnFn = opts.spawnChild ?? spawnSessionChild
    // Official 2.1.326 #339: evaluate built-in `gh api` stand-in eligibility
    // for this session; when on and no `gh` is on PATH (Linux/macOS), write
    // the per-session stand-in shim and expose it on child PATH.
    let ghStandinShimDir: string | undefined
    const useAnthropicGhOpt = opts.useAnthropicGh ?? 'default'
    if (useAnthropicGhOpt !== false) {
      let hostSettingsObj: Record<string, unknown> | undefined
      const rawHostSettings =
        opts.hostConfigSnapshot?.files.get('settings.json')
      if (rawHostSettings) {
        try {
          const parsed = JSON.parse(rawHostSettings.buf.toString('utf8'))
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            hostSettingsObj = parsed as Record<string, unknown>
          }
        } catch {
          // ignore unreadable host settings here
        }
      }
      const ghDecision = evaluateSessionBuiltInGhDecision({
        flag: true,
        isDefaultOffer: useAnthropicGhOpt === 'default',
        githubToolsDenied: areGitHubToolsRestrictedBySettings([
          hostSettingsObj,
        ]),
        windows: process.platform === 'win32',
        capacity,
        standaloneProxy: Boolean(
          process.env.SELF_HOSTED_RUNNER_AGENT_PROXY_URL,
        ),
        childIsOwnBinary: !process.env.SELF_HOSTED_RUNNER_EXEC_PATH,
        essentialTrafficOnly:
          process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === '1' ||
          process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === 'true',
        thirdPartyProvider: isThirdPartyProviderEnv(process.env),
        startedByClaudeCode: Boolean(process.env.CLAUDE_CODE_CHILD_SESSION),
        managedGit: Boolean(governed?.toolConfig.gitConfig),
        olderGitProxy: Boolean(opts.anthropicGitProxyBaseUrl),
        childKind: 'agent-loop',
        review: false,
      })
      if (ghDecision === 'on') {
        const ghStandinRootDir = join(baseDir, '_sessions', `${sessionId}.gh`)
        const ghShimTargetDir = join(ghStandinRootDir, 'bin')
        const shim = await writeGhStandinShimIfMissing({
          shimDir: ghShimTargetDir,
          command: [execPath, ...execArgs, 'self-hosted-runner'],
          port: GH_STANDIN_STANDALONE_PROXY,
          caBundlePath: join(
            baseDir,
            '_sessions',
            `${sessionId}.git-ca-bundle.child.pem`,
          ),
        }).catch(err => {
          onDebug(
            `[runner:session] built-in gh: ${sessionId}: shim write failed: ${errMsg(err)}`,
          )
          return undefined
        })
        if (shim) {
          ghStandinShimDir = shim.shimDir
          ghStandinRootDirLive = ghStandinRootDir
          const logFn = useAnthropicGhOpt === 'default' ? onDebug : onStatus
          logFn(
            `[runner:session] built-in gh: ${sessionId}: offered (shim at ${shim.shimPath}). Requests go to github.com through Anthropic; git is untouched.${useAnthropicGhOpt === 'default' ? ' (--use-anthropic-gh false turns it off)' : ''}`,
          )
        }
      } else if (ghDecision !== 'flag_off') {
        const logFn =
          ghDecision === 'windows' ||
          ghDecision === 'capacity' ||
          ghDecision === 'not_own_binary' ||
          ghDecision === 'essential_traffic_only' ||
          ghDecision === 'third_party_provider' ||
          ghDecision === 'started_by_claude_code' ||
          useAnthropicGhOpt === 'default'
            ? onDebug
            : onStatus
        logFn(
          `[runner:session] built-in gh: ${sessionId}: not offered: ${BUILT_IN_GH_REASON_TEXT[ghDecision]}`,
        )
      }
    }

    opts.onChildLifecycle?.('spawned')
    let childResult: SessionChildResult
    try {
      await postStep('start_cc', 'started', 'Starting Claude Code')
      childResult = await spawnFn({
        execPath,
        execArgs,
        apiBaseUrl,
        sessionId,
        sessionToken,
        workerEpoch: epoch,
        cwd: childCwd,
        configDir,
        stageFileRoot,
        debugFile,
        capacity,
        healthPort: opts.healthPort,
        clientPlatform: opts.clientPlatform,
        environmentVariables: ghStandinShimDir
          ? {
              ...envVars,
              CLAUDE_CODE_USE_ANTHROPIC_GH: '1',
              PATH: [ghStandinShimDir, envVars.PATH ?? process.env.PATH ?? '']
                .filter(Boolean)
                .join(delimiter),
            }
          : envVars,
        inferenceAccessToken: accessTokenLive,
        claudeCodeArgs,
        mcpConfigPath,
        launcherSettingsPath,
        addDirs: addDirs.length > 0 ? addDirs : undefined,
        // densable sjv(governedGit:pt, governedGitConfigPath:J)
        governedGitConfig: governed?.toolConfig.gitConfig,
        governedGhPathShim: governed?.toolConfig.ghPathShim,
        governedGitConfigPath: governed?.toolConfig.gitConfig
          ? gitconfigPath
          : undefined,
        onDebug,
        onStatus,
        signal,
        postSessionHookTimeoutMs: opts.postSessionHookTimeoutMs,
        startupTimeoutMs: opts.startupTimeoutMs,
        pushOutcomeOnRelease: opts.pushOutcomeOnRelease,
        onSessionActivity: opts.onSessionActivity,
        onBgTaskLedger: opts.onBgTaskLedger,
        onBgResultFollowUpBusy: opts.onBgResultFollowUpBusy,
        onSessionStartHookError: opts.onSessionStartHookError,
        // densable onChildInit: Q=!0, _.({kind:"end", durationSec})
        onInitObserved: () => {
          endInitOk()
        },
        onReadyIdle: opts.onReadyIdle,
        onTurnApiError: opts.onTurnApiError,
        onPreToolUseUnchecked: opts.onPreToolUseUnchecked,
        onChildSpawned: opts.onChildSpawned,
        onChildExited: opts.onChildExited,
        hostMcpServerNames: opts.hostConfigSnapshot?.mcpServers
          ? new Set(Object.keys(opts.hostConfigSnapshot.mcpServers))
          : undefined,
        baseDir,
        managedSettings: opts.managedSettings,
        hideTokenFromSandbox: opts.hideTokenFromSandbox,
        nestedModelAccess: nestedAccessDecision.allowed,
        nestedModelAllow: nestedAccessDecision.allowed
          ? opts.nestedModelAllow
          : undefined,
        onMaxLifetimeDeadline: opts.onMaxLifetimeDeadline,
        onStdinReady: write => {
          // densable onChildStdinReady: Qt=Wr; if(ke) Wr(Ze)
          childStdinWrite = line => {
            // Official 2.1.328 (#380): drop post-restart orphaned permission
            // responses when Stop/end_session settled the session or newer
            // input arrived ahead of the approval.
            if (
              epoch > 1 &&
              shouldDropRunnerPermissionResponse(line, {
                sessionStoppedAfterRestart:
                  sessionGoneNotified || sessionEnding,
              })
            ) {
              onDebug(
                `[runner:session] ${sessionId} dropping post-restart permission response after stop`,
              )
              return
            }
            write(line)
          }
          if (sessionGoneNotified) write(endSessionLine)
        },
        onTokenAck: requestId => {
          pendingTokenAcks.delete(requestId)
        },
        trustWorkspace: opts.trustWorkspace,
        appendSystemPrompt: buildSelfHostedSessionAppendPrompt({
          isResumed: epoch > 1,
          skippedRepositories,
        }),
      })
    } catch (err) {
      onStatus(`[runner:session] ${sessionId} spawn failed: ${errMsg(err)}`)
      opts.onChildLifecycle?.('failed')
      if (workerEpochLive !== undefined) {
        await postSessionFailureResult({
          apiClient: api,
          apiBaseUrl,
          sessionId,
          sessionToken,
          workerEpoch: workerEpochLive,
          exitCode: null,
          stderrTail: errMsg(err),
          onDebug,
          onStatus,
          signal,
        })
      }
      exitResultForCleanup = 'failed'
      await runPostHook('failed')
      return {
        result: 'failed',
        exitCode: null,
        failureReason: `child exited null: ${errMsg(err)}`,
        failureKind: 'SESSION_FAILURE_KIND_RUNNER_CRASH',
      }
    }

    // densable: defer onChildLifecycle for completed/failed until after
    // clean-close reclass; interrupt maps idle-release/deassign → completed
    // densable Y2h on failed/interrupted
    let sessionGone = false
    if (
      (childResult.result === 'failed' ||
        childResult.result === 'interrupted') &&
      workerEpochLive !== undefined
    ) {
      const y = await postSessionFailureResult({
        apiClient: api,
        apiBaseUrl,
        sessionId,
        sessionToken,
        workerEpoch: workerEpochLive,
        exitCode: childResult.exitCode,
        stderrTail: childResult.stderrTail,
        onDebug,
        onStatus,
        signal,
      })
      if (y === 'session_gone') sessionGone = true
      // densable: jt==="epoch_stale" → Ge=!0 (skip push-on-release)
      if (y === 'epoch_stale') epochStaleForCleanup = true
    }
    // densable / 2.1.335 (#15): clean close when child failed after server
    // end_session or HTTP 409 session_not_active ('over'), and interrupted/deassign
    // when child exited with a graceful/signal code after epoch_conflict ('taken')
    // or signal.reason === 'deassign'.
    let finalResult = childResult.result
    let finalReason: string | undefined
    let interruptedReason = String(
      (signal as AbortSignal & { reason?: unknown }).reason ?? '',
    )
    const legacySessionGoneCleanClose =
      lastServerConflict === undefined &&
      sessionGone &&
      (childResult.stderrTail.includes('SDKStartup: exiting without result') ||
        childResult.stderrTail.includes(
          'RemoteIO: transport closed permanently',
        ) ||
        childResult.stderrTail.includes('worker epoch mismatch (409)'))
    if (
      finalResult === 'failed' &&
      ((lastServerConflict === 'over' &&
        childResult.startError === undefined) ||
        legacySessionGoneCleanClose)
    ) {
      onStatus(
        `[runner:session] ${sessionId} child exit ${childResult.exitCode ?? 'null'} after server end_session — session archived/deleted; clean close, not a runner failure`,
      )
      finalResult = 'completed'
    }
    if (
      finalResult === 'failed' &&
      childResult.exitCode !== null &&
      TAKEN_EXIT_CODES.has(childResult.exitCode) &&
      (lastServerConflict === 'taken' || interruptedReason === 'deassign')
    ) {
      finalResult = 'interrupted'
      interruptedReason = 'deassign'
      logEvent('self_hosted_session_handle', {
        outcome:
          'self_hosted_session_taken_at_exit' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }

    // densable: if(Tt!==void 0&&(re==="completed"||re==="failed")) h?.(re);
    // else if(re==="interrupted") h?.(idle-release|deassign|update ? "completed" : "interrupted")
    if (finalResult === 'completed' || finalResult === 'failed') {
      opts.onChildLifecycle?.(finalResult)
    } else if (finalResult === 'interrupted') {
      opts.onChildLifecycle?.(
        interruptedReason === 'idle-release' ||
          interruptedReason === 'deassign' ||
          interruptedReason === 'update'
          ? 'completed'
          : 'interrupted',
      )
    }

    exitResultForCleanup = finalResult
    await runPostHook(finalResult, {
      sessionGone,
      epochStale: epochStaleForCleanup,
    })
    const safeStderrTail = sanitizePermanentRefWording(childResult.stderrTail)
    if (finalResult === 'failed') {
      return {
        result: 'failed',
        exitCode: childResult.exitCode,
        failureReason: `child exited ${childResult.exitCode ?? 'null'}: ${safeStderrTail}`,
        failureKind: 'SESSION_FAILURE_KIND_RUNNER_CRASH',
      }
    }
    if (finalResult === 'interrupted') {
      return {
        result: 'interrupted',
        exitCode: childResult.exitCode,
        failureReason:
          finalReason ??
          `child interrupted (SIGTERM/watchdog): ${safeStderrTail}`,
      }
    }
    return {
      result: finalResult,
      exitCode: childResult.exitCode,
    }
  } catch (err) {
    if (signal.aborted) {
      onDebug(
        `[runner:session] ${sessionId} aborted during setup (reason=${String(
          (signal as AbortSignal & { reason?: unknown }).reason ??
            'unspecified',
        )}) — not a failure`,
      )
      exitBeforeInit(false)
      exitResultForCleanup = 'interrupted'
      return { result: 'interrupted' }
    }
    // densable AKn — epoch fence tripped; re="abandoned", Ge=!0 (no Y2h)
    if (isEpochMismatchRunnerError(err)) {
      onDebug(
        `[runner:session] epoch fence tripped — another runner has taken ${sessionId} (we got epoch ${workerEpochLive} but server rejected). Aborting before spawn.`,
      )
      exitBeforeInit(false)
      epochStaleForCleanup = true
      exitResultForCleanup = 'abandoned'
      return { result: 'abandoned' }
    }
    const classified = classifyThrownFailure(err, 'setup threw')
    exitBeforeInit(true)
    onDebug(
      `[runner:session] Session ${sessionId} threw: ${classified.failureReason}`,
    )
    if (workerEpochLive !== undefined && sessionTokenLive && apiBaseUrlLive) {
      const y = await postSessionFailureResult({
        apiClient: api,
        apiBaseUrl: apiBaseUrlLive,
        sessionId,
        sessionToken: sessionTokenLive,
        workerEpoch: workerEpochLive,
        exitCode: null,
        stderrTail: classified.failureReason ?? errMsg(err),
        insteadOfRetryHint: insteadOfRetryHintFromError(err),
        onDebug,
        onStatus,
        signal,
      })
      // densable: Y2h === "epoch_stale" → Ge=!0
      if (y === 'epoch_stale') epochStaleForCleanup = true
    }
    exitResultForCleanup = 'failed'
    return {
      result: 'failed',
      ...classified,
    }
  } finally {
    // densable finally order (rBh): push/post (via runPostHook when Je)
    // → Fjv (not Je-gated) → unlink ne/de → Le → qe → Be → Ue
    // → delete env token → B2h fence
    // densable: if(G!==void 0&&!Q)_?.({kind:"exit-before-init",failed:W})
    if (!initEnded) {
      exitBeforeInit(exitResultForCleanup === 'failed')
    }
    sessionEnding = true
    prepHeartbeat?.cancel()
    inferenceRefresh?.cancel()
    sessionTokenRefresh?.cancelAll()
    childStdinWrite = undefined
    // #1826 (2.1.319): Removed end-of-session debug log upload (`forwardDebugLogDiagnostics`).
    // A failed session's debug log stays on the runner host unless `--remove-session-state` is set.
    await cleanupSessionSideFiles({
      sessionId,
      exitResult: exitResultForCleanup,
      debugFile,
      mcpConfigPath: mcpConfigPathLive,
      launcherCleanupPaths: [
        ...(launcherSettingsPathLive ? [launcherSettingsPathLive] : []),
        ...launcherCleanupPaths,
      ],
      removeSessionState: opts.removeSessionState,
      onStatus,
    })
    if (worktreesLive.length > 0) {
      // Official 2.1.345 (#264): preserve session worktrees when the server or
      // a proxy refused the session (409 epoch_conflict or setup refusal before
      // takeover) instead of deleting them.
      if (
        shouldPreserveWorktreeOnSessionEnd({
          epochStale: epochStaleForCleanup,
          serverOrProxyRefused: exitResultForCleanup === 'abandoned',
        })
      ) {
        onStatus(
          `[runner:session] ${sessionId}: preserving ${worktreesLive.length} worktree(s) (session refused/abandoned before takeover)`,
        )
      } else {
        await cleanupSessionWorktrees({
          worktrees: worktreesLive,
          onDebug,
        }).catch(err => {
          onDebug(`[runner:session] worktree cleanup failed: ${errMsg(err)}`)
        })
      }
    }
    for (const track of outcomeTracksLive) {
      await cleanupOutcomeBranch(
        track.canonicalPath,
        track.branch,
        track.needsDetach,
        onDebug,
        Boolean(opts.anthropicGitProxyBaseUrl),
      )
    }
    // densable Be — unset Tjv local proxy credential.helper entries
    if (opts.anthropicGitProxyBaseUrl && proxyCredTracksLive.length > 0) {
      for (const track of proxyCredTracksLive) {
        await unsetGitProxyRepoLocalCredHelper(
          track.path,
          opts.anthropicGitProxyBaseUrl,
          onDebug,
        )
      }
    }
    // densable Ue — rm -rf checkout-hook paths
    for (const hookPath of hookCheckoutPathsLive) {
      await rm(hookPath, { recursive: true, force: true }).catch(err => {
        onDebug(`[runner:hook] cleanup ${hookPath} failed: ${errMsg(err)}`)
      })
    }
    if (opts.anthropicGitProxyBaseUrl) {
      delete process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN
    }
    // densable B2h — He first, await we, sweep fence + .tmp siblings;
    // if De, pe.then(() => B2h again without ye)
    if (fencePathLive) {
      fenceBg.markFinalized()
      await fenceWriteChain.catch(() => {})
      await cleanupSessionIngressToken(
        fencePathLive,
        onStatus,
        fenceBg.onBackground,
      )
      if (fenceBg.hadBackgroundTimeout()) {
        const path = fencePathLive
        fenceBg
          .backgroundAll()
          .then(() => cleanupSessionIngressToken(path, onStatus, undefined))
          .catch(() => {})
      }
    }
    // #1826: Remove per-session state directories and gitconfig last, after
    // worktrees, proxy credential helpers, and ingress token fence cleanup finish.
    if (opts.removeSessionState === true) {
      for (const statePath of [
        configDir,
        stageFileRoot,
        sessionDir,
        gitconfigPath,
        ...(ghStandinRootDirLive ? [ghStandinRootDirLive] : []),
      ]) {
        await rm(statePath, { recursive: true, force: true }).catch(err => {
          onDebug(
            `[runner:session] removeSessionState cleanup ${statePath} failed: ${errMsg(err)}`,
          )
        })
      }
    }
  }
}

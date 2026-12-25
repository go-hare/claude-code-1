/**
 * densable 2.1.224 self-hosted-runner root (`selfHostedRunnerMain` / PBh).
 *
 * Recovered 1:1 from SEA:
 *   - parseArgs (wBh) + helpers (ozv/izv/szv/bBh/yBh)
 *   - resolveEnvironmentSecret (ABh)
 *   - resolveExec (RBh)
 *   - sessionBoundCapacityWarning (CBh)
 *   - derivePollInterval (IBh)
 *   - constants (hBh/gBh/SBh/TBh/…)
 *   - main bootstrap through RegisterRunner + poll (xBh)
 *   - health HTTP (hFh) + metrics state
 *   - SSE work-hints (uBh/ZJl) when CCR_SHR_SSE_HINTS
 *   - session spawn + checkout/post-session hooks via handleSession
 *   - retire/idle/deassign/drain accounting + releaseSession
 *   - git configure / anthropic git proxy (startup)
 *
 * Built-in aWd/Fjy + bjv + outcome + D trust + rBh residual
 * (B2h/Bjv/Fjv/Ijv/W2h/xjv/z2h/CKn) wired via handleSession.
 */
import { enableClosesAfterServerError } from '../utils/proxy.js'
import {
  constants as fsConstants,
  createWriteStream,
  fchmod,
  type WriteStream,
} from 'node:fs'
import {
  access,
  lstat,
  mkdir,
  readFile,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { getErrnoCode } from 'src/utils/errors.js'
import { isPluginFsNetworkOrDevicePath } from 'src/utils/path.js'
import { homedir, hostname, tmpdir } from 'node:os'
import {
  dirname,
  isAbsolute,
  join,
  parse as parsePath,
  resolve as pathResolve,
  sep as pathSep,
} from 'node:path'
import { isEnvDefinedFalsy, isEnvTruthy } from 'src/utils/envUtils.js'
import {
  parseRepositoryFolderSpec,
  sanitizePermanentRefWording,
  validateRepositoryFolderSpecs,
  type RepositoryFolderMapping,
} from './gitPrepare.js'
import {
  type UseAnthropicGhSetting,
  formatBuiltInGhStartupLines,
  isFalsyFlagValue,
  isThirdPartyProviderEnv,
  isTruthyFlagValue,
  parseUseAnthropicGhEnv,
} from './ghStandin.js'
import {
  DEFAULT_CHECKOUT_HOOK_TIMEOUT_MS,
  parseDenseInt,
  redactLogText,
  withTimeoutMs,
} from './runnerUtils.js'
import {
  captureGovernedGitConfigSeed,
  checkGitForStartup,
  codeSignArtifacts,
  coauthorHookStubs,
  configureAnthropicGitProxy,
  configureGitSigning,
  formatGitSslNoVerifyWarning,
  GIT_PROXY_CRED_HELPER_CONTENT,
  GitConfigureCheckError,
  GitVersionFailedError,
  GitVersionTimeoutError,
  gitProxyCredHelperPath,
  wipeHomeGitConfigForProxy,
  type GitArtifactFile,
} from './gitConfigure.js'
import {
  classifyPollError,
  clearChildMetricsForSession,
  clearSessionReleaseRefused,
  createRunnerHealthState,
  markSessionReleaseRefused,
  observeInitDuration,
  observeInitStepDuration,
  observeSessionQueueWait,
  readLinuxMemorySnapshot,
  recordPollFailure,
  recordPollSuccess,
  recordPreToolUseUncheckedCall,
  recordReleaseCall,
  recordTurnApiError,
  setEnvironmentSecretExpiration,
  startHealthServer,
  updateLinuxMemoryMetrics,
  UNKNOWN_CLIENT_PLATFORM,
  type RunnerHealthState,
} from './healthMetrics.js'
import { killSessionProcessTree } from './killSessionProcessTree.js'
import { getPostSessionHookInFlightCount } from './postSessionInFlight.js'
import {
  buildRunnerHostPosture,
  formatIgnoredHostDefaultModeWarning,
  snapshotHostConfig,
  validateManagedConfigForRunner,
  type HostConfigSnapshot,
  type RunnerHostPosture,
} from './hostConfig.js'
import {
  parseNestedModelAllowList,
  validateNestedModelAccessConfig,
} from './nestedModelAccess.js'
import { readWarmupCompleteOs } from './prefetchWarmup.js'
import {
  createSelfHostedRunnerApi,
  formatRegisterRunnerRefusal,
  isRetryableRunnerError,
  isTerminalWorkOrderRefusal,
  resolveRunnerVersion,
  type SelfHostedRunnerApi,
} from './runnerApi.js'
import type {
  HandleSessionResult,
  handleSession as HandleSessionFn,
} from './sessionHandler.js'
import type { BgTaskSnapshot, SessionActivityKind } from './sessionActivity.js'
import {
  extractSessionActorEmail,
  type ManagedRunnerAuthSettings,
} from './sessionChild.js'
import { HooksDirProbeError, validateHooksDirStartup } from './sessionHooks.js'
import {
  createRunnerTokenRefreshScheduler,
  decodeRunnerTokenExpirySeconds,
  formatDelayMs,
  type TokenRefreshScheduler,
} from './tokenRefresh.js'
import {
  isSseHintsEnabled,
  openWorkHintsStream,
  PollWakeQueue,
  SSE_WAKE_JITTER_MS,
  type OpenWorkHintsStreamOpts,
  type WorkHintsStreamHandle,
  type PollWakeSource,
} from './workHintsSse.js'
import { logEvent } from 'src/services/analytics/index.js'
import {
  enableEgressProxyAuth,
  type EgressProxyHandle,
} from './egressProxyAuth.js'

// ── densable constants (OBh init) ──────────────────────────────────────────

/** densable `hBh` */
export const DEFAULT_API_URL = 'https://api.anthropic.com'
/** densable `gBh` */
export const DEFAULT_CAPACITY = 1
/** densable `SBh` */
export const DEFAULT_BASE_DIR = '/workspace'
/** densable `TBh` */
export const DEFAULT_HEALTH_PORT = 8080
/** densable `tXl` */
export const TRUST_WORKSPACE_DEFAULT = true
/** densable `VUi` / `vMo` — poll failure retry (non-timeout/transport) */
export const POLL_ERROR_RETRY_MS = 20_000
/** densable `i5y` — timeout/transport exponential base */
export const POLL_TIMEOUT_BACKOFF_BASE_MS = 2_000
/** densable `SoC` — timeout/transport backoff cap (= vMo) */
export const POLL_TIMEOUT_BACKOFF_CAP_MS = POLL_ERROR_RETRY_MS
/** densable `voC` = Zdu+2000 — lease remaining pad */
export const POLL_LEASE_SAFETY_PAD_MS = 12_000
/** densable `ToC` — 5xx clamp floor vs remaining lease */
export const POLL_5XX_LEASE_FLOOR_MS = 5_000
/** densable `_Bh` — default startup timeout (15 min) */
export const DEFAULT_STARTUP_TIMEOUT_MS = 900_000
/** densable `pBh` — min poll interval when lease near */
export const MIN_POLL_INTERVAL_MS = 5_000
/** densable `Xjv` — max poll interval derived from lease */
export const MAX_POLL_INTERVAL_MS = 30_000
/** densable `tzv` — environment secret file read timeout */
export const SECRET_READ_TIMEOUT_MS = 10_000
/** densable `kIe` — max minutes flags (7 days) */
export const MAX_MINUTES_FLAG = 10_080
/** densable `eXl` — max drain-grace seconds (7 days) */
export const MAX_DRAIN_GRACE_SEC = 604_800
/** densable `vBh` / `EBh` — retire-at Unix seconds range */
export const RETIRE_AT_MIN_SEC = 1_000_000_000
export const RETIRE_AT_MAX_SEC = 100_000_000_000
/** densable `xKn` — default session-stop grace 5s */
export const DEFAULT_SESSION_STOP_GRACE_MS = 5_000
/** densable `yGr` — default post-session hook timeout 60s */
export const DEFAULT_POST_SESSION_HOOK_TIMEOUT_MS = 60_000

/** densable `Vl` — checkout hook timeout (default 30 min, 0 disables) */
export function resolveCheckoutHookTimeoutMs(): number {
  const raw = process.env.SELF_HOSTED_RUNNER_CHECKOUT_HOOK_TIMEOUT_MS
  if (raw === undefined || raw === '') return DEFAULT_CHECKOUT_HOOK_TIMEOUT_MS
  const n = readEnvMs('SELF_HOSTED_RUNNER_CHECKOUT_HOOK_TIMEOUT_MS')
  return n > 0 || (raw.trim() !== '' && Number(raw) === 0)
    ? n
    : DEFAULT_CHECKOUT_HOOK_TIMEOUT_MS
}
/** densable `GUi` — fixed addend in shutdown budget calc */
export const SHUTDOWN_BUDGET_PAD_MS = 15_000
/** densable `_Gr` — push-outcome-on-release extra budget */
export const PUSH_OUTCOME_BUDGET_MS = 30_000
/** densable `Ttu` — in-flight release settle addendum / shutdown wait (20s) */
export const RELEASE_IN_FLIGHT_SHUTDOWN_PAD_MS = 20_000
/** densable `Jjv` client label default for token refresh */
export const RUNNER_TOKEN_LABEL = 'runner'
/** densable `rzv` — retire release retry when declined */
export const RETIRE_RELEASE_RETRY_MS = 15_000
/** densable `nzv` — retire deferred grace for live bg tasks */
export const RETIRE_DEFERRED_GRACE_MS = 60_000
/** densable `Qjv` — shutdown lease heartbeat interval */
export const SHUTDOWN_LEASE_HEARTBEAT_MS = 20_000
/** densable `Zjv` / `ezv` — 404 confirm backoff base / max */
export const POLL_404_BACKOFF_BASE_MS = 1_000
export const POLL_404_BACKOFF_MAX_MS = 5_000
/** densable `lBh` wire wake_source values */
export const POLL_WAKE_SOURCE_WIRE: Record<PollWakeSource, string> = {
  POLL: 'POLL_WAKE_SOURCE_POLL',
  SSE: 'POLL_WAKE_SOURCE_SSE',
  LOCAL: 'POLL_WAKE_SOURCE_LOCAL',
}
/** densable health log every N successful polls */
export const HEALTH_LOG_EVERY_POLLS = 10
/** densable deferred-hold reminders (ms) */
export const DEFERRED_HOLD_REMINDERS_MS = [
  1_800_000, 7_200_000, 28_800_000,
] as const

export type ConfineRepoSettings = 'enforce' | 'warn' | 'off'

/** densable `baseDirSource` — tracks how baseDir was chosen for win32 gate. */
export type BaseDirSource = 'default' | 'env' | 'flag'

export type RootRunnerArgs = {
  apiUrl: string
  capacity: number
  baseDir: string
  /**
   * densable 2.1.229 `baseDirSource` — used by `n_g` to reject bare default
   * `/workspace` on Windows (env/flag override still allowed).
   */
  baseDirSource: BaseDirSource
  execPath: string | undefined
  logLevel: string
  logFile: string | undefined
  healthPort: number
  debugTokenDir: string | undefined
  lockToAccountId: string | undefined
  clientLabel?: string
  poolSecretFile: string | undefined
  gitSshRewriteHosts: string[]
  gitHostRewrites: Array<[string, string]>
  /** Official 2.1.328 (#548): `--repository-folder` per-repo directory overrides (requires `--capacity 1`). */
  repositoryFolders?: RepositoryFolderMapping[]
  useAnthropicGitProxy: boolean
  /** Official 2.1.326 #339: `--use-anthropic-gh` / `SELF_HOSTED_RUNNER_USE_ANTHROPIC_GH` (default `'default'`, i.e. on). */
  useAnthropicGh: UseAnthropicGhSetting
  configureGit: boolean
  pushOutcomeOnRelease: boolean
  trustWorkspace: boolean
  /** #1826: `--remove-session-state` / `SELF_HOSTED_RUNNER_REMOVE_SESSION_STATE` (default false). */
  removeSessionState: boolean
  /** Official 2.1.353: `--hide-token-from-sandbox` (non-Windows) gives Bash sandbox a stand-in session token. */
  hideTokenFromSandbox: boolean
  confineRepoSettings: ConfineRepoSettings
  /**
   * densable 2.1.238 — `--proxy-authorization-command` value (pre-resolve).
   * Merged with env in `resolveProxyAuthorizationConfig` (N4y/rrC).
   */
  proxyAuthorizationCommand: string | undefined
  /**
   * densable 2.1.238 — `--proxy-authorization-file` value (pre-resolve).
   */
  proxyAuthorizationFile: string | undefined
  /** Official 2.1.348 (#508): `--nested-model-access` & `--nested-model-allow`. */
  nestedModelAccess?: boolean
  nestedModelAllow?: string[]
  /** env keys set via CLI flags (not ambient env) */
  envSetByFlag: Set<string>
}

/** densable `spu` / `S7_` — HTTPS_PROXY|HTTP_PROXY only (ALL_PROXY excluded). */
const RUNNER_UPSTREAM_PROXY_ENV_KEYS = [
  'https_proxy',
  'HTTPS_PROXY',
  'http_proxy',
  'HTTP_PROXY',
] as const

export type ProxyAuthorizationSource =
  | { kind: 'command'; command: string }
  | { kind: 'file'; path: string }

/** densable `N4y` return — source + upstream proxy URL string. */
export type ProxyAuthorizationConfig = {
  source: ProxyAuthorizationSource
  upstreamProxyUrl: string
}

// ── small densable helpers ─────────────────────────────────────────────────

export { parseDenseInt, redactLogText, withTimeoutMs }

/** densable `MV` — positive ms from env; invalid/empty → 0 */
export function readEnvMs(name: string): number {
  const t = process.env[name]
  if (t === undefined || t === '') return 0
  const r = Number(t)
  if (!Number.isFinite(r) || r <= 0) return 0
  return Math.min(r, 2_147_483_647)
}

/** densable `yBh` — drain wait ms (prefer non-deprecated env) */
export function readDrainWaitMs(): number {
  const e = process.env.SELF_HOSTED_RUNNER_DRAIN_WAIT_MS
  if (e !== undefined && e !== '') {
    return readEnvMs('SELF_HOSTED_RUNNER_DRAIN_WAIT_MS')
  }
  return readEnvMs('SELF_HOSTED_RUNNER_DRAIN_WAIT_BG_TASKS_MS')
}

/** densable `MV`-style read for defer ceiling (0 disables; invalid → 0). */
export function readDeferShutdownMaxMs(): number {
  return readEnvMs('SELF_HOSTED_RUNNER_DEFER_SHUTDOWN_MAX_MS')
}

/** densable `Ka`, `_c`, `Sc`, `rm` — --hold-idle-file & --max-hold-min constants */
export const HOLD_IDLE_FILE_FRESH_MS = 180_000
export const HOLD_IDLE_RECHECK_MS = 30_000
export const DEFAULT_MAX_HOLD_MS = 86_400_000
export const HOLD_IDLE_LOOK_TIMEOUT_MS = 2_000

/** densable `Ec` — read SELF_HOSTED_RUNNER_HOLD_IDLE_FILE (resolved path or undefined). */
export function readHoldIdleFile(): string | undefined {
  const raw = process.env.SELF_HOSTED_RUNNER_HOLD_IDLE_FILE
  return raw === undefined || raw.trim() === '' ? undefined : pathResolve(raw)
}

/** densable `wc` — read SELF_HOSTED_RUNNER_MAX_HOLD_MS (defaults to 24h when unset/empty). */
export function readMaxHoldMs(): number {
  const raw = process.env.SELF_HOSTED_RUNNER_MAX_HOLD_MS
  return raw === undefined || raw.trim() === ''
    ? DEFAULT_MAX_HOLD_MS
    : readEnvMs('SELF_HOSTED_RUNNER_MAX_HOLD_MS')
}

async function checkAncestryNotNetworkOrUnvettable(
  filePath: string,
): Promise<'local' | 'network' | 'unvettable'> {
  if (!isAbsolute(filePath)) return 'unvettable'
  const { root } = parsePath(filePath)
  if (isPluginFsNetworkOrDevicePath(filePath, root)) return 'network'
  const rest = filePath.slice(root.length)
  let current = root
  for (const seg of rest.split(pathSep)) {
    if (seg === '' || seg === '.') continue
    current = current.endsWith(pathSep)
      ? `${current}${seg}`
      : `${current}${pathSep}${seg}`
    if (isPluginFsNetworkOrDevicePath(current, root)) return 'network'
    try {
      await lstat(current)
    } catch (err) {
      const code = getErrnoCode(err)
      if (code === 'ENOENT' || code === 'ENOTDIR') return 'local'
      return 'unvettable'
    }
  }
  return 'local'
}

/**
 * densable `sm` — check that `--hold-idle-file` is a local regular file whose
 * mtime is within `HOLD_IDLE_FILE_FRESH_MS` (180s) of `nowMs`.
 */
export async function checkHoldIdleFileFresh(
  filePath: string,
  nowMs: number,
): Promise<boolean> {
  const ancestry = await checkAncestryNotNetworkOrUnvettable(filePath)
  if (ancestry === 'unvettable') {
    throw new Error(
      'the path could not be checked for links to a network location: a folder or link on the way could not be read',
    )
  }
  if (ancestry === 'network') {
    throw new Error(
      'the path, or a link on the way to it, leads to a network location; point --hold-idle-file at a local file',
    )
  }
  const st = await lstat(filePath).catch(err => {
    const code = getErrnoCode(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined
    throw err
  })
  return (
    st !== undefined &&
    st.isFile() &&
    Math.abs(nowMs - st.mtimeMs) < HOLD_IDLE_FILE_FRESH_MS
  )
}

const RELEASE_SESSION_RETRY_WAITS_MS = [500, 1000, 2000]
const RELEASE_SESSION_TRANSIENT_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'ERR_SOCKET_CLOSED',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
])

function isTransientNoResponseDisconnect(err: unknown): string | undefined {
  if (err === null || typeof err !== 'object') return undefined
  const rec = err as {
    response?: unknown
    code?: unknown
    isAxiosError?: unknown
  }
  if (rec.response !== undefined) return undefined
  const code = typeof rec.code === 'string' ? rec.code : undefined
  if (code === undefined || !RELEASE_SESSION_TRANSIENT_CODES.has(code)) {
    return undefined
  }
  return code
}

/**
 * densable `Pgi` — retry `releaseSession` when the connection drops before an
 * HTTP response arrives (`ECONNRESET`/`ECONNREFUSED`/etc. with no `response`).
 */
export async function retryReleaseSessionOnTransientDisconnect<T>(opts: {
  release: () => Promise<T>
  sessionId: string
  onStatus: (line: string) => void
  stop: AbortSignal
  waitsMs?: readonly number[]
}): Promise<T> {
  const waitsMs = opts.waitsMs ?? RELEASE_SESSION_RETRY_WAITS_MS
  for (const [idx, waitMs] of waitsMs.entries()) {
    try {
      return await opts.release()
    } catch (err) {
      const code = isTransientNoResponseDisconnect(err)
      if (code === undefined || opts.stop.aborted) throw err
      opts.onStatus(
        `[runner:session] ${opts.sessionId} ReleaseSession got no answer (${code}) on try ${idx + 1} of ${waitsMs.length + 1}; trying again in ${waitMs} ms`,
      )
      await sleepMs(waitMs, opts.stop)
      if (opts.stop.aborted) throw err
    }
  }
  return opts.release()
}

/**
 * densable `G(ue)` — append `(sig; uptime …; N active session(s), M of them idle)`
 * to first-signal / drain log lines. `health` may be undefined during startup.
 */
export function formatShutdownSignalContext(
  sig: string,
  health?: Pick<RunnerHealthState, 'sessionIdle'>,
  uptimeMs: number = process.uptime() * 1000,
): string {
  const idle = health?.sessionIdle
  const pe =
    idle === undefined
      ? 'session counts not yet initialized (startup in progress)'
      : `${idle.size} active session(s), ${[...idle.values()].filter(v => v !== null).length} of them idle`
  return `(${sig}; uptime ${formatDelayMs(uptimeMs)}; ${pe})`
}

/**
 * densable `ypt`/`c9` subset for runner proxy-auth: first set among
 * https_proxy/HTTPS_PROXY/http_proxy/HTTP_PROXY (ALL_PROXY ignored).
 */
export function readUpstreamHttpProxyUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  for (const key of RUNNER_UPSTREAM_PROXY_ENV_KEYS) {
    const v = env[key]
    if (v !== undefined && v !== '') return v
  }
  return undefined
}

function parseProxyUrlOrUndefined(raw: string): URL | undefined {
  try {
    const u = new URL(raw)
    return u.host ? u : undefined
  } catch {
    return undefined
  }
}

/**
 * densable `rrC` — merge flag args with env; mutex / empty checks.
 * Returns undefined when neither command nor file is set.
 */
export function resolveProxyAuthorizationSource(
  args: {
    command?: string | undefined
    file?: string | undefined
  },
  env: NodeJS.ProcessEnv = process.env,
): ProxyAuthorizationSource | undefined {
  if (
    (args.command !== undefined && args.command.trim() === '') ||
    (args.file !== undefined && args.file.trim() === '')
  ) {
    throw new Error(
      '--proxy-authorization-command / --proxy-authorization-file must not be empty',
    )
  }
  const command = (
    args.command ?? env.SELF_HOSTED_RUNNER_PROXY_AUTHORIZATION_COMMAND
  )?.trim()
  const fileRaw = (
    args.file ?? env.SELF_HOSTED_RUNNER_PROXY_AUTHORIZATION_FILE
  )?.trim()
  const file = fileRaw ? pathResolve(fileRaw) : fileRaw
  const hasCommand = command !== undefined && command !== ''
  const hasFile = file !== undefined && file !== ''
  if (hasCommand && hasFile) {
    throw new Error(
      'set only one of --proxy-authorization-command (SELF_HOSTED_RUNNER_PROXY_AUTHORIZATION_COMMAND) and --proxy-authorization-file (SELF_HOSTED_RUNNER_PROXY_AUTHORIZATION_FILE)',
    )
  }
  if (hasCommand) return { kind: 'command', command: command! }
  if (hasFile) return { kind: 'file', path: file! }
  return undefined
}

/**
 * densable `N4y` — resolve source + require HTTPS_PROXY|HTTP_PROXY with http(s) scheme.
 * Returns undefined when proxy-authorization is unset (no-op).
 */
export function resolveProxyAuthorizationConfig(
  args: {
    command?: string | undefined
    file?: string | undefined
  },
  env: NodeJS.ProcessEnv = process.env,
): ProxyAuthorizationConfig | undefined {
  const source = resolveProxyAuthorizationSource(args, env)
  if (!source) return undefined
  const upstreamProxyUrl = readUpstreamHttpProxyUrl(env)
  const parsed = upstreamProxyUrl
    ? parseProxyUrlOrUndefined(upstreamProxyUrl)
    : undefined
  if (!upstreamProxyUrl || !parsed) {
    throw new Error(
      '--proxy-authorization-command / --proxy-authorization-file require HTTPS_PROXY (or HTTP_PROXY) to be set to the upstream proxy URL that the Proxy-Authorization value is for (ALL_PROXY alone is not consulted)',
    )
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      '--proxy-authorization-command / --proxy-authorization-file support http:// and https:// upstream proxies only (check the scheme of HTTPS_PROXY / HTTP_PROXY)',
    )
  }
  return { source, upstreamProxyUrl }
}

/** densable `bBh` — retire-at env → ms epoch, or 0 */
export function readRetireAtEnvMs(): number {
  const e = process.env.SELF_HOSTED_RUNNER_RETIRE_AT
  if (e === undefined || e === '') return 0
  const t = Number(e)
  if (
    !Number.isSafeInteger(t) ||
    t < RETIRE_AT_MIN_SEC ||
    t > RETIRE_AT_MAX_SEC
  ) {
    return 0
  }
  return t * 1000
}

/** densable `ozv` */
export function parseHealthPortEnv(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined || raw === '') return fallback
  const r = parseDenseInt(raw)
  if (Number.isNaN(r) || r < 0 || r > 65535) {
    throw new Error(
      `SELF_HOSTED_RUNNER_HEALTH_PORT must be an integer in [0, 65535] (0 disables), got: ${JSON.stringify(raw)}`,
    )
  }
  return r
}

/** densable `izv` */
export function parseTrustWorkspaceEnv(raw: string | undefined): boolean {
  if (isEnvDefinedFalsy(raw)) return false
  if (isEnvTruthy(raw)) return true
  if (raw === undefined || raw.trim() === '') return TRUST_WORKSPACE_DEFAULT
  throw new Error(
    `SELF_HOSTED_RUNNER_TRUST_WORKSPACE must be one of 1/true/yes/on or 0/false/no/off (got: ${JSON.stringify(raw)})`,
  )
}

/** densable `szv` */
export function parseConfineRepoSettingsEnv(
  raw: string | undefined,
): ConfineRepoSettings {
  if (raw === undefined || raw.trim() === '') return 'warn'
  const t = raw.trim().toLowerCase()
  if (t === 'enforce' || t === 'warn' || t === 'off') return t
  throw new Error(
    `SELF_HOSTED_RUNNER_CONFINE_REPO_SETTINGS must be one of enforce/warn/off (got: ${JSON.stringify(raw)})`,
  )
}

/** densable `XJl` — advertised shutdown budget in whole seconds */
export function computeShutdownBudgetSec(
  sessionStopGraceMs: number,
  postSessionHookTimeoutMs: number,
  drainWaitMs = 0,
  pushOutcomeMs = 0,
): number {
  return Math.ceil(
    (sessionStopGraceMs +
      postSessionHookTimeoutMs +
      drainWaitMs +
      pushOutcomeMs +
      SHUTDOWN_BUDGET_PAD_MS) /
      1000,
  )
}

/**
 * densable `E5y` — clamp a delay against remaining lease minus voC.
 * If lease is missing/expired, return the requested delay unchanged.
 */
export function clampPollDelayToLease(
  delayMs: number,
  leaseExpiresAt: unknown,
  floorMs: number,
  nowMs: number = Date.now(),
): number {
  const remaining =
    leaseExpiresAt === undefined
      ? Number.NaN
      : Date.parse(String(leaseExpiresAt)) - nowMs
  if (!(remaining > 0)) return delayMs
  return Math.min(
    delayMs,
    Math.max(floorMs, remaining - POLL_LEASE_SAFETY_PAD_MS),
  )
}

/**
 * densable `w5y` — timeout/transport exponential backoff with half-interval
 * jitter, then E5y-clamped to the lease. `attempt` is the 1-based streak.
 */
export function timeoutTransportBackoffMs(
  attempt: number,
  leaseExpiresAt: unknown,
  nowMs: number = Date.now(),
  random: () => number = Math.random,
): number {
  const cap = Math.min(
    POLL_TIMEOUT_BACKOFF_CAP_MS,
    POLL_TIMEOUT_BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1),
  )
  const jittered = Math.floor(cap / 2 + random() * (cap / 2))
  return clampPollDelayToLease(
    jittered,
    leaseExpiresAt,
    POLL_TIMEOUT_BACKOFF_BASE_MS,
    nowMs,
  )
}

/** densable `IBh` — poll interval from lease_expires_at */
export function derivePollInterval(
  leaseExpiresAt: unknown,
  nowMs: number = Date.now(),
): number {
  if (!leaseExpiresAt) return POLL_ERROR_RETRY_MS
  const t =
    typeof leaseExpiresAt === 'string' || typeof leaseExpiresAt === 'number'
      ? Date.parse(String(leaseExpiresAt))
      : Number.NaN
  if (Number.isNaN(t)) return POLL_ERROR_RETRY_MS
  const r = t - nowMs
  if (r <= 0) return MIN_POLL_INTERVAL_MS
  const n = Math.floor(r / 3)
  return Math.max(MIN_POLL_INTERVAL_MS, Math.min(MAX_POLL_INTERVAL_MS, n))
}

/**
 * densable `L2h` — decode JWT payload; return `ccr:spawn_session_id` or null.
 * Prefix strip: `/^sk-ant-[a-z]+-/` (densable, not sk-ant-*- alphanumeric).
 */
export function extractSpawnSessionId(secret: string): string | null {
  const stripped = secret.replace(/^sk-ant-[a-z]+-/, '')
  const parts = stripped.split('.')
  if (parts.length < 2) return null
  try {
    const b64 = parts[1]!.replace(/-/g, '+').replace(/_/g, '/')
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
    const json = JSON.parse(Buffer.from(pad, 'base64').toString('utf8')) as {
      'ccr:spawn_session_id'?: unknown
    }
    const n = json['ccr:spawn_session_id']
    return typeof n === 'string' && n.length > 0 ? n : null
  } catch {
    return null
  }
}

/**
 * densable `CBh` — warn when capacity>1 with session-bound work-order JWT (L2h≠null).
 */
export function sessionBoundCapacityWarning(
  poolSecret: string,
  capacity: number,
): string | null {
  if (capacity <= 1) return null
  if (extractSpawnSessionId(poolSecret) === null) return null
  return (
    `[runner:warn] --capacity ${capacity} has no effect on a session-bound runner: this work order is bound to one session, so this runner will serve exactly one session and the extra ${capacity - 1} slot(s) will not be used. To run multiple concurrent sessions for the same account ` +
    'per runner, register a fixed-fleet runner with the environment secret — see ' +
    'docs/self-hosted-runners-guide.md § "Get started".'
  )
}

/** densable `EtE` — baseDir writability check timeout (ms). */
export const BASE_DIR_CHECK_TIMEOUT_MS = 10_000

/**
 * densable `izh` — ensure runner baseDir is creatable + writable.
 * Timeout → fatal exit(1) (NFS/CSI). Other errors throw (caller → exit 2).
 */
export async function ensureBaseDirWritable(
  baseDir: string,
  timeoutMs: number = BASE_DIR_CHECK_TIMEOUT_MS,
): Promise<void> {
  try {
    await withTimeoutMs(
      mkdir(baseDir, { recursive: true }).then(() =>
        access(baseDir, fsConstants.W_OK | fsConstants.X_OK),
      ),
      timeoutMs,
      `base directory check for ${baseDir}`,
    )
  } catch (err) {
    const msg = errMsg(err)
    if (msg.includes('timed out after')) {
      console.error(`[runner:fatal] ${msg} — check NFS/CSI mount health`)
      process.exit(1)
    }
    throw new Error(
      `cannot create or write to base directory ${baseDir} (${getErrnoCode(err) ?? msg}); pass --base-dir <writable path> or set SELF_HOSTED_RUNNER_BASE_DIR`,
    )
  }
}

function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message
  return String(err)
}

function isAuthFailure(err: unknown): boolean {
  return (
    err instanceof Error &&
    'isAuthFailure' in err &&
    (err as { isAuthFailure?: boolean }).isAuthFailure === true
  )
}

// ── parseArgs (wBh) ────────────────────────────────────────────────────────

/**
 * densable 2.1.229 `n_g` — Windows rejects bare built-in default baseDir.
 * Env (`SELF_HOSTED_RUNNER_BASE_DIR`) and `--base-dir` flag still allowed.
 */
export function assertWindowsBaseDirSource(
  baseDirSource: BaseDirSource,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32' && baseDirSource === 'default') {
    throw new Error(
      '--base-dir (or SELF_HOSTED_RUNNER_BASE_DIR) is required on Windows: the built-in default is a POSIX container path that does not apply there. Pass the directory that repositories should be checked out under.',
    )
  }
}

/**
 * densable `wBh` / `t_g` — parse root runner CLI args.
 * Mutates process.env for timeout/lifetime flags (1:1 densable).
 */
export function parseRootArgs(
  argv: string[],
  onWarn: (msg: string) => void = msg => console.warn(msg),
): RootRunnerArgs {
  const envBaseDir = process.env.SELF_HOSTED_RUNNER_BASE_DIR || undefined
  const t: RootRunnerArgs = {
    apiUrl: DEFAULT_API_URL,
    capacity: DEFAULT_CAPACITY,
    baseDir: pathResolve(envBaseDir ?? DEFAULT_BASE_DIR),
    baseDirSource: envBaseDir === undefined ? 'default' : 'env',
    execPath: process.env.SELF_HOSTED_RUNNER_EXEC_PATH,
    logLevel: 'info',
    logFile: process.env.SELF_HOSTED_RUNNER_LOG_FILE || undefined,
    healthPort: parseHealthPortEnv(
      process.env.SELF_HOSTED_RUNNER_HEALTH_PORT,
      DEFAULT_HEALTH_PORT,
    ),
    debugTokenDir: process.env.SELF_HOSTED_RUNNER_DEBUG_TOKEN_DIR,
    lockToAccountId: process.env.SELF_HOSTED_RUNNER_LOCK_TO_ACCOUNT,
    clientLabel:
      process.env.SELF_HOSTED_RUNNER_CLIENT_LABEL?.trim() || undefined,
    poolSecretFile: undefined,
    gitSshRewriteHosts: [],
    gitHostRewrites: [],
    repositoryFolders: [],
    useAnthropicGitProxy: isEnvTruthy(process.env.CLAUDE_RUNNER_USE_GIT_PROXY),
    useAnthropicGh: parseUseAnthropicGhEnv(
      process.env.SELF_HOSTED_RUNNER_USE_ANTHROPIC_GH,
    ),
    configureGit: isEnvTruthy(process.env.SELF_HOSTED_RUNNER_CONFIGURE_GIT),
    pushOutcomeOnRelease: isEnvTruthy(
      process.env.SELF_HOSTED_RUNNER_PUSH_OUTCOME_ON_RELEASE,
    ),
    trustWorkspace: parseTrustWorkspaceEnv(
      process.env.SELF_HOSTED_RUNNER_TRUST_WORKSPACE,
    ),
    removeSessionState: isEnvTruthy(
      process.env.SELF_HOSTED_RUNNER_REMOVE_SESSION_STATE,
    ),
    hideTokenFromSandbox: isEnvTruthy(
      process.env.SELF_HOSTED_RUNNER_HIDE_TOKEN_FROM_SANDBOX,
    ),
    confineRepoSettings: parseConfineRepoSettingsEnv(
      process.env.SELF_HOSTED_RUNNER_CONFINE_REPO_SETTINGS,
    ),
    proxyAuthorizationCommand: undefined,
    proxyAuthorizationFile: undefined,
    nestedModelAccess: isEnvTruthy(
      process.env.SELF_HOSTED_RUNNER_NESTED_MODEL_ACCESS,
    ),
    nestedModelAllow: parseNestedModelAllowList(
      process.env.SELF_HOSTED_RUNNER_NESTED_MODEL_ALLOW,
    ),
    envSetByFlag: new Set(),
  }

  if (process.env.SELF_HOSTED_RUNNER_HOOKS_DIR) {
    process.env.SELF_HOSTED_RUNNER_HOOKS_DIR = pathResolve(
      process.env.SELF_HOSTED_RUNNER_HOOKS_DIR,
    )
  }

  for (let n = 0; n < argv.length; n++) {
    const o = argv[n]
    const i = argv[n + 1]
    switch (o) {
      case '--api-url':
        if (i) {
          t.apiUrl = i
          n++
        }
        break
      case '--pool-secret-file':
      case '--environment-secret-file':
        if (o === '--pool-secret-file') {
          console.error(
            '[runner:warn] --pool-secret-file is deprecated; use --environment-secret-file',
          )
        }
        if (i) {
          t.poolSecretFile = i
          n++
        }
        break
      case '--capacity':
        if (i) {
          const s = parseDenseInt(i)
          if (Number.isNaN(s) || s < 1) {
            throw new Error(`--capacity must be a positive integer, got: ${i}`)
          }
          t.capacity = s
          n++
        }
        break
      case '--base-dir':
        if (i) {
          t.baseDir = pathResolve(i)
          t.baseDirSource = 'flag'
          n++
        }
        break
      case '--exec-path':
        if (i) {
          t.execPath = i
          n++
        }
        break
      case '--hooks-dir':
        if (i) {
          process.env.SELF_HOSTED_RUNNER_HOOKS_DIR = pathResolve(i)
          n++
        }
        break
      case '--git-ssh-rewrite':
        if (!i) throw new Error('--git-ssh-rewrite requires a hostname')
        t.gitSshRewriteHosts.push(i)
        n++
        break
      case '--git-host-rewrite': {
        if (!i) throw new Error('--git-host-rewrite requires <from>=<to>')
        const s = i.indexOf('=')
        if (s <= 0 || s === i.length - 1) {
          throw new Error(`--git-host-rewrite requires <from>=<to>, got: ${i}`)
        }
        const a = i.slice(0, s).toLowerCase()
        const l = i.slice(s + 1)
        if (
          a.includes('://') ||
          a.includes('/') ||
          l.includes('://') ||
          l.includes('/')
        ) {
          throw new Error(
            `--git-host-rewrite expects bare hostnames (e.g. ext.example.com=int.example.com), not URLs. Got: ${i}`,
          )
        }
        if (t.gitHostRewrites.some(([c]) => c === a)) {
          throw new Error(`duplicate --git-host-rewrite for '${a}'`)
        }
        t.gitHostRewrites.push([a, l])
        n++
        break
      }
      case '--repository-folder': {
        if (!i) {
          throw new Error(
            '--repository-folder requires <owner/repo>=<absolute-path>',
          )
        }
        t.repositoryFolders ??= []
        t.repositoryFolders.push(parseRepositoryFolderSpec(i))
        n++
        break
      }
      case '--use-anthropic-git-proxy':
        t.useAnthropicGitProxy = true
        break
      case '--use-anthropic-gh':
        if (isFalsyFlagValue(i)) {
          t.useAnthropicGh = false
          n++
        } else if (isTruthyFlagValue(i)) {
          t.useAnthropicGh = true
          n++
        } else {
          t.useAnthropicGh = true
        }
        break
      case '--configure-git':
        t.configureGit = true
        break
      case '--push-outcome-on-release':
        t.pushOutcomeOnRelease = true
        break
      case '--trust-workspace':
        if (i === 'false' || i === '0') {
          t.trustWorkspace = false
          n++
        } else if (i === 'true' || i === '1') {
          t.trustWorkspace = true
          n++
        } else {
          t.trustWorkspace = true
        }
        break
      case '--remove-session-state':
        if (i === 'false' || i === '0') {
          t.removeSessionState = false
          n++
        } else if (i === 'true' || i === '1') {
          t.removeSessionState = true
          n++
        } else {
          t.removeSessionState = true
        }
        break
      case '--hide-token-from-sandbox':
        if (i === 'false' || i === '0') {
          t.hideTokenFromSandbox = false
          n++
        } else if (i === 'true' || i === '1') {
          t.hideTokenFromSandbox = true
          n++
        } else {
          t.hideTokenFromSandbox = true
        }
        if (t.hideTokenFromSandbox && process.platform === 'win32') {
          throw new Error(
            '--hide-token-from-sandbox is not supported on Windows',
          )
        }
        break
      case '--nested-model-access':
        if (isFalsyFlagValue(i)) {
          t.nestedModelAccess = false
          n++
        } else if (isTruthyFlagValue(i)) {
          t.nestedModelAccess = true
          n++
        } else {
          t.nestedModelAccess = true
        }
        break
      case '--nested-model-allow':
        if (!i) {
          throw new Error(
            '--nested-model-allow requires a comma-separated list of model ids',
          )
        }
        t.nestedModelAllow = parseNestedModelAllowList(i)
        n++
        break
      case '--confine-repo-settings':
        if (i === 'enforce' || i === 'warn' || i === 'off') {
          t.confineRepoSettings = i
          n++
        } else {
          throw new Error(
            `--confine-repo-settings requires one of enforce/warn/off (got: ${JSON.stringify(i)})`,
          )
        }
        break
      case '--log-level':
        if (i) {
          t.logLevel = i
          n++
        }
        break
      case '--log-file':
        if (i) {
          t.logFile = i
          n++
        }
        break
      case '--health-port':
        if (i) {
          const s = parseDenseInt(i)
          if (Number.isNaN(s) || s < 0 || s > 65535) {
            throw new Error(
              `--health-port must be an integer in [0, 65535] (0 disables), got: ${i}`,
            )
          }
          t.healthPort = s
          n++
        }
        break
      case '--kill-session-after-min': {
        if (i) {
          const s = Number(i)
          if (!Number.isFinite(s) || s < 0 || s > MAX_MINUTES_FLAG) {
            throw new Error(
              `--kill-session-after-min must be a non-negative number of minutes (0 disables, max ${MAX_MINUTES_FLAG}), got: ${i}`,
            )
          }
          process.env.SELF_HOSTED_RUNNER_MAX_LIFETIME_MS = String(s * 60 * 1000)
          t.envSetByFlag.add('SELF_HOSTED_RUNNER_MAX_LIFETIME_MS')
          n++
        }
        break
      }
      case '--exit-if-unused-min': {
        if (i) {
          const s = Number(i)
          if (!Number.isFinite(s) || s < 0 || s > MAX_MINUTES_FLAG) {
            throw new Error(
              `--exit-if-unused-min must be a non-negative number of minutes (0 disables, max ${MAX_MINUTES_FLAG}), got: ${i}`,
            )
          }
          process.env.SELF_HOSTED_RUNNER_IDLE_SHUTDOWN_MS = String(
            s * 60 * 1000,
          )
          t.envSetByFlag.add('SELF_HOSTED_RUNNER_IDLE_SHUTDOWN_MS')
          n++
        }
        break
      }
      case '--session-stop-grace-sec': {
        const s = argv[++n]
        const a = Number(s)
        if (!s || !Number.isFinite(a) || a <= 0) {
          throw new Error(
            `--session-stop-grace-sec must be a positive number of seconds, got: ${s}`,
          )
        }
        process.env.SELF_HOSTED_RUNNER_SESSION_STOP_GRACE_MS = String(a * 1000)
        break
      }
      case '--sigkill-timeout-sec':
        throw new Error(
          '--sigkill-timeout-sec was renamed to --session-stop-grace-sec. It controls how long to wait for the Claude process to exit cleanly after a session ends, before force-killing it. The post-session hook runs after this.',
        )
      case '--post-session-hook-timeout-sec': {
        const s = argv[++n]
        const a = Number(s)
        if (!s || !Number.isFinite(a) || a <= 0) {
          throw new Error(
            `--post-session-hook-timeout-sec must be a positive number of seconds, got: ${s}`,
          )
        }
        process.env.SELF_HOSTED_RUNNER_POST_SESSION_HOOK_TIMEOUT_MS = String(
          a * 1000,
        )
        break
      }
      case '--checkout-hook-timeout-min': {
        const s = argv[++n]
        const a = Number(s)
        if (!s || !Number.isFinite(a) || a < 0 || a > MAX_MINUTES_FLAG) {
          throw new Error(
            `--checkout-hook-timeout-min must be a non-negative number of minutes (0 disables, max ${MAX_MINUTES_FLAG}), got: ${s}`,
          )
        }
        process.env.SELF_HOSTED_RUNNER_CHECKOUT_HOOK_TIMEOUT_MS = String(
          a * 60 * 1000,
        )
        t.envSetByFlag.add('SELF_HOSTED_RUNNER_CHECKOUT_HOOK_TIMEOUT_MS')
        break
      }
      case '--drain-wait-bg-tasks-sec':
      case '--drain-wait-sec': {
        if (o === '--drain-wait-bg-tasks-sec') {
          console.error(
            '[runner:warn] --drain-wait-bg-tasks-sec is deprecated; use --drain-wait-sec (it now also waits for an in-flight foreground turn, not only background tasks)',
          )
        }
        const s = argv[++n]
        const a = Number(s)
        if (!s || !Number.isFinite(a) || a < 0 || a > 86_400) {
          throw new Error(
            `${o} must be a non-negative number of seconds (max 86400), got: ${s}`,
          )
        }
        process.env.SELF_HOSTED_RUNNER_DRAIN_WAIT_MS = String(a * 1000)
        break
      }
      case '--drain-grace-sec': {
        if (i) {
          const s = Number(i)
          if (!Number.isFinite(s) || s < 0 || s > MAX_DRAIN_GRACE_SEC) {
            throw new Error(
              `--drain-grace-sec must be a non-negative number of seconds (0 = immediate, max ${MAX_DRAIN_GRACE_SEC}), got: ${i}`,
            )
          }
          process.env.SELF_HOSTED_RUNNER_DRAIN_GRACE_MS = String(s * 1000)
          n++
        }
        break
      }
      case '--release-idle-session-min': {
        if (i) {
          const s = Number(i)
          if (!Number.isFinite(s) || s < 0 || s > MAX_MINUTES_FLAG) {
            throw new Error(
              `--release-idle-session-min must be a non-negative number of minutes (0 disables, max ${MAX_MINUTES_FLAG}), got: ${i}`,
            )
          }
          if (i.trim() === '') {
            onWarn(
              "[runner:warn] --release-idle-session-min has a value of only spaces, which is read as 0: idle sessions are kept, whatever limit Anthropic's control plane sends. Give the flag a number of minutes to release them.",
            )
          }
          process.env.SELF_HOSTED_RUNNER_SESSION_IDLE_MS = String(s * 60 * 1000)
          t.envSetByFlag.add('SELF_HOSTED_RUNNER_SESSION_IDLE_MS')
          n++
        } else if (i === undefined) {
          onWarn(
            "[runner:warn] --release-idle-session-min is the last argument and has no value after it (an unset shell variable?), so it is ignored and sets no idle limit. A runner with no idle limit set follows the one that Anthropic's control plane sends for a session, if it sends one. Give the flag a number of minutes, or 0 to keep idle sessions.",
          )
        }
        break
      }
      case '--hold-idle-file': {
        const u = i
        if (u === undefined || u.trim() === '' || u.startsWith('--')) {
          throw new Error(
            `--hold-idle-file requires a file path (a file your host keeps fresh while the session has processes left running), got: ${u === undefined ? 'nothing' : JSON.stringify(u)}`,
          )
        }
        process.env.SELF_HOSTED_RUNNER_HOLD_IDLE_FILE = pathResolve(u)
        t.envSetByFlag.add('SELF_HOSTED_RUNNER_HOLD_IDLE_FILE')
        n++
        break
      }
      case '--max-hold-min': {
        const u = i
        const s = Number(u)
        if (
          u === undefined ||
          u.trim() === '' ||
          !Number.isFinite(s) ||
          s < 0 ||
          s > MAX_MINUTES_FLAG
        ) {
          throw new Error(
            `--max-hold-min must be a non-negative number of minutes (0 disables, max ${MAX_MINUTES_FLAG}), got: ${u}`,
          )
        }
        process.env.SELF_HOSTED_RUNNER_MAX_HOLD_MS = String(s * 60 * 1000)
        t.envSetByFlag.add('SELF_HOSTED_RUNNER_MAX_HOLD_MS')
        n++
        break
      }
      case '--startup-timeout-min': {
        if (i) {
          const s = Number(i)
          if (!Number.isFinite(s) || s < 0 || s > MAX_MINUTES_FLAG) {
            throw new Error(
              `--startup-timeout-min must be a non-negative number of minutes (0 disables, max ${MAX_MINUTES_FLAG}), got: ${i}`,
            )
          }
          process.env.SELF_HOSTED_RUNNER_STARTUP_TIMEOUT_MS = String(
            s * 60 * 1000,
          )
          t.envSetByFlag.add('SELF_HOSTED_RUNNER_STARTUP_TIMEOUT_MS')
          n++
        }
        break
      }
      case '--defer-shutdown-max-min': {
        // densable 2.1.238 — minutes → SELF_HOSTED_RUNNER_DEFER_SHUTDOWN_MAX_MS
        const s = argv[++n]
        const a = Number(s)
        if (
          s === undefined ||
          s.trim() === '' ||
          !Number.isFinite(a) ||
          a < 0 ||
          a > MAX_MINUTES_FLAG
        ) {
          throw new Error(
            `--defer-shutdown-max-min must be a non-negative number of minutes (0 disables, max ${MAX_MINUTES_FLAG}), got: ${s}`,
          )
        }
        process.env.SELF_HOSTED_RUNNER_DEFER_SHUTDOWN_MAX_MS = String(
          a * 60 * 1000,
        )
        t.envSetByFlag.add('SELF_HOSTED_RUNNER_DEFER_SHUTDOWN_MAX_MS')
        break
      }
      case '--retire-at': {
        const s = argv[++n]
        const a = Number(s)
        if (
          !s ||
          !Number.isSafeInteger(a) ||
          a < RETIRE_AT_MIN_SEC ||
          a > RETIRE_AT_MAX_SEC
        ) {
          throw new Error(
            `--retire-at must be an absolute Unix timestamp in whole SECONDS (e.g. the output of 'date +%s' plus the runner's intended lifetime — not milliseconds, not a duration), got: ${s}`,
          )
        }
        process.env.SELF_HOSTED_RUNNER_RETIRE_AT = String(a)
        break
      }
      case '--lock-to-account':
        if (i) {
          t.lockToAccountId = i
          n++
        }
        break
      case '--client-label':
        if (i && !i.startsWith('--')) {
          const u = i.trim()
          if (u) {
            t.clientLabel = u
            n++
          }
        }
        break
      case '--debug-token-dir':
        if (i) {
          t.debugTokenDir = i
          n++
        }
        break
      case '--proxy-authorization-command':
      case '--proxy-authorization-file': {
        // densable 2.1.238 — require a non-flag value; mutex/empty/proxy checked in N4y
        if (i === undefined || i.startsWith('--')) {
          throw new Error(
            '--proxy-authorization-command / --proxy-authorization-file requires a value',
          )
        }
        if (o === '--proxy-authorization-command') {
          t.proxyAuthorizationCommand = i
        } else {
          t.proxyAuthorizationFile = i
        }
        n++
        break
      }
      default:
        if (o?.startsWith('--')) throw new Error(`unknown flag ${o}`)
        if (o === '') {
          throw new Error(
            'empty argument — a flag value may be unset (failed env/K8s substitution?)',
          )
        }
        if (o !== undefined) {
          throw new Error(
            `unexpected argument '${o}' — this command takes no positional arguments`,
          )
        }
        break
    }
  }

  const rewriteHosts = new Set(t.gitSshRewriteHosts.map(n => n.toLowerCase()))
  for (const [n, o] of t.gitHostRewrites) {
    if (rewriteHosts.has(n)) {
      console.error(
        `[runner:warn] --git-ssh-rewrite '${n}' will not match: --git-host-rewrite rewrites it to '${o}' first. Did you mean --git-ssh-rewrite '${o}'?`,
      )
    }
  }
  return t
}

// ── resolve secret / exec ──────────────────────────────────────────────────

/** densable `ABh` */
export async function resolveEnvironmentSecret(
  args: Pick<RootRunnerArgs, 'poolSecretFile'>,
): Promise<string> {
  if (args.poolSecretFile) {
    let n: string
    try {
      n = await withTimeoutMs(
        readFile(args.poolSecretFile, { encoding: 'utf-8' }),
        SECRET_READ_TIMEOUT_MS,
        `environment-secret read from ${args.poolSecretFile}`,
      )
    } catch (o) {
      const i = errMsg(o)
      if (i.includes('timed out after')) {
        console.error(`[runner:fatal] ${i} — check CSI/secret mount health`)
        process.exit(1)
      }
      throw new Error(
        `Failed to read environment secret file ${args.poolSecretFile}: ${i}`,
      )
    }
    return n.trim()
  }
  const t = process.env.SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET
  if (t) return t.trim()
  const r = process.env.SELF_HOSTED_RUNNER_POOL_SECRET
  if (r) {
    console.error(
      '[runner:warn] SELF_HOSTED_RUNNER_POOL_SECRET is deprecated; use SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET',
    )
    return r.trim()
  }
  throw new Error(
    'No environment secret provided. Use --environment-secret-file or set SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET.',
  )
}

export type EnvironmentSecretRotator = {
  getCurrentSecret: () => string
  checkForRotation: (opts?: {
    forceRead?: boolean
  }) => Promise<{ rotated: boolean; secret: string }>
}

/**
 * Official 2.1.347: support environment secret rotation without restarting the
 * runner by re-reading `--environment-secret-file` whenever its mtime changes
 * or when an auth failure triggers a forced re-read.
 */
export function createEnvironmentSecretRotator(opts: {
  initialSecret: string
  secretFile: string | undefined
  onRotated?: (nextSecret: string) => void
  onStatus?: (msg: string) => void
}): EnvironmentSecretRotator {
  let currentSecret = opts.initialSecret
  let lastMtimeMs: number | undefined

  return {
    getCurrentSecret: () => currentSecret,
    async checkForRotation(checkOpts?: {
      forceRead?: boolean
    }): Promise<{ rotated: boolean; secret: string }> {
      if (!opts.secretFile) {
        return { rotated: false, secret: currentSecret }
      }
      try {
        const st = await stat(opts.secretFile)
        if (
          !checkOpts?.forceRead &&
          lastMtimeMs !== undefined &&
          st.mtimeMs === lastMtimeMs
        ) {
          return { rotated: false, secret: currentSecret }
        }
        const raw = await withTimeoutMs(
          readFile(opts.secretFile, { encoding: 'utf-8' }),
          SECRET_READ_TIMEOUT_MS,
          `environment-secret rotation read from ${opts.secretFile}`,
        )
        const nextSecret = raw.trim()
        lastMtimeMs = st.mtimeMs
        if (nextSecret && nextSecret !== currentSecret) {
          currentSecret = nextSecret
          opts.onRotated?.(nextSecret)
          opts.onStatus?.(
            `[runner] Reloaded rotated environment secret from ${opts.secretFile} without restart`,
          )
          return { rotated: true, secret: currentSecret }
        }
      } catch (err) {
        opts.onStatus?.(
          `[runner:warn] Failed to re-read rotated secret file ${opts.secretFile}: ${errMsg(err)}`,
        )
      }
      return { rotated: false, secret: currentSecret }
    },
  }
}

/** densable `RBh` */
export function resolveExec(execPath: string | undefined): {
  execPath: string
  execArgs: string[]
} {
  if (execPath) return { execPath, execArgs: [] }
  // densable `lb()` — bun: no script arg; node: pass argv[1]
  const isBun = typeof (process.versions as { bun?: string }).bun === 'string'
  return {
    execPath: process.execPath,
    execArgs: isBun ? [] : process.argv[1] ? [process.argv[1]] : [],
  }
}

/**
 * Official 2.1.345 (#362) — warn at startup when `--exec-path` names a file
 * that is missing, not a regular file, or not executable (`X_OK`).
 */
export async function validateExecPathStartup(
  execPath: string | undefined,
  onStatus: (msg: string) => void,
): Promise<boolean> {
  if (!execPath) return true
  try {
    const st = await stat(execPath)
    if (!st.isFile()) {
      onStatus(
        `[runner:warn] --exec-path "${execPath}" is not a regular file and cannot be executed. Fix --exec-path or drop it to use this runner's own binary.`,
      )
      return false
    }
    await access(execPath, fsConstants.X_OK)
    return true
  } catch (err) {
    const code = getErrnoCode(err)
    if (code === 'ENOENT') {
      onStatus(
        `[runner:warn] --exec-path "${execPath}" does not exist and cannot be executed. Fix --exec-path or drop it to use this runner's own binary.`,
      )
    } else if (code === 'EACCES' || code === 'EPERM') {
      onStatus(
        `[runner:warn] --exec-path "${execPath}" is not executable (chmod +x ${execPath}). Fix its permissions or drop --exec-path.`,
      )
    } else {
      onStatus(
        `[runner:warn] --exec-path "${execPath}" could not be verified as executable: ${errMsg(err)}`,
      )
    }
    return false
  }
}

/**
 * Official 2.1.345 (#263) — detect OS file descriptor exhaustion (`EMFILE`/`ENFILE`)
 * so the runner pauses accepting new work without terminating active sessions.
 */
export function isFdExhaustionError(err: unknown): boolean {
  const code = getErrnoCode(err)
  if (code === 'EMFILE' || code === 'ENFILE') return true
  if (err instanceof Error && /\b(?:EMFILE|ENFILE)\b/.test(err.message)) {
    return true
  }
  return false
}

/**
 * Official 2.1.345 (#364) — probe whether the temporary folder (`TMPDIR` / `os.tmpdir()`)
 * is writable before accepting sessions.
 */
export async function probeTmpdirWritable(
  dir: string = tmpdir(),
): Promise<{ writable: boolean; reason?: string }> {
  const probePath = join(
    dir,
    `.claude-runner-tmp-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  )
  try {
    await writeFile(probePath, '', { flag: 'wx', mode: 0o600 })
    await unlink(probePath).catch(() => {})
    return { writable: true }
  } catch (err) {
    return { writable: false, reason: errMsg(err) }
  }
}

/**
 * Official 2.1.345 (#263) — install a fatal internal-error (`uncaughtException`)
 * teardown handler that terminates all spawned session child process trees
 * before exiting so no orphaned sessions remain running.
 */
export function registerFatalTeardownHandler(
  getActiveChildPids: () => Iterable<number>,
  onStatus: (msg: string) => void,
  exitFn: (code: number) => void = code => process.exit(code),
): () => void {
  const onFatal = (err: Error): void => {
    onStatus(
      `[runner:fatal] internal error (${errMsg(err)}) — terminating active session process trees before exit`,
    )
    for (const pid of getActiveChildPids()) {
      try {
        void killSessionProcessTree(pid, onStatus)
      } catch {
        /* best-effort */
      }
    }
    exitFn(1)
  }
  process.on('uncaughtException', onFatal)
  return () => {
    process.removeListener('uncaughtException', onFatal)
  }
}

/**
 * Official 2.1.345 (#364, #372) — register a runner, keeping on-demand
 * work-order runners retrying indefinitely on transient failures and exiting
 * only on terminal work-order refusals (`work_order_not_redeemable` / org disabled).
 */
export async function registerRunnerWithWorkOrderRetry<T>(opts: {
  isWorkOrder: boolean
  register: () => Promise<T>
  onStatus: (msg: string) => void
  signal?: AbortSignal
  initialDelayMs?: number
  maxDelayMs?: number
  maxAttemptsNonWorkOrder?: number
}): Promise<T | undefined> {
  if (!opts.isWorkOrder) {
    return retryAsync(opts.register, {
      initialDelayMs: opts.initialDelayMs ?? 1000,
      maxDelayMs: opts.maxDelayMs ?? 16_000,
      maxAttempts: opts.maxAttemptsNonWorkOrder ?? 5,
      shouldRetry: isRetryableRunnerError,
      signal: opts.signal,
      onRetry: (attempt, err) => {
        opts.onStatus(
          `RegisterRunner attempt ${attempt} transient failure (${errMsg(err)}) — retrying`,
        )
      },
    })
  }
  let attempt = 0
  let delayMs = opts.initialDelayMs ?? 1000
  const maxDelay = opts.maxDelayMs ?? 16_000
  while (!opts.signal?.aborted) {
    attempt++
    try {
      return await opts.register()
    } catch (err) {
      if (isTerminalWorkOrderRefusal(err)) {
        throw err
      }
      if (!isRetryableRunnerError(err) && isAuthFailure(err)) {
        // Work-order runners keep retrying transient/proxy 407/5xx/429/network
        // errors; only stop on terminal work_order_not_redeemable or org disabled
        // unless this is a plain non-work-order auth rejection.
        const status =
          err && typeof err === 'object' && 'httpStatus' in err
            ? (err as { httpStatus?: number }).httpStatus
            : undefined
        if (status === 401 || status === 403) {
          throw err
        }
      }
      opts.onStatus(
        `RegisterRunner (work-order) attempt ${attempt} failed (${errMsg(err)}) — retrying in ${Math.round(delayMs / 1000)}s`,
      )
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, delayMs)
        const onAbort = (): void => {
          clearTimeout(timer)
          resolve()
        }
        opts.signal?.addEventListener('abort', onAbort, { once: true })
      })
      delayMs = Math.min(delayMs * 2, maxDelay)
    }
  }
  return undefined
}

// ── help ───────────────────────────────────────────────────────────────────

export function formatRootHelp(): string {
  const stopGrace = DEFAULT_SESSION_STOP_GRACE_MS / 1000
  const postHook = DEFAULT_POST_SESSION_HOOK_TIMEOUT_MS / 1000
  return `Usage: claude self-hosted-runner [options]

Connection:
  --api-url <url>             API base URL (default: ${DEFAULT_API_URL})
  --environment-secret-file <path>
                              Path to environment secret file (or set SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET)
                              (--pool-secret-file / SELF_HOSTED_RUNNER_POOL_SECRET are deprecated aliases.)
  --lock-to-account <id>      Lock runner to a single account at registration (webhook-driven on-demand
                              spawn). Only that account's sessions are assigned.
                              [env: SELF_HOSTED_RUNNER_LOCK_TO_ACCOUNT]
  --client-label <label>      Observability label sent at registration (default: hostname). Shown
                              beside the runner in the Anthropic console; never used for
                              authorization or routing. Set it when the hostname is not
                              meaningful, e.g. to a VM or container name.
                              [env: SELF_HOSTED_RUNNER_CLIENT_LABEL]
  --proxy-authorization-command <shell command>
                              For egress proxies that require a Proxy-Authorization header (for
                              example a short-lived bearer token) on every CONNECT. The command's
                              stdout is the full header value (e.g. "Bearer <token>"); it is run
                              afresh for each new connection to the proxy, so rotating tokens stay
                              current. Requires HTTPS_PROXY (or HTTP_PROXY) to name that upstream
                              proxy; ALL_PROXY alone is not consulted. Not supported with the
                              orchestrator subcommand yet.
                              [env: SELF_HOSTED_RUNNER_PROXY_AUTHORIZATION_COMMAND]
  --proxy-authorization-file <path>
                              Same, but the header value is read from a file (re-read for each new
                              connection, so a file rotated in place is picked up). Set only one of
                              the two. [env: SELF_HOSTED_RUNNER_PROXY_AUTHORIZATION_FILE]

Runtime:
  --capacity <n>              Max concurrent sessions (default: ${DEFAULT_CAPACITY})
  --base-dir <path>           Base directory for repo checkouts (default: ${DEFAULT_BASE_DIR})
                              [env: SELF_HOSTED_RUNNER_BASE_DIR]
  --exec-path <path>          Binary to spawn for child sessions. Default: this process's own binary.
                              [env: SELF_HOSTED_RUNNER_EXEC_PATH]
  --hooks-dir <path>          Directory of lifecycle hook scripts (checkout, command, post-session).
                              Absent hooks fall through to built-in behavior.
                              [env: SELF_HOSTED_RUNNER_HOOKS_DIR]
  --hide-token-from-sandbox [true|false]
                              Give commands in the Bash sandbox a stand-in for the session token
                              instead of exposing the raw token (not supported on Windows).
                              [env: SELF_HOSTED_RUNNER_HIDE_TOKEN_FROM_SANDBOX]
  --nested-model-access [bool]
                              Let a command that a session runs start a Claude Code of its own
                              ('claude -p') that can use the model (disallowed under server-managed
                              settings or Anthropic-managed git). Requires --nested-model-allow.
                              [env: SELF_HOSTED_RUNNER_NESTED_MODEL_ACCESS]
  --nested-model-allow <models>
                              Comma-separated model ids allowed for --nested-model-access.
                              [env: SELF_HOSTED_RUNNER_NESTED_MODEL_ALLOW]
  --session-stop-grace-sec <n>
                              How long to wait for the Claude process to exit cleanly after a
                              session ends, before force-killing it. The post-session hook runs
                              after this. Default: ${stopGrace}.
                              [env: SELF_HOSTED_RUNNER_SESSION_STOP_GRACE_MS, in ms]
  --post-session-hook-timeout-sec <n>
                              SIGTERM budget for the post-session lifecycle hook, on every session
                              end including runner shutdown. Default: ${postHook}.
                              [env: SELF_HOSTED_RUNNER_POST_SESSION_HOOK_TIMEOUT_MS, in ms]
  --checkout-hook-timeout-min <n>
                              Wall-clock budget for each run of the checkout lifecycle hook. A hook
                              still running at the budget is stopped (SIGTERM, then SIGKILL) and the
                              session fails setup with a "checkout hook timed out" error instead of
                              staying at "Preparing…". Default: ${DEFAULT_CHECKOUT_HOOK_TIMEOUT_MS / 60_000}. 0 disables. Max: ${MAX_MINUTES_FLAG}.
                              [env: SELF_HOSTED_RUNNER_CHECKOUT_HOOK_TIMEOUT_MS, in ms]
  --drain-wait-sec <n>        On SIGTERM/SIGINT, wait up to N seconds for each session's in-flight
                              turn and running background tasks before sending the session process
                              its SIGTERM. Default: 0. Max: 86400.
                              [env: SELF_HOSTED_RUNNER_DRAIN_WAIT_MS, in ms]
  --defer-shutdown-max-min <m>
                              On the FIRST SIGTERM/SIGINT, do not drain: stop taking new work (the runner
                              advertises zero capacity and keeps polling only as its lease heartbeat) and
                              otherwise keep running as it does today, then finish shutting down M minutes
                              later. Attached sessions are served normally until released/idle/ceiling;
                              a SECOND signal drains immediately. Fractional minutes are accepted.
                              Default: 0 (off — drain on the first signal). Max: ${MAX_MINUTES_FLAG}.
                              [env: SELF_HOSTED_RUNNER_DEFER_SHUTDOWN_MAX_MS, in ms]
  --git-ssh-rewrite <host>    Rewrite https://<host>/... source URLs to git@<host>:... (repeatable).
                              For SSH-only git hosts. Listing ssh.bitbucket.org also connects
                              https://bitbucket.org/... sources to git@ssh.bitbucket.org:...
  --git-host-rewrite <f>=<t>  Rewrite https://<f>/... to https://<t>/... (repeatable).
  --use-anthropic-git-proxy   Clone via Anthropic's git proxy.
                              [env: CLAUDE_RUNNER_USE_GIT_PROXY=1]
  --use-anthropic-gh [bool]   Offer Claude Code's built-in \`gh api\` to sessions on this runner where
                              no gh is installed (Linux and macOS). Requests go through Anthropic,
                              which adds the session's GitHub sign-in if any. Default: on.
                              false, 0, no or off turns it off.
                              [env: SELF_HOSTED_RUNNER_USE_ANTHROPIC_GH=1]
  --configure-git             Set global git identity + commit signing via Anthropic signing service.
                              [env: SELF_HOSTED_RUNNER_CONFIGURE_GIT=1]
  --push-outcome-on-release   Push outcome branches on runner-initiated non-completed session end.
                              [env: SELF_HOSTED_RUNNER_PUSH_OUTCOME_ON_RELEASE=1]
  --trust-workspace [bool]    Trust workspace (default: ${TRUST_WORKSPACE_DEFAULT}).
                              [env: SELF_HOSTED_RUNNER_TRUST_WORKSPACE]
  --confine-repo-settings <mode>
                              enforce | warn | off (default: warn).
                              [env: SELF_HOSTED_RUNNER_CONFINE_REPO_SETTINGS]
  --health-port <n>           Health HTTP port (default: ${DEFAULT_HEALTH_PORT}; 0 disables).
                              [env: SELF_HOSTED_RUNNER_HEALTH_PORT]
  --log-level <level>         Log level (default: info)
  --log-file <path>           Append logs to file
                              [env: SELF_HOSTED_RUNNER_LOG_FILE]
  --kill-session-after-min <n>    Cap a session child's wall-clock life at N min (runaway backstop).
                                  At the deadline a session that is waiting on its user (idle, parked
                                  at a permission prompt, or still starting up) is RELEASED — paused
                                  server-side, resumable — not killed; a turn in flight is released
                                  when it next parks or finishes; a turn still running (or a release
                                  the server keeps declining) is SIGTERMed at the hard cap, 15 min past
                                  the deadline (override: SELF_HOSTED_RUNNER_MAX_LIFETIME_GRACE_MS, in
                                  ms). Default: never. Max: ${MAX_MINUTES_FLAG}.
                                  [env: SELF_HOSTED_RUNNER_MAX_LIFETIME_MS, in ms]
  --exit-if-unused-min <n>
  --release-idle-session-min <n>
  --hold-idle-file <path>     Do not release an idle session while <path> is a
                              regular file changed in the last ${HOLD_IDLE_FILE_FRESH_MS / 1000}s;
                              looked at again every ${HOLD_IDLE_RECHECK_MS / 1000}s. Default: off.
                              [env: SELF_HOSTED_RUNNER_HOLD_IDLE_FILE]
  --max-hold-min <n>          With --hold-idle-file: hold a session no longer
                              than N min after it went idle. Default: ${DEFAULT_MAX_HOLD_MS / 60_000}.
                              0 disables. Max: ${MAX_MINUTES_FLAG}.
                              [env: SELF_HOSTED_RUNNER_MAX_HOLD_MS, in ms]
  --startup-timeout-min <n>
  --retire-at <unix-seconds>
  --debug-token-dir <path>
  --help, -h                  Show this help message

go-hare 2.1.224 #1: parse/secret/register/session-spawn/hooks/health/SSE/idle-retire-drain HAVE;
git proxy/configure + aWd/bjv/outcome + full Ane + kjv confine + trust D seed + rBh residual (B2h/Zt/z2h/Fjv/xjv/$e/qUi/unlink/Be/F2h/AKn/sjv-governed) HAVE.
`
}

// ── retry (Krr subset) ─────────────────────────────────────────────────────

export async function retryAsync<T>(
  fn: () => Promise<T>,
  opts: {
    initialDelayMs: number
    maxDelayMs: number
    maxAttempts?: number
    shouldRetry?: (err: unknown) => boolean
    onRetry?: (attempt: number, err: unknown) => void
    signal?: AbortSignal
  },
): Promise<T | undefined> {
  let r = opts.initialDelayMs
  let n = 0
  for (;;) {
    if (opts.signal?.aborted) return undefined
    n++
    try {
      return await fn()
    } catch (o) {
      if (opts.shouldRetry && !opts.shouldRetry(o)) throw o
      if (opts.maxAttempts !== undefined && n >= opts.maxAttempts) throw o
      opts.onRetry?.(n, o)
      const i = r * (0.75 + Math.random() * 0.5)
      await sleepMs(i, opts.signal)
      r = Math.min(r * 2, opts.maxDelayMs)
    }
  }
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const t = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t)
        resolve()
      },
      { once: true },
    )
  })
}

// ── poll loop (xBh — full recovered densable path) ─────────────────────────

export type PollSkeletonOpts = {
  apiClient: SelfHostedRunnerApi
  runnerId: string
  tokenState: { runnerToken: string }
  capacity: number
  baseDir?: string
  execPath?: string
  execArgs?: string[]
  healthPort?: number
  apiUrl?: string
  healthState?: RunnerHealthState
  gitSshRewriteHosts?: string[]
  gitHostRewrites?: Array<[string, string]>
  /** Official 2.1.328 (#548): per-repo folder overrides (`--repository-folder`). */
  repositoryFolders?: RepositoryFolderMapping[]
  pushOutcomeOnRelease?: boolean
  trustWorkspace?: boolean
  removeSessionState?: boolean
  confineRepoSettings?: ConfineRepoSettings
  useAnthropicGitProxy?: boolean
  useAnthropicGh?: UseAnthropicGhSetting
  /** Official 2.1.345 (#176): managed settings cloud provider & sign-in preservation */
  managedSettings?: ManagedRunnerAuthSettings
  /** Official 2.1.345 (#364): override TMPDIR writability probe in tests */
  probeTmpdir?: () => Promise<{ writable: boolean; reason?: string }>
  /** Official 2.1.347: live environment secret rotator (re-reads --environment-secret-file without restart). */
  secretRotator?: EnvironmentSecretRotator
  /** Official 2.1.353: hide raw session token from Bash sandbox commands. */
  hideTokenFromSandbox?: boolean
  /** Official 2.1.348 (#508/#596): allow nested Claude Code model access. */
  nestedModelAccess?: boolean
  nestedModelAllow?: string[]
  clientLabel?: string
  lockToAccountId?: string
  onStatus: (msg: string) => void
  onDebug: (msg: string) => void
  /**
   * densable test/inject: when true, return after first assignment without
   * waiting for session completion (still runs handleSession if handleSessionFn set).
   * Default false — full handleSession path.
   */
  exitOnAssignment?: boolean
  /** when true (default when exitOnAssignment), skip real spawn (tests). */
  skipSessionSpawn?: boolean
  pollIntervalOverrideMs?: number
  handleSessionFn?: typeof HandleSessionFn
  /** densable `sseHintsEnabledOverride ?? hr(CCR_SHR_SSE_HINTS)` */
  sseHintsEnabledOverride?: boolean
  openWorkHintsStream?: (opts: OpenWorkHintsStreamOpts) => WorkHintsStreamHandle
  /**
   * densable `warmupReportEnabledOverride ?? !1`. Host-only; default off so
   * `pollWork` omits `warmup_complete` unless the host turns reporting on.
   */
  warmupReportEnabledOverride?: boolean
  /**
   * densable `readWarmupComplete ?? os`. Default `os` reads
   * `/tmp/ccr-byoc-prefetch-network.state` `ok>=1`.
   */
  readWarmupComplete?: () => Promise<boolean>
  retireAtMsOverride?: number
  retireReleaseRetryMsOverride?: number
  retireDeferredGraceMsOverride?: number
  drainTimeoutMs?: number
  shutdownLeaseHeartbeatMs?: number
  flushLogSink?: () => Promise<void>
  /** densable debugTokenDir */
  debugTokenDir?: string
  /** densable hostConfigSnapshot (Q2h) — passed through to handleSession */
  hostConfigSnapshot?: HostConfigSnapshot
  /** densable governedGitConfigSeed (eBh) */
  governedGitConfigSeed?: string
  /** densable runner-token refresh scheduler (qUi) — cancelAll on exit */
  runnerTokenRefresh?: TokenRefreshScheduler
  /**
   * densable `useAnthropicGitProxy: t.apiUrl` — api base URL when proxy on
   * (not a boolean). Prefer this over `useAnthropicGitProxy` boolean alone.
   */
  anthropicGitProxyBaseUrl?: string
  /** densable `D` / gitProxyGlobalConfigPath */
  gitProxyGlobalConfigPath?: string
  /** densable `K` / gitProxyGlobalConfigSnapshot */
  gitProxyGlobalConfigSnapshot?: string
  /** densable `j` / gitProxyCredHelper */
  gitProxyCredHelper?: { path: string; content: string }
  /** densable `B` / configureGitHookStubs */
  configureGitHookStubs?: GitArtifactFile[]
  /** densable `V` / configureGitSigningArtifacts */
  configureGitSigningArtifacts?: GitArtifactFile[]
  /** densable `S` — shared canonical sanitize locks across sessions */
  canonicalLocks?: Map<string, Promise<unknown>>
  /**
   * densable 2.1.238 `deferShutdown` — separate abort from poll `signal`.
   * First SIGTERM aborts this signal only (keep serving); ceiling/second signal drains.
   */
  deferShutdown?: {
    signal: AbortSignal
    maxMs: number
    requestDrain: (reason: string) => void
    /** densable `ceilingGraceMsOverride` — tests only */
    ceilingGraceMsOverride?: number
    /**
     * densable `onClosed` — poll `finally` fires this so the outer `F` latch
     * closes (a SIGTERM after the loop has exited cannot re-enter defer).
     */
    onClosed?: () => void
  }
  /** densable `leftoverHoldLookOverride` — tests only */
  leftoverHoldLookOverride?: (
    filePath: string,
    nowMs: number,
  ) => Promise<boolean>
  /** densable `leftoverHoldRecheckMsOverride` — tests only */
  leftoverHoldRecheckMsOverride?: number
  /** densable `leftoverHoldLookTimeoutMsOverride` — tests only */
  leftoverHoldLookTimeoutMsOverride?: number
}

type ActiveSessionSlot = {
  task: Promise<unknown>
  controller: AbortController
  liveBgTasks: number
  turnInFlight: boolean
  releaseForRetire: () => void
  /** densable releaseForShutdown — same park path as retire (ceiling). */
  releaseForShutdown: () => void
}

/**
 * densable `xBh` — poll for work; on assignment call handleSession (rBh).
 * Includes SSE wake, idle/retire/deassign/release, drain teardown.
 */
export async function runPollSkeleton(
  opts: PollSkeletonOpts,
  signal: AbortSignal,
): Promise<'drained' | 'assignment-blocked' | 'auth-failed' | 'aborted'> {
  const exitOnAssignment = opts.exitOnAssignment === true
  const api = opts.apiClient
  const health = opts.healthState
  const sessionStopGraceMs =
    readEnvMs('SELF_HOSTED_RUNNER_SESSION_STOP_GRACE_MS') ||
    DEFAULT_SESSION_STOP_GRACE_MS
  const postSessionHookTimeoutMs =
    readEnvMs('SELF_HOSTED_RUNNER_POST_SESSION_HOOK_TIMEOUT_MS') ||
    DEFAULT_POST_SESSION_HOOK_TIMEOUT_MS
  const drainWaitMs = readDrainWaitMs()
  const idleShutdownMs = readEnvMs('SELF_HOSTED_RUNNER_IDLE_SHUTDOWN_MS')
  const drainGraceMs = readEnvMs('SELF_HOSTED_RUNNER_DRAIN_GRACE_MS')
  const sessionIdleMs = readEnvMs('SELF_HOSTED_RUNNER_SESSION_IDLE_MS')
  const startupTimeoutRaw = process.env.SELF_HOSTED_RUNNER_STARTUP_TIMEOUT_MS
  const startupTimeoutMs =
    startupTimeoutRaw === undefined || startupTimeoutRaw === ''
      ? DEFAULT_STARTUP_TIMEOUT_MS
      : readEnvMs('SELF_HOSTED_RUNNER_STARTUP_TIMEOUT_MS')
  const retireAtMs = opts.retireAtMsOverride ?? readRetireAtEnvMs()
  const retireReleaseRetryMs =
    opts.retireReleaseRetryMsOverride ?? RETIRE_RELEASE_RETRY_MS
  const retireDeferredGraceMs =
    opts.retireDeferredGraceMsOverride ?? RETIRE_DEFERRED_GRACE_MS
  const holdIdleFile = readHoldIdleFile()
  const maxHoldMs = readMaxHoldMs()
  const holdLook = opts.leftoverHoldLookOverride ?? checkHoldIdleFileFresh
  const holdRecheckMs =
    opts.leftoverHoldRecheckMsOverride ?? HOLD_IDLE_RECHECK_MS
  const holdLookTimeoutMs =
    opts.leftoverHoldLookTimeoutMsOverride ?? HOLD_IDLE_LOOK_TIMEOUT_MS
  const idleSinceBySession = new Map<string, number>()

  const active = new Map<string, ActiveSessionSlot>()
  const stuckSessions = new Set<string>()
  const failureInFlight = new Set<string>()
  const releasedAwaitingDeassign = new Set<string>()
  const releaseFalseCounts = new Map<string, number>()
  /** densable `z` — ordered idle-release promises still settling after post-session */
  const orderedReleaseInFlight = new Map<string, Promise<unknown>>()
  /**
   * densable `Ne` — released=false (pending user event) while deferring, before
   * the ceiling. Occupies a slot and is re-spawned on the next poll.
   */
  const declinedHeldForRespawn = new Set<string>()
  const retireSkipLogged = new Set<string>()
  const platformBySession = new Map<string, string>()
  /** densable `ue` — attached, not aborted, not already releasing */
  const liveAttachedCount = (): number =>
    [...active.entries()].filter(
      ([sid, slot]) =>
        !slot.controller.signal.aborted && !releasedAwaitingDeassign.has(sid),
    ).length
  /** densable `me` — abort in flight, not yet in ordered-release settle */
  const releasingInFlightCount = (): number =>
    [...active.entries()].filter(
      ([sid, slot]) =>
        !slot.controller.signal.aborted &&
        releasedAwaitingDeassign.has(sid) &&
        !orderedReleaseInFlight.has(sid),
    ).length
  /** densable `Pe` — active + in-flight releases that already left `active` + declined held */
  const occupiedSlotCount = (): number => {
    let n = active.size
    for (const sid of orderedReleaseInFlight.keys()) {
      if (!active.has(sid)) n++
    }
    for (const sid of declinedHeldForRespawn) {
      if (!active.has(sid) && !orderedReleaseInFlight.has(sid)) n++
    }
    return n
  }
  let consecutive404 = 0
  /** densable `v` — timeout/transport streak; reset only on successful poll */
  let consecutiveTimeout = 0
  /** densable `w` — last successful poll's lease_expires_at (used by w5y/E5y) */
  let lastLeaseExpiresAt: unknown
  let lastPollAt = Date.now()
  let sessionsHandled = 0
  let successfulPolls = 0
  let idleSince: number | null = null
  let sawAnyAssignment = false
  let retiring = false
  /** densable `W` — why we refuse new work: retire vs deferred shutdown */
  let refuseReason: 'retire' | 'shutdown' | undefined
  let retireTimer: ReturnType<typeof setTimeout> | undefined
  let drainNotify: (() => void) | undefined
  let deferCeilingTimer: ReturnType<typeof setTimeout> | undefined
  let deferPostCeilingTimer: ReturnType<typeof setTimeout> | undefined
  /** densable `X` — defer ceiling has fired (not "timer armed") */
  let deferCeilingReached = false

  const sseEnabled =
    opts.sseHintsEnabledOverride ?? isSseHintsEnabled(process.env)
  const warmupReportEnabled = opts.warmupReportEnabledOverride ?? false
  const readWarmupComplete = opts.readWarmupComplete ?? readWarmupCompleteOs
  let warmupComplete = false
  const wakeQueue = new PollWakeQueue()
  const openStream = opts.openWorkHintsStream ?? openWorkHintsStream
  let sseHandle: WorkHintsStreamHandle | undefined
  if (sseEnabled) {
    opts.onDebug('[runner:hints] CCR_SHR_SSE_HINTS enabled — opening stream')
    const baseUrl = opts.apiUrl ?? DEFAULT_API_URL
    sseHandle = openStream({
      baseUrl,
      runnerId: opts.runnerId,
      tokenState: opts.tokenState,
      onWake: () => wakeQueue.wake('SSE'),
      onDebug: opts.onDebug,
      signal,
    })
  }

  const deferShutdown = opts.deferShutdown
  const deferEnabled = deferShutdown !== undefined && deferShutdown.maxMs > 0
  // densable `re` / `ie` (K7t=15s): post-ceiling grace before requestDrain
  const deferCeilingGraceMs =
    deferShutdown?.ceilingGraceMsOverride ??
    Math.max(drainWaitMs, retireDeferredGraceMs)
  const deferPostCeilingMarginMs =
    deferShutdown?.ceilingGraceMsOverride !== undefined
      ? Math.max(10, Math.floor(deferShutdown.ceilingGraceMsOverride / 10))
      : 15_000

  const armRetireTimer = (): void => {
    retireTimer = undefined
    const remaining = retireAtMs - Date.now()
    if (remaining > 0) {
      retireTimer = setTimeout(
        armRetireTimer,
        Math.min(remaining, 2_147_483_647),
      )
      return
    }
    retiring = true
    refuseReason = 'retire'
    opts.onStatus(
      `[runner:retire] retire time reached — releasing ${active.size} active session(s), refusing new work; exiting once the slots are empty`,
    )
    for (const slot of active.values()) slot.releaseForRetire()
    wakeQueue.wake('LOCAL')
  }
  if (retireAtMs > 0) {
    const remaining = retireAtMs - Date.now()
    opts.onStatus(
      remaining > 0
        ? `[runner:retire] retire time set for ${new Date(retireAtMs).toISOString()} (in ${formatDelayMs(remaining)}) — sessions will be released and the runner will exit then`
        : `[runner:retire] retire time ${new Date(retireAtMs).toISOString()} is already in the past — refusing work and exiting`,
    )
    armRetireTimer()
  }

  const onDeferShutdownAbort = (): void => {
    if (!deferEnabled || deferShutdown === undefined) return
    const signaledAt =
      typeof deferShutdown.signal.reason === 'number'
        ? deferShutdown.signal.reason
        : Date.now()
    if (deferCeilingTimer === undefined) {
      const untilCeiling = signaledAt + deferShutdown.maxMs - Date.now()
      deferCeilingTimer = setTimeout(
        onDeferCeiling,
        Math.min(Math.max(0, untilCeiling), 2_147_483_647),
      )
    }
    if (retiring) {
      opts.onStatus(
        '[runner:shutdown] shutdown requested while already retiring — sessions are already being released',
      )
      return
    }
    retiring = true
    refuseReason = 'shutdown'
    const idleBit =
      sessionIdleMs > 0
        ? `each is released once its user has been idle ${formatDelayMs(sessionIdleMs)} (--release-idle-session-min) or when it ends`
        : 'none is released early (--release-idle-session-min is not set)'
    opts.onStatus(
      `[runner:shutdown] shutdown requested — deferring drain: ${active.size} active session(s), refusing new work; ${idleBit}; ${formatDelayMs(deferShutdown.maxMs)} after the signal every session still attached is released at once; exiting as soon as the slots are empty`,
    )
    wakeQueue.wake('LOCAL')
  }

  const onDeferCeiling = (): void => {
    deferCeilingTimer = undefined
    if (deferShutdown === undefined || signal.aborted) return
    deferCeilingReached = true
    const dropped = declinedHeldForRespawn.size
    if (dropped > 0) {
      declinedHeldForRespawn.clear()
      wakeQueue.wake('LOCAL')
    }
    const dropNote = (): void => {
      if (dropped > 0) {
        opts.onStatus(
          `[runner:shutdown] ${dropped} declined session(s) held for re-spawn dropped at the ceiling — requeued at exit instead`,
        )
      }
    }
    const live = liveAttachedCount()
    if (live === 0 && releasingInFlightCount() === 0) {
      dropNote()
      return
    }
    opts.onStatus(
      `[runner:shutdown] defer ceiling reached (${formatDelayMs(deferShutdown.maxMs)}) — ${
        live > 0
          ? `releasing the remaining ${live} session(s) now`
          : `waiting on ${releasingInFlightCount()} in-flight release(s)`
      }; any still attached after ${formatDelayMs(deferCeilingGraceMs + deferPostCeilingMarginMs)} will be drained`,
    )
    dropNote()
    for (const slot of active.values()) slot.releaseForShutdown()
    let remainingMargin = deferPostCeilingMarginMs
    const tick = (): void => {
      deferPostCeilingTimer = undefined
      if (signal.aborted) return
      const stillLive = liveAttachedCount()
      const stillReleasing = releasingInFlightCount()
      if (stillLive === 0 && stillReleasing === 0) return
      if (remainingMargin > 0) {
        remainingMargin -= 1000
        deferPostCeilingTimer = setTimeout(tick, 1000)
        return
      }
      opts.onStatus(
        `[runner:shutdown] ${stillLive + stillReleasing} session(s) still attached after the post-ceiling grace — falling back to a drain`,
      )
      deferShutdown.requestDrain(
        'post-ceiling grace expired with sessions still attached',
      )
    }
    deferPostCeilingTimer = setTimeout(tick, deferCeilingGraceMs)
  }

  if (deferEnabled && deferShutdown !== undefined) {
    if (deferShutdown.signal.aborted) onDeferShutdownAbort()
    else {
      deferShutdown.signal.addEventListener('abort', onDeferShutdownAbort, {
        once: true,
      })
    }
  }

  const activeChildPids = new Set<number>()
  const uninstallFatalTeardown = registerFatalTeardownHandler(
    () => activeChildPids,
    opts.onStatus,
  )
  const probeTmpdirFn = opts.probeTmpdir ?? (() => probeTmpdirWritable())
  let tmpdirBlocked = false

  try {
    while (!signal.aborted) {
      if (retiring && occupiedSlotCount() === 0) {
        opts.onStatus(
          refuseReason === 'shutdown'
            ? '[runner:exit] shutdown requested and every attached session has been released — exiting.'
            : '[runner:exit] retire time passed and no active sessions — exiting before the host kills this runner.',
        )
        return 'drained'
      }
      if (drainGraceMs === 0 && sawAnyAssignment && occupiedSlotCount() === 0) {
        opts.onStatus(
          '[runner:exit] account workload drained — exiting (grace=0, no re-poll). Orchestrator will restart.',
        )
        return 'drained'
      }

      let available = retiring
        ? 0
        : Math.max(0, opts.capacity - occupiedSlotCount())
      if (available > 0) {
        const tmpCheck = await probeTmpdirFn()
        if (!tmpCheck.writable) {
          available = 0
          if (!tmpdirBlocked) {
            tmpdirBlocked = true
            opts.onStatus(
              `[runner:warn] pausing new sessions until the temporary folder can be used: ${tmpCheck.reason ?? 'not writable'}`,
            )
          }
        } else if (tmpdirBlocked) {
          tmpdirBlocked = false
          opts.onStatus(
            '[runner:main] the temporary folder can be used again — resuming session intake',
          )
        }
      }
      const wakeSrc = wakeQueue.consume()
      if (wakeSrc === 'SSE') {
        await sleepMs(Math.floor(Math.random() * SSE_WAKE_JITTER_MS), signal)
        if (signal.aborted) break
      }

      const pollStartedAt = lastPollAt
      if (
        warmupReportEnabled &&
        !warmupComplete &&
        !sawAnyAssignment &&
        available > 0
      ) {
        try {
          warmupComplete = await readWarmupComplete()
        } catch {
          warmupComplete = false
        }
        if (warmupComplete) {
          opts.onStatus(
            '[runner:poll] warm-up complete (first network prefetch succeeded) — reporting warmup_complete=true from this poll on',
          )
        }
      }
      let assignmentIds: string[]
      let lease: unknown
      try {
        const work = await api.pollWork(
          opts.tokenState.runnerToken,
          opts.runnerId,
          available,
          signal,
          sseEnabled ? POLL_WAKE_SOURCE_WIRE[wakeSrc] : undefined,
          warmupReportEnabled ? warmupComplete : undefined,
        )
        assignmentIds = work.assignment_ids
        lease = work.lease_expires_at
        platformBySession.clear()
        const assignments = (
          work as {
            session_assignments?: Array<{
              session_id?: string
              client_platform?: string
              queue_wait_started_at?: string
            }>
          }
        ).session_assignments
        if (Array.isArray(assignments)) {
          for (const a of assignments) {
            if (
              a.session_id &&
              a.client_platform &&
              /^[A-Za-z0-9_.-]{1,64}$/.test(a.client_platform)
            ) {
              platformBySession.set(a.session_id, a.client_platform)
            }
            if (health && typeof a.queue_wait_started_at === 'string') {
              const startedMs = Date.parse(a.queue_wait_started_at)
              if (Number.isFinite(startedMs)) {
                observeSessionQueueWait(
                  health,
                  Math.max(0, (Date.now() - startedMs) / 1000),
                )
              }
            }
          }
        }
        lastPollAt = Date.now()
        consecutive404 = 0
        consecutiveTimeout = 0
        lastLeaseExpiresAt = lease
        if (health) {
          recordPollSuccess(health, lastPollAt)
          health.activeSessions = occupiedSlotCount()
          const memSnap = readLinuxMemorySnapshot()
          if (memSnap) updateLinuxMemoryMetrics(health, memSnap)
        }
        if (opts.secretRotator) {
          await opts.secretRotator.checkForRotation()
        }
      } catch (err) {
        if (signal.aborted) break
        if (isFdExhaustionError(err)) {
          opts.onStatus(
            `[runner:warn] file descriptor limit reached (${errMsg(err)}) — pausing new work intake while keeping ${active.size} active session(s) running`,
          )
          await sleepMs(opts.pollIntervalOverrideMs ?? 5_000, signal)
          continue
        }
        const msg = errMsg(err)
        if (health) {
          health.pollErrors[classifyPollError(err)]++
          recordPollFailure(health, msg)
        }
        if (isAuthFailure(err)) {
          if (opts.secretRotator) {
            const rot = await opts.secretRotator.checkForRotation({
              forceRead: true,
            })
            if (rot.rotated) {
              try {
                const reg = await api.registerRunner(
                  opts.clientLabel,
                  opts.lockToAccountId,
                )
                const nextToken = String(
                  (reg as { runner_token?: string }).runner_token ?? '',
                )
                if (nextToken) {
                  opts.tokenState.runnerToken = nextToken
                  opts.onStatus(
                    '[runner] Re-registered with rotated environment secret; continuing poll loop without restart.',
                  )
                  continue
                }
              } catch (reRegErr) {
                opts.onStatus(
                  `[runner:warn] Re-registration with rotated secret failed: ${errMsg(reRegErr)}`,
                )
              }
            }
          }
          opts.onStatus(
            '[runner:fatal] poll auth failed — token expired or revoked. Draining and exiting for clean restart.',
          )
          return 'auth-failed'
        }
        const status =
          err !== null &&
          typeof err === 'object' &&
          typeof (err as { httpStatus?: unknown }).httpStatus === 'number'
            ? (err as { httpStatus: number }).httpStatus
            : undefined
        if (status === 404) {
          consecutive404++
          if (consecutive404 >= 3) {
            opts.onStatus(
              `[runner:fatal] poll returned 404 ${consecutive404}× — runner record gone server-side. Draining and exiting for clean restart.`,
            )
            return 'auth-failed'
          }
          const delay = Math.min(
            POLL_404_BACKOFF_MAX_MS,
            POLL_404_BACKOFF_BASE_MS * 2 ** (consecutive404 - 1),
          )
          const jitter = Math.floor(Math.random() * delay)
          opts.onStatus(
            `Poll failed: ${msg} — confirming 404 (${consecutive404}/3), retrying in ${(jitter / 1000).toFixed(1)}s`,
          )
          await sleepMs(opts.pollIntervalOverrideMs ?? jitter, signal)
          continue
        }
        consecutive404 = 0
        const kind = classifyPollError(err)
        let delay: number
        if (kind === 'timeout' || kind === 'transport') {
          consecutiveTimeout++
          delay = timeoutTransportBackoffMs(
            consecutiveTimeout,
            lastLeaseExpiresAt,
          )
        } else if (kind === '5xx') {
          delay = clampPollDelayToLease(
            POLL_ERROR_RETRY_MS,
            lastLeaseExpiresAt,
            POLL_5XX_LEASE_FLOOR_MS,
          )
        } else {
          delay = POLL_ERROR_RETRY_MS
        }
        opts.onStatus(
          `Poll failed: ${msg} — retrying in ${(delay / 1000).toFixed(1)}s`,
        )
        await sleepMs(opts.pollIntervalOverrideMs ?? delay, signal)
        continue
      }

      const fresh = assignmentIds.filter(id => !stuckSessions.has(id))
      if (fresh.length === 0 && occupiedSlotCount() === 0) {
        idleSince ??= Date.now()
        const idleFor = Date.now() - idleSince
        if (sawAnyAssignment) {
          if (idleFor >= drainGraceMs) {
            opts.onStatus(
              retiring
                ? '[runner:exit] retire time passed and no active sessions — exiting before the host kills this runner.'
                : drainGraceMs > 0
                  ? `[runner:exit] account workload drained ${Math.round(idleFor / 1000)}s ago (grace ${Math.round(drainGraceMs / 1000)}s) — exiting for fresh disk. Orchestrator will restart.`
                  : '[runner:exit] account workload drained — exiting for fresh disk. Orchestrator will restart.',
            )
            return 'drained'
          }
        } else if (idleShutdownMs > 0 && idleFor >= idleShutdownMs) {
          opts.onStatus(
            `[runner:exit] idle ${Math.round(idleFor / 60000)}min with no work — exiting for autoscaler scale-down`,
          )
          return 'drained'
        }
      } else {
        idleSince = null
      }
      if (fresh.length > 0) sawAnyAssignment = true

      const assignedSet = new Set(assignmentIds)
      for (const [sid, slot] of active) {
        if (!assignedSet.has(sid)) {
          opts.onStatus(
            `[runner:session] ${sid} deassigned by server (deleted/archived/requeued) — aborting child`,
          )
          slot.controller.abort(
            releasedAwaitingDeassign.has(sid) ? 'idle-release' : 'deassign',
          )
        }
      }
      for (const sid of [...releasedAwaitingDeassign]) {
        if (!assignedSet.has(sid)) releasedAwaitingDeassign.delete(sid)
      }
      for (const sid of [...releaseFalseCounts.keys()]) {
        if (!assignedSet.has(sid)) releaseFalseCounts.delete(sid)
      }
      for (const sid of [...declinedHeldForRespawn]) {
        if (!assignedSet.has(sid) || stuckSessions.has(sid)) {
          declinedHeldForRespawn.delete(sid)
        }
      }

      if (
        fresh.length > 0 &&
        exitOnAssignment &&
        opts.skipSessionSpawn !== false
      ) {
        opts.onStatus(`Picked up session(s): ${fresh.join(', ')}`)
        return 'assignment-blocked'
      }

      const baseDir = opts.baseDir ?? DEFAULT_BASE_DIR
      const exec =
        opts.execPath !== undefined
          ? { execPath: opts.execPath, execArgs: opts.execArgs ?? [] }
          : resolveExec(undefined)
      const handlePromise = opts.handleSessionFn
        ? Promise.resolve(opts.handleSessionFn)
        : import('./sessionHandler.js').then(m => m.handleSession)

      for (const sessionId of fresh) {
        if (active.has(sessionId)) {
          opts.onDebug(
            `[runner:main] Ignoring duplicate assignment for ${sessionId}`,
          )
          continue
        }
        if (stuckSessions.has(sessionId)) {
          declinedHeldForRespawn.delete(sessionId)
          opts.onDebug(
            `[runner:main] Ignoring stuck session ${sessionId} — already failed, not re-spawning`,
          )
          continue
        }
        if (failureInFlight.has(sessionId)) {
          opts.onDebug(
            `[runner:main] Ignoring session ${sessionId} — failure report in-flight`,
          )
          continue
        }
        if (releasedAwaitingDeassign.has(sessionId)) {
          opts.onDebug(
            `[runner:main] Ignoring released session ${sessionId} — awaiting server deassign (or its in-flight release to settle)`,
          )
          continue
        }
        const serveDuringDefer =
          retiring && refuseReason === 'shutdown' && !deferCeilingReached
        if (retiring && !serveDuringDefer) {
          const msg =
            refuseReason === 'shutdown'
              ? `[runner:shutdown] not starting session ${sessionId} — shutdown requested and the defer ceiling has passed; it will be requeued when this runner exits`
              : `[runner:retire] not starting session ${sessionId} — retire time has passed; it will be requeued when this runner exits`
          if (retireSkipLogged.has(sessionId)) opts.onDebug(msg)
          else {
            retireSkipLogged.add(sessionId)
            opts.onStatus(msg)
          }
          declinedHeldForRespawn.delete(sessionId)
          continue
        }
        if (serveDuringDefer) {
          opts.onStatus(
            declinedHeldForRespawn.has(sessionId)
              ? `[runner:shutdown] ${sessionId} re-spawning after its declined release to serve the pending user event; it is released again like the others (its idle clock, or the ceiling)`
              : `[runner:shutdown] ${sessionId} was assigned after the shutdown signal — serving it; it is released like the others (its idle clock, or the ceiling)`,
          )
          declinedHeldForRespawn.delete(sessionId)
        }

        sessionsHandled++
        opts.onStatus(
          `Picked up session ${sessionId} (${occupiedSlotCount() + 1}/${opts.capacity} active)`,
        )
        const childAc = new AbortController()
        const metricsSid = sessionId.replace(/^cse_/, 'session_')
        const clientPlatform =
          platformBySession.get(sessionId) ?? UNKNOWN_CLIENT_PLATFORM
        if (health) {
          health.sessionIdle.set(metricsSid, null)
          health.sessionClientPlatform.set(metricsSid, clientPlatform)
          for (const m of [
            health.sessionsStarted,
            health.sessionsCompleted,
            health.sessionsFailed,
            health.sessionsInterrupted,
          ]) {
            if (!m.has(clientPlatform)) m.set(clientPlatform, 0)
          }
        }

        let idleTimer: ReturnType<typeof setTimeout> | undefined
        let finished = false
        let turnInFlight = false
        let deferredHold = false
        let lastIdleKind: SessionActivityKind | undefined
        let initObserved = false
        let retireAttempt = 0
        let releaseFailStreak = 0
        let retireBgTimer: ReturnType<typeof setTimeout> | undefined
        let deferredRemindTimer: ReturnType<typeof setTimeout> | undefined
        let retiringThis = false
        let idleSinceMs: number | undefined
        let holdLookToken: object | undefined
        let holdLoggedActive = false
        let holdLoggedGrace = false
        /** Official 2.1.323 #2172 (`ze`) — standing release request: retire, defer-ceiling shutdown, or max-age */
        let standingRelease: 'retire' | 'shutdown' | 'max-age' = 'retire'
        const standingWhy = (): string =>
          standingRelease === 'shutdown'
            ? 'defer ceiling passed'
            : standingRelease === 'max-age'
              ? 'max session age reached'
              : 'retire time passed'
        const standingWhile = (): string =>
          standingRelease === 'shutdown'
            ? 'while shutting down'
            : standingRelease === 'max-age'
              ? 'at max session age'
              : 'while retiring'
        const standingGrace = (): string =>
          standingRelease === 'shutdown'
            ? 'shutdown grace'
            : standingRelease === 'max-age'
              ? 'max-session-age grace'
              : 'retire grace'

        const clearIdleTimer = (): void => {
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer)
            idleTimer = undefined
          }
        }
        const clearDeferredRemind = (): void => {
          if (deferredRemindTimer !== undefined) {
            clearTimeout(deferredRemindTimer)
            deferredRemindTimer = undefined
          }
        }
        const clearRetireBg = (): void => {
          if (retireBgTimer !== undefined) {
            clearTimeout(retireBgTimer)
            retireBgTimer = undefined
          }
        }
        const setTurn = (v: boolean): void => {
          turnInFlight = v
          const slot = active.get(sessionId)
          if (slot) slot.turnInFlight = v
          drainNotify?.()
        }
        const armDeferredRemind = (
          snap: BgTaskSnapshot | undefined,
          idx: number,
        ): void => {
          const live = snap?.liveTasks ?? 0
          const ids = (snap?.liveTaskIds ?? []).slice(0, 5).join(',')
          const wakeup =
            snap?.wakeupInMs !== undefined
              ? `wakeup pending in ${formatDelayMs(snap.wakeupInMs)}`
              : undefined
          const parts = [
            live > 0
              ? `${live} background task(s) live [${ids}${live > 5 ? ',…' : ''}]`
              : undefined,
            wakeup,
          ].filter(Boolean)
          const why =
            parts.length > 0 ? parts.join(' / ') : 'planned resumption'
          const still = idx > 0 ? ' still' : ''
          opts.onStatus(
            `[runner:session] ${sessionId} turn ended with ${why} — idle clock${still} deferred`,
          )
          if (idx < DEFERRED_HOLD_REMINDERS_MS.length) {
            deferredRemindTimer = setTimeout(
              armDeferredRemind,
              DEFERRED_HOLD_REMINDERS_MS[idx],
              snap,
              idx + 1,
            )
          }
        }

        // Official 2.1.337 (#390) `Pa`/`Ia`/`Ma`: track ready-idle state during
        // init and release re-opened idle sessions at --release-idle-session-min
        // when sooner than --startup-timeout-min.
        let readyIdlePhase: 'starting' | 'ready_idle' | 'over' = 'over'
        let startupUsesIdleRelease = false
        let startupDeadlineMs = 0
        const setReadyIdlePhase = (
          next: 'starting' | 'ready_idle' | 'over',
        ): void => {
          if (health) {
            health.readyIdleSessions =
              (health.readyIdleSessions ?? 0) +
              Number(next === 'ready_idle') -
              Number(readyIdlePhase === 'ready_idle')
          }
          readyIdlePhase = next
        }
        const canReleaseReadyIdleSooner = (): boolean =>
          sessionIdleMs > 0 &&
          !initObserved &&
          (startupTimeoutMs <= 0 ||
            (idleTimer !== undefined &&
              Date.now() + sessionIdleMs < startupDeadlineMs))

        const armIdleClock = (
          kind: SessionActivityKind,
          snap?: BgTaskSnapshot & { childAlive?: boolean },
        ): void => {
          if (
            kind === 'startup' &&
            snap?.childAlive === true &&
            lastIdleKind !== 'startup'
          ) {
            opts.onDebug(
              `[runner:session] ${sessionId} ignoring child output as a startup-clock restart: the startup phase is over`,
            )
            return
          }
          const childSilent =
            kind === 'startup' &&
            (snap as (BgTaskSnapshot & { childSilent?: boolean }) | undefined)
              ?.childSilent === true
          if (childSilent && releasedAwaitingDeassign.has(sessionId)) {
            opts.onDebug(
              `[runner:session] ${sessionId} no child output for ${formatDelayMs(startupTimeoutMs)}, but a release is already in flight: leaving it to that one`,
            )
            return
          }
          clearIdleTimer()
          holdLookToken = undefined
          if (!finished && health) {
            if (kind === 'turn-end' || kind === 'awaiting-action') {
              if (health.sessionIdle.get(metricsSid) === null) {
                health.sessionIdle.set(metricsSid, Date.now())
              }
            } else {
              health.sessionIdle.set(metricsSid, null)
            }
          }
          if (kind === 'init-observed') {
            if (initObserved && lastIdleKind !== undefined) {
              armIdleClock(lastIdleKind)
            }
            return
          }
          if (kind === 'activity') {
            if (lastIdleKind !== 'startup') {
              idleSinceMs = undefined
              idleSinceBySession.delete(sessionId)
              holdLoggedActive = false
              holdLoggedGrace = false
              releaseFalseCounts.delete(sessionId)
            }
            setTurn(true)
            deferredHold = false
            lastIdleKind = undefined
            retireAttempt = 0
            releaseFailStreak = 0
            clearDeferredRemind()
            clearIdleTimer()
            return
          }
          if (kind === 'turn-end-deferred') {
            setTurn(false)
            deferredHold = true
            lastIdleKind = undefined
            clearDeferredRemind()
            if (sessionIdleMs > 0) armDeferredRemind(snap, 0)
            if (initObserved) maybeReleaseAfterRetireWithBg()
            return
          }
          // Official 2.1.349 (#425): a session parked at a permission prompt
          // (including a nested subagent's permission prompt while deferredHold
          // is active) MUST still arm `--release-idle-session-min` unless
          // `CLAUDE_RUNNER_DISABLE_AWAITING_ACTION_OVERRIDE` is set.
          if (
            kind === 'awaiting-action' &&
            deferredHold &&
            process.env.CLAUDE_RUNNER_DISABLE_AWAITING_ACTION_OVERRIDE
          ) {
            lastIdleKind = undefined
            return
          }
          clearDeferredRemind()
          clearIdleTimer()
          setTurn(false)
          deferredHold = false
          lastIdleKind = kind
          const baseMs = childSilent
            ? 0
            : initObserved
              ? retireAttempt === 0
                ? 0
                : retireReleaseRetryMs
              : kind === 'startup'
                ? startupUsesIdleRelease
                  ? sessionIdleMs
                  : startupTimeoutMs
                : sessionIdleMs
          const waitMs = initObserved ? retireReleaseRetryMs : baseMs
          const whenLabel = (): string =>
            initObserved
              ? retireAttempt === 0
                ? 'now'
                : `in ${formatDelayMs(retireReleaseRetryMs)}`
              : `in ${formatDelayMs(waitMs)}`
          const why = initObserved
            ? standingWhy()
            : kind === 'startup'
              ? startupUsesIdleRelease
                ? `user idle ${formatDelayMs(baseMs)}`
                : `no child output for ${formatDelayMs(startupTimeoutMs)}`
              : kind === 'awaiting-action'
                ? `awaiting user action ${formatDelayMs(baseMs)}`
                : `user idle ${formatDelayMs(baseMs)}`
          if (!initObserved && !childSilent && baseMs <= 0) {
            if (kind !== 'startup') {
              idleSinceMs = undefined
              idleSinceBySession.delete(sessionId)
              holdLoggedActive = false
              holdLoggedGrace = false
            }
            return
          }
          if (finished || childAc.signal.aborted) return
          if (
            kind === 'awaiting-action' &&
            snap !== undefined &&
            (snap.liveTasks > 0 ||
              snap.wakeupInMs !== undefined ||
              snap.bgResultAwaitingFollowup === true)
          ) {
            const ids = snap.liveTaskIds.slice(0, 5).join(',')
            const parts = [
              snap.liveTasks > 0
                ? `${snap.liveTasks} background task(s) live [${ids}${snap.liveTasks > 5 ? ',…' : ''}]`
                : undefined,
              snap.wakeupInMs !== undefined
                ? `wakeup pending in ${formatDelayMs(snap.wakeupInMs)}`
                : undefined,
              snap.bgResultAwaitingFollowup === true
                ? 'finished background task awaiting the follow-up turn'
                : undefined,
            ].filter(Boolean)
            opts.onStatus(
              `[runner:session] ${sessionId} awaiting user action overrides deferral (${parts.join(' / ')}) — idle clock armed`,
            )
          }
          if (!initObserved && !childSilent) {
            opts.onStatus(
              `[runner:session] ${sessionId} idle clock armed (${kind}): releases in ${formatDelayMs(baseMs)} at ${new Date(Date.now() + baseMs).toISOString()} unless new activity arrives`,
            )
          }
          if (!initObserved && kind !== 'startup') {
            idleSinceMs ??= Date.now()
            idleSinceBySession.set(sessionId, idleSinceMs)
          }
          const fireIdleRelease = (bypassHold = false): void => {
            idleTimer = undefined
            if (finished || childAc.signal.aborted) return
            if (releasedAwaitingDeassign.has(sessionId)) return
            if (turnInFlight) {
              opts.onStatus(
                `[runner:session] ${sessionId} idle timer fired mid-turn — skipping release (stdout-tee likely broken)`,
              )
              return
            }
            if (
              !bypassHold &&
              holdIdleFile !== undefined &&
              maxHoldMs > 0 &&
              !initObserved &&
              kind !== 'startup' &&
              idleSinceMs !== undefined
            ) {
              const filePath = holdIdleFile
              const deadline = idleSinceMs + maxHoldMs
              if (Date.now() < deadline) {
                const token = {}
                holdLookToken = token
                const lookPromise = holdLook(filePath, Date.now())
                const timeoutPromise = new Promise<'timed out'>(resolve => {
                  const t = setTimeout(
                    () => resolve('timed out'),
                    holdLookTimeoutMs,
                  )
                  if (typeof t === 'object' && 'unref' in t) t.unref()
                })
                Promise.race([
                  lookPromise.catch(err => ({
                    failed: errMsg(err),
                  })),
                  timeoutPromise,
                ])
                  .then(res => {
                    if (
                      holdLookToken !== token ||
                      idleTimer !== undefined ||
                      finished ||
                      childAc.signal.aborted ||
                      turnInFlight ||
                      deferredHold ||
                      initObserved
                    ) {
                      return
                    }
                    holdLookToken = undefined
                    const nextWait = Math.max(
                      0,
                      Math.min(holdRecheckMs, deadline - Date.now()),
                    )
                    if (res === true) {
                      holdLoggedGrace = false
                      if (!holdLoggedActive) {
                        holdLoggedActive = true
                        opts.onStatus(
                          `[runner:session] ${sessionId} idle release held: ${filePath} says a process the session left running still lives — looking again every ${formatDelayMs(holdRecheckMs)}, until ${new Date(deadline).toISOString()} at most (--max-hold-min)`,
                        )
                      }
                      idleTimer = setTimeout(fireIdleRelease, nextWait, false)
                      return
                    }
                    const reason =
                      res === 'timed out'
                        ? `looking at ${filePath} took longer than ${formatDelayMs(holdLookTimeoutMs)}`
                        : typeof res === 'object'
                          ? `the look at ${filePath} failed (${res.failed})`
                          : `${filePath} is gone, not a regular file, or has not changed in ${formatDelayMs(HOLD_IDLE_FILE_FRESH_MS)}`
                    if (holdLoggedActive && !holdLoggedGrace) {
                      holdLoggedGrace = true
                      opts.onStatus(
                        `[runner:session] ${sessionId} idle release still held: ${reason} — looking once more before releasing`,
                      )
                      idleTimer = setTimeout(fireIdleRelease, nextWait, false)
                      return
                    }
                    if (holdLoggedActive) {
                      opts.onStatus(
                        `[runner:session] ${sessionId} idle release no longer held: ${reason}`,
                      )
                    } else if (res !== false) {
                      opts.onStatus(
                        `[runner:session] ${sessionId} idle release not held: ${reason} — releasing`,
                      )
                    }
                    holdLoggedActive = false
                    holdLoggedGrace = false
                    fireIdleRelease(true)
                  })
                  .catch(err => {
                    opts.onStatus(
                      `[runner:session] ${sessionId} idle release after a look at ${filePath} failed: ${errMsg(err)}; the release may not have gone out, and the next turn end or a forced release tries again`,
                    )
                  })
                return
              }
              if (holdLoggedActive) {
                holdLoggedActive = false
                opts.onStatus(
                  `[runner:session] ${sessionId} idle release no longer held: ${formatDelayMs(maxHoldMs)} have passed since the session went idle (--max-hold-min)`,
                )
              }
            }
            if (initObserved) retireAttempt++
            opts.onStatus(`[runner:session] ${sessionId} ${why} — releasing`)
            releasedAwaitingDeassign.add(sessionId)
            // densable 2.1.236: non-awaiting-action awaits session task/post-session
            // before releaseSession so settle log says "released after post-session hook".
            // awaiting-action keeps immediate release + abort (parked prompt path).
            if (kind !== 'awaiting-action') {
              // densable Je — capture before abort; used for mid-work telemetry gate
              const liveBgTasks = active.get(sessionId)?.liveBgTasks ?? 0
              const ordered = (active.get(sessionId)?.task ?? Promise.resolve())
                .then(() =>
                  retryReleaseSessionOnTransientDisconnect({
                    release: () =>
                      api.releaseSession(
                        opts.tokenState.runnerToken,
                        sessionId,
                      ),
                    sessionId,
                    onStatus: opts.onStatus,
                    stop: signal,
                  }),
                )
                .then(({ released }) => {
                  orderedReleaseInFlight.delete(sessionId)
                  releasedAwaitingDeassign.delete(sessionId)
                  releaseFalseCounts.delete(sessionId)
                  if (retiring) wakeQueue.wake('LOCAL')
                  if (released) {
                    opts.onStatus(
                      `[runner:session] ${sessionId} released after post-session hook — parked server-side`,
                    )
                    if (turnInFlight || deferredHold || liveBgTasks > 0) {
                      /* densable Oe released_true_mid_work */
                    }
                    return
                  }
                  if (refuseReason === 'shutdown') {
                    const beforeCeiling = !deferCeilingReached
                    if (beforeCeiling) declinedHeldForRespawn.add(sessionId)
                    opts.onStatus(
                      beforeCeiling
                        ? `[runner:session] ${sessionId} released=false after post-session hook (pending user event) while shutting down — the next poll re-spawns it to serve that event (its --release-idle-session-min window, if set, starts over; otherwise it stays until the ceiling)`
                        : `[runner:session] ${sessionId} released=false after post-session hook (pending user event) after the defer ceiling — not re-spawned; it is requeued, snapshot complete, when this runner exits`,
                    )
                    return
                  }
                  opts.onStatus(
                    initObserved
                      ? `[runner:session] ${sessionId} released=false after post-session hook (pending user event) while retiring — not re-spawned; it is requeued, snapshot complete, when this runner exits`
                      : `[runner:session] ${sessionId} released=false after post-session hook (pending user event) — respawns on the next poll, or is requeued by this runner's exit if it is draining (grace=0) or retiring`,
                  )
                })
                .catch(err => {
                  orderedReleaseInFlight.delete(sessionId)
                  releasedAwaitingDeassign.delete(sessionId)
                  if (refuseReason === 'shutdown' && !deferCeilingReached) {
                    declinedHeldForRespawn.add(sessionId)
                  }
                  if (retiring) wakeQueue.wake('LOCAL')
                  opts.onStatus(
                    `[runner:session] ${sessionId} ordered release failed after the post-session hook: ${errMsg(err)} — keeping session; respawns on the next poll, or is requeued by this runner's exit if it is draining (grace=0) or retiring`,
                  )
                })
              orderedReleaseInFlight.set(sessionId, ordered)
              childAc.abort('idle-release')
              return
            }
            const logDeclinedOrFailed = (
              detail: string,
              retryLabel: string,
            ): void => {
              const ending = finished || childAc.signal.aborted
              const shouldRetry = !ending && !turnInFlight && !deferredHold
              opts.onStatus(
                `[runner:session] ${sessionId} ${detail} — ${ending ? 'not retried, the session is ending on this runner' : `keeping session${shouldRetry ? `, ${retryLabel}` : ''}`}`,
              )
              if (shouldRetry) armIdleClock(kind)
            }
            void api
              .releaseSession(opts.tokenState.runnerToken, sessionId)
              .then(({ released }) => {
                releaseFailStreak = 0
                if (health) {
                  recordReleaseCall(health, released ? 'released' : 'refused')
                }
                if (released) {
                  if (health) clearSessionReleaseRefused(health, metricsSid)
                  if (finished || childAc.signal.aborted) return
                  releaseFalseCounts.delete(sessionId)
                  opts.onStatus(
                    `[runner:session] ${sessionId} released — aborting child`,
                  )
                  const bg = active.get(sessionId)?.liveBgTasks ?? 0
                  childAc.abort('idle-release')
                  if (turnInFlight || deferredHold || bg > 0) {
                    /* densable Oe released_true_mid_work */
                  }
                  return
                }
                if (health) markSessionReleaseRefused(health, metricsSid)
                if (finished || childAc.signal.aborted) return
                releasedAwaitingDeassign.delete(sessionId)
                if (initObserved) {
                  logDeclinedOrFailed(
                    `release declined (${kind === 'awaiting-action' ? 'queued event behind the parked prompt' : 'pending user event'}) ${standingWhile()}`,
                    `retrying ${whenLabel()}`,
                  )
                  return
                }
                const n = (releaseFalseCounts.get(sessionId) ?? 0) + 1
                releaseFalseCounts.set(sessionId, n)
                if (n >= 3) {
                  releaseFalseCounts.delete(sessionId)
                  opts.onStatus(
                    `[runner:session] ${sessionId} released=false ${n}x — aborting as backstop`,
                  )
                  childAc.abort()
                  return
                }
                if (kind === 'awaiting-action') {
                  logDeclinedOrFailed(
                    'released=false while parked at prompt (queued event behind prompt)',
                    're-arming',
                  )
                  return
                }
                opts.onStatus(
                  `[runner:session] ${sessionId} released=false (pending user event) — keeping session${turnInFlight || deferredHold ? '' : ', re-arming'}`,
                )
                if (!turnInFlight && !deferredHold) armIdleClock(kind)
              })
              .catch(err => {
                if (health) recordReleaseCall(health, 'error')
                releasedAwaitingDeassign.delete(sessionId)
                releaseFailStreak++
                const streakNote =
                  releaseFailStreak > 1
                    ? ` (${releaseFailStreak} failures in a row)`
                    : ''
                logDeclinedOrFailed(
                  `releaseSession failed: ${errMsg(err)}${streakNote}`,
                  `retrying ${whenLabel()}`,
                )
              })
          }
          if (kind === 'startup') {
            startupDeadlineMs = Date.now() + baseMs
          }
          idleTimer = setTimeout(fireIdleRelease, baseMs, false)
        }

        const maybeReleaseAfterRetireWithBg = (): void => {
          if (finished || childAc.signal.aborted || !deferredHold) return
          const bg = active.get(sessionId)?.liveBgTasks ?? 0
          if (bg === 0) {
            opts.onStatus(
              `[runner:session] ${sessionId} ${standingWhy()} with only perpetual monitor task(s) / a scheduled wakeup holding the turn — releasing now`,
            )
            deferredHold = false
            clearRetireBg()
            armIdleClock('turn-end')
            return
          }
          if (retireBgTimer !== undefined) return
          opts.onStatus(
            `[runner:session] ${sessionId} ${standingWhy()} with ${bg} background task(s) live — allowing ${formatDelayMs(retireDeferredGraceMs)} to finish before releasing`,
          )
          retireBgTimer = setTimeout(() => {
            retireBgTimer = undefined
            if (finished || childAc.signal.aborted || !deferredHold) return
            const still = active.get(sessionId)?.liveBgTasks ?? 0
            opts.onStatus(
              still === 0
                ? `[runner:session] ${sessionId} background work finished during the ${standingGrace()}; only perpetual monitor task(s) / a scheduled wakeup still hold the turn — releasing now`
                : `[runner:session] ${sessionId} ${still} background task(s) still live after the ${standingGrace()} — releasing anyway (a parked session beats a lost worker)`,
            )
            deferredHold = false
            armIdleClock('turn-end')
          }, retireDeferredGraceMs)
        }

        const requestStandingRelease = (
          kind: 'retire' | 'shutdown' | 'max-age',
        ): void => {
          if (finished || childAc.signal.aborted) return
          if (retiringThis) {
            opts.onDebug(
              `[runner:session] ${sessionId} ${kind} release request adds nothing to the standing ${standingRelease} request — ignored`,
            )
            return
          }
          retiringThis = true
          standingRelease = kind
          initObserved = true
          if (lastIdleKind === undefined) {
            if (deferredHold && !turnInFlight) {
              maybeReleaseAfterRetireWithBg()
              return
            }
            opts.onStatus(
              `[runner:session] ${sessionId} ${standingWhy()} ${turnInFlight ? 'mid-turn — releasing as soon as the current turn finishes' : 'before the child reported an idle state — releasing on its first idle transition'}`,
            )
            return
          }
          opts.onStatus(
            `[runner:session] ${sessionId} ${standingWhy()} while idle — releasing now`,
          )
          armIdleClock(lastIdleKind)
        }

        const releaseForRetire = (): void => requestStandingRelease('retire')
        const releaseForShutdown = (): void =>
          requestStandingRelease('shutdown')

        const onSessionActivity = (
          kind: SessionActivityKind,
          snap?: BgTaskSnapshot & { childAlive?: boolean },
        ): void => {
          if (kind === 'startup') {
            armIdleClock('startup', snap)
            return
          }
          if (retiringThis && kind === 'activity') {
            /* still track activity */
          }
          armIdleClock(kind, snap)
        }

        const task = handlePromise
          .then(handle =>
            handle(
              sessionId,
              {
                apiClient: api,
                getRunnerToken: () => opts.tokenState.runnerToken,
                baseDir,
                execPath: exec.execPath,
                execArgs: exec.execArgs,
                capacity: opts.capacity,
                healthPort: health?.listeningOn ?? opts.healthPort,
                clientPlatform,
                onDebug: opts.onDebug,
                onStatus: opts.onStatus,
                skipSpawn: opts.skipSessionSpawn === true,
                gitSshRewriteHosts: opts.gitSshRewriteHosts,
                gitHostRewrites: opts.gitHostRewrites,
                repositoryFolders: opts.repositoryFolders,
                pushOutcomeOnRelease: opts.pushOutcomeOnRelease,
                postSessionHookTimeoutMs,
                checkoutHookTimeoutMs: resolveCheckoutHookTimeoutMs(),
                startupTimeoutMs,
                onSessionActivity,
                onMaxLifetimeDeadline: () => requestStandingRelease('max-age'),
                managedSettings: opts.managedSettings,
                hideTokenFromSandbox: opts.hideTokenFromSandbox,
                nestedModelAccess: opts.nestedModelAccess,
                nestedModelAllow: opts.nestedModelAllow,
                onInitStepDuration: health
                  ? (step, durationSec) =>
                      observeInitStepDuration(health, step, durationSec)
                  : undefined,
                onTurnApiError: health
                  ? errorKind => recordTurnApiError(health, errorKind)
                  : undefined,
                onPreToolUseUnchecked: health
                  ? () => recordPreToolUseUncheckedCall(health)
                  : undefined,
                onChildSpawned: pid => {
                  activeChildPids.add(pid)
                },
                onChildExited: pid => {
                  activeChildPids.delete(pid)
                },
                onBgTaskLedger: n => {
                  const slot = active.get(sessionId)
                  if (slot) slot.liveBgTasks = n
                  drainNotify?.()
                },
                // densable 2.1.228 #7 `C` — bg-result follow-up hold keeps
                // deferredHold so retire/idle release does not fire mid-gap.
                // Release when follow-up is no longer busy, or childExited
                // (densable br). Do NOT require liveBgTasks===0 for busy=false:
                // a stale ledger after grace would stick deferredHold forever
                // while the follow-up is already idle. liveBgTasks still gates
                // retire via maybeReleaseAfterRetireWithBg separately.
                onBgResultFollowUpBusy: (busy, childExited) => {
                  if (busy) {
                    deferredHold = true
                    return
                  }
                  if (!deferredHold) return
                  // busy=false or childExited → clear; ignore stale ledger.
                  if (childExited === true || busy === false) {
                    deferredHold = false
                  }
                },
                onSessionTokenIssued: token => {
                  if (health && health.lockedAccountEmail === null) {
                    const email = extractSessionActorEmail(token)
                    if (email !== null) health.lockedAccountEmail = email
                  }
                },
                onChildLifecycle: health
                  ? state => {
                      const map =
                        state === 'spawned'
                          ? health.sessionsStarted
                          : state === 'completed'
                            ? health.sessionsCompleted
                            : state === 'failed'
                              ? health.sessionsFailed
                              : health.sessionsInterrupted
                      map.set(
                        clientPlatform,
                        (map.get(clientPlatform) ?? 0) + 1,
                      )
                    }
                  : undefined,
                onReadyIdle: (ready, isResumed = false) => {
                  const next = ready ? 'ready_idle' : 'starting'
                  if (
                    readyIdlePhase === 'over' ||
                    readyIdlePhase === next ||
                    finished ||
                    childAc.signal.aborted
                  ) {
                    return
                  }
                  setReadyIdlePhase(next)
                  if (lastIdleKind !== 'startup') return
                  const prevUseIdle = startupUsesIdleRelease
                  startupUsesIdleRelease =
                    ready && isResumed && canReleaseReadyIdleSooner()
                  if (startupUsesIdleRelease !== prevUseIdle) {
                    armIdleClock('startup')
                  }
                  opts.onStatus(
                    ready
                      ? `[runner:session] ${sessionId} child is ready and idle with nothing to run${idleTimer === undefined ? '' : `; ${startupUsesIdleRelease ? '--release-idle-session-min applies' : '--startup-timeout-min still applies'}: releases at ${new Date(startupDeadlineMs).toISOString()} unless input arrives`}`
                      : `[runner:session] ${sessionId} child is no longer idle: it started work or wrote a message`,
                  )
                },
                onInitPhase: ev => {
                  setReadyIdlePhase(ev.kind === 'start' ? 'starting' : 'over')
                  if (!health) return
                  switch (ev.kind) {
                    case 'start':
                      health.initializingSessions++
                      break
                    case 'end':
                      health.initializingSessions--
                      if (ev.durationSec !== undefined) {
                        observeInitDuration(
                          health.sessionInitDurations,
                          ev.durationSec,
                        )
                      }
                      break
                    case 'exit-before-init':
                      health.initializingSessions--
                      if (ev.failed) health.sessionInitErrors++
                      break
                  }
                },
                onSessionStartHookError: health
                  ? () => {
                      health.sessionStartHookErrors++
                    }
                  : undefined,
                hostConfigSnapshot: opts.hostConfigSnapshot,
                governedGitConfigSeed: opts.governedGitConfigSeed,
                anthropicGitProxyBaseUrl:
                  opts.anthropicGitProxyBaseUrl ??
                  (opts.useAnthropicGitProxy ? opts.apiUrl : undefined),
                gitProxyGlobalConfigPath: opts.gitProxyGlobalConfigPath,
                gitProxyGlobalConfigSnapshot: opts.gitProxyGlobalConfigSnapshot,
                gitProxyCredHelper: opts.gitProxyCredHelper,
                configureGitHookStubs: opts.configureGitHookStubs,
                configureGitSigningArtifacts: opts.configureGitSigningArtifacts,
                canonicalLocks: opts.canonicalLocks,
                confineRepoSettings: opts.confineRepoSettings,
                trustWorkspace: opts.trustWorkspace,
                removeSessionState: opts.removeSessionState,
                useAnthropicGh: opts.useAnthropicGh,
              },
              childAc.signal,
            ),
          )
          .then((result: HandleSessionResult) => {
            const {
              result: ht,
              failureReason,
              setupFailureKind,
              failureKind,
            } = result
            if (failureReason) {
              opts.onStatus(
                `Session ${sessionId} finished: ${ht} — reason: ${failureReason}`,
              )
            } else {
              opts.onStatus(`Session ${sessionId} finished: ${ht}`)
            }
            if (
              ht === 'failed' ||
              (ht === 'interrupted' && !childAc.signal.aborted)
            ) {
              const rawReason = failureReason ?? 'failed (no reason captured)'
              failureInFlight.add(sessionId)
              void api
                .reportSessionFailure(
                  opts.tokenState.runnerToken,
                  sessionId,
                  setupFailureKind === 'SETUP_FAILURE_KIND_SOURCE_REF_NOT_FOUND'
                    ? rawReason
                    : sanitizePermanentRefWording(rawReason),
                  setupFailureKind,
                  failureKind,
                )
                .then(rep => {
                  opts.onStatus(
                    `[runner:session] ${sessionId} failure reported · excluded_count=${rep.excluded_count} stuck=${rep.stuck}`,
                  )
                  if (rep.stuck) {
                    stuckSessions.add(sessionId)
                    opts.onStatus(
                      `[runner:session] ${sessionId} marked stuck — will not re-spawn on future polls`,
                    )
                  }
                })
                .catch(err => {
                  opts.onStatus(
                    `[runner:session] ${sessionId} reportSessionFailure failed: ${errMsg(err)} — marking stuck to bound respawn`,
                  )
                  stuckSessions.add(sessionId)
                })
                .finally(() => {
                  failureInFlight.delete(sessionId)
                })
            }
          })
          .catch(err => {
            opts.onStatus(`Session ${sessionId} handler threw: ${errMsg(err)}`)
          })
          .finally(() => {
            finished = true
            clearIdleTimer()
            clearDeferredRemind()
            clearRetireBg()
            // densable: ordered release path owns U/z cleanup after post-session settle
            if (!orderedReleaseInFlight.has(sessionId)) {
              releasedAwaitingDeassign.delete(sessionId)
              releaseFalseCounts.delete(sessionId)
            }
            if (health) {
              health.sessionIdle.delete(metricsSid)
              health.sessionClientPlatform.delete(metricsSid)
              clearChildMetricsForSession(health, metricsSid)
            }
            const wasAtCap = occupiedSlotCount() >= opts.capacity
            active.delete(sessionId)
            drainNotify?.()
            if (health) health.activeSessions = occupiedSlotCount()
            if (active.size === 0 && retiring) wakeQueue.wake('LOCAL')
            if (sseEnabled && wasAtCap) wakeQueue.wake('LOCAL')
          })

        active.set(sessionId, {
          task,
          controller: childAc,
          liveBgTasks: 0,
          turnInFlight: false,
          releaseForRetire,
          releaseForShutdown,
        })
        if (health) health.activeSessions = occupiedSlotCount()
      }

      if (exitOnAssignment && occupiedSlotCount() > 0)
        return 'assignment-blocked'

      successfulPolls++
      if (successfulPolls % HEALTH_LOG_EVERY_POLLS === 0) {
        const exp = decodeRunnerTokenExpirySeconds(opts.tokenState.runnerToken)
        const now = Date.now()
        const ago = now - pollStartedAt
        const ttl =
          exp !== null
            ? `${exp * 1000 - now < 0 ? '-' : ''}${formatDelayMs(Math.abs(exp * 1000 - now))}`
            : 'unknown'
        const locked =
          health?.lockedAccountEmail ?? (sawAnyAssignment ? 'yes' : 'no')
        opts.onStatus(
          `[runner:health] polling ok · ${occupiedSlotCount()}/${opts.capacity} slots · last_poll=${ago}ms ago · locked_account=${locked} · runner_token expires in ${ttl} · ${sessionsHandled} sessions handled`,
        )
      }

      const interval = opts.pollIntervalOverrideMs ?? derivePollInterval(lease)
      if (sseEnabled) {
        // densable `Be.atCapacity=U||d.size>=i.capacity` — refuse new work
        // (defer/retire) also parks the SSE wake so we don't chase assignments.
        wakeQueue.atCapacity = retiring || occupiedSlotCount() >= opts.capacity
        await wakeQueue.wait(interval, signal)
      } else {
        await sleepMs(interval, signal)
      }
    }
    return signal.aborted ? 'aborted' : 'drained'
  } finally {
    if (retireTimer !== undefined) {
      clearTimeout(retireTimer)
      retireTimer = undefined
    }
    if (deferCeilingTimer !== undefined) {
      clearTimeout(deferCeilingTimer)
      deferCeilingTimer = undefined
    }
    if (deferPostCeilingTimer !== undefined) {
      clearTimeout(deferPostCeilingTimer)
      deferPostCeilingTimer = undefined
    }
    if (deferShutdown !== undefined) {
      deferShutdown.signal.removeEventListener('abort', onDeferShutdownAbort)
      deferShutdown.onClosed?.()
    }
    sseHandle?.close()

    const drainTimeoutMs =
      opts.drainTimeoutMs ??
      computeShutdownBudgetSec(
        sessionStopGraceMs,
        postSessionHookTimeoutMs,
        0,
        opts.pushOutcomeOnRelease ? PUSH_OUTCOME_BUDGET_MS : 0,
      ) * 1000
    let heartbeatBusy = false
    const heartbeat = setInterval(() => {
      if (heartbeatBusy) return
      heartbeatBusy = true
      void api
        .pollWork(opts.tokenState.runnerToken, opts.runnerId, 0)
        .then(() => {
          if (health) health.lastPollAt = Date.now()
        })
        .catch(err => {
          if (health) health.pollErrors[classifyPollError(err)]++
          opts.onDebug(
            `[runner] shutdown: lease heartbeat failed (best-effort): ${err}`,
          )
        })
        .finally(() => {
          heartbeatBusy = false
        })
    }, opts.shutdownLeaseHeartbeatMs ?? SHUTDOWN_LEASE_HEARTBEAT_MS)

    try {
      if (drainWaitMs > 0 && signal.aborted) {
        const liveBg = (): number =>
          [...active.values()].reduce((a, s) => a + s.liveBgTasks, 0)
        const liveTurns = (): number =>
          [...active.values()].reduce((a, s) => a + (s.turnInFlight ? 1 : 0), 0)
        const busy = (): boolean => liveBg() > 0 || liveTurns() > 0
        if (busy()) {
          opts.onStatus(
            `[runner] drain-wait: ${liveTurns()} turn(s) in flight, ${liveBg()} background task(s) live across ${active.size} session(s) — waiting up to ${drainWaitMs / 1000}s before stopping session(s)`,
          )
          await new Promise<void>(resolve => {
            const done = (): void => {
              drainNotify = undefined
              resolve()
            }
            const t = setTimeout(done, drainWaitMs)
            drainNotify = () => {
              if (!busy()) {
                clearTimeout(t)
                done()
              }
            }
          })
          opts.onStatus(
            !busy()
              ? '[runner] drain-wait: in-flight work finished — stopping session(s)'
              : `[runner] drain-wait: timed out with ${liveTurns()} turn(s) in flight, ${liveBg()} task(s) still live — stopping session(s)`,
          )
        }
      }
      for (const { controller } of active.values()) controller.abort()
      if (active.size > 0) {
        opts.onStatus(`Draining ${active.size} active session(s)...`)
        try {
          await withTimeoutMs(
            Promise.allSettled([...active.values()].map(s => s.task)),
            drainTimeoutMs,
            '[runner:stuck] drain',
          )
          opts.onStatus('Drain complete')
        } catch {
          opts.onStatus(
            `[runner] shutdown exceeded ${drainTimeoutMs}ms (session-stop-grace + post-session-hook-timeout${opts.pushOutcomeOnRelease ? ' + push-on-release window' : ''} + ${SHUTDOWN_BUDGET_PAD_MS / 1000}s); force-exiting. The post-session hook had its full budget; post-hook cleanup may have been cut short. ${active.size} session(s) still active.`,
          )
          await opts.flushLogSink?.()
          process.exit(1)
        }
      }
      if (orderedReleaseInFlight.size > 0) {
        opts.onStatus(
          `[runner] shutdown: waiting for ${orderedReleaseInFlight.size} in-flight session release(s) to settle before deregistering`,
        )
        try {
          await withTimeoutMs(
            Promise.allSettled([...orderedReleaseInFlight.values()]),
            RELEASE_IN_FLIGHT_SHUTDOWN_PAD_MS,
            '[runner:exit] release settle',
          )
        } catch {
          opts.onStatus(
            `[runner] shutdown: ${orderedReleaseInFlight.size} session release(s) did not settle within ${RELEASE_IN_FLIGHT_SHUTDOWN_PAD_MS / 1000}s — deregistering anyway (those sessions are requeued rather than parked)`,
          )
        }
      }
    } finally {
      clearInterval(heartbeat)
      uninstallFatalTeardown()
    }

    let deregistered = false
    await withTimeoutMs(
      api
        .deregisterRunner(opts.tokenState.runnerToken)
        .then(() => {
          if (!deregistered) {
            deregistered = true
            opts.onStatus('[runner:exit] Deregistered — sessions requeued')
          }
        })
        .catch(err => {
          opts.onDebug(
            `[runner:exit] deregisterRunner failed (best-effort): ${err}`,
          )
        }),
      5000,
      '[runner:exit] deregister',
    ).catch(() => {
      opts.onDebug(
        '[runner:exit] deregisterRunner timed out (best-effort) — lease expiry will requeue',
      )
    })
  }
}

// ── main (azv) ─────────────────────────────────────────────────────────────

export type SelfHostedRunnerMainDeps = {
  apiFactory?: typeof createSelfHostedRunnerApi
  /** inject for tests */
  resolveSecret?: typeof resolveEnvironmentSecret
  sleep?: typeof sleepMs
  now?: () => number
  hostname?: () => string
  /** when false, skip entering poll loop after register (tests) */
  enterPollLoop?: boolean
  exitOnAssignment?: boolean
}

/**
 * densable `azv` / `selfHostedRunnerMain`.
 * Lands: help, parseArgs, secret, logging, register, health HTTP, poll + SSE.
 * aWd/bjv/outcome + full Ane (VE_/KE_) + kjv confine + D trust seed + full xBh drain/retire wired.
 */
/**
 * Official 2.1.328 (#634) `Qs` / `Vw` / `jw` / `zw` / `Np`:
 * When startup fails AFTER `registerRunner` has already succeeded, report the
 * startup failure against any session already assigned to an on-demand runner
 * (`mayHoldSession`) and deregister with an explicit reason instead of leaving
 * a dead runner on the server until lease expiry.
 */
export type StartupFatalCode =
  | 'gitconfig_wipe_failed'
  | 'configure_git_failed'
  | 'git_proxy_setup_failed'
  | 'git_startup_check_failed'
  | 'startup_failed'

export const STARTUP_FAILURE_DEREGISTER_REASONS: Record<
  StartupFatalCode,
  string
> = {
  gitconfig_wipe_failed: 'startup_git_proxy_setup_failed',
  git_proxy_setup_failed: 'startup_git_proxy_setup_failed',
  configure_git_failed: 'startup_configure_git_failed',
  git_startup_check_failed: 'startup_configure_git_failed',
  startup_failed: 'startup_failed',
}

export class StartupFatalError extends Error {
  readonly code: StartupFatalCode
  constructor(code: StartupFatalCode, message: string) {
    super(message)
    this.code = code
    this.name = 'StartupFatalError'
  }
}

export type RegisteredRunnerStartupHandle = {
  apiClient: SelfHostedRunnerApi
  runnerId: string
  getRunnerToken: () => string
  mayHoldSession: boolean
  stopRequested: () => boolean
  abort: () => void
  onStatus: (msg: string) => void
  onDebug: (msg: string) => void
  reportTimeoutMs?: number
  deregisterTimeoutMs?: number
  settleDelayMs?: number
}

const POST_REGISTER_REPORT_TIMEOUT_MS = 4_000
const POST_REGISTER_DEREGISTER_TIMEOUT_MS = 5_000

async function reportStartupFailureForAssignedSessions(
  handle: RegisteredRunnerStartupHandle,
  code: StartupFatalCode,
  signal: AbortSignal,
): Promise<void> {
  const poll = await handle.apiClient.pollWork(
    handle.getRunnerToken(),
    handle.runnerId,
    0,
    signal,
  )
  if (poll.lease_expires_at === undefined) {
    throw new Error('PollWork: the answer has no lease_expires_at')
  }
  for (const sessionId of poll.assignment_ids) {
    signal.throwIfAborted()
    const res = await handle.apiClient.reportSessionFailure(
      handle.getRunnerToken(),
      sessionId,
      `runner startup failed (${code}); the last [runner:fatal] line in that runner's log says why`,
    )
    signal.throwIfAborted()
    if (typeof res.stuck !== 'boolean') {
      throw new Error('ReportSessionFailure: the answer has no stuck field')
    }
    handle.onStatus(
      `[runner:exit] Reported this startup failure for session ${sessionId}; the server ${
        res.stuck
          ? 'will not offer it to another runner until an environment admin retries it'
          : 'may retry it on another runner'
      }`,
    )
  }
}

export async function reportAndDeregisterOnPostRegisterFailure(
  err: unknown,
  handle: RegisteredRunnerStartupHandle,
): Promise<{ reported: boolean; deregistered: boolean; reason?: string }> {
  handle.abort()
  const code: StartupFatalCode =
    err instanceof StartupFatalError ? err.code : 'startup_failed'
  const detail =
    err instanceof StartupFatalError
      ? err.message
      : `unexpected startup failure: ${redactLogText(
          err instanceof Error && err.stack ? err.stack : errMsg(err),
        )}. If it keeps happening, contact your Anthropic account team and include this line.`
  handle.onStatus(`[runner:fatal] ${detail} (startup_fatal:${code})`)

  const settleDelayMs = handle.settleDelayMs ?? 100
  if (settleDelayMs > 0) {
    await new Promise(resolve => setTimeout(resolve, settleDelayMs))
  }

  const stopping = handle.stopRequested()
  let reported = false
  if (handle.mayHoldSession && stopping) {
    handle.onStatus(
      '[runner:exit] Not reporting this startup failure against the session: a shutdown signal had arrived, so a stop may be what failed the step',
    )
  } else if (handle.mayHoldSession) {
    const reportAc = new AbortController()
    const reportTimeoutMs =
      handle.reportTimeoutMs ?? POST_REGISTER_REPORT_TIMEOUT_MS
    try {
      await withTimeoutMs(
        reportStartupFailureForAssignedSessions(handle, code, reportAc.signal),
        reportTimeoutMs,
        '[runner:exit] report',
      )
      reported = true
    } catch (reportErr) {
      const timedOut =
        reportErr instanceof Error && reportErr.message.includes('timed out')
      handle.onStatus(
        `[runner:exit] Could not confirm that the server recorded this startup failure (${
          timedOut
            ? `no answer within ${reportTimeoutMs / 1000} s`
            : redactLogText(errMsg(reportErr))
        }), so this runner exits without deregistering; after its lease expires the server removes it and takes back any session it holds`,
      )
      return { reported: false, deregistered: false }
    } finally {
      reportAc.abort()
    }
  }

  const reason = stopping
    ? 'shutdown_signal'
    : STARTUP_FAILURE_DEREGISTER_REASONS[code]
  const deregTimeoutMs =
    handle.deregisterTimeoutMs ?? POST_REGISTER_DEREGISTER_TIMEOUT_MS
  try {
    await withTimeoutMs(
      handle.apiClient.deregisterRunner(handle.getRunnerToken(), { reason }),
      deregTimeoutMs,
      '[runner:exit] deregister',
    )
    handle.onStatus(
      `[runner:exit] Deregistered after startup failure (startup_fatal:${code})`,
    )
    return { reported, deregistered: true, reason }
  } catch (deregErr) {
    handle.onDebug(
      `[runner:exit] deregisterRunner failed (best-effort): ${errMsg(deregErr)}`,
    )
    handle.onStatus(
      `[runner:exit] Could not tell the server this runner is leaving (${redactLogText(errMsg(deregErr))}); after its lease expires the server removes it`,
    )
    return { reported, deregistered: false, reason }
  }
}

export async function selfHostedRunnerMain(
  argv: string[],
  deps: SelfHostedRunnerMainDeps = {},
): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(formatRootHelp())
    return
  }
  enableClosesAfterServerError()

  let args: RootRunnerArgs
  let secret: string
  let proxyAuth: ProxyAuthorizationConfig | undefined
  try {
    args = parseRootArgs(argv)
    // densable 2.1.238 N4y — validate proxy-authorization flags/env (+ HTTPS_PROXY) at startup
    proxyAuth = resolveProxyAuthorizationConfig({
      command: args.proxyAuthorizationCommand,
      file: args.proxyAuthorizationFile,
    })
    // densable 2.1.229 n_g — Windows requires explicit base-dir (no /workspace default)
    assertWindowsBaseDirSource(args.baseDirSource)
    secret = await (deps.resolveSecret ?? resolveEnvironmentSecret)(args)
    // densable 2.1.225 izh — fail early if baseDir is not writable (NFS/CSI)
    await ensureBaseDirWritable(args.baseDir)
  } catch (q) {
    console.error(
      `error: ${errMsg(q)}\n\nRun 'claude self-hosted-runner --help' for usage.`,
    )
    process.exit(2)
  }

  const debugEnabled = args.logLevel === 'debug'
  const ts = () => new Date().toISOString()
  let logStream: WriteStream | undefined
  if (args.logFile) {
    logStream = createWriteStream(args.logFile, { flags: 'a', mode: 0o600 })
    logStream.on('open', fd => {
      fchmod(fd, 0o600, () => {})
    })
    logStream.on('error', q => {
      console.error(
        `${ts()} [runner:warn] log-file write failed (${errMsg(q)}); continuing stdout-only`,
      )
      logStream = undefined
    })
  }
  const writeLogFile = (q: string): void => {
    logStream?.write(`${q}\n`)
  }
  const flushLog = async (): Promise<void> => {
    if (!logStream) return
    const q = logStream
    logStream = undefined
    await withTimeoutMs(
      new Promise<void>(Y => {
        q.end(() => Y())
      }),
      500,
      '[runner:exit] log-file flush',
    ).catch(() => {})
  }
  const logWriter =
    process.platform === 'win32'
      ? undefined
      : (await import('./nonBlockingLog.js')).createNonBlockingRunnerLogWriter({
          stamp: s => s,
        })
  const onDebug = (q: string): void => {
    if (!debugEnabled) return
    const Y = `${ts()} [DEBUG] ${redactLogText(q)}`
    if (logWriter) logWriter.write('stderr', Y)
    else console.error(Y)
    writeLogFile(Y)
  }
  const onStatus = (q: string): void => {
    const Y = `${ts()} [self-hosted-runner] ${redactLogText(q)}`
    if (logWriter) logWriter.write('stdout', Y)
    else console.log(Y)
    writeLogFile(Y)
  }

  if (process.env.SELF_HOSTED_RUNNER_SIGKILL_TIMEOUT_MS !== undefined) {
    onStatus(
      '[runner:fatal] SELF_HOSTED_RUNNER_SIGKILL_TIMEOUT_MS was renamed to SELF_HOSTED_RUNNER_SESSION_STOP_GRACE_MS. It controls how long to wait for the Claude process to exit cleanly after a session ends, before force-killing it. The post-session hook runs after this.',
    )
    await flushLog()
    process.exit(1)
  }

  for (const q of [
    'RUNNER_RELEASE_IDLE_SESSION_MIN',
    'SELF_HOSTED_RUNNER_RELEASE_IDLE_SESSION_MIN',
    'SELF_HOSTED_RUNNER_SESSION_IDLE_MIN',
    'SELF_HOSTED_RUNNER_SESSION_IDLE_SEC',
  ]) {
    if (process.env[q] !== undefined) {
      onStatus(
        `[runner:warn] ${q} is set but is not a setting this runner ` +
          'reads — it is being IGNORED. The session idle-release window ' +
          'is configured with --release-idle-session-min <minutes> (or env SELF_HOSTED_RUNNER_SESSION_IDLE_MS, in milliseconds).',
      )
    }
  }

  const stopGrace =
    readEnvMs('SELF_HOSTED_RUNNER_SESSION_STOP_GRACE_MS') ||
    DEFAULT_SESSION_STOP_GRACE_MS
  const postHook =
    readEnvMs('SELF_HOSTED_RUNNER_POST_SESSION_HOOK_TIMEOUT_MS') ||
    DEFAULT_POST_SESSION_HOOK_TIMEOUT_MS
  const budgetSec = computeShutdownBudgetSec(
    stopGrace,
    postHook,
    readDrainWaitMs(),
    args.pushOutcomeOnRelease ? PUSH_OUTCOME_BUDGET_MS : 0,
  )
  const budgetMsg = `[runner] This runner needs up to ${budgetSec}s to stop the Claude process and run the post-session hook on shutdown, and force-exits after ${budgetSec}s (a session release already in flight when shutdown begins can add up to ${RELEASE_IN_FLIGHT_SHUTDOWN_PAD_MS / 1000}s, normally well under 1s, before the runner deregisters).${args.pushOutcomeOnRelease ? ' With --push-outcome-on-release enabled, a slow push can hold its session for up to 15 minutes; give this runner at least 110 seconds to stop.' : ''} Configure your process supervisor's stop timeout to at least ${budgetSec}s (e.g. terminationGracePeriodSeconds on Kubernetes, stop_grace_period on Docker Compose, TimeoutStopSec on systemd, or your platform's equivalent).`
  onStatus(budgetMsg)

  // Official 2.1.345 (#370): warn when GIT_SSL_NO_VERIFY is set on the runner.
  const sslNoVerifyWarn = formatGitSslNoVerifyWarning(process.env)
  if (sslNoVerifyWarn) onStatus(sslNoVerifyWarn)

  // Official 2.1.345 (#261, #368): validate --hooks-dir at startup with 60s bound.
  const hooksDirEnv = process.env.SELF_HOSTED_RUNNER_HOOKS_DIR
  if (hooksDirEnv) {
    try {
      await validateHooksDirStartup(hooksDirEnv, onStatus)
    } catch (err) {
      if (err instanceof HooksDirProbeError) {
        onStatus(`[runner:fatal] ${err.message}`)
        await flushLog()
        process.exit(1)
      }
      throw err
    }
  }

  // Official 2.1.345 (#362): warn if --exec-path is missing or not executable.
  if (args.execPath) {
    await validateExecPathStartup(args.execPath, onStatus)
  }

  // densable azv: if no --exec-path, try hooks-dir/command before resolveExec
  let execPathArg = args.execPath
  if (!execPathArg && hooksDirEnv) {
    const { resolveHookPath } = await import('./sessionHooks.js')
    try {
      const commandHook = await resolveHookPath(hooksDirEnv, 'command', {
        onStatus,
      })
      if (commandHook) {
        execPathArg = commandHook
        onStatus(`[runner:hook] using command hook ${commandHook}`)
      }
    } catch (err) {
      if (err instanceof HooksDirProbeError) {
        onStatus(`[runner:fatal] ${err.message}`)
        await flushLog()
        process.exit(1)
      }
      throw err
    }
  }
  const { execPath, execArgs } = resolveExec(execPathArg)
  onStatus(
    `Connecting to ${args.apiUrl} (capacity=${args.capacity}, baseDir=${args.baseDir}, execPath=${[execPath, ...execArgs].join(' ')})`,
  )
  const capWarn = sessionBoundCapacityWarning(secret, args.capacity)
  if (capWarn !== null) onStatus(capWarn)

  // densable 2.1.238 F4y — loopback egress proxy minting Proxy-Authorization
  let egressProxy: EgressProxyHandle | undefined
  if (proxyAuth) {
    try {
      egressProxy = await enableEgressProxyAuth(proxyAuth, {
        onStatus,
        onDebug,
      })
      logEvent('self_hosted_egress_proxy_auth', {})
    } catch (ue) {
      logEvent('self_hosted_egress_proxy_auth', {
        listener_start_failed: true,
      })
      onStatus(
        `[runner:fatal] could not start the proxy-authorization listener: ${errMsg(ue)}`,
      )
      await flushLog()
      process.exit(1)
    }
  }

  if (args.repositoryFolders && args.repositoryFolders.length > 0) {
    try {
      await validateRepositoryFolderSpecs(args.repositoryFolders, {
        capacity: args.capacity,
        baseDir: args.baseDir,
        homeDir: homedir(),
      })
    } catch (err) {
      onStatus(`[runner:fatal] ${errMsg(err)}`)
      await flushLog()
      process.exit(1)
    }
  }

  // densable azv git-proxy/configure order:
  // 1) early CLI flag validation for git proxy (before registration).
  // Actual git wipe, --configure-git, and --use-anthropic-git-proxy setup run
  // AFTER registration so failures report/deregister cleanly (#634).
  let gitProxyGlobalConfigPath: string | undefined
  let gitProxyGlobalConfigSnapshot: string | undefined
  let gitProxyCredHelper: { path: string; content: string } | undefined
  let configureGitHookStubs: GitArtifactFile[] | undefined
  let configureGitSigningArtifacts: GitArtifactFile[] | undefined

  if (args.useAnthropicGitProxy) {
    if (args.capacity > 1) {
      onStatus(
        '[runner:fatal] --use-anthropic-git-proxy requires --capacity 1 (the proxy URL is per-session and linked worktrees share origin). Omit --use-anthropic-git-proxy or set --capacity 1.',
      )
      await flushLog()
      process.exit(1)
    }
    if (
      process.env.CLAUDE_RUNNER_TRUST_CANONICAL_PREWARM &&
      (readEnvMs('SELF_HOSTED_RUNNER_DRAIN_GRACE_MS') ?? 0) > 0
    ) {
      onStatus(
        "[runner:fatal] CLAUDE_RUNNER_TRUST_CANONICAL_PREWARM requires --drain-grace-sec 0 (one-shot). With drain-grace > 0 a second session could reuse this VM after the first's child wrote to the canonical .git/, and the skip would bypass the cross-session-isolation sanitize for an untrusted canonical. Unset the env var or set --drain-grace-sec 0.",
      )
      await flushLog()
      process.exit(1)
    }
    gitProxyGlobalConfigPath =
      process.env.GIT_CONFIG_GLOBAL || join(homedir(), '.gitconfig')
  }

  let hostReports: RunnerHostPosture = {}
  const apiFactory = deps.apiFactory ?? createSelfHostedRunnerApi
  const api = apiFactory({
    baseUrl: args.apiUrl,
    poolSecret: secret,
    onDebug,
    hostReports: () => hostReports,
  })
  const clientLabel = args.clientLabel ?? (deps.hostname ?? hostname)()
  if (args.lockToAccountId) {
    onStatus(`Registering locked to account: ${args.lockToAccountId}`)
  }

  let runnerId: string
  let runnerToken: string
  const isWorkOrderRunner = extractSpawnSessionId(secret) !== null
  try {
    // Official 2.1.345 (#364, #372): on-demand runners with a work order keep
    // retrying registration on transient failures and do NOT start /healthz
    // until registration succeeds (give liveness probes >= 2 minutes).
    const reg = await registerRunnerWithWorkOrderRetry({
      isWorkOrder: isWorkOrderRunner,
      register: () => api.registerRunner(clientLabel, args.lockToAccountId),
      onStatus,
      initialDelayMs: 1000,
      maxDelayMs: 16_000,
      maxAttemptsNonWorkOrder: 5,
    })
    if (!reg) {
      await flushLog()
      process.exit(1)
    }
    runnerId = String(reg.runner_id)
    runnerToken = String((reg as { runner_token?: string }).runner_token ?? '')
    if (!runnerToken) {
      onStatus('[runner:fatal] RegisterRunner response missing runner_token')
      await flushLog()
      process.exit(1)
    }
  } catch (q) {
    const Y = errMsg(q)
    const refusal = formatRegisterRunnerRefusal(q, secret)
    if (refusal !== null) {
      onStatus(`[runner:fatal] ${refusal.line}`)
    } else if (
      q instanceof Error &&
      'isSelfHostedDisabledByOrg' in q &&
      (q as { isSelfHostedDisabledByOrg?: boolean })
        .isSelfHostedDisabledByOrg === true
    ) {
      onStatus(
        `[runner:fatal] RegisterRunner refused because self-hosted environments are not enabled for this organization. Usually the 'Allow self-hosted environments' setting on the Cloud environments admin page (claude.ai/admin-settings/cloud-environments) is off, and an organization Owner can turn it on. Self-hosted environments also need a Team or Enterprise plan, and the setting usually applies within a few minutes. If this message still appears after that, contact your Anthropic account team. The environment secret was accepted, so do not rotate it. (${Y})`,
      )
    } else if (isAuthFailure(q)) {
      onStatus(
        `[runner:fatal] RegisterRunner auth failed — environment secret invalid or revoked. Check --environment-secret-file or SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET. (${Y})`,
      )
    } else {
      onStatus(`[runner:fatal] RegisterRunner failed: ${Y}`)
    }
    await flushLog()
    process.exit(refusal?.exitCode ?? 1)
  }
  onStatus(`Registered: runner_id=${runnerId}`)

  const healthState = createRunnerHealthState({
    runnerId,
    version: resolveRunnerVersion(),
    clientLabel,
    capacity: args.capacity,
  })
  if (!isWorkOrderRunner) {
    setEnvironmentSecretExpiration(
      healthState,
      decodeRunnerTokenExpirySeconds(secret) ?? null,
    )
  }
  const secretRotator = createEnvironmentSecretRotator({
    initialSecret: secret,
    secretFile: args.poolSecretFile,
    onRotated: nextSecret => {
      api.setPoolSecret?.(nextSecret)
      if (!isWorkOrderRunner) {
        setEnvironmentSecretExpiration(
          healthState,
          decodeRunnerTokenExpirySeconds(nextSecret) ?? null,
        )
      }
    },
    onStatus,
  })
  const healthServer =
    args.healthPort > 0
      ? startHealthServer(args.healthPort, healthState, onStatus)
      : undefined

  if (deps.enterPollLoop === false) {
    healthServer?.close()
    if (egressProxy) {
      await withTimeoutMs(
        egressProxy.close(),
        2000,
        '[runner:exit] egress proxy close',
      ).catch(() => {})
    }
    await flushLog()
    return
  }

  const ac = new AbortController()
  // densable 2.1.238 — separate defer abort (M) from drain abort (L/ac)
  const deferAc = new AbortController()
  const deferMaxMs = readDeferShutdownMaxMs()
  /** densable `D`: running | deferring | draining */
  let shutdownPhase: 'running' | 'deferring' | 'draining' = 'running'
  /**
   * densable `F` — starts true; poll `finally` `onClosed` clears it so a
   * late SIGTERM cannot re-enter defer after the loop has exited.
   * `beginDrain` does **not** clear F (SEA Y() only sets D="draining").
   */
  let deferPathOpen = true

  const idleMs = readEnvMs('SELF_HOSTED_RUNNER_SESSION_IDLE_MS')
  const idleBit =
    idleMs > 0
      ? `each is released (parked, resumable) once its user has been idle ${formatDelayMs(idleMs)} (--release-idle-session-min)`
      : 'none is released early (--release-idle-session-min is not set)'
  // densable `h = Math.max(HMs(), LMs) + K7t` — post-ceiling grace shown in banner
  const deferPostCeilingMs =
    Math.max(readDrainWaitMs(), RETIRE_DEFERRED_GRACE_MS) +
    SHUTDOWN_BUDGET_PAD_MS
  const deferBanner =
    deferMaxMs > 0
      ? `[runner] --defer-shutdown-max-min is set (${formatDelayMs(deferMaxMs)}): the FIRST shutdown signal does not start that ${budgetSec}s budget — the runner stops taking work but keeps serving the attached sessions; ${idleBit}, and the runner exits as soon as it holds no session; ${formatDelayMs(deferMaxMs)} after the signal every remaining session is released at once and anything still attached ${formatDelayMs(deferPostCeilingMs)} later is drained. If your supervisor's stop timeout ends first, every still-attached session is killed WITHOUT its post-session hook or deregister and is requeued to another runner about a minute later. Size the stop timeout to at least ${Math.ceil((deferMaxMs + deferPostCeilingMs) / 1000) + budgetSec}s (M + post-ceiling grace + the budget above). A second signal drains immediately.`
      : undefined
  if (deferBanner !== undefined) onStatus(deferBanner)

  const beginDrain = (sig: string, via: 'signal' | 'loop' = 'signal'): void => {
    if (shutdownPhase === 'draining') {
      const still = getPostSessionHookInFlightCount()
      if (still > 0) {
        onStatus(
          `[runner] Forced shutdown with ${still} post-session hook(s) still running — they continue in their own process group, but their output is no longer captured and the runner's timeout budget no longer applies.`,
        )
      } else {
        onStatus('Forced shutdown')
      }
      void flushLog().finally(() => process.exit(1))
      return
    }
    shutdownPhase = 'draining'
    onStatus(
      via === 'signal'
        ? `Received shutdown signal, draining active sessions... ${formatShutdownSignalContext(sig, healthState)}`
        : `[runner:shutdown] ${sig} — draining active sessions... ${formatShutdownSignalContext('no new signal', healthState)}`,
    )
    onStatus(budgetMsg)
    const running = getPostSessionHookInFlightCount()
    if (running > 0) {
      onStatus(
        `[runner] ${running} post-session hook(s) still running — waiting for them within the budget above. Another SIGTERM force-exits the runner immediately; make sure your supervisor's stop timeout covers the full budget so hooks are not cut short.`,
      )
    }
    ac.abort()
  }

  /** densable `Q` — first signal may defer; else drain */
  const onSignal = (sig: string): void => {
    if (shutdownPhase === 'running' && deferMaxMs > 0 && deferPathOpen) {
      shutdownPhase = 'deferring'
      onStatus(
        `Received shutdown signal, deferring drain: refusing new work, serving the attached sessions until they are released or ${formatDelayMs(deferMaxMs)} passes; a second signal drains immediately ${formatShutdownSignalContext(sig, healthState)}`,
      )
      onStatus(budgetMsg)
      if (deferBanner !== undefined) onStatus(deferBanner)
      deferAc.abort(Date.now())
      return
    }
    beginDrain(sig, 'signal')
  }
  const onTerm = (): void => onSignal('SIGTERM')
  const onInt = (): void => onSignal('SIGINT')
  process.on('SIGTERM', onTerm)
  process.on('SIGINT', onInt)

  const tokenState = { runnerToken }
  // densable qUi — schedule runner_token refresh (Jjv label "runner")
  const runnerTokenRefresh = createRunnerTokenRefreshScheduler({
    getAccessToken: async () => {
      const res = await api.refreshToken(tokenState.runnerToken)
      return res.token
    },
    onRefresh: (_sessionId, token) => {
      tokenState.runnerToken = token
      onDebug('[runner:main] runner_token refreshed')
    },
    label: 'self-hosted-runner',
    onLog: (msg, meta) => {
      if (meta?.level === 'error') onStatus(msg)
      else onDebug(msg)
    },
  })
  runnerTokenRefresh.schedule(RUNNER_TOKEN_LABEL, runnerToken)

  // densable Q2h / eBh — startup snapshots passed into xBh → rBh
  // Official 2.1.328 (#634): if post-register startup fails before entering the
  // poll loop, report startup failure (for on-demand runners) and deregister
  // with an explicit reason.
  let hostConfigSnapshot: HostConfigSnapshot | undefined
  let governedGitConfigSeed: string | undefined
  let managedSettingsForPosture: {
    permissions?: { defaultMode?: unknown; disableAutoMode?: unknown } | null
    env?: Record<string, unknown> | null
    apiKeyHelper?: string | null
  } | null = null
  try {
    if (args.useAnthropicGitProxy) {
      gitProxyGlobalConfigPath =
        gitProxyGlobalConfigPath ||
        process.env.GIT_CONFIG_GLOBAL ||
        join(homedir(), '.gitconfig')
      try {
        const st = await lstat(gitProxyGlobalConfigPath).catch(() => undefined)
        if (st && (st.isCharacterDevice() || st.isBlockDevice())) {
          throw new StartupFatalError(
            'gitconfig_wipe_failed',
            `--use-anthropic-git-proxy requires a writable global git config, but GIT_CONFIG_GLOBAL resolves to ${gitProxyGlobalConfigPath} which is not a regular file. The proxy flag writes its credential helper there and restores it at each session start. Unset GIT_CONFIG_GLOBAL or point it at a regular file path.`,
          )
        }
        const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
        const homeGitconfigPath = join(homedir(), '.gitconfig')
        const xdgGitDirs = [join(xdg, 'git')]
        const runnerDir = join(args.baseDir, '.runner')
        onStatus(
          `[runner:git] --use-anthropic-git-proxy: wiping HOME-level git config (${gitProxyGlobalConfigPath}${
            st?.isDirectory() && gitProxyGlobalConfigPath !== homeGitconfigPath
              ? ' (a directory: left alone if it is not empty or holds one of the others, unless it lies in one of them)'
              : ''
          }, ${xdgGitDirs.join(', ')}, ${runnerDir}) for cross-session isolation. Operator-provisioned git config must live in system config (/etc/gitconfig) or via --configure-git; see "Git authentication" in the self-hosted runners guide.`,
        )
        const wipeOutcome = await wipeHomeGitConfigForProxy({
          globalCfgPath: gitProxyGlobalConfigPath,
          homeGitconfigPath,
          xdgGitDirs,
          runnerDir,
        })
        if (wipeOutcome === 'kept') {
          const origPath = gitProxyGlobalConfigPath
          let homeWriteErr: string | undefined
          try {
            await writeFile(homeGitconfigPath, '', { flag: 'wx' })
          } catch (writeErr) {
            homeWriteErr = errMsg(writeErr)
          }
          gitProxyGlobalConfigPath =
            homeWriteErr === undefined
              ? homeGitconfigPath
              : join(runnerDir, 'gitconfig')
          process.env.GIT_CONFIG_GLOBAL = gitProxyGlobalConfigPath
          onStatus(
            `[runner:warn] --use-anthropic-git-proxy: GIT_CONFIG_GLOBAL names ${origPath}, ${
              st?.isDirectory()
                ? 'which is a directory, not a git config file'
                : 'which would hold the places that the runner resets'
            }. The runner has not deleted it, unless it lies in one of the places that it resets. It ignores that value for itself and its sessions, and uses ${gitProxyGlobalConfigPath} as the global git config${
              homeWriteErr === undefined
                ? ''
                : ` (${homeGitconfigPath} could not be written: ${homeWriteErr})`
            }. Point GIT_CONFIG_GLOBAL at a file path${
              homeWriteErr === undefined
                ? ', or unset it if HOME is set'
                : ' that can be written'
            }.`,
          )
        }
        await mkdir(dirname(gitProxyGlobalConfigPath), { recursive: true })
      } catch (err) {
        if (err instanceof StartupFatalError) throw err
        throw new StartupFatalError(
          'gitconfig_wipe_failed',
          `--use-anthropic-git-proxy failed: could not wipe and recreate the HOME-level git config: ${errMsg(err)}. Check that this account can delete and recreate that path, and that it is not a mount point.`,
        )
      }
    }

    if (args.configureGit) {
      try {
        await configureGitSigning({
          baseDir: args.baseDir,
          execPath,
          onStatus,
        })
        configureGitHookStubs = coauthorHookStubs(args.baseDir)
        configureGitSigningArtifacts = codeSignArtifacts(args.baseDir, execPath)
      } catch (err) {
        if (
          err instanceof GitConfigureCheckError ||
          err instanceof GitVersionTimeoutError ||
          err instanceof GitVersionFailedError
        ) {
          throw new StartupFatalError(
            'configure_git_failed',
            `--configure-git failed: ${errMsg(err)}.`,
          )
        }
        throw new StartupFatalError(
          'configure_git_failed',
          `--configure-git failed: ${errMsg(err)}. Check git is on PATH and ${gitProxyGlobalConfigPath ?? '~/.gitconfig'} is writable.`,
        )
      }
    }

    if (args.useAnthropicGitProxy) {
      try {
        await configureAnthropicGitProxy({
          apiBaseUrl: args.apiUrl,
          baseDir: args.baseDir,
          onStatus,
        })
        gitProxyGlobalConfigSnapshot = await readFile(
          gitProxyGlobalConfigPath!,
          'utf-8',
        ).catch(() => '')
        gitProxyCredHelper = {
          path: gitProxyCredHelperPath(args.baseDir),
          content: GIT_PROXY_CRED_HELPER_CONTENT,
        }
      } catch (err) {
        throw new StartupFatalError(
          'git_proxy_setup_failed',
          `--use-anthropic-git-proxy failed: ${errMsg(err)}. Check git is on PATH and ${gitProxyGlobalConfigPath} is writable.`,
        )
      }
    }

    // Official 2.1.354 (#142): probe `git --version` at startup with clear
    // distinction between missing git, malformed config/wrapper, and hangs.
    const gitStartupProbe = await checkGitForStartup()
    if (!gitStartupProbe.ok) {
      throw new StartupFatalError(
        'git_startup_check_failed',
        `git startup check failed: ${gitStartupProbe.reason}`,
      )
    }

    validateNestedModelAccessConfig({
      nestedModelAccess: Boolean(args.nestedModelAccess),
      nestedModelAllow: args.nestedModelAllow,
      useAnthropicGitProxy: args.useAnthropicGitProxy,
      proxyAuthorizationCommand: args.proxyAuthorizationCommand,
      proxyAuthorizationFile: args.proxyAuthorizationFile,
    })

    hostConfigSnapshot = await snapshotHostConfig(onStatus)
    await validateManagedConfigForRunner(onStatus)
    // Official 2.1.328 (#549): warn once if host settings.json sets an ignored defaultMode.
    const ignoredDefaultModeWarning =
      formatIgnoredHostDefaultModeWarning(hostConfigSnapshot)
    if (ignoredDefaultModeWarning) {
      onStatus(ignoredDefaultModeWarning)
    }
    // Official 2.1.337 (#400): report host posture (third_party_provider,
    // host_default_mode, managed_disables_auto_mode) on /v1/code/sessions/:id/remote.
    try {
      const { getSettingsForSource } = await import(
        '../utils/settings/settings.js'
      )
      managedSettingsForPosture = getSettingsForSource('policySettings') ?? null
    } catch {
      managedSettingsForPosture = null
    }
    hostReports = buildRunnerHostPosture(
      hostConfigSnapshot,
      managedSettingsForPosture,
    )
    governedGitConfigSeed = await captureGovernedGitConfigSeed(onDebug)
  } catch (startupErr) {
    await reportAndDeregisterOnPostRegisterFailure(startupErr, {
      apiClient: api,
      runnerId,
      getRunnerToken: () => tokenState.runnerToken,
      mayHoldSession: extractSpawnSessionId(secret) !== null,
      stopRequested: () => shutdownPhase !== 'running',
      abort: () => ac.abort(),
      onStatus,
      onDebug,
    })
    runnerTokenRefresh.cancelAll()
    healthServer?.close()
    if (egressProxy) {
      await withTimeoutMs(
        egressProxy.close(),
        2000,
        '[runner:exit] egress proxy close',
      ).catch(() => {})
    }
    process.removeListener('SIGTERM', onTerm)
    process.removeListener('SIGINT', onInt)
    await flushLog()
    logWriter?.close()
    process.exit(1)
  }

  for (const line of formatBuiltInGhStartupLines(
    {
      flag: args.useAnthropicGh !== false,
      windows: process.platform === 'win32',
      capacity: args.capacity,
      standaloneProxy: Boolean(process.env.SELF_HOSTED_RUNNER_AGENT_PROXY_URL),
      childIsOwnBinary: !args.execPath,
      essentialTrafficOnly: isEnvTruthy(
        process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
      ),
      thirdPartyProvider: isThirdPartyProviderEnv(process.env),
      startedByClaudeCode: Boolean(process.env.CLAUDE_CODE_CHILD_SESSION),
    },
    args.useAnthropicGh === 'default',
  )) {
    onStatus(line)
  }

  try {
    const result = await runPollSkeleton(
      {
        apiClient: api,
        runnerId,
        tokenState,
        capacity: args.capacity,
        baseDir: args.baseDir,
        execPath,
        execArgs,
        healthPort: args.healthPort,
        apiUrl: args.apiUrl,
        healthState,
        gitSshRewriteHosts: args.gitSshRewriteHosts,
        gitHostRewrites: args.gitHostRewrites,
        repositoryFolders: args.repositoryFolders,
        pushOutcomeOnRelease: args.pushOutcomeOnRelease,
        trustWorkspace: args.trustWorkspace,
        removeSessionState: args.removeSessionState,
        confineRepoSettings: args.confineRepoSettings,
        useAnthropicGitProxy: args.useAnthropicGitProxy,
        useAnthropicGh: args.useAnthropicGh,
        managedSettings: managedSettingsForPosture,
        secretRotator,
        hideTokenFromSandbox: args.hideTokenFromSandbox,
        nestedModelAccess: args.nestedModelAccess,
        nestedModelAllow: args.nestedModelAllow,
        clientLabel,
        lockToAccountId: args.lockToAccountId,
        anthropicGitProxyBaseUrl: args.useAnthropicGitProxy
          ? args.apiUrl
          : undefined,
        gitProxyGlobalConfigPath,
        gitProxyGlobalConfigSnapshot,
        gitProxyCredHelper,
        configureGitHookStubs,
        configureGitSigningArtifacts,
        canonicalLocks: new Map(),
        debugTokenDir: args.debugTokenDir,
        hostConfigSnapshot,
        governedGitConfigSeed,
        runnerTokenRefresh,
        onStatus,
        onDebug,
        exitOnAssignment: deps.exitOnAssignment,
        // tests that set exitOnAssignment still skip real child spawn by default
        skipSessionSpawn: deps.exitOnAssignment === true,
        flushLogSink: flushLog,
        // densable always passes `te` (even maxMs=0); v5y no-ops the abort
        // listener when maxMs==0 but still fires `onClosed` in finally.
        deferShutdown: {
          signal: deferAc.signal,
          maxMs: deferMaxMs,
          requestDrain: reason => {
            if (shutdownPhase !== 'draining') {
              beginDrain(reason, 'loop')
            }
          },
          onClosed: () => {
            deferPathOpen = false
          },
        },
      },
      ac.signal,
    )
    // densable xBh finally already best-effort deregisters; exitOnAssignment
    // test path may leave early before that finally completes drain.
    if (result === 'assignment-blocked') {
      onStatus(
        '[runner:exit] assignment observed (test/exitOnAssignment) — exiting',
      )
      process.exitCode = 1
      return
    }
    if (result === 'auth-failed') {
      process.exitCode = 1
      return
    }
  } finally {
    runnerTokenRefresh.cancelAll()
    healthServer?.close()
    if (egressProxy) {
      await withTimeoutMs(
        egressProxy.close(),
        2000,
        '[runner:exit] egress proxy close',
      ).catch(() => {})
    }
    process.removeListener('SIGTERM', onTerm)
    process.removeListener('SIGINT', onInt)
    await flushLog()
    logWriter?.close()
  }
}

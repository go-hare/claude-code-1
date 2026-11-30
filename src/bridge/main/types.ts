import { checkGate_CACHED_OR_BLOCKING } from '../../services/analytics/growthbook.js'
import { getBootstrapArgs, getScriptPath } from '../../utils/cliLaunch.js'
import { errorMessage } from '../../utils/errors.js'
import { truncateToWidth } from '../../utils/format.js'
import { logError } from '../../utils/log.js'
import type { BridgeSessionSpawnOpts } from '../sessionRunner.js'
import type {
  BridgeConfig,
  SessionHandle,
  SessionSpawner,
  SpawnMode,
} from '../types.js'

export type BackoffConfig = {
  connInitialMs: number
  connCapMs: number
  connGiveUpMs: number
  generalInitialMs: number
  generalCapMs: number
  generalGiveUpMs: number
  /** SIGTERM→SIGKILL grace period on shutdown. Default 30s. */
  shutdownGraceMs?: number
  /** stopWorkWithRetry base delay (1s/2s/4s backoff). Default 1000ms. */
  stopWorkBaseDelayMs?: number
}

export const DEFAULT_BACKOFF: BackoffConfig = {
  connInitialMs: 2_000,
  connCapMs: 120_000, // 2 minutes
  connGiveUpMs: 600_000, // 10 minutes
  generalInitialMs: 500,
  generalCapMs: 30_000,
  generalGiveUpMs: 600_000, // 10 minutes
}

/** Status update interval for the live display (ms). */
export const STATUS_UPDATE_INTERVAL_MS = 1_000
export const SPAWN_SESSIONS_DEFAULT = 32
const TITLE_MAX_LEN = 80

/**
 * Official 2.1.328 #1613 (`chunk@315298418.js @64847, @92427, @148549`):
 * Extended bridge config fields carried across fast RC restarts (<60s / <15m).
 */
export type BridgeRestartConfig = BridgeConfig & {
  environmentRevivedAt?: number
  carriedSessionIds?: string[]
  initialSessionRequeues?: string[]
  initialSessionRequeuesPersistedAt?: number
  boundedResumeSessionIds?: string[]
  enqueuePointerWrite?: <T>(fn: () => Promise<T>) => Promise<T>
  /** Official 2.1.328 (`chunk@315298418.js @105160`): resolves shutdown cause (e.g. 'upgrade' | 'reload'). */
  awaitShutdownCause?: () => Promise<string | undefined> | string | undefined
}

export type WorktreeEntry = {
  worktreePath: string
  worktreeBranch?: string
  headCommit?: string
  gitRoot?: string
  hookBased?: boolean
}

export type ParsedArgs = {
  verbose: boolean
  sandbox: boolean
  debugFile?: string
  sessionTimeoutMs?: number
  permissionMode?: string
  chrome?: boolean
  name?: string
  /** Value passed to --spawn (if any); undefined if no --spawn flag was given. */
  spawnMode: SpawnMode | undefined
  /** Value passed to --capacity (if any); undefined if no --capacity flag was given. */
  capacity: number | undefined
  /** --[no-]create-session-in-dir override; undefined = use default (on). */
  createSessionInDir: boolean | undefined
  /** Resume an existing session instead of creating a new one. */
  sessionId?: string
  /** #1846: Settings file passed via `claude remote-control --settings <file>`. */
  settings?: string
  /** Resume the last session in this directory (reads bridge-pointer.json). */
  continueSession: boolean
  help: boolean
  error?: string
}

/**
 * Official 2.1.325 #2350 (`bLa = 4`, `SLa = 69`):
 * `claude remote-control` exits with status 4 when it stops by itself
 * (single-session runs still exit 0) and status 69 (`EX_UNAVAILABLE`) when it
 * cannot register, so a service manager (systemd/launchd) can restart it.
 */
export const BRIDGE_EXIT_CODE_SELF_STOP = 4
export const BRIDGE_EXIT_CODE_REGISTRATION_FAILED = 69

export function resolveBridgeExitCode(opts: {
  signalAborted: boolean
  spawnMode: string
  registrationFailed?: boolean
}): number {
  if (opts.registrationFailed) {
    return BRIDGE_EXIT_CODE_REGISTRATION_FAILED
  }
  if (!opts.signalAborted && opts.spawnMode !== 'single-session') {
    return BRIDGE_EXIT_CODE_SELF_STOP
  }
  return 0
}

/**
 * Thrown by runBridgeHeadless for configuration issues the supervisor should
 * NOT retry (trust not accepted, worktree unavailable, http-not-https). The
 * daemon worker catches this and exits with EXIT_CODE_PERMANENT so the
 * supervisor parks the worker instead of respawning it on backoff.
 */
export class BridgeHeadlessPermanentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BridgeHeadlessPermanentError'
  }
}

export type HeadlessBridgeOpts = {
  dir: string
  name?: string
  /** Optional parent session title when pre-creating a forked bridge session (#1601 / #1686). */
  forkFromTitle?: string
  spawnMode: 'same-dir' | 'worktree'
  capacity: number
  permissionMode?: string
  sandbox: boolean
  sessionTimeoutMs?: number
  createSessionOnStart: boolean
  getAccessToken: () => string | undefined
  onAuth401: (failedToken: string) => Promise<boolean>
  log: (s: string) => void
}

/**
 * GrowthBook gate for multi-session spawn modes (--spawn / --capacity / --create-session-in-dir).
 * Sibling of tengu_ccr_bridge_multi_environment (multiple envs per host:dir) —
 * this one enables multiple sessions per environment.
 * Rollout staged via targeting rules: ants first, then gradual external.
 *
 * Uses the blocking gate check so a stale disk-cache miss doesn't unfairly
 * deny access. The fast path (cache has true) is still instant; only the
 * cold-start path awaits the server fetch, and that fetch also seeds the
 * disk cache for next time.
 */
export async function isMultiSessionSpawnEnabled(): Promise<boolean> {
  return checkGate_CACHED_OR_BLOCKING('tengu_ccr_bridge_multi_session')
}

/**
 * Returns the threshold for detecting system sleep/wake in the poll loop.
 * Must exceed the max backoff cap — otherwise normal backoff delays trigger
 * false sleep detection (resetting the error budget indefinitely). Using
 * 2× the connection backoff cap, matching the pattern in WebSocketTransport
 * and replBridge.
 */
export function pollSleepDetectionThresholdMs(backoff: BackoffConfig): number {
  return backoff.connCapMs * 2
}

/**
 * Returns the args that must precede CLI flags when spawning a child claude
 * process. Delegates to the centralized cliLaunch module which handles
 * bundled-vs-script mode, execArgv sanitization, and the Bun execArgv leak
 * quirk. See anthropics/claude-code#28334.
 */
export function spawnScriptArgs(): string[] {
  const bootstrap = [...getBootstrapArgs()]
  const script = getScriptPath()
  if (script) bootstrap.push(script)
  return bootstrap
}

/** Attempt to spawn a session; returns error string if spawn throws. */
export function safeSpawn(
  spawner: SessionSpawner,
  opts: BridgeSessionSpawnOpts,
  dir: string,
): SessionHandle | string {
  try {
    return spawner.spawn(opts, dir)
  } catch (err) {
    const errMsg = errorMessage(err)
    logError(new Error(`Session spawn failed: ${errMsg}`))
    return errMsg
  }
}

/** Derive a session title from a user message: first line, truncated. */
export function deriveSessionTitle(text: string): string {
  // Collapse whitespace — newlines/tabs would break the single-line status display.
  const flat = text.replace(/\s+/g, ' ').trim()
  return truncateToWidth(flat, TITLE_MAX_LEN)
}

/**
 * One-shot fetch of a session's title via GET /v1/sessions/{id}.
 *
 * Uses `getBridgeSession` from createSession.ts (ccr-byoc headers + org UUID)
 * rather than the environments-level bridgeApi client, whose headers make the
 * Sessions API return 404. Returns undefined if the session has no title yet
 * or the fetch fails — the caller falls back to deriving a title from the
 * first user message.
 */
export async function fetchSessionTitle(
  compatSessionId: string,
  baseUrl: string,
): Promise<string | undefined> {
  const { getBridgeSession } = await import('../createSession.js')
  const session = await getBridgeSession(compatSessionId, { baseUrl })
  return session?.title || undefined
}

/**
 * BgWorker — manages a single background session's lifecycle.
 *
 * Upstream equivalent: class `zF` in the official 2.1.153 binary.
 *
 * Responsibilities:
 *   - Connects to PTY host socket via wirePty (frame protocol)
 *   - Manages attacher connections (FleetView attach)
 *   - Tracks DEC mode state for terminal restore on detach
 *   - Provides resizeForRepaint for triggering Ink redraws
 *   - Manages rendezvous socket for daemon ↔ CLI communication
 *   - Handles worker lifecycle: spawn → running → retiring → retired
 *   - Roster serialization for supervisor persistence
 *   - Adopt / claim / unverified static constructors
 */

import { createHash } from 'crypto'
import { Socket } from 'net'
import { join, resolve, dirname } from 'path'
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
  accessSync,
  unlinkSync,
  lstatSync,
  rmSync,
} from 'fs'
import {
  mkdir,
  unlink,
  readFile,
  writeFile,
  readdir,
  lstat,
  stat,
  access,
} from 'fs/promises'
import { homedir } from 'os'
import { randomBytes } from 'crypto'
import { spawn as nodeSpawn } from 'child_process'
import {
  createSleepAwareElapsedTracker,
  monotonicNowMs,
  type SleepAwareElapsedTracker,
} from '../utils/sleep.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import {
  getActiveSessionFromAls,
  getBootstrapSessionHost,
  HostSlot,
  runWithSession,
} from '../utils/sessionHost.js'
import { restrictedSpawnEnv } from '../utils/restricted.js'
import { isInBundledMode } from '../utils/bundledMode.js'
import {
  connectAuthenticatedPtyHost,
  encodeDataFrame,
  encodeCtrlFrame,
  createFrameParser,
  mintPtyAuthToken,
  DATA_FRAME,
  CTRL_FRAME,
  MAX_FRAME_SIZE,
  RING_BUFFER_SIZE,
  type Frame,
} from './ptyHost.js'
import {
  type BgJobState,
  readBgJobState,
  writeBgJobState,
  patchBgJobStateLocked,
  withOwnJobStateLock,
  getJobDirPath,
  isTerminalState,
  isEligibleForRetire,
  hasBlockingInFlight,
  RETIRE_DETRITUS_KINDS,
} from './jobState.js'
import { gt as semverGt } from '../utils/semver.js'
import { logForDebugging } from '../utils/debug.js'
import { logEvent } from '../services/analytics/index.js'
import {
  getHostProcessState,
  hostDeadKillDetail,
  isUnreapedHostDeadState,
} from './hostDeath.js'
import {
  applyExecEndpointStrip,
  applyHostManagedWorkerEnv,
  applyWorkerCredentialSwitchCleanup,
  applyWorkerProviderStrips,
  applyWorkerSessionStrips,
  isBgGatewayMarkEnabled,
  isShellExportedGatewayEnv,
} from './bgHostManagedEnv.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { getSettingsForSource } from '../utils/settings/settings.js'

function isNewerCliVersion(workerVer: string, hostVer: string): boolean {
  try {
    return semverGt(workerVer, hostVer)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Constants — official values from 2.1.153
// ---------------------------------------------------------------------------

/** Max data frame payload for writes to PTY (official: W__ - 1) */
const MAX_WRITE_PAYLOAD = MAX_FRAME_SIZE - 1

/** Connect retry backoff schedule (ms) — official B64 */
const CONNECT_BACKOFFS = [50, 100, 250, 500, 1000, 2000]

/** Max connect attempts before declaring host dead — official U64 */
const MAX_CONNECT_ATTEMPTS = 30

/** Reconnect attempts after unexpected disconnect — official KfO */
const RECONNECT_ATTEMPTS = 4

/** Drain timeout for slow PTY socket (ms) — official OfO */
const DRAIN_TIMEOUT_MS = 10_000

/** Backpressure limit (8 × MAX_FRAME_SIZE) — official F64 */
const BACKPRESSURE_LIMIT = 8 * MAX_FRAME_SIZE

/** Backpressure kill timeout (ms) — official TfO */
const BACKPRESSURE_KILL_MS = 50

/** Fast crash threshold (ms) — official a64 */
const FAST_CRASH_MS = 5_000

/** Max respawn attempts — official o64 */
const MAX_RESPAWN_ATTEMPTS = 20

/** Respawn backoff delay (ms) — official $fO */
const RESPAWN_BACKOFF_MS = 10_000

/** Ring buffer max string length — official EV_ (reused from ptyHost) */
const RING_MAX_BYTES = RING_BUFFER_SIZE

/** preInitErrorTail max chars — official s64 / Ae */
const PRE_INIT_ERROR_TAIL_MAX = 200

/**
 * Official 2.1.333 (#308) `ni` in `chunk-qfrts67j.js`: matches macOS TCC /
 * Privacy & Security folder refusal errors emitted during spare post-claim init.
 */
export const MACOS_SPARE_EPERM_RE =
  /\[bg-spare\] post-claim init failed: EPERM: .{0,300}?(?:, chdir '|\b(?:uv_cwd|getcwd)\b)/

/**
 * Official 2.1.333 (#308) `chunk-qfrts67j.js @67980`: build the macOS Privacy &
 * Security hint suffix when a spare worker fails pre-init with EPERM on cwd.
 */
export function formatMacOsPreInitPrivacyHint(opts: {
  exitCause: string | undefined
  preInitOutputText: string | undefined
  cwd: string
  platform?: NodeJS.Platform
}): string {
  const plat = opts.platform ?? process.platform
  if (
    opts.exitCause === 'spare_postclaim:EPERM' &&
    plat === 'darwin' &&
    opts.preInitOutputText !== undefined &&
    MACOS_SPARE_EPERM_RE.test(opts.preInitOutputText)
  ) {
    return ` — Check macOS Privacy & Security for this folder: ${opts.cwd}`
  }
  return ''
}

/** Official 2.1.333 (#308) `Dt` — max startup output characters logged to `daemon.log`. */
export const DAEMON_STARTUP_OUTPUT_MAX_CHARS = 2000

/**
 * Official 2.1.333 (#308) `chunk-w50001e3.js @55063`: format the `daemon.log`
 * settle line so start-up crashes on macOS and Linux surface the beginning of
 * the pre-init output alongside the crash detail.
 */
export function formatDaemonSettleLogLine(opts: {
  short: string
  outcome: string
  detail?: string
  preInitOutput?: string
  maxStartupChars?: number
}): string {
  const cap = opts.maxStartupChars ?? DAEMON_STARTUP_OUTPUT_MAX_CHARS
  const crashDetail =
    opts.outcome === 'crashed' && opts.detail
      ? opts.detail
          .replace(/; respawning$/, '')
          .replace(/\s*\n\s*/g, ' \u00b7 ')
      : ''
  const preInit = opts.preInitOutput
  let startupOutput = ''
  if (
    opts.outcome === 'crashed' &&
    preInit &&
    !opts.detail?.includes(preInit)
  ) {
    const normalized = preInit.replace(/\s+/g, ' ').trim()
    startupOutput =
      normalized.length > cap
        ? `${normalized.slice(0, cap - 1)}\u2026`
        : normalized
  }
  return `bg settled ${opts.short} (${opts.outcome})${crashDetail ? `: ${crashDetail}` : ''}${startupOutput ? ` \u00b7 start-up output: ${startupOutput}` : ''}`
}

/** cappedDispatch max string length — official t64 */
const CAPPED_DISPATCH_MAX_STR = 4096

/** Protocol version — official P5 */
export const PROTO_VERSION = 1

/** Min protocol version — official CV_ */
export const MIN_PROTO_VERSION = 1

/** Recent adopt grace (ms) — official AfO */
const RECENT_ADOPT_GRACE_MS = 120_000

/** Default retire grace (ms) — official Z3q */
export const RETIRE_GRACE_MS = 60_000

/** Retire grace for non-low-mem (ms) — official WmO */
export const RETIRE_GRACE_LONG_MS = 3_600_000

/** Official 2.1.345 (#241): retire grace while AgentView is open (4 hours). */
export const RETIRE_GRACE_AGENTS_VIEW_MS = 14_400_000

/** Official 2.1.345 (#150, #206): env var carrying SHA-256 of already-carried/executed prompts across respawn. */
export const CLAUDE_BG_CARRIED_PROMPTS_SHA256_ENV =
  'CLAUDE_BG_CARRIED_PROMPTS_SHA256'

/** Official 2.1.345 (#321): bounded max wait (ms) for turn-handoff hydration on long restarted sessions. */
export const TURN_HANDOFF_FLAG_WAIT_MAX_MS = 2_000

/**
 * Official 2.1.345 (#150, #206) — compute stable SHA-256 digest of carried
 * prompts so a restarted/respawned background session never replays its initial
 * prompt or an already-executed shell command.
 */
export function hashCarriedPrompts(prompts: readonly string[]): string {
  const normalized = prompts
    .map(p => p.trim())
    .filter(p => p.length > 0)
    .join('\0')
  return createHash('sha256').update(normalized).digest('hex')
}

/**
 * Official 2.1.345 (#150, #206) — check whether a respawned prompt or exec
 * command matches an already-carried/executed prompt hash or `parked_at_restart`
 * marker and must be suppressed.
 */
export function shouldSuppressReplayedRespawnPrompt(opts: {
  candidatePrompt?: string
  carriedPromptsSha256?: string
  parkedAtRestart?: boolean
  isExecMode?: boolean
  hasExecutedBefore?: boolean
}): { suppress: boolean; reason?: string } {
  if (opts.isExecMode && opts.hasExecutedBefore) {
    return { suppress: true, reason: 'exec_already_ran' }
  }
  if (opts.parkedAtRestart) {
    return { suppress: true, reason: 'parked_at_restart' }
  }
  if (
    opts.candidatePrompt &&
    opts.carriedPromptsSha256 &&
    hashCarriedPrompts([opts.candidatePrompt]) === opts.carriedPromptsSha256
  ) {
    return { suppress: true, reason: 'carried_prompts_sha256_match' }
  }
  return { suppress: false }
}

/**
 * Official 2.1.345 (#205) — build `cronCarryNote` carried across background
 * session restart/respawn so session crons are re-armed cleanly without
 * firing concurrently across multiple sessions.
 */
export type CarriedCronTaskSummary = {
  id: string
  cron: string
  prompt: string
  recurring?: boolean
}

export function formatCronCarryNote(
  tasks: readonly CarriedCronTaskSummary[],
): string | undefined {
  if (tasks.length === 0) return undefined
  const lines = tasks.map(
    t =>
      `- [${t.id}] (${t.cron}${t.recurring ? ', recurring' : ''}): ${t.prompt}`,
  )
  return `Carried scheduled tasks from before restart (${tasks.length}):\n${lines.join('\n')}`
}

const activeScheduledTaskLeases = new Map<
  string,
  { ownerSessionId: string; expiresAtMs: number }
>()

/**
 * Official 2.1.345 (#205) — deduplicate scheduled task execution across
 * concurrent sessions via a per-task/fire-bucket lease so a scheduled task
 * never fires in several sessions at once.
 */
function pruneExpiredScheduledTaskLeases(now: number): void {
  for (const [k, entry] of activeScheduledTaskLeases) {
    if (entry.expiresAtMs <= now) {
      activeScheduledTaskLeases.delete(k)
    }
  }
}

export function tryAcquireScheduledTaskLease(opts: {
  taskId: string
  fireBucket: string | number
  sessionId: string
  ttlMs?: number
  nowMs?: number
}): boolean {
  const now = opts.nowMs ?? Date.now()
  const ttl = opts.ttlMs ?? 60_000
  pruneExpiredScheduledTaskLeases(now)
  const key = `${opts.taskId}\0${opts.fireBucket}`
  const existing = activeScheduledTaskLeases.get(key)
  if (existing && existing.expiresAtMs > now) {
    return existing.ownerSessionId === opts.sessionId
  }
  activeScheduledTaskLeases.set(key, {
    ownerSessionId: opts.sessionId,
    expiresAtMs: now + ttl,
  })
  return true
}

export function releaseScheduledTaskLease(
  taskId: string,
  fireBucket: string | number,
  sessionId: string,
  nowMs?: number,
): void {
  const now = nowMs ?? Date.now()
  pruneExpiredScheduledTaskLeases(now)
  const key = `${taskId}\0${fireBucket}`
  const existing = activeScheduledTaskLeases.get(key)
  if (existing && existing.ownerSessionId === sessionId) {
    activeScheduledTaskLeases.delete(key)
  }
}

export function getActiveScheduledTaskLeaseCountForTests(): number {
  return activeScheduledTaskLeases.size
}

export function resetScheduledTaskLeasesForTests(): void {
  activeScheduledTaskLeases.clear()
}

/**
 * Official 2.1.345 (#207) — on macOS, detect when a background session's
 * login session / Keychain / network bootstrap was invalidated by macOS logout
 * so it is cleanly respawned when `claude agents` is next opened.
 */
export function detectMacOsLogoutTokenLost(opts: {
  platform?: NodeJS.Platform
  jobState?: {
    state?: string
    detail?: string
    needs?: string
    createdAt?: string
    updatedAt?: string
    darwinBootSessionId?: string
  }
  currentDarwinBootSessionId?: string
}): boolean {
  const platform = opts.platform ?? process.platform
  if (platform !== 'darwin') return false
  const st = opts.jobState
  if (!st) return false
  if (
    opts.currentDarwinBootSessionId &&
    st.darwinBootSessionId &&
    st.darwinBootSessionId !== opts.currentDarwinBootSessionId
  ) {
    return true
  }
  const text = `${st.detail ?? ''} ${st.needs ?? ''}`.toLowerCase()
  return (
    /keychain|securityd|errsecinteractionnotallowed|login session|bootstrap_look_up|enotconn|network.*down|not logged in|oauth.*token.*lost/i.test(
      text,
    ) && st.state !== 'done'
  )
}

/**
 * Official 2.1.345 (#321) — wait for initial turn-handoff hydration on a
 * restarted long background session with an explicit upper bound so long
 * JSONL transcripts never stall the first turn after restart.
 */
export async function waitForTurnHandoffWithBound(opts: {
  hydratePromise: Promise<void>
  msgsLoaded: () => number
  msgsInJsonl: number
  maxWaitMs?: number
}): Promise<{
  timedOut: boolean
  waitedMs: number
  msgsLoaded: number
  msgsInJsonl: number
}> {
  const maxWaitMs = opts.maxWaitMs ?? TURN_HANDOFF_FLAG_WAIT_MAX_MS
  const start = Date.now()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      opts.hydratePromise,
      new Promise<void>(resolve => {
        timer = setTimeout(() => {
          timedOut = true
          resolve()
        }, maxWaitMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
  const waitedMs = Date.now() - start
  const msgsLoaded = opts.msgsLoaded()
  logEvent('tengu_turn_handoff_flag_wait', {
    msgsLoaded,
    msgsInJsonl: opts.msgsInJsonl,
    waitedMs,
    timedOut,
  })
  return { timedOut, waitedMs, msgsLoaded, msgsInJsonl: opts.msgsInJsonl }
}

/**
 * Official 2.1.345 (#218) — finished subagent routing metadata serialized across
 * `background_handoff` so messages directed to finished subagents continue to
 * be delivered after a session is moved to the background.
 */
export type BackgroundHandoffSubagentRecord = {
  agentId: string
  description?: string
  status: 'running' | 'completed' | 'failed' | 'killed'
  worktreePath?: string
  staysForBackgroundAgentAfterReply?: boolean
}

/** Tick interval (ms) — official G3q */
export const TICK_INTERVAL_MS = 60_000

/** PID poll interval (ms) — official cqq */
const PID_POLL_INTERVAL_MS = 5_000

/** Stalled threshold (ms) — official YfO */
const STALLED_THRESHOLD_MS = 120_000

/** RV max connect attempts — official l64 */
const RV_MAX_CONNECT_ATTEMPTS = 30

/** RV connect backoffs (ms) — official c64 */
const RV_CONNECT_BACKOFFS = [100, 250, 500, 1000, 2000]

/** Empty idle grace (ms) — official wfO */
const EMPTY_IDLE_GRACE_MS = 300_000

/** Exec tracker detail max length — official Eh6 */
const EXEC_DETAIL_MAX = 120

/** Exec tracker tick interval (ms) — official m64 */
const EXEC_TICK_MS = 2_000

/** Detach sequence — official dSH */
const DETACH_SEQ = '\x1B_cc-daemon-detach\x1B\\'

/** Detach message prefix — official Hr8 */
const DETACH_MSG_PREFIX = '\x1B_cc-detach-msg;'

/** String Terminator — official FLK */
const ST = '\x1B\\'

/** Focus-in sequence — official iLH */
const FOCUS_IN = '\x1B[I'

/** Focus-out sequence — official rLH */
const FOCUS_OUT = '\x1B[O'

// ---------------------------------------------------------------------------
// Signal (simple event emitter) — official C7
// ---------------------------------------------------------------------------

export interface Signal<T extends unknown[] = []> {
  subscribe(fn: (...args: T) => void): () => void
  emit(...args: T): void
  clear(): void
}

export function createSignal<T extends unknown[] = []>(): Signal<T> {
  const listeners = new Set<(...args: T) => void>()
  return {
    subscribe(fn) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    emit(...args) {
      for (const fn of listeners) {
        fn(...args)
      }
    },
    clear() {
      listeners.clear()
    },
  }
}

// ---------------------------------------------------------------------------
// DEC Mode Tracker — official fy_
// ---------------------------------------------------------------------------

const TRACKED_DEC_MODES = new Set([
  1, 7, 25, 1000, 1002, 1003, 1004, 1006, 1049, 2004,
])

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape parsing
const DEC_MODE_RE = /\x1b\[?(\d+(?:;\d+)*)(h|l)/g

export interface DecModeTracker {
  feed(data: string, onSet?: (mode: number) => void): boolean
  snapshot(): number[]
  seed(modes: number[]): void
  /** Official 2.1.341 (#230): CSI ? <mode> l restore sequence in reverse order. */
  restoreSequence(excludeModes?: readonly number[]): string
}

export function createDecModeTracker(): DecModeTracker {
  const active = new Set<number>()
  let partial = ''

  return {
    feed(data: string, onSet?: (mode: number) => void): boolean {
      const combined = partial ? partial + data : data
      DEC_MODE_RE.lastIndex = 0
      let match: RegExpExecArray | null
      let lastEnd = 0
      let changed = false
      while ((match = DEC_MODE_RE.exec(combined)) !== null) {
        const isSet = match[2] === 'h'
        for (const modeStr of match[1]!.split(';')) {
          const mode = Number(modeStr)
          if (TRACKED_DEC_MODES.has(mode) && active.has(mode) !== isSet) {
            if (isSet) {
              active.add(mode)
              onSet?.(mode)
            } else active.delete(mode)
            changed = true
          }
        }
        lastEnd = match.index + match[0].length
      }
      const tail = combined.slice(Math.max(lastEnd, combined.length - 20))
      partial = tail.includes('\x1b')
        ? tail.slice(tail.lastIndexOf('\x1b'))
        : ''
      return changed
    },
    snapshot() {
      return [...active].sort((a, b) => a - b)
    },
    seed(modes: number[]) {
      active.clear()
      for (const m of modes) {
        if (TRACKED_DEC_MODES.has(m)) active.add(m)
      }
    },
    restoreSequence(excludeModes?: readonly number[]) {
      const excluded = excludeModes ? new Set(excludeModes) : null
      return [...active]
        .filter(m => !excluded || !excluded.has(m))
        .sort((a, b) => b - a)
        .map(m => `\x1B[?${m}l`)
        .join('')
    },
  }
}

// ---------------------------------------------------------------------------
// PTY Connection — official Ch6
// ---------------------------------------------------------------------------

export interface PtyConnection {
  pid: number
  replPid(): number
  replVersion(): string | undefined
  onResume(fn: () => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(sig: 'SIGTERM' | 'SIGKILL' | 'SIGQUIT'): void
  dispose(): void
  onData(fn: (data: string) => void): { dispose(): void }
  onExit(fn: (info: { exitCode: number; signal?: string }) => void): {
    dispose(): void
  }
}

export function connectToPtyHost(
  sockPath: string,
  pid: number,
  procStart: string | undefined,
  short: string,
  childProc?: { exited: Promise<number>; signalCode?: string | null },
): PtyConnection {
  const onData = createSignal<[string]>()
  const onExit = createSignal<[{ exitCode: number; signal?: string }]>()

  let socket: Socket | undefined
  let replPid = 0
  let replVersion: string | undefined
  let disposed = false
  let exited = false
  let connectAttempts = 0
  let reconnectCount = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let drainTimer: ReturnType<typeof setTimeout> | undefined
  let pressureTimer: ReturnType<typeof setTimeout> | undefined
  let isLive = false
  let resumeFn: (() => void) | undefined
  const pendingWrites: Buffer[] = []
  let pendingBytes = 0

  const { StringDecoder } =
    require('string_decoder') as typeof import('string_decoder')
  const decoder = new StringDecoder('utf8')

  function writeFrame(frame: Buffer): boolean {
    if (socket) {
      if (socket.destroyed) return false
      if (!socket.write(frame)) {
        if (!drainTimer) {
          drainTimer = setTimeout(() => {
            drainTimer = undefined
            socket?.destroy()
          }, DRAIN_TIMEOUT_MS)
          drainTimer.unref()
        }
        if (!pressureTimer && socket.writableLength > BACKPRESSURE_LIMIT) {
          pressureTimer = setTimeout(() => {
            if (pressureTimer) {
              pressureTimer = undefined
              if (
                socket &&
                !socket.destroyed &&
                socket.writableLength > BACKPRESSURE_LIMIT
              ) {
                clearDrainTimers()
                socket.destroy()
              }
            }
          }, BACKPRESSURE_KILL_MS)
          pressureTimer.unref()
        }
        return true
      }
      return true
    }
    if (pendingBytes < 2 * MAX_FRAME_SIZE) {
      pendingWrites.push(frame)
      pendingBytes += frame.length
    }
    return false
  }

  function clearDrainTimers(): void {
    if (drainTimer) {
      clearTimeout(drainTimer)
      drainTimer = undefined
    }
    if (pressureTimer) {
      clearTimeout(pressureTimer)
      pressureTimer = undefined
    }
  }

  function handleDeath(code: number, signal?: string): void {
    if (exited) return
    exited = true
    disposed = true
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = undefined
    }
    clearDrainTimers()
    socket?.destroy()
    socket = undefined
    const trailing = decoder.end()
    if (trailing) onData.emit(trailing)
    onExit.emit({ exitCode: code, signal })
  }

  function handleFrame(frame: Frame): void {
    if (frame.kind === DATA_FRAME) {
      onData.emit(decoder.write(frame.payload))
    } else if (frame.kind === CTRL_FRAME) {
      const ctrl = frame.ctrl
      if (ctrl.t === 'hello') {
        replPid = (ctrl.replPid as number) || 0
        replVersion = ctrl.version as string | undefined
      } else if (ctrl.t === 'live') {
        if (isLive) {
          decoder.end()
        }
        isLive = true
        resumeFn?.()
      } else if (ctrl.t === 'exit') {
        handleDeath(ctrl.code as number, ctrl.signal as string | undefined)
      }
    }
  }

  function tryConnect(): void {
    if (disposed || retryTimer) return

    try {
      process.kill(pid, 0)
    } catch {
      handleDeath(-1)
      return
    }

    if (reconnectCount > 0 && --reconnectCount === 0) {
      handleDeath(-1)
      return
    }

    if (connectAttempts >= MAX_CONNECT_ATTEMPTS) {
      handleDeath(-1)
      return
    }

    const sock = new Socket()
    let connected = false

    sock.on('error', () => {
      scheduleRetry()
    })
    sock.once('close', () => {
      if (socket === sock) socket = undefined
      clearDrainTimers()
      if (disposed) return
      if (connected && !exited) {
        try {
          process.kill(pid, 0)
        } catch {
          handleDeath(-1)
          return
        }
        reconnectCount = RECONNECT_ATTEMPTS
        connectAttempts = 0
        scheduleRetry()
        return
      }
      scheduleRetry()
    })
    sock.once('connect', () => {
      connected = true
      connectAttempts = 0
      reconnectCount = 0
      socket = sock
      sock.on('drain', clearDrainTimers)

      for (const frame of pendingWrites.splice(0)) {
        writeFrame(frame)
      }
      pendingBytes = 0

      const parse = createFrameParser(handleFrame, () => {
        sock.destroy()
      })
      sock.on('data', parse)
    })
    sock.connect(sockPath)
  }

  function scheduleRetry(): void {
    if (disposed || retryTimer) return
    const delay =
      CONNECT_BACKOFFS[Math.min(connectAttempts, CONNECT_BACKOFFS.length - 1)]!
    connectAttempts++
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      tryConnect()
    }, delay)
    retryTimer.unref()
  }

  // If we have a child process handle, listen for its exit
  if (childProc) {
    childProc.exited.then(code => {
      if (!exited) handleDeath(code, childProc.signalCode ?? undefined)
    })
  }

  tryConnect()

  return {
    pid,
    replPid: () => replPid,
    replVersion: () => replVersion,
    onResume: fn => {
      resumeFn = fn
    },
    write(data: string) {
      if (exited) return
      const buf = Buffer.from(data, 'utf8')
      for (let i = 0; i < buf.length; i += MAX_WRITE_PAYLOAD) {
        writeFrame(encodeDataFrame(buf.subarray(i, i + MAX_WRITE_PAYLOAD)))
      }
    },
    resize(cols: number, rows: number) {
      writeFrame(encodeCtrlFrame({ t: 'resize', cols, rows }))
    },
    kill(sig: 'SIGTERM' | 'SIGKILL' | 'SIGQUIT') {
      const sent = writeFrame(encodeCtrlFrame({ t: 'kill', sig }))
      // Official 2.1.326 #15: verify process start identity before signaling
      // so a reused PID (such as an SSH login) is never killed by the daemon.
      const signalIfIdentityMatches = (
        signalToSend: 'SIGTERM' | 'SIGKILL' | 'SIGQUIT',
      ): void => {
        const verdict = verifyProcessIdentityBeforeKill(pid, procStart)
        if (verdict !== 'safe') {
          if (verdict === 'recycled') {
            handleDeath(-1)
          }
          return
        }
        try {
          process.kill(-pid, signalToSend)
        } catch {
          try {
            process.kill(pid, signalToSend)
          } catch {
            handleDeath(-1)
          }
        }
      }
      signalIfIdentityMatches(sig)
      if (sig === 'SIGTERM' && !exited) {
        setTimeout(() => {
          if (!exited) {
            signalIfIdentityMatches('SIGKILL')
          }
        }, 5000).unref()
      }
      void sent
    },
    dispose() {
      if (disposed) return
      disposed = true
      if (retryTimer) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      clearDrainTimers()
      socket?.destroy()
      socket = undefined
    },
    onData: fn => ({ dispose: onData.subscribe(fn) }),
    onExit: fn => ({ dispose: onExit.subscribe(fn) }),
  }
}

// ---------------------------------------------------------------------------
// Rendezvous Connection — official i64
// Connects to the CLI's rendezvous socket for state/heartbeat/reply.
// ---------------------------------------------------------------------------

export interface RvConnection {
  send(msg: Record<string, unknown>): boolean
  close(): void
}

export function connectRendezvous(
  sockPath: string,
  onMessage: (msg: Record<string, unknown>) => void,
  onDisconnect: () => void,
  onReady?: () => void,
  rvAuthToken?: string,
): RvConnection {
  let socket: Socket | undefined
  let closed = false
  let attempts = 0
  let gaveUp = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined

  function connect(): void {
    if (closed) return
    const sock = new Socket()
    let connected = false

    sock.on('error', () => scheduleRetry())
    sock.once('close', () => {
      if (socket === sock) socket = undefined
      if (closed) return
      if (connected) onDisconnect()
      scheduleRetry()
    })
    sock.once('connect', () => {
      connected = true
      attempts = 0
      gaveUp = false
      socket = sock
      // Send hello (with rvAuth token when configured) BEFORE onReady() so
      // authentication precedes any attacher-caps / repaint / reply frames.
      sock.write(
        JSON.stringify({
          proto: PROTO_VERSION,
          role: 'supervisor',
          supervisorPid: process.pid,
          ...(rvAuthToken ? { auth: rvAuthToken } : {}),
        }) + '\n',
      )
      onReady?.()
      // Line-based message reader
      const { StringDecoder } =
        require('string_decoder') as typeof import('string_decoder')
      const dec = new StringDecoder('utf8')
      let buf = ''
      sock.on('data', (chunk: Buffer) => {
        buf += dec.write(chunk)
        let idx: number
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx)
          buf = buf.slice(idx + 1)
          if (!line) continue
          try {
            const msg = JSON.parse(line) as Record<string, unknown>
            if (msg && typeof msg === 'object' && 'type' in msg) {
              onMessage(msg)
            }
          } catch {}
        }
        if (buf.length > 1_048_576) {
          sock.destroy()
        }
      })
    })
    sock.connect(sockPath)
  }

  function scheduleRetry(): void {
    if (closed || retryTimer || gaveUp) return
    if (attempts >= RV_MAX_CONNECT_ATTEMPTS) {
      gaveUp = true
      return
    }
    const delay =
      RV_CONNECT_BACKOFFS[Math.min(attempts, RV_CONNECT_BACKOFFS.length - 1)]!
    attempts++
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      connect()
    }, delay)
    retryTimer.unref()
  }

  connect()

  return {
    send(msg: Record<string, unknown>): boolean {
      if (!socket || socket.destroyed) {
        if (attempts >= RV_MAX_CONNECT_ATTEMPTS) {
          attempts = 0
          gaveUp = false
          scheduleRetry()
        }
        return false
      }
      try {
        socket.write(JSON.stringify(msg) + '\n')
        return true
      } catch {
        return false
      }
    },
    close() {
      if (closed) return
      closed = true
      if (retryTimer) clearTimeout(retryTimer)
      socket?.destroy()
      socket = undefined
    },
  }
}

// ---------------------------------------------------------------------------
// Path helpers — official Os, u__, Wo8, x__, BU, OCH, Zo8, tV_, bOH
// ---------------------------------------------------------------------------

/** Daemon instance directory — official: ~/.claude/daemon/bg/ */
/** densable U1e-style instance root — always derive from config home (no sticky cache). */
export function getDaemonInstanceDir(): string {
  return join(getClaudeConfigHomeDir(), 'daemon', 'bg')
}

/** PTY socket directory — official u__() */
export function getPtyDir(): string {
  return join(getDaemonInstanceDir(), 'pty')
}

/** Rendezvous socket directory — official Wo8() */
export function getRvDir(): string {
  return join(getDaemonInstanceDir(), 'rv')
}

/** Spare pool directory — official Rl() */
export function getSpareDir(): string {
  return join(getDaemonInstanceDir(), 'spare')
}

/** Auth snapshot directory — official Zo8() */
export function getAuthDir(): string {
  return join(getDaemonInstanceDir(), 'auth')
}

/**
 * Mode-0600 persisted store mapping PTY socket paths to their `CLAUDE_BG_PTY_AUTH`
 * bearer tokens so a restarted supervisor can re-authenticate adopted workers and
 * orphan spare/PTY reap kill frames (P1-E7).
 */
export function getPtyAuthStorePath(): string {
  return join(getAuthDir(), 'pty-auth-tokens.json')
}

export function loadPersistedPtyAuthTokens(
  storePath: string = getPtyAuthStorePath(),
): Map<string, string> {
  const result = new Map<string, string>()
  try {
    const st = lstatSync(storePath)
    if (!st.isFile() || st.isSymbolicLink()) return result
    const raw = readFileSync(storePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return result
    }
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof k === 'string' && typeof v === 'string' && v.length > 0) {
        result.set(k, v)
      }
    }
  } catch {
    // Missing or unreadable token store — start empty.
  }
  return result
}

export function savePersistedPtyAuthTokens(
  tokens: ReadonlyMap<string, string>,
  storePath: string = getPtyAuthStorePath(),
): void {
  try {
    const dir = dirname(storePath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      try {
        chmodSync(dir, 0o700)
      } catch {
        // best effort
      }
    }
    const obj: Record<string, string> = {}
    for (const [k, v] of tokens.entries()) {
      if (typeof k === 'string' && typeof v === 'string' && v.length > 0) {
        obj[k] = v
      }
    }
    const tmpPath = `${storePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmpPath, JSON.stringify(obj), { mode: 0o600 })
    if (process.platform !== 'win32') {
      try {
        chmodSync(tmpPath, 0o600)
      } catch {
        // best effort
      }
    }
    renameSync(tmpPath, storePath)
  } catch {
    // Best-effort persistence: never crash supervisor on transient fs failure.
  }
}

/**
 * `Map<string, string>` backed by a mode-`0600` JSON store inside the daemon's
 * `0700` auth directory so PTY auth tokens survive supervisor restarts.
 */
export class PersistentPtyAuthMap extends Map<string, string> {
  private readonly storePath: string

  constructor(storePath?: string) {
    super()
    this.storePath = storePath ?? getPtyAuthStorePath()
  }

  getStorePath(): string {
    return this.storePath
  }

  /** Reload persisted tokens from disk without clobbering newer in-memory entries. */
  reload(): void {
    const disk = loadPersistedPtyAuthTokens(this.storePath)
    for (const [k, v] of disk.entries()) {
      if (!super.has(k)) {
        super.set(k, v)
      }
    }
  }

  private persist(): void {
    savePersistedPtyAuthTokens(this, this.storePath)
  }

  override set(key: string, value: string): this {
    super.set(key, value)
    this.persist()
    return this
  }

  override delete(key: string): boolean {
    const removed = super.delete(key)
    if (removed) {
      this.persist()
    }
    return removed
  }

  override clear(): void {
    if (this.size === 0) return
    super.clear()
    this.persist()
  }

  /** Drop entries not present in `liveSocks` and persist once if anything changed. */
  pruneToLiveSockets(liveSocks: ReadonlySet<string>): number {
    let pruned = 0
    for (const key of [...this.keys()]) {
      if (!liveSocks.has(key)) {
        super.delete(key)
        pruned++
      }
    }
    if (pruned > 0) {
      this.persist()
    }
    return pruned
  }
}

/** Dispatch directory — official OCH() */
export function getDispatchDir(): string {
  return join(getClaudeConfigHomeDir(), 'daemon', 'dispatch')
}

/** Control socket path — official Ll() */
export function getControlSocketPath(): string {
  if (process.platform === 'win32') {
    return getNamedPipe('control')
  }
  return join(getDaemonInstanceDir(), 'control.sock')
}

/** PTY socket path for a given short ID — official BU() */
export function getPtySockPath(short: string): string {
  if (process.platform === 'win32') {
    return getNamedPipe(`pty-${short}`)
  }
  return join(getPtyDir(), `${short}.sock`)
}

/** Rendezvous socket path for a given short ID — official x__() */
export function getRendezvousSockPath(short: string): string {
  if (process.platform === 'win32') {
    return getNamedPipe(`rv-${short}`)
  }
  return join(getRvDir(), `${short}.sock`)
}

/** Error file path for a PTY socket — official IE() */
export function getPtyErrPath(sockPath: string): string {
  if (process.platform === 'win32') {
    const name = sockPath.split('\\').pop()!
    return join(getPtyDir(), `${name}.err`)
  }
  return `${sockPath}.err`
}

/** Dispatch file path — official tV_() */
export function getDispatchFilePath(short: string): string {
  return join(getAuthDir(), `${short}.json`)
}

/** Roster file path — official bOH() */
export function getRosterPath(): string {
  return join(getClaudeConfigHomeDir(), 'daemon', 'roster.json')
}

/** Daemon config directory — official KCH() */
export function getDaemonConfigDir(): string {
  return join(getClaudeConfigHomeDir(), 'daemon')
}

/** Windows named pipe helper — Bun 1.x has a 42-char path limit (Node.js doesn't) */
function getNamedPipe(name: string): string {
  const pipeKey = getPipeKey()
  return `\\\\.\\pipe\\ccd-${pipeKey}-${name}`
}

type BgWorkerHostState = {
  pipeKey: string | undefined
  procStartCache: Map<number, { at: number; p: Promise<string | undefined> }>
}

const bgWorkerHostSlot = new HostSlot<BgWorkerHostState>(() => ({
  pipeKey: undefined,
  procStartCache: new Map(),
}))

// Process-global per-roster-path write queue so concurrent ALS hosts targeting
// the same on-disk roster.json serialize read-modify-write without losing updates.
const rosterWriteChainsByPath = new Map<string, Promise<void>>()

function getBgWorkerHostState(): BgWorkerHostState {
  return bgWorkerHostSlot.of(getBootstrapSessionHost())
}

function getPipeKey(): string {
  const hostState = getBgWorkerHostState()
  if (hostState.pipeKey) return hostState.pipeKey
  const keyFile = join(getDaemonConfigDir(), 'pipe.key')
  try {
    hostState.pipeKey = readFileSync(keyFile, 'utf8').trim()
    return hostState.pipeKey
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  hostState.pipeKey = randomBytes(8).toString('hex')
  mkdirSync(getDaemonConfigDir(), { recursive: true, mode: 0o700 })
  try {
    writeFileSync(keyFile, hostState.pipeKey, { flag: 'wx', mode: 0o600 })
  } catch {
    // Race: another process wrote it first
    hostState.pipeKey = readFileSync(keyFile, 'utf8').trim()
  }
  return hostState.pipeKey
}

// ---------------------------------------------------------------------------
// Exec Tracker — official dqq
// Monitors exec-mode output to update job state with last line / tempo.
// ---------------------------------------------------------------------------

export interface ExecTracker {
  feed(data: string): void
  dispose(): void
  readonly lastLine: string
}

export function createExecTracker(jobDir: string): ExecTracker {
  let partial = ''
  let lastLine = ''
  let hasInput = true
  let lastInputAt = 0
  let lastHash = ''
  let disposed = false

  function sync(state: string, tempo: string): void {
    const detail = stripAnsi(lastLine).slice(0, EXEC_DETAIL_MAX)
    const hash = `${state}|${tempo}|${detail}`
    if (hash === lastHash) return
    lastHash = hash
    const short = jobDir.split('/').pop()!
    void patchBgJobStateLocked(short, () => {
      if (disposed) return null
      return {
        state: state as BgJobState['state'],
        tempo: tempo as BgJobState['tempo'],
        detail,
      }
    }).catch(err => {
      logForDebugging(
        `bgWorker execTracker failed to patch job state for ${short}: ${String(err)}`,
      )
    })
  }

  const timer = setInterval(() => {
    if (lastInputAt === 0) return
    if (Date.now() - lastInputAt < EXEC_TICK_MS) {
      sync('working', 'active')
    } else if (!hasInput && lastLine) {
      sync('blocked', 'blocked')
    } else {
      sync('working', 'idle')
    }
  }, EXEC_TICK_MS)
  timer.unref()

  return {
    feed(data: string) {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal bell char
      const clean = stripAnsi(data.replace(/\x07/g, '\x00'))
        .replace(/\r\n?/g, '\n')
        .replace(/\0+$/g, '')
        .replace(/\0/g, '\n')
      if (!clean) return
      lastInputAt = Date.now()
      partial += clean
      const lines = partial.split('\n')
      partial = lines.pop() ?? ''
      hasInput = partial === ''
      lastLine =
        partial.trim() || lines.findLast(l => l.trim())?.trim() || lastLine
      if (partial.length > EXEC_DETAIL_MAX * 2) {
        partial = partial.slice(-EXEC_DETAIL_MAX)
      }
      if (lastHash.startsWith('blocked|')) {
        sync('working', 'active')
      }
    },
    dispose() {
      disposed = true
      clearInterval(timer)
    },
    get lastLine() {
      return stripAnsi(lastLine).slice(0, EXEC_DETAIL_MAX)
    },
  }
}

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------

/** Strip ANSI escape sequences — official D5 */
function stripAnsi(s: string): string {
  return s.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal escapes
    /\x1b\[[0-9;]*[a-zA-Z]|\x1b\][^\x07]*\x07|\x1b[()][0-9A-B]|\x1b\[[0-9;]*m/g,
    '',
  )
}

/** Encode detach message — official MqH */
export function encodeDetachMsg(msg?: string): string {
  if (!msg) return DETACH_SEQ
  return DETACH_MSG_PREFIX + msg + ST + DETACH_SEQ
}

/** Check if a socket is alive by attempting connect — official Jy6 */
export function isSocketAlive(sockPath: string): Promise<boolean> {
  return new Promise(resolve => {
    let done = false
    const finish = (alive: boolean) => {
      if (done) return
      done = true
      resolve(alive)
    }
    const sock = new Socket()
    sock.unref()
    sock.setTimeout(250, () => {
      sock.destroy()
      finish(false)
    })
    sock.on('error', () => finish(false))
    sock.once('connect', () => {
      sock.destroy()
      finish(true)
    })
    sock.connect(sockPath)
  })
}

/** Kill a PTY host by connecting and sending auth (when known) + kill frame — official aCH */
export function killPtyHost(
  sockPath: string,
  ptyAuthToken?: string,
): Promise<boolean> {
  const token = ptyAuthToken ?? loadPersistedPtyAuthTokens().get(sockPath)
  return new Promise(resolve => {
    let done = false
    const finish = (killed: boolean) => {
      if (done) return
      done = true
      resolve(killed)
    }
    const sock = new Socket()
    sock.unref()
    sock.setTimeout(2000, () => {
      sock.destroy()
      finish(false)
    })
    sock.on('error', () => {
      // densable bNt error path: sock + .err + .err.read + .late
      unlink(sockPath).catch(() => {})
      const errPath = getPtyErrPath(sockPath)
      unlink(errPath).catch(() => {})
      unlink(`${errPath}.read`).catch(() => {})
      const latePath =
        process.platform === 'win32'
          ? join(
              getDaemonConfigDir(),
              'pty-pids',
              `${sockPath.split('\\').pop()}.late`,
            )
          : `${sockPath}.late`
      unlink(latePath).catch(() => {})
      finish(false)
    })
    sock.once('connect', () => {
      sock.resume()
      if (token) {
        sock.write(encodeCtrlFrame({ t: 'auth', token }))
      }
      sock.write(encodeCtrlFrame({ t: 'kill', sig: 'SIGTERM' }))
      // densable bNt: write kill frame and wait for close (do not sock.end())
    })
    sock.once('close', () => finish(true))
    sock.connect(sockPath)
  })
}

/** Get process start time (for PID recycling detection) — official ey */
const PROC_START_CACHE_TTL = 5000

export async function getProcessStartTime(
  pid: number,
  opts?: { skipCache?: boolean },
): Promise<string | undefined> {
  const procStartCache = getBgWorkerHostState().procStartCache
  const now = Date.now()
  if (!opts?.skipCache) {
    const cached = procStartCache.get(pid)
    if (cached && now - cached.at < PROC_START_CACHE_TTL) return cached.p
  }
  const p = getProcessStartTimeRaw(pid)
  const entry = { at: now, p }
  procStartCache.set(pid, entry)
  const result = await p
  if (result === undefined && procStartCache.get(pid) === entry) {
    procStartCache.delete(pid)
  }
  return result
}

async function getProcessStartTimeRaw(
  pid: number,
): Promise<string | undefined> {
  // densable JWg/Ex — win32 uses kernel32 GetProcessTimes / PowerShell ticks;
  // unix uses ps -o lstart=. Never hardcode Unix-only ps on win32.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getProcessLstartString } =
    require('../utils/genericProcessUtils.js') as typeof import('../utils/genericProcessUtils.js')
  try {
    return await getProcessLstartString(pid)
  } catch {
    return undefined
  }
}

/** Synchronous process start time — official VKH */
export function getProcessStartTimeSync(pid: number): string | undefined {
  // densable: prefer sync win32 FILETIME when FFI available; else best-effort
  // getProcessLstartString is async-only — on win32 without blocking PS, use
  // getWin32CreationFileTime; on unix keep ps -o lstart=.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isWin32ProcTimesFfiAvailable, getWin32CreationFileTime } =
      require('../utils/genericProcessUtils.js') as typeof import('../utils/genericProcessUtils.js')
    if (process.platform === 'win32') {
      if (isWin32ProcTimesFfiAvailable()) {
        const ft = getWin32CreationFileTime(pid)
        return ft !== undefined ? ft.toString() : undefined
      }
      // PowerShell path is async-only; skip identity on sync poll until FFI
      // (avoid spawning powershell.exe on the hot pidPoll path).
      return undefined
    }
    const { execSync } =
      require('child_process') as typeof import('child_process')
    const out = execSync(`LC_ALL=C TZ=UTC ps -o lstart= -p ${pid}`, {
      timeout: 1000,
      encoding: 'utf8',
    })
    return out?.trim() || undefined
  } catch {
    return undefined
  }
}

const EXIT_CAUSE_FILE = 'exit-cause'
const EXIT_DETAIL_FILE = 'exit-detail'
const EXIT_DETAIL_MAX_CHARS = 20_000
const EXIT_FILE_MAX_BYTES = 65_536
const EXIT_DETAIL_EDGE_CHARS = 300
const GATEWAY_MARK_FILE = 'gateway-routed'

function writeExclusiveExitFile(filePath: string, content: string): void {
  rmSync(filePath, { force: true })
  writeFileSync(filePath, content, { mode: 0o600, flag: 'wx' })
}

function consumeSmallExitFile(filePath: string): string | undefined {
  try {
    const st = lstatSync(filePath)
    if (!st.isFile() || st.size > EXIT_FILE_MAX_BYTES) {
      try {
        rmSync(filePath, { recursive: true, force: true })
      } catch {}
      return undefined
    }
    const content = readFileSync(filePath, 'utf8')
    unlinkSync(filePath)
    return content
  } catch {
    return undefined
  }
}

/** #1927 / official `RT(cause, jobDir)` — record exit-cause in CLAUDE_JOB_DIR. */
export function writeExitCause(cause: string, jobDir?: string): void {
  const dir = jobDir ?? process.env.CLAUDE_JOB_DIR
  if (!dir) return
  try {
    writeExclusiveExitFile(join(dir, EXIT_CAUSE_FILE), cause)
  } catch {}
}

/** #1927 / official `Zqo(cause, detail, jobDir)` — record exit-detail tagged by cause. */
export function writeExitDetail(
  cause: string,
  detail: string,
  jobDir?: string,
): void {
  const dir = jobDir ?? process.env.CLAUDE_JOB_DIR
  const trimmed = detail.trim()
  if (!dir || !trimmed || trimmed.length > EXIT_DETAIL_MAX_CHARS) return
  try {
    writeExclusiveExitFile(join(dir, EXIT_DETAIL_FILE), `${cause}\n${trimmed}`)
  } catch {}
}

/** #1927 / official `qvn(jobDir)` — remove stale exit-cause and exit-detail before spawn. */
export function clearExitFiles(jobDir: string): void {
  consumeSmallExitFile(join(jobDir, EXIT_CAUSE_FILE))
  consumeSmallExitFile(join(jobDir, EXIT_DETAIL_FILE))
}

/** Read exit cause file from job dir — official aui */
export function readExitCause(jobDir: string): string | undefined {
  return consumeSmallExitFile(join(jobDir, EXIT_CAUSE_FILE))
}

/** #1927 / official `lui(jobDir, cause)` — read exit-detail matching exit-cause. */
export function readExitDetail(
  jobDir: string,
  cause: string,
): string | undefined {
  const raw = consumeSmallExitFile(join(jobDir, EXIT_DETAIL_FILE))
  if (!raw) return undefined
  const nl = raw.indexOf('\n')
  return nl !== -1 && raw.slice(0, nl) === cause ? raw.slice(nl + 1) : undefined
}

/**
 * #1927 / official `SU(_t(detail), 300, 300, () => ' … ')` — strip ANSI and
 * middle-truncate so the beginning of the error message is preserved instead of
 * showing only the last 200 chars or an internal tag.
 */
export function formatExitDetail(
  detail: string,
  edgeChars = EXIT_DETAIL_EDGE_CHARS,
): string | undefined {
  const clean = stripAnsi(detail).replace(/\s+/g, ' ').trim()
  if (!clean) return undefined
  if (clean.length <= edgeChars * 2) return clean
  return `${clean.slice(0, edgeChars)} … ${clean.slice(-edgeChars)}`
}

/** #1782 / official `Oe(dispatch)` — true when merged worker+settings env still uses a gateway. */
export function hasGatewayInMergedWorkerEnv(
  dispatch: DispatchRequest,
  parentEnv: NodeJS.ProcessEnv = process.env,
): boolean {
  let merged: Record<string, string | undefined> = {}
  try {
    merged = buildWorkerEnv(dispatch, '', undefined, '')
    const userSettingsEnv = getSettingsForSource('userSettings')?.env ?? {}
    const policySettingsEnv = getSettingsForSource('policySettings')?.env ?? {}
    return isShellExportedGatewayEnv({
      ...merged,
      ...userSettingsEnv,
      ...policySettingsEnv,
    })
  } catch {
    return isShellExportedGatewayEnv({ ...parentEnv, ...(dispatch.env ?? {}) })
  }
}

/** #1782 / official `Bgi(dispatch)` — mark non-exec, non-host-managed shell gateway dispatches. */
export function shouldMarkGatewayRouted(dispatch: DispatchRequest): boolean {
  return (
    dispatch.launch.mode !== 'exec' &&
    !isEnvTruthy(dispatch.env?.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST) &&
    isShellExportedGatewayEnv(dispatch.env) &&
    hasGatewayInMergedWorkerEnv(dispatch)
  )
}

export function getGatewayMarkPath(short: string): string {
  return join(getJobDirPath(short), GATEWAY_MARK_FILE)
}

/**
 * Official 2.1.326 #14 (`t5i` / `mTs`): daemon-level gateway-routed marker
 * under `~/.claude/daemon/gateway-routed/<short>` so reopening from another
 * folder or after a crash still detects that the session requires a gateway.
 */
export function getDaemonGatewayMarkPath(
  short: string,
  configDir: string = getClaudeConfigHomeDir(),
): string {
  return join(configDir, 'daemon', GATEWAY_MARK_FILE, short)
}

export const BG_GATEWAY_LOST_EXIT_CAUSE = 'gateway_lost'
export const BG_GATEWAY_LOST_DETAIL =
  'Stopped before sending a model request: the LLM gateway exported in your shell is no longer available in this environment.'

/**
 * Official 2.1.326 #15: verify a PID still belongs to the recorded `procStart`
 * before sending a termination signal. Returns `'safe'` only when `procStart`
 * is present and matches (or on Windows where `lstart` is absent), `'recycled'`
 * when the PID was reused by a different process (such as an SSH login), or
 * `'unverified'` when `procStart` is missing on POSIX so we refuse blind kills.
 */
export function verifyProcessIdentityBeforeKill(
  pid: number,
  expectedProcStart: string | undefined,
  getStartSync: (p: number) => string | undefined = getProcessStartTimeSync,
): 'safe' | 'recycled' | 'unverified' {
  if (!Number.isInteger(pid) || pid <= 1) return 'recycled'
  if (process.platform === 'win32' && !expectedProcStart) return 'safe'
  if (!expectedProcStart) return 'unverified'
  const current = getStartSync(pid)
  if (current === undefined) return 'recycled'
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { processStartIdentityEquals } =
    require('../utils/genericProcessUtils.js') as typeof import('../utils/genericProcessUtils.js')
  return processStartIdentityEquals(expectedProcStart, current)
    ? 'safe'
    : 'recycled'
}

export async function writeGatewayMark(short: string): Promise<void> {
  const dir = getJobDirPath(short)
  await mkdir(dir, { recursive: true }).catch(() => {})
  await writeFile(getGatewayMarkPath(short), '', { flag: 'wx' }).catch(
    (err: unknown) => {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        logForDebugging(
          `[bg] gateway mark write failed for ${short}: ${err instanceof Error ? err.message : String(err)}`,
          { level: 'warn' },
        )
      }
    },
  )
  const daemonMarkPath = getDaemonGatewayMarkPath(short)
  await mkdir(dirname(daemonMarkPath), { recursive: true, mode: 0o700 }).catch(
    () => {},
  )
  await writeFile(daemonMarkPath, '', { flag: 'wx', mode: 0o600 }).catch(
    (err: unknown) => {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        logForDebugging(
          `[bg] daemon gateway mark write failed for ${short}: ${err instanceof Error ? err.message : String(err)}`,
          { level: 'warn' },
        )
      }
    },
  )
}

export async function clearGatewayMark(short: string): Promise<void> {
  await unlink(getGatewayMarkPath(short)).catch(() => {})
  await unlink(getDaemonGatewayMarkPath(short)).catch(() => {})
}

export async function hydrateGatewayMark(
  dispatch: DispatchRequest,
): Promise<void> {
  if (!isBgGatewayMarkEnabled()) return
  const paths = [
    getGatewayMarkPath(dispatch.short),
    getDaemonGatewayMarkPath(dispatch.short),
  ]
  for (const markPath of paths) {
    try {
      await access(markPath)
      dispatch.gatewayRouted = true
      delete dispatch.gatewayMarkUnreadable
      return
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') continue
      dispatch.gatewayRouted = true
      dispatch.gatewayMarkUnreadable = code ?? 'error'
      return
    }
  }
}

/** Check if process is alive */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Worker Phase State Machine — official phase types + jfO validator
// ---------------------------------------------------------------------------

export type WorkerPhase =
  | { kind: 'spawning' }
  | { kind: 'running' }
  | { kind: 'upgrading' }
  | { kind: 'retiring'; reason: 'reap' | 'grace' | 'stop' }
  | { kind: 'retired'; outcome: string }

function isValidTransition(from: WorkerPhase, to: WorkerPhase): boolean {
  if (from.kind === 'retired') return false
  switch (to.kind) {
    case 'spawning':
      return from.kind === 'upgrading' || from.kind === 'running'
    case 'running':
      return from.kind === 'spawning'
    case 'upgrading':
      return from.kind === 'running'
    case 'retiring':
      return true
    case 'retired':
      return true
  }
}

function phaseToString(phase: WorkerPhase): string {
  if (phase.kind === 'retiring') return `retiring:${phase.reason}`
  if (phase.kind === 'retired') return `retired:${phase.outcome}`
  return phase.kind
}

// ---------------------------------------------------------------------------
// Dispatch Request — the shape of a bg session dispatch
// ---------------------------------------------------------------------------

export interface DispatchRequest {
  short: string
  nonce?: string
  sessionId: string
  intent: string
  name?: string
  agent?: string
  routine?: string
  cwd: string
  respawnFlags: string[]
  source: string
  createdAt: number
  cols?: number
  rows?: number
  env?: Record<string, string>
  isolation?: 'worktree' | 'none'
  worktree?: { path: string }
  attachStallRespawns?: number
  /** #1782: true when started via a shell-exported LLM gateway. */
  gatewayRouted?: boolean
  /** #1782: error code if gateway mark could not be read on adopt. */
  gatewayMarkUnreadable?: string
  seed?: { intent?: string; name?: string }
  reattachEnv?: Record<string, string>
  /**
   * densable Xyr `forceRefusalRetry` — second enter after tYo / fork_transcript
   * refuse; allows fresh spawn when own transcript never materialized.
   */
  forceRefusalRetry?: boolean
  /** densable Xyr `force` — skip alive/refuse soft gates when true. */
  force?: boolean
  /** Official #49 `forceUnresponsive` — kill unresponsive worker before respawn. */
  forceUnresponsive?: boolean
  /** Official #49 `replyOnResume` — pass --reply-on-resume on active-tempo resume. */
  replyOnResume?: boolean
  /**
   * densable Xyr `initialPrompt` — when refuse/spawn-fail, gpn queues this as
   * job.queuedPrompt for a later successful respawn.
   */
  initialPrompt?: string
  launch: {
    mode: 'prompt' | 'resume' | 'exec'
    sessionId?: string
    fork?: boolean
    flagArgs?: string[]
    args?: string[]
    cmd?: string
  }
}

// ---------------------------------------------------------------------------
// Worker Record — the public state exposed to subscribers/FleetView
// ---------------------------------------------------------------------------

export interface WorkerRecord {
  short: string
  nonce?: string
  sessionId: string
  pid: number
  attempt: number
  startedAt: number
  cwd: string
  backend: string
  tempo: string
  state: string
  detail: string
  intent: string
  name?: string
  agent?: string
  routine?: string
  worktreePath?: string
  cliVersion?: string
  source: string
  outcome?: string
  settledAt?: number
  messagingSock?: string
  legacy?: boolean
}

// ---------------------------------------------------------------------------
// Roster Entry — serialized to roster.json for adopt on restart
// ---------------------------------------------------------------------------

export interface RosterEntry {
  pid: number
  procStart?: string
  sessionId: string
  rendezvousSock: string
  ptySock?: string
  messagingSock?: string
  cliVersion?: string
  startedAt: number
  attempt: number
  cwd: string
  worktreePath?: string
  dispatch: DispatchRequest
  pendingRespawn?: 'upgrade'
  decModes?: number[]
  rvAuth?: string
}

export interface RosterFile {
  proto: number
  supervisorPid: number
  updatedAt: number
  workers: Record<string, RosterEntry>
  parseFailed?: boolean
}

// ---------------------------------------------------------------------------
// SpawnPty callback type — official nqq default
// ---------------------------------------------------------------------------

export type SpawnPtyFn = (
  cmd: string,
  args: string[],
  opts: {
    cols: number
    rows: number
    cwd: string
    env: Record<string, string | undefined>
    ptySock: string
    short: string
  },
) => PtyConnection

/**
 * Default spawnPty using node:child_process spawn + PTY host — official nqq.
 *
 * Spawns argv with {cwd, env, detached:true, windowsHide:true, stdio:['ignore',
 * 'ignore', errFd]} and falls back to 'ignore' if opening the stderr breadcrumb
 * file fails. On Windows, detached:true with CREATE_NO_WINDOW can still flash a
 * console on BackgroundAndExit / cold spawn.
 *
 * LOCAL win32: densable dAO/cAO WMI path (ShowWindow=0 + DETACHED_PROCESS)
 * via spawnViaWmiSync so neither powershell helper nor pty-host opens a
 * console. Fall back to node:child_process spawn (windowsHide+detached)
 * only when WMI fails. Non-Windows uses node:child_process spawn directly.
 */
export function createDefaultSpawnPty(
  ptyAuthBySock?: Map<string, string>,
): SpawnPtyFn {
  return (cmd, args, opts) => {
    const ptyAuth = mintPtyAuthToken()
    ptyAuthBySock?.set(opts.ptySock, ptyAuth)
    const authEnv: Record<string, string | undefined> = {
      ...opts.env,
      CLAUDE_BG_PTY_AUTH: ptyAuth,
    }
    const spawnArgs = buildPtyHostSpawnArgs(cmd, args, {
      cols: opts.cols,
      rows: opts.rows,
      ptySock: opts.ptySock,
      runtimeFlags: process.execArgv ?? [],
      bundled: isInBundledMode(),
    })

    if (process.platform === 'win32') {
      // Prefer densable WMI hide (same CreateFlags as spawnDaemonCli) so
      // exit handoff does not flash "Moving to background…" conhosts.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { spawnViaWmiSync, waitForPidExit } =
        require('../utils/wmiSpawn.js') as typeof import('../utils/wmiSpawn.js')

      const wmi = spawnViaWmiSync(spawnArgs, authEnv as NodeJS.ProcessEnv, {
        cwd: opts.cwd,
      })
      if (wmi.ok) {
        // Stamp start identity for PID-reuse-safe exit wait (WMI has no handle).
        // spawnPty is sync — pass a Promise; waitForPidExit resolves it.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getProcessLstartString } =
          require('../utils/genericProcessUtils.js') as typeof import('../utils/genericProcessUtils.js')
        const expectedStart = getProcessLstartString(wmi.pid).catch(
          () => undefined,
        )
        const handle = {
          exited: waitForPidExit(wmi.pid, { expectedStart }),
          signalCode: null as string | null,
        }
        return connectAuthenticatedPtyHost(
          opts.ptySock,
          wmi.pid,
          ptyAuth,
          handle,
        )
      }

      // Fallback: node CreateProcess with windowsHide+detached (may flash
      // on some hosts if hide is ignored).
      const child = nodeSpawn(spawnArgs[0]!, spawnArgs.slice(1), {
        cwd: opts.cwd,
        env: authEnv as NodeJS.ProcessEnv,
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      })

      // Adapter for connectAuthenticatedPtyHost's Bun-ish { exited, signalCode }.
      // Must be a live bag: plain `{ signalCode }` would freeze the initial null.
      const handle = {
        exited: Promise.resolve(-1) as Promise<number>,
        signalCode: null as string | null,
      }
      handle.exited = new Promise<number>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (code, signal) => {
          child.removeListener('error', reject)
          handle.signalCode = signal ?? null
          resolve(code ?? (signal ? 1 : 0))
        })
      }).catch(() => -1)
      child.unref()

      if (child.pid == null) {
        throw new Error(
          `spawned bg pty host has no pid on Windows (WMI: ${wmi.reason})`,
        )
      }

      return connectAuthenticatedPtyHost(
        opts.ptySock,
        child.pid,
        ptyAuth,
        handle,
      )
    }

    // densable nqq: stderr breadcrumb file when possible, else ignore.
    let errFd: number | undefined
    let child: ReturnType<typeof nodeSpawn>
    const spawnOptsBase = {
      cwd: opts.cwd,
      env: authEnv as NodeJS.ProcessEnv,
      detached: true,
      windowsHide: true,
    }
    try {
      const errPath = getPtyErrPath(opts.ptySock)
      errFd = openSync(errPath, 'a')
      child = nodeSpawn(spawnArgs[0]!, spawnArgs.slice(1), {
        ...spawnOptsBase,
        stdio: ['ignore', 'ignore', errFd],
      })
    } catch {
      child = nodeSpawn(spawnArgs[0]!, spawnArgs.slice(1), {
        ...spawnOptsBase,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
    } finally {
      if (errFd !== undefined) {
        try {
          closeSync(errFd)
        } catch {}
      }
    }
    const handle = {
      exited: Promise.resolve(-1) as Promise<number>,
      signalCode: null as string | null,
    }
    handle.exited = new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => {
        child.removeListener('error', reject)
        handle.signalCode = signal ?? null
        resolve(code ?? (signal ? 1 : 0))
      })
    }).catch(() => -1)
    child.unref()
    if (child.pid == null) {
      throw new Error('spawned bg pty host has no pid')
    }
    return connectAuthenticatedPtyHost(opts.ptySock, child.pid, ptyAuth, handle)
  }
}

export function buildPtyHostSpawnArgs(
  cmd: string,
  args: string[],
  opts: {
    cols: number
    rows: number
    ptySock: string
    runtimeFlags?: string[]
    bundled?: boolean
  },
): string[] {
  const runtimeFlags = opts.runtimeFlags ?? []
  const bundled = opts.bundled ?? isInBundledMode()
  const scriptPath = bundled ? undefined : args[0]
  const cliArgs = bundled ? args : args.slice(1)
  const scriptPrefix = scriptPath ? [scriptPath] : []

  return [
    cmd,
    ...runtimeFlags,
    ...scriptPrefix,
    '--bg-pty-host',
    opts.ptySock,
    String(opts.cols),
    String(opts.rows),
    '--',
    cmd,
    ...runtimeFlags,
    ...scriptPrefix,
    ...cliArgs,
  ]
}

/** Get the binary path for spawning — official WE */
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
const TMP_VERSION_RE = /\.tmp\.\d+\.\d+(\.\d+)?$/

function compareSemverDesc(a: string, b: string): number {
  const ma = SEMVER_RE.exec(a)
  const mb = SEMVER_RE.exec(b)
  if (!ma || !mb) return 0
  for (let i = 1; i <= 3; i++) {
    const diff = Number(mb[i]) - Number(ma[i])
    if (diff !== 0) return diff
  }
  if (!ma[4] && mb[4]) return -1
  if (ma[4] && !mb[4]) return 1
  return 0
}

/**
 * Official `Rdn()` (#1636) — scan `~/.local/share/claude/versions` (or
 * `$XDG_DATA_HOME/claude/versions`) for the newest non-empty versioned binary
 * when the current `execPath` was removed by an in-progress upgrade (ENOENT).
 */
export async function findFallbackVersionsBinary(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Promise<string | null> {
  const dataHome = env.XDG_DATA_HOME || join(home, '.local', 'share')
  const versionsDir = join(dataHome, 'claude', 'versions')
  let entries: string[]
  try {
    entries = await readdir(versionsDir)
  } catch {
    return null
  }
  const candidates = entries
    .filter(n => !TMP_VERSION_RE.test(n) && SEMVER_RE.test(n))
    .sort(compareSemverDesc)
  for (const ver of candidates) {
    const full = join(versionsDir, ver)
    try {
      const s = await stat(full)
      if (s.isFile() && s.size > 0) return full
    } catch {
      // ignore unreadable entry
    }
  }
  return null
}

export function getBinaryPath(opts?: { pinToCurrentBinary?: boolean }): {
  cmd: string
  prefixArgs: string[]
} {
  if (isInBundledMode()) {
    return { cmd: process.execPath, prefixArgs: [] }
  }
  const argv1 = process.argv[1]
  if (!argv1) return { cmd: process.execPath, prefixArgs: [] }
  return { cmd: process.execPath, prefixArgs: [argv1] }
}

// ---------------------------------------------------------------------------
// Worker Class — official zF
// ---------------------------------------------------------------------------

export type BetweenTurnCrashDecision =
  | { action: 'respawn'; neededBy: 'attached' | 'session_cron' | 'pinned' }
  | { action: 'settle'; notice: string; outcome: 'done' | 'failed' | 'killed' }
  | { action: 'normal' }

/**
 * densable `@296122998` — decide whether a worker that crashed between turns
 * (state already settled on disk) should be restarted (#1244) or settled with
 * a non-restarting resume notice (#1276).
 */
export function classifyBetweenTurnCrashRespawn(opts: {
  state: ReturnType<typeof readBgJobState>
  attachersCount: number
  isPinned: boolean
  attempt: number
  maxAttempts?: number
}): BetweenTurnCrashDecision {
  const { state, attachersCount, isPinned, attempt } = opts
  const maxAttempts = opts.maxAttempts ?? MAX_RESPAWN_ATTEMPTS
  if (!state || !isTerminalState(state) || state.queuedPrompt) {
    return { action: 'normal' }
  }
  const neededBy: 'attached' | 'session_cron' | 'pinned' | undefined =
    state.state === 'done'
      ? attachersCount > 0
        ? 'attached'
        : (state.inFlight?.kinds ?? []).includes('session_cron')
          ? 'session_cron'
          : isPinned || state.pinned === true
            ? 'pinned'
            : undefined
      : undefined

  if (neededBy && attempt <= maxAttempts) {
    return { action: 'respawn', neededBy }
  }

  const notice = neededBy
    ? `not restarted — this session crashed again after ${Math.max(1, attempt - 1)} restarts (the conversation is saved); run \`claude --resume\` to continue`
    : state.state === 'stopped'
      ? 'not restarted — this session was stopped (the conversation is saved); run `claude --resume` to continue'
      : 'not restarted — this session was idle (the conversation is saved); run `claude --resume` to continue'

  const outcome =
    state.state === 'done'
      ? 'done'
      : state.state === 'stopped'
        ? 'killed'
        : 'failed'
  return { action: 'settle', notice, outcome }
}

export class BgWorker {
  // --- Core identity ---
  dispatch: DispatchRequest
  private spawnPty: SpawnPtyFn | undefined
  private getAuthSnapshot: (() => Promise<string | undefined>) | undefined
  via: string
  record: WorkerRecord

  // --- Signals ---
  onStream = createSignal<[string]>()
  onState = createSignal<[Record<string, unknown>]>()
  onSettle = createSignal<[string]>()
  onRepaintDone = createSignal<[]>()

  // --- Attach ---
  attachers = new Map<string | object, AttacherEntry>()

  // --- PTY ---
  pty: PtyConnection | undefined
  procStart: string | undefined
  ptyCols = 200
  ptyRows = 50
  decModes: DecModeTracker = createDecModeTracker()
  private execTracker: ExecTracker | undefined
  execLastLine: string | undefined
  private offData: { dispose(): void } | undefined
  private offExit: { dispose(): void } | undefined
  private readonly pendingRepaintTimers = new Set<
    ReturnType<typeof setTimeout>
  >()

  // --- Ring buffer ---
  private ring: string[] = []
  private ringBytes = 0
  private ringSpawnMark = 0

  // --- Lifecycle ---
  attempt = 0
  private lastSpawnAt = 0
  private fastCrashStreak = 0
  private preInitOutputText: string | undefined
  private hasDrawn = false
  private lastExitCause: string | undefined
  private backoffTimer: ReturnType<typeof setTimeout> | null = null
  private pidPoll: ReturnType<typeof setInterval> | null = null
  private seedIntentTimer: ReturnType<typeof setTimeout> | null = null

  // --- Rendezvous ---
  private rv: RvConnection | undefined
  rvSockPath: string | undefined
  ptySockPath: string | undefined
  private unverifiedSock: string | undefined
  private unverifiedPtyAuthToken: string | undefined
  private rvAuthToken: string | undefined

  // --- Phase ---
  private phase: WorkerPhase = { kind: 'spawning' }
  private workerReady = false
  private resizeDeferred = false
  lastInputAt: number | undefined
  deleteJobDirOnSettle = false
  adoptedAt: number | undefined
  private lastRvHeartbeat: number | undefined
  private rvHeartbeatTracker: SleepAwareElapsedTracker | null = null
  private stalledLogged = false
  private heldOnGatewayLogged = false
  private gatewayLostLatch = false
  private sessionIdTakenLatch = false
  private lastCheckPidAt = monotonicNowMs()
  private checkPidClock: SleepAwareElapsedTracker =
    createSleepAwareElapsedTracker({ maxTickJumpMs: PID_POLL_INTERVAL_MS * 3 })
  private replyChain = Promise.resolve()
  private killOutcome: string = 'killed'
  private pidPollTick = 0

  // --- Getters (official) ---
  get shouldDeleteJobDir(): boolean {
    return this.deleteJobDirOnSettle
  }
  /** Official 2.1.326 #14 (`gatewayLostLatch`): true when stopped before a model request due to missing gateway. */
  get gatewayLost(): boolean {
    return this.gatewayLostLatch
  }
  /** Official 2.1.326 #33 (`sessionIdTakenLatch`): true when a newer bg session resumed this sessionId. */
  get sessionIdTaken(): boolean {
    return this.sessionIdTakenLatch
  }
  markSessionIdTaken(): void {
    this.sessionIdTakenLatch = true
  }
  get isKilling(): boolean {
    return this.phase.kind === 'retiring' && this.phase.reason === 'reap'
  }
  get isRetiring(): boolean {
    return this.phase.kind === 'retiring' && this.phase.reason === 'grace'
  }
  /** Official 2.1.337 (#318): worker is still booting (not yet running or starting/resuming/adopted). */
  get isBooting(): boolean {
    return (
      this.phase.kind !== 'running' ||
      this.record.pid === 0 ||
      this.record.state === 'starting' ||
      this.record.state === 'resuming' ||
      this.record.state === 'adopted'
    )
  }
  /** Official 2.1.337 (#318): worker has a spawn pending. */
  get isSpawnPending(): boolean {
    return this.phase.kind === 'spawning'
  }
  /** Official 2.1.337 (#318): worker is held waiting on sign-in / gateway auth. */
  get heldOnSignIn(): boolean {
    return this.heldOnGateway || this.record.detail === 'waiting for sign-in'
  }
  get isUnverified(): boolean {
    return this.unverifiedSock !== undefined
  }
  get isVersionStale(): boolean {
    return Boolean(
      this.record.cliVersion &&
        typeof MACRO !== 'undefined' &&
        this.record.cliVersion !== MACRO.VERSION,
    )
  }
  /** #1782 / official `heldOnGateway` — hold stale idle workers that would leave their shell-exported gateway on upgrade. */
  get heldOnGateway(): boolean {
    return (
      this.dispatch.gatewayRouted === true &&
      isBgGatewayMarkEnabled() &&
      !hasGatewayInMergedWorkerEnv(this.dispatch)
    )
  }
  /** #1782 / official `noteHeldOnGateway(trigger)` — log once when upgrade respawn is deferred to preserve gateway routing. */
  noteHeldOnGateway(trigger: string): void {
    if (this.heldOnGatewayLogged || !this.isVersionStale) return
    this.heldOnGatewayLogged = true
    logEvent('tengu_bg_respawn_held_on_gateway', {
      short: this.dispatch.short,
      trigger,
      worker_cli_version: this.record.cliVersion,
      reason:
        this.dispatch.gatewayMarkUnreadable === undefined
          ? 'marked'
          : 'mark_unreadable',
    })
  }
  getPhase(): WorkerPhase {
    return this.phase
  }
  get isTransitioning(): boolean {
    return this.phase.kind !== 'running' || !this.pty || this.record.pid === 0
  }
  get isDetached(): boolean {
    return this.phase.kind === 'retiring' && this.phase.reason === 'stop'
  }

  // --- Phase transitions ---
  transitionTo(next: WorkerPhase): boolean {
    if (!isValidTransition(this.phase, next)) {
      console.warn(
        `[bg] illegal worker-phase transition ${phaseToString(this.phase)} → ${phaseToString(next)} for ${this.record.short}`,
      )
      return false
    }
    this.phase = next
    return true
  }

  // --- Constructor ---
  constructor(
    dispatch: DispatchRequest,
    spawnPty: SpawnPtyFn | undefined,
    getAuthSnapshot: (() => Promise<string | undefined>) | undefined,
    via: string,
    overrides?: Partial<WorkerRecord>,
  ) {
    this.dispatch = dispatch
    this.spawnPty = spawnPty
    this.getAuthSnapshot = getAuthSnapshot
    this.via = via
    this.record = {
      short: dispatch.short,
      nonce: dispatch.nonce,
      sessionId: dispatch.sessionId,
      pid: 0,
      attempt: 0,
      startedAt: Date.now(),
      cwd: dispatch.cwd,
      backend: 'daemon',
      tempo: 'active',
      state: 'starting',
      detail: '',
      intent: dispatch.seed?.intent ?? '',
      name: dispatch.seed?.name ?? dispatch.name,
      agent: dispatch.agent,
      routine: dispatch.routine,
      worktreePath: dispatch.worktree?.path,
      cliVersion: MACRO.VERSION,
      source: dispatch.source,
      ...overrides,
    }
    if (dispatch.cols) this.ptyCols = dispatch.cols
    if (dispatch.rows) this.ptyRows = dispatch.rows
  }

  // --- Static constructors ---

  static spawn(
    dispatch: DispatchRequest,
    spawnPty?: SpawnPtyFn,
    getAuthSnapshot?: () => Promise<string | undefined>,
    opts?: { afterUpgrade?: boolean },
  ): BgWorker {
    const w = new BgWorker(
      dispatch,
      spawnPty ?? createDefaultSpawnPty(),
      getAuthSnapshot,
      'cold',
    )
    if (opts?.afterUpgrade) {
      w.attempt = 1
      w.buildBridgeReattachEnvFromState().then(env => w.doSpawn(env))
      return w
    }
    w.doSpawn(dispatch.reattachEnv)
    return w
  }

  static claim(
    dispatch: DispatchRequest,
    spare: {
      pid: number
      ptySockPath: string
      spawnPty: SpawnPtyFn
      getAuthSnapshot?: () => Promise<string | undefined>
      ptyAuthToken?: string
      rvAuthToken?: string
    },
  ): BgWorker {
    const w = new BgWorker(
      dispatch,
      spare.spawnPty,
      spare.getAuthSnapshot,
      'spare',
      {
        pid: spare.pid,
        attempt: 1,
        state: 'running',
        cliVersion: MACRO.VERSION,
      },
    )
    w.attempt = 1
    w.ptySockPath = spare.ptySockPath
    w.rvSockPath = getRendezvousSockPath(dispatch.short)
    w.rvAuthToken = spare.rvAuthToken
    // P0-2: Connect with connectAuthenticatedPtyHost so claimed spares send
    // `{ t: 'auth', token }`, reply `{ t: 'pong' }` to host heartbeats, and
    // do not corrupt `procStart` (which broke worker.kill() on claimed spares).
    w.wirePty(
      connectAuthenticatedPtyHost(
        spare.ptySockPath,
        spare.pid,
        spare.ptyAuthToken,
      ),
    )
    w.resize(dispatch.cols ?? 200, dispatch.rows ?? 50)
    w.connectRv()
    getProcessStartTime(spare.pid, { skipCache: true }).then(start => {
      if (w.record.pid !== spare.pid || w.isDetached || w.record.outcome) return
      if (start) w.procStart = start
      w.patch({ pid: spare.pid })
    })
    return w
  }

  /**
   * Official zF.buildClaimFrame — attempt=1, no transcript resume.
   */
  static buildClaimFrame(
    dispatch: DispatchRequest,
    authPath?: string,
    rvAuthToken?: string,
  ): { env: Record<string, string | undefined>; argv: string[] } {
    const jobDir = getJobDirPath(dispatch.short)
    const env = buildWorkerEnv(
      dispatch,
      jobDir,
      authPath,
      getRendezvousSockPath(dispatch.short),
      rvAuthToken,
    )
    if (dispatch.reattachEnv) {
      Object.assign(env, dispatch.reattachEnv)
    }
    const argv = buildWorkerArgs(
      dispatch,
      1,
      false,
      dispatch.sessionId,
      dispatch.respawnFlags,
    )
    return { env, argv }
  }

  static async adopt(
    short: string,
    entry: RosterEntry,
    spawnPty: SpawnPtyFn,
    getAuthSnapshot?: () => Promise<string | undefined>,
    ptyAuthToken?: string,
  ): Promise<BgWorker | null> {
    // Check if PID is alive
    try {
      process.kill(entry.pid, 0)
    } catch (e: unknown) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'ESRCH' || code === 'EPERM') return null
    }

    // Verify process hasn't been recycled (densable Yzc/X6g cross-format)
    const currentStart = await getProcessStartTime(entry.pid)
    if (entry.procStart) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { processStartIdentityEquals } =
        require('../utils/genericProcessUtils.js') as typeof import('../utils/genericProcessUtils.js')
      if (!processStartIdentityEquals(entry.procStart, currentStart)) {
        return null
      }
    }

    const w = new BgWorker(
      entry.dispatch,
      spawnPty,
      getAuthSnapshot,
      'adopted',
      {
        pid: entry.pid,
        attempt: entry.attempt,
        startedAt: entry.startedAt,
        messagingSock: entry.messagingSock,
        state: 'adopted',
        detail: 'adopted from previous supervisor',
        cliVersion: entry.cliVersion,
        ...(entry.ptySock ? {} : { legacy: true }),
      },
    )
    w.attempt = entry.attempt
    w.procStart = entry.procStart
    w.workerReady = true
    w.adoptedAt = monotonicNowMs()
    w.rvSockPath = entry.rendezvousSock
    w.ptySockPath = entry.ptySock
    w.rvAuthToken = entry.rvAuth

    if (entry.dispatch.launch.mode === 'exec') {
      w.execTracker = createExecTracker(getJobDirPath(entry.dispatch.short))
      w.workerReady = true
    }

    if (entry.ptySock) {
      // P1-E7: Re-authenticate adopted PTY hosts using persisted per-socket token
      // when available; fall back to unauthenticated connectToPtyHost for legacy hosts.
      w.wirePty(
        ptyAuthToken
          ? connectAuthenticatedPtyHost(entry.ptySock, entry.pid, ptyAuthToken)
          : connectToPtyHost(
              entry.ptySock,
              entry.pid,
              w.procStart,
              entry.dispatch.short,
            ),
      )
      w.ptyCols = 0
      w.seedFocus(false)
    }

    if (entry.decModes) w.decModes.seed(entry.decModes)
    w.connectRv()

    await hydrateGatewayMark(entry.dispatch)
    if (
      entry.pendingRespawn === 'upgrade' &&
      !(
        entry.cliVersion &&
        typeof MACRO !== 'undefined' &&
        isNewerCliVersion(entry.cliVersion, MACRO.VERSION)
      ) &&
      !w.heldOnGateway
    ) {
      w.transitionTo({ kind: 'upgrading' })
      setTimeout(
        (worker: BgWorker) => {
          if (worker.phase.kind === 'upgrading' && !worker.record.outcome) {
            worker.sigtermWorker()
          }
        },
        5000,
        w,
      ).unref()
    }

    return w
  }

  static unverified(
    short: string,
    entry: RosterEntry,
    ptyAuthToken?: string,
  ): BgWorker {
    const w = new BgWorker(entry.dispatch, undefined, undefined, 'adopted', {
      pid: entry.pid,
      attempt: entry.attempt,
      startedAt: entry.startedAt,
      messagingSock: entry.messagingSock,
      state: 'adopted',
      detail: 'adopted (pid unverifiable; tracking via pty.sock)',
      cliVersion: entry.cliVersion,
    })
    w.attempt = entry.attempt
    w.procStart = entry.procStart
    w.rvSockPath = entry.rendezvousSock
    w.ptySockPath = entry.ptySock
    w.unverifiedSock = entry.ptySock
    w.unverifiedPtyAuthToken = ptyAuthToken
    w.rvAuthToken = entry.rvAuth
    w.lastInputAt = monotonicNowMs()
    w.pidPoll = setInterval(
      (worker: BgWorker) => {
        if (worker.record.outcome || !worker.unverifiedSock) return
        isSocketAlive(worker.unverifiedSock).then(alive => {
          if (
            alive ||
            worker.record.outcome ||
            worker.phase.kind !== 'spawning'
          )
            return
          worker.settle('crashed')
        })
      },
      PID_POLL_INTERVAL_MS,
      w,
    )
    w.pidPoll.unref()
    return w
  }

  // --- Public methods ---

  tail(n: number): string[] {
    return n > 0 ? this.ring.slice(-n) : []
  }

  ringSnapshot(): string[] {
    return this.ring
  }

  get preInitOutput(): string | undefined {
    return this.hasDrawn ? undefined : this.preInitOutputText
  }

  preInitErrorTail(): string | undefined {
    const raw = this.ring.slice(this.ringSpawnMark).join('')
    const clean = stripAnsi(raw).replace(/\s+/g, ' ').trim()
    this.preInitOutputText = clean || undefined
    if (!clean) return undefined
    return clean.length > PRE_INIT_ERROR_TAIL_MAX
      ? `…${clean.slice(-PRE_INIT_ERROR_TAIL_MAX)}`
      : clean
  }

  decModeSnapshot(): number[] {
    return this.decModes.snapshot()
  }

  write(data: string): void {
    this.lastInputAt = monotonicNowMs()
    this.pty?.write(data)
  }

  noteActivity(): void {
    this.lastInputAt = monotonicNowMs()
  }

  shiftGraceClocksForward(ms: number): void {
    if (ms <= 0) return
    if (this.adoptedAt !== undefined) this.adoptedAt += ms
    if (this.lastInputAt !== undefined) this.lastInputAt += ms
  }

  seedFocus(focused: boolean): void {
    if (this.dispatch.launch.mode === 'exec') return
    this.pty?.write(focused ? FOCUS_IN : FOCUS_OUT)
  }

  resize(cols: number, rows: number): void {
    this.ptyCols = cols
    this.ptyRows = rows
    if (
      process.platform === 'win32' &&
      !this.workerReady &&
      this.attachers.size === 0
    ) {
      this.resizeDeferred = true
      return
    }
    try {
      this.pty?.resize(cols, rows)
    } catch {}
  }

  private trackRepaintTimer(
    timer: ReturnType<typeof setTimeout>,
  ): ReturnType<typeof setTimeout> {
    timer.unref?.()
    this.pendingRepaintTimers.add(timer)
    return timer
  }

  private clearRepaintTimer(
    timer: ReturnType<typeof setTimeout> | undefined,
  ): void {
    if (!timer) return
    clearTimeout(timer)
    this.pendingRepaintTimers.delete(timer)
  }

  private clearAllRepaintTimers(): void {
    for (const timer of this.pendingRepaintTimers) {
      clearTimeout(timer)
    }
    this.pendingRepaintTimers.clear()
  }

  private canSignalPtyPgrp(pid: number): boolean {
    return (
      process.platform !== 'win32' &&
      pid > 0 &&
      this.record.pid === pid &&
      this.pty !== undefined &&
      this.phase.kind !== 'retired' &&
      this.phase.kind !== 'retiring'
    )
  }

  signalPtyPgrp(): () => void {
    const pid = this.record.pid
    if (!this.canSignalPtyPgrp(pid)) return () => {}
    const timer = this.trackRepaintTimer(
      setTimeout(() => {
        this.pendingRepaintTimers.delete(timer)
        if (!this.canSignalPtyPgrp(pid)) return
        try {
          process.kill(-pid, 'SIGWINCH')
        } catch {}
      }, 15),
    )
    return () => {
      this.clearRepaintTimer(timer)
    }
  }

  resizeForRepaint(cols: number, rows: number): () => void {
    let cancelled = false
    let outerTimer: ReturnType<typeof setTimeout> | undefined
    let restoreTimer: ReturnType<typeof setTimeout> | undefined
    const cancelSignalTimers: Array<() => void> = []

    const scheduleShrinkAndRestore = (c: number, r: number) => {
      if (cancelled) return
      if (this.ptyCols !== c || this.ptyRows !== r) return
      const shrunk = Math.max(2, c - 1)
      this.resize(shrunk, r)
      cancelSignalTimers.push(this.signalPtyPgrp())
      restoreTimer = this.trackRepaintTimer(
        setTimeout(() => {
          this.pendingRepaintTimers.delete(restoreTimer!)
          restoreTimer = undefined
          if (cancelled) return
          if (this.ptyCols === shrunk && this.ptyRows === r) {
            this.resize(c, r)
            cancelSignalTimers.push(this.signalPtyPgrp())
          }
        }, 30),
      )
    }

    const cleanup = (cancelRepaint: () => void) => () => {
      if (cancelled) return
      cancelled = true
      cancelRepaint()
      this.clearRepaintTimer(outerTimer)
      outerTimer = undefined
      this.clearRepaintTimer(restoreTimer)
      restoreTimer = undefined
      for (const cancelSig of cancelSignalTimers) {
        cancelSig()
      }
      cancelSignalTimers.length = 0
    }

    if (cols !== this.ptyCols || rows !== this.ptyRows) {
      // Size changed — resize first, then do shrink trick to force full repaint
      this.resize(cols, rows)
      cancelSignalTimers.push(this.signalPtyPgrp())
      this.rv?.send({ type: 'repaint' })
      // Schedule shrink trick after initial resize settles
      outerTimer = this.trackRepaintTimer(
        setTimeout(() => {
          this.pendingRepaintTimers.delete(outerTimer!)
          outerTimer = undefined
          scheduleShrinkAndRestore(cols, rows)
        }, 50),
      )
      return cleanup(() => {})
    }

    const rvSent = this.rv?.send({ type: 'repaint' }) === true
    let cancelRepaint = () => {}

    outerTimer = this.trackRepaintTimer(
      setTimeout(
        () => {
          this.pendingRepaintTimers.delete(outerTimer!)
          outerTimer = undefined
          cancelRepaint()
          scheduleShrinkAndRestore(cols, rows)
        },
        rvSent ? 50 : 0,
      ),
    )

    if (rvSent) {
      cancelRepaint = this.onRepaintDone.subscribe(() => {
        cancelRepaint()
        this.clearRepaintTimer(outerTimer)
        outerTimer = undefined
      })
    }

    return cleanup(() => cancelRepaint())
  }

  rosterEntry(): RosterEntry {
    return {
      pid: this.record.pid,
      procStart: this.procStart,
      sessionId: this.record.sessionId,
      rendezvousSock:
        this.rvSockPath ?? getRendezvousSockPath(this.dispatch.short),
      ptySock: this.record.legacy
        ? undefined
        : (this.ptySockPath ?? getPtySockPath(this.dispatch.short)),
      messagingSock: this.record.messagingSock,
      cliVersion: this.record.cliVersion,
      startedAt: this.record.startedAt,
      attempt: this.attempt,
      cwd: this.dispatch.cwd,
      worktreePath: this.dispatch.worktree?.path,
      dispatch: this.cappedDispatch(),
      pendingRespawn: this.phase.kind === 'upgrading' ? 'upgrade' : undefined,
      decModes: this.decModes.snapshot(),
      ...(this.rvAuthToken ? { rvAuth: this.rvAuthToken } : {}),
    }
  }

  cappedDispatch(): DispatchRequest {
    return JSON.parse(
      JSON.stringify(this.dispatch, (key, value) => {
        if (
          key === 'reattachEnv' ||
          key === 'attachStallRespawns' ||
          key === 'gatewayRouted' ||
          key === 'gatewayMarkUnreadable'
        )
          return undefined
        if (
          typeof value === 'string' &&
          value.length > CAPPED_DISPATCH_MAX_STR
        ) {
          return value.slice(0, CAPPED_DISPATCH_MAX_STR)
        }
        return value
      }),
    )
  }

  async reply(
    text: string,
    { nextTurn = false }: { nextTurn?: boolean } = {},
  ): Promise<boolean> {
    this.lastInputAt = monotonicNowMs()
    const state = readBgJobState(this.dispatch.short)
    const tempo = state?.tempo ?? this.record.tempo
    const blocked = tempo === 'blocked' || this.record.tempo === 'blocked'

    if (
      (!state || blocked || nextTurn) &&
      this.rv?.send({
        type: 'reply',
        text,
        ...(nextTurn ? { nextTurn } : {}),
      })
    ) {
      // Official 2.1.323 #2132 + 2.1.334 #523: replying to a blocked session
      // clears "Needs input" (and suggestedReply) under the own-state.json lock
      // so a concurrent suggestedReply save cannot flip the row back to blocked.
      if (blocked) {
        this.record.tempo = 'active'
        if (state && !isTerminalState(state)) {
          const short = this.dispatch.short
          void withOwnJobStateLock(short, () => {
            const latest = readBgJobState(short) ?? state
            if (isTerminalState(latest)) return
            writeBgJobState(short, {
              ...latest,
              tempo: 'active',
              needs: undefined,
              block: undefined,
              suggestedReply: undefined,
              updatedAt: new Date().toISOString(),
            })
          })
        }
      }
      return true
    }
    if (nextTurn || (blocked && this.dispatch.launch.mode !== 'exec')) {
      return false
    }

    if (this.pty) {
      const useBracketedPaste = this.dispatch.launch.mode !== 'exec'
      this.replyChain = this.replyChain
        .then(
          () =>
            new Promise<void>(resolve => {
              try {
                this.pty?.write(
                  useBracketedPaste ? `\x1B[200~${text}\x1B[201~` : text,
                )
              } catch {
                resolve()
                return
              }
              const timer = setTimeout(
                (r: () => void) => {
                  try {
                    this.pty?.write('\r')
                  } catch {
                    // PTY closed before CR write; keep replyChain healthy
                  }
                  r()
                },
                10,
                resolve,
              )
              timer.unref?.()
            }),
        )
        .catch(() => {
          // Never poison replyChain on transient PTY write failure
        })
      return true
    }

    return this.rv?.send({ type: 'reply', text }) ?? false
  }

  sendAttacherCaps(caps: AttacherCaps | null): boolean {
    return this.rv?.send({ type: 'attacher-caps', caps }) ?? false
  }

  // --- Lifecycle: kill / stop / shutdown ---

  shutdownWorker(): boolean {
    const sent = this.rv?.send({ type: 'shutdown' }) ?? false
    if (!sent) {
      this.sigtermWorker()
    } else {
      setTimeout(
        (w: BgWorker) => {
          const p = w.phase
          if (
            (p.kind === 'upgrading' ||
              (p.kind === 'retiring' && p.reason === 'grace')) &&
            !w.record.outcome
          ) {
            w.sigtermWorker()
          }
        },
        5000,
        this,
      ).unref()
    }
    return sent
  }

  sigtermWorker(): void {
    try {
      this.pty?.kill('SIGTERM')
    } catch {}
  }

  kill(
    sig: 'SIGTERM' | 'SIGKILL' = 'SIGTERM',
    outcome = 'killed',
    detail?: string,
  ): void {
    if (this.phase.kind === 'retired') return
    this.killOutcome = outcome
    if (detail) this.patch({ detail })
    this.transitionTo({ kind: 'retiring', reason: 'reap' })
    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
    if (this.seedIntentTimer) {
      clearTimeout(this.seedIntentTimer)
      this.seedIntentTimer = null
    }

    if (this.unverifiedSock) {
      killPtyHost(this.unverifiedSock, this.unverifiedPtyAuthToken).finally(
        () => this.settle(this.killOutcome),
      )
      return
    }

    if (this.pty) {
      try {
        this.pty.kill(sig)
      } catch {}
    } else if (
      this.record.pid &&
      verifyProcessIdentityBeforeKill(this.record.pid, this.procStart) ===
        'safe'
    ) {
      try {
        process.kill(-this.record.pid, sig)
      } catch {
        try {
          process.kill(this.record.pid, sig)
        } catch {}
      }
    }

    if (!this.pty) this.settle(this.killOutcome)
  }

  stop(): void {
    if (this.phase.kind === 'retiring' && this.phase.reason === 'reap') {
      this.settle(this.killOutcome)
    } else if (
      this.phase.kind === 'retiring' &&
      this.phase.reason === 'grace'
    ) {
      this.settle('done')
    } else if (this.phase.kind !== 'retired') {
      this.transitionTo({ kind: 'retiring', reason: 'stop' })
    }

    if (this.backoffTimer) {
      clearTimeout(this.backoffTimer)
      this.backoffTimer = null
    }
    this.clearAllRepaintTimers()
    this.clearLiveness()
    this.offData?.dispose()
    this.offExit?.dispose()
    this.execTracker?.dispose()
    this.execTracker = undefined
    this.pty?.dispose()
    this.pty = undefined
  }

  // --- Lifecycle: respawn / retire ---

  async respawnIfIdleStale(
    pinned?: Set<string>,
    trigger = 'sweep',
  ): Promise<{ respawned: boolean; reason?: string }> {
    if (this.dispatch.launch.mode === 'exec')
      return { respawned: false, reason: 'not-stale' }
    if (this.isTransitioning) return { respawned: false, reason: 'in-progress' }
    if (this.record.outcome) return { respawned: false, reason: 'no-state' }
    if (this.heldOnGateway) {
      this.noteHeldOnGateway(trigger)
      return { respawned: false, reason: 'not-stale' }
    }
    if (this.attachers.size > 0) return { respawned: false, reason: 'attached' }

    const state = readBgJobState(this.dispatch.short)
    if (
      this.isTransitioning ||
      this.record.outcome ||
      this.attachers.size > 0
    ) {
      return { respawned: false, reason: 'in-progress' }
    }
    if (!state) return { respawned: false, reason: 'no-state' }
    if (isTerminalState(state) && !pinned?.has(this.dispatch.short)) {
      return { respawned: false, reason: 'settled' }
    }
    if (!state.cliVersion || state.cliVersion === MACRO.VERSION) {
      return { respawned: false, reason: 'not-stale' }
    }
    if (!isTerminalState(state) && state.tempo !== 'idle') {
      return { respawned: false, reason: 'busy' }
    }

    if (!this.transitionTo({ kind: 'upgrading' })) {
      return { respawned: false, reason: 'in-progress' }
    }
    this.onState.emit({ pid: this.record.pid })
    this.shutdownWorker()
    return { respawned: true }
  }

  async retireIfSettled(
    graceMs: number,
    pinned?: Set<string>,
    bridgeGraceMs: number = graceMs,
    {
      shedMonitoringOnly = false,
      immediateOnEmptyQuit = false,
    }: {
      shedMonitoringOnly?: boolean
      immediateOnEmptyQuit?: boolean
    } = {},
  ): Promise<{
    retired: boolean
    reason?: string
    cause?: string
    idleMs?: number
  }> {
    // SEA zF.retireIfSettled — reclaim idle/blocked/stale non-exec workers (#155)
    if (this.isTransitioning) return { retired: false, reason: 'in-progress' }
    if (this.record.outcome) return { retired: false, reason: 'no-state' }
    if (this.attachers.size > 0) return { retired: false, reason: 'attached' }
    // densable exe(dispatch) = CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST
    if (this.dispatch.env?.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST) {
      return { retired: false, reason: 'host-managed' }
    }
    if (!immediateOnEmptyQuit && pinned?.has(this.dispatch.short))
      return { retired: false, reason: 'pinned' }
    if (
      !immediateOnEmptyQuit &&
      this.adoptedAt !== undefined &&
      monotonicNowMs() - this.adoptedAt < RECENT_ADOPT_GRACE_MS
    ) {
      return { retired: false, reason: 'recent-adopt' }
    }
    if (
      !immediateOnEmptyQuit &&
      this.lastInputAt !== undefined &&
      monotonicNowMs() - this.lastInputAt < graceMs
    ) {
      return { retired: false, reason: 'recent-input' }
    }

    const state = readBgJobState(this.dispatch.short)
    if (this.isTransitioning || this.attachers.size > 0) {
      return { retired: false, reason: 'in-progress' }
    }
    if (
      !immediateOnEmptyQuit &&
      this.lastInputAt !== undefined &&
      monotonicNowMs() - this.lastInputAt < graceMs
    ) {
      return { retired: false, reason: 'recent-input' }
    }

    if (!state) {
      // Spare session with no state — retire if old enough
      if (
        this.dispatch.source === 'spare' &&
        Date.now() - this.dispatch.createdAt > graceMs
      ) {
        if (!this.transitionTo({ kind: 'retiring', reason: 'grace' })) {
          return { retired: false, reason: 'in-progress' }
        }
        this.shutdownWorker()
        return { retired: true }
      }
      return { retired: false, reason: 'no-state' }
    }

    // Empty idle session (no name, no intent, blocked) — SEA empty-idle / #340 empty-quit
    if (
      this.dispatch.source !== 'shell' &&
      !state.name &&
      !state.intent &&
      !state.worktreePath &&
      state.template === 'bg' &&
      ((state.state === 'working' && state.tempo === 'blocked') ||
        (immediateOnEmptyQuit &&
          state.state === 'stopped' &&
          state.detail === 'empty-quit')) &&
      !((state.inFlight?.tasks ?? 0) > 0)
    ) {
      const createdAtMs = Date.parse(state.createdAt)
      const updatedAtMs = Date.parse(state.updatedAt)
      const age =
        Date.now() - (updatedAtMs > createdAtMs ? updatedAtMs : createdAtMs)
      if (immediateOnEmptyQuit) {
        // Official 2.1.326 #340: quitting with Ctrl+C×2, Ctrl+D×2, or `/exit`
        // after pressing `←` in an empty conversation immediately retires the
        // session (`empty-quit`) instead of leaving it running for 5 minutes.
        if (state.bridgeSessionId) {
          return { retired: false, reason: 'bridged' }
        }
        if (
          (state.inFlight?.tasks ?? 0) !== 0 ||
          (state.inFlight?.queued ?? 0) !== 0
        ) {
          return { retired: false, reason: 'inflight' }
        }
        if (
          (state.needs !== undefined && state.needs !== 'input') ||
          state.queuedPrompt
        ) {
          return { retired: false, reason: 'not-empty' }
        }
      } else if (age < EMPTY_IDLE_GRACE_MS) {
        return { retired: false, reason: 'empty-idle-grace' }
      }
      if (!this.transitionTo({ kind: 'retiring', reason: 'grace' })) {
        return { retired: false, reason: 'in-progress' }
      }
      this.deleteJobDirOnSettle = true
      const cause = immediateOnEmptyQuit ? 'empty-quit' : 'empty-idle'
      this.shutdownWorker()
      return { retired: true, cause, idleMs: age }
    }
    if (immediateOnEmptyQuit) {
      return { retired: false, reason: 'not-empty' }
    }

    const hostVersion = typeof MACRO !== 'undefined' ? MACRO.VERSION : undefined
    const eligible = isEligibleForRetire(state, {
      launchMode: this.dispatch.launch.mode,
      workerCliVersion: this.record.cliVersion,
      hostCliVersion: hostVersion,
    })
    const updatedAtMs = Date.parse(state.updatedAt)
    const needsOther =
      state.tempo === 'blocked' &&
      state.state !== 'blocked' &&
      state.needs !== undefined &&
      state.needs !== 'permission'
    const staleRetire =
      this.isVersionStale &&
      !(
        this.record.cliVersion &&
        hostVersion &&
        isNewerCliVersion(this.record.cliVersion, hostVersion)
      ) &&
      this.dispatch.launch.mode !== 'exec' &&
      state.tempo !== 'active' &&
      !needsOther &&
      !state.routine &&
      (state.inFlight?.tasks ?? 0) -
        (state.inFlight?.drainableMonitors ?? 0) ===
        0 &&
      (state.inFlight?.queued ?? 0) === 0 &&
      !(state.inFlight?.kinds ?? []).includes('session_cron') &&
      updatedAtMs < Date.now() - graceMs

    if (!eligible && !staleRetire) {
      return { retired: false, reason: 'not-settled' }
    }

    const drainableMonitors =
      shedMonitoringOnly || staleRetire
        ? (state.inFlight?.drainableMonitors ?? 0)
        : 0
    const kinds = (state.inFlight?.kinds ?? []).filter(
      k => k !== 'artifact_watch' || drainableMonitors === 0,
    )
    const detritusOnly =
      isTerminalState(state) &&
      state.tempo !== 'active' &&
      kinds.length > 0 &&
      kinds.every(k => (RETIRE_DETRITUS_KINDS as readonly string[]).includes(k))
    const defaultInflight = staleRetire ? 0 : 1
    if (
      (state.inFlight?.queued ?? defaultInflight) > 0 ||
      ((state.inFlight?.tasks ?? defaultInflight) - drainableMonitors > 0 &&
        !detritusOnly)
    ) {
      return { retired: false, reason: 'inflight' }
    }
    if (kinds.includes('session_cron')) {
      return { retired: false, reason: 'session-cron' }
    }
    if (state.routine) return { retired: false, reason: 'routine' }
    // Keep legacy helper referenced for backward-compatible invariants
    void hasBlockingInFlight

    const effectiveGrace = state.bridgeSessionId
      ? Math.max(graceMs, bridgeGraceMs)
      : graceMs
    const elapsed = state.updatedAt
      ? Date.now() - Date.parse(state.updatedAt)
      : undefined
    if (!elapsed || elapsed < effectiveGrace)
      return { retired: false, reason: 'grace' }

    if (!this.transitionTo({ kind: 'retiring', reason: 'grace' })) {
      return { retired: false, reason: 'in-progress' }
    }
    this.shutdownWorker()
    return { retired: true }
  }

  // --- Spawn logic ---

  async doSpawn(reattachEnv?: Record<string, string>): Promise<void> {
    this.attempt++
    this.workerReady = false
    this.preInitOutputText = undefined
    this.resizeDeferred = false
    this.ringSpawnMark = this.ring.length
    this.lastSpawnAt = Date.now()

    const dispatch = this.dispatch
    const jobDir = getJobDirPath(dispatch.short)
    await mkdir(jobDir, { recursive: true }).catch(() => {})
    clearExitFiles(jobDir)
    await hydrateGatewayMark(dispatch)
    if (!isBgGatewayMarkEnabled()) {
      delete dispatch.gatewayRouted
      delete dispatch.gatewayMarkUnreadable
      void clearGatewayMark(dispatch.short)
    } else if (
      dispatch.gatewayRouted &&
      (dispatch.gatewayMarkUnreadable !== undefined ||
        !hasGatewayInMergedWorkerEnv(dispatch))
    ) {
      // Official 2.1.326 #14: a background session marked `gateway-routed`
      // whose exported LLM gateway is missing (after crash, reopen from
      // another folder, or daemon lacking it) MUST stop before any model
      // request instead of silently sending traffic to the default endpoint.
      this.gatewayLostLatch = true
      writeExitCause(BG_GATEWAY_LOST_EXIT_CAUSE, jobDir)
      writeExitDetail(
        BG_GATEWAY_LOST_EXIT_CAUSE,
        BG_GATEWAY_LOST_DETAIL,
        jobDir,
      )
      logForDebugging(
        `[bg] stopping ${dispatch.short} before spawn: gateway-routed session lost its exported LLM gateway`,
        { level: 'warn' },
      )
      this.settle('failed')
      return
    }

    // Write auth snapshot for the worker
    const authPath =
      dispatch.launch.mode === 'exec'
        ? undefined
        : await writeAuthSnapshot(dispatch.short, this.getAuthSnapshot)

    const resumeSessionId =
      dispatch.launch.mode === 'resume' ? dispatch.launch.sessionId : undefined
    let transcriptExists = false
    let sourceGone = false
    let sessionId = dispatch.sessionId
    let respawnFlags = dispatch.respawnFlags

    if (this.attempt > 1) {
      const state = readBgJobState(dispatch.short)
      sessionId = state?.resumeSessionId ?? dispatch.sessionId
      respawnFlags = state?.respawnFlags ?? dispatch.respawnFlags
      // Check if transcript exists for resume
      transcriptExists = await checkTranscriptExists(sessionId, dispatch.cwd)
      sourceGone =
        !transcriptExists &&
        resumeSessionId !== undefined &&
        !(await checkTranscriptExists(resumeSessionId, dispatch.cwd))
      if (!transcriptExists) {
        // Remove stale transcript
        const transcriptPath = await getTranscriptPath(sessionId, dispatch.cwd)
        if (transcriptPath) await unlink(transcriptPath).catch(() => {})
      }
    }

    if (
      this.phase.kind === 'retiring' ||
      this.phase.kind === 'retired' ||
      this.record.outcome
    )
      return
    if (sourceGone) {
      this.patch({
        state: 'crashed',
        detail: `source session ${resumeSessionId} not found`,
      })
      this.settle('crashed')
      return
    }

    if (!this.spawnPty) {
      this.patch({
        state: 'crashed',
        detail: 'Bun.Terminal unavailable (running under Node?)',
      })
      this.settle('crashed')
      return
    }

    // Build args and env
    const argv = buildWorkerArgs(
      dispatch,
      this.attempt,
      transcriptExists,
      sessionId,
      respawnFlags,
    )
    this.rvAuthToken =
      dispatch.launch.mode === 'exec' ? undefined : mintPtyAuthToken()
    const env = buildWorkerEnv(
      dispatch,
      jobDir,
      authPath,
      this.rvSockPath ?? getRendezvousSockPath(dispatch.short),
      this.rvAuthToken,
    )
    if (this.attempt > 1 && transcriptExists) {
      env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN = '1'
    }
    if (reattachEnv) Object.assign(env, reattachEnv)
    // official Yk()&&{CLAUDE_CODE_RESTRICTED:"1"} @202357703
    Object.assign(env, restrictedSpawnEnv())

    const cols = this.ptyCols || (dispatch.cols ?? 200)
    const rows = this.ptyRows || (dispatch.rows ?? 50)

    let ptyConn: PtyConnection | undefined
    let cmd = ''
    let prefixArgs: string[] = []
    try {
      // densable: mode==="exec" ? {cmd:KI(launch.cmd), prefixArgs:[]} : XA(cli)
      const spec =
        dispatch.launch.mode === 'exec'
          ? {
              cmd: dispatch.launch.cmd || shellExecSpec('true').cmd,
              prefixArgs: [] as string[],
            }
          : getBinaryPath({ pinToCurrentBinary: true })
      cmd = spec.cmd
      prefixArgs = spec.prefixArgs
      ptyConn = this.spawnPty(cmd, [...prefixArgs, ...argv], {
        cols,
        rows,
        cwd: dispatch.cwd,
        env,
        ptySock: this.ptySockPath ?? getPtySockPath(dispatch.short),
        short: dispatch.short,
      })
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        const isExec = dispatch.launch.mode === 'exec'
        const [cwdExists, binaryMissing] = await Promise.all([
          access(dispatch.cwd)
            .then(() => true)
            .catch(() => false),
          isExec
            ? Promise.resolve(false)
            : access(getBinaryPath({ pinToCurrentBinary: true }).cmd).then(
                () => false,
                e => (e as NodeJS.ErrnoException).code === 'ENOENT',
              ),
        ])
        if (this.record.outcome) return
        if (!cwdExists) {
          this.settleCwdGone('cold')
          return
        }
        if (!isExec && binaryMissing) {
          const fallback = await findFallbackVersionsBinary()
          logEvent('tengu_bg_daemon_spawn_versions_fallback', {
            found: fallback !== null,
          })
          if (fallback !== null && fallback !== cmd) {
            try {
              ptyConn = this.spawnPty(fallback, [...prefixArgs, ...argv], {
                cols,
                rows,
                cwd: dispatch.cwd,
                env,
                ptySock: this.ptySockPath ?? getPtySockPath(dispatch.short),
                short: dispatch.short,
              })
            } catch {
              ptyConn = undefined
            }
          }
        }
        if (ptyConn) {
          // Recovered via fallback versions binary
        } else {
          const detail = isExec
            ? `${dispatch.launch.cmd}: command not found`
            : binaryMissing
              ? 'daemon binary was deleted (upgrade in progress) — run your command again to use the new version'
              : `Couldn't start the session. Run \`claude daemon stop --any\` (ends background sessions), then run your command again. (${(err as Error).message ?? String(err)})`
          this.patch({ state: 'crashed', detail })
          const msg = `\r\n\x1B[2m[${detail}]\x1B[0m\r\n`
          this.pushRing(msg)
          this.onStream.emit(msg)
          this.settle('crashed')
          return
        }
      } else {
        this.scheduleRespawn(String((err as Error).message ?? err))
        return
      }
    }

    if (dispatch.launch.mode === 'exec') {
      this.execTracker?.dispose()
      this.execTracker = createExecTracker(jobDir)
      this.workerReady = true
    }

    this.wirePty(ptyConn)
    this.rv?.close()
    this.rv = undefined
    this.lastRvHeartbeat = undefined
    this.stalledLogged = false
    this.connectRv()
    this.patch({
      pid: ptyConn.pid,
      attempt: this.attempt,
      state: this.attempt > 1 ? 'resuming' : 'running',
      detail: '',
      cliVersion: MACRO.VERSION,
    })

    getProcessStartTime(ptyConn.pid, { skipCache: true }).then(start => {
      if (
        !start ||
        this.record.pid !== ptyConn.pid ||
        this.isDetached ||
        this.record.outcome
      )
        return
      this.procStart = start
      this.patch({ pid: ptyConn.pid })
    })
  }

  // --- Wire PTY connection ---

  wirePty(conn: PtyConnection): void {
    this.pty = conn
    this.transitionTo({ kind: 'running' })
    this.decModes = createDecModeTracker()
    this.hasDrawn = false

    conn.onResume?.(() => {
      this.rv?.send({ type: 'repaint' })
    })

    this.offData = conn.onData((data: string) => {
      if (
        this.decModes.feed(data, () => {
          this.hasDrawn = true
        }) &&
        this.record.pid
      ) {
        this.onState.emit({ pid: this.record.pid })
      }
      this.execTracker?.feed(data)
      this.pushRing(
        data.includes(DETACH_SEQ) ? data.replaceAll(DETACH_SEQ, '') : data,
      )
      this.onStream.emit(data)
    })

    let exitHandled = false
    this.offExit = conn.onExit(({ exitCode, signal }) => {
      if (exitHandled) return
      exitHandled = true
      this.offData?.dispose()
      this.execLastLine = this.execTracker?.lastLine
      this.execTracker?.dispose()
      this.execTracker = undefined
      this.pty = undefined
      this.onExit(exitCode, signal)
    })
  }

  // --- Ring buffer ---

  private pushRing(data: string): void {
    this.ring.push(data)
    this.ringBytes += data.length
    if (this.ringBytes > RING_MAX_BYTES * 1.25 && this.ring.length > 1) {
      let trimIdx = 0
      let trimBytes = 0
      while (
        this.ringBytes - trimBytes > RING_MAX_BYTES &&
        trimIdx < this.ring.length - 1
      ) {
        trimBytes += this.ring[trimIdx]!.length
        trimIdx++
      }
      this.ring.splice(0, trimIdx)
      this.ringBytes -= trimBytes
      this.ringSpawnMark = Math.max(0, this.ringSpawnMark - trimIdx)
    }
  }

  // --- State patch ---

  patch(updates: Record<string, unknown>): void {
    Object.assign(this.record, updates)
    this.onState.emit(updates)
  }

  // --- Exit handler ---

  private onExit(code: number, signal?: string): void {
    this.clearAllRepaintTimers()
    if (this.isDetached) return
    if (this.phase.kind === 'retired') return

    const uptime = this.lastSpawnAt ? Date.now() - this.lastSpawnAt : undefined
    const isFastCrash =
      uptime !== undefined && uptime < FAST_CRASH_MS && code !== 0

    if (isFastCrash) this.fastCrashStreak++
    else this.fastCrashStreak = 0

    const tooManyFastCrashes = this.fastCrashStreak >= 3
    const jobDir = getJobDirPath(this.dispatch.short)
    this.preInitOutputText = undefined
    const preInitError = this.workerReady ? undefined : this.preInitErrorTail()
    const exitCause = code !== 0 ? readExitCause(jobDir) : undefined
    const exitDetailRaw = exitCause
      ? readExitDetail(jobDir, exitCause)
      : undefined
    const exitDetail = exitDetailRaw
      ? formatExitDetail(exitDetailRaw)
      : undefined
    const sameExitCause =
      isFastCrash && !!exitCause && exitCause === this.lastExitCause
    this.lastExitCause = isFastCrash ? exitCause : undefined

    const shortCause = exitCause
      ? stripAnsi(exitCause).replace(/\s+/g, ' ').trim().slice(0, 80) ||
        undefined
      : undefined
    const detail = preInitError
      ? ` — ${exitDetail ?? preInitError}`
      : (exitDetail ?? shortCause)
        ? ` — ${exitDetail ?? shortCause}`
        : ''
    const isExecInterrupt =
      this.dispatch.launch.mode === 'exec' &&
      (signal === 'SIGINT' || signal === 'SIGQUIT')
    const isSessionIdTaken = exitCause === 'session_id_taken'

    let outcome: string | undefined

    if (this.phase.kind === 'retiring' && this.phase.reason === 'reap') {
      outcome = this.killOutcome
    } else if (
      this.phase.kind === 'retiring' &&
      this.phase.reason === 'grace'
    ) {
      outcome = 'done'
    } else if (this.phase.kind === 'upgrading') {
      outcome = undefined // Will respawn
    } else if (code === 0) {
      outcome = 'done'
    } else if (this.dispatch.launch.mode === 'exec') {
      outcome = isExecInterrupt ? 'killed' : 'crashed'
    } else if (
      isSessionIdTaken ||
      (!this.workerReady && (this.attempt >= 2 || preInitError)) ||
      tooManyFastCrashes ||
      sameExitCause ||
      this.attempt >= MAX_RESPAWN_ATTEMPTS
    ) {
      outcome = 'crashed'
    }

    // Handle retiring phase
    if (this.phase.kind === 'retiring') {
      this.settle(this.phase.reason === 'reap' ? this.killOutcome : 'done')
      return
    }

    // Handle upgrading phase — respawn with fresh binary
    if (this.phase.kind === 'upgrading') {
      this.transitionTo({ kind: 'spawning' })
      this.attempt = 1
      this.fastCrashStreak = 0
      this.lastExitCause = undefined
      this.patch({ pid: 0, state: 'starting', detail: 'upgrading' })
      this.procStart = undefined
      this.buildBridgeReattachEnvFromState().then(env => this.doSpawn(env))
      return
    }

    // Clean exit
    if (code === 0) {
      if (this.dispatch.launch.mode === 'exec') {
        this.patch({ detail: this.execLastLine || '(no output)' })
      }
      this.settle('done')
      return
    }

    // Exec mode crash
    const exitDesc = signal ? `${signal} (${code})` : `exit ${code}`
    if (this.dispatch.launch.mode === 'exec') {
      const lastLine = this.execLastLine
      this.patch({
        state: isExecInterrupt ? 'stopped' : 'crashed',
        detail: lastLine ? `${exitDesc} — ${lastLine}` : `${exitDesc}${detail}`,
      })
      this.settle(isExecInterrupt ? 'killed' : 'crashed')
      return
    }

    // Official 2.1.326 #33 / 2.1.328: latch sessionIdTaken on `session_id_taken`
    // exit so wireWorkerLifecycle persists `sessionIdTaken: true` and respawn
    // allocates a fresh UUID instead of colliding with the live holder.
    if (isSessionIdTaken) {
      this.sessionIdTakenLatch = true
      const takenMsg =
        exitDetail ??
        'Session ID is already in use by another live Claude session'
      this.patch({ state: 'crashed', detail: takenMsg })
      this.settle('crashed')
      return
    }

    // CWD gone check for spare sessions
    if (!this.workerReady && exitCause === 'spare_postclaim:ENOENT') {
      try {
        accessSync(this.dispatch.cwd)
      } catch {
        this.settleCwdGone('spare')
        return
      }
    }

    // Pre-init crash or too many attempts
    if (!this.workerReady && (this.attempt >= 2 || preInitError)) {
      const privacyHint = formatMacOsPreInitPrivacyHint({
        exitCause,
        preInitOutputText: this.preInitOutputText,
        cwd: this.dispatch.cwd,
      })
      this.patch({
        state: 'crashed',
        detail: `${exitDesc} before init${privacyHint || detail}`,
      })
      this.settle('crashed')
      return
    }

    // Fast crash loop
    if (tooManyFastCrashes || sameExitCause) {
      this.patch({
        state: 'crashed',
        detail: sameExitCause
          ? `${exitDesc} ×${this.attempt}${detail}`
          : `${exitDesc} within ${FAST_CRASH_MS / 1000}s of spawn ×${this.fastCrashStreak}${detail}`,
      })
      this.settle('crashed')
      return
    }

    // Schedule respawn
    this.scheduleRespawn(`${exitDesc}${detail}`)
  }

  // --- Settle helpers ---

  private settleCwdGone(via: string): void {
    const detail = `working directory no longer exists: ${this.dispatch.cwd}`
    this.patch({ state: 'crashed', detail })
    const msg = `\r\n\x1B[2m[${detail} — this job cannot be respawned]\x1B[0m\r\n`
    this.pushRing(msg)
    this.onStream.emit(msg)
    this.settle('crashed')
  }

  private async buildBridgeReattachEnvFromState(): Promise<
    Record<string, string> | undefined
  > {
    // densable EAt from job state — includes owner + noHistoryBackfill (q5o fields).
    const state = readBgJobState(this.dispatch.short)
    if (!state) return undefined
    return buildBridgeReattachEnv(
      state.bridgeSessionId,
      state.bridgeSessionSeq,
      state.bridgeOutboundOnly,
      state.bridgeSessionGroupingId,
      {
        ownerAccountUuid: state.bridgeOwnerAccountUuid,
        ownerOrganizationUuid: state.bridgeOwnerOrganizationUuid,
        noHistoryBackfill: state.bridgeNoHistoryBackfill,
      },
    )
  }

  private scheduleRespawn(reason: string): void {
    const decision = classifyBetweenTurnCrashRespawn({
      state: readBgJobState(this.dispatch.short),
      attachersCount: this.attachers.size,
      isPinned: isSessionPinned(this.dispatch.short),
      attempt: this.attempt,
    })
    if (decision.action === 'settle') {
      this.patch({ state: 'crashed', detail: decision.notice })
      const noticeMsg = `\r\n\x1B[2m[${decision.notice}]\x1B[0m\r\n`
      this.pushRing(noticeMsg)
      this.onStream.emit(noticeMsg)
      this.settle(decision.outcome)
      return
    }
    if (decision.action === 'respawn') {
      this.attempt = 1
    }
    if (this.attempt >= MAX_RESPAWN_ATTEMPTS) {
      const detail = `${reason} — not restarted; run \`claude --resume\` to continue`
      this.patch({ state: 'crashed', detail })
      const noticeMsg = `\r\n\x1B[2m[${detail}]\x1B[0m\r\n`
      this.pushRing(noticeMsg)
      this.onStream.emit(noticeMsg)
      this.settle('crashed')
      return
    }

    if (this.phase.kind === 'running') this.transitionTo({ kind: 'spawning' })
    this.patch({ pid: 0, state: 'crashed', detail: `${reason}; respawning` })
    this.procStart = undefined

    const msg = `\r\n\x1B[2m[worker crashed (${reason}) — respawning…]\x1B[0m\r\n`
    this.pushRing(msg)
    this.onStream.emit(msg)

    this.backoffTimer = setTimeout(() => {
      this.backoffTimer = null
      if (this.phase.kind !== 'retiring' && this.phase.kind !== 'retired') {
        this.doSpawn()
      }
    }, RESPAWN_BACKOFF_MS)
    this.backoffTimer.unref()
  }

  settle(outcome: string): void {
    if (this.record.outcome) return
    this.transitionTo({ kind: 'retired', outcome })
    this.clearLiveness()
    this.patch({ outcome, settledAt: Date.now(), tempo: 'idle' })
    this.onSettle.emit(outcome)
  }

  // --- Rendezvous + PID poll ---

  private connectRv(): void {
    if (this.rv || this.isDetached || this.record.outcome) return
    if (this.dispatch.launch.mode === 'exec') {
      this.startPidPoll()
      return
    }
    this.rv = connectRendezvous(
      this.rvSockPath ?? getRendezvousSockPath(this.dispatch.short),
      msg => {
        if (msg.type === 'heartbeat') {
          this.lastRvHeartbeat = monotonicNowMs()
          this.rvHeartbeatTracker = createSleepAwareElapsedTracker({
            maxTickJumpMs: PID_POLL_INTERVAL_MS * 3,
          })
        } else if (msg.type === 'done') {
          this.settle(msg.outcome as string)
        } else if (msg.type === 'state') {
          this.patch(msg.patch as Record<string, unknown>)
        } else if (msg.type === 'detach-request') {
          this.onStream.emit(encodeDetachMsg(msg.msg as string | undefined))
        } else if (msg.type === 'repaint-done') {
          this.onRepaintDone.emit()
        }
      },
      () => void this.checkPid(),
      () => {
        this.workerReady = true
        if (this.resizeDeferred) {
          this.resizeDeferred = false
          this.resize(this.ptyCols, this.ptyRows)
        }
        if (this.attachers.size > 0) {
          const last = [...this.attachers.values()].at(-1)!
          const hyperlinks = resolveAttacherHyperlinks(last.caps)
          const capsToSend =
            last.caps || hyperlinks !== undefined
              ? {
                  ...(last.caps ?? {}),
                  ...(hyperlinks !== undefined ? { hyperlinks } : {}),
                }
              : null
          this.sendAttacherCaps(capsToSend)
          // RV just connected and attacher is waiting — trigger repaint immediately
          this.rv?.send({ type: 'repaint' })
        } else {
          this.sendAttacherCaps(null)
        }
        // Inject initial prompt via RV reply (official: daemon sends reply after RV ready)
        if (this.attempt === 1 && this.dispatch.seed?.intent) {
          if (this.seedIntentTimer) {
            clearTimeout(this.seedIntentTimer)
            this.seedIntentTimer = null
          }
          this.seedIntentTimer = setTimeout(() => {
            this.seedIntentTimer = null
            if (this.record.outcome || this.isDetached) return
            this.rv?.send({ type: 'reply', text: this.dispatch.seed!.intent! })
          }, 500)
          this.seedIntentTimer.unref?.()
        }
      },
      this.rvAuthToken,
    )
    this.startPidPoll()
  }

  private startPidPoll(): void {
    if (this.pidPoll) return
    this.lastCheckPidAt = monotonicNowMs()
    this.checkPidClock = createSleepAwareElapsedTracker({
      maxTickJumpMs: PID_POLL_INTERVAL_MS * 3,
    })
    this.pidPoll = setInterval(
      () => void this.checkPid(true),
      PID_POLL_INTERVAL_MS,
    )
    this.pidPoll.unref()
  }

  private async pidRecycledAsync(): Promise<boolean> {
    if (!this.procStart || !this.record.pid) return false
    const current = await getProcessStartTime(this.record.pid)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { processStartIdentityEquals } =
      require('../utils/genericProcessUtils.js') as typeof import('../utils/genericProcessUtils.js')
    return !processStartIdentityEquals(this.procStart, current)
  }

  /**
   * densable 2.1.247 failIfHostExited — unreaped PTY host (Z/X) → SIGKILL failed.
   * via is official "attach" | "poll".
   */
  async failIfHostExited(via: string): Promise<boolean> {
    const pid = this.record.pid
    if (!pid || this.record.outcome || this.isKilling || !this.pty) {
      return false
    }
    const state = await getHostProcessState(pid)
    if (!isUnreapedHostDeadState(state)) return false
    if (
      this.record.outcome ||
      this.isKilling ||
      !this.pty ||
      this.record.pid !== pid
    ) {
      return false
    }
    logForDebugging(
      `bg: ${this.dispatch.short} pty host pid=${pid} has exited but is unreaped (state ${state}) via=${via} \u2014 reaping it and marking the session failed`,
      { level: 'warn' },
    )
    logEvent('tengu_bg_ptyhost_zombie', {
      uptimeMs: Date.now() - this.record.startedAt,
      attachers: this.attachers.size,
    })
    this.kill(
      'SIGKILL',
      'failed',
      hostDeadKillDetail(this.dispatch.launch.mode),
    )
    return true
  }

  private async checkPid(fromPoll = false): Promise<void> {
    if (this.record.outcome || !this.record.pid) return

    const nowMono = monotonicNowMs()
    const elapsed = nowMono - this.lastCheckPidAt
    this.lastCheckPidAt = nowMono
    const sleptBefore = this.checkPidClock.sleptMs()
    this.checkPidClock.sample()
    const sleptNow = this.checkPidClock.sleptMs()
    const wasSuspended =
      elapsed > PID_POLL_INTERVAL_MS * 3 || sleptNow > sleptBefore

    // If machine was suspended, reset heartbeat clock so wake-from-sleep jumps
    // never spuriously trigger stall detection (#340).
    if (wasSuspended && this.lastRvHeartbeat !== undefined) {
      this.lastRvHeartbeat = monotonicNowMs()
      this.rvHeartbeatTracker = createSleepAwareElapsedTracker({
        maxTickJumpMs: PID_POLL_INTERVAL_MS * 3,
      })
    }

    // densable checkPid: kill(0) only when !pty (gold-15-kill-0).
    if (!this.pty) {
      try {
        process.kill(this.record.pid, 0)
      } catch {
        this.settle(this.isKilling ? 'killed' : 'crashed')
        return
      }
    }

    // Stall detection using sleep-aware elapsed time (#340)
    const hb = this.lastRvHeartbeat
    const activeSinceHeartbeat =
      this.rvHeartbeatTracker !== null
        ? this.rvHeartbeatTracker.elapsedMs()
        : hb !== undefined
          ? monotonicNowMs() - hb
          : 0
    if (
      !wasSuspended &&
      !this.stalledLogged &&
      hb !== undefined &&
      activeSinceHeartbeat > STALLED_THRESHOLD_MS
    ) {
      const state = readBgJobState(this.dispatch.short)
      if (
        !this.stalledLogged &&
        (state?.tempo ?? this.record.tempo) === 'active'
      ) {
        this.stalledLogged = true
      }
    }

    // densable 2.1.247: if (this.pty) failIfHostExited("poll"); return
    if (this.pty) {
      await this.failIfHostExited('poll')
      return
    }
    if (fromPoll && this.pidPollTick++ % 12 !== 0) return
    if (await this.pidRecycledAsync()) {
      if (this.record.outcome || this.pty) return
      this.settle(this.isKilling ? 'killed' : 'crashed')
    }
  }

  private clearLiveness(): void {
    if (this.seedIntentTimer) {
      clearTimeout(this.seedIntentTimer)
      this.seedIntentTimer = null
    }
    if (this.pidPoll) {
      clearInterval(this.pidPoll)
      this.pidPoll = null
    }
    this.rv?.close()
    this.rv = undefined
    this.lastRvHeartbeat = undefined
    this.stalledLogged = false
  }
}

// ---------------------------------------------------------------------------
// Attacher Entry type (used by attach handler)
// ---------------------------------------------------------------------------

export interface AttacherCaps {
  hyperlinks?: boolean
  isGhosttyXtv?: boolean
  [key: string]: unknown
}

/**
 * Check whether `short` is pinned in `~/.claude/pins.json` (#1244).
 */
export function isSessionPinned(short: string): boolean {
  try {
    const pinsPath = join(getClaudeConfigHomeDir(), 'pins.json')
    const parsed = JSON.parse(readFileSync(pinsPath, 'utf-8'))
    return Array.isArray(parsed) && parsed.includes(short)
  } catch {
    return false
  }
}

/**
 * Gold `UJe` @295950995 — resolve hyperlink support from attacherCaps()?.hyperlinks
 * first, falling back to FORCE_HYPERLINK env var when unset.
 */
export function resolveAttacherHyperlinks(
  caps: AttacherCaps | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean | undefined {
  const fromCaps = caps?.hyperlinks
  if (fromCaps !== undefined) return fromCaps
  const force = env.FORCE_HYPERLINK
  if (!force) return undefined
  const lower = force.trim().toLowerCase()
  const isFalsy =
    lower === '0' || lower === 'false' || lower === 'no' || lower === 'off'
  return !(isFalsy || parseInt(force, 10) === 0)
}

export interface AttacherEntry {
  cols: number
  rows: number
  caps?: AttacherCaps
  kick: () => void
  repaint?: () => void
}

// ---------------------------------------------------------------------------
// Build worker args — official e64
// ---------------------------------------------------------------------------

/**
 * densable $F_(command) — shell argv for Fleet `!cmd` / launch.mode exec.
 * SHELL -c / Windows COMSPEC /c / /bin/sh -c.
 */
export function shellExecSpec(command: string): {
  cmd: string
  args: string[]
} {
  const shell = process.env.SHELL
  if (shell) return { cmd: shell, args: ['-c', command] }
  if (process.platform === 'win32') {
    return {
      cmd: process.env.COMSPEC || 'cmd.exe',
      args: ['/d', '/s', '/c', command],
    }
  }
  return { cmd: '/bin/sh', args: ['-c', command] }
}

export function buildWorkerArgs(
  dispatch: DispatchRequest,
  attempt: number,
  transcriptExists: boolean,
  sessionId: string,
  respawnFlags: string[],
): string[] {
  // densable J2d: if (mode==="exec") return launch.args.map(KI)
  if (dispatch.launch.mode === 'exec') return dispatch.launch.args ?? []
  if (attempt > 1 && transcriptExists)
    return ['--resume', sessionId, ...respawnFlags]
  if (dispatch.launch.mode === 'resume') {
    return [
      ...(dispatch.launch.fork
        ? ['--session-id', dispatch.sessionId, '--fork-session']
        : []),
      '--resume',
      dispatch.launch.sessionId!,
      ...(dispatch.launch.flagArgs ?? []),
    ]
  }
  return dispatch.launch.args ?? []
}

// ---------------------------------------------------------------------------
// Build worker env — official H84
// ---------------------------------------------------------------------------

export function buildWorkerEnv(
  dispatch: DispatchRequest,
  jobDir: string,
  authPath: string | undefined,
  rvSockPath: string,
  rvAuthToken?: string,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(authPath && { CLAUDE_BG_AUTH_SNAPSHOT_PATH: authPath }),
    ...(process.platform === 'win32' && {
      CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT: '1',
    }),
    ...dispatch.env,
    CLAUDE_CODE_SESSION_KIND: 'bg',
    CLAUDE_BG_BACKEND: 'daemon',
    CLAUDE_ENABLE_STREAM_WATCHDOG: '1',
    CLAUDE_BG_SOURCE: dispatch.source,
    CLAUDE_JOB_DIR: jobDir,
    // densable: short id for a7u / needs bridge (basename of job dir fallback)
    CLAUDE_BG_SHORT: dispatch.short,
    CLAUDE_CODE_SESSION_NAME:
      dispatch.seed?.name || dispatch.seed?.intent || dispatch.short,
    CLAUDE_BG_RENDEZVOUS_SOCK: rvSockPath,
    FORCE_COLOR: '3',
    COLORTERM: 'truecolor',
    BROWSER: 'true',
  }

  if (process.env.CLAUDE_CONFIG_DIR)
    env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR

  // Local 2.1.206: snapshot EXTRA_BODY before wt so exec restore still works
  // when the caller did not put it on dispatch.env (official forwards it there).
  const preservedExtraBody = env.CLAUDE_CODE_EXTRA_BODY
  const preservedExtraMetadata = env.CLAUDE_CODE_EXTRA_METADATA

  // densable ci() We/pe/Ge, then isolation, then wt/prefix, then RO/ne.
  applyWorkerSessionStrips(env, dispatch.env)
  if (rvAuthToken && dispatch.launch.mode !== 'exec') {
    env.CLAUDE_BG_RV_AUTH = rvAuthToken
  }
  if (dispatch.isolation === 'worktree') env.CLAUDE_BG_ISOLATION = 'worktree'
  applyWorkerProviderStrips(env, dispatch.env)
  // Official wt drops ANTHROPIC_UNIX_SOCKET unless dispatch.env names it.
  // Keep the parent's tunnel so ssh bg jobs still route through the proxy
  // when the caller (tests, older spawn paths) skipped buildDispatchProviderEnv.
  if (
    process.env.ANTHROPIC_UNIX_SOCKET &&
    dispatch.env?.ANTHROPIC_UNIX_SOCKET === undefined
  ) {
    env.ANTHROPIC_UNIX_SOCKET = process.env.ANTHROPIC_UNIX_SOCKET
  }
  applyHostManagedWorkerEnv(env, process.env, dispatch.env)
  // Official 2.1.323 #1999: clear stale previous-account credential env vars
  // whenever dispatch switches to a named Anthropic profile.
  applyWorkerCredentialSwitchCleanup(env, process.env, dispatch.env)

  // If auth snapshot is provided, don't pass OAuth token directly
  if (authPath) delete env.CLAUDE_CODE_OAUTH_TOKEN

  // Exec mode: strip most CLAUDE_ vars
  if (dispatch.launch.mode === 'exec') {
    // Official 2.1.206: keep EXTRA_BODY (and metadata) for worker API calls —
    // users set these in the parent shell and expect bg exec workers to honor them.
    const preservedPath = env.PATH
    for (const key of Object.keys(env)) {
      if (
        (key.startsWith('CLAUDE_') &&
          key !== 'CLAUDE_JOB_DIR' &&
          key !== 'CLAUDE_CONFIG_DIR') ||
        key.startsWith('OTEL_')
      ) {
        delete env[key]
      }
    }
    delete env.BROWSER
    applyExecEndpointStrip(env)
    env.CLAUDE_PTY_HOST_EXEC = '1'
    if (preservedExtraBody !== undefined) {
      env.CLAUDE_CODE_EXTRA_BODY = preservedExtraBody
    }
    if (preservedExtraMetadata !== undefined) {
      env.CLAUDE_CODE_EXTRA_METADATA = preservedExtraMetadata
    }
    // PATH can be wiped by a sparse dispatch.env; restore parent PATH.
    if (!env.PATH && preservedPath) {
      env.PATH = preservedPath
    }
  }

  return env
}

// ---------------------------------------------------------------------------
// Bridge reattach env — official VjH
// ---------------------------------------------------------------------------

/**
 * densable EAt(session, seq, outboundOnly, grouping, ownerMeta)
 * → CLAUDE_BRIDGE_REATTACH_*. Must stay aligned with leftArrowAgents.
 * Exported for unit tests (worker respawn path).
 */
export function buildBridgeReattachEnv(
  sessionId?: string,
  seq?: number,
  outboundOnly?: boolean,
  grouping?: string,
  ownerMeta?: {
    ownerAccountUuid?: string
    ownerOrganizationUuid?: string
    noHistoryBackfill?: boolean
  },
): Record<string, string> | undefined {
  if (!sessionId) return undefined
  const env: Record<string, string> = {
    CLAUDE_BRIDGE_REATTACH_SESSION: sessionId,
  }
  if (seq !== undefined && seq > 0) env.CLAUDE_BRIDGE_REATTACH_SEQ = String(seq)
  if (grouping) env.CLAUDE_BRIDGE_REATTACH_GROUPING = grouping
  if (ownerMeta?.ownerAccountUuid) {
    env.CLAUDE_BRIDGE_REATTACH_OWNER_ACCT = ownerMeta.ownerAccountUuid
  }
  if (ownerMeta?.ownerOrganizationUuid) {
    env.CLAUDE_BRIDGE_REATTACH_OWNER_ORG = ownerMeta.ownerOrganizationUuid
  }
  if (ownerMeta?.noHistoryBackfill) {
    env.CLAUDE_BRIDGE_REATTACH_NO_BACKFILL = '1'
  }
  // densable: if (r !== !1) OUTBOUND_ONLY=1
  if (outboundOnly !== false) env.CLAUDE_BRIDGE_REATTACH_OUTBOUND_ONLY = '1'
  return env
}

// ---------------------------------------------------------------------------
// Auth snapshot — official iqq
// ---------------------------------------------------------------------------

async function writeAuthSnapshot(
  short: string,
  getAuth?: () => Promise<string | undefined>,
): Promise<string | undefined> {
  if (!getAuth) return undefined
  const token = await getAuth()
  if (!token) return undefined
  const dir = getAuthDir()
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {})
  const path = join(dir, `${short}.json`)
  await writeFile(path, token, { mode: 0o600 })
  return path
}

// ---------------------------------------------------------------------------
// Transcript helpers
// ---------------------------------------------------------------------------

async function checkTranscriptExists(
  sessionId: string,
  cwd: string,
): Promise<boolean> {
  // densable NPn/IAe: existence alone is insufficient — need user|assistant lines.
  const { probeResumeTranscript } = await import('./transcriptProbe.js')
  const probe = await probeResumeTranscript(sessionId, cwd)
  return probe.hasMessages
}

async function getTranscriptPath(
  sessionId: string,
  cwd: string,
): Promise<string | undefined> {
  // densable keepParent /fork: --resume may be an absolute snapshot path
  // (jobs/<short>/tmp/parent-transcript.jsonl), not a session UUID.
  // densable 2.1.214 #30: require regular file (skip dirs named *.jsonl).
  const isFile = async (p: string): Promise<boolean> => {
    try {
      const { lstat } = await import('fs/promises')
      return (await lstat(p)).isFile()
    } catch {
      return false
    }
  }
  if (
    sessionId.endsWith('.jsonl') ||
    sessionId.endsWith('.json') ||
    (typeof sessionId === 'string' &&
      (sessionId.includes('/') || sessionId.includes('\\')))
  ) {
    return (await isFile(sessionId)) ? sessionId : undefined
  }
  try {
    const projectsDir = join(getClaudeConfigHomeDir(), 'projects')
    const dirs = await readdir(projectsDir)
    for (const d of dirs) {
      const candidate = join(projectsDir, d, `${sessionId}.jsonl`)
      if (await isFile(candidate)) return candidate
    }
  } catch {}
  // cwd-relative fallback (unused by densable path but useful for tests)
  if (cwd) {
    const candidate = join(cwd, `${sessionId}.jsonl`)
    if (await isFile(candidate)) return candidate
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Roster read/write — official UU / p__
// ---------------------------------------------------------------------------

export function createEmptyRoster(): RosterFile {
  return {
    proto: PROTO_VERSION,
    supervisorPid: process.pid,
    updatedAt: Date.now(),
    workers: {},
  }
}

export async function readRoster(opts?: {
  silent?: boolean
}): Promise<RosterFile> {
  const rosterPath = getRosterPath()
  let raw: string
  try {
    raw = await readFile(rosterPath, 'utf8')
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT')
      return createEmptyRoster()
    if (!opts?.silent) console.error('[bg] roster read error:', e)
    return { ...createEmptyRoster(), parseFailed: true }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    if (!opts?.silent) console.error('[bg] roster.json parse failed:', e)
    return { ...createEmptyRoster(), parseFailed: true }
  }

  // Basic validation
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('workers' in (parsed as Record<string, unknown>))
  ) {
    if (!opts?.silent) console.error('[bg] roster.json invalid structure')
    return { ...createEmptyRoster(), parseFailed: true }
  }

  return parsed as RosterFile
}

export async function updateRoster(
  fn: (roster: RosterFile) => RosterFile | undefined,
): Promise<void> {
  const rosterKey = resolve(getRosterPath())
  const capturedSession = getActiveSessionFromAls()
  const prev = rosterWriteChainsByPath.get(rosterKey) ?? Promise.resolve()
  const runBody = async (): Promise<void> => {
    const roster = await readRoster()
    if (roster.parseFailed) {
      // Refuse to clobber an unreadable/corrupt roster.json with an empty
      // workers map; leave the file intact for operator/next-read recovery.
      console.error(
        '[bg] refusing to overwrite roster.json after read/parse failure',
      )
      return
    }
    const result = fn(roster) ?? roster
    delete result.parseFailed
    result.supervisorPid = process.pid
    result.updatedAt = Date.now()
    const rosterPath = getRosterPath()
    mkdirSync(dirname(rosterPath), { recursive: true })
    const tmpPath = `${rosterPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      writeFileSync(tmpPath, JSON.stringify(result), { mode: 0o600 })
      renameSync(tmpPath, rosterPath)
    } catch (err) {
      try {
        unlinkSync(tmpPath)
      } catch {
        // Best-effort cleanup of temp file
      }
      throw err
    }
  }
  const op = prev.then(() =>
    capturedSession !== undefined &&
    getActiveSessionFromAls() !== capturedSession
      ? runWithSession(capturedSession, runBody)
      : runBody(),
  )
  const settled = op.catch(() => {})
  rosterWriteChainsByPath.set(rosterKey, settled)
  void settled.finally(() => {
    if (rosterWriteChainsByPath.get(rosterKey) === settled) {
      rosterWriteChainsByPath.delete(rosterKey)
    }
  })
  return op
}

import { AsyncLocalStorage } from 'async_hooks'
import { rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { withTimeout } from './sleep.js'

const runInRootContext: <T>(fn: () => T) => T =
  typeof AsyncLocalStorage.snapshot === 'function'
    ? AsyncLocalStorage.snapshot()
    : fn => fn()

// densable process IO module (WEt / Ds / fVt / zRn / P_m / L_m) — 2.1.214 #19
// stream-json exit drain scales with pending stdout queue bytes, not fixed 2s.

/** densable `P_m` — assumed stdout drain throughput (bytes/sec) for budget scale */
const STDOUT_DRAIN_BYTES_PER_SEC = 262144
/** densable `L_m` — hard cap on scaled drain budget */
const STDOUT_DRAIN_MAX_MS = 30_000
/** densable default base for fVt / zRn */
const STDOUT_DRAIN_BASE_MS = 2000

// densable cll — pipe-gone codes that should destroy the stream quietly
const PIPE_GONE_CODES = new Set(['EPIPE', 'EIO', 'ENXIO', 'EBADF'])
// densable I_m — stdin-unusable codes
const STDIN_UNUSABLE_CODES = new Set(['EISDIR', 'ENOTCONN', 'ECONNRESET'])
// Official 2.1.333 (#324) `T` — stdout error codes indicating the reader/host is gone
const READER_GONE_CODES = new Set([
  ...PIPE_GONE_CODES,
  'ECONNABORTED',
  'ECONNRESET',
  'ENOTCONN',
  'EOF',
])

function handleStreamGoneErrors(
  stream: NodeJS.ReadStream | NodeJS.WriteStream,
  onCode?: (code: string) => void,
): void {
  // densable dVt
  stream.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== undefined && PIPE_GONE_CODES.has(err.code)) {
      try {
        if ('destroy' in stream && typeof stream.destroy === 'function') {
          stream.destroy()
        }
      } catch {
        // ignore
      }
      onCode?.(err.code)
    }
  })
}

const STDERR_BACKLOG_LIMIT = 1048576 // 1 MiB
const STDERR_BACKLOG_AGE_MS = 10_000

class StderrBackpressureTracker {
  private unflushed = { length: 0, since: 0 }
  private droppedCount = 0
  private droppedTotal = 0

  write(data: string, mayDrop: boolean): void {
    const u = this.unflushed
    if (
      mayDrop &&
      u.length >= STDERR_BACKLOG_LIMIT &&
      (this.droppedCount > 0 || Date.now() - u.since >= STDERR_BACKLOG_AGE_MS)
    ) {
      this.droppedCount++
      this.droppedTotal++
      return
    }
    let state: 'writing' | 'unflushed' | 'flushed' = 'writing'
    const onFlushed = () => {
      const wasUnflushed = state === 'unflushed'
      state = 'flushed'
      if (wasUnflushed) {
        u.length -= data.length
        this.reportDropped()
      }
    }
    const status = runInRootContext(() =>
      safeWriteStream(process.stderr, data, onFlushed),
    )
    if (status === 'backed-up' && state === 'writing') {
      state = 'unflushed'
      if (u.length === 0) {
        u.since = Date.now()
      }
      u.length += data.length
    }
  }

  giveUpOnUnflushed(): void {
    this.unflushed = { length: 0, since: 0 }
    this.reportDropped()
  }

  getDroppedTotal(): number {
    return this.droppedTotal
  }

  reset(): void {
    this.unflushed = { length: 0, since: 0 }
    this.droppedCount = 0
    this.droppedTotal = 0
  }

  private reportDropped(): void {
    if (this.droppedCount > 0 && this.unflushed.length < STDERR_BACKLOG_LIMIT) {
      const count = this.droppedCount
      this.droppedCount = 0
      this.write(
        `[stderr messages dropped before this line: ${count}. Whatever reads this stderr had not caught up for over 10 s and 1 MiB of output.]\n`,
        false,
      )
    }
  }
}

// Process-global stdout/stderr accounting (fd 1 and fd 2 are single
// process-wide OS streams, and drainStdoutBeforeExit() runs outside ALS at
// process exit).

/** densable `dll` — any writeToStdout observed this process */
let wroteToStdout = false
/** densable `odi` — singleton stdout.end() promise */
let stdoutEndPromise: Promise<void> | undefined
/** densable `pll` — bytes accepted by write() (enqueued) */
let bytesEnqueued = 0
/** densable `fll` — bytes whose write callbacks fired (flushed to OS) */
let bytesFlushed = 0
/** densable `qRn` — notify when pending queue may be empty */
let queueEmptyNotify: (() => void) | undefined
/** densable `idi` — singleton wait-for-queue-empty promise */
let queueEmptyPromise: Promise<void> | undefined
/** densable `ldi` — stdout error latch (treat pending as 0) */
let stdoutErrored = false
/** Official 2.1.333 (#324) `ime.readerGoneAt` — timestamp when stdout reader disappeared */
let stdoutReaderGoneAt: number | null = null
/** densable `R_m` / `sdi` — external clock (failsafe path) */
let externalClockPromise: Promise<void> | undefined
let externalClockResolve: (() => void) | undefined
let externallyClocked = false
const stderrBuffer = new StderrBackpressureTracker()
/** Process-wide guard preventing duplicate stream error listener registration. */
let outputErrorHandlersRegistered = false

/**
 * densable `adi` — register stdin/stdout/stderr gone-error handlers once per
 * process. stdout error also latches ldi so pending-byte accounting zeros out.
 */
export function registerProcessOutputErrorHandlers(): void {
  if (outputErrorHandlersRegistered) {
    return
  }
  outputErrorHandlersRegistered = true
  // densable: dVt(stdin), dVt(stdout)+error latch, dVt(stderr)
  handleStreamGoneErrors(process.stdin)
  handleStreamGoneErrors(process.stdout)
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    stdoutErrored = true
    if (err?.code !== undefined && READER_GONE_CODES.has(err.code)) {
      stdoutReaderGoneAt ??= Date.now()
    }
    queueEmptyNotify?.()
  })
  handleStreamGoneErrors(process.stderr)
  process.stderr.on('error', () => {
    stderrBuffer.giveUpOnUnflushed()
  })
}

/** densable `jYr` — write if stream still writable; report dropped / backed-up / accepted */
function safeWriteStream(
  stream: NodeJS.WriteStream,
  data: string,
  cb?: () => void,
): 'dropped' | 'backed-up' | 'accepted' {
  if (stream.destroyed || stream.writableEnded) return 'dropped'
  return stream.write(data, cb) === false ? 'backed-up' : 'accepted'
}

/**
 * densable `Ds` — write stdout and account pending bytes for exit drain.
 * Callback decrements flushed count so scaleBudgetToQueue can size the wait.
 */
export function writeToStdout(data: string): void {
  wroteToStdout = true
  const t = Buffer.byteLength(data)
  if (
    safeWriteStream(process.stdout, data, () => {
      bytesFlushed += t
      queueEmptyNotify?.()
    }) !== 'dropped'
  ) {
    bytesEnqueued += t
  }
}

/** densable `lR` / `mVt` */
export function writeToStderr(
  data: string,
  { mayDrop = false }: { mayDrop?: boolean } = {},
): void {
  stderrBuffer.write(data, mayDrop)
}

/** densable `uui` — total stderr messages dropped due to backpressure */
export function getStderrDroppedTotal(): number {
  return stderrBuffer.getDroppedTotal()
}

/** Testing-only: reset stderr backpressure tracker state. */
export function _resetStderrBackpressureForTesting(): void {
  stderrBuffer.reset()
}

// Write error to stderr and exit with code 1. Consolidates the
// console.error + process.exit(1) pattern used in entrypoint fast-paths.
// densable N_m
export function exitWithError(message: string): never {
  console.error(message)
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(1)
}

/** densable `hll` — pending unflushed stdout bytes (0 if destroyed/errored) */
export function getPendingStdoutBytes(): number {
  if (process.stdout.destroyed || stdoutErrored) return 0
  return Math.max(0, bytesEnqueued - bytesFlushed)
}

/**
 * Official 2.1.333 (#324) `pQa` / `getStdoutReaderGoneAt` — returns the
 * timestamp when stdout first errored with a reader-gone code (EPIPE, etc.),
 * or null if the reader is still alive.
 */
export function getStdoutReaderGoneAt(): number | null {
  return stdoutReaderGoneAt
}

/**
 * Official 2.1.333 (#324) — record a stdout error code on the drain state.
 * Exposed for unit tests and stream writers that observe EPIPE directly.
 */
export function markStdoutReaderError(code?: string, now = Date.now()): void {
  stdoutErrored = true
  if (code !== undefined && READER_GONE_CODES.has(code)) {
    stdoutReaderGoneAt ??= now
  }
  queueEmptyNotify?.()
}

/**
 * densable `zRn` / `PAi` — drain budget ms scaled to pending queue:
 * on clean exit on macOS/Linux with pending stdout bytes (#198), wait up to 30s;
 * otherwise min(30_000, max(base, ceil(pendingBytes * 1000 / 262144))).
 */
export function getStdoutDrainBudgetMs(
  baseMs = STDOUT_DRAIN_BASE_MS,
  isCleanExit = false,
): number {
  if (
    isCleanExit &&
    process.platform !== 'win32' &&
    getPendingStdoutBytes() > 0
  ) {
    return STDOUT_DRAIN_MAX_MS
  }
  return Math.min(
    STDOUT_DRAIN_MAX_MS,
    Math.max(
      baseMs,
      Math.ceil((getPendingStdoutBytes() * 1000) / STDOUT_DRAIN_BYTES_PER_SEC),
    ),
  )
}

function waitForStdoutQueueEmpty(): Promise<void> {
  // densable O_m
  if (queueEmptyPromise === undefined) {
    queueEmptyPromise = new Promise<void>(resolve => {
      const tick = () => {
        const pending =
          process.stdout.destroyed || stdoutErrored
            ? 0
            : Math.max(0, bytesEnqueued - bytesFlushed)
        if (pending <= 0) {
          queueEmptyNotify = undefined
          resolve()
        }
      }
      queueEmptyNotify = tick
      process.stdout.once('close', tick)
      tick()
    })
  }
  return queueEmptyPromise
}

function ensureExternalClock(): Promise<void> {
  // densable mll
  if (externalClockPromise === undefined) {
    externalClockPromise = new Promise<void>(resolve => {
      externalClockResolve = resolve
    })
  }
  return externalClockPromise
}

/**
 * densable `XDe` / `$we` — mark that an external path (failsafe) has already
 * started the drain clock so D_m can race base sleep after resolve.
 */
export function markStdoutDrainExternallyClocked(): void {
  externallyClocked = true
  ensureExternalClock()
  externalClockResolve?.()
  externalClockResolve = undefined
}

/** Official 2.1.333 (`IAi`) — whether stdout drain was externally clocked (failsafe). */
export function isStdoutDrainExternallyClocked(): boolean {
  return externallyClocked
}

function sleepMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    // eslint-disable-next-line no-restricted-syntax -- drain budget sleep
    const t = setTimeout(resolve, ms)
    if (typeof t === 'object') t.unref?.()
  })
}

function waitExternalClockThenSleep(baseMs: number): Promise<void> {
  // densable D_m(e) = mll().then(() => kr(e))
  return ensureExternalClock().then(() => sleepMs(baseMs))
}

/**
 * densable `fVt` / `mwo` — end + drain stdout before process exit.
 *
 * When `scaleBudgetToQueue` is true (default), budget = PAi(base, isCleanExit)
 * so large stream-json queues or lagging pipe readers on a clean exit (#198)
 * get up to 30s. If bytes are still unread on a clean exit timeout, warns on
 * stderr. Race also includes external clock + base sleep so failsafe can cut short.
 */
export async function drainStdoutBeforeExit(
  baseMs = STDOUT_DRAIN_BASE_MS,
  options: { scaleBudgetToQueue?: boolean; isCleanExit?: boolean } = {},
): Promise<void> {
  const scaleBudgetToQueue = options.scaleBudgetToQueue ?? true
  const isCleanExit = options.isCleanExit ?? false
  const r = process.stdout
  if (stdoutEndPromise === undefined) {
    // densable: TTY / already ended / never wrote → no-op
    if (r.isTTY || r.destroyed || r.writableEnded || !wroteToStdout) {
      return
    }
    stdoutEndPromise = new Promise<void>(resolve => {
      r.end(() => resolve())
    })
  }
  const n = Promise.all([stdoutEndPromise, waitForStdoutQueueEmpty()])
  const work = scaleBudgetToQueue
    ? Promise.race([n, waitExternalClockThenSleep(baseMs)])
    : n
  const budget = scaleBudgetToQueue
    ? getStdoutDrainBudgetMs(baseMs, isCleanExit)
    : baseMs
  await withTimeout(work, budget, 'stdout drain timeout (exit)')
    .catch(() => {
      // Official 2.1.333 (#198): warn on stderr when clean exit drops unread stdout
      if (
        isCleanExit &&
        !isStdoutDrainExternallyClocked() &&
        getPendingStdoutBytes() > 0
      ) {
        writeToStderr(
          `Warning: the end of the output was dropped, because the program reading it had not caught up after ${Math.round(budget / 1000)} seconds.\n`,
        )
      }
    })
    .catch(() => {
      // swallow any secondary write error — exit must proceed
    })
}

/** densable pVt — stdin unusable by code */
export function isStdinUnusableError(e: unknown): boolean {
  const code =
    e !== null &&
    typeof e === 'object' &&
    'code' in e &&
    typeof (e as { code?: unknown }).code === 'string'
      ? (e as { code: string }).code
      : undefined
  return (
    code !== undefined &&
    (STDIN_UNUSABLE_CODES.has(code) || PIPE_GONE_CODES.has(code))
  )
}

// Wait for a stdin-like stream to close, but give up after ms if no data ever
// arrives. First data chunk cancels the timeout — after that, wait for end
// unconditionally (caller's accumulator needs all chunks, not just the first).
// Returns true on timeout, false on end. Used by -p mode to distinguish a
// real pipe producer from an inherited-but-idle parent stdin.
// densable xDr
export function peekForStdinData(
  stream: NodeJS.EventEmitter & {
    readableEnded?: boolean
    destroyed?: boolean
  },
  ms: number,
): Promise<boolean> {
  if (stream.readableEnded || stream.destroyed) {
    return Promise.resolve(false)
  }
  return new Promise<boolean>(resolve => {
    const done = (timedOut: boolean) => {
      clearTimeout(peek)
      stream.off('end', onEnd)
      stream.off('close', onEnd)
      stream.off('data', onFirstData)
      void resolve(timedOut)
    }
    const onEnd = () => done(false)
    const onFirstData = () => {
      clearTimeout(peek)
      // densable: after first data, if already ended/destroyed → false
      if (stream.readableEnded || stream.destroyed) {
        done(false)
      }
      // else: leave end/close listeners; do not resolve on timeout anymore
      // densable clears timeout only — we keep waiting for end.
      // To match densable more closely: after data, only end/close resolve.
    }
    // eslint-disable-next-line no-restricted-syntax -- not a sleep: races timeout against stream end/data events
    const peek = setTimeout(done, ms, true)
    stream.once('end', onEnd)
    stream.once('close', onEnd)
    stream.once('data', onFirstData)
  })
}

/**
 * Official 2.1.333 (`MH` / `uwo` in `chunk-c2vsf1ya.js`): write `exit-cause` and
 * `exit-detail` into `CLAUDE_JOB_DIR` so background sessions surface fatal
 * startup reasons (e.g. `sandbox_unavailable` for #207).
 */
export function writeJobExitCauseAndDetail(
  cause: string,
  detail: string,
  jobDir = process.env.CLAUDE_JOB_DIR,
): void {
  if (!jobDir) return
  const trimmed = detail.trim()
  const writeExclusive = (filePath: string, content: string): void => {
    // eslint-disable-next-line custom-rules/no-sync-fs -- fatal pre-exit diagnostic file
    rmSync(filePath, { force: true })
    // eslint-disable-next-line custom-rules/no-sync-fs -- fatal pre-exit diagnostic file
    writeFileSync(filePath, content, { mode: 0o600, flag: 'wx' })
  }
  try {
    writeExclusive(join(jobDir, 'exit-cause'), cause)
  } catch {
    // best-effort
  }
  if (!trimmed || trimmed.length > 20_000) return
  try {
    writeExclusive(join(jobDir, 'exit-detail'), `${cause}\n${trimmed}`)
  } catch {
    // best-effort
  }
}

/** Testing-only: reset byte accounting / latches between tests. */
export function _resetStdoutDrainStateForTesting(): void {
  wroteToStdout = false
  stdoutEndPromise = undefined
  bytesEnqueued = 0
  bytesFlushed = 0
  queueEmptyNotify = undefined
  queueEmptyPromise = undefined
  stdoutErrored = false
  stdoutReaderGoneAt = null
  externalClockPromise = undefined
  externalClockResolve = undefined
  externallyClocked = false
}

/**
 * Testing-only: inject pending-byte state without touching process.stdout.
 * Simulates densable Ds enqueue (and optional partial flush) for zRn/hll tests.
 */
export function _injectStdoutDrainPendingForTesting(
  enqueued: number,
  flushed = 0,
): void {
  wroteToStdout = enqueued > 0 || flushed > 0
  bytesEnqueued = enqueued
  bytesFlushed = flushed
  stdoutErrored = false
}

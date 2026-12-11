/**
 * Abort-responsive sleep. Resolves after `ms` milliseconds, or immediately
 * when `signal` aborts (so backoff loops don't block shutdown).
 *
 * By default, abort resolves silently; the caller should check
 * `signal.aborted` after the await. Pass `throwOnAbort: true` to have
 * abort reject — useful when the sleep is deep inside a retry loop
 * and you want the rejection to bubble up and cancel the whole operation.
 *
 * Pass `abortError` to customize the rejection error (implies
 * `throwOnAbort: true`). Useful for retry loops that catch a specific
 * error class (e.g. `APIUserAbortError`).
 */
/**
 * Official 2.1.345 (#340): monotonic clock in milliseconds (using
 * `performance.now()` with safe `Date.now()` fallback) + sleep-aware elapsed
 * tracker so Windows wake-from-sleep wall-clock jumps do not spuriously expire
 * subagent or workflow idle/stall timeouts.
 */
export function monotonicNowMs(): number {
  return typeof performance !== 'undefined' &&
    typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
}

export type SleepAwareElapsedTracker = {
  /** Sample the clock; excludes any jump exceeding `maxTickJumpMs` (sleep). */
  sample: () => number
  /** Total active (sleep-excluded) elapsed milliseconds. */
  elapsedMs: () => number
  /** Total detected sleep milliseconds excluded so far (`slept_ms`). */
  sleptMs: () => number
}

export function createSleepAwareElapsedTracker(opts?: {
  nowMonotonic?: () => number
  nowWall?: () => number
  maxTickJumpMs?: number
}): SleepAwareElapsedTracker {
  const getMono = opts?.nowMonotonic ?? monotonicNowMs
  const getWall = opts?.nowWall ?? Date.now
  const maxTickJumpMs = opts?.maxTickJumpMs ?? 60_000
  let lastMono = getMono()
  let lastWall = getWall()
  let activeElapsed = 0
  let totalSlept = 0

  const sample = (): number => {
    const curMono = getMono()
    const curWall = getWall()
    const monoDelta = Math.max(0, curMono - lastMono)
    const wallDelta = Math.max(0, curWall - lastWall)
    lastMono = curMono
    lastWall = curWall
    // On Windows, QPC/monotonic counters may count sleep (`monotonicCountsSleep`);
    // detect a sleep wake when wallDelta jumps far past monoDelta OR when both
    // jump past maxTickJumpMs in a single tick.
    if (wallDelta > monoDelta + 5_000) {
      totalSlept += wallDelta - monoDelta
      activeElapsed += monoDelta
    } else if (monoDelta > maxTickJumpMs) {
      totalSlept += monoDelta - maxTickJumpMs
      activeElapsed += maxTickJumpMs
    } else {
      activeElapsed += monoDelta
    }
    return activeElapsed
  }

  return {
    sample,
    elapsedMs: () => sample(),
    sleptMs: () => totalSlept,
  }
}

export function sleep(
  ms: number,
  signal?: AbortSignal,
  opts?: { throwOnAbort?: boolean; abortError?: () => Error; unref?: boolean },
): Promise<void> {
  return new Promise((resolve, reject) => {
    // Check aborted state BEFORE setting up the timer. If we defined
    // onAbort first and called it synchronously here, it would reference
    // `timer` while still in the Temporal Dead Zone.
    if (signal?.aborted) {
      if (opts?.throwOnAbort || opts?.abortError) {
        void reject(opts.abortError?.() ?? new Error('aborted'))
      } else {
        void resolve()
      }
      return
    }
    const timer = setTimeout(
      (signal, onAbort, resolve) => {
        signal?.removeEventListener('abort', onAbort)
        void resolve()
      },
      ms,
      signal,
      onAbort,
      resolve,
    )
    function onAbort(): void {
      clearTimeout(timer)
      if (opts?.throwOnAbort || opts?.abortError) {
        void reject(opts.abortError?.() ?? new Error('aborted'))
      } else {
        void resolve()
      }
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (opts?.unref) {
      timer.unref()
    }
  })
}

function rejectWithTimeout(reject: (e: Error) => void, message: string): void {
  reject(new Error(message))
}

/**
 * Race a promise against a timeout. Rejects with `Error(message)` if the
 * promise doesn't settle within `ms`. The timeout timer is cleared when
 * the promise settles (no dangling timer) and unref'd so it doesn't
 * block process exit.
 *
 * Note: this doesn't cancel the underlying work — if the promise is
 * backed by a runaway async operation, that keeps running. This just
 * returns control to the caller.
 */
export function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    // eslint-disable-next-line no-restricted-syntax -- not a sleep: REJECTS after ms (timeout guard)
    timer = setTimeout(rejectWithTimeout, ms, reject, message)
    if (typeof timer === 'object') timer.unref?.()
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

/**
 * densable `jg` / `XYy` — race a promise against a deadline. Resolves
 * `undefined` if the timer fires first (does **not** reject). Optional
 * `createTimer` matches SEA `XYy` (`setTimeout` + `clearTimeout`, no unref).
 *
 * Distinct from {@link withTimeout}, which rejects. Fast-path keychain
 * prefetch (`LDn(Uoa)`) needs the resolve-undefined contract so a hung
 * `security` spawn cannot stall `claude remote-control` / daemon / `--bg`.
 */
export type DeadlineTimer = (callback: () => void, ms: number) => () => void

const defaultDeadlineTimer: DeadlineTimer = (callback, ms) => {
  // eslint-disable-next-line no-restricted-syntax -- densable XYy: deadline timer, not a sleep
  const timer = setTimeout(callback, ms)
  return () => clearTimeout(timer)
}

export function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  createTimer: DeadlineTimer = defaultDeadlineTimer,
): Promise<T | undefined> {
  let cancel = (): void => {}
  const deadline = new Promise<undefined>(resolve => {
    cancel = createTimer(() => resolve(undefined), ms)
  })
  return Promise.race([promise, deadline]).finally(cancel)
}

/**
 * densable 2.1.224 token refresh scheduler (tur / qUi) + push helpers (q2h / j2h).
 * 1:1 from SEA `/tmp/shr-extract-224/token-*.js`.
 */

import { getBootstrapSessionHost, HostSlot } from '../utils/sessionHost.js'

/** densable `Zo_` — default refresh buffer (5 min) */
export const DEFAULT_REFRESH_BUFFER_MS = 300_000
/** densable `ei_` — default max consecutive no-oauth failures */
export const DEFAULT_MAX_REFRESH_FAILURES = 3
/** densable `ti_` — retry after missing oauth */
export const NO_OAUTH_RETRY_MS = 60_000
/** Official 2.1.345 (#44) — exponential backoff bounds for transient token refresh failures */
export const TOKEN_REFRESH_RETRY_INITIAL_MS = 10_000
export const TOKEN_REFRESH_RETRY_MAX_MS = 60_000
/** Official 2.1.345 (#44) — multi-minute grace window for transient renewal outages (10 min) */
export const TOKEN_REFRESH_TRANSIENT_GRACE_MS = 600_000
/** densable `jas` — non-JWT / follow-up refresh interval (30 min) */
export const FALLBACK_REFRESH_MS = 1_800_000
/** densable `j2h` default ack grace */
export const TOKEN_ACK_GRACE_MS = 90_000

export type TokenRefreshScheduler = {
  schedule: (sessionId: string, token: string) => void
  scheduleFromExpiresIn: (sessionId: string, expiresInSeconds: number) => void
  cancel: (sessionId: string) => void
  cancelAll: () => void
}

export type CreateTokenRefreshOpts = {
  getAccessToken: () => Promise<string | null | undefined>
  onRefresh: (sessionId: string, token: string) => void
  label: string
  refreshBufferMs?: number
  maxFailures?: number
  /** Official 2.1.345 (#44): retry with exponential backoff during transient multi-minute outages */
  retryBackoff?: boolean
  retryInitialMs?: number
  retryMaxMs?: number
  transientGraceMs?: number
  adaptiveBuffer?: boolean
  rescheduleFromNewToken?: boolean
  decodeExpiry?: (token: string) => number | null
  formatDelay?: (ms: number) => string
  onLog?: (msg: string, meta?: { level?: string }) => void
}

/**
 * Official 2.1.332 (#108): `CLAUDE_CODE_OAUTH_TOKEN` prefix can end in
 * `oat02-` as well as `oat01-` (matches any `sk-ant-oat<digits>-` token).
 */
export const ANTHROPIC_OAUTH_TOKEN_PREFIX_RE = /^sk-ant-oat\d+-/

/** Official 2.1.332 (#108): true for both `sk-ant-oat01-` and `sk-ant-oat02-` tokens. */
export function isAnthropicOAuthToken(token: string): boolean {
  return ANTHROPIC_OAUTH_TOKEN_PREFIX_RE.test(token)
}

/** densable `hB` — decode JWT payload (strips optional `sk-ant-<kind>-` prefix, incl. `oat01-`/`oat02-`) */
export function decodeJwtPayload(
  token: string,
): Record<string, unknown> | null {
  const raw = token.replace(/^sk-ant-[a-z0-9]+-/, '')
  const parts = raw.split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const parsed = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    ) as unknown
    return parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** densable `xUe` — JWT exp (seconds) after optional sk-ant strip is caller's job for jJl */
export function decodeJwtExpirySeconds(token: string): number | null {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const json = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    ) as { exp?: unknown }
    return typeof json.exp === 'number' ? json.exp : null
  } catch {
    return null
  }
}

/**
 * densable `jJl` — strip `sk-ant-<kind>-` (incl. `oat01-`/`oat02-`) then decode exp.
 */
export function decodeRunnerTokenExpirySeconds(token: string): number | null {
  return decodeJwtExpirySeconds(token.replace(/^sk-ant-[a-z0-9]+-/, ''))
}

/** densable `Ws` subset — compact delay string for logs */
export function formatDelayMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s'
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`
  const m = Math.floor(ms / 60_000)
  const s = Math.round((ms % 60_000) / 1000)
  return s > 0 ? `${m}m ${s}s` : `${m}m`
}

/**
 * densable `tur` — per-session token refresh scheduler.
 */
export function createTokenRefreshScheduler(
  opts: CreateTokenRefreshOpts,
): TokenRefreshScheduler {
  const refreshBufferMs = opts.refreshBufferMs ?? DEFAULT_REFRESH_BUFFER_MS
  const maxFailures = opts.maxFailures ?? DEFAULT_MAX_REFRESH_FAILURES
  const retryBackoff = opts.retryBackoff ?? false
  const retryInitialMs = opts.retryInitialMs ?? TOKEN_REFRESH_RETRY_INITIAL_MS
  const retryMaxMs = opts.retryMaxMs ?? TOKEN_REFRESH_RETRY_MAX_MS
  const transientGraceMs =
    opts.transientGraceMs ?? TOKEN_REFRESH_TRANSIENT_GRACE_MS
  const adaptiveBuffer = opts.adaptiveBuffer ?? false
  const rescheduleFromNewToken = opts.rescheduleFromNewToken ?? false
  const decodeExpiry = opts.decodeExpiry ?? decodeJwtExpirySeconds
  const formatDelay = opts.formatDelay ?? formatDelayMs
  const log =
    opts.onLog ??
    ((msg: string) => {
      // densable uses shared logger; default no-op for pure unit use
      void msg
    })

  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const failCounts = new Map<string, number>()
  const firstFailAt = new Map<string, number>()
  const generations = new Map<string, number>()

  const bumpGen = (sessionId: string): number => {
    const n = (generations.get(sessionId) ?? 0) + 1
    generations.set(sessionId, n)
    return n
  }

  const doRefresh = async (sessionId: string, gen: number): Promise<void> => {
    let token: string | null | undefined
    try {
      token = await opts.getAccessToken()
    } catch (err) {
      log(
        `[${opts.label}:token] getAccessToken threw for sessionId=${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
        { level: 'error' },
      )
    }
    if (generations.get(sessionId) !== gen) {
      log(
        `[${opts.label}:token] doRefresh for sessionId=${sessionId} stale (gen ${gen} vs ${generations.get(sessionId)}), skipping`,
      )
      return
    }
    if (!token) {
      const now = Date.now()
      const fails = (failCounts.get(sessionId) ?? 0) + 1
      failCounts.set(sessionId, fails)
      const startedFailAt = firstFailAt.get(sessionId) ?? now
      if (!firstFailAt.has(sessionId)) firstFailAt.set(sessionId, startedFailAt)
      const withinGrace = retryBackoff && now - startedFailAt < transientGraceMs
      const shouldRetry = fails < maxFailures || withinGrace
      const retryDelayMs = retryBackoff
        ? Math.min(retryMaxMs, retryInitialMs * 2 ** Math.min(fails - 1, 6))
        : NO_OAUTH_RETRY_MS
      log(
        `[${opts.label}:token] No OAuth token available for refresh, sessionId=${sessionId} (failure ${fails}${Number.isFinite(maxFailures) ? `/${maxFailures}` : ''}${shouldRetry ? `, retrying in ${formatDelay(retryDelayMs)}` : ''})`,
        { level: 'error' },
      )
      if (shouldRetry) {
        const t = setTimeout(doRefresh, retryDelayMs, sessionId, gen)
        timers.set(sessionId, t)
      }
      return
    }
    failCounts.delete(sessionId)
    firstFailAt.delete(sessionId)
    log(
      `[${opts.label}:token] Refreshing token for sessionId=${sessionId}: new token=[REDACTED]`,
    )
    opts.onRefresh(sessionId, token)
    if (rescheduleFromNewToken && decodeExpiry(token)) {
      schedule(sessionId, token, 0, true)
      return
    }
    const t = setTimeout(doRefresh, FALLBACK_REFRESH_MS, sessionId, gen)
    timers.set(sessionId, t)
    log(
      rescheduleFromNewToken
        ? `[${opts.label}:token] Non-JWT token — scheduled fallback refresh for sessionId=${sessionId} in ${formatDelay(FALLBACK_REFRESH_MS)}`
        : `[${opts.label}:token] Scheduled follow-up refresh for sessionId=${sessionId} in ${formatDelay(FALLBACK_REFRESH_MS)}`,
    )
  }

  const DUAL_DEADLINE_STEP_MS = 60_000

  const scheduleAt = (
    sessionId: string,
    wallDeadlineMs: number,
    gen: number,
  ): void => {
    failCounts.delete(sessionId)
    const monoDeadlineMs = performance.now() + wallDeadlineMs - Date.now()
    const tick = (): void => {
      if (generations.get(sessionId) !== gen) return
      const remaining = Math.ceil(
        Math.min(
          wallDeadlineMs - Date.now(),
          monoDeadlineMs - performance.now(),
        ),
      )
      if (remaining <= 0) {
        void doRefresh(sessionId, gen)
        return
      }
      const t = setTimeout(tick, Math.min(remaining, DUAL_DEADLINE_STEP_MS))
      timers.set(sessionId, t)
    }
    tick()
  }

  function schedule(
    sessionId: string,
    token: string,
    elapsedMs = 0,
    isReschedule = false,
  ): void {
    const exp = decodeExpiry(token)
    if (!exp) {
      log(
        `[${opts.label}:token] Could not decode JWT expiry for sessionId=${sessionId}, token=[REDACTED], keeping existing timer`,
      )
      return
    }
    const prev = timers.get(sessionId)
    if (prev) clearTimeout(prev)
    const gen = bumpGen(sessionId)
    const expiresIso = new Date(exp * 1000).toISOString()
    // Official 2.1.328 `Ctn` (#100 / #631): bound wait by min(wallUntilMs,
    // lifetimeMs - elapsedMs) and drive the timer via the 60s dual-deadline
    // loop (`Math.min(wallDeadline - Date.now(), monoDeadline - performance.now())`).
    const payload = decodeJwtPayload(token)
    const lifetimeMs =
      payload !== null && typeof payload.iat === 'number' && payload.iat < exp
        ? (exp - payload.iat) * 1000
        : Number.POSITIVE_INFINITY
    const wallUntilMs = exp * 1000 - Date.now()
    const monotonicUntilMs =
      lifetimeMs < Number.POSITIVE_INFINITY
        ? lifetimeMs - elapsedMs
        : Number.POSITIVE_INFINITY
    const untilMs = Math.min(wallUntilMs, monotonicUntilMs)
    const buffer = adaptiveBuffer
      ? Math.min(
          refreshBufferMs,
          Math.max(1000, Math.floor(Math.max(untilMs, 0) * 0.2)),
        )
      : refreshBufferMs
    const rawDelay = untilMs - buffer
    let delay = Math.max(rawDelay, 0)
    if (isReschedule && lifetimeMs < Number.POSITIVE_INFINITY) {
      const minPause = rawDelay > 0 ? NO_OAUTH_RETRY_MS : refreshBufferMs
      delay = Math.max(rawDelay, Math.min(minPause, lifetimeMs * 0.2))
    } else if (isReschedule && rawDelay <= 0) {
      delay = NO_OAUTH_RETRY_MS
    }
    if (rawDelay <= 0) {
      log(
        `[${opts.label}:token] Token for sessionId=${sessionId} expires=${expiresIso} (past or within buffer), ${delay > 0 ? `refreshing in ${formatDelay(delay)} (new token already due; pausing to avoid a loop)` : 'refreshing immediately'}`,
      )
    } else {
      const bufferLog = adaptiveBuffer
        ? Math.round(buffer / 1000)
        : refreshBufferMs / 1000
      log(
        `[${opts.label}:token] Scheduled token refresh for sessionId=${sessionId} in ${formatDelay(delay)} (expires=${expiresIso}, buffer=${bufferLog}s)`,
      )
    }
    scheduleAt(sessionId, Date.now() + delay, gen)
  }

  function scheduleFromExpiresIn(
    sessionId: string,
    expiresInSeconds: number,
  ): void {
    const prev = timers.get(sessionId)
    if (prev) clearTimeout(prev)
    const gen = bumpGen(sessionId)
    const delay = Math.max(expiresInSeconds * 1000 - refreshBufferMs, 30_000)
    log(
      `[${opts.label}:token] Scheduled token refresh for sessionId=${sessionId} in ${formatDelay(delay)} (expires_in=${expiresInSeconds}s, buffer=${refreshBufferMs / 1000}s)`,
    )
    scheduleAt(sessionId, Date.now() + delay, gen)
  }

  function cancel(sessionId: string): void {
    bumpGen(sessionId)
    const t = timers.get(sessionId)
    if (t) {
      clearTimeout(t)
      timers.delete(sessionId)
    }
    failCounts.delete(sessionId)
    firstFailAt.delete(sessionId)
  }

  function cancelAll(): void {
    for (const id of generations.keys()) bumpGen(id)
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
    failCounts.clear()
    firstFailAt.clear()
  }

  return { schedule, scheduleFromExpiresIn, cancel, cancelAll }
}

/**
 * densable `qUi` + Official 2.1.345 (#44) — runner-token scheduler preset
 * (infinite failures, exponential backoff + transient grace, adaptive buffer).
 */
export function createRunnerTokenRefreshScheduler(
  opts: Omit<
    CreateTokenRefreshOpts,
    | 'maxFailures'
    | 'adaptiveBuffer'
    | 'rescheduleFromNewToken'
    | 'decodeExpiry'
    | 'formatDelay'
  >,
): TokenRefreshScheduler {
  return createTokenRefreshScheduler({
    retryBackoff: true,
    ...opts,
    maxFailures: Number.POSITIVE_INFINITY,
    adaptiveBuffer: true,
    rescheduleFromNewToken: true,
    decodeExpiry: decodeRunnerTokenExpirySeconds,
    formatDelay: formatDelayMs,
  })
}

export type PendingTokenAck = { label: string; sentAtMs: number }

/**
 * densable `j2h` — warn + drop unacked stdin token pushes after grace.
 */
export function sweepPendingTokenAcks(opts: {
  pendingAcks: Map<string, PendingTokenAck>
  sessionId: string
  onStatus: (msg: string) => void
  nowMs?: number
  graceMs?: number
}): void {
  const now = opts.nowMs ?? Date.now()
  const grace = opts.graceMs ?? TOKEN_ACK_GRACE_MS
  for (const [id, ack] of opts.pendingAcks) {
    if (now - ack.sentAtMs < grace) continue
    opts.onStatus(
      `[runner:session] WARNING: ${ack.label} update ${id} for ${opts.sessionId} was never acked by the child. If the child does not get the runner's stdin (an --exec-path script, command hook or container that does not pass it through), its API calls will fail with 401 once its current token expires. If instead its stdout is redirected and its file descriptor 3 closed or reused, or its Claude Code is an older one, renewals may be arriving but the runner cannot see the acknowledgements.`,
    )
    opts.pendingAcks.delete(id)
  }
}

const tokenRefreshHostSlot = new HostSlot<{ tokenPushSeq: number }>(() => ({
  tokenPushSeq: 0,
}))

/**
 * densable `q2h` — push refreshed env var to child via stdin control message.
 * Returns request_id when pendingAcks tracking is enabled.
 */
export function pushTokenToChild(opts: {
  label: string
  sessionId: string
  envVar: string
  token: string
  write?: ((line: string) => void) | null
  pendingAcks?: Map<string, PendingTokenAck>
  onStatus: (msg: string) => void
  expiresInSeconds?: number
  nowMs?: number
}): string | undefined {
  const exp =
    opts.expiresInSeconds !== undefined
      ? ` (expires_in=${opts.expiresInSeconds}s)`
      : ''
  if (!opts.write) {
    opts.onStatus(
      `[runner:session] WARNING: ${opts.label} refreshed for ${opts.sessionId} but child stdin is not wired yet — token NOT delivered; next interval will retry${exp}`,
    )
    return undefined
  }
  let requestId: string | undefined
  if (opts.pendingAcks) {
    const hostState = tokenRefreshHostSlot.of(getBootstrapSessionHost())
    hostState.tokenPushSeq++
    requestId = `shr-token-${opts.label}-${hostState.tokenPushSeq}`
    opts.pendingAcks.set(requestId, {
      label: opts.label,
      sentAtMs: opts.nowMs ?? Date.now(),
    })
  }
  const msg = {
    type: 'update_environment_variables',
    variables: { [opts.envVar]: opts.token },
    ...(requestId ? { request_id: requestId } : {}),
  }
  opts.write(`${JSON.stringify(msg)}\n`)
  opts.onStatus(
    `[runner:session] ${opts.label} refreshed for ${opts.sessionId} — pushed to child via stdin${exp}${requestId ? ` [${requestId}]` : ''}`,
  )
  return requestId
}

/** test helper — reset push sequence */
export function __resetTokenPushSeqForTests(): void {
  tokenRefreshHostSlot.of(getBootstrapSessionHost()).tokenPushSeq = 0
}

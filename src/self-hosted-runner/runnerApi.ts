/**
 * densable 2.1.224 self-hosted-runner HTTP client (LUi + OJl/dGr/pGr/Oae/ere).
 * 1:1 from SEA — no poll-loop invent; pure API surface for root/orchestrator.
 */
import axios, {
  AxiosError,
  type AxiosInstance,
  type AxiosRequestConfig,
} from 'axios'
import {
  destroyAllFreeSockets,
  isServerErrorClosingStatus,
} from '../utils/proxy.js'

const ANTHROPIC_VERSION = '2023-06-01'

/** densable `Zdu` — pollWork HTTP timeout (not the 30s spawn-hint timeout) */
export const POLL_WORK_TIMEOUT_MS = 10_000

/**
 * Official 2.1.334 (#443) `Fn` — hard wall-clock ceiling for every runner and
 * orchestrator API call (60 seconds by default) so a call that never finishes
 * cannot wedge the process or keep a stopped runner alive.
 */
export const DEFAULT_RUNNER_API_CALL_LIMIT_MS = 60_000

/**
 * Official 2.1.334 (#443) `xr` — compose a caller `AbortSignal` with a wall-clock
 * timeout into a fresh `AbortSignal` and explicit `cleanup()`.
 */
export function createCallTimedSignal(
  callerSignal: AbortSignal | undefined,
  opts: { timeoutMs: number; refTimer?: boolean },
): { signal: AbortSignal; cleanup: () => void } {
  const ac = new AbortController()
  const onCallerAbort = (): void => {
    ac.abort(callerSignal?.reason)
  }
  if (callerSignal?.aborted) {
    ac.abort(callerSignal.reason)
  } else if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true })
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  if (
    !ac.signal.aborted &&
    Number.isFinite(opts.timeoutMs) &&
    opts.timeoutMs > 0
  ) {
    timer = setTimeout(() => {
      ac.abort(new Error(`timed out after ${opts.timeoutMs}ms`))
    }, opts.timeoutMs)
    if (!opts.refTimer) {
      timer.unref?.()
    }
  }
  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    callerSignal?.removeEventListener('abort', onCallerAbort)
  }
  return { signal: ac.signal, cleanup }
}

/** densable `Z6v` / official `ft` — id safety for path segments */
const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/

/** Official `Ae` — max id length for `Le` / `D`. */
export const SAFE_ID_MAX_LENGTH = 256

/** densable `aHt` — VERSION without leading v / pre-release / build */
export function resolveRunnerVersion(
  version: string = typeof MACRO !== 'undefined' &&
  typeof MACRO.VERSION === 'string'
    ? MACRO.VERSION
    : '0.0.0',
): string {
  return version.replace(/^v/, '').split(/[-+]/)[0] ?? version
}

/** densable `G3` — extract human detail from error JSON body */
export function extractRunnerApiErrorDetail(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined
  const obj = data as Record<string, unknown>
  if (typeof obj.message === 'string') return obj.message
  if (
    obj.error !== null &&
    typeof obj.error === 'object' &&
    typeof (obj.error as { message?: unknown }).message === 'string'
  ) {
    return (obj.error as { message: string }).message
  }
  return undefined
}

/** Official `Le` — string, ≤256, `[a-zA-Z0-9_-]`. */
export function isSafePollAssignmentId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= SAFE_ID_MAX_LENGTH &&
    SAFE_ID_RE.test(value)
  )
}

/** Official `D` / densable `ere` */
export function assertSafeId(value: unknown, label: string): string {
  if (!isSafePollAssignmentId(value)) {
    throw new Error(
      `Invalid ${label}: contains unsafe characters or exceeds ${SAFE_ID_MAX_LENGTH} characters`,
    )
  }
  return value
}

/** densable `OJl` / `dGr` — pool or runner JWT */
export function runnerAuthHeaders(
  token: string,
  runnerVersion: string,
): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
    'x-self-hosted-runner-version': runnerVersion,
  }
}

/** densable `pGr` — session token without runner version header */
export function sessionAuthHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
  }
}

function errorFieldFromBody(data: unknown, field: string): string | undefined {
  if (data === null || typeof data !== 'object') return undefined
  const obj = data as Record<string, unknown>
  if (obj.error !== null && typeof obj.error === 'object') {
    const val = (obj.error as Record<string, unknown>)[field]
    if (typeof val === 'string') return val
  }
  const top = obj[field]
  return typeof top === 'string' ? top : undefined
}

/** densable `eqv` */
function errorTypeFromBody(data: unknown): string | undefined {
  return errorFieldFromBody(data, 'type')
}

export type RunnerApiError = Error & {
  httpStatus?: number
  isAuthFailure?: boolean
  isNotFound?: boolean
  isEpochMismatch?: boolean
  isSessionNotActive?: boolean
  isSelfHostedDisabledByOrg?: boolean
  errorType?: string
  errorReason?: string
  serverMessage?: string
}

/** densable `Oae` */
export function assertRunnerApiOk(
  status: number,
  data: unknown,
  op: string,
): void {
  if (status >= 200 && status < 300) return
  const detail = extractRunnerApiErrorDetail(data)
  const errorType = errorTypeFromBody(data)
  const errorReason = errorFieldFromBody(data, 'reason')
  const serverMessage = errorFieldFromBody(data, 'message')
  const selfHostedDisabled = errorReason === 'self_hosted_environments_disabled'
  const err = new Error(
    status === 401
      ? `${op}: Authentication failed (401)${detail ? `: ${detail}` : ''}. Check your credentials.`
      : status === 403
        ? `${op}: Access denied (403)${detail ? `: ${detail}` : ''}. ${selfHostedDisabled ? 'The organization is not enabled for self-hosted environments.' : 'Token may be revoked.'}`
        : status === 404
          ? (detail ?? `${op}: Not found (404). The resource may not exist.`)
          : status === 409 && errorType === 'session_not_active'
            ? 'Session not active (409): the session was archived or deleted.'
            : status === 409
              ? `${op}: Epoch conflict (409)${detail ? `: ${detail}` : ''}. Another runner has taken over this session.`
              : status === 429
                ? `${op}: Rate limited (429). Polling too frequently.`
                : `${op}: Failed with status ${status}${detail ? `: ${detail}` : ''}`,
  ) as RunnerApiError
  err.httpStatus = status
  if (errorType !== undefined) err.errorType = errorType
  if (errorReason !== undefined) err.errorReason = errorReason
  if (serverMessage !== undefined) err.serverMessage = serverMessage
  if (status === 401 || status === 403) {
    err.isAuthFailure = true
    if (status === 403 && selfHostedDisabled) {
      err.isSelfHostedDisabledByOrg = true
    }
  }
  if (status === 404) err.isNotFound = true
  if (status === 409) {
    err.isEpochMismatch = true
    if (errorType === 'session_not_active') {
      err.isSessionNotActive = true
    }
  }
  throw err
}

/**
 * Official 2.1.345 (#364) — guard null/non-object response bodies (e.g. from an
 * intercepting proxy) so callers get a clear retryable error instead of a TypeError.
 */
export function assertJsonObjectResponseBody(
  data: unknown,
  op: string,
): Record<string, unknown> {
  if (
    data === null ||
    data === undefined ||
    typeof data !== 'object' ||
    Array.isArray(data)
  ) {
    throw new Error(
      `${op}: response body is null (an intercepting proxy may have answered)`,
    )
  }
  return data as Record<string, unknown>
}

/**
 * Official 2.1.345 (#364, #372) — true ONLY when a work-order registration
 * failure is terminal (`work_order_not_redeemable` or org disabled). All other
 * errors (transient 5xx/429/transport/proxy/timeout) should keep retrying.
 */
export function isTerminalWorkOrderRefusal(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as {
    errorType?: unknown
    errorReason?: unknown
    isSelfHostedDisabledByOrg?: unknown
  }
  if (e.isSelfHostedDisabledByOrg === true) return true
  if (e.errorType === 'work_order_not_redeemable') return true
  if (
    typeof e.errorReason === 'string' &&
    WORK_ORDER_REFUSALS.has(e.errorReason)
  ) {
    return true
  }
  return false
}

export type ServerConflictKind = 'over' | 'taken'

/**
 * Official 2.1.335 `s2i(err)` (#15) — classify HTTP 409 conflict responses:
 * - `session_not_active` -> `'over'` (archived/deleted)
 * - `epoch_conflict` -> `'taken'` (reassigned to another runner)
 */
export function classifyConflictError(
  err: unknown,
): ServerConflictKind | undefined {
  if (getHttpStatusFromError(err) !== 409) return undefined
  const errorType =
    err !== null &&
    typeof err === 'object' &&
    'errorType' in err &&
    typeof (err as { errorType?: unknown }).errorType === 'string'
      ? (err as { errorType: string }).errorType
      : undefined
  switch (errorType) {
    case 'session_not_active':
      return 'over'
    case 'epoch_conflict':
      return 'taken'
    default:
      return undefined
  }
}

const WORK_ORDER_USED_REFUSAL = {
  cause:
    'this work order has already been used, or another runner already has its session',
  exitCode: 1,
} as const

const WORK_ORDER_NOT_NEEDED_REFUSAL = {
  cause: 'this work order can no longer be used, so this runner is not needed',
  exitCode: 0,
} as const

const WORK_ORDER_REFUSALS = new Map<
  string,
  { cause: string; exitCode: number }
>([
  ['already_registered', WORK_ORDER_USED_REFUSAL],
  ['standby_already_redeemed', WORK_ORDER_USED_REFUSAL],
  [
    'superseded',
    {
      cause:
        'this work order has been superseded, so this runner is not needed',
      exitCode: 1,
    },
  ],
  [
    'session_paused',
    {
      cause: 'the session is paused, so no runner is needed for it right now',
      exitCode: 0,
    },
  ],
  ['queue_entry_gone', WORK_ORDER_NOT_NEEDED_REFUSAL],
  ['pool_moved', WORK_ORDER_NOT_NEEDED_REFUSAL],
  ['standby_gone', WORK_ORDER_NOT_NEEDED_REFUSAL],
])

const WORK_ORDER_FALLBACK_REFUSAL = {
  cause: 'this work order can no longer be used',
  exitCode: 1,
} as const

const RUNNER_TROUBLESHOOTING_URL =
  'See https://code.claude.com/docs/en/self-hosted-environments-deploy#troubleshooting'
const WORK_ORDER_RESTART_HINT =
  'A work order is single-use and short-lived, so restarting this runner with the same one cannot help. A restarted runner needs a fresh work order, which comes only with a new spawn request.'

function decodeWorkOrderExpSeconds(token: string): number | undefined {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return undefined
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    ) as { exp?: unknown }
    return typeof payload.exp === 'number' ? payload.exp : undefined
  } catch {
    return undefined
  }
}

/**
 * densable `ic` — format RegisterRunner refusal for work-order & session-inactive errors.
 */
export function formatRegisterRunnerRefusal(
  err: unknown,
  workOrderToken?: string,
): { line: string; exitCode: number } | null {
  const status = getHttpStatusFromError(err)
  const e = (
    err !== null && typeof err === 'object' ? err : {}
  ) as RunnerApiError
  const errorType = typeof e.errorType === 'string' ? e.errorType : undefined
  const errorReason =
    typeof e.errorReason === 'string' ? e.errorReason : undefined
  const serverMessage =
    typeof e.serverMessage === 'string' && e.serverMessage.length <= 1024
      ? e.serverMessage
      : undefined
  const parts = [
    [errorType, errorReason].filter(Boolean).join(', '),
    serverMessage,
  ].filter(Boolean)
  const answer =
    `The server answered (HTTP ${status}) ${parts.join(': ')}`.trimEnd()

  let refusal: { cause: string; exitCode: number }
  if (
    status === 401 &&
    workOrderToken &&
    workOrderToken.split('.').length === 3
  ) {
    const expSec = decodeWorkOrderExpSeconds(workOrderToken)
    const expDate = new Date((expSec ?? NaN) * 1000)
    const validExp = !Number.isNaN(expDate.getTime())
    if (!validExp || expDate.getTime() > Date.now()) {
      return {
        line: `RegisterRunner refused because the server did not accept this work order${validExp ? ", which has not expired by this host's clock" : ', which may have expired'}. Check the work order${validExp ? ', --api-url, and the clock' : ' and --api-url'}. A restart alone cannot help. This does not show the environment secret is bad, so do not rotate it. ${RUNNER_TROUBLESHOOTING_URL} ${answer}`,
        exitCode: 1,
      }
    }
    refusal = {
      cause: `this work order expired at ${expDate.toISOString()}`,
      exitCode: 1,
    }
  } else if (status === 409 && errorType === 'work_order_not_redeemable') {
    refusal =
      (errorReason ? WORK_ORDER_REFUSALS.get(errorReason) : undefined) ??
      WORK_ORDER_FALLBACK_REFUSAL
  } else if (status === 409 && errorType === 'session_not_active') {
    refusal = {
      cause: 'the session is no longer active, so this runner is not needed',
      exitCode: 0,
    }
  } else {
    return null
  }

  return {
    line: `RegisterRunner refused because ${refusal.cause}. ${WORK_ORDER_RESTART_HINT} The environment secret is not at fault, so do not rotate it. ${RUNNER_TROUBLESHOOTING_URL} ${answer}`,
    exitCode: refusal.exitCode,
  }
}

/** densable `qrr` */
export function getHttpStatusFromError(err: unknown): number | undefined {
  if (err !== null && typeof err === 'object') {
    const e = err as {
      httpStatus?: unknown
      response?: { status?: unknown }
    }
    if (typeof e.httpStatus === 'number') return e.httpStatus
    if (typeof e.response?.status === 'number') return e.response.status
  }
  return undefined
}

/** densable `jrr` — retryable? */
export function isRetryableRunnerError(err: unknown): boolean {
  if (err !== null && typeof err === 'object') {
    const e = err as { name?: string; code?: string }
    if (e.name === 'AbortError' || e.code === 'ERR_CANCELED') return false
  }
  const status = getHttpStatusFromError(err)
  return status === undefined || status === 429 || status >= 500
}

/** densable `yKn` — failure class for metrics */
export function classifyRunnerError(
  err: unknown,
): 'timeout' | 'transport' | '5xx' | '429' | '4xx' {
  if (err !== null && typeof err === 'object') {
    const code = (err as { code?: string }).code
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT') return 'timeout'
  }
  const status = getHttpStatusFromError(err)
  if (status === undefined) return 'transport'
  if (status >= 500) return '5xx'
  if (status === 429) return '429'
  return '4xx'
}

/** densable `MUi` */
export function emptyRunnerErrorCounts(): Record<
  'transport' | 'timeout' | '5xx' | '429' | '4xx',
  number
> {
  return { transport: 0, timeout: 0, '5xx': 0, '429': 0, '4xx': 0 }
}

export type SpawnHint = {
  session_uuid: string
  attempt: number
  work_order_jwt: string
  sources: unknown[]
  metadata?: Record<string, { value?: string } | string>
  [key: string]: unknown
}

export type PollSpawnHintsResult = {
  hints: SpawnHint[]
  warm_hints: SpawnHint[]
  pending_count: number
  backing_off_count: number
  circuit_broken_count: number
  pool_pending_session_count: number
  pool_active_session_count: number
  /** Official 2.1.328 (#553): lease-expiry give-ups since the prior poll. */
  given_up_count?: number
  server_date: string | null
}

export type PollWorkResult = {
  assignment_ids: string[]
  lease_expires_at?: unknown
  session_assignments: unknown[]
}

export type SelfHostedRunnerApi = {
  /** Official 2.1.347: rotate the environment secret in place without restarting the runner. */
  setPoolSecret?: (nextSecret: string) => void
  registerRunner: (
    clientLabel?: string,
    lockToAccountId?: string,
  ) => Promise<{ runner_id: string; [key: string]: unknown }>
  pollSpawnHints: (
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<PollSpawnHintsResult>
  nackSpawnHint: (
    body: {
      session_uuid: string
      attempt: number
      retryable: boolean
      error: string
      failure_kind?: string
      [key: string]: unknown
    },
    signal?: AbortSignal,
  ) => Promise<{ gave_up?: boolean } | undefined> | Promise<void>
  pollWork: (
    runnerToken: string,
    runnerId: string,
    availableCapacity: number,
    signal?: AbortSignal,
    wakeSource?: string,
    warmupComplete?: boolean,
  ) => Promise<PollWorkResult>
  issueSessionToken: (
    runnerToken: string,
    sessionId: string,
    signal?: AbortSignal,
  ) => Promise<{ session_token: string; [key: string]: unknown }>
  reportSessionFailure: (
    runnerToken: string,
    sessionId: string,
    reason: string,
    setupFailureKind?: string,
    failureKind?: string,
  ) => Promise<{
    excluded_count?: number
    stuck?: boolean
    [key: string]: unknown
  }>
  releaseSession: (
    runnerToken: string,
    sessionId: string,
  ) => Promise<{ released: boolean }>
  deregisterRunner: (
    runnerToken: string,
    opts?: { reason?: string },
  ) => Promise<void>
  refreshToken: (
    runnerToken: string,
  ) => Promise<{ token: string; [key: string]: unknown }>
  getSessionRemoteConfig: (
    sessionId: string,
    sessionToken: string,
    signal?: AbortSignal,
  ) => Promise<Record<string, unknown>>
  registerWorker: (
    apiBaseUrl: string,
    sessionId: string,
    sessionToken: string,
    signal?: AbortSignal,
  ) => Promise<number>
  postWorkerEvents: (
    apiBaseUrl: string,
    sessionId: string,
    sessionToken: string,
    workerEpoch: number,
    events: unknown[],
    signal?: AbortSignal,
  ) => Promise<void>
  updateSessionWorkerState: (
    apiBaseUrl: string,
    sessionId: string,
    sessionToken: string,
    workerEpoch: number,
    /** densable 247 #21 — omit until Claude Code has started (`void 0` → no worker_status). */
    workerStatus?: string,
    signal?: AbortSignal,
  ) => Promise<void>
  heartbeat: (
    apiBaseUrl: string,
    sessionId: string,
    sessionToken: string,
    workerEpoch: number,
    signal?: AbortSignal,
  ) => Promise<void>
  /**
   * densable Fjv payload: `{timestamp, fields:{message}}[]` as `lines`.
   * (Not bare strings — SEA posts structured log lines.)
   */
  forwardDiagnostics: (
    apiBaseUrl: string,
    sessionId: string,
    sessionToken: string,
    workerEpoch: number,
    lines: Array<{ timestamp: string; fields: { message: string } }>,
  ) => Promise<void>
}

export type RunnerHostReports = {
  third_party_provider?: true
  host_default_mode?: 'plan' | 'acceptEdits'
  managed_disables_auto_mode?: true
}

export type CreateSelfHostedRunnerApiOpts = {
  baseUrl: string
  poolSecret: string
  onDebug?: (msg: string) => void
  http?: AxiosInstance
  runnerVersion?: string
  /** Official 2.1.334 (#443): override the 60s default per-call wall-clock ceiling. */
  callLimitMs?: number
  /** Official 2.1.337 (#400): host posture params reported on /v1/code/sessions/:id/remote. */
  hostReports?: () => RunnerHostReports
}

function normalizeHint(raw: Record<string, unknown>): SpawnHint {
  return {
    ...raw,
    session_uuid: (raw.session_uuid as string | undefined) ?? '',
    attempt: (raw.attempt as number | undefined) ?? 0,
    work_order_jwt: (raw.work_order_jwt as string | undefined) ?? '',
    sources: (raw.sources as unknown[] | undefined) ?? [],
  }
}

/**
 * densable `LUi(e)` — factory for self-hosted runner control-plane client.
 */
export function createSelfHostedRunnerApi(
  opts: CreateSelfHostedRunnerApiOpts,
): SelfHostedRunnerApi {
  const baseUrl = opts.baseUrl.replace(/\/+$/, '')
  let currentPoolSecret = opts.poolSecret
  const runnerVersion = opts.runnerVersion ?? resolveRunnerVersion()
  const rawHttp = opts.http ?? axios
  const defaultCallLimitMs =
    opts.callLimitMs ?? DEFAULT_RUNNER_API_CALL_LIMIT_MS
  const debug = (msg: string): void => {
    opts.onDebug?.(msg)
  }

  /**
   * Official 2.1.334 (#443) `jn` — wrap every runner/orchestrator HTTP call
   * with a hard wall-clock AbortSignal (`callLimitMs`, default 60s).
   */
  async function runTimedCall<T>(
    cfg: AxiosRequestConfig & { limitMs?: number },
    exec: (nextCfg: AxiosRequestConfig) => Promise<T>,
  ): Promise<T> {
    const { signal: callerSignal, limitMs = defaultCallLimitMs, ...rest } = cfg
    const timed = createCallTimedSignal(
      callerSignal instanceof AbortSignal ? callerSignal : undefined,
      { timeoutMs: limitMs, refTimer: true },
    )
    const callPromise = exec({ ...rest, signal: timed.signal })
    let onTimedAbort: (() => void) | undefined
    const abortRace = new Promise<never>((_, reject) => {
      onTimedAbort = () => {
        if (callerSignal?.aborted) {
          reject(new AxiosError('canceled', AxiosError.ERR_CANCELED))
        } else {
          reject(
            new AxiosError(
              `no whole answer within ${limitMs / 1000} seconds; if this host goes out through a proxy, check that the proxy answers`,
              AxiosError.ETIMEDOUT,
            ),
          )
        }
      }
      if (timed.signal.aborted) {
        onTimedAbort()
      } else {
        timed.signal.addEventListener('abort', onTimedAbort, { once: true })
      }
    })
    try {
      return await Promise.race([callPromise, abortRace])
    } catch (err) {
      callPromise.catch(() => {})
      if (timed.signal.aborted && !callerSignal?.aborted) {
        throw new AxiosError(
          `no whole answer within ${limitMs / 1000} seconds; if this host goes out through a proxy, check that the proxy answers`,
          AxiosError.ETIMEDOUT,
        )
      }
      throw err
    } finally {
      if (onTimedAbort) {
        timed.signal.removeEventListener('abort', onTimedAbort)
      }
      timed.cleanup()
    }
  }

  const http = {
    get: (url: string, cfg: AxiosRequestConfig & { limitMs?: number }) =>
      runTimedCall(cfg, next => rawHttp.get(url, next)),
    post: (
      url: string,
      data: unknown,
      cfg: AxiosRequestConfig & { limitMs?: number },
    ) => runTimedCall(cfg, next => rawHttp.post(url, data, next)),
    put: (
      url: string,
      data: unknown,
      cfg: AxiosRequestConfig & { limitMs?: number },
    ) => runTimedCall(cfg, next => rawHttp.put(url, data, next)),
  }

  // densable empty-poll counter (r) + log every n=30
  let emptyPolls = 0
  const emptyPollLogEvery = 30

  return {
    setPoolSecret(nextSecret: string) {
      currentPoolSecret = nextSecret
    },
    async registerRunner(clientLabel, lockToAccountId) {
      debug('[runner:api] POST /v1/code/runners/self-hosted/runners/register')
      const body: Record<string, unknown> = {
        runner_version: runnerVersion,
      }
      if (clientLabel) body.client_label = clientLabel
      if (lockToAccountId) body.lock_to_account_id = lockToAccountId
      const res = await http.post(
        `${baseUrl}/v1/code/runners/self-hosted/runners/register`,
        body,
        {
          headers: runnerAuthHeaders(currentPoolSecret, runnerVersion),
          timeout: 15_000,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'RegisterRunner')
      assertJsonObjectResponseBody(res.data, 'RegisterRunner')
      assertSafeId(res.data?.runner_id, 'runner_id')
      debug(
        `[runner:api] RegisterRunner -> ${res.status} runner_id=${res.data.runner_id}`,
      )
      return res.data
    },

    async pollSpawnHints(body, signal) {
      const res = await http.post(
        `${baseUrl}/v1/code/runners/self-hosted/spawn-hints/poll`,
        body,
        {
          headers: runnerAuthHeaders(currentPoolSecret, runnerVersion),
          timeout: 30_000,
          signal,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'PollSpawnHints')
      const serverDate =
        typeof res.headers?.date === 'string' ? res.headers.date : null
      const data = res.data as Record<string, unknown>
      const out: PollSpawnHintsResult = {
        hints: ((data.hints as Record<string, unknown>[]) ?? []).map(
          normalizeHint,
        ),
        warm_hints: ((data.warm_hints as Record<string, unknown>[]) ?? []).map(
          normalizeHint,
        ),
        pending_count: (data.pending_count as number | undefined) ?? 0,
        backing_off_count: (data.backing_off_count as number | undefined) ?? 0,
        circuit_broken_count:
          (data.circuit_broken_count as number | undefined) ?? 0,
        pool_pending_session_count:
          (data.pool_pending_session_count as number | undefined) ?? 0,
        pool_active_session_count:
          (data.pool_active_session_count as number | undefined) ?? 0,
        given_up_count:
          typeof data.given_up_count === 'number' &&
          Number.isInteger(data.given_up_count) &&
          data.given_up_count >= 0
            ? data.given_up_count
            : 0,
        server_date: serverDate,
      }
      debug(
        `[runner:api] PollSpawnHints -> ${res.status} hints=${out.hints.length} warm=${out.warm_hints.length} pending=${out.pending_count} backing_off=${out.backing_off_count} circuit_broken=${out.circuit_broken_count}`,
      )
      return out
    },

    async nackSpawnHint(body, signal) {
      debug(
        `[runner:api] POST /v1/code/runners/self-hosted/spawn-hints/nack session=${body.session_uuid} attempt=${body.attempt} retryable=${body.retryable}${body.failure_kind ? ` cause=${body.failure_kind}` : ''}`,
      )
      const error =
        body.error.length > 512 ? body.error.slice(0, 512) : body.error
      const res = await http.post(
        `${baseUrl}/v1/code/runners/self-hosted/spawn-hints/nack`,
        { ...body, error },
        {
          headers: runnerAuthHeaders(currentPoolSecret, runnerVersion),
          timeout: 15_000,
          signal,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'NackSpawnHint')
      debug(`[runner:api] NackSpawnHint -> ${res.status}`)
      return {
        gave_up:
          res.data !== null &&
          typeof res.data === 'object' &&
          (res.data as { gave_up?: unknown }).gave_up === true,
      }
    },

    async pollWork(
      runnerToken,
      runnerId,
      availableCapacity,
      signal,
      wakeSource,
      warmupComplete,
    ) {
      assertSafeId(runnerId, 'runnerId')
      const prevEmpty = emptyPolls
      emptyPolls = 0
      const res = await http.post(
        `${baseUrl}/v1/code/runners/self-hosted/runners/${runnerId}/poll`,
        {
          available_capacity: availableCapacity,
          ...(wakeSource !== undefined ? { wake_source: wakeSource } : {}),
          ...(warmupComplete !== undefined
            ? { warmup_complete: warmupComplete }
            : {}),
        },
        {
          headers: runnerAuthHeaders(runnerToken, runnerVersion),
          timeout: POLL_WORK_TIMEOUT_MS,
          signal,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'PollWork')
      const data = res.data
      if (typeof data !== 'object' || data === null || Array.isArray(data)) {
        throw new Error(
          'PollWork: response body is not a JSON object (an intercepting proxy may have answered) — rejecting the malformed poll response',
        )
      }
      const assignmentIdsRaw = (data as { assignment_ids?: unknown })
        .assignment_ids
      if (
        assignmentIdsRaw !== undefined &&
        assignmentIdsRaw !== null &&
        !Array.isArray(assignmentIdsRaw)
      ) {
        throw new Error(
          'PollWork: response assignment_ids is not an array — rejecting the malformed poll response',
        )
      }
      if (
        Array.isArray(assignmentIdsRaw) &&
        !assignmentIdsRaw.every(isSafePollAssignmentId)
      ) {
        throw new Error(
          'PollWork: response assignment_ids contains a malformed session id — rejecting the malformed poll response',
        )
      }
      const leaseExpiresAt = (data as { lease_expires_at?: unknown })
        .lease_expires_at
      // Official 2.1.328 (#629): a proxy or web filter answering HTTP 200 with
      // `{}` has neither `assignment_ids` array nor a valid `lease_expires_at`
      // date — reject so the poll loop retries instead of stopping all sessions.
      if (
        !Array.isArray(assignmentIdsRaw) &&
        !(
          typeof leaseExpiresAt === 'string' &&
          Number.isFinite(Date.parse(leaseExpiresAt))
        )
      ) {
        throw new Error(
          'PollWork: response has no assignment_ids array and no lease_expires_at date, so it most likely did not come from the API (check any proxy or gateway between this host and the API) — rejecting the malformed poll response',
        )
      }
      const assignmentIds =
        (data as { assignment_ids?: string[] }).assignment_ids ?? []
      if (assignmentIds.length === 0) {
        emptyPolls = prevEmpty + 1
        if (emptyPolls === 1 || emptyPolls % emptyPollLogEvery === 0) {
          debug(
            `[runner:api] PollWork -> ${res.status} (no work, ${emptyPolls} consecutive empty polls)`,
          )
        }
      } else {
        debug(
          `[runner:api] PollWork -> ${res.status} assignments=${assignmentIds.length}`,
        )
      }
      const sessionAssignments = (data as { session_assignments?: unknown })
        .session_assignments
      return {
        assignment_ids: assignmentIds,
        lease_expires_at:
          typeof leaseExpiresAt === 'string' ? leaseExpiresAt : undefined,
        session_assignments: Array.isArray(sessionAssignments)
          ? sessionAssignments
          : [],
      }
    },

    async issueSessionToken(runnerToken, sessionId, signal) {
      assertSafeId(sessionId, 'sessionId')
      const path = `/v1/code/runners/self-hosted/sessions/${encodeURIComponent(sessionId)}/token`
      debug(`[runner:api] POST ${path}`)
      const res = await http.post(
        `${baseUrl}${path}`,
        {},
        {
          headers: runnerAuthHeaders(runnerToken, runnerVersion),
          timeout: 15_000,
          signal,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'IssueSessionToken call')
      const body = assertJsonObjectResponseBody(
        res.data,
        'IssueSessionToken call',
      )
      if (!body.session_token) {
        throw new Error(
          'IssueSessionToken call: response missing session_token',
        )
      }
      if (body.tools_host !== undefined && body.tools_host !== null) {
        let validHost = false
        if (typeof body.tools_host === 'string' && body.tools_host.length > 0) {
          try {
            const parsed = new URL(body.tools_host)
            validHost =
              parsed.protocol === 'https:' || parsed.protocol === 'http:'
          } catch {
            validHost = false
          }
        }
        if (!validHost) {
          throw new Error(
            `IssueSessionToken call: response holds a tools_host that this runner cannot read: ${String(body.tools_host)}`,
          )
        }
      }
      debug(`[runner:api] IssueSessionToken call: -> ${res.status}`)
      return res.data
    },

    async reportSessionFailure(
      runnerToken,
      sessionId,
      reason,
      setupFailureKind,
      failureKind,
    ) {
      assertSafeId(sessionId, 'sessionId')
      debug(
        `[runner:api] POST /v1/code/runners/self-hosted/sessions/${sessionId}/report-failure reason=${reason}${setupFailureKind ? ` kind=${setupFailureKind}` : ''}${failureKind ? ` cause=${failureKind}` : ''}`,
      )
      const res = await http.post(
        `${baseUrl}/v1/code/runners/self-hosted/sessions/${sessionId}/report-failure`,
        {
          reason,
          ...(setupFailureKind ? { setup_failure_kind: setupFailureKind } : {}),
          ...(failureKind ? { failure_kind: failureKind } : {}),
        },
        {
          headers: runnerAuthHeaders(runnerToken, runnerVersion),
          timeout: 15_000,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'ReportSessionFailure')
      debug(
        `[runner:api] ReportSessionFailure -> ${res.status} excluded_count=${res.data?.excluded_count} stuck=${res.data?.stuck}`,
      )
      return res.data
    },

    async releaseSession(runnerToken, sessionId) {
      assertSafeId(sessionId, 'sessionId')
      debug(
        `[runner:api] POST /v1/code/runners/self-hosted/sessions/${sessionId}/release`,
      )
      const res = await http.post(
        `${baseUrl}/v1/code/runners/self-hosted/sessions/${sessionId}/release`,
        {},
        {
          headers: runnerAuthHeaders(runnerToken, runnerVersion),
          timeout: 15_000,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'ReleaseSession')
      const released = res.data?.released ?? true
      debug(`[runner:api] ReleaseSession -> ${res.status} released=${released}`)
      return { released: Boolean(released) }
    },

    async deregisterRunner(runnerToken, opts) {
      debug(
        `[runner:api] POST /v1/code/runners/self-hosted/deregister${opts?.reason ? ` reason=${opts.reason}` : ''}`,
      )
      const res = await http.post(
        `${baseUrl}/v1/code/runners/self-hosted/deregister`,
        opts?.reason ? { reason: opts.reason } : {},
        {
          headers: runnerAuthHeaders(runnerToken, runnerVersion),
          timeout: 10_000,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'DeregisterRunner')
      debug(`[runner:api] DeregisterRunner -> ${res.status}`)
    },

    async refreshToken(runnerToken) {
      debug('[runner:api] POST /v1/code/auth/refresh')
      const res = await http.post(
        `${baseUrl}/v1/code/auth/refresh`,
        {},
        {
          headers: runnerAuthHeaders(runnerToken, runnerVersion),
          timeout: 15_000,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'RefreshToken call')
      const body = assertJsonObjectResponseBody(res.data, 'RefreshToken call')
      if (!body.token) {
        throw new Error('RefreshToken call: response missing token')
      }
      debug(`[runner:api] RefreshToken call: -> ${res.status}`)
      return res.data
    },

    async getSessionRemoteConfig(sessionId, sessionToken, signal) {
      assertSafeId(sessionId, 'sessionId')
      debug(`[runner:api] GET /v1/code/sessions/${sessionId}/remote`)
      const hostReportParams = opts.hostReports?.()
      const hasParams =
        hostReportParams !== undefined &&
        Object.keys(hostReportParams).length > 0
      const res = await http.get(
        `${baseUrl}/v1/code/sessions/${sessionId}/remote`,
        {
          headers: sessionAuthHeaders(sessionToken),
          ...(hasParams ? { params: hostReportParams } : {}),
          timeout: 15_000,
          signal,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'GetSessionRemoteConfig')
      const l = res.data as Record<string, unknown>
      return {
        ...l,
        sources: l.sources ?? [],
        push_targets: l.push_targets ?? [],
        claude_code_args: l.claude_code_args ?? {},
        environment_variables: l.environment_variables ?? {},
      }
    },

    async registerWorker(apiBaseUrl, sessionId, sessionToken, signal) {
      assertSafeId(sessionId, 'sessionId')
      const base = apiBaseUrl.replace(/\/+$/, '')
      debug(
        `[runner:api] POST ${base}/v1/code/sessions/${sessionId}/worker/register`,
      )
      const res = await http.post(
        `${base}/v1/code/sessions/${sessionId}/worker/register`,
        { session_id: sessionId },
        {
          headers: sessionAuthHeaders(sessionToken),
          timeout: 30_000,
          signal,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'RegisterWorker')
      const epoch = Number.parseInt(String(res.data?.worker_epoch), 10)
      if (Number.isNaN(epoch)) {
        throw new Error(
          `RegisterWorker: invalid worker_epoch in response: ${res.data?.worker_epoch}`,
        )
      }
      debug(
        `[runner:api] RegisterWorker -> ${res.status} worker_epoch=${epoch}`,
      )
      return epoch
    },

    async postWorkerEvents(
      apiBaseUrl,
      sessionId,
      sessionToken,
      workerEpoch,
      events,
      signal,
    ) {
      assertSafeId(sessionId, 'sessionId')
      const base = apiBaseUrl.replace(/\/+$/, '')
      const noun = events.length === 1 ? 'event' : 'events'
      debug(
        `[runner:api] POST ${base}/v1/code/sessions/${sessionId}/worker/events (${events.length} ${noun})`,
      )
      const res = await http.post(
        `${base}/v1/code/sessions/${sessionId}/worker/events`,
        {
          worker_epoch: workerEpoch,
          events: events.map(payload => ({ payload })),
        },
        {
          headers: sessionAuthHeaders(sessionToken),
          timeout: 15_000,
          signal,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'PostWorkerEvents')
      debug(`[runner:api] PostWorkerEvents -> ${res.status}`)
    },

    async updateSessionWorkerState(
      apiBaseUrl,
      sessionId,
      sessionToken,
      workerEpoch,
      workerStatus,
      signal,
    ) {
      assertSafeId(sessionId, 'sessionId')
      const base = apiBaseUrl.replace(/\/+$/, '')
      debug(`[runner:api] PUT ${base}/v1/code/sessions/${sessionId}/worker`)
      const res = await http.put(
        `${base}/v1/code/sessions/${sessionId}/worker`,
        workerStatus === undefined
          ? { worker_epoch: workerEpoch }
          : { worker_epoch: workerEpoch, worker_status: workerStatus },
        {
          headers: sessionAuthHeaders(sessionToken),
          timeout: 15_000,
          signal,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'UpdateSessionWorkerState')
      debug(`[runner:api] UpdateSessionWorkerState -> ${res.status}`)
    },

    async heartbeat(apiBaseUrl, sessionId, sessionToken, workerEpoch, signal) {
      assertSafeId(sessionId, 'sessionId')
      const base = apiBaseUrl.replace(/\/+$/, '')
      let res
      try {
        res = await http.post(
          `${base}/v1/code/sessions/${sessionId}/worker/heartbeat`,
          { worker_epoch: workerEpoch },
          {
            headers: sessionAuthHeaders(sessionToken),
            timeout: 10_000,
            signal,
            validateStatus: s => s < 500,
          },
        )
      } catch (err) {
        if (
          !signal?.aborted &&
          (err as { response?: unknown } | undefined)?.response === undefined
        ) {
          destroyAllFreeSockets()
        }
        throw err
      }
      if (isServerErrorClosingStatus(res.status)) {
        destroyAllFreeSockets()
      }
      assertRunnerApiOk(res.status, res.data, 'Heartbeat')
    },

    async forwardDiagnostics(
      apiBaseUrl,
      sessionId,
      sessionToken,
      workerEpoch,
      lines,
    ) {
      assertSafeId(sessionId, 'sessionId')
      if (lines.length === 0) return
      const base = apiBaseUrl.replace(/\/+$/, '')
      debug(
        `[runner:api] POST ${base}/v1/code/sessions/${sessionId}/worker/diagnostics (${lines.length} lines)`,
      )
      const res = await http.post(
        `${base}/v1/code/sessions/${sessionId}/worker/diagnostics`,
        { worker_epoch: workerEpoch, lines },
        {
          headers: sessionAuthHeaders(sessionToken),
          timeout: 30_000,
          validateStatus: s => s < 500,
        },
      )
      assertRunnerApiOk(res.status, res.data, 'ForwardDiagnostics')
      debug(`[runner:api] ForwardDiagnostics -> ${res.status}`)
    },
  }
}

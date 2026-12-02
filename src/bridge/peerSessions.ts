import axios from 'axios'
import { getOauthConfig } from '../constants/oauth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import { isCcrV2EnvEnabled } from '../utils/residualFinalEnvGates.js'
import {
  CCR_BYOC_BETA,
  getAnthropicClientPlatform,
  getOAuthHeaders,
  prepareApiRequest,
} from '../utils/teleport/api.js'
import { getClaudeCodeUserAgent } from '../utils/userAgent.js'
import { validateBridgeId } from './bridgeApi.js'
import { getBridgeAccessToken } from './bridgeConfig.js'
import { extractBridge403Resource } from './codeSessionApi.js'
import { getReplBridgeHandle } from './replBridgeHandle.js'
import { toCompatSessionId } from './sessionIdCompat.js'
import {
  clearTrustedDeviceTokenCache,
  enrollTrustedDevice,
  getTrustedDeviceToken,
} from './trustedDevice.js'

export type BridgePeerSession = {
  address: string
  name?: string
  cwd?: string
  pid?: number
  /**
   * densable 2.1.229 Esf — when false, ListAgents shows "offline".
   * Live local registry peers default to connected; remote cloud rows set transport.
   */
  connected?: boolean
  transport?: 'uds' | 'bridge' | 'cloud' | 'did'
  status?: string
}

/** densable q_i — account bridge peer list page budget */
export const BRIDGE_PEER_LIST_PAGE_BUDGET = 5

export type BridgeAccountPeerRow = {
  id: string
  title: string | null
  status: string
  updated_at: string
  environmentKind?: string
  connected?: boolean
}

export type ListBridgePeerSessionsStatus = {
  failed: boolean
  truncated: boolean
}

/** densable nBe — prefer /v1/code/sessions when CCR v2 session CRUD is on */
function useCcrV2SessionCrud(): boolean {
  if (isCcrV2EnvEnabled()) return true
  return getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_ccr_v2_session_crud_cli',
    false,
  )
}

/** densable JGv + 2.1.333 #261 (`ccs`) */
export function isBridgeEnvironmentKind(kind: unknown): kind is string {
  return (
    kind === 'bridge' ||
    kind === 'anthropic_cloud' ||
    kind === 'byoc' ||
    kind === 'snap' ||
    kind === 'ccs'
  )
}

/**
 * Official 2.1.333 #261 (`Sbt`): any recognized non-`'bridge'` environment kind
 * (including `'ccs'`, `'anthropic_cloud'`, `'byoc'`, `'snap'`) is a cloud session,
 * NOT an offline Remote Control session.
 */
export function isCloudEnvironmentKind(kind: unknown): boolean {
  return typeof kind === 'string' && kind !== 'bridge'
}

/** densable Pm / strip session_/cse_ for identity compare */
function stripSessionTag(id: string): string {
  return id.replace(/^(?:session|cse)_/, '')
}

/**
 * densable qGv / listBridgePeerSessions — paginated account RC session list.
 * Sets status.truncated when page budget exhausted with more remaining.
 */
export async function listBridgePeerSessions(
  status?: ListBridgePeerSessionsStatus,
): Promise<BridgeAccountPeerRow[]> {
  let accessToken: string
  let orgUUID: string
  try {
    ;({ accessToken, orgUUID } = await prepareApiRequest())
  } catch (err) {
    logForDebugging(`[bridge:peers] auth prep failed: ${errorMessage(err)}`)
    if (status) status.failed = true
    return []
  }

  const ccrV2 = useCcrV2SessionCrud()
  const base = `${getOauthConfig().BASE_API_URL}${
    ccrV2 ? '/v1/code/sessions' : '/v1/sessions'
  }`
  const headers: Record<string, string> = {
    ...getOAuthHeaders(accessToken),
    ...(!ccrV2
      ? {
          'anthropic-beta': CCR_BYOC_BETA,
          'x-organization-uuid': orgUUID,
        }
      : {}),
    'User-Agent': getClaudeCodeUserAgent(),
  }
  let trusted = getTrustedDeviceToken()
  if (trusted) headers['X-Trusted-Device-Token'] = trusted

  const selfId = getReplBridgeHandle()?.bridgeSessionId
  const selfBody = selfId ? stripSessionTag(selfId) : undefined
  const out: BridgeAccountPeerRow[] = []
  const seen = new Set<string>()
  let cursor: string | null = null
  let truncated = false
  let retriedTrusted = false

  for (let page = 0; page < BRIDGE_PEER_LIST_PAGE_BUDGET; page++) {
    const params = new URLSearchParams()
    if (ccrV2) params.set('limit', '100')
    if (cursor) params.set(ccrV2 ? 'cursor' : 'after_id', cursor)
    const qs = params.toString()
    const url = qs ? `${base}?${qs}` : base
    let response: {
      status: number
      data: {
        data?: unknown
        next_cursor?: string | null
        has_more?: boolean
        last_id?: string | null
      }
    }
    try {
      response = await axios.get(url, {
        headers,
        timeout: 15_000,
        maxRedirects: 0,
        validateStatus: (s: number) => s < 500,
      })
    } catch (err) {
      logForDebugging(
        `[bridge:peers] list request failed: ${errorMessage(err)}`,
      )
      if (status) status.failed = true
      return out
    }

    if (
      response.status === 403 &&
      !retriedTrusted &&
      extractBridge403Resource(response.data) === 'untrusted_device'
    ) {
      retriedTrusted = true
      clearTrustedDeviceTokenCache()
      await enrollTrustedDevice()
      const next = getTrustedDeviceToken()
      if (next) {
        headers['X-Trusted-Device-Token'] = next
        trusted = next
        page--
        continue
      }
    }

    if (response.status !== 200) {
      logForDebugging(`[bridge:peers] list failed ${response.status}`)
      if (status) status.failed = true
      return out
    }

    const body = response.data
    if (
      body === null ||
      typeof body !== 'object' ||
      !Array.isArray(body.data)
    ) {
      logForDebugging('[bridge:peers] list body `data` not an array; stopping')
      if (status) status.failed = true
      return out
    }

    for (const raw of body.data) {
      try {
        if (!raw || typeof raw !== 'object') continue
        const row = raw as Record<string, unknown>
        const isCompat = 'session_status' in row
        const sessionStatus = isCompat
          ? String(row.session_status ?? '')
          : row.status === 'archived'
            ? 'archived'
            : row.worker_status === 'running' ||
                row.worker_status === 'requires_action'
              ? String(row.worker_status)
              : 'idle'
        if (sessionStatus === 'archived') continue
        const idRaw = typeof row.id === 'string' ? row.id : ''
        if (!idRaw) continue
        const id = isCompat ? idRaw : toCompatSessionId(idRaw)
        const bodyId = stripSessionTag(id)
        if (selfBody && bodyId === selfBody) continue
        if (seen.has(bodyId)) continue
        seen.add(bodyId)
        const title =
          typeof row.title === 'string'
            ? row.title
            : row.title === null
              ? null
              : null
        const updated =
          (isCompat
            ? typeof row.updated_at === 'string'
              ? row.updated_at
              : ''
            : typeof row.last_event_at === 'string'
              ? row.last_event_at
              : '') ?? ''
        const conn = row.connection_status
        out.push({
          id,
          title,
          status: sessionStatus,
          updated_at: updated,
          ...(isBridgeEnvironmentKind(row.environment_kind)
            ? { environmentKind: String(row.environment_kind) }
            : {}),
          ...(conn === 'connected' || conn === 'disconnected'
            ? { connected: conn === 'connected' }
            : {}),
        })
      } catch (err) {
        logForDebugging(
          `[bridge:peers] skipping malformed session row: ${errorMessage(err)}`,
        )
      }
    }

    const next = ccrV2
      ? (body.next_cursor ?? null)
      : body.has_more
        ? (body.last_id ?? null)
        : null
    if (!next) break
    cursor = next
    if (page === BRIDGE_PEER_LIST_PAGE_BUDGET - 1) {
      truncated = true
      logForDebugging(
        `[bridge:peers] page budget exhausted with more sessions remaining (scanned ${BRIDGE_PEER_LIST_PAGE_BUDGET} pages)`,
      )
    }
  }

  logForDebugging(
    `[bridge:peers] listed ${out.length} peer sessions${
      truncated
        ? ` — TRUNCATED at ${BRIDGE_PEER_LIST_PAGE_BUDGET} pages (more sessions exist)`
        : ''
    }`,
  )
  if (status) status.truncated = truncated
  return out
}

/**
 * List locally registered sessions that have published a Remote Control
 * session ID. The PID registry is the local source of truth for bridge peers
 * already known to this machine; SendMessage can use these bridge:<id>
 * addresses when the current process has an active bridge handle.
 */
export async function listBridgePeers(): Promise<BridgePeerSession[]> {
  const { listAllLiveSessions } = await import('../utils/udsClient.js')
  const sessions = await listAllLiveSessions()
  const peers: BridgePeerSession[] = []

  for (const session of sessions) {
    if (session.pid === process.pid || !session.bridgeSessionId) continue
    const compatId = toCompatSessionId(session.bridgeSessionId)
    peers.push({
      address: `bridge:${compatId}`,
      name: session.name ?? session.kind,
      cwd: session.cwd,
      pid: session.pid,
      transport: 'bridge',
      // densable Esf: live registry entry → connected; dead/stale would be offline
      connected: session.alive !== false,
    })
  }

  return peers
}

/**
 * Send a plain-text message to another Claude session via the bridge API.
 *
 * Called by SendMessageTool when the target address scheme is "bridge:".
 * Uses the current ReplBridgeHandle to derive the sender identity and
 * the session ingress URL for the POST request.
 *
 * @param target - Target session ID (from the "bridge:<sessionId>" address)
 * @param message - Plain text message content (structured messages are rejected upstream)
 * @returns { ok: true } on success, { ok: false, error } on failure. Never throws.
 */
export type PostInterClaudeMessageOptions = {
  fromName?: string
  fromMode?: 'bypass' | 'prompting'
  inboundHopChain?: readonly string[]
  fromPlugin?: string
  /** Optional AbortSignal for retry waits during a short service pause (#262). */
  signal?: AbortSignal
  /** @internal Override sleep for deterministic unit tests (#262). */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Official 2.1.333 #262 (`ve`/`be`/`Se`/`Ee`): retry constants during a short service pause. */
export const PEER_SEND_FALLBACK_RETRY_MS = 1_000
export const PEER_SEND_MAX_RETRY_AFTER_MS = 20_000
export const PEER_SEND_MAX_RETRIES = 3
export const PEER_SEND_RETRY_BUDGET_MS = 60_000

/**
 * Official 2.1.333 #262 (`znr`): parse a Retry-After header (seconds or HTTP date)
 * into a positive delay in milliseconds.
 */
export function parseRetryAfterMs(header: unknown): number | undefined {
  const raw = Array.isArray(header) ? header[0] : header
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw * 1000)
  }
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const secs = Number(trimmed)
    return Number.isFinite(secs) && secs > 0
      ? Math.round(secs * 1000)
      : undefined
  }
  const dateMs = Date.parse(trimmed)
  if (!Number.isNaN(dateMs)) {
    const delta = dateMs - Date.now()
    return delta > 0 ? delta : undefined
  }
  return undefined
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(t)
      resolve()
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    t.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export type PostInterClaudeMessageResult =
  | { ok: true }
  | {
      ok: false
      error: string
      /** Official 2.1.328 (#430): true when timeout / 408 / ambiguous transport error means the server may have accepted the message. */
      mayHaveArrived?: boolean
      /** Official 2.1.328 (#430): true ONLY on 404/410/session-ended responses (NOT timeout or 429 rate limit). */
      sessionMayHaveEnded?: boolean
    }

/**
 * Official 2.1.328 (#430): format a cross-session bridge/cloud send failure.
 * When `mayHaveArrived` is true (timeout / 408 / ambiguous network error),
 * warn Claude not to resend blindly and never report a stale-address error.
 */
export function formatInterClaudeSendFailure(
  target: string,
  result: {
    error?: string
    mayHaveArrived?: boolean
    sessionMayHaveEnded?: boolean
  },
): string {
  const errText = result.error || 'unknown'
  if (result.mayHaveArrived) {
    return (
      `Sending to ${target} was not confirmed (${errText}), so the message may have arrived. ` +
      `Do not send it again unless you learn that it did not arrive, or that session may get it twice. ` +
      `Tell your user, or check with that session later.`
    )
  }
  return `Failed to send to ${target}: ${errText}`
}

export async function postInterClaudeMessage(
  target: string,
  message: string,
  opts?: PostInterClaudeMessageOptions,
): Promise<PostInterClaudeMessageResult> {
  try {
    const handle = getReplBridgeHandle()
    if (!handle) {
      return { ok: false, error: 'Bridge not connected' }
    }

    const normalizedTarget = target.trim()
    if (!normalizedTarget) {
      return { ok: false, error: 'No target session specified' }
    }

    const accessToken = getBridgeAccessToken()
    if (!accessToken) {
      return { ok: false, error: 'No access token available' }
    }

    const compatTarget = toCompatSessionId(normalizedTarget)
    // Validate against path traversal — same allowlist as bridgeApi.ts
    validateBridgeId(compatTarget, 'target sessionId')
    const from = toCompatSessionId(handle.bridgeSessionId)
    const baseUrl = handle.sessionIngressUrl

    // densable 2.1.228 #13 — fbr(bridge:from, Soa()??name, body): wrap content so
    // other-machine receivers show RC session name (selfTitle) as sender.
    let fromName: string | undefined = opts?.fromName
    if (fromName === undefined) {
      try {
        const { getSessionId } = await import('../bootstrap/state.js')
        const { getCurrentSessionTitle } = await import(
          '../utils/sessionStorage.js'
        )
        fromName = getCurrentSessionTitle(getSessionId())
      } catch {
        // optional
      }
    }
    const { formatCanonicalCrossSessionMessage, parseCrossSessionHopChain } =
      await import('../utils/crossSessionMessage.js')
    const { advancePeerHopChain, hashAddressToHopToken } = await import(
      '../utils/peerAdmission.js'
    )
    // Gold Tkn(U, m?cBe(xEe(m)):void 0) — HMAC of bridge:session, not UDS token.
    const priorHopChain =
      opts?.inboundHopChain !== undefined
        ? opts.inboundHopChain
        : parseCrossSessionHopChain(message)
    const hopChain = advancePeerHopChain(
      priorHopChain,
      hashAddressToHopToken(`bridge:${from}`),
    )
    const content = formatCanonicalCrossSessionMessage(message, {
      from: `bridge:${from}`,
      ...(fromName !== undefined ? { fromName } : {}),
      ...(opts?.fromMode !== undefined ? { fromMode: opts.fromMode } : {}),
      ...(hopChain !== undefined ? { hopChain } : {}),
    })

    const url = `${baseUrl}/v1/sessions/${encodeURIComponent(compatTarget)}/messages`
    const payload = {
      type: 'peer_message',
      from,
      content,
      ...(opts?.fromPlugin !== undefined
        ? { from_plugin: opts.fromPlugin }
        : {}),
    }
    const reqConfig = {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
        'anthropic-client-platform': getAnthropicClientPlatform(),
      },
      timeout: 10_000,
      maxRedirects: 0,
      validateStatus: (s: number) => s < 500,
    }
    const waitMs = opts?.sleepFn ?? sleepWithAbort

    const sendOnce = () => axios.post(url, payload, reqConfig)
    let response: Awaited<ReturnType<typeof sendOnce>>
    try {
      response = await sendOnce()
    } catch (firstErr: unknown) {
      // Official 2.1.333 #262 (`de`): wait up to 60s and retry when the service
      // is briefly paused (503 with Retry-After ≤ 20s, up to 3 tries) or on a
      // single transient/ambiguous error (1s backoff).
      let lastErr: unknown = firstErr
      let totalWaitedMs = 0
      let recovered: Awaited<ReturnType<typeof sendOnce>> | undefined
      for (let attempt = 1; attempt <= PEER_SEND_MAX_RETRIES; attempt++) {
        if (opts?.signal?.aborted) break
        const errResp:
          | { status?: number; headers?: Record<string, unknown> }
          | undefined =
          lastErr && typeof lastErr === 'object' && 'response' in lastErr
            ? (
                lastErr as {
                  response?: {
                    status?: number
                    headers?: Record<string, unknown>
                  }
                }
              ).response
            : undefined
        const retryAfterMs =
          errResp && errResp.status === 503
            ? parseRetryAfterMs(
                errResp.headers?.['retry-after'] ??
                  errResp.headers?.['Retry-After'],
              )
            : undefined
        if (
          retryAfterMs !== undefined &&
          retryAfterMs <= PEER_SEND_MAX_RETRY_AFTER_MS
        ) {
          const delay = retryAfterMs * attempt
          if (totalWaitedMs + delay > PEER_SEND_RETRY_BUDGET_MS) break
          totalWaitedMs += delay
          await waitMs(delay, opts?.signal)
          if (opts?.signal?.aborted) break
        } else if (
          attempt === 1 &&
          (errResp?.status === 503 ||
            (() => {
              const code =
                lastErr && typeof lastErr === 'object' && 'code' in lastErr
                  ? String((lastErr as { code?: unknown }).code)
                  : ''
              return (
                code === 'ECONNABORTED' ||
                code === 'ETIMEDOUT' ||
                code === 'ECONNRESET' ||
                code === 'EPIPE'
              )
            })())
        ) {
          totalWaitedMs += PEER_SEND_FALLBACK_RETRY_MS
          await waitMs(PEER_SEND_FALLBACK_RETRY_MS, opts?.signal)
          if (opts?.signal?.aborted) break
        } else {
          break
        }
        try {
          const retryRes = await sendOnce()
          logForDebugging(`[bridge:peers] posted again: ${retryRes.status}`)
          if (
            retryRes.status === 200 ||
            retryRes.status === 201 ||
            retryRes.status === 204
          ) {
            recovered = retryRes
            break
          }
          // Non-2xx after retry: preserve original ambiguity/error semantics
          break
        } catch (retryErr: unknown) {
          lastErr = retryErr
        }
      }
      if (!recovered) {
        throw lastErr
      }
      response = recovered
    }

    if (
      response.status === 200 ||
      response.status === 201 ||
      response.status === 204
    ) {
      logForDebugging(
        `[bridge:peer] Message sent to ${compatTarget} (${response.status})`,
      )
      return { ok: true }
    }

    const detail =
      typeof response.data === 'object' && response.data?.error?.message
        ? response.data.error.message
        : `HTTP ${response.status}`
    logForDebugging(`[bridge:peer] Send failed: ${detail}`)
    // Official 2.1.328 (#430): distinguish ambiguous timeouts (408) and rate
    // limits (429) from genuinely ended/gone sessions (404/410).
    if (response.status === 408) {
      return {
        ok: false,
        error: detail,
        mayHaveArrived: true,
        sessionMayHaveEnded: false,
      }
    }
    if (response.status === 429) {
      return {
        ok: false,
        error: detail,
        mayHaveArrived: false,
        sessionMayHaveEnded: false,
      }
    }
    if (response.status === 404 || response.status === 410) {
      return {
        ok: false,
        error: detail,
        mayHaveArrived: false,
        sessionMayHaveEnded: true,
      }
    }
    return {
      ok: false,
      error: detail,
      mayHaveArrived: response.status >= 500,
      sessionMayHaveEnded: false,
    }
  } catch (err: unknown) {
    const msg = errorMessage(err)
    logForDebugging(`[bridge:peer] postInterClaudeMessage error: ${msg}`)
    const code =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code)
        : ''
    const isTimeoutOrAmbiguous =
      code === 'ECONNABORTED' ||
      code === 'ETIMEDOUT' ||
      code === 'ECONNRESET' ||
      code === 'EPIPE' ||
      /timeout|timed out|socket hang up|aborted/i.test(msg)
    return {
      ok: false,
      error: msg,
      mayHaveArrived: isTimeoutOrAmbiguous,
      sessionMayHaveEnded: false,
    }
  }
}

import {
  createFetchWithInit,
  type FetchLike,
} from '@modelcontextprotocol/client'
import { type IncomingMessage, request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Readable } from 'node:stream'
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib'
import pMap from 'p-map'
import type { Tool } from '../../Tool.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getClaudeAIOAuthTokens,
  handleOAuth401Error,
} from '../../utils/auth.js'
import { TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../utils/errors.js'
import {
  assertHostNotSsrfBlocked,
  createSsrfGuardedLookup,
  isBlockedHostnameOrIp,
  type SsrfDnsLookupFn,
} from '../../utils/hooks/ssrfGuard.js'
import { logMCPDebug, logMCPError } from '../../utils/log.js'
import { HostSlot, getBootstrapSessionHost } from '../../utils/sessionRoot.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { logOTelEvent } from '../../utils/telemetry/events.js'
import { isToolDetailsLoggingEnabled } from '../analytics/metadata.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import {
  ClaudeAuthProvider,
  dialedWithoutOAuth,
  getServerKey,
  hasRecentTransientMcpRefreshFailure,
  McpCredentialStoreUnavailableError,
  serverHasStoredRefreshToken,
  wrapFetchWithStepUpDetection,
} from './auth.js'
import {
  clearMcpAuthCache,
  isMcpAuthCached,
  setMcpAuthCacheEntry,
} from './authCache.js'

export {
  clearMcpAuthCache,
  isMcpAuthCached,
  McpCredentialStoreUnavailableError,
  setMcpAuthCacheEntry,
}
import {
  getCliOwnedAsyncBearerProvider,
  getCliOwnedBearerProvider,
  isCliOwnedBearerConfig,
  isCliOwnedConfig,
  wrapCliOwnedFetch,
} from './cliOwnedConfigs.js'
import {
  type ConnectAuthFlags,
  type ConnectAuthHeaderRejection,
  classifyConnectAuthHeaderRejection,
  connectAuthStatusCode,
  resolveConnectAuthFlags,
  shouldSkipOAuthAuthProvider,
} from './connectAuthClassify.js'
import { getMcpTimeoutMs } from './mcpConnectTimeout.js'
import {
  type FirstPartyAuthRejection,
  type FirstPartyBearerBag,
  shouldUseFirstPartyAutoAuth,
  wrapFirstPartyAutoAuthFetch,
} from './mcpFirstPartyAutoAuth.js'
import type {
  MCPServerConnection,
  McpHTTPServerConfig,
  McpSSEServerConfig,
  ScopedMcpServerConfig,
} from './types.js'
import { getLoggingSafeMcpBaseUrl } from './utils.js'

/**
 * Custom error class to indicate that an MCP tool call failed due to
 * authentication issues (e.g., expired OAuth token returning 401).
 * This error should be caught at the tool execution layer to update
 * the client's status to 'needs-auth'.
 */
export class McpAuthError extends Error {
  serverName: string
  authErrorKind: 'token_expired' | 'insufficient_scope' | 'not_connected'
  firstPartyBearer?: unknown
  requestedScope?: string
  constructor(
    serverName: string,
    message: string,
    authErrorKind:
      | 'token_expired'
      | 'insufficient_scope'
      | 'not_connected' = 'token_expired',
    firstPartyBearer?: unknown,
    requestedScope?: string,
  ) {
    super(message)
    this.name = 'McpAuthError'
    this.serverName = serverName
    this.authErrorKind = authErrorKind
    this.firstPartyBearer = firstPartyBearer
    this.requestedScope = requestedScope
  }
}

export type McpSessionExpiryKind =
  | 'session_expired_404'
  | 'connection_closed_call_refused'
  | 'connection_closed_call_not_run'
  | 'connection_closed_http'

/**
 * Thrown when an MCP session has expired and the connection cache has been cleared.
 * The caller should get a fresh client via ensureConnectedClient and retry
 * (gated by `mayHaveRun` / `readOnlyHint` / `idempotentHint`).
 */
export class McpSessionExpiredError extends Error {
  readonly expiryKind: McpSessionExpiryKind

  constructor(
    serverName: string,
    expiryKind: McpSessionExpiryKind = 'session_expired_404',
  ) {
    super(`MCP server "${serverName}" session expired`)
    this.name = 'McpSessionExpiredError'
    this.expiryKind = expiryKind
  }

  get mayHaveRun(): boolean {
    switch (this.expiryKind) {
      case 'session_expired_404':
      case 'connection_closed_call_refused':
      case 'connection_closed_call_not_run':
        return false
      case 'connection_closed_http':
      default:
        return true
    }
  }
}

/**
 * Thrown when an MCP tool returns `isError: true`. Carries the result's `_meta`
 * so SDK consumers can still receive it — per the MCP spec, `_meta` is on the
 * base Result type and is valid on error results.
 */
export class McpToolCallError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  constructor(
    message: string,
    telemetryMessage: string,
    readonly mcpMeta?: { _meta?: Record<string, unknown> },
  ) {
    super(message, telemetryMessage)
    this.name = 'McpToolCallError'
  }
}

/**
 * Detects whether an error is an MCP "Session not found" error (HTTP 404 + JSON-RPC code -32001).
 * Per the MCP spec, servers return 404 when a session ID is no longer valid.
 * We check both signals to avoid false positives from generic 404s (wrong URL, server gone, etc.).
 */
export function isMcpSessionExpiredError(error: Error): boolean {
  const httpStatus =
    'code' in error ? (error as Error & { code?: number }).code : undefined
  if (httpStatus !== 404) {
    return false
  }
  return (
    error.message.includes('"code":-32001') ||
    error.message.includes('"code": -32001')
  )
}

type HostConnectionHelpersState = {
  lastRejectedClaudeAiBearerToken: string | undefined
}

const hostConnectionHelpersSlot = new HostSlot<HostConnectionHelpersState>(
  () => ({
    lastRejectedClaudeAiBearerToken: undefined,
  }),
)

function getHostConnectionHelpersState(): HostConnectionHelpersState {
  return hostConnectionHelpersSlot.of(getBootstrapSessionHost())
}

/**
 * Spread-ready analytics field for the server's base URL. Calls
 * getLoggingSafeMcpBaseUrl once (not twice like the inline ternary it replaces).
 * Typed as AnalyticsMetadata since the URL is query-stripped and safe to log.
 */
export function mcpBaseUrlAnalytics(serverRef: ScopedMcpServerConfig): {
  mcpServerBaseUrl?: AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
} {
  const url = getLoggingSafeMcpBaseUrl(serverRef)
  return url
    ? {
        mcpServerBaseUrl:
          url as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }
    : {}
}

export type McpTransportSsrfPolicy = {
  allowLoopback: boolean
  lookup?: SsrfDnsLookupFn
}

const mcpServerSsrfPolicies = new WeakMap<object, McpTransportSsrfPolicy>()

export function markSsrfGuardedMcpServerConfig(
  serverRef: object,
  policy: McpTransportSsrfPolicy = { allowLoopback: false },
): void {
  mcpServerSsrfPolicies.set(serverRef, {
    allowLoopback: policy.allowLoopback,
    ...(policy.lookup ? { lookup: policy.lookup } : {}),
  })
}

export function getMcpServerSsrfPolicy(
  serverRef: object | undefined,
): McpTransportSsrfPolicy | undefined {
  return serverRef ? mcpServerSsrfPolicies.get(serverRef) : undefined
}

const ORIGINAL_GLOBAL_FETCH: typeof globalThis.fetch = globalThis.fetch
const MAX_MCP_TRANSPORT_REDIRECTS = 5

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  )
}

function isNullBodyStatus(status: number, method: string): boolean {
  return (
    method === 'HEAD' ||
    status === 101 ||
    status === 204 ||
    status === 205 ||
    status === 304 ||
    isRedirectStatus(status)
  )
}

function toReplayableBodyBuffer(
  body: RequestInit['body'] | undefined,
): Buffer | string | undefined {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return body
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) return Buffer.from(body)
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  }
  return undefined
}

function fetchHopWithPinnedLookup(
  url: URL,
  init: RequestInit | undefined,
  lookup: ReturnType<typeof createSsrfGuardedLookup>,
): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase()
  const reqHeaders = new Headers(init?.headers)
  if (!reqHeaders.has('accept-encoding')) {
    reqHeaders.set('accept-encoding', 'identity')
  }
  const headerObj: Record<string, string> = {}
  reqHeaders.forEach((value, key) => {
    headerObj[key] = value
  })
  const bodyPayload = toReplayableBodyBuffer(init?.body)

  return new Promise<Response>((resolve, reject) => {
    const signal = init?.signal
    if (signal?.aborted) {
      reject(
        signal.reason ??
          new DOMException('The operation was aborted.', 'AbortError'),
      )
      return
    }

    const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    let resStream: Readable | undefined

    const onAbort = () => {
      const reason =
        signal?.reason ??
        new DOMException('The operation was aborted.', 'AbortError')
      resStream?.destroy(reason instanceof Error ? reason : undefined)
      req.destroy(reason instanceof Error ? reason : undefined)
      if (!settled) {
        settled = true
        cleanupAbort()
        reject(reason)
      }
    }

    const cleanupAbort = () => {
      signal?.removeEventListener('abort', onAbort)
    }

    const req = requestFn(
      url,
      {
        method,
        headers: headerObj,
        lookup: (hostname, options, callback) => {
          lookup(hostname, options, (err, address, family) => {
            if (err) {
              callback(err, '', 4)
              return
            }
            if (Array.isArray(address)) {
              callback(
                null,
                address.map(entry =>
                  typeof entry === 'string'
                    ? { address: entry, family: entry.includes(':') ? 6 : 4 }
                    : {
                        address: entry.address,
                        family:
                          entry.family === 6 || entry.address.includes(':')
                            ? 6
                            : 4,
                      },
                ),
              )
              return
            }
            if (typeof address === 'string') {
              callback(null, address, family === 6 ? 6 : 4)
              return
            }
            callback(
              null,
              address.address,
              address.family === 6 || address.address.includes(':') ? 6 : 4,
            )
          })
        },
      },
      (res: IncomingMessage) => {
        const status = res.statusCode ?? 502
        const statusText = res.statusMessage ?? ''
        const responseHeaders = new Headers()
        for (const [key, val] of Object.entries(res.headers)) {
          if (val === undefined) continue
          if (Array.isArray(val)) {
            if (key.toLowerCase() === 'set-cookie') {
              for (const cookie of val) {
                responseHeaders.append(key, cookie)
              }
            } else {
              responseHeaders.set(key, val.join(', '))
            }
          } else {
            responseHeaders.set(key, val)
          }
        }

        if (isNullBodyStatus(status, method)) {
          settled = true
          cleanupAbort()
          res.resume()
          resolve(
            new Response(null, {
              status,
              statusText,
              headers: responseHeaders,
            }),
          )
          return
        }

        const contentEncoding = (res.headers['content-encoding'] ?? '')
          .toString()
          .trim()
          .toLowerCase()
        let decoded: Readable = res
        if (contentEncoding === 'gzip' || contentEncoding === 'x-gzip') {
          decoded = res.pipe(createGunzip())
          responseHeaders.delete('content-encoding')
          responseHeaders.delete('content-length')
        } else if (contentEncoding === 'deflate') {
          decoded = res.pipe(createInflate())
          responseHeaders.delete('content-encoding')
          responseHeaders.delete('content-length')
        } else if (contentEncoding === 'br') {
          decoded = res.pipe(createBrotliDecompress())
          responseHeaders.delete('content-encoding')
          responseHeaders.delete('content-length')
        }
        resStream = decoded

        let streamClosed = false
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            decoded.on('data', (chunk: Buffer | Uint8Array) => {
              if (!streamClosed) {
                controller.enqueue(
                  chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk),
                )
              }
            })
            decoded.on('end', () => {
              cleanupAbort()
              if (!streamClosed) {
                streamClosed = true
                controller.close()
              }
            })
            decoded.on('error', err => {
              cleanupAbort()
              if (!streamClosed) {
                streamClosed = true
                controller.error(err)
              }
            })
          },
          cancel() {
            streamClosed = true
            cleanupAbort()
            decoded.destroy()
            res.destroy()
            req.destroy()
          },
        })

        settled = true
        resolve(
          new Response(stream, {
            status,
            statusText,
            headers: responseHeaders,
          }),
        )
      },
    )

    signal?.addEventListener('abort', onAbort, { once: true })

    req.on('error', err => {
      if (!settled) {
        settled = true
        cleanupAbort()
        reject(err)
      }
    })

    if (bodyPayload !== undefined) {
      req.end(bodyPayload)
    } else if (init?.body !== undefined && init.body !== null) {
      void new Request(url, init)
        .arrayBuffer()
        .then(ab => {
          if (!req.destroyed) {
            req.end(Buffer.from(ab))
          }
        })
        .catch(err => {
          req.destroy(err instanceof Error ? err : new Error(String(err)))
        })
    } else {
      req.end()
    }
  })
}

async function assertMcpTransportHopAllowed(
  url: URL,
  policy: McpTransportSsrfPolicy,
): Promise<void> {
  const protocol = url.protocol.toLowerCase()
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(
      `MCP transport blocked disallowed URL scheme '${url.protocol}'`,
    )
  }
  if (
    isBlockedHostnameOrIp(url.hostname, { allowLoopback: policy.allowLoopback })
  ) {
    throw Object.assign(
      new Error(
        `Request blocked by SSRF guard: disallowed host '${url.hostname}' in MCP transport`,
      ),
      {
        code: 'ERR_HTTP_HOOK_BLOCKED_ADDRESS',
        hostname: url.hostname,
      },
    )
  }
  await assertHostNotSsrfBlocked(
    url.hostname,
    { allowLoopback: policy.allowLoopback },
    policy.lookup,
  )
}

async function executeGuardedMcpHop(
  innerFetch: FetchLike,
  url: URL,
  init: RequestInit,
  policy: McpTransportSsrfPolicy,
): Promise<Response> {
  await assertMcpTransportHopAllowed(url, policy)
  const hasProxyDispatcher = Boolean(
    (init as { dispatcher?: unknown }).dispatcher,
  )
  const isMockedFetch =
    innerFetch !== ORIGINAL_GLOBAL_FETCH ||
    globalThis.fetch !== ORIGINAL_GLOBAL_FETCH ||
    'mock' in innerFetch
  if (hasProxyDispatcher || isMockedFetch) {
    return innerFetch(url, init)
  }
  const pinnedLookup = createSsrfGuardedLookup(
    { allowLoopback: policy.allowLoopback },
    policy.lookup,
  )
  return fetchHopWithPinnedLookup(url, init, pinnedLookup)
}

function collectConfiguredHeaderNames(
  serverRef: object | undefined,
  extraHeaderNames?: Iterable<string>,
): Set<string> {
  const names = new Set<string>([
    'authorization',
    'cookie',
    'proxy-authorization',
    'x-claude-code-ide-authorization',
  ])
  if (serverRef && 'headers' in serverRef) {
    const rawHeaders = (serverRef as { headers?: unknown }).headers
    if (rawHeaders && typeof rawHeaders === 'object') {
      for (const key of Object.keys(rawHeaders)) {
        names.add(key.toLowerCase())
      }
    }
  }
  if (extraHeaderNames) {
    for (const key of extraHeaderNames) {
      names.add(key.toLowerCase())
    }
  }
  return names
}

export function wrapMcpTransportFetchWithSsrfGuard(
  innerFetch: FetchLike,
  serverRef?: object,
  extraSensitiveHeaderNames?: Iterable<string>,
): FetchLike {
  const explicitPolicy = getMcpServerSsrfPolicy(serverRef)
  const sensitiveHeaders = collectConfiguredHeaderNames(
    serverRef,
    extraSensitiveHeaderNames,
  )

  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    let currentUrl =
      url instanceof URL ? new URL(url.href) : new URL(String(url))
    const initialOrigin = currentUrl.origin
    const redirectMode: RequestRedirect = init?.redirect ?? 'follow'

    if (redirectMode === 'manual' || redirectMode === 'error') {
      if (explicitPolicy) {
        return executeGuardedMcpHop(
          innerFetch,
          currentUrl,
          { ...init, redirect: redirectMode },
          explicitPolicy,
        )
      }
      return innerFetch(url, init)
    }

    let currentMethod = (init?.method ?? 'GET').toUpperCase()
    let currentBody = init?.body
    const currentHeaders = new Headers(init?.headers)

    for (let hop = 0; hop <= MAX_MCP_TRANSPORT_REDIRECTS; hop++) {
      const hopInit: RequestInit = {
        ...init,
        method: currentMethod,
        body: currentBody,
        headers: currentHeaders,
        redirect: 'manual',
      }
      const hopPolicy: McpTransportSsrfPolicy | undefined =
        explicitPolicy ??
        (hop > 0 && currentUrl.origin !== initialOrigin
          ? { allowLoopback: false }
          : undefined)

      const response = hopPolicy
        ? await executeGuardedMcpHop(innerFetch, currentUrl, hopInit, hopPolicy)
        : await innerFetch(currentUrl, hopInit)

      if (!isRedirectStatus(response.status)) {
        return response
      }

      const location = response.headers.get('location')
      if (!location) {
        return response
      }
      void response.body?.cancel().catch(() => {})

      if (hop === MAX_MCP_TRANSPORT_REDIRECTS) {
        throw new Error(
          `MCP transport exceeded maximum redirects (${MAX_MCP_TRANSPORT_REDIRECTS})`,
        )
      }

      const nextUrl = new URL(location, currentUrl)
      const nextProtocol = nextUrl.protocol.toLowerCase()
      if (nextProtocol !== 'http:' && nextProtocol !== 'https:') {
        throw new Error(
          `MCP transport redirect blocked: disallowed scheme '${nextUrl.protocol}'`,
        )
      }
      if (
        currentUrl.protocol.toLowerCase() === 'https:' &&
        nextProtocol === 'http:'
      ) {
        throw new Error(
          'MCP transport redirect blocked: HTTPS to HTTP downgrade is not allowed',
        )
      }

      if (nextUrl.origin !== currentUrl.origin) {
        for (const name of sensitiveHeaders) {
          currentHeaders.delete(name)
        }
      }

      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) &&
          currentMethod === 'POST')
      ) {
        currentMethod = 'GET'
        currentBody = undefined
        currentHeaders.delete('content-length')
        currentHeaders.delete('content-type')
        currentHeaders.delete('content-encoding')
        currentHeaders.delete('transfer-encoding')
      } else if (
        currentBody !== undefined &&
        currentBody !== null &&
        toReplayableBodyBuffer(currentBody) === undefined
      ) {
        throw new Error(
          'MCP transport cannot replay streaming request body across HTTP redirect',
        )
      }

      currentUrl = nextUrl
    }

    throw new Error(
      `MCP transport exceeded maximum redirects (${MAX_MCP_TRANSPORT_REDIRECTS})`,
    )
  }
}

/**
 * Shared handler for sse/http/claudeai-proxy auth failures during connect:
 * emits tengu_mcp_server_needs_auth, caches the needs-auth entry, and returns
 * the needs-auth connection result.
 */
export function wrapRemoteMcpFetch(
  authProvider: ClaudeAuthProvider | undefined,
  firstPartyBag?: FirstPartyBearerBag,
  serverRef?: object,
  extraSensitiveHeaderNames?: Iterable<string>,
): FetchLike {
  const base = wrapMcpTransportFetchWithSsrfGuard(
    createFetchWithInit(),
    serverRef,
    extraSensitiveHeaderNames,
  )
  let fetch: FetchLike = authProvider
    ? wrapFetchWithStepUpDetection(base, authProvider)
    : base
  // Gold: if(k) U=jZe(U,k); U=St(U,t); if(L) U=Gt(U,d).
  // Gt = Hr — per-request Ukn/Bkn/jkn on cli-owned configs (not Bt).
  fetch = wrapFetchWithTimeout(fetch)
  if (firstPartyBag) {
    fetch = wrapFirstPartyAutoAuthFetch(fetch, firstPartyBag) as FetchLike
  }
  if (serverRef && isCliOwnedConfig(serverRef)) {
    fetch = wrapCliOwnedFetch(fetch as never, serverRef) as FetchLike
  }
  return fetch
}

const BUILTIN_ACCOUNT_GATED_MCP_SERVERS = new Set([
  'claude-artifacts',
  'artifacts',
  'remote-devices',
])

export const BUILTIN_MCP_NOT_AVAILABLE_ERROR =
  'Not available for this account right now'

/**
 * Official 2.1.332 #70 (`cae` / `uae` in `chunk-dtyscqef.js` & `chunk-qr1speva.js`):
 * Returns true when a built-in account-gated MCP server (e.g. `claude-artifacts`
 * returning HTTP 404 or `remote-devices` returning HTTP 410) isn't turned on
 * for the account. Such expected account-gated misses must not emit a failed
 * OpenTelemetry `mcp_server_connection` event at startup.
 */
export function isBuiltinMcpServerDisabledForAccount(candidate: {
  name: string
  type?: string
  errorCode?: string
  config?: ScopedMcpServerConfig
}): boolean {
  if (candidate.type && candidate.type !== 'failed') return false
  if (!BUILTIN_ACCOUNT_GATED_MCP_SERVERS.has(candidate.name)) return false
  const code = candidate.errorCode
  if (
    (candidate.name === 'claude-artifacts' || candidate.name === 'artifacts') &&
    (code === '404' || code === 'ENDPOINT_NOT_FOUND')
  ) {
    return (
      candidate.config?.scope === 'dynamic' ||
      candidate.config?.scope === 'claudeai' ||
      candidate.config?.type === 'http' ||
      candidate.config?.type === 'claudeai-proxy'
    )
  }
  if (candidate.name === 'remote-devices' && code === '410') {
    return candidate.config?.scope === 'dynamic'
  }
  return false
}

/**
 * Official 2.1.332 #70 (`$i` in `chunk-qr1speva.js`): emit an OpenTelemetry
 * `mcp_server_connection` event unless the server is a built-in server that
 * isn't turned on for the account.
 */
export function emitMcpServerConnectionOtelEvent(
  name: string,
  serverRef: ScopedMcpServerConfig,
  details: {
    status: 'connected' | 'disconnected' | 'failed'
    durationMs: number
    errorCode?: string
    error?: string
  },
): boolean {
  if (
    details.status === 'failed' &&
    isBuiltinMcpServerDisabledForAccount({
      name,
      type: 'failed',
      errorCode: details.errorCode,
      config: serverRef,
    })
  ) {
    return false
  }
  const includeDetails = isToolDetailsLoggingEnabled()
  void logOTelEvent('mcp_server_connection', {
    status: details.status,
    transport_type: serverRef.type ?? 'stdio',
    server_scope: serverRef.scope,
    duration_ms: String(Math.round(details.durationMs)),
    ...(details.errorCode ? { error_code: String(details.errorCode) } : {}),
    ...(includeDetails
      ? {
          server_name: name,
          ...(details.error ? { error: details.error } : {}),
        }
      : {}),
  })
  return true
}

export function connectAuthRejectedResult(
  name: string,
  serverRef: ScopedMcpServerConfig,
  transportType: 'sse' | 'http',
  classified: ConnectAuthHeaderRejection | FirstPartyAuthRejection,
): MCPServerConnection {
  logEvent('tengu_mcp_server_connection_failed', {
    transportType:
      transportType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    errorCode:
      classified.errorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...mcpBaseUrlAnalytics(serverRef),
  })
  logMCPError(name, classified.message)
  return {
    name,
    type: 'failed',
    config: serverRef,
    error: classified.message,
    errorCode: classified.errorCode,
    ...('displayDetail' in classified && classified.displayDetail !== undefined
      ? { displayDetail: classified.displayDetail }
      : {}),
  }
}

export function maybeConnectAuthHeaderRejection(
  error: unknown,
  flags: ConnectAuthFlags | undefined,
): ConnectAuthHeaderRejection | undefined {
  if (!flags) return undefined
  return classifyConnectAuthHeaderRejection({
    error,
    statusCode: connectAuthStatusCode(error),
    hasUserAuthHeader: flags.hasUserAuthHeader,
    helperMintsAuthHeader: flags.helperMintsAuthHeader,
  })
}

export async function resolveRemoteConnectAuth(
  name: string,
  serverRef: ScopedMcpServerConfig,
  combinedHeaders: Record<string, string>,
): Promise<{
  flags: ConnectAuthFlags
  authProvider: ClaudeAuthProvider | undefined
  useFirstPartyAuth: boolean
}> {
  const flags = resolveConnectAuthFlags(serverRef, combinedHeaders)
  // Official `k=ce||re||L||me?void 0:new EFe`.
  // ce/re = Authorization already set. me skip EFe stays Ste (sync bearer).
  // L !me uses bOe (sync or async). L = o$+Jn+mn token || (Vx && e9), not jo.
  const cliOwned =
    getCliOwnedBearerProvider(serverRef) !== undefined ||
    getCliOwnedAsyncBearerProvider(serverRef) !== undefined
  const useFirstPartyAuth = await shouldUseFirstPartyAutoAuth({
    type: serverRef.type,
    url: 'url' in serverRef ? serverRef.url : undefined,
    flags,
    cliOwned,
  })
  if (useFirstPartyAuth) {
    logEvent('tengu_mcp_first_party_auto_auth', {
      transportType:
        serverRef.type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...mcpBaseUrlAnalytics(serverRef),
    })
  }
  const skipOAuth =
    ('url' in serverRef && dialedWithoutOAuth.get(name) === serverRef.url) ||
    shouldSkipOAuthAuthProvider(flags) ||
    isCliOwnedBearerConfig(serverRef) ||
    useFirstPartyAuth
  const authProvider = skipOAuth
    ? undefined
    : new ClaudeAuthProvider(
        name,
        serverRef as McpSSEServerConfig | McpHTTPServerConfig,
      )
  return { flags, authProvider, useFirstPartyAuth }
}

/**
 * Official 2.1.326 #17 (`L3n` / `di` @334979413): When a configured
 * `headersHelper` failed or was skipped in an untrusted workspace, do NOT
 * persist a cross-session `needs-auth` cache entry for HTTP/SSE servers that
 * have no stored OAuth refresh token (and are not XAA), so other sessions do
 * not start without that server.
 */
export function shouldSkipPersistingMcpNeedsAuthCache(options: {
  name: string
  serverRef: ScopedMcpServerConfig
  transportType: 'sse' | 'http' | 'claudeai-proxy'
  lacksHelperHeaders?: boolean
  hasStoredRefreshToken?: boolean
}): boolean {
  if (!options.lacksHelperHeaders) {
    return false
  }
  if (options.transportType !== 'http' && options.transportType !== 'sse') {
    return false
  }
  const hasXaa =
    (options.serverRef.type === 'http' || options.serverRef.type === 'sse') &&
    Boolean(options.serverRef.oauth?.xaa)
  if (hasXaa) {
    return false
  }
  const hasRefresh =
    options.hasStoredRefreshToken ??
    (options.serverRef.type === 'http' || options.serverRef.type === 'sse'
      ? serverHasStoredRefreshToken(options.name, options.serverRef)
      : false)
  return !hasRefresh
}

export function handleRemoteAuthFailure(
  name: string,
  serverRef: ScopedMcpServerConfig,
  transportType: 'sse' | 'http' | 'claudeai-proxy',
  options?: {
    lacksHelperHeaders?: boolean
    hasStoredRefreshToken?: boolean
  },
): MCPServerConnection {
  // Official 2.1.325 #2304: if OAuth token refresh only suffered a brief
  // transient refusal (5xx / timeout / non-permanent OAuth error), do NOT
  // stick the server in the 15-minute needs-auth cache — allow automatic
  // recovery and keep mcp_tool hooks active on retry.
  const isTransientRefresh =
    (serverRef.type === 'sse' || serverRef.type === 'http') &&
    hasRecentTransientMcpRefreshFailure(getServerKey(name, serverRef))
  if (isTransientRefresh) {
    logMCPDebug(
      name,
      `Transient token refresh failure — skipping sticky needs-auth cache so next call can recover`,
    )
    return {
      name,
      type: 'failed',
      config: serverRef,
      error: 'Temporary OAuth token refresh failure',
      errorCode: 'TRANSIENT_REFRESH_FAILED',
    }
  }
  logEvent('tengu_mcp_server_needs_auth', {
    transportType:
      transportType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...mcpBaseUrlAnalytics(serverRef),
  })
  const label: Record<typeof transportType, string> = {
    sse: 'SSE',
    http: 'HTTP',
    'claudeai-proxy': 'claude.ai proxy',
  }
  logMCPDebug(
    name,
    `Authentication required for ${label[transportType]} server`,
  )
  if (
    shouldSkipPersistingMcpNeedsAuthCache({
      name,
      serverRef,
      transportType,
      lacksHelperHeaders: options?.lacksHelperHeaders,
      hasStoredRefreshToken: options?.hasStoredRefreshToken,
    })
  ) {
    logMCPDebug(
      name,
      `headersHelper did not supply headers and no OAuth refresh token is stored — skipping cross-session needs-auth cache`,
    )
  } else {
    setMcpAuthCacheEntry(name)
  }
  return { name, type: 'needs-auth', config: serverRef }
}

/**
 * densable LOs / ClaudeAiProxyBearerRejectedError — session token rejected by
 * claude.ai proxy after refresh attempt. Distinct from generic 401 so tools/list
 * can set discoveryBearerRejected and UI can prompt `/login` without flipping
 * the client to needs-auth.
 */
export class ClaudeAiProxyBearerRejectedError extends Error {
  code = 'CLAUDEAI_BEARER_REJECTED' as const
  reasonCode = 'claudeai_bearer_rejected' as const
  constructor() {
    super(
      'claude.ai rejected the session token — it may lack connector scopes or be invalid. Run /login.',
    )
    this.name = 'ClaudeAiProxyBearerRejectedError'
  }
}

/** densable kXe — Error with code CLAUDEAI_BEARER_REJECTED. */
export function isClaudeAiBearerRejectedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as { code?: unknown }).code === 'CLAUDEAI_BEARER_REJECTED'
  )
}

/**
 * #2002: Remember the last claude.ai bearer token rejected by the connector
 * gateway so that when the user runs `/login` in another terminal and a new
 * access token lands in storage, subsequent messages/calls automatically
 * detect the refreshed sign-in and reconnect instead of staying stuck in a
 * failed state.
 */
export function recordRejectedClaudeAiBearerToken(token: string): void {
  getHostConnectionHelpersState().lastRejectedClaudeAiBearerToken = token
}

export function clearRejectedClaudeAiBearerToken(): void {
  const state = hostConnectionHelpersSlot.peek(getBootstrapSessionHost())
  if (state) {
    state.lastRejectedClaudeAiBearerToken = undefined
  }
}

export function hasClaudeAiBearerRecoveredAfterLogin(
  readToken: () => string | undefined = () =>
    getClaudeAIOAuthTokens()?.accessToken,
): boolean {
  const lastRejected = hostConnectionHelpersSlot.peek(
    getBootstrapSessionHost(),
  )?.lastRejectedClaudeAiBearerToken
  if (!lastRejected) return false
  const current = readToken()
  return Boolean(current && current !== lastRejected)
}

/**
 * Fetch wrapper for claude.ai proxy connections. Attaches the OAuth bearer
 * token and retries once on 401 via handleOAuth401Error (force-refresh).
 *
 * densable Xmd: after 401 + !tokenChanged + token still same → throw
 * ClaudeAiProxyBearerRejectedError (not return 401). That surfaces
 * discoveryBearerRejected on tools/list while keeping the client connected.
 *
 * The Anthropic API path has this retry (withRetry.ts, grove.ts) to handle
 * memoize-cache staleness and clock drift. Without the same here, a single
 * stale token mass-401s every claude.ai connector and sticks them all in the
 * 15-min needs-auth cache.
 */
export function createClaudeAiProxyFetch(innerFetch: FetchLike): FetchLike {
  return async (url, init) => {
    const doRequest = async () => {
      await checkAndRefreshOAuthTokenIfNeeded()
      const currentTokens = getClaudeAIOAuthTokens()
      if (!currentTokens) {
        throw new Error('No claude.ai OAuth token available')
      }
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const headers = new Headers(init?.headers)
      headers.set('Authorization', `Bearer ${currentTokens.accessToken}`)
      const redirect: RequestRedirect =
        init?.redirect === 'error' ? 'error' : 'manual'
      const response = await innerFetch(url, { ...init, headers, redirect })
      // Return the exact token that was sent. Reading getClaudeAIOAuthTokens()
      // again after the request is wrong under concurrent 401s: another
      // connector's handleOAuth401Error clears the memoize cache, so we'd read
      // the NEW token from keychain, pass it to handleOAuth401Error, which
      // finds same-as-keychain → returns false → skips retry. Same pattern as
      // bridgeApi.ts withOAuthRetry (token passed as fn param).
      return { response, sentToken: currentTokens.accessToken }
    }

    const { response, sentToken } = await doRequest()
    if (response.status !== 401) {
      return response
    }
    // densable: proxy-classified error code → return 401 (not bearer-reject throw)
    const proxyErrorCode = response.headers.get('X-Mcp-Error-Code') ?? undefined
    if (proxyErrorCode) {
      logEvent('tengu_mcp_claudeai_proxy_401', {
        tokenChanged:
          false as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        proxyErrorCode:
          proxyErrorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return response
    }
    // handleOAuth401Error returns true only if the token actually changed
    // (keychain had a newer one, or force-refresh succeeded). Gate retry on
    // that — otherwise we double round-trip time for every connector whose
    // downstream service genuinely needs auth (the common case: 30+ servers
    // with "MCP server requires authentication but no OAuth token configured").
    const tokenChanged = await handleOAuth401Error(sentToken).catch(() => false)
    logEvent('tengu_mcp_claudeai_proxy_401', {
      tokenChanged:
        tokenChanged as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (!tokenChanged) {
      // densable: ELOCKED contention check — if token still same, throw LOs
      // #2002: Also clear memoized token cache once so a fresh `/login` from
      // another terminal is immediately picked up on the next message.
      const now = getClaudeAIOAuthTokens()?.accessToken
      if (!now || now === sentToken) {
        recordRejectedClaudeAiBearerToken(sentToken)
        throw new ClaudeAiProxyBearerRejectedError()
      }
    }
    try {
      const retryResult = await doRequest()
      if (
        retryResult.response.status === 401 &&
        !retryResult.response.headers.get('X-Mcp-Error-Code')
      ) {
        recordRejectedClaudeAiBearerToken(retryResult.sentToken)
        throw new ClaudeAiProxyBearerRejectedError()
      }
      if (retryResult.response.status !== 401) {
        clearRejectedClaudeAiBearerToken()
      }
      return retryResult.response
    } catch (error) {
      // densable: retry itself failed — rethrow bearer reject; else return 401
      if (isClaudeAiBearerRejectedError(error)) throw error
      // Retry itself failed (network error). Return the original 401 so the
      // outer handler can classify it.
      return response
    }
  }
}

// Minimal interface for WebSocket instances passed to mcpWebSocketTransport
export type WsClientLike = {
  readonly readyState: number
  close(): void
  send(data: string): void
}

/**
 * Create a ws.WebSocket client with the MCP protocol.
 * Bun's ws shim types lack the 3-arg constructor (url, protocols, options)
 * that the real ws package supports, so we cast the constructor here.
 */
export async function createNodeWsClient(
  url: string,
  options: Record<string, unknown>,
): Promise<WsClientLike> {
  const wsModule = await import('ws')
  const WS = wsModule.default as unknown as new (
    url: string,
    protocols: string[],
    options: Record<string, unknown>,
  ) => WsClientLike
  return new WS(url, ['mcp'], options)
}

/** densable y0 — outer MCP connection race (MCP_TIMEOUT, default 30s). */
export function getConnectionTimeoutMs(): number {
  return getMcpTimeoutMs()
}

/**
 * Default timeout for individual MCP requests (auth, tool calls, etc.)
 */
export const MCP_REQUEST_TIMEOUT_MS = 60000

/**
 * MCP Streamable HTTP spec requires clients to advertise acceptance of both
 * JSON and SSE on every POST. Servers that enforce this strictly reject
 * requests without it (HTTP 406).
 * https://modelcontextprotocol.io/specification/2025-03-26/basic/transports#sending-messages-to-the-server
 */
const MCP_STREAMABLE_HTTP_ACCEPT = 'application/json, text/event-stream'

/**
 * Wraps a fetch function to apply a fresh timeout signal to each request.
 * This avoids the bug where a single AbortSignal.timeout() created at connection
 * time becomes stale after 60 seconds, causing all subsequent requests to fail
 * immediately with "The operation timed out." Uses a 60-second timeout.
 *
 * Also ensures the Accept header required by the MCP Streamable HTTP spec is
 * present on POSTs. The MCP SDK sets this inside StreamableHTTPClientTransport.send(),
 * but it is attached to a Headers instance that passes through an object spread here,
 * and some runtimes/agents have been observed dropping it before it reaches the wire.
 * See https://github.com/anthropics/claude-agent-sdk-typescript/issues/202.
 * Normalizing here (the last wrapper before fetch()) guarantees it is sent.
 *
 * GET requests are excluded from the timeout since, for MCP transports, they are
 * long-lived SSE streams meant to stay open indefinitely. (Auth-related GETs use
 * a separate fetch wrapper with its own timeout in auth.ts.)
 *
 * @param baseFetch - The fetch function to wrap
 */
function isJsonRpcNotificationBody(
  body: RequestInit['body'] | undefined,
): boolean {
  if (typeof body !== 'string') return false
  try {
    const parsed: unknown = JSON.parse(body)
    const messages = Array.isArray(parsed) ? parsed : [parsed]
    return (
      messages.length > 0 &&
      messages.every(
        (m): m is Record<string, unknown> =>
          typeof m === 'object' &&
          m !== null &&
          'method' in m &&
          (!('id' in m) || m.id === undefined),
      )
    )
  } catch {
    return false
  }
}

export function wrapFetchWithTimeout(baseFetch: FetchLike): FetchLike {
  return async (url: string | URL, init?: RequestInit) => {
    const method = (init?.method ?? 'GET').toUpperCase()

    // Skip timeout for GET requests - in MCP transports, these are long-lived SSE streams.
    // (OAuth discovery GETs in auth.ts use a separate createAuthFetch() with its own timeout.)
    if (method === 'GET') {
      return baseFetch(url, init)
    }

    // Normalize headers and guarantee the Streamable-HTTP Accept value. new Headers()
    // accepts HeadersInit | undefined and copies from plain objects, tuple arrays,
    // and existing Headers instances — so whatever shape the SDK handed us, the
    // Accept value survives the spread below as an own property of a concrete object.
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const headers = new Headers(init?.headers)
    if (!headers.has('accept')) {
      headers.set('accept', MCP_STREAMABLE_HTTP_ACCEPT)
    }

    // Use setTimeout instead of AbortSignal.timeout() so we can clearTimeout on
    // completion. AbortSignal.timeout's internal timer is only released when the
    // signal is GC'd, which in Bun is lazy — ~2.4KB of native memory per request
    // lingers for the full 60s even when the request completes in milliseconds.
    const controller = new AbortController()
    const timer = setTimeout(
      c =>
        c.abort(new DOMException('The operation timed out.', 'TimeoutError')),
      MCP_REQUEST_TIMEOUT_MS,
      controller,
    )
    timer.unref?.()

    const parentSignal = init?.signal
    const abort = () => controller.abort(parentSignal?.reason)
    parentSignal?.addEventListener('abort', abort)
    if (parentSignal?.aborted) {
      controller.abort(parentSignal.reason)
    }

    const cleanup = () => {
      clearTimeout(timer)
      parentSignal?.removeEventListener('abort', abort)
    }

    try {
      const response = await baseFetch(url, {
        ...init,
        headers,
        signal: controller.signal,
      })
      cleanup()
      // #643: @modelcontextprotocol/client calls await response.text() on
      // notification replies (e.g. 202 or !hasRequests); cancel the body so a
      // server that leaves the body open does not hang for 30s.
      if (
        method === 'POST' &&
        response.ok &&
        isJsonRpcNotificationBody(init?.body)
      ) {
        void response.body?.cancel().catch(() => {})
      }
      return response
    } catch (error) {
      cleanup()
      throw error
    }
  }
}

export function getMcpServerConnectionBatchSize(): number {
  return parseInt(process.env.MCP_SERVER_CONNECTION_BATCH_SIZE || '', 10) || 3
}

export function getRemoteMcpServerConnectionBatchSize(): number {
  return (
    parseInt(process.env.MCP_REMOTE_SERVER_CONNECTION_BATCH_SIZE || '', 10) ||
    20
  )
}

export function isLocalMcpServer(config: ScopedMcpServerConfig): boolean {
  return !config.type || config.type === 'stdio' || config.type === 'sdk'
}

// For the IDE MCP servers, we only include specific tools
const ALLOWED_IDE_TOOLS = ['mcp__ide__executeCode', 'mcp__ide__getDiagnostics']
export function isIncludedMcpTool(tool: Tool): boolean {
  return (
    !tool.name.startsWith('mcp__ide__') || ALLOWED_IDE_TOOLS.includes(tool.name)
  )
}

/**
 * Generates the cache key for a server connection
 * @param name Server name
 * @param serverRef Server configuration
 * @returns Cache key string
 */
export function getServerCacheKey(
  name: string,
  serverRef: ScopedMcpServerConfig,
): string {
  const ssrfPolicy = getMcpServerSsrfPolicy(serverRef)
  const ssrfSuffix = ssrfPolicy
    ? `:ssrf(${ssrfPolicy.allowLoopback ? 'loopback' : 'strict'})`
    : ''
  return `${name}-${jsonStringify(serverRef)}${ssrfSuffix}`
}

/**
 * Compares two MCP server configurations for equality (ignoring scope metadata).
 */
export function areMcpConfigsEqual(
  a: ScopedMcpServerConfig,
  b: ScopedMcpServerConfig,
): boolean {
  // Quick type check first
  if (a.type !== b.type) return false

  // Compare by serializing - this handles all config variations
  // We exclude 'scope' from comparison since it's metadata, not connection config
  const { scope: _scopeA, ...configA } = a
  const { scope: _scopeB, ...configB } = b
  return jsonStringify(configA) === jsonStringify(configB)
}

// Process items with bounded concurrency using p-map (sliding window), so a
// slow server only occupies one slot instead of blocking an entire batch
// boundary. Same concurrency ceiling, same results, better scheduling.
export async function processBatched<T>(
  items: T[],
  concurrency: number,
  processor: (item: T) => Promise<void>,
): Promise<void> {
  await pMap(items, processor, { concurrency })
}

import {
  type AuthorizationServerMetadata,
  discoverAuthorizationServerMetadata,
  discoverOAuthServerInfo,
  type FetchLike,
  type OAuthTokens,
} from '@modelcontextprotocol/client'
import { createHash } from 'crypto'
import { errorMessage } from '../../../utils/errors.js'
import {
  isBlockedHostnameOrIp,
  type ssrfGuardedLookup,
} from '../../../utils/hooks/ssrfGuard.js'
import { logMCPDebug } from '../../../utils/log.js'
import { jsonParse, jsonStringify } from '../../../utils/slowOperations.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../analytics/growthbook.js'
import { logEvent } from '../../analytics/index.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../analytics/metadata.js'
import { getMcpServerHeaders } from '../headersHelper.js'
import type { McpHTTPServerConfig, McpSSEServerConfig } from '../types.js'
import { getLoggingSafeMcpBaseUrl } from '../utils.js'
import {
  executeSsrfBoundFetchHop,
  isLoopbackHttpUrl,
  stripCrossOriginCredentialHeaders,
} from './ssrfOidcFetch.js'
import { IssuerEchoCrossOriginError } from './errorsAndKeys.js'

/**
 * Timeout for individual OAuth requests (metadata discovery, token refresh, etc.)
 */
const AUTH_REQUEST_TIMEOUT_MS = 30000

/** RFC 6749 token response: access_token + token_type required. */
function isOAuthTokenResponse(value: unknown): value is OAuthTokens {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return typeof v.access_token === 'string' && typeof v.token_type === 'string'
}

/** RFC 6749 error response: { error: string, ... } without access_token. */
function asOAuthErrorBody(
  value: unknown,
):
  | { error: string; error_description?: string; error_uri?: string }
  | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as Record<string, unknown>
  if (typeof v.error !== 'string') return undefined
  if (typeof v.access_token === 'string') return undefined
  return {
    error: v.error,
    ...(typeof v.error_description === 'string'
      ? { error_description: v.error_description }
      : {}),
    ...(typeof v.error_uri === 'string' ? { error_uri: v.error_uri } : {}),
  }
}

function parseAuthorizationServerMetadata(
  value: unknown,
): AuthorizationServerMetadata {
  if (!value || typeof value !== 'object') {
    throw new Error('Invalid authorization server metadata: not an object')
  }
  // densable/v2 discoverAuthorizationServerMetadata returns the same bag;
  // configuredMetadataUrl path only needs a structural object for the SDK auth().
  return value as AuthorizationServerMetadata
}

/**
 * Some OAuth servers (notably Slack) return HTTP 200 for all responses,
 * signaling errors via the JSON body instead. The SDK's executeTokenRequest
 * only calls parseErrorResponse when !response.ok, so a 200 with
 * {"error":"invalid_grant"} gets treated as a token body and
 * surfaces as opaque request_failed instead of invalid_grant.
 *
 * This wrapper peeks at 2xx POST response bodies and rewrites ones that
 * look like OAuth error objects (not token responses) to a 400 Response,
 * so the client auth error-class mapping applies. The same fetchFn is also
 * used for DCR POSTs, but DCR success responses have no {error: string}
 * field so they don't match the rewrite condition.
 *
 * Slack uses non-standard error codes (invalid_refresh_token observed live
 * at oauth.v2.user.access; expired_refresh_token/token_expired per Slack's
 * token rotation docs) where RFC 6749 specifies invalid_grant. We normalize
 * those so invalid_grant handling / token invalidation fires correctly.
 */
const NONSTANDARD_INVALID_GRANT_ALIASES = new Set([
  'invalid_refresh_token',
  'expired_refresh_token',
  'token_expired',
])

/* eslint-disable eslint-plugin-n/no-unsupported-features/node-builtins --
 * Response has been stable in Node since 18; the rule flags it as
 * experimental-until-21 which is incorrect. Pattern matches existing
 * createAuthFetch suppressions in this file. */
async function normalizeOAuthErrorBody(response: Response): Promise<Response> {
  if (!response.ok) {
    return response
  }
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = jsonParse(text)
  } catch {
    return new Response(text, response)
  }
  if (isOAuthTokenResponse(parsed)) {
    return new Response(text, response)
  }
  const errBody = asOAuthErrorBody(parsed)
  if (!errBody) {
    return new Response(text, response)
  }
  const normalized = NONSTANDARD_INVALID_GRANT_ALIASES.has(errBody.error)
    ? {
        error: 'invalid_grant',
        error_description:
          errBody.error_description ??
          `Server returned non-standard error code: ${errBody.error}`,
      }
    : errBody
  return new Response(jsonStringify(normalized), {
    status: 400,
    statusText: 'Bad Request',
    headers: response.headers,
  })
}
/* eslint-enable eslint-plugin-n/no-unsupported-features/node-builtins */

const MAX_AUTH_HEADER_REDIRECTS = 5
const OAUTH_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const OAUTH_POST_TO_GET_STRIP_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
] as const

function formatGuardOrigin(url: URL | null): string {
  if (url === null || url.origin === 'null') return 'an unusable address'
  return url.origin.replace(/\/$/, '')
}

function isSameOriginUrl(a: string | URL, b: string | URL): boolean {
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

/**
 * Official 325 `mcp_oauth_redirect_guard` (#1847) + E5-P1-4 / P1-E3 hardening —
 * prevent OAuth requests carrying secrets (refresh tokens, client secrets, auth
 * codes) from following cross-origin redirects, forbid `https:// -> http://`
 * protocol downgrades or SSRF redirects on all methods (including GET/HEAD),
 * and strip `authorization`/`cookie`/`proxy-authorization` on any cross-origin
 * redirect.
 */
class OAuthEndpointSsrfError extends Error {
  readonly code = 'ERR_OAUTH_SSRF_BLOCKED'
  constructor(message: string) {
    super(message)
    this.name = 'OAuthEndpointSsrfError'
  }
}

function isOAuthSsrfBlockedError(err: unknown): boolean {
  if (err instanceof OAuthEndpointSsrfError) return true
  if (!(err instanceof Error)) return false
  const code = (err as { code?: unknown }).code
  if (
    code === 'ERR_HTTP_HOOK_BLOCKED_ADDRESS' ||
    code === 'ERR_OAUTH_SSRF_BLOCKED'
  ) {
    return true
  }
  return err.message.startsWith('Stopped an OAuth request:')
}

export function assertSafeOAuthEndpointUrl(
  rawUrl: string,
  label: string,
  options: { allowLoopback: boolean },
): void {
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new OAuthEndpointSsrfError(
      `Stopped an OAuth request: invalid ${label} URL`,
    )
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new OAuthEndpointSsrfError(
      `Stopped an OAuth request: disallowed scheme ${parsed.protocol} for ${label}`,
    )
  }
  if (
    isBlockedHostnameOrIp(parsed.hostname, {
      allowLoopback: options.allowLoopback,
    })
  ) {
    throw new OAuthEndpointSsrfError(
      `Stopped an OAuth request: blocked SSRF target ${formatGuardOrigin(parsed)} in ${label}.`,
    )
  }
}

export function assertSafeOAuthMetadataEndpoints(
  metadata:
    | {
        token_endpoint?: unknown
        registration_endpoint?: unknown
        revocation_endpoint?: unknown
      }
    | undefined,
  options: { allowLoopback: boolean; authorizationServerUrl?: string },
): void {
  if (
    typeof options.authorizationServerUrl === 'string' &&
    options.authorizationServerUrl.length > 0
  ) {
    assertSafeOAuthEndpointUrl(
      options.authorizationServerUrl,
      'authorization_server',
      options,
    )
  }
  if (!metadata || typeof metadata !== 'object') return
  const endpoints: Array<[string, unknown]> = [
    ['token_endpoint', metadata.token_endpoint],
    ['registration_endpoint', metadata.registration_endpoint],
    ['revocation_endpoint', metadata.revocation_endpoint],
  ]
  for (const [label, candidate] of endpoints) {
    if (typeof candidate === 'string' && candidate.length > 0) {
      assertSafeOAuthEndpointUrl(candidate, label, options)
    }
  }
}

export function wrapFetchWithOAuthRedirectGuard(
  baseFetch: FetchLike,
  options?: { maxRedirects?: number; allowLoopback?: boolean },
): FetchLike {
  const maxRedirects = options?.maxRedirects ?? MAX_AUTH_HEADER_REDIRECTS
  return async (input: string | URL, init?: RequestInit) => {
    let currentUrl = new URL(String(input))
    const allowLoopback =
      options?.allowLoopback ?? isLoopbackHttpUrl(currentUrl)
    if (
      options?.allowLoopback !== undefined &&
      isBlockedHostnameOrIp(currentUrl.hostname, { allowLoopback })
    ) {
      throw new Error(
        `Stopped an OAuth request: blocked SSRF target ${formatGuardOrigin(currentUrl)}.`,
      )
    }
    if ((init?.redirect ?? 'follow') !== 'follow') {
      return baseFetch(input, init)
    }
    let currentInit: RequestInit = { ...(init ?? {}), redirect: 'manual' }
    let currentMethod = (currentInit.method ?? 'GET').toUpperCase()
    for (let hop = 0; ; hop++) {
      const isReadOnly = currentMethod === 'GET' || currentMethod === 'HEAD'
      const response = await baseFetch(currentUrl, currentInit)
      const location = OAUTH_REDIRECT_STATUSES.has(response.status)
        ? response.headers.get('location')
        : null
      if (!location) {
        return response
      }
      void response.body?.cancel().catch(() => {})
      let nextUrl: URL | null = null
      try {
        nextUrl = new URL(location, currentUrl)
      } catch {
        nextUrl = null
      }
      if (
        nextUrl === null ||
        (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:')
      ) {
        logEvent('tengu_feature_bad', {
          feature_name:
            'mcp_oauth_redirect_guard' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          error_code:
            'unreadable_location' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        throw new Error(
          `Stopped an OAuth request, which can hold secrets: ${formatGuardOrigin(currentUrl)} redirected it to ${formatGuardOrigin(nextUrl)}. Ask the owner of ${formatGuardOrigin(currentUrl)} to remove that redirect.`,
        )
      }
      // Forbid https:// -> http:// protocol downgrade on EVERY method
      if (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
        logEvent('tengu_feature_bad', {
          feature_name:
            'mcp_oauth_redirect_guard' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          error_code:
            'protocol_downgrade' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        throw new Error(
          `Stopped an OAuth request: refusing HTTPS to HTTP redirect downgrade from ${formatGuardOrigin(currentUrl)} to ${formatGuardOrigin(nextUrl)}.`,
        )
      }
      if (isBlockedHostnameOrIp(nextUrl.hostname, { allowLoopback })) {
        throw new Error(
          `Stopped an OAuth request: refusing redirect to blocked SSRF target ${formatGuardOrigin(nextUrl)}.`,
        )
      }
      if (!isReadOnly && !isSameOriginUrl(nextUrl.href, currentUrl.href)) {
        logEvent('tengu_feature_bad', {
          feature_name:
            'mcp_oauth_redirect_guard' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          error_code:
            'not_same_origin' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        throw new Error(
          `Stopped an OAuth request, which can hold secrets: ${formatGuardOrigin(currentUrl)} redirected it to ${formatGuardOrigin(nextUrl)}. Ask the owner of ${formatGuardOrigin(currentUrl)} to remove that redirect.`,
        )
      }
      if (hop === maxRedirects) {
        logEvent('tengu_feature_bad', {
          feature_name:
            'mcp_oauth_redirect_guard' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          error_code:
            'too_many_redirects' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        throw new Error(
          `Stopped an OAuth request: ${formatGuardOrigin(currentUrl)} redirected it more than ${maxRedirects} times. Ask the owner of ${formatGuardOrigin(currentUrl)} to fix those redirects.`,
        )
      }
      let nextInit: RequestInit = currentInit
      // P1-E3: Strip credential headers on any cross-origin redirect.
      if (nextUrl.origin !== currentUrl.origin) {
        nextInit = {
          ...nextInit,
          headers: stripCrossOriginCredentialHeaders(nextInit.headers),
        }
      }
      if (
        !isReadOnly &&
        (response.status === 303 ||
          (response.status < 303 && currentMethod === 'POST'))
      ) {
        // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
        const headers = new Headers(nextInit.headers)
        for (const h of OAUTH_POST_TO_GET_STRIP_HEADERS) {
          headers.delete(h)
        }
        currentMethod = 'GET'
        nextInit = {
          ...nextInit,
          redirect: 'manual',
          method: 'GET',
          body: undefined,
          headers,
        }
      }
      currentInit = nextInit
      currentUrl = nextUrl
    }
  }
}

/**
 * Official 325 `Ac` / `Xc` (#1853) — SEP-2352 issuer comparison and stamp
 * validation. Suppresses the missing-issuer warning when `canPersistStamp` is
 * false (providers that cannot persist a stamp).
 */
export function issuersMatchSep2352(a: string, b: string): boolean {
  return (
    a === b ||
    (a.endsWith('/') && a.slice(0, -1) === b) ||
    (b.endsWith('/') && b.slice(0, -1) === a)
  )
}

export function validateSep2352Issuer<T extends { issuer?: string }>(
  stored: T | undefined,
  expectedIssuer: string,
  options?: { canPersistStamp?: boolean; warn?: (msg: string) => void },
): T | undefined {
  if (stored === undefined) return undefined
  if (stored.issuer === undefined) {
    if (options?.canPersistStamp !== false) {
      const msg =
        "[mcp-sdk] SEP-2352: stored OAuth credential has no 'issuer' stamp (pre-upgrade storage or provider not round-tripping the value). SEP-2352 isolation is inactive for this read; ensure your provider round-trips the issuer field."
      if (options?.warn) {
        options.warn(msg)
      } else {
        logMCPDebug('oauth', msg)
      }
    }
    return stored
  }
  if (issuersMatchSep2352(stored.issuer, expectedIssuer)) {
    return stored
  }
  // #2170: `MCP_SDK_GENERATION=v1` relaxes OAuth issuer sign-in checks in v2 compat mode.
  try {
    const { isMcpV1CompatMode } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../mcpV2Client.js') as typeof import('../mcpV2Client.js')
    if (isMcpV1CompatMode()) {
      const msg = `Issuer mismatch in MCP OAuth check (expected ${expectedIssuer.slice(0, 100)}, received ${stored.issuer.slice(0, 100)}). Sign-in continues, because MCP_SDK_GENERATION=v1 turns this check off.`
      if (options?.warn) {
        options.warn(msg)
      } else {
        logMCPDebug('oauth', msg)
      }
      return stored
    }
  } catch {
    // optional
  }
  return undefined
}

function isSameOriginForAuthHeaders(
  serverConfig: { url: string; headers?: unknown; headersHelper?: unknown },
  targetUrl: string | URL,
): boolean {
  return (
    (Boolean(serverConfig.headers) || Boolean(serverConfig.headersHelper)) &&
    isSameOriginUrl(String(targetUrl), serverConfig.url)
  )
}

async function getAuthRequestHeaders(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): Promise<Headers> {
  const raw = await getMcpServerHeaders(serverName, serverConfig)
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  const headers = new Headers()
  for (const [k, v] of Object.entries(raw)) {
    headers.set(k, v)
  }
  // Never let a static/helper Authorization header clobber OAuth Basic/Bearer.
  headers.delete('authorization')
  return headers
}

export async function getAuthConfiguredHeadersForUrl(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  targetUrl: string | URL,
): Promise<Record<string, string>> {
  if (!isSameOriginForAuthHeaders(serverConfig, targetUrl)) {
    return {}
  }
  const headers = await getAuthRequestHeaders(serverName, serverConfig)
  return Object.fromEntries(headers)
}

/**
 * SEA 325 `ie(e, r, n)` (#680) — injects configured `headers`/`headersHelper`
 * on same-origin OAuth requests (discovery, registration, token exchange,
 * refresh) and guards redirects so configured headers are never leaked to
 * another origin.
 */
export function wrapAuthFetchWithHeaders(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  baseFetch: FetchLike,
  options?: { allowLoopback?: boolean },
): FetchLike {
  const allowLoopback =
    options?.allowLoopback ?? isLoopbackHttpUrl(serverConfig.url)
  let headersPromise: Promise<Headers> | undefined
  return async (url: string | URL, init?: RequestInit) => {
    const isGet = (init?.method ?? 'GET').toUpperCase() === 'GET'
    let currentUrl: string | URL = url
    let currentInit: RequestInit | undefined = init
    for (let hop = 0; ; hop++) {
      if (!isSameOriginForAuthHeaders(serverConfig, currentUrl)) {
        return baseFetch(currentUrl, currentInit)
      }
      headersPromise ??= getAuthRequestHeaders(serverName, serverConfig)
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const merged = new Headers(await headersPromise)
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      new Headers(currentInit?.headers).forEach((v, k) => merged.set(k, v))
      const response = await baseFetch(currentUrl, {
        ...currentInit,
        headers: merged,
        redirect: 'manual',
      })
      const location = response.headers.get('location')
      if (
        !(response.status >= 300 && response.status < 400) ||
        !location ||
        hop === MAX_AUTH_HEADER_REDIRECTS
      ) {
        return response
      }
      const currentParsed = new URL(String(currentUrl))
      const nextUrl = new URL(location, currentParsed)
      if (currentParsed.protocol === 'https:' && nextUrl.protocol === 'http:') {
        throw new Error(
          `Stopped an OAuth request: refusing HTTPS to HTTP redirect downgrade from ${formatGuardOrigin(currentParsed)} to ${formatGuardOrigin(nextUrl)}.`,
        )
      }
      if (isBlockedHostnameOrIp(nextUrl.hostname, { allowLoopback })) {
        throw new Error(
          `Stopped an OAuth request: refusing redirect to blocked SSRF target ${formatGuardOrigin(nextUrl)}.`,
        )
      }
      const canFollow = isGet
        ? nextUrl.protocol === 'https:' ||
          (currentParsed.protocol === 'http:' && nextUrl.protocol === 'http:')
        : (response.status === 307 || response.status === 308) &&
          isSameOriginForAuthHeaders(serverConfig, nextUrl)
      if (!canFollow) {
        return response
      }
      if (nextUrl.origin !== currentParsed.origin) {
        currentInit = {
          ...(currentInit ?? {}),
          headers: stripCrossOriginCredentialHeaders(currentInit?.headers),
        }
      }
      currentUrl = nextUrl
    }
  }
}

/**
 * Creates a fetch function with a fresh 30-second timeout, connector-bound SSRF
 * DNS lookup guard (`ssrfGuardedLookup` bound to undici `Agent` / Node `http(s)`
 * lookup, eliminating DNS-rebinding TOCTOU), and redirect / HTTPS-downgrade /
 * cross-origin credential-stripping guard for each OAuth request.
 */
export function createAuthFetch(options?: {
  fetchFn?: FetchLike
  lookup?: typeof ssrfGuardedLookup
  allowLoopback?: boolean
}): FetchLike {
  const customFetchFn = options?.fetchFn
  const customLookup = options?.lookup
  const configuredAllowLoopback = options?.allowLoopback

  const buildHopFetch = (allowLoopback: boolean): FetchLike => {
    return async (url: string | URL, init?: RequestInit) => {
      const parsedUrl = new URL(String(url))
      const timeoutSignal = AbortSignal.timeout(AUTH_REQUEST_TIMEOUT_MS)
      const isPost = init?.method?.toUpperCase() === 'POST'

      if (!init?.signal) {
        const response = await executeSsrfBoundFetchHop(
          parsedUrl,
          { ...init, signal: timeoutSignal },
          {
            fetchFn: customFetchFn,
            lookup: customLookup,
            errorPrefix: 'Stopped an OAuth request',
            allowLoopback,
          },
        )
        return isPost ? normalizeOAuthErrorBody(response) : response
      }

      const controller = new AbortController()
      const abort = () => controller.abort()

      init.signal.addEventListener('abort', abort)
      timeoutSignal.addEventListener('abort', abort)

      const cleanup = () => {
        init.signal?.removeEventListener('abort', abort)
        timeoutSignal.removeEventListener('abort', abort)
      }

      if (init.signal.aborted) {
        controller.abort()
      }

      try {
        const response = await executeSsrfBoundFetchHop(
          parsedUrl,
          { ...init, signal: controller.signal },
          {
            fetchFn: customFetchFn,
            lookup: customLookup,
            errorPrefix: 'Stopped an OAuth request',
            allowLoopback,
          },
        )
        cleanup()
        return isPost ? normalizeOAuthErrorBody(response) : response
      } catch (error) {
        cleanup()
        throw error
      }
    }
  }

  if (configuredAllowLoopback !== undefined) {
    return wrapFetchWithOAuthRedirectGuard(
      buildHopFetch(configuredAllowLoopback),
      { allowLoopback: configuredAllowLoopback },
    )
  }

  const loopbackGuarded = wrapFetchWithOAuthRedirectGuard(buildHopFetch(true), {
    allowLoopback: true,
  })
  const remoteGuarded = wrapFetchWithOAuthRedirectGuard(buildHopFetch(false), {
    allowLoopback: false,
  })
  return (input: string | URL, init?: RequestInit) => {
    const isInitialLoopback = isLoopbackHttpUrl(String(input))
    return isInitialLoopback
      ? loopbackGuarded(input, init)
      : remoteGuarded(input, init)
  }
}

const TENGU_MCP_ISSUER_STRICT_ECHO = 'tengu_mcp_issuer_strict_echo'

function isIssuerStrictEchoEnabled(): boolean {
  try {
    return (
      getFeatureValue_CACHED_MAY_BE_STALE(
        TENGU_MCP_ISSUER_STRICT_ECHO,
        false,
      ) === true
    )
  } catch {
    return false
  }
}

function issuerEchoMatchesExactly(expected: string, received: string): boolean {
  return (
    received === expected ||
    (expected.endsWith('/') && received === expected.slice(0, -1))
  )
}

function parseHttpIssuerUrl(raw: string): URL | undefined {
  try {
    const parsed = new URL(raw)
    if (
      (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
      parsed.origin !== 'null'
    ) {
      return parsed
    }
  } catch {
    // invalid URL
  }
  return undefined
}

type IssuerOriginRelation = 'same_origin' | 'cross_origin' | 'unparseable'

function classifyIssuerOriginRelation(
  expected: string,
  received: string,
): IssuerOriginRelation {
  const exp = parseHttpIssuerUrl(expected)
  const rec = parseHttpIssuerUrl(received)
  if (!exp || !rec) return 'unparseable'
  if (
    exp.username !== '' ||
    exp.password !== '' ||
    rec.username !== '' ||
    rec.password !== '' ||
    rec.search !== '' ||
    rec.hash !== ''
  ) {
    return 'cross_origin'
  }
  return exp.origin === rec.origin ? 'same_origin' : 'cross_origin'
}

function collectIssuerMismatchFacets(
  expected: string,
  received: string,
): string[] {
  const exp = parseHttpIssuerUrl(expected)
  const rec = parseHttpIssuerUrl(received)
  if (!exp || !rec) return []
  const facets: string[] = []
  if (exp.protocol !== rec.protocol) facets.push('scheme')
  if (exp.username !== rec.username || exp.password !== rec.password) {
    facets.push('userinfo')
  }
  if (exp.hostname !== rec.hostname) facets.push('host')
  if (exp.port !== rec.port) facets.push('port')
  if (exp.pathname !== rec.pathname) facets.push('path')
  if (exp.search !== rec.search) facets.push('query')
  if (exp.hash !== rec.hash) facets.push('fragment')
  if (facets.length === 0) facets.push('normalization_only')
  return facets
}

function hashIssuerForTelemetry(issuer: string): string {
  return createHash('sha256').update(issuer).digest('hex').slice(0, 16)
}

type IssuerEchoSite =
  | 'rfc9728_chain'
  | 'legacy_path_fallback'
  | 'sdk_auth'
  | 'persisted_state'
  | 'refresh_rediscovery'

/**
 * Official 2.1.328 (`g$r` @chunk@334972328.js@20889): RFC 8414 §3.3
 * issuer-echo policy check. In `enforce` mode (`tengu_mcp_issuer_strict_echo`
 * enabled, or explicit `strict: true`), rejects cross-origin or unparseable
 * issuer metadata with `IssuerEchoCrossOriginError`.
 */
export function evaluateIssuerEchoPolicy({
  serverName,
  site,
  expectedIssuer,
  receivedIssuer,
  serverConfig,
  strict,
}: {
  serverName: string
  site: IssuerEchoSite
  expectedIssuer: string | undefined
  receivedIssuer: string | undefined
  serverConfig?: McpSSEServerConfig | McpHTTPServerConfig
  strict?: boolean
}): void {
  if (expectedIssuer === undefined) return
  if (
    receivedIssuer !== undefined &&
    issuerEchoMatchesExactly(expectedIssuer, receivedIssuer)
  ) {
    return
  }
  const originRelation: IssuerOriginRelation =
    receivedIssuer === undefined
      ? 'unparseable'
      : classifyIssuerOriginRelation(expectedIssuer, receivedIssuer)
  const mode = (strict ?? isIssuerStrictEchoEnabled()) ? 'enforce' : 'observe'
  const denied = mode === 'enforce' && originRelation !== 'same_origin'
  try {
    const facets =
      receivedIssuer === undefined
        ? ['issuer_missing']
        : collectIssuerMismatchFacets(expectedIssuer, receivedIssuer)
    const baseUrl = serverConfig
      ? getLoggingSafeMcpBaseUrl(serverConfig)
      : undefined
    logEvent('tengu_mcp_oauth_issuer_echo_mismatch', {
      site: site as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      mode: mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      originRelation:
        originRelation as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      outcome: (denied
        ? 'denied'
        : 'proceeded') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(facets.length > 0
        ? {
            mismatchFacets: facets.join(
              ',',
            ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          }
        : {}),
      expectedIssuerHash: hashIssuerForTelemetry(
        expectedIssuer,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(receivedIssuer !== undefined
        ? {
            receivedIssuerHash: hashIssuerForTelemetry(
              receivedIssuer,
            ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          }
        : {}),
      ...(baseUrl
        ? {
            mcpServerBaseUrl:
              baseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          }
        : {}),
    })
  } catch (telemetryErr) {
    try {
      logMCPDebug(
        serverName,
        `issuer-echo telemetry failed: ${errorMessage(telemetryErr)}`,
      )
    } catch {
      // ignore logging error
    }
  }
  if (denied) {
    throw new IssuerEchoCrossOriginError(expectedIssuer, receivedIssuer)
  }
}

/**
 * Fetches authorization server metadata, using a configured metadata URL if available,
 * otherwise performing RFC 9728 → RFC 8414 discovery via the SDK.
 *
 * Discovery order when no configured URL:
 * 1. RFC 9728: probe /.well-known/oauth-protected-resource on the MCP server,
 *    read authorization_servers[0], then RFC 8414 against that URL.
 * 2. Fallback: RFC 8414 directly against the MCP server URL (path-aware). Covers
 *    legacy servers that co-host auth metadata at /.well-known/oauth-authorization-server/{path}
 *    without implementing RFC 9728. The SDK's own fallback strips the path, so this
 *    preserves the pre-existing path-aware probe for backward compatibility.
 *
 * Note: configuredMetadataUrl is user-controlled via .mcp.json. Project-scoped MCP
 * servers require user approval before connecting (same trust level as the MCP server
 * URL itself). The HTTPS requirement here is defense-in-depth beyond schema validation
 * — RFC 8414 mandates OAuth metadata retrieval over TLS.
 */
export async function fetchAuthServerMetadata(
  serverName: string,
  serverUrl: string,
  configuredMetadataUrl: string | undefined,
  fetchFn?: FetchLike,
  resourceMetadataUrl?: URL,
  serverConfigForAnalytics?: McpSSEServerConfig | McpHTTPServerConfig,
  options?: { allowLoopback?: boolean },
): Promise<Awaited<ReturnType<typeof discoverAuthorizationServerMetadata>>> {
  const allowLoopback = options?.allowLoopback ?? isLoopbackHttpUrl(serverUrl)
  const authFetch = fetchFn ?? createAuthFetch({ allowLoopback })

  if (configuredMetadataUrl) {
    if (!configuredMetadataUrl.startsWith('https://')) {
      throw new Error(
        `authServerMetadataUrl must use https:// (got: ${configuredMetadataUrl})`,
      )
    }
    assertSafeOAuthEndpointUrl(configuredMetadataUrl, 'authServerMetadataUrl', {
      allowLoopback,
    })
    const response = await authFetch(configuredMetadataUrl, {
      headers: { Accept: 'application/json' },
    })
    if (response.ok) {
      const parsed = parseAuthorizationServerMetadata(await response.json())
      assertSafeOAuthMetadataEndpoints(parsed, { allowLoopback })
      return parsed
    }
    throw new Error(
      `HTTP ${response.status} fetching configured auth server metadata from ${configuredMetadataUrl}`,
    )
  }

  try {
    const { authorizationServerUrl, authorizationServerMetadata } =
      await discoverOAuthServerInfo(serverUrl, {
        fetchFn: authFetch,
        ...(resourceMetadataUrl && { resourceMetadataUrl }),
        skipIssuerMetadataValidation: true,
      })
    if (authorizationServerMetadata) {
      assertSafeOAuthMetadataEndpoints(authorizationServerMetadata, {
        allowLoopback,
        authorizationServerUrl,
      })
      evaluateIssuerEchoPolicy({
        serverName,
        site: 'rfc9728_chain',
        expectedIssuer: authorizationServerUrl,
        receivedIssuer: authorizationServerMetadata.issuer,
        serverConfig: serverConfigForAnalytics,
      })
      return authorizationServerMetadata
    }
  } catch (err) {
    if (
      err instanceof IssuerEchoCrossOriginError ||
      isOAuthSsrfBlockedError(err)
    ) {
      throw err
    }
    logMCPDebug(
      serverName,
      `RFC 9728 discovery failed, falling back: ${errorMessage(err)}`,
    )
  }

  const url = new URL(serverUrl)
  if (url.pathname === '/') {
    return undefined
  }
  try {
    const metadata = await discoverAuthorizationServerMetadata(url, {
      fetchFn: authFetch,
      skipIssuerValidation: true,
    })
    if (metadata) {
      assertSafeOAuthMetadataEndpoints(metadata, { allowLoopback })
      evaluateIssuerEchoPolicy({
        serverName,
        site: 'legacy_path_fallback',
        expectedIssuer: url.href,
        receivedIssuer: metadata.issuer,
        serverConfig: serverConfigForAnalytics,
      })
    }
    return metadata
  } catch (err) {
    if (
      err instanceof IssuerEchoCrossOriginError ||
      isOAuthSsrfBlockedError(err)
    ) {
      throw err
    }
    logMCPDebug(
      serverName,
      `Path-aware auth server discovery failed: ${errorMessage(err)}`,
    )
    return undefined
  }
}

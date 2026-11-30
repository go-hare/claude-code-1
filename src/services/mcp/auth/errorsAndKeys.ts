import {
  type AuthorizationServerMetadata,
  type OAuthClientInformation,
  type OAuthTokens,
  UnauthorizedError,
} from '@modelcontextprotocol/client'
import { createHash } from 'crypto'
import { TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../../utils/errors.js'
import { jsonStringify } from '../../../utils/slowOperations.js'
import type { McpHTTPServerConfig, McpSSEServerConfig } from '../types.js'

/**
 * 2.1.307 #1078 (SEA zlt): Thrown when the credential store (e.g. locked macOS
 * login keychain) cannot be read, so the client does not report stored
 * credentials as absent / overwrite needs-auth state.
 */
export class McpCredentialStoreUnavailableError extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  readonly code = 'CREDENTIAL_STORE_UNAVAILABLE' as const

  constructor(
    serverName: string,
    reason: 'unreadable' | 'read-too-late' = 'unreadable',
  ) {
    if (reason === 'unreadable') {
      super(
        `Couldn't read the stored credentials for MCP server "${serverName}", so the request didn't run. ${process.platform === 'darwin' ? "If your Mac's keychain is locked, unlock it, then try again." : 'Try again.'}`,
        'MCP credential store could not be read',
      )
    } else {
      super(
        `A request to MCP server "${serverName}" was sent without your stored credentials, so the server rejected it. The credentials are available now. Try again.`,
        'MCP credentials were read only after a request went out without them',
      )
    }
    this.name = 'McpCredentialStoreUnavailableError'
  }
}

/**
 * Official 2.1.328 (`Mne` @chunk@334972328.js@19641): RFC 8414 §3.3
 * cross-origin issuer-echo denial error.
 */
export class IssuerEchoCrossOriginError extends Error {
  readonly expected: string
  readonly received: string | undefined
  readonly code = 'issuer_echo_denied'

  constructor(expected: string, received: string | undefined) {
    super(
      `Issuer echo cross-origin mismatch (RFC 8414 §3.3): expected ${jsonStringify(expected)}, received ${jsonStringify(received)}`,
    )
    this.expected = expected
    this.received = received
    this.name = 'IssuerEchoCrossOriginError'
  }
}

/**
 * Official 2.1.328 (`_pa` @chunk@334972328.js@21585): thrown during background
 * discovery (`handleRedirection = false`) when the AS offers DCR/CIMD and no
 * tokens exist, deferring client registration until user-initiated auth.
 */
export class McpClientRegistrationDeferredError extends UnauthorizedError {
  readonly serverName: string

  constructor(serverName: string) {
    super(
      'Authentication required; client registration is deferred until the user authenticates',
    )
    this.serverName = serverName
    this.name = 'McpClientRegistrationDeferredError'
  }
}

export class AuthenticationCancelledError extends Error {
  constructor() {
    super('Authentication was cancelled')
    this.name = 'AuthenticationCancelledError'
  }
}

/**
 * Failure reasons for the `tengu_mcp_oauth_refresh_failure` event. Values
 * are emitted to analytics — keep them stable (do not rename; add new ones).
 */
export type MCPRefreshFailureReason =
  | 'metadata_discovery_failed'
  | 'no_client_info'
  | 'no_tokens_returned'
  | 'invalid_grant'
  | 'invalid_client'
  | 'unauthorized_client'
  | 'concurrent_reregister'
  | 'issuer_echo_denied'
  | 'transient_retries_exhausted'
  | 'request_failed'

/**
 * Failure reasons for the `tengu_mcp_oauth_flow_error` event. Values are
 * emitted to analytics for attribution in BigQuery. Keep stable (do not
 * rename; add new ones).
 */
export type MCPOAuthFlowErrorReason =
  | 'cancelled'
  | 'timeout'
  | 'provider_denied'
  | 'state_mismatch'
  | 'port_unavailable'
  | 'sdk_auth_failed'
  | 'token_exchange_failed'
  | 'issuer_echo_denied'
  | 'unknown'

/**
 * densable QLu — snapshot currently stored MCP OAuth tokens for later
 * server-side revoke-after-success (eMu). Does not clear local storage.
 * densable 2.1.216 #19: re-auth must not revoke working credentials before
 * the new sign-in succeeds.
 */
export type McpOAuthTokenSnapshot = {
  accessToken?: string
  refreshToken?: string
  clientId?: string
  clientSecret?: string
  discoveryState?: {
    authorizationServerUrl?: string
  }
}

export type WWWAuthenticateParams = {
  scope?: string
  resourceMetadataUrl?: URL
}

export type OAuthTokensWithIssuer = OAuthTokens & { issuer?: string }
export type OAuthClientInformationWithIssuer = OAuthClientInformation & {
  issuer?: string
}
export type OAuthProviderContext = { issuer?: string }

/**
 * Generates a unique key for server credentials based on both name and config hash
 * This prevents credentials from being reused across different servers
 * with the same name or different configurations
 */
export function getServerKey(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): string {
  const configJson = jsonStringify({
    type: serverConfig.type,
    url: serverConfig.url,
    headers: serverConfig.headers || {},
  })

  const hash = createHash('sha256')
    .update(configJson)
    .digest('hex')
    .substring(0, 16)

  return `${serverName}|${hash}`
}

export function oauthErrorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const e = error as { code?: unknown; errorCode?: unknown }
  if (typeof e.code === 'string') return e.code
  if (typeof e.errorCode === 'string') return e.errorCode
  return undefined
}

/**
 * OAuth query parameters that should be redacted from logs.
 * These contain sensitive values that could enable CSRF or session fixation attacks.
 */
const SENSITIVE_OAUTH_PARAMS = [
  'state',
  'nonce',
  'code_challenge',
  'code_verifier',
  'code',
]

/**
 * Redacts sensitive OAuth query parameters from a URL for safe logging.
 * Prevents exposure of state, nonce, code_challenge, code_verifier, and authorization codes.
 */
export function redactSensitiveUrlParams(url: string): string {
  try {
    const parsedUrl = new URL(url)
    for (const param of SENSITIVE_OAUTH_PARAMS) {
      if (parsedUrl.searchParams.has(param)) {
        parsedUrl.searchParams.set(param, '[REDACTED]')
      }
    }
    return parsedUrl.toString()
  } catch {
    // Return as-is if not a valid URL
    return url
  }
}

function getRedirectOriginWithoutPort(uri: string): string {
  try {
    const parsed = new URL(uri)
    return `${parsed.protocol}//${parsed.hostname}`
  } catch {
    return uri
  }
}

function isLoopbackRedirectUri(uri: string): boolean {
  const origin = getRedirectOriginWithoutPort(uri)
  return origin === 'http://127.0.0.1' || origin === 'http://localhost'
}

export function isLoopbackCallbackRedirectUri(uri: string): boolean {
  if (!isLoopbackRedirectUri(uri)) return false
  try {
    return new URL(uri).pathname === '/callback'
  } catch {
    return false
  }
}

/**
 * densable `yye` — Bearer WWW-Authenticate fields (`error`, `scope`).
 */
export function parseWwwAuthenticateBearer(response: {
  headers: { get(name: string): string | null }
}): { error?: string; scope?: string } {
  const header = response.headers.get('WWW-Authenticate')
  if (!header) return {}
  // gold CZe: includes() on the full header — do not split on a single SP
  // (`Bearer  error=...` must still parse).
  if (!/\bbearer\b/i.test(header)) return {}
  const field = (name: string): string | undefined => {
    const match = header.match(new RegExp(`${name}=(?:"([^"]+)"|([^\\s,]+))`))
    return match?.[1] ?? match?.[2] ?? undefined
  }
  return { error: field('error'), scope: field('scope') }
}

/**
 * Safely extracts scope information from AuthorizationServerMetadata.
 * The metadata can be either OAuthMetadata or OpenIdProviderDiscoveryMetadata,
 * and different providers use different fields for scope information.
 *
 * Official 2.1.196: do NOT fall back to `scopes_supported`. That field is the
 * full catalog of scopes the AS knows about, not the default grant set.
 * Requesting the entire catalog breaks providers like GitLab self-hosted
 * (`invalid_scope`). Prefer explicit `scope` / `default_scope` only.
 */
export function getScopeFromMetadata(
  metadata: AuthorizationServerMetadata | undefined,
): string | undefined {
  if (!metadata) return undefined
  // Try 'scope' first (non-standard but used by some providers)
  if ('scope' in metadata && typeof metadata.scope === 'string') {
    return metadata.scope
  }
  // Try 'default_scope' (non-standard but used by some providers)
  if (
    'default_scope' in metadata &&
    typeof metadata.default_scope === 'string'
  ) {
    return metadata.default_scope
  }
  // Intentionally no scopes_supported fallback (2.1.196).
  return undefined
}

/**
 * Official 2.1.328 (`kyl` @chunk@334972328.js@76035): append `offline_access`
 * to the authorization scope when the AS advertises it in `scopes_supported`
 * and it is not already requested, ensuring refresh tokens are issued.
 */
export function maybeAppendOfflineAccess(
  scope: string | null,
  metadata: { scopes_supported?: readonly string[] } | undefined,
): string | null {
  if (scope !== null && scope.split(' ').includes('offline_access')) {
    return scope
  }
  if (!metadata?.scopes_supported?.includes('offline_access')) {
    return scope
  }
  return scope === null ? 'offline_access' : `${scope} offline_access`
}

const ENTRA_LOGIN_EXACT_HOSTS: readonly string[] = [
  'login.microsoftonline.com',
  'login.microsoftonline.us',
  'login.partner.microsoftonline.cn',
  'login.chinacloudapi.cn',
]

const ENTRA_LOGIN_HOST_SUFFIXES: readonly string[] = [
  '.b2clogin.com',
  '.ciamlogin.com',
]

/**
 * Official 2.1.328 (`Eyl` @chunk@334972328.js@76393): recognize Microsoft
 * Entra ID (Azure AD / B2C / External ID / sovereign cloud) login hosts.
 */
export function isEntraLoginUrl(url: string | URL): boolean {
  try {
    const hostname = (typeof url === 'string' ? new URL(url) : url).hostname
    return (
      ENTRA_LOGIN_EXACT_HOSTS.includes(hostname) ||
      ENTRA_LOGIN_HOST_SUFFIXES.some(suffix => hostname.endsWith(suffix))
    )
  } catch {
    return false
  }
}

export function hasStaticAuthHeader(
  config: McpSSEServerConfig | McpHTTPServerConfig,
): boolean {
  const headers = config.headers ?? {}
  return Object.keys(headers).some(key => key.toLowerCase() === 'authorization')
}

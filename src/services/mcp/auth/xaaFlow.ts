import type { OAuthTokens } from '@modelcontextprotocol/client'
import { errorMessage } from '../../../utils/errors.js'
import { logMCPDebug } from '../../../utils/log.js'
import { getSecureStorage } from '../../../utils/secureStorage/index.js'
import { jsonStringify } from '../../../utils/slowOperations.js'
import { logEvent } from '../../analytics/index.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../analytics/metadata.js'
import type { McpHTTPServerConfig, McpSSEServerConfig } from '../types.js'
import { performCrossAppAccess, XaaTokenExchangeError } from '../xaa.js'
import {
  acquireIdpIdToken,
  clearIdpIdToken,
  discoverOidc,
  getCachedIdpIdToken,
  getIdpClientSecret,
  getXaaIdpSettings,
} from '../xaaIdpLogin.js'
import { getMcpClientConfig } from './credentialStore.js'
import { AuthenticationCancelledError, getServerKey } from './errorsAndKeys.js'

const SENSITIVE_HEADER_NAME_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|api-key|x-access-token|x-session-token|x-csrf-token|x-xsrf-token)$|(?:auth|token|secret|key|cookie|password|credential|session)/i

export function redactHeadersForLogging(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).map(([k, v]) =>
      SENSITIVE_HEADER_NAME_RE.test(k) ? [k, '[REDACTED]'] : [k, v],
    ),
  )
}

type XaaFailureStage =
  | 'idp_login'
  | 'discovery'
  | 'token_exchange'
  | 'jwt_bearer'

function saveXaaTokensToStorage({
  serverName,
  serverConfig,
  clientId,
  clientSecret,
  tokens,
}: {
  serverName: string
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig
  clientId: string
  clientSecret: string
  tokens: {
    access_token: string
    refresh_token?: string
    expires_in?: number
    scope?: string
    authorizationServerUrl: string
  }
}): void {
  // Write directly (not via saveTokens) so clientId + clientSecret land in
  // storage even when this is the first write for serverKey. saveTokens
  // only spreads existing data; if no prior performMCPXaaAuth ran,
  // revokeServerTokens would later read tokenData.clientId as undefined
  // and send a client_id-less RFC 7009 request that strict ASes reject.
  const storage = getSecureStorage()
  const existingData = storage.read() || {}
  const serverKey = getServerKey(serverName, serverConfig)
  const prev = existingData.mcpOAuth?.[serverKey]
  storage.update({
    ...existingData,
    mcpOAuth: {
      ...existingData.mcpOAuth,
      [serverKey]: {
        ...prev,
        serverName,
        serverUrl: serverConfig.url,
        accessToken: tokens.access_token,
        // AS may omit refresh_token on jwt-bearer — preserve any existing one
        refreshToken: tokens.refresh_token ?? prev?.refreshToken,
        expiresAt: Date.now() + (tokens.expires_in || 3600) * 1000,
        scope: tokens.scope,
        clientId,
        clientSecret,
        // Persist the AS URL so _doRefresh and revokeServerTokens can locate
        // the token/revocation endpoints when MCP URL ≠ AS URL (the common
        // XAA topology).
        discoveryState: {
          authorizationServerUrl: tokens.authorizationServerUrl,
        },
      },
    },
  })
}

/**
 * XAA (Cross-App Access) auth.
 *
 * One IdP browser login is reused across all XAA-configured MCP servers:
 * 1. Acquire an id_token from the IdP (cached in keychain by issuer; if
 *    missing/expired, runs a standard OIDC authorization_code+PKCE flow
 *    — this is the one browser pop)
 * 2. Run the RFC 8693 + RFC 7523 exchange (no browser)
 * 3. Save tokens to the same keychain slot as normal OAuth
 *
 * IdP connection details come from settings.xaaIdp (configured once via
 * `claude mcp xaa setup`). Per-server config is just `oauth.xaa: true`
 * plus the AS clientId/clientSecret.
 *
 * No silent fallback: if `oauth.xaa` is set, XAA is the only path.
 * All errors are actionable — they tell the user what to run.
 */
export async function performMCPXaaAuth(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  onAuthorizationUrl: (url: string) => void,
  abortSignal?: AbortSignal,
  skipBrowserOpen?: boolean,
): Promise<void> {
  if (!serverConfig.oauth?.xaa) {
    throw new Error('XAA: oauth.xaa must be set') // guarded by caller
  }

  // IdP config comes from user-level settings, not per-server.
  const idp = getXaaIdpSettings()
  if (!idp) {
    throw new Error(
      "XAA: no IdP connection configured. Run 'claude mcp xaa setup --issuer <url> --client-id <id> --client-secret' to configure.",
    )
  }

  const clientId = serverConfig.oauth?.clientId
  if (!clientId) {
    throw new Error(
      `XAA: server '${serverName}' needs an AS client_id. Re-add with --client-id.`,
    )
  }

  const clientConfig = getMcpClientConfig(serverName, serverConfig)
  const clientSecret = clientConfig?.clientSecret
  if (!clientSecret) {
    // Diagnostic context for serverKey mismatch debugging. Only computed
    // on the error path so there's no perf cost on success.
    const wantedKey = getServerKey(serverName, serverConfig)
    const haveKeys = Object.keys(
      getSecureStorage().read()?.mcpOAuthClientConfig ?? {},
    )
    const headersForLogging = redactHeadersForLogging(serverConfig.headers)
    logMCPDebug(
      serverName,
      `XAA: secret lookup miss. wanted=${wantedKey} have=[${haveKeys.join(', ')}] configHeaders=${jsonStringify(headersForLogging)}`,
    )
    throw new Error(
      `XAA: AS client secret not found for '${serverName}'. Re-add with --client-secret.`,
    )
  }

  logMCPDebug(serverName, 'XAA: starting cross-app access flow')

  // IdP client secret lives in a separate keychain slot (keyed by IdP issuer),
  // NOT the AS secret — different trust domain. Optional: if absent, PKCE-only.
  const idpClientSecret = getIdpClientSecret(idp.issuer)

  // Acquire id_token (cached or via one OIDC browser pop at the IdP).
  // Peek the cache first so we can report idTokenCacheHit in analytics before
  // acquireIdpIdToken potentially writes a fresh one.
  const idTokenCacheHit = getCachedIdpIdToken(idp.issuer) !== undefined

  let failureStage: XaaFailureStage = 'idp_login'
  try {
    let idToken
    try {
      idToken = await acquireIdpIdToken({
        idpIssuer: idp.issuer,
        idpClientId: idp.clientId,
        idpClientSecret,
        callbackPort: idp.callbackPort,
        onAuthorizationUrl,
        skipBrowserOpen,
        abortSignal,
      })
    } catch (e) {
      if (abortSignal?.aborted) throw new AuthenticationCancelledError()
      throw e
    }

    // Discover the IdP's token endpoint for the RFC 8693 exchange.
    failureStage = 'discovery'
    const oidc = await discoverOidc(idp.issuer)

    // Run the exchange. performCrossAppAccess throws XaaTokenExchangeError
    // for the IdP leg and "jwt-bearer grant failed" for the AS leg.
    failureStage = 'token_exchange'
    let tokens
    try {
      tokens = await performCrossAppAccess(
        serverConfig.url,
        {
          clientId,
          clientSecret,
          idpClientId: idp.clientId,
          idpClientSecret,
          idpIdToken: idToken,
          idpTokenEndpoint: oidc.token_endpoint,
        },
        serverName,
        abortSignal,
      )
    } catch (e) {
      if (abortSignal?.aborted) throw new AuthenticationCancelledError()
      const msg = errorMessage(e)
      // If the IdP says the id_token is bad, drop it from the cache so the
      // next attempt does a fresh IdP login. XaaTokenExchangeError carries
      // shouldClearIdToken so we key off OAuth semantics (4xx / invalid body
      // → clear; 5xx IdP outage → preserve) rather than substring matching.
      if (e instanceof XaaTokenExchangeError) {
        if (e.shouldClearIdToken) {
          clearIdpIdToken(idp.issuer)
          logMCPDebug(
            serverName,
            'XAA: cleared cached id_token after token-exchange failure',
          )
        }
      } else if (
        msg.includes('PRM discovery failed') ||
        msg.includes('AS metadata discovery failed') ||
        msg.includes('no authorization server supports jwt-bearer')
      ) {
        // performCrossAppAccess runs PRM + AS discovery before the actual
        // exchange — don't attribute their failures to 'token_exchange'.
        failureStage = 'discovery'
      } else if (msg.includes('jwt-bearer')) {
        failureStage = 'jwt_bearer'
      }
      throw e
    }

    // Save tokens via the same storage path as normal OAuth. We write directly
    // (instead of ClaudeAuthProvider.saveTokens) to avoid instantiating the
    // whole provider just to write the same keys.
    saveXaaTokensToStorage({
      serverName,
      serverConfig,
      clientId,
      clientSecret,
      tokens,
    })

    logMCPDebug(serverName, 'XAA: tokens saved')
    logEvent('tengu_mcp_oauth_flow_success', {
      authMethod:
        'xaa' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      idTokenCacheHit,
    })
  } catch (e) {
    // User-initiated cancel (Esc during IdP browser pop) isn't a failure.
    if (e instanceof AuthenticationCancelledError) {
      throw e
    }
    logEvent('tengu_mcp_oauth_flow_failure', {
      authMethod:
        'xaa' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      xaaFailureStage:
        failureStage as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      idTokenCacheHit,
    })
    throw e
  }
}

/**
 * XAA silent refresh: cached id_token → Layer-2 exchange → new access_token.
 * No browser.
 *
 * Returns undefined if the id_token is gone from cache — caller treats this
 * as needs-interactive-reauth (transport will 401, CC surfaces it).
 *
 * On exchange failure, clears the id_token cache so the next interactive
 * auth does a fresh IdP login (the cached id_token is likely stale/revoked).
 *
 * TODO(xaa-ga): add cross-process lockfile before GA. `_refreshInProgress`
 * only dedupes within one process — two CC instances with expiring tokens
 * both fire the full 4-request XAA chain and race on storage.update().
 * Unlike inc-4829 the id_token is not single-use so both access_tokens
 * stay valid (wasted round-trips + keychain write race, not brickage),
 * but this is the shape CLAUDE.md flags under "Token/auth caching across
 * process boundaries". Mirror refreshAuthorization()'s lockfile pattern.
 */
export async function performMcpXaaSilentRefresh(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): Promise<OAuthTokens | undefined> {
  const idp = getXaaIdpSettings()
  if (!idp) return undefined // config was removed mid-session

  const idToken = getCachedIdpIdToken(idp.issuer)
  if (!idToken) {
    logMCPDebug(
      serverName,
      'XAA: id_token not cached, needs interactive re-auth',
    )
    return undefined
  }

  const clientId = serverConfig.oauth?.clientId
  const clientConfig = getMcpClientConfig(serverName, serverConfig)
  if (!clientId || !clientConfig?.clientSecret) {
    logMCPDebug(
      serverName,
      'XAA: missing clientId or clientSecret in config — skipping silent refresh',
    )
    return undefined // shouldn't happen if `mcp add` was correct
  }

  const idpClientSecret = getIdpClientSecret(idp.issuer)

  // Discover IdP token endpoint. Could cache (fetchCache.ts already
  // caches /.well-known/ requests), but OIDC metadata is cheap + idempotent.
  // xaaRefresh is the silent tokens() path — soft-fail to undefined so the
  // caller falls through to needs-authentication instead of throwing mid-connect.
  let oidc
  try {
    oidc = await discoverOidc(idp.issuer)
  } catch (e) {
    logMCPDebug(
      serverName,
      `XAA: OIDC discovery failed in silent refresh: ${errorMessage(e)}`,
    )
    return undefined
  }

  try {
    const tokens = await performCrossAppAccess(
      serverConfig.url,
      {
        clientId,
        clientSecret: clientConfig.clientSecret,
        idpClientId: idp.clientId,
        idpClientSecret,
        idpIdToken: idToken,
        idpTokenEndpoint: oidc.token_endpoint,
      },
      serverName,
    )
    saveXaaTokensToStorage({
      serverName,
      serverConfig,
      clientId,
      clientSecret: clientConfig.clientSecret,
      tokens,
    })
    return {
      access_token: tokens.access_token,
      token_type: 'Bearer',
      expires_in: tokens.expires_in,
      scope: tokens.scope,
      refresh_token: tokens.refresh_token,
    }
  } catch (e) {
    if (e instanceof XaaTokenExchangeError && e.shouldClearIdToken) {
      clearIdpIdToken(idp.issuer)
      logMCPDebug(serverName, 'XAA: cleared id_token after exchange failure')
    }
    throw e
  }
}

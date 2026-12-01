import type { FetchLike } from '@modelcontextprotocol/client'
import axios from 'axios'
import { errorMessage } from '../../../utils/errors.js'
import type { ssrfGuardedLookup } from '../../../utils/hooks/ssrfGuard.js'
import { logMCPDebug } from '../../../utils/log.js'
import { getSecureStorage } from '../../../utils/secureStorage/index.js'
import type { SecureStorageData } from '../../../utils/secureStorage/types.js'
import { logEvent } from '../../analytics/index.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../analytics/metadata.js'
import type { McpHTTPServerConfig, McpSSEServerConfig } from '../types.js'
import { clearServerTokensFromLocalStorage } from './credentialStore.js'
import {
  getServerKey,
  IssuerEchoCrossOriginError,
  type McpOAuthTokenSnapshot,
} from './errorsAndKeys.js'
import {
  createAuthFetch,
  fetchAuthServerMetadata,
  getAuthConfiguredHeadersForUrl,
  wrapAuthFetchWithHeaders,
} from './fetchAndDiscovery.js'

/**
 * Revokes a single token on the OAuth server.
 *
 * Per RFC 7009, public clients (like Claude Code) should authenticate by including
 * client_id in the request body, NOT via an Authorization header. The Bearer token
 * in an Authorization header is meant for resource owner authentication, not client
 * authentication.
 *
 * However, the MCP spec doesn't explicitly define token revocation behavior, so some
 * servers may not be RFC 7009 compliant. As defensive programming, we:
 * 1. First try the RFC 7009 compliant approach (client_id in body, no Authorization header)
 * 2. If we get a 401, retry with Bearer auth as a fallback for non-compliant servers
 *
 * This fallback should rarely be needed - most servers either accept the compliant
 * approach or ignore unexpected headers.
 */
async function revokeToken({
  serverName,
  endpoint,
  token,
  tokenTypeHint,
  clientId,
  clientSecret,
  accessToken,
  authMethod = 'client_secret_basic',
  configuredHeaders,
}: {
  serverName: string
  endpoint: string
  token: string
  tokenTypeHint: 'access_token' | 'refresh_token'
  clientId?: string
  clientSecret?: string
  accessToken?: string
  authMethod?: 'client_secret_basic' | 'client_secret_post'
  configuredHeaders?: Record<string, string>
}): Promise<void> {
  const params = new URLSearchParams()
  params.set('token', token)
  params.set('token_type_hint', tokenTypeHint)

  const headers: Record<string, string> = {
    ...configuredHeaders,
    'Content-Type': 'application/x-www-form-urlencoded',
  }

  // RFC 7009 §2.1 requires client auth per RFC 6749 §2.3. XAA always uses a
  // confidential client at the AS — strict ASes (Okta/Stytch) reject public-
  // client revocation of confidential-client tokens.
  if (clientId && clientSecret) {
    if (authMethod === 'client_secret_post') {
      params.set('client_id', clientId)
      params.set('client_secret', clientSecret)
    } else {
      const basic = Buffer.from(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
      ).toString('base64')
      headers.Authorization = `Basic ${basic}`
    }
  } else if (clientId) {
    params.set('client_id', clientId)
  } else {
    logMCPDebug(
      serverName,
      `No client_id available for ${tokenTypeHint} revocation - server may reject`,
    )
  }

  try {
    await axios.post(endpoint, params, { headers })
    logMCPDebug(serverName, `Successfully revoked ${tokenTypeHint}`)
  } catch (error: unknown) {
    // Fallback for non-RFC-7009-compliant servers that require Bearer auth
    if (
      axios.isAxiosError(error) &&
      error.response?.status === 401 &&
      accessToken
    ) {
      logMCPDebug(
        serverName,
        `Got 401, retrying ${tokenTypeHint} revocation with Bearer auth`,
      )
      // RFC 6749 §2.3.1: must not send more than one auth method. The retry
      // switches to Bearer — clear any client creds from the body.
      params.delete('client_id')
      params.delete('client_secret')
      await axios.post(endpoint, params, {
        headers: { ...headers, Authorization: `Bearer ${accessToken}` },
      })
      logMCPDebug(
        serverName,
        `Successfully revoked ${tokenTypeHint} with Bearer auth`,
      )
    } else {
      throw error
    }
  }
}

export async function snapshotMcpOAuthTokens(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): Promise<McpOAuthTokenSnapshot | undefined> {
  const entry =
    getSecureStorage().read()?.mcpOAuth?.[
      getServerKey(serverName, serverConfig)
    ]
  if (!entry?.accessToken && !entry?.refreshToken) return undefined
  return {
    accessToken: entry.accessToken || undefined,
    refreshToken: entry.refreshToken,
    clientId: entry.clientId,
    clientSecret: entry.clientSecret,
    ...(entry.discoveryState
      ? {
          discoveryState: {
            authorizationServerUrl: entry.discoveryState.authorizationServerUrl,
          },
        }
      : {}),
  }
}

export const snapshotServerTokens = snapshotMcpOAuthTokens

/**
 * densable ZLu — server-side RFC 7009 revoke of the given token set only.
 * Does **not** clear local secure storage (unlike revokeServerTokens / wat).
 * Returns failure kind string or undefined on success / no-op path.
 */
export async function revokeTokensAtServer(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  tokens: McpOAuthTokenSnapshot,
  options?: {
    fetchFn?: FetchLike
    lookup?: typeof ssrfGuardedLookup
  },
): Promise<string | undefined> {
  let failure: string | undefined
  try {
    const asUrl =
      tokens.discoveryState?.authorizationServerUrl ?? serverConfig.url
    const authFetch = wrapAuthFetchWithHeaders(
      serverName,
      serverConfig,
      createAuthFetch(options),
    )
    const metadata = await fetchAuthServerMetadata(
      serverName,
      asUrl,
      serverConfig.oauth?.authServerMetadataUrl,
      authFetch,
      undefined,
      serverConfig,
    )
    if (!metadata) {
      logMCPDebug(serverName, 'No OAuth metadata found')
      failure = 'no_metadata'
    } else {
      const revocationEndpoint =
        'revocation_endpoint' in metadata ? metadata.revocation_endpoint : null
      if (!revocationEndpoint) {
        logMCPDebug(serverName, 'Server does not support token revocation')
        failure = 'no_revocation_endpoint'
      } else {
        const revocationEndpointStr = String(revocationEndpoint)
        const configuredHeaders = await getAuthConfiguredHeadersForUrl(
          serverName,
          serverConfig,
          revocationEndpointStr,
        )
        const authMethods =
          ('revocation_endpoint_auth_methods_supported' in metadata
            ? metadata.revocation_endpoint_auth_methods_supported
            : undefined) ??
          ('token_endpoint_auth_methods_supported' in metadata
            ? metadata.token_endpoint_auth_methods_supported
            : undefined)
        const authMethod: 'client_secret_basic' | 'client_secret_post' =
          authMethods &&
          !authMethods.includes('client_secret_basic') &&
          authMethods.includes('client_secret_post')
            ? 'client_secret_post'
            : 'client_secret_basic'
        logMCPDebug(
          serverName,
          `Revoking tokens via ${revocationEndpointStr} (${authMethod})`,
        )
        if (tokens.refreshToken) {
          try {
            await revokeToken({
              serverName,
              endpoint: revocationEndpointStr,
              token: tokens.refreshToken,
              tokenTypeHint: 'refresh_token',
              clientId: tokens.clientId,
              clientSecret: tokens.clientSecret,
              accessToken: tokens.accessToken,
              authMethod,
              configuredHeaders,
            })
          } catch (error: unknown) {
            logMCPDebug(
              serverName,
              `Failed to revoke refresh token: ${errorMessage(error)}`,
            )
            failure = 'server_revoke_failed'
          }
        }
        if (tokens.accessToken) {
          try {
            await revokeToken({
              serverName,
              endpoint: revocationEndpointStr,
              token: tokens.accessToken,
              tokenTypeHint: 'access_token',
              clientId: tokens.clientId,
              clientSecret: tokens.clientSecret,
              accessToken: tokens.accessToken,
              authMethod,
              configuredHeaders,
            })
          } catch (error: unknown) {
            logMCPDebug(
              serverName,
              `Failed to revoke access token: ${errorMessage(error)}`,
            )
            failure = 'server_revoke_failed'
          }
        }
      }
    }
  } catch (error: unknown) {
    logMCPDebug(serverName, `Failed to revoke tokens: ${errorMessage(error)}`)
    failure =
      error instanceof IssuerEchoCrossOriginError
        ? 'issuer_echo_denied'
        : 'server_revoke_failed'
  }
  return failure
}

/**
 * densable eMu — after successful re-auth reconnect, revoke only the
 * **replaced** (pre-OAuth) tokens if they differ from the newly stored set.
 * Never clears the new local credentials.
 */
export async function revokeReplacedMcpTokens(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  previous: McpOAuthTokenSnapshot,
  options?: {
    fetchFn?: FetchLike
    lookup?: typeof ssrfGuardedLookup
  },
): Promise<void> {
  let failure: string | undefined
  try {
    const current =
      getSecureStorage().read()?.mcpOAuth?.[
        getServerKey(serverName, serverConfig)
      ]
    const toRevoke: McpOAuthTokenSnapshot = {
      ...previous,
      accessToken:
        previous.accessToken && previous.accessToken !== current?.accessToken
          ? previous.accessToken
          : undefined,
      refreshToken:
        previous.refreshToken && previous.refreshToken !== current?.refreshToken
          ? previous.refreshToken
          : undefined,
    }
    if (!toRevoke.accessToken && !toRevoke.refreshToken) {
      logMCPDebug(serverName, 'No replaced tokens to revoke')
      logEvent('mcp_oauth_revoke', {})
      return
    }
    failure = await revokeTokensAtServer(
      serverName,
      serverConfig,
      toRevoke,
      options,
    )
  } catch (error: unknown) {
    logMCPDebug(
      serverName,
      `Failed to revoke replaced tokens: ${errorMessage(error)}`,
    )
    failure = 'server_revoke_failed'
  }
  if (failure) {
    logEvent('mcp_oauth_revoke', {
      failure:
        failure as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  } else {
    logEvent('mcp_oauth_revoke', {})
  }
}

export const revokeReplacedServerTokens = revokeReplacedMcpTokens

type RevokeTokensResult = {
  cleared: boolean
  reason?: 'keychain_unreadable' | 'credential_store_failed'
}

/**
 * densable wat — clear-auth path: revoke current tokens on server + clear local.
 * Per RFC 7009, we revoke the refresh token first (the long-lived credential),
 * then the access token. Revoking the refresh token prevents generation of new
 * access tokens and many servers implicitly invalidate associated access tokens.
 *
 * Do **not** use this before interactive re-auth (2.1.216 #19) — use
 * snapshotMcpOAuthTokens + revokeReplacedMcpTokens after connected instead.
 */
export async function revokeServerTokens(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  { preserveStepUpState = false }: { preserveStepUpState?: boolean } = {},
): Promise<RevokeTokensResult> {
  const storage = getSecureStorage()
  const existingData = storage.read()
  if (existingData === null && storage.name === 'keychain') {
    const strict = await storage.readAsyncStrict?.()
    if (strict?.status === 'inaccessible') {
      return { cleared: false, reason: 'keychain_unreadable' }
    }
  }
  if (!existingData?.mcpOAuth) return { cleared: true }

  const serverKey = getServerKey(serverName, serverConfig)
  const tokenData = existingData.mcpOAuth[serverKey]

  // Attempt server-side revocation if there are tokens to revoke (best-effort)
  if (tokenData?.accessToken || tokenData?.refreshToken) {
    await revokeTokensAtServer(serverName, serverConfig, {
      accessToken: tokenData.accessToken || undefined,
      refreshToken: tokenData.refreshToken,
      clientId: tokenData.clientId,
      clientSecret: tokenData.clientSecret,
      ...(tokenData.discoveryState
        ? {
            discoveryState: {
              authorizationServerUrl:
                tokenData.discoveryState.authorizationServerUrl,
            },
          }
        : {}),
    })
  } else {
    logMCPDebug(serverName, 'No tokens to revoke')
  }

  // Always clear local tokens, regardless of server-side revocation result.
  const cleared = clearServerTokensFromLocalStorage(serverName, serverConfig)
  if (!cleared) {
    return { cleared: false, reason: 'credential_store_failed' }
  }

  // When re-authenticating, preserve step-up auth state (scope + discovery)
  // so the next performMCPOAuthFlow can use cached scope instead of
  // re-probing. For "Clear Auth" (default), wipe everything.
  if (
    preserveStepUpState &&
    tokenData &&
    (tokenData.stepUpScope || tokenData.discoveryState)
  ) {
    const freshData = storage.read() || {}
    const updatedData: SecureStorageData = {
      ...freshData,
      mcpOAuth: {
        ...freshData.mcpOAuth,
        [serverKey]: {
          ...freshData.mcpOAuth?.[serverKey],
          serverName,
          serverUrl: serverConfig.url,
          accessToken: freshData.mcpOAuth?.[serverKey]?.accessToken ?? '',
          expiresAt: freshData.mcpOAuth?.[serverKey]?.expiresAt ?? 0,
          ...(tokenData.stepUpScope
            ? { stepUpScope: tokenData.stepUpScope }
            : {}),
          ...(tokenData.discoveryState
            ? {
                // Strip legacy bulky metadata fields here too so users with
                // existing overflowed blobs recover on next re-auth (#30337).
                discoveryState: {
                  authorizationServerUrl:
                    tokenData.discoveryState.authorizationServerUrl,
                  resourceMetadataUrl:
                    tokenData.discoveryState.resourceMetadataUrl,
                },
              }
            : {}),
        },
      },
    }
    storage.update(updatedData)
    logMCPDebug(serverName, 'Preserved step-up auth state across revocation')
  }
  return { cleared: true }
}

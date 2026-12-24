import type { FetchLike } from '@modelcontextprotocol/client'
import { errorMessage } from '../../../utils/errors.js'
import {
  isBlockedHostnameOrIp,
  type ssrfGuardedLookup,
} from '../../../utils/hooks/ssrfGuard.js'
import { logMCPDebug } from '../../../utils/log.js'
import { getSecureStorage } from '../../../utils/secureStorage/index.js'
import {
  SECURE_STORAGE_READ_FAILED,
  type SecureStorageData,
} from '../../../utils/secureStorage/types.js'
import { logEvent } from '../../analytics/index.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../analytics/metadata.js'
import type { McpHTTPServerConfig, McpSSEServerConfig } from '../types.js'
import { isLoopbackHttpUrl } from './ssrfOidcFetch.js'
import { clearServerTokensFromLocalStorage } from './credentialStore.js'
import {
  getServerKey,
  IssuerEchoCrossOriginError,
  type McpOAuthTokenSnapshot,
} from './errorsAndKeys.js'
import {
  assertSafeOAuthEndpointUrl,
  createAuthFetch,
  fetchAuthServerMetadata,
  wrapAuthFetchWithHeaders,
} from './fetchAndDiscovery.js'

export type McpRevocationFetchOptions = {
  fetchFn?: FetchLike
  lookup?: typeof ssrfGuardedLookup
  allowLoopback?: boolean
}

const REVOCATION_REQUEST_TIMEOUT_MS = 30_000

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
  authFetch,
}: {
  serverName: string
  endpoint: string
  token: string
  tokenTypeHint: 'access_token' | 'refresh_token'
  clientId?: string
  clientSecret?: string
  accessToken?: string
  authMethod?: 'client_secret_basic' | 'client_secret_post'
  authFetch: FetchLike
}): Promise<void> {
  const params = new URLSearchParams()
  params.set('token', token)
  params.set('token_type_hint', tokenTypeHint)

  const headers: Record<string, string> = {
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

  const response = await authFetch(endpoint, {
    method: 'POST',
    headers,
    body: params.toString(),
    signal: AbortSignal.timeout(REVOCATION_REQUEST_TIMEOUT_MS),
  })
  void response.body?.cancel().catch(() => {})
  if (response.ok) {
    logMCPDebug(serverName, `Successfully revoked ${tokenTypeHint}`)
    return
  }

  // Fallback for non-RFC-7009-compliant servers that require Bearer auth
  if (response.status === 401 && accessToken) {
    logMCPDebug(
      serverName,
      `Got 401, retrying ${tokenTypeHint} revocation with Bearer auth`,
    )
    // RFC 6749 §2.3.1: must not send more than one auth method. The retry
    // switches to Bearer — clear any client creds from the body.
    params.delete('client_id')
    params.delete('client_secret')
    const retryResponse = await authFetch(endpoint, {
      method: 'POST',
      headers: { ...headers, Authorization: `Bearer ${accessToken}` },
      body: params.toString(),
      signal: AbortSignal.timeout(REVOCATION_REQUEST_TIMEOUT_MS),
    })
    void retryResponse.body?.cancel().catch(() => {})
    if (!retryResponse.ok) {
      throw new Error(
        `Token revocation retry failed with HTTP ${retryResponse.status}`,
      )
    }
    logMCPDebug(
      serverName,
      `Successfully revoked ${tokenTypeHint} with Bearer auth`,
    )
    return
  }

  throw new Error(`Token revocation failed with HTTP ${response.status}`)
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
  options?: McpRevocationFetchOptions,
): Promise<string | undefined> {
  let failure: string | undefined
  try {
    const allowLoopback =
      options?.allowLoopback ?? isLoopbackHttpUrl(serverConfig.url)
    const asUrl =
      tokens.discoveryState?.authorizationServerUrl ?? serverConfig.url
    assertSafeOAuthEndpointUrl(asUrl, 'authorization_server', {
      allowLoopback,
    })
    const authFetch = wrapAuthFetchWithHeaders(
      serverName,
      serverConfig,
      createAuthFetch({ ...options, allowLoopback }),
      { allowLoopback },
    )
    const metadata = await fetchAuthServerMetadata(
      serverName,
      asUrl,
      serverConfig.oauth?.authServerMetadataUrl,
      authFetch,
      undefined,
      serverConfig,
      { allowLoopback },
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
        const revocationUrl = new URL(revocationEndpointStr)
        const allowLoopbackHttp =
          allowLoopback && isLoopbackHttpUrl(revocationUrl)
        if (revocationUrl.protocol !== 'https:' && !allowLoopbackHttp) {
          throw new Error(
            `Refusing token revocation to non-HTTPS endpoint: ${revocationUrl.origin}`,
          )
        }
        if (isBlockedHostnameOrIp(revocationUrl.hostname, { allowLoopback })) {
          throw new Error(
            `Refusing token revocation to blocked SSRF endpoint: ${revocationUrl.origin}`,
          )
        }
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
              authFetch,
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
              authFetch,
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
  options?: McpRevocationFetchOptions,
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
  {
    preserveStepUpState = false,
    fetchFn,
    lookup,
    allowLoopback,
  }: { preserveStepUpState?: boolean } & McpRevocationFetchOptions = {},
): Promise<RevokeTokensResult> {
  const storage = getSecureStorage()
  const existingData = storage.read()
  if (existingData === null && storage.name === 'keychain') {
    const strict = await storage.readAsyncStrict?.(undefined, {
      inaccessibleAs: 'failure',
    })
    if (
      strict === SECURE_STORAGE_READ_FAILED ||
      (strict !== null &&
        typeof strict === 'object' &&
        'status' in strict &&
        (strict as { status?: unknown }).status === 'inaccessible')
    ) {
      return { cleared: false, reason: 'keychain_unreadable' }
    }
  }
  if (!existingData?.mcpOAuth) return { cleared: true }

  const serverKey = getServerKey(serverName, serverConfig)
  const tokenData = existingData.mcpOAuth[serverKey]

  // Attempt server-side revocation if there are tokens to revoke (best-effort)
  if (tokenData?.accessToken || tokenData?.refreshToken) {
    await revokeTokensAtServer(
      serverName,
      serverConfig,
      {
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
      },
      fetchFn || lookup || allowLoopback !== undefined
        ? { fetchFn, lookup, allowLoopback }
        : undefined,
    )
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

/**
 * Official 2.1.347 (#525 & #582): Default window for treating a refresh-less
 * MCP OAuth token as recently used vs. `long_expired` during logout revocation.
 */
export const MCP_LOGOUT_RECENT_EXPIRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

export type McpLogoutRevokeFailureReason =
  | 'no_stored_auth_server'
  | 'auth_server_not_https'
  | 'server_revoke_failed'
  | 'no_metadata'
  | 'no_revocation_endpoint'
  | 'issuer_echo_denied'

export type McpLogoutRevokeEntryOutcome = {
  serverName: string
  status: 'revoked' | 'skipped_long_expired' | 'unrevoked'
  reason?: McpLogoutRevokeFailureReason | 'long_expired' | 'no_tokens'
}

export type McpLogoutRevokeSummary = {
  attempted: number
  revokedServers: string[]
  unrevokedServers: string[]
  outcomes: McpLogoutRevokeEntryOutcome[]
}

/**
 * Official 2.1.347 (#525 & #582): Ask MCP servers to revoke recently used
 * stored OAuth logins during `/logout` and `claude auth logout`, returning
 * the names of servers whose logins could not be revoked so the user gets
 * a warning naming them.
 */
export async function revokeRecentMcpOAuthLoginsForLogout(
  mcpOAuth: SecureStorageData['mcpOAuth'],
  options?: {
    nowMs?: number
    recentWindowMs?: number
    revokeAtServer?: typeof revokeTokensAtServer
    fetchOptions?: McpRevocationFetchOptions
  },
): Promise<McpLogoutRevokeSummary> {
  const summary: McpLogoutRevokeSummary = {
    attempted: 0,
    revokedServers: [],
    unrevokedServers: [],
    outcomes: [],
  }
  if (!mcpOAuth || typeof mcpOAuth !== 'object') {
    return summary
  }

  const nowMs = options?.nowMs ?? Date.now()
  const recentWindowMs =
    options?.recentWindowMs ?? MCP_LOGOUT_RECENT_EXPIRY_WINDOW_MS
  const doRevoke = options?.revokeAtServer ?? revokeTokensAtServer

  const entries = Object.entries(mcpOAuth)
  await Promise.all(
    entries.map(async ([serverKey, rawEntry]) => {
      if (!rawEntry || typeof rawEntry !== 'object') return
      const entry = rawEntry as NonNullable<
        NonNullable<SecureStorageData['mcpOAuth']>[string]
      >
      const hasRefresh =
        typeof entry.refreshToken === 'string' && entry.refreshToken.length > 0
      const hasAccess =
        typeof entry.accessToken === 'string' && entry.accessToken.length > 0
      if (!hasRefresh && !hasAccess) {
        return
      }
      const serverName =
        (typeof entry.serverName === 'string' && entry.serverName.trim()) ||
        serverKey.split('|')[0] ||
        serverKey

      // Refresh-less access tokens that expired well in the past don't need a
      // logout revocation roundtrip or user warning (`long_expired`).
      if (
        !hasRefresh &&
        typeof entry.expiresAt === 'number' &&
        entry.expiresAt > 0 &&
        nowMs - entry.expiresAt > recentWindowMs
      ) {
        summary.outcomes.push({
          serverName,
          status: 'skipped_long_expired',
          reason: 'long_expired',
        })
        return
      }

      const authServerUrl = entry.discoveryState?.authorizationServerUrl
      if (!authServerUrl) {
        summary.unrevokedServers.push(serverName)
        summary.outcomes.push({
          serverName,
          status: 'unrevoked',
          reason: 'no_stored_auth_server',
        })
        return
      }
      let parsedAs: URL | null = null
      try {
        parsedAs = new URL(authServerUrl)
      } catch {
        parsedAs = null
      }
      if (
        !parsedAs ||
        (parsedAs.protocol !== 'https:' && !isLoopbackHttpUrl(parsedAs))
      ) {
        summary.unrevokedServers.push(serverName)
        summary.outcomes.push({
          serverName,
          status: 'unrevoked',
          reason: 'auth_server_not_https',
        })
        return
      }

      summary.attempted++
      const serverConfig: McpHTTPServerConfig = {
        type: 'http',
        url: entry.serverUrl || authServerUrl,
      }
      const snapshot: McpOAuthTokenSnapshot = {
        accessToken: hasAccess ? entry.accessToken : undefined,
        refreshToken: hasRefresh ? entry.refreshToken : undefined,
        clientId: entry.clientId,
        clientSecret: entry.clientSecret,
        discoveryState: { authorizationServerUrl: authServerUrl },
      }
      try {
        const failure = await doRevoke(
          serverName,
          serverConfig,
          snapshot,
          options?.fetchOptions,
        )
        if (failure) {
          summary.unrevokedServers.push(serverName)
          summary.outcomes.push({
            serverName,
            status: 'unrevoked',
            reason: failure as McpLogoutRevokeFailureReason,
          })
        } else {
          summary.revokedServers.push(serverName)
          summary.outcomes.push({
            serverName,
            status: 'revoked',
          })
        }
      } catch {
        summary.unrevokedServers.push(serverName)
        summary.outcomes.push({
          serverName,
          status: 'unrevoked',
          reason: 'server_revoke_failed',
        })
      }
    }),
  )

  summary.revokedServers.sort((a, b) => a.localeCompare(b))
  summary.unrevokedServers.sort((a, b) => a.localeCompare(b))
  return summary
}

/**
 * Official 2.1.347 (#582): User-facing warning naming MCP server logins that
 * could not be revoked during logout.
 */
export function formatUnrevokedMcpLoginsWarning(
  unrevokedServers: readonly string[],
  opts?: { unreadableCredentials?: boolean },
): string | undefined {
  if (opts?.unreadableCredentials) {
    return "Couldn't read some saved credentials. Any MCP sign-ins among them may still work until you revoke them at each service."
  }
  const unique = Array.from(new Set(unrevokedServers.filter(Boolean)))
  if (unique.length === 0) {
    return undefined
  }
  if (unique.length === 1) {
    return `Couldn't revoke the MCP sign-in for ${unique[0]}. Its token may still work until you revoke it at that service.`
  }
  return `Couldn't revoke ${unique.length} MCP sign-ins: ${unique.join(', ')}. Their tokens may still work until you revoke them at each service.`
}

import {
  OAuthError,
  OAuthErrorCode,
  auth as sdkAuth,
} from '@modelcontextprotocol/client'
import { randomUUID } from 'crypto'
import { createServer, type Server } from 'http'
import { parse } from 'url'
import xss from 'xss'
import { errorMessage } from '../../../utils/errors.js'
import { logMCPDebug } from '../../../utils/log.js'
import { getPlatform } from '../../../utils/platform.js'
import { getSecureStorage } from '../../../utils/secureStorage/index.js'
import { logEvent } from '../../analytics/index.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../analytics/metadata.js'
import {
  buildRedirectUri,
  claimOAuthRedirectPort,
  findAvailablePort,
  getPortFromLoopbackRedirectUri,
  releaseOAuthRedirectPort,
  setOAuthRedirectPortRelease,
  waitForOAuthRedirectPortRelease,
} from '../oauthPort.js'
import type { McpHTTPServerConfig, McpSSEServerConfig } from '../types.js'
import { getLoggingSafeMcpBaseUrl } from '../utils.js'
import { isLoopbackHttpUrl, isXaaEnabled } from '../xaaIdpLogin.js'
import {
  clearMcpOAuthStubIfTokenless,
  clearServerTokensFromLocalStorage,
  clearStaleClientCredentialsFromStorage,
} from './credentialStore.js'
import {
  AuthenticationCancelledError,
  getScopeFromMetadata,
  getServerKey,
  IssuerEchoCrossOriginError,
  type MCPOAuthFlowErrorReason,
  oauthErrorCodeOf,
  type WWWAuthenticateParams,
} from './errorsAndKeys.js'
import {
  createAuthFetch,
  fetchAuthServerMetadata,
  wrapAuthFetchWithHeaders,
} from './fetchAndDiscovery.js'
import { getHostMcpAuthState } from './hostState.js'
import { ClaudeAuthProvider } from './provider.js'
import {
  revokeReplacedServerTokens,
  snapshotServerTokens,
} from './revocation.js'
import { performMCPXaaAuth } from './xaaFlow.js'

export async function performMCPOAuthFlow(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  onAuthorizationUrl: (url: string) => void,
  abortSignal?: AbortSignal,
  options?: {
    skipBrowserOpen?: boolean
    /**
     * densable `o?.redirectUri` — external/custom redirect (no localhost
     * callback listener). Caller receives the auth code out-of-band.
     */
    redirectUri?: string
    onWaitingForCallback?: (submit: (callbackUrl: string) => void) => void
  },
): Promise<void> {
  // XAA (SEP-990): if configured, bypass the per-server consent dance.
  // If the IdP id_token isn't cached, this pops the browser once at the IdP
  // (shared across all XAA servers for that issuer). Subsequent servers hit
  // the cache and are silent. Tokens land in the same keychain slot, so the
  // rest of CC's transport wiring (ClaudeAuthProvider.tokens() in client.ts)
  // works unchanged.
  //
  // No silent fallback: if `oauth.xaa` is set, XAA is the only path. We
  // never fall through to the consent flow — that would be surprising (the
  // user explicitly asked for XAA) and security-relevant (consent flow may
  // have a different trust/scope posture than the org's IdP policy).
  //
  // Servers with `oauth.xaa` but CLAUDE_CODE_ENABLE_XAA unset hard-fail with
  // actionable copy rather than silently degrade to consent.
  if (serverConfig.oauth?.xaa) {
    if (!isXaaEnabled()) {
      throw new Error(
        `XAA is not enabled (set CLAUDE_CODE_ENABLE_XAA=1). Remove 'oauth.xaa' from server '${serverName}' to use the standard consent flow.`,
      )
    }
    logEvent('tengu_mcp_oauth_flow_start', {
      isOAuthFlow: true,
      authMethod:
        'xaa' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      transportType:
        serverConfig.type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(getLoggingSafeMcpBaseUrl(serverConfig)
        ? {
            mcpServerBaseUrl: getLoggingSafeMcpBaseUrl(
              serverConfig,
            ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          }
        : {}),
    })
    // performMCPXaaAuth logs its own success/failure events (with
    // idTokenCacheHit + xaaFailureStage).
    await performMCPXaaAuth(
      serverName,
      serverConfig,
      onAuthorizationUrl,
      abortSignal,
      options?.skipBrowserOpen,
    )
    return
  }

  // densable FLv: read cached OAuth entry BEFORE clear — port/client reuse for
  // pre-registered clients (Slack) depends on prior redirectUri + clientId.
  // Also snapshot prior tokens before re-auth so replaced tokens can be
  // revoked at the AS once the new sign-in succeeds (official wPl / kPl).
  const storage = getSecureStorage()
  const serverKey = getServerKey(serverName, serverConfig)
  const cachedEntry = storage.read()?.mcpOAuth?.[serverKey]
  const previousTokenSnapshot = await snapshotServerTokens(
    serverName,
    serverConfig,
  )
  const cachedStepUpScope = cachedEntry?.stepUpScope
  const cachedResourceMetadataUrl =
    cachedEntry?.discoveryState?.resourceMetadataUrl
  // densable u: prior loopback redirect port when client was registered
  const preferredPort =
    cachedEntry?.clientId && cachedEntry?.redirectUri
      ? getPortFromLoopbackRedirectUri(cachedEntry.redirectUri)
      : undefined

  // Use cached step-up scope and resource metadata URL if available.
  // The transport-attached auth provider caches these when it receives a
  // step-up 401, so we don't need to probe the server again.
  let resourceMetadataUrl: URL | undefined
  if (cachedResourceMetadataUrl) {
    try {
      resourceMetadataUrl = new URL(cachedResourceMetadataUrl)
    } catch {
      logMCPDebug(
        serverName,
        `Invalid cached resourceMetadataUrl: ${cachedResourceMetadataUrl}`,
      )
    }
  }
  const wwwAuthParams: WWWAuthenticateParams = {
    scope: cachedStepUpScope,
    resourceMetadataUrl,
  }

  const flowAttemptId = randomUUID()

  logEvent('tengu_mcp_oauth_flow_start', {
    flowAttemptId:
      flowAttemptId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    isOAuthFlow: true,
    transportType:
      serverConfig.type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(getLoggingSafeMcpBaseUrl(serverConfig)
      ? {
          mcpServerBaseUrl: getLoggingSafeMcpBaseUrl(
            serverConfig,
          ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }
      : {}),
  })

  // Track whether we reached the token-exchange phase so the catch block can
  // attribute the failure reason correctly.
  let authorizationCodeObtained = false

  try {
    // #254 (2.1.341): Pick an OS-assigned ephemeral port by default; only use a
    // fixed port when `--callback-port` (`oauth.callbackPort`) or
    // `MCP_OAUTH_CALLBACK_PORT` is explicitly configured.
    const configuredCallbackPort = serverConfig.oauth?.callbackPort
    const hasCustomRedirectUri = Boolean(options?.redirectUri)
    const port = hasCustomRedirectUri
      ? 0
      : (configuredCallbackPort ?? (await findAvailablePort(preferredPort)))
    const redirectUri = options?.redirectUri ?? buildRedirectUri(port)
    logMCPDebug(
      serverName,
      hasCustomRedirectUri
        ? `Using custom redirectUri: ${redirectUri} (no localhost listener)`
        : `Using redirect port: ${port}${
            configuredCallbackPort
              ? ' (from --callback-port)'
              : preferredPort && port === preferredPort
                ? ' (reusing registered port)'
                : ' (ephemeral)'
          }`,
    )

    // densable v / PMa: keep DCR client when redirect stable so pre-registered
    // (or prior dynamic) client_id still matches the redirect_uri we send.
    const preserveClientRegistration =
      !cachedEntry?.clientId ||
      port === preferredPort ||
      cachedEntry?.redirectUri === redirectUri
    try {
      clearServerTokensFromLocalStorage(serverName, serverConfig, {
        preserveClientRegistration,
      })
    } catch (clearErr) {
      logMCPDebug(
        serverName,
        `clear stored credentials failed: ${errorMessage(clearErr)}`,
      )
    }

    const allowLoopback = isLoopbackHttpUrl(serverConfig.url)
    const provider = new ClaudeAuthProvider(
      serverName,
      serverConfig,
      redirectUri,
      true,
      onAuthorizationUrl,
      options?.skipBrowserOpen,
    )
    const hasConfiguredScopeOrMetadata = Boolean(
      serverConfig.oauth?.scopes || serverConfig.oauth?.authServerMetadataUrl,
    )
    if (wwwAuthParams.scope && !hasConfiguredScopeOrMetadata) {
      provider.markStepUpPending(wwwAuthParams.scope)
    }

    // Fetch and store OAuth metadata for scope information
    const authFetch = wrapAuthFetchWithHeaders(
      serverName,
      serverConfig,
      createAuthFetch({ allowLoopback }),
      { allowLoopback },
    )
    try {
      const metadata = await fetchAuthServerMetadata(
        serverName,
        serverConfig.url,
        serverConfig.oauth?.authServerMetadataUrl,
        authFetch,
        wwwAuthParams.resourceMetadataUrl,
        serverConfig,
        { allowLoopback },
      )
      if (metadata) {
        // Store metadata in provider for scope information
        provider.setMetadata(metadata)
        logMCPDebug(
          serverName,
          `Fetched OAuth metadata with scope: ${getScopeFromMetadata(metadata) || 'NONE'}`,
        )
      }
    } catch (error) {
      if (error instanceof IssuerEchoCrossOriginError) {
        throw error
      }
      logMCPDebug(
        serverName,
        `Failed to fetch OAuth metadata: ${errorMessage(error)}`,
      )
    }

    // Get the OAuth state from the provider for validation
    const oauthState = await provider.state()

    // Store the server, timeout, and abort listener references for cleanup
    let server: Server | null = null
    let timeoutId: NodeJS.Timeout | null = null
    let abortHandler: (() => void) | null = null
    let portAbort: AbortController | null = null

    const cleanup = () => {
      if (server) {
        const closing = server
        server.removeAllListeners()
        // Defensive: removeAllListeners() strips the error handler, so swallow any late error during close
        closing.on('error', () => {})
        if (typeof closing.closeAllConnections === 'function') {
          closing.closeAllConnections()
        }
        const closed = new Promise<void>(resolve => {
          closing.close(() => resolve())
        })
        setOAuthRedirectPortRelease(port, closed)
        server = null
      }
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = null
      }
      if (abortSignal && abortHandler) {
        abortSignal.removeEventListener('abort', abortHandler)
        abortHandler = null
      }
      if (port > 0 && portAbort) {
        releaseOAuthRedirectPort(port, portAbort)
        portAbort = null
      }
      logMCPDebug(serverName, `MCP OAuth server cleaned up`)
    }

    // densable: custom redirectUri (g) skips localhost listener — auth code
    // arrives via onWaitingForCallback / external channel only.
    const authorizationCode = await new Promise<string>((resolve, reject) => {
      let resolved = false
      let clearSubmitter: (() => void) | undefined
      const resolveOnce = (code: string) => {
        if (resolved) return
        resolved = true
        clearSubmitter?.()
        resolve(code)
      }
      const rejectOnce = (error: Error) => {
        if (resolved) return
        resolved = true
        clearSubmitter?.()
        reject(error)
      }

      if (abortSignal) {
        abortHandler = () => {
          cleanup()
          rejectOnce(new AuthenticationCancelledError())
        }
        if (abortSignal.aborted) {
          abortHandler()
          return
        }
        abortSignal.addEventListener('abort', abortHandler)
      }

      // Allow manual callback URL paste for remote/browser-based environments
      // where localhost is not reachable from the user's browser. densable also
      // uses this when options.redirectUri is set (no localhost listener).
      const submitManualCallback = (callbackUrl: string): boolean => {
        try {
          const parsed = new URL(callbackUrl)
          const code = parsed.searchParams.get('code')
          const state = parsed.searchParams.get('state')
          const error = parsed.searchParams.get('error')

          if (!code && !error) {
            // Not a valid callback URL, ignore so the user can try again
            return false
          }

          if (state !== oauthState) {
            return false
          }

          if (error) {
            const errorDescription =
              parsed.searchParams.get('error_description') || ''
            cleanup()
            rejectOnce(new Error(`OAuth error: ${error} - ${errorDescription}`))
            return true
          }

          if (!code) {
            return false
          }

          logMCPDebug(serverName, `Received auth code via manual callback URL`)
          cleanup()
          resolveOnce(code)
          return true
        } catch {
          // Invalid URL, ignore so the user can try again
          return false
        }
      }

      const hostAuthState = getHostMcpAuthState()
      hostAuthState.activeOAuthCallbackSubmitters.set(
        serverName,
        submitManualCallback,
      )
      hostAuthState.activeOAuthCallbackStates.set(serverName, oauthState)
      clearSubmitter = () => {
        if (
          hostAuthState.activeOAuthCallbackSubmitters.get(serverName) ===
          submitManualCallback
        ) {
          hostAuthState.activeOAuthCallbackSubmitters.delete(serverName)
          hostAuthState.activeOAuthCallbackStates.delete(serverName)
        }
      }

      if (options?.onWaitingForCallback) {
        options.onWaitingForCallback((callbackUrl: string) => {
          submitManualCallback(callbackUrl)
        })
      }

      const startSdkAuth = async () => {
        try {
          logMCPDebug(serverName, `Starting SDK auth`)
          logMCPDebug(serverName, `Server URL: ${serverConfig.url}`)

          // First call to start the auth flow - should redirect
          // Pass the scope and resource_metadata from WWW-Authenticate header if available
          const result = await sdkAuth(provider, {
            serverUrl: serverConfig.url,
            scope: wwwAuthParams.scope,
            resourceMetadataUrl: wwwAuthParams.resourceMetadataUrl,
            fetchFn: authFetch,
            skipIssuerMetadataValidation: true,
          })
          logMCPDebug(serverName, `Initial auth result: ${result}`)

          if (result !== 'REDIRECT') {
            logMCPDebug(
              serverName,
              `Unexpected auth result, expected REDIRECT: ${result}`,
            )
          }
        } catch (error) {
          logMCPDebug(serverName, `SDK auth error: ${error}`)
          cleanup()
          if (error instanceof IssuerEchoCrossOriginError) {
            rejectOnce(error)
          } else {
            rejectOnce(
              new Error(`SDK auth failed: ${errorMessage(error)}`, {
                cause: error,
              }),
            )
          }
        }
      }

      // densable: if(g)U(); else listen+U — custom redirect skips localhost server
      if (hasCustomRedirectUri) {
        void startSdkAuth()
      } else {
        // densable Qpi: abort any in-flight listener on this callback port,
        // then wait for its close() so Windows can rebind.
        portAbort = claimOAuthRedirectPort(port)
        portAbort.signal.addEventListener('abort', () => {
          cleanup()
          rejectOnce(new AuthenticationCancelledError())
        })
        const previousRelease = waitForOAuthRedirectPortRelease(port)
        const listenOAuthCallback = (retriesLeft = 8) => {
          server = createServer((req, res) => {
            const parsedUrl = parse(req.url || '', true)

            if (parsedUrl.pathname === '/callback') {
              const code = parsedUrl.query.code as string
              const state = parsedUrl.query.state as string
              const error = parsedUrl.query.error
              const errorDescription = parsedUrl.query
                .error_description as string
              const errorUri = parsedUrl.query.error_uri as string

              // Validate OAuth state to prevent CSRF and stray-request DoS
              // (official FLv): return HTTP 400 without tearing down the
              // callback server so the legitimate browser redirect succeeds.
              if (state !== oauthState) {
                res.writeHead(400, { 'Content-Type': 'text/html' })
                res.end(
                  `<h1>Authentication Error</h1><p>Invalid state parameter. Please try again.</p><p>You can close this window.</p>`,
                )
                return
              }

              if (error) {
                res.writeHead(200, { 'Content-Type': 'text/html' })
                // Sanitize error messages to prevent XSS
                const sanitizedError = xss(String(error))
                const sanitizedErrorDescription = errorDescription
                  ? xss(String(errorDescription))
                  : ''
                res.end(
                  `<h1>Authentication Error</h1><p>${sanitizedError}: ${sanitizedErrorDescription}</p><p>You can close this window.</p>`,
                )
                cleanup()
                let oauthErrorMessage = `OAuth error: ${error}`
                if (errorDescription) {
                  oauthErrorMessage += ` - ${errorDescription}`
                }
                if (errorUri) {
                  oauthErrorMessage += ` (See: ${errorUri})`
                }
                rejectOnce(new Error(oauthErrorMessage))
                return
              }

              if (code) {
                res.writeHead(200, { 'Content-Type': 'text/html' })
                res.end(
                  `<h1>Authentication Successful</h1><p>You can close this window. Return to Claude Code.</p>`,
                )
                cleanup()
                resolveOnce(code)
                return
              }

              res.writeHead(400, { 'Content-Type': 'text/html' })
              res.end(
                `<h1>Authentication Error</h1><p>Missing authorization code.</p><p>You can close this window.</p>`,
              )
            } else {
              res.writeHead(404, { 'Content-Type': 'text/html' })
              res.end(
                `<h1>Not Found</h1><p>This is the Claude Code MCP OAuth callback listener. It only handles /callback.</p>`,
              )
            }
          })

          server.on('error', (err: NodeJS.ErrnoException) => {
            if (err.code === 'EADDRINUSE' && retriesLeft > 0) {
              server?.removeAllListeners()
              server = null
              setTimeout(() => {
                if (portAbort?.signal.aborted) return
                listenOAuthCallback(retriesLeft - 1)
              }, 25)
              return
            }
            cleanup()
            if (err.code === 'EADDRINUSE') {
              const findCmd =
                getPlatform() === 'windows'
                  ? `netstat -ano | findstr :${port}`
                  : `lsof -ti:${port} -sTCP:LISTEN`
              rejectOnce(
                new Error(
                  `OAuth callback port ${port} is already in use — another process may be holding it. ` +
                    `Run \`${findCmd}\` to find it.`,
                ),
              )
            } else {
              rejectOnce(
                new Error(`OAuth callback server failed: ${err.message}`),
              )
            }
          })

          server.listen(port, '127.0.0.1', () => {
            void startSdkAuth()
          })

          // Don't let the callback server or timeout pin the event loop — if the UI
          // component unmounts without aborting (e.g. parent intercepts Esc), we'd
          // rather let the process exit than stay alive for 5 minutes holding the
          // port. The abortSignal is the intended lifecycle management.
          server.unref()
        }
        void previousRelease.then(() => {
          if (portAbort?.signal.aborted) return
          listenOAuthCallback()
        })
      }

      timeoutId = setTimeout(
        (cleanupFn, rejectFn) => {
          cleanupFn()
          rejectFn(new Error('Authentication timeout'))
        },
        5 * 60 * 1000, // 5 minutes
        cleanup,
        rejectOnce,
      )
      timeoutId.unref()
    })

    authorizationCodeObtained = true

    // Now complete the auth flow with the received code
    logMCPDebug(serverName, `Completing auth flow with authorization code`)
    const result = await sdkAuth(provider, {
      serverUrl: serverConfig.url,
      authorizationCode,
      resourceMetadataUrl: wwwAuthParams.resourceMetadataUrl,
      fetchFn: authFetch,
      skipIssuerMetadataValidation: true,
    })

    logMCPDebug(serverName, `Auth result: ${result}`)

    if (result === 'AUTHORIZED') {
      // Official kPl: revoke any replaced prior tokens once new tokens land
      if (previousTokenSnapshot) {
        await revokeReplacedServerTokens(
          serverName,
          serverConfig,
          previousTokenSnapshot,
          { allowLoopback },
        )
      }

      // Debug: Check if tokens were properly saved
      const savedTokens = await provider.tokens()
      logMCPDebug(
        serverName,
        `Tokens after auth: ${savedTokens ? 'Present' : 'Missing'}`,
      )
      if (savedTokens) {
        logMCPDebug(
          serverName,
          `Token access_token length: ${savedTokens.access_token?.length}`,
        )
        logMCPDebug(serverName, `Token expires_in: ${savedTokens.expires_in}`)
      }

      logEvent('tengu_mcp_oauth_flow_success', {
        flowAttemptId:
          flowAttemptId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        transportType:
          serverConfig.type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ...(getLoggingSafeMcpBaseUrl(serverConfig)
          ? {
              mcpServerBaseUrl: getLoggingSafeMcpBaseUrl(
                serverConfig,
              ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            }
          : {}),
      })
    } else {
      throw new Error('Unexpected auth result: ' + result)
    }
  } catch (error) {
    logMCPDebug(serverName, `Error during auth completion: ${error}`)

    // Official FNo: clean up newly-created tokenless stub on failed auth
    if (!cachedEntry?.clientId && !cachedEntry?.stepUpScope) {
      await clearMcpOAuthStubIfTokenless(serverName, serverConfig)
    }

    // Determine failure reason for attribution telemetry. The try block covers
    // port acquisition, the callback server, the redirect flow, and token
    // exchange. Map known failure paths to stable reason codes.
    let reason: MCPOAuthFlowErrorReason = 'unknown'
    let oauthErrorCode: string | undefined
    let httpStatus: number | undefined
    const errorCause = error instanceof Error ? error.cause : undefined

    if (error instanceof AuthenticationCancelledError) {
      reason = 'cancelled'
    } else if (
      error instanceof IssuerEchoCrossOriginError ||
      errorCause instanceof IssuerEchoCrossOriginError
    ) {
      reason = 'issuer_echo_denied'
    } else if (authorizationCodeObtained) {
      reason = 'token_exchange_failed'
    } else {
      const msg = errorMessage(error)
      if (msg.includes('Authentication timeout')) {
        reason = 'timeout'
      } else if (msg.includes('OAuth state mismatch')) {
        reason = 'state_mismatch'
      } else if (msg.includes('OAuth error:')) {
        reason = 'provider_denied'
      } else if (
        msg.includes('already in use') ||
        msg.includes('EADDRINUSE') ||
        msg.includes('callback server failed') ||
        msg.includes('No available port')
      ) {
        reason = 'port_unavailable'
      } else if (msg.includes('SDK auth failed')) {
        reason = 'sdk_auth_failed'
      }
    }

    // v2 client: OAuthError uses .code (OAuthErrorCode). densable same era.
    if (error instanceof OAuthError) {
      oauthErrorCode = oauthErrorCodeOf(error)
      const statusMatch = error.message.match(/^HTTP (\d{3}):/)
      if (statusMatch) {
        httpStatus = Number(statusMatch[1])
      }
      if (
        oauthErrorCode === OAuthErrorCode.InvalidClient &&
        error.message.includes('Client not found')
      ) {
        clearStaleClientCredentialsFromStorage(serverName, serverConfig)
      }
    }

    logEvent('tengu_mcp_oauth_flow_error', {
      flowAttemptId:
        flowAttemptId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      reason:
        reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      error_code:
        oauthErrorCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      http_status:
        httpStatus?.toString() as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      transportType:
        serverConfig.type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(getLoggingSafeMcpBaseUrl(serverConfig)
        ? {
            mcpServerBaseUrl: getLoggingSafeMcpBaseUrl(
              serverConfig,
            ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          }
        : {}),
    })
    throw error
  }
}

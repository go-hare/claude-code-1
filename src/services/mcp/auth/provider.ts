import {
  discoverAuthorizationServerMetadata,
  type FetchLike,
  type OAuthClientInformation,
  type OAuthClientInformationFull,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  OAuthError,
  OAuthErrorCode,
  refreshAuthorization as sdkRefreshAuthorization,
} from '@modelcontextprotocol/client'
import { randomBytes } from 'crypto'
import { MCP_CLIENT_METADATA_URL } from '../../../constants/oauth.js'
import {
  isHeadlessBrowserEnvironment,
  openBrowser,
} from '../../../utils/browser.js'
import { errorMessage } from '../../../utils/errors.js'
import { logMCPDebug } from '../../../utils/log.js'
import { getPlatform } from '../../../utils/platform.js'
import {
  getSecureStorage,
  SECURE_STORAGE_READ_FAILED,
} from '../../../utils/secureStorage/index.js'
import { clearKeychainCache } from '../../../utils/secureStorage/macOsKeychainHelpers.js'
import type { SecureStorageData } from '../../../utils/secureStorage/types.js'
import {
  getActiveSessionFromAls,
  runWithSession,
} from '../../../utils/sessionRoot.js'
import { sleep } from '../../../utils/sleep.js'
import { logEvent } from '../../analytics/index.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../analytics/metadata.js'
import { emitMcpNeedsReauth } from '../mcpReauthSignal.js'
import { buildRedirectUri } from '../oauthPort.js'
import type { McpHTTPServerConfig, McpSSEServerConfig } from '../types.js'
import { getLoggingSafeMcpBaseUrl } from '../utils.js'
import { isLoopbackHttpUrl, isXaaEnabled } from '../xaaIdpLogin.js'
import {
  globalServedSignIns,
  invalidateMcpCredentialsInStorage,
  nextSignInEra,
  persistMcpStepUpScopeToStorage,
  readMcpCredentialStore,
  saveMcpClientInfoToStorage,
  saveMcpDiscoveryStateToStorage,
  saveMcpTokensToStorage,
  ServedSignInsTracker,
  UnrefreshedTokenMarginTracker,
  withMcpRefreshLock,
} from './credentialStore.js'
import {
  getScopeFromMetadata,
  getServerKey,
  IssuerEchoCrossOriginError,
  isEntraLoginUrl,
  isLoopbackCallbackRedirectUri,
  type MCPRefreshFailureReason,
  maybeAppendOfflineAccess,
  McpClientRegistrationDeferredError,
  McpCredentialStoreUnavailableError,
  type OAuthClientInformationWithIssuer,
  type OAuthProviderContext,
  type OAuthTokensWithIssuer,
  oauthErrorCodeOf,
  parseWwwAuthenticateBearer,
  redactSensitiveUrlParams,
} from './errorsAndKeys.js'
import {
  assertSafeOAuthMetadataEndpoints,
  createAuthFetch,
  evaluateIssuerEchoPolicy,
  fetchAuthServerMetadata,
  validateSep2352Issuer,
  wrapAuthFetchWithHeaders,
} from './fetchAndDiscovery.js'
import {
  clearTransientMcpRefreshFailure,
  dialedWithoutOAuth,
  emitMcpAuthRecovered,
  hasRecentTransientMcpRefreshFailure,
  markTransientMcpRefreshFailure,
  rejectedStoredTokens,
} from './hostState.js'
import { performMcpXaaSilentRefresh } from './xaaFlow.js'

const PERMANENT_OAUTH_REFRESH_ERROR_CODES = new Set<string>([
  OAuthErrorCode.InvalidGrant,
  OAuthErrorCode.InvalidClient,
  OAuthErrorCode.UnauthorizedClient,
  OAuthErrorCode.AccessDenied,
  OAuthErrorCode.UnsupportedGrantType,
  OAuthErrorCode.InvalidScope,
])

/**
 * Wraps fetch to detect 403 insufficient_scope responses and mark step-up
 * pending on the provider BEFORE the SDK's 403 handler calls auth(). Without
 * this, the SDK's authInternal sees refresh_token → refreshes (uselessly, since
 * RFC 6749 §6 forbids scope elevation via refresh) → returns 'AUTHORIZED' →
 * retry → 403 again → aborts with "Server returned 403 after trying upscoping",
 * never reaching redirectToAuthorization where step-up scope is persisted.
 * With this flag set, tokens() omits refresh_token so the SDK falls through
 * to the PKCE flow. See github.com/anthropics/claude-code/issues/28258.
 *
 * densable `Trn(e,t)` — stamp `sawAuthChallenge` on 401/403, then step-up.
 */
export function wrapFetchWithStepUpDetection(
  baseFetch: FetchLike,
  provider: ClaudeAuthProvider,
): FetchLike {
  return async (url, init) => {
    const response = await baseFetch(url, init)
    if (response.status === 401 || response.status === 403) {
      provider.sawAuthChallenge = true
    }
    const parsed = parseWwwAuthenticateBearer(response)
    provider.noteServerAnswer(
      url,
      response.status === 401 ||
        (response.status === 403 && parsed.error === 'insufficient_scope'),
    )
    const authHeader = new Headers(init?.headers).get('authorization')
    if (!authHeader) {
      return response
    }
    const bearerToken = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]
    // Official 2.1.335 (#55, `chunk-p7yghtz5.js` `Yzo`/`sendAgainRenewed`):
    // Record refused / forbidden access tokens BEFORE refresh so short-lived
    // (e.g. 5-minute) tokens escalate to the full 300s fallback margin.
    // densable Trn / ysn: 403 + insufficient_scope + scope= → markStepUpPending; 401 → clearStepUpPending.
    if (response.status === 403) {
      if (parsed.error === 'insufficient_scope' && parsed.scope) {
        provider.markStepUpPending(parsed.scope)
      } else if (bearerToken && parsed.error !== 'insufficient_scope') {
        provider._unrefreshedTokens.noteForbidden(bearerToken)
      }
    } else if (response.status === 401) {
      provider.clearStepUpPending()
      if (bearerToken) {
        provider._unrefreshedTokens.noteRefused(bearerToken)
      }
    }
    return response
  }
}

export class ClaudeAuthProvider implements OAuthClientProvider {
  private serverName: string
  private serverConfig: McpSSEServerConfig | McpHTTPServerConfig
  private readonly allowLoopback: boolean
  private redirectUri: string
  private handleRedirection: boolean
  private _codeVerifier?: string
  private _authorizationUrl?: string
  private _state?: string
  private _scopes?: string
  private _metadata?: Awaited<
    ReturnType<typeof discoverAuthorizationServerMetadata>
  >
  private _expectedIssuer?: string
  private _refreshInProgress?: Promise<OAuthTokensWithIssuer | undefined>
  private _pendingStepUpScope?: string
  private _lastServedAccessToken?: string
  private _lastServedRefreshToken?: string
  /** Official 2.1.335 (#55): half-lifetime refresh margin tracker for short-lived tokens. */
  readonly _unrefreshedTokens = new UnrefreshedTokenMarginTracker()
  /** Official 2.1.337 (#337): per-provider served sign-ins tracker for concurrent session preservation. */
  readonly servedSignIns = new ServedSignInsTracker()
  private _signInEra = nextSignInEra()
  private onAuthorizationUrlCallback?: (url: string) => void
  private skipBrowserOpen: boolean
  /** densable `lOt.sawAuthChallenge` — Trn stamps 401/403. */
  sawAuthChallenge = false
  /** densable `lOt.authChallengeOpen`. */
  authChallengeOpen = false
  /** Official 2.1.328: whether discovery metadata advertised DCR or CIMD. */
  registrationOfferedByDiscovery = false
  private readonly _capturedSession = getActiveSessionFromAls()

  private runInProviderSession<T>(fn: () => T): T {
    return this._capturedSession !== undefined &&
      getActiveSessionFromAls() !== this._capturedSession
      ? runWithSession(this._capturedSession, fn)
      : fn()
  }

  constructor(
    serverName: string,
    serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
    redirectUri: string = buildRedirectUri(),
    handleRedirection = false,
    onAuthorizationUrl?: (url: string) => void,
    skipBrowserOpen?: boolean,
  ) {
    this.serverName = serverName
    this.serverConfig = serverConfig
    this.allowLoopback = isLoopbackHttpUrl(serverConfig.url)
    this.redirectUri = redirectUri
    this.handleRedirection = handleRedirection
    this.onAuthorizationUrlCallback = onAuthorizationUrl
    this.skipBrowserOpen = skipBrowserOpen ?? false
  }

  get redirectUrl(): string {
    return this.redirectUri
  }

  get authorizationUrl(): string | undefined {
    return this._authorizationUrl
  }

  get clientMetadata(): OAuthClientMetadata {
    return this.runInProviderSession(() => {
      const metadata: OAuthClientMetadata = {
        client_name: `Claude Code (${this.serverName})`,
        redirect_uris: [this.redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none', // Public client
      }

      // Include scope from metadata if available
      const metadataScope = getScopeFromMetadata(this._metadata)
      if (metadataScope) {
        metadata.scope = metadataScope
        logMCPDebug(
          this.serverName,
          `Using scope from metadata: ${metadata.scope}`,
        )
      }

      return metadata
    })
  }

  /**
   * CIMD (SEP-991): URL-based client_id. When the auth server advertises
   * client_id_metadata_document_supported: true, the SDK uses this URL as the
   * client_id instead of performing Dynamic Client Registration.
   * Override via MCP_OAUTH_CLIENT_METADATA_URL env var (e.g. for testing, FedStart).
   */
  get clientMetadataUrl(): string | undefined {
    return this.runInProviderSession(() => {
      const override = process.env.MCP_OAUTH_CLIENT_METADATA_URL
      if (override) {
        logMCPDebug(this.serverName, `Using CIMD URL from env: ${override}`)
        return override
      }
      return MCP_CLIENT_METADATA_URL
    })
  }

  setMetadata(
    metadata: Awaited<ReturnType<typeof discoverAuthorizationServerMetadata>>,
  ): void {
    this._metadata = metadata
    if (metadata?.issuer) {
      this._expectedIssuer = metadata.issuer
    }
  }

  async saveAuthorizationServerUrl(url: string): Promise<void> {
    return this.runInProviderSession(async () => {
      this._expectedIssuer = url
    })
  }

  private getExpectedIssuer(
    context?: OAuthProviderContext,
  ): string | undefined {
    return context?.issuer ?? this._metadata?.issuer ?? this._expectedIssuer
  }

  /**
   * Called by the fetch wrapper when a 403 insufficient_scope response is
   * detected. Setting this causes tokens() to omit refresh_token, forcing
   * the SDK's authInternal to skip its (useless) refresh path and fall through
   * to startAuthorization → redirectToAuthorization → step-up persistence.
   * RFC 6749 §6 forbids scope elevation via refresh, so refreshing would just
   * return the same-scoped token and the retry would 403 again.
   */
  markStepUpPending(scope: string): void {
    this._pendingStepUpScope = scope
    logMCPDebug(this.serverName, `Marked step-up pending: ${scope}`)
  }

  clearStepUpPending(): void {
    this._pendingStepUpScope = undefined
  }

  /** densable `clearStepUpPendingOnCredentialGone`. */
  clearStepUpPendingOnCredentialGone(): void {
    if (!this.handleRedirection) this.clearStepUpPending()
  }

  /** densable `lOt.noteServerAnswer`. */
  noteServerAnswer(url: unknown, challenged: boolean): void {
    const configured = this.serverConfig.url
    const canon = URL.canParse(configured)
      ? new URL(configured).href
      : configured
    if (String(url) === canon) {
      this.authChallengeOpen = challenged
    }
  }

  async readCredentialStore(): Promise<SecureStorageData | null> {
    return this.runInProviderSession(async () => {
      const data = await readMcpCredentialStore(
        this.handleRedirection
          ? undefined
          : {
              serverName: this.serverName,
              serverConfig: this.serverConfig,
              challenged: this.authChallengeOpen,
            },
      )
      if (data === SECURE_STORAGE_READ_FAILED) {
        logMCPDebug(
          this.serverName,
          'Credential store could not be read (the login keychain may be locked); not reporting credentials as absent',
        )
        throw new McpCredentialStoreUnavailableError(this.serverName)
      }
      return data
    })
  }

  async state(): Promise<string> {
    return this.runInProviderSession(async () => {
      // Generate state if not already generated for this instance
      if (!this._state) {
        this._state = randomBytes(32).toString('base64url')
        logMCPDebug(this.serverName, 'Generated new OAuth state')
      }
      return this._state
    })
  }

  async clientInformation(
    context?: OAuthProviderContext,
  ): Promise<OAuthClientInformationWithIssuer | undefined> {
    return this.runInProviderSession(async () => {
      const data = await this.readCredentialStore()
      const serverKey = getServerKey(this.serverName, this.serverConfig)

      // Check session credentials first (from DCR or previous auth)
      const storedInfo = data?.mcpOAuth?.[serverKey] as
        | (NonNullable<SecureStorageData['mcpOAuth']>[string] & {
            issuer?: string
          })
        | null
        | undefined
      if (storedInfo?.clientId) {
        const candidate: OAuthClientInformationWithIssuer = {
          client_id: storedInfo.clientId,
          client_secret: storedInfo.clientSecret,
          ...(storedInfo.issuer !== undefined
            ? { issuer: storedInfo.issuer }
            : {}),
        }
        const expectedIssuer = this.getExpectedIssuer(context)
        if (expectedIssuer !== undefined) {
          const validated = validateSep2352Issuer(candidate, expectedIssuer, {
            canPersistStamp: true,
          })
          if (validated === undefined) {
            logMCPDebug(
              this.serverName,
              `Stored client_id issuer mismatch; ignoring stored client info`,
            )
            return undefined
          }
        }
        logMCPDebug(this.serverName, `Found client info`)
        return candidate
      }

      // Fallback: pre-configured client ID from server config
      const configClientId = this.serverConfig.oauth?.clientId
      if (configClientId) {
        const clientConfig = data?.mcpOAuthClientConfig?.[serverKey]
        logMCPDebug(this.serverName, `Using pre-configured client ID`)
        return {
          client_id: configClientId,
          client_secret: clientConfig?.clientSecret,
        }
      }

      // Official 2.1.328 (_pa): during background discovery (handleRedirection=false),
      // do not trigger unprompted Dynamic Client Registration until the user
      // initiates authentication.
      if (
        !this.handleRedirection &&
        this.registrationOfferedByDiscovery &&
        !storedInfo?.accessToken &&
        !storedInfo?.refreshToken
      ) {
        logMCPDebug(
          this.serverName,
          `No client info found; deferring client registration to authentication time`,
        )
        throw new McpClientRegistrationDeferredError(this.serverName)
      }

      // If we don't have stored client info, return undefined to trigger registration
      logMCPDebug(this.serverName, `No client info found`)
      return undefined
    })
  }

  get signInEra(): number {
    return this._signInEra
  }

  /**
   * Official 2.1.337 (#337): advance `_signInEra` when starting a fresh OAuth
   * sign-in / registration cycle so `saveTokens()` for the new sign-in is not
   * blocked by an earlier `invalidateCredentials()`, while stale background
   * refreshes holding the previous era are still blocked.
   */
  beginNewSignInFlow(): number {
    this._signInEra = nextSignInEra()
    return this._signInEra
  }

  async saveClientInformation(
    clientInformation: OAuthClientInformationFull & { issuer?: string },
    context?: OAuthProviderContext,
  ): Promise<void> {
    return this.runInProviderSession(async () => {
      this.beginNewSignInFlow()
      saveMcpClientInfoToStorage({
        serverName: this.serverName,
        serverConfig: this.serverConfig,
        redirectUri: this.redirectUri,
        clientInformation,
        context,
        metadataIssuer: this._metadata?.issuer,
        expectedIssuer: this._expectedIssuer,
      })
    })
  }

  async tokens(
    context?: OAuthProviderContext,
  ): Promise<OAuthTokensWithIssuer | undefined> {
    return this.runInProviderSession(() => this._tokensImpl(context))
  }

  private async _tokensImpl(
    context?: OAuthProviderContext,
  ): Promise<OAuthTokensWithIssuer | undefined> {
    // Cross-process token changes (another CC instance refreshed or invalidated)
    // are picked up via the keychain cache TTL (see macOsKeychainStorage.ts).
    // In-process writes already invalidate the cache via storage.update().
    // We do NOT clearKeychainCache() here — tokens() is called by the MCP SDK's
    // _commonHeaders on every request, and forcing a cache miss would trigger
    // a blocking spawnSync(`security find-generic-password`) 30-40x/sec.
    // See CPU profile: spawnSync was 7.2% of total CPU after PR #19436.
    const data = await this.readCredentialStore()
    const serverKey = getServerKey(this.serverName, this.serverConfig)

    const tokenData = data?.mcpOAuth?.[serverKey]
    const expectedIssuer = this.getExpectedIssuer(context)
    if (
      tokenData &&
      expectedIssuer !== undefined &&
      validateSep2352Issuer(tokenData, expectedIssuer, {
        canPersistStamp: true,
      }) === undefined
    ) {
      logMCPDebug(
        this.serverName,
        `Stored tokens issuer mismatch; refusing to serve credentials for different issuer`,
      )
      this.clearStepUpPendingOnCredentialGone()
      return undefined
    }
    if (
      tokenData?.accessToken &&
      rejectedStoredTokens.get(serverKey) === tokenData.accessToken
    ) {
      return undefined
    }

    // XAA: a cached id_token plays the same UX role as a refresh_token — run
    // the silent exchange to get a fresh access_token without a browser. The
    // id_token does expire (we re-acquire via `xaa login` when it does); the
    // point is that while it's valid, re-auth is zero-interaction.
    //
    // Only fire when we don't have a refresh_token. If the AS returned one,
    // the normal refresh path (below) is cheaper — 1 request vs the 4-request
    // XAA chain. If that refresh is revoked, refreshAuthorization() clears it
    // (invalidateCredentials('tokens')), and the next tokens() falls through
    // to here.
    //
    // Fires on:
    //   - never authed (!tokenData)                 → first connect, auto-auth
    //   - SDK partial write {accessToken:''}        → stale from past session
    //   - expired/expiring, no refresh_token        → proactive XAA re-auth
    //
    // No special-casing of {accessToken:'', expiresAt:0}. Yes, SDK auth()
    // writes that mid-flow (saveClientInformation defaults). But with this
    // auto-auth branch, the *first* tokens() call — before auth() writes
    // anything — fires xaaRefresh. If id_token is cached, SDK short-circuits
    // there and never reaches the write. If id_token isn't cached, xaaRefresh
    // returns undefined in ~1 keychain read, auth() proceeds, writes the
    // marker, calls tokens() again, xaaRefresh fails again identically.
    // Harmless redundancy, not a wasted exchange. And guarding on `!==''`
    // permanently bricks auto-auth when a *prior* session left that marker
    // in keychain — real bug seen with xaa.dev.
    //
    // xaaRefresh() internally short-circuits to undefined when the id_token
    // isn't cached (or settings.xaaIdp is gone) → we fall through to the
    // existing needs-auth path → user runs `xaa login`.
    //
    if (
      isXaaEnabled() &&
      this.serverConfig.oauth?.xaa &&
      !tokenData?.refreshToken &&
      (!tokenData?.accessToken ||
        (tokenData.expiresAt - Date.now()) / 1000 <=
          this._unrefreshedTokens.marginSeconds(tokenData))
    ) {
      if (!this._refreshInProgress) {
        logMCPDebug(
          this.serverName,
          tokenData
            ? `XAA: access_token expiring, attempting silent exchange`
            : `XAA: no access_token yet, attempting silent exchange`,
        )
        this._refreshInProgress = performMcpXaaSilentRefresh(
          this.serverName,
          this.serverConfig,
        ).finally(() => {
          this._refreshInProgress = undefined
        })
      }
      try {
        const refreshed = await this._refreshInProgress
        if (refreshed) {
          this._lastServedAccessToken = refreshed.access_token
          return {
            ...refreshed,
            issuer: refreshed.issuer ?? tokenData?.issuer,
          }
        }
      } catch (e) {
        logMCPDebug(
          this.serverName,
          `XAA silent exchange failed: ${errorMessage(e)}`,
        )
      }
      // Fall through. Either id_token isn't cached (xaaRefresh returned
      // undefined) or the exchange errored. Normal path below handles both:
      // !tokenData → undefined → 401 → needs-auth; expired → undefined → same.
    }

    if (!tokenData) {
      logMCPDebug(this.serverName, `No token data found`)
      this.clearStepUpPendingOnCredentialGone()
      return undefined
    }

    if (!tokenData.accessToken) {
      logMCPDebug(this.serverName, `No access token in storage`)
      this.clearStepUpPendingOnCredentialGone()
      return undefined
    }

    // Official 2.1.335 (#55): compute refresh margin BEFORE noting the token
    // served so prior 401 refusal / refresh failure states trigger the 300s
    // fallback margin instead of being overwritten back to `'served'`.
    const refreshMarginSeconds =
      this._unrefreshedTokens.marginSeconds(tokenData)

    this._lastServedAccessToken = tokenData.accessToken
    this._lastServedRefreshToken = tokenData.refreshToken
    this._unrefreshedTokens.noteServed(tokenData.accessToken)
    const serverKeyForServed = getServerKey(this.serverName, this.serverConfig)
    this.servedSignIns.served(
      serverKeyForServed,
      this._signInEra,
      tokenData.accessToken,
      tokenData.refreshToken,
    )
    globalServedSignIns.served(
      serverKeyForServed,
      this._signInEra,
      tokenData.accessToken,
      tokenData.refreshToken,
    )

    // Check if token is expired
    const expiresIn = (tokenData.expiresAt - Date.now()) / 1000

    // Step-up check: if a 403 insufficient_scope was detected and the current
    // token doesn't have the requested scope, omit refresh_token below so the
    // SDK skips refresh and falls through to the PKCE flow.
    const currentScopes = tokenData.scope?.split(' ') ?? []
    const needsStepUp =
      this._pendingStepUpScope !== undefined &&
      this._pendingStepUpScope.split(' ').some(s => !currentScopes.includes(s))
    if (needsStepUp) {
      logMCPDebug(
        this.serverName,
        `Step-up pending (${this._pendingStepUpScope}), omitting refresh_token`,
      )
    }

    // If token is expired and we don't have a refresh token, return undefined
    if (expiresIn <= 0 && !tokenData.refreshToken) {
      logMCPDebug(this.serverName, `Token expired without refresh token`)
      this.clearStepUpPendingOnCredentialGone()
      return undefined
    }

    // If token is expired or about to expire (within 5 minutes) and we have a refresh token, refresh it proactively.
    // This proactive refresh is a UX improvement - it avoids the latency of a failed request followed by token refresh.
    // While MCP servers should return 401 for expired tokens (which triggers SDK-level refresh), proactively refreshing
    // before expiry provides a smoother user experience.
    // Skip when step-up is pending — refreshing can't elevate scope (RFC 6749 §6).
    // Official 2.1.335 (#55): use half-lifetime margin (clamped [30s, 300s]) for short-lived tokens.
    if (
      expiresIn <= refreshMarginSeconds &&
      tokenData.refreshToken &&
      !needsStepUp
    ) {
      // Reuse existing refresh promise if one is in progress to prevent concurrent refreshes
      if (!this._refreshInProgress) {
        logMCPDebug(
          this.serverName,
          `Token expires in ${Math.floor(expiresIn)}s, attempting proactive refresh`,
        )
        this._refreshInProgress = this.refreshAuthorization(
          tokenData.refreshToken,
        ).finally(() => {
          this._refreshInProgress = undefined
        })
      } else {
        logMCPDebug(
          this.serverName,
          `Token refresh already in progress, reusing existing promise`,
        )
      }

      try {
        const refreshed = await this._refreshInProgress
        if (refreshed) {
          logMCPDebug(this.serverName, `Token refreshed successfully`)
          this._lastServedAccessToken = refreshed.access_token
          if (refreshed.refresh_token !== undefined) {
            this._lastServedRefreshToken = refreshed.refresh_token
          }
          return {
            ...refreshed,
            issuer: refreshed.issuer ?? tokenData.issuer,
          }
        }
        logMCPDebug(
          this.serverName,
          `Token refresh failed, returning current tokens`,
        )
        this._unrefreshedTokens.noteRefreshFailed(tokenData.accessToken)
      } catch (error) {
        logMCPDebug(
          this.serverName,
          `Token refresh error: ${errorMessage(error)}`,
        )
        this._unrefreshedTokens.noteRefreshFailed(tokenData.accessToken)
      }
    }

    // Return current tokens (may be expired if refresh failed or not needed yet)
    const tokens: OAuthTokensWithIssuer = {
      access_token: tokenData.accessToken,
      refresh_token: needsStepUp ? undefined : tokenData.refreshToken,
      expires_in: expiresIn,
      scope: tokenData.scope,
      token_type: 'Bearer',
      issuer: tokenData.issuer,
    }

    logMCPDebug(this.serverName, `Returning tokens`)
    logMCPDebug(this.serverName, `Token length: ${tokens.access_token?.length}`)
    logMCPDebug(this.serverName, `Has refresh token: ${!!tokens.refresh_token}`)
    logMCPDebug(this.serverName, `Expires in: ${Math.floor(expiresIn)}s`)

    return tokens
  }

  async saveTokens(
    tokens: OAuthTokensWithIssuer,
    context?: OAuthProviderContext,
    options?: { signInEra?: number },
  ): Promise<void> {
    return this.runInProviderSession(() =>
      this._saveTokensImpl(tokens, context, options?.signInEra),
    )
  }

  private async _saveTokensImpl(
    tokens: OAuthTokensWithIssuer,
    context?: OAuthProviderContext,
    signInEraOverride?: number,
  ): Promise<void> {
    if (dialedWithoutOAuth.get(this.serverName) === this.serverConfig.url) {
      dialedWithoutOAuth.delete(this.serverName)
    }
    rejectedStoredTokens.delete(
      getServerKey(this.serverName, this.serverConfig),
    )
    if (
      tokens.access_token !== this._lastServedAccessToken &&
      this.handleRedirection
    ) {
      this._pendingStepUpScope = undefined
    }
    saveMcpTokensToStorage({
      serverName: this.serverName,
      serverConfig: this.serverConfig,
      redirectUri: this.redirectUri,
      tokens,
      context,
      metadataIssuer: this._metadata?.issuer,
      expectedIssuer: this._expectedIssuer,
      signInEra: signInEraOverride ?? this._signInEra,
    })
    this._lastServedAccessToken = tokens.access_token
    if (tokens.refresh_token !== undefined) {
      this._lastServedRefreshToken = tokens.refresh_token
    }
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    return this.runInProviderSession(async () => {
      // Official 2.1.337 (#337): starting a fresh authorization flow advances
      // `_signInEra` past any prior `invalidateCredentials()` clear timestamp.
      this.beginNewSignInFlow()
      // Official 2.1.328 (chunk@334972328.js@57320): apply configured oauth.scopes
      // or curated metadata scope override, append offline_access when supported
      // (kyl), and strip duplicate/Entra-incompatible prompt=consent (Eyl).
      const configuredScope = this._pendingStepUpScope
        ? undefined
        : this.serverConfig.oauth?.scopes ||
          (this.serverConfig.oauth?.authServerMetadataUrl
            ? getScopeFromMetadata(this._metadata)
            : undefined)
      const urlScope = authorizationUrl.searchParams.get('scope')
      const baseScope = configuredScope ?? urlScope
      if (baseScope !== urlScope) {
        logMCPDebug(
          this.serverName,
          `Overrode authorization scope from ${urlScope || 'NONE'} to configured: ${baseScope || 'NONE'}`,
        )
      }
      const effectiveScope =
        baseScope === null
          ? null
          : maybeAppendOfflineAccess(baseScope, this._metadata)
      if (effectiveScope !== null && effectiveScope !== urlScope) {
        authorizationUrl.searchParams.set('scope', effectiveScope)
        if (effectiveScope !== configuredScope) {
          logMCPDebug(
            this.serverName,
            `Appended offline_access to authorization scope`,
          )
        }
      }
      const isEntra = isEntraLoginUrl(authorizationUrl)
      const existingPrompts = authorizationUrl.searchParams.getAll('prompt')
      const filteredPrompts = isEntra
        ? existingPrompts.filter(p => p !== 'consent')
        : existingPrompts
      if (
        filteredPrompts.length !== existingPrompts.length ||
        filteredPrompts.length > 1
      ) {
        authorizationUrl.searchParams.delete('prompt')
        if (filteredPrompts.length > 0) {
          authorizationUrl.searchParams.set(
            'prompt',
            filteredPrompts.includes('consent')
              ? 'consent'
              : filteredPrompts.at(-1)!,
          )
        }
      }

      // Store the authorization URL
      this._authorizationUrl = authorizationUrl.toString()

      // Extract and store scopes from the authorization URL for later use in token exchange
      const scopes = authorizationUrl.searchParams.get('scope')
      logMCPDebug(
        this.serverName,
        `Authorization URL: ${redactSensitiveUrlParams(authorizationUrl.toString())}`,
      )
      logMCPDebug(this.serverName, `Scopes in URL: ${scopes || 'NOT FOUND'}`)

      if (scopes) {
        this._scopes = scopes
        logMCPDebug(
          this.serverName,
          `Captured scopes from authorization URL: ${scopes}`,
        )
      } else {
        // If no scope in URL, try to get it from metadata
        const metadataScope = getScopeFromMetadata(this._metadata)
        if (metadataScope) {
          this._scopes = metadataScope
          logMCPDebug(
            this.serverName,
            `Using scopes from metadata: ${metadataScope}`,
          )
        } else {
          logMCPDebug(
            this.serverName,
            `No scopes available from URL or metadata`,
          )
        }
      }

      // Persist scope for step-up auth: only when the transport-attached provider
      // (handleRedirection=false) receives a step-up 401. The SDK calls auth()
      // which calls redirectToAuthorization with the new scope. We persist it
      // so the next performMCPOAuthFlow can use it without an extra probe request.
      // Guard with !handleRedirection to avoid persisting during normal auth flows
      // (where the scope may come from metadata scopes_supported rather than a 401).
      if (this._scopes && !this.handleRedirection) {
        persistMcpStepUpScopeToStorage(
          this.serverName,
          this.serverConfig,
          this._scopes,
        )
      }

      if (!this.handleRedirection) {
        logMCPDebug(
          this.serverName,
          `Redirection handling is disabled, skipping redirect`,
        )
        return
      }

      // Validate URL scheme for security
      const urlString = authorizationUrl.toString()
      if (
        !urlString.startsWith('http://') &&
        !urlString.startsWith('https://')
      ) {
        throw new Error(
          'Invalid authorization URL: must use http:// or https:// scheme',
        )
      }

      logMCPDebug(this.serverName, `Redirecting to authorization URL`)
      const redactedUrl = redactSensitiveUrlParams(urlString)
      logMCPDebug(this.serverName, `Authorization URL: ${redactedUrl}`)

      // Notify the UI about the authorization URL BEFORE opening the browser,
      // so users can see the URL as a fallback if the browser fails to open
      if (this.onAuthorizationUrlCallback) {
        this.onAuthorizationUrlCallback(urlString)
      }

      if (this.skipBrowserOpen) {
        logMCPDebug(
          this.serverName,
          `Skipping browser open (skipBrowserOpen=true). URL: ${redactedUrl}`,
        )
        return
      }
      // densable K9e / XCb — skip the opener in a headless environment.
      const headless = isHeadlessBrowserEnvironment()
      if (headless) {
        logMCPDebug(
          this.serverName,
          `Skipping browser open (headless environment). URL: ${redactedUrl}`,
        )
      } else {
        logMCPDebug(
          this.serverName,
          `Opening authorization URL: ${redactedUrl}`,
        )
      }
      const success = headless ? false : await openBrowser(urlString)
      logEvent('tengu_mcp_oauth_browser_open', {
        success,
        headless,
        platform:
          getPlatform() as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      if (!headless && !success) {
        logMCPDebug(
          this.serverName,
          `Browser didn't open automatically. URL is shown in UI.`,
        )
      }
    })
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    return this.runInProviderSession(async () => {
      logMCPDebug(this.serverName, `Saving code verifier`)
      this.beginNewSignInFlow()
      this._codeVerifier = codeVerifier
    })
  }

  async codeVerifier(): Promise<string> {
    return this.runInProviderSession(async () => {
      if (!this._codeVerifier) {
        logMCPDebug(this.serverName, `No code verifier saved`)
        throw new Error('No code verifier saved')
      }
      logMCPDebug(this.serverName, `Returning code verifier`)
      return this._codeVerifier
    })
  }

  async invalidateCredentials(
    scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery',
    options?: { force?: boolean },
  ): Promise<void> {
    return this.runInProviderSession(async () => {
      if (scope === 'verifier') {
        this._codeVerifier = undefined
        return
      }
      if (this._lastServedAccessToken) {
        this._unrefreshedTokens.noteRefused(this._lastServedAccessToken)
      }
      invalidateMcpCredentialsInStorage(
        this.serverName,
        this.serverConfig,
        scope,
        options?.force
          ? { force: true }
          : {
              expectedAccessToken: this._lastServedAccessToken,
              expectedRefreshToken: this._lastServedRefreshToken,
            },
      )
    })
  }

  async saveDiscoveryState(state: OAuthDiscoveryState): Promise<void> {
    return this.runInProviderSession(async () => {
      assertSafeOAuthMetadataEndpoints(state.authorizationServerMetadata, {
        allowLoopback: this.allowLoopback,
        authorizationServerUrl: state.authorizationServerUrl,
      })
      if (state.authorizationServerMetadata) {
        evaluateIssuerEchoPolicy({
          serverName: this.serverName,
          site: 'sdk_auth',
          expectedIssuer: state.authorizationServerUrl,
          receivedIssuer: state.authorizationServerMetadata.issuer,
          serverConfig: this.serverConfig,
        })
      }

      const meta = state.authorizationServerMetadata
      this.registrationOfferedByDiscovery =
        meta !== undefined &&
        (typeof meta.registration_endpoint === 'string' ||
          (meta.client_id_metadata_document_supported === true &&
            isLoopbackCallbackRedirectUri(this.redirectUri)))

      const discoveredIssuer =
        state.authorizationServerMetadata?.issuer ??
        state.authorizationServerUrl
      if (discoveredIssuer) {
        this._expectedIssuer = discoveredIssuer
      }

      saveMcpDiscoveryStateToStorage(this.serverName, this.serverConfig, state)
    })
  }

  async discoveryState(): Promise<OAuthDiscoveryState | undefined> {
    return this.runInProviderSession(async () => {
      if (this.authChallengeOpen) {
        await this.readCredentialStore()
      }
      const storage = getSecureStorage()
      const data = storage.read()
      const serverKey = getServerKey(this.serverName, this.serverConfig)

      const cached = data?.mcpOAuth?.[serverKey]?.discoveryState
      if (cached?.authorizationServerUrl) {
        logMCPDebug(
          this.serverName,
          `Returning cached discovery state (authServer: ${cached.authorizationServerUrl})`,
        )

        const state: OAuthDiscoveryState = {
          authorizationServerUrl: cached.authorizationServerUrl,
          resourceMetadataUrl: cached.resourceMetadataUrl,
          resourceMetadata:
            cached.resourceMetadata as OAuthDiscoveryState['resourceMetadata'],
          authorizationServerMetadata:
            cached.authorizationServerMetadata as OAuthDiscoveryState['authorizationServerMetadata'],
        }
        try {
          assertSafeOAuthMetadataEndpoints(state.authorizationServerMetadata, {
            allowLoopback: this.allowLoopback,
            authorizationServerUrl: state.authorizationServerUrl,
          })
          if (state.authorizationServerMetadata) {
            evaluateIssuerEchoPolicy({
              serverName: this.serverName,
              site: 'persisted_state',
              expectedIssuer: state.authorizationServerUrl,
              receivedIssuer: state.authorizationServerMetadata.issuer,
              serverConfig: this.serverConfig,
            })
          }
        } catch (err) {
          await this.invalidateCredentials('discovery').catch(() => {})
          throw err
        }
        return state
      }

      // Check config hint for direct metadata URL
      const metadataUrl = this.serverConfig.oauth?.authServerMetadataUrl
      if (metadataUrl) {
        logMCPDebug(
          this.serverName,
          `Fetching metadata from configured URL: ${metadataUrl}`,
        )
        try {
          const metadata = await fetchAuthServerMetadata(
            this.serverName,
            this.serverConfig.url,
            metadataUrl,
            wrapAuthFetchWithHeaders(
              this.serverName,
              this.serverConfig,
              createAuthFetch({ allowLoopback: this.allowLoopback }),
              { allowLoopback: this.allowLoopback },
            ),
            undefined,
            this.serverConfig,
            { allowLoopback: this.allowLoopback },
          )
          if (metadata) {
            return {
              authorizationServerUrl: metadata.issuer,
              authorizationServerMetadata:
                metadata as OAuthDiscoveryState['authorizationServerMetadata'],
            }
          }
        } catch (error) {
          logMCPDebug(
            this.serverName,
            `Failed to fetch from configured metadata URL: ${errorMessage(error)}`,
          )
        }
      }

      return undefined
    })
  }

  async refreshAuthorization(
    refreshToken: string,
  ): Promise<OAuthTokensWithIssuer | undefined> {
    return this.runInProviderSession(() =>
      this._refreshAuthorizationImpl(refreshToken),
    )
  }

  private async _refreshAuthorizationImpl(
    refreshToken: string,
  ): Promise<OAuthTokensWithIssuer | undefined> {
    return withMcpRefreshLock(
      this.serverName,
      this.serverConfig,
      async serverKey => {
        // Re-read tokens after acquiring lock — another process may have refreshed
        clearKeychainCache()
        const storage = getSecureStorage()
        const data = storage.read()
        const tokenData = data?.mcpOAuth?.[serverKey]
        if (
          tokenData?.accessToken &&
          rejectedStoredTokens.get(serverKey) === tokenData.accessToken
        ) {
          return undefined
        }
        if (tokenData) {
          const expiresIn = (tokenData.expiresAt - Date.now()) / 1000
          if (expiresIn > this._unrefreshedTokens.marginSeconds(tokenData)) {
            logMCPDebug(
              this.serverName,
              `Another process already refreshed tokens (expires in ${Math.floor(expiresIn)}s)`,
            )
            return {
              access_token: tokenData.accessToken,
              refresh_token: tokenData.refreshToken,
              expires_in: expiresIn,
              scope: tokenData.scope,
              token_type: 'Bearer',
              issuer: tokenData.issuer,
            }
          }
          // Use the freshest refresh token from storage
          if (tokenData.refreshToken) {
            refreshToken = tokenData.refreshToken
          }
        }
        return await this._doRefresh(refreshToken)
      },
    )
  }

  /**
   * densable readConcurrentRefreshWinner — another process may have rotated
   * tokens while this refresh failed. Prefer those if access is still fresh
   * (null expiry or >margin remaining) OR if the stored refresh_token rotated
   * compared to `attemptedRefreshToken` (#202 multi-session race).
   */
  private async readConcurrentRefreshWinner(
    attemptedRefreshToken?: string,
  ): Promise<{
    tokenData: NonNullable<SecureStorageData['mcpOAuth']>[string] | undefined
    freshTokens: OAuthTokensWithIssuer | undefined
  }> {
    clearKeychainCache()
    const storage = getSecureStorage()
    const data = storage.read()
    const serverKey = getServerKey(this.serverName, this.serverConfig)
    const tokenData = data?.mcpOAuth?.[serverKey]
    if (
      tokenData?.accessToken &&
      rejectedStoredTokens.get(serverKey) === tokenData.accessToken
    ) {
      return { tokenData: undefined, freshTokens: undefined }
    }
    const expiresIn =
      tokenData?.expiresAt != null
        ? (tokenData.expiresAt - Date.now()) / 1000
        : undefined
    const refreshTokenRotatedByPeer =
      attemptedRefreshToken !== undefined &&
      Boolean(tokenData?.refreshToken) &&
      tokenData?.refreshToken !== attemptedRefreshToken &&
      (expiresIn == null || expiresIn > 0)
    if (
      tokenData?.accessToken &&
      (expiresIn == null ||
        expiresIn > this._unrefreshedTokens.marginSeconds(tokenData) ||
        refreshTokenRotatedByPeer)
    ) {
      logMCPDebug(
        this.serverName,
        refreshTokenRotatedByPeer
          ? `Another session rotated refresh token; adopting peer's fresh tokens`
          : `Another process landed fresh tokens; using those`,
      )
      return {
        tokenData,
        freshTokens: {
          access_token: tokenData.accessToken,
          refresh_token: tokenData.refreshToken,
          expires_in: expiresIn,
          scope: tokenData.scope,
          token_type: 'Bearer',
          issuer: tokenData.issuer,
        },
      }
    }
    return { tokenData, freshTokens: undefined }
  }

  private async _doRefresh(
    refreshToken: string,
  ): Promise<OAuthTokensWithIssuer | undefined> {
    const MAX_ATTEMPTS = 3

    const mcpServerBaseUrl = getLoggingSafeMcpBaseUrl(this.serverConfig)
    const emitRefreshEvent = (
      outcome: 'success' | 'failure',
      reason?: MCPRefreshFailureReason,
    ): void => {
      logEvent(
        outcome === 'success'
          ? 'tengu_mcp_oauth_refresh_success'
          : 'tengu_mcp_oauth_refresh_failure',
        {
          transportType: this.serverConfig
            .type as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          ...(mcpServerBaseUrl
            ? {
                mcpServerBaseUrl:
                  mcpServerBaseUrl as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              }
            : {}),
          ...(reason
            ? {
                reason:
                  reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              }
            : {}),
        },
      )
    }

    const refreshEra = this._signInEra
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      // densable `i` — client used for this refresh attempt; catch compares
      // storage clientId against this, not a re-read (concurrent re-register).
      let refreshClientInfo: OAuthClientInformation | undefined
      try {
        logMCPDebug(this.serverName, `Starting token refresh`)
        const authFetch = wrapAuthFetchWithHeaders(
          this.serverName,
          this.serverConfig,
          createAuthFetch({ allowLoopback: this.allowLoopback }),
          { allowLoopback: this.allowLoopback },
        )

        // Reuse cached metadata from the initial OAuth flow if available,
        // since metadata (token endpoint URL, etc.) is static per auth server.
        // Priority:
        // 1. In-memory cache (same-session refreshes)
        // 2. Persisted discovery state from initial auth (cross-session) —
        //    avoids re-running RFC 9728 discovery on every refresh.
        // 3. Full RFC 9728 → RFC 8414 re-discovery via fetchAuthServerMetadata.
        let metadata = this._metadata
        if (!metadata) {
          const cached = await this.discoveryState()
          if (cached?.authorizationServerMetadata) {
            logMCPDebug(
              this.serverName,
              `Using persisted auth server metadata for refresh`,
            )
            metadata = cached.authorizationServerMetadata
          } else if (
            typeof cached?.authorizationServerUrl === 'string' &&
            cached.authorizationServerUrl.length > 0
          ) {
            logMCPDebug(
              this.serverName,
              `Re-discovering metadata from persisted auth server URL: ${cached.authorizationServerUrl}`,
            )
            metadata = await discoverAuthorizationServerMetadata(
              cached.authorizationServerUrl,
              { fetchFn: authFetch, skipIssuerValidation: true },
            )
            if (metadata) {
              evaluateIssuerEchoPolicy({
                serverName: this.serverName,
                site: 'refresh_rediscovery',
                expectedIssuer: cached.authorizationServerUrl,
                receivedIssuer: metadata.issuer,
                serverConfig: this.serverConfig,
              })
            }
          }
        }
        if (!metadata) {
          metadata = await fetchAuthServerMetadata(
            this.serverName,
            this.serverConfig.url,
            this.serverConfig.oauth?.authServerMetadataUrl,
            authFetch,
            undefined,
            this.serverConfig,
            { allowLoopback: this.allowLoopback },
          )
        }
        if (!metadata) {
          logMCPDebug(this.serverName, `Failed to discover OAuth metadata`)
          emitRefreshEvent('failure', 'metadata_discovery_failed')
          return undefined
        }
        assertSafeOAuthMetadataEndpoints(metadata, {
          allowLoopback: this.allowLoopback,
        })
        // Cache for future refreshes
        this._metadata = metadata

        refreshClientInfo = await this.clientInformation()
        if (!refreshClientInfo) {
          logMCPDebug(this.serverName, `No client information available`)
          emitRefreshEvent('failure', 'no_client_info')
          return undefined
        }

        const newTokens = await sdkRefreshAuthorization(
          new URL(this.serverConfig.url),
          {
            metadata,
            clientInformation: refreshClientInfo,
            refreshToken,
            resource: new URL(this.serverConfig.url),
            fetchFn: authFetch,
          },
        )

        if (newTokens) {
          logMCPDebug(this.serverName, `Token refresh successful`)
          const key = getServerKey(this.serverName, this.serverConfig)
          const wasTransient = hasRecentTransientMcpRefreshFailure(key)
          clearTransientMcpRefreshFailure(key)
          const stampedTokens: OAuthTokensWithIssuer = {
            ...newTokens,
            ...(metadata.issuer ? { issuer: metadata.issuer } : {}),
          }
          await this.saveTokens(stampedTokens, undefined, {
            signInEra: refreshEra,
          })
          emitRefreshEvent('success')
          if (wasTransient) {
            emitMcpAuthRecovered(this.serverName, this.serverConfig)
          }
          return stampedTokens
        }

        logMCPDebug(this.serverName, `Token refresh returned no tokens`)
        emitRefreshEvent('failure', 'no_tokens_returned')
        return undefined
      } catch (error) {
        if (error instanceof IssuerEchoCrossOriginError) {
          logMCPDebug(
            this.serverName,
            `Token refresh denied by issuer-echo policy: ${errorMessage(error)}`,
          )
          emitRefreshEvent('failure', 'issuer_echo_denied')
          return undefined
        }
        // Invalid grant means the refresh token itself is invalid/revoked/expired.
        // densable 2.1.216: on permanent clear → t7r.emit(serverName) for UI reauth.
        const refreshErrCode = oauthErrorCodeOf(error)
        if (
          error instanceof OAuthError &&
          refreshErrCode === OAuthErrorCode.InvalidGrant
        ) {
          logMCPDebug(
            this.serverName,
            `Token refresh failed with invalid_grant: ${error.message}`,
          )
          const { freshTokens } =
            await this.readConcurrentRefreshWinner(refreshToken)
          if (freshTokens) {
            return freshTokens
          }
          logMCPDebug(
            this.serverName,
            `No valid tokens in storage, clearing stored tokens`,
          )
          await this.invalidateCredentials('tokens')
          emitRefreshEvent('failure', 'invalid_grant')
          emitMcpNeedsReauth(this.serverName)
          return undefined
        }

        // densable: invalid_client / unauthorized_client → clear all + reauth
        if (
          error instanceof OAuthError &&
          (refreshErrCode === OAuthErrorCode.InvalidClient ||
            refreshErrCode === OAuthErrorCode.UnauthorizedClient)
        ) {
          logMCPDebug(
            this.serverName,
            `Token refresh failed: DCR client expired or invalid; clearing stored client registration`,
          )
          const { tokenData, freshTokens } =
            await this.readConcurrentRefreshWinner()
          if (freshTokens) {
            return freshTokens
          }
          if (
            tokenData?.clientId &&
            refreshClientInfo &&
            tokenData.clientId !== refreshClientInfo.client_id
          ) {
            logMCPDebug(
              this.serverName,
              `Another process re-registered client; preserving`,
            )
            emitRefreshEvent('failure', 'concurrent_reregister')
            return undefined
          }
          const reason: MCPRefreshFailureReason =
            refreshErrCode === OAuthErrorCode.UnauthorizedClient
              ? 'unauthorized_client'
              : 'invalid_client'
          emitRefreshEvent('failure', reason)
          await this.invalidateCredentials('all')
          emitMcpNeedsReauth(this.serverName)
          return undefined
        }

        // Retry on timeouts or transient server errors (v2 OAuthErrorCode).
        // Official 2.1.325 #2304: treat non-permanent OAuthError codes
        // (`!PERMANENT_OAUTH_REFRESH_ERROR_CODES.has(code)`) as transient too.
        const isTimeoutError =
          error instanceof Error &&
          /timeout|timed out|etimedout|econnreset/i.test(error.message)
        const isTransientServerError =
          error instanceof OAuthError &&
          (refreshErrCode === OAuthErrorCode.ServerError ||
            refreshErrCode === OAuthErrorCode.TemporarilyUnavailable ||
            refreshErrCode === OAuthErrorCode.TooManyRequests ||
            (refreshErrCode !== undefined &&
              !PERMANENT_OAUTH_REFRESH_ERROR_CODES.has(refreshErrCode)))
        const isRetryable = isTimeoutError || isTransientServerError

        if (!isRetryable || attempt >= MAX_ATTEMPTS) {
          logMCPDebug(
            this.serverName,
            `Token refresh failed: ${errorMessage(error)}`,
          )
          if (isRetryable) {
            markTransientMcpRefreshFailure(
              getServerKey(this.serverName, this.serverConfig),
            )
          }
          emitRefreshEvent(
            'failure',
            isRetryable ? 'transient_retries_exhausted' : 'request_failed',
          )
          return undefined
        }

        const delayMs = 1000 * 2 ** (attempt - 1) // 1s, 2s, 4s
        logMCPDebug(
          this.serverName,
          `Token refresh failed, retrying in ${delayMs}ms (attempt ${attempt}/${MAX_ATTEMPTS})`,
        )
        await sleep(delayMs)
      }
    }

    return undefined
  }
}

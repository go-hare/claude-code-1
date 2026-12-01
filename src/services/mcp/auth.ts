/**
 * MCP OAuth facade & backwards-compatible re-export barrel.
 *
 * Implementation lives in cohesive, strictly acyclic submodules under
 * `src/services/mcp/auth/*.ts`. External callers may continue importing
 * from `src/services/mcp/auth.js` with 100% API compatibility.
 */

export {
  clearMcpClientConfig,
  clearMcpOAuthStubIfTokenless,
  clearServerTokensFromLocalStorage,
  getMcpClientConfig,
  hasMcpDiscoveryButNoToken,
  readClientSecret,
  readMcpCredentialStore,
  resetCredentialStoreStrictProbeState,
  saveMcpClientSecret,
  serverHasStoredRefreshToken,
} from './auth/credentialStore.js'
export {
  AuthenticationCancelledError,
  getServerKey,
  hasStaticAuthHeader,
  IssuerEchoCrossOriginError,
  isEntraLoginUrl,
  maybeAppendOfflineAccess,
  McpClientRegistrationDeferredError,
  McpCredentialStoreUnavailableError,
  type McpOAuthTokenSnapshot,
  parseWwwAuthenticateBearer,
} from './auth/errorsAndKeys.js'
export {
  createAuthFetch,
  evaluateIssuerEchoPolicy,
  getAuthConfiguredHeadersForUrl,
  issuersMatchSep2352,
  validateSep2352Issuer,
  wrapAuthFetchWithHeaders,
  wrapFetchWithOAuthRedirectGuard,
} from './auth/fetchAndDiscovery.js'
export {
  clearTransientMcpRefreshFailure,
  dialedWithoutOAuth,
  dialWithSignedOutFallback,
  emitMcpAuthRecovered,
  getActiveOAuthPromise,
  getOAuthCallbackState,
  getOAuthCallbackSubmitter,
  hasRecentTransientMcpRefreshFailure,
  markStoredTokenRejectedForRedial,
  markTransientMcpRefreshFailure,
  rejectedStoredTokens,
  setActiveOAuthPromise,
  subscribeMcpAuthRecovered,
} from './auth/hostState.js'
export { performMCPOAuthFlow } from './auth/oauthFlow.js'
export {
  ClaudeAuthProvider,
  wrapFetchWithStepUpDetection,
} from './auth/provider.js'
export {
  type McpRevocationFetchOptions,
  revokeReplacedMcpTokens,
  revokeReplacedServerTokens,
  revokeServerTokens,
  snapshotMcpOAuthTokens,
  snapshotServerTokens,
} from './auth/revocation.js'

/**
 * Re-export barrel for Design OAuth helpers and flow.
 * Implementation lives in `src/services/oauth/designOauthCore.ts`.
 */
export {
  type ClaudeAiOauthTokens,
  DESIGN_OAUTH_SCOPES,
  type DesignLoginIqtResult,
  type DesignOauthSlot,
  designLoginFailureMessage,
  designOAuthClientId,
  formatRevokeUnconfirmedMessage,
  getManualRevokeSettingsUrl,
  grantDesignOauthSlot,
  isAnthropicRequestId,
  isDesignLoginAvailable,
  isDesignLoginRemote,
  isDesignOAuthClientConfigured,
  type OAuthRevokeOutcome,
  readClaudeAiOauthFromCredentials,
  readDesignOauth,
  resetDesignOauthForTests,
  revokeOAuthRefreshToken,
  revokeOAuthRefreshTokenWithRetry,
  revokeOAuthRefreshTokenWithStatus,
  runDesignOAuthFlow,
  writeDesignOauth,
} from '../../services/oauth/designOauthCore.js'

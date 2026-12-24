import { CLAUDE_AI_PROFILE_SCOPE } from 'src/constants/oauth.js'
import { getAPIProvider } from 'src/utils/model/providers.js'
import { descriptorAnnouncementConsumed } from '../../bootstrap/state.js'
import {
  getMockSubscriptionType,
  shouldUseMockSubscription,
} from '../../services/mockRateLimits.js'
import type {
  OAuthTokens,
  SubscriptionType,
} from '../../services/oauth/types.js'
import { getOAuthTokenFromFileDescriptor } from '../authFileDescriptor.js'
import {
  type DispatcherAccount,
  rateLimitTierFromTokenOrDispatcher,
  subscriptionFromTokenOrDispatcher,
} from '../bgDispatcherAccount.js'
import type { AccountInfo } from '../config/schema.js'
import { getGlobalConfig, readGlobalConfigFromDisk } from '../config/storage.js'
import { logForDebugging } from '../debug.js'
import { isBareMode, isEnvTruthy } from '../envUtils.js'
import { getSettings_DEPRECATED } from '../settings/settings.js'
import {
  getAnthropicApiKeyWithSource,
  getConfiguredApiKeyHelper,
  hasAnthropicApiKeyAuth,
} from './apiKey.js'
import { getClaudeAIOAuthTokens } from './oauthTokens.js'
import {
  type ApiKeySource,
  isManagedOAuthContext,
  shouldUseClaudeAIAuth,
} from './shared.js'

import {
  isUseBedrockEnvEnabled,
  isUseVertexEnvEnabled,
  isUseFoundryEnvEnabled,
  isUseOpenAIEnvEnabled,
  isUseGeminiEnvEnabled,
  isUseGrokEnvEnabled,
  resolveApiKeyFileDescriptor,
} from '../residualFinalEnvGates.js'
/**
 * Whether a non-Anthropic provider is configured, using the same precedence as
 * `getAPIProvider()`: the cloud `CLAUDE_CODE_USE_*` flags outrank `modelType`,
 * an explicit third-party `modelType` pins, and the OpenAI-style flags rank
 * *below* `modelType === 'anthropic'`.
 *
 * That last rule is the load-bearing one. `/login` writes
 * `CLAUDE_CODE_USE_OPENAI` / `OPENAI_BASE_URL` into `settings.env`, which
 * `applyConfigEnvironmentVariables()` merges into `process.env`, and a later
 * Anthropic login only flips `modelType` — so treating that residue as
 * third-party would disable Anthropic auth for someone who is logged into
 * Anthropic.
 */
export function isThirdPartyProviderConfigured(
  settings: { modelType?: string },
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  let useBedrock = isEnvTruthy(env.CLAUDE_CODE_USE_BEDROCK)
  let useVertex = isEnvTruthy(env.CLAUDE_CODE_USE_VERTEX)
  let useFoundry = isEnvTruthy(env.CLAUDE_CODE_USE_FOUNDRY)
  let useOpenAI = isEnvTruthy(env.CLAUDE_CODE_USE_OPENAI)
  let useGemini = isEnvTruthy(env.CLAUDE_CODE_USE_GEMINI)
  let useGrok = isEnvTruthy(env.CLAUDE_CODE_USE_GROK)
  useBedrock = isUseBedrockEnvEnabled(env)
  useVertex = isUseVertexEnvEnabled(env)
  useFoundry = isUseFoundryEnvEnabled(env)
  useOpenAI = isUseOpenAIEnvEnabled(env)
  useGemini = isUseGeminiEnvEnabled(env)
  useGrok = isUseGrokEnvEnabled(env)

  const pinnedToThirdPartyModel =
    settings.modelType === 'openai' ||
    settings.modelType === 'gemini' ||
    settings.modelType === 'grok'
  // gemini and grok default their base URL, so `CLAUDE_CODE_USE_*` alone is a
  // complete config — `*_BASE_URL` cannot be the only signal, or a working 3P
  // user is routed into Anthropic OAuth and the onboarding preflight, which
  // exits on failure.
  const thirdPartyEnv =
    useOpenAI ||
    useGemini ||
    useGrok ||
    !!env.OPENAI_BASE_URL ||
    !!env.GEMINI_BASE_URL ||
    !!env.GROK_BASE_URL

  return (
    useBedrock ||
    useVertex ||
    useFoundry ||
    pinnedToThirdPartyModel ||
    (settings.modelType !== 'anthropic' && thirdPartyEnv)
  )
}

/** Whether we are supporting direct 1P auth. */
// this code is closely related to getAuthTokenSource
export function isAnthropicAuthEnabled(): boolean {
  // --bare: API-key-only, never OAuth.
  if (isBareMode()) return false

  // `claude ssh` remote: ANTHROPIC_UNIX_SOCKET tunnels API calls through a
  // local auth-injecting proxy. The launcher sets CLAUDE_CODE_OAUTH_TOKEN as a
  // placeholder iff the local side is a subscriber (so the remote includes the
  // oauth-2025 beta header to match what the proxy will inject). The remote's
  // ~/.claude settings (apiKeyHelper, settings.env.ANTHROPIC_API_KEY) MUST NOT
  // flip this — they'd cause a header mismatch with the proxy and a bogus
  // "invalid x-api-key" from the API. See src/ssh/sshAuthProxy.ts.
  if (process.env.ANTHROPIC_UNIX_SOCKET) {
    return !!process.env.CLAUDE_CODE_OAUTH_TOKEN
  }

  const settings = getSettings_DEPRECATED() || {}
  const is3P = isThirdPartyProviderConfigured({
    modelType:
      typeof settings.modelType === 'string' ? settings.modelType : undefined,
  })
  const apiKeyHelper = settings.apiKeyHelper
  // Official API_KEY_FILE_DESCRIPTOR densable.
  let apiKeyFileDescriptor: string | null = resolveApiKeyFileDescriptor()
  const hasExternalAuthToken =
    process.env.ANTHROPIC_AUTH_TOKEN || apiKeyHelper || apiKeyFileDescriptor

  // Check if API key is from an external source (not managed by /login)
  const { source: apiKeySource } = getAnthropicApiKeyWithSource({
    skipRetrievingKeyFromApiKeyHelper: true,
  })
  const hasExternalApiKey =
    apiKeySource === 'ANTHROPIC_API_KEY' || apiKeySource === 'apiKeyHelper'

  // Disable Anthropic auth if:
  // 1. Using 3rd party services (Bedrock/Vertex/Foundry)
  // 2. User has an external API key (regardless of proxy configuration)
  // 3. User has an external auth token (regardless of proxy configuration)
  // this may cause issues if users have complex proxy / gateway "client-side creds" auth scenarios,
  // e.g. if they want to set X-Api-Key to a gateway key but use Anthropic OAuth for the Authorization
  // if we get reports of that, we should probably add an env var to force OAuth enablement
  const shouldDisableAuth =
    is3P ||
    (hasExternalAuthToken && !isManagedOAuthContext()) ||
    (hasExternalApiKey && !isManagedOAuthContext())

  return !shouldDisableAuth
}

/** Where the auth token is being sourced from, if any. */
// this code is closely related to isAnthropicAuthEnabled
export function getAuthTokenSource() {
  // --bare: API-key-only. apiKeyHelper (from --settings) is the only
  // bearer-token-shaped source allowed. OAuth env vars, FD tokens, and
  // keychain are ignored.
  if (isBareMode()) {
    if (getConfiguredApiKeyHelper()) {
      return { source: 'apiKeyHelper' as const, hasToken: true }
    }
    return { source: 'none' as const, hasToken: false }
  }

  if (process.env.ANTHROPIC_AUTH_TOKEN && !isManagedOAuthContext()) {
    return { source: 'ANTHROPIC_AUTH_TOKEN' as const, hasToken: true }
  }

  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return { source: 'CLAUDE_CODE_OAUTH_TOKEN' as const, hasToken: true }
  }

  // Check for OAuth token from file descriptor (or its CCR disk fallback)
  const oauthTokenFromFd = getOAuthTokenFromFileDescriptor()
  if (oauthTokenFromFd) {
    // densable `s4`: trimmed FD env, or a consumed descriptor announcement.
    // Disk fallback (pipe FD not inherited) stays CCR_OAUTH_TOKEN_FILE.
    const fromFileDescriptor =
      (process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR?.trim() ?? '') !==
        '' ||
      descriptorAnnouncementConsumed('CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR')
    if (fromFileDescriptor) {
      return {
        source: 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR' as const,
        hasToken: true,
      }
    }
    return {
      source: 'CCR_OAUTH_TOKEN_FILE' as const,
      hasToken: true,
    }
  }

  // Check if apiKeyHelper is configured without executing it
  // This prevents security issues where arbitrary code could execute before trust is established
  const apiKeyHelper = getConfiguredApiKeyHelper()
  if (apiKeyHelper && !isManagedOAuthContext()) {
    return { source: 'apiKeyHelper' as const, hasToken: true }
  }

  const oauthTokens = getClaudeAIOAuthTokens()
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { isProfileAuthActive, readProfileUserOauthAccessToken } =
    require('../anthropicProfile.js') as typeof import('../anthropicProfile.js')
  if (
    isProfileAuthActive({
      storedClaudeAiLogin: Boolean(oauthTokens?.accessToken),
    })
  ) {
    try {
      const profile = readProfileUserOauthAccessToken()
      if (profile?.token) {
        return { source: 'anthropic-profile' as const, hasToken: true }
      }
    } catch {
      // oRr/DUr is handled on the API client path, not status/source probes
    }
  }

  if (shouldUseClaudeAIAuth(oauthTokens?.scopes) && oauthTokens?.accessToken) {
    return { source: 'claude.ai' as const, hasToken: true }
  }

  return { source: 'none' as const, hasToken: false }
}

/**
 * Official 2.1.319 `GEs(profile)` (#1712 / #1713):
 * Format the organization name from an `ant auth login` profile as
 * `<org> (Claude Console)` (or `"your Claude Console organization"` if absent
 * or lacking alphanumeric characters).
 */
export function formatAntProfileOrganizationLabel(
  profile: { organizationName?: string | null } | null | undefined,
): string {
  const raw =
    typeof profile?.organizationName === 'string'
      ? profile.organizationName
          .replace(/[\u00B7\u26A0]|:\/\//g, ' ')
          .trim()
          .slice(0, 60)
          .replace(/[\u00B7\u26A0]|:\/\//g, ' ')
          .trim()
      : ''
  return /[\p{L}\p{N}]/u.test(raw)
    ? `${raw} (Claude Console)`
    : 'your Claude Console organization'
}

type ActiveConsoleFallbackCredential =
  | { kind: 'login_key' }
  | { kind: 'ant_profile'; organization: string }
  | null

/**
 * Official 2.1.319 (#1712 / #1713): detect whether Claude Code is currently
 * using a saved `/login` managed key or an `ant auth login` Console profile
 * (e.g. after a `claude.ai` subscription sign-in ended or at startup).
 */
export function detectActiveConsoleFallbackCredential(): ActiveConsoleFallbackCredential {
  try {
    // Official 2.1.323 (#2003): custom X-Api-Key header in ANTHROPIC_CUSTOM_HEADERS
    // supersedes ant auth login / Console fallback billing notices.
    const rawCustomHeaders = process.env.ANTHROPIC_CUSTOM_HEADERS
    if (rawCustomHeaders) {
      for (const line of rawCustomHeaders.split(/\r?\n/)) {
        const colon = line.indexOf(':')
        if (colon <= 0) continue
        const name = line.slice(0, colon).trim().toLowerCase()
        const value = line.slice(colon + 1).trim()
        if (name === 'x-api-key' && value.length > 0) {
          return null
        }
      }
    }
    const { source } = getAnthropicApiKeyWithSource({
      skipRetrievingKeyFromApiKeyHelper: true,
    })
    if (source !== 'none') {
      return source === '/login managed key' ? { kind: 'login_key' } : null
    }
    const { getActiveAnthropicProfileMetadata, isProfileAuthActive } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../anthropicProfile.js') as typeof import('../anthropicProfile.js') & {
        getActiveAnthropicProfileMetadata?: () => {
          createdBy?: string
          organizationName?: string
        } | null
      }
    if (
      !isProfileAuthActive({
        storedClaudeAiLogin: Boolean(getClaudeAIOAuthTokens()?.accessToken),
      })
    ) {
      return null
    }
    const meta = getActiveAnthropicProfileMetadata?.()
    if (meta?.createdBy === 'claude-code') {
      return null
    }
    return {
      kind: 'ant_profile',
      organization: formatAntProfileOrganizationLabel(meta),
    }
  } catch (err) {
    logForDebugging(
      `Could not tell which saved credential is in use: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'error' },
    )
    return null
  }
}

/**
 * Official 2.1.319 (#1712): warning text when a `claude.ai` login ends and
 * Claude Code continues on the sign-in from `ant auth login`, billing usage
 * to the Claude Console organization.
 */
export function formatAntProfileFallbackWarning(
  organizationLabel: string,
): string {
  return `Your claude.ai login ended; continuing on the sign-in from \`ant auth login\`, which bills usage to ${organizationLabel}. Run /login to sign back in to claude.ai.`
}

export function isClaudeAISubscriber(): boolean {
  if (!isAnthropicAuthEnabled()) {
    return false
  }

  return shouldUseClaudeAIAuth(getClaudeAIOAuthTokens()?.scopes)
}

/**
 * Check if the current OAuth token has the user:profile scope.
 *
 * Real /login tokens always include this scope. Env-var and file-descriptor
 * tokens (service keys) hardcode scopes to ['user:inference'] only. Use this
 * to gate calls to profile-scoped endpoints so service key sessions don't
 * generate 403 storms against /api/oauth/profile, bootstrap, etc.
 */
export function hasProfileScope(): boolean {
  return (
    getClaudeAIOAuthTokens()?.scopes?.includes(CLAUDE_AI_PROFILE_SCOPE) ?? false
  )
}

/**
 * densable 2.1.216 pure form of `JKn` scope set accepted by
 * `/api/oauth/validate` for Claude-in-Chrome bridge.
 * Accepts user:profile (WCe) | user:office | user:ccr_inference.
 * Env-var / setup-token sessions default to user:inference only → false.
 */
export function oauthScopesAcceptedByValidate(
  scopes: string[] | null | undefined,
): boolean {
  return (
    Array.isArray(scopes) &&
    (scopes.includes(CLAUDE_AI_PROFILE_SCOPE) ||
      scopes.includes('user:office') ||
      scopes.includes('user:ccr_inference'))
  )
}

/**
 * densable `JKn()` — token scopes accepted by Chrome oauth validate.
 * Gate Chrome enable (`yhn`) so missing-scope sessions never wire MCP and
 * 403-reconnect-loop.
 */
export function hasOauthValidateAcceptedScope(): boolean {
  return oauthScopesAcceptedByValidate(getClaudeAIOAuthTokens()?.scopes)
}

export function is1PApiCustomer(): boolean {
  // 1P API customers are users who are NOT:
  // 1. Claude.ai subscribers (Max, Pro, Enterprise, Team)
  // 2. Vertex AI users
  // 3. AWS Bedrock users
  // 4. Foundry users

  // Exclude Vertex, Bedrock, and Foundry customers
  // Official USE_* densables.
  let useBedrock1P = isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK)
  let useVertex1P = isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX)
  let useFoundry1P = isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY)
  useBedrock1P = isUseBedrockEnvEnabled()
  useVertex1P = isUseVertexEnvEnabled()
  useFoundry1P = isUseFoundryEnvEnabled()
  if (useBedrock1P || useVertex1P || useFoundry1P) {
    return false
  }

  // Exclude Claude.ai subscribers
  if (isClaudeAISubscriber()) {
    return false
  }

  // Everyone else is an API customer (OAuth API customers, direct API key users, etc.)
  return true
}

/**
 * Gets OAuth account information when Anthropic auth is enabled.
 * Returns undefined when using external API keys or third-party services.
 */
export function getOauthAccountInfo(): AccountInfo | undefined {
  return isAnthropicAuthEnabled() ? getGlobalConfig().oauthAccount : undefined
}

/**
 * densable We / Y — oauthAccount from disk (not getGlobalConfig cache).
 * Used by initReplBridge Jn and env-handoff owner checks.
 */
export function getOauthAccountInfoFromDisk(): AccountInfo | undefined {
  if (!isAnthropicAuthEnabled()) return undefined
  return readGlobalConfigFromDisk()?.oauthAccount
}

/**
 * densable 2.1.248 DN — extra-usage / usage-credits billing allowlist.
 * Gold 1:1; do not invent types beyond this set.
 */
export const OVERAGE_PROVISIONING_BILLING_TYPES = new Set([
  'stripe_subscription',
  'stripe_subscription_contracted',
  'stripe_subscription_enterprise_self_serve',
  'aws_marketplace',
  'c4e_consumption_trial',
  'apple_subscription',
  'google_play_subscription',
])

/**
 * densable 2.1.248 Zur:
 *   let e = In()?.billingType
 *   if (!St() || !e) return false
 *   return DN.has(e)
 */
export function isOverageProvisioningAllowed(): boolean {
  const billingType = getOauthAccountInfo()?.billingType
  if (!isClaudeAISubscriber() || !billingType) {
    return false
  }
  return OVERAGE_PROVISIONING_BILLING_TYPES.has(billingType)
}

export function getSubscriptionType(): SubscriptionType | null {
  // Check for mock subscription type first (ANT-only testing)
  if (shouldUseMockSubscription()) {
    return getMockSubscriptionType()
  }

  if (!isAnthropicAuthEnabled()) {
    return null
  }
  const oauthTokens = getClaudeAIOAuthTokens()
  if (!oauthTokens) {
    return null
  }

  return subscriptionFromTokenOrDispatcher(
    oauthTokens.subscriptionType,
    process.env,
    canTrustOauthSubscriptionFields(),
  )
}

export function isMaxSubscriber(): boolean {
  return getSubscriptionType() === 'max'
}

export function isTeamSubscriber(): boolean {
  return getSubscriptionType() === 'team'
}

export function isTeamPremiumSubscriber(): boolean {
  return (
    getSubscriptionType() === 'team' &&
    getRateLimitTier() === 'default_claude_max_5x'
  )
}

export function isEnterpriseSubscriber(): boolean {
  return getSubscriptionType() === 'enterprise'
}

export function isProSubscriber(): boolean {
  return getSubscriptionType() === 'pro'
}

export function getRateLimitTier(): string | null {
  if (!isAnthropicAuthEnabled()) {
    return null
  }
  const oauthTokens = getClaudeAIOAuthTokens()
  if (!oauthTokens) {
    return null
  }

  return rateLimitTierFromTokenOrDispatcher(
    oauthTokens.rateLimitTier,
    process.env,
    canTrustOauthSubscriptionFields(),
  )
}

/**
 * densable Yp — dispatcher env and awn token fields are trusted only for
 * first-party subscriber oauth, not 3P / env token / bare / env API key.
 * ko = isUsing3PServices; Cc = isBareMode; D7 = hasAnthropicApiKeyAuth;
 * M7 = isClaudeAISubscriber.
 */
export function canTrustOauthSubscriptionFields(): boolean {
  if (
    isUsing3PServices() ||
    process.env.CLAUDE_CODE_OAUTH_TOKEN ||
    isBareMode()
  ) {
    return false
  }
  return !(hasAnthropicApiKeyAuth() && !isClaudeAISubscriber())
}

/**
 * densable awn — token subscription/tier only when wl() and Yp().
 * wl = isAnthropicAuthEnabled; Xt = getClaudeAIOAuthTokens.
 * urr(awn()) is left on the spawn caller (not in this leftover's edit list).
 */
export function getDispatcherAccountFromOauthToken(): DispatcherAccount {
  if (!isAnthropicAuthEnabled()) {
    return { subscriptionType: null, rateLimitTier: null }
  }
  const token = getClaudeAIOAuthTokens()
  if (!token || !canTrustOauthSubscriptionFields()) {
    return { subscriptionType: null, rateLimitTier: null }
  }
  return {
    subscriptionType: token.subscriptionType ?? null,
    rateLimitTier: token.rateLimitTier ?? null,
  }
}

export function getSubscriptionName(): string {
  const subscriptionType = getSubscriptionType()

  switch (subscriptionType) {
    case 'enterprise':
      return 'Claude Enterprise'
    case 'team':
      return 'Claude Team'
    case 'max':
      return 'Claude Max'
    case 'pro':
      return 'Claude Pro'
    default:
      return 'Claude API'
  }
}

/**
 * Check if using third-party services (non-Anthropic providers).
 *
 * This function gates several behaviours that should only apply when the user
 * is NOT calling the first-party Anthropic API directly:
 *  - auth status display (authStatus handler)
 *  - command visibility (login/logout shown for non-3P)
 *  - command availability checks (meetsAvailabilityRequirement)
 *
 * KEEP IN SYNC with providers.ts — when a new CLAUDE_CODE_USE_* env var is
 * added to getAPIProvider(), the corresponding check MUST be added here.
 * Providers whose selection is controlled purely via settings.modelType
 * (rather than env vars) are NOT covered by this function and may need
 * separate handling in the call sites above.
 */
export function isUsing3PServices(): boolean {
  // Official USE_* densables — keep in sync with providers.ts getAPIProvider.
  let useBedrock = isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK)
  let useVertex = isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX)
  let useFoundry = isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY)
  let useOpenAI = isEnvTruthy(process.env.CLAUDE_CODE_USE_OPENAI)
  let useGemini = isEnvTruthy(process.env.CLAUDE_CODE_USE_GEMINI)
  let useGrok = isEnvTruthy(process.env.CLAUDE_CODE_USE_GROK)
  useBedrock = isUseBedrockEnvEnabled()
  useVertex = isUseVertexEnvEnabled()
  useFoundry = isUseFoundryEnvEnabled()
  useOpenAI = isUseOpenAIEnvEnabled()
  useGemini = isUseGeminiEnvEnabled()
  useGrok = isUseGrokEnvEnabled()
  return !!(
    useBedrock ||
    useVertex ||
    useFoundry ||
    useOpenAI ||
    useGemini ||
    useGrok
  )
}

function isConsumerPlan(plan: SubscriptionType): plan is 'max' | 'pro' {
  return plan === 'max' || plan === 'pro'
}

export function isConsumerSubscriber(): boolean {
  const subscriptionType = getSubscriptionType()
  return (
    isClaudeAISubscriber() &&
    subscriptionType !== null &&
    isConsumerPlan(subscriptionType)
  )
}

type UserAccountInfo = {
  subscription?: string
  tokenSource?: string
  apiKeySource?: ApiKeySource
  organization?: string
  email?: string
}

export function getAccountInformation() {
  const apiProvider = getAPIProvider()
  // Only provide account info for first-party Anthropic API
  if (apiProvider !== 'firstParty') {
    return undefined
  }
  const { source: authTokenSource } = getAuthTokenSource()
  const accountInfo: UserAccountInfo = {}
  if (
    authTokenSource === 'CLAUDE_CODE_OAUTH_TOKEN' ||
    authTokenSource === 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR'
  ) {
    accountInfo.tokenSource = authTokenSource
  } else if (isClaudeAISubscriber()) {
    accountInfo.subscription = getSubscriptionName()
  } else {
    accountInfo.tokenSource = authTokenSource
  }
  const { key: apiKey, source: apiKeySource } = getAnthropicApiKeyWithSource()
  if (apiKey) {
    accountInfo.apiKeySource = apiKeySource
  }

  // 如果我们依赖外部 API 密钥或认证令牌，则不知道组织
  if (
    authTokenSource === 'claude.ai' ||
    apiKeySource === '/login managed key'
  ) {
    // 从 OAuth 账户信息获取组织名称
    const orgName = getOauthAccountInfo()?.organizationName
    if (orgName) {
      accountInfo.organization = orgName
    }
  }
  const email = getOauthAccountInfo()?.emailAddress
  if (
    (authTokenSource === 'claude.ai' ||
      apiKeySource === '/login managed key') &&
    email
  ) {
    accountInfo.email = email
  }
  return accountInfo
}

/**
 * Official `Bar` / `osr` (#1618): compute login credential expiration date and
 * `credential_expires_at` field from stored OAuth refreshTokenExpiresAt.
 */
const LOGIN_EXPIRATION_DRIFT_GRACE_MS = 3 * 24 * 60 * 60 * 1000

export function getLoginExpirationDate(): Date | null {
  if (getAPIProvider() !== 'firstParty' || !isAnthropicAuthEnabled()) {
    return null
  }
  const tokens = getClaudeAIOAuthTokens()
  if (
    !tokens?.refreshToken ||
    typeof tokens.refreshTokenExpiresAt !== 'number' ||
    !Number.isFinite(tokens.refreshTokenExpiresAt) ||
    tokens.refreshTokenExpiresAt <= 0
  ) {
    return null
  }
  if (
    typeof tokens.expiresAt === 'number' &&
    tokens.expiresAt >
      tokens.refreshTokenExpiresAt + LOGIN_EXPIRATION_DRIFT_GRACE_MS
  ) {
    return null
  }
  return new Date(tokens.refreshTokenExpiresAt)
}

export function getCredentialExpiresAtField(): {
  credential_expires_at?: string
} {
  const expires = getLoginExpirationDate()
  return expires === null
    ? {}
    : { credential_expires_at: expires.toISOString() }
}

const PRO_MAX_STARTUP_CACHE_GRACE_HOURS = 1
const MAX_CLOCK_SKEW_MS = 600_000

/**
 * Official `Ejo` (#1274): extract `subscriptionTypeVerifiedAt` when the
 * stored subscription type came from a profile fetch.
 */
export function getSubscriptionTypeVerifiedAt(
  tokens: OAuthTokens | null | undefined,
): number | null | undefined {
  if (!tokens || tokens.subscriptionTypeSource !== 'profile') {
    return undefined
  }
  return typeof tokens.subscriptionTypeVerifiedAt === 'number'
    ? tokens.subscriptionTypeVerifiedAt
    : null
}

/**
 * Official `Gjo` / `u3r` (#1274): keep a profile-verified subscription tier
 * while within `graceTtlHours` (default 1 hour for Pro/Max startup skip).
 */
export function resolveGracefulSubscriptionType(
  tier: string | null,
  verifiedAtMs: number | null | undefined,
  graceTtlHours: number = PRO_MAX_STARTUP_CACHE_GRACE_HOURS,
  nowMs: number = Date.now(),
): string | null {
  if (tier === null || verifiedAtMs === undefined) {
    return tier
  }
  if (verifiedAtMs === null) {
    return null
  }
  return verifiedAtMs - nowMs <= MAX_CLOCK_SKEW_MS &&
    nowMs - verifiedAtMs <= graceTtlHours * 3_600_000
    ? tier
    : null
}

/**
 * Official #1274: Pro/Max accounts skip the two startup policy/settings
 * network fetches when their subscription tier is freshly verified (within
 * 1 hour) or stamped at sign-in.
 */
export function shouldSkipPolicyLimitsForProMaxStartup(
  tokens: OAuthTokens | null | undefined = getClaudeAIOAuthTokens(),
  graceTtlHours: number = PRO_MAX_STARTUP_CACHE_GRACE_HOURS,
  nowMs: number = Date.now(),
): boolean {
  if (!tokens?.accessToken) {
    return false
  }
  const effectiveTier = resolveGracefulSubscriptionType(
    tokens.subscriptionType ?? null,
    getSubscriptionTypeVerifiedAt(tokens),
    graceTtlHours,
    nowMs,
  )
  return effectiveTier === 'pro' || effectiveTier === 'max'
}

/**
 * Official 2.1.336 (#154 `P3i`, `chunk-3rwn4pz9.js@2970`):
 * Standard notice describing an Enterprise Admin Console org sign-in.
 */
export const ENTERPRISE_ADMIN_CONSOLE_SIGN_IN_NOTICE =
  "Signed in to the organization that your administrators manage in Anthropic's Enterprise Admin Console. This is an organization sign-in, not a claude.ai login."

let enterpriseAdminConsoleSignInOverrideForTesting: boolean | undefined

export function setEnterpriseAdminConsoleSignInForTesting(
  value: boolean | undefined,
): void {
  enterpriseAdminConsoleSignInOverrideForTesting = value
}

/**
 * Official 2.1.336 (#154 `iCe()`, `chunk-0tke9r7c.js@402368`):
 * Returns true when the current session is signed into an organization managed
 * in Anthropic's Enterprise Admin Console (hybrid / org gateway / Bedrock proxy
 * IdP sign-in) rather than a consumer claude.ai login.
 */
export function isEnterpriseAdminConsoleSignIn(): boolean {
  if (enterpriseAdminConsoleSignInOverrideForTesting !== undefined) {
    return enterpriseAdminConsoleSignInOverrideForTesting
  }
  if (
    process.env.CLAUDE_CODE_ENTERPRISE_ADMIN_CONSOLE_SIGN_IN === '1' ||
    process.env.CLAUDE_CODE_ENTERPRISE_ADMIN_CONSOLE_SIGN_IN === 'true'
  ) {
    return true
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getActiveGatewayIdpSession } =
      require('../../services/oauth/gatewayIdp.js') as typeof import('../../services/oauth/gatewayIdp.js')
    if (
      getActiveGatewayIdpSession('firstParty') !== undefined ||
      getActiveGatewayIdpSession('bedrock') !== undefined
    ) {
      return true
    }
  } catch {
    // Optional module
  }
  return false
}

/** Official 2.1.347 (#521): Warn in the last 7 days before an Enterprise Admin Console sign-in expires. */
export const ENTERPRISE_ADMIN_CONSOLE_EXPIRY_WARNING_DAYS = 7
const MS_PER_DAY = 86_400_000

export type EnterpriseAdminConsoleExpiryInfo = {
  expiresAtMs: number
  expiresAtIso: string
  /** YYYY-MM-DD calendar date shown in `claude auth status` and warnings. */
  expiresDate: string
  daysRemaining: number
  isWithinWarningWindow: boolean
  warningMessage: string
}

/**
 * Official 2.1.347 (#521): Compute Enterprise Admin Console sign-in expiry
 * info and the 7-day pre-expiry warning message for startup, `claude -p`
 * stderr, and `claude auth status`.
 */
export function getEnterpriseAdminConsoleExpiryInfo(opts?: {
  expiresAtMs?: number | null
  isAdminConsole?: boolean
  nowMs?: number
}): EnterpriseAdminConsoleExpiryInfo | null {
  const isAdmin = opts?.isAdminConsole ?? isEnterpriseAdminConsoleSignIn()
  if (!isAdmin) {
    return null
  }

  let expiresAtMs = opts?.expiresAtMs ?? null
  if (expiresAtMs === null) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getActiveGatewayIdpSession } =
        require('../../services/oauth/gatewayIdp.js') as typeof import('../../services/oauth/gatewayIdp.js')
      const session =
        getActiveGatewayIdpSession('firstParty') ??
        getActiveGatewayIdpSession('bedrock')
      if (
        session &&
        typeof session.tokens?.expiresAtMs === 'number' &&
        Number.isFinite(session.tokens.expiresAtMs)
      ) {
        expiresAtMs = session.tokens.expiresAtMs
      }
    } catch {
      // Optional module
    }
  }
  if (expiresAtMs === null) {
    const loginExp = getLoginExpirationDate()
    if (loginExp) {
      expiresAtMs = loginExp.getTime()
    }
  }
  if (
    expiresAtMs === null ||
    typeof expiresAtMs !== 'number' ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= 0
  ) {
    return null
  }

  const nowMs = opts?.nowMs ?? Date.now()
  const remainingMs = expiresAtMs - nowMs
  const expiresObj = new Date(expiresAtMs)
  const expiresAtIso = expiresObj.toISOString()
  const expiresDate = expiresAtIso.slice(0, 10)
  const daysRemaining = Math.max(0, Math.ceil(remainingMs / MS_PER_DAY))
  const isWithinWarningWindow =
    remainingMs > 0 &&
    remainingMs <= ENTERPRISE_ADMIN_CONSOLE_EXPIRY_WARNING_DAYS * MS_PER_DAY

  const dayLabel = daysRemaining === 1 ? '1 day' : `${daysRemaining} days`
  const warningMessage = `Your Enterprise Admin Console sign-in expires on ${expiresDate} (${dayLabel} remaining). Run \`claude auth login\` to renew it.`

  return {
    expiresAtMs,
    expiresAtIso,
    expiresDate,
    daysRemaining,
    isWithinWarningWindow,
    warningMessage,
  }
}

/**
 * Official 2.1.347 (#521): Return the startup / `claude -p` stderr warning
 * string when an Enterprise Admin Console sign-in is within 7 days of expiring.
 */
export function getEnterpriseAdminConsoleExpiryStartupWarning(opts?: {
  expiresAtMs?: number | null
  isAdminConsole?: boolean
  nowMs?: number
}): string | null {
  const info = getEnterpriseAdminConsoleExpiryInfo(opts)
  if (!info || !info.isWithinWarningWindow) {
    return null
  }
  return info.warningMessage
}

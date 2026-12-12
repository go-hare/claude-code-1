import { feature } from 'bun:bundle'
import {
  checkGate_CACHED_OR_BLOCKING,
  getDynamicConfig_CACHED_MAY_BE_STALE,
  getFeatureValue_CACHED_MAY_BE_STALE,
  isGrowthBookEnabled,
} from '../services/analytics/growthbook.js'
import { getPrivacyLevel } from '../utils/privacyLevel.js'
import { isSelfHostedBridge } from './bridgeConfig.js'
// Namespace import breaks the bridgeEnabled → auth → config → bridgeEnabled
// cycle — authModule.foo is a live binding, so by the time the helpers below
// call it, auth.js is fully loaded. Previously used require() for the same
// deferral, but require() hits a CJS cache that diverges from the ESM
// namespace after mock.module() (daemon/auth.test.ts), breaking spyOn.
import * as authModule from '../utils/auth.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { isForceBridgeEnabled } from '../utils/residualMoreEnvGates.js'
import { lt } from '../utils/semver.js'

/**
 * Runtime check for bridge mode entitlement.
 *
 * Remote Control requires a claude.ai subscription (the bridge auths to CCR
 * with the claude.ai OAuth token). isClaudeAISubscriber() excludes
 * Bedrock/Vertex/Foundry, apiKeyHelper/gateway deployments, env-var API keys,
 * and Console API logins — none of which have the OAuth token CCR needs.
 * See github.com/deshaw/anthropic-issues/issues/24.
 *
 * The `feature('BRIDGE_MODE')` guard ensures the GrowthBook string literal
 * is only referenced when bridge mode is enabled at build time.
 */
function isRemoteControlDisabledByManagedSettings(): boolean {
  // Official M1t densable — settings.disableRemoteControl managed policy force-off.
  try {
    const { getInitialSettings } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/settings/settings.js') as typeof import('../utils/settings/settings.js')
    const { isRemoteControlDisabledBySettings } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/residualFinalEnvGates.js') as typeof import('../utils/residualFinalEnvGates.js')
    return isRemoteControlDisabledBySettings(
      getInitialSettings().disableRemoteControl,
    )
  } catch {
    return false
  }
}

export function isBridgeEnabled(): boolean {
  // Official CLAUDE_CODE_FORCE_BRIDGE — force-on when BRIDGE_MODE is compiled in.
  // Managed disableRemoteControl still wins over force/self-host.
  if (feature('BRIDGE_MODE') && isRemoteControlDisabledByManagedSettings()) {
    return false
  }
  if (feature('BRIDGE_MODE') && isForceBridgeEnabled()) {
    return true
  }
  // Self-hosted bridge: when the user has configured a custom server, bypass
  // GrowthBook gates entirely.
  if (feature('BRIDGE_MODE') && isSelfHostedBridge()) {
    return true
  }
  // Positive ternary pattern — see docs/feature-gating.md.
  // Negative pattern (if (!feature(...)) return) does not eliminate
  // inline string literals from external builds.
  return feature('BRIDGE_MODE')
    ? isClaudeAISubscriber() &&
        (getFeatureValue_CACHED_MAY_BE_STALE('tengu_ccr_bridge', false) ||
          isPaidPlanNoTelemetryBridgeFallback())
    : false
}

/**
 * Blocking entitlement check for Remote Control.
 *
 * Returns cached `true` immediately (fast path). If the disk cache says
 * `false` or is missing, awaits GrowthBook init and fetches the fresh
 * server value (slow path, max ~5s), then writes it to disk.
 *
 * Use at entitlement gates where a stale `false` would unfairly block access.
 * For user-facing error paths, prefer `getBridgeDisabledReason()` which gives
 * a specific diagnostic. For render-body UI visibility checks, use
 * `isBridgeEnabled()` instead.
 */
export async function isBridgeEnabledBlocking(): Promise<boolean> {
  if (feature('BRIDGE_MODE') && isRemoteControlDisabledByManagedSettings()) {
    return false
  }
  if (feature('BRIDGE_MODE') && isSelfHostedBridge()) {
    return true
  }
  return feature('BRIDGE_MODE')
    ? isClaudeAISubscriber() &&
        (isPaidPlanNoTelemetryBridgeFallback() ||
          (await checkGate_CACHED_OR_BLOCKING('tengu_ccr_bridge')))
    : false
}

/** densable `vqo` / `mX` — Remote Control unavailable inside CLAUDE_CODE_REMOTE. */
export const BRIDGE_DISABLED_IN_CLOUD_SESSION =
  'Remote Control is not available inside a cloud session.'

/**
 * densable `mX` — pure cloud-session denial for shared `getBridgeDisabledReason`.
 * Extracted for unit tests (runtime `feature('BRIDGE_MODE')` is compile-time).
 */
export function getBridgeDisabledReasonForCloudSession(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return isEnvTruthy(env.CLAUDE_CODE_REMOTE)
    ? BRIDGE_DISABLED_IN_CLOUD_SESSION
    : null
}

/**
 * Diagnostic message for why Remote Control is unavailable, or null if
 * it's enabled. Call this instead of a bare `isBridgeEnabledBlocking()`
 * check when you need to show the user an actionable error.
 *
 * The GrowthBook gate targets on organizationUUID, which comes from
 * config.oauthAccount — populated by /api/oauth/profile during login.
 * That endpoint requires the user:profile scope. Tokens without it
 * (setup-token, CLAUDE_CODE_OAUTH_TOKEN env var, or pre-scope-expansion
 * logins) leave oauthAccount unpopulated, so the gate falls back to
 * false and users see a dead-end "not enabled" message with no hint
 * that re-login would fix it. See CC-1165 / gh-33105.
 */
export async function getBridgeDisabledReason(): Promise<string | null> {
  if (feature('BRIDGE_MODE')) {
    if (isRemoteControlDisabledByManagedSettings()) {
      return "Remote Control is disabled by your organization's policy (managed setting `disableRemoteControl`)."
    }
    // Self-hosted bridge: no subscription/scope/gate checks needed.
    if (isSelfHostedBridge()) {
      return null
    }
    // densable 2.1.219 YBo: if (!L8e()) return x4_() — name the specific
    // provider env / ANTHROPIC_BASE_URL before subscription messaging.
    try {
      const {
        isRemoteControlBlockedByEndpoint,
        getRemoteControlEndpointDisabledReason,
      } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./remoteControlEndpointReason.js') as typeof import('./remoteControlEndpointReason.js')
      if (isRemoteControlBlockedByEndpoint()) {
        return getRemoteControlEndpointDisabledReason()
      }
    } catch {
      // keep prior diagnostic chain if module fails to load
    }
    // densable 2.1.235 vqo/mX — after endpoint gate, before subscription.
    const cloudDenial = getBridgeDisabledReasonForCloudSession()
    if (cloudDenial) {
      return cloudDenial
    }
    if (!isClaudeAISubscriber()) {
      const overrideReason = getApiKeyOverrideReasonForBridge()
      if (overrideReason) {
        return overrideReason
      }
      return 'Remote Control requires a claude.ai subscription. Run `claude auth login` to sign in with your claude.ai account.'
    }
    if (!hasProfileScope()) {
      return 'Remote Control requires a full-scope login token. Long-lived tokens (from `claude setup-token` or CLAUDE_CODE_OAUTH_TOKEN) are limited to inference-only for security reasons. Run `claude auth login` to use Remote Control.'
    }
    if (!getOauthAccountInfo()?.organizationUuid) {
      return 'Unable to determine your organization for Remote Control eligibility. Run `claude auth login` to refresh your account information.'
    }
    if (
      !isPaidPlanNoTelemetryBridgeFallback() &&
      !(await checkGate_CACHED_OR_BLOCKING('tengu_ccr_bridge'))
    ) {
      return "Remote Control isn't enabled for this account. If you recently changed plans, run `claude auth logout` then `claude auth login` to refresh your entitlements, or `claude doctor` for details."
    }
    return null
  }
  return 'Remote Control is not available in this build.'
}

// try/catch: main.tsx:5698 calls isBridgeEnabled() while defining the Commander
// program, before enableConfigs() runs. isClaudeAISubscriber() → getGlobalConfig()
// throws "Config accessed before allowed" there. Pre-config, no OAuth token can
// exist anyway — false is correct. Same swallow getFeatureValue_CACHED_MAY_BE_STALE
// already does at growthbook.ts:775-780.
function isClaudeAISubscriber(): boolean {
  try {
    return authModule.isClaudeAISubscriber()
  } catch {
    return false
  }
}

const PAID_BRIDGE_SUBSCRIPTION_TYPES = ['pro', 'max', 'team', 'enterprise']

function isFeatureFlagsDisabledByEnv(): boolean {
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_FEATURE_FLAGS) ||
    isEnvTruthy(process.env.DISABLE_GROWTHBOOK)
  )
}

export function isPaidPlanNoTelemetryBridgeFallback(): boolean {
  if (
    isGrowthBookEnabled() ||
    isFeatureFlagsDisabledByEnv() ||
    getPrivacyLevel() !== 'no-telemetry'
  ) {
    return false
  }
  if (!hasProfileScope() || !getOauthAccountInfo()?.organizationUuid) {
    return false
  }
  try {
    const tokens = authModule.getClaudeAIOAuthTokens()
    const subscriptionType = tokens?.refreshToken
      ? (tokens.subscriptionType ?? null)
      : null
    return (
      subscriptionType !== null &&
      PAID_BRIDGE_SUBSCRIPTION_TYPES.includes(subscriptionType)
    )
  } catch {
    return false
  }
}
function hasProfileScope(): boolean {
  try {
    return authModule.hasProfileScope()
  } catch {
    return false
  }
}
function getOauthAccountInfo(): ReturnType<
  typeof authModule.getOauthAccountInfo
> {
  try {
    return authModule.getOauthAccountInfo()
  } catch {
    return undefined
  }
}

/**
 * densable `U2e` — describe how to unset a non-claude.ai auth token source.
 */
export function describeAuthSourceUnset(source: string): string {
  switch (source) {
    case 'claude.ai':
      return 'claude /logout to sign out of claude.ai.'
    case 'profile':
    case 'anthropic-profile':
      return 'Run `ant auth logout`, or remove the active profile under ~/.config/anthropic/configs/.'
    case 'apiKeyHelper':
      return 'Unset the apiKeyHelper setting.'
    case 'CCR_OAUTH_TOKEN_FILE':
      return 'This token is injected by the CCR host; check the host session.'
    case 'none':
      return ''
    default:
      return `Unset the ${source} environment variable.`
  }
}

function isImplicitProfileOAuthDefault(): boolean {
  try {
    const { getAnthropicProfileSource } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/anthropicProfile.js') as typeof import('../utils/anthropicProfile.js')
    return getAnthropicProfileSource() === 'profile-implicit'
  } catch {
    return false
  }
}

function isClaudeAISubscriberTokenSource(source: string): boolean {
  return source === 'claude.ai' || source === 'CCR_OAUTH_TOKEN_FILE'
}

/**
 * densable `rot` — explain when an API key / auth token / apiKeyHelper
 * overrides the user's claude.ai login.
 */
export function formatApiKeyOverrideReason({
  prefix,
  suffix,
  env = process.env,
  apiKeySource,
  tokenSource,
  isImplicitProfileOAuth,
}: {
  prefix: string
  suffix: string
  env?: NodeJS.ProcessEnv
  apiKeySource?: { key: string | null; source: string }
  tokenSource?: string
  isImplicitProfileOAuth?: boolean
}): string {
  try {
    if (env.ANTHROPIC_UNIX_SOCKET && !env.CLAUDE_CODE_OAUTH_TOKEN) {
      return `${prefix} ANTHROPIC_UNIX_SOCKET is set without CLAUDE_CODE_OAUTH_TOKEN, so requests on the socket carry no claude.ai login (on a claude ssh remote: the local machine is API-key-authed).`
    }
    const { key, source } =
      apiKeySource ??
      authModule.getAnthropicApiKeyWithSource({
        skipRetrievingKeyFromApiKeyHelper: true,
      })
    if (source === 'ANTHROPIC_API_KEY') {
      if (key !== env.ANTHROPIC_API_KEY) {
        return `${prefix} The program that started this session passed it an API key, so this session uses API-key auth — start the session without that key ${suffix}`
      }
      return `${prefix} ANTHROPIC_API_KEY is set, so this session is using API-key auth — unset it (or run in a shell without it) ${suffix}`
    }
    if (source === 'apiKeyHelper') {
      return `${prefix} apiKeyHelper is configured, so this session is using API-key auth — unset it ${suffix}`
    }
    if (env.ANTHROPIC_AUTH_TOKEN) {
      return `${prefix} ANTHROPIC_AUTH_TOKEN is set, so this session is using API-key auth — unset it (or run in a shell without it) ${suffix}`
    }
    const resolvedTokenSource =
      tokenSource ?? authModule.getAuthTokenSource().source
    const implicitOAuth =
      isImplicitProfileOAuth ?? isImplicitProfileOAuthDefault()
    if (
      (resolvedTokenSource === 'profile' ||
        resolvedTokenSource === 'anthropic-profile') &&
      implicitOAuth
    ) {
      return `${prefix} Run \`claude auth login\` ${suffix}`
    }
    const unsetHint = describeAuthSourceUnset(resolvedTokenSource)
    if (
      resolvedTokenSource !== 'none' &&
      !isClaudeAISubscriberTokenSource(resolvedTokenSource) &&
      unsetHint
    ) {
      return `${prefix} This session is using ${resolvedTokenSource} auth — ${unsetHint}`
    }
  } catch {
    // fall through to generic unset hint
  }
  return `${prefix} Unset ANTHROPIC_API_KEY / apiKeyHelper / ANTHROPIC_AUTH_TOKEN ${suffix}`
}

function getApiKeyOverrideReasonForBridge(): string | null {
  try {
    const hasUnixSocket =
      Boolean(process.env.ANTHROPIC_UNIX_SOCKET) &&
      !process.env.CLAUDE_CODE_OAUTH_TOKEN
    const apiKeyInfo = authModule.getAnthropicApiKeyWithSource({
      skipRetrievingKeyFromApiKeyHelper: true,
    })
    const hasApiKey =
      apiKeyInfo.source === 'ANTHROPIC_API_KEY' ||
      apiKeyInfo.source === 'apiKeyHelper'
    const hasAuthToken = Boolean(process.env.ANTHROPIC_AUTH_TOKEN)
    if (!hasUnixSocket && !hasApiKey && !hasAuthToken) {
      return null
    }
    return formatApiKeyOverrideReason({
      prefix: 'Remote Control requires claude.ai subscription auth.',
      suffix: 'to use Remote Control.',
      apiKeySource: apiKeyInfo,
    })
  } catch {
    return null
  }
}

export type OrgPolicyLoadFailureInfo = {
  errorCode:
    | 'parse_failed'
    | 'network_error'
    | 'timeout'
    | 'auth_failed'
    | 'spurious_304'
    | 'stale_tunnel_credential'
    | 'request_failed'
  host: string
  httpStatus: number | null
}

const ORG_POLICY_PATH = '/api/claude_code/organizations/policy'

/** densable `dqt` */
export function formatOrgPolicy404Error(
  featureName: string,
  policyPath: string = ORG_POLICY_PATH,
): string {
  return `Couldn't load your organization's policy, which governs ${featureName.toLowerCase()}. The request for ${policyPath} got a 404, which usually means a proxy or gateway between you and the API isn't forwarding that path. Ask your network admin to allow it; \`claude doctor\` (or /status in a session) shows which host was asked.`
}

/** densable `fGo` */
export function formatOrgPolicyLoadError(
  featureName: string,
  verb: 'is' | 'are',
  info: OrgPolicyLoadFailureInfo,
  policyPath: string = ORG_POLICY_PATH,
): string {
  const unavailable = `${featureName} ${verb === 'are' ? "aren't" : "isn't"} available`
  const { host, httpStatus } = info
  switch (info.errorCode) {
    case 'parse_failed':
      return `${unavailable}: Claude Code couldn't read the reply when it asked ${host} for your organization's policy, which usually means a network proxy or web filter answered instead.`
    case 'network_error':
    case 'timeout':
      return `${unavailable}: couldn't reach ${host} to load your organization's policy. Check your network or proxy.`
    case 'auth_failed':
      if (httpStatus === 403) {
        return `${unavailable}: ${host}, or a proxy in front of it, refused the request for your organization's policy (HTTP 403).`
      }
      return httpStatus === 401
        ? `${unavailable}: ${host} didn't accept this session's credentials when Claude Code asked for your organization's policy.`
        : `${unavailable}: no credentials could be attached to the request for your organization's policy.`
    case 'spurious_304':
      return `${unavailable}: the saved copy of your organization's policy belongs to a previous sign-in, and a fresh one hasn't loaded yet.`
    case 'stale_tunnel_credential':
      return `${unavailable}: the machine running claude ssh changed credentials while your organization's policy was loading, and a fresh copy hasn't loaded yet.`
    case 'request_failed':
      if (httpStatus === 404) {
        return `${unavailable}: the request for your organization's policy got a 404 from ${host}, which usually means a proxy or gateway isn't forwarding ${policyPath}.`
      }
      if (httpStatus === 304) {
        return `${unavailable}: a caching proxy answered in place of ${host} when Claude Code asked for your organization's policy.`
      }
      if (httpStatus === 407) {
        return `${unavailable}: your proxy asked for authentication before it would forward the request for your organization's policy to ${host}.`
      }
      if (httpStatus !== null && (httpStatus >= 500 || httpStatus === 429)) {
        return `${unavailable}: your organization's policy couldn't be loaded from ${host} (HTTP ${httpStatus}). Try again later.`
      }
      return httpStatus !== null
        ? `${unavailable}: your organization's policy couldn't be loaded from ${host} (HTTP ${httpStatus}). Check your proxy settings.`
        : `${unavailable}: the request to ${host} for your organization's policy didn't complete. If you use a proxy, check that it lets ${host} through.`
  }
}

export type CloudSessionsPolicyLoadFailure = OrgPolicyLoadFailureInfo & {
  success: boolean
  retrying?: boolean
}

export type CloudSessionsDisabledReasonDeps = {
  provider?: 'firstParty' | string
  providerDisplayName?: string
  featureLabel?: string
  verb?: 'is' | 'are'
  policyReason?: string | null
  policyVerdict?:
    | 'allowed'
    | 'org_denied'
    | 'cache_miss'
    | 'route_missing'
    | null
  orgDeniedMessage?: string
  orgDenialIsAuthoritative?: boolean
  policyTaints?: readonly string[]
  apiKeyOverrideSource?:
    | 'ANTHROPIC_API_KEY'
    | 'apiKeyHelper'
    | 'ANTHROPIC_AUTH_TOKEN'
    | null
  fetchedLoadedKeyAnswer?: boolean
  fetchedLoadedTokenAnswer?: boolean
  loadFailure?: CloudSessionsPolicyLoadFailure | null
  isSoftFail?: boolean
  hasClaudeAISubscriberAuth?: boolean
  hasOAuthToken?: boolean
  hasImplicitProfile?: boolean
  isImplicitProfileOAuth?: boolean
  isBareMode?: boolean
  hasStoredClaudeAiLogin?: boolean
  implicitProfileHint?: string
}

const CLOUD_SESSIONS_LOGIN_PREFIX = 'Cloud sessions use your claude.ai login.'

/**
 * densable `ihe()` (2.1.302 #702 / #582) — explain why cloud sessions
 * (`allow_remote_sessions`) are unavailable, including `apiKeyHelper` org_denied
 * short-circuit, `formatApiKeyOverrideReason`, and `claude auth login` hints.
 */
export function getCloudSessionsDisabledReason(
  deps: CloudSessionsDisabledReasonDeps,
): string | null {
  const provider = deps.provider ?? 'firstParty'
  if (provider !== 'firstParty') {
    const label = deps.providerDisplayName ?? provider
    return `Cloud sessions aren't available with ${label}. They run on Anthropic's infrastructure and require an Anthropic account.`
  }

  const featureLabel = deps.featureLabel ?? 'Cloud sessions'
  const verb = deps.verb ?? 'are'
  const policyReason = deps.policyReason ?? null
  if (policyReason === null) {
    return null
  }

  const verdict = deps.policyVerdict ?? null
  if (verdict === 'org_denied') {
    const taints = deps.policyTaints ?? []
    const overrideSource =
      deps.orgDenialIsAuthoritative && taints.length === 0
        ? (deps.apiKeyOverrideSource ?? null)
        : null
    if (overrideSource === null) {
      return policyReason
    }
    const base = `${featureLabel} ${verb} ${deps.orgDeniedMessage ?? "disabled by your organization's policy"}.`
    if (overrideSource === 'apiKeyHelper') {
      return base
    }
    const noun = overrideSource === 'ANTHROPIC_API_KEY' ? 'key' : 'token'
    const fetchedLoaded =
      overrideSource === 'ANTHROPIC_API_KEY'
        ? Boolean(deps.fetchedLoadedKeyAnswer)
        : Boolean(deps.fetchedLoadedTokenAnswer)
    if (!fetchedLoaded) {
      return policyReason
    }
    return `${base} This session is using ${overrideSource}, so Claude Code checked the policy for the organization that ${noun} belongs to. ${CLOUD_SESSIONS_LOGIN_PREFIX}`
  }

  const loadFailure = deps.loadFailure ?? null
  if (
    verdict !== 'cache_miss' ||
    loadFailure === null ||
    loadFailure.success ||
    loadFailure.httpStatus === 404
  ) {
    return policyReason
  }

  const softFail = Boolean(deps.isSoftFail)
  const subscriberAuth = Boolean(deps.hasClaudeAISubscriberAuth)
  if (loadFailure.retrying) {
    return loadFailure.errorCode === 'auth_failed' &&
      loadFailure.httpStatus === 401 &&
      !softFail &&
      subscriberAuth
      ? `${policyReason} If that doesn't help, run \`claude auth login\` (or /login in a local session).`
      : policyReason
  }

  const loadMsg = formatOrgPolicyLoadError(featureLabel, verb, loadFailure)
  if (
    loadFailure.errorCode !== 'auth_failed' ||
    loadFailure.httpStatus === 403 ||
    softFail
  ) {
    return loadMsg
  }

  if (deps.apiKeyOverrideSource != null) {
    const overrideMsg = formatApiKeyOverrideReason({
      prefix: CLOUD_SESSIONS_LOGIN_PREFIX,
      suffix: 'to use cloud sessions.',
      apiKeySource:
        deps.apiKeyOverrideSource === 'ANTHROPIC_AUTH_TOKEN'
          ? { key: null, source: 'none' }
          : { key: null, source: deps.apiKeyOverrideSource },
      env:
        deps.apiKeyOverrideSource === 'ANTHROPIC_AUTH_TOKEN'
          ? { ANTHROPIC_AUTH_TOKEN: '1' }
          : {},
    })
    return `${loadMsg} ${overrideMsg}`
  }

  if (loadFailure.httpStatus === 401 && subscriberAuth) {
    return `${loadMsg} Run \`claude auth login\` (or /login in a local session), then try again.`
  }

  if (
    !deps.hasOAuthToken &&
    deps.hasImplicitProfile &&
    loadFailure.httpStatus === null &&
    deps.isImplicitProfileOAuth &&
    !deps.isBareMode &&
    deps.hasStoredClaudeAiLogin &&
    deps.implicitProfileHint
  ) {
    return `${loadMsg} Cloud sessions need a claude.ai sign-in. ${deps.implicitProfileHint}`
  }

  return loadMsg
}

/**
 * Runtime check for the env-less (v2) REPL bridge path.
 * Defaults to true (aligned with official 2.1.337 where REPL bridge uses the
 * env-less v2 core unconditionally), while still respecting an explicit
 * GrowthBook override `tengu_bridge_repl_v2: false` to opt out to legacy v1.
 *
 * This gates which implementation initReplBridge uses — NOT whether bridge
 * is available at all (see isBridgeEnabled above). Daemon/print paths stay
 * on the env-based implementation regardless of this gate.
 */
export function isEnvLessBridgeEnabled(): boolean {
  return feature('BRIDGE_MODE')
    ? getFeatureValue_CACHED_MAY_BE_STALE('tengu_bridge_repl_v2', true)
    : false
}

/**
 * Kill-switch for the `cse_*` → `session_*` client-side retag shim.
 *
 * The shim exists because compat/convert.go:27 validates TagSession and the
 * claude.ai frontend routes on `session_*`, while v2 worker endpoints hand out
 * `cse_*`. Once the server tags by environment_kind and the frontend accepts
 * `cse_*` directly, flip this to false to make toCompatSessionId a no-op.
 * Defaults to true — the shim stays active until explicitly disabled.
 */
export function isCseShimEnabled(): boolean {
  return feature('BRIDGE_MODE')
    ? getFeatureValue_CACHED_MAY_BE_STALE(
        'tengu_bridge_repl_v2_cse_shim_enabled',
        true,
      )
    : true
}

/**
 * Returns an error message if the current CLI version is below the
 * minimum required for the v1 (env-based) Remote Control path, or null if the
 * version is fine. The v2 (env-less) path uses checkEnvLessBridgeMinVersion()
 * in envLessBridgeConfig.ts instead — the two implementations have independent
 * version floors.
 *
 * Uses cached (non-blocking) GrowthBook config. If GrowthBook hasn't
 * loaded yet, the default '0.0.0' means the check passes — a safe fallback.
 */
export function checkBridgeMinVersion(): string | null {
  // Positive pattern — see docs/feature-gating.md.
  // Negative pattern (if (!feature(...)) return) does not eliminate
  // inline string literals from external builds.
  if (feature('BRIDGE_MODE')) {
    const config = getDynamicConfig_CACHED_MAY_BE_STALE<{
      minVersion: string
    }>('tengu_bridge_min_version', { minVersion: '0.0.0' })
    if (config.minVersion && lt(MACRO.VERSION, config.minVersion)) {
      return `Your version of Claude Code (${MACRO.VERSION}) is too old for Remote Control.\nVersion ${config.minVersion} or higher is required. Run \`claude update\` to update.`
    }
  }
  return null
}

/**
 * Default for remoteControlAtStartup when the user hasn't explicitly set it.
 * When the CCR_AUTO_CONNECT build flag is present (ant-only) and the
 * tengu_cobalt_harbor GrowthBook gate is on, all sessions connect to CCR by
 * default — the user can still opt out by setting remoteControlAtStartup=false
 * in config (explicit settings always win over this default).
 *
 * Defined here rather than in config.ts to avoid a direct
 * config.ts → growthbook.ts import cycle (growthbook.ts → user.ts → config.ts).
 */
export function getCcrAutoConnectDefault(): boolean {
  return feature('CCR_AUTO_CONNECT')
    ? getFeatureValue_CACHED_MAY_BE_STALE('tengu_cobalt_harbor', false)
    : false
}

/**
 * Opt-in CCR mirror mode — every local session spawns an outbound-only
 * Remote Control session that receives forwarded events. Separate from
 * getCcrAutoConnectDefault (bidirectional Remote Control). Env var wins for
 * local opt-in; GrowthBook controls rollout.
 */
export function isCcrMirrorEnabled(): boolean {
  // Official CCR_MIRROR densable env force-on.
  let ccrMirrorEnv = isEnvTruthy(process.env.CLAUDE_CODE_CCR_MIRROR)
  try {
    const { isCcrMirrorEnvEnabled } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/residualFinalEnvGates.js') as typeof import('../utils/residualFinalEnvGates.js')
    ccrMirrorEnv = isCcrMirrorEnvEnabled()
  } catch {
    // keep raw env fallback
  }
  return feature('CCR_MIRROR')
    ? ccrMirrorEnv ||
        getFeatureValue_CACHED_MAY_BE_STALE('tengu_ccr_mirror', false)
    : false
}

/**
 * Official 2.1.339 (#54) & 2.1.340 (#134): Resolve whether Remote Control
 * should auto-start silently (admin MDM / managed-settings.json
 * `remoteControlAtStartup: true`) or prompt the user in the terminal before
 * turning on by default.
 */
export function resolveRemoteControlStartupConsent(opts?: {
  policyRemoteControlAtStartup?: boolean
  userRemoteControlAtStartup?: boolean
  hasUserConsentDecision?: boolean
  userConsented?: boolean
  isInteractiveTty?: boolean
}) {
  const { resolveRemoteControlAutostartDecision } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('./wave345BridgeRuntime.js') as typeof import('./wave345BridgeRuntime.js')
  let policySetting = opts?.policyRemoteControlAtStartup
  if (policySetting === undefined) {
    try {
      const { getSettingsForSource } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../utils/settings/settings.js') as typeof import('../utils/settings/settings.js')
      const policy = getSettingsForSource('policySettings') as
        | { remoteControlAtStartup?: boolean }
        | null
        | undefined
      if (typeof policy?.remoteControlAtStartup === 'boolean') {
        policySetting = policy.remoteControlAtStartup
      }
    } catch {
      // settings unavailable in minimal contexts
    }
  }
  return resolveRemoteControlAutostartDecision({
    policyRemoteControlAtStartup: policySetting,
    userRemoteControlAtStartup: opts?.userRemoteControlAtStartup,
    defaultAutoOnEnabled: getCcrAutoConnectDefault(),
    hasUserConsentDecision: opts?.hasUserConsentDecision,
    userConsented: opts?.userConsented,
    isInteractiveTty: opts?.isInteractiveTty ?? process.stdin.isTTY === true,
  })
}

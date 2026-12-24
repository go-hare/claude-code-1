import axios from 'axios'
import { getOauthConfig } from 'src/constants/oauth.js'
import { logEvent } from 'src/services/analytics/index.js'
import { getAPIProvider } from 'src/utils/model/providers.js'
import { descriptorAnnouncementConsumed } from '../../bootstrap/state.js'
import { getOauthProfileFromOauthToken } from '../../services/oauth/getOauthProfile.js'
import { readGatewayTokenFromDescriptor } from '../authFileDescriptor.js'
import { isHostManagedProviderAuth } from '../aws.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import {
  matchesOrgUuidPin,
  normalizeForceLoginOrgUuids,
  parseAllowedAdminConsoleOrgUuidsFailClosed,
  resolveEffectiveOrgUuidPin,
} from '../forceLoginOrg.js'
import {
  formatPolicyUnreadableFailClose,
  getAdminManagedPolicyUnreadableError,
  getSettingsForSource,
  rereadManagedSettingsIfNeeded,
} from '../settings/settings.js'
import {
  getAuthTokenSource,
  isAnthropicAuthEnabled,
  isEnterpriseAdminConsoleSignIn,
} from './accountStatus.js'
import { getConfiguredApiKeyHelper, hasAnthropicApiKeyAuth } from './apiKey.js'
import { checkAndRefreshOAuthTokenIfNeeded } from './oauthRefresh.js'
import { getClaudeAIOAuthTokens } from './oauthTokens.js'

/**
 * Result of org validation — either success or a descriptive error.
 */
type OrgValidationResult =
  | { valid: true }
  | { valid: false; reason?: string; message: string }

/**
 * densable J$'s `q$` — an Anthropic-issued credential that is NOT first-party
 * OAuth is configured, so it can never satisfy an org pin.
 *
 * Upstream also returns `getAPIProvider() === 'firstParty' && !tt() && !tn()`
 * when none of the credentials match. `tt` is still unidentified, so that
 * return stays out: this function only gates a fail-closed startup rejection,
 * and under-matching merely lets a session through that upstream would stop.
 * The credential OR matches QK: api key, auth token, s4(api-key FD), Het(),
 * and the api-key helper.
 */
function hasNonOAuthAnthropicCredential(): boolean {
  return (
    hasAnthropicApiKeyAuth() ||
    !!process.env.ANTHROPIC_AUTH_TOKEN ||
    (process.env.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR?.trim() ?? '') !== '' ||
    descriptorAnnouncementConsumed('CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR') ||
    !!readGatewayTokenFromDescriptor() ||
    !!getConfiguredApiKeyHelper()
  )
}

/**
 * Official 2.1.354 (#132): Evaluate `forceLoginOrgUUID` together with
 * `forceRemoteSettingsRefresh`. When both are set and the active login belongs
 * to another organization (or cannot be verified for the pinned org), the
 * session MUST NOT start and advises `claude auth logout`, then
 * `claude auth login`.
 */
export function evaluateForceLoginOrgMismatch(opts: {
  permittedOrgUuids: readonly string[]
  tokenOrgUuid: string | null | undefined
  forceRemoteSettingsRefresh?: boolean
  isEnvVarToken?: boolean
  envVarName?: string
}): OrgValidationResult {
  const {
    permittedOrgUuids,
    tokenOrgUuid,
    forceRemoteSettingsRefresh = false,
    isEnvVarToken = false,
    envVarName = 'CLAUDE_CODE_OAUTH_TOKEN',
  } = opts
  const requirement =
    permittedOrgUuids.length === 1
      ? `organization ${permittedOrgUuids[0]}`
      : `one of these organizations: ${permittedOrgUuids.join(', ')}`

  if (!tokenOrgUuid) {
    const logoutAdvice = forceRemoteSettingsRefresh
      ? `Run 'claude auth logout', then 'claude auth login' with the required organization.`
      : `Try again, or run 'claude auth logout' then 'claude auth login'.`
    return {
      valid: false,
      reason: forceRemoteSettingsRefresh
        ? 'org_unverified_force_remote_refresh'
        : 'org_unverified',
      message:
        `Unable to verify organization for the current authentication token.\n` +
        `This machine requires ${requirement} but the organization could not be verified.\n` +
        logoutAdvice,
    }
  }

  if (matchesOrgUuidPin(tokenOrgUuid, [...permittedOrgUuids])) {
    return { valid: true }
  }

  if (isEnvVarToken) {
    return {
      valid: false,
      reason: forceRemoteSettingsRefresh
        ? 'org_mismatch_force_remote_refresh'
        : 'org_mismatch',
      message:
        `The ${envVarName} environment variable provides a token for a\n` +
        `different organization than required by this machine's managed settings.\n\n` +
        `Required: ${requirement}\n` +
        `Token organization: ${tokenOrgUuid}\n\n` +
        `Remove the environment variable, then run 'claude auth logout' and 'claude auth login' for the required organization.`,
    }
  }

  const refreshNote = forceRemoteSettingsRefresh
    ? ` (required by forceRemoteSettingsRefresh)`
    : ''
  return {
    valid: false,
    reason: forceRemoteSettingsRefresh
      ? 'org_mismatch_force_remote_refresh'
      : 'org_mismatch',
    message:
      `Your authentication token belongs to organization ${tokenOrgUuid},\n` +
      `but this machine requires ${requirement}${refreshNote}.\n\n` +
      `Run \`claude auth logout\`, then \`claude auth login\` with the required organization.`,
  }
}

/**
 * Validate that the active OAuth token belongs to the organization required
 * by `forceLoginOrgUUID` in managed settings. Returns a result object
 * rather than throwing so callers can choose how to surface the error.
 *
 * Fails closed: if `forceLoginOrgUUID` is set and we cannot determine the
 * token's org (network error, missing profile data), validation fails.
 */
export async function validateForceLoginOrg(): Promise<OrgValidationResult> {
  const prevPolicy = getSettingsForSource('policySettings')
  await rereadManagedSettingsIfNeeded()
  const policy = getSettingsForSource('policySettings')
  const configuredOrgUuid =
    policy?.forceLoginOrgUUID ?? prevPolicy?.forceLoginOrgUUID
  // densable J$ `r` — either key counts as "an auth pin is configured", and both
  // are read from policySettings only, never from merged settings.
  const pinConfigured =
    configuredOrgUuid !== undefined ||
    policy?.forceLoginMethod !== undefined ||
    prevPolicy?.forceLoginMethod !== undefined

  // Official 2.1.328 `euo` (chunk@286370035.js @647445): enforce managed
  // `allowedProviders` at startup org/policy validation before skipping for
  // host-managed / unix-socket / non-OAuth branches.
  const providerCheck = validateAllowedProvider(getAPIProvider())
  if (!providerCheck.valid) {
    logEvent('tengu_auth_force_login_org', {
      reason: 'provider_not_allowed' as never,
      api_provider: getAPIProvider() as never,
    })
    return {
      valid: false,
      reason: 'provider_not_allowed',
      message: providerCheck.message,
    }
  }

  // densable J$ — the host injects credentials, so the pin cannot apply here.
  // Mirrors validateForcedLoginMethod's host-managed branch.
  if (isHostManagedProviderAuth()) {
    if (pinConfigured) {
      logEvent('tengu_auth_force_login_org', {
        reason: 'managed_by_host_under_pin' as never,
      })
    }
    return { valid: true }
  }

  // `claude ssh` remote: real auth lives on the local machine and is injected
  // by the proxy. The placeholder token can't be validated against the profile
  // endpoint. The local side already ran this check before establishing the session.
  if (process.env.ANTHROPIC_UNIX_SOCKET) {
    const anthropicAuth = isAnthropicAuthEnabled()
    const meta = {
      api_provider: getAPIProvider() as never,
      auth_token_source: getAuthTokenSource().source as never,
    }
    if (!anthropicAuth && pinConfigured) {
      logEvent('tengu_auth_force_login_org', {
        reason: 'unix_socket_3p_under_pin' as never,
        ...meta,
      })
    } else if (anthropicAuth && configuredOrgUuid !== undefined) {
      logEvent('tengu_auth_force_login_org', {
        reason: 'unix_socket_ssh_under_pin' as never,
        ...meta,
      })
    } else if (getAdminManagedPolicyUnreadableError()) {
      logEvent('tengu_auth_force_login_org', {
        reason: 'unix_socket_unreadable_policy' as never,
        ...meta,
      })
    }
    return { valid: true }
  }

  if (!isAnthropicAuthEnabled()) {
    // densable J$ — an org pin targets first-party OAuth. If the machine is
    // pinned but carries an Anthropic-issued non-OAuth credential instead, the
    // pin can never be satisfied, so refuse rather than start unpinned.
    if (pinConfigured && hasNonOAuthAnthropicCredential()) {
      return {
        valid: false,
        message:
          `This machine's managed settings require a first-party login, but an\n` +
          `Anthropic-issued credential (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN,\n` +
          `or apiKeyHelper) is configured. A non-OAuth Anthropic credential\n` +
          `cannot satisfy the org pin.\n\n` +
          `Remove the credential and run: claude auth login\n\n` +
          `If this is a third-party desktop session: forceLoginOrgUUID targets\n` +
          `first-party OAuth and should be removed from managed-settings.json.`,
      }
    }
    return { valid: true }
  }

  // densable 2.1.247 pm/J$ — fail-close if admin managed settings are
  // unreadable, even when host/HKCU settings exist.
  const unreadable = getAdminManagedPolicyUnreadableError()
  if (unreadable) {
    return {
      valid: false,
      message: formatPolicyUnreadableFailClose(unreadable),
    }
  }

  if (configuredOrgUuid === undefined) {
    const effectivePin = resolveEffectiveOrgUuidPin(policy ?? prevPolicy)
    if (
      effectivePin.name === 'allowedAdminConsoleOrgUUIDs' &&
      isEnterpriseAdminConsoleSignIn()
    ) {
      await checkAndRefreshOAuthTokenIfNeeded()
      const tokens = getClaudeAIOAuthTokens()
      const orgLookup = tokens
        ? await getOauthOrgUuidFromTokenDetailed(tokens.accessToken)
        : null
      return validateAllowedAdminConsoleOrg({
        orgUuid: orgLookup?.orgUuid,
        isAdminConsoleSignIn: true,
        managedPolicy: policy ?? prevPolicy,
      })
    }
    return { valid: true }
  }

  // densable J$ — the pin accepts a single UUID or a list, and any one of the
  // listed orgs is permitted.
  const permittedOrgUuids = normalizeForceLoginOrgUuids(configuredOrgUuid)
  if (permittedOrgUuids.length === 0) {
    return {
      valid: false,
      message:
        `forceLoginOrgUUID in managed settings is set to an empty array.\n` +
        `No organizations are permitted. This is almost certainly a\n` +
        `misconfiguration. Contact your administrator.`,
    }
  }

  // Ensure the access token is fresh before hitting the profile endpoint.
  // No-op for env-var tokens (refreshToken is null).
  await checkAndRefreshOAuthTokenIfNeeded()

  const tokens = getClaudeAIOAuthTokens()
  if (!tokens) {
    return { valid: true }
  }

  // Always fetch the authoritative org UUID from the profile endpoint.
  // Even keychain-sourced tokens verify server-side: the cached org UUID
  // in ~/.claude.json is user-writable and cannot be trusted.
  const { source } = getAuthTokenSource()
  const isEnvVarToken =
    source === 'CLAUDE_CODE_OAUTH_TOKEN' ||
    source === 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR'

  const orgLookup = await getOauthOrgUuidFromTokenDetailed(tokens.accessToken)
  if (orgLookup.networkEdgeBlocked) {
    // Official 2.1.326 (#63): HTTP 403 from a network edge/CDN (e.g. Cloudflare)
    // before reaching Anthropic must not tell the user to sign in again.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { NETWORK_EDGE_BLOCKED_MESSAGE } =
      require('../../services/api/errors.js') as typeof import('../../services/api/errors.js')
    return {
      valid: false,
      message:
        `Unable to verify organization for the current authentication token.\n` +
        `${NETWORK_EDGE_BLOCKED_MESSAGE}`,
    }
  }
  const forceRemoteRefresh =
    policy?.forceRemoteSettingsRefresh === true ||
    prevPolicy?.forceRemoteSettingsRefresh === true

  const tokenOrgUuid = orgLookup.orgUuid
  const envVarName =
    source === 'CLAUDE_CODE_OAUTH_TOKEN'
      ? 'CLAUDE_CODE_OAUTH_TOKEN'
      : 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR'
  return evaluateForceLoginOrgMismatch({
    permittedOrgUuids,
    tokenOrgUuid,
    forceRemoteSettingsRefresh: forceRemoteRefresh,
    isEnvVarToken,
    envVarName,
  })
}

/**
 * Official `h0e` / `nit` / `I1o` (#1550): classify HTTP 403 responses from
 * Cloudflare / CDN / network intermediaries vs Anthropic origin.
 */
type Http403OriginKind = 'origin' | 'nonorigin_cf' | 'nonorigin_other'

export function classify403Origin(
  getHeader: (name: string) => string | undefined,
): Http403OriginKind {
  const reqId = getHeader('request-id')
  if (typeof reqId === 'string' && reqId.trim().startsWith('req_')) {
    return 'origin'
  }
  const cfRay = getHeader('cf-ray')
  const server = getHeader('server')
  if (
    (typeof cfRay === 'string' && cfRay !== '') ||
    (typeof server === 'string' && /cloudflare/i.test(server))
  ) {
    return 'nonorigin_cf'
  }
  return 'nonorigin_other'
}

export function isNonOrigin403(
  kind: Http403OriginKind,
): kind is 'nonorigin_cf' | 'nonorigin_other' {
  return kind === 'nonorigin_cf' || kind === 'nonorigin_other'
}

export function explainNonOrigin403(
  kind: 'nonorigin_cf' | 'nonorigin_other',
): string {
  switch (kind) {
    case 'nonorigin_cf':
      return "a network edge refused the connection before it reached Anthropic's server (HTTP 403 — Anthropic's CDN enforcing a region or network policy, or a Cloudflare gateway on this network) rather than this session; this often follows a VPN or network change"
    case 'nonorigin_other':
      return 'the connection was refused before it reached Anthropic (HTTP 403) — usually a proxy, VPN or firewall on this network'
  }
}

export function getNonOrigin403HintFromError(err: unknown): string | undefined {
  if (!axios.isAxiosError(err) || err.response?.status !== 403) {
    return undefined
  }
  const headers = err.response.headers
  const getHeader = (name: string): string | undefined => {
    const val = headers?.[name] ?? headers?.[name.toLowerCase()]
    return Array.isArray(val) ? String(val[0]) : val ? String(val) : undefined
  }
  const kind = classify403Origin(getHeader)
  return isNonOrigin403(kind) ? explainNonOrigin403(kind) : undefined
}

/**
 * Official `e9e` (#1629): resolve `allowedProviders` from managed settings.
 */
export function getAllowedProviders(): string[] | undefined {
  const policy = getSettingsForSource('policySettings')
  return policy?.allowedProviders
}

export function validateAllowedProvider(
  provider: string = getAPIProvider(),
):
  | { valid: true }
  | { valid: false; reason: 'provider_not_allowed'; message: string } {
  const allowed = getAllowedProviders()
  if (allowed === undefined) {
    return { valid: true }
  }
  const normalized = provider === 'firstParty' ? 'anthropic' : provider
  if (allowed.includes(normalized)) {
    return { valid: true }
  }
  return {
    valid: false,
    reason: 'provider_not_allowed',
    message: `API provider "${normalized}" is not allowed by this machine's managed settings (allowedProviders: ${allowed.join(', ') || 'none'}).`,
  }
}

/**
 * Official `OCa` (#1656): resolve the organization UUID for an OAuth access token
 * via `/api/oauth/org` (which does not require `user:profile` scope), falling back
 * to `/api/oauth/profile` when unavailable.
 */
async function getOauthOrgUuidFromTokenDetailed(
  accessToken: string,
): Promise<{ orgUuid: string | undefined; networkEdgeBlocked: boolean }> {
  let networkEdgeBlocked = false
  try {
    const url = `${getOauthConfig().BASE_API_URL}/api/oauth/org`
    const response = await axios.post<{ organization_uuid?: string }>(
      url,
      null,
      {
        headers: {
          'User-Agent': `claude-code/${MACRO.VERSION}`,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        timeout: 10_000,
      },
    )
    const orgUuid = response.data?.organization_uuid
    if (typeof orgUuid === 'string' && orgUuid !== '') {
      return { orgUuid, networkEdgeBlocked: false }
    }
  } catch (err) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isNonOriginCloudflare403Error } =
      require('../../services/api/errors.js') as typeof import('../../services/api/errors.js')
    if (isNonOriginCloudflare403Error(err)) {
      networkEdgeBlocked = true
    }
    logForDebugging(
      `Failed to look up the token's organization via /api/oauth/org: ${errorMessage(err)}`,
      { level: 'error' },
    )
  }
  try {
    const profile = await getOauthProfileFromOauthToken(accessToken)
    if (profile?.organization?.uuid) {
      return { orgUuid: profile.organization.uuid, networkEdgeBlocked: false }
    }
  } catch (err) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isNonOriginCloudflare403Error } =
      require('../../services/api/errors.js') as typeof import('../../services/api/errors.js')
    if (isNonOriginCloudflare403Error(err)) {
      networkEdgeBlocked = true
    }
  }
  return { orgUuid: undefined, networkEdgeBlocked }
}

/**
 * Official 2.1.336 (#139 `chunk-ff2rzxq8.js@437`, `chunk-3rwn4pz9.js@2329`):
 * Validate an Enterprise Admin Console organization UUID against machine-local
 * managed `allowedAdminConsoleOrgUUIDs` (ignored if `forceLoginOrgUUID` is set;
 * fail-closed on `[]` or invalid value; unlike `forceLoginOrgUUID`, non-admin-console
 * API keys/tokens and claude.ai/Console logins remain allowed).
 */
export function validateAllowedAdminConsoleOrg(opts: {
  orgUuid: string | undefined | null
  isAdminConsoleSignIn: boolean
  managedPolicy?: {
    forceLoginOrgUUID?: string | string[]
    allowedAdminConsoleOrgUUIDs?: unknown
  } | null
}): { valid: true } | { valid: false; message: string } {
  // Unlike forceLoginOrgUUID, allowedAdminConsoleOrgUUIDs does not block API keys,
  // tokens, or standard claude.ai/Console logins.
  if (!opts.isAdminConsoleSignIn) {
    return { valid: true }
  }
  const policy = opts.managedPolicy ?? getSettingsForSource('policySettings')
  if (!policy) {
    return { valid: true }
  }
  // Ignored when forceLoginOrgUUID is set (forceLoginOrgUUID governs instead).
  if (policy.forceLoginOrgUUID !== undefined) {
    const forced = normalizeForceLoginOrgUuids(policy.forceLoginOrgUUID)
    if (matchesOrgUuidPin(opts.orgUuid, forced)) {
      return { valid: true }
    }
    return {
      valid: false,
      message: `Organization ${opts.orgUuid ?? '(unknown)'} is not permitted by forceLoginOrgUUID in this machine's managed settings.`,
    }
  }
  const allowed = parseAllowedAdminConsoleOrgUuidsFailClosed(
    policy.allowedAdminConsoleOrgUUIDs,
  )
  if (allowed === undefined) {
    return { valid: true }
  }
  if (matchesOrgUuidPin(opts.orgUuid, allowed)) {
    return { valid: true }
  }
  return {
    valid: false,
    message:
      allowed.length === 0
        ? "This machine's managed settings do not permit any Enterprise Admin Console organization (allowedAdminConsoleOrgUUIDs is empty or invalid)."
        : `Organization ${opts.orgUuid ?? '(unknown)'} is not listed in allowedAdminConsoleOrgUUIDs in this machine's managed settings.`,
  }
}

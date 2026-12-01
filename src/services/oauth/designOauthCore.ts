/**
 * densable Design OAuth unique cluster @195240182–195248000 + `BO()` @182628406.
 * Gold names: `upe` / `xqt` / `Pqt` / `Nbe` / `uwt` / `Iqt` / `BO`.
 *
 * Extracted from `src/cli/handlers/designOauth.ts` into `src/services/oauth/`
 * with zero `src/cli/` imports so tools and services never invert into `src/cli/`.
 */
import { logForDebugging } from '../../utils/debug.js'
import { env } from '../../utils/env.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { errorMessage } from '../../utils/errors.js'
import { isHipaaPolicy } from '../../utils/midConversationSystem.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import { isRemoteEnvEnabled } from '../../utils/residualFinalEnvGates.js'
import { getSecureStorage } from '../../utils/secureStorage/index.js'
import { getBootstrapSessionHost, HostSlot } from '../../utils/sessionHost.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../analytics/index.js'
import { isPolicyAllowed } from '../policyLimits/index.js'
import { OAuthService } from './index.js'

/** densable `H_e` @175685147 */
export const DESIGN_OAUTH_SCOPES = [
  'user:design:read',
  'user:design:write',
] as const

export type DesignOauthSlot = {
  accessToken: string
  refreshToken: string
  expiresAt: number
  scopes: string[]
  clientId: string
}

const designOauthHostSlot = new HostSlot<{
  designOauth: DesignOauthSlot | null
}>(() => ({
  designOauth: null,
}))

/** densable `Pqt` @195244333 */
export function designOAuthClientId(): string {
  return (
    process.env.CLAUDE_CODE_DESIGN_OAUTH_CLIENT_ID ??
    '00000000-0000-0000-0000-000000000000'
  )
}

/** densable `Nbe` @195244415 */
export function isDesignOAuthClientConfigured(): boolean {
  return !designOAuthClientId().startsWith('00000000-')
}

/** densable `uwt` @195245000 — `a.isSSH()||CLAUDE_CODE_REMOTE||Yn()`. */
export function isDesignLoginRemote(): boolean {
  return (
    env.isSSH() ||
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) ||
    isRemoteEnvEnabled()
  )
}

/**
 * densable `BO()` @182628406
 * `Gn` = firstParty. `It` = HIPAA. `Wi("allow_design_sync")`.
 */
export function isDesignLoginAvailable(): boolean {
  if (isHipaaPolicy()) return false
  if (getAPIProvider() !== 'firstParty') return false
  return isPolicyAllowed('allow_design_sync')
}

function isDesignOauthSlot(value: unknown): value is DesignOauthSlot {
  if (value === null || typeof value !== 'object') return false
  const o = value as Record<string, unknown>
  return (
    typeof o.accessToken === 'string' &&
    typeof o.refreshToken === 'string' &&
    typeof o.expiresAt === 'number' &&
    Array.isArray(o.scopes) &&
    typeof o.clientId === 'string'
  )
}

/** densable `upe(r)` @195240182 — `Un().readAsync()?.designOauth` */
export async function readDesignOauth(
  credentials?: unknown,
): Promise<DesignOauthSlot | null> {
  try {
    if (
      credentials !== null &&
      credentials !== undefined &&
      typeof credentials === 'object'
    ) {
      const bag = credentials as {
        designOauth?: unknown
        readAsync?: () => Promise<{ designOauth?: unknown } | null>
      }
      if (isDesignOauthSlot(bag.designOauth)) return bag.designOauth
      if (typeof bag.readAsync === 'function') {
        const stored = await bag.readAsync()
        if (isDesignOauthSlot(stored?.designOauth)) return stored.designOauth
      }
    }
    const hostState = designOauthHostSlot.of(getBootstrapSessionHost())
    if (hostState.designOauth) return hostState.designOauth
    const bag = await getSecureStorage().readAsync()
    const slot = (bag as { designOauth?: unknown } | null)?.designOauth
    if (!isDesignOauthSlot(slot)) return null
    hostState.designOauth = slot
    return slot
  } catch (err) {
    logForDebugging(
      `Failed to read design OAuth tokens: ${errorMessage(err)}`,
      {
        level: 'error',
      },
    )
    return null
  }
}

export type ClaudeAiOauthTokens = {
  accessToken: string
  refreshToken: string | null
  scopes: string[]
}

/**
 * densable `il` / `EK`. Host-cached (`jfe` promise until `O0e` / cache clear).
 * Order: env `CLAUDE_CODE_OAUTH_TOKEN` via `mn`; then hover-rest `psr`
 * (bg snapshot, then FD reader with this handle) or the sync FD read; a
 * non-snapshot FD token is returned before storage; otherwise the credentials
 * handle (`readCredentials` / `claudeAiOauth` / `readAsync`) or secure storage.
 */
export async function readClaudeAiOauthFromCredentials(
  credentials: unknown,
): Promise<ClaudeAiOauthTokens | null> {
  const { getClaudeAIOAuthTokensAsync } = await import('../../utils/auth.js')
  const tokens = await getClaudeAIOAuthTokensAsync(credentials)
  if (
    typeof tokens?.accessToken !== 'string' ||
    tokens.accessToken.length === 0
  ) {
    return null
  }
  const scopes = tokens.scopes
  return {
    accessToken: tokens.accessToken,
    refreshToken:
      typeof tokens.refreshToken === 'string' ? tokens.refreshToken : null,
    scopes: Array.isArray(scopes)
      ? scopes.filter((scope): scope is string => typeof scope === 'string')
      : [],
  }
}

/** densable `xqt` persist — `Un().mutate` onto credentials bag. */
export async function writeDesignOauth(
  slot: DesignOauthSlot,
): Promise<{ success: boolean }> {
  designOauthHostSlot.of(getBootstrapSessionHost()).designOauth = slot
  try {
    const store = getSecureStorage()
    const bag = ((await store.readAsync()) ?? {}) as Record<string, unknown>
    const result = store.update({ ...bag, designOauth: slot })
    return { success: result.success }
  } catch (err) {
    logForDebugging(
      `Failed to save design OAuth tokens: ${errorMessage(err)}`,
      { level: 'error' },
    )
    return { success: false }
  }
}

const ANTHROPIC_REQUEST_ID_RE = /^req_[A-Za-z0-9_-]{1,36}$/

export type OAuthRevokeOutcome = 'acknowledged' | 'retryable' | 'not_retryable'

/** Official `Ux(header)` — verify an Anthropic `request-id` response header. */
export function isAnthropicRequestId(value: unknown): boolean {
  return typeof value === 'string' && ANTHROPIC_REQUEST_ID_RE.test(value)
}

/** Official `ikr()` — URL where the user can manually revoke active logins. */
export async function getManualRevokeSettingsUrl(): Promise<string> {
  try {
    const { getOauthConfig } = await import('../../constants/oauth.js')
    return `${getOauthConfig().CLAUDE_AI_ORIGIN}/settings/claude-code`
  } catch {
    return 'https://claude.ai/settings/claude-code'
  }
}

/** Official `$mn()` — user-facing notice when server revoke wasn't confirmed. */
export async function formatRevokeUnconfirmedMessage(): Promise<string> {
  const url = await getManualRevokeSettingsUrl()
  return `Logged out on this computer, but Anthropic didn't confirm the login was revoked. It may still work until you revoke it at ${url}`
}

/**
 * Official 2.1.326 #238 (`Fdo`) — POST TOKEN_URL/revoke, verify Anthropic
 * `request-id` header, and classify outcome as `acknowledged`, `retryable`
 * (network error / 5xx), or `not_retryable` (4xx / unstamped 2xx).
 */
export async function revokeOAuthRefreshTokenWithStatus(
  token: string,
  clientId?: string,
  tokenTypeHint = 'refresh_token',
): Promise<OAuthRevokeOutcome> {
  try {
    const { getOauthConfig } = await import('../../constants/oauth.js')
    const cfg = getOauthConfig()
    const axios = (await import('axios')).default
    const resp = await axios.post(
      `${cfg.TOKEN_URL}/revoke`,
      {
        token,
        token_type_hint: tokenTypeHint,
        client_id: clientId ?? cfg.CLIENT_ID,
      },
      { headers: { 'Content-Type': 'application/json' }, timeout: 5000 },
    )
    const headers = (resp?.headers as Record<string, unknown> | undefined) ?? {}
    if (!isAnthropicRequestId(headers['request-id'])) {
      logForDebugging(
        'OAuth token revoke answered 2xx without an Anthropic request id; not counted as acknowledged.',
        { level: 'warn' },
      )
      logEvent('tengu_feature_sad', {
        feature_name:
          'oauth_token_revoke' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'unstamped_2xx' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return 'not_retryable'
    }
    logEvent('tengu_feature_ok', {
      feature_name:
        'oauth_token_revoke' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return 'acknowledged'
  } catch (err) {
    const status =
      err !== null &&
      typeof err === 'object' &&
      'response' in err &&
      err.response !== null &&
      typeof err.response === 'object' &&
      'status' in err.response
        ? Number((err.response as { status?: unknown }).status)
        : undefined
    logForDebugging(
      `OAuth token revoke failed (status=${status ?? 'network'}); continuing with local logout.`,
      { level: 'warn' },
    )
    logEvent('tengu_feature_sad', {
      feature_name:
        'oauth_token_revoke' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      error_code:
        `http_${status ?? 'network'}` as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return status === undefined || status >= 500 ? 'retryable' : 'not_retryable'
  }
}

/**
 * Official 2.1.326 #238 — retry once when the first revoke attempt failed with
 * a retryable error (network / 5xx), matching `$Ye` before+after-wipe retry.
 */
export async function revokeOAuthRefreshTokenWithRetry(
  token: string,
  clientId?: string,
  tokenTypeHint = 'refresh_token',
  attemptFn: (
    tok: string,
    cid?: string,
    hint?: string,
  ) => Promise<OAuthRevokeOutcome> = revokeOAuthRefreshTokenWithStatus,
): Promise<OAuthRevokeOutcome> {
  const first = await attemptFn(token, clientId, tokenTypeHint)
  if (first !== 'retryable') return first
  return attemptFn(token, clientId, tokenTypeHint)
}

/**
 * densable `Fv` / `TT` — POST TOKEN_URL/revoke (with retry on transient failure),
 * continue on failure.
 */
export async function revokeOAuthRefreshToken(
  token: string,
  clientId: string,
): Promise<void> {
  await revokeOAuthRefreshTokenWithRetry(token, clientId)
}

/** densable `gkn` @195244450 — require H_e scopes. */
export function grantDesignOauthSlot(
  tokens: {
    accessToken: string
    refreshToken?: string
    expiresAt?: number
    scopes: string[]
  },
  clientId: string,
): { ok: true; slot: DesignOauthSlot } | { ok: false; message: string } {
  const missing = DESIGN_OAUTH_SCOPES.filter(s => !tokens.scopes.includes(s))
  if (missing.length > 0) {
    return {
      ok: false,
      message: `The authorization server did not grant the design scopes (missing: ${missing.join(', ')}) — the Claude Design app registration may be incomplete or out of date.`,
    }
  }
  if (!tokens.refreshToken || !tokens.expiresAt) {
    return {
      ok: false,
      message:
        'The token response was missing a refresh token or expiry — cannot store a usable design credential.',
    }
  }
  return {
    ok: true,
    slot: {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes.filter(s =>
        (DESIGN_OAUTH_SCOPES as readonly string[]).includes(s),
      ),
      clientId,
    },
  }
}

export function resetDesignOauthForTests(): void {
  designOauthHostSlot.of(getBootstrapSessionHost()).designOauth = null
}

export type DesignLoginIqtResult =
  | { ok: true; accessToken: string }
  | {
      ok: false
      reason:
        | 'interrupted'
        | 'unconfigured'
        | 'remote'
        | 'timed_out'
        | 'failed'
        | 'invalid'
        | 'save_failed'
      message: string
      cause?: string
    }

/** densable `I=300000` @195245228 */
const DESIGN_LOGIN_TIMEOUT_MS = 300_000

/**
 * densable `Iqt(r,o)` @195245230. After gates, `mM.startOAuthFlow` twin is
 * `OAuthService.startOAuthFlow` (loginWithClaudeAi + skipBrowserOpen).
 */
export async function runDesignOAuthFlow(
  signal?: AbortSignal,
  opts?: {
    onAuthUrl?: (url: string, manualUrl: string) => void
    onManualCode?: (set: (code: string, state: string) => void) => void
    /**
     * Host login passes `onAuthUrl` and must not also open a browser.
     * `/design-login` passes both callbacks and opens a browser unless the
     * session is remote.
     */
    skipBrowserOpen?: boolean
  },
): Promise<DesignLoginIqtResult> {
  if (signal?.aborted) {
    return {
      ok: false,
      reason: 'interrupted',
      message: 'Design login was interrupted.',
    }
  }
  if (!isDesignOAuthClientConfigured()) {
    return {
      ok: false,
      reason: 'unconfigured',
      message:
        'The Claude Design OAuth client is not configured in this build. Set CLAUDE_CODE_DESIGN_OAUTH_CLIENT_ID to the registered client id, or update to a build with the registered client.',
    }
  }
  if (isDesignLoginRemote() && !opts?.onManualCode) {
    return {
      ok: false,
      reason: 'remote',
      message:
        "This session is remote, so the browser can't reach the local sign-in listener. Run /design-login instead — it supports pasting the authorization code manually.",
    }
  }
  const clientId = designOAuthClientId()
  const flow = new OAuthService()
  let timedOut = false
  let cancelled = false
  const onAuthUrl = opts?.onAuthUrl
  opts?.onManualCode?.((code, state) => {
    flow.handleManualAuthCodeInput({ authorizationCode: code, state })
  })
  try {
    const tokens = await Promise.race([
      flow.startOAuthFlow(
        onAuthUrl
          ? async (manual, automatic) => {
              onAuthUrl(automatic ?? manual, manual)
            }
          : async () => {},
        {
          loginWithClaudeAi: true,
          skipProfileFetch: true,
          ...((opts?.skipBrowserOpen ?? onAuthUrl !== undefined)
            ? { skipBrowserOpen: true }
            : {}),
        },
      ),
      new Promise<never>((_, reject) => {
        const timer = setTimeout(() => {
          timedOut = true
          cancelled = true
          reject(new Error('design login timed out'))
        }, DESIGN_LOGIN_TIMEOUT_MS)
        signal?.addEventListener(
          'abort',
          () => {
            cancelled = true
            clearTimeout(timer)
            reject(new Error('design login interrupted'))
          },
          { once: true },
        )
      }),
    ])
    if (signal?.aborted) {
      return {
        ok: false,
        reason: 'interrupted',
        message: 'Design login was interrupted.',
      }
    }
    const granted = grantDesignOauthSlot(tokens, clientId)
    if (!granted.ok) {
      if (tokens.refreshToken) {
        await revokeOAuthRefreshToken(tokens.refreshToken, clientId)
      }
      return { ok: false, reason: 'invalid', message: granted.message }
    }
    if (signal?.aborted) {
      await revokeOAuthRefreshToken(granted.slot.refreshToken, clientId)
      return {
        ok: false,
        reason: 'interrupted',
        message: 'Design login was interrupted.',
      }
    }
    const saved = await writeDesignOauth(granted.slot)
    if (!saved.success) {
      await revokeOAuthRefreshToken(granted.slot.refreshToken, clientId)
      return {
        ok: false,
        reason: 'save_failed',
        message:
          'Could not save the design credential to secure storage. Retry, or run /design-login.',
      }
    }
    return { ok: true, accessToken: tokens.accessToken }
  } catch (err) {
    if (timedOut) {
      return {
        ok: false,
        reason: 'timed_out',
        message:
          'The browser authorization timed out after 5 minutes. Retry, or run /design-login for the manual flow.',
      }
    }
    if (signal?.aborted || cancelled) {
      return {
        ok: false,
        reason: 'interrupted',
        message: 'Design login was interrupted.',
      }
    }
    return {
      ok: false,
      reason: 'failed',
      cause: errorMessage(err),
      message: `The browser authorization failed (${errorMessage(err)}). Run /design-login to retry with the manual flow.`,
    }
  } finally {
    flow.cleanup()
  }
}

/** densable `m(i)` @205301656 */
export function designLoginFailureMessage(
  result: Extract<DesignLoginIqtResult, { ok: false }>,
): string {
  switch (result.reason) {
    case 'interrupted':
      return 'The sign-in was cancelled.'
    case 'unconfigured':
      return 'The Claude Design sign-in is not configured in this build.'
    case 'remote':
      return 'This session runs on a remote machine, so the browser sign-in cannot finish here.'
    case 'timed_out':
      return 'The browser sign-in timed out after five minutes. Try again.'
    case 'failed':
      return `The browser sign-in failed (${result.cause ?? 'unknown error'}). Try again.`
    case 'invalid':
      return 'The sign-in did not return a usable credential. Try again.'
    case 'save_failed':
      return 'The credential could not be saved to secure storage. Try again.'
  }
}

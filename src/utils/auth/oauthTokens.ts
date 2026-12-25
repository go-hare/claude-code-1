import { stat } from 'fs/promises'
import { join } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import {
  getOauthScopesFromFd,
  isOauthTokenFromBgSnapshot,
  setGatewayTokenFromDescriptor,
  setOauthScopesFromFd,
  setOauthTokenFromBgSnapshot,
  setOauthTokenFromFd,
} from '../../bootstrap/state.js'
import type { OAuthTokens } from '../../services/oauth/types.js'
import {
  getOAuthTokenFromFileDescriptor,
  readOAuthTokenFromFileDescriptor,
} from '../authFileDescriptor.js'
import { logForDebugging } from '../debug.js'
import { isDisklessActive } from '../disklessGuards.js'
import { getClaudeConfigHomeDir, isBareMode } from '../envUtils.js'
import { errorMessage } from '../errors.js'
import { logError } from '../log.js'
import { getSecureStorage } from '../secureStorage/index.js'
import { clearKeychainCache } from '../secureStorage/macOsKeychainHelpers.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import { isHoverRestOn } from '../storageV5/hoverRestPin.js'
import { Ip } from '../toolSchemaCache.js'
import { shouldUseClaudeAIAuth, WeakOwnerCache } from './shared.js'

// Function to store OAuth tokens in secure storage
export function saveOAuthTokensIfNeeded(tokens: OAuthTokens): {
  success: boolean
  warning?: string
  transient?: boolean
  fallbackWritten?: boolean
  fault?: {
    at: 'lock' | 'file' | 'dir' | 'keychain'
    code?: string
    landed?: boolean
  }
} {
  if (!shouldUseClaudeAIAuth(tokens.scopes)) {
    logEvent('tengu_oauth_tokens_not_claude_ai', {})
    return { success: true }
  }

  // Skip saving inference-only tokens (they come from env vars)
  if (!tokens.refreshToken || !tokens.expiresAt) {
    logEvent('tengu_oauth_tokens_inference_only', {})
    return { success: true }
  }

  const secureStorage = getSecureStorage()
  const storageBackend =
    secureStorage.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS

  try {
    const storageData = secureStorage.read() || {}
    const existingOauth = storageData.claudeAiOauth

    storageData.claudeAiOauth = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      // densable 2.1.217: refreshTokenExpiresAt feeds mAr() 3-day login warning
      refreshTokenExpiresAt:
        tokens.refreshTokenExpiresAt ??
        existingOauth?.refreshTokenExpiresAt ??
        undefined,
      scopes: tokens.scopes,
      // Profile fetch in refreshOAuthToken swallows errors and returns null on
      // transient failures (network, 5xx, rate limit). Don't clobber a valid
      // stored subscription with null — fall back to the existing value.
      subscriptionType:
        tokens.subscriptionType ?? existingOauth?.subscriptionType ?? null,
      subscriptionTypeSource:
        tokens.subscriptionTypeSource ??
        existingOauth?.subscriptionTypeSource ??
        undefined,
      subscriptionTypeVerifiedAt:
        tokens.subscriptionTypeVerifiedAt ??
        existingOauth?.subscriptionTypeVerifiedAt ??
        undefined,
      rateLimitTier:
        tokens.rateLimitTier ?? existingOauth?.rateLimitTier ?? null,
    }

    const updateStatus = secureStorage.update(storageData)

    if (updateStatus.success) {
      logEvent('tengu_oauth_tokens_saved', { storageBackend })
    } else {
      logEvent('tengu_oauth_tokens_save_failed', { storageBackend })
    }

    getClaudeAIOAuthTokens.cache?.clear?.()
    // densable G2t @180709491: lY(),Ip()
    // Ip @180712775: if(jN(),!s_())IW();else o_() — dropInFlight when s_
    Ip()
    return updateStatus
  } catch (error) {
    logError(error)
    logEvent('tengu_oauth_tokens_save_exception', {
      storageBackend,
      error: errorMessage(
        error,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return { success: false, warning: 'Failed to save OAuth tokens' }
  }
}

export type OAuthCasSaveOutcome = 'saved' | 'adopted_sibling' | 'save_failed'

/**
 * Official 2.1.337 (#332 `bOi`, `chunk-zcwbv349.js@835196`):
 * Compare-and-swap post-refresh OAuth token save that verifies the stored
 * `refreshToken` still matches `postedRefreshToken` (or is empty) before writing,
 * preventing a slow token renewal from clobbering a newer `claude auth login`.
 */
export function saveOAuthTokensWithCas(opts: {
  isCompromised: boolean
  postedRefreshToken: string
  refreshedTokens: OAuthTokens
  readStored?: () => Record<string, unknown> | null
  writeStored?: (data: Record<string, unknown>) => { success: boolean }
}): OAuthCasSaveOutcome {
  const { isCompromised, postedRefreshToken, refreshedTokens } = opts
  if (isCompromised) {
    logEvent('tengu_oauth_token_refresh_lock_compromised_post_post', {})
  }
  if (
    !refreshedTokens.accessToken ||
    !refreshedTokens.refreshToken ||
    !refreshedTokens.expiresAt
  ) {
    // Official 2.1.352 (#291): never overwrite stored credentials with empty
    // tokens from an aborted or partial refresh.
    if (!refreshedTokens.accessToken) {
      return 'save_failed'
    }
    const res = saveOAuthTokensIfNeeded(refreshedTokens)
    return res.success ? 'saved' : 'save_failed'
  }
  if (!shouldUseClaudeAIAuth(refreshedTokens.scopes)) {
    const res = saveOAuthTokensIfNeeded(refreshedTokens)
    return res.success ? 'saved' : 'save_failed'
  }

  const secureStorage = getSecureStorage()
  const storageBackend =
    secureStorage.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
  const readFn = opts.readStored ?? (() => secureStorage.read())
  const writeFn = opts.writeStored ?? (data => secureStorage.update(data))

  try {
    const current = (readFn() ?? {}) as {
      claudeAiOauth?: {
        accessToken?: string
        refreshToken?: string
        expiresAt?: number
        refreshTokenExpiresAt?: number
        scopes?: string[]
        subscriptionType?: string | null
        subscriptionTypeSource?: string
        subscriptionTypeVerifiedAt?: number
        rateLimitTier?: string | null
      } | null
      [key: string]: unknown
    }
    const existingOauth = current.claudeAiOauth
    const storedRefresh = existingOauth?.refreshToken
    const matchesPosted =
      existingOauth !== undefined &&
      existingOauth !== null &&
      (storedRefresh === '' || storedRefresh === postedRefreshToken)

    if (!matchesPosted) {
      logEvent(
        isCompromised
          ? 'tengu_oauth_refresh_compromised_cas_adopted_sibling'
          : 'tengu_oauth_refresh_save_adopted_newer_write',
        {},
      )
      getClaudeAIOAuthTokens.cache?.clear?.()
      clearKeychainCache()
      return 'adopted_sibling'
    }

    const updated = {
      ...current,
      claudeAiOauth: {
        accessToken: refreshedTokens.accessToken,
        refreshToken: refreshedTokens.refreshToken,
        expiresAt: refreshedTokens.expiresAt,
        refreshTokenExpiresAt:
          refreshedTokens.refreshTokenExpiresAt ??
          existingOauth?.refreshTokenExpiresAt ??
          undefined,
        scopes: refreshedTokens.scopes,
        subscriptionType:
          refreshedTokens.subscriptionType ??
          existingOauth?.subscriptionType ??
          null,
        subscriptionTypeSource:
          refreshedTokens.subscriptionTypeSource ??
          existingOauth?.subscriptionTypeSource ??
          undefined,
        subscriptionTypeVerifiedAt:
          refreshedTokens.subscriptionTypeVerifiedAt ??
          existingOauth?.subscriptionTypeVerifiedAt ??
          undefined,
        rateLimitTier:
          refreshedTokens.rateLimitTier ?? existingOauth?.rateLimitTier ?? null,
      },
    }
    const status = writeFn(updated)
    if (status.success) {
      logEvent('tengu_oauth_tokens_saved', { storageBackend })
      if (isCompromised) {
        logEvent('tengu_oauth_refresh_compromised_cas_saved', {})
      }
    } else {
      logEvent('tengu_oauth_tokens_save_failed', { storageBackend })
    }
    getClaudeAIOAuthTokens.cache?.clear?.()
    Ip()
    return status.success ? 'saved' : 'save_failed'
  } catch (error) {
    logError(error)
    logEvent('tengu_oauth_tokens_save_exception', {
      storageBackend,
      error: errorMessage(
        error,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return 'save_failed'
  }
}

/**
 * leftover 239 uD + credentials/<profile>.json — not ua()/keychain.
 * Throws AnthropicProfileOauthError when expired with no refresh (oRr).
 */
export function getActiveProfileAccessToken(): string | null {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { isProfileAuthActive, readProfileUserOauthAccessToken } =
    require('../anthropicProfile.js') as typeof import('../anthropicProfile.js')
  if (
    !isProfileAuthActive({
      storedClaudeAiLogin: Boolean(getClaudeAIOAuthTokens()?.accessToken),
    })
  ) {
    return null
  }
  return readProfileUserOauthAccessToken()?.token ?? null
}

/** leftover 239 zqt — refresh + workspace header + profile base_url. */
export async function getActiveProfileWire(): Promise<{
  token: string
  extraHeaders: Record<string, string>
  baseURL?: string
} | null> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const {
    getAnthropicProfileAuthKind,
    getAnthropicProfileWireOptions,
    isProfileAuthActive,
    resolveProfileUserOauthAccessToken,
  } =
    require('../anthropicProfile.js') as typeof import('../anthropicProfile.js')
  if (
    !isProfileAuthActive({
      storedClaudeAiLogin: Boolean(getClaudeAIOAuthTokens()?.accessToken),
    })
  ) {
    return null
  }
  if (getAnthropicProfileAuthKind() === 'oidc_federation') {
    const {
      getOidcFederationWireOptions,
      loadOidcFederationConfig,
      resolveOidcFederationAccessToken,
    } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../anthropicOidc.js') as typeof import('../anthropicOidc.js')
    const token = await resolveOidcFederationAccessToken()
    if (!token?.token) return null
    const config = await loadOidcFederationConfig()
    const wire = getOidcFederationWireOptions(config)
    return {
      token: token.token,
      extraHeaders: wire.extraHeaders,
      ...(wire.baseURL ? { baseURL: wire.baseURL } : {}),
    }
  }
  const token = await resolveProfileUserOauthAccessToken()
  if (!token?.token) return null
  const wire = getAnthropicProfileWireOptions()
  return {
    token: token.token,
    extraHeaders: wire?.extraHeaders ?? {},
    ...(wire?.baseURL ? { baseURL: wire.baseURL } : {}),
  }
}

export type OAuth401ForcedRefreshOutcome = 'refreshed' | 'unchanged' | 'failed'

export type Pending401HandlerEntry = {
  promise: Promise<boolean>
  callbacks: Array<(outcome: OAuth401ForcedRefreshOutcome) => void>
  outcome?: OAuth401ForcedRefreshOutcome
}

/**
 * densable `Yk`. `clear` is `O0e` (`value` undefined, `promise` null) and
 * does not reset mtime, the 401 map, or the in-flight refresh promise.
 * Left unported: lastKeychainAccessToken, lastUnusableTokenRecheckAt,
 * lastOwnSavedAccessToken, credentialsChangedOnDisk,
 * pendingOptedInRefreshChecks.
 */
class ClaudeAiOauthHostCache {
  value: OAuthTokens | null | undefined = undefined
  promise: Promise<OAuthTokens | null> | null = null
  /** Official 2.1.353 (#198): track configDir so CLAUDE_CONFIG_DIR from settings invalidates cache. */
  configDir: string | undefined = undefined
  lastCredentialsMtimeMs = 0
  /** Same-token 401 dedup. Per host, matching gold `Yk`. */
  pending401Handlers = new Map<string, Pending401HandlerEntry>()
  /** Non-retry, non-force refresh dedup. Per host, matching gold `Yk`. */
  pendingRefreshCheck: Promise<boolean> | null = null
  clear(): void {
    this.value = undefined
    this.promise = null
    this.configDir = undefined
  }
}

const claudeAiOauthHostCaches = new WeakOwnerCache(
  () => new ClaudeAiOauthHostCache(),
)

export function claudeAiOauthHostCache(): ClaudeAiOauthHostCache {
  return claudeAiOauthHostCaches.of(getBootstrapSessionHost())
}

/** densable `nc()` — `Boolean(CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)`; `"0"` stays on. */
function isProviderManagedOauthRead(): boolean {
  return Boolean(process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)
}

function isClaudeAiOauthAccess(value: unknown): value is OAuthTokens {
  if (value === null || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return typeof row.accessToken === 'string' && row.accessToken.length > 0
}

function claudeAiOauthFromData(value: unknown): OAuthTokens | null {
  return isClaudeAiOauthAccess(value) ? value : null
}

/** densable `_K` — FD scopes when the slot and env scopes are both absent. */
const FILE_DESCRIPTOR_DEFAULT_OAUTH_SCOPES = [
  'user:inference',
  'user:ccr_inference',
  'user:file_upload',
]

/**
 * densable `ck`. Non-empty `CLAUDE_CODE_OAUTH_SCOPES` parts, else `defaults`.
 * Not `scopesFromOauthEnv`: that helper's unset default is inference-only.
 */
function scopesFromOauthScopesEnv(defaults: readonly string[]): string[] {
  const parts = process.env.CLAUDE_CODE_OAUTH_SCOPES?.split(/\s+/).filter(
    part => part.length > 0,
  )
  if (parts !== undefined && parts.length > 0) return parts
  return [...defaults]
}

/** densable `ck` / `Vk` for the env token. Default remains inference-only. */
function scopesFromOauthEnv(): string[] {
  const raw = process.env.CLAUDE_CODE_OAUTH_SCOPES
  if (raw === undefined || raw.length === 0) return ['user:inference']
  const parts = raw.split(/\s+/).filter(part => part.length > 0)
  return parts.length > 0 ? parts : ['user:inference']
}

/**
 * densable `Lso() ?? ck(_K)`. An array from the FD slot is returned as
 * filtered strings, including `[]`. Nullish / non-array falls through to `ck`.
 */
function scopesForFileDescriptorToken(): string[] {
  const fromFd = getOauthScopesFromFd()
  if (Array.isArray(fromFd)) {
    return fromFd.filter(
      (scope): scope is string => typeof scope === 'string' && scope.length > 0,
    )
  }
  return scopesFromOauthScopesEnv(FILE_DESCRIPTOR_DEFAULT_OAUTH_SCOPES)
}

function inferenceOauthToken(
  accessToken: string,
  scopes: string[],
): OAuthTokens {
  return {
    accessToken,
    refreshToken: null,
    expiresAt: null,
    scopes,
    subscriptionType: process.env.CLAUDE_CODE_SUBSCRIPTION_TYPE || null,
    rateLimitTier: process.env.CLAUDE_CODE_RATE_LIMIT_TIER || null,
  }
}

/**
 * densable `yK`. FD wins unless the token came from a bg snapshot and the
 * host is not provider-managed — then storage wins and the FD token is the
 * fallback. Sync `P()`/`b()` lives in authFileDescriptor.ts
 * (`getOAuthTokenFromFileDescriptor`).
 */
function readClaudeAIOAuthTokensUncached(): OAuthTokens | null {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    return inferenceOauthToken(
      process.env.CLAUDE_CODE_OAUTH_TOKEN,
      scopesFromOauthEnv(),
    )
  }

  const oauthTokenFromFd = getOAuthTokenFromFileDescriptor()
  const providerManaged = isProviderManagedOauthRead()
  if (oauthTokenFromFd && (!isOauthTokenFromBgSnapshot() || providerManaged)) {
    return inferenceOauthToken(oauthTokenFromFd, scopesForFileDescriptorToken())
  }
  if (providerManaged) return null

  try {
    const oauthData = claudeAiOauthFromData(
      getSecureStorage().read()?.claudeAiOauth,
    )
    if (oauthData) return oauthData
  } catch (error) {
    logError(error)
  }
  if (oauthTokenFromFd) {
    return inferenceOauthToken(oauthTokenFromFd, scopesForFileDescriptorToken())
  }
  return null
}

function readClaudeAIOAuthTokens(): OAuthTokens | null {
  // --bare: API-key-only. No OAuth env tokens, no keychain, no credentials file.
  // densable `mn`: `oW()` returns before the host cache.
  if (isBareMode()) return null
  const slot = claudeAiOauthHostCache()
  const currentConfigDir = getClaudeConfigHomeDir()
  if (slot.configDir !== undefined && slot.configDir !== currentConfigDir) {
    slot.clear()
    clearKeychainCache()
  }
  if (slot.value !== undefined) return slot.value
  const value = readClaudeAIOAuthTokensUncached()
  slot.value = value
  slot.configDir = currentConfigDir
  return value
}

export const getClaudeAIOAuthTokens = Object.assign(readClaudeAIOAuthTokens, {
  cache: {
    clear(): void {
      claudeAiOauthHostCache().clear()
    },
  },
})

/**
 * Clears all OAuth token caches. Call this on 401 errors to ensure
 * the next token read comes from secure storage, not stale in-memory caches.
 * This handles the case where the local expiration check disagrees with the
 * server (e.g., due to clock corrections after token was issued).
 */
// Official 2.1.326 (#336) / 2.1.331: per-host auth state change listeners
// notified when OAuth credentials/account change or clear (login, logout, account switch).
const authStateChangeListenersHostSlot = new HostSlot<Set<() => void>>(
  () => new Set(),
)

export function subscribeAuthStateChanged(listener: () => void): () => void {
  const listeners = authStateChangeListenersHostSlot.of(
    getBootstrapSessionHost(),
  )
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function notifyAuthStateChanged(): void {
  const listeners = authStateChangeListenersHostSlot.peek(
    getBootstrapSessionHost(),
  )
  if (!listeners) return
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      // Never let a listener failure break auth transitions
    }
  }
}

export function clearOAuthTokenCache(): void {
  // Slot clear is `O0e`. Do not go through the export: a bun mock of
  // `getClaudeAIOAuthTokens` drops `.cache` and would leave `jfe` populated.
  claudeAiOauthHostCache().clear()
  getClaudeAIOAuthTokens.cache?.clear?.()
  clearKeychainCache()
  // leftover 239 o4b/DJo — login-fail / 401 cache drop includes profile A5/uzs
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { clearAnthropicProfileCaches } =
    require('../anthropicProfile.js') as typeof import('../anthropicProfile.js')
  clearAnthropicProfileCaches()
  notifyAuthStateChanged()
}

// Cross-process staleness: another CC instance may write fresh tokens to
// disk (refresh or /login), but this process's memoize caches forever.
// Without this, terminal 1's /login fixes terminal 1; terminal 2's /login
// then revokes terminal 1 server-side, and terminal 1's memoize never
// re-reads — infinite /login regress (CC-1096, GH#24317).
export async function invalidateOAuthCacheIfDiskChanged(): Promise<void> {
  if (isDisklessActive()) {
    return
  }
  try {
    const { mtimeMs } = await stat(
      join(getClaudeConfigHomeDir(), '.credentials.json'),
    )
    const slot = claudeAiOauthHostCache()
    if (mtimeMs !== slot.lastCredentialsMtimeMs) {
      slot.lastCredentialsMtimeMs = mtimeMs
      clearOAuthTokenCache()
    }
  } catch {
    // ENOENT — macOS keychain path (file deleted on migration). Clear only
    // the host oauth slot so it delegates to the keychain cache's 30s TTL
    // instead of caching forever on top. `security find-generic-password` is
    // ~15ms; bounded to once per 30s by the keychain cache.
    claudeAiOauthHostCache().clear()
  }
}

type BgAuthHandoff = {
  readHandoffCredential?: (
    path: string,
    opts: { symlinkAtPath: 'follow' | 'refuse' },
  ) => Promise<unknown>
  discardSpentCredentialFile?: (path: string) => Promise<unknown> | unknown
  readCredentials?: () => Promise<unknown>
  readAsync?: (arg?: unknown) => Promise<unknown>
  claudeAiOauth?: unknown
}

/**
 * densable `Q7r`. Requires `credentials.readHandoffCredential`. Sync
 * `P()`/`b()` lives in authFileDescriptor.ts
 * (`getOAuthTokenFromFileDescriptor`); this function is the async Q7r path.
 */
async function consumeBgAuthSnapshot(credentials: unknown): Promise<void> {
  const path = process.env.CLAUDE_BG_AUTH_SNAPSHOT_PATH
  if (!path) return
  if (credentials === null || typeof credentials !== 'object') return
  const bag = credentials as BgAuthHandoff
  if (typeof bag.readHandoffCredential !== 'function') return
  const result = await bag.readHandoffCredential.call(credentials, path, {
    symlinkAtPath: process.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST
      ? 'follow'
      : 'refuse',
  })
  if (process.env.CLAUDE_BG_AUTH_SNAPSHOT_PATH !== path) return
  if (result === null || typeof result !== 'object') return
  const state = (result as { state?: unknown }).state
  if (state === 'absent') {
    delete process.env.CLAUDE_BG_AUTH_SNAPSHOT_PATH
    return
  }
  if (state === 'read-failed') {
    const code = (result as { code?: unknown }).code
    const windows = process.platform === 'win32'
    if (
      code !== 'EBUSY' &&
      code !== 'EPERM' &&
      !(code === 'EACCES' && windows)
    ) {
      delete process.env.CLAUDE_BG_AUTH_SNAPSHOT_PATH
    }
    logForDebugging(
      `Failed to consume bg auth snapshot: ${
        typeof code === 'string' ? code : 'unknown error'
      }`,
      { level: 'warn' },
    )
    return
  }
  if (state !== 'present') return
  delete process.env.CLAUDE_BG_AUTH_SNAPSHOT_PATH
  if (typeof bag.discardSpentCredentialFile === 'function') {
    void Promise.resolve()
      .then(() => bag.discardSpentCredentialFile?.call(credentials, path))
      .catch(() => {})
  }
  try {
    const contents = (result as { contents?: unknown }).contents
    const parsed = JSON.parse(
      typeof contents === 'string' ? contents : '',
    ) as Record<string, unknown>
    if (typeof parsed.gatewayToken === 'string' && parsed.gatewayToken) {
      setGatewayTokenFromDescriptor(parsed.gatewayToken)
      logForDebugging('Consumed gateway token from bg auth snapshot')
      return
    }
    if (typeof parsed.accessToken !== 'string' || !parsed.accessToken) {
      logForDebugging('bg auth snapshot missing accessToken', {
        level: 'warn',
      })
      return
    }
    setOauthTokenFromFd(parsed.accessToken)
    setOauthTokenFromBgSnapshot(true)
    if (Array.isArray(parsed.scopes) && parsed.scopes.length > 0) {
      setOauthScopesFromFd(parsed.scopes)
    }
    if (parsed.subscriptionType) {
      process.env.CLAUDE_CODE_SUBSCRIPTION_TYPE = String(
        parsed.subscriptionType,
      )
    }
    if (parsed.rateLimitTier) {
      process.env.CLAUDE_CODE_RATE_LIMIT_TIER = String(parsed.rateLimitTier)
    }
    logForDebugging('Consumed bg auth snapshot from sockDir')
  } catch (error) {
    logForDebugging(
      `Failed to consume bg auth snapshot: ${errorMessage(error)}`,
      { level: 'warn' },
    )
  }
}

/** densable `psr` — `Q7r` then `Z7r` (`F` with the credentials handle). */
async function readOauthFileDescriptorSnapshot(
  credentials: unknown,
): Promise<string | null> {
  await consumeBgAuthSnapshot(credentials)
  return readOAuthTokenFromFileDescriptor(credentials)
}

function oauthFromCredentialRead(result: unknown): OAuthTokens | null {
  if (result !== null && typeof result === 'object' && 'state' in result) {
    if ((result as { state?: unknown }).state !== 'present') return null
    const data = (result as { data?: unknown }).data
    if (data === null || typeof data !== 'object') return null
    return claudeAiOauthFromData(
      (data as { claudeAiOauth?: unknown }).claudeAiOauth,
    )
  }
  return null
}

/**
 * Hover-rest handle read. Gold `ue(e).read()` calls `readCredentials()`.
 * Local handles also carry `claudeAiOauth` or `readAsync` (secure storage).
 * `undefined` means this value has no reader.
 */
async function readCredentialsHandle(
  credentials: unknown,
): Promise<OAuthTokens | null | undefined> {
  if (credentials === null || typeof credentials !== 'object') return undefined
  const bag = credentials as BgAuthHandoff
  if (typeof bag.readCredentials === 'function') {
    return oauthFromCredentialRead(await bag.readCredentials.call(credentials))
  }
  const direct = claudeAiOauthFromData(bag.claudeAiOauth)
  if (direct) return direct
  if (typeof bag.readAsync === 'function') {
    const stored = await bag.readAsync.call(credentials, credentials)
    if (stored === null || typeof stored !== 'object') return null
    return claudeAiOauthFromData(
      (stored as { claudeAiOauth?: unknown }).claudeAiOauth,
    )
  }
  if ('claudeAiOauth' in bag) return null
  return undefined
}

async function readStoredClaudeAiOauth(
  credentials: unknown,
): Promise<OAuthTokens | null> {
  if (isHoverRestOn() && credentials !== undefined) {
    const fromHandle = await readCredentialsHandle(credentials)
    if (fromHandle !== undefined) return fromHandle
  }
  const oauthData = claudeAiOauthFromData(
    (await getSecureStorage().readAsync())?.claudeAiOauth,
  )
  return oauthData
}

/**
 * densable `EK`. Env, then `psr` (hover-rest + handle) or sync FD, then
 * storage. A non-snapshot FD token is returned through `mn` before storage.
 * Provider-managed reads never fall through to storage.
 */
async function readClaudeAIOAuthTokensAsyncUncached(
  credentials?: unknown,
): Promise<OAuthTokens | null> {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return readClaudeAIOAuthTokens()
  const fdToken =
    isHoverRestOn() && credentials !== undefined
      ? await readOauthFileDescriptorSnapshot(credentials)
      : getOAuthTokenFromFileDescriptor()
  const providerManaged = isProviderManagedOauthRead()
  if (fdToken && (!isOauthTokenFromBgSnapshot() || providerManaged)) {
    return readClaudeAIOAuthTokens()
  }
  if (providerManaged) return null
  try {
    const stored = await readStoredClaudeAiOauth(credentials)
    if (stored?.accessToken) return stored
  } catch (error) {
    logError(error)
  }
  if (fdToken) return readClaudeAIOAuthTokens()
  return null
}

/**
 * densable `il`. Bare mode skips the cache. An in-flight or settled promise
 * is reused until `O0e` / `cache.clear()`. Rejection drops only that promise.
 */
export async function getClaudeAIOAuthTokensAsync(
  credentials?: unknown,
): Promise<OAuthTokens | null> {
  if (isBareMode()) return null
  const slot = claudeAiOauthHostCache()
  const currentConfigDir = getClaudeConfigHomeDir()
  if (slot.configDir !== undefined && slot.configDir !== currentConfigDir) {
    slot.clear()
    clearKeychainCache()
  }
  if (slot.promise) return slot.promise
  slot.configDir = currentConfigDir
  const pending = readClaudeAIOAuthTokensAsyncUncached(credentials)
  slot.promise = pending
  void pending.catch(() => {
    if (slot.promise === pending) slot.promise = null
  })
  return pending
}

/**
 * Official FJo / eRn (#773) — roll back a refused sign-in so an organization-pinned
 * session never leaves a refused org's OAuth token stored on disk or live in memory.
 */
export async function rollbackRefusedSignIn(): Promise<{
  cleared: boolean
}> {
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN
  clearOAuthTokenCache()
  let cleared = true
  try {
    const storage = getSecureStorage()
    const data = (await storage.readAsync?.()) ?? storage.read()
    if (data && 'claudeAiOauth' in data) {
      const { claudeAiOauth: _drop, ...rest } = data as Record<string, unknown>
      if (Object.keys(rest).length === 0) {
        cleared = storage.delete()
      } else {
        const res = storage.update(rest)
        cleared = res.success
      }
    }
  } catch (err) {
    logError(err)
    cleared = false
  } finally {
    clearOAuthTokenCache()
  }
  return { cleared }
}

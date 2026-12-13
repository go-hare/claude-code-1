import chalk from 'chalk'
import { execa } from 'execa'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { getAPIProvider } from 'src/utils/model/providers.js'
import { preferThirdPartyAuthentication } from '../../bootstrap/state.js'
import { getApiKeyFromFileDescriptor } from '../authFileDescriptor.js'
import {
  maybeRemoveApiKeyFromMacOSKeychainThrows,
  normalizeApiKeyForConfig,
} from '../authPortable.js'
import { isHostManagedProviderAuth } from '../aws.js'
import { getGlobalConfig, saveGlobalConfig } from '../config/storage.js'
import { checkHasTrustDialogAccepted } from '../config/trust.js'
import { logAntError, logForDebugging } from '../debug.js'
import { isBareMode, isEnvTruthy, isRunningOnHomespace } from '../envUtils.js'
import { errorMessage } from '../errors.js'
import { execSyncWithDefaults_DEPRECATED } from '../execFileNoThrow.js'
import { decodeJwtExpiry } from '../jwtExpiry.js'
import { logError } from '../log.js'
import { resolveApiKeyHelperTtlMs } from '../residualMsEnvGates.js'
import {
  clearLegacyApiKeyPrefetch,
  getLegacyApiKeyPrefetchResult,
} from '../secureStorage/keychainPrefetch.js'
import {
  getMacOsKeychainStorageServiceName,
  getUsername,
} from '../secureStorage/macOsKeychainHelpers.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from '../settings/settings.js'
import { type ApiKeySource, isManagedOAuthContext } from './shared.js'

export function getAnthropicApiKey(): null | string {
  const { key } = getAnthropicApiKeyWithSource()
  return key
}

export function hasAnthropicApiKeyAuth(): boolean {
  const { key, source } = getAnthropicApiKeyWithSource({
    skipRetrievingKeyFromApiKeyHelper: true,
  })
  return key !== null && source !== 'none'
}

export function getAnthropicApiKeyWithSource(
  opts: { skipRetrievingKeyFromApiKeyHelper?: boolean } = {},
): {
  key: null | string
  source: ApiKeySource
} {
  // --bare: hermetic auth. Only ANTHROPIC_API_KEY env or apiKeyHelper from
  // the --settings flag. Never touches keychain, config file, or approval
  // lists. 3P (Bedrock/Vertex/Foundry) uses provider creds, not this path.
  if (isBareMode()) {
    if (process.env.ANTHROPIC_API_KEY) {
      return { key: process.env.ANTHROPIC_API_KEY, source: 'ANTHROPIC_API_KEY' }
    }
    if (getConfiguredApiKeyHelper()) {
      return {
        key: opts.skipRetrievingKeyFromApiKeyHelper
          ? null
          : getApiKeyFromApiKeyHelperCached(),
        source: 'apiKeyHelper',
      }
    }
    return { key: null, source: 'none' }
  }

  // On homespace, don't use ANTHROPIC_API_KEY (use Console key instead)
  // https://anthropic.slack.com/archives/C08428WSLKV/p1747331773214779
  const apiKeyEnv = isRunningOnHomespace()
    ? undefined
    : process.env.ANTHROPIC_API_KEY

  // Always check for direct environment variable when the user ran claude --print.
  // This is useful for CI, etc.
  if (preferThirdPartyAuthentication() && apiKeyEnv) {
    return {
      key: apiKeyEnv,
      source: 'ANTHROPIC_API_KEY',
    }
  }

  if (isEnvTruthy(process.env.CI) || process.env.NODE_ENV === 'test') {
    // Check for API key from file descriptor first
    const apiKeyFromFd = getApiKeyFromFileDescriptor()
    if (apiKeyFromFd) {
      return {
        key: apiKeyFromFd,
        source: 'ANTHROPIC_API_KEY',
      }
    }

    if (
      !apiKeyEnv &&
      !process.env.CLAUDE_CODE_OAUTH_TOKEN &&
      !process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
    ) {
      // densable: source-only probes (isAnthropicAuthEnabled / hasAnthropicApiKeyAuth
      // pass skipRetrievingKeyFromApiKeyHelper) must not require CI keys —
      // getUserContext #5 email injection calls getOauthAccountInfo soft-path.
      if (opts.skipRetrievingKeyFromApiKeyHelper) {
        return { key: null, source: 'none' }
      }
      throw new Error(
        'ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN env var is required',
      )
    }

    if (apiKeyEnv) {
      return {
        key: apiKeyEnv,
        source: 'ANTHROPIC_API_KEY',
      }
    }

    // OAuth token is present but this function returns API keys only
    return {
      key: null,
      source: 'none',
    }
  }
  // Check for ANTHROPIC_API_KEY before checking the apiKeyHelper or /login-managed key
  if (
    apiKeyEnv &&
    getGlobalConfig().customApiKeyResponses?.approved?.includes(
      normalizeApiKeyForConfig(apiKeyEnv),
    )
  ) {
    return {
      key: apiKeyEnv,
      source: 'ANTHROPIC_API_KEY',
    }
  }

  // Check for API key from file descriptor
  const apiKeyFromFd = getApiKeyFromFileDescriptor()
  if (apiKeyFromFd) {
    return {
      key: apiKeyFromFd,
      source: 'ANTHROPIC_API_KEY',
    }
  }

  // Check for apiKeyHelper — use sync cache, never block
  const apiKeyHelperCommand = getConfiguredApiKeyHelper()
  if (apiKeyHelperCommand) {
    if (opts.skipRetrievingKeyFromApiKeyHelper) {
      return {
        key: null,
        source: 'apiKeyHelper',
      }
    }
    // Cache may be cold (helper hasn't finished yet). Return null with
    // source='apiKeyHelper' rather than falling through to keychain —
    // apiKeyHelper must win. Callers needing a real key must await
    // getApiKeyFromApiKeyHelper() first (client.ts, useApiKeyVerification do).
    return {
      key: getApiKeyFromApiKeyHelperCached(),
      source: 'apiKeyHelper',
    }
  }

  const apiKeyFromConfigOrMacOSKeychain = getApiKeyFromConfigOrMacOSKeychain()
  if (apiKeyFromConfigOrMacOSKeychain) {
    return apiKeyFromConfigOrMacOSKeychain
  }

  return {
    key: null,
    source: 'none',
  }
}

/**
 * Get the configured apiKeyHelper from settings.
 * In bare mode, only the --settings flag source is consulted — apiKeyHelper
 * from ~/.claude/settings.json or project settings is ignored.
 */
export function getConfiguredApiKeyHelper(): string | undefined {
  // Official RN: host-managed provider auth ignores settings apiKeyHelper.
  if (isHostManagedProviderAuth()) {
    return undefined
  }
  if (isBareMode()) {
    return getSettingsForSource('flagSettings')?.apiKeyHelper
  }
  const mergedSettings = getSettings_DEPRECATED() || {}
  if (mergedSettings.apiKeyHelper) {
    return mergedSettings.apiKeyHelper
  }
  try {
    const { resolveRemoteHelperTier } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../settings/remoteSettingsState.js') as typeof import('../settings/remoteSettingsState.js')
    return resolveRemoteHelperTier()?.apiKeyHelper
  } catch {
    return undefined
  }
}

/**
 * Check if the configured apiKeyHelper comes from project settings (projectSettings or localSettings)
 */
function isApiKeyHelperFromProjectOrLocalSettings(): boolean {
  const apiKeyHelper = getConfiguredApiKeyHelper()
  if (!apiKeyHelper) {
    return false
  }

  const projectSettings = getSettingsForSource('projectSettings')
  const localSettings = getSettingsForSource('localSettings')
  return (
    projectSettings?.apiKeyHelper === apiKeyHelper ||
    localSettings?.apiKeyHelper === apiKeyHelper
  )
}

/**
 * Calculate TTL in milliseconds for the API key helper cache
 * Uses CLAUDE_CODE_API_KEY_HELPER_TTL_MS env var if set and valid,
 * otherwise defaults to 5 minutes.
 * Official obc densable via resolveApiKeyHelperTtlMs.
 */
export function calculateApiKeyHelperTTL(): number {
  const { ttlMs, invalidRaw } = resolveApiKeyHelperTtlMs()
  if (invalidRaw !== undefined) {
    logForDebugging(
      `Found CLAUDE_CODE_API_KEY_HELPER_TTL_MS env var, but it was not a valid number. Got ${invalidRaw}`,
      { level: 'error' },
    )
  }
  return ttlMs
}

/** densable bR — JWT near-expiry buffer for official QK. */
export const API_KEY_HELPER_JWT_REFRESH_BUFFER_MS = 30_000

/**
 * densable QK — helper cache is still usable for JWT-idle purposes.
 * na = decodeJwtExpiry (W as cwc). No exp → still valid (TTL/SWR only).
 */
export function isApiKeyHelperJwtCacheValid(cache: {
  value: string
  timestamp: number
}): boolean {
  const exp = decodeJwtExpiry(cache.value)
  if (exp === null) return true
  const refreshAt = exp * 1000 - API_KEY_HELPER_JWT_REFRESH_BUFFER_MS
  if (cache.timestamp >= refreshAt) return true
  return Date.now() < refreshAt
}

/**
 * densable ie() && Hs() && !dr() — first-party helper JWT force-refresh gate.
 * ie = getAPIProvider()==="firstParty" (X as eCc).
 * Hs = !uo() && source==="apiKeyHelper" (skip execute). uo = managed OAuth.
 * dr = ga()?void 0:ANTHROPIC_AUTH_TOKEN. ga = homespace.
 */
function shouldForceRefreshApiKeyHelperJwt(): boolean {
  if (getAPIProvider() !== 'firstParty') return false
  if (isManagedOAuthContext()) return false
  const { source } = getAnthropicApiKeyWithSource({
    skipRetrievingKeyFromApiKeyHelper: true,
  })
  if (source !== 'apiKeyHelper') return false
  const authToken = isRunningOnHomespace()
    ? undefined
    : process.env.ANTHROPIC_AUTH_TOKEN
  return !authToken
}

// Async API key helper with sync cache for non-blocking reads.
// Epoch bumps on clearApiKeyHelperCache() — orphaned executions check their
// captured epoch before touching host state so a settings-change or 401-retry
// mid-flight can't clobber the newer cache/inflight.
type ApiKeyHelperHostState = {
  cache: { value: string; timestamp: number } | null
  inflight: {
    promise: Promise<string | null>
    // Only set on cold launches (user is waiting); null for SWR background refreshes.
    startedAt: number | null
  } | null
  epoch: number
}

const apiKeyHelperHostStates = new HostSlot<ApiKeyHelperHostState>(() => ({
  cache: null,
  inflight: null,
  epoch: 0,
}))

function getApiKeyHelperHostState(): ApiKeyHelperHostState {
  return apiKeyHelperHostStates.of(getBootstrapSessionHost())
}

export function getApiKeyHelperElapsedMs(): number {
  const startedAt = getApiKeyHelperHostState().inflight?.startedAt
  return startedAt ? Date.now() - startedAt : 0
}

export async function getApiKeyFromApiKeyHelper(
  isNonInteractiveSession: boolean,
): Promise<string | null> {
  if (!getConfiguredApiKeyHelper()) return null
  const state = getApiKeyHelperHostState()
  const ttl = calculateApiKeyHelperTTL()
  if (state.cache) {
    // Official IR: !QK(cache)&&ie()&&Hs()&&!dr() → await Yw(..., true).
    if (
      !isApiKeyHelperJwtCacheValid(state.cache) &&
      shouldForceRefreshApiKeyHelperJwt()
    ) {
      if (state.inflight) return state.inflight.promise
      state.inflight = {
        promise: _runAndCache(
          isNonInteractiveSession,
          true,
          state.epoch,
          state,
        ),
        startedAt: Date.now(),
      }
      return state.inflight.promise
    }
    if (Date.now() - state.cache.timestamp < ttl) {
      return state.cache.value
    }
    // Stale — return stale value now, refresh in the background.
    // `??=` banned here by eslint no-nullish-assign-object-call (bun bug).
    if (!state.inflight) {
      state.inflight = {
        promise: _runAndCache(
          isNonInteractiveSession,
          false,
          state.epoch,
          state,
        ),
        startedAt: null,
      }
    }
    return state.cache.value
  }
  // Cold cache — deduplicate concurrent calls
  if (state.inflight) return state.inflight.promise
  state.inflight = {
    promise: _runAndCache(isNonInteractiveSession, true, state.epoch, state),
    startedAt: Date.now(),
  }
  return state.inflight.promise
}

async function _runAndCache(
  isNonInteractiveSession: boolean,
  isCold: boolean,
  epoch: number,
  state: ApiKeyHelperHostState,
): Promise<string | null> {
  try {
    const value = await _executeApiKeyHelper(isNonInteractiveSession)
    if (epoch !== state.epoch) return value
    if (value !== null) {
      state.cache = { value, timestamp: Date.now() }
    }
    return value
  } catch (e) {
    if (epoch !== state.epoch) return ' '
    const detail = e instanceof Error ? e.message : String(e)
    console.error(chalk.red(`apiKeyHelper failed: ${detail}`))
    logForDebugging(`Error getting API key from apiKeyHelper: ${detail}`, {
      level: 'error',
    })
    // SWR path: a transient failure shouldn't replace a working key with
    // the ' ' sentinel — keep serving the stale value and bump timestamp
    // so we don't hammer-retry every call.
    if (!isCold && state.cache && state.cache.value !== ' ') {
      state.cache = { ...state.cache, timestamp: Date.now() }
      return state.cache.value
    }
    // Cold cache or prior error — cache ' ' so callers don't fall back to OAuth
    state.cache = { value: ' ', timestamp: Date.now() }
    return ' '
  } finally {
    if (epoch === state.epoch) {
      state.inflight = null
    }
  }
}

/**
 * Official 2.1.332 #40 (`Ogo` in `chunk-pwfx0pgy.js`): execute a shell helper
 * command with a hard timeout that destroys inherited stdout/stderr pipes and
 * escalates SIGTERM -> SIGKILL so a helper (or grandchild holding stdio open)
 * that runs past its time limit never hangs the caller.
 */
export async function execHelperCommandWithHardTimeout(
  command: string,
  opts: {
    timeoutMs: number
    shell?: boolean
    args?: string[]
    cwd?: string
    env?: Record<string, string | undefined>
    extendEnv?: boolean
    forceKillAfterMs?: number
  },
): Promise<{
  failed: boolean
  timedOut: boolean
  exitCode?: number
  signal?: string
  stdout: string
  stderr: string
}> {
  const {
    timeoutMs,
    shell = true,
    args,
    cwd,
    env,
    extendEnv,
    forceKillAfterMs = 5_000,
  } = opts
  const envOpts =
    env !== undefined ? { env, extendEnv: extendEnv ?? false } : {}
  const subprocess =
    shell || !args
      ? execa(command, {
          shell: true,
          ...(cwd !== undefined ? { cwd } : {}),
          ...envOpts,
          timeout: timeoutMs,
          killSignal: 'SIGTERM',
          forceKillAfterTimeout: forceKillAfterMs,
          reject: false,
        })
      : execa(command, args, {
          ...(cwd !== undefined ? { cwd } : {}),
          ...envOpts,
          timeout: timeoutMs,
          killSignal: 'SIGTERM',
          forceKillAfterTimeout: forceKillAfterMs,
          reject: false,
        })

  let hardTimer: ReturnType<typeof setTimeout> | undefined
  let timedOutByGuard = false
  let partialStdout = ''
  let partialStderr = ''
  subprocess.stdout?.on('data', (chunk: Buffer | string) => {
    partialStdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  })
  subprocess.stderr?.on('data', (chunk: Buffer | string) => {
    partialStderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
  })

  const guardPromise = new Promise<{
    failed: boolean
    timedOut: boolean
    exitCode?: number
    signal?: string
    stdout: string
    stderr: string
  }>(resolve => {
    hardTimer = setTimeout(() => {
      timedOutByGuard = true
      try {
        subprocess.kill('SIGTERM')
      } catch {
        // ignore kill errors
      }
      const sigkillTimer = setTimeout(() => {
        try {
          subprocess.kill('SIGKILL')
        } catch {
          // ignore
        }
      }, forceKillAfterMs)
      sigkillTimer.unref?.()
      // Destroy pipes on next tick so an inherited grandchild holding stdout/stderr
      // open cannot keep the awaited promise pending forever (gold `soFar()`).
      setTimeout(() => {
        try {
          subprocess.stdout?.destroy()
          subprocess.stderr?.destroy()
        } catch {
          // ignore
        }
        resolve({
          failed: true,
          timedOut: true,
          signal: 'SIGTERM',
          stdout: partialStdout,
          stderr: partialStderr,
        })
      }, 0).unref?.()
    }, timeoutMs)
    hardTimer.unref?.()
  })

  try {
    const execaPromise = subprocess.then(res => ({
      failed: res.failed,
      timedOut: Boolean(res.timedOut),
      exitCode: typeof res.exitCode === 'number' ? res.exitCode : undefined,
      signal: typeof res.signal === 'string' ? res.signal : undefined,
      stdout:
        typeof res.stdout === 'string' ? res.stdout : String(res.stdout ?? ''),
      stderr:
        typeof res.stderr === 'string' ? res.stderr : String(res.stderr ?? ''),
    }))
    const result = await Promise.race([execaPromise, guardPromise])
    if (timedOutByGuard) {
      // Prevent unhandled rejection if execa settles later
      void execaPromise.catch(() => {})
    }
    return result
  } finally {
    if (hardTimer !== undefined) {
      clearTimeout(hardTimer)
    }
  }
}

async function _executeApiKeyHelper(
  isNonInteractiveSession: boolean,
): Promise<string | null> {
  const apiKeyHelper = getConfiguredApiKeyHelper()
  if (!apiKeyHelper) {
    return null
  }

  if (isApiKeyHelperFromProjectOrLocalSettings()) {
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !isNonInteractiveSession) {
      const error = new Error(
        `Security: apiKeyHelper executed before workspace trust is confirmed. If you see this message, post in ${MACRO.FEEDBACK_CHANNEL}.`,
      )
      logAntError('apiKeyHelper invoked before trust check', error)
      logEvent('tengu_apiKeyHelper_missing_trust11', {})
      return null
    }
  }

  const { stripAdminConsoleBaseUrlFromSubprocessEnv } = await import(
    '../managedEnv.js'
  )
  const helperEnv = stripAdminConsoleBaseUrlFromSubprocessEnv(process.env)
  const result = await execHelperCommandWithHardTimeout(apiKeyHelper, {
    shell: true,
    env: helperEnv,
    extendEnv: false,
    timeoutMs: 10 * 60 * 1000,
  })
  if (result.failed) {
    // reject:false — execa resolves on exit≠0/timeout, stderr is on result
    const why = result.timedOut ? 'timed out' : `exited ${result.exitCode}`
    const stderr = result.stderr?.trim()
    throw new Error(stderr ? `${why}: ${stderr}` : why)
  }
  const stdout = result.stdout?.trim()
  if (!stdout) {
    throw new Error('did not return a value')
  }
  return stdout
}

/**
 * Sync cache reader — returns the last fetched apiKeyHelper value without executing.
 * Returns stale values to match SWR semantics of the async reader.
 * Returns null only if the async fetch hasn't completed yet.
 */
export function getApiKeyFromApiKeyHelperCached(): string | null {
  return getApiKeyHelperHostState().cache?.value ?? null
}

export function clearApiKeyHelperCache(): void {
  const state = getApiKeyHelperHostState()
  state.epoch++
  state.cache = null
  state.inflight = null
}

export function prefetchApiKeyFromApiKeyHelperIfSafe(
  isNonInteractiveSession: boolean,
): void {
  // Skip if trust not yet accepted — the inner _executeApiKeyHelper check
  // would catch this too, but would fire a false-positive analytics event.
  if (
    isApiKeyHelperFromProjectOrLocalSettings() &&
    !checkHasTrustDialogAccepted()
  ) {
    return
  }
  void getApiKeyFromApiKeyHelper(isNonInteractiveSession)
}

type ApiKeyFromConfigOrKeychainResult = {
  key: string
  source: ApiKeySource
} | null

const apiKeyFromConfigOrKeychainCacheSlot = new HostSlot<{
  cache: Map<unknown, ApiKeyFromConfigOrKeychainResult>
}>(() => ({ cache: new Map() }))

function readApiKeyFromConfigOrMacOSKeychainUncached(): ApiKeyFromConfigOrKeychainResult {
  if (isBareMode()) return null
  // TODO: migrate to SecureStorage
  if (process.platform === 'darwin') {
    // keychainPrefetch.ts fires this read at main.tsx top-level in parallel
    // with module imports. If it completed, use that instead of spawning a
    // sync `security` subprocess here (~33ms).
    const prefetch = getLegacyApiKeyPrefetchResult()
    if (prefetch) {
      if (prefetch.stdout) {
        return { key: prefetch.stdout, source: '/login managed key' }
      }
      // Prefetch completed with no key — fall through to config, not keychain.
    } else {
      const storageServiceName = getMacOsKeychainStorageServiceName()
      try {
        const result = execSyncWithDefaults_DEPRECATED(
          `security find-generic-password -a $USER -w -s "${storageServiceName}"`,
        )
        if (result) {
          return { key: result, source: '/login managed key' }
        }
      } catch (e) {
        logError(e)
      }
    }
  }

  const config = getGlobalConfig()
  if (!config.primaryApiKey) {
    return null
  }

  return { key: config.primaryApiKey, source: '/login managed key' }
}

function getApiKeyFromConfigOrMacOSKeychainImpl(): ApiKeyFromConfigOrKeychainResult {
  const map = apiKeyFromConfigOrKeychainCacheSlot.of(
    getBootstrapSessionHost(),
  ).cache
  if (map.has(undefined)) {
    return map.get(undefined) ?? null
  }
  const result = readApiKeyFromConfigOrMacOSKeychainUncached()
  map.set(undefined, result)
  return result
}

Object.defineProperty(getApiKeyFromConfigOrMacOSKeychainImpl, 'cache', {
  get: () =>
    apiKeyFromConfigOrKeychainCacheSlot.of(getBootstrapSessionHost()).cache,
  set: (next: Map<unknown, ApiKeyFromConfigOrKeychainResult>) => {
    apiKeyFromConfigOrKeychainCacheSlot.of(getBootstrapSessionHost()).cache =
      next
  },
  configurable: true,
  enumerable: true,
})

/** @private Use {@link getAnthropicApiKey} or {@link getAnthropicApiKeyWithSource} */
export const getApiKeyFromConfigOrMacOSKeychain =
  getApiKeyFromConfigOrMacOSKeychainImpl as unknown as (() => ApiKeyFromConfigOrKeychainResult) & {
    cache: Map<unknown, ApiKeyFromConfigOrKeychainResult>
  }

function isValidApiKey(apiKey: string): boolean {
  // Only allow alphanumeric characters, dashes, and underscores
  return /^[a-zA-Z0-9-_]+$/.test(apiKey)
}

export async function saveApiKey(apiKey: string): Promise<void> {
  if (!isValidApiKey(apiKey)) {
    throw new Error(
      'Invalid API key format. API key must contain only alphanumeric characters, dashes, and underscores.',
    )
  }

  // Store as primary API key
  await maybeRemoveApiKeyFromMacOSKeychain()
  let savedToKeychain = false
  if (process.platform === 'darwin') {
    try {
      // TODO: migrate to SecureStorage
      const storageServiceName = getMacOsKeychainStorageServiceName()
      const username = getUsername()

      // Convert to hexadecimal to avoid any escaping issues
      const hexValue = Buffer.from(apiKey, 'utf-8').toString('hex')

      // Use security's interactive mode (-i) with -X (hexadecimal) option
      // This ensures credentials never appear in process command-line arguments
      // Process monitors only see "security -i", not the password
      const command = `add-generic-password -U -a "${username}" -s "${storageServiceName}" -X "${hexValue}"\n`

      await execa('security', ['-i'], {
        input: command,
        reject: false,
      })

      logEvent('tengu_api_key_saved_to_keychain', {})
      savedToKeychain = true
    } catch (e) {
      logError(e)
      logEvent('tengu_api_key_keychain_error', {
        error: errorMessage(
          e,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      logEvent('tengu_api_key_saved_to_config', {})
    }
  } else {
    logEvent('tengu_api_key_saved_to_config', {})
  }

  const normalizedKey = normalizeApiKeyForConfig(apiKey)

  // Save config with all updates
  saveGlobalConfig(current => {
    const approved = current.customApiKeyResponses?.approved ?? []
    return {
      ...current,
      // Only save to config if keychain save failed or not on darwin
      primaryApiKey: savedToKeychain ? current.primaryApiKey : apiKey,
      customApiKeyResponses: {
        ...current.customApiKeyResponses,
        approved: approved.includes(normalizedKey)
          ? approved
          : [...approved, normalizedKey],
        rejected: current.customApiKeyResponses?.rejected ?? [],
      },
    }
  })

  // Clear memo cache
  getApiKeyFromConfigOrMacOSKeychain.cache.clear?.()
  clearLegacyApiKeyPrefetch()
}

export function isCustomApiKeyApproved(apiKey: string): boolean {
  const config = getGlobalConfig()
  const normalizedKey = normalizeApiKeyForConfig(apiKey)
  return (
    config.customApiKeyResponses?.approved?.includes(normalizedKey) ?? false
  )
}

export async function removeApiKey(): Promise<void> {
  await maybeRemoveApiKeyFromMacOSKeychain()

  // Also remove from config instead of returning early, for older clients
  // that set keys before we supported keychain.
  saveGlobalConfig(current => ({
    ...current,
    primaryApiKey: undefined,
  }))

  // Clear memo cache
  getApiKeyFromConfigOrMacOSKeychain.cache.clear?.()
  clearLegacyApiKeyPrefetch()
}

async function maybeRemoveApiKeyFromMacOSKeychain(): Promise<void> {
  try {
    await maybeRemoveApiKeyFromMacOSKeychainThrows()
  } catch (e) {
    logError(e)
  }
}

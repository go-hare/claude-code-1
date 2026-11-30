import type {
  OAuthClientInformationFull,
  OAuthDiscoveryState,
} from '@modelcontextprotocol/client'
import { mkdir } from 'fs/promises'
import { join } from 'path'
import { getClaudeConfigHomeDir } from '../../../utils/envUtils.js'
import { errorMessage, getErrnoCode } from '../../../utils/errors.js'
import * as lockfile from '../../../utils/lockfile.js'
import { logMCPDebug } from '../../../utils/log.js'
import {
  getSecureStorage,
  SECURE_STORAGE_READ_FAILED,
  type SecureStorageReadFailed,
} from '../../../utils/secureStorage/index.js'
import type { SecureStorageData } from '../../../utils/secureStorage/types.js'
import {
  getBootstrapSessionHost,
  HostSlot,
} from '../../../utils/sessionRoot.js'
import { sleep } from '../../../utils/sleep.js'
import type { McpHTTPServerConfig, McpSSEServerConfig } from '../types.js'
import { isXaaEnabled } from '../xaaIdpLogin.js'
import {
  getServerKey,
  McpCredentialStoreUnavailableError,
  type OAuthProviderContext,
  type OAuthTokensWithIssuer,
} from './errorsAndKeys.js'

const KEYCHAIN_STRICT_FAILED_TTL_MS = 1000
const KEYCHAIN_STRICT_EMPTY_TTL_MS = 30_000
const MAX_LOCK_RETRIES = 5

type StrictReadProbeState = {
  inFlight: Promise<SecureStorageData | null | SecureStorageReadFailed> | null
  verdict: 'failed' | 'empty' | undefined
  settledAt: number
  seenPopulated: boolean
  generation: number
  keychainOnly: {
    inFlight: Promise<SecureStorageData | null | SecureStorageReadFailed> | null
    verdict: 'failed' | 'answered' | undefined
    settledAt: number
  }
}

function createStrictReadProbeState(): StrictReadProbeState {
  return {
    inFlight: null,
    verdict: undefined,
    settledAt: 0,
    seenPopulated: false,
    generation: 0,
    keychainOnly: {
      inFlight: null,
      verdict: undefined,
      settledAt: 0,
    },
  }
}

const strictReadProbeSlot = new HostSlot<StrictReadProbeState>(
  createStrictReadProbeState,
)

function getStrictReadProbeState(): StrictReadProbeState {
  return strictReadProbeSlot.of(getBootstrapSessionHost())
}

export function resetCredentialStoreStrictProbeState(): void {
  strictReadProbeSlot.drop(getBootstrapSessionHost())
}

function isEmptyStorageResult(
  data: SecureStorageData | null | undefined | SecureStorageReadFailed,
): data is null | undefined {
  return (
    data !== SECURE_STORAGE_READ_FAILED &&
    (!data || Object.keys(data).length === 0)
  )
}

function markStoragePopulated(state: StrictReadProbeState): void {
  state.seenPopulated = true
  state.generation++
  if (state.verdict === 'empty') {
    state.verdict = undefined
  }
}

async function runStrictStorageProbe(
  state: StrictReadProbeState,
  probe: () => Promise<SecureStorageData | null | SecureStorageReadFailed>,
): Promise<SecureStorageData | null | SecureStorageReadFailed> {
  try {
    const gen = state.generation
    const result = await probe()
    if (
      result !== SECURE_STORAGE_READ_FAILED &&
      !isEmptyStorageResult(result)
    ) {
      state.verdict = undefined
      markStoragePopulated(state)
    } else if (gen !== state.generation) {
      return result
    } else {
      state.verdict = result === SECURE_STORAGE_READ_FAILED ? 'failed' : 'empty'
    }
    state.settledAt = Date.now()
    return result
  } finally {
    state.inFlight = null
  }
}

/**
 * Gold `t6`: reads secure storage with `readAsyncStrict` fallback when
 * `readAsync()` returns empty/null, distinguishing a locked/unavailable
 * keychain (`SECURE_STORAGE_READ_FAILED`) from genuinely absent credentials.
 */
export async function readMcpCredentialStore(probe?: {
  serverName: string
  serverConfig: McpHTTPServerConfig | McpSSEServerConfig
  challenged: boolean
}): Promise<SecureStorageData | null | SecureStorageReadFailed> {
  const storage = getSecureStorage()
  const strictReadProbeState = getStrictReadProbeState()
  if (probe !== undefined) {
    const keychainOnly = strictReadProbeState.keychainOnly
    const answeredFresh =
      keychainOnly.verdict === 'answered' &&
      Date.now() - keychainOnly.settledAt < KEYCHAIN_STRICT_EMPTY_TTL_MS
    const base = await readMcpCredentialStore()
    const readStrict = storage.readAsyncStrict
    if (base === SECURE_STORAGE_READ_FAILED || !readStrict || answeredFresh) {
      return base
    }
    const serverKey = getServerKey(probe.serverName, probe.serverConfig)
    const existing = base?.mcpOAuth?.[serverKey]
    if (
      existing?.accessToken ||
      existing?.refreshToken ||
      !probe.challenged ||
      process.platform !== 'darwin'
    ) {
      return base
    }
    if (
      keychainOnly.verdict === 'failed' &&
      Date.now() - keychainOnly.settledAt < KEYCHAIN_STRICT_FAILED_TTL_MS
    ) {
      return SECURE_STORAGE_READ_FAILED
    }
    keychainOnly.inFlight ??= readStrict
      .call(storage, undefined, { inaccessibleAs: 'failure' })
      .then(result => {
        keychainOnly.verdict =
          result === SECURE_STORAGE_READ_FAILED ? 'failed' : 'answered'
        keychainOnly.settledAt = Date.now()
        return result
      })
      .finally(() => {
        keychainOnly.inFlight = null
      })
    const strict = await keychainOnly.inFlight
    if (strict === SECURE_STORAGE_READ_FAILED || !probe.challenged) {
      return strict ?? base
    }
    const found = strict?.mcpOAuth?.[serverKey]
    if (!found?.accessToken && !found?.refreshToken) {
      return strict ?? base
    }
    logMCPDebug(
      probe.serverName,
      'Stored credentials turned up only after the server challenged a request sent without them; failing that request so the next one sends them',
    )
    throw new McpCredentialStoreUnavailableError(
      probe.serverName,
      'read-too-late',
    )
  }

  const data = await storage.readAsync()
  const readStrict = storage.readAsyncStrict
  if (!isEmptyStorageResult(data)) {
    markStoragePopulated(strictReadProbeState)
    return data
  }
  if (!readStrict) {
    return data
  }
  const elapsed = Date.now() - strictReadProbeState.settledAt
  if (
    strictReadProbeState.verdict === 'failed' &&
    elapsed < KEYCHAIN_STRICT_FAILED_TTL_MS
  ) {
    return strictReadProbeState.seenPopulated
      ? SECURE_STORAGE_READ_FAILED
      : data
  }
  if (
    strictReadProbeState.verdict === 'empty' &&
    elapsed < KEYCHAIN_STRICT_EMPTY_TTL_MS
  ) {
    return data
  }
  strictReadProbeState.inFlight ??= runStrictStorageProbe(
    strictReadProbeState,
    () => readStrict.call(storage),
  )
  const strict = await strictReadProbeState.inFlight
  return strict === SECURE_STORAGE_READ_FAILED &&
    !strictReadProbeState.seenPopulated
    ? data
    : strict
}

/**
 * Official 2.1.328 (`FNo` @chunk@334972328.js@22718): delete a tokenless
 * OAuth storage stub (no accessToken and no refreshToken) once a server
 * connects without OAuth or fails an initial tokenless auth attempt.
 */
export async function clearMcpOAuthStubIfTokenless(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): Promise<void> {
  const serverKey = getServerKey(serverName, serverConfig)
  const storage = getSecureStorage()
  const existing = storage.read()
  const entry = existing?.mcpOAuth?.[serverKey]
  if (!entry || entry.accessToken || entry.refreshToken) {
    return
  }
  try {
    const nextMcpOAuth = { ...existing.mcpOAuth }
    delete nextMcpOAuth[serverKey]
    storage.update({
      ...existing,
      mcpOAuth: nextMcpOAuth,
    })
  } catch (err) {
    logMCPDebug(serverName, `clear tokenless stub failed: ${errorMessage(err)}`)
  }
}

/**
 * True when we have probed this server before (OAuth discovery state is
 * stored) but hold no credentials to try. A connection attempt in this
 * state is guaranteed to 401 — the only way out is the user running
 * /mcp to authenticate.
 */
export function hasMcpDiscoveryButNoToken(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): boolean {
  // XAA servers can silently re-auth via cached id_token even without an
  // access/refresh token — tokens() fires the xaaRefresh path. Skipping the
  // connection here would make that auto-auth branch unreachable after
  // invalidateCredentials('tokens') clears the stored tokens.
  if (isXaaEnabled() && serverConfig.oauth?.xaa) {
    return false
  }
  const serverKey = getServerKey(serverName, serverConfig)
  const entry = getSecureStorage().read()?.mcpOAuth?.[serverKey]
  // Official 325 #1915: guard against stored `null` entries (`!!entry` instead of `entry !== undefined`).
  return !!entry && !entry.accessToken && !entry.refreshToken
}

/**
 * Official 2.1.206 E0i: true when secure storage still holds a refresh_token
 * for this server — used to silently reconnect once after a tool-call 401
 * instead of immediately forcing interactive re-auth.
 */
export function serverHasStoredRefreshToken(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): boolean {
  const serverKey = getServerKey(serverName, serverConfig)
  return !!getSecureStorage().read()?.mcpOAuth?.[serverKey]?.refreshToken
}

/**
 * densable PMa — clear local OAuth storage for a server.
 *
 * When `preserveClientRegistration` is true and a clientId exists, wipe access
 * tokens but keep clientId/clientSecret/redirectUri so pre-registered /
 * previously DCR'd clients re-auth with the same redirect_uri (densable 2.1.231 #1).
 */
export function clearServerTokensFromLocalStorage(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  opts?: { preserveClientRegistration?: boolean },
): boolean {
  const storage = getSecureStorage()
  const existingData = storage.read()
  if (!existingData?.mcpOAuth) return true

  const serverKey = getServerKey(serverName, serverConfig)
  const entry = existingData.mcpOAuth[serverKey]
  if (!entry) return true

  if (opts?.preserveClientRegistration && entry.clientId) {
    // densable: if already tokenless stub, leave as-is
    if (!entry.accessToken && !entry.refreshToken) {
      return true
    }
    existingData.mcpOAuth[serverKey] = {
      ...entry,
      accessToken: '',
      refreshToken: undefined,
      expiresAt: 0,
      scope: undefined,
    }
    const res = storage.update(existingData)
    if (!res.success) return false
    logMCPDebug(
      serverName,
      'Cleared stored tokens (preserved client registration)',
    )
    return true
  }

  delete existingData.mcpOAuth[serverKey]
  const res = storage.update(existingData)
  if (!res.success) return false
  logMCPDebug(serverName, 'Cleared stored tokens')
  return true
}

export async function readClientSecret(): Promise<string> {
  const envSecret = process.env.MCP_CLIENT_SECRET
  if (envSecret) {
    return envSecret
  }

  if (!process.stdin.isTTY) {
    throw new Error(
      'No TTY available to prompt for client secret. Set MCP_CLIENT_SECRET env var instead.',
    )
  }

  return new Promise((resolve, reject) => {
    process.stderr.write('Enter OAuth client secret: ')
    process.stdin.setRawMode?.(true)
    let secret = ''
    const onData = (ch: Buffer) => {
      const c = ch.toString()
      if (c === '\n' || c === '\r') {
        process.stdin.setRawMode?.(false)
        process.stdin.removeListener('data', onData)
        process.stderr.write('\n')
        resolve(secret)
      } else if (c === '\u0003') {
        process.stdin.setRawMode?.(false)
        process.stdin.removeListener('data', onData)
        reject(new Error('Cancelled'))
      } else if (c === '\u007F' || c === '\b') {
        secret = secret.slice(0, -1)
      } else {
        secret += c
      }
    }
    process.stdin.on('data', onData)
  })
}

export function saveMcpClientSecret(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  clientSecret: string,
): void {
  const storage = getSecureStorage()
  const existingData = storage.read() || {}
  const serverKey = getServerKey(serverName, serverConfig)
  storage.update({
    ...existingData,
    mcpOAuthClientConfig: {
      ...existingData.mcpOAuthClientConfig,
      [serverKey]: { clientSecret },
    },
  })
}

export function clearMcpClientConfig(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): void {
  const storage = getSecureStorage()
  const existingData = storage.read()
  if (!existingData?.mcpOAuthClientConfig) return
  const serverKey = getServerKey(serverName, serverConfig)
  if (existingData.mcpOAuthClientConfig[serverKey]) {
    delete existingData.mcpOAuthClientConfig[serverKey]
    storage.update(existingData)
  }
}

export function getMcpClientConfig(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): { clientSecret?: string } | undefined {
  const storage = getSecureStorage()
  const data = storage.read()
  const serverKey = getServerKey(serverName, serverConfig)
  return data?.mcpOAuthClientConfig?.[serverKey]
}

export function saveMcpClientInfoToStorage({
  serverName,
  serverConfig,
  redirectUri,
  clientInformation,
  context,
  metadataIssuer,
  expectedIssuer,
}: {
  serverName: string
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig
  redirectUri: string
  clientInformation: OAuthClientInformationFull & { issuer?: string }
  context?: OAuthProviderContext
  metadataIssuer?: string
  expectedIssuer?: string
}): void {
  const storage = getSecureStorage()
  const existingData = storage.read() || {}
  const serverKey = getServerKey(serverName, serverConfig)
  const prevEntry = existingData.mcpOAuth?.[serverKey] as
    | (NonNullable<SecureStorageData['mcpOAuth']>[string] & {
        issuer?: string
      })
    | null
    | undefined
  const persistedIssuer =
    clientInformation.issuer ??
    context?.issuer ??
    metadataIssuer ??
    expectedIssuer ??
    prevEntry?.issuer

  const updatedData: SecureStorageData = {
    ...existingData,
    mcpOAuth: {
      ...existingData.mcpOAuth,
      [serverKey]: {
        ...(prevEntry ?? {}),
        serverName,
        serverUrl: serverConfig.url,
        clientId: clientInformation.client_id,
        clientSecret: clientInformation.client_secret,
        // Official 325 #1853: round-trip SEP-2352 issuer stamp so re-login
        // does not emit a spurious missing-issuer warning.
        ...(persistedIssuer !== undefined ? { issuer: persistedIssuer } : {}),
        // densable: persist redirect used for this registration (port reuse)
        redirectUri,
        // Provide default values for required fields if not present
        accessToken: prevEntry?.accessToken || '',
        expiresAt: prevEntry?.expiresAt || 0,
      },
    },
  }

  storage.update(updatedData)
}

export function saveMcpTokensToStorage({
  serverName,
  serverConfig,
  redirectUri,
  tokens,
  context,
  metadataIssuer,
  expectedIssuer,
}: {
  serverName: string
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig
  redirectUri: string
  tokens: OAuthTokensWithIssuer
  context?: OAuthProviderContext
  metadataIssuer?: string
  expectedIssuer?: string
}): void {
  const storage = getSecureStorage()
  const existingData = storage.read() || {}
  const serverKey = getServerKey(serverName, serverConfig)
  const existingEntry = existingData.mcpOAuth?.[serverKey]
  const persistedIssuer =
    tokens.issuer ??
    context?.issuer ??
    metadataIssuer ??
    expectedIssuer ??
    existingEntry?.issuer

  logMCPDebug(serverName, `Saving tokens`)
  logMCPDebug(serverName, `Token expires in: ${tokens.expires_in}`)
  logMCPDebug(serverName, `Has refresh token: ${!!tokens.refresh_token}`)

  const updatedData: SecureStorageData = {
    ...existingData,
    mcpOAuth: {
      ...existingData.mcpOAuth,
      [serverKey]: {
        ...existingEntry,
        serverName,
        serverUrl: serverConfig.url,
        accessToken: tokens.access_token,
        refreshToken: tokens.refresh_token ?? existingEntry?.refreshToken,
        expiresAt: Date.now() + (tokens.expires_in || 3600) * 1000,
        scope: tokens.scope,
        ...(persistedIssuer !== undefined ? { issuer: persistedIssuer } : {}),
        // Keep redirectUri across token refresh for densable port reuse
        redirectUri: existingEntry?.redirectUri ?? redirectUri,
      },
    },
  }

  storage.update(updatedData)
}

export function persistMcpStepUpScopeToStorage(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  scopes: string,
): void {
  const storage = getSecureStorage()
  const existingData = storage.read() || {}
  const serverKey = getServerKey(serverName, serverConfig)
  const existing = existingData.mcpOAuth?.[serverKey]
  if (existing) {
    existing.stepUpScope = scopes
    storage.update(existingData)
    logMCPDebug(serverName, `Persisted step-up scope: ${scopes}`)
  }
}

export function invalidateMcpCredentialsInStorage(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  scope: 'all' | 'client' | 'tokens' | 'discovery',
): void {
  const storage = getSecureStorage()
  const existingData = storage.read()
  if (!existingData?.mcpOAuth) return

  const serverKey = getServerKey(serverName, serverConfig)
  const tokenData = existingData.mcpOAuth[serverKey]
  if (!tokenData) return

  switch (scope) {
    case 'all':
      delete existingData.mcpOAuth[serverKey]
      break
    case 'client':
      tokenData.clientId = undefined
      tokenData.clientSecret = undefined
      break
    case 'tokens':
      tokenData.accessToken = ''
      tokenData.refreshToken = undefined
      tokenData.expiresAt = 0
      break
    case 'discovery':
      tokenData.discoveryState = undefined
      tokenData.stepUpScope = undefined
      break
  }

  storage.update(existingData)
  logMCPDebug(serverName, `Invalidated credentials (scope: ${scope})`)
}

export function saveMcpDiscoveryStateToStorage(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  state: OAuthDiscoveryState,
): void {
  const storage = getSecureStorage()
  const existingData = storage.read() || {}
  const serverKey = getServerKey(serverName, serverConfig)

  logMCPDebug(
    serverName,
    `Saving discovery state (authServer: ${state.authorizationServerUrl})`,
  )

  // Persist only the URLs, NOT the full metadata blobs.
  // authorizationServerMetadata alone is ~1.5-2KB per MCP server (every
  // grant type, PKCE method, endpoint the IdP supports). On macOS the
  // keychain write goes through `security -i` which has a 4096-byte stdin
  // line limit — with hex encoding that's ~2013 bytes of JSON total. Two
  // OAuth MCP servers persisting full metadata overflows it, corrupting
  // the credential store (#30337). The SDK re-fetches missing metadata
  // with one HTTP GET on the next auth — see node_modules/.../auth.js
  // `cachedState.authorizationServerMetadata ?? await discover...`.
  const updatedData: SecureStorageData = {
    ...existingData,
    mcpOAuth: {
      ...existingData.mcpOAuth,
      [serverKey]: {
        ...existingData.mcpOAuth?.[serverKey],
        serverName,
        serverUrl: serverConfig.url,
        accessToken: existingData.mcpOAuth?.[serverKey]?.accessToken || '',
        expiresAt: existingData.mcpOAuth?.[serverKey]?.expiresAt || 0,
        discoveryState: {
          authorizationServerUrl: state.authorizationServerUrl,
          resourceMetadataUrl: state.resourceMetadataUrl,
        },
      },
    },
  }

  storage.update(updatedData)
}

export function clearStaleClientCredentialsFromStorage(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): void {
  const storage = getSecureStorage()
  const existingData = storage.read() || {}
  const serverKey = getServerKey(serverName, serverConfig)
  if (existingData.mcpOAuth?.[serverKey]) {
    delete existingData.mcpOAuth[serverKey].clientId
    delete existingData.mcpOAuth[serverKey].clientSecret
    storage.update(existingData)
  }
}

export async function withMcpRefreshLock<T>(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
  fn: (serverKey: string) => Promise<T>,
): Promise<T> {
  const serverKey = getServerKey(serverName, serverConfig)
  const claudeDir = getClaudeConfigHomeDir()
  await mkdir(claudeDir, { recursive: true })
  const sanitizedKey = serverKey.replace(/[^a-zA-Z0-9]/g, '_')
  const lockfilePath = join(claudeDir, `mcp-refresh-${sanitizedKey}.lock`)

  let release: (() => Promise<void>) | undefined
  for (let retry = 0; retry < MAX_LOCK_RETRIES; retry++) {
    try {
      logMCPDebug(serverName, `Acquiring refresh lock (attempt ${retry + 1})`)
      release = await lockfile.lock(lockfilePath, {
        realpath: false,
        onCompromised: () => {
          logMCPDebug(serverName, `Refresh lock was compromised`)
        },
      })
      logMCPDebug(serverName, `Acquired refresh lock`)
      break
    } catch (e: unknown) {
      const code = getErrnoCode(e)
      if (code === 'ELOCKED') {
        logMCPDebug(
          serverName,
          `Refresh lock held by another process, waiting (attempt ${retry + 1}/${MAX_LOCK_RETRIES})`,
        )
        await sleep(1000 + Math.random() * 1000)
        continue
      }
      logMCPDebug(
        serverName,
        `Failed to acquire refresh lock: ${code}, proceeding without lock`,
      )
      break
    }
  }
  if (!release) {
    logMCPDebug(
      serverName,
      `Could not acquire refresh lock after ${MAX_LOCK_RETRIES} retries, proceeding without lock`,
    )
  }

  try {
    return await fn(serverKey)
  } finally {
    if (release) {
      try {
        await release()
        logMCPDebug(serverName, `Released refresh lock`)
      } catch {
        logMCPDebug(serverName, `Failed to release refresh lock`)
      }
    }
  }
}

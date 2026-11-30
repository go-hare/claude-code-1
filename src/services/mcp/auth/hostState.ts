import { logMCPDebug } from '../../../utils/log.js'
import { getSecureStorage } from '../../../utils/secureStorage/index.js'
import {
  getActiveSessionFromAls,
  getBootstrapSessionHost,
  HostSlot,
  runWithSession,
} from '../../../utils/sessionRoot.js'
import { logEvent } from '../../analytics/index.js'
import type {
  McpHTTPServerConfig,
  McpSSEServerConfig,
  ScopedMcpServerConfig,
} from '../types.js'
import { getServerKey } from './errorsAndKeys.js'

type McpAuthRecoveredListener = (
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
) => void

type HostMcpAuthState = {
  dialedWithoutOAuth: Map<string, string>
  rejectedStoredTokens: Map<string, string>
  activeOAuthCallbackSubmitters: Map<string, (callbackUrl: string) => boolean>
  activeOAuthCallbackStates: Map<string, string>
  activeOAuthPromises: Map<string, Promise<void>>
  transientMcpRefreshFailures: Map<string, number>
  mcpAuthRecoveredListeners: Map<
    McpAuthRecoveredListener,
    McpAuthRecoveredListener
  >
}

const hostMcpAuthSlot = new HostSlot<HostMcpAuthState>(() => ({
  dialedWithoutOAuth: new Map(),
  rejectedStoredTokens: new Map(),
  activeOAuthCallbackSubmitters: new Map(),
  activeOAuthCallbackStates: new Map(),
  activeOAuthPromises: new Map(),
  transientMcpRefreshFailures: new Map(),
  mcpAuthRecoveredListeners: new Map(),
}))

export function getHostMcpAuthState(): HostMcpAuthState {
  return hostMcpAuthSlot.of(getBootstrapSessionHost())
}

function createHostMapProxy<K, V>(getMap: () => Map<K, V>): Map<K, V> {
  const proxy = new Proxy(new Map<K, V>(), {
    get(_dummy, prop) {
      const target = getMap()
      if (prop === 'set') {
        return (key: K, value: V) => {
          target.set(key, value)
          return proxy
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  return proxy
}

/**
 * Gold `vt().dialedWithoutOAuth` (#1263): tracks servers whose OAuth tokens
 * were cleared in `/mcp` so the immediate reconnect dials without OAuth.
 */
export const dialedWithoutOAuth: Map<string, string> = createHostMapProxy(
  () => getHostMcpAuthState().dialedWithoutOAuth,
)

export const rejectedStoredTokens: Map<string, string> = createHostMapProxy(
  () => getHostMcpAuthState().rejectedStoredTokens,
)

const connectsToRedialWithoutToken = new WeakMap<
  { name: string; type: string },
  () => { name: string; type: string }
>()

/**
 * Gold `kBi` / `connectsToRedialWithoutToken` (#1364): if a stored access token
 * was rejected and there is no refresh token, mark the needs-auth result for
 * one signed-out redial.
 */
export function markStoredTokenRejectedForRedial<
  T extends { name: string; type: string },
>(
  serverName: string,
  serverConfig: ScopedMcpServerConfig,
  makeNeedsAuth: () => T,
): T {
  const result = makeNeedsAuth()
  if (serverConfig.type !== 'http' && serverConfig.type !== 'sse') {
    return result
  }
  const storage = getSecureStorage()
  const serverKey = getServerKey(serverName, serverConfig)
  const entry = storage.read()?.mcpOAuth?.[serverKey]
  if (!entry?.accessToken || entry.refreshToken) {
    return result
  }
  rejectedStoredTokens.set(serverKey, entry.accessToken)
  connectsToRedialWithoutToken.set(result, makeNeedsAuth)
  return result
}

/**
 * Gold `kBi` (#1364): if connecting with a stored token fails with no refresh
 * token, retry once without sending the rejected token. If the server works
 * without sign-in, clear the stale accessToken and return the connected client.
 */
export async function dialWithSignedOutFallback<
  T extends { name: string; type: string },
>(
  dialFn: () => Promise<T>,
  isStillCurrent: () => boolean,
  serverName: string,
  serverConfig: ScopedMcpServerConfig,
): Promise<T> {
  const first = await dialFn()
  if (serverConfig.type !== 'http' && serverConfig.type !== 'sse') {
    return first
  }
  const serverKey = getServerKey(serverName, serverConfig)
  const fallbackFn = connectsToRedialWithoutToken.get(first)
  if (fallbackFn === undefined) {
    return first
  }
  if (!isStillCurrent()) {
    rejectedStoredTokens.delete(serverKey)
    return isStillCurrent() ? (fallbackFn() as T) : first
  }
  logMCPDebug(
    serverName,
    'The server rejected the stored access token and no refresh token is stored; connecting again without a token',
  )
  const second = await dialFn()
  const rejectedToken = rejectedStoredTokens.get(serverKey)
  if (second.type !== 'connected') {
    rejectedStoredTokens.delete(serverKey)
    const signInRequired =
      second.type === 'needs-auth' && !connectsToRedialWithoutToken.has(second)
    if (signInRequired) return second
    return isStillCurrent() ? (fallbackFn() as T) : first
  }
  logMCPDebug(serverName, 'Connected without the rejected access token')
  logEvent('tengu_mcp_signed_out_fallback', {})
  try {
    const storage = getSecureStorage()
    const data = storage.read()
    const entry = data?.mcpOAuth?.[serverKey]
    if (
      data?.mcpOAuth &&
      entry &&
      !entry.refreshToken &&
      entry.accessToken === rejectedToken
    ) {
      data.mcpOAuth[serverKey] = {
        ...entry,
        accessToken: '',
        expiresAt: 0,
      }
      storage.update(data)
    }
  } catch (err) {
    logMCPDebug(
      serverName,
      `Deleting the rejected access token failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  return second
}

/**
 * #2171: Retrieve the active manual OAuth callback submitter for an MCP server.
 */
export function getOAuthCallbackSubmitter(
  serverName: string,
): ((callbackUrl: string) => boolean) | undefined {
  return getHostMcpAuthState().activeOAuthCallbackSubmitters.get(serverName)
}

export function getOAuthCallbackState(serverName: string): string | undefined {
  return getHostMcpAuthState().activeOAuthCallbackStates.get(serverName)
}

export function setActiveOAuthPromise(
  serverName: string,
  promise: Promise<void>,
): void {
  const state = getHostMcpAuthState()
  state.activeOAuthPromises.set(serverName, promise)
  void promise
    .catch(() => {})
    .finally(() => {
      if (state.activeOAuthPromises.get(serverName) === promise) {
        state.activeOAuthPromises.delete(serverName)
      }
    })
}

export function getActiveOAuthPromise(
  serverName: string,
): Promise<void> | undefined {
  return getHostMcpAuthState().activeOAuthPromises.get(serverName)
}

// Official 2.1.325 #2304: track transient OAuth refresh refusals separately
// from permanent invalid_grant/invalid_client so a brief IdP blip never
// sticks the server in the 15-min needs-auth cache or skips mcp_tool hooks.
const TRANSIENT_REFRESH_FAILURE_TTL_MS = 60_000

export function markTransientMcpRefreshFailure(serverKey: string): void {
  getHostMcpAuthState().transientMcpRefreshFailures.set(serverKey, Date.now())
}

export function clearTransientMcpRefreshFailure(serverKey: string): void {
  getHostMcpAuthState().transientMcpRefreshFailures.delete(serverKey)
}

export function hasRecentTransientMcpRefreshFailure(
  serverKey: string,
  now: number = Date.now(),
): boolean {
  const { transientMcpRefreshFailures } = getHostMcpAuthState()
  const ts = transientMcpRefreshFailures.get(serverKey)
  if (ts === undefined) return false
  if (now - ts > TRANSIENT_REFRESH_FAILURE_TTL_MS) {
    transientMcpRefreshFailures.delete(serverKey)
    return false
  }
  return true
}

/**
 * Official 2.1.325 #2304 (`PHt`): pub/sub for servers whose OAuth token
 * refresh succeeded after a previous transient failure / needs-auth state.
 */
export function subscribeMcpAuthRecovered(
  listener: McpAuthRecoveredListener,
): () => void {
  const state = getHostMcpAuthState()
  const capturedSession = getActiveSessionFromAls()
  const wrapped: McpAuthRecoveredListener =
    capturedSession !== undefined
      ? (serverName, serverConfig) =>
          runWithSession(capturedSession, () =>
            listener(serverName, serverConfig),
          )
      : listener
  state.mcpAuthRecoveredListeners.set(listener, wrapped)
  let active = true
  return () => {
    if (!active) return
    active = false
    state.mcpAuthRecoveredListeners.delete(listener)
  }
}

export function emitMcpAuthRecovered(
  serverName: string,
  serverConfig: McpSSEServerConfig | McpHTTPServerConfig,
): void {
  clearTransientMcpRefreshFailure(getServerKey(serverName, serverConfig))
  for (const listener of getHostMcpAuthState().mcpAuthRecoveredListeners.values()) {
    try {
      listener(serverName, serverConfig)
    } catch {
      // best-effort recovery notification
    }
  }
}

/**
 * OAuth redirect port helpers — extracted from auth.ts to break the
 * auth.ts ↔ xaaIdpLogin.ts circular dependency.
 *
 * densable 2.1.231 SEA gold (`JFr` / `rLv` / `gIt` / `wMa` / `ILv`):
 *   function JFr(e=AMa){return`http://localhost:${e}/callback`}
 *   AMa=3118; windows ports 39152–49151 else 49152–65535
 *   gIt(preferred): MCP_OAUTH_CALLBACK_PORT → preferred if free → random → 3118
 *   ILv: loopback host is 127.0.0.1 or localhost
 *
 * densable 2.1.231 #1 pre-registered client (Slack): reuse stored callback port
 * so redirect_uri matches the prior DCR registration (see performMCPOAuthFlow).
 */
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { getPlatform } from '../../utils/platform.js'
import { HostSlot, getBootstrapSessionHost } from '../../utils/sessionRoot.js'

type HostOAuthPortState = {
  /**
   * densable Qpi — one AbortController per callback port.
   * Re-claiming the same port aborts the previous listener so two MCP OAuth
   * flows cannot share a localhost callback.
   */
  oauthPortAbort: Map<number, AbortController>
  /** Resolves when the previous listener on this port has closed. */
  oauthPortReleased: Map<number, Promise<void>>
}

const hostOAuthPortSlot = new HostSlot<HostOAuthPortState>(() => ({
  oauthPortAbort: new Map<number, AbortController>(),
  oauthPortReleased: new Map<number, Promise<void>>(),
}))

function getHostOAuthPortState(): HostOAuthPortState {
  return hostOAuthPortSlot.of(getBootstrapSessionHost())
}

/** densable `Qpi.get(y)?.abort(); Qpi.set(y, b)` */
export function claimOAuthRedirectPort(port: number): AbortController {
  const { oauthPortAbort } = getHostOAuthPortState()
  oauthPortAbort.get(port)?.abort()
  const next = new AbortController()
  oauthPortAbort.set(port, next)
  return next
}

/** Wait until a previous claim's listener has unbound this port. */
export function waitForOAuthRedirectPortRelease(port: number): Promise<void> {
  const state = hostOAuthPortSlot.peek(getBootstrapSessionHost())
  return state?.oauthPortReleased.get(port) ?? Promise.resolve()
}

/** Register the close-promise for the listener currently bound to `port`. */
export function setOAuthRedirectPortRelease(
  port: number,
  closed: Promise<void>,
): void {
  const { oauthPortReleased } = getHostOAuthPortState()
  oauthPortReleased.set(port, closed)
  void closed.finally(() => {
    if (oauthPortReleased.get(port) === closed) {
      oauthPortReleased.delete(port)
    }
  })
}

export function releaseOAuthRedirectPort(
  port: number,
  controller: AbortController,
): void {
  const state = hostOAuthPortSlot.peek(getBootstrapSessionHost())
  if (state?.oauthPortAbort.get(port) === controller) {
    state.oauthPortAbort.delete(port)
  }
}

/** Test helper — drop the per-port abort map for the current host. */
export function resetOAuthRedirectPortAborts(): void {
  const state = hostOAuthPortSlot.peek(getBootstrapSessionHost())
  if (!state) return
  for (const c of state.oauthPortAbort.values()) c.abort()
  state.oauthPortAbort.clear()
  state.oauthPortReleased.clear()
}

// densable tLv — Windows dynamic range 49152–65535 is reserved
const REDIRECT_PORT_RANGE =
  getPlatform() === 'windows'
    ? { min: 39152, max: 49151 }
    : { min: 49152, max: 65535 }

/** densable AMa */
export const REDIRECT_PORT_FALLBACK = 3118

/**
 * densable JFr — loopback redirect URI with fixed `/callback` path.
 *
 * SEA 2.1.231 uses `http://localhost:${port}/callback` (not 127.0.0.1).
 * Pre-registered OAuth clients (Slack) typically register `localhost`;
 * hostname must match the registered redirect_uri.
 *
 * Callback servers still bind `127.0.0.1` (listen address ≠ redirect host).
 * RFC 8252 §7.3: loopback redirect URIs match any port if path matches —
 * but pre-registered clients pin both host and port.
 */
export function buildRedirectUri(
  port: number = REDIRECT_PORT_FALLBACK,
): string {
  return `http://localhost:${port}/callback`
}

/**
 * densable ILv — true when URI is loopback http redirect base host
 * (`http://127.0.0.1` or `http://localhost`).
 */
export function isLoopbackOAuthRedirectUri(uri: string): boolean {
  try {
    const u = new URL(uri)
    if (u.protocol !== 'http:') return false
    const host = u.hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost'
  } catch {
    return false
  }
}

/**
 * densable: parse port from a stored loopback redirect URI for reuse.
 * Returns undefined if not a loopback URI or port is missing/invalid.
 */
export function getPortFromLoopbackRedirectUri(
  uri: string | undefined | null,
): number | undefined {
  if (!uri || !isLoopbackOAuthRedirectUri(uri)) return undefined
  try {
    const port = Number(new URL(uri).port)
    return Number.isInteger(port) && port > 0 && port <= 65535
      ? port
      : undefined
  } catch {
    return undefined
  }
}

function getMcpOAuthCallbackPort(): number | undefined {
  // densable rLv: env port must be ≤ 65535 (parseInt NaN fails)
  const port = parseInt(process.env.MCP_OAUTH_CALLBACK_PORT || '', 10)
  if (!Number.isFinite(port) || port <= 0 || port > 65535) return undefined
  return port
}

/** densable wMa — is port free on 127.0.0.1 */
export async function isOAuthRedirectPortAvailable(
  port: number,
): Promise<boolean> {
  try {
    await new Promise<void>((resolve, reject) => {
      const testServer = createServer()
      testServer.once('error', reject)
      testServer.listen(port, '127.0.0.1', () => {
        testServer.close(() => resolve())
      })
    })
    return true
  } catch {
    return false
  }
}

/**
 * #254 (2.1.341): Bind port `0` on `127.0.0.1` to let the OS assign an
 * ephemeral free callback port instead of reusing fixed/fallback ports.
 */
export async function bindEphemeralOAuthPort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const testServer = createServer()
    testServer.once('error', reject)
    testServer.listen(0, '127.0.0.1', () => {
      const addr = testServer.address() as AddressInfo | null
      const assigned = addr?.port
      testServer.close(() => {
        if (typeof assigned === 'number' && assigned > 0) {
          resolve(assigned)
        } else {
          reject(new Error('Failed to obtain ephemeral OAuth callback port'))
        }
      })
    })
  })
}

/**
 * #254 (2.1.341): Pick OAuth callback port:
 * 1. `MCP_OAUTH_CALLBACK_PORT` env (if explicitly set)
 * 2. `explicitCallbackPort` (`--callback-port` / `oauth.callbackPort`) if set
 * 3. OS-assigned ephemeral free port (`port 0` via `bindEphemeralOAuthPort`)
 * 4. fallback random scan if OS ephemeral bind fails
 */
export async function findAvailablePort(
  explicitCallbackPort?: number,
): Promise<number> {
  const configuredPort = getMcpOAuthCallbackPort()
  if (configuredPort !== undefined) {
    return configuredPort
  }

  if (
    explicitCallbackPort !== undefined &&
    Number.isInteger(explicitCallbackPort) &&
    explicitCallbackPort > 0 &&
    explicitCallbackPort <= 65535 &&
    (await isOAuthRedirectPortAvailable(explicitCallbackPort))
  ) {
    return explicitCallbackPort
  }

  try {
    return await bindEphemeralOAuthPort()
  } catch {
    // Fall back to bounded random range probe if port 0 binding failed
  }

  const { min, max } = REDIRECT_PORT_RANGE
  const range = max - min + 1
  const maxAttempts = Math.min(range, 100)

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const port = min + Math.floor(Math.random() * range)
    if (await isOAuthRedirectPortAvailable(port)) {
      return port
    }
  }

  throw new Error(`No available ports for OAuth redirect`)
}

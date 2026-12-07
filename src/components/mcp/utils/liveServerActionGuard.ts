/**
 * Official 2.1.337 (#349, `chunk-bd03k70m.js@2023200–2025600` `t9t` / `switchesAsked`):
 * Stale-server guard & per-server action serialization for Enable, Disable, and
 * Clear authentication in `/mcp` when the MCP server changed since the screen was drawn.
 */
import type { MCPServerConnection } from '../../../services/mcp/types.js'

export type McpServerActionKind = 'enable' | 'disable' | 'clear-auth'

export type LiveMcpServerGuardResult =
  | {
      proceed: true
      liveClient: MCPServerConnection
    }
  | {
      proceed: false
      reason: 'not-found' | 'already-in-state' | 'config-changed'
      message: string
    }

/**
 * Resolve the server from live AppState clients at action execution time rather
 * than trusting the stale `server` object captured when the screen was drawn.
 */
export function evaluateLiveMcpServerActionGuard(
  liveClients: readonly MCPServerConnection[],
  serverName: string,
  action: McpServerActionKind,
  renderedConfigSnapshot?: { type?: string; url?: string },
): LiveMcpServerGuardResult {
  const liveClient = liveClients.find(c => c.name === serverName)
  if (!liveClient) {
    return {
      proceed: false,
      reason: 'not-found',
      message: `MCP server "${serverName}" is no longer available.`,
    }
  }

  if (action === 'enable' && liveClient.type !== 'disabled') {
    return {
      proceed: false,
      reason: 'already-in-state',
      message: `MCP server "${serverName}" is already enabled.`,
    }
  }

  if (action === 'disable' && liveClient.type === 'disabled') {
    return {
      proceed: false,
      reason: 'already-in-state',
      message: `MCP server "${serverName}" is already disabled.`,
    }
  }

  if (action === 'clear-auth') {
    const liveCfg = liveClient.config as { type?: string; url?: string }
    if (
      renderedConfigSnapshot?.type !== undefined &&
      liveCfg.type !== renderedConfigSnapshot.type
    ) {
      return {
        proceed: false,
        reason: 'config-changed',
        message: `MCP server "${serverName}" changed since this menu opened. Reopen /mcp and try again.`,
      }
    }
    if (
      renderedConfigSnapshot?.url !== undefined &&
      liveCfg.url !== renderedConfigSnapshot.url
    ) {
      return {
        proceed: false,
        reason: 'config-changed',
        message: `MCP server "${serverName}" changed its address since this menu opened. Reopen /mcp and try again.`,
      }
    }
  }

  return { proceed: true, liveClient }
}

const activeServerActions = new Map<
  string,
  { action: McpServerActionKind; promise: Promise<unknown> }
>()

/**
 * Serialize overlapping Enable/Disable/Clear-auth actions per MCP server name.
 * If the exact same action is already running for this server, shares its promise.
 * If a different action is running, waits for it to settle before executing.
 */
export async function runSerializedMcpServerAction<T>(
  serverName: string,
  action: McpServerActionKind,
  fn: () => Promise<T>,
): Promise<T> {
  const existing = activeServerActions.get(serverName)
  if (existing) {
    if (existing.action === action) {
      return (await existing.promise) as T
    }
    await existing.promise.catch(() => {})
  }

  const entry: { action: McpServerActionKind; promise: Promise<T> } = {
    action,
    promise: Promise.resolve().then(fn),
  }
  activeServerActions.set(serverName, entry)
  try {
    return await entry.promise
  } finally {
    if (activeServerActions.get(serverName) === entry) {
      activeServerActions.delete(serverName)
    }
  }
}

export function resetSerializedMcpServerActionsForTests(): void {
  activeServerActions.clear()
}

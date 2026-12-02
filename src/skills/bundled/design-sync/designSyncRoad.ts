/**
 * Official 2.1.334 (#466, #467): `/design-sync` MCP server connection settling
 * (`sessionOnceArtifactsServerSettles`, `waitForPendingMcpServers`,
 * `getDesignSyncConnectWaitMs`) and Design System publish file limits
 * (`DESIGN_SYSTEM_PUBLISH_LIMITS`: 4,080 files, up from 1,024).
 *
 * Mirrors gold 2.1.334 `chunk-m2hmr4re.js`, `chunk-pskrbgq4.js`,
 * `chunk-082t4e1b.js`, and `layout-preflight.mjs`.
 */

import type { ToolUseContext } from '../../../Tool.js'
import type { MCPServerConnection } from '../../../services/mcp/types.js'
import { AbortError } from '../../../utils/errors.js'

/** Gold `jr` — first-party Claude Artifacts MCP server name. */
export const CLAUDE_ARTIFACTS_MCP_SERVER_NAME = 'claude-artifacts'

/** Gold `oPe` ceiling — wait up to 10 seconds for the connection (#466). */
export const DESIGN_SYNC_CONNECT_MAX_WAIT_MS = 10_000
const DEFAULT_MCP_TIMEOUT_MS = 30_000
const POLL_INTERVAL_MS = 50

/** Gold `P` (`chunk-m2hmr4re.js`) — still-connecting refusal prompt (#466). */
export const DESIGN_SYNC_STILL_CONNECTING_PROMPT =
  "Claude Code is still connecting to the server that /design-sync uses to publish artifacts. Tell the user that, and ask them to wait about a minute, then run /design-sync again in this session. Tell them not to start a new session, because that restarts the connection and they'd have to wait again. Do nothing else."

/**
 * Official 2.1.334 (#467, `layout-preflight.mjs` `LIMITS`):
 * - `files`: 4,080 (the 4,096 the service lets one version hold, less 16 reserved)
 * - `filesEditable`: 1,008 (past this the artifact's page shows a system but refuses edits)
 */
export const DESIGN_SYSTEM_PUBLISH_LIMITS = {
  files: 4080,
  filesEditable: 1008,
  totalBytes: 256 * 1024 * 1024,
  pathChars: 300,
  sections: 24,
} as const

/** Gold `oPe` — capped at 10,000 ms (or lower `MCP_TIMEOUT` if set). */
export function getDesignSyncConnectWaitMs(): number {
  const raw = process.env.MCP_TIMEOUT
  const parsed = raw ? Number(raw) : Number.NaN
  const mcpTimeout =
    Number.isFinite(parsed) && parsed > 0
      ? Math.min(parsed, 2_147_483_647)
      : DEFAULT_MCP_TIMEOUT_MS
  return Math.min(mcpTimeout, DESIGN_SYNC_CONNECT_MAX_WAIT_MS)
}

/**
 * Gold `vOn` (`chunk-pskrbgq4.js`): poll every 50 ms until either no matching
 * pending MCP client remains, `until()` returns true, or `maxWaitMs` elapses.
 */
export async function waitForPendingMcpServers<
  T extends { clients: readonly MCPServerConnection[] },
>(
  getState: () => T,
  isMatchingPending: (client: MCPServerConnection, state: T) => boolean,
  options: {
    maxWaitMs: number
    until?: (state: T) => boolean
    pollIntervalMs?: number
  },
): Promise<void> {
  const { maxWaitMs, until, pollIntervalMs = POLL_INTERVAL_MS } = options
  const hasPending = (state: T) =>
    state.clients.some(client => isMatchingPending(client, state))
  if (!hasPending(getState())) return
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    await new Promise<void>(resolve => {
      setTimeout(resolve, pollIntervalMs)
    })
    const state = getState()
    if (until?.(state) || !hasPending(state)) return
  }
}

export function isArtifactsMcpServerPending(
  client: MCPServerConnection,
): boolean {
  return (
    client.name === CLAUDE_ARTIFACTS_MCP_SERVER_NAME &&
    client.type === 'pending'
  )
}

export function isArtifactsMcpServerConnecting(
  mcpClients: readonly MCPServerConnection[] | undefined,
): boolean {
  if (!mcpClients?.length) return false
  return mcpClients.some(isArtifactsMcpServerPending)
}

export type DesignSyncSettleContext = {
  abortController?: { signal: AbortSignal }
  options?: {
    tools?: ToolUseContext['options']['tools']
    mcpClients?: MCPServerConnection[]
    refreshTools?: () => ToolUseContext['options']['tools']
    refreshMcpClients?: () => MCPServerConnection[]
    isSkillPreload?: boolean
  }
}

/**
 * Official 2.1.334 (#466, SEA `bt` / `sessionOnceArtifactsServerSettles`):
 * When `/design-sync` runs as the first prompt while the artifacts MCP server
 * is still connecting, wait up to 10 seconds for it to settle before deciding
 * whether to proceed or report "still connecting".
 */
export async function sessionOnceArtifactsServerSettles(
  context: DesignSyncSettleContext | undefined,
  overrides?: { maxWaitMs?: number; pollIntervalMs?: number },
): Promise<{
  tools: ToolUseContext['options']['tools']
  mcpClients: MCPServerConnection[]
  isConnecting: boolean
}> {
  const tools = context?.options?.tools ?? []
  const mcpClients = context?.options?.mcpClients ?? []
  const refreshTools = context?.options?.refreshTools
  const refreshMcpClients = context?.options?.refreshMcpClients
  const isSkillPreload = context?.options?.isSkillPreload === true
  const signal = context?.abortController?.signal

  if (isSkillPreload || !refreshMcpClients) {
    return {
      tools,
      mcpClients,
      isConnecting: isArtifactsMcpServerConnecting(mcpClients),
    }
  }

  const latestClients = refreshMcpClients()
  if (isArtifactsMcpServerConnecting(latestClients)) {
    await waitForPendingMcpServers(
      () => ({ clients: refreshMcpClients(), tools }),
      client => isArtifactsMcpServerPending(client),
      {
        maxWaitMs: overrides?.maxWaitMs ?? getDesignSyncConnectWaitMs(),
        pollIntervalMs: overrides?.pollIntervalMs,
        until: () => signal?.aborted === true,
      },
    )
  }

  if (signal?.aborted) {
    throw new AbortError()
  }

  const settledClients = refreshMcpClients()
  const settledTools = refreshTools ? refreshTools() : tools
  return {
    tools: settledTools,
    mcpClients: settledClients,
    isConnecting: isArtifactsMcpServerConnecting(settledClients),
  }
}

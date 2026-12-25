/**
 * densable session host bag for `$.tool.register` (Hu → toolContext /
 * addMcpServer / tools / mcpServers / builtInToolsDisabled).
 *
 * Bound from REPL / print headless so register can mount dynamic HTTP MCP.
 */
import type { ScopedMcpServerConfig } from 'src/services/mcp/types.js'
import type { Tool } from 'src/Tool.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'

export type PluginMcpRefusal =
  | 'unlisted'
  | 'unapproved'
  | 'disabled'
  | 'policy'
  | 'auth'
  | 'failed'

export type PluginMcpConnection =
  | { isConnected: true }
  | { isConnected: false; refused: PluginMcpRefusal; message: string }

export type PluginMcpResolution =
  | { isListed: false; refused: PluginMcpRefusal; message: string }
  | { isListed: true; isTwin: true; name: string }
  | {
      isListed: true
      isTwin: false
      name: string
      config: ScopedMcpServerConfig
    }

export type PluginToolSessionHost = {
  /** densable D9t: resolve this plugin's manifest, policy and existing twin. */
  resolveMcpServer?: (input: {
    pluginId: string
    key: string
  }) => Promise<PluginMcpResolution>
  /** Wait until a configured server leaves its pending state. */
  settledMcpServer?: (name: string) => Promise<PluginMcpConnection>
  /** Mount a dynamic server and await its actual connection outcome. */
  connectMcpServer?: (
    name: string,
    config: ScopedMcpServerConfig,
  ) => Promise<PluginMcpConnection>
  /** densable addMcpServer(name, config) — mount/replace dynamic MCP config. */
  addMcpServer: (
    name: string,
    config: ScopedMcpServerConfig,
  ) => void | Promise<void>
  /** densable removeMcpServer — optional. */
  removeMcpServer?: (name: string) => void | Promise<void>
  /** Current session tools (including MCP). */
  tools: () => ReadonlyArray<{ name: string }>
  /**
   * Official 2.1.353 (#156): Optional app-only MCP tools (`_meta.ui.visibility: ["app"]`)
   * reachable only via `$.mcp.call(server, tool, args, { asApp: true })`.
   */
  appOnlyMcpTools?: () => ReadonlyArray<{
    name: string
    tool?: Tool
    call?: (
      args: Record<string, unknown>,
      context: unknown,
    ) => Promise<{ data?: unknown; isError?: boolean }>
  }>
  /** Configured MCP server names. */
  mcpServers: () => readonly string[]
  /**
   * densable builtInToolsDisabled — session ran with `--tools ""` and takes
   * no plugin tools either.
   */
  builtInToolsDisabled?: boolean
  /**
   * Optional deny-rule check (gold iUe). When true, skip visibility wait.
   */
  isToolWithheldByDenyRule?: (tool: {
    name: string
    mcpInfo?: { serverName: string; toolName: string }
  }) => boolean
}

const hostPluginToolSessionHostSlot = new HostSlot<{
  sessionHost: PluginToolSessionHost | undefined
}>(() => ({ sessionHost: undefined }))

export function setPluginToolSessionHost(
  host: PluginToolSessionHost | undefined,
): void {
  hostPluginToolSessionHostSlot.of(getBootstrapSessionHost()).sessionHost = host
}

export function getPluginToolSessionHost(): PluginToolSessionHost | undefined {
  return hostPluginToolSessionHostSlot.of(getBootstrapSessionHost()).sessionHost
}

/**
 * Official 2.1.353 (#156): True when an MCP tool's `_meta.ui.visibility` marks
 * it as app-only (includes `"app"` and excludes `"model"`), so it stays hidden
 * from the model and is callable only via `$.mcp.call(..., { asApp: true })`.
 */
export function isAppOnlyMcpToolMeta(meta: unknown): boolean {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false
  const ui = (meta as { ui?: unknown }).ui
  if (!ui || typeof ui !== 'object' || Array.isArray(ui)) return false
  const visibility = (ui as { visibility?: unknown }).visibility
  if (!Array.isArray(visibility)) return false
  const normalized = visibility.filter(
    (entry): entry is string => typeof entry === 'string',
  )
  return normalized.includes('app') && !normalized.includes('model')
}

export type AppOnlyMcpToolEntry = {
  name: string
  serverName: string
  toolName: string
  tool?: Tool
  call?: (
    args: Record<string, unknown>,
    context: unknown,
  ) => Promise<{ data?: unknown; isError?: boolean }>
}

const appOnlyMcpToolsSlot = new HostSlot<Map<string, AppOnlyMcpToolEntry[]>>(
  () => new Map(),
)

export function registerAppOnlyMcpTools(
  serverName: string,
  tools: readonly AppOnlyMcpToolEntry[],
): void {
  const map = appOnlyMcpToolsSlot.of(getBootstrapSessionHost())
  if (tools.length === 0) {
    map.delete(serverName)
  } else {
    map.set(serverName, [...tools])
  }
}

export function getAppOnlyMcpTools(): AppOnlyMcpToolEntry[] {
  const map = appOnlyMcpToolsSlot.of(getBootstrapSessionHost())
  const result: AppOnlyMcpToolEntry[] = []
  for (const list of map.values()) {
    result.push(...list)
  }
  return result
}

export function clearAppOnlyMcpTools(serverName?: string): void {
  const map = appOnlyMcpToolsSlot.of(getBootstrapSessionHost())
  if (serverName !== undefined) {
    map.delete(serverName)
  } else {
    map.clear()
  }
}

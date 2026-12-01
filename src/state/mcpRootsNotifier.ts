export type McpRootsClientConnection = {
  type: string
  name?: string
  client?: { sendRootsListChanged?: () => Promise<void> }
}

export type McpRootsListChangedNotifier = (
  extraConnections?: ReadonlyArray<McpRootsClientConnection>,
) => void

let mcpRootsListChangedNotifier: McpRootsListChangedNotifier | null = null

/**
 * Register the MCP roots-list-changed notifier (`notifyMcpRootsListChanged`
 * from `src/services/mcp/client.ts`) at module load so `src/state/` has zero
 * upward dependency on `src/services/mcp/client.ts`.
 *
 * Returns an unregister callback that clears the registration only if `fn` is
 * still the active notifier.
 */
export function registerMcpRootsListChangedNotifier(
  fn: McpRootsListChangedNotifier,
): () => void {
  mcpRootsListChangedNotifier = fn
  return () => {
    if (mcpRootsListChangedNotifier === fn) {
      mcpRootsListChangedNotifier = null
    }
  }
}

export function getMcpRootsListChangedNotifier(): McpRootsListChangedNotifier | null {
  return mcpRootsListChangedNotifier
}

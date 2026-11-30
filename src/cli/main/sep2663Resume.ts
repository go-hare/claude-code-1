import type { MCPServerConnection } from '../../services/mcp/types.js'
import type { AppState } from '../../state/AppStateStore.js'

/**
 * #1717: Read persisted SEP-2663 MCP task sidecar metadata files from
 * `<projectDir>/<sessionId>/mcp-tasks/mcp-task-*.meta.json` and re-register
 * them via `restoreSep2663Tasks(...)` on `--resume`.
 */
export async function restorePersistedSep2663TasksOnResume(params: {
  sessionId: string
  setAppState?: (updater: (prev: AppState) => AppState) => void
  getInitialState?: () => AppState
  setInitialState?: (next: AppState) => void
  getMcpClients: () => readonly MCPServerConnection[]
  mcpPromise?: Promise<{ clients: MCPServerConnection[] }>
  projectDir?: string
  sidecarDirOverride?: string
}): Promise<{ restoredTaskIds: string[]; skippedTaskIds: string[] }> {
  const [
    { readPersistedSep2663TaskMetas, restoreSep2663Tasks },
    { buildMcpTaskNotification },
    { enqueuePendingNotification },
  ] = await Promise.all([
    import('../../tasks/McpTask/McpTask.js'),
    import('../../utils/mcpAutoBackground.js'),
    import('../../utils/messageQueueManager.js'),
  ])

  const allMetas = await readPersistedSep2663TaskMetas(
    params.sessionId,
    params.projectDir,
    params.sidecarDirOverride,
  )
  const metas = allMetas.filter(m => m.protocol === 'sep2663')
  if (metas.length === 0) {
    return { restoredTaskIds: [], skippedTaskIds: [] }
  }

  const liveSetAppState: (updater: (prev: AppState) => AppState) => void =
    params.setAppState ??
    (updater => {
      if (params.getInitialState && params.setInitialState) {
        params.setInitialState(updater(params.getInitialState()))
      }
    })

  let resolvedClients: readonly MCPServerConnection[] | undefined
  const getLiveClients = async (): Promise<readonly MCPServerConnection[]> => {
    const current = params.getMcpClients()
    if (current.length > 0) return current
    if (resolvedClients !== undefined) return resolvedClients
    if (params.mcpPromise) {
      try {
        const res = await params.mcpPromise
        resolvedClients = res.clients
        return resolvedClients
      } catch {
        resolvedClients = []
        return []
      }
    }
    return []
  }

  return restoreSep2663Tasks({
    metas,
    setAppState: liveSetAppState,
    sidecarSessionId: params.sessionId,
    sidecarProjectDir: params.projectDir,
    bindingFactory: async meta => {
      const clients = await getLiveClients()
      const matched = clients.find(
        c => c.type === 'connected' && c.name === meta.serverName,
      )
      if (!matched || matched.type !== 'connected') {
        return undefined
      }
      const rawClient = matched.client as unknown as {
        request?: (
          req: { method: string; params: Record<string, unknown> },
          opts?: { signal?: AbortSignal },
        ) => Promise<Record<string, unknown>>
      }
      if (typeof rawClient?.request !== 'function') {
        return undefined
      }
      const request = rawClient.request.bind(rawClient)
      return {
        pollToCompletion: async signal => {
          const interval = meta.pollIntervalMs ?? 2000
          while (!signal.aborted) {
            if (
              meta.ttlExpiresAt !== undefined &&
              Date.now() >= meta.ttlExpiresAt
            ) {
              return {
                status: 'failed' as const,
                statusMessage: `MCP task ${meta.mcpTaskId} expired`,
              }
            }
            const statusRes = await request(
              { method: 'tasks/get', params: { taskId: meta.mcpTaskId } },
              { signal },
            )
            const st = String(statusRes?.status ?? '')
            if (st === 'completed') {
              const resultRes = await request(
                { method: 'tasks/result', params: { taskId: meta.mcpTaskId } },
                { signal },
              )
              const content = Array.isArray(resultRes?.content)
                ? resultRes.content
                : []
              const textParts = content
                .filter((b): b is { type: string; text: string } =>
                  Boolean(
                    b &&
                      typeof b === 'object' &&
                      (b as { type?: unknown }).type === 'text' &&
                      typeof (b as { text?: unknown }).text === 'string',
                  ),
                )
                .map(b => b.text)
              const resourceLinks = content.filter(b =>
                Boolean(
                  b &&
                    typeof b === 'object' &&
                    (b as { type?: unknown }).type === 'resource_link',
                ),
              )
              return {
                status: 'completed' as const,
                resultText:
                  textParts.length > 0 ? textParts.join('\n') : undefined,
                statusMessage:
                  typeof statusRes?.statusMessage === 'string'
                    ? statusRes.statusMessage
                    : undefined,
                resourceLinks:
                  resourceLinks.length > 0 ? resourceLinks : undefined,
              }
            }
            if (st === 'failed' || st === 'cancelled') {
              return {
                status: 'failed' as const,
                statusMessage: String(
                  statusRes?.statusMessage ??
                    `MCP task ${meta.mcpTaskId} ${st}`,
                ),
              }
            }
            await new Promise<void>(resolveDelay => {
              if (signal.aborted) {
                resolveDelay()
                return
              }
              const onAbort = () => {
                clearTimeout(timer)
                resolveDelay()
              }
              const timer = setTimeout(() => {
                signal.removeEventListener('abort', onAbort)
                resolveDelay()
              }, interval)
              timer.unref?.()
              signal.addEventListener('abort', onAbort, { once: true })
            })
          }
          return {
            status: 'failed' as const,
            statusMessage: 'MCP task polling aborted',
          }
        },
      }
    },
    onNotify: notification => {
      const xml = buildMcpTaskNotification({
        taskId: notification.taskId,
        serverName: notification.serverName,
        toolName: notification.toolName,
        status: notification.status,
        resultText: notification.resultText,
        statusMessage: notification.statusMessage,
      })
      enqueuePendingNotification({
        value: xml,
        mode: 'task-notification',
      })
    },
  })
}

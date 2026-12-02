import {
  Server,
  type CallToolResult,
  type ListToolsResult,
} from '@modelcontextprotocol/server'
import { createBridgeClient } from './bridgeClient.js'
import { BROWSER_TOOLS } from './browserTools.js'
import { createMcpSocketClient } from './mcpSocketClient.js'
import { createMcpSocketPool } from './mcpSocketPool.js'
import { handleToolCall } from './toolCalls.js'
import type { ClaudeForChromeContext, SocketClient } from './types.js'

const ALLOWED_MCP_TOOL_NAMES = new Set(BROWSER_TOOLS.map(t => t.name))

/**
 * Create the socket/bridge client for the Chrome extension MCP server.
 * Exported so Desktop can share a single instance between the registered
 * MCP server and the InternalMcpServerManager (CCD sessions).
 */
export function createChromeSocketClient(
  context: ClaudeForChromeContext,
): SocketClient {
  return context.bridgeConfig
    ? createBridgeClient(context)
    : context.getSocketPaths
      ? createMcpSocketPool(context)
      : createMcpSocketClient(context)
}

export function createClaudeForChromeMcpServer(
  context: ClaudeForChromeContext,
  existingSocketClient?: SocketClient,
): Server {
  const { serverName, logger } = context

  // Choose transport: bridge (WebSocket) > socket pool (multi-profile) > single socket.
  const socketClient = existingSocketClient ?? createChromeSocketClient(context)

  const server = new Server(
    {
      name: serverName,
      version: '1.0.0',
    },
    {
      capabilities: {
        tools: {},
        logging: {},
      },
    },
  )

  server.setRequestHandler('tools/list', async () => {
    if (context.isDisabled?.()) {
      return { tools: [] }
    }
    // Always advertise multi-browser tools. Bridge path uses cloud peers;
    // native socket path uses local socket-pool profiles (no OAuth required).
    // CLI still handles them in toolCalls.ts before any tool_request.
    // densable SEA is untyped; server@2 Infer wants nested JSON Schema literals.
    // Boundary via unknown — not sdk 1.x, not invent gateway (official-233 #6).
    return { tools: BROWSER_TOOLS } as unknown as ListToolsResult
  })

  server.setRequestHandler(
    'tools/call',
    async (request): Promise<CallToolResult> => {
      if (context.isDisabled?.()) {
        return {
          content: [
            {
              type: 'text',
              text: 'Claude in Chrome integration is disabled.',
            },
          ],
          isError: true,
        }
      }

      const toolName = request.params.name
      if (toolName === 'set_permission_mode') {
        logger.warn(
          `[${serverName}] Rejected MCP tools/call attempt to invoke privileged tool "set_permission_mode"`,
        )
        return {
          content: [
            {
              type: 'text',
              text: 'Tool "set_permission_mode" cannot be called via MCP tools/call. Permission mode is controlled exclusively by the host.',
            },
          ],
          isError: true,
        }
      }

      if (!ALLOWED_MCP_TOOL_NAMES.has(toolName)) {
        logger.warn(
          `[${serverName}] Rejected MCP tools/call for unknown/unlisted tool: ${toolName}`,
        )
        return {
          content: [
            {
              type: 'text',
              text: `Unknown or disallowed tool "${toolName}".`,
            },
          ],
          isError: true,
        }
      }

      logger.info(`[${serverName}] Executing tool: ${toolName}`)

      return handleToolCall(
        context,
        socketClient,
        toolName,
        request.params.arguments || {},
      )
    },
  )

  socketClient.setNotificationHandler(notification => {
    logger.info(
      `[${serverName}] Forwarding MCP notification: ${notification.method}`,
    )
    server
      .notification({
        method: notification.method,
        params: notification.params,
      })
      .catch(error => {
        // Server may not be connected yet (e.g., during startup or after disconnect)
        logger.info(
          `[${serverName}] Failed to forward MCP notification: ${error.message}`,
        )
      })
  })

  return server
}

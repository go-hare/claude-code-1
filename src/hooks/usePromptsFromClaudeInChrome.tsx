import { CHROME_SET_PERMISSION_MODE_METHOD } from '@ant/claude-for-chrome-mcp';
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs';
import { useEffect, useRef } from 'react';
import { logEvent } from 'src/services/analytics/index.js';
import { logForDebugging } from 'src/utils/debug.js';
import { errorMessage } from 'src/utils/errors.js';
import { logError } from 'src/utils/log.js';
import { z } from 'zod/v4';
import type { ConnectedMCPServer, MCPServerConnection } from '../services/mcp/types.js';
import { useMessageQueue } from '../state/AppState.js';
import type { PermissionMode } from '../types/permissions.js';
import { CLAUDE_IN_CHROME_MCP_SERVER_NAME, isTrackedClaudeInChromeTabId } from '../utils/claudeInChrome/common.js';
import { lazySchema } from '../utils/lazySchema.js';

const ChromeSetPermissionModeResultSchema = lazySchema(() =>
  z.object({
    ok: z.boolean(),
    mode: z.string().optional(),
  }),
);

// Chrome extension prompt notification — custom params on notifications/message
const CLAUDE_IN_CHROME_PROMPT_METHOD = 'notifications/message';
const ClaudeInChromePromptParamsSchema = lazySchema(() =>
  z.object({
    prompt: z.string(),
    image: z
      .object({
        type: z.literal('base64'),
        media_type: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
        data: z.string(),
      })
      .optional(),
    tabId: z.number().optional(),
  }),
);

/**
 * A hook that listens for prompt notifications from the Claude for Chrome extension,
 * enqueues them as user prompts, and syncs permission mode changes to the extension.
 */
export function usePromptsFromClaudeInChrome(
  mcpClients: MCPServerConnection[],
  toolPermissionMode: PermissionMode,
): void {
  const mcpClientRef = useRef<ConnectedMCPServer | undefined>(undefined);
  const messageQueue = useMessageQueue();

  useEffect(() => {
    if (process.env.USER_TYPE !== 'ant') {
      return;
    }

    const mcpClient = findChromeClient(mcpClients);
    if (mcpClientRef.current !== mcpClient) {
      mcpClientRef.current = mcpClient;
    }

    if (mcpClient) {
      mcpClient.client.setNotificationHandler(
        CLAUDE_IN_CHROME_PROMPT_METHOD,
        { params: ClaudeInChromePromptParamsSchema() },
        params => {
          if (mcpClientRef.current !== mcpClient) {
            return;
          }
          const { tabId, prompt, image } = params;

          // Process notifications from tabs we're tracking since notifications are broadcasted
          if (typeof tabId !== 'number' || !isTrackedClaudeInChromeTabId(tabId)) {
            return;
          }

          try {
            // Build content blocks if there's an image, otherwise just use the prompt string
            if (image) {
              const contentBlocks: ContentBlockParam[] = [
                { type: 'text', text: prompt },
                {
                  type: 'image',
                  source: {
                    type: image.type,
                    media_type: image.media_type,
                    data: image.data,
                  },
                },
              ];
              messageQueue.enqueuePendingNotification({
                value: contentBlocks,
                mode: 'prompt',
              });
            } else {
              messageQueue.enqueuePendingNotification({ value: prompt, mode: 'prompt' });
            }
          } catch (error) {
            logError(error as Error);
          }
        },
      );
    }
  }, [mcpClients, messageQueue]);

  // Official 2.1.x (IHa): sync permission mode with Chrome extension whenever it
  // changes. bypassPermissions → skip_all_permission_checks; otherwise ask.
  // Success/failure are telemetry'd as chrome_permission_sync.
  useEffect(() => {
    const chromeClient = findChromeClient(mcpClients);
    if (!chromeClient) return;

    const chromeMode = toolPermissionMode === 'bypassPermissions' ? 'skip_all_permission_checks' : 'ask';

    void chromeClient.client
      .request(
        {
          method: CHROME_SET_PERMISSION_MODE_METHOD,
          params: { mode: chromeMode },
        },
        ChromeSetPermissionModeResultSchema(),
      )
      .then(() => {
        logEvent('chrome_permission_sync', {});
      })
      .catch((err: unknown) => {
        logEvent('chrome_permission_sync', { set_mode_failed: true });
        logForDebugging(`claude-in-chrome set_permission_mode failed: ${errorMessage(err)}`, { level: 'error' });
      });
  }, [mcpClients, toolPermissionMode]);
}

function findChromeClient(clients: MCPServerConnection[]): ConnectedMCPServer | undefined {
  return clients.find(
    (client): client is ConnectedMCPServer =>
      client.type === 'connected' && client.name === CLAUDE_IN_CHROME_MCP_SERVER_NAME,
  );
}

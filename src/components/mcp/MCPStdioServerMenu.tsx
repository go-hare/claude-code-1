import figures from 'figures';
import React, { useRef, useState } from 'react';
import type { CommandResultDisplay } from '../../commands.js';
import { Box, Byline, color, Dialog, KeyboardShortcutHint, Text, useTheme } from '@anthropic/ink';
import { isScreenReaderModeEnabled } from '../../utils/screenReaderGate.js';
import { getMcpConfigByName } from '../../services/mcp/config.js';
import { useMcpReconnect, useMcpToggleEnabled } from '../../services/mcp/MCPConnectionManager.js';
import { formatFailedMcpIssue } from '../../services/mcp/mcpConnectionIssue.js';
import { describeMcpConfigFilePath, filterMcpPromptsByServer } from '../../services/mcp/utils.js';
import { useAppState, useAppStateStore } from '../../state/AppState.js';
import { errorMessage } from '../../utils/errors.js';
import { capitalize } from '../../utils/stringUtils.js';
import { ConfigurableShortcutHint } from '../ConfigurableShortcutHint.js';
import { Select } from '../CustomSelect/index.js';
import { Spinner } from '../Spinner.js';
import { CapabilitiesSection } from './CapabilitiesSection.js';
import {
  ComputerUseFirstUseDialog,
  markComputerUseFirstUseTurnedOff,
  needsComputerUseFirstUseConsent,
} from './ComputerUseFirstUseDialog.js';
import type { StdioServerInfo } from './types.js';
import { evaluateLiveMcpServerActionGuard, runSerializedMcpServerAction } from './utils/liveServerActionGuard.js';
import { handleReconnectError, handleReconnectResult } from './utils/reconnectHelpers.js';

type Props = {
  server: StdioServerInfo;
  serverToolsCount: number;
  onViewTools: () => void;
  onCancel: () => void;
  onComplete: (result?: string, options?: { display?: CommandResultDisplay }) => void;
  borderless?: boolean;
};

export function MCPStdioServerMenu({
  server,
  serverToolsCount,
  onViewTools,
  onCancel,
  onComplete,
  borderless = false,
}: Props): React.ReactNode {
  const [theme] = useTheme();
  const mcp = useAppState(s => s.mcp);
  const appStateStore = useAppStateStore();
  const reconnectMcpServer = useMcpReconnect();
  const toggleMcpServer = useMcpToggleEnabled();
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [togglingAction, setTogglingAction] = useState<'enabling' | 'disabling' | null>(null);
  const [showComputerUseFirstUse, setShowComputerUseFirstUse] = useState(false);
  const isTogglingRef = useRef(false);

  const performToggle = React.useCallback(
    async (action: 'enable' | 'disable') => {
      if (isTogglingRef.current) return;
      // Official 2.1.337 (#349): re-check live server state before toggling.
      const guard = evaluateLiveMcpServerActionGuard(appStateStore.getState().mcp.clients, server.name, action);
      if (!guard.proceed) {
        onComplete(guard.message);
        return;
      }
      isTogglingRef.current = true;
      setTogglingAction(action === 'disable' ? 'disabling' : 'enabling');

      try {
        await runSerializedMcpServerAction(server.name, action, () => Promise.resolve(toggleMcpServer(server.name)));
        // Return to the server list so user can continue managing other servers
        onCancel();
      } catch (err) {
        onComplete(`Failed to ${action} MCP server '${server.name}': ${errorMessage(err)}`);
      } finally {
        isTogglingRef.current = false;
        setTogglingAction(null);
      }
    },
    [appStateStore, server.name, toggleMcpServer, onCancel, onComplete],
  );

  const handleToggleEnabled = React.useCallback(async () => {
    // Official 2.1.326 #86: Ignore duplicate Enter while Enable/Disable is in flight.
    if (isTogglingRef.current) return;
    const wasEnabled = server.client.type !== 'disabled';
    const action: 'enable' | 'disable' = wasEnabled ? 'disable' : 'enable';

    // Official 2.1.335 (#80): On macOS, ask first with warnings before enabling computer use.
    if (action === 'enable' && needsComputerUseFirstUseConsent(server.name)) {
      setShowComputerUseFirstUse(true);
      return;
    }

    await performToggle(action);
  }, [server.client.type, server.name, performToggle]);

  const capitalizedServerName = capitalize(String(server.name));

  // Count MCP prompts for this server (skills are shown in /skills, not here)
  const serverCommandsCount = filterMcpPromptsByServer(mcp.commands, server.name).length;

  const menuOptions = [];

  // Only show "View tools" if server is not disabled and has tools
  if (server.client.type !== 'disabled' && serverToolsCount > 0) {
    menuOptions.push({
      label: 'View tools',
      value: 'tools',
    });
  }

  // Only show reconnect option if the server is not disabled
  if (server.client.type !== 'disabled') {
    menuOptions.push({
      label: 'Reconnect',
      value: 'reconnectMcpServer',
    });
  }

  menuOptions.push({
    label: server.client.type !== 'disabled' ? 'Disable in this project' : 'Enable',
    value: 'toggle-enabled',
  });

  // Official 2.1.328 #494: Always end server action menus with Back.
  menuOptions.push({
    label: 'Back',
    value: 'back',
  });

  if (showComputerUseFirstUse) {
    return (
      <ComputerUseFirstUseDialog
        onAnswer={choice => {
          setShowComputerUseFirstUse(false);
          if (choice === 'turn_on') {
            void performToggle('enable');
          } else if (choice === 'turn_off') {
            markComputerUseFirstUseTurnedOff();
            if (server.client.type !== 'disabled') {
              void performToggle('disable');
            } else {
              onComplete('Computer use turned off.');
            }
          }
        }}
      />
    );
  }

  if (isReconnecting || togglingAction !== null) {
    const heading = isReconnecting ? 'Reconnecting to ' : togglingAction === 'enabling' ? 'Enabling ' : 'Disabling ';
    const detail = isReconnecting
      ? ' Restarting MCP server process'
      : togglingAction === 'enabling'
        ? ' Starting MCP server process'
        : ' Stopping MCP server process';
    return (
      <Dialog title={`${capitalizedServerName} MCP Server`} onCancel={() => {}} hideBorder={borderless} hideInputGuide>
        <Text color="text">
          {heading}
          <Text bold>{server.name}</Text>
        </Text>
        <Box>
          <Spinner />
          <Text>{detail}</Text>
        </Box>
        <Text dimColor>This may take a few moments.</Text>
      </Dialog>
    );
  }

  const connectedClient =
    server.client.type === 'connected'
      ? (server.client as {
          protocolEra?: string;
          negotiatedProtocolVersion?: string;
          toolsListError?: string;
        })
      : undefined;

  return (
    <Dialog
      title={`${capitalizedServerName} MCP Server`}
      subtitle="MCP server"
      onCancel={onCancel}
      hideBorder={borderless}
      inputGuide={exitState =>
        exitState.pending ? (
          <Text>Press {exitState.keyName} again to exit</Text>
        ) : (
          <Byline>
            <KeyboardShortcutHint shortcut="↑↓" action="navigate" />
            <KeyboardShortcutHint shortcut="Enter" action="select" />
            <ConfigurableShortcutHint action="confirm:no" context="Confirmation" fallback="Esc" description="back" />
          </Byline>
        )
      }
    >
      <Box flexDirection="column" gap={0}>
        <Box>
          <Text bold>Status: </Text>
          {server.client.type === 'disabled' ? (
            <Text>{color('inactive', theme)(figures.radioOff)} disabled</Text>
          ) : server.client.type === 'connected' ? (
            server.client.toolsListError ? (
              <Text>{color('warning', theme)(figures.warning)} connected · tools fetch failed</Text>
            ) : server.client.capabilities?.tools && serverToolsCount === 0 ? (
              <Text>{color('warning', theme)(figures.warning)} connected · no tools</Text>
            ) : (
              <Text>{color('success', theme)(figures.tick)} connected</Text>
            )
          ) : server.client.type === 'pending' ? (
            <>
              <Text dimColor>{figures.radioOff}</Text>
              <Text> connecting…</Text>
            </>
          ) : (
            <Text>{color('error', theme)(figures.cross)} failed</Text>
          )}
        </Box>

        <Box>
          <Text bold>Command: </Text>
          <Text dimColor>{server.config.command}</Text>
        </Box>

        {server.config.args && server.config.args.length > 0 && (
          <Box>
            <Text bold>Args: </Text>
            <Text dimColor>{server.config.args.join(' ')}</Text>
          </Box>
        )}

        {connectedClient && connectedClient.protocolEra !== 'legacy' && connectedClient.negotiatedProtocolVersion && (
          <Box>
            <Text bold>Protocol: </Text>
            <Text dimColor>{connectedClient.negotiatedProtocolVersion}</Text>
          </Box>
        )}

        <Box>
          <Text bold>Config location: </Text>
          <Text dimColor>{describeMcpConfigFilePath(getMcpConfigByName(server.name)?.scope ?? 'dynamic')}</Text>
        </Box>

        {server.client.type === 'connected' && (
          <CapabilitiesSection
            serverToolsCount={serverToolsCount}
            serverPromptsCount={serverCommandsCount}
            serverResourcesCount={mcp.resources[server.name]?.length || 0}
          />
        )}

        {server.client.type === 'connected' && serverToolsCount > 0 && (
          <Box>
            <Text bold>Tools: </Text>
            <Text dimColor>{serverToolsCount} tools</Text>
          </Box>
        )}

        {server.client.type === 'failed' && (
          <Box flexDirection="column">
            <Text bold>Error: </Text>
            <Text dimColor>{formatFailedMcpIssue(server.client)}</Text>
          </Box>
        )}

        {server.client.type === 'connected' && server.client.toolsListError && (
          <Box flexDirection="column">
            <Text bold>Issue: </Text>
            <Text dimColor>{server.client.toolsListError}</Text>
          </Box>
        )}
        {/* #2151: Show omitted tools count and per-tool schema reasons in /mcp */}
        {server.client.type === 'connected' &&
          !server.client.toolsListError &&
          server.client.droppedTools &&
          server.client.droppedTools.length > 0 && (
            <Box flexDirection="column">
              <Text>
                <Text bold>Issue: </Text>
                <Text dimColor>
                  Claude wasn&apos;t given {server.client.droppedTools.length}{' '}
                  {server.client.droppedTools.length === 1 ? 'tool' : 'tools'} because the Anthropic API would reject{' '}
                  {server.client.droppedTools.length === 1 ? 'its input schema' : 'their input schemas'}. Once the
                  server is fixed, choose Reconnect.
                </Text>
              </Text>
              {server.client.droppedTools.slice(0, 3).map(dropped => (
                <Text key={dropped.toolName} dimColor wrap="truncate-middle">
                  {dropped.toolName || '(unnamed tool)'}: {dropped.reason}
                </Text>
              ))}
              {server.client.droppedTools.length > 3 && (
                <Text dimColor>
                  … and {server.client.droppedTools.length - 3} more{' '}
                  {server.client.droppedTools.length - 3 === 1 ? 'tool' : 'tools'}
                </Text>
              )}
            </Box>
          )}
      </Box>

      {menuOptions.length > 0 && (
        <Box marginTop={1}>
          <Select
            options={menuOptions}
            hideIndexes={!isScreenReaderModeEnabled()}
            disablePrintableKeybindings={!isScreenReaderModeEnabled()}
            onChange={async value => {
              if (value === 'tools') {
                onViewTools();
              } else if (value === 'reconnectMcpServer') {
                setIsReconnecting(true);
                try {
                  const result = await reconnectMcpServer(server.name);
                  const { message } = handleReconnectResult(result, server.name);
                  onComplete?.(message);
                } catch (err) {
                  onComplete?.(handleReconnectError(err, server.name));
                } finally {
                  setIsReconnecting(false);
                }
              } else if (value === 'toggle-enabled') {
                await handleToggleEnabled();
              } else if (value === 'back') {
                onCancel();
              }
            }}
            onCancel={onCancel}
          />
        </Box>
      )}
    </Dialog>
  );
}

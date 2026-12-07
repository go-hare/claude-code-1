import React, { useCallback, useEffect, useRef, useState } from 'react';
import { getIsInteractive } from '../../bootstrap/state.js';
import {
  COMPUTER_USE_NEEDS_CONSENT_MESSAGE,
  COMPUTER_USE_TURNED_OFF_MESSAGE,
  type ComputerUseFirstUseChoice,
  ComputerUseFirstUseDialog,
  needsComputerUseFirstUseConsent,
} from '../../components/mcp/ComputerUseFirstUseDialog.js';
import { MCPSettings } from '../../components/mcp/index.js';
import { MCPReconnect } from '../../components/mcp/MCPReconnect.js';
import { useMcpToggleEnabled } from '../../services/mcp/MCPConnectionManager.js';
import { isVisibleMcpServerForInlineCommand } from '../../services/mcp/mcpReconnectRemedy.js';
import type { MCPServerConnection } from '../../services/mcp/types.js';
import { useAppState } from '../../state/AppState.js';
import type { LocalJSXCommandOnDone } from '../../types/command.js';
import { isBgSessionWithoutTerminal } from '../../utils/concurrentSessions.js';
import { PluginSettings } from '../plugin/PluginSettings.js';

/** Official 2.1.335 (#87): require explicit `<server>` or `all` for enable/disable. */
export const MCP_INLINE_USAGE = 'Usage: /mcp [reconnect|enable|disable (<server>|all)].';

const MCP_INLINE_ACTIONS = new Set(['reconnect', 'enable', 'disable']);

export function formatUnrecognizedMcpAction(action: string): string {
  return `"${action}" isn't a recognized /mcp action. Try reconnect, enable, or disable.`;
}

export const MCP_INLINE_SESSION_UNAVAILABLE = "Reconnect, enable, and disable aren't available in this session.";

export const MCP_INLINE_VIEW_UNAVAILABLE =
  "MCP controls aren't available right now — the terminal is still starting up or is showing another view.";

export type McpInlineTogglePlan =
  | { kind: 'complete'; message: string }
  | { kind: 'consent'; mode: 'single'; server: MCPServerConnection }
  | { kind: 'consent'; mode: 'all'; servers: MCPServerConnection[] }
  | { kind: 'toggle'; mode: 'single'; server: MCPServerConnection }
  | { kind: 'toggle'; mode: 'all'; servers: MCPServerConnection[] };

/**
 * Official 2.1.335 (#80): plan `/mcp enable|disable <server|all>` and gate
 * enabling `computer-use` (directly or via `all`) behind the first-use consent
 * dialog when consent has not yet been accepted or grandfathered.
 */
export function planMcpInlineToggle(opts: {
  action: 'enable' | 'disable';
  target: string;
  clients: readonly MCPServerConnection[];
  needsConsent?: (serverName: string) => boolean;
}): McpInlineTogglePlan {
  const { action, target, clients } = opts;
  const checkConsent = opts.needsConsent ?? (name => needsComputerUseFirstUseConsent(name));
  const isEnabling = action === 'enable';

  if (target !== 'all') {
    const match = clients.find(c => c.name === target);
    if (!match) {
      return { kind: 'complete', message: `MCP server "${target}" not found` };
    }
    const needsToggle = isEnabling ? match.type === 'disabled' : match.type !== 'disabled';
    if (!needsToggle) {
      return {
        kind: 'complete',
        message: `MCP server "${target}" is already ${isEnabling ? 'enabled' : 'disabled'}`,
      };
    }
    if (isEnabling && checkConsent(match.name)) {
      return { kind: 'consent', mode: 'single', server: match };
    }
    return { kind: 'toggle', mode: 'single', server: match };
  }

  const toToggle = clients.filter(c => (isEnabling ? c.type === 'disabled' : c.type !== 'disabled'));
  if (toToggle.length === 0) {
    return {
      kind: 'complete',
      message: `All MCP servers are already ${isEnabling ? 'enabled' : 'disabled'}`,
    };
  }
  if (isEnabling && toToggle.some(c => checkConsent(c.name))) {
    return { kind: 'consent', mode: 'all', servers: toToggle };
  }
  return { kind: 'toggle', mode: 'all', servers: toToggle };
}

type PendingConsentState =
  | { mode: 'single'; server: MCPServerConnection }
  | { mode: 'all'; servers: MCPServerConnection[] };

// TODO: This is a hack to get the context value from toggleMcpServer (useContext only works in a component)
// Ideally, all MCP state and functions would be in global state.
function MCPToggle({
  action,
  target,
  onComplete,
}: {
  action: 'enable' | 'disable';
  target: string;
  onComplete: (result: string) => void;
}): React.ReactNode {
  const mcpClients = useAppState(s => s.mcp.clients);
  const toggleMcpServer = useMcpToggleEnabled();
  const didRun = useRef(false);
  const mountedRef = useRef(true);
  const [pendingConsent, setPendingConsent] = useState<PendingConsentState | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runSingleToggle = useCallback(
    (server: MCPServerConnection) => {
      const isEnabling = action === 'enable';
      void Promise.resolve(toggleMcpServer(server.name))
        .then(() => {
          if (mountedRef.current) {
            onComplete(`MCP server "${server.name}" ${isEnabling ? 'enabled' : 'disabled'}`);
          }
        })
        .catch(err => {
          if (mountedRef.current) {
            const msg = err instanceof Error ? err.message : String(err);
            onComplete(`Failed to ${action} MCP server "${server.name}": ${msg}`);
          }
        });
    },
    [action, toggleMcpServer, onComplete],
  );

  const runAllToggle = useCallback(
    (servers: MCPServerConnection[], suffix?: string) => {
      const isEnabling = action === 'enable';
      void Promise.allSettled(servers.map(s => toggleMcpServer(s.name))).then(results => {
        if (!mountedRef.current) return;
        const failures = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        const succeeded = results.length - failures.length;
        const tail = suffix ? ` ${suffix}` : '';
        if (failures.length === 0) {
          onComplete(`${isEnabling ? 'Enabled' : 'Disabled'} ${succeeded} MCP server(s)${tail}`);
        } else {
          const firstErr =
            failures[0]!.reason instanceof Error ? failures[0]!.reason.message : String(failures[0]!.reason);
          onComplete(
            `${isEnabling ? 'Enabled' : 'Disabled'} ${succeeded}/${results.length} MCP server(s) (${failures.length} failed: ${firstErr})${tail}`,
          );
        }
      });
    },
    [action, toggleMcpServer, onComplete],
  );

  useEffect(() => {
    if (didRun.current) return;
    didRun.current = true;

    const clients = mcpClients.filter(isVisibleMcpServerForInlineCommand);
    const plan = planMcpInlineToggle({ action, target, clients });

    if (plan.kind === 'complete') {
      onComplete(plan.message);
      return;
    }
    if (plan.kind === 'consent') {
      setPendingConsent(
        plan.mode === 'single' ? { mode: 'single', server: plan.server } : { mode: 'all', servers: plan.servers },
      );
      return;
    }
    if (plan.mode === 'single') {
      runSingleToggle(plan.server);
    } else {
      runAllToggle(plan.servers);
    }
  }, [action, target, mcpClients, onComplete, runSingleToggle, runAllToggle]);

  const handleConsentAnswer = useCallback(
    (choice: ComputerUseFirstUseChoice) => {
      if (!pendingConsent) return;
      const current = pendingConsent;
      setPendingConsent(null);

      if (choice === 'turn_on') {
        if (current.mode === 'single') {
          runSingleToggle(current.server);
        } else {
          runAllToggle(current.servers);
        }
        return;
      }

      const declineMessage =
        choice === 'turn_off' ? COMPUTER_USE_TURNED_OFF_MESSAGE : COMPUTER_USE_NEEDS_CONSENT_MESSAGE;

      if (current.mode === 'single') {
        onComplete(declineMessage);
        return;
      }

      const remaining = current.servers.filter(s => s.name !== 'computer-use');
      if (remaining.length === 0) {
        onComplete(declineMessage);
        return;
      }
      runAllToggle(remaining, declineMessage);
    },
    [pendingConsent, runSingleToggle, runAllToggle, onComplete],
  );

  if (pendingConsent) {
    return <ComputerUseFirstUseDialog onAnswer={handleConsentAnswer} />;
  }

  return null;
}

export async function call(onDone: LocalJSXCommandOnDone, _context: unknown, args?: string): Promise<React.ReactNode> {
  if (args) {
    const parts = args.trim().split(/\s+/);

    // Allow /mcp no-redirect to bypass the redirect for testing
    if (parts[0] === 'no-redirect') {
      return <MCPSettings onComplete={onDone} />;
    }

    const action = parts[0] ?? '';
    if (action === '') {
      onDone(MCP_INLINE_USAGE, { display: 'system' });
      return null;
    }
    if (!MCP_INLINE_ACTIONS.has(action)) {
      onDone(formatUnrecognizedMcpAction(action), { display: 'system' });
      return null;
    }
    if (!getIsInteractive()) {
      onDone(MCP_INLINE_VIEW_UNAVAILABLE, { display: 'system' });
      return null;
    }

    if (action === 'reconnect') {
      // densable 2.1.289: bare `/mcp reconnect` and `/mcp reconnect all` both mean all
      const target = parts.slice(1).join(' ') || 'all';
      return <MCPReconnect serverName={target} onComplete={onDone} />;
    }

    // Official 2.1.335 (#87, chunk-b138xt8k.js `xu`):
    // `/mcp enable` and `/mcp disable` with no server name open `<MCPSettings />`
    // in the interactive terminal; require an explicit server name or `all`.
    if (action === 'enable' || action === 'disable') {
      const target = parts.slice(1).join(' ').trim();
      if (target) {
        return <MCPToggle action={action} target={target} onComplete={onDone} />;
      }
      // Fall through to open MCP screen below.
    }
  }

  // densable 2.1.216 sof/CUt: park needs-input in agent view when bg has no attacher.
  // enable/disable/reconnect above still work (steer without the panel).
  if (isBgSessionWithoutTerminal()) {
    const { parkMcpSettingsNeedsInput } = await import('../../utils/bgCommandNeedsPark.js');
    onDone(await parkMcpSettingsNeedsInput(), { display: 'system' });
    return null;
  }

  // Redirect base /mcp command to /plugins installed tab for ant users
  if (process.env.USER_TYPE === 'ant') {
    return <PluginSettings onComplete={onDone} args="manage" showMcpRedirectMessage />;
  }

  return <MCPSettings onComplete={onDone} />;
}

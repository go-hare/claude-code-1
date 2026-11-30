/**
 * AgentView (FleetView) — Full-screen Ink dashboard for managing background sessions.
 *
 * Upstream equivalent: FleetView (Od_) in the official Claude Code binary.
 *
 * Features:
 * - Session list with status icons, age, branch, PR column
 * - Dispatch input to start new background sessions
 * - Pin (Ctrl+T), Rename (Ctrl+R), Kill (Ctrl+X), Attach (Enter)
 * - Custom group (Ctrl+E), group modes state|directory|group (Ctrl+S)
 * - Soft-archive / Earlier, Shift+↑↓ reorder, Alt+1-9 open, Esc quit / double Ctrl+C exit
 * - Fold completed sessions beyond a cap
 * - Sorted: pinned first, then blocked > active > done
 * - Auto-relaunch detection
 * - Repo grouping labels
 */

import React from 'react';
import { ThemeProvider, type Root } from '@anthropic/ink';
import { wrapWithSessionServices } from '../context/sessionServices.js';
import { KeybindingSetup } from '../keybindings/KeybindingProviderSetup.js';
import { AppStateProvider } from '../state/AppState.js';
import { getGlobalConfig, saveGlobalConfig } from '../utils/config.js';
import { createRoot } from '../utils/inkRoot.js';
import { getPlatform } from '../utils/platform.js';
import { isScreenReaderModeEnabled } from '../utils/screenReaderGate.js';
import { getPinnedStorageV5 } from '../utils/storageV5/index.js';
import { getThemeSetting, saveThemeSetting } from '../utils/themeSetting.js';
import { AgentViewApp } from './agentView/AgentViewApp.js';
import { attachToPtySession, ensureDaemonRunning } from './agentView/ptyAttach.js';
import type { AgentViewAction } from './agentView/types.js';
import type { FleetDispatchDefaults } from './fleetView/fleetDispatchDefaults.js';
import { sweepExpiredFleetLauncherDrafts } from './fleetView/launcherDraft.js';

export {
  AGENT_VIEW_EMPTY_HEADING,
  AGENT_VIEW_EMPTY_SUBTITLE,
  AGENT_VIEW_ESC_CLEAR_HINT,
  AGENT_VIEW_RESTORE_HINT,
  buildFleetSessionExtraArgs,
  findNonHeaderRowIndex,
  findPinnedSessionToAutoRelaunch,
  getAgentViewUnavailableSlashHint,
  prReviewStateSeverity,
  restoreAgentViewKilledDraft,
  stepAgentViewEscapeDraft,
  worstPrReviewState,
} from './agentView/helpers.js';

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * densable `ads` / `applyFleetViewHostWindowsEnv`:
 *   `if(O()==="windows"||a.WT_SESSION)process.env.CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT??="1"`
 * FleetView-only. Main REPL `/resume` does not call this (gold neither).
 */
export function applyFleetViewHostWindowsEnv(): void {
  if (getPlatform() === 'windows' || process.env.WT_SESSION) {
    process.env.CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT ??= '1';
  }
}

export async function renderAgentView(options?: {
  enteredViaLeftArrow?: boolean;
  dispatchExtraArgs?: string[];
  /** densable 2.1.289 dispatchDefaults bag from agents argv. */
  dispatchDefaults?: FleetDispatchDefaults;
  cwdFilter?: string;
  currentSessionId?: string;
  /** Official CLAUDE_AGENTS_SELECT — pre-select this session on first mount. */
  restoreSessionId?: string;
  /**
   * When true, caller already ran ensureDaemonRunning (e.g. agentsMain) and
   * owns the in-process manager lifecycle. Skip a second ping/cold-start and
   * do not close any manager on exit.
   */
  daemonAlreadyEnsured?: boolean;
}): Promise<{ resumeHintRequested?: boolean; forkSessionId?: string }> {
  applyFleetViewHostWindowsEnv();

  // Official chO: also accept CLAUDE_AGENTS_SELECT here if not already consumed
  // by agentsMain (in-process remount / left-arrow path).
  const envSelect = process.env.CLAUDE_AGENTS_SELECT;
  if (envSelect) {
    delete process.env.CLAUDE_AGENTS_SELECT;
  }

  // Official KF: ping → GPo cold-start plan → ask_install | in-process transient.
  // CLI agentsMain already ensures before mount — skip dual ensure there.
  let inProcessManager: { close(): Promise<void> } | null = null;
  if (!options?.daemonAlreadyEnsured) {
    const daemon = await ensureDaemonRunning();
    if (!daemon.ok) {
      const msg =
        daemon.reason ??
        "No background daemon is running. Run 'claude daemon install' to set it up as a persistent service.";
      process.stderr.write(`${msg}\n`);
      return {};
    }
    inProcessManager = daemon.manager;
  }

  void sweepExpiredFleetLauncherDrafts();

  // densable: !le().hasOpenedAgentsView → Ae stamp on first fleet open.
  if (!getGlobalConfig().hasOpenedAgentsView) {
    saveGlobalConfig(current => ({ ...current, hasOpenedAgentsView: true }));
  }

  // Track last-selected session so we can restore position after attach.
  // Prefer explicit option, then env select (official initialJobId).
  let lastSelectedSessionId: string | undefined = options?.restoreSessionId ?? envSelect ?? undefined;
  const enteredViaLeftArrow = options?.enteredViaLeftArrow ?? !!(options?.restoreSessionId ?? envSelect);
  // Official J (initialError) — attach failure remounted into FleetView.
  let remountError: string | undefined;
  /** densable resumeHintRequested after Gnm exit-with-hint */
  let resumeHintRequested = false;

  // Create a Root instance (sync render, no race condition)
  // Official uses a persistent Root that survives across attach/detach cycles
  // Official #1890: preserve screen reader mode across AgentView mount/remount.
  const rootOptions = () => ({
    exitOnCtrlC: false,
    isScreenReaderEnabled: isScreenReaderModeEnabled(),
  });
  let root: Root = await createRoot(rootOptions());

  // Official 2.1.295 (#384): if claude agents and the background daemon are
  // both stopped (e.g. SIGTERM/SIGHUP at shutdown/reboot) while a session is
  // open, exit immediately without respawning/starting a new background service.
  let shutdownSignalReceived = false;
  const onShutdownSignal = () => {
    shutdownSignalReceived = true;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { markDaemonShutdownSignaled } = require('../daemon/state.js') as typeof import('../daemon/state.js');
      markDaemonShutdownSignaled();
    } catch {
      // ignore
    }
  };
  const shutdownSignals: NodeJS.Signals[] = ['SIGTERM', 'SIGHUP', 'SIGINT'];
  for (const sig of shutdownSignals) {
    process.on(sig, onShutdownSignal);
  }

  try {
    // Loop: render FleetView → handle action → re-render
    for (;;) {
      if (shutdownSignalReceived) {
        break;
      }
      const action = await new Promise<AgentViewAction>(resolve => {
        // ThemeProvider required: without it useTheme() defaults to 'dark', so
        // selection userMessageBackground paints as rgb(55,55,55) on light terminals.
        // Wrap with SessionServicesProvider when storageV5 is pinned so draft pre-exit flush has storageV5.
        root.render(
          wrapWithSessionServices(
            <ThemeProvider initialState={getThemeSetting()} onThemeSave={saveThemeSetting}>
              <AppStateProvider>
                <KeybindingSetup>
                  <AgentViewApp
                    enteredViaLeftArrow={enteredViaLeftArrow}
                    dispatchExtraArgs={options?.dispatchExtraArgs}
                    dispatchDefaults={options?.dispatchDefaults}
                    cwdFilter={options?.cwdFilter}
                    currentSessionId={options?.currentSessionId}
                    restoreSessionId={lastSelectedSessionId}
                    initialError={remountError}
                    onAction={resolve}
                  />
                </KeybindingSetup>
              </AppStateProvider>
            </ThemeProvider>,
            getPinnedStorageV5(),
          ),
        );
      });

      // Consume remount error after first paint of this iteration.
      remountError = undefined;

      if (action.type === 'open') {
        // Official: handoffAltScreen prevents unmount from exiting alt screen
        root.handoffAltScreen();
        // Official (Windows only): handoffRawMode prevents unmount from disabling raw mode
        if (getPlatform() === 'windows') {
          root.handoffRawMode();
        }
      }

      root.unmount();

      if (action.type === 'done') {
        resumeHintRequested = !!action.resumeHintRequested;
        break;
      }

      if (shutdownSignalReceived) {
        break;
      }

      // Official fleet host: type==="login" → Tfr + Login, remount fleet.
      // No invent: skip runOrgMemoryAuthBoundary / storageV5 Abs / hint (not in tip).
      if (action.type === 'login') {
        const { Login } = await import('../commands/login/login.js');
        const { getOauthTokenEnvStartingMessage } = await import('../commands/login/oauthTokenEnvWarning.js');
        const { getClientType } = await import('../bootstrap/state.js');
        root = await createRoot(rootOptions());
        const loginResult = await Promise.race([
          new Promise<boolean>(resolve => {
            root.render(
              <ThemeProvider initialState={getThemeSetting()} onThemeSave={saveThemeSetting}>
                <AppStateProvider>
                  <KeybindingSetup>
                    <Login onDone={success => resolve(success)} startingMessage={getOauthTokenEnvStartingMessage()} />
                  </KeybindingSetup>
                </AppStateProvider>
              </ThemeProvider>,
            );
          }),
          root.waitUntilExit().then(() => 'exited' as const),
        ]);
        root.unmount();
        if (loginResult === 'exited') break;
        if (loginResult && getClientType() === 'gateway') break;
        if (shutdownSignalReceived) break;
        root = await createRoot(rootOptions());
        continue;
      }

      if (action.type === 'open') {
        // Official (Windows only): re-enable raw mode + ref stdin after Ink unmount
        if (getPlatform() === 'windows' && process.stdin.isTTY) {
          process.stdin.setRawMode(true);
          process.stdin.ref();
        }

        lastSelectedSessionId = action.sessionId;
        // Attach to PTY socket (same as official: raw terminal ↔ PTY host)
        // densable: after detach, if(X) process.stdout.write(BwH()) then cj_/createRoot.
        // BwH is emitted at end of attachToPtySession (enterAltScreenSequence).
        const attachResult = await attachToPtySession(action.short, {
          forceUnresponsive: action.forceUnresponsive,
          replyOnResume: action.replyOnResume,
          afterNoResponse: action.afterNoResponse,
        });
        // Official: (J = k.msg) on attach_failed / still-starting settle.
        remountError = attachResult.error;
        if (shutdownSignalReceived) {
          break;
        }
      }

      // Re-create root for next iteration (official: cj_ / createRoot after detach)
      root = await createRoot(rootOptions());
    }
  } finally {
    for (const sig of shutdownSignals) {
      process.off(sig, onShutdownSignal);
    }
  }

  // Cleanup in-process bgManager if we started one
  if (inProcessManager) {
    try {
      await inProcessManager.close();
    } catch {
      // ignore close errors on exit path
    }
  }

  // Hard-disable raw mode if still on (Windows handoff / partial teardown).
  // Prevents blank TTY where shell never regains cooked mode after hang.
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false);
    } catch {
      // ignore
    }
    try {
      process.stdin.ref?.();
      process.stdin.unref?.();
    } catch {
      // ignore
    }
  }

  // Leave alt screen / restore cursor in case unmount raced with handoff.
  try {
    process.stdout.write('\x1b[?25h\x1b[0m');
  } catch {
    // ignore
  }

  return {
    resumeHintRequested,
    forkSessionId: options?.currentSessionId ?? options?.restoreSessionId ?? lastSelectedSessionId,
  };
}

import React from 'react';
import type { StatsStore } from './context/stats.js';
import type { Root } from '@anthropic/ink';
import { markSessionExiting } from './dialog/useDialogMailboxBridge.js';
import type { Props as REPLProps } from './screens/REPL.js';
import type { AppState } from './state/AppStateStore.js';
import type { FpsMetrics } from './utils/fpsTracker.js';

type AppWrapperProps = {
  getFpsMetrics: () => FpsMetrics | undefined;
  stats?: StatsStore;
  initialState: AppState;
};

import type { BackgroundSeedMessage } from './cli/bg/helpers.js';
import type { LeftArrowOpenOptions } from './cli/bg/leftArrowAgents.js';

/** Left-arrow payload from REPL → main → openAgentsViaLeftArrow (Sj4/aAf). */
export type LeftArrowAgentsHandoff = {
  /** Transcript snapshot for official Sj4 / Vy6 seed. */
  messages?: BackgroundSeedMessage[];
} & Pick<
  LeftArrowOpenOptions,
  | 'via'
  | 'confirmedInterstitial'
  | 'deferWaitMs'
  | 'deferCapFired'
  | 'inflightCount'
  | 'inflightKinds'
  | 'restartableCount'
  | 'partialChars'
  | 'partialText'
  | 'boundaryUuid'
  | 'agentsCount'
  | 'checkpoint'
  | 'liveMonitorSlugs'
  | 'sessionPermissionRules'
  | 'memoryToggledOff'
  | 'replyOnResume'
  | 'abortAfterFlush'
> & {
    /** densable qpe already ran vHy — main mounts fleet only (yHy analog). */
    alreadyOpened?: import('./cli/bg/leftArrowAgents.js').LeftArrowOpenResult;
  };

export type LaunchReplResult =
  | { type: 'exit' }
  | ({ type: 'agents'; messages: BackgroundSeedMessage[] } & LeftArrowAgentsHandoff);

export async function launchRepl(
  root: Root,
  appProps: AppWrapperProps,
  replProps: REPLProps,
  renderAndRun: (root: Root, element: React.ReactNode) => Promise<void>,
): Promise<LaunchReplResult> {
  const { App } = await import('./components/App.js');
  const { SentryErrorBoundary } = await import('./components/SentryErrorBoundary.js');
  const { REPL } = await import('./screens/REPL.js');

  let switchToAgents = false;
  let agentsHandoff: LeftArrowAgentsHandoff = { messages: [] };
  // Gold empty-← is XE.onBgDetach on the PromptInput instance, not onLeftArrow.
  // Daemon must not pass onOpenAgents — that would re-enter REPL's iHt/fleet wrapper
  // if the PromptInput `onBgDetach ?? prop` bypass were ever dropped.
  const onOpenAgents =
    process.env.CLAUDE_BG_BACKEND === 'daemon'
      ? undefined
      : (payload?: LeftArrowAgentsHandoff) => {
          // Official Szp: attribute left-arrow open to needs-input nudge window.
          void import('./utils/fleetNeedsInputNudge.js').then(m => {
            m.recordFleetOpenViaLeft();
          });
          agentsHandoff = {
            messages: payload?.messages ?? [],
            via: payload?.via,
            confirmedInterstitial: payload?.confirmedInterstitial,
            deferWaitMs: payload?.deferWaitMs,
            deferCapFired: payload?.deferCapFired,
            inflightCount: payload?.inflightCount,
            inflightKinds: payload?.inflightKinds,
            restartableCount: payload?.restartableCount,
            partialChars: payload?.partialChars,
            partialText: payload?.partialText,
            boundaryUuid: payload?.boundaryUuid,
            agentsCount: payload?.agentsCount,
            checkpoint: payload?.checkpoint,
            liveMonitorSlugs: payload?.liveMonitorSlugs,
            sessionPermissionRules: payload?.sessionPermissionRules,
            memoryToggledOff: payload?.memoryToggledOff,
            // densable aAf: replyOnResume + abortAfterFlush (query AC)
            replyOnResume: payload?.replyOnResume,
            abortAfterFlush: payload?.abortAfterFlush,
            alreadyOpened: payload?.alreadyOpened,
          };
          // densable left-arrow RC handoff: unmount runs useReplBridge cleanup
          // which nulls the global handle and starts host_exit teardown *before*
          // main → openAgentsViaLeftArrow. Stash the live handle and latch
          // skipArchive so (1) openAgents can still build REATTACH_* / flush and
          // (2) concurrent host_exit join does not archive the session the
          // forked worker must reattach (2.1.228 #5 / densable To/Ks).
          try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const { getReplBridgeHandle, stashLeftArrowBridgeHandle } =
              require('./bridge/replBridgeHandle.js') as typeof import('./bridge/replBridgeHandle.js');
            const bridge = getReplBridgeHandle();
            if (bridge) {
              stashLeftArrowBridgeHandle(bridge);
              void bridge.teardown({ skipArchive: true }).catch(() => {
                /* join/latch best-effort — openAgents will retry teardown */
              });
            }
          } catch {
            /* bridge module optional at this edge */
          }
          // In normal mode: hand off alt screen / raw mode so unmount does NOT
          // write EXIT_ALT_SCREEN (or drop raw on Windows). Without this, ←
          // opens AgentsView via main-buffer flash then re-enter alt — broken paint.
          // Mirrors AgentView open→attach path and official in-process left-arrow
          // remount (Lj_ unmount → setImmediate → createRoot / mountFleetView).
          switchToAgents = true;
          root.handoffAltScreen();
          if (process.platform === 'win32') {
            root.handoffRawMode();
          }
          root.unmount();
        };

  const element = (
    <SentryErrorBoundary name="RootREPLBoundary">
      <App {...appProps}>
        <REPL {...replProps} onOpenAgents={onOpenAgents} />
      </App>
    </SentryErrorBoundary>
  );

  root.render(element);

  // Start rendezvous server for bg sessions (daemon ↔ session communication)
  if (process.env.CLAUDE_BG_RENDEZVOUS_SOCK) {
    const { startRendezvousServer } = await import('./daemon/rendezvousServer.js');
    await startRendezvousServer();
  }

  const stopRendezvousIfActive = async (): Promise<void> => {
    if (process.env.CLAUDE_CODE_SESSION_KIND === 'bg' || process.env.CLAUDE_BG_RENDEZVOUS_SOCK) {
      const { stopRendezvousServer } = await import('./daemon/rendezvousServer.js');
      stopRendezvousServer();
    }
  };

  const { startDeferredPrefetches } = await import('./cli/mainBootstrap.js');
  startDeferredPrefetches();
  try {
    await root.waitUntilExit();
  } catch (err) {
    // Official 2.1.326 #108: mark session exiting before teardown/shutdown so pending
    // background-agent permission prompts are not treated as user refusals.
    markSessionExiting();
    // densable A0r/$Ji — unrecoverable render while canary armed → died:render_error
    let canaryNote = '';
    try {
      const { markFullscreenBootRenderError } = await import('./utils/fullscreen.js');
      if (await markFullscreenBootRenderError().catch(() => false)) {
        canaryNote =
          ' It happened while the fullscreen renderer was starting, so the next launch will use the classic renderer (CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 forces that any time).';
      }
    } catch {
      // optional
    }
    const message = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console -- surface fatal UI error after Ink crash
    console.error(`Claude Code exited after an unrecoverable interface error (${message}).${canaryNote}`);
    await stopRendezvousIfActive();
    const { gracefulShutdown } = await import('./utils/gracefulShutdown.js');
    await gracefulShutdown(1);
    return { type: 'exit' };
  }

  if (switchToAgents) {
    return {
      type: 'agents',
      ...agentsHandoff,
      messages: agentsHandoff.messages ?? [],
    };
  }

  markSessionExiting();
  await stopRendezvousIfActive();

  const { gracefulShutdown } = await import('./utils/gracefulShutdown.js');
  await gracefulShutdown(0);
  return { type: 'exit' };
}

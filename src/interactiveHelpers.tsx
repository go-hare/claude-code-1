import { feature } from 'bun:bundle';
import { appendFileSync } from 'fs';
import React from 'react';
import { logEvent } from 'src/services/analytics/index.js';
import { gracefulShutdown, gracefulShutdownSync } from 'src/utils/gracefulShutdown.js';
import {
  type ChannelEntry,
  getAllowedChannels,
  setAllowedChannels,
  setHasDevChannels,
  setSessionTrustAccepted,
  setStatsStore,
} from './bootstrap/state.js';
import type { Command } from './commands.js';
import { createStatsStore, type StatsStore } from './context/stats.js';
import { getSystemContext } from './context.js';
import { initializeTelemetryAfterTrust } from './entrypoints/init.js';
import { AlternateScreen, isSynchronizedOutputSupported } from '@anthropic/ink';
import type { RenderOptions, Root, TextProps } from '@anthropic/ink';
import { KeybindingSetup } from './keybindings/KeybindingProviderSetup.js';
import { startDeferredPrefetches } from './cli/mainBootstrap.js';
import { initializeGrowthBook, resetGrowthBook } from './services/analytics/growthbook.js';
import { isQualifiedForGrove } from './services/api/grove.js';
import { handleMcpjsonServerApprovals, type McpApprovalSkipWarning } from './services/mcpServerApproval.js';
import { AppStateProvider } from './state/AppState.js';
import { getDefaultAppState } from './state/AppStateStore.js';
import { onChangeAppState } from './state/onChangeAppState.js';
import { ThemeProvider } from '@anthropic/ink';
import type { ToolPermissionContext } from './Tool.js';
import { normalizeApiKeyForConfig } from './utils/authPortable.js';
import {
  getExternalClaudeMdIncludes,
  getMemoryFiles,
  registerClaudeMdPermissionContextSource,
  shouldShowClaudeMdExternalIncludesWarning,
} from './utils/claudemd.js';
import { RootSessionSlot } from './utils/hostSlot.js';
import { getBootstrapSession } from './utils/sessionHost.js';
import {
  checkHasTrustDialogAccepted,
  getCustomApiKeyStatus,
  getGlobalConfig,
  saveGlobalConfig,
} from './utils/config.js';
import { requiresFolderTrustForSession } from './utils/config/trust.js';
import { updateDeepLinkTerminalPreference } from './utils/deepLink/terminalPreference.js';
import { isEnvTruthy, isRunningOnHomespace } from './utils/envUtils.js';
import { type FpsMetrics, FpsTracker } from './utils/fpsTracker.js';
import { updateGithubRepoPathMapping } from './utils/githubRepoPathMapping.js';
import { applyConfigEnvironmentVariables } from './utils/managedEnv.js';
import type { PermissionMode } from './utils/permissions/PermissionMode.js';
import {
  getFrameTimingLogPath,
  isPowerupOnboardingEnabled,
  resolveFrameTimingSampleEvery,
} from './utils/residualFinalEnvGates.js';
import { getBaseRenderOptions } from './utils/renderOptions.js';
import { isBgSession } from './utils/concurrentSessions.js';
import { isSafeModeEnabled } from './utils/safeMode.js';
import { releaseEarlyInputCapture } from './utils/earlyInput.js';
import { isFullscreenEnvEnabled, mouseTrackingProp } from './utils/fullscreen.js';
import { getPlatform } from './utils/platform.js';
import { markSessionExiting } from './dialog/useDialogMailboxBridge.js';
import { getInitialSettings, hasSkipDangerousModePermissionPrompt } from './utils/settings/settings.js';
import type { ThemeSetting } from './utils/theme.js';
import { getThemeSetting, saveThemeSetting } from './utils/themeSetting.js';

/**
 * Official 2.1.326 #347 (`rPr`): new users who have never completed onboarding
 * and have no explicit theme configured default to `'auto'` (match terminal)
 * instead of `'dark'`.
 */
export function getFirstRunThemeSetting(): ThemeSetting {
  const initialTheme = getInitialSettings().theme;
  if (typeof initialTheme === 'string' && initialTheme.length > 0) {
    return getThemeSetting();
  }
  const config = getGlobalConfig();
  if (config.theme !== undefined && config.theme !== 'dark') {
    return getThemeSetting();
  }
  if (!config.hasCompletedOnboarding && config.lastOnboardingVersion === undefined) {
    return 'auto';
  }
  return getThemeSetting();
}

export function completeOnboarding(): void {
  saveGlobalConfig(current => ({
    ...current,
    hasCompletedOnboarding: true,
    lastOnboardingVersion: MACRO.VERSION,
  }));
}
export function showDialog<T = void>(root: Root, renderer: (done: (result: T) => void) => React.ReactNode): Promise<T> {
  return new Promise<T>(resolve => {
    const done = (result: T): void => void resolve(result);
    root.render(renderer(done));
  });
}

/**
 * Render an error message through Ink, then unmount and exit.
 * Use this for fatal errors after the Ink root has been created —
 * console.error is swallowed by Ink's patchConsole, so we render
 * through the React tree instead.
 */
export async function exitWithError(root: Root, message: string, beforeExit?: () => Promise<void>): Promise<never> {
  return exitWithMessage(root, message, { color: 'error', beforeExit });
}

/**
 * Render a message through Ink, then unmount and exit.
 * Use this for messages after the Ink root has been created —
 * console output is swallowed by Ink's patchConsole, so we render
 * through the React tree instead.
 */
export async function exitWithMessage(
  root: Root,
  message: string,
  options?: {
    color?: TextProps['color'];
    exitCode?: number;
    beforeExit?: () => Promise<void>;
  },
): Promise<never> {
  const { Text } = await import('@anthropic/ink');
  const color = options?.color;
  const exitCode = options?.exitCode ?? 1;
  root.render(color ? <Text color={color}>{message}</Text> : <Text>{message}</Text>);
  root.unmount();
  await options?.beforeExit?.();
  // eslint-disable-next-line custom-rules/no-process-exit -- exit after Ink unmount
  process.exit(exitCode);
}

/** Setup dialogs paint on the alt screen so Esc does not land on the main buffer. */
function setupScreenHost(children: React.ReactNode): React.ReactNode {
  if (!isFullscreenEnvEnabled()) return children;
  return <AlternateScreen mouseTracking={mouseTrackingProp()}>{children}</AlternateScreen>;
}

const setupDialogPermissionContextSlot = new RootSessionSlot<{
  getter?: () => ToolPermissionContext | undefined;
}>(() => ({}));

/**
 * Registers the launch ToolPermissionContext source for ephemeral setup dialogs
 * so `<AppStateProvider>` mounted by `showSetupDialog()` inherits CLI deny rules
 * and `--restricted` rather than shadowing `claudemd`'s permission context with
 * an empty default context.
 */
export function setSetupDialogPermissionContextSource(
  getter: (() => ToolPermissionContext | undefined) | undefined,
): void {
  setupDialogPermissionContextSlot.of(getBootstrapSession()).getter = getter;
}

function getSetupDialogPermissionContext(): ToolPermissionContext | undefined {
  return setupDialogPermissionContextSlot.peek(getBootstrapSession())?.getter?.();
}

export async function showSetupDialog<T = void>(
  root: Root,
  renderer: (done: (result: T) => void) => React.ReactNode,
  options?: { onChangeAppState?: typeof onChangeAppState; toolPermissionContext?: ToolPermissionContext },
): Promise<T> {
  const setupToolPermissionContext = options?.toolPermissionContext ?? getSetupDialogPermissionContext();
  const initialState = setupToolPermissionContext
    ? {
        ...getDefaultAppState(),
        toolPermissionContext: setupToolPermissionContext,
      }
    : undefined;
  const result = await new Promise<T>(resolve => {
    let settled = false;
    const done = (value: T): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    root.render(
      setupScreenHost(
        <ThemeProvider initialState={getFirstRunThemeSetting()} onThemeSave={saveThemeSetting}>
          <AppStateProvider initialState={initialState} onChangeAppState={options?.onChangeAppState}>
            <KeybindingSetup>{renderer(done)}</KeybindingSetup>
          </AppStateProvider>
        </ThemeProvider>,
      ),
    );
    // Official 2.1.326 #68/#69: if Ink unmounts early (e.g., Ctrl+C/Ctrl+D),
    // avoid hanging forever awaiting `done` and flush a clean newline before exit.
    void root.waitUntilExit?.()?.then(
      () => {
        if (!settled) {
          settled = true;
          try {
            process.stdout.write('\n');
          } catch {
            // ignore
          }
          gracefulShutdownSync(1);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          gracefulShutdownSync(1);
        }
      },
    );
  });
  // Unmount the ephemeral setup-dialog <AppStateProvider> once the dialog
  // resolves (outside React's synchronous commit/effect stack via the await
  // boundary) so its claudemd source and engineStore registration cannot
  // outlive the dialog or shadow subsequent startup checks.
  try {
    root.render(setupScreenHost(null));
  } catch {
    // Ignore if root already exited or a test mock rejects null renders.
  }
  return result;
}

/**
 * Render the main UI into the root and wait for it to exit.
 * Handles the common epilogue: start deferred prefetches, wait for exit, graceful shutdown.
 */
export async function renderAndRun(root: Root, element: React.ReactNode): Promise<void> {
  root.render(element);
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
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { markFullscreenBootRenderError } =
        require('./utils/fullscreen.js') as typeof import('./utils/fullscreen.js');
      if (await markFullscreenBootRenderError().catch(() => false)) {
        canaryNote =
          ' It happened while the fullscreen renderer was starting, so the next launch will use the classic renderer (CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 forces that any time).';
      }
    } catch {
      // optional
    }
    const message = err instanceof Error ? err.message : String(err);
    // eslint-disable-next-line no-console -- Ink may have swallowed console; surface fatal UI error
    console.error(`Claude Code exited after an unrecoverable interface error (${message}).${canaryNote}`);
    await gracefulShutdown(1);
    return;
  }
  markSessionExiting();
  await gracefulShutdown(0);
}

/** densable `qs` return — onboarding flag plus `us` persist/skip banner. */
export type SetupScreensResult = {
  onboardingShown: boolean;
  mcpApprovalSkipWarning: McpApprovalSkipWarning | null;
};

function setupScreensResult(
  onboardingShown: boolean,
  mcpApprovalSkipWarning: McpApprovalSkipWarning | null = null,
): SetupScreensResult {
  return { onboardingShown, mcpApprovalSkipWarning };
}

const TRANSPORT_ENV_KEYS = [
  'HTTPS_PROXY',
  'https_proxy',
  'HTTP_PROXY',
  'http_proxy',
  'ALL_PROXY',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  'ANTHROPIC_BASE_URL',
  'NODE_EXTRA_CA_CERTS',
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
] as const;

/**
 * Apply settings-configured environment variables (which already reconfigures
 * global proxy/CA/mTLS agents internally) and reset + re-initialize GrowthBook
 * whenever transport/proxy/CA/mTLS env vars changed so interactive sessions do
 * not stay stuck with a torn-down GrowthBook client (`state.client === null`).
 */
export function applyConfigEnvAndRefreshGrowthBook(opts?: { onInitError?: (err: unknown) => void }): boolean {
  const prevTransportEnv = TRANSPORT_ENV_KEYS.map(key => process.env[key]);
  applyConfigEnvironmentVariables();
  const changed = TRANSPORT_ENV_KEYS.some((key, idx) => process.env[key] !== prevTransportEnv[idx]);
  if (changed) {
    resetGrowthBook({ preservePendingExposures: true });
    const initPromise = initializeGrowthBook();
    if (opts?.onInitError) {
      void initPromise.catch(opts.onInitError);
    } else {
      void initPromise;
    }
  }
  return changed;
}

export async function showSetupScreens(
  root: Root,
  permissionMode: PermissionMode,
  allowDangerouslySkipPermissions: boolean,
  commands?: Command[],
  claudeInChrome?: boolean,
  devChannels?: ChannelEntry[],
  strictMcpConfig?: boolean,
): Promise<SetupScreensResult> {
  // Official 2.1.341 (#249): Demo mode (`IS_DEMO`) and background sessions now
  // require folder trust unless `projects["<path>"].hasTrustDialogAccepted === true`
  // in `~/.claude.json`. Bridge reattach still bypasses onboarding/trust.
  if (process.env.CLAUDE_BRIDGE_REATTACH_SESSION) {
    setSessionTrustAccepted(true);
    const mcpApprovalSkipWarning = isSafeModeEnabled()
      ? null
      : await handleMcpjsonServerApprovals(root, {
          strictMcpConfig,
        });
    return setupScreensResult(false, mcpApprovalSkipWarning);
  }
  if (isBgSession()) {
    if (
      !isEnvTruthy(process.env.CLAUBBIT) &&
      process.env.NODE_ENV !== 'test' &&
      requiresFolderTrustForSession({ isBgSession: true })
    ) {
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        await exitWithError(
          root,
          'Folder trust is required for this directory before starting a background session. Run `claude` interactively in this directory once to accept trust.',
        );
        return setupScreensResult(false);
      }
      const { TrustDialog } = await import('./components/TrustDialog/TrustDialog.js');
      await showSetupDialog(root, done => <TrustDialog commands={commands} onDone={done} />);
    }
    setSessionTrustAccepted(true);
    // #2046: `claude --bg --safe-mode` never starts project MCP servers, so do
    // not pause startup to prompt for project MCP server approvals.
    const mcpApprovalSkipWarning = isSafeModeEnabled()
      ? null
      : await handleMcpjsonServerApprovals(root, {
          strictMcpConfig,
        });
    return setupScreensResult(false, mcpApprovalSkipWarning);
  }

  if (process.env.NODE_ENV === 'test' || isEnvTruthy(false)) {
    return setupScreensResult(false);
  }
  const isDemoMode = isEnvTruthy(process.env.IS_DEMO);
  if (isDemoMode) {
    if (!isEnvTruthy(process.env.CLAUBBIT) && requiresFolderTrustForSession({ isDemo: true })) {
      const { TrustDialog } = await import('./components/TrustDialog/TrustDialog.js');
      await showSetupDialog(root, done => <TrustDialog commands={commands} onDone={done} />);
    }
    return setupScreensResult(false);
  }

  if (getPlatform() === 'windows' || process.env.WT_SESSION) {
    process.env.CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT ??= '1';
  }

  // Detach the startup listener but keep typed text for the REPL prompt.
  releaseEarlyInputCapture();

  const config = getGlobalConfig();
  let onboardingShown = false;
  let mcpApprovalSkipWarning: McpApprovalSkipWarning | null = null;
  // Official ors: check hasCompletedOnboarding (not config.theme — auto theme leaves theme unset)
  // plus CLAUDE_CODE_POWERUP_ONBOARDING=banner|step.
  if (!config.hasCompletedOnboarding || isPowerupOnboardingEnabled()) {
    onboardingShown = true;
    const { Onboarding } = await import('./components/Onboarding.js');
    await showSetupDialog(
      root,
      done => (
        <Onboarding
          onDone={() => {
            completeOnboarding();
            void done();
          }}
        />
      ),
      { onChangeAppState },
    );
  }

  // Always show the trust dialog in interactive sessions, regardless of permission mode.
  // The trust dialog is the workspace trust boundary — it warns about untrusted repos
  // and checks CLAUDE.md external includes. bypassPermissions mode
  // only affects tool execution permissions, not workspace trust.
  // Note: non-interactive sessions (CI/CD with -p) never reach showSetupScreens at all.
  // Skip permission checks in claubbit
  if (!isEnvTruthy(process.env.CLAUBBIT)) {
    // Fast-path: skip TrustDialog import+render when CWD is already trusted.
    // If it returns true, the TrustDialog would auto-resolve regardless of
    // security features, so we can skip the dynamic import and render cycle.
    if (!checkHasTrustDialogAccepted()) {
      const { TrustDialog } = await import('./components/TrustDialog/TrustDialog.js');
      await showSetupDialog(root, done => <TrustDialog commands={commands} onDone={done} />);
    }

    // Signal that trust has been verified for this session.
    // GrowthBook checks this to decide whether to include auth headers.
    setSessionTrustAccepted(true);

    // densable ors: only reset GrowthBook when onboarding had not completed before this launch.
    if (config.hasCompletedOnboarding) {
      void initializeGrowthBook();
    } else {
      resetGrowthBook();
      void initializeGrowthBook();
    }

    // Now that trust is established, prefetch system context if it wasn't already
    void getSystemContext();

    // densable `us` — always run; settings errors become the skip banner.
    mcpApprovalSkipWarning = await handleMcpjsonServerApprovals(root, { strictMcpConfig });

    // Check for claude.md includes that need approval.
    // Re-assert the launch permission context around the CLAUDE.md scan so an
    // ephemeral setup-dialog <AppStateProvider> (e.g. handleMcpjsonServerApprovals)
    // cannot shadow Read deny rules or --restricted.
    let externalIncludes: ReturnType<typeof getExternalClaudeMdIncludes> | null = null;
    const setupPermissionContext = getSetupDialogPermissionContext();
    const restoreClaudeMdPerm = setupPermissionContext
      ? registerClaudeMdPermissionContextSource(() => setupPermissionContext)
      : undefined;
    try {
      if (await shouldShowClaudeMdExternalIncludesWarning()) {
        externalIncludes = getExternalClaudeMdIncludes(await getMemoryFiles(true));
      }
    } finally {
      restoreClaudeMdPerm?.();
    }
    if (externalIncludes !== null) {
      const { ClaudeMdExternalIncludesDialog } = await import('./components/ClaudeMdExternalIncludesDialog.js');
      await showSetupDialog(root, done => (
        <ClaudeMdExternalIncludesDialog onDone={done} isStandaloneDialog externalIncludes={externalIncludes} />
      ));
    }
  }

  // Track current repo path for teleport directory switching (fire-and-forget)
  // This must happen AFTER trust to prevent untrusted directories from poisoning the mapping
  void updateGithubRepoPathMapping();
  if (feature('LODESTONE')) {
    updateDeepLinkTerminalPreference();
  }

  // Apply full environment variables after trust dialog is accepted OR in bypass mode
  // In bypass mode (CI/CD, automation), we trust the environment so apply all variables
  // In normal mode, this happens after the trust dialog is accepted
  // This includes potentially dangerous environment variables from untrusted sources
  applyConfigEnvAndRefreshGrowthBook();

  // Initialize telemetry after env vars are applied so OTEL endpoint env vars and
  // otelHeadersHelper (which requires trust to execute) are available.
  // Defer to next tick so the OTel dynamic import resolves after first render
  // instead of during the pre-render microtask queue.
  setImmediate(() => initializeTelemetryAfterTrust());

  if (await isQualifiedForGrove()) {
    const { GroveDialog } = await import('src/components/grove/Grove.js');
    const decision = await showSetupDialog<string>(root, done => (
      <GroveDialog
        showIfAlreadyViewed={false}
        location={onboardingShown ? 'onboarding' : 'policy_update_modal'}
        onDone={done}
      />
    ));
    if (decision === 'escape') {
      logEvent('tengu_grove_policy_exited', {});
      gracefulShutdownSync(0);
      return setupScreensResult(false, mcpApprovalSkipWarning);
    }
  }

  // Check for custom API key
  // On homespace, ANTHROPIC_API_KEY is preserved in process.env for child
  // processes but ignored by Claude Code itself (see auth.ts).
  if (process.env.ANTHROPIC_API_KEY && !isRunningOnHomespace()) {
    const customApiKeyTruncated = normalizeApiKeyForConfig(process.env.ANTHROPIC_API_KEY);
    const keyStatus = getCustomApiKeyStatus(customApiKeyTruncated);
    if (keyStatus === 'new') {
      const { ApproveApiKey } = await import('./components/ApproveApiKey.js');
      await showSetupDialog<boolean>(
        root,
        done => <ApproveApiKey customApiKeyTruncated={customApiKeyTruncated} onDone={done} />,
        { onChangeAppState },
      );
    }
  }

  if (
    (permissionMode === 'bypassPermissions' || allowDangerouslySkipPermissions) &&
    !hasSkipDangerousModePermissionPrompt()
  ) {
    const { BypassPermissionsModeDialog } = await import('./components/BypassPermissionsModeDialog.js');
    await showSetupDialog(root, done => <BypassPermissionsModeDialog onAccept={done} />);
  }

  // --dangerously-load-development-channels confirmation. On accept, append
  // dev channels to any --channels list already set in main.tsx. Org policy
  // is NOT bypassed — gateChannelServer() still runs; this flag only exists
  // to sidestep the --channels approved-server allowlist.
  if (devChannels && devChannels.length > 0) {
    const { DevChannelsDialog } = await import('./components/DevChannelsDialog.js');
    await showSetupDialog(root, done => (
      <DevChannelsDialog
        channels={devChannels}
        onAccept={() => {
          // Mark dev entries per-entry so the allowlist bypass doesn't leak
          // to --channels entries when both flags are passed.
          setAllowedChannels([...getAllowedChannels(), ...devChannels.map(c => ({ ...c, dev: true }))]);
          setHasDevChannels(true);
          void done();
        }}
      />
    ));
  }

  // Show Chrome onboarding for first-time Claude in Chrome users
  if (claudeInChrome && !getGlobalConfig().hasCompletedClaudeInChromeOnboarding) {
    const { ClaudeInChromeOnboarding } = await import('./components/ClaudeInChromeOnboarding.js');
    await showSetupDialog(root, done => <ClaudeInChromeOnboarding onDone={done} />);
  }

  return setupScreensResult(onboardingShown, mcpApprovalSkipWarning);
}

export function getRenderContext(exitOnCtrlC: boolean): {
  renderOptions: RenderOptions;
  getFpsMetrics: () => FpsMetrics | undefined;
  stats: StatsStore;
} {
  let lastFlickerTime = 0;
  const baseOptions = getBaseRenderOptions(exitOnCtrlC);

  // Log analytics event when stdin override is active
  if (baseOptions.stdin) {
    logEvent('tengu_stdin_interactive', {});
  }

  const fpsTracker = new FpsTracker();
  const stats = createStatsStore();
  setStatsStore(stats);

  // Bench mode: when set, append per-frame phase timings as JSONL for
  // offline analysis by bench/repl-scroll.ts. Captures the full TUI
  // render pipeline (yoga → screen buffer → diff → optimize → stdout)
  // so perf work on any phase can be validated against real user flows.
  // Official: FRAME_TIMING_LOG path + FRAME_TIMING_SAMPLE_EVERY stride.
  const frameTimingLogPath = getFrameTimingLogPath();
  const frameTimingSampleEvery = resolveFrameTimingSampleEvery();
  let frameTimingSampleCounter = 0;
  return {
    getFpsMetrics: () => fpsTracker.getMetrics(),
    stats,
    renderOptions: {
      ...baseOptions,
      onFrame: event => {
        fpsTracker.record(event.durationMs);
        stats.observe('frame_duration_ms', event.durationMs);
        if (frameTimingLogPath && event.phases) {
          frameTimingSampleCounter += 1;
          if (frameTimingSampleCounter % frameTimingSampleEvery === 0) {
            // Bench-only env-var-gated path: sync write so no frames dropped
            // on abrupt exit. ~100 bytes at ≤60fps is negligible. rss/cpu are
            // single syscalls; cpu is cumulative — bench side computes delta.
            const line =
              // eslint-disable-next-line custom-rules/no-direct-json-operations -- tiny object, hot bench path
              JSON.stringify({
                total: event.durationMs,
                ...event.phases,
                rss: process.memoryUsage.rss(),
                cpu: process.cpuUsage(),
              }) + '\n';
            // eslint-disable-next-line custom-rules/no-sync-fs -- bench-only, sync so no frames dropped on exit
            appendFileSync(frameTimingLogPath, line);
          }
        }
        // Skip flicker reporting for terminals with synchronized output —
        // DEC 2026 buffers between BSU/ESU so clear+redraw is atomic.
        if (isSynchronizedOutputSupported()) {
          return;
        }
        for (const flicker of event.flickers) {
          if (flicker.reason === 'resize') {
            continue;
          }
          const now = Date.now();
          if (now - lastFlickerTime < 1000) {
            logEvent('tengu_flicker', {
              desiredHeight: flicker.desiredHeight,
              actualHeight: flicker.availableHeight,
              reason: flicker.reason,
            } as unknown as Record<string, boolean | number | undefined>);
          }
          lastFlickerTime = now;
        }
      },
    },
  };
}

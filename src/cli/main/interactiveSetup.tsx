import { feature } from 'bun:bundle';
import type { Root } from '@anthropic/ink';
import { type AgentDefinition, isCustomAgent } from 'src/tools/AgentTool/loadAgentsDir.js';
import chalk from 'chalk';
import { isAbsolute, resolve } from 'path';
import {
  type ChannelEntry,
  getFlagSettingsExpectedContent,
  getFlagSettingsPath,
  getIsRemoteMode,
  getUserMsgOptIn,
} from '../../bootstrap/state.js';
import type { Command } from '../../commands.js';
import type { StatsStore } from '../../context/stats.js';
import {
  buildSettingsFixPrompt,
  launchInvalidSettingsDialog,
  launchSnapshotUpdateDialog,
} from '../../dialogLaunchers.js';
import { addToHistory, shouldOmitPromptFromHistory } from '../../history.js';
import { exitWithError, getRenderContext, showSetupDialog, showSetupScreens } from '../../interactiveHelpers.js';
import { refreshGrowthBookAfterAuthChange } from '../../services/analytics/growthbook.js';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js';
import {
  codeModeWarningNotice,
  getCodeModeOptInState,
  isCodeModeOptInDialogOpen,
  recordCodeModeSignedInAccount,
  reviewCodeModeOptInAfterInit,
} from '../../services/codeMode/optIn.js';
import type { MCPServerConnection, ScopedMcpServerConfig } from '../../services/mcp/types.js';
import { shouldEnablePromptSuggestion } from '../../services/PromptSuggestion/promptSuggestion.js';
import { type AppState, createEmptyLiveReplicas, IDLE_SPECULATION_STATE } from '../../state/AppStateStore.js';
import type { Tool, ToolPermissionContext } from '../../Tool.js';
import type { Message as MessageType } from '../../types/message.js';
import { isAdvisorEnabled } from '../../utils/advisor.js';
import { isAgentSwarmsEnabled } from '../../utils/agentSwarmsEnabled.js';
import { uniq } from '../../utils/array.js';
import { installAsciicastRecorder } from '../../utils/asciicast.js';
import { getOauthAccountInfo, getRateLimitTier, getSubscriptionType, validateForceLoginOrg } from '../../utils/auth.js';
import {
  filterUnseenSecurityWarnings,
  getGlobalConfig,
  getRemoteControlAtStartup,
  markSecurityWarningsSeen,
  saveGlobalConfig,
} from '../../utils/config.js';
import { logForDebugging } from '../../utils/debug.js';
import {
  bootstrapSessionEffort,
  emitOrgEffortExceedWarning,
  pdSessionEffort,
  resolveBootstrapUltracodeFlag,
  teSettingsEffortTable,
} from '../../utils/effort.js';
import { getInitialFastModeSetting } from '../../utils/fastMode.js';
import type { FpsMetrics } from '../../utils/fpsTracker.js';
import { gracefulShutdown, gracefulShutdownSync } from '../../utils/gracefulShutdown.js';
import { createUserMessage } from '../../utils/messages.js';
import { getModelDeprecationWarning } from '../../utils/model/deprecation.js';
import { type APIProvider, detectCloudModelConfigWarnings } from '../../utils/model/providers.js';
import { isClaudeAISubscriber } from '../../utils/auth.js';
import type { PermissionMode } from '../../utils/permissions/PermissionMode.js';
import { subprocessEnvScrubNotification } from '../../utils/permissions/permissionSetup.js';
import { getPluginAgentStartupNotice } from '../../utils/plugins/pluginLoader.js';
import { computeAwaySummaryEnabled, computeShowMessageTimestamps } from '../../utils/settings/applySettingsChange.js';
import { getInitialSettings, getSettingsWithErrors } from '../../utils/settings/settings.js';
import { plural } from '../../utils/stringUtils.js';
import { computeInitialTeamContext } from '../../utils/swarm/reconnection.js';
import type { ThinkingConfig } from '../../utils/thinking.js';
import { resetUserCache } from '../../utils/user.js';
import { logSessionTelemetry, logStartupTelemetry } from '../mainBootstrap.js';
import { getTeammateUtils } from './teammateUtils.js';
import type { AgentDefinitionsBag, MainSessionConfig, RootCliOptions, StartupNotification } from './types.js';
import { isSessionDataUploadDisabled } from '../../utils/residualFinalEnvGates.js';

type CodeModeDecision = ReturnType<typeof getCodeModeOptInState>;

export async function runInteractiveSetupScreens(params: {
  permissionMode: PermissionMode;
  allowDangerouslySkipPermissions: boolean;
  commands: Command[];
  enableClaudeInChrome: boolean;
  devChannels: ChannelEntry[] | undefined;
  strictMcpConfig: boolean;
  addDir: string[];
  repinnedAddDirsForTrust: readonly string[] | undefined;
  worktreeEnabled: boolean;
  preSetupCwd: string;
  remoteControlOption: string | true | undefined;
  mainThreadAgentDefinition: AgentDefinition | undefined;
  prompt: string | undefined;
  inputPrompt: string | AsyncIterable<string>;
  buildCodeModeStartupInput: () => Parameters<typeof reviewCodeModeOptInAfterInit>[0];
  rebuildToolsForCodeModeSwitch: () => Promise<void>;
  startupProvider: APIProvider;
  codeModeDecision: CodeModeDecision;
  setRemoteControl: (val: boolean) => void;
  allowedTools?: readonly string[];
  disallowedTools?: readonly string[];
  baseTools?: readonly string[];
}): Promise<{
  exitedEarly: boolean;
  root: Root;
  getFpsMetrics: () => FpsMetrics | undefined;
  stats: StatsStore;
  mcpApprovalSkipWarning: { key: string; text: string } | null;
  remoteControl: boolean;
  codeModeDecision: CodeModeDecision;
  prompt: string | undefined;
  inputPrompt: string | AsyncIterable<string>;
  leftOutAddDirs: string[];
  leftOutResolvedDirs: string[];
}> {
  const {
    permissionMode,
    allowDangerouslySkipPermissions,
    commands,
    enableClaudeInChrome,
    devChannels,
    strictMcpConfig,
    addDir,
    repinnedAddDirsForTrust,
    worktreeEnabled,
    preSetupCwd,
    remoteControlOption,
    mainThreadAgentDefinition,
    buildCodeModeStartupInput,
    rebuildToolsForCodeModeSwitch,
    startupProvider,
    setRemoteControl,
  } = params;

  let prompt = params.prompt;
  let inputPrompt = params.inputPrompt;
  let remoteControl = false;
  let codeModeDecision = params.codeModeDecision;

  const ctx = getRenderContext(false);
  const getFpsMetrics = ctx.getFpsMetrics;
  const stats = ctx.stats;
  // Install asciicast recorder before Ink mounts (ant-only, opt-in via CLAUDE_CODE_TERMINAL_RECORDING=1)
  if (process.env.USER_TYPE === 'ant') {
    installAsciicastRecorder();
  }

  // densable iIh — fullscreen boot canary reconcile before Ink mount.
  try {
    const { reconcileFullscreenBootAtLaunch, armFullscreenBootCanary } = await import('../../utils/fullscreen.js');
    reconcileFullscreenBootAtLaunch();
    // densable aIh — await arm before createRoot (SEA: await aIh then Ink).
    await armFullscreenBootCanary();
  } catch {
    // canary optional at early boot
  }

  const { createRoot } = await import('../../utils/inkRoot.js');
  const root = await createRoot(ctx.renderOptions);

  // Log startup time now, before any blocking dialog renders. Logging
  // from REPL's first render (the old location) included however long
  // the user sat on trust/OAuth/onboarding/resume-picker — p99 was ~70s
  // dominated by dialog-wait time, not code-path startup.
  logEvent('tengu_timer', {
    event: 'startup' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    durationMs: Math.round(process.uptime() * 1000),
  });

  logForDebugging('[STARTUP] Running showSetupScreens()...');
  const setupScreensStart = Date.now();
  const setupScreens = await showSetupScreens(
    root,
    permissionMode,
    allowDangerouslySkipPermissions,
    commands,
    enableClaudeInChrome,
    devChannels,
    strictMcpConfig,
  );
  const { onboardingShown } = setupScreens;
  const mcpApprovalSkipWarning = setupScreens.mcpApprovalSkipWarning;
  logForDebugging(`[STARTUP] showSetupScreens() completed in ${Date.now() - setupScreensStart}ms`);

  // Official 2.1.326 #323 & 2.1.336-337 #216: prompt trust confirmation for any
  // untrusted `--add-dir` folders before starting the interactive session.
  // When `whyAddedFoldersCannotBeLeftOut` returns undefined, answering No leaves
  // out that directory (`No, start without it`) and strips it from permissions,
  // CLAUDE.md, and sandbox; otherwise No exits (`No, exit`), as does Esc.
  const leftOutAddDirs: string[] = [];
  const leftOutResolvedDirs: string[] = [];
  if (addDir.length > 0) {
    const [
      { folderToTrustBeforeAdding },
      { AddedFolderTrustPrompt },
      { getStartupLeftOutAddDirs, setStartupLeftOutAddDirs },
      { formatResumeToolListFlags, whyAddedFoldersCannotBeLeftOut },
    ] = await Promise.all([
      import('../../commands/add-dir/validation.js'),
      import('../../commands/add-dir/add-dir.js'),
      import('../../bootstrap/state/sessionLifecycle.js'),
      import('./permissionsAndTools.js'),
    ]);
    const cannotLeaveOutReason = whyAddedFoldersCannotBeLeftOut({
      onboardingShown,
      prompt,
      inputPrompt,
      agentChosen: mainThreadAgentDefinition !== undefined,
      remoteSession: getIsRemoteMode(),
      inWorktree: worktreeEnabled,
    });
    const seenTrustedPaths = new Set<string>();
    const keptAddDirs: string[] = [];
    for (let i = 0; i < addDir.length; i++) {
      const rawDir = addDir[i]!;
      const resolvedDir =
        repinnedAddDirsForTrust?.[i] ??
        (worktreeEnabled && !isAbsolute(rawDir) ? resolve(preSetupCwd, rawDir) : rawDir);
      const untrusted = folderToTrustBeforeAdding(resolvedDir);
      if (!untrusted || seenTrustedPaths.has(untrusted.path)) {
        keptAddDirs.push(rawDir);
        continue;
      }
      const outcome = await showSetupDialog<'trust' | 'leave-out' | 'exit'>(root, done => (
        <AddedFolderTrustPrompt
          folder={untrusted}
          atStartup
          onAnswer={trusted => done(trusted ? 'trust' : 'exit')}
          onLeaveOut={cannotLeaveOutReason === undefined ? () => done('leave-out') : undefined}
        />
      ));
      if (outcome === 'exit') {
        const resumeToolFlags = formatResumeToolListFlags({
          allowedTools: params.allowedTools,
          disallowedTools: params.disallowedTools,
          tools: params.baseTools,
        });
        const resumeFlagSuffix = resumeToolFlags ? ` (${resumeToolFlags})` : '';
        await gracefulShutdown(1, 'other', {
          finalMessage: `To go on without it, start again with the same flags but without --add-dir ${rawDir}. Add --resume${resumeFlagSuffix} to pick up an earlier conversation.`,
        });
        return {
          exitedEarly: true,
          root,
          getFpsMetrics,
          stats,
          mcpApprovalSkipWarning,
          remoteControl,
          codeModeDecision,
          prompt,
          inputPrompt,
          leftOutAddDirs,
          leftOutResolvedDirs,
        };
      }
      if (outcome === 'leave-out') {
        leftOutAddDirs.push(rawDir);
        leftOutResolvedDirs.push(resolvedDir, untrusted.path);
        logForDebugging(`[STARTUP] Started without --add-dir ${rawDir} (use /add-dir to add a directory)`);
        continue;
      }
      seenTrustedPaths.add(untrusted.path);
      keptAddDirs.push(rawDir);
    }
    if (leftOutAddDirs.length > 0) {
      addDir.splice(0, addDir.length, ...keptAddDirs);
      setStartupLeftOutAddDirs(leftOutAddDirs);
      const recordedLeftOut = getStartupLeftOutAddDirs();
      process.stderr.write(
        chalk.yellow(`Started without --add-dir ${recordedLeftOut.join(', ')} (use /add-dir to add a directory).\n`),
      );
    }
  }

  // Now that trust is established and GrowthBook has auth headers,
  // resolve the --remote-control / --rc entitlement gate.
  if (feature('BRIDGE_MODE') && remoteControlOption !== undefined) {
    const { getBridgeDisabledReason } = await import('../../bridge/bridgeEnabled.js');
    const disabledReason = await getBridgeDisabledReason();
    remoteControl = disabledReason === null;
    setRemoteControl(remoteControl);
    if (disabledReason) {
      process.stderr.write(chalk.yellow(`${disabledReason}\n--rc flag ignored.\n`));
    }
  }

  // Check for pending agent memory snapshot updates (only for --agent mode, ant-only)
  if (
    feature('AGENT_MEMORY_SNAPSHOT') &&
    mainThreadAgentDefinition &&
    isCustomAgent(mainThreadAgentDefinition) &&
    mainThreadAgentDefinition.memory &&
    mainThreadAgentDefinition.pendingSnapshotUpdate
  ) {
    const agentDef = mainThreadAgentDefinition;
    const choice = await launchSnapshotUpdateDialog(root, {
      agentType: agentDef.agentType,
      scope: agentDef.memory!,
      snapshotTimestamp: agentDef.pendingSnapshotUpdate!.snapshotTimestamp,
    });
    if (choice === 'merge') {
      const { buildMergePrompt } = await import('../../components/agents/SnapshotUpdateDialog.js');
      const mergePrompt = buildMergePrompt(agentDef.agentType, agentDef.memory!);
      inputPrompt = inputPrompt ? `${mergePrompt}\n\n${inputPrompt}` : mergePrompt;
    }
    agentDef.pendingSnapshotUpdate = undefined;
  }

  // Skip executing /login if we just completed onboarding for it
  if (onboardingShown && prompt?.trim().toLowerCase() === '/login') {
    prompt = '';
  }

  if (onboardingShown) {
    // Refresh auth-dependent services now that the user has logged in during onboarding.
    // Keep in sync with the post-login logic in src/commands/login.tsx
    resetUserCache();
    refreshGrowthBookAfterAuthChange();
    void import('../../bridge/trustedDevice.js').then(m => {
      m.clearTrustedDeviceToken();
      return m.enrollTrustedDevice();
    });
  }

  // Validate that the active token's org matches forceLoginOrgUUID (if set
  // in managed settings). Runs after onboarding so managed settings and
  // login state are fully loaded.
  const orgValidation = await validateForceLoginOrg();
  if (!orgValidation.valid) {
    await exitWithError(root, (orgValidation as { valid: false; message: string }).message);
  }

  // Official 2.1.328 (`DAl` / Wave 1B): post-init 2-phase Code Mode opt-in
  // review after auth/onboarding init so freshly loaded account/org policy
  // is evaluated before launching the REPL.
  const postInitAccount = getOauthAccountInfo();
  recordCodeModeSignedInAccount({
    accountUuid: postInitAccount?.accountUuid,
    organizationUuid: postInitAccount?.organizationUuid,
    subscriptionType: getSubscriptionType(),
    rateLimitTier: getRateLimitTier() ?? undefined,
  });
  const codeModeReviewOutcome = await reviewCodeModeOptInAfterInit(buildCodeModeStartupInput());
  if (codeModeReviewOutcome === 'restart_into_mode' || codeModeReviewOutcome === 'restart_without_mode') {
    await rebuildToolsForCodeModeSwitch();
    codeModeDecision = getCodeModeOptInState();
  } else if (codeModeReviewOutcome === 'ask' && isCodeModeOptInDialogOpen()) {
    const { CodeModeOptInDialog } = await import('../../components/CodeModeOptInDialog.js');
    const outcome = await showSetupDialog<'none' | 'restart_into_mode' | 'restart_without_mode'>(root, done => (
      <CodeModeOptInDialog onDone={done} />
    ));
    if (outcome === 'restart_into_mode') {
      await rebuildToolsForCodeModeSwitch();
    }
    codeModeDecision = getCodeModeOptInState();
  } else {
    codeModeDecision = getCodeModeOptInState();
  }

  // Official 2.1.328 (`chunk@308207798.js @18373`) + 2.1.345 (#306): discover
  // undecided Bedrock / Vertex model upgrade candidates and run real 3P
  // availability/config probing on Bedrock, Vertex, AND Foundry startup,
  // writing `CLAUDE_CODE_3P_PROBE_WROTE_*` and applying stepped-down defaults.
  if (startupProvider === 'bedrock' || startupProvider === 'vertex' || startupProvider === 'foundry') {
    const liveProbe = process.env.NODE_ENV !== 'test';
    void import('../../utils/model/thirdPartyModelUpgrade.js')
      .then(async mod => {
        const probeOptions = {
          liveProbe: liveProbe && mod.hasThirdPartyLiveProbeCredentials(startupProvider),
          timeoutMs: mod.THIRD_PARTY_LIVE_PROBE_TIMEOUT_MS,
        };
        const extraCandidatesByTier: Partial<Record<'opus' | 'sonnet' | 'haiku', string[]>> = {};
        if (startupProvider === 'bedrock' || startupProvider === 'vertex') {
          const undecided = await mod.discoverUndecidedThirdPartyUpgradeCandidates(startupProvider, {
            probeModel: id => mod.probeThirdPartyModelAvailability(startupProvider, id, probeOptions),
          });
          if (undecided.length > 0) {
            logForDebugging(
              `[${startupProvider}-upgrade] ${undecided.length} undecided model upgrade candidate(s): ${undecided.map(c => `${c.fromKey}->${c.toKey}`).join(', ')}`,
            );
            for (const c of undecided) {
              const list = extraCandidatesByTier[c.tier] ?? [];
              list.push(c.toModelId);
              extraCandidatesByTier[c.tier] = list;
            }
          }
        }
        await mod.probeAndApplyThirdPartyTierDefaults(startupProvider, {
          extraCandidatesByTier,
          ...probeOptions,
        });
      })
      .catch(err => {
        logForDebugging(
          `[${startupProvider}-probe] startup probe skipped: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  return {
    exitedEarly: false,
    root,
    getFpsMetrics,
    stats,
    mcpApprovalSkipWarning,
    remoteControl,
    codeModeDecision,
    prompt,
    inputPrompt,
    leftOutAddDirs,
    leftOutResolvedDirs,
  };
}

export async function runInteractiveInvalidSettingsCheck(params: {
  root: Root;
  inputPrompt: string | AsyncIterable<string>;
}): Promise<string | AsyncIterable<string>> {
  const { root } = params;
  let inputPrompt = params.inputPrompt;

  // Show settings validation errors after trust is established
  // MCP config errors don't block settings from loading, so exclude them
  const { errors } = getSettingsWithErrors();
  const keyedErrors = errors
    .filter(e => !e.mcpErrorMetadata)
    .map(e => ({
      error: e,
      seenKey: e.path.startsWith('permissions')
        ? `perm-rule:${e.file ?? ''}:${e.path}:${String(e.invalidValue ?? '')}:${e.message}`
        : undefined,
    }));
  const unseen = filterUnseenSecurityWarnings(keyedErrors);
  const nonMcpErrors = unseen.map(u => u.error);
  if (nonMcpErrors.length > 0) {
    const settingsResult = await launchInvalidSettingsDialog(root, {
      settingsErrors: nonMcpErrors,
      onExit: () => gracefulShutdownSync(1),
    });
    // Blocking modal InvalidSettingsDialog was explicitly displayed and
    // dismissed by the user above. Inline permission-rule startup warnings
    // are NOT marked seen here — LogoV2.tsx marks them seen via
    // PermissionRuleWarningsSeenObserver only once visible in the viewport (#2273).
    const seenKeys = unseen.map(u => u.seenKey).filter((k): k is string => k !== undefined);
    if (seenKeys.length > 0) {
      markSecurityWarningsSeen(seenKeys);
    }
    if (settingsResult === 'fix') {
      const fixPrompt = buildSettingsFixPrompt(nonMcpErrors, {
        flagSettingsPath: getFlagSettingsExpectedContent() === undefined ? getFlagSettingsPath() : undefined,
      });
      if (fixPrompt) {
        inputPrompt = inputPrompt ? `${fixPrompt}\n\n${inputPrompt}` : fixPrompt;
      }
    }
  }
  return inputPrompt;
}

export function buildInteractiveInitialStateAndSessionConfig(params: {
  options: RootCliOptions;
  agentSetting: string | undefined;
  resolvedInitialModel: string;
  initialMainLoopModel: string | null;
  codeModeDecision: CodeModeDecision;
  permissionModeNotification: string | undefined;
  permissionModeCli: string | undefined;
  dangerouslySkipPermissions: boolean | undefined;
  mainThreadAgentDefinition: AgentDefinition | undefined;
  mcpApprovalSkipWarning: { key: string; text: string } | null;
  overlyBroadBashPermissions: Array<{ ruleDisplay: string; sourceDisplay: string }>;
  toolPermissionContext: ToolPermissionContext;
  remoteControl: boolean;
  remoteControlName: string | undefined;
  kairosEnabled: boolean;
  verbose: boolean | undefined;
  agentDefinitions: AgentDefinitionsBag;
  thinkingEnabled: boolean;
  thinkingConfig: ThinkingConfig;
  inputPrompt: string | AsyncIterable<string>;
  outputFormat: 'text' | 'json' | 'stream-json' | undefined;
  advisorModel: string | undefined;
  assistantTeamContext: AppState['teamContext'] | undefined;
  sessionTeamContext: AppState['teamContext'] | undefined;
  debug: boolean;
  debugToStderr: boolean;
  commands: Command[];
  mcpCommands: Command[];
  mcpTools: Tool[];
  mcpClients: MCPServerConnection[];
  ide: boolean;
  disableSlashCommands: boolean;
  dynamicMcpConfig: Record<string, ScopedMcpServerConfig>;
  strictMcpConfig: boolean;
  systemPrompt: string | undefined;
  appendSystemPrompt: string | undefined;
  appendSubagentSystemPrompt: string | undefined;
  taskListId: string | undefined;
  userSpecifiedFallbackModel: string | undefined;
}): {
  initialState: AppState;
  initialNotifications: StartupNotification[];
  sessionConfig: MainSessionConfig;
} {
  const {
    options,
    agentSetting,
    resolvedInitialModel,
    initialMainLoopModel,
    codeModeDecision,
    permissionModeNotification,
    permissionModeCli,
    dangerouslySkipPermissions,
    mainThreadAgentDefinition,
    mcpApprovalSkipWarning,
    overlyBroadBashPermissions,
    toolPermissionContext,
    remoteControl,
    remoteControlName,
    kairosEnabled,
    verbose,
    agentDefinitions,
    thinkingEnabled,
    thinkingConfig,
    inputPrompt,
    outputFormat,
    advisorModel,
    assistantTeamContext,
    sessionTeamContext,
    debug,
    debugToStderr,
    commands,
    mcpCommands,
    mcpTools,
    mcpClients,
    ide,
    disableSlashCommands,
    dynamicMcpConfig,
    strictMcpConfig,
    systemPrompt,
    appendSystemPrompt,
    appendSubagentSystemPrompt,
    taskListId,
    userSpecifiedFallbackModel,
  } = params;

  // Log model config at startup (densable adds default_env_var)
  logEvent('tengu_startup_manual_model_config', {
    cli_flag: options.model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    env_var: process.env.ANTHROPIC_MODEL as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    default_env_var: process.env.ANTHROPIC_DEFAULT_MODEL as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    settings_file: (getInitialSettings() || {}).model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    subscriptionType: getSubscriptionType() as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    agent: agentSetting as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  });

  // Get deprecation warning for the initial model (resolvedInitialModel computed earlier for hooks parallelization)
  const deprecationWarning = getModelDeprecationWarning(resolvedInitialModel);

  // Build initial notification queue
  const initialNotifications: StartupNotification[] = [];
  // Official 2.1.328: surface Code Mode refusal once using the shared
  // `'code-mode-status'` key so REPL.tsx does not emit a duplicate toast.
  if (codeModeDecision.state === 'refused') {
    initialNotifications.push({
      key: 'code-mode-status',
      text: codeModeWarningNotice(codeModeDecision.why),
      color: 'warning',
      priority: 'high',
    });
  }
  // Official 2.1.323 #2211: surface plugin `settings.agent` deprecation notice on startup.
  const pluginAgentNotice = getPluginAgentStartupNotice();
  if (pluginAgentNotice) {
    initialNotifications.push({
      key: 'plugin-agent-deprecation-notice',
      text: pluginAgentNotice,
      color: 'warning',
      priority: 'high',
    });
  }
  // initialPermissionModeFromCLI runs before agents are loaded, so it cannot
  // see an --agent frontmatter permissionMode. Its scrub branch is an early
  // return, so when scrub is set this is the only other notification source
  // and the fallback cannot mask a different one.
  const scrubNotification =
    permissionModeNotification ??
    subprocessEnvScrubNotification({
      permissionModeCli,
      dangerouslySkipPermissions,
      agentPermissionMode: mainThreadAgentDefinition?.permissionMode,
    });
  if (scrubNotification) {
    initialNotifications.push({
      key: 'permission-mode-notification',
      text: scrubNotification,
      priority: 'high',
    });
  }
  // densable `if(tt) le.push({key:tt.key,text:tt.text,color:"warning",priority:"high"})`
  if (mcpApprovalSkipWarning) {
    initialNotifications.push({
      key: mcpApprovalSkipWarning.key,
      text: mcpApprovalSkipWarning.text,
      color: 'warning',
      priority: 'high',
    });
  }
  if (deprecationWarning) {
    initialNotifications.push({
      key: 'model-deprecation-warning',
      text: deprecationWarning,
      color: 'warning',
      priority: 'high',
    });
  }
  // Official 2.1.345 (#298): Warn on Bedrock/Vertex region mismatches or partial [1m] settings.
  const cloudModelWarnings = detectCloudModelConfigWarnings({
    configuredModel: resolvedInitialModel,
  });
  for (const warn of cloudModelWarnings) {
    initialNotifications.push({
      key: `cloud-model-warning-${warn.code}`,
      text: warn.message,
      color: 'warning',
      priority: 'high',
    });
  }
  // Official 2.1.345 (#291): Notice for subscribers at startup when fast mode is on.
  if (isClaudeAISubscriber() && getInitialFastModeSetting(resolvedInitialModel)) {
    initialNotifications.push({
      key: 'fast-mode-usage-credits-notice',
      text: 'Fast mode is on — draws from usage credits, purchased separately from your plan.',
      color: 'warning',
      priority: 'medium',
    });
  }
  if (overlyBroadBashPermissions.length > 0) {
    const displayList = uniq(overlyBroadBashPermissions.map(p => p.ruleDisplay));
    const displays = displayList.join(', ');
    const sources = uniq(overlyBroadBashPermissions.map(p => p.sourceDisplay)).join(', ');
    const n = displayList.length;
    initialNotifications.push({
      key: 'overly-broad-bash-notification',
      text: `${displays} allow ${plural(n, 'rule')} from ${sources} ${plural(n, 'was', 'were')} ignored \u2014 not available for Ants, please use auto-mode instead`,
      color: 'warning',
      priority: 'high',
    });
  }

  const teammateUtils = getTeammateUtils();
  const effectiveToolPermissionContext = {
    ...toolPermissionContext,
    mode:
      isAgentSwarmsEnabled() && teammateUtils?.isPlanModeRequired?.() ? ('plan' as const) : toolPermissionContext.mode,
  };
  // All startup opt-in paths (--tools, --brief, defaultView) have fired
  // above; initialIsBriefOnly just reads the resulting state.
  const initialIsBriefOnly = feature('KAIROS') || feature('KAIROS_BRIEF') ? getUserMsgOptIn() : false;
  const fullRemoteControl = remoteControl || getRemoteControlAtStartup() || kairosEnabled;
  let ccrMirrorEnabled = false;
  if (feature('CCR_MIRROR') && !fullRemoteControl) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { isCcrMirrorEnabled } =
      require('../../bridge/bridgeEnabled.js') as typeof import('../../bridge/bridgeEnabled.js');
    /* eslint-enable @typescript-eslint/no-require-imports */
    ccrMirrorEnabled = isCcrMirrorEnabled();
  }

  const initialSettings = getInitialSettings();
  const initialState: AppState = {
    settings: initialSettings,
    tasks: {},
    transcripts: {},
    runningSubagents: 0,
    // densable taskDecorations — filled by useSubagentStatusLine.
    taskDecorations: {},
    agentNameRegistry: new Map(),
    // densable 2.1.225 sendMessagePins — confirmed SendMessage peer by name
    sendMessagePins: {},
    // densable storedImagePaths — [Image #N] click-to-open file paths
    storedImagePaths: new Map(),
    // densable displayedMessageContent — MessageDisplay SFa map (SFa when !verbose)
    displayedMessageContent: {},
    verbose: verbose ?? getGlobalConfig().verbose ?? false,
    mainLoopModel: initialMainLoopModel,
    mainLoopModelForSession: null,
    isBriefOnly: initialIsBriefOnly,
    expandedView: getGlobalConfig().showSpinnerTree
      ? 'teammates'
      : getGlobalConfig().showExpandedTodos
        ? 'tasks'
        : 'none',
    // densable replTab:"convo", panelFileView:null, diffPanelVisible:!1, paneHoldsToasts:!1
    replTab: 'convo',
    panelFileView: null,
    diffPanelVisible: false,
    paneHoldsToasts: false,
    showTeammateMessagePreview: isAgentSwarmsEnabled() ? false : undefined,
    selectedIPAgentIndex: -1,
    coordinatorTaskIndex: -1,
    // densable idleTeammatesExpanded — G7 idle_summary collapse (cIa=3).
    idleTeammatesExpanded: false,
    // densable Xat residual — seed briefTranscript from viewMode/settings.
    briefTranscript: (() => {
      const s = getInitialSettings();
      // Lazy require avoids circular import at module init.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { isFocusViewActive, setSessionBriefTranscript } =
        require('../../utils/focusView.js') as typeof import('../../utils/focusView.js');
      if (verbose === true) {
        setSessionBriefTranscript(false);
        return false;
      }
      const j = isFocusViewActive(s.viewMode, s.briefTranscript);
      setSessionBriefTranscript(j);
      return j;
    })(),
    viewSelectionMode: 'none',
    queueEditIndex: null,
    footerSelection: null,
    toolPermissionContext: effectiveToolPermissionContext,
    agent: mainThreadAgentDefinition?.agentType,
    agentDefinitions,
    mcp: {
      clientsInitialized: false,
      clients: [],
      tools: [],
      commands: [],
      resources: {},
      resourceTemplates: {},
      suppressedPluginMcpServers: [],
      pluginReconnectKey: 0,
    },
    plugins: {
      enabled: [],
      disabled: [],
      commands: [],
      errors: [],
      installationStatus: {
        marketplaces: [],
        plugins: [],
      },
      needsRefresh: false,
    },
    statusLineText: undefined,
    kairosEnabled,
    remoteSessionUrl: undefined,
    remoteConnectionStatus: 'connecting',
    remoteBackgroundTaskCount: 0,
    replBridgeEnabled: fullRemoteControl || ccrMirrorEnabled,
    replBridgeExplicit: remoteControl,
    replBridgeOutboundOnly: ccrMirrorEnabled,
    replBridgeConnected: false,
    replBridgeSessionActive: false,
    replBridgeReconnecting: false,
    replBridgeConnectUrl: undefined,
    replBridgeSessionUrl: undefined,
    replBridgeEnvironmentId: undefined,
    replBridgeSessionId: undefined,
    // densable leftover hook Gi — void 0 / unset at boot.
    replBridgeSessionGroupingId: undefined,
    replBridgeSkipNextArchive: undefined,
    replBridgeError: undefined,
    replBridgeErrorKind: undefined,
    authChangeGeneration: 0,
    replBridgeInitialName: remoteControlName,
    showRemoteCallout: false,
    notifications: {
      current: null,
      queue: initialNotifications,
      pinned: [],
    },
    elicitation: {
      queue: [],
    },
    todos: {},
    remoteAgentTaskSuggestions: [],
    fileHistory: {
      snapshots: [],
      trackedFiles: new Set(),
      snapshotSequence: 0,
    },
    thinkingEnabled,
    promptSuggestionEnabled: shouldEnablePromptSuggestion(),
    awaySummaryEnabled: computeAwaySummaryEnabled(initialSettings),
    showMessageTimestamps: computeShowMessageTimestamps(initialSettings),
    sessionHooks: new Map(),
    inbox: {
      messages: [],
    },
    promptSuggestion: {
      text: null,
      promptId: null,
      shownAt: 0,
      acceptedAt: 0,
      generationRequestId: null,
    },
    speculation: IDLE_SPECULATION_STATE,
    speculationSessionTimeSavedMs: 0,
    skillImprovement: {
      suggestion: null,
    },
    workerSandboxPermissions: {
      queue: [],
      selectedIndex: 0,
    },
    pendingWorkerRequest: null,
    pendingSandboxRequest: null,
    authVersion: 0,
    // densable: Fr?{message}:a.replyOnResume?{replay:!0}:null
    initialMessage: inputPrompt
      ? {
          message: createUserMessage({
            content: String(inputPrompt),
          }),
        }
      : options.replyOnResume
        ? { replay: true as const }
        : null,
    // densable QBn/Qwi + sAi: cli effort / ultracode alias / settings.ultracode
    ...(() => {
      const sessionEffort = bootstrapSessionEffort(options.effort, resolvedInitialModel);
      const settingsEffortTable = teSettingsEffortTable();
      const bootstrapEffort = pdSessionEffort({ sessionEffort, settingsEffortTable }, resolvedInitialModel);
      emitOrgEffortExceedWarning(bootstrapEffort, resolvedInitialModel, {
        outputFormat: outputFormat ?? 'text',
      });
      // Official 2.1.347 (#521): Warn at startup in the last 7 days before an
      // Enterprise Admin Console sign-in expires.
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getEnterpriseAdminConsoleExpiryStartupWarning } =
          require('../../utils/auth.js') as typeof import('../../utils/auth.js');
        const adminExpiryWarning = getEnterpriseAdminConsoleExpiryStartupWarning();
        if (adminExpiryWarning) {
          process.stderr.write(chalk.yellow(`Warning: ${adminExpiryWarning}\n`));
        }
      } catch {
        // Optional startup warning
      }
      return {
        sessionEffort,
        settingsEffortTable,
        ultracode: resolveBootstrapUltracodeFlag({
          cliEffort: options.effort,
          settingsUltracode: getInitialSettings().ultracode,
          model: resolvedInitialModel,
        }),
      };
    })(),
    activeOverlays: new Set<string>(),
    // densable ultrareviewOverageConfirmed:!1 — reset on /clear
    ultrareviewOverageConfirmed: false,
    // densable 2.1.214 endedByModel — EndConversation session lock
    endedByModel: false,
    fastMode: getInitialFastModeSetting(resolvedInitialModel),
    liveReplicas: createEmptyLiveReplicas(),
    ...(isAdvisorEnabled() && advisorModel && { advisorModel }),
    // densable MQA: implicit session team when swarms are on.
    teamContext: (assistantTeamContext ?? sessionTeamContext ?? computeInitialTeamContext()) as AppState['teamContext'],
  };

  // Add CLI initial prompt to history (Official 2.1.327 #525)
  if (inputPrompt && !shouldOmitPromptFromHistory()) {
    addToHistory(String(inputPrompt));
  }

  const initialTools = mcpTools;

  // Increment numStartups synchronously — first-render readers like
  // shouldShowEffortCallout (via useState initializer) need the updated
  // value before setImmediate fires. Defer only telemetry.
  saveGlobalConfig(current => ({
    ...current,
    numStartups: (current.numStartups ?? 0) + 1,
  }));
  setImmediate(() => {
    void logStartupTelemetry();
    logSessionTelemetry();
  });

  // Set up per-turn session environment data uploader (ant-only build).
  let sessionDataUploadDisabled = isSessionDataUploadDisabled();
  const sessionUploaderPromise =
    process.env.USER_TYPE === 'ant' && !sessionDataUploadDisabled ? import('../../utils/sessionDataUploader.js') : null;

  const uploaderReady = sessionUploaderPromise
    ? sessionUploaderPromise.then(mod => mod.createSessionTurnUploader()).catch(() => null)
    : null;

  const sessionConfig: MainSessionConfig = {
    debug: debug || debugToStderr,
    commands: [...commands, ...mcpCommands],
    initialTools,
    mcpClients,
    autoConnectIdeFlag: ide,
    mainThreadAgentDefinition,
    disableSlashCommands,
    dynamicMcpConfig,
    strictMcpConfig,
    systemPrompt,
    appendSystemPrompt,
    appendSubagentSystemPrompt,
    taskListId,
    thinkingConfig,
    // densable 2.1.247 #7: the interactive host destructures fallbackModel
    // too, so AgentTool's firstFallbackModel() resolves in the REPL and not
    // just in the headless path.
    fallbackModel: userSpecifiedFallbackModel,
    ...(uploaderReady && {
      onTurnComplete: (messages: MessageType[]) => {
        void uploaderReady.then(uploader => (uploader as ((msgs: MessageType[]) => void) | null)?.(messages));
      },
    }),
  };

  return {
    initialState,
    initialNotifications,
    sessionConfig,
  };
}

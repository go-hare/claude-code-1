import { feature } from 'bun:bundle';
import { resolveWheelScrollAccelerationEnabled } from '@anthropic/ink';
import chalk from 'chalk';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import { isRunningOnHomespace } from 'src/utils/envUtils.js';
import { getUserMsgOptIn, setUserMsgOptIn } from '../../../bootstrap/state.js';
import type { useSetAppState } from '../../../state/AppState.js';
import type { AppState } from '../../../state/AppStateStore.js';
import { normalizeApiKeyForConfig } from '../../../utils/authPortable.js';
import type { GlobalConfig, OutputStyle } from '../../../utils/config.js';
import { teSettingsEffortTable } from '../../../utils/effort.js';
import { transitionPlanAutoMode } from '../../../utils/permissions/permissionSetup.js';
import { getSettingsForSource, updateSettingsForSource } from '../../../utils/settings/settings.js';
import type { SettingsJson } from '../../../utils/settings/types.js';
import type { ThemeSetting } from '../../../utils/theme.js';
import { buildConfigExitSummaryLines } from './formatters.js';
import type { Setting, TouchedConfigEntry } from './types.js';

export type ConfigInitialAppStateSnapshot = Pick<
  AppState,
  | 'mainLoopModel'
  | 'mainLoopModelForSession'
  | 'verbose'
  | 'thinkingEnabled'
  | 'fastMode'
  | 'promptSuggestionEnabled'
  | 'awaySummaryEnabled'
  | 'isBriefOnly'
  | 'replBridgeEnabled'
  | 'replBridgeOutboundOnly'
  | 'settings'
> &
  Partial<Pick<AppState, 'sessionEffort' | 'settingsEffortTable'>>;

function buildRevertedModelSettings(
  initialModelSettings: SettingsJson['modelSettings'],
): SettingsJson['modelSettings'] {
  if (initialModelSettings === undefined) {
    return undefined;
  }
  const currentModelSettings = getSettingsForSource('userSettings')?.modelSettings;
  const next: NonNullable<SettingsJson['modelSettings']> = {};
  if (currentModelSettings) {
    for (const modelKey of Object.keys(currentModelSettings)) {
      if (!(modelKey in initialModelSettings)) {
        next[modelKey] = undefined;
      }
    }
  }
  for (const [modelKey, entry] of Object.entries(initialModelSettings)) {
    next[modelKey] =
      entry === undefined
        ? undefined
        : {
            ...entry,
            effortLevel: entry.effortLevel,
            maxEffortLevel: entry.maxEffortLevel,
            autoCompactWindow: entry.autoCompactWindow,
          };
  }
  return next;
}

export function collectConfigExitSummaryLines(params: {
  changes: Record<string, unknown>;
  globalConfig: GlobalConfig;
  initialConfig: GlobalConfig;
  settingsData: SettingsJson;
  initialSettingsData: SettingsJson;
  themeSetting: ThemeSetting;
  initialThemeSetting: ThemeSetting;
  currentOutputStyle: OutputStyle;
  initialOutputStyle: OutputStyle;
  currentLanguage: string | undefined;
  initialLanguage: string | undefined;
  touchedSettings: Iterable<TouchedConfigEntry>;
  settingsItems: readonly Setting[];
  mapleSundial: boolean;
  /** Official 2.1.348 (#475): settings whose disk write failed; never claim them as saved. */
  failedSettingIds?: ReadonlySet<string>;
  /** Official 2.1.348 (#475): surface write failure in exit summary instead of claiming success. */
  saveFailedError?: string | null;
}): string[] {
  const {
    changes,
    globalConfig,
    initialConfig,
    settingsData,
    initialSettingsData,
    themeSetting,
    initialThemeSetting,
    currentOutputStyle,
    initialOutputStyle,
    currentLanguage,
    initialLanguage,
    touchedSettings,
    settingsItems,
    mapleSundial,
    failedSettingIds,
    saveFailedError,
  } = params;

  const isFailed = (id: string): boolean => failedSettingIds?.has(id) === true;

  // Log any changes that were made
  const coveredIds = new Set<string>(['apiKey']);
  const formattedChanges: string[] = [];
  for (const [key, value] of Object.entries(changes)) {
    if (isFailed(key)) continue;
    coveredIds.add(key);
    if (key === 'Fast mode') coveredIds.add('fast');
    if (key === 'ultracodeKeywordTrigger') coveredIds.add('workflowKeywordTriggerEnabled');
    logEvent('tengu_config_changed', {
      key: key as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      value: value as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    });
    formattedChanges.push(`Set ${key} to ${chalk.bold(value)}`);
  }
  // Check for API key changes
  // On homespace, ANTHROPIC_API_KEY is preserved in process.env for child
  // processes but ignored by Claude Code itself (see auth.ts).
  const effectiveApiKey = isRunningOnHomespace() ? undefined : process.env.ANTHROPIC_API_KEY;
  const initialUsingCustomKey = Boolean(
    effectiveApiKey &&
      initialConfig.customApiKeyResponses?.approved?.includes(normalizeApiKeyForConfig(effectiveApiKey)),
  );
  const currentUsingCustomKey = Boolean(
    effectiveApiKey &&
      globalConfig.customApiKeyResponses?.approved?.includes(normalizeApiKeyForConfig(effectiveApiKey)),
  );
  if (initialUsingCustomKey !== currentUsingCustomKey) {
    formattedChanges.push(`${currentUsingCustomKey ? 'Enabled' : 'Disabled'} custom API key`);
    logEvent('tengu_config_changed', {
      key: 'env.ANTHROPIC_API_KEY' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      value: currentUsingCustomKey as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    });
  }
  if (themeSetting !== initialThemeSetting) {
    coveredIds.add('theme');
    formattedChanges.push(`Set theme to ${chalk.bold(themeSetting)}`);
  }
  if (globalConfig.preferredNotifChannel !== initialConfig.preferredNotifChannel) {
    coveredIds.add('notifChannel');
    formattedChanges.push(`Set notifications to ${chalk.bold(globalConfig.preferredNotifChannel)}`);
  }
  if ((globalConfig.showNotificationPreviews ?? true) !== (initialConfig.showNotificationPreviews ?? true)) {
    coveredIds.add('showNotificationPreviews');
    formattedChanges.push(
      `${(globalConfig.showNotificationPreviews ?? true) ? 'Enabled' : 'Disabled'} previews in local notifications`,
    );
  }
  if (currentOutputStyle !== initialOutputStyle) {
    coveredIds.add('outputStyle');
    formattedChanges.push(`Set output style to ${chalk.bold(currentOutputStyle)}`);
  }
  if (currentLanguage !== initialLanguage) {
    coveredIds.add('language');
    formattedChanges.push(`Set response language to ${chalk.bold(currentLanguage ?? 'Default (English)')}`);
  }
  if (globalConfig.editorMode !== initialConfig.editorMode) {
    coveredIds.add('editor');
    formattedChanges.push(`Set editor mode to ${chalk.bold(globalConfig.editorMode || 'emacs')}`);
  }
  if (globalConfig.diffTool !== initialConfig.diffTool) {
    coveredIds.add('diffTool');
    formattedChanges.push(`Set diff tool to ${chalk.bold(globalConfig.diffTool)}`);
  }
  if (globalConfig.autoConnectIde !== initialConfig.autoConnectIde) {
    coveredIds.add('autoConnectIde');
    formattedChanges.push(`${globalConfig.autoConnectIde ? 'Enabled' : 'Disabled'} auto-connect to IDE`);
  }
  if (globalConfig.autoInstallIdeExtension !== initialConfig.autoInstallIdeExtension) {
    coveredIds.add('autoInstallIdeExtension');
    formattedChanges.push(
      `${globalConfig.autoInstallIdeExtension ? 'Enabled' : 'Disabled'} auto-install IDE extension`,
    );
  }
  if (globalConfig.autoCompactEnabled !== initialConfig.autoCompactEnabled) {
    coveredIds.add('autoCompact');
    formattedChanges.push(`${globalConfig.autoCompactEnabled ? 'Enabled' : 'Disabled'} auto-compact`);
  }
  if (globalConfig.remoteHomeSettingsMode !== initialConfig.remoteHomeSettingsMode) {
    coveredIds.add('remoteHomeSettings');
    formattedChanges.push(
      `${globalConfig.remoteHomeSettingsMode === 'forward' ? 'Enabled' : 'Disabled'} using this machine's settings in cloud sessions`,
    );
  }
  if (globalConfig.autoScrollEnabled !== initialConfig.autoScrollEnabled) {
    coveredIds.add('autoScroll');
    formattedChanges.push(`${globalConfig.autoScrollEnabled ? 'Enabled' : 'Disabled'} auto-scroll`);
  }
  if ((settingsData?.idleCompaction ?? true) !== (initialSettingsData?.idleCompaction ?? true)) {
    coveredIds.add('idleCompaction');
    formattedChanges.push(`${(settingsData?.idleCompaction ?? true) ? 'Enabled' : 'Disabled'} idle compaction`);
  }
  if ((settingsData?.autoContinueAtUsageLimit ?? true) !== (initialSettingsData?.autoContinueAtUsageLimit ?? true)) {
    coveredIds.add('autoContinueAtUsageLimit');
    formattedChanges.push(
      `${(settingsData?.autoContinueAtUsageLimit ?? true) ? 'Enabled' : 'Disabled'} continue automatically at usage limit`,
    );
  }
  if (globalConfig.respectGitignore !== initialConfig.respectGitignore) {
    coveredIds.add('gitignore');
    formattedChanges.push(
      `${globalConfig.respectGitignore ? 'Enabled' : 'Disabled'} respect .gitignore in file picker`,
    );
  }
  if (globalConfig.copyFullResponse !== initialConfig.copyFullResponse) {
    coveredIds.add('copyFullResponse');
    formattedChanges.push(`${globalConfig.copyFullResponse ? 'Enabled' : 'Disabled'} always copy full response`);
  }
  if (globalConfig.copyOnSelect !== initialConfig.copyOnSelect) {
    coveredIds.add('copyOnSelect');
    formattedChanges.push(`${globalConfig.copyOnSelect ? 'Enabled' : 'Disabled'} copy on select`);
  }
  if (globalConfig.leftArrowOpensAgents !== initialConfig.leftArrowOpensAgents) {
    coveredIds.add('leftArrowOpensAgents');
    formattedChanges.push(`${(globalConfig.leftArrowOpensAgents ?? true) ? 'Enabled' : 'Disabled'} ← opens agents`);
  }
  if (globalConfig.defaultToAgentsView !== initialConfig.defaultToAgentsView) {
    coveredIds.add('defaultToAgentsView');
    formattedChanges.push(`${globalConfig.defaultToAgentsView ? 'Enabled' : 'Disabled'} open agents view by default`);
  }
  const nextWheelAccel = resolveWheelScrollAccelerationEnabled(settingsData?.wheelScrollAccelerationEnabled);
  const initialWheelAccel = resolveWheelScrollAccelerationEnabled(initialSettingsData?.wheelScrollAccelerationEnabled);
  if (nextWheelAccel !== initialWheelAccel) {
    coveredIds.add('wheelScrollAcceleration');
    formattedChanges.push(`${nextWheelAccel ? 'Enabled' : 'Disabled'} wheel scroll acceleration`);
  }
  if (globalConfig.terminalProgressBarEnabled !== initialConfig.terminalProgressBarEnabled) {
    coveredIds.add('progressBar');
    formattedChanges.push(`${globalConfig.terminalProgressBarEnabled ? 'Enabled' : 'Disabled'} terminal progress bar`);
  }
  if (globalConfig.showStatusInTerminalTab !== initialConfig.showStatusInTerminalTab) {
    coveredIds.add('showStatusInTerminalTab');
    formattedChanges.push(`${globalConfig.showStatusInTerminalTab ? 'Enabled' : 'Disabled'} terminal tab status`);
  }
  if (globalConfig.showTurnDuration !== initialConfig.showTurnDuration) {
    coveredIds.add('turnDuration');
    formattedChanges.push(`${globalConfig.showTurnDuration ? 'Enabled' : 'Disabled'} turn duration`);
  }
  const nextShowTimestamps = settingsData?.showMessageTimestamps ?? globalConfig.showMessageTimestamps;
  const initialShowTimestamps = initialSettingsData?.showMessageTimestamps ?? initialConfig.showMessageTimestamps;
  if (nextShowTimestamps !== initialShowTimestamps) {
    coveredIds.add('timestamps');
    formattedChanges.push(`${nextShowTimestamps ? 'Enabled' : 'Disabled'} message timestamps`);
  }
  if (
    (settingsData?.precomputeCompactionEnabled ?? true) !== (initialSettingsData?.precomputeCompactionEnabled ?? true)
  ) {
    coveredIds.add('precomputeCompactionEnabled');
    formattedChanges.push(
      `${(settingsData?.precomputeCompactionEnabled ?? true) ? 'Enabled' : 'Disabled'} precompute compaction`,
    );
  }
  if (globalConfig.remoteControlAtStartup !== initialConfig.remoteControlAtStartup) {
    coveredIds.add('remoteControl');
    const remoteLabel =
      globalConfig.remoteControlAtStartup === undefined
        ? 'Reset Remote Control to default'
        : `${globalConfig.remoteControlAtStartup ? 'Enabled' : 'Disabled'} Remote Control for all sessions`;
    formattedChanges.push(remoteLabel);
  }
  if (!isFailed('autoUpdatesChannel') && settingsData?.autoUpdatesChannel !== initialSettingsData?.autoUpdatesChannel) {
    coveredIds.add('autoUpdatesChannel');
    formattedChanges.push(
      `Set auto-update channel to ${chalk.bold(
        (settingsData?.autoUpdatesChannel as string | undefined) === 'rc'
          ? 'slow'
          : (settingsData?.autoUpdatesChannel ?? 'latest'),
      )}`,
    );
  }
  const filteredTouched = failedSettingIds?.size
    ? Array.from(touchedSettings).filter(entry => !failedSettingIds.has(entry.id))
    : touchedSettings;
  const lines = buildConfigExitSummaryLines(filteredTouched, settingsItems, formattedChanges, coveredIds, mapleSundial);
  if (saveFailedError) {
    // Official 2.1.348 (#475): if every attempted save failed (or write failed
    // with no confirmed writes), surface the error instead of claiming changes
    // were made.
    const errorLine = `Couldn't save settings: ${saveFailedError}`;
    if (failedSettingIds && failedSettingIds.size > 0 && Array.from(filteredTouched).length === 0) {
      return [errorLine];
    }
    return [...lines, errorLine];
  }
  return lines;
}

export function revertConfigChangesToSnapshot(params: {
  themeSetting: ThemeSetting;
  initialThemeSetting: ThemeSetting;
  setTheme: (setting: ThemeSetting) => void;
  W: (updater: (current: GlobalConfig) => GlobalConfig) => void;
  F: (patch: SettingsJson) => { error: Error | null };
  initialConfig: GlobalConfig;
  initialLocalSettings: SettingsJson | null;
  initialUserSettings: SettingsJson | null;
  initialAppState: ConfigInitialAppStateSnapshot;
  initialUserMsgOptIn: boolean;
  setAppState: ReturnType<typeof useSetAppState>;
}): void {
  const {
    themeSetting,
    initialThemeSetting,
    setTheme,
    W,
    F,
    initialConfig,
    initialLocalSettings,
    initialUserSettings,
    initialAppState,
    initialUserMsgOptIn,
    setAppState,
  } = params;

  // Theme: restores ThemeProvider React state. Must run before the global
  // config overwrite since setTheme internally calls saveGlobalConfig with
  // a partial update — we want the full snapshot to be the last write.
  if (themeSetting !== initialThemeSetting) {
    setTheme(initialThemeSetting);
  }
  // Global config: full overwrite from snapshot. saveGlobalConfig skips if
  // the returned ref equals current (test mode checks ref; prod writes to
  // disk but content is identical).
  W(() => initialConfig);
  // Settings files: restore each key Config may have touched. undefined
  // deletes the key (updateSettingsForSource customizer at settings.ts:368).
  const il = initialLocalSettings;
  updateSettingsForSource('localSettings', {
    defaultView: il?.defaultView,
    outputStyle: il?.outputStyle,
  });
  const iu = initialUserSettings;
  F({
    spinnerTipsEnabled: iu?.spinnerTipsEnabled,
    prefersReducedMotion: iu?.prefersReducedMotion,
    alwaysThinkingEnabled: iu?.alwaysThinkingEnabled,
    autoCompactEnabled: iu?.autoCompactEnabled,
    idleCompaction: iu?.idleCompaction,
    effortLevel: iu?.effortLevel,
    modelSettings: buildRevertedModelSettings(iu?.modelSettings),
    fastMode: iu?.fastMode,
    promptSuggestionEnabled: iu?.promptSuggestionEnabled,
    autoUpdatesChannel: iu?.autoUpdatesChannel,
    minimumVersion: iu?.minimumVersion,
    language: iu?.language,
    worktree: iu?.worktree,
    workflowKeywordTriggerEnabled: iu?.workflowKeywordTriggerEnabled,
    awaySummaryEnabled: iu?.awaySummaryEnabled,
    enableWorkflows: iu?.enableWorkflows,
    disableWorkflows: iu?.disableWorkflows,
    enableArtifact: iu?.enableArtifact,
    disableArtifact: iu?.disableArtifact,
    modelProposedGoals: iu?.modelProposedGoals,
    askUserQuestionTimeout: iu?.askUserQuestionTimeout,
    dialogExpiry: iu?.dialogExpiry,
    crossSessionInbound: iu?.crossSessionInbound,
    ...(feature('TRANSCRIPT_CLASSIFIER')
      ? {
          useAutoModeDuringPlan: (iu as { useAutoModeDuringPlan?: boolean } | undefined)?.useAutoModeDuringPlan,
        }
      : {}),
    // ThemePicker's Ctrl+T writes this key directly — include it so the
    // disk state reverts along with the in-memory AppState.settings restore.
    syntaxHighlightingDisabled: iu?.syntaxHighlightingDisabled,
    // permissions: the defaultMode onChange (above) spreads the MERGED
    // settingsData.permissions into userSettings — project/policy allow/deny
    // arrays can leak to disk. Spread the full initial snapshot so the
    // mergeWith array-customizer (settings.ts:375) replaces leaked arrays.
    // Explicitly include defaultMode so undefined triggers the customizer's
    // delete path even when iu.permissions lacks that key.
    permissions:
      iu?.permissions === undefined ? undefined : { ...iu.permissions, defaultMode: iu.permissions.defaultMode },
  });
  // AppState: batch-restore all possibly-touched fields.
  const ia = initialAppState;
  const revertedSettingsEffortTable = ia.settingsEffortTable ?? teSettingsEffortTable();
  setAppState(prev => ({
    ...prev,
    mainLoopModel: ia.mainLoopModel,
    mainLoopModelForSession: ia.mainLoopModelForSession,
    sessionEffort: ia.sessionEffort ?? { kind: 'inherit' },
    settingsEffortTable: revertedSettingsEffortTable,
    verbose: ia.verbose,
    thinkingEnabled: ia.thinkingEnabled,
    fastMode: ia.fastMode,
    promptSuggestionEnabled: ia.promptSuggestionEnabled,
    awaySummaryEnabled: ia.awaySummaryEnabled,
    isBriefOnly: ia.isBriefOnly,
    replBridgeEnabled: ia.replBridgeEnabled,
    replBridgeOutboundOnly: ia.replBridgeOutboundOnly,
    settings: ia.settings,
    // Reconcile auto-mode state after useAutoModeDuringPlan revert above —
    // the onChange handler may have activated/deactivated auto mid-plan.
    toolPermissionContext: transitionPlanAutoMode(prev.toolPermissionContext),
  }));
  // Bootstrap state: restore userMsgOptIn when KAIROS/KAIROS_BRIEF is enabled.
  if ((feature('KAIROS') || feature('KAIROS_BRIEF')) && getUserMsgOptIn() !== initialUserMsgOptIn) {
    setUserMsgOptIn(initialUserMsgOptIn);
  }
}

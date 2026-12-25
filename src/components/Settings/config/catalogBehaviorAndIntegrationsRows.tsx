import { feature } from 'bun:bundle';
import { resolveWheelScrollAccelerationEnabled, Text } from '@anthropic/ink';
import { OUTPUT_STYLE_CONFIG } from 'src/constants/outputStyles.js';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import {
  getModelProposedGoalsSetting,
  isProposeGoalGrowthBookEnabled,
  type ModelProposedGoalsSetting,
} from 'src/tools/ProposeGoalTool/proposeGoalGate.js';
import { isRunningOnHomespace } from 'src/utils/envUtils.js';
import { getIsRemoteMode, setUserMsgOptIn } from '../../../bootstrap/state.js';
import { isBridgeEnabled } from '../../../bridge/bridgeEnabled.js';
import { ConfigSettingRefusalError } from '../../../commands/config/configShorthand.js';
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../../services/analytics/growthbook.js';
import { refreshPolicyLimits } from '../../../services/policyLimits/index.js';
import { isAgentSwarmsEnabled } from '../../../utils/agentSwarmsEnabled.js';
import { normalizeApiKeyForConfig } from '../../../utils/authPortable.js';
import { formatAutoUpdatesChannelDisplay } from '../../../utils/autoUpdater.js';
import {
  type ComputerUseAppMode,
  getDefaultComputerUseAppMode,
  isMacOs15OrLater,
} from '../../../utils/computerUse/gates.js';
import {
  getCurrentProjectConfig,
  getEffectiveGlobalConfig,
  getGlobalConfig,
  getRemoteControlAtStartup,
  getRemoteHomeSettingsMode,
  type GlobalConfig,
  isRemoteHomeSettingsCapabilityOpen,
  persistRemoteHomeSettingsMode,
  probeRemoteHomeSettingsCapability,
  remoteHomeSettingsNotStoredMessage,
} from '../../../utils/config.js';
import { parseCustomThemeRef } from '../../../utils/customThemes.js';
import { isFullscreenEnvEnabled } from '../../../utils/fullscreen.js';
import { isSupportedTerminal } from '../../../utils/ide.js';
import { isLeftArrowFleetEnabled } from '../../../utils/leftArrowVia.js';
import { logError } from '../../../utils/log.js';
import { modelDisplayString } from '../../../utils/model/model.js';
import {
  isExternalPermissionMode,
  PERMISSION_MODES,
  type PermissionMode,
  permissionModeFromString,
  toExternalPermissionMode,
} from '../../../utils/permissions/PermissionMode.js';
import { transitionPlanAutoMode } from '../../../utils/permissions/permissionSetup.js';
import { getPlatform } from '../../../utils/platform.js';
import { isSafeModeEnabled } from '../../../utils/safeMode.js';
import { isSettingSourceEnabled } from '../../../utils/settings/constants.js';
import {
  type CrossSessionInbound,
  type DialogExpiry,
  getInitialSettings,
  getSettingsForSource,
  persistSettingsForSource,
  updateSettingsForSource,
} from '../../../utils/settings/settings.js';
import {
  clearCliTeammateModeOverride,
  getCliTeammateModeOverride,
} from '../../../utils/swarm/backends/teammateModeSnapshot.js';
import { THEME_SETTINGS, type ThemeSetting } from '../../../utils/theme.js';
import { coerceLanguageConfigInput, formatShortNotifChannel, getConfigModelOptions } from './formatters.js';
import { syncPushNotificationPreferences } from './hooksAndSync.js';
import {
  getConfigOverrideNotice,
  getRemoteControlLockInfo,
  isConfigSettingManagedOutsideUser,
  isCrossSessionInboxConfigRowVisible,
} from './overrideNotices.js';
import { getRemoteMessageReceiptsWithSource } from './sessionAndConsent.js';
import {
  ALWAYS_DELIVER_LABELS,
  type ConfigHkeBag,
  type ConfigSettingChange,
  NOTIF_CHANNEL_OPTIONS,
  type Setting,
} from './types.js';

/**
 * Official 2.1.331 `vo()` (@335502980) — construct the `remoteControl` `/config`
 * row (locked `managedEnum` when org policy / managed settings forbid it,
 * otherwise `enum` backed by `userSettings.remoteControlAtStartup`).
 */
export { type ComputerUseAppMode, getDefaultComputerUseAppMode, isMacOs15OrLater };

export function buildRemoteControlSettingRow(
  currentValue: boolean | undefined,
  lockInfo: { reason: string; source: 'managed' | 'policy' } | null,
  onChange: (selected: string) => ConfigSettingChange | undefined,
): Setting {
  if (lockInfo !== null) {
    return {
      id: 'remoteControl',
      label: 'Enable Remote Control for all sessions',
      value: 'disabled',
      lock: {
        reason: lockInfo.reason,
        source: lockInfo.source,
        writableWhileLocked: ['false'],
      },
      options: ['true', 'false', 'default'],
      type: 'managedEnum' as const,
      onChange,
    };
  }
  return {
    id: 'remoteControl',
    label: 'Enable Remote Control for all sessions',
    value: currentValue === undefined ? 'default' : String(currentValue),
    options: ['true', 'false', 'default'],
    type: 'enum' as const,
    onChange,
  };
}

type AgentsFieldRowsState = {
  agentsFieldRows: Setting[];
  fleetEnabled: boolean;
  leftArrowEnabled: boolean;
};

export function buildAgentsFieldRows(n: ConfigHkeBag): AgentsFieldRowsState {
  const { globalConfig, setGlobalConfig, W } = n;
  // Official 2.1.331 `Me` (@335530540): dialogFieldRows keeps defaultToAgentsView
  // settable via `/config defaultToAgentsView=false` even when mapleSundial groups it.
  const fleetEnabled = isLeftArrowFleetEnabled();
  const leftArrowEnabled = fleetEnabled && !getIsRemoteMode();
  const agentsFieldRows: Setting[] = [
    ...(fleetEnabled
      ? [
          {
            id: 'defaultToAgentsView',
            // Official 2.1.328 label (`chunk@312293526.js:12914`)
            label: 'Open agents view by default',
            value: globalConfig.defaultToAgentsView ?? false,
            type: 'boolean' as const,
            onChange(defaultToAgentsView: boolean) {
              W(current => ({ ...current, defaultToAgentsView }));
              setGlobalConfig({
                ...getEffectiveGlobalConfig(),
                defaultToAgentsView,
              });
            },
          } satisfies Setting,
        ]
      : []),
    ...(leftArrowEnabled
      ? [
          {
            id: 'leftArrowOpensAgents',
            label: '← opens agents',
            value: globalConfig.leftArrowOpensAgents ?? true,
            type: 'boolean' as const,
            onChange(leftArrowOpensAgents: boolean) {
              W(current => ({ ...current, leftArrowOpensAgents }));
              setGlobalConfig({
                ...getEffectiveGlobalConfig(),
                leftArrowOpensAgents,
              });
            },
          } satisfies Setting,
        ]
      : []),
  ];
  return { agentsFieldRows, fleetEnabled, leftArrowEnabled };
}

export function buildBehaviorAndIntegrationsRows(n: ConfigHkeBag, agentsState: AgentsFieldRowsState): Setting[] {
  const {
    globalConfig,
    setGlobalConfig,
    settingsData,
    setSettingsData,
    mainLoopModel,
    currentOutputStyle,
    setCurrentOutputStyle,
    currentLanguage,
    setCurrentLanguage,
    themeSetting,
    storageV5,
    isConnectedToIde,
    shouldShowExternalIncludesToggle,
    autoUpdaterDisabledReason,
    showDefaultViewPicker,
    showAutoInDefaultModePicker,
    currentDefaultPermissionMode,
    mapleSundial,
    alwaysDeliver,
    setTheme,
    F,
    B,
    W,
    setAppState,
    setChanges,
    onChangeMainModelConfig,
    reportSaveResult,
  } = n;
  const { agentsFieldRows, fleetEnabled, leftArrowEnabled } = agentsState;

  // Official 2.1.331 `We` / `vo` (@335502980): Remote Control org-policy lock & save.
  const remoteControlLock = getRemoteControlLockInfo();
  function applyRemoteControlChange(selected: string): ConfigSettingChange | undefined {
    if (selected !== 'false' && remoteControlLock !== null) {
      return { error: new ConfigSettingRefusalError(remoteControlLock.reason) };
    }
    if (selected === 'default') {
      const res = B('remoteControlAtStartup', undefined);
      if (res.error) return { error: res.error };
      W(current => {
        if (current.remoteControlAtStartup === undefined) return current;
        const next = { ...current };
        delete next.remoteControlAtStartup;
        return next;
      });
      setSettingsData(prev => ({ ...prev, remoteControlAtStartup: undefined }));
      setGlobalConfig({ ...globalConfig, remoteControlAtStartup: undefined });
    } else {
      const enabled = selected === 'true';
      const res = B('remoteControlAtStartup', enabled);
      if (res.error) return { error: res.error };
      setSettingsData(prev => ({ ...prev, remoteControlAtStartup: enabled }));
      setGlobalConfig({ ...globalConfig, remoteControlAtStartup: enabled });
    }
    const resolved = getRemoteControlAtStartup();
    const { applyRemoteControlAppStateToggle } =
      require('../../../hooks/useReplBridge.js') as typeof import('../../../hooks/useReplBridge.js');
    setAppState(prev => applyRemoteControlAppStateToggle(prev, resolved));
    return undefined;
  }

  const remoteReceiptsInfo = getRemoteMessageReceiptsWithSource();
  const showRemoteMessageReceipts =
    isCrossSessionInboxConfigRowVisible() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_toasty_phoenix', false) &&
    (remoteReceiptsInfo?.source ?? 'userSettings') === 'userSettings';

  return [
    {
      id: 'permissionMode',
      label: 'Default permission mode',
      value: currentDefaultPermissionMode,
      isDefaultValue: !settingsData?.permissions?.defaultMode,
      options: (() => {
        // Official 2.1.331 (@335518060): exclude bypassPermissions so neither panel
        // cycling nor `/config permissionMode=bypassPermissions` can enter bypass mode.
        const priorityOrder: PermissionMode[] = ['default', 'plan'];
        const excluded: PermissionMode[] = ['bypassPermissions'];
        return [...priorityOrder, ...PERMISSION_MODES.filter(m => !priorityOrder.includes(m) && !excluded.includes(m))];
      })(),
      type: 'enum' as const,
      onChange(mode: string) {
        // Official 2.1.207: auto is a first-class external mode — no special-case mapping.
        const parsedMode = permissionModeFromString(mode);
        const validatedMode = isExternalPermissionMode(parsedMode) ? toExternalPermissionMode(parsedMode) : parsedMode;
        const userPerms = getSettingsForSource('userSettings')?.permissions;
        const result = F({
          permissions: {
            ...userPerms,
            defaultMode: validatedMode as (typeof PERMISSION_MODES)[number],
          },
        });

        if (result.error) {
          logError(result.error);
          return { error: result.error };
        }

        // Update local state to reflect the change immediately.
        // validatedMode is typed as the wide PermissionMode union but at
        // runtime is always a PERMISSION_MODES member (the options dropdown
        // is built from that array above), so this narrowing is sound.
        setSettingsData(prev => ({
          ...prev,
          permissions: {
            ...prev?.permissions,
            defaultMode: validatedMode as (typeof PERMISSION_MODES)[number],
          },
        }));
        // Track changes
        setChanges(prev => ({ ...prev, defaultPermissionMode: mode }));
        logEvent('tengu_config_changed', {
          setting: 'defaultPermissionMode' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          value: mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        });
      },
    },
    ...(feature('TRANSCRIPT_CLASSIFIER') && showAutoInDefaultModePicker
      ? [
          {
            id: 'useAutoModeDuringPlan',
            label: 'Use auto mode during plan',
            value: (settingsData as { useAutoModeDuringPlan?: boolean } | undefined)?.useAutoModeDuringPlan ?? true,
            type: 'boolean' as const,
            onChange(useAutoModeDuringPlan: boolean) {
              const res = F({
                useAutoModeDuringPlan,
              });
              if (res.error) return { error: res.error };
              setSettingsData(prev => ({
                ...prev,
                useAutoModeDuringPlan,
              }));
              // Internal writes suppress the file watcher, so
              // applySettingsChange won't fire. Reconcile directly so
              // mid-plan toggles take effect immediately.
              setAppState(prev => {
                const next = transitionPlanAutoMode(prev.toolPermissionContext);
                if (next === prev.toolPermissionContext) return prev;
                return { ...prev, toolPermissionContext: next };
              });
              setChanges(prev => ({
                ...prev,
                'Use auto mode during plan': useAutoModeDuringPlan,
              }));
            },
          } satisfies Setting,
        ]
      : []),
    {
      id: 'worktreeBaseRef',
      label: 'Worktree base ref',
      value: settingsData?.worktree?.baseRef ?? 'fresh',
      options: ['fresh', 'head'],
      type: 'enum' as const,
      onChange(value: string) {
        const next = value === 'head' ? 'head' : 'fresh';
        const previous = settingsData?.worktree?.baseRef;
        setSettingsData(prev => ({
          ...prev,
          worktree: { ...prev?.worktree, baseRef: next },
        }));
        setChanges(prev => ({ ...prev, worktreeBaseRef: next }));
        const result = F({ worktree: { baseRef: next } });
        if (result.error) {
          setSettingsData(prev => ({
            ...prev,
            worktree: { ...prev?.worktree, baseRef: previous },
          }));
          setChanges(prev => {
            const { worktreeBaseRef: _dropped, ...rest } = prev;
            return rest;
          });
          logError(result.error);
          return { error: result.error };
        }
      },
    },
    {
      id: 'gitignore',
      label: 'Respect .gitignore in file picker',
      value: globalConfig.respectGitignore,
      type: 'boolean' as const,
      onChange(respectGitignore: boolean) {
        W(current => ({ ...current, respectGitignore }));
        setGlobalConfig({ ...getGlobalConfig(), respectGitignore });
        logEvent('tengu_respect_gitignore_setting_changed', {
          enabled: respectGitignore,
        });
      },
    },
    {
      id: 'copyFullResponse',
      label: 'Skip the /copy picker',
      value: globalConfig.copyFullResponse,
      type: 'boolean' as const,
      onChange(copyFullResponse: boolean) {
        W(current => ({ ...current, copyFullResponse }));
        setGlobalConfig({ ...getGlobalConfig(), copyFullResponse });
        logEvent('tengu_config_changed', {
          setting: 'copyFullResponse' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          value: String(copyFullResponse) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        });
      },
    },
    // Copy-on-select is only meaningful with in-app selection (fullscreen
    // alt-screen mode). In inline mode the terminal emulator owns selection.
    ...(isFullscreenEnvEnabled()
      ? [
          {
            id: 'copyOnSelect',
            label: 'Copy on select',
            value: globalConfig.copyOnSelect ?? true,
            type: 'boolean' as const,
            onChange(copyOnSelect: boolean) {
              W(current => ({ ...current, copyOnSelect }));
              setGlobalConfig({ ...getGlobalConfig(), copyOnSelect });
              logEvent('tengu_config_changed', {
                setting: 'copyOnSelect' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                value: String(copyOnSelect) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
          // densable autoScroll (fullscreen only). Write userSettings via B.
          {
            id: 'autoScroll',
            label: 'Auto-scroll',
            value: settingsData?.autoScrollEnabled ?? globalConfig.autoScrollEnabled ?? true,
            type: 'boolean' as const,
            onChange(autoScrollEnabled: boolean) {
              const result = B('autoScrollEnabled', autoScrollEnabled);
              if (result.error) return { error: result.error };
              setGlobalConfig({ ...globalConfig, autoScrollEnabled });
              setSettingsData(prev => ({ ...prev, autoScrollEnabled }));
              logEvent('tengu_config_changed', {
                setting: 'autoScrollEnabled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                value: String(autoScrollEnabled) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
          // Official wheelScrollAccelerationEnabled (2.1.210 settings densable).
          // Only meaningful in fullscreen where app-side wheel accel runs.
          {
            id: 'wheelScrollAccelerationEnabled',
            label: 'Wheel scroll acceleration',
            value: resolveWheelScrollAccelerationEnabled(settingsData?.wheelScrollAccelerationEnabled),
            type: 'boolean' as const,
            onChange(wheelScrollAccelerationEnabled: boolean) {
              const result = F({
                wheelScrollAccelerationEnabled,
              });
              if (result.error) return { error: result.error };
              setSettingsData(getInitialSettings());
              logEvent('tengu_config_changed', {
                setting: 'wheelScrollAccelerationEnabled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                value: String(
                  wheelScrollAccelerationEnabled,
                ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    // densable w0t/z4/JEt agents rows. z4=isLeftArrowFleetEnabled; JEt=z4&&!Jl.
    ...(() => {
      if (mapleSundial) {
        if (!(fleetEnabled || leftArrowEnabled)) return [];
        return [
          {
            id: 'agentsView',
            label: 'Agents view',
            value:
              (leftArrowEnabled && (globalConfig.leftArrowOpensAgents ?? true)) ||
              (fleetEnabled && (globalConfig.defaultToAgentsView ?? false))
                ? 'on'
                : 'off',
            type: 'managedEnum' as const,
            onChange() {},
          } satisfies Setting,
        ];
      }
      return agentsFieldRows;
    })(),
    // autoUpdates setting is hidden - use DISABLE_AUTOUPDATER env var to control
    autoUpdaterDisabledReason
      ? {
          id: 'autoUpdatesChannel',
          label: 'Auto-update channel',
          value: 'disabled',
          type: 'managedEnum' as const,
          onChange() {},
        }
      : {
          id: 'autoUpdatesChannel',
          label: 'Auto-update channel',
          value: formatAutoUpdatesChannelDisplay(settingsData?.autoUpdatesChannel),
          type: 'managedEnum' as const,
          onChange() {
            // Handled via toggleSetting -> 'ChannelDowngrade'
          },
        },
    {
      id: 'theme',
      label: 'Theme',
      searchText: 'dark light',
      value:
        isSafeModeEnabled() && Boolean(parseCustomThemeRef(themeSetting))
          ? `${themeSetting} (disabled in safe mode)`
          : themeSetting,
      type: 'managedEnum' as const,
      options: [...THEME_SETTINGS],
      optionsHint: 'For custom themes, use /theme.',
      onChange(value: string) {
        return setTheme(value as ThemeSetting);
      },
    },
    ...(mapleSundial
      ? [
          {
            id: 'notifChannel',
            label: 'Notifications',
            value: formatShortNotifChannel(globalConfig.preferredNotifChannel),
            options: [...NOTIF_CHANNEL_OPTIONS],
            type: 'managedEnum' as const,
            onChange(notifChannel: string) {
              const nextChannel = NOTIF_CHANNEL_OPTIONS.find(opt => opt === notifChannel);
              if (!nextChannel) return;
              const res = B('preferredNotifChannel', nextChannel);
              if (res.error) return { error: res.error };
              setSettingsData(prev => ({ ...prev, preferredNotifChannel: nextChannel }));
              setGlobalConfig({
                ...globalConfig,
                preferredNotifChannel: nextChannel,
              });
            },
          } satisfies Setting,
        ]
      : [
          {
            id: 'notifChannel',
            label: feature('KAIROS') || feature('KAIROS_PUSH_NOTIFICATION') ? 'Local notifications' : 'Notifications',
            value: globalConfig.preferredNotifChannel,
            options: [...NOTIF_CHANNEL_OPTIONS],
            type: 'enum' as const,
            onChange(notifChannel: GlobalConfig['preferredNotifChannel']) {
              const res = B('preferredNotifChannel', notifChannel);
              if (res.error) return { error: res.error };
              setSettingsData(prev => ({ ...prev, preferredNotifChannel: notifChannel }));
              setGlobalConfig({
                ...globalConfig,
                preferredNotifChannel: notifChannel,
              });
            },
          } satisfies Setting,
          {
            id: 'showNotificationPreviews',
            label: 'Show previews in local notifications',
            value: globalConfig.showNotificationPreviews ?? true,
            type: 'boolean' as const,
            onChange(showNotificationPreviews: boolean) {
              const res = B('showNotificationPreviews', showNotificationPreviews);
              if (res.error) return { error: res.error };
              setSettingsData(prev => ({ ...prev, showNotificationPreviews }));
              setGlobalConfig({
                ...globalConfig,
                showNotificationPreviews,
              });
            },
          } satisfies Setting,
          ...(feature('KAIROS') || feature('KAIROS_PUSH_NOTIFICATION')
            ? [
                {
                  id: 'taskCompleteNotifEnabled',
                  label: 'Push when idle',
                  value: globalConfig.taskCompleteNotifEnabled ?? false,
                  type: 'boolean' as const,
                  onChange(taskCompleteNotifEnabled: boolean) {
                    W(current => ({
                      ...current,
                      taskCompleteNotifEnabled,
                    }));
                    setGlobalConfig({
                      ...getEffectiveGlobalConfig(),
                      taskCompleteNotifEnabled,
                    });
                  },
                } satisfies Setting,
                {
                  id: 'inputNeededNotifEnabled',
                  label: 'Push when actions required',
                  value: globalConfig.inputNeededNotifEnabled ?? false,
                  type: 'boolean' as const,
                  onChange(inputNeededNotifEnabled: boolean) {
                    const res = B('inputNeededNotifEnabled', inputNeededNotifEnabled);
                    if (res.error) return { error: res.error };
                    setSettingsData(prev => ({ ...prev, inputNeededNotifEnabled }));
                    setGlobalConfig({
                      ...globalConfig,
                      inputNeededNotifEnabled,
                    });
                    void syncPushNotificationPreferences({ inputNeededNotifEnabled }).catch(err => {
                      logError(err instanceof Error ? err : new Error(String(err)));
                    });
                    logEvent('tengu_push_notif_pref_changed', {
                      key: 'inputNeededNotifEnabled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                      value: inputNeededNotifEnabled,
                    });
                  },
                } satisfies Setting,
                {
                  id: 'agentPushNotifEnabled',
                  label: 'Push when Claude decides',
                  value: globalConfig.agentPushNotifEnabled ?? false,
                  type: 'boolean' as const,
                  onChange(agentPushNotifEnabled: boolean) {
                    const res = B('agentPushNotifEnabled', agentPushNotifEnabled);
                    if (res.error) return { error: res.error };
                    setSettingsData(prev => ({ ...prev, agentPushNotifEnabled }));
                    setGlobalConfig({
                      ...globalConfig,
                      agentPushNotifEnabled,
                    });
                    void syncPushNotificationPreferences({ agentPushNotifEnabled }).catch(err => {
                      logError(err instanceof Error ? err : new Error(String(err)));
                    });
                    logEvent('tengu_push_notif_pref_changed', {
                      key: 'agentPushNotifEnabled' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                      value: agentPushNotifEnabled,
                    });
                  },
                } satisfies Setting,
              ]
            : []),
        ]),
    {
      id: 'outputStyle',
      notice: getConfigOverrideNotice('outputStyle', 'localSettings'),
      label: 'Output style',
      value:
        isSafeModeEnabled() && !Object.hasOwn(OUTPUT_STYLE_CONFIG, currentOutputStyle)
          ? `${currentOutputStyle} (disabled in safe mode)`
          : currentOutputStyle,
      type: 'managedEnum' as const,
      options: Object.keys(OUTPUT_STYLE_CONFIG),
      optionsHint: 'For custom styles, open /config.',
      async onChange(style: string) {
        if (style === currentOutputStyle) {
          return { messageSuffix: ' (already the current style)' };
        }
        if (!isSettingSourceEnabled('localSettings')) {
          return {
            error: new ConfigSettingRefusalError("Local settings are disabled; output style couldn't be saved."),
          };
        }
        setCurrentOutputStyle?.(style);
        setSettingsData(prev => ({ ...prev, outputStyle: style }));
        const res = await persistSettingsForSource('localSettings', { outputStyle: style }, undefined, storageV5);
        reportSaveResult?.(res);
        if (res.error) {
          return { error: res.error };
        }
        logEvent('tengu_output_style_changed', {
          style: style as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          settings_source: 'localSettings' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        });
        return undefined;
      },
    },
    ...((feature('KAIROS') || feature('KAIROS_BRIEF')) && showDefaultViewPicker
      ? [
          {
            id: 'defaultView',
            label: 'Default view',
            // 'default' means the setting is unset — currently resolves to
            // transcript (main.tsx falls through when defaultView !== 'chat').
            // String() narrows the conditional-schema-spread union to string.
            value: settingsData?.defaultView === undefined ? 'default' : String(settingsData.defaultView),
            options: ['transcript', 'chat', 'default'],
            type: 'enum' as const,
            onChange(selected: string) {
              const defaultView = selected === 'default' ? undefined : (selected as 'chat' | 'transcript');
              const saveResult = updateSettingsForSource('localSettings', { defaultView });
              reportSaveResult?.(saveResult);
              if (saveResult.error) return { error: saveResult.error };
              setSettingsData(prev => ({ ...prev, defaultView }));
              const nextBrief = defaultView === 'chat';
              setAppState(prev => {
                if (prev.isBriefOnly === nextBrief) return prev;
                return { ...prev, isBriefOnly: nextBrief };
              });
              // Keep userMsgOptIn in sync so the tool list follows the view.
              // Two-way now (same as /brief) — accepting a cache invalidation
              // is better than leaving the tool on after switching away.
              setUserMsgOptIn(nextBrief);
              setChanges(prev => ({ ...prev, 'Default view': selected }));
              logEvent('tengu_default_view_setting_changed', {
                value: (defaultView ?? 'unset') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    {
      id: 'language',
      label: 'Language',
      value: currentLanguage ?? 'Default (English)',
      type: 'managedEnum' as const,
      coerce: coerceLanguageConfigInput,
      optionsHint: "Any language name or ISO code (e.g. 'ja'); use 'default' for English.",
      async onChange(value: string) {
        const nextLanguage = value.toLowerCase() === 'default' ? undefined : value;
        setCurrentLanguage?.(nextLanguage);
        setSettingsData(prev => ({ ...prev, language: nextLanguage }));
        const res = await persistSettingsForSource('userSettings', { language: nextLanguage }, undefined, storageV5);
        reportSaveResult?.(res);
        if (res.error) {
          return { error: res.error };
        }
        logEvent('tengu_language_changed', {
          language: (nextLanguage ?? 'default') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        });
        return undefined;
      },
    },
    {
      id: 'editor',
      label: 'Editor mode',
      // Convert 'emacs' to 'normal' for backward compatibility
      value: globalConfig.editorMode === 'emacs' ? 'normal' : globalConfig.editorMode || 'normal',
      options: ['normal', 'vim'],
      type: 'enum',
      onChange(value: string) {
        const nextMode = value === 'vim' ? 'vim' : 'normal';
        const res = B('editorMode', nextMode);
        if (res.error) return { error: res.error };
        setSettingsData(prev => ({ ...prev, editorMode: nextMode }));
        setGlobalConfig({
          ...globalConfig,
          editorMode: nextMode,
        });

        logEvent('tengu_editor_mode_changed', {
          mode: nextMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        });
      },
    },
    // Official 2.1.331 `Ae("askUserQuestionTimeout")` (@335522900): hide when managed outside userSettings.
    ...(!isConfigSettingManagedOutsideUser('askUserQuestionTimeout')
      ? [
          {
            id: 'askUserQuestionTimeout',
            label: 'Question auto-continue timeout',
            // Official 2.1.200: default never (no auto-continue unless configured)
            consentGated: true,
            value: settingsData?.askUserQuestionTimeout ?? 'never',
            options: ['never', '60s', '5m', '10m'],
            type: 'enum' as const,
            onChange(value: string) {
              const next = value === '60s' || value === '5m' || value === '10m' || value === 'never' ? value : 'never';
              const prevVal = settingsData?.askUserQuestionTimeout;
              setSettingsData(prev => ({
                ...prev,
                askUserQuestionTimeout: next,
              }));
              const res = F({
                askUserQuestionTimeout: next,
              });
              if (res.error) {
                setSettingsData(prev => ({ ...prev, askUserQuestionTimeout: prevVal }));
                return { error: res.error };
              }
              logEvent('tengu_ask_user_question_timeout_changed', {
                value: next as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    ...(isProposeGoalGrowthBookEnabled()
      ? [
          {
            id: 'modelProposedGoals',
            label: 'Claude-proposed goals',
            consentGated: true,
            value: settingsData?.modelProposedGoals ?? getModelProposedGoalsSetting(),
            options: ['auto', 'alwaysAsk', 'disabled'] satisfies ModelProposedGoalsSetting[],
            type: 'enum' as const,
            onChange(value: string) {
              const next = (['auto', 'alwaysAsk', 'disabled'] as const).find(item => item === value);
              if (!next) return;
              setSettingsData(prev => ({
                ...prev,
                modelProposedGoals: next,
              }));
              const result = F({ modelProposedGoals: next });
              if (result.error) {
                logError(result.error);
                return { error: result.error };
              }
              logEvent('tengu_model_proposed_goals_changed', {
                value: next as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    // densable 2.1.232 #5 / 2.1.224: Dialog expiry (l9p) — hide when managed outside userSettings (rDa)
    ...(!isConfigSettingManagedOutsideUser('dialogExpiry')
      ? [
          {
            id: 'dialogExpiry',
            label: 'Dialog expiry',
            consentGated: true,
            value: settingsData?.dialogExpiry ?? 'default',
            options: ['default', '60s', '5m', '10m', 'never'],
            type: 'enum' as const,
            onChange(value: string) {
              const next: DialogExpiry | undefined =
                value === '60s' || value === '5m' || value === '10m' || value === 'never' ? value : undefined;
              const prevVal = settingsData?.dialogExpiry;
              setSettingsData(prev => ({
                ...prev,
                dialogExpiry: next,
              }));
              const res = F({
                dialogExpiry: next,
              });
              if (res.error) {
                setSettingsData(prev => ({ ...prev, dialogExpiry: prevVal }));
                return { error: res.error };
              }
              logEvent('tengu_dialog_expiry_changed', {
                value: (value === 'default'
                  ? 'default'
                  : next) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    // densable: Messages from your other sessions (c9p) — gated by ig + rDa
    ...(isCrossSessionInboxConfigRowVisible() && !isConfigSettingManagedOutsideUser('crossSessionInbound')
      ? [
          {
            id: 'crossSessionInbound',
            label: 'Messages from your other sessions',
            consentGated: true,
            pickToCommit: true,
            value: settingsData?.crossSessionInbound ?? 'default',
            options: ['default', 'accept', 'hold', 'refuse'],
            type: 'enum' as const,
            onChange(value: string) {
              const next: CrossSessionInbound | undefined =
                value === 'accept' || value === 'hold' || value === 'refuse' ? value : undefined;
              const prevVal = settingsData?.crossSessionInbound;
              setSettingsData(prev => ({
                ...prev,
                crossSessionInbound: next,
              }));
              const res = F({
                crossSessionInbound: next,
              });
              if (res.error) {
                setSettingsData(prev => ({ ...prev, crossSessionInbound: prevVal }));
                return { error: res.error };
              }
              logEvent('tengu_cross_session_inbound_changed', {
                value: (value === 'default'
                  ? 'default'
                  : next) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    // Official 2.1.331: alwaysDeliverInSession (@335527000)
    ...(isCrossSessionInboxConfigRowVisible() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_crystalline_phoenix', true) &&
    alwaysDeliver !== undefined
      ? [
          {
            id: 'alwaysDeliverInSession',
            label: 'Always deliver in this session',
            consentGated: true,
            pickToCommit: true,
            value:
              alwaysDeliver.current === 'paused'
                ? 'paused in bypass mode'
                : ALWAYS_DELIVER_LABELS[alwaysDeliver.current ?? 'off'],
            options: Object.values(ALWAYS_DELIVER_LABELS),
            type: 'enum' as const,
            onChange(value: string) {
              const scope = (['mine', 'anyone'] as const).find(k => ALWAYS_DELIVER_LABELS[k] === value);
              alwaysDeliver.set(scope ? { scope, madeIn: alwaysDeliver.sessionClass } : undefined);
              setGlobalConfig({ ...globalConfig });
              logEvent('tengu_cross_session_inbound_changed', {
                value: (scope ?? 'off') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    // Official 2.1.331: remoteMessageReceipts (@335527500)
    ...(showRemoteMessageReceipts
      ? [
          {
            id: 'remoteMessageReceipts',
            label: 'Delivery notices to and from cloud and Remote Control sessions',
            notice:
              (settingsData?.remoteMessageReceipts ?? remoteReceiptsInfo?.value) === 'always'
                ? 'No limit on how often delivery notices, local ones too, wake Claude: two sessions can keep waking each other'
                : undefined,
            consentGated: true,
            pickToCommit: true,
            value: settingsData?.remoteMessageReceipts ?? remoteReceiptsInfo?.value ?? 'on',
            options: ['on', 'always', 'off'],
            type: 'enum' as const,
            onChange(value: string) {
              const next = (['on', 'always', 'off'] as const).find(opt => opt === value);
              if (!next) return;
              const prevVal = settingsData?.remoteMessageReceipts;
              setSettingsData(prev => ({ ...prev, remoteMessageReceipts: next }));
              const res = F({ remoteMessageReceipts: next === 'on' ? undefined : next });
              if (res.error) {
                setSettingsData(prev => ({ ...prev, remoteMessageReceipts: prevVal }));
                return { error: res.error };
              }
              return undefined;
            },
          } satisfies Setting,
        ]
      : []),
    {
      id: 'externalEditorContext',
      label: mapleSundial ? 'Show responses in IDE' : 'Show last response in external editor',
      value: globalConfig.externalEditorContext ?? false,
      type: 'boolean' as const,
      onChange(externalEditorContext: boolean) {
        W(current => ({ ...current, externalEditorContext }));
        setGlobalConfig({ ...getEffectiveGlobalConfig(), externalEditorContext });
        logEvent('tengu_external_editor_context_changed', {
          enabled: externalEditorContext,
        });
      },
    },
    {
      id: 'prStatus',
      label: mapleSundial ? 'Show PR status' : 'Show PR status footer',
      value: globalConfig.prStatusFooterEnabled ?? true,
      type: 'boolean' as const,
      onChange(enabled: boolean) {
        W(current => {
          if (current.prStatusFooterEnabled === enabled) return current;
          return {
            ...current,
            prStatusFooterEnabled: enabled,
          };
        });
        setGlobalConfig({
          ...getEffectiveGlobalConfig(),
          prStatusFooterEnabled: enabled,
        });
        logEvent('tengu_pr_status_footer_setting_changed', {
          enabled,
        });
      },
    },
    {
      id: 'model',
      label: 'Model',
      searchText: 'effort',
      value: mainLoopModel === null ? 'Default (recommended)' : modelDisplayString(mainLoopModel),
      type: 'managedEnum' as const,
      options: getConfigModelOptions(),
      optionsHint: 'For a specific model ID, use /model.',
      onChange(value: string) {
        const nextModel = value.toLowerCase() === 'default' ? null : value;
        return onChangeMainModelConfig(nextModel, true);
      },
    },
    ...(isConnectedToIde
      ? [
          {
            id: 'diffTool',
            label: 'Diff tool',
            value: globalConfig.diffTool ?? 'auto',
            options: ['terminal', 'auto'],
            type: 'enum' as const,
            onChange(diffTool: string) {
              W(current => ({
                ...current,
                diffTool: diffTool as GlobalConfig['diffTool'],
              }));
              setGlobalConfig({
                ...getEffectiveGlobalConfig(),
                diffTool: diffTool as GlobalConfig['diffTool'],
              });

              logEvent('tengu_diff_tool_changed', {
                tool: diffTool as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    ...(!isSupportedTerminal()
      ? [
          {
            id: 'autoConnectIde',
            label: 'Auto-connect to IDE (external terminal)',
            value: globalConfig.autoConnectIde ?? false,
            type: 'boolean' as const,
            onChange(autoConnectIde: boolean) {
              W(current => ({ ...current, autoConnectIde }));
              setGlobalConfig({ ...getEffectiveGlobalConfig(), autoConnectIde });

              logEvent('tengu_auto_connect_ide_changed', {
                enabled: autoConnectIde,
                source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    ...(isSupportedTerminal()
      ? [
          {
            id: 'autoInstallIdeExtension',
            label: 'Auto-install IDE extension',
            value: globalConfig.autoInstallIdeExtension ?? true,
            type: 'boolean' as const,
            onChange(autoInstallIdeExtension: boolean) {
              W(current => ({
                ...current,
                autoInstallIdeExtension,
              }));
              setGlobalConfig({ ...getEffectiveGlobalConfig(), autoInstallIdeExtension });

              logEvent('tengu_auto_install_ide_extension_changed', {
                enabled: autoInstallIdeExtension,
                source: 'config_panel' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    {
      id: 'chrome',
      label: mapleSundial ? 'Claude in Chrome' : 'Claude in Chrome enabled by default',
      // Official 2.1.331 (@335525500): consent-gated under tengu_joyful_parasol (default true).
      ...(getFeatureValue_CACHED_MAY_BE_STALE('tengu_joyful_parasol', true) !== false ? { consentGated: true } : {}),
      value: globalConfig.claudeInChromeDefaultEnabled ?? false, // densable: undefined → false
      type: 'boolean' as const,
      onChange(enabled: boolean) {
        W(current => ({
          ...current,
          claudeInChromeDefaultEnabled: enabled,
        }));
        setGlobalConfig({
          ...getEffectiveGlobalConfig(),
          claudeInChromeDefaultEnabled: enabled,
        });
        logEvent('tengu_claude_in_chrome_setting_changed', {
          enabled,
        });
      },
    },
    // Teammate mode (only shown when agent swarms are enabled)
    ...(isAgentSwarmsEnabled()
      ? (() => {
          const cliOverride = getCliTeammateModeOverride();
          const label = cliOverride ? `Teammate mode [overridden: ${cliOverride}]` : 'Teammate mode';
          const isWindows = getPlatform() === 'windows';
          const teammateModeOptions = isWindows
            ? ['auto', 'tmux', 'iterm2', 'windows-terminal', 'in-process']
            : ['auto', 'tmux', 'iterm2', 'in-process'];
          return [
            {
              id: 'teammateMode',
              label,
              value: globalConfig.teammateMode ?? 'auto',
              options: teammateModeOptions,
              type: 'enum' as const,
              onChange(mode: string) {
                if (
                  mode !== 'auto' &&
                  mode !== 'tmux' &&
                  mode !== 'iterm2' &&
                  mode !== 'windows-terminal' &&
                  mode !== 'in-process'
                ) {
                  return;
                }
                if (mode === 'windows-terminal' && !isWindows) {
                  return;
                }
                const res = B('teammateMode', mode);
                if (res.error) return { error: res.error };
                // Clear CLI override and set new mode (pass mode to avoid race condition)
                clearCliTeammateModeOverride(mode);
                setSettingsData(prev => ({ ...prev, teammateMode: mode }));
                setGlobalConfig({
                  ...globalConfig,
                  teammateMode: mode,
                });
                logEvent('tengu_teammate_mode_changed', {
                  mode: mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                });
              },
            } satisfies Setting,
            // densable 2.1.234 #47: removed "Default teammate model" — teammates
            // follow the leader unless the spawn names a model.
          ];
        })()
      : []),
    // Remote at startup toggle — gated on build flag + GrowthBook + policy
    ...(feature('BRIDGE_MODE') && (isBridgeEnabled() || remoteControlLock !== null)
      ? [buildRemoteControlSettingRow(globalConfig.remoteControlAtStartup, remoteControlLock, applyRemoteControlChange)]
      : []),
    // densable 2.1.289: so(hZ(B8())||s.remoteHomeSettingsMode==="forward")
    ...(isRemoteHomeSettingsCapabilityOpen() || globalConfig.remoteHomeSettingsMode === 'forward'
      ? [
          {
            id: 'remoteHomeSettings',
            label: "Use this machine's settings in cloud sessions",
            value: globalConfig.remoteHomeSettingsMode === 'forward',
            type: 'boolean' as const,
            consentGated: true,
            grantBlocker: probeRemoteHomeSettingsCapability(true) ?? undefined,
            onChange(enabled: boolean) {
              if (enabled) {
                return {
                  error: new ConfigSettingRefusalError(
                    'Turn this on from the /config panel, which shows what will be sent',
                  ),
                };
              }
              const previous = globalConfig.remoteHomeSettingsMode;
              setGlobalConfig({ ...globalConfig, remoteHomeSettingsMode: 'keep_local' });
              return persistRemoteHomeSettingsMode('keep_local', storageV5).then(result => {
                switch (result) {
                  case 'written':
                    return;
                  case 'unconfirmed':
                    return {
                      messageSuffix:
                        ' (could not confirm it was written to the config file; check /config after restarting Claude Code)',
                    };
                  case 'not_stored':
                    setGlobalConfig({
                      ...globalConfig,
                      remoteHomeSettingsMode: getRemoteHomeSettingsMode(),
                    });
                    return {
                      error: new ConfigSettingRefusalError(remoteHomeSettingsNotStoredMessage()),
                    };
                  case 'refused':
                    setGlobalConfig({ ...globalConfig, remoteHomeSettingsMode: previous });
                    return {
                      error: new ConfigSettingRefusalError(
                        "Cloud settings forwarding isn't available right now, so nothing changed",
                      ),
                    };
                }
              });
            },
          } satisfies Setting,
        ]
      : []),
    ...(getPlatform() === 'macos' && isMacOs15OrLater()
      ? [
          {
            id: 'computerUseAppMode',
            label: 'How Claude uses the apps you allow',
            value: globalConfig.computerUseAppMode ?? getDefaultComputerUseAppMode(),
            options: ['background', 'foreground'],
            type: 'enum' as const,
            onChange(mode: string) {
              const nextMode: ComputerUseAppMode = mode === 'foreground' ? 'foreground' : 'background';
              W(current => ({
                ...current,
                computerUseAppMode: nextMode,
              }));
              setGlobalConfig({
                ...getEffectiveGlobalConfig(),
                computerUseAppMode: nextMode,
              });
            },
          } satisfies Setting,
        ]
      : []),
    ...(shouldShowExternalIncludesToggle
      ? [
          {
            id: 'showExternalIncludesDialog',
            label: 'External CLAUDE.md includes',
            value: (() => {
              const projectConfig = getCurrentProjectConfig();
              if (projectConfig.hasClaudeMdExternalIncludesApproved) {
                return 'true';
              } else {
                return 'false';
              }
            })(),
            type: 'managedEnum' as const,
            onChange() {
              // Will be handled by toggleSetting function
            },
          } satisfies Setting,
        ]
      : []),
    ...(process.env.ANTHROPIC_API_KEY && !isRunningOnHomespace()
      ? [
          {
            id: 'apiKey',
            consentGated: true,
            label: (
              <Text>
                Use custom API key: <Text bold>{normalizeApiKeyForConfig(process.env.ANTHROPIC_API_KEY)}</Text>
              </Text>
            ),
            searchText: 'Use custom API key',
            value: Boolean(
              process.env.ANTHROPIC_API_KEY &&
                globalConfig.customApiKeyResponses?.approved?.includes(
                  normalizeApiKeyForConfig(process.env.ANTHROPIC_API_KEY),
                ),
            ),
            type: 'boolean' as const,
            onChange(useCustomKey: boolean) {
              W(current => {
                const updated = { ...current };
                if (!updated.customApiKeyResponses) {
                  updated.customApiKeyResponses = {
                    approved: [],
                    rejected: [],
                  };
                }
                if (!updated.customApiKeyResponses.approved) {
                  updated.customApiKeyResponses = {
                    ...updated.customApiKeyResponses,
                    approved: [],
                  };
                }
                if (!updated.customApiKeyResponses.rejected) {
                  updated.customApiKeyResponses = {
                    ...updated.customApiKeyResponses,
                    rejected: [],
                  };
                }
                if (process.env.ANTHROPIC_API_KEY) {
                  const truncatedKey = normalizeApiKeyForConfig(process.env.ANTHROPIC_API_KEY);
                  if (useCustomKey) {
                    updated.customApiKeyResponses = {
                      ...updated.customApiKeyResponses,
                      approved: [
                        ...(updated.customApiKeyResponses.approved ?? []).filter(k => k !== truncatedKey),
                        truncatedKey,
                      ],
                      rejected: (updated.customApiKeyResponses.rejected ?? []).filter(k => k !== truncatedKey),
                    };
                  } else {
                    updated.customApiKeyResponses = {
                      ...updated.customApiKeyResponses,
                      approved: (updated.customApiKeyResponses.approved ?? []).filter(k => k !== truncatedKey),
                      rejected: [
                        ...(updated.customApiKeyResponses.rejected ?? []).filter(k => k !== truncatedKey),
                        truncatedKey,
                      ],
                    };
                  }
                }
                return updated;
              });
              void refreshPolicyLimits();
              setGlobalConfig(getEffectiveGlobalConfig());
            },
          } satisfies Setting,
        ]
      : []),
  ];
}

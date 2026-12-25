import { feature } from 'bun:bundle';
import { isReduceMotionActive } from '@anthropic/ink';
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js';
import { TIME_FORMAT_PRESETS } from 'src/utils/timeFormat.js';
import { ConfigSettingRefusalError } from '../../../commands/config/configShorthand.js';
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../../services/analytics/growthbook.js';
import {
  isAutoContinueAtUsageLimitEffective,
  isAutoContinueAtUsageLimitToggleable,
  setAutoContinueAtUsageLimitSetting,
} from '../../../services/quotaAutoResume.js';
import { isArtifactToolRegistered } from '../../../utils/artifactUrl.js';
import {
  getCurrentProjectConfig,
  getEffectiveGlobalConfig,
  getGlobalConfig,
  saveCurrentProjectConfig,
} from '../../../utils/config.js';
import {
  clearFastModeCooldown,
  FAST_MODE_MODEL_DISPLAY,
  isFastModeAvailable,
  isFastModeEnabled,
  setSessionFastModeDisabled,
} from '../../../utils/fastMode.js';
import { type FeedbackDraftsSetting } from '../../../utils/feedbackDrafts/constants.js';
import { isSendFeedbackSessionEnabled, setFeedbackDraftsSetting } from '../../../utils/feedbackDrafts/gates.js';
import { executePostModelSwitchHooks } from '../../../utils/hooks.js';
import { getMainLoopModel, modelDisplayString } from '../../../utils/model/model.js';
import { getSdkBetas } from '../../../bootstrap/state.js';
import { isAutoCompactEnabled } from '../../../services/compact/autoCompact.js';
import {
  AUTO_COMPACT_WINDOW_MAX,
  AUTO_COMPACT_WINDOW_STEP,
  resolveAutoCompactWindow,
  resolvePerModelSettingsAutoCompactWindow,
} from '../../../utils/autoCompactWindow.js';
import { getContextWindowForModel } from '../../../utils/context.js';
import { canonicalEffortModelKey } from '../../../utils/effort.js';
import { formatTokens } from '../../../utils/format.js';
import {
  applyPerModelAutoCompactWindow,
  buildAutoCompactModelSettingsPatch,
} from '../../../commands/autocompact/autocompact.js';
import {
  coerceSwitchModelsOnFlagConfigInput,
  formatSwitchModelsOnFlagConfigValue,
  isRefusalFallbackEnabled,
  persistSwitchModelsOnFlag,
  SWITCH_MODELS_ON_FLAG_LABELS,
} from '../../../utils/refusalFallback.js';
import { isSettingSourceEnabled } from '../../../utils/settings/constants.js';
import {
  getInitialSettings,
  getSettingsForSource,
  persistSettingsForSource,
  updateSettingsForSource,
} from '../../../utils/settings/settings.js';
import type { SettingsJson } from '../../../utils/settings/types.js';
import { modelRejectsDisabledThinking } from '../../../utils/thinking.js';
import { isWorkflowsAvailable, resolveWorkflowsAvailability } from '../../../utils/workflowDisableGate.js';
import {
  isWorkflowSizeGuidelineProvidedBySettings,
  parseWorkflowSizeGuidelineEnum,
  resolveSessionWorkflowSizeGuideline,
  WORKFLOW_SIZE_GUIDELINE_ENUM_OPTIONS,
} from '../../../utils/workflowSizeGuideline.js';
import { runFastModePreModelSwitchCheck } from './hooksAndSync.js';
import {
  getClawdFileProgressNotice,
  getConfigOverrideNotice,
  isClawdFileProgressRowVisible,
  isIdleCompactionRowVisible,
} from './overrideNotices.js';
import {
  getConfigSessionState,
  getOrgMemoryAccountKey,
  getUnattendedServingForbidReason,
  isOrgMemorySyncOpen,
  isOrgMemoryWritesActive,
  isOrgMemoryWritesEligible,
  persistUnattendedServingConsent,
  readUnattendedServingConsent,
} from './sessionAndConsent.js';
import { type ConfigHkeBag, type ConfigSettingChange, type Setting, UNATTENDED_SERVING_LABELS } from './types.js';

/**
 * Official 2.1.334 `or` (#421, `chunk-wmyj1m8s.js`): build the `/config`
 * "Auto-compact window" row to view and change the per-model size that
 * `/autocompact` sets.
 */
export function buildAutoCompactWindowConfigRow(opts: {
  effectiveModel: string;
  settingsData: SettingsJson | null | undefined;
  setSettingsData: React.Dispatch<React.SetStateAction<SettingsJson>>;
}): Extract<Setting, { type: 'enum' }> | undefined {
  if (!isSettingSourceEnabled('userSettings')) {
    return undefined;
  }
  const { effectiveModel, settingsData, setSettingsData } = opts;
  const modelKey = canonicalEffortModelKey(effectiveModel);
  const modelLabel = modelDisplayString(effectiveModel);
  const perModelSettings = resolvePerModelSettingsAutoCompactWindow(
    effectiveModel,
    settingsData ?? getInitialSettings(),
  );
  const resolved = resolveAutoCompactWindow(effectiveModel, perModelSettings);
  const isUserOrEnvConfigured = resolved.source === 'env' || resolved.source === 'settings';
  const configuredTokens = isUserOrEnvConfigured ? resolved.configured : undefined;
  const currentValue = configuredTokens === undefined ? 'auto' : String(configuredTokens);
  const modelMax = getContextWindowForModel(effectiveModel, getSdkBetas());
  const stepCount = Math.ceil(
    Math.min(Math.max(modelMax, configuredTokens ?? 0), AUTO_COMPACT_WINDOW_MAX) / AUTO_COMPACT_WINDOW_STEP,
  );
  const numericOptions = new Map<string, number>();
  if (configuredTokens !== undefined) {
    numericOptions.set(formatTokens(configuredTokens), configuredTokens);
  }
  for (let i = 1; i <= stepCount; i++) {
    const tokens = i * AUTO_COMPACT_WINDOW_STEP;
    const labelKey = formatTokens(tokens);
    if (!numericOptions.has(labelKey)) {
      numericOptions.set(labelKey, tokens);
    }
  }
  const sortedNumbers = [...numericOptions.values()].sort((a, b) => a - b);
  const policySettings = getSettingsForSource('policySettings');
  const policyManaged =
    policySettings?.autoCompactWindow !== undefined ||
    policySettings?.modelSettings?.[modelKey]?.autoCompactWindow !== undefined;
  const lockReason =
    resolved.source === 'env'
      ? 'Set by CLAUDE_CODE_AUTO_COMPACT_WINDOW. Unset it to change this setting here.'
      : policyManaged
        ? 'Your organization manages this setting'
        : undefined;
  const cappedNotice =
    lockReason === undefined &&
    configuredTokens !== undefined &&
    formatTokens(configuredTokens) !== formatTokens(resolved.window)
      ? `Capped to ${formatTokens(resolved.window)} tokens by the model`
      : undefined;

  return {
    id: 'autoCompactWindow',
    label: 'Auto-compact window',
    type: 'enum' as const,
    value: currentValue,
    options: ['auto', ...sortedNumbers.map(String)],
    pickToCommit: true,
    pickerNote: `${isAutoCompactEnabled() ? '' : 'Auto-compact is off, so the window has no effect. '}Applies to ${modelLabel}. Larger sizes use more tokens, especially when resuming long sessions.`,
    optionLabel(option: string): string {
      if (option !== 'auto') {
        return `${formatTokens(Number(option))} tokens`;
      }
      const autoResolved = resolveAutoCompactWindow(effectiveModel, undefined);
      return autoResolved.source === 'experiment' || autoResolved.source === 'clientdata'
        ? `auto (${formatTokens(autoResolved.window)} tokens)`
        : 'auto';
    },
    ...(cappedNotice !== undefined ? { notice: cappedNotice } : {}),
    ...(lockReason !== undefined ? { lock: { reason: lockReason, source: 'managed' } } : {}),
    onChange(nextVal: string) {
      if (lockReason !== undefined) {
        return { error: new ConfigSettingRefusalError(lockReason) };
      }
      if (nextVal === currentValue) {
        return undefined;
      }
      const message = applyPerModelAutoCompactWindow(nextVal, effectiveModel);
      if (message.startsWith("Couldn't ") || message.includes('takes precedence')) {
        return { error: new ConfigSettingRefusalError(message) };
      }
      const parsed: 'auto' | number = nextVal === 'auto' ? 'auto' : Number(nextVal);
      const patch = buildAutoCompactModelSettingsPatch(
        effectiveModel,
        { autoCompactWindow: parsed },
        { autoCompactWindow: parsed === 'auto' ? undefined : parsed },
      );
      setSettingsData(prev => ({
        ...prev,
        ...(patch.autoCompactWindow !== undefined ? { autoCompactWindow: patch.autoCompactWindow } : {}),
        ...(patch.modelSettings
          ? {
              modelSettings: {
                ...prev.modelSettings,
                ...patch.modelSettings,
              },
            }
          : {}),
      }));
      return undefined;
    },
  };
}

export function buildSessionAndModelRows(n: ConfigHkeBag): Setting[] {
  const {
    globalConfig,
    setGlobalConfig,
    settingsData,
    setSettingsData,
    verbose,
    thinkingEnabled,
    isFastMode,
    promptSuggestionEnabled,
    mainLoopModel,
    storageV5,
    isFileCheckpointingAvailable,
    mapleSundial,
    remoteToolServingOn = false,
    terminalOverride,
    F,
    B,
    W,
    setAppState,
    setChanges,
    onChangeVerbose,
    reportSaveResult,
    messages,
    readCurrentModel,
    latestFastPickRef,
  } = n;

  // Official 2.1.331 `_o` / `Ne` (@335501050) + 2.1.337 #39 (`Lo` in chunk-hkcj90gp.js):
  // clear or sync any legacy localSettings shadow after writing tips / reduceMotion
  // to userSettings via F(), and surface localSettings save errors instead of dropping them.
  async function clearOrSyncLocalShadow(
    key: 'spinnerTipsEnabled' | 'prefersReducedMotion',
    value: boolean,
    userSaveError: Error | null,
  ): Promise<ConfigSettingChange | undefined> {
    const localVal =
      userSaveError ||
      !isSettingSourceEnabled('userSettings') ||
      getSettingsForSource('projectSettings')?.[key] === !value
        ? value
        : undefined;
    const currentLocal = getSettingsForSource('localSettings')?.[key];
    if (currentLocal !== localVal) {
      const localRes = await persistSettingsForSource(
        'localSettings',
        { [key]: localVal } as SettingsJson,
        undefined,
        storageV5,
      );
      if ((localVal !== undefined || currentLocal !== undefined) && localRes.error) {
        reportSaveResult?.(localRes);
        return { error: localRes.error };
      }
    }
    if (userSaveError) return { error: userSaveError };
    return undefined;
  }

  // Official 2.1.331 `s0o` (@335510770): thinking required lock for models that
  // reject disabled thinking (e.g. Fable 5).
  const effectiveModel = mainLoopModel ?? getMainLoopModel();
  const thinkingRequiredReason = modelRejectsDisabledThinking(effectiveModel)
    ? `Thinking can't be turned off for ${modelDisplayString(effectiveModel)}`
    : undefined;

  // Official 2.1.331 unattendedServing / orgMemory / clawdFileProgress state.
  const unattendedConsent = readUnattendedServingConsent();
  const unattendedForbidReason = getUnattendedServingForbidReason();
  const showUnattendedServing =
    unattendedConsent.choice !== 'unset' ||
    unattendedConsent.unreadable ||
    unattendedConsent.staleYes ||
    remoteToolServingOn;
  const clawdNotice = getClawdFileProgressNotice(settingsData);
  const projectConfig = getCurrentProjectConfig();
  const configSessionState = getConfigSessionState();
  const showOrgMemoryRead = (configSessionState.orgMemoryReadRowSeen ||=
    projectConfig.orgMemoryRead === false || isOrgMemorySyncOpen());
  const showOrgMemoryWrites = (configSessionState.orgMemoryWritesRowSeen ||=
    isOrgMemoryWritesEligible() || projectConfig.orgMemoryWrites === true);

  const autoCompactWindowRow = buildAutoCompactWindowConfigRow({
    effectiveModel,
    settingsData,
    setSettingsData,
  });

  return [
    // Global settings
    {
      // densable 2.1.289: value is t0t `s.autoCompactEnabled` (settings ??
      // global). Persist is gold W2 → userSettings, then live `w` snapshot.
      id: 'autoCompact',
      label: 'Auto-compact',
      value: settingsData?.autoCompactEnabled ?? globalConfig.autoCompactEnabled,
      type: 'boolean' as const,
      onChange(autoCompactEnabled: boolean) {
        const res = B('autoCompactEnabled', autoCompactEnabled);
        if (res.error) return { error: res.error };
        setSettingsData(prev => ({ ...prev, autoCompactEnabled }));
        setGlobalConfig({ ...globalConfig, autoCompactEnabled });
        logEvent('tengu_auto_compact_setting_changed', {
          enabled: autoCompactEnabled,
        });
      },
    },
    ...(autoCompactWindowRow ? [autoCompactWindowRow] : []),
    // Official 2.1.302 (#895): Idle compaction row in /config
    ...(isIdleCompactionRowVisible()
      ? [
          {
            id: 'idleCompaction',
            label: 'Idle compaction',
            value: settingsData?.idleCompaction ?? true,
            type: 'boolean' as const,
            onChange(idleCompaction: boolean) {
              const prevValue = settingsData?.idleCompaction ?? true;
              setSettingsData(prev => ({
                ...prev,
                idleCompaction,
              }));
              const res = updateSettingsForSource('userSettings', {
                idleCompaction,
              });
              reportSaveResult?.(res);
              const { error } = res;
              if (error) {
                setSettingsData(prev => ({
                  ...prev,
                  idleCompaction: prevValue,
                }));
                return { error };
              }
              logEvent('tengu_idle_compaction_setting_changed', {
                enabled: idleCompaction,
              });
            },
          } satisfies Setting,
        ]
      : []),
    // densable 2.1.234: ...S?[{id:"autoContinueAtUsageLimit",...}] gated by vgt/tengu_maple_sundial
    ...(isAutoContinueAtUsageLimitToggleable()
      ? [
          {
            id: 'autoContinueAtUsageLimit',
            label: 'Continue automatically at usage limit',
            value: settingsData?.autoContinueAtUsageLimit ?? true,
            type: 'boolean' as const,
            consentGated: true,
            onChange(autoContinueAtUsageLimit: boolean) {
              setSettingsData(prev => ({
                ...prev,
                autoContinueAtUsageLimit,
              }));
              const result = setAutoContinueAtUsageLimitSetting(autoContinueAtUsageLimit);
              reportSaveResult?.(result);
              if (result.error) {
                const restored = isAutoContinueAtUsageLimitEffective();
                setSettingsData(prev => ({
                  ...prev,
                  autoContinueAtUsageLimit: restored,
                }));
                return { error: result.error };
              }
            },
          } satisfies Setting,
        ]
      : []),
    // Official 2.1.331: unattendedServing (@335508600)
    ...(showUnattendedServing
      ? [
          {
            id: 'unattendedServing',
            label: 'Unattended commands from cloud sessions on this computer',
            value: UNATTENDED_SERVING_LABELS[unattendedConsent.choice],
            options: [UNATTENDED_SERVING_LABELS.declined, UNATTENDED_SERVING_LABELS.accepted],
            type: 'enum' as const,
            pickToCommit: true,
            consentGated: true,
            canWithdraw: () =>
              unattendedConsent.choice === 'accepted' || unattendedConsent.unreadable || unattendedConsent.staleYes,
            ...(unattendedForbidReason !== undefined
              ? {
                  lock: {
                    reason: unattendedForbidReason,
                    source: 'managed',
                    writableWhileLocked: [UNATTENDED_SERVING_LABELS.declined],
                  },
                }
              : {}),
            async onChange(value: string) {
              const outcome = await persistUnattendedServingConsent(
                value === UNATTENDED_SERVING_LABELS.accepted ? 'accepted' : 'declined',
              );
              if (outcome === 'forbidden') {
                return {
                  error: new ConfigSettingRefusalError(
                    unattendedForbidReason ?? 'Unattended serving is disabled by settings',
                  ),
                };
              }
              setGlobalConfig({ ...globalConfig });
              if (outcome === 'not_saved') {
                return {
                  error: new ConfigSettingRefusalError("Couldn't save your answer, so nothing changed"),
                };
              }
              return undefined;
            },
          } satisfies Setting,
        ]
      : []),
    // densable vfn()?[{id:"switchModelsOnFlag"... type:"enum" B9/ro/Efn}]
    ...(isRefusalFallbackEnabled()
      ? [
          {
            id: 'switchModelsOnFlag',
            label: 'Switch models when a message is flagged',
            value: formatSwitchModelsOnFlagConfigValue(settingsData?.switchModelsOnFlag),
            options: [SWITCH_MODELS_ON_FLAG_LABELS.switchAutomatically, SWITCH_MODELS_ON_FLAG_LABELS.askEachTime],
            type: 'enum' as const,
            pickToCommit: true,
            coerce: coerceSwitchModelsOnFlagConfigInput,
            onChange(value: string) {
              const enabled = value === SWITCH_MODELS_ON_FLAG_LABELS.switchAutomatically;
              setSettingsData(prev => ({
                ...prev,
                switchModelsOnFlag: enabled,
              }));
              return persistSwitchModelsOnFlag(enabled, 'config', storageV5).then(res => {
                reportSaveResult?.(res);
                return res.error ? { error: res.error } : undefined;
              });
            },
          } satisfies Setting,
        ]
      : []),
    {
      id: 'tips',
      notice: getConfigOverrideNotice('tips', 'localSettings'),
      label: 'Show tips',
      value: settingsData?.spinnerTipsEnabled ?? true,
      type: 'boolean' as const,
      onChange(spinnerTipsEnabled: boolean) {
        const res = F({ spinnerTipsEnabled });
        setSettingsData(prev => ({
          ...prev,
          spinnerTipsEnabled,
        }));
        logEvent('tengu_tips_setting_changed', {
          enabled: spinnerTipsEnabled,
        });
        return clearOrSyncLocalShadow('spinnerTipsEnabled', spinnerTipsEnabled, res.error);
      },
    },
    // densable leftover Co()?[{id:"feedbackDrafts"...}] after Show tips.
    // Co() leftover-wired as Ufs — row stays when the setting is off.
    ...(isSendFeedbackSessionEnabled()
      ? [
          {
            id: 'feedbackDrafts',
            label: 'Claude-drafted feedback',
            value: settingsData?.feedbackDrafts ?? 'notify',
            options: ['notify', 'quiet', 'off'],
            type: 'enum' as const,
            onChange(value: string) {
              const feedbackDrafts = value as FeedbackDraftsSetting;
              setFeedbackDraftsSetting(feedbackDrafts, {
                storageV5,
                via: 'config',
              });
              setSettingsData(prev => ({
                ...prev,
                feedbackDrafts,
              }));
            },
          } satisfies Setting,
        ]
      : []),
    {
      id: 'reduceMotion',
      notice: getConfigOverrideNotice('reduceMotion', 'localSettings'),
      label: 'Reduce motion',
      value: isReduceMotionActive(settingsData?.prefersReducedMotion),
      type: 'boolean' as const,
      onChange(prefersReducedMotion: boolean) {
        const res = F({ prefersReducedMotion });
        setSettingsData(prev => ({
          ...prev,
          prefersReducedMotion,
        }));
        // Sync to AppState so components react immediately
        setAppState(prev => ({
          ...prev,
          settings: { ...prev.settings, prefersReducedMotion },
        }));
        logEvent('tengu_reduce_motion_setting_changed', {
          enabled: prefersReducedMotion,
        });
        return clearOrSyncLocalShadow('prefersReducedMotion', prefersReducedMotion, res.error);
      },
    },
    // Official 2.1.331: clawdFileProgress (@335510558)
    ...(isClawdFileProgressRowVisible(terminalOverride)
      ? [
          {
            id: 'clawdFileProgress',
            label: 'Show Clawd carrying files',
            value: settingsData?.clawdFileProgressEnabled ?? false,
            type: 'boolean' as const,
            ...(clawdNotice !== undefined && settingsData?.clawdFileProgressEnabled === true
              ? { notice: clawdNotice }
              : {}),
            onChange(enabled: boolean) {
              const prevValue = settingsData?.clawdFileProgressEnabled;
              setSettingsData(prev => ({ ...prev, clawdFileProgressEnabled: enabled }));
              const res = F({ clawdFileProgressEnabled: enabled });
              if (res.error) {
                setSettingsData(prev => ({ ...prev, clawdFileProgressEnabled: prevValue }));
                return { error: res.error };
              }
              logEvent('tengu_clawd_file_progress_setting_changed', { enabled });
              setChanges(prev => ({ ...prev, 'Clawd carrying files': enabled ? 'on' : 'off' }));
              return enabled && clawdNotice !== undefined ? { messageSuffix: ` · ${clawdNotice}` } : undefined;
            },
          } satisfies Setting,
        ]
      : []),
    {
      id: 'thinking',
      label: 'Thinking mode',
      value: thinkingRequiredReason !== undefined ? true : (thinkingEnabled ?? true),
      ...(thinkingRequiredReason !== undefined
        ? {
            lock: {
              reason: thinkingRequiredReason,
              source: 'managed',
              reasonShipsOffBox: true,
              writableWhileLocked: ['true', '1', 'on', 'yes'],
            },
          }
        : {}),
      type: 'boolean' as const,
      onChange(enabled: boolean) {
        if (!enabled && thinkingRequiredReason !== undefined) {
          return { error: new ConfigSettingRefusalError(thinkingRequiredReason) };
        }
        setAppState(prev => ({ ...prev, thinkingEnabled: enabled }));
        const res = F({
          alwaysThinkingEnabled: enabled ? undefined : false,
        });
        if (res.error) return { error: res.error };
        logEvent('tengu_thinking_toggled', { enabled });
      },
    },
    // Fast mode toggle (ant-only, eliminated from external builds)
    ...(isFastModeEnabled() && isFastModeAvailable()
      ? [
          {
            id: 'fast',
            label: `Fast mode (${mainLoopModel ? modelDisplayString(mainLoopModel) : FAST_MODE_MODEL_DISPLAY})`,
            value: !!isFastMode,
            type: 'boolean' as const,
            async onChange(enabled: boolean) {
              if (enabled) {
                const pickId = latestFastPickRef ? ++latestFastPickRef.current : undefined;
                const fromModel = (readCurrentModel ? readCurrentModel() : mainLoopModel) ?? getMainLoopModel();
                const hookCheck = await runFastModePreModelSwitchCheck({
                  readCurrentModel: readCurrentModel ?? (() => mainLoopModel),
                  messages: messages ?? [],
                  isStale:
                    pickId !== undefined && latestFastPickRef ? () => pickId !== latestFastPickRef.current : undefined,
                });
                if (!hookCheck.allowed) {
                  return hookCheck.error ? { error: hookCheck.error } : undefined;
                }
                clearFastModeCooldown();
                setSessionFastModeDisabled(false);
                const res = F({
                  fastMode: true,
                });
                if (res.error) return { error: res.error };
                const promotedModel = hookCheck.targetModel;
                setAppState(prev => ({
                  ...prev,
                  ...(promotedModel !== undefined
                    ? {
                        mainLoopModel: promotedModel,
                        mainLoopModelForSession: null,
                      }
                    : {}),
                  fastMode: true,
                }));
                if (promotedModel !== undefined) {
                  void executePostModelSwitchHooks(
                    {
                      fromModel,
                      toModel: promotedModel,
                      requestedModel: promotedModel,
                      source: 'command',
                    },
                    messages ?? [],
                  );
                }
                setChanges(prev => ({
                  ...prev,
                  ...(promotedModel !== undefined ? { model: promotedModel } : {}),
                  'Fast mode': 'ON',
                }));
                return hookCheck.messageSuffix ? { messageSuffix: hookCheck.messageSuffix } : undefined;
              }
              clearFastModeCooldown();
              setSessionFastModeDisabled(true);
              const res = F({
                fastMode: undefined,
              });
              if (res.error) return { error: res.error };
              setAppState(prev => ({
                ...prev,
                fastMode: false,
              }));
              setChanges(prev => ({ ...prev, 'Fast mode': 'OFF' }));
              return undefined;
            },
          } satisfies Setting,
        ]
      : []),
    ...(getFeatureValue_CACHED_MAY_BE_STALE('tengu_chomp_inflection', false)
      ? [
          {
            id: 'promptSuggestionEnabled',
            label: 'Prompt suggestions',
            value: promptSuggestionEnabled,
            type: 'boolean' as const,
            onChange(enabled: boolean) {
              setAppState(prev => ({
                ...prev,
                promptSuggestionEnabled: enabled,
              }));
              const res = F({
                promptSuggestionEnabled: enabled ? undefined : false,
              });
              if (res.error) return { error: res.error };
            },
          } satisfies Setting,
        ]
      : []),
    // densable 2.1.217 #1 — absent/true = on
    {
      id: 'emojiCompletionEnabled',
      label: 'Emoji shortcode completion',
      value: settingsData.emojiCompletionEnabled !== false,
      type: 'boolean' as const,
      onChange(enabled: boolean) {
        const res = F({
          emojiCompletionEnabled: enabled ? undefined : false,
        });
        if (res.error) return { error: res.error };
        setSettingsData(getInitialSettings());
      },
    },
    {
      id: 'recap',
      label: 'Session recap',
      value: settingsData?.awaySummaryEnabled !== false,
      type: 'boolean' as const,
      onChange(enabled: boolean) {
        setAppState(prev => ({
          ...prev,
          awaySummaryEnabled: enabled,
        }));
        const res = F({ awaySummaryEnabled: enabled ? undefined : false });
        if (res.error) return { error: res.error };
        setSettingsData(prev => ({
          ...prev,
          awaySummaryEnabled: enabled ? undefined : false,
        }));
      },
    },
    // densable 2.1.219 #5 — Dynamic workflow size (/config).
    // densable: E && (_ || L0()) where E = !YNt() (settings key absent).
    // Hidden when a settings file provides workflowSizeGuideline.
    // Build flag WORKFLOW_SCRIPTS stands in for densable workflows surface;
    // L0-equivalent: isWorkflowFeatureEnabled (or always when flag on so
    // users can set a default before enabling workflows).
    ...(feature('WORKFLOW_SCRIPTS') && !isWorkflowSizeGuidelineProvidedBySettings()
      ? [
          {
            id: 'workflowSizeGuideline',
            label: 'Dynamic workflow size',
            value: resolveSessionWorkflowSizeGuideline(globalConfig.workflowSizeGuideline).size,
            options: [...WORKFLOW_SIZE_GUIDELINE_ENUM_OPTIONS],
            type: 'enum' as const,
            onChange(next: string) {
              const parsed = parseWorkflowSizeGuidelineEnum(next) ?? 'unrestricted';
              W(current => {
                if (current.workflowSizeGuideline === parsed) return current;
                return { ...current, workflowSizeGuideline: parsed };
              });
              setGlobalConfig({
                ...getGlobalConfig(),
                workflowSizeGuideline: parsed,
              });
              logEvent('tengu_config_changed', {
                setting: 'workflowSizeGuideline' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                value: parsed as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              });
            },
          } satisfies Setting,
        ]
      : []),
    // Official bvr: workflows + keyword when that surface is toggleable.
    ...(feature('WORKFLOW_SCRIPTS') && isWorkflowsAvailable()
      ? [
          {
            id: 'workflows',
            label: 'Dynamic workflows',
            value:
              settingsData?.disableWorkflows === true
                ? false
                : (settingsData?.enableWorkflows ?? resolveWorkflowsAvailability().defaultOn),
            type: 'boolean' as const,
            onChange(enabled: boolean) {
              const fallback = resolveWorkflowsAvailability().defaultOn;
              const next = enabled === fallback ? undefined : enabled;
              const res = F({ enableWorkflows: next, disableWorkflows: undefined });
              if (res.error) return { error: res.error };
              setSettingsData(prev => ({
                ...prev,
                enableWorkflows: next,
                disableWorkflows: undefined,
              }));
              setChanges(prev => ({
                ...prev,
                workflows: enabled ? 'on' : 'off',
              }));
            },
          } satisfies Setting,
          {
            id: 'workflowKeywordTriggerEnabled',
            label: 'Ultracode keyword trigger',
            value: settingsData?.workflowKeywordTriggerEnabled ?? true,
            type: 'boolean' as const,
            onChange(enabled: boolean) {
              const next = enabled ? undefined : false;
              const res = F({ workflowKeywordTriggerEnabled: next });
              if (res.error) return { error: res.error };
              setSettingsData(prev => ({
                ...prev,
                workflowKeywordTriggerEnabled: next,
              }));
              setChanges(prev => ({
                ...prev,
                ultracodeKeywordTrigger: enabled ? 'on' : 'off',
              }));
            },
          } satisfies Setting,
        ]
      : []),
    ...(isArtifactToolRegistered()
      ? [
          {
            id: 'artifacts',
            label: 'Artifacts',
            value: settingsData?.disableArtifact === true ? false : (settingsData?.enableArtifact ?? true),
            type: 'boolean' as const,
            onChange(enabled: boolean) {
              const next = enabled === true ? undefined : enabled;
              const res = F({ enableArtifact: next, disableArtifact: undefined });
              if (res.error) return { error: res.error };
              setSettingsData(prev => ({
                ...prev,
                enableArtifact: next,
                disableArtifact: undefined,
              }));
              setChanges(prev => ({
                ...prev,
                artifacts: enabled ? 'on' : 'off',
              }));
            },
          } satisfies Setting,
        ]
      : []),
    // Speculation toggle (ant-only)
    ...(process.env.USER_TYPE === 'ant'
      ? [
          {
            id: 'speculationEnabled',
            label: 'Speculative execution',
            value: globalConfig.speculationEnabled ?? true,
            type: 'boolean' as const,
            onChange(enabled: boolean) {
              W(current => {
                if (current.speculationEnabled === enabled) return current;
                return {
                  ...current,
                  speculationEnabled: enabled,
                };
              });
              setGlobalConfig({
                ...getEffectiveGlobalConfig(),
                speculationEnabled: enabled,
              });
              logEvent('tengu_speculation_setting_changed', {
                enabled,
              });
            },
          } satisfies Setting,
        ]
      : []),
    ...(isFileCheckpointingAvailable
      ? [
          {
            id: 'checkpoints',
            label: 'Rewind code (checkpoints)',
            value: globalConfig.fileCheckpointingEnabled,
            type: 'boolean' as const,
            onChange(enabled: boolean) {
              const res = B('fileCheckpointingEnabled', enabled);
              if (res.error) return { error: res.error };
              setSettingsData(prev => ({ ...prev, fileCheckpointingEnabled: enabled }));
              setGlobalConfig({
                ...globalConfig,
                fileCheckpointingEnabled: enabled,
              });
              logEvent('tengu_file_history_snapshots_setting_changed', {
                enabled: enabled,
              });
            },
          } satisfies Setting,
        ]
      : []),
    // Official 2.1.331: orgMemoryRead & orgMemoryWrites (@335512000)
    ...(showOrgMemoryRead
      ? [
          {
            id: 'orgMemoryRead',
            label: 'Synced project memory (this directory; applies next session)',
            value: projectConfig.orgMemoryRead ?? true,
            type: 'boolean' as const,
            onChange(enabled: boolean) {
              const hadWrites = getCurrentProjectConfig().orgMemoryWrites === true;
              saveCurrentProjectConfig(prev =>
                enabled
                  ? { ...prev, orgMemoryRead: undefined }
                  : { ...prev, orgMemoryRead: false, orgMemoryWrites: undefined, orgMemoryWritesAccount: undefined },
              );
              if (!enabled && hadWrites) {
                logEvent('tengu_org_memory_writes_setting_changed', { enabled: false });
              }
              logEvent('tengu_org_memory_read_setting_changed', { enabled });
              setGlobalConfig({ ...globalConfig });
            },
          } satisfies Setting,
        ]
      : []),
    ...(showOrgMemoryWrites
      ? [
          {
            id: 'orgMemoryWrites',
            label:
              projectConfig.orgMemoryRead === false
                ? 'Synced project memory writes (enable reads first)'
                : 'Synced project memory writes (this directory; applies next session)',
            value: isOrgMemoryWritesActive(),
            canWithdraw: () => getCurrentProjectConfig().orgMemoryWrites === true,
            consentGated: true,
            type: 'boolean' as const,
            onChange(enabled: boolean) {
              const withdrawStale =
                enabled && !isOrgMemoryWritesActive() && getCurrentProjectConfig().orgMemoryWrites === true;
              const next = withdrawStale ? false : enabled;
              if (next && getCurrentProjectConfig().orgMemoryRead === false) {
                return { error: new ConfigSettingRefusalError('Enable synced project memory reads first') };
              }
              const accountKey = getOrgMemoryAccountKey();
              if (next && accountKey === null) {
                return {
                  error: new ConfigSettingRefusalError(
                    'Sign in to your claude.ai account to enable synced project memory writes',
                  ),
                };
              }
              saveCurrentProjectConfig(prev => ({
                ...prev,
                orgMemoryWrites: next,
                orgMemoryWritesAccount: next ? (accountKey ?? undefined) : undefined,
              }));
              logEvent('tengu_org_memory_writes_setting_changed', { enabled: next });
              setGlobalConfig({ ...globalConfig });
            },
          } satisfies Setting,
        ]
      : []),
    {
      id: 'verbose',
      label: mapleSundial ? 'Verbose' : 'Verbose output',
      value: verbose,
      type: 'boolean',
      onChange: onChangeVerbose,
    },
    {
      id: 'progressBar',
      label: 'Terminal progress bar',
      value: globalConfig.terminalProgressBarEnabled,
      type: 'boolean' as const,
      onChange(terminalProgressBarEnabled: boolean) {
        const res = B('terminalProgressBarEnabled', terminalProgressBarEnabled);
        if (res.error) return { error: res.error };
        setSettingsData(prev => ({ ...prev, terminalProgressBarEnabled }));
        setGlobalConfig({ ...globalConfig, terminalProgressBarEnabled });
        logEvent('tengu_terminal_progress_bar_setting_changed', {
          enabled: terminalProgressBarEnabled,
        });
      },
    },
    ...(getFeatureValue_CACHED_MAY_BE_STALE('tengu_terminal_sidebar', false)
      ? [
          {
            id: 'showStatusInTerminalTab',
            label: 'Show status in terminal tab',
            value: globalConfig.showStatusInTerminalTab ?? false,
            type: 'boolean' as const,
            onChange(showStatusInTerminalTab: boolean) {
              W(current => ({
                ...current,
                showStatusInTerminalTab,
              }));
              setGlobalConfig({
                ...getEffectiveGlobalConfig(),
                showStatusInTerminalTab,
              });
              logEvent('tengu_terminal_tab_status_setting_changed', {
                enabled: showStatusInTerminalTab,
              });
            },
          } satisfies Setting,
        ]
      : []),
    {
      id: 'turnDuration',
      label: 'Show turn duration',
      value: globalConfig.showTurnDuration,
      type: 'boolean' as const,
      onChange(showTurnDuration: boolean) {
        const res = B('showTurnDuration', showTurnDuration);
        if (res.error) return { error: res.error };
        setSettingsData(prev => ({ ...prev, showTurnDuration }));
        setGlobalConfig({ ...globalConfig, showTurnDuration });
        logEvent('tengu_show_turn_duration_setting_changed', {
          enabled: showTurnDuration,
        });
      },
    },
    // Official 2.1.331 `e6t()` / `/config` — tengu_sepia_moth. Default true.
    ...(getFeatureValue_CACHED_MAY_BE_STALE('tengu_sepia_moth', false)
      ? [
          {
            id: 'precomputeCompactionEnabled',
            label: 'Precompute compaction',
            value: settingsData?.precomputeCompactionEnabled ?? true,
            type: 'boolean' as const,
            onChange(precomputeCompactionEnabled: boolean) {
              const res = F({ precomputeCompactionEnabled });
              if (res.error) return { error: res.error };
              setSettingsData(prev => ({
                ...prev,
                precomputeCompactionEnabled,
              }));
              logEvent('tengu_precompute_compaction_setting_changed', {
                enabled: precomputeCompactionEnabled,
              });
            },
          } satisfies Setting,
        ]
      : []),
    // densable timestamps /config — tengu_silk_hinge. Persist B + AppState.
    ...(getFeatureValue_CACHED_MAY_BE_STALE('tengu_silk_hinge', false)
      ? [
          {
            id: 'timestamps',
            label: 'Show message timestamps',
            value: settingsData?.showMessageTimestamps ?? globalConfig.showMessageTimestamps ?? false,
            type: 'boolean' as const,
            onChange(showMessageTimestamps: boolean) {
              const res = B('showMessageTimestamps', showMessageTimestamps);
              if (res.error) return { error: res.error };
              setSettingsData(prev => ({ ...prev, showMessageTimestamps }));
              setGlobalConfig({ ...globalConfig, showMessageTimestamps });
              setAppState(prev => ({ ...prev, showMessageTimestamps }));
              logEvent('tengu_show_message_timestamps_setting_changed', {
                enabled: showMessageTimestamps,
              });
            },
          } satisfies Setting,
        ]
      : []),
    {
      id: 'timeFormat',
      label: 'Time format',
      value: String(settingsData?.timeFormat ?? 'auto'),
      options: [...TIME_FORMAT_PRESETS],
      type: 'enum' as const,
      pickToCommit: true,
      onChange(timeFormat: string) {
        const preset = TIME_FORMAT_PRESETS.find(p => p === timeFormat);
        if (!preset) return;
        const res = F({ timeFormat: preset });
        if (res.error) return { error: res.error };
        setSettingsData(prev => ({ ...prev, timeFormat: preset }));
        logEvent('tengu_time_format_setting_changed', {
          value: preset as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        });
      },
    } satisfies Setting,
  ];
}

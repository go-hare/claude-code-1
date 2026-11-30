import { feature } from 'bun:bundle'
import { DEFAULT_OUTPUT_STYLE_NAME } from 'src/constants/outputStyles.js'
import { sortConfigCatalog } from 'src/utils/configCatalog.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { clearRefusalFallbackModelLatch } from '../../../bootstrap/state.js'
import type { LocalJSXCommandContext } from '../../../commands.js'
import { ConfigSettingRefusalError } from '../../../commands/config/configShorthand.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../../services/analytics/growthbook.js'
import {
  getAutoUpdaterDisabledReason,
  getEffectiveGlobalConfig,
  type GlobalConfig,
  type OutputStyle,
  saveGlobalConfig,
  saveUserIntentSetting,
} from '../../../utils/config.js'
import { isBilledAsExtraUsage } from '../../../utils/extraUsage.js'
import {
  applyFastModeOnModelSwitch,
  clearFastModeCooldown,
  isFastModeEnabled,
  resolveFastModeAfterModelSwitch,
} from '../../../utils/fastMode.js'
import { hasAccessToIDEExtensionDiffFeature } from '../../../utils/ide.js'
import { isOpus1mMergeEnabled } from '../../../utils/model/model.js'
import { isModelAllowed } from '../../../utils/model/modelAllowlist.js'
import { permissionModeFromString } from '../../../utils/permissions/PermissionMode.js'
import {
  getAutoModeEnabledState,
  hasAutoModeOptInAnySource,
} from '../../../utils/permissions/permissionSetup.js'
import { saveSessionModel } from '../../../utils/sessionStorage.js'
import {
  getInitialSettings,
  updateSettingsForSource,
} from '../../../utils/settings/settings.js'
import type { SettingsJson } from '../../../utils/settings/types.js'
import type { ThemeSetting } from '../../../utils/theme.js'
import { getThemeSetting } from '../../../utils/themeSetting.js'
import {
  buildAgentsFieldRows,
  buildBehaviorAndIntegrationsRows,
} from './catalogBehaviorAndIntegrationsRows.js'
import { buildSessionAndModelRows } from './catalogSessionAndModelRows.js'
import type { ConfigContextOverrides, ConfigHkeBag, Setting } from './types.js'

/**
 * densable hKe — pure catalog of /config rows from a bag. Plugin rows are
 * concatenated by we() (gold V1n), not here.
 */
export function hKe(n: ConfigHkeBag): {
  settings: Setting[]
  dialogFieldRows: Setting[]
} {
  const agentsState = buildAgentsFieldRows(n)
  return {
    dialogFieldRows: agentsState.agentsFieldRows,
    settings: sortConfigCatalog([
      ...buildSessionAndModelRows(n),
      ...buildBehaviorAndIntegrationsRows(n, agentsState),
    ]) as Setting[],
  }
}

/**
 * densable ce — bag for hKe from a /config command context (no panel React
 * setters). Gold `shouldShowExternalIncludesToggle: !1`.
 */
export function ceFromCommandContext(
  context: LocalJSXCommandContext,
  overrides: ConfigContextOverrides = {},
): ConfigHkeBag {
  const r = context.getAppState()
  const settingsData = getInitialSettings()
  const globalConfig = getEffectiveGlobalConfig()
  const noopSetSettings: ConfigHkeBag['setSettingsData'] = () => {}
  const noopSetChanges: ConfigHkeBag['setChanges'] = () => {}
  function F(patch: SettingsJson) {
    return updateSettingsForSource(
      'userSettings',
      patch,
      undefined,
      context.storageV5,
    )
  }
  function B<K extends keyof SettingsJson>(key: K, value: SettingsJson[K]) {
    return updateSettingsForSource(
      'userSettings',
      { [key]: value } as SettingsJson,
      undefined,
      context.storageV5,
    )
  }
  function W(updater: (current: GlobalConfig) => GlobalConfig) {
    saveGlobalConfig(updater)
  }
  /* eslint-disable @typescript-eslint/no-require-imports */
  const showDefaultViewPicker =
    feature('KAIROS') || feature('KAIROS_BRIEF')
      ? (
          require('src/tools/BriefTool/BriefTool.js') as typeof import('src/tools/BriefTool/BriefTool.js')
        ).isBriefEntitled()
      : false
  /* eslint-enable @typescript-eslint/no-require-imports */
  return {
    globalConfig,
    // densable `w` — live snapshot only. Persist is W2/`B` (userSettings).
    setGlobalConfig: () => {},
    settingsData,
    setSettingsData: noopSetSettings,
    verbose: r.verbose,
    thinkingEnabled: r.thinkingEnabled,
    isFastMode: isFastModeEnabled() ? r.fastMode : false,
    promptSuggestionEnabled: r.promptSuggestionEnabled,
    mainLoopModel: r.mainLoopModel,
    currentOutputStyle: (settingsData?.outputStyle ||
      DEFAULT_OUTPUT_STYLE_NAME) as OutputStyle,
    currentLanguage: settingsData?.language,
    themeSetting: getThemeSetting(),
    storageV5: context.storageV5,
    isConnectedToIde: hasAccessToIDEExtensionDiffFeature(
      context.options?.mcpClients ?? [],
    ),
    isFileCheckpointingAvailable: !isEnvTruthy(
      process.env.CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING,
    ),
    shouldShowExternalIncludesToggle: false,
    autoUpdaterDisabledReason: getAutoUpdaterDisabledReason(),
    showDefaultViewPicker,
    showAutoInDefaultModePicker: feature('TRANSCRIPT_CLASSIFIER')
      ? hasAutoModeOptInAnySource() || getAutoModeEnabledState() === 'enabled'
      : false,
    currentDefaultPermissionMode: permissionModeFromString(
      settingsData?.permissions?.defaultMode ?? 'default',
    ),
    mapleSundial: getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_maple_sundial',
      false,
    ),
    remoteToolServingOn:
      overrides.remoteToolServingOn ??
      isEnvTruthy(process.env.CLAUDE_CODE_REMOTE_TOOL_SERVING),
    alwaysDeliver: overrides.alwaysDeliver,
    terminalOverride: overrides.terminalOverride,
    setTheme:
      overrides.setTheme ??
      ((setting: ThemeSetting) => {
        const res = saveUserIntentSetting('theme', setting, context.storageV5)
        return res.error ? { error: res.error } : undefined
      }),
    F,
    B,
    W,
    setAppState: context.setAppState,
    setChanges: noopSetChanges,
    onChangeMainModelConfig(value) {
      if (value !== null && !isModelAllowed(value)) {
        return {
          error: new ConfigSettingRefusalError(
            `Model "${value}" is not allowed by your settings`,
          ),
        }
      }
      clearRefusalFallbackModelLatch('model_pick')
      if (isFastModeEnabled()) clearFastModeCooldown()
      let fastSuffix = ''
      context.setAppState(prev => {
        const prevFast = !!prev.fastMode
        const nextFast = resolveFastModeAfterModelSwitch(value, prev.fastMode)
        const billed = isBilledAsExtraUsage(
          value,
          nextFast,
          isOpus1mMergeEnabled(),
        )
        const { nextFastMode, suffix } = applyFastModeOnModelSwitch(
          value,
          prev.fastMode,
          {
            billedAsExtraUsage: billed,
          },
        )
        fastSuffix = suffix
        return {
          ...prev,
          mainLoopModel: value,
          mainLoopModelForSession: null,
          ...(nextFastMode !== prevFast ? { fastMode: nextFastMode } : null),
        }
      })
      saveSessionModel(value)
      const res = F({ model: value ?? undefined })
      if (res.error) {
        return {
          error: res.error,
          ...(fastSuffix ? { messageSuffix: fastSuffix } : {}),
        }
      }
      return fastSuffix ? { messageSuffix: fastSuffix } : undefined
    },
    onChangeVerbose(value) {
      const res = B('verbose', value)
      if (res.error) return { error: res.error }
      context.setAppState(prev => ({ ...prev, verbose: value }))
      return undefined
    },
  }
}

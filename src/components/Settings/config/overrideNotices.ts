import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../../services/analytics/growthbook.js'
import { getPolicyDenyKind } from '../../../services/policyLimits/index.js'
import { env } from '../../../utils/env.js'
import { isEnvTruthy } from '../../../utils/envUtils.js'
import { getPlatform } from '../../../utils/platform.js'
import { isScreenReaderModeEnabled } from '../../../utils/screenReaderGate.js'
import {
  getSettingSourceDisplayNameCapitalized,
  isSettingSourceEnabled,
  SETTING_SOURCES,
  type SettingSource,
} from '../../../utils/settings/constants.js'
import {
  getInitialSettings,
  getSettingsForSource,
  projectSettingsAliasesUserSettings,
} from '../../../utils/settings/settings.js'
import type { SettingsJson } from '../../../utils/settings/types.js'

export function isIdleCompactionRowVisible(): boolean {
  for (const source of [
    'flagSettings',
    'policySettings',
    'localSettings',
    'projectSettings',
  ] as const) {
    if (
      isSettingSourceEnabled(source) &&
      getSettingsForSource(source)?.idleCompaction !== undefined
    ) {
      return false
    }
  }
  return isSettingSourceEnabled('userSettings')
}

/**
 * densable `rDa` — hide /config row when the key is set by a non-user source
 * (policy/flag). User-only overrides remain editable.
 */
export function isConfigSettingManagedOutsideUser(
  key: keyof SettingsJson,
): boolean {
  for (const source of ['policySettings', 'flagSettings'] as const) {
    if (!isSettingSourceEnabled(source)) continue
    if (getSettingsForSource(source)?.[key] !== undefined) return true
  }
  return false
}

/**
 * densable 2.1.248 `Po()` / `crossSessionInboxRowVisible`.
 * Same-machine inbox row: env defined → Me/isEnvTruthy; GB default ON.
 */
export function isCrossSessionInboxConfigRowVisible(): boolean {
  const e = process.env.CLAUDE_CODE_HARBOR_KITE
  if (e !== undefined) return isEnvTruthy(e)
  if (
    getPlatform() === 'windows' &&
    !getFeatureValue_CACHED_MAY_BE_STALE('tengu_harbor_kite_win', true)
  ) {
    return false
  }
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_harbor_kite', true)
}

/**
 * Map `/config` UI row IDs to their underlying `SettingsJson` key so `/config`
 * can display an override note when a higher-precedence source overrides a row.
 */
const CONFIG_ROW_ID_TO_SETTINGS_KEY: Record<string, keyof SettingsJson> = {
  agentPushNotifEnabled: 'agentPushNotifEnabled',
  autoCompact: 'autoCompactEnabled',
  autoScroll: 'autoScrollEnabled',
  autoUpdatesChannel: 'autoUpdatesChannel',
  checkpoints: 'fileCheckpointingEnabled',
  clawdFileProgress: 'clawdFileProgressEnabled',
  editor: 'editorMode',
  inputNeededNotifEnabled: 'inputNeededNotifEnabled',
  language: 'language',
  model: 'model',
  notifChannel: 'preferredNotifChannel',
  showNotificationPreviews: 'showNotificationPreviews',
  outputStyle: 'outputStyle',
  permissionMode: 'permissions',
  precomputeCompactionEnabled: 'precomputeCompactionEnabled',
  progressBar: 'terminalProgressBarEnabled',
  promptSuggestionEnabled: 'promptSuggestionEnabled',
  recap: 'awaySummaryEnabled',
  reduceMotion: 'prefersReducedMotion',
  remoteMessageReceipts: 'remoteMessageReceipts',
  switchModelsOnFlag: 'switchModelsOnFlag',
  teammateMode: 'teammateMode',
  theme: 'theme',
  thinking: 'alwaysThinkingEnabled',
  timeFormat: 'timeFormat',
  timestamps: 'showMessageTimestamps',
  tips: 'spinnerTipsEnabled',
  turnDuration: 'showTurnDuration',
  verbose: 'verbose',
  workflowKeywordTriggerEnabled: 'workflowKeywordTriggerEnabled',
}

/**
 * Official 2.1.331 `Pe` / `P` (@335499280, @335520900): target write scope for
 * rows that write to or sync `localSettings` so they only warn about sources
 * strictly above `localSettings` (no self-override warning for `outputStyle`).
 */
const CONFIG_ROW_TARGET_SOURCE: Partial<Record<string, SettingSource>> = {
  outputStyle: 'localSettings',
  reduceMotion: 'localSettings',
  tips: 'localSettings',
}

/**
 * Official 2.1.331 `Pe(key, targetSource = 'userSettings')`: find the
 * highest-precedence enabled source strictly above `targetSource` that sets `key`.
 */
function getHigherPrecedenceSettingSource(
  key: keyof SettingsJson,
  targetSource: SettingSource = 'userSettings',
): SettingSource | undefined {
  const targetIdx = SETTING_SOURCES.indexOf(targetSource)
  const higherSources = SETTING_SOURCES.slice(targetIdx + 1).reverse()
  const hasUserSettings = isSettingSourceEnabled('userSettings')
  for (const source of higherSources) {
    if (!isSettingSourceEnabled(source)) continue
    if (
      source === 'projectSettings' &&
      hasUserSettings &&
      projectSettingsAliasesUserSettings()
    ) {
      continue
    }
    const settings = getSettingsForSource(source)
    if (!settings) continue
    if (key === 'permissions') {
      if (settings.permissions?.defaultMode !== undefined) return source
      continue
    }
    if (settings[key] !== undefined) {
      return source
    }
  }
  return undefined
}

/**
 * Official 2.1.331 `P(rowId, targetSource)` (@335499280): human-readable note
 * explaining when a higher-precedence settings source overrides what `/config` saves.
 */
export function getConfigOverrideNotice(
  rowIdOrKey: string,
  targetSource?: SettingSource,
): string | undefined {
  const effectiveTarget =
    targetSource ?? CONFIG_ROW_TARGET_SOURCE[rowIdOrKey] ?? 'userSettings'
  const settingsKey = (CONFIG_ROW_ID_TO_SETTINGS_KEY[rowIdOrKey] ??
    rowIdOrKey) as keyof SettingsJson
  const source = getHigherPrecedenceSettingSource(settingsKey, effectiveTarget)
  return source
    ? `${getSettingSourceDisplayNameCapitalized(source)} override what you save here`
    : undefined
}

/**
 * Official 2.1.331 `kpn()` / `vo()` (@335502980) — Remote Control org-policy lock.
 */
export function getRemoteControlLockInfo(): {
  reason: string
  source: 'managed' | 'policy'
} | null {
  if (getInitialSettings().disableRemoteControl === true) {
    return {
      reason:
        "Remote Control is disabled by your organization's policy (managed setting `disableRemoteControl`).",
      source: 'managed',
    }
  }
  if (getPolicyDenyKind('allow_remote_control') === 'org_denied') {
    return {
      reason: "Remote Control is disabled by your organization's policy.",
      source: 'policy',
    }
  }
  return null
}

export function getClawdFileProgressNotice(
  settingsData: SettingsJson | undefined,
): string | undefined {
  if (isScreenReaderModeEnabled())
    return "Clawd doesn't show in screen reader mode"
  if (settingsData?.prefersReducedMotion === true)
    return "Clawd doesn't show while Reduce motion is on"
  return undefined
}

export function isClawdFileProgressRowVisible(
  terminal: string | null = env.terminal,
): boolean {
  if (!isSettingSourceEnabled('userSettings')) return false
  if (
    getHigherPrecedenceSettingSource('clawdFileProgressEnabled') !== undefined
  )
    return false
  if (terminal === 'Apple_Terminal') return false
  const piped = getFeatureValue_CACHED_MAY_BE_STALE('tengu_piped_planet', false)
  const steady =
    !isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_steady_quail', false)
  return piped || steady
}

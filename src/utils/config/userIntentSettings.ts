import { feature } from 'bun:bundle'
import * as ccrAutoConnectModule from '../../bridge/bridgeEnabled.js'
import { EDITOR_MODES, NOTIFICATION_CHANNELS } from '../configConstants.js'
import { logForDebugging } from '../debug.js'
import { getRegisteredPinnedStorageV5 } from '../disklessGuards.js'
import {
  getEnabledSettingSources,
  type SettingSource,
} from '../settings/constants.js'
import * as settingsModule from '../settings/settings.js'
import type { SettingsJson } from '../settings/types.js'
import type { ThemeSetting } from '../theme.js'
import { DEFAULT_GLOBAL_CONFIG, type GlobalConfig } from './schema.js'
import { getGlobalConfig, saveGlobalConfig } from './storage.js'

/**
 * densable `sp("autoScrollEnabled", !0)` merge: settings ?? global ?? true.
 * Dual-written from Config UI (settings + GlobalConfig).
 */
export function resolveAutoScrollEnabled(
  fromSettings: boolean | undefined,
  fromGlobal: boolean | undefined,
): boolean {
  if (fromSettings === false) return false
  if (fromSettings === true) return true
  return fromGlobal ?? true
}

export function getAutoScrollEnabled(): boolean {
  let fromSettings: boolean | undefined
  try {
    fromSettings = settingsModule.getInitialSettings().autoScrollEnabled
  } catch {
    // settings unavailable (startup / cycle) — fall through to global
  }
  return resolveAutoScrollEnabled(
    fromSettings,
    getGlobalConfig().autoScrollEnabled,
  )
}

/**
 * Official 2.1.331 `XJe` (@309340462) — user-intent settings migrated from
 * `~/.claude.json` to `~/.claude/settings.json`.
 */
export const USER_INTENT_SETTING_KEYS = [
  'theme',
  'editorMode',
  'verbose',
  'preferredNotifChannel',
  'autoCompactEnabled',
  'autoScrollEnabled',
  'fileCheckpointingEnabled',
  'showTurnDuration',
  'showMessageTimestamps',
  'terminalProgressBarEnabled',
  'todoFeatureEnabled',
  'teammateMode',
  'remoteControlAtStartup',
  'autoUploadSessions',
  'inputNeededNotifEnabled',
  'agentPushNotifEnabled',
] as const

type UserIntentSettingKey = (typeof USER_INTENT_SETTING_KEYS)[number]

type UserIntentSettingSource = SettingSource | 'legacyGlobalConfig' | 'default'

const VALID_TEAMMATE_MODES = new Set([
  'auto',
  'tmux',
  'iterm2',
  'windows-terminal',
  'in-process',
])

function parseLegacyUserIntentValue<K extends UserIntentSettingKey>(
  key: K,
  raw: unknown,
): NonNullable<SettingsJson[K]> | undefined {
  if (raw === undefined) return undefined
  switch (key) {
    case 'theme':
      return typeof raw === 'string' && raw.length > 0
        ? (raw as NonNullable<SettingsJson[K]>)
        : undefined
    case 'editorMode':
      return typeof raw === 'string' &&
        (EDITOR_MODES as readonly string[]).includes(raw)
        ? (raw as NonNullable<SettingsJson[K]>)
        : undefined
    case 'preferredNotifChannel':
      return typeof raw === 'string' &&
        (NOTIFICATION_CHANNELS as readonly string[]).includes(raw)
        ? (raw as NonNullable<SettingsJson[K]>)
        : undefined
    case 'teammateMode':
      return typeof raw === 'string' && VALID_TEAMMATE_MODES.has(raw)
        ? (raw as NonNullable<SettingsJson[K]>)
        : undefined
    default:
      return typeof raw === 'boolean'
        ? (raw as NonNullable<SettingsJson[K]>)
        : undefined
  }
}

/**
 * Official 2.1.331 `El(key, defaultValue)` (@309340462):
 * Read merged settings sources (highest precedence wins; skips projectSettings
 * when it aliases userSettings), fall back to legacy `~/.claude.json` only
 * when set to a valid non-default value, otherwise return `defaultValue`.
 */
export function resolveUserIntentSetting<K extends UserIntentSettingKey, D>(
  key: K,
  defaultValue: D,
): {
  value: NonNullable<SettingsJson[K]> | D
  source: UserIntentSettingSource
} {
  try {
    const { getSettingsForSource, projectSettingsAliasesUserSettings } =
      settingsModule
    const sources = getEnabledSettingSources()
    const hasUserSettings = sources.includes('userSettings')
    for (let i = sources.length - 1; i >= 0; i--) {
      const source = sources[i]!
      if (
        source === 'projectSettings' &&
        hasUserSettings &&
        projectSettingsAliasesUserSettings()
      ) {
        continue
      }
      const val = getSettingsForSource(source)?.[key]
      if (val !== undefined) {
        return {
          value: val as NonNullable<SettingsJson[K]>,
          source,
        }
      }
    }
  } catch {
    // Settings unavailable during early startup — fall through to legacy config.
  }

  const legacyRaw = getGlobalConfig()[key]
  if (legacyRaw !== undefined && legacyRaw !== DEFAULT_GLOBAL_CONFIG[key]) {
    const parsed = parseLegacyUserIntentValue(key, legacyRaw)
    if (parsed !== undefined) {
      return { value: parsed, source: 'legacyGlobalConfig' }
    }
  }

  return { value: defaultValue, source: 'default' }
}

/**
 * Official 2.1.331 `cue(key, value, storageV5)` (@309341251):
 * Persist a user-intent setting to `userSettings` (`~/.claude/settings.json`),
 * routing through `storageV5` when injected/pinned or diskless. On explicit
 * reset (`value === undefined`), also clear/reset any legacy `~/.claude.json`
 * key so `resolveUserIntentSetting` does not resurrect the old legacy value.
 */
export function saveUserIntentSetting<K extends UserIntentSettingKey>(
  key: K,
  value: SettingsJson[K],
  storageV5?: unknown,
): { error: Error | null } {
  const effectiveStorageV5 = storageV5 ?? getRegisteredPinnedStorageV5()
  const result = settingsModule.updateSettingsForSource(
    'userSettings',
    { [key]: value } as SettingsJson,
    undefined,
    effectiveStorageV5,
  )
  if (value === undefined && result.error === null) {
    const currentLegacy = getGlobalConfig()[key]
    if (
      currentLegacy !== undefined &&
      currentLegacy !== DEFAULT_GLOBAL_CONFIG[key]
    ) {
      saveGlobalConfig(current => {
        const next: GlobalConfig = { ...current }
        ;(next as Record<string, unknown>)[key] = DEFAULT_GLOBAL_CONFIG[key]
        return next
      }, effectiveStorageV5)
    }
  }
  return result
}

/**
 * Official 2.1.331 `kOt()` (@307705805) — effective `remoteControlAtStartup`
 * without applying the CCR auto-connect platform fallback (returns `undefined`
 * when unset so `/config remoteControl` displays `'default'`).
 */
function getEffectiveRemoteControlAtStartupSetting(): boolean | undefined {
  const {
    getSettingsForSource,
    getSecuritySensitiveSetting,
    projectSettingsAliasesUserSettings,
  } = settingsModule

  const project = projectSettingsAliasesUserSettings()
    ? undefined
    : getSettingsForSource('projectSettings')?.remoteControlAtStartup
  const local = getSettingsForSource('localSettings')?.remoteControlAtStartup
  if (project === false || local === false) return false

  const fromTrusted = getSecuritySensitiveSetting('remoteControlAtStartup')[0]
  if (fromTrusted !== undefined) return fromTrusted

  const legacy = getGlobalConfig().remoteControlAtStartup
  return typeof legacy === 'boolean' ? legacy : undefined
}

/**
 * Official 2.1.331 `zdo()` (@335496256) — effective `GlobalConfig` view with
 * all 16 `USER_INTENT_SETTING_KEYS` resolved from settings first and legacy
 * `~/.claude.json` second.
 */
export function getEffectiveGlobalConfig(): GlobalConfig {
  const base = getGlobalConfig()
  return {
    ...base,
    theme: resolveUserIntentSetting('theme', DEFAULT_GLOBAL_CONFIG.theme)
      .value as ThemeSetting,
    editorMode: resolveUserIntentSetting(
      'editorMode',
      DEFAULT_GLOBAL_CONFIG.editorMode ?? 'normal',
    ).value,
    verbose: resolveUserIntentSetting('verbose', DEFAULT_GLOBAL_CONFIG.verbose)
      .value,
    preferredNotifChannel: resolveUserIntentSetting(
      'preferredNotifChannel',
      DEFAULT_GLOBAL_CONFIG.preferredNotifChannel,
    ).value,
    autoCompactEnabled: resolveUserIntentSetting(
      'autoCompactEnabled',
      DEFAULT_GLOBAL_CONFIG.autoCompactEnabled,
    ).value,
    autoScrollEnabled: resolveUserIntentSetting(
      'autoScrollEnabled',
      DEFAULT_GLOBAL_CONFIG.autoScrollEnabled,
    ).value,
    fileCheckpointingEnabled: resolveUserIntentSetting(
      'fileCheckpointingEnabled',
      DEFAULT_GLOBAL_CONFIG.fileCheckpointingEnabled,
    ).value,
    showTurnDuration: resolveUserIntentSetting(
      'showTurnDuration',
      DEFAULT_GLOBAL_CONFIG.showTurnDuration,
    ).value,
    showMessageTimestamps: resolveUserIntentSetting(
      'showMessageTimestamps',
      DEFAULT_GLOBAL_CONFIG.showMessageTimestamps ?? false,
    ).value,
    terminalProgressBarEnabled: resolveUserIntentSetting(
      'terminalProgressBarEnabled',
      DEFAULT_GLOBAL_CONFIG.terminalProgressBarEnabled,
    ).value,
    todoFeatureEnabled: resolveUserIntentSetting(
      'todoFeatureEnabled',
      DEFAULT_GLOBAL_CONFIG.todoFeatureEnabled,
    ).value,
    teammateMode: resolveUserIntentSetting('teammateMode', undefined).value,
    remoteControlAtStartup: getEffectiveRemoteControlAtStartupSetting(),
    autoUploadSessions: resolveUserIntentSetting('autoUploadSessions', false)
      .value,
    inputNeededNotifEnabled: resolveUserIntentSetting(
      'inputNeededNotifEnabled',
      false,
    ).value,
    agentPushNotifEnabled: resolveUserIntentSetting(
      'agentPushNotifEnabled',
      false,
    ).value,
  }
}

/**
 * densable X_t + rMe — effective remoteControlAtStartup.
 *
 * Precedence (X_t):
 *   1. projectSettingsAliasesUserSettings → treat project as undefined (same path as user)
 *   2. projectSettings / localSettings === false → hard disable (repo may opt out)
 *   3. security-sensitive (policy > flagSettings > userSettings) ?? GlobalConfig
 *   4. if user-scope is not true but project/local is true → log ignore (repo cannot enable)
 *   5. undefined → rMe falls through to CCR auto-connect default, else false
 */
export function getRemoteControlAtStartup(): boolean {
  const {
    getSettingsForSource,
    getSecuritySensitiveSetting,
    projectSettingsAliasesUserSettings,
  } = settingsModule

  // densable: t = projectSettingsAliasesUserSettings() ? void 0 : project?.remoteControlAtStartup
  const project = projectSettingsAliasesUserSettings()
    ? undefined
    : getSettingsForSource('projectSettings')?.remoteControlAtStartup
  const local = getSettingsForSource('localSettings')?.remoteControlAtStartup
  // densable: if (t===!1||r===!1) return !1
  if (project === false || local === false) return false

  // densable getSecuritySensitiveSetting("remoteControlAtStartup")[0] ?? Ot().remoteControlAtStartup
  // Security-sensitive: policy > flagSettings > userSettings > GlobalConfig
  const n =
    getSecuritySensitiveSetting('remoteControlAtStartup')[0] ??
    getGlobalConfig().remoteControlAtStartup

  if (n !== true && (project === true || local === true)) {
    const scope =
      project === true && local === true
        ? 'project and local'
        : project === true
          ? 'project'
          : 'local'
    logForDebugging(
      `remoteControlAtStartup: true in ${scope} settings ignored — repo-scoped settings cannot enable Remote Control; set it at user scope (/config)`,
    )
  }

  if (n !== undefined) return n

  // densable rMe: X_t undefined → CCR auto-connect default
  if (feature('CCR_AUTO_CONNECT')) {
    if (ccrAutoConnectModule.getCcrAutoConnectDefault()) return true
  }
  return false
}

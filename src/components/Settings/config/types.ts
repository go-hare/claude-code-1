import type * as React from 'react'
import type {
  CommandResultDisplay,
  LocalJSXCommandContext,
} from '../../../commands.js'
import type { ConfigSettingRefusalError } from '../../../commands/config/configShorthand.js'
import type { useSetAppState } from '../../../state/AppState.js'
import type { Message } from '../../../types/message.js'
import type {
  AutoUpdaterDisabledReason,
  GlobalConfig,
  OutputStyle,
  RemoteHomeSettingsGrantBlocker,
} from '../../../utils/config.js'
import type { PermissionMode } from '../../../utils/permissions/PermissionMode.js'
import type { SettingsJson } from '../../../utils/settings/types.js'
import type { ThemeSetting } from '../../../utils/theme.js'

export type ConfigProps = {
  onClose: (
    result?: string,
    options?: { display?: CommandResultDisplay },
  ) => void
  context: LocalJSXCommandContext
  setTabsHidden: (hidden: boolean) => void
  onIsSearchModeChange?: (inSearchMode: boolean) => void
  contentHeight?: number
}

type SettingBase =
  | {
      id: string
      label: string
    }
  | {
      id: string
      label: React.ReactNode
      searchText: string
    }

export type ConfigSettingLock = {
  reason?: string
  source?: string
  reasonShipsOffBox?: boolean
  writableWhileLocked?: string[]
}

export type ConfigSettingChange = {
  error?: Error | null
  messageSuffix?: string
}

export function asConfigSettingChange(
  value: unknown,
): ConfigSettingChange | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  if (!('error' in value) && !('messageSuffix' in value)) return undefined
  return value as ConfigSettingChange
}

type SettingProvidedMeta = {
  plugin: string
  pluginId: string
  description: string
  kind: 'boolean' | 'choice' | 'number' | 'text'
}

export type Setting =
  | (SettingBase & {
      value: boolean
      // DualInk-off: gold minified onChange is untyped. `void | Promise` trips
      // biome noConfusingVoidType; void-returning rows stay assignable.
      onChange(value: boolean): unknown
      type: 'boolean'
      // densable row flag; panel does not consume it (CLI key=value host does).
      consentGated?: boolean
      canWithdraw?: () => boolean
      lock?: ConfigSettingLock
      notice?: string
      provided?: SettingProvidedMeta
      // densable grantBlocker — DualInk-off list shows qAr copy instead of onChange(true).
      grantBlocker?: RemoteHomeSettingsGrantBlocker
    })
  | (SettingBase & {
      value: string
      options: string[]
      onChange(value: string): unknown
      type: 'enum'
      // densable: pickToCommit opens EnumPicker (crossSessionInbound + IRn string+options).
      pickToCommit?: boolean
      // Official 2.1.334 #421: custom display label per enum option and optional picker note.
      optionLabel?: (option: string) => string
      pickerNote?: string
      // densable: coerce for /config key=value host (panel does not consume it).
      coerce?(raw: string): string | undefined
      // densable row flag; panel does not consume it (CLI key=value host does).
      consentGated?: boolean
      canWithdraw?: () => boolean
      lock?: ConfigSettingLock
      notice?: string
      provided?: SettingProvidedMeta
      /** Official 2.1.321 (#1856): value is derived default (not explicitly persisted in settings). */
      isDefaultValue?: boolean
    })
  | (SettingBase & {
      // For enums that are set by a custom component, we don't need to pass options,
      // but we still need a value to display in the top-level config menu
      value: string
      options?: string[]
      optionsHint?: string
      onChange(value: string): unknown
      type: 'managedEnum'
      coerce?(raw: string): string | undefined
      consentGated?: boolean
      canWithdraw?: () => boolean
      lock?: ConfigSettingLock
      notice?: string
      provided?: SettingProvidedMeta
      /** Official 2.1.321 (#1856): value is derived default (not explicitly persisted in settings). */
      isDefaultValue?: boolean
    })

export type SaveAutoUpdatesChannelHookResult =
  | { kind: 'saved'; saved: 'latest' | 'stable' }
  | { kind: 'refused'; reason?: string }

export type TouchedConfigEntry = {
  id: string
  asked?: string
  before?: string
}

export type FastModePreModelSwitchCheckResult =
  | { allowed: true; targetModel?: string; messageSuffix: string }
  | { allowed: false; stale?: boolean; error?: ConfigSettingRefusalError }

export type RemoteHomeSettingsDialogResult =
  | 'forward'
  | 'keep_local'
  | 'not_now'
  | 'not_saved'
  | 'not_stored'

export type ConfigHookOrigin = { kind: 'composer' } | { kind: 'bridge' }

export type ConfigDescribeOverride = {
  label: string
  hidden: boolean
}

/** densable IRn `je` — plugin /config rows cannot be written over Remote Control. */
export const PLUGIN_CONFIG_REMOTE_REFUSAL =
  "a plugin's settings can't be changed over Remote Control or from a relayed message — open /config in the session itself"

/**
 * Official 2.1.327 (#395) `gUe` / `iUt`: warning shown under the prompt when a
 * settings change from `/config` (or similar commands) fails to save to disk.
 */
export const SETTINGS_SAVE_FAILED_NOTIFICATION_KEY = 'setting-not-saved'
export const SETTINGS_SAVE_FAILED_MESSAGE =
  "a settings change wasn't saved · check that your settings files are valid and writable"

export const UNATTENDED_SERVING_LABELS = {
  accepted: 'Allowed',
  declined: 'Not allowed',
  unset: 'Not asked yet',
} as const

export type UnattendedServingChoice = keyof typeof UNATTENDED_SERVING_LABELS

export const ALWAYS_DELIVER_LABELS = {
  off: 'off',
  mine: 'from your sessions on this computer',
  anyone: 'from anyone',
} as const

export type AlwaysDeliverBinding = {
  current: 'mine' | 'anyone' | 'paused' | undefined
  sessionClass: 'bypass' | 'prompting'
  set: (
    next:
      | { scope: 'mine' | 'anyone'; madeIn: 'bypass' | 'prompting' }
      | undefined,
  ) => void
}

export const NOTIF_CHANNEL_OPTIONS: ReadonlyArray<
  GlobalConfig['preferredNotifChannel']
> = [
  'auto',
  'iterm2',
  'terminal_bell',
  'iterm2_with_bell',
  'kitty',
  'ghostty',
  'notifications_disabled',
]

export type SubMenu =
  | 'Theme'
  | 'Model'
  | 'RemoteHomeSettings'
  | 'ExternalIncludes'
  | 'OutputStyle'
  | 'ChannelDowngrade'
  | 'Language'
  | 'AgentsView'
  | 'Notifications'
  | 'EnableAutoUpdates'
  | 'EnumPicker'
  | 'TextEdit'

/** densable hKe bag — snapshot the panel (or /config key=value ce()) feeds the catalog. */
export type ConfigHkeBag = {
  globalConfig: GlobalConfig
  setGlobalConfig: (next: GlobalConfig) => void
  settingsData: SettingsJson
  setSettingsData: React.Dispatch<React.SetStateAction<SettingsJson>>
  verbose: boolean
  thinkingEnabled: boolean | undefined
  isFastMode: boolean | undefined
  promptSuggestionEnabled: boolean
  mainLoopModel: string | null
  currentOutputStyle: OutputStyle
  setCurrentOutputStyle?: (style: OutputStyle) => void
  currentLanguage: string | undefined
  setCurrentLanguage?: (language: string | undefined) => void
  themeSetting: string
  storageV5: unknown
  isConnectedToIde: boolean
  isFileCheckpointingAvailable: boolean
  shouldShowExternalIncludesToggle: boolean
  autoUpdaterDisabledReason: AutoUpdaterDisabledReason | null
  showDefaultViewPicker: boolean
  showAutoInDefaultModePicker: boolean
  currentDefaultPermissionMode: PermissionMode
  mapleSundial: boolean
  remoteToolServingOn?: boolean
  alwaysDeliver?: AlwaysDeliverBinding
  terminalOverride?: string | null
  setTheme: (setting: ThemeSetting) => unknown
  F: (patch: SettingsJson) => { error: Error | null }
  B: <K extends keyof SettingsJson>(
    key: K,
    value: SettingsJson[K],
  ) => { error: Error | null }
  W: (updater: (current: GlobalConfig) => GlobalConfig) => void
  setAppState: ReturnType<typeof useSetAppState>
  setChanges: React.Dispatch<React.SetStateAction<{ [key: string]: unknown }>>
  onChangeMainModelConfig: (
    value: string | null,
    persistAsDefault?: boolean,
  ) => ConfigSettingChange | undefined
  onChangeVerbose: (value: boolean) => ConfigSettingChange | undefined
  reportSaveResult?: <T extends { error?: Error | null } | undefined>(
    result: T,
  ) => T
  messages?: Message[]
  readCurrentModel?: () => string | null
  latestFastPickRef?: React.MutableRefObject<number>
}

export type ConfigContextOverrides = {
  setTheme?: (setting: ThemeSetting) => unknown
  remoteToolServingOn?: boolean
  alwaysDeliver?: AlwaysDeliverBinding
  terminalOverride?: string | null
}

import { realpathSync } from 'fs'
import { resolve as resolvePath } from 'path'
import { normalizeLanguageForSTT } from '../../hooks/useVoice.js'
import { getShortcutDisplay } from '../../keybindings/shortcutFormat.js'
import { logEvent } from '../../services/analytics/index.js'
import type { LocalCommandCall } from '../../types/command.js'
import { isEnterpriseAdminConsoleSignIn } from '../../utils/auth.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { settingsChangeDetector } from '../../utils/settings/changeDetector.js'
import {
  getEnabledSettingSources,
  type SettingSource,
} from '../../utils/settings/constants.js'
import {
  getInitialSettings,
  getSettingsFilePathForSource,
  getSettingsForSource,
  updateSettingsForSource,
} from '../../utils/settings/settings.js'
import {
  isVoiceAvailable,
  isVoiceSettingEnabled,
  withVoiceEnabledFlag,
} from '../../voice/voiceModeEnabled.js'

const LANG_HINT_MAX_SHOWS = 2

const PROJECT_SETTING_FILE_LABELS: Partial<Record<SettingSource, string>> = {
  projectSettings: '.claude/settings.json',
  localSettings: '.claude/settings.local.json',
}

function canonicalizeSettingsPath(filePath: string): string {
  try {
    return realpathSync(filePath)
  } catch {
    return resolvePath(filePath)
  }
}

function isProjectSettingsSameFileAsUserSettings(
  getFilePath: (
    source: SettingSource,
  ) => string | undefined = getSettingsFilePathForSource,
): boolean {
  const projectPath = getFilePath('projectSettings')
  const userPath = getFilePath('userSettings')
  if (!projectPath || !userPath) return false
  return (
    canonicalizeSettingsPath(projectPath) === canonicalizeSettingsPath(userPath)
  )
}

/**
 * Official 2.1.325 (#2278) & 2.1.328 (`mDi`): check whether a higher-precedence
 * setting source (managed/policy, `--settings` flagSettings, or project
 * `.claude/settings*.json`) holds `voice.enabled` at a value that overrides
 * `userSettings`. Skips `projectSettings` when its canonicalized path points
 * to the same physical file as `userSettings`.
 */
export function findVoiceEnabledOverrideMessage(
  disabling: boolean,
  getSources: () => SettingSource[] = getEnabledSettingSources,
  readSource: (
    source: SettingSource,
  ) => ReturnType<typeof getSettingsForSource> = getSettingsForSource,
  getFilePath: (
    source: SettingSource,
  ) => string | undefined = getSettingsFilePathForSource,
): string | null {
  const sources = getSources()
  const projectAliasesUser =
    isProjectSettingsSameFileAsUserSettings(getFilePath)
  let holder: SettingSource | undefined
  let heldValue: boolean | undefined
  for (let i = sources.length - 1; i >= 0; i--) {
    const src = sources[i]!
    if (src === 'projectSettings' && projectAliasesUser) {
      continue
    }
    const s = readSource(src) as
      | { voice?: { enabled?: boolean }; voiceEnabled?: boolean }
      | null
      | undefined
    const val = s?.voice?.enabled ?? s?.voiceEnabled
    if (val !== undefined) {
      holder = src
      heldValue = val
      break
    }
  }
  if (
    holder !== undefined &&
    holder !== 'userSettings' &&
    heldValue === disabling
  ) {
    const sourceDesc =
      holder === 'policySettings'
        ? 'enterprise managed settings. Contact your organization admin to change this.'
        : holder === 'flagSettings'
          ? 'settings passed when Claude Code started. Restart Claude Code with different settings to change this.'
          : `${PROJECT_SETTING_FILE_LABELS[holder] ?? holder} in this project. Edit that file to change this.`
    return `Voice mode is turned ${heldValue ? 'on' : 'off'} by ${sourceDesc}`
  }
  return null
}

export type VoiceCommandModeArg =
  | 'hold'
  | 'tap'
  | 'on'
  | 'off'
  | 'invalid'
  | undefined

/**
 * Official 2.1.334 (`chunk-2mfpgpq2.js` `M`) + 2.1.345 (#333): parse
 * `/voice [on|hold|tap|off]` mode argument. Preserves repo-local
 * `doubao`/`anthropic` provider shortcuts separately in `call()`.
 */
export function parseVoiceModeArg(
  args: string | undefined,
): VoiceCommandModeArg {
  const normalized = args?.trim().toLowerCase() ?? ''
  if (normalized === '') return undefined
  if (
    normalized === 'on' ||
    normalized === 'hold' ||
    normalized === 'tap' ||
    normalized === 'off'
  ) {
    return normalized
  }
  return 'invalid'
}

export const call: LocalCommandCall = async args => {
  // Check kill-switch before allowing voice mode
  if (!isVoiceAvailable()) {
    return {
      type: 'text' as const,
      value: 'Voice mode is not available.',
    }
  }

  const currentSettings = getInitialSettings()
  const isCurrentlyEnabled = isVoiceSettingEnabled(currentSettings)
  const rawArg = args?.trim().toLowerCase() ?? ''
  const isProviderArg = rawArg === 'doubao' || rawArg === 'anthropic'
  const modeArg = isProviderArg ? undefined : parseVoiceModeArg(args)

  if (modeArg === 'invalid') {
    return {
      type: 'text' as const,
      value: `Unknown mode: "${args?.trim() ?? ''}". Use on, hold, tap, or off.`,
    }
  }

  // Handle provider argument when already enabled — switch backend only
  if (isCurrentlyEnabled && rawArg === 'doubao') {
    const result = updateSettingsForSource('userSettings', {
      voiceProvider: 'doubao',
    })
    if (result.error) {
      return {
        type: 'text' as const,
        value:
          'Failed to update settings. Check your settings file for syntax errors.',
      }
    }
    settingsChangeDetector.notifyChange('userSettings')
    const key = getShortcutDisplay('voice:pushToTalk', 'Chat', 'Space')
    const activeMode = currentSettings.voice?.mode === 'tap' ? 'tap' : 'hold'
    const instruction =
      activeMode === 'tap'
        ? `Tap ${key} (with input empty) to start, tap again to send.`
        : `Hold ${key} to record.`
    return {
      type: 'text' as const,
      value: `Voice mode switched to Doubao ASR. ${instruction}`,
    }
  }

  // Handle provider argument when already enabled — switch to anthropic
  if (isCurrentlyEnabled && rawArg === 'anthropic') {
    const result = updateSettingsForSource('userSettings', {
      voiceProvider: 'anthropic',
    })
    if (result.error) {
      return {
        type: 'text' as const,
        value:
          'Failed to update settings. Check your settings file for syntax errors.',
      }
    }
    settingsChangeDetector.notifyChange('userSettings')
    const key = getShortcutDisplay('voice:pushToTalk', 'Chat', 'Space')
    const activeMode = currentSettings.voice?.mode === 'tap' ? 'tap' : 'hold'
    const instruction =
      activeMode === 'tap'
        ? `Tap ${key} (with input empty) to start, tap again to send.`
        : `Hold ${key} to record.`
    return {
      type: 'text' as const,
      value: `Voice mode switched to Anthropic STT. ${instruction}`,
    }
  }

  // Official 2.1.325 (#2278) & 2.1.334 (`chunk-2mfpgpq2.js`): detect higher-precedence
  // settings holding voice.enabled.
  const wantDisable = modeArg === 'off' || (!rawArg && isCurrentlyEnabled)
  const overrideMsg = findVoiceEnabledOverrideMessage(wantDisable)
  if (overrideMsg !== null) {
    return {
      type: 'text' as const,
      value: overrideMsg,
    }
  }

  // Toggle OFF — no checks needed
  if (wantDisable) {
    const result = updateSettingsForSource('userSettings', {
      voiceEnabled: false,
      voice: withVoiceEnabledFlag(currentSettings.voice, false),
    })
    if (result.error) {
      return {
        type: 'text' as const,
        value:
          'Failed to update settings. Check your settings file for syntax errors.',
      }
    }
    settingsChangeDetector.notifyChange('userSettings')
    logEvent('tengu_voice_toggled', { enabled: false })
    return {
      type: 'text' as const,
      value: 'Turned off voice mode',
    }
  }

  // Toggle ON (or switch between hold / tap mode)
  const provider =
    rawArg === 'doubao'
      ? 'doubao'
      : rawArg === 'anthropic'
        ? 'anthropic'
        : currentSettings.voiceProvider === 'doubao'
          ? 'doubao'
          : 'anthropic'
  const nextMode: 'hold' | 'tap' =
    modeArg === 'hold' || modeArg === 'tap'
      ? modeArg
      : currentSettings.voice?.mode === 'tap'
        ? 'tap'
        : 'hold'

  // Run pre-flight checks
  const { isVoiceStreamAvailable } = await import(
    '../../services/voiceStreamSTT.js'
  )
  const { checkRecordingAvailability } = await import('../../services/voice.js')

  // Check recording availability (microphone access)
  const recording = await checkRecordingAvailability()
  if (!recording.available) {
    return {
      type: 'text' as const,
      value:
        recording.reason ?? 'Voice mode is not available in this environment.',
    }
  }

  // Check for API key (only for Anthropic backend — Doubao uses its own credentials)
  if (provider !== 'doubao' && !isVoiceStreamAvailable()) {
    // Official 2.1.336 (#154): do not suggest `/login` when signed into an
    // Enterprise Admin Console organization.
    if (isEnterpriseAdminConsoleSignIn()) {
      return {
        type: 'text' as const,
        value:
          'Voice mode is not available with your Enterprise Admin Console organization sign-in.',
      }
    }
    return {
      type: 'text' as const,
      value:
        'Voice mode requires a Claude.ai account. Please run /login to sign in.',
    }
  }

  // Check for recording tools
  const { checkVoiceDependencies, requestMicrophonePermission } = await import(
    '../../services/voice.js'
  )
  const deps = await checkVoiceDependencies()
  if (!deps.available) {
    const hint = deps.installCommand
      ? `\nInstall audio recording tools? Run: ${deps.installCommand}`
      : '\nInstall SoX manually for audio recording.'
    return {
      type: 'text' as const,
      value: `No audio recording tool found.${hint}`,
    }
  }

  // Probe mic access so the OS permission dialog fires now rather than
  // on the user's first hold-to-talk activation.
  if (!(await requestMicrophonePermission())) {
    let guidance: string
    if (process.platform === 'win32') {
      guidance = 'Settings \u2192 Privacy \u2192 Microphone'
    } else if (process.platform === 'linux') {
      guidance = "your system's audio settings"
    } else {
      guidance = 'System Settings \u2192 Privacy & Security \u2192 Microphone'
    }
    return {
      type: 'text' as const,
      value: `Microphone access is denied. To enable it, go to ${guidance}, then run /voice again.`,
    }
  }

  // All checks passed — enable voice with selected mode & provider
  const result = updateSettingsForSource('userSettings', {
    voiceEnabled: true,
    voice: {
      ...withVoiceEnabledFlag(currentSettings.voice, true),
      mode: nextMode,
    },
    ...(provider === 'doubao' ? { voiceProvider: 'doubao' } : {}),
  })
  if (result.error) {
    return {
      type: 'text' as const,
      value:
        'Failed to update settings. Check your settings file for syntax errors.',
    }
  }
  settingsChangeDetector.notifyChange('userSettings')
  logEvent('tengu_voice_toggled', {
    enabled: true,
    tap_mode: nextMode === 'tap',
  })
  const key = getShortcutDisplay('voice:pushToTalk', 'Chat', 'space')
  const instruction =
    nextMode === 'tap'
      ? `Tap ${key} (with input empty) to start, tap again to send.`
      : `Hold ${key} to record.`
  let langNote = ''
  // Doubao backend handles all languages natively — skip language hints
  if (provider !== 'doubao') {
    const stt = normalizeLanguageForSTT(currentSettings.language)
    const cfg = getGlobalConfig()
    const langChanged = cfg.voiceLangHintLastLanguage !== stt.code
    const priorCount = langChanged ? 0 : (cfg.voiceLangHintShownCount ?? 0)
    const showHint = !stt.fellBackFrom && priorCount < LANG_HINT_MAX_SHOWS
    if (stt.fellBackFrom) {
      langNote = ` "${stt.fellBackFrom}" isn't a supported dictation language; using English. Change it in /config.`
    } else if (showHint) {
      langNote = ` Dictation language: ${stt.code} (/config to change).`
    }
    if (langChanged || showHint) {
      saveGlobalConfig(prev => ({
        ...prev,
        voiceLangHintShownCount: priorCount + (showHint ? 1 : 0),
        voiceLangHintLastLanguage: stt.code,
      }))
    }
  }
  const providerNote = provider === 'doubao' ? ' (Doubao ASR)' : ''
  return {
    type: 'text' as const,
    value: `Turned on voice mode (${nextMode})${providerNote}. ${instruction}${langNote}`,
  }
}

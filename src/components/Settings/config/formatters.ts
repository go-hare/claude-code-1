import chalk from 'chalk'
import { uniq } from '../../../utils/array.js'
import { MODEL_ALIASES } from '../../../utils/model/aliases.js'
import { isFable5AvailableOnProvider } from '../../../utils/model/fablePicker.js'
import { isModelAllowed } from '../../../utils/model/modelAllowlist.js'
import { re } from '../../../utils/plugins/escapeSafeText.js'
import type { Setting, TouchedConfigEntry } from './types.js'

/**
 * Official 2.1.326 #286 (`Za`): format boolean / `'true'`/`'false'` values as
 * `on` / `off` in `/config` (preserving non-boolean plugin-provided strings).
 */
export function formatConfigOnOffValue(
  value: string | boolean,
  isPluginProvidedNonBoolean = false,
): string {
  if (typeof value === 'boolean') {
    return value ? 'on' : 'off'
  }
  if (isPluginProvidedNonBoolean) {
    return value
  }
  return value === 'true' ? 'on' : value === 'false' ? 'off' : value
}

/** densable o0t — normalize single-line display value for plugin text/number settings. */
export function formatSettingDisplayValue(setting: Setting): string {
  const s = String(setting.value)
  return setting.provided !== undefined && setting.type !== 'boolean'
    ? s.replace(/[\t\n\r]/g, ' ').trim()
    : s
}

/**
 * Official 2.1.331 `wm(...)` in Config.tsx: strip ANSI CSI/OSC/ESC sequences
 * and C0/C1/invisible control characters before echoing error text or hook
 * notices to the terminal UI.
 */
export function sanitizeConfigErrorMessage(raw: string): string {
  return re(raw).trim()
}

/**
 * Step through enum setting options in either direction (`+1` for nextValue,
 * `-1` for previousValue) with modulo wrap-around.
 */
export function cycleEnumOptionIndex(
  currentIndex: number,
  length: number,
  direction: 1 | -1,
): number {
  if (length <= 0) return 0
  if (currentIndex < 0) return direction === -1 ? length - 1 : 0
  return (currentIndex + direction + length) % length
}

/**
 * Official 2.1.331 `Qc` (@57452500) — format one changed `/config` setting
 * (core or plugin option) for the exit summary.
 */
export function formatConfigExitSummaryLine(
  setting: Setting,
  mapleSundial = false,
): string {
  const rawLabel =
    typeof setting.label === 'string'
      ? setting.label
      : 'searchText' in setting
        ? setting.searchText
        : setting.id
  const displayLabel = setting.provided
    ? `${re(rawLabel)} (${re(setting.provided.plugin)})`
    : rawLabel
  if (setting.provided && setting.type === 'managedEnum') {
    return `Changed ${displayLabel}`
  }
  const formatted =
    setting.type === 'boolean'
      ? mapleSundial
        ? setting.value
          ? 'on'
          : 'off'
        : String(setting.value)
      : formatSettingDisplayValue(setting)
  const displayValue =
    setting.provided || setting.type === 'managedEnum'
      ? re(formatted)
      : formatted
  const noticeSuffix = setting.notice
    ? ` · ${re(setting.notice.replace(/^.(?=.* override what you save here$)/, m => m.toLowerCase()))}`
    : ''
  return `Set ${displayLabel} to ${chalk.bold(displayValue)}${noticeSuffix}`
}

/**
 * Official 2.1.331 `Hd` (@57459191) — merge touched settings & plugin options
 * into the `/config` exit summary so no changed setting or plugin option is
 * silently dropped on close.
 */
export function buildConfigExitSummaryLines(
  touched: Iterable<TouchedConfigEntry>,
  settings: readonly Setting[],
  existingLines: readonly string[],
  alreadyCoveredIds: ReadonlySet<string> = new Set(['apiKey']),
  mapleSundial = false,
): string[] {
  const result = [...existingLines]
  for (const { id, asked, before } of touched) {
    if (alreadyCoveredIds.has(id)) continue
    const setting = settings.find(item => item.id === id)
    if (!setting) continue
    const currentVal = String(setting.value)
    if (
      (asked !== undefined && currentVal === asked) ||
      (before !== undefined && currentVal !== before)
    ) {
      result.push(formatConfigExitSummaryLine(setting, mapleSundial))
    }
  }
  return uniq(result)
}

/**
 * Official 2.1.331 `Lo` (@335496256) — normalize ISO language code / name for
 * `/config language=...` shorthand.
 */
const LANGUAGE_CODE_ALIASES = new Map<string, string>([
  ['jp', 'ja'],
  ['kr', 'ko'],
  ['cn', 'zh'],
  ['tw', 'zh-Hant'],
])

let cachedLanguageDisplayNames: Intl.DisplayNames | undefined

function getLanguageDisplayNames(): Intl.DisplayNames {
  if (!cachedLanguageDisplayNames) {
    cachedLanguageDisplayNames = new Intl.DisplayNames(['en'], {
      type: 'language',
    })
  }
  return cachedLanguageDisplayNames
}

export function coerceLanguageConfigInput(raw: string): string {
  const trimmed = re(raw).trim()
  if (!trimmed || trimmed.toLowerCase() === 'default') return 'default'
  if (trimmed.length <= 3) {
    const lower = trimmed.toLowerCase()
    const code = LANGUAGE_CODE_ALIASES.get(lower) ?? lower
    try {
      const display = getLanguageDisplayNames().of(code)
      if (display && display !== code) return display
    } catch {
      // fall through to title case
    }
  }
  return trimmed
    .split(/\s+/)
    .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ')
}

/**
 * Official 2.1.331 `Io()` (@335496256) — settable model aliases for `/config model=...`.
 */
export function getConfigModelOptions(): string[] {
  const showFable = isFable5AvailableOnProvider()
  return [
    'default',
    ...MODEL_ALIASES.filter(
      alias => (showFable || !alias.includes('fable')) && isModelAllowed(alias),
    ),
  ]
}

/** Official 2.1.328 `pLo` (`chunk@312293526.js:4891`) — compact notification channel label. */
export function formatShortNotifChannel(channel: string): string {
  switch (channel) {
    case 'terminal_bell':
      return 'bell'
    case 'iterm2_with_bell':
      return 'iterm2+bell'
    case 'notifications_disabled':
      return 'none'
    default:
      return channel
  }
}

export const THEME_LABELS: Record<string, string> = {
  auto: 'Auto (match terminal)',
  dark: 'Dark mode',
  light: 'Light mode',
  'dark-daltonized': 'Dark mode (colorblind-friendly)',
  'light-daltonized': 'Light mode (colorblind-friendly)',
  'dark-ansi': 'Dark mode (ANSI colors only)',
  'light-ansi': 'Light mode (ANSI colors only)',
}

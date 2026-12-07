/**
 * densable J7t / m3r / f7n / f3r focus-view residual.
 *
 * viewMode:"focus" (settings) or session briefTranscript controls the
 * brief/focus transcript surface. Session state is mirrored in module-level
 * EYc (setSessionBriefTranscript) so prompts/settings can read without AppState.
 */
import { getIsNonInteractiveSession } from '../bootstrap/state/launchOptions.js'
import {
  getFlagSettingsInline,
  setFlagSettingsInline,
} from '../bootstrap/state/settingsAndExtensions.js'
import { getGlobalConfig, saveGlobalConfig } from './config.js'
import { getBootstrapSession, RootSessionSlot } from './sessionRoot.js'
import {
  getInitialSettings,
  getSettingsForSource,
} from './settings/settings.js'
import { resetSettingsCache } from './settings/settingsCache.js'

/** densable sog — tip id suffixes cleared on focus toggle (325: ["", ":L", ":L:R"]). */
const FOCUS_MODE_TIP_SUFFIXES = ['', ':L', ':L:R'] as const

/**
 * Official 2.1.292 (#262) `hhr`, `TMi`, `CMi` — /focus tip copy for inviting
 * focus view mid-turn and showing how to switch back.
 */
export const FOCUS_TIP_INVITE =
  'Just want the answer? Run /focus now to hide the steps along the way'
export const FOCUS_TIP_ACTIVE =
  'Focus view is on and the steps are hidden. Run /focus to show them'
export const FOCUS_TIP_MAX_SHOWS = 10

/**
 * densable J7t-shaped predicate for settings + session seed:
 * - viewMode set → only "focus" is active
 * - else → Boolean(briefTranscript)
 */
export function isFocusViewActive(
  viewMode: string | undefined | null,
  briefTranscript: boolean | undefined | null,
): boolean {
  if (viewMode) return viewMode === 'focus'
  return Boolean(briefTranscript)
}

/**
 * densable main residual:
 *   B = a.verbose ?? (q ? q === "verbose" : j ? false : config.verbose)
 */
export function resolveVerboseFromViewMode(opts: {
  cliVerbose: boolean | undefined
  viewMode: string | undefined | null
  briefTranscript: boolean | undefined | null
  configVerbose: boolean | undefined
}): boolean {
  if (opts.cliVerbose !== undefined) return opts.cliVerbose
  if (opts.viewMode) return opts.viewMode === 'verbose'
  if (isFocusViewActive(opts.viewMode, opts.briefTranscript)) return false
  return Boolean(opts.configVerbose)
}

/** densable EYc — session-scoped briefTranscript mirror (m3r / f7n). */
const focusViewSessionSlot = new RootSessionSlot<{
  sessionBriefTranscript: boolean | undefined
}>(() => ({ sessionBriefTranscript: undefined }))

/** densable m3r */
export function setSessionBriefTranscript(value: boolean): void {
  focusViewSessionSlot.of(getBootstrapSession()).sessionBriefTranscript = value
}

/** densable f7n */
export function getSessionBriefTranscript(): boolean | undefined {
  return focusViewSessionSlot.peek(getBootstrapSession())
    ?.sessionBriefTranscript
}

/**
 * Official 2.1.335 (#53, `chunk-xcs73qwa.js` `H6n`):
 * Apply session/restored viewMode (`'focus' | 'default' | null`) into inline
 * `flagSettings` and mirror into `sessionBriefTranscript`, refreshing cached
 * settings so both interactive and non-interactive readers observe it immediately.
 */
export function applySessionViewMode(mode: 'focus' | 'default' | null): void {
  const inline = getFlagSettingsInline()
  const current =
    inline?.viewMode === 'focus' || inline?.viewMode === 'default'
      ? inline.viewMode
      : null
  if (current !== mode) {
    const rest = { ...(inline ?? {}) }
    if (mode === null) {
      delete rest.viewMode
      setFlagSettingsInline(Object.keys(rest).length > 0 ? rest : null)
    } else {
      setFlagSettingsInline({ ...rest, viewMode: mode })
    }
    resetSettingsCache()
  }
  focusViewSessionSlot.of(getBootstrapSession()).sessionBriefTranscript =
    mode === 'focus' ? true : mode === 'default' ? false : undefined
}

/**
 * densable focus system-prompt gate:
 * - Non-interactive: only when flag/settings viewMode === "focus"
 * - Interactive: flagSettings.viewMode / settings.viewMode wins when set;
 *   else session briefTranscript (J7t)
 */
export function resolveFocusViewActiveFromSession(opts: {
  nonInteractive: boolean
}): boolean {
  const inlineViewMode = getFlagSettingsInline()?.viewMode
  const parsedInline =
    inlineViewMode === 'focus' || inlineViewMode === 'default'
      ? inlineViewMode
      : undefined
  if (opts.nonInteractive) {
    const flag =
      parsedInline ??
      getSettingsForSource('flagSettings')?.viewMode ??
      getInitialSettings().viewMode
    return flag === 'focus'
  }
  const settings = getInitialSettings()
  return isFocusViewActive(
    parsedInline ?? settings.viewMode,
    getSessionBriefTranscript() ?? settings.briefTranscript,
  )
}

/** Official 2.1.335 (`AKt`): whether focus view is currently enabled. */
export function isFocusViewEnabled(
  nonInteractive = getIsNonInteractiveSession(),
): boolean {
  return resolveFocusViewActiveFromSession({ nonInteractive })
}

/** Official 2.1.335 (`Jot`): effective session view mode (`'focus' | 'default'`). */
export function getEffectiveViewMode(
  nonInteractive = getIsNonInteractiveSession(),
): 'focus' | 'default' {
  return isFocusViewEnabled(nonInteractive) ? 'focus' : 'default'
}

/**
 * densable f3r — drop focus_mode / focus_mode:L tip history entries on toggle.
 */
export function clearFocusModeTips(): void {
  saveGlobalConfig(c => {
    const history = c.tipsHistory
    if (!history) return c
    let changed = false
    const next = { ...history }
    for (const suffix of FOCUS_MODE_TIP_SUFFIXES) {
      const key = `focus_mode${suffix}`
      if (key in next) {
        delete next[key]
        changed = true
      }
    }
    if (!changed) return c
    return { ...c, tipsHistory: next }
  })
  // Touch read path so unused-import analyzers keep getGlobalConfig pairing.
  void getGlobalConfig().tipsHistory
}

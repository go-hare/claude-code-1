/**
 * Official 2.1.348–2.1.354 Ink/TUI fullscreen & UX helpers:
 * - Shift+Up / Shift+Down & Ctrl+X = / Ctrl+X - effort adjustment (2.1.354)
 * - Fullscreen horizontal scrolling toggle CLAUDE_CODE_HORIZONTAL_SCROLL (2.1.354)
 * - Fullscreen keyboard selection Shift+Left / Ctrl+] open link (2.1.348)
 * - CLAUDE_CODE_DIM_BEHIND_DIALOGS (2.1.353)
 * - CLAUDE_CODE_SHOW_HIDDEN_CHARACTERS (2.1.353)
 * - reduceMotion honoring macOS / Linux GNOME Reduce Motion (2.1.353)
 * - wheelScrollAccelerationEnabled defaulting false in Terminal.app, Ghostty, Rex (2.1.352)
 */
import { execFileSync } from 'node:child_process'
import { stringWidth } from './stringWidth.js'
import {
  type ImageProtocol,
  isIterm2VersionAtLeast379,
  xtversionAllowsKittyGraphics,
} from './terminalCapabilities.js'
import { supportsPointerShapes } from './termio/osc.js'
import sliceAnsi from './utils/sliceAnsi.js'

function isEnvExplicitlyDisabled(raw: string | undefined): boolean {
  if (raw === undefined) return false
  const normalized = raw.trim().toLowerCase()
  return (
    normalized === '0' ||
    normalized === 'false' ||
    normalized === 'off' ||
    normalized === 'no'
  )
}

export type EffortAdjustDirection = 'increase' | 'decrease'

export type KeyLike = {
  upArrow?: boolean
  downArrow?: boolean
  leftArrow?: boolean
  rightArrow?: boolean
  shift?: boolean
  ctrl?: boolean
  meta?: boolean
}

/**
 * Official 2.1.354: match `Shift+Up` / `Shift+Down` (and Apple Terminal
 * `Ctrl+X =` / `Ctrl+X -`) effort adjustment keybindings.
 */
export function matchEffortAdjustKey(
  input: string,
  key: KeyLike,
  pendingCtrlX = false,
): EffortAdjustDirection | null {
  if (key.shift && key.upArrow && !key.ctrl && !key.meta) {
    return 'increase'
  }
  if (key.shift && key.downArrow && !key.ctrl && !key.meta) {
    return 'decrease'
  }
  if (pendingCtrlX && !key.ctrl && !key.meta) {
    if (input === '=' || input === '+') return 'increase'
    if (input === '-' || input === '_') return 'decrease'
  }
  return null
}

/**
 * Official 2.1.354: step an effort level up or down within `supportedLevels`,
 * clamping cleanly at the minimum and maximum supported levels.
 */
export function stepEffortLevel<T extends string>(
  current: T,
  direction: EffortAdjustDirection,
  supportedLevels: readonly T[],
): T {
  if (supportedLevels.length === 0) return current
  const idx = supportedLevels.indexOf(current)
  const baseIdx = idx === -1 ? 0 : idx
  const nextIdx =
    direction === 'increase'
      ? Math.min(supportedLevels.length - 1, baseIdx + 1)
      : Math.max(0, baseIdx - 1)
  return supportedLevels[nextIdx]!
}

/**
 * Official 2.1.348: `Shift+Left` at an empty prompt enters fullscreen keyboard
 * cursor selection mode.
 */
export function isKeyboardSelectionStartKey(
  key: KeyLike,
  promptValue: string,
): boolean {
  return (
    promptValue.length === 0 &&
    Boolean(key.shift && key.leftArrow && !key.ctrl && !key.meta)
  )
}

/**
 * Official 2.1.348: `Ctrl+]` opens the hyperlink under the keyboard selection
 * cursor in fullscreen mode.
 */
export function isOpenLinkUnderCursorKey(input: string, key: KeyLike): boolean {
  return (Boolean(key.ctrl) && input === ']') || input === '\x1d'
}

/**
 * Official 2.1.354: fullscreen horizontal scrolling for wide tables and code
 * blocks. Enabled by default; `CLAUDE_CODE_HORIZONTAL_SCROLL=0` disables and
 * wraps instead.
 */
export function isHorizontalScrollEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !isEnvExplicitlyDisabled(env.CLAUDE_CODE_HORIZONTAL_SCROLL)
}

/**
 * Official 2.1.354: compute maximum horizontal scroll offset for a block of
 * wide lines inside a viewport of `viewportWidth` columns.
 */
export function computeMaxHorizontalScroll(
  lines: readonly string[],
  viewportWidth: number,
): number {
  if (viewportWidth <= 0) return 0
  let maxWidth = 0
  for (const line of lines) {
    const w = stringWidth(line)
    if (w > maxWidth) maxWidth = w
  }
  return Math.max(0, maxWidth - viewportWidth)
}

/**
 * Official 2.1.354: slice a single ANSI-styled line horizontally for a
 * fullscreen horizontal-scroll viewport `[scrollLeft, scrollLeft + viewportWidth)`.
 */
export function sliceHorizontalViewport(
  line: string,
  scrollLeft: number,
  viewportWidth: number,
): string {
  if (viewportWidth <= 0) return ''
  const clampedStart = Math.max(0, Math.floor(scrollLeft))
  return sliceAnsi(line, clampedStart, clampedStart + viewportWidth)
}

/**
 * Official 2.1.353: dim the transcript behind modal dialogs in fullscreen mode.
 * Default on in fullscreen; `CLAUDE_CODE_DIM_BEHIND_DIALOGS=0` disables.
 */
export function isDimBehindDialogsEnabled(
  env: NodeJS.ProcessEnv = process.env,
  isFullscreen = true,
): boolean {
  if (!isFullscreen) return false
  return !isEnvExplicitlyDisabled(env.CLAUDE_CODE_DIM_BEHIND_DIALOGS)
}

/**
 * Official 2.1.353: render invisible/bidi control characters as `U+XXXX` codes.
 * Default on; `CLAUDE_CODE_SHOW_HIDDEN_CHARACTERS=0` disables.
 */
export function isShowHiddenCharactersEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !isEnvExplicitlyDisabled(env.CLAUDE_CODE_SHOW_HIDDEN_CHARACTERS)
}

function isHiddenCodePoint(cp: number): boolean {
  // Preserve standard whitespace (\t, \n, \r), ZWJ (U+200D), and emoji
  // variation selectors (U+FE0E, U+FE0F).
  if (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    cp === 0x200d ||
    cp === 0xfe0e ||
    cp === 0xfe0f
  ) {
    return false
  }
  return (
    (cp >= 0x0000 && cp <= 0x001f) ||
    (cp >= 0x007f && cp <= 0x009f) ||
    cp === 0x00ad ||
    cp === 0x034f ||
    cp === 0x061c ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x17b4 ||
    cp === 0x17b5 ||
    (cp >= 0x180b && cp <= 0x180f) ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x206f) ||
    cp === 0x3164 ||
    (cp >= 0xfe00 && cp <= 0xfe0d) ||
    cp === 0xfeff ||
    cp === 0xffa0 ||
    (cp >= 0xe0001 && cp <= 0xe007f)
  )
}

/**
 * Official 2.1.353: replace invisible/bidi characters with `U+XXXX` notation
 * when `CLAUDE_CODE_SHOW_HIDDEN_CHARACTERS` is enabled. Preserves valid ANSI
 * CSI/OSC escape sequences so styled terminal strings are not corrupted.
 */
export function formatHiddenCharacters(
  text: string,
  enabled: boolean = isShowHiddenCharactersEnabled(),
): string {
  if (!enabled || text.length === 0) return text
  // Fast path: plain printable ASCII + standard whitespace (\t, \n, \r).
  let needsScan = false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (
      (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
      code >= 0x7f
    ) {
      needsScan = true
      break
    }
  }
  if (!needsScan) return text

  let out = ''
  let changed = false
  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i)
    // Preserve valid ANSI CSI (\x1b[...) and OSC (\x1b]...BEL/ST) sequences.
    if (code === 0x1b && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next === 0x5b) {
        // CSI: ESC [ params intermediates final(0x40..0x7E)
        let j = i + 2
        while (j < text.length) {
          const c = text.charCodeAt(j)
          if (c >= 0x40 && c <= 0x7e) {
            j++
            break
          }
          if (c < 0x20 || c > 0x3f) {
            j = -1
            break
          }
          j++
        }
        if (j > i + 2) {
          out += text.slice(i, j)
          i = j
          continue
        }
      } else if (next === 0x5d) {
        // OSC: ESC ] ... (BEL | ESC \)
        let j = i + 2
        while (j < text.length) {
          const c = text.charCodeAt(j)
          if (c === 0x07) {
            j++
            break
          }
          if (
            c === 0x1b &&
            j + 1 < text.length &&
            text.charCodeAt(j + 1) === 0x5c
          ) {
            j += 2
            break
          }
          j++
        }
        if (j > i + 2) {
          out += text.slice(i, j)
          i = j
          continue
        }
      }
    }
    const cp = text.codePointAt(i)!
    const step = cp > 0xffff ? 2 : 1
    if (isHiddenCodePoint(cp)) {
      out += `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`
      changed = true
    } else {
      out += text.slice(i, i + step)
    }
    i += step
  }
  return changed ? out : text
}

export type OsReduceMotionProbeOpts = {
  platform?: NodeJS.Platform
  execSync?: (cmd: string, args: string[]) => string
}

/**
 * Official 2.1.353 / 2.1.354: detect OS Reduce Motion preference on macOS
 * (`com.apple.universalaccess reduceMotion`) and Linux GNOME
 * (`org.gnome.desktop.interface enable-animations`).
 */
export function detectOsReduceMotion(opts?: OsReduceMotionProbeOpts): boolean {
  const platform = opts?.platform ?? process.platform
  const run =
    opts?.execSync ??
    ((cmd: string, args: string[]) =>
      execFileSync(cmd, args, {
        encoding: 'utf8',
        timeout: 500,
        stdio: ['ignore', 'pipe', 'ignore'],
      }))
  try {
    if (platform === 'darwin') {
      const out = run('defaults', [
        'read',
        'com.apple.universalaccess',
        'reduceMotion',
      ]).trim()
      return out === '1' || out.toLowerCase() === 'true'
    }
    if (platform === 'linux') {
      const out = run('gsettings', [
        'get',
        'org.gnome.desktop.interface',
        'enable-animations',
      ]).trim()
      return out === 'false'
    }
  } catch {
    // OS preference unavailable or unset
  }
  return false
}

let cachedOsReduceMotion: boolean | undefined

export function resetOsReduceMotionCacheForTests(): void {
  cachedOsReduceMotion = undefined
}

/**
 * Official 2.1.353: resolve effective `reduceMotion` state. Explicit boolean
 * config overrides OS detection; `undefined` honors OS Reduce Motion.
 */
export function isReduceMotionActive(
  configSetting: boolean | undefined,
  osReduceMotion?: boolean,
): boolean {
  if (configSetting !== undefined) return configSetting
  if (osReduceMotion !== undefined) return osReduceMotion
  if (cachedOsReduceMotion === undefined) {
    cachedOsReduceMotion = detectOsReduceMotion()
  }
  return cachedOsReduceMotion
}

const WHEEL_SCROLL_ACCEL_OFF_TERMINALS = new Set([
  'apple_terminal',
  'ghostty',
  'rex',
])

/**
 * Official 2.1.352: resolve effective `wheelScrollAccelerationEnabled`.
 * Defaults to `false` in Terminal.app (`Apple_Terminal`), Ghostty, and Rex;
 * `true` in other terminals unless explicitly configured.
 */
export function resolveWheelScrollAccelerationEnabled(
  configSetting: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (configSetting !== undefined) return configSetting
  const termProgram = (env.TERM_PROGRAM ?? '').trim().toLowerCase()
  if (WHEEL_SCROLL_ACCEL_OFF_TERMINALS.has(termProgram)) {
    return false
  }
  const term = (env.TERM ?? '').trim().toLowerCase()
  if (term.includes('ghostty')) {
    return false
  }
  return true
}

/**
 * Official 2.1.353 (#150): `CLAUDE_CODE_IMAGE_THUMBNAILS=0` turns off image
 * thumbnails in the fullscreen transcript. Defaults to `true`.
 */
export function isImageThumbnailsEnvEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return !isEnvExplicitlyDisabled(env.CLAUDE_CODE_IMAGE_THUMBNAILS)
}

export type TranscriptThumbnailEligibilityInput = {
  isFullscreen: boolean
  isFirstParty: boolean
  xtversion: string | null
  isTmux: boolean
  kittyGraphics: boolean
  itermImages: boolean
  env?: NodeJS.ProcessEnv
}

/**
 * Official 2.1.353 (#150) & 2.1.354 (#23):
 * Resolve which terminal image protocol (if any) should render fullscreen
 * transcript image thumbnails:
 * - Ghostty and kitty (`'kitty'`), except on third-party providers
 * - iTerm2 3.7.9+ (`'iterm'`), except in tmux and on third-party providers
 * - Disabled when not fullscreen or when `CLAUDE_CODE_IMAGE_THUMBNAILS=0`
 */
export function resolveTranscriptImageThumbnailProtocol(
  input: TranscriptThumbnailEligibilityInput,
): ImageProtocol | null {
  const env = input.env ?? process.env
  if (!input.isFullscreen || !input.isFirstParty) return null
  if (!isImageThumbnailsEnvEnabled(env)) return null

  const term = (env.TERM ?? '').trim().toLowerCase()
  const termProgram = (env.TERM_PROGRAM ?? '').trim().toLowerCase()
  const isGhosttyOrKitty =
    xtversionAllowsKittyGraphics(input.xtversion) ||
    termProgram === 'ghostty' ||
    termProgram === 'kitty' ||
    term === 'xterm-ghostty' ||
    term.includes('kitty') ||
    Boolean(env.KITTY_WINDOW_ID)

  if (isGhosttyOrKitty && input.kittyGraphics) {
    return 'kitty'
  }

  if (
    !input.isTmux &&
    !env.TMUX &&
    isIterm2VersionAtLeast379(input.xtversion) &&
    input.itermImages
  ) {
    return 'iterm'
  }

  return null
}

/**
 * Official 2.1.353 (#150): compact thumbnail dimensions vs click-to-enlarge dimensions.
 */
export function computeThumbnailDimensions(opts: {
  enlarged: boolean
  maxColumns?: number
}): { columns: number; rows: number } {
  const cap = Math.max(8, Math.floor(opts.maxColumns ?? 60))
  if (opts.enlarged) {
    return { columns: Math.min(48, cap), rows: 18 }
  }
  return { columns: Math.min(16, cap), rows: 6 }
}

/**
 * Official 2.1.353 (#151): link address hover tooltips in fullscreen mode,
 * except on third-party providers.
 */
export function isLinkHoverTooltipEnabled(opts: {
  isFullscreen: boolean
  isFirstParty: boolean
}): boolean {
  return opts.isFullscreen && opts.isFirstParty
}

/**
 * Official 2.1.353 (#151): format a hovered link URL for the floating tooltip
 * overlay, clamping to `maxWidth` with a trailing ellipsis.
 */
export function formatLinkTooltipText(url: string, maxWidth: number): string {
  const clean = url.replace(/[\r\n\t]+/g, ' ').trim()
  if (maxWidth <= 0 || clean.length === 0) return ''
  const padded = ` ${clean} `
  if (stringWidth(padded) <= maxWidth) return padded
  if (maxWidth <= 3) return padded.slice(0, maxWidth)
  const budget = maxWidth - 3 // leading space + ellipsis + trailing space
  let acc = ''
  let w = 0
  for (const ch of clean) {
    const cw = stringWidth(ch)
    if (w + cw > budget) break
    acc += ch
    w += cw
  }
  return ` ${acc}… `
}

/**
 * Official 2.1.353 (#151): compute `(col, row)` placement for a link hover
 * tooltip so it sits 1 row above the hovered link (or 1 row below when on row 0)
 * and stays inside screen bounds.
 */
export function computeLinkTooltipPosition(opts: {
  anchorCol: number
  anchorRow: number
  tooltipWidth: number
  screenWidth: number
  screenHeight: number
}): { col: number; row: number } | null {
  const { anchorCol, anchorRow, tooltipWidth, screenWidth, screenHeight } = opts
  if (tooltipWidth <= 0 || screenWidth <= 0 || screenHeight <= 1) return null
  const row =
    anchorRow > 0
      ? anchorRow - 1
      : anchorRow + 1 < screenHeight
        ? anchorRow + 1
        : -1
  if (row < 0) return null
  const maxCol = Math.max(0, screenWidth - tooltipWidth)
  const col = Math.max(0, Math.min(anchorCol, maxCol))
  return { col, row }
}

/**
 * Official 2.1.353 (#152): determine whether OSC 22 hand pointer shapes should
 * be emitted in fullscreen mode (Ghostty, kitty, foot; first-party only).
 */
export function shouldEnableHandPointer(opts: {
  isFullscreen: boolean
  isFirstParty: boolean
  xtversion?: string | null
  env?: NodeJS.ProcessEnv
}): boolean {
  if (!opts.isFullscreen || !opts.isFirstParty) return false
  return supportsPointerShapes({ xtversion: opts.xtversion, env: opts.env })
}

/**
 * Official 2.1.335–2.1.337 Computer Use macOS safety rules:
 * - `#74`: Save panel restrictions (`save_panel_restricted`, `confirm_multi_click`),
 *   frontmost typing guards (`elevated_window`, `password_terminal_or_remote`,
 *   `unclassified_window`), `clipboard_menu_item`, and macOS Dwell /
 *   Accessibility Keyboard pointer refusal (`computeruse_dwell_check`).
 * - `#212`: Pre-click `windowNumberAtPoint` + `windowOwner` verification,
 *   refusing clicks on `com.apple.notificationcenterui`, view-only/ungranted
 *   windows, or terminals/editors while a local Claude Code session is
 *   `status === 'waiting'` (`computeruse_window_at_press`).
 * - `#358`: Non-Latin keyboard layout (Korean, Russian, etc.) shortcut chord
 *   translation via Carbon `TISCopyCurrentKeyboardLayoutInputSource` +
 *   `UCKeyTranslate` so Cmd+V/C/S never falls back to keycode 0 (Cmd+A).
 */
import { homedir, release } from 'os'
import { getDeniedCategoryForApp } from '@ant/computer-use-mcp'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'

export const NOTIFICATION_CENTER_BUNDLE_ID = 'com.apple.notificationcenterui'
export const DWELL_CONTROL_BUNDLE_ID = 'com.apple.DwellControl'
export const ASSISTIVE_CONTROL_BUNDLE_IDS = [
  'com.apple.inputmethod.AssistiveControl',
  'com.apple.AssistiveControl',
] as const

/**
 * Official 2.1.337 (`chunk-7cmsh0c3.js@1845` `Ke = 27`):
 * Only probe `AssistiveControl` bundle IDs on macOS Darwin major < 27.
 */
export const ASSISTIVE_CONTROL_MAX_DARWIN_MAJOR = 27

export function parseDarwinMajorVersion(osRelease: string = release()): number {
  const major = Number.parseInt(osRelease.split('.')[0] ?? '0', 10)
  return Number.isFinite(major) && major > 0 ? major : 0
}

export function getDwellCheckBundleIds(
  darwinMajor: number = parseDarwinMajorVersion(),
): string[] {
  return darwinMajor >= ASSISTIVE_CONTROL_MAX_DARWIN_MAJOR
    ? [DWELL_CONTROL_BUNDLE_ID]
    : [DWELL_CONTROL_BUNDLE_ID, ...ASSISTIVE_CONTROL_BUNDLE_IDS]
}

// ---------------------------------------------------------------------------
// #74: macOS Dwell / Accessibility Keyboard check
// ---------------------------------------------------------------------------

export type DwellCheckResult =
  | { allowed: true }
  | {
      allowed: false
      reason: 'dwell_active' | 'timeout' | 'osascript_failed'
      message: string
    }

export function formatDwellRefusalMessage(
  reason: 'dwell_active' | 'timeout' | 'osascript_failed',
): string {
  if (reason === 'dwell_active') {
    return 'Dwell (a macOS Accessibility setting that clicks wherever the pointer rests) is on, so pointer actions are refused. Ask the user to do this step, or turn off Dwell in System Settings > Accessibility > Pointer Control (or turn off related Accessibility Keyboard options that keep Dwell running, such as "Always Dwell in panels" or "Show Dwell actions in menu bar").'
  }
  return 'macOS did not say whether Dwell (a macOS setting that clicks wherever the pointer rests) is on, so the action stopped and any held mouse button was released. Take a new screenshot and try again. If this keeps happening, tell the user.'
}

// ---------------------------------------------------------------------------
// #212: Pre-click `windowNumberAtPoint` + `notificationcenterui` + waiting
// Claude Code session click guard (`chunk-7cmsh0c3.js@19300`)
// ---------------------------------------------------------------------------

export type WaitingLocalSessionInfo = {
  pid: number
  status: string
  cwd?: string
  name?: string
  nameSource?: string
  hostSessionId?: string
  unwatched?: boolean
}

export type WindowAtPressProbe = {
  windowNumberAtPoint(x: number, y: number): number
  windowOwner(
    windowNumber: number,
  ): Promise<{ bundleId?: string; displayName?: string } | null>
  getAllowedApps(): ReadonlyArray<{
    bundleId: string
    displayName: string
    tier?: 'read' | 'click' | 'full'
  }>
  findWaitingSession?: () => Promise<WaitingLocalSessionInfo | undefined>
}

export type WindowAtPressDecision =
  | { allowed: true; bundleId?: string }
  | {
      allowed: false
      telemetryReason:
        | 'refused_notification'
        | 'refused_session_waits'
        | 'refused'
      message: string
      shortReason: string
    }

export async function verifyWindowAtPressPoint(
  point: { x: number; y: number },
  probe: WindowAtPressProbe,
  opts?: { afterAClick?: boolean },
): Promise<WindowAtPressDecision> {
  const actionNote = opts?.afterAClick
    ? 'only part of the double or triple click was sent'
    : 'no mouse button was pressed'

  const winNum = probe.windowNumberAtPoint(point.x, point.y)
  const owner = await probe.windowOwner(winNum).catch(() => null)
  if (!owner?.bundleId) {
    return { allowed: true }
  }
  // Re-verify the window at point did not change during the async owner lookup
  if (probe.windowNumberAtPoint(point.x, point.y) !== winNum) {
    return { allowed: true }
  }

  const bundleId = owner.bundleId
  const lowerBundle = bundleId.toLowerCase()

  if (lowerBundle === NOTIFICATION_CENTER_BUNDLE_ID) {
    return {
      allowed: false,
      telemetryReason: 'refused_notification',
      message: `A notification or desktop widget is at that point, so ${actionNote}. It may not show in screenshots, and clicks on it are refused.`,
      shortReason: 'mouse press refused: notification or desktop widget',
    }
  }

  const allowedApps = probe.getAllowedApps()
  const grant = allowedApps.find(a => a.bundleId.toLowerCase() === lowerBundle)
  if (!grant || grant.tier === 'read') {
    return {
      allowed: false,
      telemetryReason: 'refused',
      message: `The window at that point belongs to "${owner.displayName ?? bundleId}", which is not granted for clicks, so ${actionNote}.`,
      shortReason: 'mouse press refused: ungranted or read-only window',
    }
  }

  const waiting = await probe.findWaitingSession?.().catch(() => undefined)
  if (
    waiting &&
    waiting.status === 'waiting' &&
    waiting.hostSessionId === undefined &&
    !waiting.unwatched
  ) {
    const category = getDeniedCategoryForApp(
      bundleId,
      grant.displayName ?? owner.displayName ?? '',
    )
    if (category === 'terminal') {
      const label =
        waiting.nameSource === 'derived'
          ? undefined
          : (waiting.name ?? waiting.cwd)
      const subject = label
        ? `The Claude Code session "${label}"`
        : 'A Claude Code session'
      return {
        allowed: false,
        telemetryReason: 'refused_session_waits',
        message: `${subject} on this computer is waiting for the user's answer, and a click in a terminal or editor could give it, so ${actionNote}. Ask the user to answer it, then try again. Scrolling there and clicks in other apps still work.`,
        shortReason:
          'mouse press refused: a Claude Code session waits for an answer',
      }
    }
  }

  return { allowed: true, bundleId }
}

// ---------------------------------------------------------------------------
// #358: macOS non-Latin keyboard layout shortcut translation (`chunk-7cmsh0c3.js@6900`)
// ---------------------------------------------------------------------------

export const MACOS_KEYBOARD_LAYOUT_JXA = `
ObjC.import('Carbon');
ObjC.bindFunction('TISCopyCurrentKeyboardLayoutInputSource', ['void *', []]);
ObjC.bindFunction('TISGetInputSourceProperty', ['void *', ['void *', 'void *']]);
ObjC.bindFunction('CFDataGetBytePtr', ['void *', ['void *']]);
ObjC.bindFunction('LMGetKbdType', ['unsigned char', []]);
ObjC.bindFunction('UCKeyTranslate', ['int', ['void *', 'unsigned short', 'unsigned short', 'unsigned int', 'unsigned int', 'unsigned int', 'unsigned int *', 'unsigned long', 'unsigned long *', 'unsigned short *']]);
function run() {
  var source = $.TISCopyCurrentKeyboardLayoutInputSource();
  var layout = $.CFDataGetBytePtr($.TISGetInputSourceProperty(source, $.kTISPropertyUnicodeKeyLayoutData));
  var keyboard = $.LMGetKbdType();
  return [0, 2, 1].map(function (held) {
    var row = [];
    for (var key = 0; key < 128; key++) {
      var deadKeys = Ref('unsigned int'), length = Ref(), text = Ref();
      var failed = $.UCKeyTranslate(layout, key, 3, held, keyboard, 0, deadKeys, 1, length, text);
      row.push(failed || length[0] != 1 ? 0 : text[0]);
    }
    return row.join(' ');
  }).join(',');
}
`

const SHORTCUT_MODIFIERS = new Set([
  'command',
  'cmd',
  'super',
  'meta',
  'control',
  'ctrl',
  'option',
  'alt',
])

const SHIFT_MODIFIERS = new Set(['shift'])

const PUNCTUATION_KEY_NAME_TO_CHAR = new Map<string, string>([
  ['minus', '-'],
  ['equals', '='],
  ['leftbracket', '['],
  ['rightbracket', ']'],
  ['backslash', '\\'],
  ['semicolon', ';'],
  ['apostrophe', "'"],
  ['quote', "'"],
  ['comma', ','],
  ['period', '.'],
  ['backtick', '`'],
  ['grave', '`'],
])

export type KeyboardLayoutRows = {
  /** UCKeyTranslate modifier mask 0 (alone) — 128 UTF-16 code units */
  alone: readonly number[]
  /** UCKeyTranslate modifier mask 2 (Shift) — 128 UTF-16 code units */
  withShift: readonly number[]
  /** UCKeyTranslate modifier mask 1 (Command) — 128 UTF-16 code units */
  withCommand: readonly number[]
}

export function parseKeyboardLayoutRows(
  rawStdout: string,
): KeyboardLayoutRows | null {
  const parts = rawStdout.trim().split(',')
  if (parts.length !== 3) return null
  const rows = parts.map(part =>
    part
      .trim()
      .split(/\s+/)
      .map(n => Number(n)),
  )
  if (rows.some(r => r.length !== 128 || r.some(n => !Number.isFinite(n)))) {
    return null
  }
  return {
    alone: rows[0]!,
    withShift: rows[1]!,
    withCommand: rows[2]!,
  }
}

function keyTokenToAsciiChar(token: string): string | null {
  if (token.length === 1) {
    const code = token.charCodeAt(0)
    if (code >= 0x21 && code <= 0x7e) return token.toLowerCase()
    return null
  }
  return PUNCTUATION_KEY_NAME_TO_CHAR.get(token.toLowerCase()) ?? null
}

/**
 * Pure translation helper for `#358`: given a shortcut chord (e.g. `['command', 'v']`)
 * and the active macOS keyboard layout's 3 UCKeyTranslate rows (`alone`, `withShift`,
 * `withCommand`), resolves the requested ASCII shortcut character on the Command layer
 * and maps it to the physical key's character on `alone`/`withShift` so `enigo` hits
 * the right virtual keycode instead of falling back to keycode 0 (Cmd+A).
 */
export function remapShortcutChordWithLayout(
  keys: readonly string[],
  layout: KeyboardLayoutRows,
): string[] {
  const hasNonShiftModifier = keys.some(k =>
    SHORTCUT_MODIFIERS.has(k.toLowerCase()),
  )
  if (!hasNonShiftModifier) return [...keys]

  return keys.map(token => {
    const lower = token.toLowerCase()
    if (SHORTCUT_MODIFIERS.has(lower) || SHIFT_MODIFIERS.has(lower)) {
      return token
    }
    const targetChar = keyTokenToAsciiChar(token)
    if (targetChar === null) return token
    const targetCode = targetChar.charCodeAt(0)
    // If the active layout's `alone` layer already has this exact ASCII char, no remap needed.
    if (layout.alone.includes(targetCode)) {
      return token
    }
    // Find the physical keycode whose Command layer produces `targetChar`.
    const physicalKeyCode = layout.withCommand.findIndex(
      cp =>
        cp === targetCode ||
        String.fromCharCode(cp).toLowerCase() === targetChar,
    )
    if (physicalKeyCode === -1) {
      throw new Error(
        `Nothing was pressed: this keyboard layout has no key for "${token}" in a shortcut.`,
      )
    }
    const aloneCp = layout.alone[physicalKeyCode] ?? 0
    if (aloneCp > 0) {
      return String.fromCharCode(aloneCp)
    }
    const shiftCp = layout.withShift[physicalKeyCode] ?? 0
    if (shiftCp > 0) {
      return String.fromCharCode(shiftCp)
    }
    throw new Error(
      `Nothing was pressed: this keyboard layout has no key for "${token}" in a shortcut.`,
    )
  })
}

export async function translateShortcutChordForMacOsLayout(
  keys: readonly string[],
): Promise<string[]> {
  if (process.platform !== 'darwin') return [...keys]
  const hasNonShiftModifier = keys.some(k =>
    SHORTCUT_MODIFIERS.has(k.toLowerCase()),
  )
  const hasAsciiTarget = keys.some(
    k =>
      !SHORTCUT_MODIFIERS.has(k.toLowerCase()) &&
      !SHIFT_MODIFIERS.has(k.toLowerCase()) &&
      keyTokenToAsciiChar(k) !== null,
  )
  if (!hasNonShiftModifier || !hasAsciiTarget) return [...keys]

  const { stdout, code } = await execFileNoThrowWithCwd(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', MACOS_KEYBOARD_LAYOUT_JXA],
    { timeout: 2000, cwd: homedir() },
  )
  if (code !== 0) return [...keys]
  const rows = parseKeyboardLayoutRows(stdout)
  if (!rows) return [...keys]
  return remapShortcutChordWithLayout(keys, rows)
}

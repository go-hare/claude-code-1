/**
 * macOS backend for computer-use-input
 *
 * Uses AppleScript (osascript) and JXA (JavaScript for Automation) to control
 * mouse and keyboard via CoreGraphics events and System Events.
 */

import { execFile, execFileSync } from 'child_process'
import { promisify } from 'util'
import type { FrontmostAppInfo, InputBackend } from '../types.js'

const execFileAsync = promisify(execFile)

const KEY_MAP: Record<string, number> = {
  return: 36,
  enter: 36,
  tab: 48,
  space: 49,
  spacebar: 49,
  delete: 51,
  del: 51,
  backspace: 51,
  forwarddelete: 117,
  forward_delete: 117,
  escape: 53,
  esc: 53,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
  home: 115,
  end: 119,
  pageup: 116,
  page_up: 116,
  pagedown: 121,
  page_down: 121,
}

const MODIFIER_MAP: Record<string, string> = {
  command: 'command down',
  lcommand: 'command down',
  rcommand: 'command down',
  command_l: 'command down',
  command_r: 'command down',
  cmd: 'command down',
  lcmd: 'command down',
  rcmd: 'command down',
  cmd_l: 'command down',
  cmd_r: 'command down',
  meta: 'command down',
  lmeta: 'command down',
  rmeta: 'command down',
  meta_l: 'command down',
  meta_r: 'command down',
  super: 'command down',
  lsuper: 'command down',
  rsuper: 'command down',
  super_l: 'command down',
  super_r: 'command down',
  win: 'command down',
  lwin: 'command down',
  rwin: 'command down',
  win_l: 'command down',
  win_r: 'command down',
  windows: 'command down',
  shift: 'shift down',
  lshift: 'shift down',
  rshift: 'shift down',
  shift_l: 'shift down',
  shift_r: 'shift down',
  option: 'option down',
  loption: 'option down',
  roption: 'option down',
  option_l: 'option down',
  option_r: 'option down',
  opt: 'option down',
  lopt: 'option down',
  ropt: 'option down',
  alt: 'option down',
  lalt: 'option down',
  ralt: 'option down',
  alt_l: 'option down',
  alt_r: 'option down',
  control: 'control down',
  lcontrol: 'control down',
  rcontrol: 'control down',
  control_l: 'control down',
  control_r: 'control down',
  ctrl: 'control down',
  lctrl: 'control down',
  rctrl: 'control down',
  ctrl_l: 'control down',
  ctrl_r: 'control down',
}

export interface OsascriptInvocation {
  script: string
  args: string[]
}

const ALLOWED_MODIFIER_CLAUSES = new Set([
  'command down',
  'shift down',
  'option down',
  'control down',
])

function assertValidSingleCharKey(keyName: string): string {
  const codePoints = [...keyName]
  if (codePoints.length !== 1) {
    throw new Error(
      `Invalid key name ${JSON.stringify(keyName)}: expected a known key name or a single character`,
    )
  }
  const cp = keyName.codePointAt(0)!
  // Reject C0 control characters and DEL (named keys like return/tab/escape/delete use KEY_MAP)
  if (cp < 0x20 || cp === 0x7f) {
    throw new Error(
      `Invalid control character in key name (code point 0x${cp.toString(16)})`,
    )
  }
  return keyName
}

function formatModifierClause(modifiers: readonly string[]): string {
  if (modifiers.length === 0) return ''
  const deduped: string[] = []
  for (const mod of modifiers) {
    if (!ALLOWED_MODIFIER_CLAUSES.has(mod)) {
      throw new Error(`Invalid AppleScript modifier clause: ${mod}`)
    }
    if (!deduped.includes(mod)) {
      deduped.push(mod)
    }
  }
  return ` using {${deduped.join(', ')}}`
}

/**
 * Build a safe osascript invocation for a single key press.
 * Dynamic characters are ALWAYS passed via argv (`item 1 of argv`), never
 * interpolated into AppleScript source.
 */
export function buildKeyOsascript(keyName: string): OsascriptInvocation {
  const lower = keyName.toLowerCase()
  const keyCode = KEY_MAP[lower]
  if (keyCode !== undefined) {
    return {
      script: `tell application "System Events" to key code ${keyCode}`,
      args: [],
    }
  }
  const char = assertValidSingleCharKey(keyName)
  return {
    script:
      'on run argv\n  tell application "System Events" to keystroke (item 1 of argv)\nend run',
    args: [char],
  }
}

/**
 * Build a safe osascript invocation for a key chord (modifiers + final key).
 * Modifiers come strictly from static allowlisted clauses; dynamic keystroke
 * characters are ALWAYS passed via argv (`item 1 of argv`).
 */
export function buildKeysOsascript(
  parts: readonly string[],
): OsascriptInvocation | null {
  const modifiers: string[] = []
  let finalKey: string | null = null
  for (const part of parts) {
    const mod = MODIFIER_MAP[part.toLowerCase()]
    if (mod) {
      modifiers.push(mod)
    } else if (finalKey !== null) {
      throw new Error(
        `Invalid key chord: unexpected extra non-modifier key ${JSON.stringify(part)}`,
      )
    } else {
      finalKey = part
    }
  }
  if (!finalKey) return null
  const lower = finalKey.toLowerCase()
  const keyCode = KEY_MAP[lower]
  const modStr = formatModifierClause(modifiers)
  if (keyCode !== undefined) {
    return {
      script: `tell application "System Events" to key code ${keyCode}${modStr}`,
      args: [],
    }
  }
  const char = assertValidSingleCharKey(finalKey)
  return {
    script: `on run argv\n  tell application "System Events" to keystroke (item 1 of argv)${modStr}\nend run`,
    args: [char],
  }
}

/**
 * Build a safe osascript invocation for typing arbitrary text.
 * Text is ALWAYS passed out-of-band via argv (`item 1 of argv`), eliminating
 * AppleScript quote/backslash/newline interpolation injection.
 */
export function buildTypeTextOsascript(
  text: string,
): OsascriptInvocation | null {
  if (text.length === 0) return null
  if (text.includes('\0')) {
    throw new Error('Null byte is not allowed in typeText input')
  }
  return {
    script:
      'on run argv\n  tell application "System Events" to keystroke (item 1 of argv)\nend run',
    args: [text],
  }
}

async function osascript(script: string, args: string[] = []): Promise<string> {
  const argv = args.length > 0 ? ['-e', script, '--', ...args] : ['-e', script]
  const { stdout } = await execFileAsync('osascript', argv, {
    encoding: 'utf-8',
  })
  return stdout.trim()
}

async function jxa(script: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'osascript',
    ['-l', 'JavaScript', '-e', script],
    {
      encoding: 'utf-8',
    },
  )
  return stdout.trim()
}

function assertFiniteNumber(value: number, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number`)
  }
  return value
}

function buildMouseJxa(
  eventType: string,
  x: number,
  y: number,
  btn: number,
  clickState?: number,
): string {
  const safeX = assertFiniteNumber(x, 'x')
  const safeY = assertFiniteNumber(y, 'y')
  const safeBtn = Math.trunc(assertFiniteNumber(btn, 'btn'))
  let script = `ObjC.import("CoreGraphics"); var p = $.CGPointMake(${safeX},${safeY}); var e = $.CGEventCreateMouseEvent(null, $.${eventType}, p, ${safeBtn});`
  if (clickState !== undefined) {
    const safeClickState = Math.trunc(
      assertFiniteNumber(clickState, 'clickState'),
    )
    script += ` $.CGEventSetIntegerValueField(e, $.kCGMouseEventClickState, ${safeClickState});`
  }
  script += ` $.CGEventPost($.kCGHIDEventTap, e);`
  return script
}

export const moveMouse: InputBackend['moveMouse'] = async (x, y, _animated) => {
  await jxa(buildMouseJxa('kCGEventMouseMoved', x, y, 0))
}

export const key: InputBackend['key'] = async (keyName, action) => {
  if (action === 'release') return
  const invocation = buildKeyOsascript(keyName)
  await osascript(invocation.script, invocation.args)
}

export const keys: InputBackend['keys'] = async parts => {
  const invocation = buildKeysOsascript(parts)
  if (!invocation) return
  await osascript(invocation.script, invocation.args)
}

export const mouseLocation: InputBackend['mouseLocation'] = async () => {
  const result = await jxa(
    'ObjC.import("CoreGraphics"); var e = $.CGEventCreate(null); var p = $.CGEventGetLocation(e); p.x + "," + p.y',
  )
  const [xStr, yStr] = result.split(',')
  return { x: Math.round(Number(xStr)), y: Math.round(Number(yStr)) }
}

export const mouseButton: InputBackend['mouseButton'] = async (
  button,
  action,
  count,
) => {
  const pos = await mouseLocation()
  const btn = button === 'left' ? 0 : button === 'right' ? 1 : 2
  const downType =
    btn === 0
      ? 'kCGEventLeftMouseDown'
      : btn === 1
        ? 'kCGEventRightMouseDown'
        : 'kCGEventOtherMouseDown'
  const upType =
    btn === 0
      ? 'kCGEventLeftMouseUp'
      : btn === 1
        ? 'kCGEventRightMouseUp'
        : 'kCGEventOtherMouseUp'

  if (action === 'click') {
    for (let i = 0; i < (count ?? 1); i++) {
      await jxa(buildMouseJxa(downType, pos.x, pos.y, btn, i + 1))
      await jxa(buildMouseJxa(upType, pos.x, pos.y, btn, i + 1))
    }
  } else if (action === 'press') {
    await jxa(buildMouseJxa(downType, pos.x, pos.y, btn))
  } else {
    await jxa(buildMouseJxa(upType, pos.x, pos.y, btn))
  }
}

export const mouseScroll: InputBackend['mouseScroll'] = async (
  amount,
  direction,
) => {
  const safeAmount = Math.trunc(assertFiniteNumber(amount, 'amount'))
  const script =
    direction === 'vertical'
      ? `ObjC.import("CoreGraphics"); var e = $.CGEventCreateScrollWheelEvent(null, 0, 1, ${safeAmount}); $.CGEventPost($.kCGHIDEventTap, e);`
      : `ObjC.import("CoreGraphics"); var e = $.CGEventCreateScrollWheelEvent(null, 0, 2, 0, ${safeAmount}); $.CGEventPost($.kCGHIDEventTap, e);`
  await jxa(script)
}

/**
 * Official 2.1.334 (#96): per-character settle delay on macOS when typing
 * safely with focus checks between characters (making long typing slower
 * while preventing mid-string focus hijack into an unapproved app).
 */
export const DARWIN_TYPE_CHAR_DELAY_MS = 10

export interface DarwinTypeSafetyOptions {
  /** Called before each character is posted; returning false aborts remaining characters. */
  beforeChar?: () => boolean | Promise<boolean>
  /** Delay in ms between characters (defaults to DARWIN_TYPE_CHAR_DELAY_MS). */
  charDelayMs?: number
  /** Custom sender override (primarily for unit tests). */
  sendChar?: (char: string) => Promise<void>
}

export interface DarwinTypeSafetyResult {
  typedCount: number
  aborted: boolean
}

function delayMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Official 2.1.334 (#96): type text character-by-character on macOS with an
 * optional pre-character focus/abort guard and inter-character settle delay.
 */
export async function typeTextSafely(
  text: string,
  opts: DarwinTypeSafetyOptions = {},
): Promise<DarwinTypeSafetyResult> {
  if (text.length === 0) return { typedCount: 0, aborted: false }
  if (text.includes('\0')) {
    throw new Error('Null byte is not allowed in typeText input')
  }
  const chars = [...text]
  const charDelayMs = opts.charDelayMs ?? DARWIN_TYPE_CHAR_DELAY_MS
  const sendChar =
    opts.sendChar ??
    (async (ch: string) => {
      const inv = buildTypeTextOsascript(ch)
      if (!inv) return
      await osascript(inv.script, inv.args)
    })

  let typedCount = 0
  for (let i = 0; i < chars.length; i++) {
    if (i > 0 && charDelayMs > 0) {
      await delayMs(charDelayMs)
    }
    if (opts.beforeChar && !(await opts.beforeChar())) {
      return { typedCount, aborted: true }
    }
    await sendChar(chars[i]!)
    typedCount++
  }
  return { typedCount, aborted: false }
}

export const typeText: InputBackend['typeText'] = async text => {
  const invocation = buildTypeTextOsascript(text)
  if (!invocation) return
  if ([...text].length <= 1) {
    await osascript(invocation.script, invocation.args)
    return
  }
  await typeTextSafely(text)
}

export const getFrontmostAppInfo: InputBackend['getFrontmostAppInfo'] = () => {
  try {
    const output = execFileSync(
      'osascript',
      [
        '-e',
        `
      tell application "System Events"
        set frontApp to first application process whose frontmost is true
        set appName to name of frontApp
        set bundleId to bundle identifier of frontApp
        return bundleId & "|" & appName
      end tell
    `,
      ],
      { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'ignore'] },
    ).trim()
    if (!output || !output.includes('|')) return null
    const [bundleId, appName] = output.split('|', 2)
    return { bundleId: bundleId!, appName: appName! }
  } catch {
    return null
  }
}

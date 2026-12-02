/**
 * Key combos that cross app boundaries or terminate processes. Gated behind
 * the `systemKeyCombos` grant flag. When that flag is off, the `key` tool
 * rejects these and returns a tool error telling the model to request the
 * flag; all other combos work normally.
 *
 * Matching is canonicalized: every modifier alias the Rust executor accepts
 * collapses to one canonical name. Without this, `command+q` / `meta+q` /
 * `cmd+alt+escape` bypass the gate — see keyBlocklist.test.ts for the three
 * bypass forms and the Rust parity check that catches future alias drift.
 */

/**
 * Every modifier alias enigo_wrap.rs accepts (two copies: :351-359, :564-572),
 * mapped to one canonical per Key:: variant. Left/right variants collapse —
 * the blocklist doesn't distinguish which Ctrl.
 *
 * Canonical names are Rust's own variant names lowercased. Blocklist entries
 * below use ONLY these. "meta" reads odd for Cmd+Q but it's honest: Rust
 * sends Key::Meta, which is Cmd on darwin and Win on win32.
 */
const CANONICAL_MODIFIER: Readonly<Record<string, string>> = {
  // Key::Meta — meta/super/command/cmd/win/windows/gui/os (incl. left/right variants)
  meta: 'meta',
  lmeta: 'meta',
  rmeta: 'meta',
  meta_l: 'meta',
  meta_r: 'meta',
  leftmeta: 'meta',
  rightmeta: 'meta',
  super: 'meta',
  lsuper: 'meta',
  rsuper: 'meta',
  super_l: 'meta',
  super_r: 'meta',
  leftsuper: 'meta',
  rightsuper: 'meta',
  command: 'meta',
  lcommand: 'meta',
  rcommand: 'meta',
  command_l: 'meta',
  command_r: 'meta',
  leftcommand: 'meta',
  rightcommand: 'meta',
  cmd: 'meta',
  lcmd: 'meta',
  rcmd: 'meta',
  cmd_l: 'meta',
  cmd_r: 'meta',
  leftcmd: 'meta',
  rightcmd: 'meta',
  windows: 'meta',
  lwindows: 'meta',
  rwindows: 'meta',
  win: 'meta',
  lwin: 'meta',
  rwin: 'meta',
  win_l: 'meta',
  win_r: 'meta',
  leftwin: 'meta',
  rightwin: 'meta',
  gui: 'meta',
  lgui: 'meta',
  rgui: 'meta',
  os: 'meta',
  los: 'meta',
  ros: 'meta',
  // Key::Control + left/right variants
  ctrl: 'ctrl',
  lctrl: 'ctrl',
  rctrl: 'ctrl',
  ctrl_l: 'ctrl',
  ctrl_r: 'ctrl',
  leftctrl: 'ctrl',
  rightctrl: 'ctrl',
  control: 'ctrl',
  lcontrol: 'ctrl',
  rcontrol: 'ctrl',
  control_l: 'ctrl',
  control_r: 'ctrl',
  leftcontrol: 'ctrl',
  rightcontrol: 'ctrl',
  // Key::Shift + left/right variants
  shift: 'shift',
  lshift: 'shift',
  rshift: 'shift',
  shift_l: 'shift',
  shift_r: 'shift',
  leftshift: 'shift',
  rightshift: 'shift',
  // Key::Alt / Key::Option / VK_MENU — incl. left/right & X11 variants
  alt: 'alt',
  lalt: 'alt',
  ralt: 'alt',
  alt_l: 'alt',
  alt_r: 'alt',
  leftalt: 'alt',
  rightalt: 'alt',
  altgr: 'alt',
  alt_gr: 'alt',
  option: 'alt',
  loption: 'alt',
  roption: 'alt',
  option_l: 'alt',
  option_r: 'alt',
  leftoption: 'alt',
  rightoption: 'alt',
  opt: 'alt',
  lopt: 'alt',
  ropt: 'alt',
  opt_l: 'alt',
  opt_r: 'alt',
  menu: 'alt',
  lmenu: 'alt',
  rmenu: 'alt',
}

/** Canonical non-modifier key aliases across macOS, Windows, and Linux/X11. */
const CANONICAL_KEY: Readonly<Record<string, string>> = {
  esc: 'escape',
  escape: 'escape',
  '\x1b': 'escape',
  del: 'delete',
  delete: 'delete',
  forwarddelete: 'delete',
  forward_delete: 'delete',
  '\x7f': 'delete',
  ' ': 'space',
  spacebar: 'space',
  spc: 'space',
  '\t': 'tab',
  iso_left_tab: 'tab',
  page_up: 'pageup',
  prior: 'pageup',
  page_down: 'pagedown',
  next: 'pagedown',
  arrowup: 'up',
  up_arrow: 'up',
  arrowdown: 'down',
  down_arrow: 'down',
  arrowleft: 'left',
  left_arrow: 'left',
  arrowright: 'right',
  right_arrow: 'right',
}

/** Sort order for canonicals. ctrl < alt < shift < meta. */
const MODIFIER_ORDER = ['ctrl', 'alt', 'shift', 'meta']

/**
 * Canonical-form entries only. Every modifier must be a CANONICAL_MODIFIER
 * *value* (not key), modifiers must be in MODIFIER_ORDER, non-modifier last.
 * The self-consistency test enforces this.
 */
const BLOCKED_DARWIN = new Set([
  'meta+q', // Cmd+Q — quit frontmost app
  'shift+meta+q', // Cmd+Shift+Q — log out
  'alt+shift+meta+q', // Cmd+Option+Shift+Q — immediate log out
  'alt+meta+escape', // Cmd+Option+Esc — Force Quit dialog
  'meta+tab', // Cmd+Tab — app switcher
  'shift+meta+tab', // Cmd+Shift+Tab — reverse app switcher
  'meta+space', // Cmd+Space — Spotlight
  'meta+h', // Cmd+H — hide frontmost app
  'alt+meta+h', // Cmd+Option+H — hide other apps
  'ctrl+meta+q', // Ctrl+Cmd+Q — lock screen
  'ctrl+f2', // Focus menu bar
  'ctrl+f3', // Focus Dock
  'ctrl+f8', // Focus status menus
  'ctrl+up', // Mission Control
  'ctrl+down', // App Expose
])

const BLOCKED_WIN32 = new Set([
  'ctrl+alt+delete', // Secure Attention Sequence
  'alt+f4', // close window
  'alt+tab', // window switcher
  'alt+shift+tab', // reverse window switcher
  'alt+escape', // cycle windows directly
  'ctrl+alt+tab', // persistent window switcher
  'ctrl+alt+shift+tab', // reverse persistent window switcher
  'ctrl+shift+escape', // Task Manager
  'meta+l', // Win+L — lock
  'meta+d', // Win+D — show desktop
  'meta+r', // Win+R — Run dialog
  'meta+e', // Win+E — File Explorer
  'meta+s', // Win+S — Search
  'meta+q', // Win+Q — Search / Quit
  'meta+tab', // Win+Tab — Task View
  'ctrl+escape', // Ctrl+Esc — Start menu
  'meta+i', // Win+I — Settings
  'meta+u', // Win+U — Accessibility settings
  'meta+x', // Win+X — Quick Link / admin menu
])

const SAFE_NAMED_KEY_RE = /^[a-z0-9_-]{1,32}$/i

/**
 * Validate that every `+`-delimited token in a key chord is either a safe
 * ASCII key identifier (e.g. `return`, `f4`, `alt_l`) or a single printable /
 * mapped character. Rejects multi-character tokens containing quotes,
 * backslashes, newlines, or scripting syntax (defense-in-depth against OS
 * backend script injection).
 */
export function validateKeyChordTokens(seq: string): string | null {
  if (seq.length === 0) {
    return 'Key sequence must not be empty.'
  }
  if (/[\r\n\0]/.test(seq)) {
    return 'Key sequence must not contain newline or null characters.'
  }
  const rawParts = seq.split('+')
  let tokenCount = 0
  for (const part of rawParts) {
    let token = part.trim()
    if (token === '') {
      if (part === ' ' || part === '\t') token = part
      else continue
    }
    tokenCount++
    const lower = token.toLowerCase()
    if (CANONICAL_MODIFIER[lower] !== undefined) continue
    if (CANONICAL_KEY[lower] !== undefined) continue
    if (SAFE_NAMED_KEY_RE.test(token)) continue
    const cps = [...token]
    if (cps.length === 1) {
      const cp = token.codePointAt(0)!
      if (cp >= 0x20 && cp !== 0x7f) continue
    }
    return `Invalid key token ${JSON.stringify(token)} in key sequence.`
  }
  if (tokenCount === 0) {
    return 'Key sequence must contain at least one key.'
  }
  return null
}

function sortCanonicalMods(mods: readonly string[]): string[] {
  return [...new Set(mods)].sort(
    (a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b),
  )
}

/**
 * Partition into sorted-canonical modifiers and non-modifier keys.
 * Shared by normalizeKeySequence (join for display) and isSystemKeyCombo
 * (check mods+each-key to catch the cmd+q+a suffix bypass).
 */
function partitionKeys(seq: string): {
  mods: string[]
  keys: string[]
  ordered: Array<{ name: string; isMod: boolean }>
} {
  const ordered: Array<{ name: string; isMod: boolean }> = []
  for (const rawPart of seq.toLowerCase().split('+')) {
    let token = rawPart.trim()
    if (token === '') {
      if (rawPart.length === 1) token = rawPart
      else continue
    }
    const canonicalMod = CANONICAL_MODIFIER[token]
    if (canonicalMod !== undefined) {
      ordered.push({ name: canonicalMod, isMod: true })
    } else {
      ordered.push({ name: CANONICAL_KEY[token] ?? token, isMod: false })
    }
  }
  // Dedupe: "cmd+command+q" → "meta+q", not "meta+meta+q".
  const uniqueMods = sortCanonicalMods(
    ordered.filter(e => e.isMod).map(e => e.name),
  )
  const keys = ordered.filter(e => !e.isMod).map(e => e.name)
  return { mods: uniqueMods, keys, ordered }
}

/**
 * Normalize "Cmd + Shift + Q" → "shift+meta+q": lowercase, trim, alias →
 * canonical, dedupe, sort modifiers, non-modifiers last.
 */
export function normalizeKeySequence(seq: string): string {
  const { mods, keys } = partitionKeys(seq)
  return [...mods, ...keys].join('+')
}

/**
 * Return canonical modifier names (`ctrl` | `alt` | `shift` | `meta`) contained
 * in a key token or chord sequence.
 */
export function extractCanonicalModifiers(seq: string): string[] {
  return partitionKeys(seq).mods
}

/**
 * True if the sequence would fire a blocked OS shortcut.
 *
 * Checks mods + EACH non-modifier key individually, not just the full
 * joined string. `cmd+q+a` → Rust presses Cmd, then Q (Cmd+Q fires here),
 * then A. Exact-match against "meta+q+a" misses; checking "meta+q" and
 * "meta+a" separately catches the Q.
 *
 * Also checks cumulative modifier prefixes in order (`alt+f4+ctrl` fires
 * `alt+f4` before `ctrl`).
 *
 * Modifiers-only sequences ("cmd+shift") are checked as-is — no key to
 * pair with, and no blocklist entry is modifier-only, so this is a no-op
 * that falls through to false. Covers the click-modifier case where
 * `left_click(text="cmd")` is legitimate.
 */
export function isSystemKeyCombo(
  seq: string,
  platform: 'darwin' | 'win32' | 'linux',
): boolean {
  const blocklist = platform === 'darwin' ? BLOCKED_DARWIN : BLOCKED_WIN32
  const { mods, keys, ordered } = partitionKeys(seq)
  const prefix = mods.length > 0 ? mods.join('+') + '+' : ''

  // No non-modifier keys (e.g. "cmd+shift" as click-modifiers) — check the
  // whole thing. Never matches (no blocklist entry is modifier-only) but
  // keeps the contract simple: every call reaches a .has().
  if (keys.length === 0) {
    return blocklist.has(mods.join('+'))
  }

  // mods + each key. Any hit blocks the whole sequence.
  for (const key of keys) {
    if (blocklist.has(prefix + key)) {
      return true
    }
  }

  // Cumulative modifiers in order: catches e.g. `alt+f4+ctrl`.
  const seenMods: string[] = []
  for (const item of ordered) {
    if (item.isMod) {
      seenMods.push(item.name)
    } else {
      const sorted = sortCanonicalMods(seenMods)
      const p = sorted.length > 0 ? `${sorted.join('+')}+` : ''
      if (blocklist.has(p + item.name)) {
        return true
      }
    }
  }
  return false
}

export const _test = {
  CANONICAL_MODIFIER,
  CANONICAL_KEY,
  BLOCKED_DARWIN,
  BLOCKED_WIN32,
  MODIFIER_ORDER,
}

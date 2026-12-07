/**
 * CLI `ComputerExecutor` implementation. Wraps two native modules:
 *   - `@ant/computer-use-input` (Rust/enigo) — mouse, keyboard, frontmost app
 *   - `@ant/computer-use-swift` — SCContentFilter screenshots, NSWorkspace apps, TCC
 *
 * Contract: `packages/desktop/computer-use-mcp/src/executor.ts` in the apps
 * repo. The reference impl is Cowork's `apps/desktop/src/main/nest-only/
 * computer-use/executor.ts` — see notable deviations under "CLI deltas" below.
 *
 * ── CLI deltas from Cowork ─────────────────────────────────────────────────
 *
 * No `withClickThrough`. Cowork wraps every mouse op in
 *   `BrowserWindow.setIgnoreMouseEvents(true)` so clicks fall through the
 *   overlay. We're a terminal — no window — so the click-through bracket is
 *   a no-op. The sentinel `CLI_HOST_BUNDLE_ID` never matches frontmost.
 *
 * Terminal as surrogate host. `getTerminalBundleId()` detects the emulator
 *   we're running inside. It's passed as `hostBundleId` to `prepareDisplay`/
 *   `resolvePrepareCapture` so the Swift side exempts it from hide AND skips
 *   it in the activate z-order walk (so the terminal being frontmost doesn't
 *   eat clicks meant for the target app). Also stripped from `allowedBundleIds`
 *   via `withoutTerminal()` so screenshots don't capture it (Swift 0.2.1's
 *   captureExcluding takes an allow-list despite the name — apps#30355).
 *   `capabilities.hostBundleId` stays as the sentinel — the package's
 *   frontmost gate uses that, and the terminal being frontmost is fine.
 *
 * Clipboard via `pbcopy`/`pbpaste`. No Electron `clipboard` module.
 */

import type {
  AppGrant,
  ComputerExecutor,
  DisplayGeometry,
  FrontmostApp,
  InstalledApp,
  ResolvePrepareCaptureResult,
  RunningApp,
  ScreenshotResult,
} from '@ant/computer-use-mcp'

import {
  API_RESIZE_PARAMS,
  getDefaultTierForApp,
  targetImageSize,
} from '@ant/computer-use-mcp'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import { execFileNoThrow } from '../execFileNoThrow.js'
import { sleep } from '../sleep.js'
import {
  CLI_CU_CAPABILITIES,
  CLI_HOST_BUNDLE_ID,
  getTerminalBundleId,
} from './common.js'
import { drainRunLoop } from './drainRunLoop.js'
import { notifyExpectedEscape } from './escHotkey.js'
import { requireComputerUseInput } from './inputLoader.js'
import { assertSafeKeyChord, trackHeldChord } from './keyChordSafety.js'
import {
  formatDwellRefusalMessage,
  translateShortcutChordForMacOsLayout,
  verifyWindowAtPressPoint,
  type WaitingLocalSessionInfo,
} from './macosSafety.js'
import { requireComputerUseSwift } from './swiftLoader.js'

// ── Helpers ───────────────────────────────────────────────────────────────────

const SCREENSHOT_JPEG_QUALITY = 0.75

/** Official 2.1.334 (#96, gold `ie` in chunk-4c974x38.js): synthetic bundle ID for macOS menu bar. */
export const SYSTEM_MENU_BAR_BUNDLE_ID = 'com.anthropic.cu.systemMenuBar'

/** Official 2.1.334 (#96, gold `nr = 2` in chunk-4c974x38.js): max pointer drift in logical px before refusing press. */
export const POINTER_DRIFT_TOLERANCE_PX = 2

export type CachedPointOwner = {
  x: number
  y: number
  owner: string | null
}

/**
 * Official 2.1.334 (#96, gold `H` in chunk-4c974x38.js): refuse a mouse press
 * if the pointer is no longer within 2px of the checked target point.
 */
export function assertPointerAtTarget(
  target: { x: number; y: number },
  actual: { x: number; y: number },
  opts?: { afterAClick?: boolean },
): void {
  if (
    Math.abs(actual.x - target.x) > POINTER_DRIFT_TOLERANCE_PX ||
    Math.abs(actual.y - target.y) > POINTER_DRIFT_TOLERANCE_PX
  ) {
    throw new Error(
      `The pointer is not where Claude moved it, so ${opts?.afterAClick ? 'only part of the double or triple click was sent. Take a screenshot to see what it did' : 'no mouse button was pressed'}. If the user moved the mouse, try again. If this keeps happening, an app may be holding the pointer, or the display settings changed since Claude Code started: ask the user to do this step or to restart Claude Code.`,
    )
  }
}

/**
 * Official 2.1.334 (#96, gold `ke` in chunk-4c974x38.js): enforce macOS menu
 * bar ownership rules — menu bar actions require a tier-"full" app in front,
 * a known menu bar owner PID, and that owner matching the frontmost PID.
 */
export function checkMacOsMenuBarAction(opts: {
  frontmostIsFullTier: boolean
  menuOwnerPid: number | null
  frontmostPid: number | null
  enforceOwnerCheck?: boolean
}): void {
  if (!opts.frontmostIsFullTier) {
    throw new Error(
      'Refused: that point is on the menu bar, and no app granted at tier "full" is in front. Clicks below the bar still work, and the user can use the menu bar themselves.',
    )
  }
  if (opts.enforceOwnerCheck === false) {
    return
  }
  if (opts.menuOwnerPid === null) {
    throw new Error(
      'Refused: that point is on the menu bar, and macOS did not say whose menus the bar shows. If the menus are those of an app granted at tier "full", click one of its windows on that display, take a screenshot, and try again. Otherwise, or if this keeps happening, ask the user to use the menu bar themselves.',
    )
  }
  if (opts.frontmostPid === null || opts.menuOwnerPid !== opts.frontmostPid) {
    throw new Error(
      'Refused: that point is on the menu bar, and the bar shows the menus of an app other than the one in front. If that app is granted at tier "full", click one of its windows, take a screenshot, and try again. Otherwise the user can use the menu bar themselves.',
    )
  }
}

/**
 * Official 2.1.334 (#96, gold `gn` in chunk-4c974x38.js): check whether the
 * frontmost application is granted at tier `"full"` in the active session.
 */
export function isFrontmostAppFullTier(
  front:
    | { bundleId?: string | null; appName?: string | null }
    | null
    | undefined,
  allowedApps?: ReadonlyArray<
    Pick<AppGrant, 'bundleId' | 'displayName' | 'tier'>
  >,
  fallbackAllowedBundleIds?: readonly string[],
): boolean {
  const bundleId = front?.bundleId
  if (!bundleId) return false
  const lower = bundleId.toLowerCase()
  if (allowedApps !== undefined) {
    const grant = allowedApps.find(a => a.bundleId.toLowerCase() === lower)
    if (!grant) return false
    const effectiveTier =
      grant.tier ??
      getDefaultTierForApp(bundleId, front.appName ?? grant.displayName ?? '')
    return effectiveTier === 'full'
  }
  if (fallbackAllowedBundleIds !== undefined) {
    if (!fallbackAllowedBundleIds.some(id => id.toLowerCase() === lower)) {
      return false
    }
  }
  return getDefaultTierForApp(bundleId, front.appName ?? '') === 'full'
}

type MenuBarProbeWord =
  | 'icon'
  | null
  | { kind: 'title' | 'bar'; pid: number }
  | undefined

/**
 * Official 2.1.334 (#96, gold `hn` in chunk-4c974x38.js): parse one token from
 * the macOS AX menu bar probe output.
 */
export function parseMacOsMenuBarProbeWord(word: string): MenuBarProbeWord {
  if (word === 'icon') return 'icon'
  if (word === '-') return null
  const match = /^(title|bar):([1-9]\d*)$/.exec(word)
  if (!match) return undefined
  return {
    kind: match[1] === 'bar' ? 'bar' : 'title',
    pid: Number(match[2]),
  }
}

/**
 * Official 2.1.334 (#96, gold `Lt` in chunk-4c974x38.js): resolve the owning
 * PID of the menu bar on the target display from AX probe words across all
 * displays (target display's two words first, followed by other displays).
 */
export function resolveMacOsMenuBarOwnerPid(
  words: readonly string[],
  displayCount: number,
): number | null {
  if (displayCount <= 0) return null
  const parsed = words.map(parseMacOsMenuBarProbeWord)
  if (parsed.length !== 2 * displayCount || parsed.includes(undefined)) {
    return null
  }
  const [first, second, ...others] = parsed
  for (const candidate of [first, second]) {
    if (
      candidate !== null &&
      typeof candidate === 'object' &&
      candidate.kind === 'title'
    ) {
      return candidate.pid
    }
  }
  const barCandidate = first === 'icon' ? second : first
  if (
    barCandidate === null ||
    typeof barCandidate !== 'object' ||
    barCandidate.kind !== 'bar'
  ) {
    return null
  }
  const { pid } = barCandidate
  return others.some(
    c =>
      c !== null &&
      typeof c === 'object' &&
      c.kind === 'title' &&
      c.pid === pid,
  )
    ? pid
    : null
}

const MENU_BAR_OWNER_JXA = `
ObjC.import('ApplicationServices');
ObjC.bindFunction('AXIsProcessTrusted', ['bool', []]);
ObjC.bindFunction('AXUIElementCreateSystemWide', ['id', []]);
ObjC.bindFunction('AXUIElementSetMessagingTimeout', ['int', ['id', 'float']]);
ObjC.bindFunction('AXUIElementCopyElementAtPosition', ['int', ['id', 'float', 'float', 'id*']]);
ObjC.bindFunction('AXUIElementCopyAttributeValue', ['int', ['id', 'id', 'id*']]);
ObjC.bindFunction('AXUIElementGetPid', ['int', ['id', 'int*']]);
function answerAt(screen, x, y) {
  var element = $(), role = $(), subrole = $(), pid = Ref();
  if ($.AXUIElementCopyElementAtPosition(screen, parseFloat(x), parseFloat(y), element) !== 0) {
    return '-';
  }
  $.AXUIElementCopyAttributeValue(element, $('AXRole'), role);
  $.AXUIElementCopyAttributeValue(element, $('AXSubrole'), subrole);
  if (role.js === 'AXMenuBarItem' && subrole.js === 'AXMenuExtra') {
    return 'icon';
  }
  var kind = role.js === 'AXMenuBarItem' ? 'title' : role.js === 'AXMenuBar' ? 'bar' : '';
  return kind && $.AXUIElementGetPid(element, pid) === 0 ? kind + ':' + pid[0] : '-';
}
function run(argv) {
  if (!$.AXIsProcessTrusted()) {
    return '';
  }
  var screen = $.AXUIElementCreateSystemWide();
  $.AXUIElementSetMessagingTimeout(screen, 1);
  var words = [];
  for (var i = 0; i + 2 < argv.length; i += 3) {
    words.push(answerAt(screen, argv[i], argv[i + 2]), answerAt(screen, argv[i + 1], argv[i + 2]));
  }
  return words.join(' ');
}
`

const MENU_BAR_PROBE_OFFSET = { x: 27, y: 10 }

type DisplayBounds = {
  width: number
  height: number
  originX?: number
  originY?: number
}

async function queryMacOsMenuBarOwnerPid(
  point: { x: number; y: number },
  displays: readonly DisplayBounds[],
): Promise<number | null> {
  const target = displays.find(
    d =>
      point.x >= (d.originX ?? 0) &&
      point.x < (d.originX ?? 0) + d.width &&
      point.y >= (d.originY ?? 0) &&
      point.y < (d.originY ?? 0) + d.height,
  )
  if (!target) return null
  const coordsFor = (d: DisplayBounds): string[] => {
    const ox = d.originX ?? 0
    const oy = d.originY ?? 0
    return [
      String(ox + MENU_BAR_PROBE_OFFSET.x),
      String(ox + d.width - MENU_BAR_PROBE_OFFSET.x),
      String(oy + MENU_BAR_PROBE_OFFSET.y),
    ]
  }
  const args = [
    ...coordsFor(target),
    ...displays.filter(d => d !== target).flatMap(coordsFor),
  ]
  const { stdout, code } = await execFileNoThrow(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', MENU_BAR_OWNER_JXA, '--', ...args],
    { timeout: 3000, useCwd: false },
  )
  if (code !== 0) return null
  const trimmed = stdout.trim()
  if (!trimmed) return null
  return resolveMacOsMenuBarOwnerPid(trimmed.split(' '), displays.length)
}

const FRONTMOST_PID_JXA = `
ObjC.import('AppKit');
function run() {
  var app = $.NSWorkspace.sharedWorkspace.frontmostApplication;
  if (!app || app.isNil()) return '';
  return String(app.processIdentifier);
}
`

async function queryMacOsFrontmostPid(): Promise<number | null> {
  const { stdout, code } = await execFileNoThrow(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', FRONTMOST_PID_JXA],
    { timeout: 3000, useCwd: false },
  )
  if (code !== 0) return null
  const pid = Number(stdout.trim())
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/**
 * Official 2.1.334 (#96, gold `drag` check in chunk-4c974x38.js): re-verify
 * the window owner at both endpoints of a drag before pressing the mouse button.
 */
export async function verifyDragEndpointOwners(
  endpoints: ReadonlyArray<{ x: number; y: number }>,
  cachedOwners: readonly CachedPointOwner[],
  resolveOwner: (x: number, y: number) => Promise<string | null>,
): Promise<void> {
  for (const pt of endpoints) {
    const cached = cachedOwners.find(c => c.x === pt.x && c.y === pt.y)
    if (
      cached !== undefined &&
      (await resolveOwner(pt.x, pt.y)) !== cached.owner
    ) {
      throw new Error(
        'The window at one end of the drag changed after it was checked, so the drag was refused. Take a new screenshot and try again.',
      )
    }
  }
}

const WINDOW_OWNER_AT_POINT_JXA = `
ObjC.import('Cocoa');
ObjC.import('CoreGraphics');
ObjC.bindFunction('CGWindowListCopyWindowInfo', ['id', ['unsigned int', 'unsigned int']]);
var INCLUDING_WINDOW = 8;
function run(argv) {
  $.NSApplication.sharedApplication;
  var primaryHeight = $.NSScreen.screens.objectAtIndex(0).frame.size.height;
  var windowNumber = Number($.NSWindow.windowNumberAtPointBelowWindowWithWindowNumber(
    $.NSMakePoint(parseFloat(argv[0]), primaryHeight - parseFloat(argv[1])),
    0,
  ));
  if (windowNumber === 0) {
    return '';
  }
  var row = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(INCLUDING_WINDOW, windowNumber))[0];
  var app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(row.kCGWindowOwnerPID);
  if (!app || app.isNil()) {
    return '';
  }
  var bundleId = app.bundleIdentifier;
  return !bundleId || bundleId.isNil() ? '' : bundleId.js;
}
`

async function queryMacOsWindowOwnerAtPoint(
  x: number,
  y: number,
): Promise<string | null> {
  const { stdout, code } = await execFileNoThrow(
    '/usr/bin/osascript',
    [
      '-l',
      'JavaScript',
      '-e',
      WINDOW_OWNER_AT_POINT_JXA,
      '--',
      String(x),
      String(y),
    ],
    { timeout: 3000, useCwd: false },
  )
  if (code !== 0) {
    throw new Error(
      'macOS did not say which window is at the target point, so the action stopped and any held mouse button was released. Take a new screenshot and try again. If this keeps happening, tell the user.',
    )
  }
  return stdout.trim() || null
}

/** Logical → physical → API target dims. See `targetImageSize` + COORDINATES.md. */
function computeTargetDims(
  logicalW: number,
  logicalH: number,
  scaleFactor: number,
): [number, number] {
  const physW = Math.round(logicalW * scaleFactor)
  const physH = Math.round(logicalH * scaleFactor)
  return targetImageSize(physW, physH, API_RESIZE_PARAMS)
}

async function readClipboardViaPbpaste(): Promise<string> {
  if (process.platform === 'win32') {
    const { stdout, code } = await execFileNoThrow(
      'powershell',
      ['-NoProfile', '-Command', 'Get-Clipboard'],
      {
        useCwd: false,
      },
    )
    if (code !== 0) {
      throw new Error(`PowerShell Get-Clipboard exited with code ${code}`)
    }
    return stdout
  }
  if (process.platform === 'linux') {
    const { stdout, code } = await execFileNoThrow(
      'xclip',
      ['-selection', 'clipboard', '-o'],
      {
        useCwd: false,
      },
    )
    if (code !== 0) {
      throw new Error(`xclip exited with code ${code}`)
    }
    return stdout
  }
  // Official 2.1.337 (#333) `ne()`: preserve trailing newlines so clipboard
  // round-trip verification succeeds when typing multi-line text ending in `\n`.
  const { stdout, code } = await execFileNoThrow('pbpaste', [], {
    useCwd: false,
    stripFinalNewline: false,
  })
  if (code !== 0) {
    throw new Error(`pbpaste exited with code ${code}`)
  }
  return stdout
}

async function writeClipboardViaPbcopy(text: string): Promise<void> {
  if (process.platform === 'win32') {
    // P1-E6(b): Pass clipboard payload via stdin instead of interpolating
    // into PowerShell `-Command`.
    const { code } = await execFileNoThrow(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::In.ReadToEnd() | Set-Clipboard',
      ],
      {
        input: text,
        useCwd: false,
      },
    )
    if (code !== 0) {
      throw new Error(`PowerShell Set-Clipboard exited with code ${code}`)
    }
    return
  }
  if (process.platform === 'linux') {
    const { code } = await execFileNoThrow(
      'xclip',
      ['-selection', 'clipboard'],
      {
        input: text,
        useCwd: false,
      },
    )
    if (code !== 0) {
      throw new Error(`xclip exited with code ${code}`)
    }
    return
  }
  const { code } = await execFileNoThrow('pbcopy', [], {
    input: text,
    useCwd: false,
  })
  if (code !== 0) {
    throw new Error(`pbcopy exited with code ${code}`)
  }
}

type Input = ReturnType<typeof requireComputerUseInput>

/**
 * Single-element key sequence matching "escape" or "esc" (case-insensitive).
 * Used to hole-punch the CGEventTap abort for model-synthesized Escape — enigo
 * accepts both spellings, so the tap must too.
 */
function isBareEscape(parts: readonly string[]): boolean {
  if (parts.length !== 1) return false
  const lower = parts[0]!.toLowerCase()
  return lower === 'escape' || lower === 'esc'
}

/**
 * Instant move, then 50ms — an input→HID→AppKit→NSEvent round-trip before the
 * caller reads `NSEvent.mouseLocation` or dispatches a click. Used for click,
 * scroll, and drag-from; `animatedMove` is reserved for drag-to only. The
 * intermediate animation frames were triggering hover states and, on the
 * decomposed mouseDown/moveMouse path, emitting stray `.leftMouseDragged`
 * events (toolCalls.ts handleScroll's mouse_full workaround).
 */
const MOVE_SETTLE_MS = 50

async function moveAndSettle(
  input: Input,
  x: number,
  y: number,
): Promise<void> {
  await input.moveMouse(x, y, false)
  await sleep(MOVE_SETTLE_MS)
}

/**
 * Release `pressed` in reverse (last pressed = first released). Errors are
 * swallowed so a release failure never masks the real error.
 *
 * Drains via pop() rather than snapshotting length: if a drainRunLoop-
 * orphaned press lambda resolves an in-flight input.key() AFTER finally
 * calls us, that late push is still released on the next iteration. The
 * orphaned flag stops the lambda at its NEXT check, not the current await.
 */
async function releasePressed(input: Input, pressed: string[]): Promise<void> {
  let k: string | undefined
  while ((k = pressed.pop()) !== undefined) {
    try {
      await input.key(k, 'release')
    } catch {
      // Swallow — best-effort release.
    }
  }
}

/**
 * Bracket `fn()` with modifier press/release. `pressed` tracks which presses
 * actually landed, so a mid-press throw only releases what was pressed — no
 * stuck modifiers. The finally covers both press-phase and fn() throws.
 *
 * Caller must already be inside drainRunLoop() — key() dispatches to the
 * main queue and needs the pump to resolve.
 */
async function withModifiers<T>(
  input: Input,
  mods: string[],
  fn: () => Promise<T>,
): Promise<T> {
  const pressed: string[] = []
  try {
    for (const m of mods) {
      await input.key(m, 'press')
      pressed.push(m)
    }
    return await fn()
  } finally {
    await releasePressed(input, pressed)
  }
}

/**
 * Port of Cowork's `typeViaClipboard`. Sequence:
 *   1. Save the user's clipboard.
 *   2. Write our text.
 *   3. READ-BACK VERIFY — clipboard writes can silently fail. If the
 *      read-back doesn't match, never press Cmd+V (would paste junk).
 *   4. Cmd+V via keys().
 *   5. Sleep 100ms — battle-tested threshold for the paste-effect vs
 *      clipboard-restore race. Restoring too soon means the target app
 *      pastes the RESTORED content.
 *   6. Restore — in a `finally`, so a throw between 2-5 never leaves the
 *      user's clipboard clobbered. Restore failures are swallowed.
 */
async function typeViaClipboard(input: Input, text: string): Promise<void> {
  let saved: string | undefined
  try {
    saved = await readClipboardViaPbpaste()
  } catch {
    logForDebugging(
      '[computer-use] pbpaste before paste failed; proceeding without restore',
    )
  }

  try {
    await writeClipboardViaPbcopy(text)
    if ((await readClipboardViaPbpaste()) !== text) {
      throw new Error('Clipboard write did not round-trip.')
    }
    await input.keys([process.platform === 'darwin' ? 'command' : 'ctrl', 'v'])
    await sleep(100)
  } finally {
    if (typeof saved === 'string') {
      try {
        await writeClipboardViaPbcopy(saved)
      } catch {
        logForDebugging('[computer-use] clipboard restore after paste failed')
      }
    }
  }
}

/**
 * Port of Cowork's `animateMouseMovement` + `animatedMove`. Ease-out-cubic at
 * 60fps; distance-proportional duration at 2000 px/sec, capped at 0.5s. When
 * the sub-gate is off (or distance < ~2 frames), falls through to
 * `moveAndSettle`. Called only from `drag` for the press→to motion — target
 * apps may watch for `.leftMouseDragged` specifically (not just "button down +
 * position changed") and the slow motion gives them time to process
 * intermediate positions (scrollbars, window resizes).
 */
async function animatedMove(
  input: Input,
  targetX: number,
  targetY: number,
  mouseAnimationEnabled: boolean,
): Promise<void> {
  if (!mouseAnimationEnabled) {
    await moveAndSettle(input, targetX, targetY)
    return
  }
  const start = await input.mouseLocation()
  const deltaX = targetX - start.x
  const deltaY = targetY - start.y
  const distance = Math.hypot(deltaX, deltaY)
  if (distance < 1) return
  const durationSec = Math.min(distance / 2000, 0.5)
  if (durationSec < 0.03) {
    await moveAndSettle(input, targetX, targetY)
    return
  }
  const frameRate = 60
  const frameIntervalMs = 1000 / frameRate
  const totalFrames = Math.floor(durationSec * frameRate)
  for (let frame = 1; frame <= totalFrames; frame++) {
    const t = frame / totalFrames
    const eased = 1 - (1 - t) ** 3
    await input.moveMouse(
      Math.round(start.x + deltaX * eased),
      Math.round(start.y + deltaY * eased),
      false,
    )
    if (frame < totalFrames) {
      await sleep(frameIntervalMs)
    }
  }
  // Last frame has no trailing sleep — same HID round-trip before the
  // caller's mouseButton reads NSEvent.mouseLocation.
  await sleep(MOVE_SETTLE_MS)
}

// ── Factory ───────────────────────────────────────────────────────────────

export function createCliExecutor(opts: {
  getMouseAnimationEnabled: () => boolean
  getHideBeforeActionEnabled: () => boolean
  getAllowSystemKeyCombos?: () => boolean
  getAllowedApps?: () =>
    | ReadonlyArray<Pick<AppGrant, 'bundleId' | 'displayName' | 'tier'>>
    | undefined
  /** Optional test injection hooks for keyboard/mouse input & run-loop pump. */
  getInput?: () => Input
  swiftOverride?: ReturnType<typeof requireComputerUseSwift>
  runOnMainLoop?: <T>(fn: () => Promise<T>) => Promise<T>
  queryMenuBarOwnerPid?: (pt: {
    x: number
    y: number
  }) => Promise<number | null>
  queryFrontmostPid?: () => Promise<number | null>
  /** Official 2.1.335-337 (#74, #212, #358) macOS safety & keyboard hooks. */
  checkDwellEnabled?: () => Promise<
    'off' | 'dwell_active' | 'timeout' | 'osascript_failed'
  >
  windowNumberAtPoint?: (x: number, y: number) => number
  windowOwner?: (
    windowNumber: number,
  ) => Promise<{ bundleId?: string; displayName?: string } | null>
  findWaitingSession?: () => Promise<WaitingLocalSessionInfo | undefined>
  translateShortcutChord?: (keys: readonly string[]) => Promise<string[]>
}): ComputerExecutor {
  // Non-macOS: delegate entirely to the cross-platform executor.
  // No macOS code paths, no drainRunLoop, no @ant packages.
  if (process.platform !== 'darwin') {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createCrossPlatformExecutor } =
      require('./executorCrossPlatform.js') as typeof import('./executorCrossPlatform.js')
    return createCrossPlatformExecutor(opts)
  }

  // ── macOS: native @ant packages ─────────────────────────────────────
  // Everything below is macOS-only. No platform checks needed.

  const cu = opts.swiftOverride ?? requireComputerUseSwift()
  const getInput = opts.getInput ?? requireComputerUseInput
  const runOnMainLoop = opts.runOnMainLoop ?? drainRunLoop

  const { getMouseAnimationEnabled, getHideBeforeActionEnabled } = opts
  const terminalBundleId = getTerminalBundleId()
  const surrogateHost = terminalBundleId ?? CLI_HOST_BUNDLE_ID
  // Swift 0.2.1's captureExcluding/captureRegion take an ALLOW list despite the
  // name (apps#30355 — complement computed Swift-side against running apps).
  // The terminal isn't in the user's grants so it's naturally excluded, but if
  // the package ever passes it through we strip it here so the terminal never
  // photobombs a screenshot.
  const withoutTerminal = (allowed: readonly string[]): string[] =>
    terminalBundleId === null
      ? [...allowed]
      : allowed.filter(id => id !== terminalBundleId)

  logForDebugging(
    terminalBundleId
      ? `[computer-use] terminal ${terminalBundleId} → surrogate host (hide-exempt, activate-skip, screenshot-excluded)`
      : '[computer-use] terminal not detected; falling back to sentinel host',
  )

  const cuScreenshotFiltering: 'native' | 'none' =
    (
      cu as {
        capabilities?: { screenshotFiltering?: 'native' | 'none' }
      }
    ).capabilities?.screenshotFiltering === 'native'
      ? 'native'
      : 'none'

  let cachedPointOwners: CachedPointOwner[] = []
  let lastMenuBarPoint: { x: number; y: number } | undefined
  let lastAllowedBundleIds: readonly string[] | undefined

  return {
    capabilities: {
      ...CLI_CU_CAPABILITIES,
      screenshotFiltering: cuScreenshotFiltering,
      hostBundleId: CLI_HOST_BUNDLE_ID,
    },

    // ── Pre-action sequence (hide + defocus) ────────────────────────────

    async prepareForAction(
      allowlistBundleIds: string[],
      displayId?: number,
    ): Promise<string[]> {
      lastAllowedBundleIds = [...allowlistBundleIds]
      if (!getHideBeforeActionEnabled() || cuScreenshotFiltering === 'none') {
        return []
      }
      // prepareDisplay isn't @MainActor (plain Task{}), but its .hide() calls
      // trigger window-manager events that queue on CFRunLoop. Without the
      // pump, those pile up during Swift's ~1s of usleeps and flush all at
      // once when the next pumped call runs — visible window flashing.
      // Electron drains CFRunLoop continuously so Cowork doesn't see this.
      // Worst-case 100ms + 5×200ms safety-net ≈ 1.1s, well under the 30s
      // drainRunLoop ceiling.
      //
      // "Continue with action execution even if switching fails" — the
      // frontmost gate in toolCalls.ts catches any actual unsafe state.
      return runOnMainLoop(async () => {
        try {
          const result = await cu.apps.prepareDisplay(
            allowlistBundleIds,
            surrogateHost,
            displayId,
          )
          if (result.activated) {
            logForDebugging(
              `[computer-use] prepareForAction: activated ${result.activated}`,
            )
          }
          return result.hidden
        } catch (err) {
          const msg = errorMessage(err)
          if (msg.includes('not supported')) {
            throw err
          }
          logForDebugging(
            `[computer-use] prepareForAction failed; continuing to action: ${msg}`,
            { level: 'warn' },
          )
          return []
        }
      })
    },

    async previewHideSet(
      allowlistBundleIds: string[],
      displayId?: number,
    ): Promise<Array<{ bundleId: string; displayName: string }>> {
      if (cuScreenshotFiltering === 'none') {
        return []
      }
      return cu.apps.previewHideSet(
        [...allowlistBundleIds, surrogateHost],
        displayId,
      )
    },

    // ── Display ──────────────────────────────────────────────────────────

    async getDisplaySize(displayId?: number): Promise<DisplayGeometry> {
      const d = cu.display.getSize(displayId)
      return { ...d, originX: d.originX ?? 0, originY: d.originY ?? 0 }
    },

    async listDisplays(): Promise<DisplayGeometry[]> {
      return cu.display
        .listAll()
        .map(d => ({ ...d, originX: d.originX ?? 0, originY: d.originY ?? 0 }))
    },

    async findWindowDisplays(
      bundleIds: string[],
    ): Promise<Array<{ bundleId: string; displayIds: number[] }>> {
      return cu.apps.findWindowDisplays(bundleIds)
    },

    async resolvePrepareCapture(opts: {
      allowedBundleIds: string[]
      preferredDisplayId?: number
      autoResolve: boolean
      doHide?: boolean
    }): Promise<ResolvePrepareCaptureResult> {
      const d = cu.display.getSize(opts.preferredDisplayId)
      const [targetW, targetH] = computeTargetDims(
        d.width,
        d.height,
        d.scaleFactor,
      )
      const raw = await runOnMainLoop(() =>
        cuScreenshotFiltering === 'native'
          ? cu.resolvePrepareCapture(
              withoutTerminal(opts.allowedBundleIds),
              surrogateHost,
              SCREENSHOT_JPEG_QUALITY,
              targetW,
              targetH,
              opts.preferredDisplayId,
            )
          : cu.screenshot.captureExcluding(
              [],
              SCREENSHOT_JPEG_QUALITY,
              targetW,
              targetH,
              opts.preferredDisplayId,
            ),
      )
      // Ensure the result has fields expected by toolCalls.ts (hidden, displayId,
      // displayWidth/displayHeight). macOS native returns these from Swift; the
      // fallback darwin backend returns {base64, width, height} — fill in logical
      // display geometry so scaleCoord / zoom map image pixels cleanly.
      const baseResult = raw as Partial<ResolvePrepareCaptureResult> & {
        width?: number
        height?: number
      }
      return {
        ...raw,
        displayWidth: baseResult.displayWidth ?? d.width,
        displayHeight: baseResult.displayHeight ?? d.height,
        originX: baseResult.originX ?? 0,
        originY: baseResult.originY ?? 0,
        hidden: baseResult.hidden ?? [],
        displayId:
          baseResult.displayId ?? opts.preferredDisplayId ?? d.displayId,
      } as ResolvePrepareCaptureResult
    },

    /**
     * Pre-size to `targetImageSize` output so the API transcoder's early-return
     * fires — no server-side resize, `scaleCoord` stays coherent. See
     * packages/desktop/computer-use-mcp/COORDINATES.md.
     */
    async screenshot(opts: {
      allowedBundleIds: string[]
      displayId?: number
    }): Promise<ScreenshotResult> {
      const d = cu.display.getSize(opts.displayId)
      const [targetW, targetH] = computeTargetDims(
        d.width,
        d.height,
        d.scaleFactor,
      )
      const raw = await runOnMainLoop(() =>
        cu.screenshot.captureExcluding(
          cuScreenshotFiltering === 'native'
            ? withoutTerminal(opts.allowedBundleIds)
            : [],
          SCREENSHOT_JPEG_QUALITY,
          targetW,
          targetH,
          opts.displayId,
        ),
      )
      const baseResult = raw as Partial<ScreenshotResult> & {
        base64: string
        width: number
        height: number
      }
      return {
        ...raw,
        displayWidth: baseResult.displayWidth ?? d.width,
        displayHeight: baseResult.displayHeight ?? d.height,
        originX: baseResult.originX ?? 0,
        originY: baseResult.originY ?? 0,
        displayId: baseResult.displayId ?? opts.displayId ?? d.displayId,
      }
    },

    async zoom(
      regionLogical: { x: number; y: number; w: number; h: number },
      allowedBundleIds: string[],
      displayId?: number,
    ): Promise<{ base64: string; width: number; height: number }> {
      const d = cu.display.getSize(displayId)
      const [outW, outH] = computeTargetDims(
        regionLogical.w,
        regionLogical.h,
        d.scaleFactor,
      )
      return runOnMainLoop(() =>
        cu.screenshot.captureRegion(
          cuScreenshotFiltering === 'native'
            ? withoutTerminal(allowedBundleIds)
            : [],
          regionLogical.x,
          regionLogical.y,
          regionLogical.w,
          regionLogical.h,
          outW,
          outH,
          SCREENSHOT_JPEG_QUALITY,
          displayId,
        ),
      )
    },

    // ── Keyboard ─────────────────────────────────────────────────────────

    /**
     * xdotool-style sequence e.g. "ctrl+shift+a" → split on '+' and pass to
     * keys(). keys() dispatches to DispatchQueue.main — drainRunLoop pumps
     * CFRunLoop so it resolves. Rust's error-path cleanup (enigo_wrap.rs)
     * releases modifiers on each invocation, so a mid-loop throw leaves
     * nothing stuck. 8ms between iterations — 125Hz USB polling cadence.
     */
    async key(keySequence: string, repeat?: number): Promise<void> {
      const input = getInput()
      const rawParts = keySequence.split('+').filter(p => p.length > 0)
      const checkedParts = assertSafeKeyChord(rawParts, 'Key chord', {
        platform: 'darwin',
        allowSystemKeyCombos: opts.getAllowSystemKeyCombos?.() === true,
      })
      const parts = opts.translateShortcutChord
        ? await opts.translateShortcutChord(checkedParts)
        : opts.getInput === undefined
          ? await translateShortcutChordForMacOsLayout(checkedParts)
          : checkedParts
      const releaseTracking = trackHeldChord(parts)
      try {
        const isEsc = isBareEscape(parts)
        const n = repeat ?? 1
        await runOnMainLoop(async () => {
          for (let i = 0; i < n; i++) {
            if (i > 0) await sleep(8)
            if (isEsc) notifyExpectedEscape()
            await input.keys(parts)
          }
        })
      } finally {
        releaseTracking()
      }
    },

    async holdKey(keyNames: string[], durationMs: number): Promise<void> {
      const input = getInput()
      const checkedKeyNames = assertSafeKeyChord(keyNames, 'Hold key', {
        platform: 'darwin',
        allowSystemKeyCombos: opts.getAllowSystemKeyCombos?.() === true,
      })
      const safeKeyNames = opts.translateShortcutChord
        ? await opts.translateShortcutChord(checkedKeyNames)
        : opts.getInput === undefined
          ? await translateShortcutChordForMacOsLayout(checkedKeyNames)
          : checkedKeyNames
      const releaseTracking = trackHeldChord(safeKeyNames)
      const pressed: string[] = []
      let orphaned = false
      try {
        await runOnMainLoop(async () => {
          for (const k of safeKeyNames) {
            if (orphaned) return
            // Bare Escape: notify the CGEventTap so it doesn't fire the
            // abort callback for a model-synthesized press. Same as key().
            if (isBareEscape([k])) {
              notifyExpectedEscape()
            }
            await input.key(k, 'press')
            pressed.push(k)
          }
        })
        await sleep(durationMs)
      } finally {
        orphaned = true
        try {
          await runOnMainLoop(() => releasePressed(input, pressed))
        } finally {
          releaseTracking()
        }
      }
    },

    async type(
      text: string,
      typeOpts: { viaClipboard: boolean },
    ): Promise<void> {
      const input = getInput()
      if (typeOpts.viaClipboard) {
        await runOnMainLoop(() => typeViaClipboard(input, text))
        return
      }
      const chars = [...text]
      for (const ch of chars) {
        assertSafeKeyChord([ch], 'Typed text', {
          platform: 'darwin',
          allowSystemKeyCombos: opts.getAllowSystemKeyCombos?.() === true,
        })
      }
      const releaseTracking = trackHeldChord(chars)
      try {
        await input.typeText(text)
      } finally {
        releaseTracking()
      }
    },

    readClipboard: readClipboardViaPbpaste,

    writeClipboard: writeClipboardViaPbcopy,

    // ── Mouse ────────────────────────────────────────────────────────────

    async moveMouse(x: number, y: number): Promise<void> {
      await moveAndSettle(getInput(), x, y)
    },

    /**
     * Move, then click. Modifiers are press/release bracketed via withModifiers
     * — same pattern as Cowork. AppKit computes NSEvent.clickCount from timing
     * + position proximity, so double/triple click work without setting the
     * CGEvent clickState field. key() inside withModifiers needs the pump;
     * the modifier-less path doesn't.
     */
    async click(
      x: number,
      y: number,
      button: 'left' | 'right' | 'middle',
      count: 1 | 2 | 3,
      modifiers?: string[],
    ): Promise<void> {
      const safeMods =
        modifiers !== undefined && modifiers.length > 0
          ? assertSafeKeyChord(modifiers, 'Key chord', {
              platform: 'darwin',
              allowSystemKeyCombos: opts.getAllowSystemKeyCombos?.() === true,
            })
          : undefined
      const releaseTracking =
        safeMods !== undefined ? trackHeldChord(safeMods) : undefined
      try {
        const input = getInput()
        if (
          lastMenuBarPoint &&
          lastMenuBarPoint.x === x &&
          lastMenuBarPoint.y === y
        ) {
          const menuBarPt = lastMenuBarPoint
          lastMenuBarPoint = undefined
          const front = input.getFrontmostAppInfo()
          const frontmostIsFullTier = isFrontmostAppFullTier(
            front,
            opts.getAllowedApps?.(),
            lastAllowedBundleIds,
          )
          const cuWithAppScoped = cu as typeof cu & {
            appScoped?: { frontmostPid?: () => number | null }
          }
          const inlineFrontPid =
            front &&
            'pid' in front &&
            typeof (front as { pid?: unknown }).pid === 'number'
              ? (front as { pid: number }).pid
              : null
          const hasCustomInputWithoutPidHooks =
            opts.getInput !== undefined &&
            opts.queryFrontmostPid === undefined &&
            opts.queryMenuBarOwnerPid === undefined &&
            typeof cuWithAppScoped.appScoped?.frontmostPid !== 'function' &&
            inlineFrontPid === null

          const frontmostPid: number | null = opts.queryFrontmostPid
            ? await opts.queryFrontmostPid()
            : typeof cuWithAppScoped.appScoped?.frontmostPid === 'function'
              ? cuWithAppScoped.appScoped.frontmostPid()
              : inlineFrontPid !== null
                ? inlineFrontPid
                : process.platform === 'darwin' &&
                    !hasCustomInputWithoutPidHooks
                  ? await queryMacOsFrontmostPid()
                  : null

          const menuOwnerPid: number | null | undefined =
            opts.queryMenuBarOwnerPid
              ? await opts.queryMenuBarOwnerPid(menuBarPt)
              : process.platform === 'darwin' &&
                  !hasCustomInputWithoutPidHooks &&
                  frontmostPid !== null
                ? await queryMacOsMenuBarOwnerPid(
                    menuBarPt,
                    cu.display.listAll(),
                  )
                : undefined

          const enforceOwnerCheck =
            menuOwnerPid !== undefined && frontmostPid !== null
          let resolvedMenuOwnerPid = menuOwnerPid ?? null
          if (
            enforceOwnerCheck &&
            resolvedMenuOwnerPid !== null &&
            typeof cu.apps.listRunning === 'function'
          ) {
            const running = cu.apps.listRunning() as Array<{ pid?: number }>
            const hasPids = running.some(
              r => typeof r.pid === 'number' && r.pid > 0,
            )
            if (hasPids && !running.some(r => r.pid === resolvedMenuOwnerPid)) {
              resolvedMenuOwnerPid = -1
            }
          }
          checkMacOsMenuBarAction({
            frontmostIsFullTier,
            menuOwnerPid: resolvedMenuOwnerPid,
            frontmostPid,
            enforceOwnerCheck,
          })
        }
        await moveAndSettle(input, x, y)
        if (opts.checkDwellEnabled) {
          const dwellStatus = await opts.checkDwellEnabled()
          if (dwellStatus !== 'off') {
            throw new Error(formatDwellRefusalMessage(dwellStatus))
          }
        }
        if (
          opts.windowNumberAtPoint &&
          opts.windowOwner &&
          (opts.getAllowedApps || lastAllowedBundleIds !== undefined)
        ) {
          const resolveAllowedApps = (): ReadonlyArray<
            Pick<AppGrant, 'bundleId' | 'displayName' | 'tier'>
          > =>
            opts.getAllowedApps?.() ??
            lastAllowedBundleIds?.map(bundleId => ({
              bundleId,
              displayName: bundleId,
            })) ??
            []
          const windowDecision = await verifyWindowAtPressPoint(
            { x, y },
            {
              windowNumberAtPoint: opts.windowNumberAtPoint,
              windowOwner: opts.windowOwner,
              getAllowedApps: resolveAllowedApps,
              findWaitingSession: opts.findWaitingSession,
            },
            { afterAClick: count > 1 },
          )
          if (!windowDecision.allowed) {
            throw new Error(windowDecision.message)
          }
        }
        if (
          cachedPointOwners.some(c => c.x === x && c.y === y) &&
          typeof input.mouseLocation === 'function'
        ) {
          const actual = await input.mouseLocation()
          assertPointerAtTarget({ x, y }, actual)
        }
        if (safeMods && safeMods.length > 0) {
          await runOnMainLoop(() =>
            withModifiers(input, safeMods, () =>
              input.mouseButton(button, 'click', count),
            ),
          )
        } else {
          await input.mouseButton(button, 'click', count)
        }
      } finally {
        releaseTracking?.()
      }
    },

    async mouseDown(): Promise<void> {
      await requireComputerUseInput().mouseButton('left', 'press')
    },

    async mouseUp(): Promise<void> {
      await requireComputerUseInput().mouseButton('left', 'release')
    },

    async getCursorPosition(): Promise<{ x: number; y: number }> {
      return requireComputerUseInput().mouseLocation()
    },

    /**
     * `from === undefined` → drag from current cursor (training's
     * left_click_drag with start_coordinate omitted). Inner `finally`: the
     * button is ALWAYS released even if the move throws — otherwise the
     * user's left button is stuck-pressed until they physically click.
     * 50ms sleep after press: enigo's move_mouse reads NSEvent.pressedMouseButtons
     * to decide .leftMouseDragged vs .mouseMoved; the synthetic leftMouseDown
     * needs a HID-tap round-trip to show up there.
     */
    async drag(
      from: { x: number; y: number } | undefined,
      to: { x: number; y: number },
    ): Promise<void> {
      const input = getInput()
      if (from !== undefined) {
        await moveAndSettle(input, from.x, from.y)
      }
      const startPt = from ?? (await input.mouseLocation())
      if (opts.checkDwellEnabled) {
        const dwellStatus = await opts.checkDwellEnabled()
        if (dwellStatus !== 'off') {
          throw new Error(formatDwellRefusalMessage(dwellStatus))
        }
      }
      // Official 2.1.334 (#96): re-verify window owners at both drag endpoints.
      if (cachedPointOwners.length > 0) {
        await verifyDragEndpointOwners(
          [to, startPt],
          cachedPointOwners,
          queryMacOsWindowOwnerAtPoint,
        )
      }
      await input.mouseButton('left', 'press')
      await sleep(MOVE_SETTLE_MS)
      try {
        await animatedMove(input, to.x, to.y, getMouseAnimationEnabled())
      } finally {
        await input.mouseButton('left', 'release')
      }
    },

    /**
     * Move first, then scroll each axis. Vertical-first — it's the common
     * axis; a horizontal failure shouldn't lose the vertical.
     */
    async scroll(x: number, y: number, dx: number, dy: number): Promise<void> {
      const input = requireComputerUseInput()
      await moveAndSettle(input, x, y)
      if (dy !== 0) {
        await input.mouseScroll(dy, 'vertical')
      }
      if (dx !== 0) {
        await input.mouseScroll(dx, 'horizontal')
      }
    },

    // ── App management ───────────────────────────────────────────────────

    async getFrontmostApp(): Promise<FrontmostApp | null> {
      // When HWND is bound on Windows, operations go through SendMessage
      // and don't touch the real foreground. Return the first allowed app
      // so the frontmost gate in toolCalls.ts passes — the real foreground
      // is irrelevant since we never touch it.
      const info = getInput().getFrontmostAppInfo()
      if (!info || !info.bundleId) return null
      return { bundleId: info.bundleId, displayName: info.appName }
    },

    async getKeyFocusApp(): Promise<FrontmostApp | 'unknown_process' | null> {
      const input = getInput() as Input & {
        cuKeyFocusApp?: () => {
          pid: number
          bundleId?: string | null
          appName?: string | null
        } | null
      }
      if (typeof input.cuKeyFocusApp !== 'function') {
        const info = input.getFrontmostAppInfo()
        if (!info || !info.bundleId) return null
        return { bundleId: info.bundleId, displayName: info.appName }
      }
      const frontBundle = input.getFrontmostAppInfo()?.bundleId
      const focused = input.cuKeyFocusApp()
      if (!focused) return null
      if (!focused.bundleId) {
        logForDebugging(
          `[computer-use] key-focus owner pid ${focused.pid} has no bundle id`,
        )
        return 'unknown_process'
      }
      if (focused.bundleId === frontBundle) {
        const rechecked = input.getFrontmostAppInfo()?.bundleId
        if (rechecked !== frontBundle) return null
      }
      return {
        bundleId: focused.bundleId,
        displayName: focused.appName ?? focused.bundleId,
      }
    },

    async appUnderPoint(
      x: number,
      y: number,
    ): Promise<{ bundleId: string; displayName: string } | null> {
      const hit = await cu.apps.appUnderPoint(x, y)
      cachedPointOwners = cachedPointOwners
        .filter(c => c.x !== x || c.y !== y)
        .slice(-1)
      if (hit && hit.bundleId) {
        if (hit.bundleId === SYSTEM_MENU_BAR_BUNDLE_ID) {
          lastMenuBarPoint = { x, y }
        } else {
          cachedPointOwners.push({ x, y, owner: hit.bundleId })
        }
      }
      return hit
    },

    async listInstalledApps(): Promise<InstalledApp[]> {
      // `ComputerUseInstalledApp` is `{bundleId, displayName, path}`.
      // `InstalledApp` adds optional `iconDataUrl` — left unpopulated;
      // the approval dialog fetches lazily via getAppIcon() below.
      return drainRunLoop(() => cu.apps.listInstalled())
    },

    async getAppIcon(path: string): Promise<string | undefined> {
      return cu.apps.iconDataUrl(path) ?? undefined
    },

    async listRunningApps(): Promise<RunningApp[]> {
      return cu.apps.listRunning()
    },

    async openApp(bundleId: string): Promise<void> {
      await cu.apps.open(bundleId)
    },
  }
}

/**
 * Module-level export (not on the executor object) — called at turn-end from
 * `stopHooks.ts` / `query.ts`, outside the executor lifecycle. Fire-and-forget
 * at the call site; the caller `.catch()`es.
 */
export async function unhideComputerUseApps(
  bundleIds: readonly string[],
): Promise<void> {
  if (bundleIds.length === 0) return
  if (process.platform !== 'darwin') return // non-macOS: no-op
  const cu = requireComputerUseSwift()
  await cu.apps.unhide([...bundleIds])
}

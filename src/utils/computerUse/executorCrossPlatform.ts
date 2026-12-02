/**
 * Cross-platform (Windows/Linux) ComputerExecutor implementation.
 *
 * Unlike the macOS executor which uses @ant native modules + drainRunLoop +
 * CGEventTap, this executor delegates everything to src/utils/computerUse/platforms/.
 *
 * All operations go through the platform abstraction:
 * - Input: SendMessage (HWND-bound, no focus steal)
 * - Screenshot: PrintWindow (per-window JPEG)
 * - Display: platform-native enumeration
 * - Apps: platform-native listing/launching
 *
 * No drainRunLoop, no CGEventTap, no pbcopy/pbpaste, no @ant packages.
 *
 * ── Coordinate model (bound-window mode) ─────────────────────────────────
 *
 * When an HWND is bound, screenshots come from PrintWindow (the bound window),
 * NOT from the display. This means:
 *   - Image pixel coords ARE window coords (1:1 after scaleCoord)
 *   - displayWidth/displayHeight are set to the IMAGE dimensions so scaleCoord
 *     returns raw image coords unchanged
 *   - originX/originY are 0 (not the display origin)
 *   - For clicks, we subtract the non-client area offset (title bar + border)
 *     so WM_LBUTTONDOWN receives client-relative coords
 */

import { spawn, spawnSync } from 'node:child_process'
import type {
  ComputerExecutor,
  DisplayGeometry,
  FrontmostApp,
  InstalledApp,
  ResolvePrepareCaptureResult,
  RunningApp,
  ScreenshotResult,
} from '@ant/computer-use-mcp'

import { logForDebugging } from '../debug.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import { sleep } from '../sleep.js'
import { CLI_CU_CAPABILITIES, CLI_HOST_BUNDLE_ID } from './common.js'
import { assertSafeKeyChord, trackHeldChord } from './keyChordSafety.js'
import { validateHwnd } from './win32/shared.js'
import { loadPlatform, type WindowAction } from './platforms/index.js'

// ---------------------------------------------------------------------------
// Helpers for HWND-bound mode
// ---------------------------------------------------------------------------

/** Get the bound HWND string, or null */
function getBoundHwndStr(): string | null {
  if (process.platform !== 'win32') return null
  try {
    const { getBoundHwnd } =
      require('./platforms/win32.js') as typeof import('./platforms/win32.js')
    return getBoundHwnd()
  } catch {
    return null
  }
}

/** Check if we're in HWND-bound mode (Windows only) */
function isBound(): boolean {
  return getBoundHwndStr() !== null
}

/**
 * Get the non-client area offset (title bar height, left border width).
 * Returns {dx, dy} to subtract from window coords → client coords.
 * For WinUI apps with custom title bars, this may be (0, 0).
 */
function getNonClientOffset(): { dx: number; dy: number } {
  if (process.platform !== 'win32') return { dx: 0, dy: 0 }
  try {
    const { getBoundHwnd } =
      require('./platforms/win32.js') as typeof import('./platforms/win32.js')
    const hwnd = getBoundHwnd()
    if (!hwnd) return { dx: 0, dy: 0 }

    validateHwnd(hwnd)

    const result = spawnSync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class NcCalc {
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr h, ref POINT p);
    [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
    [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
}
'@
$h = [IntPtr]::new([long]${hwnd})
$wr = New-Object NcCalc+RECT
$cr = New-Object NcCalc+RECT
[NcCalc]::GetWindowRect($h, [ref]$wr) | Out-Null
[NcCalc]::GetClientRect($h, [ref]$cr) | Out-Null
$pt = New-Object NcCalc+POINT
$pt.X = 0; $pt.Y = 0
[NcCalc]::ClientToScreen($h, [ref]$pt) | Out-Null
"$($pt.X - $wr.L),$($pt.Y - $wr.T)"
`,
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    const out = result.stdout ? result.stdout.toString('utf8').trim() : ''
    const [dxStr, dyStr] = out.split(',')
    const dx = Number(dxStr) || 0
    const dy = Number(dyStr) || 0
    return { dx, dy }
  } catch {
    return { dx: 0, dy: 0 }
  }
}

// Cache non-client offset per host (recalculate on bind change)
type NcOffsetHostState = {
  ncOffset: { dx: number; dy: number } | null
  ncOffsetHwnd: string | null
}

const ncOffsetHostSlot = new HostSlot<NcOffsetHostState>(() => ({
  ncOffset: null,
  ncOffsetHwnd: null,
}))

function clearCachedNcOffset(): void {
  const state = ncOffsetHostSlot.of(getBootstrapSessionHost())
  state.ncOffset = null
  state.ncOffsetHwnd = null
}

function getCachedNcOffset(): { dx: number; dy: number } {
  if (process.platform !== 'win32') return { dx: 0, dy: 0 }
  try {
    const { getBoundHwnd } =
      require('./platforms/win32.js') as typeof import('./platforms/win32.js')
    const hwnd = getBoundHwnd()
    if (!hwnd) return { dx: 0, dy: 0 }
    const state = ncOffsetHostSlot.of(getBootstrapSessionHost())
    if (state.ncOffset && state.ncOffsetHwnd === hwnd) return state.ncOffset
    state.ncOffset = getNonClientOffset()
    state.ncOffsetHwnd = hwnd
    return state.ncOffset
  } catch {
    return { dx: 0, dy: 0 }
  }
}

/**
 * Capture the accessibility tree for the bound window (Windows only).
 * Returns compact text for the model, or undefined if not available.
 */
function getAccessibilityText(): string | undefined {
  if (process.platform !== 'win32' || !isBound()) return undefined
  try {
    const { getBoundHwnd } =
      require('./platforms/win32.js') as typeof import('./platforms/win32.js')
    const hwnd = getBoundHwnd()
    if (!hwnd) return undefined
    const { captureAccessibilitySnapshot } =
      require('./win32/accessibilitySnapshot.js') as typeof import('./win32/accessibilitySnapshot.js')
    const snap = captureAccessibilitySnapshot(hwnd)
    if (!snap || !snap.text) return undefined
    return snap.text
  } catch {
    return undefined
  }
}

/**
 * Augment a raw screenshot result with the metadata scaleCoord needs.
 * When HWND-bound: set displayWidth = imageWidth so coords map 1:1.
 * Also captures accessibility snapshot on Windows for GUI element awareness.
 */
function augmentScreenshot(
  raw: { base64: string; width: number; height: number },
  display: { width: number; height: number; displayId?: number },
): ScreenshotResult {
  if (isBound()) {
    const accessibilityText = getAccessibilityText()
    return {
      base64: raw.base64,
      width: raw.width,
      height: raw.height,
      displayWidth: raw.width,
      displayHeight: raw.height,
      originX: 0,
      originY: 0,
      accessibilityText,
    }
  }
  return {
    base64: raw.base64,
    width: raw.width,
    height: raw.height,
    displayWidth: display.width,
    displayHeight: display.height,
    originX: 0,
    originY: 0,
  }
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

/**
 * P1-E6(a): Build Windows terminal launch argv safely.
 * - For Windows Terminal (`wt`): rejects CR/LF and `;` (wt command delimiter)
 *   in `cwd`, and inserts `'--'` before `'powershell'`.
 * - For `cmd`: rejects CR/LF injection in `cmd`.
 * - For `powershell` / `wt`: encodes command via UTF-16LE `-EncodedCommand`.
 */
export function buildWindowsTerminalLaunchSpec(
  terminalKind: 'wt' | 'cmd' | 'powershell',
  cmd: string,
  cwd: string,
): { spawnProgram: string; spawnArgs: string[] } | null {
  const encodedCmd = Buffer.from(cmd, 'utf16le').toString('base64')
  let spawnProgram: string
  let spawnArgs: string[]
  if (terminalKind === 'wt') {
    if (/[\r\n;]/.test(cwd)) {
      return null
    }
    spawnProgram = 'wt'
    spawnArgs = [
      '-d',
      cwd,
      '--',
      'powershell',
      '-NoExit',
      '-EncodedCommand',
      encodedCmd,
    ]
  } else if (terminalKind === 'cmd') {
    if (/[\r\n]/.test(cmd)) {
      return null
    }
    spawnProgram = 'cmd.exe'
    spawnArgs = ['/k', cmd]
  } else {
    spawnProgram = 'powershell'
    spawnArgs = ['-NoExit', '-EncodedCommand', encodedCmd]
  }
  return { spawnProgram, spawnArgs }
}

export function createCrossPlatformExecutor(opts: {
  getMouseAnimationEnabled: () => boolean
  getHideBeforeActionEnabled: () => boolean
  getAllowSystemKeyCombos?: () => boolean
  /** Optional test injection hook for platform input/display/screenshot backend. */
  platformOverride?: ReturnType<typeof loadPlatform>
}): ComputerExecutor {
  const platform = opts.platformOverride ?? loadPlatform()

  logForDebugging(
    `[computer-use] cross-platform executor for ${process.platform}`,
  )

  const heldVirtualKeys = new Map<
    string,
    { vk: number; releaseTracking: () => void }
  >()

  const releaseAllVirtualHeldKeys = (): void => {
    if (heldVirtualKeys.size === 0) return
    const hwnd = process.platform === 'win32' ? getBoundHwndStr() : null
    let wm: typeof import('./win32/windowMessage.js') | null = null
    if (hwnd) {
      try {
        wm =
          require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')
      } catch {
        wm = null
      }
    }
    for (const entry of heldVirtualKeys.values()) {
      try {
        if (hwnd && wm && entry.vk) {
          wm.sendKey(hwnd, entry.vk, 'up')
        }
      } catch {
        // Best-effort key release on unbind/rebind
      } finally {
        entry.releaseTracking()
      }
    }
    heldVirtualKeys.clear()
  }

  const executor: ComputerExecutor = {
    capabilities: {
      ...CLI_CU_CAPABILITIES,
      hostBundleId: CLI_HOST_BUNDLE_ID,
    },

    // ── Pre-action (no-op on non-macOS) ──────────────────────────────────

    async prepareForAction(): Promise<string[]> {
      return []
    },

    async previewHideSet(): Promise<
      Array<{ bundleId: string; displayName: string }>
    > {
      return []
    },

    // ── Display ──────────────────────────────────────────────────────────

    async getDisplaySize(displayId?: number): Promise<DisplayGeometry> {
      const d = platform.display.getSize(displayId)
      return {
        ...d,
        scaleFactor: d.scaleFactor ?? 1,
        displayId: d.displayId ?? 0,
        originX: 0,
        originY: 0,
      }
    },

    async listDisplays(): Promise<DisplayGeometry[]> {
      return platform.display
        .listAll()
        .map(d => ({ ...d, originX: 0, originY: 0 }))
    },

    async findWindowDisplays(
      bundleIds: string[],
    ): Promise<Array<{ bundleId: string; displayIds: number[] }>> {
      return bundleIds.map(b => ({ bundleId: b, displayIds: [0] }))
    },

    // ── Screenshot ───────────────────────────────────────────────────────

    async resolvePrepareCapture(opts: {
      allowedBundleIds: string[]
      preferredDisplayId?: number
      autoResolve: boolean
      doHide?: boolean
    }): Promise<ResolvePrepareCaptureResult> {
      const d = platform.display.getSize(opts.preferredDisplayId)
      const raw = await platform.screenshot.captureScreen(
        opts.preferredDisplayId,
      )
      const shot = augmentScreenshot(raw, d)
      return {
        ...shot,
        hidden: [],
        displayId: opts.preferredDisplayId ?? d.displayId ?? 0,
      }
    },

    async screenshot(opts: {
      allowedBundleIds: string[]
      displayId?: number
    }): Promise<ScreenshotResult> {
      const d = platform.display.getSize(opts.displayId)
      const raw = await platform.screenshot.captureScreen(opts.displayId)
      return augmentScreenshot(raw, d)
    },

    async zoom(
      regionLogical: { x: number; y: number; w: number; h: number },
      _allowedBundleIds: string[],
      _displayId?: number,
    ): Promise<{ base64: string; width: number; height: number }> {
      return platform.screenshot.captureRegion(
        regionLogical.x,
        regionLogical.y,
        regionLogical.w,
        regionLogical.h,
      )
    },

    // ── Keyboard ─────────────────────────────────────────────────────────

    async key(keySequence: string, repeat?: number): Promise<void> {
      const rawParts = keySequence.split('+').filter(p => p.length > 0)
      const parts = assertSafeKeyChord(rawParts, 'Key chord', {
        platform: process.platform,
        allowSystemKeyCombos: opts.getAllowSystemKeyCombos?.() === true,
      })
      const releaseTracking = trackHeldChord(parts)
      try {
        const n = repeat ?? 1
        for (let i = 0; i < n; i++) {
          if (i > 0) await sleep(8)
          await platform.input.keys(parts)
        }
      } finally {
        releaseTracking()
      }
    },

    async holdKey(keyNames: string[], durationMs: number): Promise<void> {
      const safeKeyNames = assertSafeKeyChord(keyNames, 'Hold key', {
        platform: process.platform,
        allowSystemKeyCombos: opts.getAllowSystemKeyCombos?.() === true,
      })
      const releaseTracking = trackHeldChord(safeKeyNames)
      const pressed: string[] = []
      try {
        for (const k of safeKeyNames) {
          await platform.input.key(k, 'press')
          pressed.push(k)
        }
        await sleep(durationMs)
      } finally {
        try {
          let k: string | undefined
          while ((k = pressed.pop()) !== undefined) {
            try {
              await platform.input.key(k, 'release')
            } catch {
              // Swallow release errors so remaining keys & tracking still release.
            }
          }
        } finally {
          releaseTracking()
        }
      }
    },

    async type(text: string, _opts: { viaClipboard: boolean }): Promise<void> {
      const chars = [...text]
      for (const ch of chars) {
        assertSafeKeyChord([ch], 'Typed text', {
          platform: process.platform,
          allowSystemKeyCombos: opts.getAllowSystemKeyCombos?.() === true,
        })
      }
      const releaseTracking = trackHeldChord(chars)
      try {
        await platform.input.typeText(text)
      } finally {
        releaseTracking()
      }
    },

    async readClipboard(): Promise<string> {
      const maxBuffer = 32 * 1024 * 1024
      if (process.platform === 'win32') {
        const result = spawnSync(
          'powershell',
          ['-NoProfile', '-Command', 'Get-Clipboard'],
          {
            stdio: ['ignore', 'pipe', 'pipe'],
            maxBuffer,
            windowsHide: true,
          },
        )
        if (result.error || result.status !== 0) return ''
        return result.stdout ? result.stdout.toString('utf8').trim() : ''
      }
      // Linux
      const result = spawnSync('xclip', ['-selection', 'clipboard', '-o'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer,
        windowsHide: true,
      })
      if (result.error || result.status !== 0) return ''
      return result.stdout ? result.stdout.toString('utf8').trim() : ''
    },

    async writeClipboard(text: string): Promise<void> {
      if (process.platform === 'win32') {
        // P1-E6(b): Pass clipboard payload via stdin instead of interpolating
        // into PowerShell `-Command`.
        spawnSync(
          'powershell',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            '[Console]::In.ReadToEnd() | Set-Clipboard',
          ],
          {
            input: text,
            stdio: ['pipe', 'ignore', 'ignore'],
            windowsHide: true,
          },
        )
        return
      }
      // Linux
      await new Promise<void>((resolve, reject) => {
        const proc = spawn('xclip', ['-selection', 'clipboard'], {
          stdio: ['pipe', 'ignore', 'ignore'],
          windowsHide: true,
        })
        proc.on('error', reject)
        proc.on('close', () => resolve())
        proc.stdin?.on('error', () => {})
        proc.stdin?.end(text)
      })
    },

    // ── Mouse ────────────────────────────────────────────────────────────

    async moveMouse(x: number, y: number): Promise<void> {
      await platform.input.moveMouse(x, y)
    },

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
              platform: process.platform,
              allowSystemKeyCombos: opts.getAllowSystemKeyCombos?.() === true,
            })
          : undefined
      const releaseTracking =
        safeMods !== undefined ? trackHeldChord(safeMods) : undefined
      const pressed: string[] = []

      let clickX = Math.round(x)
      let clickY = Math.round(y)

      // When HWND-bound: scaleCoord gives us window coords (1:1 from image).
      // Subtract non-client offset to get client-area coords for WM_LBUTTONDOWN.
      if (isBound()) {
        const nc = getCachedNcOffset()
        clickX -= nc.dx
        clickY -= nc.dy
        logForDebugging(
          `[computer-use] click(${Math.round(x)},${Math.round(y)}) → client(${clickX},${clickY}) [nc offset: ${nc.dx},${nc.dy}]`,
        )
      }

      try {
        if (safeMods) {
          for (const mod of safeMods) {
            await platform.input.key(mod, 'press')
            pressed.push(mod)
          }
        }
        for (let i = 0; i < count; i++) {
          await platform.input.click(clickX, clickY, button)
        }
      } finally {
        try {
          let mod: string | undefined
          while ((mod = pressed.pop()) !== undefined) {
            try {
              await platform.input.key(mod, 'release')
            } catch {
              // Swallow release errors so remaining modifiers & tracking still release.
            }
          }
        } finally {
          releaseTracking?.()
        }
      }
    },

    async mouseDown(): Promise<void> {
      if (isBound() && process.platform === 'win32') {
        const { getBoundHwnd } =
          require('./platforms/win32.js') as typeof import('./platforms/win32.js')
        const hwnd = getBoundHwnd()
        if (hwnd) {
          const { sendMouseDown } =
            require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')
          const pos = await platform.input.mouseLocation()
          sendMouseDown(hwnd, pos.x, pos.y)
          return
        }
      }
      // Unbound: SendInput with MOUSEEVENTF_LEFTDOWN
      if (process.platform === 'win32') {
        spawnSync(
          'powershell',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Add-Type -Language CSharp @'
using System; using System.Runtime.InteropServices;
public class MDown {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public int mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  [DllImport("user32.dll",SetLastError=true)] public static extern uint SendInput(uint n, INPUT[] i, int cb);
}
'@
$i = New-Object MDown+INPUT; $i.type=0; $i.u.mi.dwFlags=0x0002; [MDown]::SendInput(1, @($i), [Runtime.InteropServices.Marshal]::SizeOf($i)) | Out-Null`,
          ],
          {
            stdio: 'ignore',
            windowsHide: true,
          },
        )
        return
      }
    },

    async mouseUp(): Promise<void> {
      if (isBound() && process.platform === 'win32') {
        const { getBoundHwnd } =
          require('./platforms/win32.js') as typeof import('./platforms/win32.js')
        const hwnd = getBoundHwnd()
        if (hwnd) {
          const { sendMouseUp } =
            require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')
          const pos = await platform.input.mouseLocation()
          sendMouseUp(hwnd, pos.x, pos.y)
          return
        }
      }
      // Unbound: SendInput with MOUSEEVENTF_LEFTUP
      if (process.platform === 'win32') {
        spawnSync(
          'powershell',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `Add-Type -Language CSharp @'
using System; using System.Runtime.InteropServices;
public class MUp {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public int mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; [FieldOffset(0)] public HARDWAREINPUT hi; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTUNION u; }
  [DllImport("user32.dll",SetLastError=true)] public static extern uint SendInput(uint n, INPUT[] i, int cb);
}
'@
$i = New-Object MUp+INPUT; $i.type=0; $i.u.mi.dwFlags=0x0004; [MUp]::SendInput(1, @($i), [Runtime.InteropServices.Marshal]::SizeOf($i)) | Out-Null`,
          ],
          {
            stdio: 'ignore',
            windowsHide: true,
          },
        )
        return
      }
    },

    async getCursorPosition(): Promise<{ x: number; y: number }> {
      return platform.input.mouseLocation()
    },

    async drag(
      from: { x: number; y: number } | undefined,
      to: { x: number; y: number },
    ): Promise<void> {
      if (isBound() && process.platform === 'win32') {
        const { getBoundHwnd } =
          require('./platforms/win32.js') as typeof import('./platforms/win32.js')
        const hwnd = getBoundHwnd()
        if (hwnd) {
          const { sendMouseDown, sendMouseMove, sendMouseUp } =
            require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')
          const nc = getCachedNcOffset()
          if (from) {
            const fx = Math.round(from.x) - nc.dx
            const fy = Math.round(from.y) - nc.dy
            sendMouseDown(hwnd, fx, fy)
          }
          await sleep(50)
          const tx = Math.round(to.x) - nc.dx
          const ty = Math.round(to.y) - nc.dy
          sendMouseMove(hwnd, tx, ty)
          await sleep(16)
          sendMouseUp(hwnd, tx, ty)
          return
        }
      }
      // Unbound: press at from, move to to, release
      if (from) {
        await platform.input.moveMouse(from.x, from.y)
        await sleep(16)
      }
      // mouseDown
      await executor.mouseDown()
      await sleep(50)
      await platform.input.moveMouse(to.x, to.y)
      await sleep(16)
      // mouseUp
      await executor.mouseUp()
    },

    async scroll(
      _x: number,
      _y: number,
      dx: number,
      dy: number,
    ): Promise<void> {
      if (dy !== 0) await platform.input.scroll(dy, 'vertical')
      if (dx !== 0) await platform.input.scroll(dx, 'horizontal')
    },

    // ── App management ───────────────────────────────────────────────────

    async getFrontmostApp(): Promise<FrontmostApp | null> {
      // When HWND is bound, return a synthetic identity
      // so the frontmost gate passes (operations target bound window, not foreground)
      if (isBound()) {
        return { bundleId: 'cu-bound-window', displayName: 'Bound Window' }
      }
      const info = platform.apps.getFrontmostApp()
      if (!info) return null
      return { bundleId: info.id, displayName: info.appName }
    },

    async appUnderPoint(
      _x: number,
      _y: number,
    ): Promise<{ bundleId: string; displayName: string } | null> {
      return null
    },

    async listInstalledApps(): Promise<InstalledApp[]> {
      return (await platform.apps.listInstalled()).map(a => ({
        bundleId: a.id,
        displayName: a.displayName,
        path: a.path,
      }))
    },

    async getAppIcon(_path: string): Promise<string | undefined> {
      return undefined
    },

    async listRunningApps(): Promise<RunningApp[]> {
      return platform.apps.listRunning().map(w => ({
        bundleId: w.id,
        displayName: w.title,
      }))
    },

    async openApp(bundleId: string): Promise<void> {
      await platform.apps.open(bundleId)
      // Invalidate NC offset cache on new bind
      clearCachedNcOffset()
    },

    // ── Window management (Windows only) ──────────────────────────────
    async manageWindow(action: string, opts?): Promise<boolean> {
      if (!platform.windowManagement) return false
      const result = platform.windowManagement.manageWindow(
        action as WindowAction,
        opts,
      )
      // Invalidate NC offset cache on window state change
      clearCachedNcOffset()
      return result
    },

    async getWindowRect(): Promise<{
      x: number
      y: number
      width: number
      height: number
    } | null> {
      if (!platform.windowManagement) return null
      return platform.windowManagement.getWindowRect()
    },

    // ── Open terminal + launch agent ─────────────────────────────────
    async openTerminal(opts: {
      agent: 'claude' | 'codex' | 'gemini' | 'custom'
      command?: string
      terminal?: 'wt' | 'powershell' | 'cmd'
      workingDirectory?: string
    }): Promise<{ hwnd: string; title: string; launched: boolean } | null> {
      if (process.platform !== 'win32') return null
      try {
        const { listWindows: enumWindows } =
          require('@ant/computer-use-swift/win32/windowEnum') as typeof import('@ant/computer-use-swift/win32/windowEnum')
        const { bindWindow } =
          require('./platforms/win32.js') as typeof import('./platforms/win32.js')

        const agentCmd: Record<string, string> = {
          claude: 'claude',
          codex: 'codex',
          gemini: 'gemini',
          custom: opts.command ?? '',
        }
        const cmd = agentCmd[opts.agent]
        if (!cmd) return null

        // Snapshot current windows
        const beforeHwnds = new Set(enumWindows().map(w => w.hwnd))
        const cwd = opts.workingDirectory ?? process.cwd()

        // Launch the requested terminal window directly via CreateProcess with
        // cwd passed out-of-band; PowerShell/wt use UTF-16LE -EncodedCommand
        // to avoid nested quote interpolation, wt rejects CR/LF/`;` in cwd and
        // terminates wt options with `--`, and cmd rejects CR/LF injection.
        const terminalKind = opts.terminal ?? 'powershell'
        const launchSpec = buildWindowsTerminalLaunchSpec(
          terminalKind,
          cmd,
          cwd,
        )
        if (!launchSpec) {
          return null
        }
        const { spawnProgram, spawnArgs } = launchSpec
        const child = spawn(spawnProgram, spawnArgs, {
          cwd,
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        })
        child.on('error', () => {})
        child.unref()

        // Poll for new terminal window (up to 5s)
        let newHwnd: string | null = null
        let newTitle = ''
        for (let i = 0; i < 25; i++) {
          await sleep(200)
          for (const w of enumWindows()) {
            if (!beforeHwnds.has(w.hwnd)) {
              const t = w.title.toLowerCase()
              if (
                t.includes('terminal') ||
                t.includes('powershell') ||
                t.includes('cmd') ||
                t.includes('command prompt') ||
                t.includes(cmd.toLowerCase())
              ) {
                newHwnd = w.hwnd
                newTitle = w.title
                break
              }
            }
          }
          if (newHwnd) break
        }
        if (!newHwnd) return null

        // Bind to new terminal
        const win = enumWindows().find(w => w.hwnd === newHwnd)
        bindWindow(newHwnd, win?.pid)
        clearCachedNcOffset()

        // Wait for agent to initialize
        await sleep(2000)
        return { hwnd: newHwnd, title: newTitle, launched: true }
      } catch {
        return null
      }
    },

    // ── Window binding (Windows only) ───────────────────────────────
    async bindToWindow(query: { hwnd?: string; title?: string; pid?: number }) {
      if (process.platform !== 'win32') return null
      const { bindWindow } =
        require('./platforms/win32.js') as typeof import('./platforms/win32.js')
      const { listWindows: enumWindows } =
        require('@ant/computer-use-swift/win32/windowEnum') as typeof import('@ant/computer-use-swift/win32/windowEnum')
      const windows = enumWindows()

      let target:
        | {
            hwnd: string
            pid: number
            title: string
            executablePath?: string
            processName?: string
          }
        | undefined
      if (query.hwnd) {
        target = windows.find(w => w.hwnd === query.hwnd)
      } else if (query.title) {
        const lower = query.title.toLowerCase()
        target = windows.find(w => w.title.toLowerCase().includes(lower))
      } else if (query.pid) {
        target = windows.find(w => w.pid === query.pid)
      }

      if (!target) return null
      releaseAllVirtualHeldKeys()
      bindWindow(target.hwnd, target.pid)
      clearCachedNcOffset()
      return target
    },

    async unbindFromWindow() {
      if (process.platform !== 'win32') return
      releaseAllVirtualHeldKeys()
      const { unbindWindow } =
        require('./platforms/win32.js') as typeof import('./platforms/win32.js')
      unbindWindow()
      clearCachedNcOffset()
    },

    async hasBoundWindow() {
      return isBound()
    },

    async getBindingStatus() {
      if (process.platform !== 'win32') return null
      const { getBoundHwnd } =
        require('./platforms/win32.js') as typeof import('./platforms/win32.js')
      const hwnd = getBoundHwnd()
      if (!hwnd) return { bound: false }
      const { listWindows: enumWindows } =
        require('@ant/computer-use-swift/win32/windowEnum') as typeof import('@ant/computer-use-swift/win32/windowEnum')
      const windows = enumWindows()
      const win = windows.find(w => w.hwnd === hwnd)
      const rect = platform.windowManagement?.getWindowRect() ?? undefined
      return {
        bound: true,
        hwnd,
        title: win?.title,
        pid: win?.pid,
        executablePath: win?.executablePath,
        processName: win?.processName,
        rect: rect ?? undefined,
      }
    },

    async listVisibleWindows() {
      if (process.platform !== 'win32') return []
      const { listWindows: enumWindows } =
        require('@ant/computer-use-swift/win32/windowEnum') as typeof import('@ant/computer-use-swift/win32/windowEnum')
      return enumWindows()
    },

    // ── Status indicator ──────────────────────────────────────────────
    async statusIndicator(
      action: 'show' | 'hide' | 'status',
      message?: string,
    ) {
      if (process.platform !== 'win32') return { active: false }
      try {
        const ind =
          require('./win32/inputIndicator.js') as typeof import('./win32/inputIndicator.js')
        if (action === 'show' && message) {
          ind.updateIndicator(message)
          return { active: true, message }
        }
        if (action === 'hide') {
          ind.hideIndicator()
          return { active: false }
        }
        // status
        return { active: isBound() }
      } catch {
        return { active: false }
      }
    },

    // ── Virtual keyboard (PostMessage to bound window only) ────────────
    // Key events use PostMessage + correct lParam (scan code via MapVirtualKeyW).
    // This is required for Windows Terminal / ConPTY to correctly translate
    // WM_KEYDOWN/WM_KEYUP into console input events.
    async virtualKeyboard(opts: {
      action: 'type' | 'combo' | 'press' | 'release' | 'hold'
      text: string
      duration?: number
      repeat?: number
    }): Promise<boolean> {
      if (process.platform !== 'win32' || !isBound()) return false
      try {
        const hwnd = getBoundHwndStr()
        if (!hwnd) return false
        const wm =
          require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')
        const { VK_MAP } =
          require('./win32/shared.js') as typeof import('./win32/shared.js')
        const repeat = opts.repeat ?? 1

        for (let r = 0; r < repeat; r++) {
          if (r > 0) await sleep(30)

          switch (opts.action) {
            case 'type':
              wm.sendText(hwnd, opts.text)
              break

            case 'combo': {
              const parts = opts.text
                .split('+')
                .map(k => k.trim())
                .filter(Boolean)
              wm.sendKeys(hwnd, parts)
              break
            }

            case 'press': {
              const lower = opts.text.toLowerCase()
              const vk =
                VK_MAP[lower] ??
                (opts.text.length === 1 ? opts.text.charCodeAt(0) : 0)
              if (vk) {
                wm.sendKey(hwnd, vk, 'down')
                if (!heldVirtualKeys.has(lower)) {
                  heldVirtualKeys.set(lower, {
                    vk,
                    releaseTracking: trackHeldChord([opts.text]),
                  })
                }
              }
              break
            }

            case 'release': {
              const lower = opts.text.toLowerCase()
              const vk =
                VK_MAP[lower] ??
                (opts.text.length === 1 ? opts.text.charCodeAt(0) : 0)
              if (vk) wm.sendKey(hwnd, vk, 'up')
              const tracked = heldVirtualKeys.get(lower)
              if (tracked) {
                tracked.releaseTracking()
                heldVirtualKeys.delete(lower)
              }
              break
            }

            case 'hold': {
              const parts = opts.text
                .split('+')
                .map(k => k.trim())
                .filter(Boolean)
              // Press all keys
              for (const k of parts) {
                const lower = k.toLowerCase()
                const vk =
                  VK_MAP[lower] ?? (k.length === 1 ? k.charCodeAt(0) : 0)
                if (vk) wm.sendKey(hwnd, vk, 'down')
              }
              // Hold
              await sleep((opts.duration ?? 1) * 1000)
              // Release in reverse
              for (const k of [...parts].reverse()) {
                const lower = k.toLowerCase()
                const vk =
                  VK_MAP[lower] ?? (k.length === 1 ? k.charCodeAt(0) : 0)
                if (vk) wm.sendKey(hwnd, vk, 'up')
              }
              break
            }
          }
        }
        return true
      } catch {
        return false
      }
    },

    // ── Virtual mouse (SendMessageW to bound window only) ─────────────
    async virtualMouse(opts: {
      action:
        | 'click'
        | 'double_click'
        | 'right_click'
        | 'move'
        | 'drag'
        | 'down'
        | 'up'
      x: number
      y: number
      startX?: number
      startY?: number
    }): Promise<boolean> {
      if (process.platform !== 'win32' || !isBound()) return false
      try {
        const hwnd = getBoundHwndStr()
        if (!hwnd) return false
        const wm =
          require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')
        const vc =
          require('./win32/virtualCursor.js') as typeof import('./win32/virtualCursor.js')
        const x = Math.round(opts.x)
        const y = Math.round(opts.y)

        switch (opts.action) {
          case 'click':
            vc.moveVirtualCursor(x, y, true)
            wm.sendClick(hwnd, x, y, 'left')
            break
          case 'double_click':
            vc.moveVirtualCursor(x, y, true)
            wm.sendClick(hwnd, x, y, 'left')
            await sleep(50)
            wm.sendClick(hwnd, x, y, 'left')
            break
          case 'right_click':
            vc.moveVirtualCursor(x, y, true)
            wm.sendClick(hwnd, x, y, 'right')
            break
          case 'move':
            vc.moveVirtualCursor(x, y)
            wm.sendMouseMove(hwnd, x, y)
            break
          case 'drag': {
            const sx = Math.round(opts.startX ?? x)
            const sy = Math.round(opts.startY ?? y)
            vc.moveVirtualCursor(sx, sy, true)
            wm.sendMouseDown(hwnd, sx, sy)
            await sleep(16)
            wm.sendMouseMove(hwnd, x, y)
            vc.moveVirtualCursor(x, y)
            await sleep(16)
            wm.sendMouseUp(hwnd, x, y)
            break
          }
          case 'down':
            vc.moveVirtualCursor(x, y, true)
            wm.sendMouseDown(hwnd, x, y)
            break
          case 'up':
            vc.moveVirtualCursor(x, y)
            wm.sendMouseUp(hwnd, x, y)
            break
        }
        return true
      } catch {
        return false
      }
    },

    // ── Mouse wheel scroll (WM_MOUSEWHEEL, works on Excel/browsers) ──
    async mouseWheel(
      x: number,
      y: number,
      delta: number,
      horizontal?: boolean,
    ): Promise<boolean> {
      if (process.platform !== 'win32' || !isBound()) return false
      try {
        const hwnd = getBoundHwndStr()
        if (!hwnd) return false
        // Try Python Bridge first (via bridgeClient directly)
        try {
          const bridge =
            require('./win32/bridgeClient.js') as typeof import('./win32/bridgeClient.js')
          const result = bridge.callSync<boolean>('send_mouse_wheel', {
            hwnd,
            x: Math.round(x),
            y: Math.round(y),
            delta,
            horizontal: horizontal ?? false,
          })
          if (result !== null) return true
        } catch {}
        // Fallback: windowMessage.ts (PowerShell)
        const { sendMouseWheel } =
          require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')
        return sendMouseWheel(
          hwnd,
          Math.round(x),
          Math.round(y),
          delta,
          horizontal ?? false,
        )
      } catch {
        return false
      }
    },

    // ── Window activation + prompt interaction ────────────────────────
    async activateWindow(clickX?: number, clickY?: number): Promise<boolean> {
      if (process.platform !== 'win32' || !isBound()) return false
      try {
        const { getBoundHwnd } =
          require('./platforms/win32.js') as typeof import('./platforms/win32.js')
        const hwnd = getBoundHwnd()
        if (!hwnd) return false
        // Focus: restore if minimized, bring to foreground
        if (platform.windowManagement) {
          platform.windowManagement.manageWindow('focus')
        }
        // Click to ensure keyboard focus inside the window
        const { sendClick } =
          require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')
        if (clickX !== undefined && clickY !== undefined) {
          sendClick(hwnd, clickX, clickY, 'left')
        } else {
          // Click center of client area
          const rect = platform.windowManagement?.getWindowRect()
          if (rect) {
            const nc = getCachedNcOffset()
            const cx = Math.round(rect.width / 2) - nc.dx
            const cy = Math.round(rect.height / 2) - nc.dy
            sendClick(hwnd, cx, cy, 'left')
          }
        }
        return true
      } catch {
        return false
      }
    },

    async respondToPrompt(opts: {
      responseType: 'yes' | 'no' | 'enter' | 'escape' | 'select' | 'type'
      arrowDirection?: 'up' | 'down'
      arrowCount?: number
      text?: string
    }): Promise<boolean> {
      if (process.platform !== 'win32' || !isBound()) return false
      try {
        const { getBoundHwnd } =
          require('./platforms/win32.js') as typeof import('./platforms/win32.js')
        const hwnd = getBoundHwnd()
        if (!hwnd) return false
        const wm =
          require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')

        const VK_RETURN = 0x0d
        const VK_ESCAPE = 0x1b
        const VK_UP = 0x26
        const VK_DOWN = 0x28

        switch (opts.responseType) {
          case 'yes':
            wm.sendChar(hwnd, 'y')
            await sleep(50)
            wm.sendKey(hwnd, VK_RETURN, 'down')
            wm.sendKey(hwnd, VK_RETURN, 'up')
            break
          case 'no':
            wm.sendChar(hwnd, 'n')
            await sleep(50)
            wm.sendKey(hwnd, VK_RETURN, 'down')
            wm.sendKey(hwnd, VK_RETURN, 'up')
            break
          case 'enter':
            wm.sendKey(hwnd, VK_RETURN, 'down')
            wm.sendKey(hwnd, VK_RETURN, 'up')
            break
          case 'escape':
            wm.sendKey(hwnd, VK_ESCAPE, 'down')
            wm.sendKey(hwnd, VK_ESCAPE, 'up')
            break
          case 'select': {
            const vk =
              (opts.arrowDirection ?? 'down') === 'down' ? VK_DOWN : VK_UP
            const count = opts.arrowCount ?? 1
            for (let i = 0; i < count; i++) {
              wm.sendKey(hwnd, vk, 'down')
              wm.sendKey(hwnd, vk, 'up')
              await sleep(30)
            }
            await sleep(50)
            wm.sendKey(hwnd, VK_RETURN, 'down')
            wm.sendKey(hwnd, VK_RETURN, 'up')
            break
          }
          case 'type':
            if (opts.text) {
              wm.sendText(hwnd, opts.text)
              await sleep(50)
            }
            wm.sendKey(hwnd, VK_RETURN, 'down')
            wm.sendKey(hwnd, VK_RETURN, 'up')
            break
        }
        return true
      } catch {
        return false
      }
    },

    // ── Element-targeted actions (Windows UIA) ──────────────────────────
    async clickElement(query: {
      name?: string
      role?: string
      automationId?: string
    }): Promise<boolean> {
      if (process.platform !== 'win32' || !isBound()) return false
      try {
        const { getBoundHwnd } =
          require('./platforms/win32.js') as typeof import('./platforms/win32.js')
        const hwnd = getBoundHwnd()
        if (!hwnd) return false
        const { captureAccessibilitySnapshot, findNodeInSnapshot } =
          require('./win32/accessibilitySnapshot.js') as typeof import('./win32/accessibilitySnapshot.js')
        const snap = captureAccessibilitySnapshot(hwnd)
        if (!snap) return false
        const node = findNodeInSnapshot(snap.nodes, query)
        if (!node) return false

        // Try InvokePattern first (Button, MenuItem, Link)
        const { clickElement: uiaClick } =
          require('./win32/uiAutomation.js') as typeof import('./win32/uiAutomation.js')
        // Get window title for UIA lookup
        const windows =
          require('@ant/computer-use-swift/win32/windowEnum').listWindows() as {
            hwnd: string
            title: string
          }[]
        const win = windows.find(w => w.hwnd === hwnd)
        if (win && node.automationId) {
          if (uiaClick(win.title, node.automationId)) return true
        }

        // Fallback: click center of bounding rect via SendMessage
        const cx = node.bounds.x + Math.round(node.bounds.w / 2)
        const cy = node.bounds.y + Math.round(node.bounds.h / 2)
        // Convert screen coords to client coords
        const nc = getCachedNcOffset()
        const { sendClick } =
          require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')
        const editHwnd = require('./win32/windowMessage.js').findEditChild(hwnd)
        sendClick(editHwnd ?? hwnd, cx - nc.dx, cy - nc.dy, 'left')
        return true
      } catch {
        return false
      }
    },

    async typeIntoElement(
      query: { name?: string; role?: string; automationId?: string },
      text: string,
    ): Promise<boolean> {
      if (process.platform !== 'win32' || !isBound()) return false
      try {
        const { getBoundHwnd } =
          require('./platforms/win32.js') as typeof import('./platforms/win32.js')
        const hwnd = getBoundHwnd()
        if (!hwnd) return false

        // Try UIA ValuePattern directly
        const windows =
          require('@ant/computer-use-swift/win32/windowEnum').listWindows() as {
            hwnd: string
            title: string
          }[]
        const win = windows.find(w => w.hwnd === hwnd)
        if (win) {
          const { setValue, findElement } =
            require('./win32/uiAutomation.js') as typeof import('./win32/uiAutomation.js')
          // Try by automationId first, then by name+role
          if (query.automationId) {
            if (setValue(win.title, query.automationId, text)) return true
          }
          if (query.name) {
            const el = findElement(win.title, query)
            if (el && el.automationId) {
              if (setValue(win.title, el.automationId, text)) return true
            }
          }
        }

        // Fallback: find the element, click it, then sendText
        const { captureAccessibilitySnapshot, findNodeInSnapshot } =
          require('./win32/accessibilitySnapshot.js') as typeof import('./win32/accessibilitySnapshot.js')
        const snap = captureAccessibilitySnapshot(hwnd)
        if (!snap) return false
        const node = findNodeInSnapshot(snap.nodes, query)
        if (!node) return false

        // Click to focus, then type
        const nc = getCachedNcOffset()
        const cx = node.bounds.x + Math.round(node.bounds.w / 2) - nc.dx
        const cy = node.bounds.y + Math.round(node.bounds.h / 2) - nc.dy
        const { sendClick, sendText } =
          require('./win32/windowMessage.js') as typeof import('./win32/windowMessage.js')
        sendClick(hwnd, cx, cy, 'left')
        await sleep(50)
        return sendText(hwnd, text)
      } catch {
        return false
      }
    },
  }
  return executor
}

/**
 * Module-level unhide — no-op on non-macOS (we don't hide apps).
 */
export async function unhideComputerUseAppsCrossPlatform(
  _bundleIds: readonly string[],
): Promise<void> {
  // No-op: Windows/Linux don't use hide/unhide
}

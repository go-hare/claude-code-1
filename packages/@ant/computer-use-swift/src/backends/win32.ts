/**
 * Windows backend for computer-use-swift
 *
 * Uses PowerShell with .NET System.Drawing / System.Windows.Forms for
 * screenshots and Win32 P/Invoke for window/process management.
 */

import { spawn, spawnSync } from 'node:child_process'
import type {
  AppInfo,
  AppsAPI,
  DisplayAPI,
  DisplayGeometry,
  InstalledApp,
  PrepareDisplayResult,
  RunningApp,
  ScreenshotAPI,
  ScreenshotResult,
  SwiftBackend,
  WindowDisplayInfo,
} from '../types.js'

import { listWindows } from './win32/windowEnum.js'
import { captureWindow, captureWindowByHwnd } from './win32/windowCapture.js'

// ---------------------------------------------------------------------------
// PowerShell helper
// ---------------------------------------------------------------------------

function psUtf8StringExpr(value: string): string {
  if (value.includes('\0')) {
    throw new Error('Null byte is not allowed in PowerShell string argument')
  }
  const b64 = Buffer.from(value, 'utf8').toString('base64')
  return `[System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${b64}'))`
}

function ps(script: string): string {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const result = spawnSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
  return result.stdout ? result.stdout.toString('utf8').trim() : ''
}

async function psAsync(script: string): Promise<string> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  return new Promise((resolve, reject) => {
    const proc = spawn(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    const chunks: Buffer[] = []
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      chunks.push(
        typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk,
      )
    })
    proc.stderr?.resume()
    proc.on('error', reject)
    proc.on('close', () => {
      resolve(Buffer.concat(chunks).toString('utf8').trim())
    })
  })
}

// ---------------------------------------------------------------------------
// DisplayAPI
// ---------------------------------------------------------------------------

export const display: DisplayAPI = {
  getSize(displayId?: number): DisplayGeometry {
    const all = this.listAll()
    if (displayId !== undefined) {
      const found = all.find(d => d.displayId === displayId)
      if (found) return found
    }
    return all[0] ?? { width: 1920, height: 1080, scaleFactor: 1, displayId: 0 }
  },

  listAll(): DisplayGeometry[] {
    try {
      const raw = ps(`
Add-Type -AssemblyName System.Windows.Forms
$result = @()
$idx = 0
foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
  $result += "$($s.Bounds.Width),$($s.Bounds.Height),$idx,$($s.Primary)"
  $idx++
}
$result -join "|"
`)
      return raw
        .split('|')
        .filter(Boolean)
        .map(entry => {
          const [w, h, id, primary] = entry.split(',')
          return {
            width: Number(w),
            height: Number(h),
            scaleFactor: 1, // Windows DPI scaling handled at system level
            displayId: Number(id),
          }
        })
    } catch {
      return [{ width: 1920, height: 1080, scaleFactor: 1, displayId: 0 }]
    }
  },
}

// ---------------------------------------------------------------------------
// AppsAPI
// ---------------------------------------------------------------------------

export const apps: AppsAPI = {
  async prepareDisplay(allowlistBundleIds, surrogateHost, _displayId) {
    if (allowlistBundleIds.length > 0 || surrogateHost.length > 0) {
      throw new Error(
        'Window isolation (prepareDisplay) is not supported on Windows; refusing to proceed without hiding non-allowlisted applications.',
      )
    }
    return { activated: '', hidden: [] }
  },

  async previewHideSet(bundleIds, _displayId) {
    if (bundleIds.length === 0) return []
    const exempt = new Set(bundleIds)
    return this.listRunning().filter(app => !exempt.has(app.bundleId))
  },

  async findWindowDisplays(bundleIds) {
    return bundleIds.map(bundleId => ({ bundleId, displayIds: [0] }))
  },

  async appUnderPoint(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    const safeX = Math.trunc(x)
    const safeY = Math.trunc(y)
    try {
      const out = ps(`
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class WinPt {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
}
'@
$pt = New-Object WinPt+POINT
$pt.X = ${safeX}; $pt.Y = ${safeY}
$hwnd = [WinPt]::WindowFromPoint($pt)
$winPid = [uint32]0
[WinPt]::GetWindowThreadProcessId($hwnd, [ref]$winPid) | Out-Null
$proc = Get-Process -Id $winPid -ErrorAction SilentlyContinue
"$($proc.MainModule.FileName)|$($proc.ProcessName)"
`)
      if (!out || !out.includes('|')) return null
      const [exePath, name] = out.split('|', 2)
      return { bundleId: exePath!, displayName: name! }
    } catch {
      return null
    }
  },

  async listInstalled() {
    try {
      const raw = await psAsync(`
$apps = @()
$paths = @(
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)
foreach ($p in $paths) {
  Get-ItemProperty $p -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName } | ForEach-Object {
    $apps += "$($_.DisplayName)|$($_.InstallLocation)|$($_.PSChildName)"
  }
}
$apps | Select-Object -Unique | Select-Object -First 200
`)
      return raw
        .split('\n')
        .filter(Boolean)
        .map(line => {
          const [name, path, id] = line.split('|', 3)
          return {
            bundleId: id ?? name ?? '',
            displayName: name ?? '',
            path: path ?? '',
          }
        })
    } catch {
      return []
    }
  },

  iconDataUrl(_path) {
    return null
  },

  listRunning() {
    try {
      const windows = listWindows()
      return windows.map(w => ({
        bundleId: w.executablePath || w.processName || String(w.hwnd),
        displayName: w.title,
      }))
    } catch {
      return []
    }
  },

  async open(name) {
    // On Windows, name is the exe path (bundleId) or process name.
    // Pass via UTF-8 Base64 decoding so ASCII/Unicode quotes cannot inject PowerShell.
    const targetExpr = psUtf8StringExpr(name)
    await psAsync(`
$target = ${targetExpr}
if (Test-Path -LiteralPath $target) {
  Start-Process -FilePath $target
} else {
  Start-Process -FilePath $target -ErrorAction SilentlyContinue
}`)
  },

  async unhide(bundleIds) {
    // Windows: bring window to foreground
    for (const name of bundleIds) {
      const nameExpr = psUtf8StringExpr(name)
      await psAsync(`
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class WinShow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
'@
$targetName = ${nameExpr}
$proc = Get-Process -Name $targetName -ErrorAction SilentlyContinue | Select-Object -First 1
if ($proc) { [WinShow]::ShowWindow($proc.MainWindowHandle, 9) | Out-Null; [WinShow]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null }
`)
    }
  },
}

// ---------------------------------------------------------------------------
// ScreenshotAPI
// ---------------------------------------------------------------------------

export const screenshot: ScreenshotAPI = {
  async captureExcluding(
    allowedBundleIds,
    _quality,
    _targetW,
    _targetH,
    displayId,
  ) {
    if (allowedBundleIds.length > 0) {
      throw new Error(
        `Window-filtered screenshot capture (captureExcluding) is not supported on Windows; refusing unfiltered capture while exclusion for ${allowedBundleIds.length} allowed app(s) was requested.`,
      )
    }
    const safeDisplayId =
      displayId !== undefined && Number.isFinite(displayId)
        ? Math.trunc(displayId)
        : -1
    const raw = await psAsync(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$screen = if (${safeDisplayId} -ge 0) { [System.Windows.Forms.Screen]::AllScreens[${Math.max(0, safeDisplayId)}] } else { [System.Windows.Forms.Screen]::PrimaryScreen }
$bounds = $screen.Bounds
$bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
$g.Dispose()
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$bytes = $ms.ToArray()
$ms.Dispose()
"$($bounds.Width),$($bounds.Height)," + [Convert]::ToBase64String($bytes)
`)
    const firstComma = raw.indexOf(',')
    const secondComma = raw.indexOf(',', firstComma + 1)
    const width = Number(raw.slice(0, firstComma))
    const height = Number(raw.slice(firstComma + 1, secondComma))
    const base64 = raw.slice(secondComma + 1)
    return { base64, width, height }
  },

  async captureRegion(
    allowedBundleIds,
    x,
    y,
    w,
    h,
    _outW,
    _outH,
    _quality,
    _displayId,
  ) {
    if (allowedBundleIds.length > 0) {
      throw new Error(
        `Window-filtered screenshot capture (captureRegion) is not supported on Windows; refusing unfiltered capture while exclusion for ${allowedBundleIds.length} allowed app(s) was requested.`,
      )
    }
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(w) ||
      !Number.isFinite(h)
    ) {
      throw new Error('captureRegion coordinates must be finite numbers')
    }
    const safeX = Math.trunc(x)
    const safeY = Math.trunc(y)
    const safeW = Math.trunc(w)
    const safeH = Math.trunc(h)
    const raw = await psAsync(`
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap(${safeW}, ${safeH})
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen(${safeX}, ${safeY}, 0, 0, (New-Object System.Drawing.Size(${safeW}, ${safeH})))
$g.Dispose()
$ms = New-Object System.IO.MemoryStream
$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$bytes = $ms.ToArray()
$ms.Dispose()
"${safeW},${safeH}," + [Convert]::ToBase64String($bytes)
`)
    const firstComma = raw.indexOf(',')
    const secondComma = raw.indexOf(',', firstComma + 1)
    const base64 = raw.slice(secondComma + 1)
    return { base64, width: safeW, height: safeH }
  },

  /**
   * Capture a specific window by title or HWND using PrintWindow.
   * Works even for occluded or background windows.
   */
  captureWindowTarget(titleOrHwnd: string | number): ScreenshotResult | null {
    if (typeof titleOrHwnd === 'number') {
      return captureWindowByHwnd(titleOrHwnd)
    }
    return captureWindow(titleOrHwnd)
  },
}

export const screenshotFiltering = 'none' as const

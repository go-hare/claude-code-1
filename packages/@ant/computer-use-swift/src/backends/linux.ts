/**
 * Linux backend for computer-use-swift
 *
 * Uses xrandr for display info, scrot for screenshots,
 * wmctrl/xdotool for window management, and xdg-open for launching apps.
 *
 * Requires: xrandr, scrot, xdotool, wmctrl (optional)
 */

import { spawn, spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

// ---------------------------------------------------------------------------
// Shell helpers
// ---------------------------------------------------------------------------

function run(cmd: string[]): string {
  const [bin, ...args] = cmd
  if (!bin) return ''
  const result = spawnSync(bin, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  return result.stdout ? result.stdout.toString('utf8').trim() : ''
}

async function runAsync(cmd: string[]): Promise<string> {
  const [bin, ...args] = cmd
  if (!bin) return ''
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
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

function commandExists(name: string): boolean {
  const result = spawnSync('which', [name], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  return !result.error && result.status === 0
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
      const raw = run(['xrandr', '--query'])
      const displays: DisplayGeometry[] = []
      let idx = 0

      // Match lines like: "HDMI-1 connected 1920x1080+0+0" or "eDP-1 connected primary 2560x1440+0+0"
      const regex = /^\S+\s+connected\s+(?:primary\s+)?(\d+)x(\d+)\+\d+\+\d+/gm
      let match: RegExpExecArray | null
      while ((match = regex.exec(raw)) !== null) {
        displays.push({
          width: Number(match[1]),
          height: Number(match[2]),
          scaleFactor: 1,
          displayId: idx++,
        })
      }

      if (displays.length === 0) {
        return [{ width: 1920, height: 1080, scaleFactor: 1, displayId: 0 }]
      }
      return displays
    } catch {
      return [{ width: 1920, height: 1080, scaleFactor: 1, displayId: 0 }]
    }
  },
}

// ---------------------------------------------------------------------------
// AppsAPI
// ---------------------------------------------------------------------------

export const apps: AppsAPI = {
  async prepareDisplay(
    allowlistBundleIds,
    surrogateHost,
    _displayId,
  ): Promise<PrepareDisplayResult> {
    if (allowlistBundleIds.length > 0 || surrogateHost.length > 0) {
      throw new Error(
        'Window isolation (prepareDisplay) is not supported on Linux; refusing to proceed without hiding non-allowlisted applications.',
      )
    }
    return { activated: '', hidden: [] }
  },

  async previewHideSet(bundleIds, _displayId): Promise<AppInfo[]> {
    if (bundleIds.length === 0) return []
    const exempt = new Set(bundleIds)
    return this.listRunning().filter(app => !exempt.has(app.bundleId))
  },

  async findWindowDisplays(bundleIds): Promise<WindowDisplayInfo[]> {
    return bundleIds.map(bundleId => ({ bundleId, displayIds: [0] }))
  },

  async appUnderPoint(x, y): Promise<AppInfo | null> {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    try {
      // Move mouse to point, get window under cursor
      const out = run([
        'xdotool',
        'mousemove',
        '--sync',
        String(Math.round(x)),
        String(Math.round(y)),
        'getmouselocation',
        '--shell',
      ])
      const windowMatch = out.match(/WINDOW=(\d+)/)
      if (!windowMatch) return null

      const windowId = windowMatch[1]
      const pidStr = run(['xdotool', 'getwindowpid', windowId!])
      if (!pidStr) return null

      let exePath = ''
      try {
        exePath = run(['readlink', '-f', `/proc/${pidStr}/exe`])
      } catch {
        /* ignore */
      }

      let appName = ''
      try {
        appName = run(['cat', `/proc/${pidStr}/comm`])
      } catch {
        /* ignore */
      }

      if (!exePath && !appName) return null
      return { bundleId: exePath || pidStr!, displayName: appName || 'unknown' }
    } catch {
      return null
    }
  },

  async listInstalled(): Promise<InstalledApp[]> {
    try {
      // Read .desktop files from standard locations
      const dirs = [
        '/usr/share/applications',
        '/usr/local/share/applications',
        `${process.env.HOME}/.local/share/applications`,
      ]
      const apps: InstalledApp[] = []

      for (const dir of dirs) {
        let files: string
        try {
          files = run(['find', dir, '-name', '*.desktop', '-maxdepth', '1'])
        } catch {
          continue
        }

        for (const filepath of files.split('\n').filter(Boolean)) {
          try {
            const content = run(['cat', filepath])
            const nameMatch = content.match(/^Name=(.+)$/m)
            const execMatch = content.match(/^Exec=(.+)$/m)
            const noDisplay = content.match(/^NoDisplay=true$/m)
            if (noDisplay) continue

            const name = nameMatch?.[1] ?? ''
            const exec = execMatch?.[1] ?? ''
            if (!name) continue

            apps.push({
              bundleId:
                filepath.split('/').pop()?.replace('.desktop', '') ?? '',
              displayName: name,
              path: exec.split(/\s+/)[0] ?? '',
            })
          } catch {
            /* skip unreadable files */
          }
        }
      }

      return apps.slice(0, 200)
    } catch {
      return []
    }
  },

  iconDataUrl(_path): string | null {
    return null
  },

  listRunning(): RunningApp[] {
    try {
      // Try wmctrl first
      if (commandExists('wmctrl')) {
        const raw = run(['wmctrl', '-l', '-p'])
        const apps: RunningApp[] = []
        for (const line of raw.split('\n').filter(Boolean)) {
          // wmctrl format: "0x04000003  0 12345 hostname Window Title"
          const parts = line.split(/\s+/)
          const pid = parts[2]
          if (!pid || pid === '0') continue

          let exePath = ''
          try {
            exePath = run(['readlink', '-f', `/proc/${pid}/exe`])
          } catch {
            /* ignore */
          }
          let appName = ''
          try {
            appName = run(['cat', `/proc/${pid}/comm`])
          } catch {
            /* ignore */
          }

          if (appName) {
            apps.push({ bundleId: exePath || pid, displayName: appName })
          }
        }
        // Deduplicate by bundleId
        const seen = new Set<string>()
        return apps
          .filter(a => {
            if (seen.has(a.bundleId)) return false
            seen.add(a.bundleId)
            return true
          })
          .slice(0, 50)
      }

      // Fallback: ps with visible processes
      const raw = run(['ps', '-eo', 'pid,comm', '--no-headers'])
      const apps: RunningApp[] = []
      for (const line of raw.split('\n').filter(Boolean).slice(0, 50)) {
        const match = line.trim().match(/^(\d+)\s+(.+)$/)
        if (match) {
          apps.push({ bundleId: match[1]!, displayName: match[2]! })
        }
      }
      return apps
    } catch {
      return []
    }
  },

  async open(name): Promise<void> {
    // Try gtk-launch first (for .desktop file names), fall back to xdg-open
    try {
      const desktopName = name.endsWith('.desktop') ? name : `${name}.desktop`
      if (commandExists('gtk-launch')) {
        await runAsync(['gtk-launch', desktopName])
        return
      }
    } catch {
      /* fall through */
    }

    await runAsync(['xdg-open', name])
  },

  async unhide(bundleIds): Promise<void> {
    for (const id of bundleIds) {
      try {
        if (commandExists('wmctrl') && id.startsWith('0x')) {
          // Window ID — use wmctrl
          await runAsync(['wmctrl', '-i', '-R', id])
        } else {
          // Try xdotool windowactivate with search by name
          await runAsync(['xdotool', 'search', '--name', id, 'windowactivate'])
        }
      } catch {
        /* ignore failures for individual windows */
      }
    }
  },
}

// ---------------------------------------------------------------------------
// ScreenshotAPI
// ---------------------------------------------------------------------------

async function withPrivateScreenshotDir<T>(
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'cu-screenshot-'))
  await chmod(dir, 0o700)
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export const screenshot: ScreenshotAPI = {
  async captureExcluding(
    allowedBundleIds,
    _quality,
    _targetW,
    _targetH,
    _displayId,
  ): Promise<ScreenshotResult> {
    if (allowedBundleIds.length > 0) {
      throw new Error(
        `Window-filtered screenshot capture (captureExcluding) is not supported on Linux; refusing unfiltered capture while exclusion for ${allowedBundleIds.length} allowed app(s) was requested.`,
      )
    }
    try {
      return await withPrivateScreenshotDir(async dir => {
        const screenshotPath = join(dir, 'capture.png')
        await runAsync(['scrot', '-o', screenshotPath])
        await chmod(screenshotPath, 0o600).catch(() => {})

        // Read the file as base64
        const buffer = await readFile(screenshotPath)
        const base64 = buffer.toString('base64')

        // Get dimensions from display info
        const size = display.getSize(_displayId)
        return { base64, width: size.width, height: size.height }
      })
    } catch {
      return { base64: '', width: 0, height: 0 }
    }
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
  ): Promise<ScreenshotResult> {
    if (allowedBundleIds.length > 0) {
      throw new Error(
        `Window-filtered screenshot capture (captureRegion) is not supported on Linux; refusing unfiltered capture while exclusion for ${allowedBundleIds.length} allowed app(s) was requested.`,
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
    try {
      return await withPrivateScreenshotDir(async dir => {
        const screenshotPath = join(dir, 'capture.png')
        // scrot -a x,y,w,h captures a specific region
        await runAsync([
          'scrot',
          '-a',
          `${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}`,
          '-o',
          screenshotPath,
        ])
        await chmod(screenshotPath, 0o600).catch(() => {})

        const buffer = await readFile(screenshotPath)
        const base64 = buffer.toString('base64')

        return { base64, width: w, height: h }
      })
    } catch {
      return { base64: '', width: 0, height: 0 }
    }
  },

  captureWindowTarget(_titleOrHwnd: string | number): ScreenshotResult | null {
    // Window capture not supported on Linux via this backend
    return null
  },
}

export const screenshotFiltering = 'none' as const

/**
 * macOS backend for computer-use-swift
 *
 * Uses AppleScript/JXA/screencapture for display info, app management,
 * and screenshots.
 */

import { spawn, spawnSync } from 'node:child_process'
import { chmod, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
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

export type {
  DisplayGeometry,
  PrepareDisplayResult,
  AppInfo,
  InstalledApp,
  RunningApp,
  ScreenshotResult,
  ResolvePrepareCaptureResult,
  WindowDisplayInfo,
} from '../types.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function spawnCollectStdout(bin: string, args: string[]): Promise<string> {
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
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
  })
}

function jxaSync(script: string): string {
  const result = spawnSync('osascript', ['-l', 'JavaScript', '-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  return result.stdout ? result.stdout.toString('utf8').trim() : ''
}

function osascriptSync(script: string): string {
  const result = spawnSync('osascript', ['-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  return result.stdout ? result.stdout.toString('utf8').trim() : ''
}

async function osascript(script: string, args: string[] = []): Promise<string> {
  const argv = args.length > 0 ? ['-e', script, '--', ...args] : ['-e', script]
  const text = await spawnCollectStdout('osascript', argv)
  return text.trim()
}

async function jxa(script: string, args: string[] = []): Promise<string> {
  const argv =
    args.length > 0
      ? ['-l', 'JavaScript', '-e', script, '--', ...args]
      : ['-l', 'JavaScript', '-e', script]
  const text = await spawnCollectStdout('osascript', argv)
  return text.trim()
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
    return all[0] ?? { width: 1920, height: 1080, scaleFactor: 2, displayId: 1 }
  },

  listAll(): DisplayGeometry[] {
    try {
      const raw = jxaSync(`
        ObjC.import("CoreGraphics");
        var displays = $.CGDisplayCopyAllDisplayModes ? [] : [];
        var active = $.CGGetActiveDisplayList(10, null, Ref());
        var countRef = Ref();
        $.CGGetActiveDisplayList(0, null, countRef);
        var count = countRef[0];
        var idBuf = Ref();
        $.CGGetActiveDisplayList(count, idBuf, countRef);
        var result = [];
        for (var i = 0; i < count; i++) {
          var did = idBuf[i];
          var w = $.CGDisplayPixelsWide(did);
          var h = $.CGDisplayPixelsHigh(did);
          var mode = $.CGDisplayCopyDisplayMode(did);
          var pw = $.CGDisplayModeGetPixelWidth(mode);
          var sf = pw > 0 && w > 0 ? pw / w : 2;
          result.push({width: w, height: h, scaleFactor: sf, displayId: did});
        }
        JSON.stringify(result);
      `)
      return (JSON.parse(raw) as DisplayGeometry[]).map(d => ({
        width: Number(d.width),
        height: Number(d.height),
        scaleFactor: Number(d.scaleFactor),
        displayId: Number(d.displayId),
      }))
    } catch {
      try {
        const raw = jxaSync(`
          ObjC.import("AppKit");
          var screens = $.NSScreen.screens;
          var result = [];
          for (var i = 0; i < screens.count; i++) {
            var s = screens.objectAtIndex(i);
            var frame = s.frame;
            var desc = s.deviceDescription;
            var screenNumber = desc.objectForKey($("NSScreenNumber")).intValue;
            var backingFactor = s.backingScaleFactor;
            result.push({
              width: Math.round(frame.size.width),
              height: Math.round(frame.size.height),
              scaleFactor: backingFactor,
              displayId: screenNumber
            });
          }
          JSON.stringify(result);
        `)
        return (JSON.parse(raw) as DisplayGeometry[]).map(d => ({
          width: Number(d.width),
          height: Number(d.height),
          scaleFactor: Number(d.scaleFactor),
          displayId: Number(d.displayId),
        }))
      } catch {
        return [{ width: 1920, height: 1080, scaleFactor: 2, displayId: 1 }]
      }
    }
  },
}

// ---------------------------------------------------------------------------
// AppsAPI
// ---------------------------------------------------------------------------

const APP_UNDER_POINT_JXA = `
function run(argv) {
  ObjC.import("CoreGraphics");
  ObjC.import("AppKit");
  var x = Number(argv[0]);
  var y = Number(argv[1]);
  if (!isFinite(x) || !isFinite(y)) return "null";
  var opts = $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements;
  var list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo(opts, $.kCGNullWindowID));
  if (!list || list.isNil()) return "null";
  for (var i = 0; i < list.count; i++) {
    var win = list.objectAtIndex(i);
    var alphaObj = win.objectForKey($("kCGWindowAlpha"));
    var alpha = alphaObj && !alphaObj.isNil() ? alphaObj.doubleValue : 1;
    if (alpha <= 0) continue;
    var layerObj = win.objectForKey($("kCGWindowLayer"));
    var layer = layerObj && !layerObj.isNil() ? layerObj.intValue : 0;
    if (layer < 0) continue;
    var bounds = win.objectForKey($("kCGWindowBounds"));
    if (!bounds || bounds.isNil()) continue;
    var bx = bounds.objectForKey($("X")).doubleValue;
    var by = bounds.objectForKey($("Y")).doubleValue;
    var bw = bounds.objectForKey($("Width")).doubleValue;
    var bh = bounds.objectForKey($("Height")).doubleValue;
    if (bw <= 0 || bh <= 0) continue;
    if (x >= bx && x < bx + bw && y >= by && y < by + bh) {
      if (layer === 24 || layer === 25) {
        return JSON.stringify({ bundleId: "com.anthropic.cu.systemMenuBar", displayName: "Menu Bar" });
      }
      var pidObj = win.objectForKey($("kCGWindowOwnerPID"));
      var pid = pidObj && !pidObj.isNil() ? pidObj.intValue : 0;
      var app = pid > 0 ? $.NSRunningApplication.runningApplicationWithProcessIdentifier(pid) : null;
      var bundleId = (app && !app.isNil() && app.bundleIdentifier && !app.bundleIdentifier.isNil()) ? ObjC.unwrap(app.bundleIdentifier) : "";
      var displayName = (app && !app.isNil() && app.localizedName && !app.localizedName.isNil()) ? ObjC.unwrap(app.localizedName) : "";
      if (!displayName) {
        var ownerObj = win.objectForKey($("kCGWindowOwnerName"));
        if (ownerObj && !ownerObj.isNil()) displayName = ObjC.unwrap(ownerObj);
      }
      if (!bundleId && displayName === "Window Server") continue;
      if (bundleId || displayName) {
        return JSON.stringify({ bundleId: String(bundleId), displayName: String(displayName) });
      }
    }
  }
  return "null";
}
`

export const apps: AppsAPI = {
  async prepareDisplay(allowlistBundleIds, surrogateHost, _displayId) {
    if (allowlistBundleIds.length > 0 || surrogateHost.length > 0) {
      throw new Error(
        'Window isolation (prepareDisplay) is not supported by the fallback darwin backend; refusing to proceed without hiding non-allowlisted applications.',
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
    return bundleIds.map(bundleId => ({ bundleId, displayIds: [1] }))
  },

  async appUnderPoint(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    try {
      const result = await jxa(APP_UNDER_POINT_JXA, [String(x), String(y)])
      if (!result || result === 'null') return null
      return JSON.parse(result) as AppInfo | null
    } catch {
      return null
    }
  },

  async listInstalled() {
    try {
      // Use fs.readdir + mdls directly (no shell interpolation) to enumerate
      // apps and read real bundle identifiers (e.g. com.google.Chrome).
      const dirs = ['/Applications', '~/Applications', '/System/Applications']
      const allApps: InstalledApp[] = []
      const candidates: Array<{ appPath: string; displayName: string }> = []
      const home = process.env.HOME || homedir()
      for (const dir of dirs) {
        const expanded = dir.startsWith('~') ? join(home, dir.slice(1)) : dir
        let entries: import('node:fs').Dirent[]
        try {
          entries = await readdir(expanded, { withFileTypes: true })
        } catch {
          continue
        }
        for (const entry of entries) {
          if (!entry.name.endsWith('.app')) continue
          const appPath = join(expanded, entry.name)
          let isDir = entry.isDirectory()
          if (!isDir && entry.isSymbolicLink()) {
            try {
              isDir = (await stat(appPath)).isDirectory()
            } catch {
              isDir = false
            }
          }
          if (!isDir) continue
          const displayName = entry.name.slice(0, -'.app'.length)
          if (displayName) {
            candidates.push({ appPath, displayName })
          }
        }
      }

      // Query mdls in bounded parallel batches so large /Applications folders
      // resolve quickly without spawning unbounded concurrent processes.
      const MDLS_CONCURRENCY = 16
      for (let i = 0; i < candidates.length; i += MDLS_CONCURRENCY) {
        const batch = candidates.slice(i, i + MDLS_CONCURRENCY)
        const batchResults = await Promise.all(
          batch.map(async ({ appPath, displayName }) => {
            try {
              const mdlsOut = await spawnCollectStdout('mdls', [
                '-name',
                'kMDItemCFBundleIdentifier',
                appPath,
              ])
              const match = mdlsOut.match(
                /kMDItemCFBundleIdentifier\s*=\s*"([^"]+)"/,
              )
              const bundleId = match?.[1]
              if (bundleId && bundleId !== '(null)') {
                return { bundleId, displayName, path: appPath }
              }
            } catch {
              // Skip unreadable app bundles
            }
            return null
          }),
        )
        for (const app of batchResults) {
          if (app) allApps.push(app)
        }
      }
      // Deduplicate by bundleId (prefer /Applications over ~/Applications)
      const seen = new Set<string>()
      return allApps.filter(app => {
        if (seen.has(app.bundleId)) return false
        seen.add(app.bundleId)
        return true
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
      const raw = jxaSync(`
        var apps = Application("System Events").applicationProcesses.whose({backgroundOnly: false});
        var result = [];
        for (var i = 0; i < apps.length; i++) {
          try {
            var a = apps[i];
            result.push({bundleId: a.bundleIdentifier(), displayName: a.name()});
          } catch(e) {}
        }
        JSON.stringify(result);
      `)
      return JSON.parse(raw)
    } catch {
      return []
    }
  },

  async open(bundleId) {
    await osascript(
      `on run argv
        tell application id (item 1 of argv) to activate
      end run`,
      [bundleId],
    )
  },

  async unhide(bundleIds) {
    for (const bundleId of bundleIds) {
      await osascript(
        `on run argv
          set targetBundleId to item 1 of argv
          tell application "System Events"
            set visible of application process (name of application process whose bundle identifier is targetBundleId) to true
          end tell
        end run`,
        [bundleId],
      )
    }
  },
}

// ---------------------------------------------------------------------------
// ScreenshotAPI
// ---------------------------------------------------------------------------

async function captureScreenToBase64(
  args: string[],
): Promise<{ base64: string; width: number; height: number }> {
  const tmpDir = await mkdtemp(join(tmpdir(), 'cu-screenshot-'))
  await chmod(tmpDir, 0o700)
  const tmpFile = join(tmpDir, 'capture.png')
  try {
    await spawnCollectStdout('screencapture', [...args, tmpFile])
    await chmod(tmpFile, 0o600).catch(() => {})
    const buf = await readFile(tmpFile)
    const base64 = buf.toString('base64')
    const width = buf.length >= 24 ? buf.readUInt32BE(16) : 0
    const height = buf.length >= 24 ? buf.readUInt32BE(20) : 0
    return { base64, width, height }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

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
        `Window-filtered screenshot capture (captureExcluding) is not supported by the fallback darwin backend; refusing unfiltered capture while exclusion for ${allowedBundleIds.length} allowed app(s) was requested.`,
      )
    }
    const args = ['-x']
    if (displayId !== undefined && Number.isFinite(displayId)) {
      args.push('-D', String(Math.trunc(displayId)))
    }
    return captureScreenToBase64(args)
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
    displayId,
  ) {
    if (allowedBundleIds.length > 0) {
      throw new Error(
        `Window-filtered screenshot capture (captureRegion) is not supported by the fallback darwin backend; refusing unfiltered capture while exclusion for ${allowedBundleIds.length} allowed app(s) was requested.`,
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
    const args = [
      '-x',
      '-R',
      `${Math.round(x)},${Math.round(y)},${Math.round(w)},${Math.round(h)}`,
    ]
    if (displayId !== undefined && Number.isFinite(displayId)) {
      args.push('-D', String(Math.trunc(displayId)))
    }
    return captureScreenToBase64(args)
  },

  captureWindowTarget(_titleOrHwnd: string | number): ScreenshotResult | null {
    // Window capture not supported on macOS via this backend
    return null
  },
}

/**
 * Fallback JS/AppleScript/screencapture backend has no native SCContentFilter
 * window filtering capability.
 */
export const screenshotFiltering = 'none' as const

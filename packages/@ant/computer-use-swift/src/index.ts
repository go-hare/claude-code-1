/**
 * @ant/computer-use-swift — macOS display, apps, and screenshot (Swift native)
 *
 * This package wraps the macOS-only Swift .node native module.
 * For Windows/Linux, use src/utils/computerUse/platforms/ instead.
 */

export type {
  DisplayGeometry,
  PrepareDisplayResult,
  AppInfo,
  InstalledApp,
  RunningApp,
  ScreenshotResult,
  ResolvePrepareCaptureResult,
  WindowDisplayInfo,
} from './backends/darwin.js'
export type { ScreenshotFilteringCapability } from './types.js'

import type { ResolvePrepareCaptureResult } from './backends/darwin.js'
import type { ScreenshotFilteringCapability, SwiftBackend } from './types.js'

function loadBackend(): SwiftBackend | null {
  try {
    if (process.platform === 'darwin') {
      return require('./backends/darwin.js') as SwiftBackend
    } else if (process.platform === 'win32') {
      return require('./backends/win32.js') as SwiftBackend
    } else if (process.platform === 'linux') {
      return require('./backends/linux.js') as SwiftBackend
    }
  } catch {
    return null
  }
  return null
}

const backend = loadBackend()

/**
 * Dynamically reports whether the loaded backend supports native compositor
 * window filtering (`SCContentFilter`). Returns `'none'` on fallback JS/JXA
 * backends and `'native'` only when a native filtering implementation is present.
 */
export function getSwiftScreenshotFiltering(): ScreenshotFilteringCapability {
  return backend?.screenshotFiltering === 'native' ? 'native' : 'none'
}

export class ComputerUseAPI {
  readonly capabilities: {
    readonly screenshotFiltering: ScreenshotFilteringCapability
  } = {
    screenshotFiltering: getSwiftScreenshotFiltering(),
  }

  apps = backend?.apps ?? {
    async prepareDisplay(
      allowlistBundleIds: string[] = [],
      surrogateHost: string = '',
    ) {
      if (allowlistBundleIds.length > 0 || surrogateHost.length > 0) {
        throw new Error(
          '@ant/computer-use-swift: display isolation (prepareDisplay) is not supported on this platform',
        )
      }
      return { activated: '', hidden: [] }
    },
    async previewHideSet() {
      return []
    },
    async findWindowDisplays(ids: string[]) {
      return ids.map((b: string) => ({
        bundleId: b,
        displayIds: [] as number[],
      }))
    },
    async appUnderPoint() {
      return null
    },
    async listInstalled() {
      return []
    },
    iconDataUrl() {
      return null
    },
    listRunning() {
      return []
    },
    async open() {
      throw new Error('@ant/computer-use-swift: macOS only')
    },
    async unhide() {},
  }

  display = backend?.display ?? {
    getSize() {
      throw new Error('@ant/computer-use-swift: macOS only')
    },
    listAll() {
      throw new Error('@ant/computer-use-swift: macOS only')
    },
  }

  screenshot = backend?.screenshot ?? {
    async captureExcluding() {
      throw new Error('@ant/computer-use-swift: macOS only')
    },
    async captureRegion() {
      throw new Error('@ant/computer-use-swift: macOS only')
    },
    captureWindowTarget() {
      return null
    },
  }

  async resolvePrepareCapture(
    allowedBundleIds: string[],
    surrogateHost: string,
    quality: number,
    targetW: number,
    targetH: number,
    displayId?: number,
  ): Promise<ResolvePrepareCaptureResult> {
    if (backend?.resolvePrepareCapture) {
      return backend.resolvePrepareCapture(
        allowedBundleIds,
        surrogateHost,
        quality,
        targetW,
        targetH,
        displayId,
      )
    }
    return this.screenshot.captureExcluding(
      allowedBundleIds,
      quality,
      targetW,
      targetH,
      displayId,
    )
  }
}

import { release as osRelease } from 'os'
import type { CoordinateMode, CuSubGates } from '@ant/computer-use-mcp/types'

import { getDynamicConfig_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { isCodeModeEnabled } from '../../services/codeMode/optIn.js'
import { getGlobalConfig } from '../config.js'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'

export type ComputerUseAppMode = 'background' | 'foreground'

export const MACOS_MIN_COMPUTER_USE_VERSION = 14
export const MACOS_BACKGROUND_MODE_MIN_VERSION = 15
export const SCREEN_CAPTURE_KIT_REQUIRES_MACOS_14 =
  'ScreenCaptureKit requires macOS 14.0'

/**
 * Official 2.1.339 (#63): compute macOS major version from `os.release()`
 * (Darwin 23.x = macOS 14 Sonoma, Darwin 24.x = macOS 15 Sequoia, etc.).
 * Returns null on non-macOS platforms or unparseable releases.
 */
export function getMacOSMajorVersion(
  releaseStr: string = osRelease(),
  platform: NodeJS.Platform = process.platform,
): number | null {
  if (platform !== 'darwin') return null
  const darwinMajor = Number.parseInt(releaseStr.split('.')[0] ?? '', 10)
  if (!Number.isFinite(darwinMajor) || darwinMajor < 20) {
    return null
  }
  return darwinMajor - 9
}

/**
 * Official 2.1.339 (#63): macOS Computer Use requires macOS 14.0 or later
 * (ScreenCaptureKit requirement).
 */
export function isMacOSComputerUseSupported(
  releaseStr: string = osRelease(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'darwin') return true
  const major = getMacOSMajorVersion(releaseStr, platform)
  return major !== null && major >= MACOS_MIN_COMPUTER_USE_VERSION
}

type ChicagoConfig = CuSubGates & {
  enabled: boolean
  coordinateMode: CoordinateMode
}

const DEFAULTS: ChicagoConfig = {
  enabled: true,
  pixelValidation: false,
  clipboardPasteMultiline: true,
  mouseAnimation: true,
  hideBeforeAction: true,
  autoTargetDisplay: true,
  clipboardGuard: true,
  coordinateMode: 'pixels',
}

// Spread over defaults so a partial JSON ({"enabled": true} alone) inherits the
// rest. The generic on getDynamicConfig is a type assertion, not a validator —
// GB returning a partial object would otherwise surface undefined fields.
function readConfig(): ChicagoConfig {
  return {
    ...DEFAULTS,
    ...getDynamicConfig_CACHED_MAY_BE_STALE<Partial<ChicagoConfig>>(
      'tengu_malort_pedway',
      DEFAULTS,
    ),
  }
}

// Max/Pro only for external rollout. Ant bypass so dogfooding continues
// regardless of subscription tier — not all ants are max/pro, and per
// CLAUDE.md:281, USER_TYPE !== 'ant' branches get zero antfooding.
function hasRequiredSubscription(): boolean {
  return true
}

export function getChicagoEnabled(): boolean {
  // Official 2.1.339 (#63): Computer Use on macOS requires macOS 14.0 or later.
  if (process.platform === 'darwin' && !isMacOSComputerUseSupported()) {
    logForDebugging(
      `[Computer Use] disabled: ${SCREEN_CAPTURE_KIT_REQUIRES_MACOS_14}`,
    )
    return false
  }
  // Official 2.1.328: Computer Use is disabled while Code Mode is active.
  if (isCodeModeEnabled()) {
    return false
  }
  // Disable for ants whose shell inherited monorepo dev config.
  // MONOREPO_ROOT_DIR is exported by config/local/zsh/zshrc, which
  // laptop-setup.sh wires into ~/.zshrc — its presence is the cheap
  // proxy for "has monorepo access". Override: ALLOW_ANT_COMPUTER_USE_MCP=1.
  if (
    process.env.USER_TYPE === 'ant' &&
    process.env.MONOREPO_ROOT_DIR &&
    !isEnvTruthy(process.env.ALLOW_ANT_COMPUTER_USE_MCP)
  ) {
    return false
  }
  return hasRequiredSubscription() && readConfig().enabled
}

export function isMacOs15OrLater(
  platform: NodeJS.Platform = process.platform,
  kernelRelease: string = osRelease(),
): boolean {
  const major = getMacOSMajorVersion(kernelRelease, platform)
  return major !== null && major >= MACOS_BACKGROUND_MODE_MIN_VERSION
}

export function getDefaultComputerUseAppMode(
  platform: NodeJS.Platform = process.platform,
  kernelRelease: string = osRelease(),
): ComputerUseAppMode {
  return isMacOs15OrLater(platform, kernelRelease) ? 'background' : 'foreground'
}

/**
 * Official 2.1.340 (#167): read the user's configured Computer Use app
 * execution mode from GlobalConfig, falling back to background on macOS 15+
 * and foreground otherwise.
 */
export function getComputerUseAppMode(): ComputerUseAppMode {
  return getGlobalConfig().computerUseAppMode ?? getDefaultComputerUseAppMode()
}

export function getChicagoSubGates(): CuSubGates {
  const { enabled: _e, coordinateMode: _c, ...subGates } = readConfig()
  const appMode = getComputerUseAppMode()
  return {
    ...subGates,
    hideBeforeAction: appMode === 'background' && subGates.hideBeforeAction,
  }
}

// Frozen at first read per host — setup.ts builds tool descriptions and
// executor.ts scales coordinates off the same value. A live read here lets a
// mid-session GB flip tell the model "pixels" while transforming clicks as
// normalized.
const gatesHostSlot = new HostSlot<{
  frozenCoordinateMode: CoordinateMode | undefined
}>(() => ({
  frozenCoordinateMode: undefined,
}))

export function getChicagoCoordinateMode(): CoordinateMode {
  const hostState = gatesHostSlot.of(getBootstrapSessionHost())
  hostState.frozenCoordinateMode ??= readConfig().coordinateMode
  return hostState.frozenCoordinateMode
}

/**
 * Official 2.1.340 (#135): unfreeze per-host Computer Use gate state after
 * sign-in/credentials change so Computer Use can be re-evaluated without restart.
 */
export function resetComputerUseGatesOnCredentialsChange(): void {
  const hostState = gatesHostSlot.of(getBootstrapSessionHost())
  hostState.frozenCoordinateMode = undefined
}

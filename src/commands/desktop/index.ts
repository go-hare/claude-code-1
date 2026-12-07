import { existsSync } from 'fs'
import type { Command } from '../../commands.js'
import { getPlatform } from '../../utils/platform.js'

/**
 * Official 2.1.335 (#6) `chunk-cezrhbnw.js@32444`: exact platform error copy.
 */
export const DESKTOP_UNSUPPORTED_PLATFORM_ERROR =
  "--desktop isn't available here. Run it on macOS, Windows, or in a terminal on a Linux desktop (not WSL, Docker, or SSH)."

export type DesktopPlatformCheckOptions = {
  env?: NodeJS.ProcessEnv
  isWsl?: boolean
  isContainer?: boolean
}

function detectContainerDefault(env: NodeJS.ProcessEnv): boolean {
  if (env.container || env.DOCKER_CONTAINER || env.KUBERNETES_SERVICE_HOST) {
    return true
  }
  try {
    return existsSync('/.dockerenv') || existsSync('/run/.containerenv')
  } catch {
    return false
  }
}

/**
 * Official 2.1.335 (#6): returns true on a local Linux desktop (not WSL,
 * Docker/container, or SSH, and requires `DISPLAY` or `WAYLAND_DISPLAY`).
 */
export function isLinuxDesktopEnvironment(
  opts: DesktopPlatformCheckOptions = {},
): boolean {
  const env = opts.env ?? process.env
  const isWsl =
    opts.isWsl ??
    (getPlatform() === 'wsl' || Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP))
  if (isWsl) return false
  const isContainer = opts.isContainer ?? detectContainerDefault(env)
  if (isContainer) return false
  if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return false
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
}

export function isDesktopSupportedPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  opts: DesktopPlatformCheckOptions = {},
): boolean {
  if (platform === 'darwin') {
    return true
  }
  // Gold 334 (#420): support Windows on both x64 and Arm64 computers.
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    return true
  }
  // Official 2.1.335 (#6): support Linux desktop (not WSL, Docker, or SSH).
  if (platform === 'linux') {
    return isLinuxDesktopEnvironment(opts)
  }
  return false
}

function isSupportedPlatform(): boolean {
  return isDesktopSupportedPlatform()
}

const desktop = {
  type: 'local-jsx',
  name: 'desktop',
  aliases: ['app'],
  description: 'Continue the current session in Claude Desktop',
  availability: ['claude-ai'],
  isEnabled: isSupportedPlatform,
  get isHidden() {
    return !isSupportedPlatform()
  },
  load: () => import('./desktop.js'),
} satisfies Command

export default desktop

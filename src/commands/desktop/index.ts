import type { Command } from '../../commands.js'

export function isDesktopSupportedPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): boolean {
  if (platform === 'darwin') {
    return true
  }
  // Gold 334 (#420): support Windows on both x64 and Arm64 computers.
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    return true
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

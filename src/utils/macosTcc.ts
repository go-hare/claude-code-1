import { homedir } from 'os'
import * as platformPath from 'path'

/**
 * Official 2.1.339 (#47) + 2.1.345 (#330): macOS TCC-protected subdirectories
 * under `$HOME`. Skip probing/watching them during startup when cwd is `$HOME`
 * so Claude Code never triggers spurious macOS folder-access dialogs.
 */
export const MACOS_TCC_PROTECTED_HOME_SUBDIRS = new Set([
  'Desktop',
  'Documents',
  'Downloads',
  'Library',
  'Movies',
  'Music',
  'Pictures',
  'Trash',
])

export function isMacosTccProtectedHomeSubdir(
  targetPath: string,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'darwin') return false
  const resolvedHome = platformPath.resolve(home)
  const resolvedTarget = platformPath.resolve(targetPath)
  const rel = platformPath.relative(resolvedHome, resolvedTarget)
  if (!rel || rel.startsWith('..') || platformPath.isAbsolute(rel)) {
    return false
  }
  const firstSegment = rel.split(platformPath.sep)[0] ?? ''
  return MACOS_TCC_PROTECTED_HOME_SUBDIRS.has(firstSegment)
}

export function shouldSkipRecursiveHomeWatch(
  dirPath: string,
  home: string = homedir(),
): boolean {
  return platformPath.resolve(dirPath) === platformPath.resolve(home)
}

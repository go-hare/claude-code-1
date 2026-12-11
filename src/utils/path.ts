import { lstatSync, readFileSync } from 'fs'
import { homedir } from 'os'
import {
  dirname,
  isAbsolute,
  join,
  normalize,
  posix,
  relative,
  resolve,
  win32,
} from 'path'
import { getCwd } from './cwd.js'
import { getFsImplementation } from './fsOperations.js'
import { getPlatform } from './platform.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'
import { posixPathToWindowsPath } from './windowsPaths.js'

/**
 * Official 2.1.339 (#28): strip matching outer single/double quotes and
 * unescape dragged-in shell escapes (`\ `, `\'`, `\"`, `\\`, etc.) so paths
 * pasted or dragged into `/add-dir`, `/cd`, and `/export` resolve cleanly.
 */
export function unescapeDraggedPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  if (trimmed.length >= 2) {
    const first = trimmed[0]
    const last = trimmed[trimmed.length - 1]
    if (first === "'" && last === "'") {
      return trimmed.slice(1, -1)
    }
    if (first === '"' && last === '"') {
      const inner = trimmed.slice(1, -1)
      return inner.replace(/\\(["\\$`])/g, '$1')
    }
  }
  if (process.platform === 'win32') {
    return trimmed
  }
  return trimmed.replace(/\\([ '"\\()&;[\]{}!$*?#~<>|])/g, '$1')
}

/**
 * densable `Rwr` — strip Windows extended-length prefixes during path expansion.
 * More aggressive than densable `Xpr` / `stripWindowsLongPathPrefix`: any `\\?\`
 * prefix is removed (not only drive-letter forms).
 *
 * - `\\?\UNC\server\share` → `\\server\share`
 * - `\\?\C:\Users\...` → `C:\Users\...`
 * - `\\?\volume{...}` → `volume{...}` (caller may still treat as device path)
 * - densable 2.1.233 #11: `\??\UNC\server\share` / `\??\C:\...` NT object prefix
 */
export function stripWindowsExtendedPathPrefix(path: string): string {
  // NT object manager device prefix `\??\` (and `/??/`) — before classic `\\?\`
  // `\??\UNC\server` → slice(8) past `\??\UNC\` then re-prefix `\\`
  if (/^[\\/]\?\?[\\/]unc[\\/]/i.test(path)) return '\\\\' + path.slice(8)
  if (/^[\\/]\?\?[\\/]/.test(path)) return path.slice(4)
  if (/^\\\\\?\\unc\\/i.test(path)) return '\\\\' + path.slice(8)
  if (path.startsWith('\\\\?\\')) return path.slice(4)
  return path
}

/**
 * densable `Xpr` — strip only well-formed long-path prefixes (drive letter or UNC).
 * Leaves other `\\?\…` device paths intact (unlike {@link stripWindowsExtendedPathPrefix}).
 */
export function stripWindowsLongPathPrefixXpr(path: string): string {
  if (path.startsWith('\\\\?\\UNC\\')) return '\\\\' + path.slice(8)
  if (path.startsWith('\\\\?\\') && path.length >= 7 && path[5] === ':') {
    return path.slice(4)
  }
  return path
}

/**
 * Official 2.1.336 (#179 `chunk-e46qzywj.js@781308` `LG` & `BG`):
 * - `WINDOWS_REMOTE_OR_UNSAFE_NT_RE` (`LG`): remote/UNC/Mup/LanmanRedirector/GLOBALROOT/Device NT paths (MUST stay blocked)
 * - `WINDOWS_LOCAL_VOLUME_DEVICE_RE` (`BG`): local drive/drive-less volume GUID junctions (`\\?\Volume{GUID}\`, `HarddiskVolume`, etc.) allowed as local volumes.
 */
export const WINDOWS_REMOTE_OR_UNSAFE_NT_RE =
  /^[\\/](?:UNC|Mup|LanmanRedirector|GLOBALROOT|GLOBAL\?\?|Global|DosDevices|Device)(?:[\\/]|$)/i

export const WINDOWS_LOCAL_VOLUME_DEVICE_RE =
  /^[\\/](?:[a-z]:|Volume\{[0-9a-f-]+\}|HarddiskVolume\d+|PhysicalDrive\d+|CdRom\d+|pipe)(?:[\\/]|$)/i

/**
 * True when `path` is a Windows local volume device path such as
 * `\\?\Volume{12345678-1234-1234-1234-123456789abc}\...` or `\\?\C:\...`
 * (and NOT a remote UNC / Mup / LanmanRedirector / GLOBALROOT path).
 */
export function isWindowsLocalVolumePath(path: string): boolean {
  if (!/^[\\/]{2}[?.][\\/]/.test(path)) return false
  if (isWindowsRemoteOrUnsafeNtDevicePath(path)) return false
  return WINDOWS_LOCAL_VOLUME_DEVICE_RE.test(path.slice(3))
}

/**
 * True when `path` targets an unsafe NT/UNC redirector (`UNC`, `Mup`,
 * `LanmanRedirector`, `GLOBALROOT`, `DosDevices`, `Device`).
 */
export function isWindowsRemoteOrUnsafeNtDevicePath(path: string): boolean {
  if (/^[\\/]{2}[?.][\\/]/.test(path)) {
    return WINDOWS_REMOTE_OR_UNSAFE_NT_RE.test(path.slice(3))
  }
  if (/^[\\/]\?\?[\\/]/.test(path)) {
    return WINDOWS_REMOTE_OR_UNSAFE_NT_RE.test(path.slice(3))
  }
  return false
}

/**
 * densable `UOo` — true when win32.toNamespacedPath looks like `\\?\UNC\…`
 * (network UNC that must not be resolve()'d against cwd).
 */
function isWindowsNamespacedUnc(path: string): boolean {
  const namespaced = win32.toNamespacedPath(path)
  return /^[\\/]{2}[?.][\\/]unc[\\/]/i.test(namespaced)
}

/**
 * Expands a path that may contain tilde notation (~) to an absolute path.
 *
 * On Windows, POSIX-style paths (e.g., `/c/Users/...`) are automatically converted
 * to Windows format (e.g., `C:\Users\...`). The function always returns paths in
 * the native format for the current platform.
 *
 * @param path - The path to expand, may contain:
 *   - `~` - expands to user's home directory
 *   - `~/path` - expands to path within user's home directory
 *   - absolute paths - returned normalized
 *   - relative paths - resolved relative to baseDir
 *   - POSIX paths on Windows - converted to Windows format
 * @param baseDir - The base directory for resolving relative paths (defaults to current working directory)
 * @returns The expanded absolute path in the native format for the current platform
 *
 * @throws {Error} If path is invalid
 *
 * @example
 * expandPath('~') // '/home/user'
 * expandPath('~/Documents') // '/home/user/Documents'
 * expandPath('./src', '/project') // '/project/src'
 * expandPath('/absolute/path') // '/absolute/path'
 */
export function expandPath(path: string, baseDir?: string): string {
  // Set default baseDir to getCwd() if not provided
  const actualBaseDir = baseDir ?? getCwd() ?? getFsImplementation().cwd()

  // Input validation
  if (typeof path !== 'string') {
    throw new TypeError(`Path must be a string, received ${typeof path}`)
  }

  if (typeof actualBaseDir !== 'string') {
    throw new TypeError(
      `Base directory must be a string, received ${typeof actualBaseDir}`,
    )
  }

  // Security: Check for null bytes
  if (path.includes('\0') || actualBaseDir.includes('\0')) {
    throw new Error('Path contains null bytes')
  }

  const isSyntheticPosixPath = (value: string): boolean =>
    value.includes('/') && !value.includes('\\') && !/^[A-Za-z]:/.test(value)

  // Handle empty or whitespace-only paths
  const trimmedPath = path.trim()
  if (!trimmedPath) {
    if (getPlatform() === 'windows' && isSyntheticPosixPath(actualBaseDir)) {
      return posix.normalize(actualBaseDir).normalize('NFC')
    }
    return normalize(actualBaseDir).normalize('NFC')
  }

  // Handle home directory notation
  if (trimmedPath === '~') {
    return homedir().normalize('NFC')
  }

  if (trimmedPath.startsWith('~/')) {
    return join(homedir(), trimmedPath.slice(2)).normalize('NFC')
  }

  // On Windows, convert POSIX-style paths (e.g., /c/Users/...) to Windows format
  let processedPath = trimmedPath
  if (getPlatform() === 'windows') {
    // densable `_$`: Rwr(…) before further expansion — prevents crash on `\\?\` / UNC
    processedPath = stripWindowsExtendedPathPrefix(processedPath)
    if (processedPath.match(/^\/[a-z]\//i)) {
      try {
        processedPath = posixPathToWindowsPath(processedPath)
      } catch {
        // If conversion fails, keep stripped path
      }
    }
    // densable: capitalize drive letter after strip
    if (/^[a-z]:/.test(processedPath)) {
      processedPath = processedPath[0]!.toUpperCase() + processedPath.slice(1)
    }
    // densable UOo && !glob: early win32.normalize for network UNC
    if (
      isWindowsNamespacedUnc(processedPath) &&
      !processedPath.includes('*') &&
      !processedPath.includes('?')
    ) {
      return win32.normalize(processedPath).normalize('NFC')
    }
  }

  // Handle absolute paths
  if (isAbsolute(processedPath)) {
    if (getPlatform() === 'windows' && isSyntheticPosixPath(processedPath)) {
      return posix.normalize(processedPath).normalize('NFC')
    }
    return normalize(processedPath).normalize('NFC')
  }

  // Handle relative paths
  if (
    getPlatform() === 'windows' &&
    isSyntheticPosixPath(actualBaseDir) &&
    !/^[A-Za-z]:/.test(processedPath) &&
    !processedPath.startsWith('\\\\')
  ) {
    return posix.resolve(actualBaseDir, processedPath).normalize('NFC')
  }
  return resolve(actualBaseDir, processedPath).normalize('NFC')
}

/**
 * Converts an absolute path to a relative path from cwd, to save tokens in
 * tool output. If the path is outside cwd (relative path would start with ..),
 * returns the absolute path unchanged so it stays unambiguous.
 *
 * @param absolutePath - The absolute path to relativize
 * @returns Relative path if under cwd, otherwise the original absolute path
 */
export function toRelativePath(absolutePath: string): string {
  const relativePath = relative(getCwd(), absolutePath)
  // If the relative path would go outside cwd (starts with ..), keep absolute
  return relativePath.startsWith('..') ? absolutePath : relativePath
}

/**
 * Gets the directory path for a given file or directory path.
 * If the path is a directory, returns the path itself.
 * If the path is a file or doesn't exist, returns the parent directory.
 *
 * @param path - The file or directory path
 * @returns The directory path
 */
export function getDirectoryForPath(path: string): string {
  const absolutePath = expandPath(path)
  // SECURITY: Skip filesystem operations for UNC paths to prevent NTLM credential leaks.
  if (absolutePath.startsWith('\\\\') || absolutePath.startsWith('//')) {
    return dirname(absolutePath)
  }
  try {
    const stats = getFsImplementation().statSync(absolutePath)
    if (stats.isDirectory()) {
      return absolutePath
    }
  } catch {
    // Path doesn't exist or can't be accessed
  }
  // If it's not a directory or doesn't exist, return the parent directory
  return dirname(absolutePath)
}

/**
 * Checks if a path contains directory traversal patterns that navigate to parent directories.
 *
 * @param path - The path to check for traversal patterns
 * @returns true if the path contains traversal (e.g., '../', '..\', or ends with '..')
 */
export function containsPathTraversal(path: string): boolean {
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)
}

/**
 * densable `yR` — raw `.` / `..` path segments (cwd read-back / containment).
 * Broader than {@link containsPathTraversal}: also matches single `.` segments.
 */
export function hasPathDotSegment(path: string): boolean {
  return /(^|[\\/])\.{1,2}([\\/]|$)/.test(path)
}

/**
 * densable `Jw` — NT object-manager device prefix `\??\` / `/??/`.
 * Distinct from classic `\\?\` / `\\.\` (see {@link isWindowsDeviceNamespacePath}).
 */
export function isNtObjectNamespacePath(path: string): boolean {
  return /^[\\/]\?\?[\\/]/.test(path)
}

/**
 * densable `Dwe` — NT `\??\` spelling, including after win32.normalize when `??` remains.
 */
export function isNtObjectNamespacePathNormalized(path: string): boolean {
  if (isNtObjectNamespacePath(path)) return true
  if (!path.includes('??')) return false
  return isNtObjectNamespacePath(
    getPlatform() === 'windows' ? win32.normalize(path) : path,
  )
}

/**
 * densable `Yhe` — Windows device-namespace `\\?\` / `\\.\` / `//?/` / `//./`.
 */
export function isWindowsDeviceNamespacePath(path: string): boolean {
  return /^[\\/]{2}[?.][\\/]/.test(path)
}

/**
 * densable `su` — UNC-shaped (`//` / `\\`) or NT-object `\??\` (via Dwe).
 */
export function isUncOrNtObjectPath(path: string): boolean {
  return /^[\\/]{2}/.test(path) || isNtObjectNamespacePathNormalized(path)
}

/**
 * densable `db` / hooks `isWslUncPath` — WSL UNC treated as local-ish.
 */
export function isWslUncPath(path: string): boolean {
  return /^[\\/]{2}wsl(\$|\.localhost)[\\/]/i.test(path)
}

/**
 * densable `qh` — network UNC (UNC-shaped and not WSL).
 */
export function isNetworkUncPath(path: string): boolean {
  return isUncOrNtObjectPath(path) && !isWslUncPath(path)
}

/**
 * densable workflow `s7t` only: `su(e) || Jw(e)` (`bu` stub false).
 * Do NOT reuse for include/edit — those are `su&&!db||Jw` and must keep WSL.
 */
export function isNetworkNtOrAutomountPath(path: string): boolean {
  return (
    isUncOrNtObjectPath(path) ||
    isNtObjectNamespacePath(path) ||
    isNtObjectNamespacePathNormalized(path)
  )
}

/**
 * densable include `sTe` / single-path form of edit_guard:
 * `(su && !db) || Jw` (`bu` stub false). WSL UNC is kept.
 */
export function isUnsafeNetworkOrNtIncludePath(path: string): boolean {
  return (
    (isUncOrNtObjectPath(path) && !isWslUncPath(path)) ||
    isNtObjectNamespacePath(path)
  )
}

/**
 * densable publish gate: `Yhe(y) || Jw(y)` — device- or NT-namespace spellings.
 */
export function isDeviceOrNtNamespacePath(path: string): boolean {
  return isWindowsDeviceNamespacePath(path) || isNtObjectNamespacePath(path)
}

/**
 * densable `LSe` — a path is a network location or device path, as spelled.
 * Cross-root against the project root (`aze`), then `I5t` / darwin `p6`.
 * `$.fs` refuses these before it touches the filesystem.
 */
export function isPluginFsNetworkOrDevicePath(
  value: string,
  projectRoot: string | null,
): boolean {
  const ancestors = posixAncestorPaths(value)
  const rootAncestors =
    projectRoot === null ? [] : posixAncestorPaths(projectRoot)
  if (ancestors.some(segment => !rootAncestors.includes(segment))) return true
  if (!isPluginFsNetworkUnion(value) && !isDarwinNetworkMountPath(value)) {
    return false
  }
  if (isNetworkUncPath(value)) {
    return projectRoot === null || !isPathInsideRoot(value, projectRoot)
  }
  const server = posixNetworkServerName(value)
  const rootServer =
    projectRoot === null ? null : posixNetworkServerName(projectRoot)
  return server === null || server !== rootServer
}

/** densable `aze` — ancestor POSIX paths that land on `/net` or `/network/servers`. */
function posixAncestorPaths(value: string): string[] {
  if (!value.startsWith('/')) return []
  const out: string[] = []
  const stack: string[] = []
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      stack.pop()
      continue
    }
    stack.push(segment)
    if (isPosixNetworkAncestor(stack)) {
      out.push(foldPosixNetworkPath(`/${stack.join('/')}`))
    }
  }
  return out
}

/** densable `C` — `/net/<server>` or `/network/servers/<server>`. */
function isPosixNetworkAncestor(segments: readonly string[]): boolean {
  const head = foldAsciiUpper(segments[0] ?? '')
  return (
    (segments.length === 2 && head === 'NET') ||
    (segments.length === 3 &&
      head === 'NETWORK' &&
      foldAsciiUpper(segments[1] ?? '') === 'SERVERS')
  )
}

/** densable `O5t` — fold every segment but the last to upper, last to lower. */
function foldPosixNetworkPath(value: string): string {
  const parts = value.split('/').filter(Boolean)
  if (parts.length === 0) return value
  const last = parts.at(-1) ?? ''
  return `/${[
    ...parts.slice(0, -1).map(foldAsciiUpper),
    last.replace(/[A-Z]/g, ch => ch.toLowerCase()),
  ].join('/')}`
}

/** densable `RR` — strip bidi/format marks, then ASCII-upper. */
function foldAsciiUpper(value: string): string {
  return value.replace(/[‌-‏‪-‮⁪-⁯﻿]/g, '').toUpperCase()
}

/** densable `I5t` — UNC / device / automount union. */
function isPluginFsNetworkUnion(value: string): boolean {
  return (
    isNetworkUncPath(value) ||
    isPosixAutomountRoot(value, 'net') ||
    isPosixAutomountRoot(value, 'network') ||
    isWindowsDeviceNamespacePath(value) ||
    isDarwinDotVolPath(value) ||
    isNtObjectNamespacePathNormalized(value) ||
    isNtGlobalDevicePath(value)
  )
}

/** densable `B_` / `qM` — a single `/net` or `/network` root segment. */
function isPosixAutomountRoot(value: string, root: 'net' | 'network'): boolean {
  if (!value.startsWith('/')) return false
  const stack: string[] = []
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      stack.pop()
      continue
    }
    stack.push(segment)
  }
  return stack.length === 1 && stack[0]?.toLowerCase() === root
}

/** densable `nb` — `/.vol` / `/.file` / `/.nofollow` / `/.resolve`. */
function isDarwinDotVolPath(value: string): boolean {
  if (!/\/\.(?:vol|file|nofollow|resolve)(?:\/|$)/i.test(value)) return false
  if (!value.startsWith('/')) return false
  const stack: string[] = []
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      stack.pop()
      continue
    }
    stack.push(segment)
    if (
      stack.length === 1 &&
      /^\.(?:vol|file|nofollow|resolve)$/i.test(segment)
    ) {
      return true
    }
  }
  return false
}

/** densable `Tdr` — `\GLOBAL??\` / `\GLOBALROOT\` / `\DosDevices\` / `\Device\`. */
function isNtGlobalDevicePath(value: string): boolean {
  return /^[\\/](GLOBAL\?\?|GLOBALROOT|DosDevices|Device)[\\/]/i.test(value)
}

/** densable `kX` — server name under a `/net` or `/network/servers` prefix. */
function posixNetworkServerName(value: string): string | null {
  if (!value.startsWith('/')) return null
  const stack: string[] = []
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      stack.pop()
      continue
    }
    stack.push(segment)
    if (isPosixNetworkAncestor(stack)) {
      return segment.replace(/[A-Z]/g, ch => ch.toLowerCase())
    }
  }
  return null
}

/**
 * densable `ste` inverted — true when a UNC path stays inside the project
 * root. Device and NT spellings are never inside (gold `ste` returns true,
 * so `LSe` refuses them).
 */
function isPathInsideRoot(value: string, root: string): boolean {
  if (!isNetworkUncPath(value)) return false
  if (isWindowsDeviceNamespacePath(value) || isNtObjectNamespacePath(value)) {
    return false
  }
  const folded = stripWindowsLongPathPrefixXpr(value).toLowerCase()
  const foldedRoot = stripWindowsLongPathPrefixXpr(root).toLowerCase()
  return folded === foldedRoot || folded.startsWith(`${foldedRoot}\\`)
}

export type DarwinHomeAutomountDeps = {
  readAutoMaster: () => string
  homeIsOwnMount: () => boolean
}

const DEFAULT_DARWIN_HOME_AUTOMOUNT_DEPS: DarwinHomeAutomountDeps = {
  readAutoMaster: () => readFileSync('/etc/auto_master', 'utf8'),
  homeIsOwnMount: () => {
    let homeStat: { dev: number | bigint }
    try {
      homeStat = lstatSync('/home')
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return true
      throw err
    }
    return homeStat.dev !== lstatSync('/Users').dev
  },
}

const darwinHomeAutomountHostSlot = new HostSlot<{
  cachedDarwinHomeAutomounted: boolean | undefined
}>(() => ({
  cachedDarwinHomeAutomounted: undefined,
}))

export function resetDarwinHomeAutomountedForTesting(): void {
  darwinHomeAutomountHostSlot.of(
    getBootstrapSessionHost(),
  ).cachedDarwinHomeAutomounted = undefined
}

/**
 * Gold `ht()` — check whether `/home` is automounted on macOS via
 * `/etc/auto_master` or `lstatSync('/home').dev !== lstatSync('/Users').dev`.
 * Fails safe to `true` on unexpected errors.
 */
export function isDarwinHomeAutomounted(
  deps: DarwinHomeAutomountDeps = DEFAULT_DARWIN_HOME_AUTOMOUNT_DEPS,
): boolean {
  const useDefault = deps === DEFAULT_DARWIN_HOME_AUTOMOUNT_DEPS
  const hostState = useDefault
    ? darwinHomeAutomountHostSlot.of(getBootstrapSessionHost())
    : undefined
  if (
    hostState !== undefined &&
    hostState.cachedDarwinHomeAutomounted !== undefined
  ) {
    return hostState.cachedDarwinHomeAutomounted
  }
  let result: boolean
  try {
    let hasHomeEntry = false
    try {
      hasHomeEntry = deps
        .readAutoMaster()
        .split('\n')
        .some(line => {
          const fields = line.replace(/#.*$/, '').trim().split(/\s+/)
          return fields.length >= 2 && fields[0]!.toLowerCase() === '/home'
        })
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
    result = hasHomeEntry || deps.homeIsOwnMount()
  } catch {
    return true
  }
  if (hostState !== undefined) {
    hostState.cachedDarwinHomeAutomounted = result
  }
  return result
}

/**
 * densable `p6` / `nj` — darwin `/network/…` and (when `/home` is
 * automounted) a `/home/<user>` that is not this user's home.
 * Other platforms are never a darwin network mount.
 */
function isDarwinNetworkMountPath(
  value: string,
  platform: NodeJS.Platform = process.platform,
  homeAutomounted: boolean = platform === 'darwin' && isDarwinHomeAutomounted(),
): boolean {
  if (platform !== 'darwin') return false
  if (isPosixAutomountRoot(value, 'network') || isDarwinDotVolPath(value)) {
    return true
  }
  if (!value.startsWith('/')) return false
  const ancestors = posixAncestorPaths(value)
  if (ancestors.some(segment => segment.startsWith('/NETWORK/'))) return true
  if (!homeAutomounted) return false
  const homes = ancestors.filter(segment => segment.startsWith('/HOME/'))
  if (homes.length === 0) return false
  const own = ownDarwinHomePrefix()
  return homes.some(home => home !== own)
}

/** densable `bn` — `/home/<user>` of the current home directory, or null. */
function ownDarwinHomePrefix(): string | null {
  let home: string
  try {
    home = homedir()
  } catch {
    return null
  }
  const match = /^\/home\/([^/]+)/.exec(home)
  return match ? `/HOME/${match[1]}` : null
}

// Re-export from the shared zero-dep source.
export { sanitizePath } from './sessionStoragePortable.js'

/**
 * Normalizes a path for use as a JSON config key.
 * On Windows, paths can have inconsistent separators (C:\path vs C:/path)
 * depending on whether they come from git, Node.js APIs, or user input.
 * This normalizes to forward slashes for consistent JSON serialization.
 *
 * @param path - The path to normalize
 * @returns The normalized path with consistent forward slashes
 */
export function normalizePathForConfigKey(path: string): string {
  // First use Node's normalize to resolve . and .. segments
  const normalized = normalize(path)
  // Then convert all backslashes to forward slashes for consistent JSON keys
  // This is safe because forward slashes work in Windows paths for most operations
  return normalized.replace(/\\/g, '/')
}

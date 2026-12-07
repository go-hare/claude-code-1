import { readdir } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { coerce as semverCoerce } from 'semver'
import { getSessionId } from '../bootstrap/state.js'
import { getCwd } from './cwd.js'
import { logForDebugging } from './debug.js'
import { execFileNoThrow } from './execFileNoThrow.js'
import { pathExists } from './file.js'
import { gte as semverGte } from './semver.js'

export const MIN_DESKTOP_VERSION = '1.1.9669'
const CLAUDE_DESKTOP_BUNDLE_ID = 'com.anthropic.claudefordesktop'
const SYSTEM_CLAUDE_APP_PATH = '/Applications/Claude.app'

/**
 * Official 2.1.335 (#6) `Ae` in `chunk-hrr6c3g1.js`: extra Linux PATH dirs for
 * snap / Nix desktop environments when invoking `xdg-mime` / `xdg-open`.
 */
export const LINUX_DESKTOP_EXTRA_PATH =
  '/snap/bin:/run/current-system/sw/bin:/run/current-system/profile/bin'

/**
 * Official 2.1.337 (#350) `h` in `chunk-hrr6c3g1.js`: CLI launch flags that
 * Claude Desktop will not inherit when handing off a session.
 */
export const DESKTOP_IGNORED_LAUNCH_FLAGS = new Set([
  '--add-dir',
  '--agents',
  '--allowedTools',
  '--allowed-tools',
  '--bare',
  '--disable-slash-commands',
  '--disallowedTools',
  '--disallowed-tools',
  '--effort',
  '--fallback-model',
  '--mcp-config',
  '--plugin-dir',
  '--plugin-url',
  '--restricted',
  '--safe-mode',
  '--setting-sources',
  '--settings',
  '--strict-mcp-config',
  '--tools',
])

/**
 * Official 2.1.337 (#350) `zXi()` in `chunk-hrr6c3g1.js`: return deduplicated
 * CLI launch flags from `argv` that Claude Desktop will not use.
 */
export function getDesktopIgnoredLaunchFlags(
  argv: readonly string[] = process.argv.slice(2),
): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const arg of argv) {
    if (arg === '--') break
    if (!arg.startsWith('--')) continue
    const eqIdx = arg.indexOf('=')
    const flag = eqIdx === -1 ? arg : arg.slice(0, eqIdx)
    if (DESKTOP_IGNORED_LAUNCH_FLAGS.has(flag) && !seen.has(flag)) {
      seen.add(flag)
      result.push(flag)
    }
  }
  return result
}

export function buildLinuxDesktopEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const existingPath = env.PATH ?? ''
  const parts = existingPath.split(':').filter(Boolean)
  const extras = LINUX_DESKTOP_EXTRA_PATH.split(':').filter(
    dir => !parts.includes(dir),
  )
  return {
    ...env,
    PATH: [...parts, ...extras].join(':'),
  }
}

async function readDarwinPlistKey(
  appPath: string,
  key: string,
  opts?: { timeout?: number },
): Promise<string | null> {
  const { code, stdout } = await execFileNoThrow(
    'defaults',
    ['read', `${appPath}/Contents/Info.plist`, key],
    opts,
  )
  if (code !== 0) {
    return null
  }
  const value = stdout.trim()
  return value.length > 0 ? value : null
}

/**
 * Official 2.1.321 (#1872): also check ~/Applications/Claude.app and verify
 * CFBundleIdentifier === 'com.anthropic.claudefordesktop'.
 */
export async function resolveDarwinClaudeAppPath(): Promise<string | null> {
  if (await pathExists(SYSTEM_CLAUDE_APP_PATH)) {
    return SYSTEM_CLAUDE_APP_PATH
  }
  const userAppPath = join(homedir(), 'Applications', 'Claude.app')
  if (
    (await pathExists(userAppPath)) &&
    (await readDarwinPlistKey(userAppPath, 'CFBundleIdentifier', {
      timeout: 5000,
    })) === CLAUDE_DESKTOP_BUNDLE_ID
  ) {
    return userAppPath
  }
  return null
}

function isDevMode(): boolean {
  if ((process.env.NODE_ENV as string) === 'development') {
    return true
  }

  // Local builds from build directories are dev mode even with NODE_ENV=production
  const pathsToCheck = [process.argv[1] || '', process.execPath || '']
  const buildDirs = [
    '/build-ant/',
    '/build-ant-native/',
    '/build-external/',
    '/build-external-native/',
  ]

  return pathsToCheck.some(p => buildDirs.some(dir => p.includes(dir)))
}

/**
 * Builds a deep link URL for Claude Desktop to resume a CLI session.
 * Format: claude://resume?session={sessionId}&cwd={cwd}
 * In dev mode: claude-dev://resume?session={sessionId}&cwd={cwd}
 */
function buildDesktopDeepLink(sessionId: string): string {
  const protocol = isDevMode() ? 'claude-dev' : 'claude'
  const url = new URL(`${protocol}://resume`)
  url.searchParams.set('session', sessionId)
  url.searchParams.set('cwd', getCwd())
  return url.toString()
}

/**
 * Check if Claude Desktop app is installed.
 * On macOS, checks for /Applications/Claude.app.
 * On Linux, checks if xdg-open can handle claude:// protocol.
 * On Windows, checks if the protocol handler exists.
 * In dev mode, always returns true (assumes dev Desktop is running).
 */
async function isDesktopInstalled(): Promise<boolean> {
  // In dev mode, assume the dev Desktop app is running
  if (isDevMode()) {
    return true
  }

  const platform = process.platform

  if (platform === 'darwin') {
    // Check for Claude.app in /Applications, then ~/Applications (verifying CFBundleIdentifier)
    return (await resolveDarwinClaudeAppPath()) !== null
  } else if (platform === 'linux') {
    // Official 2.1.335 (#6): include snap and Nix bin dirs on Linux PATH when
    // querying `xdg-mime` for the `claude://` handler.
    // Note: xdg-mime returns exit code 0 even with no handler, so check stdout too
    const { code, stdout } = await execFileNoThrow(
      'xdg-mime',
      ['query', 'default', 'x-scheme-handler/claude'],
      { env: buildLinuxDesktopEnv() },
    )
    return code === 0 && stdout.trim().length > 0
  } else if (platform === 'win32') {
    // On Windows, try to query the registry for the protocol handler
    const { code } = await execFileNoThrow('reg', [
      'query',
      'HKEY_CLASSES_ROOT\\claude',
      '/ve',
    ])
    return code === 0
  }

  return false
}

/**
 * Detect the installed Claude Desktop version.
 * On macOS, reads CFBundleShortVersionString from the app plist.
 * On Windows, finds the highest app-X.Y.Z directory in the Squirrel install.
 * Returns null if version cannot be determined.
 */
async function getDesktopVersion(): Promise<string | null> {
  const platform = process.platform

  if (platform === 'darwin') {
    const appPath = await resolveDarwinClaudeAppPath()
    if (!appPath) {
      return null
    }
    return readDarwinPlistKey(appPath, 'CFBundleShortVersionString')
  } else if (platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA
    if (!localAppData) {
      return null
    }
    const installDir = join(localAppData, 'AnthropicClaude')
    try {
      const entries = await readdir(installDir)
      const versions = entries
        .filter(e => e.startsWith('app-'))
        .map(e => e.slice(4))
        .filter(v => semverCoerce(v) !== null)
        .sort((a, b) => {
          const ca = semverCoerce(a)!
          const cb = semverCoerce(b)!
          return ca.compare(cb)
        })
      return versions.length > 0 ? versions[versions.length - 1]! : null
    } catch {
      return null
    }
  }

  return null
}

export type DesktopInstallStatus =
  | { status: 'not-installed' }
  | { status: 'version-too-old'; version: string }
  | { status: 'ready'; version: string }

/**
 * Check Desktop install status including version compatibility.
 */
export async function getDesktopInstallStatus(): Promise<DesktopInstallStatus> {
  const installed = await isDesktopInstalled()
  if (!installed) {
    return { status: 'not-installed' }
  }

  let version: string | null
  try {
    version = await getDesktopVersion()
  } catch {
    // Best effort — proceed with handoff if version detection fails
    return { status: 'ready', version: 'unknown' }
  }

  if (!version) {
    // Can't determine version — assume it's ready (dev mode or unknown install)
    return { status: 'ready', version: 'unknown' }
  }

  const coerced = semverCoerce(version)
  if (!coerced || !semverGte(coerced.version, MIN_DESKTOP_VERSION)) {
    return { status: 'version-too-old', version }
  }

  return { status: 'ready', version }
}

export type DeepLinkLaunchSpec = {
  command: string
  args: string[]
  options?: {
    windowsHide?: boolean
    leftRunning?: boolean
    env?: NodeJS.ProcessEnv
  }
}

/**
 * Gold 334 (#259) & 335 (#6): build the platform command + spawn options to open a
 * `claude://` deep link. On Windows, passes `windowsHide: false` and
 * `leftRunning: true` so `cmd /c start` does not inherit `SW_HIDE` into
 * Claude Desktop's main window. On Linux, augments PATH with snap & Nix dirs.
 */
export function getDeepLinkLaunchSpec(
  deepLinkUrl: string,
  platform: NodeJS.Platform = process.platform,
  devMode: boolean = isDevMode(),
): DeepLinkLaunchSpec | null {
  if (platform === 'darwin') {
    if (devMode) {
      return {
        command: 'osascript',
        args: [
          '-e',
          `tell application "Electron" to open location "${deepLinkUrl}"`,
        ],
      }
    }
    return { command: 'open', args: [deepLinkUrl] }
  }
  if (platform === 'linux') {
    return {
      command: 'xdg-open',
      args: [deepLinkUrl],
      options: { env: buildLinuxDesktopEnv() },
    }
  }
  if (platform === 'win32') {
    return {
      command: 'cmd',
      args: ['/c', 'start', '', deepLinkUrl],
      options: { windowsHide: false, leftRunning: true },
    }
  }
  return null
}

/**
 * Opens a deep link URL using the platform-specific mechanism.
 * Returns true if the command succeeded, false otherwise.
 */
async function openDeepLink(deepLinkUrl: string): Promise<boolean> {
  logForDebugging(`Opening deep link: ${deepLinkUrl}`)
  const spec = getDeepLinkLaunchSpec(deepLinkUrl)
  if (!spec) {
    return false
  }
  const { code } = await execFileNoThrow(spec.command, spec.args, spec.options)
  return code === 0
}

/**
 * Build and open a deep link to resume the current session in Claude Desktop.
 * Returns an object with success status and any error message.
 */
export async function openCurrentSessionInDesktop(): Promise<{
  success: boolean
  error?: string
  deepLinkUrl?: string
}> {
  const sessionId = getSessionId()

  // Check if Desktop is installed
  const installed = await isDesktopInstalled()
  if (!installed) {
    return {
      success: false,
      error:
        'Claude Desktop is not installed. Install it from https://claude.ai/download',
    }
  }

  // Build and open the deep link
  const deepLinkUrl = buildDesktopDeepLink(sessionId)
  const opened = await openDeepLink(deepLinkUrl)

  if (!opened) {
    return {
      success: false,
      error: 'Failed to open Claude Desktop. Please try opening it manually.',
      deepLinkUrl,
    }
  }

  return { success: true, deepLinkUrl }
}

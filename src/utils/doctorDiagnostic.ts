import { execa } from 'execa'
import { readFile, realpath } from 'fs/promises'
import { homedir } from 'os'
import { delimiter, join, posix, win32 } from 'path'
import { checkGlobalInstallPermissions } from './autoUpdater.js'
import { isInBundledMode } from './bundledMode.js'
import {
  checkHasTrustDialogAccepted,
  formatAutoUpdaterDisabledReason,
  getAutoUpdaterDisabledReason,
  getGlobalConfig,
  type InstallMethod,
} from './config.js'
import { getCwd } from './cwd.js'
import { isEnvTruthy } from './envUtils.js'
import { execFileNoThrow } from './execFileNoThrow.js'
import { getFsImplementation } from './fsOperations.js'
import {
  getShellType,
  isRunningFromLocalInstallation,
  localInstallationExists,
} from './localInstaller.js'
import {
  detectApk,
  detectAsdf,
  detectDeb,
  detectHomebrew,
  detectMise,
  detectPacman,
  detectRpm,
  detectWinget,
  getPackageManager,
} from './nativeInstaller/packageManagers.js'
import { getPlatform } from './platform.js'
import { detectCloudModelConfigWarnings } from './model/providers.js'
import { getRipgrepStatus } from './ripgrep.js'
import { SandboxManager } from './sandbox/sandbox-adapter.js'
import {
  diagnoseLinuxSandboxStartupFailure,
  resolveSandboxRuntimeOnPath,
} from './sandbox/adapter/diagnostics.js'
import { detectOtelMissingEndpointNotices } from './otelNotices.js'
import { getManagedFilePath } from './settings/managedPath.js'
import { CUSTOMIZATION_SURFACES } from './settings/types.js'
import {
  findClaudeAlias,
  findValidClaudeAlias,
  getShellConfigPaths,
} from './shellConfig.js'
import { jsonParse } from './slowOperations.js'
import { getLastUpdateResult, type LastUpdateResult } from './updateResult.js'
import { which } from './which.js'

export type InstallationType =
  | 'npm-global'
  | 'npm-local'
  | 'native'
  | 'package-manager'
  | 'development'
  | 'unknown'

export type DiagnosticInfo = {
  installationType: InstallationType
  version: string
  installationPath: string
  invokedBinary: string
  configInstallMethod: InstallMethod | 'not set'
  autoUpdates: string
  hasUpdatePermissions: boolean | null
  lastUpdateResult: LastUpdateResult | null
  multipleInstallations: Array<{ type: string; path: string }>
  warnings: Array<{ issue: string; fix: string }>
  recommendation?: string
  packageManager?: string
  ripgrepStatus: {
    working: boolean
    mode: 'system' | 'builtin' | 'embedded'
    systemPath: string | null
    note: string | null
  }
}

function getNormalizedPaths(): [invokedPath: string, execPath: string] {
  let invokedPath = process.argv[1] || ''
  let execPath = process.execPath || process.argv[0] || ''

  // On Windows, convert backslashes to forward slashes for consistent path matching
  if (getPlatform() === 'windows') {
    invokedPath = invokedPath.split(win32.sep).join(posix.sep)
    execPath = execPath.split(win32.sep).join(posix.sep)
  }

  return [invokedPath, execPath]
}

/**
 * True when this process is the Bun-compiled binary shipped under npm's
 * `@go-hare/claude-code` / `@go-hare/claude-code-*` packages (optionalDeps).
 * Those binaries report isInBundledMode() but must upgrade via npm, not GCS.
 */
export function isGoHareNpmShippedBinary(
  invokedPath?: string,
  execPath?: string,
): boolean {
  const [inv, exec] =
    invokedPath !== undefined && execPath !== undefined
      ? [invokedPath, execPath]
      : getNormalizedPaths()
  const haystack = `${inv}\0${exec}\0${process.execPath || ''}`
  // node_modules/@go-hare/claude-code or platform package
  if (/node_modules\/@go-hare\/claude-code(?:-[^/]+)?(?:\/|$)/.test(haystack)) {
    return true
  }
  // Scoped npm global layout sometimes omits intermediate package path segments
  // in edge cases; also match plain @go-hare path segments near claude binary.
  if (
    haystack.includes('/@go-hare/') &&
    (haystack.includes('claude-code') ||
      /\/claude(?:\.exe)?(?:\0|$)/.test(haystack))
  ) {
    return true
  }
  return false
}

export async function getCurrentInstallationType(): Promise<InstallationType> {
  if (process.env.NODE_ENV === 'development') {
    return 'development'
  }

  const [invokedPath] = getNormalizedPaths()

  // Check if running in bundled mode first
  if (isInBundledMode()) {
    // @go-hare ships Bun-compiled binaries via npm optionalDeps
    // (node_modules/@go-hare/claude-code[-platform]/…). Those are
    // "bundled" to Bun, but upgrades must use npm/bun install -g — not
    // Anthropic native/GCS. Treat as npm-global so AutoUpdater hits
    // MACRO.PACKAGE_URL on the public registry.
    if (isGoHareNpmShippedBinary()) {
      return 'npm-global'
    }
    // Check if this bundled instance was installed by a package manager
    if (
      detectHomebrew() ||
      detectWinget() ||
      detectMise() ||
      detectAsdf() ||
      (await detectPacman()) ||
      (await detectDeb()) ||
      (await detectRpm()) ||
      (await detectApk())
    ) {
      return 'package-manager'
    }
    return 'native'
  }

  // Check if running from local npm installation
  if (isRunningFromLocalInstallation()) {
    return 'npm-local'
  }

  // Check if we're in a typical npm global location
  const npmGlobalPaths = [
    '/usr/local/lib/node_modules',
    '/usr/lib/node_modules',
    '/opt/homebrew/lib/node_modules',
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/.nvm/versions/node/', // nvm installations
  ]

  if (npmGlobalPaths.some(path => invokedPath.includes(path))) {
    return 'npm-global'
  }

  // Also check for npm/nvm in the path even if not in standard locations
  if (invokedPath.includes('/npm/') || invokedPath.includes('/nvm/')) {
    return 'npm-global'
  }

  const npmConfigResult = await execa('npm config get prefix', {
    shell: true,
    reject: false,
  })
  const globalPrefix =
    npmConfigResult.exitCode === 0 ? npmConfigResult.stdout.trim() : null

  if (globalPrefix && invokedPath.startsWith(globalPrefix)) {
    return 'npm-global'
  }

  // If we can't determine, return unknown
  return 'unknown'
}

async function getInstallationPath(): Promise<string> {
  if (process.env.NODE_ENV === 'development') {
    return getCwd()
  }

  // For bundled/native builds, show the binary location
  if (isInBundledMode()) {
    // Try to find the actual binary that was invoked
    try {
      return await realpath(process.execPath)
    } catch {
      // This function doesn't expect errors
    }

    try {
      const path = await which('claude')
      if (path) {
        return path
      }
    } catch {
      // This function doesn't expect errors
    }

    // If we can't find it, check common locations
    try {
      await getFsImplementation().stat(join(homedir(), '.local/bin/claude'))
      return join(homedir(), '.local/bin/claude')
    } catch {
      // Not found
    }
    return 'native'
  }

  // For npm installations, use the path of the executable
  try {
    return process.argv[0] || 'unknown'
  } catch {
    return 'unknown'
  }
}

export function getInvokedBinary(): string {
  try {
    // For bundled/compiled executables, show the actual binary path
    if (isInBundledMode()) {
      return process.execPath || 'unknown'
    }

    // For npm/development, show the script path
    return process.argv[1] || 'unknown'
  } catch {
    return 'unknown'
  }
}

async function detectMultipleInstallations(): Promise<
  Array<{ type: string; path: string }>
> {
  const fs = getFsImplementation()
  const installations: Array<{ type: string; path: string }> = []

  // Check for local installation
  const localPath = join(homedir(), '.claude', 'local')
  if (await localInstallationExists()) {
    installations.push({ type: 'npm-local', path: localPath })
  }

  // Check for global npm installation
  const packagesToCheck = ['@anthropic-ai/claude-code']
  if (MACRO.PACKAGE_URL && MACRO.PACKAGE_URL !== '@anthropic-ai/claude-code') {
    packagesToCheck.push(MACRO.PACKAGE_URL)
  }
  // Official 2.1.341 (#216): bound npm prefix lookup so doctor never hangs indefinitely
  const npmResult = await execFileNoThrow(
    'npm',
    ['-g', 'config', 'get', 'prefix'],
    { abortSignal: AbortSignal.timeout(10_000) },
  )
  if (npmResult.code === 0 && npmResult.stdout) {
    const npmPrefix = npmResult.stdout.trim()
    const isWindows = getPlatform() === 'windows'

    // First check for active installations via bin/claude
    // Linux / macOS have prefix/bin/claude and prefix/lib/node_modules
    // Windows has prefix/claude and prefix/node_modules
    const globalBinPath = isWindows
      ? join(npmPrefix, 'claude')
      : join(npmPrefix, 'bin', 'claude')

    let globalBinExists = false
    try {
      await fs.stat(globalBinPath)
      globalBinExists = true
    } catch {
      // Not found
    }

    if (globalBinExists) {
      // Check if this is actually a Homebrew cask installation, not npm-global
      // When npm is installed via Homebrew, both can exist at /opt/homebrew/bin/claude
      // We need to resolve the symlink to see where it actually points
      let isCurrentHomebrewInstallation = false

      try {
        // Resolve the symlink to get the actual target
        const realPath = await realpath(globalBinPath)

        // If the symlink points to a Caskroom directory, it's a Homebrew cask
        // Only skip it if it's the same Homebrew installation we're currently running from
        if (realPath.includes('/Caskroom/')) {
          isCurrentHomebrewInstallation = detectHomebrew()
        }
      } catch {
        // If we can't resolve the symlink, include it anyway
      }

      if (!isCurrentHomebrewInstallation) {
        installations.push({ type: 'npm-global', path: globalBinPath })
      }
    } else {
      // If no bin/claude exists, check for orphaned packages (no bin/claude symlink)
      for (const packageName of packagesToCheck) {
        const globalPackagePath = isWindows
          ? join(npmPrefix, 'node_modules', packageName)
          : join(npmPrefix, 'lib', 'node_modules', packageName)

        try {
          await fs.stat(globalPackagePath)
          installations.push({
            type: 'npm-global-orphan',
            path: globalPackagePath,
          })
        } catch {
          // Package not found
        }
      }
    }
  }

  // Check for native installation

  // Check common native installation paths
  const nativeBinPath = join(homedir(), '.local', 'bin', 'claude')
  try {
    await fs.stat(nativeBinPath)
    installations.push({ type: 'native', path: nativeBinPath })
  } catch {
    // Not found
  }

  // Also check if config indicates native installation
  const config = getGlobalConfig()
  if (config.installMethod === 'native') {
    const nativeDataPath = join(homedir(), '.local', 'share', 'claude')
    try {
      await fs.stat(nativeDataPath)
      if (!installations.some(i => i.type === 'native')) {
        installations.push({ type: 'native', path: nativeDataPath })
      }
    } catch {
      // Not found
    }
  }

  return installations
}

async function detectConfigurationIssues(
  type: InstallationType,
): Promise<Array<{ issue: string; fix: string }>> {
  const warnings: Array<{ issue: string; fix: string }> = []

  // Managed-settings forwards-compat: the schema preprocess silently drops
  // unknown strictPluginOnlyCustomization surface names so one future enum
  // value doesn't null out the entire policy file (settings.ts:101). But
  // admins should KNOW — read the raw file and diff. Runs before the
  // development-mode early return: this is config correctness, not an
  // install-path check, and it's useful to see during dev testing.
  try {
    const raw = await readFile(
      join(getManagedFilePath(), 'managed-settings.json'),
      'utf-8',
    )
    const parsed: unknown = jsonParse(raw)
    const field =
      parsed && typeof parsed === 'object'
        ? (parsed as Record<string, unknown>).strictPluginOnlyCustomization
        : undefined
    if (field !== undefined && typeof field !== 'boolean') {
      if (!Array.isArray(field)) {
        // .catch(undefined) in the schema silently drops this, so the rest
        // of managed settings survive — but the admin typed something
        // wrong (an object, a string, etc.).
        warnings.push({
          issue: `managed-settings.json: strictPluginOnlyCustomization has an invalid value (expected true or an array, got ${typeof field})`,
          fix: `The field is silently ignored (schema .catch rescues it). Set it to true, or an array of: ${CUSTOMIZATION_SURFACES.join(', ')}.`,
        })
      } else {
        const unknown = field.filter(
          x =>
            typeof x === 'string' &&
            !(CUSTOMIZATION_SURFACES as readonly string[]).includes(x),
        )
        if (unknown.length > 0) {
          warnings.push({
            issue: `managed-settings.json: strictPluginOnlyCustomization has ${unknown.length} value(s) this client doesn't recognize: ${unknown.map(String).join(', ')}`,
            fix: `These are silently ignored (forwards-compat). Known surfaces for this version: ${CUSTOMIZATION_SURFACES.join(', ')}. Either remove them, or this client is older than the managed-settings intended.`,
          })
        }
      }
    }
  } catch {
    // ENOENT (no managed settings) / parse error — not this check's concern.
    // Parse errors are surfaced by the settings loader itself.
  }

  const config = getGlobalConfig()

  // Skip most warnings for development mode
  if (type === 'development') {
    return warnings
  }

  // Check if ~/.local/bin is in PATH for native installations
  if (type === 'native') {
    const path = process.env.PATH || ''
    const pathDirectories = path.split(delimiter)
    const homeDir = homedir()
    const localBinPath = join(homeDir, '.local', 'bin')

    // On Windows, convert backslashes to forward slashes for consistent path matching
    let normalizedLocalBinPath = localBinPath
    if (getPlatform() === 'windows') {
      normalizedLocalBinPath = localBinPath.split(win32.sep).join(posix.sep)
    }

    // Check if ~/.local/bin is in PATH (handle both expanded and unexpanded forms)
    // Also handle trailing slashes that users may have in their PATH
    const localBinInPath = pathDirectories.some(dir => {
      let normalizedDir = dir
      if (getPlatform() === 'windows') {
        normalizedDir = dir.split(win32.sep).join(posix.sep)
      }
      // Remove trailing slashes for comparison (handles paths like /home/user/.local/bin/)
      const trimmedDir = normalizedDir.replace(/\/+$/, '')
      const trimmedRawDir = dir.replace(/[/\\]+$/, '')
      return (
        trimmedDir === normalizedLocalBinPath ||
        trimmedRawDir === '~/.local/bin' ||
        trimmedRawDir === '$HOME/.local/bin'
      )
    })

    if (!localBinInPath) {
      const isWindows = getPlatform() === 'windows'
      if (isWindows) {
        // Windows-specific PATH instructions
        const windowsLocalBinPath = localBinPath
          .split(posix.sep)
          .join(win32.sep)
        warnings.push({
          issue: `Native installation exists but ${windowsLocalBinPath} is not in your PATH`,
          fix: `Add it by opening: System Properties → Environment Variables → Edit User PATH → New → Add the path above. Then restart your terminal.`,
        })
      } else {
        // Unix-style PATH instructions
        const shellType = getShellType()
        const configPaths = getShellConfigPaths()
        const configFile = configPaths[shellType as keyof typeof configPaths]
        const displayPath = configFile
          ? configFile.replace(homedir(), '~')
          : 'your shell config file'

        warnings.push({
          issue:
            'Native installation exists but ~/.local/bin is not in your PATH',
          fix: `Run: echo 'export PATH="$HOME/.local/bin:$PATH"' >> ${displayPath} then open a new terminal or run: source ${displayPath}`,
        })
      }
    }
  }

  // Check for configuration mismatches
  // Skip these checks if DISABLE_INSTALLATION_CHECKS is set (e.g., in HFI)
  if (!isEnvTruthy(process.env.DISABLE_INSTALLATION_CHECKS)) {
    if (type === 'npm-local' && config.installMethod !== 'local') {
      warnings.push({
        issue: `Running from local installation but config install method is '${config.installMethod}'`,
        fix: 'Consider using native installation: claude install',
      })
    }

    if (type === 'native' && config.installMethod !== 'native') {
      warnings.push({
        issue: `Running native installation but config install method is '${config.installMethod}'`,
        fix: 'Run claude install to update configuration',
      })
    }
  }

  if (type === 'npm-global' && (await localInstallationExists())) {
    warnings.push({
      issue: 'Local installation exists but not being used',
      fix: 'Consider using native installation: claude install',
    })
  }

  const existingAlias = await findClaudeAlias()
  const validAlias = await findValidClaudeAlias()

  // Check if running local installation but it's not in PATH
  if (type === 'npm-local') {
    // Check if claude is already accessible via PATH
    const whichResult = await which('claude')
    const claudeInPath = !!whichResult

    // Only show warning if claude is NOT in PATH AND no valid alias exists
    if (!claudeInPath && !validAlias) {
      if (existingAlias) {
        // Alias exists but points to invalid target
        warnings.push({
          issue: 'Local installation not accessible',
          fix: `Alias exists but points to invalid target: ${existingAlias}. Update alias: alias claude="~/.claude/local/claude"`,
        })
      } else {
        // No alias exists and not in PATH
        warnings.push({
          issue: 'Local installation not accessible',
          fix: 'Create alias: alias claude="~/.claude/local/claude"',
        })
      }
    }
  }

  return warnings
}

export function detectLinuxGlobPatternWarnings(): Array<{
  issue: string
  fix: string
}> {
  if (getPlatform() !== 'linux') {
    return []
  }

  const warnings: Array<{ issue: string; fix: string }> = []
  const globPatterns = SandboxManager.getLinuxGlobPatternWarnings()

  if (globPatterns.length > 0) {
    // Show first 3 patterns, then indicate if there are more
    const displayPatterns = globPatterns.slice(0, 3).join(', ')
    const remaining = globPatterns.length - 3
    const patternList =
      remaining > 0 ? `${displayPatterns} (${remaining} more)` : displayPatterns

    warnings.push({
      issue: `Glob patterns in sandbox permission rules are not fully supported on Linux`,
      fix: `Found ${globPatterns.length} pattern(s): ${patternList}. On Linux, glob patterns in Edit/Read rules will be ignored.`,
    })
  }

  return warnings
}

/**
 * densable 2.1.229 Otv — doctor issue for unreliable sandbox network domain spellings.
 * SEA fix string is 1:1 with densable.
 */
function formatFoundList(entries: string[]): string {
  const head = entries.slice(0, 3).join(', ')
  const more = entries.length - 3
  return more > 0 ? `${head} (${more} more)` : head
}

export function detectUnbracketedIpv6DomainWarnings(): Array<{
  issue: string
  fix: string
}> {
  const entries = SandboxManager.getUnbracketedIpv6DomainWarnings()
  if (entries.length === 0) return []
  return [
    {
      issue: 'Sandbox network domain entries have unreliable spellings',
      fix: `Found: ${formatFoundList(entries)}. IPv6 literals must be bracketed, with any port 1-65535 and no leading zeros ("[::1]", "[::1]:443"); non-IPv6 entries must not contain wildcards in brackets, extra colons, "@", or path/query characters, and must use their canonical spelling (lowercase, no trailing dot, punycode). Until fixed, enforcement is conservative: a denied entry denies at least what any parseable reading denies (an entry with no parseable reading denies nothing); an allowed entry never allows more than written and may be removed entirely; bracketed IPv6-glob entries apply to in-process checks only, not the sandbox proxy.`,
    },
  ]
}

/**
 * densable 2.1.229 Dtv — injectHosts that can never match bare canonical IPv6 destinations.
 */
export function detectUnbracketedIpv6InjectHostWarnings(): Array<{
  issue: string
  fix: string
}> {
  const entries = SandboxManager.getUnbracketedIpv6InjectHostWarnings()
  if (entries.length === 0) return []
  return [
    {
      issue:
        'Sandbox credential injectHosts entries can never match their destination',
      fix: `Found: ${formatFoundList(entries)}. Credential injection matches the bare, canonically-compressed destination address exactly and ignores ports — rewrite each entry as that bare form (e.g. "::1", "2001:db8::1"). Bracketed, zone-id, or non-canonical IPv6 spellings never match, so the credential is never injected there.`,
    },
  ]
}

export function detectOtelMissingEndpointWarnings(
  env: NodeJS.ProcessEnv = process.env,
): Array<{ issue: string; fix: string }> {
  const notices = detectOtelMissingEndpointNotices(env)
  return notices.map(notice => {
    const splitIdx = notice.indexOf('. Set OTEL_')
    if (splitIdx !== -1) {
      return {
        issue: notice.slice(0, splitIdx + 1),
        fix: notice.slice(splitIdx + 2),
      }
    }
    return {
      issue: notice,
      fix: 'Set OTEL_EXPORTER_OTLP_ENDPOINT or the per-signal endpoint variable, then restart Claude Code.',
    }
  })
}

/**
 * Official 2.1.353 (#155): Detect Windows-style sandbox paths in user/project/local
 * settings on macOS and Linux, and detect when managed `sandbox.enabled: false`
 * overrides the user's own `sandbox.enabled: true` setting.
 */
const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/
const WINDOWS_UNC_PATH_RE = /^\\\\[^\\]/

export function isWindowsStyleSandboxPath(pathValue: string): boolean {
  const trimmed = pathValue.trim()
  if (!trimmed) return false
  if (WINDOWS_DRIVE_PATH_RE.test(trimmed)) return true
  if (WINDOWS_UNC_PATH_RE.test(trimmed)) return true
  // Backslash path separators (not escaped whitespace like `foo\ bar`)
  if (/\\[^\s]/.test(trimmed) && !trimmed.startsWith('/')) return true
  return false
}

export type SandboxSettingsSourceSnapshot = {
  userSettings?: {
    sandbox?: {
      enabled?: boolean
      filesystem?: {
        allowRead?: string[]
        denyRead?: string[]
        allowWrite?: string[]
        denyWrite?: string[]
      }
    }
  } | null
  projectSettings?: {
    sandbox?: {
      enabled?: boolean
      filesystem?: {
        allowRead?: string[]
        denyRead?: string[]
        allowWrite?: string[]
        denyWrite?: string[]
      }
    }
  } | null
  localSettings?: {
    sandbox?: {
      enabled?: boolean
      filesystem?: {
        allowRead?: string[]
        denyRead?: string[]
        allowWrite?: string[]
        denyWrite?: string[]
      }
    }
  } | null
  flagSettings?: {
    sandbox?: {
      enabled?: boolean
      filesystem?: {
        allowRead?: string[]
        denyRead?: string[]
        allowWrite?: string[]
        denyWrite?: string[]
      }
    }
  } | null
  policySettings?: {
    sandbox?: {
      enabled?: boolean
    }
  } | null
}

export function detectSandboxSettingsDoctorWarnings(options?: {
  platform?: ReturnType<typeof getPlatform>
  sources?: SandboxSettingsSourceSnapshot
}): Array<{ issue: string; fix: string }> {
  const warnings: Array<{ issue: string; fix: string }> = []
  const platform = options?.platform ?? getPlatform()
  let sources = options?.sources
  if (!sources) {
    try {
      const { getSettingsForSource } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./settings/settings.js') as typeof import('./settings/settings.js')
      sources = {
        userSettings: getSettingsForSource('userSettings'),
        projectSettings: getSettingsForSource('projectSettings'),
        localSettings: getSettingsForSource('localSettings'),
        flagSettings: getSettingsForSource('flagSettings'),
        policySettings: getSettingsForSource('policySettings'),
      }
    } catch {
      return warnings
    }
  }

  const ownSources = [
    sources.userSettings,
    sources.projectSettings,
    sources.localSettings,
    sources.flagSettings,
  ]

  // 1. Windows-style sandbox paths on macOS and Linux
  if (platform === 'macos' || platform === 'linux' || platform === 'wsl') {
    const windowsPaths: string[] = []
    for (const src of ownSources) {
      const fsCfg = src?.sandbox?.filesystem
      if (!fsCfg) continue
      const lists = [
        fsCfg.allowRead,
        fsCfg.denyRead,
        fsCfg.allowWrite,
        fsCfg.denyWrite,
      ]
      for (const list of lists) {
        if (!Array.isArray(list)) continue
        for (const entry of list) {
          if (typeof entry === 'string' && isWindowsStyleSandboxPath(entry)) {
            windowsPaths.push(entry)
          }
        }
      }
    }
    const uniqueWindowsPaths = Array.from(new Set(windowsPaths))
    if (uniqueWindowsPaths.length > 0) {
      warnings.push({
        issue:
          'Windows-style sandbox paths in your settings are ignored on macOS and Linux',
        fix: `Found: ${formatFoundList(uniqueWindowsPaths)}. Replace Windows-style paths in sandbox.filesystem settings with POSIX paths (such as /path/to/dir or ~/...).`,
      })
    }
  }

  // 2. Managed `sandbox.enabled: false` overriding user's `sandbox.enabled: true`
  const managedSandboxDisabled =
    sources.policySettings?.sandbox?.enabled === false
  const ownSandboxEnabled = ownSources.some(
    src => src?.sandbox?.enabled === true,
  )
  if (managedSandboxDisabled && ownSandboxEnabled) {
    warnings.push({
      issue:
        'Managed settings set sandbox.enabled: false, turning off your sandbox.enabled: true setting',
      fix: "Your organization's managed settings disable sandboxing and override your own sandbox.enabled setting. Contact your administrator if you need the sandbox enabled.",
    })
  }

  return warnings
}

/**
 * Official 2.1.352 (#273): Thresholds and checks for macOS `fseventsd` memory
 * usage and bare shell startup latency (without startup files).
 */
export const FSEVENTSD_MEMORY_WARNING_THRESHOLD_MB = 1024
export const SHELL_START_SLOW_THRESHOLD_MS = 150

const FSEVENTSD_TOP_LINE_RE = /^fseventsd +(\d+(?:\.\d+)?)([BKMG])/m

export function parseFseventsdMemoryMb(topOutput: string): number | null {
  const match = FSEVENTSD_TOP_LINE_RE.exec(topOutput)
  if (!match) return null
  const value = Number(match[1])
  const unit = match[2]
  if (!Number.isFinite(value) || value < 0) return null
  switch (unit) {
    case 'B':
      return value / (1024 * 1024)
    case 'K':
      return value / 1024
    case 'M':
      return value
    case 'G':
      return value * 1024
    default:
      return null
  }
}

function formatMemoryMbForDoctor(mb: number): string {
  if (mb >= 1024) {
    return `${(mb / 1024).toFixed(1)} GB`
  }
  return `${Math.round(mb)} MB`
}

export async function detectMacOsFseventsdMemoryWarning(options?: {
  platform?: ReturnType<typeof getPlatform>
  runTop?: () => Promise<string | null>
  thresholdMb?: number
}): Promise<{ issue: string; fix: string } | null> {
  const platform = options?.platform ?? getPlatform()
  if (platform !== 'macos') return null
  const thresholdMb =
    options?.thresholdMb ?? FSEVENTSD_MEMORY_WARNING_THRESHOLD_MB

  let output: string | null = null
  if (options?.runTop) {
    output = await options.runTop()
  } else {
    try {
      const res = await execFileNoThrow(
        '/usr/bin/top',
        ['-l', '1', '-stats', 'command,mem'],
        { timeout: 3000 },
      )
      if (res.code === 0) {
        output = res.stdout
      }
    } catch {
      return null
    }
  }
  if (!output) return null
  const mb = parseFseventsdMemoryMb(output)
  if (mb === null || mb < thresholdMb) return null
  return {
    issue: `Memory used by macOS's file-watching service (fseventsd): ${formatMemoryMbForDoctor(mb)}`,
    fix: 'Restart this Mac. Or run `sudo killall fseventsd` to restart only that service, then restart your open Claude Code sessions so they still detect changes to your settings.',
  }
}

export function getBareShellStartupArgs(shellPath: string): {
  cmd: string
  args: string[]
} {
  const base = shellPath.split(/[\\/]/).pop()?.toLowerCase() ?? 'sh'
  if (base === 'zsh') {
    return { cmd: shellPath, args: ['-f', '-c', ''] }
  }
  if (base === 'bash') {
    return { cmd: shellPath, args: ['--norc', '--noprofile', '-c', ''] }
  }
  if (base === 'fish') {
    return { cmd: shellPath, args: ['--no-config', '-c', ''] }
  }
  return { cmd: shellPath, args: ['-c', ''] }
}

export async function detectSlowBareShellStartupWarning(options?: {
  platform?: ReturnType<typeof getPlatform>
  shell?: string
  runs?: number
  thresholdMs?: number
  trusted?: boolean
  measureOnce?: () => Promise<number | null>
}): Promise<{ issue: string; fix: string } | null> {
  const platform = options?.platform ?? getPlatform()
  if (platform === 'windows') return null
  const trusted =
    options?.trusted ??
    (options?.measureOnce ? true : checkHasTrustDialogAccepted())
  if (!trusted) return null

  const runs = Math.max(1, options?.runs ?? 3)
  const thresholdMs = options?.thresholdMs ?? SHELL_START_SLOW_THRESHOLD_MS
  const shell = options?.shell ?? process.env.SHELL ?? '/bin/sh'
  const { cmd, args } = getBareShellStartupArgs(shell)

  let fastestMs: number | null = null
  for (let i = 0; i < runs; i++) {
    let elapsedMs: number | null
    if (options?.measureOnce) {
      elapsedMs = await options.measureOnce()
    } else {
      const start = performance.now()
      try {
        const res = await execFileNoThrow(cmd, args, { timeout: 3000 })
        elapsedMs = res.code === 0 ? performance.now() - start : null
      } catch {
        elapsedMs = null
      }
    }
    if (elapsedMs !== null && Number.isFinite(elapsedMs)) {
      fastestMs =
        fastestMs === null ? elapsedMs : Math.min(fastestMs, elapsedMs)
    }
  }

  if (fastestMs === null || fastestMs < thresholdMs) return null
  const rounded = Math.round(fastestMs)
  return {
    issue: `Shell start, without startup files: ${rounded} ms (fastest of ${runs}). That command normally takes under ${thresholdMs} ms. Slow starts delay the commands and hooks that Claude Code runs.`,
    fix: 'Check again when this machine is idle. If the command is still slow, show this to your IT team. A common cause is security software that scans every new process.',
  }
}

export async function getDoctorDiagnostic(): Promise<DiagnosticInfo> {
  const installationType = await getCurrentInstallationType()
  const version =
    typeof MACRO !== 'undefined' && MACRO.VERSION ? MACRO.VERSION : 'unknown'
  const installationPath = await getInstallationPath()
  const invokedBinary = getInvokedBinary()
  const multipleInstallations = await detectMultipleInstallations()
  const warnings = await detectConfigurationIssues(installationType)

  // Add glob pattern warnings for Linux sandboxing
  warnings.push(...detectLinuxGlobPatternWarnings())
  // densable 2.1.229 Otv / Dtv — unreliable IPv6 domain + injectHosts spellings
  warnings.push(...detectUnbracketedIpv6DomainWarnings())
  warnings.push(...detectUnbracketedIpv6InjectHostWarnings())
  // Official 2.1.328 (#544) — OTLP exporter enabled without endpoint
  warnings.push(...detectOtelMissingEndpointWarnings())
  // Official 2.1.353 (#155) — Windows-style sandbox paths on macOS/Linux &
  // managed sandbox.enabled: false overriding own sandbox.enabled: true
  warnings.push(...detectSandboxSettingsDoctorWarnings())
  // Official 2.1.352 (#273) — macOS fseventsd memory & bare shell startup speed
  if (process.env.NODE_ENV !== 'test') {
    const [fseventsdWarning, shellStartupWarning] = await Promise.all([
      detectMacOsFseventsdMemoryWarning().catch(() => null),
      detectSlowBareShellStartupWarning({
        trusted: checkHasTrustDialogAccepted(),
      }).catch(() => null),
    ])
    if (fseventsdWarning) warnings.push(fseventsdWarning)
    if (shellStartupWarning) warnings.push(shellStartupWarning)
  }

  // Add warnings for leftover npm installations when running native
  if (installationType === 'native') {
    const npmInstalls = multipleInstallations.filter(
      i =>
        i.type === 'npm-global' ||
        i.type === 'npm-global-orphan' ||
        i.type === 'npm-local',
    )

    const isWindows = getPlatform() === 'windows'

    for (const install of npmInstalls) {
      if (install.type === 'npm-global') {
        let uninstallCmd = 'npm -g uninstall @anthropic-ai/claude-code'
        if (
          MACRO.PACKAGE_URL &&
          MACRO.PACKAGE_URL !== '@anthropic-ai/claude-code'
        ) {
          uninstallCmd += ` && npm -g uninstall ${MACRO.PACKAGE_URL}`
        }
        warnings.push({
          issue: `Leftover npm global installation at ${install.path}`,
          fix: `Run: ${uninstallCmd}`,
        })
      } else if (install.type === 'npm-global-orphan') {
        warnings.push({
          issue: `Orphaned npm global package at ${install.path}`,
          fix: isWindows
            ? `Run: rmdir /s /q "${install.path}"`
            : `Run: rm -rf ${install.path}`,
        })
      } else if (install.type === 'npm-local') {
        warnings.push({
          issue: `Leftover npm local installation at ${install.path}`,
          fix: isWindows
            ? `Run: rmdir /s /q "${install.path}"`
            : `Run: rm -rf ${install.path}`,
        })
      }
    }
  }

  const config = getGlobalConfig()

  // Get config values for display
  const configInstallMethod = config.installMethod || 'not set'

  // Check permissions for global installations
  let hasUpdatePermissions: boolean | null = null
  if (installationType === 'npm-global') {
    const permCheck = await checkGlobalInstallPermissions()
    hasUpdatePermissions = permCheck.hasPermissions

    // Add warning if no permissions
    if (!hasUpdatePermissions && !getAutoUpdaterDisabledReason()) {
      warnings.push({
        issue: "Can't auto-update: npm global folder isn't writable",
        fix: 'Run `claude install` to switch to the native installer (no sudo)\nOr reinstall with a sudo-free npm (e.g. via nvm)\nOr `npm config set prefix ~/.npm-global`, add ~/.npm-global/bin to PATH, then reinstall',
      })
    }
  }

  // Get ripgrep status and configuration
  const ripgrepStatusRaw = getRipgrepStatus()

  // Provide simple ripgrep status info
  const ripgrepStatus = {
    working: ripgrepStatusRaw.working ?? true, // Assume working if not yet tested
    mode: ripgrepStatusRaw.mode,
    systemPath:
      ripgrepStatusRaw.mode === 'system' ? ripgrepStatusRaw.path : null,
    note: ripgrepStatusRaw.note ?? null,
  }

  // Get package manager info if running from package manager
  const packageManager =
    installationType === 'package-manager'
      ? await getPackageManager()
      : undefined

  // Official 2.1.345 (#298): Surface Bedrock/Vertex region mismatch and partial [1m] warnings
  for (const cw of detectCloudModelConfigWarnings()) {
    warnings.push({
      issue: cw.message,
      fix:
        cw.code === 'partial_1m_config'
          ? 'Use [1m] consistently across ANTHROPIC_MODEL and ANTHROPIC_DEFAULT_*_MODEL settings, or omit it from all of them.'
          : 'Update AWS_REGION / CLOUD_ML_REGION / VERTEX_REGION_CLAUDE_* or choose a model supported in your configured region.',
    })
  }

  // Official 2.1.341 (#243) & 2.1.345 (#356): Linux/WSL sandbox startup failure
  // diagnostics and `@anthropic-ai/sandbox-runtime` (srt) PATH check.
  if (SandboxManager.isSandboxEnabledInSettings()) {
    const currentPlatform = getPlatform()
    if (currentPlatform === 'linux' || currentPlatform === 'wsl') {
      const linuxDiag = diagnoseLinuxSandboxStartupFailure()
      if (linuxDiag) {
        warnings.push({
          issue: linuxDiag.reason,
          fix: 'Install bubblewrap/socat or check AppArmor/SELinux/user-namespace settings, then run /sandbox.',
        })
      }
    }
    const runtimeProbe = resolveSandboxRuntimeOnPath()
    if (!runtimeProbe.found && runtimeProbe.guidance) {
      warnings.push({
        issue: '@anthropic-ai/sandbox-runtime (srt) was not found on PATH',
        fix: runtimeProbe.guidance,
      })
    }
  }

  // Official 2.1.345 (#357): List invalid managed `sandbox` setting values in `claude doctor`.
  try {
    const { getSettingsWithErrors } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./settings/settings.js') as typeof import('./settings/settings.js')
    const { errors } = getSettingsWithErrors()
    for (const err of errors) {
      if (err.path === 'sandbox' || err.path.startsWith('sandbox.')) {
        warnings.push({
          issue: `Invalid sandbox setting (${err.path}): ${err.message}`,
          fix: `Fix "${err.path}" in ${err.file ?? 'your managed/settings file'} — invalid managed sandbox settings are no longer ignored and can restrict commands or stop startup.`,
        })
      }
    }
  } catch {
    // ignore settings load errors inside doctor
  }

  const lastUpdateResult = getLastUpdateResult()

  const diagnostic: DiagnosticInfo = {
    installationType,
    version,
    installationPath,
    invokedBinary,
    configInstallMethod,
    autoUpdates: (() => {
      const reason = getAutoUpdaterDisabledReason()
      return reason
        ? `disabled (${formatAutoUpdaterDisabledReason(reason)})`
        : 'enabled'
    })(),
    hasUpdatePermissions,
    lastUpdateResult,
    multipleInstallations,
    warnings,
    packageManager,
    ripgrepStatus,
  }

  return diagnostic
}

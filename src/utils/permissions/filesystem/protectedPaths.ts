import {
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'fs'
import { homedir } from 'os'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  posix,
  relative,
  resolve,
  sep,
} from 'path'
import {
  getFlagMcpConfigFilePaths,
  getOriginalCwd,
} from '../../../bootstrap/state.js'
import {
  getActiveAnthropicProfileName,
  getAnthropicConfigDir,
} from '../../anthropicProfile.js'
import { getCwd } from '../../cwd.js'
import { getClaudeConfigHomeDir } from '../../envUtils.js'
import { getErrnoCode } from '../../errors.js'
import {
  getFsImplementation,
  getPathsForPermissionCheck,
  walkPermissionPaths,
} from '../../fsOperations.js'
import { expandPath } from '../../path.js'
import { getPlatform } from '../../platform.js'
import {
  getCommandProducerScanRoots,
  isPathEqualOrUnder,
  isPathUnderDeniedCommandProducer,
  toComparablePath,
} from '../../plugins/commandProducerDirs.js'
import { SETTING_SOURCES } from '../../settings/constants.js'
import { getManagedSettingsDropInDir } from '../../settings/managedPath.js'
import { getSettingsFilePathForSource } from '../../settings/settings.js'
import {
  suspiciousWindowsSpelling,
  type TrustedNetworkDirectories,
} from '../trustedNetworkDirectories.js'
import {
  DANGEROUS_DIRECTORIES,
  DANGEROUS_FILES,
  normalizeCaseForComparison,
  resolvePathWithExistingAncestorRealpath,
} from './pathHelpers.js'
import { pathInWorkingPath } from './workingDirectories.js'

/**
 * Official 2.1.326 #307 / #308 (`Qke` / `_Oe` / `aQt` @289043378):
 * Claude Code's sign-in files that file tools must refuse to write and Bash
 * must ask before reaching.
 */
export function getClaudeSignInFilePaths(): string[] {
  const home = homedir()
  const dirs = new Set<string>([join(home, '.claude')])
  try {
    const configDir = getClaudeConfigHomeDir()
    if (configDir) dirs.add(configDir)
  } catch {
    // ignore if unavailable
  }
  const paths = new Set<string>()
  for (const dir of dirs) {
    paths.add(resolve(dir, '.credentials.json').normalize('NFC'))
  }
  paths.add(resolve(home, '.claude', '.device-keys.json').normalize('NFC'))
  return [...paths]
}

export function isClaudeSignInFilePath(filePath: string): boolean {
  const expanded = expandPath(filePath).normalize('NFC')
  const candidates = new Set<string>([
    expanded,
    resolvePathWithExistingAncestorRealpath(expanded).normalize('NFC'),
  ])
  const protectedPaths = new Set<string>()
  for (const target of getClaudeSignInFilePaths()) {
    const normTarget = target.normalize('NFC')
    protectedPaths.add(normTarget)
    protectedPaths.add(
      resolvePathWithExistingAncestorRealpath(normTarget).normalize('NFC'),
    )
  }
  const caseFold = getPlatform() === 'macos' || getPlatform() === 'windows'
  for (const cand of candidates) {
    const normCand = caseFold ? cand.toLowerCase() : cand
    for (const target of protectedPaths) {
      const normTarget = caseFold ? target.toLowerCase() : target
      if (normCand === normTarget) return true
    }
  }
  // Hard-link guard (official 2.1.328 `wg`): also check statSync dev/ino
  // equality against existing sign-in files so writing through a hard link
  // cannot modify .credentials.json or .device-keys.json.
  try {
    // eslint-disable-next-line custom-rules/no-sync-fs -- permission check is sync
    const candStat = statSync(expanded, { bigint: true })
    if (candStat.isFile() && candStat.ino !== 0n) {
      for (const target of protectedPaths) {
        try {
          // eslint-disable-next-line custom-rules/no-sync-fs -- permission check is sync
          const targetStat = statSync(target, { bigint: true })
          if (
            targetStat.isFile() &&
            targetStat.dev === candStat.dev &&
            targetStat.ino === candStat.ino
          ) {
            return true
          }
        } catch {
          // protected sign-in file does not exist or cannot be stat'd
        }
      }
    }
  } catch {
    // candidate path does not exist yet
  }
  return false
}

/**
 * Official 2.1.326 #309 (`rO` / `Jz` / `Qz` / `Zz` / `cd` / `eO` / `tO` / `sO` / `nO` @285420615):
 * Classify device and `/proc` process files that file tools must refuse.
 */
const PROC_OR_DEV_ROOT_RE = /^\/(?:proc|dev)(?:\/|$)/
const BLOCKED_DEVICE_AND_PROC_PATHS = new Set([
  '/dev/zero',
  '/dev/random',
  '/dev/urandom',
  '/dev/full',
  '/dev/hwrng',
  '/dev/stdin',
  '/dev/tty',
  '/dev/console',
  '/proc/kmsg',
  '/dev/kmsg',
  '/proc/kcore',
  '/proc/vmcore',
  '/dev/core',
  '/dev/mem',
  '/dev/kmem',
  '/dev/port',
  '/dev/stdout',
  '/dev/stderr',
  '/dev/fd/0',
  '/dev/fd/1',
  '/dev/fd/2',
])
const PROC_ROOT_LINK_RE = /^\/proc\/[^/]+\/root(?=\/)/
const PROC_TASK_RE = /^(\/proc\/[^/]+)\/task\/[^/]+(?=\/)/
const PROC_SELF_CWD_RE = new RegExp(`^/proc/(?:self|${process.pid})/cwd(?=/)`)
const PROC_OR_DEV_LINK_PREFIX_RE =
  /^\/proc\/[^/]+\/cwd\/|^\/proc\/[^/]+\/fd\/\d+\/|^\/dev\/fd\/\d+\/|^\/dev\/(?:stdin|stdout|stderr)\//
const PROC_MAP_FILES_RE = /^\/proc\/[^/]+\/map_files(\/|$)/
const PROC_OTHER_PID_FD_RE = new RegExp(
  `^/proc/(?!self/|${process.pid}/)[^/]+/fd/\\d+$`,
)
const DEV_PTY_OR_TTY_RE = /^\/dev\/(?:pts\/(?:\d+|ptmx)|ptmx|tty[^/]*)$/
const PROC_SENSITIVE_LEAF_RE =
  /^\/proc\/[^/]+\/(environ|cmdline|auxv|maps|smaps|smaps_rollup|numa_maps|pagemap|mem|stat|statm|status|syscall|stack)$/
const MAX_PROC_UNWRAP_STEPS = 8

function classifyBlockedDeviceOrProcessPathSingle(
  filePath: string,
): 'file' | 'links' | undefined {
  if (filePath.startsWith('/') && filePath.includes('/..')) {
    const stack: string[] = []
    for (const seg of filePath.split('/')) {
      if (seg === '..') {
        const [first, second] = stack
        if (
          second !== undefined &&
          (first === 'proc' || (first === 'dev' && second !== 'shm'))
        ) {
          return 'links'
        }
        stack.pop()
      } else if (seg !== '' && seg !== '.') {
        stack.push(seg)
      }
    }
  }
  let cur = posix.normalize(filePath)
  for (let step = 0; ; step++) {
    if (PROC_SELF_CWD_RE.test(cur)) {
      cur = posix.normalize(cur.replace(PROC_SELF_CWD_RE, () => getCwd()))
    }
    if (!PROC_OR_DEV_ROOT_RE.test(cur)) return undefined
    if (PROC_OR_DEV_LINK_PREFIX_RE.test(cur)) return 'links'
    if (
      BLOCKED_DEVICE_AND_PROC_PATHS.has(cur) ||
      DEV_PTY_OR_TTY_RE.test(cur) ||
      PROC_MAP_FILES_RE.test(cur) ||
      PROC_OTHER_PID_FD_RE.test(cur) ||
      (cur.startsWith('/proc/') &&
        (cur.endsWith('/fd/0') ||
          cur.endsWith('/fd/1') ||
          cur.endsWith('/fd/2'))) ||
      PROC_SENSITIVE_LEAF_RE.test(cur)
    ) {
      return 'file'
    }
    const unwrapped = cur
      .replace(PROC_ROOT_LINK_RE, '')
      .replace(PROC_TASK_RE, '$1')
    if (unwrapped === cur) return undefined
    if (step >= MAX_PROC_UNWRAP_STEPS) return 'links'
    cur = unwrapped
  }
}

export function classifyBlockedDeviceOrProcessPath(
  filePath: string,
  precomputedPathsToCheck?: readonly string[],
): 'file' | 'links' | undefined {
  const candidates = new Set<string>([filePath])
  if (!filePath.startsWith('/') && !filePath.startsWith('~')) {
    candidates.add(`${getCwd()}/${filePath}`)
  }
  const expanded = expandPath(filePath)
  candidates.add(expanded)
  candidates.add(resolvePathWithExistingAncestorRealpath(expanded))
  const walkedPaths =
    precomputedPathsToCheck ?? walkPermissionPaths(filePath).paths
  for (const p of walkedPaths) {
    candidates.add(p)
    const expP = expandPath(p)
    candidates.add(expP)
    candidates.add(resolvePathWithExistingAncestorRealpath(expP))
  }
  for (const candidate of candidates) {
    const classification = classifyBlockedDeviceOrProcessPathSingle(candidate)
    if (classification !== undefined) {
      return classification
    }
  }
  return undefined
}

export function isBlockedDeviceOrProcessPath(
  filePath: string,
  precomputedPathsToCheck?: readonly string[],
): boolean {
  return (
    classifyBlockedDeviceOrProcessPath(filePath, precomputedPathsToCheck) !==
    undefined
  )
}

/**
 * Official 2.1.326 #235: check if `filePath` is inside Claude's config/session
 * `mods` or registered `dev-mods` root (NOT arbitrary user project directories
 * named `mods` or `dev-mods`) that contains a symlink to an unreadable or
 * network path.
 */
export function isModsFolderWithUnsafeSymlink(filePath: string): boolean {
  const expanded = expandPath(filePath)
  const resolvedCandidate = resolvePathWithExistingAncestorRealpath(expanded)
  const caseFold = getPlatform() === 'macos' || getPlatform() === 'windows'
  const normPath = (p: string): string => {
    const n = normalize(p).normalize('NFC')
    return caseFold ? n.toLowerCase() : n
  }
  const candidateVariants = new Set<string>([
    normPath(expanded),
    normPath(resolvedCandidate),
  ])

  const roots = new Set<string>()
  try {
    const configHome = getClaudeConfigHomeDir()
    if (configHome) {
      roots.add(join(configHome, 'mods'))
      roots.add(join(configHome, 'dev-mods'))
    }
  } catch {
    // ignore if config home unavailable
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getCurrentSessionDevModsFolder } =
      require('../../sessionStorage.js') as typeof import('../../sessionStorage.js')
    const sessionDevMods = getCurrentSessionDevModsFolder()
    if (sessionDevMods) {
      roots.add(sessionDevMods)
    }
  } catch {
    // ignore if sessionStorage unavailable
  }

  let matchedModsRoot: string | null = null
  for (const root of roots) {
    const rootVariants = [
      normPath(root),
      normPath(resolvePathWithExistingAncestorRealpath(root)),
    ]
    const isUnder = [...candidateVariants].some(cand =>
      rootVariants.some(rv => {
        const prefix = rv.endsWith(sep) ? rv : `${rv}${sep}`
        return cand === rv || cand.startsWith(prefix)
      }),
    )
    if (isUnder) {
      matchedModsRoot = root
      break
    }
  }
  if (!matchedModsRoot) return false

  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { directoryHasUnreadableOrNetworkSymlink } =
      require('../../sandbox/sandbox-adapter.js') as typeof import('../../sandbox/sandbox-adapter.js')
    return directoryHasUnreadableOrNetworkSymlink(matchedModsRoot)
  } catch {
    return false
  }
}

const PROFILE_STORE_SUBDIRS = ['configs', 'credentials'] as const
const PROFILE_STORE_FILES = ['active_config'] as const

type ProfileStoreDenyPaths = {
  dirs: string[]
  files: string[]
}

/**
 * Official 325 `b(e)` — resolve symlinks (walking up to the nearest existing
 * ancestor if the leaf doesn't exist yet) and lowercase for case-insensitive
 * containment comparison.
 */
function normalizeForContainmentCheck(p: string): string {
  const fs = getFsImplementation()
  let cur = resolve(p)
  let tail = ''
  for (;;) {
    try {
      cur = join(fs.realpathSync(cur), tail)
      break
    } catch {
      const parent = dirname(cur)
      if (parent === cur) {
        cur = join(cur, tail)
        break
      }
      tail = tail ? join(basename(cur), tail) : basename(cur)
      cur = parent
    }
  }
  return cur.toLowerCase()
}

/**
 * Official 325 `D(e)` — returns true when `dirPath` is the filesystem root or
 * contains/equals `cwd`, in which case denying the directory as a whole would
 * block `cwd` itself.
 */
function isRootOrContainsCwd(dirPath: string): boolean {
  const normalized = normalizeForContainmentCheck(dirPath)
  if (normalized === parse(normalized).root) return true
  const rel = relative(normalized, normalizeForContainmentCheck(getCwd()))
  const firstSegment = rel.split(sep)[0]
  return rel === '' || (firstSegment !== '..' && !isAbsolute(rel))
}

/**
 * Official 325 `Ger()` / `ye()` — resolves Anthropic profile store paths
 * (following symlinks on the config dir and active credentials_path) so
 * sandbox `denyWrite` and write-protection apply even through symlinks (#1128).
 * Only narrows to `configs`/`credentials`/`active_config` when `resolvedDir`
 * is the filesystem root or contains `cwd`; otherwise denies `resolvedDir` as
 * a whole.
 */
export function getProfileStoreDenyPaths(): ProfileStoreDenyPaths | null {
  const configDir = getAnthropicConfigDir()
  if (!configDir) return null
  const fs = getFsImplementation()
  let dirs: string[] = [configDir]
  let files: string[] = []
  try {
    const resolvedDir = fs.realpathSync(configDir)
    if (isRootOrContainsCwd(resolvedDir)) {
      dirs = PROFILE_STORE_SUBDIRS.map(sub => join(resolvedDir, sub))
      files = PROFILE_STORE_FILES.map(f => join(resolvedDir, f))
    } else {
      dirs = [resolvedDir]
      files = []
    }
    const activeProfile =
      process.env.ANTHROPIC_PROFILE?.trim() ||
      getActiveAnthropicProfileName(configDir)
    const configPath = join(configDir, 'configs', `${activeProfile}.json`)
    try {
      const raw = readFileSync(configPath, 'utf8')
      const parsed = JSON.parse(raw) as {
        authentication?: { credentials_path?: unknown }
      }
      const credPath = parsed?.authentication?.credentials_path
      if (typeof credPath === 'string' && credPath.trim()) {
        const candidates = isAbsolute(credPath)
          ? [credPath]
          : [resolve(configDir, credPath), resolve(credPath)]
        for (const candidate of candidates) {
          let resolvedCred = candidate
          try {
            resolvedCred = fs.realpathSync(candidate)
          } catch {
            // Keep lexical candidate if target doesn't exist yet
          }
          for (const p of new Set([candidate, resolvedCred])) {
            const insideDir = dirs.some(d => p === d || p.startsWith(d + sep))
            if (insideDir || files.includes(p) || isRootOrContainsCwd(p)) {
              continue
            }
            try {
              const st = fs.lstatSync(p)
              if (st.isDirectory() || st.isSymbolicLink()) continue
            } catch {
              // Non-existent credentials file is still protected
            }
            files.push(p)
          }
        }
      }
    } catch {
      // No active profile config or unreadable JSON
    }
    return { dirs, files }
  } catch {
    return { dirs, files }
  }
}

/**
 * Official 325 `li(e)` — returns true if `filePath` (or its symlink-resolved
 * target) lies inside the Anthropic profile store (#1128).
 */
export function isProfileStorePath(filePath: string): boolean {
  const store = getProfileStoreDenyPaths()
  if (store === null) return false
  const fs = getFsImplementation()
  const expanded = expandPath(filePath)
  const candidates = new Set<string>([expanded])
  try {
    candidates.add(expandPath(fs.realpathSync(expanded)))
  } catch {
    try {
      const parentReal = fs.realpathSync(dirname(expanded))
      candidates.add(expandPath(join(parentReal, basename(expanded))))
    } catch {
      // Ignore unresolvable parent
    }
  }
  const normalizedDirs = new Set<string>()
  for (const d of store.dirs) {
    normalizedDirs.add(normalizeCaseForComparison(expandPath(d)))
    try {
      normalizedDirs.add(
        normalizeCaseForComparison(expandPath(fs.realpathSync(d))),
      )
    } catch {
      // Ignore
    }
  }
  const normalizedFiles = new Set<string>()
  for (const f of store.files) {
    normalizedFiles.add(normalizeCaseForComparison(expandPath(f)))
    try {
      normalizedFiles.add(
        normalizeCaseForComparison(expandPath(fs.realpathSync(f))),
      )
    } catch {
      // Ignore
    }
  }
  for (const candidate of candidates) {
    const norm = normalizeCaseForComparison(candidate)
    for (const dir of normalizedDirs) {
      if (norm === dir || norm.startsWith(dir + sep)) {
        return true
      }
    }
    if (normalizedFiles.has(norm)) {
      return true
    }
  }
  return false
}

const REMOTE_SETTINGS_FILENAME = 'remote-settings.json'
const REMOTE_SETTINGS_HELPER_CONSENT = 'remote-settings-helper-consent'
const REMOTE_SETTINGS_CONSENT_FILE = 'remote-settings-consent.json'

/**
 * Official 325 `Io(Jt())` (#1438): local copies of server-managed settings
 * (`remote-settings.json`) and their signature/sync-stamp/consent voucher files
 * in `~/.claude` and `{originalCwd}/.claude`.
 */
export function getRemoteSettingsCachePaths(): string[] {
  const dirs = Array.from(
    new Set([getClaudeConfigHomeDir(), join(getOriginalCwd(), '.claude')]),
  )
  const paths: string[] = []
  for (const dir of dirs) {
    const body = join(dir, REMOTE_SETTINGS_FILENAME)
    paths.push(
      body,
      `${body}.signature.json`,
      `${body}.signature-iat.json`,
      `${body}.synced-at`,
      join(dir, REMOTE_SETTINGS_HELPER_CONSENT),
      join(dir, REMOTE_SETTINGS_CONSENT_FILE),
    )
  }
  return paths
}

function getSettingsPaths(): string[] {
  return [
    ...SETTING_SOURCES.map(source =>
      getSettingsFilePathForSource(source),
    ).filter(path => path !== undefined),
    ...getFlagMcpConfigFilePaths().map(p => expandPath(p)),
    ...getRemoteSettingsCachePaths().map(p => expandPath(p)),
  ]
}

function isClaudeSettingsPathLexical(expandedPath: string): boolean {
  // Normalize for case-insensitive comparison to prevent bypassing security
  // with paths like .cLauDe/Settings.locaL.json
  const normalizedPath = normalizeCaseForComparison(expandedPath)

  // Use platform separator so endsWith checks work on both Unix (/) and Windows (\)
  if (
    normalizedPath.endsWith(`${sep}.claude${sep}settings.json`) ||
    normalizedPath.endsWith(`${sep}.claude${sep}settings.local.json`)
  ) {
    // Include .claude/settings.json even for other projects
    return true
  }
  // Check for current project's settings files (including managed settings and CLI args)
  // Both paths are now absolute and normalized for consistent comparison
  return getSettingsPaths().some(
    settingsPath => normalizeCaseForComparison(settingsPath) === normalizedPath,
  )
}

/**
 * Official 2.1.331 `rc()` (@310416900) — map resolved non-lexical target paths
 * of symlinked Claude settings files back to the settings file path so editing
 * a settings symlink's target cannot evade `claudeSettingsFile` protection.
 */
function getSettingsSymlinkTargetMap(): Map<string, string> {
  const map = new Map<string, string>()
  const settingsPaths = getSettingsPaths()
  for (const settingsPath of settingsPaths) {
    let isSym = false
    try {
      isSym = lstatSync(settingsPath).isSymbolicLink()
    } catch {
      continue
    }
    if (!isSym) continue
    const walk = walkPermissionPaths(settingsPath)
    for (const spelling of walk.paths) {
      const expanded = expandPath(spelling)
      const candidates = [expanded]
      try {
        const real = expandPath(realpathSync(expanded))
        if (real !== expanded) candidates.push(real)
      } catch {
        // target may not exist yet
      }
      for (const candidate of candidates) {
        if (!isClaudeSettingsPathLexical(candidate)) {
          map.set(normalizeCaseForComparison(candidate), settingsPath)
        }
      }
    }
  }
  return map
}

export function isClaudeSettingsPath(filePath: string): boolean {
  // SECURITY: Normalize path structure first to prevent bypass via redundant ./
  // sequences like `./.claude/./settings.json` which would evade the endsWith() check
  const expandedPath = expandPath(filePath)
  if (isClaudeSettingsPathLexical(expandedPath)) {
    return true
  }
  if (
    getSettingsSymlinkTargetMap().has(normalizeCaseForComparison(expandedPath))
  ) {
    return true
  }

  // SEA `bIe` / `cc`: also check symlink-resolved path so editing a symlink
  // pointing to a settings file (or editing the real target of a symlinked
  // .claude directory) cannot bypass settings protection.
  const fs = getFsImplementation()
  try {
    const resolvedPath = expandPath(fs.realpathSync(expandedPath))
    if (
      resolvedPath !== expandedPath &&
      isClaudeSettingsPathLexical(resolvedPath)
    ) {
      return true
    }
  } catch {
    // Target may not exist yet (e.g. dangling symlink or new file under symlinked dir);
    // resolve parent directory if possible.
    try {
      const parentReal = fs.realpathSync(dirname(expandedPath))
      const viaParent = expandPath(join(parentReal, basename(expandedPath)))
      if (
        viaParent !== expandedPath &&
        isClaudeSettingsPathLexical(viaParent)
      ) {
        return true
      }
    } catch {
      // Ignore unresolvable parent
    }
  }

  // Check if expandedPath matches a settings file whose parent .claude dir is a symlink
  const normalizedExpanded = normalizeCaseForComparison(expandedPath)
  const fileName = normalizeCaseForComparison(basename(expandedPath))
  return getSettingsPaths().some(settingsPath => {
    if (normalizeCaseForComparison(basename(settingsPath)) !== fileName) {
      return false
    }
    try {
      const realDir = fs.realpathSync(dirname(settingsPath))
      return (
        normalizeCaseForComparison(join(realDir, basename(settingsPath))) ===
        normalizedExpanded
      )
    } catch {
      return false
    }
  })
}

// Always ask when Claude Code tries to edit its own config files
function isClaudeConfigFilePath(filePath: string): boolean {
  if (isClaudeSettingsPath(filePath) || isProfileStorePath(filePath)) {
    return true
  }

  // Check if file is within .claude/commands or .claude/agents directories
  // using proper path segment validation (not string matching with includes())
  // pathInWorkingPath now handles case-insensitive comparison to prevent bypasses
  const commandsDir = join(getOriginalCwd(), '.claude', 'commands')
  const agentsDir = join(getOriginalCwd(), '.claude', 'agents')
  const skillsDir = join(getOriginalCwd(), '.claude', 'skills')

  return (
    pathInWorkingPath(filePath, commandsDir) ||
    pathInWorkingPath(filePath, agentsDir) ||
    pathInWorkingPath(filePath, skillsDir)
  )
}

const DEV_MODS_LINK_SCAN_DEPTH = 4

function realpathOrSelf(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    return targetPath
  }
}

function collectDevModsSymlinks(
  dir: string,
  depth = DEV_MODS_LINK_SCAN_DEPTH,
): { links: string[]; isWhole: boolean } {
  try {
    const entries = readdirSync(dir, { withFileTypes: true })
    const links: string[] = []
    let isWhole = true
    for (const entry of entries) {
      const fullPath = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        links.push(fullPath)
        try {
          links.push(
            resolve(realpathOrSelf(dirname(fullPath)), readlinkSync(fullPath)),
          )
        } catch {
          // ignore unreadable symlink target
        }
      } else if (
        entry.isDirectory() &&
        depth > 1 &&
        entry.name !== 'node_modules'
      ) {
        const sub = collectDevModsSymlinks(fullPath, depth - 1)
        links.push(...sub.links)
        if (!sub.isWhole) isWhole = false
      }
    }
    return { links, isWhole }
  } catch (err: unknown) {
    const code = getErrnoCode(err)
    return { links: [], isWhole: code === 'ENOENT' || code === 'ENOTDIR' }
  }
}

/**
 * #586 (SEA `cha` in `tg`): protect `{CLAUDE_CONFIG_DIR}/dev-mods` (session mods
 * folder) from accept-edits auto-approval even when `CLAUDE_CONFIG_DIR` does not
 * contain `.claude` in its path.
 */
export function isPathUnderDevModsRoot(filePath: string): boolean {
  const devModsRoot = join(getClaudeConfigHomeDir(), 'dev-mods')
  const rootPaths = getPathsForPermissionCheck(resolve(devModsRoot))
  const normCandidate = normalizeCaseForComparison(resolve(filePath))
  if (
    rootPaths
      .map(normalizeCaseForComparison)
      .some(r => normCandidate === r || normCandidate.startsWith(r + sep))
  ) {
    return true
  }
  const { links, isWhole } = collectDevModsSymlinks(devModsRoot)
  if (!isWhole) {
    return true
  }
  const comparableCandidate = toComparablePath(filePath)
  return [...rootPaths, ...links].some(root =>
    isPathEqualOrUnder(toComparablePath(root), comparableCandidate),
  )
}

/**
 * Check if a file path is dangerous to auto-edit without explicit permission.
 * This includes:
 * - Files in .git directories or .gitconfig files (to prevent git-based data exfiltration and code execution)
 * - Files in .vscode directories (to prevent VS Code settings manipulation and potential code execution)
 * - Files in .idea directories (to prevent JetBrains IDE settings manipulation)
 * - Shell configuration files (to prevent shell startup script manipulation)
 * - UNC paths (to prevent network file access and WebDAV attacks)
 */
function isDangerousFilePathToAutoEdit(path: string): boolean {
  const absolutePath = expandPath(path)
  const pathSegments = absolutePath.split(sep)
  const fileName = pathSegments.at(-1)

  // Check for UNC paths (defense-in-depth to catch any patterns that might not be caught by containsVulnerableUncPath)
  // Block anything starting with \\ or // as these are potentially UNC paths that could access network resources
  if (path.startsWith('\\\\') || path.startsWith('//')) {
    return true
  }

  // #586: protect session dev-mods folder even when CLAUDE_CONFIG_DIR has no `.claude` segment
  if (isPathUnderDevModsRoot(absolutePath)) {
    return true
  }

  // densable 2.1.229 #4 DXS/_qu: command-source producer dirs (zvt + lDs)
  // are sensitive — refuse auto-edit so tools cannot mutate the install source.
  // densable: _qu(path, RPo(), Sn(), {maxAgeMs:5000})
  if (
    isPathUnderDeniedCommandProducer(
      absolutePath,
      getCommandProducerScanRoots(),
      { maxAgeMs: 5000 },
    )
  ) {
    return true
  }

  // Check if path is within dangerous directories (case-insensitive to prevent bypasses)
  for (let i = 0; i < pathSegments.length; i++) {
    const segment = pathSegments[i]!
    const normalizedSegment = normalizeCaseForComparison(segment)

    for (const dir of DANGEROUS_DIRECTORIES) {
      if (normalizedSegment !== normalizeCaseForComparison(dir)) {
        continue
      }

      // Special case: .claude/worktrees/ is a structural path (where Claude stores
      // git worktrees), not a user-created dangerous directory. Skip the .claude
      // segment when it's followed by 'worktrees'. Any nested .claude directories
      // within the worktree (not followed by 'worktrees') are still blocked.
      if (dir === '.claude') {
        const nextSegment = pathSegments[i + 1]
        if (
          nextSegment &&
          normalizeCaseForComparison(nextSegment) === 'worktrees'
        ) {
          break // Skip this .claude, continue checking other segments
        }
      }

      return true
    }
  }

  // Check for dangerous configuration files (case-insensitive)
  if (fileName) {
    const normalizedFileName = normalizeCaseForComparison(fileName)
    if (
      (DANGEROUS_FILES as readonly string[]).some(
        dangerousFile =>
          normalizeCaseForComparison(dangerousFile) === normalizedFileName,
      )
    ) {
      return true
    }
  }

  return false
}

/**
 * densable `TX` @179639062 — `act(e,n)!==void 0`. Trusted UNC aliases
 * are not suspicious (gold `act` last clause skips Le).
 */
export function hasSuspiciousWindowsPathPatternForTrust(
  path: string,
  trusted: TrustedNetworkDirectories | undefined,
): boolean {
  return suspiciousWindowsSpelling(path, trusted) !== undefined
}

/**
 * densable `Xa` @179637804 — `.claude` segments after the cwd prefix
 * (`bl`). Nested `.claude/.claude/...` is >1 and must not take the
 * session `.claude/**` allow fast-path.
 */
export function claudeSegmentCountAfterCwd(path: string): number {
  const segs = expandPath(path).split(sep).filter(Boolean)
  const cwdSegs = expandPath(getOriginalCwd()).split(sep).filter(Boolean)
  let prefix = 0
  while (
    prefix < cwdSegs.length &&
    prefix < segs.length &&
    (segs[prefix] === cwdSegs[prefix] ||
      (prefix === 0 &&
        /^[a-z]:$/i.test(segs[prefix] ?? '') &&
        segs[prefix]!.toLowerCase() === cwdSegs[prefix]!.toLowerCase()))
  ) {
    prefix++
  }
  let count = 0
  for (let i = prefix; i < segs.length; i++) {
    if (segs[i] === '.claude') count++
  }
  return count
}

function resolveManagedDropInDirWithAncestor(dirPath: string): string {
  const fs = getFsImplementation()
  try {
    return fs.realpathSync(dirPath)
  } catch (err) {
    const code = getErrnoCode(err)
    const parent = dirname(dirPath)
    if (code !== 'ENOENT' || parent === dirPath) {
      throw err
    }
    return join(resolveManagedDropInDirWithAncestor(parent), basename(dirPath))
  }
}

function resolveManagedDropInDirsForWriteBlock(): {
  dirs: string[]
  allResolved: boolean
} {
  const dropInDirs = [getManagedSettingsDropInDir()]
  const resolvedDirs: string[] = []
  let allResolved = true
  for (const dir of dropInDirs) {
    resolvedDirs.push(dir)
    try {
      const located = resolveManagedDropInDirWithAncestor(dir)
      resolvedDirs.push(located)
    } catch (err) {
      const code = getErrnoCode(err)
      // Official 2.1.328 `yp`: EACCES / EPERM / ENOTDIR still compare by name;
      // other resolution failures fail closed (`allResolved = false`).
      if (code !== 'EACCES' && code !== 'EPERM' && code !== 'ENOTDIR') {
        allResolved = false
      }
    }
  }
  return {
    dirs: Array.from(new Set(resolvedDirs.map(normalizeCaseForComparison))),
    allResolved,
  }
}

/**
 * Official 2.1.328 `xlr()` (@289266157):
 * Treat explicit Claude settings / profile store paths and drop-in `.json`
 * files under `managed-settings.d` as settings files. Only treat arbitrary
 * `.json` files (`package.json`, `tsconfig.json`, etc.) as possible settings
 * files when managed drop-in directory resolution fails (`!allResolved`).
 */
export function isJsonOrSettingsPathForWriteBlock(
  pathsToCheck: readonly string[],
): boolean {
  if (
    pathsToCheck.some(p => isClaudeSettingsPath(p) || isProfileStorePath(p))
  ) {
    return true
  }
  const jsonPaths = pathsToCheck.filter(p =>
    expandPath(p).toLowerCase().endsWith('.json'),
  )
  if (jsonPaths.length === 0) {
    return false
  }
  const { dirs, allResolved } = resolveManagedDropInDirsForWriteBlock()
  if (
    jsonPaths.some(p => {
      const parent = normalizeCaseForComparison(dirname(expandPath(p)))
      return dirs.includes(parent)
    })
  ) {
    return true
  }
  return !allResolved
}

/**
 * Checks if a path is safe for auto-editing (acceptEdits mode).
 * Returns information about why the path is unsafe, or null if all checks pass.
 *
 * This function performs comprehensive safety checks including:
 * - Suspicious Windows path patterns (NTFS streams, 8.3 names, long path prefixes, etc.)
 * - Claude config files (.claude/settings.json, .claude/commands/, .claude/agents/)
 * - MCP CLI state files (managed internally by Claude Code)
 * - Dangerous files (.bashrc, .gitconfig, .git/, .vscode/, .idea/, etc.)
 *
 * IMPORTANT: This function checks BOTH the original path AND resolved symlink paths
 * to prevent bypasses via symlinks pointing to protected files.
 *
 * @param path The path to check for safety
 * @returns Object with safe=false and message if unsafe, or { safe: true } if all checks pass
 */
export function checkPathSafetyForAutoEdit(
  path: string,
  precomputedPathsToCheck?: readonly string[],
  trustedNetworkDirectories?: TrustedNetworkDirectories,
):
  | { safe: true }
  | {
      safe: false
      message: string
      classifierApprovable: boolean
      circuitBreaker?:
        | 'dangerousRemoval'
        | 'backgroundOperator'
        | 'suspiciousWindowsPath'
        | 'outsideReadsBlocked'
        | 'claudeSettingsFile'
      also?: readonly string[]
    } {
  // Get all paths to check (original + symlink resolved paths)
  const pathsToCheck =
    precomputedPathsToCheck ?? getPathsForPermissionCheck(path)

  // Official 2.1.331 `Ose` (@310445273) + `pOo`: settings files, symlinked
  // settings targets (`rc()`), and managed drop-in dirs (failing closed when
  // managed drop-in dirs cannot be resolved).
  const isSettingsPath = isJsonOrSettingsPathForWriteBlock(pathsToCheck)

  // Check for suspicious Windows path patterns on all paths
  // densable yat / uK TX: circuitBreaker:"suspiciousWindowsPath"; pass
  // trustedNetworkDirectories so Le aliases are not TX.
  for (const pathToCheck of pathsToCheck) {
    if (
      hasSuspiciousWindowsPathPatternForTrust(
        pathToCheck,
        trustedNetworkDirectories,
      )
    ) {
      return {
        safe: false,
        message: `Claude requested permissions to write to ${path}, which contains a suspicious Windows path pattern that requires manual approval.`,
        classifierApprovable: false,
        circuitBreaker: 'suspiciousWindowsPath',
        ...(isSettingsPath ? { also: ['claudeSettingsFile'] as const } : {}),
      }
    }
  }

  // Official 2.1.331 `Ose`: Claude settings files (including managed drop-ins
  // and symlink targets of settings files) carry circuitBreaker: 'claudeSettingsFile'.
  if (isSettingsPath) {
    const settingsLinkMap = getSettingsSymlinkTargetMap()
    const foldedPaths = pathsToCheck.map(p =>
      normalizeCaseForComparison(expandPath(p)),
    )
    const linkedSettingsFile = foldedPaths
      .map(p => settingsLinkMap.get(p))
      .find((s): s is string => s !== undefined)
    const linkNote =
      linkedSettingsFile === undefined ||
      foldedPaths.includes(normalizeCaseForComparison(linkedSettingsFile))
        ? ''
        : ` The Claude Code settings file ${linkedSettingsFile} leads here through a link.`
    return {
      safe: false,
      message: `Claude requested permissions to write to ${path}, but you haven't granted it yet.${linkNote}`,
      classifierApprovable: linkedSettingsFile === undefined,
      circuitBreaker: 'claudeSettingsFile',
    }
  }

  // Check for non-settings Claude config files (.claude/commands, agents, skills) on all paths
  for (const pathToCheck of pathsToCheck) {
    if (isClaudeConfigFilePath(pathToCheck)) {
      return {
        safe: false,
        message: `Claude requested permissions to write to ${path}, but you haven't granted it yet.`,
        classifierApprovable: true,
      }
    }
  }

  // Check for dangerous files on all paths
  for (const pathToCheck of pathsToCheck) {
    if (isDangerousFilePathToAutoEdit(pathToCheck)) {
      return {
        safe: false,
        message: `Claude requested permissions to edit ${path} which is a sensitive file.`,
        classifierApprovable: true,
      }
    }
  }

  // All safety checks passed
  return { safe: true }
}

/**
 * Returns true if any spelling in `pathsToCheck` triggers a safety block
 * OTHER than simply living inside `.claude/` (e.g., `.bashrc`, `.gitconfig`,
 * `.mcp.json`, `.git/`, `.vscode/`, `.idea/`, profile store, dev-mods,
 * command-producer dirs, suspicious Windows paths, UNC paths, or — for
 * narrowed rules like `.claude/skills/<name>/**` — Claude settings / drop-in
 * JSON files). Used by session `.claude/**` allow to ensure it NEVER
 * bypasses `checkPathSafetyForAutoEdit` for sensitive files or symlinks.
 */
export function hasNonClaudeAutoEditSafetyBlock(
  pathsToCheck: readonly string[],
  options: {
    allowClaudeSettingsFile: boolean
    trustedNetworkDirectories?: TrustedNetworkDirectories
  },
): boolean {
  for (const pathToCheck of pathsToCheck) {
    if (
      hasSuspiciousWindowsPathPatternForTrust(
        pathToCheck,
        options.trustedNetworkDirectories,
      )
    ) {
      return true
    }
    if (pathToCheck.startsWith('\\\\') || pathToCheck.startsWith('//')) {
      return true
    }
    const absolutePath = expandPath(pathToCheck)
    if (
      isProfileStorePath(absolutePath) ||
      isPathUnderDevModsRoot(absolutePath) ||
      isPathUnderDeniedCommandProducer(
        absolutePath,
        getCommandProducerScanRoots(),
        { maxAgeMs: 5000 },
      )
    ) {
      return true
    }
    const pathSegments = absolutePath.split(sep)
    for (const segment of pathSegments) {
      const normSeg = normalizeCaseForComparison(segment)
      for (const dir of DANGEROUS_DIRECTORIES) {
        if (dir === '.claude') continue
        if (normSeg === normalizeCaseForComparison(dir)) {
          return true
        }
      }
    }
    const fileName = pathSegments.at(-1)
    if (fileName) {
      const normFile = normalizeCaseForComparison(fileName)
      if (
        (DANGEROUS_FILES as readonly string[]).some(
          df => normalizeCaseForComparison(df) === normFile,
        )
      ) {
        return true
      }
    }
  }

  if (isJsonOrSettingsPathForWriteBlock(pathsToCheck)) {
    if (!options.allowClaudeSettingsFile) {
      return true
    }
    // Even under broad session `Edit(/.claude/**)`, do not allow bypassing
    // safety checks for symlinked settings targets outside `.claude/` or
    // managed drop-ins when resolution fails.
    const settingsLinkMap = getSettingsSymlinkTargetMap()
    const foldedPaths = pathsToCheck.map(p =>
      normalizeCaseForComparison(expandPath(p)),
    )
    const linkedSettingsFile = foldedPaths
      .map(p => settingsLinkMap.get(p))
      .find((s): s is string => s !== undefined)
    if (
      linkedSettingsFile !== undefined &&
      !foldedPaths.includes(normalizeCaseForComparison(linkedSettingsFile))
    ) {
      return true
    }
  }

  return false
}

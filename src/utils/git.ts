import { execSync } from 'child_process'
import { createHash } from 'crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'fs'
import { open, readFile, realpath, stat } from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import { basename, dirname, join, resolve, sep } from 'path'
import { hasBinaryExtension, isBinaryContent } from '../constants/files.js'
import { getCwd } from './cwd.js'
import { logForDebugging } from './debug.js'
import { logForDiagnosticsNoPII } from './diagLogs.js'
import { execFileNoThrow, execFileNoThrowWithCwd } from './execFileNoThrow.js'
import { getFsImplementation, isAutomountMapRoot } from './fsOperations.js'
import {
  getCachedBranch,
  getCachedDefaultBranch,
  getCachedHead,
  getCachedRemoteUrl,
  getCommonDir,
  getWorktreeCountFromFs,
  isSafeRefName,
  isShallowClone as isShallowCloneFs,
  readGitHead,
  readRawSymref,
  resolveGitDir,
  resolveRef,
} from './git/gitFilesystem.js'
import { RootSessionSlot } from './hostSlot.js'
import { logError } from './log.js'
import {
  isMacosTccProtectedHomeSubdir,
  shouldSkipRecursiveHomeWatch,
} from './macosTcc.js'
import { memoizeWithLRU } from './memoize.js'
import { getBootstrapSession } from './sessionRoot.js'
import { internalToolSubprocessEnv } from './subprocessEnv.js'
import { whichSync } from './which.js'
import {
  resolveGitForWindowsDirectExe,
  resolveWindowsExecutableOnPath,
} from './windowsPaths.js'

const GIT_ROOT_NOT_FOUND = Symbol('git-root-not-found')

/**
 * Official 2.1.326 (#342) `Cin` `a(env)`: filter `PATH` to only absolute
 * directory entries so relative entries (`.` / `..` / empty segments) in user
 * `PATH` cannot hijack git subcommands, credential helpers, or hooks during
 * worktree creation, `/teleport`, or IDE checkouts.
 */
export function sanitizeStrictGitPath(
  rawPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string {
  const delimiter = platform === 'win32' ? ';' : ':'
  const entries = (rawPath ?? '').split(delimiter).filter(entry => {
    const trimmed = entry.trim()
    if (!trimmed) return false
    if (platform === 'win32') {
      return /^[A-Za-z]:[\\/]/.test(trimmed)
    }
    return trimmed.startsWith('/')
  })
  if (entries.length === 0) {
    return platform === 'win32' ? '' : '/dev/null'
  }
  return entries.join(delimiter)
}

/**
 * Official 2.1.326 (#342) `Cin(extraEnv, { base, keepUserPath })`: build a
 * hardened environment for git subprocesses in worktree creation, `/teleport`,
 * and IDE checkouts. Strips non-absolute `PATH` entries unless `keepUserPath`
 * is true, sets `GIT_NO_REPLACE_OBJECTS=1`, strips Claude auth env vars, and
 * clears inherited `GIT_LFS_SKIP_SMUDGE` / `GIT_NO_LAZY_FETCH` unless
 * explicitly provided in `extraEnv`.
 */
export function buildStrictGitEnv(
  extraEnv?: NodeJS.ProcessEnv,
  options?: {
    base?: NodeJS.ProcessEnv
    keepUserPath?: boolean
    platform?: NodeJS.Platform
  },
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform
  const baseEnv: NodeJS.ProcessEnv = options?.base
    ? { ...options.base }
    : gitSubprocessEnv()

  if (!extraEnv || !Object.hasOwn(extraEnv, 'GIT_LFS_SKIP_SMUDGE')) {
    delete baseEnv.GIT_LFS_SKIP_SMUDGE
  }
  if (!extraEnv || !Object.hasOwn(extraEnv, 'GIT_NO_LAZY_FETCH')) {
    delete baseEnv.GIT_NO_LAZY_FETCH
  }

  const merged: NodeJS.ProcessEnv = {
    ...baseEnv,
    LC_ALL: 'C',
    LANGUAGE: 'C',
    GIT_NO_REPLACE_OBJECTS: '1',
    ...extraEnv,
  }

  if (options?.keepUserPath !== true) {
    const rawPath = merged.PATH ?? merged.Path
    const strictPath = sanitizeStrictGitPath(rawPath, platform)
    merged.PATH = strictPath
    if (platform === 'win32' && 'Path' in merged) {
      merged.Path = strictPath
    }
  }

  return merged
}

/**
 * Official 2.1.345 (#132, #315) — default bounded timeouts for git subprocesses
 * so an unresponsive git binary or slow repo never hangs Claude Code on quit,
 * session resume, worktree inspection, or parallel subagent Bash execution.
 */
export const DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS = 10_000
export const FAST_GIT_STATUS_TIMEOUT_MS = 5_000
export const FAST_GIT_STATUS_CACHE_TTL_MS = 2_000

/**
 * 2.1.309 #1127 & #1161 (SEA V / Es / j5t) + 2.1.323 #2169 + 2.1.345 (#132, #315):
 * Force English git messages (`LC_ALL=C`, `LANGUAGE=C`), ignore replace
 * refs (`GIT_NO_REPLACE_OBJECTS=1`), never prompt interactively (`GIT_TERMINAL_PROMPT=0`),
 * never contend on optional index locks (`GIT_OPTIONAL_LOCKS=0`), and strip
 * Claude Code's own sign-in tokens and API keys.
 */
export function gitSubprocessEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return internalToolSubprocessEnv({
    LC_ALL: 'C',
    LANGUAGE: 'C',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    ...extra,
  })
}

/**
 * Official 2.1.345 (#366) — uniform hardened git argument & environment
 * builders shared across self-hosted runner and plugin git invocations.
 */
export function buildHardenedGitArgs(
  subcommandArgs: readonly string[],
  opts?: {
    literalPathspecs?: boolean
    configEntries?: ReadonlyArray<readonly [string, string]>
  },
): string[] {
  const args: string[] = [
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'safe.bareRepository=explicit',
  ]
  if (opts?.literalPathspecs) {
    args.push('--literal-pathspecs')
  }
  for (const [k, v] of opts?.configEntries ?? []) {
    args.push('-c', `${k}=${v}`)
  }
  args.push(...subcommandArgs)
  return args
}

export function buildHardenedGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  configEntries: ReadonlyArray<readonly [string, string]> = [],
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {
    ...gitSubprocessEnv(baseEnv),
    GIT_CONFIG_PARAMETERS: undefined,
  }
  const existingCount = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? '0', 10)
  let idx =
    Number.isFinite(existingCount) && existingCount > 0 ? existingCount : 0
  const allEntries: Array<readonly [string, string]> = [
    ['core.hooksPath', '/dev/null'],
    ['safe.bareRepository', 'explicit'],
    ...configEntries,
  ]
  for (const [key, value] of allEntries) {
    next[`GIT_CONFIG_KEY_${idx}`] = key
    next[`GIT_CONFIG_VALUE_${idx}`] = value
    idx++
  }
  next.GIT_CONFIG_COUNT = String(idx)
  return next
}

/**
 * 2.1.309 #1161 (SEA Es): Disable slow commit-graph / multi-pack-index /
 * bitmap / reverse-index / replace-refs reads on Windows.
 */
export function gitFastConfigArgs(
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'win32') return []
  return [
    '-c',
    'core.commitGraph=false',
    '-c',
    'core.multiPackIndex=false',
    '-c',
    'pack.useBitmaps=false',
    '-c',
    'pack.readReverseIndex=false',
    '-c',
    'core.useReplaceRefs=false',
  ]
}

async function execGit(
  args: string[],
  options?: Parameters<typeof execFileNoThrow>[2],
) {
  return execFileNoThrow(gitExe(), [...gitFastConfigArgs(), ...args], {
    timeout: DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
    ...options,
    env: gitSubprocessEnv(options?.env),
  })
}

/**
 * densable `Kdu` — walk for `.git` without reading/writing the LRU.
 * Cached path is `Yc`/`findGitRoot`; trust prompts use uncached `rHo`/`I8e`
 * so a negative hit from "directory first seen before the repository existed"
 * cannot omit the repository-wide scope warning (2.1.234 #23).
 */
function probeGitRoot(startPath: string): string | typeof GIT_ROOT_NOT_FOUND {
  const startTime = Date.now()
  logForDiagnosticsNoPII('info', 'find_git_root_started')

  let current = resolve(startPath)
  const root = current.substring(0, current.indexOf(sep) + 1) || sep
  let statCount = 0
  let cwdIsHome = false
  try {
    cwdIsHome = shouldSkipRecursiveHomeWatch(getCwd())
  } catch {
    cwdIsHome = false
  }

  while (current !== root) {
    // 2.1.323 #2161: Do not probe autofs map roots (e.g. `/home` on Linux)
    // or entries in `CLAUDE_CODE_AUTOMOUNT_ROOTS` — looking up `.git` there
    // can trigger slow/hanging automounter lookups.
    // Official 2.1.339 (#47) + 2.1.345 (#330): When cwd is `$HOME`, skip
    // probing macOS TCC-protected subdirectories (Desktop, Documents, etc.).
    if (
      !isAutomountMapRoot(current) &&
      !(cwdIsHome && isMacosTccProtectedHomeSubdir(current))
    ) {
      try {
        const gitPath = join(current, '.git')
        statCount++
        const stat = statSync(gitPath)
        // .git can be a directory (regular repo) or file (worktree/submodule)
        if (stat.isDirectory() || stat.isFile()) {
          logForDiagnosticsNoPII('info', 'find_git_root_completed', {
            duration_ms: Date.now() - startTime,
            stat_count: statCount,
            found: true,
          })
          return current.normalize('NFC')
        }
      } catch {
        // .git doesn't exist at this level, continue up
      }
    }
    const parent = dirname(current)
    if (parent === current) {
      break
    }
    current = parent
  }

  // Check root directory as well
  try {
    const gitPath = join(root, '.git')
    statCount++
    const stat = statSync(gitPath)
    if (stat.isDirectory() || stat.isFile()) {
      logForDiagnosticsNoPII('info', 'find_git_root_completed', {
        duration_ms: Date.now() - startTime,
        stat_count: statCount,
        found: true,
      })
      return root.normalize('NFC')
    }
  } catch {
    // .git doesn't exist at root
  }

  logForDiagnosticsNoPII('info', 'find_git_root_completed', {
    duration_ms: Date.now() - startTime,
    stat_count: statCount,
    found: false,
  })
  return GIT_ROOT_NOT_FOUND
}

const findGitRootImpl = memoizeWithLRU(
  (startPath: string): string | typeof GIT_ROOT_NOT_FOUND =>
    probeGitRoot(startPath),
  path => path,
  50,
)

/**
 * Find the git root by walking up the directory tree.
 * Looks for a .git directory or file (worktrees/submodules use a file).
 * Returns the directory containing .git, or null if not found.
 *
 * Memoized per startPath with an LRU cache (max 50 entries) to prevent
 * unbounded growth — gitDiff calls this with dirname(file), so editing many
 * files across different directories would otherwise accumulate entries forever.
 *
 * densable `Yc`. Trust prompts / trust keys use {@link findGitRootUncached}
 * (`rHo`) so negative LRU hits cannot suppress a later-appeared repository.
 */
export const findGitRoot = createFindGitRoot()

function createFindGitRoot(): {
  (startPath: string): string | null
  cache: typeof findGitRootImpl.cache
} {
  function wrapper(startPath: string): string | null {
    const result = findGitRootImpl(startPath)
    return result === GIT_ROOT_NOT_FOUND ? null : result
  }
  wrapper.cache = findGitRootImpl.cache
  return wrapper
}

/**
 * densable `rHo` — uncached git-root walk (`Kdu` without `cTt`/`rootByPath`).
 * Does not read or write the LRU. Used by trust surfaces (`I8e`).
 */
export function findGitRootUncached(startPath: string): string | null {
  const result = probeGitRoot(startPath)
  return result === GIT_ROOT_NOT_FOUND ? null : result
}

/**
 * densable `Rat` — if the LRU holds a negative miss for `startPath`, drop it
 * and re-probe via the cached path (`Yc`). Positive hits stay cached.
 */
/**
 * Official 2.1.325 #2262 (`dan` @287565620):
 * Check whether `dir` is inside a git work tree, supporting worktrees of bare
 * repositories, `--separate-git-dir` checkouts, and Android `repo` checkouts.
 */
export async function isInsideGitWorkTree(
  dir: string = getCwd(),
): Promise<boolean> {
  if (findGitRoot(dir) !== null) {
    return true
  }
  const { stdout, code } = await execFileNoThrow(
    gitExe(),
    ['-C', dir, '--no-optional-locks', 'rev-parse', '--is-inside-work-tree'],
    { env: gitSubprocessEnv() },
  )
  return code === 0 && stdout.trim() === 'true'
}

export function refreshFindGitRoot(startPath: string): string | null {
  const key = startPath
  if (findGitRootImpl.cache.get(key) === GIT_ROOT_NOT_FOUND) {
    findGitRootImpl.cache.delete(key)
  }
  return findGitRoot(startPath)
}

/**
 * Resolve a git root to the canonical main repository root.
 * For a regular repo this is a no-op. For a worktree, follows the
 * `.git` file → `gitdir:` → `commondir` chain to find the main repo's
 * working directory.
 *
 * Submodules (`.git` is a file but no `commondir`) fall through to the
 * input root, which is correct since submodules are separate repos.
 *
 * densable `Ydu` (uncached). Memoized wrapper is {@link resolveCanonicalRoot}.
 */
/**
 * Official 2.1.345 (#42) — normalize paths for Windows worktree `.git` /
 * `commondir` / `gitdir` backlink comparison so VS Code lowercase drive letters
 * (`c:\repo`) match git's uppercase/forward-slash paths (`C:/repo`).
 */
export function normalizeGitPathForComparison(
  p: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const nfc = p.normalize('NFC')
  if (platform === 'win32') {
    return nfc.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
  }
  return nfc
}

function resolveCanonicalRootImpl(gitRoot: string): string {
  try {
    // In a worktree, .git is a file containing: gitdir: <path>
    // In a regular repo, .git is a directory (readFileSync throws EISDIR).
    const gitContent = readFileSync(join(gitRoot, '.git'), 'utf-8').trim()
    if (!gitContent.startsWith('gitdir:')) {
      return gitRoot
    }
    const worktreeGitDir = resolve(
      gitRoot,
      gitContent.slice('gitdir:'.length).trim(),
    )
    // commondir points to the shared .git directory (relative to worktree gitdir).
    // Submodules have no commondir (readFileSync throws ENOENT) → fall through.
    const commonDir = resolve(
      worktreeGitDir,
      readFileSync(join(worktreeGitDir, 'commondir'), 'utf-8').trim(),
    )
    // SECURITY: The .git file and commondir are attacker-controlled in a
    // cloned/downloaded repo. Without validation, a malicious repo can point
    // commondir at any path the victim has trusted, bypassing the trust
    // dialog and executing hooks from .claude/settings.json on startup.
    //
    // Validate the structure matches what `git worktree add` creates:
    //   1. worktreeGitDir is a direct child of <commonDir>/worktrees/
    //      → ensures the commondir file we read lives inside the resolved
    //        common dir, not inside the attacker's repo
    //   2. <worktreeGitDir>/gitdir points back to <gitRoot>/.git
    //      → ensures an attacker can't borrow a victim's existing worktree
    //        entry by guessing its path
    // Both are required: (1) alone fails if victim has a worktree of the
    // trusted repo; (2) alone fails because attacker controls worktreeGitDir.
    if (
      normalizeGitPathForComparison(resolve(dirname(worktreeGitDir))) !==
      normalizeGitPathForComparison(join(commonDir, 'worktrees'))
    ) {
      return gitRoot
    }
    // Git writes gitdir with strbuf_realpath() (symlinks resolved), but
    // gitRoot from findGitRoot() is only lexically resolved. Realpath gitRoot
    // so legitimate worktrees accessed via a symlinked path (e.g. macOS
    // /tmp → /private/tmp) aren't rejected. Realpath the directory then join
    // '.git' — realpathing the .git file itself would follow a symlinked .git
    // and let an attacker borrow a victim's back-link.
    const backlinkRaw = readFileSync(
      join(worktreeGitDir, 'gitdir'),
      'utf-8',
    ).trim()
    const backlink = realpathSync(resolve(worktreeGitDir, backlinkRaw))
    if (
      normalizeGitPathForComparison(backlink) !==
      normalizeGitPathForComparison(join(realpathSync(gitRoot), '.git'))
    ) {
      return gitRoot
    }
    // Bare-repo worktrees: the common dir isn't inside a working directory.
    // Use the common dir itself as the stable identity (anthropics/claude-code#27994).
    if (basename(commonDir).toLowerCase() !== '.git') {
      return commonDir.normalize('NFC')
    }
    return dirname(commonDir).normalize('NFC')
  } catch {
    return gitRoot
  }
}

/**
 * Memoized with a small LRU to avoid repeated file reads on the hot
 * path (permission checks, prompt building). densable `bd` via `cTt`.
 */
const resolveCanonicalRoot = memoizeWithLRU(
  resolveCanonicalRootImpl,
  root => root,
  50,
)

/**
 * Find the canonical git repository root, resolving through worktrees.
 *
 * Unlike findGitRoot, which returns the worktree directory (where the `.git`
 * file lives), this returns the main repository's working directory. This
 * ensures all worktrees of the same repo map to the same project identity.
 *
 * Use this instead of findGitRoot for project-scoped state (auto-memory,
 * project config, agent memory) so worktrees share state with the main repo.
 *
 * densable `bd` (cached). Trust prompts use {@link findCanonicalGitRootUncached}.
 */
export const findCanonicalGitRoot = createFindCanonicalGitRoot()

function createFindCanonicalGitRoot(): {
  (startPath: string): string | null
  cache: typeof resolveCanonicalRoot.cache
} {
  function wrapper(startPath: string): string | null {
    const root = findGitRoot(startPath)
    if (!root) {
      return null
    }
    return resolveCanonicalRoot(root)
  }
  wrapper.cache = resolveCanonicalRoot.cache
  return wrapper
}

/**
 * densable `I8e` — uncached canonical git root for trust prompts / trust keys.
 * `rHo(start) → Ydu(root)` with no LRU on either step. Fixes 2.1.234 #23:
 * directory first seen before `.git` existed must still surface the
 * repository-wide scope warning once the repo appears.
 */
export function findCanonicalGitRootUncached(startPath: string): string | null {
  const root = findGitRootUncached(startPath)
  if (!root) {
    return null
  }
  return resolveCanonicalRootImpl(root)
}

export const gitExe = memoize((): string => {
  // Every time we spawn a process, we have to lookup the path.
  // Let's instead avoid that lookup so we only do it once.
  // 2.1.323 #2136 (SEA `xn` @286291662): On Windows, prefer `.exe` over a
  // `.cmd`/`.bat` wrapper in the same PATH folder (matching cmd.exe PATHEXT).
  if (process.platform === 'win32') {
    const winFound = resolveWindowsExecutableOnPath('git') ?? whichSync('git')
    if (!winFound) return 'git'
    const preferred =
      /\.(?:cmd|bat)$/i.test(winFound) &&
      existsSync(winFound.replace(/\.(?:cmd|bat)$/i, '.exe'))
        ? winFound.replace(/\.(?:cmd|bat)$/i, '.exe')
        : winFound
    return resolveGitForWindowsDirectExe(preferred, {
      checkExists: existsSync,
      execCommand: cmd =>
        execSync(cmd, { stdio: 'pipe', encoding: 'utf8' }).trim(),
      cwdFn: getCwd,
    })
  }
  const found = whichSync('git')
  if (!found) return 'git'
  return found
})

/**
 * densable 2.1.222 #19 `gnr` — force raw git blob diffs (ignore textconv /
 * external diff drivers). Shared by `/diff`, RC/issue preserve patch,
 * web file-edit single-file diff, and ultrareview size probes.
 */
export const RAW_GIT_DIFF_FLAGS = [
  '--no-ext-diff',
  '--no-textconv',
  '--no-color',
] as const

/**
 * Official 2.1.337 (#365): format a single-file git pathspec literally so
 * filenames containing brackets (`[id].tsx`) or glob stars (`a*b.ts`) never
 * match other files in cloud / `claude remote-control` diffs.
 */
export function formatLiteralGitPathspec(filePath: string): string {
  return `:(literal)${filePath}`
}

type SessionMemoized<Args extends unknown[], Result> = ((
  ...args: Args
) => Result) & {
  cache: Map<unknown, Result>
}

function memoizePerRootSession<Args extends unknown[], Result, Key = Args[0]>(
  fn: (...args: Args) => Result,
  resolver?: (...args: Args) => Key,
): SessionMemoized<Args, Result> {
  const slot = new RootSessionSlot(() => new Map<unknown, Result>())
  const memoized = (...args: Args): Result => {
    const key = resolver ? resolver(...args) : args[0]
    const cache = slot.of(getBootstrapSession())
    if (cache.has(key)) {
      return cache.get(key) as Result
    }
    const result = fn(...args)
    cache.set(key, result)
    return result
  }
  Object.defineProperty(memoized, 'cache', {
    get: () => slot.of(getBootstrapSession()),
    set: (next: Map<unknown, Result>) => {
      const current = slot.of(getBootstrapSession())
      if (current === next) return
      current.clear()
      for (const [k, v] of next.entries()) {
        current.set(k, v)
      }
    },
    configurable: true,
    enumerable: true,
  })
  return memoized as unknown as SessionMemoized<Args, Result>
}

/**
 * Official 2.1.331 `JWr = new $e(() => new Map)` — scoped per root `Session`
 * and `cwd` so concurrent hosts in non-git vs git directories never poison
 * each other's `getIsGit()` result.
 */
export const getIsGit = memoizePerRootSession(
  async (): Promise<boolean> => {
    const startTime = Date.now()
    logForDiagnosticsNoPII('info', 'is_git_check_started')

    const isGit = findGitRoot(getCwd()) !== null

    logForDiagnosticsNoPII('info', 'is_git_check_completed', {
      duration_ms: Date.now() - startTime,
      is_git: isGit,
    })
    return isGit
  },
  () => getCwd(),
)

export function getGitDir(cwd: string): Promise<string | null> {
  return resolveGitDir(cwd)
}

export async function isAtGitRoot(): Promise<boolean> {
  const cwd = getCwd()
  const gitRoot = findGitRoot(cwd)
  if (!gitRoot) {
    return false
  }
  // Resolve symlinks for accurate comparison
  try {
    const [resolvedCwd, resolvedGitRoot] = await Promise.all([
      realpath(cwd),
      realpath(gitRoot),
    ])
    return resolvedCwd === resolvedGitRoot
  } catch {
    return cwd === gitRoot
  }
}

export const dirIsInGitRepo = async (cwd: string): Promise<boolean> => {
  return findGitRoot(cwd) !== null
}

export const getHead = async (): Promise<string> => {
  return getCachedHead()
}

export const getBranch = async (): Promise<string> => {
  return getCachedBranch()
}

export const getDefaultBranch = async (): Promise<string> => {
  return getCachedDefaultBranch()
}

/**
 * Official 2.1.328 (#590) `myo`: resolve the current branch for a specific
 * directory (rather than the process-wide cached watcher anchored to
 * originalCwd) so diffs after `cd` into another repo see that repo's branch.
 */
export async function getBranchForDir(cwd: string): Promise<string> {
  const gitDir = await resolveGitDir(cwd)
  if (gitDir) {
    const head = await readGitHead(gitDir)
    if (head) {
      if (head.type === 'branch' && isSafeRefName(head.name)) {
        return head.name
      }
      if (head.type === 'detached') {
        return 'HEAD'
      }
    }
  }
  const { stdout, code } = await execFileNoThrowWithCwd(
    gitExe(),
    [...gitFastConfigArgs(), 'rev-parse', '--abbrev-ref', 'HEAD'],
    {
      cwd,
      env: gitSubprocessEnv(),
      preserveOutputOnError: false,
      timeout: DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
    },
  )
  if (code !== 0) return ''
  const branch = stdout.trim()
  return branch === 'HEAD' || isSafeRefName(branch) ? branch : ''
}

/**
 * Official 2.1.328 (#590) `d1n`: resolve the default branch (`origin/HEAD`
 * symref or `main`/`master` fallback) for a specific directory without using
 * the original-cwd watcher cache.
 */
export async function getDefaultBranchForDir(cwd: string): Promise<string> {
  const gitDir = await resolveGitDir(cwd)
  if (gitDir) {
    const commonDir = (await getCommonDir(gitDir)) ?? gitDir
    const originHead = await readRawSymref(
      commonDir,
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/',
    )
    if (originHead && isSafeRefName(originHead)) {
      return originHead
    }
    const [hasMain, hasMaster] = await Promise.all([
      resolveRef(gitDir, 'refs/remotes/origin/main').then(
        r => r ?? resolveRef(gitDir, 'refs/heads/main'),
      ),
      resolveRef(gitDir, 'refs/remotes/origin/master').then(
        r => r ?? resolveRef(gitDir, 'refs/heads/master'),
      ),
    ])
    if (hasMain) return 'main'
    if (hasMaster) return 'master'
  }
  const { stdout, code } = await execFileNoThrowWithCwd(
    gitExe(),
    [...gitFastConfigArgs(), 'symbolic-ref', 'refs/remotes/origin/HEAD'],
    {
      cwd,
      env: gitSubprocessEnv(),
      preserveOutputOnError: false,
      timeout: DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
    },
  )
  if (code === 0) {
    const trimmed = stdout.trim()
    const prefix = 'refs/remotes/origin/'
    const candidate = trimmed.startsWith(prefix)
      ? trimmed.slice(prefix.length)
      : trimmed
    if (candidate && isSafeRefName(candidate)) {
      return candidate
    }
  }
  // Official 2.1.334 (#429 `oZe` / `Q$`): in bare repositories (including
  // bare repos whose HEAD is `refs/heads/.invalid` or points to a non-`main`
  // default branch such as `develop` or `trunk`), probe the remote HEAD symref
  // or local HEAD symref before falling back to `main`.
  // Note: for bare repositories, `resolveGitDir(cwd)` may return null because
  // `HEAD` lives directly in `cwd` rather than `<cwd>/.git`.
  const effectiveGitDir = gitDir ?? cwd
  const localHead = await readRawSymref(effectiveGitDir, 'HEAD', 'refs/heads/')
  if (localHead && localHead !== '.invalid' && isSafeRefName(localHead)) {
    const hasRemote = gitDir
      ? await resolveRef(gitDir, `refs/remotes/origin/${localHead}`)
      : null
    if (hasRemote) {
      return localHead
    }
  }
  const { stdout: lsOut, code: lsCode } = await execFileNoThrowWithCwd(
    gitExe(),
    [...gitFastConfigArgs(), 'ls-remote', '--symref', 'origin', 'HEAD'],
    {
      cwd,
      env: gitSubprocessEnv(),
      preserveOutputOnError: false,
      timeout: 5000,
    },
  )
  if (lsCode === 0 && lsOut) {
    const symMatch = /^ref:\s+refs\/heads\/([^\s]+)\tHEAD$/m.exec(lsOut)
    if (symMatch?.[1] && isSafeRefName(symMatch[1])) {
      return symMatch[1]
    }
  }
  if (localHead && localHead !== '.invalid' && isSafeRefName(localHead)) {
    return localHead
  }
  const { code: mainCode } = await execFileNoThrowWithCwd(
    gitExe(),
    [
      ...gitFastConfigArgs(),
      'show-ref',
      '--verify',
      '--quiet',
      'refs/heads/main',
    ],
    { cwd, env: gitSubprocessEnv(), preserveOutputOnError: false },
  )
  if (mainCode === 0) return 'main'
  const { code: masterCode } = await execFileNoThrowWithCwd(
    gitExe(),
    [
      ...gitFastConfigArgs(),
      'show-ref',
      '--verify',
      '--quiet',
      'refs/heads/master',
    ],
    { cwd, env: gitSubprocessEnv(), preserveOutputOnError: false },
  )
  if (masterCode === 0) return 'master'
  return 'main'
}

export const getRemoteUrl = async (): Promise<string | null> => {
  return getCachedRemoteUrl()
}

/**
 * Normalizes a git remote URL to a canonical form for hashing.
 * Converts SSH and HTTPS URLs to the same format: host/owner/repo (lowercase, no .git)
 *
 * Examples:
 * - git@github.com:owner/repo.git -> github.com/owner/repo
 * - https://github.com/owner/repo.git -> github.com/owner/repo
 * - ssh://git@github.com/owner/repo -> github.com/owner/repo
 * - http://local_proxy@127.0.0.1:16583/git/owner/repo -> github.com/owner/repo
 */
/**
 * Official 2.1.335 (#81) `hpe`: canonicalize Bitbucket Cloud SSH alias hosts
 * (`ssh.bitbucket.org`, `altssh.bitbucket.org`) to `bitbucket.org`.
 */
export function canonicalizeGitRemoteHost(host: string): string {
  const lower = host.toLowerCase()
  const bare = lower.replace(/:\d+$/, '')
  if (bare === 'ssh.bitbucket.org' || bare === 'altssh.bitbucket.org') {
    return 'bitbucket.org'
  }
  return host
}

export function normalizeGitRemoteUrl(url: string): string | null {
  const trimmed = url.trim()
  if (!trimmed) return null

  // Handle SSH format: git@host:owner/repo.git
  const sshMatch = trimmed.match(/^git@([^:]+):(.+?)(?:\.git)?$/)
  if (sshMatch && sshMatch[1] && sshMatch[2]) {
    const host = canonicalizeGitRemoteHost(sshMatch[1])
    return `${host}/${sshMatch[2]}`.toLowerCase()
  }

  // Handle HTTPS/SSH URL format: https://host/owner/repo.git or ssh://git@host/owner/repo
  const urlMatch = trimmed.match(
    /^(?:https?|ssh):\/\/(?:[^@]+@)?([^/]+)\/(.+?)(?:\.git)?$/,
  )
  if (urlMatch && urlMatch[1] && urlMatch[2]) {
    const host = canonicalizeGitRemoteHost(urlMatch[1])
    const path = urlMatch[2]

    // CCR git proxy URLs use format:
    //   Legacy:  http://...@127.0.0.1:PORT/git/owner/repo       (github.com assumed)
    //   GHE:     http://...@127.0.0.1:PORT/git/ghe.host/owner/repo (host encoded in path)
    // Strip the /git/ prefix. If the first segment contains a dot, it's a
    // hostname (GitHub org names cannot contain dots). Otherwise assume github.com.
    if (isLocalHost(host) && path.startsWith('git/')) {
      const proxyPath = path.slice(4) // Remove "git/" prefix
      const segments = proxyPath.split('/')
      // 3+ segments where first contains a dot → host/owner/repo (GHE format)
      if (segments.length >= 3 && segments[0]!.includes('.')) {
        return proxyPath.toLowerCase()
      }
      // 2 segments → owner/repo (legacy format, assume github.com)
      return `github.com/${proxyPath}`.toLowerCase()
    }

    return `${host}/${path}`.toLowerCase()
  }

  return null
}

/**
 * Returns a SHA256 hash (first 16 chars) of the normalized git remote URL.
 * This provides a globally unique identifier for the repository that:
 * - Is the same regardless of SSH vs HTTPS clone
 * - Does not expose the actual repository name in logs
 */
export async function getRepoRemoteHash(): Promise<string | null> {
  const remoteUrl = await getRemoteUrl()
  if (!remoteUrl) return null

  const normalized = normalizeGitRemoteUrl(remoteUrl)
  if (!normalized) return null

  const hash = createHash('sha256').update(normalized).digest('hex')
  return hash.substring(0, 16)
}

export const getIsHeadOnRemote = async (): Promise<boolean> => {
  const { code } = await execGit(['rev-parse', '@{u}'], {
    preserveOutputOnError: false,
  })
  return code === 0
}

export const hasUnpushedCommits = async (): Promise<boolean> => {
  const { stdout, code } = await execGit(
    ['rev-list', '--count', '@{u}..HEAD'],
    {
      preserveOutputOnError: false,
    },
  )
  return code === 0 && parseInt(stdout.trim(), 10) > 0
}

type FastGitStatusCacheEntry = {
  stdout: string
  timedOut: boolean
  code: number
  fetchedAt: number
}

const fastGitStatusInFlight = new Map<
  string,
  Promise<FastGitStatusCacheEntry>
>()
const fastGitStatusCache = new Map<string, FastGitStatusCacheEntry>()

/**
 * Official 2.1.345 (#315, #132) — deduplicated, short-TTL, bounded-timeout
 * `git --no-optional-locks status --porcelain` snapshot with `GIT_OPTIONAL_LOCKS=0`.
 * Prevents parallel subagents' Bash commands from serializing or waiting minutes
 * behind repeated slow `git status` calls in large repositories.
 */
export async function getFastGitStatusSnapshot(options?: {
  cwd?: string
  ignoreUntracked?: boolean
  timeoutMs?: number
  cacheTtlMs?: number
}): Promise<{ stdout: string; code: number; timedOut: boolean }> {
  const cwd = options?.cwd ?? getCwd()
  const ignoreUntracked = options?.ignoreUntracked === true
  const timeoutMs = options?.timeoutMs ?? FAST_GIT_STATUS_TIMEOUT_MS
  const cacheTtlMs = options?.cacheTtlMs ?? FAST_GIT_STATUS_CACHE_TTL_MS
  const cacheKey = `${cwd}\0${ignoreUntracked ? 'uno' : 'all'}`
  const now = Date.now()
  const cached = fastGitStatusCache.get(cacheKey)
  if (cached && cacheTtlMs > 0 && now - cached.fetchedAt < cacheTtlMs) {
    return {
      stdout: cached.stdout,
      code: cached.code,
      timedOut: cached.timedOut,
    }
  }
  let inFlight = fastGitStatusInFlight.get(cacheKey)
  if (!inFlight) {
    const args = ['--no-optional-locks', 'status', '--porcelain']
    if (ignoreUntracked) {
      args.push('-uno')
    }
    inFlight = execFileNoThrowWithCwd(
      gitExe(),
      [...gitFastConfigArgs(), ...args],
      {
        cwd,
        env: gitSubprocessEnv(),
        preserveOutputOnError: false,
        timeout: timeoutMs,
      },
    )
      .then(res => {
        const entry: FastGitStatusCacheEntry = {
          stdout: res.stdout,
          code: res.code,
          timedOut: res.code !== 0 && /timed out/i.test(res.stderr ?? ''),
          fetchedAt: Date.now(),
        }
        fastGitStatusCache.set(cacheKey, entry)
        return entry
      })
      .finally(() => {
        fastGitStatusInFlight.delete(cacheKey)
      })
    fastGitStatusInFlight.set(cacheKey, inFlight)
  }
  const result = await inFlight
  return {
    stdout: result.stdout,
    code: result.code,
    timedOut: result.timedOut,
  }
}

export function clearFastGitStatusCacheForTests(): void {
  fastGitStatusCache.clear()
  fastGitStatusInFlight.clear()
}

export const getIsClean = async (options?: {
  ignoreUntracked?: boolean
}): Promise<boolean> => {
  const { stdout } = await getFastGitStatusSnapshot({
    ignoreUntracked: options?.ignoreUntracked,
  })
  return stdout.trim().length === 0
}

export const getChangedFiles = async (): Promise<string[]> => {
  const { stdout } = await getFastGitStatusSnapshot()
  return stdout
    .trim()
    .split('\n')
    .map(line => line.trim().split(' ', 2)[1]?.trim()) // Remove status prefix (e.g., "M ", "A ", "??")
    .filter(line => typeof line === 'string') // Remove empty entries
}

export type GitFileStatus = {
  tracked: string[]
  untracked: string[]
}

export const getFileStatus = async (): Promise<GitFileStatus> => {
  const { stdout } = await getFastGitStatusSnapshot()

  const tracked: string[] = []
  const untracked: string[] = []

  stdout
    .trim()
    .split('\n')
    .filter(line => line.length > 0)
    .forEach(line => {
      const status = line.substring(0, 2)
      const filename = line.substring(2).trim()

      if (status === '??') {
        untracked.push(filename)
      } else if (filename) {
        tracked.push(filename)
      }
    })

  return { tracked, untracked }
}

export const getWorktreeCount = async (): Promise<number> => {
  return getWorktreeCountFromFs()
}

/**
 * Stashes all changes (including untracked files) to return git to a clean porcelain state
 * Important: This function stages untracked files before stashing to prevent data loss
 * @param message - Optional custom message for the stash
 * @returns Promise<boolean> - true if stash was successful, false otherwise
 */
export const stashToCleanState = async (message?: string): Promise<boolean> => {
  try {
    const stashMessage =
      message || `Claude Code auto-stash - ${new Date().toISOString()}`

    // First, check if we have untracked files
    const { untracked } = await getFileStatus()

    // If we have untracked files, add them to the index first
    // This prevents them from being deleted
    if (untracked.length > 0) {
      const { code: addCode } = await execFileNoThrow(
        gitExe(),
        ['add', ...untracked],
        { preserveOutputOnError: false },
      )

      if (addCode !== 0) {
        return false
      }
    }

    // Now stash everything (staged and unstaged changes)
    const { code } = await execFileNoThrow(
      gitExe(),
      ['stash', 'push', '--message', stashMessage],
      { preserveOutputOnError: false },
    )
    return code === 0
  } catch (_) {
    return false
  }
}

export type GitRepoState = {
  commitHash: string
  branchName: string
  remoteUrl: string | null
  isHeadOnRemote: boolean
  isClean: boolean
  worktreeCount: number
}

export async function getGitState(): Promise<GitRepoState | null> {
  try {
    const [
      commitHash,
      branchName,
      remoteUrl,
      isHeadOnRemote,
      isClean,
      worktreeCount,
    ] = await Promise.all([
      getHead(),
      getBranch(),
      getRemoteUrl(),
      getIsHeadOnRemote(),
      getIsClean(),
      getWorktreeCount(),
    ])

    return {
      commitHash,
      branchName,
      remoteUrl,
      isHeadOnRemote,
      isClean,
      worktreeCount,
    }
  } catch (_) {
    // Fail silently - git state is best effort
    return null
  }
}

export async function getGithubRepo(): Promise<string | null> {
  const { parseGitRemote } = await import('./detectRepository.js')
  const remoteUrl = await getRemoteUrl()
  if (!remoteUrl) {
    logForDebugging('Local GitHub repo: unknown')
    return null
  }
  // Only return results for github.com — callers (e.g. issue submission)
  // assume the result is a github.com repository.
  const parsed = parseGitRemote(remoteUrl)
  if (parsed && parsed.host === 'github.com') {
    const result = `${parsed.owner}/${parsed.name}`
    logForDebugging(`Local GitHub repo: ${result}`)
    return result
  }
  logForDebugging('Local GitHub repo: unknown')
  return null
}

/**
 * Preserved git state for issue submission.
 * Uses remote base (e.g., origin/main) which is rarely force-pushed,
 * unlike local commits that can be GC'd after force push.
 */
export type PreservedGitState = {
  /** The SHA of the merge-base with the remote branch */
  remote_base_sha: string | null
  /** The remote branch used (e.g., "origin/main") */
  remote_base: string | null
  /** Patch from merge-base to current state (includes uncommitted changes) */
  patch: string
  /** Untracked files with their contents */
  untracked_files: Array<{ path: string; content: string }>
  /** git format-patch output for committed changes between merge-base and HEAD.
   *  Used to reconstruct the actual commit chain (author, date, message) in
   *  replay containers. null when there are no commits between merge-base and HEAD. */
  format_patch: string | null
  /** The current HEAD SHA (tip of the feature branch) */
  head_sha: string | null
  /** The current branch name (e.g., "feat/my-feature") */
  branch_name: string | null
}

// Size limits for untracked file capture
const MAX_FILE_SIZE_BYTES = 500 * 1024 * 1024 // 500MB per file
const MAX_TOTAL_SIZE_BYTES = 5 * 1024 * 1024 * 1024 // 5GB total
const MAX_FILE_COUNT = 20000

// Initial read buffer for binary detection + content reuse. 64KB covers
// most source files in a single read; isBinaryContent() internally scans
// only its first 8KB for the binary heuristic, so the extra bytes are
// purely for avoiding a second read when the file turns out to be text.
const SNIFF_BUFFER_SIZE = 64 * 1024

/**
 * Find the best remote branch to use as a base.
 * Priority: tracking branch > origin/main > origin/staging > origin/master
 */
export async function findRemoteBase(): Promise<string | null> {
  // First try: get the tracking branch for the current branch
  const { stdout: trackingBranch, code: trackingCode } = await execFileNoThrow(
    gitExe(),
    ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
    { preserveOutputOnError: false },
  )

  if (trackingCode === 0 && trackingBranch.trim()) {
    return trackingBranch.trim()
  }

  // Second try: check for common default branch names on origin
  const { stdout: remoteRefs, code: remoteCode } = await execFileNoThrow(
    gitExe(),
    ['remote', 'show', 'origin', '--', 'HEAD'],
    { preserveOutputOnError: false },
  )

  if (remoteCode === 0) {
    // Parse the default branch from remote show output
    const match = remoteRefs.match(/HEAD branch: (\S+)/)
    if (match && match[1]) {
      return `origin/${match[1]}`
    }
  }

  // Third try: check which common branches exist
  const candidates = ['origin/main', 'origin/staging', 'origin/master']
  for (const candidate of candidates) {
    const { code } = await execFileNoThrow(
      gitExe(),
      ['rev-parse', '--verify', candidate],
      { preserveOutputOnError: false },
    )
    if (code === 0) {
      return candidate
    }
  }

  return null
}

/**
 * Check if we're in a shallow clone by looking for <gitDir>/shallow.
 */
function isShallowClone(): Promise<boolean> {
  return isShallowCloneFs()
}

/**
 * Capture untracked files (git diff doesn't include them).
 * Respects size limits and skips binary files.
 */
async function captureUntrackedFiles(): Promise<
  Array<{ path: string; content: string }>
> {
  const { stdout, code } = await execFileNoThrow(
    gitExe(),
    ['ls-files', '--others', '--exclude-standard'],
    { preserveOutputOnError: false },
  )

  const trimmed = stdout.trim()
  if (code !== 0 || !trimmed) {
    return []
  }

  const files = trimmed.split('\n').filter(Boolean)
  const result: Array<{ path: string; content: string }> = []
  let totalSize = 0

  for (const filePath of files) {
    // Check file count limit
    if (result.length >= MAX_FILE_COUNT) {
      logForDebugging(
        `Untracked file capture: reached max file count (${MAX_FILE_COUNT})`,
      )
      break
    }

    // Skip binary files by extension - zero I/O
    if (hasBinaryExtension(filePath)) {
      continue
    }

    try {
      const stats = await stat(filePath)
      const fileSize = stats.size

      // Skip files exceeding per-file limit
      if (fileSize > MAX_FILE_SIZE_BYTES) {
        logForDebugging(
          `Untracked file capture: skipping ${filePath} (exceeds ${MAX_FILE_SIZE_BYTES} bytes)`,
        )
        continue
      }

      // Check total size limit
      if (totalSize + fileSize > MAX_TOTAL_SIZE_BYTES) {
        logForDebugging(
          `Untracked file capture: reached total size limit (${MAX_TOTAL_SIZE_BYTES} bytes)`,
        )
        break
      }

      // Empty file - no need to open
      if (fileSize === 0) {
        result.push({ path: filePath, content: '' })
        continue
      }

      // Binary sniff on up to SNIFF_BUFFER_SIZE bytes. Caps binary-file reads
      // at SNIFF_BUFFER_SIZE even though MAX_FILE_SIZE_BYTES allows up to 500MB.
      // If the file fits in the sniff buffer we reuse it as the content; for
      // larger text files we fall back to readFile with encoding so the runtime
      // decodes to a string without materializing a full-size Buffer in JS.
      const sniffSize = Math.min(SNIFF_BUFFER_SIZE, fileSize)
      const fd = await open(filePath, 'r')
      try {
        const sniffBuf = Buffer.alloc(sniffSize)
        const { bytesRead } = await fd.read(sniffBuf, 0, sniffSize, 0)
        const sniff = sniffBuf.subarray(0, bytesRead)

        if (isBinaryContent(sniff)) {
          continue
        }

        let content: string
        if (fileSize <= sniffSize) {
          // Sniff already covers the whole file
          content = sniff.toString('utf-8')
        } else {
          // readFile with encoding decodes to string directly, avoiding a
          // full-size Buffer living alongside the decoded string. The extra
          // open/close is cheaper than doubling peak memory for large files.
          content = await readFile(filePath, 'utf-8')
        }

        result.push({ path: filePath, content })
        totalSize += fileSize
      } finally {
        await fd.close()
      }
    } catch (err) {
      // Skip files we can't read
      logForDebugging(`Failed to read untracked file ${filePath}: ${err}`)
    }
  }

  return result
}

/**
 * Preserve git state for issue submission.
 * Uses remote base for more stable replay capability.
 *
 * Edge cases handled:
 * - Detached HEAD: falls back to merge-base with default branch directly
 * - No remote: returns null for remote fields, uses HEAD-only mode
 * - Shallow clone: falls back to HEAD-only mode
 */
export async function preserveGitStateForIssue(): Promise<PreservedGitState | null> {
  try {
    const isGit = await getIsGit()
    if (!isGit) {
      return null
    }

    // Check for shallow clone - fall back to simpler mode
    if (await isShallowClone()) {
      logForDebugging('Shallow clone detected, using HEAD-only mode for issue')
      const [{ stdout: patch }, untrackedFiles] = await Promise.all([
        // densable rqi: diff ...gnr HEAD --
        execGit(['diff', ...RAW_GIT_DIFF_FLAGS, 'HEAD', '--']),
        captureUntrackedFiles(),
      ])
      return {
        remote_base_sha: null,
        remote_base: null,
        patch: patch || '',
        untracked_files: untrackedFiles,
        format_patch: null,
        head_sha: null,
        branch_name: null,
      }
    }

    // Find the best remote base
    const remoteBase = await findRemoteBase()

    if (!remoteBase) {
      // No remote found - use HEAD-only mode
      logForDebugging('No remote found, using HEAD-only mode for issue')
      const [{ stdout: patch }, untrackedFiles] = await Promise.all([
        // densable rqi: diff ...gnr HEAD --
        execGit(['diff', ...RAW_GIT_DIFF_FLAGS, 'HEAD', '--']),
        captureUntrackedFiles(),
      ])
      return {
        remote_base_sha: null,
        remote_base: null,
        patch: patch || '',
        untracked_files: untrackedFiles,
        format_patch: null,
        head_sha: null,
        branch_name: null,
      }
    }

    // Get the merge-base with remote
    const { stdout: mergeBase, code: mergeBaseCode } = await execFileNoThrow(
      gitExe(),
      ['merge-base', 'HEAD', remoteBase],
      { preserveOutputOnError: false },
    )

    if (mergeBaseCode !== 0 || !mergeBase.trim()) {
      // Merge-base failed - fall back to HEAD-only
      logForDebugging('Merge-base failed, using HEAD-only mode for issue')
      const [{ stdout: patch }, untrackedFiles] = await Promise.all([
        // densable rqi: diff ...gnr HEAD --
        execGit(['diff', ...RAW_GIT_DIFF_FLAGS, 'HEAD', '--']),
        captureUntrackedFiles(),
      ])
      return {
        remote_base_sha: null,
        remote_base: null,
        patch: patch || '',
        untracked_files: untrackedFiles,
        format_patch: null,
        head_sha: null,
        branch_name: null,
      }
    }

    const remoteBaseSha = mergeBase.trim()

    // All 5 commands below depend only on remoteBaseSha — run them in parallel.
    // ~5×90ms serial → ~90ms parallel on Bun native (used by /issue and /share).
    const [
      { stdout: patch },
      untrackedFiles,
      { stdout: formatPatchOut, code: formatPatchCode },
      { stdout: headSha },
      { stdout: branchName },
    ] = await Promise.all([
      // densable: diff ...gnr mergeBaseSha
      execGit(['diff', ...RAW_GIT_DIFF_FLAGS, remoteBaseSha]),
      // Untracked files captured separately
      captureUntrackedFiles(),
      // densable format-patch --no-ext-diff --no-textconv (inline, same as gnr)
      // Preserves the actual commit chain (author, date, message) so replay
      // containers can reconstruct the branch with real commits instead of a
      // squashed diff. Uses --stdout to emit all patches as a single text stream.
      execGit([
        'format-patch',
        ...RAW_GIT_DIFF_FLAGS,
        `${remoteBaseSha}..HEAD`,
        '--stdout',
      ]),
      // HEAD SHA for replay
      execGit(['rev-parse', 'HEAD']),
      // Branch name for replay
      execGit(['rev-parse', '--abbrev-ref', 'HEAD']),
    ])

    let formatPatch: string | null = null
    if (formatPatchCode === 0 && formatPatchOut && formatPatchOut.trim()) {
      formatPatch = formatPatchOut
    }

    const trimmedBranch = branchName?.trim()
    return {
      remote_base_sha: remoteBaseSha,
      remote_base: remoteBase,
      patch: patch || '',
      untracked_files: untrackedFiles,
      format_patch: formatPatch,
      head_sha: headSha?.trim() || null,
      branch_name:
        trimmedBranch && trimmedBranch !== 'HEAD' ? trimmedBranch : null,
    }
  } catch (err) {
    logError(err)
    return null
  }
}

function isLocalHost(host: string): boolean {
  const hostWithoutPort = host.split(':')[0] ?? ''
  return (
    hostWithoutPort === 'localhost' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostWithoutPort)
  )
}

/**
 * Checks if the current working directory appears to be a bare git repository
 * or has been manipulated to look like one (sandbox escape attack vector).
 *
 * SECURITY: Git's is_git_directory() function (setup.c:417-455) checks for:
 * 1. HEAD file - Must be a valid ref
 * 2. objects/ directory - Must exist and be accessible
 * 3. refs/ directory - Must exist and be accessible
 *
 * If all three exist in the current directory (not in a .git subdirectory),
 * Git treats the current directory as a bare repository and will execute
 * hooks/pre-commit and other hook scripts from the cwd.
 *
 * Attack scenario:
 * 1. Attacker creates HEAD, objects/, refs/, and hooks/pre-commit in cwd
 * 2. Attacker deletes or corrupts .git/HEAD to invalidate the normal git directory
 * 3. When user runs 'git status', Git treats cwd as the git dir and runs the hook
 *
 * @returns true if the cwd looks like a bare/exploited git directory
 */
/* eslint-disable custom-rules/no-sync-fs -- sync permission-eval check */
export function isCurrentDirectoryBareGitRepo(): boolean {
  const fs = getFsImplementation()
  const cwd = getCwd()

  const gitPath = join(cwd, '.git')
  try {
    const stats = fs.statSync(gitPath)
    if (stats.isFile()) {
      // worktree/submodule — Git follows the gitdir reference
      return false
    }
    if (stats.isDirectory()) {
      const gitHeadPath = join(gitPath, 'HEAD')
      try {
        // SECURITY: check isFile(). An attacker creating .git/HEAD as a
        // DIRECTORY would pass a bare statSync but Git's setup_git_directory
        // rejects it (not a valid HEAD) and falls back to cwd discovery.
        if (fs.statSync(gitHeadPath).isFile()) {
          // normal repo — .git/HEAD valid, Git won't fall back to cwd
          return false
        }
        // .git/HEAD exists but is not a regular file — fall through
      } catch {
        // .git exists but no HEAD — fall through to bare-repo check
      }
    }
  } catch {
    // no .git — fall through to bare-repo indicator check
  }

  // No valid .git/HEAD found. Check if cwd has bare git repo indicators.
  // Be cautious — flag if ANY of these exist without a valid .git reference.
  // Per-indicator try/catch so an error on one doesn't mask another.
  try {
    if (fs.statSync(join(cwd, 'HEAD')).isFile()) return true
  } catch {
    // no HEAD
  }
  try {
    if (fs.statSync(join(cwd, 'objects')).isDirectory()) return true
  } catch {
    // no objects/
  }
  try {
    if (fs.statSync(join(cwd, 'refs')).isDirectory()) return true
  } catch {
    // no refs/
  }
  return false
}
/* eslint-enable custom-rules/no-sync-fs */

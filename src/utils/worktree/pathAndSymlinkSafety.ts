import { randomBytes } from 'crypto'
import { constants as fsConstants, statSync } from 'fs'
import {
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rmdir,
  unlink,
  symlink,
} from 'fs/promises'
import { homedir } from 'os'
import ignore from 'ignore'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  relative,
  resolve,
  sep,
  win32,
} from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { getProjectRoot } from '../../bootstrap/state.js'
import { logForDebugging } from '../debug.js'
import { errorMessage, getErrnoCode, isENOENT } from '../errors.js'
import { isAutomountMapRoot } from '../fsOperations.js'
import { filterCompilableIgnorePatterns } from '../ignorePatterns.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import { findCanonicalGitRoot, findGitRoot, gitExe } from '../git.js'
import {
  containsPathTraversal,
  hasPathDotSegment,
  isNetworkUncPath,
  isNtObjectNamespacePathNormalized,
  isWindowsDeviceNamespacePath,
} from '../path.js'
import { containsVulnerableUncPath } from '../shell/readOnlyCommandValidation.js'
import { getPlatform } from '../platform.js'
import {
  getInitialSettings,
  getRelativeSettingsFilePathForSource,
} from '../settings/settings.js'
import {
  MAX_WORKTREE_SLUG_LENGTH,
  VALID_WORKTREE_SLUG_SEGMENT,
  gitWorktreeEnv,
} from './constantsAndState.js'

/**
 * Validates a worktree slug to prevent path traversal and directory escape.
 *
 * The slug is joined into `.claude/worktrees/<slug>` via path.join, which
 * normalizes `..` segments — so `../../../target` would escape the worktrees
 * directory. Similarly, an absolute path (leading `/` or `C:\`) would discard
 * the prefix entirely.
 *
 * Forward slashes are allowed for nesting (e.g. `asm/feature-foo`); each
 * segment is validated independently against the allowlist, so `.` / `..`
 * segments and drive-spec characters are still rejected.
 *
 * Throws synchronously — callers rely on this running before any side effects
 * (git commands, hook execution, chdir).
 */
export function validateWorktreeSlug(slug: string): void {
  if (slug.length > MAX_WORKTREE_SLUG_LENGTH) {
    throw new Error(
      `Invalid worktree name: must be ${MAX_WORKTREE_SLUG_LENGTH} characters or fewer (got ${slug.length})`,
    )
  }
  // Leading or trailing `/` would make path.join produce an absolute path
  // or a dangling segment. Splitting and validating each segment rejects
  // both (empty segments fail the regex) while allowing `user/feature`.
  for (const segment of slug.split('/')) {
    if (segment === '.' || segment === '..') {
      throw new Error(
        `Invalid worktree name "${slug}": must not contain "." or ".." path segments`,
      )
    }
    if (!VALID_WORKTREE_SLUG_SEGMENT.test(segment)) {
      throw new Error(
        `Invalid worktree name "${slug}": each "/"-separated segment must be non-empty and contain only letters, digits, dots, underscores, and dashes`,
      )
    }
  }
}

const WINDOWS_RESERVED_NAME_RE =
  /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

const WINDOWS_DRIVE_OR_UNC_RE = /^(?:[a-zA-Z]:|[/\\]{2}|\\\?\?\\)/

const DOTDOT_VARIANT_RE = /^\.\.[ .]*$/

/**
 * Official `gzs` (`chunk@294254613.js @4411000`):
 * Reject traversal segments, absolute paths, drive-prefixed / UNC / NT paths,
 * NUL bytes, and empty entries in `worktree.symlinkDirectories`.
 */
export function isUnsafeSymlinkDirectoryEntry(dir: string): boolean {
  if (!dir || dir.trim() === '' || dir.includes('\0')) return true
  if (containsPathTraversal(dir)) return true
  if (isAbsolute(dir)) return true
  if (WINDOWS_DRIVE_OR_UNC_RE.test(dir)) return true
  return dir.split(/[/\\]/).some(segment => DOTDOT_VARIANT_RE.test(segment))
}

function foldWorktreePath(p: string): string {
  return process.platform === 'win32' || process.platform === 'darwin'
    ? p.toLowerCase()
    : p
}

function worktreePathsEqual(a: string, b: string): boolean {
  if (a === b) {
    return true
  }
  return (
    (process.platform === 'win32' || process.platform === 'darwin') &&
    a.toLowerCase() === b.toLowerCase()
  )
}

function isPathEqualOrInsideRoot(candidate: string, realRoot: string): boolean {
  const c = foldWorktreePath(candidate)
  const r = foldWorktreePath(realRoot)
  if (c === r) return true
  const prefix = r.endsWith(sep) ? r : r + sep
  return c.startsWith(prefix)
}

/**
 * Official `uNt` (`chunk@294254613.js @4411150`):
 * Verify that `destPath` is strictly confined inside `worktreePath` / `realWorktree`
 * and that no existing ancestor or intermediate component is a symlink that could
 * redirect creation outside the worktree.
 */
export async function isUnsafeWorktreeWriteDestination(
  destPath: string,
  worktreePath: string,
  realWorktree: string,
): Promise<boolean> {
  const rel = relative(worktreePath, destPath)
  if (rel === '' || isAbsolute(rel)) return true
  if (!worktreePathsEqual(destPath, join(worktreePath, rel))) return true

  const isWin = process.platform === 'win32'
  for (const seg of rel.split(sep)) {
    if (
      seg === '' ||
      seg === '..' ||
      /~\d/.test(seg) ||
      seg.endsWith('.') ||
      seg.endsWith(' ') ||
      seg.includes(':') ||
      (sep === '/' && seg.includes('\\')) ||
      seg.toLowerCase() === '.git' ||
      (isWin && WINDOWS_RESERVED_NAME_RE.test(seg))
    ) {
      return true
    }
  }

  // Walk upward from dirname(destPath) to verify the deepest existing ancestor
  // resolves inside realWorktree without symlink redirection.
  let ancestor = dirname(destPath)
  for (;;) {
    try {
      const realAncestor = await realpath(ancestor)
      if (!isPathEqualOrInsideRoot(realAncestor, realWorktree)) {
        return true
      }
      const expectedRealAncestor = join(
        realWorktree,
        relative(worktreePath, ancestor),
      )
      if (!worktreePathsEqual(realAncestor, expectedRealAncestor)) {
        return true
      }
      break
    } catch (err) {
      if (getErrnoCode(err) !== 'ENOENT') return true
      // Dangling symlink at ancestor: realpath throws ENOENT, lstat succeeds.
      const lstatResult = await lstat(ancestor).catch(lstatErr =>
        getErrnoCode(lstatErr) === 'ENOENT' ? null : lstatErr,
      )
      if (lstatResult !== null) return true
      const parent = dirname(ancestor)
      if (parent === ancestor) return true
      ancestor = parent
    }
  }

  // Walk every intermediate directory component top-down with lstat to reject
  // any intermediate symlink between worktreePath and destPath.
  const parentRel = relative(worktreePath, dirname(destPath))
  if (parentRel !== '') {
    if (isAbsolute(parentRel) || parentRel.split(sep).includes('..')) {
      return true
    }
    let current = worktreePath
    for (const part of parentRel.split(sep)) {
      current = join(current, part)
      try {
        if ((await lstat(current)).isSymbolicLink()) {
          return true
        }
      } catch (err) {
        if (getErrnoCode(err) !== 'ENOENT') return true
        break
      }
    }
  }

  // Finally check destPath itself: reject existing symlinks or mismatched realpaths.
  try {
    const destStat = await lstat(destPath)
    if (destStat.isSymbolicLink()) return true
    if (isWin || destStat.isFile() || destStat.isDirectory()) {
      try {
        const realDest = await realpath(destPath)
        if (!worktreePathsEqual(realDest, join(realWorktree, rel))) return true
      } catch {
        return true
      }
    }
  } catch (err) {
    if (getErrnoCode(err) !== 'ENOENT') return true
  }

  return false
}

/**
 * Symlinks directories from the main repository to avoid duplication.
 * This prevents disk bloat from duplicating node_modules and other large directories.
 *
 * Hardened against path traversal, absolute paths, and symlink escapes
 * (official `hzs` / `gzs` / `uNt` in `chunk@294254613.js @4411000-4413200`).
 *
 * @param repoRootPath - Path to the main repository root
 * @param worktreePath - Path to the worktree directory
 * @param dirsToSymlink - Array of directory names to symlink (e.g., ['node_modules'])
 */
export async function symlinkDirectories(
  repoRootPath: string,
  worktreePath: string,
  dirsToSymlink: string[],
): Promise<void> {
  let realWorktree: string
  try {
    realWorktree = await realpath(worktreePath)
  } catch (err) {
    logForDebugging(
      `Skipping symlinkDirectories: realpath(${worktreePath}) failed: ${errorMessage(err)}`,
      { level: 'warn' },
    )
    return
  }

  let realRepoRoot: string
  try {
    realRepoRoot = await realpath(repoRootPath)
  } catch (err) {
    logForDebugging(
      `Skipping symlinkDirectories: realpath(${repoRootPath}) failed: ${errorMessage(err)}`,
      { level: 'warn' },
    )
    return
  }

  for (const dir of dirsToSymlink) {
    // Reject traversal, absolute paths, drive-prefixed and UNC paths
    if (isUnsafeSymlinkDirectoryEntry(dir)) {
      logForDebugging(
        `Skipping symlink for "${dir}": path traversal or absolute path`,
        { level: 'warn' },
      )
      continue
    }

    const sourcePath = join(repoRootPath, dir)
    const destPath = join(worktreePath, dir)

    // Verify every intermediate component & destination stay inside realWorktree
    if (
      await isUnsafeWorktreeWriteDestination(
        destPath,
        worktreePath,
        realWorktree,
      )
    ) {
      logForDebugging(
        `Skipping symlink for "${dir}": destination fails the write-destination safety check`,
        { level: 'warn' },
      )
      continue
    }

    // Verify source exists and resolves strictly inside realRepoRoot
    try {
      await lstat(sourcePath)
      const realSource = await realpath(sourcePath)
      if (!isPathEqualOrInsideRoot(realSource, realRepoRoot)) {
        logForDebugging(
          `Skipping symlink for "${dir}": source resolves outside repository root`,
          { level: 'warn' },
        )
        continue
      }
    } catch (error) {
      if (isENOENT(error)) {
        logForDebugging(
          `Skipping symlink for "${dir}": source does not exist in main repository`,
        )
      } else {
        logForDebugging(
          `Skipping symlink for "${dir}": lstat/realpath failed (${getErrnoCode(error) ?? 'unknown'}): ${errorMessage(error)}`,
          { level: 'warn' },
        )
      }
      continue
    }

    try {
      await symlink(sourcePath, destPath, 'dir')
      logForDebugging(
        `Symlinked ${dir} from main repository to worktree to avoid disk bloat`,
      )
    } catch (error) {
      const code = getErrnoCode(error)
      // ENOENT: parent directory doesn't exist in worktree (skip silently)
      // EEXIST: destination already exists (expected - skip silently)
      if (code !== 'ENOENT' && code !== 'EEXIST') {
        // Unexpected error (e.g., permission denied, unsupported platform)
        logForDebugging(
          `Failed to symlink ${dir} (${code ?? 'unknown'}): ${errorMessage(error)}`,
          { level: 'warn' },
        )
      }
    }
  }
}

export function worktreesDir(repoRoot: string): string {
  return join(repoRoot, '.claude', 'worktrees')
}

/**
 * densable 2.1.212 `xqi(repoRoot, worktreePath)`:
 * Before creating a worktree, lstat `.claude`, `.claude/worktrees`, and the
 * target path. ENOENT is fine (not created yet). Any other lstat failure or a
 * symbolic link is fatal — a repository-committed symlink at those locations
 * can redirect `git worktree add` outside the repository.
 *
 * Telemetry reasons match densable `me("git_worktree_create", …)` event names.
 */
export async function assertWorktreeCreatePathsNotSymlinked(
  repoRoot: string,
  worktreePath: string,
): Promise<void> {
  const candidates = [
    join(repoRoot, '.claude'),
    worktreesDir(repoRoot),
    worktreePath,
  ]
  for (const path of candidates) {
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(path)
    } catch (err) {
      if (isENOENT(err)) {
        continue
      }
      // densable: me("git_worktree_create", "git_worktree_create_lstat_failed")
      logEvent('git_worktree_create_lstat_failed', {})
      throw new Error(
        `Cannot create worktree: failed to lstat ${path}: ${errorMessage(err)}`,
      )
    }
    if (st.isSymbolicLink()) {
      // densable: me("git_worktree_create", "git_worktree_create_symlink_rejected")
      logEvent('git_worktree_create_symlink_rejected', {})
      throw new Error(
        `Cannot create worktree: ${path} is a symlink. A repository-committed symlink at .claude, .claude/worktrees, or .claude/worktrees/<name> could redirect worktree creation outside the repository. Remove the symlink and retry.`,
      )
    }
  }
}

/**
 * densable post-`git worktree add` containment check: realpath(worktreePath)
 * must still be the expected location. Catches races / residual redirects
 * after the pre-create xqi guard.
 */
function isRelativePathInside(rel: string): boolean {
  return (
    Boolean(rel) &&
    !isAbsolute(rel) &&
    !rel.split(sep).some(seg => seg === '' || seg === '.' || seg === '..')
  )
}

export async function assertWorktreeCreateContainment(
  worktreePath: string,
  repoRoot?: string,
): Promise<void> {
  const expected = resolve(worktreePath)

  // Reject symlink at the leaf itself before following it with realpath().
  try {
    const leafStat = await lstat(expected)
    if (leafStat.isSymbolicLink()) {
      logEvent('git_worktree_create_containment_failed', {})
      throw new Error(
        `Cannot create worktree: ${worktreePath} is a symlink, which is not allowed as a worktree location`,
      )
    }
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.startsWith('Cannot create worktree:')
    ) {
      throw err
    }
    if (!isENOENT(err)) {
      logEvent('git_worktree_create_realpath_failed', {})
      throw new Error(
        `Cannot create worktree: failed to verify containment of ${worktreePath}: ${errorMessage(err)}`,
      )
    }
  }

  let real: string
  try {
    real = await realpath(expected)
  } catch {
    // densable: me("git_worktree_create", "git_worktree_create_realpath_failed")
    logEvent('git_worktree_create_realpath_failed', {})
    throw new Error(
      `Cannot create worktree: failed to verify containment of ${worktreePath}. The path no longer resolves, so the checkout may have been written outside the repository — check ~/.claude/skills and other sensitive locations for unexpected content.`,
    )
  }

  // Determine the trusted base directory to anchor containment against.
  // Never compare realpath(worktreePath) against realpath(resolve(worktreePath)),
  // because both follow the exact same symlinks and would always match.
  let baseDir: string
  let relFromBase: string
  let requireUnderWorktreesDir = false
  if (repoRoot !== undefined) {
    baseDir = resolve(repoRoot)
    relFromBase = relative(baseDir, expected)
    // If repoRoot and worktreePath differ only by a trusted ancestor alias
    // above repoRoot (e.g. /tmp vs /private/tmp on macOS), align baseDir to the
    // ancestor of `expected` that canonicalizes to realpath(repoRoot) so the
    // per-component lstat check still audits every component below repoRoot.
    if (!isRelativePathInside(relFromBase)) {
      const realRepo = await realpath(baseDir).catch(() => null)
      if (realRepo !== null) {
        let candidate = dirname(expected)
        for (;;) {
          const candidateReal = await realpath(candidate).catch(() => null)
          if (
            candidateReal !== null &&
            worktreePathsEqual(candidateReal, realRepo)
          ) {
            baseDir = candidate
            relFromBase = relative(baseDir, expected)
            break
          }
          const parent = dirname(candidate)
          if (parent === candidate) break
          candidate = parent
        }
      }
    }
    const wtRelPrefix = join('.claude', 'worktrees') + sep
    requireUnderWorktreesDir = foldWorktreePath(relFromBase).startsWith(
      foldWorktreePath(wtRelPrefix),
    )
  } else if (
    basename(dirname(expected)) === 'worktrees' &&
    basename(dirname(dirname(expected))) === '.claude'
  ) {
    baseDir = dirname(dirname(dirname(expected)))
    relFromBase = join('.claude', 'worktrees', basename(expected))
    requireUnderWorktreesDir = true
  } else {
    baseDir = dirname(expected)
    relFromBase = basename(expected)
  }

  if (!isRelativePathInside(relFromBase)) {
    logEvent('git_worktree_create_containment_failed', {})
    throw new Error(
      `Cannot create worktree: ${worktreePath} is not contained within allowed base directory ${baseDir}`,
    )
  }

  // Walk every component below baseDir with lstat to reject any symlinked
  // intermediate component (.claude, .claude/worktrees, or the worktree leaf).
  let cursor = baseDir
  for (const part of relFromBase.split(sep)) {
    cursor = join(cursor, part)
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(cursor)
    } catch {
      logEvent('git_worktree_create_containment_failed', {})
      throw new Error(
        `Cannot create worktree: failed to lstat ${cursor} during containment check`,
      )
    }
    if (st.isSymbolicLink()) {
      logEvent('git_worktree_create_containment_failed', {})
      throw new Error(
        `Cannot create worktree: ${cursor} is a symlink, escaping allowed base directory ${baseDir}`,
      )
    }
  }

  let realBase: string
  try {
    realBase = await realpath(baseDir)
  } catch {
    logEvent('git_worktree_create_realpath_failed', {})
    throw new Error(
      `Cannot create worktree: failed to verify containment of ${worktreePath} against base directory ${baseDir}`,
    )
  }

  const expectedCanonical = join(realBase, relFromBase)
  const allowedContainer = requireUnderWorktreesDir
    ? join(realBase, '.claude', 'worktrees')
    : realBase
  if (
    isPathEqualOrInsideRoot(real, allowedContainer) &&
    worktreePathsEqual(real, expectedCanonical)
  ) {
    return
  }

  // densable: me("git_worktree_create", "git_worktree_create_containment_failed")
  logEvent('git_worktree_create_containment_failed', {})
  throw new Error(
    `Cannot create worktree: ${worktreePath} resolved to ${real}, which is not the expected worktree location ${expectedCanonical}`,
  )
}

// Flatten nested slugs (`user/feature` → `user+feature`) for both the branch
// name and the directory path. Nesting in either location is unsafe:
//   - git refs: `worktree-user` (file) vs `worktree-user/feature` (needs dir)
//     is a D/F conflict that git rejects.
//   - directory: `.claude/worktrees/user/feature/` lives inside the `user`
//     worktree; `git worktree remove` on the parent deletes children with
//     uncommitted work.
// `+` is valid in git branch names and filesystem paths but NOT in the
// slug-segment allowlist ([a-zA-Z0-9._-]), so the mapping is injective.
function flattenSlug(slug: string): string {
  return slug.replaceAll('/', '+')
}

export function worktreeBranchName(slug: string): string {
  return `worktree-${flattenSlug(slug)}`
}

export function worktreePathFor(repoRoot: string, slug: string): string {
  return join(worktreesDir(repoRoot), flattenSlug(slug))
}

/**
 * Copy gitignored files specified in .worktreeinclude from base repo to worktree.
 *
 * Only copies files that are BOTH:
 * 1. Matched by patterns in .worktreeinclude (uses .gitignore syntax)
 * 2. Gitignored (not tracked by git)
 *
 * Uses `git ls-files --others --ignored --exclude-standard --directory` to list
 * gitignored entries with fully-ignored dirs collapsed to single entries (so large
 * build outputs like node_modules/ don't force a full tree walk), then filters
 * against .worktreeinclude patterns in-process using the `ignore` library. If a
 * .worktreeinclude pattern explicitly targets a path inside a collapsed directory,
 * that directory is expanded with a second scoped `ls-files` call.
 */
// densable 2.1.239 Cs — first path segment before sep.
function firstPathSegment(s: string, sep: string): string {
  const i = s.indexOf(sep)
  return i === -1 ? s : s.slice(0, i)
}

// densable 2.1.239 — expand a --directory collapsed gitignored dir when a
// .worktreeinclude pattern names it (literal / anchored glob / globstar first
// segment) or ignore() already matches the dir.
export function shouldExpandCollapsedWorktreeIncludeDir(
  dir: string,
  patterns: string[],
  matcher: { ignores: (path: string) => boolean },
): boolean {
  if (
    patterns.some(p => {
      const normalized = p.startsWith('/') ? p.slice(1) : p
      if (normalized.startsWith(dir)) return true
      const globIdx = normalized.search(/[*?[]/)
      if (globIdx > 0) {
        const literalPrefix = normalized.slice(0, globIdx)
        if (dir.startsWith(literalPrefix)) return true
      }
      let rest = normalized
      while (rest.startsWith('**/')) rest = rest.slice(3)
      if (rest !== normalized) {
        const head = firstPathSegment(rest, '/')
        const headGlob = head.search(/[*?[]/)
        const needle = (headGlob === -1 ? head : head.slice(0, headGlob))
          .replace(/\\/g, '')
          .toLowerCase()
        if (needle.length > 0) {
          const segs = dir
            .slice(0, -1)
            .split('/')
            .map(s => s.toLowerCase())
          if (
            headGlob === -1
              ? segs.includes(needle)
              : segs.some(s => s.startsWith(needle))
          ) {
            return true
          }
        }
      }
      return false
    })
  ) {
    return true
  }
  return matcher.ignores(dir.slice(0, -1)) || matcher.ignores(dir)
}

const SAFE_COPY_CHUNK_BYTES = 64 * 1024

type SafeCopyResult = 'copied' | 'enoent' | 'refused'

async function safeCopyFileIntoWorktree(
  srcPath: string,
  destPath: string,
  repoRoot: string,
  realRepoRoot: string,
  worktreePath: string,
  realWorktree: string,
): Promise<SafeCopyResult> {
  // 1. Validate source path is strictly contained under repoRoot with no symlinks.
  const srcRel = relative(repoRoot, srcPath)
  if (
    !srcRel ||
    isAbsolute(srcRel) ||
    !worktreePathsEqual(srcPath, join(repoRoot, srcRel)) ||
    srcRel.split(sep).some(seg => seg === '' || seg === '.' || seg === '..')
  ) {
    return 'refused'
  }
  let srcCur = repoRoot
  const srcParts = srcRel.split(sep)
  let srcStat: Awaited<ReturnType<typeof lstat>>
  try {
    for (let i = 0; i < srcParts.length - 1; i++) {
      srcCur = join(srcCur, srcParts[i]!)
      const partStat = await lstat(srcCur)
      if (partStat.isSymbolicLink() || !partStat.isDirectory()) {
        return 'refused'
      }
    }
    srcStat = await lstat(srcPath)
  } catch (err) {
    if (isENOENT(err)) return 'enoent'
    return 'refused'
  }
  if (srcStat.isSymbolicLink() || !srcStat.isFile()) {
    return 'refused'
  }
  let realSrc: string
  try {
    realSrc = await realpath(srcPath)
  } catch (err) {
    if (isENOENT(err)) return 'enoent'
    return 'refused'
  }
  const expectedRealSrc = join(realRepoRoot, srcRel)
  if (
    !isPathEqualOrInsideRoot(realSrc, realRepoRoot) ||
    !worktreePathsEqual(realSrc, expectedRealSrc)
  ) {
    return 'refused'
  }

  // 2. Validate destination path and all its ancestors stay inside realWorktree.
  if (
    await isUnsafeWorktreeWriteDestination(destPath, worktreePath, realWorktree)
  ) {
    return 'refused'
  }
  await mkdir(dirname(destPath), { recursive: true })
  if (
    await isUnsafeWorktreeWriteDestination(destPath, worktreePath, realWorktree)
  ) {
    return 'refused'
  }

  // 3. Copy with O_NOFOLLOW on source and write to a fresh O_CREAT|O_EXCL temp
  // file in dirname(destPath) before atomically renaming into place. This NEVER
  // opens destPath with O_TRUNC, so pre-existing hardlinked external files
  // (nlink > 1) are never truncated or corrupted in the kernel.
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0
  let srcFh: Awaited<ReturnType<typeof open>> | null = null
  let dstFh: Awaited<ReturnType<typeof open>> | null = null
  let tmpPath: string | null = null
  try {
    srcFh = await open(srcPath, fsConstants.O_RDONLY | noFollowFlag)
    const srcFstat = await srcFh.stat()
    if (!srcFstat.isFile()) {
      return 'refused'
    }
    const candidateTmp = join(
      dirname(destPath),
      `.claude-wt-copy-${process.pid}-${randomBytes(8).toString('hex')}.tmp`,
    )
    dstFh = await open(
      candidateTmp,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        noFollowFlag,
      srcFstat.mode & 0o777,
    )
    tmpPath = candidateTmp
    const dstFstat = await dstFh.stat()
    if (!dstFstat.isFile() || Number(dstFstat.nlink) !== 1) {
      return 'refused'
    }
    const buf = Buffer.allocUnsafe(SAFE_COPY_CHUNK_BYTES)
    for (;;) {
      const { bytesRead } = await srcFh.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      let written = 0
      while (written < bytesRead) {
        const res = await dstFh.write(buf, written, bytesRead - written, null)
        if (res.bytesWritten <= 0) {
          throw new Error('Short write while copying file into worktree')
        }
        written += res.bytesWritten
      }
    }
    await dstFh.close()
    dstFh = null

    // Refuse if destPath was raced into a symlink or directory before rename.
    try {
      const destStat = await lstat(destPath)
      if (destStat.isSymbolicLink() || destStat.isDirectory()) {
        return 'refused'
      }
    } catch (err) {
      if (!isENOENT(err)) {
        return 'refused'
      }
    }

    await rename(tmpPath, destPath)
    tmpPath = null
    return 'copied'
  } catch (err) {
    if (isENOENT(err)) return 'enoent'
    const code = getErrnoCode(err)
    if (code === 'ELOOP') return 'refused'
    throw err
  } finally {
    await dstFh?.close().catch(() => {})
    await srcFh?.close().catch(() => {})
    if (tmpPath !== null) {
      await unlink(tmpPath).catch(() => {})
    }
  }
}

async function readWorktreeIncludeFileSafe(
  repoRoot: string,
  realRepoRoot: string,
): Promise<string | null> {
  const includePath = join(repoRoot, '.worktreeinclude')
  let st: Awaited<ReturnType<typeof lstat>>
  try {
    st = await lstat(includePath)
  } catch {
    return null
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    logForDebugging(
      `Skipping .worktreeinclude: ${includePath} is a symlink or not a regular file`,
      { level: 'warn' },
    )
    return null
  }
  let realInclude: string
  try {
    realInclude = await realpath(includePath)
  } catch {
    return null
  }
  if (
    !worktreePathsEqual(realInclude, join(realRepoRoot, '.worktreeinclude'))
  ) {
    logForDebugging(
      `Skipping .worktreeinclude: ${includePath} resolved outside repository root`,
      { level: 'warn' },
    )
    return null
  }
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(includePath, fsConstants.O_RDONLY | noFollowFlag)
    const fstat = await fh.stat()
    if (!fstat.isFile()) return null
    return await fh.readFile({ encoding: 'utf8' })
  } catch {
    return null
  } finally {
    await fh?.close().catch(() => {})
  }
}

const NON_ASCII_RE = /[\u0080-\uffff]/
const NON_ASCII_WHITESPACE_RE = /(?![\0-\x7f])\s/

function isValidUtf8Bytes(buf: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return true
  } catch {
    return false
  }
}

/**
 * Official 2.1.334 (#468 `n0n` in `chunk-gd6s5pqh.js`): list gitignored files
 * with `-c core.quotePath=false` so filenames containing non-ASCII characters
 * are not octal-escaped by git and silently skipped by `.worktreeinclude`.
 */
export async function listWorktreeIncludeGitignoredEntries(
  repoRoot: string,
  extraArgs: string[] = [],
): Promise<string[]> {
  const res = await execFileNoThrowWithCwd(
    gitExe(),
    [
      '-c',
      'core.quotePath=false',
      'ls-files',
      '--others',
      '--ignored',
      '--exclude-standard',
      ...extraArgs,
    ],
    { cwd: repoRoot, env: gitWorktreeEnv() },
  )
  if (res.code !== 0 || !res.stdout) {
    return []
  }
  const out: string[] = []
  for (const line of res.stdout.split('\n')) {
    if (!line) continue
    if (NON_ASCII_RE.test(line)) {
      const buf = Buffer.from(line, 'utf8')
      if (isValidUtf8Bytes(buf)) {
        out.push(line)
      }
    } else {
      out.push(line)
    }
  }
  return out
}

export async function copyWorktreeIncludeFiles(
  repoRoot: string,
  worktreePath: string,
  realRepoRoot: string,
  realWorktree: string,
): Promise<string[]> {
  const includeContent = await readWorktreeIncludeFileSafe(
    repoRoot,
    realRepoRoot,
  )
  if (includeContent === null) {
    return []
  }

  const patterns = filterCompilableIgnorePatterns(
    includeContent
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith('#')),
    'worktreeinclude',
  )
  if (patterns.length === 0) {
    return []
  }

  // Single pass with --directory: collapses fully-gitignored dirs (node_modules/,
  // .turbo/, etc.) into single entries instead of listing every file inside.
  // Official 2.1.334 (#468): pass `-c core.quotePath=false` so non-ASCII
  // filenames aren't octal-escaped and skipped.
  const entries = await listWorktreeIncludeGitignoredEntries(repoRoot, [
    '--directory',
  ])
  if (entries.length === 0) {
    return []
  }

  // Official 2.1.207 + 2.1.334 (#468 `dJr`): match against both raw patterns
  // and NFC-normalized patterns for macOS NFD / NFC non-ASCII filenames.
  const matcher = ignore().add(patterns)
  const nfcPatterns = filterCompilableIgnorePatterns(
    includeContent
      .normalize('NFC')
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line.length > 0 && !line.startsWith('#')),
    'worktreeinclude',
  )
  let nfcMatcher: ReturnType<typeof ignore> | undefined
  const getNfcMatcher = () => {
    nfcMatcher ??= ignore().add(nfcPatterns)
    return nfcMatcher
  }
  const hasReplacementChar = includeContent.includes('\uFFFD')
  let quotePathExplicitlyFalse: Promise<boolean> | undefined
  const isQuotePathExplicitlyFalse = () => {
    quotePathExplicitlyFalse ??= execFileNoThrowWithCwd(
      gitExe(),
      ['config', '--bool', '--get', 'core.quotePath'],
      { cwd: repoRoot, env: gitWorktreeEnv() },
    ).then(r => r.code === 0 && r.stdout.trim() === 'false')
    return quotePathExplicitlyFalse
  }
  const matchWorktreeIncludeEntries = async (
    candidates: string[],
    hasPathspecColon = false,
  ): Promise<string[]> => {
    const matched: string[] = []
    for (const candidate of candidates) {
      const rawMatches = matcher.ignores(candidate)
      if (!NON_ASCII_RE.test(candidate)) {
        if (rawMatches) matched.push(candidate)
        continue
      }
      const nfcMatches =
        !hasReplacementChar &&
        !NON_ASCII_WHITESPACE_RE.test(candidate) &&
        getNfcMatcher().ignores(candidate.normalize('NFC'))
      if (
        (rawMatches && nfcMatches) ||
        (nfcMatches && !hasReplacementChar) ||
        (rawMatches &&
          !hasPathspecColon &&
          !candidate.startsWith('\uFEFF') &&
          (await isQuotePathExplicitlyFalse()))
      ) {
        matched.push(candidate)
      }
    }
    return matched
  }

  // --directory emits collapsed dirs with a trailing slash; everything else is
  // an individual file.
  const collapsedDirs = entries.filter(e => e.endsWith('/'))
  const files = await matchWorktreeIncludeEntries(
    entries.filter(e => !e.endsWith('/')),
  )

  // Edge case: a .worktreeinclude pattern targets a path inside a collapsed dir
  // (e.g. pattern `config/secrets/api.key` when all of `config/secrets/` is
  // gitignored with no tracked siblings). Expand only dirs where a pattern has
  // that dir as its explicit path prefix, an anchored glob's literal prefix,
  // a globstar whose first literal segment lands in the dir (2.1.239), or the
  // dir itself matches a pattern.
  const dirsToExpand = collapsedDirs.filter(dir =>
    shouldExpandCollapsedWorktreeIncludeDir(dir, patterns, matcher),
  )
  if (dirsToExpand.length > 0) {
    const expandedEntries = await listWorktreeIncludeGitignoredEntries(
      repoRoot,
      ['--', ...dirsToExpand],
    )
    if (expandedEntries.length > 0) {
      const expandedMatched = await matchWorktreeIncludeEntries(
        expandedEntries,
        dirsToExpand.some(d => d.startsWith(':')),
      )
      for (const f of expandedMatched) {
        files.push(f)
      }
    }
  }
  const copied: string[] = []

  for (const relativePath of files) {
    if (isUnsafeSymlinkDirectoryEntry(relativePath)) {
      logForDebugging(
        `Skipping .worktreeinclude entry "${relativePath}": unsafe path`,
        { level: 'warn' },
      )
      continue
    }
    const srcPath = join(repoRoot, relativePath)
    const destPath = join(worktreePath, relativePath)
    try {
      const result = await safeCopyFileIntoWorktree(
        srcPath,
        destPath,
        repoRoot,
        realRepoRoot,
        worktreePath,
        realWorktree,
      )
      if (result === 'copied') {
        copied.push(relativePath)
      } else if (result === 'refused') {
        logForDebugging(
          `Skipped .worktreeinclude file "${relativePath}": source or destination failed symlink/containment safety check`,
          { level: 'warn' },
        )
      }
    } catch (e: unknown) {
      logForDebugging(
        `Failed to copy ${relativePath} to worktree: ${(e as Error).message}`,
        { level: 'warn' },
      )
    }
  }

  if (copied.length > 0) {
    logForDebugging(
      `Copied ${copied.length} files from .worktreeinclude: ${copied.join(', ')}`,
    )
  }

  return copied
}

/**
 * Post-creation setup for a newly created worktree.
 * Propagates settings.local.json safely and symlinks/copies opted-in paths.
 *
 * Security invariants:
 * - Never follow symlinks when copying settings.local.json or .worktreeinclude
 *   entries (prevents secret exfiltration and arbitrary file overwrite).
 * - Never write core.hooksPath pointing to untrusted repo-committed `.husky`
 *   into the main repository's shared `.git/config`.
 */
export async function performPostCreationSetup(
  repoRoot: string,
  worktreePath: string,
): Promise<void> {
  let realRepoRoot: string
  let realWorktree: string
  try {
    ;[realRepoRoot, realWorktree] = await Promise.all([
      realpath(repoRoot),
      realpath(worktreePath),
    ])
  } catch (err) {
    logForDebugging(
      `Skipping performPostCreationSetup: failed to resolve repo/worktree realpath: ${errorMessage(err)}`,
      { level: 'warn' },
    )
    return
  }

  // Copy settings.local.json to the worktree's .claude directory
  // This propagates local settings (which may contain secrets) to the worktree
  const localSettingsRelativePath =
    getRelativeSettingsFilePathForSource('localSettings')
  const sourceSettingsLocal = join(repoRoot, localSettingsRelativePath)
  try {
    const destSettingsLocal = join(worktreePath, localSettingsRelativePath)
    const copyResult = await safeCopyFileIntoWorktree(
      sourceSettingsLocal,
      destSettingsLocal,
      repoRoot,
      realRepoRoot,
      worktreePath,
      realWorktree,
    )
    if (copyResult === 'copied') {
      logForDebugging(
        `Copied settings.local.json to worktree: ${destSettingsLocal}`,
      )
    } else if (copyResult === 'refused') {
      logForDebugging(
        `Refused to copy settings.local.json to worktree: source or destination failed symlink/containment safety check`,
        { level: 'warn' },
      )
    }
  } catch (e: unknown) {
    const code = getErrnoCode(e)
    if (code !== 'ENOENT') {
      logForDebugging(
        `Failed to copy settings.local.json: ${(e as Error).message}`,
        { level: 'warn' },
      )
    }
  }

  // Symlink directories to avoid disk bloat (opt-in via settings)
  const settings = getInitialSettings()
  const dirsToSymlink = settings.worktree?.symlinkDirectories ?? []
  if (dirsToSymlink.length > 0) {
    await symlinkDirectories(repoRoot, worktreePath, dirsToSymlink)
  }

  // Copy gitignored files specified in .worktreeinclude (best-effort)
  await copyWorktreeIncludeFiles(
    repoRoot,
    worktreePath,
    realRepoRoot,
    realWorktree,
  )
}

/**
 * Official 2.1.325 #2364 (`DBe` @292816531 & `L1n`/`VFe` @292862557):
 * Screen a `WorktreeCreate` hook-returned path against dot segments and any
 * symlink component inside the project / repository checkout root. A
 * repository-committed symlink below the checkout root could redirect the
 * worktree outside the repository; hooks must emit the normalized real path.
 */
async function findSymlinkComponentUnderRoot(
  targetPath: string,
  rootDir: string,
): Promise<{ component: string; kind: 'symlink' | 'unverifiable' } | null> {
  const hasDotSegment = (p: string): boolean =>
    p.split(/[\\/]/).some(seg => seg === '.' || seg === '..')
  if (hasDotSegment(targetPath) || hasDotSegment(rootDir)) {
    return { component: targetPath, kind: 'unverifiable' }
  }
  const normTarget = resolve(targetPath)
  const normRoot = resolve(rootDir)
  const rel = relative(normRoot, normTarget)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return null
  }
  let cur = normRoot
  for (const part of rel.split(sep)) {
    if (!part) continue
    cur = join(cur, part)
    try {
      const st = await lstat(cur)
      if (st.isSymbolicLink()) {
        return { component: cur, kind: 'symlink' }
      }
    } catch (err) {
      if (isENOENT(err)) return null
      return { component: cur, kind: 'unverifiable' }
    }
  }
  return null
}

export async function assertHookWorktreePathSafe(
  worktreePath: string,
  fromCwd: string,
): Promise<void> {
  if (worktreePath.split(/[\\/]/).some(seg => seg === '.' || seg === '..')) {
    throw new Error(
      `Cannot use the WorktreeCreate hook's worktree: the hook emitted a path with dot segments (${worktreePath}). The symlink screen cannot verify a dotted spelling — have the hook emit a normalized (dot-free) absolute path and retry.`,
    )
  }
  const roots = new Set<string>(
    [findCanonicalGitRoot(fromCwd), findGitRoot(fromCwd), fromCwd].filter(
      (r): r is string => Boolean(r),
    ),
  )
  // Also include each root's canonical realpath so ancestor symlinks (e.g. macOS
  // `/tmp` vs `/private/tmp`) cannot cause a mismatch that skips symlink screening.
  for (const r of [...roots]) {
    try {
      roots.add(await realpath(r))
    } catch {
      // ignore if root does not exist or cannot be canonicalized
    }
  }
  // Canonicalize strict ancestors of worktreePath as well (without resolving the
  // target leaf itself) so a symlinked ancestor like `/var` -> `/private/var` or
  // `/tmp` -> `/private/tmp` aligns with canonicalized roots.
  const normWorktree = resolve(worktreePath)
  const worktreeCandidates = new Set<string>([normWorktree])
  let ancestor = dirname(normWorktree)
  while (ancestor && ancestor !== dirname(ancestor)) {
    try {
      const realAncestor = await realpath(ancestor)
      if (realAncestor !== ancestor) {
        worktreeCandidates.add(
          join(realAncestor, relative(ancestor, normWorktree)),
        )
      }
    } catch {
      // ignore non-existent ancestor
    }
    ancestor = dirname(ancestor)
  }
  for (const root of roots) {
    for (const candidate of worktreeCandidates) {
      const bad = await findSymlinkComponentUnderRoot(candidate, root)
      if (bad) {
        throw new Error(
          `Cannot use the WorktreeCreate hook's worktree: ${bad.component} ${bad.kind === 'symlink' ? 'is a symlink. ' : 'could not be verified. '}A repository-committed symlink below the checkout root could redirect the worktree outside the repository. Remove the symlink (or have the hook print the real path) and retry.`,
        )
      }
    }
  }
}

export function isExistingDirectorySync(
  dirPath: string | undefined,
): dirPath is string {
  if (!dirPath) return false
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

/**
 * 2.1.323 #1988: Resolve the directory to return to when exiting a worktree
 * (via ExitWorktree, the worktree exit dialog, or `/resume`). If the folder
 * the shell was in before entering the worktree (`originalCwd`) has been
 * deleted, fall back cleanly to the nearest valid replacement:
 *   1. `preEnterOriginalCwd` (if different and still exists)
 *   2. main git repository root (`findCanonicalGitRoot(worktreePath)`)
 *   3. nearest existing ancestor directory of `originalCwd` (skipping autofs roots)
 *   4. `getProjectRoot()` (if not the worktree itself)
 *   5. `homedir()`
 */
export function resolveWorktreeExitTargetDir(session: {
  originalCwd: string
  worktreePath: string
  preEnterOriginalCwd?: string
}): { targetDir: string; fellBackFromDeletedOriginalCwd: boolean } {
  if (isExistingDirectorySync(session.originalCwd)) {
    return {
      targetDir: session.originalCwd,
      fellBackFromDeletedOriginalCwd: false,
    }
  }

  const normalizedWt = resolve(session.worktreePath)
  const isDistinctExistingDir = (dir: string | undefined): dir is string => {
    if (!dir) return false
    const resolved = resolve(dir)
    if (resolved === normalizedWt) return false
    return isExistingDirectorySync(resolved)
  }

  if (isDistinctExistingDir(session.preEnterOriginalCwd)) {
    return {
      targetDir: resolve(session.preEnterOriginalCwd),
      fellBackFromDeletedOriginalCwd: true,
    }
  }

  const canonicalRoot = findCanonicalGitRoot(session.worktreePath)
  if (canonicalRoot && isDistinctExistingDir(canonicalRoot)) {
    return {
      targetDir: resolve(canonicalRoot),
      fellBackFromDeletedOriginalCwd: true,
    }
  }

  let cur = dirname(resolve(session.originalCwd))
  const root = cur.substring(0, cur.indexOf(sep) + 1) || sep
  for (;;) {
    if (!isAutomountMapRoot(cur) && isDistinctExistingDir(cur)) {
      return {
        targetDir: cur,
        fellBackFromDeletedOriginalCwd: true,
      }
    }
    if (cur === root) break
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }

  const projectRoot = getProjectRoot()
  if (isDistinctExistingDir(projectRoot)) {
    return {
      targetDir: resolve(projectRoot),
      fellBackFromDeletedOriginalCwd: true,
    }
  }

  return {
    targetDir: homedir(),
    fellBackFromDeletedOriginalCwd: true,
  }
}

/**
 * densable p / Rtb / ef @207666xxx — Turkish-i / long-s fold for M4 and Xy.
 */
function foldWorktreePathCase(value: string): string {
  return value
    .toLowerCase()
    .replace(/\u0131/g, 'i')
    .replace(/\u017F/g, 's')
}

/**
 * densable Xy — case-fold on windows/macos for $Xe relative retry.
 */
function foldWorktreePathCompare(value: string): string {
  const platform = getPlatform()
  return platform === 'windows' || platform === 'macos'
    ? foldWorktreePathCase(value)
    : value
}

/**
 * densable ie — UNC host, or null for device-ns that is not `\\?\UNC\`.
 */
function worktreeUncHost(path: string): string | null {
  if (/^[\\/]{2}[?.][\\/](?!unc[\\/])/i.test(path)) return null
  return (
    path
      .match(/^[\\/]{2}(?:[?.][\\/]unc[\\/])?([^\\/]+)/i)?.[1]
      ?.replace(/[A-Z]/g, c => c.toLowerCase()) ?? null
  )
}

/**
 * densable P — UNC `//`/`\\` or NT `\??\`.
 */
function isWorktreeUncOrNtObject(path: string): boolean {
  return /^[\\/]{2}/.test(path) || isNtObjectNamespacePathNormalized(path)
}

/**
 * densable ae — UNC/NT path that is device/NT/dotted, or a different host than cwd.
 */
function isWorktreeUncForeignToCwd(path: string, cwd: string): boolean {
  if (!isWorktreeUncOrNtObject(path)) return false
  if (
    isWindowsDeviceNamespacePath(path) ||
    isNtObjectNamespacePathNormalized(path)
  ) {
    return true
  }
  if (hasPathDotSegment(path)) return true
  const host = worktreeUncHost(path)
  return host === null || host !== worktreeUncHost(cwd)
}

/** densable `ko` / WZ `Ji` — UNC/NT pointer vs cwd. `J`/`N` stubs skip. */
export function isWorktreePathNetworkRelativeToCwd(
  path: string,
  cwd: string,
): boolean {
  const resolved = resolve(cwd, path)
  return (
    isWorktreeUncForeignToCwd(path, cwd) ||
    isWorktreeUncForeignToCwd(resolved, cwd)
  )
}

/**
 * densable Ine — Windows `//`/`\\` prefix after win32.normalize.
 */
function isWindowsUncPrefix(path: string): boolean {
  return getPlatform() === 'windows' && /^[\\/]{2}/.test(path)
}

/**
 * densable xXe @216885408 — `Ine(win32.normalize)||Ip(n,true)||MXe(e,cwd)`.
 * Ip is containsVulnerableUncPath (official kr / sI).
 */
export function isWorktreeNetworkPath(path: string, cwd: string): boolean {
  const normalized = win32.normalize(path)
  return (
    isWindowsUncPrefix(normalized) ||
    containsVulnerableUncPath(normalized, true) ||
    isWorktreePathNetworkRelativeToCwd(path, cwd)
  )
}

/**
 * densable w @207665954 — try unlink/rmdir a Windows reparse; recurse children.
 * true = unremovable (M4 then false).
 */
async function tryRemoveReparsePointBeforeRemoval(
  path: string,
  expected: string | null,
): Promise<boolean> {
  try {
    await unlink(path)
    logForDebugging(`[worktree] unlinked reparse point before removal: ${path}`)
    return false
  } catch {
    // not a file-like reparse
  }
  try {
    await rmdir(path)
    logForDebugging(
      `[worktree] removed reparse point or empty directory before removal: ${path}`,
    )
    return false
  } catch (error) {
    if (isENOENT(error)) return false
    if (getErrnoCode(error) !== 'ENOTEMPTY') {
      const kind = await readlink(path).then(
        () => 'link' as const,
        (readError: unknown) =>
          getErrnoCode(readError) === 'EINVAL' || isENOENT(readError)
            ? ('not-link' as const)
            : ('unknown' as const),
      )
      const resolved =
        kind !== 'not-link' || expected === null
          ? null
          : await realpath(path)
              .then(value => foldWorktreePathCase(value))
              .catch(() => null)
      if (
        resolved === null ||
        (resolved !== expected && !resolved.startsWith(expected + sep))
      ) {
        logForDebugging(
          `[worktree] refusing to enumerate unremovable entry before removal: ${path}`,
          { level: 'warn' },
        )
        return true
      }
    }
  }
  const entries = await readdir(path, { withFileTypes: true }).catch(error =>
    isENOENT(error) ? [] : null,
  )
  if (entries === null) {
    logForDebugging(
      `[worktree] could not enumerate ${path} before removal; not certifying`,
      { level: 'warn' },
    )
    return true
  }
  let unremovable = false
  for (const entry of entries) {
    if (entry.isSymbolicLink() || entry.isDirectory()) {
      unremovable =
        (await tryRemoveReparsePointBeforeRemoval(
          join(path, entry.name),
          expected,
        )) || unremovable
    }
  }
  return unremovable
}

/**
 * densable M4 / Stb / j @207666760.
 * Non-Windows → true. Windows → !w(path, fold(join(realpath(parent), basename))).
 *
 * Reads as a predicate but MUTATES on Windows: it unlinks/rmdirs reparse points
 * and empty directories under `path` so the `git worktree remove --force` that
 * follows can succeed. Only call it once removal is already decided — both
 * current callers do (cleanupWorktree has unlocked by then; the other is
 * create-failure teardown). A `false` return means teardown is incomplete, not
 * that the worktree is untouched.
 */
export async function isWorktreePathRemovable(path: string): Promise<boolean> {
  if (getPlatform() !== 'windows') return true
  const parentReal = await realpath(dirname(path)).catch(() => null)
  return !(await tryRemoveReparsePointBeforeRemoval(
    path,
    parentReal === null
      ? null
      : foldWorktreePathCase(join(parentReal, basename(path))),
  ))
}

/**
 * densable $Xe @216866269 — walk relative components from root; first symlink
 * or unreadable component. Jc is identity. Null = no symlink on the suffix
 * (or relative escapes the root).
 */
export async function findWorktreePathSymlinkComponent(
  worktreePath: string,
  root: string,
): Promise<{ component: string; kind: 'symlink' | 'unverifiable' } | null> {
  if (hasPathDotSegment(worktreePath) || hasPathDotSegment(root)) {
    return { component: worktreePath, kind: 'unverifiable' }
  }
  const isBadRelative = (rel: string): boolean =>
    !rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  let rel = relative(root, worktreePath)
  if (isBadRelative(rel)) {
    rel = relative(
      foldWorktreePathCompare(root),
      foldWorktreePathCompare(worktreePath),
    )
    if (isBadRelative(rel)) return null
  }
  let cursor = root
  for (const part of rel.split(sep)) {
    cursor = join(cursor, part)
    let st: Awaited<ReturnType<typeof lstat>>
    try {
      st = await lstat(cursor)
    } catch (error) {
      if (isENOENT(error)) return null
      return { component: cursor, kind: 'unverifiable' }
    }
    if (st.isSymbolicLink()) {
      return { component: cursor, kind: 'symlink' }
    }
  }
  return null
}

/** densable Sjr — dirname(worktree) === `<repo>/.claude/worktrees`. */
export function isWorktreeUnderClaudeWorktrees(
  worktreePath: string,
  gitRoot: string,
): boolean {
  return resolve(dirname(worktreePath)) === resolve(worktreesDir(gitRoot))
}

/** densable CMs — git root of the worktree, else originCwd. */
export function resolveJobWorktreeGitRoot(
  worktreePath: string,
  originCwd: string | undefined,
): string | null {
  const fromPath =
    findCanonicalGitRoot(worktreePath) ?? findGitRoot(worktreePath)
  if (fromPath && isWorktreeUnderClaudeWorktrees(worktreePath, fromPath)) {
    return fromPath
  }
  const fromOrigin = originCwd
    ? (findCanonicalGitRoot(originCwd) ?? findGitRoot(originCwd))
    : null
  return fromOrigin ?? fromPath
}

export function worktreePathIdentityKey(worktreePath: string): string {
  const resolved = resolve(worktreePath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function isLinkedWorktreeCwd(cwd: string): boolean {
  const nearest = findGitRoot(cwd)
  return nearest !== null && findCanonicalGitRoot(cwd) !== nearest
}

/**
 * densable vwe — refuse network / device / traversal paths in BMs/Mne.
 * Official `Ine(normalize)||Ip(t,true)||Hs(e)`; local hosts are the path.ts
 * equivalents already landed for those checks.
 */
export const WORKTREE_MOUNTED_FILES_ERROR =
  'Deleting the worktree could delete mounted files, so unmount first.'

export const WORKTREE_DELETE_UNVERIFIABLE_ERROR =
  "Couldn't confirm that deleting the folder is safe."

function decodeMountinfoOctalEscapes(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_match, oct: string) =>
    String.fromCharCode(parseInt(oct, 8)),
  )
}

/**
 * Official 2.1.352 (#284): parse mount points (field 5, 1-indexed) from Linux
 * `/proc/self/mountinfo`, decoding octal escapes (e.g. `\040` for space).
 */
export function parseMountinfoMountPoints(mountinfoContent: string): string[] {
  const mountPoints: string[] = []
  for (const line of mountinfoContent.split('\n')) {
    if (!line.trim()) continue
    const fields = line.split(' ')
    if (fields.length < 5) continue
    const mountPoint = decodeMountinfoOctalEscapes(fields[4]!)
    if (mountPoint.startsWith('/')) {
      mountPoints.push(mountPoint)
    }
  }
  return mountPoints
}

export type WorktreeMountCheckResult =
  | { safe: true }
  | {
      safe: false
      reason: 'mounted' | 'unverifiable'
      mountPoint?: string
      errorSummary: string
    }

/**
 * Official 2.1.352 (#284): verify on Linux and WSL that no disk or folder is
 * mounted inside (or directly at) `worktreePath` before removing it.
 *
 * Strategy:
 * 1. Parse `/proc/self/mountinfo` and check whether any mount point equals or
 *    sits strictly inside the canonical worktree path.
 * 2. If `/proc/self/mountinfo` cannot be read, walk subdirectories without
 *    following symlinks and check for a device boundary (`st.dev !== rootDev`).
 *    Fail closed if the tree cannot be verified.
 */
export async function checkWorktreeForMountedPaths(
  worktreePath: string,
  opts?: {
    platform?: string
    readMountinfo?: () => Promise<string>
    realpathImpl?: (p: string) => Promise<string>
    lstatImpl?: (p: string) => Promise<{
      dev: number
      isDirectory: () => boolean
      isSymbolicLink: () => boolean
    }>
    readdirImpl?: (p: string) => Promise<string[]>
  },
): Promise<WorktreeMountCheckResult> {
  const platform = opts?.platform ?? getPlatform()
  if (platform !== 'linux' && platform !== 'wsl') {
    return { safe: true }
  }

  const realpathFn = opts?.realpathImpl ?? (p => realpath(p))
  const lstatFn = opts?.lstatImpl ?? (p => lstat(p))
  const readdirFn = opts?.readdirImpl ?? (p => readdir(p))

  let canonicalRoot: string
  try {
    canonicalRoot = await realpathFn(worktreePath)
  } catch (err) {
    if (isENOENT(err) || getErrnoCode(err) === 'ENOTDIR') {
      return { safe: true }
    }
    return {
      safe: false,
      reason: 'unverifiable',
      errorSummary: WORKTREE_DELETE_UNVERIFIABLE_ERROR,
    }
  }
  const normalizedRoot =
    canonicalRoot.length > 1 && canonicalRoot.endsWith('/')
      ? canonicalRoot.slice(0, -1)
      : canonicalRoot

  // Primary check: /proc/self/mountinfo covers bind mounts even on the same dev.
  let mountinfoText: string | null = null
  try {
    mountinfoText = opts?.readMountinfo
      ? await opts.readMountinfo()
      : await readFile('/proc/self/mountinfo', 'utf8')
  } catch {
    mountinfoText = null
  }

  if (mountinfoText !== null) {
    const mountPoints = parseMountinfoMountPoints(mountinfoText)
    const rootPrefix = normalizedRoot === '/' ? '/' : `${normalizedRoot}/`
    for (const mp of mountPoints) {
      const normalizedMp =
        mp.length > 1 && mp.endsWith('/') ? mp.slice(0, -1) : mp
      if (
        normalizedMp === normalizedRoot ||
        normalizedMp.startsWith(rootPrefix)
      ) {
        logForDebugging(
          `[worktree] refusing removal of ${worktreePath}: something is mounted in the worktree (${normalizedMp})`,
          { level: 'warn' },
        )
        return {
          safe: false,
          reason: 'mounted',
          mountPoint: normalizedMp,
          errorSummary: WORKTREE_MOUNTED_FILES_ERROR,
        }
      }
    }
    return { safe: true }
  }

  // Fallback when /proc/self/mountinfo is unreadable: walk subdirectories
  // without following symlinks and fail closed if any entry crosses a device
  // boundary or cannot be read. Transient child ENOENT skips only that entry
  // instead of aborting the rest of the walk with `{ safe: true }`.
  try {
    const rootStat = await lstatFn(normalizedRoot)
    const rootDev = rootStat.dev
    const queue: string[] = [normalizedRoot]
    while (queue.length > 0) {
      const dir = queue.pop()!
      let names: string[]
      try {
        names = await readdirFn(dir)
      } catch (err) {
        if (dir !== normalizedRoot && isENOENT(err)) {
          continue
        }
        throw err
      }
      for (const name of names) {
        const child = join(dir, name)
        let st: Awaited<ReturnType<typeof lstatFn>>
        try {
          st = await lstatFn(child)
        } catch (err) {
          if (isENOENT(err)) {
            continue
          }
          throw err
        }
        if (st.isSymbolicLink()) continue
        if (st.dev !== rootDev) {
          logForDebugging(
            `[worktree] refusing removal of ${worktreePath}: something is mounted in the worktree (${child}, dev ${st.dev} !== ${rootDev})`,
            { level: 'warn' },
          )
          return {
            safe: false,
            reason: 'mounted',
            mountPoint: child,
            errorSummary: WORKTREE_MOUNTED_FILES_ERROR,
          }
        }
        if (st.isDirectory()) {
          queue.push(child)
        }
      }
    }
    return { safe: true }
  } catch (err) {
    if (isENOENT(err)) {
      return { safe: true }
    }
    return {
      safe: false,
      reason: 'unverifiable',
      errorSummary: WORKTREE_DELETE_UNVERIFIABLE_ERROR,
    }
  }
}

export function isRefusedWorktreeSweepPath(worktreePath: string): boolean {
  const normalized = normalize(worktreePath)
  return (
    containsPathTraversal(normalized) ||
    isNetworkUncPath(normalized) ||
    isWindowsDeviceNamespacePath(worktreePath) ||
    isNtObjectNamespacePathNormalized(worktreePath)
  )
}

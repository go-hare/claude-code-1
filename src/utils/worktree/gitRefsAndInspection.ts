import { AsyncLocalStorage } from 'async_hooks'
import { constants as fsConstants } from 'fs'
import {
  access,
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'fs/promises'
import { dirname, join, resolve, sep } from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { getCwd } from '../cwd.js'
import { logForDebugging } from '../debug.js'
import { errorMessage, getErrnoCode, isENOENT } from '../errors.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import {
  isSafeRefName,
  readWorktreeGitDir,
  resolveGitDir,
} from '../git/gitFilesystem.js'
import { findCanonicalGitRoot, findGitRoot, gitExe } from '../git.js'
import { hasPathDotSegment } from '../path.js'
import {
  CLAUDE_BASE,
  ENABLED_WORKTREE_CONFIG_KEY,
  type PorcelainWorktree,
  WORKTREE_UNREMOVABLE_REPARSE,
  type WorktreeBaseSource,
  type WorktreeHeadState,
  type WorktreeResumeSkipReason,
  gitWorktreeEnv,
} from './constantsAndState.js'
import {
  assertWorktreeCreatePathsNotSymlinked,
  isWorktreePathNetworkRelativeToCwd,
  isWorktreePathRemovable,
  worktreesDir,
} from './pathAndSymlinkSafety.js'

/** Official 2.1.335 (#20) & 2.1.354 (#30) `oo`/`io`/`so`: transient parallel worktree registration and git lock race retry. */
export const WORKTREE_REGISTRATION_RACE_MAX_ATTEMPTS = 6
export const WORKTREE_REGISTRATION_RACE_BASE_MS = 25
export const WORKTREE_REGISTRATION_RACE_RE =
  /^fatal: (?:failed to read '?[^\n]*[\\/]worktrees[\\/][^\\/\n]+[\\/](?:commondir|locked)'?|Invalid path '[^\n]*[\\/]worktrees(?:[\\/][^\\/\n]+)?'): /m

/**
 * Official 2.1.354 (#30): transient git lock / concurrent worktree removal
 * contention patterns when multiple agents finish and remove their worktrees
 * and branches at the same time.
 */
export const WORKTREE_CONCURRENT_LOCK_RE =
  /(?:Unable to create '[^\n]*\.lock': File exists|cannot lock ref '[^\n]+'|could not lock config file [^\n]+: File exists|failed to lock [^\n]+|reftable:.*lock|cannot delete branch '[^\n]+' used by worktree at|Another git process seems to be running)/i

/** Official 2.1.335 `Je(result)` (#20) & 2.1.354 (#30) */
export function isWorktreeRegistrationRaceError(result: {
  code: number | null
  stderr: string
}): boolean {
  return (
    result.code !== 0 &&
    (WORKTREE_REGISTRATION_RACE_RE.test(result.stderr) ||
      WORKTREE_CONCURRENT_LOCK_RE.test(result.stderr))
  )
}

const worktreeRepoMutationQueues = new Map<string, Promise<void>>()
const heldWorktreeRepoLocks = new AsyncLocalStorage<Set<string>>()

/**
 * Official 2.1.354 (#30): serialize in-process worktree removal / prune /
 * branch deletion mutations per repository so sibling agents finishing at the
 * exact same time do not race on git's `.git/worktrees` or ref locks and leave
 * worktrees or branches behind. Re-entrant calls on the same async chain pass
 * through without deadlocking.
 */
export async function withWorktreeRepoMutationLock<T>(
  gitRoot: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = resolve(gitRoot)
  const held = heldWorktreeRepoLocks.getStore()
  if (held?.has(key)) {
    return fn()
  }
  const prev = worktreeRepoMutationQueues.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>(r => {
    release = r
  })
  const tail = prev.catch(() => {}).then(() => gate)
  worktreeRepoMutationQueues.set(key, tail)
  await prev.catch(() => {})
  const nextHeld = new Set(held ?? [])
  nextHeld.add(key)
  try {
    return await heldWorktreeRepoLocks.run(nextHeld, fn)
  } finally {
    release()
    if (worktreeRepoMutationQueues.get(key) === tail) {
      worktreeRepoMutationQueues.delete(key)
    }
  }
}

function jitteredBackoffMs(attempt: number, baseMs: number): number {
  const raw = baseMs * 2 ** Math.max(0, attempt - 1)
  const jitter = 0.75 + Math.random() * 0.5
  return Math.max(1, Math.round(raw * jitter))
}

/**
 * Official 2.1.335 `ot(fn, shouldRetry)` (#20) — retry git operations up to
 * 4 attempts with jittered 25ms exponential backoff when a parallel agent is
 * concurrently creating/removing a sibling worktree registration.
 */
export async function retryOnWorktreeRegistrationRace<T>(
  fn: () => Promise<T>,
  shouldRetry: (result: T) => boolean,
  opts?: {
    maxAttempts?: number
    baseMs?: number
    sleepImpl?: (ms: number) => Promise<void>
  },
): Promise<T> {
  const maxAttempts =
    opts?.maxAttempts ?? WORKTREE_REGISTRATION_RACE_MAX_ATTEMPTS
  const baseMs = opts?.baseMs ?? WORKTREE_REGISTRATION_RACE_BASE_MS
  const sleepImpl =
    opts?.sleepImpl ??
    ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  for (let attempt = 1; ; attempt++) {
    const res = await fn()
    if (attempt >= maxAttempts || !shouldRetry(res)) {
      return res
    }
    logForDebugging(
      `[worktree] git met a registration that was changing (try ${attempt})`,
    )
    await sleepImpl(jitteredBackoffMs(attempt, baseMs))
  }
}

/** Official 2.1.336 (#141): bounded timeout for exit-dialog git inspection (10s). */
export const WORKTREE_EXIT_GIT_TIMEOUT_MS = 10_000

export type WorktreeExitStatusError = 'timed_out' | 'failed' | null

export type WorktreeExitInspection = {
  changes: string[]
  statusError: WorktreeExitStatusError
  commitCount: number | null
  nestedWorktrees: number
  downloadsCount: number | 'unknown'
}

export async function countNestedWorktreesInside(
  worktreePath: string,
): Promise<number> {
  try {
    const entries = await readdir(join(worktreePath, '.claude', 'worktrees'))
    return entries.length
  } catch (err) {
    if (isENOENT(err) || getErrnoCode(err) === 'ENOTDIR') return 0
    return 0
  }
}

export async function countConnectorDownloadsInside(
  worktreePath: string,
): Promise<number | 'unknown'> {
  try {
    const entries = await readdir(join(worktreePath, '.claude', 'downloads'))
    return entries.length
  } catch (err) {
    if (isENOENT(err) || getErrnoCode(err) === 'ENOTDIR') return 0
    return 'unknown'
  }
}

/**
 * Official 2.1.336 (#141): bounded exit-time git inspection so a slow or stuck
 * git process never hangs the exit dialog for up to 10 minutes.
 */
export async function inspectWorktreeExitState(
  worktreePath: string,
  originalHeadCommit?: string,
  opts?: {
    timeoutMs?: number
    execImpl?: typeof execFileNoThrowWithCwd
  },
): Promise<WorktreeExitInspection> {
  const timeoutMs = opts?.timeoutMs ?? WORKTREE_EXIT_GIT_TIMEOUT_MS
  const execImpl = opts?.execImpl ?? execFileNoThrowWithCwd
  const env = gitWorktreeEnv()

  const statusPromise = retryOnWorktreeRegistrationRace(
    () =>
      execImpl(gitExe(), ['status', '--porcelain', '-uall'], {
        cwd: worktreePath,
        timeout: timeoutMs,
        env,
      }),
    isWorktreeRegistrationRaceError,
  )

  const commitsPromise = originalHeadCommit
    ? retryOnWorktreeRegistrationRace(
        () =>
          execImpl(
            gitExe(),
            ['rev-list', '--count', `${originalHeadCommit}..HEAD`],
            {
              cwd: worktreePath,
              timeout: timeoutMs,
              env,
            },
          ),
        isWorktreeRegistrationRaceError,
      )
    : Promise.resolve(null)

  const [gitStatus, revList, nestedWorktrees, downloadsCount] =
    await Promise.all([
      statusPromise,
      commitsPromise,
      countNestedWorktreesInside(worktreePath),
      countConnectorDownloadsInside(worktreePath),
    ])

  let changes: string[] = []
  let statusError: WorktreeExitStatusError = null
  if (gitStatus.code === 0) {
    changes = gitStatus.stdout
      ? gitStatus.stdout.split('\n').filter(line => line.trim() !== '')
      : []
  } else if (
    gitStatus.timedOut ||
    /timed out|ETIMEDOUT/i.test(gitStatus.stderr) ||
    (gitStatus.error !== undefined &&
      /timed out|ETIMEDOUT/i.test(gitStatus.error))
  ) {
    statusError = 'timed_out'
  } else {
    statusError = 'failed'
  }

  let commitCount: number | null = null
  if (revList && revList.code === 0) {
    const parsed = Number.parseInt(revList.stdout.trim(), 10)
    commitCount = Number.isNaN(parsed) ? 0 : parsed
  }

  return {
    changes,
    statusError,
    commitCount,
    nestedWorktrees,
    downloadsCount,
  }
}

export type WorktreeExitLiveRecheckResult =
  | { keep: false }
  | {
      keep: true
      reason: 'new_work' | 'nested_worktrees' | 'downloads'
      message: string
      nestedWorktreesNow?: number
    }

/**
 * Official 2.1.335 `t8t` + `mYe` + `cYe` (#57): re-check live worktree state
 * right when Remove is chosen so files, commits, nested worktrees, or
 * connector downloads created while the exit dialog was open abort removal.
 */
export async function recheckWorktreeBeforeRemoval(
  worktreePath: string,
  snapshot: {
    changedFiles: number
    commits: number | null
    originalHeadCommit?: string
    nestedWorktrees?: number
    downloadsCount?: number | 'unknown'
    hookBased?: boolean
  },
  opts?: {
    timeoutMs?: number
    execImpl?: typeof execFileNoThrowWithCwd
  },
): Promise<WorktreeExitLiveRecheckResult> {
  const timeoutMs = opts?.timeoutMs ?? WORKTREE_EXIT_GIT_TIMEOUT_MS
  const execImpl = opts?.execImpl ?? execFileNoThrowWithCwd
  const env = gitWorktreeEnv()

  // 1. Check nested worktrees added while dialog was open (`mYe`).
  const prevNested = snapshot.nestedWorktrees ?? 0
  const nestedNow = await countNestedWorktreesInside(worktreePath)
  if (nestedNow > prevNested) {
    return {
      keep: true,
      reason: 'nested_worktrees',
      nestedWorktreesNow: nestedNow,
      message: `Worktree kept at ${worktreePath}: it now contains nested worktrees. Check them, then remove the worktree.`,
    }
  }

  // 2. Check connector downloads added while dialog was open (`cYe`).
  if (snapshot.downloadsCount !== 'unknown') {
    const prevDownloads = snapshot.downloadsCount ?? 0
    const downloadsNow = await countConnectorDownloadsInside(worktreePath)
    if (downloadsNow === 'unknown') {
      return {
        keep: true,
        reason: 'downloads',
        message: `Worktree kept at ${worktreePath}: Claude Code could not check its .claude/downloads folder, which may hold files saved from connectors. Check it, then remove the worktree.`,
      }
    }
    if (downloadsNow > prevDownloads) {
      return {
        keep: true,
        reason: 'downloads',
        message: `Worktree kept at ${worktreePath}: its .claude/downloads folder now holds files saved from connectors. Move them out, then remove the worktree.`,
      }
    }
  }

  // 3. For git-managed worktrees, re-check commits and uncommitted files (`t8t`).
  if (!snapshot.hookBased) {
    if (snapshot.commits === 0 && snapshot.originalHeadCommit) {
      const revList = await retryOnWorktreeRegistrationRace(
        () =>
          execImpl(
            gitExe(),
            ['rev-list', '--count', `${snapshot.originalHeadCommit}..HEAD`],
            { cwd: worktreePath, timeout: timeoutMs, env },
          ),
        isWorktreeRegistrationRaceError,
      )
      if (
        revList.code === 0 &&
        Number.parseInt(revList.stdout.trim(), 10) > 0
      ) {
        return {
          keep: true,
          reason: 'new_work',
          message: `Worktree kept at ${worktreePath}: it now holds new work. Check it, then remove the worktree.`,
        }
      }
    }
    if (snapshot.changedFiles === 0) {
      const gitStatus = await retryOnWorktreeRegistrationRace(
        () =>
          execImpl(gitExe(), ['status', '--porcelain', '-uall'], {
            cwd: worktreePath,
            timeout: timeoutMs,
            env,
          }),
        isWorktreeRegistrationRaceError,
      )
      if (gitStatus.code === 0 && gitStatus.stdout.trim() !== '') {
        return {
          keep: true,
          reason: 'new_work',
          message: `Worktree kept at ${worktreePath}: it now holds new work. Check it, then remove the worktree.`,
        }
      }
    }
  }

  return { keep: false }
}

/**
 * Official 2.1.207: sparse linked worktrees need extensions.worktreeConfig.
 * Ensure it is true in the main repo before sparse-checkout set.
 */
export async function ensureExtensionsWorktreeConfig(
  repoRoot: string,
): Promise<void> {
  const { stdout, code } = await execFileNoThrowWithCwd(
    gitExe(),
    ['config', '--local', '--get', 'extensions.worktreeConfig'],
    { cwd: repoRoot, env: gitWorktreeEnv() },
  )
  if (code === 0 && stdout.trim() === 'true') {
    return
  }
  await execFileNoThrowWithCwd(
    gitExe(),
    ['config', '--local', 'extensions.worktreeConfig', 'true'],
    { cwd: repoRoot, env: gitWorktreeEnv() },
  )
  // densable Ojr — Mne only restores when we marked that we enabled it.
  await execFileNoThrowWithCwd(
    gitExe(),
    ['config', '--local', ENABLED_WORKTREE_CONFIG_KEY, 'true'],
    { cwd: repoRoot, env: gitWorktreeEnv() },
  )
}

/**
 * Parse `git worktree list --porcelain` and decide whether any Claude linked
 * worktree remains after `removedWorktreePath` is gone.
 */
export function hasRemainingClaudeLinkedWorktrees(
  porcelainStdout: string,
  removedWorktreePath: string,
  claudeWorktreesMarker: string = join('.claude', 'worktrees'),
): boolean {
  const remaining = porcelainStdout
    .split('\n')
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length).trim())
    .filter(path => path.length > 0 && path !== removedWorktreePath)
  return remaining.some(path => path.includes(claudeWorktreesMarker))
}

/**
 * Official 2.1.207: classify a path as a Claude-managed linked worktree
 * under `<repo>/.claude/worktrees/…` of the current repository (or a nested
 * repo on first entry). Managed paths may be entered without an extra
 * confirmation; other paths require a safetyCheck ask.
 */
export async function classifyManagedClaudeWorktree(
  rawPath: string,
  cwd: string = getCwd(),
): Promise<{ managed: true; targetReal: string } | { managed: false }> {
  const targetAbs = resolve(cwd, rawPath)
  let targetReal: string
  try {
    await access(targetAbs, fsConstants.F_OK)
    targetReal = await realpath(targetAbs)
  } catch {
    return { managed: false }
  }

  const repoRoot = findCanonicalGitRoot(cwd) ?? findGitRoot(cwd)
  if (!repoRoot) {
    return { managed: false }
  }

  let managedRoot: string
  try {
    managedRoot = await realpath(join(repoRoot, '.claude', 'worktrees'))
  } catch {
    return { managed: false }
  }

  const prefix = managedRoot.endsWith(sep) ? managedRoot : managedRoot + sep
  if (targetReal === managedRoot || !targetReal.startsWith(prefix)) {
    return { managed: false }
  }

  // Confirm git sees it as a linked worktree of this repo.
  const { stdout, code } = await execFileNoThrowWithCwd(
    gitExe(),
    ['worktree', 'list', '--porcelain'],
    { cwd: repoRoot, env: gitWorktreeEnv() },
  )
  if (code !== 0) {
    return { managed: false }
  }
  const registered = stdout
    .split('\n')
    .filter(line => line.startsWith('worktree '))
    .map(line => line.slice('worktree '.length).trim())
  const isRegistered = registered.some(p => {
    try {
      // Compare realpaths loosely: list may already be real.
      return p === targetReal || resolve(p) === targetReal
    } catch {
      return p === targetReal
    }
  })
  if (!isRegistered) {
    return { managed: false }
  }

  return { managed: true, targetReal }
}

/**
 * densable EHt/CHt arm — readlink(worktree) EINVAL/ENOENT → unlink `.git`.
 * Used when M4 refuses `git worktree remove` on a create-fail leftover.
 */
export async function unlinkDanglingWorktreeGitPointer(
  worktreePath: string,
): Promise<void> {
  const dangling = await readlink(worktreePath).then(
    () => false,
    (error: unknown) => getErrnoCode(error) === 'EINVAL' || isENOENT(error),
  )
  if (dangling) {
    await unlink(join(worktreePath, '.git')).catch(() => {})
  }
}

const REFTABLE_ADMIN_FILE_RE =
  /^(?:tables\.list(?:\.lock)?|0x[0-9a-f]{12,16}-0x[0-9a-f]{12,16}-[0-9a-f]{8}\.(?:(?:ref|log)(?:\.lock)?|temp\.[A-Za-z0-9]{6}))$/

export async function resolveWorktreeAdminDir(
  worktreePath: string,
): Promise<string | null> {
  try {
    const content = (await readFile(join(worktreePath, '.git'), 'utf-8')).trim()
    if (!content.startsWith('gitdir:')) return null
    const raw = content.slice('gitdir:'.length).trim()
    return raw ? resolve(worktreePath, raw) : null
  } catch {
    return null
  }
}

/**
 * Clean up leftover `.git/worktrees/<entryId>/reftable/*` files and remove
 * the `<entryId>` directory if it is now empty after `git worktree remove`.
 * Matches official `jt` / `Pe` / `Bt` for reftable repositories.
 */
export async function cleanupWorktreeReftableAdminDir(
  adminDir: string,
  commonGitDir?: string | null,
): Promise<boolean> {
  try {
    const reftableDir = join(adminDir, 'reftable')
    const rtStat = await lstat(reftableDir).catch(() => null)
    if (!rtStat || !rtStat.isDirectory()) {
      return false
    }
    if (commonGitDir) {
      const commonRtStat = await lstat(join(commonGitDir, 'reftable')).catch(
        () => null,
      )
      if (
        commonRtStat &&
        commonRtStat.isDirectory() &&
        rtStat.dev === commonRtStat.dev &&
        rtStat.ino === commonRtStat.ino
      ) {
        return false
      }
    }
    const entries = await readdir(reftableDir).catch(() => null)
    if (entries) {
      for (const entry of entries) {
        if (REFTABLE_ADMIN_FILE_RE.test(entry)) {
          await unlink(join(reftableDir, entry)).catch(() => {})
        }
      }
    }
    await unlink(join(adminDir, 'refs', 'heads')).catch(() => {})
    await rmdir(reftableDir).catch(() => {})
    await rmdir(join(adminDir, 'refs')).catch(() => {})
    await rmdir(adminDir).catch(() => {})
    return true
  } catch {
    return false
  }
}

/**
 * #710 (SEA `@292838361`): Format an informative error when `git rev-parse`
 * cannot resolve a worktree base commit, explaining how the lookup ended and
 * likely causes (e.g. a repository without a commit yet).
 */
export function formatWorktreeBaseResolveError(params: {
  baseBranch: string
  source: WorktreeBaseSource
  code: number | null
  stdout: string
  stderr: string
}): string {
  const { baseBranch, source, code, stdout, stderr } = params
  if (code === null) {
    return `Failed to resolve base branch "${baseBranch}": git failed to start, or was stopped before it finished.`
  }
  const output = (stderr || stdout).trim()
  if (code === 1 && output.length > 0) {
    const prefix = `git rev-parse failed (git said ${output.slice(0, 180)}).`
    if (source === 'origin_default') {
      return `${prefix} The fetch from origin succeeded, so it may be that this repository has no such ref afterwards (for example a single-branch clone of another branch, or a bare clone without a fetch refspec).`
    }
    if (source === 'fetch_head') {
      return `${prefix} The fetch of the PR/MR succeeded, so it may be that FETCH_HEAD names no commit afterwards.`
    }
    return `${prefix} It may be that HEAD does not point to a commit (for example a new repository, or a branch without a commit yet).`
  }
  if (code === 1 && output.length === 0) {
    if (source === 'origin_default') {
      return `the fetch from origin succeeded, but git rev-parse found no such ref afterwards (for example in a single-branch clone of another branch, or a bare clone without a fetch refspec).`
    }
    if (source === 'fetch_head') {
      return `the fetch of the PR/MR succeeded, but git rev-parse returned no commit for FETCH_HEAD afterwards.`
    }
    return `git rev-parse found no commit for "${baseBranch}". It may be that HEAD does not point to a commit (for example a new repository, or a branch without a commit yet).`
  }
  return `git rev-parse failed (git said ${output.slice(0, 180) || 'nothing that can be shown here'}).`
}

/**
 * #711 (SEA `eDa` / `git_worktree_create_bare_layout_root`): Detect when
 * `repoRoot/.git` is a gitdir pointer to a bare repository (and not itself a
 * linked worktree) so creating a worktree at the bare-layout root gives an
 * explanatory error instead of an unrelated git error.
 */
export async function isBareRepositoryLayoutRoot(
  repoRoot: string,
): Promise<boolean> {
  const dotGitPath = join(repoRoot, '.git')
  try {
    const st = await lstat(dotGitPath)
    if (!st.isFile()) return false
  } catch {
    return false
  }
  const gitDir = await resolveGitDir(repoRoot)
  if (!gitDir) return false
  try {
    // Linked worktrees have a `commondir` file in their git admin dir;
    // a bare-layout root's `.git` file points directly to the bare repo.
    await stat(join(gitDir, 'commondir'))
    return false
  } catch {
    // no commondir — check whether git considers this a bare repository
  }
  const { code, stdout } = await execFileNoThrowWithCwd(
    gitExe(),
    ['rev-parse', '--is-bare-repository'],
    { cwd: repoRoot, env: gitWorktreeEnv() },
  )
  return code === 0 && stdout.trim() === 'true'
}

/**
 * densable `DXi` foreign-repo guard (2.1.216 #9):
 * When resuming an existing worktree dir, compare the parent of its
 * `gitdir:` pointer against `<repoGitDir>/worktrees` by **dev+ino**
 * (not string path). A leftover directory from another project's
 * worktree with the same slug must not be silently resumed.
 *
 * densable gold:
 *   me("git_worktree_create","git_worktree_resume_foreign_repo")
 *   "The worktree directory at ${n} belongs to a different repository
 *    (registered under ${dirname(gitdir)}, expected under ${S}).
 *    Remove that directory or choose a different worktree name."
 */
export async function assertWorktreeNotForeignRepo(
  repoRoot: string,
  worktreePath: string,
): Promise<void> {
  const worktreeGitDir = await readWorktreeGitDir(worktreePath)
  const repoGitDir = await resolveGitDir(repoRoot)
  if (!worktreeGitDir || !repoGitDir) {
    return
  }
  const expectedWorktreesDir = join(repoGitDir, 'worktrees')
  const registeredParent = dirname(worktreeGitDir)
  let registeredStat: Awaited<ReturnType<typeof stat>> | null
  let expectedStat: Awaited<ReturnType<typeof stat>> | 'enoent' | null
  try {
    ;[registeredStat, expectedStat] = await Promise.all([
      stat(registeredParent).catch(() => null),
      stat(expectedWorktreesDir).catch(err =>
        isENOENT(err) ? ('enoent' as const) : null,
      ),
    ])
  } catch {
    return
  }
  // densable: both stats present and (expected enoent OR dev/ino mismatch) → foreign
  if (
    registeredStat !== null &&
    expectedStat !== null &&
    (expectedStat === 'enoent' ||
      registeredStat.dev !== expectedStat.dev ||
      registeredStat.ino !== expectedStat.ino)
  ) {
    logEvent('git_worktree_resume_foreign_repo', {})
    throw new Error(
      `The worktree directory at ${worktreePath} belongs to a different repository (registered under ${registeredParent}, expected under ${expectedWorktreesDir}). Remove that directory or choose a different worktree name.`,
    )
  }
}

export function formatWorktreeResumeSkipNotice(
  name: string,
  reason: WorktreeResumeSkipReason,
): string {
  const why =
    reason === 'sandbox_confines_writes'
      ? 'moving it to the current base would run outside the Bash sandbox, which is restricting file writes'
      : reason === 'sandbox_set_for_checkout'
        ? "the worktree's or the repository's own settings files enable the Bash sandbox (or could not be read), and moving it to the current base would run outside that sandbox"
        : 'git could write outside this repository through an entry in its git folder'
  const suffix =
    reason === 'ref_target_not_plain'
      ? 'a different worktree name may be refused for the same reason, and that refusal names the entry'
      : 'a different worktree name gives a fresh one from the current base'
  return `Resumed worktree "${name}" on its earlier base instead of updating it, because ${why}; ${suffix}.`
}

/**
 * Verify that git's ref file (and every intermediate component inside `gitDir`)
 * is either absent or a plain regular file / real directory — never a symlink,
 * FIFO, socket, or device (`ref_target_not_plain`).
 */
/**
 * 2.1.323 #2196 (SEA `CTt` / `iTt` @292824265):
 * Verify that `.git` and every directory / file touched during worktree
 * creation is either absent or a plain non-symlink directory / plain regular
 * single-link file (`nlink === 1`) — refusing checkouts whose `.git` folders
 * are links or hold hard links, such as `git-new-workdir` layouts and
 * `cp -al` copies.
 */
async function checkPlainDirChain(
  baseDir: string,
  segments: readonly string[],
): Promise<string | null> {
  let cur = baseDir
  for (const seg of segments) {
    if (!seg) continue
    cur = join(cur, seg)
    try {
      const st = await lstat(cur)
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return cur
      }
    } catch (e: unknown) {
      if (isENOENT(e)) return null
      return cur
    }
  }
  return null
}

async function checkPlainSingleLinkFile(
  filePath: string,
  opts?: { rejectRefOrSlashContent?: boolean },
): Promise<string | null> {
  try {
    const st = await lstat(filePath)
    if (st.isSymbolicLink() || !st.isFile() || Number(st.nlink) > 1) {
      return filePath
    }
    if (opts?.rejectRefOrSlashContent) {
      const raw = await readFile(filePath, { encoding: 'utf8' })
      if (raw.startsWith('ref:') || /[\\/]/.test(raw)) {
        return filePath
      }
    }
    return null
  } catch (e: unknown) {
    if (isENOENT(e)) return null
    return filePath
  }
}

export async function assertGitRefTargetPlain(
  gitDir: string,
  branchName: string,
  opts?: { repoRoot?: string; checkoutGitDir?: string },
): Promise<
  { ok: true } | { ok: false; reason: 'ref_target_not_plain'; entry: string }
> {
  // 2.1.323 #2196: Check `.git` in repoRoot itself (refuse symlinked `.git` folder/file)
  if (opts?.repoRoot) {
    const dotGitPath = join(opts.repoRoot, '.git')
    try {
      const dotGitStat = await lstat(dotGitPath)
      if (
        dotGitStat.isSymbolicLink() ||
        (!dotGitStat.isDirectory() &&
          (!dotGitStat.isFile() || Number(dotGitStat.nlink) > 1))
      ) {
        return { ok: false, reason: 'ref_target_not_plain', entry: dotGitPath }
      }
    } catch (e: unknown) {
      if (!isENOENT(e)) {
        return { ok: false, reason: 'ref_target_not_plain', entry: dotGitPath }
      }
    }
  }

  // Check gitDir / checkoutGitDir themselves are plain non-symlink directories
  for (const dir of [gitDir, opts?.checkoutGitDir]) {
    if (!dir) continue
    try {
      const dirStat = await lstat(dir)
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        return { ok: false, reason: 'ref_target_not_plain', entry: dir }
      }
    } catch (e: unknown) {
      if (!isENOENT(e)) {
        return { ok: false, reason: 'ref_target_not_plain', entry: dir }
      }
    }
  }

  const branchParts = branchName.split('/').filter(Boolean)
  const localGitDir = opts?.checkoutGitDir ?? gitDir

  // #1780 + #2196: Detect reftable backend (`<gitDir>/reftable`). In reftable
  // repos `.git/refs/heads` is a plain placeholder file rather than a directory.
  const reftableDir = join(gitDir, 'reftable')
  let isReftable = false
  try {
    const rtStat = await lstat(reftableDir)
    if (rtStat.isSymbolicLink() || !rtStat.isDirectory()) {
      return { ok: false, reason: 'ref_target_not_plain', entry: reftableDir }
    }
    isReftable = true
  } catch (e: unknown) {
    if (!isENOENT(e)) {
      return { ok: false, reason: 'ref_target_not_plain', entry: reftableDir }
    }
  }

  // Verify worktrees/ and logs/ directories (catching git-new-workdir symlinks)
  const commonDirChains: Array<[string, string[]]> = [
    [gitDir, ['worktrees']],
    [gitDir, ['logs', 'refs', 'heads', ...branchParts.slice(0, -1)]],
    [localGitDir, ['logs']],
  ]
  if (!isReftable) {
    commonDirChains.push([
      gitDir,
      ['refs', 'heads', ...branchParts.slice(0, -1)],
    ])
  }
  for (const [base, chain] of commonDirChains) {
    const badDir = await checkPlainDirChain(base, chain)
    if (badDir !== null) {
      return { ok: false, reason: 'ref_target_not_plain', entry: badDir }
    }
  }

  // Check fixed files for symlinks and hard links (cp -al)
  const plainFiles: Array<[string, boolean]> = [
    [join(localGitDir, 'HEAD'), false],
    [join(localGitDir, 'logs', 'HEAD'), false],
    [join(gitDir, 'packed-refs'), false],
    [join(gitDir, 'refs', 'stash'), true],
    [join(gitDir, 'logs', 'refs', 'stash'), false],
  ]
  if (isReftable) {
    plainFiles.push([join(gitDir, 'reftable', 'tables.list'), true])
  } else if (branchParts.length > 0) {
    plainFiles.push([join(gitDir, 'refs', 'heads', ...branchParts), true])
    plainFiles.push([
      join(gitDir, 'logs', 'refs', 'heads', ...branchParts),
      false,
    ])
  }
  for (const [filePath, rejectRefOrSlashContent] of plainFiles) {
    const badFile = await checkPlainSingleLinkFile(filePath, {
      rejectRefOrSlashContent,
    })
    if (badFile !== null) {
      return { ok: false, reason: 'ref_target_not_plain', entry: badFile }
    }
  }
  return { ok: true }
}

export async function resolveCommonGitDirForRefCheck(
  repoRoot: string,
): Promise<string | null> {
  const res = await execFileNoThrowWithCwd(
    gitExe(),
    ['rev-parse', '--git-common-dir'],
    { cwd: repoRoot, env: gitWorktreeEnv() },
  )
  const raw = res.stdout.trim()
  if (res.code === 0 && raw) {
    return resolve(repoRoot, raw)
  }
  return join(repoRoot, '.git')
}

export async function checkoutSettingsEnableSandbox(
  checkoutDirs: readonly string[],
): Promise<boolean> {
  for (const dir of checkoutDirs) {
    for (const rel of [
      join('.claude', 'settings.json'),
      join('.claude', 'settings.local.json'),
    ]) {
      const p = join(dir, rel)
      try {
        const raw = await readFile(p, 'utf-8')
        const parsed = JSON.parse(raw) as {
          sandbox?: { enabled?: boolean }
        }
        if (parsed?.sandbox?.enabled === true) return true
      } catch (e: unknown) {
        if (!isENOENT(e)) {
          // Unreadable settings file in checkout: fail closed (#1780)
          return true
        }
      }
    }
  }
  return false
}

/**
 * densable Ajr @216896631 — `git branch -D --end-of-options`.
 * emr: `{logSuccess:true}`. W7: `{errorLabel}` only (no success log).
 */
export async function deleteWorktreeBranch(
  cwd: string,
  branch: string,
  opts?: { logSuccess?: boolean; errorLabel?: string },
): Promise<boolean> {
  return withWorktreeRepoMutationLock(cwd, async () => {
    const { code, stderr } = await retryOnWorktreeRegistrationRace(
      () =>
        execFileNoThrowWithCwd(
          gitExe(),
          ['branch', '-D', '--end-of-options', branch],
          { cwd, env: gitWorktreeEnv({ LC_ALL: 'C' }) },
        ),
      isWorktreeRegistrationRaceError,
    )
    if (code !== 0) {
      logForDebugging(
        `${opts?.errorLabel ?? 'Could not delete worktree branch'}: ${stderr}`,
        { level: 'error' },
      )
      return false
    }
    if (opts?.logSuccess) {
      logForDebugging(`Deleted worktree branch: ${branch}`)
    }
    return true
  })
}

/**
 * densable si / Ea @206556923 — git root still has `.git` (cache heal on ENOENT).
 * Returns the root string or null (official `===null` test).
 */
export async function resolveGitRootIfPresent(
  path: string,
): Promise<string | null> {
  const root = findGitRoot(path)
  if (root === null) return null
  try {
    await lstat(join(root, '.git'))
    return root
  } catch (error) {
    if (!isENOENT(error) && getErrnoCode(error) !== 'ENOTDIR') return root
    findGitRoot.cache.delete(path)
    return findGitRoot(path)
  }
}

/**
 * densable si / cjr — git root still has a `.git` (cache heal on ENOENT).
 */
export async function stillResolvesToRepository(
  path: string,
): Promise<boolean> {
  return (await resolveGitRootIfPresent(path)) !== null
}

/**
 * densable Kb(yt(), path, {surfaceNetworkRaw, anchor}). Dynamic import
 * avoids worktree ↔ bgIsolationContainment load cycle.
 */
export async function resolveWorktreeAncestry(
  path: string,
  cwd: string,
): Promise<string | undefined> {
  const { eq, getEqFs } = await import('../bgIsolationContainment.js')
  return eq(getEqFs(), path, { surfaceNetworkRaw: true, anchor: cwd })
}

/**
 * densable Rjr @216895771 — `rev-parse --show-toplevel` is not this
 * worktree (or a Windows case-fold of it). W7 then treats porcelain as
 * not this tree's dirt. LMs treats the same case as gitError.
 */
export async function isWorktreeToplevelElsewhere(
  worktreePath: string,
): Promise<boolean> {
  const top = await execFileNoThrowWithCwd(
    gitExe(),
    ['rev-parse', '--show-toplevel'],
    { cwd: worktreePath, env: gitWorktreeEnv({ LC_ALL: 'C' }) },
  )
  const toplevel = top.stdout.trim()
  if (top.code !== 0 || !toplevel) return false
  const topReal = resolve(await realpath(toplevel).catch(() => toplevel))
  const hereReal = resolve(
    await realpath(worktreePath).catch(() => worktreePath),
  )
  if (topReal === hereReal) return false
  return process.platform === 'win32'
    ? topReal.toLowerCase() !== hereReal.toLowerCase()
    : true
}

/** densable mH — `git worktree list --porcelain`. */
export async function listPorcelainWorktrees(
  gitRoot: string,
): Promise<PorcelainWorktree[]> {
  const { code, stdout, stderr } = await retryOnWorktreeRegistrationRace(
    () =>
      execFileNoThrowWithCwd(gitExe(), ['worktree', 'list', '--porcelain'], {
        cwd: gitRoot,
        timeout: 10_000,
        env: gitWorktreeEnv(),
      }),
    isWorktreeRegistrationRaceError,
  )
  if (code !== 0) {
    throw new Error(
      `\`git -C ${gitRoot} worktree list\` failed: ${stderr.trim() || `exit ${code}`}`,
    )
  }
  const rows: PorcelainWorktree[] = []
  let current: PorcelainWorktree | null = null
  for (const line of stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) rows.push(current)
      current = { worktreePath: line.slice('worktree '.length) }
    } else if (current && (line === 'locked' || line.startsWith('locked '))) {
      current.lockReason = line.slice('locked'.length).trim()
    }
  }
  if (current) rows.push(current)
  return rows
}

/**
 * densable Dne — porcelain lockReason for this worktree path (realpath).
 */
export async function porcelainLockReason(
  worktreePath: string,
  gitRoot: string,
): Promise<string | undefined> {
  const realWorktree = await realpath(worktreePath).catch(() => worktreePath)
  for (const row of await listPorcelainWorktrees(gitRoot)) {
    const realRow = await realpath(row.worktreePath).catch(
      () => row.worktreePath,
    )
    if (realWorktree === realRow) return row.lockReason
  }
  return undefined
}

/** densable ljr — object id written by vjr (rev-parse SHA). */
function isWorktreeBaselineSha(value: string): boolean {
  return /^[0-9a-f]{12,64}$/.test(value)
}

/**
 * densable Cwe — per-worktree gitdir from `<worktree>/.git` pointer.
 * Official refusals before resolve: symlink `.git` (OHt), network-relative
 * gitdir (MXe), and dot-segment in the raw pointer (DHt). Local OGr
 * `readWorktreeGitDir` is the resolve-only half — do not call it alone here.
 */
export async function resolveWorktreeGitAdminDir(
  worktreePath: string,
): Promise<string | null> {
  try {
    const pointerPath = join(worktreePath, '.git')
    if ((await lstat(pointerPath)).isSymbolicLink()) {
      return null
    }
    const ptr = (await readFile(pointerPath, 'utf-8')).trim()
    if (!ptr.startsWith('gitdir:')) {
      return null
    }
    const raw = ptr.slice('gitdir:'.length).trim()
    if (isWorktreePathNetworkRelativeToCwd(raw, worktreePath)) {
      return null
    }
    if (hasPathDotSegment(raw)) {
      return null
    }
    return resolve(worktreePath, raw)
  } catch {
    return null
  }
}

/**
 * densable vjr — write CLAUDE_BASE into the worktree git admin dir.
 */
export async function writeWorktreeBaseline(
  worktreePath: string,
  headCommit: string,
): Promise<void> {
  const gitDir = await resolveWorktreeGitAdminDir(worktreePath)
  if (!gitDir) {
    logForDebugging(
      `[worktree] cannot write baseline: gitdir unresolvable for ${worktreePath}`,
    )
    return
  }
  try {
    await writeFile(join(gitDir, CLAUDE_BASE), headCommit, 'utf-8')
  } catch (error) {
    logForDebugging(
      `[worktree] failed to write baseline to ${gitDir}: ${errorMessage(error)}`,
    )
  }
}

/**
 * densable jHt — read CLAUDE_BASE; null if missing or not an object id.
 */
export async function readWorktreeBaseline(
  worktreePath: string,
): Promise<string | null> {
  const gitDir = await resolveWorktreeGitAdminDir(worktreePath)
  if (!gitDir) {
    return null
  }
  try {
    const value = (await readFile(join(gitDir, CLAUDE_BASE), 'utf-8')).trim()
    return isWorktreeBaselineSha(value) ? value : null
  } catch {
    return null
  }
}

/**
 * densable GHt / mGe — origin HEAD ref, else first of origin/main|master
 * that exists.
 */
export async function resolveOriginHeadRef(
  gitRoot: string,
): Promise<string | null> {
  const symbolic = await execFileNoThrowWithCwd(
    gitExe(),
    ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'],
    { cwd: gitRoot, env: gitWorktreeEnv() },
  )
  const symRef = symbolic.stdout.trim()
  if (symbolic.code === 0 && symRef && isSafeRefName(symRef)) {
    return symRef
  }
  for (const ref of ['origin/main', 'origin/master']) {
    const verified = await execFileNoThrowWithCwd(
      gitExe(),
      ['rev-parse', '--verify', '-q', '--end-of-options', ref],
      { cwd: gitRoot, env: gitWorktreeEnv() },
    )
    if (verified.code === 0) return ref
  }
  return null
}

/**
 * densable $jr — upstream track is `gone` and no unique cherry commits vs origin.
 */
export async function isUpstreamGoneWithNoUniqueCommits(
  worktreePath: string,
  originHeadRef: string,
): Promise<boolean> {
  if (!isSafeRefName(originHeadRef)) return false
  const head = await execFileNoThrowWithCwd(
    gitExe(),
    ['symbolic-ref', '-q', 'HEAD'],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  const ref = head.stdout.trim()
  if (
    head.code !== 0 ||
    !ref ||
    !ref.startsWith('refs/') ||
    !isSafeRefName(ref)
  ) {
    return false
  }
  const track = await execFileNoThrowWithCwd(
    gitExe(),
    ['for-each-ref', '--format=%(upstream:track,nobracket)', '--', ref],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  if (track.code !== 0 || track.stdout.trim() !== 'gone') return false
  const cherry = await execFileNoThrowWithCwd(
    gitExe(),
    [
      'rev-list',
      '--cherry-pick',
      '--right-only',
      '--no-merges',
      '--max-count=1',
      '--end-of-options',
      `${originHeadRef}...HEAD`,
      '--',
    ],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  return cherry.code === 0 && cherry.stdout.trim().length === 0
}

/**
 * densable P0n @186369915 sha=87c14d737c9dcf6e — local default branch of
 * the primary checkout, only when this is a linked worktree and that
 * checkout is on `refs/heads/{origin default}` (e.g. local `main`).
 */
async function resolvePrimaryCheckoutVouchRef(
  worktreePath: string,
  originHeadRef: string | null,
): Promise<string | null> {
  if (!originHeadRef?.startsWith('origin/')) return null
  const localDefault = `refs/heads/${originHeadRef.slice('origin/'.length)}`
  const parsed = await execFileNoThrowWithCwd(
    gitExe(),
    [
      'rev-parse',
      '--git-dir',
      '--git-common-dir',
      '--symbolic-full-name',
      'HEAD',
    ],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  const lines = parsed.stdout.trim().split('\n')
  const [gitDir, commonDir, headName] = lines
  if (
    parsed.code !== 0 ||
    lines.length !== 3 ||
    !gitDir ||
    !commonDir ||
    !headName ||
    lines.some(line => line.startsWith('-')) ||
    (headName !== 'HEAD' && !headName.startsWith('refs/heads/')) ||
    resolve(worktreePath, gitDir) === resolve(worktreePath, commonDir)
  ) {
    return null
  }
  const [bare, mainHead] = await Promise.all([
    execFileNoThrowWithCwd(
      gitExe(),
      ['config', '--bool', '--get', 'core.bare'],
      { cwd: worktreePath, env: gitWorktreeEnv() },
    ),
    execFileNoThrowWithCwd(
      gitExe(),
      [
        'rev-parse',
        '--verify',
        '-q',
        '--symbolic-full-name',
        'main-worktree/HEAD',
      ],
      { cwd: worktreePath, env: gitWorktreeEnv() },
    ),
  ])
  const primary = mainHead.stdout.trim()
  if (
    bare.code !== 0 ||
    bare.stdout.trim() !== 'false' ||
    mainHead.code !== 0 ||
    primary !== localDefault ||
    primary === headName
  ) {
    return null
  }
  return primary
}

/**
 * densable UMs / b1t @186369395 sha=a6321b76b8763900 — no unique commits,
 * primary-checkout voucher (P0n), HEAD===CLAUDE_BASE, or `$jr`.
 */
export async function isJobWorktreeFullyUpstream(
  worktreePath: string,
  originHeadRef: string | null,
  opts: { primaryCheckoutVouches: boolean },
): Promise<boolean> {
  const remotesOnly = [
    'rev-list',
    '--max-count=1',
    'HEAD',
    '--not',
    '--remotes',
  ]
  const unique = await execFileNoThrowWithCwd(
    gitExe(),
    [...remotesOnly, '--'],
    {
      cwd: worktreePath,
      env: gitWorktreeEnv(),
    },
  )
  if (unique.code !== 0) return false
  if (unique.stdout.trim().length === 0) return true
  if (opts.primaryCheckoutVouches) {
    const vouch = await resolvePrimaryCheckoutVouchRef(
      worktreePath,
      originHeadRef,
    )
    if (vouch) {
      const againstDefault = await execFileNoThrowWithCwd(
        gitExe(),
        [...remotesOnly, vouch, '--'],
        { cwd: worktreePath, env: gitWorktreeEnv() },
      )
      if (againstDefault.code === 0 && !againstDefault.stdout.trim()) {
        return true
      }
    }
  }
  const [head, baseline] = await Promise.all([
    execFileNoThrowWithCwd(gitExe(), ['rev-parse', 'HEAD'], {
      cwd: worktreePath,
      env: gitWorktreeEnv(),
    }),
    readWorktreeBaseline(worktreePath),
  ])
  if (head.code === 0 && baseline !== null && head.stdout.trim() === baseline) {
    return true
  }
  return (
    originHeadRef !== null &&
    (await isUpstreamGoneWithNoUniqueCommits(worktreePath, originHeadRef))
  )
}

/** densable Ljr — clean porcelain, then UMs. */
export async function isJobWorktreeSafeToReap(
  worktreePath: string,
  originHeadRef: string | null,
): Promise<boolean> {
  const status = await execFileNoThrowWithCwd(
    gitExe(),
    ['--no-optional-locks', 'status', '--porcelain'],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  if (status.code !== 0 || status.stdout.trim().length > 0) {
    return false
  }
  return isJobWorktreeFullyUpstream(worktreePath, originHeadRef, {
    primaryCheckoutVouches: false,
  })
}

/**
 * Check whether a worktree has uncommitted changes or new commits since creation.
 * Returns true if there are uncommitted changes (dirty working tree), if commits
 * were made on the worktree branch since `headCommit`, or if git commands fail
 * — callers use this to decide whether to remove a worktree, so fail-closed.
 */
export async function hasWorktreeChanges(
  worktreePath: string,
  headCommit: string,
): Promise<boolean> {
  const { code: statusCode, stdout: statusOutput } =
    await execFileNoThrowWithCwd(gitExe(), ['status', '--porcelain'], {
      cwd: worktreePath,
      env: gitWorktreeEnv(),
    })
  if (statusCode !== 0) {
    return true
  }
  if (statusOutput.trim().length > 0) {
    return true
  }

  if (!isSafeRefName(headCommit)) {
    return true
  }
  const { code: revListCode, stdout: revListOutput } =
    await execFileNoThrowWithCwd(
      gitExe(),
      ['rev-list', '--count', '--end-of-options', `${headCommit}..HEAD`, '--'],
      { cwd: worktreePath, env: gitWorktreeEnv() },
    )
  if (revListCode !== 0) {
    return true
  }
  if (parseInt(revListOutput.trim(), 10) > 0) {
    return true
  }

  return false
}

/**
 * 2.1.302 #916 (SEA Fys): Self-heal an orphaned worktree directory whose `.git`
 * file points to a nonexistent admin directory (so git 2.56+ won't refuse
 * creating or resuming the worktree), unless it belongs to another repo, has
 * local/untracked working-tree files, fails symlink/containment guards, or has
 * unpushed/unmerged commits.
 */
export async function healOrphanedWorktreeDir(
  repoRoot: string,
  worktreePath: string,
  worktreeBranch: string,
): Promise<boolean> {
  // Reject symlinks on .claude / .claude/worktrees / worktreePath first.
  await assertWorktreeCreatePathsNotSymlinked(repoRoot, worktreePath)

  // Verify worktreePath is a real directory strictly inside <repoRoot>/.claude/worktrees.
  let wtStat: Awaited<ReturnType<typeof lstat>>
  try {
    wtStat = await lstat(worktreePath)
  } catch {
    return false
  }
  if (wtStat.isSymbolicLink() || !wtStat.isDirectory()) {
    return false
  }

  // Use resolveWorktreeGitAdminDir (refuses symlink `.git`, network gitdir, dot segments).
  const worktreeGitDir = await resolveWorktreeGitAdminDir(worktreePath)
  if (!worktreeGitDir) return false

  let missingAdminDir = false
  try {
    await readdir(worktreeGitDir)
  } catch (err) {
    missingAdminDir = isENOENT(err)
  }
  if (!missingAdminDir) return false

  // Verify containment of worktreePath under realpath(repoRoot)/.claude/worktrees.
  const [realRepoRoot, realWtPath] = await Promise.all([
    realpath(repoRoot).catch(() => null),
    realpath(worktreePath).catch(() => null),
  ])
  const expectedWtRoot = realRepoRoot ? worktreesDir(realRepoRoot) : null
  const wtPrefix = expectedWtRoot
    ? expectedWtRoot.endsWith(sep)
      ? expectedWtRoot
      : expectedWtRoot + sep
    : null
  if (!realWtPath || !wtPrefix || !realWtPath.startsWith(wtPrefix)) {
    throw new Error(
      `Orphaned worktree dir at ${worktreePath} failed repository containment verification — refusing to self-heal.`,
    )
  }

  const repoGitDir = await resolveGitDir(repoRoot)
  if (repoGitDir) {
    const pointerParent = dirname(worktreeGitDir)
    const expectedWorktreesDir = join(repoGitDir, 'worktrees')
    const resolvedExpected = await realpath(repoGitDir)
      .then(p => join(p, 'worktrees'))
      .catch(() => null)
    if (
      pointerParent !== expectedWorktreesDir &&
      pointerParent !== resolvedExpected
    ) {
      throw new Error(
        `The folder ${worktreePath} is a leftover worktree whose .git file points to another location, so it was left as is. Remove it if it has no work to keep, or choose a different worktree name.`,
      )
    }
  }

  // Without a git admin dir/index we cannot verify working-tree dirtiness;
  // refuse to delete any orphaned directory that contains files besides `.git`.
  const dirEntries = await readdir(worktreePath).catch(() => null)
  if (dirEntries === null) {
    throw new Error(
      `Orphaned worktree dir at ${worktreePath} could not be inspected — refusing to self-heal.`,
    )
  }
  const nonGitEntries = dirEntries.filter(entry => entry !== '.git')
  if (nonGitEntries.length > 0) {
    throw new Error(
      `Orphaned worktree dir at ${worktreePath} still contains ${nonGitEntries.length} file(s)/folder(s) that cannot be verified against a missing git admin dir — refusing to self-heal. Remove ${worktreePath} manually if it has no work to keep.`,
    )
  }

  if (!isSafeRefName(worktreeBranch)) {
    throw new Error(
      `Orphaned worktree dir at ${worktreePath} has unsafe branch name "${worktreeBranch}" — refusing to self-heal.`,
    )
  }

  const remoteRes = await execFileNoThrowWithCwd(gitExe(), ['remote'], {
    cwd: repoRoot,
    env: gitWorktreeEnv(),
  })
  if (remoteRes.code !== 0) {
    throw new Error(
      `Orphaned worktree dir at ${worktreePath} but \`git remote\` failed (${remoteRes.stderr.trim() || 'nothing'}) — refusing to self-heal. Remove ${worktreePath} manually if it has no work to keep.`,
    )
  }

  const revParseRes = await execFileNoThrowWithCwd(
    gitExe(),
    ['rev-parse', '--verify', '--quiet', '--end-of-options', worktreeBranch],
    { cwd: repoRoot, env: gitWorktreeEnv() },
  )
  if (revParseRes.code !== 0 && revParseRes.stderr.trim().length > 0) {
    throw new Error(
      `Orphaned worktree dir at ${worktreePath} but rev-parse on ${worktreeBranch} failed (${revParseRes.stderr.trim() || 'nothing'}) — refusing to self-heal. Remove ${worktreePath} manually if it has no work to keep.`,
    )
  }

  if (revParseRes.code === 0) {
    const hasRemotes = remoteRes.stdout.trim().length > 0
    if (hasRemotes) {
      const unpushedRes = await execFileNoThrowWithCwd(
        gitExe(),
        [
          'rev-list',
          '--max-count=1',
          '--not',
          '--remotes',
          '--not',
          '--end-of-options',
          worktreeBranch,
          '--',
        ],
        { cwd: repoRoot, env: gitWorktreeEnv() },
      )
      if (unpushedRes.code !== 0) {
        throw new Error(
          `Orphaned worktree dir at ${worktreePath} but rev-list on ${worktreeBranch} failed (${unpushedRes.stderr.trim() || 'nothing'}) — refusing to self-heal. Remove ${worktreePath} manually if it has no work to keep.`,
        )
      }
      if (unpushedRes.stdout.trim().length > 0) {
        throw new Error(
          `Orphaned worktree dir at ${worktreePath} but branch ${worktreeBranch} has unpushed commits — refusing to self-heal. Push or delete the branch, then retry.`,
        )
      }
    } else {
      // Local-only repo (no remotes): verify branch has no commits unique
      // from HEAD so self-heal + `worktree add -B` cannot destroy local work.
      const unmergedRes = await execFileNoThrowWithCwd(
        gitExe(),
        [
          'rev-list',
          '--max-count=1',
          '--not',
          'HEAD',
          '--not',
          '--end-of-options',
          worktreeBranch,
          '--',
        ],
        { cwd: repoRoot, env: gitWorktreeEnv() },
      )
      if (unmergedRes.code !== 0 || unmergedRes.stdout.trim().length > 0) {
        throw new Error(
          `Orphaned worktree dir at ${worktreePath} in a local-only repository and branch ${worktreeBranch} has unmerged local commits — refusing to self-heal. Merge or delete the branch, then retry.`,
        )
      }
    }
  }

  if (!(await isWorktreePathRemovable(worktreePath))) {
    throw new Error(
      `Orphaned worktree dir at ${worktreePath} refused removal: ${WORKTREE_UNREMOVABLE_REPARSE}`,
    )
  }

  await rm(worktreePath, { recursive: true, force: true })
  logForDebugging(
    `[worktree] removed orphaned worktree directory at ${worktreePath}`,
  )
  return true
}

/**
 * 2.1.304 #987 (SEA qys / $rn): Inspects whether a worktree's HEAD is on its
 * own branch, another branch, or detached, and counts commits relative to
 * `originalHeadCommit` so exit cleanup does not silently drop detached or
 * switched-branch commits.
 */
export async function inspectWorktreeHeadState(params: {
  worktreePath: string
  worktreeBranch: string
  originalHeadCommit?: string
}): Promise<WorktreeHeadState> {
  const { worktreePath, worktreeBranch, originalHeadCommit } = params
  const symRes = await execFileNoThrowWithCwd(
    gitExe(),
    ['symbolic-ref', '--quiet', 'HEAD'],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  const rawSym = symRes.stdout.trim()
  const checkedOutBranch =
    symRes.code === 0 && rawSym.startsWith('refs/heads/')
      ? rawSym.slice('refs/heads/'.length)
      : undefined
  const isDetached =
    symRes.code === 1 &&
    symRes.stdout.trim() === '' &&
    symRes.stderr.trim() === ''

  if (checkedOutBranch === undefined && !isDetached) {
    return { head: 'unreadable', commits: null }
  }
  if (
    checkedOutBranch !== undefined &&
    checkedOutBranch !== worktreeBranch &&
    checkedOutBranch.toLowerCase() === worktreeBranch.toLowerCase()
  ) {
    return { head: 'like_its_branch', commits: null }
  }

  const countAgainstOriginal = async (
    refs: string[],
  ): Promise<number | null> => {
    if (!originalHeadCommit || !isSafeRefName(originalHeadCommit)) return null
    if (refs.some(r => !isSafeRefName(r))) return null
    const res = await execFileNoThrowWithCwd(
      gitExe(),
      [
        'rev-list',
        '--count',
        '--end-of-options',
        ...refs,
        `^${originalHeadCommit}`,
        '--',
      ],
      { cwd: worktreePath, env: gitWorktreeEnv() },
    )
    if (res.code !== 0) return null
    const n = parseInt(res.stdout.trim(), 10)
    return Number.isNaN(n) ? null : n
  }

  if (checkedOutBranch === worktreeBranch) {
    return {
      head: 'its_branch',
      commits: await countAgainstOriginal([worktreeBranch]),
    }
  }
  if (checkedOutBranch !== undefined) {
    return {
      head: 'another_branch',
      branch: checkedOutBranch,
      commits: await countAgainstOriginal([
        `refs/heads/${checkedOutBranch}`,
        worktreeBranch,
      ]),
    }
  }
  return {
    head: 'detached',
    commits: await countAgainstOriginal([worktreeBranch, 'HEAD']),
  }
}

export function formatWorktreeCommitDescription(
  state: WorktreeHeadState,
  worktreeBranch: string,
  baseCommitLabel: string,
): string {
  switch (state.head) {
    case 'another_branch':
    case 'like_its_branch':
      return `on ${worktreeBranch} that ${baseCommitLabel} doesn't have`
    case 'detached':
      return `on ${worktreeBranch} or at the detached HEAD`
    case 'its_branch':
    case 'unreadable':
    case 'not_read':
      return `on ${worktreeBranch}`
  }
}

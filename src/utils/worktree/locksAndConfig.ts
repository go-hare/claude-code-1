import { lstat, realpath } from 'fs/promises'
import { join } from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { logForDebugging } from '../debug.js'
import { errorMessage, getErrnoCode, isENOENT } from '../errors.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import {
  getCommonDir,
  resolveGitDir,
  resolveRef,
} from '../git/gitFilesystem.js'
import {
  findCanonicalGitRoot,
  findGitRoot,
  getDefaultBranch,
  gitExe,
} from '../git.js'
import {
  buildProcessStartIdentityFields,
  isProcessGone,
  isProcessRunning,
  ownProcStartAsync,
  processLstartMatches,
} from '../genericProcessUtils.js'
import {
  CLAUDE_WORKTREE_LOCK_REASON,
  ENABLED_WORKTREE_CONFIG_KEY,
  type PorcelainWorktree,
  STALE_LOCK_RELEASE_CAP,
  getCurrentWorktreeSession,
  gitWorktreeEnv,
} from './constantsAndState.js'
import {
  isRefusedWorktreeSweepPath,
  isWorktreePathRemovable,
  worktreePathIdentityKey,
} from './pathAndSymlinkSafety.js'
import {
  isUpstreamGoneWithNoUniqueCommits,
  listPorcelainWorktrees,
  porcelainLockReason,
  resolveOriginHeadRef,
  unlinkDanglingWorktreeGitPointer,
  writeWorktreeBaseline,
} from './gitRefsAndInspection.js'

/**
 * densable Tjr — lock pid is some other live process.
 * `n===process.pid || !j_(n)` → false.
 */
function isForeignLiveWorktreeLock(lockReason: string): boolean {
  const match = lockReason.match(CLAUDE_WORKTREE_LOCK_REASON)
  if (!match) return false
  const pid = Number(match[1])
  if (pid === process.pid || !isProcessRunning(pid)) return false
  return true
}

/**
 * densable WHt — foreign live lock whose start token still matches.
 * `n!==process.pid && j_(n) && await WF(n, t[2])`.
 */
async function isForeignLiveWorktreeLockWithStart(
  lockReason: string | undefined,
): Promise<boolean> {
  const match = lockReason?.match(CLAUDE_WORKTREE_LOCK_REASON)
  if (!match) return false
  const pid = Number(match[1])
  return (
    pid !== process.pid &&
    isProcessRunning(pid) &&
    (await processLstartMatches(pid, match[2]))
  )
}

/**
 * densable One — ok to remove: no lock, or our/dead `fH` lock.
 * Unknown lock reason → false (keep).
 */
export function canReapDespiteLock(lockReason: string | undefined): boolean {
  if (lockReason === undefined) return true
  if (!CLAUDE_WORKTREE_LOCK_REASON.test(lockReason)) return false
  return !isForeignLiveWorktreeLock(lockReason)
}

/** densable ajr — fH lock whose pid is gone (`$ee`, not `!j_`). */
function isDeadClaudeWorktreeLock(lockReason: string | undefined): boolean {
  if (lockReason === undefined || lockReason.length > 512) return false
  const match = lockReason.match(CLAUDE_WORKTREE_LOCK_REASON)
  if (!match) return false
  return isProcessGone(Number(match[1]))
}

/** densable ylu / claudeWorktreeLockPid — parse Claude lock pid from porcelain. */
export function parseClaudeWorktreeLockPid(
  lockReason: string | undefined,
): number | null {
  const match = lockReason?.match(CLAUDE_WORKTREE_LOCK_REASON)
  if (!match) return null
  return Number(match[1])
}

/** densable ylu — export-table alias of parseClaudeWorktreeLockPid. */
export const claudeWorktreeLockPid = parseClaudeWorktreeLockPid

/**
 * densable qHt @216890812 — git root for unlock/lock when leaving a session.
 * Official: `if (!sK(originalCwd)) return originalCwd; return d6(worktree) ?? bMs()`.
 */
export function resolveWorktreeLockGitRoot(
  originalCwd: string,
  worktreePath: string,
): string {
  if (
    findCanonicalGitRoot(originalCwd) === null &&
    findGitRoot(originalCwd) === null
  ) {
    return originalCwd
  }
  return (
    findCanonicalGitRoot(worktreePath) ??
    findGitRoot(worktreePath) ??
    originalCwd
  )
}

/**
 * densable Cjr @216881038 / lockAgentWorktree — `git worktree lock --reason`.
 * Returns true when this process owns (or re-took) the lock; false → guest.
 */
export async function lockClaudeWorktree(
  worktreePath: string,
  gitRoot: string,
  name: string,
  kind: 'session' | 'agent',
): Promise<boolean> {
  try {
    // densable HF(await ZC()).procStart — only `.procStart` (not procStartFt).
    const procStart = buildProcessStartIdentityFields(
      await ownProcStartAsync(),
    ).procStart
    const reason = procStart
      ? `claude ${kind} ${name} (pid ${process.pid} start ${procStart})`
      : `claude ${kind} ${name} (pid ${process.pid})`
    const tryLock = () =>
      execFileNoThrowWithCwd(
        gitExe(),
        ['worktree', 'lock', '--reason', reason, worktreePath],
        { cwd: gitRoot, env: gitWorktreeEnv() },
      )
    const first = await tryLock()
    if (first.code === 0) return true
    let existing: string | undefined
    try {
      existing = await porcelainLockReason(worktreePath, gitRoot)
    } catch (error) {
      logForDebugging(
        `[worktree] failed to lock ${kind} worktree ${worktreePath} and could not read the registry (${errorMessage(error)}); treating this session as a guest`,
      )
      return false
    }
    if (existing === undefined) {
      // Lock failed and porcelain shows no lock — do not claim ownership
      // (would unlock on exit via releaseOwnWorktreeLock / enteredExisting).
      logForDebugging(
        `[worktree] failed to lock ${kind} worktree ${worktreePath}: ${first.stderr.trim()}; treating this session as a guest`,
      )
      return false
    }
    if (
      !CLAUDE_WORKTREE_LOCK_REASON.test(existing) ||
      isForeignLiveWorktreeLock(existing)
    ) {
      logForDebugging(
        `[worktree] ${worktreePath} is already locked (${existing || 'no reason'}); leaving the existing lock in place — this session is a guest, not the owner`,
      )
      return false
    }
    if (
      Number(existing.match(CLAUDE_WORKTREE_LOCK_REASON)?.[1]) === process.pid
    ) {
      return true
    }
    await unlockAgentWorktree(worktreePath, gitRoot)
    const second = await tryLock()
    if (second.code !== 0) {
      logForDebugging(
        `[worktree] failed to re-lock ${kind} worktree ${worktreePath} after clearing a stale lock: ${second.stderr.trim()}; treating this session as a guest`,
      )
      return false
    }
    return true
  } catch (error) {
    logForDebugging(
      `[worktree] failed to lock ${kind} worktree ${worktreePath}: ${errorMessage(error)}; treating this session as a guest`,
    )
    return false
  }
}

/**
 * densable U @204223670 — porcelain lock pid is this process.
 */
export async function worktreeLockNamesThisProcess(
  worktreePath: string,
  gitRoot: string,
): Promise<boolean> {
  try {
    return (
      parseClaudeWorktreeLockPid(
        await porcelainLockReason(worktreePath, gitRoot),
      ) === process.pid
    )
  } catch {
    return false
  }
}

/**
 * densable Ejr / releaseOwnWorktreeLock @216880667.
 * Unlock when One/canReapDespiteLock says the porcelain lock is ours or dead.
 */
export async function releaseOwnWorktreeLock(
  worktreePath: string,
  gitRoot: string,
): Promise<void> {
  try {
    if (canReapDespiteLock(await porcelainLockReason(worktreePath, gitRoot))) {
      await unlockAgentWorktree(worktreePath, gitRoot)
    }
  } catch (error) {
    logForDebugging(
      `[worktree] left the lock on ${worktreePath} — cannot read the worktree registry to verify ownership (${errorMessage(error)})`,
    )
  }
}

/** densable One / mayReleaseWorktreeLock — export alias of canReapDespiteLock. */
export async function mayReleaseWorktreeLock(
  lockReason: string | undefined,
): Promise<boolean> {
  return canReapDespiteLock(lockReason)
}

/** densable OI / unlockAgentWorktree. */
export async function unlockAgentWorktree(
  worktreePath: string,
  gitRoot: string,
): Promise<void> {
  await execFileNoThrowWithCwd(gitExe(), ['worktree', 'unlock', worktreePath], {
    cwd: gitRoot,
    env: gitWorktreeEnv(),
  })
}

/**
 * densable BMs / releaseStaleClaudeWorktreeLocks @216908202.
 * blu starts with `await BMs(t)`.
 */
export async function releaseStaleClaudeWorktreeLocks(
  gitRoot: string,
): Promise<number> {
  const listed = await listPorcelainWorktrees(gitRoot).catch(
    (error: unknown) => {
      logForDebugging(
        `releaseStaleClaudeWorktreeLocks: skipped — cannot read the worktree registry for ${gitRoot} (${errorMessage(error)})`,
      )
      return [] as PorcelainWorktree[]
    },
  )
  const currentPath = getCurrentWorktreeSession()?.worktreePath
  const currentKey =
    currentPath === undefined
      ? undefined
      : worktreePathIdentityKey(
          await realpath(currentPath).catch(() => currentPath),
        )
  let attempted = 0
  for (const row of listed) {
    if (
      currentKey !== undefined &&
      worktreePathIdentityKey(row.worktreePath) === currentKey
    ) {
      continue
    }
    if (isRefusedWorktreeSweepPath(row.worktreePath)) continue
    if (!isDeadClaudeWorktreeLock(row.lockReason)) continue
    const hasGit = await lstat(join(row.worktreePath, '.git')).then(
      () => true,
      () => false,
    )
    if (!hasGit) continue
    if (attempted >= STALE_LOCK_RELEASE_CAP) {
      logForDebugging(
        `releaseStaleClaudeWorktreeLocks: per-sweep cap of ${STALE_LOCK_RELEASE_CAP} reached for ${gitRoot}; remaining stale locks will be reconciled on later sweeps`,
      )
      break
    }
    let resolved: string
    try {
      resolved = await realpath(row.worktreePath)
    } catch {
      continue
    }
    if (isRefusedWorktreeSweepPath(resolved)) continue
    if (
      currentKey !== undefined &&
      worktreePathIdentityKey(resolved) === currentKey
    ) {
      continue
    }
    const reread = await listPorcelainWorktrees(gitRoot).catch(
      (error: unknown) => {
        logForDebugging(
          `releaseStaleClaudeWorktreeLocks: kept ${row.worktreePath} — cannot re-read the worktree registry at release time (${errorMessage(error)})`,
        )
        return [] as PorcelainWorktree[]
      },
    )
    const live = reread.find(item => item.worktreePath === row.worktreePath)
    if (
      !isDeadClaudeWorktreeLock(live?.lockReason) ||
      !canReapDespiteLock(live?.lockReason)
    ) {
      continue
    }
    await unlockAgentWorktree(row.worktreePath, gitRoot)
    attempted++
  }
  if (attempted > 0) {
    logForDebugging(
      `releaseStaleClaudeWorktreeLocks: attempted release of ${attempted} stale liveness lock(s) in ${gitRoot}`,
    )
    logEvent('tengu_worktree_stale_lock_released', { attempted })
  }
  return attempted
}

/**
 * densable Mne / restoreWorktreeConfigExtension @216904043.
 * blu: readdir fail → `return await Mne(t),0`; end → `return await Mne(t),a`.
 * W7 also calls Mne after remove / left_in_place.
 */
export async function restoreWorktreeConfigExtension(
  gitRoot: string,
): Promise<void> {
  try {
    const gitDir = await resolveGitDir(gitRoot)
    const common = gitDir ? ((await getCommonDir(gitDir)) ?? gitDir) : null
    if (!common) return
    const marker = await execFileNoThrowWithCwd(
      gitExe(),
      ['config', '--local', '--get', ENABLED_WORKTREE_CONFIG_KEY],
      { cwd: gitRoot, env: gitWorktreeEnv() },
    )
    if (marker.code !== 0) return
    try {
      if ((await lstat(join(common, 'config.worktree'))).size > 0) return
    } catch (error) {
      if (!isENOENT(error) && getErrnoCode(error) !== 'ENOTDIR') return
    }
    let remaining = 0
    for (const row of await listPorcelainWorktrees(gitRoot)) {
      if (isRefusedWorktreeSweepPath(row.worktreePath)) {
        remaining++
        continue
      }
      const missing = await lstat(row.worktreePath).then(
        () => false,
        (error: unknown) =>
          isENOENT(error) || getErrnoCode(error) === 'ENOTDIR',
      )
      if (missing && canReapDespiteLock(row.lockReason)) continue
      remaining++
    }
    if (remaining > 1) return
    const unset = await execFileNoThrowWithCwd(
      gitExe(),
      ['config', '--local', '--unset-all', 'extensions.worktreeConfig'],
      { cwd: gitRoot, env: gitWorktreeEnv() },
    )
    if (unset.code !== 0 && unset.code !== 5) return
    await execFileNoThrowWithCwd(
      gitExe(),
      ['config', '--local', '--unset-all', ENABLED_WORKTREE_CONFIG_KEY],
      { cwd: gitRoot, env: gitWorktreeEnv() },
    )
    logForDebugging(
      `Restored extensions.worktreeConfig in ${gitRoot} after removing its last linked worktree`,
    )
  } catch (error) {
    logForDebugging(
      `Could not restore extensions.worktreeConfig for ${gitRoot}: ${errorMessage(error)}`,
      { level: 'warn' },
    )
  }
}

/**
 * densable xMs @216867314 — reset a resumed worktree to origin when
 * previous work is fully upstream. vjr after reset.
 */
export async function resetResumedWorktreeIfFullyUpstream(
  gitRoot: string,
  worktreePath: string,
  worktreeBranch: string,
  currentHead: string,
  baseline: string | null,
): Promise<string | null> {
  const [defaultBranch, gitDir] = await Promise.all([
    getDefaultBranch(),
    resolveGitDir(gitRoot),
  ])
  const branch =
    defaultBranch && !defaultBranch.startsWith('-') ? defaultBranch : null
  const originSha =
    branch && gitDir
      ? await resolveRef(gitDir, `refs/remotes/origin/${branch}`)
      : null
  if (!originSha || originSha === currentHead) return null
  const symbolic = await execFileNoThrowWithCwd(
    gitExe(),
    ['symbolic-ref', '--short', '-q', 'HEAD'],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  if (symbolic.code !== 0 || symbolic.stdout.trim() !== worktreeBranch) {
    return null
  }
  const status = await execFileNoThrowWithCwd(
    gitExe(),
    ['--no-optional-locks', 'status', '--porcelain'],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  if (status.code !== 0 || status.stdout.trim().length > 0) return null
  if (!(baseline !== null && currentHead === baseline)) {
    const originHead = await resolveOriginHeadRef(gitRoot)
    if (
      originHead === null ||
      !(await isUpstreamGoneWithNoUniqueCommits(worktreePath, originHead))
    ) {
      return null
    }
  }
  try {
    if (
      await isForeignLiveWorktreeLockWithStart(
        await porcelainLockReason(worktreePath, gitRoot),
      )
    ) {
      return null
    }
  } catch {
    return null
  }
  const reset = await execFileNoThrowWithCwd(
    gitExe(),
    ['reset', '--hard', originSha],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  if (reset.code !== 0) return null
  await writeWorktreeBaseline(worktreePath, originSha)
  logForDebugging(
    `[worktree] reset resumed worktree ${worktreePath} to ${originSha} — its previous work was fully upstream`,
  )
  return originSha
}

/**
 * densable create-fail teardown: M4 → `worktree remove --force` [+ prune];
 * else EHt EINVAL/ENOENT → CHt `.git`. Sparse also runs Mne afterwards.
 */
export async function teardownFailedWorktreeCreate(
  worktreePath: string,
  repoRoot: string,
  opts?: { prune?: boolean; restoreConfig?: boolean },
): Promise<void> {
  if (await isWorktreePathRemovable(worktreePath)) {
    await execFileNoThrowWithCwd(
      gitExe(),
      ['worktree', 'remove', '--force', worktreePath],
      { cwd: repoRoot, env: gitWorktreeEnv() },
    )
    if (opts?.prune) {
      await execFileNoThrowWithCwd(gitExe(), ['worktree', 'prune'], {
        cwd: repoRoot,
        env: gitWorktreeEnv(),
      })
    }
  } else {
    await unlinkDanglingWorktreeGitPointer(worktreePath)
  }
  if (opts?.restoreConfig) {
    await restoreWorktreeConfigExtension(repoRoot)
  }
}

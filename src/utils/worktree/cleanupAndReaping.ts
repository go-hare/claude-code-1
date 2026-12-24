import { randomBytes } from 'crypto'
import { lstat, readdir, realpath, rename, rm, stat } from 'fs/promises'
import { basename, dirname, isAbsolute, join } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { getCwd } from '../cwd.js'
import { logForDebugging } from '../debug.js'
import { errorMessage, getErrnoCode, isENOENT } from '../errors.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import { resolveGitDir } from '../git/gitFilesystem.js'
import {
  DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
  findCanonicalGitRoot,
  gitExe,
} from '../git.js'
import { executeWorktreeRemoveHook } from '../hooks.js'
import { hasPathDotSegment } from '../path.js'
import {
  CLAUDE_BASE,
  type PorcelainWorktree,
  WORKTREE_NOT_REGISTERED,
  WORKTREE_RESOLUTION_CHANGED,
  WORKTREE_UNREMOVABLE_REPARSE,
  WORKTREE_UNVERIFIABLE_FILES,
  WORKTREE_UNVERIFIED_ANCESTRY,
  getCurrentWorktreeSession,
  gitWorktreeEnv,
} from './constantsAndState.js'
import {
  checkWorktreeForMountedPaths,
  findWorktreePathSymlinkComponent,
  isWorktreeNetworkPath,
  isWorktreePathRemovable,
  isWorktreeUnderClaudeWorktrees,
  resolveJobWorktreeGitRoot,
  worktreeBranchName,
  worktreesDir,
} from './pathAndSymlinkSafety.js'
import {
  cleanupWorktreeReftableAdminDir,
  deleteWorktreeBranch,
  isJobWorktreeSafeToReap,
  isWorktreeRegistrationRaceError,
  isWorktreeToplevelElsewhere,
  listPorcelainWorktrees,
  porcelainLockReason,
  readWorktreeBaseline,
  resolveOriginHeadRef,
  resolveWorktreeAdminDir,
  resolveWorktreeAncestry,
  retryOnWorktreeRegistrationRace,
  stillResolvesToRepository,
  withWorktreeRepoMutationLock,
} from './gitRefsAndInspection.js'

export type NonBlockingWorktreeRemoveOpts = {
  /** Official 2.1.336 (#181): deregister git worktree even if deletion is interrupted/stopped mid-way. */
  deregisterIfStopped?: boolean
  adminDir?: string | null
  forceTwice?: boolean
  /** Override platform check in tests (defaults to `process.platform === 'win32' || process.platform === 'darwin'`). */
  preferRenameAside?: boolean
  /** When true, wait for background delete to settle (tests); production unrefs/detaches on rename-aside. */
  awaitBackgroundDelete?: boolean
}

export type NonBlockingWorktreeRemoveResult = {
  code: number
  stderr: string
  renamedAside?: boolean
  deregistered?: boolean
}

/**
 * Official 2.1.336 (#181) `Cr`/`BBn`: remove a linked worktree without
 * freezing the UI on Windows or large macOS directory trees.
 *
 * When `preferRenameAside` (default on win32/darwin) or `deregisterIfStopped`
 * is active, atomically renames the worktree directory to a sibling staging
 * name (`.removing-<hex>`), immediately deregisters it via `git worktree prune`
 * + reftable admin cleanup, and removes the renamed-aside directory
 * asynchronously (with event-loop yield) so the user never blocks on deep tree
 * deletion. Falls back to `git worktree remove --force` (with #20 race retry)
 * when rename-aside is unavailable.
 */
export async function removeWorktreeDirectoryNonBlocking(
  worktreePath: string,
  gitRoot: string,
  opts: NonBlockingWorktreeRemoveOpts = {},
): Promise<NonBlockingWorktreeRemoveResult> {
  // Official 2.1.352 (#284): refuse deleting a worktree on Linux/WSL if a disk
  // or folder is mounted inside it so mounted files are never deleted.
  const mountCheck = await checkWorktreeForMountedPaths(worktreePath)
  if (!mountCheck.safe) {
    return { code: 1, stderr: mountCheck.errorSummary }
  }
  const preferRenameAside =
    opts.preferRenameAside ??
    (process.platform === 'win32' || process.platform === 'darwin')
  const deregisterIfStopped = opts.deregisterIfStopped === true
  const adminDir =
    opts.adminDir !== undefined
      ? opts.adminDir
      : await resolveWorktreeAdminDir(worktreePath)

  if (preferRenameAside || deregisterIfStopped) {
    const parentDir = dirname(worktreePath)
    const asideName = `.${basename(worktreePath)}.removing-${randomBytes(4).toString('hex')}`
    const asidePath = join(parentDir, asideName)
    let renamed = false
    try {
      await rename(worktreePath, asidePath)
      renamed = true
    } catch {
      renamed = false
    }

    if (renamed) {
      // Immediately deregister from git while the directory is already moved aside.
      let deregistered = false
      const pruneRes = await retryOnWorktreeRegistrationRace(
        () =>
          execFileNoThrowWithCwd(gitExe(), ['worktree', 'prune'], {
            cwd: gitRoot,
            env: gitWorktreeEnv({ LC_ALL: 'C' }),
          }),
        isWorktreeRegistrationRaceError,
      )
      if (pruneRes.code === 0) {
        deregistered = true
      }
      if (adminDir) {
        const commonGitDir = await resolveGitDir(gitRoot).catch(() => null)
        await cleanupWorktreeReftableAdminDir(adminDir, commonGitDir)
      }

      if (opts.awaitBackgroundDelete) {
        // Await deletion directly (no unref'd setTimeout) so process exit
        // cannot abandon the renamed `.name.removing-<hex>` staging directory.
        await rm(asidePath, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 50,
        }).catch(err => {
          logForDebugging(
            `removeWorktreeDirectoryNonBlocking: cleanup of ${asidePath} failed: ${errorMessage(err)}`,
            { level: 'warn' },
          )
        })
      } else {
        const timer = setTimeout(() => {
          void rm(asidePath, {
            recursive: true,
            force: true,
            maxRetries: 3,
            retryDelay: 50,
          }).catch(err => {
            logForDebugging(
              `removeWorktreeDirectoryNonBlocking: async cleanup of ${asidePath} failed: ${errorMessage(err)}`,
              { level: 'warn' },
            )
          })
        }, 0)
        timer.unref?.()
      }
      return {
        code: 0,
        stderr: '',
        renamedAside: true,
        deregistered,
      }
    }
  }

  const removeArgs = [
    'worktree',
    'remove',
    '--force',
    ...(opts.forceTwice ? ['--force'] : []),
    '--',
    worktreePath,
  ]
  const res = await retryOnWorktreeRegistrationRace(
    () =>
      execFileNoThrowWithCwd(gitExe(), removeArgs, {
        cwd: gitRoot,
        env: gitWorktreeEnv({ LC_ALL: 'C' }),
      }),
    isWorktreeRegistrationRaceError,
  )
  if (res.code !== 0 && deregisterIfStopped) {
    // If git partially deleted or stopped, ensure registration is pruned if path is gone
    const stillThere = await lstat(worktreePath).then(
      () => true,
      () => false,
    )
    if (!stillThere) {
      await retryOnWorktreeRegistrationRace(
        () =>
          execFileNoThrowWithCwd(gitExe(), ['worktree', 'prune'], {
            cwd: gitRoot,
            env: gitWorktreeEnv({ LC_ALL: 'C' }),
          }),
        isWorktreeRegistrationRaceError,
      )
      return { code: 0, stderr: res.stderr, deregistered: true }
    }
  }
  return { code: res.code, stderr: res.stderr }
}
import {
  canReapDespiteLockAsync,
  releaseStaleClaudeWorktreeLocks,
  releaseWorktreeLockIfReapable,
  restoreWorktreeConfigExtension,
} from './locksAndConfig.js'

function refuseNoRootRemoval(
  worktreePath: string,
  reason: string,
): RemoveAgentWorktreeResult {
  logForDebugging(
    `removeAgentWorktree: refused no-root removal of ${worktreePath} — ${reason}`,
    { level: 'warn' },
  )
  return { outcome: 'failed', errorSummary: reason }
}

function removedNoRoot(
  reason: string,
  extras?: { hookBased?: boolean; alreadyGone?: boolean },
): RemoveAgentWorktreeResult {
  logEvent('tengu_worktree_removed', {
    source:
      reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    changed_files: 0,
    commits: 0,
    ...(extras?.hookBased ? { hook_based: true } : { no_root: 1 }),
    ...(extras?.alreadyGone ? { already_gone: 1 } : {}),
  })
  return { outcome: 'removed' }
}

/**
 * densable Ane @216896913 — no-root (or hook-path safety fail) removal.
 */
async function removeAgentWorktreeWithoutGitRoot(
  worktreePath: string,
  reason: string,
  expectedResolvedPath?: string,
  hookManaged?: boolean,
): Promise<RemoveAgentWorktreeResult> {
  if (!isAbsolute(worktreePath)) {
    return refuseNoRootRemoval(worktreePath, 'path is not absolute')
  }
  const cwd = getCwd()
  const isNetwork = (value: string): boolean =>
    isWorktreeNetworkPath(value, cwd)
  if (isNetwork(worktreePath)) {
    return refuseNoRootRemoval(worktreePath, 'network path (UNC or automount)')
  }
  if (hasPathDotSegment(worktreePath)) {
    return refuseNoRootRemoval(worktreePath, 'unverifiable symlinked ancestor')
  }
  const landed = await resolveWorktreeAncestry(worktreePath, cwd)
  if (landed === WORKTREE_UNVERIFIED_ANCESTRY) {
    return refuseNoRootRemoval(worktreePath, 'unverifiable symlinked ancestor')
  }
  if (landed !== undefined && isNetwork(landed)) {
    return refuseNoRootRemoval(worktreePath, 'network path (UNC or automount)')
  }
  if (landed !== undefined && hasPathDotSegment(landed)) {
    return refuseNoRootRemoval(worktreePath, 'unverifiable symlinked ancestor')
  }
  let st: Awaited<ReturnType<typeof lstat>>
  try {
    st = await lstat(worktreePath)
  } catch (error) {
    if (!isENOENT(error) && getErrnoCode(error) !== 'ENOTDIR') {
      return refuseNoRootRemoval(
        worktreePath,
        `cannot stat the directory (${getErrnoCode(error) ?? 'unknown error'})`,
      )
    }
    logForDebugging(
      hookManaged
        ? `removeAgentWorktree: ${worktreePath} already gone — nothing left to remove (hook-managed)`
        : `removeAgentWorktree: ${worktreePath} already gone and no git root resolves — nothing left to remove`,
    )
    return removedNoRoot(
      reason,
      hookManaged
        ? { alreadyGone: true, hookBased: true }
        : { alreadyGone: true },
    )
  }
  if (!st.isDirectory()) {
    return refuseNoRootRemoval(worktreePath, 'not a directory')
  }
  const canonical = await realpath(worktreePath).catch(() => null)
  if (canonical === null) {
    return refuseNoRootRemoval(worktreePath, 'could not canonicalize the path')
  }
  if (isNetwork(canonical)) {
    return refuseNoRootRemoval(worktreePath, 'network path (UNC or automount)')
  }
  if (
    expectedResolvedPath !== undefined &&
    canonical !== expectedResolvedPath
  ) {
    return refuseNoRootRemoval(worktreePath, WORKTREE_RESOLUTION_CHANGED)
  }
  const parent = dirname(canonical)
  if (
    parent === canonical ||
    basename(parent) !== 'worktrees' ||
    basename(dirname(parent)) !== '.claude'
  ) {
    return refuseNoRootRemoval(
      worktreePath,
      'not directly under a .claude/worktrees directory',
    )
  }
  if (await stillResolvesToRepository(canonical)) {
    return refuseNoRootRemoval(worktreePath, 'still resolves to a repository')
  }
  const entries = await readdir(canonical).catch(() => null)
  if (entries === null) {
    return refuseNoRootRemoval(worktreePath, 'unreadable directory')
  }
  if (entries.length > 0 && reason !== 'job_delete_force') {
    logForDebugging(
      `removeAgentWorktree: kept rootless ${worktreePath} — ${entries.length} unverifiable file(s); only an explicit discard may remove them`,
      { level: 'warn' },
    )
    logEvent('tengu_worktree_removed', {
      source:
        reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      changed_files: 0,
      commits: 0,
      no_root: 1,
      aborted: 1,
    })
    return {
      outcome: 'failed',
      errorSummary: WORKTREE_UNVERIFIABLE_FILES,
      needsForce: true,
    }
  }
  if ((await realpath(canonical).catch(() => null)) !== canonical) {
    return refuseNoRootRemoval(worktreePath, WORKTREE_RESOLUTION_CHANGED)
  }
  const mountCheck = await checkWorktreeForMountedPaths(canonical)
  if (!mountCheck.safe) {
    logForDebugging(
      `removeAgentWorktree: aborted ${reason} removal — ${mountCheck.errorSummary} (${worktreePath})`,
      { level: 'warn' },
    )
    return {
      outcome: 'failed',
      errorSummary: mountCheck.errorSummary,
    }
  }
  if (!(await isWorktreePathRemovable(canonical))) {
    logForDebugging(
      `removeAgentWorktree: aborted ${reason} removal — unremovable reparse point in ${worktreePath}`,
      { level: 'warn' },
    )
    return {
      outcome: 'failed',
      errorSummary: WORKTREE_UNREMOVABLE_REPARSE,
    }
  }
  if (
    (await realpath(canonical).catch(error =>
      isENOENT(error) ? canonical : null,
    )) !== canonical
  ) {
    return refuseNoRootRemoval(worktreePath, WORKTREE_RESOLUTION_CHANGED)
  }
  await rm(canonical, { recursive: true, force: true })
  logForDebugging(`Removed agent worktree with no git root at: ${worktreePath}`)
  return removedNoRoot(reason)
}

/** densable W7 return. Slu/blu treat anything except `failed` as success. */
type RemoveAgentWorktreeResult = {
  outcome: 'failed' | 'removed' | 'left_in_place'
  errorSummary?: string
  needsForce?: boolean
}

/**
 * densable W7 @216899222.
 * `reason` default `"unknown"`. Slu `"job_retention_sweep"`, blu `"stale_cleanup"`,
 * deleteJob `"job_delete"` / `"job_delete_force"`.
 */
export async function removeAgentWorktree(
  worktreePath: string,
  worktreeBranch?: string,
  gitRoot?: string,
  hookBased?: boolean,
  reason = 'unknown',
  expectedResolvedPath?: string,
  extra?: string,
  persist?: { storageV5?: unknown; credentials?: unknown },
  expectedOwnerToken?: string,
): Promise<RemoveAgentWorktreeResult> {
  if (hookBased) {
    if (
      !isAbsolute(worktreePath) ||
      hasPathDotSegment(worktreePath) ||
      isWorktreeNetworkPath(worktreePath, getCwd())
    ) {
      return removeAgentWorktreeWithoutGitRoot(
        worktreePath,
        reason,
        expectedResolvedPath,
        true,
      )
    }
    let hookPath = worktreePath
    if (expectedResolvedPath !== undefined) {
      const cwd = getCwd()
      const landed = await resolveWorktreeAncestry(worktreePath, cwd)
      if (
        landed === WORKTREE_UNVERIFIED_ANCESTRY ||
        (landed !== undefined &&
          (isWorktreeNetworkPath(landed, cwd) || hasPathDotSegment(landed)))
      ) {
        return removeAgentWorktreeWithoutGitRoot(
          worktreePath,
          reason,
          expectedResolvedPath,
          true,
        )
      }
      let st: Awaited<ReturnType<typeof lstat>>
      try {
        st = await lstat(worktreePath)
      } catch (error) {
        if (isENOENT(error) || getErrnoCode(error) === 'ENOTDIR') {
          return removeAgentWorktreeWithoutGitRoot(
            worktreePath,
            reason,
            expectedResolvedPath,
            true,
          )
        }
        return {
          outcome: 'failed',
          errorSummary: `cannot stat the worktree path (${getErrnoCode(error) ?? 'unknown error'})`,
        }
      }
      if (st.isSymbolicLink()) {
        logForDebugging(
          `removeAgentWorktree: refused hook removal of ${worktreePath} — stored worktree path is a symlink`,
          { level: 'warn' },
        )
        return {
          outcome: 'failed',
          errorSummary:
            'the stored worktree path is a symlink — remove the link itself to clear this session',
        }
      }
      for (const root of new Set(
        [gitRoot, extra].filter((value): value is string => Boolean(value)),
      )) {
        const component = await findWorktreePathSymlinkComponent(
          worktreePath,
          root,
        )
        if (component) {
          logForDebugging(
            `removeAgentWorktree: refused hook removal of ${worktreePath} — ${component.kind} at ${component.component}`,
            { level: 'warn' },
          )
          return {
            outcome: 'failed',
            errorSummary:
              component.kind === 'symlink'
                ? 'a component of the stored worktree path is a symlink — remove the worktree at its resolved location (or the link, if the worktree is already gone), then retry'
                : 'a component of the stored worktree path could not be verified — check its permissions, then retry',
          }
        }
      }
      if (reason !== 'job_delete_force') {
        const entries = await readdir(worktreePath).catch(() => null)
        if (entries === null) {
          return { outcome: 'failed', errorSummary: 'unreadable directory' }
        }
        if (entries.length > 0) {
          logForDebugging(
            `removeAgentWorktree: kept hook worktree ${worktreePath} — ${entries.length} unverifiable file(s); only an explicit discard may dispatch the remove hook`,
            { level: 'warn' },
          )
          logEvent('tengu_worktree_removed', {
            source:
              reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            changed_files: 0,
            commits: 0,
            hook_based: true,
            aborted: 1,
          })
          return {
            outcome: 'failed',
            errorSummary: WORKTREE_UNVERIFIABLE_FILES,
            needsForce: true,
          }
        }
      }
      let resolved: string
      try {
        resolved = await realpath(worktreePath)
      } catch (error) {
        if (isENOENT(error) || getErrnoCode(error) === 'ENOTDIR') {
          return removeAgentWorktreeWithoutGitRoot(
            worktreePath,
            reason,
            expectedResolvedPath,
            true,
          )
        }
        return {
          outcome: 'failed',
          errorSummary: `cannot resolve the worktree path (${getErrnoCode(error) ?? 'unknown error'})`,
        }
      }
      if (resolved !== expectedResolvedPath) {
        logForDebugging(
          `removeAgentWorktree: refused hook removal of ${worktreePath} — ${WORKTREE_RESOLUTION_CHANGED}`,
          { level: 'warn' },
        )
        return {
          outcome: 'failed',
          errorSummary: WORKTREE_RESOLUTION_CHANGED,
        }
      }
      if (isWorktreeNetworkPath(resolved, cwd)) {
        return removeAgentWorktreeWithoutGitRoot(
          worktreePath,
          reason,
          expectedResolvedPath,
          true,
        )
      }
      hookPath = expectedResolvedPath
    }
    const removal = await executeWorktreeRemoveHook(hookPath, persist)
    if (removal.kind === 'removed') {
      logEvent('tengu_worktree_removed', {
        source:
          reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        changed_files: 0,
        commits: 0,
        hook_based: true,
      })
      logForDebugging(`Removed hook-based agent worktree at: ${worktreePath}`)
      return { outcome: 'removed' }
    }
    logForDebugging(
      `WorktreeRemove hook did not remove agent worktree, left at: ${worktreePath}`,
      { level: 'warn' },
    )
    return {
      outcome: 'failed',
      errorSummary:
        removal.kind === 'failed'
          ? `WorktreeRemove hook ${removal.summary}`
          : 'No WorktreeRemove hook configured',
    }
  }

  if (!gitRoot) {
    return removeAgentWorktreeWithoutGitRoot(
      worktreePath,
      reason,
      expectedResolvedPath,
    )
  }

  const status = await execFileNoThrowWithCwd(
    gitExe(),
    ['--no-optional-locks', 'status', '--porcelain'],
    {
      cwd: worktreePath,
      env: gitWorktreeEnv(),
      timeout: DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
    },
  )
  let changedFiles =
    status.code === 0 && status.stdout.trim()
      ? status.stdout.trim().split('\n').length
      : 0
  if (changedFiles > 0 && (await isWorktreeToplevelElsewhere(worktreePath))) {
    changedFiles = 0
  }
  if (
    changedFiles > 0 &&
    reason !== 'exit_tool' &&
    reason !== 'exit_dialog' &&
    reason !== 'job_delete_force'
  ) {
    logForDebugging(
      `removeAgentWorktree: aborted ${reason} removal — ${changedFiles} changed file(s) would be lost, kept ${worktreePath}`,
      { level: 'warn' },
    )
    logEvent('tengu_worktree_removed', {
      source:
        reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      changed_files: changedFiles,
      commits: 0,
      aborted: 1,
    })
    return {
      outcome: 'failed',
      errorSummary: `${changedFiles} changed file(s) would be lost`,
    }
  }

  let alreadyGone = false
  if (expectedResolvedPath !== undefined) {
    const resolved = await realpath(worktreePath).catch((error: unknown) => {
      if (isENOENT(error) || getErrnoCode(error) === 'ENOTDIR') return null
      return undefined
    })
    // null = already gone (official `d=!0`, skip reparse). mismatch → xne.
    if (resolved === null) {
      alreadyGone = true
    } else if (resolved === undefined || resolved !== expectedResolvedPath) {
      return {
        outcome: 'failed',
        errorSummary: WORKTREE_RESOLUTION_CHANGED,
      }
    }
  }

  if (!alreadyGone) {
    const mountCheck = await checkWorktreeForMountedPaths(worktreePath)
    if (!mountCheck.safe) {
      logForDebugging(
        `removeAgentWorktree: aborted ${reason} removal — ${mountCheck.errorSummary} (${worktreePath})`,
        { level: 'warn' },
      )
      return {
        outcome: 'failed',
        errorSummary: mountCheck.errorSummary,
      }
    }
  }

  if (!alreadyGone && !(await isWorktreePathRemovable(worktreePath))) {
    logForDebugging(
      `removeAgentWorktree: aborted ${reason} removal — unremovable reparse point in ${worktreePath}`,
      { level: 'warn' },
    )
    return {
      outcome: 'failed',
      errorSummary: WORKTREE_UNREMOVABLE_REPARSE,
    }
  }

  let checkedOutBranch: string | null = null
  if (worktreeBranch) {
    const symbolic = await execFileNoThrowWithCwd(
      gitExe(),
      ['symbolic-ref', '--short', '-q', 'HEAD'],
      {
        cwd: worktreePath,
        env: gitWorktreeEnv(),
        timeout: DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
      },
    )
    checkedOutBranch = symbolic.code === 0 ? symbolic.stdout.trim() : null
  }

  // Official 2.1.354 (#30): serialize unlock + worktree remove + prune + branch
  // delete per gitRoot so sibling agents finishing simultaneously do not race
  // on git locks and leave worktrees or branches behind.
  return withWorktreeRepoMutationLock(gitRoot, async () => {
    const isSweepReason =
      reason === 'stale_cleanup' ||
      reason === 'job_retention_sweep' ||
      reason === 'job_delete' ||
      reason === 'job_delete_force'
    const lockRelease = await releaseWorktreeLockIfReapable(
      worktreePath,
      gitRoot,
      {
        ...(expectedOwnerToken !== undefined ? { expectedOwnerToken } : {}),
        // Sweeps NEVER reap a live same-host background agent's worktree;
        // owning teardown paths pass expectedOwnerToken (or explicit non-sweep reason).
        allowSameHostAgent: expectedOwnerToken === undefined && !isSweepReason,
      },
    )
    if (!lockRelease.unlocked) {
      if (lockRelease.unreadable && !alreadyGone) {
        logForDebugging(
          `removeAgentWorktree: kept ${worktreePath} — cannot read the worktree registry to verify lock ownership`,
          { level: 'warn' },
        )
        return {
          outcome: 'failed',
          errorSummary:
            'cannot read the worktree registry to verify lock ownership',
        }
      }
      if (!lockRelease.unreadable) {
        logForDebugging(
          `removeAgentWorktree: kept ${worktreePath} — locked by another live process, host, or unknown reason (${lockRelease.lockReason || 'no reason'})`,
          { level: 'warn' },
        )
        return {
          outcome: 'failed',
          errorSummary: `worktree is locked by another live owner or unknown reason (${lockRelease.lockReason || 'no reason'})`,
        }
      }
    }

    const adminDir = await resolveWorktreeAdminDir(worktreePath)
    const { code: removeCode, stderr: removeError } =
      await retryOnWorktreeRegistrationRace(
        () =>
          execFileNoThrowWithCwd(
            gitExe(),
            ['worktree', 'remove', '--force', '--', worktreePath],
            { cwd: gitRoot, env: gitWorktreeEnv({ LC_ALL: 'C' }) },
          ),
        isWorktreeRegistrationRaceError,
      )

    const stillExists = await lstat(worktreePath).then(
      () => true,
      () => false,
    )
    if (!stillExists && adminDir) {
      const commonGitDir = await resolveGitDir(gitRoot).catch(() => null)
      await cleanupWorktreeReftableAdminDir(adminDir, commonGitDir)
    }
    if (removeCode !== 0 && stillExists) {
      if (WORKTREE_NOT_REGISTERED.test(removeError)) {
        const prune = await retryOnWorktreeRegistrationRace(
          () =>
            execFileNoThrowWithCwd(gitExe(), ['worktree', 'prune'], {
              cwd: gitRoot,
              env: gitWorktreeEnv({ LC_ALL: 'C' }),
            }),
          isWorktreeRegistrationRaceError,
        )
        const pruned = prune.code === 0
        await restoreWorktreeConfigExtension(gitRoot)
        logForDebugging(
          pruned
            ? `removeAgentWorktree: git no longer recognizes ${worktreePath} (${removeError.trim()}) — pruned the stale registration, left the directory in place`
            : `removeAgentWorktree: git no longer recognizes ${worktreePath} (${removeError.trim()}) — registration already unreachable; prune from ${gitRoot} failed (${prune.stderr.trim()}), left the directory in place`,
          { level: 'warn' },
        )
        logEvent('tengu_worktree_removed', {
          source:
            reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          changed_files: changedFiles,
          commits: 0,
          left_in_place: 1,
          ...(pruned ? { deregistered_stale: 1 } : {}),
        })
        return { outcome: 'left_in_place' }
      }
      logForDebugging(
        `removeAgentWorktree: git worktree remove failed, kept ${worktreePath}: ${removeError.trim()}`,
        { level: 'warn' },
      )
      const summary = removeError
        .trim()
        .replace(/^(fatal|error|warning):\s*/, '')
      return {
        outcome: 'failed',
        ...(summary ? { errorSummary: summary } : {}),
      }
    }

    logForDebugging(`Removed agent worktree at: ${worktreePath}`)
    await restoreWorktreeConfigExtension(gitRoot)
    logEvent('tengu_worktree_removed', {
      source:
        reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      changed_files: changedFiles,
      commits: 0,
    })
    if (!worktreeBranch) {
      return { outcome: 'removed' }
    }
    if (checkedOutBranch !== worktreeBranch) {
      logForDebugging(
        `removeAgentWorktree: kept branch ${worktreeBranch} — not the checked-out branch (${checkedOutBranch ?? 'detached or dir gone'}), so no safety check ever verified it`,
      )
      return { outcome: 'removed' }
    }
    await deleteWorktreeBranch(gitRoot, worktreeBranch, {
      errorLabel: 'Could not delete agent worktree branch',
    })
    return { outcome: 'removed' }
  })
}

type ReapJobWorktreeInput = {
  worktreePath: string
  worktreeBranch?: string
  originCwd?: string
  hookBased?: boolean
  cutoff: Date
}

/**
 * densable Slu / `reapJobWorktreeIfSafe` @216907170.
 * hookBased → false. jHt===null → keep (user / pre-marker worktree).
 * W7 reason `job_retention_sweep`. Do not call from cleanupStaleAgentWorktrees.
 */
export async function reapJobWorktreeIfSafe(
  input: ReapJobWorktreeInput,
): Promise<boolean> {
  const { worktreePath, worktreeBranch, originCwd, hookBased, cutoff } = input
  if (hookBased) return false
  const gitRoot = resolveJobWorktreeGitRoot(worktreePath, originCwd)
  if (!gitRoot || !isWorktreeUnderClaudeWorktrees(worktreePath, gitRoot)) {
    return false
  }
  let mtimeMs: number
  try {
    mtimeMs = (await stat(worktreePath)).mtimeMs
  } catch {
    return false
  }
  if (mtimeMs >= cutoff.getTime()) return false
  if ((await readWorktreeBaseline(worktreePath)) === null) {
    logForDebugging(
      `reapJobWorktreeIfSafe: kept ${worktreePath} — no Claude Code creation marker (${CLAUDE_BASE}) in its git admin dir, so Claude Code did not create it; not ours to remove`,
      { level: 'warn' },
    )
    return false
  }
  const realWorktree = await realpath(worktreePath).catch(() => worktreePath)
  const currentPath = getCurrentWorktreeSession()?.worktreePath
  if (currentPath) {
    const realCurrent = await realpath(currentPath).catch(() => currentPath)
    if (realWorktree === realCurrent) return false
  }
  // An unreadable registry must not read as "no lock found": canReapDespiteLock
  // returns true for an undefined reason, so falling through would drop the lock
  // check entirely and reap a worktree a live process still holds. Every other
  // uncertain branch in this function keeps the worktree, so this one does too.
  // (releaseStaleClaudeWorktreeLocks can degrade to [] because there an empty
  // list means "release nothing", which is the safe direction.)
  let listed: PorcelainWorktree[]
  try {
    listed = await listPorcelainWorktrees(gitRoot)
  } catch (error) {
    logForDebugging(
      `reapJobWorktreeIfSafe: kept ${worktreePath} — cannot read the worktree registry for ${gitRoot}, so a live lock cannot be ruled out (${errorMessage(error)})`,
      { level: 'warn' },
    )
    return false
  }
  let matched: PorcelainWorktree | undefined
  for (const row of listed) {
    const realRow = await realpath(row.worktreePath).catch(
      () => row.worktreePath,
    )
    if (realWorktree === realRow) {
      matched = row
      break
    }
  }
  if (!(await canReapDespiteLockAsync(matched?.lockReason))) {
    logForDebugging(
      `reapJobWorktreeIfSafe: kept ${worktreePath} — locked by a live Claude Code process, or with a reason we did not write (${matched?.lockReason})`,
    )
    return false
  }
  if (
    !(await isJobWorktreeSafeToReap(
      worktreePath,
      await resolveOriginHeadRef(gitRoot),
    ))
  ) {
    return false
  }
  return (
    (
      await removeAgentWorktree(
        worktreePath,
        worktreeBranch,
        gitRoot,
        false,
        'job_retention_sweep',
      )
    ).outcome !== 'failed'
  )
}

/**
 * Slug patterns for throwaway worktrees created by AgentTool
 * (`agent-a<16hex>` / leftover `agent-a<7hex>` from earlyAgentId.slice(0,8)),
 * workflow engine isolation:'worktree' (`wf_<8hex>-<3hex>-<n>` derived from
 * sha256(runId:agentId) in claudeCodeBackend — taskId is `w`+base36, not a
 * UUID, so the slug cannot embed runId directly and is hashed to satisfy this
 * hex pattern), bridgeMain (`bridge-<safeFilenameId>`), template jobs
 * (`job-<name>-<8hex>`), and bg isolation (`bg-<name>-<8hex>`). These leak
 * when the parent process is killed (Ctrl+C, ESC, crash) before their
 * in-process cleanup runs. Exact-shape patterns avoid sweeping user-named
 * EnterWorktree slugs like `wf-myfeature`.
 */
const EPHEMERAL_WORKTREE_PATTERNS = [
  // densable 2.1.246 FMs — 16-hex AgentTool slug (newer) before the 7-hex
  // leftover from earlyAgentId.slice(0,8).
  /^agent-a[0-9a-f]{16}$/,
  /^agent-a[0-9a-f]{7}$/,
  /^wf_[0-9a-f]{8}-[0-9a-f]{3}-\d+$/,
  // Legacy wf-<idx> slugs from before workflowRunId disambiguation — kept so
  // the 30-day sweep still cleans up worktrees leaked by older builds.
  /^wf-\d+$/,
  // Real bridge slugs are `bridge-${safeFilenameId(sessionId)}`.
  /^bridge-[A-Za-z0-9_]+(-[A-Za-z0-9_]+)*$/,
  // Template job worktrees: job-<templateName>-<8hex>. Prefix distinguishes
  // from user-named EnterWorktree slugs that happen to end in 8 hex.
  /^job-[a-zA-Z0-9._-]{1,55}-[0-9a-f]{8}$/,
  // densable 2.1.246 FMs — bg-<name>-<8hex> isolation worktrees.
  /^bg-[a-zA-Z0-9._-]{1,55}-[0-9a-f]{8}$/,
]

/**
 * Staging directories left behind when `removeWorktreeDirectoryNonBlocking`
 * renamed a worktree to `.<name>.removing-<8hex>` and the process crashed or
 * exited before deletion completed.
 */
const ORPHANED_REMOVING_DIR_PATTERN = /^\..+\.removing-[0-9a-f]{8}$/

/**
 * Remove stale agent/workflow worktrees older than cutoffDate.
 *
 * Safety (densable blu):
 * - Only touches slugs matching ephemeral patterns (never user-named worktrees)
 * - Skips the current session's worktree
 * - BMs: release stale dead-pid Claude locks first
 * - Ljr: clean porcelain (no `-uno`) then UMs (including `$jr`)
 * - One/Dne: keep if locked by a live Claude Code process, or a reason we
 *   did not write. Porcelain-registry read failure keeps the worktree.
 * - W7 reason `"stale_cleanup"`. Mne on readdir-fail and after the sweep.
 *   Official blu does not call Slu.
 *
 * `git worktree remove --force` handles both the directory and git's internal
 * worktree tracking. If git doesn't recognize the path as a worktree (orphaned
 * dir), it's left in place — a later readdir finding it stale again is harmless.
 */
export async function cleanupStaleAgentWorktrees(
  cutoffDate: Date,
): Promise<number> {
  const gitRoot = findCanonicalGitRoot(getCwd())
  if (!gitRoot) {
    return 0
  }

  await releaseStaleClaudeWorktreeLocks(gitRoot)

  const dir = worktreesDir(gitRoot)
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    await restoreWorktreeConfigExtension(gitRoot)
    return 0
  }

  const cutoffMs = cutoffDate.getTime()
  const currentPath = getCurrentWorktreeSession()?.worktreePath
  const originHeadRef = await resolveOriginHeadRef(gitRoot)
  let removed = 0

  for (const slug of entries) {
    if (ORPHANED_REMOVING_DIR_PATTERN.test(slug)) {
      const orphanPath = join(dir, slug)
      let st
      try {
        st = await lstat(orphanPath)
      } catch {
        continue
      }
      if (!st.isDirectory() || st.isSymbolicLink()) {
        continue
      }
      if (st.mtimeMs >= cutoffMs) {
        continue
      }
      try {
        await rm(orphanPath, {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 50,
        })
        removed++
      } catch (err) {
        logForDebugging(
          `cleanupStaleAgentWorktrees: failed to remove orphaned staging dir ${orphanPath}: ${errorMessage(err)}`,
          { level: 'warn' },
        )
      }
      continue
    }

    if (!EPHEMERAL_WORKTREE_PATTERNS.some(p => p.test(slug))) {
      continue
    }

    const worktreePath = join(dir, slug)
    if (currentPath === worktreePath) {
      continue
    }

    let mtimeMs: number
    try {
      mtimeMs = (await stat(worktreePath)).mtimeMs
    } catch {
      continue
    }
    if (mtimeMs >= cutoffMs) {
      continue
    }

    if (!(await isJobWorktreeSafeToReap(worktreePath, originHeadRef))) {
      continue
    }
    try {
      if (
        !(await canReapDespiteLockAsync(
          await porcelainLockReason(worktreePath, gitRoot),
        ))
      ) {
        logForDebugging(
          `cleanupStaleAgentWorktrees: kept ${worktreePath} — locked by a live Claude Code process, or with a reason we did not write`,
        )
        continue
      }
    } catch (error) {
      logForDebugging(
        `cleanupStaleAgentWorktrees: kept ${worktreePath} — cannot read the worktree registry to verify lock ownership (${errorMessage(error)})`,
      )
      continue
    }

    if (
      (
        await removeAgentWorktree(
          worktreePath,
          worktreeBranchName(slug),
          gitRoot,
          false,
          'stale_cleanup',
        )
      ).outcome !== 'failed'
    ) {
      removed++
    }
  }

  if (removed > 0) {
    await execFileNoThrowWithCwd(gitExe(), ['worktree', 'prune'], {
      cwd: gitRoot,
      env: gitWorktreeEnv(),
    })
    logForDebugging(
      `cleanupStaleAgentWorktrees: removed ${removed} stale worktree(s)`,
    )
  }
  await restoreWorktreeConfigExtension(gitRoot)
  return removed
}

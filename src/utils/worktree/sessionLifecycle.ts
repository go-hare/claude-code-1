import { lstat, realpath, utimes } from 'fs/promises'
import { basename, resolve } from 'path'
import { getSessionId } from '../../bootstrap/state.js'
import { getCwd, hasScopedCwd, setCwd } from '../cwd.js'
import { logForDebugging } from '../debug.js'
import { hasActiveSessionAls } from '../sessionRoot.js'
import { errorMessage } from '../errors.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import { readWorktreeHeadSha, resolveGitDir } from '../git/gitFilesystem.js'
import { isSubmoduleCheckoutDir } from '../git/untrustedGitRead.js'
import {
  DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
  findCanonicalGitRoot,
  findGitRoot,
  getBranch,
  gitExe,
} from '../git.js'
import {
  assertIsolationWorktreeAllowed,
  liveLaunchDirs,
  probeIsolationWorktreePin,
} from '../isolationWorktreePin.js'
import {
  executeWorktreeCreateHook,
  executeWorktreeRemoveHook,
} from '../hooks.js'
import { getPlatform } from '../platform.js'
import { getInitialSettings } from '../settings/settings.js'
import { sleep } from '../sleep.js'
import {
  type BgBootWorktreeJob,
  type WorktreeSession,
  clearActiveWorktreeSession,
  getCurrentWorktreeSession,
  getHostOwnedWorktreeLockToken,
  gitWorktreeEnv,
  persistActiveWorktreeSessionToProjectConfig,
  setCurrentWorktreeSession,
} from './constantsAndState.js'
import {
  assertHookWorktreePathSafe,
  checkWorktreeForMountedPaths,
  isExistingDirectorySync,
  isLinkedWorktreeCwd,
  isWorktreePathRemovable,
  isWorktreeUnderClaudeWorktrees,
  performPostCreationSetup,
  resolveWorktreeExitTargetDir,
  validateWorktreeSlug,
  worktreeBranchName,
  worktreePathIdentityKey,
} from './pathAndSymlinkSafety.js'
import {
  cleanupWorktreeReftableAdminDir,
  deleteWorktreeBranch,
  listPorcelainWorktrees,
  resolveWorktreeAdminDir,
} from './gitRefsAndInspection.js'
import {
  lockClaudeWorktree,
  releaseOwnWorktreeLock,
  releaseWorktreeLockIfReapable,
  resolveWorktreeLockGitRoot,
  restoreWorktreeConfigExtension,
  worktreeLockNamesThisProcess,
} from './locksAndConfig.js'
import { getOrCreateWorktree } from './creationAndSetup.js'
import { removeWorktreeDirectoryNonBlocking } from './cleanupAndReaping.js'

export const CANNOT_ENTER_EXISTING_WORKTREE_NOT_GIT_REPO =
  'Cannot enter an existing worktree: the current directory is not in a git repository.'

export type SelfHostedWorktreeScopeResult =
  | { ok: true }
  | {
      ok: false
      reason: 'submodule' | 'foreign_repository'
      message: string
    }

function isSelfHostedRunnerSessionEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.CLAUDE_CODE_SELF_HOSTED_RUNNER === '1' ||
    env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE === 'self_hosted'
  )
}

/**
 * Official 2.1.352 (#356): in a self-hosted runner session with workspace
 * trust, `EnterWorktree` refuses a submodule or a repository the session did
 * not start with (advising `cd` or `--add-dir <path>`).
 */
export async function validateSelfHostedRunnerWorktreeScope(opts: {
  targetPath: string
  launchRoot: string
  addedDirs?: readonly string[]
  env?: NodeJS.ProcessEnv
  trustWorkspace?: boolean
}): Promise<SelfHostedWorktreeScopeResult> {
  const env = opts.env ?? process.env
  if (!isSelfHostedRunnerSessionEnv(env)) {
    return { ok: true }
  }
  const hasTrust =
    opts.trustWorkspace ??
    (env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST !== '1' &&
      env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST !== 'true')
  if (!hasTrust) {
    return { ok: true }
  }

  const targetResolved = resolve(opts.targetPath)
  const targetGitRoot = findGitRoot(targetResolved)
  if (
    isSubmoduleCheckoutDir(targetResolved) ||
    (targetGitRoot !== null && isSubmoduleCheckoutDir(targetGitRoot))
  ) {
    return {
      ok: false,
      reason: 'submodule',
      message: `No worktree was made: ${targetResolved} is a git submodule. In a self-hosted runner session, EnterWorktree refuses submodules — use \`cd\` or restart with \`--add-dir <path>\` instead.`,
    }
  }

  const targetCanonical = findCanonicalGitRoot(targetResolved) ?? targetGitRoot
  if (targetCanonical === null) {
    return { ok: true }
  }
  const targetCanonReal = await realpath(targetCanonical).catch(() =>
    resolve(targetCanonical),
  )

  const allowedRoots = new Set<string>()
  for (const dir of [opts.launchRoot, ...(opts.addedDirs ?? [])]) {
    if (!dir) continue
    const canon = findCanonicalGitRoot(dir) ?? findGitRoot(dir)
    if (canon) {
      const r = await realpath(canon).catch(() => resolve(canon))
      allowedRoots.add(r)
    }
  }

  if (!allowedRoots.has(targetCanonReal)) {
    return {
      ok: false,
      reason: 'foreign_repository',
      message: `No worktree was made: the repository at ${targetCanonReal} is not one this session started with. Use \`cd\` to work there or start the session with \`--add-dir <path>\`.`,
    }
  }

  return { ok: true }
}

/**
 * Official 2.1.354 (#80): validate BEFORE permission approval whether entering
 * an existing worktree at `targetPath` is possible from `cwd`.
 *
 * Allowed when:
 * - `cwd` is inside a git repository, OR
 * - on first entry (`!getCurrentWorktreeSession()`), `targetPath` belongs to a
 *   git repository nested inside `cwd` (launch directory).
 * Otherwise fail fast in `validateInput` with `"Cannot enter an existing
 * worktree: the current directory is not in a git repository."` so the user is
 * never prompted to approve a call that will immediately fail.
 */
export async function validateEnterExistingWorktreeCwd(
  targetPath: string,
  cwd: string = getCwd(),
): Promise<{ ok: true } | { ok: false; message: string }> {
  const cwdGitRoot = findCanonicalGitRoot(cwd) ?? findGitRoot(cwd)
  if (cwdGitRoot !== null) {
    return { ok: true }
  }
  if (!getCurrentWorktreeSession()) {
    const targetGitRoot =
      findCanonicalGitRoot(targetPath) ?? findGitRoot(targetPath)
    if (targetGitRoot !== null) {
      const [cwdReal, targetRootReal] = await Promise.all([
        realpath(cwd).catch(() => resolve(cwd)),
        realpath(targetGitRoot).catch(() => resolve(targetGitRoot)),
      ])
      const normCwd =
        cwdReal.length > 1 && (cwdReal.endsWith('/') || cwdReal.endsWith('\\'))
          ? cwdReal.slice(0, -1)
          : cwdReal
      const isNestedRepo =
        targetRootReal === normCwd ||
        targetRootReal.startsWith(`${normCwd}/`) ||
        targetRootReal.startsWith(`${normCwd}\\`)
      if (isNestedRepo) {
        return { ok: true }
      }
    }
  }
  return {
    ok: false,
    message: CANNOT_ENTER_EXISTING_WORKTREE_NOT_GIT_REPO,
  }
}

/**
 * Enter an existing worktree directory without creating a new one.
 * Does not run create/sparse setup — only session state + chdir are owned
 * by the EnterWorktree tool after this returns.
 */
export async function enterExistingWorktreeSession(
  worktreePath: string,
  sessionId: string,
): Promise<WorktreeSession> {
  const originalCwd = getCwd()
  const cwdCheck = await validateEnterExistingWorktreeCwd(
    worktreePath,
    originalCwd,
  )
  if (!cwdCheck.ok) {
    throw new Error(cwdCheck.message)
  }
  const prev = getCurrentWorktreeSession()
  const preEnter = prev?.originalCwd ?? originalCwd
  let extraRoot: string | undefined =
    findCanonicalGitRoot(worktreePath) ?? undefined
  try {
    const preRoot = findCanonicalGitRoot(preEnter)
    if (preRoot !== null && extraRoot) {
      const [preReal, extraReal] = await Promise.all([
        realpath(preRoot),
        realpath(extraRoot),
      ])
      if (preReal === extraReal) extraRoot = undefined
    }
  } catch {
    // keep extraRoot
  }
  // densable 2.1.238 ODt before session bind
  await assertIsolationWorktreeAllowed(
    worktreePath,
    [],
    liveLaunchDirs(preEnter, extraRoot),
  )
  // densable $fr @216889824 — release owned lock when switching trees.
  if (prev && !prev.enteredExisting && !prev.hookBased) {
    const prevReal = await realpath(prev.worktreePath).catch(
      () => prev.worktreePath,
    )
    if (worktreePath !== prevReal) {
      await releaseOwnWorktreeLock(
        prev.worktreePath,
        resolveWorktreeLockGitRoot(prev.originalCwd, prev.worktreePath),
        prev.lockOwnerToken,
      )
    }
  }
  const { stdout: branchOut } = await execFileNoThrowWithCwd(
    gitExe(),
    ['rev-parse', '--abbrev-ref', 'HEAD'],
    {
      cwd: worktreePath,
      env: gitWorktreeEnv(),
      timeout: DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
    },
  )
  const worktreeBranch = branchOut.trim() || undefined
  const { stdout: headOut } = await execFileNoThrowWithCwd(
    gitExe(),
    ['rev-parse', 'HEAD'],
    {
      cwd: worktreePath,
      env: gitWorktreeEnv(),
      timeout: DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
    },
  )
  const worktreeName = basename(worktreePath)

  const enteredSession: WorktreeSession = {
    originalCwd,
    worktreePath,
    worktreeName,
    worktreeBranch,
    originalHeadCommit: headOut.trim() || undefined,
    sessionId,
    enteredExisting: true,
    ...(extraRoot === undefined && prev?.extensionRoot !== undefined
      ? { extensionRoot: prev.extensionRoot }
      : {}),
  }
  setCurrentWorktreeSession(enteredSession)

  persistActiveWorktreeSessionToProjectConfig(enteredSession)

  return enteredSession
}

/**
 * densable j @204222840 sha=b780c8c7af192372 — bg boot adopt + leftover pGe hold.
 * GOLD warn 1:1: `[worktree] bg boot: adopted ${e} but no worktree lock names this process`
 */
export async function adoptWorktreeForBgBoot(
  cwd: string,
  job?: BgBootWorktreeJob | null,
): Promise<WorktreeSession | null> {
  if (!job?.worktreePath || job.worktreeHookBased) {
    return null
  }
  const realCwd = await realpath(cwd).catch(() => cwd)
  if (
    !(
      job.worktreePath === cwd ||
      job.worktreePath === realCwd ||
      resolve(job.worktreePath) === realCwd
    )
  ) {
    return null
  }
  const gitRoot = findCanonicalGitRoot(cwd)
  if (
    !gitRoot ||
    !isLinkedWorktreeCwd(cwd) ||
    !isWorktreeUnderClaudeWorktrees(cwd, gitRoot)
  ) {
    return null
  }
  const worktreeName = basename(cwd).replaceAll('+', '/')
  try {
    validateWorktreeSlug(worktreeName)
  } catch {
    return null
  }
  const pin = await probeIsolationWorktreePin(
    cwd,
    [],
    liveLaunchDirs(cwd, gitRoot),
  )
  const e = cwd
  const w = pin
  if (!w.ok) {
    logForDebugging(`[worktree] bg boot: not adopting ${e} — ${w.message}`, {
      level: 'warn',
    })
    return null
  }
  let locked = await lockClaudeWorktree(cwd, gitRoot, worktreeName, 'session')
  if (!locked || !(await worktreeLockNamesThisProcess(cwd, gitRoot))) {
    await sleep(250)
    locked = await lockClaudeWorktree(cwd, gitRoot, worktreeName, 'session')
    if (locked && !(await worktreeLockNamesThisProcess(cwd, gitRoot))) {
      logForDebugging(
        `[worktree] bg boot: adopted ${e} but no worktree lock names this process`,
        { level: 'warn' },
      )
    }
  }
  if (!locked) {
    return null
  }
  const adoptedKey = worktreePathIdentityKey(realCwd)
  const session: WorktreeSession = {
    originalCwd: gitRoot,
    worktreePath: cwd,
    worktreeName,
    worktreeBranch: worktreeBranchName(worktreeName),
    originalHeadCommit: (await readWorktreeHeadSha(cwd)) ?? undefined,
    sessionId: getSessionId(),
    hookBased: false,
    enteredExisting: false,
    lockOwnerToken: getHostOwnedWorktreeLockToken(adoptedKey),
  }
  setCurrentWorktreeSession(session)
  persistActiveWorktreeSessionToProjectConfig(session)
  return session
}

export async function createWorktreeForSession(
  sessionId: string,
  slug: string,
  tmuxSessionName?: string,
  options?: { prNumber?: number },
): Promise<WorktreeSession> {
  // Must run before the hook branch below — hooks receive the raw slug as an
  // argument, and the git branch builds a path from it via path.join.
  validateWorktreeSlug(slug)

  const originalCwd = getCwd()

  // Assemble locally first. SEA EZn: ODt(s.worktreePath) then rwe(s).
  // Do not assign the process-global session before the pin check — a
  // refuse must leave getCurrentWorktreeSession() unchanged. Disk orphan
  // on ODt fail is also SEA; do not invent cleanup.
  let session: WorktreeSession
  let lockedGitRoot: string | undefined
  const hookResult = await executeWorktreeCreateHook(slug)
  if (hookResult) {
    // Official 2.1.325 #2364: refuse hook paths going through a symlink inside the project.
    await assertHookWorktreePathSafe(hookResult.worktreePath, originalCwd)
    logForDebugging(
      `Created hook-based worktree at: ${hookResult.worktreePath}`,
    )

    session = {
      originalCwd,
      worktreePath: hookResult.worktreePath,
      worktreeName: slug,
      sessionId,
      tmuxSessionName,
      hookBased: true,
    }
  } else {
    // Fall back to git worktree
    const gitRoot = findGitRoot(getCwd())
    if (!gitRoot) {
      throw new Error(
        'Cannot create a worktree: not in a git repository and no WorktreeCreate hooks are configured. ' +
          'Configure WorktreeCreate/WorktreeRemove hooks in settings.json to use worktree isolation with other VCS systems.',
      )
    }

    const originalBranch = await getBranch()

    const createStart = Date.now()
    const created = await getOrCreateWorktree(gitRoot, slug, {
      ...options,
      fromCwd: getCwd(),
    })
    const { worktreePath, worktreeBranch, headCommit, existed } = created
    const recordedBaseBranch = !created.existed
      ? created.baseBranch
      : originalBranch || undefined

    let creationDurationMs: number | undefined
    if (existed) {
      logForDebugging(`Resuming existing worktree at: ${worktreePath}`)
    } else {
      logForDebugging(
        `Created worktree at: ${worktreePath} on branch: ${worktreeBranch}`,
      )
      await performPostCreationSetup(gitRoot, worktreePath)
      creationDurationMs = Date.now() - createStart
    }

    // densable Cjr @216884155 — write `git worktree lock` after create/resume.
    const locked = await lockClaudeWorktree(
      worktreePath,
      gitRoot,
      slug,
      'session',
    )
    const wtKey = worktreePathIdentityKey(
      await realpath(worktreePath).catch(() => worktreePath),
    )
    if (locked) {
      lockedGitRoot = gitRoot
    }
    const normOriginal = resolve(originalCwd)
    const normWt = resolve(worktreePath)
    const launchedInsideWorktree =
      normOriginal === normWt || normOriginal.startsWith(`${normWt}/`)
    session = {
      originalCwd,
      worktreePath,
      worktreeName: slug,
      worktreeBranch,
      originalBranch,
      baseBranch: recordedBaseBranch,
      baseRef: headCommit,
      originalHeadCommit: headCommit,
      sessionId,
      tmuxSessionName,
      launchedInsideWorktree: launchedInsideWorktree || undefined,
      creationDurationMs,
      enteredExisting: locked ? undefined : true,
      usedSparsePaths:
        (getInitialSettings().worktree?.sparsePaths?.length ?? 0) > 0,
      ...(locked
        ? { lockOwnerToken: getHostOwnedWorktreeLockToken(wtKey) }
        : {}),
    }
  }

  try {
    await assertIsolationWorktreeAllowed(
      session.worktreePath,
      [],
      liveLaunchDirs(originalCwd, findCanonicalGitRoot(originalCwd)),
    )
  } catch (error) {
    if (lockedGitRoot && !session.hookBased && !session.enteredExisting) {
      await releaseOwnWorktreeLock(
        session.worktreePath,
        lockedGitRoot,
        session.lockOwnerToken,
      ).catch(() => {})
    }
    throw error
  }

  setCurrentWorktreeSession(session)
  persistActiveWorktreeSessionToProjectConfig(session)

  return session
}

export async function keepWorktree(): Promise<void> {
  const session = getCurrentWorktreeSession()
  if (!session) {
    return
  }

  try {
    const { worktreePath, worktreeBranch } = session
    // 2.1.323 #1988: resolve fallback dir when originalCwd was deleted
    const { targetDir } = resolveWorktreeExitTargetDir(session)
    // densable qHt(originalCwd, worktreePath) — unlock cwd for Ejr.
    const lockGitRoot = resolveWorktreeLockGitRoot(targetDir, worktreePath)

    // Change back to original directory (or fallback if deleted) first.
    if (!hasActiveSessionAls() && !hasScopedCwd()) {
      try {
        process.chdir(
          isExistingDirectorySync(lockGitRoot) ? lockGitRoot : targetDir,
        )
      } catch (error) {
        logForDebugging(
          `Could not chdir to original directory while keeping worktree: ${error}`,
        )
        process.chdir(targetDir)
      }
    } else {
      setCwd(targetDir)
    }

    // densable Qfr / Ejr — release our lock when we owned it (!enteredExisting && !hook).
    if (!session.enteredExisting && !session.hookBased) {
      await releaseOwnWorktreeLock(
        worktreePath,
        isExistingDirectorySync(lockGitRoot) ? lockGitRoot : targetDir,
        session.lockOwnerToken,
      )
    }

    // Clear the session but keep the worktree intact
    setCurrentWorktreeSession(null)

    // Update config
    persistActiveWorktreeSessionToProjectConfig(null, session.sessionId)

    logForDebugging(
      `Linked worktree preserved at: ${worktreePath}${worktreeBranch ? ` on branch: ${worktreeBranch}` : ''}`,
    )
    logForDebugging(
      `You can continue working there by running: cd ${worktreePath}`,
    )
  } catch (error) {
    logForDebugging(`Error keeping worktree: ${error}`, {
      level: 'error',
    })
  }
}

export type WorktreeKeepCheckTask = {
  type: string
  status: string
  cwd?: string
  worktreePath?: string
}

export type WorktreeKeepDecision =
  | { keep: false }
  | {
      keep: true
      reason:
        | 'launched_inside_worktree'
        | 'active_workflow_in_worktree'
        | 'uncommitted_or_saved_work'
    }

function isPathWithinDir(candidate: string, dir: string): boolean {
  const normCandidate = resolve(candidate)
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
  const normDir = resolve(dir).replace(/\\/g, '/').replace(/\/+$/, '')
  return normCandidate === normDir || normCandidate.startsWith(`${normDir}/`)
}

/**
 * Official 2.1.345 (#10) — prevent worktree removal when:
 * 1. The current session was launched directly inside that worktree (`worktree_resume_refused`),
 * 2. A workflow (`local_workflow`) is actively running inside the worktree, or
 * 3. Uncommitted changes or newly saved commits exist in the worktree (unless `force` is true).
 */
export async function shouldKeepWorktreeBeforeRemoval(opts: {
  session: Pick<
    WorktreeSession,
    | 'originalCwd'
    | 'worktreePath'
    | 'originalHeadCommit'
    | 'launchedInsideWorktree'
  >
  activeTasks?: Iterable<WorktreeKeepCheckTask>
  force?: boolean
}): Promise<WorktreeKeepDecision> {
  const { session, activeTasks, force = false } = opts
  if (
    session.launchedInsideWorktree === true ||
    isPathWithinDir(session.originalCwd, session.worktreePath)
  ) {
    return { keep: true, reason: 'launched_inside_worktree' }
  }
  if (activeTasks) {
    for (const task of activeTasks) {
      if (
        task.type === 'local_workflow' &&
        task.status !== 'completed' &&
        task.status !== 'failed' &&
        task.status !== 'killed'
      ) {
        const taskDir = task.worktreePath ?? task.cwd
        if (!taskDir || isPathWithinDir(taskDir, session.worktreePath)) {
          return { keep: true, reason: 'active_workflow_in_worktree' }
        }
      }
    }
  }
  if (!force) {
    const statusRes = await execFileNoThrowWithCwd(
      gitExe(),
      ['--no-optional-locks', 'status', '--porcelain'],
      {
        cwd: session.worktreePath,
        env: gitWorktreeEnv(),
        timeout: DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
      },
    )
    if (statusRes.code === 0 && statusRes.stdout.trim().length > 0) {
      return { keep: true, reason: 'uncommitted_or_saved_work' }
    }
    if (session.originalHeadCommit) {
      const headRes = await execFileNoThrowWithCwd(
        gitExe(),
        ['rev-parse', 'HEAD'],
        {
          cwd: session.worktreePath,
          env: gitWorktreeEnv(),
          timeout: DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
        },
      )
      if (
        headRes.code === 0 &&
        headRes.stdout.trim().length > 0 &&
        headRes.stdout.trim() !== session.originalHeadCommit
      ) {
        return { keep: true, reason: 'uncommitted_or_saved_work' }
      }
    }
  }
  return { keep: false }
}

/**
 * Official 2.1.345 (#214) — after rewinding or editing a message in a worktree
 * session (e.g. desktop app), preserve/restore the session's active worktree
 * `cwd` instead of reverting `cwd` back to the main checkout outside the worktree.
 */
export function ensureWorktreeCwdPreservedAfterRewind(
  session: WorktreeSession | null = getCurrentWorktreeSession(),
): string | null {
  if (!session?.worktreePath) return null
  if (!isExistingDirectorySync(session.worktreePath)) return null
  const curCwd = getCwd()
  if (!isPathWithinDir(curCwd, session.worktreePath)) {
    setCwd(session.worktreePath)
    if (!hasActiveSessionAls() && !hasScopedCwd()) {
      try {
        process.chdir(session.worktreePath)
      } catch {
        // best-effort process cwd sync
      }
    }
  }
  if (getCurrentWorktreeSession() === null) {
    setCurrentWorktreeSession(session)
  }
  return session.worktreePath
}

/**
 * densable emr @216891333 + Official 2.1.345 (#10).
 * Returns false when the worktree was kept. Official `!n` → true.
 */
export async function cleanupWorktree(persist?: {
  storageV5?: unknown
  credentials?: unknown
  activeTasks?: Iterable<WorktreeKeepCheckTask>
  force?: boolean
}): Promise<boolean> {
  const session = getCurrentWorktreeSession()
  if (!session) {
    return true
  }

  try {
    const { worktreePath, worktreeBranch, hookBased } = session
    if (!hookBased) {
      const force = persist?.force ?? false
      const keepCheck = await shouldKeepWorktreeBeforeRemoval({
        session,
        activeTasks: persist?.activeTasks,
        force,
      })
      if (
        keepCheck.keep &&
        (keepCheck.reason === 'launched_inside_worktree' ||
          keepCheck.reason === 'active_workflow_in_worktree' ||
          (!force && keepCheck.reason === 'uncommitted_or_saved_work'))
      ) {
        logForDebugging(
          `cleanupWorktree: kept ${worktreePath} (${keepCheck.reason})`,
          { level: 'warn' },
        )
        await keepWorktree()
        return false
      }
    }
    // 2.1.323 #1988: resolve fallback dir when originalCwd was deleted
    const { targetDir } = resolveWorktreeExitTargetDir(session)
    const gitRoot =
      findCanonicalGitRoot(targetDir) ??
      findCanonicalGitRoot(worktreePath) ??
      targetDir

    if (!hasActiveSessionAls() && !hasScopedCwd()) {
      process.chdir(targetDir)
    } else {
      setCwd(targetDir)
    }

    let hookRemoved = false
    if (hookBased) {
      const removal = await executeWorktreeRemoveHook(worktreePath, persist)
      hookRemoved = removal.kind === 'removed'
      if (hookRemoved) {
        logForDebugging(`Removed hook-based worktree at: ${worktreePath}`)
      } else if (removal.kind === 'failed') {
        logForDebugging(
          `WorktreeRemove hook ${removal.summary}; kept at: ${worktreePath}`,
          { level: 'warn' },
        )
        clearActiveWorktreeSession()
        return false
      } else {
        logForDebugging(
          `No WorktreeRemove hook configured; falling back to git worktree remove for: ${worktreePath}`,
        )
      }
    }

    if (!hookRemoved) {
      try {
        const lockRelease = await releaseWorktreeLockIfReapable(
          worktreePath,
          gitRoot,
          { expectedOwnerToken: session.lockOwnerToken },
        )
        if (lockRelease.unreadable) {
          throw new Error('cannot read the worktree registry')
        }
        if (!lockRelease.unlocked) {
          logForDebugging(
            `cleanupWorktree: kept ${worktreePath} — locked by another live Claude Code process, or with a reason we did not write (${lockRelease.lockReason || 'no reason'})`,
            { level: 'warn' },
          )
          clearActiveWorktreeSession()
          return false
        }
        let skipReparse = false
        if (hookBased && getPlatform() === 'windows') {
          const listed = await listPorcelainWorktrees(gitRoot).catch(() => null)
          if (listed != null) {
            skipReparse = true
            const here = await realpath(worktreePath).catch(() => worktreePath)
            for (const row of listed) {
              if (
                here ===
                (await realpath(row.worktreePath).catch(() => row.worktreePath))
              ) {
                skipReparse = false
                break
              }
            }
          }
        }
        const mountCheck = await checkWorktreeForMountedPaths(worktreePath)
        if (!mountCheck.safe) {
          logForDebugging(
            `Kept linked worktree — ${mountCheck.errorSummary} (${worktreePath})`,
            { level: 'warn' },
          )
          clearActiveWorktreeSession()
          return false
        }
        if (!skipReparse && !(await isWorktreePathRemovable(worktreePath))) {
          logForDebugging(
            `Kept linked worktree — unremovable reparse point in ${worktreePath}`,
            { level: 'warn' },
          )
          clearActiveWorktreeSession()
          return false
        }
        const adminDir = await resolveWorktreeAdminDir(worktreePath)
        const { code: removeCode, stderr: removeError } =
          await removeWorktreeDirectoryNonBlocking(worktreePath, gitRoot, {
            deregisterIfStopped: true,
            adminDir,
            awaitBackgroundDelete: true,
          })
        if (removeCode !== 0) {
          const stillThere = await lstat(worktreePath).then(
            () => true,
            () => false,
          )
          if (stillThere) {
            logForDebugging(
              `Failed to remove linked worktree, kept ${worktreePath}: ${removeError.trim()}`,
              { level: 'warn' },
            )
            clearActiveWorktreeSession()
            return false
          }
        }
        if (adminDir) {
          const commonGitDir = await resolveGitDir(gitRoot).catch(() => null)
          await cleanupWorktreeReftableAdminDir(adminDir, commonGitDir)
        }
        logForDebugging(`Removed linked worktree at: ${worktreePath}`)
        await restoreWorktreeConfigExtension(gitRoot)
      } catch (error) {
        const stillThere = await lstat(worktreePath).then(
          () => true,
          () => false,
        )
        if (stillThere) {
          logForDebugging(
            `cleanupWorktree: kept ${worktreePath} — cannot read the worktree registry to verify lock ownership (${errorMessage(error)})`,
            { level: 'warn' },
          )
          clearActiveWorktreeSession()
          return false
        }
        logForDebugging(
          `cleanupWorktree: worktree registry unreadable and ${worktreePath} is already gone (${errorMessage(error)}); continuing to the already-removed path`,
        )
      }
    }

    clearActiveWorktreeSession()

    // densable Ajr({logSuccess:!0}) — git-based only, after session clear
    if (!hookBased && worktreeBranch) {
      await sleep(100)
      await deleteWorktreeBranch(gitRoot, worktreeBranch, { logSuccess: true })
    }

    logForDebugging('Linked worktree cleaned up completely')
    return true
  } catch (error) {
    logForDebugging(`Error cleaning up worktree: ${error}`, {
      level: 'error',
    })
    return false
  }
}

/**
 * Create a lightweight worktree for a subagent.
 * Reuses getOrCreateWorktree/performPostCreationSetup but does NOT touch
 * global session state (currentWorktreeSession, process.chdir, project config).
 * Falls back to hook-based creation if not in a git repository.
 */
export async function createAgentWorktree(slug: string): Promise<{
  worktreePath: string
  worktreeBranch?: string
  headCommit?: string
  gitRoot?: string
  hookBased?: boolean
  ownerToken?: string
}> {
  validateWorktreeSlug(slug)

  const fromCwd = getCwd()

  // Try hook-based worktree creation first (allows user-configured VCS)
  const hookResult = await executeWorktreeCreateHook(slug)
  if (hookResult) {
    // Official 2.1.325 #2364: refuse hook paths going through a symlink inside the project.
    await assertHookWorktreePathSafe(hookResult.worktreePath, fromCwd)
    logForDebugging(
      `Created hook-based agent worktree at: ${hookResult.worktreePath}`,
    )
    await assertIsolationWorktreeAllowed(
      hookResult.worktreePath,
      [],
      liveLaunchDirs(fromCwd),
    )

    return { worktreePath: hookResult.worktreePath, hookBased: true }
  }

  // Fall back to git worktree
  // findCanonicalGitRoot (not findGitRoot) so agent worktrees always land in
  // the main repo's .claude/worktrees/ even when spawned from inside a session
  // worktree — otherwise they nest at <worktree>/.claude/worktrees/ and the
  // periodic cleanup (which scans the canonical root) never finds them.
  const gitRoot = findCanonicalGitRoot(getCwd())
  if (!gitRoot) {
    throw new Error(
      'Cannot create agent worktree: not in a git repository and no WorktreeCreate hooks are configured. ' +
        'Configure WorktreeCreate/WorktreeRemove hooks in settings.json to use worktree isolation with other VCS systems.',
    )
  }

  const { worktreePath, worktreeBranch, headCommit, existed } =
    await getOrCreateWorktree(gitRoot, slug, { fromCwd })

  if (!existed) {
    logForDebugging(
      `Created agent worktree at: ${worktreePath} on branch: ${worktreeBranch}`,
    )
    await performPostCreationSetup(gitRoot, worktreePath)
  } else {
    // Bump mtime so the periodic stale-worktree cleanup doesn't consider this
    // worktree stale — the fast-resume path is read-only and leaves the original
    // creation-time mtime intact, which can be past the 30-day cutoff.
    const now = new Date()
    await utimes(worktreePath, now, now)
    logForDebugging(`Resuming existing agent worktree at: ${worktreePath}`)
  }

  // Verify isolation containment BEFORE locking so a refused worktree never
  // strands a live-PID lock until process exit.
  await assertIsolationWorktreeAllowed(
    worktreePath,
    [],
    liveLaunchDirs(fromCwd, gitRoot),
  )

  // densable Cjr @216895517 — agents always take the lock (kind=agent).
  let ownerToken: string | undefined
  await lockClaudeWorktree(worktreePath, gitRoot, slug, 'agent', {
    onAcquired: token => {
      ownerToken = token
    },
  })

  return {
    worktreePath,
    worktreeBranch,
    headCommit,
    gitRoot,
    ...(ownerToken !== undefined ? { ownerToken } : {}),
  }
}

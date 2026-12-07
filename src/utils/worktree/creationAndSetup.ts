import chalk from 'chalk'
import { spawnSync } from 'child_process'
import { mkdir } from 'fs/promises'
import { basename } from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { getCwd } from '../cwd.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import {
  buildSparseCheckoutCommands,
  isGitSparseConeSetSupported,
  parseGitVersionTuple,
} from '../plugins/marketplaceManager.js'
import { SandboxManager } from '../sandbox/sandbox-adapter.js'
import {
  isSafeRefName,
  readWorktreeHeadSha,
  resolveGitDir,
  resolveRef,
} from '../git/gitFilesystem.js'
import { findCanonicalGitRoot, getDefaultBranchForDir, gitExe } from '../git.js'
import {
  assertIsolationWorktreeAllowed,
  liveLaunchDirs,
} from '../isolationWorktreePin.js'
import { executeWorktreeCreateHook } from '../hooks.js'
import { getInitialSettings } from '../settings/settings.js'
import { isInITerm2 } from '../swarm/backends/detection.js'
import {
  type WorktreeBaseSource,
  type WorktreeCreateResult,
  formatNoLazyFetchObjectMissingHint,
  gitWorktreeEnv,
} from './constantsAndState.js'
import {
  assertHookWorktreePathSafe,
  assertWorktreeCreateContainment,
  assertWorktreeCreatePathsNotSymlinked,
  performPostCreationSetup,
  validateWorktreeSlug,
  worktreeBranchName,
  worktreePathFor,
  worktreesDir,
} from './pathAndSymlinkSafety.js'
import {
  generateTmuxSessionName,
  parsePRReference,
  resolvePrFetchSpecs,
} from './prAndTmux.js'
import {
  assertGitRefTargetPlain,
  assertWorktreeNotForeignRepo,
  checkoutSettingsEnableSandbox,
  ensureExtensionsWorktreeConfig,
  formatWorktreeBaseResolveError,
  formatWorktreeResumeSkipNotice,
  healOrphanedWorktreeDir,
  isBareRepositoryLayoutRoot,
  isWorktreeRegistrationRaceError,
  readWorktreeBaseline,
  resolveCommonGitDirForRefCheck,
  retryOnWorktreeRegistrationRace,
  writeWorktreeBaseline,
} from './gitRefsAndInspection.js'
import {
  resetResumedWorktreeIfFullyUpstream,
  teardownFailedWorktreeCreate,
} from './locksAndConfig.js'

/**
 * Creates a new git worktree for the given slug, or resumes it if it already exists.
 * Named worktrees reuse the same path across invocations, so the existence check
 * prevents unconditionally running `git fetch` (which can hang waiting for credentials)
 * on every resume.
 */
export async function getOrCreateWorktree(
  repoRoot: string,
  slug: string,
  options?: { prNumber?: number; fromCwd?: string },
): Promise<WorktreeCreateResult> {
  const worktreePath = worktreePathFor(repoRoot, slug)
  const worktreeBranch = worktreeBranchName(slug)

  // Fast resume path: if the worktree already exists skip fetch and creation.
  // Read the .git pointer file directly (no subprocess, no upward walk) — a
  // subprocess `rev-parse HEAD` burns ~15ms on spawn overhead even for a 2ms
  // task, and the await yield lets background spawnSyncs pile on (seen at 55ms).
  const existingHead = await readWorktreeHeadSha(worktreePath)
  if (existingHead) {
    // densable 2.1.216 #9: refuse leftover worktree from another repository
    await assertWorktreeNotForeignRepo(repoRoot, worktreePath)
    // densable 2.1.238 ODt: refuse core.worktree redirect / checkout-above
    await assertIsolationWorktreeAllowed(
      worktreePath,
      [],
      liveLaunchDirs(getCwd(), repoRoot),
    )

    // densable zHt: s = fromHead ?? (!prNumber && baseRef==="head")
    const fromHead =
      !options?.prNumber && getInitialSettings().worktree?.baseRef === 'head'
    const baseline = await readWorktreeBaseline(worktreePath)
    if (!fromHead && !options?.prNumber) {
      // Official 2.1.319 #1780: skip fast-resume reset when sandbox is enabled
      // (either active in this session or set in repo/worktree settings) or
      // when git ref target is not a plain file (`ref_target_not_plain`).
      const gitCommonDir = await resolveCommonGitDirForRefCheck(repoRoot)
      const refCheck = gitCommonDir
        ? await assertGitRefTargetPlain(gitCommonDir, worktreeBranch, {
            repoRoot,
            checkoutGitDir: (await resolveGitDir(repoRoot)) ?? undefined,
          })
        : ({ ok: true } as const)
      const sandboxBlocksReset =
        SandboxManager.isSandboxingEnabled() ||
        (await checkoutSettingsEnableSandbox([worktreePath, repoRoot]))
      if (!refCheck.ok) {
        logForDebugging(
          formatWorktreeResumeSkipNotice(slug, 'ref_target_not_plain'),
          { level: 'warn' },
        )
      } else if (sandboxBlocksReset) {
        logForDebugging(
          formatWorktreeResumeSkipNotice(
            slug,
            SandboxManager.isSandboxingEnabled()
              ? 'sandbox_confines_writes'
              : 'sandbox_set_for_checkout',
          ),
          { level: 'warn' },
        )
      } else {
        const resetTo = await resetResumedWorktreeIfFullyUpstream(
          repoRoot,
          worktreePath,
          worktreeBranch,
          existingHead,
          baseline,
        )
        if (resetTo) {
          return {
            worktreePath,
            worktreeBranch,
            headCommit: resetTo,
            existed: true,
            refreshed: true,
          }
        }
      }
    }
    return {
      worktreePath,
      worktreeBranch,
      headCommit: baseline ?? existingHead,
      existed: true,
    }
  }

  if (await isBareRepositoryLayoutRoot(repoRoot)) {
    logEvent('git_worktree_create_bare_layout_root', {})
    throw new Error(
      `The .git in ${repoRoot} points to a bare repository, so Claude Code can't create a worktree from this directory. Start Claude Code in one of that repository's worktrees instead (git worktree add makes one).`,
    )
  }

  // densable 2.1.212 xqi: refuse symlink at .claude / worktrees / target
  // before any mkdir or `git worktree add` that could follow it out of tree.
  await assertWorktreeCreatePathsNotSymlinked(repoRoot, worktreePath)

  // 2.1.302 #916 (SEA Fys): Self-heal orphaned worktree dir with stray `.git`
  // pointer to a nonexistent admin dir (e.g. under git 2.56+).
  await healOrphanedWorktreeDir(repoRoot, worktreePath, worktreeBranch)

  // New worktree: fetch base branch then add
  await mkdir(worktreesDir(repoRoot), { recursive: true })

  const fetchEnv = gitWorktreeEnv({ GIT_NO_LAZY_FETCH: undefined })

  let baseBranch: string
  let baseSource: WorktreeBaseSource = 'head'
  let baseSha: string | null = null
  let revParseCwd = repoRoot
  // Official 2.1.334 (#429 `m_t`): respect `worktree.baseRef === 'head'` for
  // new worktrees too, resolving `HEAD` from `fromCwd ?? repoRoot`.
  const useLocalHeadBase =
    !options?.prNumber && getInitialSettings().worktree?.baseRef === 'head'
  if (useLocalHeadBase) {
    baseBranch = 'HEAD'
    baseSource = 'head'
    revParseCwd = options?.fromCwd ?? repoRoot
  } else if (options?.prNumber) {
    // densable 2.1.233 #1: provider-aware fetch refs (NEr/Hod/Oxr).
    // gitlab → merge-requests only; github → pull only; other → [pull, mr].
    const fetchSpecs = await resolvePrFetchSpecs(repoRoot, options.prNumber)
    let lastErr = ''
    let fetched = false
    for (const spec of fetchSpecs) {
      if (!isSafeRefName(spec)) continue
      const { code: prFetchCode, stderr: prFetchStderr } =
        await execFileNoThrowWithCwd(
          gitExe(),
          ['fetch', 'origin', '--', spec],
          {
            cwd: repoRoot,
            stdin: 'ignore',
            env: fetchEnv,
          },
        )
      if (prFetchCode === 0) {
        fetched = true
        break
      }
      lastErr = prFetchStderr.trim()
    }
    if (!fetched) {
      throw new Error(
        `Failed to fetch PR/MR #${options.prNumber}: ${lastErr || 'it may not exist, the fetch may have timed out, or the repository may not have a remote named "origin"'}`,
      )
    }
    baseBranch = 'FETCH_HEAD'
    baseSource = 'fetch_head'
  } else {
    // If origin/<branch> already exists locally, skip fetch. In large repos
    // (210k files, 16M objects) fetch burns ~6-8s on a local commit-graph
    // scan before even hitting the network. A slightly stale base is fine —
    // the user can pull in the worktree if they want latest.
    // resolveRef reads the loose/packed ref directly; when it succeeds we
    // already have the SHA, so the later rev-parse is skipped entirely.
    // Official 2.1.334 (#429): resolve default branch for `repoRoot` (not
    // process.cwd()) so moving into another repository or using `--worktree`
    // in a bare repo whose default branch isn't `main` starts from the right branch.
    const [defaultBranch, gitDir] = await Promise.all([
      getDefaultBranchForDir(repoRoot),
      resolveGitDir(repoRoot),
    ])
    const safeDefaultBranch =
      defaultBranch && isSafeRefName(defaultBranch) ? defaultBranch : null
    const originRef = safeDefaultBranch ? `origin/${safeDefaultBranch}` : null
    const originSha =
      safeDefaultBranch && gitDir
        ? await resolveRef(gitDir, `refs/remotes/origin/${safeDefaultBranch}`)
        : null
    if (originSha && originRef) {
      baseBranch = originRef
      baseSha = originSha
    } else if (safeDefaultBranch && originRef) {
      const { code: fetchCode } = await execFileNoThrowWithCwd(
        gitExe(),
        ['fetch', 'origin', '--', safeDefaultBranch],
        { cwd: repoRoot, stdin: 'ignore', env: fetchEnv },
      )
      if (fetchCode === 0) {
        baseBranch = originRef
        baseSource = 'origin_default'
      } else {
        logForDebugging(
          `[worktree] fetch of origin/${safeDefaultBranch} failed — basing worktree on local HEAD`,
          { level: 'warn' },
        )
        baseBranch = 'HEAD'
        baseSource = 'head'
        revParseCwd = options?.fromCwd ?? repoRoot
      }
    } else {
      baseBranch = 'HEAD'
      baseSource = 'head'
      revParseCwd = options?.fromCwd ?? repoRoot
    }
  }

  // For the fetch/PR-fetch paths we still need the SHA — the fs-only resolveRef
  // above only covers the "origin/<branch> already exists locally" case.
  // #783: use `^{commit}` to disambiguate a tag/branch named like a commit ID.
  if (!baseSha) {
    if (!isSafeRefName(baseBranch)) {
      throw new Error(`Invalid base branch ref "${baseBranch}"`)
    }
    const {
      stdout,
      stderr,
      code: shaCode,
    } = await execFileNoThrowWithCwd(
      gitExe(),
      ['rev-parse', '--verify', '--end-of-options', `${baseBranch}^{commit}`],
      { cwd: revParseCwd, env: gitWorktreeEnv() },
    )
    if (shaCode !== 0) {
      throw new Error(
        formatWorktreeBaseResolveError({
          baseBranch,
          source: baseSource,
          code: shaCode,
          stdout,
          stderr,
        }),
      )
    }
    baseSha = stdout.trim()
  }

  if (!isSafeRefName(worktreeBranch) || !isSafeRefName(baseSha)) {
    throw new Error(
      `Invalid git ref when creating worktree: branch="${worktreeBranch}" base="${baseSha}"`,
    )
  }

  const sparsePaths = getInitialSettings().worktree?.sparsePaths
  const addArgs = ['worktree', 'add']
  if (sparsePaths?.length) {
    addArgs.push('--no-checkout')
  }
  // -B (not -b): reset any orphan branch left behind by a removed worktree dir.
  // Saves a `git branch -D` subprocess (~15ms spawn overhead) on every create.
  addArgs.push('-B', worktreeBranch, '--', worktreePath, baseSha)

  // Official 2.1.319 #1780 + 2.1.323 #2196 (`ref_target_not_plain` / `CTt`):
  // Before creating a worktree with `git worktree add -B`, verify `.git` and
  // git ref/log/worktrees targets are plain directories and single-link regular
  // files (refusing git-new-workdir symlinks and `cp -al` hard-linked copies).
  const gitCommonDirForCreate = await resolveCommonGitDirForRefCheck(repoRoot)
  if (gitCommonDirForCreate) {
    const createRefCheck = await assertGitRefTargetPlain(
      gitCommonDirForCreate,
      worktreeBranch,
      {
        repoRoot,
        checkoutGitDir: (await resolveGitDir(repoRoot)) ?? undefined,
      },
    )
    if (!createRefCheck.ok) {
      throw new Error(
        `Cannot create worktree "${slug}": git could write outside this repository through ${createRefCheck.entry} or a folder on the way to it, which is a link, a symbolic ref, a list naming another path or another entry that is not a plain file, or could not be checked (ref_target_not_plain). Checkouts made by git-new-workdir or older versions of Android's repo tool, and copies made with hard links (with cp -al, say), have such entries: use a plain clone instead.`,
      )
    }
  }

  const { code: createCode, stderr: createStderr } =
    await retryOnWorktreeRegistrationRace(
      () =>
        execFileNoThrowWithCwd(gitExe(), addArgs, {
          cwd: repoRoot,
          env: gitWorktreeEnv(),
        }),
      isWorktreeRegistrationRaceError,
    )
  if (createCode !== 0) {
    // densable: me("git_worktree_create", "git_worktree_create_add_failed")
    logEvent('git_worktree_create_add_failed', {})
    // densable PHt → M4 remove / else EHt+CHt `.git`
    if (await readWorktreeHeadSha(worktreePath)) {
      await teardownFailedWorktreeCreate(worktreePath, repoRoot)
    }
    const lazyHint = formatNoLazyFetchObjectMissingHint(
      createStderr,
      baseSha,
      false,
    )
    throw new Error(`Failed to create worktree: ${createStderr}${lazyHint}`)
  }

  // densable: post-add realpath containment (defense in depth after xqi)
  // Official `g`: M4 remove+prune, else unlink `.git`, then rethrow.
  try {
    await assertWorktreeCreateContainment(worktreePath, repoRoot)
  } catch (error) {
    await teardownFailedWorktreeCreate(worktreePath, repoRoot, { prune: true })
    throw error
  }

  if (sparsePaths?.length) {
    // Linked sparse worktrees require extensions.worktreeConfig=true in the
    // main repo. Official 2.1.207: set it when missing so sparse-checkout
    // works, and clear it after the last sparse worktree is removed (go-git
    // tools like tea break if the key is left behind).
    await ensureExtensionsWorktreeConfig(repoRoot)
    // If sparse-checkout or checkout fail after --no-checkout, the worktree
    // is registered and HEAD is set but the working tree is empty. Next run's
    // fast-resume (rev-parse HEAD) would succeed and present a broken worktree
    // as "resumed". Tear it down before propagating the error.
    // densable `h`: M4 remove (no prune) else unlink `.git`; then Mne.
    const tearDown = async (msg: string): Promise<never> => {
      await teardownFailedWorktreeCreate(worktreePath, repoRoot, {
        restoreConfig: true,
      })
      throw new Error(msg)
    }
    // Official 2.1.325 #2310: preserve repository root files on git < 2.35
    // (e.g. git 2.34) where `sparse-checkout set --cone` is unsupported.
    const wtEnv = gitWorktreeEnv()
    const { code: verCode, stdout: verStdout } = await execFileNoThrowWithCwd(
      gitExe(),
      ['--version'],
      { cwd: worktreePath, env: wtEnv },
    )
    const supportsConeSet =
      verCode === 0 &&
      isGitSparseConeSetSupported(parseGitVersionTuple(verStdout))
    for (const sparseArgs of buildSparseCheckoutCommands(
      sparsePaths,
      supportsConeSet,
    )) {
      const { code: sparseCode, stderr: sparseErr } =
        await execFileNoThrowWithCwd(gitExe(), sparseArgs, {
          cwd: worktreePath,
          env: wtEnv,
        })
      if (sparseCode !== 0) {
        await tearDown(`Failed to configure sparse-checkout: ${sparseErr}`)
      }
    }
    const { code: coCode, stderr: coErr } = await execFileNoThrowWithCwd(
      gitExe(),
      ['checkout', 'HEAD'],
      { cwd: worktreePath, env: gitWorktreeEnv() },
    )
    if (coCode !== 0) {
      await tearDown(`Failed to checkout sparse worktree: ${coErr}`)
    }
  }

  // densable vjr(r,u) — CLAUDE_BASE in the worktree git admin dir.
  await writeWorktreeBaseline(worktreePath, baseSha)
  return {
    worktreePath,
    worktreeBranch,
    headCommit: baseSha,
    baseBranch,
    existed: false,
  }
}

/**
 * Fast-path handler for --worktree --tmux.
 * Creates the worktree and execs into tmux running Claude inside.
 * This is called early in cli.tsx before loading the full CLI.
 */
export async function execIntoTmuxWorktree(args: string[]): Promise<{
  handled: boolean
  error?: string
}> {
  // Check platform - tmux doesn't work on Windows
  if (process.platform === 'win32') {
    return {
      handled: false,
      error: 'Error: --tmux is not supported on Windows',
    }
  }

  // Check if tmux is available
  const tmuxCheck = spawnSync('tmux', ['-V'], { encoding: 'utf-8' })
  if (tmuxCheck.status !== 0) {
    const installHint =
      process.platform === 'darwin'
        ? 'Install tmux with: brew install tmux'
        : 'Install tmux with: sudo apt install tmux'
    return {
      handled: false,
      error: `Error: tmux is not installed. ${installHint}`,
    }
  }

  // Parse worktree name and tmux mode from args
  let worktreeName: string | undefined
  let forceClassicTmux = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg) continue
    if (arg === '-w' || arg === '--worktree') {
      // Check if next arg exists and isn't another flag
      const next = args[i + 1]
      if (next && !next.startsWith('-')) {
        worktreeName = next
      }
    } else if (arg.startsWith('--worktree=')) {
      worktreeName = arg.slice('--worktree='.length)
    } else if (arg === '--tmux=classic') {
      forceClassicTmux = true
    }
  }

  // Check if worktree name is a PR reference
  let prNumber: number | null = null
  if (worktreeName) {
    prNumber = parsePRReference(worktreeName)
    if (prNumber !== null) {
      worktreeName = `pr-${prNumber}`
    }
  }

  // Generate a slug if no name provided
  if (!worktreeName) {
    const adjectives = ['swift', 'bright', 'calm', 'keen', 'bold']
    const nouns = ['fox', 'owl', 'elm', 'oak', 'ray']
    const adj = adjectives[Math.floor(Math.random() * adjectives.length)]
    const noun = nouns[Math.floor(Math.random() * nouns.length)]
    const suffix = Math.random().toString(36).slice(2, 6)
    worktreeName = `${adj}-${noun}-${suffix}`
  }

  // worktreeName is joined into worktreeDir via path.join below; apply the
  // same allowlist used by the in-session worktree tool so the constraint
  // holds uniformly regardless of entry point.
  try {
    validateWorktreeSlug(worktreeName)
  } catch (e) {
    return {
      handled: false,
      error: `Error: ${(e as Error).message}`,
    }
  }

  // Mirror createWorktreeForSession(): hook takes precedence over git so the
  // WorktreeCreate hook substitutes the VCS backend for this fast-path too
  // (anthropics/claude-code#39281). Git path below runs only when no hook.
  let worktreeDir: string
  let repoName: string
  let hookResult: Awaited<ReturnType<typeof executeWorktreeCreateHook>>
  try {
    hookResult = await executeWorktreeCreateHook(worktreeName)
  } catch (error) {
    return { handled: false, error: `Error: ${errorMessage(error)}` }
  }
  if (hookResult) {
    worktreeDir = hookResult.worktreePath
    repoName = basename(findCanonicalGitRoot(getCwd()) ?? getCwd())
    try {
      await assertHookWorktreePathSafe(worktreeDir, getCwd())
      await assertIsolationWorktreeAllowed(
        worktreeDir,
        [],
        liveLaunchDirs(getCwd(), findCanonicalGitRoot(getCwd())),
      )
    } catch (error) {
      return {
        handled: false,
        error: `Error: ${errorMessage(error)}`,
      }
    }
    console.log(`Using worktree via hook: ${worktreeDir}`)
  } else {
    // Get main git repo root (resolves through worktrees)
    const repoRoot = findCanonicalGitRoot(getCwd())
    if (!repoRoot) {
      return {
        handled: false,
        error: 'Error: --worktree requires a git repository',
      }
    }

    repoName = basename(repoRoot)
    worktreeDir = worktreePathFor(repoRoot, worktreeName)

    // Create or resume worktree
    try {
      const fromCwd = getCwd()
      const result = await getOrCreateWorktree(
        repoRoot,
        worktreeName,
        prNumber !== null ? { prNumber, fromCwd } : { fromCwd },
      )
      if (!result.existed) {
        console.log(
          `Created worktree: ${worktreeDir} (based on ${result.baseBranch})`,
        )
        await performPostCreationSetup(repoRoot, worktreeDir)
      }
      await assertIsolationWorktreeAllowed(
        worktreeDir,
        [],
        liveLaunchDirs(getCwd(), repoRoot),
      )
    } catch (error) {
      return {
        handled: false,
        error: `Error: ${errorMessage(error)}`,
      }
    }
  }

  // Sanitize for tmux session name (replace / and . with _, guard leading `-`)
  const tmuxSessionName = generateTmuxSessionName(
    repoName,
    worktreeBranchName(worktreeName),
  )

  // Build new args without --tmux and --worktree (we're already in the worktree)
  const newArgs: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg) continue
    if (arg === '--tmux' || arg === '--tmux=classic') continue
    if (arg === '-w' || arg === '--worktree') {
      // Skip the flag and its value if present
      const next = args[i + 1]
      if (next && !next.startsWith('-')) {
        i++ // Skip the value too
      }
      continue
    }
    if (arg.startsWith('--worktree=')) continue
    newArgs.push(arg)
  }

  // Get tmux prefix for user guidance
  let tmuxPrefix = 'C-b' // default
  const prefixResult = spawnSync('tmux', ['show-options', '-g', 'prefix'], {
    encoding: 'utf-8',
  })
  if (prefixResult.status === 0 && prefixResult.stdout) {
    const match = prefixResult.stdout.match(/prefix\s+(\S+)/)
    if (match?.[1]) {
      tmuxPrefix = match[1]
    }
  }

  // Check if tmux prefix conflicts with Claude keybindings
  // Claude binds: ctrl+b (task:background), ctrl+c, ctrl+d, ctrl+t, ctrl+o, ctrl+r, ctrl+s, ctrl+g, ctrl+e
  const claudeBindings = [
    'C-b',
    'C-c',
    'C-d',
    'C-t',
    'C-o',
    'C-r',
    'C-s',
    'C-g',
    'C-e',
  ]
  const prefixConflicts = claudeBindings.includes(tmuxPrefix)

  // Set env vars for the inner Claude to display tmux info in welcome message
  const tmuxEnv = {
    ...process.env,
    CLAUDE_CODE_TMUX_SESSION: tmuxSessionName,
    CLAUDE_CODE_TMUX_PREFIX: tmuxPrefix,
    CLAUDE_CODE_TMUX_PREFIX_CONFLICTS: prefixConflicts ? '1' : '',
  }

  // Check if session already exists
  const hasSessionResult = spawnSync(
    'tmux',
    ['has-session', '-t', tmuxSessionName],
    { encoding: 'utf-8' },
  )
  const sessionExists = hasSessionResult.status === 0

  // Check if we're already inside a tmux session
  const isAlreadyInTmux = Boolean(process.env.TMUX)

  // Use tmux control mode (-CC) for native iTerm2 tab/pane integration
  // This lets users use iTerm2's UI instead of learning tmux keybindings
  // Use --tmux=classic to force traditional tmux even in iTerm2
  // Control mode doesn't make sense when already in tmux (would need to switch-client)
  const useControlMode = isInITerm2() && !forceClassicTmux && !isAlreadyInTmux
  const tmuxGlobalArgs = useControlMode ? ['-CC'] : []

  // Print hint about iTerm2 preferences when using control mode
  if (useControlMode && !sessionExists) {
    const y = chalk.yellow
    console.log(
      `\n${y('╭─ iTerm2 Tip ────────────────────────────────────────────────────────╮')}\n` +
        `${y('│')} To open as a tab instead of a new window:                           ${y('│')}\n` +
        `${y('│')} iTerm2 > Settings > General > tmux > "Tabs in attaching window"     ${y('│')}\n` +
        `${y('╰─────────────────────────────────────────────────────────────────────╯')}\n`,
    )
  }

  // For ants in claude-cli-internal, set up dev panes (watch + start)
  const isAnt = process.env.USER_TYPE === 'ant'
  const isClaudeCliInternal = repoName === 'claude-cli-internal'
  const shouldSetupDevPanes = isAnt && isClaudeCliInternal && !sessionExists

  if (shouldSetupDevPanes) {
    // Create detached session with Claude in first pane
    spawnSync(
      'tmux',
      [
        'new-session',
        '-d', // detached
        '-s',
        tmuxSessionName,
        '-c',
        worktreeDir,
        '--',
        process.execPath,
        ...newArgs,
      ],
      { cwd: worktreeDir, env: tmuxEnv },
    )

    // Split horizontally and run watch
    spawnSync(
      'tmux',
      ['split-window', '-h', '-t', tmuxSessionName, '-c', worktreeDir],
      { cwd: worktreeDir },
    )
    spawnSync(
      'tmux',
      ['send-keys', '-t', tmuxSessionName, 'bun run watch', 'Enter'],
      { cwd: worktreeDir },
    )

    // Split vertically and run start
    spawnSync(
      'tmux',
      ['split-window', '-v', '-t', tmuxSessionName, '-c', worktreeDir],
      { cwd: worktreeDir },
    )
    spawnSync('tmux', ['send-keys', '-t', tmuxSessionName, 'bun run start'], {
      cwd: worktreeDir,
    })

    // Select the first pane (Claude)
    spawnSync('tmux', ['select-pane', '-t', `${tmuxSessionName}:0.0`], {
      cwd: worktreeDir,
    })

    // Attach or switch to the session
    if (isAlreadyInTmux) {
      // Switch to sibling session (avoid nesting)
      spawnSync('tmux', ['switch-client', '-t', tmuxSessionName], {
        stdio: 'inherit',
      })
    } else {
      // Attach to the session
      spawnSync(
        'tmux',
        [...tmuxGlobalArgs, 'attach-session', '-t', tmuxSessionName],
        {
          stdio: 'inherit',
          cwd: worktreeDir,
        },
      )
    }
  } else {
    // Standard behavior: create or attach
    if (isAlreadyInTmux) {
      // Already in tmux - create detached session, then switch to it (sibling)
      // Check if session already exists first
      if (sessionExists) {
        // Just switch to existing session
        spawnSync('tmux', ['switch-client', '-t', tmuxSessionName], {
          stdio: 'inherit',
        })
      } else {
        // Create new detached session
        spawnSync(
          'tmux',
          [
            'new-session',
            '-d', // detached
            '-s',
            tmuxSessionName,
            '-c',
            worktreeDir,
            '--',
            process.execPath,
            ...newArgs,
          ],
          { cwd: worktreeDir, env: tmuxEnv },
        )

        // Switch to the new session
        spawnSync('tmux', ['switch-client', '-t', tmuxSessionName], {
          stdio: 'inherit',
        })
      }
    } else {
      // Not in tmux - create and attach (original behavior)
      const tmuxArgs = [
        ...tmuxGlobalArgs,
        'new-session',
        '-A', // Attach if exists, create if not
        '-s',
        tmuxSessionName,
        '-c',
        worktreeDir,
        '--', // Separator before command
        process.execPath,
        ...newArgs,
      ]

      spawnSync('tmux', tmuxArgs, {
        stdio: 'inherit',
        cwd: worktreeDir,
        env: tmuxEnv,
      })
    }
  }

  return { handled: true }
}

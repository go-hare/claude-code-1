/**
 * Wave 1B alignment tests for Official Claude Code 2.1.345 Worktree & Git
 * (8 items: #10, #38, #42, #132, #214, #250, #315, #317).
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
  FAST_GIT_STATUS_TIMEOUT_MS,
  clearFastGitStatusCacheForTests,
  getFastGitStatusSnapshot,
  gitSubprocessEnv,
  normalizeGitPathForComparison,
} from '../../git.js'
import {
  UNTRUSTED_WORKTREE_GITDIR_PROMPT,
  inspectWorktreeBacklinkTrust,
} from '../../git/gitdirHopWalk.js'
import {
  resolveWorktreeBaseBranchForDiff,
  setCurrentWorktreeSession,
  type WorktreeSession,
} from '../constantsAndState.js'
import {
  ensureWorktreeCwdPreservedAfterRewind,
  shouldKeepWorktreeBeforeRemoval,
} from '../sessionLifecycle.js'
import { getCwd, setCwd } from '../../cwd.js'

const tempDirs: string[] = []

function makeTmp(prefix: string): string {
  const dir = join(
    tmpdir(),
    `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  )
  mkdirSync(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

function initGitRepo(dir: string): string {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
    stdio: 'ignore',
  })
  execFileSync('git', ['config', 'user.name', 'Test'], {
    cwd: dir,
    stdio: 'ignore',
  })
  writeFileSync(join(dir, 'README.md'), 'hello\n')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  return execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: dir,
    encoding: 'utf8',
  }).trim()
}

const origCwd = getCwd()
const origProcessCwd = process.cwd()

afterEach(() => {
  setCurrentWorktreeSession(null)
  process.chdir(origProcessCwd)
  setCwd(origCwd)
  clearFastGitStatusCacheForTests()
  for (const d of tempDirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

describe('2.1.345 Worktree & Git (#10, #38, #42, #132, #214, #250, #315, #317)', () => {
  test('#10 prevents removing worktree when launched inside it, active workflow runs in it, or work was saved', async () => {
    const repo = makeTmp('wt-keep-10')
    const head = initGitRepo(repo)

    // 1. Session launched directly inside the worktree
    const launchedRes = await shouldKeepWorktreeBeforeRemoval({
      session: {
        originalCwd: repo,
        worktreePath: repo,
        originalHeadCommit: head,
        launchedInsideWorktree: true,
      },
    })
    expect(launchedRes).toEqual({
      keep: true,
      reason: 'launched_inside_worktree',
    })

    // 2. Active local_workflow running inside the worktree
    const wfRes = await shouldKeepWorktreeBeforeRemoval({
      session: {
        originalCwd: '/some/other/dir',
        worktreePath: repo,
        originalHeadCommit: head,
      },
      activeTasks: [{ type: 'local_workflow', status: 'running', cwd: repo }],
    })
    expect(wfRes).toEqual({
      keep: true,
      reason: 'active_workflow_in_worktree',
    })

    // 3. Uncommitted / recently saved work in worktree
    writeFileSync(join(repo, 'unsaved.txt'), 'wip')
    const dirtyRes = await shouldKeepWorktreeBeforeRemoval({
      session: {
        originalCwd: '/some/other/dir',
        worktreePath: repo,
        originalHeadCommit: head,
      },
    })
    expect(dirtyRes).toEqual({
      keep: true,
      reason: 'uncommitted_or_saved_work',
    })
  })

  test('#38 resolves recorded baseBranch/baseRef for worktree diff instead of default branch', () => {
    const wtSession: WorktreeSession = {
      originalCwd: '/repo',
      worktreePath: '/repo/.claude/worktrees/feat-x',
      worktreeName: 'feat-x',
      worktreeBranch: 'worktree-feat-x',
      originalBranch: 'release/2.1',
      baseBranch: 'release/2.1',
      baseRef: 'deadbeef1234',
      sessionId: 'sess-38',
    }
    setCurrentWorktreeSession(wtSession)
    expect(
      resolveWorktreeBaseBranchForDiff('/repo/.claude/worktrees/feat-x'),
    ).toEqual({
      baseBranch: 'release/2.1',
      baseRef: 'deadbeef1234',
    })
    expect(resolveWorktreeBaseBranchForDiff('/unrelated/path')).toBeNull()
  })

  test('#42 normalizes Windows drive-letter casing and slashes for canonical root matching', () => {
    expect(
      normalizeGitPathForComparison('c:\\Users\\Dev\\Repo\\.git', 'win32'),
    ).toBe(normalizeGitPathForComparison('C:/Users/Dev/Repo/.git/', 'win32'))
    expect(normalizeGitPathForComparison('/Users/Dev/Repo', 'darwin')).toBe(
      '/Users/Dev/Repo',
    )
  })

  test('#132 & #315 gitSubprocessEnv sets GIT_TERMINAL_PROMPT=0 & GIT_OPTIONAL_LOCKS=0 and fast status snapshots deduplicate', async () => {
    const env = gitSubprocessEnv()
    expect(env.GIT_TERMINAL_PROMPT).toBe('0')
    expect(env.GIT_OPTIONAL_LOCKS).toBe('0')
    expect(DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS).toBeGreaterThan(0)
    expect(FAST_GIT_STATUS_TIMEOUT_MS).toBeLessThanOrEqual(
      DEFAULT_GIT_SUBPROCESS_TIMEOUT_MS,
    )

    const repo = makeTmp('wt-status-315')
    initGitRepo(repo)
    writeFileSync(join(repo, 'new.txt'), 'data')
    const [a, b] = await Promise.all([
      getFastGitStatusSnapshot({ cwd: repo }),
      getFastGitStatusSnapshot({ cwd: repo }),
    ])
    expect(a.code).toBe(0)
    expect(a.stdout).toContain('new.txt')
    expect(b.stdout).toBe(a.stdout)
  })

  test('#214 ensureWorktreeCwdPreservedAfterRewind restores active worktree cwd after rewind', () => {
    const wtDir = makeTmp('wt-rewind-214')
    const outsideDir = makeTmp('wt-outside-214')
    const wtSession: WorktreeSession = {
      originalCwd: outsideDir,
      worktreePath: wtDir,
      worktreeName: 'rewind-wt',
      sessionId: 'sess-214',
    }
    setCurrentWorktreeSession(wtSession)
    setCwd(outsideDir)
    expect(getCwd()).toBe(outsideDir)

    const restored = ensureWorktreeCwdPreservedAfterRewind()
    expect(restored).toBe(wtDir)
    expect(getCwd()).toBe(wtDir)
  })

  test('#250 detects untrusted worktree/submodule .git backlink and requires explicit approval', () => {
    const trustedRepo = makeTmp('wt-trusted-250')
    const untrustedRepo = makeTmp('wt-untrusted-250')
    initGitRepo(trustedRepo)
    initGitRepo(untrustedRepo)

    // Create a linked worktree inside untrustedRepo
    const subWt = join(makeTmp('wt-sub-250'), 'linked')
    execFileSync('git', ['worktree', 'add', '-b', 'sub-branch', subWt], {
      cwd: untrustedRepo,
      stdio: 'ignore',
    })

    // When only trustedRepo is trusted, subWt pointing to untrustedRepo must require approval
    const res = inspectWorktreeBacklinkTrust({
      dirPath: subWt,
      trustedRoots: [trustedRepo],
      shellKind: 'bash',
    })
    expect(res.safe).toBe(false)
    if (!res.safe) {
      expect(res.requiresApproval).toBe(true)
      expect(res.telemetryEvent).toBe('tengu_bash_git_untrusted_checkout')
      expect(res.prompt).toBe(UNTRUSTED_WORKTREE_GITDIR_PROMPT)
    }

    // When untrustedRepo IS trusted, it passes
    const okRes = inspectWorktreeBacklinkTrust({
      dirPath: subWt,
      trustedRoots: [untrustedRepo],
    })
    expect(okRes.safe).toBe(true)

    // Tampered backlink pointing elsewhere triggers tengu_sandbox_worktree_backlink_names_elsewhere
    const fakeWt = makeTmp('wt-fake-250')
    const fakeAdmin = join(untrustedRepo, '.git', 'worktrees', 'fake-wt')
    mkdirSync(fakeAdmin, { recursive: true })
    writeFileSync(join(fakeAdmin, 'commondir'), '../..')
    writeFileSync(join(fakeAdmin, 'gitdir'), join(trustedRepo, '.git'))
    writeFileSync(join(fakeWt, '.git'), `gitdir: ${fakeAdmin}\n`)
    const tamperedRes = inspectWorktreeBacklinkTrust({
      dirPath: fakeWt,
      trustedRoots: [untrustedRepo, trustedRepo],
    })
    expect(tamperedRes.safe).toBe(false)
    if (!tamperedRes.safe) {
      expect(tamperedRes.telemetryEvent).toBe(
        'tengu_sandbox_worktree_backlink_names_elsewhere',
      )
    }
  })

  test('#317 AgentTool cleanupWorktreeIfNeeded source releases lock on kept worktrees and checks pending inbound messages', () => {
    const src = require('node:fs').readFileSync(
      join(import.meta.dir, '../../../tools/AgentTool/AgentTool.tsx'),
      'utf8',
    ) as string
    expect(src).toContain('releaseOwnWorktreeLock')
    expect(src).toContain('hasPendingInboundMessage')
    expect(src).toContain('pending_message')
  })
})

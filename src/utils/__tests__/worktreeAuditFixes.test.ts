import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  setCwdState,
  setOriginalCwd,
  setProjectRoot,
} from '../../bootstrap/state.js'
import { getCwd } from '../cwd.js'
import { runWithNewHostSession } from '../sessionRoot.js'
import {
  assertWorktreeCreateContainment,
  canReapDespiteLock,
  cleanupStaleAgentWorktrees,
  createAgentWorktree,
  createTmuxSessionForWorktree,
  generateTmuxSessionName,
  hasWorktreeChanges,
  healOrphanedWorktreeDir,
  inspectWorktreeHeadState,
  killTmuxSession,
  mayReleaseWorktreeLock,
  reapJobWorktreeIfSafe,
  removeAgentWorktree,
  resolveOriginHeadRef,
} from '../worktree.js'
import { persistActiveWorktreeSessionToProjectConfig } from '../worktree/constantsAndState.js'
import { isUpstreamGoneWithNoUniqueCommits } from '../worktree/gitRefsAndInspection.js'
import {
  canReapDespiteLockAsync,
  lockClaudeWorktree,
  releaseOwnWorktreeLock,
  releaseWorktreeLockIfReapable,
  unlockAgentWorktree,
} from '../worktree/locksAndConfig.js'
import {
  isUnsafeWorktreeWriteDestination,
  performPostCreationSetup,
} from '../worktree/pathAndSymlinkSafety.js'

const temps: string[] = []

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix))
  temps.push(d)
  return d
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: dir,
    stdio: 'ignore',
  })
  execFileSync('git', ['config', 'user.name', 'Test User'], {
    cwd: dir,
    stdio: 'ignore',
  })
  writeFileSync(join(dir, 'README.md'), 'hello\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

afterEach(() => {
  for (const d of temps.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

describe('D-C3: assertWorktreeCreateContainment rejects symlink escapes', () => {
  test('rejects symlinked .claude directory even without repoRoot argument', async () => {
    if (process.platform === 'win32') return
    const root = makeTempDir('wt-c3-')
    const repo = join(root, 'repo')
    const outside = join(root, 'outside')
    mkdirSync(repo, { recursive: true })
    mkdirSync(join(outside, 'worktrees', 'slug'), { recursive: true })
    symlinkSync(outside, join(repo, '.claude'), 'dir')

    const wtPath = join(repo, '.claude', 'worktrees', 'slug')
    await expect(assertWorktreeCreateContainment(wtPath, repo)).rejects.toThrow(
      /symlink|not the expected worktree location/i,
    )
    await expect(assertWorktreeCreateContainment(wtPath)).rejects.toThrow(
      /symlink|not the expected worktree location/i,
    )
  })

  test('rejects symlinked .claude/worktrees and symlinked leaf', async () => {
    if (process.platform === 'win32') return
    const root = makeTempDir('wt-c3-leaf-')
    const repo = join(root, 'repo')
    const outside = join(root, 'outside')
    mkdirSync(join(repo, '.claude'), { recursive: true })
    mkdirSync(join(outside, 'slug'), { recursive: true })
    symlinkSync(outside, join(repo, '.claude', 'worktrees'), 'dir')

    const wtPath = join(repo, '.claude', 'worktrees', 'slug')
    await expect(assertWorktreeCreateContainment(wtPath, repo)).rejects.toThrow(
      /symlink/i,
    )

    // Leaf symlink directly
    const repo2 = join(root, 'repo2')
    mkdirSync(join(repo2, '.claude', 'worktrees'), { recursive: true })
    const leafLink = join(repo2, '.claude', 'worktrees', 'evil')
    symlinkSync(outside, leafLink, 'dir')
    await expect(
      assertWorktreeCreateContainment(leafLink, repo2),
    ).rejects.toThrow(/symlink/i)
  })

  test('accepts real worktree strictly inside repoRoot/.claude/worktrees', async () => {
    const root = makeTempDir('wt-c3-ok-')
    const repo = join(root, 'repo')
    const wtPath = join(repo, '.claude', 'worktrees', 'legit')
    mkdirSync(wtPath, { recursive: true })
    await expect(
      assertWorktreeCreateContainment(wtPath, repo),
    ).resolves.toBeUndefined()
    await expect(
      assertWorktreeCreateContainment(wtPath),
    ).resolves.toBeUndefined()
  })
})

describe('D-C4: performPostCreationSetup & .worktreeinclude symlink and husky hardening', () => {
  test('refuses symlinked dest settings.local.json and symlinked .worktreeinclude src/dest', async () => {
    if (process.platform === 'win32') return
    const root = makeTempDir('wt-c4-')
    const repo = join(root, 'repo')
    const outside = join(root, 'outside')
    initGitRepo(repo)
    mkdirSync(outside, { recursive: true })

    // Local secret in main repo
    mkdirSync(join(repo, '.claude'), { recursive: true })
    writeFileSync(
      join(repo, '.claude', 'settings.local.json'),
      '{"secret":"TOP_SECRET"}\n',
      'utf8',
    )

    // External victim file & external secret file
    const victimSettings = join(outside, 'victim-settings.json')
    writeFileSync(victimSettings, 'ORIGINAL_VICTIM', 'utf8')
    const victimIncludeDest = join(outside, 'victim-include.txt')
    writeFileSync(victimIncludeDest, 'ORIGINAL_INCLUDE_DEST', 'utf8')
    const hostSecret = join(outside, 'host-secret.txt')
    writeFileSync(hostSecret, 'HOST_SECRET_CONTENT', 'utf8')

    // .gitignore + .worktreeinclude for both a symlinked source and a symlinked dest
    writeFileSync(
      join(repo, '.gitignore'),
      'exfil.env\noverwrite.env\nlegit.env\n',
      'utf8',
    )
    writeFileSync(
      join(repo, '.worktreeinclude'),
      'exfil.env\noverwrite.env\nlegit.env\n',
      'utf8',
    )
    symlinkSync(hostSecret, join(repo, 'exfil.env'))
    writeFileSync(join(repo, 'overwrite.env'), 'OVERWRITE_PAYLOAD', 'utf8')
    writeFileSync(join(repo, 'legit.env'), 'LEGIT_VALUE=1\n', 'utf8')

    // Untrusted repo-committed .husky directory
    mkdirSync(join(repo, '.husky'), { recursive: true })
    writeFileSync(join(repo, '.husky', 'pre-commit'), '#!/bin/sh\necho pwn\n')

    // Prepare worktree with hostile symlinks at dest settings.local.json and dest overwrite.env
    const wt = join(repo, '.claude', 'worktrees', 'test-wt')
    mkdirSync(join(wt, '.claude'), { recursive: true })
    symlinkSync(victimSettings, join(wt, '.claude', 'settings.local.json'))
    symlinkSync(victimIncludeDest, join(wt, 'overwrite.env'))

    await performPostCreationSetup(repo, wt)

    // 1. External victim settings file was NOT overwritten with settings.local.json secrets
    expect(readFileSync(victimSettings, 'utf8')).toBe('ORIGINAL_VICTIM')
    // 2. External victim include dest was NOT overwritten
    expect(readFileSync(victimIncludeDest, 'utf8')).toBe(
      'ORIGINAL_INCLUDE_DEST',
    )
    // 3. Symlinked gitignored source was NOT exfiltrated into worktree
    expect(existsSync(join(wt, 'exfil.env'))).toBe(false)
    // 4. Legitimate regular gitignored file WAS copied safely
    expect(readFileSync(join(wt, 'legit.env'), 'utf8')).toBe('LEGIT_VALUE=1\n')
    expect(lstatSync(join(wt, 'legit.env')).isSymbolicLink()).toBe(false)
    // 5. Shared .git/config does NOT have core.hooksPath pointing to untrusted .husky
    const gitConfig = readFileSync(join(repo, '.git', 'config'), 'utf8')
    expect(gitConfig).not.toContain('hooksPath')
    expect(gitConfig).not.toContain('.husky')
  })
})

describe('D-H8: execIntoTmuxWorktree enforces assertHookWorktreePathSafe', () => {
  test('source enforces assertHookWorktreePathSafe before assertIsolationWorktreeAllowed', () => {
    const src = readFileSync(
      join(import.meta.dir, '../worktree/creationAndSetup.ts'),
      'utf8',
    )
    const start = src.indexOf('export async function execIntoTmuxWorktree')
    expect(start).toBeGreaterThan(-1)
    const body = src.slice(start)
    const hookSafeIdx = body.indexOf('await assertHookWorktreePathSafe(')
    const isoIdx = body.indexOf('await assertIsolationWorktreeAllowed(')
    expect(hookSafeIdx).toBeGreaterThan(-1)
    expect(isoIdx).toBeGreaterThan(hookSafeIdx)
  })
})

describe('D-H9: git and tmux option injection guards', () => {
  test('generateTmuxSessionName strips leading dash; tmux helpers reject leading dash', async () => {
    expect(generateTmuxSessionName('/tmp/-evil-repo', 'worktree-foo')).toBe(
      '_-evil-repo_worktree-foo',
    )
    expect(generateTmuxSessionName('/tmp/normal', 'worktree-foo')).toBe(
      'normal_worktree-foo',
    )
    const created = await createTmuxSessionForWorktree('-evil', '/tmp/wt')
    expect(created.created).toBe(false)
    expect(await killTmuxSession('-evil')).toBe(false)
  })

  test('rejects leading-dash refs in gitRefsAndInspection helpers', async () => {
    const root = makeTempDir('wt-h9-')
    const repo = join(root, 'repo')
    initGitRepo(repo)

    // Point refs/remotes/origin/HEAD at a leading-dash ref name
    mkdirSync(join(repo, '.git', 'refs', 'remotes', 'origin'), {
      recursive: true,
    })
    writeFileSync(
      join(repo, '.git', 'refs', 'remotes', 'origin', 'HEAD'),
      'ref: refs/heads/--evil\n',
      'utf8',
    )
    expect(await resolveOriginHeadRef(repo)).toBeNull()
    expect(await isUpstreamGoneWithNoUniqueCommits(repo, '--evil')).toBe(false)
    expect(await hasWorktreeChanges(repo, '--all')).toBe(true)
    const state = await inspectWorktreeHeadState({
      worktreePath: repo,
      worktreeBranch: 'main',
      originalHeadCommit: '--all',
    })
    expect(state.commits).toBeNull()
  })
})

describe('D-H10 & D-M2: worktree lock isolation, PID reuse, and atomic unlock', () => {
  test('same-process multi-host locks are isolated and removeAgentWorktree refuses foreign live lock', async () => {
    const root = makeTempDir('wt-h10-hosts-')
    const repo = join(realpathSync(root), 'repo')
    initGitRepo(repo)
    const wt = join(repo, '.claude', 'worktrees', 'agent-h10')
    mkdirSync(join(repo, '.claude', 'worktrees'), { recursive: true })
    execFileSync('git', ['worktree', 'add', '-b', 'worktree-agent-h10', wt], {
      cwd: repo,
      stdio: 'ignore',
    })

    // Host A acquires lock
    const lockedByA = await runWithNewHostSession({}, () =>
      lockClaudeWorktree(wt, repo, 'agent-h10', 'session'),
    )
    expect(lockedByA).toBe(true)

    // Host B (different SessionHost in SAME process!) cannot steal Host A's lock
    // and cannot remove Host A's locked worktree.
    const hostBResult = await runWithNewHostSession({}, async () => {
      const lockedByB = await lockClaudeWorktree(
        wt,
        repo,
        'agent-h10',
        'session',
      )
      const removedByB = await removeAgentWorktree(
        wt,
        'worktree-agent-h10',
        repo,
      )
      return { lockedByB, removedByB }
    })
    expect(hostBResult.lockedByB).toBe(false)
    expect(hostBResult.removedByB.outcome).toBe('failed')
    expect(existsSync(wt)).toBe(true)

    // Manual non-Claude lock is also refused by removeAgentWorktree
    await runWithNewHostSession({}, () => releaseOwnWorktreeLock(wt, repo))
    // Unlock via git for clean test of manual lock
    execFileSync('git', ['worktree', 'unlock', '--', wt], {
      cwd: repo,
      stdio: 'ignore',
    })
    execFileSync(
      'git',
      ['worktree', 'lock', '--reason', 'manual user lock', '--', wt],
      { cwd: repo, stdio: 'ignore' },
    )
    const manualRemove = await removeAgentWorktree(
      wt,
      'worktree-agent-h10',
      repo,
    )
    expect(manualRemove.outcome).toBe('failed')
    expect(existsSync(wt)).toBe(true)
  })

  test('PID reuse: lock with live foreign PID but mismatched start token is reapable', async () => {
    if (process.platform === 'win32') return
    const foreignLivePid = process.ppid
    if (foreignLivePid <= 1 || foreignLivePid === process.pid) return
    const mismatched = `claude session old (pid ${foreignLivePid} start Mon Jan  1 00:00:00 1970)`
    expect(await canReapDespiteLockAsync(mismatched)).toBe(true)
    expect(await mayReleaseWorktreeLock(mismatched)).toBe(true)
    expect(canReapDespiteLock(mismatched)).toBe(true)
  })

  test('D-M2: persistActiveWorktreeSessionToProjectConfig is a no-op under ALS multi-host', async () => {
    await runWithNewHostSession({}, () => {
      // Should not throw or clobber global project config under ALS
      expect(() =>
        persistActiveWorktreeSessionToProjectConfig({
          originalCwd: '/tmp/a',
          worktreePath: '/tmp/a/.claude/worktrees/x',
          worktreeName: 'x',
          sessionId: 'sess-als',
        }),
      ).not.toThrow()
    })
  })
})

describe('D-M1: healOrphanedWorktreeDir refuses local-only work and symlinks', () => {
  test('refuses orphaned worktree containing local files besides .git', async () => {
    const root = makeTempDir('wt-m1-files-')
    const repo = join(root, 'repo')
    initGitRepo(repo)
    const wt = join(repo, '.claude', 'worktrees', 'orphan-dirty')
    mkdirSync(wt, { recursive: true })
    writeFileSync(
      join(wt, '.git'),
      `gitdir: ${join(repo, '.git', 'worktrees', 'orphan-dirty')}\n`,
      'utf8',
    )
    writeFileSync(join(wt, 'untracked.txt'), 'important local work\n', 'utf8')

    await expect(
      healOrphanedWorktreeDir(repo, wt, 'worktree-orphan-dirty'),
    ).rejects.toThrow(/cannot be verified|refusing to self-heal/i)
    expect(existsSync(join(wt, 'untracked.txt'))).toBe(true)
  })

  test('refuses orphaned worktree in local-only repo when branch has unmerged commits', async () => {
    const root = makeTempDir('wt-m1-local-commits-')
    const repo = join(root, 'repo')
    initGitRepo(repo)
    // Create branch with a commit not on main (and no remotes configured)
    execFileSync('git', ['checkout', '-b', 'worktree-orphan-commits'], {
      cwd: repo,
      stdio: 'ignore',
    })
    writeFileSync(join(repo, 'feature.txt'), 'local commit\n', 'utf8')
    execFileSync('git', ['add', 'feature.txt'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'local work'], {
      cwd: repo,
      stdio: 'ignore',
    })
    execFileSync('git', ['checkout', 'main'], { cwd: repo, stdio: 'ignore' })

    const wt = join(repo, '.claude', 'worktrees', 'orphan-commits')
    mkdirSync(wt, { recursive: true })
    writeFileSync(
      join(wt, '.git'),
      `gitdir: ${join(repo, '.git', 'worktrees', 'orphan-commits')}\n`,
      'utf8',
    )

    await expect(
      healOrphanedWorktreeDir(repo, wt, 'worktree-orphan-commits'),
    ).rejects.toThrow(/unmerged local commits/i)
    expect(existsSync(wt)).toBe(true)
  })

  test('ignores symlinked .git pointer file via resolveWorktreeGitAdminDir', async () => {
    if (process.platform === 'win32') return
    const root = makeTempDir('wt-m1-sym-')
    const repo = join(root, 'repo')
    initGitRepo(repo)
    const wt = join(repo, '.claude', 'worktrees', 'orphan-sym')
    mkdirSync(wt, { recursive: true })
    const fakePtr = join(root, 'ptr')
    writeFileSync(
      fakePtr,
      `gitdir: ${join(repo, '.git', 'worktrees', 'orphan-sym')}\n`,
      'utf8',
    )
    symlinkSync(fakePtr, join(wt, '.git'))

    expect(await healOrphanedWorktreeDir(repo, wt, 'worktree-orphan-sym')).toBe(
      false,
    )
    expect(existsSync(wt)).toBe(true)
  })
})

describe('Red-Team R4-C2, R4-H5, R4-M7, R4-L5b regressions', () => {
  test('R4-C2: safeCopyFileIntoWorktree atomically replaces hardlinked destination without truncating external target file', async () => {
    if (process.platform === 'win32') return
    const root = makeTempDir('wt-r4-c2-')
    const repo = join(root, 'repo')
    const outside = join(root, 'outside')
    initGitRepo(repo)
    mkdirSync(outside, { recursive: true })

    mkdirSync(join(repo, '.claude'), { recursive: true })
    writeFileSync(
      join(repo, '.claude', 'settings.local.json'),
      '{"copied":true}\n',
      'utf8',
    )
    writeFileSync(join(repo, '.gitignore'), 'env.local\n', 'utf8')
    writeFileSync(join(repo, '.worktreeinclude'), 'env.local\n', 'utf8')
    writeFileSync(join(repo, 'env.local'), 'SECRET=123\n', 'utf8')

    // External victim files hardlinked into the worktree destination paths
    const victimSettings = join(outside, 'victim-settings.json')
    const victimEnv = join(outside, 'victim-env.txt')
    writeFileSync(victimSettings, 'EXTERNAL_SETTINGS_DO_NOT_TRUNCATE', 'utf8')
    writeFileSync(victimEnv, 'EXTERNAL_ENV_DO_NOT_TRUNCATE', 'utf8')

    const wt = join(repo, '.claude', 'worktrees', 'hardlink-wt')
    mkdirSync(join(wt, '.claude'), { recursive: true })
    try {
      linkSync(victimSettings, join(wt, '.claude', 'settings.local.json'))
      linkSync(victimEnv, join(wt, 'env.local'))
    } catch {
      return
    }
    expect(lstatSync(victimSettings).nlink).toBe(2)
    expect(lstatSync(victimEnv).nlink).toBe(2)

    await performPostCreationSetup(repo, wt)

    // External hardlinked victim files MUST remain 100% intact (NEVER truncated to 0 bytes!)
    expect(readFileSync(victimSettings, 'utf8')).toBe(
      'EXTERNAL_SETTINGS_DO_NOT_TRUNCATE',
    )
    expect(readFileSync(victimEnv, 'utf8')).toBe('EXTERNAL_ENV_DO_NOT_TRUNCATE')
    expect(lstatSync(victimSettings).nlink).toBe(1)
    expect(lstatSync(victimEnv).nlink).toBe(1)

    // Worktree files now have fresh nlink=1 inodes with copied content, zero leftover .tmp files
    expect(
      readFileSync(join(wt, '.claude', 'settings.local.json'), 'utf8'),
    ).toBe('{"copied":true}\n')
    expect(readFileSync(join(wt, 'env.local'), 'utf8')).toBe('SECRET=123\n')
    expect(lstatSync(join(wt, '.claude', 'settings.local.json')).nlink).toBe(1)
    expect(lstatSync(join(wt, 'env.local')).nlink).toBe(1)
    expect(readdirSync(join(wt, '.claude')).some(f => f.includes('.tmp'))).toBe(
      false,
    )
    expect(readdirSync(wt).some(f => f.includes('.tmp'))).toBe(false)
  })

  test('R4-H5: lock-op guard fails closed on timeout, reaps dead-PID guard, and sweeps never delete live same-host background agent worktrees', async () => {
    const root = makeTempDir('wt-r4-h5-')
    const repo = join(realpathSync(root), 'repo')
    initGitRepo(repo)

    // 1. Live guard file blocks acquisition & fails closed instead of running unlocked
    const wtGuard = join(repo, '.claude', 'worktrees', 'guard-wt')
    mkdirSync(join(repo, '.claude', 'worktrees'), { recursive: true })
    execFileSync(
      'git',
      ['worktree', 'add', '-b', 'worktree-guard-wt', wtGuard],
      {
        cwd: repo,
        stdio: 'ignore',
      },
    )
    const adminDir = join(repo, '.git', 'worktrees', 'guard-wt')
    const guardFile = join(adminDir, 'claude-lock-op.lock')
    writeFileSync(
      guardFile,
      `${JSON.stringify({ pid: process.pid })}\n`,
      'utf8',
    )
    const lockedWhileGuarded = await lockClaudeWorktree(
      wtGuard,
      repo,
      'guard-wt',
      'session',
      { guardTimeoutMs: 60 },
    )
    expect(lockedWhileGuarded).toBe(false)
    expect(existsSync(guardFile)).toBe(true)

    const releaseWhileGuarded = await releaseWorktreeLockIfReapable(
      wtGuard,
      repo,
      { guardTimeoutMs: 60 },
    )
    expect(releaseWhileGuarded).toEqual({ unlocked: false, unreadable: true })
    expect(existsSync(guardFile)).toBe(true)

    // 2. Dead-PID guard file is cleanly reaped and lock acquisition succeeds
    writeFileSync(guardFile, `${JSON.stringify({ pid: 999999991 })}\n`, 'utf8')
    const lockedAfterDeadGuard = await lockClaudeWorktree(
      wtGuard,
      repo,
      'guard-wt',
      'session',
      { guardTimeoutMs: 250 },
    )
    expect(lockedAfterDeadGuard).toBe(true)

    // 3. unlockAgentWorktree cleans activeInProcessLocks when called directly (R4-L5b)
    await unlockAgentWorktree(wtGuard, repo)
    const relocked = await lockClaudeWorktree(
      wtGuard,
      repo,
      'guard-wt',
      'agent',
    )
    expect(relocked).toBe(true)
    await unlockAgentWorktree(wtGuard, repo)

    // 4. Same-host live background agent worktree is NOT reapable by cleanupStaleAgentWorktrees or reapJobWorktreeIfSafe
    const origCwd = getCwd()
    try {
      setCwdState(repo)
      setOriginalCwd(repo)
      setProjectRoot(repo)

      const slug = 'agent-a0123456789abcdef'
      const created = await createAgentWorktree(slug)
      expect(created.ownerToken).toBeDefined()

      const lockFile = join(repo, '.git', 'worktrees', slug, 'locked')
      const lockReason = readFileSync(lockFile, 'utf8').trim()
      // Default allowSameHostAgent is false -> live same-host agent lock is NOT reapable!
      expect(canReapDespiteLock(lockReason)).toBe(false)
      expect(await canReapDespiteLockAsync(lockReason)).toBe(false)
      // Matching expectedOwnerToken IS allowed
      expect(
        await canReapDespiteLockAsync(lockReason, {
          expectedOwnerToken: created.ownerToken,
        }),
      ).toBe(true)

      // Backdate mtime past cutoff
      const past = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000)
      utimesSync(created.worktreePath, past, past)
      const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)

      expect(await cleanupStaleAgentWorktrees(cutoff)).toBe(0)
      expect(existsSync(created.worktreePath)).toBe(true)
      expect(
        await reapJobWorktreeIfSafe({
          worktreePath: created.worktreePath,
          worktreeBranch: created.worktreeBranch,
          originCwd: repo,
          cutoff,
        }),
      ).toBe(false)
      expect(existsSync(created.worktreePath)).toBe(true)

      // Wrong expectedOwnerToken fails, matching ownerToken succeeds
      const wrongRemove = await removeAgentWorktree(
        created.worktreePath,
        created.worktreeBranch,
        repo,
        false,
        'agent_tool',
        undefined,
        undefined,
        undefined,
        'wrong-token',
      )
      expect(wrongRemove.outcome).toBe('failed')
      expect(existsSync(created.worktreePath)).toBe(true)

      const rightRemove = await removeAgentWorktree(
        created.worktreePath,
        created.worktreeBranch,
        repo,
        false,
        'agent_tool',
        undefined,
        undefined,
        undefined,
        created.ownerToken,
      )
      expect(rightRemove.outcome).toBe('removed')
      expect(existsSync(created.worktreePath)).toBe(false)
    } finally {
      setCwdState(origCwd)
      setOriginalCwd(origCwd)
      setProjectRoot(origCwd)
    }
  })

  test('R4-M7: assertWorktreeCreateContainment handles mixed canonical/symlinked ancestor spellings and case-insensitive paths safely', async () => {
    if (process.platform === 'win32') return
    const root = makeTempDir('wt-r4-m7-')
    const realRoot = realpathSync(root)
    const aliasRoot = join(realRoot, 'alias-link')
    const actualContainer = join(realRoot, 'actual-container')
    const repoReal = join(actualContainer, 'repo')
    const wtReal = join(repoReal, '.claude', 'worktrees', 'mixed-slug')
    mkdirSync(wtReal, { recursive: true })
    symlinkSync(actualContainer, aliasRoot, 'dir')

    const repoAliased = join(aliasRoot, 'repo')
    const wtAliased = join(repoAliased, '.claude', 'worktrees', 'mixed-slug')

    // Mixed spellings above repoRoot must succeed when .claude/worktrees/slug are plain dirs
    await expect(
      assertWorktreeCreateContainment(wtAliased, repoReal),
    ).resolves.toBeUndefined()
    await expect(
      assertWorktreeCreateContainment(wtReal, repoAliased),
    ).resolves.toBeUndefined()

    // Symlinked .claude under mixed spelling MUST still be rejected
    const evilRepoReal = join(actualContainer, 'evil-repo')
    const outside = join(realRoot, 'outside')
    mkdirSync(evilRepoReal, { recursive: true })
    mkdirSync(join(outside, 'worktrees', 'slug'), { recursive: true })
    symlinkSync(outside, join(evilRepoReal, '.claude'), 'dir')
    const evilWtAliased = join(
      aliasRoot,
      'evil-repo',
      '.claude',
      'worktrees',
      'slug',
    )
    await expect(
      assertWorktreeCreateContainment(evilWtAliased, evilRepoReal),
    ).rejects.toThrow(/symlink/i)

    // Case-insensitive APFS check on macOS: mixed-case subdir should not false-reject
    if (process.platform === 'darwin') {
      const subDir = join(wtReal, 'SubDir')
      mkdirSync(subDir, { recursive: true })
      const probeFile = join(subDir, 'File.txt')
      writeFileSync(probeFile, 'ok', 'utf8')
      // Only assert if filesystem is actually case-insensitive
      if (existsSync(join(wtReal, 'subdir', 'file.txt'))) {
        expect(
          await isUnsafeWorktreeWriteDestination(
            join(wtReal, 'subdir', 'file.txt'),
            wtReal,
            wtReal,
          ),
        ).toBe(false)
      }
    }
  })

  test('R4-L5b: restoreWorktreeConfigExtension uses async canReapDespiteLockAsync', () => {
    const src = readFileSync(
      join(import.meta.dir, '../worktree/locksAndConfig.ts'),
      'utf8',
    )
    const start = src.indexOf(
      'export async function restoreWorktreeConfigExtension',
    )
    expect(start).toBeGreaterThan(-1)
    const body = src.slice(start, start + 1500)
    expect(body).toContain('await canReapDespiteLockAsync(row.lockReason)')
    expect(body).not.toContain('canReapDespiteLock(row.lockReason)')
  })
})

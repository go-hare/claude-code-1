import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  _resetBashEditDiffRepoBudgetForTesting,
  awaitBashEditDiffWithAbort,
  BASH_EDIT_DIFF_MAX_HARD_FAILURES,
  BASH_EDIT_DIFF_MAX_SLOW_FAILURES,
  createSimpleLinuxDirWatcher,
  hasBashEditDiffGivenUpOnRepo,
  readObservedFileOrLink,
  reattachRecreatedLinuxDirWatch,
  recordBashEditDiffHardFailure,
  recordBashEditDiffQuickSuccess,
  recordBashEditDiffSlowFailure,
  resolveRecordedBeforeContent,
} from '../bashEditDiff.js'
import { interpretCommandResult } from '../commandSemantics.js'
import {
  PERMISSION_YIELD_BUDGET_MS,
  permissionYieldClock,
  runWithPermissionYield,
  drivePermissionYieldGenerator,
  yieldMap,
} from '../pathValidation.js'
import {
  buildMacOsContainerExclusionLines,
  getMacOsContainerExclusionPaths,
  RG_AVAILABILITY_CHECK,
} from '../../../utils/bash/ShellSnapshot.js'
import {
  formatPowerShellSpawnError,
  isPowerShellParserOverlapEnabled,
  runPowerShellParseAttempts,
} from '../../../utils/powershell/parser.js'
import {
  LinuxSandboxPidTracker,
  runSandboxedPostCommandCleanup,
} from '../../../utils/sandbox/adapter/gitDirGuard.js'
import {
  classifyMacOsSandboxApplyFailure,
  formatMacOsSandboxApplyFailureMessage,
} from '../../../utils/sandbox/sandbox-adapter.js'
import {
  detectGitOperation,
  isGhApiPrCreateCommand,
  isGhPrAlreadyInTargetState,
  parseRefFromCommand,
} from '../../shared/gitOperationTracking.js'

describe('Wave 2B (2.1.334) — Bash, PowerShell, Sandbox & Git Operation Tracking', () => {
  // ── #24: Linux symlink readFileState not falsely shown as edited ─────────
  describe('#24: Bash edit diff symlink handling', () => {
    let tempDir: string
    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), 'cu-334-24-'))
    })
    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true })
    })

    test('readObservedFileOrLink identifies symlink via O_NOFOLLOW/readlink instead of following target', async () => {
      const targetPath = join(tempDir, 'real.txt')
      const linkPath = join(tempDir, 'link.txt')
      writeFileSync(targetPath, 'target file content\n', 'utf8')
      symlinkSync(targetPath, linkPath)

      const observed = await readObservedFileOrLink(
        linkPath,
        1024 * 1024,
        'linux',
      )
      expect(observed).toEqual({ link: Buffer.from(targetPath, 'utf8') })

      const regular = await readObservedFileOrLink(
        targetPath,
        1024 * 1024,
        'linux',
      )
      expect(Buffer.isBuffer(regular)).toBe(true)
      if (Buffer.isBuffer(regular)) {
        expect(regular.toString('utf8')).toBe('target file content\n')
      }
    })

    test('resolveRecordedBeforeContent excludes readFileState entries marked as symlinks', () => {
      const absLink = join(tempDir, 'link.txt')
      const readFileState = new Map([
        [absLink, { content: 'target file content\n', timestamp: 100 }],
      ])

      const withSymlink = resolveRecordedBeforeContent({
        repoRoot: tempDir,
        paths: ['link.txt'],
        symlinkPaths: new Set(['link.txt']),
        readFileState,
        commandStartedAt: 200,
      })
      expect(withSymlink.before.has('link.txt')).toBe(false)
      expect(withSymlink.fromHost.has('link.txt')).toBe(false)
      expect(withSymlink.needsGitLookup).toEqual(['link.txt'])

      const withoutSymlink = resolveRecordedBeforeContent({
        repoRoot: tempDir,
        paths: ['link.txt'],
        symlinkPaths: new Set(),
        readFileState,
        commandStartedAt: 200,
      })
      expect(withoutSymlink.before.get('link.txt')?.toString('utf8')).toBe(
        'target file content\n',
      )
      expect(withoutSymlink.fromHost.has('link.txt')).toBe(true)
    })
  })

  // ── #71: Esc aborts waiting for slow Bash edit diff ──────────────────────
  describe('#71: awaitBashEditDiffWithAbort stops slow diff wait on Esc', () => {
    test('immediately returns fallback when AbortSignal fires', async () => {
      const ac = new AbortController()
      let resolvedAfterAbort = false
      const slowDiff = new Promise<string | undefined>(resolve => {
        const t = setTimeout(() => {
          resolvedAfterAbort = true
          resolve('late-diff')
        }, 5_000)
        t.unref?.()
      })
      const start = performance.now()
      setTimeout(() => ac.abort(), 15)
      const result = await awaitBashEditDiffWithAbort(
        slowDiff,
        undefined,
        ac.signal,
      )
      expect(result).toBeUndefined()
      expect(resolvedAfterAbort).toBe(false)
      expect(performance.now() - start).toBeLessThan(1_000)
    })

    test('returns fallback immediately when signal is already aborted', async () => {
      const ac = new AbortController()
      ac.abort()
      const result = await awaitBashEditDiffWithAbort(
        Promise.resolve('should-not-win' as string | undefined),
        undefined,
        ac.signal,
      )
      expect(result).toBeUndefined()
    })
  })

  // ── #275: Linux Bash edit diff reattaches watch on recreated directory ───
  describe('#275: recreated Linux directory watch reattachment', () => {
    let tempDir: string
    beforeEach(() => {
      tempDir = mkdtempSync(join(tmpdir(), 'cu-334-275-'))
    })
    afterEach(() => {
      rmSync(tempDir, { recursive: true, force: true })
    })

    test('reattaches watcher when directory is removed and recreated with new files', async () => {
      const realTempDir = realpathSync(tempDir)
      const subDir = join(realTempDir, 'build')
      mkdirSync(subDir, { recursive: true })
      const changedPaths: string[] = []
      const state = createSimpleLinuxDirWatcher(realTempDir, realTempDir, p =>
        changedPaths.push(p),
      )
      expect(state.attachWatch(realTempDir)).toBe(true)
      expect(state.attachWatch(subDir)).toBe(true)

      // Remove directory, trigger reattach while ENOENT, then recreate within recheck window
      rmSync(subDir, { recursive: true, force: true })
      const recreatedFile = join(subDir, 'output.txt')
      const reattachPromise = reattachRecreatedLinuxDirWatch(state, subDir, 30)
      mkdirSync(subDir, { recursive: true })
      writeFileSync(recreatedFile, 'fresh content\n', 'utf8')
      await reattachPromise

      expect(state.watchers.has(subDir)).toBe(true)
      expect(changedPaths).toContain(recreatedFile)

      for (const w of state.watchers.values()) w.close()
    })
  })

  // ── #301: Per-repo failure budget gives up after 8 slow failures ─────────
  describe('#301: Bash edit diff per-repo failure budget', () => {
    beforeEach(() => {
      _resetBashEditDiffRepoBudgetForTesting()
    })
    afterEach(() => {
      _resetBashEditDiffRepoBudgetForTesting()
    })

    test('gives up on repo after 8 slow failures with no quick success', () => {
      const repo = '/tmp/huge-monorepo-301'
      expect(BASH_EDIT_DIFF_MAX_SLOW_FAILURES).toBe(8)
      expect(BASH_EDIT_DIFF_MAX_HARD_FAILURES).toBe(2)

      for (let i = 1; i < BASH_EDIT_DIFF_MAX_SLOW_FAILURES; i++) {
        // Returns true while still within retry budget (1..7)
        expect(recordBashEditDiffSlowFailure(repo)).toBe(true)
        expect(hasBashEditDiffGivenUpOnRepo(repo)).toBe(false)
      }
      // 8th slow failure exhausts the budget → returns false and gives up
      expect(recordBashEditDiffSlowFailure(repo)).toBe(false)
      expect(hasBashEditDiffGivenUpOnRepo(repo)).toBe(true)
    })

    test('quick success resets consecutive slow-failure counter', () => {
      const repo = '/tmp/monorepo-quick-301'
      for (let i = 0; i < 6; i++) {
        recordBashEditDiffSlowFailure(repo)
      }
      recordBashEditDiffQuickSuccess(repo)
      for (let i = 0; i < 6; i++) {
        expect(recordBashEditDiffSlowFailure(repo)).toBe(true)
      }
      expect(hasBashEditDiffGivenUpOnRepo(repo)).toBe(false)
    })

    test('hard failures give up after 2 consecutive hard errors', () => {
      const repo = '/tmp/broken-git-301'
      recordBashEditDiffHardFailure(repo)
      expect(hasBashEditDiffGivenUpOnRepo(repo)).toBe(false)
      recordBashEditDiffHardFailure(repo)
      expect(hasBashEditDiffGivenUpOnRepo(repo)).toBe(true)
    })
  })

  // ── #309: Cooperative yield during Bash permission path validation ───────
  describe('#309: cooperative yield in permission path validation', () => {
    test('yields to the event loop when work exceeds PERMISSION_YIELD_BUDGET_MS', async () => {
      expect(PERMISSION_YIELD_BUDGET_MS).toBe(50)
      const origNow = permissionYieldClock.now
      let fakeNow = 0
      permissionYieldClock.now = () => {
        fakeNow += 30
        return fakeNow
      }
      try {
        let immediateFired = false
        setImmediate(() => {
          immediateFired = true
        })

        let premiseChecks = 0
        const items = Array.from({ length: 10 }, (_, i) => i)
        const mapped = await runWithPermissionYield(
          () => {
            premiseChecks++
            return { cwd: '/tmp' }
          },
          () => drivePermissionYieldGenerator(yieldMap(items, x => x * 2)),
        )
        expect(mapped).toEqual(items.map(x => x * 2))
        expect(immediateFired).toBe(true)
        expect(premiseChecks).toBeGreaterThanOrEqual(2)
      } finally {
        permissionYieldClock.now = origNow
      }
    })
  })

  // ── #331 (ShellSnapshot part): macOS Containers exclusions for find/grep ─
  describe('#331 (ShellSnapshot): macOS Containers exclusions for find/grep', () => {
    test('generates ~/Library/Containers and ~/Library/Group Containers exclusion lines on macos', () => {
      const paths = getMacOsContainerExclusionPaths('macos', '/Users/alice')
      expect(paths).toContain('/Users/alice/Library/Containers')
      expect(paths).toContain('/Users/alice/Library/Group Containers')

      const findLines = buildMacOsContainerExclusionLines('find', paths).join(
        '\n',
      )
      const grepLines = buildMacOsContainerExclusionLines('grep', paths).join(
        '\n',
      )
      expect(findLines).toContain('Library/Containers')
      expect(findLines).toContain('Library/Group Containers')
      expect(grepLines).toContain('Library/Containers')
      expect(grepLines).toContain('Library/Group Containers')
    })

    test('returns empty paths on non-macos platforms', () => {
      expect(getMacOsContainerExclusionPaths('linux', '/home/alice')).toEqual(
        [],
      )
      expect(buildMacOsContainerExclusionLines('find', [])).toEqual([])
    })
  })

  // ── #508: Leading VAR=val before grep/rg/diff/git diff (except after &&) ─
  describe('#508: commandSemantics with leading env var assignments', () => {
    test('treats exit code 1 as non-error for LC_ALL=C grep / rg / diff / git diff', () => {
      for (const cmd of [
        'LC_ALL=C grep foo file.txt',
        'LANG=C rg pattern src/',
        'LC_ALL=C diff a.txt b.txt',
        'GIT_PAGER=cat git diff --quiet HEAD',
      ]) {
        const res = interpretCommandResult(cmd, 1, '', '')
        expect(res.isError).toBe(false)
      }
    })

    test('does NOT treat exit code 1 as benign when preceded by &&', () => {
      const res = interpretCommandResult(
        'test -f a.txt && LC_ALL=C grep foo a.txt',
        1,
        '',
        '',
      )
      expect(res.isError).toBe(true)
    })
  })

  // ── #516: Quote hash and typeset in ShellSnapshot rg availability check ──
  describe('#516: ShellSnapshot quotes hash and typeset against user aliases', () => {
    test('RG_AVAILABILITY_CHECK uses single-quoted hash and typeset', () => {
      expect(RG_AVAILABILITY_CHECK).toContain("'hash'")
      expect(RG_AVAILABILITY_CHECK).toContain("'typeset'")
      expect(RG_AVAILABILITY_CHECK).not.toMatch(/(?<!')hash(?!=)/)
    })
  })

  // ── #278: Single sandbox post-command cleanup pass on Linux ──────────────
  describe('#278: Linux sandbox PID tracker avoids doubled post-command pause', () => {
    test('hasEnded observes exited pid and runs cleanupAfterCommand once without scrubAfterCommand', async () => {
      let checks = 0
      const tracker = new LinuxSandboxPidTracker({
        pid: 4242,
        startTime: '12345',
        ops: {
          statSync: () => {
            checks++
            return checks === 1
              ? '4242 (bwrap) S 1 1 1 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0 12345'
              : undefined
          },
          exists: () => false,
          sleepSync: () => {},
        },
      })

      let cleanupCalls = 0
      let scrubCalls = 0
      const res = await runSandboxedPostCommandCleanup({
        childExited: true,
        tracker,
        cleanupAfterCommand: () => {
          cleanupCalls++
        },
        scrubAfterCommand: () => {
          scrubCalls++
        },
      })
      expect(res).toEqual({ scrubCalls: 0, cleanupCalls: 1 })
      expect(cleanupCalls).toBe(1)
      expect(scrubCalls).toBe(0)
    })
  })

  // ── #302: macOS sandbox_apply EPERM names another sandbox as likely cause ─
  describe('#302: macOS sandbox_apply Operation not permitted message', () => {
    test('classifies sandbox_apply EPERM and mentions another macOS sandbox', () => {
      const failure = classifyMacOsSandboxApplyFailure(
        'sandbox-exec: sandbox_apply: Operation not permitted',
        1,
      )
      expect(failure).toBeDefined()
      const msg = formatMacOsSandboxApplyFailureMessage(failure!)
      expect(msg.toLowerCase()).toContain('another macos sandbox')
    })

    test('returns undefined for unrelated errors or zero exit code', () => {
      expect(
        classifyMacOsSandboxApplyFailure('command not found', 1),
      ).toBeUndefined()
      expect(
        classifyMacOsSandboxApplyFailure(
          'sandbox_apply: Operation not permitted',
          0,
        ),
      ).toBeUndefined()
    })
  })

  // ── #154: CLAUDE_CODE_DISABLE_POWERSHELL_PARSER_OVERLAP=1 ────────────────
  describe('#154: CLAUDE_CODE_DISABLE_POWERSHELL_PARSER_OVERLAP=1', () => {
    const origVal = process.env.CLAUDE_CODE_DISABLE_POWERSHELL_PARSER_OVERLAP
    afterEach(() => {
      if (origVal === undefined) {
        delete process.env.CLAUDE_CODE_DISABLE_POWERSHELL_PARSER_OVERLAP
      } else {
        process.env.CLAUDE_CODE_DISABLE_POWERSHELL_PARSER_OVERLAP = origVal
      }
    })

    test('disables parser overlap when env var is 1 and aborts first attempt before retry starts', async () => {
      delete process.env.CLAUDE_CODE_DISABLE_POWERSHELL_PARSER_OVERLAP
      expect(isPowerShellParserOverlapEnabled()).toBe(true)

      process.env.CLAUDE_CODE_DISABLE_POWERSHELL_PARSER_OVERLAP = '1'
      expect(isPowerShellParserOverlapEnabled()).toBe(false)

      const events: string[] = []
      let attemptNum = 0
      const result = await runPowerShellParseAttempts({
        pwshPath: 'pwsh',
        args: ['-NoProfile'],
        input: 'Get-Date',
        parseTimeoutMs: 25,
        allowOverlap: false,
        spawnAttempt: async ({ signal }) => {
          const id = ++attemptNum
          events.push(`start-${id}`)
          if (id === 1) {
            signal.addEventListener('abort', () => events.push('abort-1'), {
              once: true,
            })
            return {
              stdout: '',
              stderr: '',
              timedOut: true,
              failed: true,
              exitCode: 1,
            }
          }
          return {
            stdout: '{"ok":true}',
            stderr: '',
            timedOut: false,
            failed: false,
            exitCode: 0,
          }
        },
      })

      expect(result.code).toBe(0)
      expect(result.stdout).toBe('{"ok":true}')
      expect(events).toEqual(['start-1', 'abort-1', 'start-2'])
    })
  })

  // ── #450: PowerShell spawn error hides -EncodedCommand base64 dump ───────
  describe('#450: PowerShell spawn error omits -EncodedCommand payload', () => {
    test('returns compact errno code for execa error and strips -EncodedCommand from plain errors', () => {
      const hugeBase64 = 'A'.repeat(4000)
      const execaErr = Object.assign(
        new Error(
          `Command failed with ENOENT: pwsh -NoProfile -EncodedCommand ${hugeBase64}`,
        ),
        {
          code: 'ENOENT',
          shortMessage: `Command failed with ENOENT: pwsh -NoProfile -EncodedCommand ${hugeBase64}`,
        },
      )
      const formattedExeca = formatPowerShellSpawnError(execaErr)
      expect(formattedExeca).toBe('ENOENT')
      expect(formattedExeca).not.toContain('EncodedCommand')

      const plainErr = new Error(
        `spawn failed: pwsh -NoProfile -EncodedCommand ${hugeBase64}`,
      )
      const formattedPlain = formatPowerShellSpawnError(plainErr)
      expect(formattedPlain).toContain('-EncodedCommand [omitted]')
      expect(formattedPlain).not.toContain('AAAA')
    })
  })

  // ── #209 & #272: Git operation tracking (gh api PR create, flags, PR state)
  describe('#209 & #272: gitOperationTracking PR creation, branch parsing & already-merged PRs', () => {
    test('#209: detects multi-line, quoted-path, and --input gh api PR creations', () => {
      expect(
        isGhApiPrCreateCommand(
          `gh api \\\n  "repos/acme/app/pulls" \\\n  --input payload.json`,
        ),
      ).toBe(true)
      expect(
        isGhApiPrCreateCommand(
          `gh api 'repos/{owner}/{repo}/pulls' -f title="feat" -f head=b -f base=main`,
        ),
      ).toBe(true)
      expect(
        isGhApiPrCreateCommand(`gh api repos/acme/app/pulls --method GET`),
      ).toBe(false)
    })

    test('#272: parseRefFromCommand ignores flag values and punctuation', () => {
      expect(
        parseRefFromCommand(
          'git merge -m "merge message" feature/auth',
          'merge',
        ),
      ).toBe('feature/auth')
      expect(
        parseRefFromCommand('git merge -X theirs --no-ff release-1.2', 'merge'),
      ).toBe('release-1.2')
      expect(parseRefFromCommand('git merge --abort', 'merge')).toBeUndefined()
      expect(
        parseRefFromCommand('git merge --no-ff ; echo done', 'merge'),
      ).toBeUndefined()
    })

    test('#272: marks already-merged and already-closed PRs as unchanged (changed: false)', () => {
      const mergedOut =
        '! Pull request acme/app#42 (Fix bug) was already merged'
      const closedOut = '! Pull request acme/app#42 (Fix bug) is already closed'
      expect(isGhPrAlreadyInTargetState('merged', 42, mergedOut)).toBe(true)
      expect(isGhPrAlreadyInTargetState('closed', 42, closedOut)).toBe(true)
      expect(
        isGhPrAlreadyInTargetState('merged', 42, '✓ Merged pull request #42'),
      ).toBe(false)

      const op = detectGitOperation('gh pr merge 42', mergedOut)
      expect(op?.pr?.action).toBe('merged')
      expect(op?.pr?.changed).toBe(false)
    })
  })
})

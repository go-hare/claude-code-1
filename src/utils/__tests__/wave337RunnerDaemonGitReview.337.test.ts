import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ToolPermissionContext } from '../../Tool.js'
import {
  REVIEW_MD_EXTRA_BYTES,
  REVIEW_MD_MAX_BYTES,
  findReviewMd,
  isSafeFolderSegment,
  reviewMdSection,
} from '../../commands/review/reviewMd.js'
import {
  FEEDBACK_BUNDLE_TRANSCRIPT_PROBLEM_COPY,
  createFeedbackSendStore,
  resolveFeedbackCloseMessage,
  runFeedbackSubmitWithRecovery,
  submitFeedback,
} from '../../components/Feedback.js'
import {
  buildFeedbackSendOptions,
  formatDraftMeta,
} from '../../components/FeedbackDrafts.js'
import { stopBgJobHandler } from '../../daemon/bgHandlers.js'
import {
  type AttachStallWatchdogState,
  stepAttachStallWatchdog,
} from '../../daemon/bgManager.js'
import { formatBgAttachHeldExitNotice } from '../../daemon/clientAttach.js'
import { evaluateDaemonUpgradePoll } from '../../daemon/main.js'
import {
  buildExplicitLastPromptEntry,
  sliceParentMessagesBeforeBackground,
  snapshotParentTranscript,
} from '../../daemon/snapshotParentTranscript.js'
import { createOutcomeBranch } from '../../self-hosted-runner/gitPrepare.js'
import {
  METRICS_PREFIX,
  createRunnerHealthState,
  renderPrometheusMetrics,
} from '../../self-hosted-runner/healthMetrics.js'
import { buildRunnerHostPosture } from '../../self-hosted-runner/hostConfig.js'
import { classifyConflictError } from '../../self-hosted-runner/runnerApi.js'
import {
  createActivityPipeState,
  handleActivityLine,
} from '../../self-hosted-runner/sessionActivity.js'
import { TAKEN_EXIT_CODES } from '../../self-hosted-runner/sessionHandler.js'
import {
  applyGitSshRewrites,
  canonicalizeBitbucketHost,
} from '../../self-hosted-runner/sessionHooks.js'
import {
  SEND_FEEDBACK_DESCRIPTION,
  SEND_FEEDBACK_PROMPT,
} from '../../tools/SendFeedbackTool/constants.js'
import {
  detectGhApiPrMerge,
  detectGhApiPrOperation,
  parseGhApiCalls,
} from '../../tools/shared/gitOperationTracking.js'
import {
  STRICT_DURATION_RE,
  parseTableCell,
  parseTableWithHeaderDetection,
} from '../charts/parseTableCells.js'
import {
  checkFeedbackDraftTranscriptAvailability,
  listFeedbackDrafts,
} from '../feedbackDrafts/writeDraft.js'
import {
  RAW_GIT_DIFF_FLAGS,
  canonicalizeGitRemoteHost,
  normalizeGitRemoteUrl,
} from '../git.js'
import { parseRawDiffToToolUseDiff } from '../gitDiff.js'
import { extractRelativeGlobSearchScope } from '../glob.js'
import { describeHybridCollector } from '../telemetry/hybridCollector.js'
import { parseVcsRepositoryAttributes } from '../telemetry/vcsRepositoryAttributes.js'
import { removeWorktreeDirectoryNonBlocking } from '../worktree/cleanupAndReaping.js'
import {
  inspectWorktreeExitState,
  isWorktreeRegistrationRaceError,
  recheckWorktreeBeforeRemoval,
  retryOnWorktreeRegistrationRace,
} from '../worktree/gitRefsAndInspection.js'
import { codeChangeProviderFromHostname } from '../worktree/prAndTmux.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function initGitRepo(dir: string): void {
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
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

describe('Wave 1C — Self-Hosted Runner (#15, #82/#86, #321, #390, #400)', () => {
  test('#15: classifyConflictError distinguishes session_not_active (over) vs epoch_conflict (taken)', () => {
    expect(
      classifyConflictError({
        httpStatus: 409,
        errorType: 'session_not_active',
      }),
    ).toBe('over')
    expect(
      classifyConflictError({
        httpStatus: 409,
        errorType: 'epoch_conflict',
      }),
    ).toBe('taken')
    expect(classifyConflictError({ httpStatus: 409, errorType: 'other' })).toBe(
      undefined,
    )
    expect(
      classifyConflictError({
        httpStatus: 500,
        errorType: 'epoch_conflict',
      }),
    ).toBe(undefined)
    expect(TAKEN_EXIT_CODES.has(1)).toBe(true)
    expect(TAKEN_EXIT_CODES.has(129)).toBe(true)
    expect(TAKEN_EXIT_CODES.has(130)).toBe(true)
    expect(TAKEN_EXIT_CODES.has(143)).toBe(true)
    expect(TAKEN_EXIT_CODES.has(0)).toBe(false)
  })

  test('#82 & #86: ssh.bitbucket.org & altssh.bitbucket.org canonicalize and rewrite HTTPS bitbucket.org URLs', () => {
    expect(canonicalizeBitbucketHost('ssh.bitbucket.org')).toBe('bitbucket.org')
    expect(canonicalizeBitbucketHost('altssh.bitbucket.org')).toBe(
      'bitbucket.org',
    )
    expect(canonicalizeBitbucketHost('SSH.BITBUCKET.ORG')).toBe('bitbucket.org')
    expect(canonicalizeBitbucketHost('github.com')).toBe('github.com')

    expect(
      applyGitSshRewrites('https://bitbucket.org/acme/widget.git', [
        'ssh.bitbucket.org',
      ]),
    ).toBe('git@ssh.bitbucket.org:acme/widget')

    expect(
      applyGitSshRewrites('https://bitbucket.org/acme/widget', [
        'altssh.bitbucket.org',
      ]),
    ).toBe('git@altssh.bitbucket.org:acme/widget')

    expect(
      applyGitSshRewrites('https://bitbucket.org/acme/widget.git', [
        'bitbucket.org',
      ]),
    ).toBe('git@bitbucket.org:acme/widget')
  })

  test('#321: createOutcomeBranch falls back on resumed session unless local branch has unpushed commits', async () => {
    const repo = makeTempDir('wave337-outcome-branch-')
    initGitRepo(repo)
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()
    execFileSync('git', ['checkout', '--detach', headSha], {
      cwd: repo,
      stdio: 'ignore',
    })

    // Case 1: local branch does not exist, startPoint invalid -> falls back and creates branch at HEAD
    const debug1: string[] = []
    await createOutcomeBranch(
      repo,
      'claude/resumed-fallback',
      msg => debug1.push(msg),
      undefined,
      false,
      'refs/remotes/origin/does-not-exist',
    )
    const activeBranch1 = execFileSync('git', ['branch', '--show-current'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()
    expect(activeBranch1).toBe('claude/resumed-fallback')

    // Case 2: local branch has unpushed commits (not ancestor of detached HEAD) -> must NOT clobber
    writeFileSync(join(repo, 'unpushed.txt'), 'keep me\n', 'utf8')
    execFileSync('git', ['add', 'unpushed.txt'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'local unpushed'], {
      cwd: repo,
      stdio: 'ignore',
    })
    const unpushedSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()
    execFileSync('git', ['checkout', '--detach', headSha], {
      cwd: repo,
      stdio: 'ignore',
    })

    const debug2: string[] = []
    await createOutcomeBranch(
      repo,
      'claude/resumed-fallback',
      msg => debug2.push(msg),
      undefined,
      false,
      'refs/remotes/origin/does-not-exist',
    )
    const preservedSha = execFileSync(
      'git',
      ['rev-parse', 'refs/heads/claude/resumed-fallback'],
      { cwd: repo, encoding: 'utf8' },
    ).trim()
    expect(preservedSha).toBe(unpushedSha)
  })

  test('#390: system/ready_idle fires onReadyIdle and Prometheus metrics expose ready_idle_sessions gauge', () => {
    const readyIdleCalls: boolean[] = []
    const state = createActivityPipeState()
    const handlers = {
      onReadyIdle: (ready: boolean) => readyIdleCalls.push(ready),
      workerEpoch: 2,
    }
    handleActivityLine(
      JSON.stringify({ type: 'system', subtype: 'ready_idle' }),
      state,
      handlers,
    )
    expect(readyIdleCalls).toEqual([true])

    // Subsequent assistant work clears readyIdle
    handleActivityLine(
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      }),
      state,
      handlers,
    )
    expect(readyIdleCalls).toEqual([true, false])

    const health = createRunnerHealthState({
      runnerId: 'runner-1',
      version: '2.1.337',
      clientLabel: 'test',
      capacity: 4,
    })
    health.readyIdleSessions = 2
    const metrics = renderPrometheusMetrics(health, Date.now())
    expect(metrics).toContain(
      `# HELP ${METRICS_PREFIX}_ready_idle_sessions Those of ${METRICS_PREFIX}_initializing_sessions whose Claude Code has reported that it is loaded with nothing to run, and has started no work and written no message since.`,
    )
    expect(metrics).toContain(
      `# TYPE ${METRICS_PREFIX}_ready_idle_sessions gauge`,
    )
    expect(metrics).toContain(`${METRICS_PREFIX}_ready_idle_sessions 2`)
  })

  test('#400: buildRunnerHostPosture reports third_party_provider, host_default_mode, and managed_disables_auto_mode', () => {
    const posture = buildRunnerHostPosture(
      {
        files: new Map([
          [
            'settings.json',
            {
              buf: Buffer.from(
                JSON.stringify({
                  permissions: { defaultMode: 'plan' },
                }),
              ),
              mode: 0o600,
            },
          ],
        ]),
      },
      {
        permissions: {
          defaultMode: 'acceptEdits',
          disableAutoMode: 'disable',
        },
      },
      { CLAUDE_CODE_USE_BEDROCK: '1' },
    )
    expect(posture.third_party_provider).toBe(true)
    expect(posture.host_default_mode).toBe('acceptEdits')
    expect(posture.managed_disables_auto_mode).toBe(true)

    const defaultPosture = buildRunnerHostPosture(undefined, null, {})
    expect(defaultPosture.third_party_provider).toBeUndefined()
    expect(defaultPosture.host_default_mode).toBeUndefined()
    expect(defaultPosture.managed_disables_auto_mode).toBeUndefined()
  })
})

describe('Wave 1C — Worktree (#20, #57, #141, #181, #81)', () => {
  test('#20: retryOnWorktreeRegistrationRace detects transient commondir/locked errors and retries up to 4 times', async () => {
    expect(
      isWorktreeRegistrationRaceError({
        code: 128,
        stderr:
          "fatal: failed to read '/repo/.git/worktrees/foo/commondir': No such file or directory",
      }),
    ).toBe(true)
    expect(
      isWorktreeRegistrationRaceError({
        code: 128,
        stderr:
          "fatal: Invalid path '/repo/.git/worktrees/foo': No such file or directory",
      }),
    ).toBe(true)
    expect(
      isWorktreeRegistrationRaceError({
        code: 128,
        stderr: 'fatal: not a git repository',
      }),
    ).toBe(false)

    let attempts = 0
    const res = await retryOnWorktreeRegistrationRace(
      async () => {
        attempts++
        if (attempts < 3) {
          return {
            code: 128,
            stderr:
              "fatal: failed to read '/repo/.git/worktrees/wt/commondir': No such file or directory",
          }
        }
        return { code: 0, stderr: '' }
      },
      isWorktreeRegistrationRaceError,
      { baseMs: 1, sleepImpl: async () => {} },
    )
    expect(attempts).toBe(3)
    expect(res.code).toBe(0)
  })

  test('#57: recheckWorktreeBeforeRemoval detects new uncommitted files, commits, nested worktrees, and downloads', async () => {
    const repo = makeTempDir('wave337-wt-recheck-')
    initGitRepo(repo)
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repo,
      encoding: 'utf8',
    }).trim()

    // Clean initially
    const clean = await recheckWorktreeBeforeRemoval(repo, {
      changedFiles: 0,
      commits: 0,
      originalHeadCommit: baseSha,
      nestedWorktrees: 0,
      downloadsCount: 0,
    })
    expect(clean.keep).toBe(false)

    // Add an untracked file -> caught!
    writeFileSync(join(repo, 'fresh.txt'), 'created while dialog open\n')
    const dirty = await recheckWorktreeBeforeRemoval(repo, {
      changedFiles: 0,
      commits: 0,
      originalHeadCommit: baseSha,
      nestedWorktrees: 0,
      downloadsCount: 0,
    })
    expect(dirty.keep).toBe(true)
    if (dirty.keep) {
      expect(dirty.reason).toBe('new_work')
    }

    // Commit it -> commit count increase caught!
    execFileSync('git', ['add', 'fresh.txt'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'late commit'], {
      cwd: repo,
      stdio: 'ignore',
    })
    const committed = await recheckWorktreeBeforeRemoval(repo, {
      changedFiles: 0,
      commits: 0,
      originalHeadCommit: baseSha,
      nestedWorktrees: 0,
      downloadsCount: 0,
    })
    expect(committed.keep).toBe(true)
    if (committed.keep) {
      expect(committed.reason).toBe('new_work')
    }

    // Nested worktree -> caught!
    mkdirSync(join(repo, '.claude', 'worktrees', 'nested-a'), {
      recursive: true,
    })
    const nested = await recheckWorktreeBeforeRemoval(repo, {
      changedFiles: 0,
      commits: 1,
      originalHeadCommit: baseSha,
      nestedWorktrees: 0,
      downloadsCount: 0,
    })
    expect(nested.keep).toBe(true)
    if (nested.keep) {
      expect(nested.reason).toBe('nested_worktrees')
      expect(nested.nestedWorktreesNow).toBe(1)
    }

    // Connector downloads -> caught!
    mkdirSync(join(repo, '.claude', 'downloads'), { recursive: true })
    writeFileSync(join(repo, '.claude', 'downloads', 'report.pdf'), 'pdf')
    const downloads = await recheckWorktreeBeforeRemoval(repo, {
      changedFiles: 0,
      commits: 1,
      originalHeadCommit: baseSha,
      nestedWorktrees: 1,
      downloadsCount: 0,
    })
    expect(downloads.keep).toBe(true)
    if (downloads.keep) {
      expect(downloads.reason).toBe('downloads')
    }
  })

  test('#141: inspectWorktreeExitState returns timed_out when git status exceeds timeoutMs', async () => {
    const repo = makeTempDir('wave337-wt-timeout-')
    initGitRepo(repo)
    const state = await inspectWorktreeExitState(repo, 'HEAD', {
      timeoutMs: 10,
      execImpl: (async () => ({
        stdout: '',
        stderr: 'Command timed out',
        code: 124,
        errorCode: 'ETIMEDOUT',
        interrupted: true,
      })) as unknown as NonNullable<
        Parameters<typeof inspectWorktreeExitState>[2]
      >['execImpl'],
    })
    expect(state.statusError).toBe('timed_out')
  })

  test('#181: removeWorktreeDirectoryNonBlocking renames aside and deletes asynchronously', async () => {
    const parent = makeTempDir('wave337-wt-rm-')
    const gitRoot = join(parent, 'repo')
    mkdirSync(gitRoot)
    initGitRepo(gitRoot)
    const wtDir = join(parent, 'wt-large')
    mkdirSync(join(wtDir, 'subdir'), { recursive: true })
    writeFileSync(join(wtDir, 'subdir', 'big.txt'), 'data')

    const result = await removeWorktreeDirectoryNonBlocking(wtDir, gitRoot, {
      deregisterIfStopped: true,
      preferRenameAside: true,
      awaitBackgroundDelete: true,
    })
    expect(result.code).toBe(0)
    expect(result.renamedAside).toBe(true)
    expect(existsSync(wtDir)).toBe(false)
  })
})

describe('Wave 1C — Daemon & BG Sessions (#27, #60, #166, #318)', () => {
  test('#27: stopBgJobHandler prints explicit stderr and sets exitCode = 1 when stop cannot be confirmed', async () => {
    const stderrLines: string[] = []
    const stdoutLines: string[] = []
    const prevExitCode = process.exitCode
    process.exitCode = 0
    try {
      await stopBgJobHandler('bg-999', {
        resolvePrefix: async () => ({ ok: true, short: 'bg-999' }),
        readState: () => ({ state: 'running' }),
        killJob: async () => ({
          confirmed: false,
          error: 'daemon socket timed out',
        }),
        writeStdout: s => stdoutLines.push(s),
        writeStderr: s => stderrLines.push(s),
      })
      expect(process.exitCode).toBe(1)
      expect(stderrLines.join('')).toContain("couldn't confirm bg-999")
    } finally {
      process.exitCode = prevExitCode ?? 0
    }
  })

  test('#318: stepAttachStallWatchdog resets while booting/spawnPending, grants 1 grace tick, resets on clock jump, and guards heldOnSignIn', () => {
    const baseInput = {
      tickMs: 1000,
      threshold: 3,
      isKilling: false,
      isRetiring: false,
      heldOnSignIn: false,
      isExecMode: false,
    }
    const state: AttachStallWatchdogState = {
      stallCount: 0,
      wasBootingOrSpawnPending: true,
      lastTickAt: 1000,
    }
    // While booting -> stays 0
    let out = stepAttachStallWatchdog(state, {
      ...baseInput,
      nowMs: 2000,
      isBooting: true,
      isSpawnPending: false,
    })
    expect(state.stallCount).toBe(0)
    expect(out.shouldRespawn).toBe(false)

    // First tick AFTER boot completes -> grace tick keeps stallCount at 0
    out = stepAttachStallWatchdog(state, {
      ...baseInput,
      nowMs: 3000,
      isBooting: false,
      isSpawnPending: false,
    })
    expect(state.stallCount).toBe(0)
    expect(out.shouldRespawn).toBe(false)

    // Subsequent normal ticks accumulate
    stepAttachStallWatchdog(state, {
      ...baseInput,
      nowMs: 4000,
      isBooting: false,
      isSpawnPending: false,
    })
    stepAttachStallWatchdog(state, {
      ...baseInput,
      nowMs: 5000,
      isBooting: false,
      isSpawnPending: false,
    })
    expect(state.stallCount).toBe(2)

    // Clock jump (> 3 * tickMs) resets before incrementing -> 1 instead of 3 (no false respawn)
    out = stepAttachStallWatchdog(state, {
      ...baseInput,
      nowMs: 12_000,
      isBooting: false,
      isSpawnPending: false,
    })
    expect(state.stallCount).toBe(1)
    expect(out.shouldRespawn).toBe(false)

    // heldOnSignIn prevents stall even past threshold
    state.stallCount = 5
    out = stepAttachStallWatchdog(state, {
      ...baseInput,
      nowMs: 13_000,
      isBooting: false,
      isSpawnPending: false,
      heldOnSignIn: true,
    })
    expect(out.shouldRespawn).toBe(false)
  })

  test('#60: snapshotParentTranscript slices pre-/background messages and appends explicit last-prompt', async () => {
    const dir = makeTempDir('wave337-snapshot-')
    const messages = [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } },
      {
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        message: { role: 'assistant', content: 'reply' },
      },
      {
        type: 'user',
        uuid: 'u2',
        parentUuid: 'a1',
        message: { role: 'user', content: '/background run tests' },
      },
    ]
    const sliced = sliceParentMessagesBeforeBackground(messages, 'a1')
    expect(sliced.map(m => m.uuid)).toEqual(['u1', 'a1'])

    const entry = buildExplicitLastPromptEntry('child-session-1', 'a1')
    expect(entry?.type).toBe('last-prompt')
    expect(entry?.sessionId).toBe('child-session-1')
    expect(entry?.leafUuid).toBe('a1')

    const sourcePath = join(dir, 'parent.jsonl')
    const destPath = join(dir, 'child-snap', 'parent.jsonl')
    writeFileSync(
      sourcePath,
      `${messages
        .slice(0, 2)
        .map(m => JSON.stringify(m))
        .join('\n')}\n`,
      'utf8',
    )
    const writtenPath = await snapshotParentTranscript({
      targetJobId: 'job-1',
      sourcePath,
      destPath,
      required: entry ? [entry] : [],
    })
    expect(writtenPath).toBe(destPath)
    const lines = readFileSync(destPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l) as Record<string, unknown>)
    expect(lines).toHaveLength(3)
    expect(lines[2]?.type).toBe('last-prompt')
    expect(lines[2]?.leafUuid).toBe('a1')
  })

  test('#166: macOS launchd service preserves held-exit notice and defers daemon upgrade with active consumers', () => {
    const darwinNotice = formatBgAttachHeldExitNotice({
      daemonUp: false,
      viaService: true,
      platform: 'darwin',
      stdoutIsTTY: true,
    })
    expect(darwinNotice).toContain('Background sessions still running')

    const linuxNotice = formatBgAttachHeldExitNotice({
      daemonUp: false,
      viaService: true,
      platform: 'linux',
      stdoutIsTTY: true,
    })
    expect(linuxNotice).toBe('')

    const deferred = evaluateDaemonUpgradePoll({
      startupVersion: '2.1.335',
      currentVersion: '2.1.337',
      origin: 'service',
      state: { refusedStaleTarget: null, deferredLauncherLogged: false },
      log: () => {},
      getSnapshotConsumerCount: () => 2,
      platform: 'darwin',
    })
    expect(deferred.shouldRestart).toBe(false)
    if (!deferred.shouldRestart) {
      expect(deferred.reason).toBe('macos_service_active_consumers')
    }
  })
})

describe('Wave 1C — Git, Diff, PR Tracking, VCS, Telemetry, Glob, Review, Charts, Feedback', () => {
  test('#43, #45, #326: RAW_GIT_DIFF_FLAGS includes --no-color and parseRawDiffToToolUseDiff counts ++/-- code lines accurately', () => {
    expect(RAW_GIT_DIFF_FLAGS).toContain('--no-color')

    const rawDiff = [
      'diff --git a/counter.ts b/counter.ts',
      'index 1111111..2222222 100644',
      '--- a/counter.ts',
      '+++ b/counter.ts',
      '@@ -1,3 +1,3 @@',
      ' let x = 0',
      '---x',
      '+++x',
      ' return x',
    ].join('\n')

    const parsed = parseRawDiffToToolUseDiff('counter.ts', rawDiff, 'modified')
    expect(parsed.additions).toBe(1)
    expect(parsed.deletions).toBe(1)
  })

  test('#59: parseGhApiCalls skips conditional branches and detects PUT merge & POST html_url PR creation', () => {
    const conditional = 'if false; then gh api -X POST repos/acme/app/pulls; fi'
    expect(parseGhApiCalls(conditional)).toHaveLength(0)

    const mergeCmd = 'gh api -X PUT repos/acme/app/pulls/42/merge'
    const merged = detectGhApiPrMerge(
      mergeCmd,
      JSON.stringify({
        merged: true,
        message: 'Pull Request successfully merged',
      }),
    )
    expect(merged).toBe(42)

    const createCmd =
      'gh api -X POST repos/acme/app/pulls -f title="Fix" -f head=fix -f base=main'
    const prOp = detectGhApiPrOperation(
      createCmd,
      JSON.stringify({
        number: 77,
        html_url: 'https://github.com/acme/app/pull/77',
      }),
    )
    expect(prOp?.number).toBe(77)
    expect(prOp?.url).toBe('https://github.com/acme/app/pull/77')
    expect(prOp?.action).toBe('created')
  })

  test('#81: canonicalize ssh.bitbucket.org & altssh.bitbucket.org across git, VCS attributes, and worktree provider', () => {
    expect(canonicalizeGitRemoteHost('ssh.bitbucket.org')).toBe('bitbucket.org')
    expect(canonicalizeGitRemoteHost('altssh.bitbucket.org')).toBe(
      'bitbucket.org',
    )
    expect(canonicalizeGitRemoteHost('altssh.bitbucket.org:443')).toBe(
      'bitbucket.org',
    )
    expect(
      normalizeGitRemoteUrl('git@ssh.bitbucket.org:team/service.git'),
    ).toBe('bitbucket.org/team/service')
    expect(
      normalizeGitRemoteUrl(
        'ssh://git@altssh.bitbucket.org:443/team/service.git',
      ),
    ).toBe('bitbucket.org/team/service')

    const attrs = parseVcsRepositoryAttributes(
      'git@ssh.bitbucket.org:team/service.git',
    )
    expect(attrs['vcs.repository.url.full']).toBe(
      'https://bitbucket.org/team/service',
    )
    expect(codeChangeProviderFromHostname('ssh.bitbucket.org')).toBe(
      'bitbucket',
    )
    expect(codeChangeProviderFromHostname('altssh.bitbucket.org')).toBe(
      'bitbucket',
    )
  })

  test('#85: describeHybridCollector reports withheld, logging flags, and helper failures cleanly', () => {
    expect(
      describeHybridCollector({
        endpoint: 'https://otel.example.com/v1',
        withheldReason: 'signed in with a different org',
      }),
    ).toBe('not sent to otel.example.com: signed in with a different org')

    const active = describeHybridCollector(
      {
        endpoint: 'https://otel.example.com/v1',
        helperRun: { failure: { reason: 'timed-out' } },
      },
      {
        env: {
          OTEL_LOG_USER_PROMPTS: '1',
          OTEL_LOG_TOOL_DETAILS: '0',
        },
      },
    )
    expect(active).toContain('configured to send to otel.example.com')
    expect(active).toContain('your prompts')
    expect(active).toContain('took too long')
  })

  test('#208: extractRelativeGlobSearchScope narrows relative patterns to leading literal folder and computes maxDepth', () => {
    const scope1 = extractRelativeGlobSearchScope(
      'src/utils/**/*.ts',
      '/repo',
      { platform: 'macos', noIgnore: true, hidden: true },
    )
    expect(scope1).toEqual({
      sessionFolder: '/repo',
      folders: ['src', 'utils'],
      searchDir: '/repo/src/utils',
      relativePattern: '/**/*.ts',
      maxDepth: undefined,
    })

    const scope2 = extractRelativeGlobSearchScope('src/utils/*.ts', '/repo', {
      platform: 'macos',
      noIgnore: true,
      hidden: true,
    })
    expect(scope2).toEqual({
      sessionFolder: '/repo',
      folders: ['src', 'utils'],
      searchDir: '/repo/src/utils',
      relativePattern: '/*.ts',
      maxDepth: 1,
    })

    // Reject traversal, absolute paths, comments, and Windows platform
    expect(
      extractRelativeGlobSearchScope('../secret/*.ts', '/repo', {
        platform: 'macos',
        noIgnore: true,
        hidden: true,
      }),
    ).toBeNull()
    expect(
      extractRelativeGlobSearchScope('/abs/path/*.ts', '/repo', {
        platform: 'macos',
        noIgnore: true,
        hidden: true,
      }),
    ).toBeNull()
    expect(
      extractRelativeGlobSearchScope('#weird/*.ts', '/repo', {
        platform: 'macos',
        noIgnore: true,
        hidden: true,
      }),
    ).toBeNull()
    expect(
      extractRelativeGlobSearchScope('src/**/*.ts', '/repo', {
        platform: 'windows',
        noIgnore: true,
        hidden: true,
      }),
    ).toBeNull()
  })

  test('#47 & #345: reviewMd widens folder segments, exposes 150KB extra pool, suppresses untouched folders note, and supports blob id', async () => {
    expect(REVIEW_MD_MAX_BYTES).toBe(150_000)
    expect(REVIEW_MD_EXTRA_BYTES).toBe(150_000)

    expect(isSafeFolderSegment('app')).toBe(true)
    expect(isSafeFolderSegment('(marketing)')).toBe(true)
    expect(isSafeFolderSegment('[id]')).toBe(true)
    expect(isSafeFolderSegment('@scope')).toBe(true)
    expect(isSafeFolderSegment('a+b')).toBe(true)
    expect(isSafeFolderSegment('../bad')).toBe(false)
    expect(isSafeFolderSegment('bad;cmd')).toBe(false)

    // #47: untouched repo with root REVIEW.md missing and 0 folders left out suppresses uncommitted-folders note
    const repo = makeTempDir('wave337-reviewmd-')
    initGitRepo(repo)
    mkdirSync(join(repo, 'apps', '(web)'), { recursive: true })
    writeFileSync(
      join(repo, 'apps', '(web)', 'REVIEW.md'),
      '# Web rules\nCheck XSS.\n',
    )
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'add folder review'], {
      cwd: repo,
      stdio: 'ignore',
    })

    const emptyPerms: ToolPermissionContext = {
      mode: 'default',
      additionalWorkingDirectories: new Map(),
      alwaysAllowRules: {},
      alwaysDenyRules: {},
      alwaysAskRules: {},
      isBypassPermissionsModeAvailable: false,
    }
    const untouched = await findReviewMd(undefined, emptyPerms, { cwd: repo })
    expect(untouched).toBeUndefined()

    // #345: blob id fallback in reviewMdSection renders `git show <id> --`
    const section = reviewMdSection(
      {
        commit: 'HEAD',
        files: [],
        isCut: false,
        addOnlyFiles: [],
        isOverLimit: false,
        leftOut: 0,
        keptOutByRules: [],
        mayLower: false,
        whyRootNotFollowed: undefined,
        folderFiles: [
          {
            name: 'apps/(web)/REVIEW.md',
            id: 'abc123def456',
            bytes: 40,
          },
        ],
        foldersLeftOut: [],
        foldersNote: '',
      },
      false,
    )
    expect(section).toContain('git show abc123def456 --')
  })

  test('#17: parseTableCell handles malformed parens, $1.2bn suffixes, 1e-400 underflow, strict durations, and headerless tables', () => {
    expect(parseTableCell('(7').kind).toBe('unread')
    expect(parseTableCell('(7)')).toEqual({
      kind: 'number',
      value: -7,
      unit: '',
    })
    expect(parseTableCell('$1.2bn')).toEqual({
      kind: 'number',
      value: 1_200_000_000,
      unit: '$',
    })
    expect(parseTableCell('1e-400').kind).toBe('unread')
    expect(STRICT_DURATION_RE.test('1h 30m')).toBe(true)
    expect(STRICT_DURATION_RE.test('1h30m20s')).toBe(true)
    expect(STRICT_DURATION_RE.test('12x')).toBe(false)

    const headerless = parseTableWithHeaderDetection(
      [
        ['10', '20'],
        ['30', '40'],
      ],
      'CSV',
    )
    expect(headerless.hasMadeUpNames).toBe(true)
    expect(headerless.source).toBe('CSV with no header')
    expect(headerless.columns).toEqual(['column 1', 'column 2'])
  })

  test('#215: SendFeedbackTool constants reflect tightened 2.1.336 prompt & description', () => {
    expect(SEND_FEEDBACK_DESCRIPTION).toContain(
      'No feedback is sent by this tool',
    )
    expect(SEND_FEEDBACK_PROMPT).toContain(
      'Use this tool to draft feedback about Claude Code',
    )
    expect(SEND_FEEDBACK_PROMPT).toContain(
      'Never fabricate or exaggerate user sentiment',
    )
  })

  test('#334 & #340: FeedbackDrafts transcriptTooLarge + Feedback build-error recovery preserving userInput', async () => {
    // #340: checkFeedbackDraftTranscriptAvailability marks oversized transcripts as 'too_large'
    const dir = makeTempDir('wave337-feedback-large-')
    const projectsDir = join(dir, 'projects')
    const projectKey = 'proj-test-key'
    const sessionId = 'other-session-123'
    mkdirSync(join(projectsDir, projectKey), { recursive: true })
    const transcriptPath = join(projectsDir, projectKey, `${sessionId}.jsonl`)
    const line = JSON.stringify({
      type: 'assistant',
      sessionId,
      cwd: dir,
      requestId: 'req_123',
      uuid: 'u1',
      timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: 'x'.repeat(2048) },
    })
    writeFileSync(transcriptPath, `${line}\n${line}\n`, 'utf8')

    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR
    process.env.CLAUDE_CONFIG_DIR = dir
    try {
      const draft = {
        draft_id: '11111111-1111-4111-8111-111111111111',
        status: 'queued' as const,
        type: 'bug' as const,
        trigger: 'model_judgment' as const,
        title: 'Oversized transcript test',
        details: 'Details',
        created_at: new Date().toISOString(),
        source_session_id: sessionId,
        cwd: dir,
        os: 'darwin',
        cli_version: '2.1.337',
        model: 'claude-opus-4-6',
        request_ids: ['req_123'],
        transcript_ref: {
          session_file: `${sessionId}.jsonl`,
          message_range: null,
          project_dir_key: projectKey,
        },
      }

      const avail = await checkFeedbackDraftTranscriptAvailability(draft, 512)
      expect(avail).toBe('too_large')

      // buildFeedbackSendOptions hides 'transcript' and explains size limit
      const opts = buildFeedbackSendOptions(
        { transcriptAvailable: false, transcriptTooLarge: true },
        'this-session',
        4_194_304,
      )
      expect(opts.map(o => o.value)).toEqual(['later', 'report'])
      expect(opts[1]?.description).toContain('too large')
      expect(opts[1]?.description).toContain('4 MB')

      const meta = formatDraftMeta({
        ...draft,
        transcriptAvailable: false,
        transcriptTooLarge: true,
      })
      expect(meta).toContain('transcript too large')

      // listFeedbackDrafts accepts maxTranscriptBytes cleanly
      const listed = await listFeedbackDrafts({ maxTranscriptBytes: 4_194_304 })
      expect(Array.isArray(listed.queued)).toBe(true)
    } finally {
      if (prevConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
    }

    // #340: submitFeedback sets transcriptLeftOut when 413 retry strips transcript
    let calls = 0
    const retried = await submitFeedback(
      {
        latestAssistantMessageId: null,
        message_count: 1,
        datetime: new Date().toISOString(),
        description: 'bug',
        platform: 'darwin',
        gitRepo: false,
        version: '2.1.337',
        transcript: [{ type: 'user' } as never],
      },
      undefined,
      async payload => {
        calls++
        if (calls === 1) {
          return {
            success: false,
            payloadTooLarge: true,
            statusCode: 413,
          }
        }
        expect(payload.transcript).toEqual([])
        return { success: true, feedbackId: 'fb-stripped-1' }
      },
    )
    expect(retried.success).toBe(true)
    expect(retried.transcriptLeftOut).toBe(true)

    // #340: resolveFeedbackCloseMessage surfaces bundle transcriptProblem
    const closeMsg = resolveFeedbackCloseMessage({
      step: 'done',
      mode: 'bundle',
      bundlePath: '/tmp/bundle.zip',
      transcriptProblem: 'transcript_missing',
    })
    expect(closeMsg.message).toContain(
      FEEDBACK_BUNDLE_TRANSCRIPT_PROBLEM_COPY.transcript_missing,
    )

    // #334: runFeedbackSubmitWithRecovery catches thrown report-build errors and returns to userInput
    const store = createFeedbackSendStore('post')
    const steps: string[] = []
    let lastError: string | null = null
    const readLastError = (): string | null => lastError
    const recovered = await runFeedbackSubmitWithRecovery({
      buildAndSubmit: async () => {
        throw new Error('disk exploded while reading transcript')
      },
      sendStore: store,
      onStep: s => steps.push(s),
      onError: e => {
        lastError = e
      },
    })
    expect(recovered.success).toBe(false)
    expect(steps).toEqual(['submitting', 'userInput'])
    expect(readLastError()).toContain("Couldn't send feedback")
    expect(store.getSnapshot().status).toBe('failed')
  })
})

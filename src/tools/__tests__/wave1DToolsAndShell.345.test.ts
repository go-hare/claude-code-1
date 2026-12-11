import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BridgeClient,
  BrowserUnresponsiveError,
} from '../../../packages/@ant/claude-for-chrome-mcp/src/bridgeClient.js'
import {
  COMPUTER_USE_GRANT_TTL,
  computeGrantExpiryCutoffs,
  pruneExpiredComputerUseGrants,
} from '../../../packages/@ant/computer-use-mcp/src/grantExpiry.js'
import {
  isAutoMemoryEnabled,
  isAutoMemoryOffThisSession,
  MEMORY_PAUSED_THIS_SESSION_MESSAGE,
  setAutoMemoryOffThisSession,
} from '../../memdir/paths.js'
import {
  TYPES_SECTION_COMBINED,
  TYPES_SECTION_INDIVIDUAL,
} from '../../memdir/memoryTypes.js'
import { resetArtifactSessionState } from '../../services/artifactAutoReact/accountBoundary.js'
import { un as getArtifactAutoReactStore } from '../../services/artifactAutoReact/store.js'
import { REPL_FILE_OP_TIMEOUT_MS } from '../../services/codeMode/constants.js'
import { ASK_USER_QUESTION_SIBLING_SKIP_MESSAGE } from '../../services/tools/StreamingToolExecutor.js'
import { isPathInSkillsFolder } from '../../skills/loadSkillsDir.js'
import { isSafeWorktreeLoopOrSourceCommand } from '../../utils/Shell.js'
import {
  createKillSelfGuardShellIntegration,
  createPkillSelfGuardShellIntegration,
} from '../../utils/bash/ShellSnapshot.js'
import { quoteShellCommand } from '../../utils/bash/shellQuoting.js'
import { applyComputerUsePostLoginRegistration } from '../../commands/login/login.js'
import { evaluateCodeModeEligibility } from '../../services/codeMode/optIn.js'
import { planCodeModeFromSession } from '../../services/codeMode/executor/resumePlan.js'
import { resolveCombinedPublishFiles } from '../ArtifactTool/ArtifactTool.js'
import { agentModelParameterDescription } from '../AgentTool/AgentTool.js'
import { stripScheduledTaskSystemPromptFraming } from '../AgentTool/runAgent.js'
import { detectHookDoubledBackslashesOnWindows } from '../BashTool/bashSecurity.js'
import {
  getChicagoSubGates,
  getComputerUseAppMode,
  getMacOSMajorVersion,
  isMacOSComputerUseSupported,
  MACOS_MIN_COMPUTER_USE_VERSION,
  resetComputerUseGatesOnCredentialsChange,
} from '../../utils/computerUse/gates.js'
import {
  getComputerUseLastUserPromptAt,
  notifyComputerUseNewUserPrompt,
} from '../../utils/computerUse/hostAdapter.js'
import {
  recheckComputerUseAfterCredentialsChange,
  setComputerUsePostLoginCallback,
} from '../../utils/computerUse/setup.js'
import { stripScheduledTaskFramingForSubagent } from '../../utils/cronTasks.js'
import { fastStructuredPatch } from '../../utils/diff.js'
import { compareFilesChunked } from '../../utils/fileHistory.js'
import { getPlanModeInstructions } from '../../utils/messages/modeInstructions.js'
import { POWERSHELL_ENCODING_PREAMBLE } from '../../utils/shell/powershellProvider.js'
import { GIT_READ_ONLY_COMMANDS } from '../../utils/shell/readOnlyCommandValidation.js'
import {
  createSleepAwareElapsedTracker,
  monotonicNowMs,
} from '../../utils/sleep.js'
import { inputSchema as artifactInputSchema } from '../ArtifactTool/artifactInputSchemas.js'
import { trimBashActivityDescription } from '../BashTool/BashTool.js'
import {
  detectCloudEgressProxyDenial,
  detectHiddenPipedTestFailure,
  interpretCommandResult,
} from '../BashTool/commandSemantics.js'
import { getAutoAllowedCommands } from '../BashTool/modeValidation.js'
import { getEnterPlanModeToolPrompt } from '../EnterPlanModeTool/prompt.js'
import { FileEditTool } from '../FileEditTool/FileEditTool.js'
import {
  applyMixedLineEndingEdit,
  hasMixedLineEndings,
} from '../FileEditTool/utils.js'
import { ReportFindingsTool } from '../ReportFindingsTool/ReportFindingsTool.js'
import {
  EgressBlockedError,
  isEgressProxyDeniedResponse,
} from '../WebFetchTool/utils.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  setAutoMemoryOffThisSession(false)
  setComputerUsePostLoginCallback(undefined)
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Wave 1D (2.1.337 -> 2.1.345): Tools, Shell, CodeMode, Computer Use, Chrome & Memdir', () => {
  test('#11 Edit preserves mixed CRLF/LF line endings outside edited spans', () => {
    const raw = 'alpha\r\nbeta\ngamma\r\ndelta\n'
    expect(hasMixedLineEndings(raw)).toBe(true)
    const updated = applyMixedLineEndingEdit(
      raw,
      'beta',
      'BETA\nBETA2',
      false,
      'LF',
    )
    expect(updated).toBe('alpha\r\nBETA\nBETA2\ngamma\r\ndelta\n')
  })

  test('#162 fastStructuredPatch trims common prefix/suffix windows cleanly on large files', () => {
    const head = Array.from({ length: 200 }, (_, i) => `line-${i}`).join('\n')
    const tail = Array.from({ length: 200 }, (_, i) => `tail-${i}`).join('\n')
    const oldStr = `${head}\nOLD_VALUE\n${tail}\n`
    const newStr = `${head}\nNEW_VALUE\n${tail}\n`
    const patch = fastStructuredPatch(
      'a.ts',
      'a.ts',
      oldStr,
      newStr,
      undefined,
      undefined,
      { context: 3 },
    )
    expect(patch).toBeDefined()
    expect(patch!.hunks.length).toBe(1)
    expect(patch!.hunks[0]!.oldStart).toBe(198)
    expect(patch!.hunks[0]!.lines).toContain('-OLD_VALUE')
    expect(patch!.hunks[0]!.lines).toContain('+NEW_VALUE')
  })

  test('#213 FileEditTool.stripForStorage nulls originalFile while preserving patch', () => {
    const output = {
      filePath: '/tmp/example.ts',
      oldString: 'a',
      newString: 'b',
      originalFile: 'very large original file content',
      structuredPatch: [],
      userModified: false,
      replaceAll: false,
    }
    const stripped = FileEditTool.stripForStorage?.(output)
    expect(stripped).toBeDefined()
    expect(stripped!.originalFile).toBeNull()
    expect(stripped!.filePath).toBe('/tmp/example.ts')
  })

  test('#327 compareFilesChunked detects identical vs different files in 64 KiB chunks', async () => {
    const dir = makeTempDir('wave1d-fh-')
    const a = join(dir, 'a.bin')
    const b = join(dir, 'b.bin')
    const c = join(dir, 'c.bin')
    const big = 'x'.repeat(140_000)
    writeFileSync(a, big)
    writeFileSync(b, big)
    writeFileSync(c, `${big.slice(0, 130_000)}Y${big.slice(130_001)}`)
    // compareFilesChunked returns true when files DIFFER, false when identical
    expect(await compareFilesChunked(a, b)).toBe(false)
    expect(await compareFilesChunked(a, c)).toBe(true)
  })

  test('#323 isPathInSkillsFolder recognizes .claude/skills paths', () => {
    expect(isPathInSkillsFolder('/repo/.claude/skills/my-skill/SKILL.md')).toBe(
      true,
    )
    expect(isPathInSkillsFolder('/repo/src/index.ts')).toBe(false)
  })

  test('#165 mv is no longer auto-allowed in acceptEdits mode', () => {
    const allowed = getAutoAllowedCommands('acceptEdits')
    expect(allowed).not.toContain('mv')
    expect(allowed).toContain('mkdir')
  })

  test('#146 killed/signaled grep never maps to benign "No matches found"', () => {
    const killed = interpretCommandResult('grep foo bar.txt', 1, '', '', {
      killed: true,
      signal: 'SIGKILL',
    })
    expect(killed.isError).toBe(true)
    expect(killed.message).toContain('SIGKILL')
    expect(killed.message).not.toContain('No matches found')

    const exit137 = interpretCommandResult('grep foo bar.txt', 137, '', '')
    expect(exit137.isError).toBe(true)
    expect(exit137.message).not.toContain('No matches found')

    const normalNoMatch = interpretCommandResult('grep foo bar.txt', 1, '', '')
    expect(normalNoMatch.isError).toBe(false)
    expect(normalNoMatch.message).toBe('No matches found')
  })

  test('#220 detectHiddenPipedTestFailure catches piped xcodebuild/swift/gradle test failures', () => {
    expect(
      detectHiddenPipedTestFailure(
        'xcodebuild test -scheme App | tee build.log',
        0,
        '** TEST FAILED **',
        '',
      ),
    ).toBe('tests')
    expect(
      detectHiddenPipedTestFailure(
        'swift test | tail -n 50',
        0,
        'Executed 12 tests, with 2 failures',
        '',
      ),
    ).toBe('tests')
    expect(
      detectHiddenPipedTestFailure(
        './gradlew testDebugUnitTest | tee test.log',
        0,
        'Task :app:testDebugUnitTest FAILED\nBUILD FAILED in 10s',
        '',
      ),
    ).toBe('tests')
    const interpreted = interpretCommandResult(
      'swift test | tee out.txt',
      0,
      'Test Suite "MyTests" failed at 10:00',
      '',
    )
    expect(interpreted.isError).toBe(true)
    expect(interpreted.hiddenRunFailure).toBe('tests')
  })

  test('#143 & #215 ShellSnapshot emits pkill and kill self-guards for Linux and macOS', () => {
    const pkillSnippet = createPkillSelfGuardShellIntegration()
    expect(pkillSnippet).toContain(
      'pkill: skipped PID $0 to keep Claude for Linux running.',
    )
    expect(pkillSnippet).toContain(
      'pkill: skipped PID %s to keep Claude for Mac and its sessions running.',
    )
    const killSnippet = createKillSelfGuardShellIntegration()
    expect(killSnippet).toContain('function kill')
    expect(killSnippet).toContain('CLAUDE_PID')
  })

  test('#158 trimBashActivityDescription preserves Devanagari/Hindi and Thai combining marks', () => {
    const hindi = 'echo "नमस्ते दुनिया" && echo "สวัสดีครับ"'
    const trimmed = trimBashActivityDescription(hindi, 200)
    expect(trimmed).toContain('नमस्ते')
    expect(trimmed).toContain('สวัสดีครับ')
  })

  test('#175 quoteShellCommand preserves Windows backslash regexes via POSIX single-quoting', () => {
    const quoted = quoteShellCommand(
      'grep -E "\\\\d+\\\\.txt" file.txt',
      true,
      'win32',
    )
    expect(quoted).toContain('\'grep -E "\\\\d+\\\\.txt" file.txt\'')
  })

  test('#314 isSafeWorktreeLoopOrSourceCommand allows non-git loops/source inside worktree', () => {
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in *.ts; do echo "$f"; done',
        '/tmp/wt',
      ),
    ).toBe(true)
    expect(
      isSafeWorktreeLoopOrSourceCommand('source ./scripts/env.sh', '/tmp/wt'),
    ).toBe(true)
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in *.ts; do git checkout "$f"; done',
        '/tmp/wt',
      ),
    ).toBe(false)
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for d in a b; do cd /other/repo && ls; done',
        '/tmp/wt',
      ),
    ).toBe(false)
  })

  test('#339 PowerShell encoding preamble suppresses ProgressPreference and uses UTF8Encoding', () => {
    expect(POWERSHELL_ENCODING_PREAMBLE).toContain(
      "try { $global:ProgressPreference = 'SilentlyContinue' } catch {};",
    )
    expect(POWERSHELL_ENCODING_PREAMBLE).toContain(
      '[System.Text.UTF8Encoding]::new()',
    )
  })

  test('#33 ReportFindingsTool accepts long short_summary, severity, and xhigh/max levels', () => {
    const longSummary =
      'A finding summary that exceeds sixty characters without failing Zod validation'
    const parsed = ReportFindingsTool.inputSchema.safeParse({
      level: 'xhigh',
      findings: [
        {
          file: 'src/a.ts',
          line: 10,
          summary: 'Finding title',
          short_summary: longSummary,
          failure_scenario: 'Detailed failure path',
          severity: 'pre_existing',
          verdict: 'CONFIRMED',
        },
      ],
    })
    expect(parsed.success).toBe(true)
  })

  test('#322 git ls-tree is registered in GIT_READ_ONLY_COMMANDS alongside git show', () => {
    expect(GIT_READ_ONLY_COMMANDS['git ls-tree']).toBeDefined()
    expect(GIT_READ_ONLY_COMMANDS['git show']).toBeDefined()
    expect(GIT_READ_ONLY_COMMANDS['git reset']).toBeUndefined()
  })

  test('#346 EnterPlanMode prompt and Plan Mode V2 instructions match 2.1.345 guidance', () => {
    expect(getEnterPlanModeToolPrompt()).toContain(
      'Plan mode is valuable when the implementation approach is genuinely unclear.',
    )
    const v2 = getPlanModeInstructions({
      planFilePath: '/tmp/plan.md',
      planExists: false,
      isSubAgent: false,
      reminderType: 'full',
    })
    expect(v2).not.toContain('You MUST launch Explore')
  })

  test('#137 REPL_FILE_OP_TIMEOUT_MS is 5 minutes (300_000 ms)', () => {
    expect(REPL_FILE_OP_TIMEOUT_MS).toBe(300_000)
  })

  test('#244 WebFetch and Bash surface clear cloud egress proxy 403/proxy_denied errors', () => {
    const prevRemote = process.env.CLAUDE_CODE_REMOTE
    process.env.CLAUDE_CODE_REMOTE = '1'
    try {
      expect(
        isEgressProxyDeniedResponse(
          403,
          { 'x-proxy-error': 'proxy_denied' },
          '',
        ),
      ).toBe(true)
      const err = new EgressBlockedError('https://blocked.example.com')
      expect(err.proxyDenied).toBe(true)
      const payload = JSON.parse(err.message) as {
        code: string
        message: string
      }
      expect(payload.code).toBe('proxy_denied')
      expect(payload.message).toContain('network_allowed_domains')

      const bashHint = detectCloudEgressProxyDenial(
        56,
        '',
        'curl: (56) Received HTTP code 403 from proxy after CONNECT',
        true,
      )
      expect(bashHint).toContain('egress proxy')
      expect(bashHint).toContain('network_allowed_domains')
    } finally {
      if (prevRemote === undefined) delete process.env.CLAUDE_CODE_REMOTE
      else process.env.CLAUDE_CODE_REMOTE = prevRemote
    }
  })

  test('#347 ASK_USER_QUESTION_SIBLING_SKIP_MESSAGE matches official 2.1.345 wording', () => {
    expect(ASK_USER_QUESTION_SIBLING_SKIP_MESSAGE).toBe(
      '[Tool call skipped: the turn paused before this call ran. Nothing refused it and it had no effects; re-run it if still needed.]',
    )
  })

  test('#32 ArtifactTool input schema accepts files and root alongside inline edits', () => {
    const parsed = artifactInputSchema().safeParse({
      files: [{ path: 'index.html' }, { path: 'app.js' }],
      root: '/tmp/app',
      edits: [{ old_str: 'a', new_str: 'b' }],
    })
    expect(parsed.success).toBe(true)
  })

  test('#142 resetArtifactSessionState clears refusedPublishBodies, pathPins, and dbUndeclared timers', () => {
    const store = getArtifactAutoReactStore()
    store.refusedPublishBodies.set('slug-1', {
      sha256: 'abc123',
      forceRefused: true,
    })
    store.pathPins.set(
      'slug-1',
      new Map([
        [
          '/tmp/a.html',
          {
            seq: 1,
            sha256: 'abc123',
            via: 'publish',
          },
        ],
      ]),
    )
    store.dbUndeclaredAt.set('slug-1', Date.now())
    store.dbUndeclaredDroppedAt.set('slug-1', Date.now())

    resetArtifactSessionState('clear')

    expect(store.refusedPublishBodies.size).toBe(0)
    expect(store.pathPins.size).toBe(0)
    expect(store.dbUndeclaredAt.size).toBe(0)
    expect(store.dbUndeclaredDroppedAt.size).toBe(0)
  })

  test('#63 macOS computer-use requires macOS 14+ (Sonoma)', () => {
    expect(MACOS_MIN_COMPUTER_USE_VERSION).toBe(14)
    expect(getMacOSMajorVersion('23.6.0', 'darwin')).toBe(14)
    expect(getMacOSMajorVersion('22.6.0', 'darwin')).toBe(13)
    expect(isMacOSComputerUseSupported('23.0.0', 'darwin')).toBe(true)
    expect(isMacOSComputerUseSupported('22.6.0', 'darwin')).toBe(false)
  })

  test('#135 computer-use gates reset and trigger post-login callback on credentials change', async () => {
    let called = 0
    setComputerUsePostLoginCallback(async () => {
      called += 1
    })
    resetComputerUseGatesOnCredentialsChange()
    await recheckComputerUseAfterCredentialsChange()
    expect(called).toBe(1)
  })

  test('#355 macOS retains computer-use app grants across new user prompts within 24h', () => {
    const now = 1_700_000_000_000
    const cutoffs = computeGrantExpiryCutoffs(
      now - 5 * 60 * 60 * 1000, // 5h idle (> 2h appIdleMs)
      now,
      COMPUTER_USE_GRANT_TTL,
      {
        onNewUserPrompt: true,
        platform: 'darwin',
      },
    )
    expect(cutoffs.apps).toBe(now - 24 * 60 * 60 * 1000)

    const recentGrant = {
      bundleId: 'com.apple.Safari',
      displayName: 'Safari',
      grantedAt: now - 3 * 60 * 60 * 1000, // 3h ago (within 24h)
    }
    const staleGrant = {
      bundleId: 'com.apple.Notes',
      displayName: 'Notes',
      grantedAt: now - 25 * 60 * 60 * 1000, // 25h ago (expired)
    }
    const pruned = pruneExpiredComputerUseGrants(
      {
        allowedApps: [recentGrant, staleGrant],
        grantFlags: {
          clipboardRead: false,
          clipboardWrite: false,
          systemKeyCombos: false,
        },
        lastComputerUseAt: now - 5 * 60 * 60 * 1000,
      },
      now,
      COMPUTER_USE_GRANT_TTL,
      {
        onNewUserPrompt: true,
        platform: 'darwin',
      },
    )
    expect(pruned.allowedApps.map(g => g.bundleId)).toEqual([
      'com.apple.Safari',
    ])
    expect(pruned.expiredAppBundleIds).toEqual(['com.apple.Notes'])

    notifyComputerUseNewUserPrompt(now)
    expect(getComputerUseLastUserPromptAt()).toBe(now)
  })

  test('#229 Chrome bridge exposes BrowserUnresponsiveError and browserRosterVersion', () => {
    const err = new BrowserUnresponsiveError('browser timed out')
    expect(err.name).toBe('BrowserUnresponsiveError')
    const client = new BridgeClient({
      serverName: 'claude-in-chrome',
      socketPath: '/tmp/test.sock',
      clientTypeId: 'claude-code',
      onToolCallDisconnected: () => 'disconnected',
      onAuthenticationError: () => {},
      bridgeConfig: {
        url: 'ws://127.0.0.1:1',
        getUserId: async () => undefined,
        getOAuthToken: async () => '',
      },
      logger: {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
        silly: () => {},
      },
    })
    expect(client.getBrowserRosterVersion()).toBe(0)
    expect(client.getRoutingAckPongAgeMs()).toBeUndefined()
  })

  test('#325 & #348 Memdir session pause disables auto-memory and feedback honors standing go-aheads', () => {
    setAutoMemoryOffThisSession(true)
    expect(isAutoMemoryOffThisSession()).toBe(true)
    expect(isAutoMemoryEnabled()).toBe(false)
    expect(MEMORY_PAUSED_THIS_SESSION_MESSAGE).toContain('paused')

    expect(TYPES_SECTION_COMBINED.join('\n')).toContain(
      'always push after you commit',
    )
    expect(TYPES_SECTION_INDIVIDUAL.join('\n')).toContain(
      'always push after you commit',
    )
  })

  test('#340 monotonicNowMs and createSleepAwareElapsedTracker exclude wall-clock sleep jumps', () => {
    expect(monotonicNowMs()).toBeGreaterThan(0)
    let fakeNow = 10_000
    let fakeMono = 1_000
    const tracker = createSleepAwareElapsedTracker({
      nowWall: () => fakeNow,
      nowMonotonic: () => fakeMono,
    })
    // Simulate a 60s machine sleep where wall clock jumps 60s while monotonic advances 1s
    fakeNow += 60_000
    fakeMono += 1_000
    const activeElapsed = tracker.sample()
    expect(activeElapsed).toBe(1_000)
    expect(tracker.sleptMs()).toBe(59_000)
  })

  test('#316 stripScheduledTaskFramingForSubagent removes scheduled-task framing for delegated subagents', () => {
    const prompt =
      '<scheduled-task>Every 5m run checks</scheduled-task>\nInvestigate the failing test.'
    const stripped = stripScheduledTaskFramingForSubagent(prompt)
    expect(stripped).not.toContain('<scheduled-task>')
    expect(stripped).toContain('Investigate the failing test.')

    const sysStripped = stripScheduledTaskSystemPromptFraming([
      'You are a subagent.',
      '[SCHEDULED TASK - AUTOMATED FIRING OF A CONFIGURED PROMPT]\nScheduled body.\n\nKeep me.',
      'CLAUDE_CODE_SCHEDULED_RUN=1\nCCR_TRIGGER_SOURCE=cron\nReal instruction.',
    ])
    expect(sysStripped.join('\n')).not.toContain('CLAUDE_CODE_SCHEDULED_RUN')
    expect(sysStripped.join('\n')).not.toContain('CCR_TRIGGER_SOURCE')
    expect(sysStripped.join('\n')).not.toContain('AUTOMATED FIRING')
    expect(sysStripped.join('\n')).toContain('Real instruction.')
  })

  test('#46 agentModelParameterDescription applies omit-unless-explicitly-asked guidance to all sessions', () => {
    const desc = agentModelParameterDescription()
    expect(desc).toContain('EXPLICITLY asked by the user')
  })

  test('#32 resolveCombinedPublishFiles supports array & map forms, root resolution, and null deletion validation', () => {
    const mapPlan = resolveCombinedPublishFiles({
      files: {
        'index.html': 'index.html',
        'app.js': 'app.js',
        'old.css': null,
      },
      root: '/tmp/site',
      targetPath: 'index.html',
      isExistingArtifact: true,
      hasEdits: true,
    })
    expect(mapPlan.ok).toBe(true)
    if (mapPlan.ok) {
      expect(mapPlan.indexFilePath).toBe('/tmp/site/index.html')
      expect(mapPlan.auxiliaryWrites).toEqual([
        { path: 'app.js', localPath: '/tmp/site/app.js' },
      ])
      expect(mapPlan.deletions).toEqual(['old.css'])
    }

    // null deletion on NEW artifact must be rejected
    const newArtifactNull = resolveCombinedPublishFiles({
      files: { 'index.html': '/tmp/site/index.html', 'old.css': null },
      targetPath: 'index.html',
      isExistingArtifact: false,
      hasEdits: false,
    })
    expect(newArtifactNull.ok).toBe(false)

    // Combining edits with deleting index.html must be rejected
    const editDeleteIndex = resolveCombinedPublishFiles({
      files: { 'index.html': null },
      targetPath: 'index.html',
      isExistingArtifact: true,
      hasEdits: true,
    })
    expect(editDeleteIndex.ok).toBe(false)

    // Path traversal, backslashes, leading /, and escaping rootDir must be rejected
    for (const badPath of [
      '../secret.html',
      'sub/../../etc/passwd',
      '/etc/passwd',
      'sub\\file.js',
    ]) {
      const bad = resolveCombinedPublishFiles({
        files: { [badPath]: 'local.js' },
        root: '/tmp/site',
        targetPath: 'index.html',
        isExistingArtifact: true,
        hasEdits: false,
      })
      expect(bad.ok).toBe(false)
    }

    // Defensive null files handling
    const nullFiles = resolveCombinedPublishFiles({
      files: null as never,
      root: '/tmp/site',
      targetPath: 'index.html',
      isExistingArtifact: true,
      hasEdits: false,
    })
    expect(nullFiles.ok).toBe(true)

    // Array form schema accepts nullable file_path for deletion entries
    const { inputSchema } =
      require('../ArtifactTool/artifactInputSchemas.js') as typeof import('../ArtifactTool/artifactInputSchemas.js')
    const parsedArr = inputSchema().safeParse({
      files: [{ path: 'old.css', file_path: null }],
    })
    expect(parsedArr.success).toBe(true)
  })

  test('#135 applyComputerUsePostLoginRegistration dynamically registers computer-use MCP config using functional updater without clobbering existing servers', () => {
    let dynamicCfg: Record<string, unknown> = {
      'claude-in-chrome': {
        type: 'stdio',
        command: 'chrome',
        args: [],
        scope: 'dynamic',
      },
    }
    const addedRules: string[] = []
    let receivedUpdaterFn = false
    const applied = applyComputerUsePostLoginRegistration(
      {
        enabled: true,
        newlyRegistered: true,
        mcpConfig: {
          'computer-use': {
            type: 'stdio',
            command: process.execPath,
            args: ['--computer-use-mcp'],
            scope: 'dynamic',
          },
        },
        allowedTools: ['mcp__computer-use__screenshot'],
      },
      {
        onChangeDynamicMcpConfig: next => {
          if (typeof next === 'function') {
            receivedUpdaterFn = true
            dynamicCfg = next(dynamicCfg as never)
          } else {
            dynamicCfg = next
          }
        },
        setAppState: updater => {
          const next = updater({
            toolPermissionContext: {
              mode: 'default',
              additionalWorkingDirectories: new Map(),
              alwaysAllowRules: {},
              alwaysDenyRules: {},
              alwaysAskRules: {},
              isBypassPermissionsModeAvailable: false,
            },
          } as never)
          addedRules.push(
            ...(next.toolPermissionContext.alwaysAllowRules.session ?? []),
          )
        },
      },
    )
    expect(applied).toBe(true)
    expect(receivedUpdaterFn).toBe(true)
    expect(dynamicCfg).toHaveProperty('computer-use')
    expect(dynamicCfg).toHaveProperty('claude-in-chrome')
    expect(addedRules).toContain('mcp__computer-use__screenshot')
  })

  test('#167 getComputerUseAppMode drives hideBeforeAction sub-gate cleanly', () => {
    const mode = getComputerUseAppMode()
    expect(['background', 'foreground']).toContain(mode)
    const subGates = getChicagoSubGates()
    if (mode === 'foreground') {
      expect(subGates.hideBeforeAction).toBe(false)
    }
  })

  test('#4 & #60 Code Mode allows background/Remote Control and downgrades resumed sessions to takenOut when off', () => {
    expect(
      evaluateCodeModeEligibility(
        {
          isBackground: true,
          isRemoteControl: true,
          isFirstPartyProvider: true,
          isModelSupported: true,
        },
        false,
      ),
    ).toBeUndefined()
    expect(
      evaluateCodeModeEligibility(
        {
          isTeammate: true,
          isFirstPartyProvider: true,
          isModelSupported: true,
        },
        false,
      ),
    ).toBe('unattended')

    const downgraded = planCodeModeFromSession({
      replMode: true,
      sessionId: 'sess-downgrade',
    })
    expect(downgraded.refused).toBeUndefined()
    expect(downgraded.takenOut?.notice).toContain(
      'continues with the ordinary tools',
    )
  })

  test('#258 detectHookDoubledBackslashesOnWindows detects 2+ single backslashes doubled including mixed UNC paths', () => {
    const unc = detectHookDoubledBackslashesOnWindows(
      'del \\\\srv\\share\\a\\b',
      'del \\\\srv\\\\share\\\\a\\\\b',
      'win32',
    )
    expect(unc.blocked).toBe(true)
    const multi = detectHookDoubledBackslashesOnWindows(
      'rm C:\\foo\\bar\\baz',
      'rm -v C:\\\\foo\\\\bar\\\\baz',
      'win32',
    )
    expect(multi.blocked).toBe(true)
  })

  test('#314 isSafeWorktreeLoopOrSourceCommand enforces strict path boundary and rejects bare/~/$/outside cd & source', () => {
    const root = '/tmp/wt'
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in a b; do cd /tmp/wt/sub && echo "$f"; done',
        root,
      ),
    ).toBe(true)
    // Prefix collision /tmp/wt-evil must be rejected
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in a b; do cd /tmp/wt-evil && echo "$f"; done',
        root,
      ),
    ).toBe(false)
    // Bare cd, cd ~, cd $DIR must be rejected
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in a; do cd && echo "$f"; done',
        root,
      ),
    ).toBe(false)
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in a; do cd ~ && echo "$f"; done',
        root,
      ),
    ).toBe(false)
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in a; do cd $HOME && echo "$f"; done',
        root,
      ),
    ).toBe(false)
    // Outside source / . must be rejected
    expect(isSafeWorktreeLoopOrSourceCommand('source /etc/profile', root)).toBe(
      false,
    )
    expect(isSafeWorktreeLoopOrSourceCommand('. ../escape.sh', root)).toBe(
      false,
    )
    expect(
      isSafeWorktreeLoopOrSourceCommand('source /tmp/wt/env.sh', root),
    ).toBe(true)

    // #314 cd option flags (-L, -P, -e, -@, --) must NOT bypass path validation
    for (const bypassCmd of [
      'for f in a; do cd -P /etc && echo "$f"; done',
      'for f in a; do cd -L /tmp/wt-evil && echo "$f"; done',
      'for f in a; do cd -e /etc && echo "$f"; done',
      'for f in a; do cd -@ /etc && echo "$f"; done',
      'for f in a; do cd -- /etc && echo "$f"; done',
      'for f in a; do cd -LP -- ../escape && echo "$f"; done',
      'for f in a; do cd -P && echo "$f"; done',
    ]) {
      expect(isSafeWorktreeLoopOrSourceCommand(bypassCmd, root)).toBe(false)
    }
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in a; do cd -P /tmp/wt/sub && echo "$f"; done',
        root,
      ),
    ).toBe(true)
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in a; do cd -- sub && echo "$f"; done',
        root,
      ),
    ).toBe(true)

    // #314 pushd outside worktree / stack rotation / bare pushd must be rejected
    for (const badPushd of [
      'for f in a; do pushd /etc && echo "$f"; done',
      'for f in a; do pushd .. && echo "$f"; done',
      'for f in a; do pushd -n /etc && echo "$f"; done',
      'for f in a; do pushd +1 && echo "$f"; done',
      'for f in a; do pushd && echo "$f"; done',
    ]) {
      expect(isSafeWorktreeLoopOrSourceCommand(badPushd, root)).toBe(false)
    }
    expect(
      isSafeWorktreeLoopOrSourceCommand(
        'for f in a; do pushd /tmp/wt/sub && echo "$f"; done',
        root,
      ),
    ).toBe(true)
  })

  test('#239 COMPACT_SUMMARY_OUTPUT_LIMIT_RETRY_PROMPT does not instruct leaving out <analysis> block', () => {
    const { COMPACT_SUMMARY_OUTPUT_LIMIT_RETRY_PROMPT } =
      require('../../services/compact/compact.js') as typeof import('../../services/compact/compact.js')
    expect(COMPACT_SUMMARY_OUTPUT_LIMIT_RETRY_PROMPT).not.toContain(
      'leave out the <analysis> block',
    )
    expect(COMPACT_SUMMARY_OUTPUT_LIMIT_RETRY_PROMPT).toContain(
      'Think only briefly.',
    )
  })

  test('#167 getDefaultComputerUseAppMode is deduplicated across gates.ts and catalogBehaviorAndIntegrationsRows.tsx', () => {
    const gates =
      require('../../utils/computerUse/gates.js') as typeof import('../../utils/computerUse/gates.js')
    const rows =
      require('../../components/Settings/config/catalogBehaviorAndIntegrationsRows.js') as typeof import('../../components/Settings/config/catalogBehaviorAndIntegrationsRows.js')
    expect(rows.getDefaultComputerUseAppMode).toBe(
      gates.getDefaultComputerUseAppMode,
    )
    expect(gates.getDefaultComputerUseAppMode('darwin', '24.1.0')).toBe(
      'background',
    )
    expect(gates.getDefaultComputerUseAppMode('darwin', '23.5.0')).toBe(
      'foreground',
    )
  })
})

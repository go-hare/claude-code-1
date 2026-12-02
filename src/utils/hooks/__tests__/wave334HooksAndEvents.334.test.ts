import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { parseCcrConflictReason } from '../../../cli/transports/ccrClient.js'
import { HOOK_EVENTS } from '../../../types/hookEvents.js'
import {
  registerPostSessionEndCleanup,
  runPostSessionEndCleanups,
} from '../../gracefulShutdown.js'
import { matchWildcardPattern } from '../../permissions/shellRuleMatching.js'
import {
  getRetryParseTimeoutMs,
  POWERSHELL_PARSER_ENV,
} from '../../powershell/parser.js'
import {
  CONFIG_CHANGE_GATE_TIMEOUT_MS,
  isSettingsFileHookBlocked,
  markSettingsFileHookBlocked,
  resetSettingsHookGateForTests,
  setConfigChangeGate,
  settleSettingsFileHookBlocked,
} from '../../settings/settings.js'
import {
  computeMissingDirBackoffMs,
  createMissingPathWatcher,
  MISSING_DIR_BACKOFF_BASE_MS,
  MISSING_DIR_BACKOFF_CAP_MS,
  UNRELATED_DIR_EVENT_THROTTLE_MS,
} from '../fileChangedWatcher.js'
import {
  ASYNC_REWAKE_FAST_EXIT_MS,
  ASYNC_REWAKE_LONG_RUN_BYPASS_MS,
  DEFAULT_STOP_HOOK_BLOCK_CAP,
  getStopHookBlockCap,
  resetAsyncRewakeCap,
  shouldAllowAsyncRewakeTurn,
} from '../hookAsyncRewake.js'
import { getHookMatchQuery, matchesPattern } from '../hookConfigRegistry.js'
import { boundHookResultOutputs } from '../hookEngine.js'
import {
  HOOK_PROGRESS_BACKPRESSURE_OUTPUT_CHARS,
  HOOK_PROGRESS_BACKPRESSURE_STDOUT_BYTES,
} from '../hookEvents.js'
import {
  formatHookMatchBlockedMessage,
  shouldFailClosedHookInput,
} from '../hookInputHelpers.js'
import {
  normalizePreSkillShellCommandOutput,
  PRE_SKILL_SHELL_PROMPT_AGENT_UNSUPPORTED,
  processHookJSONOutput,
} from '../hookOutputProcessor.js'
import { getHookEventMetadata } from '../hooksConfigManager.js'
import {
  appendBoundedHookOutput,
  HOOK_OUTPUT_HARD_CAP_CHARS,
  HOOK_OUTPUT_MAX_CHARS,
} from '../hookShellRunner.js'
import {
  HOOK_BLOCKING_TRUNCATE_CHARS,
  isPersistedOutputReference,
  truncateHookText,
} from '../persistHookOutput.js'
import { wordsOf } from '../windowsBashFastStart.js'

const tempDirs: string[] = []
const origBlockCap = process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  if (origBlockCap === undefined) {
    delete process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP
  } else {
    process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP = origBlockCap
  }
  resetAsyncRewakeCap()
  resetSettingsHookGateForTests()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Wave 3B (2.1.331 → 2.1.334) Hooks, Watchers, Permissions & Shutdown', () => {
  test('#2: PreSkillShellCommand event is registered, fail-closed, and normalizes hookSpecificOutput', () => {
    const eventMeta = getHookEventMetadata([])
    expect(HOOK_EVENTS).toContain('PreSkillShellCommand')
    expect(eventMeta.PreSkillShellCommand).toBeDefined()
    expect(eventMeta.PreSkillShellCommand.matcherMetadata?.fieldToMatch).toBe(
      'tool_name',
    )
    expect(eventMeta.PreSkillShellCommand.matcherMetadata?.values).toEqual([
      'Bash',
      'PowerShell',
    ])
    expect(shouldFailClosedHookInput('PreSkillShellCommand')).toBe(true)
    expect(
      getHookMatchQuery({
        session_id: 's1',
        transcript_path: '/tmp/t',
        cwd: '/tmp',
        hook_event_name: 'PreSkillShellCommand',
        tool_name: 'Bash',
        tool_input: { command: 'echo hi' },
        tool_use_id: 'tu1',
        command_name: 'demo',
        invoked_by: 'user',
      }),
    ).toBe('Bash')

    const msg = formatHookMatchBlockedMessage(
      'PreSkillShellCommand',
      'policy denied',
    )
    expect(msg).not.toContain('Retry with a different input')
    expect(PRE_SKILL_SHELL_PROMPT_AGENT_UNSUPPORTED).toContain(
      'PreSkillShellCommand',
    )

    const denied = normalizePreSkillShellCommandOutput(
      {
        hookSpecificOutput: {
          hookEventName: 'PreSkillShellCommand',
          permissionDecision: 'deny',
          permissionDecisionReason: 'disallowed inline command',
        },
      },
      'PreSkillShellCommand',
    )
    expect(denied.decision).toBe('block')
    expect(denied.reason).toContain('disallowed inline command')

    const asked = normalizePreSkillShellCommandOutput(
      {
        hookSpecificOutput: {
          hookEventName: 'PreSkillShellCommand',
          permissionDecision: 'ask',
          permissionDecisionReason: 'needs review',
        },
      },
      'PreSkillShellCommand',
    )
    expect(asked.decision).toBe('block')
    expect(asked.reason).toContain(
      "the hook asked for approval, which a skill can't wait for",
    )

    const processed = processHookJSONOutput({
      json: {
        hookSpecificOutput: {
          hookEventName: 'PreSkillShellCommand',
          permissionDecision: 'deny',
          permissionDecisionReason: 'blocked by policy',
        },
      },
      command: 'check.sh',
      hookName: 'PreSkillShellCommand:Bash',
      toolUseID: 'tu1',
      hookEvent: 'PreSkillShellCommand',
    })
    expect(processed.blockingError?.blockingError).toContain(
      'blocked by policy',
    )
  })

  test('#13: matchWildcardPattern avoids ReDoS freeze with many wildcards on a long command', () => {
    const longCmd = `git ${'a'.repeat(4000)}z`
    const pattern = 'git *a*a*a*a*a*a*a*a*a*a*a*a*b'
    const start = performance.now()
    const matched = matchWildcardPattern(pattern, longCmd)
    const elapsedMs = performance.now() - start
    expect(matched).toBe(false)
    expect(elapsedMs).toBeLessThan(100)

    expect(matchWildcardPattern('git *', 'git status --short')).toBe(true)
    expect(matchWildcardPattern('git *', 'git')).toBe(true)
    expect(matchWildcardPattern('git *', 'git\0status')).toBe(false)
    expect(matchWildcardPattern('npm * build *', 'npm run build --prod')).toBe(
      true,
    )
  })

  test('#14 & #235: bounded hook output buffer caps memory and defines stdout backpressure thresholds', () => {
    expect(HOOK_OUTPUT_MAX_CHARS).toBe(8_000_000)
    expect(HOOK_OUTPUT_HARD_CAP_CHARS).toBe(12_000_000)
    expect(HOOK_PROGRESS_BACKPRESSURE_OUTPUT_CHARS).toBe(1_000_000)
    expect(HOOK_PROGRESS_BACKPRESSURE_STDOUT_BYTES).toBe(16_777_216)

    // Small output passes through unchanged
    expect(appendBoundedHookOutput('hello ', 'world')).toBe('hello world')

    // Plain-text output exceeding 12MB hard cap is truncated down to ~8MB
    const bigPlain = `${'line\n'.repeat(2_400_000)}`
    const bounded = appendBoundedHookOutput(bigPlain, 'overflow-chunk\n')
    expect(bounded.length).toBeLessThan(HOOK_OUTPUT_HARD_CAP_CHARS)
    expect(bounded).toContain('truncated')
  })

  test('#15: truncateHookText and boundHookResultOutputs shorten logs over ~50,000 chars', async () => {
    expect(HOOK_BLOCKING_TRUNCATE_CHARS).toBe(50_000)
    const huge = 'X'.repeat(80_000)
    const shortened = truncateHookText(huge)
    expect(shortened.length).toBeLessThan(55_000)
    expect(shortened).toContain('truncated')

    expect(
      isPersistedOutputReference(
        huge,
        '<persisted-output>\nOutput too large (80KB). Full output saved to: /tmp/a\n</persisted-output>',
      ),
    ).toBe(true)
    expect(isPersistedOutputReference('short error', 'short error')).toBe(false)

    const bounded = await boundHookResultOutputs({
      hook: { type: 'command', command: 'hook.sh' },
      outcome: 'blocking',
      blockingError: {
        blockingError: 'E'.repeat(90_000),
        command: 'hook.sh',
      },
      message: undefined,
    })
    expect(bounded.blockingError?.blockingError.length).toBeLessThan(55_000)
  })

  test('#206: asyncRewake caps fast exit-2 wake loops at 8 (configurable via CLAUDE_CODE_STOP_HOOK_BLOCK_CAP)', () => {
    expect(DEFAULT_STOP_HOOK_BLOCK_CAP).toBe(8)
    expect(ASYNC_REWAKE_FAST_EXIT_MS).toBe(2_000)
    expect(ASYNC_REWAKE_LONG_RUN_BYPASS_MS).toBe(60_000)

    delete process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP
    expect(getStopHookBlockCap()).toBe(8)
    process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP = '3'
    expect(getStopHookBlockCap()).toBe(3)
    delete process.env.CLAUDE_CODE_STOP_HOOK_BLOCK_CAP

    resetAsyncRewakeCap()
    for (let i = 0; i < 8; i++) {
      expect(shouldAllowAsyncRewakeTurn('Stop', 'check.sh', 150)).toBe(true)
    }
    // 9th fast exit-2 wake is capped
    expect(shouldAllowAsyncRewakeTurn('Stop', 'check.sh', 150)).toBe(false)
    // Long-running (>=60s) hook bypasses the cap and resets counter
    expect(shouldAllowAsyncRewakeTurn('Stop', 'check.sh', 65_000)).toBe(true)
  })

  test('#218: post-SessionEnd cleanups run after SessionEnd hooks', async () => {
    const order: string[] = []
    const unregister = registerPostSessionEndCleanup(() => {
      order.push('plugin-zip-cache-cleanup')
    })
    expect(typeof unregister).toBe('function')
    await runPostSessionEndCleanups()
    expect(order).toEqual(['plugin-zip-cache-cleanup'])
    // Second run is a no-op because registry drains
    await runPostSessionEndCleanups()
    expect(order).toEqual(['plugin-zip-cache-cleanup'])
  })

  test('#230 & #232: missing-path watcher tracks multiple missing files in same dir with exponential backoff', async () => {
    expect(MISSING_DIR_BACKOFF_BASE_MS).toBe(1_000)
    expect(MISSING_DIR_BACKOFF_CAP_MS).toBe(60_000)
    expect(UNRELATED_DIR_EVENT_THROTTLE_MS).toBe(1_000)
    expect(computeMissingDirBackoffMs(1)).toBe(1_000)
    expect(computeMissingDirBackoffMs(2)).toBe(2_000)
    expect(computeMissingDirBackoffMs(3)).toBe(4_000)
    expect(computeMissingDirBackoffMs(10)).toBe(60_000)

    const dir = makeTempDir('fcw-334-')
    const fileA = join(dir, 'a.txt')
    const fileB = join(dir, 'b.txt')
    const appeared: string[] = []
    const watcher = createMissingPathWatcher([fileA, fileB], path => {
      appeared.push(path)
    })
    try {
      expect(watcher.pendingFiles).toBe(2)
      // Allow async attachDir fsStat to attach directory watcher
      const attachDeadline = Date.now() + 1000
      while (watcher.watchedDirs < 1 && Date.now() < attachDeadline) {
        await new Promise(r => setTimeout(r, 10))
      }
      expect(watcher.watchedDirs).toBe(1)
      writeFileSync(fileA, 'alpha')
      writeFileSync(fileB, 'beta')
      const deadline = Date.now() + 2000
      while (appeared.length < 2 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 25))
      }
      expect(appeared).toContain(fileA)
      expect(appeared).toContain(fileB)
    } finally {
      watcher.close()
    }
  })

  test('#291: settings hook-blocked latch and ConfigChange gate protect external edits', () => {
    expect(CONFIG_CHANGE_GATE_TIMEOUT_MS).toBe(1_500)
    const fakePath = '/tmp/claude-settings-291-test.json'
    expect(isSettingsFileHookBlocked(fakePath)).toBe(false)
    const runId = markSettingsFileHookBlocked(fakePath, true)
    expect(isSettingsFileHookBlocked(fakePath)).toBe(true)
    settleSettingsFileHookBlocked(fakePath, runId, false)
    expect(isSettingsFileHookBlocked(fakePath)).toBe(false)

    // Stale runId does not overwrite a newer mark
    const run1 = markSettingsFileHookBlocked(fakePath, true)
    const run2 = markSettingsFileHookBlocked(fakePath, true)
    settleSettingsFileHookBlocked(fakePath, run1, false)
    expect(isSettingsFileHookBlocked(fakePath)).toBe(true)
    settleSettingsFileHookBlocked(fakePath, run2, false)
    expect(isSettingsFileHookBlocked(fakePath)).toBe(false)

    let gateCalled = false
    setConfigChangeGate(async () => {
      gateCalled = true
      return true
    })
    expect(gateCalled).toBe(false)
  })

  test('#305: Windows Git Bash fast-start helpers and PowerShell parser retry timeout/env', () => {
    expect(POWERSHELL_PARSER_ENV.DOTNET_EnableDiagnostics).toBe('0')
    expect(POWERSHELL_PARSER_ENV.POWERSHELL_DIAGNOSTICS_OPTOUT).toBe('1')
    expect(getRetryParseTimeoutMs(5_000)).toBe(10_000)
    expect(getRetryParseTimeoutMs(20_000)).toBe(30_000)

    expect(wordsOf('bash /scripts/check.sh --flag', {})).toEqual([
      '/scripts/check.sh',
      '--flag',
    ])
    // Leading flag like `-c` is rejected so bash flags go through outer shell
    expect(wordsOf('bash -c "echo ok"', {})).toBeUndefined()
    // Non-bash or shell metacharacters fall back to undefined
    expect(wordsOf('echo hi | grep hi', {})).toBeUndefined()
  })

  test('#306: matchesPattern caches exact-list Sets and compiled RegExp patterns', () => {
    expect(matchesPattern('Bash', 'Bash|Edit|Write')).toBe(true)
    expect(matchesPattern('Read', 'Bash|Edit|Write')).toBe(false)
    expect(matchesPattern('mcp__github__list', '^mcp__github__')).toBe(true)
    expect(matchesPattern('mcp__slack__post', '^mcp__github__')).toBe(false)
  })

  test('#539: parseCcrConflictReason detects session_not_active from header or JSON body', () => {
    expect(parseCcrConflictReason('session_not_active', undefined)).toBe(
      'session_not_active',
    )
    expect(
      parseCcrConflictReason(undefined, {
        error: { reason: 'session_not_active' },
      }),
    ).toBe('session_not_active')
    expect(parseCcrConflictReason('epoch_stale', undefined)).toBe('epoch_stale')
    expect(parseCcrConflictReason(undefined, 'plain text')).toBeUndefined()
  })

  test('#230/#232: watcher handles non-existent parent directory without throwing', () => {
    const base = makeTempDir('fcw-missing-dir-')
    const nestedMissing = join(base, 'not-yet-created', 'target.json')
    const watcher = createMissingPathWatcher([nestedMissing], () => {})
    try {
      expect(watcher.pendingFiles).toBe(1)
      mkdirSync(join(base, 'not-yet-created'), { recursive: true })
    } finally {
      watcher.close()
    }
  })
})

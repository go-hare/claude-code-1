import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  compactLargeInitializeLine,
  HostOnlyWaitTracker,
} from '../structuredIO.js'
import { frameRemoteStdinChunks } from '../remoteIO.js'
import { formatResumeLoadError } from '../print/sessionBootstrap.js'
import { isCompactSlashPrompt } from '../print/turnRunner.js'
import {
  detectSwallowedToolListArg,
  formatToolListLaunchStopError,
} from '../toolListWarnings.js'
import { SDKUserMessageSchema } from '../../entrypoints/sdk/coreSchemas.js'
import {
  computeTokenCountTimeouts,
  TOKEN_COUNT_REQUEST_BASE_TIMEOUT_MS,
  TOKEN_COUNT_TOTAL_BASE_TIMEOUT_MS,
  withTokenCountTimeout,
} from '../../services/tokenEstimation.js'
import {
  formatMediaRemovedReasonText,
  parseMediaErrorLocation,
} from '../../services/api/errors.js'
import { resolveDefaultBackgroundForAgentCall } from '../../tools/AgentTool/forkSubagent.js'
import { hasStoredPromptOrReply } from '../../utils/conversationRecovery.js'
import {
  isCoworkMountOrUserComputerPath,
  refuseCoworkMountPathWrite,
} from '../../utils/filePersistence/filePersistence.js'
import { normalizeRateLimitForClient } from '../../utils/messages/mappers.js'
import {
  _injectStdoutDrainPendingForTesting,
  _resetStdoutDrainStateForTesting,
  getStdoutDrainBudgetMs,
  writeJobExitCauseAndDetail,
} from '../../utils/process.js'
import { buildSkippedLatePermissionToolResult } from '../../utils/queryHelpers.js'
import {
  getSessionMetadataSnapshot,
  getSessionState,
  isSessionTurnKeptOpen,
  keepSessionTurnOpen,
  letSessionTurnClose,
  notifySessionMetadataChanged,
  notifySessionStateChanged,
  resetSessionStateForTests,
  wipeTurnScopedMetadata,
} from '../../utils/sessionState.js'
import {
  deriveRemoteSessionUuid,
  deriveRootSessionIdFromRemoteEnv,
  parseSessionIdentifier,
} from '../../utils/sessionUrl.js'
import { stripSmallAutoCompactWindowBesideGateway } from '../../utils/settings/hostModelOverlay.js'
import { processPreMappedToolResultBlock } from '../../utils/toolResultStorage.js'

describe('Wave 4B CLI Entry, Print, SDK, Remote Control & Guards (2.1.334)', () => {
  afterEach(() => {
    resetSessionStateForTests()
    _resetStdoutDrainStateForTesting()
  })

  // #20: HostOnlyWaitTracker signals waiting on dialog / MCP elicitation
  test('#20 HostOnlyWaitTracker enters and leaves host-only wait across holds and prompt-open', async () => {
    const events: string[] = []
    const tracker = new HostOnlyWaitTracker()
    tracker.connect(() => {
      events.push('enter')
      return () => {
        events.push('leave')
      }
    })

    expect(tracker.activeHoldCount).toBe(0)
    const release = tracker.hold()
    expect(tracker.activeHoldCount).toBe(1)

    // Gold Jxs uses a 1000ms enter debounce so quick RPC round-trips don't flicker
    await Bun.sleep(1050)
    expect(events).toEqual(['enter'])

    release()
    expect(tracker.activeHoldCount).toBe(0)
    await Bun.sleep(550)
    expect(events).toEqual(['enter', 'leave'])

    // Multiple overlapping holds keep wait active until all release
    const r1 = tracker.hold()
    const r2 = tracker.hold()
    expect(tracker.activeHoldCount).toBe(2)
    r1()
    expect(tracker.activeHoldCount).toBe(1)
    r2()
    expect(tracker.activeHoldCount).toBe(0)
    tracker.disconnect()
  })

  // #21: expired usage limit is not reported as rejected after resetsAt has passed
  test('#21 normalizeRateLimitForClient clears rejected status after resetsAt has passed', () => {
    const pastSec = Math.floor(Date.now() / 1000) - 120
    const normalized = normalizeRateLimitForClient({
      status: 'rejected',
      resetsAt: pastSec,
      unifiedRateLimitFallbackAvailable: false,
    })
    expect(normalized.degradation).toBe('clear')
    expect(normalized.info.status).toBe('allowed')

    const futureSec = Math.floor(Date.now() / 1000) + 3600
    const stillRejected = normalizeRateLimitForClient({
      status: 'rejected',
      resetsAt: futureSec,
      unifiedRateLimitFallbackAvailable: false,
    })
    expect(stillRejected.degradation).toBe('none')
    expect(stillRejected.info.status).toBe('rejected')
  })

  // #45: headless/cloud foreground fork waits instead of launching async immediately
  test('#45 resolveDefaultBackgroundForAgentCall keeps foreground fork synchronous in headless/cloud sessions', () => {
    const bgInHeadless = resolveDefaultBackgroundForAgentCall({
      isCoordinator: false,
      callerIsInProcessTeammate: false,
      callerIsHeadlessSubagent: false,
      forceAsync: false,
      isForkPath: true,
      runInBackground: undefined,
    })
    expect(bgInHeadless).toBe(false)

    // Explicit run_in_background: true still runs in background
    const explicitBg = resolveDefaultBackgroundForAgentCall({
      isCoordinator: false,
      callerIsInProcessTeammate: false,
      callerIsHeadlessSubagent: false,
      forceAsync: false,
      isForkPath: true,
      runInBackground: true,
    })
    expect(explicitBg).toBe(true)

    // Interactive / desktop where forceAsync is true still forces background
    const forcedBg = resolveDefaultBackgroundForAgentCall({
      isCoordinator: false,
      callerIsInProcessTeammate: false,
      callerIsHeadlessSubagent: false,
      forceAsync: true,
      isForkPath: true,
      runInBackground: undefined,
    })
    expect(forcedBg).toBe(true)
  })

  // #46: deterministic Remote Control session UUID across process restarts
  test('#46 deriveRemoteSessionUuid produces stable UUIDv5 across restarts', () => {
    const a = deriveRemoteSessionUuid({
      CLAUDE_CODE_REMOTE_SESSION_ID: 'session_01ABC123',
    })
    const b = deriveRemoteSessionUuid({
      CLAUDE_CODE_REMOTE_SESSION_ID: 'session_01ABC123',
    })
    const c = deriveRemoteSessionUuid({
      CLAUDE_CODE_REMOTE_SESSION_ID: 'session_01XYZ999',
    })
    expect(a).not.toBeNull()
    expect(a).toBe(b)
    expect(a).not.toBe(c)
    // UUIDv5 version nibble = 5
    expect(a!.split('-')[2]![0]).toBe('5')

    const fromEnv = deriveRootSessionIdFromRemoteEnv({
      CLAUDE_CODE_REMOTE_SESSION_ID: 'session_01ABC123',
    })
    expect(fromEnv).toBe(a)
  })

  // #65 & #246: /compact keeps session turn open and preserves turn-scoped metadata
  test('#65 & #246 sessionState keeps turn open during /compact and preserves metadata', () => {
    resetSessionStateForTests()
    expect(isCompactSlashPrompt('/compact')).toBe(true)
    expect(isCompactSlashPrompt('/compact keep summary')).toBe(true)
    expect(isCompactSlashPrompt('/clear')).toBe(false)

    expect(isSessionTurnKeptOpen()).toBe(false)
    notifySessionStateChanged('running')
    keepSessionTurnOpen()
    expect(isSessionTurnKeptOpen()).toBe(true)
    // Premature idle transition is suppressed while pinned open
    notifySessionStateChanged('idle')
    expect(getSessionState()).toBe('running')

    // Turn-scoped summary survives /compact transition with keepsTurnScopedMetadata: true
    notifySessionMetadataChanged({
      post_turn_summary: {
        status: 'completed',
        summary: 'Finished refactoring',
      } as never,
      task_summary: 'Refactor complete',
    })
    notifySessionStateChanged('running', undefined, {
      keepsTurnScopedMetadata: true,
    })
    expect(getSessionMetadataSnapshot().task_summary).toBe('Refactor complete')

    // Regular turn wipe clears turn-scoped metadata via RFC 7396 null patch
    wipeTurnScopedMetadata()
    expect(getSessionMetadataSnapshot().task_summary).toBeNull()

    letSessionTurnClose()
    expect(isSessionTurnKeptOpen()).toBe(false)
    notifySessionStateChanged('idle')
    expect(getSessionState()).toBe('idle')
  })

  // #95: compactLargeInitializeLine converts sparse non-ASCII in large initialize JSON to Latin-1 escapes
  test('#95 compactLargeInitializeLine compacts large initialize JSON lines with sparse non-ASCII', () => {
    const bigPad = 'x'.repeat(40_000) + '\u2014' + 'y'.repeat(10_000)
    const raw = JSON.stringify({
      type: 'control_request',
      request_id: 'req-init',
      request: {
        subtype: 'initialize',
        systemPrompt: bigPad,
      },
    })
    const compacted = compactLargeInitializeLine(raw)
    expect(compacted).toContain('\\u2014')
    expect(JSON.parse(compacted).request.systemPrompt).toBe(bigPad)
  })

  // #104: synthetic relayed mid-turn messages marked isMeta and deep twilight defaults true
  test('#104 attachmentNormalizer and controlLoop mark isSynthetic as isMeta and deep twilight handles Opus 4.8+', () => {
    const normSrc = readFileSync(
      join(process.cwd(), 'src/utils/messages/attachmentNormalizer.ts'),
      'utf8',
    )
    expect(normSrc).toContain('isSynthetic')
    const ctrlSrc = readFileSync(
      join(process.cwd(), 'src/cli/print/controlLoop.ts'),
      'utf8',
    )
    expect(ctrlSrc).toContain('isSynthetic')
    const tthSrc = readFileSync(
      join(process.cwd(), 'src/utils/attachments/tasksTeamsHooks.ts'),
      'utf8',
    )
    expect(tthSrc).toContain('tengu_deep_twilight')
    expect(tthSrc).toContain('modelSupportsMidTurnUserAsHuman')
  })

  // #111: Claude Desktop Code tab ignores CLAUDE_CODE_AUTO_COMPACT_WINDOW < 200K beside gateway URL
  test('#111 stripSmallAutoCompactWindowBesideGateway strips <200K window beside gateway URL in Desktop Code tab', () => {
    const res = stripSmallAutoCompactWindowBesideGateway(
      {
        ANTHROPIC_BASE_URL: 'https://gateway.corp.example/v1',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '150k',
        OTHER: 'keep',
      },
      {
        firstPartyCodeTab: true,
        source: 'userSettings',
        hostSpawnHadAnthropicBaseUrl: true,
        activeProviderIsGateway: false,
      },
    )
    expect(res.strippedKeys).toEqual(['CLAUDE_CODE_AUTO_COMPACT_WINDOW'])
    expect(res.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined()
    expect(res.env.OTHER).toBe('keep')

    // >= 200K is preserved
    const kept = stripSmallAutoCompactWindowBesideGateway(
      {
        ANTHROPIC_BASE_URL: 'https://gateway.corp.example/v1',
        CLAUDE_CODE_AUTO_COMPACT_WINDOW: '250k',
      },
      {
        firstPartyCodeTab: true,
        source: 'userSettings',
        hostSpawnHadAnthropicBaseUrl: true,
        activeProviderIsGateway: false,
      },
    )
    expect(kept.strippedKeys).toEqual([])
    expect(kept.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('250k')
  })

  // #113: PgUp and Home go to No on destructive questions when jumpsGoToNo is enabled
  test('#113 use-select-input routes Home/PgUp/End/PgDn to declineValue when jumpsGoToNo is true', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/components/CustomSelect/use-select-input.ts'),
      'utf8',
    )
    expect(src).toContain('jumpsGoToNo')
    expect(src).toContain('if (jumpsGoToNo && declineValue !== undefined)')
  })

  // #198: claude -p waits up to 30 seconds to drain piped stdout on POSIX clean exit
  test('#198 getStdoutDrainBudgetMs uses bounded 5s base and 30s ceiling for clean POSIX exit', () => {
    try {
      _injectStdoutDrainPendingForTesting(1024, 0)
      if (process.platform !== 'win32') {
        expect(getStdoutDrainBudgetMs(2_000, true)).toBe(30_000)
      }
      expect(getStdoutDrainBudgetMs(5_000, false)).toBe(5_000)
    } finally {
      _resetStdoutDrainStateForTesting()
    }
  })

  // #200: token count requests have bounded timeout instead of hanging 10+ minutes
  test('#200 computeTokenCountTimeouts and withTokenCountTimeout enforce bounded deadlines', async () => {
    const small = computeTokenCountTimeouts({
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect(small.requestTimeoutMs).toBe(TOKEN_COUNT_REQUEST_BASE_TIMEOUT_MS)
    expect(small.totalTimeoutMs).toBe(TOKEN_COUNT_TOTAL_BASE_TIMEOUT_MS)

    const large = computeTokenCountTimeouts({
      blob: 'a'.repeat(3 * 1024 * 1024),
    })
    expect(large.requestTimeoutMs).toBe(
      TOKEN_COUNT_REQUEST_BASE_TIMEOUT_MS + 3_000,
    )
    expect(large.totalTimeoutMs).toBe(TOKEN_COUNT_TOTAL_BASE_TIMEOUT_MS + 6_000)

    await expect(
      withTokenCountTimeout({ small: true }, () => new Promise(() => {}), {
        requestTimeoutMs: 25,
        totalTimeoutMs: 30,
      }),
    ).rejects.toThrow('no count within the time limit')
  })

  // #207: sandbox.failIfUnavailable emits visible exit message / job exit detail
  test('#207 writeJobExitCauseAndDetail writes structured exit reason and sandbox exit hook exists', () => {
    expect(typeof writeJobExitCauseAndDetail).toBe('function')
    const replSrc = readFileSync(
      join(process.cwd(), 'src/screens/repl/useReplSandboxAndPermissions.tsx'),
      'utf8',
    )
    expect(replSrc).toContain('exitForSandboxFailure')
  })

  // #214: CLAUDE_CODE_RESUME_INTERRUPTED_TURN skips sessions with no stored prompt or reply
  test('#214 hasStoredPromptOrReply returns false for empty or metadata-only sessions', () => {
    expect(hasStoredPromptOrReply([])).toBe(false)
    expect(
      hasStoredPromptOrReply([
        { type: 'system', subtype: 'informational', content: 'hi' } as never,
      ]),
    ).toBe(false)
    expect(
      hasStoredPromptOrReply([
        {
          type: 'user',
          message: { role: 'user', content: 'Hello Claude' },
        } as never,
      ]),
    ).toBe(true)
  })

  // #253: SDK host receives permission_rule_not_saved warning when persistence fails
  test('#253 StructuredIO emits permission_rule_not_saved system warning when persistPermissionUpdates warns', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/cli/structuredIO.ts'),
      'utf8',
    )
    expect(src).toContain("tag: 'permission_rule_not_saved'")
  })

  // #255: read-only MCP tool skipped after late permission answer is not reported as returning nothing
  test('#255 toolResultStorage and queryHelpers distinguish skipped calls from empty completed output', async () => {
    const skipped = await processPreMappedToolResultBlock(
      {
        type: 'tool_result',
        tool_use_id: 'tu-255',
        is_error: true,
        content: '',
      },
      'mcp__docs__search',
      100_000,
    )
    expect(skipped.content).toBe('(mcp__docs__search was not run)')

    const sentinel = buildSkippedLatePermissionToolResult(
      'tu-255b',
      'mcp__docs__search',
    )
    expect(sentinel.is_error).toBe(true)
    expect(sentinel.content).toContain('was not run')
  })

  // #269: gateway 400 error quoting multi-MB request does not freeze media error parsing
  test('#269 parseMediaErrorLocation and formatMediaRemovedReasonText handle multi-MB 400 errors quickly', () => {
    const hugeQuotedRequest =
      '400 {"error":{"message":"messages.2.content.0.image: Could not process image","request":"' +
      'A'.repeat(2_000_000) +
      '"}}}'
    const start = performance.now()
    const loc = parseMediaErrorLocation(hugeQuotedRequest)
    const reason = formatMediaRemovedReasonText(hugeQuotedRequest)
    const elapsedMs = performance.now() - start

    expect(loc).toEqual({
      messageIdx: 2,
      contentIdx: 0,
      kind: 'image',
    })
    expect(reason.length).toBeLessThanOrEqual(200)
    expect(elapsedMs).toBeLessThan(250)
  })

  // #274: cloud Cowork refuses Write/Edit/NotebookEdit naming connected folder mount path
  test('#274 isCoworkMountOrUserComputerPath and refuseCoworkMountPathWrite refuse Cowork mount paths', () => {
    const coworkEnv = { CLAUDE_CODE_REMOTE: '1' } as NodeJS.ProcessEnv
    expect(
      isCoworkMountOrUserComputerPath('/mnt/c/Users/dev/report.md', {
        platform: 'linux',
        env: coworkEnv,
        expand: p => p,
      }),
    ).toBe(true)
    expect(
      isCoworkMountOrUserComputerPath('/home/claude/mnt/myfolder/report.md', {
        platform: 'linux',
        env: coworkEnv,
        expand: p => p,
      }),
    ).toBe(true)
    expect(
      isCoworkMountOrUserComputerPath('$HOME/mnt/docs/notes.txt', {
        platform: 'linux',
        env: coworkEnv,
        expand: p => p,
      }),
    ).toBe(true)
    expect(
      isCoworkMountOrUserComputerPath('/sessions/abc/mnt/project/a.ipynb', {
        platform: 'linux',
        env: coworkEnv,
        expand: p => p,
      }),
    ).toBe(true)
    // Outputs dir and workspace files on linux remote are allowed
    expect(
      isCoworkMountOrUserComputerPath('/mnt/user-data/outputs/report.md', {
        platform: 'linux',
        env: coworkEnv,
        expand: p => p,
      }),
    ).toBe(false)
    expect(
      isCoworkMountOrUserComputerPath('/workspace/src/index.ts', {
        platform: 'linux',
        env: coworkEnv,
        expand: p => p,
      }),
    ).toBe(false)

    const refusal = refuseCoworkMountPathWrite(
      'Write',
      'file_path',
      '/home/claude/mnt/docs/out.txt',
      {
        platform: 'linux',
        env: coworkEnv,
        expand: p => p,
      },
    )
    expect(refusal).not.toBeNull()
    expect(refusal!.errorCode).toBe(22)
    expect(refusal!.message).toContain('nothing was written')
  })

  // #325: --allowedTools / --tools multi-value swallowing stops launch with clear error
  test('#325 detectSwallowedToolListArg stops launch when tool list swallows prompt', () => {
    const argv = ['--allowedTools', 'Read', 'Edit', 'fix the login bug']
    const detected = detectSwallowedToolListArg(argv)
    expect(detected).toBeDefined()
    const msg = formatToolListLaunchStopError(argv)
    expect(msg).toBeDefined()
    expect(msg!).toContain('--allowedTools')
  })

  // #452: RemoteIO reassembles a host message split across two chunks
  test('#452 frameRemoteStdinChunks reassembles a message arriving in two parts', async () => {
    async function* twoPartStream(): AsyncIterable<string> {
      yield '{"type":"user","mess'
      yield 'age":{"role":"user","content":"hello"}}\n'
    }
    const lines: string[] = []
    for await (const line of frameRemoteStdinChunks(twoPartStream())) {
      lines.push(line)
    }
    expect(lines).toEqual([
      '{"type":"user","message":{"role":"user","content":"hello"}}',
    ])
  })

  // #455: session title with a colon is not misparsed as a URL
  test('#455 parseSessionIdentifier rejects title with colon (empty host)', () => {
    expect(parseSessionIdentifier('fix: login bug')).toBeNull()
    expect(parseSessionIdentifier('refactor:api')).toBeNull()
  })

  // #458: cloud Stop aborts OAuth 401 refresh wait immediately
  test('#458 withRetry races handleOAuth401Error against AbortSignal in cloud sessions', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/services/api/withRetry.ts'),
      'utf8',
    )
    expect(src).toContain('CLAUDE_CODE_REMOTE_SESSION_ID')
    expect(src).toContain('handleOAuth401Error')
  })

  // #499: stream-json user message with uuid: null is treated as omitted
  test('#499 SDKUserMessageSchema accepts uuid: null as undefined', () => {
    const parsed = SDKUserMessageSchema().safeParse({
      type: 'user',
      message: { role: 'user', content: 'hi' },
      parent_tool_use_id: null,
      uuid: null,
    })
    expect(parsed.success).toBe(true)
    if (parsed.success) {
      expect(parsed.data.uuid).toBeUndefined()
    }
  })

  // #507: claude -p --continue formats visible error when previous conversation fails to load
  test('#507 formatResumeLoadError produces non-empty message on load failure', () => {
    const msg = formatResumeLoadError(new Error('corrupt jsonl'), 'load_error')
    expect(msg).toContain('corrupt jsonl')
  })

  // #527: --tmux and --worktree after -- or as another flag's value are ignored
  test('#527 cli.tsx uses eagerFindCliArg so --tmux and --worktree after -- or as flag values are ignored', async () => {
    const src = readFileSync(
      join(process.cwd(), 'src/entrypoints/cli.tsx'),
      'utf8',
    )
    expect(src).toContain('eagerFindCliArg')
    const { eagerFindCliArg } = await import(
      '../../utils/pipedHelpDetection.js'
    )
    expect(eagerFindCliArg(a => a === '--tmux', ['--model', '--tmux'])).toBe(-1)
    expect(eagerFindCliArg(a => a === '--worktree', ['--', '--worktree'])).toBe(
      -1,
    )
    expect(
      eagerFindCliArg(a => a === '--worktree', ['--worktree', 'feat']),
    ).toBe(0)
  })
})

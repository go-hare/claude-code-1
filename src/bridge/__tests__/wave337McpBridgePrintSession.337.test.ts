/**
 * Behavioral regression tests for Wave 2C Bridge, Remote Control, CCR Transport,
 * Print/Headless/SDK, SessionStorage, CLI Flags & Agents Registry (2.1.335–2.1.337):
 * #14, #18, #26, #37, #42, #43, #50, #51, #53, #60, #66, #67, #72, #89, #130,
 * #144, #146, #151, #152, #153, #160, #161, #163, #171, #172, #176, #185, #187,
 * #191, #192, #194, #195, #202, #203, #207, #216, #322, #323, #328, #329, #339,
 * #341, #351, #352, #356, #361, #365, #379, #393, #396.
 */
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UUID } from 'node:crypto'
import {
  formatHostDisconnectedToolError,
  isPrintInputClosed,
  isReadOnlyHelperProcess,
  markPrintInputClosed,
  resetPrintInputClosedForTests,
  resolveResumedScratchpadDir,
  shortSessionFolderName,
} from '../../bootstrap/state/sessionLifecycle.js'
import {
  formatResumeToolListFlag,
  sanitizeCliToolListWithWarnings,
} from '../../cli/main/permissionsAndTools.js'
import {
  applyAutoModeUncheckedResultError,
  buildModelSessionMetadataFrame,
  buildSessionStartTitleChangedFrame,
  CloudUsageLimitNotificationGuard,
  evaluateRestartRescueSuppression,
  extractMcpPromptServerName,
  getAutoModeUncheckedErrorLine,
  InterruptedResultWait,
  isOneShotNestedPrintRun,
  isSandboxedEnterprisePrintSkip,
  PreTurnInterruptSparesTracker,
  SendNowAndDrainLatch,
  StopRetirementTracker,
  waitForPendingMcpServer,
} from '../../cli/print/wave337PrintRuntime.js'
import {
  computePayloadScaledTimeoutMs,
  shouldSkipGoodbyeDuringResumeLoad,
  uploadEventBatchWithFallback,
} from '../../cli/transports/ccrClient.js'
import {
  checkBackgroundOAuthOrgConflict,
  sliceMessagesExcludingBackgroundCommand,
} from '../../commands/background/background.js'
import type { MCPServerConnection } from '../../services/mcp/types.js'
import {
  getSessionViewMode,
  parseRestoredViewMode,
  resetSessionStateForTests,
  restoreAndSyncViewMode,
  setSessionViewMode,
} from '../../utils/sessionState.js'
import {
  EARLY_CHECKPOINT_WHERE_NEEDED_KILL_SWITCH,
  findUnresolvedToolUseAcrossBranches,
  isEarlyCheckpointWhereNeededEnabled,
  isEphemeralChildSession,
  isExitSlashCommandEntry,
  normalizeSessionNameForLookup,
  preservePostCompactionHeadOnReplay,
  sessionNameMatchesQuery,
  shouldSkipPreCompactRowsOnResume,
  shouldSkipStaleExitLeafWrite,
  truncateSessionNameGraphemeSafe,
} from '../../utils/sessionStorage.js'
import { CheckpointReachTracker } from '../../utils/sessionStorage/transcriptChain.js'
import {
  assertNonEmptyBridgeTeleport,
  EMPTY_BRIDGE_TELEPORT_ERROR,
} from '../../utils/teleport/api.js'
import { TeammateBridgePermissionTracker } from '../bridgePermissionCallbacks.js'
import { formatLiteralGitPathspec } from '../buildWorkspaceDiffResponse.js'
import {
  localOutputIsNewer,
  matchesAttachedFileName,
  normalizeAttachmentPlainName,
  resolveNonClobberingAttachmentPath,
} from '../inboundAttachments.js'
import {
  shouldArchiveEmptyRcSessionOnExit,
  shouldSkipIdleTouchOnHostExit,
} from '../replBridge.js'
import { parseSessionTitleChangedLine } from '../sessionRunner.js'
import {
  createTurnEndPendingHoldState,
  holdAtTurnEnd,
  keepsTurnEnded,
  reportAfterTurnEnded,
  type PendingControlRequestEntry,
} from '../turnEndPendingHold.js'

describe('Wave 2C Bridge / RC / CCR / Print / SessionStorage 2.1.335–2.1.337 alignment', () => {
  test('#14 & #153 emit system/session_metadata { model } and parse session_title_changed (session_start)', () => {
    const frame = buildModelSessionMetadataFrame('claude-opus-4-6', 'sess-1')
    expect(frame.type).toBe('system')
    expect(frame.subtype).toBe('session_metadata')
    expect(frame.metadata).toEqual({ model: 'claude-opus-4-6' })
    expect(frame.session_id).toBe('sess-1')

    const titleFrame = buildSessionStartTitleChangedFrame(
      'Investigate auth',
      'sess-1',
    )
    const parsed = parseSessionTitleChangedLine(JSON.stringify(titleFrame))
    expect(parsed).toEqual({
      name: 'Investigate auth',
      byUser: false,
      atStart: true,
    })
  })

  test('#18 InterruptedResultWait holds shutdown until result written & flushes transcript', async () => {
    const wait = new InterruptedResultWait()
    wait.hold('result')
    expect(wait.isHolding).toBe(true)
    let flushed = false
    setTimeout(() => wait.noteResultWritten(), 15)
    await wait.waitForShutdownDrain(async () => {
      flushed = true
    })
    expect(wait.isHolding).toBe(false)
    expect(flushed).toBe(true)
  })

  test('#26, #144, #356 StopRetirementTracker & rescue suppression prevent duplicate reruns after restart', async () => {
    const tracker = new StopRetirementTracker()
    const persisted: unknown[] = []
    await tracker.recordStopRow(
      'parked_permission_stopped',
      { requestId: 'req-1', toolUseId: 'tu-1' },
      async row => {
        persisted.push(row)
      },
    )
    await tracker.stopRowsWritten
    expect(tracker.parkedPermissionRetirement).toBe(true)
    expect(tracker.rescueSuppressed).toBe(true)
    expect(persisted).toHaveLength(1)

    expect(
      evaluateRestartRescueSuppression({
        messages: [{ type: 'user', uuid: 'u1' }, tracker.rows[0]!],
      }),
    ).toEqual({ suppress: true, reason: 'parked_permission_stopped' })

    expect(
      evaluateRestartRescueSuppression({
        messages: [{ type: 'assistant', uuid: 'a1' }],
      }),
    ).toEqual({ suppress: true, reason: 'tail_not_a_stored_prompt' })

    // Pre-reply cancel marker suppresses rerun
    const preReplyTracker = new StopRetirementTracker()
    await preReplyTracker.recordStopRow('pre_reply_cancelled', {
      userMessageUuid: 'u2',
    })
    expect(
      evaluateRestartRescueSuppression({
        messages: [{ type: 'user', uuid: 'u2' }, preReplyTracker.rows[0]!],
      }),
    ).toEqual({ suppress: true, reason: 'pre_reply_cancelled' })
  })

  test('#37 & #323 ZWJ/ZWNJ preservation in session name lookup & grapheme-safe truncation', () => {
    const persian = 'می‌خواهم تست' // contains U+200C ZWNJ
    const emoji = '👨‍👩‍👧‍👦 family' // contains U+200D ZWJ
    expect(normalizeSessionNameForLookup(persian)).toContain('\u200c')
    expect(sessionNameMatchesQuery(persian, 'می‌خواهم', false)).toBe(true)
    expect(sessionNameMatchesQuery(persian, 'میخواهم', false)).toBe(true)
    expect(sessionNameMatchesQuery(emoji, '👨‍👩‍👧‍👦', false)).toBe(true)

    const truncatedEmoji = truncateSessionNameGraphemeSafe(emoji, 4)
    expect(truncatedEmoji.startsWith('👨‍👩‍👧‍👦')).toBe(true)
  })

  test('#42 rewindCutOfLoad + clearedToEmpty and #361 preservePostCompactionHeadOnReplay', () => {
    const cp = new CheckpointReachTracker()
    const u1 = '11111111-1111-4111-8111-111111111111' as UUID
    const u2 = '22222222-2222-4222-8222-222222222222' as UUID
    const cutMsg = {
      type: 'user' as const,
      uuid: u2,
      parentUuid: u1,
      sessionId: 'sess-1',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'user' as const, content: 'cut text' },
    }
    cp.onMessage(cutMsg as never, true)
    cp.onLastPrompt({ leafUuid: u1, rewound: true, cutUuid: u2 })
    expect(cp.rewindCutOfLoad()).toEqual({
      anchorUuid: u1,
      cutRow: cutMsg as never,
      clearedToEmpty: false,
    })

    cp.onLastPrompt({ leafUuid: null, explicit: true })
    expect(cp.rewindCutOfLoad()).toEqual({
      anchorUuid: undefined,
      cutRow: undefined,
      clearedToEmpty: true,
    })

    const replayGuard = preservePostCompactionHeadOnReplay({
      currentMessages: [
        { uuid: 'pre-1', type: 'user' },
        { uuid: 'cb-1', type: 'system', subtype: 'compact_boundary' },
        { uuid: 'post-1', type: 'user' },
        { uuid: 'post-2', type: 'assistant' },
      ],
      incomingMessageUuid: 'pre-1',
    })
    expect(replayGuard.conversationHasCompactBoundary).toBe(true)
    expect(replayGuard.shouldKeepCurrentHead).toBe(true)
    expect(replayGuard.latestLeafUuid).toBe('post-2')
  })

  test('#50 turnEndPendingHold keeps requires_action at turn end and returns to idle when cleared', () => {
    const holdState = createTurnEndPendingHoldState()
    const req: PendingControlRequestEntry = {
      request: {
        request: { subtype: 'request_user_dialog', tool_use_id: 'repl_form_1' },
      },
      details: {
        tool_name: 'user_dialog',
        action_description: 'Fill form',
        tool_use_id: 'repl_form_1',
        request_id: 'req-form-1',
      },
    }
    const pending = new Map<string, PendingControlRequestEntry>([
      ['req-form-1', req],
    ])
    expect(keepsTurnEnded(holdState, req.request)).toBe(true)
    const transitions: string[] = []
    const held = holdAtTurnEnd(
      holdState,
      pending,
      id => pending.has(id),
      'running',
      s => transitions.push(s),
    )
    expect(held).toBe(true)
    expect(transitions).toEqual(['requires_action'])

    pending.delete('req-form-1')
    reportAfterTurnEnded(
      holdState,
      pending,
      id => pending.has(id),
      'requires_action',
      s => transitions.push(s),
    )
    expect(transitions).toEqual(['requires_action', 'idle'])
    expect(holdState.holding).toBe(false)
  })

  test('#53 restoreAndSyncViewMode restores internal.view_mode and syncs subsequent flips', () => {
    resetSessionStateForTests()
    const synced: Array<Record<string, unknown>> = []
    expect(parseRestoredViewMode({ internal: { view_mode: 'focus' } })).toBe(
      'focus',
    )
    const unsub = restoreAndSyncViewMode(
      { external: null, internal: { view_mode: 'focus' } },
      { notifyInternalMetadataChanged: meta => synced.push(meta) },
    )
    expect(getSessionViewMode()).toBe('focus')
    setSessionViewMode('default')
    expect(synced).toEqual([{ view_mode: 'default' }])
    unsub()
    resetSessionStateForTests()
  })

  test('#60 & #393 /background slices out itself and refuses conflicting CLAUDE_CODE_OAUTH_TOKEN org', () => {
    const { messages, leafUuid } = sliceMessagesExcludingBackgroundCommand([
      { uuid: 'm1', type: 'user', message: { content: 'fix tests' } },
      { uuid: 'm2', type: 'assistant', message: { content: 'working...' } },
      {
        uuid: 'm3',
        type: 'user',
        message: { content: '<command-name>/background</command-name>' },
      },
    ])
    expect(messages.map(m => m.uuid)).toEqual(['m1', 'm2'])
    expect(leafUuid).toBe('m2')

    const err = checkBackgroundOAuthOrgConflict('sess-xyz', {
      envOAuthToken: 'tok-abc',
      envTokenOrgUuid: 'org-A',
      savedLoginOrgUuid: 'org-B',
    })
    expect(err).toContain(
      'Session sess-xyz belongs to an account and organization',
    )
    expect(err).toContain('CLAUDE_CODE_OAUTH_TOKEN')

    expect(
      checkBackgroundOAuthOrgConflict('sess-xyz', {
        envOAuthToken: 'tok-abc',
        envTokenOrgUuid: 'ORG-A',
        savedLoginOrgUuid: 'org-a',
      }),
    ).toBeNull()
  })

  test('#66, #161, #352 exit leaf guard, fail-open crash checkpoint, and interactive nested TTY preservation', () => {
    expect(
      isExitSlashCommandEntry({
        type: 'user',
        message: { content: '<command-name>/exit</command-name>' },
      }),
    ).toBe(true)
    expect(
      shouldSkipStaleExitLeafWrite({
        diskLatestLeafUuid: 'leaf-from-other-term',
        ownKnownLeafUuid: 'older-leaf',
      }),
    ).toBe(true)
    expect(
      shouldSkipStaleExitLeafWrite({
        diskLatestLeafUuid: 'same-leaf',
        ownKnownLeafUuid: 'same-leaf',
      }),
    ).toBe(false)

    expect(EARLY_CHECKPOINT_WHERE_NEEDED_KILL_SWITCH).toBe(
      'tengu_frugal_lantern',
    )
    expect(isEarlyCheckpointWhereNeededEnabled(false)).toBe(true)
    expect(isEarlyCheckpointWhereNeededEnabled(true)).toBe(false)

    // #352: bare CLAUDECODE=1 in interactive TTY is NOT ephemeral
    expect(
      isEphemeralChildSession(
        { CLAUDECODE: '1' },
        { stdinIsTTY: true, stdoutIsTTY: true },
      ),
    ).toBe(false)
    // Non-TTY subprocess with CLAUDECODE=1 IS ephemeral
    expect(
      isEphemeralChildSession(
        { CLAUDECODE: '1' },
        { stdinIsTTY: false, stdoutIsTTY: false },
      ),
    ).toBe(true)
    // Explicit CLAUDE_CODE_CHILD_SESSION=1 is always ephemeral
    expect(
      isEphemeralChildSession(
        { CLAUDE_CODE_CHILD_SESSION: '1' },
        { stdinIsTTY: true, stdoutIsTTY: true },
      ),
    ).toBe(true)
  })

  test('#72 printInputClosed latch & host-disconnected tool message', () => {
    resetPrintInputClosedForTests()
    expect(isPrintInputClosed()).toBe(false)
    markPrintInputClosed()
    expect(isPrintInputClosed()).toBe(true)
    expect(formatHostDisconnectedToolError('mcp__ide__open')).toContain(
      'its source was removed or disconnected',
    )
    expect(formatHostDisconnectedToolError('AskUserQuestion')).toContain(
      'nobody in this session can answer it',
    )
    resetPrintInputClosedForTests()
  })

  test('#130 TeammateBridgePermissionTracker routes control_response by request_id', () => {
    const tracker = new TeammateBridgePermissionTracker()
    let answered: unknown
    tracker.register(
      'req-tm-1',
      'agent-worker-2',
      resp => {
        answered = resp
      },
      'Bash',
    )
    expect(tracker.isTeammateRequest('req-tm-1')).toBe(true)
    expect(tracker.getAgentId('req-tm-1')).toBe('agent-worker-2')

    const handled = tracker.handleControlResponse({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'req-tm-1',
        response: { behavior: 'allow', toolName: 'Bash' },
      },
    })
    expect(handled).toBe(true)
    expect(answered).toMatchObject({ behavior: 'allow' })
    expect(tracker.size).toBe(0)
  })

  test('#146 payload-scaled timeout & #194 ephemeral-drop + bisect + oversized strip', async () => {
    const smallMs = computePayloadScaledTimeoutMs({
      bytes: 1024,
      cuttable: true,
    })
    const largeMs = computePayloadScaledTimeoutMs({
      bytes: 4 * 1024 * 1024,
      cuttable: false,
      retryCount: 2,
    })
    expect(smallMs).toBe(10_000)
    expect(largeMs).toBeGreaterThan(smallMs)

    const sentBatches: number[] = []
    const res = await uploadEventBatchWithFallback(
      [
        {
          payload: { type: 'stream_event', uuid: 'e1' } as never,
          ephemeral: true,
        },
        { payload: { type: 'user', uuid: 'd1' } as never },
        { payload: { type: 'assistant', uuid: 'd2' } as never },
      ],
      async events => {
        sentBatches.push(events.length)
        // Reject combined batches with 413 until split to single events
        if (events.length > 1) return { ok: false, status: 413 }
        return { ok: true, status: 200 }
      },
    )
    expect(res.ok).toBe(true)
    // 3 (rejected 413) -> drop ephemeral -> 2 durables (rejected 413) -> bisect 1 + 1 (both ok)
    expect(sentBatches).toEqual([3, 2, 1, 1])
  })

  test('#151 & #322 idle host_exit skip & empty RC session archive', () => {
    expect(
      shouldSkipIdleTouchOnHostExit({
        reason: 'host_exit',
        currentState: 'idle',
        globalSessionState: 'idle',
        hasPendingHold: false,
      }),
    ).toBe(true)
    expect(
      shouldSkipIdleTouchOnHostExit({
        reason: 'host_exit',
        currentState: 'running',
        globalSessionState: 'running',
        hasPendingHold: false,
      }),
    ).toBe(false)
    expect(
      shouldArchiveEmptyRcSessionOnExit({
        hasReceivedUserActivity: false,
        skipArchive: false,
      }),
    ).toBe(true)
    expect(
      shouldArchiveEmptyRcSessionOnExit({
        hasReceivedUserActivity: true,
        skipArchive: false,
      }),
    ).toBe(false)
  })

  test('#152, #176, #202 pre-turn spares, drain reset, and sendNowCutTurn', () => {
    const spares = new PreTurnInterruptSparesTracker()
    spares.noteInterruptAheadOfTurn('u-just-sent')
    expect(spares.stopsReadAheadOfTheirTurn).toBe(1)
    expect(spares.isMessageSpared('u-just-sent')).toBe(true)
    expect(spares.consumeSpared('u-just-sent')).toBe(true)
    expect(spares.isMessageSpared('u-just-sent')).toBe(false)

    const latch = new SendNowAndDrainLatch()
    latch.beginTurn()
    latch.markSendNowCut()
    expect(latch.shouldPropagateStopAfterSendNow()).toBe(true)
    expect(latch.stopReachedTurn).toBe(true)
    latch.resetOnTurnFinally()
    expect(latch.turnUnderWay).toBe(false)
    expect(latch.sendNowCutTurn).toBe(false)
    expect(latch.resultOwed).toBe(false)
  })

  test('#160 localOutputIsNewer & non-clobbering re-attached file + #339 Unicode NFC plainName', async () => {
    expect(
      localOutputIsNewer(
        { isFile: () => true, mtimeMs: 2000, ctimeMs: 1000 },
        1500,
      ),
    ).toBe(true)

    const dir = mkdtempSync(join(tmpdir(), 'wave337-attach-'))
    try {
      const file = join(dir, 'abc-notes.txt')
      writeFileSync(file, 'edited by claude')
      const resolved = await resolveNonClobberingAttachmentPath(
        file,
        Buffer.from('original attachment'),
      )
      expect(resolved.conflictAvoided).toBe(true)
      expect(resolved.targetPath).not.toBe(file)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    const plain = normalizeAttachmentPlainName('報告.txt'.normalize('NFD'))
    expect(plain).toBe('報告.txt'.normalize('NFC'))
    expect(
      matchesAttachedFileName('Please summarize 報告.txt', {
        plainName: plain,
        path: '/tmp/uploads/1234-__.txt',
      }),
    ).toBe(true)
  })

  test('#171 resume_load goodbye skip & #172 macOS scratchpad preservation', () => {
    expect(
      shouldSkipGoodbyeDuringResumeLoad({
        isRemoteCloud: true,
        isResumeLoadPhase: true,
      }),
    ).toBe(true)
    expect(
      shouldSkipGoodbyeDuringResumeLoad({
        isRemoteCloud: true,
        isResumeLoadPhase: false,
      }),
    ).toBe(false)

    const short = shortSessionFolderName('sess-abc')
    expect(short).toHaveLength(12)
    const legacyDir = '/tmp/claude/proj/sess-abc/scratchpad'
    expect(
      resolveResumedScratchpadDir({
        baseTempDir: '/tmp/claude',
        sanitizedCwd: 'proj',
        sessionId: 'sess-abc',
        useShortHash: true,
        pathExists: p => p === legacyDir,
      }),
    ).toBe(legacyDir)
  })

  test('#185 & #203 one-shot nested -p & sandboxed Enterprise skip + #207/#379 pre-compact skip', () => {
    expect(
      isOneShotNestedPrintRun({
        hasSdkUrl: false,
        isStreamJsonInput: false,
        env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
      }),
    ).toBe(true)
    expect(
      isOneShotNestedPrintRun({
        hasSdkUrl: true,
        isStreamJsonInput: false,
        env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
      }),
    ).toBe(false)
    expect(isSandboxedEnterprisePrintSkip({ CLAUDE_CODE_SANDBOXED: '1' })).toBe(
      true,
    )
    expect(shouldSkipPreCompactRowsOnResume({})).toBe(true)
    expect(
      shouldSkipPreCompactRowsOnResume({
        CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP: '1',
      }),
    ).toBe(false)
  })

  test('#192 cross-branch >5 MB unresolved tool_use scan prevents duplicate execution', () => {
    const jsonl = [
      JSON.stringify({ type: 'system', subtype: 'compact_boundary' }),
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-old-1', content: 'done' },
          ],
        },
      }),
    ].join('\n')
    const res = findUnresolvedToolUseAcrossBranches({
      toolUseId: 'tu-old-1',
      loadedEntries: [],
      prunedBeforeFold: true,
      rawTranscriptTail: jsonl,
    })
    expect(res).toEqual({ unresolved: false, answeredOnAnotherBranch: true })
  })

  test('#195 waitForPendingMcpServer waits for named pending server before /mcp__server__prompt', async () => {
    expect(extractMcpPromptServerName('/mcp__github__review_pr 42')).toBe(
      'github',
    )
    let state: 'pending' | 'connected' = 'pending'
    setTimeout(() => {
      state = 'connected'
    }, 25)
    const waited = await waitForPendingMcpServer({
      promptText: '/mcp__github__review_pr 42',
      getClients: () =>
        [{ name: 'github', type: state }] as unknown as MCPServerConnection[],
      timeoutMs: 500,
      pollIntervalMs: 10,
    })
    expect(waited).toEqual({
      waited: true,
      serverName: 'github',
      settled: true,
    })
  })

  test('#328 legacy tool names & bare * warn cleanly + valid resume quoting', () => {
    const { allowedTools, tools, warnings } = sanitizeCliToolListWithWarnings({
      allowedTools: ['Bash', '*', 'TaskOutput'],
      tools: ['Read', 'Config'],
    })
    expect(allowedTools).toEqual(['Bash'])
    expect(tools).toEqual(['Read'])
    expect(warnings).toHaveLength(3)
    expect(
      formatResumeToolListFlag('--allowedTools', ['Bash(git:*)', 'Read']),
    ).toBe("--allowedTools 'Bash(git:*),Read'")
  })

  test('#329 CloudUsageLimitNotificationGuard suppresses task notifications when at limit', () => {
    const guard = new CloudUsageLimitNotificationGuard()
    expect(guard.repeatsUsageLimitAlert({ mode: 'task-notification' })).toBe(
      false,
    )
    guard.markUsageLimitReached()
    expect(guard.repeatsUsageLimitAlert({ mode: 'task-notification' })).toBe(
      true,
    )
    expect(guard.repeatsUsageLimitAlert({ mode: 'prompt' })).toBe(false)
    expect(guard.suppressedNotifications).toBe(1)
  })

  test('#341 read-only IDE/Desktop helper process detection', () => {
    expect(isReadOnlyHelperProcess({ CLAUDE_CODE_CONFIG_PROBE: '1' })).toBe(
      true,
    )
    expect(
      isReadOnlyHelperProcess({
        CLAUDE_CODE_ENTRYPOINT: 'claude-vscode',
        CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
      }),
    ).toBe(true)
    expect(isReadOnlyHelperProcess({ CLAUDE_CODE_ENTRYPOINT: 'cli' })).toBe(
      false,
    )
  })

  test('#351 empty bridge teleport throws exact gold error & #365 literal pathspec', () => {
    expect(() => assertNonEmptyBridgeTeleport('bridge', 0)).toThrow(
      EMPTY_BRIDGE_TELEPORT_ERROR,
    )
    expect(() => assertNonEmptyBridgeTeleport('bridge', 3)).not.toThrow()
    expect(() => assertNonEmptyBridgeTeleport('cloud', 0)).not.toThrow()
    expect(formatLiteralGitPathspec('app/[id]/page*.tsx')).toBe(
      ':(literal)app/[id]/page*.tsx',
    )
  })

  test('#396 auto_mode_unchecked marks result is_error: true with exact message & respects opt-out', () => {
    const baseResult: {
      type: string
      subtype: string
      is_error: boolean
      errors?: string[]
      permission_denials: Array<{
        tool_name: string
        tool_use_id: string
        auto_mode_unchecked?: string
      }>
    } = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      permission_denials: [
        {
          tool_name: 'Bash',
          tool_use_id: 'tu-1',
          auto_mode_unchecked: 'classifier_unavailable',
        },
        {
          tool_name: 'Bash',
          tool_use_id: 'tu-2',
          auto_mode_unchecked: 'classifier_unavailable',
        },
      ],
    }

    const marked = applyAutoModeUncheckedResultError(baseResult, {
      outputFormat: 'json',
      env: {},
    })
    expect(marked.is_error).toBe(true)
    expect(getAutoModeUncheckedErrorLine(marked)).toContain(
      'Auto mode could not check some actions Claude tried, so they did not run: Bash (2 calls). To run them, try again or use another permission mode. [auto_mode_unchecked]',
    )

    const optedOut = applyAutoModeUncheckedResultError(baseResult, {
      outputFormat: 'json',
      env: { CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR: '1' },
    })
    expect(optedOut.is_error).toBe(false)
    expect(optedOut.errors).toBeUndefined()
  })
})

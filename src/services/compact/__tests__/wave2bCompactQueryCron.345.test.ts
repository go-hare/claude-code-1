import { afterEach, describe, expect, test } from 'bun:test'
import {
  releaseScheduledTaskLease,
  resetScheduledTaskLeasesForTests,
  tryAcquireScheduledTaskLease,
} from '../../../daemon/bgWorker.js'
import {
  cancelPendingForStoppedTurn,
  collectActiveToolUseIds,
  cutToolUseIds,
  isSubsetOf,
} from '../../../query/turnHelpers.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from '../../../types/message.js'
import {
  DEFAULT_CRON_JITTER_CONFIG,
  jitteredNextCronRunMs,
  nextRecurringCronRunMs,
} from '../../../utils/cronTasks.js'
import {
  formatPeerSessionEndedReceiptNotice,
  normalizeAttachmentForAPI,
  shouldSuppressForeignBackgroundShellStoppedNotice,
} from '../../../utils/messages/attachmentNormalizer.js'
import {
  isMainPromptCacheQuerySource,
  resolvePromptCacheTtlOverride,
} from '../../../utils/promptCacheTtl.js'
import {
  resetDeferredToolStubGateLatchForTests,
  shedOversizedMcpToolsForPtl,
} from '../../mcp/mcpToolSchema.js'
import {
  checkRapidRefillBreaker,
  hasLargeFileReadBurstSinceCompact,
} from '../autoCompact.js'
import {
  measureStrippableMediaInMessages,
  stripOversizedMediaForCompact,
} from '../compact.js'
import {
  formatCompactSummary,
  getCompactPrompt,
  getPartialCompactPrompt,
} from '../prompt.js'

const SAVED_ENV = {
  CLAUDE_CODE_PROMPT_CACHE_TTL: process.env.CLAUDE_CODE_PROMPT_CACHE_TTL,
  CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL:
    process.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL,
  CLAUDE_CODE_SIDE_CHAT: process.env.CLAUDE_CODE_SIDE_CHAT,
}

afterEach(() => {
  resetScheduledTaskLeasesForTests()
  resetDeferredToolStubGateLatchForTests()
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

describe('Wave 2B compact, query, cron, side-question & rewind alignment (2.1.339-2.1.345)', () => {
  test('#14: /btw side_question follows main promptCacheTtl rather than subagentPromptCacheTtl', () => {
    expect(isMainPromptCacheQuerySource('side_question')).toBe(true)
    expect(isMainPromptCacheQuerySource('app_side_question')).toBe(true)
    process.env.CLAUDE_CODE_PROMPT_CACHE_TTL = '1h'
    process.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL = '5m'
    expect(resolvePromptCacheTtlOverride('side_question')).toEqual({
      ttl: '1h',
      reason: 'env',
    })
    expect(resolvePromptCacheTtlOverride('agent:explore')).toEqual({
      ttl: '5m',
      reason: 'env',
    })
  })

  test('#15: */11 and */55 cron expressions do not fire extra times on :55->:00 wrap, while */5 still snaps', () => {
    const at44 = Date.UTC(2026, 5, 1, 10, 44, 0)
    const next11 = jitteredNextCronRunMs(
      '*/11 * * * *',
      at44,
      '00000000',
      DEFAULT_CRON_JITTER_CONFIG,
    )
    // Must land on or after 10:55 (NOT snapped early to 10:48:45!)
    expect(next11).toBeGreaterThanOrEqual(Date.UTC(2026, 5, 1, 10, 55, 0))

    const at00 = Date.UTC(2026, 5, 1, 10, 0, 0)
    const next55 = jitteredNextCronRunMs(
      '*/55 * * * *',
      at00,
      '00000000',
      DEFAULT_CRON_JITTER_CONFIG,
    )
    // Must land on or after 10:55 (NOT snapped early to 10:04:45!)
    expect(next55).toBeGreaterThanOrEqual(Date.UTC(2026, 5, 1, 10, 55, 0))

    // True */5 still snaps 15s early to keep 5m prompt cache warm
    const next5 = jitteredNextCronRunMs(
      '*/5 * * * *',
      at00,
      '00000000',
      DEFAULT_CRON_JITTER_CONFIG,
    )
    expect(next5).toBe(at00 + 5 * 60_000 - 15_000)
  })

  test('#15: nextRecurringCronRunMs does not skip an upcoming jittered slot after resume/restart', () => {
    // Task '80000000' has jitterFrac = 0.5 -> for hourly cron, jitter = 0.5 * 0.5 * 60m = 15m (runs at :15)
    const createdAt = Date.UTC(2026, 5, 1, 9, 0, 0)
    // Suppose the 10:15 run caught up late at 11:02 after resume/restart:
    // the 11:15 run is still in the future and MUST NOT be skipped to 12:15!
    const anchor = Date.UTC(2026, 5, 1, 11, 2, 0)
    const next = nextRecurringCronRunMs(
      '0 * * * *',
      anchor,
      '80000000',
      DEFAULT_CRON_JITTER_CONFIG,
      createdAt,
    )
    expect(next).toBe(Date.UTC(2026, 5, 1, 11, 15, 0))

    // Once 11:15 actually fired (anchor = 11:15:01), next advances cleanly to 12:15
    const afterNormalFire = nextRecurringCronRunMs(
      '0 * * * *',
      Date.UTC(2026, 5, 1, 11, 15, 1),
      '80000000',
      DEFAULT_CRON_JITTER_CONFIG,
      createdAt,
    )
    expect(afterNormalFire).toBe(Date.UTC(2026, 5, 1, 12, 15, 0))
  })

  test('#205: scheduled task lease deduplicates concurrent session fires for the same task bucket', () => {
    const now = 1_700_000_000_000
    expect(
      tryAcquireScheduledTaskLease({
        taskId: 'cron-1',
        fireBucket: 28_333_333,
        sessionId: 'sess-A',
        nowMs: now,
      }),
    ).toBe(true)
    expect(
      tryAcquireScheduledTaskLease({
        taskId: 'cron-1',
        fireBucket: 28_333_333,
        sessionId: 'sess-B',
        nowMs: now + 500,
      }),
    ).toBe(false)
    releaseScheduledTaskLease('cron-1', 28_333_333, 'sess-A')
    expect(
      tryAcquireScheduledTaskLease({
        taskId: 'cron-1',
        fireBucket: 28_333_333,
        sessionId: 'sess-B',
        nowMs: now + 600,
      }),
    ).toBe(true)
  })

  test('#35: peer_session_ended attachment normalizes into a clear lost-message receipt reminder', () => {
    const notice = formatPeerSessionEndedReceiptNotice({
      target: 'worker-2',
      messageId: 'm42',
      summary: 'deploy check',
    })
    expect(notice).toContain('peer_session_ended')
    expect(notice).toContain('worker-2')
    expect(notice).toContain('ended before reading it')

    const msgs = normalizeAttachmentForAPI({
      type: 'peer_session_ended',
      target: 'worker-2',
      messageId: 'm42',
    } as never)
    expect(msgs).toHaveLength(1)
    expect(String(msgs[0]?.message.content)).toContain('worker-2')
    expect(String(msgs[0]?.message.content)).toContain(
      'ended before reading it',
    )
  })

  test('#144: side chats and forked sessions suppress false background-shell stopped notices', () => {
    expect(
      shouldSuppressForeignBackgroundShellStoppedNotice(
        { status: 'killed', taskType: 'local_bash', isForkedSession: true },
        {},
      ),
    ).toBe(true)

    process.env.CLAUDE_CODE_SIDE_CHAT = '1'
    const suppressed = normalizeAttachmentForAPI({
      type: 'task_status',
      taskId: 'bg-1',
      taskType: 'local_bash',
      status: 'killed',
      description: 'npm run dev',
    } as never)
    expect(suppressed).toEqual([])

    // Regular main session still surfaces stopped task status
    delete process.env.CLAUDE_CODE_SIDE_CHAT
    const normal = normalizeAttachmentForAPI({
      type: 'task_status',
      taskId: 'bg-1',
      taskType: 'local_bash',
      status: 'killed',
      description: 'npm run dev',
    } as never)
    expect(normal).toHaveLength(1)
    expect(String(normal[0]?.message.content)).toContain(
      'was stopped by the user',
    )
  })

  test('#204: large image measurement/proactive stripping and large-file-read thrashing exemption', () => {
    const imageMsgs: Message[] = Array.from({ length: 12 }, (_, i) => ({
      type: 'user',
      uuid: `img-${i}`,
      message: {
        role: 'user',
        content: [
          {
            type: 'image',
            source: {
              type: 'base64',
              media_type: 'image/png',
              data: 'A'.repeat(100),
            },
          },
        ],
      },
    })) as unknown as Message[]

    const stats = measureStrippableMediaInMessages(imageMsgs)
    expect(stats.imageCount).toBe(12)
    expect(stats.mediaBytes).toBe(1200)

    const stripped = stripOversizedMediaForCompact(imageMsgs)
    expect(stripped.proactivelyStripped).toBe(true)
    expect(stripped.clearedImagesOf).toBe(12)
    expect(measureStrippableMediaInMessages(stripped.messages).imageCount).toBe(
      0,
    )

    // Turn reading multiple large files does not trip rapid-refill thrashing breaker
    const fileReadMessages: Message[] = [
      {
        type: 'assistant',
        uuid: 'a-read',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'r1',
              name: 'Read',
              input: { file_path: '/a' },
            },
            {
              type: 'tool_use',
              id: 'r2',
              name: 'Read',
              input: { file_path: '/b' },
            },
          ],
        },
      } as unknown as AssistantMessage,
      {
        type: 'user',
        uuid: 'u-read',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'r1',
              content: 'x'.repeat(25_000),
            },
            {
              type: 'tool_result',
              tool_use_id: 'r2',
              content: 'y'.repeat(25_000),
            },
          ],
        },
      } as unknown as UserMessage,
    ]
    expect(hasLargeFileReadBurstSinceCompact(fileReadMessages)).toBe(true)
    const breaker = checkRapidRefillBreaker(
      {
        compacted: true,
        turnCounter: 1,
        turnId: 't1',
        consecutiveRapidRefills: 2,
      },
      fileReadMessages,
    )
    expect(breaker.action).toBe('proceed')
    expect(breaker.consecutiveRapidRefills).toBe(2)
  })

  test('#239: compact prompts instruct direct <summary> output without <analysis> draft while formatCompactSummary stays backward-compatible', () => {
    const base = getCompactPrompt()
    expect(base).toContain('a <summary> block')
    expect(base).not.toContain(
      'an <analysis> block followed by a <summary> block',
    )
    expect(base).not.toContain('<example>\n<analysis>')

    const partialFrom = getPartialCompactPrompt(undefined, 'from')
    expect(partialFrom).not.toContain('<example>\n<analysis>')
    expect(partialFrom).toContain('without drafting an <analysis> block first')

    const partialUpTo = getPartialCompactPrompt(undefined, 'up_to')
    expect(partialUpTo).not.toContain('<example>\n<analysis>')

    // Backward compatibility if a model still outputs <analysis>
    expect(
      formatCompactSummary(
        '<analysis>draft</analysis>\n<summary>clean body</summary>',
      ),
    ).toBe('Summary:\nclean body')
  })

  test('#300: shedOversizedMcpToolsForPtl defers oversized MCP tool schemas on PTL', () => {
    const tools = [
      { name: 'Read', isMcp: false, shouldDefer: false },
      {
        name: 'mcp__huge__search',
        isMcp: true,
        shouldDefer: false,
        mcpInfo: { serverName: 'huge', toolName: 'search' },
        inputJSONSchema: { description: 'z'.repeat(90_000) },
      },
    ]
    const shed = shedOversizedMcpToolsForPtl(tools, { forceDeferAllMcp: false })
    expect(shed.shedCount).toBe(1)
    expect(shed.tools[1]?.shouldDefer).toBe(true)
    expect(shed.tools[0]?.shouldDefer).toBe(false)
  })

  test('#318: cutToolUseIds and cancelPendingForStoppedTurn reconcile completed orphaned background agent waits after rewind/edit', () => {
    const msg1 = {
      type: 'assistant',
      uuid: 'a1',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu-keep', name: 'Agent', input: {} },
        ],
      },
    } as unknown as AssistantMessage
    const msg2 = {
      type: 'assistant',
      uuid: 'a2',
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'tu-cut', name: 'Agent', input: {} }],
      },
    } as unknown as AssistantMessage

    const cut = cutToolUseIds([msg1, msg2], [msg1])
    expect(cut.has('tu-cut')).toBe(true)
    expect(cut.has('tu-keep')).toBe(false)
    expect(
      isSubsetOf(new Set(['tu-keep']), collectActiveToolUseIds([msg1])),
    ).toBe(true)

    const reconciled = cancelPendingForStoppedTurn(
      {
        'agent-cut-done': {
          id: 'agent-cut-done',
          type: 'local_agent',
          status: 'completed',
          isBackgrounded: true,
          toolUseId: 'tu-cut',
          notified: false,
          keepaliveReasons: ['bash:1'],
        },
        'agent-kept-done': {
          id: 'agent-kept-done',
          type: 'local_agent',
          status: 'completed',
          isBackgrounded: true,
          toolUseId: 'tu-keep',
          notified: false,
        },
      },
      {
        activeToolUseIds: collectActiveToolUseIds([msg1]),
        cutIds: cut,
      },
    )
    expect(reconciled.changed).toBe(true)
    expect(reconciled.reconciledTaskIds).toEqual(['agent-cut-done'])
    expect(reconciled.nextTasks['agent-cut-done']?.notified).toBe(true)
    expect(reconciled.nextTasks['agent-cut-done']?.keepaliveReasons).toEqual([])
    expect(reconciled.nextTasks['agent-kept-done']?.notified).toBe(false)
  })
})

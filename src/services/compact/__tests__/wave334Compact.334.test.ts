import { afterEach, describe, expect, test } from 'bun:test'
import {
  COMPACT_MAX_OUTPUT_TOKENS_RESTATE_SUMMARY_PROMPT,
  countConsecutiveOutputLimitResumeNudges,
  MAIN_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT,
} from '../../../query/queryHelpers.js'
import { selectMaxOutputTokensRecoveryPrompt } from '../../../query/turnHelpers.js'
import {
  checkIdleCompactionEligibility,
  isNearRateLimitForIdleCompaction,
} from '../../../screens/repl/idleCompaction.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from '../../../types/message.js'
import {
  DEFAULT_LOWER_AUTO_COMPACT_WINDOW,
  describeAutoCompactWindowSource,
  resolveAutoCompactWindow,
  resolveLowerAutoCompactWindow,
} from '../../../utils/autoCompactWindow.js'
import {
  isThinkingOnlyAssistantMessage,
  tokenCountWithEstimation,
} from '../../../utils/tokens.js'
import {
  isAtAutoCompactBlockingLimit,
  recordAutoCompactFailure,
} from '../autoCompact.js'
import {
  hasStrippableMedia,
  isEphemeralUploadDownloadOrToolResultPath,
  isProxyRequestTooLargeForTrimming,
  isSavedToolResultPath,
} from '../compact.js'
import { formatCompactSummary } from '../prompt.js'

const SAVED_ENV = {
  CLAUDE_CODE_USE_BEDROCK: process.env.CLAUDE_CODE_USE_BEDROCK,
  DISABLE_TELEMETRY: process.env.DISABLE_TELEMETRY,
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,
  CLAUDE_STAGE_FILE_ROOT: process.env.CLAUDE_STAGE_FILE_ROOT,
}

afterEach(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
})

function makeAssistant(opts: {
  id?: string
  content: Array<Record<string, unknown>>
  stop_reason?: string | null
  usage?: {
    input_tokens: number
    output_tokens: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
  }
  isApiErrorMessage?: boolean
  errorDetails?: string
}): AssistantMessage {
  return {
    type: 'assistant',
    uuid: 'asst-1' as AssistantMessage['uuid'],
    isApiErrorMessage: opts.isApiErrorMessage,
    errorDetails: opts.errorDetails,
    message: {
      id: opts.id ?? 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: opts.content,
      stop_reason: opts.stop_reason ?? 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: opts.usage?.input_tokens ?? 1000,
        output_tokens: opts.usage?.output_tokens ?? 100,
        cache_creation_input_tokens:
          opts.usage?.cache_creation_input_tokens ?? 0,
        cache_read_input_tokens: opts.usage?.cache_read_input_tokens ?? 0,
      },
    },
  } as unknown as AssistantMessage
}

function makeUser(
  content: string | Array<Record<string, unknown>>,
): UserMessage {
  return {
    type: 'user',
    uuid: 'user-1' as UserMessage['uuid'],
    message: {
      role: 'user',
      content,
    },
  } as unknown as UserMessage
}

describe('Wave 1A (2.1.332–2.1.334) — Compaction, Auto-Compact, Context & Idle', () => {
  test('#11: circuit breaker tracks failures and blocking-limit detection identifies at-limit state', () => {
    const failed = recordAutoCompactFailure({
      compacted: false,
      turnCounter: 1,
      turnId: 't1',
      consecutiveFailures: 2,
    })
    expect(failed.consecutiveFailures).toBe(3)

    const atLimitMsg = makeAssistant({
      content: [{ type: 'text', text: 'hi' }],
      usage: { input_tokens: 185_000, output_tokens: 1_000 },
    })
    expect(
      isAtAutoCompactBlockingLimit([atLimitMsg], 'claude-sonnet-4-5'),
    ).toBe(true)

    const underLimitMsg = makeAssistant({
      content: [{ type: 'text', text: 'hi' }],
      usage: { input_tokens: 50_000, output_tokens: 500 },
    })
    expect(
      isAtAutoCompactBlockingLimit([underLimitMsg], 'claude-sonnet-4-5'),
    ).toBe(false)
  })

  test('#12: after 3 cut-off summary replies, compact recovery asks for a shorter summary', () => {
    const cutReply = makeAssistant({
      content: [{ type: 'text', text: '<summary>Partial summary...' }],
      stop_reason: 'max_tokens',
    })
    const requestHistory: Message[] = [
      makeUser('Summarize conversation'),
      cutReply,
      makeUser(MAIN_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT),
      cutReply,
      makeUser(MAIN_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT),
    ]
    expect(countConsecutiveOutputLimitResumeNudges(requestHistory)).toBe(2)

    // Attempts 1 & 2 keep standard resume nudge
    expect(
      selectMaxOutputTokensRecoveryPrompt(
        [cutReply],
        false,
        1,
        'compact',
        requestHistory,
      ),
    ).toBe(MAIN_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT)
    expect(
      selectMaxOutputTokensRecoveryPrompt(
        [cutReply],
        false,
        2,
        'compact',
        requestHistory,
      ),
    ).toBe(MAIN_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT)

    // Attempt 3 (after 3 cut-off replies) switches to shorter-summary restate prompt
    expect(
      selectMaxOutputTokensRecoveryPrompt(
        [cutReply],
        false,
        3,
        'compact',
        requestHistory,
      ),
    ).toBe(COMPACT_MAX_OUTPUT_TOKENS_RESTATE_SUMMARY_PROMPT)
  })

  test('#47: idle compaction is NOT skipped for subscribers with allowed_warning well under 70% utilization', () => {
    expect(
      isNearRateLimitForIdleCompaction({
        status: 'allowed_warning',
        utilization: 0.35,
        surpassedThreshold: undefined,
      }),
    ).toBe(false)
    expect(
      isNearRateLimitForIdleCompaction({
        status: 'allowed_warning',
        utilization: 0.8,
        surpassedThreshold: undefined,
      }),
    ).toBe(true)
    expect(
      isNearRateLimitForIdleCompaction({
        status: 'allowed_warning',
        utilization: 0.35,
        surpassedThreshold: 0.5,
      }),
    ).toBe(true)
    expect(isNearRateLimitForIdleCompaction({ status: 'rejected' })).toBe(true)

    const reason = checkIdleCompactionEligibility(
      false,
      1000,
      250_000,
      1000,
      true,
      {
        autoCompactEnabled: true,
        idleCompactionEnabled: true,
        cacheTtl: '1h',
        cacheWarm: true,
        lastRequestAt: 500,
        rateLimitStatus: 'allowed_warning',
        rateLimitUtilization: 0.4,
        rateLimitSurpassedThreshold: undefined,
      },
    )
    expect(reason).toBeNull()
  })

  test('#91: 413 request_too_large behind proxy on text-only history triggers PTL trimming recovery', () => {
    const textMessages: Message[] = [
      makeUser('long conversation without images'),
      makeAssistant({ content: [{ type: 'text', text: 'response' }] }),
    ]
    const imageMessages: Message[] = [
      makeUser([
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
        },
      ]),
    ]
    expect(hasStrippableMedia(textMessages)).toBe(false)
    expect(hasStrippableMedia(imageMessages)).toBe(true)

    const error413 = makeAssistant({
      content: [{ type: 'text', text: 'Request too large' }],
      isApiErrorMessage: true,
      errorDetails: 'request_too_large: 413 Payload Too Large',
    })
    // No strippable media -> trimmable immediately even before media stripping
    expect(
      isProxyRequestTooLargeForTrimming(error413, false, textMessages),
    ).toBe(true)
    // Has media, not yet stripped -> let media strip run first
    expect(
      isProxyRequestTooLargeForTrimming(error413, false, imageMessages),
    ).toBe(false)
    // Already stripped -> trimmable now
    expect(
      isProxyRequestTooLargeForTrimming(error413, true, imageMessages),
    ).toBe(true)
  })

  test('#326: uploaded files, downloads, artifact files and saved tool results are excluded from post-compact re-attach', () => {
    expect(
      isSavedToolResultPath('/tmp/session/tool-results/call_123.txt'),
    ).toBe(true)
    expect(isSavedToolResultPath('/workspace/src/index.ts')).toBe(false)

    expect(
      isEphemeralUploadDownloadOrToolResultPath(
        '/tmp/session/tool-results/out.txt',
      ),
    ).toBe(true)
    expect(
      isEphemeralUploadDownloadOrToolResultPath(
        '/mnt/user-data/uploads/report.pdf',
      ),
    ).toBe(true)
    expect(
      isEphemeralUploadDownloadOrToolResultPath(
        '/connector-downloads/file.csv',
      ),
    ).toBe(true)
    expect(
      isEphemeralUploadDownloadOrToolResultPath(
        '/tmp/session/artifact-files/page.html',
      ),
    ).toBe(true)
    expect(
      isEphemeralUploadDownloadOrToolResultPath('/workspace/src/app.ts'),
    ).toBe(false)
  })

  test('#434: response hitting max_tokens before writing any text excludes discarded output_tokens', () => {
    const thinkingOnly = makeAssistant({
      content: [{ type: 'thinking', thinking: 'long reasoning...' }],
      stop_reason: 'max_tokens',
      usage: { input_tokens: 40_000, output_tokens: 32_000 },
    })
    const emptyContent = makeAssistant({
      content: [],
      stop_reason: 'max_tokens',
      usage: { input_tokens: 40_000, output_tokens: 32_000 },
    })
    expect(isThinkingOnlyAssistantMessage(thinkingOnly)).toBe(true)
    expect(isThinkingOnlyAssistantMessage(emptyContent)).toBe(true)

    const followUpUser = makeUser('please continue')
    // Must NOT add the 32_000 discarded output tokens
    const countThinking = tokenCountWithEstimation([thinkingOnly, followUpUser])
    expect(countThinking).toBeGreaterThanOrEqual(40_000)
    expect(countThinking).toBeLessThan(45_000)

    const countEmpty = tokenCountWithEstimation([emptyContent, followUpUser])
    expect(countEmpty).toBeGreaterThanOrEqual(40_000)
    expect(countEmpty).toBeLessThan(45_000)
  })

  test('#442: unclosed leading <analysis> draft notes before <summary>...</summary> are stripped', () => {
    const raw = `<analysis>
Draft notes that never got a closing analysis tag.
Checking message 1, 2, 3...
<summary>
1. Primary Request: Ship Wave 1A.
</summary>`
    const formatted = formatCompactSummary(raw)
    expect(formatted).not.toContain('Draft notes')
    expect(formatted).not.toContain('<analysis>')
    expect(formatted).toContain('Summary:')
    expect(formatted).toContain('1. Primary Request: Ship Wave 1A.')
  })

  test('#548: auto-compact auto window defaults near 400K on 1M models when telemetry is off or on 3P providers', () => {
    delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    process.env.DISABLE_TELEMETRY = '1'
    const lower = resolveLowerAutoCompactWindow('claude-sonnet-5-5', {
      autoCompactEnabled: true,
      outOfReach: true,
      entrypoint: 'cli',
    })
    expect(lower).toBe(DEFAULT_LOWER_AUTO_COMPACT_WINDOW)

    // SDK runs also receive 400K lower auto window
    const sdkLower = resolveLowerAutoCompactWindow('claude-opus-4-6[1m]', {
      autoCompactEnabled: true,
      outOfReach: true,
      entrypoint: 'sdk-ts',
    })
    expect(sdkLower).toBe(400_000)

    const resolved = resolveAutoCompactWindow('claude-sonnet-5-5', undefined)
    expect(resolved.window).toBe(400_000)
    expect(resolved.source).toBe('experiment')
    expect(describeAutoCompactWindowSource(resolved)).toBe('auto (400k tokens)')
  })
})

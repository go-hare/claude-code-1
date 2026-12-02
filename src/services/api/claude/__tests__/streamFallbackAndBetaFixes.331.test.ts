import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import type Anthropic from '@anthropic-ai/sdk'
import { APIError } from '@anthropic-ai/sdk/error'
import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import {
  clearRefusalFallbackModelLatch,
  getLastMainRequestId,
  isEffortUnsupported,
  isStickyBetaRejected,
  isStickyBetaSentActive,
  resetStateForTests,
  resetStickyBetas,
  stickySendBeta,
} from 'src/bootstrap/state.js'
import {
  AFK_MODE_BETA_HEADER,
  CACHE_DIAGNOSIS_BETA_HEADER,
  EFFORT_BETA_HEADER,
  FALLBACK_CREDIT_BETA_HEADER,
  FAST_MODE_BETA_HEADER,
  PROMPT_CACHING_SCOPE_BETA_HEADER,
  SERVER_SIDE_FALLBACK_BETA_HEADER,
  SERVER_SIDE_FALLBACK_CATEGORY_BETA_HEADER,
  STRUCTURED_OUTPUTS_BETA_HEADER,
  TASK_BUDGETS_BETA_HEADER,
  THINKING_RESUMPTION_BETA_HEADER,
} from 'src/constants/betas.js'
import { getDefaultAppState } from 'src/state/AppStateStore.js'
import type { AssistantMessage, StreamEvent } from 'src/types/message.js'
import { createUserMessage } from 'src/utils/messages.js'
import { createSessionHost } from 'src/utils/sessionHost.js'
import { createRootSession, runWithSession } from 'src/utils/sessionRoot.js'
import { asSystemPrompt } from 'src/utils/systemPromptType.js'
import { queryModelWithStreaming } from '../../claude.js'
import * as clientModule from '../../client.js'
import * as loggingModule from '../../logging.js'
import { EMPTY_USAGE } from '../../logging.js'
import * as vcrModule from '../../../vcr.js'
import { FallbackTriggeredError } from '../../withRetry.js'
import { createApiErrorAdapter } from '../apiErrorAdaptation.js'
import { createParamsFromContext } from '../requestParamsBuilder.js'
import {
  createInitialEnvelopeState,
  processStreamEvent,
} from '../streamEventProcessor.js'
import { wrapStreamWithResumption } from '../streamResumption.js'
import type {
  ApiRequestAdaptationState,
  Options,
  PreparedAnthropicContext,
  PreparedMessagesAndTools,
  QueryModelRuntimeState,
  StreamAttemptLoopState,
} from '../types.js'

;(globalThis as unknown as { MACRO?: { VERSION: string } }).MACRO ??= {
  VERSION: '0.0.0-test',
}

function makeIsolatedSession(id: string) {
  return createRootSession({
    host: createSessionHost(),
    id,
    project: {
      originalCwd: process.cwd(),
      projectRoot: process.cwd(),
      cwd: process.cwd(),
    },
  })
}

function makeMockStream(events: unknown[]) {
  return {
    controller: new AbortController(),
    async *[Symbol.asyncIterator]() {
      for (const ev of events) {
        yield ev
      }
    },
  }
}

function makeRuntimeAndAttempt() {
  const runtime: QueryModelRuntimeState = {
    startIncludingRetries: Date.now(),
    start: Date.now(),
    attemptNumber: 1,
    attemptStartTimes: [Date.now()],
    streamRequestId: 'req_test_1',
    clientRequestId: undefined,
    streamResponse: undefined,
    redirectTrackingState:
      {} as QueryModelRuntimeState['redirectTrackingState'],
    newMessages: [],
    ttftMs: 0,
    partialMessage: undefined,
    contentBlocks: [],
    textDeltas: new Map(),
    usage: { ...EMPTY_USAGE },
    costUSD: 0,
    stopReason: null,
    streamCostCredit: 'none',
    didFallBackToNonStreaming: false,
    fallbackMessage: undefined,
    maxOutputTokens: 4096,
    responseHeaders: undefined,
    research: undefined,
    isFastModeRequest: false,
    isAdvisorInProgress: false,
    serverFallbackEmitted: false,
    fallbackCreditMinted: false,
    mintedFallbackCreditCode: undefined,
    deferredServerFallbackHop: undefined,
    lastServerFallbackHop: undefined,
    malformedFallbackBlockIndexes: new Set(),
    skippedFallbackBlockIndexes: new Set(),
    thinkingOnlyWatchdogRetryCount: 0,
    thinkingOnlyStaleRetryCount: 0,
    outputFilteredRetryCount: 0,
    confirmPendingMaxTokensCeiling: undefined,
  }
  const attempt: StreamAttemptLoopState = {
    streamMessageInProgress: false,
    messageDeltaCompleted: false,
    openContentBlockIndex: null,
    closedContentBlocks: new Set(),
    thinkingEstimatedTokens: 0,
    contextManagementResponse: undefined,
    pausedResponses: [],
    pausedRequestId: undefined,
    envelope: createInitialEnvelopeState(),
    streamIdleAborted: false,
    streamSuspendedError: undefined,
    streamWatchdogFiredAt: null,
    streamLoopStartedAt: performance.now(),
    lastEventTime: null,
    streamEventsReceived: 0,
    msToFirstEvent: null,
    isFirstChunk: true,
    totalStallTime: 0,
    stallCount: 0,
  }
  return { runtime, attempt }
}

function makeBaseOptions(overrides?: Partial<Options>): Options {
  return {
    model: 'claude-opus-4-7',
    querySource: 'sdk',
    isNonInteractiveSession: true,
    hasAppendSystemPrompt: false,
    agents: [],
    mcpTools: [],
    getToolPermissionContext: async () =>
      getDefaultAppState().toolPermissionContext,
    ...overrides,
  } as Options
}

function makeAdaptationState(
  overrides?: Partial<ApiRequestAdaptationState>,
): ApiRequestAdaptationState {
  return {
    betas: [],
    messagesForAPI: [createUserMessage({ content: 'hello' })],
    midConvFallback: null,
    system: [{ type: 'text', text: 'You are Claude.' }],
    effort: 'high',
    effortLevelForTranscript: 'high',
    lastRequestBetas: undefined,
    lastRequestBedrockBetas: [],
    strippedBedrockBetas: new Set(),
    rejectedBetas: new Set(),
    lastSentThinkingDisplay: undefined,
    lastSentBindingControls: false,
    lastSentTokenCount: false,
    lastBindingControlsOnThirdParty: false,
    prefixLockStripAttempt: 0,
    lastSentClearToolUses: false,
    clearToolUsesDisabledForRequest: false,
    pendingMediaCap: undefined,
    context1mBetaRetryPhase: 'idle',
    toolSchemaResolver: {
      resolve: () => undefined,
    } as unknown as ApiRequestAdaptationState['toolSchemaResolver'],
    lastSentToolSchemas: undefined,
    targetedMediaStripCounts: new Map(),
    loggedEffortClamp: false,
    serverClassifierRequest: undefined,
    ...overrides,
  }
}

afterEach(() => {
  resetStickyBetas()
  clearRefusalFallbackModelLatch()
  resetStateForTests()
})

describe('E-C7: server-side fallback SSE content_block_start/stop handling', () => {
  test('valid armed pre-output fallback block + content_block_stop + subsequent text block completes cleanly without StreamMalformedEventError', async () => {
    const { runtime, attempt } = makeRuntimeAndAttempt()
    const options = makeBaseOptions({
      serverRefusalFallback: {
        forModel: 'claude-opus-4-7',
        model: 'claude-sonnet-4-6',
        mode: 'explicit',
      },
    })
    const adaptation = makeAdaptationState()

    const events: BetaRawMessageStreamEvent[] = [
      {
        type: 'message_start',
        message: {
          id: 'msg_fb_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-7',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'fallback',
          from: { model: 'claude-opus-4-7' },
          to: { model: 'claude-sonnet-4-6' },
          trigger: { type: 'refusal', category: 'cyber' },
        },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_stop',
        index: 0,
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'Fallback answer' },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_stop',
        index: 1,
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 5 },
      } as unknown as BetaRawMessageStreamEvent,
      { type: 'message_stop' } as unknown as BetaRawMessageStreamEvent,
    ]

    const yielded: unknown[] = []
    for (const part of events) {
      for await (const ev of processStreamEvent({
        part,
        tools: [],
        signal: new AbortController().signal,
        options,
        prepared: {
          resolvedModel: 'claude-opus-4-7',
        } as unknown as PreparedMessagesAndTools,
        anthropicCtx: {} as unknown as PreparedAnthropicContext,
        adaptation,
        runtime,
        attempt,
        clearStreamIdleTimers: () => {},
      })) {
        yielded.push(ev)
      }
    }

    const assistantMsgs = yielded.filter(
      e => (e as { type?: string }).type === 'assistant',
    ) as AssistantMessage[]
    expect(assistantMsgs).toHaveLength(1)
    expect(assistantMsgs[0]!.message.model).toBe('claude-sonnet-4-6')
    expect(
      (assistantMsgs[0]!.message.content?.[0] as { text?: string } | undefined)
        ?.text,
    ).toBe('Fallback answer')

    const serverFallbackEvents = yielded.filter(
      e => (e as { type?: string }).type === 'server_fallback',
    ) as Array<{ fromModel: string; toModel: string; midStream: boolean }>
    expect(serverFallbackEvents).toHaveLength(1)
    expect(serverFallbackEvents[0]).toMatchObject({
      fromModel: 'claude-opus-4-7',
      toModel: 'claude-sonnet-4-6',
      midStream: false,
    })
    expect(attempt.closedContentBlocks.has(0)).toBe(true)
    expect(attempt.closedContentBlocks.has(1)).toBe(true)
  })

  test('valid mid-stream fallback block (with intermediate delta) + stop + continuation text block succeeds cleanly', async () => {
    const { runtime, attempt } = makeRuntimeAndAttempt()
    const options = makeBaseOptions({
      serverRefusalFallback: {
        forModel: 'claude-opus-4-7',
        model: 'claude-sonnet-4-6',
        mode: 'explicit',
      },
    })
    const adaptation = makeAdaptationState()

    const events: BetaRawMessageStreamEvent[] = [
      {
        type: 'message_start',
        message: {
          id: 'msg_fb_mid',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-7',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Partial before hop ' },
      } as unknown as BetaRawMessageStreamEvent,
      { type: 'content_block_stop', index: 0 } as BetaRawMessageStreamEvent,
      {
        type: 'content_block_start',
        index: 1,
        content_block: {
          type: 'fallback',
          from: { model: 'claude-opus-4-7' },
          to: { model: 'claude-sonnet-4-6' },
          trigger: { type: 'refusal' },
        },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'ignored fallback delta' },
      } as unknown as BetaRawMessageStreamEvent,
      { type: 'content_block_stop', index: 1 } as BetaRawMessageStreamEvent,
      {
        type: 'content_block_start',
        index: 2,
        content_block: { type: 'text', text: '' },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_delta',
        index: 2,
        delta: { type: 'text_delta', text: 'and continued text' },
      } as unknown as BetaRawMessageStreamEvent,
      { type: 'content_block_stop', index: 2 } as BetaRawMessageStreamEvent,
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 12 },
      } as unknown as BetaRawMessageStreamEvent,
      { type: 'message_stop' } as unknown as BetaRawMessageStreamEvent,
    ]

    const yielded: unknown[] = []
    for (const part of events) {
      for await (const ev of processStreamEvent({
        part,
        tools: [],
        signal: new AbortController().signal,
        options,
        prepared: {
          resolvedModel: 'claude-opus-4-7',
        } as unknown as PreparedMessagesAndTools,
        anthropicCtx: {} as unknown as PreparedAnthropicContext,
        adaptation,
        runtime,
        attempt,
        clearStreamIdleTimers: () => {},
      })) {
        yielded.push(ev)
      }
    }

    const sf = yielded.find(
      e => (e as { type?: string }).type === 'server_fallback',
    ) as { midStream?: boolean; retainedText?: string } | undefined
    expect(sf?.midStream).toBe(true)
    expect(sf?.retainedText).toBe('Partial before hop ')

    const assistants = yielded.filter(
      e => (e as { type?: string }).type === 'assistant',
    ) as AssistantMessage[]
    expect(assistants).toHaveLength(2)
    expect(
      (assistants[1]!.message.content?.[0] as { text?: string } | undefined)
        ?.text,
    ).toBe('and continued text')
  })

  test('valid UNARMED fallback block + content_block_stop + text block completes without crashing', async () => {
    const { runtime, attempt } = makeRuntimeAndAttempt()
    const options = makeBaseOptions({
      serverRefusalFallback: undefined,
    })
    const adaptation = makeAdaptationState()

    const events: BetaRawMessageStreamEvent[] = [
      {
        type: 'message_start',
        message: {
          id: 'msg_fb_unarmed',
          type: 'message',
          role: 'assistant',
          model: 'claude-opus-4-7',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'fallback',
          from: { model: 'claude-opus-4-7' },
          to: { model: 'claude-sonnet-4-6' },
          trigger: { type: 'refusal' },
        },
      } as unknown as BetaRawMessageStreamEvent,
      { type: 'content_block_stop', index: 0 } as BetaRawMessageStreamEvent,
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'text', text: '' },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_delta',
        index: 1,
        delta: { type: 'text_delta', text: 'Still works unarmed' },
      } as unknown as BetaRawMessageStreamEvent,
      { type: 'content_block_stop', index: 1 } as BetaRawMessageStreamEvent,
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 5 },
      } as unknown as BetaRawMessageStreamEvent,
      { type: 'message_stop' } as unknown as BetaRawMessageStreamEvent,
    ]

    const yielded: unknown[] = []
    for (const part of events) {
      for await (const ev of processStreamEvent({
        part,
        tools: [],
        signal: new AbortController().signal,
        options,
        prepared: {
          resolvedModel: 'claude-opus-4-7',
        } as unknown as PreparedMessagesAndTools,
        anthropicCtx: {} as unknown as PreparedAnthropicContext,
        adaptation,
        runtime,
        attempt,
        clearStreamIdleTimers: () => {},
      })) {
        yielded.push(ev)
      }
    }

    const assistants = yielded.filter(
      e => (e as { type?: string }).type === 'assistant',
    ) as AssistantMessage[]
    expect(assistants).toHaveLength(1)
    expect(
      (assistants[0]!.message.content?.[0] as { text?: string } | undefined)
        ?.text,
    ).toBe('Still works unarmed')
  })
})

async function withFirstPartyEnv<T>(fn: () => Promise<T>): Promise<T> {
  const keys = [
    'ANTHROPIC_BASE_URL',
    'CLAUDE_CODE_USE_BEDROCK',
    'CLAUDE_CODE_USE_VERTEX',
    'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_OPENAI',
    'CLAUDE_CODE_USE_GEMINI',
    'CLAUDE_CODE_USE_GROK',
    'CLAUDE_CODE_USE_MANTLE',
    'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  ] as const
  const saved: Record<string, string | undefined> = {}
  for (const k of keys) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  try {
    return await fn()
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = saved[k]
      }
    }
  }
}

describe('E-H9: sticky beta rejection & dynamic beta stripping on retry', () => {
  test('rejected server-side-fallback, fallback-credit, and cache-diagnosis betas are sticky-rejected and stripped along with body fields on retry', async () => {
    await withFirstPartyEnv(() =>
      runWithSession(makeIsolatedSession('e-h9-sticky-betas'), async () => {
        stickySendBeta(CACHE_DIAGNOSIS_BETA_HEADER)

        const state = makeAdaptationState({
          betas: [PROMPT_CACHING_SCOPE_BETA_HEADER],
          effort: undefined,
        })
        const options = makeBaseOptions({
          model: 'claude-opus-4-7',
          serverRefusalFallback: {
            forModel: 'claude-opus-4-7',
            model: 'claude-sonnet-4-6',
            mode: 'explicit',
          },
          fallbackCreditLaneArmed: true,
          fallbackCreditCode: 'cred_tok_123',
          taskBudget: { total: 50_000, remaining: 40_000 },
          outputFormat: {
            type: 'json_schema',
            schema: { type: 'object', properties: {} },
          },
        })

        const paramsFromContext = createParamsFromContext({
          messages: [createUserMessage({ content: 'hello' })],
          thinkingConfig: { type: 'disabled' },
          options,
          resolvedModel: 'claude-opus-4-7',
          isAgenticQuery: true,
          useBetas: true,
          allTools: [],
          afkHeaderLatched: true,
          fastModeHeaderLatched: true,
          state,
        })

        const adapter = createApiErrorAdapter({
          options,
          resolvedModel: 'claude-opus-4-7',
          sessionIdForMediaCap: 'e-h9-sticky-betas',
          mediaTakenOut: undefined,
          useSearchExtraTools: false,
          filteredTools: [],
          buildSystem: () => state.system,
          state,
        })

        // Attempt 1 builds request params with server-fallback, credit, cache-diagnosis, fast-mode, structured-outputs, task-budgets
        const firstParams = paramsFromContext({
          model: 'claude-opus-4-7',
          thinkingConfig: { type: 'disabled' },
          fastMode: true,
        })
        const firstBetas = firstParams.betas ?? []
        expect(firstBetas).toContain(SERVER_SIDE_FALLBACK_BETA_HEADER)
        expect(firstBetas).toContain(FALLBACK_CREDIT_BETA_HEADER)
        expect(firstBetas).toContain(CACHE_DIAGNOSIS_BETA_HEADER)
        expect(firstBetas).toContain(FAST_MODE_BETA_HEADER)
        expect(firstBetas).toContain(STRUCTURED_OUTPUTS_BETA_HEADER)
        expect(firstBetas).toContain(TASK_BUDGETS_BETA_HEADER)
        expect(
          (firstParams as unknown as { fallbacks?: unknown }).fallbacks,
        ).toBeDefined()
        expect(
          (firstParams as unknown as { fallback_credit_token?: unknown })
            .fallback_credit_token,
        ).toBe('cred_tok_123')

        // API rejects those dynamic betas with HTTP 400
        const rejectedList = [
          SERVER_SIDE_FALLBACK_BETA_HEADER,
          FALLBACK_CREDIT_BETA_HEADER,
          CACHE_DIAGNOSIS_BETA_HEADER,
          FAST_MODE_BETA_HEADER,
          STRUCTURED_OUTPUTS_BETA_HEADER,
          TASK_BUDGETS_BETA_HEADER,
          ...(AFK_MODE_BETA_HEADER ? [AFK_MODE_BETA_HEADER] : []),
        ]
        const err400 = new APIError(
          400,
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: `Unexpected value(s) ${rejectedList.map(h => `\`${h}\``).join(', ')} for the \`anthropic-beta\` header.`,
            },
          },
          `Unexpected value(s) ${rejectedList.map(h => `\`${h}\``).join(', ')} for the \`anthropic-beta\` header.`,
          new Headers(),
        )

        const retryToken = adapter(err400)
        expect(retryToken).toMatch(/^retry:beta-rejected:/)

        // Sticky rejection flags must be latched for every rejected sticky beta
        expect(isStickyBetaRejected(SERVER_SIDE_FALLBACK_BETA_HEADER)).toBe(
          true,
        )
        expect(isStickyBetaRejected(FALLBACK_CREDIT_BETA_HEADER)).toBe(true)
        expect(isStickyBetaRejected(CACHE_DIAGNOSIS_BETA_HEADER)).toBe(true)
        expect(isStickyBetaRejected(FAST_MODE_BETA_HEADER)).toBe(true)
        expect(isStickyBetaRejected(STRUCTURED_OUTPUTS_BETA_HEADER)).toBe(true)
        expect(isStickyBetaRejected(TASK_BUDGETS_BETA_HEADER)).toBe(true)

        // Immediate retry params must omit ALL rejected beta headers AND their body overlays
        const retryParams = paramsFromContext({
          model: 'claude-opus-4-7',
          thinkingConfig: { type: 'disabled' },
          fastMode: true,
        })
        const retryBetas = retryParams.betas ?? []
        for (const h of rejectedList) {
          expect(retryBetas).not.toContain(h)
        }
        expect(
          (retryParams as unknown as { fallbacks?: unknown }).fallbacks,
        ).toBeUndefined()
        expect(
          (retryParams as unknown as { fallback_credit_token?: unknown })
            .fallback_credit_token,
        ).toBeUndefined()
        expect(retryParams.speed).toBeUndefined()
        expect(
          (retryParams.output_config as { task_budget?: unknown } | undefined)
            ?.task_budget,
        ).toBeUndefined()
      }),
    )
  })

  test('server-side-fallback category beta rejection sticky-rejects category beta and falls back cleanly on retry', async () => {
    await withFirstPartyEnv(() =>
      runWithSession(makeIsolatedSession('e-h9-category-beta'), async () => {
        const state = makeAdaptationState({ betas: [], effort: undefined })
        const options = makeBaseOptions({
          model: 'claude-opus-4-7',
          serverRefusalFallback: {
            forModel: 'claude-opus-4-7',
            model: 'claude-sonnet-4-6',
            mode: 'default',
          },
        })
        const paramsFromContext = createParamsFromContext({
          messages: [createUserMessage({ content: 'hi' })],
          thinkingConfig: { type: 'disabled' },
          options,
          resolvedModel: 'claude-opus-4-7',
          isAgenticQuery: true,
          useBetas: true,
          allTools: [],
          afkHeaderLatched: false,
          fastModeHeaderLatched: false,
          state,
        })
        const adapter = createApiErrorAdapter({
          options,
          resolvedModel: 'claude-opus-4-7',
          sessionIdForMediaCap: 'e-h9-category-beta',
          mediaTakenOut: undefined,
          useSearchExtraTools: false,
          filteredTools: [],
          buildSystem: () => state.system,
          state,
        })

        const p1 = paramsFromContext({
          model: 'claude-opus-4-7',
          thinkingConfig: { type: 'disabled' },
        })
        expect(p1.betas).toContain(SERVER_SIDE_FALLBACK_CATEGORY_BETA_HEADER)
        expect((p1 as unknown as { fallbacks?: unknown }).fallbacks).toBe(
          'default',
        )

        const errMsg = `Unexpected value(s) \`${SERVER_SIDE_FALLBACK_CATEGORY_BETA_HEADER}\` for the \`anthropic-beta\` header.`
        const err = new APIError(
          400,
          {
            type: 'error',
            error: { type: 'invalid_request_error', message: errMsg },
          },
          errMsg,
          new Headers(),
        )
        expect(adapter(err)).toContain(
          SERVER_SIDE_FALLBACK_CATEGORY_BETA_HEADER,
        )
        expect(
          isStickyBetaRejected(SERVER_SIDE_FALLBACK_CATEGORY_BETA_HEADER),
        ).toBe(true)

        const p2 = paramsFromContext({
          model: 'claude-opus-4-7',
          thinkingConfig: { type: 'disabled' },
        })
        expect(p2.betas ?? []).not.toContain(
          SERVER_SIDE_FALLBACK_CATEGORY_BETA_HEADER,
        )
        expect((p2 as unknown as { fallbacks?: unknown }).fallbacks).toEqual([
          { model: 'claude-sonnet-4-6' },
        ])
      }),
    )
  })

  test('EFFORT_BETA_HEADER rejection with leavesEffortSupportAlone strips header for retry without marking model unsupported globally', async () => {
    await withFirstPartyEnv(() =>
      runWithSession(makeIsolatedSession('e-h9-effort-alone'), async () => {
        const state = makeAdaptationState({
          betas: [EFFORT_BETA_HEADER],
          effort: 'high',
        })
        const options = makeBaseOptions({
          model: 'claude-opus-4-7',
          leavesEffortSupportAlone: true,
        })
        const paramsFromContext = createParamsFromContext({
          messages: [createUserMessage({ content: 'hi' })],
          thinkingConfig: { type: 'disabled' },
          options,
          resolvedModel: 'claude-opus-4-7',
          isAgenticQuery: false,
          useBetas: true,
          allTools: [],
          afkHeaderLatched: false,
          fastModeHeaderLatched: false,
          state,
        })
        const adapter = createApiErrorAdapter({
          options,
          resolvedModel: 'claude-opus-4-7',
          sessionIdForMediaCap: 'e-h9-effort-alone',
          mediaTakenOut: undefined,
          useSearchExtraTools: false,
          filteredTools: [],
          buildSystem: () => state.system,
          state,
        })

        const p1 = paramsFromContext({
          model: 'claude-opus-4-7',
          thinkingConfig: { type: 'disabled' },
        })
        expect(p1.betas).toContain(EFFORT_BETA_HEADER)

        const errMsg = `Unexpected value(s) \`${EFFORT_BETA_HEADER}\` for the \`anthropic-beta\` header.`
        const err = new APIError(
          400,
          {
            type: 'error',
            error: { type: 'invalid_request_error', message: errMsg },
          },
          errMsg,
          new Headers(),
        )
        expect(adapter(err)).toContain(EFFORT_BETA_HEADER)
        expect(isEffortUnsupported('claude-opus-4-7')).toBe(false)

        const p2 = paramsFromContext({
          model: 'claude-opus-4-7',
          thinkingConfig: { type: 'disabled' },
        })
        expect(p2.betas ?? []).not.toContain(EFFORT_BETA_HEADER)
        expect(p2.output_config?.effort).toBeUndefined()
      }),
    )
  })

  test('THINKING_RESUMPTION_BETA_HEADER rejection sticky-rejects header on retry', async () => {
    await withFirstPartyEnv(() =>
      runWithSession(
        makeIsolatedSession('e-h9-thinking-resumption'),
        async () => {
          const state = makeAdaptationState({
            betas: [THINKING_RESUMPTION_BETA_HEADER],
            lastRequestBetas: [THINKING_RESUMPTION_BETA_HEADER],
          })
          const options = makeBaseOptions({ model: 'claude-opus-4-7' })
          const adapter = createApiErrorAdapter({
            options,
            resolvedModel: 'claude-opus-4-7',
            sessionIdForMediaCap: 'e-h9-thinking-resumption',
            mediaTakenOut: undefined,
            useSearchExtraTools: false,
            filteredTools: [],
            buildSystem: () => state.system,
            state,
          })

          const errMsg = `Unexpected value(s) \`${THINKING_RESUMPTION_BETA_HEADER}\` for the \`anthropic-beta\` header.`
          const err = new APIError(
            400,
            {
              type: 'error',
              error: { type: 'invalid_request_error', message: errMsg },
            },
            errMsg,
            new Headers(),
          )
          expect(adapter(err)).toBeDefined()
          expect(isStickyBetaRejected(THINKING_RESUMPTION_BETA_HEADER)).toBe(
            true,
          )
        },
      ),
    )
  })
})

describe('E-M3: logInitialAPIQuery does not execute stateful paramsFromContext before attempt 1', () => {
  test('aborted query before attempt 1 does NOT mutate sticky beta sets or call logAPIQuery', async () => {
    await withFirstPartyEnv(() =>
      runWithSession(makeIsolatedSession('e-m3-pre-aborted'), async () => {
        const vcrSpy = spyOn(vcrModule, 'withStreamingVCR').mockImplementation(
          (_msgs, fn) => fn(),
        )
        const logQuerySpy = spyOn(loggingModule, 'logAPIQuery')
        const clientSpy = spyOn(
          clientModule,
          'getAnthropicClient',
        ).mockImplementation(async () => {
          throw new Error('should not construct client when aborted')
        })
        const ac = new AbortController()
        ac.abort()

        let logQueryCalls = 0
        try {
          for await (const _ev of queryModelWithStreaming({
            messages: [createUserMessage({ content: 'hello' })],
            systemPrompt: asSystemPrompt(['You are Claude.']),
            thinkingConfig: { type: 'disabled' },
            tools: [],
            signal: ac.signal,
            options: makeBaseOptions({
              serverRefusalFallback: {
                forModel: 'claude-opus-4-7',
                model: 'claude-sonnet-4-6',
                mode: 'explicit',
              },
              fallbackCreditLaneArmed: true,
            }),
          })) {
            // drain
          }
        } catch {
          // expected abort / error
        } finally {
          await new Promise(resolve => setTimeout(resolve, 10))
          logQueryCalls = logQuerySpy.mock.calls.length
          clientSpy.mockRestore()
          logQuerySpy.mockRestore()
          vcrSpy.mockRestore()
        }

        // Neither server-side-fallback nor fallback-credit should have been marked sticky-sent!
        expect(isStickyBetaSentActive(SERVER_SIDE_FALLBACK_BETA_HEADER)).toBe(
          false,
        )
        expect(isStickyBetaSentActive(FALLBACK_CREDIT_BETA_HEADER)).toBe(false)
        expect(logQueryCalls).toBe(0)
      }),
    )
  })

  test('normal attempt-1 stream logs initial API query exactly once from attempt-1 params', async () => {
    await withFirstPartyEnv(() =>
      runWithSession(makeIsolatedSession('e-m3-attempt1-once'), async () => {
        const vcrSpy = spyOn(vcrModule, 'withStreamingVCR').mockImplementation(
          (_msgs, fn) => fn(),
        )
        const logQuerySpy = spyOn(loggingModule, 'logAPIQuery')
        const clientSpy = spyOn(
          clientModule,
          'getAnthropicClient',
        ).mockResolvedValue({
          beta: {
            messages: {
              create: () => ({
                withResponse: async () => ({
                  data: makeMockStream([
                    {
                      type: 'message_start',
                      message: {
                        id: 'msg_m3_ok',
                        type: 'message',
                        role: 'assistant',
                        model: 'claude-opus-4-7',
                        content: [],
                        stop_reason: null,
                        stop_sequence: null,
                        usage: { input_tokens: 10, output_tokens: 0 },
                      },
                    },
                    {
                      type: 'content_block_start',
                      index: 0,
                      content_block: { type: 'text', text: '' },
                    },
                    {
                      type: 'content_block_delta',
                      index: 0,
                      delta: { type: 'text_delta', text: 'hi' },
                    },
                    { type: 'content_block_stop', index: 0 },
                    {
                      type: 'message_delta',
                      delta: { stop_reason: 'end_turn', stop_sequence: null },
                      usage: { output_tokens: 2 },
                    },
                    { type: 'message_stop' },
                  ]),
                  request_id: 'req_m3_ok',
                  response: new Response(null, { status: 200 }),
                }),
              }),
            },
          },
        } as unknown as Anthropic)

        let logQueryCalls = 0
        try {
          for await (const _ev of queryModelWithStreaming({
            messages: [createUserMessage({ content: 'hello' })],
            systemPrompt: asSystemPrompt(['You are Claude.']),
            thinkingConfig: { type: 'disabled' },
            tools: [],
            signal: new AbortController().signal,
            options: makeBaseOptions({ model: 'claude-opus-4-7' }),
          })) {
            // drain
          }
          await new Promise(resolve => setTimeout(resolve, 20))
          logQueryCalls = logQuerySpy.mock.calls.length
        } finally {
          clientSpy.mockRestore()
          logQuerySpy.mockRestore()
          vcrSpy.mockRestore()
        }

        expect(logQueryCalls).toBe(1)
      }),
    )
  })
})

describe('E-M4: caller-handled refusal closes stream envelope and runs logAPISuccessAndDuration', () => {
  test('refusalFallbackHandledByCaller yields abandoned message_stop before fallback_request, carries effort, and invokes logAPISuccessAndDuration', async () => {
    await withFirstPartyEnv(() =>
      runWithSession(makeIsolatedSession('e-m4-caller-refusal'), async () => {
        const vcrSpy = spyOn(vcrModule, 'withStreamingVCR').mockImplementation(
          (_msgs, fn) => fn(),
        )
        const successSpy = spyOn(loggingModule, 'logAPISuccessAndDuration')
        const clientSpy = spyOn(
          clientModule,
          'getAnthropicClient',
        ).mockResolvedValue({
          beta: {
            messages: {
              create: () => ({
                withResponse: async () => ({
                  data: makeMockStream([
                    {
                      type: 'message_start',
                      message: {
                        id: 'msg_refusal_m4',
                        type: 'message',
                        role: 'assistant',
                        model: 'claude-opus-4-7',
                        content: [],
                        stop_reason: null,
                        stop_sequence: null,
                        usage: { input_tokens: 20, output_tokens: 0 },
                      },
                    },
                    {
                      type: 'content_block_start',
                      index: 0,
                      content_block: { type: 'text', text: '' },
                    },
                    {
                      type: 'content_block_delta',
                      index: 0,
                      delta: { type: 'text_delta', text: 'partial' },
                    },
                    { type: 'content_block_stop', index: 0 },
                    {
                      type: 'message_delta',
                      delta: {
                        stop_reason: 'refusal',
                        stop_sequence: null,
                        stop_details: {
                          type: 'refusal',
                          category: 'cyber',
                          explanation: 'blocked',
                        },
                      },
                      usage: { output_tokens: 5 },
                    },
                    { type: 'message_stop' },
                  ]),
                  request_id: 'req_m4_1',
                  response: new Response(null, { status: 200 }),
                }),
              }),
            },
          },
        } as unknown as Anthropic)

        const yielded: unknown[] = []
        let successCalls: unknown[][] = []
        try {
          for await (const ev of queryModelWithStreaming({
            messages: [createUserMessage({ content: 'flagged prompt' })],
            systemPrompt: asSystemPrompt(['You are Claude.']),
            thinkingConfig: { type: 'disabled' },
            tools: [],
            signal: new AbortController().signal,
            options: makeBaseOptions({
              model: 'claude-opus-4-7',
              effortValue: 'high',
              refusalFallbackModel: 'claude-sonnet-4-6',
              refusalFallbackHandledByCaller: true,
            }),
          })) {
            yielded.push(ev)
          }
          // Flush async .then() callback after generator finishes
          await new Promise(resolve => setTimeout(resolve, 20))
          successCalls = [...successSpy.mock.calls]
        } finally {
          clientSpy.mockRestore()
          successSpy.mockRestore()
          vcrSpy.mockRestore()
        }

        const stopIdx = yielded.findIndex(
          e =>
            (e as StreamEvent).type === 'stream_event' &&
            (e as { event?: { type?: string } }).event?.type === 'message_stop',
        )
        const fbIdx = yielded.findIndex(
          e => (e as { type?: string }).type === 'fallback_request',
        )
        expect(stopIdx).toBeGreaterThan(-1)
        expect(fbIdx).toBeGreaterThan(stopIdx)

        const stopEvent = yielded[stopIdx] as {
          apiMessageId?: string
          abandonedBlocks?: { apiMessageId: string; fromBlockIndex: number }
        }
        expect(stopEvent.apiMessageId).toBe('msg_refusal_m4')
        expect(stopEvent.abandonedBlocks).toEqual({
          apiMessageId: 'msg_refusal_m4',
          fromBlockIndex: 1,
        })

        const fbEvent = yielded[fbIdx] as {
          originalModel: string
          fallbackModel: string
          carriedEffort?: string
        }
        expect(fbEvent.originalModel).toBe('claude-opus-4-7')
        expect(fbEvent.fallbackModel).toBe('claude-sonnet-4-6')
        expect(fbEvent.carriedEffort).toBe('high')

        expect(getLastMainRequestId()).toBe('req_m4_1')
        expect(successCalls).toHaveLength(1)
        expect(successCalls[0]?.[0]).toMatchObject({
          stopReason: 'refusal',
          requestId: 'req_m4_1',
        })
      }),
    )
  })

  test('streamEventProcessor attaches carriedEffort to FallbackTriggeredError when preference pending', async () => {
    const { runtime, attempt } = makeRuntimeAndAttempt()
    const options = makeBaseOptions({
      model: 'claude-opus-4-7',
      refusalFallbackModel: 'claude-sonnet-4-6',
      refusalFallbackPreferencePending: true,
    })
    const adaptation = makeAdaptationState({
      effort: 'xhigh',
      effortLevelForTranscript: 'xhigh',
    })

    let caught: unknown
    try {
      for await (const _ev of processStreamEvent({
        part: {
          type: 'message_delta',
          delta: { stop_reason: 'refusal', stop_sequence: null },
          usage: { output_tokens: 1 },
        } as unknown as BetaRawMessageStreamEvent,
        tools: [],
        signal: new AbortController().signal,
        options,
        prepared: {
          resolvedModel: 'claude-opus-4-7',
        } as unknown as PreparedMessagesAndTools,
        anthropicCtx: {} as unknown as PreparedAnthropicContext,
        adaptation,
        runtime,
        attempt,
        clearStreamIdleTimers: () => {},
      })) {
        // drain
      }
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(FallbackTriggeredError)
    expect((caught as FallbackTriggeredError).reason).toBe('refusal')
    expect((caught as FallbackTriggeredError).carriedEffort).toBe('xhigh')
  })

  test('streamEventProcessor attaches carriedEffort from anthropicCtx.requestedEffort on dialog-suppressed refusal switch', async () => {
    const { runtime, attempt } = makeRuntimeAndAttempt()
    const options = makeBaseOptions({
      model: 'claude-fable-5-2',
      fallbackModel: 'claude-opus-5-5',
    })
    const adaptation = makeAdaptationState({
      effort: undefined,
      effortLevelForTranscript: undefined,
    })

    let caught: unknown
    try {
      for await (const _ev of processStreamEvent({
        part: {
          type: 'message_delta',
          delta: { stop_reason: 'refusal', stop_sequence: null },
          usage: { output_tokens: 1 },
        } as unknown as BetaRawMessageStreamEvent,
        tools: [],
        signal: new AbortController().signal,
        options,
        prepared: {
          resolvedModel: 'claude-fable-5-2',
        } as unknown as PreparedMessagesAndTools,
        anthropicCtx: {
          requestedEffort: 'xhigh',
        } as unknown as PreparedAnthropicContext,
        adaptation,
        runtime,
        attempt,
        clearStreamIdleTimers: () => {},
      })) {
        // drain
      }
    } catch (err) {
      caught = err
    }

    expect(caught).toBeInstanceOf(FallbackTriggeredError)
    expect((caught as FallbackTriggeredError).reason).toBe('refusal')
    expect((caught as FallbackTriggeredError).carriedEffort).toBe('xhigh')
  })
})

describe('R5-M1: streamResumption scopes synthetic content_block_stop to text blocks ONLY', () => {
  test('emits synthetic content_block_stop for incomplete text block before max_tokens', async () => {
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'm_text',
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'Partial answer...' },
      },
      {
        type: 'content_block_stop',
        index: 0,
        incomplete: true,
      },
      {
        type: 'message_delta',
        delta: {
          stop_reason: 'pause_turn',
          stop_details: { resumption: { token: 'tok_text' } },
        },
        usage: { output_tokens: 10 },
      },
      { type: 'message_stop' },
    ]

    const out: BetaRawMessageStreamEvent[] = []
    for await (const ev of wrapStreamWithResumption(
      makeMockStream(events) as never,
      {
        messages: [{ role: 'user', content: 'write answer' }],
        isCancelled: () => false,
        canResume: () => true,
        send: async () => undefined,
      },
    )) {
      out.push(ev)
    }

    expect(out.map(e => e.type)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ])
    expect((out[3] as { index: number }).index).toBe(0)
    expect(
      (out[4] as { delta?: { stop_reason?: string } }).delta?.stop_reason,
    ).toBe('max_tokens')
  })

  test('does NOT finalize truncated tool_use block into content_block_stop/assistant message while preserving stop_reason=max_tokens', async () => {
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'm_tool',
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'tool_use',
          id: 'toolu_1',
          name: 'Bash',
          input: {},
        },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"command":"ec' },
      },
      {
        type: 'content_block_stop',
        index: 0,
        incomplete: true,
      },
      {
        type: 'message_delta',
        delta: {
          stop_reason: 'pause_turn',
          stop_details: { resumption: { token: 'tok_tool' } },
        },
        usage: { output_tokens: 12 },
      },
      { type: 'message_stop' },
    ]

    const out: BetaRawMessageStreamEvent[] = []
    for await (const ev of wrapStreamWithResumption(
      makeMockStream(events) as never,
      {
        messages: [{ role: 'user', content: 'run bash' }],
        isCancelled: () => false,
        canResume: () => true,
        send: async () => undefined,
      },
    )) {
      out.push(ev)
    }

    // Must NOT emit synthetic content_block_stop for truncated tool_use
    expect(out.map(e => e.type)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'message_delta',
      'message_stop',
    ])
    const finalDelta = out[3] as { delta?: { stop_reason?: string } }
    expect(finalDelta.delta?.stop_reason).toBe('max_tokens')

    // Verify processStreamEvent does NOT finalize a truncated tool_use assistant message
    const { runtime, attempt } = makeRuntimeAndAttempt()
    const options = makeBaseOptions({ model: 'claude-opus-4-7' })
    const adaptation = makeAdaptationState()
    const yielded: unknown[] = []
    for (const part of out) {
      for await (const ev of processStreamEvent({
        part,
        tools: [],
        signal: new AbortController().signal,
        options,
        prepared: {
          resolvedModel: 'claude-opus-4-7',
        } as unknown as PreparedMessagesAndTools,
        anthropicCtx: {} as unknown as PreparedAnthropicContext,
        adaptation,
        runtime,
        attempt,
        clearStreamIdleTimers: () => {},
      })) {
        yielded.push(ev)
      }
    }
    expect(runtime.newMessages).toHaveLength(0)
    const finalizedToolUseMsgs = yielded.filter(e => {
      if ((e as { type?: string }).type !== 'assistant') return false
      const content = (e as AssistantMessage).message?.content
      return (
        Array.isArray(content) &&
        content.some(b => (b as { type?: string }).type === 'tool_use')
      )
    })
    expect(finalizedToolUseMsgs).toHaveLength(0)
  })

  test('does NOT finalize truncated unsigned thinking block into content_block_stop/assistant message while preserving stop_reason=max_tokens', async () => {
    const events = [
      {
        type: 'message_start',
        message: {
          id: 'm_think',
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'thinking', thinking: '', signature: '' },
      },
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'Reasoning...' },
      },
      {
        type: 'content_block_stop',
        index: 0,
        incomplete: true,
      },
      {
        type: 'message_delta',
        delta: {
          stop_reason: 'pause_turn',
          stop_details: { resumption: { token: 'tok_think' } },
        },
        usage: { output_tokens: 15 },
      },
      { type: 'message_stop' },
    ]

    const out: BetaRawMessageStreamEvent[] = []
    for await (const ev of wrapStreamWithResumption(
      makeMockStream(events) as never,
      {
        messages: [{ role: 'user', content: 'think hard' }],
        isCancelled: () => false,
        canResume: () => false,
        send: async () => undefined,
      },
    )) {
      out.push(ev)
    }

    // Must NOT emit synthetic content_block_stop for truncated unsigned thinking
    expect(out.map(e => e.type)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'message_delta',
      'message_stop',
    ])
    expect(
      (out[3] as { delta?: { stop_reason?: string } }).delta?.stop_reason,
    ).toBe('max_tokens')

    // Verify processStreamEvent does NOT emit an unsigned thinking assistant message
    const { runtime, attempt } = makeRuntimeAndAttempt()
    const options = makeBaseOptions({ model: 'claude-opus-4-7' })
    const adaptation = makeAdaptationState()
    const yielded: unknown[] = []
    for (const part of out) {
      for await (const ev of processStreamEvent({
        part,
        tools: [],
        signal: new AbortController().signal,
        options,
        prepared: {
          resolvedModel: 'claude-opus-4-7',
        } as unknown as PreparedMessagesAndTools,
        anthropicCtx: {} as unknown as PreparedAnthropicContext,
        adaptation,
        runtime,
        attempt,
        clearStreamIdleTimers: () => {},
      })) {
        yielded.push(ev)
      }
    }
    expect(runtime.newMessages).toHaveLength(0)
    const finalizedThinkingMsgs = yielded.filter(e => {
      if ((e as { type?: string }).type !== 'assistant') return false
      const content = (e as AssistantMessage).message?.content
      return (
        Array.isArray(content) &&
        content.some(b => (b as { type?: string }).type === 'thinking')
      )
    })
    expect(finalizedThinkingMsgs).toHaveLength(0)
    expect(attempt.envelope.streamMessageEnvelopeOpen).toBe(false)
  })
})

describe('R5-M2: carriedEffort preserves explicit sessionEffortKind=level over orgDefaultEffort and matches Bedrock ARN', () => {
  test('resolveCarriedEffortForModel matches latch.fallbackModel against either resolvedModel or requestedModel (Bedrock ARN)', async () => {
    const { setMainLoopModelOverride, setRefusalFallbackModelLatch } =
      await import('src/bootstrap/state.js')
    const { resolveCarriedEffortForModel } = await import(
      '../toolAndMediaHelpers.js'
    )
    await runWithSession(makeIsolatedSession('r5-m2-bedrock-arn'), async () => {
      const bedrockArn =
        'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/sonnet46'
      setMainLoopModelOverride(bedrockArn)
      setRefusalFallbackModelLatch({
        fallbackModel: bedrockArn,
        previousOverride: 'claude-opus-4-7',
        carriedEffort: 'xhigh',
      })
      // Backing resolved model differs from the Bedrock ARN, while requestedModel matches the ARN
      expect(
        resolveCarriedEffortForModel(
          { continuesMainConversation: true },
          'us.anthropic.claude-sonnet-4-6-v1:0',
          bedrockArn,
        ),
      ).toBe('xhigh')
      // Still returns null when neither resolvedModel nor requestedModel matches
      expect(
        resolveCarriedEffortForModel(
          { continuesMainConversation: true },
          'claude-haiku-4-5',
          'claude-haiku-4-5',
        ),
      ).toBeNull()
    })
  })

  test('prepareAnthropicRequestContext preserves explicit sessionEffortKind=level over orgDefaultEffort while still suppressing inherited settings effort', async () => {
    const effortMod = await import('src/utils/effort.js')
    const { prepareAnthropicRequestContext } = await import('../requestPrep.js')
    await withFirstPartyEnv(() =>
      runWithSession(makeIsolatedSession('r5-m2-explicit-effort'), async () => {
        const orgSpy = spyOn(effortMod, 'getOrgDefaultEffort').mockReturnValue(
          'high',
        )
        const basePrepared = {
          resolvedModel: 'claude-sonnet-4-6',
          isAgenticQuery: true,
          betas: [],
          messagesForAPI: [createUserMessage({ content: 'hello' })],
          filteredTools: [],
          toolSchemasForApi: [],
          extraToolSchemas: [],
          deferredToolNames: [],
          mediaTakenOut: undefined,
          useSearchExtraTools: false,
          buildSystem: () => [{ type: 'text', text: 'You are Claude.' }],
        } as unknown as PreparedMessagesAndTools
        try {
          // 1. Explicit user `/effort low` (sessionEffortKind: 'level') wins over orgDefaultEffort='high'
          const explicitCtx = prepareAnthropicRequestContext({
            messages: [createUserMessage({ content: 'hello' })],
            systemPrompt: asSystemPrompt(['You are Claude.']),
            tools: [],
            prepared: basePrepared,
            options: makeBaseOptions({
              model: 'claude-sonnet-4-6',
              effortValue: 'low',
              sessionEffortKind: 'level',
              refusalFallbackEffort: 'low',
            }),
          })
          expect(explicitCtx.requestedEffort).toBe('low')

          // 2. Inherited per-model settings effort (sessionEffortKind: 'inherit') is suppressed when carriedEffort is active, allowing orgDefaultEffort='high' (or carriedEffort) to win
          const inheritedCtx = prepareAnthropicRequestContext({
            messages: [createUserMessage({ content: 'hello' })],
            systemPrompt: asSystemPrompt(['You are Claude.']),
            tools: [],
            prepared: basePrepared,
            options: makeBaseOptions({
              model: 'claude-sonnet-4-6',
              effortValue: 'low',
              sessionEffortKind: 'inherit',
              refusalFallbackEffort: 'xhigh',
            }),
          })
          expect(inheritedCtx.requestedEffort).toBe('high')
        } finally {
          orgSpy.mockRestore()
        }
      }),
    )
  })
})

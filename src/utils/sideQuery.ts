import Anthropic, { APIError } from '@anthropic-ai/sdk'
import type { BetaToolUnion } from '@anthropic-ai/sdk/resources/beta/messages.js'
import {
  getLastApiCompletionTimestamp,
  getSessionId,
  setLastApiCompletionTimestamp,
} from '../bootstrap/state.js'
import { STRUCTURED_OUTPUTS_BETA_HEADER } from '../constants/betas.js'
import type { QuerySource } from '../constants/querySource.js'
import {
  getAttributionHeader,
  getCLISyspromptPrefix,
} from '../constants/system.js'
import {
  computeFingerprint,
  extractFirstApiMessageText,
} from './fingerprint.js'
import { getAnthropicApiKey, isClaudeAISubscriber } from './auth.js'
import { logEvent } from '../services/analytics/index.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../services/analytics/metadata.js'
import { getAPIMetadata } from '../services/api/claude.js'
import { getExtraBodyInferenceGeo } from '../services/api/claude/requestParams.js'
import { getAnthropicClient } from '../services/api/client.js'
import {
  clearRemoteAuthFailExitTimer,
  getClaudeAIOAuthTokens,
  handleOAuth401Error,
} from './auth.js'
import {
  createTrace,
  createChildSpan,
  endTrace,
  recordLLMObservation,
} from '../services/langfuse/index.js'
import type { LangfuseSpan } from '../services/langfuse/index.js'
import {
  convertMessagesToLangfuse,
  convertOutputToLangfuse,
  convertToolsToLangfuse,
} from '../services/langfuse/convert.js'
import { getModelBetas, modelSupportsStructuredOutputs } from './betas.js'
import { logForDebugging } from './debug.js'
import { errorMessage } from './errors.js'
import { getAPIProvider } from './model/providers.js'
import { normalizeModelStringForAPI } from './model/model.js'
import { maySendDisabledThinking } from './thinking.js'
import { getOpenAIClient } from '../services/api/openai/client.js'
import { getGrokClient } from '../services/api/grok/client.js'
import { isChatGPTAuthEnabled } from '../services/api/openai/chatgptAuth.js'
import {
  adaptResponsesStreamToAnthropic,
  buildResponsesRequest,
  createChatGPTResponsesStream,
} from '../services/api/openai/responsesAdapter.js'
import {
  anthropicMessagesToOpenAI,
  resolveOpenAIModel,
  anthropicToolsToOpenAI,
  anthropicToolChoiceToOpenAI,
  resolveGrokModel,
  resolveGeminiModel,
  anthropicToolsToGemini,
  anthropicToolChoiceToGemini,
} from '@ant/model-provider'
import type { SystemPrompt } from './systemPromptType.js'
import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'

type MessageParam = Anthropic.MessageParam
type TextBlockParam = Anthropic.TextBlockParam
type Tool = Anthropic.Tool
type ToolChoice = Anthropic.ToolChoice
type BetaMessage = Anthropic.Beta.Messages.BetaMessage
type BetaJSONOutputFormat = Anthropic.Beta.Messages.BetaJSONOutputFormat
type BetaThinkingConfigParam = Anthropic.Beta.Messages.BetaThinkingConfigParam

export type SideQueryOptions = {
  /** Model to use for the query */
  model: string
  /**
   * System prompt - string or array of text blocks (will be prefixed with CLI attribution).
   *
   * The attribution header is always placed in its own TextBlockParam block to ensure
   * server-side parsing correctly extracts the cc_entrypoint value without including
   * system prompt content.
   */
  system?: string | TextBlockParam[]
  /** Messages to send (supports cache_control on content blocks) */
  messages: MessageParam[]
  /** Optional tools (supports both standard Tool[] and BetaToolUnion[] for custom tool types) */
  tools?: Tool[] | BetaToolUnion[]
  /** Optional tool choice (use { type: 'tool', name: 'x' } for forced output) */
  tool_choice?: ToolChoice
  /** Optional JSON output format for structured responses */
  output_format?: BetaJSONOutputFormat
  /** Max tokens (default: 1024) */
  max_tokens?: number
  /** Max retries (default: 2) */
  maxRetries?: number
  /** Abort signal */
  signal?: AbortSignal
  /**
   * densable 2.1.243 `A$` `timeout` — forwarded to
   * `messages.create(..., { timeout })`. Classifier `tBt` passes official
   * `hon=60000`.
   */
  timeout?: number
  /**
   * densable 2.1.243 `A$` `onFetchAttempt` — called at the start of each
   * client fetch (including SDK retries). `tBt` uses this to reset a
   * `per_attempt` wall-clock so a Retry-After wait cannot burn a shared timer.
   */
  onFetchAttempt?: () => void
  /** Skip CLI system prompt prefix (keeps attribution header for OAuth). For internal classifiers that provide their own prompt. */
  skipSystemPromptPrefix?: boolean
  /**
   * densable 2.1.229 `forceAttributionHeader` — auto-mode classifier paths set
   * this so Hzo can ignore CLAUDE_CODE_ATTRIBUTION_HEADER env opt-out on direct
   * first-party Anthropic (unless densable `j5t`: no API key + Claude.ai
   * subscriber).
   */
  forceAttributionHeader?: boolean
  /** Temperature override */
  temperature?: number
  /** Thinking budget (enables thinking), or `false` to send `{ type: 'disabled' }`. */
  thinking?: number | false
  /** Stop sequences — generation stops when any of these strings is emitted */
  stop_sequences?: string[]
  /** Attributes this call in tengu_api_success for COGS joining against reporting.sampling_calls. */
  querySource: QuerySource
  /** Parent Langfuse span to nest this side query under the main agent trace. */
  parentSpan?: LangfuseSpan | null
  /** When true, API failures are recorded as WARNING instead of ERROR in Langfuse.
   *  Use for optional/best-effort queries where failure is expected and handled gracefully. */
  optional?: boolean
  /**
   * densable 2.1.243 `extraBetas` / `g` — merged into the request beta list
   * (`for (q of g??[]) if (!R.includes(q)) R.push(q)`). Classifier `bzr`
   * attaches `auto-mode-classifier-2026-07-16`.
   */
  extraBetas?: string[]
}

/**
 * Extract system prompt text from the `system` option.
 */
function extractSystemText(system?: string | TextBlockParam[]): string {
  if (!system) return ''
  if (typeof system === 'string') return system
  return system
    .filter((b): b is { type: 'text'; text: string } => 'text' in b && !!b.text)
    .map(b => b.text)
    .join('\n\n')
}

/**
 * Convert Anthropic MessageParam[] to a list of {role, content} objects
 * suitable for OpenAI-compatible chat.completions APIs.
 */
function messageParamsToOpenAIRoleContent(
  messages: MessageParam[],
): Array<{ role: 'user' | 'assistant'; content: string }> {
  const result: Array<{ role: 'user' | 'assistant'; content: string }> = []
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue
    const text =
      typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .filter(
                (b): b is { type: 'text'; text: string } => b.type === 'text',
              )
              .map(b => b.text)
              .join('\n')
          : ''
    if (text) {
      result.push({ role: m.role as 'user' | 'assistant', content: text })
    }
  }
  return result
}

/**
 * densable FRe — 403 OAuth token revoked (same recover path as 401).
 */
function isOAuthTokenRevokedError(error: unknown): boolean {
  return (
    error instanceof APIError &&
    error.status === 403 &&
    (error.message?.includes('OAuth token has been revoked') ?? false)
  )
}

/**
 * Lightweight API wrapper for "side queries" outside the main conversation loop.
 *
 * Use this instead of direct client.beta.messages.create() calls to ensure
 * proper OAuth token validation with fingerprint attribution headers.
 *
 * This handles:
 * - Fingerprint computation for OAuth validation
 * - Attribution header injection
 * - CLI system prompt prefix
 * - Proper betas for the model
 * - API metadata
 * - Model string normalization (strips [1m] suffix for API)
 * - Third-party provider routing (OpenAI, Grok, Gemini)
 * - densable 2.1.216: mid-session OAuth 401/revoked → recover + single rebuild+retry
 *
 * @example
 * // Permission explainer
 * await sideQuery({ querySource: 'permission_explainer', model, system: SYSTEM_PROMPT, messages, tools, tool_choice })
 *
 * @example
 * // Session search
 * await sideQuery({ querySource: 'session_search', model, system: SEARCH_PROMPT, messages })
 *
 * @example
 * // Model validation
 * await sideQuery({ querySource: 'model_validation', model, max_tokens: 1, messages: [{ role: 'user', content: 'Hi' }] })
 */
/**
 * densable `j5t` — `cfe()===null && b1()`.
 * When true, forceAttributionHeader does NOT set ignoreEnvOptOut
 * (pure Claude.ai OAuth subscriber without API key).
 */
function isApiKeyAbsentClaudeAISubscriber(): boolean {
  let key: string | null
  try {
    key = getAnthropicApiKey()
  } catch {
    key = null
  }
  return key === null && isClaudeAISubscriber()
}

/**
 * densable sideQuery Hzo opts:
 * `p&&!j5t()?{ignoreEnvOptOut:!0}:void 0`
 */
function attributionHeaderOptionsForSideQuery(
  forceAttributionHeader: boolean | undefined,
): { ignoreEnvOptOut: true } | undefined {
  if (forceAttributionHeader && !isApiKeyAbsentClaudeAISubscriber()) {
    return { ignoreEnvOptOut: true }
  }
  return undefined
}

export async function sideQuery(opts: SideQueryOptions): Promise<BetaMessage> {
  const {
    model,
    system,
    messages,
    tools,
    tool_choice,
    output_format,
    max_tokens = 1024,
    maxRetries = 2,
    timeout,
    signal,
    onFetchAttempt,
    skipSystemPromptPrefix,
    forceAttributionHeader,
    temperature,
    thinking,
    stop_sequences,
    extraBetas,
  } = opts

  const provider = getAPIProvider()
  if (provider === 'openai' || provider === 'grok') {
    return sideQueryViaOpenAICompatible(opts)
  }
  if (provider === 'gemini') {
    return sideQueryViaGemini(opts)
  }

  // densable: snapshot access token before the request so 401 recover
  // can compare against the failed credential (not a post-rotate value).
  const accessTokenSnapshot = getClaudeAIOAuthTokens()?.accessToken

  const buildClient = (): Promise<Anthropic> =>
    getAnthropicClient({
      maxRetries,
      model,
      source: 'side_query',
      // Official A$ + 2.1.348 (#442): track fetch attempts and ensure gateway
      // 400/422 responses carrying `x-should-retry: true` do not loop retries
      // in auto_mode classifier calls.
      ...((onFetchAttempt || opts.querySource === 'auto_mode') && {
        fetchOverride: async (input, init) => {
          if (onFetchAttempt) onFetchAttempt()
          const res = await globalThis.fetch(input, init)
          if (
            opts.querySource === 'auto_mode' &&
            (res.status === 400 || res.status === 422) &&
            res.headers.get('x-should-retry') === 'true'
          ) {
            const headers = new Headers(res.headers)
            headers.set('x-should-retry', 'false')
            return new Response(res.body, {
              status: res.status,
              statusText: res.statusText,
              headers,
            })
          }
          return res
        },
      }),
    })

  let client = await buildClient()
  const betas = [...getModelBetas(model)]
  for (const extra of extraBetas ?? []) {
    if (!betas.includes(extra)) betas.push(extra)
  }
  // densable sideQuery Ft/wGo — only attach format + beta when supported
  const useStructuredOutputs =
    Boolean(output_format) && modelSupportsStructuredOutputs(model)
  if (useStructuredOutputs && !betas.includes(STRUCTURED_OUTPUTS_BETA_HEADER)) {
    betas.push(STRUCTURED_OUTPUTS_BETA_HEADER)
  }

  const sideQueryVersion = typeof MACRO !== 'undefined' ? MACRO.VERSION : ''
  const sideQueryFingerprint = computeFingerprint(
    extractFirstApiMessageText(messages),
    sideQueryVersion,
  )
  const attributionHeader = getAttributionHeader({
    ...attributionHeaderOptionsForSideQuery(forceAttributionHeader),
    fingerprint: sideQueryFingerprint,
  })

  // Build system as array to keep attribution header in its own block
  // (prevents server-side parsing from including system content in cc_entrypoint)
  const systemBlocks: TextBlockParam[] = [
    attributionHeader ? { type: 'text', text: attributionHeader } : null,
    // Skip CLI system prompt prefix for internal classifiers that provide their own prompt
    ...(skipSystemPromptPrefix
      ? []
      : [
          {
            type: 'text' as const,
            text: getCLISyspromptPrefix({
              isNonInteractive: false,
              hasAppendSystemPrompt: false,
            }),
          },
        ]),
    ...(Array.isArray(system)
      ? system
      : system
        ? [{ type: 'text' as const, text: system }]
        : []),
  ].filter((block): block is TextBlockParam => block !== null)

  // densable HQt: models with rejects_disabled_thinking 400 on {type:'disabled'}.
  // Local main path omits the field; sideQuery historically sends disabled when
  // thinking===false — gate that with maySendDisabledThinking (HQt → omit).
  let thinkingConfig: BetaThinkingConfigParam | undefined
  if (thinking === false) {
    if (maySendDisabledThinking(model)) {
      thinkingConfig = { type: 'disabled' }
    }
  } else if (thinking !== undefined) {
    thinkingConfig = {
      type: 'enabled',
      budget_tokens: Math.min(thinking, max_tokens - 1),
    }
  }

  const normalizedModel = normalizeModelStringForAPI(model)
  const start = Date.now()
  const traceName = `side-query:${opts.querySource}`

  // When parentSpan is provided, create a child span nested under the
  // main agent trace; otherwise create a standalone root trace.
  const _ps = opts.parentSpan
  // eslint-disable-next-line no-constant-condition
  if (opts.querySource === 'auto_mode') {
    logForDebugging(
      `[sideQuery] auto_mode parentSpan=${_ps ? `id=${(_ps as unknown as Record<string, unknown>).id ?? 'present'}` : 'null/undefined'} querySource=${opts.querySource}`,
    )
  }
  // When parentSpan is provided, create a child span nested under the
  // main agent trace. For auto_mode queries, we must always nest under
  // a parent span — never create a standalone root trace (agent type),
  // as auto_mode observations should appear as spans within the parent.
  // For other query sources without a parent, create a standalone trace.
  const langfuseTrace = _ps
    ? createChildSpan(_ps, {
        name: traceName,
        sessionId: getSessionId(),
        model: normalizedModel,
        provider,
        querySource: opts.querySource,
      })
    : opts.querySource === 'auto_mode'
      ? null
      : createTrace({
          sessionId: getSessionId(),
          model: normalizedModel,
          provider,
          name: traceName,
          querySource: opts.querySource,
        })

  const inferenceGeo = getExtraBodyInferenceGeo()
  const createParams = {
    model: normalizedModel,
    max_tokens,
    system: systemBlocks,
    messages,
    ...(tools && { tools }),
    ...(tool_choice && { tool_choice }),
    ...(useStructuredOutputs &&
      output_format && { output_config: { format: output_format } }),
    ...(temperature !== undefined && { temperature }),
    ...(stop_sequences && { stop_sequences }),
    ...(thinkingConfig && { thinking: thinkingConfig }),
    ...(betas.length > 0 && { betas }),
    ...(inferenceGeo ? { inference_geo: inferenceGeo } : {}),
    metadata: getAPIMetadata(),
  }

  const doCreate = (c: Anthropic): Promise<BetaMessage> =>
    c.beta.messages.create(createParams, {
      signal,
      ...(timeout !== undefined && { timeout }),
    }) as Promise<BetaMessage>

  let response: BetaMessage
  try {
    response = await doCreate(client)
  } catch (error) {
    // densable 2.1.216 sideQuery catch:
    // APIError 401 | token-revoked + accessTokenSnapshot + !aborted
    //   → handleOAuth401Error (fog/_B) → rebuild client → single retry
    //   → tengu_oauth_401_sidequery_recovered + T9r clear fail timer
    const isAuthFailure =
      error instanceof APIError &&
      (error.status === 401 || isOAuthTokenRevokedError(error))
    if (!isAuthFailure || !accessTokenSnapshot || signal?.aborted) {
      endTrace(
        langfuseTrace,
        { error: errorMessage(error) },
        opts.optional ? 'interrupted' : 'error',
      )
      throw error
    }

    let recovered = false
    try {
      recovered = await handleOAuth401Error(accessTokenSnapshot)
    } catch (refreshErr) {
      logForDebugging(
        `sideQuery: OAuth refresh after ${error.status} failed: ${errorMessage(refreshErr)}`,
        { level: 'error' },
      )
    }
    if (!recovered || signal?.aborted) {
      endTrace(
        langfuseTrace,
        { error: errorMessage(error) },
        opts.optional ? 'interrupted' : 'error',
      )
      throw error
    }

    try {
      client = await buildClient()
      response = await doCreate(client)
      logEvent('tengu_oauth_401_sidequery_recovered', {
        querySource:
          opts.querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        httpStatus: error.status,
      })
      // densable T9r — clear remote auth fail-exit clock after successful recover
      clearRemoteAuthFailExitTimer()
    } catch (retryError) {
      endTrace(
        langfuseTrace,
        { error: errorMessage(retryError) },
        opts.optional ? 'interrupted' : 'error',
      )
      throw retryError
    }
  }

  const requestId =
    (response as { _request_id?: string | null })._request_id ?? undefined
  const now = Date.now()
  const lastCompletion = getLastApiCompletionTimestamp()
  logEvent('tengu_api_success', {
    requestId:
      requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    querySource:
      opts.querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    model:
      normalizedModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
    cachedInputTokens: response.usage.cache_read_input_tokens ?? 0,
    uncachedInputTokens: response.usage.cache_creation_input_tokens ?? 0,
    durationMsIncludingRetries: now - start,
    timeSinceLastApiCallMs:
      lastCompletion !== null ? now - lastCompletion : undefined,
  })
  setLastApiCompletionTimestamp(now)

  // Official 2.1.349 (#397): emit OTel `api_request` for side queries
  // (billed auto-mode checks, background requests, startup checks).
  void import('../services/api/logging.js')
    .then(({ emitOTelApiRequestEvent, formatApiRequestStatus }) =>
      import('./modelCost.js').then(({ calculateUSDCost }) => {
        const costUSD = calculateUSDCost(normalizedModel, response.usage)
        emitOTelApiRequestEvent({
          model: normalizedModel,
          usage: response.usage,
          costUSD,
          durationMs: Math.max(0, now - start),
          requestId: requestId ?? null,
          querySource: opts.querySource,
          betas,
          requestStatus: formatApiRequestStatus({
            stopReason: response.stop_reason,
          }),
        })
      }),
    )
    .catch(() => {})

  // Record LLM observation in Langfuse (no-op if not configured).
  // Wrap SDK types into the internal message format expected by converters.
  const wrappedInput = messages.map(m => ({
    type: m.role === 'assistant' ? ('assistant' as const) : ('user' as const),
    message: { role: m.role, content: m.content },
  })) as unknown as Parameters<typeof convertMessagesToLangfuse>[0]
  const wrappedOutput = [
    {
      type: 'assistant' as const,
      message: { role: 'assistant' as const, content: response.content },
    },
  ] as unknown as Parameters<typeof convertOutputToLangfuse>[0]
  recordLLMObservation(langfuseTrace, {
    model: normalizedModel,
    provider,
    input: convertMessagesToLangfuse(
      wrappedInput,
      systemBlocks.length > 0 ? systemBlocks.map(b => b.text) : undefined,
    ),
    output: convertOutputToLangfuse(wrappedOutput),
    usage: {
      input_tokens: response.usage.input_tokens,
      output_tokens: response.usage.output_tokens,
      cache_creation_input_tokens:
        response.usage.cache_creation_input_tokens ?? undefined,
      cache_read_input_tokens:
        response.usage.cache_read_input_tokens ?? undefined,
    },
    startTime: new Date(start),
    endTime: new Date(),
    ...(tools && { tools: convertToolsToLangfuse(tools as unknown[]) }),
    ...(thinkingConfig &&
      thinkingConfig.type !== 'disabled' && {
        thinking: {
          type: thinkingConfig.type,
          ...(thinkingConfig.type === 'enabled' && {
            budgetTokens: thinkingConfig.budget_tokens,
          }),
        },
      }),
  })
  endTrace(langfuseTrace)

  return response
}

/**
 * Collect Anthropic stream events from the ChatGPT Responses adapter into a
 * single BetaMessage for side-query callers (classifiers, explainers, etc.).
 */
async function collectAnthropicStreamToBetaMessage(
  stream: AsyncIterable<BetaRawMessageStreamEvent>,
  fallbackModel: string,
): Promise<BetaMessage> {
  let messageId = `msg_side_${Date.now()}`
  let model = fallbackModel
  let stopReason: BetaMessage['stop_reason'] = 'end_turn'
  let usage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  }
  const contentBlocks: Record<number, Record<string, unknown>> = {}

  for await (const event of stream) {
    switch (event.type) {
      case 'message_start': {
        messageId = event.message.id
        model = event.message.model || model
        if (event.message.usage) {
          usage = {
            input_tokens: event.message.usage.input_tokens ?? 0,
            output_tokens: event.message.usage.output_tokens ?? 0,
            cache_creation_input_tokens:
              event.message.usage.cache_creation_input_tokens ?? 0,
            cache_read_input_tokens:
              event.message.usage.cache_read_input_tokens ?? 0,
          }
        }
        break
      }
      case 'content_block_start': {
        const cb = event.content_block as unknown as Record<string, unknown>
        if (cb.type === 'tool_use') {
          contentBlocks[event.index] = { ...cb, input: '' }
        } else if (cb.type === 'text') {
          contentBlocks[event.index] = { ...cb, text: '' }
        } else if (cb.type === 'thinking') {
          contentBlocks[event.index] = {
            ...cb,
            thinking: '',
            signature: '',
          }
        } else {
          contentBlocks[event.index] = { ...cb }
        }
        break
      }
      case 'content_block_delta': {
        const block = contentBlocks[event.index]
        if (!block) break
        const delta = event.delta as {
          type: string
          text?: string
          partial_json?: string
          thinking?: string
          signature?: string
        }
        if (delta.type === 'text_delta') {
          block.text = String(block.text ?? '') + String(delta.text ?? '')
        } else if (delta.type === 'input_json_delta') {
          block.input =
            String(block.input ?? '') + String(delta.partial_json ?? '')
        } else if (delta.type === 'thinking_delta') {
          block.thinking =
            String(block.thinking ?? '') + String(delta.thinking ?? '')
        } else if (delta.type === 'signature_delta') {
          block.signature = delta.signature
        }
        break
      }
      case 'message_delta': {
        const delta = event.delta as {
          stop_reason?: BetaMessage['stop_reason']
        }
        if (delta.stop_reason != null) {
          stopReason = delta.stop_reason
        }
        const deltaUsage = (
          event as {
            usage?: {
              input_tokens?: number
              output_tokens?: number
              cache_creation_input_tokens?: number
              cache_read_input_tokens?: number
            }
          }
        ).usage
        if (deltaUsage) {
          if (typeof deltaUsage.input_tokens === 'number') {
            usage.input_tokens = deltaUsage.input_tokens
          }
          if (typeof deltaUsage.output_tokens === 'number') {
            usage.output_tokens = deltaUsage.output_tokens
          }
          if (
            typeof deltaUsage.cache_creation_input_tokens === 'number' &&
            deltaUsage.cache_creation_input_tokens > 0
          ) {
            usage.cache_creation_input_tokens =
              deltaUsage.cache_creation_input_tokens
          }
          if (
            typeof deltaUsage.cache_read_input_tokens === 'number' &&
            deltaUsage.cache_read_input_tokens > 0
          ) {
            usage.cache_read_input_tokens = deltaUsage.cache_read_input_tokens
          }
        }
        break
      }
      default:
        break
    }
  }

  const content = Object.keys(contentBlocks)
    .map(Number)
    .sort((a, b) => a - b)
    .map(index => {
      const block = contentBlocks[index]!
      if (block.type === 'tool_use') {
        const rawInput = block.input
        let parsed: unknown = {}
        if (typeof rawInput === 'string' && rawInput.length > 0) {
          try {
            parsed = JSON.parse(rawInput)
          } catch {
            parsed = {}
          }
        } else if (rawInput && typeof rawInput === 'object') {
          parsed = rawInput
        }
        return {
          type: 'tool_use' as const,
          id: String(block.id ?? `toolu_${index}`),
          name: String(block.name ?? ''),
          input: parsed,
        }
      }
      if (block.type === 'thinking') {
        return {
          type: 'thinking' as const,
          thinking: String(block.thinking ?? ''),
          signature: String(block.signature ?? ''),
        }
      }
      return {
        type: 'text' as const,
        text: String(block.text ?? ''),
      }
    })

  // Forced tool_choice classifiers care about tool_use blocks, not stop_reason
  // from the Responses adapter (which often reports end_turn even with tools).
  if (content.some(b => b.type === 'tool_use') && stopReason === 'end_turn') {
    stopReason = 'tool_use'
  }

  return {
    id: messageId,
    type: 'message',
    role: 'assistant',
    content: content as BetaMessage['content'],
    model,
    stop_reason: stopReason,
    stop_sequence: null,
    usage,
  } as BetaMessage
}

/**
 * ChatGPT OAuth side query via the Codex Responses API.
 *
 * Must not use getOpenAIClient() — that path only reads OPENAI_API_KEY and
 * yields 401 under OPENAI_AUTH_MODE=chatgpt (no API key configured).
 */
async function sideQueryViaChatGPTResponses(
  opts: SideQueryOptions,
  openaiModel: string,
  openaiMessages: Array<{
    role: 'system' | 'user' | 'assistant'
    content: string
  }>,
  openaiTools: unknown[] | undefined,
  openaiToolChoice: unknown,
): Promise<BetaMessage> {
  const start = Date.now()
  const request = buildResponsesRequest({
    model: openaiModel,
    messages: openaiMessages,
    tools: openaiTools ?? [],
    toolChoice: openaiToolChoice,
  })

  const rawStream = await createChatGPTResponsesStream({
    request,
    signal: opts.signal ?? new AbortController().signal,
  })
  const adapted = adaptResponsesStreamToAnthropic(rawStream, openaiModel)
  const betaMessage = await collectAnthropicStreamToBetaMessage(
    adapted,
    openaiModel,
  )

  const now = Date.now()
  const lastCompletion = getLastApiCompletionTimestamp()
  logEvent('tengu_api_success', {
    requestId:
      betaMessage.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    querySource:
      opts.querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    model:
      openaiModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    inputTokens: betaMessage.usage.input_tokens,
    outputTokens: betaMessage.usage.output_tokens,
    cachedInputTokens: betaMessage.usage.cache_read_input_tokens ?? 0,
    uncachedInputTokens: betaMessage.usage.input_tokens,
    durationMsIncludingRetries: now - start,
    timeSinceLastApiCallMs:
      lastCompletion !== null ? now - lastCompletion : undefined,
  })
  setLastApiCompletionTimestamp(now)

  // Official 2.1.349 (#397): emit OTel `api_request` for side queries
  // (billed auto-mode checks, background requests, startup checks).
  void import('../services/api/logging.js')
    .then(({ emitOTelApiRequestEvent, formatApiRequestStatus }) =>
      import('./modelCost.js').then(({ calculateUSDCost }) => {
        const costUSD = calculateUSDCost(openaiModel, betaMessage.usage)
        emitOTelApiRequestEvent({
          model: openaiModel,
          usage: betaMessage.usage,
          costUSD,
          durationMs: Math.max(0, now - start),
          requestId: betaMessage.id,
          querySource: opts.querySource,
          requestStatus: formatApiRequestStatus({
            stopReason: betaMessage.stop_reason,
          }),
        })
      }),
    )
    .catch(() => {})

  return betaMessage
}

/**
 * OpenAI-compatible side query for OpenAI and Grok providers.
 * Both use the OpenAI SDK with different base URLs.
 *
 * Converts Anthropic-format params to OpenAI Chat Completions, sends a
 * non-streaming request, and wraps the response back into a BetaMessage
 * shape so callers remain provider-agnostic.
 *
 * When OPENAI_AUTH_MODE=chatgpt, OpenAI side queries use the ChatGPT OAuth
 * Responses API path (same auth/transport as the main loop) instead of the
 * API-key Chat Completions client.
 *
 * Supports tools and tool_choice for structured output (e.g. yoloClassifier,
 * permissionExplainer).
 */
async function sideQueryViaOpenAICompatible(
  opts: SideQueryOptions,
): Promise<BetaMessage> {
  const {
    model,
    system,
    messages,
    tools,
    tool_choice,
    max_tokens = 1024,
    temperature,
    signal,
  } = opts

  const provider = getAPIProvider()
  const normalizedModel = normalizeModelStringForAPI(model)

  // Resolve model name per provider
  const openaiModel =
    provider === 'grok'
      ? resolveGrokModel(normalizedModel)
      : resolveOpenAIModel(normalizedModel)

  // Build system prompt text
  const systemText = extractSystemText(system)

  // Build OpenAI messages: system first, then user/assistant
  const openaiMessages: Array<{
    role: 'system' | 'user' | 'assistant'
    content: string
  }> = []
  if (systemText) {
    openaiMessages.push({ role: 'system', content: systemText })
  }
  openaiMessages.push(...messageParamsToOpenAIRoleContent(messages))

  // Convert tools and tool_choice if provided
  const openaiTools =
    tools && tools.length > 0
      ? anthropicToolsToOpenAI(tools as BetaToolUnion[])
      : undefined
  const openaiToolChoice = tool_choice
    ? anthropicToolChoiceToOpenAI(tool_choice)
    : undefined

  // ChatGPT subscription auth: use Responses API + OAuth, never empty API key.
  if (provider === 'openai' && isChatGPTAuthEnabled()) {
    return sideQueryViaChatGPTResponses(
      opts,
      openaiModel,
      openaiMessages,
      openaiTools,
      openaiToolChoice,
    )
  }

  // API-key / OpenAI-compatible / Grok: Chat Completions
  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
  const client: import('openai').default =
    provider === 'grok'
      ? getGrokClient({ maxRetries: opts.maxRetries ?? 2 })
      : getOpenAIClient({ maxRetries: opts.maxRetries ?? 2 })

  const start = Date.now()

  const requestParams: Record<string, unknown> = {
    model: openaiModel,
    messages: openaiMessages,
    max_tokens,
  }
  if (temperature !== undefined) requestParams.temperature = temperature
  if (openaiTools && openaiTools.length > 0) {
    requestParams.tools = openaiTools
    if (openaiToolChoice) requestParams.tool_choice = openaiToolChoice
  }

  const response = await client.chat.completions.create(
    requestParams as unknown as import('openai/resources/chat/completions/completions.mjs').ChatCompletionCreateParamsNonStreaming,
    { signal },
  )

  const choice = response.choices[0]
  const message = choice?.message

  // Build content blocks for BetaMessage
  const contentBlocks: Array<
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: unknown }
  > = []

  if (message?.content) {
    contentBlocks.push({ type: 'text', text: message.content })
  }

  if (message?.tool_calls) {
    for (const tc of message.tool_calls) {
      // ChatCompletionMessageToolCall is a union — only function-type has .function
      if (tc.type === 'function' && 'function' in tc) {
        const fn = (tc as { function: { name: string; arguments: string } })
          .function
        contentBlocks.push({
          type: 'tool_use',
          id: tc.id ?? `toolu_${Date.now()}`,
          name: fn.name,
          input: JSON.parse(fn.arguments || '{}'),
        })
      }
    }
  }

  const now = Date.now()
  const requestId = response.id
  const lastCompletion = getLastApiCompletionTimestamp()
  logEvent('tengu_api_success', {
    requestId:
      requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    querySource:
      opts.querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    model:
      openaiModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    inputTokens: response.usage?.prompt_tokens ?? 0,
    outputTokens: response.usage?.completion_tokens ?? 0,
    cachedInputTokens: 0,
    uncachedInputTokens: response.usage?.prompt_tokens ?? 0,
    durationMsIncludingRetries: now - start,
    timeSinceLastApiCallMs:
      lastCompletion !== null ? now - lastCompletion : undefined,
  })
  setLastApiCompletionTimestamp(now)

  const stopReason =
    choice?.finish_reason === 'tool_calls'
      ? 'tool_use'
      : choice?.finish_reason === 'length'
        ? 'max_tokens'
        : 'end_turn'

  // Official 2.1.349 (#397): emit OTel `api_request` for OpenAI-compatible side queries.
  const openaiUsage = {
    input_tokens: response.usage?.prompt_tokens ?? 0,
    output_tokens: response.usage?.completion_tokens ?? 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_creation: null,
    inference_geo: null,
    iterations: null,
    server_tool_use: null,
    service_tier: null,
    speed: null,
  }
  void import('../services/api/logging.js')
    .then(({ emitOTelApiRequestEvent, formatApiRequestStatus }) =>
      import('./modelCost.js').then(({ calculateUSDCost }) => {
        const costUSD = calculateUSDCost(openaiModel, openaiUsage)
        emitOTelApiRequestEvent({
          model: openaiModel,
          usage: openaiUsage,
          costUSD,
          durationMs: Math.max(0, now - start),
          requestId: requestId ?? null,
          querySource: opts.querySource,
          requestStatus: formatApiRequestStatus({ stopReason }),
        })
      }),
    )
    .catch(() => {})

  return {
    id: response.id,
    type: 'message',
    role: 'assistant',
    content: contentBlocks as BetaMessage['content'],
    model: openaiModel,
    stop_reason: stopReason as BetaMessage['stop_reason'],
    stop_sequence: null,
    usage: {
      input_tokens: response.usage?.prompt_tokens ?? 0,
      output_tokens: response.usage?.completion_tokens ?? 0,
    },
  } as BetaMessage
}

/**
 * Gemini side query. Converts Anthropic-format params to Gemini
 * generateContent format, sends a non-streaming request via fetch,
 * and wraps the response back into a BetaMessage shape.
 */
async function sideQueryViaGemini(
  opts: SideQueryOptions,
): Promise<BetaMessage> {
  const {
    model,
    system,
    messages,
    tools,
    tool_choice,
    max_tokens = 1024,
    temperature,
    signal,
  } = opts

  const normalizedModel = normalizeModelStringForAPI(model)
  const geminiModel = resolveGeminiModel(normalizedModel)

  // Build Gemini contents from Anthropic MessageParam[]
  const contents: Array<{
    role: 'user' | 'model'
    parts: Array<{ text: string }>
  }> = []
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue
    const text =
      typeof m.content === 'string'
        ? m.content
        : Array.isArray(m.content)
          ? m.content
              .filter(
                (b): b is { type: 'text'; text: string } => b.type === 'text',
              )
              .map(b => b.text)
              .join('\n')
          : ''
    if (text) {
      contents.push({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text }],
      })
    }
  }

  // Build system instruction
  const systemText = extractSystemText(system)
  const systemInstruction = systemText
    ? { parts: [{ text: systemText }] }
    : undefined

  // Convert tools and tool_choice
  const geminiTools =
    tools && tools.length > 0
      ? anthropicToolsToGemini(tools as BetaToolUnion[])
      : undefined
  const geminiToolConfig = tool_choice
    ? anthropicToolChoiceToGemini(tool_choice)
    : undefined

  const baseUrl = (
    process.env.GEMINI_BASE_URL ||
    'https://generativelanguage.googleapis.com/v1beta'
  ).replace(/\/+$/, '')
  const modelPath = geminiModel.startsWith('models/')
    ? geminiModel
    : `models/${geminiModel}`
  const url = `${baseUrl}/${modelPath}:generateContent`

  const body: Record<string, unknown> = {
    contents,
    ...(systemInstruction && { systemInstruction }),
    ...(geminiTools && geminiTools.length > 0 && { tools: geminiTools }),
    ...(geminiToolConfig && {
      toolConfig: { functionCallingConfig: geminiToolConfig },
    }),
    ...(temperature !== undefined && {
      generationConfig: { temperature },
    }),
    ...(max_tokens !== undefined && {
      generationConfig: {
        ...(temperature !== undefined && { temperature }),
        maxOutputTokens: max_tokens,
      },
    }),
  }

  // Merge generationConfig if both temperature and max_tokens are set
  if (temperature !== undefined && max_tokens !== undefined) {
    body.generationConfig = { temperature, maxOutputTokens: max_tokens }
  }

  const start = Date.now()

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': process.env.GEMINI_API_KEY || '',
    },
    body: JSON.stringify(body),
    signal,
  })

  if (!res.ok) {
    const errorBody = await res.text()
    throw new Error(
      `Gemini API request failed (${res.status} ${res.statusText}): ${errorBody || 'empty response body'}`,
    )
  }

  const geminiResponse = (await res.json()) as {
    candidates?: Array<{
      content?: {
        role?: string
        parts?: Array<{
          text?: string
          functionCall?: { name?: string; args?: Record<string, unknown> }
        }>
      }
      finishReason?: string
    }>
    usageMetadata?: {
      promptTokenCount?: number
      candidatesTokenCount?: number
      totalTokenCount?: number
    }
    id?: string
  }

  // Build content blocks from Gemini response
  const contentBlocks: Array<
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: unknown }
  > = []

  const candidate = geminiResponse.candidates?.[0]
  const parts = candidate?.content?.parts
  if (parts) {
    for (const part of parts) {
      if (part.text) {
        contentBlocks.push({ type: 'text', text: part.text })
      }
      if (part.functionCall) {
        contentBlocks.push({
          type: 'tool_use',
          id: `toolu_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          name: part.functionCall.name ?? '',
          input: part.functionCall.args ?? {},
        })
      }
    }
  }

  const now = Date.now()
  const lastCompletion = getLastApiCompletionTimestamp()
  logEvent('tengu_api_success', {
    requestId: (geminiResponse.id ??
      '') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    querySource:
      opts.querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    model:
      geminiModel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    inputTokens: geminiResponse.usageMetadata?.promptTokenCount ?? 0,
    outputTokens: geminiResponse.usageMetadata?.candidatesTokenCount ?? 0,
    cachedInputTokens: 0,
    uncachedInputTokens: geminiResponse.usageMetadata?.promptTokenCount ?? 0,
    durationMsIncludingRetries: now - start,
    timeSinceLastApiCallMs:
      lastCompletion !== null ? now - lastCompletion : undefined,
  })
  setLastApiCompletionTimestamp(now)

  const stopReason =
    candidate?.finishReason === 'STOP'
      ? 'end_turn'
      : candidate?.finishReason === 'MAX_TOKENS'
        ? 'max_tokens'
        : 'end_turn'

  // Official 2.1.349 (#397): emit OTel `api_request` for Gemini side queries.
  const geminiUsage = {
    input_tokens: geminiResponse.usageMetadata?.promptTokenCount ?? 0,
    output_tokens: geminiResponse.usageMetadata?.candidatesTokenCount ?? 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_creation: null,
    inference_geo: null,
    iterations: null,
    server_tool_use: null,
    service_tier: null,
    speed: null,
  }
  void import('../services/api/logging.js')
    .then(({ emitOTelApiRequestEvent, formatApiRequestStatus }) =>
      import('./modelCost.js').then(({ calculateUSDCost }) => {
        const costUSD = calculateUSDCost(geminiModel, geminiUsage)
        emitOTelApiRequestEvent({
          model: geminiModel,
          usage: geminiUsage,
          costUSD,
          durationMs: Math.max(0, now - start),
          requestId: geminiResponse.id ?? null,
          querySource: opts.querySource,
          requestStatus: formatApiRequestStatus({ stopReason }),
        })
      }),
    )
    .catch(() => {})

  return {
    id: geminiResponse.id ?? `gemini_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content: contentBlocks as BetaMessage['content'],
    model: geminiModel,
    stop_reason: stopReason as BetaMessage['stop_reason'],
    stop_sequence: null,
    usage: {
      input_tokens: geminiResponse.usageMetadata?.promptTokenCount ?? 0,
      output_tokens: geminiResponse.usageMetadata?.candidatesTokenCount ?? 0,
    },
  } as BetaMessage
}

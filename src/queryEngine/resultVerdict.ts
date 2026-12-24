import type { NonNullableUsage } from '@ant/model-provider'
import { randomUUID } from 'crypto'
import last from 'lodash-es/last.js'
import {
  getAutoModeUnavailableStopNotice,
  getSessionId,
  setAutoModeUnavailableStopNotice,
} from 'src/bootstrap/state.js'
import type { SDKMessage } from 'src/entrypoints/agentSdkTypes.js'
import stripAnsi from 'strip-ansi'
import {
  getModelUsage,
  getTotalAPIDuration,
  getTotalCost,
} from '../cost-tracker.js'
import type { HostTurnReturn } from '../engine/hostEngine.js'
import { logEvent } from '../services/analytics/index.js'
import type { Message } from '../types/message.js'
import type { HookDeferredToolAttachment } from '../utils/attachments.js'
import { getFastModeState } from '../utils/fastMode.js'
import { getInMemoryErrors } from '../utils/log.js'
import { SYNTHETIC_MESSAGES } from '../utils/messages.js'
import { isResultSuccessful } from '../utils/queryHelpers.js'
import {
  flushSessionStorage,
  recordTranscript,
} from '../utils/sessionStorage.js'
import type { PartialStreamRetractionCloser } from './partialStreamRetraction.js'
import type { QueryEngineTurnState } from './types.js'

type QueryResultVerdictInput = {
  result: Message | undefined
  lastStopReason: string | null
  terminalReason?: string
  deferredThisTurn: boolean
  maxTurnsReached?: { turnCount: number; maxTurns: number }
  isApiErrorLatched: boolean
  apiErrorStatus: number | null
  apiErrorCode?: string
  apiErrorType?: string
  apiErrorOrigin?: string
  apiErrorCategory?: string
  apiErrorText: string
  lastTurnAssistantText: string
  structuredOutput: unknown
  refusalDroppedStructuredOutput: boolean
  /** Official 2.1.354 (#24): true when --json-schema / structured output is required. */
  hasJsonSchema?: boolean
  stoppedByPermissionCheck: boolean
  permissionStopMessage?: string
}

/**
 * Official 2.1.354 (#24): true when the API stopped a reply due to a content
 * filter / safeguards refusal (`refusal` or `content_filter`).
 */
export function isContentFilterStopReason(
  stopReason: string | null | undefined,
): boolean {
  return stopReason === 'refusal' || stopReason === 'content_filter'
}

/**
 * Official 2.1.354 (#24): true when an assistant message was stopped by the
 * content filter (`stop_reason` or `error` is `'refusal'` or `'content_filter'`).
 */
export function isContentFilterAssistantMessage(
  message: Message | undefined,
): boolean {
  if (!message || message.type !== 'assistant') return false
  const raw = message as Message & {
    error?: unknown
    message?: { stop_reason?: string | null }
  }
  return (
    isContentFilterStopReason(raw.message?.stop_reason) ||
    raw.error === 'refusal' ||
    raw.error === 'content_filter'
  )
}

type QueryResultVerdict =
  | {
      subtype: 'error_max_budget_usd'
      isError: true
    }
  | {
      subtype: 'error_max_turns'
      isError: true
      turnCount: number
      maxTurns: number
    }
  | {
      subtype: 'error_during_execution'
      isError: true
      stoppedByPermissionCheck: boolean
      permissionStopMessage?: string
    }
  | {
      subtype: 'success'
      isError: boolean
      resultText: string
      structuredOutput: unknown
      apiErrorStatus: number | null
      apiErrorCode?: string
      apiErrorType?: string
      apiErrorOrigin?: string
      apiError?: string
    }

/**
 * Official 2.1.328 `HGt` (`chunk@306199530.js @83000-84400`, `sdkResultVerdict: true`):
 * Compute the terminal SDK result envelope classification.
 *
 * Critically, assistant turns with `isApiErrorMessage: true` (401/429/413/500/PTL/
 * billing) satisfy `isResultSuccessful(result, lastStopReason)` because they carry
 * error text, so they emit `subtype: 'success'` with `is_error: true`, actual error
 * text in `result`, and `api_error_*` metadata — NEVER `error_during_execution`.
 * `error_during_execution` is reserved for `!isResultSuccessful(...)`, uncaught
 * throws, or permission/auto-mode-no-verdict stops (`#1492`).
 */
export function resolveQueryEngineResultVerdict(
  input: QueryResultVerdictInput,
): QueryResultVerdict {
  if (input.terminalReason === 'budget_exhausted') {
    return { subtype: 'error_max_budget_usd', isError: true }
  }
  if (!input.deferredThisTurn && input.maxTurnsReached !== undefined) {
    return {
      subtype: 'error_max_turns',
      isError: true,
      turnCount: input.maxTurnsReached.turnCount,
      maxTurns: input.maxTurnsReached.maxTurns,
    }
  }
  if (
    input.stoppedByPermissionCheck &&
    input.permissionStopMessage !== undefined
  ) {
    return {
      subtype: 'error_during_execution',
      isError: true,
      stoppedByPermissionCheck: true,
      permissionStopMessage: input.permissionStopMessage,
    }
  }
  if (
    !input.deferredThisTurn &&
    !isResultSuccessful(input.result, input.lastStopReason)
  ) {
    return {
      subtype: 'error_during_execution',
      isError: true,
      stoppedByPermissionCheck: input.stoppedByPermissionCheck,
    }
  }
  const isApiError =
    input.isApiErrorLatched ||
    (input.result?.type === 'assistant' &&
      Boolean(input.result.isApiErrorMessage))
  const contentFilteredForSchema =
    Boolean(input.hasJsonSchema) &&
    (isContentFilterStopReason(input.lastStopReason) ||
      isContentFilterAssistantMessage(input.result))
  const effectiveRefusalDropped =
    input.refusalDroppedStructuredOutput || contentFilteredForSchema
  const effectiveStructuredOutput = effectiveRefusalDropped
    ? undefined
    : input.structuredOutput
  let textResult = isApiError ? input.apiErrorText : input.lastTurnAssistantText
  if (!textResult && input.result?.type === 'assistant') {
    const lastContent = last(
      input.result.message!
        .content as import('@anthropic-ai/sdk/resources/beta/messages/messages.js').BetaContentBlock[],
    )
    if (
      lastContent?.type === 'text' &&
      !SYNTHETIC_MESSAGES.has(lastContent.text)
    ) {
      textResult = stripAnsi(lastContent.text)
    }
  }
  if (textResult === '' && effectiveStructuredOutput !== undefined) {
    textResult = JSON.stringify(effectiveStructuredOutput)
  }
  return {
    subtype: 'success',
    isError: isApiError || effectiveRefusalDropped,
    resultText: input.deferredThisTurn ? '' : textResult,
    structuredOutput: effectiveStructuredOutput,
    apiErrorStatus: input.apiErrorStatus,
    ...(input.apiErrorCode !== undefined
      ? { apiErrorCode: input.apiErrorCode }
      : {}),
    ...(input.apiErrorType !== undefined
      ? { apiErrorType: input.apiErrorType }
      : {}),
    ...(input.apiErrorOrigin !== undefined
      ? { apiErrorOrigin: input.apiErrorOrigin }
      : {}),
    ...(isApiError && input.apiErrorCategory !== undefined
      ? { apiError: input.apiErrorCategory }
      : {}),
  }
}

export async function* emitTurnTerminalResult(params: {
  state: QueryEngineTurnState
  messages: Message[]
  turnAbortController: AbortController
  partialStreamCloser: PartialStreamRetractionCloser
  currentMessageUsage: NonNullableUsage
  drainPendingPermissionDeniedEvents: () => SDKMessage[]
  getAutoModeNoVerdictStopMessage: () => string | undefined
  persistSession: boolean
  jsonSchema: Record<string, unknown> | undefined
  maxBudgetUsd: number | undefined
  mainLoopModel: string
  initialAppStateFastMode: boolean | undefined
  startTime: number
  turnCount: number
  lastStopReason: string | null
  terminalReason: string | undefined
  maxTurnsReached: { turnCount: number; maxTurns: number } | undefined
  deferredThisTurn: HookDeferredToolAttachment | undefined
  survivingStructuredOutputs: ReadonlyArray<{
    toolUseID?: string
    attachmentUuid: string
  }>
  tombstonedStructuredOutputCalls: number
  structuredOutputFromTool: unknown
  isApiErrorLatched: boolean
  apiErrorStatus: number | null
  apiErrorCode: string | undefined
  apiErrorType: string | undefined
  apiErrorOrigin: string | undefined
  apiErrorCategory: string | undefined
  apiErrorText: string
  lastTurnAssistantText: string
  errorLogWatermark: ReturnType<typeof getInMemoryErrors>[number] | undefined
}): AsyncGenerator<SDKMessage, HostTurnReturn, unknown> {
  const {
    state,
    messages,
    turnAbortController,
    partialStreamCloser,
    currentMessageUsage,
    drainPendingPermissionDeniedEvents,
    getAutoModeNoVerdictStopMessage,
    persistSession,
    jsonSchema,
    maxBudgetUsd,
    mainLoopModel,
    initialAppStateFastMode,
    startTime,
    turnCount,
    lastStopReason,
    terminalReason,
    maxTurnsReached,
    deferredThisTurn,
    survivingStructuredOutputs,
    tombstonedStructuredOutputCalls,
    structuredOutputFromTool,
    isApiErrorLatched,
    apiErrorStatus,
    apiErrorCode,
    apiErrorType,
    apiErrorOrigin,
    apiErrorCategory,
    apiErrorText,
    lastTurnAssistantText,
    errorLogWatermark,
  } = params

  // Stop hooks yield progress/attachment messages AFTER the assistant
  // response (via yield* handleStopHooks in query.ts). Since #23537 pushes
  // those to `messages` inline, last(messages) can be a progress/attachment
  // instead of the assistant — which makes textResult extraction below
  // return '' and -p mode emit a blank line. Allowlist to assistant|user:
  // isResultSuccessful handles both (user with all tool_result blocks is a
  // valid successful terminal state).
  const result = messages.findLast(
    m => m.type === 'assistant' || m.type === 'user',
  )
  // Capture for the error_during_execution diagnostic — isResultSuccessful
  // is a type predicate (message is Message), so inside the false branch
  // `result` narrows to never and these accesses don't typecheck.
  const edeResultType = result?.type ?? 'undefined'
  const edeLastContentType =
    result?.type === 'assistant'
      ? (last(
          result.message!
            .content as import('@anthropic-ai/sdk/resources/beta/messages/messages.js').BetaContentBlock[],
        )?.type ?? 'none')
      : 'n/a'

  // Official 2.1.323 #2145 & 2.1.328: close any open partial stream blocks
  // BEFORE flushing transcript writes (including on max_turns_reached and
  // maxBudgetUsd) so streamed replies never drop text from the middle.
  for (const ev of partialStreamCloser.closeAtTurnEnd(currentMessageUsage)) {
    yield ev as unknown as SDKMessage
  }

  for (const deniedEv of drainPendingPermissionDeniedEvents()) {
    yield deniedEv
  }

  // Flush buffered transcript writes before yielding result.
  // The desktop app kills the CLI process immediately after receiving the
  // result message, so any unflushed writes would be lost.
  if (persistSession) {
    await recordTranscript(state.mutableMessages)
    await flushSessionStorage()
  }

  const autoModeStopNotice = getAutoModeUnavailableStopNotice()
  if (autoModeStopNotice !== undefined) {
    setAutoModeUnavailableStopNotice(undefined)
    yield {
      type: 'system',
      subtype: 'informational',
      content: autoModeStopNotice,
      level: 'warning',
      session_id: getSessionId(),
      uuid: randomUUID(),
    } as unknown as SDKMessage
  }

  if (
    jsonSchema !== undefined &&
    terminalReason !== 'budget_exhausted' &&
    maxTurnsReached === undefined &&
    isResultSuccessful(result, lastStopReason) &&
    !deferredThisTurn &&
    survivingStructuredOutputs.length === 0 &&
    tombstonedStructuredOutputCalls > 0
  ) {
    logEvent('tengu_structured_output_retraction_exhausted', {
      tombstoned_calls: tombstonedStructuredOutputCalls,
      num_turns: turnCount,
    })
    yield {
      type: 'result',
      subtype: 'error_max_structured_output_retries',
      duration_ms: Date.now() - startTime,
      duration_api_ms: getTotalAPIDuration(),
      is_error: true,
      num_turns: turnCount,
      stop_reason: lastStopReason,
      terminal_reason: 'structured_output_retry_exhausted',
      session_id: getSessionId(),
      total_cost_usd: getTotalCost(),
      usage: state.totalUsage,
      modelUsage: getModelUsage(),
      permission_denials: state.permissionDenials,
      fast_mode_state: getFastModeState(mainLoopModel, initialAppStateFastMode),
      uuid: randomUUID(),
      errors: [
        'Structured output was retracted by a model fallback and no retry produced a valid result',
      ],
    }
    return { reason: 'structured_output_retry_exhausted' }
  }

  const autoModeNoVerdictStopMessage = getAutoModeNoVerdictStopMessage()
  const abortReasonObj = turnAbortController.signal.reason
  const abortReasonName =
    abortReasonObj instanceof DOMException &&
    abortReasonObj.name === 'AbortError'
      ? abortReasonObj.message
      : typeof abortReasonObj === 'string'
        ? abortReasonObj
        : undefined
  const stoppedByPermissionCheck =
    abortReasonName === 'permission-stop' ||
    autoModeNoVerdictStopMessage !== undefined
  const permissionStopMessage =
    autoModeNoVerdictStopMessage ??
    (abortReasonName === 'permission-stop' ? autoModeStopNotice : undefined)

  const contentFiltered =
    isContentFilterStopReason(lastStopReason) ||
    isContentFilterAssistantMessage(result)
  const refusalDroppedStructuredOutput =
    contentFiltered &&
    (survivingStructuredOutputs.length > 0 || jsonSchema !== undefined)
  const deferredAtEnd = deferredThisTurn

  const verdict = resolveQueryEngineResultVerdict({
    result,
    lastStopReason,
    terminalReason,
    deferredThisTurn: deferredAtEnd !== undefined,
    maxTurnsReached,
    isApiErrorLatched,
    apiErrorStatus,
    apiErrorCode,
    apiErrorType,
    apiErrorOrigin,
    apiErrorCategory,
    apiErrorText,
    lastTurnAssistantText,
    structuredOutput: structuredOutputFromTool,
    refusalDroppedStructuredOutput,
    hasJsonSchema: jsonSchema !== undefined,
    stoppedByPermissionCheck,
    permissionStopMessage,
  })

  const commonResultFields = {
    duration_ms: Date.now() - startTime,
    duration_api_ms: getTotalAPIDuration(),
    stop_reason: lastStopReason,
    ...(terminalReason !== undefined
      ? { terminal_reason: terminalReason }
      : {}),
    ...(stoppedByPermissionCheck ? { stopped_by_permission_check: true } : {}),
    session_id: getSessionId(),
    total_cost_usd: getTotalCost(),
    usage: state.totalUsage,
    modelUsage: getModelUsage(),
    permission_denials: state.permissionDenials,
    fast_mode_state: getFastModeState(mainLoopModel, initialAppStateFastMode),
    uuid: randomUUID(),
  }

  if (verdict.subtype === 'error_max_budget_usd') {
    yield {
      type: 'result',
      subtype: 'error_max_budget_usd',
      ...commonResultFields,
      is_error: true,
      num_turns: turnCount,
      terminal_reason: 'budget_exhausted',
      errors: [
        `Reached maximum budget ($${maxBudgetUsd}). Increase the limit with --max-budget-usd or start a new session.`,
      ],
    }
    return { reason: 'budget_exhausted' }
  }

  if (verdict.subtype === 'error_max_turns') {
    yield {
      type: 'result',
      subtype: 'error_max_turns',
      ...commonResultFields,
      is_error: true,
      num_turns: verdict.turnCount,
      terminal_reason: terminalReason ?? 'max_turns',
      errors: [`Reached maximum number of turns (${verdict.maxTurns})`],
    }
    return { reason: terminalReason ?? 'max_turns' }
  }

  if (verdict.subtype === 'error_during_execution') {
    const edeDiagnostic = `[ede_diagnostic] result_type=${edeResultType} last_content_type=${edeLastContentType} stop_reason=${lastStopReason}`
    const errors =
      verdict.permissionStopMessage !== undefined
        ? [edeDiagnostic, verdict.permissionStopMessage]
        : (() => {
            const all = getInMemoryErrors()
            const start = errorLogWatermark
              ? all.lastIndexOf(errorLogWatermark) + 1
              : 0
            return [edeDiagnostic, ...all.slice(start).map(_ => _.error)]
          })()
    yield {
      type: 'result',
      subtype: 'error_during_execution',
      ...commonResultFields,
      is_error: true,
      num_turns: turnCount,
      errors,
    }
    return { reason: terminalReason ?? 'api_error' }
  }

  if (refusalDroppedStructuredOutput) {
    try {
      logEvent('tengu_structured_output_refusal_dropped', {
        api_error_latched: isApiErrorLatched,
      })
    } catch {
      // ignore telemetry errors
    }
  }

  yield {
    type: 'result',
    subtype: 'success',
    ...commonResultFields,
    is_error: verdict.isError,
    num_turns: turnCount,
    result: verdict.resultText,
    stop_reason: deferredAtEnd ? 'tool_deferred' : lastStopReason,
    api_error_status: verdict.apiErrorStatus,
    ...(verdict.apiErrorCode !== undefined
      ? { api_error_code: verdict.apiErrorCode }
      : {}),
    ...(verdict.apiErrorType !== undefined
      ? { api_error_type: verdict.apiErrorType }
      : {}),
    ...(verdict.apiErrorOrigin !== undefined
      ? { api_error_origin: verdict.apiErrorOrigin }
      : {}),
    ...(verdict.apiError !== undefined ? { api_error: verdict.apiError } : {}),
    structured_output: verdict.structuredOutput,
    ...(deferredAtEnd
      ? {
          deferred_tool_use: {
            id: deferredAtEnd.toolUseID,
            name: deferredAtEnd.toolName,
            input: deferredAtEnd.toolInput,
          },
        }
      : {}),
  }
  return {
    reason: terminalReason ?? (deferredAtEnd ? 'tool_deferred' : 'completed'),
  }
}

import type { APIError } from '@anthropic-ai/sdk'
import type { BetaMessageDeltaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { EMPTY_USAGE, type NonNullableUsage } from '@ant/model-provider'
import { randomUUID } from 'crypto'
import last from 'lodash-es/last.js'
import {
  getMainLoopModelOverride,
  getPromptRenderEpoch,
  getRefusalFallbackModelLatch,
  getSessionId,
  setMainLoopModelOverride,
  setRefusalFallbackModelLatch,
} from 'src/bootstrap/state.js'
import type {
  SDKMessage,
  SDKUserMessageReplay,
} from 'src/entrypoints/agentSdkTypes.js'
import { accumulateUsage, updateUsage } from 'src/services/api/claude.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from 'src/tools/SyntheticOutputTool/SyntheticOutputTool.js'
import stripAnsi from 'strip-ansi'
import {
  getModelUsage,
  getTotalAPIDuration,
  getTotalCost,
} from '../cost-tracker.js'
import type { HostTurnReturn } from '../engine/hostEngine.js'
import { query } from '../query.js'
import {
  buildRetractedWireFields,
  RetractedWireUuidTracker,
} from '../query/queryHelpers.js'
import { logEvent } from '../services/analytics/index.js'
import { categorizeRetryableAPIError } from '../services/api/errors.js'
import type { AppState } from '../state/AppState.js'
import type {
  AssistantMessage,
  Message,
  SystemCompactBoundaryMessage,
} from '../types/message.js'
import type { HookDeferredToolAttachment } from '../utils/attachments.js'
import {
  getFastModeState,
  getFastModeUnavailableReason,
  isModelFastModeRejectedForSession,
} from '../utils/fastMode.js'
import {
  type FileHistoryState,
  fileHistoryEnabled,
  fileHistoryMakeSnapshot,
} from '../utils/fileHistory.js'
import { getInMemoryErrors } from '../utils/log.js'
import { transformCompletedAssistantMessage } from '../utils/messageDisplayTransform.js'
import { releaseQueuedAfterTurn } from '../utils/messageQueueManager.js'
import { countToolCalls, SYNTHETIC_MESSAGES } from '../utils/messages.js'
import { toSDKCompactMetadata } from '../utils/messages/mappers.js'
import { fetchSystemPromptParts } from '../utils/queryContext.js'
import { normalizeMessage } from '../utils/queryHelpers.js'
import {
  flushSessionStorage,
  recordTranscript,
  removeTranscriptMessage,
} from '../utils/sessionStorage.js'
import {
  buildStreamEventOut,
  createPartialStreamRetractionCloser,
} from './partialStreamRetraction.js'
import { emitTurnTerminalResult } from './resultVerdict.js'
import {
  composeSystemPrompt,
  leftoverIhrSdkMode,
  messageSelector,
  normalizeInformationalContent,
  shouldRetainProgressInMutableMessages,
} from './sdkHelpers.js'
import type { PreparedQueryTurn } from './turnPreparation.js'
import type { QueryEngineTurnState, SubmitMessageOptions } from './types.js'

/**
 * Drive the main `query()` stream loop for a prepared turn: snapshot file
 * history, consume and translate every `query()` event into SDK wire frames,
 * enforce USD budget and structured-output retry limits, and emit the terminal
 * SDK result envelope via `emitTurnTerminalResult`.
 */
export async function* runQueryTurnStreamLoop(
  state: QueryEngineTurnState,
  prepared: PreparedQueryTurn,
  options?: SubmitMessageOptions,
): AsyncGenerator<SDKMessage, HostTurnReturn, unknown> {
  const {
    turnAbortController,
    stickyModel,
    initialAppStateFastMode,
    mainLoopModel,
    fallbackModel,
    maxTurns,
    maxBudgetUsd,
    taskBudget,
    jsonSchema,
    replayUserMessages,
    includePartialMessages,
    replayRequestingStatus,
    persistSession,
    startTime,
    setAppState,
    getAppState,
    customPrompt,
    memoryMechanicsPrompt,
    chromeResolvedAppend,
    systemPrompt,
    userContext,
    systemContext,
    promptRenderEpoch,
    modelFacts,
    processUserInputContext,
    wrappedCanUseTool,
    getAutoModeNoVerdictStopMessage,
    drainPendingPermissionDeniedEvents,
    messagesFromUserInput,
    messages,
    messagesToAck,
  } = prepared

  if (fileHistoryEnabled() && persistSession) {
    const _sel = messageSelector()
    const _filter =
      _sel?.selectableUserMessagesFilter ?? ((_msg: unknown) => true)
    messagesFromUserInput.filter(_filter).forEach(message => {
      void fileHistoryMakeSnapshot(
        (updater: (prev: FileHistoryState) => FileHistoryState) => {
          setAppState(prev => ({
            ...prev,
            fileHistory: updater(prev.fileHistory),
          }))
        },
        message.uuid,
      )
    })
  }

  // Track current message usage (reset on each message_start)
  let currentMessageUsage: NonNullableUsage = EMPTY_USAGE
  // Official 2.1: cumulative thinking_delta.estimated_tokens per message
  let thinkingTokenEstimate = 0
  let turnCount = 1
  // densable Yo — per-ask turn id for Tth MessageDisplay hooks
  const messageDisplayTurnId = randomUUID()
  let hasAcknowledgedInitialMessages = false
  // Track structured output from StructuredOutput tool calls
  let structuredOutputFromTool: unknown
  // Track the last stop_reason from assistant messages
  let lastStopReason: string | null = null
  // Reference-based watermark so error_during_execution's errors[] is
  // turn-scoped. A length-based index breaks when the 100-entry ring buffer
  // shift()s during the turn — the index slides. If this entry is rotated
  // out, lastIndexOf returns -1 and we include everything (safe fallback).
  const errorLogWatermark = getInMemoryErrors().at(-1)
  // Snapshot count before this query for delta-based retry limiting
  const initialStructuredOutputCalls = jsonSchema
    ? countToolCalls(state.mutableMessages, SYNTHETIC_OUTPUT_TOOL_NAME)
    : 0
  // Gold Qt / ln / Dr — track surviving vs tombstoned StructuredOutput calls
  const survivingStructuredOutputs: Array<{
    toolUseID?: string
    attachmentUuid: string
  }> = []
  let tombstonedStructuredOutputCalls = 0
  const tombstonedStructuredOutputIDs = new Set<string>()
  const partialStreamCloser = createPartialStreamRetractionCloser(
    Boolean(includePartialMessages),
  )
  // Official ke — only this ask's hook_deferred_tool, not the whole history.
  let deferredThisTurn: HookDeferredToolAttachment | undefined
  let terminalReason: string | undefined
  let maxTurnsReached: { turnCount: number; maxTurns: number } | undefined
  // Official `HGt` (`chunk@306199530.js @74400-74800`): per-turn API error
  // metadata + retracted wire UUID tracking (`RetractedWireUuidTracker`).
  let isApiErrorLatched = false
  let apiErrorStatus: number | null = null
  let apiErrorCode: string | undefined
  let apiErrorType: string | undefined
  let apiErrorOrigin: string | undefined
  let apiErrorCategory: string | undefined
  let apiErrorText = ''
  let lastTurnAssistantText = ''
  const retractedTracker = new RetractedWireUuidTracker()

  const resetApiErrorLatch = (resetAssistantText: boolean): void => {
    if (resetAssistantText) lastTurnAssistantText = ''
    isApiErrorLatched = false
    apiErrorStatus = null
    apiErrorCode = undefined
    apiErrorType = undefined
    apiErrorOrigin = undefined
    apiErrorCategory = undefined
    apiErrorText = ''
  }

  const runQuery = state.config.queryFn ?? query
  const queryGen = runQuery({
    messages,
    systemPrompt,
    userContext,
    systemContext,
    canUseTool: wrappedCanUseTool,
    toolUseContext: processUserInputContext,
    fallbackModel,
    querySource: 'sdk',
    maxTurns,
    taskBudget,
    promptRenderEpoch,
    modelFacts,
    stopHookActive: options?.stopHookActive,
    // Official 2.1.328 #555: rebuild dynamic systemPrompt after autocompact /
    // reactive compact the same way `/compact` does.
    renderSystemPrompt: async ctx => {
      const { defaultSystemPrompt: freshDefault } =
        await fetchSystemPromptParts({
          tools: ctx.options.tools,
          mainLoopModel: ctx.options.mainLoopModel,
          additionalWorkingDirectories: Array.from(
            ctx
              .getAppState()
              .toolPermissionContext.additionalWorkingDirectories.keys(),
          ),
          mcpClients: ctx.options.mcpClients,
          customSystemPrompt: customPrompt,
        })
      const rebuilt = composeSystemPrompt(
        customPrompt,
        freshDefault,
        memoryMechanicsPrompt,
        chromeResolvedAppend,
      )
      return {
        systemPrompt: rebuilt,
        promptRenderEpoch: getPromptRenderEpoch(),
      }
    },
  })

  try {
    while (true) {
      const step = await queryGen.next()
      if (step.done) {
        terminalReason = step.value?.reason
        break
      }
      const message = step.value
      // densable CLI host / SDK: set_expanded_view is a tool-bridge control
      // event, not a transcript message. Skip it here (HWf also drops it).
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        (message as { type: string }).type === 'set_expanded_view'
      ) {
        continue
      }
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        (message as { type: string }).type === 'spinner_mode'
      ) {
        leftoverIhrSdkMode(
          (
            message as unknown as {
              mode: import('../components/Spinner/index.js').SpinnerMode
            }
          ).mode,
        )
        continue
      }
      // Record assistant, user, and compact boundary messages
      if (
        message.type === 'assistant' ||
        message.type === 'user' ||
        (message.type === 'system' && message.subtype === 'compact_boundary')
      ) {
        // Before writing a compact boundary, flush any in-memory-only
        // messages up through the preservedSegment tail. Attachments and
        // progress are now recorded inline (their switch cases below), but
        // this flush still matters for the preservedSegment tail walk.
        // If the SDK subprocess restarts before then (claude-desktop kills
        // between turns), tailUuid points to a never-written message →
        // applyPreservedSegmentRelinks fails its tail→head walk → returns
        // without pruning → resume loads full pre-compact history.
        if (
          persistSession &&
          message.type === 'system' &&
          message.subtype === 'compact_boundary'
        ) {
          const compactMsg = message as SystemCompactBoundaryMessage
          const tailUuid =
            compactMsg.compactMetadata?.preservedSegment?.tailUuid
          if (tailUuid) {
            const tailIdx = state.mutableMessages.findLastIndex(
              m => m.uuid === tailUuid,
            )
            if (tailIdx !== -1) {
              await recordTranscript(
                state.mutableMessages.slice(0, tailIdx + 1),
              )
            }
          }
        }
        messages.push(message as Message)
        if (persistSession) {
          // Fire-and-forget for assistant messages. claude.ts yields one
          // assistant message per content block, then mutates the last
          // one's message.usage/stop_reason on message_delta — relying on
          // the write queue's 100ms lazy jsonStringify. Awaiting here
          // blocks ask()'s generator, so message_delta can't run until
          // every block is consumed; the drain timer (started at block 1)
          // elapses first. Interactive CC doesn't hit this because
          // useLogMessages.ts fire-and-forgets. enqueueWrite is
          // order-preserving so fire-and-forget here is safe.
          if (message.type === 'assistant') {
            void recordTranscript(messages)
          } else {
            await recordTranscript(messages)
          }
        }

        // Acknowledge initial user messages after first transcript recording
        if (!hasAcknowledgedInitialMessages && messagesToAck.length > 0) {
          hasAcknowledgedInitialMessages = true
          for (const msgToAck of messagesToAck) {
            if (msgToAck.type === 'user') {
              yield {
                type: 'user',
                message: msgToAck.message,
                session_id: getSessionId(),
                parent_tool_use_id: null,
                uuid: msgToAck.uuid,
                timestamp: msgToAck.timestamp,
                isReplay: true,
                ...(options?.fileAttachments?.length
                  ? { file_attachments: options.fileAttachments }
                  : {}),
              } as unknown as SDKUserMessageReplay
            }
          }
        }
      }

      if (message.type === 'user') {
        turnCount++
      }

      switch (message.type) {
        case 'tombstone': {
          const tombstonePayload = message as unknown as {
            message?: Message
            displayOnly?: boolean
          }
          for (const ev of partialStreamCloser.onTombstone(tombstonePayload)) {
            yield ev as unknown as SDKMessage
          }
          const tombstonedMsg = tombstonePayload.message
          // v2.1.311 (#1231) & v2.1.314 (#1374): remove tombstoned/retracted
          // messages from in-memory conversation and persisted transcript.
          if (!tombstonePayload.displayOnly && tombstonedMsg?.uuid) {
            const targetUuid = tombstonedMsg.uuid
            retractedTracker.add([{ uuid: targetUuid }])
            for (let i = state.mutableMessages.length - 1; i >= 0; i--) {
              if (state.mutableMessages[i]?.uuid === targetUuid) {
                state.mutableMessages.splice(i, 1)
              }
            }
            for (let i = messages.length - 1; i >= 0; i--) {
              if (messages[i]?.uuid === targetUuid) {
                messages.splice(i, 1)
              }
            }
            if (persistSession) {
              await removeTranscriptMessage(targetUuid)
            }
          }
          resetApiErrorLatch(true)
          if (
            tombstonedMsg?.type === 'assistant' &&
            Array.isArray(tombstonedMsg.message?.content)
          ) {
            const retractedIds = tombstonedMsg.message.content.flatMap(block =>
              block &&
              typeof block === 'object' &&
              block.type === 'tool_use' &&
              block.name === SYNTHETIC_OUTPUT_TOOL_NAME &&
              typeof block.id === 'string'
                ? [block.id]
                : [],
            )
            if (retractedIds.length > 0) {
              tombstonedStructuredOutputCalls++
              for (const id of retractedIds) {
                tombstonedStructuredOutputIDs.add(id)
              }
              const isRetracted = (entry: {
                toolUseID?: string
                attachmentUuid: string
              }) =>
                entry.toolUseID === undefined ||
                retractedIds.includes(entry.toolUseID)
              const retractedResults =
                survivingStructuredOutputs.filter(isRetracted)
              for (let i = survivingStructuredOutputs.length - 1; i >= 0; i--) {
                if (isRetracted(survivingStructuredOutputs[i]!)) {
                  survivingStructuredOutputs.splice(i, 1)
                }
              }
              if (survivingStructuredOutputs.length === 0) {
                structuredOutputFromTool = undefined
              }
              logEvent('tengu_structured_output_retracted', {
                retracted_results: retractedResults.length,
                surviving_results: survivingStructuredOutputs.length,
                tombstoned_calls: tombstonedStructuredOutputCalls,
              })
            }
          }
          break
        }
        case 'active_goal': {
          // densable worker: setAppState only (no idle-checkin cancel here).
          const value =
            (message as { value?: AppState['activeGoal'] | null }).value ??
            undefined
          setAppState(prev =>
            prev.activeGoal === value ? prev : { ...prev, activeGoal: value },
          )
          break
        }
        case 'assistant': {
          // Capture stop_reason if already set (synthetic messages). For
          // streamed responses, this is null at content_block_stop time;
          // the real value arrives via message_delta (handled below).
          const msg = message as Message
          const msgMeta = msg as Message & {
            isVirtual?: boolean
            isApiErrorMessage?: boolean
            apiErrorStatus?: number
            apiErrorCode?: string
            apiErrorType?: string
            apiErrorOrigin?: string
            apiError?: string
          }
          const stopReason = msg.message?.stop_reason as
            | string
            | null
            | undefined
          if (stopReason != null) {
            lastStopReason = stopReason
          }
          if (msgMeta.isVirtual !== true) {
            isApiErrorLatched = msgMeta.isApiErrorMessage === true
            apiErrorStatus =
              typeof msgMeta.apiErrorStatus === 'number'
                ? msgMeta.apiErrorStatus
                : null
            apiErrorCode =
              typeof msgMeta.apiErrorCode === 'string'
                ? msgMeta.apiErrorCode
                : undefined
            apiErrorType =
              typeof msgMeta.apiErrorType === 'string'
                ? msgMeta.apiErrorType
                : undefined
            apiErrorOrigin =
              typeof msgMeta.apiErrorOrigin === 'string'
                ? msgMeta.apiErrorOrigin
                : undefined
            apiErrorCategory =
              isApiErrorLatched && typeof msgMeta.apiError === 'string'
                ? msgMeta.apiError
                : undefined
            const lastBlock = last(
              msg.message
                ?.content as import('@anthropic-ai/sdk/resources/beta/messages/messages.js').BetaContentBlock[],
            )
            const rawText = lastBlock?.type === 'text' ? lastBlock.text : ''
            const cleanedText = SYNTHETIC_MESSAGES.has(rawText)
              ? ''
              : stripAnsi(rawText)
            if (isApiErrorLatched) {
              apiErrorText = cleanedText
              lastTurnAssistantText = ''
            } else {
              lastTurnAssistantText = cleanedText
            }
          }
          partialStreamCloser.onAssistantMessage(msg)
          state.mutableMessages.push(msg)
          // Official 2.1.332 (#64): persist non-virtual assistant replies
          // promptly before a Code Mode script runs so stopping the session
          // mid-script never loses Claude's last reply on resume.
          if (persistSession && msgMeta.isVirtual !== true) {
            try {
              await recordTranscript(state.mutableMessages)
            } catch {
              // Best-effort incremental durability
            }
          }
          // densable Tth — SDK completed-message MessageDisplay (Ath→ilr→GCr)
          // after mutableMessages.push, yield transformed when different.
          let yieldMsg = msg
          try {
            const transformed = await transformCompletedAssistantMessage(
              msg as AssistantMessage,
              messageDisplayTurnId,
              getAppState,
              turnAbortController.signal,
            )
            if (transformed !== msg) {
              yieldMsg = transformed as Message
            }
          } catch {
            // densable Tth optional on failure — emit original
          }
          const supersedes = retractedTracker.consumeForSupersedes()
          for (const normalized of normalizeMessage(yieldMsg)) {
            if (supersedes && normalized.type === 'assistant') {
              yield {
                ...(normalized as Record<string, unknown>),
                supersedes,
              } as unknown as SDKMessage
            } else {
              yield normalized
            }
          }
          break
        }
        case 'progress': {
          const msg = message as Message
          // Official 2.1.328 (#647): do NOT accumulate ephemeral progress
          // messages (e.g. bash_progress / tool_progress / agent_progress)
          // in `state.mutableMessages` — long SDK/desktop sessions running
          // slow commands or tools would otherwise suffer unbounded O(N)
          // memory growth and per-turn scan latency. Still yield to stream
          // consumers and persist only non-ephemeral progress if required.
          if (shouldRetainProgressInMutableMessages(msg)) {
            state.mutableMessages.push(msg)
            if (persistSession) {
              messages.push(msg)
              await recordTranscript(messages)
            }
          }
          yield* normalizeMessage(msg)
          break
        }
        case 'user': {
          const msg = message as Message & {
            isVirtual?: boolean
            retractedWireUuids?: readonly string[]
            retractedMessageUuids?: readonly string[]
          }
          // Official 2.1.332 (#64): virtual Code Mode inner tool-call user
          // messages must NOT wipe `lastTurnAssistantText` so Claude's reply
          // is preserved if the session is stopped while a script runs.
          resetApiErrorLatch(
            msg.isCompactSummary !== true && msg.isVirtual !== true,
          )
          state.mutableMessages.push(msg)
          const retractedFields = buildRetractedWireFields({
            retractedWireUuids:
              msg.retractedWireUuids ?? msg.retractedMessageUuids,
          })
          if (retractedFields.retracted_message_uuids?.length) {
            retractedTracker.add(
              retractedFields.retracted_message_uuids.map(uuid => ({ uuid })),
            )
          }
          for (const normalized of normalizeMessage(msg)) {
            if (
              retractedFields.retracted_message_uuids &&
              normalized.type === 'user'
            ) {
              yield {
                ...(normalized as Record<string, unknown>),
                ...retractedFields,
              } as unknown as SDKMessage
            } else {
              yield normalized
            }
          }
          break
        }
        case 'stream_event': {
          const streamMsg = message as unknown as {
            event: Record<string, unknown>
            ttftMs?: number
            thinkingDisplay?: unknown
            apiMessageId?: string
            abandonedBlocks?: { apiMessageId: string; fromBlockIndex: number }
            textRunsJoined?: boolean
          }
          const event = streamMsg.event
          for (const ev of partialStreamCloser.onStreamEvent(
            event,
            currentMessageUsage,
          )) {
            yield ev as unknown as SDKMessage
          }
          if (event.type === 'message_start') {
            // Reset current message usage for new message
            currentMessageUsage = EMPTY_USAGE
            // Official 2.1: per-message thinking estimate accumulator
            thinkingTokenEstimate = 0
            const eventMessage = event.message as {
              usage: BetaMessageDeltaUsage
            }
            currentMessageUsage = updateUsage(
              currentMessageUsage,
              eventMessage.usage,
            )
          }
          if (event.type === 'message_delta') {
            currentMessageUsage = updateUsage(
              currentMessageUsage,
              event.usage as BetaMessageDeltaUsage,
            )
            // Capture stop_reason from message_delta. The assistant message
            // is yielded at content_block_stop with stop_reason=null; the
            // real value only arrives here (see claude.ts message_delta
            // handler). Without this, result.stop_reason is always null.
            const delta = event.delta as { stop_reason?: string | null }
            if (delta.stop_reason != null) {
              lastStopReason = delta.stop_reason
            }
          }
          if (event.type === 'message_stop') {
            // Accumulate current message usage into total
            state.totalUsage = accumulateUsage(
              state.totalUsage,
              currentMessageUsage,
            )
          }
          // Official 2.1.x: digest thinking_delta.estimated_tokens into
          // system/thinking_tokens for Host (redacted-thinking often has no
          // text deltas). Yield on the main stream (not gated by
          // includePartialMessages) — same shape as official query loop.
          if (event.type === 'content_block_delta') {
            const delta = event.delta as {
              type?: string
              estimated_tokens?: unknown
            }
            if (
              delta?.type === 'thinking_delta' &&
              typeof delta.estimated_tokens === 'number'
            ) {
              thinkingTokenEstimate += delta.estimated_tokens
              yield {
                type: 'system' as const,
                subtype: 'thinking_tokens' as const,
                estimated_tokens: thinkingTokenEstimate,
                estimated_tokens_delta: delta.estimated_tokens,
                session_id: getSessionId(),
                uuid: randomUUID(),
              }
            }
          }

          if (includePartialMessages) {
            yield buildStreamEventOut(streamMsg, {
              session_id: getSessionId(),
              uuid: randomUUID(),
            }) as unknown as SDKMessage
          }

          break
        }
        case 'attachment': {
          const msg = message as Message
          state.mutableMessages.push(msg)
          // Record inline (same reason as progress above).
          if (persistSession) {
            messages.push(msg)
            await recordTranscript(messages)
          }

          const attachment = msg.attachment as {
            type: string
            data?: unknown
            turnCount?: number
            maxTurns?: number
            prompt?: string
            source_uuid?: string
            [key: string]: unknown
          }

          if (attachment.type === 'hook_deferred_tool') {
            deferredThisTurn =
              msg.attachment as unknown as HookDeferredToolAttachment
          }

          // Extract structured output from StructuredOutput tool calls
          if (attachment.type === 'structured_output') {
            const toolUseID = attachment.toolUseID as string | undefined
            if (
              toolUseID !== undefined
                ? tombstonedStructuredOutputIDs.has(toolUseID)
                : tombstonedStructuredOutputIDs.size > 0
            ) {
              logEvent('tengu_structured_output_late_retraction_drop', {})
            } else {
              survivingStructuredOutputs.push({
                toolUseID,
                attachmentUuid: msg.uuid,
              })
              structuredOutputFromTool = attachment.data
            }
          }
          // Handle max turns reached signal from query.ts.
          // Official 2.1.328 (`chunk@306199530.js @74850, @83900`): record
          // maxTurnsReached and let control flow through closeAtTurnEnd +
          // recordTranscript before yielding `error_max_turns`.
          else if (attachment.type === 'max_turns_reached') {
            maxTurnsReached = {
              turnCount: attachment.turnCount as number,
              maxTurns: attachment.maxTurns as number,
            }
          }
          // Yield queued_command attachments as SDK user message replays
          else if (replayUserMessages && attachment.type === 'queued_command') {
            yield {
              type: 'user',
              message: {
                role: 'user' as const,
                content: attachment.prompt,
              },
              session_id: getSessionId(),
              parent_tool_use_id: null,
              uuid: attachment.source_uuid || msg.uuid,
              timestamp: msg.timestamp,
              isReplay: true,
            } as unknown as SDKUserMessageReplay
          }
          break
        }
        case 'stream_request_start': {
          // densable Hze/Qe: map to system/status/requesting. Fi acks even
          // when Py withholds the SDK yield (includePartialMessages).
          if (
            replayRequestingStatus &&
            !hasAcknowledgedInitialMessages &&
            messagesToAck.length > 0
          ) {
            hasAcknowledgedInitialMessages = true
            for (const msgToAck of messagesToAck) {
              if (msgToAck.type === 'user') {
                yield {
                  type: 'user',
                  message: msgToAck.message,
                  session_id: getSessionId(),
                  parent_tool_use_id: null,
                  uuid: msgToAck.uuid,
                  timestamp: msgToAck.timestamp,
                  isReplay: true,
                  ...(options?.fileAttachments?.length
                    ? { file_attachments: options.fileAttachments }
                    : {}),
                } as unknown as SDKUserMessageReplay
              }
            }
          }
          if (includePartialMessages) {
            yield {
              type: 'system',
              subtype: 'status',
              status: 'requesting',
              session_id: getSessionId(),
              uuid: randomUUID(),
            }
          }
          break
        }
        case 'system': {
          const msg = message as Message
          // Snip boundary: replay on our store to remove zombie messages and
          // stale markers. The yielded boundary is a signal, not data to push —
          // the replay produces its own equivalent boundary. Without this,
          // markers persist and re-trigger on every turn, and mutableMessages
          // never shrinks (memory leak in long SDK sessions). The subtype
          // check lives inside the injected callback so feature-gated strings
          // stay out of this file (excluded-strings check).
          const snipResult = state.config.snipReplay?.(
            msg,
            state.mutableMessages,
          )
          if (snipResult !== undefined) {
            if (snipResult.executed) {
              state.mutableMessages.length = 0
              state.mutableMessages.push(...snipResult.messages)
            }
            break
          }
          state.mutableMessages.push(msg)
          // Yield compact boundary messages to SDK
          if (msg.subtype === 'compact_boundary' && msg.compactMetadata) {
            const compactMsg = msg as SystemCompactBoundaryMessage
            // Release pre-compaction messages for GC. The boundary was just
            // pushed so it's the last element. query.ts already uses
            // getMessagesAfterCompactBoundary() internally, so only
            // post-boundary messages are needed going forward.
            const mutableBoundaryIdx = state.mutableMessages.length - 1
            if (mutableBoundaryIdx > 0) {
              state.mutableMessages.splice(0, mutableBoundaryIdx)
            }
            const localBoundaryIdx = messages.length - 1
            if (localBoundaryIdx > 0) {
              messages.splice(0, localBoundaryIdx)
            }

            // densable 2.1.218 #23: emit logical_parent_uuid on mid-turn compact_boundary
            const logicalParentUuid = (
              compactMsg as { logicalParentUuid?: string }
            ).logicalParentUuid
            yield {
              type: 'system',
              subtype: 'compact_boundary' as const,
              session_id: getSessionId(),
              uuid: msg.uuid,
              compact_metadata: toSDKCompactMetadata(
                compactMsg.compactMetadata,
              ),
              ...(logicalParentUuid !== undefined && {
                logical_parent_uuid: logicalParentUuid,
              }),
            }
          }
          // densable Fi: includePartialMessages + replayAcksAtRequestDispatch
          // also acks on system/status/requesting (CCR request-dispatch).
          const requestingStatus = msg as {
            subtype?: string
            status?: string
          }
          if (
            replayRequestingStatus &&
            !hasAcknowledgedInitialMessages &&
            messagesToAck.length > 0 &&
            requestingStatus.subtype === 'status' &&
            requestingStatus.status === 'requesting'
          ) {
            hasAcknowledgedInitialMessages = true
            for (const msgToAck of messagesToAck) {
              if (msgToAck.type === 'user') {
                yield {
                  type: 'user',
                  message: msgToAck.message,
                  session_id: getSessionId(),
                  parent_tool_use_id: null,
                  uuid: msgToAck.uuid,
                  timestamp: msgToAck.timestamp,
                  isReplay: true,
                  ...(options?.fileAttachments?.length
                    ? { file_attachments: options.fileAttachments }
                    : {}),
                } as unknown as SDKUserMessageReplay
              }
            }
          }
          if (msg.subtype === 'api_error') {
            const apiErrorMsg = msg as Message & {
              retryAttempt: number
              maxRetries: number
              retryInMs: number
              error: APIError
            }
            yield {
              type: 'system',
              subtype: 'api_retry' as const,
              attempt: apiErrorMsg.retryAttempt,
              max_retries: apiErrorMsg.maxRetries,
              retry_delay_ms: apiErrorMsg.retryInMs,
              error_status: apiErrorMsg.error.status ?? null,
              error: categorizeRetryableAPIError(apiErrorMsg.error),
              session_id: getSessionId(),
              uuid: msg.uuid,
            }
          }
          // Official densable: permanent model_not_found → stream
          // system/model_fallback (snake_case Host wire). Capacity
          // overloaded stays createSystemMessage informational only.
          if (msg.subtype === 'model_fallback') {
            const fb = msg as Message & {
              subtype: 'model_fallback'
              content?: string
              trigger?: string
              originalModel?: string
              fallbackModel?: string
            }
            if (
              fb.trigger === 'model_not_found' &&
              (state.config.userSpecifiedModel || stickyModel) &&
              typeof fb.fallbackModel === 'string' &&
              fb.fallbackModel.length > 0
            ) {
              state.setModel(fb.fallbackModel)
            }
            yield {
              type: 'system' as const,
              subtype: 'model_fallback' as const,
              trigger: (fb.trigger ?? 'model_not_found') as
                | 'model_not_found'
                | 'overloaded',
              original_model: fb.originalModel ?? '',
              fallback_model: fb.fallbackModel ?? '',
              content: fb.content ?? '',
              session_id: getSessionId(),
              uuid: msg.uuid,
            }
          }
          // Official 2.1.328 (`chunk@306199530.js @79085`): emit
          // system/model_refusal_fallback with retracted_message_uuids.
          if (msg.subtype === 'model_refusal_fallback') {
            const rf = msg as Message & {
              subtype: 'model_refusal_fallback'
              trigger?: string
              direction?: string
              scope?: string
              originalModel?: string
              fallbackModel?: string
              requestId?: string | null
              apiRefusalCategory?: string | null
              apiRefusalExplanation?: string | null
              apiRefusalCyberVerification?: unknown
              retractedMessageUuids?: readonly string[]
              retractedWireUuids?: readonly string[]
              refusedUserMessageUuid?: string | null
              content?: string
              sawCyberRefusal?: boolean
              provisional?: boolean
            }
            if (
              rf.direction !== 'restore' &&
              rf.scope !== 'subagent' &&
              typeof rf.fallbackModel === 'string' &&
              rf.fallbackModel.length > 0 &&
              getRefusalFallbackModelLatch()?.fallbackModel !== rf.fallbackModel
            ) {
              setRefusalFallbackModelLatch({
                fallbackModel: rf.fallbackModel,
                previousOverride: getMainLoopModelOverride(),
              })
              setMainLoopModelOverride(rf.fallbackModel)
            }
            const retractedFields = buildRetractedWireFields({
              retractedWireUuids:
                rf.retractedWireUuids ?? rf.retractedMessageUuids,
            })
            yield {
              type: 'system' as const,
              subtype: 'model_refusal_fallback' as const,
              trigger: rf.trigger ?? 'refusal',
              direction: rf.direction ?? 'retry',
              ...(rf.scope !== undefined ? { scope: rf.scope } : {}),
              original_model: rf.originalModel ?? '',
              fallback_model: rf.fallbackModel ?? '',
              request_id: rf.requestId ?? null,
              api_refusal_category: rf.apiRefusalCategory ?? null,
              api_refusal_explanation: rf.apiRefusalExplanation ?? null,
              ...(rf.apiRefusalCyberVerification !== undefined
                ? {
                    api_refusal_cyber_verification:
                      rf.apiRefusalCyberVerification,
                  }
                : {}),
              ...retractedFields,
              refused_user_message_uuid: rf.refusedUserMessageUuid ?? null,
              content: rf.content ?? '',
              ...(rf.sawCyberRefusal ? { saw_cyber_refusal: true } : {}),
              ...(rf.provisional ? { provisional: rf.provisional } : {}),
              session_id: getSessionId(),
              uuid: msg.uuid,
            } as unknown as SDKMessage
          }
          // #1734: Normalize `informational` system messages for SDK clients
          // while preserving `content` text verbatim.
          if (msg.subtype === 'informational') {
            const infoMsg = msg as Message & {
              subtype: 'informational'
              content?: unknown
              level?: string
            }
            const contentText = normalizeInformationalContent(infoMsg.content)
            yield {
              type: 'system' as const,
              subtype: 'informational' as const,
              content: contentText,
              ...(infoMsg.level !== undefined ? { level: infoMsg.level } : {}),
              session_id: getSessionId(),
              uuid: msg.uuid,
            } as unknown as SDKMessage
          }
          // Don't yield other system messages in headless mode
          break
        }
        case 'tool_use_summary': {
          const msg = message as Message & {
            summary: unknown
            precedingToolUseIds: unknown
          }
          // Yield tool use summary messages to SDK
          yield {
            type: 'tool_use_summary' as const,
            summary: msg.summary,
            preceding_tool_use_ids: msg.precedingToolUseIds,
            session_id: getSessionId(),
            uuid: msg.uuid,
          }
          break
        }
      }

      // Official 2.1.328 #1492: flush any pre-ask system/permission_denied
      // wire frames recorded during tool permission checks.
      for (const deniedEv of drainPendingPermissionDeniedEvents()) {
        yield deniedEv
      }

      // Check if USD budget has been exceeded.
      // Official 2.1.328 (`chunk@306199530.js @81800`): gate budget checks off
      // raw `stream_event` / status-only frames, and break out of the loop so
      // `partialStreamCloser.closeAtTurnEnd` + `recordTranscript` always run!
      const msgType = (message as { type?: string }).type
      if (
        maxTurnsReached === undefined &&
        msgType !== 'stream_event' &&
        msgType !== 'sdk_status' &&
        msgType !== 'compact_progress' &&
        msgType !== 'stream_mode' &&
        msgType !== 'response_length' &&
        maxBudgetUsd !== undefined &&
        getTotalCost() >= maxBudgetUsd
      ) {
        terminalReason = 'budget_exhausted'
        break
      }

      // Check if structured output retry limit exceeded (only on user messages)
      if (message.type === 'user' && jsonSchema) {
        const currentCalls = countToolCalls(
          state.mutableMessages,
          SYNTHETIC_OUTPUT_TOOL_NAME,
        )
        const callsThisQuery = currentCalls - initialStructuredOutputCalls
        const maxRetries = parseInt(
          process.env.MAX_STRUCTURED_OUTPUT_RETRIES || '5',
          10,
        )
        if (
          callsThisQuery + tombstonedStructuredOutputCalls >= maxRetries &&
          survivingStructuredOutputs.length === 0
        ) {
          // Official 2.1.328 (`chunk@322707994.js:141200`): record transcript
          // BEFORE flushing session storage, close partial stream, and emit
          // terminal_reason + fast_mode_disabled_reason + origin.
          if (persistSession) {
            await recordTranscript(state.mutableMessages)
            await flushSessionStorage()
          }
          for (const ev of partialStreamCloser.closeAtTurnEnd(
            currentMessageUsage,
          )) {
            yield ev as unknown as SDKMessage
          }
          const fastModeState = getFastModeState(
            mainLoopModel,
            initialAppStateFastMode,
          )
          const fastModeDisabledReason =
            fastModeState === 'off'
              ? isModelFastModeRejectedForSession(mainLoopModel)
                ? 'model_not_allowed'
                : (getFastModeUnavailableReason() ?? undefined)
              : undefined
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
            fast_mode_state: fastModeState,
            ...(fastModeDisabledReason !== undefined
              ? { fast_mode_disabled_reason: fastModeDisabledReason }
              : {}),
            ...(options?.origin !== undefined
              ? { origin: options.origin }
              : {}),
            uuid: randomUUID(),
            errors: [
              tombstonedStructuredOutputCalls > 0
                ? `Failed to provide surviving structured output after ${maxRetries} attempts (${tombstonedStructuredOutputCalls} retracted by a model fallback)`
                : `Failed to provide valid structured output after ${maxRetries} attempts`,
            ],
          } as SDKMessage
          return { reason: 'structured_output_retry_exhausted' }
        }
      }
    }
  } finally {
    await queryGen.return?.(undefined as never)
    // Official 2.1.332 #52: persist and flush buffered transcript entries
    // before leaving the turn loop so a subsequent crash or kill (especially on
    // Bedrock, GCP Agent Platform, Foundry, and other third-party providers)
    // does not lose the last messages on resume.
    if (persistSession) {
      try {
        await recordTranscript(state.mutableMessages)
        await flushSessionStorage()
      } catch {
        // Best-effort turn-end durability flush
      }
    }
    releaseQueuedAfterTurn()
  }

  return yield* emitTurnTerminalResult({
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
  })
}

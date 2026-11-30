import type { BetaMessageDeltaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { EMPTY_USAGE, type NonNullableUsage } from '@ant/model-provider'
import { randomUUID } from 'crypto'
import { getSessionId } from 'src/bootstrap/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import type { Message } from '../types/message.js'
import { logError } from '../utils/log.js'

const STREAM_TOOL_USE_BLOCK_TYPES = new Set([
  'tool_use',
  'server_tool_use',
  'mcp_tool_use',
])

type OuterStreamEvent = {
  type: 'stream_event'
  event: Record<string, unknown>
  session_id: string
  parent_tool_use_id: string | null
  uuid: string
  ttft_ms?: number
  thinking_display?: unknown
  api_message_id?: string
  abandoned_blocks?: {
    api_message_id: string
    from_block_index: number
  }
  text_runs_joined?: boolean
}

export type PartialStreamRetractionCloser = {
  onStreamEvent: (
    event: Record<string, unknown>,
    usage: BetaMessageDeltaUsage | NonNullableUsage,
  ) => OuterStreamEvent[]
  onAssistantMessage: (msg: Message) => void
  onTombstone: (tombstone: {
    message?: Message
    displayOnly?: boolean
  }) => OuterStreamEvent[]
  closeAtTurnEnd: (
    usage: BetaMessageDeltaUsage | NonNullableUsage,
  ) => OuterStreamEvent[]
}

function apiMessageIdFields(
  apiMessageId: string | null | undefined,
): { api_message_id: string } | Record<string, never> {
  return typeof apiMessageId === 'string' && apiMessageId !== ''
    ? { api_message_id: apiMessageId }
    : {}
}

function normalizeDeltaUsage(
  usage: BetaMessageDeltaUsage | NonNullableUsage,
): Record<string, unknown> {
  const u = usage as unknown as Record<string, unknown>
  return {
    output_tokens_details: u.output_tokens_details ?? null,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? null,
    cache_read_input_tokens: u.cache_read_input_tokens ?? null,
    input_tokens: u.input_tokens ?? null,
    iterations: u.iterations ?? null,
    output_tokens: u.output_tokens ?? 0,
    server_tool_use: u.server_tool_use ?? null,
    fallback_credit: u.fallback_credit ?? null,
  }
}

function buildSyntheticBlockStop(
  apiMessageId: string | null,
  index: number,
): OuterStreamEvent {
  return {
    type: 'stream_event',
    event: { type: 'content_block_stop', index },
    session_id: getSessionId(),
    parent_tool_use_id: null,
    uuid: randomUUID(),
    ...apiMessageIdFields(apiMessageId),
  }
}

function buildSyntheticMessageStop(
  apiMessageId: string | null,
  fromBlockIndex?: number,
): OuterStreamEvent {
  const idFields = apiMessageIdFields(apiMessageId)
  return {
    type: 'stream_event',
    event: { type: 'message_stop' },
    session_id: getSessionId(),
    parent_tool_use_id: null,
    uuid: randomUUID(),
    ...idFields,
    ...(idFields.api_message_id !== undefined &&
    fromBlockIndex !== undefined &&
    Number.isSafeInteger(fromBlockIndex)
      ? {
          abandoned_blocks: {
            api_message_id: idFields.api_message_id,
            from_block_index: fromBlockIndex,
          },
        }
      : {}),
  }
}

function buildSyntheticMessageEnd(
  apiMessageId: string | null,
  stopReason: string | null,
  stopSequence: string | null,
  usage: Record<string, unknown>,
  fromBlockIndex?: number,
): OuterStreamEvent[] {
  return [
    {
      type: 'stream_event',
      event: {
        type: 'message_delta',
        context_management: null,
        delta: {
          container: null,
          stop_details: null,
          stop_reason: stopReason,
          stop_sequence: stopSequence,
        },
        usage,
      },
      session_id: getSessionId(),
      parent_tool_use_id: null,
      uuid: randomUUID(),
      ...apiMessageIdFields(apiMessageId),
    },
    buildSyntheticMessageStop(apiMessageId, fromBlockIndex),
  ]
}

/** Gold sr(e, n) — forward stream_event fields including api_message_id and abandoned_blocks. */
export function buildStreamEventOut(
  streamMsg: {
    event: Record<string, unknown>
    ttftMs?: number
    thinkingDisplay?: unknown
    apiMessageId?: string
    abandonedBlocks?: { apiMessageId: string; fromBlockIndex: number }
    textRunsJoined?: boolean
  },
  meta: { session_id: string; uuid: string },
): OuterStreamEvent {
  const out: OuterStreamEvent = {
    type: 'stream_event',
    event: streamMsg.event,
    session_id: meta.session_id,
    parent_tool_use_id: null,
    uuid: meta.uuid,
  }
  if (streamMsg.ttftMs !== undefined) out.ttft_ms = streamMsg.ttftMs
  if (streamMsg.thinkingDisplay !== undefined) {
    out.thinking_display = streamMsg.thinkingDisplay
  }
  if (streamMsg.apiMessageId !== undefined) {
    out.api_message_id = streamMsg.apiMessageId
  }
  if (streamMsg.abandonedBlocks !== undefined) {
    out.abandoned_blocks = {
      api_message_id: streamMsg.abandonedBlocks.apiMessageId,
      from_block_index: streamMsg.abandonedBlocks.fromBlockIndex,
    }
  }
  if (streamMsg.textRunsJoined) out.text_runs_joined = true
  return out
}

const NOOP_PARTIAL_STREAM_CLOSER: PartialStreamRetractionCloser = {
  onStreamEvent: (): OuterStreamEvent[] => [],
  onAssistantMessage: (): void => {},
  onTombstone: (): OuterStreamEvent[] => [],
  closeAtTurnEnd: (): OuterStreamEvent[] => [],
}

/**
 * Gold Xo(includePartialMessages) — tracks open partial-stream blocks and
 * emits synthetic content_block_stop/message_delta/message_stop with
 * api_message_id + abandoned_blocks on tombstone, stale message_start, or turn end.
 */
export function createPartialStreamRetractionCloser(
  enabled: boolean,
): PartialStreamRetractionCloser {
  if (!enabled) return NOOP_PARTIAL_STREAM_CLOSER
  let currentMessageId: string | null = null
  let openBlockIndex: number | null = null
  let sawAnyBlockStop = false
  let stopReasonSent = false
  let openBlockIsToolUse = false
  const deliveredBlockNextIndex = new Map<string, number>()
  let deferredClose: {
    messageId: string
    retracted: {
      stop_reason?: string | null
      stop_sequence?: string | null
      usage?: BetaMessageDeltaUsage | NonNullableUsage
    }
  } | null = null

  function runSafe(fn: () => OuterStreamEvent[]): OuterStreamEvent[] {
    try {
      return fn()
    } catch (err) {
      logError(err)
      return []
    }
  }

  function flushDeferredClose(): OuterStreamEvent[] {
    if (deferredClose === null) return []
    const d = deferredClose
    deferredClose = null
    logEvent('tengu_partial_stream_retraction_closed', {
      stop_reason: (d.retracted.stop_reason ??
        undefined) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      had_open_block: false,
    })
    return buildSyntheticMessageEnd(
      d.messageId,
      d.retracted.stop_reason ?? null,
      d.retracted.stop_sequence ?? null,
      normalizeDeltaUsage(d.retracted.usage ?? EMPTY_USAGE),
    )
  }

  function closeOpenStream(
    usage: BetaMessageDeltaUsage | NonNullableUsage,
    source: string,
    sameMessageId: boolean,
  ): OuterStreamEvent[] {
    if (currentMessageId === null) return []
    const events: OuterStreamEvent[] = []
    const hadOpenBlock = openBlockIndex !== null
    if (openBlockIndex !== null && !openBlockIsToolUse) {
      events.push(buildSyntheticBlockStop(currentMessageId, openBlockIndex))
    }
    if (stopReasonSent) {
      events.push(buildSyntheticMessageStop(currentMessageId))
    } else {
      events.push(
        ...buildSyntheticMessageEnd(
          currentMessageId,
          null,
          null,
          normalizeDeltaUsage(usage),
          sameMessageId
            ? undefined
            : (deliveredBlockNextIndex.get(currentMessageId) ?? 0),
        ),
      )
    }
    logEvent('tengu_partial_stream_retraction_closed', {
      had_open_block: hadOpenBlock,
      stop_reason_already_sent: stopReasonSent,
      source:
        source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    currentMessageId = null
    openBlockIndex = null
    openBlockIsToolUse = false
    stopReasonSent = false
    return events
  }

  return {
    onStreamEvent(
      event: Record<string, unknown>,
      usage: BetaMessageDeltaUsage | NonNullableUsage,
    ): OuterStreamEvent[] {
      return runSafe(() => {
        const out: OuterStreamEvent[] = []
        if (deferredClose !== null) {
          if (event.type === 'ping') {
            // keep deferredClose across pings
          } else if (event.type === 'message_start') {
            out.push(...flushDeferredClose())
          } else {
            currentMessageId = deferredClose.messageId
            deferredClose = null
          }
        }
        if (event.type === 'message_start') {
          const msg = event.message as { id?: string } | undefined
          const nextId = msg?.id ?? null
          out.push(
            ...closeOpenStream(
              usage,
              'stale_message_start',
              nextId === currentMessageId,
            ),
          )
          currentMessageId = nextId
          openBlockIndex = null
          openBlockIsToolUse = false
          sawAnyBlockStop = false
          stopReasonSent = false
        } else if (event.type === 'content_block_start') {
          openBlockIndex = typeof event.index === 'number' ? event.index : null
          const cb = event.content_block as { type?: string } | undefined
          openBlockIsToolUse =
            cb?.type !== undefined && STREAM_TOOL_USE_BLOCK_TYPES.has(cb.type)
          stopReasonSent = false
        } else if (event.type === 'content_block_stop') {
          openBlockIndex = null
          openBlockIsToolUse = false
          sawAnyBlockStop = true
        } else if (event.type === 'message_delta') {
          const delta = event.delta as
            | { stop_reason?: string | null }
            | undefined
          if (delta?.stop_reason != null && openBlockIndex === null) {
            stopReasonSent = true
          }
        } else if (event.type === 'message_stop') {
          currentMessageId = null
          openBlockIndex = null
          openBlockIsToolUse = false
          stopReasonSent = false
        }
        void sawAnyBlockStop
        return out
      })
    },
    onAssistantMessage(msg: Message): void {
      try {
        const m = msg as unknown as {
          message?: { id?: string }
          apiBlockIndex?: number
        }
        const id = m.message?.id
        if (!id) return
        const idx = m.apiBlockIndex
        const nextIdx =
          idx !== undefined && Number.isSafeInteger(idx) && idx >= 0
            ? idx + 1
            : Number.NaN
        deliveredBlockNextIndex.set(
          id,
          Math.max(deliveredBlockNextIndex.get(id) ?? 0, nextIdx),
        )
      } catch (err) {
        logError(err)
      }
    },
    onTombstone(tombstone: {
      message?: Message
      displayOnly?: boolean
    }): OuterStreamEvent[] {
      return runSafe(() => {
        const inner = tombstone.message as
          | {
              type?: string
              message?: {
                id?: string
                stop_reason?: string | null
                stop_sequence?: string | null
                usage?: BetaMessageDeltaUsage | NonNullableUsage
              }
            }
          | undefined
        if (
          currentMessageId === null ||
          inner?.type !== 'assistant' ||
          inner.message?.id !== currentMessageId
        ) {
          return []
        }
        if (tombstone.displayOnly === true) {
          logEvent('tengu_partial_stream_retraction_display_only', {
            had_open_block: openBlockIndex !== null,
          })
          return []
        }
        const retracted = inner.message
        if (openBlockIndex === null) {
          deferredClose = { messageId: currentMessageId, retracted }
          currentMessageId = null
          return []
        }
        const out: OuterStreamEvent[] = [
          ...(openBlockIsToolUse
            ? []
            : [buildSyntheticBlockStop(currentMessageId, openBlockIndex)]),
          ...buildSyntheticMessageEnd(
            currentMessageId,
            retracted.stop_reason ?? null,
            retracted.stop_sequence ?? null,
            normalizeDeltaUsage(retracted.usage ?? EMPTY_USAGE),
          ),
        ]
        logEvent('tengu_partial_stream_retraction_closed', {
          stop_reason: (retracted.stop_reason ??
            undefined) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          had_open_block: true,
        })
        currentMessageId = null
        openBlockIndex = null
        openBlockIsToolUse = false
        return out
      })
    },
    closeAtTurnEnd(
      usage: BetaMessageDeltaUsage | NonNullableUsage,
    ): OuterStreamEvent[] {
      return runSafe(() => [
        ...flushDeferredClose(),
        ...closeOpenStream(usage, 'turn_end', false),
      ])
    },
  }
}

import type { BetaContentBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { UUID } from 'crypto'
import { randomUUID } from 'crypto'
import { getSessionId } from 'src/bootstrap/state.js'
import {
  LOCAL_COMMAND_STDERR_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
} from 'src/constants/xml.js'
import type {
  SDKAssistantMessage,
  SDKCompactBoundaryMessage,
  SDKMessage,
  SDKRateLimitInfo,
} from 'src/entrypoints/agentSdkTypes.js'
import type { ClaudeAILimits } from 'src/services/claudeAiLimits.js'
import { EXIT_PLAN_MODE_V2_TOOL_NAME } from 'src/tools/ExitPlanModeTool/constants.js'
import type {
  AssistantMessage,
  CompactMetadata,
  Message,
  MessageContent,
} from 'src/types/message.js'
import type { DeepImmutable } from 'src/types/utils.js'
import stripAnsi from 'strip-ansi'
import { stampIdLessAssistantEntry } from '../conversationRecovery.js'
import { createAssistantMessage } from '../messages.js'
import { getPlan } from '../plans.js'

export function toInternalMessages(
  messages: readonly DeepImmutable<SDKMessage>[],
): Message[] {
  return messages.flatMap(message => {
    if (!message) return []
    switch (message.type) {
      case 'assistant': {
        const stamped = stampIdLessAssistantEntry(message)
        const batchToolUses = (
          stamped as { batch_tool_uses?: { id: string; name: string }[] }
        ).batch_tool_uses
        return [
          {
            type: 'assistant',
            message: stamped.message,
            uuid: message.uuid,
            requestId: undefined,
            timestamp: new Date().toISOString(),
            ...(batchToolUses !== undefined &&
              batchToolUses.length > 0 && { batchToolUses }),
          } as Message,
        ]
      }
      case 'user':
        return [
          {
            type: 'user',
            message: message.message,
            uuid: message.uuid ?? randomUUID(),
            timestamp: message.timestamp ?? new Date().toISOString(),
            isMeta: message.isSynthetic,
            // densable: origin rides the SDK catchall so Ace can keep
            // peer/channel/observer meta visible on the remote path.
            ...((message as unknown as { origin?: unknown }).origin !==
            undefined
              ? {
                  origin: (message as unknown as { origin: unknown }).origin,
                }
              : {}),
          } as unknown as Message,
        ]
      case 'system':
        // densable 2.1.218 #23: SDK→internal compact_boundary under system
        // (was dead code under user case). Plumb logical_parent_uuid.
        if (message.subtype === 'compact_boundary') {
          const compactMsg = message as SDKCompactBoundaryMessage & {
            logical_parent_uuid?: string | null
          }
          return [
            {
              type: 'system',
              content: 'Conversation compacted',
              level: 'info',
              subtype: 'compact_boundary',
              compactMetadata: fromSDKCompactMetadata(
                compactMsg.compact_metadata as SDKCompactMetadata,
              ),
              uuid: message.uuid,
              timestamp: new Date().toISOString(),
              ...(compactMsg.logical_parent_uuid !== undefined && {
                logicalParentUuid: compactMsg.logical_parent_uuid,
              }),
            } as Message,
          ]
        }
        return []
      default:
        return []
    }
  })
}

type SDKCompactMetadata = SDKCompactBoundaryMessage['compact_metadata']

export function toSDKCompactMetadata(
  meta: CompactMetadata,
): SDKCompactMetadata {
  const seg = meta.preservedSegment as
    | { headUuid: UUID; anchorUuid: UUID; tailUuid: UUID }
    | undefined
  return {
    trigger: meta.trigger,
    pre_tokens: meta.preTokens,
    ...(seg && {
      preserved_segment: {
        head_uuid: seg.headUuid,
        anchor_uuid: seg.anchorUuid,
        tail_uuid: seg.tailUuid,
      },
    }),
  }
}

/**
 * Shared SDK→internal compact_metadata converter.
 */
export function fromSDKCompactMetadata(
  meta: SDKCompactMetadata,
): CompactMetadata {
  const m = meta as {
    preserved_segment?: {
      head_uuid: string
      anchor_uuid: string
      tail_uuid: string
    }
    trigger?: string
    pre_tokens?: number
    [key: string]: unknown
  }
  const seg = m.preserved_segment
  return {
    trigger: m.trigger,
    preTokens: m.pre_tokens,
    ...(seg && {
      preservedSegment: {
        headUuid: seg.head_uuid,
        anchorUuid: seg.anchor_uuid,
        tailUuid: seg.tail_uuid,
      },
    }),
  }
}

export function toSDKMessages(messages: Message[]): SDKMessage[] {
  return messages.flatMap((message): SDKMessage[] => {
    if (!message) return []
    switch (message.type) {
      case 'assistant': {
        const assistant = message as AssistantMessage
        return [
          {
            type: 'assistant',
            message: normalizeAssistantMessageForSDK(assistant),
            session_id: getSessionId(),
            parent_tool_use_id: null,
            uuid: message.uuid,
            error: message?.error,
            ...(assistant.batchToolUses !== undefined &&
              assistant.batchToolUses.length > 0 && {
                batch_tool_uses: assistant.batchToolUses,
              }),
          },
        ]
      }
      case 'user':
        return [
          {
            type: 'user',
            message: message.message,
            session_id: getSessionId(),
            parent_tool_use_id: null,
            uuid: message.uuid,
            timestamp: message.timestamp,
            isSynthetic: message.isMeta || message.isVisibleInTranscriptOnly,
            // densable: origin on the wire so remote Ace can un-ignore
            // peer/channel/observer synthetic user messages.
            ...(message.origin !== undefined ? { origin: message.origin } : {}),
            // Structured tool output (not the string content sent to the
            // model — the full Output object). Rides the protobuf catchall
            // so web viewers can read things like BriefTool's file_uuid
            // without it polluting model context.
            ...(message.toolUseResult !== undefined
              ? { tool_use_result: message.toolUseResult }
              : {}),
          },
        ]
      case 'system':
        if (message.subtype === 'compact_boundary' && message.compactMetadata) {
          // densable 2.1.218 #23: emit logical_parent_uuid when present
          const logicalParentUuid = (message as { logicalParentUuid?: string })
            .logicalParentUuid
          return [
            {
              type: 'system',
              subtype: 'compact_boundary' as const,
              session_id: getSessionId(),
              uuid: message.uuid,
              compact_metadata: toSDKCompactMetadata(
                message.compactMetadata as CompactMetadata,
              ),
              ...(logicalParentUuid !== undefined && {
                logical_parent_uuid: logicalParentUuid,
              }),
            },
          ]
        }
        // Only convert local_command messages that contain actual command
        // output (stdout/stderr). The same subtype is also used for command
        // input metadata (e.g. <command-name>...</command-name>) which must
        // not leak to the RC web UI.
        if (
          message.subtype === 'local_command' &&
          (
            message as {
              displayTextIsHintOnly?: boolean
              localCommandOutput?: string
            }
          ).displayTextIsHintOnly !== true &&
          (message as { localCommandOutput?: string }).localCommandOutput !==
            'terminal-hint' &&
          ((message.content as string).includes(
            `<${LOCAL_COMMAND_STDOUT_TAG}>`,
          ) ||
            (message.content as string).includes(
              `<${LOCAL_COMMAND_STDERR_TAG}>`,
            ))
        ) {
          return [
            localCommandOutputToSDKAssistantMessage(
              message.content as string,
              message.uuid,
            ),
          ]
        }
        return []
      default:
        return []
    }
  })
}

/**
 * Converts local command output (e.g. /voice, /cost) to a well-formed
 * SDKAssistantMessage so downstream consumers (mobile apps, session-ingress
 * v1alpha→v1beta converter) can parse it without schema changes.
 *
 * Emitted as assistant instead of the dedicated SDKLocalCommandOutputMessage
 * because the system/local_command_output subtype is unknown to:
 *   - mobile-apps Android SdkMessageTypes.kt (no local_command_output handler)
 *   - api-go session-ingress convertSystemEvent (only init/compact_boundary)
 * See: https://anthropic.sentry.io/issues/7266299248/ (Android)
 *
 * Strips ANSI (e.g. chalk.dim() in /cost) then unwraps the XML wrapper tags.
 */
export function localCommandOutputToSDKAssistantMessage(
  rawContent: string,
  uuid: UUID,
): SDKAssistantMessage {
  const cleanContent = stripAnsi(rawContent)
    .replace(/<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/, '$1')
    .replace(/<local-command-stderr>([\s\S]*?)<\/local-command-stderr>/, '$1')
    .trim()
  // createAssistantMessage builds a complete APIAssistantMessage with id, type,
  // model: SYNTHETIC_MODEL, role, stop_reason, usage — all fields required by
  // downstream deserializers like Android's SdkAssistantMessage.
  const synthetic = createAssistantMessage({ content: cleanContent })
  return {
    type: 'assistant',
    content: synthetic.message?.content,
    message: synthetic.message,
    parent_tool_use_id: null,
    session_id: getSessionId(),
    uuid,
  }
}

const ALLOWED_RATE_LIMIT_FALLBACK: Pick<
  ClaudeAILimits,
  'status' | 'isUsingOverage'
> = {
  status: 'allowed',
  isUsingOverage: false,
}

type RateLimitWindowEntry = { resetsAt: number; [key: string]: unknown }

function pruneExpiredUnifiedWindows<
  T extends {
    unifiedWindows?: Record<string, RateLimitWindowEntry | undefined>
  },
>(info: T, nowSec: number): T {
  const { unifiedWindows, ...rest } = info
  if (unifiedWindows === undefined) return info
  const kept: Record<string, RateLimitWindowEntry> = {}
  let total = 0
  let keptCount = 0
  for (const [key, entry] of Object.entries(unifiedWindows)) {
    total++
    if (entry !== undefined && entry.resetsAt > nowSec) {
      kept[key] = entry
      keptCount++
    }
  }
  if (keptCount === 0) return rest as T
  return keptCount === total ? info : ({ ...rest, unifiedWindows: kept } as T)
}

export type NormalizedRateLimitResult = {
  info: ClaudeAILimits
  degradation: 'none' | 'overage_strip' | 'clear'
}

/**
 * Official 2.1.332 (#21 `Uo` in `chunk-215r6g14.js`): clear or strip expired
 * usage limits whose `resetsAt` / `overageResetsAt` has already passed so
 * Remote Control, IDE, and SDK clients are never told a limit is still reached
 * after it already reset.
 */
export function normalizeRateLimitForClient(
  limits: ClaudeAILimits,
  nowSec: number = Date.now() / 1000,
): NormalizedRateLimitResult {
  const pruned = pruneExpiredUnifiedWindows(
    limits as ClaudeAILimits & {
      unifiedWindows?: Record<string, RateLimitWindowEntry | undefined>
      limitScope?: unknown
      memberSpendLimit?: unknown
      adminRequestOffer?: unknown
    },
    nowSec,
  )
  const primaryReset =
    limits.resetsAt !== undefined && limits.resetsAt <= nowSec
  const overageReset =
    limits.overageResetsAt !== undefined && limits.overageResetsAt <= nowSec
  const overageRejectedReset =
    limits.status === 'rejected' &&
    limits.overageStatus === 'rejected' &&
    overageReset
  if (primaryReset || overageRejectedReset) {
    return {
      info: {
        ...ALLOWED_RATE_LIMIT_FALLBACK,
        ...(pruned.unifiedWindows !== undefined && {
          unifiedWindows: pruned.unifiedWindows,
        }),
      } as ClaudeAILimits,
      degradation: 'clear',
    }
  }
  if (overageReset) {
    const {
      overageStatus: _os,
      overageResetsAt: _or,
      overageDisabledReason: _od,
      limitScope: _ls,
      memberSpendLimit: _ms,
      adminRequestOffer: _ao,
      ...rest
    } = pruned
    return {
      info: {
        ...rest,
        isUsingOverage: rest.isUsingOverage ?? false,
      } as ClaudeAILimits,
      degradation: 'overage_strip',
    }
  }
  return { info: pruned as ClaudeAILimits, degradation: 'none' }
}

/**
 * Maps internal ClaudeAILimits to the SDK-facing SDKRateLimitInfo type,
 * stripping internal-only fields like unifiedRateLimitFallbackAvailable and
 * clearing usage limits whose reset timestamp has already passed (#21).
 */
export function toSDKRateLimitInfo(
  limits: ClaudeAILimits | undefined,
  options?: { overageEnabled?: boolean; nowSec?: number },
): SDKRateLimitInfo | undefined {
  if (!limits) {
    return undefined
  }
  const normalized = normalizeRateLimitForClient(
    limits,
    options?.nowSec ?? Date.now() / 1000,
  ).info
  return {
    type: 'rate_limit',
    status: normalized.status,
    ...(normalized.resetsAt !== undefined && { resetsAt: normalized.resetsAt }),
    ...(normalized.rateLimitType !== undefined && {
      rateLimitType: normalized.rateLimitType,
    }),
    ...(normalized.utilization !== undefined && {
      utilization: normalized.utilization,
    }),
    ...(normalized.overageStatus !== undefined && {
      overageStatus: normalized.overageStatus,
    }),
    ...(normalized.overageResetsAt !== undefined && {
      overageResetsAt: normalized.overageResetsAt,
    }),
    ...(normalized.overageDisabledReason !== undefined && {
      overageDisabledReason: normalized.overageDisabledReason,
    }),
    ...(normalized.isUsingOverage !== undefined && {
      isUsingOverage: normalized.isUsingOverage,
    }),
    ...(normalized.surpassedThreshold !== undefined && {
      surpassedThreshold: normalized.surpassedThreshold,
    }),
    ...(options?.overageEnabled !== undefined && {
      overageEnabled: options.overageEnabled,
    }),
  } as SDKRateLimitInfo
}

/**
 * Normalizes tool inputs in assistant message content for SDK consumption.
 * Specifically injects plan content into ExitPlanModeV2 tool inputs since
 * the V2 tool reads plan from file instead of input, but SDK users expect
 * tool_input.plan to exist.
 */
function normalizeAssistantMessageForSDK(
  message: AssistantMessage,
): AssistantMessage['message'] {
  const content = message.message.content
  if (!Array.isArray(content)) {
    return message.message
  }

  const normalizedContent = content.map((block): BetaContentBlock => {
    if (block.type !== 'tool_use') {
      return block as unknown as BetaContentBlock
    }

    if (block.name === EXIT_PLAN_MODE_V2_TOOL_NAME) {
      const plan = getPlan()
      if (plan) {
        return {
          ...block,
          input: { ...(block.input as Record<string, unknown>), plan },
        }
      }
    }

    return block
  })

  return {
    ...message.message,
    content: normalizedContent as unknown as MessageContent,
  }
}

import { randomUUID } from 'crypto'
import { getSessionId } from 'src/bootstrap/state.js'
import type {
  SDKCompactBoundaryMessage,
  SDKMessage,
  SDKUserMessageReplay,
} from 'src/entrypoints/agentSdkTypes.js'
import stripAnsi from 'strip-ansi'
import {
  LOCAL_COMMAND_STDERR_TAG,
  LOCAL_COMMAND_STDOUT_TAG,
} from '../constants/xml.js'
import {
  getModelUsage,
  getTotalAPIDuration,
  getTotalCost,
} from '../cost-tracker.js'
import type { HostTurnReturn } from '../engine/hostEngine.js'
import type { Message, SystemCompactBoundaryMessage } from '../types/message.js'
import { getFastModeState } from '../utils/fastMode.js'
import {
  localCommandOutputToSDKAssistantMessage,
  toSDKCompactMetadata,
} from '../utils/messages/mappers.js'
import {
  flushSessionStorage,
  recordTranscript,
} from '../utils/sessionStorage.js'
import type { QueryEngineTurnState } from './types.js'

/**
 * Emit SDK frames and terminal result for turns with `shouldQuery === false`
 * (local slash commands, `/compact`, or coalesced/held notifications).
 * Always reports `num_turns: 0` (densable 2.1.289).
 */
export async function* emitLocalCommandResult(params: {
  state: QueryEngineTurnState
  messagesFromUserInput: Message[]
  messages: Message[]
  persistSession: boolean
  startTime: number
  resultText: string | undefined
  mainLoopModel: string
  initialAppStateFastMode: boolean | undefined
}): AsyncGenerator<SDKMessage, HostTurnReturn, unknown> {
  const {
    state,
    messagesFromUserInput,
    messages,
    persistSession,
    startTime,
    resultText,
    mainLoopModel,
    initialAppStateFastMode,
  } = params

  let localCommandFallbackText: string | undefined
  let localCommandFailed = false
  // Return the results of local slash commands.
  // Use messagesFromUserInput (not replayableMessages) for command output
  // because selectableUserMessagesFilter excludes local-command-stdout tags.
  for (const msg of messagesFromUserInput) {
    if (msg.type === 'user') {
      const rawContent = msg.message?.content
      const contentStr =
        typeof rawContent === 'string'
          ? rawContent
          : Array.isArray(rawContent)
            ? rawContent
                .map(block =>
                  block &&
                  typeof block === 'object' &&
                  'type' in block &&
                  block.type === 'text' &&
                  'text' in block &&
                  typeof block.text === 'string'
                    ? block.text
                    : '',
                )
                .filter(Boolean)
                .join('\n')
            : ''
      if (
        contentStr &&
        (contentStr.includes(`<${LOCAL_COMMAND_STDOUT_TAG}>`) ||
          contentStr.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`) ||
          msg.isCompactSummary)
      ) {
        const stripped = stripAnsi(contentStr)
        if (contentStr.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`)) {
          localCommandFailed = true
          localCommandFallbackText ??= stripped
            .replace(
              new RegExp(
                `[\\s\\S]*<${LOCAL_COMMAND_STDERR_TAG}>([\\s\\S]*?)</${LOCAL_COMMAND_STDERR_TAG}>[\\s\\S]*`,
              ),
              '$1',
            )
            .trim()
        } else if (contentStr.includes(`<${LOCAL_COMMAND_STDOUT_TAG}>`)) {
          localCommandFallbackText ??= stripped
            .replace(
              new RegExp(
                `[\\s\\S]*<${LOCAL_COMMAND_STDOUT_TAG}>([\\s\\S]*?)</${LOCAL_COMMAND_STDOUT_TAG}>[\\s\\S]*`,
              ),
              '$1',
            )
            .trim()
        }
        yield {
          type: 'user',
          message: {
            ...msg.message,
            content:
              typeof rawContent === 'string' ? stripped : msg.message!.content,
          },
          session_id: getSessionId(),
          parent_tool_use_id: null,
          uuid: msg.uuid,
          timestamp: msg.timestamp,
          isReplay: !msg.isCompactSummary,
          isSynthetic: msg.isMeta || msg.isVisibleInTranscriptOnly,
        } as unknown as SDKUserMessageReplay
      }
    }

    // Official 2.1.346 (#652): error-level system messages emitted when a
    // skill/custom command fails to build its prompt must mark is_error=true.
    if (
      msg.type === 'system' &&
      (msg.level === 'error' ||
        (msg as { isError?: boolean }).isError === true) &&
      typeof msg.content === 'string' &&
      msg.content.trim().length > 0
    ) {
      localCommandFailed = true
      localCommandFallbackText ??= stripAnsi(msg.content).trim()
    }

    // Local command output — yield as a synthetic assistant message so
    // RC renders it as assistant-style text rather than a user bubble.
    // Emitted as assistant (not the dedicated SDKLocalCommandOutputMessage
    // system subtype) so mobile clients + session-ingress can parse it.
    if (
      msg.type === 'system' &&
      msg.subtype === 'local_command' &&
      typeof msg.content === 'string' &&
      (msg.content.includes(`<${LOCAL_COMMAND_STDOUT_TAG}>`) ||
        msg.content.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`))
    ) {
      if (msg.content.includes(`<${LOCAL_COMMAND_STDERR_TAG}>`)) {
        localCommandFailed = true
      }
      const assistantMsg = localCommandOutputToSDKAssistantMessage(
        msg.content,
        msg.uuid,
      )
      const firstBlock = assistantMsg.message?.content?.[0]
      if (
        firstBlock &&
        typeof firstBlock === 'object' &&
        'text' in firstBlock &&
        typeof firstBlock.text === 'string' &&
        firstBlock.text
      ) {
        localCommandFallbackText ??= firstBlock.text
      }
      yield assistantMsg
    }

    if (msg.type === 'system' && msg.subtype === 'compact_boundary') {
      const compactMsg = msg as SystemCompactBoundaryMessage
      // densable 2.1.218 #23: emit logical_parent_uuid for headless/SDK fork lineage
      const logicalParentUuid = (compactMsg as { logicalParentUuid?: string })
        .logicalParentUuid
      yield {
        type: 'system',
        subtype: 'compact_boundary' as const,
        session_id: getSessionId(),
        uuid: msg.uuid,
        compact_metadata: toSDKCompactMetadata(compactMsg.compactMetadata),
        ...(logicalParentUuid !== undefined && {
          logical_parent_uuid: logicalParentUuid,
        }),
      } as unknown as SDKCompactBoundaryMessage
    }
  }

  if (persistSession) {
    await recordTranscript(messages)
    await flushSessionStorage()
  }

  yield {
    type: 'result',
    subtype: 'success',
    is_error: localCommandFailed,
    duration_ms: Date.now() - startTime,
    duration_api_ms: getTotalAPIDuration(),
    num_turns: 0,
    result: resultText || localCommandFallbackText || '',
    stop_reason: null,
    session_id: getSessionId(),
    total_cost_usd: getTotalCost(),
    usage: state.totalUsage,
    modelUsage: getModelUsage(),
    permission_denials: state.permissionDenials,
    fast_mode_state: getFastModeState(mainLoopModel, initialAppStateFastMode),
    uuid: randomUUID(),
  }
  return { reason: 'completed' }
}

import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import {
  getSessionId,
  isSessionPersistenceDisabled,
} from 'src/bootstrap/state.js'
import type { SDKMessage } from 'src/entrypoints/agentSdkTypes.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import { runTools } from '../services/tools/toolOrchestration.js'
import { findToolByName, type Tool, type Tools } from '../Tool.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { POWERSHELL_TOOL_NAME } from 'src/tools/PowerShellTool/toolName.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import type { Input as FileReadInput } from 'src/tools/FileReadTool/FileReadTool.js'
import {
  FILE_READ_TOOL_NAME,
  FILE_UNCHANGED_STUB,
} from 'src/tools/FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import type { AssistantMessage, Message } from '../types/message.js'
import type { OrphanedPermission } from '../types/textInputTypes.js'
import type { HookDeferredToolAttachment } from './attachments.js'
import { logForDebugging } from './debug.js'
import { getBootstrapSession, RootSessionSlot } from './sessionHost.js'
import {
  extractTraceparentContext,
  withOtelContext,
} from './telemetry/sessionTracing.js'
import { isEnvTruthy } from './envUtils.js'
import { isFsInaccessible } from './errors.js'
import { getFileModificationTime, stripLineNumberPrefix } from './file.js'
import { readFileSyncWithMetadata } from './fileRead.js'
import {
  createFileStateCacheWithSizeLimit,
  type FileStateCache,
} from './fileStateCache.js'
import {
  createUserMessage,
  isNotEmptyMessage,
  normalizeMessages,
} from './messages.js'
import { expandPath } from './path.js'
import { getSafeToolFilePathFromRaw } from './safeToolInput.js'
import type {
  inputSchema as permissionToolInputSchema,
  outputSchema as permissionToolOutputSchema,
} from './permissions/PermissionPromptToolResultSchema.js'
import { safeParseJSON } from './json.js'
import type { ProcessUserInputContext } from './processUserInput/processUserInput.js'
import { recordTranscript } from './sessionStorage.js'

export type PermissionPromptTool = Tool<
  ReturnType<typeof permissionToolInputSchema>,
  ReturnType<typeof permissionToolOutputSchema>
>

// Small cache size for ask operations which typically access few files
// during permission prompts or limited tool operations
const ASK_READ_FILE_STATE_CACHE_SIZE = 10

/** Transcript JSON may deserialize Write tool `content` as a nested object — LRU needs strings. */
function coerceToolContentToString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

/**
 * Checks if the result should be considered successful based on the last message.
 * Returns true if:
 * - Last message is assistant with text/thinking content
 * - Last message is user with only tool_result blocks
 * - Last message is the user prompt but the API completed with end_turn
 *   (model chose to emit no content blocks)
 */
export function isResultSuccessful(
  message: Message | undefined,
  stopReason: string | null = null,
): message is Message {
  if (!message) return false

  if (message.type === 'assistant') {
    const content = message.message!.content
    const lastContent = Array.isArray(content)
      ? content[content.length - 1]
      : undefined
    return (
      lastContent?.type === 'text' ||
      lastContent?.type === 'thinking' ||
      lastContent?.type === 'redacted_thinking'
    )
  }

  if (message.type === 'user') {
    // Check if all content blocks are tool_result type
    const content = message.message!.content
    if (
      Array.isArray(content) &&
      content.length > 0 &&
      content.every(block => 'type' in block && block.type === 'tool_result')
    ) {
      return true
    }
  }

  // Carve-out: API completed (message_delta set stop_reason) but yielded
  // no assistant content — last(messages) is still this turn's prompt.
  // claude.ts:2026 recognizes end_turn-with-zero-content-blocks as
  // legitimate and passes through without throwing. Observed on
  // task_notification drain turns: model returns stop_reason=end_turn,
  // outputTokens=4, textContentLength=0 — it saw the subagent result
  // and decided nothing needed saying. Without this, QueryEngine emits
  // error_during_execution with errors[] = the entire process's
  // accumulated logError() buffer. Covers both string-content and
  // text-block-content user prompts, and any other non-passing shape.
  return stopReason === 'end_turn'
}

// Track last sent time for tool progress messages per tool use ID
// Keep only the last 100 entries to prevent unbounded growth
const MAX_TOOL_PROGRESS_TRACKING_ENTRIES = 100
const TOOL_PROGRESS_THROTTLE_MS = 30000
const fallbackQueryHelpersSession = { root: {} as object }
const toolProgressLastSentTimeBySession = new RootSessionSlot<
  Map<string, number>
>(() => new Map())

function getToolProgressLastSentTime(): Map<string, number> {
  try {
    const session = getBootstrapSession()
    if (session?.root) return toolProgressLastSentTimeBySession.of(session)
  } catch {
    // Fall back when sessionHost is mocked
  }
  return toolProgressLastSentTimeBySession.of(fallbackQueryHelpersSession)
}

export type ToolResultMetaEntry = {
  id: string
  non_execution_kind?: string
  call_ended?: 'not_started'
  permission_decision?: {
    decision: 'allow' | 'reject'
    source: string
  }
}

/**
 * Gold 334 `sPs` (`chunk-215r6g14.js @20032`, #23): extract the
 * `non_execution_kind` from a single-error tool_result message's
 * `tool_result_meta` when rehydrating a restarted session.
 */
export function extractRemoteToolDenialKind(
  toolResultMeta: unknown,
  content: unknown,
): string | undefined {
  if (!Array.isArray(toolResultMeta) || !Array.isArray(content)) {
    return undefined
  }
  const toolResults = content.filter(
    (
      b,
    ): b is { type: 'tool_result'; tool_use_id?: string; is_error?: boolean } =>
      typeof b === 'object' &&
      b !== null &&
      (b as { type?: unknown }).type === 'tool_result',
  )
  if (toolResults.length !== 1 || toolResults[0]?.is_error !== true) {
    return undefined
  }
  const targetId = toolResults[0].tool_use_id
  for (const entry of toolResultMeta) {
    if (
      typeof entry === 'object' &&
      entry !== null &&
      (entry as { id?: unknown }).id === targetId &&
      typeof (entry as { non_execution_kind?: unknown }).non_execution_kind ===
        'string'
    ) {
      return (entry as { non_execution_kind: string }).non_execution_kind
    }
  }
  return undefined
}

/**
 * Gold 334 `qFr` (`chunk-gd6s5pqh.js @4237139`, #23): build `tool_result_meta`
 * for user tool_result messages that carry non-execution / denial metadata so
 * claude.ai summary lines and restarted sessions know the tool never ran.
 */
export function buildToolResultMetaForMessage(
  msg: Message,
): ToolResultMetaEntry[] {
  if (msg.type !== 'user') return []
  const ext = msg as unknown as {
    toolDenialKind?: string
    remoteToolDenialKind?: string
    toolCallEnded?: 'not_started'
    permissionDecision?: { decision: 'allow' | 'reject'; source: string }
    tool_result_meta?: unknown
    message?: { content?: unknown }
  }
  const content = ext.message?.content
  const denialKind =
    ext.toolDenialKind ??
    ext.remoteToolDenialKind ??
    extractRemoteToolDenialKind(ext.tool_result_meta, content)
  const callEnded = ext.toolCallEnded
  const permDecision = ext.permissionDecision
  if (
    denialKind === undefined &&
    callEnded === undefined &&
    permDecision === undefined
  ) {
    return []
  }
  if (!Array.isArray(content)) return []
  const toolResults = content.filter(
    (b): b is { type: 'tool_result'; tool_use_id: string } =>
      typeof b === 'object' &&
      b !== null &&
      (b as { type?: unknown }).type === 'tool_result' &&
      typeof (b as { tool_use_id?: unknown }).tool_use_id === 'string',
  )
  if (toolResults.length !== 1) return []
  const entry: ToolResultMetaEntry = {
    id: toolResults[0]!.tool_use_id,
    ...(denialKind !== undefined && { non_execution_kind: denialKind }),
    ...(callEnded !== undefined && { call_ended: callEnded }),
    ...(permDecision !== undefined && { permission_decision: permDecision }),
  }
  return [entry]
}

export function* normalizeMessage(message: Message): Generator<SDKMessage> {
  switch (message.type) {
    case 'assistant':
      for (const _ of normalizeMessages([message])) {
        // Skip empty messages (e.g., "(no content)") that shouldn't be output to SDK
        if (!isNotEmptyMessage(_)) {
          continue
        }
        yield {
          type: 'assistant',
          message: _.message,
          parent_tool_use_id: null,
          session_id: getSessionId(),
          uuid: _.uuid,
          error: _.error,
        }
      }
      return
    case 'progress': {
      const progressData = message.data as {
        type: string
        message: Message
        elapsedTimeSeconds: number
        taskId: string
        /** densable sKe — from AgentTool progress data */
        agentType?: string
        description?: string
      }
      if (
        progressData.type === 'agent_progress' ||
        progressData.type === 'skill_progress'
      ) {
        // densable sKe: surface subagent_type / task_description on nested
        // stream-json assistant/user messages (forward-subagent-text path).
        const subagentType = progressData.agentType
        const taskDescription = progressData.description
        for (const _ of normalizeMessages([progressData.message])) {
          switch (_.type) {
            case 'assistant':
              // Skip empty messages (e.g., "(no content)") that shouldn't be output to SDK
              if (!isNotEmptyMessage(_)) {
                break
              }
              yield {
                type: 'assistant',
                message: _.message,
                parent_tool_use_id: message.parentToolUseID as string,
                session_id: getSessionId(),
                uuid: _.uuid,
                error: _.error,
                ...(subagentType !== undefined && {
                  subagent_type: subagentType,
                }),
                ...(taskDescription !== undefined && {
                  task_description: taskDescription,
                }),
                ...((_.isApiErrorMessage === true && {
                  is_api_error_message: true,
                }) as Record<string, unknown>),
              }
              break
            case 'user':
              yield {
                type: 'user',
                message: _.message,
                parent_tool_use_id: message.parentToolUseID as string,
                session_id: getSessionId(),
                uuid: _.uuid,
                timestamp: _.timestamp,
                isSynthetic: _.isMeta || _.isVisibleInTranscriptOnly,
                tool_use_result: _.mcpMeta
                  ? {
                      content: _.toolUseResult,
                      ...(_.mcpMeta as Record<string, unknown>),
                    }
                  : _.toolUseResult,
                ...(subagentType !== undefined && {
                  subagent_type: subagentType,
                }),
                ...(taskDescription !== undefined && {
                  task_description: taskDescription,
                }),
              }
              break
          }
        }
      } else if (
        progressData.type === 'bash_progress' ||
        progressData.type === 'powershell_progress'
      ) {
        // Filter bash progress to send only one per minute
        // Only emit for Claude Code Remote for now
        // Official REMOTE densable.
        let isRemoteProgress = isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
        try {
          const { isRemoteEnvEnabled } =
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            require('./residualFinalEnvGates.js') as typeof import('./residualFinalEnvGates.js')
          isRemoteProgress = isRemoteEnvEnabled()
        } catch {
          // keep raw env fallback
        }
        if (!isRemoteProgress && !process.env.CLAUDE_CODE_CONTAINER_ID) {
          break
        }

        // Use parentToolUseID as the key since toolUseID changes for each progress message
        const toolProgressLastSentTime = getToolProgressLastSentTime()
        const trackingKey = message.parentToolUseID as string
        const now = Date.now()
        const lastSent = toolProgressLastSentTime.get(trackingKey) || 0
        const timeSinceLastSent = now - lastSent

        // Send if at least 30 seconds have passed since last update
        if (timeSinceLastSent >= TOOL_PROGRESS_THROTTLE_MS) {
          // Remove oldest entry if we're at capacity (LRU eviction)
          if (
            toolProgressLastSentTime.size >= MAX_TOOL_PROGRESS_TRACKING_ENTRIES
          ) {
            const firstKey = toolProgressLastSentTime.keys().next().value
            if (firstKey !== undefined) {
              toolProgressLastSentTime.delete(firstKey)
            }
          }

          toolProgressLastSentTime.set(trackingKey, now)
          yield {
            type: 'tool_progress',
            tool_use_id: message.toolUseID as string,
            tool_name:
              progressData.type === 'bash_progress' ? 'Bash' : 'PowerShell',
            parent_tool_use_id: message.parentToolUseID as string,
            elapsed_time_seconds: progressData.elapsedTimeSeconds,
            task_id: progressData.taskId,
            session_id: getSessionId(),
            uuid: message.uuid,
          }
        }
      } else if (progressData.type === 'tool_heartbeat') {
        // densable 214: twin yield tool_progress with heartbeat:!0 (no remote gate)
        const hb = progressData as unknown as {
          type: 'tool_heartbeat'
          toolName: string
          elapsedTimeSeconds: number
        }
        yield {
          type: 'tool_progress',
          tool_use_id: message.toolUseID as string,
          tool_name: hb.toolName,
          parent_tool_use_id: message.parentToolUseID as string,
          elapsed_time_seconds: hb.elapsedTimeSeconds,
          heartbeat: true,
          session_id: getSessionId(),
          uuid: message.uuid,
        }
      }
      break
    }
    case 'user': {
      const metaEntries = buildToolResultMetaForMessage(message)
      for (const _ of normalizeMessages([message])) {
        const msgContent = _.type === 'user' ? _.message?.content : undefined
        const contentIds = new Set(
          Array.isArray(msgContent)
            ? msgContent
                .filter(
                  (b): b is { type: 'tool_result'; tool_use_id: string } =>
                    typeof b === 'object' &&
                    b !== null &&
                    (b as { type?: unknown }).type === 'tool_result' &&
                    typeof (b as { tool_use_id?: unknown }).tool_use_id ===
                      'string',
                )
                .map(b => b.tool_use_id)
            : [],
        )
        const matchedMeta = metaEntries.filter(m => contentIds.has(m.id))
        yield {
          type: 'user',
          message: _.message,
          parent_tool_use_id: null,
          session_id: getSessionId(),
          uuid: _.uuid,
          timestamp: _.timestamp,
          isSynthetic: _.isMeta || _.isVisibleInTranscriptOnly,
          tool_use_result: _.mcpMeta
            ? {
                content: _.toolUseResult,
                ...(_.mcpMeta as Record<string, unknown>),
              }
            : _.toolUseResult,
          ...(matchedMeta.length > 0 && { tool_result_meta: matchedMeta }),
        } as SDKMessage
      }
      return
    }
    default:
    // yield nothing
  }
}

export async function* handleOrphanedPermission(
  orphanedPermission: OrphanedPermission,
  tools: Tools,
  mutableMessages: Message[],
  processUserInputContext: ProcessUserInputContext,
): AsyncGenerator<SDKMessage, void, unknown> {
  const persistSession = !isSessionPersistenceDisabled()
  const { permissionResult, assistantMessage } = orphanedPermission
  const toolUseID = (permissionResult as { toolUseID?: string }).toolUseID

  if (!toolUseID) {
    return
  }

  const content = assistantMessage.message.content
  let toolUseBlock: ToolUseBlock | undefined
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type === 'tool_use' && block.id === toolUseID) {
        toolUseBlock = block as ToolUseBlock
        break
      }
    }
  }

  if (!toolUseBlock) {
    return
  }

  const toolName = toolUseBlock.name
  const toolInput = toolUseBlock.input

  const toolDefinition = findToolByName(tools, toolName)
  if (!toolDefinition) {
    return
  }

  // Create ToolUseBlock with the updated input if permission was allowed
  let finalInput = toolInput
  if (permissionResult.behavior === 'allow') {
    const allowResult = permissionResult as {
      behavior: 'allow'
      updatedInput?: unknown
    }
    if (allowResult.updatedInput !== undefined) {
      finalInput = allowResult.updatedInput
    } else {
      logForDebugging(
        `Orphaned permission for ${toolName}: updatedInput is undefined, falling back to original tool input`,
        { level: 'warn' },
      )
    }
  }
  const finalToolUseBlock: ToolUseBlock = {
    ...toolUseBlock,
    input: finalInput,
  }

  const canUseTool: CanUseToolFn = (async () => {
    if (permissionResult.behavior === 'allow') {
      return {
        behavior: 'allow' as const,
        updatedInput: (
          permissionResult as { updatedInput?: Record<string, unknown> }
        ).updatedInput,
        decisionReason: {
          type: 'mode' as const,
          mode: 'default' as const,
        },
      }
    }
    return {
      behavior: 'deny' as const,
      message: (permissionResult as { message?: string }).message,
      decisionReason: {
        type: 'mode' as const,
        mode: 'default' as const,
      },
    }
  }) as CanUseToolFn

  // Add the assistant message with tool_use to messages BEFORE executing
  // so the conversation history is complete (tool_use -> tool_result).
  //
  // On CCR resume, mutableMessages is seeded from the transcript and may already
  // contain this tool_use. Pushing again would make normalizeMessagesForAPI merge
  // same-ID assistants (concatenating content) and produce a duplicate tool_use
  // ID, which the API rejects with "tool_use ids must be unique".
  //
  // Check for the specific tool_use_id rather than message.id: streaming yields
  // each content block as a separate AssistantMessage sharing one message.id, so
  // a [text, tool_use] response lands as two entries. filterUnresolvedToolUses may
  // strip the tool_use entry but keep the text one; an id-based check would then
  // wrongly skip the push while runTools below still executes, orphaning the result.
  const alreadyPresent = mutableMessages.some(
    m =>
      m.type === 'assistant' &&
      Array.isArray(m.message!.content) &&
      m.message!.content.some(
        b => b.type === 'tool_use' && 'id' in b && b.id === toolUseID,
      ),
  )
  if (!alreadyPresent) {
    mutableMessages.push(assistantMessage)
    if (persistSession) {
      await recordTranscript(mutableMessages)
    }
  }

  const sdkAssistantMessage: SDKMessage = {
    ...assistantMessage,
    session_id: getSessionId(),
    parent_tool_use_id: null,
  } as SDKMessage
  yield sdkAssistantMessage

  // Execute the tool - errors are handled internally by runToolUse
  const isOrphanedDeny = permissionResult.behavior === 'deny'
  let yieldedToolResult = false
  for await (const update of runTools(
    [finalToolUseBlock],
    [assistantMessage],
    canUseTool,
    processUserInputContext,
  )) {
    if (update.message) {
      yieldedToolResult = true
      // Gold 334 #23 (`Fe` / `Yt` / `qFr`): when an orphaned permission prompt
      // in a restarted session was declined, tag the resulting error message as
      // not started / user-rejected so summary lines never count it as done.
      const annotatedMessage =
        isOrphanedDeny && update.message.type === 'user'
          ? ({
              ...update.message,
              toolDenialKind: 'user-rejected',
              toolCallEnded: 'not_started',
              permissionDecision: {
                decision: 'reject',
                source: 'user_reject',
              },
            } as Message)
          : update.message
      mutableMessages.push(annotatedMessage)
      if (persistSession) {
        await recordTranscript(mutableMessages)
      }

      const metaEntries = buildToolResultMetaForMessage(annotatedMessage)
      const sdkMessage: SDKMessage = {
        ...annotatedMessage,
        session_id: getSessionId(),
        parent_tool_use_id: null,
        ...(metaEntries.length > 0 && { tool_result_meta: metaEntries }),
      } as SDKMessage

      yield sdkMessage
    }
  }
  // Official 2.1.333 (#255): if an orphaned/late permission tool call was
  // skipped without yielding a tool_result, emit an explicit is_error sentinel
  // so Claude never mistakes it for a completed call returning nothing.
  if (!yieldedToolResult) {
    const skippedBlock = buildSkippedLatePermissionToolResult(
      toolUseID,
      toolName,
    )
    const skippedMessage = createUserMessage({
      content: [skippedBlock],
    })
    const annotatedSkipped = {
      ...skippedMessage,
      toolDenialKind: 'cancelled',
      toolCallEnded: 'not_started' as const,
    } as Message
    mutableMessages.push(annotatedSkipped)
    if (persistSession) {
      await recordTranscript(mutableMessages)
    }
    const metaEntries = buildToolResultMetaForMessage(annotatedSkipped)
    yield {
      ...annotatedSkipped,
      session_id: getSessionId(),
      parent_tool_use_id: null,
      ...(metaEntries.length > 0 && { tool_result_meta: metaEntries }),
    } as SDKMessage
  }
}

function isHookDeferredToolAttachment(
  attachment: unknown,
): attachment is HookDeferredToolAttachment {
  return (
    typeof attachment === 'object' &&
    attachment !== null &&
    (attachment as { type?: string }).type === 'hook_deferred_tool'
  )
}

/** Official `$2l` tail window (1 MiB). */
export const DEFERRED_TOOL_TAIL_BYTES = 1048576

/**
 * Official `$2l` — last unresolved `hook_deferred_tool` in the transcript
 * tail. storageV5 `RQi` arm is intentionally not ported.
 */
export async function scanDeferredToolUseFromTranscriptTail(
  transcriptPath: string,
): Promise<HookDeferredToolAttachment | null> {
  try {
    const { open } = await import('fs/promises')
    const handle = await open(transcriptPath, 'r')
    try {
      const st = await handle.stat()
      let content: string
      let bytesRead: number
      const bytesTotal = st.size
      if (st.size === 0) {
        content = ''
        bytesRead = 0
      } else {
        const offset = Math.max(0, st.size - DEFERRED_TOOL_TAIL_BYTES)
        const len = st.size - offset
        const buf = Buffer.allocUnsafe(len)
        let filled = 0
        while (filled < len) {
          const { bytesRead: n } = await handle.read(
            buf,
            filled,
            len - filled,
            offset + filled,
          )
          if (n === 0) break
          filled += n
        }
        content = buf.toString('utf8', 0, filled)
        bytesRead = filled
      }
      const lines = content.split('\n')
      if (bytesRead < bytesTotal) lines.shift()
      let found: HookDeferredToolAttachment | undefined
      let foundAt = -1
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim()
        if (!line.includes('"hook_deferred_tool"')) continue
        const parsed = safeParseJSON(line) as {
          type?: string
          attachment?: HookDeferredToolAttachment
        } | null
        if (
          parsed?.type === 'attachment' &&
          isHookDeferredToolAttachment(parsed.attachment)
        ) {
          found = parsed.attachment
          foundAt = i
          break
        }
      }
      if (!found) return null
      const needle = `"tool_use_id":"${found.toolUseID}"`
      for (let i = foundAt + 1; i < lines.length; i++) {
        if (lines[i]!.includes(needle)) return null
      }
      return found
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/** leftover Ld — walk official toolAliases before findToolByName. */
export function findToolByNameWithAliases(
  tools: Tools,
  name: string,
  aliases?: Record<string, string>,
  visited?: Set<string>,
): ReturnType<typeof findToolByName> {
  if (
    aliases &&
    Object.hasOwn(aliases, name) &&
    aliases[name] !== name &&
    !visited?.has(name)
  ) {
    const nextVisited = visited ?? new Set<string>()
    nextVisited.add(name)
    return findToolByNameWithAliases(
      tools,
      aliases[name]!,
      aliases,
      nextVisited,
    )
  }
  return findToolByName(tools, name)
}

export function findUnresolvedDeferredToolUse(
  messages: readonly Message[],
): HookDeferredToolAttachment | undefined {
  const found = messages.findLast(
    m => m.type === 'attachment' && isHookDeferredToolAttachment(m.attachment),
  )
  if (!found || found.type !== 'attachment') return
  if (!isHookDeferredToolAttachment(found.attachment)) return
  const attachment = found.attachment
  const toolUseID = attachment.toolUseID
  const resolved = messages.some(m => {
    if (m.type !== 'user') return false
    const content = m.message?.content
    if (!Array.isArray(content)) return false
    return content.some(
      block =>
        typeof block === 'object' &&
        block !== null &&
        'type' in block &&
        block.type === 'tool_result' &&
        'tool_use_id' in block &&
        block.tool_use_id === toolUseID,
    )
  })
  if (resolved) return
  return attachment
}

/**
 * Official H8f — re-emit a PreToolUse-deferred tool_use on the original
 * trace (Zrp + Qrp around each runTools next()).
 *
 * Returns:
 * - `'unavailable'` when the tool is gone
 * - the new `hook_deferred_tool` attachment when the hook defers again
 * - `undefined` when the tool completed or the original tool_use is missing
 */
export async function* handleDeferredToolUse(
  deferred: HookDeferredToolAttachment,
  tools: Tools,
  mutableMessages: Message[],
  canUseTool: CanUseToolFn,
  processUserInputContext: ProcessUserInputContext,
): AsyncGenerator<
  SDKMessage,
  HookDeferredToolAttachment | 'unavailable' | undefined
> {
  if (
    !findToolByNameWithAliases(
      tools,
      deferred.toolName,
      processUserInputContext.options.toolAliases,
    )
  ) {
    logForDebugging(
      `Deferred tool resume: tool '${deferred.toolName}' is no longer available (MCP server disconnected or tool removed)`,
      { level: 'warn' },
    )
    return 'unavailable'
  }

  const currentMode =
    processUserInputContext.getAppState().toolPermissionContext.mode
  if (currentMode !== deferred.permissionMode) {
    logForDebugging(
      `Deferred tool resume: permissionMode mismatch (deferred under '${deferred.permissionMode}', resuming under '${currentMode}'). --resume does not restore permissionMode — pass --permission-mode ${deferred.permissionMode} to match.`,
      { level: 'warn' },
    )
  }

  const assistant = mutableMessages.findLast(
    m =>
      m.type === 'assistant' &&
      Array.isArray(m.message?.content) &&
      m.message.content.some(
        block => block.type === 'tool_use' && block.id === deferred.toolUseID,
      ),
  )
  if (!assistant || assistant.type !== 'assistant') {
    logForDebugging(
      `Deferred tool resume: tool_use ${deferred.toolUseID} not found in transcript`,
      { level: 'warn' },
    )
    return
  }
  const assistantMessage = assistant as AssistantMessage
  const content = assistantMessage.message?.content
  const toolUse = Array.isArray(content)
    ? content.find(
        block => block.type === 'tool_use' && block.id === deferred.toolUseID,
      )
    : undefined
  if (!toolUse || toolUse.type !== 'tool_use') return

  logForDebugging(
    `Deferred tool resume: re-emitting ${deferred.toolName} (${deferred.toolUseID}) through PreToolUse`,
  )

  const persistSession = !isSessionPersistenceDisabled()
  const otelCtx = extractTraceparentContext(deferred.traceparent)
  const iterator = runTools(
    [toolUse as ToolUseBlock],
    [assistantMessage],
    canUseTool,
    processUserInputContext,
  )[Symbol.asyncIterator]()

  let redeferred: HookDeferredToolAttachment | undefined
  try {
    while (true) {
      const step = await withOtelContext(otelCtx, () => iterator.next())
      if (step.done) break
      const update = step.value
      if (!update.message) continue
      mutableMessages.push(update.message)
      if (persistSession) {
        await recordTranscript(mutableMessages)
      }
      if (
        update.message.type === 'attachment' &&
        isHookDeferredToolAttachment(update.message.attachment)
      ) {
        redeferred = update.message.attachment
      }
      yield {
        ...update.message,
        session_id: getSessionId(),
        parent_tool_use_id: null,
      } as SDKMessage
    }
  } finally {
    await iterator.return?.(undefined)
  }
  return redeferred
}

/** densable P3e — token-cap partial-view system-reminder prefix. */
const PARTIAL_VIEW_SYSTEM_REMINDER_PREFIX =
  '<system-reminder>[Truncated: PARTIAL view — '

/**
 * densable yZt — coerce model-emitted string numbers to numbers for offset/limit.
 */
function coerceSemanticNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string') {
    const t = value.trim()
    if (/^[-+]?\d+(\.\d+)?$/.test(t)) {
      const n = Number(t)
      if (Number.isFinite(n)) return n
    }
  }
  return undefined
}

type ExtractedReadUse = {
  filePath: string
  offset: number | undefined
  limit: number | undefined
}

// Create a function to extract read files from messages
// densable Woo: include ranged Reads (offset/limit); mark isPartialView when
// token-cap truncated / read_truncation_notice / PARTIAL view reminder.
export function extractReadFilesFromMessages(
  messages: Message[],
  cwd: string,
  maxSize: number = ASK_READ_FILE_STATE_CACHE_SIZE,
): FileStateCache {
  const cache = createFileStateCacheWithSizeLimit(maxSize)

  // First pass: find all FileReadTool/FileWriteTool/FileEditTool uses in assistant messages
  const fileReadToolUseIds = new Map<string, ExtractedReadUse>() // toolUseId -> read meta
  const fileWriteToolUseIds = new Map<
    string,
    { filePath: string; content: string }
  >() // toolUseId -> { filePath, content }
  const fileEditToolUseIds = new Map<string, string>() // toolUseId -> filePath
  // densable: attachment.type === 'read_truncation_notice' → mark partial
  const truncatedReadToolUseIds = new Set<string>()

  for (const message of messages) {
    if (
      message.type === 'attachment' &&
      (message as { attachment?: { type?: string; toolUseID?: string } })
        .attachment?.type === 'read_truncation_notice'
    ) {
      const id = (message as { attachment?: { toolUseID?: string } }).attachment
        ?.toolUseID
      if (typeof id === 'string') truncatedReadToolUseIds.add(id)
      continue
    }
    if (
      message.type === 'assistant' &&
      Array.isArray(message.message!.content)
    ) {
      for (const content of message.message!.content) {
        if (
          content.type === 'tool_use' &&
          content.name === FILE_READ_TOOL_NAME
        ) {
          // densable Uoo/yZt: accept full and ranged reads (offset/limit)
          const input = content.input as FileReadInput | undefined
          const offset = coerceSemanticNumber(input?.offset)
          const limit = coerceSemanticNumber(input?.limit)
          const offsetOk =
            offset === undefined ||
            (typeof offset === 'number' &&
              Number.isInteger(offset) &&
              offset >= 0)
          const limitOk =
            limit === undefined ||
            (typeof limit === 'number' && Number.isInteger(limit) && limit >= 1)
          if (typeof input?.file_path === 'string' && offsetOk && limitOk) {
            const absolutePath = expandPath(input.file_path, cwd)
            fileReadToolUseIds.set(content.id, {
              filePath: absolutePath,
              offset,
              limit,
            })
          }
        } else if (
          content.type === 'tool_use' &&
          content.name === FILE_WRITE_TOOL_NAME
        ) {
          // densable #7 nst/AIr — only string file_path (resume may carry object)
          const filePath = getSafeToolFilePathFromRaw(content.input)
          const rawContent =
            content.input &&
            typeof content.input === 'object' &&
            content.input !== null
              ? (content.input as { content?: unknown }).content
              : undefined
          if (
            filePath !== undefined &&
            rawContent !== undefined &&
            rawContent !== null
          ) {
            const absolutePath = expandPath(filePath, cwd)
            fileWriteToolUseIds.set(content.id, {
              filePath: absolutePath,
              content: coerceToolContentToString(rawContent),
            })
          }
        } else if (
          content.type === 'tool_use' &&
          content.name === FILE_EDIT_TOOL_NAME
        ) {
          // densable #7 nst/AIr — typeof string gate before expandPath
          const filePath = getSafeToolFilePathFromRaw(content.input)
          if (filePath !== undefined) {
            const absolutePath = expandPath(filePath, cwd)
            fileEditToolUseIds.set(content.id, absolutePath)
          }
        }
      }
    }
  }

  // Second pass: find corresponding tool results and extract content
  for (const message of messages) {
    if (message.type === 'user' && Array.isArray(message.message!.content)) {
      for (const content of message.message!.content) {
        if (content.type === 'tool_result' && content.tool_use_id) {
          // Handle Read tool results (densable Woo)
          const readUse = fileReadToolUseIds.get(content.tool_use_id)
          if (
            readUse &&
            content.is_error !== true &&
            typeof content.content === 'string' &&
            !content.content.startsWith(FILE_UNCHANGED_STUB)
          ) {
            const msg = message as {
              timestamp?: string | number
              toolUseResult?: { file?: { truncatedByTokenCap?: boolean } }
            }
            const isPartialView =
              msg.toolUseResult?.file?.truncatedByTokenCap === true ||
              truncatedReadToolUseIds.has(content.tool_use_id) ||
              content.content.startsWith(PARTIAL_VIEW_SYSTEM_REMINDER_PREFIX)

            // Remove system-reminder blocks from the content
            const processedContent = content.content.replace(
              /<system-reminder>[\s\S]*?<\/system-reminder>/g,
              '',
            )

            // Extract the actual file content from the tool result
            // Tool results for text files contain line numbers, we need to strip those
            const fileContent = processedContent
              .split('\n')
              .map(stripLineNumberPrefix)
              .join('\n')
              .trim()

            // Cache the file content with the message timestamp
            // densable: offset:u.offset??1, limit:u.limit, isPartialView when truncated
            if (msg.timestamp) {
              const timestamp = new Date(msg.timestamp).getTime()
              cache.set(readUse.filePath, {
                content: fileContent,
                timestamp,
                offset: readUse.offset ?? 1,
                limit: readUse.limit,
                ...(isPartialView ? { isPartialView: true } : {}),
              })
            }
          }

          // Handle Write tool results - use content from the tool input
          const writeToolData = fileWriteToolUseIds.get(content.tool_use_id)
          if (writeToolData && message.timestamp) {
            const timestamp = new Date(
              message.timestamp as string | number,
            ).getTime()
            cache.set(writeToolData.filePath, {
              content: writeToolData.content,
              timestamp,
              offset: undefined,
              limit: undefined,
            })
          }

          // Handle Edit tool results — post-edit content isn't in the
          // tool_use input (only old_string/new_string) nor fully in the
          // result (only a snippet). Read from disk now, using actual mtime
          // so getChangedFiles's mtime check passes on the next turn.
          //
          // Callers seed the cache once at process start (print.ts --resume,
          // Cowork cold-restart per turn), so disk content at extraction time
          // IS the post-edit state. No dedup: processing every Edit preserves
          // last-wins semantics when Read/Write interleave (Edit→Read→Edit).
          const editFilePath = fileEditToolUseIds.get(content.tool_use_id)
          if (editFilePath && content.is_error !== true) {
            try {
              const { content: diskContent } =
                readFileSyncWithMetadata(editFilePath)
              cache.set(editFilePath, {
                content: diskContent,
                timestamp: getFileModificationTime(editFilePath),
                offset: undefined,
                limit: undefined,
              })
            } catch (e: unknown) {
              if (!isFsInaccessible(e)) {
                throw e
              }
              // File deleted or inaccessible since the Edit — skip
            }
          }
        }
      }
    } else if (
      message.type === 'attachment' &&
      message.attachment?.type === 'edited_text_file'
    ) {
      const att = message.attachment as {
        filename?: string
        rereadEntry?: { timestamp: number; isPartialView?: boolean }
      }
      if (typeof att.filename === 'string' && att.rereadEntry) {
        const absolutePath = expandPath(att.filename, cwd)
        cache.set(absolutePath, {
          content: '',
          timestamp: att.rereadEntry.timestamp,
          offset: 1,
          limit: undefined,
          isPartialView: att.rereadEntry.isPartialView,
        })
      }
    }
  }

  return cache
}

/**
 * Extract the top-level CLI tools used in BashTool calls from message history.
 * Returns a deduplicated set of command names (e.g. 'vercel', 'aws', 'git').
 */
export function extractBashToolsFromMessages(messages: Message[]): Set<string> {
  const tools = new Set<string>()
  for (const command of iterBashCommandsFromMessages(messages)) {
    const cmd = extractCliName(command)
    if (cmd) tools.add(cmd)
  }
  return tools
}

/**
 * Official Ng8: extract bare hostnames from https?:// URLs in Bash commands
 * this session. Case-folded, userinfo/port stripped.
 */
export function extractBashHostsFromMessages(messages: Message[]): Set<string> {
  const hosts = new Set<string>()
  for (const command of iterBashCommandsFromMessages(messages)) {
    for (const host of extractHostsFromCommand(command)) {
      hosts.add(host)
    }
  }
  return hosts
}

function* iterBashCommandsFromMessages(
  messages: Message[],
): Generator<string, void, unknown> {
  for (const message of messages) {
    if (
      message.type === 'assistant' &&
      Array.isArray(message.message!.content)
    ) {
      for (const content of message.message!.content) {
        if (
          content.type === 'tool_use' &&
          (content.name === BASH_TOOL_NAME ||
            content.name === POWERSHELL_TOOL_NAME)
        ) {
          const { input } = content
          if (
            typeof input !== 'object' ||
            input === null ||
            !('command' in input) ||
            typeof input.command !== 'string'
          ) {
            continue
          }
          yield input.command
        }
      }
    }
  }
}

const STRIPPED_COMMANDS = new Set(['sudo'])

/** Official MwK host capture from bash command text. */
const BASH_URL_HOST_RE = /https?:\/\/([^\s/?#'"`<>\\)\];&|(,]+)/gi

/**
 * Extract bare hostnames from URL-like tokens in a bash command string.
 * Official Py3: lowercase, strip userinfo (`user@host`), strip port.
 */
export function extractHostsFromCommand(command: string | undefined): string[] {
  if (!command) return []
  const hosts: string[] = []
  BASH_URL_HOST_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = BASH_URL_HOST_RE.exec(command)) !== null) {
    let host = match[1]!.toLowerCase()
    const at = host.lastIndexOf('@')
    if (at !== -1) host = host.slice(at + 1)
    const colon = host.indexOf(':')
    if (colon !== -1) host = host.slice(0, colon)
    if (host) hosts.push(host)
  }
  return hosts
}

/**
 * Extract the actual CLI name from a bash command string, skipping
 * env var assignments (e.g. `FOO=bar vercel` → `vercel`) and prefixes
 * in STRIPPED_COMMANDS.
 */
function extractCliName(command: string | undefined): string | undefined {
  if (!command) return undefined
  const tokens = command.trim().split(/\s+/)
  for (const token of tokens) {
    if (/^[A-Za-z_]\w*=/.test(token)) continue
    if (STRIPPED_COMMANDS.has(token)) continue
    return token
  }
  return undefined
}

/**
 * Official 2.1.333 (#255): build an explicit `is_error: true` tool_result block
 * when a read-only MCP tool call is skipped after a late permission answer in a
 * cloud session, so Claude never mistakes it for a completed call returning nothing.
 */
export function buildSkippedLatePermissionToolResult(
  toolUseId: string,
  toolName: string,
): {
  type: 'tool_result'
  tool_use_id: string
  is_error: true
  content: string
} {
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    is_error: true,
    content: `The call to ${toolName} was not run because its turn was superseded after a late permission answer. If the result is still needed, call it again.`,
  }
}

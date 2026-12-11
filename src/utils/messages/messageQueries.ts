/**
 * Message text/tag extraction, compact boundary queries, and tool-call / visibility predicates.
 */

import type {
  ContentBlockParam,
  ToolResultBlockParam,
  ToolUseBlock,
} from '@anthropic-ai/sdk/resources/index.mjs'
import { feature } from 'bun:bundle'
import type { DeepImmutable } from 'src/types/utils.js'
import { NO_CONTENT_MESSAGE } from '../../constants/messages.js'
import { COMMAND_ARGS_TAG, COMMAND_NAME_TAG } from '../../constants/xml.js'
import type {
  AssistantMessage,
  Message,
  NormalizedMessage,
  SystemCompactBoundaryMessage,
  SystemLocalCommandMessage,
  UserMessage,
} from '../../types/message.js'
import { stripIdeContextTags } from '../displayTags.js'
import { escapeRegExp } from '../stringUtils.js'
import {
  INTERRUPT_MESSAGE_FOR_TOOL_USE,
  isSyntheticApiErrorMessage,
} from './constants.js'
import { isMetaVisibleOrigin } from './originFraming.js'

/**
 * densable jpo — last assistant texts for external-editor context.
 * Walks backward, stops at a real user turn, caps 8 messages / 64KiB.
 */
export function collectLastAssistantTextsForEditor(
  messages: readonly Message[],
  maxMessages = 8,
  maxBytes = 65536,
  { noStatusAfterApiError = false }: { noStatusAfterApiError?: boolean } = {},
): { messages: string[]; capped: boolean } {
  const out: string[] = []
  let bytes = 0
  let capped = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue
    if (msg.type === 'assistant') {
      if (noStatusAfterApiError && isSyntheticApiErrorMessage(msg)) {
        if (out.length === 0) return { messages: [], capped: false }
        break
      }
      const text = getAssistantMessageText(msg)
      if (!text) continue
      const size = Buffer.byteLength(text, 'utf8')
      if (
        out.length >= maxMessages ||
        (out.length > 0 && bytes + size > maxBytes)
      ) {
        capped = true
        break
      }
      out.push(text)
      bytes += size
      continue
    }
    if (msg.type === 'user') {
      const content = msg.message?.content
      if (
        typeof content !== 'string' &&
        content?.some(b => b.type === 'tool_result')
      ) {
        continue
      }
      if ('isMeta' in msg && msg.isMeta) continue
      break
    }
  }
  out.reverse()
  return { messages: out, capped }
}

export function getLastAssistantMessage(
  messages: Message[],
): AssistantMessage | undefined {
  // findLast exits early from the end — much faster than filter + last for
  // large message arrays (called on every REPL render via useFeedbackSurvey).
  return messages.findLast(
    (msg): msg is AssistantMessage => msg.type === 'assistant',
  )
}

/**
 * Official 2.1.339 (#34): return the latest assistant message in the current
 * turn only, stopping at the most recent real user prompt boundary (skipping
 * `tool_result` and `isMeta` user messages). Prevents Stop/SubagentStop hooks
 * from receiving an earlier turn's reply in `last_assistant_message` when the
 * current turn ends with no assistant reply or no text.
 */
export function getLastAssistantMessageInCurrentTurn(
  messages: readonly Message[],
): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue
    if (msg.type === 'assistant') {
      return msg as AssistantMessage
    }
    if (msg.type === 'user') {
      const content = msg.message?.content
      if (
        typeof content !== 'string' &&
        content?.some(b => b.type === 'tool_result')
      ) {
        continue
      }
      if ('isMeta' in msg && msg.isMeta) continue
      return undefined
    }
  }
  return undefined
}

export function hasToolCallsInLastAssistantTurn(messages: Message[]): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message && message.type === 'assistant') {
      const assistantMessage = message as AssistantMessage
      const content = assistantMessage.message.content
      if (Array.isArray(content)) {
        return content.some(block => block.type === 'tool_use')
      }
    }
  }
  return false
}

export function extractTag(html: string, tagName: string): string | null {
  if (!html.trim() || !tagName.trim()) {
    return null
  }

  const escapedTag = escapeRegExp(tagName)

  // Create regex pattern that handles:
  // 1. Self-closing tags
  // 2. Tags with attributes
  // 3. Nested tags of the same type
  // 4. Multiline content
  const pattern = new RegExp(
    `<${escapedTag}(?:\\s+[^>]*)?>` + // Opening tag with optional attributes
      '([\\s\\S]*?)' + // Content (non-greedy match)
      `<\\/${escapedTag}>`, // Closing tag
    'gi',
  )

  let match
  let depth = 0
  let lastIndex = 0
  const openingTag = new RegExp(`<${escapedTag}(?:\\s+[^>]*?)?>`, 'gi')
  const closingTag = new RegExp(`<\\/${escapedTag}>`, 'gi')

  while ((match = pattern.exec(html)) !== null) {
    // Check for nested tags
    const content = match[1]
    const beforeMatch = html.slice(lastIndex, match.index)

    // Reset depth counter
    depth = 0

    // Count opening tags before this match
    openingTag.lastIndex = 0
    while (openingTag.exec(beforeMatch) !== null) {
      depth++
    }

    // Count closing tags before this match
    closingTag.lastIndex = 0
    while (closingTag.exec(beforeMatch) !== null) {
      depth--
    }

    // Only include content if we're at the correct nesting level
    if (depth === 0 && content) {
      return content
    }

    lastIndex = match.index + match[0].length
  }

  return null
}

export function isNotEmptyMessage(message: Message): boolean {
  if (
    message.type === 'progress' ||
    message.type === 'attachment' ||
    message.type === 'system'
  ) {
    return true
  }

  const msg = message.message
  if (!msg) return true

  if (typeof msg.content === 'string') {
    return msg.content.trim().length > 0
  }

  if (!msg.content || msg.content.length === 0) {
    return false
  }

  // Skip multi-block messages for now
  if (msg.content.length > 1) {
    return true
  }

  if (msg.content[0]!.type !== 'text') {
    return true
  }

  return (
    (msg.content[0] as { text: string }).text.trim().length > 0 &&
    (msg.content[0] as { text: string }).text !== NO_CONTENT_MESSAGE &&
    (msg.content[0] as { text: string }).text !== INTERRUPT_MESSAGE_FOR_TOOL_USE
  )
}

export function isSystemLocalCommandMessage(
  message: Message,
): message is SystemLocalCommandMessage {
  return message.type === 'system' && message.subtype === 'local_command'
}

export function filterUnresolvedToolUses(
  messages: Message[],
  /** Official `utn` second arg — `$2l` deferred tool_use IDs stay unresolved. */
  preserveToolUseIds?: Set<string>,
): Message[] {
  // Collect all tool_use IDs and tool_result IDs directly from message content blocks.
  // This avoids calling normalizeMessages() which generates new UUIDs — if those
  // normalized messages were returned and later recorded to the transcript JSONL,
  // the UUID dedup would not catch them, causing exponential transcript growth on
  // every session resume.
  const toolUseIds = new Set<string>()
  const toolResultIds = new Set<string>()

  for (const msg of messages) {
    if (msg.type !== 'user' && msg.type !== 'assistant') continue
    const content = msg.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content as Array<{
      type: string
      id?: string
      tool_use_id?: string
    }>) {
      if (block.type === 'tool_use') {
        toolUseIds.add(block.id!)
      }
      if (block.type === 'tool_result') {
        toolResultIds.add(block.tool_use_id!)
      }
    }
  }

  const unresolvedIds = new Set(
    [...toolUseIds].filter(
      id => !toolResultIds.has(id) && !preserveToolUseIds?.has(id),
    ),
  )

  if (unresolvedIds.size === 0) {
    return messages
  }

  // Filter out assistant messages whose tool_use blocks are all unresolved
  return messages.filter(msg => {
    if (msg.type !== 'assistant') return true
    const content = msg.message?.content
    if (!Array.isArray(content)) return true
    const toolUseBlockIds: string[] = []
    for (const b of content as Array<{ type: string; id?: string }>) {
      if (b.type === 'tool_use') {
        toolUseBlockIds.push(b.id!)
      }
    }
    if (toolUseBlockIds.length === 0) return true
    // Remove message only if ALL its tool_use blocks are unresolved
    return !toolUseBlockIds.every(id => unresolvedIds.has(id))
  })
}

export function getAssistantMessageText(message: Message): string | null {
  if (message.type !== 'assistant') {
    return null
  }

  // For content blocks array, extract and concatenate text blocks
  if (Array.isArray(message.message?.content)) {
    return (
      (message.message?.content as Array<{ type: string; text?: string }>)
        .filter(block => block.type === 'text')
        .map(block => block.text ?? '')
        .join('\n')
        .trim() || null
    )
  }
  return null
}

export function getUserMessageText(
  message: Message | NormalizedMessage,
): string | null {
  if (message.type !== 'user') {
    return null
  }

  const content = message.message?.content

  return getContentText(content as string | ContentBlockParam[])
}

export function textForResubmit(
  msg: UserMessage,
): { text: string; mode: 'bash' | 'prompt' } | null {
  const content = getUserMessageText(msg)
  if (content === null) return null
  const bash = extractTag(content, 'bash-input')
  if (bash) return { text: bash, mode: 'bash' }
  const cmd = extractTag(content, COMMAND_NAME_TAG)
  if (cmd) {
    const args = extractTag(content, COMMAND_ARGS_TAG) ?? ''
    return { text: `${cmd} ${args}`, mode: 'prompt' }
  }
  return { text: stripIdeContextTags(content), mode: 'prompt' }
}

/**
 * Extract text from an array of content blocks, joining text blocks with the
 * given separator. Works with ContentBlock, ContentBlockParam, BetaContentBlock,
 * and their readonly/DeepImmutable variants via structural typing.
 */
export function extractTextContent(
  blocks: readonly { readonly type: string }[],
  separator = '',
): string {
  return blocks
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map(b => b.text)
    .join(separator)
}

export function getContentText(
  content: string | DeepImmutable<Array<ContentBlockParam>>,
): string | null {
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    return extractTextContent(content, '\n').trim() || null
  }
  return null
}

/**
 * Checks if a message is a compact boundary marker
 */
export function isCompactBoundaryMessage(
  message: Message | NormalizedMessage,
): message is SystemCompactBoundaryMessage {
  return message?.type === 'system' && message.subtype === 'compact_boundary'
}

/**
 * Finds the index of the last compact boundary marker in the messages array
 * @returns The index of the last compact boundary, or -1 if none found
 */
export function findLastCompactBoundaryIndex<
  T extends Message | NormalizedMessage,
>(messages: T[]): number {
  // Scan backwards to find the most recent compact boundary
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message && isCompactBoundaryMessage(message)) {
      return i
    }
  }
  return -1 // No boundary found
}

/**
 * Returns messages from the last compact boundary onward (including the boundary).
 * If no boundary exists, returns all messages.
 *
 * Also filters snipped messages by default (when HISTORY_SNIP is enabled) —
 * the REPL keeps full history for UI scrollback, so model-facing paths need
 * both compact-slice AND snip-filter applied. Pass `{ includeSnipped: true }`
 * to opt out (e.g., REPL.tsx fullscreen compact handler which preserves
 * snipped messages in scrollback).
 *
 * Note: The boundary itself is a system message and will be filtered by normalizeMessagesForAPI.
 */
export function getMessagesAfterCompactBoundary<
  T extends Message | NormalizedMessage,
>(messages: T[], options?: { includeSnipped?: boolean }): T[] {
  const boundaryIndex = findLastCompactBoundaryIndex(messages)
  const sliced = boundaryIndex === -1 ? messages : messages.slice(boundaryIndex)
  if (!options?.includeSnipped && feature('HISTORY_SNIP')) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { projectSnippedView } =
      require('../../services/compact/snipProjection.js') as typeof import('../../services/compact/snipProjection.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    return projectSnippedView(sliced as Message[]) as T[]
  }
  return sliced
}

/**
 * densable IDd — user messages visible in the transcript UI.
 * Meta users show only when Ace(origin) (peer/channel/observer/…).
 * isVisibleInTranscriptOnly hidden unless transcript mode.
 */
export function shouldShowUserMessage(
  message: NormalizedMessage,
  isTranscriptMode: boolean,
): boolean {
  if (message.type !== 'user') return true
  if (message.isMeta) {
    // densable Ace: channel / observer / observer-activity / peer(senderTaskId)
    // stay visible despite isMeta (brief + default transcript).
    if (
      isMetaVisibleOrigin(
        message.origin as { kind?: string; senderTaskId?: string } | undefined,
      )
    ) {
      return true
    }
    return false
  }
  if (message.isVisibleInTranscriptOnly && !isTranscriptMode) return false
  return true
}

export function isThinkingMessage(message: Message): boolean {
  if (message.type !== 'assistant') return false
  if (!Array.isArray(message.message?.content)) return false
  return (message.message?.content as Array<{ type: string }>).every(
    block => block.type === 'thinking' || block.type === 'redacted_thinking',
  )
}

/**
 * Count total calls to a specific tool in message history
 * Stops early at maxCount for efficiency
 */
export function countToolCalls(
  messages: Message[],
  toolName: string,
  maxCount?: number,
): number {
  let count = 0
  for (const msg of messages) {
    if (!msg) continue
    if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
      const hasToolUse = (
        msg.message?.content as Array<{ type: string; name?: string }>
      ).some(
        (block): block is ToolUseBlock =>
          block.type === 'tool_use' && block.name === toolName,
      )
      if (hasToolUse) {
        count++
        if (maxCount && count >= maxCount) {
          return count
        }
      }
    }
  }
  return count
}

/**
 * Check if the most recent tool call succeeded (has result without is_error)
 * Searches backwards for efficiency.
 */
export function hasSuccessfulToolCall(
  messages: Message[],
  toolName: string,
): boolean {
  // Search backwards to find most recent tool_use for this tool
  let mostRecentToolUseId: string | undefined
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue
    if (msg.type === 'assistant' && Array.isArray(msg.message?.content)) {
      const toolUse = (
        msg.message?.content as Array<{
          type: string
          name?: string
          id?: string
        }>
      ).find(
        (block): block is ToolUseBlock =>
          block.type === 'tool_use' && block.name === toolName,
      )
      if (toolUse) {
        mostRecentToolUseId = toolUse.id
        break
      }
    }
  }

  if (!mostRecentToolUseId) return false

  // Find the corresponding tool_result (search backwards)
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue
    if (msg.type === 'user' && Array.isArray(msg.message?.content)) {
      const toolResult = (
        msg.message?.content as Array<{
          type: string
          tool_use_id?: string
          is_error?: boolean
        }>
      ).find(
        (block): block is ToolResultBlockParam =>
          block.type === 'tool_result' &&
          block.tool_use_id === mostRecentToolUseId,
      )
      if (toolResult) {
        // Success if is_error is false or undefined
        return toolResult.is_error !== true
      }
    }
  }

  // Tool called but no result yet (shouldn't happen in practice)
  return false
}

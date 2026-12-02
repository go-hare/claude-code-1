/**
 * Transforms SDK messages for streamlined output mode.
 *
 * Streamlined mode is a compact output format that:
 * - Keeps text messages intact
 * - Summarizes tool calls with cumulative counts (resets when text appears)
 * - Omits thinking content
 * - Strips tool list and model info from init messages
 */

import type { SDKAssistantMessage } from 'src/entrypoints/agentSdkTypes.js'
import type { StdoutMessage } from 'src/entrypoints/sdk/controlTypes.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import { GLOB_TOOL_NAME } from 'src/tools/GlobTool/prompt.js'
import { GREP_TOOL_NAME } from 'src/tools/GrepTool/prompt.js'
import { LIST_MCP_RESOURCES_TOOL_NAME } from 'src/tools/ListMcpResourcesTool/prompt.js'
import { LSP_TOOL_NAME } from 'src/tools/LSPTool/prompt.js'
import { NOTEBOOK_EDIT_TOOL_NAME } from 'src/tools/NotebookEditTool/constants.js'
import { TASK_STOP_TOOL_NAME } from 'src/tools/TaskStopTool/prompt.js'
import { WEB_SEARCH_TOOL_NAME } from 'src/tools/WebSearchTool/prompt.js'
import { extractTextContent } from 'src/utils/messages.js'
import { SHELL_TOOL_NAMES } from 'src/utils/shell/shellToolUtils.js'
import { capitalize } from 'src/utils/stringUtils.js'

type ToolCounts = {
  searches: number
  reads: number
  writes: number
  commands: number
  other: number
}

/**
 * Tool categories for summarization.
 */
const SEARCH_TOOLS = [
  GREP_TOOL_NAME,
  GLOB_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  LSP_TOOL_NAME,
]
const READ_TOOLS = [FILE_READ_TOOL_NAME, LIST_MCP_RESOURCES_TOOL_NAME]
const WRITE_TOOLS = [
  FILE_WRITE_TOOL_NAME,
  FILE_EDIT_TOOL_NAME,
  NOTEBOOK_EDIT_TOOL_NAME,
]
const COMMAND_TOOLS = [...SHELL_TOOL_NAMES, 'Tmux', TASK_STOP_TOOL_NAME]

function categorizeToolName(toolName: string): keyof ToolCounts {
  if (SEARCH_TOOLS.some(t => toolName.startsWith(t))) return 'searches'
  if (READ_TOOLS.some(t => toolName.startsWith(t))) return 'reads'
  if (WRITE_TOOLS.some(t => toolName.startsWith(t))) return 'writes'
  if (COMMAND_TOOLS.some(t => toolName.startsWith(t))) return 'commands'
  return 'other'
}

function createEmptyToolCounts(): ToolCounts {
  return {
    searches: 0,
    reads: 0,
    writes: 0,
    commands: 0,
    other: 0,
  }
}

/**
 * Generate a summary text for tool counts.
 */
function getToolSummaryText(counts: ToolCounts): string | undefined {
  const parts: string[] = []

  // Use similar phrasing to collapseReadSearch.ts
  if (counts.searches > 0) {
    parts.push(
      `searched ${counts.searches} ${counts.searches === 1 ? 'pattern' : 'patterns'}`,
    )
  }
  if (counts.reads > 0) {
    parts.push(`read ${counts.reads} ${counts.reads === 1 ? 'file' : 'files'}`)
  }
  if (counts.writes > 0) {
    parts.push(
      `wrote ${counts.writes} ${counts.writes === 1 ? 'file' : 'files'}`,
    )
  }
  if (counts.commands > 0) {
    parts.push(
      `ran ${counts.commands} ${counts.commands === 1 ? 'command' : 'commands'}`,
    )
  }
  if (counts.other > 0) {
    parts.push(`${counts.other} other ${counts.other === 1 ? 'tool' : 'tools'}`)
  }

  if (parts.length === 0) {
    return undefined
  }

  return capitalize(parts.join(', '))
}

/**
 * Count tool uses in an assistant message and add to existing counts,
 * recording each `tool_use.id -> category` so unrun/declined tool calls
 * reported in subsequent `user` tool_result messages can be subtracted (#23).
 */
function accumulateToolUses(
  message: SDKAssistantMessage,
  counts: ToolCounts,
  toolCategoryById?: Map<string, keyof ToolCounts>,
): void {
  const content = message.message!.content
  if (!Array.isArray(content)) {
    return
  }

  for (const block of content) {
    if (block.type === 'tool_use' && 'name' in block) {
      const category = categorizeToolName(block.name as string)
      counts[category]++
      if (toolCategoryById && typeof block.id === 'string') {
        toolCategoryById.set(block.id, category)
      }
    }
  }
}

const REJECTED_TOOL_USE_PREFIX =
  "The user doesn't want to proceed with this tool use."

/**
 * Gold 334 #23: identify tool_use_ids on a user message whose tool call never
 * ran (declined permission prompt, cancelled sibling call behind a declined
 * prompt in a restarted session, or `tool_result_meta` carrying
 * `non_execution_kind` / `call_ended: 'not_started'`).
 */
export function extractUnrunToolUseIdsFromUserMessage(
  message: StdoutMessage,
): string[] {
  if (message.type !== 'user') return []
  const ext = message as unknown as {
    message?: { content?: unknown }
    tool_result_meta?: Array<{
      id?: string
      non_execution_kind?: string
      call_ended?: string
      permission_decision?: { decision?: string }
    }>
    toolDenialKind?: string
    remoteToolDenialKind?: string
    toolCallEnded?: string
    toolUseResult?: unknown
  }
  const unrunIds = new Set<string>()
  if (Array.isArray(ext.tool_result_meta)) {
    for (const entry of ext.tool_result_meta) {
      if (
        typeof entry?.id === 'string' &&
        (entry.call_ended === 'not_started' ||
          typeof entry.non_execution_kind === 'string' ||
          entry.permission_decision?.decision === 'reject')
      ) {
        unrunIds.add(entry.id)
      }
    }
  }
  const content = ext.message?.content
  if (Array.isArray(content)) {
    const hasMessageLevelDenial =
      ext.toolCallEnded === 'not_started' ||
      typeof ext.toolDenialKind === 'string' ||
      typeof ext.remoteToolDenialKind === 'string' ||
      ext.toolUseResult === 'User rejected tool use'
    for (const block of content) {
      if (
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'tool_result' &&
        typeof (block as { tool_use_id?: unknown }).tool_use_id === 'string'
      ) {
        const tr = block as {
          tool_use_id: string
          is_error?: boolean
          content?: unknown
        }
        if (
          hasMessageLevelDenial ||
          (tr.is_error === true &&
            typeof tr.content === 'string' &&
            tr.content.startsWith(REJECTED_TOOL_USE_PREFIX))
        ) {
          unrunIds.add(tr.tool_use_id)
        }
      }
    }
  }
  return [...unrunIds]
}

/**
 * Create a stateful transformer that accumulates tool counts between text messages.
 * Tool counts reset when a message with text content is encountered.
 */
export function createStreamlinedTransformer(): (
  message: StdoutMessage,
) => StdoutMessage | null {
  let cumulativeCounts = createEmptyToolCounts()
  const toolCategoryById = new Map<string, keyof ToolCounts>()

  return function transformToStreamlined(
    message: StdoutMessage,
  ): StdoutMessage | null {
    switch (message.type) {
      case 'assistant': {
        const messageContent = (message as unknown as SDKAssistantMessage)
          .message
        const content = messageContent?.content
        const text = Array.isArray(content)
          ? extractTextContent(content, '\n').trim()
          : ''

        // Accumulate tool counts from this message
        accumulateToolUses(
          message as unknown as SDKAssistantMessage,
          cumulativeCounts,
          toolCategoryById,
        )

        if (text.length > 0) {
          // Text message: emit text only, reset counts
          cumulativeCounts = createEmptyToolCounts()
          toolCategoryById.clear()
          return {
            type: 'streamlined_text',
            text,
            session_id: message.session_id,
            uuid: message.uuid,
          }
        }

        // Tool-only message: emit cumulative tool summary
        const toolSummary = getToolSummaryText(cumulativeCounts)
        if (!toolSummary) {
          return null
        }

        return {
          type: 'streamlined_tool_use_summary',
          tool_summary: toolSummary,
          session_id: message.session_id,
          uuid: message.uuid,
        }
      }

      case 'user': {
        // Gold 334 #23: subtract tool calls that never ran (declined /
        // not_started) so subsequent summary lines do not count them as done.
        const unrunIds = extractUnrunToolUseIdsFromUserMessage(message)
        for (const id of unrunIds) {
          const category = toolCategoryById.get(id)
          if (category !== undefined) {
            cumulativeCounts[category] = Math.max(
              0,
              cumulativeCounts[category] - 1,
            )
            toolCategoryById.delete(id)
          }
        }
        return null
      }

      case 'result':
        // Keep result messages as-is (they have structured_output, permission_denials)
        return message

      case 'system':
      case 'stream_event':
      case 'tool_progress':
      case 'auth_status':
      case 'rate_limit_event':
      case 'control_response':
      case 'control_request':
      case 'control_cancel_request':
      case 'keep_alive':
        return null

      default:
        return null
    }
  }
}

/**
 * Check if a message should be included in streamlined output.
 * Useful for filtering before transformation.
 */
export function shouldIncludeInStreamlined(message: StdoutMessage): boolean {
  return message.type === 'assistant' || message.type === 'result'
}

import type { Screen } from '../screens/REPL.js'
import type { RenderableMessage } from '../types/message.js'
import { getToolUseIdsFromCollapsedGroup } from '../utils/collapseReadSearch.js'
import {
  type buildMessageLookups,
  getToolUseID,
  hasUnresolvedHooksFromLookup,
} from '../utils/messages.js'
import { every } from '../utils/set.js'

export function shouldRenderStatically(
  message: RenderableMessage,
  streamingToolUseIDs: Set<string>,
  inProgressToolUseIDs: Set<string>,
  siblingToolUseIDs: ReadonlySet<string>,
  screen: Screen,
  lookups: ReturnType<typeof buildMessageLookups>,
): boolean {
  switch (message.type) {
    case 'attachment':
    case 'user':
    case 'assistant': {
      if (message.type === 'assistant') {
        const block = (
          message.message!.content as Array<{ type: string; id?: string }>
        )[0]
        if (block?.type === 'server_tool_use') {
          return lookups.resolvedToolUseIDs.has(block.id!)
        }
      }
      const toolUseID = getToolUseID(message)
      if (!toolUseID) {
        return true
      }
      if (streamingToolUseIDs.has(toolUseID)) {
        return false
      }
      if (inProgressToolUseIDs.has(toolUseID)) {
        return false
      }

      // Check if there are any unresolved PostToolUse hooks for this tool use
      // If so, keep the message transient so the HookProgressMessage can update
      if (hasUnresolvedHooksFromLookup(toolUseID, 'PostToolUse', lookups)) {
        return false
      }

      return every(siblingToolUseIDs, lookups.resolvedToolUseIDs)
    }
    case 'system': {
      // api errors always render dynamically, since we hide
      // them as soon as we see another non-error message.
      return screen === 'transcript' || message.subtype !== 'api_error'
    }
    case 'grouped_tool_use': {
      const allResolved = message.messages.every(msg => {
        const content = (
          msg.message!.content as Array<{ type: string; id?: string }>
        )[0]
        return (
          content?.type === 'tool_use' &&
          content.id !== undefined &&
          !streamingToolUseIDs.has(content.id) &&
          !inProgressToolUseIDs.has(content.id) &&
          lookups.resolvedToolUseIDs.has(content.id)
        )
      })
      return allResolved
    }
    case 'collapsed_read_search': {
      if (screen !== 'transcript') {
        // In prompt mode, never mark as static to prevent flicker between API turns
        return false
      }
      // In transcript (ctrl+o) mode, only mark static once all inner tools are
      // resolved and no longer streaming/in-progress so live tools keep updating.
      const toolIds = getToolUseIdsFromCollapsedGroup(message)
      if (toolIds.length === 0) return true
      return toolIds.every(
        id =>
          !streamingToolUseIDs.has(id) &&
          !inProgressToolUseIDs.has(id) &&
          lookups.resolvedToolUseIDs.has(id),
      )
    }
    default:
      return true
  }
}

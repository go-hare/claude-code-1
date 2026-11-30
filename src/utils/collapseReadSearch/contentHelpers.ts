import type { ContentItem, MessageContent } from '../../types/message.js'

/**
 * Safely get the first content item from a MessageContent value.
 * Returns undefined for string content or empty arrays.
 */
export function getFirstContentItem(
  content: MessageContent | undefined,
): ContentItem | undefined {
  if (!content || typeof content === 'string') return undefined
  return content[0]
}

/**
 * Iterate over content items that are objects (not strings).
 * Returns an empty array for string content.
 */
export function getContentItems(
  content: MessageContent | undefined,
): ContentItem[] {
  if (!content || typeof content === 'string') return []
  return content
}

/**
 * Official 2.1.354 (#65): Pure leaf utility to strip NUL bytes (`\0`) from
 * tool outputs and API message content so gateways do not reject subsequent
 * turns after a command emits NUL bytes (e.g. `find -print0`).
 *
 * Kept import-free to avoid introducing any dependency cycles.
 */

export function stripNulBytes(text: string): string {
  return text.includes('\0') ? text.replaceAll('\0', '') : text
}

/**
 * Strip NUL bytes from a `tool_result` block's `content` (string or array of
 * content blocks), returning the original reference untouched when clean.
 */
export function stripNulBytesFromToolResultContent<T>(content: T): T {
  if (typeof content === 'string') {
    return stripNulBytes(content) as unknown as T
  }
  if (!Array.isArray(content)) {
    return content
  }
  let changed = false
  const next = content.map(item => {
    if (!item || typeof item !== 'object') return item
    const block = item as Record<string, unknown>
    if (block.type === 'text' && typeof block.text === 'string') {
      const cleaned = stripNulBytes(block.text)
      if (cleaned !== block.text) {
        changed = true
        return { ...block, text: cleaned }
      }
      return item
    }
    if (block.type === 'tool_result' && 'content' in block) {
      const cleanedInner = stripNulBytesFromToolResultContent(block.content)
      if (cleanedInner !== block.content) {
        changed = true
        return { ...block, content: cleanedInner }
      }
      return item
    }
    return item
  })
  return (changed ? next : content) as unknown as T
}

/**
 * Recursively strip NUL bytes from string fields inside wire API messages
 * (especially `tool_result` strings and `text` blocks) in place before JSON
 * serialization.
 */
export function stripNulBytesInPlace(value: unknown): void {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const item = value[i]
      if (typeof item === 'string') {
        if (item.includes('\0')) {
          value[i] = item.replaceAll('\0', '')
        }
      } else if (item && typeof item === 'object') {
        stripNulBytesInPlace(item)
      }
    }
    return
  }
  const rec = value as Record<string, unknown>
  // Never mutate binary/base64 image or document payloads; only strip from
  // text/tool_result content strings.
  if (rec.type === 'image' || rec.type === 'document') {
    return
  }
  for (const key of Object.keys(rec)) {
    const field = rec[key]
    if (typeof field === 'string') {
      if (field.includes('\0')) {
        rec[key] = field.replaceAll('\0', '')
      }
    } else if (field && typeof field === 'object') {
      stripNulBytesInPlace(field)
    }
  }
}

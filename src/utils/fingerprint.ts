import { createHash } from 'crypto'
import type { AssistantMessage, UserMessage } from '../types/message.js'

/**
 * Hardcoded salt from backend validation.
 * Must match exactly for fingerprint validation to pass.
 */
export const FINGERPRINT_SALT = '59cf53e54c78'

type FingerprintableMessage = UserMessage | AssistantMessage | { type: string }

function isNonMetaUserMessage(msg: FingerprintableMessage): msg is UserMessage {
  return msg.type === 'user' && 'message' in msg && !msg.isMeta
}

/**
 * Extracts text content from the first non-meta user message.
 *
 * @param messages - Array of internal message types
 * @returns First text content, or empty string if not found
 */
export function extractFirstMessageText(
  messages: ReadonlyArray<FingerprintableMessage>,
): string {
  const firstUserMessage = messages.find(isNonMetaUserMessage)
  if (!firstUserMessage) {
    return ''
  }

  const content = firstUserMessage.message.content

  if (typeof content === 'string') {
    return content
  }

  if (Array.isArray(content)) {
    const textBlock = content.find(block => block.type === 'text')
    if (textBlock && textBlock.type === 'text') {
      return textBlock.text
    }
  }

  return ''
}

/**
 * Official 2.1.337 `S2` (`chunk-4emvr1d8.js`): extract first user text from
 * raw Anthropic API `MessageParam[]` (used by `sideQuery`).
 */
export function extractFirstApiMessageText(
  messages: ReadonlyArray<{
    role?: string
    content?: string | ReadonlyArray<{ type?: string; text?: string }>
  }>,
): string {
  const firstUser = messages.find(msg => msg.role === 'user')
  if (!firstUser) {
    return ''
  }
  const content = firstUser.content
  if (typeof content === 'string') {
    return content
  }
  if (Array.isArray(content)) {
    const textBlock = content.find(block => block.type === 'text')
    if (textBlock && typeof textBlock.text === 'string') {
      return textBlock.text
    }
  }
  return ''
}

/**
 * Computes 3-character fingerprint for Claude Code attribution.
 * Algorithm: SHA256(SALT + msg[4] + msg[7] + msg[20] + version)[:3]
 * IMPORTANT: Do not change this method without careful coordination with
 * 1P and 3P (Bedrock, Vertex, Azure) APIs.
 *
 * @param messageText - First user message text content
 * @param version - Version string (from MACRO.VERSION)
 * @returns 3-character hex fingerprint
 */
export function computeFingerprint(
  messageText: string,
  version: string,
): string {
  // Extract chars at indices [4, 7, 20], use "0" if index not found
  const indices = [4, 7, 20]
  const chars = indices.map(i => messageText[i] || '0').join('')

  const fingerprintInput = `${FINGERPRINT_SALT}${chars}${version}`

  // SHA256 hash, return first 3 hex chars
  const hash = createHash('sha256').update(fingerprintInput).digest('hex')
  return hash.slice(0, 3)
}

/**
 * Computes fingerprint from the first user message.
 *
 * @param messages - Array of normalized messages
 * @returns 3-character hex fingerprint
 */
export function computeFingerprintFromMessages(
  messages: ReadonlyArray<FingerprintableMessage>,
): string {
  const firstMessageText = extractFirstMessageText(messages)
  const version = typeof MACRO !== 'undefined' ? MACRO.VERSION : ''
  return computeFingerprint(firstMessageText, version)
}

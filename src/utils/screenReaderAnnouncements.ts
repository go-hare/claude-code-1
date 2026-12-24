import { announceForScreenReader } from '@anthropic/ink'
import type { PermissionMode } from './permissions/PermissionMode.js'
import { permissionModeTitle } from './permissions/PermissionMode.js'
import { isScreenReaderModeEnabled } from './screenReaderGate.js'

/**
 * Official 2.1.347 (#572) & 2.1.353 (#226): detect macOS Terminal.app
 * (`TERM_PROGRAM === 'Apple_Terminal'`), where VoiceOver needs explicit held
 * announcements for finished replies and permission mode transitions.
 */
export function isMacOsTerminalEnv(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.TERM_PROGRAM === 'Apple_Terminal'
}

/**
 * Official 2.1.353 (#226): format spoken permission mode announcement for
 * screen readers after Shift+Tab or approving a plan or all edits.
 */
export function formatPermissionModeAnnouncement(mode: PermissionMode): string {
  return `Permission mode: ${permissionModeTitle(mode)}`
}

/**
 * Official 2.1.353 (#226): announce a permission mode transition to screen
 * readers (held so VoiceOver in macOS Terminal speaks it even when the prompt
 * or dialog closes on the same tick).
 */
export function announcePermissionModeChange(
  prevMode: PermissionMode | undefined,
  nextMode: PermissionMode,
  opts?: { isScreenReader?: boolean },
): string | null {
  const isScreenReader = opts?.isScreenReader ?? isScreenReaderModeEnabled()
  if (!isScreenReader) return null
  if (prevMode !== undefined && prevMode === nextMode) return null
  const announcement = formatPermissionModeAnnouncement(nextMode)
  announceForScreenReader(announcement, true)
  return announcement
}

type AssistantLikeMessage = {
  type?: string
  message?: {
    content?: unknown
  }
}

/**
 * Official 2.1.347 (#572): extract the final plain-text assistant reply from
 * a completed turn's messages for macOS Terminal VoiceOver readout.
 */
export function extractFinishedAssistantReplyText(
  turnMessages: readonly AssistantLikeMessage[],
): string {
  const parts: string[] = []
  for (const msg of turnMessages) {
    if (msg.type !== 'assistant') continue
    const content = msg.message?.content
    if (typeof content === 'string') {
      const trimmed = content.trim()
      if (trimmed) parts.push(trimmed)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (
        block &&
        typeof block === 'object' &&
        'type' in block &&
        block.type === 'text' &&
        'text' in block &&
        typeof block.text === 'string'
      ) {
        const trimmed = block.text.trim()
        if (trimmed) parts.push(trimmed)
      }
    }
  }
  return parts.join('\n\n').trim()
}

/**
 * Official 2.1.347 (#572): when running in screen reader mode in macOS
 * Terminal, announce the completed assistant reply once finished so VoiceOver
 * reads the whole reply cleanly instead of dropping streamed chunks.
 */
export function announceFinishedReplyForVoiceOver(
  turnMessages: readonly AssistantLikeMessage[],
  opts?: { isScreenReader?: boolean; env?: NodeJS.ProcessEnv },
): string | null {
  const isScreenReader = opts?.isScreenReader ?? isScreenReaderModeEnabled()
  if (!isScreenReader || !isMacOsTerminalEnv(opts?.env)) return null
  const reply = extractFinishedAssistantReplyText(turnMessages)
  if (!reply) return null
  announceForScreenReader(reply, true)
  return reply
}

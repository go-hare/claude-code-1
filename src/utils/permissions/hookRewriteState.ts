/**
 * Official 2.1.353 (#180): Track hook-rewritten tool calls per assistant reply
 * (keyed by assistant message ID and `tool_use` ID) so auto mode's classifier:
 * 1. Sees the effective post-hook inputs for earlier sibling tool calls in the
 *    same assistant reply (`sameTurnToolUses`) instead of stale pre-hook inputs.
 * 2. Knows when a local hook modified either this tool call or an earlier tool
 *    call in the same reply, preventing auto mode from refusing the call once
 *    and forcing Claude to resend it.
 */

import type { Message } from '../../types/message.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'

const MAX_TRACKED_ASSISTANT_TURNS = 64
const MAX_TRACKED_TOOL_REWRITES = 256

type HookRewriteHostState = {
  assistantTurnsWithHookRewrite: Set<string>
  rewrittenInputByToolUseId: Map<string, Record<string, unknown>>
}

const hookRewriteSlot = new HostSlot<HookRewriteHostState>(() => ({
  assistantTurnsWithHookRewrite: new Set<string>(),
  rewrittenInputByToolUseId: new Map<string, Record<string, unknown>>(),
}))

function getState(): HookRewriteHostState {
  return hookRewriteSlot.of(getBootstrapSessionHost())
}

/**
 * Record that a hook rewrote `toolUseId`'s input during `assistantMessageId`.
 */
export function recordHookRewrittenToolCall(
  assistantMessageId: string | undefined,
  toolUseId: string | undefined,
  rewrittenInput: Record<string, unknown>,
): void {
  const state = getState()
  if (assistantMessageId) {
    if (
      !state.assistantTurnsWithHookRewrite.has(assistantMessageId) &&
      state.assistantTurnsWithHookRewrite.size >= MAX_TRACKED_ASSISTANT_TURNS
    ) {
      const oldest = state.assistantTurnsWithHookRewrite.values().next().value
      if (oldest !== undefined) {
        state.assistantTurnsWithHookRewrite.delete(oldest)
      }
    }
    state.assistantTurnsWithHookRewrite.add(assistantMessageId)
  }
  if (toolUseId) {
    if (
      !state.rewrittenInputByToolUseId.has(toolUseId) &&
      state.rewrittenInputByToolUseId.size >= MAX_TRACKED_TOOL_REWRITES
    ) {
      const oldestKey = state.rewrittenInputByToolUseId.keys().next().value
      if (oldestKey !== undefined) {
        state.rewrittenInputByToolUseId.delete(oldestKey)
      }
    }
    state.rewrittenInputByToolUseId.set(toolUseId, rewrittenInput)
  }
}

/**
 * True when any tool call in `assistantMessageId` was modified by a hook.
 */
export function didAnyHookRewriteInAssistantTurn(
  assistantMessageId: string | undefined,
): boolean {
  if (!assistantMessageId) return false
  return (
    hookRewriteSlot
      .peek(getBootstrapSessionHost())
      ?.assistantTurnsWithHookRewrite.has(assistantMessageId) === true
  )
}

/**
 * Replace stale pre-hook `tool_use.input` payloads in `sameTurnToolUses`
 * (and/or conversation messages) with the effective hook-rewritten inputs so
 * the auto mode classifier evaluates consistent post-hook tool calls.
 */
export function applyHookRewritesToMessages(
  messages: readonly Message[],
  rewrittenMap?: ReadonlyMap<string, Record<string, unknown>>,
): Message[] {
  const effectiveMap =
    rewrittenMap ??
    hookRewriteSlot.peek(getBootstrapSessionHost())?.rewrittenInputByToolUseId
  if (!effectiveMap || effectiveMap.size === 0) {
    return messages as Message[]
  }
  let anyChanged = false
  const out = messages.map(msg => {
    if (msg.type !== 'assistant') return msg
    const content = msg.message?.content
    if (!Array.isArray(content)) return msg
    let msgChanged = false
    const nextContent = content.map(block => {
      if (
        block &&
        typeof block === 'object' &&
        'type' in block &&
        block.type === 'tool_use' &&
        'id' in block &&
        typeof block.id === 'string'
      ) {
        const rewritten = effectiveMap.get(block.id)
        if (rewritten !== undefined) {
          msgChanged = true
          return { ...block, input: rewritten }
        }
      }
      return block
    })
    if (!msgChanged) return msg
    anyChanged = true
    return {
      ...msg,
      message: {
        ...msg.message,
        content: nextContent,
      },
    }
  })
  return anyChanged ? out : (messages as Message[])
}

export function resetHookRewrittenToolCallsForTesting(): void {
  const state = hookRewriteSlot.peek(getBootstrapSessionHost())
  if (!state) return
  state.assistantTurnsWithHookRewrite.clear()
  state.rewrittenInputByToolUseId.clear()
}

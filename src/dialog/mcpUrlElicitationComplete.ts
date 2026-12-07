/**
 * densable Gbt completion — NMs path does not enqueue AppState.elicitation.
 * `notifications/elicitation/complete` must settle the open mailbox the same
 * way ElicitationDialog waiting + Retry does (`action: 'accept'`).
 */
import {
  clearHeldRequiresActionIfMatching,
  getCurrentSessionState,
  notifySessionStateChanged,
} from '../utils/sessionState.js'
import type { DialogStore } from './dialogStore.js'
import {
  MCP_ELICITATION_KIND,
  MCP_ELICITATION_WAITING_KIND,
  MCP_URL_ELICITATION_KIND,
} from './specs/jsuKinds.js'

export function answerMcpUrlElicitationComplete(
  store: DialogStore,
  serverName: string,
  elicitationId: string,
  options?: {
    onElicitationSettled?: (elicitationId: string) => void
  },
): boolean {
  const match = store.getState().open.find(entry => {
    if (
      entry.kind !== MCP_URL_ELICITATION_KIND &&
      entry.kind !== MCP_ELICITATION_KIND &&
      entry.kind !== MCP_ELICITATION_WAITING_KIND
    ) {
      return false
    }
    const payload = entry.payload as {
      serverName?: unknown
      params?: { elicitationId?: unknown }
    } | null
    return (
      payload?.serverName === serverName &&
      payload?.params?.elicitationId === elicitationId
    )
  })
  if (!match) return false
  store.answer(match.id, { action: 'accept' })
  // Official 2.1.335 (#50): clear pending elicitation action and return to `idle`
  // if no other dialogs remain open and the session was parked in `requires_action`.
  options?.onElicitationSettled?.(elicitationId)
  clearHeldRequiresActionIfMatching(elicitationId)
  const remainingOpen = store.getState().open.filter(e => e.id !== match.id)
  if (
    remainingOpen.length === 0 &&
    getCurrentSessionState() === 'requires_action'
  ) {
    notifySessionStateChanged('idle')
  }
  return true
}

import type { WSContext } from 'hono/ws'
import * as acp from '@agentclientprotocol/sdk'
import { send } from './client-send.js'
import {
  PERMISSION_TIMEOUT_MS,
  generateRequestId,
  logPerm,
  logWs,
} from './runtime-state.js'
import { clients } from './runtime-state.js'
import type { ClientState } from './types.js'

// Create a Client implementation that forwards events to WebSocket
export function createClient(
  ws: WSContext,
  clientState: ClientState,
): acp.Client {
  return {
    async requestPermission(params) {
      const requestId = generateRequestId()
      logPerm.debug({ requestId, title: params.toolCall.title }, 'requested')

      const outcomePromise = new Promise<
        { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string }
      >(resolve => {
        const timeout = setTimeout(() => {
          logPerm.warn({ requestId }, 'timed out')
          clientState.pendingPermissions.delete(requestId)
          resolve({ outcome: 'cancelled' })
        }, PERMISSION_TIMEOUT_MS)

        clientState.pendingPermissions.set(requestId, {
          sessionId: params.sessionId,
          resolve,
          timeout,
        })
      })

      send(ws, 'permission_request', {
        requestId,
        sessionId: params.sessionId,
        options: params.options,
        toolCall: params.toolCall,
        ...(params._meta !== undefined ? { _meta: params._meta } : {}),
      })

      const outcome = await outcomePromise
      logPerm.debug({ requestId, outcome: outcome.outcome }, 'resolved')

      return { outcome }
    },

    async sessionUpdate(params) {
      send(ws, 'session_update', params)
    },

    async readTextFile(params) {
      logWs.debug({ path: params.path }, 'readTextFile')
      return { content: '' }
    },

    async writeTextFile(params) {
      logWs.debug({ path: params.path }, 'writeTextFile')
      return {}
    },
  }
}

// Handle permission response from client
export function handlePermissionResponse(
  ws: WSContext,
  payload: {
    requestId: string
    outcome:
      | { outcome: 'cancelled' }
      | { outcome: 'selected'; optionId: string }
  },
): void {
  const state = clients.get(ws)
  if (!state) {
    logPerm.warn('response from unknown client')
    return
  }

  const pending = state.pendingPermissions.get(payload.requestId)
  if (!pending) {
    logPerm.warn(
      { requestId: payload.requestId },
      'response for unknown request',
    )
    return
  }

  clearTimeout(pending.timeout)
  state.pendingPermissions.delete(payload.requestId)
  pending.resolve(payload.outcome)
}

// Cancel pending permissions for a client (all, or scoped to a specific sessionId)
export function cancelPendingPermissions(
  clientState: ClientState,
  sessionId?: string,
): void {
  for (const [requestId, pending] of clientState.pendingPermissions) {
    if (sessionId !== undefined && pending.sessionId !== sessionId) {
      continue
    }
    logPerm.debug({ requestId, sessionId }, 'cancelled')
    clearTimeout(pending.timeout)
    clientState.pendingPermissions.delete(requestId)
    pending.resolve({ outcome: 'cancelled' })
  }
}

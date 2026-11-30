import type { WSContext } from 'hono/ws'
import { clients, getRcsUpstream, isRelayWs } from './runtime-state.js'
import type { ClientState, JsonRpcId } from './types.js'

// Maps legacy notification type strings to their JSON-RPC method names so
// agent→client notifications are emitted as JSON-RPC notifications for
// JSON-RPC 2.0 clients (audit §8.1). Notifications have no id.
export const LEGACY_NOTIFICATION_TO_JSONRPC: Record<string, string> = {
  session_update: 'session/update',
}

// Send a notification or legacy response to the WebSocket client.
//
// For pure JSON-RPC 2.0 clients (`state.protocolMode === 'jsonrpc'`), emits
// ONLY pure JSON-RPC 2.0 frames — never interleaving legacy `{type, payload}`
// envelopes onto the same socket (audit §8.1, §8.2):
// - `permission_request` → JSON-RPC request with `id: requestId` so clients
//   can reply with a standard JSON-RPC response
// - `session_update` → JSON-RPC notification (no `id`)
// (Per-request JSON-RPC responses are emitted directly via `sendJsonRpcResult`
// using the caller's request-local `id` so concurrent requests never collide.)
//
// For legacy `{type, payload}` clients (including mixed-protocol Web UI
// clients that send JSON-RPC `session/set_mode` on a legacy socket), emits
// the legacy envelope.
export function send(ws: WSContext, type: string, payload?: unknown): void {
  const state = clients.get(ws)

  // Mirror local (non-relay) client events to RCS upstream if registered.
  // Relay sockets forward directly through `createRelayWs().send()`, so they
  // must NOT bypass it with a legacy `{type, payload}` envelope (which would
  // duplicate frames for legacy RCS clients and leak legacy frames to JSON-RPC
  // RCS clients).
  if (!isRelayWs(ws)) {
    const rcsUpstream = getRcsUpstream()
    if (rcsUpstream?.isRegistered()) {
      rcsUpstream.send({ type, payload })
    }
  }

  if (state?.protocolMode === 'jsonrpc') {
    // Agent→client permission request is a JSON-RPC request carrying an id so
    // compliant clients can answer with `{ jsonrpc: '2.0', id, result }`.
    if (
      type === 'permission_request' &&
      payload !== null &&
      typeof payload === 'object' &&
      'requestId' in payload
    ) {
      const p = payload as {
        requestId: string
        sessionId: unknown
        options: unknown
        toolCall: unknown
        _meta?: unknown
      }
      sendJsonRpcRaw(ws, {
        jsonrpc: '2.0',
        id: p.requestId,
        method: 'session/request_permission',
        params: {
          sessionId: p.sessionId,
          options: p.options,
          toolCall: p.toolCall,
          ...(p._meta !== undefined ? { _meta: p._meta } : {}),
        },
      })
      return
    }

    // Agent→client notifications are emitted as JSON-RPC notifications (no id).
    const notificationMethod = LEGACY_NOTIFICATION_TO_JSONRPC[type]
    if (notificationMethod) {
      sendJsonRpcRaw(ws, {
        jsonrpc: '2.0',
        method: notificationMethod,
        params: payload ?? {},
      })
    }
    return
  }

  if (ws.readyState === 1) {
    // WebSocket.OPEN — legacy `{type, payload}` client (or legacy relayWs)
    ws.send(JSON.stringify({ type, payload }))
  }
}

// Serialize a JSON-RPC 2.0 message and send it to a connected WS client.
export function sendJsonRpcRaw(ws: WSContext, message: object): void {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(message))
  }
}

/**
 * Send a JSON-RPC 2.0 success response echoing the caller's request `id`.
 */
export function sendJsonRpcResult(
  ws: WSContext,
  id: JsonRpcId,
  result: unknown,
): void {
  sendJsonRpcRaw(ws, {
    jsonrpc: '2.0',
    id,
    result,
  })
}

/**
 * Extract an upstream numeric JSON-RPC error code (e.g. from SDK RequestError)
 * if present, otherwise return `fallback`.
 */
export function extractJsonRpcErrorCode(
  error: unknown,
  fallback: number,
): number {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'number' &&
    Number.isInteger((error as { code: number }).code)
  ) {
    return (error as { code: number }).code
  }
  return fallback
}

/**
 * Safely extract a human-readable message from an unknown thrown value.
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (
    typeof error === 'object' &&
    error !== null &&
    'message' in error &&
    typeof (error as { message?: unknown }).message === 'string'
  ) {
    return (error as { message: string }).message
  }
  return String(error)
}

/**
 * Send an error response to the client (audit §8.3).
 * Emits a JSON-RPC 2.0 error object with a standard -32xxx code for JSON-RPC
 * clients (or when `forceJsonRpc` is true, e.g. for a malformed initial
 * JSON-RPC frame), and the legacy `{type: 'error', payload: {message, code}}`
 * envelope for legacy clients.
 */
export function sendJsonRpcError(
  ws: WSContext,
  state: ClientState | undefined,
  id: JsonRpcId,
  code: number,
  message: string,
  forceJsonRpc = false,
): void {
  if (forceJsonRpc || state?.protocolMode === 'jsonrpc') {
    sendJsonRpcRaw(ws, {
      jsonrpc: '2.0',
      id,
      error: { code, message },
    })
  } else {
    send(ws, 'error', { message, code: String(code) })
  }
}

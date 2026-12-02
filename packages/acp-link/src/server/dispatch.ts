import type * as acp from '@agentclientprotocol/sdk'
import type { WSContext } from 'hono/ws'
import type { JsonRpc2ClientMessage, JsonRpc2Response } from '../ws-message.js'
import {
  cancelPendingPermissions,
  handlePermissionResponse,
} from './acp-client.js'
import {
  extractJsonRpcErrorCode,
  getErrorMessage,
  send,
  sendJsonRpcError,
  sendJsonRpcResult,
} from './client-send.js'
import { assertPermissionModeAllowedByPolicy } from './permission-mode.js'
import {
  handleCancel,
  handleListSessions,
  handleLoadSession,
  handleNewSession,
  handlePrompt,
  handleResumeSession,
  handleSetSessionModel,
} from './handlers-session.js'
import { handleConnect, handleDisconnect } from './handlers-agent.js'
import {
  decodeContentBlocks,
  isRecord,
  optionalMcpServersField,
  optionalPayloadRecord,
  optionalRecord,
  optionalString,
  optionalStringField,
  payloadRecord,
} from './payload-decode.js'
import {
  clients,
  getServerConfig,
  isRelayWs,
  logPerm,
  logWs,
} from './runtime-state.js'
import {
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  type JsonRpcId,
  type ProxyMessage,
} from './types.js'

export async function dispatchClientMessage(
  ws: WSContext,
  data: ProxyMessage,
): Promise<void> {
  const state = clients.get(ws)
  if (state) {
    if (isRelayWs(ws) && data.type === 'connect') {
      // On the shared RCS relay, a legacy `{ type: 'connect' }` handshake
      // resets framing mode to `'legacy'` for the incoming Web UI client.
      state.protocolMode = 'legacy'
    } else if (state.protocolMode === 'jsonrpc') {
      // Pure JSON-RPC 2.0 connections reject unexpected legacy `{ type }` frames.
      sendJsonRpcError(
        ws,
        state,
        null,
        JSONRPC_INVALID_REQUEST,
        'Legacy message envelope is not allowed on a JSON-RPC 2.0 connection',
        true,
      )
      return
    } else {
      state.protocolMode = 'legacy'
    }
  }

  switch (data.type) {
    case 'connect':
      await handleConnect(ws)
      break
    case 'disconnect':
      handleDisconnect(ws)
      break
    case 'new_session':
      await handleNewSession(ws, data.payload)
      break
    case 'prompt':
      await handlePrompt(ws, data.payload)
      break
    case 'permission_response':
      handlePermissionResponse(ws, data.payload)
      break
    case 'cancel':
      await handleCancel(ws)
      break
    case 'set_session_model':
      await handleSetSessionModel(ws, data.payload)
      break
    case 'list_sessions':
      await handleListSessions(ws, data.payload)
      break
    case 'load_session':
      await handleLoadSession(ws, data.payload)
      break
    case 'resume_session':
      await handleResumeSession(ws, data.payload)
      break
    case 'ping':
      send(ws, 'pong')
      break
  }
}

// JSON-RPC method wrappers that validate `params: unknown` and forward the
// request-local `rpcId` directly to the underlying handler (never sharing
// mutable per-client request state across concurrent calls).
async function handleJsonRpcInitialize(
  ws: WSContext,
  _params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  await handleConnect(ws, rpcId)
}

async function handleJsonRpcNewSession(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = optionalPayloadRecord(params, 'session/new')
  await handleNewSession(
    ws,
    {
      cwd: optionalStringField(payload, 'cwd', 'session/new.cwd'),
      permissionMode: optionalStringField(
        payload,
        'permissionMode',
        'session/new.permissionMode',
      ),
      mcpServers: optionalMcpServersField(payload, 'session/new.mcpServers'),
      _meta: isRecord(payload._meta) ? payload._meta : undefined,
    },
    rpcId,
  )
}

async function handleJsonRpcPrompt(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = payloadRecord(params, 'session/prompt')
  // ACP session/prompt params: { sessionId, prompt: ContentBlock[], messageId?, _meta? }
  const content = payload.prompt
  const sessionId = optionalStringField(
    payload,
    'sessionId',
    'session/prompt.sessionId',
  )
  const messageId =
    payload.messageId === null
      ? null
      : optionalStringField(payload, 'messageId', 'session/prompt.messageId')
  await handlePrompt(
    ws,
    {
      content: decodeContentBlocks(content),
      sessionId,
      messageId,
      _meta: isRecord(payload._meta) ? payload._meta : undefined,
    },
    rpcId,
  )
}

async function handleJsonRpcCancel(
  ws: WSContext,
  params: unknown,
): Promise<void> {
  const payload = optionalPayloadRecord(params, 'session/cancel')
  const sessionId = optionalStringField(
    payload,
    'sessionId',
    'session/cancel.sessionId',
  )
  await handleCancel(ws, sessionId)
}

async function handleJsonRpcListSessions(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = optionalPayloadRecord(params, 'session/list')
  const cwd =
    payload.cwd === null
      ? null
      : optionalStringField(payload, 'cwd', 'session/list.cwd')
  const cursor =
    payload.cursor === null
      ? null
      : optionalStringField(payload, 'cursor', 'session/list.cursor')
  await handleListSessions(
    ws,
    {
      cwd,
      cursor,
      _meta: isRecord(payload._meta) ? payload._meta : undefined,
    },
    rpcId,
  )
}

async function handleJsonRpcLoadSession(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = payloadRecord(params, 'session/load')
  if (typeof payload.sessionId !== 'string') {
    throw new Error('Invalid session/load payload')
  }
  await handleLoadSession(
    ws,
    {
      sessionId: payload.sessionId,
      cwd: optionalStringField(payload, 'cwd', 'session/load.cwd'),
      mcpServers: optionalMcpServersField(payload, 'session/load.mcpServers'),
      _meta: isRecord(payload._meta) ? payload._meta : undefined,
    },
    rpcId,
  )
}

async function handleJsonRpcResumeSession(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = payloadRecord(params, 'session/resume')
  if (typeof payload.sessionId !== 'string') {
    throw new Error('Invalid session/resume payload')
  }
  await handleResumeSession(
    ws,
    {
      sessionId: payload.sessionId,
      cwd: optionalStringField(payload, 'cwd', 'session/resume.cwd'),
      mcpServers: optionalMcpServersField(payload, 'session/resume.mcpServers'),
      _meta: isRecord(payload._meta) ? payload._meta : undefined,
    },
    rpcId,
  )
}

async function handleJsonRpcSetSessionModel(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = payloadRecord(params, 'session/set_model')
  const sessionId = optionalStringField(
    payload,
    'sessionId',
    'session/set_model.sessionId',
  )
  if (typeof payload.modelId !== 'string') {
    throw new Error('Invalid session/set_model payload')
  }
  await handleSetSessionModel(
    ws,
    {
      modelId: payload.modelId,
      sessionId,
      _meta: isRecord(payload._meta) ? payload._meta : undefined,
    },
    rpcId,
  )
}

/**
 * Pass-through handlers for v1 baseline methods that the proprietary
 * whitelist previously dropped (audit §8.4). They validate params and forward
 * the call to the underlying SDK ClientSideConnection.
 */
export async function handleJsonRpcAuthenticate(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = payloadRecord(params, 'authenticate')
  if (typeof payload.methodId !== 'string') {
    throw new Error('Invalid authenticate payload')
  }
  const state = clients.get(ws)
  if (!state?.connection) {
    sendJsonRpcError(
      ws,
      state,
      rpcId,
      JSONRPC_INVALID_REQUEST,
      'Not connected to agent',
      true,
    )
    return
  }
  const result = await state.connection.authenticate({
    methodId: payload.methodId,
    ...(isRecord(payload._meta) ? { _meta: payload._meta } : {}),
  })
  sendJsonRpcResult(ws, rpcId, result ?? {})
}

export async function handleJsonRpcSetSessionMode(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = payloadRecord(params, 'session/set_mode')
  const state = clients.get(ws)
  const explicitSessionId = optionalStringField(
    payload,
    'sessionId',
    'session/set_mode.sessionId',
  )
  const sessionId = explicitSessionId ?? state?.sessionId ?? undefined
  if (!sessionId || typeof payload.modeId !== 'string') {
    throw new Error('Invalid session/set_mode payload')
  }
  if (!state?.connection) {
    sendJsonRpcError(
      ws,
      state,
      rpcId,
      JSONRPC_INVALID_REQUEST,
      'Not connected to agent',
      true,
    )
    return
  }
  assertPermissionModeAllowedByPolicy(payload.modeId)
  const result = await state.connection.setSessionMode({
    sessionId,
    modeId: payload.modeId,
    ...(isRecord(payload._meta) ? { _meta: payload._meta } : {}),
  })
  sendJsonRpcResult(ws, rpcId, result ?? {})
}

export async function handleJsonRpcSetSessionConfigOption(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = payloadRecord(params, 'session/set_config_option')
  const state = clients.get(ws)
  const explicitSessionId = optionalStringField(
    payload,
    'sessionId',
    'session/set_config_option.sessionId',
  )
  const sessionId = explicitSessionId ?? state?.sessionId ?? undefined
  if (!sessionId || typeof payload.configId !== 'string') {
    throw new Error('Invalid session/set_config_option payload')
  }
  const isBoolOption = payload.type === 'boolean'
  if (isBoolOption) {
    if (typeof payload.value !== 'boolean') {
      throw new Error('Invalid session/set_config_option payload')
    }
  } else if (payload.type !== undefined) {
    throw new Error('Invalid session/set_config_option payload')
  } else if (typeof payload.value !== 'string') {
    throw new Error('Invalid session/set_config_option payload')
  }
  if (!state?.connection) {
    sendJsonRpcError(
      ws,
      state,
      rpcId,
      JSONRPC_INVALID_REQUEST,
      'Not connected to agent',
      true,
    )
    return
  }
  if (
    !isBoolOption &&
    (payload.configId === 'mode' || payload.configId === 'permissionMode')
  ) {
    assertPermissionModeAllowedByPolicy(payload.value as string)
  }
  const result = await state.connection.setSessionConfigOption(
    isBoolOption
      ? {
          sessionId,
          configId: payload.configId,
          type: 'boolean',
          value: payload.value as boolean,
          ...(isRecord(payload._meta) ? { _meta: payload._meta } : {}),
        }
      : {
          sessionId,
          configId: payload.configId,
          value: payload.value as string,
          ...(isRecord(payload._meta) ? { _meta: payload._meta } : {}),
        },
  )
  sendJsonRpcResult(ws, rpcId, result ?? {})
}

export async function handleJsonRpcForkSession(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = payloadRecord(params, 'session/fork')
  const state = clients.get(ws)
  const explicitSessionId = optionalStringField(
    payload,
    'sessionId',
    'session/fork.sessionId',
  )
  const sessionId = explicitSessionId ?? state?.sessionId ?? undefined
  if (!sessionId) {
    throw new Error('Invalid session/fork payload')
  }
  const { cwd: AGENT_CWD } = getServerConfig()
  const cwd =
    optionalStringField(payload, 'cwd', 'session/fork.cwd') || AGENT_CWD
  const mcpServers = optionalMcpServersField(payload, 'session/fork.mcpServers')
  if (!state?.connection) {
    sendJsonRpcError(
      ws,
      state,
      rpcId,
      JSONRPC_INVALID_REQUEST,
      'Not connected to agent',
      true,
    )
    return
  }
  const result = await state.connection.unstable_forkSession({
    sessionId,
    cwd,
    ...(mcpServers !== undefined ? { mcpServers } : {}),
    ...(isRecord(payload._meta) ? { _meta: payload._meta } : {}),
  })
  if (result?.sessionId) {
    state.sessionId = result.sessionId
  }
  state.modelState = result?.models ?? null
  sendJsonRpcResult(ws, rpcId, result ?? {})
}

export async function handleJsonRpcCloseSession(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = payloadRecord(params, 'session/close')
  const state = clients.get(ws)
  const explicitSessionId = optionalStringField(
    payload,
    'sessionId',
    'session/close.sessionId',
  )
  const sessionId = explicitSessionId ?? state?.sessionId ?? undefined
  if (!sessionId) {
    throw new Error('Invalid session/close payload')
  }
  if (!state?.connection) {
    sendJsonRpcError(
      ws,
      state,
      rpcId,
      JSONRPC_INVALID_REQUEST,
      'Not connected to agent',
      true,
    )
    return
  }
  cancelPendingPermissions(state, sessionId)
  const result = await state.connection.unstable_closeSession({
    sessionId,
    ...(isRecord(payload._meta) ? { _meta: payload._meta } : {}),
  })
  cancelPendingPermissions(state, sessionId)
  for (const [promptId, mappedSessionId] of state.inFlightPromptSessions) {
    if (mappedSessionId === sessionId) {
      state.inFlightPromptSessions.delete(promptId)
    }
  }
  if (state.sessionId === sessionId) {
    state.sessionId = null
    state.modelState = null
  }
  sendJsonRpcResult(ws, rpcId, result ?? {})
}

export async function handleJsonRpcDeleteSession(
  ws: WSContext,
  params: unknown,
  rpcId: JsonRpcId,
): Promise<void> {
  const payload = payloadRecord(params, 'session/delete')
  const state = clients.get(ws)
  const explicitSessionId = optionalStringField(
    payload,
    'sessionId',
    'session/delete.sessionId',
  )
  const sessionId = explicitSessionId ?? state?.sessionId ?? undefined
  if (!sessionId) {
    throw new Error('Invalid session/delete payload')
  }
  if (!state?.connection) {
    sendJsonRpcError(
      ws,
      state,
      rpcId,
      JSONRPC_INVALID_REQUEST,
      'Not connected to agent',
      true,
    )
    return
  }
  cancelPendingPermissions(state, sessionId)
  const reqParams: Record<string, unknown> = {
    sessionId,
    ...(isRecord(payload._meta) ? { _meta: payload._meta } : {}),
  }
  const conn = state.connection as acp.ClientSideConnection & {
    unstable_deleteSession?: (
      req: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>
  }
  const result =
    typeof conn.extMethod === 'function'
      ? await conn.extMethod('session/delete', reqParams)
      : typeof conn.unstable_deleteSession === 'function'
        ? await conn.unstable_deleteSession(reqParams)
        : await state.connection.extMethod('session/delete', reqParams)
  cancelPendingPermissions(state, sessionId)
  if (state.inFlightPromptSessions) {
    for (const [promptId, mappedSessionId] of state.inFlightPromptSessions) {
      if (mappedSessionId === sessionId) {
        state.inFlightPromptSessions.delete(promptId)
      }
    }
  }
  if (state.sessionId === sessionId) {
    state.sessionId = null
    state.modelState = null
  }
  sendJsonRpcResult(ws, rpcId, result ?? {})
}

/**
 * Dispatch an incoming JSON-RPC 2.0 response from a client in reply to an
 * agent→client request (currently `session/request_permission`).
 *
 * If the client returns a JSON-RPC error or a malformed `result` for a pending
 * permission request, immediately resolve the pending permission as `cancelled`
 * instead of hanging until the 5-minute timeout.
 */
export function dispatchJsonRpcResponse(
  ws: WSContext,
  msg: JsonRpc2Response,
): void {
  const state = clients.get(ws)
  if (state && state.protocolMode === 'unknown') {
    state.protocolMode = 'jsonrpc'
  }
  if (msg.id === null || msg.id === undefined) return

  const requestId = String(msg.id)
  if ('error' in msg) {
    handlePermissionResponse(ws, {
      requestId,
      outcome: { outcome: 'cancelled' },
    })
    return
  }

  const result = isRecord(msg.result) ? msg.result : null
  const outcome = result && isRecord(result.outcome) ? result.outcome : null

  if (outcome?.outcome === 'cancelled') {
    handlePermissionResponse(ws, {
      requestId,
      outcome: { outcome: 'cancelled' },
    })
    return
  }
  if (outcome?.outcome === 'selected' && typeof outcome.optionId === 'string') {
    handlePermissionResponse(ws, {
      requestId,
      outcome: { outcome: 'selected', optionId: outcome.optionId },
    })
    return
  }

  if (state?.pendingPermissions.has(requestId)) {
    logPerm.warn(
      { requestId },
      'malformed JSON-RPC permission result; cancelling',
    )
    handlePermissionResponse(ws, {
      requestId,
      outcome: { outcome: 'cancelled' },
    })
  }
}

/**
 * Handle the JSON-RPC standard cancellation primitive `$/cancel_request`
 * (audit §8.5). Unlike the ACP-specific `session/cancel` notification, this
 * cancels an in-flight request by id. When `id` maps to an active
 * `session/prompt` request, we target only that request's session.
 */
export async function handleJsonRpcCancelRequest(
  ws: WSContext,
  params: unknown,
): Promise<void> {
  const payload = optionalRecord(params)
  const state = clients.get(ws)
  const cancelledId =
    typeof payload.id === 'string' ||
    (typeof payload.id === 'number' && Number.isFinite(payload.id))
      ? payload.id
      : undefined
  logWs.info({ cancelledId }, '$/cancel_request received')
  const mappedSessionId =
    cancelledId !== undefined
      ? state?.inFlightPromptSessions.get(cancelledId)
      : undefined
  const targetSessionId = mappedSessionId ?? optionalString(payload.sessionId)
  await handleCancel(ws, targetSessionId)
}

/**
 * Maps JSON-RPC method names to their request handlers. Each handler receives
 * its own request-local `rpcId` and emits its JSON-RPC response directly so
 * concurrent requests never interfere with each other (audit §8.1, §8.2, §8.4).
 */
export const JSONRPC_METHOD_HANDLERS: Record<
  string,
  (ws: WSContext, params: unknown, rpcId: JsonRpcId) => Promise<void> | void
> = {
  initialize: handleJsonRpcInitialize,
  authenticate: handleJsonRpcAuthenticate,
  'session/new': handleJsonRpcNewSession,
  'session/prompt': handleJsonRpcPrompt,
  'session/cancel': async (ws, params, rpcId) => {
    await handleJsonRpcCancel(ws, params)
    sendJsonRpcResult(ws, rpcId, {})
  },
  'session/list': handleJsonRpcListSessions,
  'session/load': handleJsonRpcLoadSession,
  'session/resume': handleJsonRpcResumeSession,
  'session/fork': handleJsonRpcForkSession,
  'session/set_model': handleJsonRpcSetSessionModel,
  'session/set_mode': handleJsonRpcSetSessionMode,
  'session/set_config_option': handleJsonRpcSetSessionConfigOption,
  'session/close': handleJsonRpcCloseSession,
  'session/delete': handleJsonRpcDeleteSession,
}

/**
 * Route a JSON-RPC 2.0 message. Requests get a response with the echoed id;
 * notifications (no id) are dispatched without a response. Unknown methods
 * yield a JSON-RPC -32601 error (audit §8.4). `$/cancel_request` is handled
 * specially (audit §8.5).
 */
export async function dispatchJsonRpcMessage(
  ws: WSContext,
  msg: JsonRpc2ClientMessage,
): Promise<void> {
  const state = clients.get(ws)
  if (state) {
    if (msg.method === 'initialize') {
      // JSON-RPC `initialize` always commits the connection (including the
      // shared RCS relay) to pure JSON-RPC 2.0 framing.
      state.protocolMode = 'jsonrpc'
    } else if (
      state.protocolMode === 'unknown' &&
      msg.method !== 'session/set_mode'
    ) {
      // Non-`session/set_mode` JSON-RPC methods on a fresh socket latch
      // `'jsonrpc'`. `session/set_mode` leaves `'unknown'` unlatched (e.g.
      // an already-connected legacy Web UI over shared RCS relay) and never
      // flips `'legacy'` to `'jsonrpc'`: it replies per-request via JSON-RPC
      // while notifications stay legacy.
      state.protocolMode = 'jsonrpc'
    }
  }

  // Capture client identity/capabilities from initialize (audit §8.7).
  if (msg.method === 'initialize' && state) {
    const params = isRecord(msg.params) ? msg.params : {}
    if (isRecord(params.clientInfo)) {
      const ci = params.clientInfo
      if (typeof ci.name === 'string' && typeof ci.version === 'string') {
        state.clientInfo = { name: ci.name, version: ci.version }
      }
    }
    if (isRecord(params.clientCapabilities)) {
      state.clientCapabilities = params.clientCapabilities
    }
  }

  // Notification (no id) — dispatch without a response.
  if (!('id' in msg) || msg.id === undefined) {
    if (msg.method === '$/cancel_request') {
      await handleJsonRpcCancelRequest(ws, msg.params)
      return
    }
    if (msg.method === 'session/cancel') {
      try {
        await handleJsonRpcCancel(ws, msg.params)
      } catch (error) {
        logWs.warn(
          { error: getErrorMessage(error) },
          'ignoring invalid session/cancel notification',
        )
      }
      return
    }
    // Unknown notification — silently ignore per JSON-RPC 2.0 (notifications
    // cannot be responded to).
    logWs.debug({ method: msg.method }, 'ignoring unknown notification')
    return
  }

  // Request (has id) — dispatch with request-local `rpcId` (never shared state).
  const rpcId: JsonRpcId = msg.id
  if (msg.method === '$/cancel_request') {
    await handleJsonRpcCancelRequest(ws, msg.params)
    sendJsonRpcResult(ws, rpcId, null)
    return
  }

  const handler = JSONRPC_METHOD_HANDLERS[msg.method]
  if (!handler) {
    sendJsonRpcError(
      ws,
      state,
      rpcId,
      JSONRPC_METHOD_NOT_FOUND,
      `Method not found: ${msg.method}`,
      true,
    )
    return
  }

  try {
    await handler(ws, msg.params, rpcId)
  } catch (error) {
    const message = getErrorMessage(error)
    const fallbackCode = message.startsWith('Invalid ')
      ? JSONRPC_INVALID_PARAMS
      : JSONRPC_INTERNAL_ERROR
    const code = extractJsonRpcErrorCode(error, fallbackCode)
    sendJsonRpcError(ws, state, rpcId, code, message, true)
  }
}

import type * as acp from '@agentclientprotocol/sdk'
import type { WSContext } from 'hono/ws'
import { cancelPendingPermissions } from './acp-client.js'
import {
  extractJsonRpcErrorCode,
  getErrorMessage,
  send,
  sendJsonRpcError,
  sendJsonRpcResult,
} from './client-send.js'
import { resolveNewSessionPermissionMode } from './permission-mode.js'
import {
  clients,
  getDefaultPermissionMode,
  getServerConfig,
  logAgent,
  logPrompt,
  logSession,
  logWs,
} from './runtime-state.js'
import {
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  type ContentBlock,
  type JsonRpcId,
} from './types.js'

export async function handleNewSession(
  ws: WSContext,
  params: {
    cwd?: string
    permissionMode?: string
    mcpServers?: acp.McpServer[]
    _meta?: Record<string, unknown>
  },
  rpcId?: JsonRpcId,
): Promise<void> {
  const state = clients.get(ws)
  if (!state?.connection) {
    logAgent.warn(
      {
        hasState: !!state,
        hasProcess: !!state?.process,
        processKilled: state?.process?.killed,
        exitCode: state?.process?.exitCode,
      },
      'handleNewSession: not connected to agent',
    )
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      JSONRPC_INVALID_REQUEST,
      'Not connected to agent',
      rpcId !== undefined,
    )
    return
  }

  const { cwd: AGENT_CWD } = getServerConfig()

  try {
    const sessionCwd = params.cwd || AGENT_CWD
    const defaultPermissionMode =
      getDefaultPermissionMode() ?? process.env.ACP_PERMISSION_MODE
    let permissionMode: string | undefined
    let baseMeta: Record<string, unknown> | undefined
    try {
      let metaPermissionMode: string | undefined
      if (params._meta) {
        const { permissionMode: rawMetaMode, ...restMeta } = params._meta
        baseMeta = restMeta
        if (rawMetaMode !== undefined) {
          if (typeof rawMetaMode !== 'string') {
            throw new Error(
              'Invalid permissionMode: expected a non-empty string.',
            )
          }
          metaPermissionMode = resolveNewSessionPermissionMode(
            rawMetaMode,
            defaultPermissionMode,
          )
        }
      }
      permissionMode = resolveNewSessionPermissionMode(
        params.permissionMode ?? metaPermissionMode,
        defaultPermissionMode,
      )
    } catch (error) {
      sendJsonRpcError(
        ws,
        state,
        rpcId ?? null,
        JSONRPC_INVALID_PARAMS,
        getErrorMessage(error),
        rpcId !== undefined,
      )
      return
    }
    const meta =
      baseMeta !== undefined || permissionMode
        ? {
            ...(baseMeta ?? {}),
            ...(permissionMode ? { permissionMode } : {}),
          }
        : undefined
    const result = await state.connection.newSession({
      cwd: sessionCwd,
      mcpServers: params.mcpServers ?? [],
      ...(meta ? { _meta: meta } : {}),
    })

    state.sessionId = result.sessionId
    state.modelState = result.models ?? null
    logSession.info(
      {
        sessionId: result.sessionId,
        cwd: sessionCwd,
        hasModels: !!result.models,
      },
      'created',
    )

    if (rpcId !== undefined) {
      // ACP v1 JSON-RPC response: forward raw NewSessionResponse untouched.
      sendJsonRpcResult(ws, rpcId, result)
    } else {
      send(ws, 'session_created', {
        ...result,
        promptCapabilities: state.promptCapabilities,
        models: state.modelState,
      })
    }
  } catch (error) {
    const message = getErrorMessage(error)
    logSession.error({ error: message }, 'create failed')
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      extractJsonRpcErrorCode(error, JSONRPC_INTERNAL_ERROR),
      `Failed to create session: ${message}`,
      rpcId !== undefined,
    )
  }
}

// ============================================================================
// Session History Operations
// Reference: Zed's AgentConnection trait - list_sessions, load_session, resume_session
// ============================================================================

export async function handleListSessions(
  ws: WSContext,
  params: {
    cwd?: string | null
    cursor?: string | null
    _meta?: Record<string, unknown>
  },
  rpcId?: JsonRpcId,
): Promise<void> {
  const state = clients.get(ws)
  if (!state?.connection) {
    logAgent.warn(
      {
        hasState: !!state,
        hasProcess: !!state?.process,
        processKilled: state?.process?.killed,
        exitCode: state?.process?.exitCode,
      },
      'handleListSessions: not connected to agent',
    )
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      JSONRPC_INVALID_REQUEST,
      'Not connected to agent',
      rpcId !== undefined,
    )
    return
  }

  if (!state.agentCapabilities?.sessionCapabilities?.list) {
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      JSONRPC_METHOD_NOT_FOUND,
      'Listing sessions is not supported by this agent',
      rpcId !== undefined,
    )
    return
  }

  try {
    const result = await state.connection.listSessions({
      cwd: params.cwd,
      cursor: params.cursor,
      ...(params._meta ? { _meta: params._meta } : {}),
    })

    if (rpcId !== undefined) {
      logSession.info(
        {
          total: result.sessions.length,
          hasMore: !!result.nextCursor,
        },
        'listed',
      )
      // ACP v1 JSON-RPC response: forward raw ListSessionsResponse without
      // truncating sessions (preserving cursor pagination consistency).
      sendJsonRpcResult(ws, rpcId, result)
      return
    }

    const MAX_SESSIONS = 20
    const sessions = result.sessions.slice(0, MAX_SESSIONS)
    logSession.info(
      {
        total: result.sessions.length,
        returned: sessions.length,
        hasMore: !!result.nextCursor,
      },
      'listed',
    )

    send(ws, 'session_list', {
      sessions: sessions.map((s: acp.SessionInfo) => ({
        _meta: s._meta,
        cwd: s.cwd,
        sessionId: s.sessionId,
        title: s.title,
        updatedAt: s.updatedAt,
      })),
      nextCursor: result.nextCursor,
      _meta: result._meta,
    })
  } catch (error) {
    const message = getErrorMessage(error)
    logSession.error({ error: message }, 'list failed')
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      extractJsonRpcErrorCode(error, JSONRPC_INTERNAL_ERROR),
      `Failed to list sessions: ${message}`,
      rpcId !== undefined,
    )
  }
}

export async function handleLoadSession(
  ws: WSContext,
  params: {
    sessionId: string
    cwd?: string
    mcpServers?: acp.McpServer[]
    _meta?: Record<string, unknown>
  },
  rpcId?: JsonRpcId,
): Promise<void> {
  const state = clients.get(ws)
  if (!state?.connection) {
    logAgent.warn(
      {
        hasState: !!state,
        hasProcess: !!state?.process,
        processKilled: state?.process?.killed,
        exitCode: state?.process?.exitCode,
      },
      'handleLoadSession: not connected to agent',
    )
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      JSONRPC_INVALID_REQUEST,
      'Not connected to agent',
      rpcId !== undefined,
    )
    return
  }

  if (!state.agentCapabilities?.loadSession) {
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      JSONRPC_METHOD_NOT_FOUND,
      'Loading sessions is not supported by this agent',
      rpcId !== undefined,
    )
    return
  }

  const { cwd: AGENT_CWD } = getServerConfig()

  try {
    const sessionCwd = params.cwd || AGENT_CWD
    const sessionId = params.sessionId
    const result = await state.connection.loadSession({
      sessionId,
      cwd: sessionCwd,
      mcpServers: params.mcpServers ?? [],
      ...(params._meta ? { _meta: params._meta } : {}),
    })

    state.sessionId = sessionId
    state.modelState = result?.models ?? null
    logSession.info({ sessionId, cwd: sessionCwd }, 'loaded')

    if (rpcId !== undefined) {
      // ACP v1 JSON-RPC response: forward raw LoadSessionResponse untouched
      // (preserving modes, configOptions, models, _meta).
      sendJsonRpcResult(ws, rpcId, result ?? {})
    } else {
      send(ws, 'session_loaded', {
        sessionId,
        promptCapabilities: state.promptCapabilities,
        models: state.modelState,
      })
    }
  } catch (error) {
    const message = getErrorMessage(error)
    logSession.error({ error: message }, 'load failed')
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      extractJsonRpcErrorCode(error, JSONRPC_INTERNAL_ERROR),
      `Failed to load session: ${message}`,
      rpcId !== undefined,
    )
  }
}

export async function handleResumeSession(
  ws: WSContext,
  params: {
    sessionId: string
    cwd?: string
    mcpServers?: acp.McpServer[]
    _meta?: Record<string, unknown>
  },
  rpcId?: JsonRpcId,
): Promise<void> {
  const state = clients.get(ws)
  if (!state?.connection) {
    logAgent.warn(
      {
        hasState: !!state,
        hasProcess: !!state?.process,
        processKilled: state?.process?.killed,
        exitCode: state?.process?.exitCode,
      },
      'handleResumeSession: not connected to agent',
    )
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      JSONRPC_INVALID_REQUEST,
      'Not connected to agent',
      rpcId !== undefined,
    )
    return
  }

  if (!state.agentCapabilities?.sessionCapabilities?.resume) {
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      JSONRPC_METHOD_NOT_FOUND,
      'Resuming sessions is not supported by this agent',
      rpcId !== undefined,
    )
    return
  }

  const { cwd: AGENT_CWD } = getServerConfig()

  try {
    const sessionCwd = params.cwd || AGENT_CWD
    const sessionId = params.sessionId
    const result = await state.connection.unstable_resumeSession({
      sessionId,
      cwd: sessionCwd,
      ...(params.mcpServers !== undefined
        ? { mcpServers: params.mcpServers }
        : {}),
      ...(params._meta ? { _meta: params._meta } : {}),
    })

    state.sessionId = sessionId
    state.modelState = result?.models ?? null
    logSession.info({ sessionId, cwd: sessionCwd }, 'resumed')

    if (rpcId !== undefined) {
      // ACP v1 JSON-RPC response: forward raw ResumeSessionResponse untouched
      // (preserving modes, configOptions, models, _meta).
      sendJsonRpcResult(ws, rpcId, result ?? {})
    } else {
      send(ws, 'session_resumed', {
        sessionId,
        promptCapabilities: state.promptCapabilities,
        models: state.modelState,
      })
    }
  } catch (error) {
    const message = getErrorMessage(error)
    logSession.error({ error: message }, 'resume failed')
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      extractJsonRpcErrorCode(error, JSONRPC_INTERNAL_ERROR),
      `Failed to resume session: ${message}`,
      rpcId !== undefined,
    )
  }
}

// Reference: Zed's AcpThread.send() forwards Vec<acp::ContentBlock> to agent
export async function handlePrompt(
  ws: WSContext,
  params: {
    content: ContentBlock[]
    sessionId?: string
    messageId?: string | null
    _meta?: Record<string, unknown>
  },
  rpcId?: JsonRpcId,
): Promise<void> {
  const state = clients.get(ws)
  const targetSessionId = params.sessionId ?? state?.sessionId ?? null
  if (!state?.connection || !targetSessionId) {
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      JSONRPC_INVALID_REQUEST,
      'No active session',
      rpcId !== undefined,
    )
    return
  }

  const trackedPromptId =
    rpcId !== undefined && rpcId !== null ? rpcId : undefined
  if (trackedPromptId !== undefined) {
    state.inFlightPromptSessions.set(trackedPromptId, targetSessionId)
  }

  try {
    const firstText = params.content.find(b => b.type === 'text')?.text
    const images = params.content.filter(b => b.type === 'image')
    logPrompt.debug(
      {
        text: firstText?.slice(0, 100),
        imageCount: images.length,
        blockCount: params.content.length,
      },
      'sending',
    )

    const result = await state.connection.prompt({
      sessionId: targetSessionId,
      prompt: params.content as acp.ContentBlock[],
      ...(params.messageId !== undefined
        ? { messageId: params.messageId }
        : {}),
      ...(params._meta !== undefined ? { _meta: params._meta } : {}),
    })

    logPrompt.info({ stopReason: result.stopReason }, 'completed')
    if (rpcId !== undefined) {
      sendJsonRpcResult(ws, rpcId, result)
    } else {
      send(ws, 'prompt_complete', result)
    }
  } catch (error) {
    const message = getErrorMessage(error)
    logPrompt.error({ error: message }, 'failed')
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      extractJsonRpcErrorCode(error, JSONRPC_INTERNAL_ERROR),
      `Prompt failed: ${message}`,
      rpcId !== undefined,
    )
  } finally {
    if (trackedPromptId !== undefined) {
      state.inFlightPromptSessions.delete(trackedPromptId)
    }
  }
}

// Handle cancel request from client
export async function handleCancel(
  ws: WSContext,
  sessionId?: string,
): Promise<void> {
  const state = clients.get(ws)
  const targetSessionId = sessionId ?? state?.sessionId ?? null
  if (!state?.connection || !targetSessionId) {
    logWs.warn('cancel requested but no active session')
    return
  }

  logSession.info({ sessionId: targetSessionId }, 'cancel requested')
  cancelPendingPermissions(state, targetSessionId)

  try {
    await state.connection.cancel({ sessionId: targetSessionId })
    logSession.info({ sessionId: targetSessionId }, 'cancel sent')
  } catch (error) {
    logSession.error({ error: getErrorMessage(error) }, 'cancel failed')
  }
}

// Reference: Zed's AgentModelSelector.select_model() calls connection.set_session_model()
export async function handleSetSessionModel(
  ws: WSContext,
  params: {
    modelId: string
    sessionId?: string
    _meta?: Record<string, unknown>
  },
  rpcId?: JsonRpcId,
): Promise<void> {
  const state = clients.get(ws)
  const targetSessionId = params.sessionId ?? state?.sessionId ?? null
  if (!state?.connection || !targetSessionId) {
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      JSONRPC_INVALID_REQUEST,
      'No active session',
      rpcId !== undefined,
    )
    return
  }

  if (rpcId === undefined && !state.modelState) {
    sendJsonRpcError(
      ws,
      state,
      null,
      JSONRPC_METHOD_NOT_FOUND,
      'Model selection not supported by this agent',
    )
    return
  }

  try {
    logSession.info(
      { sessionId: targetSessionId, modelId: params.modelId },
      'setting model',
    )
    const result = await state.connection.unstable_setSessionModel({
      sessionId: targetSessionId,
      modelId: params.modelId,
      ...(params._meta !== undefined ? { _meta: params._meta } : {}),
    })
    if (state.modelState && targetSessionId === state.sessionId) {
      state.modelState = { ...state.modelState, currentModelId: params.modelId }
    }
    if (rpcId !== undefined) {
      // ACP v1 SetSessionModelResponse is `{}` (optional `_meta`).
      sendJsonRpcResult(ws, rpcId, result ?? {})
    } else {
      send(ws, 'model_changed', { modelId: params.modelId })
    }
    logSession.info({ modelId: params.modelId }, 'model changed')
  } catch (error) {
    const message = getErrorMessage(error)
    logSession.error({ error: message }, 'set model failed')
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      extractJsonRpcErrorCode(error, JSONRPC_INTERNAL_ERROR),
      `Failed to set model: ${message}`,
      rpcId !== undefined,
    )
  }
}

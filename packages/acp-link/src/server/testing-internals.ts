import type { ChildProcess } from 'node:child_process'
import * as acp from '@agentclientprotocol/sdk'
import type { WSContext } from 'hono/ws'
import type { RcsUpstreamClient } from '../rcs-upstream.js'
import type { JsonRpc2ClientMessage, JsonRpc2Response } from '../ws-message.js'
import { createClient } from './acp-client.js'
import {
  dispatchClientMessage,
  dispatchJsonRpcMessage,
  dispatchJsonRpcResponse,
} from './dispatch.js'
import { handleDisconnect } from './handlers-agent.js'
import {
  clients,
  createRelayWs,
  getRcsUpstream,
  getServerConfig,
  setDefaultPermissionMode,
  setRcsUpstream,
  setServerConfig,
  type ServerConfigFields,
} from './runtime-state.js'
import { handleIncomingWsMessage, handleRelayMessage } from './start-server.js'
import {
  createClientState,
  type AgentCapabilities,
  type ClientProtocolMode,
  type ProxyMessage,
  type SessionModelState,
} from './types.js'

export function assertTestingInternalsEnabled(): void {
  if (process.env.ACP_LINK_TEST_INTERNALS === '1') {
    return
  }

  throw new Error(
    'acp-link test internals are disabled outside test execution.',
  )
}

export const __testing = {
  dispatchClientMessage(ws: WSContext, data: unknown): Promise<void> {
    assertTestingInternalsEnabled()
    return dispatchClientMessage(ws, data as ProxyMessage)
  },
  dispatchJsonRpcMessage(ws: WSContext, data: unknown): Promise<void> {
    assertTestingInternalsEnabled()
    return dispatchJsonRpcMessage(ws, data as JsonRpc2ClientMessage)
  },
  dispatchJsonRpcResponse(ws: WSContext, data: unknown): void {
    assertTestingInternalsEnabled()
    dispatchJsonRpcResponse(ws, data as JsonRpc2Response)
  },
  handleIncomingWsMessage(ws: WSContext, rawData: unknown): Promise<void> {
    assertTestingInternalsEnabled()
    return handleIncomingWsMessage(ws, rawData)
  },
  handleRelayMessage(
    relayWs: WSContext,
    msg: Record<string, unknown>,
  ): Promise<void> {
    assertTestingInternalsEnabled()
    return handleRelayMessage(relayWs, msg)
  },
  handleDisconnect(ws: WSContext): void {
    assertTestingInternalsEnabled()
    handleDisconnect(ws)
  },
  createRelayWs(): WSContext {
    assertTestingInternalsEnabled()
    return createRelayWs()
  },
  setRcsUpstream(client: RcsUpstreamClient | null): () => void {
    assertTestingInternalsEnabled()
    const previous = getRcsUpstream()
    setRcsUpstream(client)
    return () => {
      setRcsUpstream(previous)
    }
  },
  setServerConfig(fields: ServerConfigFields): () => void {
    assertTestingInternalsEnabled()
    const previous = getServerConfig()
    setServerConfig(fields)
    return () => {
      setServerConfig(previous)
    }
  },
  createClient(ws: WSContext): acp.Client {
    assertTestingInternalsEnabled()
    const state = clients.get(ws)
    if (!state) {
      throw new Error('Client not registered')
    }
    return createClient(ws, state)
  },
  registerClient(
    ws: WSContext,
    state: {
      connection?: unknown
      process?: ChildProcess | null
      sessionId?: string | null
      clientInfo?: { name: string; version: string }
      clientCapabilities?: Record<string, unknown>
      agentCapabilities?: AgentCapabilities | null
      modelState?: SessionModelState | null
      lastInitResult?: acp.InitializeResponse | null
      protocolMode?: ClientProtocolMode
      jsonRpc?: boolean
    },
  ): () => void {
    assertTestingInternalsEnabled()
    const full = createClientState()
    full.process = state.process ?? null
    full.connection = (state.connection ??
      null) as acp.ClientSideConnection | null
    full.sessionId = state.sessionId ?? null
    if (state.clientInfo) full.clientInfo = state.clientInfo
    if (state.clientCapabilities)
      full.clientCapabilities = state.clientCapabilities
    if (state.agentCapabilities !== undefined)
      full.agentCapabilities = state.agentCapabilities
    if (state.modelState !== undefined) full.modelState = state.modelState
    if (state.lastInitResult !== undefined)
      full.lastInitResult = state.lastInitResult
    if (state.protocolMode !== undefined) {
      full.protocolMode = state.protocolMode
    } else if (typeof state.jsonRpc === 'boolean') {
      full.protocolMode = state.jsonRpc ? 'jsonrpc' : 'legacy'
    }
    clients.set(ws, full)
    return () => {
      clients.delete(ws)
    }
  },
  getClientSessionId(ws: WSContext): string | null | undefined {
    assertTestingInternalsEnabled()
    return clients.get(ws)?.sessionId
  },
  getClientState(ws: WSContext) {
    assertTestingInternalsEnabled()
    const state = clients.get(ws)
    if (!state) return undefined
    return {
      sessionId: state.sessionId,
      modelState: state.modelState,
      clientInfo: state.clientInfo,
      clientCapabilities: state.clientCapabilities,
      pendingPermissionCount: state.pendingPermissions.size,
      inFlightPromptCount: state.inFlightPromptSessions.size,
      hasProcess: state.process !== null,
      hasConnection: state.connection !== null,
      protocolMode: state.protocolMode,
      jsonRpc: state.protocolMode === 'jsonrpc',
    }
  },
  setDefaultPermissionMode(mode: string | undefined): () => void {
    assertTestingInternalsEnabled()
    const previous = setDefaultPermissionMode(mode)
    return () => {
      setDefaultPermissionMode(previous)
    }
  },
}

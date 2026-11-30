import { Writable, Readable } from 'node:stream'
import { type ChildProcess, spawn } from 'node:child_process'
import * as acp from '@agentclientprotocol/sdk'
import type { WSContext } from 'hono/ws'
import {
  extractJsonRpcErrorCode,
  getErrorMessage,
  send,
  sendJsonRpcError,
  sendJsonRpcResult,
} from './client-send.js'
import { cancelPendingPermissions, createClient } from './acp-client.js'
import { buildAgentEnv } from './permission-mode.js'
import { clients, getServerConfig, logAgent } from './runtime-state.js'
import {
  JSONRPC_INTERNAL_ERROR,
  type AgentCapabilities,
  type ClientState,
  type JsonRpcId,
} from './types.js'

export async function handleConnect(
  ws: WSContext,
  rpcId?: JsonRpcId,
): Promise<void> {
  const state = clients.get(ws)
  if (!state) return

  // Serialize concurrent initialize/connect requests so a second caller waits
  // for the in-flight handshake instead of double-spawning or reading partial state.
  while (state.connectingPromise) {
    await state.connectingPromise
    if (clients.get(ws) !== state) return
  }

  const {
    command: AGENT_COMMAND,
    args: AGENT_ARGS,
    cwd: AGENT_CWD,
  } = getServerConfig()

  // If already connected to a running agent, just resend status / init result.
  // This handles frontend reconnections without restarting the agent process.
  // Check both .killed and .exitCode to detect crashed processes.
  if (
    state.connection &&
    state.process &&
    !state.process.killed &&
    state.process.exitCode === null
  ) {
    logAgent.info('already connected, resending status')
    if (rpcId !== undefined) {
      sendJsonRpcResult(
        ws,
        rpcId,
        state.lastInitResult ?? {
          protocolVersion: state.protocolVersion ?? acp.PROTOCOL_VERSION,
          ...(state.agentInfo ? { agentInfo: state.agentInfo } : {}),
          ...(state.agentCapabilities
            ? { agentCapabilities: state.agentCapabilities }
            : {}),
        },
      )
    } else {
      send(ws, 'status', {
        connected: true,
        agentInfo: state.agentInfo ?? { name: AGENT_COMMAND },
        capabilities: state.agentCapabilities,
        protocolVersion: state.protocolVersion,
      })
    }
    return
  }

  // Tests may dispatch initialize without configureServer; refuse spawn with
  // undefined command instead of hanging / throwing TypeError from child_process.
  if (!AGENT_COMMAND) {
    logAgent.error({ error: 'agent command not configured' }, 'connect failed')
    sendJsonRpcError(
      ws,
      state,
      rpcId ?? null,
      JSONRPC_INTERNAL_ERROR,
      'Agent command is not configured',
      rpcId !== undefined,
    )
    if (rpcId === undefined) {
      send(ws, 'status', { connected: false })
    }
    return
  }

  // Kill existing process if any (only if not healthy)
  if (state.process) {
    cancelPendingPermissions(state)
    state.inFlightPromptSessions.clear()
    state.process.kill()
    state.process = null
    state.connection = null
    state.lastInitResult = null
  }

  const connectPromise = (async () => {
    let agentProcess: ChildProcess | null = null
    try {
      logAgent.info({ command: AGENT_COMMAND, args: AGENT_ARGS }, 'spawning')

      agentProcess = spawn(AGENT_COMMAND, AGENT_ARGS, {
        cwd: AGENT_CWD,
        stdio: ['pipe', 'pipe', 'inherit'],
        env: buildAgentEnv(),
      })

      state.process = agentProcess

      // Guard against unhandled 'error' events on spawn failures (e.g. ENOENT)
      agentProcess.on('error', err => {
        logAgent.error({ error: getErrorMessage(err) }, 'agent process error')
      })

      // Clean up state and cancel pending permissions when agent process exits
      const spawnedProcess = agentProcess
      spawnedProcess.on('exit', code => {
        logAgent.info({ exitCode: code }, 'agent process exited')
        // Only clear if this is still the current process
        if (state.process === spawnedProcess) {
          cancelPendingPermissions(state)
          state.inFlightPromptSessions.clear()
          state.process = null
          state.connection = null
          state.sessionId = null
          state.modelState = null
          state.lastInitResult = null
        }
      })

      const input = Writable.toWeb(
        agentProcess.stdin!,
      ) as unknown as WritableStream<Uint8Array>
      const output = Readable.toWeb(
        agentProcess.stdout!,
      ) as unknown as ReadableStream<Uint8Array>

      const stream = acp.ndJsonStream(input, output)
      const connection = new acp.ClientSideConnection(
        _agent => createClient(ws, state),
        stream,
      )

      const initResult = await connection.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        // Forward the real client identity/capabilities (audit §8.7). Falls back
        // to the Zed defaults only when the client did not provide any.
        clientInfo: state.clientInfo,
        clientCapabilities: state.clientCapabilities,
      })

      // If the client disconnected while initialize() was in flight, tear down
      // the just-initialized child process instead of publishing stale state.
      if (state.process !== agentProcess || clients.get(ws) !== state) {
        if (!agentProcess.killed && agentProcess.exitCode === null) {
          agentProcess.kill()
        }
        return
      }

      // Only publish state.connection after initialize() succeeds so failed or
      // concurrent handshakes never hit the "already connected" fast path.
      state.connection = connection

      // Pass the raw agentCapabilities through unchanged so present and future
      // capability fields (auth, terminal, ...) reach the client (audit §8.6).
      const agentCaps = initResult.agentCapabilities
      state.agentCapabilities = (agentCaps as AgentCapabilities | null) ?? null
      state.promptCapabilities = agentCaps?.promptCapabilities ?? null
      // Remember the negotiated protocolVersion + agentInfo + raw initResult so
      // reconnects and JSON-RPC initialize responses preserve ACP v1 fields (§8.13).
      state.protocolVersion = initResult.protocolVersion
      state.agentInfo =
        (initResult.agentInfo as ClientState['agentInfo'] | null | undefined) ??
        null
      state.lastInitResult = initResult

      logAgent.info(
        {
          protocolVersion: initResult.protocolVersion,
          loadSession: !!state.agentCapabilities?.loadSession,
          sessionList: !!state.agentCapabilities?.sessionCapabilities?.list,
          sessionResume: !!state.agentCapabilities?.sessionCapabilities?.resume,
          hasMcp: !!state.agentCapabilities?.mcpCapabilities,
        },
        'initialized',
      )

      if (rpcId !== undefined) {
        // ACP v1 JSON-RPC response: return the raw InitializeResponse untouched
        // (protocolVersion, agentInfo, agentCapabilities, authMethods, _meta).
        sendJsonRpcResult(ws, rpcId, initResult)
      } else {
        send(ws, 'status', {
          connected: true,
          agentInfo: initResult.agentInfo,
          capabilities: state.agentCapabilities,
          // Surface the negotiated protocolVersion to downstream clients (audit §8.13).
          protocolVersion: initResult.protocolVersion,
        })
      }

      connection.closed.then(() => {
        logAgent.info('connection closed')
        if (state.connection === connection) {
          cancelPendingPermissions(state)
          state.inFlightPromptSessions.clear()
          state.connection = null
          state.sessionId = null
          state.modelState = null
          state.lastInitResult = null
          send(ws, 'status', { connected: false })
        }
      })
    } catch (error) {
      const message = getErrorMessage(error)
      logAgent.error({ error: message }, 'connect failed')
      if (agentProcess) {
        if (state.process === agentProcess) {
          cancelPendingPermissions(state)
          state.process = null
        }
        if (!agentProcess.killed && agentProcess.exitCode === null) {
          agentProcess.kill()
        }
      }
      state.connection = null
      state.sessionId = null
      state.modelState = null
      state.lastInitResult = null
      state.inFlightPromptSessions.clear()
      sendJsonRpcError(
        ws,
        state,
        rpcId ?? null,
        extractJsonRpcErrorCode(error, JSONRPC_INTERNAL_ERROR),
        `Failed to connect: ${message}`,
        rpcId !== undefined,
      )
    }
  })()

  state.connectingPromise = connectPromise
  try {
    await connectPromise
  } finally {
    if (state.connectingPromise === connectPromise) {
      state.connectingPromise = null
    }
  }
}

export function handleDisconnect(ws: WSContext): void {
  const state = clients.get(ws)
  if (!state) return

  cancelPendingPermissions(state)
  state.inFlightPromptSessions.clear()
  if (state.process) {
    state.process.kill()
    state.process = null
  }
  state.connection = null
  state.sessionId = null
  state.modelState = null
  state.lastInitResult = null

  send(ws, 'status', { connected: false })
}

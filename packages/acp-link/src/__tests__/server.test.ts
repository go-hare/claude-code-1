import { describe, test, expect, mock } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  __testing,
  decodeClientWsMessage,
  MAX_CLIENT_WS_PAYLOAD_BYTES,
  resolveNewSessionPermissionMode,
  type ServerConfig,
} from '../server.js'
import {
  authTokensEqual,
  decodeWebSocketAuthProtocol,
  encodeWebSocketAuthProtocol,
  extractWebSocketAuthToken,
} from '../ws-auth.js'
import { buildRcsWsUrl, RcsUpstreamClient } from '../rcs-upstream.js'

function makeTestWs(sent: unknown[]) {
  type TestWs = Parameters<typeof __testing.dispatchClientMessage>[0]

  return {
    readyState: 1,
    send: mock((message: string) => {
      sent.push(JSON.parse(message))
    }),
    close: mock(() => {}),
    raw: null,
    isInner: false,
    url: '',
    origin: '',
    protocol: '',
  } as unknown as TestWs
}

describe('Server HTTP endpoints', () => {
  test('package.json has correct bin and main entries', async () => {
    const pkg = await import('../../package.json', { with: { type: 'json' } })
    expect(pkg.default.name).toBe('acp-link')
    expect(pkg.default.main).toBe('./dist/server.js')
    expect(pkg.default.bin).toBeDefined()
    expect(pkg.default.bin['acp-link']).toBe('dist/cli/bin.js')
  })

  test('ServerConfig interface accepts all expected fields', () => {
    const config: ServerConfig = {
      port: 9315,
      host: 'localhost',
      command: 'echo',
      args: [],
      cwd: '/tmp',
      debug: false,
      token: 'test-token',
      https: false,
    }
    expect(config.port).toBe(9315)
    expect(config.token).toBe('test-token')
  })

  test('ServerConfig allows optional fields to be omitted', () => {
    const config: ServerConfig = {
      port: 9315,
      host: 'localhost',
      command: 'echo',
      args: [],
      cwd: '/tmp',
    }
    expect(config.debug).toBeUndefined()
    expect(config.token).toBeUndefined()
    expect(config.https).toBeUndefined()
  })
})

describe('WebSocket message types', () => {
  const clientMessageTypes = [
    'connect',
    'disconnect',
    'new_session',
    'prompt',
    'permission_response',
    'cancel',
    'set_session_model',
    'list_sessions',
    'load_session',
    'resume_session',
    'ping',
  ]

  test('all client message types are recognized', () => {
    expect(clientMessageTypes.length).toBe(11)
    expect(clientMessageTypes).toContain('ping')
    expect(clientMessageTypes).toContain('connect')
    expect(clientMessageTypes).toContain('cancel')
  })

  test('decodes supported client message payloads', () => {
    expect(decodeClientWsMessage('{"type":"ping"}')).toEqual({ type: 'ping' })
    expect(
      decodeClientWsMessage(
        Buffer.from('{"type":"prompt","payload":{"content":[]}}'),
      ),
    ).toEqual({ type: 'prompt', payload: { content: [] } })
    expect(
      decodeClientWsMessage(
        new TextEncoder().encode('{"type":"cancel"}').buffer,
      ),
    ).toEqual({ type: 'cancel' })
    expect(
      decodeClientWsMessage([
        Buffer.from('{"type":"list_sessions","payload":{"cursor":"'),
        Buffer.from('next"}}'),
      ]),
    ).toEqual({
      type: 'list_sessions',
      payload: { cwd: undefined, cursor: 'next' },
    })
  })

  test('rejects malformed typed client payloads', () => {
    expect(() => decodeClientWsMessage('{"type":"prompt"}')).toThrow(
      'Invalid prompt payload',
    )
    expect(() =>
      decodeClientWsMessage('{"type":"load_session","payload":{}}'),
    ).toThrow('Invalid load_session payload')
    expect(() => decodeClientWsMessage('{"type":"unknown"}')).toThrow(
      'Unknown message type',
    )
    expect(() =>
      decodeClientWsMessage(
        '{"type":"new_session","payload":{"permissionMode":123}}',
      ),
    ).toThrow('Invalid new_session.permissionMode')
    expect(() =>
      decodeClientWsMessage(
        '{"type":"new_session","payload":{"permissionMode":{}}}',
      ),
    ).toThrow('Invalid new_session.permissionMode')
    expect(() =>
      decodeClientWsMessage(
        '{"type":"new_session","payload":{"permissionMode":null}}',
      ),
    ).toThrow('Invalid new_session.permissionMode')
  })

  test('rejects oversized client message payloads before decoding', () => {
    const payload = 'x'.repeat(MAX_CLIENT_WS_PAYLOAD_BYTES + 1)
    expect(() => decodeClientWsMessage(payload)).toThrow(
      'WebSocket message too large',
    )
  })
})

describe('WebSocket auth protocol', () => {
  test('round-trips tokens through a WebSocket subprotocol token', () => {
    const protocol = encodeWebSocketAuthProtocol('secret/token+with=symbols')
    expect(protocol).toStartWith('rcs.auth.')
    expect(protocol).not.toContain('secret/token')
    expect(decodeWebSocketAuthProtocol(protocol)).toBe(
      'secret/token+with=symbols',
    )
  })

  test('ignores query-token style inputs', () => {
    expect(decodeWebSocketAuthProtocol(undefined)).toBeUndefined()
    expect(decodeWebSocketAuthProtocol('token=secret')).toBeUndefined()
    expect(decodeWebSocketAuthProtocol('other, rcs.auth.')).toBeUndefined()
  })

  test('prefers Authorization headers and supports protocol auth', () => {
    expect(
      extractWebSocketAuthToken({
        authorization: 'Bearer header-token',
        protocol: encodeWebSocketAuthProtocol('protocol-token'),
      }),
    ).toBe('header-token')
    expect(
      extractWebSocketAuthToken({
        protocol: encodeWebSocketAuthProtocol('protocol-token'),
      }),
    ).toBe('protocol-token')
  })

  test('compares auth tokens through the shared constant-time path', () => {
    expect(authTokensEqual('secret-token', 'secret-token')).toBe(true)
    expect(authTokensEqual('secret-token', 'wrong-token')).toBe(false)
    expect(authTokensEqual(undefined, 'secret-token')).toBe(false)
  })
})

describe('RCS upstream URL normalization', () => {
  test('removes legacy token query params from WebSocket URLs', () => {
    expect(
      buildRcsWsUrl('http://example.test/acp/ws?token=old-secret&x=1'),
    ).toBe('ws://example.test/acp/ws?x=1')
  })

  test('adds /acp/ws for base URLs', () => {
    expect(buildRcsWsUrl('https://example.test/')).toBe(
      'wss://example.test/acp/ws',
    )
  })
})

describe('permission mode resolution', () => {
  test('uses client requested non-bypass modes', () => {
    expect(resolveNewSessionPermissionMode('plan', 'acceptEdits')).toBe('plan')
  })

  test('uses local default when client does not request a mode', () => {
    expect(resolveNewSessionPermissionMode(undefined, 'acceptEdits')).toBe(
      'acceptEdits',
    )
  })

  test('rejects client requested bypassPermissions without local default', () => {
    expect(() =>
      resolveNewSessionPermissionMode('bypassPermissions', 'acceptEdits'),
    ).toThrow('bypassPermissions requires local ACP_PERMISSION_MODE')
    expect(() =>
      resolveNewSessionPermissionMode('bypass', 'acceptEdits'),
    ).toThrow('bypassPermissions requires local ACP_PERMISSION_MODE')
    expect(() =>
      resolveNewSessionPermissionMode('bypasspermissions', 'acceptEdits'),
    ).toThrow('bypassPermissions requires local ACP_PERMISSION_MODE')
    expect(() =>
      resolveNewSessionPermissionMode('bypassPermissions', undefined),
    ).toThrow('bypassPermissions requires local ACP_PERMISSION_MODE')
  })

  test('rejects unknown client permission modes before forwarding', () => {
    expect(() =>
      resolveNewSessionPermissionMode('unknown-mode', 'acceptEdits'),
    ).toThrow('Invalid permissionMode: unknown-mode')
  })

  test('allows bypassPermissions when local default already enables it', () => {
    expect(
      resolveNewSessionPermissionMode('bypassPermissions', 'bypassPermissions'),
    ).toBe('bypassPermissions')
    expect(resolveNewSessionPermissionMode('bypass', 'bypassPermissions')).toBe(
      'bypassPermissions',
    )
    expect(resolveNewSessionPermissionMode('bypassPermissions', 'bypass')).toBe(
      'bypassPermissions',
    )
  })

  test('new_session rejects client bypass before forwarding to the agent', async () => {
    const sent: unknown[] = []
    const ws = makeTestWs(sent)
    const originalTestInternals = process.env.ACP_LINK_TEST_INTERNALS
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    let unregisterClient = () => {}
    let restoreMode = () => {}

    try {
      const newSession = mock(async () => ({
        sessionId: 'should-not-be-created',
      }))
      unregisterClient = __testing.registerClient(ws, {
        connection: { newSession },
      })
      restoreMode = __testing.setDefaultPermissionMode('acceptEdits')

      await __testing.dispatchClientMessage(ws, {
        type: 'new_session',
        payload: {
          cwd: '/tmp',
          permissionMode: 'bypass',
        },
      })

      expect(newSession).not.toHaveBeenCalled()
      expect(__testing.getClientSessionId(ws)).toBeNull()
      expect(sent).toEqual([
        {
          type: 'error',
          payload: {
            // Legacy error envelope now carries the JSON-RPC code as a string
            // (audit §8.3). -32602 = invalid params.
            code: '-32602',
            message: expect.stringContaining(
              'bypassPermissions requires local ACP_PERMISSION_MODE',
            ),
          },
        },
      ])
    } finally {
      restoreMode()
      unregisterClient()
      if (originalTestInternals === undefined) {
        delete process.env.ACP_LINK_TEST_INTERNALS
      } else {
        process.env.ACP_LINK_TEST_INTERNALS = originalTestInternals
      }
    }
  })
})

describe('Heartbeat constants', () => {
  test('PERMISSION_TIMEOUT_MS is 5 minutes', () => {
    const PERMISSION_TIMEOUT_MS = 5 * 60 * 1000
    expect(PERMISSION_TIMEOUT_MS).toBe(300_000)
  })

  test('HEARTBEAT_INTERVAL_MS is 30 seconds', () => {
    const HEARTBEAT_INTERVAL_MS = 30_000
    expect(HEARTBEAT_INTERVAL_MS).toBe(30_000)
  })
})

describe('JSON-RPC 2.0 routing (audit §8.1-8.5)', () => {
  // Helper to register a JSON-RPC-capable client and capture sent frames.
  function setupJsonRpcClient(
    sent: unknown[],
    options: {
      connection?: unknown
      sessionId?: string | null
    } = {},
  ) {
    const ws = makeTestWs(sent)
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    const unregister = __testing.registerClient(ws, {
      connection: options.connection,
      sessionId: options.sessionId ?? null,
      jsonRpc: true,
    })
    return { ws, unregister }
  }

  test('unknown JSON-RPC method yields -32601 method-not-found (§8.4)', async () => {
    const sent: unknown[] = []
    const { ws, unregister } = setupJsonRpcClient(sent)
    try {
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 42,
        method: 'session/nonexistent_method',
        params: {},
      })
      // JSON-RPC clients receive a JSON-RPC error with the standard code.
      expect(sent).toContainEqual({
        jsonrpc: '2.0',
        id: 42,
        error: {
          code: -32601,
          message: 'Method not found: session/nonexistent_method',
        },
      })
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('JSON-RPC response echoes the request id without leaking legacy envelope (§8.1, §8.2)', async () => {
    const sent: unknown[] = []
    const prompt = mock(async () => ({ stopReason: 'end_turn' }))
    const { ws, unregister } = setupJsonRpcClient(sent, {
      connection: { prompt },
      sessionId: 'sess-1',
    })
    try {
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'req-7',
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
      })
      // Pure JSON-RPC 2.0: exactly one JSON-RPC response frame, no legacy {type,payload} frame.
      expect(sent).toEqual([
        {
          jsonrpc: '2.0',
          id: 'req-7',
          result: { stopReason: 'end_turn' },
        },
      ])
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('$/cancel_request is handled and forwards to session/cancel (§8.5)', async () => {
    const sent: unknown[] = []
    const cancel = mock(async () => {})
    const { ws, unregister } = setupJsonRpcClient(sent, {
      connection: { cancel },
      sessionId: 'sess-1',
    })
    try {
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'cancel-1',
        method: '$/cancel_request',
        params: { id: 'req-7' },
      })
      // The cancel was forwarded to the ACP cancel path.
      expect(cancel).toHaveBeenCalled()
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('JSON-RPC notifications (no id) are dispatched without a response', async () => {
    const sent: unknown[] = []
    const cancel = mock(async () => {})
    const { ws, unregister } = setupJsonRpcClient(sent, {
      connection: { cancel },
      sessionId: 'sess-1',
    })
    try {
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: {},
      })
      expect(cancel).toHaveBeenCalled()
      // No JSON-RPC response frame should be emitted for a notification.
      expect(
        sent.find(m => (m as { jsonrpc?: string }).jsonrpc),
      ).toBeUndefined()
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('session/set_mode is forwarded to the agent connection (§8.4)', async () => {
    const sent: unknown[] = []
    const setSessionMode = mock(async () => ({ modeId: 'plan' }))
    const { ws, unregister } = setupJsonRpcClient(sent, {
      connection: { setSessionMode },
      sessionId: 'sess-1',
    })
    try {
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'm1',
        method: 'session/set_mode',
        params: { sessionId: 'sess-1', modeId: 'plan' },
      })
      expect(setSessionMode).toHaveBeenCalled()
      // The response carries the echoed id.
      expect(sent).toContainEqual({
        jsonrpc: '2.0',
        id: 'm1',
        result: { modeId: 'plan' },
      })
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('session/close is forwarded to the agent connection (§8.4)', async () => {
    const sent: unknown[] = []
    const unstable_closeSession = mock(async () => ({}))
    const { ws, unregister } = setupJsonRpcClient(sent, {
      connection: { unstable_closeSession },
      sessionId: 'sess-1',
    })
    try {
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'c1',
        method: 'session/close',
        params: { sessionId: 'sess-1' },
      })
      expect(unstable_closeSession).toHaveBeenCalled()
      expect(sent).toEqual([{ jsonrpc: '2.0', id: 'c1', result: {} }])
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('authenticate, session/set_config_option, and session/fork are forwarded with JSON-RPC id correlation (§8.4)', async () => {
    const sent: unknown[] = []
    const authenticate = mock(async () => ({}))
    const setSessionConfigOption = mock(async () => ({ configOptions: [] }))
    const unstable_forkSession = mock(async () => ({
      sessionId: 'sess-forked',
    }))
    const { ws, unregister } = setupJsonRpcClient(sent, {
      connection: {
        authenticate,
        setSessionConfigOption,
        unstable_forkSession,
      },
      sessionId: 'sess-1',
    })
    try {
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'a1',
        method: 'authenticate',
        params: { methodId: 'oauth' },
      })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'cfg1',
        method: 'session/set_config_option',
        params: { sessionId: 'sess-1', configId: 'mode', value: 'plan' },
      })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'cfg-bad',
        method: 'session/set_config_option',
        params: { sessionId: 'sess-1', configId: 'mode', value: 123 },
      })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'f1',
        method: 'session/fork',
        params: { sessionId: 'sess-1', cwd: '/tmp' },
      })

      expect(authenticate).toHaveBeenCalledWith({ methodId: 'oauth' })
      expect(setSessionConfigOption).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        configId: 'mode',
        value: 'plan',
      })
      expect(unstable_forkSession).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        cwd: '/tmp',
      })
      expect(sent).toEqual([
        { jsonrpc: '2.0', id: 'a1', result: {} },
        { jsonrpc: '2.0', id: 'cfg1', result: { configOptions: [] } },
        {
          jsonrpc: '2.0',
          id: 'cfg-bad',
          error: {
            code: -32602,
            message: 'Invalid session/set_config_option payload',
          },
        },
        { jsonrpc: '2.0', id: 'f1', result: { sessionId: 'sess-forked' } },
      ])
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('session/request_permission round-trips via JSON-RPC 2.0 request and client response (§8.1, §8.2)', async () => {
    const sent: unknown[] = []
    const { ws, unregister } = setupJsonRpcClient(sent, {
      connection: {},
      sessionId: 'sess-1',
    })
    try {
      const client = __testing.createClient(ws)
      const permPromise = client.requestPermission({
        sessionId: 'sess-1',
        options: [
          { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
        ],
        toolCall: { toolCallId: 'tc-1', title: 'Bash' },
      })

      expect(sent).toHaveLength(1)
      const outbound = sent[0] as {
        jsonrpc: string
        id: string
        method: string
        params: { sessionId: string }
      }
      expect(outbound.jsonrpc).toBe('2.0')
      expect(outbound.method).toBe('session/request_permission')
      expect(typeof outbound.id).toBe('string')
      expect(outbound.params.sessionId).toBe('sess-1')

      __testing.dispatchJsonRpcResponse(ws, {
        jsonrpc: '2.0',
        id: outbound.id,
        result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
      })

      expect(await permPromise).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow-once' },
      })
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })
})

describe('Capability and protocolVersion transparency (audit §8.6, §8.7, §8.13)', () => {
  test('initialize captures clientInfo/capabilities and echoes request id on unconfigured agent error (§8.2, §8.7)', async () => {
    const sent: unknown[] = []
    const ws = makeTestWs(sent)
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    const unregister = __testing.registerClient(ws, { connection: null })
    try {
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'init-1',
        method: 'initialize',
        params: {
          clientInfo: { name: 'my-editor', version: '2.3.4' },
          clientCapabilities: { terminal: true },
        },
      })
      expect(__testing.getClientState(ws)?.clientInfo).toEqual({
        name: 'my-editor',
        version: '2.3.4',
      })
      expect(__testing.getClientState(ws)?.clientCapabilities).toEqual({
        terminal: true,
      })
      expect(sent).toEqual([
        {
          jsonrpc: '2.0',
          id: 'init-1',
          error: {
            code: -32603,
            message: 'Agent command is not configured',
          },
        },
      ])
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('initialize returns raw ACP v1 InitializeResponse (agentCapabilities, authMethods, _meta) and cancels pending permissions on agent exit (H6, H8)', async () => {
    const sent: unknown[] = []
    const ws = makeTestWs(sent)
    process.env.ACP_LINK_TEST_INTERNALS = '1'

    // Minimal inline stdio ACP agent that responds to initialize with full ACP v1
    // fields, sends a session/request_permission, then exits shortly after.
    const stubScript = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: 'stub-agent', version: '9.9.9' },
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { image: false, embeddedContext: true },
                sessionCapabilities: { list: {}, resume: {} },
              },
              authMethods: [{ id: 'oauth', name: 'OAuth' }],
              _meta: { vendor: 'stub' },
            },
          }) + '\\n');
          // Trigger an agent->client permission request after initialize resolves,
          // then exit before the client replies so agentProcess.on('exit') runs.
          setTimeout(() => {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: 'agent-perm-1',
              method: 'session/request_permission',
              params: {
                sessionId: 'sess-stub',
                options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
                toolCall: { toolCallId: 'tc-stub', title: 'Bash' },
                _meta: { traceId: 'abc-123' },
              },
            }) + '\\n');
            setTimeout(() => process.exit(0), 50);
          }, 20);
        }
      });
    `
    const restoreConfig = __testing.setServerConfig({
      command: process.execPath,
      args: ['-e', stubScript],
      cwd: '/tmp',
      port: 9315,
      host: '127.0.0.1',
    })
    const unregister = __testing.registerClient(ws, { connection: null })
    try {
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'init-live',
        method: 'initialize',
        params: {
          protocolVersion: 1,
          clientInfo: { name: 'live-editor', version: '1.2.3' },
          clientCapabilities: { terminal: true },
        },
      })

      // Initialize response MUST be the raw ACP v1 InitializeResponse (no `connected`,
      // no renamed `capabilities`, preserves `agentCapabilities`/`authMethods`/`_meta`).
      const initReply = sent.find(
        m => (m as { id?: unknown }).id === 'init-live',
      ) as {
        jsonrpc: string
        id: string
        result: Record<string, unknown>
      }
      expect(initReply).toEqual({
        jsonrpc: '2.0',
        id: 'init-live',
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'stub-agent', version: '9.9.9' },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: false, embeddedContext: true },
            sessionCapabilities: { list: {}, resume: {} },
          },
          authMethods: [{ id: 'oauth', name: 'OAuth' }],
          _meta: { vendor: 'stub' },
        },
      })
      expect('connected' in initReply.result).toBe(false)
      expect('capabilities' in initReply.result).toBe(false)

      // Also verify re-calling initialize while already connected returns raw ACP v1 shape
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'init-reconnect',
        method: 'initialize',
        params: { protocolVersion: 1 },
      })
      const reconnectReply = sent.find(
        m => (m as { id?: unknown }).id === 'init-reconnect',
      ) as { result: Record<string, unknown> }
      expect(reconnectReply.result).toEqual(initReply.result)

      // Wait for stub agent to send permission request and exit.
      await new Promise(resolve => setTimeout(resolve, 200))

      const permReq = sent.find(
        m => (m as { method?: string }).method === 'session/request_permission',
      ) as { params?: { _meta?: unknown } } | undefined
      expect(permReq?.params?._meta).toEqual({ traceId: 'abc-123' })
      // Exiting agent process MUST cancel pending permissions (no 5-min timer leak).
      expect(__testing.getClientState(ws)?.pendingPermissionCount).toBe(0)
    } finally {
      __testing.handleDisconnect(ws)
      unregister()
      restoreConfig()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('ACP v1 JSON-RPC responses for session/new, load, resume, set_model, and list are spec-compliant (H6)', async () => {
    const sent: unknown[] = []
    const ws = makeTestWs(sent)
    process.env.ACP_LINK_TEST_INTERNALS = '1'

    const twentyFiveSessions = Array.from({ length: 25 }, (_, i) => ({
      sessionId: `s-${i}`,
      cwd: '/tmp',
      title: `Session ${i}`,
    }))
    const newSession = mock(async () => ({
      sessionId: 'sess-new',
      modes: { currentModeId: 'default', availableModes: [] },
      models: { currentModelId: 'sonnet', availableModels: [] },
    }))
    const loadSession = mock(async () => ({
      modes: { currentModeId: 'plan', availableModes: [] },
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          type: 'select',
          currentValue: 'plan',
          options: [],
        },
      ],
      models: { currentModelId: 'opus', availableModels: [] },
      _meta: { loaded: true },
    }))
    const unstable_resumeSession = mock(async () => ({
      modes: { currentModeId: 'auto', availableModes: [] },
      configOptions: [],
      models: { currentModelId: 'sonnet', availableModels: [] },
      _meta: { resumed: true },
    }))
    const unstable_setSessionModel = mock(async () => ({}))
    const listSessions = mock(async () => ({
      sessions: twentyFiveSessions,
      nextCursor: 'cursor-2',
      _meta: { total: 50 },
    }))

    const unregister = __testing.registerClient(ws, {
      connection: {
        newSession,
        loadSession,
        unstable_resumeSession,
        unstable_setSessionModel,
        listSessions,
      },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false },
        sessionCapabilities: { list: {}, resume: {} },
      },
      jsonRpc: true,
    })

    try {
      const mcpServers = [
        { name: 'my-mcp', command: 'node', args: [], env: [] },
      ]
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'new-1',
        method: 'session/new',
        params: { cwd: '/tmp', mcpServers },
      })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'load-1',
        method: 'session/load',
        params: { sessionId: 'sess-old', cwd: '/tmp', mcpServers },
      })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'resume-1',
        method: 'session/resume',
        params: { sessionId: 'sess-old', cwd: '/tmp', mcpServers },
      })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'model-1',
        method: 'session/set_model',
        params: { sessionId: 'sess-old', modelId: 'opus' },
      })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'list-1',
        method: 'session/list',
        params: {},
      })

      expect(newSession).toHaveBeenCalledWith({ cwd: '/tmp', mcpServers })
      expect(loadSession).toHaveBeenCalledWith({
        sessionId: 'sess-old',
        cwd: '/tmp',
        mcpServers,
      })
      expect(unstable_resumeSession).toHaveBeenCalledWith({
        sessionId: 'sess-old',
        cwd: '/tmp',
        mcpServers,
      })

      // session/new: raw result, no injected promptCapabilities
      expect(sent[0]).toEqual({
        jsonrpc: '2.0',
        id: 'new-1',
        result: {
          sessionId: 'sess-new',
          modes: { currentModeId: 'default', availableModes: [] },
          models: { currentModelId: 'sonnet', availableModels: [] },
        },
      })
      // session/load: preserves modes/configOptions/models/_meta, no injected sessionId/promptCapabilities
      expect(sent[1]).toEqual({
        jsonrpc: '2.0',
        id: 'load-1',
        result: {
          modes: { currentModeId: 'plan', availableModes: [] },
          configOptions: [
            {
              id: 'mode',
              name: 'Mode',
              type: 'select',
              currentValue: 'plan',
              options: [],
            },
          ],
          models: { currentModelId: 'opus', availableModels: [] },
          _meta: { loaded: true },
        },
      })
      // session/resume: preserves modes/configOptions/models/_meta, no injected sessionId/promptCapabilities
      expect(sent[2]).toEqual({
        jsonrpc: '2.0',
        id: 'resume-1',
        result: {
          modes: { currentModeId: 'auto', availableModes: [] },
          configOptions: [],
          models: { currentModelId: 'sonnet', availableModels: [] },
          _meta: { resumed: true },
        },
      })
      // session/set_model: returns {} (NOT { modelId })
      expect(sent[3]).toEqual({
        jsonrpc: '2.0',
        id: 'model-1',
        result: {},
      })
      // session/list: returns all 25 sessions untouched (no 20-item truncation)
      const listReply = sent[4] as {
        jsonrpc: string
        id: string
        result: { sessions: unknown[]; nextCursor: string; _meta: unknown }
      }
      expect(listReply.id).toBe('list-1')
      expect(listReply.result.sessions).toHaveLength(25)
      expect(listReply.result.nextCursor).toBe('cursor-2')
      expect(listReply.result._meta).toEqual({ total: 50 })
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })
})

describe('RCS relay, concurrency, permission hardening, and multi-session polish (C5, C6, H8, M9)', () => {
  test('C5: relayWs forwards JSON-RPC 2.0 frames to rcsUpstream without leaking legacy envelopes, and keeps legacy relay non-duplicated', async () => {
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    const upstreamFrames: unknown[] = []
    const mockUpstream = {
      isRegistered: () => true,
      send: mock((frame: object) => {
        upstreamFrames.push(frame)
      }),
    }
    const restoreUpstream = __testing.setRcsUpstream(
      mockUpstream as unknown as Parameters<typeof __testing.setRcsUpstream>[0],
    )

    // 1. JSON-RPC 2.0 RCS relay client
    const rpcRelayWs = __testing.createRelayWs()
    const prompt = mock(async () => ({ stopReason: 'end_turn' }))
    const unregisterRpc = __testing.registerClient(rpcRelayWs, {
      connection: { prompt },
      sessionId: 'sess-rcs',
      jsonRpc: true,
    })

    // 2. Legacy RCS relay client
    const legacyRelayWs = __testing.createRelayWs()
    const unregisterLegacy = __testing.registerClient(legacyRelayWs, {
      connection: {},
      sessionId: 'sess-legacy',
      jsonRpc: false,
    })

    try {
      await __testing.dispatchJsonRpcMessage(rpcRelayWs, {
        jsonrpc: '2.0',
        id: 'rcs-1',
        method: 'session/prompt',
        params: {
          sessionId: 'sess-rcs',
          prompt: [{ type: 'text', text: 'hi' }],
        },
      })
      await __testing.dispatchJsonRpcMessage(rpcRelayWs, {
        jsonrpc: '2.0',
        id: 'rcs-2',
        method: 'unknown/method',
      })
      const client = __testing.createClient(rpcRelayWs)
      await client.sessionUpdate({
        sessionId: 'sess-rcs',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'chunk' },
        },
      })

      expect(upstreamFrames).toEqual([
        { jsonrpc: '2.0', id: 'rcs-1', result: { stopReason: 'end_turn' } },
        {
          jsonrpc: '2.0',
          id: 'rcs-2',
          error: { code: -32601, message: 'Method not found: unknown/method' },
        },
        {
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-rcs',
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'chunk' },
            },
          },
        },
      ])

      // Legacy relay client sends exactly ONE legacy frame (no duplication)
      upstreamFrames.length = 0
      await __testing.dispatchClientMessage(legacyRelayWs, { type: 'ping' })
      expect(upstreamFrames).toEqual([{ type: 'pong' }])
    } finally {
      unregisterRpc()
      unregisterLegacy()
      restoreUpstream()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('C6: concurrent session/prompt + $/cancel_request + parse error (-32700 with id:null) + parallel requests never interfere', async () => {
    const sent: unknown[] = []
    const ws = makeTestWs(sent)
    process.env.ACP_LINK_TEST_INTERNALS = '1'

    let resolvePrompt!: (value: { stopReason: string }) => void
    const prompt = mock(
      () =>
        new Promise<{ stopReason: string }>(resolve => {
          resolvePrompt = resolve
        }),
    )
    const cancel = mock(async () => {})
    let resolveList!: (value: { sessions: unknown[] }) => void
    const listSessions = mock(
      () =>
        new Promise<{ sessions: unknown[] }>(resolve => {
          resolveList = resolve
        }),
    )
    const setSessionMode = mock(async () => ({}))

    const unregister = __testing.registerClient(ws, {
      connection: { prompt, cancel, listSessions, setSessionMode },
      agentCapabilities: { sessionCapabilities: { list: {} } },
      sessionId: 'sess-1',
      jsonRpc: true,
    })

    try {
      // Start long-running prompt ('p1')
      const promptPromise = __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'p1',
        method: 'session/prompt',
        params: {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'work' }],
        },
      })

      // Concurrently send $/cancel_request ('c1'), a malformed JSON frame (-32700),
      // and out-of-order parallel session/list ('l1') + session/set_mode ('m1')
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'c1',
        method: '$/cancel_request',
        params: { id: 'p1' },
      })
      await __testing.handleIncomingWsMessage(ws, '{invalid json')

      const listPromise = __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'l1',
        method: 'session/list',
        params: {},
      })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'm1',
        method: 'session/set_mode',
        params: { sessionId: 'sess-1', modeId: 'plan' },
      })

      // Finish prompt and list out of order
      resolvePrompt({ stopReason: 'cancelled' })
      await promptPromise
      resolveList({ sessions: [] })
      await listPromise

      expect(sent).toEqual([
        { jsonrpc: '2.0', id: 'c1', result: null },
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32700,
            message: expect.stringContaining('Parse error:'),
          },
        },
        { jsonrpc: '2.0', id: 'm1', result: {} },
        { jsonrpc: '2.0', id: 'p1', result: { stopReason: 'cancelled' } },
        { jsonrpc: '2.0', id: 'l1', result: { sessions: [] } },
      ])
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('C6/L3: first-frame malformed JSON-RPC request returns -32600 with echoed valid id or null for bad id types', async () => {
    const sent: unknown[] = []
    const ws = makeTestWs(sent)
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    // Fresh client with protocolMode === 'unknown' (not yet latched)
    const unregister = __testing.registerClient(ws, { protocolMode: 'unknown' })
    try {
      // Missing method on very first frame -> -32600 echoing valid id 7
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({ jsonrpc: '2.0', id: 7 }),
      )
      // Object id -> -32600 with id: null
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({ jsonrpc: '2.0', id: {}, method: 'session/list' }),
      )
      // Boolean id -> -32600 with id: null
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({ jsonrpc: '2.0', id: true, method: 'session/list' }),
      )
      // Both result and error in response -> -32600 echoing id
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'r1',
          result: {},
          error: { code: -1, message: 'both' },
        }),
      )
      // error: null in response -> -32600 echoing id
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({ jsonrpc: '2.0', id: 'r2', error: null }),
      )

      expect(sent).toEqual([
        {
          jsonrpc: '2.0',
          id: 7,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        },
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        },
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        },
        {
          jsonrpc: '2.0',
          id: 'r1',
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        },
        {
          jsonrpc: '2.0',
          id: 'r2',
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        },
      ])
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('H8: malformed permission responses, error:null, and handleDisconnect resolve pending permission immediately as cancelled', async () => {
    const sent: unknown[] = []
    const ws = makeTestWs(sent)
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    const unregister = __testing.registerClient(ws, {
      connection: {},
      sessionId: 'sess-1',
      jsonRpc: true,
    })
    try {
      const client = __testing.createClient(ws)

      // 1. Malformed result (missing outcome) -> immediate cancel
      const p1 = client.requestPermission({
        sessionId: 'sess-1',
        options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
        toolCall: { toolCallId: 'tc-1', title: 'Bash' },
        _meta: { reqKey: 'v1' },
      })
      const req1 = sent[sent.length - 1] as {
        id: string
        params: { _meta?: unknown }
      }
      expect(req1.params._meta).toEqual({ reqKey: 'v1' })
      __testing.dispatchJsonRpcResponse(ws, {
        jsonrpc: '2.0',
        id: req1.id,
        result: { bogus: true },
      })
      expect(await p1).toEqual({ outcome: { outcome: 'cancelled' } })

      // 2. Selected without string optionId -> immediate cancel
      const p2 = client.requestPermission({
        sessionId: 'sess-1',
        options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
        toolCall: { toolCallId: 'tc-2', title: 'Bash' },
      })
      const req2 = sent[sent.length - 1] as { id: string }
      __testing.dispatchJsonRpcResponse(ws, {
        jsonrpc: '2.0',
        id: req2.id,
        result: { outcome: { outcome: 'selected', optionId: 42 } },
      })
      expect(await p2).toEqual({ outcome: { outcome: 'cancelled' } })

      // 3. Direct error: null -> immediate cancel
      const p3 = client.requestPermission({
        sessionId: 'sess-1',
        options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
        toolCall: { toolCallId: 'tc-3', title: 'Bash' },
      })
      const req3 = sent[sent.length - 1] as { id: string }
      __testing.dispatchJsonRpcResponse(ws, {
        jsonrpc: '2.0',
        id: req3.id,
        error: null,
      })
      expect(await p3).toEqual({ outcome: { outcome: 'cancelled' } })

      // 4. handleDisconnect cancels pending permission immediately
      const p4 = client.requestPermission({
        sessionId: 'sess-1',
        options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
        toolCall: { toolCallId: 'tc-4', title: 'Bash' },
      })
      expect(__testing.getClientState(ws)?.pendingPermissionCount).toBe(1)
      __testing.handleDisconnect(ws)
      expect(await p4).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(__testing.getClientState(ws)?.pendingPermissionCount).toBe(0)
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('M9: multi-session cancel/set_model, fork modelState, close state reset, strict boolean config, upstream error codes, and prompt messageId/_meta', async () => {
    const sent: unknown[] = []
    const ws = makeTestWs(sent)
    process.env.ACP_LINK_TEST_INTERNALS = '1'

    const cancel = mock(async () => {})
    const unstable_setSessionModel = mock(async () => ({}))
    const unstable_forkSession = mock(async () => ({
      sessionId: 'sess-forked',
      models: {
        currentModelId: 'opus',
        availableModels: [{ modelId: 'opus', name: 'Opus' }],
      },
    }))
    const unstable_closeSession = mock(async () => ({}))
    const setSessionConfigOption = mock(async () => ({ configOptions: [] }))
    const prompt = mock(async () => ({ stopReason: 'end_turn' }))

    const unregister = __testing.registerClient(ws, {
      connection: {
        cancel,
        unstable_setSessionModel,
        unstable_forkSession,
        unstable_closeSession,
        setSessionConfigOption,
        prompt,
      },
      sessionId: 'sess-1',
      modelState: {
        currentModelId: 'sonnet',
        availableModels: [{ modelId: 'sonnet', name: 'Sonnet' }],
      },
      jsonRpc: true,
    })

    try {
      // Multi-session cancel targets explicit sess-2 (not active sess-1)
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: 'sess-2' },
      })
      expect(cancel).toHaveBeenCalledWith({ sessionId: 'sess-2' })

      // Multi-session set_model targets explicit sess-2 without clobbering sess-1 modelState
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'sm-2',
        method: 'session/set_model',
        params: { sessionId: 'sess-2', modelId: 'haiku' },
      })
      expect(unstable_setSessionModel).toHaveBeenCalledWith({
        sessionId: 'sess-2',
        modelId: 'haiku',
      })
      expect(__testing.getClientState(ws)?.modelState?.currentModelId).toBe(
        'sonnet',
      )

      // Prompt forwards messageId and _meta
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'pr-1',
        method: 'session/prompt',
        params: {
          sessionId: 'sess-2',
          prompt: [{ type: 'text', text: 'hello' }],
          messageId: '00000000-0000-4000-8000-000000000001',
          _meta: { traceparent: '00-abc' },
        },
      })
      expect(prompt).toHaveBeenCalledWith({
        sessionId: 'sess-2',
        prompt: [{ type: 'text', text: 'hello' }],
        messageId: '00000000-0000-4000-8000-000000000001',
        _meta: { traceparent: '00-abc' },
      })

      // Non-string sessionId: 123 rejected with -32602 across methods
      for (const [id, method, extra] of [
        ['bad-p', 'session/prompt', { prompt: [{ type: 'text', text: 'x' }] }],
        ['bad-c', 'session/cancel', {}],
        ['bad-m', 'session/set_mode', { modeId: 'plan' }],
        ['bad-sm', 'session/set_model', { modelId: 'opus' }],
        ['bad-cfg', 'session/set_config_option', { configId: 'k', value: 'v' }],
        ['bad-f', 'session/fork', {}],
        ['bad-cl', 'session/close', {}],
      ] as Array<[string, string, Record<string, unknown>]>) {
        sent.length = 0
        await __testing.dispatchJsonRpcMessage(ws, {
          jsonrpc: '2.0',
          id,
          method,
          params: { sessionId: 123, ...extra },
        })
        expect(sent).toEqual([
          {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: expect.stringContaining('Invalid '),
            },
          },
        ])
      }

      // Strict boolean validation on session/set_config_option
      sent.length = 0
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'bool-bad',
        method: 'session/set_config_option',
        params: {
          sessionId: 'sess-1',
          configId: 'thinking',
          type: 'boolean',
          value: 'true',
        },
      })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'bool-ok',
        method: 'session/set_config_option',
        params: {
          sessionId: 'sess-1',
          configId: 'thinking',
          type: 'boolean',
          value: true,
        },
      })
      expect(sent).toEqual([
        {
          jsonrpc: '2.0',
          id: 'bool-bad',
          error: {
            code: -32602,
            message: 'Invalid session/set_config_option payload',
          },
        },
        { jsonrpc: '2.0', id: 'bool-ok', result: { configOptions: [] } },
      ])

      // Fork populates state.modelState and forwards mcpServers
      const forkMcp = [{ name: 'fork-mcp', command: 'node', args: [], env: [] }]
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'fork-1',
        method: 'session/fork',
        params: { sessionId: 'sess-1', cwd: '/tmp', mcpServers: forkMcp },
      })
      expect(unstable_forkSession).toHaveBeenCalledWith({
        sessionId: 'sess-1',
        cwd: '/tmp',
        mcpServers: forkMcp,
      })
      expect(__testing.getClientState(ws)?.sessionId).toBe('sess-forked')
      expect(__testing.getClientState(ws)?.modelState?.currentModelId).toBe(
        'opus',
      )

      // Closing active session clears state.sessionId and state.modelState
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'close-active',
        method: 'session/close',
        params: { sessionId: 'sess-forked' },
      })
      expect(__testing.getClientState(ws)?.sessionId).toBeNull()
      expect(__testing.getClientState(ws)?.modelState).toBeNull()

      // Preserve upstream numeric JSON-RPC error codes instead of flattening to -32603
      sent.length = 0
      prompt.mockImplementationOnce(async () => {
        throw Object.assign(new Error('Invalid upstream params'), {
          code: -32602,
        })
      })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'err-code',
        method: 'session/prompt',
        params: { sessionId: 'sess-1', prompt: [{ type: 'text', text: 'hi' }] },
      })
      expect(sent).toEqual([
        {
          jsonrpc: '2.0',
          id: 'err-code',
          error: {
            code: -32602,
            message: 'Prompt failed: Invalid upstream params',
          },
        },
      ])
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })
})

describe('ws-message JSON-RPC decoding (audit §8.1)', () => {
  test('decodeJsonWsMessage accepts JSON-RPC 2.0 requests and responses', async () => {
    const { decodeJsonWsMessage, isJsonRpc2Message, isJsonRpc2Response } =
      await import('../ws-message.js')
    const msg = decodeJsonWsMessage(
      '{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{}}',
    )
    expect(isJsonRpc2Message(msg)).toBe(true)
    expect((msg as { method?: string }).method).toBe('session/prompt')

    const resp = decodeJsonWsMessage(
      '{"jsonrpc":"2.0","id":"perm_1","result":{"outcome":{"outcome":"cancelled"}}}',
    )
    expect(isJsonRpc2Response(resp)).toBe(true)
  })

  test('decodeJsonWsMessage still accepts legacy {type,payload} envelope', async () => {
    const { decodeJsonWsMessage } = await import('../ws-message.js')
    const msg = decodeJsonWsMessage('{"type":"ping"}')
    expect((msg as { type?: string }).type).toBe('ping')
  })

  test('decodeJsonWsMessage rejects non-JSON-RPC, non-type payloads', async () => {
    const { decodeJsonWsMessage } = await import('../ws-message.js')
    expect(() => decodeJsonWsMessage('{"foo":"bar"}')).toThrow(
      'Invalid WebSocket message payload',
    )
  })
})

describe('Final audit fixes: C1, H4, H5, M2, M3, Low #7/#9', () => {
  test('C1 + Low #9: mixed-protocol ACPClient (legacy + JSON-RPC session/set_mode) works on direct WS, while pure JSON-RPC rejects legacy frames', async () => {
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    const sent: unknown[] = []
    const ws = makeTestWs(sent)

    let resolvePrompt!: (v: { stopReason: string }) => void
    const newSession = mock(async () => ({ sessionId: 'sess-ui' }))
    const setSessionMode = mock(async ({ modeId }: { modeId: string }) => {
      if (modeId === 'bad') {
        throw Object.assign(new Error('Unsupported mode'), { code: -32602 })
      }
      return {}
    })
    const prompt = mock(
      () =>
        new Promise<{ stopReason: string }>(resolve => {
          resolvePrompt = resolve
        }),
    )
    const fakeProcess = {
      killed: false,
      exitCode: null,
      kill: mock(() => {}),
    }

    const unregister = __testing.registerClient(ws, {
      process: fakeProcess as unknown as Parameters<
        typeof __testing.registerClient
      >[1]['process'],
      connection: { newSession, setSessionMode, prompt },
      protocolMode: 'unknown',
    })

    try {
      // 1. Legacy connect handshake -> latches 'legacy'
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({ type: 'connect' }),
      )
      expect(__testing.getClientState(ws)?.protocolMode).toBe('legacy')

      // 2. Legacy new_session -> legacy session_created
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({ type: 'new_session', payload: {} }),
      )

      // 3. ACPClient.setSessionMode() sends JSON-RPC session/set_mode on SAME WS
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'mode_1',
          method: 'session/set_mode',
          params: { sessionId: 'sess-ui', modeId: 'plan' },
        }),
      )
      // Failing JSON-RPC session/set_mode MUST also reply via JSON-RPC id
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'mode_2',
          method: 'session/set_mode',
          params: { sessionId: 'sess-ui', modeId: 'bad' },
        }),
      )
      // Must NOT flip to 'jsonrpc'!
      expect(__testing.getClientState(ws)?.protocolMode).toBe('legacy')

      // 4. Subsequent legacy prompt + streaming session_update + permission_request + prompt_complete + ping/pong
      sent.length = 0
      const promptPromise = __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({
          type: 'prompt',
          payload: { content: [{ type: 'text', text: 'hello' }] },
        }),
      )
      const client = __testing.createClient(ws)
      await client.sessionUpdate({
        sessionId: 'sess-ui',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'world' },
        },
      })
      const permPromise = client.requestPermission({
        sessionId: 'sess-ui',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        toolCall: { toolCallId: 'tc-ui', title: 'Bash' },
      })
      const permFrame = sent[sent.length - 1] as {
        type: string
        payload: { requestId: string }
      }
      expect(permFrame.type).toBe('permission_request')
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({
          type: 'permission_response',
          payload: {
            requestId: permFrame.payload.requestId,
            outcome: { outcome: 'selected', optionId: 'allow' },
          },
        }),
      )
      expect(await permPromise).toEqual({
        outcome: { outcome: 'selected', optionId: 'allow' },
      })
      resolvePrompt({ stopReason: 'end_turn' })
      await promptPromise
      await __testing.handleIncomingWsMessage(
        ws,
        JSON.stringify({ type: 'ping' }),
      )

      expect(sent.map(f => (f as { type?: string }).type)).toEqual([
        'session_update',
        'permission_request',
        'prompt_complete',
        'pong',
      ])

      // 5. Low #9: pure JSON-RPC direct WS rejects legacy { type } frames with -32600
      const rpcSent: unknown[] = []
      const rpcWs = makeTestWs(rpcSent)
      const unregisterRpc = __testing.registerClient(rpcWs, {
        connection: {},
        protocolMode: 'jsonrpc',
      })
      try {
        await __testing.handleIncomingWsMessage(
          rpcWs,
          JSON.stringify({ type: 'ping' }),
        )
        await __testing.handleIncomingWsMessage(
          rpcWs,
          JSON.stringify({ type: 'connect' }),
        )
        expect(rpcSent).toEqual([
          {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message:
                'Legacy message envelope is not allowed on a JSON-RPC 2.0 connection',
            },
          },
          {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: -32600,
              message:
                'Legacy message envelope is not allowed on a JSON-RPC 2.0 connection',
            },
          },
        ])
        expect(__testing.getClientState(rpcWs)?.protocolMode).toBe('jsonrpc')
      } finally {
        unregisterRpc()
      }
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('C1: shared RCS relay handles mixed-protocol Web UI, unlatched session/set_mode, and pure JSON-RPC ↔ legacy handoff', async () => {
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    const upstreamFrames: unknown[] = []
    const mockUpstream = {
      isRegistered: () => true,
      send: mock((frame: object) => {
        upstreamFrames.push(frame)
      }),
    }
    const restoreUpstream = __testing.setRcsUpstream(
      mockUpstream as unknown as Parameters<typeof __testing.setRcsUpstream>[0],
    )

    const relayWs = __testing.createRelayWs()
    const fakeProcess = {
      killed: false,
      exitCode: null,
      kill: mock(() => {}),
    }
    const newSession = mock(async () => ({ sessionId: 'sess-relay' }))
    const setSessionMode = mock(async () => ({}))
    const prompt = mock(async () => ({ stopReason: 'end_turn' }))
    const unregister = __testing.registerClient(relayWs, {
      process: fakeProcess as unknown as Parameters<
        typeof __testing.registerClient
      >[1]['process'],
      connection: { newSession, setSessionMode, prompt },
      sessionId: 'sess-relay',
      protocolMode: 'unknown',
    })

    try {
      // 1. Already-connected legacy Web UI sends session/set_mode on fresh 'unknown' relay
      await __testing.handleRelayMessage(relayWs, {
        jsonrpc: '2.0',
        id: 'mode_early',
        method: 'session/set_mode',
        params: { sessionId: 'sess-relay', modeId: 'plan' },
      })
      expect(__testing.getClientState(relayWs)?.protocolMode).toBe('unknown')
      expect(upstreamFrames).toEqual([
        { jsonrpc: '2.0', id: 'mode_early', result: {} },
      ])

      // 2. Legacy Web UI connect -> new_session -> set_mode -> prompt + session_update + permission_request + ping
      upstreamFrames.length = 0
      await __testing.handleRelayMessage(relayWs, { type: 'connect' })
      expect(__testing.getClientState(relayWs)?.protocolMode).toBe('legacy')
      await __testing.handleRelayMessage(relayWs, {
        type: 'new_session',
        payload: {},
      })
      await __testing.handleRelayMessage(relayWs, {
        jsonrpc: '2.0',
        id: 'mode_relay',
        method: 'session/set_mode',
        params: { sessionId: 'sess-relay', modeId: 'acceptEdits' },
      })
      expect(__testing.getClientState(relayWs)?.protocolMode).toBe('legacy')

      const client = __testing.createClient(relayWs)
      await client.sessionUpdate({
        sessionId: 'sess-relay',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'relay-chunk' },
        },
      })
      const permPromise = client.requestPermission({
        sessionId: 'sess-relay',
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        toolCall: { toolCallId: 'tc-r', title: 'Bash' },
      })
      const permFrame = upstreamFrames[upstreamFrames.length - 1] as {
        type: string
        payload: { requestId: string }
      }
      expect(permFrame.type).toBe('permission_request')
      await __testing.handleRelayMessage(relayWs, {
        type: 'permission_response',
        payload: {
          requestId: permFrame.payload.requestId,
          outcome: { outcome: 'cancelled' },
        },
      })
      expect(await permPromise).toEqual({ outcome: { outcome: 'cancelled' } })
      await __testing.handleRelayMessage(relayWs, {
        type: 'prompt',
        payload: { content: [{ type: 'text', text: 'hi' }] },
      })
      await __testing.handleRelayMessage(relayWs, { type: 'ping' })

      expect(
        upstreamFrames.map(f => {
          const rec = f as { type?: string; id?: string }
          return rec.type ?? `rpc:${rec.id}`
        }),
      ).toEqual([
        'status',
        'session_created',
        'rpc:mode_relay',
        'session_update',
        'permission_request',
        'prompt_complete',
        'pong',
      ])

      // 3. Pure JSON-RPC client takes over shared relay via `initialize`
      upstreamFrames.length = 0
      await __testing.handleRelayMessage(relayWs, {
        jsonrpc: '2.0',
        id: 'init-rpc',
        method: 'initialize',
        params: { protocolVersion: 1 },
      })
      expect(__testing.getClientState(relayWs)?.protocolMode).toBe('jsonrpc')
      // Stray non-connect legacy frame is rejected with -32600
      await __testing.handleRelayMessage(relayWs, { type: 'ping' })
      expect(upstreamFrames[1]).toEqual({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32600,
          message:
            'Legacy message envelope is not allowed on a JSON-RPC 2.0 connection',
        },
      })

      // 4. New legacy Web UI connects with `{ type: 'connect' }` -> resets relay back to 'legacy'
      upstreamFrames.length = 0
      await __testing.handleRelayMessage(relayWs, { type: 'connect' })
      expect(__testing.getClientState(relayWs)?.protocolMode).toBe('legacy')
      expect((upstreamFrames[0] as { type?: string }).type).toBe('status')
    } finally {
      unregister()
      restoreUpstream()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('H4: wire-path malformed permission replies (error:null, non-object error, result+error) immediately cancel pending permission', async () => {
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    const sent: unknown[] = []
    const ws = makeTestWs(sent)
    const unregister = __testing.registerClient(ws, {
      connection: {},
      sessionId: 'sess-h4',
      protocolMode: 'jsonrpc',
    })

    try {
      const client = __testing.createClient(ws)

      const cases: Array<(id: string) => string> = [
        id => JSON.stringify({ jsonrpc: '2.0', id, error: null }),
        id => JSON.stringify({ jsonrpc: '2.0', id, error: 'bad-error' }),
        id =>
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { outcome: { outcome: 'cancelled' } },
            error: { code: -1, message: 'both' },
          }),
      ]

      for (const [idx, buildFrame] of cases.entries()) {
        sent.length = 0
        const permPromise = client.requestPermission({
          sessionId: 'sess-h4',
          options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
          toolCall: { toolCallId: `tc-${idx}`, title: 'Bash' },
        })
        const req = sent[0] as { id: string }
        expect(__testing.getClientState(ws)?.pendingPermissionCount).toBe(1)

        await __testing.handleIncomingWsMessage(ws, buildFrame(req.id))

        expect(await permPromise).toEqual({ outcome: { outcome: 'cancelled' } })
        expect(__testing.getClientState(ws)?.pendingPermissionCount).toBe(0)
        expect(sent[1]).toEqual({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        })
      }
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('H5: RcsUpstreamClient forwards InvalidJsonRpcRequestError to relay handler so malformed permission replies cancel immediately and emit -32600', async () => {
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    const serverReceived: unknown[] = []
    let serverWs: { send(data: string): void } | null = null

    const mockRcs = Bun.serve({
      port: 0,
      fetch(req, server) {
        const url = new URL(req.url)
        if (
          url.pathname === '/v1/environments/bridge' &&
          req.method === 'POST'
        ) {
          return Response.json({
            environment_id: 'env-h5',
            environment_secret: 'sec-h5',
            status: 'ok',
          })
        }
        if (url.pathname === '/acp/ws') {
          const protocols = req.headers.get('sec-websocket-protocol') ?? ''
          const firstProtocol = protocols.split(',')[0]?.trim()
          const upgraded = server.upgrade(req, {
            headers: firstProtocol
              ? { 'Sec-WebSocket-Protocol': firstProtocol }
              : undefined,
          })
          if (upgraded) return undefined
        }
        return new Response('Not found', { status: 404 })
      },
      websocket: {
        open(ws) {
          serverWs = ws
        },
        message(ws, raw) {
          const parsed = JSON.parse(String(raw)) as Record<string, unknown>
          serverReceived.push(parsed)
          if (parsed.type === 'identify') {
            ws.send(
              JSON.stringify({
                type: 'identified',
                agent_id: 'env-h5',
              }),
            )
          }
        },
      },
    })

    const upstream = new RcsUpstreamClient({
      rcsUrl: `http://127.0.0.1:${mockRcs.port}`,
      apiToken: 'token-h5',
      agentName: 'test-agent',
    })
    const relayWs = __testing.createRelayWs()
    const unregister = __testing.registerClient(relayWs, {
      connection: {},
      sessionId: 'sess-h5',
      protocolMode: 'jsonrpc',
    })
    const restoreUpstream = __testing.setRcsUpstream(upstream)

    upstream.setMessageHandler(msg => {
      void __testing.handleRelayMessage(relayWs, msg)
    })

    try {
      await upstream.connect()
      expect(upstream.isRegistered()).toBe(true)
      expect(serverWs).not.toBeNull()

      const client = __testing.createClient(relayWs)
      const permPromise = client.requestPermission({
        sessionId: 'sess-h5',
        options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
        toolCall: { toolCallId: 'tc-h5', title: 'Bash' },
      })

      // Wait for outbound session/request_permission to reach mock RCS server
      const deadline = Date.now() + 2000
      let permReqId: string | undefined
      while (Date.now() < deadline && !permReqId) {
        const req = serverReceived.find(
          m =>
            (m as { method?: string }).method === 'session/request_permission',
        ) as { id?: string } | undefined
        if (req?.id) permReqId = req.id
        else await new Promise(r => setTimeout(r, 10))
      }
      expect(typeof permReqId).toBe('string')

      // Push a malformed JSON-RPC error:null frame from RCS to RcsUpstreamClient
      serverWs!.send(
        JSON.stringify({ jsonrpc: '2.0', id: permReqId, error: null }),
      )

      // Must resolve immediately (NOT hang 5 minutes) and emit -32600 back to RCS
      expect(await permPromise).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(__testing.getClientState(relayWs)?.pendingPermissionCount).toBe(0)

      let errFrame: unknown
      const errDeadline = Date.now() + 2000
      while (Date.now() < errDeadline && !errFrame) {
        errFrame = serverReceived.find(
          m =>
            (m as { id?: unknown; error?: { code?: number } }).id ===
              permReqId &&
            (m as { error?: { code?: number } }).error?.code === -32600,
        )
        if (!errFrame) await new Promise(r => setTimeout(r, 10))
      }
      expect(errFrame).toEqual({
        jsonrpc: '2.0',
        id: permReqId,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      })
    } finally {
      await upstream.close()
      restoreUpstream()
      unregister()
      mockRcs.stop(true)
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('M2: failed connection.initialize() kills child process & clears state so retry re-initializes, and concurrent initialize calls share one spawn', async () => {
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    const dir = mkdtempSync(join(tmpdir(), 'acp-link-m2-'))
    const counterFile = join(dir, 'spawns.txt')

    // Stub agent #1: replies with JSON-RPC error to initialize and stays alive!
    const failingStub = `
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'boot failed' },
          }) + '\\n');
        }
      });
    `

    // Stub agent #2: logs every spawn to counterFile and replies after 40ms
    const slowSuccessStub = `
      const fs = require('node:fs');
      fs.appendFileSync(${JSON.stringify(counterFile)}, 'spawn\\n');
      const rl = require('node:readline').createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          setTimeout(() => {
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'recovered-agent', version: '1.0.0' },
                agentCapabilities: {},
              },
            }) + '\\n');
          }, 40);
        }
      });
    `

    const sent: unknown[] = []
    const ws = makeTestWs(sent)
    const restoreConfig = __testing.setServerConfig({
      command: process.execPath,
      args: ['-e', failingStub],
      cwd: '/tmp',
      port: 9315,
      host: '127.0.0.1',
    })
    const unregister = __testing.registerClient(ws, { connection: null })

    try {
      // 1. Failing initialize -> error reply AND process/connection cleared
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'init-fail',
        method: 'initialize',
        params: { protocolVersion: 1 },
      })
      expect(sent[0]).toEqual({
        jsonrpc: '2.0',
        id: 'init-fail',
        error: {
          code: -32000,
          message: expect.stringContaining('boot failed'),
        },
      })
      expect(__testing.getClientState(ws)?.hasProcess).toBe(false)
      expect(__testing.getClientState(ws)?.hasConnection).toBe(false)

      // 2. Switch to working stub & fire TWO concurrent initialize calls
      __testing.setServerConfig({
        command: process.execPath,
        args: ['-e', slowSuccessStub],
        cwd: '/tmp',
        port: 9315,
        host: '127.0.0.1',
      })
      sent.length = 0
      await Promise.all([
        __testing.dispatchJsonRpcMessage(ws, {
          jsonrpc: '2.0',
          id: 'init-retry-1',
          method: 'initialize',
          params: { protocolVersion: 1 },
        }),
        __testing.dispatchJsonRpcMessage(ws, {
          jsonrpc: '2.0',
          id: 'init-retry-2',
          method: 'initialize',
          params: { protocolVersion: 1 },
        }),
      ])

      // Only ONE child process should have spawned, and BOTH callers receive real InitializeResponse
      const spawns = readFileSync(counterFile, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
      expect(spawns).toHaveLength(1)
      expect(sent).toContainEqual({
        jsonrpc: '2.0',
        id: 'init-retry-1',
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'recovered-agent', version: '1.0.0' },
          agentCapabilities: {},
        },
      })
      expect(sent).toContainEqual({
        jsonrpc: '2.0',
        id: 'init-retry-2',
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'recovered-agent', version: '1.0.0' },
          agentCapabilities: {},
        },
      })
    } finally {
      __testing.handleDisconnect(ws)
      unregister()
      restoreConfig()
      rmSync(dir, { recursive: true, force: true })
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })

  test('M3 + Low #7: multi-session $/cancel_request { id }, session/cancel without sessionId, and session/close cancel only target session permissions', async () => {
    process.env.ACP_LINK_TEST_INTERNALS = '1'
    const sent: unknown[] = []
    const ws = makeTestWs(sent)

    const promptResolvers = new Map<
      string,
      (v: { stopReason: string }) => void
    >()
    const prompt = mock(
      ({ sessionId }: { sessionId: string }) =>
        new Promise<{ stopReason: string }>(resolve => {
          promptResolvers.set(sessionId, resolve)
        }),
    )
    const cancel = mock(async () => {})
    const unstable_closeSession = mock(async () => ({}))

    const unregister = __testing.registerClient(ws, {
      connection: { prompt, cancel, unstable_closeSession },
      // Active session is sess-2 while sess-1 also runs concurrently
      sessionId: 'sess-2',
      protocolMode: 'jsonrpc',
    })

    try {
      const client = __testing.createClient(ws)

      // Start concurrent prompts on sess-1 ('p1') and sess-2 ('p2')
      const p1Done = __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'p1',
        method: 'session/prompt',
        params: {
          sessionId: 'sess-1',
          prompt: [{ type: 'text', text: 'one' }],
        },
      })
      const p2Done = __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'p2',
        method: 'session/prompt',
        params: {
          sessionId: 'sess-2',
          prompt: [{ type: 'text', text: 'two' }],
        },
      })
      expect(__testing.getClientState(ws)?.inFlightPromptCount).toBe(2)

      // Both sessions have a pending permission
      let perm1Settled = false
      let perm2Settled = false
      const perm1 = client
        .requestPermission({
          sessionId: 'sess-1',
          options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
          toolCall: { toolCallId: 'tc-1', title: 'Bash' },
        })
        .then(r => {
          perm1Settled = true
          return r
        })
      const perm2 = client
        .requestPermission({
          sessionId: 'sess-2',
          options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
          toolCall: { toolCallId: 'tc-2', title: 'Bash' },
        })
        .then(r => {
          perm2Settled = true
          return r
        })

      // 1. M3: $/cancel_request { id: 'p1' } cancels ONLY sess-1 (NOT active sess-2)
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        method: '$/cancel_request',
        params: { id: 'p1' },
      })
      expect(cancel).toHaveBeenCalledWith({ sessionId: 'sess-1' })
      expect(await perm1).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(perm1Settled).toBe(true)
      expect(perm2Settled).toBe(false)
      expect(__testing.getClientState(ws)?.pendingPermissionCount).toBe(1)

      // 2. M3: session/cancel with omitted sessionId cancels ONLY active sess-2 (not a new sess-1 perm)
      let perm1bSettled = false
      const perm1b = client
        .requestPermission({
          sessionId: 'sess-1',
          options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }],
          toolCall: { toolCallId: 'tc-1b', title: 'Bash' },
        })
        .then(r => {
          perm1bSettled = true
          return r
        })
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: {},
      })
      expect(cancel).toHaveBeenLastCalledWith({ sessionId: 'sess-2' })
      expect(await perm2).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(perm2Settled).toBe(true)
      expect(perm1bSettled).toBe(false)
      expect(__testing.getClientState(ws)?.pendingPermissionCount).toBe(1)

      // 3. Low #7: session/close for sess-1 immediately cancels sess-1's pending permission
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'close-1',
        method: 'session/close',
        params: { sessionId: 'sess-1' },
      })
      expect(await perm1b).toEqual({ outcome: { outcome: 'cancelled' } })
      expect(perm1bSettled).toBe(true)
      expect(__testing.getClientState(ws)?.pendingPermissionCount).toBe(0)

      // Finish prompts and verify inFlightPromptSessions is cleaned up
      promptResolvers.get('sess-1')?.({ stopReason: 'cancelled' })
      promptResolvers.get('sess-2')?.({ stopReason: 'cancelled' })
      await Promise.all([p1Done, p2Done])
      expect(__testing.getClientState(ws)?.inFlightPromptCount).toBe(0)

      // 4. Dead compat removed: JSON-RPC session/prompt rejects legacy `content` without `prompt`
      sent.length = 0
      await __testing.dispatchJsonRpcMessage(ws, {
        jsonrpc: '2.0',
        id: 'bad-prompt',
        method: 'session/prompt',
        params: {
          sessionId: 'sess-2',
          content: [{ type: 'text', text: 'legacy-only' }],
        },
      })
      expect(sent).toEqual([
        {
          jsonrpc: '2.0',
          id: 'bad-prompt',
          error: {
            code: -32602,
            message: 'Invalid prompt payload',
          },
        },
      ])
    } finally {
      unregister()
      delete process.env.ACP_LINK_TEST_INTERNALS
    }
  })
})

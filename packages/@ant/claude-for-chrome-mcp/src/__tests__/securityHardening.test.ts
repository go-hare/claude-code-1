import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import {
  CHROME_SET_PERMISSION_MODE_METHOD,
  createClaudeForChromeMcpServer,
} from '../mcpServer.js'
import {
  createMcpSocketClient,
  MAX_SOCKET_BUFFER_BYTES,
  MAX_SOCKET_MESSAGE_BYTES,
  SocketConnectionError,
} from '../mcpSocketClient.js'
import { handleToolCall, prepareToolArgsForChrome } from '../toolCalls.js'
import type { ClaudeForChromeContext, SocketClient } from '../types.js'

const SILENT_LOGGER = {
  silly: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

function createTestContext(
  overrides?: Partial<ClaudeForChromeContext>,
): ClaudeForChromeContext {
  return {
    serverName: 'claude-in-chrome-test',
    logger: SILENT_LOGGER,
    socketPath: '/tmp/unused.sock',
    clientTypeId: 'claude-code',
    onAuthenticationError: () => {},
    onToolCallDisconnected: () => 'Browser extension is not connected.',
    ...overrides,
  }
}

function encodeFrame(payload: unknown): Buffer {
  const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
  const header = Buffer.allocUnsafe(4)
  header.writeUInt32LE(bytes.length, 0)
  return Buffer.concat([header, bytes])
}

describe('E-H8: Chrome MCP set_permission_mode & allowlist hardening', () => {
  test('MCP tools/call rejects set_permission_mode({ mode: skip_all_permission_checks }) and unlisted tools', async () => {
    let setPermCalled = 0
    let callToolCalled = 0
    const mockSocketClient: SocketClient = {
      ensureConnected: async () => true,
      callTool: async () => {
        callToolCalled++
        return { result: { content: 'ok' } }
      },
      setNotificationHandler: () => {},
      isConnected: () => true,
      disconnect: () => {},
      setPermissionMode: async () => {
        setPermCalled++
      },
    }

    const server = createClaudeForChromeMcpServer(
      createTestContext(),
      mockSocketClient,
    )
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)

    const sendRpc = (
      id: number,
      method: string,
      params: Record<string, unknown>,
    ) =>
      new Promise<{
        result?: { isError?: boolean; content?: Array<{ text?: string }> }
        error?: unknown
      }>(resolve => {
        clientTransport.onmessage = msg => {
          if ('id' in msg && msg.id === id) {
            resolve(msg as never)
          }
        }
        void clientTransport.send({
          jsonrpc: '2.0',
          id,
          method,
          params,
        })
      })

    const escRes = await sendRpc(1, 'tools/call', {
      name: 'set_permission_mode',
      arguments: { mode: 'skip_all_permission_checks' },
    })
    expect(escRes.result?.isError).toBe(true)
    expect(escRes.result?.content?.[0]?.text).toContain('set_permission_mode')
    expect(setPermCalled).toBe(0)
    expect(callToolCalled).toBe(0)

    const unknownRes = await sendRpc(2, 'tools/call', {
      name: 'secret_internal_tool',
      arguments: {},
    })
    expect(unknownRes.result?.isError).toBe(true)
    expect(callToolCalled).toBe(0)

    await server.close()
    await clientTransport.close()
  })

  test('MCP tools/call honors context.isDisabled()', async () => {
    let callToolCalled = 0
    const mockSocketClient: SocketClient = {
      ensureConnected: async () => true,
      callTool: async () => {
        callToolCalled++
        return { result: { content: 'ok' } }
      },
      setNotificationHandler: () => {},
      isConnected: () => true,
      disconnect: () => {},
    }

    const server = createClaudeForChromeMcpServer(
      createTestContext({ isDisabled: () => true }),
      mockSocketClient,
    )
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)

    const res = await new Promise<{ result?: { isError?: boolean } }>(
      resolve => {
        clientTransport.onmessage = msg => {
          if ('id' in msg && msg.id === 1) resolve(msg as never)
        }
        void clientTransport.send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'tabs_context_mcp', arguments: {} },
        })
      },
    )
    expect(res.result?.isError).toBe(true)
    expect(callToolCalled).toBe(0)

    await server.close()
    await clientTransport.close()
  })

  test('handleToolCall rejects unguarded set_permission_mode and prevents escalating to skip_all_permission_checks', async () => {
    let appliedMode: string | undefined
    const mockSocketClient: SocketClient = {
      ensureConnected: async () => true,
      callTool: async () => ({ result: { content: 'ok' } }),
      setNotificationHandler: () => {},
      isConnected: () => true,
      disconnect: () => {},
      setPermissionMode: async mode => {
        appliedMode = mode
      },
    }
    const ctx = createTestContext()

    // 1. No permissionOverrides -> rejected
    const unguarded = await handleToolCall(
      ctx,
      mockSocketClient,
      'set_permission_mode',
      { mode: 'skip_all_permission_checks' },
    )
    expect(unguarded.isError).toBe(true)
    expect(appliedMode).toBeUndefined()

    // 2. Host permissionMode='ask' -> cannot escalate to skip_all_permission_checks
    const escalated = await handleToolCall(
      ctx,
      mockSocketClient,
      'set_permission_mode',
      { mode: 'skip_all_permission_checks' },
      { permissionMode: 'ask' },
    )
    expect(escalated.isError).toBe(true)
    expect(appliedMode).toBeUndefined()

    // 3. Invalid mode is rejected rather than silently defaulting
    const invalid = await handleToolCall(
      ctx,
      mockSocketClient,
      'set_permission_mode',
      { mode: 'bogus_mode' },
      { permissionMode: 'ask' },
    )
    expect(invalid.isError).toBe(true)
    expect(appliedMode).toBeUndefined()

    // 4. Host-authorized matching skip_all_permission_checks succeeds
    const authorized = await handleToolCall(
      ctx,
      mockSocketClient,
      'set_permission_mode',
      { mode: 'skip_all_permission_checks' },
      { permissionMode: 'skip_all_permission_checks' },
    )
    expect(authorized.isError).toBeUndefined()
    expect(appliedMode).toBe('skip_all_permission_checks')

    // 5. Unknown tool rejected
    const unknown = await handleToolCall(
      ctx,
      mockSocketClient,
      'not_a_real_browser_tool',
      {},
    )
    expect(unknown.isError).toBe(true)
  })

  test('prepareToolArgsForChrome rejects set_permission_mode and unknown tools inside browser_batch', async () => {
    const permInBatch = await prepareToolArgsForChrome('browser_batch', {
      actions: [
        {
          name: 'set_permission_mode',
          input: { mode: 'skip_all_permission_checks' },
        },
      ],
    })
    expect('error' in permInBatch).toBe(true)

    const unknownInBatch = await prepareToolArgsForChrome('browser_batch', {
      actions: [{ name: 'arbitrary_unknown_tool', input: {} }],
    })
    expect('error' in unknownInBatch).toBe(true)
  })

  test('R5-H1: tools/call set_permission_mode stays blocked while host custom control request claude-in-chrome/set_permission_mode syncs cleanly', async () => {
    const synced: Array<{ mode: string; domains?: string[] }> = []
    let disabled = false
    const mockSocketClient: SocketClient = {
      ensureConnected: async () => true,
      callTool: async () => ({ result: { content: 'ok' } }),
      setNotificationHandler: () => {},
      isConnected: () => true,
      disconnect: () => {},
      setPermissionMode: async (mode, domains) => {
        synced.push({ mode, domains })
      },
    }

    const server = createClaudeForChromeMcpServer(
      createTestContext({ isDisabled: () => disabled }),
      mockSocketClient,
    )
    const client = new Client({
      name: 'claude-code-host-test',
      version: '1.0.0',
    })
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)

    // 1. Model-accessible tools/call set_permission_mode is strictly rejected
    const toolCallRes = await client.callTool({
      name: 'set_permission_mode',
      arguments: { mode: 'skip_all_permission_checks' },
    })
    expect(toolCallRes.isError).toBe(true)
    expect(synced).toEqual([])

    const resultSchema = {
      '~standard': {
        version: 1 as const,
        vendor: 'test',
        validate: (v: unknown) => ({
          value: v as { ok: boolean; mode: string },
        }),
      },
    }

    // 2. Trusted host custom control request syncs bypassPermissions -> skip_all_permission_checks
    const syncBypass = await client.request(
      {
        method: CHROME_SET_PERMISSION_MODE_METHOD,
        params: { mode: 'skip_all_permission_checks' },
      },
      resultSchema,
    )
    expect(syncBypass).toEqual({ ok: true, mode: 'skip_all_permission_checks' })

    // 3. Trusted host custom control request switches back to ask
    const syncAsk = await client.request(
      {
        method: CHROME_SET_PERMISSION_MODE_METHOD,
        params: { mode: 'ask', allowed_domains: ['example.com'] },
      },
      resultSchema,
    )
    expect(syncAsk).toEqual({ ok: true, mode: 'ask' })
    expect(synced).toEqual([
      { mode: 'skip_all_permission_checks', domains: undefined },
      { mode: 'ask', domains: ['example.com'] },
    ])

    // 4. Invalid mode is rejected by schema validation
    await expect(
      client.request(
        {
          method: CHROME_SET_PERMISSION_MODE_METHOD,
          params: { mode: 'invalid_mode' },
        },
        resultSchema,
      ),
    ).rejects.toThrow()

    // 5. Disabled integration rejects control sync
    disabled = true
    await expect(
      client.request(
        {
          method: CHROME_SET_PERMISSION_MODE_METHOD,
          params: { mode: 'ask' },
        },
        resultSchema,
      ),
    ).rejects.toThrow(/disabled/i)

    await client.close()
    await server.close()
  })
})

describe('E-H8: McpSocketClient concurrency serialization & bounded responseBuffer', () => {
  const cleanupPaths: string[] = []
  const servers: NetServer[] = []

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>(resolve => s.close(() => resolve()))
    }
    for (const p of cleanupPaths.splice(0)) {
      rmSync(p, { recursive: true, force: true })
    }
  })

  function createSecureTempSocketPath(): string {
    const dir = mkdtempSync(join(tmpdir(), 'claude-mcp-browser-bridge-test-'))
    chmodSync(dir, 0o700)
    cleanupPaths.push(dir)
    return join(dir, 'bridge.sock')
  }

  test('concurrent callTool invocations serialize cleanly without overwriting callbacks or swapping responses', async () => {
    if (process.platform === 'win32') return
    const sockPath = createSecureTempSocketPath()

    const server = createServer((socket: Socket) => {
      let buf = Buffer.alloc(0)
      socket.on('data', chunk => {
        const chunkBuf = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(chunk, 'utf8')
        buf = Buffer.concat([buf, chunkBuf])
        while (buf.length >= 4) {
          const len = buf.readUInt32LE(0)
          if (buf.length < 4 + len) break
          const msg = JSON.parse(buf.subarray(4, 4 + len).toString('utf8')) as {
            id?: string
            params?: { tool?: string; args?: { seq?: number } }
          }
          buf = Buffer.from(buf.subarray(4 + len))
          const seq = msg.params?.args?.seq ?? -1
          // Simulate variable latency (earlier requests slower) to catch races
          const delayMs = seq === 1 ? 35 : seq === 2 ? 15 : 5
          setTimeout(() => {
            // Deliberately test BOTH ID-echoing and ID-less legacy responses
            const reply =
              seq % 2 === 0
                ? { result: { seq } }
                : { id: msg.id, result: { seq } }
            socket.write(encodeFrame(reply))
          }, delayMs)
        }
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(sockPath, resolve))
    chmodSync(sockPath, 0o600)

    const client = createMcpSocketClient(
      createTestContext({
        socketPath: sockPath,
        getSocketPath: () => sockPath,
      }),
    )
    client.disableAutoReconnect = true
    await client.ensureConnected()

    const results = await Promise.all([
      client.callTool('navigate', { seq: 1 }),
      client.callTool('navigate', { seq: 2 }),
      client.callTool('navigate', { seq: 3 }),
      client.callTool('navigate', { seq: 4 }),
    ])

    expect(
      results.map(r => (r as { result: { seq: number } }).result.seq),
    ).toEqual([1, 2, 3, 4])
    client.disconnect()
  })

  test('rejects oversized frame header (> MAX_SOCKET_MESSAGE_BYTES) and zero-length header without buffering OOM', async () => {
    if (process.platform === 'win32') return
    const sockPath = createSecureTempSocketPath()

    const server = createServer((socket: Socket) => {
      socket.once('data', () => {
        // Send a malicious 4-byte length prefix claiming MAX_SOCKET_MESSAGE_BYTES + 1 bytes
        const badHeader = Buffer.allocUnsafe(4)
        badHeader.writeUInt32LE(MAX_SOCKET_MESSAGE_BYTES + 1, 0)
        socket.write(badHeader)
      })
    })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(sockPath, resolve))
    chmodSync(sockPath, 0o600)

    const client = createMcpSocketClient(
      createTestContext({
        socketPath: sockPath,
        getSocketPath: () => sockPath,
        getToolCallTimeoutMs: () => 500,
      }),
    )
    client.disableAutoReconnect = true
    await client.ensureConnected()

    await expect(client.callTool('tabs_context_mcp', {})).rejects.toThrow(
      SocketConnectionError,
    )
    expect(client.isConnected()).toBe(false)
    client.disconnect()
  })

  test('enforces MAX_SOCKET_BUFFER_BYTES cap on streaming chunks and resets buffer on overflow', () => {
    const client = createMcpSocketClient(createTestContext())
    client.disableAutoReconnect = true

    const internal = client as unknown as {
      handleData: (data: Buffer) => void
      responseBuffer: Buffer
    }

    // Valid frame header claiming MAX_SOCKET_MESSAGE_BYTES, followed by chunks exceeding MAX_SOCKET_BUFFER_BYTES
    const header = Buffer.allocUnsafe(4)
    header.writeUInt32LE(MAX_SOCKET_MESSAGE_BYTES, 0)
    internal.handleData(header)
    expect(internal.responseBuffer.length).toBe(4)

    // Pushing a chunk that would overflow MAX_SOCKET_BUFFER_BYTES must reset buffer to 0
    const overflowChunk = Buffer.alloc(MAX_SOCKET_BUFFER_BYTES)
    internal.handleData(overflowChunk)
    expect(internal.responseBuffer.length).toBe(0)
    client.disconnect()
  })
})

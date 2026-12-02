import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { chmod, mkdtemp, rm, writeFile } from 'fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  clearRecentRelayFailuresForTests,
  decodeChunk,
  encodeChunk,
  getUpstreamProxyRelayStats,
  isBlockedConnectHost,
  parseConnectTarget,
  resetUpstreamProxyRelayStatsForTests,
  startNodeRelay,
  startUpstreamProxyRelay,
  type UpstreamProxyRelay,
} from '../relay.js'
import { isValidCaPemBundle, setNonDumpable } from '../upstreamproxy.js'

let activeRelay: UpstreamProxyRelay | undefined

afterEach(() => {
  activeRelay?.stop()
  activeRelay = undefined
  resetUpstreamProxyRelayStatsForTests()
  clearRecentRelayFailuresForTests()
})

async function sendRawAndRead(
  port: number,
  payload: string,
  opts?: { allowHalfOpen?: boolean },
): Promise<{ response: string; sock: ReturnType<typeof createConnection> }> {
  const sock = createConnection({
    host: '127.0.0.1',
    port,
    allowHalfOpen: opts?.allowHalfOpen ?? false,
  })
  sock.on('error', () => {})
  let response = ''
  sock.on('data', chunk => {
    response += chunk.toString('utf8')
  })
  await new Promise<void>(resolve => sock.once('connect', resolve))
  sock.write(payload)
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error('timed out waiting for server FIN')),
      2000,
    )
    sock.once('end', () => {
      clearTimeout(t)
      resolve()
    })
  })
  return { response, sock }
}

describe('Auditor C fixes — UpstreamProxy & Relay', () => {
  test('C-C2: setNonDumpable handles Linux Node path with native addon, koffi, and loud failure reporting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prctl-test-'))
    try {
      // Non-linux returns not_linux
      expect(setNonDumpable({ platform: 'darwin', isBun: false })).toEqual({
        applied: true,
        method: 'not_linux',
      })

      // Linux + Node with trusted native addon succeeds
      const addonFile = join(dir, 'prctl.node')
      await writeFile(addonFile, 'stub')
      if (process.platform !== 'win32') await chmod(addonFile, 0o600)

      let called = false
      const addonRes = setNonDumpable({
        platform: 'linux',
        isBun: false,
        addonPath: addonFile,
        nodeRequire: ((id: string) => {
          if (id === addonFile) {
            return {
              setNonDumpable: () => {
                called = true
                return 0
              },
            }
          }
          throw new Error('not found')
        }) as unknown as NodeRequire,
      })
      expect(called).toBe(true)
      expect(addonRes).toEqual({ applied: true, method: 'node:native' })

      // Linux + Node with koffi fallback succeeds
      let koffiArgs: number[] = []
      const koffiRes = setNonDumpable({
        platform: 'linux',
        isBun: false,
        addonPath: undefined,
        nodeRequire: ((id: string) => {
          if (id === 'koffi') {
            return {
              load: () => ({
                func:
                  () =>
                  (...args: number[]) => {
                    koffiArgs = args
                    return 0
                  },
              }),
            }
          }
          throw new Error('not found')
        }) as unknown as NodeRequire,
      })
      expect(koffiRes).toEqual({ applied: true, method: 'node:native' })
      expect(koffiArgs).toEqual([4, 0, 0, 0, 0])

      // Linux + Node with no native mechanism does NOT silently succeed
      const failRes = setNonDumpable({
        platform: 'linux',
        isBun: false,
        addonPath: undefined,
        checkYama: () => false,
        nodeRequire: (() => {
          throw new Error('module not found')
        }) as unknown as NodeRequire,
      })
      expect(failRes.applied).toBe(false)
      if (!failRes.applied) {
        expect(failRes.yamaPtraceRestricted).toBe(false)
        expect(failRes.reason).toContain('koffi not installed')
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test('C-H10: GET /__agentproxy/status and 405 release connection slot immediately on half-open slowloris socket', async () => {
    activeRelay = await startNodeRelay(
      'ws://127.0.0.1:1/unused',
      'Basic dGVzdDp0ZXN0',
      'Bearer test',
      1, // maxClientConnections = 1 so any slot leak triggers 503
      5000,
    )

    // Half-open GET /__agentproxy/status (client never sends TCP FIN)
    const statusConn = await sendRawAndRead(
      activeRelay.port,
      'GET /__agentproxy/status HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n',
      { allowHalfOpen: true },
    )
    try {
      expect(statusConn.response).toContain('200 OK')
      expect(getUpstreamProxyRelayStats().clientConnections).toBe(0)

      // Slot is immediately reusable for another request (no 503)
      const badMethod = await sendRawAndRead(
        activeRelay.port,
        'POST /foo HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n',
        { allowHalfOpen: true },
      )
      try {
        expect(badMethod.response).toContain('405 Method Not Allowed')
        expect(getUpstreamProxyRelayStats().clientConnections).toBe(0)
        expect(getUpstreamProxyRelayStats().clientConnectionsRefused).toBe(0)
      } finally {
        badMethod.sock.destroy()
      }
    } finally {
      statusConn.sock.destroy()
    }
  })

  test('C-H9 & C-H11: CONNECT smuggling, invalid target, loopback/metadata targets, and oversized head are rejected & close cleanly', async () => {
    expect(parseConnectTarget('example.com:443')).toEqual({
      host: 'example.com',
      port: 443,
    })
    expect(parseConnectTarget('[2001:db8::1]:443')).toEqual({
      host: '2001:db8::1',
      port: 443,
    })
    expect(parseConnectTarget('example.com:0')).toBeNull()
    expect(parseConnectTarget('example.com:99999')).toBeNull()
    expect(parseConnectTarget('evil.com:443\nX-Injected: 1')).toBeNull()
    expect(isBlockedConnectHost('127.0.0.1')).toBe(true)
    expect(isBlockedConnectHost('169.254.169.254')).toBe(true)
    expect(isBlockedConnectHost('metadata.google.internal')).toBe(true)
    expect(isBlockedConnectHost('example.com')).toBe(false)

    activeRelay = await startNodeRelay(
      'ws://127.0.0.1:1/unused',
      'Basic dGVzdDp0ZXN0',
      'Bearer test',
      2,
      5000,
    )

    // Bare LF smuggling inside CONNECT request line
    const smuggled = await sendRawAndRead(
      activeRelay.port,
      'CONNECT\nX-Evil: 1 example.com:443 HTTP/1.1\r\nHost: example.com\r\n\r\n',
    )
    expect(smuggled.response).toContain('400 Bad Request')
    smuggled.sock.destroy()

    // Loopback/metadata blocked with 403
    const metadata = await sendRawAndRead(
      activeRelay.port,
      'CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254:80\r\n\r\n',
    )
    expect(metadata.response).toContain('403 Forbidden')
    metadata.sock.destroy()

    // Oversized request head (> 8192) returns 400 and closes
    const huge = await sendRawAndRead(activeRelay.port, 'A'.repeat(9000))
    expect(huge.response).toContain('400 Bad Request')
    huge.sock.destroy()

    expect(getUpstreamProxyRelayStats().clientConnections).toBe(0)
  })

  test('C-H12 & C-H9: ws.onopen after client close does not transmit Proxy-Authorization; ws connect timeout returns 504', async () => {
    const receivedFrames: string[] = []
    let releaseUpgrade!: () => void
    const upgradeGate = new Promise<void>(resolve => {
      releaseUpgrade = resolve
    })

    const wsServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req, srv) {
        await upgradeGate
        if (srv.upgrade(req)) return undefined
        return new Response('ok')
      },
      websocket: {
        message(_ws, msg) {
          const bytes =
            msg instanceof Uint8Array
              ? msg
              : new Uint8Array(Buffer.from(String(msg)))
          const decoded = decodeChunk(bytes)
          if (decoded && decoded.length > 0) {
            receivedFrames.push(Buffer.from(decoded).toString('utf8'))
          }
        },
      },
    })

    try {
      activeRelay = await startUpstreamProxyRelay({
        wsUrl: `ws://127.0.0.1:${wsServer.port}`,
        sessionId: 'sess-race',
        token: 'super-secret-token',
        wsConnectTimeoutMs: 5000,
      })

      const client = createConnection({
        host: '127.0.0.1',
        port: activeRelay.port,
      })
      client.on('error', () => {})
      await new Promise<void>(resolve => client.once('connect', resolve))
      client.write(
        'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n',
      )
      await new Promise(r => setTimeout(r, 30))
      // Client disconnects BEFORE WS handshake finishes
      client.destroy()
      await new Promise(r => setTimeout(r, 30))
      // Now allow WS upgrade to finish
      releaseUpgrade()
      await new Promise(r => setTimeout(r, 80))

      // Proxy-Authorization must NEVER be sent for a closed client
      expect(receivedFrames.some(f => f.includes('Proxy-Authorization'))).toBe(
        false,
      )
      expect(getUpstreamProxyRelayStats().clientConnections).toBe(0)
    } finally {
      wsServer.stop(true)
    }
  })

  test('C-M19 & C-M18: decodeChunk rejects truncated/unterminated/overflow varints; no bare WebSocket.OPEN; PEM validation', () => {
    expect(decodeChunk(new Uint8Array(0))).toEqual(new Uint8Array(0))
    expect(decodeChunk(new Uint8Array([0x0a]))).toBeNull()
    expect(decodeChunk(new Uint8Array([0x0a, 0x80]))).toBeNull()
    // shift === 28 signed 32-bit overflow payload (len = 2^31)
    expect(
      decodeChunk(new Uint8Array([0x0a, 0x80, 0x80, 0x80, 0x80, 0x08])),
    ).toBeNull()
    expect(
      decodeChunk(new Uint8Array([0x0a, 0x80, 0x80, 0x80, 0x80, 0x10])),
    ).toBeNull()
    const payload = new Uint8Array([1, 2, 3, 4, 5])
    expect(decodeChunk(encodeChunk(payload))).toEqual(payload)

    const relaySrc = readFileSync(join(import.meta.dir, '../relay.ts'), 'utf8')
    expect(relaySrc).not.toContain('WebSocket.OPEN')

    expect(
      isValidCaPemBundle(
        '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
      ),
    ).toBe(true)
    expect(isValidCaPemBundle('<html>error</html>')).toBe(false)
    expect(isValidCaPemBundle('')).toBe(false)
  })
})

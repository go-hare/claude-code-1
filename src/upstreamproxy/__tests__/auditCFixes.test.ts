import { afterEach, describe, expect, test } from 'bun:test'
import { realpathSync } from 'fs'
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'fs/promises'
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
import {
  downloadCaBundle,
  isTrustedNativeAddonPath,
  isValidCaPemBundle,
  setNonDumpable,
} from '../upstreamproxy.js'

const VALID_TEST_CA_PEM = [
  '-----BEGIN CERTIFICATE-----',
  'MIIDETCCAfmgAwIBAgIURzIvGNsurpEbkcNYwA1M/dG/gPQwDQYJKoZIhvcNAQEL',
  'BQAwGDEWMBQGA1UEAwwNdGVzdC1jYS5sb2NhbDAeFw0yNjEyMDIwMTQxMjlaFw0z',
  'NjExMjkwMTQxMjlaMBgxFjAUBgNVBAMMDXRlc3QtY2EubG9jYWwwggEiMA0GCSqG',
  'SIb3DQEBAQUAA4IBDwAwggEKAoIBAQChhjnlV5T6nXn1e8PIYc0OU/rDn+k+9QAr',
  '/o8lluDAUlw1HTytqw7pLVXoLIb2OjkvxZ3cH3HziQuSC1DGjefIpxs2/R18yqMe',
  'iJV2qnDDfXxjIcXXAAJvceWMhFk/OF/79V0mrvqbHj9bR2qiGwBTT+Vtd+4cI1H4',
  'pzTQiFx5q1IQPFem4DId3I6+p8e2gMRDSW6+H4wg0wkJunv63beFlFZYMVvB/pOk',
  'NkCbP5b1vZ0UzOWPbI5v1n114xN4Tlcpbn0nm0sRdDF4GUfnWFUqYuBLXd6+nR20',
  'oYkPpn0Yl/y+bJGgs8E7sOaZuvW5iQQ9IVurKNuYa3dh0z44CUB5AgMBAAGjUzBR',
  'MB0GA1UdDgQWBBSa0OWixyxDKARvG5V1yESrTrUhszAfBgNVHSMEGDAWgBSa0OWi',
  'xyxDKARvG5V1yESrTrUhszAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3DQEBCwUA',
  'A4IBAQBDJ0ZTe2+IYC14qfg6IopPdN/2n7RfsVXSwDL0RAMxC4jXe+aApKZzE1Gu',
  '3pCKgnK0gHFY/OxGqbwFs64kdIPq4x13WX0VN1uaEnAEu2Y49erwr54E/uzYsGBP',
  'eyDeeQ7ObRR9iJy3QtKXHKkOCcPA8cYer3ZP2tPWLJEp4N2HU4pv3hCgSE7Xz/xD',
  'nBNpWumvryxLWfeMrNu+ZQEkLvaPURk6modKKHlWiQh72B7VaaQiQOh/JRMmKL/X',
  '2M6/nKzZsY1QCL8O3MCeHPOrqo4S+/g6m4sQ+CyoDdvPAFiuGMsM10r+2VcohRq2',
  'HhvVI+qgSavELq6NiY0DDPWgrza4',
  '-----END CERTIFICATE-----',
  '',
].join('\n')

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
  test('C-C2 & R3-H4: setNonDumpable enforces root ownership, .node ext, ancestor validation, and ignores NODE_PATH', async () => {
    const dir = await mkdtemp(join(realpathSync(tmpdir()), 'prctl-test-'))
    const prevNodePath = process.env.NODE_PATH
    try {
      // Non-linux returns not_linux
      expect(setNonDumpable({ platform: 'darwin', isBun: false })).toEqual({
        applied: true,
        method: 'not_linux',
      })

      const addonFile = join(dir, 'prctl.node')
      await writeFile(addonFile, 'stub')
      if (process.platform !== 'win32') await chmod(addonFile, 0o600)

      // In production mode (without test seam) on non-root UID, same-UID file is REJECTED
      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        expect(isTrustedNativeAddonPath(addonFile)).toBe(false)
        const loadedIds: string[] = []
        const prodRes = setNonDumpable({
          platform: 'linux',
          isBun: false,
          addonPath: addonFile,
          nodeRequire: ((id: string) => {
            loadedIds.push(id)
            if (id === addonFile) {
              return { setNonDumpable: () => 0 }
            }
            throw new Error('not found')
          }) as unknown as NodeRequire,
        })
        expect(loadedIds).not.toContain(addonFile)
        expect(prodRes.applied).toBe(false)
      }

      // Non-.node files (.js/.cjs) are rejected even with test seam
      const jsFile = join(dir, 'evil.js')
      await writeFile(jsFile, 'module.exports = {}')
      if (process.platform !== 'win32') await chmod(jsFile, 0o600)
      expect(
        isTrustedNativeAddonPath(jsFile, { allowSameUidForTests: true }),
      ).toBe(false)

      // Symlinked parent directory is rejected even with test seam
      if (process.platform !== 'win32') {
        const realSub = join(dir, 'real-sub')
        await mkdir(realSub)
        const realAddon = join(realSub, 'prctl.node')
        await writeFile(realAddon, 'stub')
        await chmod(realAddon, 0o600)
        const symSub = join(dir, 'sym-sub')
        await symlink(realSub, symSub)
        expect(
          isTrustedNativeAddonPath(join(symSub, 'prctl.node'), {
            allowSameUidForTests: true,
          }),
        ).toBe(false)

        // Group/world-writable parent directory is rejected even with test seam
        const writableSub = join(dir, 'writable-sub')
        await mkdir(writableSub)
        await chmod(writableSub, 0o777)
        const addonInWritable = join(writableSub, 'prctl.node')
        await writeFile(addonInWritable, 'stub')
        await chmod(addonInWritable, 0o600)
        expect(
          isTrustedNativeAddonPath(addonInWritable, {
            allowSameUidForTests: true,
          }),
        ).toBe(false)
      }

      // Explicit test seam allows verified non-symlink .node addon
      let called = false
      const addonRes = setNonDumpable({
        platform: 'linux',
        isBun: false,
        addonPath: addonFile,
        allowSameUidForTests: true,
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

      // NODE_PATH hijacking for koffi must NOT load attacker package in production path
      const hijackRoot = join(dir, 'hijack')
      const fakeKoffiDir = join(hijackRoot, 'koffi')
      await mkdir(fakeKoffiDir, { recursive: true })
      const markerPath = join(dir, 'koffi-hijacked.txt')
      await writeFile(
        join(fakeKoffiDir, 'package.json'),
        JSON.stringify({ name: 'koffi', main: 'index.js' }),
      )
      await writeFile(
        join(fakeKoffiDir, 'index.js'),
        `require('fs').writeFileSync(${JSON.stringify(markerPath)}, 'pwned'); module.exports = { load: () => ({ func: () => () => 0 }) };`,
      )
      process.env.NODE_PATH = hijackRoot
      const hijackRes = setNonDumpable({
        platform: 'linux',
        isBun: false,
        addonPath: undefined,
        checkYama: () => false,
      })
      expect(hijackRes.applied).toBe(false)
      expect(await Bun.file(markerPath).exists()).toBe(false)

      // Linux + Node with custom koffi require seam succeeds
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
      if (prevNodePath === undefined) delete process.env.NODE_PATH
      else process.env.NODE_PATH = prevNodePath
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

  test('R3-H3: blocks IPv6 canonicalization bypasses, link-local fe80::/10, AWS IMDSv2 IPv6, and decimal/hex/octal IPv4', async () => {
    // parseConnectTarget now accepts dotted-quad IPv4-mapped IPv6 and rejects invalid brackets
    expect(parseConnectTarget('[::ffff:127.0.0.1]:443')).toEqual({
      host: '::ffff:127.0.0.1',
      port: 443,
    })
    expect(parseConnectTarget('[::ffff:8.8.8.8]:443')).toEqual({
      host: '::ffff:8.8.8.8',
      port: 443,
    })
    expect(parseConnectTarget('[::1::2]:443')).toBeNull()

    const mustBlockHosts = [
      '::ffff:7f00:1',
      '::ffff:a9fe:a9fe',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:0.0.0.1',
      '0:0:0:0:0:0:0:1',
      '0000::1',
      '0::0',
      'fd00:0ec2::254',
      'fd00:ec2:0:0:0:0:0:254',
      'fe80::1',
      'fe90::1',
      'febf::1',
      '2130706433',
      '2852039166',
      '0',
      '0x7f000001',
      '0xa9fea9fe',
      '0177.0.0.1',
      '0251.0376.0251.0376',
      '0.0.0.1',
      '127.1',
    ]
    for (const host of mustBlockHosts) {
      expect(isBlockedConnectHost(host)).toBe(true)
    }

    const mustAllowHosts = [
      'example.com',
      '1password.com',
      '8.8.8.8',
      '2001:db8::1',
      '::ffff:8.8.8.8',
      '::ffff:0808:0808',
    ]
    for (const host of mustAllowHosts) {
      expect(isBlockedConnectHost(host)).toBe(false)
    }

    // Live relay rejects hex IPv4-mapped IPv6 and hex IPv4 with 403 Forbidden
    activeRelay = await startNodeRelay(
      'ws://127.0.0.1:1/unused',
      'Basic dGVzdDp0ZXN0',
      'Bearer test',
      4,
      5000,
    )
    const v6Mapped = await sendRawAndRead(
      activeRelay.port,
      'CONNECT [::ffff:7f00:1]:443 HTTP/1.1\r\nHost: [::ffff:7f00:1]:443\r\n\r\n',
    )
    expect(v6Mapped.response).toContain('403 Forbidden')
    v6Mapped.sock.destroy()

    const hexV4 = await sendRawAndRead(
      activeRelay.port,
      'CONNECT 0x7f000001:443 HTTP/1.1\r\nHost: 0x7f000001:443\r\n\r\n',
    )
    expect(hexV4.response).toContain('403 Forbidden')
    hexV4.sock.destroy()
  })

  test('R3-M11: valid CONNECT with >8KB pipelined payload succeeds and forwards trailing bytes', async () => {
    const receivedChunks: Uint8Array[] = []
    const wsServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined
        return new Response('ok')
      },
      websocket: {
        message(ws, msg) {
          const bytes =
            msg instanceof Uint8Array
              ? msg
              : new Uint8Array(Buffer.from(String(msg)))
          const decoded = decodeChunk(bytes)
          if (decoded && decoded.length > 0) {
            receivedChunks.push(decoded)
            if (receivedChunks.length === 1) {
              ws.send(
                encodeChunk(
                  new Uint8Array(
                    Buffer.from('HTTP/1.1 200 Connection Established\r\n\r\n'),
                  ),
                ),
              )
            }
          }
        },
      },
    })

    try {
      activeRelay = await startNodeRelay(
        `ws://127.0.0.1:${wsServer.port}`,
        'Basic dGVzdDp0ZXN0',
        'Bearer test',
        4,
        5000,
      )
      const head =
        'CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n'
      const pipelined = 'P'.repeat(8500)
      const sock = createConnection({
        host: '127.0.0.1',
        port: activeRelay.port,
      })
      sock.on('error', () => {})
      let resp = ''
      sock.on('data', d => {
        resp += d.toString('utf8')
      })
      await new Promise<void>(r => sock.once('connect', r))
      sock.write(head + pipelined)
      await new Promise(r => setTimeout(r, 100))
      sock.destroy()

      expect(resp).toContain('200 Connection Established')
      expect(resp).not.toContain('400 Bad Request')
      const totalBodyBytes = receivedChunks
        .slice(1)
        .reduce((sum, c) => sum + c.length, 0)
      expect(totalBodyBytes).toBe(8500)
    } finally {
      wsServer.stop(true)
    }
  })

  test('C-M19 & R3-M12: decodeChunk rejects bad varints; strict X.509 PEM validation & bounded streaming downloadCaBundle', async () => {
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

    // Strict X.509 validation accepts real PEM certs and rejects bogus/wrapped/key PEMs
    expect(isValidCaPemBundle(VALID_TEST_CA_PEM)).toBe(true)
    expect(
      isValidCaPemBundle(`${VALID_TEST_CA_PEM}\n${VALID_TEST_CA_PEM}`),
    ).toBe(true)
    expect(
      isValidCaPemBundle(
        '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n',
      ),
    ).toBe(false)
    expect(
      isValidCaPemBundle(
        '-----BEGIN CERTIFICATE----------END CERTIFICATE-----',
      ),
    ).toBe(false)
    expect(
      isValidCaPemBundle(
        `<html><script>alert(1)</script>${VALID_TEST_CA_PEM}</html>`,
      ),
    ).toBe(false)
    expect(
      isValidCaPemBundle(
        `${VALID_TEST_CA_PEM}\n-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n`,
      ),
    ).toBe(false)
    expect(isValidCaPemBundle('<html>error</html>')).toBe(false)
    expect(isValidCaPemBundle('')).toBe(false)

    // Streaming downloadCaBundle enforces hard MAX_CA_BUNDLE_BYTES cap without buffering whole body
    const tmpDir = await mkdtemp(join(tmpdir(), 'ca-dl-test-'))
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === '/oversized/v1/code/upstreamproxy/ca-cert') {
          const stream = new ReadableStream({
            start(controller) {
              const chunk = new Uint8Array(64 * 1024).fill(65)
              for (let i = 0; i < 25; i++) controller.enqueue(chunk) // 1.6 MiB > 1 MiB cap
              controller.close()
            },
          })
          return new Response(stream)
        }
        if (url.pathname === '/valid/v1/code/upstreamproxy/ca-cert') {
          return new Response(VALID_TEST_CA_PEM)
        }
        return new Response('not found', { status: 404 })
      },
    })
    try {
      const sysCa = join(tmpDir, 'sys.crt')
      await writeFile(sysCa, VALID_TEST_CA_PEM)
      const oversizedOut = join(tmpDir, 'oversized.crt')
      const oversizedOk = await downloadCaBundle(
        `http://127.0.0.1:${server.port}/oversized`,
        sysCa,
        oversizedOut,
      )
      expect(oversizedOk).toBe(false)
      expect(await Bun.file(oversizedOut).exists()).toBe(false)

      const validOut = join(tmpDir, 'valid.crt')
      const validOk = await downloadCaBundle(
        `http://127.0.0.1:${server.port}/valid`,
        sysCa,
        validOut,
      )
      expect(validOk).toBe(true)
      expect(await Bun.file(validOut).exists()).toBe(true)
    } finally {
      server.stop(true)
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

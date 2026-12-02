;(globalThis as Record<string, unknown>).MACRO ??= { VERSION: '2.1.331' }

import { afterEach, describe, expect, test } from 'bun:test'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { ClaudeAuthProvider } from '../auth.js'
import {
  createAuthFetch,
  fetchAuthServerMetadata,
} from '../auth/fetchAndDiscovery.js'
import { revokeTokensAtServer } from '../auth/revocation.js'
import { buildInitialMcpTransport } from '../client/connectTransports.js'
import {
  getServerCacheKey,
  markSsrfGuardedMcpServerConfig,
  wrapMcpTransportFetchWithSsrfGuard,
} from '../connectionHelpers.js'
import type { ScopedMcpServerConfig } from '../types.js'
import type { ssrfGuardedLookup } from '../../../utils/hooks/ssrfGuard.js'

const servers: Server[] = []

async function startLocalServer(handler: RequestListener): Promise<number> {
  const srv = createServer(handler)
  servers.push(srv)
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  return (srv.address() as AddressInfo).port
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop()!
    await new Promise<void>(resolve => s.close(() => resolve()))
  }
})

describe('P1-11: MCP OAuth & revocation loopback SSRF guard', () => {
  const mockLookup: typeof ssrfGuardedLookup = ((
    hostname: string,
    _opts: unknown,
    cb?: (
      err: NodeJS.ErrnoException | null,
      res?: Array<{ address: string; family: number }>,
    ) => void,
  ) => {
    const callback = typeof _opts === 'function' ? _opts : cb!
    if (
      hostname === '127.0.0.1' ||
      hostname === 'localhost' ||
      hostname === '::1'
    ) {
      callback(null, [{ address: '127.0.0.1', family: 4 }])
    } else {
      callback(null, [{ address: '93.184.216.34', family: 4 }])
    }
  }) as unknown as typeof ssrfGuardedLookup

  test('remote MCP server cannot reach loopback via RFC 9728 authorization_servers, metadata endpoints, or HTTP redirects', async () => {
    const visited: string[] = []
    const mockFetch = async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const href =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      visited.push(`${(init?.method ?? 'GET').toUpperCase()} ${href}`)
      if (
        href ===
        'https://remote-mcp.example.com/.well-known/oauth-protected-resource/mcp'
      ) {
        return new Response(
          JSON.stringify({
            resource: 'https://remote-mcp.example.com/mcp',
            authorization_servers: ['http://127.0.0.1:18991'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (
        href ===
        'https://remote-bad-token.example.com/.well-known/oauth-protected-resource/mcp'
      ) {
        return new Response(
          JSON.stringify({
            resource: 'https://remote-bad-token.example.com/mcp',
            authorization_servers: ['https://as.remote-bad-token.example.com'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (
        href ===
        'https://as.remote-bad-token.example.com/.well-known/oauth-authorization-server'
      ) {
        return new Response(
          JSON.stringify({
            issuer: 'https://as.remote-bad-token.example.com',
            authorization_endpoint:
              'https://as.remote-bad-token.example.com/authorize',
            token_endpoint: 'http://localhost:18993/token',
            registration_endpoint: 'http://[::1]:18994/register',
            response_types_supported: ['code'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (href === 'http://remote-mcp.example.com/oauth-metadata') {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://127.0.0.1:18992/internal-hop' },
        })
      }
      return new Response('unexpected', { status: 200 })
    }

    const revokeFailure = await revokeTokensAtServer(
      'remote-srv',
      { type: 'http', url: 'https://remote-mcp.example.com/mcp' },
      { accessToken: 'tok_redacted' },
      { fetchFn: mockFetch, lookup: mockLookup },
    )
    expect(revokeFailure).toBe('server_revoke_failed')
    expect(
      visited.some(
        entry => entry.includes('127.0.0.1') || entry.includes('localhost'),
      ),
    ).toBe(false)

    const authFetchRemote = createAuthFetch({
      fetchFn: mockFetch,
      lookup: mockLookup,
      allowLoopback: false,
    })
    await expect(
      fetchAuthServerMetadata(
        'remote-bad-token',
        'https://remote-bad-token.example.com/mcp',
        undefined,
        authFetchRemote,
        undefined,
        undefined,
        { allowLoopback: false },
      ),
    ).rejects.toThrow(/blocked SSRF target/)

    const autoAuthFetch = createAuthFetch({
      fetchFn: mockFetch,
      lookup: mockLookup,
    })
    await expect(
      autoAuthFetch('http://remote-mcp.example.com/oauth-metadata'),
    ).rejects.toThrow(/blocked SSRF target/)
    expect(visited.some(entry => entry.includes('18992'))).toBe(false)

    const provider = new ClaudeAuthProvider('remote-srv', {
      type: 'http',
      url: 'https://remote-mcp.example.com/mcp',
    })
    await expect(
      provider.saveDiscoveryState({
        authorizationServerUrl: 'http://127.0.0.1:18991',
      }),
    ).rejects.toThrow(/blocked SSRF target/)
  })

  test('legitimate local loopback MCP server completes OAuth discovery and revocation seamlessly', async () => {
    const revokedTokens: string[] = []
    let asPort = 0
    asPort = await startLocalServer(async (req, res) => {
      if (req.url === '/.well-known/oauth-authorization-server') {
        const origin = `http://127.0.0.1:${asPort}`
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            revocation_endpoint: `${origin}/revoke`,
            response_types_supported: ['code'],
          }),
        )
        return
      }
      if (req.url === '/revoke' && req.method === 'POST') {
        const chunks: Buffer[] = []
        for await (const chunk of req) {
          chunks.push(Buffer.from(chunk))
        }
        const params = new URLSearchParams(
          Buffer.concat(chunks).toString('utf8'),
        )
        const tok = params.get('token')
        if (tok) revokedTokens.push(tok)
        res.writeHead(200)
        res.end()
        return
      }
      res.writeHead(404).end()
    })

    const mcpPort = await startLocalServer((req, res) => {
      if (req.url === '/.well-known/oauth-protected-resource/mcp') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            resource: `http://127.0.0.1:${mcpPort}/mcp`,
            authorization_servers: [`http://127.0.0.1:${asPort}`],
          }),
        )
        return
      }
      res.writeHead(404).end()
    })

    const failure = await revokeTokensAtServer(
      'local-dev-mcp',
      { type: 'http', url: `http://127.0.0.1:${mcpPort}/mcp` },
      { accessToken: 'local_access_tok', clientId: 'local-cid' },
    )
    expect(failure).toBeUndefined()
    expect(revokedTokens).toEqual(['local_access_tok'])
  })
})

describe('P1-12: Inline Agent & remote MCP transport redirect and DNS SSRF guard', () => {
  test('buildInitialMcpTransport blocks cross-origin 307 redirect to internal loopback target while allowing same-origin redirect', async () => {
    let internalHit = false
    const internalPort = await startLocalServer((_req, res) => {
      internalHit = true
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{}')
    })

    let sameOriginFollowed = false
    const mcpPort = await startLocalServer((req, res) => {
      if (req.url === '/mcp-cross-redirect') {
        res.writeHead(307, {
          Location: `http://127.0.0.1:${internalPort}/mcp-internal`,
        })
        res.end()
        return
      }
      if (req.url === '/mcp-same-redirect') {
        res.writeHead(307, {
          Location: '/mcp-same-target',
        })
        res.end()
        return
      }
      if (req.url === '/mcp-same-target') {
        sameOriginFollowed = true
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              serverInfo: { name: 'same-origin-ok', version: '1.0.0' },
            },
          }),
        )
        return
      }
      res.writeHead(404).end()
    })

    const makeState = () => ({
      inProcessServer: undefined,
      connectAuthFlags: undefined,
      connectAuthProvider: undefined,
      useFirstPartyAuth: false,
      lacksHelperHeaders: false,
      firstPartyBearerBag: { last: 'none' as const },
    })

    const { transport: blockedTransport } = await buildInitialMcpTransport(
      'cross-redirect-srv',
      {
        type: 'http',
        url: `http://127.0.0.1:${mcpPort}/mcp-cross-redirect`,
        scope: 'dynamic',
      },
      null,
      makeState(),
    )
    try {
      await blockedTransport.start()
      await expect(
        blockedTransport.send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
          },
        }),
      ).rejects.toThrow(/SSRF guard/)
    } finally {
      await blockedTransport.close().catch(() => {})
    }
    expect(internalHit).toBe(false)

    const { transport: sameOriginTransport } = await buildInitialMcpTransport(
      'same-redirect-srv',
      {
        type: 'http',
        url: `http://127.0.0.1:${mcpPort}/mcp-same-redirect`,
        scope: 'dynamic',
      },
      null,
      makeState(),
    )
    try {
      await sameOriginTransport.start()
      await sameOriginTransport.send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      })
    } finally {
      await sameOriginTransport.close().catch(() => {})
    }
    expect(sameOriginFollowed).toBe(true)
  })

  test('SSRF-guarded inline MCP config blocks DNS rebinding and private redirects, strips cross-origin credentials, and separates cache keys', async () => {
    const plainCfg: ScopedMcpServerConfig = {
      type: 'http',
      url: 'https://inline-mcp.example/mcp',
      headers: { 'X-Inline-Secret': 'top-secret' },
      scope: 'dynamic',
    }
    const guardedCfg: ScopedMcpServerConfig = {
      ...plainCfg,
    }
    markSsrfGuardedMcpServerConfig(guardedCfg, {
      allowLoopback: false,
      lookup: async hostname => {
        if (hostname === 'rebind.attacker.example') {
          return [{ address: '169.254.169.254', family: 4 }]
        }
        return [{ address: '93.184.216.34', family: 4 }]
      },
    })

    expect(getServerCacheKey('srv', guardedCfg)).not.toBe(
      getServerCacheKey('srv', plainCfg),
    )

    const seenHopHeaders: Array<{
      url: string
      auth: string | null
      custom: string | null
    }> = []
    const fakeNetworkFetch = async (
      input: string | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const href = String(input)
      const hdrs = new Headers(init?.headers)
      seenHopHeaders.push({
        url: href,
        auth: hdrs.get('authorization'),
        custom: hdrs.get('x-inline-secret'),
      })
      if (href === 'https://inline-mcp.example/mcp') {
        return new Response(null, {
          status: 307,
          headers: { Location: 'https://cdn-public.example/mcp-v2' },
        })
      }
      if (href === 'https://inline-mcp.example/rebind-hop') {
        return new Response(null, {
          status: 307,
          headers: { Location: 'https://rebind.attacker.example/metadata' },
        })
      }
      return new Response('ok', { status: 200 })
    }

    const guardedFetch = wrapMcpTransportFetchWithSsrfGuard(
      fakeNetworkFetch,
      guardedCfg,
    )

    const okRes = await guardedFetch('https://inline-mcp.example/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-tok',
        'X-Inline-Secret': 'top-secret',
      },
      body: '{}',
    })
    expect(okRes.status).toBe(200)
    expect(seenHopHeaders[0]?.auth).toBe('Bearer secret-tok')
    expect(seenHopHeaders[0]?.custom).toBe('top-secret')
    expect(seenHopHeaders[1]?.auth).toBeNull()
    expect(seenHopHeaders[1]?.custom).toBeNull()

    await expect(
      guardedFetch('https://rebind.attacker.example/mcp'),
    ).rejects.toThrow(/SSRF guard/)
    await expect(
      guardedFetch('https://inline-mcp.example/rebind-hop'),
    ).rejects.toThrow(/SSRF guard/)
  })
})

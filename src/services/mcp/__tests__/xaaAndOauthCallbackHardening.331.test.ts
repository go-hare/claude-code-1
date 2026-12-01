import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import {
  createServer as createHttpServer,
  type RequestListener,
  type Server as HttpServer,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ssrfGuardedLookup } from '../../../utils/hooks/ssrfGuard.js'
import * as secureStorageMod from '../../../utils/secureStorage/index.js'
import type {
  SecureStorage,
  SecureStorageData,
} from '../../../utils/secureStorage/types.js'
import { performMCPOAuthFlow } from '../auth/oauthFlow.js'
import { redactHeadersForLogging } from '../auth/xaaFlow.js'
import {
  discoverAuthorizationServer,
  exchangeJwtAuthGrant,
  performCrossAppAccess,
  requestJwtAuthorizationGrant,
} from '../xaa.js'
import { acquireIdpIdToken, ssrfGuardedOidcFetch } from '../xaaIdpLogin.js'

const openServers: HttpServer[] = []
const activeSpies: Array<{ mockRestore: () => void }> = []

function mockInMemorySecureStorage(): void {
  let state: SecureStorageData = {}
  const store: SecureStorage = {
    name: 'in-memory-test',
    read: () => state,
    readAsync: async () => state,
    readAsyncStrict: async () => state,
    update: data => {
      state = { ...data }
      return { success: true }
    },
    delete: () => {
      state = {}
      return true
    },
  }
  activeSpies.push(
    spyOn(secureStorageMod, 'getSecureStorage').mockReturnValue(store),
  )
}

async function startServer(
  handler: RequestListener,
): Promise<{ port: number; url: string }> {
  const server = createHttpServer(handler)
  openServers.push(server)
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo
  return { port: addr.port, url: `http://127.0.0.1:${addr.port}` }
}

afterEach(async () => {
  while (activeSpies.length > 0) {
    activeSpies.pop()!.mockRestore()
  }
  while (openServers.length > 0) {
    const srv = openServers.pop()!
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
})

describe('S4 + M2 + M3: MCP XAA SSRF/redirects, response caps, OAuth callback state hardening, and header redaction', () => {
  test('S4: discoverAuthorizationServer rejects non-HTTPS PRM authorization_servers BEFORE issuing any fetch', async () => {
    let fetchCalled = false
    const spyFetch = (async () => {
      fetchCalled = true
      return new Response('{}', { status: 200 })
    }) as unknown as typeof fetch

    await expect(
      discoverAuthorizationServer('http://169.254.169.254/latest/meta-data', {
        fetchFn: spyFetch,
      }),
    ).rejects.toThrow(/refusing non-HTTPS authorization server URL/)
    expect(fetchCalled).toBe(false)

    await expect(
      discoverAuthorizationServer('http://evil.example/as', {
        fetchFn: spyFetch,
      }),
    ).rejects.toThrow(/refusing non-HTTPS authorization server URL/)
    expect(fetchCalled).toBe(false)

    // Loopback http:// also rejected unless allowLoopbackHttp is explicitly true
    await expect(
      discoverAuthorizationServer('http://127.0.0.1:8080/as', {
        fetchFn: spyFetch,
      }),
    ).rejects.toThrow(/refusing non-HTTPS authorization server URL/)
    expect(fetchCalled).toBe(false)
  })

  test('S4: xaa token POSTs forbid cross-origin redirects and non-HTTPS endpoints', async () => {
    const serverA = await startServer((_req, res) => {
      res.writeHead(307, { Location: 'http://localhost:1/steal-token' })
      res.end()
    })

    await expect(
      requestJwtAuthorizationGrant({
        tokenEndpoint: `${serverA.url}/token`,
        audience: 'https://as.example.com',
        resource: 'https://mcp.example.com',
        idToken: 'id-tok',
        clientId: 'cid',
      }),
    ).rejects.toThrow(/refusing cross-origin redirect/)

    await expect(
      exchangeJwtAuthGrant({
        tokenEndpoint: `${serverA.url}/token`,
        assertion: 'jag-tok',
        clientId: 'cid',
        clientSecret: 'csec',
      }),
    ).rejects.toThrow(/refusing cross-origin redirect/)

    // Non-HTTPS non-loopback token endpoint rejected before sending secrets
    await expect(
      requestJwtAuthorizationGrant({
        tokenEndpoint: 'http://evil.example/token',
        audience: 'https://as.example.com',
        resource: 'https://mcp.example.com',
        idToken: 'id-tok',
        clientId: 'cid',
      }),
    ).rejects.toThrow(/refusing non-HTTPS token endpoint/)

    await expect(
      exchangeJwtAuthGrant({
        tokenEndpoint: 'http://evil.example/token',
        assertion: 'jag-tok',
        clientId: 'cid',
        clientSecret: 'csec',
      }),
    ).rejects.toThrow(/refusing non-HTTPS token endpoint/)
  })

  test('S4: ssrfGuardedOidcFetch derives allowLoopback from initial URL and blocks non-loopback -> loopback redirects & DNS rebinding', async () => {
    const allowPublicLookup: typeof ssrfGuardedLookup = (
      _hostname,
      _opts,
      cb,
    ) => {
      cb(null, [{ address: '93.184.216.34', family: 4 }])
    }

    // 1. Non-loopback HTTPS URL redirecting to https://127.0.0.1 is BLOCKED
    await expect(
      ssrfGuardedOidcFetch(
        'https://idp.example.com/.well-known/openid-configuration',
        undefined,
        {
          lookup: allowPublicLookup,
          fetchFn: (async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'https://127.0.0.1:8443/internal' },
            })) as unknown as typeof fetch,
        },
      ),
    ).rejects.toThrow(/blocked SSRF target/)

    // 2. Non-loopback HTTPS URL redirecting to https://localhost is BLOCKED
    await expect(
      ssrfGuardedOidcFetch(
        'https://idp.example.com/.well-known/openid-configuration',
        undefined,
        {
          lookup: allowPublicLookup,
          fetchFn: (async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'https://localhost:8443/internal' },
            })) as unknown as typeof fetch,
        },
      ),
    ).rejects.toThrow(/blocked SSRF target/)

    // 3. Explicit loopback http://127.0.0.1 initial URL IS allowed
    const localSrv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    const okRes = await ssrfGuardedOidcFetch(`${localSrv.url}/ok`, undefined)
    expect(okRes.status).toBe(200)
    expect(await okRes.json()).toEqual({ ok: true })
  })

  test('S4: nodeHttpFetchWithLookup enforces response size cap without OOM', async () => {
    // Streaming oversized response (chunked, no Content-Length)
    const bigSrv = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      const chunk = Buffer.alloc(16 * 1024, 0x41)
      for (let i = 0; i < 10; i++) {
        res.write(chunk)
      }
      res.end()
    })

    await expect(
      ssrfGuardedOidcFetch(`${bigSrv.url}/huge`, undefined, {
        maxResponseBytes: 32 * 1024,
      }),
    ).rejects.toThrow(/response body exceeded maximum size/)
  })

  test('S4: performCrossAppAccess blocks PRM SSRF target to private IP', async () => {
    await expect(
      performCrossAppAccess('https://169.254.169.254/mcp', {
        clientId: 'cid',
        clientSecret: 'csec',
        idpClientId: 'idp-cid',
        idpIdToken: 'id-tok',
        idpTokenEndpoint: 'https://idp.example.com/token',
      }),
    ).rejects.toThrow(/blocked SSRF target|PRM discovery failed/)
  })

  test('M2: XAA IdP waitForCallback returns 400 on mismatched state or stray error without tearing down callback server', async () => {
    mockInMemorySecureStorage()
    // Spin up a local loopback mock OIDC IdP
    let idpUrl = ''
    const idpSrv = await startServer((req, res) => {
      if (req.url === '/.well-known/openid-configuration') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: idpUrl,
            authorization_endpoint: `${idpUrl}/authorize`,
            token_endpoint: `${idpUrl}/token`,
            response_types_supported: ['code'],
          }),
        )
        return
      }
      if (req.url === '/token') {
        const header = Buffer.from(
          JSON.stringify({ alg: 'none', typ: 'JWT' }),
        ).toString('base64url')
        const payload = Buffer.from(
          JSON.stringify({
            iss: idpUrl,
            sub: 'user-1',
            exp: Math.floor(Date.now() / 1000) + 3600,
          }),
        ).toString('base64url')
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: 'acc-123',
            token_type: 'Bearer',
            id_token: `${header}.${payload}.sig`,
            expires_in: 3600,
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    idpUrl = idpSrv.url

    let authUrlReady!: (url: string) => void
    const authUrlPromise = new Promise<string>(resolve => {
      authUrlReady = resolve
    })

    const loginPromise = acquireIdpIdToken({
      idpIssuer: idpUrl,
      idpClientId: 'test-client',
      skipBrowserOpen: true,
      onAuthorizationUrl: url => authUrlReady(url),
    })

    const authUrl = new URL(await authUrlPromise)
    const state = authUrl.searchParams.get('state')!
    const redirectUri = authUrl.searchParams.get('redirect_uri')!
    expect(state).toBeTruthy()

    // 1. Stray request with wrong state -> HTTP 400, server MUST stay alive!
    const badStateRes = await fetch(
      `${redirectUri}?code=evil&state=wrong-state`,
    )
    expect(badStateRes.status).toBe(400)

    // 2. Forged ?error=access_denied WITHOUT matching state -> HTTP 400, server MUST stay alive!
    const forgedErrRes = await fetch(
      `${redirectUri}?error=access_denied&state=wrong-state`,
    )
    expect(forgedErrRes.status).toBe(400)

    // 3. Stray non-/callback path -> HTTP 404, server MUST stay alive!
    const faviconRes = await fetch(
      new URL('/favicon.ico', redirectUri).toString(),
    )
    expect(faviconRes.status).toBe(404)

    // 4. Genuine callback with matching state + code -> HTTP 200 and login succeeds!
    const goodRes = await fetch(
      `${redirectUri}?code=real-auth-code&state=${encodeURIComponent(state)}`,
    )
    expect(goodRes.status).toBe(200)

    const idToken = await loginPromise
    expect(idToken.split('.')).toHaveLength(3)
  })

  test('M2: performMCPOAuthFlow callback server returns 400 on mismatched state/forged error and 404 on stray path without tearing down listener', async () => {
    mockInMemorySecureStorage()
    let serverBase = ''
    let tokenExchanged = false
    const mcpSrv = await startServer((req, res) => {
      const u = new URL(req.url || '/', serverBase)
      if (
        u.pathname === '/.well-known/oauth-authorization-server' ||
        u.pathname === '/.well-known/openid-configuration'
      ) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            issuer: serverBase,
            authorization_endpoint: `${serverBase}/authorize`,
            token_endpoint: `${serverBase}/token`,
            registration_endpoint: `${serverBase}/register`,
            response_types_supported: ['code'],
            code_challenge_methods_supported: ['S256'],
          }),
        )
        return
      }
      if (u.pathname === '/.well-known/oauth-protected-resource') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            resource: `${serverBase}/mcp`,
            authorization_servers: [serverBase],
          }),
        )
        return
      }
      if (u.pathname === '/register') {
        res.writeHead(201, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            client_id: 'dyn-client-1',
            redirect_uris: ['http://localhost/callback'],
          }),
        )
        return
      }
      if (u.pathname === '/token') {
        tokenExchanged = true
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            access_token: 'mcp-access-token',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    serverBase = mcpSrv.url

    let authUrlReady!: (url: string) => void
    const authUrlPromise = new Promise<string>(resolve => {
      authUrlReady = resolve
    })
    const abortController = new AbortController()
    const flowPromise = performMCPOAuthFlow(
      `m2-test-server-${Date.now()}`,
      {
        type: 'http',
        url: `${serverBase}/mcp`,
        oauth: { clientId: 'pre-reg-client' },
      },
      url => authUrlReady(url),
      abortController.signal,
      { skipBrowserOpen: true },
    )

    try {
      const authUrl = new URL(await authUrlPromise)
      const state = authUrl.searchParams.get('state')!
      const redirectUri = authUrl.searchParams.get('redirect_uri')!
      expect(state).toBeTruthy()

      // 1. Wrong state -> HTTP 400, callback listener stays alive
      const badState = await fetch(`${redirectUri}?code=bad&state=wrong`)
      expect(badState.status).toBe(400)

      // 2. Forged error with wrong/missing state -> HTTP 400, listener stays alive
      const forgedErr = await fetch(`${redirectUri}?error=access_denied`)
      expect(forgedErr.status).toBe(400)

      // 3. Stray non-/callback path -> HTTP 404, listener stays alive
      const stray = await fetch(new URL('/other', redirectUri).toString())
      expect(stray.status).toBe(404)

      // 4. Genuine callback with matching state + code -> HTTP 200 and flow succeeds!
      const good = await fetch(
        `${redirectUri}?code=good-code&state=${encodeURIComponent(state)}`,
      )
      expect(good.status).toBe(200)

      await flowPromise
      expect(tokenExchanged).toBe(true)
    } finally {
      abortController.abort()
      await flowPromise.catch(() => {})
    }
  })

  test('M3: redactHeadersForLogging redacts all sensitive headers, not only Authorization', () => {
    const redacted = redactHeadersForLogging({
      Authorization: 'Bearer secret1',
      'Proxy-Authorization': 'Basic secret2',
      Cookie: 'sid=secret3',
      'X-API-Key': 'key-secret4',
      'X-Auth-Token': 'tok-secret5',
      'Api-Key': 'key-secret6',
      'X-Custom-Secret': 'sec-secret7',
      'X-Session-ID': 'sess-secret8',
      Accept: 'application/json',
      'X-Tenant-Region': 'us-east-1',
    })
    expect(redacted.Authorization).toBe('[REDACTED]')
    expect(redacted['Proxy-Authorization']).toBe('[REDACTED]')
    expect(redacted.Cookie).toBe('[REDACTED]')
    expect(redacted['X-API-Key']).toBe('[REDACTED]')
    expect(redacted['X-Auth-Token']).toBe('[REDACTED]')
    expect(redacted['Api-Key']).toBe('[REDACTED]')
    expect(redacted['X-Custom-Secret']).toBe('[REDACTED]')
    expect(redacted['X-Session-ID']).toBe('[REDACTED]')
    expect(redacted.Accept).toBe('application/json')
    expect(redacted['X-Tenant-Region']).toBe('us-east-1')
  })
})

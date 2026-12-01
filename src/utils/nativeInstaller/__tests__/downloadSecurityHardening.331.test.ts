import { afterEach, describe, expect, test } from 'bun:test'
import {
  createServer as createHttpServer,
  type RequestListener,
  type Server as HttpServer,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  createReleaseRedirectGuard,
  fetchReleaseWithRetry,
  getLatestVersion,
  isManifestSignatureEnforced,
  MANIFEST_SIGNATURE_CLIENT_ENFORCEMENT,
} from '../download.js'

const openServers: HttpServer[] = []

async function startServer(
  handler: RequestListener,
): Promise<{ port: number }> {
  const srv = createHttpServer(handler)
  openServers.push(srv)
  await new Promise<void>(resolve =>
    srv.listen(0, '127.0.0.1', () => resolve()),
  )
  return { port: (srv.address() as AddressInfo).port }
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
})

describe('S5 + L2: Auto-updater redirect hardening, version validation, and official manifest enforcement contract', () => {
  test('official MANIFEST_SIGNATURE_CLIENT_ENFORCEMENT contract remains intact', () => {
    expect(MANIFEST_SIGNATURE_CLIENT_ENFORCEMENT).toBe('flag')
    expect(isManifestSignatureEnforced('flag', true)).toBe(true)
    expect(isManifestSignatureEnforced('flag', false)).toBe(false)
    expect(isManifestSignatureEnforced('flag', null)).toBe(false)
    expect(isManifestSignatureEnforced('always', null)).toBe(true)
  })

  test('S5: createReleaseRedirectGuard rejects HTTPS->HTTP downgrade, disallowed schemes, and strips credentials cross-origin', () => {
    const guard = createReleaseRedirectGuard(
      'https://downloads.claude.ai/releases/latest',
    )

    // 1. HTTPS -> HTTP downgrade rejected
    expect(() =>
      guard(
        {
          href: 'http://downloads.claude.ai/releases/latest',
          headers: { Authorization: 'Bearer tok' },
        },
        { headers: {}, statusCode: 302 },
      ),
    ).toThrow(/HTTPS to HTTP redirect downgrade/)

    // 2. Non-http(s) scheme rejected
    expect(() =>
      guard(
        { href: 'file:///etc/passwd', headers: {} },
        { headers: {}, statusCode: 302 },
      ),
    ).toThrow(/disallowed scheme/)

    // 3. Same-origin HTTPS redirect preserves headers
    const sameOriginOpts: Record<string, unknown> = {
      href: 'https://downloads.claude.ai/releases/2.1.331',
      headers: { Authorization: 'Bearer keep-same-origin' },
    }
    guard(sameOriginOpts, { headers: {}, statusCode: 302 })
    expect(
      (sameOriginOpts.headers as Record<string, string>).Authorization,
    ).toBe('Bearer keep-same-origin')

    // 4. Cross-origin HTTPS redirect strips Authorization, Proxy-Authorization, Cookie, and auth
    const crossOriginOpts: Record<string, unknown> = {
      href: 'https://cdn.other-origin.example/releases/2.1.331',
      headers: {
        Authorization: 'Bearer secret-token',
        'Proxy-Authorization': 'Basic proxy-secret',
        Cookie: 'session=secret',
        'X-Custom': 'safe',
      },
      auth: 'user:pass',
    }
    guard(crossOriginOpts, { headers: {}, statusCode: 302 })
    expect(
      (crossOriginOpts.headers as Record<string, string>).Authorization,
    ).toBeUndefined()
    expect(
      (crossOriginOpts.headers as Record<string, string>)[
        'Proxy-Authorization'
      ],
    ).toBeUndefined()
    expect(
      (crossOriginOpts.headers as Record<string, string>).Cookie,
    ).toBeUndefined()
    expect(
      (crossOriginOpts.headers as Record<string, string>)['X-Custom'],
    ).toBe('safe')
    expect(crossOriginOpts.auth).toBeUndefined()
  })

  test('S5: fetchReleaseWithRetry strips Authorization header across origins on real HTTP redirect', async () => {
    let seenHeaders: Record<string, string | string[] | undefined> = {}
    const target = await startServer((req, res) => {
      seenHeaders = req.headers
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('2.1.331')
    })
    const origin = await startServer((_req, res) => {
      res.writeHead(302, {
        Location: `http://localhost:${target.port}/version`,
      })
      res.end()
    })

    const res = await fetchReleaseWithRetry<string>(
      `http://127.0.0.1:${origin.port}/latest`,
      {
        responseType: 'text',
        headers: {
          Authorization: 'Bearer do-not-leak',
          Cookie: 'secret=1',
        },
      },
      { maxAttempts: 1 },
    )
    expect(res.data).toBe('2.1.331')
    expect(seenHeaders.authorization).toBeUndefined()
    expect(seenHeaders.cookie).toBeUndefined()
  })

  test('L2: getLatestVersion rejects path-traversal and non-semver pre-release strings while accepting valid semver', async () => {
    expect(await getLatestVersion('2.1.331')).toBe('2.1.331')
    expect(await getLatestVersion('v2.1.331')).toBe('2.1.331')
    expect(await getLatestVersion('1.0.30-dev.shaf4937ce')).toBe(
      '1.0.30-dev.shaf4937ce',
    )
    expect(await getLatestVersion('2.1.331-rc.1')).toBe('2.1.331-rc.1')

    const maliciousVersions = [
      '1.0.0-../../evil',
      '1.0.0-..',
      '1.0.0-a..b',
      '1.0.0-foo/bar',
      '1.0.0-foo\\bar',
      '1.0.0-foo?a=1',
      '1.0.0-foo#frag',
      '1.0.0-foo%2fbar',
      'v1.0.0-../../etc/passwd',
    ]
    for (const bad of maliciousVersions) {
      await expect(getLatestVersion(bad)).rejects.toThrow(/Invalid channel/)
    }
  })
})

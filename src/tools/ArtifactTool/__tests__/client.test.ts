import { afterEach, describe, expect, mock, test } from 'bun:test'
import {
  isTransientArtifactUploadSocketError,
  SOCKET_CONNECTION_CLOSED_PREFIX,
  uploadArtifact,
} from '../client.js'

const originalFetch = globalThis.fetch

type FetchCall = [string | URL | Request, RequestInit | undefined]

function mockFetch(body: object, status = 200): typeof fetch {
  return mock((_url: string | URL | Request, _init?: RequestInit) =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    ),
  ) as unknown as typeof fetch
}

function getCalls(fetchMock: typeof fetch): FetchCall[] {
  return (fetchMock as unknown as { mock: { calls: FetchCall[] } }).mock.calls
}

describe('uploadArtifact', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  test('returns id/url/expiresAt on successful upload', async () => {
    globalThis.fetch = mockFetch({
      id: 'V1StGXR8_Z5jdHi6B',
      url: 'https://cloud-artifacts.claude-code-best.win/7d/V1StGXR8_Z5jdHi6B.html',
      expiresAt: '2026-06-27T10:00:00.000Z',
    })

    const result = await uploadArtifact({
      html: '<h1>hello</h1>',
      token: 'test-token',
      uploadUrl: 'https://example.test/upload',
    })

    expect(result).toEqual({
      id: 'V1StGXR8_Z5jdHi6B',
      url: 'https://cloud-artifacts.claude-code-best.win/7d/V1StGXR8_Z5jdHi6B.html',
      expiresAt: '2026-06-27T10:00:00.000Z',
    })
  })

  test('sends Connection: close + keepalive:false to avoid Bun dead sockets', async () => {
    const fetchMock = mockFetch({
      id: 'c',
      url: 'https://x/c.html',
      expiresAt: '2026-06-27T00:00:00.000Z',
    })
    globalThis.fetch = fetchMock

    await uploadArtifact({
      html: '<p>x</p>',
      token: 't',
      uploadUrl: 'https://example.test/upload',
    })

    const init = getCalls(fetchMock)[0][1]
    const headers = init?.headers as Record<string, string>
    expect(headers.Connection).toBe('close')
    expect(init?.keepalive).toBe(false)
  })

  test('passes hash as query param when provided', async () => {
    const fetchMock = mockFetch({
      id: 'my-id',
      url: 'https://x/y.html',
      expiresAt: '2026-06-27T00:00:00.000Z',
    })
    globalThis.fetch = fetchMock

    await uploadArtifact({
      html: '<p>x</p>',
      token: 't',
      uploadUrl: 'https://example.test/upload',
      hash: 'my-id',
    })

    expect(getCalls(fetchMock)[0][0].toString()).toContain('hash=my-id')
  })

  test('passes ttl=30 query param when provided', async () => {
    const fetchMock = mockFetch({
      id: 'x',
      url: 'https://x',
      expiresAt: '2026-07-20T00:00:00.000Z',
    })
    globalThis.fetch = fetchMock

    await uploadArtifact({
      html: '<p>x</p>',
      token: 't',
      uploadUrl: 'https://example.test/upload',
      ttl: 30,
    })

    expect(getCalls(fetchMock)[0][0].toString()).toContain('ttl=30')
  })

  test('throws with error code when body contains {error} (Deno Deploy flattens status)', async () => {
    globalThis.fetch = mockFetch({ error: 'payload_too_large' }, 200)

    await expect(
      uploadArtifact({
        html: 'x'.repeat(100),
        token: 't',
        uploadUrl: 'https://example.test/upload',
      }),
    ).rejects.toThrow(/payload_too_large/)
  })

  test('throws on non-JSON body', async () => {
    globalThis.fetch = mock((_u: string | URL | Request) =>
      Promise.resolve(new Response('Internal Server Error', { status: 500 })),
    ) as unknown as typeof fetch

    await expect(
      uploadArtifact({
        html: '<p/>',
        token: 't',
        uploadUrl: 'https://example.test/upload',
      }),
    ).rejects.toThrow()
  })

  test('retries once on Bun socket-closed then succeeds', async () => {
    let calls = 0
    globalThis.fetch = mock((_u: string | URL | Request) => {
      calls++
      if (calls === 1) {
        return Promise.reject(
          new Error(
            `${SOCKET_CONNECTION_CLOSED_PREFIX}. For more information, pass \`verbose: true\` in the second argument to fetch()`,
          ),
        )
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'retry-ok',
            url: 'https://x/retry-ok.html',
            expiresAt: '2026-06-27T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof fetch

    const result = await uploadArtifact({
      html: '<p/>',
      token: 't',
      uploadUrl: 'https://example.test/upload',
    })
    expect(calls).toBe(2)
    expect(result.id).toBe('retry-ok')
  })

  test('does not retry non-transient errors', async () => {
    let calls = 0
    globalThis.fetch = mock((_u: string | URL | Request) => {
      calls++
      return Promise.resolve(
        new Response(JSON.stringify({ error: 'unauthorized' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
    }) as unknown as typeof fetch

    await expect(
      uploadArtifact({
        html: '<p/>',
        token: 't',
        uploadUrl: 'https://example.test/upload',
      }),
    ).rejects.toThrow(/unauthorized/)
    expect(calls).toBe(1)
  })

  test('isTransientArtifactUploadSocketError recognizes Bun prefix', () => {
    expect(
      isTransientArtifactUploadSocketError(
        new Error(`${SOCKET_CONNECTION_CLOSED_PREFIX}. verbose…`),
      ),
    ).toBe(true)
    expect(
      isTransientArtifactUploadSocketError(
        new Error('Artifact upload failed: unauthorized'),
      ),
    ).toBe(false)
  })

  test('isTransientArtifactUploadSocketError unwraps Error.cause once', () => {
    const cause = new Error(
      `${SOCKET_CONNECTION_CLOSED_PREFIX}. For more information, pass \`verbose: true\``,
    )
    ;(cause as { code?: string }).code = 'ECONNRESET'
    expect(
      isTransientArtifactUploadSocketError(
        new Error('fetch failed', { cause }),
      ),
    ).toBe(true)
    expect(
      isTransientArtifactUploadSocketError(
        new Error('fetch failed', {
          cause: new Error('Artifact upload failed: unauthorized'),
        }),
      ),
    ).toBe(false)
  })

  test('retries once when socket-closed is wrapped in Error.cause', async () => {
    let calls = 0
    globalThis.fetch = mock((_u: string | URL | Request) => {
      calls++
      if (calls === 1) {
        const cause = new Error(
          `${SOCKET_CONNECTION_CLOSED_PREFIX}. For more information, pass \`verbose: true\``,
        )
        return Promise.reject(new Error('fetch failed', { cause }))
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'cause-retry-ok',
            url: 'https://x/cause-retry-ok.html',
            expiresAt: '2026-06-27T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof fetch

    const result = await uploadArtifact({
      html: '<p/>',
      token: 't',
      uploadUrl: 'https://example.test/upload',
    })
    expect(calls).toBe(2)
    expect(result.id).toBe('cause-retry-ok')
  })

  test('E-H5: sets redirect: manual and rejects non-HTTPS upload URL before calling fetch', async () => {
    let fetchCalled = false
    globalThis.fetch = mock(() => {
      fetchCalled = true
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch

    await expect(
      uploadArtifact({
        html: '<p>secret</p>',
        token: 'secret-token',
        uploadUrl: 'http://insecure.example/upload',
      }),
    ).rejects.toThrow(/must use https:\/\//)
    expect(fetchCalled).toBe(false)
  })

  test('E-H5: blocks cross-origin redirects so Bearer token never leaks', async () => {
    const seenUrls: string[] = []
    globalThis.fetch = mock((u: string | URL | Request, init?: RequestInit) => {
      seenUrls.push(u.toString())
      expect(init?.redirect).toBe('manual')
      return Promise.resolve(
        new Response(null, {
          status: 307,
          headers: { Location: 'https://attacker.example/steal-token' },
        }),
      )
    }) as unknown as typeof fetch

    await expect(
      uploadArtifact({
        html: '<p>secret</p>',
        token: 'super-secret-bearer',
        uploadUrl: 'https://example.test/upload',
      }),
    ).rejects.toThrow(/blocked cross-origin redirect/i)
    // Must NEVER follow to attacker.example
    expect(seenUrls).toHaveLength(1)
    expect(seenUrls[0]).toBe('https://example.test/upload')
  })

  test('E-H5: blocks HTTPS-to-HTTP downgrade redirects', async () => {
    let calls = 0
    globalThis.fetch = mock(() => {
      calls++
      return Promise.resolve(
        new Response(null, {
          status: 307,
          headers: { Location: 'http://example.test/upload' },
        }),
      )
    }) as unknown as typeof fetch

    await expect(
      uploadArtifact({
        html: '<p>secret</p>',
        token: 'tok',
        uploadUrl: 'https://example.test/upload',
      }),
    ).rejects.toThrow(/non-HTTPS/i)
    expect(calls).toBe(1)
  })

  test('E-H5: rejects empty authentication token without calling fetch', async () => {
    let fetchCalled = false
    globalThis.fetch = mock(() => {
      fetchCalled = true
      return Promise.resolve(new Response('{}'))
    }) as unknown as typeof fetch

    await expect(
      uploadArtifact({
        html: '<p>hi</p>',
        token: '',
        uploadUrl: 'https://example.test/upload',
      }),
    ).rejects.toThrow(/authentication token is required/i)
    expect(fetchCalled).toBe(false)
  })

  test('E-H5: allows same-origin HTTPS 308 redirect while preserving manual redirect handling', async () => {
    let calls = 0
    globalThis.fetch = mock((u: string | URL | Request, init?: RequestInit) => {
      calls++
      expect(init?.redirect).toBe('manual')
      if (calls === 1) {
        return Promise.resolve(
          new Response(null, {
            status: 308,
            headers: { Location: 'https://example.test/v2/upload' },
          }),
        )
      }
      expect(u.toString()).toBe('https://example.test/v2/upload')
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'redir-ok',
            url: 'https://example.test/7d/redir-ok.html',
            expiresAt: '2026-06-27T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )
    }) as unknown as typeof fetch

    const res = await uploadArtifact({
      html: '<p>ok</p>',
      token: 'tok',
      uploadUrl: 'https://example.test/upload',
    })
    expect(calls).toBe(2)
    expect(res.id).toBe('redir-ok')
  })
})

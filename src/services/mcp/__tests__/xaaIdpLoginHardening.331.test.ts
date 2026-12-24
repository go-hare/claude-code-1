import { afterEach, describe, expect, test } from 'bun:test'
import { createServer, type RequestListener, type Server } from 'node:http'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'
import type { ssrfGuardedLookup } from '../../../utils/hooks/ssrfGuard.js'
import { executeSsrfBoundFetchHop } from '../auth/ssrfOidcFetch.js'

const servers: Server[] = []

async function startTestServer(
  handler: RequestListener,
): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = createServer(handler)
  servers.push(srv)
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  const addr = srv.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    port,
    close: () => new Promise<void>(resolve => srv.close(() => resolve())),
  }
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!
    await new Promise<void>(resolve => srv.close(() => resolve()))
  }
})

describe('Auditor A M3: ssrfGuardedOidcFetch DNS error handling & decompression', () => {
  test('standard Node dns.lookup callback(err, undefined, undefined) propagates DNS error instead of TypeError', async () => {
    const failingLookup = ((
      _hostname: string,
      _options: unknown,
      callback: (
        err: NodeJS.ErrnoException | null,
        address?: unknown,
        family?: number,
      ) => void,
    ) => {
      const err = Object.assign(
        new Error('getaddrinfo ENOTFOUND nope.example'),
        {
          code: 'ENOTFOUND',
        },
      )
      callback(err, undefined, undefined)
    }) as unknown as typeof ssrfGuardedLookup

    await expect(
      executeSsrfBoundFetchHop(
        new URL('http://nope.example/.well-known/openid-configuration'),
        undefined,
        {
          lookup: failingLookup,
          allowLoopback: true,
        },
      ),
    ).rejects.toThrow(/ENOTFOUND/)
  })

  test('nodeHttpFetchWithLookup sends Accept-Encoding: identity by default and decompresses gzip/deflate/br responses while capping decoded bytes', async () => {
    const payloadObj = {
      issuer: 'https://idp.example',
      token_endpoint: 'https://idp.example/oauth/token',
    }
    const payloadJson = JSON.stringify(payloadObj)
    const seenAcceptEncodings: Array<string | undefined> = []

    const srv = await startTestServer((req, res) => {
      seenAcceptEncodings.push(req.headers['accept-encoding'])
      if (req.url === '/gzip') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        })
        res.end(gzipSync(Buffer.from(payloadJson, 'utf8')))
        return
      }
      if (req.url === '/deflate') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Encoding': 'deflate',
        })
        res.end(deflateSync(Buffer.from(payloadJson, 'utf8')))
        return
      }
      if (req.url === '/br') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Encoding': 'br',
        })
        res.end(brotliCompressSync(Buffer.from(payloadJson, 'utf8')))
        return
      }
      if (req.url === '/zipbomb') {
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Encoding': 'gzip',
        })
        res.end(gzipSync(Buffer.alloc(10_000, 'A')))
        return
      }
      if (req.url === '/zipbomb-3layer') {
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Encoding': 'gzip, gzip, gzip',
        })
        const layer1 = gzipSync(Buffer.alloc(64_000, 'B'))
        const layer2 = gzipSync(layer1)
        const layer3 = gzipSync(layer2)
        res.end(layer3)
        return
      }
      if (req.url === '/slow-gzip') {
        res.writeHead(200, {
          'Content-Type': 'text/plain',
          'Content-Encoding': 'gzip',
        })
        // Send partial gzip stream and keep connection open until client aborts
        const partial = gzipSync(
          Buffer.from('partial-stream-payload'),
        ).subarray(0, 10)
        res.write(partial)
        return
      }
      res.writeHead(404)
      res.end()
    })

    const loopbackLookup = ((
      _hostname: string,
      options: { all?: boolean } | number,
      callback: (
        err: NodeJS.ErrnoException | null,
        address: unknown,
        family?: number,
      ) => void,
    ) => {
      if (typeof options === 'object' && options?.all) {
        callback(null, [{ address: '127.0.0.1', family: 4 }])
      } else {
        callback(null, '127.0.0.1', 4)
      }
    }) as unknown as typeof ssrfGuardedLookup

    for (const path of ['/gzip', '/deflate', '/br']) {
      const res = await executeSsrfBoundFetchHop(
        new URL(`http://idp.example:${srv.port}${path}`),
        undefined,
        {
          lookup: loopbackLookup,
          allowLoopback: true,
          maxResponseBytes: 1024,
        },
      )
      expect(res.status).toBe(200)
      expect(res.headers.get('content-encoding')).toBeNull()
      expect(await res.json()).toEqual(payloadObj)
    }

    // Default request sent Accept-Encoding: identity
    expect(seenAcceptEncodings.every(v => v === 'identity')).toBe(true)

    // Decompressed payload exceeding maxResponseBytes is rejected (zip-bomb guard)
    await expect(
      executeSsrfBoundFetchHop(
        new URL(`http://idp.example:${srv.port}/zipbomb`),
        undefined,
        {
          lookup: loopbackLookup,
          allowLoopback: true,
          maxResponseBytes: 1024,
        },
      ),
    ).rejects.toThrow(/exceeded maximum size/i)

    // R1-M7: 3-layer compressed zip bomb (gzip, gzip, gzip) is capped and rejected
    await expect(
      executeSsrfBoundFetchHop(
        new URL(`http://idp.example:${srv.port}/zipbomb-3layer`),
        undefined,
        {
          lookup: loopbackLookup,
          allowLoopback: true,
          maxResponseBytes: 1024,
        },
      ),
    ).rejects.toThrow(/exceeded maximum size/i)

    // R1-M7: Aborting while a compressed response stream is active tears down decoders/res cleanly
    const abortController = new AbortController()
    const abortTimer = setTimeout(() => {
      abortController.abort(new Error('client-cancelled-gzip'))
    }, 30)
    try {
      await expect(
        executeSsrfBoundFetchHop(
          new URL(`http://idp.example:${srv.port}/slow-gzip`),
          { signal: abortController.signal },
          {
            lookup: loopbackLookup,
            allowLoopback: true,
            maxResponseBytes: 1024,
          },
        ),
      ).rejects.toThrow(/client-cancelled-gzip/i)
    } finally {
      clearTimeout(abortTimer)
    }
  })
})

import { describe, expect, test } from 'bun:test'
import { RemoteSessionManager } from '../RemoteSessionManager.js'
import {
  SessionsV2Client,
  type SessionsV2Message,
} from '../SessionsV2Client.js'

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(r => setTimeout(r, 10))
  }
  throw new Error('waitFor timed out')
}

function openEndedSseResponse(): {
  response: Response
  close: () => void
} {
  let ctrl!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctrl = c
    },
  })
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    close: () => {
      try {
        ctrl.close()
      } catch {
        // already closed
      }
    },
  }
}

describe('Auditor C fixes — SessionsV2Client & RemoteSessionManager', () => {
  test('C-H7: missing source is NOT trusted as worker (drops spoofed control_response and non-allowed frames)', async () => {
    const delivered: SessionsV2Message[] = []
    const client = new SessionsV2Client(
      'cse_trust',
      'org-1',
      () => 'tok-1',
      {
        onMessage: msg => delivered.push(msg),
      },
      undefined,
      undefined,
      {
        baseApiUrl: 'https://api.example.test',
        fetchFn: (async () =>
          new Response(JSON.stringify({ results: [{ sequence_num: 1 }] }), {
            status: 200,
          })) as unknown as typeof globalThis.fetch,
      },
    )

    // Register an issued request_id + liveOnly request_id
    const posted = client.postControlRequest({
      subtype: 'mcp_status',
      liveReply: true,
    } as unknown as Parameters<SessionsV2Client['postControlRequest']>[0])
    expect(posted).not.toBeNull()
    const reqId = posted!.requestId
    await posted!.posted

    // 1. client_event with missing source attempting to spoof control_response for our RPC
    client.handleFrame(
      'client_event',
      '10',
      JSON.stringify({
        sequence_num: 10,
        payload: {
          type: 'control_response',
          response: { subtype: 'success', request_id: reqId, response: {} },
        },
      }),
    )
    expect(delivered).toHaveLength(0)

    // 2. client_event with missing source attempting to inject assistant frame
    client.handleFrame(
      'client_event',
      '11',
      JSON.stringify({
        sequence_num: 11,
        payload: { type: 'assistant', uuid: 'a1' },
      }),
    )
    expect(delivered).toHaveLength(0)

    // 3. ephemeral_event control_response without source === 'worker' is rejected
    client.handleFrame(
      'ephemeral_event',
      undefined,
      JSON.stringify({
        source: 'client',
        payload: {
          type: 'control_response',
          response: { subtype: 'success', request_id: reqId, response: {} },
        },
      }),
    )
    expect(delivered).toHaveLength(0)

    // 4. ephemeral_event control_response WITH source === 'worker' succeeds
    client.handleFrame(
      'ephemeral_event',
      undefined,
      JSON.stringify({
        source: 'worker',
        payload: {
          type: 'control_response',
          response: { subtype: 'success', request_id: reqId, response: {} },
        },
      }),
    )
    expect(delivered).toHaveLength(1)
    client.close()
  })

  test('C-H7: breaks infinite 401 and 403 untrusted_device reconnect loops even when keepRedialling is true', async () => {
    let attempts401 = 0
    let closed401 = false
    const client401 = new SessionsV2Client(
      'cse_401',
      'org-1',
      () => 'tok-1',
      {
        onMessage: () => {},
        onClose: () => {
          closed401 = true
        },
      },
      async () => true, // keeps reporting refreshed=true while server keeps returning 401
      undefined,
      {
        baseApiUrl: 'https://api.example.test',
        keepRedialling: () => true,
        reconnectBaseMs: 5,
        reconnectCapMs: 5,
        fetchFn: (async () => {
          attempts401++
          return new Response('unauthorized', { status: 401 })
        }) as unknown as typeof globalThis.fetch,
      },
    )
    await client401.connect()
    await waitFor(() => closed401)
    client401.close()
    // Capped at 3 refresh retries -> 4 total attempts, NOT infinite
    expect(attempts401).toBe(4)

    // When onAuth401 returns false, closes immediately without burning 5 retries
    let attempts401Fail = 0
    let closed401Fail = false
    const client401Fail = new SessionsV2Client(
      'cse_401f',
      'org-1',
      () => 'tok-1',
      {
        onMessage: () => {},
        onClose: () => {
          closed401Fail = true
        },
      },
      async () => false,
      undefined,
      {
        baseApiUrl: 'https://api.example.test',
        keepRedialling: () => true,
        reconnectBaseMs: 5,
        reconnectCapMs: 5,
        fetchFn: (async () => {
          attempts401Fail++
          return new Response('unauthorized', { status: 401 })
        }) as unknown as typeof globalThis.fetch,
      },
    )
    await client401Fail.connect()
    await waitFor(() => closed401Fail)
    client401Fail.close()
    expect(attempts401Fail).toBe(1)

    // 403 untrusted_device recovery loop capped
    let attempts403 = 0
    let closeReason403: string | undefined
    const client403 = new SessionsV2Client(
      'cse_403',
      'org-1',
      () => 'tok-1',
      {
        onMessage: () => {},
        onClose: reason => {
          closeReason403 = reason
        },
      },
      undefined,
      undefined,
      {
        baseApiUrl: 'https://api.example.test',
        keepRedialling: () => true,
        reconnectBaseMs: 5,
        reconnectCapMs: 5,
        getTrustedDeviceToken: () => 'td-1',
        recoverTrustedDeviceToken: async () => 'td-2',
        fetchFn: (async () => {
          attempts403++
          return new Response(
            JSON.stringify({ error: { reason: 'untrusted_device' } }),
            { status: 403 },
          )
        }) as unknown as typeof globalThis.fetch,
      },
    )
    await client403.connect()
    await waitFor(() => closeReason403 !== undefined)
    client403.close()
    expect(attempts403).toBe(4)
    expect(closeReason403).toBe('untrusted_device')
  })

  test('C-H7: connect timeout during 403 body read retries instead of misclassifying as permanentHttp', async () => {
    let calls = 0
    let connected = false
    let closed = false
    const hold = openEndedSseResponse()

    const client = new SessionsV2Client(
      'cse_403_to',
      'org-1',
      () => 'tok-1',
      {
        onMessage: () => {},
        onConnected: () => {
          connected = true
        },
        onClose: () => {
          closed = true
        },
      },
      undefined,
      undefined,
      {
        baseApiUrl: 'https://api.example.test',
        connectTimeoutMs: 40,
        reconnectBaseMs: 10,
        reconnectCapMs: 10,
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          calls++
          if (calls === 1) {
            // Return 403 whose body stalls until signal aborts
            const stream = new ReadableStream<Uint8Array>({
              start(ctrl) {
                init?.signal?.addEventListener('abort', () => {
                  ctrl.error(new DOMException('Aborted', 'AbortError'))
                })
              },
            })
            return new Response(stream, { status: 403 })
          }
          return hold.response
        }) as unknown as typeof globalThis.fetch,
      },
    )

    await client.connect()
    await waitFor(() => connected)
    hold.close()
    client.close()
    expect(closed).toBe(false)
    expect(calls).toBe(2)
  })

  test('C-H7: onLivenessTimeout does not abort new controller created when onStreamSilent calls reconnect()', async () => {
    let dialCount = 0
    const hold1 = openEndedSseResponse()
    const hold2 = openEndedSseResponse()
    let secondSignalAborted = false
    let silentFired = false

    const client = new SessionsV2Client(
      'cse_live',
      'org-1',
      () => 'tok-1',
      {
        onMessage: () => {},
        onStreamSilent: () => {
          silentFired = true
          client.reconnect()
        },
      },
      undefined,
      undefined,
      {
        baseApiUrl: 'https://api.example.test',
        livenessTimeoutMs: 40,
        reconnectBaseMs: 5,
        reconnectCapMs: 5,
        fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
          dialCount++
          if (dialCount === 1) return hold1.response
          init?.signal?.addEventListener('abort', () => {
            secondSignalAborted = true
          })
          return hold2.response
        }) as unknown as typeof globalThis.fetch,
      },
    )

    await client.connect()
    await waitFor(() => silentFired && dialCount >= 2)
    await new Promise(r => setTimeout(r, 20))
    expect(secondSignalAborted).toBe(false)
    hold1.close()
    hold2.close()
    client.close()
  })

  test('C-M18: postEvent works when AbortSignal.any is unavailable (Node 18 compat)', async () => {
    const origAny = AbortSignal.any
    // @ts-expect-error simulating Node 18 missing AbortSignal.any
    AbortSignal.any = undefined
    try {
      const ac = new AbortController()
      const client = new SessionsV2Client(
        'cse_n18',
        'org-1',
        () => 'tok-1',
        { onMessage: () => {} },
        undefined,
        undefined,
        {
          baseApiUrl: 'https://api.example.test',
          fetchFn: (async () =>
            new Response(JSON.stringify({ results: [{ sequence_num: 3 }] }), {
              status: 200,
            })) as unknown as typeof globalThis.fetch,
        },
      )
      const res = await client.postEvent(
        { type: 'user', text: 'hi' },
        { signal: ac.signal, timeoutMs: 2000 },
      )
      expect(res.outcome).toBe('accepted')
      client.close()
    } finally {
      AbortSignal.any = origAny
    }
  })

  test('C-M20: RemoteSessionManager caps retiredPermissionRequestIds and closes prior client on re-connect', async () => {
    const aborts: boolean[] = []
    const mgr = new RemoteSessionManager(
      {
        sessionId: 'cse_rsm',
        orgUuid: 'org-1',
        getAccessToken: () => 'tok-1',
        v2ClientOptions: {
          baseApiUrl: 'https://api.example.test',
          fetchFn: (async (_u: string | URL | Request, init?: RequestInit) => {
            const idx = aborts.length
            aborts.push(false)
            init?.signal?.addEventListener('abort', () => {
              aborts[idx] = true
            })
            return openEndedSseResponse().response
          }) as unknown as typeof globalThis.fetch,
        },
      },
      { onMessage: () => {}, onPermissionRequest: () => {} },
    )

    mgr.connect()
    await waitFor(() => aborts.length === 1)
    mgr.connect()
    await waitFor(() => aborts.length === 2)
    expect(aborts[0]).toBe(true)

    // Verify retiredPermissionRequestIds cap (1000)
    const internal = mgr as unknown as {
      retirePermissionRequest: (id: string) => void
      retiredPermissionRequestIds: Set<string>
    }
    for (let i = 0; i < 1100; i++) {
      internal.retirePermissionRequest(`perm_${i}`)
    }
    expect(internal.retiredPermissionRequestIds.size).toBe(1000)
    mgr.disconnect()
  })
})

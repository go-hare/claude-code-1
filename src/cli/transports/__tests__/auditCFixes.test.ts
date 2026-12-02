import axios from 'axios'
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { CcrWorkerStateUploader } from '../ccrClient.js'
import { SSETransport } from '../SSETransport.js'

const prevMacro = (globalThis as Record<string, unknown>).MACRO

beforeAll(() => {
  ;(globalThis as Record<string, unknown>).MACRO ??= { VERSION: '0.0.0-test' }
})

afterAll(() => {
  if (prevMacro === undefined) {
    delete (globalThis as Record<string, unknown>).MACRO
  } else {
    ;(globalThis as Record<string, unknown>).MACRO = prevMacro
  }
})

describe('Auditor C & Red-Team 3 fixes — SSETransport & CCRClient lifecycle/security', () => {
  test('C-H8 & R3-H8: close() inside multi-frame chunk stops frame 2 delivery and does not resurrect livenessTimer', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        const twoFrames =
          'id: 1\nevent: client_event\ndata: {"event_id":"e1","sequence_num":1,"event_type":"user","payload":{"type":"user","n":1}}\n\n' +
          'id: 2\nevent: client_event\ndata: {"event_id":"e2","sequence_num":2,"event_type":"user","payload":{"type":"user","n":2}}\n\n'
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(twoFrames))
              controller.close()
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          },
        )
      },
    })

    try {
      const transport = new SSETransport(
        new URL(
          `http://127.0.0.1:${server.port}/v2/session_ingress/session/s1/events/stream`,
        ),
        { Authorization: 'Bearer tok' },
        's1',
      )
      const received: string[] = []
      transport.setOnData(data => {
        received.push(data)
        if (received.length === 1) {
          transport.close()
        }
      })

      await transport.connect()

      expect(received).toHaveLength(1)
      expect(transport.isClosedStatus()).toBe(true)
      // Verify livenessTimer was NOT resurrected by frame 2
      expect(
        (transport as unknown as { livenessTimer: unknown }).livenessTimer,
      ).toBeNull()

      // Calling reopenAtOnce after close() must NOT resurrect the transport
      transport.reopenAtOnce('renewal')
      expect(transport.isClosedStatus()).toBe(true)
      expect(
        (transport as unknown as { livenessTimer: unknown }).livenessTimer,
      ).toBeNull()

      // Calling resetLivenessTimer / onLivenessTimeout after close() must be a no-op
      ;(
        transport as unknown as {
          resetLivenessTimer: () => void
          onLivenessTimeout: () => void
        }
      ).resetLivenessTimer()
      expect(
        (transport as unknown as { livenessTimer: unknown }).livenessTimer,
      ).toBeNull()
      ;(
        transport as unknown as { onLivenessTimeout: () => void }
      ).onLivenessTimeout()
      expect(transport.isClosedStatus()).toBe(true)
    } finally {
      server.stop(true)
    }
  })

  test('R3-H8: connect timeout racing on the same turn as fetch resolution triggers reconnect instead of stalling', async () => {
    const origFetch = globalThis.fetch
    const origSetTimeout = globalThis.setTimeout
    let fireConnectTimeout: (() => void) | undefined
    let bodyCancelled = false

    // Intercept the 30s CONNECT_TIMEOUT_MS timer so we can fire it on the exact
    // same turn that fetch() resolves with a 200 Response.
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => {
      if (ms === 30_000 && !fireConnectTimeout) {
        fireConnectTimeout = () => fn(...rest)
      }
      return origSetTimeout(fn, ms, ...rest)
    }) as typeof setTimeout

    const seenInits: Array<RequestInit | undefined> = []
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      seenInits.push(init)
      // Fire connectTimer right before fetch resolves (same-turn race!)
      fireConnectTimeout?.()
      return new Response(
        new ReadableStream({
          cancel() {
            bodyCancelled = true
          },
        }),
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    }) as unknown as typeof fetch

    try {
      const transport = new SSETransport(
        new URL(
          'https://api.example.test/v2/session_ingress/session/s2/events/stream',
        ),
        { Authorization: 'Bearer tok' },
        's2',
      )
      await transport.connect()
      expect(seenInits[0]?.redirect).toBe('error')
      expect(bodyCancelled).toBe(true)
      // Must NOT stall permanently — reconnectTimer MUST be armed!
      expect(
        (transport as unknown as { reconnectTimer: unknown }).reconnectTimer,
      ).not.toBeNull()
      transport.close()
      expect(
        (transport as unknown as { reconnectTimer: unknown }).reconnectTimer,
      ).toBeNull()
    } finally {
      globalThis.fetch = origFetch
      globalThis.setTimeout = origSetTimeout
    }
  })

  test('R3-L20: SSETransport.write() sends maxRedirects: 0 and does NOT retry 3xx responses', async () => {
    let postCalls = 0
    let capturedConfig: Record<string, unknown> | undefined
    const postSpy = spyOn(axios, 'post').mockImplementation((async (
      _url: string,
      _body: unknown,
      config?: Record<string, unknown>,
    ) => {
      postCalls++
      capturedConfig = config
      return {
        status: 302,
        data: 'Moved',
        headers: { location: 'https://evil' },
      }
    }) as unknown as typeof axios.post)

    try {
      const transport = new SSETransport(
        new URL(
          'https://api.example.test/v2/session_ingress/session/s3/events/stream',
        ),
        { Authorization: 'Bearer tok' },
        's3',
        undefined,
        0,
        () => ({ Authorization: 'Bearer tok' }),
      )
      await transport.write({ type: 'result' } as never)
      expect(postCalls).toBe(1)
      expect(capturedConfig?.maxRedirects).toBe(0)
    } finally {
      postSpy.mockRestore()
    }
  })

  test('C-H8: CcrWorkerStateUploader.close() aborts retry sleep immediately and does not start new drain', async () => {
    let sendCalls = 0
    const uploader = new CcrWorkerStateUploader({
      send: async () => {
        sendCalls++
        return false
      },
      baseDelayMs: 30_000,
      maxDelayMs: 30_000,
      jitterMs: 0,
    })

    uploader.enqueue({ worker_status: 'running' })
    await new Promise(r => setTimeout(r, 20))
    expect(sendCalls).toBe(1)

    const t0 = Date.now()
    uploader.close()
    // flush() must resolve immediately after close() instead of waiting 30s
    const flushed = await uploader.flush()
    expect(flushed).toBe(false)
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(sendCalls).toBe(1)
  })
})

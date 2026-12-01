import { afterEach, describe, expect, test } from 'bun:test'
import type { ChildProcess } from 'node:child_process'
import type { WSContext } from 'hono/ws'
import { RcsUpstreamClient } from '../rcs-upstream.js'
import { clients } from '../server/runtime-state.js'
import { cleanupAllClients } from '../server/start-server.js'
import type { ClientState } from '../server/types.js'

const origFetch = globalThis.fetch
const origWebSocket = globalThis.WebSocket

afterEach(() => {
  globalThis.fetch = origFetch
  globalThis.WebSocket = origWebSocket
  clients.clear()
})

describe('acp-link E5 lifecycle hardening', () => {
  test('cleanupAllClients cancels pending permissions, kills live child processes, and clears clients', () => {
    const outcomes: unknown[] = []
    const killedSignals: Array<string | number | undefined> = []
    let timerFired = false

    const fakeProcObj = {
      killed: false,
      exitCode: null as number | null,
      kill(sig?: string | number) {
        killedSignals.push(sig)
        fakeProcObj.killed = true
        return true
      },
    }
    const fakeProcess = fakeProcObj as unknown as ChildProcess

    const timeout = setTimeout(() => {
      timerFired = true
    }, 60_000)

    const ws = {} as WSContext
    const state: ClientState = {
      process: fakeProcess,
      connection: null,
      sessionId: 'sess-1',
      pendingPermissions: new Map([
        [
          'perm-1',
          {
            sessionId: 'sess-1',
            resolve: outcome => outcomes.push(outcome),
            timeout,
          },
        ],
      ]),
      agentCapabilities: null,
      promptCapabilities: null,
      modelState: null,
      isAlive: true,
      protocolMode: 'jsonrpc',
      connectingPromise: null,
      inFlightPromptSessions: new Map([['req-1', 'sess-1']]),
      clientInfo: { name: 'test', version: '1.0.0' },
      clientCapabilities: {},
      lastInitResult: null,
      protocolVersion: null,
      agentInfo: null,
    }

    clients.set(ws, state)
    cleanupAllClients()

    expect(outcomes).toEqual([{ outcome: 'cancelled' }])
    expect(killedSignals).toEqual(['SIGTERM'])
    expect(state.process).toBeNull()
    expect(state.pendingPermissions.size).toBe(0)
    expect(state.inFlightPromptSessions.size).toBe(0)
    expect(clients.size).toBe(0)
    expect(timerFired).toBe(false)
  })

  test('RcsUpstreamClient: aborts after REST register when closed during registerViaRest', async () => {
    let wsConstructed = 0
    let resolveRegister!: () => void

    globalThis.fetch = (async () => {
      await new Promise<void>(r => {
        resolveRegister = r
      })
      return new Response(
        JSON.stringify({
          environment_id: 'env-1',
          environment_secret: 'sec',
          status: 'active',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as unknown as typeof fetch

    globalThis.WebSocket = class MockWs {
      constructor() {
        wsConstructed++
      }
    } as unknown as typeof WebSocket

    const client = new RcsUpstreamClient({
      rcsUrl: 'http://127.0.0.1:9999',
      apiToken: 'tok',
      agentName: 'test-agent',
    })

    const connectPromise = client.connect()
    await new Promise(r => setTimeout(r, 10))
    await client.close()
    resolveRegister()
    await connectPromise

    expect(wsConstructed).toBe(0)
  })

  test('RcsUpstreamClient: rejects connect() on close before identified and closes WS on server error', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          environment_id: 'env-2',
          environment_secret: 'sec',
          status: 'active',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as unknown as typeof fetch

    // Case 1: server closes WS before sending 'identified'
    let closeCalls = 0
    class CloseEarlyWs {
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((e: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((e: { code: number; reason: string }) => void) | null = null
      constructor() {
        queueMicrotask(() => {
          this.onopen?.()
          this.onclose?.({ code: 1006, reason: 'dropped' })
        })
      }
      send() {}
      close() {
        closeCalls++
      }
    }
    globalThis.WebSocket = CloseEarlyWs as unknown as typeof WebSocket

    const c1 = new RcsUpstreamClient({
      rcsUrl: 'http://127.0.0.1:9999',
      apiToken: 'tok',
      agentName: 'agent-1',
    })
    await expect(c1.connect()).rejects.toThrow(
      'WebSocket closed before identified',
    )
    await c1.close()

    // Case 2: server sends { type: 'error' } — client closes WS and rejects connect()
    closeCalls = 0
    class ServerErrorWs {
      readyState = 1
      onopen: (() => void) | null = null
      onmessage: ((e: { data: string }) => void) | null = null
      onerror: (() => void) | null = null
      onclose: ((e: { code: number; reason: string }) => void) | null = null
      constructor() {
        queueMicrotask(() => {
          this.onopen?.()
          this.onmessage?.({
            data: JSON.stringify({ type: 'error', message: 'auth failed' }),
          })
        })
      }
      send() {}
      close() {
        closeCalls++
      }
    }
    globalThis.WebSocket = ServerErrorWs as unknown as typeof WebSocket

    const c2 = new RcsUpstreamClient({
      rcsUrl: 'http://127.0.0.1:9999',
      apiToken: 'tok',
      agentName: 'agent-2',
    })
    await expect(c2.connect()).rejects.toThrow('auth failed')
    expect(closeCalls).toBeGreaterThanOrEqual(1)
    await c2.close()
  })
})

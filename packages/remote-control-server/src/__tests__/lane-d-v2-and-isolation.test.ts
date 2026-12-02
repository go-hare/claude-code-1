import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { webCorsOptions } from '../auth/cors'
import { requireJsonContentType } from '../auth/middleware'
import { issueToken } from '../auth/token'
import { config } from '../config'
import v1Environments from '../routes/v1/environments'
import v1EnvironmentsWork from '../routes/v1/environments.work'
import v1SessionIngress from '../routes/v1/session-ingress'
import v1Sessions from '../routes/v1/sessions'
import v2ClientEvents from '../routes/v2/client-events'
import v2ClientEventsStream from '../routes/v2/client-events-stream'
import v2CodeSessions from '../routes/v2/code-sessions'
import v2Worker from '../routes/v2/worker'
import v2WorkerEvents from '../routes/v2/worker-events'
import v2WorkerEventsStream from '../routes/v2/worker-events-stream'
import webAuth from '../routes/web/auth'
import webSessions from '../routes/web/sessions'
import { archiveSession } from '../services/session'
import { publishSessionEvent } from '../services/transport'
import {
  ackWork,
  pollWork,
  reconnectWorkForEnvironment,
  stopWork,
} from '../services/work-dispatch'
import { storeCreateUser, storeReset } from '../store'
import { getAllEventBuses, removeEventBus } from '../transport/event-bus'
import {
  closeAllConnections,
  handleWebSocketClose,
  handleWebSocketMessage,
  handleWebSocketOpen,
} from '../transport/ws-handler'

const TEST_API_KEY = 'lane-d-test-api-key'

function buildFullRcsApp(): Hono {
  const app = new Hono()
  app.use('/web/*', cors(webCorsOptions))
  app.use('/web/*', requireJsonContentType)
  app.route('/v1/environments', v1Environments)
  app.route('/v1/environments', v1EnvironmentsWork)
  app.route('/v1/sessions', v1Sessions)
  app.route('/v1/session_ingress', v1SessionIngress)
  app.route('/v2/session_ingress', v1SessionIngress)
  app.route('/v1/code/sessions', v2CodeSessions)
  app.route('/v1/code/sessions', v2ClientEventsStream)
  app.route('/v1/code/sessions', v2ClientEvents)
  app.route('/v1/code/sessions', v2Worker)
  app.route('/v1/code/sessions', v2WorkerEventsStream)
  app.route('/v1/code/sessions', v2WorkerEvents)
  app.route('/web', webAuth)
  app.route('/web', webSessions)
  return app
}

async function readSseTextUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 2000,
): Promise<string> {
  const decoder = new TextDecoder()
  let acc = ''
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline && !predicate(acc)) {
    const { done, value } = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>(resolve =>
        setTimeout(() => resolve({ done: true, value: undefined }), 250),
      ),
    ])
    if (done) break
    if (value) acc += decoder.decode(value, { stream: true })
  }
  return acc
}

describe('Lane D: CCR v2 client routes, tenant isolation, work dedup, and WS lifecycle', () => {
  const prevApiKeys = process.env.RCS_API_KEYS
  const prevKeepalive = config.wsKeepaliveInterval
  let app: Hono

  beforeEach(() => {
    process.env.RCS_API_KEYS = TEST_API_KEY
    ;(config as { apiKeys: string[] }).apiKeys = [TEST_API_KEY]
    ;(config as { wsKeepaliveInterval: number }).wsKeepaliveInterval = 20
    storeReset()
    for (const id of [...getAllEventBuses().keys()]) {
      removeEventBus(id)
    }
    closeAllConnections()
    app = buildFullRcsApp()
  })

  afterEach(() => {
    closeAllConnections()
    ;(config as { wsKeepaliveInterval: number }).wsKeepaliveInterval =
      prevKeepalive
    if (prevApiKeys === undefined) delete process.env.RCS_API_KEYS
    else process.env.RCS_API_KEYS = prevApiKeys
  })

  test('P1-20: CCR v2 client stream, POST events, worker/register with worker_jwt, replay cursor, and control_only=1', async () => {
    const createRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'V2 Session' }),
    })
    expect(createRes.status).toBe(200)
    const {
      session: { id: sessionId },
    } = (await createRes.json()) as { session: { id: string } }

    const bridgeRes = await app.request(
      `/v1/code/sessions/${sessionId}/bridge`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    )
    expect(bridgeRes.status).toBe(200)
    const { worker_jwt } = (await bridgeRes.json()) as { worker_jwt: string }

    const regRes = await app.request(
      `/v1/code/sessions/${sessionId}/worker/register`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${worker_jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      },
    )
    expect(regRes.status).toBe(200)
    const regBody = (await regRes.json()) as { worker_epoch: number }
    expect(regBody.worker_epoch).toBe(2)

    const clientPostRes = await app.request(
      `/v1/code/sessions/${sessionId}/events`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          session_id: sessionId,
          events: [
            {
              payload: {
                type: 'control_request',
                request_id: 'req-echo-1',
                request: { subtype: 'interrupt' },
                uuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              },
              signature: 'sig-stub',
            },
            {
              type: 'user',
              uuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
              message: { role: 'user', content: 'hello v2' },
            },
          ],
        }),
      },
    )
    expect(clientPostRes.status).toBe(200)
    const postJson = (await clientPostRes.json()) as {
      status: string
      sequence_num: number
      results: Array<{ event_id: string; sequence_num: number }>
    }
    expect(postJson.status).toBe('ok')
    expect(postJson.sequence_num).toBe(2)
    expect(postJson.results).toHaveLength(2)

    const workerPostRes = await app.request(
      `/v1/code/sessions/${sessionId}/worker/events`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${worker_jwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          events: [
            {
              type: 'assistant',
              uuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'reply from worker' }],
              },
            },
          ],
        }),
      },
    )
    expect(workerPostRes.status).toBe(200)

    const streamRes = await app.request(
      `/v1/code/sessions/${sessionId}/events/stream`,
      {
        headers: { Authorization: `Bearer ${TEST_API_KEY}` },
      },
    )
    expect(streamRes.status).toBe(200)
    const reader1 = streamRes.body!.getReader()
    const chunk1 = await readSseTextUntil(reader1, s =>
      s.includes('session_update'),
    )
    await reader1.cancel()

    expect(chunk1).toContain('id: 1\nevent: client_event')
    expect(chunk1).toContain('"request_id":"req-echo-1"')
    expect(chunk1).toContain('"uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"')
    expect(chunk1).toContain('"source":"client"')
    expect(chunk1).toContain('id: 3\nevent: client_event')
    expect(chunk1).toContain('"source":"worker"')
    expect(chunk1).toContain('event: session_update')
    expect(chunk1).toContain('"connection_status":"connected"')

    const resumeRes = await app.request(
      `/v1/code/sessions/${sessionId}/events/stream?from_sequence_num=2`,
      {
        headers: { Authorization: `Bearer ${TEST_API_KEY}` },
      },
    )
    const reader2 = resumeRes.body!.getReader()
    const chunk2 = await readSseTextUntil(reader2, s =>
      s.includes(': keepalive'),
    )
    await reader2.cancel()
    expect(chunk2).not.toContain('id: 1\n')
    expect(chunk2).not.toContain('id: 2\n')
    expect(chunk2).toContain('id: 3\nevent: client_event')

    const ctrlOnlyRes = await app.request(
      `/v1/code/sessions/${sessionId}/events/stream?control_only=1`,
      {
        headers: { Authorization: `Bearer ${TEST_API_KEY}` },
      },
    )
    const reader3 = ctrlOnlyRes.body!.getReader()
    const chunk3 = await readSseTextUntil(reader3, s =>
      s.includes(': keepalive'),
    )
    await reader3.cancel()
    expect(chunk3).toContain('id: 1\nevent: client_event')
    expect(chunk3).not.toContain('id: 2\n')
    expect(chunk3).not.toContain('id: 3\n')

    archiveSession(sessionId)
    const closedPostRes = await app.request(
      `/v1/code/sessions/${sessionId}/events`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${TEST_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ session_id: sessionId, events: [] }),
      },
    )
    expect(closedPostRes.status).toBe(409)
    const closedBody = (await closedPostRes.json()) as {
      error: { type: string }
    }
    expect(closedBody.error.type).toBe('session_not_active')
  })

  test('P1-18: enforces tenant isolation across POST /web/bind, ACP environment sessions, and /v1/code/sessions/:id/events', async () => {
    storeCreateUser('alice')
    storeCreateUser('bob')
    const aliceToken = issueToken('alice').token
    const bobToken = issueToken('bob').token

    const envAliceRes = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        'Content-Type': 'application/json',
        'X-Username': 'alice',
      },
      body: JSON.stringify({
        machine_name: 'alice-acp',
        metadata: { worker_type: 'acp' },
      }),
    })
    expect(envAliceRes.status).toBe(200)
    const envAlice = (await envAliceRes.json()) as {
      environment_id: string
      session_id: string
    }

    const cliAliceRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        'Content-Type': 'application/json',
        'X-Username': 'alice',
      },
      body: JSON.stringify({ title: 'Alice CLI' }),
    })
    const cliAlice = (await cliAliceRes.json()) as { id: string }

    const bobBindRes = await app.request('/web/bind', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bobToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sessionId: cliAlice.id }),
    })
    expect(bobBindRes.status).toBe(403)

    const bobListRes = await app.request('/web/sessions', {
      headers: { Authorization: `Bearer ${bobToken}` },
    })
    expect(await bobListRes.json()).toEqual([])

    const bobReadAcpRes = await app.request(
      `/web/sessions/${envAlice.session_id}`,
      {
        headers: { Authorization: `Bearer ${bobToken}` },
      },
    )
    expect(bobReadAcpRes.status).toBe(403)

    const aliceReadCliRes = await app.request(`/web/sessions/${cliAlice.id}`, {
      headers: { Authorization: `Bearer ${aliceToken}` },
    })
    expect(aliceReadCliRes.status).toBe(200)

    const aliceListRes = await app.request('/web/sessions', {
      headers: { Authorization: `Bearer ${aliceToken}` },
    })
    const aliceSessions = (await aliceListRes.json()) as Array<{ id: string }>
    expect(aliceSessions.map(s => s.id).sort()).toEqual(
      [cliAlice.id, envAlice.session_id].sort(),
    )
  })

  test('P1-19: reconnectWorkForEnvironment skips sessions with pending/dispatched/acked work items and re-queues completed ones', async () => {
    const envRes = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ machine_name: 'worker-box' }),
    })
    const { environment_id: envId } = (await envRes.json()) as {
      environment_id: string
    }

    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ environment_id: envId, title: 'Job 1' }),
    })
    expect(sessRes.status).toBe(200)

    expect(await reconnectWorkForEnvironment(envId)).toEqual([])

    const polled = await pollWork(envId, 0.05)
    expect(polled).not.toBeNull()
    expect(await reconnectWorkForEnvironment(envId)).toEqual([])

    ackWork(polled!.id)
    expect(await reconnectWorkForEnvironment(envId)).toEqual([])

    stopWork(polled!.id)
    const requeued = await reconnectWorkForEnvironment(envId)
    expect(requeued).toHaveLength(1)
  })

  test('P1-19: stale WebSocket close preserves replacement subscription and active traffic updates lastClientActivity', async () => {
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${TEST_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: 'WS Session' }),
    })
    const { id: sessionId } = (await sessRes.json()) as { id: string }

    const ws1Frames: string[] = []
    const ws2Frames: string[] = []
    let ws2ClosedReason: string | undefined
    const makeWs = (
      sink: string[],
      onClose?: (code?: number, reason?: string) => void,
    ) => ({
      readyState: 1,
      send(frame: string) {
        sink.push(frame)
      },
      close(code?: number, reason?: string) {
        onClose?.(code, reason)
      },
    })

    ;(config as { wsKeepaliveInterval: number }).wsKeepaliveInterval = 0.02
    const ws1 = makeWs(ws1Frames)
    const ws2 = makeWs(ws2Frames, (_c, reason) => {
      ws2ClosedReason = reason
    })

    handleWebSocketOpen(ws1 as never, sessionId)
    handleWebSocketOpen(ws2 as never, sessionId)

    handleWebSocketClose(ws1 as never, sessionId)
    publishSessionEvent(
      sessionId,
      'user_message',
      { content: 'after-stale-close' },
      'outbound',
    )
    expect(ws2Frames.some(f => f.includes('after-stale-close'))).toBe(true)

    for (let i = 0; i < 5; i++) {
      await new Promise(r => setTimeout(r, 20))
      handleWebSocketMessage(ws2 as never, sessionId, '{"type":"keep_alive"}\n')
    }
    expect(ws2ClosedReason).toBeUndefined()

    await new Promise(r => setTimeout(r, 95))
    expect(ws2ClosedReason).toBe('client inactive')
  })
})

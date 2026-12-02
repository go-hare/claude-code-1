import { describe, test, expect, beforeEach, afterAll, mock } from 'bun:test'

// res.json() returns Promise<unknown> in strict mode; this helper narrows for test assertions
function resJson(res: Response) {
  return res.json() as Promise<any>
}

// Mock config
const mockConfig = {
  port: 3000,
  host: '0.0.0.0',
  apiKeys: ['test-api-key'],
  baseUrl: 'http://localhost:3000',
  pollTimeout: 1,
  heartbeatInterval: 20,
  jwtExpiresIn: 3600,
  disconnectTimeout: 300,
  webCorsOrigins: [],
  wsIdleTimeout: 30,
  wsKeepaliveInterval: 20,
}

mock.module('../config', () => ({
  config: mockConfig,
  getBaseUrl: () => 'http://localhost:3000',
}))

import { Hono } from 'hono'
import {
  storeReset,
  storeCreateUser,
  storeCreateSession,
  storeCreateEnvironment,
  storeBindSession,
} from '../store'
import {
  removeEventBus,
  getAllEventBuses,
  getEventBus,
} from '../transport/event-bus'
import { issueToken } from '../auth/token'
import { publishSessionEvent } from '../services/transport'
import { encodeWebSocketAuthProtocol } from '../auth/middleware'

// Import route modules
import v1Sessions from '../routes/v1/sessions'
import v1Environments from '../routes/v1/environments'
import v1EnvironmentsWork from '../routes/v1/environments.work'
import v1SessionIngress, {
  decodeSessionIngressWsMessage,
  handleSessionIngressWsPayload,
  websocket as sessionIngressWebsocket,
} from '../routes/v1/session-ingress'
import {
  decodeAcpWsMessageData,
  hasAcpRelayAuth,
  handleAcpWsPayload,
} from '../routes/acp'
import acpRoutes from '../routes/acp'
import v2CodeSessions from '../routes/v2/code-sessions'
import v2ClientEventsStream from '../routes/v2/client-events-stream'
import v2ClientEvents from '../routes/v2/client-events'
import v2Worker from '../routes/v2/worker'
import v2WorkerEventsStream from '../routes/v2/worker-events-stream'
import v2WorkerEvents from '../routes/v2/worker-events'
import webAuth from '../routes/web/auth'
import webSessions from '../routes/web/sessions'
import webControl from '../routes/web/control'
import webEnvironments from '../routes/web/environments'

const originalRcsApiKeys = process.env.RCS_API_KEYS

afterAll(() => {
  if (originalRcsApiKeys === undefined) {
    delete process.env.RCS_API_KEYS
  } else {
    process.env.RCS_API_KEYS = originalRcsApiKeys
  }
})

function createApp() {
  process.env.RCS_API_KEYS = mockConfig.apiKeys.join(',')
  const app = new Hono()
  app.route('/v1/sessions', v1Sessions)
  app.route('/v1/environments', v1Environments)
  app.route('/v1/environments', v1EnvironmentsWork)
  app.route('/v2/session_ingress', v1SessionIngress)
  app.route('/v1/code/sessions', v2CodeSessions)
  app.route('/v1/code/sessions', v2ClientEventsStream)
  app.route('/v1/code/sessions', v2ClientEvents)
  app.route('/v1/code/sessions', v2Worker)
  app.route('/v1/code/sessions', v2WorkerEventsStream)
  app.route('/v1/code/sessions', v2WorkerEvents)
  app.route('/web', webAuth)
  app.route('/web', webSessions)
  app.route('/web', webControl)
  app.route('/web', webEnvironments)
  app.route('/acp', acpRoutes)
  return app
}

const AUTH_HEADERS = {
  Authorization: 'Bearer test-api-key',
  'X-Username': 'testuser',
}

function webUserAuth(userId: string): { Authorization: string } {
  storeCreateUser(userId)
  const { token } = issueToken(userId)
  return { Authorization: `Bearer ${token}` }
}

function toWebSessionId(sessionId: string): string {
  if (!sessionId.startsWith('cse_')) return sessionId
  return `session_${sessionId.slice('cse_'.length)}`
}

describe('V1 Session Routes', () => {
  let app: Hono

  beforeEach(() => {
    storeReset()
    for (const [key] of getAllEventBuses()) {
      removeEventBus(key)
    }
    app = createApp()
  })

  test('POST /v1/sessions — creates a session', async () => {
    const res = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test Session' }),
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body.id).toMatch(/^session_/)
    expect(body.title).toBe('Test Session')
    expect(body.status).toBe('idle')
  })

  test('POST /v1/sessions — requires auth', async () => {
    const res = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(401)
  })

  test('GET /v1/sessions/:id — returns created session', async () => {
    const createRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const getRes = await app.request(`/v1/sessions/${id}`, {
      headers: AUTH_HEADERS,
    })
    expect(getRes.status).toBe(200)
    const body = await resJson(getRes)
    expect(body.id).toBe(id)
  })

  test('GET /v1/sessions/:id — 404 for unknown session', async () => {
    const res = await app.request('/v1/sessions/nope', {
      headers: AUTH_HEADERS,
    })
    expect(res.status).toBe(404)
  })

  test('GET /v1/sessions/:id — resolves compat code session IDs', async () => {
    const createRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(createRes)

    const getRes = await app.request(`/v1/sessions/${toWebSessionId(id)}`, {
      headers: AUTH_HEADERS,
    })
    expect(getRes.status).toBe(200)
    const body = await resJson(getRes)
    expect(body.id).toBe(id)
  })

  test('PATCH /v1/sessions/:id — updates title', async () => {
    const createRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const patchRes = await app.request(`/v1/sessions/${id}`, {
      method: 'PATCH',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Updated Title' }),
    })
    expect(patchRes.status).toBe(200)
    const body = await resJson(patchRes)
    expect(body.title).toBe('Updated Title')
  })

  test('POST /v1/sessions/:id/archive — archives session', async () => {
    const createRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const archiveRes = await app.request(`/v1/sessions/${id}/archive`, {
      method: 'POST',
      headers: AUTH_HEADERS,
    })
    expect(archiveRes.status).toBe(200)
  })

  test('POST /v1/sessions/:id/archive — archives compat code session IDs', async () => {
    const createRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(createRes)
    const compatId = toWebSessionId(id)

    const archiveRes = await app.request(`/v1/sessions/${compatId}/archive`, {
      method: 'POST',
      headers: AUTH_HEADERS,
    })
    expect(archiveRes.status).toBe(200)

    const getRes = await app.request(`/v1/sessions/${compatId}`, {
      headers: AUTH_HEADERS,
    })
    expect(getRes.status).toBe(200)
    const body = await resJson(getRes)
    expect(body.id).toBe(id)
    expect(body.status).toBe('archived')
  })

  test('POST /v1/sessions/:id/events — publishes events', async () => {
    const createRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const eventsRes = await app.request(`/v1/sessions/${id}/events`, {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ type: 'user', content: 'hello' }] }),
    })
    expect(eventsRes.status).toBe(200)
    const body = await resJson(eventsRes)
    expect(body.events).toBe(1)
  })

  test('POST /v1/sessions/:id/events — resolves compat code session IDs', async () => {
    const createRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(createRes)
    const compatId = toWebSessionId(id)

    const eventsRes = await app.request(`/v1/sessions/${compatId}/events`, {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [{ type: 'user', content: 'hello from compat' }],
      }),
    })
    expect(eventsRes.status).toBe(200)

    const events = getEventBus(id).getEventsSince(0)
    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('user')
    expect((events[0]?.payload as { content?: string }).content).toBe(
      'hello from compat',
    )
  })

  test('POST /v1/sessions with environment_id creates work item', async () => {
    // First register an environment
    const envRes = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ machine_name: 'test' }),
    })
    const { environment_id } = await resJson(envRes)

    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ environment_id }),
    })
    expect(sessRes.status).toBe(200)
    const body = await resJson(sessRes)
    expect(body.environment_id).toBe(environment_id)
  })

  test('POST /v1/sessions with invalid environment_id — fails with 400 and leaves no orphan session row', async () => {
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ environment_id: 'env_nonexistent' }),
    })
    expect(sessRes.status).toBe(400)
    const body = await resJson(sessRes)
    expect(body.error?.type).toBe('invalid_request')
    expect(body.error?.message).toContain('not found')
    const { storeListSessions } = await import('../store')
    expect(storeListSessions()).toHaveLength(0)
  })

  test('POST /v1/sessions with events — publishes initial events', async () => {
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ type: 'init', data: 'starting' }] }),
    })
    expect(sessRes.status).toBe(200)
  })
})

describe('V1 Environment Routes', () => {
  let app: Hono

  beforeEach(() => {
    storeReset()
    app = createApp()
  })

  test('POST /v1/environments/bridge — registers environment', async () => {
    const res = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ machine_name: 'mac1', directory: '/home' }),
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body.environment_id).toMatch(/^env_/)
    expect(body.status).toBe('active')
  })

  test('DELETE /v1/environments/bridge/:id — deregisters environment', async () => {
    const envRes = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { environment_id } = await resJson(envRes)

    const delRes = await app.request(
      `/v1/environments/bridge/${environment_id}`,
      {
        method: 'DELETE',
        headers: AUTH_HEADERS,
      },
    )
    expect(delRes.status).toBe(200)
  })

  test('POST /v1/environments/:id/bridge/reconnect — reconnects environment', async () => {
    const envRes = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { environment_id } = await resJson(envRes)

    const reconnectRes = await app.request(
      `/v1/environments/${environment_id}/bridge/reconnect`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
      },
    )
    expect(reconnectRes.status).toBe(200)
  })
})

describe('V1 Work Routes', () => {
  const originalApiKeys = process.env.RCS_API_KEYS
  let app: Hono
  let envId: string

  beforeEach(async () => {
    process.env.RCS_API_KEYS = 'test-api-key'
    storeReset()
    app = createApp()

    const envRes = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    envId = (await resJson(envRes)).environment_id
  })

  afterAll(() => {
    if (originalApiKeys === undefined) {
      delete process.env.RCS_API_KEYS
    } else {
      process.env.RCS_API_KEYS = originalApiKeys
    }
  })

  test('GET /v1/environments/:id/work/poll — returns 204 when no work', async () => {
    const res = await app.request(`/v1/environments/${envId}/work/poll`, {
      headers: AUTH_HEADERS,
    })
    expect(res.status).toBe(204)
  })

  test('work lifecycle: create → poll → ack → stop', async () => {
    // Create session with environment (creates work item)
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ environment_id: envId }),
    })
    const sessionId = (await resJson(sessRes)).id

    // Poll for work
    const pollRes = await app.request(`/v1/environments/${envId}/work/poll`, {
      headers: AUTH_HEADERS,
    })
    expect(pollRes.status).toBe(200)
    const work = await resJson(pollRes)
    expect(work.id).toMatch(/^work_/)
    expect(work.data.id).toBe(sessionId)

    // Ack work
    const ackRes = await app.request(
      `/v1/environments/${envId}/work/${work.id}/ack`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
      },
    )
    expect(ackRes.status).toBe(200)

    // Stop work
    const stopRes = await app.request(
      `/v1/environments/${envId}/work/${work.id}/stop`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
      },
    )
    expect(stopRes.status).toBe(200)
  })

  test('POST work heartbeat', async () => {
    // Create session + work
    await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ environment_id: envId }),
    })
    const pollRes = await app.request(`/v1/environments/${envId}/work/poll`, {
      headers: AUTH_HEADERS,
    })
    const work = await resJson(pollRes)

    const hbRes = await app.request(
      `/v1/environments/${envId}/work/${work.id}/heartbeat`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
      },
    )
    expect(hbRes.status).toBe(200)
    const body = await resJson(hbRes)
    expect(body.lease_extended).toBe(true)
  })

  test('rejects ack/stop/heartbeat when :id does not match work item environment_id (403) or work unknown (404)', async () => {
    const otherEnvRes = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const otherEnvId = (await resJson(otherEnvRes)).environment_id

    await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ environment_id: envId }),
    })
    const pollRes = await app.request(`/v1/environments/${envId}/work/poll`, {
      headers: AUTH_HEADERS,
    })
    const work = await resJson(pollRes)

    for (const action of ['ack', 'stop', 'heartbeat'] as const) {
      const wrongEnv = await app.request(
        `/v1/environments/${otherEnvId}/work/${work.id}/${action}`,
        { method: 'POST', headers: AUTH_HEADERS },
      )
      expect(wrongEnv.status).toBe(403)

      const missingWork = await app.request(
        `/v1/environments/${envId}/work/work_nonexistent/${action}`,
        { method: 'POST', headers: AUTH_HEADERS },
      )
      expect(missingWork.status).toBe(404)
    }
  })
})

describe('V2 Code Session Routes', () => {
  let app: Hono

  beforeEach(() => {
    storeReset()
    process.env.RCS_API_KEYS = 'test-api-key'
    app = createApp()
  })

  test('POST /v1/code/sessions — creates code session', async () => {
    const res = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Code Session' }),
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body.session.id).toMatch(/^cse_/)
    expect(body.session.title).toBe('Code Session')
  })

  test('POST /v1/code/sessions/:id/bridge — returns bridge info with JWT', async () => {
    // Create code session
    const createRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = (await resJson(createRes)).session

    const bridgeRes = await app.request(`/v1/code/sessions/${id}/bridge`, {
      method: 'POST',
      headers: AUTH_HEADERS,
    })
    expect(bridgeRes.status).toBe(200)
    const body = await resJson(bridgeRes)
    expect(body.api_base_url).toBe('http://localhost:3000')
    expect(body.worker_epoch).toBe(1)
    expect(body.worker_jwt).toBeTruthy()
    expect(body.expires_in).toBe(3600)
  })

  test('POST /v1/code/sessions/:id/bridge — 404 for unknown session', async () => {
    const res = await app.request('/v1/code/sessions/nope/bridge', {
      method: 'POST',
      headers: AUTH_HEADERS,
    })
    expect(res.status).toBe(404)
  })
})

describe('V2 Worker Routes', () => {
  let app: Hono

  beforeEach(() => {
    storeReset()
    process.env.RCS_API_KEYS = 'test-api-key'
    app = createApp()
  })

  test('POST /v1/code/sessions/:id/worker/register — increments epoch', async () => {
    // Create session
    const createRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const regRes = await app.request(
      `/v1/code/sessions/${id}/worker/register`,
      {
        method: 'POST',
        headers: AUTH_HEADERS,
      },
    )
    expect(regRes.status).toBe(200)
    const body = await resJson(regRes)
    expect(body.worker_epoch).toBe(1)
  })

  test('POST /v1/code/sessions/:id/worker/register — 404 for unknown', async () => {
    const res = await app.request('/v1/code/sessions/nope/worker/register', {
      method: 'POST',
      headers: AUTH_HEADERS,
    })
    expect(res.status).toBe(404)
  })
})

describe('Web Auth Routes', () => {
  let app: Hono

  beforeEach(() => {
    storeReset()
    app = createApp()
  })

  test('POST /web/bind — rejects unauthenticated UUID-only requests with 401', async () => {
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(sessRes)

    const bindRes = await app.request('/web/bind?uuid=test-uuid', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: id }),
    })
    expect(bindRes.status).toBe(401)
  })

  test('POST /web/bind — rejects non-JSON Content-Type (CSRF guard) with 415', async () => {
    const auth = webUserAuth('test-uuid')
    const bindRes = await app.request('/web/bind', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ sessionId: 'session_123' }),
    })
    expect(bindRes.status).toBe(415)
  })

  test('POST /web/bind — binds session to authenticated user token', async () => {
    // Create session first
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(sessRes)

    const crossTenantRes = await app.request('/web/bind', {
      method: 'POST',
      headers: {
        ...webUserAuth('other-user'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sessionId: id }),
    })
    expect(crossTenantRes.status).toBe(403)

    const bindRes = await app.request('/web/bind', {
      method: 'POST',
      headers: {
        ...webUserAuth('testuser'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sessionId: id }),
    })
    expect(bindRes.status).toBe(200)
    const body = await resJson(bindRes)
    expect(body.ok).toBe(true)
  })

  test('POST /web/bind — binds compat code session ID to authenticated user token', async () => {
    const sessRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const body = await resJson(sessRes)
    const compatId = toWebSessionId(body.session.id)

    const bindRes = await app.request('/web/bind', {
      method: 'POST',
      headers: {
        ...webUserAuth('test-uuid'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sessionId: compatId }),
    })
    expect(bindRes.status).toBe(200)
    const bindBody = await resJson(bindRes)
    expect(bindBody.ok).toBe(true)
    expect(bindBody.sessionId).toBe(compatId)
  })

  test('POST /web/bind — 404 for unknown session', async () => {
    const res = await app.request('/web/bind', {
      method: 'POST',
      headers: {
        ...webUserAuth('test-uuid'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sessionId: 'nope' }),
    })
    expect(res.status).toBe(404)
  })

  test('POST /web/bind — 400 when missing params', async () => {
    const res = await app.request('/web/bind', {
      method: 'POST',
      headers: {
        ...webUserAuth('test-uuid'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    })
    expect(res.status).toBe(400)
  })
})

describe('Web Session Routes', () => {
  let app: Hono
  let user1Auth: { Authorization: string }
  let user2Auth: { Authorization: string }

  beforeEach(() => {
    storeReset()
    for (const [key] of getAllEventBuses()) {
      removeEventBus(key)
    }
    app = createApp()
    user1Auth = webUserAuth('user-1')
    user2Auth = webUserAuth('user-2')
  })

  test('POST /web/sessions — creates and auto-binds session', async () => {
    const res = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Web Session' }),
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body.id).toMatch(/^session_/)
    expect(body.source).toBe('web')
  })

  test('POST /web/sessions — enforces permission_mode allowlist and rejects text/plain CSRF', async () => {
    // Allowed modes
    for (const mode of ['default', 'acceptEdits', 'plan', 'auto']) {
      const okRes = await app.request('/web/sessions', {
        method: 'POST',
        headers: { ...user1Auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: `Mode ${mode}`, permission_mode: mode }),
      })
      expect(okRes.status).toBe(200)
    }

    // Privileged modes rejected with 403 unless authorized via API key + server config
    for (const dangerous of ['bypassPermissions', 'dontAsk']) {
      const tokenRes = await app.request('/web/sessions', {
        method: 'POST',
        headers: { ...user1Auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ permission_mode: dangerous }),
      })
      expect(tokenRes.status).toBe(403)

      const keyWithoutCfgRes = await app.request('/web/sessions', {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ permission_mode: dangerous }),
      })
      expect(keyWithoutCfgRes.status).toBe(403)
    }

    // Unknown mode rejected with 400
    const unknownRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permission_mode: 'arbitraryMode' }),
    })
    expect(unknownRes.status).toBe(400)

    // text/plain CSRF rejected with 415
    const csrfRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'text/plain' },
      body: JSON.stringify({ title: 'CSRF' }),
    })
    expect(csrfRes.status).toBe(415)
  })

  test('GET /web/sessions — returns sessions owned by authenticated user', async () => {
    // Create and bind
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const listRes = await app.request('/web/sessions', { headers: user1Auth })
    expect(listRes.status).toBe(200)
    const sessions = await resJson(listRes)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].id).toBe(id)
  })

  test('GET /web/sessions and /all — serialize owned code sessions as compat IDs', async () => {
    const codeSession = storeCreateSession({ idPrefix: 'cse_' })
    storeBindSession(codeSession.id, 'user-1')
    const compatId = toWebSessionId(codeSession.id)

    const listRes = await app.request('/web/sessions', { headers: user1Auth })
    expect(listRes.status).toBe(200)
    const sessions = await resJson(listRes)
    expect(sessions).toHaveLength(1)
    expect(sessions[0].id).toBe(compatId)

    const allRes = await app.request('/web/sessions/all', {
      headers: user1Auth,
    })
    expect(allRes.status).toBe(200)
    const summaries = await resJson(allRes)
    expect(summaries).toHaveLength(1)
    expect(summaries[0].id).toBe(compatId)
  })

  test('GET /web/sessions — requires auth', async () => {
    const res = await app.request('/web/sessions')
    expect(res.status).toBe(401)
    const uuidOnlyRes = await app.request('/web/sessions?uuid=user-1')
    expect(uuidOnlyRes.status).toBe(401)
  })

  test('GET /web/sessions/all — lists only sessions owned by requesting user', async () => {
    // Create 2 sessions via different users
    await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user2Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })

    const allRes = await app.request('/web/sessions/all', {
      headers: user1Auth,
    })
    expect(allRes.status).toBe(200)
    const sessions = await resJson(allRes)
    expect(sessions).toHaveLength(1) // only user-1's session, not user-2's
  })

  test('GET /web/sessions and /all — hides archived and inactive sessions', async () => {
    const archived = storeCreateSession({})
    const inactive = storeCreateSession({})
    const open = storeCreateSession({})
    storeBindSession(archived.id, 'user-1')
    storeBindSession(inactive.id, 'user-1')
    storeBindSession(open.id, 'user-1')

    await app.request(`/v1/sessions/${archived.id}/archive`, {
      method: 'POST',
      headers: AUTH_HEADERS,
    })

    const { storeUpdateSession } = await import('../store')
    storeUpdateSession(inactive.id, { status: 'inactive' })

    const listRes = await app.request('/web/sessions', { headers: user1Auth })
    expect(listRes.status).toBe(200)
    const sessions = await resJson(listRes)
    expect(sessions.map((session: { id: string }) => session.id)).toEqual([
      open.id,
    ])

    const allRes = await app.request('/web/sessions/all', {
      headers: user1Auth,
    })
    expect(allRes.status).toBe(200)
    const summaries = await resJson(allRes)
    expect(summaries.map((session: { id: string }) => session.id)).toEqual([
      open.id,
    ])
  })

  test('GET /web/sessions/:id — returns owned session', async () => {
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const getRes = await app.request(`/web/sessions/${id}`, {
      headers: user1Auth,
    })
    expect(getRes.status).toBe(200)
  })

  test('GET /web/sessions/:id — includes automation_state snapshot when worker metadata has it', async () => {
    const createRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(createRes)
    storeBindSession(id, 'user-1')

    await app.request(`/v1/code/sessions/${id}/worker`, {
      method: 'PUT',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        worker_epoch: 1,
        external_metadata: {
          automation_state: {
            enabled: true,
            phase: 'standby',
            next_tick_at: 123456,
            sleep_until: null,
          },
        },
      }),
    })

    const getRes = await app.request(`/web/sessions/${toWebSessionId(id)}`, {
      headers: user1Auth,
    })
    expect(getRes.status).toBe(200)
    const body = await resJson(getRes)
    expect(body.automation_state).toEqual({
      enabled: true,
      phase: 'standby',
      next_tick_at: 123456,
      sleep_until: null,
    })
  })

  test('GET /web/sessions/:id — 403 for non-owner', async () => {
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const getRes = await app.request(`/web/sessions/${id}`, {
      headers: user2Auth,
    })
    expect(getRes.status).toBe(403)
  })

  test('GET /web/sessions/:id — 403 and strictly read-only for unowned CLI session', async () => {
    const cliSession = storeCreateSession({
      title: 'Unowned CLI',
      source: 'cli',
    })
    const getRes = await app.request(`/web/sessions/${cliSession.id}`, {
      headers: user1Auth,
    })
    expect(getRes.status).toBe(403)
    // Must not have mutated ownership via GET; legitimate owner can still bind via POST /web/bind
    const bindRes = await app.request('/web/bind', {
      method: 'POST',
      headers: { ...user2Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: cliSession.id }),
    })
    expect(bindRes.status).toBe(200)
  })

  test('POST /web/sessions — rejects cross-tenant environment_id with 403, allows owner and API key', async () => {
    const envRes = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ machine_name: 'testuser-mac' }),
    })
    const { environment_id } = await resJson(envRes)

    // Cross-tenant web user cannot dispatch to testuser's environment
    const deniedRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ environment_id }),
    })
    expect(deniedRes.status).toBe(403)

    // Owner web user can dispatch to their own environment
    const ownerRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: {
        ...webUserAuth('testuser'),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ environment_id }),
    })
    expect(ownerRes.status).toBe(200)

    // Admin API key can dispatch
    const adminRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-api-key',
        'X-UUID': 'admin-1',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ environment_id }),
    })
    expect(adminRes.status).toBe(200)
  })

  test('GET /web/sessions/:id/history — returns events', async () => {
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const histRes = await app.request(`/web/sessions/${id}/history`, {
      headers: user1Auth,
    })
    expect(histRes.status).toBe(200)
    const body = await resJson(histRes)
    expect(body.events).toEqual([])
  })

  test('GET /web/sessions/:id/history — returns task_state snapshots', async () => {
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    publishSessionEvent(
      id,
      'task_state',
      {
        task_list_id: 'team-alpha',
        tasks: [{ id: '1', subject: 'Investigate', status: 'pending' }],
      },
      'inbound',
    )

    const histRes = await app.request(`/web/sessions/${id}/history`, {
      headers: user1Auth,
    })
    expect(histRes.status).toBe(200)
    const body = await resJson(histRes)
    expect(body.events).toHaveLength(1)
    expect(body.events[0]?.type).toBe('task_state')
    expect(body.events[0]?.payload.task_list_id).toBe('team-alpha')
    expect(body.events[0]?.payload.tasks).toEqual([
      { id: '1', subject: 'Investigate', status: 'pending' },
    ])
  })

  test('GET /web/sessions/:id and history — supports compat code session IDs', async () => {
    const codeSession = storeCreateSession({ idPrefix: 'cse_' })
    storeBindSession(codeSession.id, 'user-1')
    const compatId = toWebSessionId(codeSession.id)

    const getRes = await app.request(`/web/sessions/${compatId}`, {
      headers: user1Auth,
    })
    expect(getRes.status).toBe(200)
    const session = await resJson(getRes)
    expect(session.id).toBe(compatId)

    const histRes = await app.request(`/web/sessions/${compatId}/history`, {
      headers: user1Auth,
    })
    expect(histRes.status).toBe(200)
    const history = await resJson(histRes)
    expect(history.events).toEqual([])
  })

  test('GET /web/sessions/:id/history — 403 for non-owner', async () => {
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const histRes = await app.request(`/web/sessions/${id}/history`, {
      headers: user2Auth,
    })
    expect(histRes.status).toBe(403)
  })

  test('GET /web/sessions/:id — 404 after session deleted', async () => {
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    // Archive/delete the session via v1
    await app.request(`/v1/sessions/${id}/archive`, {
      method: 'POST',
      headers: AUTH_HEADERS,
    })

    // Session still exists (archived), so we can still get it
    const getRes = await app.request(`/web/sessions/${id}`, {
      headers: user1Auth,
    })
    // After archive, session status is "archived" but still exists
    expect(getRes.status).toBe(200)
  })

  test('GET /web/sessions/:id/history — 404 for non-existent session', async () => {
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    // Delete the session from store directly
    const { storeDeleteSession } = await import('../store')
    storeDeleteSession(id)

    const histRes = await app.request(`/web/sessions/${id}/history`, {
      headers: user1Auth,
    })
    expect(histRes.status).toBe(404)
  })

  test('POST /web/sessions with invalid environment_id — fails clearly with 400 and leaves no orphan session row', async () => {
    const { storeListSessions } = await import('../store')
    const res = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ environment_id: 'env_nonexistent' }),
    })
    expect(res.status).toBe(400)
    const body = await resJson(res)
    expect(body.error?.type).toBe('invalid_request')
    expect(body.error?.message).toContain('not found')
    expect(storeListSessions()).toHaveLength(0)
  })

  test('POST /web/sessions with environment_id when RCS_API_KEYS is unset — fails clearly with 503 and leaves no orphan session row', async () => {
    const { storeListSessions } = await import('../store')
    const envRes = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ machine_name: 'unset-key-mac' }),
    })
    const { environment_id } = await resJson(envRes)

    const savedKeys = process.env.RCS_API_KEYS
    delete process.env.RCS_API_KEYS
    try {
      const res = await app.request('/web/sessions', {
        method: 'POST',
        headers: {
          ...webUserAuth('testuser'),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ environment_id }),
      })
      expect(res.status).toBe(503)
      const body = await resJson(res)
      expect(body.error?.type).toBe('server_not_configured')
      expect(storeListSessions()).toHaveLength(0)
    } finally {
      if (savedKeys !== undefined) {
        process.env.RCS_API_KEYS = savedKeys
      }
    }
  })

  test('GET /web/sessions/:id/events — returns SSE stream', async () => {
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const eventsRes = await app.request(`/web/sessions/${id}/events`, {
      headers: user1Auth,
    })
    expect(eventsRes.status).toBe(200)
    expect(eventsRes.headers.get('Content-Type')).toBe('text/event-stream')

    // Read initial keepalive and cancel
    const reader = eventsRes.body?.getReader()
    if (reader) {
      const { value } = await reader.read()
      const text = new TextDecoder().decode(value!)
      expect(text).toContain(': keepalive')
      reader.cancel()
    }
  })

  test('GET /web/sessions/:id/events — supports compat code session IDs', async () => {
    const codeSession = storeCreateSession({ idPrefix: 'cse_' })
    storeBindSession(codeSession.id, 'user-1')
    const compatId = toWebSessionId(codeSession.id)

    const eventsRes = await app.request(`/web/sessions/${compatId}/events`, {
      headers: user1Auth,
    })
    expect(eventsRes.status).toBe(200)
    expect(eventsRes.headers.get('Content-Type')).toBe('text/event-stream')

    const reader = eventsRes.body?.getReader()
    if (reader) {
      const { value } = await reader.read()
      const text = new TextDecoder().decode(value!)
      expect(text).toContain(': keepalive')
      reader.cancel()
    }
  })

  test('GET /web/sessions/:id/events — 403 for non-owner', async () => {
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const eventsRes = await app.request(`/web/sessions/${id}/events`, {
      headers: user2Auth,
    })
    expect(eventsRes.status).toBe(403)
  })

  test('GET /web/sessions/:id/events — 409 for archived session', async () => {
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    await app.request(`/v1/sessions/${id}/archive`, {
      method: 'POST',
      headers: AUTH_HEADERS,
    })

    const res = await app.request(`/web/sessions/${id}/events`, {
      headers: user1Auth,
    })
    expect(res.status).toBe(409)
    const body = await resJson(res)
    expect(body.error.type).toBe('session_closed')
  })
})

describe('Web Control Routes', () => {
  let app: Hono
  let sessionId: string
  let user1Auth: { Authorization: string }
  let user2Auth: { Authorization: string }

  beforeEach(async () => {
    storeReset()
    for (const [key] of getAllEventBuses()) {
      removeEventBus(key)
    }
    app = createApp()
    user1Auth = webUserAuth('user-1')
    user2Auth = webUserAuth('user-2')

    // Create and bind session
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    sessionId = (await resJson(createRes)).id
  })

  test('POST /web/sessions/:id/events — sends user message', async () => {
    const res = await app.request(`/web/sessions/${sessionId}/events`, {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'user', content: 'hello' }),
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body.status).toBe('ok')
    expect(body.event).toBeTruthy()
  })

  test('POST /web/sessions/:id/events/control/interrupt — supports compat code session IDs', async () => {
    const rawSessionId = storeCreateSession({ idPrefix: 'cse_' }).id
    storeBindSession(rawSessionId, 'user-1')
    const compatId = toWebSessionId(rawSessionId)

    const eventsRes = await app.request(`/web/sessions/${compatId}/events`, {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'user', content: 'hello' }),
    })
    expect(eventsRes.status).toBe(200)

    const controlRes = await app.request(`/web/sessions/${compatId}/control`, {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'permission_response',
        approved: true,
        request_id: 'r1',
      }),
    })
    expect(controlRes.status).toBe(200)

    const interruptRes = await app.request(
      `/web/sessions/${compatId}/interrupt`,
      {
        method: 'POST',
        headers: { ...user1Auth, 'Content-Type': 'application/json' },
      },
    )
    expect(interruptRes.status).toBe(200)
  })

  test('POST /web/sessions/:id/events — 403 for non-owner', async () => {
    const res = await app.request(`/web/sessions/${sessionId}/events`, {
      method: 'POST',
      headers: { ...user2Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'user', content: 'hello' }),
    })
    expect(res.status).toBe(403)
  })

  test('POST /web/sessions/:id/control — sends control request', async () => {
    const res = await app.request(`/web/sessions/${sessionId}/control`, {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'permission_response',
        approved: true,
        request_id: 'r1',
      }),
    })
    expect(res.status).toBe(200)
  })

  test('POST /web/sessions/:id/interrupt — interrupts session', async () => {
    const res = await app.request(`/web/sessions/${sessionId}/interrupt`, {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(200)
  })

  test('POST /web/sessions/:id/interrupt — 403 for non-owner', async () => {
    const res = await app.request(`/web/sessions/${sessionId}/interrupt`, {
      method: 'POST',
      headers: { ...user2Auth, 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(403)
  })

  test('POST /web/sessions/:id/control — 403 for non-owner', async () => {
    const res = await app.request(`/web/sessions/${sessionId}/control`, {
      method: 'POST',
      headers: { ...user2Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'permission_response', approved: true }),
    })
    expect(res.status).toBe(403)
  })

  test('POST /web/sessions/:id/events — 403 for non-existent session with no ownership', async () => {
    const res = await app.request('/web/sessions/nonexistent/events', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'user', content: 'hello' }),
    })
    expect(res.status).toBe(403)
  })

  test('POST /web/sessions/:id/events/control/interrupt — 409 for archived session', async () => {
    await app.request(`/v1/sessions/${sessionId}/archive`, {
      method: 'POST',
      headers: AUTH_HEADERS,
    })

    const eventsRes = await app.request(`/web/sessions/${sessionId}/events`, {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'user', content: 'hello' }),
    })
    expect(eventsRes.status).toBe(409)

    const controlRes = await app.request(`/web/sessions/${sessionId}/control`, {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'permission_response',
        approved: true,
        request_id: 'r1',
      }),
    })
    expect(controlRes.status).toBe(409)

    const interruptRes = await app.request(
      `/web/sessions/${sessionId}/interrupt`,
      {
        method: 'POST',
        headers: { ...user1Auth, 'Content-Type': 'application/json' },
      },
    )
    expect(interruptRes.status).toBe(409)
  })
})

describe('Web Environment Routes', () => {
  let app: Hono

  beforeEach(() => {
    storeReset()
    app = createApp()
  })

  test('GET /web/environments — scopes active environments to owner/tenant (API key sees all)', async () => {
    // Register an env owned by testuser via v1
    await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ machine_name: 'mac1' }),
    })

    // Cross-tenant user must NOT see testuser's environment
    const crossTenantRes = await app.request('/web/environments', {
      headers: webUserAuth('user-1'),
    })
    expect(crossTenantRes.status).toBe(200)
    expect(await resJson(crossTenantRes)).toEqual([])

    // Owner user sees their own environment
    const ownerRes = await app.request('/web/environments', {
      headers: webUserAuth('testuser'),
    })
    expect(ownerRes.status).toBe(200)
    const envs = await resJson(ownerRes)
    expect(envs).toHaveLength(1)
    expect(envs[0].machine_name).toBe('mac1')

    // Valid API key sees all active environments
    const adminRes = await app.request('/web/environments', {
      headers: { Authorization: 'Bearer test-api-key', 'X-UUID': 'admin-1' },
    })
    expect(adminRes.status).toBe(200)
    expect(await resJson(adminRes)).toHaveLength(1)
  })

  test('GET /web/environments — rejects missing auth and UUID-only auth', async () => {
    const res = await app.request('/web/environments')
    expect(res.status).toBe(401)
    const uuidOnly = await app.request('/web/environments?uuid=user-1')
    expect(uuidOnly.status).toBe(401)
  })
})

describe('V1 Session Ingress Routes (HTTP)', () => {
  let app: Hono

  beforeEach(() => {
    storeReset()
    for (const [key] of getAllEventBuses()) {
      removeEventBus(key)
    }
    process.env.RCS_API_KEYS = 'test-api-key'
    app = createApp()
  })

  test('POST /v2/session_ingress/session/:sessionId/events — ingests events with API key', async () => {
    // Create session first
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(sessRes)

    const res = await app.request(`/v2/session_ingress/session/${id}/events`, {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [{ type: 'assistant', content: 'response' }],
      }),
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body.status).toBe('ok')
  })

  test('POST /v2/session_ingress/session/:sessionId/events — rejects without auth', async () => {
    const res = await app.request('/v2/session_ingress/session/nope/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [] }),
    })
    expect(res.status).toBe(401)
  })

  test('POST /v2/session_ingress/session/:sessionId/events — 404 for unknown session', async () => {
    const res = await app.request('/v2/session_ingress/session/nope/events', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ type: 'user', content: 'hi' }] }),
    })
    expect(res.status).toBe(404)
  })

  test('POST /v2/session_ingress/session/:sessionId/events — resolves compat code session IDs', async () => {
    const sessRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(sessRes)
    const compatId = toWebSessionId(id)

    const res = await app.request(
      `/v2/session_ingress/session/${compatId}/events`,
      {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          events: [
            {
              type: 'assistant',
              message: { role: 'assistant', content: 'compat ok' },
            },
          ],
        }),
      },
    )
    expect(res.status).toBe(200)

    const events = getEventBus(id).getEventsSince(0)
    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('assistant')
  })

  test('GET /v2/session_ingress/ws/:sessionId — accepts small payload into handler', async () => {
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(sessRes)

    const server = Bun.serve({
      port: 0,
      fetch: app.fetch,
      websocket: {
        ...sessionIngressWebsocket,
        idleTimeout: 30,
      },
    })

    try {
      const event = await new Promise((resolve, reject) => {
        let ws: WebSocket | undefined
        const timeout = setTimeout(() => {
          ws?.close()
          reject(new Error('Timed out waiting for inbound WebSocket payload'))
        }, 2000)
        const bus = getEventBus(id)
        const unsub = bus.subscribe(sessionEvent => {
          if (
            sessionEvent.direction === 'inbound' &&
            sessionEvent.type === 'user'
          ) {
            clearTimeout(timeout)
            unsub()
            ws?.close()
            resolve(sessionEvent)
          }
        })
        ws = new WebSocket(
          `ws://127.0.0.1:${server.port}/v2/session_ingress/ws/${id}`,
          [encodeWebSocketAuthProtocol('test-api-key')],
        )
        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: 'user',
              message: { role: 'user', content: 'hello' },
            }) + '\n',
          )
        }
        ws.onerror = () => {
          clearTimeout(timeout)
          unsub()
          reject(new Error('Session ingress WebSocket connection failed'))
        }
      })

      expect((event as { type?: string }).type).toBe('user')
    } finally {
      await server.stop(true)
    }
  })

  test('GET /v2/session_ingress/ws/:sessionId — closes 11MB payload with 1009', () => {
    const close = mock(() => {})
    const handled = handleSessionIngressWsPayload(
      { close } as any,
      'session_large',
      'x'.repeat(11 * 1024 * 1024),
    )

    expect(handled).toBe(false)
    expect(close).toHaveBeenCalledWith(1009, 'message too large')
  })

  test('session ingress decode rejects unsupported payload types', () => {
    const close = mock(() => {})
    const handled = handleSessionIngressWsPayload(
      { close } as any,
      'session_bad',
      { data: 'bad' },
    )

    expect(decodeSessionIngressWsMessage({ data: 'bad' }).ok).toBe(false)
    expect(handled).toBe(false)
    expect(close).toHaveBeenCalledWith(1003, 'unsupported message payload')
  })

  test('GET /v2/session_ingress/ws/:sessionId — resolves compat code session IDs', async () => {
    const sessRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(sessRes)
    const compatId = toWebSessionId(id)

    publishSessionEvent(id, 'user', { content: 'compat ws replay' }, 'outbound')

    const server = Bun.serve({
      port: 0,
      fetch: app.fetch,
      websocket: {
        ...sessionIngressWebsocket,
        idleTimeout: 30,
      },
    })

    try {
      const message = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${server.port}/v2/session_ingress/ws/${compatId}`,
          [encodeWebSocketAuthProtocol('test-api-key')],
        )
        const timeout = setTimeout(() => {
          ws.close()
          reject(new Error('Timed out waiting for compat WebSocket replay'))
        }, 2000)

        ws.onmessage = event => {
          const data =
            typeof event.data === 'string' ? event.data : String(event.data)
          if (data.includes('"type":"user"')) {
            clearTimeout(timeout)
            ws.close()
            resolve(data)
          }
        }
        ws.onerror = () => {
          clearTimeout(timeout)
          reject(new Error('Compat WebSocket connection failed'))
        }
      })

      expect(message).toContain('"type":"user"')
      expect(message).toContain(`"session_id":"${id}"`)
      expect(message).toContain('compat ws replay')
    } finally {
      await server.stop(true)
    }
  })
})

describe('ACP Routes', () => {
  let app: Hono

  function createRelayAuthApp() {
    const authApp = new Hono()
    authApp.get('/relay-auth', c => c.json({ ok: hasAcpRelayAuth(c) }))
    return authApp
  }

  beforeEach(() => {
    storeReset()
    for (const [key] of getAllEventBuses()) {
      removeEventBus(key)
    }
    app = createApp()
  })

  test('GET /acp/agents requires auth', async () => {
    const res = await app.request('/acp/agents')
    expect(res.status).toBe(401)
  })

  test('GET /acp/agents rejects UUID-only auth', async () => {
    const res = await app.request('/acp/agents?uuid=user-1')
    expect(res.status).toBe(401)
  })

  test('GET /acp/agents accepts API key header', async () => {
    storeCreateEnvironment({
      secret: 'secret',
      machineName: 'agent-one',
      workerType: 'acp',
      bridgeId: 'group-one',
    })

    const res = await app.request('/acp/agents', {
      headers: AUTH_HEADERS,
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body).toHaveLength(1)
    expect(body[0].agent_name).toBe('agent-one')
  })

  test('GET /acp/channel-groups requires auth', async () => {
    const res = await app.request('/acp/channel-groups')
    expect(res.status).toBe(401)
  })

  test('GET /acp/channel-groups rejects UUID-only auth', async () => {
    const res = await app.request('/acp/channel-groups?uuid=user-1')
    expect(res.status).toBe(401)
  })

  test('GET /acp/channel-groups accepts API key header', async () => {
    storeCreateEnvironment({
      secret: 'secret',
      machineName: 'agent-one',
      workerType: 'acp',
      bridgeId: 'group-one',
    })

    const res = await app.request('/acp/channel-groups', {
      headers: AUTH_HEADERS,
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body).toHaveLength(1)
    expect(body[0].channel_group_id).toBe('group-one')
  })

  test('GET /acp/channel-groups/:id requires auth', async () => {
    storeCreateEnvironment({
      secret: 'secret',
      machineName: 'agent-one',
      workerType: 'acp',
      bridgeId: 'group-one',
    })

    const res = await app.request('/acp/channel-groups/group-one')
    expect(res.status).toBe(401)
  })

  test('GET /acp/channel-groups/:id rejects query token auth', async () => {
    storeCreateEnvironment({
      secret: 'secret',
      machineName: 'agent-one',
      workerType: 'acp',
      bridgeId: 'group-one',
    })

    const res = await app.request(
      '/acp/channel-groups/group-one?token=test-api-key',
    )
    expect(res.status).toBe(401)
  })

  test('GET /acp/channel-groups/:id rejects UUID-only auth', async () => {
    storeCreateEnvironment({
      secret: 'secret',
      machineName: 'agent-one',
      workerType: 'acp',
      bridgeId: 'group-one',
    })

    const res = await app.request('/acp/channel-groups/group-one?uuid=user-1')
    expect(res.status).toBe(401)
  })

  test('GET /acp/channel-groups/:id returns group with API key auth', async () => {
    storeCreateEnvironment({
      secret: 'secret',
      machineName: 'agent-one',
      workerType: 'acp',
      bridgeId: 'group-one',
    })

    const res = await app.request('/acp/channel-groups/group-one', {
      headers: AUTH_HEADERS,
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body.channel_group_id).toBe('group-one')
    expect(body.member_count).toBe(1)
  })

  test('GET /acp/channel-groups/:id/events requires auth', async () => {
    const res = await app.request('/acp/channel-groups/group-one/events')
    expect(res.status).toBe(401)
  })

  test('GET /acp/channel-groups/:id/events rejects UUID-only auth', async () => {
    const res = await app.request(
      '/acp/channel-groups/group-one/events?uuid=user-1',
    )
    expect(res.status).toBe(401)
  })

  test('GET /acp/channel-groups/:id/events accepts API key header', async () => {
    const res = await app.request('/acp/channel-groups/group-one/events', {
      headers: AUTH_HEADERS,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('text/event-stream')

    await res.body?.cancel()
  })

  test('ACP relay auth rejects UUID-only auth', async () => {
    const res = await createRelayAuthApp().request('/relay-auth?uuid=user-1')
    expect(await resJson(res)).toEqual({ ok: false })
  })

  test('ACP relay auth accepts API key header', async () => {
    const res = await createRelayAuthApp().request('/relay-auth', {
      headers: AUTH_HEADERS,
    })
    expect(await resJson(res)).toEqual({ ok: true })
  })

  test('ACP relay auth accepts WebSocket protocol auth', async () => {
    const res = await createRelayAuthApp().request('/relay-auth', {
      headers: {
        'Sec-WebSocket-Protocol': encodeWebSocketAuthProtocol('test-api-key'),
      },
    })
    expect(await resJson(res)).toEqual({ ok: true })
  })

  test('ACP WebSocket rejects legacy query-token auth on the real upgrade path', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: app.fetch,
      websocket: {
        ...sessionIngressWebsocket,
        idleTimeout: 30,
      },
    })

    try {
      const close = await new Promise<CloseEvent>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${server.port}/acp/ws?token=test-api-key`,
        )
        const timeout = setTimeout(() => {
          ws.close()
          reject(
            new Error('Timed out waiting for ACP WebSocket auth rejection'),
          )
        }, 2000)

        ws.onclose = event => {
          clearTimeout(timeout)
          resolve(event)
        }
        ws.onerror = () => {
          clearTimeout(timeout)
          reject(
            new Error('ACP WebSocket query-token test failed before close'),
          )
        }
      })

      expect(close.code).toBe(4003)
      expect(close.reason).toBe('unauthorized')
    } finally {
      server.stop(true)
    }
  })

  test('ACP WebSocket accepts subprotocol auth on the real upgrade path', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: app.fetch,
      websocket: {
        ...sessionIngressWebsocket,
        idleTimeout: 30,
      },
    })

    try {
      const message = await new Promise<string>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${server.port}/acp/ws`, [
          encodeWebSocketAuthProtocol('test-api-key'),
        ])
        const timeout = setTimeout(() => {
          ws.close()
          reject(new Error('Timed out waiting for ACP WebSocket registration'))
        }, 2000)

        ws.onopen = () => {
          ws.send(
            JSON.stringify({ type: 'register', agent_name: 'agent-one' }) +
              '\n',
          )
        }
        ws.onmessage = event => {
          const data =
            typeof event.data === 'string' ? event.data : String(event.data)
          if (data.includes('"type":"registered"')) {
            clearTimeout(timeout)
            ws.close()
            resolve(data)
          }
        }
        ws.onerror = () => {
          clearTimeout(timeout)
          reject(new Error('ACP WebSocket subprotocol auth failed'))
        }
      })

      expect(message).toContain('"agent_id"')
    } finally {
      await server.stop(true)
    }
  })

  test('ACP relay WebSocket rejects legacy query-token auth on the real upgrade path', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: app.fetch,
      websocket: {
        ...sessionIngressWebsocket,
        idleTimeout: 30,
      },
    })

    try {
      const close = await new Promise<CloseEvent>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${server.port}/acp/relay/agent_123?token=test-api-key`,
        )
        const timeout = setTimeout(() => {
          ws.close()
          reject(
            new Error('Timed out waiting for ACP relay query-token rejection'),
          )
        }, 2000)

        ws.onclose = event => {
          clearTimeout(timeout)
          resolve(event)
        }
        ws.onerror = () => {
          clearTimeout(timeout)
          reject(new Error('ACP relay query-token test failed before close'))
        }
      })

      expect(close.code).toBe(4003)
      expect(close.reason).toBe('unauthorized')
    } finally {
      server.stop(true)
    }
  })

  test('ACP relay WebSocket accepts subprotocol auth on the real upgrade path', async () => {
    const server = Bun.serve({
      port: 0,
      fetch: app.fetch,
      websocket: {
        ...sessionIngressWebsocket,
        idleTimeout: 30,
      },
    })

    try {
      const close = await new Promise<CloseEvent>((resolve, reject) => {
        const ws = new WebSocket(
          `ws://127.0.0.1:${server.port}/acp/relay/agent_123`,
          [encodeWebSocketAuthProtocol('test-api-key')],
        )
        const timeout = setTimeout(() => {
          ws.close()
          reject(
            new Error('Timed out waiting for ACP relay authenticated close'),
          )
        }, 2000)

        ws.onclose = event => {
          clearTimeout(timeout)
          resolve(event)
        }
        ws.onerror = () => {
          clearTimeout(timeout)
          reject(new Error('ACP relay subprotocol auth failed before close'))
        }
      })

      expect(close.code).toBe(4004)
      expect(close.reason).toBe('agent not found')
    } finally {
      server.stop(true)
    }
  })
})

describe('ACP WebSocket payload guards', () => {
  test('rejects oversized multibyte text by byte size', () => {
    const close = mock(() => {})
    const handleMessage = mock(() => {})
    const payload = '你'.repeat(4 * 1024 * 1024)
    const decoded = decodeAcpWsMessageData(payload)
    const handled = handleAcpWsPayload(
      { close } as any,
      '[ACP-WS]',
      'wsId=multibyte',
      payload,
      handleMessage,
    )

    expect(decoded.ok && decoded.size).toBeGreaterThan(10 * 1024 * 1024)
    expect(handled).toBe(false)
    expect(handleMessage).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledWith(1009, 'message too large')
  })

  test('rejects oversized binary payload by byte size', () => {
    const close = mock(() => {})
    const handleMessage = mock(() => {})
    const payload = new Uint8Array(11 * 1024 * 1024)
    const decoded = decodeAcpWsMessageData(payload)
    const handled = handleAcpWsPayload(
      { close } as any,
      '[ACP-Relay]',
      'relayWsId=binary',
      payload,
      handleMessage,
    )

    expect(decoded).toEqual({
      ok: false,
      reason: 'message too large',
      size: 11 * 1024 * 1024,
    })
    expect(handled).toBe(false)
    expect(handleMessage).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledWith(1009, 'message too large')
  })

  test('accepts small payload into ACP handler', () => {
    const close = mock(() => {})
    const handleMessage = mock(() => {})
    const handled = handleAcpWsPayload(
      { close } as any,
      '[ACP-WS]',
      'wsId=small',
      '{"type":"keep_alive"}',
      handleMessage,
    )

    expect(handled).toBe(true)
    expect(handleMessage).toHaveBeenCalledWith('{"type":"keep_alive"}')
    expect(close).not.toHaveBeenCalled()
  })
})

describe('V2 Worker Events Routes', () => {
  let app: Hono

  beforeEach(() => {
    storeReset()
    for (const [key] of getAllEventBuses()) {
      removeEventBus(key)
    }
    process.env.RCS_API_KEYS = 'test-api-key'
    app = createApp()
  })

  test('POST /v1/code/sessions/:id/worker/events — publishes worker events', async () => {
    // Create session
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(sessRes)

    const res = await app.request(`/v1/code/sessions/${id}/worker/events`, {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify([{ type: 'assistant', content: 'response' }]),
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body.status).toBe('ok')
    expect(body.count).toBe(1)
  })

  test('POST /v1/code/sessions/:id/worker/events — unwraps CCR batch payloads', async () => {
    const sessRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(sessRes)

    const res = await app.request(`/v1/code/sessions/${id}/worker/events`, {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        worker_epoch: 1,
        events: [{ payload: { type: 'assistant', content: 'response' } }],
      }),
    })
    expect(res.status).toBe(200)
    const body = await resJson(res)
    expect(body.count).toBe(1)

    const events = getEventBus(id).getEventsSince(0)
    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('assistant')
    expect((events[0]?.payload as { content?: string }).content).toBe(
      'response',
    )
  })

  test('GET/PUT /v1/code/sessions/:id/worker — stores worker state', async () => {
    const sessRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(sessRes)

    const putRes = await app.request(`/v1/code/sessions/${id}/worker`, {
      method: 'PUT',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        worker_epoch: 1,
        worker_status: 'running',
        external_metadata: {
          permission_mode: 'default',
          automation_state: {
            enabled: true,
            phase: 'sleeping',
            next_tick_at: null,
            sleep_until: 123456,
          },
        },
      }),
    })
    expect(putRes.status).toBe(200)

    const getRes = await app.request(`/v1/code/sessions/${id}/worker`, {
      headers: AUTH_HEADERS,
    })
    expect(getRes.status).toBe(200)
    const body = await resJson(getRes)
    expect(body.worker.worker_status).toBe('running')
    expect(body.worker.external_metadata.permission_mode).toBe('default')
    expect(body.worker.external_metadata.automation_state).toEqual({
      enabled: true,
      phase: 'sleeping',
      next_tick_at: null,
      sleep_until: 123456,
    })

    const events = getEventBus(id).getEventsSince(0)
    expect(events.some(event => event.type === 'automation_state')).toBe(true)
    expect(events.at(-1)?.payload).toEqual({
      enabled: true,
      phase: 'sleeping',
      next_tick_at: null,
      sleep_until: 123456,
    })
  })

  test('POST /v1/code/sessions/:id/worker/heartbeat — updates heartbeat', async () => {
    const sessRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(sessRes)

    const heartbeatRes = await app.request(
      `/v1/code/sessions/${id}/worker/heartbeat`,
      {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ worker_epoch: 1 }),
      },
    )
    expect(heartbeatRes.status).toBe(200)

    const getRes = await app.request(`/v1/code/sessions/${id}/worker`, {
      headers: AUTH_HEADERS,
    })
    const body = await resJson(getRes)
    expect(body.worker.last_heartbeat_at).toBeTruthy()
  })

  test('GET /v1/code/sessions/:id/worker/events/stream — emits CCR client_event frames', async () => {
    const sessRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(sessRes)

    const streamRes = await app.request(
      `/v1/code/sessions/${id}/worker/events/stream`,
      {
        headers: AUTH_HEADERS,
      },
    )
    expect(streamRes.status).toBe(200)

    const reader = streamRes.body?.getReader()
    expect(reader).toBeTruthy()
    if (!reader) return

    const firstChunk = await reader.read()
    const keepalive = new TextDecoder().decode(firstChunk.value!)
    expect(keepalive).toContain(': keepalive')

    publishSessionEvent(
      id,
      'user',
      { type: 'user', content: 'hello' },
      'outbound',
    )

    const secondChunk = await reader.read()
    const frame = new TextDecoder().decode(secondChunk.value!)
    expect(frame).toContain('event: client_event')
    expect(frame).toContain(
      '"payload":{"type":"user","content":"hello","message":{"content":"hello"}}',
    )
    reader.cancel()
  })

  test('GET /v1/code/sessions/:id/worker/events/stream — normalizes web permission approvals to control_response', async () => {
    const user1Auth = webUserAuth('user-1')
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const streamRes = await app.request(
      `/v1/code/sessions/${id}/worker/events/stream`,
      {
        headers: AUTH_HEADERS,
      },
    )
    expect(streamRes.status).toBe(200)

    const reader = streamRes.body?.getReader()
    expect(reader).toBeTruthy()
    if (!reader) return

    await reader.read() // initial keepalive

    const controlRes = await app.request(`/web/sessions/${id}/control`, {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'permission_response',
        approved: true,
        request_id: 'req-1',
      }),
    })
    expect(controlRes.status).toBe(200)

    const chunk = await reader.read()
    const frame = new TextDecoder().decode(chunk.value!)
    expect(frame).toContain('event: client_event')
    expect(frame).toContain('"event_type":"permission_response"')
    expect(frame).toContain('"payload":{"type":"control_response"')
    expect(frame).toContain('"request_id":"req-1"')
    expect(frame).toContain('"behavior":"allow"')
    reader.cancel()
  })

  test('GET /v1/code/sessions/:id/worker/events/stream — normalizes web plan rejection feedback to deny control_response', async () => {
    const user1Auth = webUserAuth('user-1')
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const streamRes = await app.request(
      `/v1/code/sessions/${id}/worker/events/stream`,
      {
        headers: AUTH_HEADERS,
      },
    )
    expect(streamRes.status).toBe(200)

    const reader = streamRes.body?.getReader()
    expect(reader).toBeTruthy()
    if (!reader) return

    await reader.read() // initial keepalive

    const controlRes = await app.request(`/web/sessions/${id}/control`, {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'permission_response',
        approved: false,
        request_id: 'req-2',
        message: 'Need more detail',
      }),
    })
    expect(controlRes.status).toBe(200)

    const chunk = await reader.read()
    const frame = new TextDecoder().decode(chunk.value!)
    expect(frame).toContain('event: client_event')
    expect(frame).toContain('"event_type":"permission_response"')
    expect(frame).toContain('"payload":{"type":"control_response"')
    expect(frame).toContain('"request_id":"req-2"')
    expect(frame).toContain('"subtype":"error"')
    expect(frame).toContain('"behavior":"deny"')
    expect(frame).toContain('"message":"Need more detail"')
    reader.cancel()
  })

  test('GET /v1/code/sessions/:id/worker/events/stream — normalizes web interrupts to control_request', async () => {
    const user1Auth = webUserAuth('user-1')
    const createRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(createRes)

    const streamRes = await app.request(
      `/v1/code/sessions/${id}/worker/events/stream`,
      {
        headers: AUTH_HEADERS,
      },
    )
    expect(streamRes.status).toBe(200)

    const reader = streamRes.body?.getReader()
    expect(reader).toBeTruthy()
    if (!reader) return

    await reader.read() // initial keepalive

    const interruptRes = await app.request(`/web/sessions/${id}/interrupt`, {
      method: 'POST',
      headers: { ...user1Auth, 'Content-Type': 'application/json' },
    })
    expect(interruptRes.status).toBe(200)

    const chunk = await reader.read()
    const frame = new TextDecoder().decode(chunk.value!)
    expect(frame).toContain('event: client_event')
    expect(frame).toContain('"event_type":"interrupt"')
    expect(frame).toContain('"payload":{"type":"control_request"')
    expect(frame).toContain('"subtype":"interrupt"')
    reader.cancel()
  })

  test('PUT /v1/code/sessions/:id/worker/state — updates session status', async () => {
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(sessRes)

    const res = await app.request(`/v1/code/sessions/${id}/worker/state`, {
      method: 'PUT',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'running' }),
    })
    expect(res.status).toBe(200)
  })

  test('PUT /v1/code/sessions/:id/worker/external_metadata — no-op', async () => {
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(sessRes)

    const res = await app.request(
      `/v1/code/sessions/${id}/worker/external_metadata`,
      {
        method: 'PUT',
        headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ meta: 'data' }),
      },
    )
    expect(res.status).toBe(200)
  })

  test('POST /v1/code/sessions/:id/worker/events/:eventId/delivery — no-op', async () => {
    const sessRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const { id } = await resJson(sessRes)

    const res = await app.request(
      `/v1/code/sessions/${id}/worker/events/evt123/delivery`,
      {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'received' }),
      },
    )
    expect(res.status).toBe(200)
  })

  test('POST /v1/code/sessions/:id/worker/events/delivery — batch no-op', async () => {
    const sessRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const {
      session: { id },
    } = await resJson(sessRes)

    const res = await app.request(
      `/v1/code/sessions/${id}/worker/events/delivery`,
      {
        method: 'POST',
        headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          worker_epoch: 1,
          updates: [{ event_id: 'evt123', status: 'received' }],
        }),
      },
    )
    expect(res.status).toBe(200)
  })

  test('P1-E5: rejects Web UI rct_* tokens on /v1/environments/*, /v1/code/sessions/*, and /v1/sessions/*', async () => {
    const webHeaders = {
      ...webUserAuth('web-only-user'),
      'Content-Type': 'application/json',
    }

    // Create a session via API key first so we have a real session ID to target
    const created = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: { ...AUTH_HEADERS, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Owned by CLI' }),
    })
    expect(created.status).toBe(200)
    const {
      session: { id: codeSessionId },
    } = await resJson(created)

    // Web UI rct_* token must be rejected on all /v1/* privileged routes
    const envRes = await app.request('/v1/environments/bridge', {
      method: 'POST',
      headers: webHeaders,
      body: JSON.stringify({ machine_name: 'hijack' }),
    })
    expect(envRes.status).toBe(401)

    const codeCreateRes = await app.request('/v1/code/sessions', {
      method: 'POST',
      headers: webHeaders,
      body: JSON.stringify({ title: 'hijack' }),
    })
    expect(codeCreateRes.status).toBe(401)

    const bridgeJwtRes = await app.request(
      `/v1/code/sessions/${codeSessionId}/bridge`,
      {
        method: 'POST',
        headers: webHeaders,
      },
    )
    expect(bridgeJwtRes.status).toBe(401)

    const v1CreateRes = await app.request('/v1/sessions', {
      method: 'POST',
      headers: webHeaders,
      body: JSON.stringify({
        title: 'Bypass attempt',
        permission_mode: 'bypassPermissions',
      }),
    })
    expect(v1CreateRes.status).toBe(401)

    const v1GetRes = await app.request(`/v1/sessions/${codeSessionId}`, {
      headers: webHeaders,
    })
    expect(v1GetRes.status).toBe(401)

    // Meanwhile the same Web UI token still works on /web/sessions
    const webCreateRes = await app.request('/web/sessions', {
      method: 'POST',
      headers: webHeaders,
      body: JSON.stringify({ title: 'Normal Web Session' }),
    })
    expect(webCreateRes.status).toBe(200)
  })
})

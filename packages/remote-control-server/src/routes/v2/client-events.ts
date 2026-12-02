import { Hono } from 'hono'
import {
  acceptCliHeaders,
  clientSessionV2Auth,
  requireJsonContentType,
} from '../../auth/middleware'
import {
  getSession,
  isSessionClosedStatus,
  resolveExistingSessionId,
  touchSession,
} from '../../services/session'
import { publishSessionEvent } from '../../services/transport'
import { getEventBus } from '../../transport/event-bus'

const app = new Hono()

function extractClientEvents(body: unknown): Array<Record<string, unknown>> {
  if (!body || typeof body !== 'object') {
    return []
  }

  const payload = body as Record<string, unknown>
  const rawEvents = Array.isArray(payload.events)
    ? payload.events
    : Array.isArray(body)
      ? body
      : [body]

  return rawEvents
    .filter(
      (evt): evt is Record<string, unknown> => !!evt && typeof evt === 'object',
    )
    .map(evt => {
      const wrappedPayload = evt.payload
      if (
        wrappedPayload &&
        typeof wrappedPayload === 'object' &&
        !Array.isArray(wrappedPayload)
      ) {
        const inner = wrappedPayload as Record<string, unknown>
        return {
          ...(typeof evt.event_type === 'string' && !inner.type
            ? { type: evt.event_type }
            : typeof evt.type === 'string' && !inner.type
              ? { type: evt.type }
              : {}),
          ...(typeof evt.uuid === 'string' && !inner.uuid
            ? { uuid: evt.uuid }
            : {}),
          ...inner,
        }
      }
      return evt
    })
}

function resolveClientEventType(evt: Record<string, unknown>): string {
  if (typeof evt.type === 'string' && evt.type) {
    return evt.type
  }
  const msg = evt.message
  if (
    msg &&
    typeof msg === 'object' &&
    typeof (msg as Record<string, unknown>).role === 'string'
  ) {
    return String((msg as Record<string, unknown>).role)
  }
  return 'user'
}

app.post(
  '/:id/events',
  acceptCliHeaders,
  requireJsonContentType,
  clientSessionV2Auth,
  async c => {
    const rawId = c.req.param('id')!
    const sessionId = resolveExistingSessionId(rawId) ?? rawId
    const session = getSession(sessionId)
    if (!session) {
      return c.json(
        { error: { type: 'not_found', message: 'Session not found' } },
        404,
      )
    }
    if (isSessionClosedStatus(session.status)) {
      return c.json(
        {
          error: {
            type: 'session_not_active',
            message: `Session is ${session.status}`,
          },
        },
        409,
      )
    }

    const body = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return c.json(
        { error: { type: 'invalid_request', message: 'Invalid JSON body' } },
        400,
      )
    }

    const events = extractClientEvents(body)
    const published = []
    for (const evt of events) {
      const eventType = resolveClientEventType(evt)
      const result = publishSessionEvent(sessionId, eventType, evt, 'outbound')
      published.push(result)
    }

    touchSession(sessionId)
    const lastSeq =
      published.length > 0
        ? published[published.length - 1]!.seqNum
        : getEventBus(sessionId).getLastSeqNum()

    return c.json(
      {
        status: 'ok',
        sequence_num: lastSeq,
        results: published.map(e => ({
          event_id: e.id,
          sequence_num: e.seqNum,
        })),
      },
      200,
    )
  },
)

export default app

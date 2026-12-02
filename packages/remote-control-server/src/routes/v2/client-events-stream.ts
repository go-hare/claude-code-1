import { Hono, type Context } from 'hono'
import { acceptCliHeaders, clientSessionV2Auth } from '../../auth/middleware'
import { config } from '../../config'
import { getSession, resolveExistingSessionId } from '../../services/session'
import { storeGetSessionWorker } from '../../store'
import { getEventBus } from '../../transport/event-bus'
import { createClientV2EventStream } from '../../transport/sse-writer'

const app = new Hono()

function parseFromSeqNum(c: Context): number {
  const fromQuery = c.req.query('from_sequence_num')
  if (fromQuery !== undefined) {
    const parsed = Number.parseInt(fromQuery, 10)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  const lastEventId = c.req.header('Last-Event-ID')
  if (lastEventId !== undefined) {
    const parsed = Number.parseInt(lastEventId, 10)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return 0
}

function isWorkerActive(sessionId: string): boolean {
  if (getEventBus(sessionId).isWorkerConnected()) {
    return true
  }
  const worker = storeGetSessionWorker(sessionId)
  if (!worker) return false
  if (
    worker.workerStatus === 'active' ||
    worker.workerStatus === 'running' ||
    worker.workerStatus === 'idle'
  ) {
    return true
  }
  if (worker.lastHeartbeatAt) {
    const ageMs = Date.now() - worker.lastHeartbeatAt.getTime()
    if (ageMs <= (config.disconnectTimeout || 300) * 1000) {
      return true
    }
  }
  return false
}

app.get(
  '/:id/events/stream',
  acceptCliHeaders,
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

    const fromSeqNum = parseFromSeqNum(c)
    const controlOnly =
      c.req.query('control_only') === '1' ||
      c.req.query('control_only') === 'true'
    const workerActive = isWorkerActive(sessionId)

    return createClientV2EventStream(c, sessionId, fromSeqNum, {
      controlOnly,
      workerActive,
    })
  },
)

export default app

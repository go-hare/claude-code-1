import { HostSlot } from '../utils/hostSlot.js'
import {
  getBootstrapSession,
  getBootstrapSessionHost,
  runWithSession,
  type Session,
} from '../utils/sessionRoot.js'

/**
 * Callback registry for `src/state/teammateViewHelpers.ts`.
 *
 * Registered by `src/services/analytics/index.ts` at module load so `src/state/`
 * has zero direct or transitive dependency on `src/services/`.
 *
 * Pre-registration events are buffered per `SessionHost` via `HostSlot` and
 * flushed inside each host's own ALS `Session` context on registration.
 */
export type TeammateViewTelemetryEvent =
  | 'tengu_transcript_view_enter'
  | 'tengu_transcript_view_exit'

type TeammateViewTelemetryLogger = (event: TeammateViewTelemetryEvent) => void

const MAX_PENDING_EVENTS = 32

type PendingTeammateEventsHostState = {
  queue: TeammateViewTelemetryEvent[]
  sessionRef?: WeakRef<Session>
}

let telemetryLogger: TeammateViewTelemetryLogger | undefined
const pendingEventsHostSlot = new HostSlot<PendingTeammateEventsHostState>(
  () => ({ queue: [] }),
)
const trackedTelemetrySessions = new Set<WeakRef<Session>>()

function flushPendingEventsForCurrentHost(
  logger: TeammateViewTelemetryLogger,
): void {
  const state = pendingEventsHostSlot.peek(getBootstrapSessionHost())
  if (!state || state.queue.length === 0) {
    return
  }
  if (state.sessionRef) {
    trackedTelemetrySessions.delete(state.sessionRef)
    state.sessionRef = undefined
  }
  const queued = state.queue.splice(0, state.queue.length)
  for (const event of queued) {
    logger(event)
  }
}

export function registerTeammateViewTelemetryLogger(
  logger: TeammateViewTelemetryLogger | undefined,
): void {
  telemetryLogger = logger
  if (!logger) {
    return
  }
  flushPendingEventsForCurrentHost(logger)
  for (const ref of [...trackedTelemetrySessions]) {
    trackedTelemetrySessions.delete(ref)
    const session = ref.deref()
    if (!session) continue
    const state = pendingEventsHostSlot.peek(session.host)
    if (state?.sessionRef === ref) {
      state.sessionRef = undefined
    }
    if (!state || state.queue.length === 0 || telemetryLogger !== logger) {
      continue
    }
    runWithSession(session, () => {
      flushPendingEventsForCurrentHost(logger)
    })
  }
}

export function logTeammateViewEvent(event: TeammateViewTelemetryEvent): void {
  if (telemetryLogger) {
    flushPendingEventsForCurrentHost(telemetryLogger)
    telemetryLogger(event)
    return
  }
  const session = getBootstrapSession().root
  const state = pendingEventsHostSlot.of(session.host)
  if (state.queue.length >= MAX_PENDING_EVENTS) {
    state.queue.shift()
  }
  state.queue.push(event)
  if (state.sessionRef?.deref() !== session) {
    if (state.sessionRef) {
      trackedTelemetrySessions.delete(state.sessionRef)
    }
    const ref = new WeakRef(session)
    state.sessionRef = ref
    trackedTelemetrySessions.add(ref)
  }
}

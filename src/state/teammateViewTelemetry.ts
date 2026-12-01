import { HostSlot } from '../utils/hostSlot.js'
import { getBootstrapSessionHost } from '../utils/sessionRoot.js'

/**
 * Callback registry for `src/state/teammateViewHelpers.ts`.
 *
 * Registered by `src/services/analytics/index.ts` at module load so `src/state/`
 * has zero direct or transitive dependency on `src/services/`.
 *
 * Pre-registration events are buffered per `SessionHost` via `HostSlot` so
 * flushing on registration in one tenant never leaks another tenant's events.
 */
export type TeammateViewTelemetryEvent =
  | 'tengu_transcript_view_enter'
  | 'tengu_transcript_view_exit'

type TeammateViewTelemetryLogger = (event: TeammateViewTelemetryEvent) => void

const MAX_PENDING_EVENTS = 32

let telemetryLogger: TeammateViewTelemetryLogger | undefined
const pendingEventsHostSlot = new HostSlot<TeammateViewTelemetryEvent[]>(
  () => [],
)

function flushPendingEventsForCurrentHost(
  logger: TeammateViewTelemetryLogger,
): void {
  const pending = pendingEventsHostSlot.peek(getBootstrapSessionHost())
  if (!pending || pending.length === 0) {
    return
  }
  const queued = pending.splice(0, pending.length)
  for (const event of queued) {
    logger(event)
  }
}

export function registerTeammateViewTelemetryLogger(
  logger: TeammateViewTelemetryLogger | undefined,
): void {
  telemetryLogger = logger
  if (telemetryLogger) {
    flushPendingEventsForCurrentHost(telemetryLogger)
  }
}

export function logTeammateViewEvent(event: TeammateViewTelemetryEvent): void {
  if (telemetryLogger) {
    flushPendingEventsForCurrentHost(telemetryLogger)
    telemetryLogger(event)
    return
  }
  const pending = pendingEventsHostSlot.of(getBootstrapSessionHost())
  if (pending.length >= MAX_PENDING_EVENTS) {
    pending.shift()
  }
  pending.push(event)
}

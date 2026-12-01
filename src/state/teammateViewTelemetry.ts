/**
 * Zero-import telemetry callback registry for `src/state/teammateViewHelpers.ts`.
 *
 * Registered by `src/services/analytics/index.ts` at module load so `src/state/`
 * has zero direct or transitive dependency on `src/services/`.
 */
export type TeammateViewTelemetryEvent =
  | 'tengu_transcript_view_enter'
  | 'tengu_transcript_view_exit'

type TeammateViewTelemetryLogger = (event: TeammateViewTelemetryEvent) => void

const MAX_PENDING_EVENTS = 32

let telemetryLogger: TeammateViewTelemetryLogger | undefined
const pendingEvents: TeammateViewTelemetryEvent[] = []

export function registerTeammateViewTelemetryLogger(
  logger: TeammateViewTelemetryLogger | undefined,
): void {
  telemetryLogger = logger
  if (telemetryLogger && pendingEvents.length > 0) {
    const queued = pendingEvents.splice(0, pendingEvents.length)
    for (const event of queued) {
      telemetryLogger(event)
    }
  }
}

export function logTeammateViewEvent(event: TeammateViewTelemetryEvent): void {
  if (telemetryLogger) {
    telemetryLogger(event)
    return
  }
  if (pendingEvents.length >= MAX_PENDING_EVENTS) {
    pendingEvents.shift()
  }
  pendingEvents.push(event)
}

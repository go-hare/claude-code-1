/**
 * Shared session-state helpers for the ACP agent sub-modules
 * (`sessionLifecycle.ts` and `promptFlow.ts`).
 */
import type { AcpSession } from './sessionTypes.js'

/**
 * Update the session's current mode/model id based on the configId.
 */
export function syncSessionConfigState(
  session: AcpSession,
  configId: string,
  value: string,
): void {
  if (configId === 'mode') {
    session.modes = { ...session.modes, currentModeId: value }
  } else if (configId === 'model') {
    session.models = { ...session.models, currentModelId: value }
  }
}

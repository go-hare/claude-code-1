/**
 * Thin analytics bridge for `src/state/teammateViewHelpers.ts` so `src/state/`
 * does not statically invert into `src/services/`.
 */
import { logEvent } from '../services/analytics/index.js'

export function logTeammateViewEvent(
  event: 'tengu_transcript_view_enter' | 'tengu_transcript_view_exit',
): void {
  logEvent(event, {})
}

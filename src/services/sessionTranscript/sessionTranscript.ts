// Intentional no-op stub (feature 'KAIROS' is ON; assistant-mode reduced per-day transcript writer not restored).
import type { Message } from '../../types/message.js'

export {}
export const writeSessionTranscriptSegment: (messages: Message[]) => void =
  () => {}
export const flushOnDateChange: (
  messages: Message[],
  currentDate: string,
) => void = () => {}

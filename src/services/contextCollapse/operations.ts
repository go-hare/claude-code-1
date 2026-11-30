// Intentional no-op stub (feature 'CONTEXT_COLLAPSE' is OFF; identity view projection).
export {}
import type { Message } from 'src/types/message.js'
export const projectView: (messages: Message[]) => Message[] = messages =>
  messages

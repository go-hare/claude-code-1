const UNICODE_BUSY_MARKS = ['\u25D0', '\u25D1'] as const
const UNICODE_IDLE_MARKS = ['\u2733'] as const
const ASCII_BUSY_MARKS = ['>'] as const
const ASCII_IDLE_MARKS = ['*'] as const

/** Gold `markedTitle` from `chunk-88fmrgm8.js` (`cc-plugin-title-mark`). */
export function markedTitle(input: {
  text: string
  status?: 'busy' | 'idle' | string
  showsStatus?: boolean
  isMultiplexed?: boolean
  isAsciiOnly?: boolean
}): { text: string; marks?: readonly string[] } {
  if (input.showsStatus) return { text: input.text }
  const isBusy = input.status === 'busy' && !input.isMultiplexed
  const busyMarks = input.isAsciiOnly ? ASCII_BUSY_MARKS : UNICODE_BUSY_MARKS
  const idleMarks = input.isAsciiOnly ? ASCII_IDLE_MARKS : UNICODE_IDLE_MARKS
  return { text: input.text, marks: isBusy ? busyMarks : idleMarks }
}

/** Gold `exampleOf` from `chunk-npy4n7bq.js` (`cc-plugin-example-prompts`). */
export function exampleOf({
  sessionId,
  file,
}: {
  sessionId: string
  file?: string
}): string {
  let hash = 0
  for (let i = 0; i < sessionId.length; i++) {
    hash = ((hash << 5) - hash + sessionId.charCodeAt(i)) | 0
  }
  const target = file ?? '<filepath>'
  const examples = [
    'fix lint errors',
    'fix typecheck errors',
    `how does ${target} work?`,
    `refactor ${target}`,
    'how do I log an error?',
    `edit ${target} to\u2026`,
    `write a test for ${target}`,
    'create a util logging.py that\u2026',
  ]
  const index = (Math.abs(hash) >>> 8) % examples.length
  return `Try "${examples[index] ?? examples[0]}"`
}

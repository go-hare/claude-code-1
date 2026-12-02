/**
 * densable leftover `lre` (247 @218251306) ≡ 246 `Rne` (@216793606) — spill
 * oversized hook output to the session tool-results dir instead of attaching
 * it to the conversation in full.
 *
 * Reuses the tool-result persist path (`persistToolResult` /
 * `buildLargeToolResultMessage`), matching the official body, which calls the
 * same 4-arg persist helper with a `hook-<id>-<source>` basename.
 */
import { HOOK_OUTPUT_PERSIST_THRESHOLD_CHARS } from '../../constants/toolLimits.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import {
  buildLargeToolResultMessage,
  isPersistError,
  PERSISTED_OUTPUT_CLOSING_TAG,
  PERSISTED_OUTPUT_TAG,
  persistToolResult,
} from '../toolResultStorage.js'

export const HOOK_BLOCKING_TRUNCATE_CHARS = 50_000
const TRUNCATE_HEADROOM_CHARS = 1024
const TRUNCATED_MARKER_RE =
  /\n\n\.\.\. \[(\d+) characters truncated\] \.\.\.\n\n/g
const PRESERVED_MARKERS = [
  '<artifact-content-authored-by-others/>',
  '<remote-control-device-report/>',
]

function sliceHeadUtf16Safe(text: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  if (text.length <= maxLen) return text
  const cut = text.slice(0, maxLen)
  const last = cut.charCodeAt(maxLen - 1)
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
}

function sliceTailUtf16Safe(text: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  if (text.length <= maxLen) return text
  const cut = text.slice(text.length - maxLen)
  const first = cut.charCodeAt(0)
  return first >= 0xdc00 && first <= 0xdfff ? cut.slice(1) : cut
}

function formatTruncatedMarker(omittedChars: number): string {
  return `\n\n... [${omittedChars} characters truncated] ...\n\n`
}

/**
 * Official 2.1.332 `Rb` (#15): middle-truncate hook output over `maxChars`
 * (+1024 headroom) while preserving UTF-16 surrogate pairs, folding any
 * already-embedded truncation markers into the omitted count, and carrying
 * forward preserved safety markers that would otherwise be dropped.
 */
export function truncateHookText(
  text: string,
  maxChars: number = HOOK_BLOCKING_TRUNCATE_CHARS,
): string {
  if (text.length <= maxChars + TRUNCATE_HEADROOM_CHARS) {
    return text
  }
  const headLen = Math.floor(maxChars / 2)
  const tailLen = maxChars - headLen
  const head = headLen > 0 ? sliceHeadUtf16Safe(text, headLen) : ''
  const tail = tailLen > 0 ? sliceTailUtf16Safe(text, tailLen) : ''
  const kept = `${head}\n${tail}`
  const carriedMarkers = PRESERVED_MARKERS.filter(
    marker => text.includes(marker) && !kept.includes(marker),
  ).join('')
  const middle = text.slice(head.length, text.length - tail.length)
  let priorOmitted = 0
  for (const match of middle.matchAll(TRUNCATED_MARKER_RE)) {
    const digits = match[1] ?? ''
    const n = digits.length <= 15 ? Number(digits) : Number.NaN
    if (Number.isSafeInteger(n) && n >= match[0].length) {
      priorOmitted += n - match[0].length
    }
  }
  const omitted = text.length - head.length - tail.length + priorOmitted
  return `${head}${formatTruncatedMarker(omitted)}${carriedMarkers}${tail}`
}

/**
 * Official 2.1.332 `nro`: true when `persisted` is a `<persisted-output>`
 * wrapper distinct from `original`.
 */
export function isPersistedOutputReference(
  original: string,
  persisted: string,
): boolean {
  return (
    persisted.startsWith(PERSISTED_OUTPUT_TAG) &&
    persisted.endsWith(PERSISTED_OUTPUT_CLOSING_TAG) &&
    persisted !== original
  )
}

/**
 * The hook outputs that can spill to disk via `persistHookOutput`.
 */
export type HookOutputSource =
  | 'stdout'
  | 'additionalContext'
  | 'systemMessage'
  | 'initialUserMessage'
  | 'blockingError'

/**
 * Return `output` unchanged when it fits, otherwise persist it and return the
 * `<persisted-output>` reference message. When persisting fails, fall back to a
 * hard slice with a marker naming the failure — the model still gets the head
 * of the output plus an explanation of why the rest is missing.
 */
export async function persistHookOutput(
  output: string,
  id: string,
  source: HookOutputSource,
  {
    threshold = HOOK_OUTPUT_PERSIST_THRESHOLD_CHARS,
  }: { threshold?: number } = {},
): Promise<string> {
  if (output.length <= threshold) return output

  const persisted = await persistToolResult(output, `hook-${id}-${source}`)
  if (isPersistError(persisted)) {
    logEvent('tengu_hook_output_persisted', {
      source:
        source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      originalSizeBytes: output.length,
      persistedSizeBytes: 0,
      truncatedFallback: true,
    })
    return `${output.slice(0, threshold)}\n\n[Hook ${source} truncated at ${threshold} chars — persist-to-disk failed: ${persisted.error}]`
  }

  const message = buildLargeToolResultMessage(persisted)
  logEvent('tengu_hook_output_persisted', {
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    originalSizeBytes: persisted.originalSize,
    persistedSizeBytes: message.length,
    truncatedFallback: false,
  })
  return message
}

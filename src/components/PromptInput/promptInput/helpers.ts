import { Cursor, wrapText } from '@anthropic/ink'
import {
  AGENT_COLOR_TO_THEME_COLOR,
  AGENT_COLORS,
  type AgentColorName,
} from 'src/tools/AgentTool/agentColorManager.js'
import { parseReferences } from '../../../history.js'
import type { IDESelection } from '../../../hooks/useIdeSelection.js'
import type { Message } from '../../../types/message.js'
import type { PromptInputMode } from '../../../types/textInputTypes.js'
import type { PastedContent } from '../../../utils/config.js'
import type { PromptAutocompleteSuggestion } from '../../../utils/plugins/functionHooksModules.js'
import {
  getBootstrapSession,
  RootSessionSlot,
} from '../../../utils/sessionRoot.js'
import { getTeammateColor } from '../../../utils/teammate.js'
import { isInProcessTeammate } from '../../../utils/teammateContext.js'
import type { Theme } from '../../../utils/theme.js'
import type { SuggestionItem } from '../PromptInputFooterSuggestions.js'
import { IDE_LEADING_PILL_MAX_COLUMNS } from './types.js'

export function formatIdeSelectionLeadingPill(label: string): string {
  const sanitized = label.replace(/]/g, ')').replace(/[\r\n]/g, ' ')
  return `[${wrapText(sanitized, IDE_LEADING_PILL_MAX_COLUMNS, 'truncate-middle')}] `.normalize(
    'NFC',
  )
}

export function ideSelectionSignature(selection: IDESelection): string {
  const base = `${selection.source ?? 'ide'}|${selection.filePath ?? ''}`
  return selection.text
    ? `${base}|${selection.lineStart ?? ''}|${selection.lineCount}|${selection.text.length}`
    : base
}

/**
 * Official 2.1.293 (#315) `sR`, `Jin`, `_et`, `xet` — preserve pasted skill/text
 * marks when a combining accent (\p{M}) typed or pasted right after merges
 * into the last letter (e.g. NFC normalization).
 */
const LEADING_COMBINING_RE =
  /^[\p{M}\u1161-\u1175\u11A8-\u11C2\u{16D67}\u{16D68}]+/u
const COMBINING_MARK_RE = /\p{M}/u

export function inlinePasteVariants(text: string): string[] {
  const nfc = text.normalize('NFC')
  const trimmed = nfc.replace(LEADING_COMBINING_RE, '').trimStart()
  const seen = new Set<string>()
  const out: string[] = []
  for (const v of [text, nfc, trimmed]) {
    if (v !== '' && !seen.has(v)) {
      seen.add(v)
      out.push(v)
    }
  }
  return out
}

export function matchesWithCombiningMarks(
  haystack: string,
  needle: string,
): boolean {
  let baseEnd = needle.length
  while (baseEnd > 0) {
    const code = needle.charCodeAt(baseEnd - 1)
    const step = baseEnd > 1 && code >= 0xdc00 && code <= 0xdfff ? 2 : 1
    if (!COMBINING_MARK_RE.test(needle.slice(baseEnd - step, baseEnd))) break
    baseEnd -= step
  }
  if (baseEnd === needle.length || baseEnd === 0) return false
  const base = needle.slice(0, baseEnd)
  const marks = Array.from(needle.slice(baseEnd))
  const lastMark = marks.at(-1)
  if (lastMark === undefined || !haystack.includes(lastMark)) return false

  const lps = new Int32Array(base.length)
  for (let i = 1, j = 0; i < base.length; i++) {
    while (j > 0 && base.charCodeAt(i) !== base.charCodeAt(j)) j = lps[j - 1]!
    if (base.charCodeAt(i) === base.charCodeAt(j)) j++
    lps[i] = j
  }
  for (let i = 0, j = 0; i < haystack.length; i++) {
    while (j > 0 && haystack.charCodeAt(i) !== base.charCodeAt(j))
      j = lps[j - 1]!
    if (haystack.charCodeAt(i) === base.charCodeAt(j)) j++
    if (j < base.length) continue
    j = lps[j - 1]!
    let matched = 0
    for (let k = i + 1; k < haystack.length; ) {
      const cp = haystack.codePointAt(k)
      if (cp === undefined) break
      const ch = String.fromCodePoint(cp)
      if (!COMBINING_MARK_RE.test(ch)) break
      if (ch === marks[matched]) matched++
      k += ch.length
    }
    if (matched === marks.length) return true
  }
  return false
}

export function isTrackablePaste(c: PastedContent): boolean {
  return (
    c.type === 'image' ||
    (c.type === 'text' && (c.unavailable === true || c.inline === true))
  )
}

/**
 * Official 2.1.292 (#196) `mQe = 150`, `cQe`, `aJt` — map `prompt.autocomplete`
 * hook suggestions to `SuggestionItem`s and apply token replacement.
 */
export const PROMPT_AUTOCOMPLETE_DEBOUNCE_MS = 150

export function mapPluginAutocompleteSuggestions(
  suggestions: readonly PromptAutocompleteSuggestion[],
  start?: number,
): SuggestionItem[] {
  const counts = new Map<string, number>()
  return suggestions.map(({ text, label, description }) => {
    const idx = counts.get(text) ?? 0
    counts.set(text, idx + 1)
    return {
      id: `autocomplete-${idx}-${text}`,
      displayText: (label ?? text).replace(/\s+/gu, ' '),
      ...(description !== undefined ? { description } : {}),
      metadata: {
        __pluginAutocomplete: true,
        autocompleteText: text,
        start,
      },
    }
  })
}

export function applyPluginAutocompleteReplacement(
  input: { text: string; cursor: number },
  replacementText: string,
  start?: number,
): { text: string; cursor: number } {
  const from =
    typeof start === 'number' && start >= 0 && start <= input.cursor
      ? start
      : input.cursor
  const nextText =
    input.text.slice(0, from) + replacementText + input.text.slice(input.cursor)
  return {
    text: nextText,
    cursor: from + replacementText.length,
  }
}

type PluginAutocompleteMetadata = {
  __pluginAutocomplete: true
  autocompleteText: string
  start?: number
}

export function getPluginAutocompleteMetadata(
  item: SuggestionItem | undefined,
): PluginAutocompleteMetadata | null {
  const meta = item?.metadata
  if (
    meta &&
    typeof meta === 'object' &&
    '__pluginAutocomplete' in meta &&
    (meta as { __pluginAutocomplete?: unknown }).__pluginAutocomplete ===
      true &&
    'autocompleteText' in meta &&
    typeof (meta as { autocompleteText?: unknown }).autocompleteText ===
      'string'
  ) {
    return meta as PluginAutocompleteMetadata
  }
  return null
}

// #181 (2.1.326): session-level latch so remounting PromptInput (e.g. after a
// permission prompt or dialog) does not re-emit the identical effort notice.
const promptInputNotificationLatchBySession = new RootSessionSlot<{
  lastShownEffortNotificationText: string | undefined
}>(() => ({ lastShownEffortNotificationText: undefined }))

export function getPromptInputNotificationLatch(): {
  lastShownEffortNotificationText: string | undefined
} {
  return promptInputNotificationLatchBySession.of(getBootstrapSession())
}

/**
 * #284 (2.1.326): compute out-of-view prompt line counts above and below the
 * fullscreen viewport window so top/bottom borders can show `↑ N more` / `↓ N more`.
 */
export function computePromptViewportOverflow(
  fullText: string,
  columns: number,
  cursorOffset: number,
  maxVisibleLines: number | undefined,
): { linesAbove: number; linesBelow: number } {
  if (maxVisibleLines === undefined || fullText.length === 0 || columns <= 0) {
    return { linesAbove: 0, linesBelow: 0 }
  }
  const c = Cursor.fromText(fullText, columns, cursorOffset)
  const totalLines = c.measuredText.lineCount
  if (totalLines <= maxVisibleLines) {
    return { linesAbove: 0, linesBelow: 0 }
  }
  const linesAbove = c.getViewportStartLine(maxVisibleLines)
  const linesBelow = Math.max(0, totalLines - linesAbove - maxVisibleLines)
  return { linesAbove, linesBelow }
}

/**
 * Compute the initial paste ID by finding the max ID used in existing messages.
 * This handles --continue/--resume scenarios where we need to avoid ID collisions.
 */
export function getInitialPasteId(messages: Message[]): number {
  let maxId = 0
  for (const message of messages) {
    if (message.type === 'user') {
      // Check image paste IDs
      if (message.imagePasteIds) {
        for (const id of message.imagePasteIds as number[]) {
          if (id > maxId) maxId = id
        }
      }
      // Check text paste references in message content
      if (Array.isArray(message.message!.content)) {
        for (const block of message.message!.content) {
          if (block.type === 'text') {
            const refs = parseReferences(block.text)
            for (const ref of refs) {
              if (ref.id > maxId) maxId = ref.id
            }
          }
        }
      }
    }
  }
  return maxId + 1
}

export function getPromptBorderColor(mode: PromptInputMode): keyof Theme {
  const modeColors: Record<string, keyof Theme> = {
    bash: 'bashBorder',
  }

  // Mode colors take priority, then teammate color, then default
  if (modeColors[mode]) {
    return modeColors[mode]
  }

  // In-process teammates run headless - don't apply teammate colors to leader UI
  if (isInProcessTeammate()) {
    return 'promptBorder'
  }

  // Check for teammate color from environment
  const teammateColorName = getTeammateColor()
  if (
    teammateColorName &&
    AGENT_COLORS.includes(teammateColorName as AgentColorName)
  ) {
    return AGENT_COLOR_TO_THEME_COLOR[teammateColorName as AgentColorName]
  }

  return 'promptBorder'
}

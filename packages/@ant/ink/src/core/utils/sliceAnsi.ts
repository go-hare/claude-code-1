/**
 * Slice a string containing ANSI escape codes.
 *
 * Vendored from src/utils/sliceAnsi.ts for package independence.
 * The only external dependency is stringWidth from the core package.
 */
import {
  type AnsiCode,
  ansiCodesToString,
  reduceAnsiCodes,
  tokenize,
  undoAnsiCodes,
} from '@alcalzone/ansi-tokenize'
import { stringWidth } from '../stringWidth.js'

// A code is an "end code" if its code equals its endCode (e.g., hyperlink close)
function isEndCode(code: AnsiCode): boolean {
  return code.code === code.endCode
}

// Filter to only include "start codes" (not end codes)
function filterStartCodes(codes: AnsiCode[]): AnsiCode[] {
  return codes.filter(c => !isEndCode(c))
}

/**
 * Slice a string containing ANSI escape codes.
 *
 * Unlike the slice-ansi package, this properly handles OSC 8 hyperlink
 * sequences because @alcalzone/ansi-tokenize tokenizes them correctly.
 */
export default function sliceAnsi(
  str: string,
  start: number,
  end?: number,
): string {
  // Don't pass `end` to tokenize — it counts code units, not display cells,
  // so it drops tokens early for text with zero-width combining marks.
  const tokens = tokenize(str)
  let activeCodes: AnsiCode[] = []
  let position = 0
  let result = ''
  let include = false

  for (const token of tokens) {
    // Advance by display width, not code units. Combining marks (Devanagari
    // matras, virama, diacritics) are width 0 — counting them via .length
    // advanced position past `end` early and truncated the slice. Callers
    // pass start/end in display cells (via stringWidth), so position must
    // track the same units.
    const width =
      token.type === 'ansi'
        ? 0
        : token.type === 'char'
          ? stringWidth(token.value)
          : 0

    // Break AFTER trailing zero-width marks — a combining mark attaches to
    // the preceding base char, so "भा" (भ + ा, 1 display cell) sliced at
    // end=1 must include the ा. Breaking on position >= end BEFORE the
    // zero-width check would drop it and render भ bare. ANSI codes are
    // width 0 but must NOT be included past end (they open new style runs
    // that leak into the undo sequence), so gate on char type too. The
    // !include guard ensures empty slices (start===end) stay empty even
    // when the string starts with a zero-width char (BOM, ZWJ).
    if (end !== undefined && position >= end) {
      if (token.type !== 'char' || width > 0 || !include) break
    }

    if (token.type === 'ansi') {
      activeCodes.push(token)
      if (include) {
        // Emit all ANSI codes during the slice
        result += token.code
      }
    } else {
      if (!include && position >= start) {
        // Skip leading zero-width marks at the start boundary — they belong
        // to the preceding base char in the left half. Without this, the
        // mark appears in BOTH halves: left+right ≠ original. Only applies
        // when start > 0 (otherwise there's no preceding char to own it).
        if (start > 0 && width === 0) continue
        include = true
        // Reduce and filter to only active start codes
        activeCodes = filterStartCodes(reduceAnsiCodes(activeCodes))
        result = ansiCodesToString(activeCodes)
      }

      if (include) {
        result += token.type === 'char' ? token.value : token.code
      }

      position += width
    }
  }

  if (!include) {
    return ''
  }

  // Only undo start codes that are still active
  const activeStartCodes = filterStartCodes(reduceAnsiCodes(activeCodes))
  result += ansiCodesToString(undoAnsiCodes(activeStartCodes))
  return result
}

const TRAILING_PARTIAL_ANSI_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI/OSC/DCS trailing fragment match
  /\x1b(?:[\]PX^_][^\x1b\x07]*\x1b?|\[[\x30-\x3f]*[\x20-\x2f]*)$/
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI complete sequence match
const COMPLETE_CSI_PREFIX_RE = /^\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI OSC/DCS/SOS/PM/APC complete sequence match
const COMPLETE_STRING_SEQ_PREFIX_RE = /^\x1b[\]PX^_][^\x1b\x07]*(?:\x07|\x1b\\)/

/**
 * Official 2.1.336 (#173, `chunk-n6f9474q.js` `u`): slice `input` up to
 * `maxLen` code units without cutting in the middle of an ANSI CSI/OSC/DCS
 * sequence (e.g. `\x1b[38;2;105;120` before `;130m`), preventing downstream
 * control-char strippers from leaking `[38;2;105;120` as literal text.
 */
export function sliceWithoutPartialAnsi(input: string, maxLen: number): string {
  if (maxLen <= 0) return ''
  if (input.length <= maxLen) return input
  let cut = maxLen
  // Avoid splitting a UTF-16 surrogate pair
  const lastCode = input.charCodeAt(cut - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff && cut > 1) {
    cut -= 1
  }
  const sliced = input.slice(0, cut)
  const partial = TRAILING_PARTIAL_ANSI_RE.exec(sliced)
  if (partial === null) return sliced
  const tail = input.slice(partial.index)
  const isCompleteInOriginal =
    tail[1] === '['
      ? COMPLETE_CSI_PREFIX_RE.test(tail)
      : COMPLETE_STRING_SEQ_PREFIX_RE.test(tail)
  return isCompleteInOriginal ? sliced.slice(0, partial.index) : sliced
}

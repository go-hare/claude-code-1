/**
 * densable `Vse` / `sor` / `Ua` / `Va` — 8-col tab expand for output tokens.
 * Gold: official-289 SEA @180665452 (`iwt=8`).
 */

import { stringWidth } from './stringWidth.js'
import { isEscFinal } from './termio/ansi.js'
import { isCSIFinal, isCSIIntermediate } from './termio/csi.js'
import { createTokenizer } from './termio/tokenize.js'

const DEFAULT_TAB_INTERVAL = 8

/** densable `Pft` — ALM + bidi embeddings/isolates. */
const BIDI_RANGES = Object.freeze([
  [1564, 1564],
  [8234, 8238],
  [8294, 8297],
] as const)
const BIDI_CLASS = new RegExp(
  `[${BIDI_RANGES.map(
    ([start, end]) =>
      `\\u{${start.toString(16)}}${end > start ? `-\\u{${end.toString(16)}}` : ''}`,
  ).join('')}]`,
  'u',
)
const BIDI_REPLACE = new RegExp(BIDI_CLASS.source, 'gu')

const TAB_OR_LF = /(\t|\n)/
// biome-ignore lint/suspicious/noControlCharactersInRegex: densable uR ESC/CSI
const ESC_OR_CSI = /[\x1b\x9b]/g
const C1_STRING = /[\x90\x98\x9d-\x9f]/g
// biome-ignore lint/suspicious/noControlCharactersInRegex: densable pR
const HAS_ESC_OR_C1 = /[\x1b\x90\x98\x9b\x9d-\x9f]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: densable mR DCS/APC ST
const DCS_OR_APC_ST = /^\x1b[P_].*\x07$|\x9c/s

type OutputToken = { type: 'text' | 'sequence'; value: string }

/** densable `La`. */
function replaceC1String(text: string): string {
  return text.replace(C1_STRING, '�')
}

/**
 * densable `Ua` — `$me({forOutput:!0})` feed; any trailing unterminated
 * escape sequence in `tokenizer.buffer()` is emitted as `text` so
 * `tabExpandableText()` always sanitizes its leading ESC.
 */
function tokenizeForTabExpand(text: string): OutputToken[] {
  const tokenizer = createTokenizer({ forOutput: true })
  const tokens: OutputToken[] = tokenizer.feed(text)
  const leftover = tokenizer.buffer()
  if (leftover !== '') {
    tokens.push({
      type: 'text',
      value: leftover,
    })
  }
  return tokens
}

/**
 * True when a `sequence` token emitted by `createTokenizer({ forOutput: true })`
 * is a bare ESC or an aborted/unterminated escape sequence (missing its valid
 * final byte or string terminator). Sanitizing these prevents malformed escape
 * prefixes from bypassing `tabExpandableText()`, swallowing subsequent text in
 * `JsCellSegmenter.extractSpans()`, or reaching stdout raw.
 */
export function isUnterminatedOrAbortedSequence(value: string): boolean {
  if (value.length < 2 || value.charCodeAt(0) !== 0x1b) {
    return value.includes('\x1b') || value.includes('\x9b')
  }
  const second = value.charCodeAt(1)
  // CSI: ESC [ params* intermediates* final(0x40..0x7e)
  if (second === 0x5b) {
    return value.length < 3 || !isCSIFinal(value.charCodeAt(value.length - 1))
  }
  // SS3: ESC O final(0x40..0x7e)
  if (second === 0x4f) {
    const last = value.charCodeAt(value.length - 1)
    return value.length < 3 || last < 0x40 || last > 0x7e
  }
  // Escape with intermediates: ESC intermediate(0x20..0x2f)+ final(0x30..0x7e)
  if (isCSIIntermediate(second)) {
    return value.length < 3 || !isEscFinal(value.charCodeAt(value.length - 1))
  }
  // String sequences (OSC/DCS/APC/PM/SOS/ESC k): must end in BEL or ST.
  // CAN (0x18) / SUB (0x1a) abort the sequence and must be sanitized so
  // JsCellSegmenter.extractSpans() cannot swallow subsequent text.
  if (
    second === 0x5d ||
    second === 0x50 ||
    second === 0x5f ||
    second === 0x5e ||
    second === 0x58 ||
    second === 0x6b
  ) {
    const last = value.charCodeAt(value.length - 1)
    const endedBySt =
      value.length >= 4 &&
      value.charCodeAt(value.length - 2) === 0x1b &&
      last === 0x5c
    const endedByBel =
      (second === 0x5d || second === 0x50 || second === 0x5f) && last === 0x07
    return !(endedBySt || endedByBel)
  }
  // Standard 2-byte ESC sequence: ESC + final(0x30..0x7e)
  return !isEscFinal(second)
}

/**
 * densable `Va` — expand tabs inside text / newline sequences / DCS-ST /
 * ESC k titles, and sanitize unterminated/aborted escape sequence tokens.
 * Valid complete sequences pass through unchanged.
 */
function tabExpandableText(token: OutputToken): string | undefined {
  if (
    token.type === 'text' ||
    token.value.includes('\n') ||
    DCS_OR_APC_ST.test(token.value) ||
    isUnterminatedOrAbortedSequence(token.value)
  ) {
    return replaceC1String(token.value.replace(ESC_OR_CSI, '\x18'))
  }
  if (token.value.startsWith('\x1Bk')) {
    return replaceC1String(token.value.replace(/\x9b/g, '\x18'))
  }
  return undefined
}

/** densable `$Yr`. */
export function hasEscOrC1(text: string): boolean {
  return HAS_ESC_OR_C1.test(text)
}

/** densable `Ya`. */
export function sanitizeBidiControls(text: string): string {
  return BIDI_CLASS.test(text) ? text.replace(BIDI_REPLACE, '�') : text
}

/**
 * densable `UYr` — some line has ESC/C1 and a token `Va` rewrites.
 */
function needsSequenceTabExpand(lines: readonly string[]): boolean {
  return lines.some(line => {
    if (!hasEscOrC1(line)) return false
    return tokenizeForTabExpand(line).some(token => {
      const rewritten = tabExpandableText(token)
      return (rewritten ?? token.value) !== token.value
    })
  })
}

/** densable `sor`. */
function expandTabLines(
  lines: readonly string[],
  interval = DEFAULT_TAB_INTERVAL,
): string[] {
  let column = 0
  return lines.map(line => {
    let out = ''
    for (const token of tokenizeForTabExpand(line)) {
      const expandable = tabExpandableText(token)
      if (expandable === undefined) {
        out += token.value
        continue
      }
      for (const part of expandable.split(TAB_OR_LF)) {
        if (part === '\t') {
          const spaces = interval - (column % interval)
          out += ' '.repeat(spaces)
          column += spaces
        } else if (part === '\n') {
          out += part
          column = 0
        } else {
          out += part
          column += stringWidth(part)
        }
      }
    }
    return out
  })
}

/** densable `Hc`. */
function expandSequenceTabLines(
  lines: readonly string[],
): string[] | undefined {
  if (!needsSequenceTabExpand(lines)) return undefined
  return expandTabLines(lines.map(sanitizeBidiControls))
}

/**
 * densable `Oc` — join lines, optionally keep bidi (`ja` wrap modes),
 * then `sor` when the joined string has tabs.
 */
export function expandTabsJoin(
  lines: readonly string[],
  keepBidi = false,
): string {
  const sequenced = expandSequenceTabLines(lines)
  if (sequenced !== undefined) return sequenced.join('')
  const joined = keepBidi
    ? lines.join('')
    : sanitizeBidiControls(lines.join(''))
  return joined.includes('\t') ? expandTabLines([joined]).join('') : joined
}

/** densable `r7`. */
export function expandTabsForWrap(text: string): string {
  return expandTabsJoin([text], false)
}

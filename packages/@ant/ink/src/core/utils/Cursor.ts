import { InkSessionSlot } from '../instances.js'
import { stringWidth } from '../stringWidth.js'
import { wrapAnsi } from '../wrapAnsi.js'
import {
  firstGrapheme,
  getGraphemeSegmenter,
  getWordSegmenter,
} from './grapheme.js'

/**
 * Kill ring for storing killed (cut) text that can be yanked (pasted) with Ctrl+Y.
 * Scoped per root session so all input fields within a session share one kill
 * ring while concurrent hosts/sessions stay isolated.
 *
 * Consecutive kills accumulate in the kill ring until the user types some
 * other key. Alt+Y cycles through previous kills after a yank.
 */
const KILL_RING_MAX_SIZE = 10

type KillRingSessionState = {
  killRing: string[]
  killRingIndex: number
  lastActionWasKill: boolean
  lastYankStart: number
  lastYankLength: number
  lastActionWasYank: boolean
}

const killRingSessionSlot = new InkSessionSlot<KillRingSessionState>(() => ({
  killRing: [],
  killRingIndex: 0,
  lastActionWasKill: false,
  lastYankStart: 0,
  lastYankLength: 0,
  lastActionWasYank: false,
}))

export function pushToKillRing(
  text: string,
  direction: 'prepend' | 'append' = 'append',
): void {
  if (text.length > 0) {
    const state = killRingSessionSlot.of()
    if (state.lastActionWasKill && state.killRing.length > 0) {
      // Accumulate with the most recent kill
      if (direction === 'prepend') {
        state.killRing[0] = text + state.killRing[0]
      } else {
        state.killRing[0] = state.killRing[0] + text
      }
    } else {
      // Add new entry to front of ring
      state.killRing.unshift(text)
      if (state.killRing.length > KILL_RING_MAX_SIZE) {
        state.killRing.pop()
      }
    }
    state.lastActionWasKill = true
    // Reset yank state when killing new text
    state.lastActionWasYank = false
  }
}

export function getLastKill(): string {
  return killRingSessionSlot.peek()?.killRing[0] ?? ''
}

export function resetKillAccumulation(): void {
  const state = killRingSessionSlot.peek()
  if (state) state.lastActionWasKill = false
}

// Yank tracking for yank-pop
export function recordYank(start: number, length: number): void {
  const state = killRingSessionSlot.of()
  state.lastYankStart = start
  state.lastYankLength = length
  state.lastActionWasYank = true
  state.killRingIndex = 0
}

export function yankPop(): {
  text: string
  start: number
  length: number
} | null {
  const state = killRingSessionSlot.peek()
  if (!state || !state.lastActionWasYank || state.killRing.length <= 1) {
    return null
  }
  // Cycle to next item in kill ring
  state.killRingIndex = (state.killRingIndex + 1) % state.killRing.length
  const text = state.killRing[state.killRingIndex] ?? ''
  return { text, start: state.lastYankStart, length: state.lastYankLength }
}

export function updateYankLength(length: number): void {
  const state = killRingSessionSlot.peek()
  if (state) state.lastYankLength = length
}

export function resetYankState(): void {
  const state = killRingSessionSlot.peek()
  if (state) state.lastActionWasYank = false
}

/**
 * Text Processing Flow for Unicode Normalization:
 *
 * User Input (raw text, potentially mixed NFD/NFC)
 *     ↓
 * MeasuredText (normalizes to NFC + builds grapheme info)
 *     ↓
 * All cursor operations use normalized text/offsets
 *     ↓
 * Display uses normalized text from wrappedLines
 *
 * This flow ensures consistent Unicode handling:
 * - NFD/NFC normalization differences don't break cursor movement
 * - Grapheme clusters (like 👨‍👩‍👧‍👦) are treated as single units
 * - Display width calculations are accurate for CJK characters
 *
 * RULE: Once text enters MeasuredText, all operations
 * work on the normalized version.
 */

// Pre-compiled regex patterns for Vim word detection (avoid creating in hot loops)
const VIM_WORD_CHAR_REGEX = /^[\p{L}\p{N}\p{M}_]$/u
export const WHITESPACE_REGEX = /\s/

// Exported helper functions for Vim character classification
export const isVimWordChar = (ch: string): boolean =>
  VIM_WORD_CHAR_REGEX.test(ch)
export const isVimWhitespace = (ch: string): boolean =>
  WHITESPACE_REGEX.test(ch)
export const isVimPunctuation = (ch: string): boolean =>
  ch.length > 0 && !isVimWhitespace(ch) && !isVimWordChar(ch)

type WrappedText = string[]
type Position = {
  line: number
  column: number
}

/** densable 2.1.289 `st` — Pasted/Image/Audio/Truncated chips and IDE `[⧉ ...]` leading pills hop as one unit. */
const PLACEHOLDER_RE_SRC =
  '(?:\\[(?:Pasted text|Image|Audio|\\.\\.\\.Truncated text|✦ Team setup guide) #\\d+(?: \\+\\d+ lines)?\\.*\\]|\\[⧉ [^\\]\\n]+\\])'
const PLACEHOLDER_ENDING_RE = new RegExp(`${PLACEHOLDER_RE_SRC}$`)
const PLACEHOLDER_STARTING_RE = new RegExp(`^${PLACEHOLDER_RE_SRC}`)
const PLACEHOLDER_GLOBAL_RE = new RegExp(PLACEHOLDER_RE_SRC, 'g')
const PLACEHOLDER_TOKEN_BEFORE_RE = new RegExp(
  `(^|\\s)(${PLACEHOLDER_RE_SRC})$`,
)
/** densable 2.1.239 `TOE` — digit segments count as word-like. */
const WORD_LIKE_NUMBER_RE = /\p{N}/u
/** densable 2.1.239 `AOE` — readline words; punctuation separates. */
const READLINE_WORD_RE = /[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu

export class Cursor {
  readonly offset: number
  /**
   * Official 2.1.327 (#459): preserved visual column across consecutive
   * `up()` / `down()` moves over shorter or blank lines. Reset to undefined
   * on horizontal movement or edits.
   */
  readonly stickyColumn: number | undefined
  constructor(
    readonly measuredText: MeasuredText,
    offset: number = 0,
    readonly selection: number = 0,
    stickyColumn?: number,
  ) {
    // it's ok for the cursor to be 1 char beyond the end of the string
    this.offset = Math.max(0, Math.min(this.text.length, offset))
    this.stickyColumn = stickyColumn
  }

  static fromText(
    text: string,
    columns: number,
    offset: number = 0,
    selection: number = 0,
  ): Cursor {
    // make MeasuredText on less than columns width, to account for cursor
    return new Cursor(new MeasuredText(text, columns - 1), offset, selection)
  }

  getViewportStartLine(maxVisibleLines?: number): number {
    if (maxVisibleLines === undefined || maxVisibleLines <= 0) return 0
    const { line } = this.getPosition()
    const allLines = this.measuredText.getWrappedText()
    if (allLines.length <= maxVisibleLines) return 0
    const half = Math.floor(maxVisibleLines / 2)
    let startLine = Math.max(0, line - half)
    const endLine = Math.min(allLines.length, startLine + maxVisibleLines)
    if (endLine - startLine < maxVisibleLines) {
      startLine = Math.max(0, endLine - maxVisibleLines)
    }
    return startLine
  }

  getViewportLineRange(maxVisibleLines?: number): {
    startLine: number
    endLine: number
  } {
    const totalLines = this.measuredText.getWrappedLines().length
    const startLine = this.getViewportStartLine(maxVisibleLines)
    const endLine =
      maxVisibleLines !== undefined && maxVisibleLines > 0
        ? Math.min(totalLines, startLine + maxVisibleLines)
        : totalLines
    return { startLine, endLine }
  }

  getRenderedRowStartOffsets(maxVisibleLines?: number): number[] {
    const { startLine, endLine } = this.getViewportLineRange(maxVisibleLines)
    return this.measuredText
      .getWrappedLines()
      .slice(startLine, endLine)
      .map(line => line.displayStartOffset)
  }

  getViewportCharOffset(maxVisibleLines?: number): number {
    const startLine = this.getViewportStartLine(maxVisibleLines)
    if (startLine === 0) return 0
    const wrappedLines = this.measuredText.getWrappedLines()
    return wrappedLines[startLine]?.startOffset ?? 0
  }

  getViewportCharEnd(maxVisibleLines?: number): number {
    const startLine = this.getViewportStartLine(maxVisibleLines)
    const allLines = this.measuredText.getWrappedLines()
    if (maxVisibleLines === undefined || maxVisibleLines <= 0)
      return this.text.length
    const endLine = Math.min(allLines.length, startLine + maxVisibleLines)
    if (endLine >= allLines.length) return this.text.length
    return allLines[endLine]?.startOffset ?? this.text.length
  }

  render(
    cursorChar: string,
    mask: string,
    invert: (text: string) => string,
    ghostText?: { text: string; dim: (text: string) => string },
    maxVisibleLines?: number,
  ) {
    const { line, column } = this.getPosition()
    const allLines = this.measuredText.getWrappedText()

    const startLine = this.getViewportStartLine(maxVisibleLines)
    const endLine =
      maxVisibleLines !== undefined && maxVisibleLines > 0
        ? Math.min(allLines.length, startLine + maxVisibleLines)
        : allLines.length

    return allLines
      .slice(startLine, endLine)
      .map((text, i) => {
        const currentLine = i + startLine
        let displayText = text
        if (mask) {
          const graphemes = Array.from(getGraphemeSegmenter().segment(text))
          if (currentLine === allLines.length - 1) {
            // Last line: mask all but the trailing 6 chars so the user can
            // confirm they pasted the right thing without exposing the full token
            const visibleCount = Math.min(6, graphemes.length)
            const maskCount = graphemes.length - visibleCount
            const splitOffset =
              graphemes.length > visibleCount ? graphemes[maskCount]!.index : 0
            displayText = mask.repeat(maskCount) + text.slice(splitOffset)
          } else {
            // Earlier wrapped lines: fully mask. Previously only the last line
            // was masked, leaking the start of the token on narrow terminals
            // where the pasted OAuth code wraps across multiple lines.
            displayText = mask.repeat(graphemes.length)
          }
        }
        // looking for the line with the cursor
        if (line !== currentLine) return displayText.trimEnd()

        // Split the line into before/at/after cursor in a single pass over the
        // graphemes, accumulating display width until we reach the cursor column.
        // This replaces a two-pass approach (displayWidthToStringIndex + a second
        // segmenter pass) — the intermediate stringIndex from that approach is
        // always a grapheme boundary, so the "cursor in the middle of a
        // multi-codepoint character" branch was unreachable.
        let beforeCursor = ''
        let atCursor = cursorChar
        let afterCursor = ''
        let currentWidth = 0
        let cursorFound = false

        for (const { segment } of getGraphemeSegmenter().segment(displayText)) {
          if (cursorFound) {
            afterCursor += segment
            continue
          }
          const nextWidth = currentWidth + stringWidth(segment)
          if (nextWidth > column) {
            atCursor = segment
            cursorFound = true
          } else {
            currentWidth = nextWidth
            beforeCursor += segment
          }
        }

        // Only invert the cursor if we have a cursor character to show
        // When ghost text is present and cursor is at end, show first ghost char in cursor
        let renderedCursor: string
        let ghostSuffix = ''
        if (
          ghostText &&
          currentLine === allLines.length - 1 &&
          this.isAtEnd() &&
          ghostText.text.length > 0
        ) {
          // First ghost character goes in the inverted cursor (grapheme-safe)
          const firstGhostChar =
            firstGrapheme(ghostText.text) || ghostText.text[0]!
          renderedCursor = cursorChar ? invert(firstGhostChar) : firstGhostChar
          // Rest of ghost text is dimmed after cursor
          const ghostRest = ghostText.text.slice(firstGhostChar.length)
          if (ghostRest.length > 0) {
            ghostSuffix = ghostText.dim(ghostRest)
          }
        } else {
          renderedCursor = cursorChar ? invert(atCursor) : atCursor
        }

        return (
          beforeCursor + renderedCursor + ghostSuffix + afterCursor.trimEnd()
        )
      })
      .join('\n')
  }

  left(): Cursor {
    if (this.offset === 0) return this

    const chip = this.placeholderEndingAt(this.offset)
    if (chip) return new Cursor(this.measuredText, chip.start)

    const prevOffset = this.measuredText.prevOffset(this.offset)
    return new Cursor(this.measuredText, prevOffset)
  }

  right(): Cursor {
    if (this.offset >= this.text.length) return this

    const chip = this.placeholderStartingAt(this.offset)
    if (chip) return new Cursor(this.measuredText, chip.end)

    const nextOffset = this.measuredText.nextOffset(this.offset)
    return new Cursor(this.measuredText, Math.min(nextOffset, this.text.length))
  }

  placeholderEndingAt(offset: number): { start: number; end: number } | null {
    if (this.text[offset - 1] !== ']') return null
    const m = this.text.slice(0, offset).match(PLACEHOLDER_ENDING_RE)
    return m ? { start: offset - m[0].length, end: offset } : null
  }

  placeholderStartingAt(offset: number): { start: number; end: number } | null {
    if (this.text[offset] !== '[') return null
    const m = this.text.slice(offset).match(PLACEHOLDER_STARTING_RE)
    return m ? { start: offset, end: offset + m[0].length } : null
  }

  placeholderContaining(offset: number): { start: number; end: number } | null {
    PLACEHOLDER_GLOBAL_RE.lastIndex = 0
    for (const m of this.text.matchAll(PLACEHOLDER_GLOBAL_RE)) {
      const start = m.index
      const end = start + m[0].length
      if (offset > start && offset < end) return { start, end }
      if (start >= offset) break
    }
    return null
  }

  snapOutOfPlaceholder(offset: number, toward: 'start' | 'end'): number {
    const chip = this.placeholderContaining(offset)
    if (!chip) return offset
    return toward === 'start' ? chip.start : chip.end
  }

  /** @deprecated densable 2.1.239 — chips are placeholder*, not Image-only. */
  imageRefEndingAt(offset: number): { start: number; end: number } | null {
    return this.placeholderEndingAt(offset)
  }

  /** @deprecated densable 2.1.239 — chips are placeholder*, not Image-only. */
  imageRefStartingAt(offset: number): { start: number; end: number } | null {
    return this.placeholderStartingAt(offset)
  }

  /** @deprecated densable 2.1.239 — use snapOutOfPlaceholder. */
  snapOutOfImageRef(offset: number, toward: 'start' | 'end'): number {
    return this.snapOutOfPlaceholder(offset, toward)
  }

  up(preferredColumn?: number): Cursor {
    const { line, column: currentColumn } = this.getPosition()
    const targetColumn = preferredColumn ?? this.stickyColumn ?? currentColumn
    if (line === 0) {
      return this
    }

    const prevLine = this.measuredText.getWrappedText()[line - 1]
    if (prevLine === undefined) {
      return this
    }

    const prevLineDisplayWidth = stringWidth(prevLine)
    if (targetColumn > prevLineDisplayWidth) {
      const newOffset = this.getOffset({
        line: line - 1,
        column: prevLineDisplayWidth,
      })
      return new Cursor(this.measuredText, newOffset, 0, targetColumn)
    }

    const newOffset = this.getOffset({ line: line - 1, column: targetColumn })
    return new Cursor(this.measuredText, newOffset, 0, targetColumn)
  }

  down(preferredColumn?: number): Cursor {
    const { line, column: currentColumn } = this.getPosition()
    const targetColumn = preferredColumn ?? this.stickyColumn ?? currentColumn
    if (line >= this.measuredText.lineCount - 1) {
      return this
    }

    // If there is no next line, stay on the current line,
    // and let the caller handle it (e.g. for prompt input,
    // we move to the next history entry)
    const nextLine = this.measuredText.getWrappedText()[line + 1]
    if (nextLine === undefined) {
      return this
    }

    // If the target column is past the end of the next line,
    // move to the end of the next line while remembering targetColumn
    const nextLineDisplayWidth = stringWidth(nextLine)
    if (targetColumn > nextLineDisplayWidth) {
      const newOffset = this.getOffset({
        line: line + 1,
        column: nextLineDisplayWidth,
      })
      return new Cursor(this.measuredText, newOffset, 0, targetColumn)
    }

    // Otherwise, move to the target column on the next line
    const newOffset = this.getOffset({
      line: line + 1,
      column: targetColumn,
    })
    return new Cursor(this.measuredText, newOffset, 0, targetColumn)
  }

  /**
   * Move to the start of the current line (column 0).
   * This is the raw version used internally by startOfLine.
   */
  private startOfCurrentLine(): Cursor {
    const { line } = this.getPosition()
    return new Cursor(
      this.measuredText,
      this.getOffset({
        line,
        column: 0,
      }),
      0,
    )
  }

  startOfLine(): Cursor {
    const { line, column } = this.getPosition()

    // If already at start of line and not at first line, move to previous line
    if (column === 0 && line > 0) {
      return new Cursor(
        this.measuredText,
        this.getOffset({
          line: line - 1,
          column: 0,
        }),
        0,
      )
    }

    return this.startOfCurrentLine()
  }

  firstNonBlankInLine(): Cursor {
    const { line } = this.getPosition()
    const lineText = this.measuredText.getWrappedText()[line] || ''

    const match = lineText.match(/^\s*\S/)
    const column = match?.index ? match.index + match[0].length - 1 : 0
    const offset = this.getOffset({ line, column })

    return new Cursor(this.measuredText, offset, 0)
  }

  endOfLine(): Cursor {
    const { line } = this.getPosition()
    const column = this.measuredText.getLineLength(line)
    const offset = this.getOffset({ line, column })
    return new Cursor(this.measuredText, offset, 0)
  }

  // Helper methods for finding logical line boundaries
  private findLogicalLineStart(fromOffset: number = this.offset): number {
    if (fromOffset === 0) return 0
    const prevNewline = this.text.lastIndexOf('\n', fromOffset - 1)
    return prevNewline === -1 ? 0 : prevNewline + 1
  }

  private findLogicalLineEnd(fromOffset: number = this.offset): number {
    const nextNewline = this.text.indexOf('\n', fromOffset)
    return nextNewline === -1 ? this.text.length : nextNewline
  }

  // Helper to get logical line bounds for current position
  private getLogicalLineBounds(): { start: number; end: number } {
    return {
      start: this.findLogicalLineStart(),
      end: this.findLogicalLineEnd(),
    }
  }

  // Helper to create cursor with preserved column, clamped to line length
  // Snaps to grapheme boundary to avoid landing mid-grapheme
  private createCursorWithColumn(
    lineStart: number,
    lineEnd: number,
    targetColumn: number,
  ): Cursor {
    const lineLength = lineEnd - lineStart
    const clampedColumn = Math.min(targetColumn, lineLength)
    const rawOffset = lineStart + clampedColumn
    const offset = this.measuredText.snapToGraphemeBoundary(rawOffset)
    return new Cursor(this.measuredText, offset, 0)
  }

  endOfLogicalLine(): Cursor {
    return new Cursor(this.measuredText, this.findLogicalLineEnd(), 0)
  }

  lastCharInLogicalLine(): Cursor {
    const start = this.findLogicalLineStart()
    const end = this.findLogicalLineEnd()
    const offset = end > start ? this.measuredText.prevOffset(end) : start
    return new Cursor(this.measuredText, offset, 0)
  }

  startOfLogicalLine(): Cursor {
    return new Cursor(this.measuredText, this.findLogicalLineStart(), 0)
  }

  firstNonBlankInLogicalLine(): Cursor {
    const { start, end } = this.getLogicalLineBounds()
    const lineText = this.text.slice(start, end)
    const match = lineText.match(/\S/)
    const offset = start + (match?.index ?? 0)
    return new Cursor(this.measuredText, offset, 0)
  }

  upLogicalLine(): Cursor {
    const { start: currentStart } = this.getLogicalLineBounds()

    // At first line - stay at beginning
    if (currentStart === 0) {
      return new Cursor(this.measuredText, 0, 0)
    }

    // Calculate target column position
    const currentColumn = this.offset - currentStart

    // Find previous line bounds
    const prevLineEnd = currentStart - 1
    const prevLineStart = this.findLogicalLineStart(prevLineEnd)

    return this.createCursorWithColumn(
      prevLineStart,
      prevLineEnd,
      currentColumn,
    )
  }

  downLogicalLine(): Cursor {
    const { start: currentStart, end: currentEnd } = this.getLogicalLineBounds()

    // At last line - stay at end
    if (currentEnd >= this.text.length) {
      return new Cursor(this.measuredText, this.text.length, 0)
    }

    // Calculate target column position
    const currentColumn = this.offset - currentStart

    // Find next line bounds
    const nextLineStart = currentEnd + 1
    const nextLineEnd = this.findLogicalLineEnd(nextLineStart)

    return this.createCursorWithColumn(
      nextLineStart,
      nextLineEnd,
      currentColumn,
    )
  }

  // Vim word vs WORD movements:
  // - word (lowercase w/b/e): sequences of letters, digits, and underscores
  // - WORD (uppercase W/B/E): sequences of non-whitespace characters
  // For example, in "hello-world!", word movements see 3 words: "hello", "world", and nothing
  // But WORD movements see 1 WORD: "hello-world!"

  nextWord(): Cursor {
    if (this.isAtEnd()) {
      return this
    }

    const chip =
      this.placeholderStartingAt(this.offset) ??
      this.placeholderContaining(this.offset)
    if (chip) return new Cursor(this.measuredText, chip.end)

    const wordBoundaries = this.measuredText.getWordBoundaries()
    for (const boundary of wordBoundaries) {
      if (boundary.isWordLike && boundary.start > this.offset) {
        const snapped = this.snapOutOfPlaceholder(boundary.start, 'end')
        return new Cursor(this.measuredText, snapped)
      }
    }

    return new Cursor(this.measuredText, this.text.length)
  }

  /** densable 2.1.239 readline Alt+F / Ctrl·Option+→ — stop at word end. */
  forwardWord(): Cursor {
    if (this.isAtEnd()) return this
    const chip =
      this.placeholderStartingAt(this.offset) ??
      this.placeholderContaining(this.offset)
    if (chip) return new Cursor(this.measuredText, chip.end)
    for (const boundary of this.measuredText.getReadlineWordBoundaries()) {
      if (boundary.end > this.offset) {
        const snapped = this.snapOutOfPlaceholder(boundary.end, 'end')
        return new Cursor(this.measuredText, snapped)
      }
    }
    return new Cursor(this.measuredText, this.text.length)
  }

  /** densable 2.1.239 readline Alt+B / Ctrl·Option+←. */
  backwardWord(): Cursor {
    if (this.isAtStart()) return this
    const chip =
      this.placeholderEndingAt(this.offset) ??
      this.placeholderContaining(this.offset)
    if (chip) return new Cursor(this.measuredText, chip.start)
    const bounds = this.measuredText.getReadlineWordBoundaries()
    for (let i = bounds.length - 1; i >= 0; i--) {
      const boundary = bounds[i]
      if (boundary && boundary.start < this.offset) {
        const snapped = this.snapOutOfPlaceholder(boundary.start, 'start')
        return new Cursor(this.measuredText, snapped)
      }
    }
    return new Cursor(this.measuredText, 0)
  }

  killWord(): { cursor: Cursor; killed: string } {
    const next = this.forwardWord()
    if (next.offset === this.offset) return { cursor: this, killed: '' }
    return this.killRange(this.offset, next.offset)
  }

  backwardKillWord(): { cursor: Cursor; killed: string } {
    const prev = this.backwardWord()
    if (prev.offset === this.offset) return { cursor: this, killed: '' }
    return this.killRange(prev.offset, this.offset)
  }

  endOfWord(): Cursor {
    if (this.isAtEnd()) {
      return this
    }

    // Use Intl.Segmenter for proper word boundary detection (including CJK)
    const wordBoundaries = this.measuredText.getWordBoundaries()

    // Find the current word boundary we're in
    for (const boundary of wordBoundaries) {
      if (!boundary.isWordLike) continue

      // If we're inside this word but NOT at the last character
      if (this.offset >= boundary.start && this.offset < boundary.end - 1) {
        // Move to end of this word (last character position)
        return new Cursor(this.measuredText, boundary.end - 1)
      }

      // If we're at the last character of a word (end - 1), find the next word's end
      if (this.offset === boundary.end - 1) {
        // Find next word
        for (const nextBoundary of wordBoundaries) {
          if (nextBoundary.isWordLike && nextBoundary.start > this.offset) {
            return new Cursor(this.measuredText, nextBoundary.end - 1)
          }
        }
        return this
      }
    }

    // If not in a word, find the next word and go to its end
    for (const boundary of wordBoundaries) {
      if (boundary.isWordLike && boundary.start > this.offset) {
        return new Cursor(this.measuredText, boundary.end - 1)
      }
    }

    return this
  }

  prevWord(): Cursor {
    if (this.isAtStart()) {
      return this
    }

    const ending = this.placeholderEndingAt(this.offset)
    if (ending) return new Cursor(this.measuredText, ending.start)
    const containing = this.placeholderContaining(this.offset)
    if (containing) return new Cursor(this.measuredText, containing.start)

    const wordBoundaries = this.measuredText.getWordBoundaries()
    let prevWordStart: number | null = null

    for (const boundary of wordBoundaries) {
      if (!boundary.isWordLike) continue

      if (boundary.start < this.offset) {
        if (this.offset > boundary.start && this.offset <= boundary.end) {
          const snapped = this.snapOutOfPlaceholder(boundary.start, 'start')
          return new Cursor(this.measuredText, snapped)
        }
        prevWordStart = boundary.start
      }
    }

    if (prevWordStart !== null) {
      const snapped = this.snapOutOfPlaceholder(prevWordStart, 'start')
      return new Cursor(this.measuredText, snapped)
    }

    return new Cursor(this.measuredText, 0)
  }

  // Vim-specific word methods
  // In Vim, a "word" is either:
  // 1. A sequence of word characters (letters, digits, underscore) - including Unicode
  // 2. A sequence of non-blank, non-word characters (punctuation/symbols)

  nextVimWord(): Cursor {
    if (this.isAtEnd()) {
      return this
    }

    const chip =
      this.placeholderStartingAt(this.offset) ??
      this.placeholderContaining(this.offset)
    if (chip) {
      return new Cursor(this.measuredText, this.skipBlanks(chip.end))
    }

    let pos = this.offset
    const advance = (p: number): number => this.measuredText.nextOffset(p)

    const currentGrapheme = this.graphemeAt(pos)
    if (!currentGrapheme) {
      return this
    }

    if (this.isOnEmptyLine(pos)) {
      pos = advance(pos)
    } else if (isVimWordChar(currentGrapheme)) {
      while (pos < this.text.length && isVimWordChar(this.graphemeAt(pos))) {
        pos = advance(pos)
      }
    } else if (isVimPunctuation(currentGrapheme)) {
      while (pos < this.text.length && isVimPunctuation(this.graphemeAt(pos))) {
        pos = advance(pos)
      }
    }

    return new Cursor(
      this.measuredText,
      this.snapOutOfPlaceholder(this.skipBlanks(pos), 'end'),
    )
  }

  private skipBlanks(pos: number): number {
    let p = pos
    while (
      p < this.text.length &&
      WHITESPACE_REGEX.test(this.graphemeAt(p)) &&
      !this.isOnEmptyLine(p)
    ) {
      p = this.measuredText.nextOffset(p)
    }
    return p
  }

  isOnEmptyLine(offset: number): boolean {
    return (
      this.text[offset] === '\n' &&
      (offset === 0 || this.text[offset - 1] === '\n')
    )
  }

  endOfVimWord(): Cursor {
    if (this.isAtEnd()) {
      return this
    }

    const chip =
      this.placeholderStartingAt(this.offset) ??
      this.placeholderContaining(this.offset)
    if (chip && this.offset < chip.end - 1) {
      return new Cursor(this.measuredText, chip.end - 1)
    }

    const text = this.text
    let pos = this.offset
    const advance = (p: number): number => this.measuredText.nextOffset(p)

    if (this.graphemeAt(pos) === '') {
      return this
    }

    pos = advance(pos)

    while (pos < text.length && WHITESPACE_REGEX.test(this.graphemeAt(pos))) {
      pos = advance(pos)
    }

    if (pos >= text.length) {
      return new Cursor(this.measuredText, text.length)
    }

    const charAtPos = this.graphemeAt(pos)
    if (isVimWordChar(charAtPos)) {
      while (pos < text.length) {
        const nextPos = advance(pos)
        if (nextPos >= text.length || !isVimWordChar(this.graphemeAt(nextPos)))
          break
        pos = nextPos
      }
    } else if (isVimPunctuation(charAtPos)) {
      while (pos < text.length) {
        const nextPos = advance(pos)
        if (
          nextPos >= text.length ||
          !isVimPunctuation(this.graphemeAt(nextPos))
        )
          break
        pos = nextPos
      }
    }

    const endChip =
      this.placeholderStartingAt(pos) ?? this.placeholderContaining(pos)
    if (endChip) {
      pos = endChip.end - 1
    }

    return new Cursor(this.measuredText, pos)
  }

  prevVimWord(): Cursor {
    if (this.isAtStart()) {
      return this
    }

    const endChip = this.placeholderEndingAt(this.offset)
    if (endChip) return new Cursor(this.measuredText, endChip.start)
    const inChip = this.placeholderContaining(this.offset)
    if (inChip) return new Cursor(this.measuredText, inChip.start)

    let pos = this.offset
    const retreat = (p: number): number => this.measuredText.prevOffset(p)

    pos = retreat(pos)

    while (pos > 0 && WHITESPACE_REGEX.test(this.graphemeAt(pos))) {
      pos = retreat(pos)
    }

    // At position 0 with whitespace means no previous word exists, go to start
    if (pos === 0 && WHITESPACE_REGEX.test(this.graphemeAt(0))) {
      return new Cursor(this.measuredText, 0)
    }

    const charAtPos = this.graphemeAt(pos)
    if (isVimWordChar(charAtPos)) {
      while (pos > 0) {
        const prevPos = retreat(pos)
        if (!isVimWordChar(this.graphemeAt(prevPos))) break
        pos = prevPos
      }
    } else if (isVimPunctuation(charAtPos)) {
      while (pos > 0) {
        const prevPos = retreat(pos)
        if (!isVimPunctuation(this.graphemeAt(prevPos))) break
        pos = prevPos
      }
    }

    return new Cursor(
      this.measuredText,
      this.snapOutOfPlaceholder(pos, 'start'),
    )
  }

  nextWORD(): Cursor {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let nextCursor: Cursor = this
    if (this.isOnEmptyLine(this.offset)) {
      nextCursor = nextCursor.right()
    } else {
      // If we're on a non-whitespace character, move to the next whitespace
      while (!nextCursor.isOverWhitespace() && !nextCursor.isAtEnd()) {
        nextCursor = nextCursor.right()
      }
    }
    // now move to the next non-whitespace character (stopping on empty lines)
    while (
      nextCursor.isOverWhitespace() &&
      !nextCursor.isAtEnd() &&
      !this.isOnEmptyLine(nextCursor.offset)
    ) {
      nextCursor = nextCursor.right()
    }
    return nextCursor
  }

  endOfWORD(): Cursor {
    if (this.isAtEnd()) {
      return this
    }

    const chip =
      this.placeholderStartingAt(this.offset) ??
      this.placeholderContaining(this.offset)
    if (chip && this.offset < chip.end - 1) {
      return new Cursor(this.measuredText, chip.end - 1)
    }

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let cursor: Cursor = this

    // Check if we're already at the end of a WORD
    // (current character is non-whitespace, but next character is whitespace or we're at the end)
    const atEndOfWORD =
      !cursor.isOverWhitespace() &&
      (cursor.right().isOverWhitespace() || cursor.right().isAtEnd())

    if (atEndOfWORD) {
      // We're already at the end of a WORD, move to the next WORD
      cursor = cursor.right()
      return cursor.endOfWORD()
    }

    // If we're on a whitespace character, find the next WORD
    if (cursor.isOverWhitespace()) {
      cursor = cursor.nextWORD()
      const startChip = cursor.placeholderStartingAt(cursor.offset)
      if (startChip) {
        return new Cursor(this.measuredText, startChip.end - 1)
      }
    }

    // Now move to the end of the current WORD
    while (!cursor.right().isOverWhitespace() && !cursor.isAtEnd()) {
      cursor = cursor.right()
    }

    return cursor
  }

  prevWORD(): Cursor {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let cursor: Cursor = this

    // if we are already at the beginning of a WORD, step off it
    if (cursor.left().isOverWhitespace()) {
      cursor = cursor.left()
    }

    // Move left over any whitespace characters
    while (cursor.isOverWhitespace() && !cursor.isAtStart()) {
      cursor = cursor.left()
    }

    // If we're over a non-whitespace character, move to the start of this WORD
    if (!cursor.isOverWhitespace()) {
      while (!cursor.left().isOverWhitespace() && !cursor.isAtStart()) {
        cursor = cursor.left()
      }
    }

    return cursor
  }

  modifyText(end: Cursor, insertString: string = ''): Cursor {
    const startOffset = this.offset
    const endOffset = end.offset

    const prefixAndInsert = this.text.slice(0, startOffset) + insertString
    const newText = prefixAndInsert + this.text.slice(endOffset)
    const normalizedOffset = prefixAndInsert.normalize('NFC').length
    const next = Cursor.fromText(newText, this.columns, normalizedOffset)
    const mergedAcrossBoundary =
      normalizedOffset !== startOffset + insertString.normalize('NFC').length
    const { measuredText, offset } = next
    if (
      mergedAcrossBoundary &&
      measuredText.snapToGraphemeBoundary(offset) !== offset
    ) {
      return new Cursor(measuredText, measuredText.nextOffset(offset))
    }
    return next
  }

  insert(insertString: string): Cursor {
    const newCursor = this.modifyText(this, insertString)
    return newCursor
  }

  del(): Cursor {
    if (this.isAtEnd()) {
      return this
    }
    return this.modifyText(this.right())
  }

  /**
   * densable 2.1.238 `backspaceH` — same body as classic backspace; renamed so
   * Ctrl+H / Backspace callers share one symbol (no invent burst coalescer).
   */
  backspaceH(): Cursor {
    if (this.isAtStart()) {
      return this
    }
    return this.left().modifyText(this)
  }

  /** @deprecated Use backspaceH — kept as alias for any residual callers. */
  backspace(): Cursor {
    return this.backspaceH()
  }

  deleteToLineStart(): { cursor: Cursor; killed: string } {
    // If cursor is right after a newline (at start of line), delete just that
    // newline — symmetric with deleteToLineEnd's newline handling. This lets
    // repeated ctrl+u clear across lines.
    if (this.offset > 0 && this.text[this.offset - 1] === '\n') {
      return { cursor: this.left().modifyText(this), killed: '\n' }
    }

    // Use startOfLine() so that at column 0 of a wrapped visual line,
    // the cursor moves to the previous visual line's start instead of
    // getting stuck.
    return this.killRange(this.startOfLine().offset, this.offset)
  }

  deleteToLineEnd(): { cursor: Cursor; killed: string } {
    // If cursor is on a newline character, delete just that character
    if (this.text[this.offset] === '\n') {
      return { cursor: this.modifyText(this.right()), killed: '\n' }
    }

    return this.killRange(this.offset, this.endOfLine().offset)
  }

  deleteToLogicalLineEnd(): Cursor {
    // If cursor is on a newline character, delete just that character
    if (this.text[this.offset] === '\n') {
      return this.modifyText(this.right())
    }

    return this.killRange(this.offset, this.endOfLogicalLine().offset).cursor
  }

  deleteWordBefore(): { cursor: Cursor; killed: string } {
    if (this.isAtStart()) {
      return { cursor: this, killed: '' }
    }
    return this.killRange(this.prevWord().offset, this.offset)
  }

  /**
   * densable 2.1.238 — readline/Bash WORD delete (whitespace-delimited).
   * Used when settings.keybindingFlavor === "readline" for Ctrl+W only.
   */
  deleteWORDBefore(): { cursor: Cursor; killed: string } {
    if (this.isAtStart()) {
      return { cursor: this, killed: '' }
    }
    return this.killRange(this.prevWORD().offset, this.offset)
  }

  killRange(start: number, end: number): { cursor: Cursor; killed: string } {
    const from = this.snapOutOfPlaceholder(start, 'start')
    const to = this.snapOutOfPlaceholder(end, 'end')
    const startCursor = new Cursor(this.measuredText, from)
    const endCursor = new Cursor(this.measuredText, to)
    return {
      cursor: startCursor.modifyText(endCursor),
      killed: this.text.slice(from, to),
    }
  }

  /**
   * Deletes a token before the cursor if one exists.
   * Supports pasted text refs: [Pasted text #1], [Pasted text #1 +10 lines],
   * [...Truncated text #1 +10 lines...]
   *
   * Note: @mentions are NOT tokenized since users may want to correct typos
   * in file paths. Use Ctrl/Cmd+backspace for word-deletion on mentions.
   *
   * Returns null if no token found at cursor position.
   * Only triggers when cursor is at end of token (followed by whitespace or EOL).
   */
  deleteTokenBefore(): Cursor | null {
    // Cursor at chip.start is the "selected" state — backspace deletes the
    // chip forward, not the char before it.
    const chipAfter = this.placeholderStartingAt(this.offset)
    if (chipAfter) {
      const end =
        this.text[chipAfter.end] === ' ' ? chipAfter.end + 1 : chipAfter.end
      return this.modifyText(new Cursor(this.measuredText, end))
    }

    if (this.isAtStart()) {
      return null
    }

    // Only trigger if cursor is at a word boundary (whitespace or end of string after cursor)
    const charAfter = this.text[this.offset]
    if (charAfter !== undefined && !/\s/.test(charAfter)) {
      return null
    }

    const textBefore = this.text.slice(0, this.offset)

    // densable 2.1.289 — match all PLACEHOLDER_RE_SRC chips atomically
    const pasteMatch = textBefore.match(PLACEHOLDER_TOKEN_BEFORE_RE)
    if (pasteMatch) {
      const matchStart = pasteMatch.index! + pasteMatch[1]!.length
      return new Cursor(this.measuredText, matchStart).modifyText(this)
    }

    return null
  }

  deleteWordAfter(): Cursor {
    if (this.isAtEnd()) {
      return this
    }

    return this.killRange(this.offset, this.nextWord().offset).cursor
  }

  private graphemeAt(pos: number): string {
    if (pos >= this.text.length) return ''
    const nextOff = this.measuredText.nextOffset(pos)
    return this.text.slice(pos, nextOff)
  }

  private isOverWhitespace(): boolean {
    const currentChar = this.text[this.offset] ?? ''
    return /\s/.test(currentChar)
  }

  equals(other: Cursor): boolean {
    return (
      this.offset === other.offset && this.measuredText === other.measuredText
    )
  }

  isAtStart(): boolean {
    return this.offset === 0
  }
  isAtEnd(): boolean {
    return this.offset >= this.text.length
  }

  startOfFirstLine(): Cursor {
    // Go to the very beginning of the text (first character of first line)
    return new Cursor(this.measuredText, 0, 0)
  }

  startOfLastLine(): Cursor {
    // Go to the beginning of the last line
    const lastNewlineIndex = this.text.lastIndexOf('\n')

    if (lastNewlineIndex === -1) {
      // If there are no newlines, the text is a single line
      return this.startOfLine()
    }

    // Position after the last newline character
    return new Cursor(this.measuredText, lastNewlineIndex + 1, 0)
  }

  goToLine(lineNumber: number): Cursor {
    // Go to the beginning of the specified logical line (1-indexed, like vim)
    // Uses logical lines (separated by \n), not wrapped display lines
    const lines = this.text.split('\n')
    const targetLine = Math.min(Math.max(0, lineNumber - 1), lines.length - 1)
    let offset = 0
    for (let i = 0; i < targetLine; i++) {
      offset += (lines[i]?.length ?? 0) + 1 // +1 for newline
    }
    return new Cursor(this.measuredText, offset, 0)
  }

  endOfFile(): Cursor {
    return new Cursor(this.measuredText, this.text.length, 0)
  }

  public get text(): string {
    return this.measuredText.text
  }

  private get columns(): number {
    return this.measuredText.columns + 1
  }

  getPosition(): Position {
    return this.measuredText.getPositionFromOffset(this.offset)
  }

  private getOffset(position: Position): number {
    return this.measuredText.getOffsetFromPosition(position)
  }

  /**
   * Find a character using vim f/F/t/T semantics.
   *
   * @param char - The character to find
   * @param type - 'f' (forward to), 'F' (backward to), 't' (forward till), 'T' (backward till)
   * @param count - Find the Nth occurrence
   * @returns The target offset, or null if not found
   */
  findCharacter(
    char: string,
    type: 'f' | 'F' | 't' | 'T',
    count: number = 1,
  ): number | null {
    const text = this.text
    const forward = type === 'f' || type === 't'
    const till = type === 't' || type === 'T'
    let found = 0

    if (forward) {
      const lineEnd = this.findLogicalLineEnd()
      let pos = this.measuredText.nextOffset(this.offset)
      while (pos < lineEnd) {
        const grapheme = this.graphemeAt(pos)
        if (grapheme === char) {
          found++
          if (found === count) {
            return till
              ? Math.max(this.offset, this.measuredText.prevOffset(pos))
              : pos
          }
        }
        pos = this.measuredText.nextOffset(pos)
      }
    } else {
      const lineStart = this.findLogicalLineStart()
      if (this.offset <= lineStart) return null
      let pos = this.measuredText.prevOffset(this.offset)
      while (pos >= lineStart) {
        const grapheme = this.graphemeAt(pos)
        if (grapheme === char) {
          found++
          if (found === count) {
            return till
              ? Math.min(this.offset, this.measuredText.nextOffset(pos))
              : pos
          }
        }
        if (pos === lineStart) break
        pos = this.measuredText.prevOffset(pos)
      }
    }

    return null
  }
}

class WrappedLine {
  public readonly displayText: string
  public readonly displayStartOffset: number

  constructor(
    public readonly text: string,
    public readonly startOffset: number,
    public readonly isPrecededByNewline: boolean,
    public readonly endsWithNewline: boolean = false,
  ) {
    this.displayText = isPrecededByNewline ? text : text.trimStart()
    this.displayStartOffset =
      startOffset + (text.length - this.displayText.length)
  }

  equals(other: WrappedLine): boolean {
    return this.text === other.text && this.startOffset === other.startOffset
  }

  get length(): number {
    return this.text.length + (this.endsWithNewline ? 1 : 0)
  }
}

export class MeasuredText {
  private _wrappedLines?: WrappedLine[]
  public readonly text: string
  private navigationCache: Map<string, number>
  private graphemeBoundaries?: number[]

  constructor(
    text: string,
    readonly columns: number,
  ) {
    this.text = text.normalize('NFC')
    this.navigationCache = new Map()
  }

  /**
   * Lazily computes and caches wrapped lines.
   * This expensive operation is deferred until actually needed.
   */
  private get wrappedLines(): WrappedLine[] {
    if (!this._wrappedLines) {
      this._wrappedLines = this.measureWrappedText()
    }
    return this._wrappedLines
  }

  private getGraphemeBoundaries(): number[] {
    if (!this.graphemeBoundaries) {
      this.graphemeBoundaries = []
      for (const { index } of getGraphemeSegmenter().segment(this.text)) {
        this.graphemeBoundaries.push(index)
      }
      // Add the end of text as a boundary
      this.graphemeBoundaries.push(this.text.length)
    }
    return this.graphemeBoundaries
  }

  private wordBoundariesCache?: Array<{
    start: number
    end: number
    isWordLike: boolean
  }>

  /**
   * Get word boundaries using Intl.Segmenter for proper Unicode word segmentation.
   * This correctly handles CJK (Chinese, Japanese, Korean) text where each character
   * is typically its own word, as well as scripts that use spaces between words.
   */
  public getWordBoundaries(): Array<{
    start: number
    end: number
    isWordLike: boolean
  }> {
    if (!this.wordBoundariesCache) {
      this.wordBoundariesCache = []
      for (const segment of getWordSegmenter().segment(this.text)) {
        this.wordBoundariesCache.push({
          start: segment.index,
          end: segment.index + segment.segment.length,
          isWordLike:
            (segment.isWordLike ?? false) ||
            WORD_LIKE_NUMBER_RE.test(segment.segment),
        })
      }
    }
    return this.wordBoundariesCache
  }

  private readlineWordBoundariesCache?: Array<{ start: number; end: number }>

  /**
   * densable 2.1.239 — readline word bounds. Punctuation separates words
   * (`foo,bar` / `foo.bar` are two words).
   */
  public getReadlineWordBoundaries(): Array<{ start: number; end: number }> {
    if (!this.readlineWordBoundariesCache) {
      const out: Array<{ start: number; end: number }> = []
      let prevSnapExpanded = false
      for (const boundary of this.getWordBoundaries()) {
        const slice = this.text.slice(boundary.start, boundary.end)
        READLINE_WORD_RE.lastIndex = 0
        for (const match of slice.matchAll(READLINE_WORD_RE)) {
          const rawStart = boundary.start + (match.index ?? 0)
          const start = this.snapToGraphemeBoundary(rawStart)
          const rawEnd = rawStart + match[0].length
          const snappedEnd = this.snapToGraphemeBoundary(rawEnd)
          const end =
            snappedEnd === rawEnd ? rawEnd : this.nextOffset(snappedEnd)
          const last = out.at(-1)
          if (
            last &&
            (start < last.end || (start === last.end && prevSnapExpanded))
          ) {
            last.end = Math.max(last.end, end)
          } else {
            out.push({ start, end })
          }
          prevSnapExpanded = end !== rawEnd
        }
      }
      this.readlineWordBoundariesCache = out
    }
    return this.readlineWordBoundariesCache
  }

  /**
   * Binary search for boundaries.
   * @param boundaries: Sorted array of boundaries
   * @param target: Target offset
   * @param findNext: If true, finds first boundary > target. If false, finds last boundary < target.
   * @returns The found boundary index, or appropriate default
   */
  private binarySearchBoundary(
    boundaries: number[],
    target: number,
    findNext: boolean,
  ): number {
    let left = 0
    let right = boundaries.length - 1
    let result = findNext ? this.text.length : 0

    while (left <= right) {
      const mid = Math.floor((left + right) / 2)
      const boundary = boundaries[mid]
      if (boundary === undefined) break

      if (findNext) {
        if (boundary > target) {
          result = boundary
          right = mid - 1
        } else {
          left = mid + 1
        }
      } else {
        if (boundary < target) {
          result = boundary
          left = mid + 1
        } else {
          right = mid - 1
        }
      }
    }

    return result
  }

  // Convert string index to display width
  public stringIndexToDisplayWidth(text: string, index: number): number {
    if (index <= 0) return 0
    if (index >= text.length) return stringWidth(text)
    return stringWidth(text.substring(0, index))
  }

  // Convert display width to string index
  public displayWidthToStringIndex(text: string, targetWidth: number): number {
    if (targetWidth <= 0) return 0
    if (!text) return 0

    // If the text matches our text, use the precomputed graphemes
    if (text === this.text) {
      return this.offsetAtDisplayWidth(targetWidth)
    }

    // Otherwise compute on the fly
    let currentWidth = 0
    let currentOffset = 0

    for (const { segment, index } of getGraphemeSegmenter().segment(text)) {
      const segmentWidth = stringWidth(segment)

      if (currentWidth + segmentWidth > targetWidth) {
        break
      }

      currentWidth += segmentWidth
      currentOffset = index + segment.length
    }

    return currentOffset
  }

  /**
   * Find the string offset that corresponds to a target display width.
   */
  private offsetAtDisplayWidth(targetWidth: number): number {
    if (targetWidth <= 0) return 0

    let currentWidth = 0
    const boundaries = this.getGraphemeBoundaries()

    // Iterate through grapheme boundaries
    for (let i = 0; i < boundaries.length - 1; i++) {
      const start = boundaries[i]
      const end = boundaries[i + 1]
      if (start === undefined || end === undefined) continue
      const segment = this.text.substring(start, end)
      const segmentWidth = stringWidth(segment)

      if (currentWidth + segmentWidth > targetWidth) {
        return start
      }
      currentWidth += segmentWidth
    }

    return this.text.length
  }

  private measureWrappedText(): WrappedLine[] {
    // Official 2.1.326 (#144, 328 `Or`/`Bn`/`Er`): sanitize control/escape
    // chars to equal-length U+2060 before wrapAnsi, verify exact sequential
    // slice alignment against `sanitized` at every row, and fall back to
    // grapheme-exact wrapping whenever wrapAnsi shifts/drops any character.
    // Prevents Up, Down, End, and mouse clicks from landing on the wrong row.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ESC/C1 control match
    const CTRL_RE = /[\u001b\u0080-\u009f]/g
    const WORD_JOINER = '\u2060'
    const sanitized =
      this.text.search(CTRL_RE) === -1
        ? this.text
        : this.text.replace(CTRL_RE, WORD_JOINER)

    const wrapByGraphemes = (): WrappedLine[] => {
      const rows: WrappedLine[] = []
      const cols = Math.max(1, this.columns)
      let baseOffset = 0
      const logicalLines = this.text.split(/\r\n|[\n\r]/)
      for (const logical of logicalLines) {
        let segStart = 0
        let colWidth = 0
        for (const { segment, index } of getGraphemeSegmenter().segment(
          logical,
        )) {
          const w = stringWidth(segment)
          if (colWidth + w > cols && index > segStart) {
            rows.push(
              new WrappedLine(
                logical.slice(segStart, index),
                baseOffset + segStart,
                segStart === 0,
                false,
              ),
            )
            segStart = index
            colWidth = 0
          }
          colWidth += w
        }
        const lineEnd = baseOffset + logical.length
        const nlLen = this.text.startsWith('\r\n', lineEnd)
          ? 2
          : lineEnd < this.text.length
            ? 1
            : 0
        rows.push(
          new WrappedLine(
            logical.slice(segStart),
            baseOffset + segStart,
            segStart === 0,
            nlLen > 0,
          ),
        )
        baseOffset = lineEnd + nlLen
      }
      return rows
    }

    const wrappedParts = wrapAnsi(sanitized, this.columns, {
      hard: true,
      trim: false,
    }).split('\n')

    const wrappedLines: WrappedLine[] = []
    let cursor = 0
    let precededByNewline = true

    for (const part of wrappedParts) {
      if (!sanitized.startsWith(part, cursor)) {
        return wrapByGraphemes()
      }
      const next = cursor + part.length
      const nlLen = sanitized.startsWith('\r\n', next)
        ? 2
        : sanitized[next] === '\n' || sanitized[next] === '\r'
          ? 1
          : 0
      wrappedLines.push(
        new WrappedLine(
          this.text.slice(cursor, next),
          cursor,
          precededByNewline,
          nlLen > 0,
        ),
      )
      precededByNewline = nlLen > 0
      cursor = next + nlLen
    }

    return cursor === this.text.length ? wrappedLines : wrapByGraphemes()
  }

  public getWrappedText(): WrappedText {
    return this.wrappedLines.map(line => line.displayText)
  }

  public getWrappedLines(): WrappedLine[] {
    return this.wrappedLines
  }

  private getLine(line: number): WrappedLine {
    const lines = this.wrappedLines
    return lines[Math.max(0, Math.min(line, lines.length - 1))]!
  }

  public getOffsetFromPosition(position: Position): number {
    const wrappedLine = this.getLine(position.line)

    // Handle blank lines specially
    if (wrappedLine.text.length === 0 && wrappedLine.endsWithNewline) {
      return wrappedLine.startOffset
    }

    // Account for leading whitespace trimmed on soft-wrapped continuation lines.
    // Official 2.1.334 (#482): position.column is measured against displayText,
    // not raw text, so convert column -> UTF-16 offset on displayText first and
    // then add the trimmed prefix length (handles full-width spaces U+3000 whose
    // display width is 2 while UTF-16 length is 1).
    const leadingWhitespace =
      wrappedLine.displayStartOffset - wrappedLine.startOffset
    const stringIndex =
      leadingWhitespace +
      this.displayWidthToStringIndex(wrappedLine.displayText, position.column)

    // Calculate the actual offset
    const offset = wrappedLine.startOffset + stringIndex

    // For normal lines
    const lineEnd = wrappedLine.startOffset + wrappedLine.text.length

    // Don't allow going past the end of the current line into the next line
    // unless we're at the very end of the text
    let maxOffset = lineEnd
    const lineDisplayWidth = stringWidth(wrappedLine.text)
    if (wrappedLine.endsWithNewline && position.column > lineDisplayWidth) {
      // Allow positioning after the newline
      maxOffset = lineEnd + 1
    }

    return this.snapToGraphemeBoundary(Math.min(offset, maxOffset))
  }

  public getLineLength(line: number): number {
    const wrappedLine = this.getLine(line)
    return stringWidth(wrappedLine.text)
  }

  public getPositionFromOffset(offset: number): Position {
    const lines = this.wrappedLines
    for (let line = 0; line < lines.length; line++) {
      const currentLine = lines[line]!
      const nextLine = lines[line + 1]
      if (
        offset >= currentLine.startOffset &&
        (!nextLine || offset < nextLine.startOffset)
      ) {
        // Calculate string position within the line
        const stringPosInLine = offset - currentLine.startOffset

        // Handle leading whitespace for wrapped lines
        let displayColumn: number
        if (currentLine.isPrecededByNewline) {
          // For lines preceded by newline, calculate display width directly
          displayColumn = this.stringIndexToDisplayWidth(
            currentLine.text,
            stringPosInLine,
          )
        } else {
          // For wrapped lines, we need to account for trimmed whitespace
          const leadingWhitespace =
            currentLine.displayStartOffset - currentLine.startOffset
          if (stringPosInLine < leadingWhitespace) {
            // Cursor is in the trimmed whitespace area, position at start
            displayColumn = 0
          } else {
            // Calculate display width from the trimmed text
            const posInTrimmed = stringPosInLine - leadingWhitespace
            displayColumn = this.stringIndexToDisplayWidth(
              currentLine.displayText,
              posInTrimmed,
            )
          }
        }

        return {
          line,
          column: Math.max(0, displayColumn),
        }
      }
    }

    // If we're past the last character, return the end of the last line
    const line = lines.length - 1
    const lastLine = this.wrappedLines[line]!
    return {
      line,
      column: stringWidth(lastLine.text),
    }
  }

  public get lineCount(): number {
    return this.wrappedLines.length
  }

  private withCache<T>(key: string, compute: () => T): T {
    const cached = this.navigationCache.get(key)
    if (cached !== undefined) return cached as T

    const result = compute()
    this.navigationCache.set(key, result as number)
    return result
  }

  nextOffset(offset: number): number {
    return this.withCache(`next:${offset}`, () => {
      const boundaries = this.getGraphemeBoundaries()
      return this.binarySearchBoundary(boundaries, offset, true)
    })
  }

  prevOffset(offset: number): number {
    if (offset <= 0) return 0

    return this.withCache(`prev:${offset}`, () => {
      const boundaries = this.getGraphemeBoundaries()
      return this.binarySearchBoundary(boundaries, offset, false)
    })
  }

  /**
   * Snap an arbitrary code-unit offset to the start of the containing grapheme.
   * If offset is already on a boundary, returns it unchanged.
   */
  snapToGraphemeBoundary(offset: number): number {
    if (offset <= 0) return 0
    if (offset >= this.text.length) return this.text.length
    const boundaries = this.getGraphemeBoundaries()
    // Binary search for largest boundary <= offset
    let lo = 0
    let hi = boundaries.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (boundaries[mid]! <= offset) lo = mid
      else hi = mid - 1
    }
    return boundaries[lo]!
  }
}

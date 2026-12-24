/**
 * Text selection state for fullscreen mode.
 *
 * Tracks a linear selection in screen-buffer coordinates (0-indexed col/row).
 * Selection is line-based: cells from (startCol, startRow) through
 * (endCol, endRow) inclusive, wrapping across line boundaries. This matches
 * terminal-native selection behavior (not rectangular/block).
 *
 * The selection is stored as ANCHOR (where the drag started) + FOCUS (where
 * the cursor is now). The rendered highlight normalizes to start ≤ end.
 */

import type { DOMElement } from './dom.js'
import { hitTest } from './hit-test.js'
import { clamp } from './layout/geometry.js'
import { LayoutEdge } from './layout/node.js'
import type { Screen, StylePool } from './screen.js'
import { CellWidth, cellAt, cellAtIndex, setCellStyleId } from './screen.js'
import {
  hasElidedSep,
  softWrapContentEnd,
  softWrapStartCol,
} from './softWrap.js'

type Point = { col: number; row: number }

/** densable d7a `scope` — column box `{x1,x2}` + optional official `node`. */
export type SelectionScope = { x1: number; x2: number; node?: unknown }

/**
 * densable `Cy(root, col, row)` @209926644.
 * Xa hit-test, first `selectionScope` ancestor seeds x1/x2 (yoga L/R
 * border+padding inset), overflow hidden/scroll parents clamp.
 */
export function selectionScopeAt(
  root: DOMElement,
  col: number,
  row: number,
): SelectionScope | undefined {
  let node: DOMElement | undefined = hitTest(root, col, row) ?? undefined
  let scope: SelectionScope | undefined
  while (node) {
    const layout = node.cachedLayout
    if (layout) {
      const x1 = Math.floor(layout.x)
      const x2 = Math.floor(layout.x + layout.width)
      if (!scope) {
        if (node.style.selectionScope) {
          const yoga = node.yogaNode
          const insetLeft = yoga
            ? yoga.getComputedBorder(LayoutEdge.Left) +
              yoga.getComputedPadding(LayoutEdge.Left)
            : 0
          const insetRight = yoga
            ? yoga.getComputedBorder(LayoutEdge.Right) +
              yoga.getComputedPadding(LayoutEdge.Right)
            : 0
          scope = { x1: x1 + insetLeft, x2: x2 - insetRight, node }
        }
      } else {
        const overflow = node.style.overflowX ?? node.style.overflow
        if (overflow === 'hidden' || overflow === 'scroll') {
          scope.x1 = Math.max(scope.x1, x1)
          scope.x2 = Math.min(scope.x2, x2)
        }
      }
    }
    node = node.parentNode
  }
  return scope && scope.x2 > scope.x1 ? scope : undefined
}

export type SelectionState = {
  /** Where the mouse-down occurred. Null when no selection. */
  anchor: Point | null
  /** Current drag position (updated on mouse-move while dragging). */
  focus: Point | null
  /** True between mouse-down and mouse-up. */
  isDragging: boolean
  /** For word/line mode: the initial word/line bounds from the first
   *  multi-click. Drag extends from this span to the word/line at the
   *  current mouse position so the original word/line stays selected
   *  even when dragging backward past it. Null ⇔ char mode. The kind
   *  tells extendSelection whether to snap to word or line boundaries. */
  anchorSpan: { lo: Point; hi: Point; kind: 'word' | 'line' } | null
  /** Text from rows that scrolled out ABOVE the viewport during
   *  drag-to-scroll. The screen buffer only holds the current viewport,
   *  so without this accumulator, dragging down past the bottom edge
   *  loses the top of the selection once the anchor clamps. Prepended
   *  to the on-screen text by getSelectedText. Reset on start/clear. */
  scrolledOffAbove: string[]
  /** Symmetric: rows scrolled out BELOW when dragging up. Appended. */
  scrolledOffBelow: string[]
  /** Soft-wrap bits parallel to scrolledOffAbove — true means the row
   *  is a continuation of the one before it (the `\n` was inserted by
   *  word-wrap, not in the source). Captured alongside the text at
   *  scroll time since the screen's softWrap bitmap shifts with content.
   *  getSelectedText uses these to join wrapped rows back into logical
   *  lines. */
  scrolledOffAboveSW: boolean[]
  /** Parallel to scrolledOffBelow. */
  scrolledOffBelowSW: boolean[]
  /** Pre-clamp anchor row. Set when shiftSelection clamps anchor so a
   *  reverse scroll can restore the true position and pop accumulators.
   *  Without this, PgDn (clamps anchor) → PgUp leaves anchor at the wrong
   *  row AND scrolledOffAbove stale — highlight ≠ copy. Undefined when
   *  anchor is in-bounds (no clamp debt). Cleared on start/clear. */
  virtualAnchorRow?: number
  /** Same for focus. */
  virtualFocusRow?: number
  /** densable virtualAnchorCol — original col while the row is clamped. */
  virtualAnchorCol?: number
  /** densable virtualFocusCol — original col while the row is clamped. */
  virtualFocusCol?: number
  /**
   * densable `e.scope` — when set, r9r/o9r clamp cols to `[x1, x2)`.
   * Unset (`!r`) is official OEc on Scroll: full-width selection.
   */
  scope?: SelectionScope
  /** True if the mouse-down that started this selection had the alt
   *  modifier set (SGR button bit 0x08). On macOS xterm.js this is a
   *  signal that VS Code's macOptionClickForcesSelection is OFF — if it
   *  were on, xterm.js would have consumed the event for native selection
   *  and we'd never receive it. Used by the footer to show the right hint. */
  lastPressHadAlt: boolean
  /**
   * Official 2.1.345 (#290): remembered click point for Shift-click range
   * selection (`keepRangeStart` -> `selectRangeTo` -> `finishRange`).
   * Preserved across bare clicks when `anchor` is cleared so a subsequent
   * Shift-click extends from the clicked cell without dragging.
   */
  rangeStart?: Point | null
  rangeStartScope?: SelectionScope
  /** Pre-clamp virtual row for `rangeStart` when scrolled outside viewport bounds. */
  virtualRangeStartRow?: number
  /** Viewport row bounds captured while scrolling `rangeStart` so `selectRangeTo` never selects chrome. */
  rangeStartViewport?: { minRow: number; maxRow: number }
  /**
   * Official 2.1.348: fullscreen keyboard selection cursor (`Shift+Left` at an
   * empty prompt enters cursor selection mode; `Ctrl+]` opens link under it).
   */
  keyboardCursor?: Point | null
  /** True while extending a keyboard selection with Shift+Arrow keys. */
  keyboardSelecting?: boolean
}

export function createSelectionState(): SelectionState {
  return {
    anchor: null,
    focus: null,
    isDragging: false,
    anchorSpan: null,
    scrolledOffAbove: [],
    scrolledOffBelow: [],
    scrolledOffAboveSW: [],
    scrolledOffBelowSW: [],
    lastPressHadAlt: false,
    rangeStart: null,
    rangeStartScope: undefined,
    virtualRangeStartRow: undefined,
    rangeStartViewport: undefined,
    keyboardCursor: null,
    keyboardSelecting: false,
  }
}

/**
 * Official 2.1.348: enter fullscreen keyboard cursor selection mode (e.g. via
 * `Shift+Left` at an empty prompt).
 */
export function enterKeyboardSelectionMode(
  s: SelectionState,
  col: number,
  row: number,
  scope?: SelectionScope,
): void {
  const clampedCol = scope
    ? clamp(col, scope.x1, scope.x2 - 1)
    : Math.max(0, col)
  const clampedRow = Math.max(0, row)
  s.keyboardCursor = { col: clampedCol, row: clampedRow }
  s.keyboardSelecting = false
  s.scope = scope
}

export function isKeyboardSelectionModeActive(s: SelectionState): boolean {
  return s.keyboardCursor !== null && s.keyboardCursor !== undefined
}

/**
 * Official 2.1.348: move the fullscreen keyboard selection cursor, optionally
 * anchoring/extending a text selection when `extendSelection` is true.
 */
export function moveKeyboardSelectionCursor(
  s: SelectionState,
  dCol: number,
  dRow: number,
  maxCol: number,
  maxRow: number,
  extendSelection = false,
): Point | null {
  if (!s.keyboardCursor) return null
  const minCol = s.scope ? s.scope.x1 : 0
  const boundMaxCol = s.scope ? Math.min(maxCol, s.scope.x2 - 1) : maxCol
  const prev = s.keyboardCursor
  const next: Point = {
    col: clamp(prev.col + dCol, minCol, Math.max(minCol, boundMaxCol)),
    row: clamp(prev.row + dRow, 0, Math.max(0, maxRow)),
  }
  s.keyboardCursor = next
  if (extendSelection) {
    if (!s.keyboardSelecting || !s.anchor) {
      s.anchor = { col: prev.col, row: prev.row }
      s.keyboardSelecting = true
    }
    s.focus = { col: next.col, row: next.row }
  } else {
    s.keyboardSelecting = false
  }
  return next
}

/**
 * Official 2.1.348: exit fullscreen keyboard cursor selection mode.
 */
export function exitKeyboardSelectionMode(s: SelectionState): void {
  s.keyboardCursor = null
  s.keyboardSelecting = false
}

/**
 * Official 2.1.348: read the OSC-8 hyperlink URL under the fullscreen keyboard
 * selection cursor (used when pressing `Ctrl+]`).
 */
export function getLinkUrlUnderKeyboardCursor(
  s: SelectionState,
  screen: Screen,
): string | undefined {
  const cursor = s.keyboardCursor
  if (!cursor) return undefined
  const cell = cellAt(screen, cursor.col, cursor.row)
  return cell?.hyperlink || undefined
}

/**
 * Official 2.1.345 (#290): true when fullscreen Shift-click range selection
 * is supported (alt-screen mouse tracking enabled).
 */
export function selectsOnShiftClick(altScreenActive = true): boolean {
  return altScreenActive
}

/**
 * Official 2.1.345 (#290): remember the start cell of a bare click so a
 * subsequent Shift-click selects from this cell to the Shift-clicked cell.
 */
export function keepRangeStart(
  s: SelectionState,
  col: number,
  row: number,
  scope?: SelectionScope,
): void {
  const clampedCol = scope ? clamp(col, scope.x1, scope.x2 - 1) : col
  s.rangeStart = { col: clampedCol, row }
  s.rangeStartScope = scope
  s.virtualRangeStartRow = undefined
  s.rangeStartViewport = undefined
}

/**
 * Official 2.1.345 (#290): shift remembered `rangeStart` on scroll while
 * clamping its visible row to `[minRow, maxRow]` and tracking the unclamped
 * row in `virtualRangeStartRow` so repeated scrolls stay tracked and never
 * leave a negative or out-of-viewport anchor.
 */
export function shiftRangeStart(
  s: SelectionState,
  dRow: number,
  minRow: number,
  maxRow: number,
): void {
  if (!s.rangeStart) return
  const raw = (s.virtualRangeStartRow ?? s.rangeStart.row) + dRow
  const out = raw < minRow || raw > maxRow
  s.rangeStart = {
    col: s.rangeStart.col,
    row: clamp(raw, minRow, maxRow),
  }
  s.virtualRangeStartRow = out ? raw : undefined
  s.rangeStartViewport = { minRow, maxRow }
}

/**
 * Official 2.1.345 (#290): extend selection from the existing anchor or
 * remembered `rangeStart` to `(col, row)` on Shift-click without dragging.
 * Returns true if a range selection was created/updated.
 */
export function selectRangeTo(
  s: SelectionState,
  col: number,
  row: number,
  scope?: SelectionScope,
): boolean {
  const fromExistingAnchor = s.anchor !== null
  const start = s.anchor ?? s.rangeStart
  if (!start) return false
  const effectiveScope = fromExistingAnchor
    ? s.scope
    : (s.rangeStartScope ?? scope)
  s.scope = effectiveScope
  const target: Point = { col: clampSelectionCol(s, col), row }

  let anchorPoint: Point
  if (fromExistingAnchor && s.anchorSpan) {
    anchorPoint =
      comparePoints(target, s.anchorSpan.lo) < 0
        ? s.anchorSpan.hi
        : s.anchorSpan.lo
  } else {
    anchorPoint = start
  }

  let anchorRow = anchorPoint.row
  let anchorCol = clampSelectionCol(s, anchorPoint.col)
  let nextVirtualAnchorRow: number | undefined
  let nextVirtualAnchorCol: number | undefined

  if (!fromExistingAnchor) {
    if (s.rangeStartViewport) {
      const rawRow = s.virtualRangeStartRow ?? anchorRow
      const { minRow, maxRow } = s.rangeStartViewport
      anchorRow = clamp(rawRow, minRow, maxRow)
      if (rawRow < minRow) {
        nextVirtualAnchorRow = rawRow
        nextVirtualAnchorCol = anchorCol
        anchorCol = s.scope ? s.scope.x1 : 0
      } else if (rawRow > maxRow) {
        nextVirtualAnchorRow = rawRow
        nextVirtualAnchorCol = anchorCol
        anchorCol = s.scope ? s.scope.x2 - 1 : Number.POSITIVE_INFINITY
      }
    } else if (anchorRow < 0) {
      nextVirtualAnchorRow = anchorRow
      nextVirtualAnchorCol = anchorCol
      anchorRow = 0
      anchorCol = s.scope ? s.scope.x1 : 0
    }
  }

  s.anchor = { col: anchorCol, row: anchorRow }
  s.focus = target
  s.isDragging = true
  s.anchorSpan = null
  s.scrolledOffAbove = []
  s.scrolledOffBelow = []
  s.scrolledOffAboveSW = []
  s.scrolledOffBelowSW = []
  s.virtualAnchorRow = nextVirtualAnchorRow
  s.virtualFocusRow = undefined
  s.virtualAnchorCol = nextVirtualAnchorCol
  s.virtualFocusCol = undefined
  s.lastPressHadAlt = false
  return true
}

/**
 * Official 2.1.345 (#290): continue dragging from the end of a Shift-click
 * range selection.
 */
export function dragFromRangeEnd(
  s: SelectionState,
  col: number,
  row: number,
): void {
  if (!s.anchor) return
  s.isDragging = true
  updateSelection(s, col, row)
}

/** Official 2.1.345 (#290): finish a Shift-click range selection on release. */
export function finishRange(s: SelectionState): void {
  finishSelection(s)
}

/** densable r9r — clamp a col through optional scope. */
export function clampSelectionCol(s: SelectionState, col: number): number {
  if (!s.scope) return col
  return clamp(col, s.scope.x1, s.scope.x2 - 1)
}

/**
 * densable OEc — Scroll drag-to-scroll owns this selection when
 * `scope.node` is unset or equals this ScrollBox DOM.
 * Do not invent FleetView callers that pass `scope.node`.
 */
export function selectionOwnsScroll(
  sel: { scope?: SelectionScope } | null | undefined,
  scroll: { getDomElement?: () => unknown } | null | undefined,
): boolean {
  const node = sel?.scope?.node
  return !node || node === scroll?.getDomElement?.()
}

/** densable o9r — inclusive col range for clamp-to-edge. */
export function selectionColRange(
  s: SelectionState,
  width: number,
): { lo: number; hi: number } {
  if (!s.scope) return { lo: 0, hi: width - 1 }
  return { lo: s.scope.x1, hi: Math.min(s.scope.x2, width) - 1 }
}

export function startSelection(
  s: SelectionState,
  col: number,
  row: number,
  scope?: SelectionScope,
): void {
  s.scope = scope
  s.anchor = { col: clampSelectionCol(s, col), row }
  // Focus is not set until the first drag motion. A click-release with no
  // drag leaves focus null → hasSelection/selectionBounds return false/null
  // via the `!s.focus` check, so a bare click never highlights a cell.
  s.focus = null
  s.isDragging = true
  s.anchorSpan = null
  s.scrolledOffAbove = []
  s.scrolledOffBelow = []
  s.scrolledOffAboveSW = []
  s.scrolledOffBelowSW = []
  s.virtualAnchorRow = undefined
  s.virtualFocusRow = undefined
  s.virtualAnchorCol = undefined
  s.virtualFocusCol = undefined
  s.lastPressHadAlt = false
  s.rangeStart = null
  s.rangeStartScope = undefined
  s.virtualRangeStartRow = undefined
  s.rangeStartViewport = undefined
}

export function updateSelection(
  s: SelectionState,
  col: number,
  row: number,
): void {
  if (!s.isDragging) return
  // First motion at the same cell as anchor is a no-op. Terminals in mode
  // 1002 can fire a drag event at the anchor cell (sub-pixel tremor, or a
  // motion-release pair). Setting focus here would turn a bare click into
  // a 1-cell selection and clobber the clipboard via useCopyOnSelect. Once
  // focus is set (real drag), we track normally including back to anchor.
  const clamped = clampSelectionCol(s, col)
  if (!s.focus && s.anchor && s.anchor.col === clamped && s.anchor.row === row)
    return
  s.focus = { col: clamped, row }
}

export function finishSelection(s: SelectionState): void {
  s.isDragging = false
  // Keep anchor/focus so highlight stays visible and text can be copied.
  // Clear via clearSelection() on Esc or after copy.
}

export function clearSelection(s: SelectionState): void {
  s.anchor = null
  s.focus = null
  s.isDragging = false
  s.anchorSpan = null
  s.scrolledOffAbove = []
  s.scrolledOffBelow = []
  s.scrolledOffAboveSW = []
  s.scrolledOffBelowSW = []
  s.scope = undefined
  s.virtualAnchorRow = undefined
  s.virtualFocusRow = undefined
  s.virtualAnchorCol = undefined
  s.virtualFocusCol = undefined
  s.lastPressHadAlt = false
  s.rangeStart = null
  s.rangeStartScope = undefined
  s.virtualRangeStartRow = undefined
  s.rangeStartViewport = undefined
}

// Unicode-aware word character matcher: letters (any script), digits,
// and the punctuation set iTerm2 treats as word-part by default.
// Matching iTerm2's default means double-clicking a path like
// `/usr/bin/bash` or `~/.claude/config.json` selects the whole thing,
// which is the muscle memory most macOS terminal users have.
// iTerm2 default "characters considered part of a word": /-+\~_.
const WORD_CHAR = /[\p{L}\p{N}_/.\-+~\\]/u

/**
 * Character class for double-click word-expansion. Cells with the same
 * class as the clicked cell are included in the selection; a class change
 * is a boundary. Matches typical terminal-emulator behavior (iTerm2 etc.):
 * double-click on `foo` selects `foo`, on `->` selects `->`, on spaces
 * selects the whitespace run.
 */
function charClass(c: string): 0 | 1 | 2 {
  if (c === ' ' || c === '') return 0
  if (WORD_CHAR.test(c)) return 1
  return 2
}

/**
 * Find the bounds of the same-class character run at (col, row). Returns
 * null if the click is out of bounds or lands on a noSelect cell. Used by
 * selectWordAt (initial double-click) and extendWordSelection (drag).
 */
function wordBoundsAt(
  screen: Screen,
  col: number,
  row: number,
): { lo: number; hi: number } | null {
  if (row < 0 || row >= screen.height) return null
  const width = screen.width
  const noSelect = screen.noSelect
  const rowOff = row * width

  // If the click landed on the spacer tail of a wide char, step back to
  // the head so the class check sees the actual grapheme.
  let c = col
  if (c > 0) {
    const cell = cellAt(screen, c, row)
    if (cell && cell.width === CellWidth.SpacerTail) c -= 1
  }
  if (c < 0 || c >= width || noSelect[rowOff + c] === 1) return null

  const startCell = cellAt(screen, c, row)
  if (!startCell) return null
  // densable bg @193256819: delegate plain-text URL bounds before charClass run.
  const urlMatch = matchPlainTextUrlAt(screen, c, row)
  if (urlMatch) return { lo: urlMatch.lo, hi: urlMatch.hi }
  const cls = charClass(startCell.char)

  // Expand left: include cells of the same class, stop at noSelect or
  // class change. SpacerTail cells are stepped over (the wide-char head
  // at the preceding column determines the class).
  let lo = c
  while (lo > 0) {
    const prev = lo - 1
    if (noSelect[rowOff + prev] === 1) break
    const pc = cellAt(screen, prev, row)
    if (!pc) break
    if (pc.width === CellWidth.SpacerTail) {
      // Step over the spacer to the wide-char head
      if (prev === 0 || noSelect[rowOff + prev - 1] === 1) break
      const head = cellAt(screen, prev - 1, row)
      if (!head || charClass(head.char) !== cls) break
      lo = prev - 1
      continue
    }
    if (charClass(pc.char) !== cls) break
    lo = prev
  }

  // Expand right: same logic, skipping spacer tails.
  let hi = c
  while (hi < width - 1) {
    const next = hi + 1
    if (noSelect[rowOff + next] === 1) break
    const nc = cellAt(screen, next, row)
    if (!nc) break
    if (nc.width === CellWidth.SpacerTail) {
      // Include the spacer tail in the selection range (it belongs to
      // the wide char at hi) and continue past it.
      hi = next
      continue
    }
    if (charClass(nc.char) !== cls) break
    hi = next
  }

  return { lo, hi }
}

/** -1 if a < b, 1 if a > b, 0 if equal (reading order: row then col). */
function comparePoints(a: Point, b: Point): number {
  if (a.row !== b.row) return a.row < b.row ? -1 : 1
  if (a.col !== b.col) return a.col < b.col ? -1 : 1
  return 0
}

/**
 * Select the word at (col, row) by scanning the screen buffer for the
 * bounds of the same-class character run. Mutates the selection in place.
 * No-op if the click is out of bounds or lands on a noSelect cell.
 * Sets isDragging=true and anchorSpan so a subsequent drag extends the
 * selection word-by-word (native macOS behavior).
 */
export function selectWordAt(
  s: SelectionState,
  screen: Screen,
  col: number,
  row: number,
): void {
  const b = wordBoundsAt(screen, col, row)
  if (!b) return
  // densable Fr — word bounds stay inside Cy pane.
  const lo = { col: clampSelectionCol(s, b.lo), row }
  const hi = { col: clampSelectionCol(s, b.hi), row }
  s.anchor = lo
  s.focus = hi
  s.isDragging = true
  s.anchorSpan = { lo, hi, kind: 'word' }
}

// Printable ASCII minus terminal URL delimiters. Restricting to single-
// codeunit ASCII keeps cell-count === string-index, so the column-span
// check below is exact (no wide-char/grapheme drift).
const URL_BOUNDARY = new Set([...'<>"\'` '])
function isUrlChar(c: string): boolean {
  if (c.length !== 1) return false
  const code = c.charCodeAt(0)
  return code >= 0x21 && code <= 0x7e && !URL_BOUNDARY.has(c)
}

function urlCellChar(screen: Screen, col: number, row: number): string | null {
  if (screen.noSelect[row * screen.width + col] === 1) return null
  const cell = cellAt(screen, col, row)
  return cell && cell.width === CellWidth.Narrow && isUrlChar(cell.char)
    ? cell.char
    : null
}

function scanUrlRunOnRow(
  screen: Screen,
  row: number,
  col: number,
  minCol: number,
  maxCol: number,
): { lo: number; hi: number; text: string } | null {
  if (col < minCol || col > maxCol) return null
  const center = urlCellChar(screen, col, row)
  if (center === null) return null
  let lo = col
  let left = ''
  while (lo > minCol) {
    const ch = urlCellChar(screen, lo - 1, row)
    if (ch === null) break
    left = ch + left
    lo--
  }
  let hi = col
  let right = ''
  while (hi < maxCol) {
    const ch = urlCellChar(screen, hi + 1, row)
    if (ch === null) break
    right += ch
    hi++
  }
  return { lo, hi, text: left + center + right }
}

function softWrapRowBounds(
  screen: Screen,
  row: number,
): { start: number; end: number } {
  const cur = screen.softWrap[row]!
  const next = row + 1 < screen.height ? screen.softWrap[row + 1]! : 0
  return {
    start: cur !== 0 ? softWrapStartCol(cur) : 0,
    end: next !== 0 ? softWrapContentEnd(next) : screen.width,
  }
}

/**
 * Scan the screen buffer for a plain-text URL at (col, row). Mirrors the
 * terminal's native Cmd+Click URL detection, which fullscreen mode's mouse
 * tracking intercepts. Called from getHyperlinkAt as a fallback when the
 * cell has no OSC 8 hyperlink.
 */
export function findPlainTextUrlAt(
  screen: Screen,
  col: number,
  row: number,
): string | undefined {
  return matchPlainTextUrlAt(screen, col, row)?.url
}

/**
 * densable `xg` @193257710 — match plain-text URL across soft-wrapped rows,
 * reject `'…'`-truncated URLs, and return same-row `[lo, hi]` bounds for `bg`.
 */
function matchPlainTextUrlAt(
  screen: Screen,
  col: number,
  row: number,
): { url: string; lo: number; hi: number } | undefined {
  if (row < 0 || row >= screen.height) return undefined
  const width = screen.width

  let c = col
  if (c > 0) {
    const cell = cellAt(screen, c, row)
    if (cell && cell.width === CellWidth.SpacerTail) c -= 1
  }
  if (c < 0 || c >= width) return undefined

  const sw = screen.softWrap
  const bounds = softWrapRowBounds(screen, row)
  const inContent = c >= bounds.start && c < bounds.end
  let minCol: number
  let maxCol: number
  if (inContent) {
    minCol = bounds.start
    maxCol = bounds.end - 1
  } else if (c >= bounds.end) {
    minCol = bounds.end
    maxCol = width - 1
  } else {
    minCol = 0
    maxCol = bounds.start - 1
  }

  const run = scanUrlRunOnRow(screen, row, c, minCol, maxCol)
  if (!run) return undefined

  let token = run.text
  let clickIdx = c - run.lo
  let endRow = row
  let endHi = run.hi
  let startRow = row
  let startLo = run.lo

  if (inContent) {
    while (endRow + 1 < screen.height) {
      const nextPacked = sw[endRow + 1]!
      if (
        nextPacked === 0 ||
        endHi + 1 !== softWrapContentEnd(nextPacked) ||
        hasElidedSep(nextPacked)
      ) {
        break
      }
      const nextBounds = softWrapRowBounds(screen, endRow + 1)
      const nextRun = scanUrlRunOnRow(
        screen,
        endRow + 1,
        nextBounds.start,
        nextBounds.start,
        nextBounds.end - 1,
      )
      if (!nextRun) break
      token += nextRun.text
      endRow++
      endHi = nextRun.hi
    }
    while (startRow > 0) {
      const curPacked = sw[startRow]!
      const prevEnd = softWrapContentEnd(curPacked)
      if (
        curPacked === 0 ||
        startLo !== softWrapStartCol(curPacked) ||
        prevEnd === 0 ||
        hasElidedSep(curPacked)
      ) {
        break
      }
      const prevBounds = softWrapRowBounds(screen, startRow - 1)
      const prevRun = scanUrlRunOnRow(
        screen,
        startRow - 1,
        prevEnd - 1,
        prevBounds.start,
        prevEnd - 1,
      )
      if (!prevRun) break
      token = prevRun.text + token
      clickIdx += prevRun.text.length
      startRow--
      startLo = prevRun.lo
    }
  }

  // 1 cell = 1 char across [lo, hi] (ASCII-only run), so string index =
  // column offset. Find the last scheme anchor at or before the click —
  // a run like `https://a.com,https://b.com` has two, and clicking the
  // second should return the second URL, not the greedy match of both.
  const schemeRe = /(?:https?|file):\/\//g
  let urlStart = -1
  let urlEnd = token.length
  for (let m; (m = schemeRe.exec(token)); ) {
    if (m.index > clickIdx) {
      urlEnd = m.index
      break
    }
    urlStart = m.index
  }
  if (urlStart < 0) return undefined
  if (urlEnd === token.length && endHi + 1 < width) {
    if (cellAt(screen, endHi + 1, endRow)?.char === '…') return undefined
  }
  let url = token.slice(urlStart, urlEnd)

  // Strip trailing sentence punctuation. For closers () ] }, only strip
  // if unbalanced — `/wiki/Foo_(bar)` keeps `)`, `/arr[0]` keeps `]`.
  const OPENER: Record<string, string> = { ')': '(', ']': '[', '}': '{' }
  while (url.length > 0) {
    const last = url.at(-1)!
    if ('.,;:!?'.includes(last)) {
      url = url.slice(0, -1)
      continue
    }
    const opener = OPENER[last]
    if (!opener) break
    let opens = 0
    let closes = 0
    for (let i = 0; i < url.length; i++) {
      const ch = url.charAt(i)
      if (ch === opener) opens++
      else if (ch === last) closes++
    }
    if (closes > opens) url = url.slice(0, -1)
    else break
  }

  // urlStart already guarantees click >= URL start; check right edge.
  if (clickIdx >= urlStart + url.length) return undefined

  const prefixLen = clickIdx - (c - run.lo)
  const lo = run.lo + Math.max(0, urlStart - prefixLen)
  const hi =
    run.lo + Math.min(run.hi - run.lo, urlStart + url.length - 1 - prefixLen)

  return { url, lo, hi }
}

/**
 * Select the entire row. Sets isDragging=true and anchorSpan so a
 * subsequent drag extends the selection line-by-line. densable Cg uses
 * Ur (selectionColRange) so a `/diff` line select cannot wrap into the
 * sibling pane. getSelectedText still skips noSelect and trims trailing
 * whitespace.
 */
export function selectLineAt(
  s: SelectionState,
  screen: Screen,
  row: number,
): void {
  if (row < 0 || row >= screen.height) return
  const range = selectionColRange(s, screen.width)
  const lo = { col: range.lo, row }
  const hi = { col: range.hi, row }
  s.anchor = lo
  s.focus = hi
  s.isDragging = true
  s.anchorSpan = { lo, hi, kind: 'line' }
}

/**
 * Extend a word/line-mode selection to the word/line at (col, row). The
 * anchor span (the original multi-clicked word/line) stays selected; the
 * selection grows from that span to the word/line at the current mouse
 * position. Word mode falls back to the raw cell when the mouse is over a
 * noSelect cell or out of bounds, so dragging into gutters still extends.
 */
export function extendSelection(
  s: SelectionState,
  screen: Screen,
  col: number,
  row: number,
): void {
  if (!s.isDragging || !s.anchorSpan) return
  const span = s.anchorSpan
  let mLo: Point
  let mHi: Point
  if (span.kind === 'word') {
    const b = wordBoundsAt(screen, col, row)
    mLo = { col: clampSelectionCol(s, b ? b.lo : col), row }
    mHi = { col: clampSelectionCol(s, b ? b.hi : col), row }
  } else {
    const r = clamp(row, 0, screen.height - 1)
    const range = selectionColRange(s, screen.width)
    mLo = { col: range.lo, row: r }
    mHi = { col: range.hi, row: r }
  }
  if (comparePoints(mHi, span.lo) < 0) {
    // Mouse target ends before anchor span: extend backward.
    s.anchor = span.hi
    s.focus = mLo
  } else if (comparePoints(mLo, span.hi) > 0) {
    // Mouse target starts after anchor span: extend forward.
    s.anchor = span.lo
    s.focus = mHi
  } else {
    // Mouse overlaps the anchor span: just select the anchor span.
    s.anchor = span.lo
    s.focus = span.hi
  }
}

/** Semantic keyboard focus moves. See moveSelectionFocus in ink.tsx for
 *  how screen bounds + row-wrap are applied. */
export type FocusMove =
  | 'left'
  | 'right'
  | 'up'
  | 'down'
  | 'lineStart'
  | 'lineEnd'

/**
 * Set focus to (col, row) for keyboard selection extension (shift+arrow).
 * Anchor stays fixed; selection grows or shrinks depending on where focus
 * moves relative to anchor. Drops to char mode (clears anchorSpan) —
 * native macOS does this too: shift+arrow after a double-click word-select
 * extends char-by-char from the word edge, not word-by-word. Scrolled-off
 * accumulators are preserved: keyboard-extending a drag-scrolled selection
 * keeps the off-screen rows. Caller supplies coords already clamped/wrapped.
 */
export function moveFocus(s: SelectionState, col: number, row: number): void {
  if (!s.focus) return
  s.anchorSpan = null
  s.focus = { col, row }
  // Explicit user repositioning — any stale virtual focus (from a prior
  // shiftSelection clamp) no longer reflects intent. Anchor stays put so
  // virtualAnchorRow is still valid for its own round-trip.
  s.virtualFocusRow = undefined
  s.virtualFocusCol = undefined
}

/**
 * Shift anchor AND focus by dRow, clamped to [minRow, maxRow]. Used for
 * keyboard scroll (PgUp/PgDn/ctrl+u/d/b/f): the whole selection must track
 * the content, unlike drag-to-scroll where focus stays at the mouse. Any
 * point that hits a clamp bound gets its col reset to the full-width edge —
 * its original content scrolled off-screen and was captured by
 * captureScrolledRows, so the col constraint was already consumed. Keeping
 * it would truncate the NEW content now at that screen row. Clamp col is 0
 * for dRow<0 (scrolling down, top leaves, 'above' semantics) or width-1 for
 * dRow>0 (scrolling up, bottom leaves, 'below' semantics).
 *
 * densable ybf — span-overlap debt + flip-side accumulator swap.
 * Both ends off the same edge stay selected (swap above↔below); tip
 * follow-clear lives only on shiftSelectionForFollow.
 */
export function shiftSelection(
  s: SelectionState,
  dRow: number,
  minRow: number,
  maxRow: number,
  width: number,
): void {
  // Official 2.1.345 (#290): keep rangeStart aligned with scrollback even when
  // no active drag/selection exists (e.g. after a bare click) so Shift-click
  // after scrolling anchors at the scrolled content row.
  shiftRangeStart(s, dRow, minRow, maxRow)
  if (!s.anchor || !s.focus) return
  const vAnchor = (s.virtualAnchorRow ?? s.anchor.row) + dRow
  const vFocus = (s.virtualFocusRow ?? s.focus.row) + dRow
  const oldMin = Math.min(
    s.virtualAnchorRow ?? s.anchor.row,
    s.virtualFocusRow ?? s.focus.row,
  )
  const oldMax = Math.max(
    s.virtualAnchorRow ?? s.anchor.row,
    s.virtualFocusRow ?? s.focus.row,
  )
  const span = oldMax - oldMin + 1
  const oldAbove = Math.min(span, Math.max(0, minRow - oldMin))
  const oldBelow = Math.min(span, Math.max(0, oldMax - maxRow))
  const newAbove = Math.min(
    span,
    Math.max(0, minRow - Math.min(vAnchor, vFocus)),
  )
  const newBelow = Math.min(
    span,
    Math.max(0, Math.max(vAnchor, vFocus) - maxRow),
  )
  if (oldBelow === span && newAbove === span) {
    s.scrolledOffAbove = s.scrolledOffBelow
    s.scrolledOffAboveSW = s.scrolledOffBelowSW
    s.scrolledOffBelow = []
    s.scrolledOffBelowSW = []
  } else if (oldAbove === span && newBelow === span) {
    s.scrolledOffBelow = s.scrolledOffAbove
    s.scrolledOffBelowSW = s.scrolledOffAboveSW
    s.scrolledOffAbove = []
    s.scrolledOffAboveSW = []
  }
  if (newAbove < oldAbove) {
    const drop = Math.min(oldAbove - newAbove, s.scrolledOffAbove.length)
    s.scrolledOffAbove.length -= drop
    s.scrolledOffAboveSW.length = s.scrolledOffAbove.length
  }
  if (newBelow < oldBelow) {
    const drop = oldBelow - newBelow
    s.scrolledOffBelow.splice(0, drop)
    s.scrolledOffBelowSW.splice(0, drop)
  }
  if (s.scrolledOffAbove.length > newAbove) {
    s.scrolledOffAbove = newAbove > 0 ? s.scrolledOffAbove.slice(-newAbove) : []
    s.scrolledOffAboveSW =
      newAbove > 0 ? s.scrolledOffAboveSW.slice(-newAbove) : []
  }
  if (s.scrolledOffBelow.length > newBelow) {
    s.scrolledOffBelow = s.scrolledOffBelow.slice(0, newBelow)
    s.scrolledOffBelowSW = s.scrolledOffBelowSW.slice(0, newBelow)
  }
  const cols = selectionColRange(s, width)
  const vAnchorCol = s.virtualAnchorCol ?? s.anchor.col
  const vFocusCol = s.virtualFocusCol ?? s.focus.col
  const shift = (vRow: number, col: number): Point => {
    if (vRow < minRow) return { col: cols.lo, row: minRow }
    if (vRow > maxRow) return { col: cols.hi, row: maxRow }
    return { col, row: vRow }
  }
  s.anchor = shift(vAnchor, vAnchorCol)
  s.focus = shift(vFocus, vFocusCol)
  s.virtualAnchorRow =
    vAnchor < minRow || vAnchor > maxRow ? vAnchor : undefined
  s.virtualFocusRow = vFocus < minRow || vFocus > maxRow ? vFocus : undefined
  s.virtualAnchorCol =
    vAnchor < minRow || vAnchor > maxRow ? vAnchorCol : undefined
  s.virtualFocusCol = vFocus < minRow || vFocus > maxRow ? vFocusCol : undefined
  if (s.anchorSpan) {
    const sp = (p: Point): Point => {
      const r = p.row + dRow
      if (r < minRow) return { col: cols.lo, row: minRow }
      if (r > maxRow) return { col: cols.hi, row: maxRow }
      return { col: p.col, row: r }
    }
    s.anchorSpan = {
      lo: sp(s.anchorSpan.lo),
      hi: sp(s.anchorSpan.hi),
      kind: s.anchorSpan.kind,
    }
  }
}

/**
 * Shift the anchor row by dRow, clamped to [minRow, maxRow]. Used during
 * drag-to-scroll: when the ScrollBox scrolls by N rows, the content that
 * was under the anchor is now at a different viewport row, so the anchor
 * must follow it. Focus is left unchanged (it stays at the mouse position).
 */
export function shiftAnchor(
  s: SelectionState,
  dRow: number,
  minRow: number,
  maxRow: number,
): void {
  // Official 2.1.345 (#290): shift rangeStart BEFORE early return on !s.anchor
  // so Shift-click after a bare click + scroll anchors at the scrolled content
  // row instead of the stale viewport row.
  shiftRangeStart(s, dRow, minRow, maxRow)
  if (!s.anchor) return
  // Official 2.1.345 (#329): reconcile scrolledOffAbove/Below against the
  // anchor's logical virtual row when scrolling during an active drag so rows
  // that scroll back into view are popped instead of repeated, and accumulators
  // on the wrong side after a direction flip are dropped instead of out-of-order.
  const prevVirtual = s.virtualAnchorRow ?? s.anchor.row
  const raw = prevVirtual + dRow
  const oldAbove = Math.max(0, minRow - prevVirtual)
  const oldBelow = Math.max(0, prevVirtual - maxRow)
  const newAbove = Math.max(0, minRow - raw)
  const newBelow = Math.max(0, raw - maxRow)

  if (newAbove < oldAbove && s.scrolledOffAbove.length > 0) {
    const drop = Math.min(oldAbove - newAbove, s.scrolledOffAbove.length)
    s.scrolledOffAbove.length -= drop
    s.scrolledOffAboveSW.length = s.scrolledOffAbove.length
  }
  if (newBelow < oldBelow && s.scrolledOffBelow.length > 0) {
    const drop = Math.min(oldBelow - newBelow, s.scrolledOffBelow.length)
    s.scrolledOffBelow.splice(0, drop)
    s.scrolledOffBelowSW.splice(0, drop)
  }
  if (s.scrolledOffAbove.length > newAbove) {
    s.scrolledOffAbove = newAbove > 0 ? s.scrolledOffAbove.slice(-newAbove) : []
    s.scrolledOffAboveSW =
      newAbove > 0 ? s.scrolledOffAboveSW.slice(-newAbove) : []
  }
  if (s.scrolledOffBelow.length > newBelow) {
    s.scrolledOffBelow = s.scrolledOffBelow.slice(0, newBelow)
    s.scrolledOffBelowSW = s.scrolledOffBelowSW.slice(0, newBelow)
  }

  const out = raw < minRow || raw > maxRow
  const vCol = s.virtualAnchorCol ?? s.anchor.col
  // densable _bf: in-bounds uses stored col; clamped keeps current edge col.
  s.anchor = { col: out ? s.anchor.col : vCol, row: clamp(raw, minRow, maxRow) }
  s.virtualAnchorRow = out ? raw : undefined
  s.virtualAnchorCol = out ? vCol : undefined
  // anchorSpan not virtual-tracked (word/line extend, irrelevant to
  // keyboard-scroll round-trip) — plain clamp from current row.
  if (s.anchorSpan) {
    const shift = (p: Point): Point => ({
      col: p.col,
      row: clamp(p.row + dRow, minRow, maxRow),
    })
    s.anchorSpan = {
      lo: shift(s.anchorSpan.lo),
      hi: shift(s.anchorSpan.hi),
      kind: s.anchorSpan.kind,
    }
  }
}

/**
 * Shift the whole selection (anchor + focus + anchorSpan) by dRow, clamped
 * to [minRow, maxRow]. Used when sticky/auto-follow scrolls the ScrollBox
 * while a selection is active — native terminal behavior is for the
 * highlight to walk up the screen with the text (not stay at the same
 * screen position).
 *
 * Differs from shiftAnchor: during drag-to-scroll, focus tracks the live
 * mouse position and only anchor follows the text. During streaming-follow,
 * the selection is text-anchored at both ends — both must move. The
 * isDragging check in ink.tsx picks which shift to apply.
 *
 * If both ends would shift strictly BELOW minRow (unclamped), the selected
 * text has scrolled entirely off the top. Clear it — otherwise a single
 * inverted cell lingers at the viewport top as a ghost (native terminals
 * drop the selection when it leaves scrollback). Landing AT minRow is
 * still valid: that cell holds the correct text. Returns true if the
 * selection was cleared so the caller can notify React-land subscribers
 * (useHasSelection) — the caller is inside onRender so it can't use
 * notifySelectionChange (recursion), must fire listeners directly.
 */
/**
 * densable `Tg` @193260414 — follow-scroll delegates to `shiftSelection` so
 * rows captured into `scrolledOffAbove` remain copyable even after both
 * endpoints scroll above `minRow` (`leftoverGsSelectionBothEndsOff` suppresses
 * the ghost on-screen cell highlight instead of calling `clearSelection`).
 */
export function shiftSelectionForFollow(
  s: SelectionState,
  dRow: number,
  minRow: number,
  maxRow: number,
  width = Number.POSITIVE_INFINITY,
): boolean {
  shiftSelection(s, dRow, minRow, maxRow, width)
  return false
}

export function hasSelection(s: SelectionState): boolean {
  return s.anchor !== null && s.focus !== null
}

/**
 * densable `sqe` — both ends are virtually off the same edge.
 * OverlayActive M is `anchor&&focus&&!sqe`.
 */
export function leftoverGsSelectionBothEndsOff(s: SelectionState): boolean {
  if (
    !s.anchor ||
    !s.focus ||
    s.virtualAnchorRow === undefined ||
    s.virtualFocusRow === undefined
  ) {
    return false
  }
  return (
    (s.virtualAnchorRow < s.anchor.row && s.virtualFocusRow < s.focus.row) ||
    (s.virtualAnchorRow > s.anchor.row && s.virtualFocusRow > s.focus.row)
  )
}

/**
 * Normalized selection bounds: start is always before end in reading order.
 * Returns null if no active selection.
 */
export function selectionBounds(s: SelectionState): {
  start: { col: number; row: number }
  end: { col: number; row: number }
} | null {
  if (!s.anchor || !s.focus) return null
  return comparePoints(s.anchor, s.focus) <= 0
    ? { start: s.anchor, end: s.focus }
    : { start: s.focus, end: s.anchor }
}

/**
 * Check if a cell at (col, row) is within the current selection range.
 * Used by the renderer to apply inverse style.
 */
export function isCellSelected(
  s: SelectionState,
  col: number,
  row: number,
): boolean {
  const b = selectionBounds(s)
  if (!b) return false
  const { start, end } = b
  if (row < start.row || row > end.row) return false
  // densable _g overlay: middle rows use Ur [x1, x2), not 0..width-1.
  const lo = s.scope ? s.scope.x1 : 0
  const hi = s.scope ? s.scope.x2 - 1 : Number.POSITIVE_INFINITY
  if (row === start.row) {
    if (col < Math.max(start.col, lo)) return false
  } else if (col < lo) {
    return false
  }
  if (row === end.row) {
    if (col > Math.min(end.col, hi)) return false
  } else if (col > hi) {
    return false
  }
  return true
}

/** densable `Rs` @193263000 — softWrap startCol falls inside the active pane. */
function isSoftWrapInRange(
  packed: number | undefined,
  range: { lo: number; hi: number },
): boolean {
  if (!(packed !== undefined && packed > 0)) return false
  const startCol = softWrapStartCol(packed)
  return startCol >= range.lo && startCol <= range.hi
}

/** Extract text from one screen row. densable `Ng` @193263082: strips
 *  soft-wrap continuation indent (`< wrapStart`), reinserts elided separator
 *  space when joining onto a prior row, and clamps to `contentEnd - 1` when
 *  the next row continues the same logical line. */
function extractRowText(
  screen: Screen,
  row: number,
  colStart: number,
  colEnd: number,
  hasPriorLine: boolean,
  range: { lo: number; hi: number },
): string {
  const noSelect = screen.noSelect
  const rowOff = row * screen.width
  const curPacked = isSoftWrapInRange(screen.softWrap[row], range)
    ? screen.softWrap[row]!
    : 0
  const nextPacked =
    row + 1 < screen.height &&
    isSoftWrapInRange(screen.softWrap[row + 1], range)
      ? screen.softWrap[row + 1]!
      : 0
  const contentEnd = softWrapContentEnd(nextPacked)
  const lastCol = contentEnd > 0 ? Math.min(colEnd, contentEnd - 1) : colEnd
  const wrapStart = curPacked !== 0 ? softWrapStartCol(curPacked) : 0
  const firstCol = curPacked !== 0 ? Math.max(colStart, wrapStart) : colStart
  let line =
    hasPriorLine &&
    curPacked !== 0 &&
    hasElidedSep(curPacked) &&
    colStart <= wrapStart &&
    colEnd >= wrapStart
      ? ' '
      : ''
  for (let col = firstCol; col <= lastCol; col++) {
    // Skip cells marked noSelect (gutters, line numbers, diff sigils).
    // Check before cellAt to avoid the decode cost for excluded cells.
    if (noSelect[rowOff + col] === 1) continue
    const cell = cellAt(screen, col, row)
    if (!cell) continue
    // Skip spacer tails (second half of wide chars) — the head already
    // contains the full grapheme. SpacerHead is a blank at line-end.
    if (
      cell.width === CellWidth.SpacerTail ||
      cell.width === CellWidth.SpacerHead
    ) {
      continue
    }
    line += cell.char
  }
  return contentEnd > 0 ? line : line.replace(/\s+$/, '')
}

/** Accumulator for selected text that merges soft-wrapped rows back
 *  into logical lines. push(text, sw) appends a newline before text
 *  only when sw=false (i.e. the row starts a new logical line). Rows
 *  with sw=true are concatenated onto the previous row. */
function joinRows(
  lines: string[],
  text: string,
  sw: boolean | undefined,
): void {
  if (sw && lines.length > 0) {
    lines[lines.length - 1] += text
  } else {
    lines.push(text)
  }
}

/**
 * Extract text from the screen buffer within the selection range.
 * Rows are joined with newlines unless the screen's softWrap bitmap
 * marks a row as a word-wrap continuation — those rows are concatenated
 * onto the previous row so the copied text matches the logical source
 * line, not the visual wrapped layout. Trailing whitespace on the last
 * fragment of each logical line is trimmed. Wide-char spacer cells are
 * skipped. Rows that scrolled out of the viewport during drag-to-scroll
 * are joined back in from the scrolledOffAbove/Below accumulators along
 * with their captured softWrap bits.
 */
export function getSelectedText(s: SelectionState, screen: Screen): string {
  const b = selectionBounds(s)
  if (!b) return ''
  const { start, end } = b
  const sw = screen.softWrap
  const lines: string[] = []

  for (let i = 0; i < s.scrolledOffAbove.length; i++) {
    joinRows(lines, s.scrolledOffAbove[i]!, s.scrolledOffAboveSW[i])
  }

  if (
    !leftoverGsSelectionBothEndsOff(s) &&
    screen.height > 0 &&
    screen.width > 0
  ) {
    const range = selectionColRange(s, screen.width)
    const firstRow = clamp(start.row, 0, screen.height - 1)
    const lastRow = clamp(end.row, 0, screen.height - 1)
    for (let row = firstRow; row <= lastRow; row++) {
      // densable Ur: middle rows stay in the Cy pane, not 0..width-1.
      const rowStart =
        row === start.row
          ? clamp(Math.max(start.col, range.lo), 0, screen.width - 1)
          : range.lo
      const rowEnd =
        row === end.row
          ? clamp(Math.min(end.col, range.hi), 0, screen.width - 1)
          : range.hi
      joinRows(
        lines,
        extractRowText(screen, row, rowStart, rowEnd, lines.length > 0, range),
        isSoftWrapInRange(sw[row], range),
      )
    }
  }

  for (let i = 0; i < s.scrolledOffBelow.length; i++) {
    joinRows(lines, s.scrolledOffBelow[i]!, s.scrolledOffBelowSW[i])
  }

  return lines.join('\n')
}

/**
 * Capture text from rows about to scroll out of the viewport during
 * drag-to-scroll, BEFORE scrollBy overwrites them. Only the rows that
 * intersect the selection are captured, using the selection's col bounds
 * for the anchor-side boundary row. After capturing the anchor row, the
 * anchor.col AND anchorSpan cols are reset to the Ur pane edge so
 * subsequent captures and the final getSelectedText don't re-apply a stale
 * col constraint to content that's no longer under the original anchor.
 * Both span cols are reset (not just the near side): after a blocked
 * reversal the drag can flip direction, and extendSelection then reads the
 * OPPOSITE span side — which would otherwise still hold the original word
 * boundary and truncate one subsequently-captured row.
 *
 * side='above': rows scrolling out the top (dragging down, anchor=start).
 * side='below': rows scrolling out the bottom (dragging up, anchor=end).
 */
export function captureScrolledRows(
  s: SelectionState,
  screen: Screen,
  firstRow: number,
  lastRow: number,
  side: 'above' | 'below',
): void {
  const b = selectionBounds(s)
  if (!b || firstRow > lastRow || leftoverGsSelectionBothEndsOff(s)) return
  const { start, end } = b
  // Intersect [firstRow, lastRow] with [start.row, end.row]. Rows outside
  // the selection aren't captured — they weren't selected.
  const lo = Math.max(firstRow, start.row)
  const hi = Math.min(lastRow, end.row)
  if (lo > hi) return

  const width = screen.width
  const sw = screen.softWrap
  const range = selectionColRange(s, width)
  const captured: string[] = []
  const capturedSW: boolean[] = []
  for (let row = lo; row <= hi; row++) {
    const colStart =
      row === start.row ? Math.max(start.col, range.lo) : range.lo
    const colEnd = row === end.row ? Math.min(end.col, range.hi) : range.hi
    const hasPriorLine = row > start.row || s.scrolledOffAbove.length > 0
    captured.push(
      extractRowText(screen, row, colStart, colEnd, hasPriorLine, range),
    )
    capturedSW.push(isSoftWrapInRange(sw[row], range))
  }

  if (side === 'above') {
    // Newest rows go at the bottom of the above-accumulator (closest to
    // the on-screen content in reading order).
    s.scrolledOffAbove.push(...captured)
    s.scrolledOffAboveSW.push(...capturedSW)
    // densable zd @193264048: preserve virtualAnchorCol before resetting to Ur lo/hi.
    if (s.anchor && s.anchor.row === start.row && lo === start.row) {
      s.virtualAnchorCol ??= s.anchor.col
      s.anchor = { col: range.lo, row: s.anchor.row }
      if (s.anchorSpan) {
        s.anchorSpan = {
          kind: s.anchorSpan.kind,
          lo: { col: range.lo, row: s.anchorSpan.lo.row },
          hi: { col: range.hi, row: s.anchorSpan.hi.row },
        }
      }
    }
  } else {
    // Official 2.1.328 (#600): when dragging upward scrolls a soft-wrapped
    // continuation row off the bottom, the preceding on-screen row's trailing
    // spaces will be trimmed once it is no longer followed by that soft-wrap
    // row. Preserve those trailing spaces at the start of captured[0].
    if (capturedSW[0] && lo > start.row) {
      const prevColStart =
        lo - 1 === start.row ? Math.max(start.col, range.lo) : range.lo
      const prevLine = extractRowText(
        screen,
        lo - 1,
        prevColStart,
        range.hi,
        false,
        range,
      )
      captured[0] = prevLine.slice(prevLine.trimEnd().length) + captured[0]
    }
    // Newest rows go at the TOP of the below-accumulator — they're
    // closest to the on-screen content.
    s.scrolledOffBelow.unshift(...captured)
    s.scrolledOffBelowSW.unshift(...capturedSW)
    if (s.anchor && s.anchor.row === end.row && hi === end.row) {
      s.virtualAnchorCol ??= s.anchor.col
      s.anchor = { col: range.hi, row: s.anchor.row }
      if (s.anchorSpan) {
        s.anchorSpan = {
          kind: s.anchorSpan.kind,
          lo: { col: range.lo, row: s.anchorSpan.lo.row },
          hi: { col: range.hi, row: s.anchorSpan.hi.row },
        }
      }
    }
  }
}

/**
 * Apply the selection overlay directly to the screen buffer by changing
 * the style of every cell in the selection range. Called after the
 * renderer produces the Frame but before the diff — the normal diffEach
 * then picks up the restyled cells as ordinary changes, so LogUpdate
 * stays a pure diff engine with no selection awareness.
 *
 * Uses a SOLID selection background (theme-provided via StylePool.
 * setSelectionBg) that REPLACES each cell's bg while PRESERVING its fg —
 * matches native terminal selection. Previously SGR-7 inverse (swapped
 * fg/bg per cell), which fragmented badly over syntax-highlighted text:
 * every distinct fg color became a different bg stripe.
 *
 * Uses StylePool caches so on drag the only work per cell is a Map
 * lookup + packed-int write.
 */
export function applySelectionOverlay(
  screen: Screen,
  selection: SelectionState,
  stylePool: StylePool,
): void {
  const b = selectionBounds(selection)
  if (!b || leftoverGsSelectionBothEndsOff(selection)) return
  const { start, end } = b
  const width = screen.width
  const noSelect = screen.noSelect
  const range = selectionColRange(selection, width)
  for (let row = start.row; row <= end.row && row < screen.height; row++) {
    // densable _g: middle rows Ur [x1,x2), not 0..width-1 (left drag
    // wrapping into the /diff sibling pane).
    const colStart =
      row === start.row ? Math.max(start.col, range.lo) : range.lo
    const colEnd =
      row === end.row ? Math.min(end.col, width - 1, range.hi) : range.hi
    const rowOff = row * width
    for (let col = colStart; col <= colEnd; col++) {
      const idx = rowOff + col
      // Skip noSelect cells — gutters stay visually unchanged so it's
      // clear they're not part of the copy. Surrounding selectable cells
      // still highlight so the selection extent remains visible.
      if (noSelect[idx] === 1) continue
      const cell = cellAtIndex(screen, idx)
      setCellStyleId(screen, col, row, stylePool.withSelectionBg(cell.styleId))
    }
  }
}

export type LinkSpan = { row: number; from: number; to: number }

/** densable `rr` — hyperlink URL at (col, row), stepping left across wide char spacer tail. */
export function hyperlinkAt(
  screen: Screen,
  col: number,
  row: number,
): string | undefined {
  const cell = cellAt(screen, col, row)
  if (!cell?.hyperlink && cell?.width === CellWidth.SpacerTail) {
    return cellAt(screen, col - 1, row)?.hyperlink
  }
  return cell?.hyperlink
}

function linkSpanOnRow(
  screen: Screen,
  col: number,
  row: number,
  link: string,
): LinkSpan {
  let from = col
  while (hyperlinkAt(screen, from - 1, row) === link) from--
  let to = col
  while (hyperlinkAt(screen, to + 1, row) === link) to++
  return { row, from, to }
}

/**
 * densable `Nb` — underline the contiguous (and soft-wrapped) span of the
 * hovered link on `screen`. Returns the underlined spans.
 */
export function underlineHoveredLink(
  screen: Screen,
  col: number,
  row: number,
  link: string | undefined,
  stylePool: StylePool,
): LinkSpan[] {
  if (link === undefined || hyperlinkAt(screen, col, row) !== link) return []
  const origin = linkSpanOnRow(screen, col, row, link)
  const spans: LinkSpan[] = [origin]
  let cur = origin
  for (let r = row + 1; r < screen.height; r++) {
    const packed = screen.softWrap[r]!
    const startCol = softWrapStartCol(packed)
    if (
      packed === 0 ||
      cur.to + 1 !== softWrapContentEnd(packed) ||
      hyperlinkAt(screen, startCol, r) !== link
    ) {
      break
    }
    cur = linkSpanOnRow(screen, startCol, r, link)
    spans.push(cur)
  }
  cur = origin
  for (let r = row; r > 0; r--) {
    const packed = screen.softWrap[r]!
    const prevEndCol = softWrapContentEnd(packed) - 1
    if (
      packed === 0 ||
      cur.from !== softWrapStartCol(packed) ||
      hyperlinkAt(screen, prevEndCol, r - 1) !== link
    ) {
      break
    }
    cur = linkSpanOnRow(screen, prevEndCol, r - 1, link)
    spans.push(cur)
  }
  for (const span of spans) {
    for (let c = span.from; c <= span.to; c++) {
      const cell = cellAtIndex(screen, span.row * screen.width + c)
      setCellStyleId(screen, c, span.row, stylePool.withUnderline(cell.styleId))
    }
  }
  return spans
}

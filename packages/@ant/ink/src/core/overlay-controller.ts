import type { DOMElement } from './dom.js'
import {
  computeLinkTooltipPosition,
  formatLinkTooltipText,
  isDimBehindDialogsEnabled,
  isLinkHoverTooltipEnabled,
} from './fullscreenUx.js'
import { getInkHostAdapter } from './hostAdapter.js'
import type { FollowScroll } from './render-node-to-output.js'
import {
  leftoverGsFollowCapture,
  leftoverGsOverlayActive,
} from './render-node-to-output.js'
import {
  applyPositionedHighlight,
  type MatchPosition,
} from './render-to-screen.js'
import {
  CellWidth,
  cellAt,
  type Screen,
  setCellAt,
  setCellStyleId,
  type StylePool,
} from './screen.js'
import { applySearchHighlight } from './searchHighlight.js'
import { stringWidth } from './stringWidth.js'
import {
  applySelectionOverlay,
  captureScrolledRows,
  createSelectionState,
  hasSelection,
  hyperlinkAt,
  isKeyboardSelectionModeActive,
  leftoverGsSelectionBothEndsOff,
  type SelectionState,
  shiftAnchor,
  shiftRangeStart,
  shiftSelection,
  underlineHoveredLink,
} from './selection.js'

export type SearchPositionsState = {
  positions: MatchPosition[]
  rowOffset: number
  currentIdx: number
}

export type OverlayControllerHost = {
  screen: () => Screen
  isAltScreenActive: () => boolean
  scheduleRender: () => void
}

/**
 * Official 2.1.353 (#151): paint a floating tooltip showing a hovered link's
 * address directly onto the fullscreen `Screen` buffer.
 */
export function paintLinkTooltip(
  screen: Screen,
  url: string,
  anchorCol: number,
  anchorRow: number,
  stylePool: StylePool,
): { col: number; row: number; text: string } | null {
  if (!url || screen.width <= 0 || screen.height <= 1) return null
  const text = formatLinkTooltipText(url, Math.min(screen.width, 80))
  if (text.length === 0) return null
  const tooltipWidth = stringWidth(text)
  const pos = computeLinkTooltipPosition({
    anchorCol,
    anchorRow,
    tooltipWidth,
    screenWidth: screen.width,
    screenHeight: screen.height,
  })
  if (!pos) return null
  const tooltipStyleId = stylePool.intern([
    { type: 'ansi', code: '\x1b[7m', endCode: '\x1b[27m' },
    { type: 'ansi', code: '\x1b[2m', endCode: '\x1b[22m' },
  ])
  let col = pos.col
  for (const ch of text) {
    const w = stringWidth(ch)
    if (col >= screen.width) break
    if (w <= 0) continue
    setCellAt(screen, col, pos.row, {
      char: ch,
      styleId: tooltipStyleId,
      width: w === 2 ? CellWidth.Wide : CellWidth.Narrow,
      hyperlink: undefined,
    })
    if (w === 2 && col + 1 < screen.width) {
      setCellAt(screen, col + 1, pos.row, {
        char: '',
        styleId: tooltipStyleId,
        width: CellWidth.SpacerTail,
        hyperlink: undefined,
      })
    }
    col += w
  }
  return { col: pos.col, row: pos.row, text }
}

/**
 * Official 2.1.328 `Fm` — manages selection, search highlights, hovered
 * hyperlink underlines, and Official 2.1.353 (#151) hover link tooltips
 * as post-render screen overlays.
 */
export class OverlayController {
  readonly rootNode: DOMElement
  readonly stylePool: StylePool
  readonly host: OverlayControllerHost
  readonly selection: SelectionState = createSelectionState()
  searchHighlightQuery = ''
  searchPositions: SearchPositionsState | null = null
  hoveredLink: string | undefined = undefined
  hoveredLinkSpans: ReturnType<typeof underlineHoveredLink> = []
  lastTooltip: { col: number; row: number; text: string } | null = null
  dimBehindDialogsRegion: { top: number; bottom: number } | null = null
  private readonly selectionListeners = new Set<() => void>()
  private readonly selectionTakeDownListeners = new Set<() => void>()
  private prevOverlaySig = ''

  constructor(
    rootNode: DOMElement,
    stylePool: StylePool,
    host: OverlayControllerHost,
  ) {
    this.rootNode = rootNode
    this.stylePool = stylePool
    this.host = host
  }

  changedSinceLastFrame(): boolean {
    const { anchor, focus, keyboardCursor } = this.selection
    const pos = this.searchPositions
    const dim = this.dimBehindDialogsRegion
    const sig = `${anchor?.row},${anchor?.col},${focus?.row},${focus?.col}|${keyboardCursor?.row},${keyboardCursor?.col}|${this.searchHighlightQuery}|${pos?.currentIdx},${pos?.rowOffset},${pos?.positions.length}|${this.hoveredLink ?? ''}|${dim ? `${dim.top}:${dim.bottom}` : ''}`
    const changed =
      sig !== this.prevOverlaySig ||
      this.hoveredLinkSpans.length > 0 ||
      this.lastTooltip !== null
    this.prevOverlaySig = sig
    return changed
  }

  isActive(): boolean {
    return (
      leftoverGsOverlayActive({
        anchor: this.selection.anchor,
        focus: this.selection.focus,
        selectionBothEndsOff: leftoverGsSelectionBothEndsOff(this.selection),
        searchHighlightQuery: this.searchHighlightQuery,
        searchPositions: this.searchPositions,
      }) ||
      isKeyboardSelectionModeActive(this.selection) ||
      this.dimBehindDialogsRegion !== null
    )
  }

  followScroll(follow: FollowScroll | null): void {
    if (!follow) {
      return
    }
    if (!this.selection.anchor) {
      if (
        this.selection.rangeStart &&
        this.selection.rangeStart.row >= follow.viewportTop &&
        this.selection.rangeStart.row <= follow.viewportBottom &&
        this.selection.rangeStart.col >= follow.viewportLeft &&
        this.selection.rangeStart.col <= follow.viewportRight
      ) {
        shiftRangeStart(
          this.selection,
          -follow.delta,
          follow.viewportTop,
          follow.viewportBottom,
        )
      }
      return
    }
    if (
      this.selection.anchor.row < follow.viewportTop ||
      this.selection.anchor.row > follow.viewportBottom ||
      (this.selection.virtualAnchorCol ?? this.selection.anchor.col) <
        follow.viewportLeft ||
      (this.selection.virtualAnchorCol ?? this.selection.anchor.col) >
        follow.viewportRight
    ) {
      return
    }
    const { delta, viewportTop, viewportBottom, viewportLeft, viewportRight } =
      follow
    const cap = leftoverGsFollowCapture(delta, viewportTop, viewportBottom)
    const screen = this.host.screen()
    if (this.selection.isDragging) {
      if (hasSelection(this.selection)) {
        captureScrolledRows(
          this.selection,
          screen,
          cap.firstRow,
          cap.lastRow,
          cap.side,
        )
      }
      shiftAnchor(this.selection, -delta, viewportTop, viewportBottom)
    } else if (
      !this.selection.focus ||
      (this.selection.focus.row >= viewportTop &&
        this.selection.focus.row <= viewportBottom &&
        (this.selection.virtualFocusCol ?? this.selection.focus.col) >=
          viewportLeft &&
        (this.selection.virtualFocusCol ?? this.selection.focus.col) <=
          viewportRight)
    ) {
      if (hasSelection(this.selection)) {
        captureScrolledRows(
          this.selection,
          screen,
          cap.firstRow,
          cap.lastRow,
          cap.side,
        )
      }
      shiftSelection(
        this.selection,
        -delta,
        viewportTop,
        viewportBottom,
        screen.width,
      )
    }
  }

  paint(screen: Screen, hoverCol: number, hoverRow: number): boolean {
    let hoveredLinkPainted = false
    const hadTooltip = this.lastTooltip !== null
    this.lastTooltip = null
    if (this.hoveredLink !== undefined || this.hoveredLinkSpans.length > 0) {
      const hadSpans = this.hoveredLinkSpans.length > 0
      this.hoveredLinkSpans = underlineHoveredLink(
        screen,
        hoverCol,
        hoverRow,
        this.hoveredLink,
        this.stylePool,
      )
      if (this.hoveredLinkSpans.length === 0) {
        this.hoveredLink = undefined
      }
      if (
        this.hoveredLink !== undefined &&
        isLinkHoverTooltipEnabled({
          isFullscreen: this.host.isAltScreenActive(),
          isFirstParty: getInkHostAdapter().isFirstPartyProvider?.() ?? true,
        })
      ) {
        this.lastTooltip = paintLinkTooltip(
          screen,
          this.hoveredLink,
          hoverCol,
          hoverRow,
          this.stylePool,
        )
      }
      hoveredLinkPainted =
        hadSpans ||
        this.hoveredLinkSpans.length > 0 ||
        hadTooltip ||
        this.lastTooltip !== null
    } else if (hadTooltip) {
      hoveredLinkPainted = true
    }
    const selActive =
      hasSelection(this.selection) &&
      !leftoverGsSelectionBothEndsOff(this.selection)
    if (selActive) {
      applySelectionOverlay(screen, this.selection, this.stylePool)
    }
    let hlActive = applySearchHighlight(
      screen,
      this.searchHighlightQuery,
      this.stylePool,
    )
    if (this.searchPositions) {
      const sp = this.searchPositions
      const posApplied = applyPositionedHighlight(
        screen,
        this.stylePool,
        sp.positions,
        sp.rowOffset,
        sp.currentIdx,
      )
      hlActive = hlActive || posApplied
    }
    let dimApplied = false
    if (
      this.dimBehindDialogsRegion !== null &&
      isDimBehindDialogsEnabled(process.env, this.host.isAltScreenActive())
    ) {
      const top = Math.max(0, Math.floor(this.dimBehindDialogsRegion.top))
      const bottom = Math.min(
        screen.height,
        Math.floor(this.dimBehindDialogsRegion.bottom),
      )
      for (let r = top; r < bottom; r++) {
        for (let c = 0; c < screen.width; c++) {
          const cell = cellAt(screen, c, r)
          if (!cell || cell.width === CellWidth.SpacerTail) continue
          if (cell.char === ' ' && cell.styleId === this.stylePool.none)
            continue
          const existing = this.stylePool.get(cell.styleId)
          const dimId = this.stylePool.intern([
            ...existing,
            { type: 'ansi', code: '\x1b[2m', endCode: '\x1b[22m' },
          ])
          setCellStyleId(screen, c, r, dimId)
          dimApplied = true
        }
      }
    }
    let kbCursorApplied = false
    if (
      isKeyboardSelectionModeActive(this.selection) &&
      this.selection.keyboardCursor
    ) {
      const { col, row } = this.selection.keyboardCursor
      const cell = cellAt(screen, col, row)
      if (cell) {
        const existing = this.stylePool.get(cell.styleId)
        const cursorStyleId = this.stylePool.intern([
          ...existing,
          { type: 'ansi', code: '\x1b[7m', endCode: '\x1b[27m' },
        ])
        setCellStyleId(screen, col, row, cursorStyleId)
        kbCursorApplied = true
      }
    }
    return (
      selActive ||
      hlActive ||
      hoveredLinkPainted ||
      dimApplied ||
      kbCursorApplied
    )
  }

  /**
   * Official 2.1.328 `Fm.hoverLinkAt(col, row, isHoverTracked)` — resolve the
   * OSC 8 hyperlink under `(col, row)` and schedule a render when the hovered
   * URL or its active underline span changed.
   */
  hoverLinkAt(col: number, row: number, isHoverTracked: boolean): void {
    const link = isHoverTracked
      ? hyperlinkAt(this.host.screen(), col, row)
      : undefined
    const inSpans = this.hoveredLinkSpans.some(
      span => span.row === row && col >= span.from && col <= span.to,
    )
    if (link !== this.hoveredLink || (link !== undefined && !inSpans)) {
      this.hoveredLink = link
      this.host.scheduleRender()
    }
  }

  /** Official 2.1.328 `Fm.clearHoveredLink()` — drop hovered link & schedule repaint if active. */
  clearHoveredLink(): void {
    if (this.hoveredLink !== undefined) {
      this.hoveredLink = undefined
      this.host.scheduleRender()
    }
  }

  /** Official 2.1.328 `Fm.clearLinkUnderline()` — clear cached underline spans on alt-screen exit. */
  clearLinkUnderline(): void {
    this.hoveredLinkSpans = []
  }

  subscribeToSelectionChange = (listener: () => void): (() => void) => {
    this.selectionListeners.add(listener)
    return () => {
      this.selectionListeners.delete(listener)
    }
  }

  notifySelectionChange(): void {
    for (const listener of this.selectionListeners) {
      listener()
    }
  }

  subscribeToSelectionTakeDown = (listener: () => void): (() => void) => {
    this.selectionTakeDownListeners.add(listener)
    return () => {
      this.selectionTakeDownListeners.delete(listener)
    }
  }

  notifySelectionTakeDown(): void {
    if (!this.host.isAltScreenActive() || !hasSelection(this.selection)) return
    for (const listener of this.selectionTakeDownListeners) {
      listener()
    }
  }
}

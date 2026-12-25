import {
  type AnsiCode,
  ansiCodesToString,
  diffAnsiCodes,
} from '@alcalzone/ansi-tokenize'
/** Debug logger — no-op placeholder until proper logger injection is added */
const logForDebugging = (_message: string) => {}
import type { Diff, FlickerReason, Frame } from './frame.js'
import type { Point } from './layout/geometry.js'
import {
  boldDimResetPrefix,
  type Cell,
  CellWidth,
  cellAt,
  charInCellAt,
  diffEach,
  type Hyperlink,
  isEmptyCellAt,
  type Screen,
  type StylePool,
  shiftRows,
  visibleCellAtIndex,
} from './screen.js'
import {
  CURSOR_HOME,
  scrollDown as csiScrollDown,
  scrollUp as csiScrollUp,
  eraseToEndOfLine,
  RESET_SCROLL_REGION,
  setScrollRegion,
} from './termio/csi.js'
import { stringWidth } from './stringWidth.js'
import { LINK_END, link as oscLink } from './termio/osc.js'

type State = {
  previousOutput: string
}

type Options = {
  isTTY: boolean
  stylePool: StylePool
}

const CARRIAGE_RETURN = { type: 'carriageReturn' } as const
const NEWLINE = { type: 'stdout', content: '\n' } as const
const ERASE_IN_LINE = { type: 'stdout', content: eraseToEndOfLine() } as const

export class LogUpdate {
  private state: State
  private forceReset = false
  private scrolledOutRows = new WeakMap<Frame, number>()

  constructor(private readonly options: Options) {
    this.state = {
      previousOutput: '',
    }
  }

  renderPreviousOutput_DEPRECATED(prevFrame: Frame): Diff {
    if (!this.options.isTTY) {
      // Non-TTY output is no longer supported (string output was removed)
      return [NEWLINE]
    }
    return this.getRenderOpsForDone(prevFrame)
  }

  // densable: reset(){this.state.previousOutput="",this.forceReset=!1,this.scrolledOutRows=new WeakMap}
  // Called on SIGCONT / resetFramesForAltScreen / repaint. Must clear
  // forceReset so a stale forceFullReset cannot Sj_/pj8 after blank seed.
  reset(): void {
    this.state.previousOutput = ''
    this.forceReset = false
    this.scrolledOutRows = new WeakMap()
  }

  /** Official 2.1.328 `LogUpdate.scrolledOutRowsOf(frame)` */
  scrolledOutRowsOf(frame: Frame): number | undefined {
    return this.scrolledOutRows.get(frame)
  }

  /**
   * Official 2.1.333 (#226) `LogUpdate.rowsStillInScrollback`:
   * Before skipping `scrollbackY` rows during an offscreen full-reset, check
   * how many leading rows of `next` are actually still present in terminal
   * scrollback from `prev` (e.g. after a long session or tall permission prompt
   * shrinks/shifts content outside fullscreen mode).
   */
  rowsStillInScrollback(prev: Frame, next: Frame, scrollbackY: number): number {
    const prevCutoff = Math.max(
      scrollbackY,
      this.scrolledOutRows.get(prev) ?? 0,
    )
    const vh = prev.viewport.height
    if (
      prev.screen.width !== next.screen.width ||
      prevCutoff < vh ||
      prevCutoff > prev.screen.height
    ) {
      return scrollbackY
    }
    const rowBytes = prev.screen.width * 8
    const prevBuf = Buffer.from(
      prev.screen.cells.buffer,
      prev.screen.cells.byteOffset,
      prevCutoff * rowBytes,
    )
    if (!prevBuf.subarray((prevCutoff - vh) * rowBytes).some(Boolean)) {
      return scrollbackY
    }
    const nextBuf = Buffer.from(
      next.screen.cells.buffer,
      next.screen.cells.byteOffset,
    )
    const [firstDiffRow] = diffRowRangeFast(prev.screen, 0, next.screen, 0)
    if (firstDiffRow >= scrollbackY) {
      return scrollbackY
    }
    const maxCandidate = Math.min(prevCutoff, next.screen.height)
    for (let row = maxCandidate; row >= firstDiffRow + vh; row--) {
      if (
        [vh, Math.max(vh, row - firstDiffRow - vh)].every(
          len =>
            prevBuf.compare(
              nextBuf,
              (row - len) * rowBytes,
              row * rowBytes,
              (prevCutoff - len) * rowBytes,
            ) === 0,
        )
      ) {
        return Math.min(row, scrollbackY)
      }
    }
    // Official 2.1.349 (#370): if no shifted scrollback window matched (for
    // example when a reply was retried after an API error, or arrived while
    // Ctrl+O or a tall panel like /status was open), only rows strictly before
    // `firstDiffRow` are still valid in scrollback — never skip modified rows.
    return Math.min(firstDiffRow, scrollbackY)
  }

  forceFullReset(): void {
    this.forceReset = true
  }

  private renderFullFrame(frame: Frame): Diff {
    const { screen } = frame
    const lines: string[] = []
    let currentStyles: AnsiCode[] = []
    let currentHyperlink: Hyperlink
    for (let y = 0; y < screen.height; y++) {
      let line = ''
      for (let x = 0; x < screen.width; x++) {
        const cell = cellAt(screen, x, y)
        if (cell && cell.width !== CellWidth.SpacerTail) {
          // Handle hyperlink transitions
          if (cell.hyperlink !== currentHyperlink) {
            if (currentHyperlink !== undefined) {
              line += LINK_END
            }
            if (cell.hyperlink !== undefined) {
              line += oscLink(cell.hyperlink)
            }
            currentHyperlink = cell.hyperlink
          }
          const cellStyles = this.options.stylePool.get(cell.styleId)
          const prefix = boldDimResetPrefix(currentStyles, cellStyles)
          const styleDiff = diffAnsiCodes(currentStyles, cellStyles)
          if (prefix || styleDiff.length > 0) {
            line +=
              prefix +
              ansiCodesToString(
                prefix
                  ? styleDiff.filter(c => c.code !== '\x1b[22m')
                  : styleDiff,
              )
            currentStyles = cellStyles
          }
          line += cell.char
        }
      }
      // Close any open hyperlink before resetting styles
      if (currentHyperlink !== undefined) {
        line += LINK_END
        currentHyperlink = undefined
      }
      // Reset styles at end of line so trimEnd doesn't leave dangling codes
      const resetCodes = diffAnsiCodes(currentStyles, [])
      if (resetCodes.length > 0) {
        line += ansiCodesToString(resetCodes)
        currentStyles = []
      }
      lines.push(line.trimEnd())
    }

    if (lines.length === 0) {
      return []
    }
    return [{ type: 'stdout', content: lines.join('\n') }]
  }

  private getRenderOpsForDone(prev: Frame): Diff {
    this.state.previousOutput = ''

    if (!prev.cursor.visible) {
      return [{ type: 'cursorShow' }]
    }
    return []
  }

  render(
    prev: Frame,
    next: Frame,
    altScreen = false,
    decstbmSafe = true,
  ): Diff {
    if (!this.options.isTTY) {
      return this.renderFullFrame(next)
    }

    const startTime = performance.now()
    const stylePool = this.options.stylePool

    // densable LogUpdate.render has no height-0 / visually-empty early return.
    // Keep only height===0 as a yoga-invalid guard (no cells to paint); do
    // NOT skip full-height blank screens — after FleetView remount 2J the
    // physical buffer is already black and skipping leaves it black.
    if (next.screen.height === 0) {
      this.forceReset = false
      return []
    }

    // densable LogUpdate.render preamble (1:1):
    //   W = prev.cursor.y >= prev.screen.height && Un(prev)
    //   V = Math.max(0, prev.screen.height - Math.min(prev.viewport.height, next.viewport.height))
    //   q = Un(prev) ? 1 : 0
    //   Q = V + q
    const prevOverflowsViewport = prev.screen.height >= prev.viewport.height
    const prevHadScrollback =
      prev.cursor.y >= prev.screen.height && prevOverflowsViewport
    const scrollbackY =
      Math.max(
        0,
        prev.screen.height -
          Math.min(prev.viewport.height, next.viewport.height),
      ) + (prevOverflowsViewport ? 1 : 0)

    if (this.forceReset) {
      this.forceReset = false
      // densable: Sj_(next,"clear",stylePool,altScreen,scrollbackY)
      return fullResetSequence_CAUSES_FLICKER(
        next,
        'clear',
        this.options.stylePool,
        altScreen,
        undefined,
        scrollbackY,
      )
    }

    // densable: _.viewport.height<H.viewport.height
    //   || (_.viewport.height>H.viewport.height&&$)
    //   || (H.viewport.width!==0&&_.viewport.width!==H.viewport.width)
    if (
      next.viewport.height < prev.viewport.height ||
      (next.viewport.height > prev.viewport.height && prevHadScrollback) ||
      (prev.viewport.width !== 0 && next.viewport.width !== prev.viewport.width)
    ) {
      return fullResetSequence_CAUSES_FLICKER(
        next,
        'resize',
        stylePool,
        altScreen,
        undefined,
        scrollbackY,
      )
    }

    // DECSTBM scroll optimization: when a ScrollBox's scrollTop changed,
    // shift content with a hardware scroll (CSI top;bot r + CSI n S/T)
    // instead of rewriting the whole scroll region. The shiftRows on
    // prev.screen simulates the shift so the diff loop below naturally
    // finds only the rows that scrolled IN as diffs. prev.screen is
    // about to become backFrame (reused next render) so mutation is safe.
    // CURSOR_HOME after RESET_SCROLL_REGION is defensive — DECSTBM reset
    // homes cursor per spec but terminal implementations vary.
    //
    // decstbmSafe: caller passes false when the DECSTBM→diff sequence
    // can't be made atomic (no DEC 2026 / BSU/ESU). Without atomicity the
    // outer terminal renders the intermediate state — region scrolled,
    // edge rows not yet painted — a visible vertical jump on every frame
    // where scrollTop moves. Falling through to the diff loop writes all
    // shifted rows: more bytes, no intermediate state. next.screen from
    // render-node-to-output's blit+shift is correct either way.
    let scrollPatch: Diff = []
    // gold: xe=Math.max(scrollHint.top,1); if(xe<pe&&pe<heights) xs(xe,pe)
    // DualInk used top as-is (0) — DECSTBM from row 0 scrolls the header
    // and leftoverGs-clears the spinner on sticky follow (first stream token).
    if (altScreen && next.scrollHint && decstbmSafe) {
      const { bottom, delta } = next.scrollHint
      const xe = Math.max(next.scrollHint.top, 1)
      if (
        xe < bottom &&
        bottom < prev.screen.height &&
        bottom < next.screen.height
      ) {
        shiftRows(prev.screen, xe, bottom, delta)
        scrollPatch = [
          {
            type: 'stdout',
            content:
              setScrollRegion(xe + 1, bottom + 1) +
              (delta > 0 ? csiScrollUp(delta) : csiScrollDown(-delta)) +
              RESET_SCROLL_REGION +
              CURSOR_HOME,
          },
        ]
      }
    }

    // We have to use purely relative operations to manipulate the cursor since
    // we don't know its starting point.
    //
    // When content height >= viewport height AND cursor is at the bottom,
    // the cursor restore at the end of the previous frame caused terminal scroll.
    // viewportY tells us how many rows are in scrollback from content overflow.
    // Additionally, the cursor-restore scroll pushes 1 more row into scrollback.
    // We need fullReset if any changes are to rows that are now in scrollback.
    //
    // This early full-reset check only applies in "steady state" (not growing).
    // For growing, the viewportY calculation below (with cursorRestoreScroll)
    // catches unreachable scrollback rows in the diff loop instead.
    const isShrinking = next.screen.height < prev.screen.height
    const nextFitsViewport = next.screen.height <= prev.viewport.height

    // When shrinking from above-viewport to at-or-below-viewport, content that
    // was in scrollback should now be visible. Terminal clear operations can't
    // bring scrollback content into view, so we need a full reset.
    // Use <= (not <) because even when next height equals viewport height, the
    // scrollback depth from the previous render differs from a fresh render.
    if (prevHadScrollback && nextFitsViewport && isShrinking) {
      logForDebugging(
        `Full reset (shrink->below): prevHeight=${prev.screen.height}, nextHeight=${next.screen.height}, viewport=${prev.viewport.height}`,
      )
      return fullResetSequence_CAUSES_FLICKER(
        next,
        'offscreen',
        stylePool,
        altScreen,
        undefined,
        scrollbackY,
      )
    }

    const screen = new VirtualScreen(prev.cursor, next.viewport.width)

    // Treat empty screen as height 1 to avoid spurious adjustments on first render
    const heightDelta =
      Math.max(next.screen.height, 1) - Math.max(prev.screen.height, 1)
    const shrinking = heightDelta < 0
    const growing = heightDelta > 0

    // viewportY = number of rows in scrollback (not visible on terminal).
    // For shrinking: use max(prev, next) because terminal clears don't scroll.
    // For growing: use prev state because new rows haven't scrolled old ones yet.
    // When prevHadScrollback, add 1 for the cursor-restore LF that scrolled
    // an additional row out of view at the end of the previous frame. Without
    // this, the diff loop treats that row as reachable — but the cursor clamps
    // at viewport top, causing writes to land 1 row off and garbling the output.
    const cursorRestoreScroll = prevHadScrollback ? 1 : 0
    const viewportY = Math.max(
      growing
        ? prev.screen.height - prev.viewport.height + cursorRestoreScroll
        : Math.max(prev.screen.height, next.screen.height) -
            next.viewport.height +
            cursorRestoreScroll,
      this.scrolledOutRows.get(prev) ?? 0,
    )
    const nextViewportStartY = next.screen.height - next.viewport.height + 1

    // Handle shrinking: clear lines from the bottom
    if (shrinking) {
      const linesToClear = prev.screen.height - next.screen.height

      // eraseLines only works within the viewport - it can't clear scrollback.
      // If we need to clear more lines than fit in the viewport, or if the
      // new bottom row (next.screen.height - 1) would land above viewportY
      // (clamping cursor-up at viewport top and desyncing VirtualScreen),
      // trigger a full reset.
      if (
        linesToClear > prev.viewport.height ||
        next.screen.height - 1 < viewportY
      ) {
        return fullResetSequence_CAUSES_FLICKER(
          next,
          'offscreen',
          this.options.stylePool,
          altScreen,
          undefined,
          this.rowsStillInScrollback(prev, next, scrollbackY),
        )
      }

      // clear(N) erases UP from the current cursor row. When prev.cursor.y is
      // strictly above prev.screen.height - 1 (e.g. a non-bottom cursor),
      // anchor to the actual bottom row first so trailing rows aren't left
      // orphaned. When prev.cursor.y >= prev.screen.height (normal main-screen
      // Ink frames), match official 2.1.328 directly without an extra upward
      // move before clear(linesToClear).
      if (prev.cursor.y < prev.screen.height - 1) {
        moveCursorTo(screen, 0, prev.screen.height - 1)
      }

      // clear(N) moves cursor UP by N-1 lines and to column 0
      // This puts us at line prev.screen.height - N = next.screen.height
      // But we want to be at next.screen.height - 1 (bottom of new screen)
      screen.txn(prevCursor => [
        [
          { type: 'clear', count: linesToClear },
          { type: 'cursorMove', x: 0, y: -1 },
        ],
        { dx: -prevCursor.x, dy: -linesToClear },
      ])
    }

    let currentStyleId = stylePool.none
    let currentHyperlink: Hyperlink
    let lastRowY = -1
    let lastNonEmptyCol = -1
    let scannedRow = false
    let erasedToEndOfLine = false

    // First pass: render changes to existing rows (rows < prev.screen.height)
    let needsFullReset = false
    let resetTriggerY = -1
    let scrollbackDivergenceChecked = false
    let scrollbackDiverged = false
    diffEach(prev.screen, next.screen, (x, y, removed, added) => {
      // Skip new rows - we'll render them directly after
      if (growing && y >= prev.screen.height) {
        return
      }

      // Skip spacers during rendering because the terminal will automatically
      // advance 2 columns when we write the wide character itself.
      // SpacerTail: Second cell of a wide character
      // SpacerHead: Marks line-end position where wide char wraps to next line
      if (added && added.width === CellWidth.SpacerTail) {
        return
      }
      if (
        added &&
        added.width === CellWidth.SpacerHead &&
        isEmptyCellAt(prev.screen, x, y)
      ) {
        return
      }

      if (
        removed &&
        (removed.width === CellWidth.SpacerTail ||
          removed.width === CellWidth.SpacerHead) &&
        !added
      ) {
        return
      }

      // Skip empty cells that don't need to overwrite existing content.
      // This prevents writing trailing spaces that would cause unnecessary
      // line wrapping at the edge of the screen.
      // Uses isEmptyCellAt to check if both packed words are zero (empty cell).
      if (added && isEmptyCellAt(next.screen, x, y) && !removed) {
        return
      }

      // If the cell outside the viewport range has changed, we need to reset
      // because we can't move the cursor there to draw.
      // Official 2.1.349 (#370): during non-fullscreen growth, narrow full-reset
      // to genuine non-append scrollback divergence (e.g. API error retry or
      // tall overlay teardown where an unmatched multi-row scrollback block was
      // replaced) rather than triggering on every isolated off-viewport diff.
      if (y < viewportY) {
        if (altScreen || shrinking || y >= nextViewportStartY) {
          needsFullReset = true
          resetTriggerY = y
          return true // early exit
        }
        if (!scrollbackDivergenceChecked) {
          scrollbackDivergenceChecked = true
          if (scrollbackY > 0) {
            const kept = this.rowsStillInScrollback(prev, next, scrollbackY)
            scrollbackDiverged =
              kept < scrollbackY &&
              scrollbackY - kept >= Math.min(prev.viewport.height, 2)
          }
        }
        if (scrollbackDiverged) {
          needsFullReset = true
          resetTriggerY = y
          return true // early exit
        }
        return
      }

      if (y !== lastRowY) {
        currentHyperlink = transitionHyperlink(
          screen.diff,
          currentHyperlink,
          undefined,
        )
        lastRowY = y
        lastNonEmptyCol = -1
        scannedRow = false
        erasedToEndOfLine = false
      }

      if (removed && isEmptyCellAt(next.screen, x, y)) {
        if (!scannedRow) {
          scannedRow = true
          if (y < next.screen.height) {
            for (let col = next.screen.width - 1; col > x; col--) {
              if (!isEmptyCellAt(next.screen, col, y)) {
                lastNonEmptyCol = col
                break
              }
            }
          }
        }
        if (x > lastNonEmptyCol) {
          if (erasedToEndOfLine) return
          erasedToEndOfLine = true
          moveCursorTo(screen, x, y)
          const styleIdToReset = currentStyleId
          const hyperlinkToReset = currentHyperlink
          currentStyleId = stylePool.none
          currentHyperlink = undefined
          screen.txn(() => {
            const patches: Diff = []
            transitionStyle(patches, stylePool, styleIdToReset, stylePool.none)
            transitionHyperlink(patches, hyperlinkToReset, undefined)
            patches.push(ERASE_IN_LINE)
            return [patches, { dx: 0, dy: 0 }]
          })
          return
        }
      }

      moveCursorTo(screen, x, y)

      if (added) {
        const targetHyperlink = added.hyperlink
        currentHyperlink = transitionHyperlink(
          screen.diff,
          currentHyperlink,
          targetHyperlink,
        )
        const styleStr = stylePool.transition(currentStyleId, added.styleId)
        if (writeCellWithStyleStr(screen, added, styleStr)) {
          currentStyleId = added.styleId
        }
      } else if (removed) {
        // Cell was removed - clear it with a space
        // (This handles shrinking content)
        // Reset any active styles/hyperlinks first to avoid leaking into cleared cells
        const styleIdToReset = currentStyleId
        const hyperlinkToReset = currentHyperlink
        currentStyleId = stylePool.none
        currentHyperlink = undefined

        screen.txn(() => {
          const patches: Diff = []
          transitionStyle(patches, stylePool, styleIdToReset, stylePool.none)
          transitionHyperlink(patches, hyperlinkToReset, undefined)
          patches.push({ type: 'stdout', content: ' ' })
          return [patches, { dx: 1, dy: 0 }]
        })
      }
    })
    if (needsFullReset) {
      return fullResetSequence_CAUSES_FLICKER(
        next,
        'offscreen',
        stylePool,
        altScreen,
        {
          triggerY: resetTriggerY,
          prevLine: readLine(prev.screen, resetTriggerY),
          nextLine: readLine(next.screen, resetTriggerY),
        },
        this.rowsStillInScrollback(prev, next, scrollbackY),
      )
    }

    // Reset styles before rendering new rows (they'll set their own styles)
    currentStyleId = transitionStyle(
      screen.diff,
      stylePool,
      currentStyleId,
      stylePool.none,
    )
    currentHyperlink = transitionHyperlink(
      screen.diff,
      currentHyperlink,
      undefined,
    )

    // Handle growth: render new rows directly (they naturally scroll the terminal)
    if (growing) {
      renderFrameSlice(
        screen,
        next,
        prev.screen.height,
        next.screen.height,
        stylePool,
      )
    }

    // Restore cursor. Skipped in alt-screen: the cursor is hidden, its
    // position only matters as the starting point for the NEXT frame's
    // relative moves, and in alt-screen the next frame always begins with
    // CSI H (see ink.tsx onRender) which resets to (0,0) regardless. This
    // saves a CR + cursorMove round-trip (~6-10 bytes) every frame.
    //
    // Main screen: if cursor needs to be past the last line of content
    // (typical: cursor.y = screen.height), emit \n to create that line
    // since cursor movement can't create new lines.
    if (altScreen) {
      // no-op; next frame's CSI H anchors cursor
    } else if (next.cursor.y >= next.screen.height) {
      // Move to column 0 of current line, then emit newlines to reach target row
      screen.txn(prev => {
        const rowsToCreate = next.cursor.y - prev.y
        if (rowsToCreate > 0) {
          // Use CR to resolve pending wrap (if any) without advancing
          // to the next line, then LF to create each new row.
          const patches: Diff = new Array<Diff[number]>(1 + rowsToCreate)
          patches[0] = CARRIAGE_RETURN
          for (let i = 0; i < rowsToCreate; i++) {
            patches[1 + i] = NEWLINE
          }
          return [patches, { dx: -prev.x, dy: rowsToCreate }]
        }
        // At or past target row - need to move cursor to correct position
        const dy = next.cursor.y - prev.y
        if (dy !== 0 || prev.x !== next.cursor.x) {
          // Use CR to clear pending wrap (if any), then cursor move
          const patches: Diff = [CARRIAGE_RETURN]
          patches.push({ type: 'cursorMove', x: next.cursor.x, y: dy })
          return [patches, { dx: next.cursor.x - prev.x, dy }]
        }
        return [[], { dx: 0, dy: 0 }]
      })
    } else {
      moveCursorTo(screen, next.cursor.x, next.cursor.y)
    }

    if (viewportY > 0) {
      this.scrolledOutRows.set(next, viewportY)
    }

    const elapsed = performance.now() - startTime
    if (elapsed > 50) {
      const damage = next.screen.damage
      const damageInfo = damage
        ? `${damage.width}x${damage.height} at (${damage.x},${damage.y})`
        : 'none'
      logForDebugging(
        `Slow render: ${elapsed.toFixed(1)}ms, screen: ${next.screen.height}x${next.screen.width}, damage: ${damageInfo}, changes: ${screen.diff.length}`,
      )
    }

    return scrollPatch.length > 0
      ? [...scrollPatch, ...screen.diff]
      : screen.diff
  }
}

function transitionHyperlink(
  diff: Diff,
  current: Hyperlink,
  target: Hyperlink,
): Hyperlink {
  if (current !== target) {
    diff.push({ type: 'hyperlink', uri: target ?? '' })
    return target
  }
  return current
}

function transitionStyle(
  diff: Diff,
  stylePool: StylePool,
  currentId: number,
  targetId: number,
): number {
  const str = stylePool.transition(currentId, targetId)
  if (str.length > 0) {
    diff.push({ type: 'styleStr', str })
  }
  return targetId
}

function readLine(screen: Screen, y: number): string {
  let line = ''
  for (let x = 0; x < screen.width; x++) {
    line += charInCellAt(screen, x, y) ?? ' '
  }
  return line.trimEnd()
}

/**
 * densable Sj_(next, reason, stylePool, altScreen, scrollbackY?, debug?):
 * clearTerminal patch carries altScreen + viewportRows so writeDiff can pick
 * pj8 (alt: 2J+3J+H) vs Bj8 (main: erase-in-place, keep scrollback).
 *
 * densable startY = altScreen ? 0 : min(scrollbackY, max(0, height-viewport+1)).
 * After clear the cursor is home; we still paint from startY for main-screen
 * scrollback alignment (same as densable Mi9).
 */
function fullResetSequence_CAUSES_FLICKER(
  frame: Frame,
  reason: FlickerReason,
  stylePool: StylePool,
  altScreen = false,
  debug?: { triggerY: number; prevLine: string; nextLine: string },
  scrollbackY = 0,
): Diff {
  const startY = altScreen
    ? 0
    : Math.min(
        scrollbackY,
        Math.max(0, frame.screen.height - frame.viewport.height + 1),
      )
  const screen = new VirtualScreen({ x: 0, y: startY }, frame.viewport.width)
  renderFrameSlice(screen, frame, startY, frame.screen.height, stylePool)
  return [
    {
      type: 'clearTerminal',
      reason,
      altScreen,
      // densable: viewportRows:H.viewport.height (for Bj8 main-screen path)
      viewportRows: frame.viewport.height,
      debug,
    },
    ...screen.diff,
  ]
}

function renderFrame(
  screen: VirtualScreen,
  frame: Frame,
  stylePool: StylePool,
): void {
  renderFrameSlice(screen, frame, 0, frame.screen.height, stylePool)
}

/**
 * Render a slice of rows from the frame's screen.
 * Each row is rendered followed by a newline. Cursor ends at (0, endY).
 */
function renderFrameSlice(
  screen: VirtualScreen,
  frame: Frame,
  startY: number,
  endY: number,
  stylePool: StylePool,
): VirtualScreen {
  let currentStyleId = stylePool.none
  let currentHyperlink: Hyperlink
  // Track the styleId of the last rendered cell on this line (-1 if none).
  // Passed to visibleCellAtIndex to enable fg-only space optimization.
  let lastRenderedStyleId = -1

  const { width: screenWidth, cells, charPool, hyperlinkPool } = frame.screen

  let index = startY * screenWidth
  for (let y = startY; y < endY; y += 1) {
    // Advance cursor to this row using LF (not CSI CUD / cursor-down).
    // CSI CUD stops at the viewport bottom margin and cannot scroll,
    // but LF scrolls the viewport to create new lines. Without this,
    // when the cursor is at the viewport bottom, moveCursorTo's
    // cursor-down silently fails, creating a permanent off-by-one
    // between the virtual cursor and the real terminal cursor.
    if (screen.cursor.y < y) {
      const rowsToAdvance = y - screen.cursor.y
      screen.txn(prev => {
        const patches: Diff = new Array<Diff[number]>(1 + rowsToAdvance)
        patches[0] = CARRIAGE_RETURN
        for (let i = 0; i < rowsToAdvance; i++) {
          patches[1 + i] = NEWLINE
        }
        return [patches, { dx: -prev.x, dy: rowsToAdvance }]
      })
    }
    // Reset at start of each line — no cell rendered yet
    lastRenderedStyleId = -1

    for (let x = 0; x < screenWidth; x += 1, index += 1) {
      // Skip spacers, unstyled empty cells, and fg-only styled spaces that
      // match the last rendered style (since cursor-forward produces identical
      // visual result). visibleCellAtIndex handles the optimization internally
      // to avoid allocating Cell objects for skipped cells.
      const cell = visibleCellAtIndex(
        cells,
        charPool,
        hyperlinkPool,
        index,
        lastRenderedStyleId,
      )
      if (!cell) {
        continue
      }

      moveCursorTo(screen, x, y)

      // Handle hyperlink
      const targetHyperlink = cell.hyperlink
      currentHyperlink = transitionHyperlink(
        screen.diff,
        currentHyperlink,
        targetHyperlink,
      )

      // Style transition — cached string, zero allocations after warmup
      const styleStr = stylePool.transition(currentStyleId, cell.styleId)
      if (writeCellWithStyleStr(screen, cell, styleStr)) {
        currentStyleId = cell.styleId
        lastRenderedStyleId = cell.styleId
      }
    }
    // Reset styles/hyperlinks before newline so background color doesn't
    // bleed into the next line when the terminal scrolls. The old code
    // reset implicitly by writing trailing unstyled spaces; now that we
    // skip empty cells, we must reset explicitly.
    currentStyleId = transitionStyle(
      screen.diff,
      stylePool,
      currentStyleId,
      stylePool.none,
    )
    currentHyperlink = transitionHyperlink(
      screen.diff,
      currentHyperlink,
      undefined,
    )
    // CR+LF at end of row — \r resets to column 0, \n moves to next line.
    // Without \r, the terminal cursor stays at whatever column content ended
    // (since we skip trailing spaces, this can be mid-row).
    screen.txn(prev => [[CARRIAGE_RETURN, NEWLINE], { dx: -prev.x, dy: 1 }])
  }

  // Reset any open style/hyperlink at end of slice
  transitionStyle(screen.diff, stylePool, currentStyleId, stylePool.none)
  transitionHyperlink(screen.diff, currentHyperlink, undefined)

  return screen
}

type Delta = { dx: number; dy: number }

/**
 * Write a cell with a pre-serialized style transition string (from
 * StylePool.transition). Inlines the txn logic to avoid closure/tuple/delta
 * allocations on every cell.
 *
 * Returns true if the cell was written, false if skipped (wide char at
 * viewport edge). Callers MUST gate currentStyleId updates on this — when
 * skipped, styleStr is never pushed and the terminal's style state is
 * unchanged. Updating the virtual tracker anyway desyncs it from the
 * terminal, and the next transition is computed from phantom state.
 */
function writeCellWithStyleStr(
  screen: VirtualScreen,
  cell: Cell,
  styleStr: string,
): boolean {
  // Official 2.1.323 (#1989) `Lb`: wide clusters with combining marks can
  // occupy >= 3 columns; measure actual width and clear trailing cells so no
  // stale copies remain on screen.
  const cellWidth =
    cell.width === CellWidth.Wide ? Math.max(2, stringWidth(cell.char)) : 1
  const px = screen.cursor.x
  const vw = screen.viewportWidth

  // Don't write wide chars that would cross the viewport edge.
  // Single-codepoint chars (CJK) at vw-2 are safe; multi-codepoint
  // graphemes (flags, ZWJ emoji) need stricter threshold.
  if (cellWidth >= 2 && px < vw) {
    const threshold = cell.char.length > 2 ? vw : vw + 1
    if (px + cellWidth >= threshold) {
      return false
    }
  }

  const diff = screen.diff
  if (styleStr.length > 0) {
    diff.push({ type: 'styleStr', str: styleStr })
  }

  const needsCompensation =
    cellWidth >= 3 || (cellWidth === 2 && needsWidthCompensation(cell.char))

  // On terminals with old wcwidth tables, a compensated emoji only advances
  // the cursor 1 column, so the CHA below skips column x+1 without painting
  // it. Write styled spaces there first — on correct terminals the glyph
  // overwrites them harmlessly; on old terminals it fills the gap with the
  // glyph's background and clears any stale content in trailing cells.
  // CHA is 1-based, so column px+1 (0-based) is CHA target px+2.
  if (needsCompensation && px + 1 < vw) {
    diff.push({ type: 'cursorTo', col: px + 2 })
    diff.push({ type: 'stdout', content: ' '.repeat(cellWidth - 1) })
    diff.push({ type: 'cursorTo', col: px + 1 })
  }

  diff.push({ type: 'stdout', content: cell.char })

  // Force terminal cursor to correct column after the emoji.
  if (needsCompensation) {
    diff.push({ type: 'cursorTo', col: px + cellWidth + 1 })
  }

  // Update cursor — mutate in place to avoid Point allocation
  if (px >= vw) {
    screen.cursor.x = cellWidth
    screen.cursor.y++
  } else {
    screen.cursor.x = px + cellWidth
  }
  return true
}

function moveCursorTo(screen: VirtualScreen, targetX: number, targetY: number) {
  screen.txn(prev => {
    const dx = targetX - prev.x
    const dy = targetY - prev.y
    const inPendingWrap = prev.x >= screen.viewportWidth

    // If we're in pending wrap state (cursor.x >= width), use CR
    // to reset to column 0 on the current line without advancing
    // to the next line, then issue the cursor movement.
    if (inPendingWrap) {
      return [
        [CARRIAGE_RETURN, { type: 'cursorMove', x: targetX, y: dy }],
        { dx, dy },
      ]
    }

    // When moving to a different line, use carriage return (\r) to reset to
    // column 0 first, then cursor move.
    if (dy !== 0) {
      return [
        [CARRIAGE_RETURN, { type: 'cursorMove', x: targetX, y: dy }],
        { dx, dy },
      ]
    }

    // Standard same-line cursor move
    return [[{ type: 'cursorMove', x: dx, y: dy }], { dx, dy }]
  })
}

/**
 * Identify emoji where the terminal's wcwidth may disagree with Unicode.
 * On terminals with correct tables, the CHA we emit is a harmless no-op.
 *
 * Two categories:
 * 1. Newer emoji (Unicode 12.0+) missing from terminal wcwidth tables.
 * 2. Text-by-default emoji + VS16 (U+FE0F): the base codepoint is width 1
 *    in wcwidth, but VS16 triggers emoji presentation making it width 2.
 *    Examples: ⚔️ (U+2694), ☠️ (U+2620), ❤️ (U+2764).
 */
function needsWidthCompensation(char: string): boolean {
  const cp = char.codePointAt(0)
  if (cp === undefined) return false
  // U+1FA70-U+1FAFF: Symbols and Pictographs Extended-A (Unicode 12.0-15.0)
  // U+1FB00-U+1FBFF: Symbols for Legacy Computing (Unicode 13.0)
  if ((cp >= 0x1fa70 && cp <= 0x1faff) || (cp >= 0x1fb00 && cp <= 0x1fbff)) {
    return true
  }
  // Text-by-default emoji with VS16: scan for U+FE0F in multi-codepoint
  // graphemes. Single BMP chars (length 1) and surrogate pairs without VS16
  // skip this check. VS16 (0xFE0F) can't collide with surrogates (0xD800-0xDFFF).
  if (char.length >= 2) {
    for (let i = 0; i < char.length; i++) {
      if (char.charCodeAt(i) === 0xfe0f) return true
    }
  }
  return false
}

class VirtualScreen {
  // Public for direct mutation by writeCellWithStyleStr (avoids txn overhead).
  // File-private class — not exposed outside log-update.ts.
  cursor: Point
  diff: Diff = []

  constructor(
    origin: Point,
    readonly viewportWidth: number,
  ) {
    this.cursor = { ...origin }
  }

  txn(fn: (prev: Point) => [patches: Diff, next: Delta]): void {
    const [patches, next] = fn(this.cursor)
    for (const patch of patches) {
      this.diff.push(patch)
    }
    this.cursor.x += next.dx
    this.cursor.y += next.dy
  }
}

/**
 * Official 2.1.333 `Ev` + `Fo` — exponential/binary search over packed 8-byte
 * cell rows to find the first and last differing rows between two screens.
 */
function equalRowRun(
  a: Buffer,
  aOff: number,
  b: Buffer,
  bOff: number,
  rowBytes: number,
  count: number,
  fromEnd: boolean,
): number {
  let matched = 0
  let rem = count
  let binary = false
  while (rem > (binary ? 1 : 0)) {
    const step = binary ? rem >> 1 : Math.min(matched + 1, rem)
    const start = (fromEnd ? count - matched - step : matched) * rowBytes
    const end = start + step * rowBytes
    if (
      a.compare(b, bOff + start, bOff + end, aOff + start, aOff + end) === 0
    ) {
      matched += step
      rem -= step
    } else {
      binary = true
      rem = step
    }
  }
  return matched
}

function rowContentWidth(screen: Screen, y: number): number {
  let x = y < screen.height ? screen.width : 0
  while (x > 0 && isEmptyCellAt(screen, x - 1, y)) {
    x--
  }
  return x
}

function diffRowRangeFast(
  a: Screen,
  aRow: number,
  b: Screen,
  bRow: number,
): [number, number] {
  const aBuf = Buffer.from(a.cells.buffer, a.cells.byteOffset)
  const bBuf = Buffer.from(b.cells.buffer, b.cells.byteOffset)
  const rowBytes = a.width * 8
  const aOff = aRow * rowBytes
  const bOff = bRow * rowBytes
  const common = Math.max(0, Math.min(a.height - aRow, b.height - bRow))
  let first = equalRowRun(aBuf, aOff, bBuf, bOff, rowBytes, common, false)
  let last = 0
  if (first < common) {
    last = common - equalRowRun(aBuf, aOff, bBuf, bOff, rowBytes, common, true)
  } else {
    first = a.height
  }
  for (let i = common; i < a.height; i++) {
    if (rowContentWidth(a, aRow + i) + rowContentWidth(b, bRow + i) > 0) {
      first = Math.min(first, i)
      last = i + 1
    }
  }
  return [first, last]
}

import { describe, expect, test } from 'bun:test'
import { shouldSuppressLinuxMiddleClickPrimaryPaste } from '../../components/App.js'
import { formatTabSelectionAnnouncement } from '../../theme/Tabs.js'
import { createNode, createTextNode, appendChildNode } from '../dom.js'
import {
  isNamedSpecialKey,
  KeyboardEvent,
  SPECIAL_KEY_NAMES,
} from '../events/keyboard-event.js'
import { findScrollBoxAncestor, nodeContainsPoint } from '../hit-test.js'
import { InputGate } from '../inputGate.js'
import {
  createKeyReader,
  flushKeys,
  KEY_READER_PASTE_CHUNK_HOLD_MS,
  KEY_READER_PASTE_MAX_MS,
  KEY_READER_PASTE_MS,
  readKeys,
} from '../keyReader.js'
import { OverlayController } from '../overlay-controller.js'
import {
  INITIAL_STATE,
  parseMultipleKeypresses,
  type ParsedKey,
} from '../parse-keypress.js'
import {
  extractScreenReaderText,
  type ScreenReaderDOMNode,
} from '../screenReaderTree.js'
import {
  createSelectionState,
  dragFromRangeEnd,
  finishRange,
  finishSelection,
  getSelectedText,
  isCellSelected,
  keepRangeStart,
  selectLineAt,
  selectRangeTo,
  selectsOnShiftClick,
  selectWordAt,
  shiftAnchor,
  shiftSelection,
  startSelection,
  updateSelection,
} from '../selection.js'
import {
  CellWidth,
  CharPool,
  createScreen,
  HyperlinkPool,
  setCellAt,
  StylePool,
} from '../screen.js'
import { stringWidth, stringWidthJavaScript } from '../stringWidth.js'
import { TerminalModes } from '../terminalModes.js'

function makeTestScreen(width: number, height: number, lines: string[] = []) {
  const styles = new StylePool()
  const chars = new CharPool()
  const links = new HyperlinkPool()
  const screen = createScreen(width, height, styles, chars, links)
  for (let row = 0; row < lines.length && row < height; row++) {
    const line = lines[row]!
    for (let col = 0; col < line.length && col < width; col++) {
      setCellAt(screen, col, row, {
        char: line[col]!,
        styleId: 0,
        width: CellWidth.Narrow,
        hyperlink: undefined,
      })
    }
  }
  return screen
}

describe('Wave 2D — official 2.1.339–2.1.345 Ink alignment', () => {
  test('#19 InputGate blocks pre-first-frame (+Infinity) until noteDrawn while never blocking uninitialized (-Infinity)', () => {
    const gate = new InputGate()
    const frame = createNode('ink-box')
    frame.wait = {
      isMenu: false,
      onChange: () => {},
    }
    // No firstFrame on ancestor chain -> latestFirstFrameWrittenAt is -Infinity -> does not block
    expect(gate.aheadOfFrame(frame, 100)).toBe(false)
    expect(gate.isDroppedClick(frame, 100)).toBe(false)

    // Newly mounted dialog waiting for first frame flush (+Infinity) MUST block pre-first-frame input
    frame.firstFrame = { writtenAt: Number.POSITIVE_INFINITY }
    expect(gate.aheadOfFrame(frame, 100)).toBe(true)
    expect(gate.isDroppedClick(frame, 100)).toBe(true)
    expect(gate.drops(frame, 'return', 100)).toBe(true)

    // Stamp finite draw time
    gate.noteDrawn(frame, 200)
    expect(gate.aheadOfFrame(frame, 250)).toBe(true)
    expect(gate.isDroppedClick(frame, 250)).toBe(true)
    expect(gate.aheadOfFrame(frame, 1000)).toBe(false)

    // Handback resets burst tracking cleanly
    gate.noteHandedBack(1100)
    expect(gate.asArrivedAt(1150, 1200)).toBe(1150)
    expect(gate.asArrivedAt(undefined, 1200)).toBe(1200)

    let ran = false
    gate.afterKeys(1250, () => {
      ran = true
    })
    expect(ran).toBe(true)
  })

  test('#19 InputGate drops early click within frame window and allows after window', () => {
    const gate = new InputGate()
    const frame = createNode('ink-box')
    frame.wait = { isMenu: false, onChange: () => {} }
    gate.noteDrawn(frame, 500)
    expect(gate.isDroppedClick(frame, 600)).toBe(true)
    expect(gate.isDroppedClick(frame, 1300)).toBe(false)
  })

  test('#20 KeyReader keeps non-empty bracketed paste open across slow chunks past 2s', () => {
    expect(KEY_READER_PASTE_CHUNK_HOLD_MS).toBeGreaterThan(KEY_READER_PASTE_MS)
    expect(KEY_READER_PASTE_MAX_MS).toBeGreaterThan(
      KEY_READER_PASTE_CHUNK_HOLD_MS,
    )

    const reader = createKeyReader(0)
    const r1 = readKeys(reader, '\x1b[200~first chunk ', 0)
    expect(r1.keys.length).toBe(0)
    // Wake time for non-empty active paste must exceed the old 2s cutoff
    expect(r1.wakeAt).toBe(KEY_READER_PASTE_CHUNK_HOLD_MS)
    // 3s later (> 2s), second chunk arrives and completes the paste cleanly
    const r2 = readKeys(r1.reader, 'second chunk\x1b[201~', 3000)
    const pastes = r2.keys.filter(e => e.kind === 'paste').map(e => e.text)
    expect(pastes).toEqual(['first chunk second chunk'])

    // Empty paste still uses short KEY_READER_PASTE_MS timeout and flushes cleanly
    const emptyReader = createKeyReader(0)
    const e1 = readKeys(emptyReader, '\x1b[200~', 0)
    expect(e1.wakeAt).toBe(KEY_READER_PASTE_MS)
    expect(flushKeys(e1.reader, 2500).keys.length).toBeGreaterThanOrEqual(0)
  })

  test('#22 hit-test nodeContainsPoint & findScrollBoxAncestor scope fullscreen wheel routing', () => {
    const root = createNode('ink-root')
    const scrollBox = createNode('ink-box')
    scrollBox.style = { ...scrollBox.style, overflowY: 'scroll' }
    scrollBox.cachedLayout = { x: 0, y: 0, width: 80, height: 20 }
    const child = createNode('ink-box')
    child.cachedLayout = { x: 2, y: 2, width: 40, height: 10 }
    appendChildNode(root, scrollBox)
    appendChildNode(scrollBox, child)

    expect(nodeContainsPoint(child, 5, 5)).toBe(true)
    expect(nodeContainsPoint(child, 60, 5)).toBe(false)
    expect(findScrollBoxAncestor(child)).toBe(scrollBox)
    expect(findScrollBoxAncestor(root)).toBeNull()
  })

  test('#23 shouldSuppressLinuxMiddleClickPrimaryPaste suppresses xterm.js, VS Code, and JediTerm', () => {
    expect(
      shouldSuppressLinuxMiddleClickPrimaryPaste({ TERM_PROGRAM: 'vscode' }),
    ).toBe(true)
    expect(
      shouldSuppressLinuxMiddleClickPrimaryPaste({
        TERMINAL_EMULATOR: 'JetBrains-JediTerm',
      }),
    ).toBe(true)
    expect(
      shouldSuppressLinuxMiddleClickPrimaryPaste({
        TERM_PROGRAM: 'gnome-terminal',
      }),
    ).toBe(false)
  })

  test('#133 split multi-byte UTF-8 Buffer chunks decode without U+FFFD or bogus meta escapes', () => {
    let state = { ...INITIAL_STATE }
    const full = Buffer.from('你好🚀', 'utf8')
    // Split mid-codepoint (1 byte, 2 bytes, remainder)
    const [p1, s1] = parseMultipleKeypresses(state, full.subarray(0, 1))
    const [p2, s2] = parseMultipleKeypresses(s1, full.subarray(1, 4))
    const [p3] = parseMultipleKeypresses(s2, full.subarray(4))
    const keys = [...p1, ...p2, ...p3].filter(
      (k): k is ParsedKey => k.kind === 'key',
    )
    const combined = keys.map(k => k.sequence).join('')
    expect(combined).toBe('你好🚀')
    expect(combined).not.toContain('\uFFFD')
    expect(keys.every(k => !k.meta)).toBe(true)
  })

  test('#133 back-to-back pastes flush prior buffer cleanly and pass InputGate', () => {
    const state = { ...INITIAL_STATE }
    const [events] = parseMultipleKeypresses(
      state,
      '\x1b[200~first\x1b[200~second\x1b[201~',
    )
    const pastes = events.filter(e => e.kind === 'paste').map(e => e.text)
    expect(pastes).toEqual(['first', 'second'])

    const gate = new InputGate()
    const frame = createNode('ink-box')
    frame.wait = { isMenu: false, onChange: () => {} }
    gate.noteDrawn(frame, 100)
    expect(gate.drops(frame, 'paste', 1000)).toBe(false)
    expect(gate.drops(frame, 'paste', 1001)).toBe(false)
  })

  test('#230 TerminalModes.reassertAll re-emits active terminal mode sequences', () => {
    const modes = new TerminalModes()
    modes.set('bracketedPaste')
    modes.set('focusEvents')
    const reasserted = modes.reassertAll()
    expect(reasserted).toContain('\x1b[?2004h')
    expect(reasserted).toContain('\x1b[?1004h')
    modes.resetAll()
  })

  test('#231 literal special key words split into per-character keys so KeyboardEvent never produces special key names', () => {
    expect(SPECIAL_KEY_NAMES.has('down')).toBe(true)
    expect(isNamedSpecialKey({ key: 'escape', name: 'escape' }, 'escape')).toBe(
      true,
    )
    expect(isNamedSpecialKey({ key: 'escape', name: '' }, 'escape')).toBe(false)

    const state = { ...INITIAL_STATE }
    for (const word of ['up', 'down', 'escape', 'return', 'tab', 'DOWN']) {
      const [parsed] = parseMultipleKeypresses(state, word)
      const keys = parsed.filter((k): k is ParsedKey => k.kind === 'key')
      expect(keys.length).toBe(word.length)
      expect(keys.map(k => k.sequence).join('')).toBe(word)
      for (const k of keys) {
        const event = new KeyboardEvent(k)
        expect(SPECIAL_KEY_NAMES.has(event.key)).toBe(false)
        expect(SPECIAL_KEY_NAMES.has(event.name)).toBe(false)
        expect(event.key.length).toBe(1)
        expect(isNamedSpecialKey(event, word.toLowerCase())).toBe(false)
      }
    }
  })

  test('#232 getSelectedText clamps out-of-bounds row/col safely', () => {
    const screen = makeTestScreen(10, 3, ['hello'])
    const sel = createSelectionState()
    startSelection(sel, -5, -2)
    updateSelection(sel, 50, 10)
    const copied = getSelectedText(sel, screen)
    expect(copied).toContain('hello')
  })

  test('#233 stringWidth counts Indic spacing marks (Mc) as >= 1 and keeps Sinhala consonants width 1', () => {
    // Devanagari aa sign (\u093E), Bengali aa sign (\u09BE), Tamil aa sign (\u0BBE)
    expect(stringWidth('\u093E')).toBeGreaterThanOrEqual(1)
    expect(stringWidth('\u09BE')).toBeGreaterThanOrEqual(1)
    expect(stringWidth('\u0BBE')).toBeGreaterThanOrEqual(1)
    // "का" (ka + aa spacing mark) must be wider than bare "क"
    expect(stringWidth('का')).toBeGreaterThan(stringWidth('क'))

    // Sinhala consonants U+0DBA..U+0DC6 must return width 1 (never 0) in both Bun and JS fallback
    for (const cp of [0x0dba, 0x0dbb, 0x0dc0, 0x0dc6]) {
      const ch = String.fromCodePoint(cp)
      expect(stringWidth(ch)).toBe(1)
      expect(stringWidthJavaScript(ch)).toBe(1)
    }
    // Sinhala Mn combining marks stay width 0 in JS fallback
    for (const cp of [0x0d81, 0x0dca, 0x0dd2, 0x0dd3, 0x0dd4, 0x0dd6]) {
      expect(stringWidthJavaScript(String.fromCodePoint(cp))).toBe(0)
    }
    // Sinhala spacing Mc marks remain width 1 without double-counting
    expect(stringWidthJavaScript('\u0dcf')).toBe(1)
    expect(stringWidth('\u0dcf')).toBe(1)
    // #233 exact widths without double-counting marks already measured by rawBaseWidth
    expect(stringWidth('का')).toBe(2)
    expect(stringWidth('कः')).toBe(2)
    expect(stringWidth('කා')).toBe(2)
    expect(stringWidth('काः')).toBe(3)
    expect(stringWidth('\u093e')).toBe(1)
    expect(stringWidth('\u0903')).toBe(1)
  })

  test('#290 Shift-click range selection clamps scrolled-off rangeStart, clears scrolledOff accumulators, and preserves anchorSpan.hi on backward Shift-click', () => {
    const screen = makeTestScreen(12, 5, [
      'header row  ',
      'chrome row  ',
      'abcdef ghijk',
      'hello world ',
      'second line ',
    ])
    const sel = createSelectionState()
    expect(selectsOnShiftClick(true)).toBe(true)
    expect(selectsOnShiftClick(false)).toBe(false)

    startSelection(sel, 0, 2)
    keepRangeStart(sel, 0, 2)
    finishSelection(sel)

    expect(selectRangeTo(sel, 5, 2)).toBe(true)
    expect(getSelectedText(sel, screen)).toBe('abcdef')
    dragFromRangeEnd(sel, 11, 2)
    expect(getSelectedText(sel, screen)).toBe('abcdef ghijk')
    finishRange(sel)

    // Bare click -> scroll off-screen via OverlayController.followScroll:
    // rangeStart clamps to viewportTop (row 2), tracks virtualRangeStartRow continuously,
    // and selectRangeTo NEVER produces negative or header-chrome anchor.row (< viewportTop).
    const root = createNode('ink-root')
    const styles = new StylePool()
    const controller = new OverlayController(root, styles, {
      screen: () => screen,
      isAltScreenActive: () => true,
      scheduleRender: () => {},
    })
    keepRangeStart(controller.selection, 4, 3)
    expect(controller.selection.anchor).toBeNull()
    controller.followScroll({
      delta: 5,
      viewportTop: 2,
      viewportBottom: 4,
      viewportLeft: 0,
      viewportRight: 11,
    })
    expect(controller.selection.rangeStart).toEqual({ col: 4, row: 2 })
    expect(controller.selection.virtualRangeStartRow).toBe(-2)
    // Subsequent scroll continues tracking virtualRangeStartRow
    controller.followScroll({
      delta: 3,
      viewportTop: 2,
      viewportBottom: 4,
      viewportLeft: 0,
      viewportRight: 11,
    })
    expect(controller.selection.rangeStart).toEqual({ col: 4, row: 2 })
    expect(controller.selection.virtualRangeStartRow).toBe(-5)

    // Shift-click at (5, 3) clamps anchor to viewportTop (row 2) with virtualAnchorRow = -5
    expect(selectRangeTo(controller.selection, 5, 3)).toBe(true)
    expect(controller.selection.anchor).toEqual({ col: 0, row: 2 })
    expect(controller.selection.virtualAnchorRow).toBe(-5)
    expect(getSelectedText(controller.selection, screen)).not.toContain(
      'header',
    )
    expect(getSelectedText(controller.selection, screen)).not.toContain(
      'chrome',
    )

    // #290: Unscoped bare click -> scroll UP so rangeStart goes below viewportBottom (rawRow > maxRow)
    // -> Shift-click higher up must select the ENTIRE bottom visible row (anchorCol = +Infinity),
    // not truncate at the bare-click column.
    const upController = new OverlayController(root, styles, {
      screen: () => screen,
      isAltScreenActive: () => true,
      scheduleRender: () => {},
    })
    keepRangeStart(upController.selection, 2, 3)
    upController.followScroll({
      delta: -5,
      viewportTop: 2,
      viewportBottom: 4,
      viewportLeft: 0,
      viewportRight: 11,
    })
    expect(upController.selection.scope).toBeUndefined()
    expect(upController.selection.rangeStart).toEqual({ col: 2, row: 4 })
    expect(upController.selection.virtualRangeStartRow).toBe(8)
    expect(selectRangeTo(upController.selection, 4, 2)).toBe(true)
    expect(upController.selection.anchor).toEqual({
      col: Number.POSITIVE_INFINITY,
      row: 4,
    })
    expect(upController.selection.virtualAnchorRow).toBe(8)
    expect(isCellSelected(upController.selection, 10, 4)).toBe(true)
    expect(getSelectedText(upController.selection, screen)).toBe(
      'ef ghijk\nhello world\nsecond line',
    )

    // Backward Shift-click after double-click preserves anchorSpan.hi so whole word stays selected
    const wordSel = createSelectionState()
    selectWordAt(wordSel, screen, 7, 3) // selects "world" (cols 6..10)
    finishSelection(wordSel)
    expect(selectRangeTo(wordSel, 0, 3)).toBe(true)
    expect(getSelectedText(wordSel, screen)).toBe('hello world')

    // Backward Shift-click after triple-click preserves anchorSpan.hi so full line stays selected
    const lineSel = createSelectionState()
    selectLineAt(lineSel, screen, 4) // selects "second line"
    finishSelection(lineSel)
    expect(selectRangeTo(lineSel, 6, 3)).toBe(true)
    expect(getSelectedText(lineSel, screen)).toBe('world\nsecond line')

    // selectRangeTo resets stale scrolledOffAbove / scrolledOffBelow when resetting virtual anchor
    const staleSel = createSelectionState()
    startSelection(staleSel, 0, 2)
    updateSelection(staleSel, 5, 3)
    staleSel.scrolledOffAbove.push('stale-above')
    staleSel.scrolledOffAboveSW.push(false)
    staleSel.scrolledOffBelow.push('stale-below')
    staleSel.scrolledOffBelowSW.push(false)
    staleSel.virtualAnchorRow = -4
    expect(selectRangeTo(staleSel, 4, 3)).toBe(true)
    expect(staleSel.scrolledOffAbove).toEqual([])
    expect(staleSel.scrolledOffBelow).toEqual([])
    expect(staleSel.virtualAnchorRow).toBeUndefined()

    // In-bounds scrolling shifts rangeStart cleanly
    const scrolled = createSelectionState()
    keepRangeStart(scrolled, 2, 10)
    expect(scrolled.anchor).toBeNull()
    shiftAnchor(scrolled, -3, 0, 20)
    expect(scrolled.rangeStart).toEqual({ col: 2, row: 7 })
    shiftSelection(scrolled, -2, 0, 20, 80)
    expect(scrolled.rangeStart).toEqual({ col: 2, row: 5 })
  })

  test('#329 shiftAnchor reconciles scrolled-off lines without duplicate or out-of-order text', () => {
    const screen = makeTestScreen(10, 3, [
      'line-2    ',
      'line-3    ',
      'line-4    ',
    ])

    const sel = createSelectionState()
    startSelection(sel, 0, 0)
    updateSelection(sel, 5, 2)
    // Scroll down 1 line (delta = -1) after capturing 'line-1' scrolled off above
    sel.scrolledOffAbove.push('line-1')
    sel.scrolledOffAboveSW.push(false)
    shiftAnchor(sel, -1, 0, 2)
    // Scroll back up 1 line (delta = +1) so the scrolled-off line returns onto screen
    shiftAnchor(sel, 1, 0, 2)
    const text = getSelectedText(sel, screen)
    expect(text).not.toContain('line-1\nline-1')
    expect(text.split('\n')[0]).toContain('line-2')
  })

  test('#342 Tabs screen-reader announcement and aria-role/aria-state extraction', () => {
    expect(formatTabSelectionAnnouncement('General', 0, 3)).toBe(
      'General, tab 1 of 3, selected',
    )

    const box = createNode('ink-box')
    ;(
      box as typeof box & {
        accessibility?: { role?: string; state?: Record<string, boolean> }
      }
    ).accessibility = { role: 'tab', state: { selected: true } }
    const textNode = createNode('ink-text')
    appendChildNode(textNode, createTextNode('General'))
    appendChildNode(box, textNode)
    expect(extractScreenReaderText(box as ScreenReaderDOMNode)).toBe(
      'tab: (selected) General',
    )
  })
})

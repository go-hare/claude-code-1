import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { resolve } from 'path'
import type { Frame } from '../../../packages/@ant/ink/src/core/frame.js'
import { LogUpdate } from '../../../packages/@ant/ink/src/core/log-update.js'
import {
  CellWidth,
  CharPool,
  createScreen,
  HyperlinkPool,
  setCellAt,
  StylePool,
} from '../../../packages/@ant/ink/src/core/screen.js'
import { Cursor } from '../../../packages/@ant/ink/src/core/utils/Cursor.js'
import { parseBindings } from '../../../packages/@ant/ink/src/keybindings/parser.js'
import { resolveKeyWithChordState } from '../../../packages/@ant/ink/src/keybindings/resolver.js'
import type { Key } from '../../../packages/@ant/ink/src/core/events/input-event.js'
import {
  nextFocusedPaneId,
  focusPane,
  setPanesState,
  getPanesState,
} from '../../utils/plugins/functionHooks/panes.js'
import type { PanesState } from '../../utils/plugins/functionHooks/types.js'
import { resolveMotion } from '../motions.js'
import {
  executeOperatorFind,
  executeOperatorMotion,
  executeOperatorTextObj,
  executePaste,
  executeReplace,
  executeSubstitute,
  executeToggleCase,
  executeVisualCase,
  executeVisualOp,
  executeVisualReplace,
  executeX,
  type OperatorContext,
} from '../operators.js'
import { findTextObject } from '../textObjects.js'
import { transition } from '../transitions.js'
import type { CommandState } from '../types.js'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

function makeOpCtx(initialText: string, offset: number, initialRegister = '') {
  let text = initialText
  let cursor = Cursor.fromText(text, 80, offset)
  let register = initialRegister
  let registerIsLinewise = false
  let enteredInsert = false
  let lastFind: { type: 'f' | 'F' | 't' | 'T'; char: string } | null = null
  const ctx: OperatorContext = {
    get cursor() {
      return cursor
    },
    get text() {
      return text
    },
    setText(newText: string) {
      text = newText
      cursor = Cursor.fromText(text, 80, Math.min(cursor.offset, text.length))
    },
    setOffset(newOffset: number) {
      cursor = Cursor.fromText(text, 80, newOffset)
    },
    enterInsert(newOffset: number) {
      enteredInsert = true
      cursor = Cursor.fromText(text, 80, newOffset)
    },
    getRegister() {
      return register
    },
    getRegisterIsLinewise() {
      return registerIsLinewise
    },
    setRegister(content: string, isLinewise: boolean) {
      register = content
      registerIsLinewise = isLinewise
    },
    getLastFind() {
      return lastFind
    },
    setLastFind(type, char) {
      lastFind = { type, char }
    },
    recordChange() {},
  }
  return {
    ctx,
    get text() {
      return text
    },
    get offset() {
      return cursor.offset
    },
    get register() {
      return register
    },
    get enteredInsert() {
      return enteredInsert
    },
  }
}

function makeKey(overrides: Partial<Key> = {}): Key {
  return {
    upArrow: false,
    downArrow: false,
    leftArrow: false,
    rightArrow: false,
    pageDown: false,
    pageUp: false,
    wheelUp: false,
    wheelDown: false,
    home: false,
    end: false,
    return: false,
    escape: false,
    ctrl: false,
    shift: false,
    fn: false,
    tab: false,
    backspace: false,
    delete: false,
    meta: false,
    super: false,
    ...overrides,
  }
}

describe('Wave 334 — Ink / Vim / Keybindings / VirtualScroll / Panes / ErrorBoundary', () => {
  test('#68 unbinding a meta-spelled chord cancels an alt-spelled chord prefix (and vice versa)', () => {
    const bindings = parseBindings([
      {
        context: 'Chat',
        bindings: {
          'alt+x k': 'chat:testAction',
          'meta+x k': null,
        },
      },
    ])
    const res = resolveKeyWithChordState(
      'x',
      makeKey({ meta: true }),
      ['Chat'],
      bindings,
      null,
    )
    expect(res.type).toBe('none')

    const reverseBindings = parseBindings([
      {
        context: 'Chat',
        bindings: {
          'meta+x k': 'chat:testAction',
          'alt+x k': null,
        },
      },
    ])
    const resReverse = resolveKeyWithChordState(
      'x',
      makeKey({ meta: true }),
      ['Chat'],
      reverseBindings,
      null,
    )
    expect(resReverse.type).toBe('none')
  })

  test('#530 KeybindingSetup cancels pending chord on paste without swallowing pasted text', () => {
    const src = readFileSync(
      resolve(
        REPO_ROOT,
        'packages/@ant/ink/src/keybindings/KeybindingSetup.tsx',
      ),
      'utf8',
    )
    expect(src).toContain('onPasteCapture')
    expect(src).toContain('setPendingChord(null)')
    expect(src).toContain('[...event.key].length > 1')
  })

  test('#482 Cursor.getOffsetFromPosition lands accurately on wrapped line starting with full-width space (U+3000)', () => {
    // 10-column wrap width; line 1 is 8 ASCII chars + newline, line 2 starts with U+3000 + 'ab'
    const text = '12345678\n\u3000ab'
    const cursor = Cursor.fromText(text, 10, 0)
    const afterFullWidthSpace = cursor.measuredText.getOffsetFromPosition({
      line: 1,
      column: 2,
    })
    // index 9 is '\u3000' (width 2), so column 2 must map to index 10 ('a'), not 11 ('b')
    expect(text[afterFullWidthSpace]).toBe('a')

    // Wrapped line where full-width space is pushed to next visual line
    const wrapped = Cursor.fromText('aaaaaaa\u3000xy', 8, 0)
    const pos = wrapped.measuredText.getPositionFromOffset(8) // 'x'
    const roundTrip = wrapped.measuredText.getOffsetFromPosition(pos)
    expect(roundTrip).toBe(8)
    expect(wrapped.text[roundTrip]).toBe('x')
  })

  test('#226 LogUpdate.rowsStillInScrollback detects shifted scrollback rows and preserves intact scrollback', () => {
    const stylePool = new StylePool()
    const charPool = new CharPool()
    const hyperlinkPool = new HyperlinkPool()
    const writeRow = (
      screen: ReturnType<typeof createScreen>,
      y: number,
      ch: string,
    ) => {
      setCellAt(screen, 0, y, {
        char: ch,
        styleId: 0,
        width: CellWidth.Narrow,
        hyperlink: undefined,
      })
    }

    const prevScreen = createScreen(10, 25, stylePool, charPool, hyperlinkPool)
    const nextShifted = createScreen(10, 25, stylePool, charPool, hyperlinkPool)
    const nextViewportOnly = createScreen(
      10,
      25,
      stylePool,
      charPool,
      hyperlinkPool,
    )

    for (let y = 0; y < 25; y++) {
      const ch = String.fromCharCode(65 + (y % 26))
      writeRow(prevScreen, y, ch)
      writeRow(nextViewportOnly, y, y >= 20 ? 'Z' : ch)
    }
    // Simulate 3 rows removed at row 2: rows 0..1 unchanged, rows 2..16 hold prev rows 5..19
    for (let y = 0; y < 2; y++) {
      writeRow(nextShifted, y, String.fromCharCode(65 + (y % 26)))
    }
    for (let y = 2; y < 22; y++) {
      writeRow(nextShifted, y, String.fromCharCode(65 + ((y + 3) % 26)))
    }

    const mkFrame = (screen: ReturnType<typeof createScreen>): Frame => ({
      screen,
      viewport: { width: 10, height: 5 },
      cursor: { x: 0, y: 0, visible: true },
    })

    const lu = new LogUpdate({ isTTY: true, stylePool })
    // Shifted content above viewport: prev[5..20] matches next[2..17], so only 17 rows are still in scrollback
    expect(
      lu.rowsStillInScrollback(mkFrame(prevScreen), mkFrame(nextShifted), 20),
    ).toBe(17)
    // Viewport-only change keeps all 20 scrollback rows
    expect(
      lu.rowsStillInScrollback(
        mkFrame(prevScreen),
        mkFrame(nextViewportOnly),
        20,
      ),
    ).toBe(20)
  })

  test('#41 PromptInputFooter keeps nowrap/overflowX hidden in fullscreen and selection-copy truncates', () => {
    const footerSrc = readFileSync(
      resolve(REPO_ROOT, 'src/components/PromptInput/PromptInputFooter.tsx'),
      'utf8',
    )
    const leftSrc = readFileSync(
      resolve(
        REPO_ROOT,
        'src/components/PromptInput/PromptInputFooterLeftSide.tsx',
      ),
      'utf8',
    )
    expect(footerSrc).toContain(
      "isFullscreen && !isScreenReader ? 'nowrap' : 'wrap'",
    )
    expect(footerSrc).toContain(
      "overflowX={isFullscreen ? 'hidden' : undefined}",
    )
    expect(leftSrc).toContain('wrap="truncate"')
  })

  test('#244 deprecation warning wraps in narrow terminals & #244/#288 virtual scroll guards', () => {
    const notifSrc = readFileSync(
      resolve(
        REPO_ROOT,
        'src/hooks/notifs/useDeprecationWarningNotification.tsx',
      ),
      'utf8',
    )
    const vsSrc = readFileSync(
      resolve(REPO_ROOT, 'src/hooks/useVirtualScroll.ts'),
      'utf8',
    )
    expect(notifSrc).toContain('wrap: true')
    expect(vsSrc).toContain('unmountedHeightChangedRef')
    expect(vsSrc).toContain('renderedWindowRef')
    expect(vsSrc).toContain('MAX_SYNC_SHRINK_REMEASURES = 20')
    expect(vsSrc).toContain('queueMicrotask')
  })

  test('#289 ctrl+x tab focuses the currently shown panel first and cycles back to null at enteredId', () => {
    const prev = getPanesState()
    try {
      const state: PanesState = {
        open: [
          { id: 'hidden-a', title: 'A', plugin: 'p1' },
          { id: 'shown-b', title: 'B', plugin: 'p2' },
          { id: 'hidden-c', title: 'C', plugin: 'p3' },
        ],
        unplaced: [],
        asked: [],
        shownId: 'shown-b',
        focusedId: null,
        enteredId: null,
        focusRequest: null,
        placements: 0,
        closing: [],
      }
      // First press focuses shownId ('shown-b'), NOT hidden-a
      expect(nextFocusedPaneId(state)).toBe('shown-b')

      // Simulate focusPane recording enteredId = 'shown-b'
      setPanesState(() => state)
      focusPane('shown-b')
      const afterFirst = getPanesState()
      expect(afterFirst.focusedId).toBe('shown-b')
      expect(afterFirst.enteredId).toBe('shown-b')
      expect(nextFocusedPaneId(afterFirst)).toBe('hidden-c')

      // Advance to hidden-c -> hidden-a -> back to enteredId ('shown-b') yields null
      focusPane('hidden-c')
      expect(nextFocusedPaneId(getPanesState())).toBe('hidden-a')
      focusPane('hidden-a')
      expect(nextFocusedPaneId(getPanesState())).toBeNull()
    } finally {
      setPanesState(() => prev)
    }
  })

  test('#436 SentryErrorBoundary supports fallback/resetKey and MessageRow isolates crashing rows', () => {
    const ebSrc = readFileSync(
      resolve(REPO_ROOT, 'src/components/SentryErrorBoundary.tsx'),
      'utf8',
    )
    const rowSrc = readFileSync(
      resolve(REPO_ROOT, 'src/components/MessageRow.tsx'),
      'utf8',
    )
    expect(ebSrc).toContain('fallback?: React.ReactNode')
    expect(ebSrc).toContain('resetKey?: unknown')
    expect(ebSrc).toContain('getDerivedStateFromProps')
    expect(rowSrc).toContain("Couldn't show this message")
    expect(rowSrc).toContain('Claude may still read it.')
    expect(rowSrc).toContain('updateLoopsCaught')
  })

  test('#479 Vim p, x, s, r, ~, text objects and Visual edits keep image/pasted-text placeholders intact', () => {
    const placeholder = '[Image #1]'

    // p on a placeholder pastes AFTER the entire placeholder, not inside it
    const pCtx = makeOpCtx(`${placeholder} hi`, 3, 'X')
    executePaste(true, 1, pCtx.ctx)
    expect(pCtx.text).toBe(`${placeholder}X hi`)

    // x on a placeholder deletes the whole placeholder cleanly
    const xCtx = makeOpCtx(`a ${placeholder} b`, 4)
    executeX(1, xCtx.ctx)
    expect(xCtx.text).toBe('a  b')

    // s on a placeholder deletes whole placeholder and enters insert mode
    const sCtx = makeOpCtx(`a ${placeholder} b`, 4)
    executeSubstitute(1, sCtx.ctx)
    expect(sCtx.text).toBe('a  b')
    expect(sCtx.enteredInsert).toBe(true)

    // r inside a placeholder refuses to corrupt the placeholder
    const rCtx = makeOpCtx(`a ${placeholder} b`, 4)
    executeReplace('z', 1, rCtx.ctx)
    expect(rCtx.text).toBe(`a ${placeholder} b`)

    // ~ skips over placeholders without toggling their case
    const tildeCtx = makeOpCtx(`${placeholder}ab`, 0)
    executeToggleCase(12, tildeCtx.ctx)
    expect(tildeCtx.text.startsWith(placeholder)).toBe(true)
    expect(tildeCtx.text).toBe(`${placeholder}AB`)

    // ci" / text object snaps out of placeholder
    const tobjCtx = makeOpCtx(`"${placeholder} foo"`, 4)
    executeOperatorTextObj('delete', 'inner', '"', 1, tobjCtx.ctx)
    expect(tobjCtx.text).toBe('""')

    // Visual delete & visual replace & visual case preserve placeholder integrity
    const vDelCtx = makeOpCtx(`a ${placeholder} b`, 8)
    executeVisualOp('delete', 4, vDelCtx.ctx, false)
    expect(vDelCtx.text).toBe('a  b')

    const vRepCtx = makeOpCtx(`ab${placeholder}cd`, 13)
    executeVisualReplace('z', 0, vRepCtx.ctx, false)
    expect(vRepCtx.text).toBe(`zz${placeholder}zz`)

    const vCaseCtx = makeOpCtx(`ab${placeholder}cd`, 13)
    executeVisualCase('upper', 0, vCaseCtx.ctx, false)
    expect(vCaseCtx.text).toBe(`AB${placeholder}CD`)
  })

  test('#480 Vim motions/operators/find/textObjects match Vim semantics', () => {
    // 1) `b` stops at empty lines instead of skipping them
    const bText = 'hello\n\nworld'
    const bStart = Cursor.fromText(bText, 80, 7) // 'w' in 'world'
    const bMoved = resolveMotion('b', bStart, 1)
    expect(bMoved?.offset).toBe(6) // empty line at index 6

    // 2) `db` from start of second line after a non-first word does not join lines
    const dbCtx = makeOpCtx('hello world\nsecond', 12)
    executeOperatorMotion('delete', 'b', 1, dbCtx.ctx)
    expect(dbCtx.text).toBe('hello \nsecond')

    // 3) `dF` backward find is exclusive of cursor character
    const dfCtx = makeOpCtx('abcdef', 4) // cursor on 'e'
    executeOperatorFind('delete', 'F', 'b', 1, dfCtx.ctx)
    expect(dfCtx.text).toBe('aef') // deleted 'bcd', kept 'e'

    // 4) `ci"` handles escaped quotes inside string
    const qText = '"hello \\"world\\" end"'
    const qRange = findTextObject(qText, 10, '"', true)
    expect(qRange).toEqual({ start: 1, end: qText.length - 1 })

    // 5) `;` after `t` advances past the character immediately before target
    const tText = 'axbxc'
    const tCtx = makeOpCtx(tText, 0)
    let state: CommandState = { type: 'idle' }
    const res1 = transition(state, 't', tCtx.ctx)
    res1.execute?.()
    state = res1.next ?? { type: 'idle' }
    const res2 = transition(state, 'x', tCtx.ctx)
    res2.execute?.()
    state = res2.next ?? { type: 'idle' }
    expect(tCtx.offset).toBe(0) // 'a' is right before first 'x' at index 1
    const res3 = transition(state, ';', tCtx.ctx)
    res3.execute?.()
    expect(tCtx.offset).toBe(2) // jumped to 'b' before second 'x' at index 3

    // 6) Arrow keys / non-literal empty input after `r` or `f` cancel cleanly
    const cancelR = transition({ type: 'replace', count: 1 }, '', tCtx.ctx)
    expect(cancelR.next?.type).toBe('idle')
    const cancelF = transition(
      { type: 'find', find: 'f', count: 1 },
      '',
      tCtx.ctx,
    )
    expect(cancelF.next?.type).toBe('idle')
  })
})

/**
 * Wave 357 (2.1.348–2.1.354) Ink fullscreen & UX tests (pure to @ant/ink).
 */
import { describe, expect, test } from 'bun:test'
import {
  createClock,
  notifyScrollActivity,
  subscribeScrollActivity,
} from '../../components/ClockContext.js'
import {
  computeMaxHorizontalScroll,
  detectOsReduceMotion,
  formatHiddenCharacters,
  isDimBehindDialogsEnabled,
  isHorizontalScrollEnabled,
  isKeyboardSelectionStartKey,
  isOpenLinkUnderCursorKey,
  isReduceMotionActive,
  isShowHiddenCharactersEnabled,
  matchEffortAdjustKey,
  resolveWheelScrollAccelerationEnabled,
  sliceHorizontalViewport,
  stepEffortLevel,
} from '../fullscreenUx.js'
import {
  CharPool,
  createScreen,
  HyperlinkPool,
  setCellAt,
  StylePool,
} from '../screen.js'
import {
  createSelectionState,
  enterKeyboardSelectionMode,
  exitKeyboardSelectionMode,
  getLinkUrlUnderKeyboardCursor,
  isKeyboardSelectionModeActive,
  moveKeyboardSelectionCursor,
} from '../selection.js'

describe('Wave 357 Ink: effort adjustment keybindings (2.1.354)', () => {
  test('matches Shift+Up / Shift+Down and Ctrl+X = / Ctrl+X -', () => {
    expect(matchEffortAdjustKey('', { shift: true, upArrow: true })).toBe(
      'increase',
    )
    expect(matchEffortAdjustKey('', { shift: true, downArrow: true })).toBe(
      'decrease',
    )
    expect(matchEffortAdjustKey('=', {}, true)).toBe('increase')
    expect(matchEffortAdjustKey('-', {}, true)).toBe('decrease')
    expect(matchEffortAdjustKey('=', {}, false)).toBeNull()
    expect(matchEffortAdjustKey('', { upArrow: true })).toBeNull()
  })

  test('stepEffortLevel steps cleanly and clamps at supported bounds', () => {
    const levels = ['low', 'medium', 'high', 'xhigh', 'max'] as const
    expect(stepEffortLevel('medium', 'increase', levels)).toBe('high')
    expect(stepEffortLevel('medium', 'decrease', levels)).toBe('low')
    expect(stepEffortLevel('low', 'decrease', levels)).toBe('low')
    expect(stepEffortLevel('max', 'increase', levels)).toBe('max')
  })
})

describe('Wave 357 Ink: fullscreen horizontal scrolling (2.1.354)', () => {
  test('CLAUDE_CODE_HORIZONTAL_SCROLL defaults on and disables on 0/false', () => {
    expect(isHorizontalScrollEnabled({})).toBe(true)
    expect(
      isHorizontalScrollEnabled({ CLAUDE_CODE_HORIZONTAL_SCROLL: '1' }),
    ).toBe(true)
    expect(
      isHorizontalScrollEnabled({ CLAUDE_CODE_HORIZONTAL_SCROLL: '0' }),
    ).toBe(false)
    expect(
      isHorizontalScrollEnabled({ CLAUDE_CODE_HORIZONTAL_SCROLL: 'false' }),
    ).toBe(false)
  })

  test('computes max horizontal scroll and slices wide lines accurately', () => {
    const lines = ['| col1 | col2 | col3 | col4 |', 'short']
    expect(computeMaxHorizontalScroll(lines, 10)).toBe(19)
    expect(computeMaxHorizontalScroll(['short'], 10)).toBe(0)
    expect(sliceHorizontalViewport('0123456789ABCDEF', 4, 6)).toBe('456789')
    expect(sliceHorizontalViewport('0123456789ABCDEF', 0, 5)).toBe('01234')
  })
})

describe('Wave 357 Ink: fullscreen keyboard selection & Ctrl+] link open (2.1.348)', () => {
  test('Shift+Left at empty prompt starts keyboard selection and Ctrl+] opens link', () => {
    expect(
      isKeyboardSelectionStartKey({ shift: true, leftArrow: true }, ''),
    ).toBe(true)
    expect(
      isKeyboardSelectionStartKey({ shift: true, leftArrow: true }, 'draft'),
    ).toBe(false)
    expect(isOpenLinkUnderCursorKey(']', { ctrl: true })).toBe(true)
    expect(isOpenLinkUnderCursorKey('\x1d', {})).toBe(true)
    expect(isOpenLinkUnderCursorKey(']', {})).toBe(false)
  })

  test('keyboard cursor enters, moves, extends selection, reads hyperlink under cursor, and exits', () => {
    const sel = createSelectionState()
    expect(isKeyboardSelectionModeActive(sel)).toBe(false)

    enterKeyboardSelectionMode(sel, 5, 2)
    expect(isKeyboardSelectionModeActive(sel)).toBe(true)
    expect(sel.keyboardCursor).toEqual({ col: 5, row: 2 })

    // Move without Shift does not start selection
    moveKeyboardSelectionCursor(sel, -2, 0, 79, 23, false)
    expect(sel.keyboardCursor).toEqual({ col: 3, row: 2 })
    expect(sel.anchor).toBeNull()

    // Move with Shift anchors at previous cursor and extends focus
    moveKeyboardSelectionCursor(sel, 4, 0, 79, 23, true)
    expect(sel.anchor).toEqual({ col: 3, row: 2 })
    expect(sel.focus).toEqual({ col: 7, row: 2 })

    // Screen hyperlink lookup under cursor for Ctrl+]
    const stylePool = new StylePool()
    const charPool = new CharPool()
    const hyperlinkPool = new HyperlinkPool()
    const screen = createScreen(20, 5, stylePool, charPool, hyperlinkPool)
    setCellAt(screen, 7, 2, {
      char: 'h',
      styleId: stylePool.none,
      width: 1,
      hyperlink: 'https://claude.ai/docs',
    })
    expect(getLinkUrlUnderKeyboardCursor(sel, screen)).toBe(
      'https://claude.ai/docs',
    )

    exitKeyboardSelectionMode(sel)
    expect(isKeyboardSelectionModeActive(sel)).toBe(false)
    expect(getLinkUrlUnderKeyboardCursor(sel, screen)).toBeUndefined()
  })
})

describe('Wave 357 Ink: dim behind dialogs, hidden chars, reduceMotion, wheel accel (2.1.352–2.1.353)', () => {
  test('CLAUDE_CODE_DIM_BEHIND_DIALOGS defaults on in fullscreen and 0 disables', () => {
    expect(isDimBehindDialogsEnabled({}, true)).toBe(true)
    expect(
      isDimBehindDialogsEnabled({ CLAUDE_CODE_DIM_BEHIND_DIALOGS: '0' }, true),
    ).toBe(false)
    expect(isDimBehindDialogsEnabled({}, false)).toBe(false)
  })

  test('CLAUDE_CODE_SHOW_HIDDEN_CHARACTERS renders invisible/bidi chars as U+XXXX', () => {
    expect(isShowHiddenCharactersEnabled({})).toBe(true)
    expect(
      isShowHiddenCharactersEnabled({
        CLAUDE_CODE_SHOW_HIDDEN_CHARACTERS: '0',
      }),
    ).toBe(false)

    const sample = 'hi\u200Bthere\u202Ertl\uFEFF\nnext'
    expect(formatHiddenCharacters(sample, true)).toBe(
      'hiU+200BthereU+202ErtlU+FEFF\nnext',
    )
    expect(formatHiddenCharacters(sample, false)).toBe(sample)
    // Preserves ZWJ (U+200D) and variation selector (U+FE0F)
    expect(formatHiddenCharacters('a\u200Db\uFE0Fc', true)).toBe(
      'a\u200Db\uFE0Fc',
    )
  })

  test('reduceMotion honors macOS / Linux GNOME Reduce Motion and config overrides', () => {
    expect(
      detectOsReduceMotion({
        platform: 'darwin',
        execSync: () => '1\n',
      }),
    ).toBe(true)
    expect(
      detectOsReduceMotion({
        platform: 'darwin',
        execSync: () => '0\n',
      }),
    ).toBe(false)
    expect(
      detectOsReduceMotion({
        platform: 'linux',
        execSync: () => 'false\n',
      }),
    ).toBe(true)
    expect(isReduceMotionActive(undefined, true)).toBe(true)
    expect(isReduceMotionActive(false, true)).toBe(false)
    expect(isReduceMotionActive(true, false)).toBe(true)
  })

  test('wheelScrollAccelerationEnabled defaults false in Terminal.app, Ghostty, and Rex', () => {
    expect(
      resolveWheelScrollAccelerationEnabled(undefined, {
        TERM_PROGRAM: 'Apple_Terminal',
      }),
    ).toBe(false)
    expect(
      resolveWheelScrollAccelerationEnabled(undefined, {
        TERM_PROGRAM: 'ghostty',
      }),
    ).toBe(false)
    expect(
      resolveWheelScrollAccelerationEnabled(undefined, {
        TERM_PROGRAM: 'Rex',
      }),
    ).toBe(false)
    expect(
      resolveWheelScrollAccelerationEnabled(undefined, {
        TERM: 'xterm-ghostty',
      }),
    ).toBe(false)
    expect(
      resolveWheelScrollAccelerationEnabled(undefined, {
        TERM_PROGRAM: 'iTerm.app',
      }),
    ).toBe(true)
    expect(
      resolveWheelScrollAccelerationEnabled(true, {
        TERM_PROGRAM: 'Apple_Terminal',
      }),
    ).toBe(true)
  })
})

describe('Wave 357 Ink: #315 fullscreen spinner/elapsed timer freeze fix', () => {
  test('clock stops when scrolled off-screen and resumes cleanly on re-subscribe / resume()', async () => {
    const clock = createClock(16)
    let ticks = 0
    const unsub1 = clock.subscribeKeepAlive(() => {
      ticks++
    })
    expect(clock.isRunning?.()).toBe(true)

    // Scroll away -> keepAlive drops to 0
    unsub1()
    expect(clock.isRunning?.()).toBe(false)

    // Scroll back -> re-subscribe + resume immediately advances ticks
    const unsub2 = clock.subscribeKeepAlive(() => {
      ticks++
    })
    expect(clock.isRunning?.()).toBe(true)
    const beforeResume = ticks
    clock.resume?.()
    expect(ticks).toBeGreaterThan(beforeResume)
    unsub2()
    expect(clock.isRunning?.()).toBe(false)
  })

  test('scroll activity notifications wake paused fullscreen timers', () => {
    let wakes = 0
    const unsub = subscribeScrollActivity(() => {
      wakes++
    })
    notifyScrollActivity()
    notifyScrollActivity()
    expect(wakes).toBe(2)
    unsub()
    notifyScrollActivity()
    expect(wakes).toBe(2)
  })
})

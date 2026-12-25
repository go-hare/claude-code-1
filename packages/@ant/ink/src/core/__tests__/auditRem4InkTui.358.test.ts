/**
 * Remediation Lane 4 — End-to-end Ink / TUI / Fullscreen / A11y tests:
 *  - #489: darkTheme & lightTheme subagent color contrast (>= 4.5:1 WCAG AA)
 *  - #571: nested HitSlop child hit-testing through tight wrapper containers & clipping
 *  - #315: useAnimationFrame viewport resume triggers real React re-render
 *  - #152: OSC 22 hand pointer resets to default on Ink.unmount()
 *  - #370: LogUpdate narrows full-reset to genuine scrollback divergence without normal-growth flicker
 *  - P0-18: CLAUDE_CODE_SHOW_HIDDEN_CHARACTERS in squashTextNodes, CLAUDE_CODE_DIM_BEHIND_DIALOGS
 *           & keyboard cursor in OverlayController, ScrollBox horizontal scroll, per-Clock scrollActivity isolation
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { PassThrough } from 'node:stream'
import * as React from 'react'
import {
  ClockContext,
  createClock,
  notifyScrollActivity,
  subscribeScrollActivity,
} from '../../components/ClockContext.js'
import ScrollBox, { type ScrollBoxHandle } from '../../components/ScrollBox.js'
import { TerminalSizeContext } from '../../components/TerminalSizeContext.js'
import { useAnimationFrame } from '../../hooks/use-animation-frame.js'
import { getTheme } from '../../theme/theme-types.js'
import {
  appendChildNode,
  createNode,
  createTextNode,
  type DOMElement,
} from '../dom.js'
import type { Frame } from '../frame.js'
import {
  formatHiddenCharacters,
  isDimBehindDialogsEnabled,
  isHorizontalScrollEnabled,
  isReduceMotionActive,
  resolveWheelScrollAccelerationEnabled,
} from '../fullscreenUx.js'
import { hitTest } from '../hit-test.js'
import Ink from '../ink.js'
import { LogUpdate } from '../log-update.js'
import { OverlayController } from '../overlay-controller.js'
import {
  CellWidth,
  CharPool,
  cellAt,
  createScreen,
  HyperlinkPool,
  setCellAt,
  StylePool,
} from '../screen.js'
import {
  enterKeyboardSelectionMode,
  exitKeyboardSelectionMode,
  getLinkUrlUnderKeyboardCursor,
  moveKeyboardSelectionCursor,
} from '../selection.js'
import squashTextNodes, {
  squashTextNodesToSegments,
} from '../squash-text-nodes.js'
import { setPointerShapeSeq } from '../termio/osc.js'

function parseRgb(color: string): [number, number, number] {
  const m = color.match(/^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/)
  if (!m) throw new Error(`Expected rgb(...) color, got ${color}`)
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function relativeLuminance(rgb: [number, number, number]): number {
  const toLin = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  const [r, g, b] = rgb.map(toLin) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.7152 * 0 + 0.0722 * b
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(parseRgb(fg))
  const l2 = relativeLuminance(parseRgb(bg))
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function makeTtyStdout(columns = 80, rows = 24) {
  const chunks: string[] = []
  const stdout = new PassThrough() as PassThrough & {
    columns: number
    rows: number
    isTTY: boolean
    chunks: string[]
  }
  stdout.columns = columns
  stdout.rows = rows
  stdout.isTTY = true
  stdout.chunks = chunks
  stdout.on('data', (d: Buffer) => chunks.push(d.toString('utf8')))
  return stdout
}

function makeTtyStdin() {
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean
    isRaw: boolean
    setRawMode: (raw: boolean) => void
    ref: () => void
    unref: () => void
  }
  stdin.isTTY = true
  stdin.isRaw = true
  stdin.setRawMode = (raw: boolean) => {
    stdin.isRaw = raw
  }
  stdin.ref = () => {}
  stdin.unref = () => {}
  return stdin
}

const savedEnv: Record<string, string | undefined> = {}
function setEnv(key: string, val: string | undefined): void {
  if (!(key in savedEnv)) savedEnv[key] = process.env[key]
  if (val === undefined) delete process.env[key]
  else process.env[key] = val
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
    delete savedEnv[k]
  }
})

describe('Rem-4 Ink/TUI — #489 darkTheme & lightTheme subagent color contrast', () => {
  const SUBAGENT_KEYS = [
    'red_FOR_SUBAGENTS_ONLY',
    'blue_FOR_SUBAGENTS_ONLY',
    'green_FOR_SUBAGENTS_ONLY',
    'yellow_FOR_SUBAGENTS_ONLY',
    'purple_FOR_SUBAGENTS_ONLY',
    'orange_FOR_SUBAGENTS_ONLY',
    'pink_FOR_SUBAGENTS_ONLY',
    'cyan_FOR_SUBAGENTS_ONLY',
  ] as const

  test('all 8 darkTheme *_FOR_SUBAGENTS_ONLY colors meet WCAG AA (>= 4.5:1) on dark bg #1e1e1e', () => {
    const dark = getTheme('dark')
    const darkBg = 'rgb(30,30,30)'
    for (const key of SUBAGENT_KEYS) {
      const ratio = contrastRatio(dark[key], darkBg)
      expect(ratio).toBeGreaterThanOrEqual(4.5)
    }
  })

  test('all 8 lightTheme *_FOR_SUBAGENTS_ONLY colors preserve high contrast (>= 4.5:1) on white bg', () => {
    const light = getTheme('light')
    const lightBg = 'rgb(255,255,255)'
    for (const key of SUBAGENT_KEYS) {
      const ratio = contrastRatio(light[key], lightBg)
      expect(ratio).toBeGreaterThanOrEqual(4.5)
    }
  })
})

describe('Rem-4 Ink/TUI — #571 nested HitSlop parent pruning fix', () => {
  test('hitTest descends through tight wrapper <Box> without hitSlop to reach child with hitSlop', () => {
    const root = createNode('ink-root')
    root.cachedLayout = { x: 0, y: 0, width: 40, height: 10 }

    const passiveBg = createNode('ink-box')
    passiveBg.cachedLayout = { x: 0, y: 0, width: 40, height: 10 }
    appendChildNode(root, passiveBg)

    // Tight wrapper <Box> around a 1x1 close button — no hitSlop on wrapper itself
    const wrapper = createNode('ink-box')
    wrapper.cachedLayout = { x: 20, y: 2, width: 1, height: 1 }

    const closeBtn = createNode('ink-box')
    closeBtn.cachedLayout = { x: 20, y: 2, width: 1, height: 1 }
    closeBtn.hitSlop = { left: 1, right: 1, top: 1, bottom: 1 }
    closeBtn._eventHandlers = { onClick: () => {} }

    appendChildNode(wrapper, closeBtn)
    appendChildNode(root, wrapper)

    expect(wrapper.hasHitSlopDescendant).toBe(true)
    expect(root.hasHitSlopDescendant).toBe(true)

    // Exact hit
    expect(hitTest(root, 20, 2)).toBe(closeBtn)
    // Slop hits 1 cell outside both closeBtn AND its tight wrapper, over passiveBg
    expect(hitTest(root, 19, 2)).toBe(closeBtn)
    expect(hitTest(root, 21, 2)).toBe(closeBtn)
    expect(hitTest(root, 20, 1)).toBe(closeBtn)
    expect(hitTest(root, 20, 3)).toBe(closeBtn)
    // 2 cells away falls back to passiveBg
    expect(hitTest(root, 18, 2)).toBe(passiveBg)
  })

  test('overflow: hidden ancestor still clips child hitSlop outside its bounds', () => {
    const root = createNode('ink-root')
    root.cachedLayout = { x: 0, y: 0, width: 40, height: 10 }

    const clippedWrapper = createNode('ink-box')
    clippedWrapper.style = { overflow: 'hidden' }
    clippedWrapper.cachedLayout = { x: 20, y: 2, width: 1, height: 1 }

    const closeBtn = createNode('ink-box')
    closeBtn.cachedLayout = { x: 20, y: 2, width: 1, height: 1 }
    closeBtn.hitSlop = 2
    closeBtn._eventHandlers = { onClick: () => {} }

    appendChildNode(clippedWrapper, closeBtn)
    appendChildNode(root, clippedWrapper)

    expect(hitTest(root, 20, 2)).toBe(closeBtn)
    expect(hitTest(root, 19, 2)).toBe(root)
  })
})

describe('Rem-4 Ink/TUI — #315 useAnimationFrame viewport resume & ClockContext isolation', () => {
  test('paused spinner re-renders immediately when scrolled back into view via ScrollBox', async () => {
    const stdout = makeTtyStdout(80, 10)
    const stdin = makeTtyStdin()
    const stderr = makeTtyStdout(80, 10)
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      patchConsole: false,
      exitOnCtrlC: false,
    })

    const clock = createClock(16)
    const observedTimes: number[] = []
    const scrollRef = React.createRef<ScrollBoxHandle>()

    function TestSpinner() {
      const [ref, time] = useAnimationFrame(16)
      observedTimes.push(time)
      return React.createElement(
        'ink-box',
        { ref, style: { height: 1 } },
        React.createElement('ink-text', null, `t=${time}`),
      )
    }

    const renderTree = (keyProp: number) =>
      React.createElement(
        TerminalSizeContext.Provider,
        { value: { columns: 80, rows: 10 } },
        React.createElement(
          ClockContext.Provider,
          { value: clock },
          React.createElement(
            ScrollBox,
            { ref: scrollRef, height: 5, flexDirection: 'column' },
            React.createElement(TestSpinner, { key: 'spinner' }),
            React.createElement(
              'ink-box',
              { style: { height: 30 } },
              React.createElement('ink-text', null, `pad-${keyProp}`),
            ),
          ),
        ),
      )

    try {
      ink.render(renderTree(1))
      ink.onRender()

      // Scroll spinner off-screen (y = 0 - 20 = -20) and re-render so it pauses for viewport
      scrollRef.current?.scrollTo(20)
      ink.onRender()
      ink.render(renderTree(2))
      ink.onRender()

      const rendersBeforeResume = observedTimes.length
      const timeBeforeResume = observedTimes.at(-1) ?? 0

      // Scroll back into view — ScrollBox triggers notifyScrollActivity(clock)
      scrollRef.current?.scrollTo(0)
      await new Promise(resolve => setTimeout(resolve, 40))

      expect(observedTimes.length).toBeGreaterThan(rendersBeforeResume)
      expect(observedTimes.at(-1)!).toBeGreaterThan(timeBeforeResume)
    } finally {
      ink.unmount()
    }
  })

  test('scrollActivityListeners are isolated per Clock instance (no cross-instance wakeup)', () => {
    const clockA = createClock(16)
    const clockB = createClock(16)
    let countA = 0
    let countB = 0
    const unsubA = subscribeScrollActivity(() => {
      countA++
    }, clockA)
    const unsubB = subscribeScrollActivity(() => {
      countB++
    }, clockB)

    notifyScrollActivity(clockA)
    expect(countA).toBe(1)
    expect(countB).toBe(0)

    notifyScrollActivity(clockB)
    expect(countA).toBe(1)
    expect(countB).toBe(1)

    unsubA()
    unsubB()
  })
})

describe('Rem-4 Ink/TUI — #152 OSC 22 hand pointer reset on Ink.unmount()', () => {
  test('unmount emits OSC 22 default pointer reset when pointer shape was set to hand', () => {
    const stdout = makeTtyStdout()
    const stdin = makeTtyStdin()
    const stderr = makeTtyStdout()
    const ink = new Ink({
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      stderr: stderr as unknown as NodeJS.WriteStream,
      patchConsole: false,
      exitOnCtrlC: false,
    })

    // Simulate pointer having transitioned to hand ('pointer') during hover
    const inkInternal = ink as unknown as {
      currentPointerShape: 'default' | 'pointer'
    }
    inkInternal.currentPointerShape = 'pointer'
    stdout.chunks.length = 0

    ink.unmount()

    const combined = stdout.chunks.join('')
    expect(combined).toContain(setPointerShapeSeq('default'))
    const finalShape: string = inkInternal.currentPointerShape
    expect(finalShape).toBe('default')
  })
})

describe('Rem-4 Ink/TUI — #370 LogUpdate offscreen diff narrowing', () => {
  function makeRowScreen(
    stylePool: StylePool,
    charPool: CharPool,
    hyperlinkPool: HyperlinkPool,
    height: number,
    rowChar: (y: number) => string,
  ) {
    const screen = createScreen(10, height, stylePool, charPool, hyperlinkPool)
    for (let y = 0; y < height; y++) {
      setCellAt(screen, 0, y, {
        char: rowChar(y),
        styleId: 0,
        width: CellWidth.Narrow,
        hyperlink: undefined,
      })
    }
    return screen
  }

  test('normal main-screen growth with isolated off-viewport diff does NOT trigger full clearTerminal reset', () => {
    const stylePool = new StylePool()
    const charPool = new CharPool()
    const hyperlinkPool = new HyperlinkPool()
    const prevScreen = makeRowScreen(
      stylePool,
      charPool,
      hyperlinkPool,
      25,
      y => String.fromCharCode(65 + (y % 26)),
    )
    const nextScreen = makeRowScreen(
      stylePool,
      charPool,
      hyperlinkPool,
      28,
      y => (y === 5 ? 'X' : y < 25 ? String.fromCharCode(65 + (y % 26)) : 'N'),
    )
    const prev: Frame = {
      screen: prevScreen,
      viewport: { width: 10, height: 5 },
      cursor: { x: 0, y: 25, visible: true },
    }
    const next: Frame = {
      screen: nextScreen,
      viewport: { width: 10, height: 5 },
      cursor: { x: 0, y: 28, visible: true },
    }
    const lu = new LogUpdate({ isTTY: true, stylePool })
    const patches = lu.render(prev, next, false)
    expect(patches.some(p => p.type === 'clearTerminal')).toBe(false)
  })

  test('genuine multi-row non-append scrollback divergence (API retry / overlay teardown) still triggers full reset', () => {
    const stylePool = new StylePool()
    const charPool = new CharPool()
    const hyperlinkPool = new HyperlinkPool()
    const prevScreen = makeRowScreen(
      stylePool,
      charPool,
      hyperlinkPool,
      25,
      y => (y < 10 ? String.fromCharCode(65 + y) : 'E'),
    )
    const nextScreen = makeRowScreen(
      stylePool,
      charPool,
      hyperlinkPool,
      28,
      y => (y < 10 ? String.fromCharCode(65 + y) : 'R'),
    )
    const prev: Frame = {
      screen: prevScreen,
      viewport: { width: 10, height: 5 },
      cursor: { x: 0, y: 25, visible: true },
    }
    const next: Frame = {
      screen: nextScreen,
      viewport: { width: 10, height: 5 },
      cursor: { x: 0, y: 28, visible: true },
    }
    const lu = new LogUpdate({ isTTY: true, stylePool })
    const patches = lu.render(prev, next, false)
    expect(patches.some(p => p.type === 'clearTerminal')).toBe(true)
  })
})

describe('Rem-4 Ink/TUI — P0-18 fullscreenUx production wiring', () => {
  test('CLAUDE_CODE_SHOW_HIDDEN_CHARACTERS formats hidden/bidi chars in squashTextNodes while preserving ANSI', () => {
    setEnv('CLAUDE_CODE_SHOW_HIDDEN_CHARACTERS', '1')
    const textEl = createNode('ink-text')
    appendChildNode(textEl, createTextNode('\x1b[31mhi\u200B\u202E\x1b[0m'))
    expect(squashTextNodes(textEl)).toBe('\x1b[31mhiU+200BU+202E\x1b[0m')
    expect(squashTextNodesToSegments(textEl)[0]?.text).toBe(
      '\x1b[31mhiU+200BU+202E\x1b[0m',
    )
    expect(formatHiddenCharacters('ok\x1b[32mgreen\x1b[0m', true)).toBe(
      'ok\x1b[32mgreen\x1b[0m',
    )

    setEnv('CLAUDE_CODE_SHOW_HIDDEN_CHARACTERS', '0')
    expect(squashTextNodes(textEl)).toBe('\x1b[31mhi\u200B\u202E\x1b[0m')
  })

  test('OverlayController paints dim-behind-dialogs when enabled and skips when CLAUDE_CODE_DIM_BEHIND_DIALOGS=0', () => {
    const stylePool = new StylePool()
    const charPool = new CharPool()
    const hyperlinkPool = new HyperlinkPool()
    const screen = createScreen(10, 6, stylePool, charPool, hyperlinkPool)
    setCellAt(screen, 1, 1, {
      char: 'A',
      styleId: stylePool.none,
      width: CellWidth.Narrow,
      hyperlink: 'https://claude.ai',
    })
    const root = createNode('ink-root')
    const oc = new OverlayController(root, stylePool, {
      screen: () => screen,
      isAltScreenActive: () => true,
      scheduleRender: () => {},
    })
    oc.dimBehindDialogsRegion = { top: 0, bottom: 4 }

    setEnv('CLAUDE_CODE_DIM_BEHIND_DIALOGS', '0')
    expect(isDimBehindDialogsEnabled(process.env, true)).toBe(false)
    oc.paint(screen, -1, -1)
    expect(stylePool.get(cellAt(screen, 1, 1)!.styleId)).toEqual([])

    setEnv('CLAUDE_CODE_DIM_BEHIND_DIALOGS', '1')
    oc.paint(screen, -1, -1)
    const styles = stylePool.get(cellAt(screen, 1, 1)!.styleId)
    expect(styles.some(s => s.code === '\x1b[2m')).toBe(true)

    // Keyboard selection cursor paints inverse video and resolves OSC-8 hyperlink
    enterKeyboardSelectionMode(oc.selection, 1, 1)
    expect(getLinkUrlUnderKeyboardCursor(oc.selection, screen)).toBe(
      'https://claude.ai',
    )
    oc.paint(screen, -1, -1)
    const kbStyles = stylePool.get(cellAt(screen, 1, 1)!.styleId)
    expect(kbStyles.some(s => s.code === '\x1b[7m')).toBe(true)
    moveKeyboardSelectionCursor(oc.selection, 1, 0, 9, 5, true)
    expect(oc.selection.anchor).toEqual({ col: 1, row: 1 })
    expect(oc.selection.focus).toEqual({ col: 2, row: 1 })
    exitKeyboardSelectionMode(oc.selection)
  })

  test('wheelScrollAccelerationEnabled, reduceMotion, and horizontal scroll defaults behave per spec', () => {
    expect(
      resolveWheelScrollAccelerationEnabled(undefined, {
        TERM_PROGRAM: 'Apple_Terminal',
      }),
    ).toBe(false)
    expect(
      resolveWheelScrollAccelerationEnabled(undefined, {
        TERM_PROGRAM: 'Ghostty',
      }),
    ).toBe(false)
    expect(
      resolveWheelScrollAccelerationEnabled(undefined, { TERM_PROGRAM: 'Rex' }),
    ).toBe(false)
    expect(isReduceMotionActive(undefined, true)).toBe(true)
    expect(isReduceMotionActive(false, true)).toBe(false)
    expect(
      isHorizontalScrollEnabled({ CLAUDE_CODE_HORIZONTAL_SCROLL: '0' }),
    ).toBe(false)
  })
})

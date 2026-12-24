/**
 * Wave 4A (2.1.347–2.1.354) Ink fullscreen visual, mouse, contrast & a11y tests.
 * Covers:
 *   #23  (2.1.354) iTerm2 3.7.9+ fullscreen transcript image thumbnails (not tmux, not 3P)
 *   #150 (2.1.353) Ghostty & kitty image thumbnails, click to enlarge, CLAUDE_CODE_IMAGE_THUMBNAILS=0
 *   #151 (2.1.353) Hover link address tooltips in fullscreen (not 3P)
 *   #152 (2.1.353) OSC 22 hand pointer over buttons & links in Ghostty, kitty, foot (not 3P)
 *   #489 (2.1.348) Contrast improvements for gray text & colored words in light themes
 *   #571 (2.1.347) Expanded hit targets (hitSlop) for scrollbars, close buttons, slider arrows
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { createNode, type DOMElement } from '../dom.js'
import {
  computeLinkTooltipPosition,
  computeThumbnailDimensions,
  formatLinkTooltipText,
  isImageThumbnailsEnvEnabled,
  isLinkHoverTooltipEnabled,
  resolveTranscriptImageThumbnailProtocol,
  shouldEnableHandPointer,
} from '../fullscreenUx.js'
import {
  hasInteractiveClickTarget,
  hitTest,
  nodeContainsPoint,
  resolveHitSlop,
} from '../hit-test.js'
import {
  registerInkHostAdapter,
  resetInkHostAdapterForTests,
} from '../hostAdapter.js'
import { OverlayController, paintLinkTooltip } from '../overlay-controller.js'
import {
  CellWidth,
  CharPool,
  createScreen,
  HyperlinkPool,
  setCellAt,
  StylePool,
} from '../screen.js'
import { isIterm2VersionAtLeast379 } from '../terminalCapabilities.js'
import { setPointerShapeSeq, supportsPointerShapes } from '../termio/osc.js'
import { getTheme } from '../../theme/theme-types.js'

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
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(parseRgb(fg))
  const l2 = relativeLuminance(parseRgb(bg))
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function makeBox(
  rect: { x: number; y: number; width: number; height: number },
  opts?: {
    clickable?: boolean
    hitSlop?: DOMElement['hitSlop']
  },
): DOMElement {
  const node = createNode('ink-box')
  node.cachedLayout = rect
  if (opts?.clickable) {
    node._eventHandlers = { onClick: () => {} }
  }
  if (opts?.hitSlop !== undefined) {
    node.hitSlop = opts.hitSlop
  }
  return node
}

describe('Wave 4A Ink: #23 & #150 fullscreen image thumbnails', () => {
  test('isIterm2VersionAtLeast379 requires iTerm2 3.7.9 or later', () => {
    expect(isIterm2VersionAtLeast379('iTerm2 3.7.9')).toBe(true)
    expect(isIterm2VersionAtLeast379('iTerm2 3.7.10')).toBe(true)
    expect(isIterm2VersionAtLeast379('iTerm2 3.8.0')).toBe(true)
    expect(isIterm2VersionAtLeast379('iTerm2 4.0.0')).toBe(true)
    expect(isIterm2VersionAtLeast379('iTerm2 3.7.8')).toBe(false)
    expect(isIterm2VersionAtLeast379('iTerm2 3.5.0')).toBe(false)
    expect(isIterm2VersionAtLeast379('ghostty 1.1.0')).toBe(false)
    expect(isIterm2VersionAtLeast379(null)).toBe(false)
  })

  test('resolves kitty protocol in Ghostty/kitty and iterm in iTerm2 3.7.9+, respecting tmux, 3P, fullscreen, and env disable', () => {
    // Ghostty & kitty on first-party in fullscreen
    expect(
      resolveTranscriptImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'ghostty 1.1.3',
        isTmux: false,
        kittyGraphics: true,
        itermImages: false,
        env: {},
      }),
    ).toBe('kitty')
    expect(
      resolveTranscriptImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'kitty(0.35.0)',
        isTmux: false,
        kittyGraphics: true,
        itermImages: false,
        env: {},
      }),
    ).toBe('kitty')

    // iTerm2 3.7.9+ outside tmux on first-party
    expect(
      resolveTranscriptImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'iTerm2 3.7.9',
        isTmux: false,
        kittyGraphics: false,
        itermImages: true,
        env: {},
      }),
    ).toBe('iterm')

    // Blocked in tmux for iTerm2
    expect(
      resolveTranscriptImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'iTerm2 3.7.9',
        isTmux: true,
        kittyGraphics: false,
        itermImages: true,
        env: {},
      }),
    ).toBeNull()

    // Blocked on older iTerm2 3.7.8
    expect(
      resolveTranscriptImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'iTerm2 3.7.8',
        isTmux: false,
        kittyGraphics: false,
        itermImages: true,
        env: {},
      }),
    ).toBeNull()

    // Blocked on third-party providers
    expect(
      resolveTranscriptImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: false,
        xtversion: 'ghostty 1.1.3',
        isTmux: false,
        kittyGraphics: true,
        itermImages: false,
        env: {},
      }),
    ).toBeNull()
    expect(
      resolveTranscriptImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: false,
        xtversion: 'iTerm2 3.7.9',
        isTmux: false,
        kittyGraphics: false,
        itermImages: true,
        env: {},
      }),
    ).toBeNull()

    // Disabled by CLAUDE_CODE_IMAGE_THUMBNAILS=0 or non-fullscreen
    expect(isImageThumbnailsEnvEnabled({})).toBe(true)
    expect(
      isImageThumbnailsEnvEnabled({ CLAUDE_CODE_IMAGE_THUMBNAILS: '0' }),
    ).toBe(false)
    expect(
      resolveTranscriptImageThumbnailProtocol({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'ghostty 1.1.3',
        isTmux: false,
        kittyGraphics: true,
        itermImages: false,
        env: { CLAUDE_CODE_IMAGE_THUMBNAILS: '0' },
      }),
    ).toBeNull()
    expect(
      resolveTranscriptImageThumbnailProtocol({
        isFullscreen: false,
        isFirstParty: true,
        xtversion: 'ghostty 1.1.3',
        isTmux: false,
        kittyGraphics: true,
        itermImages: false,
        env: {},
      }),
    ).toBeNull()
  })

  test('computeThumbnailDimensions enlarges on click', () => {
    const compact = computeThumbnailDimensions({
      enlarged: false,
      maxColumns: 80,
    })
    const large = computeThumbnailDimensions({ enlarged: true, maxColumns: 80 })
    expect(large.columns).toBeGreaterThan(compact.columns)
    expect(large.rows).toBeGreaterThan(compact.rows)
  })
})

describe('Wave 4A Ink: #151 hover link tooltips in fullscreen', () => {
  afterEach(() => {
    resetInkHostAdapterForTests()
  })

  test('formats and positions link tooltip inside viewport bounds', () => {
    expect(
      isLinkHoverTooltipEnabled({ isFullscreen: true, isFirstParty: true }),
    ).toBe(true)
    expect(
      isLinkHoverTooltipEnabled({ isFullscreen: true, isFirstParty: false }),
    ).toBe(false)
    expect(
      isLinkHoverTooltipEnabled({ isFullscreen: false, isFirstParty: true }),
    ).toBe(false)

    expect(formatLinkTooltipText('https://claude.ai', 40)).toBe(
      ' https://claude.ai ',
    )
    const truncated = formatLinkTooltipText(
      'https://example.com/very/long/path/here',
      16,
    )
    expect(truncated.endsWith('… ')).toBe(true)
    expect(truncated.length).toBeLessThanOrEqual(16)

    // Row > 0 places tooltip 1 row above; row 0 places 1 row below
    expect(
      computeLinkTooltipPosition({
        anchorCol: 5,
        anchorRow: 4,
        tooltipWidth: 10,
        screenWidth: 40,
        screenHeight: 10,
      }),
    ).toEqual({ col: 5, row: 3 })
    expect(
      computeLinkTooltipPosition({
        anchorCol: 35,
        anchorRow: 0,
        tooltipWidth: 10,
        screenWidth: 40,
        screenHeight: 10,
      }),
    ).toEqual({ col: 30, row: 1 })
  })

  test('OverlayController paints link tooltip on first-party fullscreen and suppresses on third-party', () => {
    const stylePool = new StylePool()
    const charPool = new CharPool()
    const hyperlinkPool = new HyperlinkPool()
    const screen = createScreen(40, 6, stylePool, charPool, hyperlinkPool)
    const url = 'https://docs.anthropic.com'
    for (let c = 2; c < 6; c++) {
      setCellAt(screen, c, 3, {
        char: 'docs'[c - 2]!,
        styleId: stylePool.none,
        width: CellWidth.Narrow,
        hyperlink: url,
      })
    }

    const root = createNode('ink-root')
    registerInkHostAdapter({ isFirstPartyProvider: () => true })
    const oc = new OverlayController(root, stylePool, {
      screen: () => screen,
      isAltScreenActive: () => true,
      scheduleRender: () => {},
    })
    oc.hoverLinkAt(2, 3, true)
    expect(oc.hoveredLink).toBe(url)
    expect(oc.paint(screen, 2, 3)).toBe(true)
    expect(oc.lastTooltip).not.toBeNull()
    expect(oc.lastTooltip?.row).toBe(2)
    expect(oc.lastTooltip?.text).toContain(url)

    // Third-party provider suppresses tooltip
    registerInkHostAdapter({ isFirstPartyProvider: () => false })
    oc.paint(screen, 2, 3)
    expect(oc.lastTooltip).toBeNull()

    // Direct paintLinkTooltip writes characters into screen
    const direct = paintLinkTooltip(screen, url, 2, 3, stylePool)
    expect(direct?.text).toBe(` ${url} `)
  })
})

describe('Wave 4A Ink: #152 OSC 22 hand pointer in Ghostty, kitty, and foot', () => {
  test('emits OSC 22 sequences and enables only in Ghostty, kitty, foot on first-party fullscreen', () => {
    expect(setPointerShapeSeq('pointer')).toBe('\x1b]22;pointer\x1b\\')
    expect(setPointerShapeSeq('default')).toBe('\x1b]22;default\x1b\\')

    expect(supportsPointerShapes({ xtversion: 'ghostty 1.1.0', env: {} })).toBe(
      true,
    )
    expect(supportsPointerShapes({ xtversion: 'kitty(0.35.0)', env: {} })).toBe(
      true,
    )
    expect(supportsPointerShapes({ xtversion: 'foot 1.18.0', env: {} })).toBe(
      true,
    )
    expect(supportsPointerShapes({ env: { TERM: 'foot-extra' } })).toBe(true)
    expect(supportsPointerShapes({ xtversion: 'iTerm2 3.7.9', env: {} })).toBe(
      false,
    )
    expect(
      supportsPointerShapes({ env: { TERM_PROGRAM: 'Apple_Terminal' } }),
    ).toBe(false)

    expect(
      shouldEnableHandPointer({
        isFullscreen: true,
        isFirstParty: true,
        xtversion: 'ghostty 1.1.0',
        env: {},
      }),
    ).toBe(true)
    expect(
      shouldEnableHandPointer({
        isFullscreen: true,
        isFirstParty: false,
        xtversion: 'ghostty 1.1.0',
        env: {},
      }),
    ).toBe(false)
    expect(
      shouldEnableHandPointer({
        isFullscreen: false,
        isFirstParty: true,
        xtversion: 'foot 1.18.0',
        env: {},
      }),
    ).toBe(false)
  })

  test('hasInteractiveClickTarget detects buttons and clickable containers', () => {
    const root = makeBox({ x: 0, y: 0, width: 20, height: 5 })
    const btn = makeBox(
      { x: 2, y: 1, width: 6, height: 1 },
      { clickable: true },
    )
    const inner = makeBox({ x: 2, y: 1, width: 4, height: 1 })
    const passive = makeBox({ x: 10, y: 1, width: 4, height: 1 })
    btn.parentNode = root
    inner.parentNode = btn
    passive.parentNode = root

    expect(hasInteractiveClickTarget(inner)).toBe(true)
    expect(hasInteractiveClickTarget(btn)).toBe(true)
    expect(hasInteractiveClickTarget(passive)).toBe(false)
    expect(hasInteractiveClickTarget(null)).toBe(false)
  })
})

describe('Wave 4A Ink: #489 gray text & light-theme colored word contrast', () => {
  test('light and light-daltonized themes meet >= 4.5:1 WCAG AA contrast on white', () => {
    const white = 'rgb(255,255,255)'
    const light = getTheme('light')
    const lightDalt = getTheme('light-daltonized')

    for (const key of [
      'inactive',
      'inactiveShimmer',
      'permission',
      'suggestion',
      'planMode',
      'ide',
      'background',
      'success',
      'error',
      'warning',
      'bashBorder',
      'claude',
      'fastMode',
      'briefLabelYou',
    ] as const) {
      expect(contrastRatio(light[key], white)).toBeGreaterThanOrEqual(4.5)
      expect(contrastRatio(lightDalt[key], white)).toBeGreaterThanOrEqual(4.5)
    }
  })

  test('dark and dark-daltonized inactive gray text has improved contrast on dark backgrounds', () => {
    const darkBg = 'rgb(30,30,30)'
    const dark = getTheme('dark')
    const darkDalt = getTheme('dark-daltonized')

    expect(dark.inactive).toBe('rgb(168,168,168)')
    expect(darkDalt.inactive).toBe('rgb(168,168,168)')
    expect(contrastRatio(dark.inactive, darkBg)).toBeGreaterThanOrEqual(7.0)
    expect(contrastRatio(darkDalt.inactive, darkBg)).toBeGreaterThanOrEqual(7.0)
  })
})

describe('Wave 4A Ink: #571 expanded hit targets (hitSlop)', () => {
  test('hitSlop expands clickable hit area for 1-cell controls without shifting layout', () => {
    expect(resolveHitSlop(undefined)).toEqual({
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
    })
    expect(resolveHitSlop(1)).toEqual({ top: 1, right: 1, bottom: 1, left: 1 })
    expect(resolveHitSlop({ left: 1, right: 1, bottom: 1 })).toEqual({
      top: 0,
      right: 1,
      bottom: 1,
      left: 1,
    })

    const root = makeBox({ x: 0, y: 0, width: 20, height: 10 })
    const passiveHeader = makeBox({ x: 0, y: 0, width: 20, height: 2 })
    const closeBtn = makeBox(
      { x: 18, y: 0, width: 1, height: 1 },
      { clickable: true, hitSlop: { left: 1, right: 1, bottom: 1 } },
    )
    passiveHeader.parentNode = root
    closeBtn.parentNode = root
    root.childNodes = [passiveHeader, closeBtn]

    // Direct hit on close button (18, 0)
    expect(hitTest(root, 18, 0)).toBe(closeBtn)
    // Adjacent cells (17, 0), (19, 0), (18, 1) hit closeBtn via hitSlop over passiveHeader
    expect(hitTest(root, 17, 0)).toBe(closeBtn)
    expect(hitTest(root, 19, 0)).toBe(closeBtn)
    expect(hitTest(root, 18, 1)).toBe(closeBtn)
    expect(nodeContainsPoint(closeBtn, 17, 0)).toBe(true)
    // Far away cell hits passiveHeader
    expect(hitTest(root, 5, 0)).toBe(passiveHeader)
  })
})

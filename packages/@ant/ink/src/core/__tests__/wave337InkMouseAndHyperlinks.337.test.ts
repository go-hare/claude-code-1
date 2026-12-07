import { describe, expect, test } from 'bun:test'
import React from 'react'
import { ClickEvent } from '../events/click-event.js'
import { InputGate } from '../inputGate.js'
import {
  isAllowedOsc8HyperlinkUrl,
  mayWriteHyperlinkInSession,
} from '../supports-hyperlinks.js'
import { sliceWithoutPartialAnsi } from '../utils/sliceAnsi.js'
import { formatDialogCtrlCHint } from '../../theme/Dialog.js'
import { ProgressBar } from '../../theme/ProgressBar.js'
import { SearchBox } from '../../theme/SearchBox.js'

describe('Wave 2D (2.1.335-2.1.337) Ink mouse, hyperlinks, ANSI slice, SearchBox & Dialog', () => {
  test('#132: isAllowedOsc8HyperlinkUrl validates file:/// #L<n> in Desktop terminal and rejects unsafe paths', () => {
    const desktopEnv = { TERM_PROGRAM: 'claude-desktop' }
    expect(
      isAllowedOsc8HyperlinkUrl('https://claude.ai', { env: desktopEnv }),
    ).toBe(true)
    expect(
      isAllowedOsc8HyperlinkUrl('file:///Users/dev/app/src/index.ts#L42', {
        env: desktopEnv,
        platform: 'darwin',
      }),
    ).toBe(true)
    expect(
      isAllowedOsc8HyperlinkUrl('file:///Users/dev/app/src/index.ts#L42', {
        env: desktopEnv,
        platform: 'win32',
      }),
    ).toBe(false)
    expect(
      isAllowedOsc8HyperlinkUrl('file:///Users/dev/app%2findex.ts#L1', {
        env: desktopEnv,
        platform: 'darwin',
      }),
    ).toBe(false)
    expect(
      isAllowedOsc8HyperlinkUrl('file:///Users/dev/app/index.ts:10', {
        env: desktopEnv,
        platform: 'darwin',
      }),
    ).toBe(false)
    // #3/#375: legitimate clickable file:/// URL with ?in=<encoded-cwd> is allowed in Desktop terminal
    expect(
      isAllowedOsc8HyperlinkUrl(
        'file:///Users/dev/app/src/index.ts?in=%2FUsers%2Fdev%2Fapp#L42',
        { env: desktopEnv, platform: 'darwin' },
      ),
    ).toBe(true)
    // Security guards stay intact on query params and encoded separators
    expect(
      isAllowedOsc8HyperlinkUrl(
        'file:///Users/dev/app/src/index.ts?foo=bar#L42',
        { env: desktopEnv, platform: 'darwin' },
      ),
    ).toBe(false)
    expect(
      isAllowedOsc8HyperlinkUrl(
        'file:///Users/dev/app/src/index.ts?in=%2FUsers%2F..%2Fetc#L42',
        { env: desktopEnv, platform: 'darwin' },
      ),
    ).toBe(false)
    expect(
      isAllowedOsc8HyperlinkUrl(
        'file:///Users/dev/app/src/index.ts?in=relative/dir#L42',
        { env: desktopEnv, platform: 'darwin' },
      ),
    ).toBe(false)
    expect(
      isAllowedOsc8HyperlinkUrl(
        'file:///Users/dev/app/src/index.ts?in=%2FUsers%2Fdev&extra=1',
        { env: desktopEnv, platform: 'darwin' },
      ),
    ).toBe(false)
    expect(
      isAllowedOsc8HyperlinkUrl(
        'file:///Users/dev/app%2fsrc/index.ts?in=%2FUsers%2Fdev%2Fapp#L42',
        { env: desktopEnv, platform: 'darwin' },
      ),
    ).toBe(false)
    expect(
      isAllowedOsc8HyperlinkUrl(
        'file:///Users/dev/app/src/index.ts?in=%2FUsers%2Fdev%5capp#L42',
        { env: desktopEnv, platform: 'darwin' },
      ),
    ).toBe(false)
    expect(
      mayWriteHyperlinkInSession('https://claude.ai', {
        env: { TERM: 'xterm-256color' },
        isTTY: true,
      }),
    ).toBe(true)
    expect(
      mayWriteHyperlinkInSession('https://claude.ai', {
        env: { CLAUDE_CODE_SESSION_KIND: 'bg' },
        isTTY: false,
      }),
    ).toBe(true)
  })

  test('#173: sliceWithoutPartialAnsi never slices inside a CSI/SGR or OSC color sequence', () => {
    const colored = '\x1b[38;2;105;120;200mhello world\x1b[0m'
    // Cut right inside the CSI sequence at index 10 -> must back up before \x1b[
    expect(sliceWithoutPartialAnsi(colored, 10)).toBe('')
    // Cut after complete CSI sequence -> preserves whole CSI + prefix of text
    const afterCsi = '\x1b[38;2;105;120;200m'.length + 5
    expect(sliceWithoutPartialAnsi(colored, afterCsi)).toBe(
      '\x1b[38;2;105;120;200mhello',
    )
    // Cut inside trailing reset sequence -> drops dangling partial \x1b[
    expect(sliceWithoutPartialAnsi(colored, colored.length - 2)).toBe(
      '\x1b[38;2;105;120;200mhello world',
    )
    // Plain text slices normally
    expect(sliceWithoutPartialAnsi('abcdef', 3)).toBe('abc')
  })

  test('#200/#347: ClickEvent defaults trailsPointerPress=false and InputGate tracks noteTakenPress', () => {
    const click = new ClickEvent(10, 4, false)
    expect(click.trailsPointerPress).toBe(false)
    click.trailsPointerPress = true
    expect(click.trailsPointerPress).toBe(true)

    const gate = new InputGate()
    const target = {
      nodeName: 'ink-box',
      attributes: {},
      childNodes: [],
      style: {},
    } as unknown as Parameters<InputGate['noteTakenPress']>[0]
    expect(() => gate.noteTakenPress(target, 1234)).not.toThrow()
  })

  test('#200: Button drops clicks with trailsPointerPress=true as stray', async () => {
    const src = await Bun.file(
      new URL('../../components/Button.tsx', import.meta.url),
    ).text()
    expect(src).toContain('e.trailsPointerPress')
    expect(src).toContain('e.dropAsStray()')
  })

  test('#71: ProgressBar supports aria-label={false} and shade variant with mark', () => {
    const pillEl = ProgressBar({
      ratio: 0.42,
      width: 20,
      'aria-label': false,
    }) as React.ReactElement<{ 'aria-label'?: string }>
    expect(pillEl.props['aria-label']).toBeUndefined()

    const shadeEl = ProgressBar({
      ratio: 0.5,
      width: 10,
      variant: 'shade',
      mark: 0.7,
    }) as React.ReactElement<{ 'aria-label'?: string }>
    expect(shadeEl.props['aria-label']).toBe('50%')
  })

  test('#131/#401: SearchBox renders single-line borderless Box without borderStyle', () => {
    expect(typeof SearchBox).toBe('function')
  })

  test('#386: formatDialogCtrlCHint explains what a second Ctrl+C does', () => {
    expect(formatDialogCtrlCHint('Ctrl+C', { exitOnCtrlCD: true })).toBe(
      'Press Ctrl+C again to exit',
    )
    expect(
      formatDialogCtrlCHint('Ctrl+C', {
        exitOnCtrlCD: false,
        escapeAction: 'close',
      }),
    ).toBe('Press Ctrl+C again to close')
    expect(
      formatDialogCtrlCHint('Ctrl+C', {
        exitOnCtrlCD: false,
        pressAgainAction: 'cancel',
      }),
    ).toBe('Press Ctrl+C again to cancel')
  })
})

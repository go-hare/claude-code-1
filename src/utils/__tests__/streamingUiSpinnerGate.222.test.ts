/**
 * densable 2.1.222 streaming UI spinner gate (zm / B2a) + salvage clear contract.
 * Source-contract: REPL showSpinner keeps spinner when raw single-line stream.
 * clearStreamingText must NOT setSalvage(null) — densable cX = pH.clear only.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const ROOT = join(import.meta.dir, '../../..')

describe('densable zm streaming spinner gate', () => {
  test('REPL showSpinner stays while the open line is hidden', () => {
    const spinnerSrc = readFileSync(
      join(ROOT, 'src/screens/repl/useReplStreamingAndSpinner.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    const replSrc = readFileSync(
      join(ROOT, 'src/screens/REPL.tsx'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    expect(spinnerSrc).toContain('!hasStreamingText ||')
    expect(spinnerSrc).toContain(
      '(streamingFlags & STREAM_FLAG_HIDE_TRAILING) !== 0 ||',
    )
    // 2.1.326 #131 keeps spinner visible during mid-response retry (activeRetryStatus !== null)
    expect(spinnerSrc.replace(/\s+/g, ' ')).toContain(
      '!hasStreamingText || activeRetryStatus !== null || (streamingFlags & STREAM_FLAG_HIDE_TRAILING) !== 0 || isBriefOnly || focusFoldHoldsPreview',
    )
    expect(replSrc).toContain('{showSpinner && !liveStateRowMounted && (')
    expect(replSrc).toContain('const [liveStateRowMounted] = useState(false)')
    expect(spinnerSrc).toContain('!reducedMotion && !process.env.WT_SESSION')
    expect(spinnerSrc).not.toContain('hasCursorUpViewportYankBug')
    expect(replSrc).not.toContain('hasCursorUpViewportYankBug')
  })

  test('Messages hasContentAfter is densable y||aem only (no streamingPreview invent)', () => {
    // densable SEA: Tt=collapsed_read_search&&(y||aem(...)); y=hasStreamingText
    // f786a46d invent ||streamingPreview made collapsed groups past-tense for
    // the whole isLoading window (empty ● + "Ran N" while Cooking).
    const src = readFileSync(
      join(ROOT, 'src/components/Messages.tsx'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    expect(src).toContain('!!hasStreamingText ||')
    expect(src).toContain('index < lastContentIndex')
    expect(src).not.toContain('hasContentAfterIndex(')
    expect(src).not.toContain('!!streamingPreview')
    // legacy streamingText must not gate collapse either
    expect(src).not.toMatch(/hasContentAfter\s*=\s*[\s\S]*?!!streamingText/)
  })

  test('StreamingTextPreview is gold Oa (getDerived, if (!displayed) return null)', () => {
    const src = readFileSync(
      join(ROOT, 'src/components/StreamingTextPreview.tsx'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    expect(src).toContain('if (!displayed) return null')
    expect(src).toContain('store.getDerived')
    expect(src).toContain('hideTrailingLine={hideTrailingLine}')
    expect(src).not.toContain('isEmptyMessageText')
  })

  test('raw flush writes the whole buffer', () => {
    const src = readFileSync(
      join(ROOT, 'src/screens/repl/useReplStreamingAndSpinner.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    expect(src).toContain('streamingDisplayStore.setRaw(raw)')
    expect(src).not.toContain('streamingPreviewRaw(raw)')
  })

  test('gold handleTerminalFocus: atlas on blur→focus, no FOCUS_IN repaint', () => {
    const app = readFileSync(
      join(ROOT, 'packages/@ant/ink/src/components/App.tsx'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    const focusHandler = app.match(
      /handleTerminalFocus = \(isFocused: boolean\): void => \{([\s\S]*?)\n {2}\};/,
    )
    expect(focusHandler).not.toBeNull()
    const focusCode = focusHandler![1]!
      .split('\n')
      .filter(l => !/^\s*\/\//.test(l) && !/^\s*\*/.test(l))
      .join('\n')
    expect(focusCode).toContain("prev === 'blurred'")
    expect(focusCode).toContain('proactiveAtlasResetOnFocus()')
    expect(focusCode).toContain('waitUntilAttachStable()')
    expect(focusCode).not.toContain('repaintAfterFocus')
    expect(focusCode).not.toContain('forceRedraw')

    const ink = readFileSync(
      join(ROOT, 'packages/@ant/ink/src/core/ink.tsx'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    expect(ink).toContain('repaintAfterFocus(): void')
    const m = ink.match(/repaintAfterFocus\(\): void \{([\s\S]*?)\n {2}\}/)
    expect(m).not.toBeNull()
    const body = m![1]!
    expect(body).toContain('this.prevFrameContaminated = true')
    expect(body).toContain('this.onRender()')
    expect(body).not.toContain('forceRedraw')

    const reassert = ink.match(
      /reassertTerminalModes = \(includeAltScreen = false\): void => \{([\s\S]*?)\n {2}\};/,
    )
    expect(reassert).not.toBeNull()
    const reassertBody = reassert![1]!
    expect(reassertBody).toContain('this.isHandedOff || this.isUnmounted')
    expect(reassertBody).toContain("this.modes.reassert('mouse')")
    expect(reassertBody).toContain(
      'if (includeAltScreen && this.altScreenActive)',
    )
    expect(reassertBody).toContain('this.reenterAltScreen()')
    expect(reassertBody).not.toContain('this.repaintAfterFocus()')
  })

  test('clearStreamingText is densable cX-shaped (no setSalvage in clear body)', () => {
    const src = readFileSync(
      join(ROOT, 'src/screens/repl/useReplStreamingAndSpinner.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    const m = src.match(
      /const clearStreamingText = useCallback\(\(\) => \{[\s\S]*?\}, \[streamingFlushBuffer, streamingDisplayStore\]\);?/,
    )
    expect(m).not.toBeNull()
    const body = m![0]
    expect(body).toContain('streamingFlushBuffer.clear()')
    expect(body).toContain('setTransformed(null)')
    expect(body).toContain('setRewrite(null)')
    expect(body).not.toContain('setSalvage')
  })

  test('salvage drop sites remain land / esc / !isLoading j2a / refusal end', () => {
    const spinnerSrc = readFileSync(
      join(ROOT, 'src/screens/repl/useReplStreamingAndSpinner.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    const turnSrc = readFileSync(
      join(ROOT, 'src/screens/repl/runReplTurn.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    const cancelSrc = readFileSync(
      join(ROOT, 'src/screens/repl/useReplCancelAndQueue.ts'),
      'utf8',
    ).replace(/\r\n/g, '\n')
    // !Ln && j2a effect
    expect(spinnerSrc).toContain(
      '!isLoading && streamingDisplayStore.getState().salvage !== null',
    )
    // land + esc + refusal end + !isLoading j2a still call setSalvage(null)
    const combined = `${spinnerSrc}\n${turnSrc}\n${cancelSrc}`
    const setSalvageNullCount = (
      combined.match(/streamingDisplayStore\.setSalvage\(\s*null\s*\)/g) ?? []
    ).length
    expect(setSalvageNullCount).toBeGreaterThanOrEqual(3)
  })
})

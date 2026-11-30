import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const REPL = join(HERE, '../REPL.tsx')
const DRAFT_AND_SCROLL = join(HERE, '../repl/useReplDraftAndScroll.ts')
const SUBMIT_CONTROLLER = join(HERE, '../repl/SubmitController.ts')
const SCROLL_PIN = join(HERE, '../../utils/scrollPin.ts')
const SCROLL_BOX = join(
  HERE,
  '../../../packages/@ant/ink/src/components/ScrollBox.tsx',
)

/**
 * densable typedIntoEmpty (SEA uT / Hi latch, centralized into ScrollPin `Zse`
 * in 2.1.328):
 * empty→non-empty only when still sticky (`!this.scrolledAway`).
 * No 3s window. autoScrollEnabled gates non-force repin.
 */
describe('REPL type-into-empty Hi latch (SEA typedIntoEmpty)', () => {
  test('source: typedIntoEmpty fires only when !scrolledAway (no 3s window)', () => {
    const replSrc = readFileSync(REPL, 'utf8')
    const draftSrc = readFileSync(DRAFT_AND_SCROLL, 'utf8')
    const pinSrc = readFileSync(SCROLL_PIN, 'utf8')

    for (const src of [replSrc, draftSrc, pinSrc]) {
      expect(src).not.toMatch(/RECENT_SCROLL_REPIN_WINDOW_MS/)
      expect(src).not.toMatch(/lastUserScrollTsRef/)
      expect(src).not.toMatch(/useState\(\(\)\s*=>\s*consumeEarlyInput\(\)\)/)
    }

    // REPL draft controller delegates onEdit(next, prev) directly to ScrollPin.onPromptEdit.
    const onEditIdx = draftSrc.indexOf('onEdit: (next, prev) => {')
    expect(onEditIdx).toBeGreaterThan(0)
    const onEditSlice = draftSrc.slice(onEditIdx, onEditIdx + 200)
    expect(onEditSlice).toContain('scrollPin.onPromptEdit(next, prev)')

    // ScrollPin.onPromptEdit: empty→non-empty while sticky (!this.scrolledAway).
    const idx = pinSrc.indexOf('onPromptEdit(next: string, prev: string)')
    expect(idx).toBeGreaterThan(0)
    const slice = pinSrc.slice(idx, idx + 300)
    expect(slice).toMatch(/prev !== ''/)
    expect(slice).toMatch(/next === ''/)
    expect(slice).toMatch(/this\.scrolledAway/)
    expect(slice).toMatch(/this\.repin\(false,\s*'typedIntoEmpty'\)/)
    expect(slice).not.toMatch(/isSticky\(\)\s*!==\s*true/)
  })

  test('source: composedOnScroll delegates to ScrollPin.onUserScroll latching scrolledAway = !sticky', () => {
    const draftSrc = readFileSync(DRAFT_AND_SCROLL, 'utf8')
    const composedIdx = draftSrc.indexOf('const composedOnScroll = useCallback')
    expect(composedIdx).toBeGreaterThan(0)
    expect(draftSrc.slice(composedIdx, composedIdx + 250)).toContain(
      'scrollPin.onUserScroll(sticky, handle)',
    )

    const pinSrc = readFileSync(SCROLL_PIN, 'utf8')
    const onUserScrollIdx = pinSrc.indexOf('onUserScroll = (')
    expect(onUserScrollIdx).toBeGreaterThan(0)
    expect(pinSrc.slice(onUserScrollIdx, onUserScrollIdx + 300)).toContain(
      'this.scrolledAway = !sticky',
    )
  })

  test('source: uT skips when !force && !getAutoScrollEnabled()', () => {
    const draftSrc = readFileSync(DRAFT_AND_SCROLL, 'utf8')
    const hookIdx = draftSrc.indexOf('const repinScroll = useCallback')
    expect(hookIdx).toBeGreaterThan(0)
    expect(draftSrc.slice(hookIdx, hookIdx + 250)).toContain(
      'scrollPin.repin(force, reason)',
    )

    const pinSrc = readFileSync(SCROLL_PIN, 'utf8')
    const idx = pinSrc.indexOf("repin = (force = false, reason = '?')")
    expect(idx).toBeGreaterThan(0)
    const slice = pinSrc.slice(idx, idx + 900)
    expect(slice).toMatch(/if \(!force && !getAutoScrollEnabled\(\)\) return/)
    expect(slice).toMatch(/this\.scrolledAway = false/)
  })

  test('source: lastMsgIsHuman / agent-view / dialog / submit force flags', () => {
    const replSrc = readFileSync(REPL, 'utf8')
    const draftSrc = readFileSync(DRAFT_AND_SCROLL, 'utf8')
    const submitSrc = readFileSync(SUBMIT_CONTROLLER, 'utf8')
    const pinSrc = readFileSync(SCROLL_PIN, 'utf8')

    // lastMsgIsHuman delegates to ScrollPin.onUserRowLanded -> repin(false, ...)
    expect(draftSrc).toContain('scrollPin.onUserRowLanded(lastMsg)')
    const rowIdx = pinSrc.indexOf('onUserRowLanded(msg: Message)')
    expect(rowIdx).toBeGreaterThan(0)
    expect(pinSrc.slice(rowIdx, rowIdx + 450)).toMatch(
      /this\.repin\(false,\s*ownSubmit \? 'ownSubmitLanded' : 'rowLanded'\)/,
    )

    // agent-view & submit keep force=true; dialog anchoring replaced legacy 'overlay'
    expect(replSrc).toMatch(/repinScroll\(true,\s*'agent-view-change'\)/)
    expect(pinSrc).toMatch(/this\.repin\(true,\s*'dialog'\)/)
    expect(pinSrc).toMatch(/this\.repin\(true,\s*'dialogLeft'\)/)
    expect(submitSrc).toMatch(/repinScroll\(true,\s*'submit'\)/)
  })

  test('source: ScrollBox.scrollToBottom is gold stickyScroll+jR+notify+forceRender', () => {
    const src = readFileSync(SCROLL_BOX, 'utf8')

    const idx = src.indexOf('scrollToBottom()')
    expect(idx).toBeGreaterThan(0)
    const end = src.indexOf('getScrollTop()', idx)
    expect(end).toBeGreaterThan(idx)
    const slice = src.slice(idx, end)
    expect(slice).not.toMatch(/\balreadySticky\b/)
    expect(slice).toMatch(/pendingScrollDelta = undefined/)
    expect(slice).toMatch(/stickyScroll === false/)
    expect(slice).toMatch(/scrollMutated\(el\)/)
    const stickyAssign = slice.indexOf('el.stickyScroll = true')
    expect(stickyAssign).toBeGreaterThan(0)
    const stickyPath = slice.slice(stickyAssign)
    expect(stickyPath).toMatch(/markDirty\(el\)/)
    expect(stickyPath).toMatch(/notify\(\)/)
    expect(stickyPath).toMatch(/forceRender\(/)
    expect(stickyPath).not.toMatch(/scrollTop/)
    expect(stickyPath).not.toMatch(/scheduleRenderFrom/)
  })
})

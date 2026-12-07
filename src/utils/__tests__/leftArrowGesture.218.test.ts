/**
 * densable 2.1.218 #4 — idp/sdp left-arrow editing-quiet confirm.
 */
import { describe, expect, test } from 'bun:test'
import {
  applyLeftArrowGestureDecision,
  createLeftArrowGestureState,
  decideLeftArrowEmptyGesture,
  LEFT_ARROW_ABSORB_MS,
  LEFT_ARROW_ARM_WINDOW_MS,
  LEFT_ARROW_EDITING_QUIET_MS,
  noteLeftArrowInputEmptied,
} from '../leftArrowGesture.js'

describe('densable 2.1.218 #4 leftArrowGesture (idp/sdp)', () => {
  test('odp initial state is zeros', () => {
    expect(createLeftArrowGestureState()).toMatchObject({
      lastQualifiedLeftPressMs: 0,
      attachConfirmArmedAtMs: 0,
      absorbAnchorMs: 0,
      absorbLogged: false,
    })
  })

  test('reject when not solo keypress', () => {
    const s = createLeftArrowGestureState()
    expect(decideLeftArrowEmptyGesture(s, 1000, false, true)).toBe('reject')
  })

  test('guard off → fire', () => {
    const s = createLeftArrowGestureState()
    noteLeftArrowInputEmptied(s, 900)
    expect(decideLeftArrowEmptyGesture(s, 1000, true, false)).toBe('fire')
  })

  test('no recent empty → fire (no always-on double-press)', () => {
    const s = createLeftArrowGestureState()
    expect(decideLeftArrowEmptyGesture(s, 5000, true, true)).toBe('fire')
  })

  test('recent empty-after-edit fires immediately on first press (2.1.337 #399)', () => {
    const s = createLeftArrowGestureState()
    noteLeftArrowInputEmptied(s, 1000)
    expect(
      decideLeftArrowEmptyGesture(
        s,
        1000 + LEFT_ARROW_EDITING_QUIET_MS - 1,
        true,
        true,
      ),
    ).toBe('fire')
    expect(
      decideLeftArrowEmptyGesture(
        s,
        1000 + LEFT_ARROW_EDITING_QUIET_MS,
        true,
        true,
      ),
    ).toBe('fire')
  })

  test('post-fire absorb window rejects quick repeat and fires after LEFT_ARROW_ABSORB_MS', () => {
    const s = createLeftArrowGestureState()
    noteLeftArrowInputEmptied(s, 1000)
    const t1 = 1100
    expect(decideLeftArrowEmptyGesture(s, t1, true, true)).toBe('fire')
    applyLeftArrowGestureDecision(s, 'fire', t1)
    expect(decideLeftArrowEmptyGesture(s, t1 + 50, true, true)).toBe('absorb')
    const t2 = t1 + LEFT_ARROW_ABSORB_MS + 1
    expect(decideLeftArrowEmptyGesture(s, t2, true, true)).toBe('fire')
    applyLeftArrowGestureDecision(s, 'fire', t2)
    expect(s.attachConfirmArmedAtMs).toBe(0)
    expect(s.lastQualifiedLeftPressMs).toBe(t2)
  })

  test('arm window expiry still fires cleanly (2.1.337 #399)', () => {
    const s = createLeftArrowGestureState()
    noteLeftArrowInputEmptied(s, 1000)
    const t = 1100 + LEFT_ARROW_ARM_WINDOW_MS + 1
    expect(decideLeftArrowEmptyGesture(s, t, true, true)).toBe('fire')
  })

  test('attach-quiet arm / fire / absorb', () => {
    const s = createLeftArrowGestureState()
    expect(decideLeftArrowEmptyGesture(s, 1000, true, true, true)).toBe(
      'attach-arm',
    )
    applyLeftArrowGestureDecision(s, 'attach-arm', 1000)
    // too soon after arm → attach-absorb
    expect(decideLeftArrowEmptyGesture(s, 1000 + 50, true, true, true)).toBe(
      'attach-absorb',
    )
    // past _3y → fire
    expect(decideLeftArrowEmptyGesture(s, 1000 + 200, true, true, true)).toBe(
      'fire',
    )
  })
})

import { describe, expect, test } from 'bun:test'
import {
  applyLeftArrowGestureDecision,
  createLeftArrowGestureState,
  decideLeftArrowEmptyGesture,
  LEFT_ARROW_ABSORB_MS,
  LEFT_ARROW_REPEAT_ABSORB_MS,
  noteLeftArrowInputEmptied,
} from '../leftArrowGesture.js'

describe('2.1.290 #151 leftArrowGesture (vto / kto 150ms repeat absorb)', () => {
  test('createLeftArrowGestureState initializes 337 fields', () => {
    expect(createLeftArrowGestureState()).toEqual({
      absorbAnchorMs: 0,
      lastQualifiedLeftPressMs: 0,
      attachConfirmArmedAtMs: 0,
      absorbLogged: false,
    })
  })

  test('2.1.337 #399: first press after emptying fires immediately (no editing-quiet arm), attach-arm still absorbs repeats', () => {
    expect(LEFT_ARROW_REPEAT_ABSORB_MS).toBe(150)
    expect(LEFT_ARROW_ABSORB_MS).toBe(1000)

    const s = createLeftArrowGestureState()
    noteLeftArrowInputEmptied(s, 1000)
    expect(decideLeftArrowEmptyGesture(s, 1100, true, true)).toBe('fire')
    applyLeftArrowGestureDecision(s, 'fire', 1100)
    expect(s.attachConfirmArmedAtMs).toBe(0)
    expect(s.lastQualifiedLeftPressMs).toBe(1100)

    // Attach-quiet arm still uses 150ms repeat absorb before firing
    const s2 = createLeftArrowGestureState()
    expect(decideLeftArrowEmptyGesture(s2, 2000, true, true, true)).toBe(
      'attach-arm',
    )
    applyLeftArrowGestureDecision(s2, 'attach-arm', 2000)
    expect(decideLeftArrowEmptyGesture(s2, 2100, true, true, true)).toBe(
      'attach-absorb',
    )
    expect(decideLeftArrowEmptyGesture(s2, 2200, true, true, true)).toBe('fire')
  })

  test('after fire, press within 1000ms absorbAnchorMs absorbs', () => {
    const s = createLeftArrowGestureState()
    applyLeftArrowGestureDecision(s, 'fire', 5000)
    expect(decideLeftArrowEmptyGesture(s, 5500, true, true)).toBe('absorb')
    expect(decideLeftArrowEmptyGesture(s, 6000, true, true)).toBe('fire')
  })
})

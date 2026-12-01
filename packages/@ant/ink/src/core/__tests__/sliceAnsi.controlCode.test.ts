import { describe, expect, test } from 'bun:test'
import { tokenize } from '@alcalzone/ansi-tokenize'
import sliceAnsi from '../utils/sliceAnsi.js'

describe('[M5] sliceAnsi handles ControlCode tokens and control characters without emitting "undefined"', () => {
  test('emits token.code for non-link OSC ControlCode tokens instead of "undefined"', () => {
    const oscTitle = '\x1b]0;Window Title\x07'
    const oscPrompt = '\x1b]133;A\x07'
    const oscNotify = '\x1b]9;done\x1b\\'

    // Confirm @alcalzone/ansi-tokenize produces type === 'control' for these sequences
    expect(tokenize(oscTitle)[0]?.type).toBe('control')
    expect(tokenize(oscPrompt)[0]?.type).toBe('control')
    expect(tokenize(oscNotify)[0]?.type).toBe('control')

    const leading = sliceAnsi(`${oscTitle}hello world`, 0, 5)
    expect(leading).not.toContain('undefined')
    expect(leading).toBe(`${oscTitle}hello`)

    const middle = sliceAnsi(`ab${oscPrompt}cd`, 0, 4)
    expect(middle).not.toContain('undefined')
    expect(middle).toBe(`ab${oscPrompt}cd`)

    const afterEnd = sliceAnsi(`hello${oscNotify}world`, 0, 5)
    expect(afterEnd).not.toContain('undefined')
    expect(afterEnd).toBe('hello')

    const midSlice = sliceAnsi(`ab${oscTitle}cd`, 2, 4)
    expect(midSlice).not.toContain('undefined')
    expect(midSlice).toBe('cd')
  })

  test('handles C0 control characters (\\n, \\t, \\r, \\x07) without emitting "undefined"', () => {
    const samples = ['a\nb', 'a\tb', 'a\rb', 'a\x07b', '\nhello\t\r\x07world']
    for (const s of samples) {
      const sliced = sliceAnsi(s, 0, 10)
      expect(sliced).not.toContain('undefined')
    }
    expect(sliceAnsi('a\nb', 0, 2)).toBe('a\nb')
    expect(sliceAnsi('a\rb', 0, 2)).toBe('a\rb')
    expect(sliceAnsi('a\x07b', 0, 2)).toBe('a\x07b')
  })
})

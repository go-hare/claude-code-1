import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatTurnDoneAt } from '../../../utils/timeFormat.js'

function withEnUsLocale(fn: () => void): void {
  const saved = {
    LC_ALL: process.env.LC_ALL,
    LC_TIME: process.env.LC_TIME,
    LANG: process.env.LANG,
  }
  delete process.env.LC_ALL
  delete process.env.LC_TIME
  process.env.LANG = 'en_US.UTF-8'
  try {
    fn()
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

describe('turn duration done clock densable 2.1.246 (#3)', () => {
  test('TurnDurationMessage appends done-at clock from kVe', () => {
    const src = readFileSync(
      join(import.meta.dir, '../SystemTextMessage.tsx'),
      'utf8',
    )
    expect(src).toContain('formatTurnDoneAt')
    expect(src).toContain('\\u00B7 done')
    expect(src).not.toContain('formatResetTime')
  })

  test('kVe today clock follows locale (en-US → `6:05 PM`)', () => {
    withEnUsLocale(() => {
      const at = new Date('2026-09-05T18:05:00')
      const formatted = formatTurnDoneAt(at, at)
      const expected = new Intl.DateTimeFormat('en-US', {
        hour: 'numeric',
        minute: '2-digit',
      }).format(at)
      expect(formatted).toBe(expected)
      expect(formatted).toMatch(/^6:05[\s\u202f]PM$/)
    })
  })

  test('kVe prefixes weekday within a week and date when older', () => {
    withEnUsLocale(() => {
      const at = new Date('2026-09-05T18:05:00')
      const weekFormatted = formatTurnDoneAt(
        at,
        new Date('2026-09-07T09:00:00'),
      )
      const expectedWeek = new Intl.DateTimeFormat('en-US', {
        weekday: 'long',
        hour: 'numeric',
        minute: '2-digit',
      }).format(at)
      expect(weekFormatted).toBe(expectedWeek)
      expect(weekFormatted).toMatch(/^Saturday(?:,| at)? 6:05[\s\u202f]PM$/)

      // CLDR/ICU versions vary on the en-US date+time separator (", " vs " at ")
      // and narrow no-break space (U+202F) before AM/PM.
      const olderFormatted = formatTurnDoneAt(
        at,
        new Date('2026-09-20T09:00:00'),
      )
      const expectedOlder = new Intl.DateTimeFormat('en-US', {
        weekday: 'long',
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      }).format(at)
      expect(olderFormatted).toBe(expectedOlder)
      expect(olderFormatted).toMatch(
        /^Saturday, Sep 5(?:, | at )6:05[\s\u202f]PM$/,
      )
    })
  })

  test('away_summary paints recap: prefix', () => {
    const src = readFileSync(
      join(import.meta.dir, '../SystemTextMessage.tsx'),
      'utf8',
    )
    expect(src).toContain('recap:')
    expect(src).toContain('REFERENCE_MARK')
    expect(src).toContain("subtype === 'away_summary'")
  })

  test('turn_duration paints Waiting for N background agent to finish', () => {
    const src = readFileSync(
      join(import.meta.dir, '../SystemTextMessage.tsx'),
      'utf8',
    )
    expect(src).toContain('Waiting for')
    expect(src).toContain(
      "background ${pendingAgents === 1 ? 'agent' : 'agents'}",
    )
    expect(src).not.toContain('still running')
  })
})

/**
 * densable oXg — Esc/dismiss does not persist hasAcknowledgedCostThreshold.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { costThresholdSpec } from '../../dialog/specs/jsuKinds.js'

describe('cost threshold Esc vs ack (densable oXg)', () => {
  test('Wxt default is cancelled', () => {
    expect(costThresholdSpec.default).toBe('cancelled')
  })

  test('REPL opens via oXg / requestDialog, not focused haveShownCostDialog', () => {
    const repl = readFileSync(
      join(import.meta.dir, '../../screens/REPL.tsx'),
      'utf8',
    )
    const startupNotices = readFileSync(
      join(import.meta.dir, '../../screens/repl/useReplStartupAndNotices.ts'),
      'utf8',
    )
    for (const src of [repl, startupNotices]) {
      expect(src).not.toContain('haveShownCostDialog')
      expect(src).not.toContain('setShowCostDialog')
      expect(src).not.toContain("focusedInputDialog === 'cost'")
    }
    expect(startupNotices).toContain('costThresholdReachedLoggedRef')
    expect(startupNotices).toContain('openCostThresholdIfNeeded')
    expect(startupNotices).toContain('COST_THRESHOLD_KIND')
    expect(startupNotices).toContain('tengu_cost_threshold_reached')
    expect(startupNotices).toContain('hasAcknowledgedCostThreshold')
    const analytics = startupNotices.indexOf('tengu_cost_threshold_reached')
    const billing = startupNotices.indexOf(
      'hasConsoleBillingAccess()',
      analytics,
    )
    expect(billing).toBeGreaterThan(analytics)
  })

  test('NMs renderer answers cancelled on Esc', () => {
    const src = readFileSync(
      join(import.meta.dir, '../../dialog/jsuRenderers.tsx'),
      'utf8',
    )
    expect(src).toContain("onDone={() => answer('acknowledged')}")
    expect(src).toContain("onCancel={() => answer('cancelled')}")
  })
})

/**
 * densable 2.1.289 B5t / POo / lcn billing-notice copy.
 */
import { describe, expect, test } from 'bun:test'

import {
  AUTO_MODE_CLASSIFIER_BILLING_DOCS_URL,
  autoModeClassifierBillingNoticeCopy,
  formatAutoModeClassifierBillingNotice,
} from '../autoModeServerFallbackNotice.js'

describe('autoModeClassifierBillingNoticeCopy (B5t — updated 2.1.339 #6)', () => {
  test('gateway host copy names the host, env guidance, and docs URL', () => {
    const copy = autoModeClassifierBillingNoticeCopy({
      gatewayHost: '204.44.121.220:8413',
    })
    expect(copy.title).toBe(
      'Auto mode switched to its built-in safety check for this session',
    )
    expect(copy.paragraphs[0]).toContain('204.44.121.220:8413')
    expect(copy.paragraphs[0]).toContain(
      "set CLAUDE_CODE_AUTO_MODE_SERVER to 1 in your user settings' env",
    )
    expect(copy.paragraphs[1]).toContain(
      "Auto mode's built-in safety check ends soon.",
    )
    expect(copy.paragraphs[2]).toContain(AUTO_MODE_CLASSIFIER_BILLING_DOCS_URL)
  })

  test('no-host copy is the direct-Anthropic variant', () => {
    const copy = autoModeClassifierBillingNoticeCopy({})
    expect(copy.paragraphs[0]).toContain(
      "set CLAUDE_CODE_AUTO_MODE_SERVER to 1 in your user settings' env",
    )
    expect(copy.paragraphs[2]).toContain(AUTO_MODE_CLASSIFIER_BILLING_DOCS_URL)
  })
})

describe('formatAutoModeClassifierBillingNotice (POo)', () => {
  test('joins title and paragraphs with spaces', () => {
    const payload = { gatewayHost: '204.44.121.220:8413' }
    const formatted = formatAutoModeClassifierBillingNotice(payload)
    const { title, paragraphs } = autoModeClassifierBillingNoticeCopy(payload)
    expect(formatted).toBe([title, ...paragraphs].join(' '))
  })
})

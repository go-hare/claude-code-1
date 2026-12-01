import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test'
import * as realSettings from 'src/utils/settings/settings.js'
import * as realWorkflowDisableGate from 'src/utils/workflowDisableGate.js'
import {
  createSettingsMock,
  restoreSettingsMockWith,
  snapshotModuleExports,
} from '../../../../tests/mocks/settings.js'

import { analyticsMock } from '../../../../tests/mocks/analytics.js'
import {
  growthbookMock,
  pushGrowthbookFeatureGetter,
} from '../../../../tests/mocks/growthbook.js'
const settingsSnap = snapshotModuleExports(realSettings)
const workflowDisableGateSnap = snapshotModuleExports(realWorkflowDisableGate)

mock.module(
  'src/utils/settings/settings.js',
  createSettingsMock(settingsSnap, {
    getInitialSettings: () => ({}),
    getSettingsForSource: () => ({}),
    // Test stub: never write settings.json
    updateSettingsForSource:
      (() => ({})) as unknown as typeof realSettings.updateSettingsForSource,
  }),
)

mock.module('src/services/analytics/index.js', analyticsMock)

const realGrowthbook = await import('src/services/analytics/growthbook.js')
const growthbookSnap = snapshotModuleExports(realGrowthbook)
mock.module('src/services/analytics/growthbook.js', growthbookMock)
let popGrowthbook: (() => void) | undefined
beforeAll(() => {
  popGrowthbook = pushGrowthbookFeatureGetter(
    (_key, defaultValue) => defaultValue ?? {},
  )
})
afterAll(() => {
  popGrowthbook?.()
  mock.module('src/services/analytics/growthbook.js', () => ({
    ...growthbookSnap,
  }))
})

// FE on so ultracode is offerable for opus-4-7 (matches isUltracodeOfferable).
mock.module('src/utils/workflowDisableGate.js', () => ({
  ...workflowDisableGateSnap,
  isWorkflowsAvailable: () => true,
  isWorkflowFeatureEnabled: () => true,
}))

afterAll(() => {
  restoreSettingsMockWith(mock.module, settingsSnap)
  mock.module('src/utils/workflowDisableGate.js', () => ({
    ...workflowDisableGateSnap,
  }))
})

const { setUltracodeEffort, executeEffort } = await import('../effort.js')
const {
  isEffortLaunchPinned,
  resetEffortLaunchPinsForTests,
  unpinAllEffortLaunchPins,
} = await import('src/utils/model/effortCatalog.js')

describe('setUltracodeEffort densable 2.1.289 D/kAe behavior', () => {
  beforeEach(() => {
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL
    resetEffortLaunchPinsForTests()
  })

  test('non-interactive + launch pin → flag on, no value override, pin remains', () => {
    expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(true)
    const result = setUltracodeEffort('claude-opus-4-7', false)
    expect(result.effortUpdate).toEqual({ ultracode: true })
    expect(result.message).toContain('Ultracode on')
    expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(true)
  })

  test('interactive + launch pin → flag on, effort stays, pin remains untouched', () => {
    expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(true)
    const result = setUltracodeEffort('claude-opus-4-7', true, 'medium')
    expect(result.effortUpdate).toEqual({ ultracode: true })
    expect(result.message).toContain('Ultracode on')
    expect(result.message).toContain('Effort stays medium.')
    expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(true)
  })

  test('non-interactive after unpin → flag on without pin block', () => {
    unpinAllEffortLaunchPins()
    const result = setUltracodeEffort('claude-opus-4-7', false, 'high')
    expect(result.effortUpdate).toEqual({ ultracode: true })
  })

  test('executeEffort(ultracode) / ultracode off are orthogonal and omit value', () => {
    const on = executeEffort('ultracode', 'claude-opus-4-7', true, true, 'low')
    expect(on.effortUpdate).toEqual({ ultracode: true })
    const off = executeEffort(
      'ultracode off',
      'claude-opus-4-7',
      true,
      true,
      'low',
    )
    expect(off.effortUpdate).toEqual({ ultracode: false })
    expect(off.message).toContain('Ultracode off')
    expect(off.message).toContain('Effort stays low')
  })

  test('non-interactive /effort low + pin: 2.1.289 V — session-only apply, no unpin, honest message', () => {
    expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(true)
    const result = executeEffort('low', 'claude-opus-4-7', false)
    expect(result.message).toContain(
      'Set effort level to low (this session only)',
    )
    expect(result.message).not.toContain('Not applied')
    // densable 2.1.289: normal effort does not clear ultracode
    expect(result.effortUpdate).toEqual({ value: 'low' })
    expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(true)
  })

  test('interactive /effort low + pin: unpins and applies without clearing ultracode', () => {
    expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(true)
    const result = executeEffort('low', 'claude-opus-4-7', true)
    expect(result.effortUpdate).toEqual({ value: 'low' })
    expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(false)
  })

  test('non-interactive + pin + env: densable oLy reports env before pin', () => {
    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'high'
    expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(true)
    const result = executeEffort('low', 'claude-opus-4-7', false)
    expect(result.message).toContain('CLAUDE_CODE_EFFORT_LEVEL')
    expect(result.message).not.toContain('launch-effort pin')
    expect(result.effortUpdate).toEqual({ value: 'low' })
    expect(isEffortLaunchPinned('claude-opus-4-7')).toBe(true)
    delete process.env.CLAUDE_CODE_EFFORT_LEVEL
  })
})

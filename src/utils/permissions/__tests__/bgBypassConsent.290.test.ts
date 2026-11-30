import { afterAll, beforeEach, describe, expect, mock, test } from 'bun:test'
import * as realConcurrentSessions from 'src/utils/concurrentSessions.js'
import * as realConfig from 'src/utils/config.js'
import * as realSettings from 'src/utils/settings/settings.js'
import {
  createSettingsMock,
  restoreSettingsMockWith,
  snapshotModuleExports,
} from '../../../../tests/mocks/settings.js'

const concurrentSessionsSnap = snapshotModuleExports(realConcurrentSessions)
const configSnap = snapshotModuleExports(realConfig)
const settingsSnap = snapshotModuleExports(realSettings)

let mockIsBg = false
let mockPolicySkip = false
let mockUserSkip = false
let mockBypassAccepted = false

const concurrentSessionsMock = () => ({
  ...concurrentSessionsSnap,
  isBgSession: () => mockIsBg,
  isBgSessionWithoutTerminal: () => mockIsBg,
})
mock.module('src/utils/concurrentSessions.js', concurrentSessionsMock)
mock.module('src/utils/concurrentSessions.ts', concurrentSessionsMock)

const configMock = () => ({
  ...configSnap,
  getGlobalConfig: () => ({
    ...configSnap.getGlobalConfig(),
    bypassPermissionsModeAccepted: mockBypassAccepted,
  }),
})
mock.module('src/utils/config.js', configMock)
mock.module('src/utils/config.ts', configMock)

const settingsMock = createSettingsMock(settingsSnap, {
  canTrustAdminPolicyCascade: () => true,
  getPolicySettingsOrigin: () => null,
  getSettings_DEPRECATED: () => ({}),
  getSettingsFilePathForSource: () => undefined,
  getSettingsForSource: ((source: string) => {
    if (source === 'policySettings') {
      return mockPolicySkip ? { skipDangerousModePermissionPrompt: true } : null
    }
    if (source === 'userSettings') {
      return mockUserSkip ? { skipDangerousModePermissionPrompt: true } : null
    }
    return null
  }) as typeof realSettings.getSettingsForSource,
  getUseAutoModeDuringPlan: () => false,
  hasAutoModeOptIn: () => false,
})
mock.module('src/utils/settings/settings.js', settingsMock)
mock.module('src/utils/settings/settings.ts', settingsMock)

afterAll(() => {
  mock.module('src/utils/concurrentSessions.js', () => ({
    ...concurrentSessionsSnap,
  }))
  mock.module('src/utils/concurrentSessions.ts', () => ({
    ...concurrentSessionsSnap,
  }))
  mock.module('src/utils/config.js', () => ({ ...configSnap }))
  mock.module('src/utils/config.ts', () => ({ ...configSnap }))
  restoreSettingsMockWith(mock.module, settingsSnap)
})

const {
  BG_BYPASS_DOWNGRADED_NOTIFICATION,
  hasVouchedSkipDangerousModePermissionPrompt,
  isUnconsentedBgBypass,
} = await import('../permissionSetup.js')

describe('v2.1.290 #113 bypassPermissionsModeAccepted worker guard', () => {
  beforeEach(() => {
    mockIsBg = false
    mockPolicySkip = false
    mockUserSkip = false
    mockBypassAccepted = false
  })

  test('non-bg session never triggers unconsented bg bypass', () => {
    mockIsBg = false
    expect(isUnconsentedBgBypass('bypassPermissions')).toBe(false)
    expect(isUnconsentedBgBypass('default')).toBe(false)
  })

  test('bg session without user/policy skipDangerousModePermissionPrompt or bypassPermissionsModeAccepted is unconsented', () => {
    mockIsBg = true
    expect(hasVouchedSkipDangerousModePermissionPrompt()).toBe(false)
    expect(isUnconsentedBgBypass('bypassPermissions')).toBe(true)
    expect(isUnconsentedBgBypass('acceptEdits')).toBe(false)
    expect(BG_BYPASS_DOWNGRADED_NOTIFICATION).toContain(
      'Permission mode downgraded to default:',
    )
  })

  test('bg session with bypassPermissionsModeAccepted in global config is consented', () => {
    mockIsBg = true
    mockBypassAccepted = true
    expect(isUnconsentedBgBypass('bypassPermissions')).toBe(false)
  })

  test('bg session with userSettings or policySettings skipDangerousModePermissionPrompt is consented', () => {
    mockIsBg = true
    mockUserSkip = true
    expect(hasVouchedSkipDangerousModePermissionPrompt()).toBe(true)
    expect(isUnconsentedBgBypass('bypassPermissions')).toBe(false)

    mockUserSkip = false
    mockPolicySkip = true
    expect(hasVouchedSkipDangerousModePermissionPrompt()).toBe(true)
    expect(isUnconsentedBgBypass('bypassPermissions')).toBe(false)
  })
})

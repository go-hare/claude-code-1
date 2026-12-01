import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  getPrivacyLevel,
  isEssentialTrafficOnly,
  isTelemetryDisabled,
  getEssentialTrafficOnlyReason,
  getPrivacyDisableReason,
} from '../privacyLevel'

const PRIVACY_ENV_KEYS = [
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'DISABLE_TELEMETRY',
  'DO_NOT_TRACK',
] as const

const savedEnv = new Map<string, string | undefined>()

beforeEach(() => {
  savedEnv.clear()
  for (const key of PRIVACY_ENV_KEYS) {
    savedEnv.set(key, process.env[key])
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of PRIVACY_ENV_KEYS) {
    const prev = savedEnv.get(key)
    if (prev === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = prev
    }
  }
})

describe('getPrivacyLevel', () => {
  test("returns 'default' when no env vars set (densable Ivt)", () => {
    delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
    delete process.env.DISABLE_TELEMETRY
    delete process.env.DO_NOT_TRACK
    expect(getPrivacyLevel()).toBe('default')
  })

  test("returns 'no-telemetry' when DISABLE_TELEMETRY is the string 0", () => {
    delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
    process.env.DISABLE_TELEMETRY = '0'
    delete process.env.DO_NOT_TRACK
    expect(getPrivacyLevel()).toBe('no-telemetry')
  })

  test("returns 'essential-traffic' when CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set", () => {
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    delete process.env.DISABLE_TELEMETRY
    delete process.env.DO_NOT_TRACK
    expect(getPrivacyLevel()).toBe('essential-traffic')
  })

  test("returns 'no-telemetry' when DISABLE_TELEMETRY is set", () => {
    delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
    process.env.DISABLE_TELEMETRY = '1'
    delete process.env.DO_NOT_TRACK
    expect(getPrivacyLevel()).toBe('no-telemetry')
  })

  test("returns 'no-telemetry' when DO_NOT_TRACK is truthy", () => {
    delete process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
    delete process.env.DISABLE_TELEMETRY
    process.env.DO_NOT_TRACK = '1'
    expect(getPrivacyLevel()).toBe('no-telemetry')
  })

  test("'essential-traffic' takes priority over 'no-telemetry'", () => {
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    process.env.DISABLE_TELEMETRY = '1'
    process.env.DO_NOT_TRACK = '1'
    expect(getPrivacyLevel()).toBe('essential-traffic')
  })
})

describe('isEssentialTrafficOnly', () => {
  test("returns true for 'essential-traffic' level", () => {
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    expect(isEssentialTrafficOnly()).toBe(true)
  })

  test("returns false for 'default' level", () => {
    expect(isEssentialTrafficOnly()).toBe(false)
  })

  test("returns false for 'no-telemetry' level", () => {
    process.env.DISABLE_TELEMETRY = '1'
    expect(isEssentialTrafficOnly()).toBe(false)
  })
})

describe('isTelemetryDisabled', () => {
  test("returns true for 'no-telemetry' level", () => {
    process.env.DISABLE_TELEMETRY = '1'
    expect(isTelemetryDisabled()).toBe(true)
  })

  test("returns true for 'essential-traffic' level", () => {
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    expect(isTelemetryDisabled()).toBe(true)
  })

  test('returns false when no env is set (densable Ivt default)', () => {
    expect(isTelemetryDisabled()).toBe(false)
  })

  test('returns true when DISABLE_TELEMETRY is the string 0', () => {
    process.env.DISABLE_TELEMETRY = '0'
    expect(isTelemetryDisabled()).toBe(true)
  })
})

describe('getEssentialTrafficOnlyReason', () => {
  test('returns env var name when restricted', () => {
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    expect(getEssentialTrafficOnlyReason()).toBe(
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    )
  })

  test('returns null when unrestricted', () => {
    expect(getEssentialTrafficOnlyReason()).toBeNull()
  })
})

describe('getPrivacyDisableReason (densable IOo)', () => {
  test('returns CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC first', () => {
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
    process.env.DISABLE_TELEMETRY = '1'
    process.env.DO_NOT_TRACK = '1'
    expect(getPrivacyDisableReason()).toBe(
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    )
  })

  test('returns DISABLE_TELEMETRY when set', () => {
    process.env.DISABLE_TELEMETRY = '1'
    expect(getPrivacyDisableReason()).toBe('DISABLE_TELEMETRY')
  })

  test('returns DO_NOT_TRACK when that is the signal', () => {
    process.env.DO_NOT_TRACK = 'yes'
    expect(getPrivacyDisableReason()).toBe('DO_NOT_TRACK')
  })

  test('returns null when privacy env is unset (densable Wlr)', () => {
    expect(getPrivacyDisableReason()).toBeNull()
  })

  test('returns DISABLE_TELEMETRY when the value is 0', () => {
    process.env.DISABLE_TELEMETRY = '0'
    expect(getPrivacyDisableReason()).toBe('DISABLE_TELEMETRY')
  })
})

describe('isTelemetryDisabled DO_NOT_TRACK', () => {
  test('truthy DO_NOT_TRACK disables telemetry', () => {
    process.env.DO_NOT_TRACK = '1'
    expect(isTelemetryDisabled()).toBe(true)
  })

  test('falsy DO_NOT_TRACK does not disable telemetry alone', () => {
    process.env.DO_NOT_TRACK = '0'
    expect(isTelemetryDisabled()).toBe(false)
  })
})

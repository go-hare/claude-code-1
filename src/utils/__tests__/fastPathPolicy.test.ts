import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  ensureFastPathSettingsLoaded,
  loadFastPathPolicy,
  resetFastPathPolicyForTesting,
} from '../fastPathPolicy.js'

describe('fastPathPolicy (official a8_)', () => {
  let savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    savedEnv = { ...process.env }
    resetFastPathPolicyForTesting()
  })

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key]
      }
    }
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[key]
      } else if (process.env[key] !== value) {
        process.env[key] = value
      }
    }
    resetFastPathPolicyForTesting()
  })

  test('ensureFastPathSettingsLoaded is idempotent', async () => {
    await ensureFastPathSettingsLoaded()
    await ensureFastPathSettingsLoaded()
  })

  test('loadFastPathPolicy returns null when no policy helper', async () => {
    const err = await loadFastPathPolicy()
    expect(err).toBeNull()
  })
})

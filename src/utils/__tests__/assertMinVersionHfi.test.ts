import { afterEach, beforeEach, describe, mock, test } from 'bun:test'

let savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv = { ...process.env }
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
  mock.restore()
})

describe('assertMinVersion HFI densable', () => {
  test('shouldSkipHfiVersionCheck short-circuits assertMinVersion', async () => {
    process.env.NODE_ENV = 'production'
    process.env.CLAUDE_CODE_SKIP_HFI_VERSION_CHECK = '1'

    // Import after env so residual gate reads truthy skip.
    const { assertMinVersion } = await import('../autoUpdater.js')
    // Must not throw / exit — skip returns early before GrowthBook.
    await assertMinVersion()
  })
})

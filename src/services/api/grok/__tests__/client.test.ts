import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from 'bun:test'
import * as realProxy from 'src/utils/proxy.js'
import { snapshotModuleExports } from '../../../../../tests/mocks/settings.js'

const proxySnap = snapshotModuleExports(realProxy)

// Defensive: agent.test.ts can corrupt Bun's src/* path alias at runtime.
mock.module('src/utils/proxy.js', () => ({
  ...proxySnap,
  getProxyFetchOptions: () => ({}),
}))

afterAll(() => {
  mock.module('src/utils/proxy.js', () => ({ ...proxySnap }))
})

import { getGrokClient, clearGrokClientCache } from '../client.js'

describe('getGrokClient', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    clearGrokClientCache()
    process.env.GROK_API_KEY = 'test-key'
    delete process.env.GROK_BASE_URL
  })

  afterEach(() => {
    clearGrokClientCache()
    process.env = { ...originalEnv }
  })

  test('creates client with default base URL', () => {
    const client = getGrokClient()
    expect(client).toBeDefined()
    expect(client.baseURL).toBe('https://api.x.ai/v1')
  })

  test('uses GROK_BASE_URL when set', () => {
    process.env.GROK_BASE_URL = 'https://custom.grok.api/v1'
    clearGrokClientCache()
    const client = getGrokClient()
    expect(client.baseURL).toBe('https://custom.grok.api/v1')
  })

  test('returns cached client on second call', () => {
    const client1 = getGrokClient()
    const client2 = getGrokClient()
    expect(client1).toBe(client2)
  })

  test('clearGrokClientCache resets cache', () => {
    const client1 = getGrokClient()
    clearGrokClientCache()
    process.env.GROK_BASE_URL = 'https://other.api/v1'
    const client2 = getGrokClient()
    expect(client1).not.toBe(client2)
  })

  test('bypasses cached client when fetchOverride or maxRetries is passed', async () => {
    const overrideCalls: string[] = []
    const customFetch = (async (input: RequestInfo | URL) => {
      overrideCalls.push(String(input))
      return new Response(
        JSON.stringify({
          id: 'chatcmpl_grok_1',
          object: 'chat.completion',
          created: 1,
          model: 'grok-3',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const cached = getGrokClient()
    const withFetch = getGrokClient({ fetchOverride: customFetch })
    const withRetries = getGrokClient({ maxRetries: 2 })

    expect(withFetch).not.toBe(cached)
    expect(withRetries).not.toBe(cached)
    expect(withRetries.maxRetries).toBe(2)
    expect(getGrokClient()).toBe(cached)

    await withFetch.chat.completions.create({
      model: 'grok-3',
      messages: [{ role: 'user', content: 'ping' }],
    })
    expect(overrideCalls).toHaveLength(1)
  })
})

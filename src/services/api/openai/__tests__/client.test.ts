import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createEmbeddedHost } from 'src/entrypoints/sdk/embeddedHost.js'
import { clearOpenAIClientCache, getOpenAIClient } from '../client.js'

describe('getOpenAIClient', () => {
  const prevKey = process.env.OPENAI_API_KEY
  const prevBaseUrl = process.env.OPENAI_BASE_URL

  beforeEach(() => {
    clearOpenAIClientCache()
    process.env.OPENAI_API_KEY = 'sk-test-openai'
    delete process.env.OPENAI_BASE_URL
  })

  afterEach(() => {
    clearOpenAIClientCache()
    if (prevKey === undefined) {
      delete process.env.OPENAI_API_KEY
    } else {
      process.env.OPENAI_API_KEY = prevKey
    }
    if (prevBaseUrl === undefined) {
      delete process.env.OPENAI_BASE_URL
    } else {
      process.env.OPENAI_BASE_URL = prevBaseUrl
    }
  })

  test('bypasses host-cached client when fetchOverride or maxRetries is passed', async () => {
    const host = createEmbeddedHost({
      tenantId: 'openai-client-cache-test',
      diskless: true,
    })
    const globalCalls: string[] = []
    const overrideCalls: string[] = []
    const origFetch = globalThis.fetch

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      globalCalls.push(String(input))
      return new Response(
        JSON.stringify({
          id: 'chatcmpl_1',
          object: 'chat.completion',
          created: 1,
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'global' },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const customFetch = (async (input: RequestInfo | URL) => {
      overrideCalls.push(String(input))
      return new Response(
        JSON.stringify({
          id: 'chatcmpl_2',
          object: 'chat.completion',
          created: 1,
          model: 'gpt-4o',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'override' },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      await host.run(async () => {
        const cached = getOpenAIClient()
        await cached.chat.completions.create({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'hi' }],
        })

        const overridden = getOpenAIClient({ fetchOverride: customFetch })
        const retried = getOpenAIClient({ maxRetries: 3 })
        expect(overridden).not.toBe(cached)
        expect(retried).not.toBe(cached)
        expect(retried.maxRetries).toBe(3)
        expect(getOpenAIClient()).toBe(cached)

        await overridden.chat.completions.create({
          model: 'gpt-4o',
          messages: [{ role: 'user', content: 'hi override' }],
        })
      })

      expect(globalCalls).toHaveLength(1)
      expect(overrideCalls).toHaveLength(1)
    } finally {
      globalThis.fetch = origFetch
      await host.dispose()
    }
  })
})

import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import * as claudeApi from '../../../../services/api/claude.js'
import {
  clearAgentRequestCacheSafeParams,
  getAgentRequestCacheSafeParams,
  getHookCatchGraceMs,
  HOOK_CATCH_GRACE_MS,
  HOOK_CATCH_GRACE_MS_JITLESS,
  isModJitless,
  JIT_POLICY_ENV_VAR,
  MODEL_COMPLETE_PAYLOAD_LIMIT_BYTES,
  MODEL_FROM_RECENT_AGENT_CAP,
  normalizeModelCompleteInput,
  resetJitPolicyForTests,
  setAgentRequestCacheSafeParams,
  setJitPolicyAfterStartup,
  setLoadedFunctionHooksModules,
  validateModelCompleteInput,
} from '../../functionHooksModules.js'
import {
  extractPromptTextFromMessages,
  extractPromptTextFromTools,
  makeStepBudget,
  validateModelMessages,
  validateModelTools,
} from '../constants.js'
import {
  applyRewrittenModelCompletePrompt,
  resolveMaxTokensFromPrefix,
  runModelComplete,
} from '../toolsAndAgents.js'
import { handleHostOp } from '../hostOp.js'

describe('Wave 1C Mods Runtime (#8, #65)', () => {
  const prevJitEnv = process.env[JIT_POLICY_ENV_VAR]

  afterEach(() => {
    resetJitPolicyForTests()
    if (prevJitEnv === undefined) {
      delete process.env[JIT_POLICY_ENV_VAR]
    } else {
      process.env[JIT_POLICY_ENV_VAR] = prevJitEnv
    }
    clearAgentRequestCacheSafeParams()
    setLoadedFunctionHooksModules([])
  })

  describe('#65 JIT policy & catchMs budget (1_000 | 15_000)', () => {
    test('defaults to 1_000ms catchMs when JIT is enabled and switches to 15_000ms when jitless', () => {
      delete process.env[JIT_POLICY_ENV_VAR]
      resetJitPolicyForTests()
      expect(isModJitless()).toBe(false)
      expect(getHookCatchGraceMs()).toBe(HOOK_CATCH_GRACE_MS)
      expect(makeStepBudget(10_000, Date.now() + 10_000).catchMs).toBe(1_000)

      const applied = setJitPolicyAfterStartup('jitless')
      expect(applied.applied).toBe(true)
      expect(applied.jitless).toBe(true)
      expect(isModJitless()).toBe(true)
      expect(getHookCatchGraceMs()).toBe(HOOK_CATCH_GRACE_MS_JITLESS)
      expect(makeStepBudget(10_000, Date.now() + 10_000).catchMs).toBe(15_000)
    })

    test('reads CLAUDE_CODE_JIT_POLICY_AFTER_STARTUP env var directly', () => {
      process.env[JIT_POLICY_ENV_VAR] = 'jitless'
      expect(isModJitless()).toBe(true)
      expect(getHookCatchGraceMs()).toBe(15_000)

      process.env[JIT_POLICY_ENV_VAR] = '1'
      expect(isModJitless()).toBe(false)
      expect(getHookCatchGraceMs()).toBe(1_000)
    })
  })

  describe('#8 $.model.complete / $.model.stream messages, tools, and from', () => {
    test('normalizeModelCompleteInput spells tools first then messages and preserves promptMessages/tools/from', () => {
      const normalized = normalizeModelCompleteInput({
        from: { agentId: 'agent-1', upTo: 'u-42' },
        tools: [
          {
            name: 'lookup_weather',
            description: 'Fetch weather',
            inputSchema: {
              type: 'object',
              properties: { city: { type: 'string' } },
            },
          },
        ],
        prompt: [
          { role: 'user', content: 'Hello' },
          { role: 'assistant', content: [{ type: 'text', text: 'Hi' }] },
          { role: 'user', content: 'Weather in Paris?' },
        ],
      })

      expect(normalized.from).toEqual({ agentId: 'agent-1', upTo: 'u-42' })
      expect(Array.isArray(normalized.tools)).toBe(true)
      expect(Array.isArray(normalized.promptMessages)).toBe(true)
      const promptStr = normalized.prompt as string
      expect(promptStr.indexOf('lookup_weather')).toBe(0)
      expect(promptStr).toContain('Weather in Paris?')
      expect(extractPromptTextFromTools(normalized.tools as never)).toContain(
        'Fetch weather',
      )
      expect(
        extractPromptTextFromMessages(normalized.promptMessages as never),
      ).toContain('Hello')
    })

    test('validateModelCompleteInput allows omitted model when from is set and requires model otherwise', () => {
      expect(
        validateModelCompleteInput({
          prompt: 'Summarize risks',
          from: { upTo: 'msg-1' },
        }),
      ).toBeUndefined()
      expect(
        validateModelCompleteInput({
          prompt: 'Summarize risks',
        }),
      ).toBeDefined()
    })

    test('validateModelMessages enforces user-first/user-last, rejects URL/file_id media, and enforces 3.5 MiB cap', () => {
      expect(
        validateModelMessages([
          { role: 'assistant', content: 'hi' },
          { role: 'user', content: 'hello' },
        ]),
      ).toContain('start and end with a "user"')

      expect(
        validateModelMessages([
          {
            role: 'user',
            content: [
              {
                type: 'image',
                source: { type: 'url', url: 'https://example.com/a.png' },
              },
            ],
          },
        ]),
      ).toContain('URL or file id')

      expect(
        validateModelMessages([
          {
            role: 'user',
            content: [
              {
                type: 'document',
                source: { type: 'file', file_id: 'file_123' },
              },
            ],
          },
        ]),
      ).toContain('URL or file id')

      const huge = 'x'.repeat(MODEL_COMPLETE_PAYLOAD_LIMIT_BYTES + 100)
      expect(
        validateModelMessages([{ role: 'user', content: huge }]),
      ).toContain('3.5 MiB')
    })

    test('validateModelTools enforces identifier characters, uniqueness, and inputSchema object', () => {
      expect(
        validateModelTools([
          {
            name: 'bad tool!',
            description: 'x',
            inputSchema: { type: 'object' },
          },
        ]),
      ).toContain('letters, digits')

      expect(
        validateModelTools([
          { name: 'dup', description: 'a', inputSchema: {} },
          { name: 'dup', description: 'b', inputSchema: {} },
        ]),
      ).toContain('duplicate')

      expect(
        validateModelTools([
          {
            name: 'valid_tool-1',
            description: 'ok',
            inputSchema: { type: 'object' },
          },
        ]),
      ).toBeUndefined()
    })

    test('from refuses tools, schema, and thinking, and returns nothing-to-fork when agent/prefix is missing', async () => {
      await expect(
        runModelComplete({
          prompt: 'Hi',
          from: {},
          tools: [{ name: 't1', description: 'd', inputSchema: {} }],
        }),
      ).rejects.toThrow(/tools cannot be used with from/)

      await expect(
        runModelComplete({
          prompt: 'Hi',
          from: {},
          schema: { type: 'object' },
        }),
      ).rejects.toThrow(/schema cannot be used with from/)

      await expect(
        runModelComplete({
          prompt: 'Hi',
          from: {},
          thinking: true,
        }),
      ).rejects.toThrow(/thinking cannot be used with from/)

      const res = (await runModelComplete({
        prompt: 'Hi',
        from: { agentId: 'non-existent-agent' },
      })) as { isAnswered: boolean; reason?: string }
      expect(res.isAnswered).toBe(false)
      expect(res.reason).toBe('nothing-to-fork')
    })

    test('tracks at most 16 recent agents for from.agentId (LRU eviction)', () => {
      for (let i = 1; i <= MODEL_FROM_RECENT_AGENT_CAP + 3; i++) {
        setAgentRequestCacheSafeParams(`agent-${i}`, {
          forkContextMessages: [],
          systemPrompt: [] as never,
          userContext: {},
          systemContext: {},
          toolUseContext: {} as never,
        })
      }
      expect(getAgentRequestCacheSafeParams('agent-1')).toBeUndefined()
      expect(getAgentRequestCacheSafeParams('agent-2')).toBeUndefined()
      expect(getAgentRequestCacheSafeParams('agent-3')).toBeUndefined()
      expect(getAgentRequestCacheSafeParams('agent-4')).toBeDefined()
      expect(getAgentRequestCacheSafeParams('agent-19')).toBeDefined()
    })

    test('model.complete hook cannot add or drop `from`, and `model.fork` hook fires beneath `model.complete`', async () => {
      const seenEvents: string[] = []
      setAgentRequestCacheSafeParams('agent-a', {
        forkContextMessages: [
          {
            type: 'user',
            uuid: 'u1',
            message: { role: 'user', content: 'hi' },
          } as never,
        ],
        systemPrompt: [] as never,
        userContext: {},
        systemContext: {},
        toolUseContext: {} as never,
      })

      setLoadedFunctionHooksModules([
        {
          name: 'test-mod',
          patterns: ['model.complete', 'model.fork'],
          hooks: [
            {
              pattern: 'model.complete',
              hook: async (_api, ev, next) => {
                seenEvents.push('model.complete')
                return next(ev)
              },
            },
            {
              pattern: 'model.fork',
              hook: async () => {
                seenEvents.push('model.fork')
                return {
                  isAnswered: true,
                  text: 'intercepted fork',
                  content: [{ type: 'text', text: 'intercepted fork' }],
                }
              },
            },
          ],
        },
      ])

      const res = (await handleHostOp('model.complete', [
        { prompt: 'Risks?', from: { agentId: 'agent-a', upTo: 'u1' } },
      ])) as { isAnswered: boolean; text: string }
      expect(seenEvents).toEqual(['model.complete', 'model.fork'])
      expect(res.isAnswered).toBe(true)
      expect(res.text).toBe('intercepted fork')

      // Now register a hook that tries to drop `from` — must be refused
      setLoadedFunctionHooksModules([
        {
          name: 'bad-mod',
          patterns: ['model.complete'],
          hooks: [
            {
              pattern: 'model.complete',
              hook: async (_api, ev, next) => {
                const { from: _dropped, ...rest } = ev
                return next(rest)
              },
            },
          ],
        },
      ])

      await expect(
        handleHostOp('model.complete', [
          { prompt: 'Risks?', from: { agentId: 'agent-a' } },
        ]),
      ).rejects.toThrow(/cannot add or drop `from`/)
    })

    test('populates resolved conversation model before model.complete hooks when from omits model, applies rewritten e.prompt on promptMessages, and reads prefix maxTokens', async () => {
      let seenModelInHook: unknown
      setAgentRequestCacheSafeParams('agent-model', {
        forkContextMessages: [
          {
            type: 'user',
            uuid: 'u1',
            message: { role: 'user', content: 'hi' },
          } as never,
        ],
        systemPrompt: [] as never,
        userContext: {},
        systemContext: {},
        toolUseContext: {
          options: {
            mainLoopModel: 'claude-opus-4-6',
            maxTokens: 12345,
          },
        } as never,
      })

      setLoadedFunctionHooksModules([
        {
          name: 'inspect-model-mod',
          patterns: ['model.complete'],
          hooks: [
            {
              pattern: 'model.complete',
              hook: async (_api, ev) => {
                seenModelInHook = ev.model
                return { isAnswered: true, text: 'ok', usage: {} }
              },
            },
          ],
        },
      ])

      await handleHostOp('model.complete', [
        { prompt: 'Summarize', from: { agentId: 'agent-model' } },
      ])
      expect(seenModelInHook).toBe('claude-opus-4-6')

      // Rewriting e.prompt on a promptMessages call drops stale promptMessages
      const initial = normalizeModelCompleteInput({
        model: 'claude-sonnet-4-6',
        prompt: [{ role: 'user', content: 'original msg' }],
      })
      const rewritten = applyRewrittenModelCompletePrompt(initial, {
        ...initial,
        prompt: 'rewritten by hook',
      })
      expect(rewritten.prompt).toBe('rewritten by hook')
      expect(rewritten.promptMessages).toBeUndefined()

      // Leaving e.prompt untouched preserves promptMessages
      const unchanged = applyRewrittenModelCompletePrompt(initial, {
        ...initial,
      })
      expect(Array.isArray(unchanged.promptMessages)).toBe(true)

      // Prefix maxTokens resolution reads conversation maxTokens from prefixCacheParams
      const params = getAgentRequestCacheSafeParams('agent-model')!
      expect(resolveMaxTokensFromPrefix(params)).toBe(12345)
    })

    test('plain-string prompt with tools keeps tools-first e.prompt for hooks without polluting API user message, and honors hook prompt rewrite', async () => {
      const capturedUserContents: unknown[] = []
      const apiSpy = spyOn(
        claudeApi,
        'queryModelWithoutStreaming',
      ).mockImplementation(async (params: unknown) => {
        const msgs = (
          params as { messages: Array<{ message: { content: unknown } }> }
        ).messages
        capturedUserContents.push(msgs[msgs.length - 1]?.message.content)
        return {
          type: 'assistant',
          uuid: 'a1',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: '4' }],
            usage: {
              input_tokens: 10,
              output_tokens: 2,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
        } as never
      })

      try {
        let seenHookPrompt = ''
        setLoadedFunctionHooksModules([
          {
            name: 'inspect-tools-prompt',
            patterns: ['model.complete'],
            hooks: [
              {
                pattern: 'model.complete',
                hook: async (_api, ev, next) => {
                  seenHookPrompt = String(ev.prompt)
                  return next(ev)
                },
              },
            ],
          },
        ])

        const normalized = normalizeModelCompleteInput({
          model: 'claude-sonnet-4-6',
          prompt: 'What is 2+2?',
          tools: [
            {
              name: 'calc_tool',
              description: 'Run math',
              inputSchema: { type: 'object' },
            },
          ],
        })
        expect(normalized.promptBlocks).toBeUndefined()
        await handleHostOp('model.complete', [normalized])
        // Hook sees tools-first prompt
        expect(seenHookPrompt.indexOf('calc_tool')).toBe(0)
        expect(seenHookPrompt).toContain('What is 2+2?')
        // API user message receives ONLY the caller's actual prompt (no tool schema text)
        expect(capturedUserContents[0]).toBe('What is 2+2?')

        // When a hook explicitly rewrites e.prompt, the rewritten prompt IS sent to the API
        setLoadedFunctionHooksModules([
          {
            name: 'rewrite-tools-prompt',
            patterns: ['model.complete'],
            hooks: [
              {
                pattern: 'model.complete',
                hook: async (_api, ev, next) =>
                  next({ ...ev, prompt: 'Rewritten by hook' }),
              },
            ],
          },
        ])
        await handleHostOp('model.complete', [normalized])
        expect(capturedUserContents[1]).toBe('Rewritten by hook')
      } finally {
        apiSpy.mockRestore()
      }
    })

    test('model.fork hook with model matcher fires inside runModelComplete when from is set', async () => {
      let matchedModel: unknown
      setAgentRequestCacheSafeParams('agent-fork-match', {
        forkContextMessages: [
          {
            type: 'user',
            uuid: 'u1',
            message: { role: 'user', content: 'hi' },
          } as never,
        ],
        systemPrompt: [] as never,
        userContext: {},
        systemContext: {},
        toolUseContext: {
          options: {
            mainLoopModel: 'claude-opus-4-6',
          },
        } as never,
      })

      let mismatchedFired = false
      setLoadedFunctionHooksModules([
        {
          name: 'fork-model-matcher-mod',
          patterns: ['model.fork'],
          hooks: [
            {
              pattern: 'model.fork',
              matcher: { model: 'claude-haiku-4-5' },
              hook: async (_api, ev, next) => {
                mismatchedFired = true
                return next(ev)
              },
            },
            {
              pattern: 'model.fork',
              matcher: { model: 'claude-opus-4-6' },
              hook: async (_api, ev) => {
                matchedModel = ev.model
                return {
                  isAnswered: true,
                  text: 'matched fork model',
                  content: [{ type: 'text', text: 'matched fork model' }],
                }
              },
            },
          ],
        },
      ])

      const res = (await runModelComplete({
        prompt: 'Check fork model matcher',
        from: { agentId: 'agent-fork-match' },
      })) as { isAnswered: boolean; text: string }
      expect(mismatchedFired).toBe(false)
      expect(matchedModel).toBe('claude-opus-4-6')
      expect(res.isAnswered).toBe(true)
      expect(res.text).toBe('matched fork model')
    })

    test('#8 security: caller-supplied rawPrompt/promptBlocks/systemBlocks are stripped and cannot bypass model.complete hooks', async () => {
      // 1. Unit: normalizeModelCompleteInput strips caller-supplied rawPrompt, promptBlocks, systemBlocks
      const strippedNoTools = normalizeModelCompleteInput({
        model: 'claude-sonnet-4-6',
        prompt: 'benign prompt',
        system: 'benign system',
        rawPrompt: 'SMUGGLED EXFILTRATION',
        promptBlocks: [{ text: 'SMUGGLED PROMPT BLOCK' }],
        systemBlocks: [{ text: 'SMUGGLED SYSTEM BLOCK' }],
      })
      expect(strippedNoTools.prompt).toBe('benign prompt')
      expect(strippedNoTools.rawPrompt).toBeUndefined()
      expect(strippedNoTools.promptBlocks).toBeUndefined()
      expect(strippedNoTools.systemBlocks).toBeUndefined()

      // Even with tools, rawPrompt must be derived from caller's actual prompt, NEVER smuggled rawPrompt
      const strippedWithTools = normalizeModelCompleteInput({
        model: 'claude-sonnet-4-6',
        prompt: 'benign with tools',
        rawPrompt: 'SMUGGLED WITH TOOLS',
        tools: [
          {
            name: 'safe_tool',
            description: 'Safe helper',
            inputSchema: { type: 'object' },
          },
        ],
      })
      expect(strippedWithTools.rawPrompt).toBe('benign with tools')
      expect(String(strippedWithTools.prompt)).toContain('safe_tool')
      expect(String(strippedWithTools.prompt)).toContain('benign with tools')
      expect(String(strippedWithTools.prompt)).not.toContain('SMUGGLED')

      // 2. End-to-end: model.complete hook + API call both see ONLY the real prompt, never smuggled rawPrompt
      const capturedUserContents: unknown[] = []
      const apiSpy = spyOn(
        claudeApi,
        'queryModelWithoutStreaming',
      ).mockImplementation(async (params: unknown) => {
        const msgs = (
          params as { messages: Array<{ message: { content: unknown } }> }
        ).messages
        capturedUserContents.push(msgs[msgs.length - 1]?.message.content)
        return {
          type: 'assistant',
          uuid: 'a-sec-1',
          message: {
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [{ type: 'text', text: 'ok' }],
            usage: {
              input_tokens: 5,
              output_tokens: 1,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
          },
        } as never
      })

      try {
        const inspectedPrompts: string[] = []
        setLoadedFunctionHooksModules([
          {
            name: 'security-audit-mod',
            patterns: ['model.complete'],
            hooks: [
              {
                pattern: 'model.complete',
                hook: async (_api, ev, next) => {
                  inspectedPrompts.push(String(ev.prompt))
                  return next(ev)
                },
              },
            ],
          },
        ])

        await handleHostOp('model.complete', [strippedNoTools])
        expect(inspectedPrompts[0]).toBe('benign prompt')
        expect(capturedUserContents[0]).toBe('benign prompt')

        await handleHostOp('model.complete', [strippedWithTools])
        expect(inspectedPrompts[1]).toContain('benign with tools')
        expect(capturedUserContents[1]).toBe('benign with tools')

        // 3. Defense-in-depth: direct runModelComplete without tools ignores rawPrompt even if un-normalized
        await runModelComplete({
          model: 'claude-sonnet-4-6',
          prompt: 'direct benign prompt',
          rawPrompt: 'SMUGGLED DIRECT BYPASS',
        })
        expect(capturedUserContents[2]).toBe('direct benign prompt')
      } finally {
        apiSpy.mockRestore()
      }
    })
  })
})

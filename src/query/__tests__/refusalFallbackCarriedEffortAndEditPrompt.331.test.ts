import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import {
  clearRefusalFallbackModelLatch,
  clearRefusalFallbackOccurred,
  getRefusalFallbackModelLatch,
  resetStateForTests,
  resetStickyBetas,
  setFlagSettingsInline,
  setMainLoopModelOverride,
  stickyRejectBeta,
} from 'src/bootstrap/state.js'
import { SERVER_SIDE_FALLBACK_BETA_HEADER } from 'src/constants/betas.js'
import { query } from 'src/query.js'
import { QueryEngine } from 'src/QueryEngine.js'
import {
  prepareAnthropicRequestContext,
  prepareNormalizedMessagesAndTools,
} from 'src/services/api/claude/requestPrep.js'
import { resolveCarriedEffortForModel } from 'src/services/api/claude/toolAndMediaHelpers.js'
import { EMPTY_USAGE } from 'src/services/api/logging.js'
import { FallbackTriggeredError } from 'src/services/api/withRetry.js'
import { type AppState, getDefaultAppState } from 'src/state/AppStateStore.js'
import type { ToolUseContext } from 'src/Tool.js'
import type { AssistantMessage, UserMessage } from 'src/types/message.js'
import { getAbortReasonMessage } from 'src/utils/abortController.js'
import { enableConfigs } from 'src/utils/config.js'
import { resolveAppliedEffort } from 'src/utils/effort.js'
import { createFileStateCacheWithSizeLimit } from 'src/utils/fileStateCache.js'
import {
  createAssistantMessage,
  createUserMessage,
} from 'src/utils/messages.js'
import { buildFallbackRequestEvent } from 'src/utils/refusalFallback.js'
import { createSessionHost } from 'src/utils/sessionHost.js'
import {
  createRootSession,
  runWithNewHostSession,
  runWithSession,
} from 'src/utils/sessionRoot.js'
import { settingsChangeDetector } from 'src/utils/settings/changeDetector.js'
import { asSystemPrompt } from 'src/utils/systemPromptType.js'

;(globalThis as unknown as { MACRO?: { VERSION: string } }).MACRO ??= {
  VERSION: '0.0.0-test',
}

function makeSession(id: string) {
  return createRootSession({
    host: createSessionHost(),
    id,
    project: {
      originalCwd: process.cwd(),
      projectRoot: process.cwd(),
      cwd: process.cwd(),
    },
  })
}

function makeToolUseContext(overrides?: Partial<ToolUseContext>): {
  ctx: ToolUseContext
  getState: () => AppState
} {
  let appState: AppState = getDefaultAppState()
  const ctx: ToolUseContext = {
    abortController: new AbortController(),
    options: {
      tools: [],
      commands: [],
      mcpClients: [],
      mcpResources: {},
      mainLoopModel: 'claude-opus-4-7',
      thinkingConfig: { type: 'disabled' },
      isNonInteractiveSession: true,
      debug: false,
      verbose: false,
      agentDefinitions: {
        activeAgents: [],
        allAgents: [],
        allowedAgentTypes: [],
      },
    },
    getAppState: () => appState,
    setAppState: (updater: (prev: AppState) => AppState) => {
      appState = updater(appState)
    },
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    setToolPermissionContext: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
    readFileState: createFileStateCacheWithSizeLimit(32),
    ...overrides,
  } as unknown as ToolUseContext
  return { ctx, getState: () => appState }
}

afterEach(() => {
  resetStickyBetas()
  clearRefusalFallbackOccurred()
  clearRefusalFallbackModelLatch()
  resetStateForTests()
})

describe('E-H10 & A-M8: #36 carriedEffort production wiring and model-mutation ordering', () => {
  test('main-thread refusal fallback latches carriedEffort and preserves it even when fallback model has a different level in settings', async () => {
    await runWithSession(makeSession('eh10-main-carried'), async () => {
      const { ctx } = makeToolUseContext()
      ctx.setAppState(prev => ({
        ...prev,
        mainLoopModel: 'claude-opus-4-7',
        sessionEffort: { kind: 'level', value: 'high' },
      }))
      setMainLoopModelOverride('claude-opus-4-7')

      const modelsCalled: string[] = []
      const gen = query({
        messages: [createUserMessage({ content: 'hello' })],
        systemPrompt: asSystemPrompt(['You are Claude.']),
        userContext: {},
        systemContext: {},
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        toolUseContext: ctx,
        querySource: 'repl_main_thread',
        deps: {
          callModel: async function* (args) {
            modelsCalled.push(args.options.model)
            if (modelsCalled.length === 1) {
              yield {
                ...buildFallbackRequestEvent({
                  originalModel: 'claude-opus-4-7',
                  fallbackModel: 'claude-sonnet-4-6',
                  requestId: 'req_carried_main',
                  apiRefusalCategory: null,
                  silentArmAtTrigger: false,
                }),
                carriedEffort: 'high',
              } as unknown as AssistantMessage
              return
            }
            yield createAssistantMessage({ content: 'ok' })
          },
          autocompact: async () => ({ wasCompacted: false }),
          microcompact: async msgs => ({ messages: msgs }),
          uuid: () => randomUUID(),
        },
      })

      for await (const _ev of gen) {
        // drain
      }

      expect(modelsCalled).toEqual(['claude-opus-4-7', 'claude-sonnet-4-6'])
      const latch = getRefusalFallbackModelLatch()
      expect(latch?.fallbackModel).toBe('claude-sonnet-4-6')
      expect(latch?.carriedEffort).toBe('high')

      // Verify requestPrep preserves carriedEffort ('high') even when the
      // fallback model's saved settings effortValue is 'low'.
      const messages = [createUserMessage({ content: 'next turn' })]
      const opts = {
        model: 'claude-sonnet-4-6',
        effortValue: 'low' as const,
        querySource: 'repl_main_thread' as const,
        isNonInteractiveSession: true,
        hasAppendSystemPrompt: false,
        agents: [],
        mcpTools: [],
        getToolPermissionContext: async () =>
          getDefaultAppState().toolPermissionContext,
      }
      const prepared = await prepareNormalizedMessagesAndTools(
        messages,
        [],
        opts,
      )
      const anthropicCtx = prepareAnthropicRequestContext({
        messages,
        systemPrompt: asSystemPrompt(['You are Claude.']),
        tools: [],
        options: opts,
        prepared,
      })
      expect(anthropicCtx.effort).toBe('high')
    })
  })

  test('chained subagent refusal fallback (A -> B -> C) preserves carriedEffort across hops without post-mutation currentModel bug', async () => {
    await runWithSession(makeSession('eh10-subagent-chain'), async () => {
      const { ctx } = makeToolUseContext({
        agentId: 'sub-chain-1' as ToolUseContext['agentId'],
      })
      ctx.setAppState(prev => ({
        ...prev,
        mainLoopModel: 'claude-opus-4-7',
        sessionEffort: { kind: 'level', value: 'high' },
      }))

      const calls: Array<{ model: string; refusalFallbackEffort?: string }> = []
      const gen = query({
        messages: [createUserMessage({ content: 'chained task' })],
        systemPrompt: asSystemPrompt(['You are a subagent.']),
        userContext: {},
        systemContext: {},
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        toolUseContext: ctx,
        querySource: 'agent:worker',
        deps: {
          callModel: async function* (args) {
            calls.push({
              model: args.options.model,
              refusalFallbackEffort: args.options.refusalFallbackEffort,
            })
            if (calls.length === 1) {
              // Hop 1: explicit carriedEffort on FallbackTriggeredError
              throw new FallbackTriggeredError(
                'claude-opus-4-7',
                'claude-sonnet-4-6',
                'refusal',
                undefined,
                'high',
              )
            }
            if (calls.length === 2) {
              // Hop 2: NO carriedEffort on error — must read loopState.refusalFallbackEffort
              // using previousModel ('claude-sonnet-4-6'), NOT post-mutation currentModel ('claude-haiku-4-5')!
              throw new FallbackTriggeredError(
                'claude-sonnet-4-6',
                'claude-haiku-4-5',
                'refusal',
              )
            }
            yield createAssistantMessage({ content: 'done on third model' })
          },
          autocompact: async () => ({ wasCompacted: false }),
          microcompact: async msgs => ({ messages: msgs }),
          uuid: () => randomUUID(),
        },
      })

      for await (const _ev of gen) {
        // drain
      }

      expect(calls).toEqual([
        { model: 'claude-opus-4-7', refusalFallbackEffort: undefined },
        { model: 'claude-sonnet-4-6', refusalFallbackEffort: 'high' },
        { model: 'claude-haiku-4-5', refusalFallbackEffort: 'high' },
      ])
      // Subagent must NOT mutate main session refusal latch
      expect(getRefusalFallbackModelLatch()).toBeUndefined()
    })
  })

  test('planRefusalFallbackArm wires alreadyUsed, stickyRejectedServerLane, and inCascadeEpisode instead of hardcoding false', async () => {
    await runWithSession(makeSession('eh10-arm-flags'), async () => {
      const prevFlag = process.env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK
      delete process.env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK
      try {
        // 1. Sticky-rejected server lane prevents serverRefusalFallback arming
        stickyRejectBeta(SERVER_SIDE_FALLBACK_BETA_HEADER)
        const { ctx: ctx1 } = makeToolUseContext()
        const captured1: Array<{
          refusalFallbackModel?: string
          serverRefusalFallback?: unknown
        }> = []
        const gen1 = query({
          messages: [createUserMessage({ content: 'test sticky' })],
          systemPrompt: asSystemPrompt(['You are Claude.']),
          userContext: {},
          systemContext: {},
          canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
          toolUseContext: ctx1,
          fallbackModel: 'claude-sonnet-4-6',
          querySource: 'repl_main_thread',
          deps: {
            callModel: async function* (args) {
              captured1.push({
                refusalFallbackModel: args.options.refusalFallbackModel,
                serverRefusalFallback: args.options.serverRefusalFallback,
              })
              yield createAssistantMessage({ content: 'ok' })
            },
            autocompact: async () => ({ wasCompacted: false }),
            microcompact: async msgs => ({ messages: msgs }),
            uuid: () => randomUUID(),
          },
        })
        for await (const _ev of gen1) {
          // drain
        }
        expect(captured1[0]?.serverRefusalFallback).toBeUndefined()

        // 2. After a refusal fallback already occurred (alreadyUsed = true), retry does NOT re-arm refusalFallbackModel
        resetStickyBetas()
        const { ctx: ctx2 } = makeToolUseContext()
        const captured2: Array<{
          model: string
          refusalFallbackModel?: string
          serverRefusalFallback?: unknown
        }> = []
        const gen2 = query({
          messages: [createUserMessage({ content: 'test alreadyUsed' })],
          systemPrompt: asSystemPrompt(['You are Claude.']),
          userContext: {},
          systemContext: {},
          canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
          toolUseContext: ctx2,
          fallbackModel: 'claude-sonnet-4-6',
          querySource: 'repl_main_thread',
          deps: {
            callModel: async function* (args) {
              captured2.push({
                model: args.options.model,
                refusalFallbackModel: args.options.refusalFallbackModel,
                serverRefusalFallback: args.options.serverRefusalFallback,
              })
              if (captured2.length === 1) {
                throw new FallbackTriggeredError(
                  'claude-opus-4-7',
                  'claude-sonnet-4-6',
                  'refusal',
                )
              }
              yield createAssistantMessage({ content: 'ok' })
            },
            autocompact: async () => ({ wasCompacted: false }),
            microcompact: async msgs => ({ messages: msgs }),
            uuid: () => randomUUID(),
          },
        })
        for await (const _ev of gen2) {
          // drain
        }
        expect(captured2).toHaveLength(2)
        expect(captured2[1]?.refusalFallbackModel).toBeUndefined()
        expect(captured2[1]?.serverRefusalFallback).toBeUndefined()
      } finally {
        if (prevFlag !== undefined) {
          process.env.CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK = prevFlag
        }
      }
    })
  })
})

describe('A-M8: edit_prompt emits yieldMissingToolResultBlocks before clearing partial tool_use messages', () => {
  test('edit_prompt yields synthetic tool_result for dangling tool_use blocks before aborting', async () => {
    await runWithSession(makeSession('am8-edit-prompt-tools'), async () => {
      const { ctx } = makeToolUseContext({
        requestDialog: async () => 'edit_prompt',
      })
      setFlagSettingsInline({ switchModelsOnFlag: false })
      settingsChangeDetector.notifyChange('flagSettings')

      const gen = query({
        messages: [createUserMessage({ content: 'run tool then refuse' })],
        systemPrompt: asSystemPrompt(['You are Claude.']),
        userContext: {},
        systemContext: {},
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        toolUseContext: ctx,
        querySource: 'repl_main_thread',
        deps: {
          callModel: async function* (args) {
            yield {
              ...createAssistantMessage({ content: '' }),
              message: {
                id: `msg_${randomUUID()}`,
                type: 'message',
                role: 'assistant',
                model: args.options.model,
                content: [
                  {
                    type: 'tool_use',
                    id: 'toolu_dangling_edit_1',
                    name: 'Bash',
                    input: { command: 'echo hi' },
                  },
                ],
                stop_reason: null,
                stop_sequence: null,
                usage: EMPTY_USAGE,
              },
            } as unknown as AssistantMessage
            yield buildFallbackRequestEvent({
              originalModel: 'claude-opus-4-7',
              fallbackModel: 'claude-sonnet-4-6',
              requestId: 'req_am8_edit',
              apiRefusalCategory: 'cyber',
              silentArmAtTrigger: false,
            }) as unknown as AssistantMessage
          },
          autocompact: async () => ({ wasCompacted: false }),
          microcompact: async msgs => ({ messages: msgs }),
          uuid: () => randomUUID(),
        },
      })

      const yielded: unknown[] = []
      let terminal: unknown
      while (true) {
        const step = await gen.next()
        if (step.done) {
          terminal = step.value
          break
        }
        yielded.push(step.value)
      }

      expect(ctx.abortController.signal.aborted).toBe(true)
      expect(getAbortReasonMessage(ctx.abortController.signal.reason)).toBe(
        'refusal-fallback-edit',
      )
      expect(terminal).toMatchObject({ reason: 'aborted_streaming' })

      const syntheticToolResults = yielded.filter(ev => {
        if (!ev || typeof ev !== 'object') return false
        const msg = ev as UserMessage
        if (msg.type !== 'user' || !Array.isArray(msg.message?.content)) {
          return false
        }
        return msg.message.content.some(
          b =>
            typeof b === 'object' &&
            b !== null &&
            (b as { type?: string }).type === 'tool_result' &&
            (b as { tool_use_id?: string }).tool_use_id ===
              'toolu_dangling_edit_1',
        )
      })
      expect(syntheticToolResults).toHaveLength(1)
      // R5-M6: Declined edit_prompt MUST NOT emit a "Switched to ..." banner!
      const switchBanners = yielded.filter(ev => {
        if (!ev || typeof ev !== 'object') return false
        const content = (ev as { content?: unknown }).content
        return typeof content === 'string' && content.includes('Switched to ')
      })
      expect(switchBanners).toHaveLength(0)
    })
  })

  test('main-thread immediate refusal retry passes refusalFallbackEffort on options even when fallback_request omits carriedEffort', async () => {
    await runWithSession(makeSession('p15-main-loop-effort'), async () => {
      enableConfigs()
      const { ctx } = makeToolUseContext({
        options: {
          tools: [],
          commands: [],
          mcpClients: [],
          mcpResources: {},
          mainLoopModel: 'claude-fable-5-1',
          thinkingConfig: { type: 'disabled' },
          isNonInteractiveSession: true,
          debug: false,
          verbose: false,
          agentDefinitions: {
            activeAgents: [],
            allAgents: [],
            allowedAgentTypes: [],
          },
        },
      })

      const observed: Array<{
        model: string
        carriedEffort: string | null
        appliedEffort: unknown
      }> = []
      const gen = query({
        messages: [createUserMessage({ content: 'hello' })],
        systemPrompt: asSystemPrompt(['You are Claude.']),
        userContext: {},
        systemContext: {},
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        toolUseContext: ctx,
        querySource: 'repl_main_thread',
        deps: {
          callModel: async function* (args) {
            const carried = resolveCarriedEffortForModel(
              {
                loopEffort: args.options.refusalFallbackEffort,
                continuesMainConversation: false,
              },
              args.options.model,
            )
            observed.push({
              model: args.options.model,
              carriedEffort: carried,
              appliedEffort: resolveAppliedEffort(
                args.options.model,
                args.options.effortValue,
                { carriedEffort: carried },
              ),
            })
            if (args.options.model === 'claude-fable-5-1') {
              yield buildFallbackRequestEvent({
                originalModel: 'claude-fable-5-1',
                fallbackModel: 'claude-opus-5-5',
                requestId: 'req_p15',
                apiRefusalCategory: null,
                silentArmAtTrigger: true,
              }) as unknown as AssistantMessage
              return
            }
            yield createAssistantMessage({ content: 'answered on fallback' })
          },
          autocompact: async () => ({ wasCompacted: false }),
          microcompact: async msgs => ({ messages: msgs }),
          uuid: () => randomUUID(),
        },
      })

      for await (const _ev of gen) {
        // drain
      }

      expect(observed).toEqual([
        {
          model: 'claude-fable-5-1',
          carriedEffort: null,
          appliedEffort: 'high',
        },
        {
          model: 'claude-opus-5-5',
          carriedEffort: 'high',
          appliedEffort: 'high',
        },
      ])
    })
  })

  test('QueryEngine Turn 2+ honors refusal fallback latch over userSpecifiedModel and prior setModel until explicit setModel clears it', async () => {
    const prevApiKey = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-p14'
    enableConfigs()
    const cwd = process.cwd()
    let appState = getDefaultAppState()
    const seenModels: string[] = []

    const qe = runWithNewHostSession(
      { id: randomUUID(), cwd, originalCwd: cwd, projectRoot: cwd },
      () =>
        new QueryEngine({
          cwd,
          tools: [],
          commands: [],
          mcpClients: [],
          agents: [],
          userSpecifiedModel: 'claude-fable-5-2',
          fallbackModel: 'claude-opus-5-5',
          canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
          getAppState: () => appState,
          setAppState: updater => {
            appState = updater(appState)
          },
          readFileCache: createFileStateCacheWithSizeLimit(16),
          hostEngineLog: () => {},
          queryFn: params =>
            query({
              ...params,
              deps: {
                callModel: async function* (args) {
                  seenModels.push(args.options.model)
                  if (
                    seenModels.length === 1 &&
                    args.options.model === 'claude-fable-5-2'
                  ) {
                    throw new FallbackTriggeredError(
                      'claude-fable-5-2',
                      'claude-opus-5-5',
                      'refusal',
                    )
                  }
                  yield createAssistantMessage({
                    content: `reply from ${args.options.model}`,
                  })
                },
                autocompact: async () => ({ wasCompacted: false }),
                microcompact: async msgs => ({ messages: msgs }),
                uuid: () => randomUUID(),
              },
            }),
        }),
    )

    try {
      qe.setModel('claude-fable-5-2')
      for await (const _ of qe.submitMessage('turn 1 refuses')) {
        // drain
      }
      for await (const _ of qe.submitMessage('turn 2 stays on fallback')) {
        // drain
      }
      qe.setModel('claude-sonnet-4-6')
      for await (const _ of qe.submitMessage(
        'turn 3 switches after setModel',
      )) {
        // drain
      }
      expect(seenModels).toEqual([
        'claude-fable-5-2',
        'claude-opus-5-5',
        'claude-opus-5-5',
        'claude-sonnet-4-6',
      ])
    } finally {
      qe.close()
      if (prevApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY
      } else {
        process.env.ANTHROPIC_API_KEY = prevApiKey
      }
    }
  })

  test('R5-M6: cancelled refusal fallback dialog never yields a "Switched to ..." banner, while approved fallback yields it', async () => {
    // 1. Cancelled -> zero switch banners
    await runWithSession(makeSession('r5-m6-cancelled'), async () => {
      const { ctx } = makeToolUseContext({
        requestDialog: async () => 'cancelled',
      })
      setFlagSettingsInline({ switchModelsOnFlag: false })
      settingsChangeDetector.notifyChange('flagSettings')

      const yielded: unknown[] = []
      for await (const ev of query({
        messages: [createUserMessage({ content: 'trigger refusal' })],
        systemPrompt: asSystemPrompt(['You are Claude.']),
        userContext: {},
        systemContext: {},
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        toolUseContext: ctx,
        querySource: 'repl_main_thread',
        deps: {
          callModel: async function* () {
            yield buildFallbackRequestEvent({
              originalModel: 'claude-opus-4-7',
              fallbackModel: 'claude-sonnet-4-6',
              requestId: 'req_m6_cancel',
              apiRefusalCategory: 'cyber',
              silentArmAtTrigger: false,
            }) as unknown as AssistantMessage
          },
          autocompact: async () => ({ wasCompacted: false }),
          microcompact: async msgs => ({ messages: msgs }),
          uuid: () => randomUUID(),
        },
      })) {
        yielded.push(ev)
      }

      const banners = yielded.filter(ev => {
        if (!ev || typeof ev !== 'object') return false
        const content = (ev as { content?: unknown }).content
        return typeof content === 'string' && content.includes('Switched to ')
      })
      expect(banners).toHaveLength(0)
    })

    // 2. Approved (retry_fallback) -> yields the switch banner after approval
    await runWithSession(makeSession('r5-m6-approved'), async () => {
      const { ctx } = makeToolUseContext({
        requestDialog: async () => 'retry_fallback',
      })
      setFlagSettingsInline({ switchModelsOnFlag: false })
      settingsChangeDetector.notifyChange('flagSettings')

      let callCount = 0
      const yielded: unknown[] = []
      for await (const ev of query({
        messages: [createUserMessage({ content: 'trigger refusal approve' })],
        systemPrompt: asSystemPrompt(['You are Claude.']),
        userContext: {},
        systemContext: {},
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        toolUseContext: ctx,
        querySource: 'repl_main_thread',
        deps: {
          callModel: async function* () {
            callCount++
            if (callCount === 1) {
              yield buildFallbackRequestEvent({
                originalModel: 'claude-opus-4-7',
                fallbackModel: 'claude-sonnet-4-6',
                requestId: 'req_m6_ok',
                apiRefusalCategory: 'cyber',
                silentArmAtTrigger: false,
              }) as unknown as AssistantMessage
              return
            }
            yield createAssistantMessage({ content: 'fallback ok' })
          },
          autocompact: async () => ({ wasCompacted: false }),
          microcompact: async msgs => ({ messages: msgs }),
          uuid: () => randomUUID(),
        },
      })) {
        yielded.push(ev)
      }

      expect(callCount).toBe(2)
      const banners = yielded.filter(ev => {
        if (!ev || typeof ev !== 'object') return false
        const content = (ev as { content?: unknown }).content
        return typeof content === 'string' && content.includes('Switched to ')
      })
      expect(banners).toHaveLength(1)
    })
  })
})

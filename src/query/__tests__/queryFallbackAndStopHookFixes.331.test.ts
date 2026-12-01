/**
 * Regression tests for Query Loop & Refusal/Model Fallback fixes (E1, E2, E3, M6, server_tool_use):
 * - E1: Caller-handled refusal fallback handles 'edit_prompt' & 'cancelled' directly (never buried under FallbackTriggeredError)
 * - E2: Refusal latch/rebind gated on main-session (`!agentId`) AND `reason === 'refusal'`; model fallback updates `permissionLayers`
 * - E3: `yieldMissingToolResultBlocks` skips already-answered streaming tool_use_ids on fallback / stream errors
 * - M6: `/goal` deferral loop only removes `/goal`-owned Stop hooks on `skillRoot === undefined` matchers
 * - `streamEventProcessor`: `server_tool_use` accumulates `input_json_delta` cleanly with valid object `input` (zero string cast)
 */
import type { BetaRawMessageStreamEvent } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'node:crypto'
import {
  clearRefusalFallbackModelLatch,
  getMainLoopModelOverride,
  getRefusalFallbackModelLatch,
  getSessionId,
  setMainLoopModelOverride,
} from 'src/bootstrap/state.js'
import { markGoalStopHook } from 'src/commands/goal.js'
import { query } from 'src/query.js'
import { yieldMissingToolResultBlocks } from 'src/query/queryHelpers.js'
import { handleStopHooks } from 'src/query/stopHooks.js'
import {
  createInitialEnvelopeState,
  processStreamEvent,
} from 'src/services/api/claude/streamEventProcessor.js'
import type {
  ApiRequestAdaptationState,
  Options,
  PreparedAnthropicContext,
  PreparedMessagesAndTools,
  QueryModelRuntimeState,
  StreamAttemptLoopState,
} from 'src/services/api/claude/types.js'
import { EMPTY_USAGE } from 'src/services/api/logging.js'
import { FallbackTriggeredError } from 'src/services/api/withRetry.js'
import { type AppState, getDefaultAppState } from 'src/state/AppStateStore.js'
import type { Tool, ToolUseContext } from 'src/Tool.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from 'src/types/message.js'
import { getAbortReasonMessage } from 'src/utils/abortController.js'
import { createFileStateCacheWithSizeLimit } from 'src/utils/fileStateCache.js'
import {
  addSessionHook,
  getSessionHooks,
} from 'src/utils/hooks/sessionHooks.js'
import {
  createAssistantMessage,
  createUserMessage,
} from 'src/utils/messages.js'
import { buildFallbackRequestEvent } from 'src/utils/refusalFallback.js'
import { createSessionHost } from 'src/utils/sessionHost.js'
import { createRootSession, runWithSession } from 'src/utils/sessionRoot.js'
import { asSystemPrompt } from 'src/utils/systemPromptType.js'
import { z } from 'zod'

;(globalThis as unknown as { MACRO?: { VERSION: string } }).MACRO ??= {
  VERSION: '0.0.0-test',
}

function makeSession(id: string) {
  return createRootSession({
    host: createSessionHost(),
    id,
    project: {
      originalCwd: '/tmp/query-fallback-fixes-331',
      projectRoot: '/tmp/query-fallback-fixes-331',
      cwd: '/tmp/query-fallback-fixes-331',
    },
  })
}

function makeToolUseContext(overrides: Partial<ToolUseContext> = {}): {
  ctx: ToolUseContext
  getState: () => AppState
} {
  let appState = getDefaultAppState()
  const ctx = {
    abortController: new AbortController(),
    readFileState: createFileStateCacheWithSizeLimit(32),
    getAppState: () => appState,
    setAppState: (updater: (prev: AppState) => AppState) => {
      appState = updater(appState)
    },
    setToolPermissionContext: () => {},
    setInProgressToolUseIDs: () => {},
    setResponseLength: () => {},
    updateFileHistoryState: () => {},
    updateAttributionState: () => {},
    ...overrides,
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
      ...overrides.options,
    },
  } as unknown as ToolUseContext
  return { ctx, getState: () => appState }
}

function makeFastEchoTool(): Tool {
  return {
    name: 'FastEcho',
    inputSchema: z.object({ text: z.string() }),
    async description() {
      return 'fast echo'
    },
    async prompt() {
      return 'fast echo'
    },
    userFacingName() {
      return 'FastEcho'
    },
    isEnabled() {
      return true
    },
    isConcurrencySafe() {
      return true
    },
    isReadOnly() {
      return true
    },
    async checkPermissions(input: Record<string, unknown>) {
      return { behavior: 'allow', updatedInput: input }
    },
    async call(input: { text: string }) {
      return { data: `echo:${input.text}` }
    },
    mapToolResultToToolResultBlockParam(data: unknown, toolUseID: string) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: String(data),
      }
    },
  } as unknown as Tool
}

afterEach(() => {
  setMainLoopModelOverride(undefined)
  clearRefusalFallbackModelLatch()
})

describe('E1: caller-handled refusal fallback edit_prompt and cancelled handling', () => {
  test('edit_prompt choice aborts with refusal-fallback-edit, clears partial state, and does not switch to fallback model', async () => {
    await runWithSession(makeSession('e1-edit-prompt'), async () => {
      const modelsCalled: string[] = []
      const { ctx } = makeToolUseContext({
        requestDialog: async () => 'edit_prompt',
      })
      // Ensure switchModelsOnFlag does not auto-suppress dialog
      ctx.setAppState(prev => ({
        ...prev,
        settings: { ...prev.settings, switchModelsOnFlag: false },
      }))

      // Mock dialog flow by returning edit_prompt via requestDialog when settings.switchModelsOnFlag is false:
      // Note: getSwitchModelsOnFlag reads initialSettings; verify directly via preference or dialog!
      // Set preference? Better: use requestDialog + verify if switchModelsOnFlag defaults true -> wait:
      // Let's check: when switchModelsOnFlag is true, dialog is suppressed. So let's test BOTH via
      // requestDialog when switchModelsOnFlag is set to false via inline flag settings? Actually
      // getSwitchModelsOnFlag reads getInitialSettings(). Instead, let's check via askRefusalFallbackPreference
      // OR set flag settings inline! Wait: let's test the dialog flow with a custom flag settings override
      // OR check that when runRefusalFallbackDialogFlow returns edit_prompt, abort triggers!
      // Let's set flag settings inline for this isolated session host!
      const { setFlagSettingsInline } = await import('src/bootstrap/state.js')
      const { settingsChangeDetector } = await import(
        'src/utils/settings/changeDetector.js'
      )
      setFlagSettingsInline({ switchModelsOnFlag: false })
      settingsChangeDetector.notifyChange('flagSettings')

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
            yield createAssistantMessage({ content: 'partial refused text' })
            yield buildFallbackRequestEvent({
              originalModel: 'claude-opus-4-7',
              fallbackModel: 'claude-sonnet-4-6',
              requestId: 'req_e1_edit',
              apiRefusalCategory: null,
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

      expect(modelsCalled).toEqual(['claude-opus-4-7'])
      expect(ctx.abortController.signal.aborted).toBe(true)
      expect(getAbortReasonMessage(ctx.abortController.signal.reason)).toBe(
        'refusal-fallback-edit',
      )
      expect(terminal).toMatchObject({ reason: 'aborted_streaming' })
      expect(getRefusalFallbackModelLatch()).toBeUndefined()
    })
  })

  test('cancelled choice does not switch models, emits refusal_no_fallback + refusal error, and terminates with api_error', async () => {
    await runWithSession(makeSession('e1-cancelled'), async () => {
      const modelsCalled: string[] = []
      const { ctx } = makeToolUseContext({
        requestDialog: async () => 'cancelled',
      })
      const { setFlagSettingsInline } = await import('src/bootstrap/state.js')
      const { settingsChangeDetector } = await import(
        'src/utils/settings/changeDetector.js'
      )
      setFlagSettingsInline({ switchModelsOnFlag: false })
      settingsChangeDetector.notifyChange('flagSettings')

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
            yield buildFallbackRequestEvent({
              originalModel: 'claude-opus-4-7',
              fallbackModel: 'claude-sonnet-4-6',
              requestId: 'req_e1_cancel',
              apiRefusalCategory: null,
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

      expect(modelsCalled).toEqual(['claude-opus-4-7'])
      expect(ctx.abortController.signal.aborted).toBe(false)
      expect(
        yielded.some(
          ev =>
            ev &&
            typeof ev === 'object' &&
            (ev as { type?: string }).type === 'refusal_no_fallback',
        ),
      ).toBe(true)
      expect(
        yielded.some(
          ev =>
            ev &&
            typeof ev === 'object' &&
            (ev as { type?: string }).type === 'assistant' &&
            (ev as { isApiErrorMessage?: boolean }).isApiErrorMessage === true,
        ),
      ).toBe(true)
      expect(terminal).toMatchObject({ reason: 'api_error' })
      expect(getRefusalFallbackModelLatch()).toBeUndefined()
    })
  })
})

describe('E2: refusal latch scoping & permissionLayers model update across tool iterations', () => {
  test('subagent refusal fallback does not mutate main-session refusal latch, model override, or AppState', async () => {
    await runWithSession(makeSession('e2-subagent-refusal'), async () => {
      const { ctx, getState } = makeToolUseContext({
        agentId: 'subagent-123' as ToolUseContext['agentId'],
      })
      ctx.setAppState(prev => ({
        ...prev,
        mainLoopModel: 'claude-opus-4-7',
      }))
      setMainLoopModelOverride('claude-opus-4-7')

      const modelsCalled: string[] = []
      const gen = query({
        messages: [createUserMessage({ content: 'subagent task' })],
        systemPrompt: asSystemPrompt(['You are a subagent.']),
        userContext: {},
        systemContext: {},
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        toolUseContext: ctx,
        querySource: 'agent:worker',
        deps: {
          callModel: async function* (args) {
            modelsCalled.push(args.options.model)
            if (modelsCalled.length === 1) {
              throw new FallbackTriggeredError(
                'claude-opus-4-7',
                'claude-sonnet-4-6',
                'refusal',
              )
            }
            yield createAssistantMessage({ content: 'subagent done' })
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
      expect(getRefusalFallbackModelLatch()).toBeUndefined()
      expect(getMainLoopModelOverride()).toBe('claude-opus-4-7')
      expect(getState().mainLoopModel).toBe('claude-opus-4-7')
    })
  })

  test('main-session non-refusal (overloaded) fallback does not arm refusal latch or overwrite global model override', async () => {
    await runWithSession(makeSession('e2-main-overloaded'), async () => {
      const { ctx, getState } = makeToolUseContext()
      ctx.setAppState(prev => ({
        ...prev,
        mainLoopModel: 'claude-opus-4-7',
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
        fallbackModel: 'claude-sonnet-4-6',
        querySource: 'repl_main_thread',
        deps: {
          callModel: async function* (args) {
            modelsCalled.push(args.options.model)
            if (modelsCalled.length === 1) {
              throw new FallbackTriggeredError(
                'claude-opus-4-7',
                'claude-sonnet-4-6',
                'overloaded',
              )
            }
            yield createAssistantMessage({ content: 'recovered from 529' })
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
      expect(getRefusalFallbackModelLatch()).toBeUndefined()
      expect(getMainLoopModelOverride()).toBe('claude-opus-4-7')
      expect(getState().mainLoopModel).toBe('claude-opus-4-7')
    })
  })

  test('main-session refusal fallback DOES arm refusal latch and rebind AppState mainLoopModel', async () => {
    await runWithSession(makeSession('e2-main-refusal'), async () => {
      const { ctx, getState } = makeToolUseContext()
      ctx.setAppState(prev => ({
        ...prev,
        mainLoopModel: 'claude-opus-4-7',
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
              throw new FallbackTriggeredError(
                'claude-opus-4-7',
                'claude-sonnet-4-6',
                'refusal',
              )
            }
            yield createAssistantMessage({
              content: 'recovered via refusal fallback',
            })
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
      expect(getRefusalFallbackModelLatch()?.fallbackModel).toBe(
        'claude-sonnet-4-6',
      )
      expect(getMainLoopModelOverride()).toBe('claude-sonnet-4-6')
      expect(getState().mainLoopModel).toBe('claude-sonnet-4-6')
    })
  })

  test('model fallback updates permissionLayers so next tool iteration stays on fallback model instead of reverting', async () => {
    await runWithSession(makeSession('e2-layers-sticky'), async () => {
      const echoTool = makeFastEchoTool()
      const { ctx } = makeToolUseContext({
        permissionLayers: [{ kind: 'model', mainLoopModel: 'claude-opus-4-7' }],
        options: {
          tools: [echoTool],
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
      })

      const modelsCalled: string[] = []
      let callCount = 0
      const gen = query({
        messages: [createUserMessage({ content: 'use tool' })],
        systemPrompt: asSystemPrompt(['You are Claude.']),
        userContext: {},
        systemContext: {},
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        toolUseContext: ctx,
        fallbackModel: 'claude-sonnet-4-6',
        querySource: 'repl_main_thread',
        deps: {
          callModel: async function* (args) {
            callCount++
            modelsCalled.push(args.options.model)
            if (callCount === 1) {
              throw new FallbackTriggeredError(
                'claude-opus-4-7',
                'claude-sonnet-4-6',
                'overloaded',
              )
            }
            if (callCount === 2) {
              // Fallback model requests a tool call -> triggers iteration 2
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
                      id: 'toolu_e2_1',
                      name: 'FastEcho',
                      input: { text: 'ping' },
                    },
                  ],
                  stop_reason: 'tool_use',
                  stop_sequence: null,
                  usage: EMPTY_USAGE,
                },
              } as unknown as AssistantMessage
              return
            }
            yield createAssistantMessage({ content: 'final answer' })
          },
          autocompact: async () => ({ wasCompacted: false }),
          microcompact: async msgs => ({ messages: msgs }),
          uuid: () => randomUUID(),
        },
      })

      for await (const _ev of gen) {
        // drain
      }

      // Iteration 1 fails on opus -> retries on sonnet; iteration 2 MUST stay on sonnet!
      expect(modelsCalled).toEqual([
        'claude-opus-4-7',
        'claude-sonnet-4-6',
        'claude-sonnet-4-6',
      ])
    })
  })
})

describe('E3: yieldMissingToolResultBlocks skips already-answered streaming tools', () => {
  test('yieldMissingToolResultBlocks skips tool_use_ids present in answeredToolUseIds', () => {
    const assistant = {
      ...createAssistantMessage({ content: '' }),
      message: {
        id: 'msg_e3_unit',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [
          { type: 'tool_use', id: 'tu_done', name: 'FastEcho', input: {} },
          { type: 'tool_use', id: 'tu_pending', name: 'FastEcho', input: {} },
        ],
        stop_reason: 'tool_use',
        stop_sequence: null,
        usage: EMPTY_USAGE,
      },
    } as unknown as AssistantMessage

    const emitted = [
      ...yieldMissingToolResultBlocks(
        [assistant],
        'stream error',
        new Set(['tu_done']),
      ),
    ]
    expect(emitted).toHaveLength(1)
    const block = (
      emitted[0]!.message.content as Array<{ tool_use_id?: string }>
    )[0]
    expect(block?.tool_use_id).toBe('tu_pending')
  })

  test('streaming tool completed before stream error does not produce duplicate tool_result', async () => {
    await runWithSession(makeSession('e3-streaming-dedup'), async () => {
      const echoTool = makeFastEchoTool()
      const slowTool: Tool = {
        ...makeFastEchoTool(),
        name: 'SlowHang',
        async call(_input: { text: string }, ctx: ToolUseContext) {
          await new Promise<void>(resolve => {
            if (ctx.abortController.signal.aborted) {
              resolve()
              return
            }
            ctx.abortController.signal.addEventListener(
              'abort',
              () => resolve(),
              {
                once: true,
              },
            )
            setTimeout(resolve, 200)
          })
          return { data: 'slow' }
        },
      } as unknown as Tool

      const { ctx } = makeToolUseContext({
        options: {
          tools: [echoTool, slowTool],
          commands: [],
          mcpClients: [],
          mcpResources: {},
          mainLoopModel: 'claude-sonnet-4-6',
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

      const gen = query({
        messages: [createUserMessage({ content: 'run tools' })],
        systemPrompt: asSystemPrompt(['You are Claude.']),
        userContext: {},
        systemContext: {},
        canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
        toolUseContext: ctx,
        querySource: 'repl_main_thread',
        deps: {
          callModel: async function* () {
            yield {
              ...createAssistantMessage({ content: '' }),
              message: {
                id: 'msg_e3_stream_1',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-6',
                content: [
                  {
                    type: 'tool_use',
                    id: 'tu_fast_done',
                    name: 'FastEcho',
                    input: { text: 'ok' },
                  },
                ],
                stop_reason: null,
                stop_sequence: null,
                usage: EMPTY_USAGE,
              },
            } as unknown as AssistantMessage
            // Let FastEcho finish and drain via streamingToolExecutor
            await new Promise(resolve => setTimeout(resolve, 30))
            yield {
              ...createAssistantMessage({ content: '' }),
              message: {
                id: 'msg_e3_stream_2',
                type: 'message',
                role: 'assistant',
                model: 'claude-sonnet-4-6',
                content: [
                  {
                    type: 'tool_use',
                    id: 'tu_slow_unanswered',
                    name: 'SlowHang',
                    input: { text: 'wait' },
                  },
                ],
                stop_reason: null,
                stop_sequence: null,
                usage: EMPTY_USAGE,
              },
            } as unknown as AssistantMessage
            throw new Error('mid-stream transport failure')
          },
          autocompact: async () => ({ wasCompacted: false }),
          microcompact: async msgs => ({ messages: msgs }),
          uuid: () => randomUUID(),
        },
      })

      const toolResultIds: string[] = []
      for await (const ev of gen) {
        if (
          ev &&
          typeof ev === 'object' &&
          (ev as Message).type === 'user' &&
          Array.isArray((ev as UserMessage).message?.content)
        ) {
          for (const block of (ev as UserMessage).message.content as Array<{
            type?: string
            tool_use_id?: string
          }>) {
            if (block.type === 'tool_result' && block.tool_use_id) {
              toolResultIds.push(block.tool_use_id)
            }
          }
        }
      }

      // tu_fast_done must appear EXACTLY ONCE (not duplicated on stream error!)
      expect(toolResultIds.filter(id => id === 'tu_fast_done')).toHaveLength(1)
      // tu_slow_unanswered must appear EXACTLY ONCE (synthetic error tool_result)
      expect(
        toolResultIds.filter(id => id === 'tu_slow_unanswered'),
      ).toHaveLength(1)
    })
  })
})

describe('M6: stopHooks goal deferral preserves skill-owned Stop hooks', () => {
  test('deferral removes and restores only goal-owned Stop hook and leaves matching skillRoot Stop hook intact', async () => {
    await runWithSession(makeSession('m6-goal-defer-skill'), async () => {
      const { ctx, getState } = makeToolUseContext()
      const sessionId = getSessionId()
      const sharedWording = 'Ensure all tests pass before finishing'

      // Register a skill-owned Stop hook with identical wording FIRST
      addSessionHook(
        ctx.setAppState,
        sessionId,
        'Stop',
        '',
        { type: 'prompt', prompt: sharedWording },
        undefined,
        '/tmp/my-skill',
      )
      // Register an unmarked non-goal Stop hook with identical wording
      addSessionHook(ctx.setAppState, sessionId, 'Stop', '', {
        type: 'prompt',
        prompt: sharedWording,
      })
      // Register the actual /goal-owned Stop hook
      const goalHook = markGoalStopHook({
        type: 'prompt',
        prompt: sharedWording,
      })
      addSessionHook(ctx.setAppState, sessionId, 'Stop', '', goalHook)

      // Set activeGoal + running background shell task so deferral triggers
      ctx.setAppState(prev => ({
        ...prev,
        activeGoal: {
          condition: sharedWording,
          setAt: Date.now() - 1000,
          iterations: 0,
          tokensAtStart: 0,
        },
        tasks: {
          'bg-shell-1': {
            id: 'bg-shell-1',
            type: 'local_bash',
            status: 'running',
            description: 'bg test runner',
            startTime: Date.now(),
            isBackgrounded: true,
          } as unknown as AppState['tasks'][string],
        },
      }))

      // Abort immediately so Stop hook execution exits fast while deferral & finally run
      ctx.abortController.abort()

      const gen = handleStopHooks(
        [createUserMessage({ content: 'check' })],
        [createAssistantMessage({ content: 'working' })],
        asSystemPrompt(['You are Claude.']),
        {},
        {},
        ctx,
        'repl_main_thread',
      )
      for await (const _ev of gen) {
        // drain
      }

      const matchers =
        getSessionHooks(getState(), sessionId, 'Stop').get('Stop') ?? []
      // Skill-owned matcher MUST still exist with its skillRoot intact!
      const skillMatcher = matchers.find(m => m.skillRoot === '/tmp/my-skill')
      expect(skillMatcher).toBeDefined()
      expect(skillMatcher?.hooks).toHaveLength(1)
      // Non-skill matcher still has BOTH the unmarked prompt hook and the restored goalHook
      const rootMatchers = matchers.filter(m => m.skillRoot === undefined)
      const rootHooks = rootMatchers.flatMap(m => m.hooks)
      expect(rootHooks).toContain(goalHook)
      expect(rootHooks.length).toBe(2)
    })
  })
})

describe('streamEventProcessor: server_tool_use input accumulation without unsound string cast', () => {
  test('accumulates input_json_delta chunks into parsed object input on content_block_stop', async () => {
    const runtime: QueryModelRuntimeState = {
      startIncludingRetries: Date.now(),
      start: Date.now(),
      attemptNumber: 1,
      attemptStartTimes: [Date.now()],
      streamRequestId: 'req_stu_1',
      clientRequestId: undefined,
      streamResponse: undefined,
      redirectTrackingState: {
        requestedModel: 'claude-sonnet-4-6',
        servedModel: undefined,
        refused: false,
      } as unknown as QueryModelRuntimeState['redirectTrackingState'],
      newMessages: [],
      ttftMs: 0,
      partialMessage: undefined,
      contentBlocks: [],
      textDeltas: new Map(),
      usage: { ...EMPTY_USAGE },
      costUSD: 0,
      stopReason: null,
      streamCostCredit: 'none',
      didFallBackToNonStreaming: false,
      fallbackMessage: undefined,
      maxOutputTokens: 4096,
      responseHeaders: undefined,
      research: undefined,
      isFastModeRequest: false,
      isAdvisorInProgress: false,
      serverFallbackEmitted: false,
      fallbackCreditMinted: false,
      mintedFallbackCreditCode: undefined,
      deferredServerFallbackHop: undefined,
      lastServerFallbackHop: undefined,
      malformedFallbackBlockIndexes: new Set(),
      thinkingOnlyWatchdogRetryCount: 0,
      thinkingOnlyStaleRetryCount: 0,
      outputFilteredRetryCount: 0,
      confirmPendingMaxTokensCeiling: undefined,
    }
    const attempt: StreamAttemptLoopState = {
      streamMessageInProgress: false,
      messageDeltaCompleted: false,
      openContentBlockIndex: null,
      closedContentBlocks: new Set(),
      thinkingEstimatedTokens: 0,
      contextManagementResponse: undefined,
      pausedResponses: [],
      pausedRequestId: undefined,
      envelope: createInitialEnvelopeState(),
      streamIdleAborted: false,
      streamSuspendedError: undefined,
      streamWatchdogFiredAt: null,
      streamLoopStartedAt: performance.now(),
      lastEventTime: null,
      streamEventsReceived: 0,
      msToFirstEvent: null,
      isFirstChunk: true,
      totalStallTime: 0,
      stallCount: 0,
    }
    const baseDeps = {
      tools: [],
      signal: new AbortController().signal,
      options: {
        model: 'claude-sonnet-4-6',
        querySource: 'sdk',
        isNonInteractiveSession: true,
        hasAppendSystemPrompt: false,
        agents: [],
        mcpTools: [],
        getToolPermissionContext: async () =>
          getDefaultAppState().toolPermissionContext,
      } as unknown as Options,
      prepared: {
        resolvedModel: 'claude-sonnet-4-6',
      } as unknown as PreparedMessagesAndTools,
      anthropicCtx: {} as unknown as PreparedAnthropicContext,
      adaptation: {
        effort: undefined,
        effortLevelForTranscript: undefined,
        serverClassifierRequest: undefined,
      } as unknown as ApiRequestAdaptationState,
      runtime,
      attempt,
      clearStreamIdleTimers: () => {},
    }

    const events: BetaRawMessageStreamEvent[] = [
      {
        type: 'message_start',
        message: {
          id: 'msg_stu_1',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_start',
        index: 0,
        content_block: {
          type: 'server_tool_use',
          id: 'srvtoolu_1',
          name: 'web_search',
          input: {},
        },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"query":' },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '"hello world"}' },
      } as unknown as BetaRawMessageStreamEvent,
      {
        type: 'content_block_stop',
        index: 0,
      } as unknown as BetaRawMessageStreamEvent,
    ]

    const yielded: unknown[] = []
    for (const part of events) {
      for await (const out of processStreamEvent({ ...baseDeps, part })) {
        yielded.push(out)
      }
      if (part.type === 'content_block_start') {
        const started = runtime.contentBlocks[0] as {
          type: string
          input: unknown
        }
        expect(typeof started.input).toBe('object')
        expect(started.input).toEqual({})
      }
    }

    const assistantMsg = yielded.find(
      m => m && typeof m === 'object' && (m as Message).type === 'assistant',
    ) as AssistantMessage | undefined
    expect(assistantMsg).toBeDefined()
    const block = (
      assistantMsg!.message.content as Array<{ type: string; input: unknown }>
    )[0]
    expect(block?.type).toBe('server_tool_use')
    expect(block?.input).toEqual({ query: 'hello world' })
  })
})

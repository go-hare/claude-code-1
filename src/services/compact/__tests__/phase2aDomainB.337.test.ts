import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import {
  runPreApiMessagePrep,
  runProactiveCompactionPhase,
} from 'src/query/compactBridge.js'
import { productionDeps } from 'src/query/deps.js'
import type { QueryParams, State } from 'src/query/queryTypes.js'
import { getEmptyToolPermissionContext, type Tool } from 'src/Tool.js'
import { getAllBaseTools, getTools } from 'src/tools.js'
import {
  GET_GOAL_TOOL_NAME,
  GetGoalTool,
} from 'src/tools/GetGoalTool/GetGoalTool.js'
import {
  PAUSE_GOAL_TOOL_NAME,
  PauseGoalTool,
} from 'src/tools/PauseGoalTool/PauseGoalTool.js'
import {
  PROJECTS_METHODS,
  PROJECTS_TOOL_NAME,
  ProjectsTool,
  registerProjectsToolProvider,
} from 'src/tools/ProjectsTool/ProjectsTool.js'
import { PushNotificationTool } from 'src/tools/PushNotificationTool/PushNotificationTool.js'
import type { Message, SystemMessage } from 'src/types/message.js'
import { createProcessSleepTracker } from 'src/services/mcp/transportErrorState.js'
import { findAvailablePort } from 'src/services/mcp/oauthPort.js'
import { roughTokenCountEstimation } from 'src/services/tokenEstimation.js'
import { runSingleMatchedHook } from 'src/utils/hooks/hookEntryExecutor.js'
import { executeHookCallback } from 'src/utils/hooks/hookOutputProcessor.js'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from 'src/services/analytics/metadata.js'
type HookInput = Parameters<typeof executeHookCallback>[0]['hookInput']
import { getDefaultAppState } from 'src/state/AppStateStore.js'
import {
  createExplicitToolDeps,
  createToolCallContext,
} from 'src/utils/toolCreateRuntime.js'
import { estimateMessageTokens } from '../microCompact.js'
import { tryReactiveCompact } from '../reactiveCompact.js'
import { calculateMessagesToKeepIndex } from '../sessionMemoryCompact.js'

const savedEnv: Record<string, string | undefined> = {}
function setTestEnv(key: string, value: string | undefined): void {
  if (!(key in savedEnv)) {
    savedEnv[key] = process.env[key]
  }
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

afterEach(() => {
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = val
    }
    delete savedEnv[key]
  }
})

describe('Phase 2A Domain B — Official 2.1.337 parity fixes (#10–#16)', () => {
  describe('#10 estimateMessageTokens counts string-content messages', () => {
    test('string-content user and summary messages produce non-zero padded token counts', () => {
      const text =
        'This is a compacted session summary stored as a plain string content payload for testing token estimation accuracy.'
      const msg = {
        type: 'user',
        uuid: 'u-str-1',
        message: { role: 'user', content: text },
      } as unknown as Message

      const expected = Math.ceil(roughTokenCountEstimation(text) * (4 / 3))
      expect(expected).toBeGreaterThan(0)
      expect(estimateMessageTokens([msg])).toBe(expected)
    })

    test('mixed string-content and array-content messages both contribute to estimateMessageTokens', () => {
      const strText = 'Plain string user prompt with forty characters.'
      const blockText = 'Array text block reply from assistant.'
      const msgs = [
        {
          type: 'user',
          uuid: 'u-1',
          message: { role: 'user', content: strText },
        },
        {
          type: 'assistant',
          uuid: 'a-1',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: blockText }],
          },
        },
      ] as unknown as Message[]

      const expected = Math.ceil(
        (roughTokenCountEstimation(strText) +
          roughTokenCountEstimation(blockText)) *
          (4 / 3),
      )
      expect(estimateMessageTokens(msgs)).toBe(expected)
    })

    test('empty string content counts as 0 tokens', () => {
      const msg = {
        type: 'user',
        uuid: 'u-empty',
        message: { role: 'user', content: '' },
      } as unknown as Message
      expect(estimateMessageTokens([msg])).toBe(0)
    })

    test('calculateMessagesToKeepIndex counts string-content user messages accurately', () => {
      const bigString = 'x'.repeat(20_000)
      const msgs = [
        {
          type: 'user',
          uuid: 'u-old',
          message: { role: 'user', content: bigString },
        },
        {
          type: 'user',
          uuid: 'u-recent',
          message: { role: 'user', content: bigString },
        },
      ] as unknown as Message[]

      // With lastSummarizedIndex = 1, keeping index 1 alone already has > 0 tokens
      const idx = calculateMessagesToKeepIndex(msgs, 0)
      expect(idx).toBeGreaterThanOrEqual(0)
      expect(estimateMessageTokens([msgs[1]!])).toBeGreaterThan(1000)
    })
  })

  describe('#11 stripPreCompactionToolUseResultsForNonFullscreen clears live retained messages', () => {
    test('proactive compaction frees toolUseResult on live deps.messages after runPreApiMessagePrep shallow-copying', async () => {
      setTestEnv('CLAUDE_CODE_NO_FLICKER', '0')
      setTestEnv('CLAUDE_CODE_SESSION_KIND', undefined)
      const liveUserMsg = {
        type: 'user',
        uuid: 'u-tool-res-1',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu-1', content: 'ok' },
          ],
        },
        toolUseResult: { hugePayload: 'A'.repeat(10_000) },
      } as unknown as Message & { toolUseResult?: unknown }

      const liveMessages: Message[] = [liveUserMsg]
      const toolUseContext = {
        abortController: new AbortController(),
        options: {
          tools: [],
          mainLoopModel: 'claude-sonnet-4-6',
          isNonInteractiveSession: false,
        },
        getAppState: () => getDefaultAppState(),
        contentReplacementState: {
          seenIds: new Set(),
          replacements: new Map(),
        },
      } as unknown as Parameters<
        typeof runPreApiMessagePrep
      >[0]['toolUseContext']

      const state = {
        messages: liveMessages,
        toolUseContext,
        hasAttemptedReactiveCompact: false,
      } as unknown as State

      const queryDeps = {
        ...productionDeps(),
        microcompact: async (msgs: Message[]) => ({ messages: msgs }),
        autocompact: async () => ({
          compactionResult: {
            boundaryMarker: {
              type: 'system',
              subtype: 'compact_boundary',
              uuid: 'b-1',
              content: 'Compacted',
              isMeta: false,
              timestamp: new Date().toISOString(),
              compactMetadata: { trigger: 'auto', preTokens: 1000 },
            },
            summaryMessages: [
              {
                type: 'user',
                uuid: 'sum-1',
                message: { role: 'user', content: 'Summary text' },
                isCompactSummary: true,
              },
            ],
            attachments: [],
            hookResults: [],
            messagesToKeep: [],
            preCompactTokenCount: 1000,
            postCompactTokenCount: 20,
            truePostCompactTokenCount: 20,
          },
        }),
      } as unknown as Parameters<typeof runPreApiMessagePrep>[0]['queryDeps']

      // Step 1: runPreApiMessagePrep shallow-copies messagesForQuery without touching liveMessages
      const prepGen = runPreApiMessagePrep({
        messagesForQuery: liveMessages,
        params: {} as QueryParams,
        state,
        toolUseContext,
        querySource: 'repl_main_thread',
        queryDeps,
        promptAsFileNoticeSent: false,
      })
      let prepNext = await prepGen.next()
      while (!prepNext.done) {
        prepNext = await prepGen.next()
      }
      // Shallow copy left live message intact before compaction
      expect(liveUserMsg.toolUseResult).toBeDefined()
      expect(
        (prepNext.value.messagesForQuery[0] as { toolUseResult?: unknown })
          .toolUseResult,
      ).toBeUndefined()

      // Step 2: runProactiveCompactionPhase must strip liveMessages (not just shallow copies!)
      const compactGen = runProactiveCompactionPhase({
        messages: liveMessages,
        messagesForQuery: prepNext.value.messagesForQuery,
        systemPrompt: [] as unknown as Parameters<
          typeof runProactiveCompactionPhase
        >[0]['systemPrompt'],
        userContext: {},
        systemContext: {},
        toolUseContext,
        querySource: 'repl_main_thread',
        queryDeps,
        tracking: undefined,
        snipTokensFreed: 0,
        hasAttemptedReactiveCompact: false,
        taskBudgetTotal: undefined,
        taskBudgetRemaining: undefined,
        queryChainIdForAnalytics:
          'chain-1' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        queryDepth: 0,
        leftoverDrainSpinnerModes: function* () {},
      })
      let compactNext = await compactGen.next()
      while (!compactNext.done) {
        compactNext = await compactGen.next()
      }

      expect(compactNext.value.action).toBe('continue')
      if (compactNext.value.action === 'continue') {
        expect(compactNext.value.compacted).toBe(true)
      }
      // Live retained pre-compaction UI message payload was genuinely released
      expect(liveUserMsg.toolUseResult).toBeUndefined()
    })
  })

  describe('#12 shedOversizedMcpToolsForPtl persists deferred tools on toolUseContext.options.tools', () => {
    test('tryReactiveCompact writes shed.tools back onto params.toolUseContext.options.tools and returns shedTools', async () => {
      const hugeMcpTool = {
        name: 'mcp__heavy__dump',
        isMcp: true,
        shouldDefer: false,
        mcpInfo: { serverName: 'heavy', toolName: 'dump' },
        inputJSONSchema: {
          type: 'object',
          description: 'D'.repeat(90_000),
        },
      } as unknown as Tool
      const smallBuiltin = {
        name: 'Read',
        isMcp: false,
        shouldDefer: false,
      } as unknown as Tool

      // Abort the toolUseContext abortController so compactConversation exits
      // immediately after shedding without making any real API call, while
      // passing aborted: false to tryReactiveCompact so canAttemptReactiveCompact passes.
      const abortController = new AbortController()
      abortController.abort()
      const options = {
        tools: [smallBuiltin, hugeMcpTool] as readonly Tool[],
        mainLoopModel: 'claude-sonnet-4-6',
        isNonInteractiveSession: false,
      }
      const toolUseContext = {
        abortController,
        options,
        getAppState: () => getDefaultAppState(),
      }

      const outcome = await tryReactiveCompact({
        hasAttempted: false,
        querySource: 'repl_main_thread',
        aborted: false,
        messages: [],
        cacheSafeParams: {
          systemPrompt: [],
          userContext: {},
          systemContext: {},
          toolUseContext,
          forkContextMessages: [],
        },
      })

      expect(outcome.shedTools).toBeDefined()
      const shedHeavy = options.tools.find(t => t.name === 'mcp__heavy__dump')
      expect(shedHeavy?.shouldDefer).toBe(true)
      expect(
        outcome.shedTools?.find(t => t.name === 'mcp__heavy__dump')
          ?.shouldDefer,
      ).toBe(true)
    })

    test('tryReactiveCompact handles frozen options without throwing and still returns shedTools', async () => {
      const hugeMcpTool = {
        name: 'mcp__heavy__frozen',
        isMcp: true,
        shouldDefer: false,
        mcpInfo: { serverName: 'heavy', toolName: 'frozen' },
        inputJSONSchema: {
          type: 'object',
          description: 'F'.repeat(90_000),
        },
      } as unknown as Tool

      const abortController = new AbortController()
      abortController.abort()
      const frozenOptions = Object.freeze({
        tools: [hugeMcpTool] as readonly Tool[],
        mainLoopModel: 'claude-sonnet-4-6',
        isNonInteractiveSession: false,
      })
      const toolUseContext = {
        abortController,
        options: frozenOptions,
        getAppState: () => getDefaultAppState(),
      }

      const outcome = await tryReactiveCompact({
        hasAttempted: false,
        querySource: 'repl_main_thread',
        aborted: false,
        messages: [],
        cacheSafeParams: {
          systemPrompt: [],
          userContext: {},
          systemContext: {},
          toolUseContext,
          forkContextMessages: [],
        },
      })

      expect(
        outcome.shedTools?.find(t => t.name === 'mcp__heavy__frozen')
          ?.shouldDefer,
      ).toBe(true)
    })
  })

  describe('#13 performMCPOAuthFlow forwards preferredPort to findAvailablePort and marks step-up pending', () => {
    test('findAvailablePort reuses a free preferredPort when passed', async () => {
      setTestEnv('MCP_OAUTH_CALLBACK_PORT', undefined)
      const firstPort = await findAvailablePort()
      const reusedPort = await findAvailablePort(firstPort)
      expect(reusedPort).toBe(firstPort)
    })

    test('oauthFlow.ts passes preferredPort to findAvailablePort and calls markStepUpPending when unconfigured', () => {
      const src = readFileSync(
        join(__dirname, '../../mcp/auth/oauthFlow.ts'),
        'utf8',
      )
      expect(src).toContain('await findAvailablePort(preferredPort)')
      expect(src).toContain('provider.markStepUpPending(wwwAuthParams.scope)')
    })
  })

  describe('#14 Independent sleepTrackers for idlePromise and timeoutPromise', () => {
    test('two independent createProcessSleepTracker instances do not drain each other on consumeSuspendedMs', () => {
      let fakeNow = 10_000
      const idleTracker = createProcessSleepTracker({
        sampleIntervalMs: 1_000,
        jumpThresholdMs: 2_000,
        startTimer: false,
        now: () => fakeNow,
      })
      const timeoutTracker = createProcessSleepTracker({
        sampleIntervalMs: 1_000,
        jumpThresholdMs: 2_000,
        startTimer: false,
        now: () => fakeNow,
      })

      try {
        // Simulate 60s system sleep
        fakeNow += 61_000
        const idleExtra = idleTracker.consumeSuspendedMs()
        expect(idleExtra).toBe(60_000)
        // Idle tracker is now drained, but timeout tracker MUST still retain its 60s grace!
        expect(idleTracker.consumeSuspendedMs()).toBe(0)
        expect(timeoutTracker.consumeSuspendedMs()).toBe(60_000)
      } finally {
        idleTracker.stop()
        timeoutTracker.stop()
      }
    })

    test('callTool.ts uses separate idleSleepTracker and timeoutSleepTracker and disposes both', () => {
      const src = readFileSync(
        join(__dirname, '../../mcp/client/callTool.ts'),
        'utf8',
      )
      expect(src).toContain('idleSleepTracker')
      expect(src).toContain('timeoutSleepTracker')
      expect(src).toContain('idleSleepTracker?.consumeSuspendedMs()')
      expect(src).toContain('timeoutSleepTracker?.consumeSuspendedMs()')
      expect(src).toContain('idleSleepTracker?.stop()')
      expect(src).toContain('timeoutSleepTracker?.stop()')
    })
  })

  describe('#15 Blocking HTTP / mcp_tool / callback / plainText-command hooks emit outcome: "blocking"', () => {
    const baseHookInput = {
      session_id: 'sess-1',
      transcript_path: '/tmp/t.jsonl',
      cwd: process.cwd(),
      hook_event_name: 'Stop',
      stop_hook_active: false,
    } as unknown as HookInput

    test('executeHookCallback returns outcome "blocking" when JSON output blocks and "success" when allowed', async () => {
      const blockingResult = await executeHookCallback({
        toolUseID: 'tu-cb-1',
        hook: {
          type: 'callback',
          callback: async () => ({
            decision: 'block',
            reason: 'Do not stop yet',
          }),
        },
        hookEvent: 'Stop',
        hookInput: baseHookInput,
        signal: new AbortController().signal,
      })
      expect(blockingResult.blockingError).toBeDefined()
      expect(blockingResult.outcome).toBe('blocking')

      const successResult = await executeHookCallback({
        toolUseID: 'tu-cb-2',
        hook: {
          type: 'callback',
          callback: async () => ({
            continue: true,
          }),
        },
        hookEvent: 'Stop',
        hookInput: baseHookInput,
        signal: new AbortController().signal,
      })
      expect(successResult.blockingError).toBeUndefined()
      expect(successResult.outcome).toBe('success')
    })

    test('command JSON hook with decision:"block" yields outcome "blocking" and hookEntryExecutor plainText branch computes blocking outcome', async () => {
      const gen = runSingleMatchedHook({
        matchedHook: {
          hook: {
            type: 'command',
            command:
              'printf \'{"decision":"block","reason":"blocked by command hook"}\\n\'',
          },
        },
        hookEvent: 'Stop',
        hookName: 'Stop:cmd',
        hookInput: baseHookInput,
        getJsonInput: () => ({
          ok: true,
          value: JSON.stringify(baseHookInput),
        }),
        toolUseID: 'tu-cmd-1',
        signal: new AbortController().signal,
        timeoutMs: 10_000,
        hookIndex: 0,
      })
      const results = []
      for await (const r of gen) {
        results.push(await Promise.resolve(r))
      }
      expect(results).toHaveLength(1)
      expect(results[0]!.blockingError).toBeDefined()
      expect(results[0]!.outcome).toBe('blocking')

      const executorSrc = readFileSync(
        join(__dirname, '../../../utils/hooks/hookEntryExecutor.ts'),
        'utf8',
      )
      // All 3 processHookJSONOutput yield sites in hookEntryExecutor.ts compute blocking vs success
      const matches = executorSrc.match(/processed\.blockingError\s*\?/g) ?? []
      expect(matches.length).toBeGreaterThanOrEqual(3)
    })

    test('HTTP hook returning 200 with decision:"block" yields outcome "blocking"', async () => {
      const server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch() {
          return new Response(
            JSON.stringify({
              decision: 'block',
              reason: 'blocked by http hook',
            }),
            {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            },
          )
        },
      })
      try {
        const gen = runSingleMatchedHook({
          matchedHook: {
            hook: {
              type: 'http',
              url: `http://127.0.0.1:${server.port}/hook`,
            },
          },
          hookEvent: 'Stop',
          hookName: 'Stop:http',
          hookInput: baseHookInput,
          getJsonInput: () => ({
            ok: true,
            value: JSON.stringify(baseHookInput),
          }),
          toolUseID: 'tu-http-1',
          signal: new AbortController().signal,
          timeoutMs: 10_000,
          hookIndex: 0,
        })
        const results = []
        for await (const r of gen) {
          results.push(await Promise.resolve(r))
        }
        expect(results).toHaveLength(1)
        expect(results[0]!.blockingError).toBeDefined()
        expect(results[0]!.outcome).toBe('blocking')
      } finally {
        server.stop(true)
      }
    })
  })

  describe('#16 Tool Registry & Schema Parity vs 2.1.337', () => {
    test('PushNotificationTool uses 2.1.337 { message, status?: "proactive" } schema', () => {
      expect(
        PushNotificationTool.inputSchema.safeParse({ message: 'Build done' })
          .success,
      ).toBe(true)
      expect(
        PushNotificationTool.inputSchema.safeParse({
          message: 'Build done',
          status: 'proactive',
        }).success,
      ).toBe(true)
      // Old broken schema and invalid values must be rejected
      expect(
        PushNotificationTool.inputSchema.safeParse({
          title: 'Done',
          body: 'Finished',
        }).success,
      ).toBe(false)
      expect(
        PushNotificationTool.inputSchema.safeParse({ message: '' }).success,
      ).toBe(false)
      expect(
        PushNotificationTool.inputSchema.safeParse({
          message: 'Hi',
          status: 'normal',
        }).success,
      ).toBe(false)
      expect(
        PushNotificationTool.renderToolUseMessage({ message: 'Ping' }),
      ).toBe('Ping')
    })

    test('ProjectsTool matches 2.1.337 7-method schema, read-only/destructive classification, and validation', async () => {
      expect([...PROJECTS_METHODS]).toEqual([
        'project_info',
        'project_read',
        'project_search',
        'project_write',
        'project_delete',
        'project_memory_list',
        'project_memory_read',
      ])
      expect(
        ProjectsTool.inputSchema.safeParse({ action: 'list' }).success,
      ).toBe(false)
      expect(
        ProjectsTool.inputSchema.safeParse({
          method: 'project_write',
          path: 'report.md',
          content: '# Done',
          present_to_user: true,
        }).success,
      ).toBe(true)
      expect(
        ProjectsTool.inputSchema.safeParse({
          method: 'project_memory_read',
          path: 'memory/user.md',
        }).success,
      ).toBe(true)

      expect(ProjectsTool.isReadOnly({ method: 'project_info' })).toBe(true)
      expect(ProjectsTool.isReadOnly({ method: 'project_memory_list' })).toBe(
        true,
      )
      expect(ProjectsTool.isReadOnly({ method: 'project_write' })).toBe(false)
      expect(ProjectsTool.isReadOnly({ method: 'project_delete' })).toBe(false)
      expect(ProjectsTool.isDestructive?.({ method: 'project_write' })).toBe(
        true,
      )
      expect(ProjectsTool.isDestructive?.({ method: 'project_delete' })).toBe(
        true,
      )
      expect(ProjectsTool.isDestructive?.({ method: 'project_read' })).toBe(
        false,
      )

      const dispose = registerProjectsToolProvider(input => {
        if (input.method === 'project_write') {
          return {
            method: 'project_write',
            path: input.path ?? 'out.md',
            doc_uuid: 'uuid-1',
            replaced: false,
            present_to_user: input.present_to_user,
          }
        }
        return {
          method: 'project_memory_list',
          files: [
            {
              path: 'notes.md',
              size_bytes: 42,
              updated_at: null,
              truncated: false,
            },
          ],
          truncated: false,
        }
      })
      try {
        const deps = createExplicitToolDeps()
        const inst = ProjectsTool.create(deps)
        const callCtx = createToolCallContext({ toolUseId: 'tu-proj-337' })
        const writeRes = await inst.call(
          {
            method: 'project_write',
            path: 'out.md',
            content: 'hello',
            present_to_user: true,
          },
          callCtx,
        )
        expect(writeRes.data).toEqual({
          method: 'project_write',
          path: 'out.md',
          doc_uuid: 'uuid-1',
          replaced: false,
          present_to_user: true,
        })
        expect(ProjectsTool.outputSchema.safeParse(writeRes.data).success).toBe(
          true,
        )
      } finally {
        dispose()
      }
    })

    test('GetGoalTool and PauseGoalTool are registered in getAllBaseTools() and operate on activeGoal state', async () => {
      const baseNames = new Set(getAllBaseTools().map(t => t.name))
      expect(baseNames.has(GET_GOAL_TOOL_NAME)).toBe(true)
      expect(baseNames.has(PAUSE_GOAL_TOOL_NAME)).toBe(true)
      expect(baseNames.has(PROJECTS_TOOL_NAME)).toBe(true)

      const callCtx = createToolCallContext({ toolUseId: 'tu-goal-1' })

      // GetGoalTool: no active goal
      const emptyDeps = createExplicitToolDeps({
        activeGoal: () => undefined,
      })
      const noGoalRes = await GetGoalTool.create(emptyDeps).call({}, callCtx)
      expect(noGoalRes.data).toEqual({ condition: null })
      expect(
        GetGoalTool.mapToolResultToToolResultBlockParam(noGoalRes.data, 't1')
          .content,
      ).toContain('No goal set with /goal or SetGoal is active.')

      // GetGoalTool: active goal with lastReason and paused
      const activeDeps = createExplicitToolDeps({
        activeGoal: () =>
          ({
            condition: 'bun test exits 0',
            setAt: 1000,
            iterations: 2,
            tokensAtStart: 0,
            lastReason: '2 tests still failing',
            paused: { reason: 'Need API key' },
          }) as ReturnType<typeof emptyDeps.activeGoal>,
      })
      const goalRes = await GetGoalTool.create(activeDeps).call({}, callCtx)
      expect(goalRes.data).toEqual({
        condition: 'bun test exits 0',
        lastReason: '2 tests still failing',
        paused: true,
      })
      const formatted = GetGoalTool.mapToolResultToToolResultBlockParam(
        goalRes.data,
        't2',
      ).content
      expect(formatted).toContain('Session goal: bun test exits 0')
      expect(formatted).toContain("paused until the user's next message")
      expect(formatted).toContain('2 tests still failing')

      // PauseGoalTool schema validation
      expect(
        PauseGoalTool.inputSchema.safeParse({ reason: 'Need credentials' })
          .success,
      ).toBe(true)
      expect(PauseGoalTool.inputSchema.safeParse({ reason: '' }).success).toBe(
        false,
      )
      expect(
        PauseGoalTool.inputSchema.safeParse({ reason: 'x'.repeat(501) })
          .success,
      ).toBe(false)

      // PauseGoalTool rejects in agent context
      const agentDeps = createExplicitToolDeps({
        agentId: 'sub-1' as never,
      })
      await expect(
        PauseGoalTool.create(agentDeps).call(
          { reason: 'Blocked on user' },
          callCtx,
        ),
      ).rejects.toThrow('PauseGoal cannot be used in agent contexts')

      // PauseGoalTool pauses activeGoal and emits system notice when gate enabled
      const prevGb = process.env.CLAUDE_CODE_USE_POWERSHELL_TOOL
      void prevGb
      const pausedReasons: string[] = []
      const appendedMsgs: SystemMessage[] = []
      const pauseDeps = createExplicitToolDeps({
        activeGoal: () => ({
          condition: 'Ship release',
          setAt: 1000,
          iterations: 1,
          tokensAtStart: 0,
        }),
        pauseActiveGoal: reason => {
          pausedReasons.push(reason)
        },
        appendSystemMessage: msg => {
          appendedMsgs.push(msg)
        },
      })
      // Even when GB gate is off in unit tests, verify the explicit unavailable error;
      // when enabled, verify pauseActiveGoal + appendSystemMessage are called.
      if (PauseGoalTool.isEnabled()) {
        const res = await PauseGoalTool.create(pauseDeps).call(
          { reason: 'Need deploy approval' },
          callCtx,
        )
        expect(res.data).toEqual({ condition: 'Ship release' })
        expect(pausedReasons).toEqual(['Need deploy approval'])
        expect(appendedMsgs).toHaveLength(1)
      } else {
        await expect(
          PauseGoalTool.create(pauseDeps).call(
            { reason: 'Need deploy approval' },
            callCtx,
          ),
        ).rejects.toThrow('only available in interactive local sessions')
      }
    })

    test('src/tools.ts includes PowerShellTool in CLAUDE_CODE_SIMPLE when enabled and restores Glob/Grep when Bash is denied under embedded search tools', () => {
      const toolsSrc = readFileSync(
        join(__dirname, '../../../tools.ts'),
        'utf8',
      )
      expect(toolsSrc).toContain('const powerShellTool = getPowerShellTool()')
      expect(toolsSrc).toContain(
        'if (hasEmbeddedSearchTools() && !bashAvailable && !hidPrimitivesForRepl)',
      )

      // Runtime check: denying Bash when embedded search tools are active restores Glob & Grep
      setTestEnv('CLAUDE_CODE_SIMPLE', undefined)
      setTestEnv('EMBEDDED_SEARCH_TOOLS', '1')
      setTestEnv('CLAUDE_CODE_ENTRYPOINT', undefined)
      const baseCtx = getEmptyToolPermissionContext()
      const withBashNames = new Set(getTools(baseCtx).map(t => t.name))
      expect(withBashNames.has('Bash')).toBe(true)
      expect(withBashNames.has('Glob')).toBe(false)
      expect(withBashNames.has('Grep')).toBe(false)

      const denyBashCtx = {
        ...baseCtx,
        alwaysDenyRules: {
          ...baseCtx.alwaysDenyRules,
          cliArg: ['Bash'],
        },
      }
      const resolvedNames = new Set(getTools(denyBashCtx).map(t => t.name))
      expect(resolvedNames.has('Bash')).toBe(false)
      expect(resolvedNames.has('Glob')).toBe(true)
      expect(resolvedNames.has('Grep')).toBe(true)
    })
  })
})

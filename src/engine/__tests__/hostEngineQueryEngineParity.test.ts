/**
 * Parity regression suite: QueryEngine + headless print unified onto HostEngine.
 *
 * Verifies 1:1 behavioral parity between standalone `createHostEngine` and
 * `QueryEngine` (backed by `createQueryEngineHostControlPlane`) across:
 *   1. Closed-gate semantics (`close()` drops subsequent turns with warn, drains backlog)
 *   2. Serialized FIFO turn queue & `command_lifecycle` transitions
 *   3. `interrupt(reason?)` aborting in-flight turn, returning `{ still_queued }`,
 *      emitting `cancelled`, and leaving queued turns un-aborted
 *   4. Sticky control intents (`setModel`, `setPermissionMode`,
 *      `setMaxThinkingTokens`, `applyFlagSettings`, `seedReadState`) via
 *      `hostPermissionLayers` / `permissionLayerReaders`
 *   5. Direct `HostEngine` driving (`streamInput` / `dispatch` + iterating `hostEngine`)
 *   6. Headless `print.ts` / `runHeadlessStreaming` routing through the unified
 *      `QueryEngine` / `HostEngine` control plane
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { getSessionId, regenerateSessionId } from '../../bootstrap/state.js'
import { StructuredIO } from '../../cli/structuredIO.js'
import { runHeadlessStreaming } from '../../cli/print/streamingSession.js'
import {
  flushDeferredPrintTerminalCommandLifecycles,
  handlePrintHostCommandLifecycle,
} from '../../cli/print/turnDrain.js'
import type { HeadlessStreamingContext } from '../../cli/print/streamingTypes.js'
import type { QueryParams } from '../../query.js'
import { QueryEngine, type QueryEngineConfig } from '../../QueryEngine.js'
import { getDefaultAppState } from '../../state/AppStateStore.js'
import type { ToolUseContext } from '../../Tool.js'
import { getAbortReasonMessage } from '../../utils/abortController.js'
import {
  setCommandLifecycleListener,
  type CommandLifecycleState,
} from '../../utils/commandLifecycle.js'
import { createFileStateCacheWithSizeLimit } from '../../utils/fileStateCache.js'
import {
  getDefaultMainLoopModel,
  parseUserSpecifiedModel,
} from '../../utils/model/model.js'
import {
  hasActiveSessionAls,
  runWithNewHostSession,
  runWithSession,
} from '../../utils/sessionRoot.js'
import type { ThinkingConfig } from '../../utils/thinking.js'
import {
  createHostEngine,
  HOST_ENGINE_DROPPED_TURN_LOG,
  type HostEngineLog,
} from '../hostEngine.js'
import {
  getMainLoopModelFromLayers,
  getThinkingConfigFromLayers,
  getToolPermissionContextFromLayers,
} from '../permissionLayerReaders.js'
import { createQueryEngineHostControlPlane } from '../queryEngineHostAdapter.js'

// Ensure MACRO.VERSION is defined when running standalone under bun test.
;(globalThis as unknown as { MACRO?: { VERSION: string } }).MACRO ??= {
  VERSION: '0.0.0-test',
}

type FakeQueryFn = NonNullable<QueryEngineConfig['queryFn']>

function makeAssistantFrame(text: string) {
  return {
    type: 'assistant' as const,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    message: {
      id: `msg_${randomUUID()}`,
      type: 'message' as const,
      role: 'assistant' as const,
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text' as const, text }],
      stop_reason: 'end_turn' as const,
      stop_sequence: null,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  }
}

const origAnthropicApiKey = process.env.ANTHROPIC_API_KEY
const origDisableAutoMemory = process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
let testWorkDir = ''

beforeAll(() => {
  testWorkDir = mkdtempSync(join(tmpdir(), 'cc-host-qe-parity-'))
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-parity-placeholder'
  process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1'
})

afterAll(() => {
  if (origAnthropicApiKey === undefined) {
    delete process.env.ANTHROPIC_API_KEY
  } else {
    process.env.ANTHROPIC_API_KEY = origAnthropicApiKey
  }
  if (origDisableAutoMemory === undefined) {
    delete process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY
  } else {
    process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = origDisableAutoMemory
  }
  if (testWorkDir) {
    rmSync(testWorkDir, { recursive: true, force: true })
  }
})

function createTestQueryEngine(opts: {
  queryFn: FakeQueryFn
  onCommandLifecycle?: (uuid: string, state: CommandLifecycleState) => void
  hostOwnsPermissionMode?: boolean
  hostEngineLog?: HostEngineLog
  userSpecifiedModel?: string
  thinkingConfig?: ThinkingConfig
  abortController?: AbortController
  initialMode?: 'default' | 'acceptEdits' | 'plan'
}) {
  let appState = getDefaultAppState()
  if (opts.initialMode) {
    appState = {
      ...appState,
      toolPermissionContext: {
        ...appState.toolPermissionContext,
        mode: opts.initialMode,
      },
    }
  }
  const cwd = testWorkDir || tmpdir()
  const engine = runWithNewHostSession(
    {
      id: randomUUID(),
      cwd,
      originalCwd: cwd,
      projectRoot: cwd,
    },
    () =>
      new QueryEngine({
        cwd,
        tools: [],
        commands: [],
        mcpClients: [],
        agents: [],
        canUseTool: async () => ({
          behavior: 'allow' as const,
          updatedInput: {},
        }),
        getAppState: () => appState,
        setAppState: updater => {
          appState = updater(appState)
        },
        readFileCache: createFileStateCacheWithSizeLimit(32),
        customSystemPrompt: 'Parity test system prompt.',
        userSpecifiedModel: opts.userSpecifiedModel ?? 'claude-sonnet-4-6',
        thinkingConfig: opts.thinkingConfig ?? { type: 'disabled' },
        abortController: opts.abortController,
        onCommandLifecycle: opts.onCommandLifecycle,
        hostOwnsPermissionMode: opts.hostOwnsPermissionMode,
        hostEngineLog: opts.hostEngineLog,
        queryFn: opts.queryFn,
      }),
  )
  return { engine, getAppState: () => appState }
}

async function drainAsync<T>(gen: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = []
  for await (const item of gen) {
    out.push(item)
  }
  return out
}

describe('HostEngine <-> QueryEngine unified control plane parity', () => {
  test('closed-gate parity: close() drops subsequent turns with HOST_ENGINE_DROPPED_TURN_LOG and drains already-queued turns', async () => {
    const qeLogs: string[] = []
    const heLogs: string[] = []
    const qeLifecycle: string[] = []
    const heLifecycle: string[] = []
    let qeRuns = 0
    let heRuns = 0

    const { engine: qe } = createTestQueryEngine({
      onCommandLifecycle: (u, s) => qeLifecycle.push(`${u}:${s}`),
      hostEngineLog: msg => qeLogs.push(msg),
      queryFn: async function* () {
        qeRuns++
        yield makeAssistantFrame(`qe-reply-${qeRuns}`) as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    const he = createHostEngine({
      onCommandLifecycle: (u, s) => heLifecycle.push(`${u}:${s}`),
      log: msg => heLogs.push(msg),
      runTurn: async function* () {
        heRuns++
        yield makeAssistantFrame(`he-reply-${heRuns}`)
        return { reason: 'completed' }
      },
    })

    // Queue 2 turns on both before close()
    const qeTurn1 = qe.submitMessage('turn 1', { uuid: 'u1' })
    const qeTurn2 = qe.submitMessage('turn 2', { uuid: 'u2' })
    he.dispatch({ type: 'turn', uuid: 'u1', message: 'turn 1' })
    he.dispatch({ type: 'turn', uuid: 'u2', message: 'turn 2' })

    expect(qe.pendingTurnCount()).toBe(2)
    expect(he.pendingTurnCount()).toBe(2)

    qe.close()
    he.close()

    expect(qe.isClosed()).toBe(true)
    expect(he.isClosed()).toBe(true)

    // Late turns after close() must drop with identical warning log
    const qeLate = await drainAsync(
      qe.submitMessage('late', { uuid: 'u-late' }),
    )
    he.dispatch({ type: 'turn', uuid: 'u-late', message: 'late' })

    expect(qeLate).toEqual([])
    expect(qeLogs.some(l => l.includes(HOST_ENGINE_DROPPED_TURN_LOG))).toBe(
      true,
    )
    expect(heLogs.some(l => l.includes(HOST_ENGINE_DROPPED_TURN_LOG))).toBe(
      true,
    )

    // Pre-close backlog still drains cleanly on both engines
    const [qeFrames1, qeFrames2] = await Promise.all([
      drainAsync(qeTurn1),
      drainAsync(qeTurn2),
    ])
    await drainAsync(he)

    expect(qeFrames1.some(m => m.type === 'result')).toBe(true)
    expect(qeFrames2.some(m => m.type === 'result')).toBe(true)
    expect(qeRuns).toBe(2)
    expect(heRuns).toBe(2)
    expect(qe.turnCount()).toBe(2)
    expect(he.turnCount()).toBe(2)
    expect(qeLifecycle).toEqual(heLifecycle)
    expect(qeLifecycle).toEqual([
      'u1:queued',
      'u2:queued',
      'u1:started',
      'u1:completed',
      'u2:started',
      'u2:completed',
    ])
  })

  test('serialized turn queue & interrupt parity: interrupt() aborts in-flight turn, returns still_queued, emits cancelled, and runs queued turns cleanly', async () => {
    const qeLifecycle: string[] = []
    const heLifecycle: string[] = []
    const qeObservedAbortReasons: Array<string | undefined> = []
    const heObservedAbortReasons: Array<string | undefined> = []
    const qeStarted = Promise.withResolvers<void>()
    const heStarted = Promise.withResolvers<void>()
    let qeCallIndex = 0
    let heCallIndex = 0

    const { engine: qe } = createTestQueryEngine({
      onCommandLifecycle: (u, s) => qeLifecycle.push(`${u}:${s}`),
      hostEngineLog: () => {},
      queryFn: async function* (params: QueryParams) {
        const idx = ++qeCallIndex
        const signal = params.toolUseContext.abortController.signal
        if (idx === 1) {
          qeStarted.resolve()
          await new Promise<void>(resolve => {
            if (signal.aborted) {
              resolve()
              return
            }
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          qeObservedAbortReasons.push(getAbortReasonMessage(signal.reason))
          return { reason: 'aborted_streaming' } as never
        }
        qeObservedAbortReasons.push(
          signal.aborted ? getAbortReasonMessage(signal.reason) : undefined,
        )
        yield makeAssistantFrame(`qe-ok-${idx}`) as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    const he = createHostEngine({
      onCommandLifecycle: (u, s) => heLifecycle.push(`${u}:${s}`),
      log: () => {},
      runTurn: async function* (_p, ac) {
        const idx = ++heCallIndex
        if (idx === 1) {
          heStarted.resolve()
          await new Promise<void>(resolve => {
            if (ac.signal.aborted) {
              resolve()
              return
            }
            ac.signal.addEventListener('abort', () => resolve(), { once: true })
          })
          heObservedAbortReasons.push(getAbortReasonMessage(ac.signal.reason))
          return { reason: 'aborted_streaming' }
        }
        heObservedAbortReasons.push(
          ac.signal.aborted
            ? getAbortReasonMessage(ac.signal.reason)
            : undefined,
        )
        yield makeAssistantFrame(`he-ok-${idx}`)
        return { reason: 'completed' }
      },
    })

    // Enqueue 3 turns concurrently on both
    const qeP1 = drainAsync(qe.submitMessage('first', { uuid: 't1' }))
    const qeP2 = drainAsync(qe.submitMessage('second', { uuid: 't2' }))
    const qeP3 = drainAsync(qe.submitMessage('third', { uuid: 't3' }))

    he.dispatch({ type: 'turn', uuid: 't1', message: 'first' })
    he.dispatch({ type: 'turn', uuid: 't2', message: 'second' })
    he.dispatch({ type: 'turn', uuid: 't3', message: 'third' })
    const hePump = drainAsync(he)

    await Promise.all([qeStarted.promise, heStarted.promise])

    const qeReceipt = await qe.interrupt('user')
    const heReceipt = await he.interrupt('user')
    qe.close()
    he.close()

    const [qeOut1, qeOut2, qeOut3] = await Promise.all([qeP1, qeP2, qeP3])
    await hePump

    // Identical still_queued receipts
    expect(qeReceipt).toEqual({ still_queued: ['t2', 't3'] })
    expect(heReceipt).toEqual({ still_queued: ['t2', 't3'] })

    // Identical abort reason on turn 1, fresh non-aborted signals on turns 2 & 3
    expect(qeObservedAbortReasons).toEqual(['user', undefined, undefined])
    expect(heObservedAbortReasons).toEqual(['user', undefined, undefined])

    // Identical lifecycle sequence: t1 cancelled, t2 & t3 completed
    expect(qeLifecycle).toEqual(heLifecycle)
    expect(qeLifecycle).toEqual([
      't1:queued',
      't2:queued',
      't3:queued',
      't1:started',
      't1:cancelled',
      't2:started',
      't2:completed',
      't3:started',
      't3:completed',
    ])

    // Turn 2 & 3 results on QueryEngine succeeded cleanly
    expect(qeOut1.some(m => m.type === 'result')).toBe(true)
    expect(qeOut2.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'qe-ok-2',
    })
    expect(qeOut3.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'qe-ok-3',
    })
  })

  test('terminal reason lifecycle parity: error-class terminal emits cancelled, non-error terminal emits completed', async () => {
    const lifecycle: string[] = []
    let turn = 0
    const { engine } = createTestQueryEngine({
      onCommandLifecycle: (u, s) => lifecycle.push(`${u}:${s}`),
      hostEngineLog: () => {},
      queryFn: async function* () {
        turn++
        yield makeAssistantFrame(`turn-${turn}`) as never
        if (turn === 1) {
          return { reason: 'api_error' } as never
        }
        return { reason: 'max_turns' } as never
      } as FakeQueryFn,
    })

    await drainAsync(engine.submitMessage('one', { uuid: 'err-turn' }))
    await drainAsync(engine.submitMessage('two', { uuid: 'max-turn' }))
    engine.close()

    expect(lifecycle).toEqual([
      'err-turn:queued',
      'err-turn:started',
      'err-turn:cancelled',
      'max-turn:queued',
      'max-turn:started',
      'max-turn:completed',
    ])
  })

  test('sticky control intents parity: setModel, setPermissionMode, setMaxThinkingTokens, applyFlagSettings, and one-shot seedReadState apply via hostPermissionLayers', async () => {
    const observedContexts: ToolUseContext[] = []
    const observedSeedContents: Array<string | undefined> = []
    const seedPath = join(testWorkDir, 'sticky-seed.ts')
    writeFileSync(seedPath, 'seeded-v1', 'utf8')
    const futureTs = Date.now() + 60_000

    const { engine } = createTestQueryEngine({
      hostEngineLog: () => {},
      initialMode: 'default',
      queryFn: async function* (params: QueryParams) {
        observedContexts.push(params.toolUseContext)
        observedSeedContents.push(
          params.toolUseContext.readFileState.get(seedPath)?.content,
        )
        yield makeAssistantFrame('sticky-ok') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    // Latch sticky controls across both QueryEngine methods and direct hostEngine controls
    engine.setModel('claude-opus-4-7')
    await engine.setPermissionMode('acceptEdits')
    await engine.setMaxThinkingTokens(4096)
    await engine.applyFlagSettings({ alpha: true })
    await engine.hostEngine.applyFlagSettings({ beta: 2 })
    await engine.seedReadState(seedPath, {
      content: 'seeded-v1',
      timestamp: futureTs,
      offset: undefined,
      limit: undefined,
    })

    const turn1Frames = await drainAsync(engine.submitMessage('turn 1'))
    const init1 = turn1Frames.find(
      m =>
        m.type === 'system' && (m as { subtype?: string }).subtype === 'init',
    ) as { model?: string; permissionMode?: string } | undefined

    expect(init1?.model).toBe('claude-opus-4-7')
    expect(init1?.permissionMode).toBe('acceptEdits')

    const ctx1 = observedContexts[0]!
    expect(ctx1.permissionLayers).toEqual([
      { kind: 'model', mainLoopModel: 'claude-opus-4-7' },
      { kind: 'permission_mode', mode: 'acceptEdits' },
      { kind: 'max_thinking_tokens', maxThinkingTokens: 4096 },
      { kind: 'flag_settings', settings: { alpha: true, beta: 2 } },
    ])
    expect(getMainLoopModelFromLayers(ctx1)).toBe('claude-opus-4-7')
    expect(getThinkingConfigFromLayers(ctx1)).toEqual({
      type: 'enabled',
      budgetTokens: 4096,
    })
    expect(getToolPermissionContextFromLayers(ctx1).mode).toBe('acceptEdits')
    expect(observedSeedContents[0]).toBe('seeded-v1')

    // Turn 2: update via direct hostEngine controls + verify older seed does not overwrite
    await engine.hostEngine.setModel('claude-haiku-4-5')
    await engine.hostEngine.setPermissionMode('plan')
    await engine.hostEngine.setMaxThinkingTokens(0)
    await engine.seedReadState(seedPath, {
      content: 'stale-older',
      timestamp: futureTs - 10_000,
      offset: undefined,
      limit: undefined,
    })

    const turn2Frames = await drainAsync(engine.submitMessage('turn 2'))
    const init2 = turn2Frames.find(
      m =>
        m.type === 'system' && (m as { subtype?: string }).subtype === 'init',
    ) as { model?: string; permissionMode?: string } | undefined

    expect(init2?.model).toBe('claude-haiku-4-5')
    expect(init2?.permissionMode).toBe('plan')

    const ctx2 = observedContexts[1]!
    expect(getMainLoopModelFromLayers(ctx2)).toBe('claude-haiku-4-5')
    expect(getThinkingConfigFromLayers(ctx2)).toEqual({ type: 'disabled' })
    expect(getToolPermissionContextFromLayers(ctx2).mode).toBe('plan')
    expect(observedSeedContents[1]).toBe('seeded-v1')

    // Newer seed overwrites on Turn 3; clearing maxThinkingTokens removes layer
    await engine.setMaxThinkingTokens(null)
    await engine.seedReadState(seedPath, {
      content: 'seeded-v2',
      timestamp: futureTs + 10_000,
      offset: undefined,
      limit: undefined,
    })
    await drainAsync(engine.submitMessage('turn 3'))

    const ctx3 = observedContexts[2]!
    expect(
      ctx3.permissionLayers?.some(l => l.kind === 'max_thinking_tokens'),
    ).toBe(false)
    expect(observedSeedContents[2]).toBe('seeded-v2')

    engine.close()
  })

  test('hostOwnsPermissionMode parity: omits permission_mode layer while preserving other sticky layers', async () => {
    const observedContexts: ToolUseContext[] = []
    const { engine } = createTestQueryEngine({
      hostOwnsPermissionMode: true,
      hostEngineLog: () => {},
      initialMode: 'default',
      queryFn: async function* (params: QueryParams) {
        observedContexts.push(params.toolUseContext)
        yield makeAssistantFrame('ok') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    await engine.setPermissionMode('plan')
    engine.setModel('claude-opus-4-7')
    await drainAsync(engine.submitMessage('check host owns mode'))
    engine.close()

    const ctx = observedContexts[0]!
    expect(ctx.permissionLayers).toEqual([
      { kind: 'model', mainLoopModel: 'claude-opus-4-7' },
    ])
    expect(getToolPermissionContextFromLayers(ctx).mode).toBe('default')
  })

  test('direct HostEngine streamInput driving QueryEngine yields command_lifecycle + SDK frames and closes gate', async () => {
    const logs: string[] = []
    const { engine } = createTestQueryEngine({
      hostEngineLog: msg => logs.push(msg),
      queryFn: async function* () {
        yield makeAssistantFrame('streamed-directly') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    async function* inputSource() {
      yield {
        type: 'user',
        uuid: 'direct-1',
        message: { role: 'user', content: 'hello direct hostEngine' },
      }
    }

    const inputP = engine.streamInput(inputSource())
    const frames = await drainAsync(engine.hostEngine)
    await inputP

    const lifecycle = frames
      .filter(
        (
          f,
        ): f is {
          type: 'command_lifecycle'
          command_uuid: string
          state: string
        } =>
          Boolean(
            f &&
              typeof f === 'object' &&
              (f as { type?: string }).type === 'command_lifecycle',
          ),
      )
      .map(f => `${f.command_uuid}:${f.state}`)

    expect(lifecycle).toEqual([
      'direct-1:queued',
      'direct-1:started',
      'direct-1:completed',
    ])
    expect(
      frames.some(
        f =>
          f &&
          typeof f === 'object' &&
          (f as { type?: string }).type === 'result' &&
          (f as { result?: string }).result === 'streamed-directly',
      ),
    ).toBe(true)
    expect(engine.isClosed()).toBe(true)
    expect(engine.turnCount()).toBe(1)

    // Subsequent dispatch after streamInput finally closes drops cleanly
    engine.hostEngine.dispatch({ type: 'turn', uuid: 'after-stream' })
    expect(logs.some(l => l.includes(HOST_ENGINE_DROPPED_TURN_LOG))).toBe(true)
  })

  test('print.ts headless streaming routes control plane through QueryEngine / HostEngine cleanly', async () => {
    const printDir = join(import.meta.dir, '../../cli/print')
    const streamingSessionSrc = readFileSync(
      join(printDir, 'streamingSession.ts'),
      'utf8',
    )
    const turnDrainSrc = readFileSync(join(printDir, 'turnDrain.ts'), 'utf8')
    const controlLoopSrc = readFileSync(
      join(printDir, 'controlLoop.ts'),
      'utf8',
    )
    const remoteHandlersSrc = readFileSync(
      join(printDir, 'remoteAndSessionControlHandlers.ts'),
      'utf8',
    )
    const mcpHandlersSrc = readFileSync(
      join(printDir, 'mcpAndWorkspaceControlHandlers.ts'),
      'utf8',
    )

    // Structural verification: duplicate pendingSeeds & per-turn ask() removed;
    // unified QueryEngine + HostEngine wired across all control paths.
    expect(streamingSessionSrc).toContain('new QueryEngine({')
    expect(streamingSessionSrc).toContain(
      'const hostEngine = queryEngine.hostEngine',
    )
    expect(streamingSessionSrc).not.toContain('pendingSeeds')
    expect(turnDrainSrc).toContain('streamCtx.queryEngine.submitMessage(')
    expect(turnDrainSrc).not.toContain('for await (const message of ask({')
    expect(turnDrainSrc).not.toContain('pendingSeeds')
    expect(controlLoopSrc).toContain('streamCtx.hostEngine.interrupt(')
    expect(controlLoopSrc).toContain('streamCtx.hostEngine.close()')
    expect(controlLoopSrc).toContain('streamCtx.hostEngine.setPermissionMode(')
    expect(controlLoopSrc).toContain('streamCtx.queryEngine.setModel(')
    expect(controlLoopSrc).toContain(
      'streamCtx.queryEngine.setMaxThinkingTokens(',
    )
    expect(remoteHandlersSrc).toContain('streamCtx.hostEngine.seedReadState(')
    expect(mcpHandlersSrc).toContain('streamCtx.hostEngine.applyFlagSettings(')

    // Live runtime verification: runHeadlessStreaming handles control sequence
    // (set_permission_mode, set_max_thinking_tokens, interrupt, end_session) cleanly.
    const lines = [
      JSON.stringify({
        type: 'control_request',
        request_id: 'req-mode',
        request: { subtype: 'set_permission_mode', mode: 'acceptEdits' },
      }),
      JSON.stringify({
        type: 'control_request',
        request_id: 'req-think',
        request: {
          subtype: 'set_max_thinking_tokens',
          max_thinking_tokens: 2048,
        },
      }),
      JSON.stringify({
        type: 'control_request',
        request_id: 'req-int',
        request: { subtype: 'interrupt' },
      }),
      JSON.stringify({
        type: 'control_request',
        request_id: 'req-end',
        request: { subtype: 'end_session', reason: 'parity-test' },
      }),
    ]
    const structuredIO = new StructuredIO(
      (async function* () {
        for (const line of lines) {
          yield `${line}\n`
        }
      })(),
    )
    let appState = getDefaultAppState()
    const outStream = runHeadlessStreaming(
      structuredIO,
      [],
      [],
      [],
      [],
      async () => ({ behavior: 'allow' as const, updatedInput: {} }),
      {},
      () => appState,
      updater => {
        appState = updater(appState)
      },
      [],
      {
        verbose: true,
        jsonSchema: undefined,
        permissionPromptToolName: undefined,
        allowedTools: undefined,
        thinkingConfig: undefined,
        maxTurns: undefined,
        maxBudgetUsd: undefined,
        taskBudget: undefined,
        systemPrompt: 'Parity headless test.',
        appendSystemPrompt: undefined,
        userSpecifiedModel: 'claude-sonnet-4-6',
        fallbackModel: undefined,
        outputFormat: 'stream-json',
      },
    )

    const emitted: Array<Record<string, unknown>> = []
    for await (const msg of outStream) {
      emitted.push(msg as unknown as Record<string, unknown>)
    }

    const controlResponses = emitted.filter(
      m => m.type === 'control_response',
    ) as Array<{
      response?: {
        subtype?: string
        request_id?: string
        response?: Record<string, unknown>
      }
    }>
    const responseById = new Map(
      controlResponses.map(r => [r.response?.request_id, r.response]),
    )

    expect(responseById.get('req-mode')?.subtype).toBe('success')
    expect(appState.toolPermissionContext.mode).toBe('acceptEdits')
    expect(responseById.get('req-think')?.subtype).toBe('success')
    expect(responseById.get('req-int')?.subtype).toBe('success')
    expect(responseById.get('req-int')?.response).toMatchObject({
      still_queued: [],
      turn: 'idle',
    })
    expect(responseById.get('req-end')?.subtype).toBe('success')
  })
})

describe('P1-1 adversarial review regressions (C1-C4, H2-H5, M3-M6, L1)', () => {
  test('C1: for-await break on result (and mid-turn break) does not deadlock or steal Turn 2 frames', async () => {
    let turn = 0
    const { engine } = createTestQueryEngine({
      hostEngineLog: () => {},
      queryFn: async function* () {
        const idx = ++turn
        yield makeAssistantFrame(`reply-${idx}`) as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    // Case 1: consumer breaks immediately upon receiving the terminal result frame
    let sawTurn1Result = false
    for await (const msg of engine.submitMessage('turn 1', { uuid: 'c1-1' })) {
      if (msg.type === 'result') {
        sawTurn1Result = true
        break
      }
    }
    expect(sawTurn1Result).toBe(true)

    // Turn 2 must run cleanly with zero deadlock and receive all of its frames
    const turn2 = await drainAsync(
      engine.submitMessage('turn 2', { uuid: 'c1-2' }),
    )
    expect(turn2.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'reply-2',
    })

    // Case 2: consumer breaks early (mid-turn before result), followed by Turn 3
    let sawInitOnly = false
    for await (const msg of engine.submitMessage('turn 3', { uuid: 'c1-3' })) {
      if (msg.type === 'system') {
        sawInitOnly = true
        break
      }
    }
    expect(sawInitOnly).toBe(true)

    const turn4 = await drainAsync(
      engine.submitMessage('turn 4', { uuid: 'c1-4' }),
    )
    expect(turn4.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'reply-4',
    })
    engine.close()
  })

  test('C2: abandoning an aborted turn without calling .return() (ACP nextSdkMessageOrAbort pattern) does not deadlock Turn 2', async () => {
    let call = 0
    const turn1Entered = Promise.withResolvers<void>()
    const { engine } = createTestQueryEngine({
      hostEngineLog: () => {},
      queryFn: async function* (params: QueryParams) {
        const idx = ++call
        if (idx === 1) {
          turn1Entered.resolve()
          const signal = params.toolUseContext.abortController.signal
          await new Promise<void>(resolve => {
            if (signal.aborted) {
              resolve()
              return
            }
            signal.addEventListener('abort', () => resolve(), { once: true })
          })
          return { reason: 'aborted_streaming' } as never
        }
        yield makeAssistantFrame(`after-abandon-${idx}`) as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    // Simulate ACP forwardSessionUpdates: pull init frame, start waiting for
    // next frame, abort via interrupt(), and abandon g1 WITHOUT calling g1.return()
    const g1 = engine.submitMessage('prompt 1', { uuid: 'c2-1' })
    const first = await g1.next()
    expect(first.done).toBe(false)
    const danglingNext = g1.next()
    await turn1Entered.promise
    await engine.interrupt('acp-cancel')

    // Immediately start Prompt 2 without ever calling g1.return()!
    const turn2 = await drainAsync(
      engine.submitMessage('prompt 2', { uuid: 'c2-2' }),
    )
    expect(turn2.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'after-abandon-2',
    })
    // Even the abandoned dangling next() resolves cleanly without rejecting
    await danglingNext
    engine.close()
  })

  test('C3: g1.return() before .next() cancels without executing and out-of-order g2 iteration never mixes frames', async () => {
    const executedPrompts: string[] = []
    const lifecycle: string[] = []
    const { engine } = createTestQueryEngine({
      onCommandLifecycle: (u, s) => lifecycle.push(`${u}:${s}`),
      hostEngineLog: () => {},
      queryFn: async function* (params: QueryParams) {
        const lastUser = [...params.messages]
          .reverse()
          .find(m => m.type === 'user' && !m.isMeta)
        const text =
          typeof lastUser?.message?.content === 'string'
            ? lastUser.message.content
            : 'unknown'
        executedPrompts.push(text)
        yield makeAssistantFrame(`echo:${text}`) as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    // Part 1: g1.return() BEFORE first .next() skips Turn A completely
    const g1 = engine.submitMessage('turn-A', { uuid: 'c3-a' })
    const g2 = engine.submitMessage('turn-B', { uuid: 'c3-b' })
    expect(engine.pendingTurnCount()).toBe(2)

    await g1.return()
    expect(engine.pendingTurnCount()).toBe(1)

    const framesB = await drainAsync(g2)
    expect(framesB.find(m => m.type === 'result')).toMatchObject({
      result: 'echo:turn-B',
    })
    expect(executedPrompts).toEqual(['turn-B'])
    expect(engine.turnCount()).toBe(1)
    expect(lifecycle).toEqual([
      'c3-a:queued',
      'c3-b:queued',
      'c3-a:cancelled',
      'c3-b:started',
      'c3-b:completed',
    ])

    // Part 2: out-of-order iteration (g4 drained BEFORE g3) keeps frames strictly isolated
    const g3 = engine.submitMessage('turn-C', { uuid: 'c3-c' })
    const g4 = engine.submitMessage('turn-D', { uuid: 'c3-d' })
    const framesD = await drainAsync(g4)
    const framesC = await drainAsync(g3)

    expect(framesD.find(m => m.type === 'result')).toMatchObject({
      result: 'echo:turn-D',
    })
    expect(framesC.find(m => m.type === 'result')).toMatchObject({
      result: 'echo:turn-C',
    })
    expect(executedPrompts).toEqual(['turn-B', 'turn-C', 'turn-D'])

    // Part 3: hostEngine.return() discards queued submitted turns cleanly without hanging
    const g5 = engine.submitMessage('turn-E', { uuid: 'c3-e' })
    const g6 = engine.submitMessage('turn-F', { uuid: 'c3-f' })
    await engine.hostEngine.return()
    expect(await drainAsync(g5)).toEqual([])
    expect(await drainAsync(g6)).toEqual([])
    expect(executedPrompts).toEqual(['turn-B', 'turn-C', 'turn-D'])

    // Also verify hostEngine.return() BEFORE any turn ever starts on a fresh engine
    const { engine: freshEngine } = createTestQueryEngine({
      hostEngineLog: () => {},
      queryFn: async function* () {
        yield makeAssistantFrame('should-not-run') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })
    const gFresh = freshEngine.submitMessage('never-started', {
      uuid: 'c3-fresh',
    })
    await freshEngine.hostEngine.return()
    expect(await drainAsync(gFresh)).toEqual([])
    expect(freshEngine.turnCount()).toBe(0)
  })

  test('C4: setModel alias (sonnet/opus/default) normalizes permissionLayers to resolved concrete model ID', async () => {
    const observedContexts: ToolUseContext[] = []
    const { engine } = createTestQueryEngine({
      hostEngineLog: () => {},
      queryFn: async function* (params: QueryParams) {
        observedContexts.push(params.toolUseContext)
        yield makeAssistantFrame('ok') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    const expectedSonnet = parseUserSpecifiedModel('sonnet')
    engine.setModel('sonnet')
    const frames1 = await drainAsync(engine.submitMessage('use sonnet alias'))
    const ctx1 = observedContexts[0]!
    expect(getMainLoopModelFromLayers(ctx1)).toBe(expectedSonnet)
    expect(getMainLoopModelFromLayers(ctx1)).not.toBe('sonnet')
    expect(ctx1.permissionLayers).toEqual([
      { kind: 'model', mainLoopModel: expectedSonnet },
    ])
    const init1 = frames1.find(
      m =>
        m.type === 'system' && (m as { subtype?: string }).subtype === 'init',
    ) as { model?: string } | undefined
    expect(init1?.model).toBe(expectedSonnet)

    engine.setModel('default')
    await drainAsync(engine.submitMessage('use default alias'))
    const ctx2 = observedContexts[1]!
    expect(getMainLoopModelFromLayers(ctx2)).not.toBe('default')
    const modelLayer2 = ctx2.permissionLayers?.find(
      (l): l is { kind: 'model'; mainLoopModel: string } => l.kind === 'model',
    )
    expect(modelLayer2?.mainLoopModel).not.toBe('default')
    engine.close()
  })

  test('H3: uncaught throw inside queryFn propagates out of submitMessage() and leaves Turn 2 healthy', async () => {
    let calls = 0
    const lifecycle: string[] = []
    const fatalErr = new Error('fatal uncaught query failure')
    const { engine } = createTestQueryEngine({
      onCommandLifecycle: (u, s) => lifecycle.push(`${u}:${s}`),
      hostEngineLog: () => {},
      queryFn: async function* () {
        calls++
        if (calls === 1) {
          throw fatalErr
        }
        yield makeAssistantFrame('recovered-turn-2') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    let caught: unknown
    try {
      await drainAsync(engine.submitMessage('boom', { uuid: 'h3-1' }))
    } catch (err) {
      caught = err
    }
    expect(caught).toBe(fatalErr)
    expect(lifecycle).toEqual(['h3-1:queued', 'h3-1:started', 'h3-1:cancelled'])

    // Subsequent turn still executes cleanly
    const turn2 = await drainAsync(
      engine.submitMessage('recover', { uuid: 'h3-2' }),
    )
    expect(turn2.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'recovered-turn-2',
    })
    engine.close()
  })

  test('H4: idle QueryEngine.interrupt() does not poison subsequent submitMessage() turns', async () => {
    const observedAborted: boolean[] = []
    const { engine } = createTestQueryEngine({
      hostEngineLog: () => {},
      queryFn: async function* (params: QueryParams) {
        observedAborted.push(
          params.toolUseContext.abortController.signal.aborted,
        )
        yield makeAssistantFrame('unpoisoned-ok') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    // Idle interrupt (even twice!) must not poison subsequent turns
    const receipt1 = await engine.interrupt('idle-1')
    const receipt2 = await engine.interrupt('idle-2')
    expect(receipt1).toEqual({ still_queued: [] })
    expect(receipt2).toEqual({ still_queued: [] })

    const frames = await drainAsync(
      engine.submitMessage('after idle interrupt'),
    )
    expect(observedAborted).toEqual([false])
    expect(frames.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'unpoisoned-ok',
    })
    engine.close()

    // Externally-supplied config.abortController must also remain un-aborted on idle interrupt
    const externalAc = new AbortController()
    const { engine: extEngine } = createTestQueryEngine({
      abortController: externalAc,
      hostEngineLog: () => {},
      queryFn: async function* () {
        yield makeAssistantFrame('ext-ok') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })
    await extEngine.interrupt('idle-ext')
    expect(externalAc.signal.aborted).toBe(false)
    const extFrames = await drainAsync(
      extEngine.submitMessage('after ext idle'),
    )
    expect(extFrames.find(m => m.type === 'result')).toMatchObject({
      result: 'ext-ok',
    })
    extEngine.close()
  })

  test('M4: HostEngine suppresses duplicate mid-loop result yield and prefers error envelope on post-result throw', async () => {
    // Part 1: double result frame yields ONLY ONE terminal result after finally cleanup
    let finallyRan = false
    const he1 = createHostEngine({
      log: () => {},
      runTurn: async function* () {
        try {
          yield { type: 'assistant', text: 'body' }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'first-stale',
          }
          yield {
            type: 'result',
            subtype: 'success',
            is_error: false,
            result: 'second-final',
          }
          return { reason: 'completed' }
        } finally {
          finallyRan = true
        }
      },
    })
    he1.dispatch({ type: 'turn', uuid: 'm4-double' })
    he1.close()
    const frames1: unknown[] = []
    let finallyRanWhenResultArrived = false
    for await (const frame of he1) {
      if (
        frame &&
        typeof frame === 'object' &&
        (frame as { type?: string }).type === 'result'
      ) {
        finallyRanWhenResultArrived = finallyRan
      }
      frames1.push(frame)
    }
    const results1 = frames1.filter(
      f =>
        f &&
        typeof f === 'object' &&
        (f as { type?: string }).type === 'result',
    )
    expect(results1).toHaveLength(1)
    expect(results1[0]).toMatchObject({ result: 'second-final' })
    expect(finallyRanWhenResultArrived).toBe(true)

    // Part 2: throw AFTER yielding a success result emits error_during_execution instead of stale success
    const he2 = createHostEngine({
      log: () => {},
      runTurn: async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'stale-success',
        }
        throw new Error('post-result crash')
      },
    })
    he2.dispatch({ type: 'turn', uuid: 'm4-throw' })
    he2.close()
    const frames2 = await drainAsync(he2)
    const results2 = frames2.filter(
      f =>
        f &&
        typeof f === 'object' &&
        (f as { type?: string }).type === 'result',
    )
    expect(results2).toHaveLength(1)
    expect(results2[0]).toMatchObject({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      errors: ['post-result crash'],
    })
  })

  test('M5: direct qe.hostEngine.setModel(null) and setMaxThinkingTokens(null) clear config fallback', async () => {
    const observedContexts: ToolUseContext[] = []
    const { engine } = createTestQueryEngine({
      userSpecifiedModel: 'claude-opus-4-7',
      thinkingConfig: { type: 'enabled', budgetTokens: 2048 },
      hostEngineLog: () => {},
      queryFn: async function* (params: QueryParams) {
        observedContexts.push(params.toolUseContext)
        yield makeAssistantFrame('ok') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    // Turn 1 sees initial config values
    await drainAsync(engine.submitMessage('turn 1'))
    expect(getMainLoopModelFromLayers(observedContexts[0]!)).toBe(
      'claude-opus-4-7',
    )
    expect(getThinkingConfigFromLayers(observedContexts[0]!)).toEqual({
      type: 'enabled',
      budgetTokens: 2048,
    })

    // Clear BOTH directly through qe.hostEngine (bypassing QueryEngine wrapper methods)
    await engine.hostEngine.setModel(null)
    await engine.hostEngine.setMaxThinkingTokens(null)
    await drainAsync(engine.submitMessage('turn 2'))

    // Must no longer fall back to stale config.userSpecifiedModel or config.thinkingConfig
    expect(getMainLoopModelFromLayers(observedContexts[1]!)).not.toBe(
      'claude-opus-4-7',
    )
    expect(getThinkingConfigFromLayers(observedContexts[1]!)).not.toEqual({
      type: 'enabled',
      budgetTokens: 2048,
    })
    engine.close()
  })

  test('M6: dynamic getSessionId reflects session rotation and direct qe.hostEngine iteration preserves boundSession ALS', async () => {
    // Part 1: standalone createHostEngine dynamic getSessionId
    let liveSid = 'sid-initial'
    const he = createHostEngine({
      getSessionId: () => liveSid,
      log: () => {},
      runTurn: async function* () {
        yield {
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'hi' }] },
        }
        return { reason: 'completed' }
      },
    })
    he.dispatch({ type: 'turn', uuid: 'u-before' })
    const preFrames: unknown[] = []
    for (let i = 0; i < 10; i++) {
      const step = await he.next()
      if (step.done) break
      preFrames.push(step.value)
      if ((step.value as { type?: string })?.type === 'result') break
    }
    expect(
      preFrames.find(f => (f as { type?: string })?.type === 'result'),
    ).toMatchObject({ session_id: 'sid-initial' })

    liveSid = 'sid-rotated-after-clear'
    he.dispatch({ type: 'turn', uuid: 'u-after' })
    he.close()
    const postFrames = await drainAsync(he)
    expect(
      postFrames.filter(
        f => (f as { type?: string })?.type === 'command_lifecycle',
      ),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command_uuid: 'u-after',
          state: 'completed',
          session_id: 'sid-rotated-after-clear',
        }),
      ]),
    )
    expect(
      postFrames.find(f => (f as { type?: string })?.type === 'result'),
    ).toMatchObject({ session_id: 'sid-rotated-after-clear' })

    // Part 2: QueryEngine direct hostEngine iteration outside runWithSession stays inside boundSession ALS & sees regenerated sessionId
    const lifecycleAlsObservations: Array<{ active: boolean; sid: string }> = []
    const { engine } = createTestQueryEngine({
      onCommandLifecycle: () => {
        lifecycleAlsObservations.push({
          active: hasActiveSessionAls(),
          sid: String(getSessionId()),
        })
      },
      hostEngineLog: () => {},
      queryFn: async function* () {
        yield makeAssistantFrame('als-ok') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    const boundSession = engine.getBoundSession()!
    expect(boundSession).toBeDefined()
    expect(hasActiveSessionAls()).toBe(false)

    // Rotate session ID inside boundSession (simulating /clear)
    const rotatedSid = runWithSession(boundSession, () =>
      regenerateSessionId({ setCurrentAsParent: false }),
    )

    // Drive qe.hostEngine directly from OUTSIDE runWithSession
    const inputP = engine.hostEngine.streamInput(
      (async function* () {
        yield {
          type: 'user',
          uuid: 'm6-direct',
          message: { role: 'user', content: 'check als' },
        }
      })(),
    )
    const directFrames = await drainAsync(engine.hostEngine)
    await inputP

    expect(lifecycleAlsObservations.length).toBeGreaterThanOrEqual(3)
    for (const obs of lifecycleAlsObservations) {
      expect(obs.active).toBe(true)
      expect(obs.sid).toBe(rotatedSid)
    }
    const lcFrames = directFrames.filter(
      f =>
        f &&
        typeof f === 'object' &&
        (f as { type?: string }).type === 'command_lifecycle',
    ) as Array<{ session_id?: string }>
    expect(lcFrames.length).toBeGreaterThanOrEqual(3)
    for (const f of lcFrames) {
      expect(f.session_id).toBe(rotatedSid)
    }
  })

  test('M3: headless print command_lifecycle deferral holds terminal events until heldBackResult flushes', () => {
    const emitted: string[] = []
    setCommandLifecycleListener((uuid, state) => {
      emitted.push(`${uuid}:${state}`)
    })
    try {
      const fakeCtx = {
        heldBackResult: { type: 'result' },
      } as unknown as HeadlessStreamingContext

      // Non-terminal states emit immediately even while heldBackResult is set
      handlePrintHostCommandLifecycle(fakeCtx, 'u-hold', 'queued')
      handlePrintHostCommandLifecycle(fakeCtx, 'u-hold', 'started')
      expect(emitted).toEqual(['u-hold:queued', 'u-hold:started'])

      // Terminal completed/cancelled defers while heldBackResult !== null
      handlePrintHostCommandLifecycle(fakeCtx, 'u-hold', 'completed')
      expect(emitted).toEqual(['u-hold:queued', 'u-hold:started'])

      // Flushing after heldBackResult releases delivers the terminal lifecycle
      fakeCtx.heldBackResult = null
      flushDeferredPrintTerminalCommandLifecycles(fakeCtx)
      expect(emitted).toEqual([
        'u-hold:queued',
        'u-hold:started',
        'u-hold:completed',
      ])
    } finally {
      setCommandLifecycleListener(null)
    }
  })

  test('H2, H5, L1 wiring invariants across headless print control plane', () => {
    const printDir = join(import.meta.dir, '../../cli/print')
    const remoteHandlersSrc = readFileSync(
      join(printDir, 'remoteAndSessionControlHandlers.ts'),
      'utf8',
    )
    const streamingSessionSrc = readFileSync(
      join(printDir, 'streamingSession.ts'),
      'utf8',
    )
    const backgroundLoopsSrc = readFileSync(
      join(printDir, 'backgroundLoops.ts'),
      'utf8',
    )
    const turnDrainSrc = readFileSync(join(printDir, 'turnDrain.ts'), 'utf8')
    const turnRunnerSrc = readFileSync(join(printDir, 'turnRunner.ts'), 'utf8')

    // H2: workSecretSession.applyModelPick + initReplBridge onSetModel / onSetMaxThinkingTokens / onInterrupt
    expect(
      remoteHandlersSrc.match(
        /streamCtx\.queryEngine\.setModel\(decision\.model\)/g,
      )?.length,
    ).toBeGreaterThanOrEqual(2)
    expect(remoteHandlersSrc).toContain(
      'streamCtx.queryEngine.setMaxThinkingTokens(maxTokens)',
    )
    expect(remoteHandlersSrc).toContain(
      "streamCtx.hostEngine.interrupt('remote-cancel')",
    )

    // H5: end_session / closed-gate guards in turnDrain and turnRunner
    expect(turnDrainSrc).toContain('streamCtx.hostEngine.isClosed()')
    expect(turnDrainSrc).toContain(
      'streamCtx.rapidFollowupDrain.endSessionRequested',
    )
    expect(turnRunnerSrc).toContain('!streamCtx.hostEngine.isClosed()')
    expect(turnRunnerSrc).toContain(
      '!streamCtx.rapidFollowupDrain.endSessionRequested',
    )

    // L1: setPermissionModeChangedListener registered after streamCtx init (no TDZ) and mirrored in UDS_INBOX listener
    const streamCtxDeclIdx = streamingSessionSrc.indexOf(
      'const streamCtx: HeadlessStreamingContext = {',
    )
    const modeListenerIdx = streamingSessionSrc.indexOf(
      'setPermissionModeChangedListener(',
    )
    expect(streamCtxDeclIdx).toBeGreaterThan(-1)
    expect(modeListenerIdx).toBeGreaterThan(streamCtxDeclIdx)
    expect(backgroundLoopsSrc).toContain(
      'streamCtx.hostEngine.setPermissionMode(newMode)',
    )
  })
})

describe('Final audit P1-1 control-plane fixes (H1-H3, M4-M6, Low #9-#10)', () => {
  test('H1: setModel("default") resolves via getDefaultMainLoopModel() even when ANTHROPIC_MODEL is set, and whitespace-only spec falls back cleanly', async () => {
    const origAnthropicModel = process.env.ANTHROPIC_MODEL
    const observedContexts: ToolUseContext[] = []
    try {
      process.env.ANTHROPIC_MODEL = 'claude-haiku-4-5'
      const expectedDefault = getDefaultMainLoopModel()
      const expectedEnvModel = parseUserSpecifiedModel('claude-haiku-4-5')
      expect(expectedDefault).not.toBe(expectedEnvModel)

      const { engine } = createTestQueryEngine({
        userSpecifiedModel: '   ',
        hostEngineLog: () => {},
        queryFn: async function* (params: QueryParams) {
          observedContexts.push(params.toolUseContext)
          yield makeAssistantFrame('h1-ok') as never
          return { reason: 'completed' } as never
        } as FakeQueryFn,
      })

      // Turn 1: whitespace-only config.userSpecifiedModel falls back to getMainLoopModel() (ANTHROPIC_MODEL) rather than ''
      await drainAsync(engine.submitMessage('whitespace config'))
      expect(getMainLoopModelFromLayers(observedContexts[0]!)).toBe(
        expectedEnvModel,
      )

      // Turn 2: setModel('default') resolves via getDefaultMainLoopModel() (NOT getMainLoopModel()/ANTHROPIC_MODEL!)
      engine.setModel('default')
      const turn2 = await drainAsync(engine.submitMessage('explicit default'))
      const init2 = turn2.find(
        m =>
          m.type === 'system' && (m as { subtype?: string }).subtype === 'init',
      ) as { model?: string } | undefined
      expect(init2?.model).toBe(expectedDefault)
      expect(getMainLoopModelFromLayers(observedContexts[1]!)).toBe(
        expectedDefault,
      )
      expect(observedContexts[1]!.permissionLayers).toEqual([
        { kind: 'model', mainLoopModel: expectedDefault },
      ])

      // Turn 3: whitespace-only setModel('   ') drops empty model layer instead of resolving to ''
      engine.setModel('   ')
      await drainAsync(engine.submitMessage('whitespace sticky'))
      expect(getMainLoopModelFromLayers(observedContexts[2]!)).toBe(
        expectedEnvModel,
      )
      expect(observedContexts[2]!.permissionLayers).toBeUndefined()

      engine.close()
    } finally {
      if (origAnthropicModel === undefined) {
        delete process.env.ANTHROPIC_MODEL
      } else {
        process.env.ANTHROPIC_MODEL = origAnthropicModel
      }
    }
  })

  test('H2: mixing direct hostEngine iteration / raw dispatch with submitMessage() never deadlocks, drops frames, or races on generator.next()', async () => {
    const executed: string[] = []
    const turn1Gate = Promise.withResolvers<void>()
    const turn1Started = Promise.withResolvers<void>()
    let turnIndex = 0
    const { engine } = createTestQueryEngine({
      hostEngineLog: () => {},
      queryFn: async function* (params: QueryParams) {
        const idx = ++turnIndex
        const lastUser = [...params.messages]
          .reverse()
          .find(m => m.type === 'user' && !m.isMeta)
        const text =
          typeof lastUser?.message?.content === 'string'
            ? lastUser.message.content
            : `turn-${idx}`
        executed.push(text)
        if (text === 'concurrent-t1') {
          turn1Started.resolve()
          await turn1Gate.promise
        }
        yield makeAssistantFrame(`reply:${text}`) as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    // Part 1: submit t1 via submitMessage(), consume t1 directly via hostEngine.next(), then submit & drain t2
    const g1 = engine.submitMessage('direct-consumed-t1', { uuid: 'h2-1' })
    const directFrames1: unknown[] = []
    while (true) {
      const step = await engine.hostEngine.next()
      if (step.done) break
      directFrames1.push(step.value)
      if (
        step.value &&
        typeof step.value === 'object' &&
        (step.value as { type?: string }).type === 'result'
      ) {
        break
      }
    }
    expect(
      directFrames1.some(
        f =>
          f &&
          typeof f === 'object' &&
          (f as { type?: string }).type === 'result' &&
          (f as { result?: string }).result === 'reply:direct-consumed-t1',
      ),
    ).toBe(true)
    // Unused g1 resolves cleanly without hanging
    expect(await drainAsync(g1)).toEqual([])

    const frames2 = await drainAsync(
      engine.submitMessage('submitted-t2', { uuid: 'h2-2' }),
    )
    expect(frames2.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'reply:submitted-t2',
    })

    // Part 2: raw dispatch ahead of submitMessage() — pumpSubmittedTurns advances cleanly past RAW_TURN_MARKER
    engine.hostEngine.dispatch({
      type: 'turn',
      uuid: 'h2-raw',
      message: 'raw-before-submit',
    })
    const frames3 = await drainAsync(
      engine.submitMessage('after-raw-t3', { uuid: 'h2-3' }),
    )
    expect(frames3.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'reply:after-raw-t3',
    })

    // Part 3: concurrent hostEngine.next() while submitMessage() is pumping must NOT steal t1's frames
    const pConcurrent = drainAsync(
      engine.submitMessage('concurrent-t1', { uuid: 'h2-c1' }),
    )
    await turn1Started.promise
    engine.hostEngine.dispatch({
      type: 'turn',
      uuid: 'h2-raw-after',
      message: 'raw-after-concurrent',
    })
    // Pull directly via hostEngine.next() while concurrent-t1 is still in flight
    const directNextP = engine.hostEngine.next()
    turn1Gate.resolve()

    const concurrentFrames = await pConcurrent
    expect(concurrentFrames.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'reply:concurrent-t1',
    })

    // Now finish draining the queued raw-after-concurrent turn directly
    engine.close()
    const firstAfter = await directNextP
    const restAfter = await drainAsync(engine.hostEngine)
    const allAfter = [
      ...(firstAfter.done ? [] : [firstAfter.value]),
      ...restAfter,
    ]
    expect(
      allAfter.some(
        f =>
          f &&
          typeof f === 'object' &&
          (f as { type?: string }).type === 'result' &&
          (f as { result?: string }).result === 'reply:raw-after-concurrent',
      ),
    ).toBe(true)
    expect(executed).toEqual([
      'direct-consumed-t1',
      'submitted-t2',
      'raw-before-submit',
      'after-raw-t3',
      'concurrent-t1',
      'raw-after-concurrent',
    ])
  })

  test('H3: external config.abortController is never poisoned on busy interrupt(), idle submitMessage() refreshes getAbortSignal(), and prepareTurn interrupts are never swallowed', async () => {
    // Part 1: external config.abortController during busy interrupt()
    const externalAc = new AbortController()
    const lifecycle: string[] = []
    const observedReasons: Array<string | undefined> = []
    const turn1Started = Promise.withResolvers<void>()
    let call = 0

    const { engine: extQe } = createTestQueryEngine({
      abortController: externalAc,
      onCommandLifecycle: (u, s) => lifecycle.push(`${u}:${s}`),
      hostEngineLog: () => {},
      queryFn: async function* (params: QueryParams) {
        const idx = ++call
        const sig = params.toolUseContext.abortController.signal
        if (idx === 1) {
          turn1Started.resolve()
          await new Promise<void>(resolve => {
            if (sig.aborted) {
              resolve()
              return
            }
            sig.addEventListener('abort', () => resolve(), { once: true })
          })
          observedReasons.push(getAbortReasonMessage(sig.reason))
          return { reason: 'aborted_streaming' } as never
        }
        observedReasons.push(
          sig.aborted ? getAbortReasonMessage(sig.reason) : undefined,
        )
        yield makeAssistantFrame(`ext-ok-${idx}`) as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    const p1 = drainAsync(extQe.submitMessage('busy-1', { uuid: 'ext-1' }))
    const p2 = drainAsync(extQe.submitMessage('queued-2', { uuid: 'ext-2' }))
    await turn1Started.promise

    const receipt = await extQe.interrupt('busy-user')
    expect(receipt).toEqual({ still_queued: ['ext-2'] })
    expect(externalAc.signal.aborted).toBe(false)

    const [out1, out2] = await Promise.all([p1, p2])
    expect(out1.some(m => m.type === 'result')).toBe(true)
    expect(out2.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'ext-ok-2',
    })

    // Future turn after busy interrupt also runs cleanly
    const out3 = await drainAsync(
      extQe.submitMessage('future-3', { uuid: 'ext-3' }),
    )
    expect(out3.find(m => m.type === 'result')).toMatchObject({
      subtype: 'success',
      is_error: false,
      result: 'ext-ok-3',
    })
    expect(externalAc.signal.aborted).toBe(false)
    expect(observedReasons).toEqual(['busy-user', undefined, undefined])
    expect(lifecycle).toEqual([
      'ext-1:queued',
      'ext-2:queued',
      'ext-1:started',
      'ext-1:cancelled',
      'ext-2:started',
      'ext-2:completed',
      'ext-3:queued',
      'ext-3:started',
      'ext-3:completed',
    ])
    extQe.close()

    // Part 2: internally-owned abortController refreshes getAbortSignal() immediately on submitMessage() after idle interrupt
    const { engine: ownedQe } = createTestQueryEngine({
      hostEngineLog: () => {},
      queryFn: async function* () {
        yield makeAssistantFrame('owned-ok') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })
    await ownedQe.interrupt('idle-owned')
    expect(ownedQe.getAbortSignal().aborted).toBe(true)
    const nextGen = ownedQe.submitMessage('fresh-after-idle')
    // Must already be non-aborted BEFORE nextGen.next() runs
    expect(ownedQe.getAbortSignal().aborted).toBe(false)
    const nextFrames = await drainAsync(nextGen)
    expect(nextFrames.find(m => m.type === 'result')).toMatchObject({
      result: 'owned-ok',
    })
    ownedQe.close()

    // Part 3: interrupt arriving during async prepareTurn (before runTurn starts) is NOT swallowed
    const prepareEntered = Promise.withResolvers<void>()
    const releasePrepare = Promise.withResolvers<void>()
    const prepareObserved: Array<{ aborted: boolean; reason?: string }> = []
    const prepareLifecycle: string[] = []
    let prepareCall = 0
    const he = createHostEngine({
      onCommandLifecycle: (u, s) => prepareLifecycle.push(`${u}:${s}`),
      log: () => {},
      prepareTurn: async intent => {
        if (++prepareCall === 1) {
          prepareEntered.resolve()
          await releasePrepare.promise
        }
        return intent
      },
      runTurn: async function* (_p, ac) {
        prepareObserved.push({
          aborted: ac.signal.aborted,
          reason: ac.signal.aborted
            ? getAbortReasonMessage(ac.signal.reason)
            : undefined,
        })
        if (ac.signal.aborted) {
          return { reason: 'aborted_streaming' }
        }
        yield { type: 'assistant', message: { content: 'prep-ok' } }
        return { reason: 'completed' }
      },
    })
    he.dispatch({ type: 'turn', uuid: 'prep-1', message: 'one' })
    he.dispatch({ type: 'turn', uuid: 'prep-2', message: 'two' })
    const pump = drainAsync(he)
    await prepareEntered.promise

    const prepReceipt = await he.interrupt('during-prepare')
    expect(prepReceipt).toEqual({ still_queued: ['prep-2'] })
    releasePrepare.resolve()
    he.close()
    await pump

    expect(prepareObserved).toEqual([
      { aborted: true, reason: 'during-prepare' },
      { aborted: false, reason: undefined },
    ])
    expect(prepareLifecycle).toEqual([
      'prep-1:queued',
      'prep-2:queued',
      'prep-1:started',
      'prep-1:cancelled',
      'prep-2:started',
      'prep-2:completed',
    ])
  })

  test('M4 & Low #9: hostEngine.return() preserves cancelled lifecycle for pre-cancelled turns, [Symbol.asyncDispose]() cleans unstarted engines, and runTurn setup throws propagate', async () => {
    // Part 1: started engine with pre-cancelled g2 + hostEngine.return() emits 'cancelled', NOT 'discarded'
    const lifecycle: string[] = []
    const { engine } = createTestQueryEngine({
      onCommandLifecycle: (u, s) => lifecycle.push(`${u}:${s}`),
      hostEngineLog: () => {},
      queryFn: async function* () {
        yield makeAssistantFrame('m4-turn-1') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })

    // Complete Turn 1 so Ne() is active (started)
    await drainAsync(engine.submitMessage('turn 1', { uuid: 'm4-1' }))

    // Queue Turn 2 & Turn 3; pre-cancel Turn 2 before start, leave Turn 3 queued
    const g2 = engine.submitMessage('turn 2', { uuid: 'm4-2' })
    const g3 = engine.submitMessage('turn 3', { uuid: 'm4-3' })
    await g2.return()

    await engine.hostEngine.return()
    expect(await drainAsync(g3)).toEqual([])
    expect(lifecycle).toEqual([
      'm4-1:queued',
      'm4-1:started',
      'm4-1:completed',
      'm4-2:queued',
      'm4-3:queued',
      'm4-2:cancelled',
      'm4-3:discarded',
    ])

    // Part 2: [Symbol.asyncDispose]() on a never-started engine closes queued submitted entries cleanly
    const { engine: unstarted } = createTestQueryEngine({
      hostEngineLog: () => {},
      queryFn: async function* () {
        yield makeAssistantFrame('never') as never
        return { reason: 'completed' } as never
      } as FakeQueryFn,
    })
    const gUnstarted = unstarted.submitMessage('unstarted', {
      uuid: 'm4-unstarted',
    })
    await unstarted.hostEngine[Symbol.asyncDispose]()
    expect(await drainAsync(gUnstarted)).toEqual([])
    expect(unstarted.turnCount()).toBe(0)

    // Part 3 (Low #9): throw inside resolveExternalAbortController propagates out of submitTurn()
    const setupError = new Error('resolveExternalAbortController boom')
    const plane = createQueryEngineHostControlPlane<
      { uuid?: string; shouldQuery?: boolean; origin?: unknown },
      { type: string }
    >({
      getSessionId: () => 'sid-low9',
      getReadFileState: () => createFileStateCacheWithSizeLimit(8),
      resolveExternalAbortController: () => {
        throw setupError
      },
      defaultAlsScope: {
        runInScope: fn => fn(),
        bindGenerator: createGen => createGen(),
      },
      log: () => {},
      executeTurn: async function* () {
        yield { type: 'assistant' }
        return { reason: 'completed' }
      },
    })
    let caught: unknown
    try {
      await drainAsync(
        plane.submitTurn({ prompt: 'boom', options: { uuid: 'low9-1' } }),
      )
    } catch (err) {
      caught = err
    }
    expect(caught).toBe(setupError)
    plane.hostEngine.close()
  })

  test('M5, M6, Low #10 wiring invariants: heldBackResult drains SDK events before pendingSuggestion, batchTerminalState aligns with HostEngine, and replHostEngine uses dynamic getSessionId', () => {
    const printDir = join(import.meta.dir, '../../cli/print')
    const turnRunnerSrc = readFileSync(join(printDir, 'turnRunner.ts'), 'utf8')
    const turnDrainSrc = readFileSync(join(printDir, 'turnDrain.ts'), 'utf8')
    const replHostEngineSrc = readFileSync(
      join(import.meta.dir, '../../screens/repl/replHostEngine.ts'),
      'utf8',
    )

    // M5: drainPrintSdkEvents immediately after flushDeferredPrintTerminalCommandLifecycles before pendingSuggestion
    const heldBlockStart = turnRunnerSrc.indexOf(
      'if (streamCtx.heldBackResult)',
    )
    expect(heldBlockStart).toBeGreaterThan(-1)
    const heldBlock = turnRunnerSrc.slice(heldBlockStart, heldBlockStart + 2500)
    const flushIdx = heldBlock.indexOf(
      'flushDeferredPrintTerminalCommandLifecycles(streamCtx)',
    )
    const drainIdx = heldBlock.indexOf(
      'streamCtx.drainPrintSdkEvents()',
      flushIdx,
    )
    const suggestionIdx = heldBlock.indexOf(
      'if (streamCtx.suggestionState.pendingSuggestion)',
    )
    expect(flushIdx).toBeGreaterThan(-1)
    expect(drainIdx).toBeGreaterThan(flushIdx)
    expect(suggestionIdx).toBeGreaterThan(drainIdx)

    // M6: batchTerminalState delegates directly to resolveTurnLifecycleState without lastResultIsError override
    expect(turnDrainSrc).toContain(
      'const batchTerminalState: CommandLifecycleState = resolveTurnLifecycleState(',
    )
    expect(turnDrainSrc).not.toContain(
      'drainState.lastDispatchAborted || lastResultIsError',
    )

    // Low #10: replHostEngine uses dynamic getSessionId so /clear updates session_id
    expect(replHostEngineSrc).toContain('getSessionId: () => getSessionId()')
    expect(replHostEngineSrc).not.toContain('sessionId: getSessionId()')
  })
})

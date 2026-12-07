import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createBridgeSideQuestionHandler,
  handleServerControlRequest,
} from '../bridgeMessaging.js'
import {
  findFirstUnmetReadyIdleCondition,
  formatReadyIdleLine,
  isSandboxedEnterprisePrintSkip,
  PreTurnInterruptSparesTracker,
  ReadyIdleMonitor,
  SendNowAndDrainLatch,
  shouldEnableReadyIdleMonitor,
  waitForPendingMcpServer,
  writeReadyIdle,
} from '../../cli/print/wave337PrintRuntime.js'
import type { MCPServerConnection } from '../../services/mcp/types.js'
import { projectEnterpriseAdminConsoleMcpPolicy } from '../../services/mcp/config.js'
import { scanAsyncAgentsFromMessages } from '../../utils/orphanAgentResume.js'
import {
  abortPendingHeadlessPluginFetches,
  installPluginsForHeadless,
  scheduleHeadlessBackgroundPluginFetch,
} from '../../utils/plugins/headlessPluginInstall.js'
import {
  buildExplicitLastPromptEntry,
  snapshotParentTranscript,
} from '../../daemon/snapshotParentTranscript.js'
import { sliceMessagesExcludingBackgroundCommand } from '../../commands/background/background.js'
import {
  emitModToolActivityHeartbeat,
  setModToolActivityHeartbeat,
} from '../../utils/plugins/functionHooks/runtimeWave337.js'
import { CCRClient } from '../../cli/transports/ccrClient.js'

const SRC_ROOT = join(import.meta.dir, '../..')

afterEach(() => {
  setModToolActivityHeartbeat(undefined)
})

describe('Lane 2 Wave 337 alignment fixes (#60, #152, #163, #176, #182, #195, #202, #203, #390, #54, #77, #89)', () => {
  test('#60: /background slices pre-command leafUuid and wires snapshotParentTranscript + explicit last-prompt into handoff', async () => {
    const { messages, leafUuid } = sliceMessagesExcludingBackgroundCommand([
      { uuid: 'u1', type: 'user', message: { content: 'build feature' } },
      { uuid: 'a1', type: 'assistant', message: { content: 'working on it' } },
      {
        uuid: 'u2',
        type: 'user',
        message: { content: '<command-name>/background</command-name>' },
      },
    ])
    expect(messages.map(m => m.uuid)).toEqual(['u1', 'a1'])
    expect(leafUuid).toBe('a1')

    // Verify snapshotParentTranscript writes explicit last-prompt trailer cleanly
    const tmpDir = mkdtempSync(join(tmpdir(), 'lane2-bg-snap-'))
    try {
      const sourcePath = join(tmpDir, 'parent.jsonl')
      writeFileSync(
        sourcePath,
        `${JSON.stringify({ uuid: 'u1', type: 'user' })}\n${JSON.stringify({ uuid: 'a1', type: 'assistant' })}\n`,
        'utf8',
      )
      const destPath = join(tmpDir, 'parent-snapshot.jsonl')
      const entry = buildExplicitLastPromptEntry('sess-parent-1', leafUuid!)
      expect(entry).toEqual({
        type: 'last-prompt',
        sessionId: 'sess-parent-1',
        leafUuid: 'a1',
        explicit: true,
      })
      const writtenPath = await snapshotParentTranscript({
        sourcePath,
        targetJobId: 'abcd1234',
        destPath,
        required: entry ? [entry] : [],
      })
      expect(writtenPath).toBe(destPath)
      const lines = readFileSync(destPath, 'utf8')
        .split('\n')
        .filter(line => line.trim().length > 0)
        .map(line => JSON.parse(line) as Record<string, unknown>)
      expect(lines.at(-1)).toEqual({
        type: 'last-prompt',
        sessionId: 'sess-parent-1',
        leafUuid: 'a1',
        explicit: true,
      })
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }

    // Verify background.tsx passes leafUuid into BackgroundAndExit & BackgroundWithPrompt
    const bgSrc = readFileSync(
      join(SRC_ROOT, 'commands/background/background.tsx'),
      'utf8',
    )
    expect(bgSrc).toContain(
      'const { messages, leafUuid } = sliceMessagesExcludingBackgroundCommand(',
    )
    expect(bgSrc).toContain('leafUuid={leafUuid}')

    // Verify BackgroundAndExit.tsx snapshots parent transcript before submitDispatch
    const exitSrc = readFileSync(
      join(SRC_ROOT, 'components/BackgroundAndExit.tsx'),
      'utf8',
    )
    expect(exitSrc).toContain('buildExplicitLastPromptEntry')
    expect(exitSrc).toContain('snapshotParentTranscript')
    expect(exitSrc.indexOf('snapshotParentTranscript(')).toBeLessThan(
      exitSrc.indexOf('await submitDispatch({'),
    )
  })

  test('#152: PreTurnInterruptSparesTracker is consumed in turnDrain.ts and spares queued prompts ahead of turn', () => {
    const tracker = new PreTurnInterruptSparesTracker()
    tracker.noteInterruptAheadOfTurn('prompt-uuid-1')
    expect(tracker.stopsReadAheadOfTheirTurn).toBe(1)
    expect(tracker.isMessageSpared('prompt-uuid-1')).toBe(true)
    expect(tracker.consumeSpared('prompt-uuid-1')).toBe(true)
    expect(tracker.consumeSpared('prompt-uuid-1')).toBe(false)

    const turnDrainSrc = readFileSync(
      join(SRC_ROOT, 'cli/print/turnDrain.ts'),
      'utf8',
    )
    expect(turnDrainSrc).toContain(
      'const sparedFromPreTurnInterrupt =\n      streamCtx.preTurnInterruptSpares.consumeSpared(drainState.command.uuid)',
    )
    expect(turnDrainSrc).toContain('if (sparedFromPreTurnInterrupt)')

    const controlLoopSrc = readFileSync(
      join(SRC_ROOT, 'cli/print/controlLoop.ts'),
      'utf8',
    )
    expect(controlLoopSrc).toContain("turnOutcome: 'spared'")
  })

  test('#163: Remote Control side_question & buildFallbackParams wired in both replBridge.ts and remoteBridgeCore.ts', async () => {
    let fallbackCalled = false
    const handler = createBridgeSideQuestionHandler({
      buildFallbackParams: async () => {
        fallbackCalled = true
        return { syntheticFallback: true }
      },
      onSideQuestion: async (input, ctx) => {
        const fallback = await ctx.buildFallbackParams?.()
        expect(fallback).toEqual({ syntheticFallback: true })
        return { response: `answered: ${input.question}`, synthetic: false }
      },
    })

    const written: unknown[] = []
    handleServerControlRequest(
      {
        type: 'control_request',
        request_id: 'sq-req-1',
        request: {
          subtype: 'side_question',
          question: 'what changed?',
        },
      } as unknown as Parameters<typeof handleServerControlRequest>[0],
      {
        transport: {
          write: async (msg: unknown) => {
            written.push(msg)
          },
        } as unknown as Parameters<
          typeof handleServerControlRequest
        >[1]['transport'],
        sessionId: 'sess-rc-1',
        onSideQuestion: handler.onSideQuestion,
        buildFallbackParams: handler.buildFallbackParams,
      },
    )

    // Allow async side_question promise chain to settle
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(fallbackCalled).toBe(true)
    expect(written.length).toBe(1)
    const reply = written[0] as {
      type: string
      response: { subtype: string; response?: { response?: string } }
    }
    expect(reply.type).toBe('control_response')
    expect(reply.response.subtype).toBe('success')
    expect(reply.response.response?.response).toBe('answered: what changed?')

    // Verify both replBridge.ts and remoteBridgeCore.ts wire onSideQuestion & buildFallbackParams
    const replBridgeSrc = readFileSync(
      join(SRC_ROOT, 'bridge/replBridge.ts'),
      'utf8',
    )
    expect(replBridgeSrc).toContain('createBridgeSideQuestionHandler(')
    expect(replBridgeSrc).toContain(
      'onSideQuestion: sideQuestionWiring.onSideQuestion',
    )
    expect(replBridgeSrc).toContain(
      'buildFallbackParams: sideQuestionWiring.buildFallbackParams',
    )

    const remoteBridgeSrc = readFileSync(
      join(SRC_ROOT, 'bridge/remoteBridgeCore.ts'),
      'utf8',
    )
    expect(remoteBridgeSrc).toContain('createBridgeSideQuestionHandler(')
    expect(remoteBridgeSrc).toContain(
      'onSideQuestion: sideQuestionWiring.onSideQuestion',
    )
    expect(remoteBridgeSrc).toContain(
      'buildFallbackParams: sideQuestionWiring.buildFallbackParams',
    )
  })

  test('#176 & #202: SendNowAndDrainLatch resultOwed/stopReachedTurn and Stop-after-Send-Now kill propagation', () => {
    const latch = new SendNowAndDrainLatch()
    latch.beginTurn()
    expect(latch.resultOwed).toBe(true)
    expect(latch.stopReachedTurn).toBe(false)

    // Send Now cuts the turn; Stop arriving afterwards propagates kill & clears latch
    latch.markSendNowCut()
    expect(latch.shouldPropagateStopAfterSendNow()).toBe(true)
    expect(latch.stopReachedTurn).toBe(true)
    expect(latch.shouldFlushHeldBackResultOnStop()).toBe(true)
    expect(latch.shouldEmitInterruptedResultOnExit(true)).toBe(true)

    latch.clearSendNowCut()
    expect(latch.sendNowCutTurn).toBe(false)

    // Once result is emitted, resultOwed clears so no double-emit occurs
    latch.markResultEmitted()
    expect(latch.resultOwed).toBe(false)
    expect(latch.shouldEmitInterruptedResultOnExit(true)).toBe(false)
    expect(latch.shouldFlushHeldBackResultOnStop()).toBe(false)

    latch.resetOnTurnFinally()
    expect(latch.turnUnderWay).toBe(false)
    expect(latch.stopReachedTurn).toBe(false)

    // Verify controlLoop.ts explicitly propagates shell/task kill when alreadyAbortedAfterSendNow
    const controlLoopSrc = readFileSync(
      join(SRC_ROOT, 'cli/print/controlLoop.ts'),
      'utf8',
    )
    expect(controlLoopSrc).toContain('alreadyAbortedAfterSendNow')
    expect(controlLoopSrc).toContain('sendNowDrainLatch.clearSendNowCut()')
    expect(controlLoopSrc).toContain('killAllActiveShellProcessTreesAsync')

    // Verify turnDrain.ts consumes resultOwed/stopReachedTurn on result & exit
    const turnDrainSrc = readFileSync(
      join(SRC_ROOT, 'cli/print/turnDrain.ts'),
      'utf8',
    )
    expect(turnDrainSrc).toContain('sendNowDrainLatch.markResultEmitted()')
    expect(turnDrainSrc).toContain(
      'sendNowDrainLatch.shouldFlushHeldBackResultOnStop()',
    )
    expect(turnDrainSrc).toContain(
      'sendNowDrainLatch.shouldEmitInterruptedResultOnExit(',
    )
  })

  test('#182: CCRClient registers setModToolActivityHeartbeat to send keep_alive and clears it on close()', async () => {
    const fakeTransport = {
      setOnConnect: () => {},
      setOnData: () => {},
      setOnClose: () => {},
      setOnEvent: () => {},
      setOnStreamClientEvent: () => {},
      connect: () => {},
      close: () => {},
    } as unknown as ConstructorParameters<typeof CCRClient>[0]
    const client = new CCRClient(
      fakeTransport,
      new URL('https://api.example.com/v1/code/sessions/sess-182'),
      {
        onEpochMismatch: () => {
          throw new Error('unexpected epoch mismatch')
        },
        getAuthHeaders: () => ({ Authorization: 'Bearer test-token' }),
      },
    )
    // Stub private request() + getWorkerState() + writeEvent() to exercise initialize() -> heartbeat -> close()
    const writtenEvents: unknown[] = []
    const clientAny = client as unknown as {
      request: (
        method: string,
        path: string,
        body?: unknown,
      ) => Promise<{ ok: boolean; status: number; data: unknown }>
      getWorkerState: () => Promise<{
        metadata: { external: null; internal: null }
        durationMs: number
      }>
      writeEvent: (payload: Record<string, unknown>) => Promise<void>
    }
    clientAny.request = async () => ({ ok: true, status: 200, data: {} })
    clientAny.getWorkerState = async () => ({
      metadata: { external: null, internal: null },
      durationMs: 0,
    })
    clientAny.writeEvent = async payload => {
      writtenEvents.push(payload)
    }

    await client.initialize(1)
    emitModToolActivityHeartbeat('test-mod', 'long_op')
    expect(writtenEvents).toEqual([{ type: 'keep_alive' }])

    // After close(), emitting mod tool activity must NOT send another keep_alive
    client.close()
    emitModToolActivityHeartbeat('test-mod', 'long_op')
    expect(writtenEvents).toHaveLength(1)
  })

  test('#195: turnDrain.ts waits on sdkClients too and refreshes appState/commands/tools AFTER waitForPendingMcpServer', async () => {
    let sdkState: 'pending' | 'connected' = 'pending'
    setTimeout(() => {
      sdkState = 'connected'
    }, 20)
    const waitRes = await waitForPendingMcpServer({
      promptText: '/mcp__sdk_srv__deploy prod',
      getClients: () =>
        [
          { name: 'sdk_srv', type: sdkState },
        ] as unknown as MCPServerConnection[],
      timeoutMs: 500,
      pollIntervalMs: 10,
    })
    expect(waitRes).toEqual({
      waited: true,
      serverName: 'sdk_srv',
      settled: true,
    })

    const turnDrainSrc = readFileSync(
      join(SRC_ROOT, 'cli/print/turnDrain.ts'),
      'utf8',
    )
    const waitIdx = turnDrainSrc.indexOf('await waitForPendingMcpServer({')
    const freshIdx = turnDrainSrc.indexOf(
      'const freshAppState = streamCtx.getAppState()',
    )
    const updateIdx = turnDrainSrc.indexOf(
      'streamCtx.queryEngine.updateConfig({',
    )
    expect(waitIdx).toBeGreaterThan(0)
    expect(freshIdx).toBeGreaterThan(waitIdx)
    expect(updateIdx).toBeGreaterThan(freshIdx)
    const waitBlock = turnDrainSrc.slice(waitIdx, waitIdx + 350)
    expect(waitBlock).toContain('...streamCtx.sdkClients')
    const updateBlock = turnDrainSrc.slice(updateIdx, updateIdx + 400)
    expect(updateBlock).toContain('...freshAppState.mcp.commands')
    expect(updateBlock).toContain('tools: freshTools')
    expect(updateBlock).toContain('mcpClients: freshMcpClients')
  })

  test('#203: isSandboxedEnterprisePrintSkip checks SANDBOX_RUNTIME & CLAUDE_CODE_SANDBOXED without skipping GrowthBook or SessionStart hooks', () => {
    expect(isSandboxedEnterprisePrintSkip({ SANDBOX_RUNTIME: '1' })).toBe(true)
    expect(isSandboxedEnterprisePrintSkip({ CLAUDE_CODE_SANDBOXED: '1' })).toBe(
      true,
    )
    expect(
      isSandboxedEnterprisePrintSkip(
        { SANDBOX_RUNTIME: '1' },
        { isNonInteractive: false },
      ),
    ).toBe(false)
    expect(isSandboxedEnterprisePrintSkip({})).toBe(false)

    // Verify print.ts no longer wraps initializeGrowthBook() in isSandboxedEnterprisePrintSkip()
    const printSrc = readFileSync(join(SRC_ROOT, 'cli/print.ts'), 'utf8')
    expect(printSrc).not.toContain('isSandboxedEnterprisePrintSkip')

    // Verify sessionBootstrap.ts no longer skips SessionStart hooks with isSandboxedEnterprisePrintSkip()
    const bootstrapSrc = readFileSync(
      join(SRC_ROOT, 'cli/print/sessionBootstrap.ts'),
      'utf8',
    )
    expect(bootstrapSrc).not.toContain('isSandboxedEnterprisePrintSkip')
  })

  test('#390: writeReadyIdle and ReadyIdleMonitor emit system/ready_idle after 3 consecutive idle checks', () => {
    expect(formatReadyIdleLine()).toBe(
      '{"type":"system","subtype":"ready_idle"}\n',
    )
    const lines: string[] = []
    writeReadyIdle(line => lines.push(line))
    expect(lines).toEqual(['{"type":"system","subtype":"ready_idle"}\n'])

    expect(
      shouldEnableReadyIdleMonitor({
        sdkUrl: 'wss://example.com/sdk',
        env: { CLAUDE_RUNNER_REPORT_READY_IDLE: '1' },
      }),
    ).toBe(true)
    expect(
      shouldEnableReadyIdleMonitor({
        sdkUrl: 'wss://example.com/sdk',
        env: {
          CLAUDE_RUNNER_REPORT_READY_IDLE: '1',
          CLAUDE_CODE_DISABLE_BOOT_IDLE_REPORT: '1',
        },
      }),
    ).toBe(false)
    expect(
      shouldEnableReadyIdleMonitor({
        sdkUrl: undefined,
        env: { CLAUDE_RUNNER_REPORT_READY_IDLE: '1' },
      }),
    ).toBe(false)

    const allHold = {
      loop_waits: true,
      reader_waits: true,
      stream_heard: true,
      no_session_start: true,
      no_turn_imminent: true,
      no_prompt: true,
      no_mcp_request: true,
      worker_idle: true,
      no_background_task: true,
    }
    expect(findFirstUnmetReadyIdleCondition(allHold)).toBeUndefined()
    expect(
      findFirstUnmetReadyIdleCondition({ ...allHold, worker_idle: false }),
    ).toBe('worker_idle')

    let emitted = 0
    let idle = true
    const logs: string[] = []
    const monitor = new ReadyIdleMonitor({
      readState: () => ({ ...allHold, worker_idle: idle }),
      hasWorkBegun: () => false,
      say: () => {
        emitted += 1
      },
      intervalMs: 60_000,
      requiredStreak: 3,
      onLog: msg => logs.push(msg),
    })
    try {
      // 2 idle checks -> not yet emitted
      monitor.look()
      monitor.look()
      expect(emitted).toBe(0)
      // Busy tick resets streak & logs once
      idle = false
      monitor.look()
      expect(logs).toEqual([
        '[readyIdle] not reporting ready_idle yet: worker_idle does not hold',
      ])
      // 3 consecutive idle checks emit exactly once
      idle = true
      monitor.look()
      monitor.look()
      expect(emitted).toBe(0)
      monitor.look()
      expect(emitted).toBe(1)
      expect(monitor.finished).toBe(true)
      // Further looks are no-op
      monitor.look()
      expect(emitted).toBe(1)
    } finally {
      monitor.cancel()
    }

    // If work begins before streak reaches 3, monitor stops without emitting
    let workEmitted = 0
    const workMonitor = new ReadyIdleMonitor({
      readState: () => allHold,
      hasWorkBegun: () => true,
      say: () => {
        workEmitted += 1
      },
      intervalMs: 60_000,
    })
    try {
      workMonitor.look()
      expect(workMonitor.finished).toBe(true)
      expect(workEmitted).toBe(0)
    } finally {
      workMonitor.cancel()
    }

    // Verify streamingSession.ts wires ReadyIdleMonitor + writeReadyIdle
    const streamSrc = readFileSync(
      join(SRC_ROOT, 'cli/print/streamingSession.ts'),
      'utf8',
    )
    expect(streamSrc).toContain('new ReadyIdleMonitor(')
    expect(streamSrc).toContain('writeReadyIdle()')
  })

  test('#54: leftoverCo receives shellTaskIds 3rd arg so only known shell/monitor tasks are marked notified on terminal Monitor events', () => {
    const result = scanAsyncAgentsFromMessages([
      {
        type: 'attachment',
        attachment: {
          type: 'task_status',
          taskType: 'local_bash',
          status: 'running',
          taskId: 'mon-known-1',
          shell: { toolUseId: 'tu-mon-1' },
        },
      },
      {
        type: 'user',
        message: {
          content:
            '<task-notification>\n<task-id>mon-known-1</task-id>\n<summary>Monitor event: "watch"</summary>\n<event>[Monitor stopped]</event>\n</task-notification>',
        },
      },
      {
        type: 'attachment',
        attachment: {
          type: 'queued_command',
          prompt:
            '<task-notification>\n<task-id>unknown-non-shell-99</task-id>\n<summary>Monitor event: "other"</summary>\n<event>[Monitor timed out]</event>\n</task-notification>',
        },
      },
    ])

    expect(result.notifiedTaskIds.has('mon-known-1')).toBe(true)
    expect(result.notifiedTaskIds.has('unknown-non-shell-99')).toBe(false)
  })

  test('#77: Enterprise Admin Console flat MCP keys (isLocalDevMcpEnabled & allowedPluginMcpServers) project cleanly with strictPluginOnlyCustomization', () => {
    const blockedLocal = projectEnterpriseAdminConsoleMcpPolicy({
      isLocalDevMcpEnabled: false,
    })
    expect(blockedLocal).toEqual({
      strictPluginOnlyCustomization: ['mcp'],
      allowedMcpServers: [{ serverUrl: '*' }],
      allowManagedMcpServersOnly: true,
    })

    const flatPluginList = projectEnterpriseAdminConsoleMcpPolicy(
      {
        allowedPluginMcpServers: [
          'https://mcp.corp.example/*',
          { serverUrl: 'https://partner.example/mcp' },
        ],
      },
      { thirdParty: true },
    )
    expect(flatPluginList).toEqual({
      strictPluginOnlyCustomization: ['mcp'],
      allowedMcpServers: [
        { serverUrl: 'https://mcp.corp.example/*' },
        { serverUrl: 'https://partner.example/mcp' },
      ],
      allowManagedMcpServersOnly: true,
    })

    const configSrc = readFileSync(
      join(SRC_ROOT, 'services/mcp/config.ts'),
      'utf8',
    )
    expect(configSrc).toContain('isLocalDevMcpEnabled')
    expect(configSrc).toContain('allowedPluginMcpServers')
    expect(configSrc).toContain('isMcpRestrictedToPluginOnly()')
  })

  test('#89: AbortSignal propagates into installPluginsForHeadless and aborts pending headless background plugin fetches', async () => {
    const alreadyAborted = new AbortController()
    alreadyAborted.abort()
    const skipped = await installPluginsForHeadless({
      signal: alreadyAborted.signal,
    })
    expect(skipped).toBe(false)

    let receivedSignal: AbortSignal | undefined
    let runnerStarted!: () => void
    const startedPromise = new Promise<void>(resolve => {
      runnerStarted = resolve
    })
    const scheduled = scheduleHeadlessBackgroundPluginFetch(async signal => {
      receivedSignal = signal
      runnerStarted()
      await new Promise<void>(resolve => {
        if (signal.aborted) {
          resolve()
          return
        }
        signal.addEventListener('abort', () => resolve(), { once: true })
      })
    })
    expect(scheduled.started).toBe(true)
    await startedPromise
    abortPendingHeadlessPluginFetches()
    await scheduled.promise
    expect(receivedSignal?.aborted).toBe(true)

    // Verify mcpAndPlugins.ts passes signal through into installPluginsAndApplyMcpInBackground -> installPluginsForHeadless
    const mcpPluginsSrc = readFileSync(
      join(SRC_ROOT, 'cli/print/mcpAndPlugins.ts'),
      'utf8',
    )
    expect(mcpPluginsSrc).toContain(
      'scheduleHeadlessBackgroundPluginFetch(signal =>\n        installPluginsAndApplyMcpInBackground(signal),',
    )
    expect(mcpPluginsSrc).toContain(
      'await installPluginsForHeadless({ signal })',
    )
  })
})

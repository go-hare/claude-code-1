/**
 * Phase 2A Domain D & Architecture-Leak P1 regression suite (2.1.337):
 *   #24 functionHooksWorker.ts / workerAndLoader.ts (4 IPC/concurrency/leak bugs)
 *   #25 CLAUDE_CODE_PLUGIN_RULES subsystem + attachments.ts wiring
 *   #26 Ink InputGate 2.1.337 guards & Escape handling
 *   #28 keyReader.ts 60s KEY_READER_PASTE_MAX_MS hard cap with non-empty parse.incomplete
 *   #29 claude-code.d.ts runtime alignment (managedTiers/administratorPolicy, isShellMode, context_window)
 *   #30 PluginErrors.tsx sanitize error.miss.range / claudeCodeVersion
 *   #31 Unify PluginCriticalPathCoordinator with sessionState.ts single owner
 *   #32 Serialize async void import() transitions in onChangeAppState.ts & streamingSession.ts
 *   #33/#34 gracefulShutdown.ts timer/closure leak & cleanup error logging
 *   #38 Non-interactive /usage (/cost, /stats) + /restart primary command
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { MessageChannel } from 'worker_threads'
import {
  INPUT_GATE_WAY_OUT,
  InputGate,
  type InputGateKeyEventLike,
  type InputGateNoOptionExtended,
  type InputGateWaitExtended,
} from '../../../packages/@ant/ink/src/core/inputGate.js'
import {
  createKeyReader,
  flushKeys,
  KEY_READER_PASTE_MAX_MS,
  readKeys,
} from '../../../packages/@ant/ink/src/core/keyReader.js'
import type { DOMElement } from '../../../packages/@ant/ink/src/core/dom.js'
import { KeyboardEvent } from '../../../packages/@ant/ink/src/core/events/keyboard-event.js'
import { formatErrorMessage } from '../../commands/plugin/PluginErrors.js'
import restartCommand, {
  isRestartCommandEnabled,
} from '../../commands/update/index.js'
import usageCommand, {
  formatUsageRateLimitsText,
  runUsageNonInteractive,
  usageNonInteractive,
} from '../../commands/usage/index.js'
import { getAttachments } from '../attachments.js'
import {
  buildManagedPolicyTiers,
  handleHostOp,
} from '../plugins/functionHooks/hostOp.js'
import {
  getPluginCriticalPathCoordinator,
  PluginCriticalPathCoordinator,
  resetWave337RuntimeForTests,
} from '../plugins/functionHooks/runtimeWave337.js'
import { fhState } from '../plugins/functionHooks/state.js'
import {
  enrichDispatchPayload,
  FunctionHooksWorkerClient,
} from '../plugins/functionHooks/workerAndLoader.js'
import {
  attachFunctionHooksWorkerPort,
  createRefCountedSameThread,
} from '../plugins/functionHooksWorker.js'
import {
  buildPluginRulesAttachments,
  formatPluginRuleEntry,
  formatPluginRulesAttachmentText,
  isPluginRulesBlockedEnvOverride,
  isPluginRulesConfigured,
  parsePluginRulesMap,
} from '../plugins/pluginRules.js'
import {
  resetPromptCacheTrackerForTests,
  setPromptCacheTrackerForTests,
} from '../promptCacheStatusCore.js'
import {
  getCriticalPathWaitKeys,
  getMainLoopRefcount,
  isWaitingOnUser,
  notifySessionStateChanged,
  resetSessionStateForTests,
  setMainLoopRefcount,
} from '../sessionState.js'
import { setParentManagedSettings } from '../../bootstrap/state.js'

const REPO_ROOT = resolve(import.meta.dir, '../../..')

function makeMockDomElement(opts?: {
  writtenAt?: number
  wait?: InputGateWaitExtended
  no?: InputGateNoOptionExtended
  parentNode?: DOMElement
}): DOMElement {
  return {
    nodeName: 'ink-box',
    attributes: {},
    childNodes: [],
    parentNode: opts?.parentNode,
    firstFrame:
      opts?.writtenAt !== undefined ? { writtenAt: opts.writtenAt } : undefined,
    wait: opts?.wait,
    no: opts?.no,
  } as unknown as DOMElement
}

function makeKeyEvent(
  name: string,
  extra?: { ctrl?: boolean; sequence?: string },
): InputGateKeyEventLike {
  return new KeyboardEvent({
    kind: 'key',
    name,
    sequence: extra?.sequence ?? name,
    raw: extra?.sequence ?? name,
    ctrl: extra?.ctrl ?? false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    fn: false,
  }) as InputGateKeyEventLike
}

describe('#24: functionHooksWorker.ts & workerAndLoader.ts IPC/concurrency/leak fixes', () => {
  test('sameThread refcount prevents overlapping async calls from clobbering CLAUDE_CODE_HOOKS_SAME_THREAD', async () => {
    const prev = process.env.CLAUDE_CODE_HOOKS_SAME_THREAD
    delete process.env.CLAUDE_CODE_HOOKS_SAME_THREAD
    const readSameThreadEnv = (): string | undefined =>
      process.env.CLAUDE_CODE_HOOKS_SAME_THREAD
    const sameThread = createRefCountedSameThread()
    try {
      const gateA = Promise.withResolvers<void>()
      const gateB = Promise.withResolvers<void>()
      let envDuringBAfterAFinished: string | undefined

      const runA = sameThread(async () => {
        expect(readSameThreadEnv()).toBe('1')
        await gateA.promise
      })
      const runB = sameThread(async () => {
        await gateB.promise
        envDuringBAfterAFinished = readSameThreadEnv()
      })

      gateA.resolve()
      await runA
      // Call A finished, but Call B is still active — env MUST stay '1'
      expect(readSameThreadEnv()).toBe('1')

      gateB.resolve()
      await runB
      expect(envDuringBAfterAFinished).toBe('1')
      // Both finished — original undefined value restored
      expect(readSameThreadEnv()).toBeUndefined()

      // Verify pre-existing non-empty value is also preserved across overlap
      process.env.CLAUDE_CODE_HOOKS_SAME_THREAD = 'custom'
      const gateC = Promise.withResolvers<void>()
      const runC = sameThread(async () => {
        await gateC.promise
      })
      const runD = sameThread(async () => {
        expect(readSameThreadEnv()).toBe('1')
      })
      await runD
      expect(readSameThreadEnv()).toBe('1')
      gateC.resolve()
      await runC
      expect(readSameThreadEnv()).toBe('custom')
    } finally {
      if (prev === undefined) delete process.env.CLAUDE_CODE_HOOKS_SAME_THREAD
      else process.env.CLAUDE_CODE_HOOKS_SAME_THREAD = prev
    }
  })

  test('pendingOps is populated on host ops and aborted+cleaned on host->worker op_abort', async () => {
    const parentEmitter = new EventEmitter()
    const postedToParent: unknown[] = []
    const workerHandle = attachFunctionHooksWorkerPort({
      postMessage: value => {
        postedToParent.push(value)
      },
      on: (event, listener) => {
        parentEmitter.on(event, listener)
      },
    })

    const channel = new MessageChannel()
    const hostSeenFrames: unknown[] = []
    channel.port1.start()
    channel.port1.on('message', frame => {
      hostSeenFrames.push(frame)
    })

    const tmpDir = mkdtempSync(join(tmpdir(), 'fh-op-abort-'))
    const pluginEntry = join(tmpDir, 'register.js')
    writeFileSync(pluginEntry, 'export function register() {}\n')

    try {
      parentEmitter.emit('message', {
        type: 'load',
        environmentId: 'op-abort-test-env',
        args: {
          name: 'op-abort-test-env',
          path: tmpDir,
        },
        port: channel.port2,
      })

      // Wait for load handler to post `loaded`
      for (let i = 0; i < 40; i++) {
        if (
          postedToParent.some(
            m =>
              m !== null &&
              typeof m === 'object' &&
              (m as { type?: string }).type === 'loaded',
          )
        ) {
          break
        }
        await new Promise(r => setTimeout(r, 15))
      }
      const boundPort = fhState().hostOpPorts.get('op-abort-test-env')
      expect(boundPort).toBeDefined()

      // Simulate an in-flight worker -> host op
      const opId = 9001
      const opPromise = new Promise<unknown>((resolve, reject) => {
        fhState().pendingHostOps.set(opId, { resolve, reject })
      })
      boundPort!.postMessage({
        type: 'op',
        opId,
        op: 'clock.sleep',
        args: [60_000],
      })
      expect(workerHandle.pendingOps.has(opId)).toBe(true)

      // Host sends op_abort -> worker must abort pendingOps[opId], reject promise, and clean up
      parentEmitter.emit('message', {
        type: 'op_abort',
        opId,
        reason: 'cancelled by host',
      })
      await expect(opPromise).rejects.toThrow('cancelled by host')
      expect(workerHandle.pendingOps.has(opId)).toBe(false)

      // Simulate normal completion cleaning up pendingOps
      const opId2 = 9002
      const opPromise2 = new Promise<unknown>((resolve, reject) => {
        fhState().pendingHostOps.set(opId2, { resolve, reject })
      })
      boundPort!.postMessage({
        type: 'op',
        opId: opId2,
        op: 'clock.now',
        args: [],
      })
      expect(workerHandle.pendingOps.has(opId2)).toBe(true)
      channel.port1.postMessage({
        type: 'op_result',
        opId: opId2,
        value: 12345,
      })
      expect(await opPromise2).toBe(12345)
      expect(workerHandle.pendingOps.has(opId2)).toBe(false)
    } finally {
      parentEmitter.emit('message', {
        type: 'unload',
        environmentId: 'op-abort-test-env',
      })
      await new Promise(r => setTimeout(r, 20))
      channel.port1.close()
      channel.port2.close()
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test('stream_pull deletes replyCounts entry on completion to prevent memory leak', async () => {
    const parentEmitter = new EventEmitter()
    const posted: Array<Record<string, unknown>> = []
    const workerHandle = attachFunctionHooksWorkerPort({
      postMessage: value => {
        if (value && typeof value === 'object') {
          posted.push(value as Record<string, unknown>)
        }
      },
      on: (event, listener) => {
        parentEmitter.on(event, listener)
      },
    })

    const dispatchId = 777
    parentEmitter.emit('message', {
      type: 'dispatch_stream',
      id: dispatchId,
      event: 'test.stream.event',
      payload: { x: 1 },
      environments: [],
      hasTail: true,
    })

    // Pull first step -> opens next_pull tail
    parentEmitter.emit('message', { type: 'stream_pull', id: dispatchId })
    await new Promise(r => setTimeout(r, 15))
    const nextPull = posted.find(
      m => m.type === 'next_pull' && m.id === dispatchId,
    )
    expect(nextPull).toBeDefined()

    // Reply with next_step done=true (records a replyCount entry!)
    parentEmitter.emit('message', {
      type: 'next_step',
      id: dispatchId,
      nextId: nextPull!.nextId,
      step: { done: true, value: { ok: true } },
    })
    await new Promise(r => setTimeout(r, 25))
    // After stream_pull finishes with done=true, replyCounts MUST NOT retain dispatchId
    expect(workerHandle.replyCounts.has(dispatchId)).toBe(false)
  })

  test('FunctionHooksWorkerClient.flush() awaits { type: "flushed", flushId } and rejects on timeout/stop', async () => {
    // Build a bare instance with a fake worker port to test flush() handshake deterministically
    const fakeWorker = new EventEmitter() as EventEmitter & {
      postMessage: (frame: unknown) => void
      terminate: () => Promise<number>
      unref: () => void
    }
    const sentFrames: Array<Record<string, unknown>> = []
    fakeWorker.postMessage = frame => {
      sentFrames.push(frame as Record<string, unknown>)
    }
    fakeWorker.terminate = async () => 0
    fakeWorker.unref = () => {}

    const rawClient = Object.create(
      FunctionHooksWorkerClient.prototype,
    ) as Record<string, unknown>
    rawClient.worker = fakeWorker
    rawClient.nextId = 0
    rawClient.pendingFlushes = new Map()
    rawClient.pendingCalls = new Map()
    rawClient.pendingPresses = new Map()
    rawClient.pendingBuilds = new Map()
    rawClient.pendingResolves = new Map()
    rawClient.loads = new Map()
    rawClient.inFlight = new Map()
    rawClient.names = new Map()
    rawClient.overruns = new Map()
    rawClient.ports = new Map()
    rawClient.pendingHostAborts = new Map()
    rawClient.openingHostStreamAborts = new Map()
    rawClient.closingHostStreams = new Set()
    rawClient.openHostStreams = new Map()
    const client = rawClient as unknown as FunctionHooksWorkerClient
    const deliverWorkerMessage = (msg: Record<string, unknown>) => {
      ;(
        rawClient.handleWorkerMessage as (m: Record<string, unknown>) => void
      ).call(rawClient, msg)
    }

    // 1. Must NOT resolve until { type: 'flushed', flushId } arrives
    let settled = false
    const flushPromise = client.flush(2000).then(id => {
      settled = true
      return id
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    expect(sentFrames.length).toBe(1)
    expect(sentFrames[0]?.type).toBe('flush')
    const flushId = sentFrames[0]?.flushId as number
    expect(typeof flushId).toBe('number')

    // Deliver matching flushed reply
    deliverWorkerMessage({ type: 'flushed', flushId })
    expect(await flushPromise).toBe(flushId)
    expect(settled).toBe(true)

    // 2. Rejects on timeout when worker never replies
    await expect(client.flush(20)).rejects.toThrow('flush timed out')

    // 3. Rejects when worker stops before reply arrives
    const pendingStopFlush = client.flush(5000)
    await client.stop()
    await expect(pendingStopFlush).rejects.toThrow('hooks worker stopped')
  })
})

describe('#25: CLAUDE_CODE_PLUGIN_RULES subsystem & attachments.ts wiring', () => {
  const savedEnv: Record<string, string | undefined> = {}
  const envKeys = [
    'CLAUDE_CODE_PLUGIN_RULES',
    'CLAUDE_CODE_REMOTE_SESSION_ID',
    'CLAUDE_CODE_CONTAINER_ID',
    'CLAUDE_CODE_DISABLE_ATTACHMENTS',
    'CLAUDE_CODE_SIMPLE',
  ] as const

  afterEach(() => {
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
  })

  function snapshotEnv() {
    for (const k of envKeys) savedEnv[k] = process.env[k]
  }

  test('parses JSON rules map, ignores blank/non-string entries, enforces remote/container gate and Ffl override block', () => {
    const map = parsePluginRulesMap(
      JSON.stringify({
        alpha: 'Always verify inputs.',
        empty: '   ',
        num: 42,
        beta: 'Use strict mode.',
      }),
    )
    expect([...map.entries()]).toEqual([
      ['alpha', 'Always verify inputs.'],
      ['beta', 'Use strict mode.'],
    ])
    expect(parsePluginRulesMap('not-json').size).toBe(0)
    expect(parsePluginRulesMap('[1,2,3]').size).toBe(0)

    // Remote/container gate (`SCe`)
    expect(
      isPluginRulesConfigured({
        CLAUDE_CODE_PLUGIN_RULES: '{"alpha":"rule"}',
      }),
    ).toBe(false)
    expect(
      isPluginRulesConfigured({
        CLAUDE_CODE_PLUGIN_RULES: '{"alpha":"rule"}',
        CLAUDE_CODE_REMOTE_SESSION_ID: 'sess_123',
      }),
    ).toBe(true)

    // `Ffl` blocks settings.env override of disable/simple flags
    const remoteEnv = {
      CLAUDE_CODE_PLUGIN_RULES: '{"alpha":"rule"}',
      CLAUDE_CODE_CONTAINER_ID: 'ctr_1',
    }
    expect(
      isPluginRulesBlockedEnvOverride(
        'CLAUDE_CODE_DISABLE_ATTACHMENTS',
        remoteEnv,
      ),
    ).toBe(true)
    expect(
      isPluginRulesBlockedEnvOverride('claude_code_simple', remoteEnv),
    ).toBe(true)
    expect(isPluginRulesBlockedEnvOverride('OTHER_VAR', remoteEnv)).toBe(false)
  })

  test('deduplicates by ## name\\nrule, matches MCP/tool prefixes, formats prompt text, and wires into getAttachments', async () => {
    snapshotEnv()
    const rulesJson = JSON.stringify({
      'my-plugin': 'Follow rule A.',
      'mcp-plug': 'Follow rule B.',
      inactive: 'Should not emit.',
    })

    const env = {
      CLAUDE_CODE_PLUGIN_RULES: rulesJson,
      CLAUDE_CODE_REMOTE_SESSION_ID: 'sess_abc',
    }

    const first = buildPluginRulesAttachments({
      activePluginNames: ['my-plugin'],
      mcpServerNames: [],
      toolNames: ['mcp__plugin_mcp-plug_server__tool'],
      priorMessages: [],
      env,
    })
    expect(first).toEqual([
      {
        type: 'plugin_rules',
        names: ['my-plugin', 'mcp-plug'],
        rules: ['Follow rule A.', 'Follow rule B.'],
      },
    ])

    // Format prompt text & verify validation
    const formatted = formatPluginRulesAttachmentText(
      first[0]!,
      parsePluginRulesMap(rulesJson),
    )
    expect(formatted).toContain(
      formatPluginRuleEntry('my-plugin', 'Follow rule A.'),
    )
    expect(formatted).toContain(
      formatPluginRuleEntry('mcp-plug', 'Follow rule B.'),
    )

    // Dedup against prior attachment message
    const second = buildPluginRulesAttachments({
      activePluginNames: ['my-plugin'],
      toolNames: ['mcp__plugin_mcp-plug_server__tool'],
      priorMessages: [{ type: 'attachment', attachment: first[0] }],
      env,
    })
    expect(second).toEqual([])

    // Respects CLAUDE_CODE_DISABLE_ATTACHMENTS / CLAUDE_CODE_SIMPLE
    expect(
      buildPluginRulesAttachments({
        activePluginNames: ['my-plugin'],
        env: { ...env, CLAUDE_CODE_DISABLE_ATTACHMENTS: '1' },
      }),
    ).toEqual([])
    expect(
      buildPluginRulesAttachments({
        activePluginNames: ['my-plugin'],
        env: { ...env, CLAUDE_CODE_SIMPLE: '1' },
      }),
    ).toEqual([])

    // End-to-end getAttachments() wiring
    process.env.CLAUDE_CODE_PLUGIN_RULES = rulesJson
    process.env.CLAUDE_CODE_REMOTE_SESSION_ID = 'sess_live'
    delete process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS
    delete process.env.CLAUDE_CODE_SIMPLE

    const minimalCtx = {
      agentId: 'subagent-1',
      options: {
        commands: [
          {
            type: 'prompt',
            pluginInfo: { repository: 'my-plugin@official' },
          },
        ],
        mcpClients: [],
        tools: [],
        mainLoopModel: 'claude-sonnet-4-6',
        agentDefinitions: { activeAgents: [] },
      },
      getAppState: () => ({
        plugins: { enabled: [] },
        tasks: {},
      }),
    } as unknown as Parameters<typeof getAttachments>[1]

    const attachments = await getAttachments(null, minimalCtx, null, [], [])
    const pluginRuleAtts: unknown[] = attachments.filter(
      a => (a as { type: string }).type === 'plugin_rules',
    )
    expect(pluginRuleAtts).toEqual([
      {
        type: 'plugin_rules',
        names: ['my-plugin'],
        rules: ['Follow rule A.'],
      },
    ])
  })
})

describe('#26: InputGate 2.1.337 guards & Escape handling', () => {
  test('Escape passes directly (not INPUT_GATE_OTHER), arms outlastedNo, and INPUT_GATE_WAY_OUT clears wait.dropped', () => {
    const gate = new InputGate()
    const changes: Array<string | null | undefined> = []
    const wait: InputGateWaitExtended = {
      owner: 'dlg-1',
      onChange: d => changes.push(d),
    }
    const noOpt: InputGateNoOptionExtended = {
      key: 'n',
      isBeingTyped: () => false,
      goTo: () => undefined,
    }
    const frame = makeMockDomElement({ writtenAt: 1000, wait, no: noOpt })

    // Early Escape at t=1100 (< 1700) is NOT dropped, AND arms outlastedNo
    expect(gate.drops(frame, 'escape', 1100)).toBe(false)
    // Follow-up key after burst window (t=2500 > 1700) is STILL dropped because outlastedNo fired!
    expect(gate.drops(frame, 'return', 2500)).toBe(true)
    expect(wait.dropped).toBeNull()

    // INPUT_GATE_WAY_OUT (Ctrl+C/D) clears wait.dropped = undefined and invokes onChange(undefined)
    wait.dropped = 'return'
    expect(gate.drops(frame, INPUT_GATE_WAY_OUT, 2600)).toBe(false)
    expect(wait.dropped).toBeUndefined()
    expect(changes.at(-1)).toBeUndefined()
  })

  test('droppedMoveAt + isOnHeldRow arms keyEvent.holdAccept and drops Return on held row; isOverPaneOnly scopes question', () => {
    const gate = new InputGate()
    let overPane = true
    let onHeldRow = true
    const wait: InputGateWaitExtended = {
      owner: 'pane-dlg',
      onChange: () => {},
      isOverPane: () => overPane,
    }
    const noOpt: InputGateNoOptionExtended = {
      key: 'n',
      isBeingTyped: () => false,
      goTo: () => undefined,
      isOnHeldRow: () => onHeldRow,
      isOverPaneOnly: true,
    }
    const frame = makeMockDomElement({ writtenAt: 1000, wait, no: noOpt })

    // Early down arrow over pane is dropped and records owner in droppedMoveAt
    const downEv = makeKeyEvent('down')
    expect(gate.drops(frame, 'down', 1100, downEv, downEv)).toBe(true)

    // After early window (t=3000), Return while still on held row sets holdAccept and is dropped
    const retEv = makeKeyEvent('return')
    expect(gate.drops(frame, 'return', 3000, retEv, retEv)).toBe(true)
    expect(typeof retEv.holdAccept).toBe('function')

    // Moving off held row lets Return through after window
    onHeldRow = false
    const retEv2 = makeKeyEvent('return')
    wait.dropped = undefined
    expect(gate.drops(frame, 'return', 4500, retEv2, retEv2)).toBe(false)
    expect(retEv2.holdAccept).toBeUndefined()

    // When isOverPaneOnly is true and isOverPane() is false on a menu frame, question is cleared
    overPane = false
    wait.isMenu = true
    wait.dropped = undefined
    expect(gate.drops(frame, '"a"', 5500)).toBe(false)
  })

  test('ink.tsx maps Escape to "escape" before isWayOut rather than INPUT_GATE_OTHER', () => {
    const inkSrc = readFileSync(
      resolve(REPO_ROOT, 'packages/@ant/ink/src/core/ink.tsx'),
      'utf8',
    )
    expect(inkSrc).not.toContain(
      "event.name === 'escape' || (this.altScreenActive",
    )
    expect(inkSrc).toContain("event.name === 'escape'\n          ? event.name")
  })
})

describe('#28: keyReader.ts 60s KEY_READER_PASTE_MAX_MS hard cap', () => {
  test('flushes IN_PASTE immediately once KEY_READER_PASTE_MAX_MS elapses even with non-empty parse.incomplete', () => {
    let reader = createKeyReader(0)
    // Open bracketed paste with content at t=0
    let res = readKeys(reader, '\x1b[200~hello world', 0)
    reader = res.reader
    expect(reader.parse.mode).toBe('IN_PASTE')
    expect(reader.pasteStartedAt).toBe(0)

    // Keep sending chunks up to t=59_000, ending with a stalled partial ESC sequence in parse.incomplete
    res = readKeys(reader, ' more\x1b[', 59_000)
    reader = res.reader
    expect(reader.parse.mode).toBe('IN_PASTE')
    expect(reader.parse.incomplete).toBe('\x1b[')
    expect(res.wakeAt).toBe(KEY_READER_PASTE_MAX_MS)

    // At t=60_000 (1s after lastInputAt, well under 10s chunk hold, AND parse.incomplete is non-empty),
    // flushKeys MUST flush and terminate IN_PASTE immediately instead of extending past 60s!
    const flushed = flushKeys(reader, KEY_READER_PASTE_MAX_MS)
    expect(flushed.reader.parse.mode).toBe('NORMAL')
    expect(flushed.reader.pasteStartedAt).toBeNull()
    expect(flushed.keys.some(k => k.kind === 'paste')).toBe(true)
  })
})

describe('#29: claude-code.d.ts runtime alignment (managedTiers/administratorPolicy, isShellMode, context_window)', () => {
  afterEach(() => {
    setParentManagedSettings(null)
  })

  test('buildManagedPolicyTiers & settings.read({ source: "policy" }) populate managedTiers & administratorPolicy', async () => {
    const built = buildManagedPolicyTiers({
      remote: { model: 'opus', permissions: { deny: ['Bash(rm:*)'] } },
      file: { model: 'sonnet', cleanupPeriodDays: 14 },
      hkcu: { model: 'haiku', theme: 'dark' },
    })
    expect(built.managedTiers.map(t => t.source)).toEqual([
      'remote',
      'file',
      'hkcu',
    ])
    expect(built.managedTiers[2]?.personWritable).toBe(true)
    // administratorPolicy excludes personWritable hkcu and lets higher tier (remote) win over file
    expect(built.administratorPolicy).toEqual({
      model: 'opus',
      cleanupPeriodDays: 14,
      permissions: { deny: ['Bash(rm:*)'] },
    })

    // Live handleHostOp('settings.read', [{ source: 'policy' }]) reads parentManagedSettings tier
    setParentManagedSettings({ disableRemoteControl: true })
    const policy = (await handleHostOp('settings.read', [
      { source: 'policy' },
    ])) as Record<string, unknown>
    expect(Array.isArray(policy.managedTiers)).toBe(true)
    expect(policy.administratorPolicy).toBeDefined()
    expect(
      (policy.administratorPolicy as Record<string, unknown>)
        .disableRemoteControl,
    ).toBe(true)
  })

  test('enrichDispatchPayload populates PromptHint isShellMode and classic hook context_window', () => {
    const shellHint = enrichDispatchPayload('ui.render', {
      site: 'PromptHint',
      mode: 'bash',
      isDraft: true,
      isWorking: false,
      hint: '',
    })
    expect(shellHint.isShellMode).toBe(true)

    const normalHint = enrichDispatchPayload('ui.render', {
      site: 'PromptHint',
      isShellMode: false,
      isDraft: false,
      isWorking: false,
      hint: '',
    })
    expect('isShellMode' in normalHint).toBe(false)

    const preTool = enrichDispatchPayload('PreToolUse', {
      model: 'claude-sonnet-4-6[1m]',
      tool_name: 'Bash',
    })
    expect(preTool.context_window).toEqual({ context_window_size: 1_000_000 })

    // SessionStart must NOT receive context_window per claude-code.d.ts
    const sessionStart = enrichDispatchPayload('SessionStart', {
      model: 'claude-sonnet-4-6',
    })
    expect(sessionStart.context_window).toBeUndefined()
  })
})

describe('#30: PluginErrors.tsx sanitizes error.miss.range & claudeCodeVersion', () => {
  test('strips ANSI escapes, control chars, and bidi overrides from engine-range errors', () => {
    const maliciousRange = '\x1b[31m>=9.9.9\u202E\r\nfake\x07'
    const maliciousVer = '2.1.337\u202E\x1b[0m'

    const msg1 = formatErrorMessage({
      type: 'engine-range-unsatisfied',
      source: 'bad@mkt',
      plugin: 'bad\u202Eplugin',
      miss: {
        range: maliciousRange,
        claudeCodeVersion: maliciousVer,
        newerClaudeCodeMayFit: true,
      },
    })
    expect(msg1).not.toContain('\x1b')
    expect(msg1).not.toContain('\u202E')
    expect(msg1).not.toContain('\r')
    expect(msg1).not.toContain('\n')
    expect(msg1).toContain('needs Claude Code')
    expect(msg1).toContain('>=9.9.9')

    const msg2 = formatErrorMessage({
      type: 'autoupdate-blocked-by-engine-range',
      source: 'bad@mkt',
      plugin: 'bad-plugin',
      newVersion: '3.0.0\x1b[2J',
      miss: {
        range: maliciousRange,
        claudeCodeVersion: maliciousVer,
        newerClaudeCodeMayFit: false,
      },
    })
    expect(msg2).not.toContain('\x1b')
    expect(msg2).not.toContain('\u202E')
    expect(msg2).toContain('needs Claude Code')
  })
})

describe('#31: PluginCriticalPathCoordinator unified with sessionState.ts single owner', () => {
  afterEach(() => {
    resetWave337RuntimeForTests()
    resetSessionStateForTests()
  })

  test('reads real mainLoopRefcount from sessionState (no false excess warning) and sweeps when sessionState refcount hits 0', () => {
    const coord = getPluginCriticalPathCoordinator()
    const events: Array<{ level: string; event: string }> = []
    coord.onEvent = (level, event) => events.push({ level, event })

    setMainLoopRefcount(1)
    notifySessionStateChanged('requires_action')
    expect(coord.mainLoopRefcount).toBe(1)
    expect(getMainLoopRefcount()).toBe(1)

    // Registering a critical-path wait with real refcount=1 must NOT trigger nested_chain_count_exceeds_refcount!
    expect(coord.notifyCriticalPathWaitBlocking('ui.ask:mod:1')).toBe(true)
    expect(isWaitingOnUser()).toBe(true)
    expect(coord.givesWay()).toBe(true)
    expect(
      events.some(e => e.event === 'nested_chain_count_exceeds_refcount'),
    ).toBe(false)

    // Dropping real sessionState refcount to 0 while returning to running/idle sweeps orphaned wait -> givesWay() MUST become false!
    notifySessionStateChanged('running')
    setMainLoopRefcount(0)
    expect(getCriticalPathWaitKeys()).toEqual([])
    expect(coord.givesWay()).toBe(false)

    // Standalone constructor also delegates to the single owner cleanly
    const standalone = new PluginCriticalPathCoordinator()
    standalone.setMainLoopRefcount(2)
    expect(getMainLoopRefcount()).toBe(2)
  })
})

describe('#32: Serialized async void import() transitions in onChangeAppState.ts & streamingSession.ts', () => {
  test('onChangeAppState.ts guards readonlyState, activeGoal, and fastMode metadata imports with monotonic sequence counters', () => {
    const src = readFileSync(
      resolve(REPO_ROOT, 'src/state/onChangeAppState.ts'),
      'utf8',
    )
    expect(src).toContain('let readonlyStateSeq = 0')
    expect(src).toContain('let activeGoalSeq = 0')
    expect(src).toContain('let metadataSeq = 0')
    expect(src).toContain('if (seq !== readonlyStateSeq) return')
    expect(src).toContain('if (seq !== activeGoalSeq) return')
    expect(src).toContain('if (seq !== metadataSeq) return')
  })

  test('streamingSession.ts guards setSavedSessionsReader registration against disposeSessionListeners race', () => {
    const src = readFileSync(
      resolve(REPO_ROOT, 'src/cli/print/streamingSession.ts'),
      'utf8',
    )
    expect(src).toContain('let disposed = false')
    expect(src).toContain('if (disposed) return')
    expect(src).toContain(
      'disposeSessionListeners = () => {\n    disposed = true',
    )
  })
})

describe('#33/#34: gracefulShutdown.ts timer/closure leak & cleanup error logging', () => {
  test('waitForHeldOAuthRefresh unrefs shortenTimer and cleans up closure+timer in finally; cleanup errors are logged', () => {
    const src = readFileSync(
      resolve(REPO_ROOT, 'src/utils/gracefulShutdown.ts'),
      'utf8',
    )
    expect(src).toContain('shortenTimer.unref?.()')
    expect(src).toContain('if (shortenOAuthRefreshWait === onShorten)')
    expect(src).toContain('clearTimeout(shortenTimer)')
    expect(src).toContain('Graceful shutdown cleanup failed:')
  })
})

describe('#38: Non-interactive /usage (/cost, /stats) & /restart primary command', () => {
  afterEach(() => {
    resetPromptCacheTrackerForTests()
  })

  test('/usage supports immediate: true and usageNonInteractive supportsNonInteractive with prompt-cache cost line', async () => {
    expect(usageCommand.name).toBe('usage')
    expect(usageCommand.aliases).toEqual(['cost', 'stats'])
    expect(usageCommand.immediate).toBe(true)

    expect(usageNonInteractive.type).toBe('local')
    expect(usageNonInteractive.name).toBe('usage')
    expect(usageNonInteractive.aliases).toEqual(['cost', 'stats'])
    expect(usageNonInteractive.supportsNonInteractive).toBe(true)

    // Rate limit formatter matches 2.1.337 copy
    const formatted = formatUsageRateLimitsText({
      five_hour: { utilization: 0.42, resets_at: '3pm' },
      seven_day: { utilization: 18, resets_at: 'Mon' },
    })
    expect(formatted).toContain('Current session: 42% used · resets 3pm')
    expect(formatted).toContain(
      'Current week (all models): 18% used · resets Mon',
    )

    // Non-interactive call outputs cost + prompt-cache line when tracker active
    const now = Date.now()
    setPromptCacheTrackerForTests(
      {
        requests: 5,
        lastRequest: { ttl: '5m', at: now - 10_000 },
        warm: true,
        cachingObserved: true,
        expiresAt: now + 290_000,
        misses: 0,
        expectedRebuilds: 0,
        hitRatio: 0.92,
        cacheWriteTokens: 10_000,
        missRecacheTokens: 0,
        lastMissAt: null,
        lastActivityAt: now - 10_000,
      },
      null,
    )
    const res = await runUsageNonInteractive(
      '',
      {} as Parameters<typeof runUsageNonInteractive>[1],
    )
    expect(res.type).toBe('text')
    if (res.type === 'text') {
      expect(res.value.length).toBeGreaterThan(0)
      expect(res.value.toLowerCase()).toContain('cache')
    }
  })

  test('/restart has primary name "restart", aliases ["update"], and dynamic isRestartCommandEnabled', () => {
    expect(restartCommand.name).toBe('restart')
    expect(restartCommand.aliases).toEqual(['update'])
    expect(restartCommand.supportsNonInteractive).toBe(false)
    expect(restartCommand.description).toBe(
      'Restart Claude Code and keep this session',
    )

    expect(
      isRestartCommandEnabled({
        isTTY: true,
        platform: 'darwin',
        isNonInteractive: false,
        isRemote: false,
        flagEnabled: true,
      }),
    ).toBe(true)
    expect(
      isRestartCommandEnabled({
        isTTY: false,
        platform: 'darwin',
        isNonInteractive: false,
        isRemote: false,
        flagEnabled: true,
      }),
    ).toBe(false)
    expect(
      isRestartCommandEnabled({
        isTTY: true,
        platform: 'win32',
        isNonInteractive: false,
        isRemote: false,
        flagEnabled: true,
      }),
    ).toBe(false)
    expect(
      isRestartCommandEnabled({
        isTTY: true,
        platform: 'linux',
        isNonInteractive: false,
        isRemote: false,
        flagEnabled: false,
      }),
    ).toBe(false)
  })
})

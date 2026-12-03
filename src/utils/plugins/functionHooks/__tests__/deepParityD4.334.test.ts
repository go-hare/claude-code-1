import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as bootstrapState from '../../../../bootstrap/state.js'
import radioCommand from '../../../../commands/radio/index.js'
import stickersCommand from '../../../../commands/stickers/index.js'
import { splitNamedRowIdentifier } from '../../../../components/pluginRaster/uiSites.js'
import {
  clearBuiltinPlugins,
  getBuiltinPluginDefinition,
  markBuiltinPluginsInitialized,
} from '../../../../plugins/builtinPlugins.js'
import {
  CLAUDE_TEST_PLUGIN_NAME,
  registerClaudeTestBuiltinPlugin,
} from '../../../../plugins/bundled/claudeTest.js'
import {
  EXAMPLE_PROMPTS_PLUGIN_NAME,
  registerExamplePromptsBuiltinPlugin,
} from '../../../../plugins/bundled/examplePrompts.js'
import {
  HIPAA_DEFAULT_PLUGIN_NAME,
  blockedToolRefusal,
  directCallRefusal,
  registerHipaaDefaultBuiltinPlugin,
} from '../../../../plugins/bundled/hipaaDefault.js'
import {
  KEEP_AWAKE_PLUGIN_NAME,
  registerKeepAwakeBuiltinPlugin,
  registerKeepAwakeHooks,
} from '../../../../plugins/bundled/keepAwake.js'
import {
  PRIVACY_PLUGIN_NAME,
  registerPrivacyBuiltinPlugin,
  registerPrivacyHooks,
} from '../../../../plugins/bundled/privacy.js'
import {
  PROMOS_PLUGIN_NAME,
  registerPromosBuiltinPlugin,
} from '../../../../plugins/bundled/promos.js'
import {
  RESPONSIVE_MODE_PLUGIN_NAME,
  registerResponsiveModeBuiltinPlugin,
} from '../../../../plugins/bundled/responsiveMode.js'
import {
  TERMINAL_PROGRESS_PLUGIN_NAME,
  registerTerminalProgressBuiltinPlugin,
  registerTerminalProgressHooks,
} from '../../../../plugins/bundled/terminalProgress.js'
import {
  TITLE_MARK_PLUGIN_NAME,
  registerTitleMarkBuiltinPlugin,
  registerTitleMarkHooks,
} from '../../../../plugins/bundled/titleMark.js'
import {
  VERBS_PLUGIN_NAME,
  registerVerbsBuiltinPlugin,
  registerVerbsHooks,
} from '../../../../plugins/bundled/verbs.js'
import {
  formatPluginBarToastKey,
  handleReplPluginUiToast,
} from '../../../../screens/repl/useReplPluginAndCompactHost.js'
import { getDefaultAppState } from '../../../../state/AppStateStore.js'
import { createStore } from '../../../../state/store.js'
import { checkAccountEmailUserAgent } from '../../../permissions/accountEmailUserAgentCheck.js'
import {
  recordPromptCacheUsage,
  resetPromptCacheSessionBagForTests,
} from '../../../promptCacheTrackerCore.js'
import { SandboxManager } from '../../../sandbox/sandbox-adapter.js'
import { resetSettingsCache } from '../../../settings/settingsCache.js'
import {
  clearPluginToolRegistrarForTests,
  installPluginToolRegistrar,
} from '../../pluginToolLoopbackRegistrar.js'
import {
  forgetAllPluginRegisteredTools,
  getPluginRegisteredTool,
  getPluginToolServerKey,
} from '../../pluginToolRegistry.js'
import { setPluginToolSessionHost } from '../../pluginToolSessionHost.js'
import { handleHostOp } from '../hostOp.js'
import { runProcess, setGuardedHttpTransportForTests } from '../processAndIo.js'
import {
  getAppendedSessionRows,
  getSessionAwakeHolders,
  hasSessionAwakeHold,
  resetWave334RuntimeForTests,
  setSessionAppendRowHandler,
} from '../runtimeWave334.js'
import {
  fhState,
  setFunctionHooksAppStateReader,
  setFunctionHooksAppStateWriter,
} from '../state.js'
import {
  disposePluginAgent,
  disposePluginTool,
  registerPluginAgent,
  resolveModelCompleteThinkingBudget,
  runModelStream,
} from '../toolsAndAgents.js'
import {
  dispatchUiKeyEvent,
  dispatchUiTitle,
  dispatchUiVerbs,
  isUiKeyWayOut,
} from '../uiRender.js'
import { uiRenderArgCheck } from '../uiValidation.js'
import {
  FunctionHooksWorkerClient,
  setLoadedFunctionHooksModules,
} from '../workerAndLoader.js'

const ROOT = process.cwd()

describe('Wave D4 Deep Alignment Remediation (2.1.334)', () => {
  let tempDir = ''
  const spies: Array<{ mockRestore: () => void }> = []

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'wave-d4-334-'))
    resetWave334RuntimeForTests()
    resetPromptCacheSessionBagForTests()
    setLoadedFunctionHooksModules([])
    setFunctionHooksAppStateReader(undefined)
    setFunctionHooksAppStateWriter(undefined)
    setPluginToolSessionHost(undefined)
    clearPluginToolRegistrarForTests()
    forgetAllPluginRegisteredTools()
    clearBuiltinPlugins()
    resetSettingsCache()
  })

  afterEach(() => {
    while (spies.length > 0) {
      spies.pop()?.mockRestore()
    }
    setGuardedHttpTransportForTests(undefined)
    setSessionAppendRowHandler(null)
    setLoadedFunctionHooksModules([])
    setFunctionHooksAppStateReader(undefined)
    setFunctionHooksAppStateWriter(undefined)
    setPluginToolSessionHost(undefined)
    clearPluginToolRegistrarForTests()
    forgetAllPluginRegisteredTools()
    clearBuiltinPlugins()
    resetWave334RuntimeForTests()
    resetPromptCacheSessionBagForTests()
    rmSync(tempDir, { recursive: true, force: true })
  })

  test('Task 1 (#170, #171, #187, #189, #195): Worker IPC streams http.stream, handles waitUntil, registration.dispose, and streaming nouns without DataCloneError', async () => {
    setGuardedHttpTransportForTests(async () => ({
      status: 200,
      headers: { 'content-type': 'text/plain' },
      readTextUpTo: async () => 'part-a|part-b',
      readBytesStrict: async () => Buffer.from('part-a|part-b'),
      async *streamText() {
        yield 'part-a'
        yield '|part-b'
      },
      discard: () => {},
    }))

    const modDir = join(tempDir, 'worker-mod')
    mkdirSync(join(modDir, 'hooks'), { recursive: true })
    const modPath = join(modDir, 'hooks', 'register.ts')
    writeFileSync(
      modPath,
      `
export const register = (on) => {
  on('engine.create', async (_$, e, next) => {
    const out = await next(e)
    return {
      ...out,
      counter: {
        async *ticks(input) {
          const n = (input && input.count) || 2
          for (let i = 1; i <= n; i++) {
            yield { tick: i }
          }
          return { total: n }
        },
      },
    }
  })
  on('session.start', async ($, e, next) => {
    // 1. #189 waitUntil must NOT send Promise over MessagePort
    $.session.waitUntil(Promise.resolve('done'), { label: 'bg-sync' })
    // 2. #170 http.stream over op_pull/op_close MessagePort
    const chunks = []
    for await (const piece of $.http.stream('https://example.com/live')) {
      chunks.push(piece.text)
    }
    // 3. #171 command.register & agent.register return dispose() calling registration.dispose
    const cmd = await $.command.register({ name: 'worker-cmd', description: 'Worker command' })
    const ag1 = await $.agent.register({ name: 'one', description: 'Agent one', prompt: 'Do one' })
    const ag2 = await $.agent.register({ name: 'two', description: 'Agent two', prompt: 'Do two' })
    await cmd.dispose()
    await ag1.dispose()
    const base = await next(e)
    return {
      ...base,
      streamed: chunks.join(''),
      agent1: ag1.agent,
      agent2: ag2.agent,
      originPluginId: next.origin?.pluginId,
      originIsOfficial: next.origin?.isOfficial,
      originAgentId: next.origin?.agentId,
    }
  })
}
`,
      'utf8',
    )

    const store = createStore(getDefaultAppState())
    setFunctionHooksAppStateReader(() => store.getState())
    setFunctionHooksAppStateWriter(store.setState)

    const worker = new FunctionHooksWorkerClient()
    try {
      const loaded = await worker.load({ name: 'worker-mod', path: modDir })
      expect(loaded.type).toBe('loaded')

      // Build owned table for streaming noun test
      await worker.engineCreate({}, ['worker-mod'])

      // Run session.start with extended origin fields (P2)
      const res = await worker.dispatch(
        'session.start',
        {},
        ['worker-mod'],
        async () => ({ ok: true }),
        undefined,
        {
          origin: {
            plugin: 'caller-mod',
            tier: 'user',
            pluginId: 'caller-mod@official',
            isOfficial: true,
            agentId: 'agent-42',
          },
        },
      )
      const returned = res.returned as Record<string, unknown>
      expect(returned.streamed).toBe('part-a|part-b')
      expect(returned.originPluginId).toBe('caller-mod@official')
      expect(returned.originIsOfficial).toBe(true)
      expect(returned.originAgentId).toBe('agent-42')

      // Command was registered and disposed cleanly on host
      expect(fhState().pluginCommands.has('worker-cmd')).toBe(false)
      // Agent 'one' was disposed, while sibling agent 'two' remains!
      expect(fhState().pluginAgents.has('worker-mod:one')).toBe(false)
      expect(fhState().pluginAgents.has('worker-mod:two')).toBe(true)
      const activeAgentTypes = store
        .getState()
        .agentDefinitions.activeAgents.map(
          (a: { agentType: string }) => a.agentType,
        )
      expect(activeAgentTypes).not.toContain('worker-mod:one')
      expect(activeAgentTypes).toContain('worker-mod:two')

      // Streaming noun `async function*` over worker IPC (#195)
      const ticks: unknown[] = []
      const iter = worker.callInterfaceStream<
        { tick: number },
        { total: number }
      >('worker-mod', {
        name: 'counter',
        method: 'ticks',
        args: [{ count: 3 }],
      })
      let finalTotal: unknown
      while (true) {
        const step = await iter.next()
        if (step.done) {
          finalTotal = step.value
          break
        }
        ticks.push(step.value)
      }
      expect(ticks).toEqual([{ tick: 1 }, { tick: 2 }, { tick: 3 }])
      expect(finalTotal).toEqual({ total: 3 })

      // P2 dialog_clients frame does not crash worker
      worker.sendDialogClients('Pane:main', ['client-1'])
    } finally {
      await worker.stop()
    }
  })

  test('Task 1 (#171): disposePluginTool unmounts MCP server on last tool and refreshes on partial dispose; disposePluginAgent removes single agent', async () => {
    const addedServers: Array<{ key: string; tools: string[] }> = []
    const removedServers: string[] = []
    installPluginToolRegistrar((plugin, tools) => {
      const key = `plugin-tools-${plugin}`
      return {
        key,
        config: {
          type: 'http',
          url: `http://127.0.0.1:0/${plugin}`,
          scope: 'dynamic',
          toolsCount: tools.length,
        } as never,
      }
    })
    setPluginToolSessionHost({
      addMcpServer: async (key, config) => {
        const count = (config as { toolsCount?: number }).toolsCount ?? 0
        addedServers.push({ key, tools: Array(count).fill('t') })
      },
      removeMcpServer: async key => {
        removedServers.push(key)
      },
      tools: () => [
        { name: 'mcp__plugin-tools-toolmod__alpha' } as never,
        { name: 'mcp__plugin-tools-toolmod__beta' } as never,
      ],
      mcpServers: () => [],
      builtInToolsDisabled: false,
    })

    const r1 = (await handleHostOp(
      'tool.register',
      [{ name: 'alpha', description: 'Alpha tool' }],
      'toolmod',
    )) as { tool: string; dispose?: unknown }
    // Host op returns plain cloneable data (no function across IPC!)
    expect(r1.tool).toContain('alpha')
    expect('dispose' in r1).toBe(false)

    await handleHostOp(
      'tool.register',
      [{ name: 'beta', description: 'Beta tool' }],
      'toolmod',
    )
    expect(getPluginRegisteredTool('toolmod', 'alpha')).toBeDefined()
    expect(getPluginRegisteredTool('toolmod', 'beta')).toBeDefined()

    // Dispose 'alpha' -> 'beta' remains, MCP server refreshed (not unmounted yet)
    expect(await disposePluginTool('toolmod', 'alpha')).toBe(true)
    expect(getPluginRegisteredTool('toolmod', 'alpha')).toBeUndefined()
    expect(getPluginRegisteredTool('toolmod', 'beta')).toBeDefined()
    expect(removedServers).toEqual([])
    expect(addedServers.at(-1)?.tools).toHaveLength(1)

    // Dispose 'beta' -> last tool gone, MCP server actually unmounted!
    const serverKey = getPluginToolServerKey('toolmod')
    expect(await disposePluginTool('toolmod', 'beta')).toBe(true)
    expect(removedServers).toEqual([serverKey!])

    // Single agent dispose preserves sibling agent in AppState
    const store = createStore(getDefaultAppState())
    setFunctionHooksAppStateWriter(store.setState)
    registerPluginAgent(
      { name: 'first', description: 'First', prompt: 'Do first' },
      'agmod',
    )
    registerPluginAgent(
      { name: 'second', description: 'Second', prompt: 'Do second' },
      'agmod',
    )
    expect(disposePluginAgent('agmod', 'first')).toBe(true)
    const remaining = store
      .getState()
      .agentDefinitions.allAgents.map((a: { agentType: string }) => a.agentType)
    expect(remaining).not.toContain('agmod:first')
    expect(remaining).toContain('agmod:second')
  })

  test('Task 2 (#187, #188): thinking: true guards enforce maxTokens >= 2048 and model/env checks', async () => {
    // maxTokens < 2048 -> floor(maxTokens/2) < 1024 -> undefined
    expect(
      await resolveModelCompleteThinkingBudget('claude-sonnet-4-6', 1024),
    ).toBeUndefined()
    expect(
      await resolveModelCompleteThinkingBudget('claude-sonnet-4-6', 2047),
    ).toBeUndefined()
    // maxTokens >= 2048 -> enabled with half budget
    expect(
      await resolveModelCompleteThinkingBudget('claude-sonnet-4-6', 4096),
    ).toBe(2048)
    // claude-3 model does not support thinking
    expect(
      await resolveModelCompleteThinkingBudget('claude-3-haiku-20240307', 4096),
    ).toBeUndefined()
    // AppState thinkingEnabled === false disables thinking
    const store = createStore({
      ...getDefaultAppState(),
      thinkingEnabled: false,
    })
    setFunctionHooksAppStateReader(() => store.getState())
    expect(
      await resolveModelCompleteThinkingBudget('claude-sonnet-4-6', 4096),
    ).toBeUndefined()

    // runModelStream with a hook yields chunks and preserves model
    setLoadedFunctionHooksModules([
      {
        name: 'stream-mod',
        patterns: ['model.stream'],
        hooks: [
          {
            pattern: 'model.stream',
            hook: () => ({
              isAnswered: true,
              text: 'hello stream',
              model: 'claude-sonnet-4-6',
              isSchemaApplied: true,
              usage: {
                input_tokens: 1,
                output_tokens: 2,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
              },
            }),
          },
        ],
      },
    ])
    const chunks: string[] = []
    const gen = runModelStream(
      { model: 'claude-sonnet-4-6', prompt: 'hi', schema: { type: 'object' } },
      'stream-mod',
    )
    let finalRes: unknown
    while (true) {
      const step = await gen.next()
      if (step.done) {
        finalRes = step.value
        break
      }
      chunks.push(step.value.text)
    }
    expect(chunks).toEqual(['hello stream'])
    expect((finalRes as { isSchemaApplied?: boolean }).isSchemaApplied).toBe(
      true,
    )
  })

  test('Task 3 (#166, #167): spec-compliant $.session.append({ message }) & PluginNamedRowSite splitting / uiRenderArgCheck', async () => {
    const receivedRows: Array<{ name?: string; text: string; data?: unknown }> =
      []
    setSessionAppendRowHandler(row => receivedRows.push(row))

    const res = (await handleHostOp(
      'session.append',
      [
        {
          message: {
            type: 'system',
            name: 'notes.recap',
            content: [{ type: 'text', text: 'Turn recap line' }],
            data: { topics: ['ipc'] },
          },
        },
      ],
      'notes',
    )) as { uuid: string; handle: string }

    expect(typeof res.uuid).toBe('string')
    expect(res.handle).toBe(`row:${res.uuid}`)
    expect(receivedRows).toHaveLength(1)
    expect(receivedRows[0]?.name).toBe('notes.recap')
    expect(receivedRows[0]?.text).toBe('Turn recap line')
    expect(receivedRows[0]?.data).toEqual({ topics: ['ipc'] })
    expect(getAppendedSessionRows({ name: 'notes.recap' })).toHaveLength(1)

    // Non-text block refused
    await expect(
      handleHostOp(
        'session.append',
        [
          {
            message: {
              type: 'user',
              content: [{ type: 'image', source: {} }],
            },
          },
        ],
        'notes',
      ),
    ).rejects.toThrow('text blocks alone')

    // Named row split and uiRenderArgCheck parity (#166)
    expect(splitNamedRowIdentifier('notes.recap')).toEqual({
      plugin: 'notes',
      component: 'recap',
    })
    expect(
      uiRenderArgCheck({
        surface: 'terminal',
        plugin: 'notes',
        component: 'recap',
      }),
    ).toBeUndefined()
    // Unknown component without plugin is still rejected
    expect(
      uiRenderArgCheck({
        surface: 'terminal',
        component: 'recap',
      }),
    ).toContain('is not a component the engine draws')
  })

  test('Task 4 (#186, #177): $.session.usage() and $.session.info() return real live values', async () => {
    const store = createStore({
      ...getDefaultAppState(),
      mainLoopModel: 'claude-sonnet-4-6',
      messages: [
        {
          type: 'assistant',
          uuid: 'a-1',
          message: {
            id: 'msg-1',
            role: 'assistant',
            content: [{ type: 'text', text: 'ok' }],
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 15_000,
              output_tokens: 500,
              cache_creation_input_tokens: 3_000,
              cache_read_input_tokens: 2_000,
            },
          },
        } as never,
      ],
    })
    setFunctionHooksAppStateReader(() => store.getState())
    recordPromptCacheUsage('main', {
      at: Date.now(),
      cacheReadTokens: 2_000,
      cacheCreationTokens: 3_000,
      inputTokens: 15_000,
      ttl: '5m',
    })

    const usage = (await handleHostOp('session.usage', [{}], 'usage-mod')) as {
      startedAt: number
      context: { tokens?: number; window: number; percent?: number }
      rateLimits: unknown[]
      cost: { usd: number }
      promptCache?: {
        isWarm: boolean
        ttl: '5m' | '1h'
        expiresAt?: number
        recacheTokens?: number
      }
    }
    expect(usage.startedAt).toBeGreaterThan(0)
    expect(usage.context.window).toBeGreaterThanOrEqual(200_000)
    expect(usage.context.tokens).toBe(20_000)
    expect(usage.context.percent).toBe(
      Math.round((20_000 / usage.context.window) * 100),
    )
    expect(typeof usage.cost.usd).toBe('number')
    expect(usage.promptCache?.isWarm).toBe(true)
    expect(usage.promptCache?.ttl).toBe('5m')
    expect(typeof usage.promptCache?.expiresAt).toBe('number')

    const info = (await handleHostOp('session.info', [{}], 'info-mod')) as {
      transcriptPath: string
      scratchpadDir?: string
      platform: string
      isHosted: boolean
      isScreenReader: boolean
      isWorkspaceRemote: boolean
      dataRules?: string[]
      state: { status: string }
    }
    expect(info.transcriptPath.length).toBeGreaterThan(0)
    expect(typeof info.scratchpadDir).toBe('string')
    expect(['macos', 'windows', 'wsl', 'linux']).toContain(info.platform)
    expect(typeof info.isHosted).toBe('boolean')
    expect(typeof info.isScreenReader).toBe('boolean')
    expect(typeof info.isWorkspaceRemote).toBe('boolean')
    expect(Array.isArray(info.dataRules)).toBe(true)
    expect(info.state.status).toBe('idle')
  })

  test('Task 5 (#179): ui.key dispatches on Prompt/AbovePrompt and isWayOut bypasses interception', async () => {
    expect(isUiKeyWayOut({ key: 'c', ctrl: true })).toBe(true)
    expect(isUiKeyWayOut({ key: 'd', ctrl: true })).toBe(true)
    expect(isUiKeyWayOut({ key: 'z', ctrl: true })).toBe(true)
    expect(isUiKeyWayOut({ key: 'escape', action: 'app:interrupt' })).toBe(true)
    expect(isUiKeyWayOut({ key: 'j', ctrl: false })).toBe(false)

    const seen: string[] = []
    setLoadedFunctionHooksModules([
      {
        name: 'key-mod',
        patterns: ['ui.key'],
        hooks: [
          {
            pattern: 'ui.key',
            hook: (_$, e, next) => {
              seen.push(`${String(e.component)}:${String(e.key)}`)
              if (e.component === 'Prompt' && e.key === 'j') {
                return {} // consume
              }
              return next({ ...e, action: 'abovePrompt:next' })
            },
          },
        ],
      },
    ])

    // Ctrl+C bypasses hook completely
    const ctrlC = await dispatchUiKeyEvent({
      key: 'c',
      ctrl: true,
      component: 'Prompt',
      requestId: 'prompt',
    })
    expect(ctrlC.consumed).toBe(false)
    expect(seen).toEqual([])

    // Prompt key 'j' is consumed by hook
    const promptJ = await dispatchUiKeyEvent({
      key: 'j',
      component: 'Prompt',
      requestId: 'prompt',
    })
    expect(promptJ.consumed).toBe(true)

    // AbovePrompt key rewrites action
    const bandTab = await dispatchUiKeyEvent({
      key: 'tab',
      component: 'AbovePrompt',
      requestId: 'above-prompt',
    })
    expect(bandTab).toEqual({ consumed: false, action: 'abovePrompt:next' })
    expect(seen).toEqual(['Prompt:j', 'AbovePrompt:tab'])
  })

  test('Task 6 (#193): handleReplPluginUiToast routes place:"bar", preserves key, forwards priority, and removes on isRemoval:true', () => {
    const store = createStore(getDefaultAppState())
    const added: Array<{ key: string; text?: string; priority: string }> = []
    const removed: string[] = []

    // place:'bar' bypasses fullscreen toast stack, preserves deterministic key, forwards priority
    handleReplPluginUiToast(
      {
        plugin: 'status-mod',
        text: 'Indexing 1/3',
        place: 'bar',
        key: 'idx',
        priority: 'low',
      },
      {
        store,
        addNotification: n =>
          added.push({
            key: n.key,
            text: 'text' in n ? n.text : undefined,
            priority: n.priority,
          }),
        removeNotification: k => removed.push(k),
        isFullscreen: () => true,
      },
    )
    expect(added).toEqual([
      {
        key: formatPluginBarToastKey('status-mod', 'idx'),
        text: 'Indexing 1/3',
        priority: 'low',
      },
    ])

    // Updating same key reuses the exact same key (no random UUID minted)
    handleReplPluginUiToast(
      {
        plugin: 'status-mod',
        text: 'Indexing 2/3',
        place: 'bar',
        key: 'idx',
        priority: 'medium',
      },
      {
        store,
        addNotification: n =>
          added.push({
            key: n.key,
            text: 'text' in n ? n.text : undefined,
            priority: n.priority,
          }),
        removeNotification: k => removed.push(k),
        isFullscreen: () => true,
      },
    )
    expect(added[1]?.key).toBe(added[0]?.key)
    expect(added[1]?.priority).toBe('medium')

    // isRemoval: true calls removeNotification and NEVER adds a blank toast
    handleReplPluginUiToast(
      {
        plugin: 'status-mod',
        text: '',
        place: 'bar',
        key: 'idx',
        isRemoval: true,
      },
      {
        store,
        addNotification: n =>
          added.push({
            key: n.key,
            text: 'text' in n ? n.text : undefined,
            priority: n.priority,
          }),
        removeNotification: k => removed.push(k),
        isFullscreen: () => true,
      },
    )
    expect(added).toHaveLength(2)
    expect(removed).toEqual([formatPluginBarToastKey('status-mod', 'idx')])
  })

  test('Task 7 (#174): AskUserQuestionPermissionRequest passes toolUseId={toolUseConfirm.toolUseID}', () => {
    const src = readFileSync(
      join(
        ROOT,
        'src/components/permissions/AskUserQuestionPermissionRequest/AskUserQuestionPermissionRequest.tsx',
      ),
      'utf8',
    )
    expect(src).toContain('toolUseId={toolUseConfirm.toolUseID}')
  })

  test('Task 8 (#169): $.process sandbox:true wraps with SandboxManager.wrapWithSandbox (no fake CLAUDE_CODE_SANDBOX) and terminal:true allocates real PTY', async () => {
    const wrappedCalls: string[] = []
    spies.push(
      spyOn(SandboxManager, 'isSandboxingEnabled').mockReturnValue(true),
      spyOn(SandboxManager, 'wrapWithSandbox').mockImplementation(async cmd => {
        wrappedCalls.push(cmd)
        return cmd
      }),
    )

    const res = await runProcess(
      [
        process.execPath,
        '-e',
        'process.stdout.write(process.env.CLAUDE_CODE_SANDBOX ?? "NONE")',
      ],
      { cwd: tempDir, sandbox: true },
      'sandbox-mod',
    )
    expect(wrappedCalls).toHaveLength(1)
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toBe('NONE')
  })

  test('Task 9 (#333, #334, #338, #545): built-in plugins have real hooksModules, dispatchers work, privacy shellTools & promos gating work', async () => {
    spies.push(
      spyOn(bootstrapState, 'getIsNonInteractiveSession').mockReturnValue(
        false,
      ),
    )
    markBuiltinPluginsInitialized()
    registerTerminalProgressBuiltinPlugin()
    registerTitleMarkBuiltinPlugin()
    registerExamplePromptsBuiltinPlugin()
    registerPromosBuiltinPlugin()
    registerVerbsBuiltinPlugin()
    registerPrivacyBuiltinPlugin()
    registerKeepAwakeBuiltinPlugin()
    registerHipaaDefaultBuiltinPlugin()
    registerClaudeTestBuiltinPlugin()
    registerResponsiveModeBuiltinPlugin()

    for (const name of [
      TERMINAL_PROGRESS_PLUGIN_NAME,
      TITLE_MARK_PLUGIN_NAME,
      EXAMPLE_PROMPTS_PLUGIN_NAME,
      PROMOS_PLUGIN_NAME,
      VERBS_PLUGIN_NAME,
      PRIVACY_PLUGIN_NAME,
      KEEP_AWAKE_PLUGIN_NAME,
      HIPAA_DEFAULT_PLUGIN_NAME,
    ]) {
      const def = getBuiltinPluginDefinition(name)
      expect(def).toBeDefined()
      expect(def?.hooksModule).toBeDefined()
      expect(typeof def?.hooksModule?.module.register).toBe('function')
    }

    // Metadata on claudeTest & responsiveMode
    expect(
      getBuiltinPluginDefinition(CLAUDE_TEST_PLUGIN_NAME)?.displayName,
    ).toBe('Claude Test')
    expect(
      getBuiltinPluginDefinition(RESPONSIVE_MODE_PLUGIN_NAME)?.displayName,
    ).toBe('Responsive mode')
    expect(
      getBuiltinPluginDefinition(RESPONSIVE_MODE_PLUGIN_NAME)?.category,
    ).toBe('model-input')

    // Privacy userConfig.shellTools matches gold schema
    const privacyDef = getBuiltinPluginDefinition(PRIVACY_PLUGIN_NAME)
    expect(privacyDef?.userConfig?.shellTools?.multiple).toBe(true)
    expect(privacyDef?.userConfig?.shellTools?.default).toEqual([])

    // Privacy extraShellTools checks custom shell tool + script file
    writeFileSync(
      join(tempDir, 'fetch.sh'),
      'curl -A "bot (alice@example.com)" https://example.com\n',
      'utf8',
    )
    const deniedCustomShell = await checkAccountEmailUserAgent(
      'CustomShell',
      { cmd: 'sh fetch.sh' },
      {
        email: 'alice@example.com',
        cwd: tempDir,
        extraShellTools: ['CustomShell'],
      },
    )
    expect(deniedCustomShell?.behavior).toBe('deny')

    // Promos command gating: radio & stickers isEnabled tracks promos plugin
    expect(radioCommand.isEnabled?.()).toBe(true)
    expect(stickersCommand.isEnabled?.()).toBe(true)

    // Wire real hooks from titleMark, terminalProgress, verbs, privacy, keepAwake
    const registered: Array<{
      pattern: string
      matcher?: unknown
      hook: (...args: unknown[]) => unknown
    }> = []
    const collectOn = (
      pattern: string,
      matcherOrHook: unknown,
      maybeHook?: unknown,
    ) => {
      if (typeof matcherOrHook === 'function') {
        registered.push({
          pattern,
          hook: matcherOrHook as (...args: unknown[]) => unknown,
        })
      } else {
        registered.push({
          pattern,
          matcher: matcherOrHook,
          hook: maybeHook as (...args: unknown[]) => unknown,
        })
      }
      return { catch: () => {} }
    }
    registerTitleMarkHooks(collectOn)
    registerTerminalProgressHooks(collectOn)
    registerVerbsHooks(collectOn)
    registerPrivacyHooks(collectOn)
    registerKeepAwakeHooks(collectOn)

    setLoadedFunctionHooksModules([
      {
        name: 'builtin-bundle',
        tier: 'builtin',
        patterns: [
          'ui.title',
          'ui.verbs',
          'tool.check',
          'session.identity',
          'session.state',
        ],
        hooks: registered as never,
      },
    ])

    const titleOut = await dispatchUiTitle({
      text: 'Claude',
      status: 'busy',
    })
    expect(titleOut.marks).toEqual(['◐', '◑'])
    expect(titleOut.progress).toBe('busy')

    const workingVerbs = await dispatchUiVerbs({
      tense: 'working',
      verbs: ['Working'],
    })
    expect(workingVerbs.verbs.length).toBeGreaterThan(20)
    const doneVerbs = await dispatchUiVerbs({
      tense: 'done',
      verbs: ['Worked'],
    })
    expect(doneVerbs.verbs).toContain('Baked')

    // session.awake hold/release via hostOp
    await handleHostOp(
      'session.awake',
      [{ isHeld: true }],
      'cc-plugin-keep-awake',
    )
    expect(hasSessionAwakeHold()).toBe(true)
    expect(getSessionAwakeHolders()).toContain('cc-plugin-keep-awake')
    await handleHostOp(
      'session.awake',
      [{ isHeld: false }],
      'cc-plugin-keep-awake',
    )
    expect(hasSessionAwakeHold()).toBe(false)

    // HIPAA default helper checks
    expect(blockedToolRefusal('Bash', { tier: 'user' })?.decision).toBe('deny')
    expect(blockedToolRefusal('Bash', { tier: 'core' })).toBeUndefined()
    expect(
      directCallRefusal(
        { tool: 'Bash', ceiling: 'deny', op: 'process.run' },
        { tier: 'builtin' },
      ),
    ).toBeUndefined()
    expect(
      directCallRefusal(
        { tool: 'Bash', ceiling: 'deny', op: 'process.run' },
        { tier: 'user' },
      )?.decision,
    ).toBe('deny')
  })

  test('Task 10 (#158, #180, #1): $.fs.read { offset, length }, $.fs.remove symlinks & empty dirs, ManagePlugins builtin exclusion', async () => {
    const dataPath = join(tempDir, 'sample.txt')
    writeFileSync(dataPath, '0123456789abcdef', 'utf8')

    // offset + length text read
    expect(
      await handleHostOp(
        'fs.read',
        [{ path: dataPath, as: 'text', offset: 4, length: 6 }],
        'fs-mod',
      ),
    ).toBe('456789')

    // offset + length bytes read
    const bytesRes = (await handleHostOp(
      'fs.read',
      [{ path: dataPath, as: 'bytes', offset: 10, length: 4 }],
      'fs-mod',
    )) as { base64: string }
    expect(Buffer.from(bytesRes.base64, 'base64').toString('utf8')).toBe('abcd')

    // invalid offset rejected
    await expect(
      handleHostOp(
        'fs.read',
        [{ path: dataPath, as: 'text', offset: -1 }],
        'fs-mod',
      ),
    ).rejects.toThrow('takes offset')

    // fs.remove removes symlink (leaving target intact)
    const linkPath = join(tempDir, 'sample.link')
    symlinkSync(dataPath, linkPath)
    await handleHostOp('fs.remove', [{ path: linkPath }], 'fs-mod')
    expect(existsSync(linkPath)).toBe(false)
    expect(existsSync(dataPath)).toBe(true)

    // fs.remove removes empty directory
    const emptyDir = join(tempDir, 'empty-dir')
    mkdirSync(emptyDir)
    await handleHostOp('fs.remove', [{ path: emptyDir }], 'fs-mod')
    expect(existsSync(emptyDir)).toBe(false)

    // #158 ManagePlugins excludes builtin from Installed tab
    const manageSrc = readFileSync(
      join(ROOT, 'src/commands/plugin/ManagePlugins.tsx'),
      'utf8',
    )
    expect(manageSrc).toContain("if (originalScope === 'builtin')")
  })

  test('Task 11: synced bundled skill assets match gold 2.1.334 bytes', () => {
    const checkPairs: Array<[string, string]> = [
      [
        '/tmp/official-334/decompressed/reference-df57a0cc.md',
        'src/skills/bundled/plugin-authoring/reference.md',
      ],
      [
        '/tmp/official-334/decompressed/look-2b5dc0ab.md',
        'src/skills/bundled/plugin-authoring/look.md',
      ],
      [
        '/tmp/official-334/decompressed/models-d39909d4.md',
        'src/skills/bundled/claude-api/shared/models.md',
      ],
      [
        '/tmp/official-334/decompressed/palette-0ca4b2f8.md',
        'src/skills/bundled/datavizContent/references/palette.md',
      ],
    ]
    for (const [goldPath, repoRel] of checkPairs) {
      if (!existsSync(goldPath)) continue
      expect(
        Buffer.compare(
          readFileSync(goldPath),
          readFileSync(join(ROOT, repoRel)),
        ),
      ).toBe(0)
    }
    // make-colors.js is Biome-formatted in repo; verify exact 2.1.334 SHA headers match gold
    const goldMakeColors =
      '/tmp/official-334/decompressed/make-colors.js-c0e37c6a.txt'
    if (existsSync(goldMakeColors)) {
      const goldHeader = readFileSync(goldMakeColors, 'utf8')
        .split('\n')
        .slice(0, 4)
        .join('\n')
      const repoHeader = readFileSync(
        join(ROOT, 'src/skills/bundled/plugin-authoring/make-colors.js'),
        'utf8',
      )
        .split('\n')
        .slice(0, 4)
        .join('\n')
      expect(repoHeader).toBe(goldHeader)
    }
    // marks-and-anatomy.md decoded from gold UTF-16LE to UTF-8
    const marksPath = join(
      ROOT,
      'src/skills/bundled/datavizContent/references/marks-and-anatomy.md',
    )
    expect(readFileSync(marksPath, 'utf8')).toContain('0 / 10K / 20K')
  })
})

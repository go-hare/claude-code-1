import {
  EventEmitter,
  InputEvent,
  KeyHold,
  replayInputEvent,
  type KeyHoldAsker,
  type KeyHoldKey,
} from '@anthropic/ink'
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
import { resolveKeyHoldUiKeyName } from '../../../../components/pluginRaster/paneSite.js'
import { splitNamedRowIdentifier } from '../../../../components/pluginRaster/uiSites.js'
import {
  clearBuiltinPlugins,
  getBuiltinPluginDefinition,
  markBuiltinPluginsInitialized,
} from '../../../../plugins/builtinPlugins.js'
import {
  TIPS_PLUGIN_NAME,
  registerTipsBuiltinPlugin,
  registerTipsHooks,
} from '../../../../plugins/bundled/tips.js'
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
import { mapUiTitleProgressToTerminalProgress } from '../../../../screens/repl/TranscriptComponents.js'
import {
  formatPluginBarToastKey,
  handleReplPluginUiToast,
} from '../../../../screens/repl/useReplPluginAndCompactHost.js'
import { getTipToShowOnSpinner } from '../../../../services/tips/tipScheduler.js'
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
import {
  callPluginInterface,
  closeCallStreamsForEnvironment,
  getOpenCallStreamCountForTests,
  pluginEngine,
  wrapHookStream,
} from '../pluginEngine.js'
import {
  CLAUDE_CODE_CHILD_ENV_PREFIX,
  buildSandboxedPluginCommand,
  isolatePluginChildEnv,
  runProcess,
  setGuardedHttpTransportForTests,
  spawnProcessStream,
} from '../processAndIo.js'
import { focusPane, getPanesState, setPanesState } from '../panes.js'
import { bindPluginFocusHost } from '../uiSites.js'
import {
  drainSessionWaitUntil,
  getAppendedSessionRows,
  getDialogClientsForSite,
  getSessionAwakeHolders,
  hasSessionAwakeHold,
  resetWave334RuntimeForTests,
  setDialogClientsForSite,
  setSessionAppendRowHandler,
  setSessionAwakeDriver,
  setSessionAwakeHold,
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
  dispatchUiTip,
  dispatchUiTitle,
  dispatchUiVerbs,
  isUiKeyWayOut,
  runInterfaceCall,
  sanitizeUiTipText,
} from '../uiRender.js'
import { uiRenderArgCheck } from '../uiValidation.js'
import {
  FunctionHooksWorkerClient,
  setLoadedFunctionHooksModules,
  unloadModule,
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

    // runModelStream dispatches `model.complete` (official kTi/iLo) and yields text as one piece when intercepted
    setLoadedFunctionHooksModules([
      {
        name: 'stream-mod',
        patterns: ['model.complete'],
        hooks: [
          {
            pattern: 'model.complete',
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

  test('Post-D P0-1: KeyHold askKeys & replayInputEvent pass unconsumed keys through without swallowing, site:prompt, and full Zv.isWayOut', async () => {
    // 1. Full gold Zv.isWayOut coverage
    for (const wayOut of [
      { key: 'c', ctrl: true },
      { key: 'd', ctrl: true },
      { key: 'z', ctrl: true },
      { key: 'escape' },
      { key: 'x', action: 'app:interrupt' },
      { key: 'x', action: 'app:exit' },
      { key: 'x', action: 'chat:killAgents' },
      { key: 'x', action: 'pane:close' },
      { key: 'x', action: 'abovePrompt:toggle' },
      { key: 'x', action: 'chat:cancel' },
      { key: 'x', action: 'abovePrompt:leave' },
      { key: 'x', action: 'confirm:no' },
    ]) {
      expect(isUiKeyWayOut(wayOut)).toBe(true)
    }
    expect(isUiKeyWayOut({ key: 'a', ctrl: false })).toBe(false)

    // 2. KeyHold replays unconsumed keystrokes AND flushes FIFO queued keys
    type TestEntry = {
      key: KeyHoldKey
      soloKeypress: boolean
      arrivedAt: number
    }
    const dispatched: string[] = []
    const hold = new KeyHold<TestEntry>({
      keyOf: entry => entry.key,
      replay: (_entry, fn) => fn(),
      dispatch: entry => dispatched.push(entry.key.key),
    })
    let releaseFirst!: () => void
    const asker: KeyHoldAsker = {
      seat: () => 'Prompt:site:prompt',
      isWayOut: k => isUiKeyWayOut({ key: k.name || k.key, ctrl: k.ctrl }),
      askFor: k => {
        if (k.key === 'a') {
          return async ({ pass }) => {
            await new Promise<void>(r => {
              releaseFirst = r
            })
            pass()
          }
        }
        if (k.key === 'x') {
          return async ({ take }) => {
            take('ui.key')
          }
        }
        return undefined
      },
    }
    hold.askers.add(asker)
    const makeEntry = (ch: string): TestEntry => ({
      soloKeypress: true,
      arrivedAt: Date.now(),
      key: {
        name: ch,
        key: ch,
        sequence: ch,
        ctrl: false,
        shift: false,
        meta: false,
        superKey: false,
        parsed: {
          kind: 'key',
          name: ch,
          fn: false,
          ctrl: false,
          meta: false,
          shift: false,
          option: false,
          super: false,
          sequence: ch,
          raw: ch,
        },
      },
    })
    expect(hold.takes(makeEntry('a'))).toBe(true)
    // While 'a' is held, 'b' queues in FIFO order
    expect(hold.takes(makeEntry('b'))).toBe(true)
    expect(dispatched).toEqual([])
    releaseFirst()
    await new Promise(r => setTimeout(r, 15))
    expect(dispatched).toEqual(['a', 'b'])

    // Consumed key 'x' is NOT dispatched
    expect(hold.takes(makeEntry('x'))).toBe(true)
    await new Promise(r => setTimeout(r, 15))
    expect(dispatched).toEqual(['a', 'b'])

    // 3. Direct InputEvent fallback: replayInputEvent delivers to downstream listeners with isReplayed=true
    const emitter = new EventEmitter()
    let interceptCount = 0
    const receivedDownstream: string[] = []
    emitter.prependListener('input', (event: InputEvent) => {
      if (event.isReplayed) return
      interceptCount++
      event.stopImmediatePropagation()
      queueMicrotask(() => {
        replayInputEvent(emitter, event)
      })
    })
    emitter.on('input', (event: InputEvent) => {
      receivedDownstream.push(`${event.input}:${event.isReplayed}`)
    })
    emitter.emit(
      'input',
      new InputEvent({
        kind: 'key',
        name: 'k',
        fn: false,
        ctrl: false,
        meta: false,
        shift: false,
        option: false,
        super: false,
        sequence: 'k',
        raw: 'k',
      }),
    )
    await new Promise(r => setTimeout(r, 10))
    expect(interceptCount).toBe(1)
    expect(receivedDownstream).toEqual(['k:true'])

    // 4. Prompt uses 'site:prompt' and wires askKeys + replayInputEvent; AbovePrompt wires askKeys + replayInputEvent
    const promptSrc = readFileSync(
      join(
        ROOT,
        'src/components/PromptInput/promptInput/usePromptRawInput.tsx',
      ),
      'utf8',
    )
    expect(promptSrc).toContain("requestId: 'site:prompt'")
    expect(promptSrc).toContain('askKeys')
    expect(promptSrc).toContain('replayInputEvent')
    const aboveSrc = readFileSync(
      join(ROOT, 'src/components/pluginRaster/abovePromptSite.tsx'),
      'utf8',
    )
    expect(aboveSrc).toContain('askKeys')
    expect(aboveSrc).toContain('replayInputEvent')
  })

  test('Post-D P1-1: $.session.waitUntil rejects functions, refuses hosted cloud, and genuinely waits on host in worker mode', async () => {
    // 1. Rejects function arguments
    const eng = pluginEngine({ name: 'wait-mod' }, 'wait-mod') as {
      session: { waitUntil: (work: unknown, opts?: unknown) => unknown }
    }
    expect(() => eng.session.waitUntil(() => Promise.resolve())).toThrow(
      'wait-mod: $.session.waitUntil takes a promise, not a function',
    )

    // 2. Refuses Anthropic-hosted cloud sessions
    const prevRemote = process.env.CLAUDE_CODE_REMOTE
    const prevKind = process.env.CLAUDE_CODE_ENVIRONMENT_KIND
    try {
      process.env.CLAUDE_CODE_REMOTE = '1'
      delete process.env.CLAUDE_CODE_ENVIRONMENT_KIND
      await expect(
        handleHostOp(
          'session.waitUntil',
          [{ label: 'cloud-work' }],
          'wait-mod',
        ),
      ).rejects.toThrow(
        "refused: the hosted server's exit is not the session's own",
      )
    } finally {
      if (prevRemote === undefined) delete process.env.CLAUDE_CODE_REMOTE
      else process.env.CLAUDE_CODE_REMOTE = prevRemote
      if (prevKind === undefined)
        delete process.env.CLAUDE_CODE_ENVIRONMENT_KIND
      else process.env.CLAUDE_CODE_ENVIRONMENT_KIND = prevKind
    }

    // 3. Real worker mode: host drainSessionWaitUntil genuinely waits until worker promise settles
    const waitModDir = join(tempDir, 'wait-worker-mod')
    mkdirSync(join(waitModDir, 'hooks'), { recursive: true })
    writeFileSync(
      join(waitModDir, 'hooks', 'register.ts'),
      [
        'export const register = (on) => {',
        "  on('session.start', async ($, e, next) => {",
        '    const work = new Promise(resolve => {',
        '      $.clock.after(80, async () => {',
        "        await $.store.set('wu', 'done')",
        '        resolve()',
        '      })',
        '    })',
        "    $.session.waitUntil(work, { label: 'flush-marker' })",
        '    return { ...(await next(e)), ok: true }',
        '  })',
        '}',
      ].join('\n'),
    )
    const worker = new FunctionHooksWorkerClient()
    try {
      const loaded = await worker.load({
        name: 'wait-worker-mod',
        path: waitModDir,
      })
      expect(loaded.type).toBe('loaded')
      await worker.dispatch(
        'session.start',
        {},
        ['wait-worker-mod'],
        async arg => arg,
      )
      await new Promise(r => setTimeout(r, 15))
      expect(fhState().pluginStore.get('wait-worker-mod\0wu')).toBeUndefined()
      const drained = await drainSessionWaitUntil({ capMs: 2000 })
      expect(drained).toEqual({ settled: 1, timedOut: false })
      expect(fhState().pluginStore.get('wait-worker-mod\0wu')).toBe('done')
    } finally {
      await worker.stop()
    }
  })

  test('Post-D P1-2: $.model.stream dispatches model.complete (not model.stream) and exposes HookStream.result', async () => {
    let sawModelStreamHook = false
    let sawModelCompleteHook = false
    setLoadedFunctionHooksModules([
      {
        name: 'wrong-event-mod',
        patterns: ['model.stream'],
        hooks: [
          {
            pattern: 'model.stream',
            hook: () => {
              sawModelStreamHook = true
              return { isAnswered: true, text: 'wrong' }
            },
          },
        ],
      },
      {
        name: 'right-event-mod',
        patterns: ['model.complete'],
        hooks: [
          {
            pattern: 'model.complete',
            hook: () => {
              sawModelCompleteHook = true
              return {
                isAnswered: true,
                text: 'from model.complete',
                model: 'claude-sonnet-4-6',
                usage: {
                  input_tokens: 3,
                  output_tokens: 4,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                },
              }
            },
          },
        ],
      },
    ])
    const eng = pluginEngine({ name: 'caller-mod' }, 'caller-mod') as {
      model: {
        stream: (req: Record<string, unknown>) => AsyncGenerator<
          { text: string },
          unknown,
          unknown
        > & {
          result: Promise<{
            isAnswered: boolean
            text?: string
            model?: string
          }>
        }
      }
      http: {
        stream: (url: string) => AsyncGenerator<
          { text: string },
          unknown,
          unknown
        > & {
          result: Promise<{ status: number; ok: boolean; text: string }>
        }
      }
    }
    const reply = eng.model.stream({
      model: 'claude-sonnet-4-6',
      prompt: 'ping',
    })
    expect(reply.result).toBeInstanceOf(Promise)
    const pieces: string[] = []
    for await (const piece of reply) {
      pieces.push(piece.text)
    }
    const finalModelRes = await reply.result
    expect(sawModelStreamHook).toBe(false)
    expect(sawModelCompleteHook).toBe(true)
    expect(pieces).toEqual(['from model.complete'])
    expect(finalModelRes.isAnswered).toBe(true)
    expect(finalModelRes.model).toBe('claude-sonnet-4-6')

    // HookStream.result on $.http.stream
    setGuardedHttpTransportForTests(async () => ({
      status: 200,
      headers: { 'content-type': 'text/plain' },
      readTextUpTo: async () => 'chunked-http',
      readBytesStrict: async () => Buffer.from('chunked-http'),
      async *streamText() {
        yield 'chunked-http'
      },
      discard: () => {},
    }))
    try {
      const httpReply = eng.http.stream('https://example.com/stream')
      expect(httpReply.result).toBeInstanceOf(Promise)
      const httpChunks: string[] = []
      for await (const c of httpReply) {
        httpChunks.push(c.text)
      }
      const httpRes = await httpReply.result
      expect(httpChunks).toEqual(['chunked-http'])
      expect(httpRes.status).toBe(200)
      expect(httpRes.ok).toBe(true)
    } finally {
      setGuardedHttpTransportForTests(undefined)
    }

    // Early close rejects .result with gold message
    const early = wrapHookStream(async function* () {
      yield 'one'
      yield 'two'
      return 'done'
    })
    expect(await early.next()).toEqual({ done: false, value: 'one' })
    await early.return('cancelled')
    await expect(early.result).rejects.toThrow(
      'the stream was closed before its result',
    )
  })

  test('Post-D P1-3: buildSandboxedPluginCommand uses bash (not /bin/sh) and PTY terminal closes in finally on error', async () => {
    const enabledSpy = spyOn(
      SandboxManager,
      'isSandboxingEnabled',
    ).mockReturnValue(true)
    const wrapSpy = spyOn(SandboxManager, 'wrapWithSandbox').mockImplementation(
      async (cmd: string) => cmd,
    )
    spies.push(enabledSpy, wrapSpy)
    const built = await buildSandboxedPluginCommand(
      ['echo', "hello\nworld's"],
      {},
      false,
    )
    expect(built.shell).toBe('bash')
    expect(built.args[0]).toBe('-c')
    expect(built.args[1]).toContain("$'")

    // Verify PTY close runs in finally even when proc.exited rejects
    const procSrc = readFileSync(
      join(ROOT, 'src/utils/plugins/functionHooks/processAndIo.ts'),
      'utf8',
    )
    const finallyBlock = procSrc.slice(
      procSrc.indexOf('const exitCode = await proc.exited'),
      procSrc.indexOf(
        '// Fall through to standard spawn if PTY allocation failed',
      ),
    )
    expect(finallyBlock).toContain('finally {')
    expect(finallyBlock.indexOf('proc.terminal?.close()')).toBeGreaterThan(
      finallyBlock.indexOf('finally {'),
    )
  })

  test('Post-D P1-4: openCallStreams cleans up on throw/unload, runInterfaceCall streams over worker IPC, passed_by forwards from worker, and dialogClients cleans up', async () => {
    // 1. openCallStreams cleans up on throw & unload
    let cleanedUp = false
    fhState().ownedTables.set('stream-err-mod', {
      svc: {
        failing: async function* () {
          try {
            yield 'first'
            throw new Error('boom mid-stream')
          } finally {
            cleanedUp = true
          }
        },
        hanging: async function* () {
          try {
            yield 'hello'
            await new Promise(() => {})
          } finally {
            cleanedUp = true
          }
        },
      },
    })
    const beforeCount = getOpenCallStreamCountForTests()
    expect(
      await callPluginInterface(
        'stream-err-mod',
        { name: 'svc', method: 'failing' },
        [],
        [],
        undefined,
        { stream: 901 },
      ),
    ).toEqual({ done: false, value: 'first' })
    expect(getOpenCallStreamCountForTests()).toBe(beforeCount + 1)
    await expect(
      callPluginInterface(
        'stream-err-mod',
        { name: 'svc', method: 'failing' },
        [],
        [],
        undefined,
        { stream: 901 },
      ),
    ).rejects.toThrow('boom mid-stream')
    expect(getOpenCallStreamCountForTests()).toBe(beforeCount)

    cleanedUp = false
    await callPluginInterface(
      'stream-err-mod',
      { name: 'svc', method: 'hanging' },
      [],
      [],
      undefined,
      { stream: 902 },
    )
    expect(getOpenCallStreamCountForTests()).toBe(beforeCount + 1)
    closeCallStreamsForEnvironment('stream-err-mod')
    expect(getOpenCallStreamCountForTests()).toBe(beforeCount)
    await new Promise(r => setTimeout(r, 10))
    expect(cleanedUp).toBe(true)

    // 2. dialogClientsBySite stores and clears on empty/null
    setDialogClientsForSite('pane:1', [{ id: 'c1' }])
    expect(getDialogClientsForSite('pane:1')).toEqual([{ id: 'c1' }])
    setDialogClientsForSite('pane:1', [])
    expect(getDialogClientsForSite('pane:1')).toBeUndefined()

    // 3. Real worker: runInterfaceCall({ stream: true }) uses callInterfaceStream & worker emits passed_by
    const ifaceModDir = join(tempDir, 'iface-stream-mod')
    mkdirSync(join(ifaceModDir, 'hooks'), { recursive: true })
    writeFileSync(
      join(ifaceModDir, 'hooks', 'register.ts'),
      [
        'export const register = (on) => {',
        "  on('engine.create', async (_$, e, next) => {",
        '    const out = await next(e)',
        '    return {',
        '      ...out,',
        '      demo: {',
        '        async *ticks(input) {',
        "          yield { n: 1, tag: input?.tag ?? '' }",
        "          yield { n: 2, tag: input?.tag ?? '' }",
        '          return { total: 2 }',
        '        },',
        '      },',
        '    }',
        '  })',
        '}',
      ].join('\n'),
    )
    const worker = new FunctionHooksWorkerClient()
    const prevWorker = fhState().functionHooksWorker
    fhState().functionHooksWorker = worker
    try {
      const loaded = await worker.load({
        name: 'iface-stream-mod',
        path: ifaceModDir,
      })
      expect(loaded.type).toBe('loaded')
      await worker.engineCreate({}, ['iface-stream-mod'])
      const streamRes = runInterfaceCall(
        {
          owner: 'iface-stream-mod',
          name: 'demo',
          method: 'ticks',
          args: [{ tag: 'w' }],
          stream: true,
        },
        'caller',
      ) as AsyncGenerator<{ n: number; tag: string }, { total: number }>
      const items: Array<{ n: number; tag: string }> = []
      let ret: { total: number } | undefined
      while (true) {
        const s = await streamRes.next()
        if (s.done) {
          ret = s.value
          break
        }
        items.push(s.value)
      }
      expect(items).toEqual([
        { n: 1, tag: 'w' },
        { n: 2, tag: 'w' },
      ])
      expect(ret).toEqual({ total: 2 })
    } finally {
      fhState().functionHooksWorker = prevWorker
      await worker.stop()
    }

    // Verify worker emits passed_by and closes call streams on unload
    const workerSrc = readFileSync(
      join(ROOT, 'src/utils/plugins/functionHooksWorker.ts'),
      'utf8',
    )
    expect(workerSrc).toContain("type: 'passed_by'")
    expect(workerSrc).toContain('closeCallStreamsForEnvironment')
    expect(workerSrc).toContain('setDialogClientsForSite')
  })

  test('Post-D P2-1 & P2-2: TranscriptComponents forwards ui.title progress, Spinner fixes fallbackVerb loop, SystemTextMessage wires resolveTurnCompletionVerbWithHooks', () => {
    expect(mapUiTitleProgressToTerminalProgress('busy')).toEqual({
      state: 'indeterminate',
    })
    expect(mapUiTitleProgressToTerminalProgress('none')).toEqual({
      state: 'completed',
    })
    expect(mapUiTitleProgressToTerminalProgress(42.6)).toEqual({
      state: 'running',
      percentage: 43,
    })
    expect(mapUiTitleProgressToTerminalProgress(undefined)).toBeNull()

    const transcriptSrc = readFileSync(
      join(ROOT, 'src/screens/repl/TranscriptComponents.tsx'),
      'utf8',
    )
    expect(transcriptSrc).toContain('res.progress')
    expect(transcriptSrc).toContain('HookTitleProgressEffect')

    const spinnerSrc = readFileSync(
      join(ROOT, 'src/components/Spinner.tsx'),
      'utf8',
    )
    expect(spinnerSrc).toContain('initialFallbackVerbRef')
    expect(spinnerSrc).not.toContain('}, [fallbackVerb]);')

    const sysMsgSrc = readFileSync(
      join(ROOT, 'src/components/messages/SystemTextMessage.tsx'),
      'utf8',
    )
    expect(sysMsgSrc).toContain('resolveTurnCompletionVerbWithHooks')
  })

  test('Post-D P2-3: session.usage populates context.breakdown when requested, and awakeHolds drives preventSleep + clears on unload', async () => {
    // 1. session.usage breakdown
    const noBreakdown = (await handleHostOp(
      'session.usage',
      [{}],
      'usage-mod',
    )) as { context: { window: number; breakdown?: Record<string, unknown> } }
    expect(noBreakdown.context.breakdown).toBeUndefined()

    const summary = (await handleHostOp(
      'session.usage',
      [{ breakdown: 'summary', columns: 80 }],
      'usage-mod',
    )) as { context: { window: number; breakdown?: Record<string, unknown> } }
    expect(summary.context.breakdown).toBeDefined()
    expect(Array.isArray(summary.context.breakdown?.categories)).toBe(true)
    expect(typeof summary.context.breakdown?.totalTokens).toBe('number')
    expect(typeof summary.context.breakdown?.maxTokens).toBe('number')
    expect(summary.context.breakdown?.messageBreakdown).toBeUndefined()

    const full = (await handleHostOp(
      'session.usage',
      [{ breakdown: 'full', columns: 80 }],
      'usage-mod',
    )) as { context: { window: number; breakdown?: Record<string, unknown> } }
    expect(full.context.breakdown).toBeDefined()
    expect(Array.isArray(full.context.breakdown?.gridRows)).toBe(true)

    // 2. awakeHolds calls host preventSleep driver on transitions & clears on unload
    const events: string[] = []
    setSessionAwakeDriver({
      start: () => events.push('start'),
      stop: () => events.push('stop'),
    })
    try {
      setSessionAwakeHold('awake-mod', true)
      setSessionAwakeHold('awake-mod', true) // idempotent: no duplicate start
      expect(hasSessionAwakeHold()).toBe(true)
      expect(getSessionAwakeHolders()).toEqual(['awake-mod'])
      expect(events).toEqual(['start'])

      unloadModule('awake-mod')
      expect(hasSessionAwakeHold()).toBe(false)
      expect(getSessionAwakeHolders()).toEqual([])
      expect(events).toEqual(['start', 'stop'])
    } finally {
      setSessionAwakeDriver(null)
    }
  })

  test('Domain C P0-1 + P2-C1 + P2-C2: single active askKeys seat across Prompt/AbovePrompt/Pane, Shift+A casing (Oys), paneSite askKeys, and useLayoutEffect ref sync', async () => {
    // 1. P2-C1: Oys Shift+letter casing and special keys
    expect(resolveKeyHoldUiKeyName({ key: 'A', name: 'a' })).toBe('A')
    expect(resolveKeyHoldUiKeyName({ key: 'a', name: 'a' })).toBe('a')
    expect(resolveKeyHoldUiKeyName({ key: ' ', name: 'space' })).toBe('space')
    expect(resolveKeyHoldUiKeyName({ key: '\r', name: 'return' })).toBe(
      'return',
    )
    expect(resolveKeyHoldUiKeyName({ key: '\t', name: 'tab' })).toBe('tab')
    expect(resolveKeyHoldUiKeyName({ key: '\x1b', name: 'escape' })).toBe(
      'escape',
    )
    expect(resolveKeyHoldUiKeyName({ key: '\x7f', name: 'backspace' })).toBe(
      'backspace',
    )
    expect(resolveKeyHoldUiKeyName({ key: '\x1b[A', name: 'up' })).toBe('up')
    expect(resolveKeyHoldUiKeyName({ key: '', name: '' })).toBeUndefined()

    // 2. P0-1: Dual-seat exclusivity with real KeyHold + queued keystrokes
    type Entry = {
      id: string
      key: KeyHoldKey
      soloKeypress: boolean
      arrivedAt: number
    }
    const dispatched: string[] = []
    const mkKey = (ch: string): KeyHoldKey => ({
      name: ch.toLowerCase(),
      key: ch,
      sequence: ch,
      ctrl: false,
      shift: ch !== ch.toLowerCase(),
      meta: false,
      superKey: false,
      parsed: {} as KeyHoldKey['parsed'],
    })

    let aboveFocused = false
    const unbindAbove = bindPluginFocusHost({
      component: 'AbovePrompt',
      requestId: 'above-prompt',
      owner: 'band-mod',
      isHeldNow: () => aboveFocused,
      holderNow: () => (aboveFocused ? 'band-mod' : undefined),
      hasElement: () => false,
      commit: () => undefined,
    })

    const isAnyHeld = (): boolean => {
      if (getPanesState().focusedId !== null) return true
      for (const site of fhState().pluginFocusSites.values()) {
        if (site.host?.isHeldNow() === true) return true
      }
      return false
    }

    const askedBy: string[] = []
    let releaseHold: (() => void) | undefined
    const makeSeatAsker = (
      label: string,
      isActive: () => boolean,
    ): KeyHoldAsker => ({
      seat: () => (isActive() ? label : undefined),
      isWayOut: () => false,
      askFor: holdKey => {
        if (!isActive()) return undefined
        const resolved = resolveKeyHoldUiKeyName(holdKey)
        if (resolved !== 'A') return undefined
        askedBy.push(`${label}:${resolved}:${String(holdKey.shift)}`)
        return ({ pass }) =>
          new Promise<void>(resolve => {
            releaseHold = () => {
              pass()
              resolve()
            }
          })
      },
    })

    const hold = new KeyHold<Entry>({
      keyOf: e => e.key,
      replay: (_entry, fn) => fn(),
      dispatch: e => dispatched.push(e.id),
    })
    hold.askers.add(makeSeatAsker('Prompt:site:prompt', () => !isAnyHeld()))
    hold.askers.add(
      makeSeatAsker(
        'AbovePrompt:above-prompt',
        () => aboveFocused && getPanesState().focusedId === null,
      ),
    )
    hold.askers.add(
      makeSeatAsker('Pane:p1', () => getPanesState().focusedId === 'p1'),
    )

    try {
      // Case A: Prompt active (AbovePrompt mounted but unfocused) -> queued 'b' MUST NOT be dropped!
      expect(
        hold.takes({
          id: 'prompt-A',
          key: mkKey('A'),
          soloKeypress: true,
          arrivedAt: Date.now(),
        }),
      ).toBe(true)
      expect(
        hold.takes({
          id: 'prompt-b',
          key: mkKey('b'),
          soloKeypress: true,
          arrivedAt: Date.now(),
        }),
      ).toBe(true)
      releaseHold?.()
      await Promise.resolve()
      expect(askedBy).toEqual(['Prompt:site:prompt:A:true'])
      expect(dispatched).toEqual(['prompt-A', 'prompt-b'])

      // Case B: AbovePrompt focused -> Prompt yields, AbovePrompt holds seat, queued 'c' preserved
      askedBy.length = 0
      dispatched.length = 0
      aboveFocused = true
      expect(
        hold.takes({
          id: 'band-A',
          key: mkKey('A'),
          soloKeypress: true,
          arrivedAt: Date.now(),
        }),
      ).toBe(true)
      expect(
        hold.takes({
          id: 'band-c',
          key: mkKey('c'),
          soloKeypress: true,
          arrivedAt: Date.now(),
        }),
      ).toBe(true)
      releaseHold?.()
      await Promise.resolve()
      expect(askedBy).toEqual(['AbovePrompt:above-prompt:A:true'])
      expect(dispatched).toEqual(['band-A', 'band-c'])

      // Case C: Pane 'p1' focused -> BOTH Prompt and AbovePrompt yield, Pane holds seat, queued 'd' preserved
      askedBy.length = 0
      dispatched.length = 0
      setPanesState(prev => ({
        ...prev,
        open: [
          ...prev.open,
          {
            id: 'p1',
            plugin: 'pane-mod',
            title: 'Pane 1',
            columns: 40,
            rows: 10,
            bodyRows: 10,
            openOrder: 1,
          },
        ],
        shownId: 'p1',
        focusedId: 'p1',
      }))
      focusPane('p1')
      expect(
        hold.takes({
          id: 'pane-A',
          key: mkKey('A'),
          soloKeypress: true,
          arrivedAt: Date.now(),
        }),
      ).toBe(true)
      expect(
        hold.takes({
          id: 'pane-d',
          key: mkKey('d'),
          soloKeypress: true,
          arrivedAt: Date.now(),
        }),
      ).toBe(true)
      releaseHold?.()
      await Promise.resolve()
      expect(askedBy).toEqual(['Pane:p1:A:true'])
      expect(dispatched).toEqual(['pane-A', 'pane-d'])
    } finally {
      setPanesState(prev => ({
        ...prev,
        open: [],
        shownId: null,
        focusedId: null,
      }))
      unbindAbove()
    }

    // 3. P2-C2 & paneSite askKeys structural verification
    for (const rel of [
      'src/components/PromptInput/promptInput/usePromptRawInput.tsx',
      'src/components/pluginRaster/abovePromptSite.tsx',
      'src/components/pluginRaster/paneSite.tsx',
    ]) {
      const src = readFileSync(join(ROOT, rel), 'utf8')
      expect(src).toContain('resolveKeyHoldUiKeyName(holdKey)')
      expect(src).toContain('askKeys?.(')
      expect(src).not.toContain('AskerRef.current =')
    }
    const paneSrc = readFileSync(
      join(ROOT, 'src/components/pluginRaster/paneSite.tsx'),
      'utf8',
    )
    expect(paneSrc).toContain('!askKeys && !event.isReplayed')
    expect(paneSrc).toContain('replayInputEvent(internal_eventEmitter, event)')
  })

  test('Domain C P1-3: $.process.spawn uses wrapHookStream(hostStreamOp) returning AsyncGenerator + .result in both same-thread and worker modes', async () => {
    // 1. Same-thread mode: returns AsyncGenerator immediately (NOT Promise<AsyncGenerator>) + .result
    const engine = pluginEngine({ name: 'spawn-st-mod' }, 'spawn-st-mod') as {
      process: {
        spawn: (input: unknown) => AsyncGenerator<
          { stream: 'stdout' | 'stderr'; text: string },
          { code: number | null; signal: NodeJS.Signals | null }
        > & {
          result: Promise<{
            code: number | null
            signal: NodeJS.Signals | null
          }>
        }
      }
    }
    const stStream = engine.process.spawn({
      argv: [
        process.execPath,
        '-e',
        'process.stdout.write("hello-same-thread"); process.exit(0)',
      ],
      cwd: tempDir,
    })
    expect(typeof stStream[Symbol.asyncIterator]).toBe('function')
    expect(typeof stStream.result?.then).toBe('function')
    const stChunks: Array<{ stream: string; text: string }> = []
    for await (const chunk of stStream) {
      stChunks.push(chunk)
    }
    expect(stChunks.map(c => c.text).join('')).toBe('hello-same-thread')
    expect(await stStream.result).toEqual({ code: 0, signal: null })

    // 2. Worker mode: $.process.spawn streams chunks over op_pull and resolves .result
    const modDir = join(tempDir, 'spawn-worker-mod')
    mkdirSync(join(modDir, 'hooks'), { recursive: true })
    writeFileSync(
      join(modDir, 'hooks', 'register.ts'),
      `
export const register = (on) => {
  on('session.start', async ($, e, next) => {
    const stream = $.process.spawn({
      argv: [${JSON.stringify(process.execPath)}, '-e', 'process.stdout.write("hello-worker"); process.exit(0)'],
      cwd: ${JSON.stringify(tempDir)},
    })
    const out = []
    for await (const chunk of stream) {
      out.push(chunk.text)
    }
    const res = await stream.result
    const base = await next(e)
    return { ...base, output: out.join(''), code: res.code, signal: res.signal }
  })
}
`,
      'utf8',
    )
    const worker = new FunctionHooksWorkerClient()
    try {
      const loaded = await worker.load({
        name: 'spawn-worker-mod',
        path: modDir,
      })
      expect(loaded.type).toBe('loaded')
      const reply = await worker.dispatch(
        'session.start',
        {},
        ['spawn-worker-mod'],
        async () => ({ ok: true }),
      )
      const returned = reply.returned as Record<string, unknown>
      expect(returned.output).toBe('hello-worker')
      expect(returned.code).toBe(0)
      expect(returned.signal).toBeNull()
    } finally {
      await worker.stop()
    }
  })

  test('Domain C P1-4: FunctionHooksWorkerClient.stop() and markDied() reject job.streamPull and close openedNextStreams without deadlock', async () => {
    const modDir = join(tempDir, 'stream-die-mod')
    mkdirSync(join(modDir, 'hooks'), { recursive: true })
    writeFileSync(
      join(modDir, 'hooks', 'register.ts'),
      `
export const register = (on) => {
  on('turn.step', async function* (_$, e, next) {
    for await (const chunk of next(e)) {
      yield chunk
    }
  })
}
`,
      'utf8',
    )

    // Case 1: stop() while worker.stream() is mid-pull rejects streamPull and closes openedNextStreams
    {
      const worker = new FunctionHooksWorkerClient()
      let nextStreamClosed = false
      let releaseNextPull: (() => void) | undefined
      const loaded = await worker.load({
        name: 'stream-die-mod',
        path: modDir,
      })
      expect(loaded.type).toBe('loaded')

      const streamGen = worker.stream<{ n: number }, unknown>(
        'turn.step',
        {},
        ['stream-die-mod'],
        async function* () {
          try {
            yield { n: 1 }
            await new Promise<void>(resolve => {
              releaseNextPull = resolve
            })
            yield { n: 2 }
          } finally {
            nextStreamClosed = true
          }
        },
      )
      const first = await streamGen.next()
      expect(first).toEqual({ done: false, value: { n: 1 } })

      const secondPull = streamGen.next()
      const secondPullOutcome = secondPull.then(
        () => ({ rejected: false, message: '' }),
        (err: unknown) => ({
          rejected: true,
          message: err instanceof Error ? err.message : String(err),
        }),
      )
      // Wait briefly so worker reaches the blocked next stream pull
      await new Promise(r => setTimeout(r, 30))
      await worker.stop()
      const stopOutcome = await secondPullOutcome
      expect(stopOutcome.rejected).toBe(true)
      expect(stopOutcome.message).toContain('hooks worker stopped')
      releaseNextPull?.()
      await new Promise(r => setTimeout(r, 20))
      expect(nextStreamClosed).toBe(true)
    }

    // Case 2: markDied() rejects pending streamPull & closes openedNextStreams
    {
      const worker = new FunctionHooksWorkerClient()
      let nextStreamClosed = false
      let releaseNextPull: (() => void) | undefined
      try {
        const loaded = await worker.load({
          name: 'stream-die-mod',
          path: modDir,
        })
        expect(loaded.type).toBe('loaded')
        const streamGen = worker.stream<{ n: number }, unknown>(
          'turn.step',
          {},
          ['stream-die-mod'],
          async function* () {
            try {
              yield { n: 1 }
              await new Promise<void>(resolve => {
                releaseNextPull = resolve
              })
              yield { n: 2 }
            } finally {
              nextStreamClosed = true
            }
          },
        )
        const first = await streamGen.next()
        expect(first).toEqual({ done: false, value: { n: 1 } })
        const secondPull = streamGen.next()
        const secondPullOutcome = secondPull.then(
          () => ({ rejected: false, message: '' }),
          (err: unknown) => ({
            rejected: true,
            message: err instanceof Error ? err.message : String(err),
          }),
        )
        await new Promise(r => setTimeout(r, 30))
        ;(worker as unknown as { markDied: (r: string) => void }).markDied(
          'simulated worker crash',
        )
        const diedOutcome = await secondPullOutcome
        expect(diedOutcome.rejected).toBe(true)
        expect(diedOutcome.message).toContain('simulated worker crash')
        releaseNextPull?.()
        await new Promise(r => setTimeout(r, 20))
        expect(nextStreamClosed).toBe(true)
      } finally {
        await worker.stop().catch(() => {})
      }
    }
  })

  test('Domain C P1-5: callInterfaceStream forwards AbortSignal on pull #2+ and cleans up openCallStreams on chunk #1 DataCloneError', async () => {
    // 1. Pull #2+ AbortSignal forwarding in callPluginInterface
    let seenPull2Abort = false
    let generatorFinallyRan = false
    fhState().ownedTables.set('abort-stream-mod', {
      feed: {
        async *events(_arg: unknown, ctx: { signal: AbortSignal }) {
          try {
            yield { seq: 1 }
            await new Promise<void>((_resolve, reject) => {
              if (ctx.signal.aborted) {
                seenPull2Abort = true
                reject(new Error('aborted on pull 2'))
                return
              }
              ctx.signal.addEventListener(
                'abort',
                () => {
                  seenPull2Abort = true
                  reject(new Error('aborted on pull 2'))
                },
                { once: true },
              )
            })
            yield { seq: 2 }
          } finally {
            generatorFinallyRan = true
          }
        },
      },
    })

    const pull1Ac = new AbortController()
    const pull2Ac = new AbortController()
    const streamId = 9001
    try {
      const step1 = (await callPluginInterface(
        'abort-stream-mod',
        { name: 'feed', method: 'events' },
        [{}],
        [],
        undefined,
        { stream: streamId, signal: pull1Ac.signal },
      )) as { done: boolean; value: unknown }
      expect(step1).toEqual({ done: false, value: { seq: 1 } })
      expect(getOpenCallStreamCountForTests()).toBe(1)

      const step2Promise = callPluginInterface(
        'abort-stream-mod',
        { name: 'feed', method: 'events' },
        [],
        [],
        undefined,
        { stream: streamId, signal: pull2Ac.signal },
      )
      pull2Ac.abort(new Error('cancel pull 2'))
      await expect(step2Promise).rejects.toThrow('aborted on pull 2')
      expect(seenPull2Abort).toBe(true)
      expect(generatorFinallyRan).toBe(true)
      expect(getOpenCallStreamCountForTests()).toBe(0)
    } finally {
      closeCallStreamsForEnvironment('abort-stream-mod')
      fhState().ownedTables.delete('abort-stream-mod')
    }

    // 2. Chunk #1 DataCloneError cleanup in functionHooksWorker.ts
    const modDir = join(tempDir, 'clone-err-stream-mod')
    mkdirSync(join(modDir, 'hooks'), { recursive: true })
    writeFileSync(
      join(modDir, 'hooks', 'register.ts'),
      `
let closedCount = 0
export const register = (on) => {
  on('engine.create', async (_$, e, next) => {
    const out = await next(e)
    return {
      ...out,
      bad: {
        async *firstUncloneable() {
          try {
            yield { fn: () => 'cannot-clone' }
            yield { ok: true }
          } finally {
            closedCount += 1
          }
        },
        closedCount() {
          return closedCount
        },
      },
    }
  })
}
`,
      'utf8',
    )
    const worker = new FunctionHooksWorkerClient()
    try {
      const loaded = await worker.load({
        name: 'clone-err-stream-mod',
        path: modDir,
      })
      expect(loaded.type).toBe('loaded')
      await worker.engineCreate({}, ['clone-err-stream-mod'])

      const iter = worker.callInterfaceStream('clone-err-stream-mod', {
        name: 'bad',
        method: 'firstUncloneable',
        args: [],
      })
      await expect(iter.next()).rejects.toThrow('not plain data')

      // Generator's finally block must have run via immediate stream: -message.stream close!
      const countReply = await worker.callInterface('clone-err-stream-mod', {
        name: 'bad',
        method: 'closedCount',
        args: [],
      })
      expect(countReply.value).toBe(1)
    } finally {
      await worker.stop()
    }
  })

  test('Domain C P1-6: ui.tip mod hook dispatches in production and cc-plugin-tips uses on("ui.tip", ...)', async () => {
    // 1. cc-plugin-tips registers on('ui.tip', ...) and picks longest-unshown / highest-priority
    registerTipsBuiltinPlugin()
    const def = getBuiltinPluginDefinition(TIPS_PLUGIN_NAME)
    expect(def).toBeDefined()
    const registered: Array<{
      pattern: string
      hook: (
        $: unknown,
        e: Record<string, unknown>,
        next: (e: Record<string, unknown>) => Promise<unknown>,
      ) => unknown
    }> = []
    registerTipsHooks((pattern: string, hook: (typeof registered)[0]['hook']) =>
      registered.push({ pattern, hook }),
    )
    expect(registered).toHaveLength(1)
    expect(registered[0]?.pattern).toBe('ui.tip')

    setLoadedFunctionHooksModules([
      {
        name: `builtin:${TIPS_PLUGIN_NAME}`,
        patterns: ['ui.tip'],
        hooks: registered,
      },
    ])

    const pickedFromBuiltin = await dispatchUiTip(
      [
        {
          id: 'recent-high',
          source: 'shipped',
          priority: 100,
          sessionsSinceShown: 1,
        },
        {
          id: 'old-low',
          source: 'shipped',
          priority: 1,
          sessionsSinceShown: 5,
        },
        {
          id: 'never-low',
          source: 'shipped',
          priority: 2,
          sessionsSinceShown: null,
        },
        {
          id: 'never-high',
          source: 'shipped',
          priority: 9,
          sessionsSinceShown: null,
        },
      ],
      () => null,
    )
    expect(pickedFromBuiltin).toEqual({ id: 'never-high' })

    // 2. Custom ui.tip hook overrides tip via getTipToShowOnSpinner & sanitizes ANSI/control chars
    setLoadedFunctionHooksModules([
      {
        name: 'custom-tip-mod',
        patterns: ['ui.tip'],
        hooks: [
          {
            pattern: 'ui.tip',
            hook: () => ({
              id: 'docs-hint',
              text: '\x1b[32mRead\tthe\nrunbook\x1b[0m',
              label: 'Guide',
            }),
          },
        ],
      },
    ])
    const tip = await getTipToShowOnSpinner({ session: { host: {} } })
    expect(tip).toBeDefined()
    expect(tip?.id).toBe('plugin-tip:docs-hint')
    expect(tip?.label).toBe('Guide')
    expect(await tip?.content({ session: { host: {} } })).toBe(
      'Read the runbook',
    )

    // 3. Returning { id: null } suppresses spinner tip; empty-after-sanitizing is dropped
    expect(sanitizeUiTipText('\x1b[31m\u200b\t\n\x1b[0m')).toBe('')
    setLoadedFunctionHooksModules([
      {
        name: 'suppress-tip-mod',
        patterns: ['ui.tip'],
        hooks: [
          {
            pattern: 'ui.tip',
            hook: () => ({ id: null }),
          },
        ],
      },
    ])
    expect(
      await getTipToShowOnSpinner({ session: { host: {} } }),
    ).toBeUndefined()
  })

  test('Domain C P1-9c: CLAUDE_CODE_CHILD_ENV_* isolates unsafe env names and Shellshock values in runProcess, spawnProcessStream, and sandbox', async () => {
    // 1. Pure isolation helper: safe env stays direct, unsafe env wraps with CLAUDE_CODE_CHILD_ENV_*
    const safeWrap = isolatePluginChildEnv('echo', ['hi'], {
      PATH: '/usr/bin:/bin',
      NORMAL_VAR: 'ok',
    })
    expect(safeWrap.isolatedCount).toBe(0)
    expect(safeWrap.bin).toBe('echo')

    const unsafeWrap = isolatePluginChildEnv('echo', ['hi'], {
      PATH: '/usr/bin:/bin',
      'BAD-NAME': 'val1',
      SHOCK_FN: '() { echo pwned; }',
    })
    expect(unsafeWrap.isolatedCount).toBe(2)
    expect(unsafeWrap.bin).toBe('/bin/sh')
    expect(unsafeWrap.env['BAD-NAME']).toBeUndefined()
    expect(unsafeWrap.env.SHOCK_FN).toBeUndefined()
    const carrierVals = Object.entries(unsafeWrap.env)
      .filter(([k]) => k.startsWith(CLAUDE_CODE_CHILD_ENV_PREFIX))
      .map(([, v]) => v)
    expect(carrierVals).toContain('BAD-NAME=val1')
    expect(carrierVals).toContain('SHOCK_FN=() { echo pwned; }')

    // 2. End-to-end runProcess preserves exact env values without leaking CLAUDE_CODE_CHILD_ENV_*
    const probeScript =
      'process.stdout.write(JSON.stringify({ bad: process.env["BAD-NAME"], shock: process.env.SHOCK_FN, leaked: Object.keys(process.env).filter(k => k.startsWith("CLAUDE_CODE_CHILD_ENV_")) }))'
    const runRes = await runProcess(
      [process.execPath, '-e', probeScript],
      {
        cwd: tempDir,
        env: {
          'BAD-NAME': 'v-run',
          SHOCK_FN: '() { echo pwned; }',
        },
      },
      'env-iso-mod',
    )
    expect(runRes.exitCode).toBe(0)
    expect(JSON.parse(runRes.stdout)).toEqual({
      bad: 'v-run',
      shock: '() { echo pwned; }',
      leaked: [],
    })

    // 3. End-to-end spawnProcessStream applies identical CLAUDE_CODE_CHILD_ENV_* isolation
    const spawnOut: string[] = []
    const spawnGen = spawnProcessStream(
      {
        argv: [process.execPath, '-e', probeScript],
        cwd: tempDir,
        env: {
          'BAD-NAME': 'v-spawn',
          SHOCK_FN: '() { echo pwned; }',
        },
      },
      'env-iso-mod',
    )
    for await (const chunk of spawnGen) {
      if (chunk.stream === 'stdout') spawnOut.push(chunk.text)
    }
    expect(JSON.parse(spawnOut.join(''))).toEqual({
      bad: 'v-spawn',
      shock: '() { echo pwned; }',
      leaked: [],
    })

    // 4. buildSandboxedPluginCommand uses CLAUDE_CODE_CHILD_ENV_<n> + \builtin export + -u
    const wrappedCalls: string[] = []
    spies.push(
      spyOn(SandboxManager, 'isSandboxingEnabled').mockReturnValue(true),
      spyOn(SandboxManager, 'wrapWithSandbox').mockImplementation(async cmd => {
        wrappedCalls.push(cmd)
        return cmd
      }),
    )
    const sandboxed = await buildSandboxedPluginCommand(
      ['/bin/echo', 'hi'],
      { MY_SECRET: 'tok-123' },
      false,
    )
    expect(sandboxed.carrierEnv).toEqual({ CLAUDE_CODE_CHILD_ENV_0: 'tok-123' })
    expect(sandboxed.isolatedKeys).toEqual(['MY_SECRET'])
    expect(wrappedCalls[0]).toContain(
      '\\builtin export MY_SECRET="${CLAUDE_CODE_CHILD_ENV_0?}"',
    )
    expect(wrappedCalls[0]).toContain('-u CLAUDE_CODE_CHILD_ENV_0')
  })

  test('Domain C P2-C3: context.breakdown populates modelLabel and accurate isPersistedOffBox', async () => {
    const localStore = createStore({
      ...getDefaultAppState(),
      mainLoopModel: 'claude-sonnet-4-6',
    })
    setFunctionHooksAppStateReader(() => localStore.getState())
    const localUsage = (await handleHostOp(
      'session.usage',
      [{ breakdown: 'summary', columns: 80 }],
      'usage-mod',
    )) as {
      context: {
        breakdown?: { modelLabel?: string; isPersistedOffBox?: boolean }
      }
    }
    expect(localUsage.context.breakdown?.modelLabel).toBe('Sonnet 4.6')
    expect(localUsage.context.breakdown?.isPersistedOffBox).toBe(false)

    // 1M suffix includes " (1M context)" when model supports 1M suffix
    const oneMStore = createStore({
      ...getDefaultAppState(),
      mainLoopModel: 'claude-sonnet-4-6[1m]',
    })
    setFunctionHooksAppStateReader(() => oneMStore.getState())
    const oneMUsage = (await handleHostOp(
      'session.usage',
      [{ breakdown: 'summary', columns: 80 }],
      'usage-mod',
    )) as {
      context: {
        breakdown?: { modelLabel?: string; isPersistedOffBox?: boolean }
      }
    }
    expect(oneMUsage.context.breakdown?.modelLabel).toBe(
      'Sonnet 4.6 (1M context)',
    )

    // Active remote bridge sets isPersistedOffBox: true
    const bridgeStore = createStore({
      ...getDefaultAppState(),
      mainLoopModel: 'claude-sonnet-4-6',
      replBridgeConnected: true,
    })
    setFunctionHooksAppStateReader(() => bridgeStore.getState())
    const bridgeUsage = (await handleHostOp(
      'session.usage',
      [{ breakdown: 'summary', columns: 80 }],
      'usage-mod',
    )) as {
      context: {
        breakdown?: { modelLabel?: string; isPersistedOffBox?: boolean }
      }
    }
    expect(bridgeUsage.context.breakdown?.isPersistedOffBox).toBe(true)
  })

  test('Pre-Delivery Domain C P1+P2: hostOp forwards signal to http.stream & model.stream, isolatePluginChildEnv rejects /^-$|=/ bin, ui.tip corePick restricts fallback to org/marketplace', async () => {
    // 1. http.stream honors rec.signal abort via streamHttp 4th argument
    let observedAbort = false
    setGuardedHttpTransportForTests(async (_url, reqInit) => {
      const sig = reqInit.signal
      return {
        status: 200,
        headers: { 'content-type': 'text/plain' },
        readTextUpTo: async () => '',
        readBytesStrict: async () => Buffer.alloc(0),
        async *streamText() {
          yield 'chunk-1'
          await new Promise<void>((_resolve, reject) => {
            if (sig?.aborted) {
              observedAbort = true
              reject(new Error('http aborted'))
              return
            }
            sig?.addEventListener(
              'abort',
              () => {
                observedAbort = true
                reject(new Error('http aborted'))
              },
              { once: true },
            )
          })
        },
        discard: () => {},
      }
    })
    const httpAc = new AbortController()
    const httpStream = (await handleHostOp(
      'http.stream',
      [{ url: 'https://example.com/stream', signal: httpAc.signal }],
      'stream-abort-mod',
    )) as AsyncGenerator<unknown, unknown, unknown>
    expect(await httpStream.next()).toEqual({
      done: false,
      value: { text: 'chunk-1' },
    })
    const pull2 = httpStream.next()
    httpAc.abort()
    await expect(pull2).rejects.toThrow()
    expect(observedAbort).toBe(true)

    // 2. model.stream forwards rec.signal to runModelStream (mid-stream abort)
    const modelAc = new AbortController()
    modelAc.abort()
    const modelStream = (await handleHostOp(
      'model.stream',
      [{ model: 'claude-sonnet-4-6', prompt: 'hi', signal: modelAc.signal }],
      'stream-abort-mod',
    )) as AsyncGenerator<unknown, unknown, unknown>
    const modelDone = await modelStream.next()
    expect(modelDone.done).toBe(true)
    expect((modelDone.value as { reason?: string }).reason).toBe('aborted')

    // 3. isolatePluginChildEnv rejects `-` and `FOO=BAR` bin operands
    if (process.platform !== 'win32') {
      expect(() =>
        isolatePluginChildEnv('-', ['arg'], { 'BAD-ENV': '1' }),
      ).toThrow("cannot contain '=' or be '-'")
      expect(() =>
        isolatePluginChildEnv('FOO=BAR', ['arg'], { 'BAD-ENV': '1' }),
      ).toThrow("cannot contain '=' or be '-'")
    }

    // 4. ui.tip corePick falls back ONLY to organization/marketplace tips when next(e) runs
    setLoadedFunctionHooksModules([
      {
        name: 'passthrough-tip-mod',
        patterns: ['ui.tip'],
        hooks: [
          {
            pattern: 'ui.tip',
            hook: async (_$, input, next) => next(input),
          },
        ],
      },
    ])
    const tipResult = await getTipToShowOnSpinner({ session: { host: {} } })
    if (tipResult !== undefined) {
      expect(
        tipResult.id.startsWith('org-') ||
          tipResult.id.startsWith('override-') ||
          tipResult.id.startsWith('marketplace-plugin:'),
      ).toBe(true)
    }

    // 5. $.model.complete(..., { signal }) forwards abort signal via hostOpWithSignal
    const modApi = pluginEngine(
      { name: 'complete-signal-mod' },
      'complete-signal-mod',
    ) as {
      model: {
        complete: (
          input: Record<string, unknown>,
          opts?: { signal?: AbortSignal },
        ) => Promise<{ isAnswered?: boolean; reason?: string }>
      }
    }
    const completeAc = new AbortController()
    completeAc.abort()
    const abortedComplete = await modApi.model.complete(
      { model: 'claude-sonnet-4-6', prompt: 'cut before run' },
      { signal: completeAc.signal },
    )
    expect(abortedComplete.isAnswered).toBe(false)
    expect(abortedComplete.reason).toBe('aborted')

    // Verify in-flight worker hostOpWithSignal path carries op_abort when signal aborts
    const { MessageChannel: NodeMessageChannel } = await import(
      'worker_threads'
    )
    const { bindHostOpPort, unbindHostOpPort } = await import('../state.js')
    const { port1, port2 } = new NodeMessageChannel()
    const postedFrames: Array<{
      type?: string
      opId?: number
      op?: string
      abortId?: string
      args?: Array<{ abortId?: string }>
    }> = []
    let openedOpId: number | undefined
    port2.on('message', msg => {
      const rec = msg as (typeof postedFrames)[number]
      postedFrames.push(rec)
      if (rec.type === 'op' && typeof rec.opId === 'number') {
        openedOpId = rec.opId
      } else if (rec.type === 'op_abort' && openedOpId !== undefined) {
        port2.postMessage({
          type: 'op_result',
          opId: openedOpId,
          value: { isAnswered: false, reason: 'aborted' },
        })
      }
    })
    port1.start()
    port2.start()
    bindHostOpPort('complete-worker-mod', port1 as never)
    try {
      const workerModApi = pluginEngine(
        { name: 'complete-worker-mod' },
        'complete-worker-mod',
      ) as {
        model: {
          complete: (
            input: Record<string, unknown>,
            opts?: { signal?: AbortSignal },
          ) => Promise<{ isAnswered?: boolean; reason?: string }>
        }
      }
      const inFlightAc = new AbortController()
      const pending = workerModApi.model.complete(
        { model: 'claude-sonnet-4-6', prompt: 'slow prompt' },
        { signal: inFlightAc.signal },
      )
      await new Promise(r => setTimeout(r, 15))
      inFlightAc.abort()
      const res = await pending
      expect(res.isAnswered).toBe(false)
      expect(res.reason).toBe('aborted')
      expect(postedFrames.some(f => f.type === 'op_abort')).toBe(true)
    } finally {
      unbindHostOpPort('complete-worker-mod')
      port1.close()
      port2.close()
    }
  })
})

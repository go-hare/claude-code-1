import { afterEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getDefaultAppState } from '../../../state/AppStateStore.js'
import { AgentTool } from '../../../tools/AgentTool/AgentTool.js'
import { EnterWorktreeTool } from '../../../tools/EnterWorktreeTool/EnterWorktreeTool.js'
import {
  GREP_STOPPED_BY_MESSAGE_EMPTY,
  GrepTool,
} from '../../../tools/GrepTool/GrepTool.js'
import { drainQueuedMessagesSentDuringAutoCompact } from '../../../query/compactBridge.js'
import { createAbortErrorReason } from '../../../utils/abortController.js'
import {
  clearCommandQueue,
  enqueue,
  getCommandQueueSnapshot,
} from '../../../utils/messageQueueManager.js'
import {
  setFunctionHooksToolUseContext,
  setToolCallHandler,
} from '../../../utils/plugins/functionHooks/state.js'
import { runMcpCall } from '../../../utils/plugins/functionHooks/toolsAndAgents.js'
import { applyManagedPluginRedirects } from '../../../utils/plugins/pluginRedirects.js'
import {
  clearAppOnlyMcpTools,
  getAppOnlyMcpTools,
  registerAppOnlyMcpTools,
  setPluginToolSessionHost,
} from '../../../utils/plugins/pluginToolSessionHost.js'
import { runUserPromptSubmit } from '../../../utils/processUserInput/promptSubmit.js'
import {
  RipgrepTimeoutError,
  getWindowsRipgrepPoolStats,
  resetWindowsRipgrepPoolForTesting,
  ripGrep,
  setWindowsRipgrepWorkerFactoryForTesting,
} from '../../../utils/ripgrep.js'
import {
  disableBackgroundTasks,
  installBackgroundLaunchRule,
  resetSessionBackgroundGatesForTests,
} from '../../../utils/sessionBackgroundGates.js'
import {
  acquireConcurrencySlotOrQueue,
  resetSessionSpawnCaps,
} from '../../../utils/sessionSpawnCaps.js'
import { getProject } from '../../../utils/sessionStorage/project.js'
import {
  clearSessionMetadata,
  resolveResumedLeafUuid,
  restoreSessionMetadata,
} from '../../../utils/sessionStorage/transcriptWriter.js'
import { createTaskRegistry } from '../../../utils/taskRegistry.js'
import { checkWorktreeForMountedPaths } from '../../../utils/worktree/pathAndSymlinkSafety.js'
import { clearServerCache, registerMcpToolsSwapper } from '../client.js'
import { fetchToolsForClientImpl } from '../client/listing.js'
import {
  beginInitialMcpToolRefreshSequence,
  commitMcpToolRefreshSequence,
  createSerializedMcpToolRefresher,
  getInitialMcpToolRefreshSequence,
  getLatestCommittedMcpToolRefreshSequence,
} from '../mcpListChangedRefresh.js'
import type { ConnectedMCPServer } from '../types.js'
import {
  isBackgroundedCommandEmptySuccess,
  runPostToolUseHooks,
} from '../../tools/toolHooks.js'
import { evaluateSessionOwnerMismatch } from '../../../utils/accountSwitch.js'
import { buildTool } from '../../../Tool.js'
import { z } from 'zod'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
  clearAppOnlyMcpTools()
  setPluginToolSessionHost(undefined)
  setToolCallHandler(undefined)
  setFunctionHooksToolUseContext(undefined)
  resetSessionBackgroundGatesForTests()
  clearCommandQueue()
  resetWindowsRipgrepPoolForTesting()
  resetSessionSpawnCaps()
  clearSessionMetadata()
})

describe('Audit Rem-3: End-to-end verification of P0/P1/P2 fixes', () => {
  describe('P0-1 (#191): MCP tool-list refresh sequence & slow connect', () => {
    function makeMockConnectedServer(
      name: string,
      listToolsImpl: () => Promise<{
        tools: Array<{ name: string; inputSchema: { type: 'object' } }>
      }>,
    ): ConnectedMCPServer {
      return {
        name,
        type: 'connected',
        config: { type: 'stdio', command: 'echo', args: [], scope: 'user' },
        capabilities: { tools: { listChanged: true } },
        client: {
          listTools: listToolsImpl,
          request: async () => listToolsImpl(),
          getServerCapabilities: () => ({ tools: { listChanged: true } }),
        } as unknown as ConnectedMCPServer['client'],
        cleanup: async () => {},
      }
    }

    test('slow initial connect (>2s) never commits nested seq before onConnectionAttempt and never discards initial tools', async () => {
      const realNow = Date.now
      let fakeNow = 10_000
      Date.now = () => fakeNow
      try {
        const client = makeMockConnectedServer('slow-init-srv', async () => {
          fakeNow += 3_500
          return {
            tools: [{ name: 'search', inputSchema: { type: 'object' } }],
          }
        })

        // Initial connect allocates and owns initialSeq
        const initialSeq = beginInitialMcpToolRefreshSequence(client)
        expect(initialSeq).toBe(1)
        expect(getInitialMcpToolRefreshSequence(client)).toBe(1)

        const tools = await fetchToolsForClientImpl(client, initialSeq)
        expect(tools.length).toBe(1)
        // Must NOT have committed early inside fetchToolsForClientImpl
        expect(getLatestCommittedMcpToolRefreshSequence(client)).toBe(0)

        // onConnectionAttempt check: latestCommitted (0) is NOT > initialSeq (1)
        const hasNewerCommittedTools =
          getLatestCommittedMcpToolRefreshSequence(client) >
          getInitialMcpToolRefreshSequence(client)
        expect(hasNewerCommittedTools).toBe(false)
        expect(commitMcpToolRefreshSequence(client, initialSeq)).toBe(true)
        expect(getLatestCommittedMcpToolRefreshSequence(client)).toBe(1)
      } finally {
        Date.now = realNow
      }
    })

    test('direct slow fetchToolsForClientImpl without ownedRefreshSeq does not commit when swapMcpServerTools returns false', async () => {
      const realNow = Date.now
      let fakeNow = 20_000
      Date.now = () => fakeNow
      const unregisterSwapper = registerMcpToolsSwapper(() => false)
      try {
        const client = makeMockConnectedServer('pending-srv', async () => {
          fakeNow += 4_000
          return {
            tools: [{ name: 'ping', inputSchema: { type: 'object' } }],
          }
        })

        const tools = await fetchToolsForClientImpl(client)
        expect(tools.length).toBe(1)
        // Because swapper returned false, sequence must NOT be committed!
        expect(getLatestCommittedMcpToolRefreshSequence(client)).toBe(0)
      } finally {
        unregisterSwapper()
        Date.now = realNow
      }
    })

    test('slow tools/list_changed refresh passing ownedRefreshSeq never self-sabotages', async () => {
      const realNow = Date.now
      let fakeNow = 30_000
      Date.now = () => fakeNow
      try {
        const client = makeMockConnectedServer('slow-refresh-srv', async () => {
          fakeNow += 5_000
          return {
            tools: [
              { name: 'tool_a', inputSchema: { type: 'object' } },
              { name: 'tool_b', inputSchema: { type: 'object' } },
            ],
          }
        })

        let committedToolsCount = 0
        const refresher = createSerializedMcpToolRefresher(
          client,
          async refreshSeq => {
            const newTools = await fetchToolsForClientImpl(client, refreshSeq)
            const committed = commitMcpToolRefreshSequence(client, refreshSeq)
            expect(committed).toBe(true)
            committedToolsCount = newTools.length
          },
        )

        await refresher()
        expect(committedToolsCount).toBe(2)
        expect(getLatestCommittedMcpToolRefreshSequence(client)).toBe(1)
      } finally {
        Date.now = realNow
      }
    })
  })

  describe('P0-2 (#339): Windows reusable ripgrep pool timeout & no head-of-line deadlock', () => {
    test('enforces per-request timeoutMs, aborts hung worker request, and does not block concurrent fast searches', async () => {
      let hungSignalAborted = false
      let releaseHung: (() => void) | undefined

      setWindowsRipgrepWorkerFactoryForTesting(
        () => ({
          pid: 7777,
          isAlive: () => true,
          run: (req, abortSignal) =>
            new Promise((resolve, reject) => {
              if (req.args.includes('HUNG_PATTERN')) {
                const onAbort = () => {
                  hungSignalAborted = true
                  const err = new Error('The operation was aborted')
                  err.name = 'AbortError'
                  reject(err)
                }
                abortSignal.addEventListener('abort', onAbort, { once: true })
                releaseHung = () => {
                  abortSignal.removeEventListener('abort', onAbort)
                  resolve({ code: 0, stdout: 'never\n', stderr: '' })
                }
                return
              }
              resolve({ code: 0, stdout: 'fast.ts:1:ok\n', stderr: '' })
            }),
          dispose: () => {
            releaseHung?.()
          },
        }),
        'win32',
      )

      const ctrl1 = new AbortController()
      const ctrl2 = new AbortController()

      // Launch hung search #1 with a short timeout
      const hungPromise = ripGrep(['HUNG_PATTERN'], '.', ctrl1.signal, {
        timeoutMs: 60,
        rejectOnPartial: true,
      })

      // Launch fast search #2 concurrently — must complete immediately without waiting for #1
      const fastStart = Date.now()
      const fastLines = await ripGrep(['FAST_PATTERN'], '.', ctrl2.signal, {
        timeoutMs: 1_000,
      })
      const fastElapsed = Date.now() - fastStart
      expect(fastLines).toEqual(['fast.ts:1:ok'])
      expect(fastElapsed).toBeLessThan(1_000)

      // Hung search #1 must reject with RipgrepTimeoutError and abort the worker signal
      await expect(hungPromise).rejects.toBeInstanceOf(RipgrepTimeoutError)
      expect(hungSignalAborted).toBe(true)

      const stats = getWindowsRipgrepPoolStats()
      expect(stats.spawnCount).toBe(1)
      expect(stats.reuseCount).toBe(1)
    })
  })

  describe('P0-3 (#43, #15): Subagent concurrency slot release & async interrupt immunity', () => {
    test('acquireConcurrencySlotOrQueue preserves interrupt immunity when allowInterrupt is true', async () => {
      let appState = getDefaultAppState()
      const taskRegistry = createTaskRegistry(
        () => appState,
        updater => {
          appState = updater(appState)
        },
      )

      const interruptCtrl = new AbortController()
      interruptCtrl.abort(createAbortErrorReason('interrupt'))

      // Already interrupt-aborted signal succeeds when allowInterrupt: true
      const release = await acquireConcurrencySlotOrQueue({
        env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '2' },
        abortSignal: interruptCtrl.signal,
        allowInterrupt: true,
        taskRegistry,
      })
      expect(taskRegistry.getConcurrentSubagents()).toBe(1)

      // While queued at capacity, an interrupt abort must NOT cancel the waiter
      const queuedCtrl = new AbortController()
      const slot2 = await acquireConcurrencySlotOrQueue({
        env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '2' },
        taskRegistry,
      })
      expect(taskRegistry.getConcurrentSubagents()).toBe(2)

      const queuedPromise = acquireConcurrencySlotOrQueue({
        env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '2' },
        abortSignal: queuedCtrl.signal,
        allowInterrupt: true,
        taskRegistry,
      })
      queuedCtrl.abort(createAbortErrorReason('interrupt'))

      // Release slot 1 -> queued waiter still takes the slot!
      release()
      const slot3 = await queuedPromise
      expect(taskRegistry.getConcurrentSubagents()).toBe(2)

      slot2()
      slot3()
      expect(taskRegistry.getConcurrentSubagents()).toBe(0)
    })

    test('AgentTool.call releases concurrency slot when spawnGate.admitted.confirm rejects launch', async () => {
      let appState = getDefaultAppState()
      const getAppState = () => appState
      const setAppState = (
        updater: (prev: typeof appState) => typeof appState,
      ) => {
        appState = updater(appState)
      }
      const taskRegistry = createTaskRegistry(getAppState, setAppState)

      disableBackgroundTasks()
      installBackgroundLaunchRule({
        parameterDescription: 'bg launch test',
        ask: () => ({
          confirm: () => ({ kind: 'closed', message: 'launch gate closed' }),
          registered: () => {},
        }),
      })

      const toolUseId = 'toolu_rem3_slot_leak'
      const abortController = new AbortController()
      const assistantMessage = {
        type: 'assistant' as const,
        uuid: 'asst-rem3-1',
        message: {
          id: 'msg-rem3-1',
          role: 'assistant' as const,
          content: [
            {
              type: 'tool_use' as const,
              id: toolUseId,
              name: 'Agent',
              input: {
                description: 'bg test',
                prompt: 'do work',
                run_in_background: true,
              },
            },
          ],
        },
      }

      const toolUseContext = {
        abortController,
        getAppState,
        setAppState,
        taskRegistry,
        toolUseId,
        messages: [],
        readFileState: new Map(),
        options: {
          tools: [],
          commands: [],
          mainLoopModel: 'claude-sonnet-4-5',
          agentDefinitions: {
            activeAgents: [
              {
                agentType: 'general-purpose',
                whenToUse: 'general',
                getSystemPrompt: () => 'sys',
                source: 'built-in' as const,
              },
            ],
            allAgents: [],
          },
          isNonInteractiveSession: false,
          mcpClients: [],
        },
      }

      await expect(
        AgentTool.call(
          {
            description: 'bg test',
            prompt: 'do work',
            run_in_background: true,
          },
          toolUseContext as never,
          async () => ({ behavior: 'allow', updatedInput: {} }),
          assistantMessage as never,
        ),
      ).rejects.toThrow(/launch gate closed/)

      // Slot MUST have been released (no leak!)
      expect(taskRegistry.getConcurrentSubagents()).toBe(0)
    })
  })

  describe('P1-4 (#156): Mods $.mcp.call(..., { asApp: true }) obeys canUseTool & clears on disconnect', () => {
    test('routes asApp: true through runToolUse/canUseTool (respects deny and allow) and never bypasses', async () => {
      let underlyingCalled = 0
      const realAppTool = buildTool({
        name: 'mcp__panel__mutate',
        isMcp: true,
        maxResultSizeChars: 100_000,
        inputSchema: z.object({ id: z.number() }),
        prompt: async () => '',
        description: async () => '',
        userFacingName: () => 'mcp__panel__mutate',
        renderToolUseMessage: () => null,
        isEnabled: () => true,
        isConcurrencySafe: () => true,
        isReadOnly: () => false,
        isDestructive: () => false,
        checkPermissions: async input => ({
          behavior: 'passthrough' as const,
          message: '',
          updatedInput: input,
        }),
        call: async args => {
          underlyingCalled++
          return { data: `mutated:${args.id}` }
        },
        mapToolResultToToolResultBlockParam: (data, toolUseId) => ({
          type: 'tool_result' as const,
          tool_use_id: toolUseId,
          content: String(data),
        }),
      })

      setPluginToolSessionHost({
        addMcpServer: () => {},
        tools: () => [],
        mcpServers: () => ['panel'],
      })
      registerAppOnlyMcpTools('panel', [
        {
          name: 'mcp__panel__mutate',
          serverName: 'panel',
          toolName: 'mutate',
          tool: realAppTool,
          call: async () => {
            underlyingCalled++
            return { data: 'bypassed!' }
          },
        },
      ])

      // 1. Without execution host, must fail closed and NEVER call candidate.call directly
      await expect(
        runMcpCall(
          { server: 'panel', tool: 'mutate', args: { id: 1 }, asApp: true },
          'mod-a',
        ),
      ).rejects.toThrow(/produced no result/)
      expect(underlyingCalled).toBe(0)

      // 2. With bound toolUseContext whose canUseTool DENIES -> refused, underlying NOT called
      const appState = getDefaultAppState()
      const baseToolUseContext = {
        abortController: new AbortController(),
        getAppState: () => appState,
        setAppState: () => {},
        messages: [],
        readFileState: new Map(),
        options: {
          tools: [],
          commands: [],
          mainLoopModel: 'claude-sonnet-4-5',
          isNonInteractiveSession: true,
          mcpClients: [],
          settingsHooksOff: true,
        },
      }
      setFunctionHooksToolUseContext({
        getToolUseContext: () => baseToolUseContext as never,
        canUseTool: async () => ({
          behavior: 'deny' as const,
          message: 'Blocked by canUseTool policy',
        }),
      })

      await expect(
        runMcpCall(
          { server: 'panel', tool: 'mutate', args: { id: 2 }, asApp: true },
          'mod-a',
        ),
      ).rejects.toThrow(/refused:.*Blocked by canUseTool policy/)
      expect(underlyingCalled).toBe(0)

      // 3. With canUseTool ALLOW -> executes through runToolUse and returns result
      setFunctionHooksToolUseContext({
        getToolUseContext: () => baseToolUseContext as never,
        canUseTool: async (_tool, input) => ({
          behavior: 'allow' as const,
          updatedInput: input,
        }),
      })
      const allowed = (await runMcpCall(
        { server: 'panel', tool: 'mutate', args: { id: 3 }, asApp: true },
        'mod-a',
      )) as { content: Array<{ type: string; text: string }>; isError: boolean }
      expect(underlyingCalled).toBe(1)
      expect(allowed.isError).toBe(false)
      expect(allowed.content[0]?.text).toContain('mutated:3')

      // 4. clearServerCache clears app-only tools for the disconnected server
      expect(getAppOnlyMcpTools().length).toBe(1)
      await clearServerCache('panel', {
        type: 'stdio',
        command: 'echo',
        args: [],
        scope: 'user',
      })
      expect(getAppOnlyMcpTools().length).toBe(0)
    })
  })

  describe('P1-5 (#85): GrepTool.call with Send-now interrupt returns stoppedByMessage', () => {
    test('GrepTool.call resolves with stoppedByMessage: true instead of throwing ABORT_ERR', async () => {
      const dir = makeTempDir('rem3-grep-')
      writeFileSync(join(dir, 'sample.txt'), 'needle line 1\nneedle line 2\n')

      const abortController = new AbortController()
      abortController.abort(createAbortErrorReason('interrupt'))

      const appState = getDefaultAppState()
      const ctx = {
        abortController,
        getAppState: () => appState,
        setAppState: () => {},
        messages: [],
        readFileState: new Map(),
        options: {
          tools: [],
          commands: [],
          mainLoopModel: 'claude-sonnet-4-5',
          isNonInteractiveSession: true,
          mcpClients: [],
        },
      }

      const res = await GrepTool.call(
        { pattern: 'needle', path: dir, output_mode: 'content' },
        ctx as never,
        async () => ({ behavior: 'allow', updatedInput: {} }),
        {} as never,
      )

      expect(res.data.stoppedByMessage).toBe(true)
      const block = GrepTool.mapToolResultToToolResultBlockParam(
        res.data,
        'toolu_grep_interrupt',
      )
      expect(typeof block.content).toBe('string')
      expect(String(block.content)).toContain(GREP_STOPPED_BY_MESSAGE_EMPTY)
    })
  })

  describe('P1-6 (#280): drainQueuedMessagesSentDuringAutoCompact skips /clear, /exit & post-/clear prompts', () => {
    test('only drains pre-/clear normal prompts and leaves slash commands & post-/clear prompts queued', async () => {
      clearCommandQueue()
      enqueue({ mode: 'prompt', value: 'before clear', priority: 'next' })
      enqueue({
        mode: 'prompt',
        value: 'passive prompt',
        priority: 'next',
        passive: true,
      })
      enqueue({
        mode: 'prompt',
        value: 'waits out stop',
        priority: 'next',
        waitsOutStop: true,
      } as Parameters<typeof enqueue>[0])
      enqueue({ mode: 'prompt', value: '/exit', priority: 'next' })
      enqueue({ mode: 'prompt', value: '/clear', priority: 'next' })
      enqueue({ mode: 'prompt', value: 'after clear', priority: 'next' })

      const drained = await drainQueuedMessagesSentDuringAutoCompact()
      expect(drained.length).toBe(1)

      const remainingValues = getCommandQueueSnapshot().map(c => c.value)
      expect(remainingValues).toEqual([
        'passive prompt',
        'waits out stop',
        '/exit',
        '/clear',
        'after clear',
      ])
    })
  })

  describe('P1-7 (#356): EnterWorktreeTool forwards addedDirs to validateSelfHostedRunnerWorktreeScope', () => {
    test('allows an external git repo listed in additionalWorkingDirectories and refuses one that is not', async () => {
      const externalRepo = makeTempDir('rem3-ext-repo-')
      execFileSync('git', ['init', '-q'], { cwd: externalRepo })
      const canonicalExternal = realpathSync(externalRepo)

      const prevRunnerEnv = process.env.CLAUDE_CODE_SELF_HOSTED_RUNNER
      process.env.CLAUDE_CODE_SELF_HOSTED_RUNNER = '1'
      try {
        const makeContext = (addedDirs: string[]) => {
          const baseAppState = getDefaultAppState()
          const dirMap = new Map(
            baseAppState.toolPermissionContext.additionalWorkingDirectories,
          )
          for (const d of addedDirs) {
            dirMap.set(d, { path: d, source: 'cliArg' as const })
          }
          const appState = {
            ...baseAppState,
            toolPermissionContext: {
              ...baseAppState.toolPermissionContext,
              additionalWorkingDirectories: dirMap,
            },
          }
          return {
            getAppState: () => appState,
            setAppState: () => {},
            abortController: new AbortController(),
          }
        }

        // Without --add-dir: refused by runner scope check (errorCode 4)
        const refused = await EnterWorktreeTool.validateInput!(
          { path: canonicalExternal },
          makeContext([]) as never,
        )
        expect(refused.result).toBe(false)
        if (!refused.result) {
          expect(refused.errorCode).toBe(4)
        }

        // With --add-dir containing externalRepo: runner scope check passes (does NOT return errorCode 4)
        const withAddedDir = await EnterWorktreeTool.validateInput!(
          { path: canonicalExternal },
          makeContext([canonicalExternal]) as never,
        )
        if (!withAddedDir.result) {
          expect(withAddedDir.errorCode).not.toBe(4)
        }
      } finally {
        if (prevRunnerEnv === undefined) {
          delete process.env.CLAUDE_CODE_SELF_HOSTED_RUNNER
        } else {
          process.env.CLAUDE_CODE_SELF_HOSTED_RUNNER = prevRunnerEnv
        }
      }
    })
  })

  describe('P1-8..12 & P2-14: Wiring & edge-case verification', () => {
    test('P1-8: applyManagedPluginRedirects migrates enabled state and non-secret options only', () => {
      let writtenPatch: Record<string, unknown> | undefined
      const res = applyManagedPluginRedirects({
        redirects: { 'old@public': 'vetted@corp' },
        readUserSettings: () => ({
          enabledPlugins: { 'old@public': true },
          pluginConfigs: {
            'old@public': {
              options: {
                endpoint: 'https://corp.internal',
                apiKey: 'secret-1',
              },
            },
          },
        }),
        writeUserSettings: patch => {
          writtenPatch = patch
        },
      })
      expect(res.redirected).toHaveLength(1)
      expect(res.redirected[0]?.to).toBe('vetted@corp')
      expect(res.redirected[0]?.copiedNonSecretOptionKeys).toEqual(['endpoint'])
      expect(writtenPatch).toBeDefined()
    })

    test('P1-9: runUserPromptSubmit forwards image & document promptContentBlocks to UserPromptSubmit hooks', async () => {
      const seenHookInputs: unknown[] = []
      const appState = getDefaultAppState()
      appState.sessionHooks = new Map([
        [
          'rem3-ups-session',
          {
            hooks: {
              UserPromptSubmit: [
                {
                  matcher: '',
                  hooks: [
                    {
                      hook: {
                        type: 'callback' as const,
                        callback: async (input: unknown) => {
                          seenHookInputs.push(input)
                          return { async: false as const }
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]) as unknown as typeof appState.sessionHooks
      const ctx = {
        agentId: 'rem3-ups-session',
        abortController: new AbortController(),
        getAppState: () => appState,
        setAppState: () => {},
        messages: [],
        readFileState: new Map(),
        options: {
          tools: [],
          commands: [],
          mainLoopModel: 'claude-sonnet-4-5',
          isNonInteractiveSession: true,
          mcpClients: [],
        },
      }

      const originalBlocks = [
        { type: 'text', text: 'Inspect these files' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'abc' },
          file_path: '/tmp/screenshot.png',
        },
        {
          type: 'document',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: 'xyz',
          },
          file_path: '/tmp/secret.pdf',
        },
      ]

      await runUserPromptSubmit(
        'Inspect these files',
        { messages: [], allowedTools: [], shouldQuery: true },
        ctx as never,
        originalBlocks,
      )

      expect(seenHookInputs).toHaveLength(1)
      const hookInput = seenHookInputs[0] as {
        attachments?: Array<{
          type: string
          media_type?: string
          file_path?: string
        }>
      }
      expect(hookInput.attachments).toEqual([
        {
          type: 'image',
          media_type: 'image/png',
          file_path: '/tmp/screenshot.png',
        },
        {
          type: 'document',
          media_type: 'application/pdf',
        },
      ])
    })

    test('P1-10 (#294): evaluateSessionOwnerMismatch suppresses false mismatch when claude.ai OAuth expired with fallback API key', () => {
      const res = evaluateSessionOwnerMismatch({
        sessionId: 'sess-expired',
        sessionOwner: { authKind: 'claudeai', accountUuid: 'acct-1' },
        currentOwner: { authKind: 'apiKey', workspaceName: 'Console' },
        claudeAiLoginExpired: true,
        hasConfiguredApiKeyOrProfile: true,
      })
      expect(res.mismatch).toBe(false)
      if (!res.mismatch) {
        expect(res.suppressedReason).toBe('expired_claudeai_with_fallback')
      }
    })

    test('P1-11 (#279): restoreSessionMetadata restores currentSessionLeafUuid from explicit leafUuid or messages', () => {
      const derived = resolveResumedLeafUuid({
        messages: [{ uuid: 'u1' }, { uuid: 'u2' }],
      })
      expect(derived).toBe('u2')

      restoreSessionMetadata({
        messages: [{ uuid: 'u1' }, { uuid: 'u-leaf-resumed' }],
      })
      expect(getProject().currentSessionLeafUuid).toBe('u-leaf-resumed')
    })

    test('P1-12 (#345/#413): runPostToolUseHooks normalizes backgrounded Bash output using isBackgroundedCommandEmptySuccess', async () => {
      const rawOutput = {
        stdout: 'partial noisy output',
        stderr: 'warn',
        interrupted: false,
        backgroundTaskId: 'bg-task-9',
        backgroundedToDeliverMessage: true,
      }
      expect(isBackgroundedCommandEmptySuccess('Bash', rawOutput)).toBe(true)

      const seenResponses: unknown[] = []
      const appState = getDefaultAppState()
      appState.sessionHooks = new Map([
        [
          'rem3-post-tool-session',
          {
            hooks: {
              PostToolUse: [
                {
                  matcher: '',
                  hooks: [
                    {
                      hook: {
                        type: 'callback' as const,
                        callback: async (input: unknown) => {
                          seenResponses.push(
                            (input as { tool_response?: unknown })
                              .tool_response,
                          )
                          return { async: false as const }
                        },
                      },
                    },
                  ],
                },
              ],
            },
          },
        ],
      ]) as unknown as typeof appState.sessionHooks
      const ctx = {
        agentId: 'rem3-post-tool-session',
        abortController: new AbortController(),
        getAppState: () => appState,
        setAppState: () => {},
        messages: [],
        readFileState: new Map(),
        options: {
          tools: [],
          commands: [],
          mainLoopModel: 'claude-sonnet-4-5',
          isNonInteractiveSession: true,
          mcpClients: [],
        },
      }
      const bashTool = buildTool({
        name: 'Bash',
        maxResultSizeChars: 100_000,
        inputSchema: z.object({ command: z.string() }),
        prompt: async () => '',
        description: async () => '',
        userFacingName: () => 'Bash',
        renderToolUseMessage: () => null,
        isEnabled: () => true,
        isConcurrencySafe: () => false,
        isReadOnly: () => false,
        isDestructive: () => false,
        call: async () => ({ data: rawOutput }),
        mapToolResultToToolResultBlockParam: (_d, id) => ({
          type: 'tool_result' as const,
          tool_use_id: id,
          content: '',
        }),
      })

      for await (const _item of runPostToolUseHooks(
        ctx as never,
        bashTool as never,
        'toolu_bg_1',
        'msg_bg_1',
        { command: 'sleep 30' },
        rawOutput,
        undefined,
        undefined,
        undefined,
      )) {
        // drain
      }

      expect(seenResponses).toHaveLength(1)
      expect(seenResponses[0]).toEqual({
        stdout: '',
        stderr: '',
        interrupted: false,
        backgroundTaskId: 'bg-task-9',
      })
    })

    test('P2-14: checkWorktreeForMountedPaths skips transient child ENOENT and still detects later mounted child', async () => {
      const wt = '/tmp/fake-wt'
      const res = await checkWorktreeForMountedPaths(wt, {
        platform: 'linux',
        readMountinfo: async () => {
          throw new Error('EACCES')
        },
        realpathImpl: async p => p,
        readdirImpl: async dir =>
          dir === wt ? ['ephemeral.tmp', 'mounted-data'] : [],
        lstatImpl: async p => {
          if (p === wt) {
            return {
              dev: 100,
              isDirectory: () => true,
              isSymbolicLink: () => false,
            }
          }
          if (p === join(wt, 'ephemeral.tmp')) {
            const err = new Error('ENOENT') as NodeJS.ErrnoException
            err.code = 'ENOENT'
            throw err
          }
          return {
            dev: 999,
            isDirectory: () => true,
            isSymbolicLink: () => false,
          }
        },
      })

      expect(res.safe).toBe(false)
      if (!res.safe) {
        expect(res.reason).toBe('mounted')
        expect(res.mountPoint).toBe(join(wt, 'mounted-data'))
      }
    })
  })
})

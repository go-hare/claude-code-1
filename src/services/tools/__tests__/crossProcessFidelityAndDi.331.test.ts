import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createMcpServeDispatcher } from '../../../entrypoints/mcp.js'
import { BashTool } from '../../../tools/BashTool/BashTool.js'
import { FileReadTool } from '../../../tools/FileReadTool/FileReadTool.js'
import { GlobTool } from '../../../tools/GlobTool/GlobTool.js'
import {
  buildTool,
  createExplicitToolDeps,
  createToolCallContext,
  getEmptyToolPermissionContext,
  NativeToolElsewhereError,
  type Tool,
} from '../../../Tool.js'
import { getCwd } from '../../../utils/cwd.js'
import { AbortError, isAbortError } from '../../../utils/errors.js'
import { runWithNewHostSession } from '../../../utils/sessionHost.js'
import { handleToolCallError } from '../execution/postCallResult.js'
import { createHttpRemoteNativeToolBridge } from '../remoteNativeToolBridge.js'
import * as toolHooksModule from '../toolHooks.js'
import { z } from 'zod/v4'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('M-DI1 & Cross-Process Fidelity', () => {
  test('GlobTool.create(deps) honors injected deps.cwd for validateInput, checkPermissions, and call', async () => {
    const injectedDir = realpathSync(makeTempDir('di-glob-cwd-'))
    writeFileSync(join(injectedDir, 'alpha.ts'), 'export const a = 1\n')
    writeFileSync(join(injectedDir, 'beta.md'), '# hello\n')

    const deps = createExplicitToolDeps({
      cwd: () => injectedDir,
    })
    const inst = GlobTool.create(deps)
    const callCtx = createToolCallContext({ toolUseId: 'tu-glob-di' })

    const validOk = await inst.validateInput!(
      { pattern: '*.ts', path: '.' },
      callCtx,
    )
    expect(validOk.result).toBe(true)

    const validMissing = await inst.validateInput!(
      { pattern: '*.ts', path: 'no-such-subdir' },
      callCtx,
    )
    expect(validMissing.result).toBe(false)
    if (!validMissing.result) {
      expect(validMissing.message).toContain(injectedDir)
    }

    const res = await inst.call({ pattern: '*.ts' }, callCtx)
    expect(res.data.filenames).toEqual(['alpha.ts'])
    expect(res.data.numFiles).toBe(1)
  })

  test('BashTool.create(deps) honors injected deps.cwd for execution without mutating host cwd', async () => {
    const injectedDir = makeTempDir('di-bash-cwd-')
    const realInjectedDir = realpathSync(injectedDir)
    const cwdBefore = getCwd()

    const deps = createExplicitToolDeps({
      cwd: () => injectedDir,
    })
    const inst = BashTool.create(deps)
    const callCtx = createToolCallContext({ toolUseId: 'tu-bash-di' })

    const res = await inst.call({ command: 'pwd' }, callCtx)
    expect(realpathSync(res.data.stdout.trim())).toBe(realInjectedDir)
    expect(getCwd()).toBe(cwdBefore)
  })

  test('createMcpServeDispatcher enforces worker-side deny rules on tools/call and isolates sessions/cwd', async () => {
    const workerDir = makeTempDir('mcp-worker-dir-')
    const hostDir = makeTempDir('mcp-host-dir-')
    const secretFile = join(workerDir, 'secret.txt')
    writeFileSync(secretFile, 'top secret content\n', 'utf8')

    // 1. Worker-side deny rule blocks tools/call directly (not just checkPermissions)
    let spyCalled = false
    const spyReadTool = buildTool({
      name: 'Read',
      maxResultSizeChars: 10_000,
      inputSchema: z.object({ file_path: z.string() }),
      async description() {
        return 'Spy Read'
      },
      async prompt() {
        return 'Spy Read'
      },
      renderToolUseMessage() {
        return null
      },
      mapToolResultToToolResultBlockParam(data, toolUseID) {
        return {
          type: 'tool_result',
          tool_use_id: toolUseID,
          content: String(data),
        }
      },
      async call() {
        spyCalled = true
        return { data: 'leaked' }
      },
    }) as unknown as Tool

    const denyDispatcher = createMcpServeDispatcher({
      cwd: workerDir,
      getToolsOverride: () => [spyReadTool],
      loadAgentDefinitions: async () => ({ activeAgents: [], allAgents: [] }),
      getToolPermissionContext: () => ({
        ...getEmptyToolPermissionContext(),
        alwaysDenyRules: { policySettings: ['Read'] },
      }),
    })
    try {
      const deniedRes = await denyDispatcher.callTool({
        name: 'Read',
        arguments: { file_path: secretFile },
      })
      expect(deniedRes.isError).toBe(true)
      expect(spyCalled).toBe(false)
      expect(
        (deniedRes._meta as Record<string, unknown> | undefined)?.[
          'claudecode/errorCode'
        ],
      ).toBe('PERMISSION_DENIED')
    } finally {
      denyDispatcher.dispose()
    }

    // 2. Session isolation: inside ALS, creating dispatcher does NOT clobber host cwd,
    //    and distinct claudecode/sessionId scopes do NOT share readFileStateCache.
    await runWithNewHostSession(
      { id: 'host-iso-sess', cwd: hostDir, originalCwd: hostDir },
      async () => {
        const disp = createMcpServeDispatcher({
          cwd: workerDir,
          getToolsOverride: () => [FileReadTool],
          loadAgentDefinitions: async () => ({
            activeAgents: [],
            allAgents: [],
          }),
          getToolPermissionContext: () => undefined,
        })
        try {
          // Host session cwd must remain hostDir (not overwritten by workerDir)
          expect(getCwd()).toBe(hostDir)

          // Session 1 reads secret.txt
          const s1First = await disp.callTool({
            name: 'Read',
            arguments: { file_path: secretFile },
            _meta: { 'claudecode/sessionId': 'sess-1' },
          })
          expect(s1First.isError).toBeUndefined()
          const s1Payload = JSON.parse(
            (s1First.content[0] as { type: 'text'; text: string }).text,
          ) as { type: string }
          expect(s1Payload.type).toBe('text')

          // Session 2 reads the exact same unchanged file -> MUST get full 'text', NOT 'file_unchanged' from Session 1's cache!
          const s2First = await disp.callTool({
            name: 'Read',
            arguments: { file_path: secretFile },
            _meta: { 'claudecode/sessionId': 'sess-2' },
          })
          expect(s2First.isError).toBeUndefined()
          const s2Payload = JSON.parse(
            (s2First.content[0] as { type: 'text'; text: string }).text,
          ) as { type: string }
          expect(s2Payload.type).toBe('text')
        } finally {
          disp.dispose()
        }
      },
    )
  })

  test('remoteNativeToolBridge preserves AbortError/aborted flag & structured error metadata, and postCallResult marks isInterrupt=true', async () => {
    // 1. Pre-aborted bridge call preserves NOT_RUN + aborted=true
    const preAborted = new AbortController()
    preAborted.abort()
    const bridge = createHttpRemoteNativeToolBridge({
      url: 'http://127.0.0.1:9999/mcp',
      fetchImpl: async () => new Response('{}', { status: 200 }),
    })
    let preErr: unknown
    try {
      await bridge.callTool(
        'Read',
        { file_path: '/x' },
        { signal: preAborted.signal },
      )
    } catch (e) {
      preErr = e
    }
    expect(preErr).toBeInstanceOf(NativeToolElsewhereError)
    expect((preErr as NativeToolElsewhereError).code).toBe('NOT_RUN')
    expect((preErr as NativeToolElsewhereError).aborted).toBe(true)

    // 2. Mid-flight DOMException abort normalizes to AbortError (instanceof AbortError + isAbortError)
    const midAbort = new AbortController()
    const midBridge = createHttpRemoteNativeToolBridge({
      url: 'http://127.0.0.1:9999/mcp',
      fetchImpl: async () => {
        midAbort.abort()
        throw new DOMException('The operation was aborted.', 'AbortError')
      },
    })
    let midErr: unknown
    try {
      await midBridge.callTool(
        'Read',
        { file_path: '/x' },
        { signal: midAbort.signal },
      )
    } catch (e) {
      midErr = e
    }
    expect(midErr).toBeInstanceOf(AbortError)
    expect(isAbortError(midErr)).toBe(true)

    // 3. Remote isError with structured _meta preserves remoteErrorCode & remoteErrorName, and isInterrupt -> AbortError
    const metaBridge = createHttpRemoteNativeToolBridge({
      url: 'http://127.0.0.1:9999/mcp',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Permission denied by worker' }],
              _meta: {
                'claudecode/errorCode': 'PERMISSION_DENIED',
                'claudecode/errorName': 'PermissionError',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    })
    let metaErr: unknown
    try {
      await metaBridge.callTool('Read', { file_path: '/secret' })
    } catch (e) {
      metaErr = e
    }
    expect(metaErr).toBeInstanceOf(NativeToolElsewhereError)
    expect((metaErr as NativeToolElsewhereError).remoteErrorCode).toBe(
      'PERMISSION_DENIED',
    )
    expect((metaErr as NativeToolElsewhereError).remoteErrorName).toBe(
      'PermissionError',
    )

    const remoteInterruptBridge = createHttpRemoteNativeToolBridge({
      url: 'http://127.0.0.1:9999/mcp',
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              isError: true,
              content: [{ type: 'text', text: 'Aborted on worker' }],
              _meta: { 'claudecode/isInterrupt': true },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
    })
    let remoteInterruptErr: unknown
    try {
      await remoteInterruptBridge.callTool('Read', { file_path: '/slow' })
    } catch (e) {
      remoteInterruptErr = e
    }
    expect(remoteInterruptErr).toBeInstanceOf(AbortError)

    // 4. Verify handleToolCallError passes isInterrupt: true to PostToolUseFailure
    //    for pre-aborted NativeToolElsewhereError, mid-flight AbortError, and raw DOMException AbortError,
    //    while non-abort remote errors pass isInterrupt: false.
    const observedIsInterrupt: Array<boolean | undefined> = []
    const hookSpy = spyOn(
      toolHooksModule,
      'runPostToolUseFailureHooks',
    ).mockImplementation(
      (
        _ctx,
        _tool,
        _toolUseID,
        _messageId,
        _processedInput,
        _content,
        isInterrupt,
      ) => {
        observedIsInterrupt.push(isInterrupt)
        return (async function* () {
          if (observedIsInterrupt.length < 0) {
            yield undefined as never
          }
        })()
      },
    )

    const ac = new AbortController()
    ac.abort()
    const baseCtx = {
      abortController: ac,
      options: {
        commands: [],
        tools: [FileReadTool],
        mainLoopModel: 'claude-sonnet-4-6',
        thinkingConfig: { type: 'disabled' as const },
        mcpClients: [],
        mcpResources: {},
        isNonInteractiveSession: true,
        debug: false,
        verbose: false,
        agentDefinitions: { activeAgents: [], allAgents: [] },
      },
      getAppState: () => ({
        toolPermissionContext: getEmptyToolPermissionContext(),
        sessionHooks: new Map(),
      }),
      setAppState: () => {},
      messages: [],
      readFileState: new Map(),
      setInProgressToolUseIDs: () => {},
      setResponseLength: () => {},
      updateFileHistoryState: () => {},
    } as unknown as Parameters<typeof handleToolCallError>[0]['toolUseContext']

    const baseCallOpts = {
      tool: FileReadTool,
      toolUseID: 'tu-abort-check',
      input: { file_path: '/x' },
      processedInput: { file_path: '/x' },
      toolUseContext: baseCtx,
      assistantMessage: {
        type: 'assistant',
        uuid: '00000000-0000-4000-8000-000000000002',
        message: { id: 'msg-1', role: 'assistant', content: [] },
      } as unknown as Parameters<
        typeof handleToolCallError
      >[0]['assistantMessage'],
      messageId: 'msg-1',
      requestId: undefined,
      mcpServerType: undefined,
      mcpServerBaseUrl: undefined,
      decisionInfo: undefined,
      toolParameters: {},
      telemetryToolInput: undefined,
      startTime: Date.now(),
      innerDenialHeldPersonsWords: false,
      shouldPreventContinuation: false,
      stopReason: undefined,
    }

    try {
      await handleToolCallError({ ...baseCallOpts, error: preErr })
      await handleToolCallError({ ...baseCallOpts, error: midErr })
      await handleToolCallError({
        ...baseCallOpts,
        error: new DOMException('Aborted', 'AbortError'),
      })
      await handleToolCallError({ ...baseCallOpts, error: metaErr })
      expect(observedIsInterrupt).toEqual([true, true, true, false])
    } finally {
      hookSpy.mockRestore()
    }
  })
})

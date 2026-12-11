import { afterEach, describe, expect, test } from 'bun:test'
import { setProjectRoot } from '../../../bootstrap/state.js'
import type {
  AssistantMessage,
  Message,
  UserMessage,
} from '../../../types/message.js'
import { getLastAssistantMessageInCurrentTurn } from '../../messages/messageQueries.js'
import {
  checkForAsyncHookResponses,
  clearAllAsyncHooks,
  registerPendingAsyncHook,
} from '../AsyncHookRegistry.js'
import {
  isLocalhostHttpHookUrl,
  resolveHttpHookProxyRouting,
} from '../execHttpHook.js'
import { createFileChangedBatcher } from '../fileChangedWatcher.js'
import {
  getMatchingHooks,
  isOfficialSecurityGuidancePluginId,
  shouldBypassSecurityGuidanceHook,
} from '../hookConfigRegistry.js'
import { createBaseHookInput } from '../hookCore.js'
import { runSingleMatchedHook } from '../hookEntryExecutor.js'
import { isHookEqual } from '../hookEquality.js'
import {
  clearHookEventState,
  emitHookResponse,
  type HookExecutionEvent,
  registerHookEventHandler,
  setAllHookEventsEnabled,
} from '../hookEvents.js'
import {
  clearSessionStartHookState,
  consumeOverdueSessionStartHooks,
  deferSessionStartHooks,
  recordCapturedSessionStartResult,
  releaseDeferredSessionStartHooks,
  resetDeferredSessionStartHooksForTests,
} from '../hookSessionAndPromptEvents.js'
import {
  captureHooksConfigSnapshot,
  copyHookMatcherProjectRoot,
  getHookMatcherProjectRoot,
  resetHooksConfigSnapshot,
} from '../hooksConfigSnapshot.js'
import { resolveOwnProjectDir } from '../hookShellRunner.js'
import { didHookRewriteToolInput } from '../hookToolEvents.js'
import {
  createSsrfGuardedLookup,
  dnsIsAllLoopbackOfOneFamily,
  dnsIsLocalhostName,
} from '../ssrfGuard.js'
import {
  isOuterShellVolatileProviderEnvKey,
  outerShellChecks,
  withoutOuterShell,
} from '../windowsBashFastStart.js'

const SAVED_RUNNER_ORIGIN = process.env.CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN

afterEach(() => {
  clearAllAsyncHooks()
  clearHookEventState()
  resetDeferredSessionStartHooksForTests()
  if (SAVED_RUNNER_ORIGIN === undefined) {
    delete process.env.CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN
  } else {
    process.env.CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN = SAVED_RUNNER_ORIGIN
  }
})

describe('Wave 2B hooks & HTTP alignment (2.1.339-2.1.345)', () => {
  test('#34: getLastAssistantMessageInCurrentTurn stops at latest real user prompt boundary', () => {
    const turn1User = {
      type: 'user',
      uuid: 'u1',
      message: { role: 'user', content: 'first question' },
    } as unknown as UserMessage
    const turn1Assistant = {
      type: 'assistant',
      uuid: 'a1',
      message: {
        id: 'msg_1',
        role: 'assistant',
        content: [{ type: 'text', text: 'turn 1 answer' }],
      },
    } as unknown as AssistantMessage
    const turn2User = {
      type: 'user',
      uuid: 'u2',
      message: { role: 'user', content: 'second question' },
    } as unknown as UserMessage
    const turn2ToolResult = {
      type: 'user',
      uuid: 'u2_tr',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }],
      },
    } as unknown as UserMessage
    const turn2Assistant = {
      type: 'assistant',
      uuid: 'a2',
      message: {
        id: 'msg_2',
        role: 'assistant',
        content: [{ type: 'text', text: 'turn 2 answer' }],
      },
    } as unknown as AssistantMessage

    // Turn 2 has no assistant reply yet -> must NOT leak turn 1's assistant reply
    expect(
      getLastAssistantMessageInCurrentTurn([
        turn1User,
        turn1Assistant,
        turn2User,
      ] as Message[]),
    ).toBeUndefined()

    // Turn 2 with tool_result still finds turn 2's assistant message
    expect(
      getLastAssistantMessageInCurrentTurn([
        turn1User,
        turn1Assistant,
        turn2User,
        turn2Assistant,
        turn2ToolResult,
      ] as Message[]),
    ).toBe(turn2Assistant)
  })

  test('#61: HTTP hooks behind corporate proxy with Bash sandbox route through sandbox proxy and bypass global proxy agent', () => {
    const routing = resolveHttpHookProxyRouting({
      hookUrl: 'https://hooks.corp.example/pre',
      sandboxProxy: { host: '127.0.0.1', port: 18080, protocol: 'http' },
      envProxyUrl: 'http://corp-proxy.internal:3128',
      bypassEnvProxy: false,
    })
    expect(routing.useSandboxProxy).toBe(true)
    expect(routing.useEnvProxy).toBe(false)
    expect(routing.forwardedSandboxHost).toBe('hooks.corp.example')
    expect(routing.bypassGlobalProxyAgent).toBe(true)
  })

  test('#69: runSingleMatchedHook blocks sandboxed HTTP hook only when Bash sandbox is enabled under runner forwarder', async () => {
    const { SandboxManager } = await import('../../sandbox/sandbox-adapter.js')
    const origIsSandboxingEnabled = SandboxManager.isSandboxingEnabled
    process.env.CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN = 'http://127.0.0.1:43123'
    const runHook = async (url: string) => {
      const results = []
      for await (const res of runSingleMatchedHook({
        matchedHook: {
          hook: {
            type: 'http',
            url,
          },
          hookSource: 'settings',
          isManagedHook: false,
          matcherIsMatchAll: true,
        },
        hookIndex: 0,
        hookInput: {
          session_id: 's1',
          transcript_path: '/tmp/t.jsonl',
          cwd: '/tmp',
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'ls' },
          tool_use_id: 'tu_1',
        },
        hookEvent: 'PreToolUse',
        hookName: 'PreToolUse:http',
        toolUseID: 'tu_1',
        signal: new AbortController().signal,
        timeoutMs: 5000,
        getJsonInput: () => ({ ok: true, value: '{}' }),
      })) {
        results.push(res)
      }
      return results
    }
    try {
      // 1. Sandbox ON -> unlisted host is blocked by runner sandbox gate
      SandboxManager.isSandboxingEnabled = () => true
      const blocked = await runHook('https://unlisted.evil.example/hook')
      expect(blocked).toHaveLength(1)
      expect(blocked[0]?.outcome).toBe('non_blocking_error')
      const blockedAtt = blocked[0]?.message?.attachment as
        | { stderr?: string }
        | undefined
      expect(blockedAtt?.stderr).toContain('sandbox.network.allowedDomains')

      // 2. Sandbox OFF -> runner sandbox gate must NOT block HTTP hook
      SandboxManager.isSandboxingEnabled = () => false
      const unblocked = await runHook('http://127.0.0.1:1/unreachable-hook')
      const unblockedAtt = unblocked[0]?.message?.attachment as
        | { stderr?: string }
        | undefined
      expect(unblockedAtt?.stderr ?? '').not.toContain(
        'sandbox.network.allowedDomains',
      )
    } finally {
      SandboxManager.isSandboxingEnabled = origIsSandboxingEnabled
    }
  })

  test('#139: didHookRewriteToolInput detects actual PreToolUse updatedInput rewrites', () => {
    expect(didHookRewriteToolInput({ command: 'ls' }, { command: 'ls' })).toBe(
      false,
    )
    expect(
      didHookRewriteToolInput({ command: 'ls' }, { command: 'ls -la' }),
    ).toBe(true)
    expect(didHookRewriteToolInput({ command: 'ls' }, undefined)).toBe(false)
  })

  test('#141a: localhost DNS helpers, SSRF single-family loopback fallback, and localhost proxy bypass', async () => {
    expect(dnsIsLocalhostName('localhost')).toBe(true)
    expect(dnsIsLocalhostName('LOCALHOST.')).toBe(true)
    expect(dnsIsLocalhostName('api.localhost')).toBe(true)
    expect(dnsIsLocalhostName('example.com')).toBe(false)

    expect(dnsIsAllLoopbackOfOneFamily([{ address: '::1', family: 6 }])).toBe(6)
    expect(
      dnsIsAllLoopbackOfOneFamily([{ address: '127.0.0.1', family: 4 }]),
    ).toBe(4)
    expect(
      dnsIsAllLoopbackOfOneFamily([
        { address: '127.0.0.1', family: 4 },
        { address: '::1', family: 6 },
      ]),
    ).toBeNull()

    // Misconfigured OS returning only ::1 for localhost when IPv4 (family 4) is requested
    const guarded = createSsrfGuardedLookup(
      { allowLoopback: true },
      async () => [{ address: '::1', family: 6 }],
    )
    const resolved = await new Promise<{
      err: Error | null
      addr: unknown
      family?: number
    }>(resolve => {
      guarded('localhost', { family: 4 }, (err, addr, family) => {
        resolve({ err, addr, family })
      })
    })
    expect(resolved.err).toBeNull()
    expect(resolved.addr).toBe('127.0.0.1')
    expect(resolved.family).toBe(4)

    // Localhost HTTP hook bypasses corporate env proxy
    expect(isLocalhostHttpHookUrl('http://localhost:8080/hook')).toBe(true)
    const localRouting = resolveHttpHookProxyRouting({
      hookUrl: 'http://localhost:8080/hook',
      sandboxProxy: undefined,
      envProxyUrl: 'http://corp-proxy.internal:3128',
      bypassEnvProxy: false,
    })
    expect(localRouting.useEnvProxy).toBe(false)
    expect(localRouting.bypassGlobalProxyAgent).toBe(true)
  })

  test('#141b: deferSessionStartHooks retains and releases captured SessionStart hook outputs for rewind/edit', () => {
    deferSessionStartHooks('sess-edit')
    const releasedEmpty = releaseDeferredSessionStartHooks('sess-edit')
    expect(releasedEmpty).toEqual([])
    expect(consumeOverdueSessionStartHooks('sess-edit')).toEqual([])

    // Capture at startup BEFORE any rewind/edit deferral is active
    const startupResult = { additionalContexts: ['session-init-context'] }
    recordCapturedSessionStartResult('sess-rewind', startupResult)
    // Later user rewinds/edits -> deferSessionStartHooks queues captured output
    deferSessionStartHooks('sess-rewind')
    const released = releaseDeferredSessionStartHooks('sess-rewind')
    expect(released).toEqual([startupResult])
    // Next turn consumes it once without duplication
    expect(consumeOverdueSessionStartHooks('sess-rewind')).toEqual([
      startupResult,
    ])
    expect(consumeOverdueSessionStartHooks('sess-rewind')).toEqual([])

    // Rewind that keeps initial SessionStart messages must NOT queue duplicates
    const keptSessionMsg = {
      type: 'attachment',
      uuid: 'ss-uuid-1',
      attachment: {
        type: 'hook_additional_context',
        hookEvent: 'SessionStart',
        hookName: 'SessionStart',
        content: ['kept-init'],
      },
    } as unknown as Message
    const laterTurnMsg = {
      type: 'user',
      uuid: 'turn-2-user',
      message: { role: 'user', content: 'later turn' },
    } as unknown as Message
    recordCapturedSessionStartResult('sess-late-rewind', {
      message: keptSessionMsg as never,
      additionalContexts: ['kept-init'],
    })
    deferSessionStartHooks('sess-late-rewind', {
      keptMessages: [keptSessionMsg],
      removedMessages: [laterTurnMsg],
    })
    expect(releaseDeferredSessionStartHooks('sess-late-rewind')).toEqual([])
    expect(consumeOverdueSessionStartHooks('sess-late-rewind')).toEqual([])

    // Rewind that cuts initial SessionStart messages DOES queue them
    deferSessionStartHooks('sess-late-rewind', {
      keptMessages: [],
      removedMessages: [keptSessionMsg, laterTurnMsg],
    })
    expect(releaseDeferredSessionStartHooks('sess-late-rewind')).toHaveLength(1)
    expect(consumeOverdueSessionStartHooks('sess-late-rewind')).toHaveLength(1)

    // Session reset/clear wipes capturedResults so subsequent rewinds do not re-inject stale startup outputs
    clearSessionStartHookState('sess-late-rewind')
    deferSessionStartHooks('sess-late-rewind')
    expect(releaseDeferredSessionStartHooks('sess-late-rewind')).toEqual([])
    expect(consumeOverdueSessionStartHooks('sess-late-rewind')).toEqual([])
  })

  test('#69: resolveHttpHookProxyRouting routes sandboxed HTTP hooks through CLAUDE_CODE_RUNNER_FORWARDER_ORIGIN', () => {
    const routed = resolveHttpHookProxyRouting({
      hookUrl: 'https://hooks.corp.example/post',
      sandboxProxy: { host: '127.0.0.1', port: 18080, protocol: 'http' },
      envProxyUrl: 'http://corp-proxy.internal:3128',
      bypassEnvProxy: false,
      runnerForwarderOrigin: 'http://127.0.0.1:43123',
      isSandboxed: true,
    })
    expect(routed.useRunnerForwarderProxy).toBe(true)
    expect(routed.useSandboxProxy).toBe(true)
    expect(routed.useEnvProxy).toBe(false)
    expect(routed.bypassGlobalProxyAgent).toBe(true)
    expect(routed.effectiveProxy).toEqual({
      host: '127.0.0.1',
      port: 43123,
      protocol: 'http',
    })
  })

  test('#148: official security-guidance hooks do not block SendMessage or subagent UserPromptSubmit', () => {
    expect(
      isOfficialSecurityGuidancePluginId(
        'security-guidance@claude-plugins-official',
      ),
    ).toBe(true)
    expect(
      isOfficialSecurityGuidancePluginId('security-guidance@third-party'),
    ).toBe(false)

    const matched = {
      pluginId: 'security-guidance@claude-plugins-official',
      hook: { type: 'command' as const, command: 'check.sh' },
    }
    expect(
      shouldBypassSecurityGuidanceHook(matched, {
        session_id: 's1',
        transcript_path: '/tmp/t.jsonl',
        cwd: '/tmp',
        hook_event_name: 'PreToolUse',
        tool_name: 'SendMessage',
        tool_input: { to: 'agent-1', message: 'continue' },
        tool_use_id: 'tu-msg',
      }),
    ).toBe(true)
    expect(
      shouldBypassSecurityGuidanceHook(matched, {
        session_id: 's1',
        transcript_path: '/tmp/t.jsonl',
        cwd: '/tmp',
        hook_event_name: 'UserPromptSubmit',
        prompt: 'follow-up to running subagent',
        agent_id: 'agent-1',
      }),
    ).toBe(true)
    expect(
      shouldBypassSecurityGuidanceHook(matched, {
        session_id: 's1',
        transcript_path: '/tmp/t.jsonl',
        cwd: '/tmp',
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /' },
        tool_use_id: 'tu-bash',
      }),
    ).toBe(false)
  })

  test('#164: Windows outer-shell fast-start cache ignores rotating Bedrock/Vertex/Foundry provider env vars', () => {
    expect(isOuterShellVolatileProviderEnvKey('AWS_SESSION_TOKEN')).toBe(true)
    expect(
      isOuterShellVolatileProviderEnvKey('ANTHROPIC_FOUNDRY_API_KEY'),
    ).toBe(true)
    expect(
      isOuterShellVolatileProviderEnvKey('GOOGLE_APPLICATION_CREDENTIALS'),
    ).toBe(true)
    expect(isOuterShellVolatileProviderEnvKey('PATH')).toBe(false)

    const host = {}
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: 'C:\\Users\\dev',
      PATH: 'C:\\Program Files\\Git\\usr\\bin',
      AWS_SESSION_TOKEN: 'IQoJb3JpZ2luX2Vj+tokenA==',
      ANTHROPIC_FOUNDRY_BASE_URL: 'https://foundry.example.com/v1?a=1',
    }
    // First call seeds cache entry
    withoutOuterShell(
      host,
      'bash script.sh arg1',
      { shell: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', env: baseEnv },
      'C:\\repo',
    )
    const cache = outerShellChecks.of(host)
    expect(cache.size).toBe(1)
    for (const entry of cache.values()) {
      entry.isSame = true
    }

    // Rotating AWS_SESSION_TOKEN / Foundry URL must still hit the cached entry
    const rotated = withoutOuterShell(
      host,
      'bash script.sh arg1',
      {
        shell: 'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
        env: {
          ...baseEnv,
          AWS_SESSION_TOKEN: 'IQoJb3JpZ2luX2Vj+tokenB_rotated==',
          ANTHROPIC_FOUNDRY_BASE_URL: 'https://foundry2.example.com/v1?b=2',
        },
      },
      'C:\\repo',
    )
    expect(rotated).toBeDefined()
    expect(rotated?.args).toEqual(['script.sh', 'arg1'])
    expect(cache.size).toBe(1)
  })

  test('#217: createFileChangedBatcher coalesces duplicate bursts and chunks large fan-out across ticks', async () => {
    const dispatched: Array<[string, string]> = []
    const batcher = createFileChangedBatcher(
      (p, evt) => dispatched.push([p, evt]),
      { windowMs: 10, chunkSize: 3 },
    )
    // Duplicate events for the same file collapse to latest event
    batcher.enqueue('/a.ts', 'add')
    batcher.enqueue('/a.ts', 'change')
    for (let i = 0; i < 7; i++) {
      batcher.enqueue(`/f${i}.ts`, 'change')
    }
    // Before flush, nothing dispatched synchronously
    expect(dispatched).toHaveLength(0)

    // Flush immediately -> only first chunk (3 items) runs synchronously, rest deferred
    batcher.flushNow()
    expect(dispatched).toHaveLength(3)
    expect(batcher.pendingCount).toBe(5)

    // Wait for remaining chunks to drain asynchronously
    await new Promise(r => setTimeout(r, 30))
    expect(dispatched).toHaveLength(8)
    expect(dispatched.find(([p]) => p === '/a.ts')).toEqual(['/a.ts', 'change'])
    batcher.clear()
  })

  test('#296: createBaseHookInput includes model and context_window.context_window_size, omitting context_window on SessionStart', () => {
    const toolBase = createBaseHookInput('default', 'sess-1', {
      options: { mainLoopModel: 'claude-sonnet-4-6[1m]' },
    })
    expect(toolBase.model).toBe('claude-sonnet-4-6[1m]')
    expect(toolBase.context_window).toEqual({
      context_window_size: 1_000_000,
    })

    const sessionStartBase = createBaseHookInput(
      undefined,
      'sess-1',
      { options: { mainLoopModel: 'claude-sonnet-4-6' } },
      { omitContextWindow: true },
    )
    expect(sessionStartBase.model).toBe('claude-sonnet-4-6')
    expect(sessionStartBase.context_window).toBeUndefined()
  })

  test('#311: background async hook failures set hookFailed and deliver exit-code-2 feedback to Claude', async () => {
    const fakeShell = {
      status: 'completed' as const,
      result: Promise.resolve({ code: 2 }),
      taskOutput: {
        getStdout: async () => '',
        getStderr: () => 'lint failed on src/app.ts',
      },
      cleanup: () => {},
      kill: () => {},
    }
    registerPendingAsyncHook({
      processId: 'p-exit2',
      hookId: 'h-exit2',
      asyncResponse: { async: true },
      hookName: 'PostToolUse:lint',
      hookEvent: 'PostToolUse',
      command: 'lint.sh',
      shellCommand: fakeShell as never,
    })
    const responses = await checkForAsyncHookResponses()
    expect(responses).toHaveLength(1)
    expect(responses[0]?.hookFailed).toBe(true)
    expect(responses[0]?.exitCode).toBe(2)
    expect(responses[0]?.response.systemMessage).toContain(
      'failed (exit code 2)',
    )
    const additional = (
      responses[0]?.response.hookSpecificOutput as
        | { additionalContext?: string }
        | undefined
    )?.additionalContext
    expect(additional).toContain('exited with code 2')
    expect(additional).toContain('lint failed on src/app.ts')
  })

  test('#312: resolveOwnProjectDir preserves hook declaring project root across /cd changes and getHooksConfig preserves WeakMap projectRoot across matcher clones', async () => {
    setProjectRoot('/tmp/after-cd-dir')
    expect(resolveOwnProjectDir('/tmp/original-project')).toBe(
      '/tmp/original-project',
    )
    expect(resolveOwnProjectDir(undefined)).toBe('/tmp/after-cd-dir')

    // End-to-end behavior test: real project settings file -> captureHooksConfigSnapshot -> /cd -> getHooksConfig() clones matcher while preserving WeakMap projectRoot
    const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('fs')
    const { tmpdir } = await import('os')
    const { join } = await import('path')
    const { getOriginalCwd, getProjectRoot, setOriginalCwd } = await import(
      '../../../bootstrap/state.js'
    )
    const { resetSettingsCache } = await import(
      '../../settings/settingsCache.js'
    )
    const origRoot = getProjectRoot()
    const origCwd = getOriginalCwd()
    const projDir = mkdtempSync(join(tmpdir(), 'hook-proj-root-'))
    try {
      mkdirSync(join(projDir, '.claude'), { recursive: true })
      writeFileSync(
        join(projDir, '.claude', 'settings.json'),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'echo proj-hook-312' }],
              },
            ],
          },
        }),
      )
      setOriginalCwd(projDir)
      setProjectRoot(projDir)
      resetSettingsCache()
      resetHooksConfigSnapshot()
      captureHooksConfigSnapshot()

      // Simulate /cd to a completely different directory
      setProjectRoot('/tmp/after-cd-elsewhere')
      const matched = await getMatchingHooks(
        undefined,
        'sess-312',
        'PreToolUse',
        {
          session_id: 'sess-312',
          transcript_path: '/tmp/t.jsonl',
          cwd: '/tmp/after-cd-elsewhere',
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_input: { command: 'ls' },
          tool_use_id: 'tu-312',
        },
      )
      const projMatched = matched.find(
        m =>
          m.hook.type === 'command' && m.hook.command === 'echo proj-hook-312',
      )
      expect(projMatched).toBeDefined()
      expect(projMatched?.ownProjectRoot).toBe(projDir)

      // Direct copyHookMatcherProjectRoot check
      const fromObj = {}
      const toObj = {}
      copyHookMatcherProjectRoot(fromObj, toObj)
      expect(getHookMatcherProjectRoot(toObj)).toBeUndefined()
    } finally {
      setOriginalCwd(origCwd)
      setProjectRoot(origRoot)
      resetSettingsCache()
      resetHooksConfigSnapshot()
      rmSync(projDir, { recursive: true, force: true })
    }
  })

  test('#361: emitHookResponse broadcasts unchecked_tool_call: true on failing PreToolUse hook response', () => {
    setAllHookEventsEnabled(true)
    const events: HookExecutionEvent[] = []
    registerHookEventHandler(e => events.push(e))
    emitHookResponse({
      hookId: 'tu-1:unchecked',
      hookName: 'PreToolUse:Bash',
      hookEvent: 'PreToolUse',
      output: 'hook crashed',
      stdout: '',
      stderr: 'hook crashed',
      exitCode: 1,
      outcome: 'error',
      unchecked_tool_call: true,
    })
    expect(events).toHaveLength(1)
    const ev = events[0]
    expect(ev?.type).toBe('response')
    if (ev?.type === 'response') {
      expect(ev.unchecked_tool_call).toBe(true)
      expect(ev.outcome).toBe('error')
    }
  })

  test('#373: isHookEqual treats async background hooks as distinct from sync hooks', () => {
    expect(
      isHookEqual(
        { type: 'command', command: 'notify.sh', async: true },
        { type: 'command', command: 'notify.sh' },
      ),
    ).toBe(false)
    expect(
      isHookEqual(
        { type: 'command', command: 'notify.sh', async: true },
        { type: 'command', command: 'notify.sh', async: true },
      ),
    ).toBe(true)
  })
})

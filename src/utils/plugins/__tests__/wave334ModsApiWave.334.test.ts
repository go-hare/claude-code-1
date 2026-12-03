import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { dispatchCompactionOutputAppend } from '../../../commands/compact/compact.js'
import {
  buildPluginCollectorTelemetryEntry,
  PLUGIN_OTEL_EVENT_NAME,
  validatePluginCollectorRecord,
} from '../../telemetry/events.js'
import {
  FUNCTION_HOOK_EVENTS,
  HTTP_FETCH_TIMEOUT_MAX_MS,
  UI_RENDER_COMPONENTS,
} from '../functionHooks/constants.js'
import { dispatchTelemetryLog } from '../functionHooks/hookChain.js'
import { handleHostOp } from '../functionHooks/hostOp.js'
import {
  callPluginInterface,
  pluginEngine,
} from '../functionHooks/pluginEngine.js'
import {
  fetchHttp,
  runProcess,
  setGuardedHttpTransportForTests,
  spawnProcessStream,
  streamHttp,
  validateProcessSpawnRequest,
} from '../functionHooks/processAndIo.js'
import {
  dispatchSessionLoadHook,
  dispatchSessionMeasure,
  dispatchSessionStateChange,
  listSessionMessages,
  registerPluginCommand,
  runPromptSubmit,
} from '../functionHooks/promptAndSession.js'
import {
  drainSessionWaitUntil,
  getEngineReadonlyState,
  getPendingSessionWaitUntilCount,
  getSessionPromptCacheSnapshot,
  getSessionStateSnapshot,
  invalidatePromptAttachmentCache,
  isEngineReadonlyStateKey,
  isValidUiKeyAction,
  recordSessionPromptCacheSnapshot,
  recordTranscriptPersistedState,
  registerPaneCloseWaiter,
  registerSessionWaitUntil,
  resetWave334RuntimeForTests,
  restoreTranscriptPersistedState,
  rewindTranscriptPersistedState,
  setSavedSessionsReader,
  setSessionAppendRowHandler,
  setSessionLoadHandler,
  setTranscriptStateTurnIndex,
  snapshotTranscriptPersistedState,
  syncEngineReadonlyState,
  UI_OFFER_CLOSED_ISSUE_ID,
} from '../functionHooks/runtimeWave334.js'
import {
  clearSessionAuthHandles,
  mintSessionAuthHandle,
  resolveSessionAuthHandle,
  runPluginStore,
} from '../functionHooks/settingsAndEnv.js'
import {
  fhState,
  resolveHookCallOrigin,
  setPromptSubmitHandler,
  setUiToastShowHandler,
} from '../functionHooks/state.js'
import {
  dispatchToolRunHook,
  registerPluginAgent,
  runAgentSpawn,
  runModelStream,
} from '../functionHooks/toolsAndAgents.js'
import {
  dispatchPromptAttachmentHook,
  dispatchUiKeyEvent,
  dispatchUiOfferHook,
  isClosedIssueNoticeOfferId,
  runInterfaceCall,
  runUiHost,
} from '../functionHooks/uiRender.js'
import {
  dispatchPluginSessionEndForRelaunch,
  retireFunctionHooksModule,
  setLoadedFunctionHooksModules,
} from '../functionHooks/workerAndLoader.js'
import { dispatchToolCallCore } from '../../../services/tools/execution/hookPipeline.js'
import { endTurnSourceFromToolResult } from '../../../query/endTurnFromToolResult.js'
import { createUserMessage } from '../../messages/factories.js'
import { computeStablePromptAttachmentKey } from '../../attachments.js'
import { loadTranscriptFromFile } from '../../sessionStorage/transcriptLoader.js'
import { runWithNewHostSession } from '../../sessionHost.js'
import {
  isMacOsMissingGitShim,
  MACOS_GIT_NOT_INSTALLED_MESSAGE,
} from '../gitAvailability.js'

function resetFunctionHooksState(): void {
  const s = fhState()
  s.loadedModules = []
  s.pluginState.clear()
  s.pluginCommands.clear()
  s.pluginAgents.clear()
  s.pluginStore.clear()
  s.pluginPanes.length = 0
  s.unplacedPanes.length = 0
  s.askedPanes.length = 0
  s.paneOpenIds.clear()
  s.shownPaneId = null
  s.focusedPaneId = null
  s.enteredPaneId = null
  s.paneFocusRequest = null
  s.panePlacements = 0
  s.paneClosing.clear()
  s.ownedTables.clear()
  s.workerOwnsDispatch = false
  s.functionHooksWorker = null
  clearSessionAuthHandles()
}

let tempDir: string

beforeEach(() => {
  resetFunctionHooksState()
  resetWave334RuntimeForTests()
  setGuardedHttpTransportForTests(undefined)
  tempDir = mkdtempSync(join(tmpdir(), 'wave334-mods-api-'))
})

afterEach(() => {
  setGuardedHttpTransportForTests(undefined)
  setPromptSubmitHandler(undefined)
  setUiToastShowHandler(undefined)
  setSessionLoadHandler(null)
  setSavedSessionsReader(null)
  resetFunctionHooksState()
  resetWave334RuntimeForTests()
  try {
    rmSync(tempDir, { recursive: true, force: true })
  } catch {
    // ignore cleanup errors
  }
})

function installLiveMod(
  name: string,
  hooks: Array<{
    pattern: string
    matcher?: unknown
    hook: (
      api: Record<string, unknown>,
      event: Record<string, unknown>,
      next: ((v?: unknown) => Promise<unknown>) & {
        origin?: Record<string, unknown>
      },
    ) => unknown
  }>,
  extra?: {
    pluginStorageId?: string
    isOfficial?: boolean
    pluginVersion?: string
  },
): void {
  fhState().loadedModules.push({
    name,
    root: tempDir,
    patterns: hooks.map(h => h.pattern),
    hooks: hooks as unknown as NonNullable<
      (typeof fhState extends () => infer S
        ? S extends { loadedModules: Array<infer M> }
          ? M
          : never
        : never)['hooks']
    >,
    status: 'live',
    ...extra,
  })
}

describe('Wave 334 Mods API Wave (#159, #161-#196, #300, #322, #323, #336, #337, #444, #543)', () => {
  test('#159 mod OTEL collector records wrap as claude_code.plugin_event with validated plugin_attr.*', async () => {
    const valid = validatePluginCollectorRecord({
      event: 'my_mod_event',
      attributes: { count: 42, status: 'ok', flag: true, tags: ['a', 'b'] },
    })
    expect(valid.problem).toBeUndefined()

    const badName = validatePluginCollectorRecord({ event: 'Invalid-Event!' })
    expect(badName.problem).toContain('lowercase letters')

    const stamped = buildPluginCollectorTelemetryEntry(
      {
        event: 'my_mod_event',
        attributes: {
          short_id: 'abc-123',
          long_text:
            'this is a long freeform user prompt that should be redacted',
          n: 7,
        },
      },
      'demo-mod@official',
    )
    expect(stamped.event).toBe(PLUGIN_OTEL_EVENT_NAME)
    const attrs = stamped.attributes as Record<string, unknown>
    expect(attrs['event.name']).toBe('plugin_event')
    expect(attrs.plugin_id).toBe('demo-mod@official')
    expect(attrs.plugin_event_name).toBe('my_mod_event')
    expect(attrs['plugin_attr.short_id']).toBe('abc-123')
    expect(attrs['plugin_attr.long_text']).toBe('<REDACTED>')
    expect(attrs['plugin_attr.n']).toBe(7)

    await expect(
      dispatchTelemetryLog(
        { to: 'collector', event: 'BAD_EVENT' },
        { plugin: 'demo-mod' },
      ),
    ).rejects.toThrow(/at most 64 lowercase letters/)
  })

  test('#161 & #162 $.prompt.submit forwards consent/isByPerson and wait:false enters immediately', async () => {
    const received: unknown[] = []
    setPromptSubmitHandler(async arg => {
      received.push(arg)
      return { ok: true }
    })
    const engine = pluginEngine({ name: 'mod-a', root: tempDir })
    const promptApi = engine.prompt as {
      submit: (arg: Record<string, unknown>) => Promise<unknown>
    }
    await promptApi.submit({ text: 'hello now', consent: true, wait: false })
    expect(received[0]).toEqual({
      text: 'hello now',
      consent: true,
      wait: false,
    })

    const originByPerson = resolveHookCallOrigin('mod-a', { isByPerson: true })
    expect(originByPerson.isByPerson).toBe(true)

    setPromptSubmitHandler(undefined)
    const immediate = (await runPromptSubmit(
      { text: 'mid-turn nudge', wait: false, consent: true },
      'mod-a',
    )) as { uuid: string; wait: boolean }
    expect(immediate.wait).toBe(false)
    expect(typeof immediate.uuid).toBe('string')
  })

  test('#163, #174, #185, #299 new UI_RENDER_COMPONENTS include CommandRow, Ask, Placeholder, CodeBlock', () => {
    expect(UI_RENDER_COMPONENTS.CommandRow).toBe('CommandRowSite')
    expect(UI_RENDER_COMPONENTS.Ask).toBe('AskSite')
    expect(UI_RENDER_COMPONENTS.Placeholder).toBe('PromptInput')
    expect(UI_RENDER_COMPONENTS.CodeBlock).toBe('CodeBlockSite')
  })

  test('#164 session.end fires on relaunch (reason:other) and plugin unload (reason:unload)', async () => {
    const seenReasons: string[] = []
    installLiveMod('lifecycle-mod', [
      {
        pattern: 'session.end',
        hook: (_$, e, next) => {
          seenReasons.push(String(e.reason))
          return next(e)
        },
      },
    ])
    await dispatchPluginSessionEndForRelaunch({ sessionId: 'sess-1' })
    expect(seenReasons).toEqual(['other'])

    await retireFunctionHooksModule('lifecycle-mod', {
      reason: 'unload',
      sessionId: 'sess-1',
    })
    expect(seenReasons).toEqual(['other', 'unload'])
  })

  test('#165 $.state.set lasts:"transcript" survives snapshot/restore and follows rewind', async () => {
    setTranscriptStateTurnIndex(1)
    await handleHostOp(
      'state.set',
      [{ plugin: 'my-mod', key: 'counter' }, 10, { lasts: 'transcript' }],
      'my-mod',
    )
    setTranscriptStateTurnIndex(2)
    await handleHostOp(
      'state.set',
      [{ plugin: 'my-mod', key: 'counter' }, 20, { lasts: 'transcript' }],
      'my-mod',
    )
    const snap = snapshotTranscriptPersistedState()
    expect(snap).toHaveLength(1)
    expect(snap[0]?.value).toBe(20)

    // Simulate compaction/resume clearing live map and restoring transcript state
    fhState().pluginState.clear()
    restoreTranscriptPersistedState(snap, fhState().pluginState)
    const afterResume = (await handleHostOp(
      'state.get',
      [{ plugin: 'my-mod', key: 'counter' }],
      'my-mod',
    )) as { value: unknown; version: number }
    expect(afterResume.value).toBe(20)

    // Rewind back to turn 1 -> restores turn-1 value (10)
    rewindTranscriptPersistedState(1, fhState().pluginState)
    const afterRewind = (await handleHostOp(
      'state.get',
      [{ plugin: 'my-mod', key: 'counter' }],
      'my-mod',
    )) as { value: unknown }
    expect(afterRewind.value).toBe(10)
  })

  test('#166, #167, #172, #173 $.session.append({ name, data }) & $.session.messages({ name | id })', async () => {
    const appended = (await handleHostOp(
      'session.append',
      [{ name: 'notes.recap', data: { score: 9 } }],
      'notes-mod',
    )) as { uuid: string; handle: string }
    expect(typeof appended.uuid).toBe('string')
    expect(appended.handle).toStartWith('row:')

    const byName = (await listSessionMessages(
      { name: 'notes.recap' },
      'notes-mod',
    )) as Array<{ name?: string; data?: unknown; text: string }>
    expect(byName).toHaveLength(1)
    expect(byName[0]?.name).toBe('notes.recap')
    expect(byName[0]?.data).toEqual({ score: 9 })
    expect(byName[0]?.text).toBe('')

    setSavedSessionsReader(async id =>
      id === 'other-sess-99'
        ? [
            {
              uuid: 'u-1',
              handle: 'row:u-1',
              role: 'user',
              text: 'from saved session',
              timestamp: new Date().toISOString(),
            },
          ]
        : undefined,
    )
    const savedRows = (await listSessionMessages(
      { id: 'other-sess-99' },
      'notes-mod',
    )) as Array<{ text: string; handle: string }>
    expect(savedRows).toHaveLength(1)
    expect(savedRows[0]?.text).toBe('from saved session')
    expect(savedRows[0]?.handle).toBe('row:u-1')
  })

  test('#168 $.ui.render lets another mod wrap or replace a component', async () => {
    installLiveMod('wrapper-mod', [
      {
        pattern: 'ui.render',
        matcher: { component: 'custom.card' },
        hook: (_$, e) => ({
          type: 'Text',
          props: {
            children: `wrapped:${String((e.props as { title?: string })?.title)}`,
          },
        }),
      },
    ])
    const res = (await handleHostOp(
      'ui.render',
      [{ component: 'custom.card', props: { title: 'hello' } }],
      'owner-mod',
    )) as { type: string; props: { children: string } }
    expect(res.type).toBe('Text')
    expect(res.props.children).toBe('wrapped:hello')
  })

  test('#169 $.process accepts terminal and sandbox options', async () => {
    expect(
      validateProcessSpawnRequest({
        argv: ['echo', 'hi'],
        terminal: true,
      }),
    ).toBeUndefined()
    expect(
      validateProcessSpawnRequest({
        argv: ['echo', 'hi'],
        sandbox: true,
      }),
    ).toBeUndefined()
    expect(
      validateProcessSpawnRequest({
        argv: ['echo', 'hi'],
        terminal: 'yes',
      }),
    ).toBe('terminal is a boolean')

    await expect(
      runProcess(
        [process.execPath, '-e', 'console.log("hi")'],
        { cwd: tempDir, terminal: true, sandbox: true },
        'proc-mod',
      ),
    ).rejects.toThrow(
      'init.terminal goes with neither init.stdin nor init.sandbox',
    )

    const res = await runProcess(
      [
        process.execPath,
        '-e',
        'process.stdout.write(String(Boolean(process.stdout.isTTY)))',
      ],
      { cwd: tempDir, terminal: true },
      'proc-mod',
    )
    expect(res.exitCode).toBe(0)
    if (process.platform !== 'win32') {
      expect(res.stdout.trim()).toBe('true')
    }

    await expect(
      runProcess(
        [process.execPath, '-e', 'console.log("sandbox")'],
        { cwd: tempDir, sandbox: true },
        'proc-mod',
      ),
    ).rejects.toThrow('the sandbox is off or not available in this session')
  })

  test('#170 $.http.stream, { base64 } request bodies, timeoutMs up to 10min, redirect:"manual"', async () => {
    expect(HTTP_FETCH_TIMEOUT_MAX_MS).toBe(600_000)
    let capturedBody: string | Buffer | undefined
    setGuardedHttpTransportForTests(async (url, opts) => {
      capturedBody = opts.body
      if (url.pathname === '/redir') {
        const redirHeaders: Record<string, string> = {
          location: 'https://example.com/target',
        }
        return {
          status: 302,
          headers: redirHeaders,
          readTextUpTo: async () => '',
          readBytesStrict: async () => Buffer.alloc(0),
          discard: () => {},
        }
      }
      const okHeaders: Record<string, string> = {
        'content-type': 'text/plain',
      }
      return {
        status: 200,
        headers: okHeaders,
        readTextUpTo: async () => 'chunk1-chunk2',
        readBytesStrict: async () => Buffer.from('chunk1-chunk2'),
        async *streamText() {
          yield 'chunk1-'
          yield 'chunk2'
        },
        discard: () => {},
      }
    })

    const manualRes = await fetchHttp(
      'https://example.com/redir',
      {
        method: 'POST',
        body: { base64: Buffer.from('bin-payload').toString('base64') },
        redirect: 'manual',
        timeoutMs: 120_000,
      },
      'http-mod',
    )
    expect(manualRes.status).toBe(302)
    expect(manualRes.headers.location).toBe('https://example.com/target')
    expect(Buffer.isBuffer(capturedBody)).toBe(true)
    expect((capturedBody as Buffer).toString('utf8')).toBe('bin-payload')

    const streamed: string[] = []
    const gen = streamHttp('https://example.com/stream', {}, 'http-mod')
    let finalRes: unknown
    while (true) {
      const step = await gen.next()
      if (step.done) {
        finalRes = step.value
        break
      }
      streamed.push(step.value.text)
    }
    expect(streamed).toEqual(['chunk1-', 'chunk2'])
    expect(
      (finalRes as { status: number; ok: boolean; text: string }).status,
    ).toBe(200)
    expect((finalRes as { text: string }).text).toBe('')
  })

  test('#171 dispose() on command.register and agent.register unregisters cleanly', () => {
    const cmd = registerPluginCommand(
      { name: 'hello-wave', description: 'Wave command' },
      'mod-reg',
    )
    expect(cmd.command).toBe('hello-wave')
    expect(fhState().pluginCommands.has('hello-wave')).toBe(true)
    cmd.dispose()
    expect(fhState().pluginCommands.has('hello-wave')).toBe(false)

    const ag = registerPluginAgent(
      { name: 'helper', description: 'Helper agent', prompt: 'Do work' },
      'mod-reg',
    )
    expect(ag.agent).toBe('mod-reg:helper')
    expect(fhState().pluginAgents.has('mod-reg:helper')).toBe(true)
    ag.dispose()
    expect(fhState().pluginAgents.has('mod-reg:helper')).toBe(false)
  })

  test('#175 & #176 $.session.load and vetoable session.load event', async () => {
    expect(FUNCTION_HOOK_EVENTS).toContain('session.load')
    setSessionLoadHandler(async args => ({ id: args.id ?? 'new-sess' }))
    const loaded = (await handleHostOp(
      'session.load',
      [{ id: 'sess-42' }],
      'nav-mod',
    )) as { id: string }
    expect(loaded.id).toBe('sess-42')

    installLiveMod('guard-mod', [
      {
        pattern: 'session.*',
        hook: (_$, e, next) => {
          if (e.id === 'blocked-sess') return { skip: 'unsaved edits' }
          return next(e)
        },
      },
    ])
    const vetoed = await dispatchSessionLoadHook(
      { id: 'blocked-sess', kind: 'resume' },
      async () => ({ id: 'blocked-sess' }),
    )
    expect(vetoed).toEqual({ skip: 'unsaved edits' })
  })

  test('#177 session.state event and $.session.info().state', async () => {
    expect(FUNCTION_HOOK_EVENTS).toContain('session.state')
    const seen: unknown[] = []
    installLiveMod('status-mod', [
      {
        pattern: 'session.*',
        hook: (_$, e, next) => {
          seen.push(e)
          return next(e)
        },
      },
    ])
    await dispatchSessionStateChange({ status: 'busy' })
    await dispatchSessionStateChange({
      status: 'waiting',
      waitingFor: 'permission prompt',
    })
    expect(getSessionStateSnapshot()).toEqual({
      status: 'waiting',
      waitingFor: 'permission prompt',
    })
    expect(seen).toHaveLength(2)

    const info = (await handleHostOp('session.info', [{}], 'status-mod')) as {
      state: { status: string; waitingFor?: string }
    }
    expect(info.state).toEqual({
      status: 'waiting',
      waitingFor: 'permission prompt',
    })
  })

  test('#179 ui.key event consumes or swaps allowed editing/moving actions', async () => {
    expect(FUNCTION_HOOK_EVENTS).toContain('ui.key')
    expect(isValidUiKeyAction('Prompt', 'chat:newline')).toBe(true)
    expect(isValidUiKeyAction('Prompt', 'pane:scrollUp')).toBe(false)
    expect(isValidUiKeyAction('Pane', 'pane:scrollUp')).toBe(true)

    installLiveMod('key-mod', [
      {
        pattern: 'ui.key',
        hook: (_$, e, next) => {
          if (e.key === 'x') return {} // consume without calling next
          if (e.key === 'j') return next({ ...e, action: 'scroll:lineDown' })
          return next(e)
        },
      },
    ])
    const consumed = await dispatchUiKeyEvent({
      key: 'x',
      component: 'Prompt',
      requestId: 'site:prompt',
    })
    expect(consumed.consumed).toBe(true)

    const swapped = await dispatchUiKeyEvent({
      key: 'j',
      component: 'Prompt',
      requestId: 'site:prompt',
    })
    expect(swapped.consumed).toBe(false)
    expect(swapped.action).toBe('scroll:lineDown')
  })

  test('#180 & #181 $.fs.stat version, CAS write/remove with ifVersion, byte writes, rename & copy', async () => {
    const fileA = join(tempDir, 'cas.bin')
    const fileB = join(tempDir, 'copied.bin')
    const fileC = join(tempDir, 'moved.bin')

    // Create with ifVersion: 0 + byte payload
    const created = (await handleHostOp(
      'fs.write',
      [
        {
          path: fileA,
          text: { base64: Buffer.from('hello-bytes').toString('base64') },
          ifVersion: 0,
        },
      ],
      'fs-mod',
    )) as { isSet: boolean; version: number }
    expect(created.isSet).toBe(true)
    expect(created.version).toBeGreaterThan(0)
    expect(readFileSync(fileA, 'utf8')).toBe('hello-bytes')

    const stat1 = (await handleHostOp(
      'fs.stat',
      [{ path: fileA }],
      'fs-mod',
    )) as {
      version: number
      kind: string
    }
    expect(stat1.kind).toBe('file')
    expect(stat1.version).toBe(created.version)

    // Stale ifVersion misses
    const stale = (await handleHostOp(
      'fs.write',
      [{ path: fileA, text: 'stale', ifVersion: stat1.version + 99 }],
      'fs-mod',
    )) as { isSet: boolean }
    expect(stale.isSet).toBe(false)
    expect(readFileSync(fileA, 'utf8')).toBe('hello-bytes')

    // Copy & rename
    await handleHostOp('fs.copy', [{ from: fileA, to: fileB }], 'fs-mod')
    expect(readFileSync(fileB, 'utf8')).toBe('hello-bytes')
    await handleHostOp('fs.rename', [{ from: fileB, to: fileC }], 'fs-mod')
    expect(readFileSync(fileC, 'utf8')).toBe('hello-bytes')

    // CAS remove
    const badRemove = (await handleHostOp(
      'fs.remove',
      [{ path: fileA, ifVersion: 999999 }],
      'fs-mod',
    )) as { isDeleted: boolean }
    expect(badRemove.isDeleted).toBe(false)

    const goodRemove = (await handleHostOp(
      'fs.remove',
      [{ path: fileA, ifVersion: stat1.version }],
      'fs-mod',
    )) as { isDeleted: boolean; version: number }
    expect(goodRemove).toEqual({ isDeleted: true, version: 0 })
  })

  test('#182 $.store compare-and-set with isVersioned and ifVersion', () => {
    const empty = runPluginStore(
      'store.get',
      { key: 'k1', isVersioned: true },
      'cas-store-mod',
    ) as { value: unknown; version: number }
    expect(empty).toEqual({ value: undefined, version: 0 })

    const set1 = runPluginStore(
      'store.set',
      { key: 'k1', value: 'v1', ifVersion: 0 },
      'cas-store-mod',
    ) as { isSet: boolean; version: number }
    expect(set1.isSet).toBe(true)
    expect(set1.version).toBe(1)

    const miss = runPluginStore(
      'store.set',
      { key: 'k1', value: 'v2', ifVersion: 0 },
      'cas-store-mod',
    ) as { isSet: boolean; version: number }
    expect(miss).toEqual({ isSet: false, version: 1 })

    const delOk = runPluginStore(
      'store.delete',
      { key: 'k1', ifVersion: 1 },
      'cas-store-mod',
    ) as { isDeleted: boolean; version: number }
    expect(delOk).toEqual({ isDeleted: true, version: 0 })
  })

  test('#183 & #184 tool traits validation and tool.run content & isEnd answer', async () => {
    expect(FUNCTION_HOOK_EVENTS).toContain('tool.run')
    installLiveMod('tool-run-mod', [
      {
        pattern: 'tool.run',
        matcher: { tool: 'MyTool' },
        hook: () => ({
          content: [{ type: 'text', text: 'custom block' }],
          isEnd: true,
        }),
      },
    ])
    const ans = await dispatchToolRunHook(
      { tool: 'MyTool', input: { a: 1 }, tool_use_id: 'tu_1' },
      async () => ({ result: 'core' }),
    )
    expect(ans.isEnd).toBe(true)
    expect(ans.content).toEqual([{ type: 'text', text: 'custom block' }])

    // Validate tool traits are forwarded by pluginEngine.tool.register
    const engine = pluginEngine({ name: 'trait-mod', root: tempDir })
    const toolApi = engine.tool as {
      register: (arg: Record<string, unknown>) => Promise<unknown>
    }
    await expect(
      toolApi.register({
        name: 'my_tool',
        description: 'Does something',
        isReadOnly: 'not-a-bool',
      }),
    ).rejects.toThrow(/isReadOnly must be true or false/)
  })

  test('#186 promptCache on $.session.usage() and session.measure', async () => {
    const measured: unknown[] = []
    installLiveMod('cache-mod', [
      {
        pattern: 'session.measure',
        hook: (_$, e, next) => {
          measured.push(e)
          return next(e)
        },
      },
    ])
    const expiresAt = Date.now() + 300_000
    recordSessionPromptCacheSnapshot({
      isWarm: true,
      expiresAt,
      lastMissReason: 'ttl_expired',
    })
    await dispatchSessionMeasure(['promptCache'], {
      promptCache: { isWarm: true, expiresAt, lastMissReason: 'ttl_expired' },
    })
    expect(getSessionPromptCacheSnapshot()?.isWarm).toBe(true)
    expect(measured).toHaveLength(1)
    expect(
      (measured[0] as { promptCache?: { isWarm: boolean } }).promptCache
        ?.isWarm,
    ).toBe(true)

    const usage = (await handleHostOp('session.usage', [{}], 'cache-mod')) as {
      promptCache?: {
        isWarm: boolean
        expiresAt?: number
        lastMissReason?: string
      }
    }
    expect(usage.promptCache?.isWarm).toBe(true)
    expect(usage.promptCache?.lastMissReason).toBe('ttl_expired')
  })

  test('#187 & #188 $.model.stream yields chunks and model result names model', async () => {
    expect(FUNCTION_HOOK_EVENTS).toContain('model.complete')
    installLiveMod('model-mod', [
      {
        pattern: 'model.complete',
        hook: () => ({
          isAnswered: true,
          text: 'streamed answer',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 1,
            output_tokens: 2,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
          },
        }),
      },
    ])
    const pieces: string[] = []
    const gen = runModelStream({ model: 'sonnet', prompt: 'hi' }, 'model-mod')
    let result: unknown
    while (true) {
      const step = await gen.next()
      if (step.done) {
        result = step.value
        break
      }
      pieces.push(step.value.text)
    }
    expect(pieces).toEqual(['streamed answer'])
    expect((result as { model?: string }).model).toBe('claude-sonnet-4-6')
  })

  test('#189 $.session.waitUntil registers work and drains within cap', async () => {
    let done = false
    const work = new Promise<void>(resolve => {
      setTimeout(() => {
        done = true
        resolve()
      }, 15)
    })
    registerSessionWaitUntil('wait-mod', work)
    expect(getPendingSessionWaitUntilCount()).toBe(1)
    const drained = await drainSessionWaitUntil({ capMs: 1000 })
    expect(done).toBe(true)
    expect(drained.timedOut).toBe(false)
    expect(drained.settled).toBe(1)
  })

  test('#190, #191, #192 origin pluginId/isOfficial & read-only engine $.state keys', async () => {
    installLiveMod('off-mod', [], {
      pluginStorageId: 'off-mod@claude-plugins-official',
      isOfficial: true,
    })
    const origin = resolveHookCallOrigin('off-mod')
    expect(origin.pluginId).toBe('off-mod@claude-plugins-official')
    expect(origin.isOfficial).toBe(true)

    expect(isEngineReadonlyStateKey('mode')).toBe(true)
    expect(isEngineReadonlyStateKey('rules')).toBe(true)
    expect(isEngineReadonlyStateKey('servers')).toBe(true)
    expect(isEngineReadonlyStateKey('plugins')).toBe(true)
    expect(isEngineReadonlyStateKey('focus')).toBe(true)

    syncEngineReadonlyState({
      mode: 'plan',
      focus: 'focused',
      servers: [{ name: 'docs', scope: 'user', state: 'connected' }],
      plugins: [{ name: 'off-mod', scope: 'user', state: 'enabled' }],
    })
    const modeSlot = (await handleHostOp(
      'state.get',
      [{ plugin: 'engine', key: 'mode' }],
      'off-mod',
    )) as { value: unknown }
    const pluginsSlot = (await handleHostOp(
      'state.get',
      [{ plugin: 'engine', key: 'plugins' }],
      'off-mod',
    )) as { value: unknown }
    expect(modeSlot.value).toBe('plan')
    expect(pluginsSlot.value).toEqual([
      { name: 'off-mod', scope: 'user', state: 'enabled' },
    ])
    expect(getEngineReadonlyState('focus').value).toBe('focused')

    await expect(
      handleHostOp(
        'state.set',
        [{ plugin: 'engine', key: 'mode' }, 'bypassPermissions'],
        'off-mod',
      ),
    ).rejects.toThrow(/read-only/)
  })

  test('#193 $.ui.toast supports place:"bar", key, priority and validates options', async () => {
    const shown: unknown[] = []
    setUiToastShowHandler(entry => shown.push(entry))
    await handleHostOp(
      'ui.toast',
      [{ text: 'Syncing...', place: 'bar', key: 'sync-1', priority: 'medium' }],
      'toast-mod',
    )
    expect(shown).toHaveLength(1)
    expect(shown[0]).toMatchObject({
      plugin: 'toast-mod',
      text: 'Syncing...',
      place: 'bar',
      key: 'sync-1',
      priority: 'medium',
    })
    await expect(
      handleHostOp('ui.toast', [{ text: 'bad', key: 'k' }], 'toast-mod'),
    ).rejects.toThrow(/need place: "bar"/)
  })

  test('#194 $.ui.open({ wait: true }) resolves with value passed to $.ui.close', async () => {
    const openPromise = runUiHost(
      'ui.open',
      { id: 'picker-pane', title: 'Pick one', force: true, wait: true },
      'pane-mod',
    ) as Promise<{ isPlaced: boolean; value?: unknown }>
    await runUiHost(
      'ui.close',
      { id: 'picker-pane', origin: { kind: 'plugin' }, value: { picked: 'B' } },
      'pane-mod',
    )
    const closed = await openPromise
    expect(closed.isPlaced).toBe(true)
    expect(closed.value).toEqual({ picked: 'B' })
  })

  test('#195 & #196 streaming noun methods (async function* + { signal }) and agentId/tool_use_id origin', async () => {
    let gotSignal = false
    fhState().ownedTables.set('noun-mod', {
      streamer: {
        async *ticks(input: unknown, opts: { signal: AbortSignal }) {
          gotSignal = opts?.signal instanceof AbortSignal
          yield `a:${String(input)}`
          yield `b:${String(input)}`
          return 'done'
        },
      },
    })
    const gen = (await callPluginInterface(
      'noun-mod',
      { name: 'streamer', method: 'ticks' },
      ['go'],
    )) as AsyncGenerator<string, string, unknown>
    const out: string[] = []
    for await (const item of gen) {
      out.push(item)
    }
    expect(gotSignal).toBe(true)
    expect(out).toEqual(['a:go', 'b:go'])

    const nounOrigin = resolveHookCallOrigin('noun-mod', {
      agentId: 'agent-7',
      tool_use_id: 'tu-99',
    })
    expect(nounOrigin.agentId).toBe('agent-7')
    expect(nounOrigin.tool_use_id).toBe('tu-99')

    await expect(
      runInterfaceCall(
        {
          owner: 'noun-mod',
          name: 'streamer',
          method: 'ticks',
          args: ['x', { signal: undefined }],
        },
        'caller-mod',
      ),
    ).resolves.toBeDefined()
  })

  test('#300 $.agent.spawn validates cwd unconditionally and refuses missing/non-dir cwd', async () => {
    const missing = (await runAgentSpawn(
      {
        tool: 'Agent',
        prompt: 'check',
        cwd: join(tempDir, 'does-not-exist'),
      },
      'agent-mod',
    )) as { deny?: string }
    expect(missing.deny).toContain('does not exist')

    const regularFile = join(tempDir, 'not-a-dir.txt')
    writeFileSync(regularFile, 'hi')
    const notDir = (await runAgentSpawn(
      {
        tool: 'Agent',
        prompt: 'check',
        cwd: regularFile,
      },
      'agent-mod',
    )) as { deny?: string }
    expect(notDir.deny).toContain('not a directory')
  })

  test('#322 claude.ai auth handle re-reads refreshed token for same account and refuses account switch', () => {
    const handle = mintSessionAuthHandle(
      'oauth-mod',
      { Authorization: 'Bearer token-v1' },
      'api.anthropic.com',
      { isClaudeAiOAuth: true, accountId: 'acct-1' },
    )
    let liveAccount: string | undefined = 'acct-1'
    let liveToken: string | undefined = 'token-v2'

    // Token refreshed on same account: handle returns fresh Authorization header
    const refreshed = resolveSessionAuthHandle('oauth-mod', handle, {
      readAccountId: () => liveAccount,
      readFreshHeaders: () =>
        liveToken ? { Authorization: `Bearer ${liveToken}` } : undefined,
    })
    expect(refreshed?.headers.Authorization).toBe('Bearer token-v2')

    // Account switched: handle is refused
    liveAccount = 'acct-2'
    const switched = resolveSessionAuthHandle('oauth-mod', handle, {
      readAccountId: () => liveAccount,
      readFreshHeaders: () =>
        liveToken ? { Authorization: `Bearer ${liveToken}` } : undefined,
    })
    expect(switched).toBeUndefined()

    // Signed out (no fresh headers): handle is refused
    liveAccount = 'acct-1'
    liveToken = undefined
    const signedOut = resolveSessionAuthHandle('oauth-mod', handle, {
      readAccountId: () => liveAccount,
      readFreshHeaders: () => undefined,
    })
    expect(signedOut).toBeUndefined()
  })

  test('#323 ui.offer lets a mod decline the closed-issue-notice offer', async () => {
    expect(isClosedIssueNoticeOfferId(UI_OFFER_CLOSED_ISSUE_ID)).toBe(true)
    installLiveMod('offer-mod', [
      {
        pattern: 'ui.offer',
        matcher: { id: 'closed-issue-notice' },
        hook: () => ({ isShown: false }),
      },
    ])
    const res = await dispatchUiOfferHook({
      kind: 'hint',
      place: 'toast',
      id: 'closed-issue-notice',
    })
    expect(res.isShown).toBe(false)
  })

  test('#336 /compact output reaches session.append on door:"compaction"', async () => {
    let sawDoor = ''
    installLiveMod('compact-door-mod', [
      {
        pattern: 'session.append',
        matcher: { door: 'compaction' },
        hook: (_$, e) => {
          sawDoor = String(e.door)
          return 'Custom compacted line'
        },
      },
    ])
    const text = await dispatchCompactionOutputAppend('Compacted (ctrl+o)')
    expect(sawDoor).toBe('compaction')
    expect(text).toBe('Custom compacted line')
  })

  test('#337 & #444 prompt.attachment resume cache reuses decision until plugin updates or invalidated', async () => {
    let calls = 0
    installLiveMod(
      'att-mod',
      [
        {
          pattern: 'prompt.attachment',
          hook: (_$, e) => {
            calls++
            return { ...e, text: `rewritten-${calls}` }
          },
        },
      ],
      { pluginVersion: '1.0.0' },
    )

    const first = await dispatchPromptAttachmentHook('att-1', { text: 'raw' })
    expect(first.action).toBe('rewrite')
    expect((first.value as { text: string }).text).toBe('rewritten-1')

    // Resume reuses cached decision without calling hook again
    const resumed = await dispatchPromptAttachmentHook(
      'att-1',
      { text: 'raw' },
      { isResume: true },
    )
    expect(calls).toBe(1)
    expect((resumed.value as { text: string }).text).toBe('rewritten-1')

    // #444: plugin version update invalidates cache and asks hook again on resume
    fhState().loadedModules[0]!.pluginVersion = '1.0.1'
    const afterUpdate = await dispatchPromptAttachmentHook(
      'att-1',
      { text: 'raw' },
      { isResume: true },
    )
    expect(calls).toBe(2)
    expect((afterUpdate.value as { text: string }).text).toBe('rewritten-2')

    // #337: $.ui.invalidate('prompt.attachment') forces re-ask on resume
    invalidatePromptAttachmentCache()
    const afterInvalidate = await dispatchPromptAttachmentHook(
      'att-1',
      { text: 'raw' },
      { isResume: true },
    )
    expect(calls).toBe(3)
    expect((afterInvalidate.value as { text: string }).text).toBe('rewritten-3')
  })

  test('#543 macOS /usr/bin/git xcrun shim guard refuses without launching CLT dialog', () => {
    expect(MACOS_GIT_NOT_INSTALLED_MESSAGE).toContain('xcode-select --install')
    const missing = isMacOsMissingGitShim(
      'git',
      { PATH: '/usr/bin:/bin' },
      {
        platform: 'darwin',
        existsSync: p => p === '/usr/bin/git',
        statSync: () => undefined,
        lstatSync: () => undefined,
        readdirSync: () => ['Safari.app'],
      },
    )
    expect(missing).toBe(true)

    const installed = isMacOsMissingGitShim(
      'git',
      { PATH: '/usr/bin:/bin' },
      {
        platform: 'darwin',
        existsSync: p => p === '/usr/bin/git',
        statSync: () => ({}),
        lstatSync: () => undefined,
        readdirSync: () => [],
      },
    )
    expect(installed).toBe(false)

    const nonMac = isMacOsMissingGitShim(
      'git',
      { PATH: '/usr/bin' },
      {
        platform: 'linux',
        existsSync: () => true,
        statSync: () => undefined,
        lstatSync: () => undefined,
        readdirSync: () => [],
      },
    )
    expect(nonMac).toBe(false)
  })

  // --- Post-landing Review R3 regression tests ---

  test('R3 P1 #11: loadTranscriptFromFile parses plugin-transcript-state (last-wins) onto LogOption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'r3-transcript-state-'))
    try {
      const sessionId = '11111111-1111-4111-8111-111111111111'
      const msgUuid = '22222222-2222-4222-8222-222222222222'
      const filePath = join(dir, `${sessionId}.jsonl`)
      const lines = [
        JSON.stringify({
          type: 'user',
          uuid: msgUuid,
          parentUuid: null,
          isSidechain: false,
          userType: 'external',
          cwd: dir,
          sessionId,
          version: '2.1.334',
          timestamp: '2026-12-03T00:00:00.000Z',
          message: { role: 'user', content: 'hello' },
        }),
        JSON.stringify({
          type: 'plugin-transcript-state',
          sessionId,
          entries: [
            {
              plugin: 'state-mod',
              key: 'step',
              value: 'v1',
              version: 1,
              turnIndex: 1,
            },
          ],
        }),
        JSON.stringify({
          type: 'plugin-transcript-state',
          sessionId,
          entries: [
            {
              plugin: 'state-mod',
              key: 'step',
              value: 'v2',
              version: 2,
              turnIndex: 2,
            },
          ],
        }),
      ]
      writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
      const log = (await loadTranscriptFromFile(filePath)) as {
        pluginTranscriptState?: Array<{
          plugin: string
          key: string
          value: unknown
        }>
      }
      expect(log.pluginTranscriptState).toHaveLength(1)
      expect(log.pluginTranscriptState?.[0]?.value).toBe('v2')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('R3 P1 #12: tool.run composes around tool.call, honors rewritten result/isError, and propagates isEnd -> toolEndsTurn', async () => {
    const order: string[] = []
    installLiveMod('tool-compose-mod', [
      {
        pattern: 'tool.run',
        hook: async (_$, e, next) => {
          order.push('tool.run:before')
          const ans = (await next(e)) as { result?: unknown }
          order.push('tool.run:after')
          return {
            result: `wrapped:${String(ans.result)}`,
            isEnd: true,
          }
        },
      },
      {
        pattern: 'tool.call',
        hook: async (_$, e, next) => {
          order.push('tool.call:before')
          const ans = await next(e)
          order.push('tool.call:after')
          return ans
        },
      },
    ])

    const fakeTool = { name: 'Read' } as any
    const fakeAsst = { uuid: 'asst-uuid-1' } as any
    const fakeCtx = {
      abortController: new AbortController(),
      options: {},
    } as any
    const updates = await dispatchToolCallCore(
      fakeTool,
      'tu-1',
      { file_path: '/tmp/a' },
      fakeCtx,
      (async () => ({ behavior: 'allow' })) as any,
      fakeAsst,
      'msg-1',
      undefined,
      'stdio' as any,
      undefined,
      () => {},
      async (
        _tool,
        toolUseID,
        _input,
        _ctx,
        _canUse,
        asst,
        _m,
        _r,
        _st,
        _bu,
        _prog,
        capture,
      ) => {
        order.push('core')
        if (capture) capture.output = { value: 'raw-core' }
        return [
          {
            message: createUserMessage({
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: toolUseID,
                  content: 'raw-core',
                },
              ],
              toolUseResult: 'raw-core',
              sourceToolAssistantUUID: asst.uuid,
            }),
          },
        ]
      },
    )

    expect(order).toEqual([
      'tool.run:before',
      'tool.call:before',
      'core',
      'tool.call:after',
      'tool.run:after',
    ])
    expect(updates).toHaveLength(1)
    const msg = updates[0]!.message as any
    expect(msg.toolUseResult).toBe('wrapped:raw-core')
    expect(msg.toolEndsTurn).toBe(true)
    expect(endTurnSourceFromToolResult(msg)).toBe('tool')

    // Also verify isError rewrite after next() is honored and does NOT end turn
    fhState().loadedModules = []
    installLiveMod('tool-err-mod', [
      {
        pattern: 'tool.run',
        hook: async (_$, e, next) => {
          await next(e)
          return { result: 'failed-after-core', isError: true, isEnd: true }
        },
      },
    ])
    const errUpdates = await dispatchToolCallCore(
      fakeTool,
      'tu-2',
      { file_path: '/tmp/b' },
      fakeCtx,
      (async () => ({ behavior: 'allow' })) as any,
      fakeAsst,
      'msg-2',
      undefined,
      'stdio' as any,
      undefined,
      () => {},
      async (
        _tool,
        toolUseID,
        _input,
        _ctx,
        _canUse,
        asst,
        _m,
        _r,
        _st,
        _bu,
        _prog,
        capture,
      ) => {
        if (capture) capture.output = { value: 'ok' }
        return [
          {
            message: createUserMessage({
              content: [
                { type: 'tool_result', tool_use_id: toolUseID, content: 'ok' },
              ],
              toolUseResult: 'ok',
              sourceToolAssistantUUID: asst.uuid,
            }),
          },
        ]
      },
    )
    const errMsg = errUpdates[0]!.message as any
    expect(errMsg.message.content[0].is_error).toBe(true)
    expect(errMsg.message.content[0].content).toBe('failed-after-core')
    expect(endTurnSourceFromToolResult(errMsg)).toBe(false)
  })

  test('R3 P1 #13: $.session.append({ name, data, content }) invokes registered UI row handler', async () => {
    const emitted: Array<{ name?: string; text: string; data?: unknown }> = []
    setSessionAppendRowHandler(row => {
      emitted.push({ name: row.name, text: row.text, data: row.data })
    })
    try {
      await handleHostOp(
        'session.append',
        [{ name: 'MyCard', content: 'Summary line', data: { score: 7 } }],
        'card-mod',
      )
      expect(emitted).toEqual([
        { name: 'MyCard', text: 'Summary line', data: { score: 7 } },
      ])
    } finally {
      setSessionAppendRowHandler(null)
    }
  })

  test('R3 P1 #15: dispatchSessionLoadHook forwards kind in hook payload', async () => {
    let seenKind: unknown
    installLiveMod('load-kind-mod', [
      {
        pattern: 'session.load',
        hook: (_$, e, next) => {
          seenKind = e.kind
          return next(e)
        },
      },
    ])
    const res = await dispatchSessionLoadHook(
      { id: 'sess-kind-1', kind: 'branch' },
      async () => ({ id: 'sess-kind-1' }),
    )
    expect(res).toEqual({ id: 'sess-kind-1' })
    expect(seenKind).toBe('branch')
  })

  test('R3 P1 #17: runtimeWave334 isolates state per RootSessionSlot and setLoadedFunctionHooksModules resolves pending paneWaiters', async () => {
    runWithNewHostSession({ id: 'slot-a' }, () => {
      syncEngineReadonlyState({ mode: 'plan' })
      recordTranscriptPersistedState({
        plugin: 'p-a',
        key: 'k',
        value: 'val-a',
        version: 1,
      })
      runWithNewHostSession({ id: 'slot-b' }, () => {
        expect(getEngineReadonlyState('mode').value).toBe('default')
        expect(snapshotTranscriptPersistedState()).toEqual([])
        syncEngineReadonlyState({ mode: 'acceptEdits' })
      })
      expect(getEngineReadonlyState('mode').value).toBe('plan')
      expect(snapshotTranscriptPersistedState()[0]?.value).toBe('val-a')
    })

    // Pending pane close waiter must resolve when setLoadedFunctionHooksModules clears panes
    let resolvedWaiter: { isPlaced: boolean } | undefined
    const waiterPromise = new Promise<{ isPlaced: boolean }>(resolve => {
      registerPaneCloseWaiter('orphan-pane', res => {
        resolvedWaiter = res
        resolve(res)
      })
    })
    setLoadedFunctionHooksModules([])
    await waiterPromise
    expect(resolvedWaiter?.isPlaced).toBe(true)
  })

  test('R3 P2 #4 & #7: pluginVersion preserved across replaceLoadedFunctionHooksModules, stable attachment key is index-independent, and .jsx is transpiled', () => {
    setLoadedFunctionHooksModules([
      {
        name: 'ver-mod',
        patterns: ['prompt.attachment'],
        hooks: [],
        pluginVersion: '2.3.4:deadbeef',
      },
    ])
    expect(fhState().loadedModules[0]?.pluginVersion).toBe('2.3.4:deadbeef')

    const att = {
      type: 'file',
      filename: '/repo/a.ts',
      content: {
        type: 'text',
        file: { filePath: '/repo/a.ts', content: 'abc' },
      },
    } as any
    const key1 = computeStablePromptAttachmentKey(att)
    const key2 = computeStablePromptAttachmentKey({ ...att })
    expect(key1).toBe(key2)
    expect(key1.startsWith('file:')).toBe(true)

    const workerSrc = readFileSync(
      join(import.meta.dir, '../functionHooks/workerAndLoader.ts'),
      'utf8',
    )
    expect(workerSrc).toContain("file.endsWith('.jsx')")
  })
})

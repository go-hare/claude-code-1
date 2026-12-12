import { describe, expect, test } from 'bun:test'
import { randomUUID, type UUID } from 'node:crypto'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  getFlagSettingsInline,
  getMainLoopModelOverride,
  setMainLoopModelOverride,
} from 'src/bootstrap/state.js'
import { HeadlessControlPlane } from 'src/cli/headless/HeadlessControlPlane.js'
import {
  createHeadlessForkSession,
  handleMcpAndWorkspaceControlRequest,
  resolveForkApiBaseUrl,
  sliceMessagesForFork,
} from 'src/cli/print/mcpAndWorkspaceControlHandlers.js'
import type { HeadlessStreamingContext } from 'src/cli/print/streamingTypes.js'
import { dispatchPrintControlExtra } from 'src/cli/printControlExtras.js'
import type { SDKControlRequest } from 'src/entrypoints/sdk/controlTypes.js'
import { QueryEngine } from 'src/QueryEngine.js'
import type { QueryParams } from 'src/query.js'
import { getDefaultAppState } from 'src/state/AppStateStore.js'
import type { Message } from 'src/types/message.js'
import { _setGlobalConfigCacheForTesting } from 'src/utils/config/hostState.js'
import { enableConfigs, saveGlobalConfig } from 'src/utils/config/storage.js'
import {
  acceptTrustForDirectory,
  projectTrustConfigKey,
} from 'src/utils/directoryTrust.js'
import { getGlobalClaudeFile } from 'src/utils/env.js'
import { createFileStateCacheWithSizeLimit } from 'src/utils/fileStateCache.js'
import { classifyInterruptAbortSignal } from 'src/utils/hooks/interruptReason.js'
import { runWithSession } from 'src/utils/sessionHost.js'
import { runWithNewHostSession } from 'src/utils/sessionRoot.js'
import { settingsChangeDetector } from 'src/utils/settings/changeDetector.js'

if (typeof (globalThis as Record<string, unknown>).MACRO === 'undefined') {
  ;(globalThis as Record<string, unknown>).MACRO = {
    VERSION: '2.1.337',
    BUILD_TIME: '2026-01-01T00:00:00Z',
    FEEDBACK_CHANNEL: '',
    ISSUES_EXPLAINER: '',
    PACKAGE_URL: '',
    README_URL: '',
    VERSION_CHANGELOG: '',
  }
}

function makeUserMsg(uuid: string, text: string): Message {
  return {
    type: 'user',
    uuid: uuid as UUID,
    message: {
      role: 'user',
      content: text,
    },
  } as Message
}

function makeAssistantMsg(uuid: string, text: string): Message {
  return {
    type: 'assistant',
    uuid: uuid as UUID,
    requestId: `req-${uuid}`,
    message: {
      id: `msg-${uuid}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  } as unknown as Message
}

function makeToolUseAssistantMsg(
  uuid: string,
  toolUseId: string,
  toolName = 'Bash',
): Message {
  return {
    type: 'assistant',
    uuid: uuid as UUID,
    requestId: `req-${uuid}`,
    message: {
      id: `msg-${uuid}`,
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [
        {
          type: 'tool_use',
          id: toolUseId,
          name: toolName,
          input: { command: 'echo hi' },
        },
      ],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    },
  } as unknown as Message
}

function makeToolResultUserMsg(uuid: string, toolUseId: string): Message {
  return {
    type: 'user',
    uuid: uuid as UUID,
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: 'hi',
        },
      ],
    },
  } as Message
}

describe('P0-5: saveGlobalConfig persists projects mutations on real disk paths (locked & unlocked fallback)', () => {
  test('acceptTrustForDirectory and purge-project deletions persist to disk in non-test mode', () => {
    const tempConfigDir = mkdtempSync(join(tmpdir(), 'p05-config-'))
    const projectDirA = mkdtempSync(join(tmpdir(), 'p05-proj-a-'))
    const projectDirB = mkdtempSync(join(tmpdir(), 'p05-proj-b-'))
    const prevNodeEnv = process.env.NODE_ENV
    const prevConfigDir = process.env.CLAUDE_CONFIG_DIR

    try {
      process.env.CLAUDE_CONFIG_DIR = tempConfigDir
      process.env.NODE_ENV = 'production'

      runWithNewHostSession(
        {
          id: randomUUID(),
          cwd: projectDirA,
          originalCwd: projectDirA,
          projectRoot: projectDirA,
        },
        () => {
          enableConfigs()
          const configFile = getGlobalClaudeFile()
          expect(existsSync(configFile)).toBe(false)

          // 1. Unlocked fallback path (config file does not exist yet so lockSync fails ENOENT):
          //    acceptTrustForDirectory must write projects[keyA].hasTrustDialogAccepted = true to disk.
          const keyA = projectTrustConfigKey(projectDirA)
          acceptTrustForDirectory(projectDirA)
          expect(existsSync(configFile)).toBe(true)
          const afterUnlocked = JSON.parse(
            readFileSync(configFile, 'utf-8'),
          ) as {
            projects?: Record<
              string,
              { hasTrustDialogAccepted?: boolean; history?: unknown }
            >
          }
          expect(afterUnlocked.projects?.[keyA]?.hasTrustDialogAccepted).toBe(
            true,
          )

          // 2. Locked path (config file now exists so saveConfigWithLock acquires lock):
          //    Inject legacy history into keyA on disk, then trust projectDirB.
          //    Both projects must persist AND legacy history must be stripped.
          afterUnlocked.projects![keyA]!.history = ['legacy-entry']
          writeFileSync(
            configFile,
            JSON.stringify(afterUnlocked, null, 2),
            'utf-8',
          )
          _setGlobalConfigCacheForTesting(null)

          const keyB = projectTrustConfigKey(projectDirB)
          acceptTrustForDirectory(projectDirB)
          const afterLocked = JSON.parse(readFileSync(configFile, 'utf-8')) as {
            projects?: Record<
              string,
              { hasTrustDialogAccepted?: boolean; history?: unknown }
            >
          }
          expect(afterLocked.projects?.[keyA]?.hasTrustDialogAccepted).toBe(
            true,
          )
          expect(afterLocked.projects?.[keyA]?.history).toBeUndefined()
          expect(afterLocked.projects?.[keyB]?.hasTrustDialogAccepted).toBe(
            true,
          )

          // 3. purge-project single project deletion on locked path:
          const removedOne = saveGlobalConfig(current => {
            if (!current.projects) return current
            const next = { ...current.projects }
            delete next[keyA]
            return { ...current, projects: next }
          })
          expect(removedOne).toBe(true)
          const afterSinglePurge = JSON.parse(
            readFileSync(configFile, 'utf-8'),
          ) as {
            projects?: Record<string, { hasTrustDialogAccepted?: boolean }>
          }
          expect(afterSinglePurge.projects?.[keyA]).toBeUndefined()
          expect(
            afterSinglePurge.projects?.[keyB]?.hasTrustDialogAccepted,
          ).toBe(true)

          // 4. purge-project --all (`projects: {}`) on locked path:
          const removedAll = saveGlobalConfig(current => ({
            ...current,
            projects: {},
          }))
          expect(removedAll).toBe(true)
          const afterAllPurge = JSON.parse(
            readFileSync(configFile, 'utf-8'),
          ) as {
            projects?: Record<string, unknown>
          }
          expect(Object.keys(afterAllPurge.projects ?? {})).toEqual([])
        },
      )
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env.NODE_ENV
      } else {
        process.env.NODE_ENV = prevNodeEnv
      }
      if (prevConfigDir === undefined) {
        delete process.env.CLAUDE_CONFIG_DIR
      } else {
        process.env.CLAUDE_CONFIG_DIR = prevConfigDir
      }
      rmSync(tempConfigDir, { recursive: true, force: true })
      rmSync(projectDirA, { recursive: true, force: true })
      rmSync(projectDirB, { recursive: true, force: true })
    }
  })
})

describe('P0-6: queryEngineHostAdapter preserves interrupt(reason, source) end-to-end', () => {
  test('hostEngine.interrupt forwards non-user source for remote-cancel and suppresses hook on send-now', async () => {
    const prevApiKey = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-p06-dummy'
    const cwd = tmpdir()
    let appState = getDefaultAppState()
    const observedSignals: AbortSignal[] = []
    let turnStarted = Promise.withResolvers<void>()
    let releaseTurn = Promise.withResolvers<void>()

    const qe = runWithNewHostSession(
      { id: randomUUID(), cwd, originalCwd: cwd, projectRoot: cwd },
      () =>
        new QueryEngine({
          cwd,
          tools: [],
          commands: [],
          mcpClients: [],
          agents: [],
          canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
          getAppState: () => appState,
          setAppState: updater => {
            appState = updater(appState)
          },
          readFileCache: createFileStateCacheWithSizeLimit(16),
          hostEngineLog: () => {},
          queryFn: async function* (params: QueryParams) {
            const sig = params.toolUseContext.abortController.signal
            observedSignals.push(sig)
            turnStarted.resolve()
            await Promise.race([
              releaseTurn.promise,
              new Promise<void>(resolve => {
                if (sig.aborted) resolve()
                else
                  sig.addEventListener('abort', () => resolve(), { once: true })
              }),
            ])
            return { reason: 'aborted_streaming' } as never
          } as never,
        }),
    )

    try {
      // Case 1: remote-cancel with source='session' via hostEngine.interrupt
      const drain1 = (async () => {
        for await (const _frame of qe.submitMessage('hello 1')) {
          // drain
        }
      })()
      await turnStarted.promise
      await qe.hostEngine.interrupt('remote-cancel', 'session')
      await drain1
      expect(observedSignals[0]?.aborted).toBe(true)
      expect(classifyInterruptAbortSignal(observedSignals[0]!)).toEqual({
        source: 'session',
        reason: 'stop',
        via: 'client',
      })

      // Case 2: send-now with source='system' via hostEngine.interrupt (NO_INTERRUPT_SENTINEL)
      turnStarted = Promise.withResolvers<void>()
      releaseTurn = Promise.withResolvers<void>()
      const drain2 = (async () => {
        for await (const _frame of qe.submitMessage('hello 2')) {
          // drain
        }
      })()
      await turnStarted.promise
      await qe.hostEngine.interrupt('send-now', 'system')
      await drain2
      expect(observedSignals[1]?.aborted).toBe(true)
      expect(classifyInterruptAbortSignal(observedSignals[1]!)).toBeUndefined()
    } finally {
      releaseTurn.resolve()
      qe.close()
      if (prevApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY
      } else {
        process.env.ANTHROPIC_API_KEY = prevApiKey
      }
    }
  })

  test('QueryEngine.interrupt with external config.abortController preserves source without poisoning external controller', async () => {
    const prevApiKey = process.env.ANTHROPIC_API_KEY
    process.env.ANTHROPIC_API_KEY = 'sk-ant-test-p06-ext-dummy'
    const cwd = tmpdir()
    let appState = getDefaultAppState()
    const externalAc = new AbortController()
    let capturedSignal: AbortSignal | undefined
    const turnStarted = Promise.withResolvers<void>()

    const qe = runWithNewHostSession(
      { id: randomUUID(), cwd, originalCwd: cwd, projectRoot: cwd },
      () =>
        new QueryEngine({
          cwd,
          abortController: externalAc,
          tools: [],
          commands: [],
          mcpClients: [],
          agents: [],
          canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
          getAppState: () => appState,
          setAppState: updater => {
            appState = updater(appState)
          },
          readFileCache: createFileStateCacheWithSizeLimit(16),
          hostEngineLog: () => {},
          queryFn: async function* (params: QueryParams) {
            capturedSignal = params.toolUseContext.abortController.signal
            turnStarted.resolve()
            await new Promise<void>(resolve => {
              if (capturedSignal!.aborted) resolve()
              else
                capturedSignal!.addEventListener('abort', () => resolve(), {
                  once: true,
                })
            })
            return { reason: 'aborted_streaming' } as never
          } as never,
        }),
    )

    try {
      const drain = (async () => {
        for await (const _frame of qe.submitMessage('hello ext')) {
          // drain
        }
      })()
      await turnStarted.promise
      await qe.interrupt('remote-cancel', 'system')
      await drain

      expect(externalAc.signal.aborted).toBe(false)
      expect(capturedSignal?.aborted).toBe(true)
      expect(classifyInterruptAbortSignal(capturedSignal!)).toEqual({
        source: 'system',
        reason: 'stop',
        via: 'client',
      })
    } finally {
      qe.close()
      if (prevApiKey === undefined) {
        delete process.env.ANTHROPIC_API_KEY
      } else {
        process.env.ANTHROPIC_API_KEY = prevApiKey
      }
    }
  })
})

describe('P0-7: single model ownership across QueryEngine.setModel, AppState, and apply_flag_settings', () => {
  test('QueryEngine.setModel syncs mainLoopModelOverride and AppState.mainLoopModelForSession on non-null picks and clears on null', () => {
    const cwd = tmpdir()
    let appState = getDefaultAppState()

    const qe = runWithNewHostSession(
      { id: randomUUID(), cwd, originalCwd: cwd, projectRoot: cwd },
      () =>
        new QueryEngine({
          cwd,
          tools: [],
          commands: [],
          mcpClients: [],
          agents: [],
          canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
          getAppState: () => appState,
          setAppState: updater => {
            appState = updater(appState)
          },
          readFileCache: createFileStateCacheWithSizeLimit(16),
          hostEngineLog: () => {},
          queryFn: async function* () {
            yield* []
            return { reason: 'completed' } as never
          } as never,
        }),
    )

    const session = qe.getBoundSession()!
    try {
      qe.setModel('claude-opus-4-6')
      runWithSession(session, () => {
        expect(getMainLoopModelOverride()).toBe('claude-opus-4-6')
        expect(appState.mainLoopModelForSession).toBe('claude-opus-4-6')
      })

      qe.setModel(null)
      runWithSession(session, () => {
        expect(getMainLoopModelOverride()).toBeUndefined()
        expect(appState.mainLoopModelForSession).toBeNull()
      })
    } finally {
      qe.close()
    }
  })

  test('apply_flag_settings fires flagSettings notification once, retains non-null model, and clears activeUserSpecifiedModel on model: null', async () => {
    const cwd = tmpdir()
    let appState = getDefaultAppState()
    const responses: Array<Record<string, unknown>> = []
    const breadcrumbs: Array<{ arg: string; resolved: string }> = []
    const flagNotifications: string[] = []

    const qe = runWithNewHostSession(
      { id: randomUUID(), cwd, originalCwd: cwd, projectRoot: cwd },
      () =>
        new QueryEngine({
          cwd,
          tools: [],
          commands: [],
          mcpClients: [],
          agents: [],
          canUseTool: async () => ({ behavior: 'allow', updatedInput: {} }),
          getAppState: () => appState,
          setAppState: updater => {
            appState = updater(appState)
          },
          readFileCache: createFileStateCacheWithSizeLimit(16),
          hostEngineLog: () => {},
          queryFn: async function* () {
            yield* []
            return { reason: 'completed' } as never
          } as never,
        }),
    )

    const session = qe.getBoundSession()!
    const controlPlane = new HeadlessControlPlane({
      output: {
        enqueue: (frame: unknown) => {
          responses.push(frame as Record<string, unknown>)
        },
      } as never,
      getAppState: () => appState,
      setAppState: updater => {
        appState = { ...appState, ...updater(appState) }
      },
    })

    const streamCtx = {
      controlPlane,
      queryEngine: qe,
      hostEngine: qe.hostEngine,
      activeUserSpecifiedModel: undefined as string | undefined,
      injectModelSwitchBreadcrumbs: (arg: string, resolved: string) => {
        breadcrumbs.push({ arg, resolved })
      },
      sendControlResponseSuccess: (
        _msg: unknown,
        res?: Record<string, unknown>,
      ) => {
        responses.push({ ok: true, ...(res ?? {}) })
      },
      sendControlResponseError: (_msg: unknown, error: string) => {
        responses.push({ ok: false, error })
      },
    } as unknown as HeadlessStreamingContext

    const unsub = runWithSession(session, () =>
      settingsChangeDetector.subscribe(source => {
        if (source === 'flagSettings') {
          flagNotifications.push(source)
        }
      }),
    )

    try {
      await runWithSession(session, async () => {
        setMainLoopModelOverride(undefined)
        const setMsg = {
          type: 'control_request',
          request_id: 'req-flag-set',
          request: {
            subtype: 'apply_flag_settings',
            settings: { model: 'claude-opus-4-6' },
          },
        } as unknown as SDKControlRequest

        const handledSet = await handleMcpAndWorkspaceControlRequest(
          streamCtx,
          {
            msg: setMsg,
            req: setMsg.request as Record<string, unknown>,
            inFlightControlRequests: new Map(),
            isInitialized: () => true,
            deferControlLifecycleUntilDone: () => {},
            completeControlLifecycleImmediately: () => {},
          },
        )
        expect(handledSet).toBe(true)
        // Must fire exactly ONCE (not 3x from double application + setModel thrash)
        expect(flagNotifications).toHaveLength(1)
        // Inline flag model & override must NOT be wiped immediately after being set
        expect(getFlagSettingsInline()?.model).toBe('claude-opus-4-6')
        expect(getMainLoopModelOverride()).toBe('claude-opus-4-6')
        expect(appState.mainLoopModelForSession).toBe('claude-opus-4-6')
        expect(streamCtx.activeUserSpecifiedModel).toBe('claude-opus-4-6')

        // Now reset with { model: null }
        flagNotifications.length = 0
        const clearMsg = {
          type: 'control_request',
          request_id: 'req-flag-clear',
          request: {
            subtype: 'apply_flag_settings',
            settings: { model: null },
          },
        } as unknown as SDKControlRequest

        const handledClear = await handleMcpAndWorkspaceControlRequest(
          streamCtx,
          {
            msg: clearMsg,
            req: clearMsg.request as Record<string, unknown>,
            inFlightControlRequests: new Map(),
            isInitialized: () => true,
            deferControlLifecycleUntilDone: () => {},
            completeControlLifecycleImmediately: () => {},
          },
        )
        expect(handledClear).toBe(true)
        expect(flagNotifications).toHaveLength(1)
        expect(getFlagSettingsInline()?.model).toBeUndefined()
        expect(getMainLoopModelOverride()).toBeUndefined()
        expect(appState.mainLoopModelForSession).toBeNull()
        // Must clear activeUserSpecifiedModel consistently with QueryEngine.config.userSpecifiedModel
        expect(streamCtx.activeUserSpecifiedModel).toBeUndefined()
        expect(breadcrumbs.length).toBeGreaterThanOrEqual(2)
      })
    } finally {
      unsub()
      qe.close()
    }
  })
})

describe('P0-10: headless fork_conversation slices history & supports v2 env-less bridge', () => {
  test('resolveForkApiBaseUrl converts v1 WS URLs and v2 code-session URLs to HTTP(S) API base', () => {
    expect(
      resolveForkApiBaseUrl(
        'wss://api.anthropic.com/v1/session_ingress/ws/session_01ABC',
      ),
    ).toBe('https://api.anthropic.com')
    expect(
      resolveForkApiBaseUrl(
        'ws://127.0.0.1:8211/v2/session_ingress/ws/session_01ABC',
      ),
    ).toBe('http://127.0.0.1:8211')
    expect(
      resolveForkApiBaseUrl(
        'https://api.anthropic.com/v1/code/sessions/cse_01XYZ',
      ),
    ).toBe('https://api.anthropic.com')
    expect(
      resolveForkApiBaseUrl(
        'https://rcs.example.com/nested/v1/code/sessions/cse_01XYZ',
      ),
    ).toBe('https://rcs.example.com/nested')
  })

  test('sliceMessagesForFork slices up to target_message_uuid and rejects missing target or split tool call', () => {
    const u1 = makeUserMsg('u1', 'First prompt')
    const a1 = makeAssistantMsg('a1', 'First reply')
    const u2 = makeUserMsg('u2', 'Second prompt')
    const a2 = makeAssistantMsg('a2', 'Second reply')

    // User target: slices prior messages and returns prefillText (official DQ semantics)
    const userSlice = sliceMessagesForFork([u1, a1, u2, a2], 'u2')
    expect(userSlice).toEqual({
      ok: true,
      messages: [u1, a1],
      targetMessageUuid: 'u2',
      prefillText: 'Second prompt',
    })

    // Assistant target: includes up to that assistant turn
    const assistantSlice = sliceMessagesForFork([u1, a1, u2, a2], 'a1')
    expect(assistantSlice).toEqual({
      ok: true,
      messages: [u1, a1],
      targetMessageUuid: 'a1',
    })

    // Omitted target: full conversation
    const fullSlice = sliceMessagesForFork([u1, a1, u2, a2])
    expect(fullSlice).toEqual({
      ok: true,
      messages: [u1, a1, u2, a2],
    })

    // Missing target
    expect(sliceMessagesForFork([u1, a1], 'does-not-exist')).toEqual({
      ok: false,
      error: 'target not found',
      reason: 'target_not_found',
    })

    // Tool call split (targeting tool_result user message OR assistant tool_use before its result)
    const tu = makeToolUseAssistantMsg('a-tu', 'toolu_1')
    const tr = makeToolResultUserMsg('u-tr', 'toolu_1')
    expect(sliceMessagesForFork([u1, tu, tr, a2], 'u-tr')).toEqual({
      ok: false,
      error: 'target splits a tool call',
      reason: 'target_splits_tool_call',
    })
    expect(sliceMessagesForFork([u1, tu, tr, a2], 'a-tu')).toEqual({
      ok: false,
      error: 'target splits a tool call',
      reason: 'target_splits_tool_call',
    })
  })

  test('v2 env-less fork creates code session and uploads sliced history without requiring environmentId', async () => {
    const receivedRequests: Array<{
      method: string
      pathname: string
      auth: string | null
      body: unknown
    }> = []

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url)
        const body = req.method === 'POST' ? await req.json() : null
        receivedRequests.push({
          method: req.method,
          pathname: url.pathname,
          auth: req.headers.get('authorization'),
          body,
        })
        if (url.pathname === '/v1/code/sessions') {
          return Response.json({ session: { id: 'cse_forked_v2_001' } })
        }
        if (url.pathname === '/v1/code/sessions/cse_forked_v2_001/events') {
          return Response.json({ ok: true })
        }
        return new Response('not found', { status: 404 })
      },
    })

    try {
      const messages = [
        makeUserMsg('u1', 'First question'),
        makeAssistantMsg('a1', 'First answer'),
        makeUserMsg('u2', 'Second question'),
        makeAssistantMsg('a2', 'Second answer'),
      ]
      const successes: Array<Record<string, unknown>> = []
      const errors: string[] = []
      let pendingWork: Promise<void> | undefined

      dispatchPrintControlExtra(
        'fork_conversation',
        { target_message_uuid: 'u2', title: 'My v2 fork' },
        {
          getMcpClients: () => [],
          getPermissionContext: () => null,
          setPromptSuggestionEnabled: () => {},
          sendSuccess: res => {
            successes.push(res ?? {})
          },
          sendError: err => {
            errors.push(err)
          },
          defer: work => {
            pendingWork = Promise.resolve(work())
          },
          errorMessage: err => String(err),
          getSdkUrl: () =>
            `http://127.0.0.1:${server.port}/v1/code/sessions/cse_parent_001`,
          getMessages: () => messages,
          isCloudHosted: () => false,
          isFirstParty: () => true,
          createForkSession: input =>
            createHeadlessForkSession({
              sdkUrl: input.sdkUrl,
              targetMessageUuid: input.target_message_uuid,
              title: input.title,
              messages: input.messages as readonly Message[],
              environmentId: '', // v2 env-less bridge sets environmentId: ''
              signal: new AbortController().signal,
              getAccessToken: () => 'tok-v2-test',
            }),
        },
      )

      await pendingWork
      expect(errors).toEqual([])
      expect(successes).toEqual([
        {
          forked: true,
          sessionId: 'cse_forked_v2_001',
          targetMessageUuid: 'u2',
          prefillText: 'Second question',
        },
      ])

      // Verify POST /v1/code/sessions (v2 env-less) + POST /v1/code/sessions/{id}/events
      expect(receivedRequests).toHaveLength(2)
      expect(receivedRequests[0]!.pathname).toBe('/v1/code/sessions')
      expect(receivedRequests[0]!.auth).toBe('Bearer tok-v2-test')
      expect(receivedRequests[0]!.body).toEqual({
        title: 'My v2 fork',
        bridge: {},
      })

      expect(receivedRequests[1]!.pathname).toBe(
        '/v1/code/sessions/cse_forked_v2_001/events',
      )
      expect(receivedRequests[1]!.auth).toBe('Bearer tok-v2-test')
      const uploaded = receivedRequests[1]!.body as {
        events: Array<{
          historical: boolean
          payload: { type: string; uuid?: string; session_id?: string }
        }>
      }
      expect(uploaded.events).toHaveLength(2)
      expect(uploaded.events.map(e => e.payload.uuid)).toEqual(['u1', 'a1'])
      expect(uploaded.events.every(e => e.historical === true)).toBe(true)
      expect(
        uploaded.events.every(
          e => e.payload.session_id === 'cse_forked_v2_001',
        ),
      ).toBe(true)
    } finally {
      server.stop(true)
    }
  })

  test('v1 env-backed fork converts ws:// sdkUrl to http:// baseUrl, wires access token, and forwards sliced events', async () => {
    const receivedRequests: Array<{
      pathname: string
      auth: string | null
      body: unknown
    }> = []

    const server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const url = new URL(req.url)
        const body = req.method === 'POST' ? await req.json() : null
        receivedRequests.push({
          pathname: url.pathname,
          auth: req.headers.get('authorization'),
          body,
        })
        if (url.pathname === '/v1/sessions') {
          return Response.json({ id: 'session_forked_v1_001' })
        }
        return new Response('not found', { status: 404 })
      },
    })

    const prevBridgeBaseUrl = process.env.CLAUDE_BRIDGE_BASE_URL
    try {
      // Self-hosted bridge flag avoids requiring real org UUID keychain call in test
      process.env.CLAUDE_BRIDGE_BASE_URL = `http://127.0.0.1:${server.port}`
      const messages = [
        makeUserMsg('u1', 'Hello v1'),
        makeAssistantMsg('a1', 'Hi v1'),
        makeUserMsg('u2', 'Cut here'),
      ]

      const result = await createHeadlessForkSession({
        sdkUrl: `ws://127.0.0.1:${server.port}/v2/session_ingress/ws/session_parent_001`,
        targetMessageUuid: 'u2',
        title: 'My v1 fork',
        messages,
        environmentId: 'env_v1_test',
        signal: new AbortController().signal,
        getAccessToken: () => 'tok-v1-test',
      })

      expect(result).toEqual({
        sessionId: 'session_forked_v1_001',
        targetMessageUuid: 'u2',
        prefillText: 'Cut here',
      })
      expect(receivedRequests).toHaveLength(1)
      expect(receivedRequests[0]!.pathname).toBe('/v1/sessions')
      expect(receivedRequests[0]!.auth).toBe('Bearer tok-v1-test')
      const body = receivedRequests[0]!.body as {
        environment_id: string
        title: string
        events: Array<{ type: string; data: { uuid?: string } }>
      }
      expect(body.environment_id).toBe('env_v1_test')
      expect(body.title).toBe('My v1 fork')
      expect(body.events).toHaveLength(2)
      expect(body.events.map(e => e.data.uuid)).toEqual(['u1', 'a1'])
    } finally {
      if (prevBridgeBaseUrl === undefined) {
        delete process.env.CLAUDE_BRIDGE_BASE_URL
      } else {
        process.env.CLAUDE_BRIDGE_BASE_URL = prevBridgeBaseUrl
      }
      server.stop(true)
    }
  })

  test('dispatchPrintControlExtra surfaces structured target_not_found and target_splits_tool_call reasons', async () => {
    const messages = [
      makeUserMsg('u1', 'Run command'),
      makeToolUseAssistantMsg('a-tu', 'toolu_99'),
      makeToolResultUserMsg('u-tr', 'toolu_99'),
    ]

    for (const [targetUuid, expectedError, expectedReason] of [
      ['missing-uuid', 'target not found', 'target_not_found'],
      ['u-tr', 'target splits a tool call', 'target_splits_tool_call'],
    ] as const) {
      const successes: Array<Record<string, unknown>> = []
      let pendingWork: Promise<void> | undefined
      dispatchPrintControlExtra(
        'fork_conversation',
        { target_message_uuid: targetUuid },
        {
          getMcpClients: () => [],
          getPermissionContext: () => null,
          setPromptSuggestionEnabled: () => {},
          sendSuccess: res => {
            successes.push(res ?? {})
          },
          sendError: () => {},
          defer: work => {
            pendingWork = Promise.resolve(work())
          },
          errorMessage: err => String(err),
          getSdkUrl: () => 'https://api.anthropic.com/v1/code/sessions/cse_1',
          getMessages: () => messages,
          isCloudHosted: () => false,
          isFirstParty: () => true,
          createForkSession: input =>
            createHeadlessForkSession({
              sdkUrl: input.sdkUrl,
              targetMessageUuid: input.target_message_uuid,
              title: input.title,
              messages: input.messages as readonly Message[],
              environmentId: '',
              signal: new AbortController().signal,
              getAccessToken: () => 'tok-test',
            }),
        },
      )
      await pendingWork
      expect(successes).toEqual([
        {
          forked: false,
          error: expectedError,
          reason: expectedReason,
        },
      ])
    }
  })
})

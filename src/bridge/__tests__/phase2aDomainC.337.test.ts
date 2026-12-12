/**
 * Phase 2A Domain C P1 Bug Fixes (#17–#23 + #34 bridge/daemon timer leaks),
 * aligned 1:1 with official 2.1.337 plaintext JS.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { randomUUID } from 'crypto'
import { execFileSync } from 'child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { SDKMessage } from '../../entrypoints/agentSdkTypes.js'
import type {
  SDKControlRequest,
  SDKControlResponse,
} from '../../entrypoints/sdk/controlTypes.js'
import {
  BoundedUUIDSet,
  handleIngressMessage,
  handleServerControlRequest,
  type InboundQueuedNotificationFrame,
} from '../bridgeMessaging.js'
import type { ReplBridgeTransport } from '../replBridgeTransport.js'
import {
  sharedTranscriptUploadBarrier,
  TranscriptUploadAckBarrier,
} from '../wave345BridgeRuntime.js'
import {
  parseRmArgs,
  rmHandler,
  stopBgJobHandler,
} from '../../daemon/bgHandlers.js'
import type { BgJobState } from '../../daemon/jobState.js'
import { BgWorker } from '../../daemon/bgWorker.js'
import { runWithNewHostSession } from '../../utils/sessionHost.js'
import {
  cleanupStaleAgentWorktrees,
  removeWorktreeDirectoryNonBlocking,
} from '../../utils/worktree/cleanupAndReaping.js'
import { getCwd, setCwd } from '../../utils/cwd.js'
import { loadTranscriptFile } from '../../utils/sessionStorage/transcriptLoader.js'
import { StopRetirementTracker } from '../../cli/print/wave337PrintRuntime.js'

const SRC_ROOT = join(import.meta.dir, '../..')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

function makeMockTransport() {
  const written: Array<Record<string, unknown>> = []
  const transport = {
    write: async (msg: unknown) => {
      written.push(msg as Record<string, unknown>)
    },
    writeBatch: async (msgs: unknown[]) => {
      for (const m of msgs) written.push(m as Record<string, unknown>)
    },
    connect: () => {},
    close: () => {},
    setOnData: () => {},
    setOnClose: () => {},
    setOnConnect: () => {},
    isConnectedStatus: () => true,
    getStateLabel: () => 'connected',
    getLastSequenceNum: () => 0,
    droppedBatchCount: 0,
    reportState: () => {},
    reportMetadata: () => {},
  } as unknown as ReplBridgeTransport
  return { transport, written }
}

function makeControlRequest(
  subtype: string,
  extra: Record<string, unknown> = {},
  requestId = `req-${randomUUID().slice(0, 8)}`,
): SDKControlRequest {
  return {
    type: 'control_request',
    request_id: requestId,
    request: { subtype, ...extra },
  } as unknown as SDKControlRequest
}

// ---------------------------------------------------------------------------
// #17: Bridge handleIngressMessage
// ---------------------------------------------------------------------------

describe('#17 Bridge handleIngressMessage (control_cancel_request, queued_notification, isReplay, teardown abort)', () => {
  test('routes control_cancel_request and aborts matching in-flight side_question controller', async () => {
    const posted = new BoundedUUIDSet(16)
    const inbound = new BoundedUUIDSet(16)
    const cancellable = new Map<string, AbortController>()
    const { transport } = makeMockTransport()
    let observedAborted = false
    let releaseSideQuestion: (() => void) | undefined

    handleServerControlRequest(
      makeControlRequest('side_question', { question: 'what is 2+2?' }, 'sq-1'),
      {
        transport,
        sessionId: 'sess-1',
        cancellableRequests: cancellable,
        onSideQuestion: async (_input, ctx) => {
          await new Promise<void>(resolve => {
            releaseSideQuestion = resolve
            ctx.signal.addEventListener('abort', () => {
              observedAborted = true
              resolve()
            })
          })
          return { response: null }
        },
      },
    )

    expect(cancellable.has('sq-1')).toBe(true)
    // Allow Promise.resolve().then(() => onSideQuestion(...)) microtask to register abort listener
    await Promise.resolve()

    const cancelledIds: string[] = []
    handleIngressMessage(
      JSON.stringify({
        type: 'control_cancel_request',
        request_id: 'sq-1',
      }),
      posted,
      inbound,
      undefined,
      undefined,
      undefined,
      reqId => {
        cancelledIds.push(reqId)
        const ctrl = cancellable.get(reqId)
        if (ctrl) {
          cancellable.delete(reqId)
          ctrl.abort()
        }
      },
    )

    releaseSideQuestion?.()
    await Promise.resolve()

    expect(cancelledIds).toEqual(['sq-1'])
    expect(observedAborted).toBe(true)
    expect(cancellable.has('sq-1')).toBe(false)
  })

  test('converts cross-session mcp_send_message queued_notification to synthetic user frame and routes generic queued_notification to buffer', () => {
    const posted = new BoundedUUIDSet(16)
    const inbound = new BoundedUUIDSet(16)
    const deliveredUsers: SDKMessage[] = []
    const bufferedNotifications: InboundQueuedNotificationFrame[] = []

    // Cross-session mcp_send_message queued_notification -> synthetic user frame
    handleIngressMessage(
      JSON.stringify({
        type: 'queued_notification',
        uuid: 'outer-uuid-1',
        notification: {
          notification_id: 'notif-123',
          origin: 'mcp_send_message',
          content: 'hello from peer session',
          priority: 'later',
        },
      }),
      posted,
      inbound,
      msg => {
        deliveredUsers.push(msg)
      },
      undefined,
      undefined,
      undefined,
      frame => {
        bufferedNotifications.push(frame)
      },
      true,
    )

    expect(deliveredUsers).toHaveLength(1)
    const delivered = deliveredUsers[0] as unknown as Record<string, unknown>
    expect(delivered.type).toBe('user')
    expect(delivered.uuid).toBe('notif-123')
    expect(delivered.isSynthetic).toBe(true)
    expect(delivered.inbound_origin).toBe('mcp_send_message')
    expect(delivered.priority).toBe('later')
    expect(bufferedNotifications).toHaveLength(0)

    // Generic queued_notification -> routed to onQueuedNotification
    handleIngressMessage(
      JSON.stringify({
        type: 'queued_notification',
        notification: { kind: 'custom_alert', text: 'disk space low' },
      }),
      posted,
      inbound,
      msg => {
        deliveredUsers.push(msg)
      },
      undefined,
      undefined,
      undefined,
      frame => {
        bufferedNotifications.push(frame)
      },
    )

    expect(deliveredUsers).toHaveLength(1)
    expect(bufferedNotifications).toEqual([
      {
        type: 'queued_notification',
        notification: { kind: 'custom_alert', text: 'disk space low' },
      },
    ])
  })

  test('ignores inbound user messages with isReplay === true and fork display frames', () => {
    const posted = new BoundedUUIDSet(16)
    const inbound = new BoundedUUIDSet(16)
    const delivered: SDKMessage[] = []

    handleIngressMessage(
      JSON.stringify({
        type: 'user',
        uuid: 'replay-uuid-1',
        isReplay: true,
        message: { role: 'user', content: 'old historical prompt' },
      }),
      posted,
      inbound,
      msg => {
        delivered.push(msg)
      },
    )

    handleIngressMessage(
      JSON.stringify({
        type: 'user',
        uuid: 'fork-display-1',
        historical: true,
        display_only: true,
        message: { role: 'user', content: 'fork display only' },
      }),
      posted,
      inbound,
      msg => {
        delivered.push(msg)
      },
    )

    expect(delivered).toHaveLength(0)
    expect(inbound.has('replay-uuid-1')).toBe(false)
    expect(inbound.has('fork-display-1')).toBe(false)

    // Non-replay normal user message still delivers cleanly
    handleIngressMessage(
      JSON.stringify({
        type: 'user',
        uuid: 'live-uuid-1',
        message: { role: 'user', content: 'fresh prompt' },
      }),
      posted,
      inbound,
      msg => {
        delivered.push(msg)
      },
    )
    expect(delivered).toHaveLength(1)
    expect(inbound.has('live-uuid-1')).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// #18: 12 Missing 2.1.337 Remote Control Bridge control_request Subtypes
// ---------------------------------------------------------------------------

describe('#18 All 12 missing 2.1.337 Remote Control Bridge control_request subtypes', () => {
  test('handles set_color, apply_flag_settings, mcp_set_servers, mcp_status, and fork_conversation sync paths', () => {
    const { transport, written } = makeMockTransport()

    // 1. set_color (supported + error + unsupported)
    handleServerControlRequest(
      makeControlRequest('set_color', { color: 'blue' }, 'c-1'),
      {
        transport,
        sessionId: 's1',
        onSetColor: color =>
          color === 'blue' ? { ok: true } : { ok: false, error: 'bad color' },
      },
    )
    handleServerControlRequest(
      makeControlRequest('set_color', { color: 'neon' }, 'c-2'),
      {
        transport,
        sessionId: 's1',
        onSetColor: () => ({ ok: false, error: 'bad color' }),
      },
    )
    handleServerControlRequest(
      makeControlRequest('set_color', { color: 'blue' }, 'c-3'),
      { transport, sessionId: 's1' },
    )

    // 2. apply_flag_settings (valid + invalid key + empty)
    const appliedSettings: Array<Record<string, unknown>> = []
    handleServerControlRequest(
      makeControlRequest(
        'apply_flag_settings',
        { settings: { effortLevel: 'high', ultracode: true } },
        'f-1',
      ),
      {
        transport,
        sessionId: 's1',
        onApplyFlagSettings: settings => {
          appliedSettings.push(settings)
          return { ok: true }
        },
      },
    )
    handleServerControlRequest(
      makeControlRequest(
        'apply_flag_settings',
        { settings: { dangerousKey: true } },
        'f-2',
      ),
      { transport, sessionId: 's1', onApplyFlagSettings: () => ({ ok: true }) },
    )
    handleServerControlRequest(
      makeControlRequest('apply_flag_settings', { settings: {} }, 'f-3'),
      { transport, sessionId: 's1', onApplyFlagSettings: () => ({ ok: true }) },
    )

    // 3. mcp_set_servers (advisory hint + unknownServerCount)
    handleServerControlRequest(
      makeControlRequest('mcp_set_servers', { hint: 'refresh' }, 'm-1'),
      { transport, sessionId: 's1' },
    )
    handleServerControlRequest(
      makeControlRequest('mcp_set_servers', { servers: { a: {} } }, 'm-2'),
      {
        transport,
        sessionId: 's1',
        onMcpSetServers: () => ({
          ok: true,
          added: ['a'],
          removed: [],
          errors: {},
          unknownServerCount: 2,
        }),
      },
    )

    // 4. mcp_status default returns { mcpServers: [] }
    handleServerControlRequest(makeControlRequest('mcp_status', {}, 'ms-1'), {
      transport,
      sessionId: 's1',
    })

    // 5. fork_conversation default returns unsupported payload
    handleServerControlRequest(
      makeControlRequest('fork_conversation', {}, 'fk-1'),
      { transport, sessionId: 's1' },
    )

    const byId = new Map(
      written.map(w => [
        (w.response as { request_id: string }).request_id,
        w.response as Record<string, unknown>,
      ]),
    )
    expect(byId.get('c-1')?.subtype).toBe('success')
    expect(byId.get('c-2')?.subtype).toBe('error')
    expect(byId.get('c-3')?.error_code).toBe('unsupported_request')

    expect(appliedSettings).toEqual([{ effortLevel: 'high', ultracode: true }])
    expect(byId.get('f-1')?.subtype).toBe('success')
    expect(byId.get('f-2')?.subtype).toBe('error')
    expect(String(byId.get('f-2')?.error)).toContain(
      'only effortLevel and ultracode',
    )
    expect(byId.get('f-3')?.subtype).toBe('error')

    expect(byId.get('m-1')?.subtype).toBe('success')
    expect(
      (byId.get('m-2')?.response as { errors: Record<string, string> }).errors[
        '(servers not adopted)'
      ],
    ).toContain('2 server(s) not adopted')

    expect(byId.get('ms-1')?.response).toEqual({ mcpServers: [] })
    expect(byId.get('fk-1')?.response).toEqual({
      forked: false,
      error: 'unsupported',
      reason: 'requires_remote_control_server',
    })
  })

  test('handles async subtypes: file_suggestions, get_context_usage, mcp_authenticate/oauth_callback_url/reconnect, background_tasks, cancel_async_message, fork_conversation', async () => {
    const { transport, written } = makeMockTransport()

    handleServerControlRequest(
      makeControlRequest('file_suggestions', { query: 'src/br' }, 'fs-1'),
      {
        transport,
        sessionId: 's2',
        onFileSuggestions: async q => [`${q}idge.ts`],
      },
    )

    handleServerControlRequest(
      makeControlRequest('get_context_usage', { detail: 'full' }, 'cu-1'),
      {
        transport,
        sessionId: 's2',
        onGetContextUsage: async () => ({
          totalTokens: 1234,
          memoryFiles: ['/secret/local/path'],
          mcpInstructions: 'secret instructions',
          lastCompactedAt: 999,
          agents: [
            { name: 'explore', path: '/local/agent.md', pluginId: 'p1' },
          ],
          skills: {
            skillFrontmatter: [
              { name: 'lint', path: '/local/skill.md', pluginId: 'p2' },
            ],
          },
        }),
      },
    )

    handleServerControlRequest(
      makeControlRequest(
        'mcp_authenticate',
        {
          serverName: 'github',
          redirectUri: 'https://cb',
          redirectUriOnly: true,
        },
        'ma-1',
      ),
      {
        transport,
        sessionId: 's2',
        onMcpAuthenticate: async (name, uri, only) => ({
          serverName: name,
          authUrl: `${uri}?only=${String(only)}`,
        }),
      },
    )

    handleServerControlRequest(
      makeControlRequest(
        'mcp_oauth_callback_url',
        { serverName: 'github', callbackUrl: 'https://cb?code=ok' },
        'mo-1',
      ),
      {
        transport,
        sessionId: 's2',
        onMcpOauthCallbackUrl: async (name, url) => ({
          serverName: name,
          received: url,
        }),
      },
    )

    handleServerControlRequest(
      makeControlRequest('mcp_reconnect', { serverName: 'github' }, 'mr-1'),
      {
        transport,
        sessionId: 's2',
        onMcpReconnect: async name => ({ reconnected: name }),
      },
    )

    handleServerControlRequest(
      makeControlRequest('background_tasks', { tool_use_id: 'tu-1' }, 'bt-1'),
      {
        transport,
        sessionId: 's2',
        onBackgroundTasks: async id => id === 'tu-1',
      },
    )
    handleServerControlRequest(
      makeControlRequest('background_tasks', { tool_use_id: 123 }, 'bt-bad'),
      {
        transport,
        sessionId: 's2',
        onBackgroundTasks: async () => true,
      },
    )
    handleServerControlRequest(
      makeControlRequest('background_tasks', {}, 'bt-dis'),
      {
        transport,
        sessionId: 's2',
        isBackgroundTasksDisabled: () => true,
        onBackgroundTasks: async () => true,
      },
    )

    handleServerControlRequest(
      makeControlRequest(
        'cancel_async_message',
        { message_uuid: 'u-42' },
        'ca-1',
      ),
      {
        transport,
        sessionId: 's2',
        onCancelAsyncMessage: async () => true,
      },
    )
    handleServerControlRequest(
      makeControlRequest(
        'cancel_async_message',
        { message_uuid: 'u-43' },
        'ca-2',
      ),
      {
        transport,
        sessionId: 's2',
        onCancelAsyncMessage: async () => 'read' as const,
      },
    )

    handleServerControlRequest(
      makeControlRequest(
        'fork_conversation',
        { target_message_uuid: 'u-9' },
        'fk-2',
      ),
      {
        transport,
        sessionId: 's2',
        hasPendingPrompts: () => true,
        onForkConversation: async (req, ctx) => ({
          forked: true,
          target: req.target_message_uuid,
          promptPending: ctx.promptPending,
          requestId: ctx.requestId,
        }),
      },
    )

    await new Promise(resolve => setTimeout(resolve, 25))

    const byId = new Map(
      written.map(w => [
        (w.response as { request_id: string }).request_id,
        w.response as Record<string, unknown>,
      ]),
    )
    expect(byId.get('fs-1')?.response).toEqual({
      suggestions: ['src/bridge.ts'],
    })
    const cuResp = byId.get('cu-1')?.response as Record<string, unknown>
    expect(cuResp.totalTokens).toBe(1234)
    expect(cuResp.memoryFiles).toEqual([])
    expect(cuResp.mcpInstructions).toBeUndefined()
    expect(cuResp.lastCompactedAt).toBeUndefined()
    expect(cuResp.agents).toEqual([{ name: 'explore' }])
    expect(
      (cuResp.skills as { skillFrontmatter: unknown[] }).skillFrontmatter,
    ).toEqual([{ name: 'lint' }])

    expect(byId.get('ma-1')?.response).toEqual({
      serverName: 'github',
      authUrl: 'https://cb?only=true',
    })
    expect(byId.get('mo-1')?.response).toEqual({
      serverName: 'github',
      received: 'https://cb?code=ok',
    })
    expect(byId.get('mr-1')?.response).toEqual({ reconnected: 'github' })
    expect(byId.get('bt-1')?.response).toEqual({ backgrounded: true })
    expect(byId.get('bt-bad')?.subtype).toBe('error')
    expect(byId.get('bt-dis')?.error).toBe(
      'Background tasks are disabled in this session.',
    )
    expect(byId.get('ca-1')?.response).toEqual({
      cancelled: true,
      message_uuid: 'u-42',
    })
    expect(byId.get('ca-2')?.response).toEqual({ cancelled: true })
    expect(byId.get('fk-2')?.response).toEqual({
      forked: true,
      target: 'u-9',
      promptPending: true,
      requestId: 'fk-2',
    })
  })
})

// ---------------------------------------------------------------------------
// #19: Bridge v1 & v2 State-Machine / Reconnect / Memory Leak Bugs
// ---------------------------------------------------------------------------

describe('#19 Bridge v1 & v2 state-machine, reconnect, and liveBridgeMessages invariants', () => {
  test('v2 remoteBridgeCore guards authRecoveryInFlight before noteForward and in sendControlCancelRequest, and resets liveBridgeMessages', () => {
    const v2Src = readFileSync(
      join(SRC_ROOT, 'bridge/remoteBridgeCore.ts'),
      'utf8',
    )

    // 1. sendControlRequest checks authRecoveryInFlight BEFORE pendingForwards.noteForward for non-dialog
    const sendCtrlReqStart = v2Src.indexOf(
      'sendControlRequest(request: SDKControlRequest): boolean {',
    )
    const sendCtrlReqEnd = v2Src.indexOf(
      'sendControlResponse(',
      sendCtrlReqStart,
    )
    const sendCtrlReqBody = v2Src.slice(sendCtrlReqStart, sendCtrlReqEnd)
    const authDropIdx = sendCtrlReqBody.indexOf(
      'Dropping control_request during 401 recovery',
    )
    const noteForwardAfterDropIdx = sendCtrlReqBody.indexOf(
      'if (isPendingActionForward) {\n        pendingForwards.noteForward(request)',
    )
    expect(authDropIdx).toBeGreaterThan(-1)
    expect(noteForwardAfterDropIdx).toBeGreaterThan(authDropIdx)

    // 2. sendControlCancelRequest guards with authRecoveryInFlight()
    const sendCancelStart = v2Src.indexOf(
      'sendControlCancelRequest(requestId: string) {',
    )
    const sendCancelEnd = v2Src.indexOf('sendResult()', sendCancelStart)
    const sendCancelBody = v2Src.slice(sendCancelStart, sendCancelEnd)
    expect(sendCancelBody).toContain('if (authRecoveryInFlight())')
    expect(sendCancelBody).toContain(
      'Dropping control_cancel_request during 401 recovery',
    )

    // 3. markTranscriptReset and runTeardown clear liveBridgeMessages and abort cancellableControlRequests
    expect(v2Src).toContain(
      'markTranscriptReset() {\n      liveBridgeMessages.length = 0',
    )
    expect(v2Src).toContain(
      'for (const controller of cancellableControlRequests.values()) {\n      controller.abort()\n    }',
    )
    expect(v2Src).toContain('MAX_LIVE_BRIDGE_MESSAGES')
  })

  test('v1 replBridge deletes pendingHoldRequests before !transport guard, refreshes CCR v2 JWT on 401/403 retry, and resets liveBridgeMessages', () => {
    const v1Src = readFileSync(join(SRC_ROOT, 'bridge/replBridge.ts'), 'utf8')

    // 1. sendControlResponse deletes pendingHoldRequests BEFORE `if (!transport)`
    const sendRespStart = v1Src.indexOf(
      'sendControlResponse(response: SDKControlResponse) {',
    )
    const sendRespEnd = v1Src.indexOf(
      'sendControlCancelRequest(requestId: string) {',
      sendRespStart,
    )
    const sendRespBody = v1Src.slice(sendRespStart, sendRespEnd)
    expect(
      sendRespBody.indexOf('pendingHoldRequests.delete(reqId)'),
    ).toBeLessThan(sendRespBody.indexOf('if (!transport)'))

    // 2. sendControlCancelRequest deletes pendingHoldRequests BEFORE `if (!transport)`
    const sendCancelStart = sendRespEnd
    const sendCancelEnd = v1Src.indexOf('sendResult() {', sendCancelStart)
    const sendCancelBody = v1Src.slice(sendCancelStart, sendCancelEnd)
    expect(
      sendCancelBody.indexOf('pendingHoldRequests.delete(requestId)'),
    ).toBeLessThan(sendCancelBody.indexOf('if (!transport)'))

    // 3. setOnClose transient 401/403 retry handles useCcrV2 via work release + wakePollLoop (no stale JWT reconnect)
    const onCloseStart = v1Src.indexOf(
      'Retrying transient ${closeCode} refusal',
    )
    const onCloseSnippet = v1Src.slice(onCloseStart, onCloseStart + 1800)
    expect(onCloseSnippet).toContain('if (useCcrV2)')
    expect(onCloseSnippet).toContain(
      'stopWork(environmentId, currentWorkId, false)',
    )
    expect(onCloseSnippet).toContain('wakePollLoop()')

    // 4. markTranscriptReset and teardown clear liveBridgeMessages & abort cancellableControlRequests
    expect(v1Src).toContain(
      'markTranscriptReset() {\n      liveBridgeMessages.length = 0',
    )
    expect(v1Src).toContain(
      'for (const controller of cancellableControlRequests.values()) {\n        controller.abort()\n      }',
    )
    expect(v1Src).toContain('MAX_LIVE_BRIDGE_MESSAGES')
  })
})

// ---------------------------------------------------------------------------
// #20 & #21: Headless rewind_conversation & interrupt spare_background_tasks
// ---------------------------------------------------------------------------

describe('#20 & #21 Headless controlLoop rewind persistence, queued-prompt drain, and spare_background_tasks', () => {
  test('#20 persisted last-prompt rewind boundary prevents message resurrection on resume and matches tryMatchAlreadyMadeRewindCut', async () => {
    const dir = makeTempDir('p2a-rewind-')
    const sessionId = randomUUID()
    const filePath = join(dir, `${sessionId}.jsonl`)
    const u1 = randomUUID()
    const a1 = randomUUID()
    const u2 = randomUUID()
    const a2 = randomUUID()

    // Simulate transcript + recordForkBoundaryLeaf({ rewound: true, cutUuid: u2 }) persisted to disk
    const rows = [
      {
        type: 'user',
        uuid: u1,
        parentUuid: null,
        sessionId,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'first prompt' },
      },
      {
        type: 'assistant',
        uuid: a1,
        parentUuid: u1,
        sessionId,
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'first reply' }],
        },
      },
      {
        type: 'user',
        uuid: u2,
        parentUuid: a1,
        sessionId,
        timestamp: '2026-01-01T00:00:02.000Z',
        message: { role: 'user', content: 'second prompt to rewind' },
      },
      {
        type: 'assistant',
        uuid: a2,
        parentUuid: u2,
        sessionId,
        timestamp: '2026-01-01T00:00:03.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'second reply' }],
        },
      },
      {
        type: 'last-prompt',
        sessionId,
        leafUuid: a1,
        explicit: true,
        rewound: true,
        cutUuid: u2,
        timestamp: '2026-01-01T00:00:04.000Z',
      },
    ]
    writeFileSync(filePath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`)

    const loaded = await loadTranscriptFile(filePath)
    expect(loaded.rewindCut?.anchorUuid).toBe(a1)
    expect(loaded.rewindCut?.cutRow?.uuid).toBe(u2)

    const tracker = new StopRetirementTracker()
    tracker.setLoadedRewindCut(loaded.rewindCut)
    const match = tracker.tryMatchAlreadyMadeRewindCut(
      [
        { type: 'user', uuid: u1 },
        { type: 'assistant', uuid: a1 },
      ],
      u2,
    )
    expect(match).toEqual({
      rewound: true,
      targetMessageUuid: u2,
      prefillText: 'second prompt to rewind',
      precedingAssistantUuid: a1,
    })

    // Verify controlLoop.ts drains queued main-thread prompts on interrupt_if_running
    // AND persists rewind boundary via recordForkBoundaryLeaf + flushSessionStorage.
    const loopSrc = readFileSync(
      join(SRC_ROOT, 'cli/print/controlLoop.ts'),
      'utf8',
    )
    const rewindStart = loopSrc.indexOf("req.subtype === 'rewind_conversation'")
    const rewindEnd = loopSrc.indexOf(
      "msg.request.subtype === 'rewind_files'",
      rewindStart,
    )
    const rewindBody = loopSrc.slice(rewindStart, rewindEnd)
    expect(rewindBody).toContain(
      'dequeueAllMatching(\n                  isMainThreadQueuedCommand,',
    )
    expect(rewindBody).toContain(
      'await recordForkBoundaryLeaf(precedingAssistantUuid, {',
    )
    expect(rewindBody).toContain('rewound: true,')
    expect(rewindBody).toContain('await flushSessionStorage()')
  })

  test('#21 interrupt after Send now guards local_bash stop and killAllActiveShellProcessTreesAsync with !spareBackgroundTasks', () => {
    const loopSrc = readFileSync(
      join(SRC_ROOT, 'cli/print/controlLoop.ts'),
      'utf8',
    )
    const sendNowKillStart = loopSrc.indexOf('alreadyAbortedAfterSendNow ||')
    const sendNowKillEnd = loopSrc.indexOf(
      'void streamCtx.hostEngine.interrupt(',
      sendNowKillStart,
    )
    const sendNowKillBlock = loopSrc.slice(sendNowKillStart, sendNowKillEnd)

    expect(sendNowKillBlock).toContain('if (!spareBackgroundTasks)')
    expect(sendNowKillBlock.indexOf('if (!spareBackgroundTasks)')).toBeLessThan(
      sendNowKillBlock.indexOf('killAllActiveShellProcessTreesAsync(1500)'),
    )

    // Secondary branch when abortController already cleared
    const secondBranchStart = loopSrc.indexOf(
      'if (!streamCtx.abortController && sendNowBackgroundedIds.size > 0)',
    )
    const secondBranch = loopSrc.slice(
      secondBranchStart,
      secondBranchStart + 500,
    )
    expect(secondBranch).toContain('if (!spareBackgroundTasks)')
  })
})

// ---------------------------------------------------------------------------
// #22: Worktree Exit Cleanup Permanent .<name>.removing-<hex> Leak
// ---------------------------------------------------------------------------

describe('#22 Worktree exit cleanup awaits deletion and stale reaper sweeps orphaned .*.removing-* dirs', () => {
  test('removeWorktreeDirectoryNonBlocking with awaitBackgroundDelete removes renamed staging dir before returning', async () => {
    const repoDir = makeTempDir('p2a-wt-repo-')
    execFileSync('git', ['init', '-b', 'main'], {
      cwd: repoDir,
      stdio: 'ignore',
    })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
      stdio: 'ignore',
    })
    execFileSync('git', ['config', 'user.name', 'Test'], {
      cwd: repoDir,
      stdio: 'ignore',
    })
    writeFileSync(join(repoDir, 'README.md'), 'hello\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      stdio: 'ignore',
    })

    const worktreesRoot = join(repoDir, '.claude', 'worktrees')
    mkdirSync(worktreesRoot, { recursive: true })
    const wtPath = join(worktreesRoot, 'agent-a0123456789abcdef')
    execFileSync('git', ['worktree', 'add', '-b', 'wt-test-branch', wtPath], {
      cwd: repoDir,
      stdio: 'ignore',
    })
    writeFileSync(join(wtPath, 'extra.txt'), 'payload')

    const res = await removeWorktreeDirectoryNonBlocking(wtPath, repoDir, {
      preferRenameAside: true,
      deregisterIfStopped: true,
      awaitBackgroundDelete: true,
    })

    expect(res.code).toBe(0)
    expect(res.renamedAside).toBe(true)
    expect(existsSync(wtPath)).toBe(false)
    const leftover = readdirSync(worktreesRoot).filter(n =>
      n.includes('.removing-'),
    )
    expect(leftover).toEqual([])

    const lifecycleSrc = readFileSync(
      join(SRC_ROOT, 'utils/worktree/sessionLifecycle.ts'),
      'utf8',
    )
    expect(lifecycleSrc).toContain('awaitBackgroundDelete: true')
  })

  test('cleanupStaleAgentWorktrees sweeps orphaned .*.removing-<8hex> directories older than cutoff while sparing fresh ones and symlinks', async () => {
    const repoDir = makeTempDir('p2a-wt-reap-')
    execFileSync('git', ['init', '-b', 'main'], {
      cwd: repoDir,
      stdio: 'ignore',
    })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: repoDir,
      stdio: 'ignore',
    })
    execFileSync('git', ['config', 'user.name', 'Test'], {
      cwd: repoDir,
      stdio: 'ignore',
    })
    writeFileSync(join(repoDir, 'README.md'), 'hello\n')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], {
      cwd: repoDir,
      stdio: 'ignore',
    })

    const worktreesRoot = join(repoDir, '.claude', 'worktrees')
    mkdirSync(worktreesRoot, { recursive: true })

    const oldOrphan = join(worktreesRoot, '.my-wt.removing-deadbeef')
    mkdirSync(oldOrphan, { recursive: true })
    writeFileSync(join(oldOrphan, 'file.txt'), 'stale')
    const past = new Date(Date.now() - 60_000)
    utimesSync(oldOrphan, past, past)

    const freshOrphan = join(worktreesRoot, '.active-wt.removing-cafebabe')
    mkdirSync(freshOrphan, { recursive: true })

    const outsideTarget = makeTempDir('p2a-outside-')
    const symlinkOrphan = join(worktreesRoot, '.sym-wt.removing-12345678')
    symlinkSync(outsideTarget, symlinkOrphan)

    const prevCwd = getCwd()
    setCwd(repoDir)
    try {
      const removedCount = await cleanupStaleAgentWorktrees(
        new Date(Date.now() - 10_000),
      )
      expect(removedCount).toBe(1)
      expect(existsSync(oldOrphan)).toBe(false)
      expect(existsSync(freshOrphan)).toBe(true)
      expect(existsSync(outsideTarget)).toBe(true)
    } finally {
      setCwd(prevCwd)
    }
  })
})

// ---------------------------------------------------------------------------
// #23: claude rm flags + claude stop name lookup & state.json terminal write
// ---------------------------------------------------------------------------

describe('#23 claude rm flags, claude stop name lookup & state.json terminal write, and cli.tsx dispatch', () => {
  const SHA40 = 'a'.repeat(40)
  const DIGEST32 = 'b'.repeat(32)

  test('parseRmArgs & rmHandler parse --discard-unpushed (@ and :) and --force-remove-worktree', async () => {
    const parsedAt = parseRmArgs([
      'abcd1234',
      '--discard-unpushed',
      `${SHA40}@${DIGEST32}`,
      '--force-remove-worktree',
      DIGEST32,
    ])
    expect(parsedAt.error).toBeUndefined()
    expect(parsedAt.target).toBe('abcd1234')
    expect(parsedAt.discardUnpushed).toEqual({
      headSha: SHA40,
      worktreeDigest: DIGEST32,
    })
    expect(parsedAt.forceRemoveWorktree).toBe(DIGEST32)

    const parsedColon = parseRmArgs([
      `--discard-unpushed=${SHA40}:${DIGEST32}`,
      'abcd1234',
    ])
    expect(parsedColon.error).toBeUndefined()
    expect(parsedColon.target).toBe('abcd1234')
    expect(parsedColon.discardUnpushed).toEqual({
      headSha: SHA40,
      worktreeDigest: DIGEST32,
    })

    const parsedBad = parseRmArgs([
      'abcd1234',
      '--discard-unpushed',
      'bad-value',
    ])
    expect(parsedBad.error).toContain('--discard-unpushed')

    const calls: Array<{ short: string; opts: unknown }> = []
    const out: string[] = []
    const err: string[] = []
    const prevExit = process.exitCode
    process.exitCode = 0
    try {
      await rmHandler(
        'abcd',
        [
          '--discard-unpushed',
          `${SHA40}@${DIGEST32}`,
          '--force-remove-worktree',
          DIGEST32,
        ],
        {
          resolvePrefix: async () => ({ ok: true, short: 'abcd1234' }),
          readState: () => null,
          deleteJob: async (short, opts) => {
            calls.push({ short, opts })
            return { removed: true }
          },
          writeStdout: s => out.push(s),
          writeStderr: s => err.push(s),
        },
      )
      expect(process.exitCode).toBe(0)
      expect(err).toEqual([])
      expect(calls).toEqual([
        {
          short: 'abcd1234',
          opts: {
            force: true,
            discardUnpushed: { headSha: SHA40, worktreeDigest: DIGEST32 },
            forceRemoveWorktree: DIGEST32,
          },
        },
      ])
    } finally {
      process.exitCode = prevExit ?? 0
    }
  })

  test('stopBgJobHandler resolves by session name and writes terminal stopped state to state.json', async () => {
    const writtenStates: Array<{ short: string; state: BgJobState }> = []
    const out: string[] = []
    const err: string[] = []
    const activeState: BgJobState = {
      state: 'working',
      detail: 'running tools',
      tempo: 'active',
      intent: 'fix auth',
      name: 'auth-refactor',
      sessionId: randomUUID(),
      cwd: '/tmp/repo',
      template: 'default',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:01.000Z',
      firstTerminalAt: null,
      output: null,
      children: null,
      respawnFlags: [],
      needs: 'waiting',
      inFlight: { tasks: 1, queued: 0, kinds: ['bash'] },
    }
    const prevExit = process.exitCode
    process.exitCode = 0
    try {
      await stopBgJobHandler('auth-refactor', {
        resolvePrefix: async () => ({ ok: false, kind: 'none', matches: [] }),
        listAllJobs: async () => [{ short: 'deadbeef', state: activeState }],
        readState: () => activeState,
        killJob: async short => {
          expect(short).toBe('deadbeef')
          return { confirmed: true }
        },
        writeState: (short, next) => {
          writtenStates.push({ short, state: next })
        },
        writeStdout: s => out.push(s),
        writeStderr: s => err.push(s),
      })

      expect(process.exitCode).toBe(0)
      expect(out.join('')).toContain('stopped deadbeef')
      expect(err.join('')).toContain('Session deadbeef')
      expect(writtenStates).toHaveLength(1)
      expect(writtenStates[0]!.short).toBe('deadbeef')
      expect(writtenStates[0]!.state.state).toBe('stopped')
      expect(writtenStates[0]!.state.detail).toBe('stopped')
      expect(writtenStates[0]!.state.tempo).toBe('idle')
      expect(writtenStates[0]!.state.needs).toBeUndefined()
      expect(writtenStates[0]!.state.block).toBeUndefined()
      expect(writtenStates[0]!.state.inFlight).toBeUndefined()
      expect(writtenStates[0]!.state.firstTerminalAt).toBeTruthy()
    } finally {
      process.exitCode = prevExit ?? 0
    }
  })

  test('cli.tsx forwards full bgRestArgs to rmHandler and omits false [deprecated] warning on attach/logs/kill', () => {
    const cliSrc = readFileSync(join(SRC_ROOT, 'entrypoints/cli.tsx'), 'utf8')
    expect(cliSrc).toContain(
      'await bg.rmHandler(bgRestArgs[0], bgRestArgs.slice(1))',
    )
    expect(cliSrc).not.toContain('if (!isRm && !isRespawn && !isStop)')
    const mainSrc = readFileSync(join(SRC_ROOT, 'daemon/main.ts'), 'utf8')
    expect(mainSrc).toContain('await bg.rmHandler(args[1], args.slice(2))')
  })
})

// ---------------------------------------------------------------------------
// #34: Bridge & Daemon Timer/Memory Leaks
// ---------------------------------------------------------------------------

describe('#34 Bridge TranscriptUploadAckBarrier & Daemon BgWorker timer/memory leaks', () => {
  test('TranscriptUploadAckBarrier removes timed-out waiters, bounds acceptedSessionIds, and isolates shared barrier per HostSlot', async () => {
    const barrier = new TranscriptUploadAckBarrier(3)

    // Timed-out waiter is spliced out instead of leaking in this.waiters
    const timedOut = await barrier.waitForTranscriptUploadAccepted(
      'sess-timeout',
      10,
    )
    expect(timedOut).toBe(false)
    expect(barrier.pendingWaiterCount('sess-timeout')).toBe(0)
    expect(barrier.pendingWaiterCount()).toBe(0)

    // Bounded LRU eviction on acceptedSessionIds
    barrier.noteTranscriptUploadAccepted('s1')
    barrier.noteTranscriptUploadAccepted('s2')
    barrier.noteTranscriptUploadAccepted('s3')
    barrier.noteTranscriptUploadAccepted('s4')
    expect(barrier.acceptedSessionCount()).toBe(3)
    expect(barrier.transcriptUploadAccepted('s1')).toBe(false)
    expect(barrier.transcriptUploadAccepted('s2')).toBe(true)
    expect(barrier.transcriptUploadAccepted('s4')).toBe(true)

    // HostSlot isolation for sharedTranscriptUploadBarrier
    await runWithNewHostSession({}, async () => {
      sharedTranscriptUploadBarrier.noteTranscriptUploadAccepted('host-a-only')
      expect(
        sharedTranscriptUploadBarrier.transcriptUploadAccepted('host-a-only'),
      ).toBe(true)

      await runWithNewHostSession({}, async () => {
        expect(
          sharedTranscriptUploadBarrier.transcriptUploadAccepted('host-a-only'),
        ).toBe(false)
        sharedTranscriptUploadBarrier.noteTranscriptUploadAccepted(
          'host-b-only',
        )
        expect(
          sharedTranscriptUploadBarrier.transcriptUploadAccepted('host-b-only'),
        ).toBe(true)
      })

      expect(
        sharedTranscriptUploadBarrier.transcriptUploadAccepted('host-b-only'),
      ).toBe(false)
    })
  })

  test('BgWorker.resizeForRepaint cleanup cancels nested 30ms & 15ms signalPtyPgrp timers and guards process.kill after stop', async () => {
    const resizeCalls: Array<[number, number]> = []
    type TestBgWorkerStub = {
      ptyCols: number
      ptyRows: number
      workerReady: boolean
      attachers: Set<unknown>
      pty:
        | { resize: (c: number, r: number) => void; dispose: () => void }
        | undefined
      record: { pid: number }
      phase: { kind: string }
      pendingRepaintTimers: Set<ReturnType<typeof setTimeout>>
      rv: undefined
      onRepaintDone: { subscribe: () => () => void }
      backoffTimer: null
      clearLiveness: () => void
      transitionTo: () => boolean
      resizeForRepaint: BgWorker['resizeForRepaint']
      stop: BgWorker['stop']
    }
    const worker = Object.create(BgWorker.prototype) as TestBgWorkerStub
    worker.ptyCols = 80
    worker.ptyRows = 24
    worker.workerReady = true
    worker.attachers = new Set()
    worker.pty = {
      resize: (c, r) => resizeCalls.push([c, r]),
      dispose: () => {},
    }
    worker.record = { pid: 999_999_999 }
    worker.phase = { kind: 'running' }
    worker.pendingRepaintTimers = new Set()
    worker.rv = undefined
    worker.onRepaintDone = { subscribe: () => () => {} }
    worker.backoffTimer = null
    worker.clearLiveness = () => {}
    worker.transitionTo = () => true

    // Trigger size-changed resizeForRepaint and immediately cancel before 50ms/30ms/15ms timers fire
    const cancel = worker.resizeForRepaint(100, 30)
    expect(worker.pendingRepaintTimers.size).toBeGreaterThan(0)
    cancel()
    expect(worker.pendingRepaintTimers.size).toBe(0)

    const callsAfterCancel = resizeCalls.length
    await new Promise(resolve => setTimeout(resolve, 110))
    // Neither the 50ms shrink nor the nested 30ms restore should have fired
    expect(resizeCalls.length).toBe(callsAfterCancel)

    // Schedule again, then simulate stop() before timers fire — all pending timers cleared
    worker.resizeForRepaint(100, 30)
    expect(worker.pendingRepaintTimers.size).toBeGreaterThan(0)
    worker.stop()
    expect(worker.pendingRepaintTimers.size).toBe(0)
  })
})

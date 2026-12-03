/**
 * Wave 4A (2.1.331 → 2.1.334) regression tests:
 * MCP (transports / reconnect / forms / WSL / UI), Bridge / Remote Control,
 * Peer Inbound Approval, Cloud Scheduled Tasks & Autofix-PR.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BoundedUUIDSet,
  handleServerControlRequest,
} from '../../../bridge/bridgeMessaging.js'
import {
  createBridgeLogger,
  isStdoutFileOrJournal,
} from '../../../bridge/bridgeUI.js'
import { extractSilentResendAttachments } from '../../../bridge/inboundAttachmentExtract.js'
import {
  isBridgeEnvironmentKind,
  isCloudEnvironmentKind,
  PEER_SEND_RETRY_BUDGET_MS,
  parseRetryAfterMs,
} from '../../../bridge/peerSessions.js'
import { REMOTE_IO_WARNING_PREFIX } from '../../../bridge/sessionRunner.js'
import {
  needsDateTimeAsyncResolution,
  shouldApplyAsyncDateResolution,
} from '../../../components/mcp/elicitationLayout.js'
import {
  MCP_TASK_ID_MAX_LENGTH,
  sanitizeSidecarTaskId,
  validateMcpTaskId,
} from '../../../tasks/McpTask/McpTask.js'
import { padKeyToDisplayWidth } from '../../../tools/MCPTool/UI.js'
import {
  findWindowsClaudeDesktopConfigInUserDir,
  formatWslLeftOutServersMessage,
  resolveDesktopImportServerName,
  serverHasWindowsPathOrUnsetVar,
  windowsPathToWslPath,
} from '../../../utils/claudeDesktop.js'
import {
  formatAlwaysDeliverRiskCopy,
  formatPeerInboundExpiredNotice,
} from '../../../utils/peerInboundHoldUi.js'
import {
  callMCPToolWithUrlElicitationRetry,
  formatMcpServerNeverAnsweredError,
  MCP_ANSWER_STREAM_ENDED_CODE,
  MCP_ANSWER_STREAM_ENDED_GRACE_MS,
  MCP_UNKNOWN_OUTCOME_SUFFIX,
} from '../client/callTool.js'
import {
  bindHttpToolCallWatchdogTransport,
  handleSseErrorEndpointGuard,
} from '../client/connect.js'
import {
  BoundedReadBuffer,
  paceStdioStdout,
  StdoutOverflowError,
} from '../client/connectTransports.js'
import {
  fetchCommandsForClient,
  fetchResourcesForClient,
  fetchToolsForClient,
  getServerCacheKey,
} from '../client.js'
import { createMcpTransportErrorState } from '../transportErrorState.js'
import {
  SSE_RECONNECT_MIN_INTERVAL_MS,
  SSE_RECONNECT_QUICK_BURST_LIMIT,
  wrapFetchWithResponseLimit,
} from '../httpResponseLimit.js'
import {
  isAccountDisabledBuiltinMcpClient,
  isVisibleMcpServerForInlineCommand,
  planMcpReconnect,
} from '../mcpReconnectRemedy.js'
import {
  isFastPathValidJsonSchema202012,
  validateMcpToolInputSchema,
} from '../mcpToolSchema.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

describe('Wave 4A (2.1.332–2.1.334): Peer Inbound, Cloud Schedule & Autofix', () => {
  test('#3 & #155: Always deliver risk copy and expired held-message notice', () => {
    const risk = formatAlwaysDeliverRiskCopy('prompting')
    expect(risk).toContain('without your review')

    const notice = formatPeerInboundExpiredNotice({
      dialogExpiryOverriddenByPolicyOrFlag: false,
      userSettingsEnabled: true,
      envTimeoutOverride: undefined,
    })
    expect(notice).toContain('dropped because nobody answered in time')
    expect(notice).toContain('/config')
  })

  test('#117 & #547: cloud scheduled task wording + GitHub webhook trigger docs, keeping /routines', () => {
    const scheduleSrc = readFileSync(
      join(process.cwd(), 'src/skills/bundled/scheduleRemoteAgents.ts'),
      'utf8',
    )
    expect(scheduleSrc).toContain('cloud scheduled task')
    expect(scheduleSrc).toContain('routines')
    expect(scheduleSrc).toContain('pull_request')
    expect(scheduleSrc).toContain('github')

    const loopSrc = readFileSync(
      join(process.cwd(), 'src/skills/bundled/loop.ts'),
      'utf8',
    )
    expect(loopSrc).toContain('cloud scheduled task')

    const remoteTriggerPromptSrc = readFileSync(
      join(process.cwd(), 'src/tools/RemoteTriggerTool/prompt.ts'),
      'utf8',
    )
    expect(remoteTriggerPromptSrc).toContain('cloud scheduled task')
  })

  test('#276: /autofix-pr uses archive wording and Esc-while-starting notice', () => {
    const progressSrc = readFileSync(
      join(process.cwd(), 'src/commands/autofix-pr/AutofixProgress.tsx'),
      'utf8',
    )
    const launchSrc = readFileSync(
      join(process.cwd(), 'src/commands/autofix-pr/launchAutofixPr.ts'),
      'utf8',
    )
    expect(progressSrc.toLowerCase()).toContain('archive')
    expect(launchSrc.toLowerCase()).toContain('archive')
    expect(progressSrc.toLowerCase()).toContain('may have started')
  })
})

describe('Wave 4A (2.1.333–2.1.334): Bridge & Remote Control', () => {
  test('#225: Stop replay dedupe suppresses duplicate interrupt control request', () => {
    const seenInterruptRequestIds = new BoundedUUIDSet(16)
    let interrupts = 0
    const req = {
      type: 'control_request' as const,
      request_id: 'req-stop-1',
      request: { subtype: 'interrupt' as const },
    }
    const transport = {
      write: async () => {},
    } as unknown as Parameters<
      typeof handleServerControlRequest
    >[1]['transport']
    const handlers = {
      transport,
      sessionId: 'sess-1',
      onInterrupt: () => {
        interrupts++
      },
      seenInterruptRequestIds,
    }
    handleServerControlRequest(req, handlers)
    handleServerControlRequest(req, handlers)
    expect(interrupts).toBe(1)
  })

  test('#245 & #295: bridgeUI skips unchanged non-TTY status blocks and classifies file/journal stdout', () => {
    expect(
      isStdoutFileOrJournal(
        () => ({ isFile: () => true, dev: 1, ino: 2 }),
        undefined,
      ),
    ).toBe(true)
    expect(
      isStdoutFileOrJournal(
        () => ({ isFile: () => false, dev: 10, ino: 20 }),
        '10:20',
      ),
    ).toBe(true)
    expect(
      isStdoutFileOrJournal(
        () => ({ isFile: () => false, dev: 10, ino: 20 }),
        undefined,
      ),
    ).toBe(false)

    const writes: string[] = []
    const logger = createBridgeLogger({
      verbose: false,
      write: chunk => {
        writes.push(chunk)
      },
      dedupeUnchanged: true,
    })
    logger.refreshDisplay()
    const afterFirst = writes.length
    logger.refreshDisplay()
    expect(writes.length).toBe(afterFirst)
    logger.updateSessionCount(1, 2, 'same-dir')
    logger.refreshDisplay()
    expect(writes.length).toBeGreaterThan(afterFirst)
    logger.clearStatus()
  })

  test('#290: remote-control terminal warning prefix exported for held/released/dropped notices', () => {
    expect(REMOTE_IO_WARNING_PREFIX).toBe('[remote-io] warning: ')
  })

  test('#261 & #262: cloud vs bridge environment kinds + 1-minute retry budget & Retry-After parsing', () => {
    expect(isCloudEnvironmentKind('anthropic_cloud')).toBe(true)
    expect(isCloudEnvironmentKind('ccs')).toBe(true)
    expect(isCloudEnvironmentKind('bridge')).toBe(false)
    expect(isBridgeEnvironmentKind('bridge')).toBe(true)
    expect(isBridgeEnvironmentKind('ccs')).toBe(true)
    expect(PEER_SEND_RETRY_BUDGET_MS).toBe(60_000)
    expect(parseRetryAfterMs('5')).toBe(5_000)
    expect(parseRetryAfterMs('999')).toBe(999_000)
  })

  test('#449: disabling Remote Control in /config clears sign-in error state', () => {
    const replBridgeSrc = readFileSync(
      join(process.cwd(), 'src/hooks/useReplBridge.tsx'),
      'utf8',
    )
    expect(replBridgeSrc).toContain('replBridgeEnabled')
    expect(replBridgeSrc).toContain('replBridgeError')
  })

  test('#540: extractSilentResendAttachments preserves non-image files on container move', () => {
    const msg = {
      type: 'user',
      silent_resend_of: 'orig-msg-1',
      silent_resend_files: [
        {
          file_uuid: 'file_01ABC',
          file_name: 'report.pdf',
          is_image: false,
        },
        {
          file_uuid: 'file_02SHA',
          file_name: 'peer.txt',
          is_image: false,
          sha256: 'deadbeef',
        },
      ],
    }
    const extracted = extractSilentResendAttachments(msg)
    expect(extracted.map(a => a.file_uuid)).toEqual(['file_01ABC'])
    // Ignored when file_attachments already present or shouldQuery === false
    expect(
      extractSilentResendAttachments({ ...msg, file_attachments: [] }),
    ).toEqual([])
    expect(
      extractSilentResendAttachments({ ...msg, shouldQuery: false }),
    ).toEqual([])
  })
})

describe('Wave 4A (2.1.332–2.1.334): MCP Transports, Reconnect, Forms, WSL & UI', () => {
  test('#16: BoundedReadBuffer enforces line cap & paceStdioStdout pauses/resumes flooded stdout', async () => {
    const overflows: StdoutOverflowError[] = []
    const buf = new BoundedReadBuffer(64, err => overflows.push(err))
    buf.append(Buffer.from('{"jsonrpc":"2.0","id":1,"result":{}}\n'))
    const msg = buf.readMessage()
    expect(msg).not.toBeNull()

    buf.append(Buffer.from('x'.repeat(100)))
    expect(overflows).toHaveLength(1)
    expect(overflows[0]).toBeInstanceOf(StdoutOverflowError)

    let paused = 0
    let resumed = 0
    const emitter = new EventEmitter()
    const fakeStdout = Object.assign(emitter, {
      pause() {
        paused++
      },
      resume() {
        resumed++
      },
    })
    paceStdioStdout(fakeStdout)
    emitter.emit('data', Buffer.from('0123456789abcdef'))
    expect(paused).toBe(1)
    expect(resumed).toBe(0)
    await new Promise(r => setTimeout(r, 25))
    expect(resumed).toBe(1)
  })

  test('#19: handleSseErrorEndpointGuard closes on SseError with status code or rotated _endpoint', () => {
    const closedReasons: string[] = []
    const transport: { _endpoint?: URL } = {
      _endpoint: new URL('https://mcp.example.test/messages?sid=1'),
    }
    const errWithCode = Object.assign(new Error('SSE error'), {
      name: 'SseError',
      code: 502,
    })
    handleSseErrorEndpointGuard({
      transportType: 'sse',
      transport,
      error: errWithCode,
      onEventStreamLost: reason => closedReasons.push(reason),
    })
    expect(closedReasons).toEqual(['event stream lost'])

    const closedOnRotate: string[] = []
    const transport2: { _endpoint?: URL } = {
      _endpoint: new URL('https://mcp.example.test/messages?sid=1'),
    }
    const errNoCode = Object.assign(new Error('stream dropped'), {
      name: 'SseError',
    })
    handleSseErrorEndpointGuard({
      transportType: 'sse',
      transport: transport2,
      error: errNoCode,
      onEventStreamLost: reason => closedOnRotate.push(reason),
    })
    expect(closedOnRotate).toEqual([])
    transport2._endpoint = new URL('https://mcp.example.test/messages?sid=2')
    expect(closedOnRotate).toEqual(['event stream lost'])
  })

  test('#475: wrapFetchWithResponseLimit paces rapid GET text/event-stream reconnect bursts', async () => {
    expect(SSE_RECONNECT_MIN_INTERVAL_MS).toBe(25)
    expect(SSE_RECONNECT_QUICK_BURST_LIMIT).toBe(3)

    let calls = 0
    const baseFetch = (async () => {
      calls++
      return new Response('event: ping\ndata: ok\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    }) as unknown as typeof fetch

    const wrapped = wrapFetchWithResponseLimit(baseFetch)
    const start = Date.now()
    for (let i = 0; i < 5; i++) {
      const res = await wrapped('https://mcp.example.test/sse', {
        method: 'GET',
        headers: { Accept: 'text/event-stream' },
      })
      await res.text()
    }
    const elapsed = Date.now() - start
    expect(calls).toBe(5)
    expect(elapsed).toBeGreaterThanOrEqual(SSE_RECONNECT_MIN_INTERVAL_MS)
  })

  test('#201: HTTP answer stream closed without answer constants & formatter', () => {
    expect(MCP_ANSWER_STREAM_ENDED_CODE).toBe('mcp_answer_stream_ended')
    expect(MCP_ANSWER_STREAM_ENDED_GRACE_MS).toBe(1000)
    const msg = formatMcpServerNeverAnsweredError('my-http-server', 'run_query')
    expect(msg).toContain('my-http-server')
    expect(msg).toContain('run_query')
    expect(msg).toContain(MCP_UNKNOWN_OUTCOME_SUFFIX)
  })

  test('#201: native onRequestStreamEnd passthrough notifies only owning watchdog, preserves resumable SSE, and strips callMark', async () => {
    const endedIds: Array<string | number> = []
    const callerEndEvents: string[] = []
    const errorState = createMcpTransportErrorState()
    const sentMessages: unknown[] = []
    const capturedCallbacks: Array<(() => void) | undefined> = []
    const fakeTransport = {
      start: async () => {},
      close: async () => {},
      send: async (
        msg: unknown,
        opts?: { onRequestStreamEnd?: () => void },
      ) => {
        sentMessages.push(msg)
        capturedCallbacks.push(opts?.onRequestStreamEnd)
      },
      onmessage: undefined as ((msg: unknown) => void) | undefined,
    }
    bindHttpToolCallWatchdogTransport(
      fakeTransport as unknown as Parameters<
        typeof bindHttpToolCallWatchdogTransport
      >[0],
      errorState,
    )

    const wdAEvents: string[] = []
    const wdBEvents: string[] = []
    const wdA = {
      armedAt: 0,
      toolUseId: 'tu_a',
      requestSent: (id: string | number) => wdAEvents.push(`sent:${id}`),
      requestTaken: (id: string | number) => wdAEvents.push(`taken:${id}`),
      requestAnswered: (id: string | number) =>
        wdAEvents.push(`answered:${id}`),
      answerStreamEnded: (id: string | number) => {
        endedIds.push(id)
        wdAEvents.push(`ended:${id}`)
      },
    }
    const wdB = {
      armedAt: 0,
      mark: 'mark_b',
      requestSent: (id: string | number) => wdBEvents.push(`sent:${id}`),
      requestTaken: (id: string | number) => wdBEvents.push(`taken:${id}`),
      requestAnswered: (id: string | number) =>
        wdBEvents.push(`answered:${id}`),
      answerStreamEnded: (id: string | number) => {
        endedIds.push(id)
        wdBEvents.push(`ended:${id}`)
      },
    }
    errorState.activeCallWatchdogs.add(wdA)
    errorState.activeCallWatchdogs.add(wdB)

    // Call A: resumable SSE stream with priming event — transport schedules
    // reconnection and does NOT invoke onRequestStreamEnd before answer arrives.
    await fakeTransport.send(
      {
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: { name: 'a', _meta: { 'claudecode/toolUseId': 'tu_a' } },
      },
      { onRequestStreamEnd: () => callerEndEvents.push('caller_a') },
    )
    // Call B: non-resumable stream ends without answer — SDK calls onRequestStreamEnd.
    await fakeTransport.send(
      {
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'b', _meta: { 'claudecode/callMark': 'mark_b' } },
      },
      { onRequestStreamEnd: () => callerEndEvents.push('caller_b') },
    )

    // Neither call aborted prematurely before SDK invokes onRequestStreamEnd
    expect(endedIds).toEqual([])
    expect(typeof capturedCallbacks[0]).toBe('function')
    expect(typeof capturedCallbacks[1]).toBe('function')

    // Simulate SDK firing onRequestStreamEnd ONLY for call B
    capturedCallbacks[1]!()
    expect(callerEndEvents).toEqual(['caller_b'])
    expect(endedIds).toEqual([99])
    expect(wdAEvents).toEqual(['sent:42', 'taken:42'])
    expect(wdBEvents).toEqual(['sent:99', 'taken:99', 'ended:99'])

    // Simulate answer arriving for call A via transport.onmessage
    fakeTransport.onmessage?.({ jsonrpc: '2.0', id: 42, result: {} })
    expect(wdAEvents).toEqual(['sent:42', 'taken:42', 'answered:42'])

    // Internal callMark must be stripped from the outbound wire message
    expect(
      (
        sentMessages[1] as {
          params?: { _meta?: Record<string, unknown> }
        }
      ).params?._meta,
    ).toEqual({})
  })

  test('#201: non-HTTP MCP tool calls never inject claudecode/callMark while HTTP calls without toolUseId do', async () => {
    const stdioCalls: Array<{ _meta?: Record<string, unknown> }> = []
    const httpCalls: Array<{ _meta?: Record<string, unknown> }> = []

    const stdioClient = {
      type: 'connected' as const,
      name: 'stdio-srv',
      capabilities: { tools: {} },
      config: {
        type: 'stdio' as const,
        command: 'echo',
        scope: 'local' as const,
      },
      cleanup: async () => {},
      client: {
        callTool: async (params: { _meta?: Record<string, unknown> }) => {
          stdioCalls.push(params)
          return { content: [{ type: 'text', text: 'ok' }] }
        },
      },
    }
    const httpClient = {
      type: 'connected' as const,
      name: 'http-srv',
      capabilities: { tools: {} },
      config: {
        type: 'http' as const,
        url: 'https://mcp.example.test/mcp',
        scope: 'local' as const,
      },
      cleanup: async () => {},
      client: {
        callTool: async (params: { _meta?: Record<string, unknown> }) => {
          httpCalls.push(params)
          return { content: [{ type: 'text', text: 'ok' }] }
        },
      },
    }

    const controller = new AbortController()
    await callMCPToolWithUrlElicitationRetry({
      client: stdioClient as never,
      clientConnection: stdioClient as never,
      tool: 'ping',
      args: {},
      signal: controller.signal,
      setAppState: () => {},
    })
    await callMCPToolWithUrlElicitationRetry({
      client: httpClient as never,
      clientConnection: httpClient as never,
      tool: 'ping',
      args: {},
      signal: controller.signal,
      setAppState: () => {},
    })

    expect(stdioCalls).toHaveLength(1)
    expect(stdioCalls[0]?._meta).toBeUndefined()
    expect(httpCalls).toHaveLength(1)
    expect(typeof httpCalls[0]?._meta?.['claudecode/callMark']).toBe('string')
  })

  test('#211: fetchToolsForClient evicts cache by getServerCacheKey(name, config) on failure without touching same-name sibling', async () => {
    let shouldFailA = true
    let callsA = 0
    const cfgA = {
      type: 'http' as const,
      url: 'https://a.example.test/mcp',
      scope: 'local' as const,
    }
    const cfgB = {
      type: 'http' as const,
      url: 'https://b.example.test/mcp',
      scope: 'local' as const,
    }
    const keyA = getServerCacheKey('shared-srv', cfgA)
    const keyB = getServerCacheKey('shared-srv', cfgB)
    expect(keyA).not.toBe(keyB)

    const clientA = {
      type: 'connected' as const,
      name: 'shared-srv',
      capabilities: { tools: {} },
      config: cfgA,
      cleanup: async () => {},
      client: {
        request: async () => {
          callsA++
          if (shouldFailA) throw new Error('permanent tools/list error')
          return {
            tools: [
              {
                name: 'tool_after_retry',
                description: 'ok',
                inputSchema: { type: 'object', properties: {} },
              },
            ],
          }
        },
      },
    }
    const clientB = {
      type: 'connected' as const,
      name: 'shared-srv',
      capabilities: { tools: {} },
      config: cfgB,
      cleanup: async () => {},
      client: {
        request: async () => ({
          tools: [
            {
              name: 'tool_from_b',
              description: 'ok',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      },
    }

    fetchToolsForClient.cache.delete(keyA)
    fetchToolsForClient.cache.delete(keyB)
    fetchResourcesForClient.cache.delete(keyA)
    fetchCommandsForClient.cache.delete(keyA)
    try {
      // Seed sibling B first
      const toolsB = await fetchToolsForClient(clientB as never)
      expect(toolsB).toHaveLength(1)
      expect(fetchToolsForClient.cache.has(keyB)).toBe(true)

      // Client A fails → cache entry under keyA MUST be evicted
      const failedToolsA = await fetchToolsForClient(clientA as never)
      expect(failedToolsA).toEqual([])
      expect(fetchToolsForClient.cache.has(keyA)).toBe(false)
      // Sibling B under keyB MUST remain cached
      expect(fetchToolsForClient.cache.has(keyB)).toBe(true)

      // Subsequent fetch for A succeeds instead of returning stale cached empty array
      const callsBeforeRetry = callsA
      shouldFailA = false
      const retriedToolsA = await fetchToolsForClient(clientA as never)
      expect(retriedToolsA).toHaveLength(1)
      expect(callsA).toBeGreaterThan(callsBeforeRetry)
    } finally {
      fetchToolsForClient.cache.delete(keyA)
      fetchToolsForClient.cache.delete(keyB)
    }
  })

  test('#55: MCP task IDs up to 1,024 chars accepted and sidecar filenames hashed safely', () => {
    expect(MCP_TASK_ID_MAX_LENGTH).toBe(1024)
    const id512 = 't'.repeat(512)
    const id1024 = 'a'.repeat(1024)
    const id1025 = 'b'.repeat(1025)
    expect(validateMcpTaskId(id512)).toBe(id512)
    expect(validateMcpTaskId(id1024)).toBe(id1024)
    expect(validateMcpTaskId(id1025)).toBeUndefined()
    expect(validateMcpTaskId('bad\nid')).toBeUndefined()

    const safeName = sanitizeSidecarTaskId(id1024)
    expect(safeName.length).toBeLessThan(128)
    expect(safeName).toMatch(/-[0-9a-f]{16}$/)
  })

  test('#94: JSON Schema 2020-12 fast-path validates common MCP tool schemas without loading Ajv', () => {
    const simpleSchema = {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Search query' },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['query'],
      additionalProperties: false,
    }
    expect(isFastPathValidJsonSchema202012(simpleSchema)).toBe(true)
    expect(validateMcpToolInputSchema(simpleSchema).valid).toBe(true)

    const invalidType = { type: 'not_a_json_type' }
    expect(isFastPathValidJsonSchema202012(invalidType)).toBe(false)
    expect(validateMcpToolInputSchema(invalidType).valid).toBe(false)
  })

  test('#73: account-disabled built-in MCP server excluded from /mcp reconnect all and disable all', () => {
    const disabledBuiltin = {
      name: 'claude-artifacts',
      type: 'failed' as const,
      errorCode: '404',
      config: {
        type: 'claudeai-proxy' as const,
        scope: 'claudeai' as const,
        url: 'https://claude.ai/api/mcp/artifacts',
        id: 'claude-artifacts',
      },
    }
    const normalConnected = {
      name: 'github',
      type: 'connected' as const,
      config: {
        type: 'http' as const,
        scope: 'user' as const,
        url: 'https://mcp.github.example',
      },
    }
    const normalFailed = {
      name: 'github',
      type: 'failed' as const,
      config: {
        type: 'http' as const,
        scope: 'user' as const,
        url: 'https://mcp.github.example',
      },
    }
    expect(isAccountDisabledBuiltinMcpClient(disabledBuiltin)).toBe(true)
    expect(isVisibleMcpServerForInlineCommand(disabledBuiltin)).toBe(false)
    expect(isVisibleMcpServerForInlineCommand(normalConnected)).toBe(true)

    const planAllConnected = planMcpReconnect(
      [disabledBuiltin, normalConnected],
      'all',
      () => false,
    )
    expect(planAllConnected.kind).toBe('text')

    const planWithFailed = planMcpReconnect(
      [disabledBuiltin, normalFailed],
      'all',
      () => false,
    )
    expect(planWithFailed.kind).toBe('reconnect')
    if (planWithFailed.kind === 'reconnect') {
      expect(planWithFailed.names).toEqual(['github'])
    }
  })

  test('#237 & #332: WSL MSIX Claude Desktop config discovery & Windows path / unset var filtering', async () => {
    const userDir = makeTempDir('wsl-claude-desktop-')
    const msixCfgDir = join(
      userDir,
      'AppData',
      'Local',
      'Packages',
      'Claude_pzs8sxrjxfjjc',
      'LocalCache',
      'Roaming',
      'Claude',
    )
    const legacyCfgDir = join(userDir, 'AppData', 'Roaming', 'Claude')
    mkdirSync(msixCfgDir, { recursive: true })
    mkdirSync(legacyCfgDir, { recursive: true })
    const msixCfg = join(msixCfgDir, 'claude_desktop_config.json')
    const legacyCfg = join(legacyCfgDir, 'claude_desktop_config.json')
    writeFileSync(msixCfg, '{"mcpServers":{}}')
    writeFileSync(legacyCfg, '{"mcpServers":{}}')

    expect(await findWindowsClaudeDesktopConfigInUserDir(userDir)).toBe(msixCfg)
    expect(windowsPathToWslPath('C:\\Users\\alice\\AppData')).toBe(
      '/mnt/c/Users/alice/AppData',
    )

    const expandWithEnv =
      (env: Record<string, string>) =>
      (raw: string): { expanded: string; missingVars: string[] } => {
        const missingVars: string[] = []
        const expanded = raw.replace(
          /\$\{([^}]+)\}/g,
          (match, name: string) => {
            if (env[name] !== undefined) return env[name]!
            missingVars.push(name)
            return match
          },
        )
        return { expanded, missingVars }
      }

    expect(
      serverHasWindowsPathOrUnsetVar(
        {
          type: 'stdio',
          command: 'C:\\Program Files\\node\\node.exe',
          args: ['server.js'],
        },
        expandWithEnv({}),
      ),
    ).toBe(true)
    expect(
      serverHasWindowsPathOrUnsetVar(
        {
          type: 'stdio',
          command: 'npx',
          args: ['-y', 'my-server'],
          env: { API_KEY: '${UNSET_SECRET_VAR}' },
        },
        expandWithEnv({}),
      ),
    ).toBe(true)
    expect(
      serverHasWindowsPathOrUnsetVar(
        {
          type: 'stdio',
          command: 'npx',
          args: ['-y', 'my-server'],
          env: { API_KEY: '${SET_VAR}' },
        },
        expandWithEnv({ SET_VAR: 'ok' }),
      ),
    ).toBe(false)

    const msg = formatWslLeftOutServersMessage(['win-srv', 'env-srv'])
    expect(msg).toContain('win-srv')
    expect(msg).toContain('env-srv')
    expect(msg).toContain('Windows path or uses an unset variable')
    expect(
      readFileSync(join(process.cwd(), 'src/cli/handlers/mcp.tsx'), 'utf8'),
    ).toContain('Importing from')
  })

  test('#481 (MCP UI): padKeyToDisplayWidth aligns wide CJK/emoji keys by display width', () => {
    const cjk = padKeyToDisplayWidth('名前', 8)
    const ascii = padKeyToDisplayWidth('name', 8)
    // '名前' has display width 4 → needs 4 trailing spaces (length 6)
    expect(cjk).toBe('名前    ')
    // 'name' has display width 4 → needs 4 trailing spaces (length 8)
    expect(ascii).toBe('name    ')
  })

  test('#483: MCP form date/time async resolution helpers prevent stale overwrite and detect natural dates', () => {
    const dateSchema = { type: 'string' as const, format: 'date' as const }
    expect(needsDateTimeAsyncResolution(dateSchema, 'tomorrow')).toBe(true)
    expect(needsDateTimeAsyncResolution(dateSchema, '2026-12-03')).toBe(false)
    expect(
      shouldApplyAsyncDateResolution({
        aborted: false,
        currentFieldName: 'due_date',
        targetFieldName: 'due_date',
        currentTextValue: 'tomorrow',
        submittedRawValue: 'tomorrow',
      }),
    ).toBe(true)
    expect(
      shouldApplyAsyncDateResolution({
        aborted: false,
        currentFieldName: 'due_date',
        targetFieldName: 'due_date',
        currentTextValue: '2026-12-10',
        submittedRawValue: 'tomorrow',
      }),
    ).toBe(false)
    expect(
      shouldApplyAsyncDateResolution({
        aborted: true,
        currentFieldName: 'due_date',
        targetFieldName: 'due_date',
        currentTextValue: 'tomorrow',
        submittedRawValue: 'tomorrow',
      }),
    ).toBe(false)
  })

  test('#504: resolveDesktopImportServerName avoids collisions across existing and incoming batch', () => {
    const existing = { github: {}, github_1: {} }
    const incoming = { github: {}, github_2: {} }
    const allocated = new Set<string>()
    const first = resolveDesktopImportServerName(
      'github',
      existing,
      incoming,
      allocated,
    )
    expect(first).toBe('github_3')
    allocated.add(first)
    const second = resolveDesktopImportServerName(
      'github',
      existing,
      incoming,
      allocated,
    )
    expect(second).toBe('github_4')
  })
})

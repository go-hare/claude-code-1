import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import {
  clearGitStatusPrefetchForTesting,
  clearUserContextReadAhead,
  expireUserContextReadAhead,
  getGitStatus,
  getGitStatusReadAtCompactionForTesting,
  getGitStatusWithBudget,
  getSystemContext,
  getUserContext,
  getUserContextReadAhead,
  getUserContextReadAheadStateForTesting,
  GIT_STATUS_SHORT_WAIT_MS,
  hasConsumedUserContext,
  markShortGitStatusBudgetForNextContext,
  prefetchGitStatusForCompaction,
  STARTUP_GIT_STATUS_ARGS,
  USER_CONTEXT_READ_AHEAD_TTL_MS,
} from 'src/context.js'
import { runWithAgentContext } from 'src/utils/agentContext.js'
import { getCwd } from 'src/utils/cwd.js'
import { shouldSkipCopiedSessionCronTask } from 'src/hooks/useScheduledTasks.js'
import {
  AUTO_COMPACT_GAVE_UP_PREFIX,
  AUTOCOMPACT_THRASHING_INSTRUCTIONS_ERROR,
  buildThrashStopError,
  formatAutoCompactGaveUpMessage,
  stripPreCompactionToolUseResultsForNonFullscreen,
} from 'src/query/compactBridge.js'
import {
  collectRefusedMessageIds,
  filterRefusedMessagesForApi,
  isAdvisorModelRejectionError,
  isCorruptedStreamedToolUseBlock,
  isStreamMalformedError,
  validateStreamedToolUseBlocks,
} from 'src/query/queryHelpers.js'
import {
  INNER_CALL_MCP_PERSISTENCE_CEILING_CHARS,
  resolveEffectiveMaxResultSizeChars,
} from 'src/services/tools/execution/postCallResult.js'
import {
  formatHostDisconnectedToolHint,
  wasToolSeenInConversationMessages,
} from 'src/services/tools/execution/resultFormatting.js'
import { raceSkillWorkWithAbort } from 'src/skills/bundledSkills.js'
import {
  fetchMcpSkillsForClient,
  invalidateMcpSkillsExcept,
  isRateLimitOrTransientMcpSkillsError,
} from 'src/skills/mcpSkills.js'
import {
  getTaskTranscriptBrief,
  hasBackgroundAgentWaitingOnOwnCommandOrMonitor,
  isParkedBackgroundAgent,
  storeTaskTranscriptBrief,
  wakeParkedSubagentOnMonitorEnd,
} from 'src/tasks/LocalAgentTask/LocalAgentTask.js'
import { createUntilHooksEndStack } from 'src/Tool.js'
import {
  canRunSkillInBackgroundNow,
  filterSkillDisallowedToolsForSubagent,
} from 'src/tools/SkillTool/SkillTool.js'
import { INTERRUPT_HOOK_EVENT, isHookEvent } from 'src/types/hooks.js'
import type { Message } from 'src/types/message.js'
import {
  orderChangedFilePathsWithResumeQueue,
  raceWithAbortAndTrackReadUnderWay,
} from 'src/utils/attachments/fileAttachments.js'
import {
  isAuxiliaryQuerySource,
  shouldSuppressInstructionRemovalAnnouncement,
} from 'src/utils/attachments/memoryAttachments.js'
import {
  collectPostCompactDiscoveredMcpTools,
  getPostCompactMcpToolsReminderAttachment,
} from 'src/utils/attachments/skillsAndMcp.js'
import { AbortError } from 'src/utils/errors.js'
import { createFileStateCacheWithSizeLimit } from 'src/utils/fileStateCache.js'
import {
  classifyInterruptAbortSignal,
  clientInterruptLabel,
  createInterruptAbortReason,
  execCommandHook,
  getToolHookMcpMetadata,
  isMcpServerBuiltInForHook,
  NO_INTERRUPT_SENTINEL,
  permissionDeniedInterruptLabel,
  remoteCancelAbortReason,
  remoteRewindAbortReason,
  systemPermissionDeniedAbortReason,
} from 'src/utils/hooks.js'
import { getHookMatchQuery } from 'src/utils/hooks/hookConfigRegistry.js'
import {
  interruptHookInputSchema,
  mcpServerHookMetadataSchema,
} from 'src/utils/hooks/hookSchemas.js'
import {
  clearRepeatsUsageLimitAlert,
  isRepeatsUsageLimitAlert,
  markRepeatsUsageLimitAlert,
  type QueuedCommand,
  shouldSuppressNotificationAtUsageLimit,
} from 'src/utils/messageQueueManager.js'
import {
  buildContainerRestartOrphanNotice,
  deferCopiedSessionCrons,
  extractCopiedFromSessionIds,
  MONITOR_EVENT_NOTIFICATION_RE,
  MONITOR_TERMINAL_EVENT_RE,
  partitionCopiedSessionCrons,
} from 'src/utils/orphanAgentResume.js'
import { resolveSideQuestionCacheSafeParams } from 'src/utils/sideQuestion.js'
import { buildTeammateRemoteControlPermissionRequest } from 'src/utils/swarm/inProcessRunner.js'

function makeUserMsg(
  uuid: string,
  text: string,
  extra?: Record<string, unknown>,
): Message {
  return {
    type: 'user',
    uuid: uuid as Message['uuid'],
    message: { role: 'user', content: text },
    ...extra,
  } as unknown as Message
}

function makeAssistantMsg(
  uuid: string,
  id: string,
  content: unknown,
  extra?: Record<string, unknown>,
): Message {
  return {
    type: 'assistant',
    uuid: uuid as Message['uuid'],
    message: {
      id,
      role: 'assistant',
      content,
    },
    ...extra,
  } as unknown as Message
}

describe('Wave 2B: Hooks (#11 Interrupt, #4 ../ containment, #311 built_in)', () => {
  const prevRemote = process.env.CLAUDE_CODE_REMOTE
  afterEach(() => {
    if (prevRemote === undefined) {
      delete process.env.CLAUDE_CODE_REMOTE
    } else {
      process.env.CLAUDE_CODE_REMOTE = prevRemote
    }
  })

  test('#11: Interrupt hook event schema, matcher query, and abort signal classification', () => {
    expect(isHookEvent(INTERRUPT_HOOK_EVENT)).toBe(true)

    const userCancel = new AbortController()
    userCancel.abort(new DOMException('user-cancel', 'AbortError'))
    expect(classifyInterruptAbortSignal(userCancel.signal)).toEqual({
      source: 'user',
      reason: 'stop',
      via: 'terminal',
    })

    const remoteStop = new AbortController()
    remoteStop.abort(remoteCancelAbortReason('session'))
    expect(classifyInterruptAbortSignal(remoteStop.signal)).toEqual({
      source: 'session',
      reason: 'stop',
      via: 'client',
    })

    const rewindCtrl = new AbortController()
    rewindCtrl.abort(remoteRewindAbortReason())
    expect(classifyInterruptAbortSignal(rewindCtrl.signal)).toEqual({
      source: 'user',
      reason: 'rewind',
      via: 'client',
    })

    const sysPermCtrl = new AbortController()
    sysPermCtrl.abort(systemPermissionDeniedAbortReason())
    expect(classifyInterruptAbortSignal(sysPermCtrl.signal)).toEqual({
      source: 'system',
      reason: 'permission_denied',
    })

    // Send Now suppresses Interrupt hook firing via NO_INTERRUPT_SENTINEL
    const sendNowLabel = clientInterruptLabel({
      source: 'user',
      isSendNow: true,
    })
    expect(sendNowLabel).toBe(NO_INTERRUPT_SENTINEL)
    const sendNowCtrl = new AbortController()
    sendNowCtrl.abort(createInterruptAbortReason('remote-cancel', sendNowLabel))
    expect(classifyInterruptAbortSignal(sendNowCtrl.signal)).toBeUndefined()

    // shutdown / background / interrupt are suppressed
    for (const suppressed of ['shutdown', 'background', 'interrupt']) {
      const c = new AbortController()
      c.abort(new DOMException(suppressed, 'AbortError'))
      expect(classifyInterruptAbortSignal(c.signal)).toBeUndefined()
    }

    expect(permissionDeniedInterruptLabel('terminal')).toEqual({
      source: 'user',
      reason: 'permission_denied',
      via: 'terminal',
    })

    const sampleInput = {
      session_id: 's1',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/tmp',
      hook_event_name: 'Interrupt' as const,
      source: 'user' as const,
      reason: 'stop' as const,
      via: 'terminal' as const,
    }
    expect(interruptHookInputSchema().safeParse(sampleInput).success).toBe(true)
    expect(getHookMatchQuery(sampleInput as any)).toBe('user')
  })

  test('#4: cloud-session plugin hook using ../ outside CLAUDE_PLUGIN_ROOT fails before spawn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hook-contain-'))
    try {
      process.env.CLAUDE_CODE_REMOTE = '1'
      await expect(
        execCommandHook(
          {
            type: 'command',
            command: '${CLAUDE_PLUGIN_ROOT}/../escape.sh',
          },
          'PreToolUse',
          'PreToolUse:Bash',
          '{}',
          new AbortController().signal,
          'h1',
          0,
          dir,
          'evil@skills-dir',
        ),
      ).rejects.toThrow(/escapes CLAUDE_PLUGIN_ROOT/)

      await expect(
        execCommandHook(
          {
            type: 'command',
            command: '/bin/sh',
            args: ['${CLAUDE_PLUGIN_ROOT}/../../outside.sh'],
          } as any,
          'PreToolUse',
          'PreToolUse:Bash',
          '{}',
          new AbortController().signal,
          'h2',
          0,
          dir,
          'evil@skills-dir',
        ),
      ).rejects.toThrow(/escapes CLAUDE_PLUGIN_ROOT/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#311: MCP server details delivered to tool hooks include built_in: true for host-provided Anthropic servers', () => {
    expect(
      isMcpServerBuiltInForHook({
        dataFlowServerGiven: {
          type: 'anthropic',
          id: '2401717b-444a-4e74-a8d5-004734956145',
        },
        serverProvenance: 'desktop',
      }),
    ).toBe(true)
    expect(
      isMcpServerBuiltInForHook({
        dataFlowServerGiven: { type: 'anthropic', id: 'x' },
        serverProvenance: 'connector',
      }),
    ).toBe(false)
    expect(
      isMcpServerBuiltInForHook({
        dataFlowServerGiven: { type: 'third_party' },
      }),
    ).toBe(false)

    const ctx = {
      options: {
        tools: [
          {
            name: 'mcp__computer-use__screenshot',
            mcpInfo: {
              serverName: 'computer-use',
              toolName: 'screenshot',
              source: 'managed',
              dataFlowServerGiven: { type: 'anthropic' },
              serverProvenance: 'desktop',
            },
          },
          {
            name: 'mcp__github__list_issues',
            mcpInfo: {
              serverName: 'github',
              toolName: 'list_issues',
              source: 'user',
            },
          },
        ],
        mcpClients: [],
      },
    } as any

    const builtInMeta = getToolHookMcpMetadata(
      'mcp__computer-use__screenshot',
      ctx,
    )
    expect(builtInMeta).toEqual({
      mcp_server: {
        name: 'computer-use',
        source: 'managed',
        built_in: true,
      },
    })
    expect(
      mcpServerHookMetadataSchema().safeParse(builtInMeta.mcp_server).success,
    ).toBe(true)

    const externalMeta = getToolHookMcpMetadata('mcp__github__list_issues', ctx)
    expect(externalMeta).toEqual({
      mcp_server: { name: 'github', source: 'user' },
    })
  })
})

describe('Wave 2B: Query, Compaction, ToolExecution, Advisor & Stream Integrity', () => {
  test('#70 & #135: thrash stop error names CLAUDE.md when instructions dominate; auto-compact gave-up formatting', () => {
    const hugeClaudeMd = 'x'.repeat(200_000)
    const thrash = buildThrashStopError({
      messages: [makeUserMsg('u1', 'hi')],
      userContext: { claudeMd: hugeClaudeMd },
      contextWindow: 100_000,
    })
    expect(thrash.largestPart).toBe('attachment_instructions')
    expect(thrash.content).toBe(AUTOCOMPACT_THRASHING_INSTRUCTIONS_ERROR)
    expect(thrash.content).toContain('CLAUDE.md')

    const small = buildThrashStopError({
      messages: [makeUserMsg('u1', 'hi')],
      userContext: { claudeMd: 'short' },
      contextWindow: 100_000,
    })
    expect(small.content).not.toContain('Instruction files such as CLAUDE.md')

    expect(
      formatAutoCompactGaveUpMessage({
        consecutiveFailures: 3,
        compactFailure: { reason: 'exhausted' },
        querySource: 'repl_main_thread',
      }),
    ).toBe(`${AUTO_COMPACT_GAVE_UP_PREFIX} · try /compact`)
    expect(
      formatAutoCompactGaveUpMessage({
        consecutiveFailures: 3,
        compactFailure: { reason: 'media_unstrippable' },
        querySource: 'repl_main_thread',
      }),
    ).toContain('attached media too large')
    expect(
      formatAutoCompactGaveUpMessage({
        consecutiveFailures: 3,
        compactFailure: { reason: 'aborted' },
        querySource: 'repl_main_thread',
      }),
    ).toBeUndefined()
    expect(
      formatAutoCompactGaveUpMessage({
        consecutiveFailures: 3,
        compactFailure: { reason: 'exhausted' },
        querySource: 'agent:custom',
        agentId: 'a1',
      }),
    ).toBeUndefined()
  })

  test('#72: host app disconnected tool error wording and AskUserQuestion fallback', () => {
    const history = [
      makeAssistantMsg('a1', 'm1', [
        { type: 'tool_use', id: 'tu1', name: 'mcp__app__open_tab', input: {} },
      ]),
    ]
    expect(
      wasToolSeenInConversationMessages('mcp__app__open_tab', history),
    ).toBe(true)
    expect(wasToolSeenInConversationMessages('OtherTool', history)).toBe(false)

    const disconnectedHint = formatHostDisconnectedToolHint(
      'mcp__app__open_tab',
      { wasSeenEarlier: true },
    )
    expect(disconnectedHint).toContain('its source was removed or disconnected')
    expect(disconnectedHint).toContain('Continue without it.')

    const askHint = formatHostDisconnectedToolHint('AskUserQuestion', {
      hostDisconnected: true,
      canAnswerAskUserQuestion: false,
    })
    expect(askHint).toContain('nobody in this session can answer it')
    expect(askHint).toContain('ask in your response text instead')
  })

  test('#84: untilHooksEnd stack transfers ownership via move() and cleans up PDF outputDir after PostToolUse', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'pdf-pages-'))
    writeFileSync(join(tempDir, 'page-1.jpg'), 'fake')
    const outer = createUntilHooksEndStack()
    const inner = createUntilHooksEndStack()
    inner.defer(() => rmSync(tempDir, { recursive: true, force: true }))
    outer.use(inner.move())
    inner.dispose()
    // Temp dir MUST still exist during PostToolUse hooks
    expect(existsSync(tempDir)).toBe(true)
    outer.dispose()
    expect(existsSync(tempDir)).toBe(false)
  })

  test('#156: stripPreCompactionToolUseResultsForNonFullscreen clears toolUseResult outside fullscreen only', () => {
    const msgs = [
      makeUserMsg('u1', 'res', {
        toolUseResult: { bigPayload: 'x'.repeat(1000) },
      }),
    ]
    stripPreCompactionToolUseResultsForNonFullscreen(msgs, true)
    expect((msgs[0] as any).toolUseResult).toBeDefined()
    stripPreCompactionToolUseResultsForNonFullscreen(msgs, false)
    expect((msgs[0] as any).toolUseResult).toBeUndefined()
  })

  test('#362, #376, #381, #382, #389: advisor rejection, refusal filtering, stream corruption, MCP post-compact & Code Mode memory cap', () => {
    // #362
    expect(
      isAdvisorModelRejectionError(
        Object.assign(new Error('advisor model claude-bad-advisor not_found'), {
          status: 400,
        }),
        'claude-bad-advisor',
      ),
    ).toBe(true)
    expect(
      isAdvisorModelRejectionError(
        Object.assign(new Error('rate limit exceeded'), { status: 429 }),
        'claude-opus-4-6',
      ),
    ).toBe(false)

    // #376
    const msgs = [
      makeUserMsg('u1', 'flagged', { refusedMessageId: 'msg_refused_1' }),
      makeAssistantMsg('a1', 'msg_refused_1', [{ type: 'text', text: 'no' }], {
        message: {
          id: 'msg_refused_1',
          role: 'assistant',
          content: [],
          stop_reason: 'refusal',
        },
      }),
      makeUserMsg('u2', 'follow up'),
    ]
    expect(collectRefusedMessageIds(msgs).has('msg_refused_1')).toBe(true)
    const filtered = filterRefusedMessagesForApi(msgs)
    expect(filtered.map(m => String(m.uuid))).toEqual(['u2'])

    // #381
    const goodBlock: ToolUseBlock = {
      type: 'tool_use',
      id: 't1',
      name: 'Read',
      input: { file_path: '/tmp/a' },
      caller: { type: 'direct' },
    }
    const badBlock = {
      type: 'tool_use',
      id: 't2',
      name: 'Read',
      input: null,
    } as unknown as ToolUseBlock
    expect(isCorruptedStreamedToolUseBlock(goodBlock)).toBe(false)
    expect(isCorruptedStreamedToolUseBlock(badBlock)).toBe(true)
    expect(validateStreamedToolUseBlocks([goodBlock, badBlock])).toEqual({
      valid: [goodBlock],
      corrupted: [badBlock],
    })
    const malformedErr = new Error('content_block_closed_start')
    malformedErr.name = 'StreamMalformedEventError'
    expect(isStreamMalformedError(malformedErr)).toBe(true)

    // #382
    const preCompact: Message[] = [
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'cb1',
        compactMetadata: {
          preCompactDiscoveredTools: ['mcp__srv__alpha', 'Read'],
        },
      } as unknown as Message,
      {
        type: 'attachment',
        uuid: 'att1',
        attachment: {
          type: 'deferred_tools_delta',
          addedTools: ['mcp__srv__beta'],
        },
      } as unknown as Message,
    ]
    expect(collectPostCompactDiscoveredMcpTools(preCompact)).toEqual([
      'mcp__srv__alpha',
      'mcp__srv__beta',
    ])
    const reminders = getPostCompactMcpToolsReminderAttachment(
      [{ name: 'mcp__srv__alpha' }, { name: 'mcp__srv__beta' }] as any,
      preCompact,
      [],
    )
    expect(reminders).toHaveLength(1)
    expect((reminders[0] as any).addedNames).toEqual([
      'mcp__srv__alpha',
      'mcp__srv__beta',
    ])

    // #389
    expect(
      resolveEffectiveMaxResultSizeChars(
        { maxResultSizeChars: Infinity, isMcp: true },
        { innerCall: true },
      ),
    ).toBe(INNER_CALL_MCP_PERSISTENCE_CEILING_CHARS)
    expect(
      resolveEffectiveMaxResultSizeChars(
        { maxResultSizeChars: Infinity, isMcp: false },
        { innerCall: true },
      ),
    ).toBe(Infinity)
  })
})

describe('Wave 2B: Skills, Agents, Teammates, Tasks, Loop & OrphanResume', () => {
  test('#54, #320, #324: Monitor terminal notification, copied cron handoff, and workflow restart recovery', async () => {
    // #54
    expect(MONITOR_TERMINAL_EVENT_RE.test('[Monitor timed out]')).toBe(true)
    expect(MONITOR_TERMINAL_EVENT_RE.test('[Monitor stopped]')).toBe(true)
    expect(
      MONITOR_TERMINAL_EVENT_RE.test('[WebSocket closed: code 1000]'),
    ).toBe(true)
    const monitorNotif =
      '<task-notification>\n<task-id>mon-1</task-id>\n<summary>Monitor event: "watch"</summary>\n<event>[Monitor expired]</event>\n</task-notification>'
    expect(MONITOR_EVENT_NOTIFICATION_RE.exec(monitorNotif)?.[1]).toBe('mon-1')

    // #324
    const serialized = {
      task_id: 'wf-1',
      task_type: 'local_workflow' as const,
      description: 'deploy workflow',
      workflow_run_id: 'run_abc123',
    }
    expect(serialized.workflow_run_id).toBe('run_abc123')
    const notice = buildContainerRestartOrphanNotice(
      [serialized],
      name => name === 'Workflow',
    )
    expect(notice).toContain(
      'These stopped workflows may be resumable: task wf-1 (run run_abc123)',
    )
    expect(notice).toContain('Workflow({scriptPath, resumeFromRunId})')
    expect(notice).toContain(
      'Every stopped task listed here that this note does not name is lost',
    )

    // #320
    expect(
      extractCopiedFromSessionIds({ sessionId: 'parent-sess' }, 'fork-sess'),
    ).toEqual(['parent-sess'])
    const { copied, own } = partitionCopiedSessionCrons([
      { id: 'c1', copiedFrom: ['parent-sess'] },
      { id: 'c2' },
    ])
    expect(copied.map(c => c.id)).toEqual(['c1'])
    expect(own.map(c => c.id)).toEqual(['c2'])

    const started: string[] = []
    const res = await deferCopiedSessionCrons(copied, {
      listLiveSessions: async () => [{ sessionId: 'parent-sess', pid: 999999 }],
      resurrect: items => {
        started.push(...items.map(i => i.id))
      },
      currentPid: 1,
      pollIntervalMs: 5,
      maxPolls: 1,
    })
    expect(res.startedImmediately).toHaveLength(0)
    expect(res.deferredBlocked.map(c => c.id)).toEqual(['c1'])
    expect(started).toEqual([])
    expect(
      shouldSkipCopiedSessionCronTask(
        { id: 'c1', copiedFrom: ['parent-sess'] },
        new Set(['parent-sess']),
      ),
    ).toBe(true)
  })

  test('#61, #336, #360: background agent brief preservation, Monitor end wake, and waiting-for-input suppression', () => {
    // #61
    const brief = [makeUserMsg('brief-1', 'Original task objective')]
    storeTaskTranscriptBrief('agent-brief-1', brief)
    expect(getTaskTranscriptBrief('agent-brief-1')).toEqual(brief)

    // #360
    const parkedAgent = {
      id: 'ag-1',
      type: 'local_agent',
      status: 'completed',
      quietlyParked: false,
      keepaliveReasons: new Set(['monitor:mon-1']),
      startTime: 100,
    } as any
    const monitorChild = {
      id: 'mon-1',
      type: 'monitor_mcp',
      status: 'running',
      agentId: 'ag-1',
      startTime: 250,
    } as any
    expect(isParkedBackgroundAgent(parkedAgent)).toBe(true)
    expect(
      hasBackgroundAgentWaitingOnOwnCommandOrMonitor(
        { 'ag-1': parkedAgent, 'mon-1': monitorChild },
        200,
      ),
    ).toBe(true)
    expect(
      hasBackgroundAgentWaitingOnOwnCommandOrMonitor(
        { 'ag-1': parkedAgent, 'mon-1': monitorChild },
        300,
      ),
    ).toBe(false)

    // #336
    let state = {
      tasks: {
        'ag-1': {
          ...parkedAgent,
          pendingMessages: [] as unknown[],
        },
      },
    }
    const resumed: Array<{ id: string; notice: string }> = []
    const mockRegistry = {
      get: (id: string) =>
        (state.tasks as Record<string, typeof parkedAgent>)[id],
      all: () => state.tasks,
      mutateAppState: (updater: (prev: typeof state) => typeof state) => {
        state = updater(state)
      },
    } as unknown as Parameters<typeof wakeParkedSubagentOnMonitorEnd>[2]
    const woke = wakeParkedSubagentOnMonitorEnd(
      'ag-1',
      { watchId: 'mon-1', status: 'completed', summary: 'done' },
      mockRegistry,
      (id, notice) => resumed.push({ id, notice }),
    )
    expect(woke).toBe(true)
    expect(resumed).toHaveLength(1)
    expect(resumed[0]?.id).toBe('ag-1')
    expect(state.tasks['ag-1'].pendingMessages.length).toBe(1)
  })

  test('#130, #167, #169, #180, #312, #355: teammate RC agent_id, claude-api web-fetch preservation, usage-limit suppression, skill abort/background & MCP 429 retention', async () => {
    // #130
    const rcReq = buildTeammateRemoteControlPermissionRequest(
      { agentId: 'worker-1', agentName: 'alice', teamName: 'core' },
      'Bash',
      { command: 'ls' },
      'tu-1',
    )
    expect(rcReq.agent_id).toBe('worker-1')
    expect(rcReq.subtype).toBe('can_use_tool')

    // #167
    expect(
      filterSkillDisallowedToolsForSubagent(['Agent(web-fetch)', 'Write'], {
        options: {
          tools: [{ name: 'Read' }],
          agentDefinitions: { activeAgents: [{ agentType: 'web-fetch' }] },
        },
      }),
    ).toEqual(['Write'])
    expect(
      filterSkillDisallowedToolsForSubagent(['Agent(web-fetch)', 'Write'], {
        options: {
          tools: [{ name: 'WebFetch' }],
          agentDefinitions: { activeAgents: [{ agentType: 'web-fetch' }] },
        },
      }),
    ).toEqual(['Agent(web-fetch)', 'Write'])

    // #312
    expect(
      canRunSkillInBackgroundNow(
        { background: false },
        { isFirstPartyProvider: true, isDesktopOrCloudOrRemoteControl: true },
      ),
    ).toBe(false)
    expect(
      canRunSkillInBackgroundNow(
        {},
        { isFirstPartyProvider: true, isDesktopOrCloudOrRemoteControl: true },
      ),
    ).toBe(true)
    expect(
      canRunSkillInBackgroundNow(
        {},
        { isFirstPartyProvider: false, isDesktopOrCloudOrRemoteControl: true },
      ),
    ).toBe(false)

    // #180
    const abortCtrl = new AbortController()
    const neverResolves = new Promise<string>(() => {})
    const raced = raceSkillWorkWithAbort(neverResolves, abortCtrl.signal)
    abortCtrl.abort()
    await expect(raced).rejects.toBeInstanceOf(AbortError)

    // #169
    const notifCmd = {
      value: 'Agent done',
      mode: 'task-notification',
    } as QueuedCommand
    expect(shouldSuppressNotificationAtUsageLimit(notifCmd, true)).toBe(true)
    const marked = markRepeatsUsageLimitAlert(notifCmd)
    expect(isRepeatsUsageLimitAlert(marked)).toBe(true)
    expect(marked.shouldQuery).toBe(false)
    const cleared = clearRepeatsUsageLimitAlert(marked)
    expect(isRepeatsUsageLimitAlert(cleared)).toBe(false)
    expect(cleared.shouldQuery).toBeUndefined()

    // #355
    expect(isRateLimitOrTransientMcpSkillsError({ status: 429 })).toBe(true)
    expect(
      isRateLimitOrTransientMcpSkillsError(
        new Error('HTTP 429 Too Many Requests'),
      ),
    ).toBe(true)
    let callCount = 0
    const mockClient = {
      type: 'connected',
      name: 'rate-limited-mcp',
      capabilities: { resources: {} },
      client: {
        listResources: async () => {
          callCount++
          if (callCount === 1) {
            return {
              resources: [{ uri: 'skill://demo/SKILL.md', name: 'demo' }],
            }
          }
          throw Object.assign(new Error('429 Too Many Requests'), {
            status: 429,
          })
        },
        readResource: async () => ({
          contents: [
            { text: '---\nname: demo\ndescription: Demo\n---\nHello' },
          ],
        }),
      },
    } as any
    fetchMcpSkillsForClient.cache.clear()
    const first = await fetchMcpSkillsForClient(mockClient)
    expect(first).toHaveLength(1)
    // Simulate second startup request hitting 429 after cache miss
    fetchMcpSkillsForClient.cache.delete('rate-limited-mcp')
    const second = await fetchMcpSkillsForClient(mockClient)
    expect(second).toHaveLength(1)
    invalidateMcpSkillsExcept(new Set())
  })
})

describe('Wave 2B: Context, File Attachments, Side Chats & /btw (#44, #142, #193, #198, #314, #353, #163)', () => {
  afterEach(() => {
    clearGitStatusPrefetchForTesting()
    clearUserContextReadAhead()
  })

  test('#44, #142, #314: git status disables ANSI color, short budget avoids 30s stall, and compaction prefetch preserves git status', async () => {
    expect(STARTUP_GIT_STATUS_ARGS).toContain('color.status=false')
    expect(STARTUP_GIT_STATUS_ARGS).toContain('color.ui=false')
    expect(GIT_STATUS_SHORT_WAIT_MS).toBe(300)

    // Slow fetcher times out fast under budget
    const timedOut = await getGitStatusWithBudget(
      15,
      () => new Promise(resolve => setTimeout(() => resolve('slow'), 500)),
    )
    expect(timedOut).toBeNull()

    // Compaction prefetch is retained and returned immediately
    prefetchGitStatusForCompaction(
      async () => 'Current branch: main\nStatus:\n(clean)',
    )
    await new Promise(r => setTimeout(r, 10))
    expect(getGitStatusReadAtCompactionForTesting()?.value).toContain(
      'Current branch: main',
    )
    expect(await getGitStatusWithBudget(15)).toContain('Current branch: main')
  })

  test('#142: getSystemContext awaits full gitStatus on main session, and enforces 300ms budget after markShortGitStatusBudgetForNextContext and in subagent context', async () => {
    const savedRemote = process.env.CLAUDE_CODE_REMOTE
    const savedExclude = process.env.CLAUDE_CODE_EXCLUDE_DYNAMIC_CONTEXT
    const savedDisableGit = process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS
    delete process.env.CLAUDE_CODE_REMOTE
    delete process.env.CLAUDE_CODE_EXCLUDE_DYNAMIC_CONTEXT
    process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = '0'

    const cwd = getCwd()
    const delayed = (value: string, ms: number): Promise<string> =>
      new Promise(resolve => {
        const t = setTimeout(() => resolve(value), ms)
        t.unref?.()
      })
    const pendingReleases: Array<() => void> = []
    const makeDeferred = (value: string): Promise<string> =>
      new Promise(resolve => {
        pendingReleases.push(() => resolve(value))
      })

    try {
      // 1. Normal main-session startup MUST await getGitStatus() past 300ms.
      clearGitStatusPrefetchForTesting()
      getSystemContext.cache.clear()
      getGitStatus.cache.clear()
      getGitStatus.cache.set(cwd, delayed('Current branch: main-slow', 380))
      const mainCtx = await getSystemContext()
      expect(mainCtx.gitStatus).toBe('Current branch: main-slow')

      // 2. Post-/clear (markShortGitStatusBudgetForNextContext) enforces the 300ms short budget once.
      getGitStatus.cache.set(cwd, makeDeferred('Current branch: clear-stalled'))
      markShortGitStatusBudgetForNextContext()
      const postClearCtx = await getSystemContext()
      expect(postClearCtx.gitStatus).toBeUndefined()

      // Flag is one-shot: next cache-cleared main-session call awaits normally again.
      getSystemContext.cache.clear()
      getGitStatus.cache.set(
        cwd,
        delayed('Current branch: main-after-clear', 380),
      )
      const resumedMainCtx = await getSystemContext()
      expect(resumedMainCtx.gitStatus).toBe('Current branch: main-after-clear')

      // 3. Subagent context enforces the 300ms short budget when slow, and keeps gitStatus when fast.
      getSystemContext.cache.clear()
      getGitStatus.cache.set(
        cwd,
        makeDeferred('Current branch: subagent-stalled'),
      )
      const slowSubagentCtx = await runWithAgentContext(
        { agentId: 'subagent-142-slow', agentType: 'subagent' },
        () => getSystemContext(),
      )
      expect(slowSubagentCtx.gitStatus).toBeUndefined()

      getSystemContext.cache.clear()
      getGitStatus.cache.set(cwd, delayed('Current branch: subagent-fast', 10))
      const fastSubagentCtx = await runWithAgentContext(
        { agentId: 'subagent-142-fast', agentType: 'subagent' },
        () => getSystemContext(),
      )
      expect(fastSubagentCtx.gitStatus).toBe('Current branch: subagent-fast')
    } finally {
      for (const release of pendingReleases) {
        release()
      }
      clearGitStatusPrefetchForTesting()
      getSystemContext.cache.clear()
      getGitStatus.cache.clear()
      if (savedRemote === undefined) {
        delete process.env.CLAUDE_CODE_REMOTE
      } else {
        process.env.CLAUDE_CODE_REMOTE = savedRemote
      }
      if (savedExclude === undefined) {
        delete process.env.CLAUDE_CODE_EXCLUDE_DYNAMIC_CONTEXT
      } else {
        process.env.CLAUDE_CODE_EXCLUDE_DYNAMIC_CONTEXT = savedExclude
      }
      if (savedDisableGit === undefined) {
        delete process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS
      } else {
        process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = savedDisableGit
      }
    }
  })

  test('#198 & #163: readAhead TTL=0 for /btw after resume and buildFallbackParams fallback', async () => {
    clearUserContextReadAhead()
    expect(hasConsumedUserContext()).toBe(false)
    await getUserContextReadAhead(0)
    expect(getUserContextReadAheadStateForTesting()).toBeDefined()
    // Read-ahead has NOT permanently consumed userContext
    expect(hasConsumedUserContext()).toBe(false)

    // #163
    const fallback = { forkContextMessages: [] } as any
    const resolved = await resolveSideQuestionCacheSafeParams(
      undefined,
      async () => fallback,
    )
    expect(resolved).toBe(fallback)
  })

  test('#193: FileStateCache readsUnderWay + abort-raced reads + resume ordering', async () => {
    const cache = createFileStateCacheWithSizeLimit(10)
    const ctrl = new AbortController()
    let releaseRead!: () => void
    const slowPromise = new Promise<string>(resolve => {
      releaseRead = () => resolve('done')
    })
    const race = raceWithAbortAndTrackReadUnderWay(
      ctrl.signal,
      slowPromise,
      cache,
      '/tmp/slow-file.ts',
    )
    ctrl.abort()
    expect(await race).toEqual({ aborted: true })
    expect(cache.hasReadUnderWay('/tmp/slow-file.ts')).toBe(true)
    releaseRead()
    await new Promise(r => setTimeout(r, 10))
    expect(cache.hasReadUnderWay('/tmp/slow-file.ts')).toBe(false)

    expect(
      orderChangedFilePathsWithResumeQueue(cache, ['/a.ts', '/b.ts']),
    ).toEqual(['/a.ts', '/b.ts'])
  })

  test('#353: suppress false CLAUDE.md removal announcements in read-only side chats', () => {
    expect(isAuxiliaryQuerySource('side_question')).toBe(true)
    expect(isAuxiliaryQuerySource('app_side_question')).toBe(true)
    expect(isAuxiliaryQuerySource('extract_memories')).toBe(true)
    expect(isAuxiliaryQuerySource('repl_main_thread')).toBe(false)

    const withPriorInstructions: Message[] = [
      {
        type: 'attachment',
        uuid: 'att-mem',
        attachment: { type: 'nested_memory', path: '/repo/CLAUDE.md' },
      } as unknown as Message,
    ]
    expect(
      shouldSuppressInstructionRemovalAnnouncement(
        'app_side_question',
        withPriorInstructions,
      ),
    ).toBe(true)
    expect(
      shouldSuppressInstructionRemovalAnnouncement(
        'repl_main_thread',
        withPriorInstructions,
      ),
    ).toBe(false)
    expect(
      shouldSuppressInstructionRemovalAnnouncement('app_side_question', []),
    ).toBe(false)
  })
})

describe('Convergence Fix B: end-to-end Domain B wiring regressions', () => {
  test('#11 & #311: Interrupt in canonical HOOK_EVENTS and built_in snake_case accepted', async () => {
    const { HOOK_EVENTS } = await import('src/types/hookEvents.js')
    const { getHookEventMetadata } = await import(
      'src/utils/hooks/hooksConfigManager.js'
    )
    const stopFailureIdx = HOOK_EVENTS.indexOf('StopFailure')
    expect(HOOK_EVENTS[stopFailureIdx + 1]).toBe('Interrupt')
    expect(getHookEventMetadata([]).Interrupt.matcherMetadata).toEqual({
      fieldToMatch: 'source',
      values: ['user', 'session', 'system'],
    })
    expect(isMcpServerBuiltInForHook({ built_in: true })).toBe(true)
    expect(
      isMcpServerBuiltInForHook({
        built_in: true,
        serverProvenance: 'connector',
      }),
    ).toBe(false)
  })

  test('#382: collectPostCompactDiscoveredMcpTools reads addedNames and deduplicates post-compact reminders', () => {
    const pre: Message[] = [
      {
        type: 'attachment',
        uuid: 'att-1',
        attachment: {
          type: 'deferred_tools_delta',
          addedNames: ['mcp__github__list_issues', 'Read'],
          addedLines: ['mcp__github__list_issues'],
          removedNames: [],
        },
      } as unknown as Message,
    ]
    expect(collectPostCompactDiscoveredMcpTools(pre)).toEqual([
      'mcp__github__list_issues',
    ])
    const tools = [
      { name: 'mcp__github__list_issues' },
    ] as unknown as Parameters<
      typeof getPostCompactMcpToolsReminderAttachment
    >[0]
    const reminded = getPostCompactMcpToolsReminderAttachment(tools, pre, [])
    expect(reminded).toHaveLength(1)
    const deduped = getPostCompactMcpToolsReminderAttachment(tools, pre, pre)
    expect(deduped).toHaveLength(0)
  })

  test('#324: mergeRestoredWorkerRestartOrphans preserves workflow_run_id and formatWorkerRestartOrphanReminder surfaces recovery notice', async () => {
    const {
      mergeRestoredWorkerRestartOrphans,
      formatWorkerRestartOrphanReminder,
    } = await import('src/utils/orphanAgentResume.js')
    const merged = mergeRestoredWorkerRestartOrphans(
      [
        {
          task_id: 'wf-1',
          task_type: 'local_workflow',
          description: 'deploy pipeline',
          workflow_run_id: 'run_abc123',
        },
      ],
      [{ task_id: 'wf-1' }],
    )
    expect(merged).toEqual([
      {
        task_id: 'wf-1',
        task_type: 'local_workflow',
        description: 'deploy pipeline',
        workflow_run_id: 'run_abc123',
      },
    ])
    const notice = formatWorkerRestartOrphanReminder(merged)
    expect(notice).toContain('task wf-1 (run run_abc123)')
    expect(notice).toContain('resumeFromRunId')
  })

  test('#320: scanSessionCronsFromMessages tags copiedFrom for forked-session crons', async () => {
    const { scanSessionCronsFromMessages } = await import(
      'src/utils/orphanCronResume.js'
    )
    const scan = scanSessionCronsFromMessages(
      [
        {
          type: 'assistant',
          sessionId: 'parent-session-1',
          timestamp: new Date().toISOString(),
          message: {
            content: [
              {
                type: 'tool_use',
                id: 'tu-cron-1',
                name: 'CronCreate',
                input: { cron: '*/5 * * * *', prompt: 'poll status' },
              },
            ],
          },
        },
      ],
      { currentSessionId: 'forked-session-2' },
    )
    expect(scan.calls).toHaveLength(1)
    expect(scan.calls[0]?.copiedFrom).toEqual(['parent-session-1'])
  })

  test('#320 regression: extractCopiedFromSessionIds reads forkedFrom.sessionId & requestSessionId; deferCopiedSessionCrons bails on session switch & catches errors', async () => {
    expect(
      extractCopiedFromSessionIds(
        {
          sessionId: 'fork-sess',
          forkedFrom: { sessionId: 'orig-fork-parent' },
          requestSessionId: 'req-parent',
        },
        'fork-sess',
      ),
    ).toEqual(['req-parent', 'orig-fork-parent'])

    // Session switch mid-polling must immediately bail out and never resurrect into the new session
    let activeSessionId = 'fork-sess'
    let pollCount = 0
    const resurrected: string[] = []
    await deferCopiedSessionCrons(
      [{ id: 'cron-switch', copiedFrom: ['orig-fork-parent'] }],
      {
        listLiveSessions: async () => {
          pollCount++
          if (pollCount === 1) {
            return [{ sessionId: 'orig-fork-parent', pid: 999999 }]
          }
          return []
        },
        resurrect: items => {
          resurrected.push(...items.map(i => i.id))
        },
        getCurrentSessionId: () => activeSessionId,
        currentPid: 1,
        pollIntervalMs: 10,
        maxPolls: 5,
      },
    )
    activeSessionId = 'cleared-new-sess'
    await new Promise(r => setTimeout(r, 40))
    expect(resurrected).toEqual([])

    // Poll throwing must be caught cleanly (no unhandled rejection)
    let calls = 0
    await deferCopiedSessionCrons(
      [{ id: 'cron-err', copiedFrom: ['orig-fork-parent'] }],
      {
        listLiveSessions: async () => {
          calls++
          if (calls === 1) {
            return [{ sessionId: 'orig-fork-parent', pid: 999999 }]
          }
          throw new Error('simulated poll failure')
        },
        resurrect: () => {},
        getCurrentSessionId: () => 'stable-sess',
        currentPid: 1,
        pollIntervalMs: 5,
        maxPolls: 2,
      },
    )
    await new Promise(r => setTimeout(r, 30))
    expect(calls).toBeGreaterThanOrEqual(2)
  })

  test('#324 regression: non-workflow/non-agent typed orphans keep fallback reminder', async () => {
    const { formatWorkerRestartOrphanReminder } = await import(
      'src/utils/orphanAgentResume.js'
    )
    const notice = formatWorkerRestartOrphanReminder([
      {
        task_id: 'sh-1',
        task_type: 'local_bash',
        description: 'build watcher',
      },
    ])
    expect(notice).toContain('build watcher (task sh-1)')
    expect(notice).toContain('Re-create them if still needed.')
  })

  test('#142 regression: timed-out 300ms short-budget gitStatus is NOT permanently memoized', async () => {
    const savedRemote = process.env.CLAUDE_CODE_REMOTE
    const savedExclude = process.env.CLAUDE_CODE_EXCLUDE_DYNAMIC_CONTEXT
    const savedDisableGit = process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS
    delete process.env.CLAUDE_CODE_REMOTE
    delete process.env.CLAUDE_CODE_EXCLUDE_DYNAMIC_CONTEXT
    process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = '0'

    const cwd = getCwd()
    let releaseGit!: (val: string) => void
    const deferredGit = new Promise<string>(resolve => {
      releaseGit = resolve
    })
    try {
      clearGitStatusPrefetchForTesting()
      getSystemContext.cache.clear()
      getGitStatus.cache.clear()
      getGitStatus.cache.set(cwd, deferredGit)
      markShortGitStatusBudgetForNextContext()

      const first = await getSystemContext()
      expect(first.gitStatus).toBeUndefined()
      // Key was evicted from getSystemContext.cache on timeout!
      expect(getSystemContext.cache.has(cwd)).toBe(false)

      // Now git resolves; subsequent getSystemContext() picks it up WITHOUT manual cache clear.
      releaseGit('Current branch: recovered-after-timeout')
      const second = await getSystemContext()
      expect(second.gitStatus).toBe('Current branch: recovered-after-timeout')
    } finally {
      releaseGit('cleanup')
      clearGitStatusPrefetchForTesting()
      getSystemContext.cache.clear()
      getGitStatus.cache.clear()
      if (savedRemote === undefined) delete process.env.CLAUDE_CODE_REMOTE
      else process.env.CLAUDE_CODE_REMOTE = savedRemote
      if (savedExclude === undefined)
        delete process.env.CLAUDE_CODE_EXCLUDE_DYNAMIC_CONTEXT
      else process.env.CLAUDE_CODE_EXCLUDE_DYNAMIC_CONTEXT = savedExclude
      if (savedDisableGit === undefined)
        delete process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS
      else process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS = savedDisableGit
    }
  })

  test('#198 regression: startup read-ahead warms userContext without latching userContextConsumed & expireUserContextReadAhead invalidates', async () => {
    expect(USER_CONTEXT_READ_AHEAD_TTL_MS).toBe(12_000)
    clearUserContextReadAhead()
    getUserContext.cache.clear()

    await getUserContextReadAhead(USER_CONTEXT_READ_AHEAD_TTL_MS)
    expect(hasConsumedUserContext()).toBe(false)
    expect(
      getUserContextReadAheadStateForTesting()?.standsUntil,
    ).toBeGreaterThan(Date.now())

    expireUserContextReadAhead()
    expect(getUserContextReadAheadStateForTesting()?.standsUntil).toBe(0)

    await getUserContext()
    expect(hasConsumedUserContext()).toBe(true)
    expect(getUserContextReadAheadStateForTesting()).toBeUndefined()

    clearUserContextReadAhead()
    expect(hasConsumedUserContext()).toBe(false)
  })

  test('#311 regression: HookInputSchema preserves mcp_server.built_in across all 5 tool hook events', async () => {
    const { HookInputSchema } = await import(
      'src/entrypoints/sdk/coreSchemas.js'
    )
    const base = {
      session_id: 's1',
      transcript_path: '/tmp/t.jsonl',
      cwd: '/tmp',
    }
    const mcp_server = {
      name: 'claude-in-chrome',
      source: 'builtin',
      built_in: true as const,
    }
    const events = [
      {
        ...base,
        hook_event_name: 'PreToolUse',
        tool_name: 'mcp__claude-in-chrome__click',
        tool_input: {},
        tool_use_id: 'tu-1',
        mcp_server,
      },
      {
        ...base,
        hook_event_name: 'PermissionRequest',
        tool_name: 'mcp__claude-in-chrome__click',
        tool_input: {},
        mcp_server,
      },
      {
        ...base,
        hook_event_name: 'PostToolUse',
        tool_name: 'mcp__claude-in-chrome__click',
        tool_input: {},
        tool_response: {},
        tool_use_id: 'tu-2',
        mcp_server,
      },
      {
        ...base,
        hook_event_name: 'PostToolUseFailure',
        tool_name: 'mcp__claude-in-chrome__click',
        tool_input: {},
        tool_use_id: 'tu-3',
        error: 'boom',
        mcp_server,
      },
      {
        ...base,
        hook_event_name: 'PermissionDenied',
        tool_name: 'mcp__claude-in-chrome__click',
        tool_input: {},
        tool_use_id: 'tu-4',
        reason: 'denied',
        mcp_server,
      },
    ]
    const schema = HookInputSchema()
    for (const ev of events) {
      const parsed = schema.parse(ev) as {
        mcp_server?: { name: string; source: string; built_in?: true }
      }
      expect(parsed.mcp_server?.built_in).toBe(true)
    }
  })

  test('#11 regression: permission_denied abort reasons tag via=terminal|client cleanly', async () => {
    const { userPermissionDeniedAbortReason } = await import(
      'src/utils/hooks/interruptReason.js'
    )
    const sysClientCtrl = new AbortController()
    sysClientCtrl.abort(systemPermissionDeniedAbortReason('client'))
    expect(classifyInterruptAbortSignal(sysClientCtrl.signal)).toEqual({
      source: 'system',
      reason: 'permission_denied',
      via: 'client',
    })

    const userTermCtrl = new AbortController()
    userTermCtrl.abort(userPermissionDeniedAbortReason('terminal'))
    expect(classifyInterruptAbortSignal(userTermCtrl.signal)).toEqual({
      source: 'user',
      reason: 'permission_denied',
      via: 'terminal',
    })

    const userClientCtrl = new AbortController()
    userClientCtrl.abort(userPermissionDeniedAbortReason('client'))
    expect(classifyInterruptAbortSignal(userClientCtrl.signal)).toEqual({
      source: 'user',
      reason: 'permission_denied',
      via: 'client',
    })
  })

  test('#167 regression: claude-api skill declares disallowedTools Agent(web-fetch)', async () => {
    const { clearBundledSkills, getBundledSkills } = await import(
      'src/skills/bundledSkills.js'
    )
    const { registerClaudeApiSkill } = await import(
      'src/skills/bundled/claudeApi.js'
    )
    clearBundledSkills()
    registerClaudeApiSkill({ disabled: false })
    const skill = getBundledSkills().find(s => s.name === 'claude-api') as
      | { disallowedTools?: string[] }
      | undefined
    expect(skill?.disallowedTools).toEqual(['Agent(web-fetch)'])
    clearBundledSkills()
  })

  test('#389 regression: callMCPToolWithUrlElicitationRetry returns >50KB payload intact when innerCall === true', async () => {
    const { callMCPToolWithUrlElicitationRetry } = await import(
      'src/services/mcp/client/callTool.js'
    )
    const largePayload = 'x'.repeat(65_000)
    const mockClient = {
      type: 'connected' as const,
      name: 'large-mcp',
      config: {
        type: 'stdio' as const,
        command: 'echo',
        scope: 'local' as const,
      },
      capabilities: {},
      cleanup: async () => {},
      client: {
        callTool: async () => ({
          content: [{ type: 'text', text: largePayload }],
        }),
      },
    }
    const result = await callMCPToolWithUrlElicitationRetry({
      client: mockClient as never,
      clientConnection: mockClient as never,
      tool: 'big_result',
      args: {},
      signal: new AbortController().signal,
      setAppState: () => {},
      toolUseContext: {
        innerCall: true,
        options: { mainLoopModel: 'claude-sonnet-4-6' },
      } as never,
    })
    const text =
      typeof result.content === 'string'
        ? result.content
        : Array.isArray(result.content)
          ? result.content.map(b => (b.type === 'text' ? b.text : '')).join('')
          : ''
    expect(text.length).toBe(65_000)
    expect(text).toBe(largePayload)
  })
})

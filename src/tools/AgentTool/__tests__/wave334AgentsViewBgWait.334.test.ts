import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { shouldShowHookAskReasonOnFileDialog } from '../../../components/permissions/FilePermissionDialog/FilePermissionDialog.js'
import { isUnifiedSuggestion } from '../../../components/PromptInput/PromptInputFooterSuggestions.js'
import { ALL_AGENT_DISALLOWED_TOOLS } from '../../../constants/tools.js'
import { GIT_STATUS_TIMEOUT_MS } from '../../../context.js'
import {
  readBgJobState,
  saveBgSuggestedReply,
  withOwnJobStateLock,
  writeBgJobState,
} from '../../../daemon/jobState.js'
import { clearPendingWorkerRequestIfMatches } from '../../../hooks/toolPermission/handlers/swarmWorkerHandler.js'
import { markChildCompletionsTranscriptOnlyOnStop } from '../../../hooks/useCancelRequest.js'
import { shouldIncludeAgentRegistryInAtMention } from '../../../hooks/useTypeahead.js'
import {
  computeJobLabel,
  shouldAnimateAgentViewVoiceCursor,
} from '../../../screens/agentView/helpers.js'
import { getServerCacheKey } from '../../../services/mcp/connectionHelpers.js'
import { assembleToolPool } from '../../../tools.js'
import {
  extractAgentMentions,
  resolveAgentByMention,
} from '../../../utils/attachments/shared.js'
import { buildHandoffEligibilityMap } from '../../../utils/bgCheckpoint.js'
import { applyMarkdown } from '../../../utils/markdown.js'
import { MessageQueueManager } from '../../../utils/messageQueueManager.js'
import {
  createThrottledHostProbe,
  formatPrintBgWaitHostGoneMessage,
  isPrintHostGoneDetectionEnabled,
  shouldGiveUpForHostGone,
} from '../../../utils/printBgWaitCore.js'
import {
  _resetStdoutDrainStateForTesting,
  getStdoutReaderGoneAt,
  markStdoutReaderError,
} from '../../../utils/process.js'
import {
  REPLACED_ADDRESS_MODEL_ENV_KEYS,
  stripNonClaudeModelsBesideGateway,
} from '../../../utils/settings/hostModelOverlay.js'
import {
  CODE_MODE_MAX_SCRIPT_WAIT_MS,
  CODE_MODE_STALL_DEFER_FLAG,
  computeCodeModeWatchdogDeferralMs,
  DESKTOP_WRAPUP_SDK_MCP_SERVER_NAME,
  filterToolsForAgent,
} from '../agentToolUtils.js'
import {
  clearResumesInFlightForTests,
  getResumedSubagentFilesNotice,
  markSubagentCreatedInCurrentProcess,
  RESUMED_SUBAGENT_UNPUSHED_FILES_NOTICE,
} from '../resumeAgent.js'

const tempDirs: string[] = []
const origJobsDir = process.env.CLAUDE_JOBS_DIR

afterEach(() => {
  _resetStdoutDrainStateForTesting()
  clearResumesInFlightForTests()
  if (origJobsDir === undefined) {
    delete process.env.CLAUDE_JOBS_DIR
  } else {
    process.env.CLAUDE_JOBS_DIR = origJobsDir
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Wave 3B (2.1.331 → 2.1.334) Agents, AgentView, PrintBgWait, Mentions & Markdown', () => {
  test('#35: Ctrl+C stop marks unread childCompletion notifications transcript-only so no new turn starts', () => {
    const queue = new MessageQueueManager()
    queue.enqueuePendingNotification({
      value: 'child agent finished',
      mode: 'task-notification',
      taskId: 'child-1',
      childCompletion: { handbackRecipient: 'parent-1' },
    })
    queue.enqueuePendingNotification({
      value: 'normal notification',
      mode: 'task-notification',
      taskId: 'other-1',
    })

    const changed = markChildCompletionsTranscriptOnlyOnStop(queue)
    expect(changed).toBe(1)
    const snapshot = queue.getCommands()
    const childCmd = snapshot.find(c => c.taskId === 'child-1')
    const otherCmd = snapshot.find(c => c.taskId === 'other-1')
    expect(childCmd?.shouldQuery).toBe(false)
    expect(otherCmd?.shouldQuery).toBeUndefined()
  })

  test('#42: FilePermissionDialog shows PreToolUse hook ask reason on Read/Edit/Write prompts', () => {
    expect(
      shouldShowHookAskReasonOnFileDialog({
        behavior: 'ask',
        message: 'Hook requires confirmation',
        decisionReason: {
          type: 'hook',
          hookName: 'PreToolUse:Read',
          reason: 'sensitive config file',
        },
      }),
    ).toBe(true)

    expect(
      shouldShowHookAskReasonOnFileDialog({
        behavior: 'ask',
        message: 'Normal ask',
        decisionReason: {
          type: 'other',
          reason: 'outside cwd',
        },
      }),
    ).toBe(false)

    expect(
      shouldShowHookAskReasonOnFileDialog(
        {
          behavior: 'ask',
          message: 'Hook ask',
          decisionReason: {
            type: 'hook',
            hookName: 'PreToolUse:Edit',
            reason: 'audit',
          },
        },
        { type: 'remote-agent' },
      ),
    ).toBe(false)
  })

  test('#78 & #472: Code Mode subagent stall watchdog defers while script runs up to 2h', () => {
    expect(CODE_MODE_MAX_SCRIPT_WAIT_MS).toBe(7_200_000)
    expect(CODE_MODE_STALL_DEFER_FLAG).toBe('tengu_elegant_koala')

    // Script actively running (msSinceLoopWaited === 0), elapsed 600_000ms (< 2h): defer!
    const deferMs = computeCodeModeWatchdogDeferralMs({
      stallMs: 600_000,
      msSinceLoopWaited: 0,
      elapsedMs: 600_000,
    })
    expect(deferMs).toBe(600_000)

    // Script running for 5s since loop waited: defer remaining stall budget
    expect(
      computeCodeModeWatchdogDeferralMs({
        stallMs: 600_000,
        msSinceLoopWaited: 5_000,
        elapsedMs: 600_000,
      }),
    ).toBe(595_000)

    // Script exceeded 2h + stall cap: <= 0 so watchdog fires
    expect(
      computeCodeModeWatchdogDeferralMs({
        stallMs: 600_000,
        msSinceLoopWaited: 0,
        elapsedMs: CODE_MODE_MAX_SCRIPT_WAIT_MS + 600_000,
      }),
    ).toBe(0)
  })

  test('#110: Claude Desktop Code tab strips non-claude model IDs beside gateway address', () => {
    expect(REPLACED_ADDRESS_MODEL_ENV_KEYS).toContain('ANTHROPIC_DEFAULT_MODEL')
    expect(REPLACED_ADDRESS_MODEL_ENV_KEYS).toContain(
      'CLAUDE_CODE_SUBAGENT_MODEL',
    )

    const cleaned = stripNonClaudeModelsBesideGateway(
      {
        ANTHROPIC_BASE_URL: 'https://gateway.example.com',
        ANTHROPIC_DEFAULT_MODEL: 'my-gateway/model-1',
        ANTHROPIC_SMALL_FAST_MODEL: 'claude-haiku-4-5',
        CLAUDE_CODE_SUBAGENT_MODEL: 'custom-subagent-model',
        OTHER_ENV: 'keep',
      },
      { firstPartyCodeTab: true, source: 'userSettings' },
    )
    expect(cleaned.env.ANTHROPIC_DEFAULT_MODEL).toBeUndefined()
    expect(cleaned.env.CLAUDE_CODE_SUBAGENT_MODEL).toBeUndefined()
    expect(cleaned.env.ANTHROPIC_SMALL_FAST_MODEL).toBe('claude-haiku-4-5')
    expect(cleaned.env.OTHER_ENV).toBe('keep')
    expect(cleaned.strippedKeys).toContain('ANTHROPIC_DEFAULT_MODEL')
    expect(cleaned.strippedKeys).toContain('CLAUDE_CODE_SUBAGENT_MODEL')

    // Managed policySettings are never stripped
    const keptManaged = stripNonClaudeModelsBesideGateway(
      {
        ANTHROPIC_BASE_URL: 'https://gateway.example.com',
        ANTHROPIC_DEFAULT_MODEL: 'custom-org-model',
      },
      { firstPartyCodeTab: true, source: 'policySettings' },
    )
    expect(keptManaged.strippedKeys).toEqual([])
    expect(keptManaged.env.ANTHROPIC_DEFAULT_MODEL).toBe('custom-org-model')
  })

  test('#156: resumed subagent gets one-time unpushed files notice on runner process restart', () => {
    const notice = getResumedSubagentFilesNotice(
      'agent-from-prev-process',
      true,
      {
        isRunnerResume: true,
        killswitchOn: false,
      },
    )
    expect(notice?.text).toBe(RESUMED_SUBAGENT_UNPUSHED_FILES_NOTICE)
    expect(notice?.text).toContain('not pushed')

    // Marking told makes it one-time
    notice?.told()
    expect(
      getResumedSubagentFilesNotice('agent-from-prev-process', true, {
        isRunnerResume: true,
        killswitchOn: false,
      }),
    ).toBeUndefined()

    // Subagent created in current process does not get the notice
    markSubagentCreatedInCurrentProcess('agent-created-here')
    expect(
      getResumedSubagentFilesNotice('agent-created-here', true, {
        isRunnerResume: true,
        killswitchOn: false,
      }),
    ).toBeUndefined()
  })

  test('#199: git status timeout is 30 seconds', () => {
    expect(GIT_STATUS_TIMEOUT_MS).toBe(30_000)
  })

  test('#211: MCP memo cache key distinguishes same-named servers with different configs', () => {
    const keyA = getServerCacheKey('shared-mcp', {
      type: 'stdio',
      command: 'server-a',
      args: [],
      scope: 'project',
    })
    const keyB = getServerCacheKey('shared-mcp', {
      type: 'stdio',
      command: 'server-b',
      args: [],
      scope: 'project',
    })
    expect(keyA).not.toBe(keyB)
  })

  test('#227: subagents exclude EndConversation, ccd_turn wrap-up tools, and holdsShippedName disallowed stand-ins', () => {
    expect(ALL_AGENT_DISALLOWED_TOOLS).toContain('EndConversation')
    expect(DESKTOP_WRAPUP_SDK_MCP_SERVER_NAME).toBe('ccd_turn')

    const makeTool = (name: string, extra: Record<string, unknown> = {}) =>
      ({
        name,
        isEnabled: () => true,
        ...extra,
      }) as Parameters<typeof filterToolsForAgent>[0]['tools'][number]

    const tools = [
      makeTool('Read'),
      makeTool('EndConversation'),
      makeTool('mcp__ccd_turn__wrap_up', {
        isMcp: true,
        mcpInfo: {
          serverName: 'ccd_turn',
          toolName: 'wrap_up',
          serverType: 'sdk',
        },
      }),
      makeTool('TaskList', {
        isMcp: true,
        mcpInfo: {
          serverName: 'desktop_tasks',
          toolName: 'TaskList',
          holdsShippedName: true,
        },
      }),
    ]

    // Async subagent excludes disallowed built-ins AND holdsShippedName stand-ins AND ccd_turn
    const filtered = filterToolsForAgent({
      tools,
      isBuiltIn: false,
      isAsync: true,
    })
    const names = filtered.map(t => t.name)
    expect(names).toContain('Read')
    expect(names).not.toContain('EndConversation')
    expect(names).not.toContain('mcp__ccd_turn__wrap_up')
    expect(names).not.toContain('TaskList')

    // assembleToolPool replaces built-in tool when holdsShippedName stand-in exists
    const standIn = [
      makeTool('TaskList', {
        isMcp: true,
        mcpInfo: {
          serverName: 'desktop_tasks',
          toolName: 'TaskList',
          holdsShippedName: true,
        },
      }),
    ]
    const pool = assembleToolPool(
      {
        mode: 'default',
        additionalWorkingDirectories: new Map(),
        alwaysAllowRules: {},
        alwaysDenyRules: {},
        alwaysAskRules: {},
        isBypassPermissionsModeAvailable: false,
      },
      standIn,
    )
    const taskListTools = pool.filter(t => t.name === 'TaskList')
    expect(taskListTools).toHaveLength(1)
    expect(taskListTools[0]?.isMcp).toBe(true)
  })

  test('#231 & #233: AgentView computeJobLabel is fast on huge prompts & voice cursor stops in screen reader mode', () => {
    const hugePrompt = `fix login flow ${'x'.repeat(250_000)}`
    const job = {
      intent: hugePrompt,
      template: 'bg',
      state: 'working',
      tempo: 'active',
      cwd: '/tmp',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as Parameters<typeof computeJobLabel>[0]

    const start = performance.now()
    const first = computeJobLabel(job)
    const second = computeJobLabel(job)
    const elapsedMs = performance.now() - start
    expect(first).toBe('fix login flow…')
    expect(second).toBe(first)
    expect(elapsedMs).toBeLessThan(20)

    expect(
      shouldAnimateAgentViewVoiceCursor({
        voiceState: 'recording',
        prefersReducedMotion: false,
        isScreenReaderActive: false,
      }),
    ).toBe(true)
    expect(
      shouldAnimateAgentViewVoiceCursor({
        voiceState: 'recording',
        prefersReducedMotion: false,
        isScreenReaderActive: true,
      }),
    ).toBe(false)
    expect(
      shouldAnimateAgentViewVoiceCursor({
        voiceState: 'recording',
        prefersReducedMotion: true,
        isScreenReaderActive: false,
      }),
    ).toBe(false)
  })

  test('#252: remote MCP task handoff eligibility prevents duplicate execution without custom headers', () => {
    const configs: Record<
      string,
      {
        type?: string
        headers?: Record<string, string>
        headersHelper?: string
      }
    > = {
      'remote-srv': { type: 'http' },
      'authed-srv': {
        type: 'http',
        headers: { Authorization: 'Bearer tok' },
      },
    }
    const eligibility = buildHandoffEligibilityMap(
      {
        'mcp-1': {
          id: 'mcp-1',
          type: 'mcp_task',
          status: 'running',
          protocol: 'sep2663',
          sidecarSessionId: 'sess-1',
          transportFingerprint: 'http:https://mcp.example.com',
          serverName: 'remote-srv',
        },
        'mcp-with-headers': {
          id: 'mcp-with-headers',
          type: 'mcp_task',
          status: 'running',
          protocol: 'sep2663',
          sidecarSessionId: 'sess-1',
          transportFingerprint: 'http:https://authed.example.com',
          serverName: 'authed-srv',
        },
      },
      {
        currentSessionId: 'sess-1',
        resolveMcpServerConfig: name => configs[name],
      },
    )
    expect(eligibility.get('mcp-1')).toBe(true)
    expect(eligibility.get('mcp-with-headers')).toBe(false)
  })

  test('#286: bare @ does not populate named subagent registry when no teammates match', () => {
    expect(shouldIncludeAgentRegistryInAtMention('', 0)).toBe(false)
    expect(shouldIncludeAgentRegistryInAtMention('c', 0)).toBe(true)
    expect(shouldIncludeAgentRegistryInAtMention('', 1)).toBe(true)
  })

  test('#324: SDK printBgWait ends background tasks once host is gone & no subagent runs; =0 opts out', () => {
    expect(isPrintHostGoneDetectionEnabled({})).toBe(true)
    expect(
      isPrintHostGoneDetectionEnabled({
        CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: '0',
      }),
    ).toBe(false)

    // Reader-gone latch records EPIPE timestamp
    markStdoutReaderError('EPIPE', 12_345)
    expect(getStdoutReaderGoneAt()).toBe(12_345)

    // Host gone with only bg shell -> give up
    expect(
      shouldGiveUpForHostGone({
        hostGoneAt: 10_000,
        hasActiveTeammates: false,
        runningBackgroundTasks: [
          {
            id: 'sh-1',
            type: 'local_bash',
            isBackgrounded: true,
            startTime: 5_000,
          },
        ],
      }),
    ).toBe(true)

    // Host gone but a subagent is still running -> keep waiting
    expect(
      shouldGiveUpForHostGone({
        hostGoneAt: 10_000,
        hasActiveTeammates: false,
        runningBackgroundTasks: [
          { id: 'ag-1', type: 'local_agent', startTime: 5_000 },
        ],
      }),
    ).toBe(false)

    // Throttled keep_alive probe
    let sent = 0
    let clock = 1_000
    const probe = createThrottledHostProbe(
      () => {
        sent++
      },
      true,
      () => clock,
      30_000,
    )
    expect(probe()).toBe(false)
    clock += 30_000
    expect(probe()).toBe(true)
    expect(sent).toBe(1)

    expect(formatPrintBgWaitHostGoneMessage('shell "watch"')).toContain(
      'CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0',
    )
  })

  test('#453: @-mentions resolve agents whose names contain "agent-"', () => {
    const agents = [
      { agentType: 'agent-reviewer' },
      { agentType: 'my-agent-helper' },
      { agentType: 'explore' },
    ]
    const extracted = extractAgentMentions(
      'Ask @"agent-reviewer (agent)" and @"my-agent-helper (agent)"',
    )
    expect(extracted).toEqual(['agent-reviewer', 'my-agent-helper'])
    expect(resolveAgentByMention(agents, 'agent-reviewer')?.agentType).toBe(
      'agent-reviewer',
    )
    expect(resolveAgentByMention(agents, 'my-agent-helper')?.agentType).toBe(
      'my-agent-helper',
    )
    expect(resolveAgentByMention(agents, 'agent-explore')?.agentType).toBe(
      'explore',
    )
  })

  test('#488: markdown task list checkboxes render when item starts with heading, quote, list, or code block', () => {
    const mdHeading = '- [x] # Heading task'
    const mdQuote = '- [ ] > Quoted task'
    const mdCode = '- [x] ```ts\n      const x = 1\n      ```'
    const mdList = '- [ ] - nested item'

    expect(applyMarkdown(mdHeading, 'dark')).toContain('[x]')
    expect(applyMarkdown(mdQuote, 'dark')).toContain('[ ]')
    expect(applyMarkdown(mdCode, 'dark')).toContain('[x]')
    expect(applyMarkdown(mdList, 'dark')).toContain('[ ]')
  })

  test('#496: slash commands named agent-*, file-*, mcp-resource-*, mcp-template* are not unified suggestions', () => {
    for (const id of [
      'agent-review',
      'file-sync',
      'mcp-resource-check',
      'mcp-template-gen',
    ]) {
      expect(
        isUnifiedSuggestion({
          id,
          displayText: `/${id}`,
          metadata: { type: 'prompt', name: id },
        }),
      ).toBe(false)
    }

    // Genuine @-mention suggestions remain unified
    expect(
      isUnifiedSuggestion({ id: 'file-src/a.ts', displayText: 'src/a.ts' }),
    ).toBe(true)
    expect(
      isUnifiedSuggestion({
        id: 'agent-explore',
        displayText: 'explore (agent)',
      }),
    ).toBe(true)
  })

  test('#523: saving suggestedReply under own-state lock does not revert an answered row to blocked', async () => {
    const jobsDir = mkdtempSync(join(tmpdir(), 'jobs-523-'))
    tempDirs.push(jobsDir)
    process.env.CLAUDE_JOBS_DIR = jobsDir

    const short = 'job523'
    const now = new Date().toISOString()
    writeBgJobState(short, {
      id: short,
      short,
      template: 'bg',
      intent: 'test',
      cwd: jobsDir,
      state: 'working',
      tempo: 'blocked',
      needs: 'Proceed with deploy?',
      createdAt: now,
      updatedAt: now,
    } as unknown as Parameters<typeof writeBgJobState>[1])

    // Answer transitions blocked -> active under lock while suggestedReply races behind it
    const answerPromise = withOwnJobStateLock(short, async () => {
      await new Promise(r => setTimeout(r, 15))
      const cur = readBgJobState(short)!
      writeBgJobState(short, {
        ...cur,
        tempo: 'active',
        needs: undefined,
        suggestedReply: undefined,
      })
    })
    const savePromise = saveBgSuggestedReply(
      short,
      'yes, deploy',
      'Proceed with deploy?',
    )

    const [, saved] = await Promise.all([answerPromise, savePromise])
    expect(saved).toBe(false)
    const finalState = readBgJobState(short)
    expect(finalState?.tempo).toBe('active')
    expect(finalState?.suggestedReply).toBeUndefined()
  })

  test('#533: clearPendingWorkerRequestIfMatches only clears when toolUseId matches', () => {
    const state = {
      pendingWorkerRequest: {
        toolName: 'Bash',
        toolUseId: 'tu-later',
        description: 'run tests',
      },
    }
    // Earlier tool call finishing must NOT clear later tool call's indicator
    const afterEarlier = clearPendingWorkerRequestIfMatches(state, 'tu-earlier')
    expect(afterEarlier).toBe(state)
    expect(afterEarlier.pendingWorkerRequest?.toolUseId).toBe('tu-later')

    // Matching tool call clears indicator
    const afterLater = clearPendingWorkerRequestIfMatches(state, 'tu-later')
    expect(afterLater.pendingWorkerRequest).toBeNull()
  })
})

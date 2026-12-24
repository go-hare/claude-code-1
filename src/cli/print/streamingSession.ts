/**
 * Headless bidirectional streaming session orchestrator (`runHeadlessStreaming`).
 *
 * Constructs `HeadlessStreamingContext`, wires signal/auth/rate-limit listeners,
 * resumes interrupted turns, and composes the MCP/plugin, turn-runner, background
 * wake, and inbound control-loop subsystems.
 */
import type { StdoutMessage } from 'src/entrypoints/sdk/controlTypes.js'
import type { StructuredIO } from 'src/cli/structuredIO.js'
import type {
  MCPServerConnection,
  McpSdkServerConfig,
} from 'src/services/mcp/types.js'
import type { Command } from 'src/commands.js'
import type { Tools } from 'src/Tool.js'
import type { Message } from 'src/types/message.js'
import type { CanUseToolFn } from 'src/hooks/useCanUseTool.js'
import {
  type HeadlessSetAppState,
  HeadlessControlPlane,
  type HeadlessAppState,
  reregisterChannelHandlerAfterReconnect,
  handleOrphanedPermissionResponse,
} from 'src/cli/headless/HeadlessControlPlane.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import {
  type ThinkingConfig,
  modelSupportsAdaptiveThinking,
} from 'src/utils/thinking.js'
import type { SDKStatus } from 'src/entrypoints/agentSdkTypes.js'
import {
  hasStoredPromptOrReply,
  type OverdueSessionStartHooks,
  type TurnInterruptionState,
} from 'src/utils/conversationRecovery.js'
import type { PlanModeOnResume } from 'src/utils/permissions/planModeResume.js'
import type { HookDeferredToolAttachment } from 'src/utils/attachments.js'
import type { AppState } from 'src/state/AppStateStore.js'
import { registerHookHeartbeatSink } from '../../utils/hooks/hookHeartbeat.js'
import {
  getInitJsonSchema,
  getSessionId,
  getTotalCostUSD,
} from 'src/bootstrap/state.js'
import { QueryEngine } from 'src/QueryEngine.js'
import { RemoteIO } from 'src/cli/remoteIO.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { resolvePrintSystemPrompt } from './outputFormatting.js'
import {
  addTranscriptMirror,
  flushSessionStorage,
  getCurrentSessionTitle,
  wasTurnStoppedByHook,
  isTrailingNoReplyNote,
  stripUnresumedInterruptedMessages,
  markNotChainParent,
} from 'src/utils/sessionStorage.js'
import {
  buildSessionStartTitleChangedFrame,
  CloudUsageLimitNotificationGuard,
  evaluateRestartRescueSuppression,
  INTERRUPTED_RESULT_FLUSH_MAX_MS,
  INTERRUPTED_RESULT_WAIT_MAX_MS,
  InterruptedResultWait,
  PreTurnInterruptSparesTracker,
  ReadyIdleMonitor,
  SendNowAndDrainLatch,
  shouldEnableReadyIdleMonitor,
  shouldHoldShutdownForPrintSignal,
  StopRetirementTracker,
  writeReadyIdle,
} from './wave337PrintRuntime.js'
import {
  setHeldRequiresActionProvider,
  setPermissionModeChangedListener,
  notifyInternalMetadataChanged,
  notifySessionStateChanged,
  keepSessionTurnOpen,
  letSessionTurnClose,
  getSessionState,
} from 'src/utils/sessionState.js'
import { feature } from 'bun:bundle'
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk'
import { randomUUID, type UUID } from 'crypto'
import {
  PendingReRunSendsTracker,
  CcrFolderRestorer,
  CostMetadataPusher,
  type RescueYieldCommandHead,
} from './startupAndAccount.js'
import { CutOffReRunStopTracker } from '../rapidFollowupPreempt.js'
import { RetractedWireUuidTracker } from 'src/query/queryHelpers.js'
import type { PromptVariant } from 'src/services/PromptSuggestion/promptSuggestion.js'
import { AwsAuthStatusManager } from 'src/utils/awsAuthStatusManager.js'
import {
  type ClaudeAILimits,
  statusListeners,
} from 'src/services/claudeAiLimits.js'
import { isClaudeAISubscriber, getOauthAccountInfo } from 'src/utils/auth.js'
import { toSDKRateLimitInfo } from 'src/utils/messages/mappers.js'
import {
  enqueue,
  getCommandQueueSnapshot,
  subscribeToCommandQueue,
  getCommandsByMaxPriority,
  getCommandQueue,
  peek,
} from 'src/utils/messageQueueManager.js'
import { isPrintQueueableCommand } from 'src/cli/printPromptBatch.js'
import { setProjectsThreadStateSource } from 'src/utils/processUserInput/projectsThreadState.js'
import { extractReadFilesFromMessages } from 'src/utils/queryHelpers.js'
import { getStdoutReaderGoneAt } from 'src/utils/process.js'
import {
  createThrottledHostProbe,
  isPrintHostGoneDetectionEnabled,
} from '../printBgWait.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { getCwd } from 'src/utils/cwd.js'
import { READ_FILE_STATE_CACHE_SIZE } from 'src/utils/fileStateCache.js'
import { ToolStateSlots } from 'src/utils/toolState.js'
import { createTaskRegistry } from 'src/utils/taskRegistry.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import { removeInterruptedMessage } from './interruptAndCancel.js'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { QueuedCommand } from 'src/types/textInputTypes.js'
import { getModelOptions } from 'src/utils/model/modelOptions.js'
import {
  getDefaultMainLoopModel,
  parseUserSpecifiedModel,
} from 'src/utils/model/model.js'
import {
  modelSupportsEffort,
  modelSupportsMaxEffort,
  EFFORT_LEVELS,
} from 'src/utils/effort.js'
import { isFastModeSupportedByModel } from 'src/utils/fastMode.js'
import { modelSupportsAutoMode } from 'src/utils/betas.js'
import { createIdleTimeoutManager } from 'src/utils/idleTimeout.js'
import type { HeadlessStreamingContext } from './streamingTypes.js'
import {
  setBackgroundCeilingProvider,
  setSpawnedTurnTakenCallback,
} from 'src/utils/plugins/functionHooksModules.js'
import { logForDiagnosticsNoPII } from 'src/utils/diagLogs.js'
import { createAbortErrorReason } from 'src/utils/abortController.js'
import {
  extendShutdownCleanupBudget,
  gracefulShutdown,
  markPrintModeSignalHandlersRegistered,
} from 'src/utils/gracefulShutdown.js'
import { registerCleanup } from 'src/utils/cleanupRegistry.js'
import { getRunningTasks } from '../../utils/task/framework.js'
import { isBackgroundTask } from '../../tasks/types.js'
import { initializeStreamingMcpAndPlugins } from './mcpAndPlugins.js'
import { createTurnRunner, LocalGoalMetadataForwarder } from './turnRunner.js'
import {
  handlePrintHostCommandLifecycle,
  shouldSuppressPrintTaskNotificationCommand,
} from './turnDrain.js'
import { shouldSuppressForeignBackgroundShellStoppedNotice } from '../../utils/messages/attachmentNormalizer.js'

import { isResumeInterruptedTurnEnabled } from '../../utils/residualFinalEnvGates.js'
export { shouldSuppressPrintTaskNotificationCommand }

/**
 * Official 2.1.340 (#144): filter foreign background shell stopped notices
 * (both `task_status` attachments and `<task-notification>` user messages)
 * from initial streaming print messages in side chats (`CLAUDE_CODE_SIDE_CHAT`)
 * and forked sessions (`--fork-session`).
 */
export function filterForeignBackgroundShellStoppedNotices(
  messages: Message[],
  opts: {
    isForkedSession?: boolean
    ownedTaskIds?: ReadonlySet<string>
    env?: NodeJS.ProcessEnv
  } = {},
): Message[] {
  return messages.filter(msg => {
    if (msg.type === 'attachment') {
      const att = msg.attachment as {
        type?: string
        status?: string
        taskType?: string
        taskId?: string
        isForkedSession?: boolean
        ownedByParentSession?: boolean
      }
      if (att?.type !== 'task_status') {
        return true
      }
      if (att.taskId && opts.ownedTaskIds?.has(att.taskId)) {
        return true
      }
      return !shouldSuppressForeignBackgroundShellStoppedNotice(
        {
          status: att.status,
          taskType: att.taskType,
          isForkedSession:
            att.isForkedSession === true || opts.isForkedSession === true,
          ownedByParentSession: att.ownedByParentSession,
        },
        opts.env,
      )
    }
    if (msg.type === 'user') {
      const content = msg.message?.content
      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content) &&
              content.length === 1 &&
              content[0] !== null &&
              typeof content[0] === 'object' &&
              (content[0] as { type?: unknown }).type === 'text' &&
              typeof (content[0] as { text?: unknown }).text === 'string'
            ? (content[0] as { text: string }).text
            : undefined
      if (
        text !== undefined &&
        shouldSuppressPrintTaskNotificationCommand(text, opts)
      ) {
        return false
      }
    }
    return true
  })
}
import { setupUdsInboxLoop, setupKairosCronLoop } from './backgroundLoops.js'
import { startControlInputLoop } from './controlLoop.js'

/**
 * Official 2.1.333 (#271): determine whether an idle headless streaming
 * session should immediately drain pending SDK events and wake `run()` when a
 * background command or agent finishes while Claude is idle, so Claude
 * Desktop's Code tab shows the notice without requiring a reload.
 */
export function shouldWakeIdleStreamOnQueueUpdate(opts: {
  running: boolean
  endSessionRequested?: boolean
  hostEngineClosed: boolean
  shuttingDown: boolean
  hasQueueableCommand: boolean
}): boolean {
  if (
    opts.running ||
    opts.endSessionRequested ||
    opts.hostEngineClosed ||
    opts.shuttingDown
  ) {
    return false
  }
  return opts.hasQueueableCommand
}

export function runHeadlessStreaming<
  TState extends HeadlessAppState = AppState,
>(
  structuredIO: StructuredIO,
  mcpClients: MCPServerConnection[],
  commands: Command[],
  tools: Tools,
  initialMessages: Message[],
  canUseTool: CanUseToolFn,
  sdkMcpConfigs: Record<string, McpSdkServerConfig>,
  getAppStateParam: () => TState,
  setAppStateParam: HeadlessSetAppState<TState>,
  agents: AgentDefinition[],
  options: {
    continue?: boolean | undefined
    resume?: string | boolean | undefined
    forkSession?: boolean | undefined
    verbose: boolean | undefined
    jsonSchema: Record<string, unknown> | undefined
    permissionPromptToolName: string | undefined
    allowedTools: string[] | undefined
    thinkingConfig: ThinkingConfig | undefined
    maxTurns: number | undefined
    maxBudgetUsd: number | undefined
    taskBudget: { total: number } | undefined
    systemPrompt: string | undefined
    appendSystemPrompt: string | undefined
    /** Official --append-subagent-system-prompt (Task-tool subagents only). */
    appendSubagentSystemPrompt?: string | undefined
    userSpecifiedModel: string | undefined
    fallbackModel: string | undefined
    replayUserMessages?: boolean | undefined
    includePartialMessages?: boolean | undefined
    /** densable 2.1.283 — SDK sessionStore transcript_mirror frames */
    sessionMirror?: boolean | undefined
    /** densable 2.1.219 #6 — nested subagent text/thinking on stream-json */
    forwardSubagentText?: boolean | undefined
    enableAuthStatus?: boolean | undefined
    agent?: string | undefined
    setSDKStatus?: (status: SDKStatus) => void
    promptSuggestions?: boolean | undefined
    workload?: string | undefined
    overdueSessionStartHooks?: OverdueSessionStartHooks | undefined
    /** Official --reply-on-resume: auto-continue interrupted turn on resume. */
    replyOnResume?: boolean | undefined
    /** Official 2.1.325 #2316: resumed Code Mode session ended mid-script; wait for next prompt. */
    codeModeWaitForNextPrompt?: boolean | undefined
    /** densable #27 stream-json commands_changed emission gate */
    outputFormat?: string | undefined
    /** Official Jqy `planModeOnResume` — restored | declined | none */
    planModeOnResume?: PlanModeOnResume
    /** Official JNs `F` — `$2l` attachment from resume, consumed on first ask. */
    deferredToolUse?: HookDeferredToolAttachment
    /**
     * Official `fu` — CLI `--permission-mode` supplied this invocation.
     * densable ne host reads this on claim_session.
     */
    permissionModeSuppliedOnInvocation?: boolean
    /**
     * densable `D.sdkUrl` — when set, headless wires
     * `createHeadlessHearthMount` (Ga) + sync("startup").
     */
    sdkUrl?: string | undefined
    subscribeAppState?: (listener: () => void) => () => void
    /** Official 2.1.335 (#42): rewind cut loaded from resumed transcript. */
    rewindCut?: import('src/utils/sessionStorage/transcriptLoader.js').LoadedRewindCut
    /** Official 2.1.354 (#37): lets `print.ts` release SIGTERM/SIGINT hold AFTER stdout reply is written. */
    onRegisterShutdownFlush?: (release: () => void) => void
  },
  turnInterruptionState?: TurnInterruptionState,
  /**
   * Official requestDialog host (cvf) armed in runHeadless — refusal_fallback /
   * fable_overage / mcp_url_elicitation parks via ask → ToolUseContext.
   */
  printRequestDialog?: (
    spec: {
      kind: string
      default: unknown
      result?: () => {
        safeParse: (v: unknown) => { success: boolean; data?: unknown }
      }
    },
    payload: unknown,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>,
): AsyncIterable<StdoutMessage> {
  const getAppState = getAppStateParam as unknown as () => AppState
  const setAppState = setAppStateParam as unknown as (
    f: (prev: AppState) => AppState,
  ) => void
  // Official QueryEngine latches F once. Local print builds a new ask()
  // Same queue sendRequest() enqueues to — one FIFO for everything.
  const output = structuredIO.outbound

  // Official 2.1.323 #1970: register 30s hook progress heartbeat sink on the
  // headless/SDK output stream so long-running hooks keep the host alive.
  const rawUnregisterHookHeartbeatSink =
    options.outputFormat === 'stream-json' || Boolean(options.sdkUrl)
      ? registerHookHeartbeatSink(event => {
          output.enqueue({
            ...event,
            session_id: getSessionId(),
          } as unknown as StdoutMessage)
          output.enqueue({ type: 'keep_alive' })
        })
      : undefined

  let sessionListenersDisposed = false
  let disposeSessionListeners = () => {}
  const unregisterHookHeartbeatSink = () => {
    rawUnregisterHookHeartbeatSink?.()
    if (sessionListenersDisposed) return
    sessionListenersDisposed = true
    disposeSessionListeners()
  }

  // densable Bbr — stream-json sessionStore parent peels transcript_mirror frames
  let transcriptMirrorDisposed = false
  let transcriptMirrorOutput: typeof output | null = output
  let unsubscribeTranscriptMirror: (() => void) | undefined
  if (options.outputFormat === 'stream-json' && options.sessionMirror) {
    const maybeUnsub: unknown = addTranscriptMirror((filePath, entries) => {
      if (transcriptMirrorDisposed || transcriptMirrorOutput === null) return
      transcriptMirrorOutput.enqueue({
        type: 'transcript_mirror',
        filePath,
        entries,
      })
    })
    if (typeof maybeUnsub === 'function') {
      unsubscribeTranscriptMirror = maybeUnsub as () => void
    }
  }

  const pendingReRunSends = new PendingReRunSendsTracker()
  const cutOffReRunStopTracker = new CutOffReRunStopTracker()
  const wireRetractedTracker = new RetractedWireUuidTracker()
  const ccrFolderRestorer = new CcrFolderRestorer()
  const costMetadataPusher = new CostMetadataPusher(
    notifyInternalMetadataChanged,
  )
  // Official 2.1.335-2.1.337 shared print runtime trackers
  const interruptedResultWait = new InterruptedResultWait()
  options.onRegisterShutdownFlush?.(() => {
    interruptedResultWait.end()
  })
  const stopRetirementTracker = new StopRetirementTracker()
  if (options.rewindCut !== undefined) {
    stopRetirementTracker.setLoadedRewindCut(options.rewindCut)
    // Official 2.1.345 (#214): preserve active worktree cwd after rewind cut restoration.
    void import('src/utils/worktree.js')
      .then(({ ensureWorktreeCwdPreservedAfterRewind }) => {
        ensureWorktreeCwdPreservedAfterRewind()
      })
      .catch(() => {})
  }
  const preTurnInterruptSpares = new PreTurnInterruptSparesTracker()
  const sendNowDrainLatch = new SendNowAndDrainLatch()
  const usageLimitNotificationGuard = new CloudUsageLimitNotificationGuard()

  // Official 2.1.336 (#153): emit `system/session_title_changed` (`given_by: 'session_start'`)
  // after SessionStart hooks complete when running in headless/epoch-1 mode.
  {
    const workerEpoch = process.env.CLAUDE_CODE_WORKER_EPOCH
    const isEpochOneOrUnset = workerEpoch === undefined || workerEpoch === '1'
    const sessionStartTitle = getCurrentSessionTitle(getSessionId())
    if (
      isEpochOneOrUnset &&
      sessionStartTitle &&
      (options.outputFormat === 'stream-json' || Boolean(options.sdkUrl))
    ) {
      output.enqueue(
        buildSessionStartTitleChangedFrame(
          sessionStartTitle,
          getSessionId(),
          'session_start',
        ) as unknown as StdoutMessage,
      )
    }
  }
  const recoveredToolUseIds = new Set<string>()
  const mcpStartupAbortRef: { current: AbortController | null } = {
    current: null,
  }

  // Prompt suggestion tracking (push model)
  const suggestionState: {
    abortController: AbortController | null
    inflightPromise: Promise<void> | null
    lastEmitted: {
      text: string
      emittedAt: number
      promptId: PromptVariant
      generationRequestId: string | null
    } | null
    pendingSuggestion: {
      type: 'prompt_suggestion'
      suggestion: string
      uuid: UUID
      session_id: string
    } | null
    pendingLastEmittedEntry: {
      text: string
      promptId: PromptVariant
      generationRequestId: string | null
    } | null
  } = {
    abortController: null,
    inflightPromise: null,
    lastEmitted: null,
    pendingSuggestion: null,
    pendingLastEmittedEntry: null,
  }

  // Set up AWS auth status listener if enabled
  let unsubscribeAuthStatus: (() => void) | undefined
  if (options.enableAuthStatus) {
    const authStatusManager = AwsAuthStatusManager.getInstance()
    unsubscribeAuthStatus = authStatusManager.subscribe(status => {
      output.enqueue({
        type: 'auth_status',
        isAuthenticating: status.isAuthenticating,
        output: status.output,
        error: status.error,
        uuid: randomUUID(),
        session_id: getSessionId(),
      })
    })
  }

  // Set up rate limit status listener to emit SDKRateLimitEvent for all status changes.
  // Emitting for all statuses (including 'allowed') ensures consumers can clear warnings
  // when rate limits reset. The upstream emitStatusChange already deduplicates via isEqual.
  const rateLimitListener = (limits: ClaudeAILimits) => {
    const overageEnabled =
      limits.status === 'allowed_warning' &&
      limits.rateLimitType !== 'overage' &&
      isClaudeAISubscriber()
        ? getOauthAccountInfo()?.hasExtraUsageEnabled
        : undefined
    const rateLimitInfo = toSDKRateLimitInfo(limits, {
      ...(overageEnabled !== undefined && { overageEnabled }),
    })
    if (rateLimitInfo) {
      output.enqueue({
        type: 'rate_limit_event',
        rate_limit_info: rateLimitInfo,
        uuid: randomUUID(),
        session_id: getSessionId(),
      } as unknown as Parameters<typeof output.enqueue>[0])
    }
  }
  statusListeners.add(rateLimitListener)

  // Official 2.1.340 (#144): in side chats (`CLAUDE_CODE_SIDE_CHAT`) and
  // forked sessions, drop foreign background shell stopped notices inherited
  // from the parent session so Claude is not falsely told they stopped.
  const ownedTaskIds = new Set(Object.keys(getAppState().tasks ?? {}))
  const filteredInitialMessages = filterForeignBackgroundShellStoppedNotices(
    initialMessages,
    {
      isForkedSession: options.forkSession === true,
      ownedTaskIds,
    },
  )
  if (filteredInitialMessages.length !== initialMessages.length) {
    initialMessages.splice(
      0,
      initialMessages.length,
      ...filteredInitialMessages,
    )
  }

  // Messages for internal tracking, directly mutated by ask(). These messages
  // include Assistant, User, Attachment, and Progress messages.
  // TODO: Clean up this code to avoid passing around a mutable array.
  const mutableMessages: Message[] = initialMessages
  // densable print `uDo` — projects pDo source. GB + isProjectsSession still
  // default off; snapshotThreadState stays no-op until those gates pass.
  setProjectsThreadStateSource({
    messages: () => mutableMessages,
    isProjectsSession: () => false,
    isThread: () => false,
    isOverview: () => false,
    ownerRowsWrittenAt: () => undefined,
  })

  // densable T.current=P after loadInitialMessages — live array for W4g/lVr
  void import('../../utils/sandbox/sandboxNetworkHeadlessRefs.js').then(m => {
    m.setSandboxNetworkHeadlessMessages(mutableMessages)
  })

  // Seed the readFileState cache from the transcript (content the model saw,
  // with message timestamps) so getChangedFiles can detect external edits.
  // This cache instance persists across turns on the session QueryEngine, and
  // `seed_read_state` intents merge into it via HostEngine's sticky seed map.
  const readFileState = extractReadFilesFromMessages(
    initialMessages,
    getCwd(),
    READ_FILE_STATE_CACHE_SIZE,
  )
  const sessionToolState = new ToolStateSlots()
  const sessionTaskRegistry = createTaskRegistry(getAppState, setAppState)

  // Auto-resume interrupted turns on restart so CC continues from where it
  // left off without requiring the SDK to re-send the prompt.
  // Official --reply-on-resume (bg mid-turn fork / exit handoff) is the same
  // path without needing CLAUDE_CODE_RESUME_INTERRUPTED_TURN.
  // Official RESUME_INTERRUPTED_TURN densable.
  let resumeInterruptedTurnEnv = Boolean(
    process.env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN,
  )
  resumeInterruptedTurnEnv = isResumeInterruptedTurnEnabled()
  const shouldReplyOnResume =
    resumeInterruptedTurnEnv || Boolean(options.replyOnResume)
  // Official 2.1.323 #2078 & #2144 & 2.1.325 #2316 & 2.1.333 #214: never
  // auto-resume a turn stopped by a hook returning `continue: false`, nor a
  // trailing no-reply file arrival note right after a completed first reply,
  // nor a Code Mode session that ended mid-script (`waitForNextPrompt === true`),
  // nor a session that has no stored prompt or reply at all.
  // Official 2.1.335 (#26), 2.1.336 (#144), 2.1.337 (#356):
  // Suppress restart rescue when durable stop rows / non-stored-prompt tail /
  // stop-hook limit markers indicate the turn must not auto-rerun.
  const restartRescueSuppression = evaluateRestartRescueSuppression({
    messages: mutableMessages as unknown as Record<string, unknown>[],
    rescueSuppressed: stopRetirementTracker.rescueSuppressed,
  })
  const resumeBlockedByHookOrNoReplyNote =
    wasTurnStoppedByHook(mutableMessages) ||
    isTrailingNoReplyNote(mutableMessages) ||
    options.codeModeWaitForNextPrompt === true ||
    !hasStoredPromptOrReply(mutableMessages) ||
    (restartRescueSuppression.suppress &&
      restartRescueSuppression.reason !== 'tail_not_a_stored_prompt')
  if (
    turnInterruptionState &&
    turnInterruptionState.kind !== 'none' &&
    shouldReplyOnResume &&
    !resumeBlockedByHookOrNoReplyNote
  ) {
    logForDebugging(
      `[print.ts] Auto-resuming interrupted turn (kind: ${turnInterruptionState.kind}${options.replyOnResume ? ', reply-on-resume' : ''})`,
    )
    // densable BJr: tengu_resume_interrupted_turn surface/kind
    logEvent('tengu_resume_interrupted_turn', {
      surface:
        'print' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      kind: (turnInterruptionState.message.isMeta
        ? 'synthetic_continue'
        : 'resubmit') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })

    // Remove the interrupted message and its sentinel, then re-enqueue so
    // the model sees it exactly once. For mid-turn interruptions, the
    // deserialization layer transforms them into interrupted_prompt by
    // appending a synthetic "Continue from where you left off." message.
    removeInterruptedMessage(mutableMessages, turnInterruptionState.message)
    {
      const answered = new Set<string>()
      let lastAssistantUses: string[] = []
      for (const message of mutableMessages) {
        if (message.type === 'user') {
          const content = message.message?.content
          if (Array.isArray(content)) {
            for (const block of content) {
              if (
                block !== null &&
                typeof block === 'object' &&
                (block as { type?: unknown }).type === 'tool_result' &&
                typeof (block as { tool_use_id?: unknown }).tool_use_id ===
                  'string'
              ) {
                answered.add((block as { tool_use_id: string }).tool_use_id)
              }
            }
          }
        }
        if (message.type === 'assistant') {
          const content = message.message?.content
          lastAssistantUses = []
          if (Array.isArray(content)) {
            for (const block of content) {
              if (
                block !== null &&
                typeof block === 'object' &&
                (block as { type?: unknown }).type === 'tool_use' &&
                typeof (block as { id?: unknown }).id === 'string'
              ) {
                lastAssistantUses.push((block as { id: string }).id)
              }
            }
          }
        }
      }
      for (const id of lastAssistantUses) {
        if (!answered.has(id)) {
          recoveredToolUseIds.add(id)
        }
      }
    }
    const interruptedMsg =
      turnInterruptionState.message as typeof turnInterruptionState.message & {
        client_composed?: boolean
        seeded_summon?: boolean
        queueSkipSlashCommands?: boolean
      }
    const reRunUuid = randomUUID()
    const reRunCmd = {
      mode: 'prompt' as const,
      value: interruptedMsg.message!.content as string | ContentBlockParam[],
      uuid: reRunUuid,
      ...(interruptedMsg.client_composed === true ||
      interruptedMsg.queueSkipSlashCommands === true
        ? { skipSlashCommands: true }
        : {}),
      ...(interruptedMsg.client_composed === true ||
      interruptedMsg.seeded_summon === true
        ? { skipAttachments: true }
        : {}),
      ...(turnInterruptionState.endedOnApiError !== undefined &&
      recoveredToolUseIds.size === 0
        ? { yieldsToPersonPrompt: turnInterruptionState.endedOnApiError }
        : {}),
      ...(turnInterruptionState.endedOnApiErrorPastCalls !== undefined
        ? {
            yieldsToPersonPrompt:
              turnInterruptionState.endedOnApiErrorPastCalls,
            wentPastOpenCalls: true,
          }
        : {}),
    } as QueuedCommand & RescueYieldCommandHead
    pendingReRunSends.leaveItsSendsTo({
      uuid: reRunUuid,
      isMeta: interruptedMsg.isMeta === true,
      resumedTurnUserMessageUuid: interruptedMsg.uuid,
    })
    cutOffReRunStopTracker.arm(
      reRunUuid,
      interruptedMsg as unknown as Record<string, unknown>,
    )
    enqueue(reRunCmd)
  } else if (turnInterruptionState && turnInterruptionState.kind !== 'none') {
    // Official 2.1.323 #1981 & #2142: when an interrupted message is NOT
    // resumed, strip any synthetic NRR sentinel / meta continuation and mark
    // the interrupted message as non-chain-parent so the next user message
    // does not join onto it, while keeping real user messages visible (#2142).
    stripUnresumedInterruptedMessages(mutableMessages, turnInterruptionState)
    if (turnInterruptionState.message.uuid) {
      markNotChainParent(turnInterruptionState.message.uuid)
    }
  }

  // Official Evf + Svf parked-permission resume densable — when
  // resume-interrupted is on and external_metadata.pending_action is a
  // non-dialog permission, plan a short grace wait for a late control_response.
  // The actual wait runs at message-loop start (async) so unexpected answers
  // can still land via handleOrphanedPermissionResponse.
  let parkedPermissionResumePlan:
    | {
        wait: true
        parked: { request_id: string; tool_use_id: string }
        waitMs: number
      }
    | undefined
  if (shouldReplyOnResume && !options.codeModeWaitForNextPrompt) {
    try {
      const { planParkedPermissionResume } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../utils/userDialog.js') as typeof import('../../utils/userDialog.js')
      const { getSessionMetadataSnapshot } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../utils/sessionState.js') as typeof import('../../utils/sessionState.js')
      const meta = getSessionMetadataSnapshot()
      const plan = planParkedPermissionResume({
        resumeInterruptedTurn: true,
        pendingAction: meta.pending_action ?? null,
        restoreKind: turnInterruptionState?.kind ?? 'worker',
      })
      if (plan.wait) {
        parkedPermissionResumePlan = plan
        logForDebugging(
          `[print.ts] Parked permission toolUseID=${plan.parked.tool_use_id} request_id=${plan.parked.request_id} waitMs=${plan.waitMs}`,
        )
      }
    } catch {
      // densable optional
    }
  }

  const modelOptions = getModelOptions()
  const modelInfos = modelOptions.map(option => {
    const modelId = option.value === null ? 'default' : option.value
    const resolvedModel =
      modelId === 'default'
        ? getDefaultMainLoopModel()
        : parseUserSpecifiedModel(modelId)
    const hasEffort = modelSupportsEffort(resolvedModel)
    const hasAdaptiveThinking = modelSupportsAdaptiveThinking(resolvedModel)
    const hasFastMode = isFastModeSupportedByModel(option.value)
    const hasAutoMode = modelSupportsAutoMode(resolvedModel)
    return {
      name: modelId,
      value: modelId,
      displayName: option.label,
      description: option.description,
      ...(hasEffort && {
        supportsEffort: true,
        supportedEffortLevels: modelSupportsMaxEffort(resolvedModel)
          ? [...EFFORT_LEVELS]
          : EFFORT_LEVELS.filter(l => l !== 'max'),
      }),
      ...(hasAdaptiveThinking && { supportsAdaptiveThinking: true }),
      ...(hasFastMode && { supportsFastMode: true }),
      ...(hasAutoMode && { supportsAutoMode: true }),
    }
  })
  let activeUserSpecifiedModel = options.userSpecifiedModel

  // Official 2.1.326 #246 (`UPs`): rapid follow-up preemption controller for
  // SDK hosts that declared `rapidFollowupPreempt: true` in `initialize`.
  const {
    RapidFollowupPreemptController,
    declareSdkRapidFollowupPreempt,
    isRapidFollowupPreemptEnabled,
  } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../rapidFollowupPreempt.js') as typeof import('../rapidFollowupPreempt.js')

  const rapidFollowupDrain = {
    get abortController() {
      return streamCtx.abortController ?? undefined
    },
    endSessionRequested: false,
  }
  const rapidFollowupPreempt = new RapidFollowupPreemptController({
    messageQueue: {
      getCommandQueueSnapshot,
      subscribe: subscribeToCommandQueue,
    },
    drain: rapidFollowupDrain,
    enabled: isRapidFollowupPreemptEnabled,
    emit: frame => {
      output.enqueue({
        ...frame,
        uuid: randomUUID(),
        session_id: getSessionId(),
      } as unknown as StdoutMessage)
    },
  })
  const unsubscribeRapidFollowupPreempt = rapidFollowupPreempt.install()

  const idleTimeout = createIdleTimeoutManager(() => !streamCtx.running)

  // Single session-scoped QueryEngine backed by the unified HostEngine control
  // plane (closed-gate, turn queue, interrupt, and sticky control intents).
  const queryEngine = new QueryEngine({
    cwd: getCwd(),
    tools,
    commands,
    mcpClients,
    agents,
    canUseTool,
    getAppState,
    setAppState,
    initialMessages: mutableMessages,
    readFileCache: readFileState,
    customSystemPrompt: resolvePrintSystemPrompt(options.systemPrompt),
    appendSystemPrompt: options.appendSystemPrompt,
    appendSubagentSystemPrompt: options.appendSubagentSystemPrompt,
    userSpecifiedModel: activeUserSpecifiedModel,
    fallbackModel: options.fallbackModel,
    thinkingConfig: options.thinkingConfig,
    maxTurns: options.maxTurns,
    maxBudgetUsd: options.maxBudgetUsd,
    taskBudget: options.taskBudget,
    jsonSchema: getInitJsonSchema() ?? options.jsonSchema,
    verbose: options.verbose,
    replayUserMessages: options.replayUserMessages,
    includePartialMessages: options.includePartialMessages,
    replayAcksAtRequestDispatch:
      structuredIO instanceof RemoteIO
        ? () =>
            getFeatureValue_CACHED_MAY_BE_STALE(
              'tengu_ccr_replay_acks_at_request_dispatch',
              false,
            )
        : undefined,
    refreshTools: () => streamCtx.buildAllTools(streamCtx.getAppState()),
    refreshMcpClients: () => [
      ...streamCtx.getAppState().mcp.clients,
      ...streamCtx.sdkClients,
      ...streamCtx.dynamicMcpState.clients,
    ],
    forwardSubagentText: options.forwardSubagentText,
    handleElicitation: (serverName, params, elicitSignal) =>
      structuredIO.handleElicitation(
        serverName,
        params.message,
        undefined,
        elicitSignal,
        params.mode,
        params.url,
        'elicitationId' in params ? params.elicitationId : undefined,
      ),
    requestDialog: printRequestDialog,
    deferredToolUse: options.deferredToolUse,
    keptDeferredToolNotice:
      'A deferred tool call could not run because its MCP server is unavailable; the call was kept in the conversation.',
    dropsUnavailableDeferredTool: false,
    isPersistedTransport: Boolean(options.sdkUrl),
    setSDKStatus: status => {
      // Official 2.1.332 (#65) & 2.1.333 (#246): keep Remote Control / Desktop
      // / VS Code sessions showing as running (not idle) while `/compact` runs,
      // and preserve turn-scoped status & summary across compaction.
      if (status === 'compacting') {
        keepSessionTurnOpen()
        notifySessionStateChanged('running', undefined, {
          keepsTurnScopedMetadata: true,
        })
      } else if (status === null) {
        letSessionTurnClose()
      }
      output.enqueue({
        type: 'system',
        subtype: 'status',
        status: status as 'compacting' | null,
        session_id: getSessionId(),
        uuid: randomUUID(),
      })
    },
    toolState: sessionToolState,
    taskRegistry: sessionTaskRegistry,
    hostOwnsPermissionMode: true,
    mirrorCommandLifecycleToSdk: false,
    onCommandLifecycle: (uuid, state) => {
      handlePrintHostCommandLifecycle(streamCtx, uuid, state)
    },
    ...(feature('HISTORY_SNIP')
      ? {
          snipReplay: (yielded: Message, store: Message[]) => {
            /* eslint-disable @typescript-eslint/no-require-imports */
            const snipProjection =
              require('../../services/compact/snipProjection.js') as typeof import('../../services/compact/snipProjection.js')
            const snipModule =
              require('../../services/compact/snipCompact.js') as typeof import('../../services/compact/snipCompact.js')
            /* eslint-enable @typescript-eslint/no-require-imports */
            if (!snipProjection.isSnipBoundaryMessage(yielded)) {
              return undefined
            }
            return snipModule.snipCompactIfNeeded(store, { force: true })
          },
        }
      : {}),
  })
  const hostEngine = queryEngine.hostEngine
  // Official 2.1.341 (#210): hydrate resumed readFileState mtimes for unchanged
  // files and seed HostEngine from filesPlacedByNameRead() so FileEditTool
  // never refuses edits after `claude -p --resume`.
  if (initialMessages.length > 0) {
    void import('./sessionBootstrap.js')
      .then(
        ({
          filesPlacedByNameRead,
          hydrateResumedReadFileStateForUnchangedFiles,
        }) => {
          hydrateResumedReadFileStateForUnchangedFiles(readFileState)
          const hydratedPaths = filesPlacedByNameRead()
          for (const filePath of hydratedPaths) {
            const entry = readFileState.get(filePath)
            if (entry) {
              void hostEngine.seedReadState(filePath, entry)
            }
          }
          if (hydratedPaths.size > 0) {
            logForDebugging(
              `[print.ts] Hydrated ${hydratedPaths.size} resumed readFileState file(s) placed by name`,
            )
          }
        },
      )
      .catch(() => {})
  }

  const isLocalSdkHost =
    !(structuredIO instanceof RemoteIO) &&
    !isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
  const probeHost = createThrottledHostProbe(
    () => {
      output.enqueue({ type: 'keep_alive' })
    },
    isLocalSdkHost && options.outputFormat === 'stream-json',
  )
  const getHostGoneAt = (): number | null => {
    if (!isLocalSdkHost || !streamCtx.inputClosed) {
      return null
    }
    const flagEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_lonely_heron',
      true,
    )
    return isPrintHostGoneDetectionEnabled(process.env, flagEnabled)
      ? getStdoutReaderGoneAt()
      : null
  }

  const streamCtx: HeadlessStreamingContext = {
    structuredIO,
    mcpClients,
    commands,
    tools,
    canUseTool,
    sdkMcpConfigs,
    getAppState,
    setAppState,
    agents,
    options,
    printRequestDialog,
    output,
    mutableMessages,
    sessionToolState,
    sessionTaskRegistry,
    queryEngine,
    hostEngine,
    modelInfos,
    pendingReRunSends,
    cutOffReRunStopTracker,
    wireRetractedTracker,
    ccrFolderRestorer,
    costMetadataPusher,
    recoveredToolUseIds,
    suggestionState,
    mcpStartupAbortRef,
    rapidFollowupDrain,
    rapidFollowupPreempt,
    declareSdkRapidFollowupPreempt,
    idleTimeout,
    elicitationRegistered: new Map<string, object>(),
    CLAIM_SESSION_START_QUEUE_WAIT_MS: 30_000,
    parkedPermissionResumePlan,
    rateLimitListener,
    unsubscribeAuthStatus,
    unregisterHookHeartbeatSink,
    interruptedResultWait,
    stopRetirementTracker,
    preTurnInterruptSpares,
    sendNowDrainLatch,
    usageLimitNotificationGuard,

    // Mutable session state
    deferredCallRefusesTurns: false,
    running: false,
    runPhase: undefined,
    inputClosed: false,
    claimFirstTurnAck: undefined,
    shutdownPromptInjected: false,
    heldBackResult: null,
    turnAbortedForShutdown: false,
    shuttingDownForPrint: false,
    abortController: undefined,
    pendingSetModelPromise: Promise.resolve(),
    printStartGate: undefined,
    printPrewait: undefined,
    pluginCeilingTurns: 0,
    drainingHandoff: undefined,
    cronScheduler: null,
    hookHeartbeatTurnId: 0,
    readFileState,
    activeUserSpecifiedModel,
    sdkClients: [],
    sdkTools: [],
    sdkMcpBackgroundRetry: undefined,
    dynamicMcpState: {
      clients: [],
      tools: [],
      configs: {},
    },
    pendingContextUsagePromise: Promise.resolve(),
    bridgeHandle: null,
    workSecretSession: null,
    hearthMount: null,
    hearthMountStartup: null,
    bridgeLastForwardedIndex: 0,
    pluginInstallPromise: null,
    currentCommands: commands,
    currentAgents: agents,
    activeRunPromise: undefined,
    sessionStoppedAfterRestart: false,

    // Bound helpers (wired immediately below)
    controlPlane: undefined as unknown as HeadlessControlPlane,
    injectModelSwitchBreadcrumbs: () => {},
    registerElicitationHandlers: () => {},
    updateSdkMcp: async () => {},
    seedHeadlessMcpIdentity: () => {},
    attachHeadlessRemoteReconnect: () => {},
    headlessMcpIdentityBoundary:
      undefined as unknown as HeadlessStreamingContext['headlessMcpIdentityBoundary'],
    withControlReconnect: async (_name, work) => work(),
    buildAllTools: () => tools,
    drainPrintSdkEvents: () => {},
    forwardMessagesToBridge: () => {},
    applyMcpServerChanges: async () => ({
      response: { added: [], removed: [], errors: {} },
      sdkServersChanged: false,
    }),
    buildMcpServerStatuses: () => [],
    refreshPluginState: async () => {},
    applyPluginMcpDiff: async () => {},
    unsubscribeSkillChanges: () => {},
    scheduleProactiveTick: undefined,
    getHostGoneAt,
    probeHost,
    run: async () => {},
    sendControlResponseSuccess: () => {},
    sendControlResponseError: () => {},
  }

  // Wire the central onChangeAppState mode-diff hook to the SDK output stream
  // and mirror mode transitions into the unified HostEngine control plane
  // (registered after `hostEngine` / `streamCtx` initialization to avoid TDZ).
  setPermissionModeChangedListener(newMode => {
    void hostEngine.setPermissionMode(newMode)
    // Only emit for SDK-exposed modes.
    if (
      newMode === 'default' ||
      newMode === 'acceptEdits' ||
      newMode === 'bypassPermissions' ||
      newMode === 'plan' ||
      newMode === (feature('TRANSCRIPT_CLASSIFIER') && 'auto') ||
      newMode === 'dontAsk'
    ) {
      output.enqueue({
        type: 'system',
        subtype: 'status',
        status: null,
        permissionMode: newMode as PermissionMode,
        uuid: randomUUID(),
        session_id: getSessionId(),
      })
    }
  })

  setBackgroundCeilingProvider(() => {
    if (
      options.maxBudgetUsd !== undefined &&
      getTotalCostUSD() >= options.maxBudgetUsd
    ) {
      return 'the run is past its --max-budget-usd limit'
    }
    if (
      options.maxTurns !== undefined &&
      options.maxTurns > 0 &&
      streamCtx.pluginCeilingTurns >= options.maxTurns
    ) {
      return 'the run reached its --max-turns limit'
    }
    if (streamCtx.inputClosed) {
      return 'the host has ended its input'
    }
    return undefined
  })
  setSpawnedTurnTakenCallback(() => {
    streamCtx.pluginCeilingTurns += 1
  })

  // densable print/SDK signal ownership (uxs / Vwo):
  // SIGINT → Vwo user_abort + abort turn + gracefulShutdown(0)
  // SIGTERM → Vwo remote_cancel + abort turn + kill Bash trees + exit 143
  const cancelLoopWakeupsOnSignal = (
    reason: 'user_abort' | 'remote_cancel',
  ) => {
    try {
      const { cancelLoopWakeupsOnUserAbort } =
        require('../../utils/loopDynamic.js') as typeof import('../../utils/loopDynamic.js')
      cancelLoopWakeupsOnUserAbort(reason)
    } catch {
      // loopDynamic may be unavailable in partial test mocks
    }
  }
  const armInterruptedResultShutdownHold = () => {
    streamCtx.interruptedResultWait.hold(
      streamCtx.inputClosed ? 'output_end' : 'result',
    )
    extendShutdownCleanupBudget(
      INTERRUPTED_RESULT_WAIT_MAX_MS + INTERRUPTED_RESULT_FLUSH_MAX_MS + 500,
    )
  }
  const sigintHandler = () => {
    logForDiagnosticsNoPII('info', 'shutdown_signal', { signal: 'SIGINT' })
    if (streamCtx.shuttingDownForPrint) {
      streamCtx.interruptedResultWait.shorten()
      return
    }
    streamCtx.shuttingDownForPrint = true
    cancelLoopWakeupsOnSignal('user_abort')
    const hasActiveAbort =
      streamCtx.abortController !== undefined &&
      !streamCtx.abortController.signal.aborted
    // Official 2.1.354 (#37): hold SIGINT shutdown briefly whenever a turn is
    // running OR `claude -p` is waiting for background work with a held reply
    // so the reply is flushed and printed before exit.
    if (
      shouldHoldShutdownForPrintSignal({
        running: streamCtx.running,
        hasActiveAbortController: hasActiveAbort,
        hasHeldBackResult: streamCtx.heldBackResult !== null,
        runPhase: streamCtx.runPhase,
      })
    ) {
      armInterruptedResultShutdownHold()
      streamCtx.turnAbortedForShutdown = true
      if (hasActiveAbort) {
        streamCtx.abortController!.abort(createAbortErrorReason('user-cancel'))
      }
    }
    void streamCtx.hostEngine.interrupt('user-cancel')
    streamCtx.hostEngine.close()
    void gracefulShutdown(0)
  }
  process.on('SIGINT', sigintHandler)

  const sigtermHandler = () => {
    logForDiagnosticsNoPII('info', 'shutdown_signal', { signal: 'SIGTERM' })
    if (streamCtx.shuttingDownForPrint) {
      streamCtx.interruptedResultWait.shorten()
      return
    }
    streamCtx.shuttingDownForPrint = true
    cancelLoopWakeupsOnSignal('remote_cancel')
    const hasActiveAbort =
      streamCtx.abortController !== undefined &&
      !streamCtx.abortController.signal.aborted
    // Official 2.1.335 (#18) & 2.1.354 (#37): hold SIGTERM shutdown briefly
    // whenever a turn is active OR `claude -p` is waiting for background work
    // with a held reply so the reply + transcript flush land before exit.
    if (
      shouldHoldShutdownForPrintSignal({
        running: streamCtx.running,
        hasActiveAbortController: streamCtx.abortController !== undefined,
        hasHeldBackResult: streamCtx.heldBackResult !== null,
        runPhase: streamCtx.runPhase,
      })
    ) {
      armInterruptedResultShutdownHold()
      streamCtx.turnAbortedForShutdown = true
      if (hasActiveAbort) {
        streamCtx.abortController!.abort(
          createAbortErrorReason('remote-cancel'),
        )
      }
    }
    void streamCtx.hostEngine.interrupt('remote-cancel')
    streamCtx.hostEngine.close()
    void gracefulShutdown(143)
  }
  process.on('SIGTERM', sigtermHandler)
  markPrintModeSignalHandlersRegistered()

  // Dump run()'s state at SIGTERM so a stuck session's healthsweep can name
  // the do/while(waitingForAgents) poll without reading the transcript.
  const unregisterRunStateCleanup = registerCleanup(async () => {
    if (streamCtx.interruptedResultWait.isHolding) {
      await streamCtx.interruptedResultWait.waitForShutdownDrain(() =>
        flushSessionStorage(),
      )
    }
    const bg: Record<string, number> = {}
    for (const t of getRunningTasks(getAppState())) {
      if (isBackgroundTask(t)) bg[t.type] = (bg[t.type] ?? 0) + 1
    }
    logForDiagnosticsNoPII('info', 'run_state_at_shutdown', {
      run_active: streamCtx.running,
      run_phase: streamCtx.runPhase,
      worker_status: getSessionState(),
      internal_events_pending: structuredIO.internalEventsPending,
      bg_tasks: bg,
    })
  })

  // Official 2.1.332 (#66): keep standing permission/dialog prompts sticky
  // across background task reports so `decideIdleReportState()` never clears
  // `requires_action` while a user prompt is still awaiting response.
  setHeldRequiresActionProvider(() =>
    structuredIO.getFirstPendingActionDetails(),
  )

  // Official 2.1.333 (#270): forward goal metadata onto the SDK stream for
  // non-remote transports (local, SSH, and WSL sessions in Desktop Code tab).
  const localGoalForwarder = new LocalGoalMetadataForwarder({
    isRemoteTransport: structuredIO instanceof RemoteIO,
    emit: frame => output.enqueue(frame),
    readCurrentGoal: () => {
      const g = getAppState().activeGoal
      return g
        ? {
            condition: g.condition,
            iterations: g.iterations,
            set_at: g.setAt,
            tokens_at_start: g.tokensAtStart,
            ...(g.lastReason ? { last_reason: g.lastReason } : {}),
          }
        : null
    },
  })
  streamCtx.localGoalForwarder = localGoalForwarder

  // Abort the current operation when a 'now' priority message arrives, AND
  // wake an idle streaming session when a background task/agent finishes
  // while Claude is idle (Official 2.1.333 #271).
  const unsubscribeCommandQueue = subscribeToCommandQueue(() => {
    if (
      streamCtx.abortController &&
      getCommandsByMaxPriority('now').length > 0
    ) {
      // densable Dm.interruptBeforeArm — latch user-intent cmds before abort.
      streamCtx.printPrewait?.interruptBeforeArm(getCommandQueue())
      streamCtx.abortController.abort('interrupt')
      void streamCtx.hostEngine.interrupt('interrupt')
      return
    }
    if (
      !streamCtx.running &&
      !streamCtx.rapidFollowupDrain.endSessionRequested &&
      !streamCtx.hostEngine.isClosed() &&
      !streamCtx.shuttingDownForPrint
    ) {
      streamCtx.drainPrintSdkEvents()
      if (
        shouldWakeIdleStreamOnQueueUpdate({
          running: streamCtx.running,
          endSessionRequested: streamCtx.rapidFollowupDrain.endSessionRequested,
          hostEngineClosed: streamCtx.hostEngine.isClosed(),
          shuttingDown: streamCtx.shuttingDownForPrint,
          hasQueueableCommand: peek(isPrintQueueableCommand) !== undefined,
        })
      ) {
        void streamCtx.run()
      }
    }
  })

  let disposed = false

  // Official 2.1.333 (#172): wire saved-session reader for `$.session.read(id)` in print/SDK mode.
  void import('src/utils/plugins/functionHooks/runtimeWave334.js')
    .then(({ setSavedSessionsReader }) => {
      if (disposed) return
      setSavedSessionsReader(async id => {
        try {
          const { getTranscriptPathForSession } = await import(
            'src/utils/sessionStorage.js'
          )
          const { loadTranscriptFile } = await import(
            'src/utils/sessionStorage/transcriptLoader.js'
          )
          const transcriptPath = getTranscriptPathForSession(id as UUID)
          const loaded = await loadTranscriptFile(transcriptPath)
          if (!loaded) return undefined
          const rows: Array<{
            uuid: string
            handle: string
            role: 'user' | 'assistant'
            text: string
            timestamp: string
          }> = []
          for (const entry of loaded.messages.values()) {
            if (entry.type !== 'user' && entry.type !== 'assistant') continue
            const rawContent = (entry as { message?: { content?: unknown } })
              .message?.content
            const text =
              typeof rawContent === 'string'
                ? rawContent
                : Array.isArray(rawContent)
                  ? rawContent
                      .map(b =>
                        b && typeof b === 'object' && 'text' in b
                          ? String((b as { text?: unknown }).text ?? '')
                          : '',
                      )
                      .filter(Boolean)
                      .join('\n')
                  : ''
            rows.push({
              uuid: entry.uuid,
              handle: `row:${entry.uuid}`,
              role: entry.type,
              text,
              timestamp: entry.timestamp ?? new Date().toISOString(),
            })
          }
          return rows
        } catch {
          return undefined
        }
      })
    })
    .catch(() => {})

  // Official 2.1.337 (#390, `chunk-nkdzmqz2.js@98602` & `chunk-84g9fb67.js@255780`):
  // Emit `{ type: 'system', subtype: 'ready_idle' }\n` when a runner-managed
  // headless session finishes startup/resume hydration with no running turn,
  // no pending queued work, no waiting prompt, and no background task.
  let readyIdleMonitor: ReadyIdleMonitor | undefined

  disposeSessionListeners = () => {
    disposed = true
    readyIdleMonitor?.cancel()
    transcriptMirrorDisposed = true
    transcriptMirrorOutput = null
    unsubscribeTranscriptMirror?.()
    unsubscribeRapidFollowupPreempt()
    unsubscribeCommandQueue()
    localGoalForwarder.dispose()
    process.off('SIGINT', sigintHandler)
    process.off('SIGTERM', sigtermHandler)
    unregisterRunStateCleanup()
    setHeldRequiresActionProvider(null)
    setPermissionModeChangedListener(null)
    setBackgroundCeilingProvider(undefined)
    setSpawnedTurnTakenCallback(undefined)
    void import('src/utils/plugins/functionHooks/runtimeWave334.js')
      .then(({ drainSessionWaitUntil, setSavedSessionsReader }) => {
        setSavedSessionsReader(null)
        return drainSessionWaitUntil()
      })
      .catch(() => {})
  }

  // Initialize MCP/plugin lifecycle, turn runner, UDS inbox, and Kairos cron
  initializeStreamingMcpAndPlugins(streamCtx)
  streamCtx.run = createTurnRunner(streamCtx)
  setupUdsInboxLoop(streamCtx)
  setupKairosCronLoop(streamCtx)

  const controlPlane = new HeadlessControlPlane({
    output,
    getAppState: getAppState as () => HeadlessAppState,
    setAppState: setAppState as unknown as (
      f: (prev: HeadlessAppState) => HeadlessAppState,
    ) => void,
    onConnectedClient: client => {
      streamCtx.registerElicitationHandlers([client])
      reregisterChannelHandlerAfterReconnect(client)
    },
  })
  streamCtx.controlPlane = controlPlane
  streamCtx.sendControlResponseSuccess = (message, response) =>
    controlPlane.sendControlResponseSuccess(message, response)
  streamCtx.sendControlResponseError = (message, errMsg) =>
    controlPlane.sendControlResponseError(message, errMsg)

  // Handle unexpected permission responses by looking up the unresolved tool
  // call in the transcript and executing it
  const handledOrphanedToolUseIds = new Set<string>()
  const unexpectedCallbackReadyAtMs = Date.now()
  structuredIO.setUnexpectedResponseCallback(async message => {
    const resp = message.response as
      | { request_id?: string; response?: { toolUseID?: string } }
      | undefined
    if (
      resp?.request_id &&
      parkedPermissionResumePlan &&
      resp.request_id === parkedPermissionResumePlan.parked.request_id
    ) {
      controlPlane.reportParkedPendingActionStatus({
        kind: 'reported_late',
        requestId: resp.request_id,
        toolUseId: resp.response?.toolUseID,
        waitMs: Math.max(0, Date.now() - unexpectedCallbackReadyAtMs),
      })
    }
    await handleOrphanedPermissionResponse({
      message,
      setAppState,
      getAppState,
      handledToolUseIds: handledOrphanedToolUseIds,
      sessionStoppedAfterRestart: streamCtx.sessionStoppedAfterRestart,
      onEnqueued: () => {
        // The first message of a session might be the orphaned permission
        // check rather than a user prompt, so kick off the loop.
        void streamCtx.run()
      },
    })
  })

  if (shouldEnableReadyIdleMonitor({ sdkUrl: options.sdkUrl })) {
    readyIdleMonitor = new ReadyIdleMonitor({
      readState: () => ({
        loop_waits: !streamCtx.running && !streamCtx.abortController,
        reader_waits: !streamCtx.inputClosed,
        stream_heard: true,
        no_session_start: true,
        no_turn_imminent:
          getCommandQueueSnapshot().length === 0 &&
          !streamCtx.sendNowDrainLatch.turnUnderWay,
        no_prompt:
          getSessionState() !== 'requires_action' &&
          streamCtx.structuredIO.getFirstPendingActionDetails() === undefined,
        no_mcp_request: true,
        worker_idle: !streamCtx.running,
        no_background_task: !getRunningTasks(streamCtx.getAppState()).some(t =>
          isBackgroundTask(t),
        ),
      }),
      hasWorkBegun: () =>
        streamCtx.hookHeartbeatTurnId > 0 ||
        streamCtx.running ||
        streamCtx.sendNowDrainLatch.turnUnderWay,
      say: () => writeReadyIdle(),
    })
  }

  startControlInputLoop(streamCtx)

  return output
}

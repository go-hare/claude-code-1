/**
 * Headless streaming command-queue draining, batch coalescing, rescue yield,
 * query ask() execution, and streaming output emission.
 */
import type {
  HeadlessStreamingContext,
  PromptSuggestionState,
  TurnRunDrainState,
} from './streamingTypes.js'
import type { QueuedCommand } from 'src/types/textInputTypes.js'
import {
  peek,
  getCommandQueue,
  dequeue,
  consumeCancelPendingAcked,
  consumeCancelPending,
  countRemainingWakePollEventsAfter,
  enqueue,
  settleTaken,
} from 'src/utils/messageQueueManager.js'
import { logError } from 'src/utils/log.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  isPrintQueueableCommand,
  canBatchWith,
  mergeQueuedPromptCommands,
} from 'src/cli/printPromptBatch.js'
import { clearCommandScopedAllowRules } from 'src/utils/permissions/permissionSetup.js'
import {
  getMainThreadAgentId,
  getSessionId,
  getInitJsonSchema,
} from 'src/bootstrap/state.js'
import {
  formatHostDisconnectedToolError,
  isPrintInputClosed,
} from 'src/bootstrap/state/sessionLifecycle.js'
import {
  type RescueYieldCommandHead,
  shouldRescueYieldToPersonPrompt,
  type RescueQueuedItemLike,
} from './startupAndAccount.js'
import { isPrintUserIntentCommand } from 'src/cli/printDrainGates.js'
import {
  shouldHoldQueryForTaskNotificationFollower,
  isPrintTaskNotificationCoalesceEnabled,
} from 'src/cli/printTaskNotificationCoalesce.js'
import {
  claimConsumableQueuedAutonomyCommands,
  finalizeAutonomyCommandsForTurn,
} from 'src/utils/autonomyQueueLifecycle.js'
import { getCwd } from 'src/utils/cwd.js'
import {
  notifyCommandLifecycle,
  type CommandLifecycleState,
} from 'src/utils/commandLifecycle.js'
import { resolveTurnLifecycleState } from 'src/engine/hostEngine.js'
import type { StdoutMessage } from 'src/entrypoints/sdk/controlTypes.js'
import { reregisterChannelHandlerAfterReconnect } from 'src/cli/headless/HeadlessControlPlane.js'
import { emitTaskTerminatedSdk } from '../../utils/sdkEventQueue.js'
import { shouldSuppressForeignBackgroundShellStoppedNotice } from '../../utils/messages/attachmentNormalizer.js'

/**
 * Official 2.1.340 (#144): in side chats (`CLAUDE_CODE_SIDE_CHAT`) and forked
 * sessions, suppress false "background command stopped" `<task-notification>`
 * notices for background shell tasks owned by the parent/original session.
 */
export function shouldSuppressPrintTaskNotificationCommand(
  notificationText: string,
  opts: {
    isForkedSession?: boolean
    ownedTaskIds?: ReadonlySet<string>
    env?: NodeJS.ProcessEnv
  } = {},
): boolean {
  if (!notificationText.includes('<task-notification>')) {
    return false
  }
  const statusMatch = notificationText.match(/<status>([^<]+)<\/status>/)
  const rawStatus = statusMatch?.[1]?.trim()
  if (rawStatus !== 'killed' && rawStatus !== 'stopped') {
    return false
  }
  const taskIdMatch = notificationText.match(/<task-id>([^<]+)<\/task-id>/)
  const taskId = taskIdMatch?.[1]?.trim()
  if (taskId && opts.ownedTaskIds?.has(taskId)) {
    return false
  }
  const taskTypeMatch = notificationText.match(
    /<task-type>([^<]+)<\/task-type>/,
  )
  const summaryMatch = notificationText.match(/<summary>([^<]+)<\/summary>/)
  const summary = summaryMatch?.[1]?.trim() ?? ''
  const detectedTaskType =
    taskTypeMatch?.[1]?.trim() ??
    (summary.startsWith('Background command ') ? 'local_bash' : undefined)
  return shouldSuppressForeignBackgroundShellStoppedNotice(
    {
      status: rawStatus,
      taskType: detectedTaskType,
      isForkedSession: opts.isForkedSession === true,
    },
    opts.env,
  )
}
import { RemoteIO } from 'src/cli/remoteIO.js'
import { logEvent } from 'src/services/analytics/index.js'
import {
  logSuggestionOutcome,
  logSuggestionSuppressed,
  tryGenerateSuggestion,
} from 'src/services/PromptSuggestion/promptSuggestion.js'
import { createAbortController } from 'src/utils/abortController.js'
import { feature } from 'bun:bundle'
import { normalizeNameForMCP } from '../../services/mcp/normalization.js'
import { resolveMcpStartupPrewaitBudgetMs } from '../../services/mcp/mcpConnectTimeout.js'
import { sleep } from 'src/utils/sleep.js'
import {
  parseUserSpecifiedModel,
  getMainLoopModel,
} from 'src/utils/model/model.js'
import { resolveModelFacts } from 'src/utils/model/modelFacts.js'
import {
  headlessProfilerCheckpoint,
  logHeadlessProfilerTurn,
  headlessProfilerStartTurn,
} from 'src/utils/headlessProfiler.js'
import {
  startQueryProfile,
  logQueryProfileReport,
} from 'src/utils/queryProfiler.js'
import {
  setHookHeartbeatTurn,
  markHookHeartbeatTurnPastResult,
  stopAllHookHeartbeatsForSession,
} from '../../utils/hooks/hookHeartbeat.js'
import {
  runWithTurnAttribution,
  resolveCommandTurnAttributionKey,
} from 'src/utils/turnAttribution.js'
import { runWithWorkload } from 'src/utils/workloadContext.js'
import uniqBy from 'lodash-es/uniqBy.js'
import { pollEventDeclaredFromCommands } from 'src/utils/processUserInput/artStamps.js'
import {
  formatSafeguardModelFallbackEvent,
  resolvePrintSystemPrompt,
  serializePrintWireMessage,
  hasAutoModeNoCheckDenial,
} from './outputFormatting.js'
import { waitForPendingMcpServer } from './wave337PrintRuntime.js'
import { randomUUID } from 'crypto'
import type { SDKMessage } from 'src/entrypoints/agentSdkTypes.js'
import { collectPendingPrintBgTasks } from '../printBgWait.js'
import { isBackgroundTask } from '../../tasks/types.js'
import { forwardParentToolUseSdkFrame } from 'src/bridge/subagentSdkFrames.js'
import { executeFilePersistence } from 'src/utils/filePersistence/filePersistence.js'
import { getLastCacheSafeParams } from 'src/utils/forkedAgent.js'
import { toError } from '../../utils/errors.js'

type PrintCommandLifecycleState = {
  inTurn: boolean
  deferredTerminals: Array<{ uuid: string; state: CommandLifecycleState }>
}

const printCommandLifecycleByCtx = new WeakMap<
  HeadlessStreamingContext,
  PrintCommandLifecycleState
>()

function getPrintCommandLifecycleState(
  streamCtx: HeadlessStreamingContext,
): PrintCommandLifecycleState {
  let state = printCommandLifecycleByCtx.get(streamCtx)
  if (!state) {
    state = { inTurn: false, deferredTerminals: [] }
    printCommandLifecycleByCtx.set(streamCtx, state)
  }
  return state
}

/**
 * Route `HostEngine` `command_lifecycle` callbacks for headless `print`:
 * non-terminal states (`queued`, `started`, `discarded`) emit immediately;
 * terminal states (`completed`, `cancelled`) raised during an active turn or
 * while `heldBackResult` is withheld are deferred until after `result` (or
 * `heldBackResult`) is enqueued onto `streamCtx.output`.
 */
export function handlePrintHostCommandLifecycle(
  streamCtx: HeadlessStreamingContext,
  uuid: string,
  state: CommandLifecycleState,
): void {
  if (state === 'completed' || state === 'cancelled') {
    const lc = getPrintCommandLifecycleState(streamCtx)
    if (lc.inTurn || streamCtx.heldBackResult !== null) {
      lc.deferredTerminals.push({ uuid, state })
      return
    }
  }
  notifyCommandLifecycle(uuid, state)
}

export function flushDeferredPrintTerminalCommandLifecycles(
  streamCtx: HeadlessStreamingContext,
): void {
  const lc = printCommandLifecycleByCtx.get(streamCtx)
  if (!lc || lc.deferredTerminals.length === 0) return
  const pending = lc.deferredTerminals.splice(0)
  for (const item of pending) {
    notifyCommandLifecycle(item.uuid, item.state)
  }
}

export async function runDrainCommandQueue(
  streamCtx: HeadlessStreamingContext,
  drainState: TurnRunDrainState,
): Promise<void> {
  const lifecycleState = getPrintCommandLifecycleState(streamCtx)
  await streamCtx.pendingSetModelPromise
  while (true) {
    // Guard against end_session / closed HostEngine: cancel remaining queued
    // commands cleanly instead of dispatching into a closed gate and falsely
    // finalizing them as 'completed'.
    if (
      streamCtx.hostEngine.isClosed() ||
      streamCtx.rapidFollowupDrain.endSessionRequested
    ) {
      const remaining: QueuedCommand[] = []
      let dropped: QueuedCommand | undefined
      while ((dropped = dequeue(isPrintQueueableCommand)) !== undefined) {
        remaining.push(dropped)
      }
      if (remaining.length > 0) {
        const { settlePollEventsDiscardedUndelivered } = await import(
          'src/cli/printControlExtras.js'
        )
        settlePollEventsDiscardedUndelivered(
          remaining,
          'session ended before delivery',
        )
        await finalizeAutonomyCommandsForTurn({
          commands: remaining,
          outcome: { type: 'cancelled' },
          currentDir: getCwd(),
          priority: 'later',
          workload: streamCtx.options.workload,
        })
        for (const item of remaining) {
          if (item.uuid && !consumeCancelPendingAcked(item.uuid)) {
            notifyCommandLifecycle(item.uuid, 'cancelled')
          }
        }
      }
      drainState.prewait.dropParkedBatch()
      drainState.startGate.clearAhead()
      drainState.command = undefined
      break
    }

    // densable `odo`/`dequeueOrphansFirst`: continues===true && !holdsBack,
    // then orphans without handedOffTurn, then any !holdsBack orphan —
    // peek BEFORE dequeue so a prompt head is not spliced out.
    const {
      deferredToolUsePendingFromMessages,
      holdsBackHandoff,
      isWakePollEventHead,
      isReservedPollEventKind,
      POLL_EVENT_RESERVED_KIND_REFUSED,
      POLL_EVENT_DISCARDED_UNDELIVERED,
      pollEventDiscardedUndelivered,
      POLL_EMPTY_DISPATCH_STALLED,
      orphanedPermissionPrioritizeLog,
      settlePollEventsDiscardedUndelivered,
    } = await import('src/cli/printControlExtras.js')
    const pending = deferredToolUsePendingFromMessages(
      streamCtx.mutableMessages,
    )
    const isOrphan = (cmd: QueuedCommand): boolean =>
      drainState.isMainThread(cmd) && cmd.mode === 'orphaned-permission'
    const isLegalMode = (mode: QueuedCommand['mode']): boolean =>
      mode === 'prompt' ||
      mode === 'orphaned-permission' ||
      mode === 'task-notification' ||
      mode === 'poll-event'
    // densable `Rl.takeHead` 1:1: stall log, then YOo empty prompt
    // BEFORE odo. Synthetic is {value:[],mode:prompt,isMeta,pollEmptyDispatch,
    // skipSubmissionHooks} — do not dequeue the wake poll.
    if (
      drainState.pollDispatchTarget !== undefined &&
      peek(cmd => cmd === drainState.pollDispatchTarget) ===
        drainState.pollDispatchTarget &&
      !drainState.lastDispatchAborted
    ) {
      drainState.pollEmptyDispatchStalled = true
      logError(new Error(POLL_EMPTY_DISPATCH_STALLED))
    }
    drainState.pollDispatchTarget = undefined
    // densable Kc.take owed_call checks drain.abortController.signal.aborted
    // BEFORE synthesizing an empty prompt. Do not clear lastDispatchAborted
    // until after owed is decided — the previous ask() controller is still
    // this abortController and may already be aborted.
    // densable `Rl.takeHead` `if(this.holdsEvalSettles())return`
    // after stall clear. Print inject is gold `s??(()=>!1)` — never
    // bind `waitingForAgents` (do-while latch). True → no dequeue
    // (gold takeHead undefined); outer `while (waitingForAgents)`
    // may loop. Do not invent `export class Rl`.
    const holdsEvalSettles = (): boolean => false
    if (holdsEvalSettles()) {
      drainState.command = undefined
      break
    }
    const prioritizeOrphan = (): void => {
      const handedOffOrphan =
        peek(
          cmd =>
            isOrphan(cmd) &&
            cmd.handedOffTurn?.continues === true &&
            !holdsBackHandoff(cmd, pending),
        ) ??
        peek(cmd => isOrphan(cmd) && cmd.handedOffTurn === undefined) ??
        peek(cmd => isOrphan(cmd) && !holdsBackHandoff(cmd, pending))
      if (
        handedOffOrphan?.handedOffTurn !== undefined &&
        handedOffOrphan.handedOffTurn.continues !== true
      ) {
        const queued = getCommandQueue()
        const before = queued.slice(0, queued.indexOf(handedOffOrphan))
        const noQuery = before.find(
          cmd =>
            drainState.isMainThread(cmd) &&
            cmd.mode === 'prompt' &&
            cmd.shouldQuery === false,
        )
        if (noQuery) {
          drainState.command = dequeue(cmd => cmd === noQuery)
          return
        }
      }
      if (handedOffOrphan) {
        drainState.command = dequeue(cmd => cmd === handedOffOrphan)
        logForDebugging(
          orphanedPermissionPrioritizeLog(
            (() => {
              const result =
                handedOffOrphan.orphanedPermission?.permissionResult
              const fromPermission =
                result &&
                'toolUseID' in result &&
                typeof result.toolUseID === 'string'
                  ? result.toolUseID
                  : undefined
              return (
                fromPermission ??
                handedOffOrphan.handedOffTurn?.toolUseIDs.join(',') ??
                undefined
              )
            })(),
          ),
        )
      } else {
        drainState.command = dequeue(isPrintQueueableCommand)
      }
    }
    const head = peek(isPrintQueueableCommand)
    const deferredHuman = peek(
      cmd =>
        drainState.isMainThread(cmd) &&
        cmd.verifiedSlackHumanTurn === true &&
        cmd.priority !== 'now',
    )
    if (
      isWakePollEventHead(head, drainState.pollEmptyDispatchStalled) &&
      peek(isOrphan) === undefined &&
      deferredHuman === undefined
    ) {
      const other = peek(
        cmd =>
          drainState.isMainThread(cmd) &&
          cmd.mode !== 'poll-event' &&
          isLegalMode(cmd.mode),
      )
      if (other) {
        // densable Tl ahead-of-start steal — markAhead + snapshot queue.
        drainState.startGate.markAhead()
        drainState.startGate.captureFollowersFrom(getCommandQueue())
        drainState.command = dequeue(cmd => cmd === other)
      } else {
        drainState.pollDispatchTarget = head
        drainState.command = {
          value: [],
          mode: 'prompt',
          isMeta: true,
          pollEmptyDispatch: true,
          skipSubmissionHooks: true,
          agentId: head?.agentId,
        }
        // densable `m6r`/`O6o` — pollEmptyDispatch stamps delivery guard.
        streamCtx.setAppState(prev => ({
          ...prev,
          toolPermissionContext: {
            ...clearCommandScopedAllowRules(prev.toolPermissionContext),
            pollEventDeliveryGuard: true,
          } as typeof prev.toolPermissionContext,
        }))
      }
    } else {
      // Normal take — densable Tl.isHeadAhead false.
      drainState.startGate.clearAhead()
      prioritizeOrphan()
    }
    if (!drainState.command) {
      // densable Kc.take owed_call — held notifications with empty main
      // queue synthesize a meta empty prompt so the model still runs.
      const owed = drainState.taskNotificationCoalesce.maybeOwedPrompt({
        endSessionRequested: streamCtx.inputClosed,
        aborted:
          drainState.lastDispatchAborted ||
          streamCtx.abortController?.signal.aborted === true,
        peekMainDefined: peek(isPrintQueueableCommand) !== undefined,
        mainAgentId: getMainThreadAgentId(),
      })
      if (owed) {
        drainState.command = owed
      } else {
        drainState.prewait.dropParkedBatch()
        drainState.startGate.clearAhead()
        break
      }
    }
    drainState.lastDispatchAborted = false

    // Official 2.1.337 (#329) & 2.1.339 (#37 & #45): suppress background/task
    // notifications when at a usage limit OR after Stop / Stop all tasks so
    // Claude never spontaneously starts a new reply after the user pressed Stop.
    if (
      streamCtx.stopRetirementTracker.isStopAllLatched &&
      (drainState.command.mode === 'task-notification' ||
        drainState.command.mode === 'poll-event' ||
        (drainState.command as { isMeta?: boolean }).isMeta === true)
    ) {
      logForDebugging(
        `[print.ts] Suppressed queued follow-up after Stop all tasks (mode=${drainState.command.mode})`,
      )
      if (
        drainState.command.uuid &&
        !consumeCancelPendingAcked(drainState.command.uuid)
      ) {
        notifyCommandLifecycle(drainState.command.uuid, 'cancelled')
      }
      drainState.command = undefined
      continue
    }
    if (
      streamCtx.usageLimitNotificationGuard.repeatsUsageLimitAlert({
        mode: drainState.command.mode,
        isTaskNotification: drainState.command.mode === 'task-notification',
        origin:
          typeof drainState.command.origin === 'string'
            ? drainState.command.origin
            : undefined,
        wasLastTurnStopped: streamCtx.stopRetirementTracker.wasLastTurnStopped,
      })
    ) {
      logForDebugging(
        `[print.ts] Suppressed notification while at usage limit (mode=${drainState.command.mode})`,
      )
      if (
        drainState.command.uuid &&
        !consumeCancelPendingAcked(drainState.command.uuid)
      ) {
        notifyCommandLifecycle(drainState.command.uuid, 'cancelled')
      }
      drainState.command = undefined
      continue
    }
    // Official 2.1.336 (#152): check whether a pre-turn interrupt spared this
    // prompt (an interrupt arrived ahead of its turn) so the stale pre-turn
    // interrupt does not cancel or kill the spared message when its turn begins.
    const sparedFromPreTurnInterrupt =
      streamCtx.preTurnInterruptSpares.consumeSpared(drainState.command.uuid)
    if (sparedFromPreTurnInterrupt) {
      drainState.lastDispatchAborted = false
    }

    // Official 2.1.328 #1645/#1646 (`chunk@323105654.js @91050, @129655`):
    // if this dequeued command is an API-errored rescue re-run and a newer
    // person prompt is already waiting in the queue, yield to the person
    // prompt instead of re-sending the errored message ahead of it.
    const rescueHead = drainState.command as QueuedCommand &
      RescueYieldCommandHead
    if (
      rescueHead.yieldsToPersonPrompt !== undefined &&
      shouldRescueYieldToPersonPrompt({
        head: rescueHead,
        queued: getCommandQueue() as readonly RescueQueuedItemLike[],
        promptHeld: false,
        stopLatched:
          streamCtx.turnAbortedForShutdown || streamCtx.shuttingDownForPrint,
        decidedAt: 'before_start',
      })
    ) {
      if (drainState.command.uuid) {
        streamCtx.cutOffReRunStopTracker.markStarted(drainState.command.uuid)
        streamCtx.pendingReRunSends.clearAfterReRunEnded(
          drainState.command.uuid,
        )
      }
      continue
    }

    // densable Tl/Dm arming for this head (Kc.take):
    // - steal path already markAhead; normal path clearAhead above
    // - snapshot remaining queue for admits membership
    // parkBatch waits until take-cancel leaves a nonempty batch
    drainState.startGate.captureFollowersFrom(getCommandQueue())
    const intentHead = isPrintUserIntentCommand(
      drainState.command,
      drainState.isMainThread,
    )

    // densable Kc hold stamp — if a coalescable follower is waiting,
    // force shouldQuery:false + queryHeldForNextTurn on this head.
    // densable 2.1.289 admits/doom
    {
      const nextMain = peek(isPrintQueueableCommand)
      const holdsFollower = shouldHoldQueryForTaskNotificationFollower(
        drainState.command,
        nextMain,
        {
          deferredHuman: deferredHuman !== undefined,
          admits: next => drainState.startGate.admits(next),
          isDoomBoundary: (h, n) => drainState.prewait.isDoomBoundary(h, n),
        },
      )
      drainState.command = drainState.taskNotificationCoalesce.maybeStampHold(
        drainState.command,
        {
          endSessionRequested: streamCtx.inputClosed,
          coalesceEnabled: isPrintTaskNotificationCoalesceEnabled(),
          holdsFollower,
        },
      )
    }

    if (drainState.command.mode === 'poll-event') {
      if (isReservedPollEventKind(drainState.command.pollEvent?.kind)) {
        const reason = pollEventDiscardedUndelivered(
          POLL_EVENT_RESERVED_KIND_REFUSED,
        )
        logForDebugging(reason)
        const dropped = new Error(reason)
        dropped.name = POLL_EVENT_DISCARDED_UNDELIVERED
        drainState.command.pollEvent?.settleDropped?.(dropped)
        continue
      }
      if (drainState.pollEmptyDispatchStalled) {
        drainState.pollEmptyDispatchStalled = false
      }
    }

    // densable `aVn`: prompt | orphaned-permission | task-notification | poll-event
    if (
      drainState.command.mode !== 'prompt' &&
      drainState.command.mode !== 'orphaned-permission' &&
      drainState.command.mode !== 'task-notification' &&
      drainState.command.mode !== 'poll-event'
    ) {
      throw new Error('only prompt commands are supported in streaming mode')
    }

    // Non-prompt commands (task-notification, orphaned-permission, poll-event)
    // carry side effects or envelope state, so they process singly.
    // Prompt commands greedily collect followers with matching workload.
    let batch: QueuedCommand[] = [drainState.command]
    if (drainState.command.mode === 'prompt') {
      while (canBatchWith(drainState.command, peek(isPrintQueueableCommand))) {
        batch.push(dequeue(isPrintQueueableCommand)!)
      }
    }
    const queuedAutonomyClaim =
      await claimConsumableQueuedAutonomyCommands(batch)
    if (queuedAutonomyClaim.staleCommands.length > 0) {
      await finalizeAutonomyCommandsForTurn({
        commands: queuedAutonomyClaim.staleCommands,
        outcome: { type: 'cancelled' },
        currentDir: getCwd(),
        priority: 'later',
        workload: drainState.command.workload ?? streamCtx.options.workload,
      })
      for (const stale of queuedAutonomyClaim.staleCommands) {
        if (stale.uuid && !consumeCancelPendingAcked(stale.uuid)) {
          notifyCommandLifecycle(stale.uuid, 'cancelled')
        }
      }
    }
    batch = queuedAutonomyClaim.attachmentCommands
    if (batch.length === 0) {
      drainState.prewait.dropParkedBatch()
      drainState.startGate.clearAhead()
      continue
    }
    // densable Kc.take consumeCancelPending before $c merge.
    // Official 2.1.336 (#152): never cancel a prompt that was spared by a
    // pre-turn interrupt arriving ahead of its turn.
    {
      const cancelled = batch.filter(member => {
        const spared =
          member.uuid !== undefined &&
          ((sparedFromPreTurnInterrupt &&
            member.uuid === drainState.command?.uuid) ||
            streamCtx.preTurnInterruptSpares.consumeSpared(member.uuid))
        const cancelPending =
          member.uuid !== undefined && consumeCancelPending(member.uuid)
        return cancelPending && !spared
      })
      if (cancelled.length > 0) {
        logForDebugging('cancelled by the host')
        for (const member of cancelled) {
          if (member.uuid) {
            notifyCommandLifecycle(member.uuid, 'cancelled')
          }
        }
        batch = batch.filter(member => !cancelled.includes(member))
        if (batch.length === 0) {
          // densable Kc.take empty cancel: prewaitLatch.reset(); continue.
          // No Acked (commit still Acked). No clearAhead.
          drainState.prewait.reset()
          continue
        }
      }
    }
    drainState.command = batch[0]!
    drainState.prewait.parkBatch(
      intentHead ||
        isPrintUserIntentCommand(drainState.command, drainState.isMainThread),
    )
    streamCtx.drainingHandoff = drainState.command.handedOffTurn
      ? drainState.command
      : undefined
    // densable recovery set analog: unanswered last-assistant tool_use
    // ids are the unrun calls a restarted worker would set aside.
    {
      const answered = new Set<string>()
      let lastAssistantUses: string[] = []
      for (const message of streamCtx.mutableMessages) {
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
          streamCtx.recoveredToolUseIds.add(id)
        }
      }
    }
    if (drainState.command.mode === 'prompt' && batch.length > 1) {
      drainState.command = mergeQueuedPromptCommands(batch)
    }
    let batchUuids = batch.map(c => c.uuid).filter(u => u !== undefined)

    // QueryEngine will emit a replay for command.uuid (the last uuid in
    // the batch) via its messagesToAck path. Emit replays here for the
    // rest so consumers that track per-uuid delivery (clank's
    // asyncMessages footer, CCR) see an ack for every message they sent,
    // not just the one that survived the merge.
    if (streamCtx.options.replayUserMessages && batch.length > 1) {
      for (const c of batch) {
        if (c.uuid && c.uuid !== drainState.command.uuid) {
          streamCtx.output.enqueue({
            type: 'user',
            content: c.value,
            message: { role: 'user', content: c.value } as unknown,
            session_id: getSessionId(),
            parent_tool_use_id: null,
            uuid: c.uuid as string,
            isReplay: true,
          } as unknown as StdoutMessage)
        }
      }
    }

    // Combine all MCP clients. appState.mcp is populated incrementally
    // per-server by main.tsx (mirrors useManageMCPConnections). Reading
    // fresh per-command means late-connecting servers are visible on the
    // next turn. registerElicitationHandlers is idempotent (tracking set).
    const appState = streamCtx.getAppState()
    const allMcpClients = [
      ...appState.mcp.clients,
      ...streamCtx.sdkClients,
      ...streamCtx.dynamicMcpState.clients,
    ]
    streamCtx.seedHeadlessMcpIdentity()
    streamCtx.attachHeadlessRemoteReconnect(allMcpClients)
    streamCtx.registerElicitationHandlers(allMcpClients)
    // Channel handlers for servers allowlisted via --channels at
    // construction time (or enableChannel() mid-session). Runs every
    // turn like registerElicitationHandlers — idempotent per-client
    // (setNotificationHandler replaces, not stacks) and no-ops for
    // non-allowlisted servers (one feature-flag check).
    for (const client of allMcpClients) {
      reregisterChannelHandlerAfterReconnect(client)
    }

    // Task notifications arrive when background agents complete.
    // Emit an SDK system event for SDK consumers, then fall through
    // to ask() so the model sees the agent result and can act on it.
    // This matches TUI behavior where useQueueProcessor always feeds
    // notifications to the model regardless of coordinator mode.
    if (drainState.command.mode === 'task-notification') {
      const notificationText =
        typeof drainState.command.value === 'string'
          ? drainState.command.value
          : ''
      // Official 2.1.340 (#144): suppress foreign parent-owned background shell
      // stopped notices in side chats and forked streaming print sessions.
      if (
        shouldSuppressPrintTaskNotificationCommand(notificationText, {
          isForkedSession: streamCtx.options.forkSession === true,
          ownedTaskIds: new Set(Object.keys(appState.tasks ?? {})),
        })
      ) {
        logForDebugging(
          '[print.ts] Suppressed foreign background shell stopped notice in side chat / forked session',
        )
        drainState.prewait.dropParkedBatch()
        continue
      }
      // Parse the XML-formatted notification
      const taskIdMatch = notificationText.match(/<task-id>([^<]+)<\/task-id>/)
      const toolUseIdMatch = notificationText.match(
        /<tool-use-id>([^<]+)<\/tool-use-id>/,
      )
      const outputFileMatch = notificationText.match(
        /<output-file>([^<]+)<\/output-file>/,
      )
      const statusMatch = notificationText.match(/<status>([^<]+)<\/status>/)
      const summaryMatch = notificationText.match(/<summary>([^<]+)<\/summary>/)

      const isValidStatus = (
        s: string | undefined,
      ): s is 'completed' | 'failed' | 'stopped' | 'killed' =>
        s === 'completed' || s === 'failed' || s === 'stopped' || s === 'killed'
      const rawStatus = statusMatch?.[1]
      const status = isValidStatus(rawStatus)
        ? rawStatus === 'killed'
          ? 'stopped'
          : rawStatus
        : 'completed'

      const usageMatch = notificationText.match(/<usage>([\s\S]*?)<\/usage>/)
      const usageContent = usageMatch?.[1] ?? ''
      const totalTokensMatch = usageContent.match(
        /<(?:subagent_tokens|total_tokens)>(\d+)<\/(?:subagent_tokens|total_tokens)>/,
      )
      const toolUsesMatch = usageContent.match(/<tool_uses>(\d+)<\/tool_uses>/)
      const durationMsMatch = usageContent.match(
        /<duration_ms>(\d+)<\/duration_ms>/,
      )

      // Only emit a task_notification SDK event when a <status> tag is
      // present — that means this is a terminal notification (completed/
      // failed/stopped). Stream events from enqueueStreamEvent carry no
      // <status> (they're progress pings); emitting them here would
      // default to 'completed' and falsely close the task for SDK
      // consumers.
      // densable lf + c7c: BRt/Ovu may already have bookended; once-gate
      // skips duplicate. Flush drain so Host sees the event on this tick
      // even when BRt dual-emitted earlier but drain had not run yet.
      if (statusMatch) {
        const taskId = taskIdMatch?.[1] ?? ''
        if (taskId) {
          emitTaskTerminatedSdk(taskId, status, {
            toolUseId: toolUseIdMatch?.[1],
            outputFile: outputFileMatch?.[1] ?? '',
            summary: summaryMatch?.[1] ?? '',
            usage:
              totalTokensMatch && toolUsesMatch
                ? {
                    total_tokens: parseInt(totalTokensMatch[1]!, 10),
                    tool_uses: parseInt(toolUsesMatch[1]!, 10),
                    duration_ms: durationMsMatch
                      ? parseInt(durationMsMatch[1]!, 10)
                      : 0,
                  }
                : undefined,
          })
        }
        streamCtx.drainPrintSdkEvents()
      }
      // No continue -- fall through to ask() so the model processes the result
    }

    // densable Kc.commit — second consumeCancelPending after take, before ask.
    {
      const cancelled = batch.filter(
        member =>
          member.uuid !== undefined && consumeCancelPending(member.uuid),
      )
      if (cancelled.length > 0) {
        logForDebugging('cancelled by the host')
        settlePollEventsDiscardedUndelivered(cancelled, 'cancelled by the host')
        for (const member of cancelled) {
          if (member.uuid && !consumeCancelPendingAcked(member.uuid)) {
            notifyCommandLifecycle(member.uuid, 'cancelled')
          }
        }
        batch = batch.filter(member => !cancelled.includes(member))
        if (batch.length === 0) {
          drainState.prewait.dropParkedBatch()
          continue
        }
        drainState.command =
          drainState.command.mode === 'prompt'
            ? mergeQueuedPromptCommands(batch)
            : batch[0]!
        batchUuids = batch.map(c => c.uuid).filter(u => u !== undefined)
      }
    }

    // densable `zXe` + `lXn` + `z3`: poll-event prompt is reminted envelopes
    let input: QueuedCommand['value']
    if (drainState.command.mode === 'poll-event') {
      const envelope = drainState.command.pollEvent?.envelope
      if (envelope === undefined) {
        const { POLL_EVENT_MISSING_PAYLOAD } = await import(
          'src/cli/printControlExtras.js'
        )
        logForDebugging(POLL_EVENT_MISSING_PAYLOAD)
        input = drainState.command.value
      } else {
        const { formatPollEventsPrompt, remintPollEventEnvelope } =
          await import('src/cli/printControlExtras.js')
        input = formatPollEventsPrompt(
          [remintPollEventEnvelope(envelope).envelope],
          countRemainingWakePollEventsAfter([drainState.command]),
          drainState.command.pollEvent?.kind !== undefined
            ? [drainState.command.pollEvent.kind]
            : undefined,
        )
      }
    } else {
      input = drainState.command.value
    }
    const claimedAutonomyCommands = queuedAutonomyClaim.claimedCommands

    if (
      streamCtx.structuredIO instanceof RemoteIO &&
      drainState.command.mode === 'prompt'
    ) {
      logEvent('tengu_bridge_message_received', {
        is_repl: false,
      })
    }

    // Abort any in-flight suggestion generation and track acceptance
    streamCtx.suggestionState.abortController?.abort()
    streamCtx.suggestionState.abortController = null
    streamCtx.suggestionState.pendingSuggestion = null
    streamCtx.suggestionState.pendingLastEmittedEntry = null
    if (streamCtx.suggestionState.lastEmitted) {
      if (drainState.command.mode === 'prompt') {
        // SDK user messages enqueue ContentBlockParam[], not a plain string
        const inputText =
          typeof input === 'string'
            ? input
            : (
                input.find(b => b.type === 'text') as
                  | { type: 'text'; text: string }
                  | undefined
              )?.text
        if (typeof inputText === 'string') {
          logSuggestionOutcome(
            streamCtx.suggestionState.lastEmitted.text,
            inputText,
            streamCtx.suggestionState.lastEmitted.emittedAt,
            streamCtx.suggestionState.lastEmitted.promptId,
            streamCtx.suggestionState.lastEmitted.generationRequestId,
          )
        }
        streamCtx.suggestionState.lastEmitted = null
      }
    }

    streamCtx.abortController = createAbortController()
    const turnStartTime = feature('FILE_PERSISTENCE') ? Date.now() : undefined

    // Official 2.1.336 (#195): wait briefly for a named MCP server if the
    // headless user prompt starts with `/mcp__<server>__<prompt>` and that
    // server is still `pending`, so it dispatches as a command instead of plain text.
    let waitedForPendingMcp = false
    if (drainState.command.mode === 'prompt') {
      const promptTextForMcp =
        typeof input === 'string'
          ? input
          : (
              input.find(b => b.type === 'text') as
                | { type: 'text'; text: string }
                | undefined
            )?.text
      if (promptTextForMcp && promptTextForMcp.trim().startsWith('/mcp__')) {
        const waitOutcome = await waitForPendingMcpServer({
          promptText: promptTextForMcp,
          getClients: () => [
            ...streamCtx.getAppState().mcp.clients,
            ...streamCtx.sdkClients,
            ...streamCtx.dynamicMcpState.clients,
          ],
          timeoutMs: drainState.configuredMcpStartupWaitMs ?? 10_000,
        })
        waitedForPendingMcp = waitOutcome.waited
      }
    }

    // densable firstCommandMountJoin — await held hearth/grants once
    // before the first ask(); subsequent turns no-op (slots nulled).
    if (drainState.firstTurnJoinsPending) {
      drainState.firstTurnJoinsPending = false
      const joins = streamCtx.workSecretSession?.takeFirstTurnJoins()
      const heldHearth = streamCtx.hearthMountStartup
      streamCtx.hearthMountStartup = null
      // Official 2.1.323 #2054: wait for pending required MCP servers up
      // to resolveMcpStartupPrewaitBudgetMs (enforces 2000ms floor).
      const requiredServers = drainState.collectRequiredMcpServers()
      const hasPendingRequiredMcp = () =>
        requiredServers.size > 0 &&
        [...streamCtx.getAppState().mcp.clients, ...streamCtx.sdkClients].some(
          c =>
            c.type === 'pending' &&
            (requiredServers.has(c.name) ||
              requiredServers.has(normalizeNameForMCP(c.name))),
        )
      const waitForRequiredMcp = async () => {
        if (!hasPendingRequiredMcp()) return
        const waitStarted = Date.now()
        while (
          hasPendingRequiredMcp() &&
          !streamCtx.abortController?.signal.aborted
        ) {
          const remainingMs = resolveMcpStartupPrewaitBudgetMs({
            configuredWaitMs: drainState.configuredMcpStartupWaitMs,
            hasPendingRequiredServers: true,
            elapsedMs: Date.now() - waitStarted,
          })
          if (remainingMs <= 0) break
          await sleep(Math.min(25, remainingMs))
        }
      }
      // Official 2.1.327 #402: wait for model settings bootstrap before
      // the first request (defaults to 10s in non-interactive mode).
      const firstTurnModel = streamCtx.activeUserSpecifiedModel
        ? parseUserSpecifiedModel(streamCtx.activeUserSpecifiedModel)
        : getMainLoopModel()
      await Promise.all([
        heldHearth ?? Promise.resolve(),
        joins?.replyMount ?? Promise.resolve(),
        joins?.grants ?? Promise.resolve(),
        waitForRequiredMcp(),
        resolveModelFacts(firstTurnModel, {
          abortController: streamCtx.abortController,
        }),
      ])
    }

    // If end_session closed the HostEngine while pre-turn joins or autonomy
    // claims were awaiting, cancel this batch cleanly instead of submitting
    // into a closed gate and marking it completed.
    if (
      streamCtx.hostEngine.isClosed() ||
      streamCtx.rapidFollowupDrain.endSessionRequested
    ) {
      settlePollEventsDiscardedUndelivered(
        batch,
        'session ended before delivery',
      )
      await finalizeAutonomyCommandsForTurn({
        commands: claimedAutonomyCommands,
        outcome: { type: 'cancelled' },
        currentDir: getCwd(),
        priority: 'later',
        workload: drainState.command.workload ?? streamCtx.options.workload,
      })
      for (const uuid of batchUuids) {
        if (!consumeCancelPendingAcked(uuid)) {
          notifyCommandLifecycle(uuid, 'cancelled')
        }
      }
      settleTaken({ turnEnded: true })
      drainState.prewait.dropParkedBatch()
      drainState.startGate.clearAhead()
      drainState.command = undefined
      continue
    }

    headlessProfilerCheckpoint('before_ask')
    startQueryProfile()
    // Per-iteration ALS context so bg agents spawned inside ask()
    // inherit workload across their detached awaits. In-process cron
    // stamps cmd.workload; the SDK --workload flag is options.workload.
    // const-capture: TS loses `while ((command = dequeue()))` narrowing
    // inside the closure.
    const cmd = drainState.command
    // Official 2.1.354 (#36): track whether this turn was woken by a background
    // task completion so stale fallback `ScheduleWakeup` timers created before
    // this turn are cancelled once all background work finishes.
    drainState.lastTurnWokenByTask = cmd.mode === 'task-notification'
    drainState.lastTurnStartedAt = Date.now()
    // Official 2.1.323 #1970: advance hook heartbeat turn ID on turn start.
    const currentHeartbeatTurn = ++streamCtx.hookHeartbeatTurnId
    setHookHeartbeatTurn(currentHeartbeatTurn)
    let lastResultIsError = false
    let lastResultTerminalReason: string | undefined
    let lastResultNumTurns = 0
    let lastResultBody = ''
    streamCtx.rapidFollowupPreempt.noteTurnStart({
      command: cmd,
      members: batch,
    })
    // HostEngine owns `queued` → `started` → `completed`/`cancelled` for the
    // primary turn command uuid (`cmd.uuid`). Emit manual `started` only for
    // extra coalesced batch members AFTER `Kc.commit` and `firstTurnJoinsPending`
    // so a promoted member never emits `started → queued → started`.
    for (const uuid of batchUuids) {
      if (uuid !== cmd.uuid) {
        notifyCommandLifecycle(uuid, 'started')
      }
    }
    lifecycleState.inTurn = true
    // Official 2.1.336 (#176): latch turnUnderWay/resultOwed at turn start,
    // guaranteed reset in the finally block below.
    streamCtx.sendNowDrainLatch.beginTurn()
    const autoModeWireOpts = {
      outputFormat: streamCtx.options.outputFormat,
      sdkUrl: streamCtx.options.sdkUrl,
      isInteractiveRemoteHost: streamCtx.structuredIO instanceof RemoteIO,
    }
    try {
      await runWithTurnAttribution(
        resolveCommandTurnAttributionKey(cmd),
        () =>
          runWithWorkload(
            cmd.workload ?? streamCtx.options.workload,
            async () => {
              // Official 2.1.336 (#195): re-read fresh AppState / MCP clients /
              // MCP commands / tools AFTER `waitForPendingMcpServer` (and
              // first-turn joins) settled so `/mcp__server__prompt` executes as
              // a newly-registered MCP prompt command instead of plain text.
              const freshAppState = streamCtx.getAppState()
              const freshMcpClients = [
                ...freshAppState.mcp.clients,
                ...streamCtx.sdkClients,
                ...streamCtx.dynamicMcpState.clients,
              ]
              if (waitedForPendingMcp) {
                streamCtx.attachHeadlessRemoteReconnect(freshMcpClients)
                streamCtx.registerElicitationHandlers(freshMcpClients)
                for (const client of freshMcpClients) {
                  reregisterChannelHandlerAfterReconnect(client)
                }
              }
              const freshTools = streamCtx.buildAllTools(freshAppState)
              // Refresh dynamic per-turn session parameters on the persistent
              // QueryEngine before routing the turn through its HostEngine
              // control plane (sticky model/mode/thinking/flagSettings/seeds
              // are applied automatically by HostEngine.Me()).
              streamCtx.queryEngine.updateConfig({
                cwd: getCwd(),
                commands: uniqBy(
                  [...streamCtx.currentCommands, ...freshAppState.mcp.commands],
                  'name',
                ),
                tools: freshTools,
                mcpClients: freshMcpClients,
                agents: streamCtx.currentAgents,
                verbose: streamCtx.options.verbose,
                maxTurns: streamCtx.options.maxTurns,
                maxBudgetUsd: streamCtx.options.maxBudgetUsd,
                taskBudget: streamCtx.options.taskBudget,
                fallbackModel: streamCtx.options.fallbackModel,
                jsonSchema: getInitJsonSchema() ?? streamCtx.options.jsonSchema,
                customSystemPrompt: resolvePrintSystemPrompt(
                  streamCtx.options.systemPrompt,
                ),
                appendSystemPrompt: streamCtx.options.appendSystemPrompt,
                appendSubagentSystemPrompt:
                  streamCtx.options.appendSubagentSystemPrompt,
                orphanedPermission: cmd.orphanedPermission,
                abortController: streamCtx.abortController,
              })
              for await (const message of streamCtx.queryEngine.submitMessage(
                input,
                {
                  uuid: cmd.uuid,
                  isMeta: cmd.isMeta,
                  // densable 2.1.221: cron fire stamps (skipSlash + modelScheduled + wakeup)
                  skipSlashCommands: cmd.skipSlashCommands,
                  skipAttachments:
                    cmd.skipAttachments === true ||
                    cmd.mode === 'poll-event' ||
                    cmd.mode === 'task-notification' ||
                    undefined,
                  pollEventDelivery: cmd.mode === 'poll-event' || undefined,
                  pollEventProvenance:
                    cmd.mode === 'poll-event'
                      ? [cmd.pollEvent?.provenance ?? null]
                      : undefined,
                  pollEventDeclared: pollEventDeclaredFromCommands([cmd]),
                  skipSkillPermissionReset:
                    cmd.mode === 'poll-event' ||
                    cmd.pollEmptyDispatch === true ||
                    undefined,
                  pollEmptyDispatch:
                    cmd.pollEmptyDispatch === true || undefined,
                  stopHookActive: cmd.stopHookActive,
                  skipSubmissionHooks:
                    cmd.skipSubmissionHooks === true ||
                    cmd.mode === 'poll-event',
                  fileAttachments: cmd.fileAttachments,
                  inlinedImagePaths: cmd.inlinedImagePaths,
                  stampThreadState: cmd.stampThreadState,
                  frameTiming: cmd.frameTiming,
                  bridgeOrigin: cmd.bridgeOrigin,
                  localStdinOrigin: cmd.localStdinOrigin,
                  sessionChannelPersonTyped: cmd.sessionChannelPersonTyped,
                  hostInitiator: cmd.hostInitiator,
                  modelScheduledOrigin: cmd.modelScheduledOrigin,
                  wakeupSource: cmd.wakeupSource,
                  artifactCommentTurn: cmd.artifactCommentTurn,
                  origin: cmd.origin,
                  isHumanTypedPrompt: (cmd as { isHumanTypedPrompt?: boolean })
                    .isHumanTypedPrompt,
                  suppressWorkflowKeyword: cmd.suppressWorkflowKeyword,
                  clientPlatform: cmd.clientPlatform,
                  verifiedSlackHumanTurn: cmd.verifiedSlackHumanTurn,
                  projectsUserTurn: cmd.projectsUserTurn,
                  hearthRelayRows: cmd.hearthRelayRows,
                  hearthRelayThreadTs: cmd.hearthRelayThreadTs,
                  hearthRelayMessageIds: cmd.hearthRelayMessageIds,
                  taskDelivery: cmd.taskDelivery,
                  shouldQuery: cmd.shouldQuery,
                  queryHeldForNextTurn: cmd.queryHeldForNextTurn,
                },
              )) {
                // Forward messages to bridge incrementally (mid-turn) so
                // claude.ai sees progress and the connection stays alive
                // while blocked on permission requests.
                streamCtx.forwardMessagesToBridge()
                streamCtx.rapidFollowupPreempt.noteFrame(
                  message as unknown as Record<string, unknown>,
                )
                streamCtx.localGoalForwarder?.noteFrame(
                  message as unknown as Record<string, unknown>,
                )
                // Official 2.1.326 #239: stream partial text/thinking deltas
                // to Remote Control viewers as they are written.
                if (
                  streamCtx.bridgeHandle &&
                  message.type === 'stream_event' &&
                  (message as { parent_tool_use_id?: string | null })
                    .parent_tool_use_id === null
                ) {
                  const ev = (message as { event?: { type?: string } }).event
                  if (ev?.type !== 'ping') {
                    streamCtx.bridgeHandle.writeSdkMessages?.([
                      message as unknown as SDKMessage,
                    ])
                  }
                }

                if (message.type === 'result') {
                  // Official 2.1.323 #1970: suppress hook heartbeats past result.
                  markHookHeartbeatTurnPastResult(currentHeartbeatTurn)
                  const wireResult = serializePrintWireMessage(
                    message as unknown as Record<string, unknown>,
                    streamCtx.wireRetractedTracker,
                    autoModeWireOpts,
                  )
                  const resultMsg = wireResult
                  if (
                    resultMsg.stop_reason === 'tool_deferred_unavailable' ||
                    resultMsg.terminal_reason === 'tool_deferred_unavailable'
                  ) {
                    streamCtx.deferredCallRefusesTurns = true
                  }
                  if (cmd.uuid) {
                    streamCtx.cutOffReRunStopTracker.markStarted(cmd.uuid)
                    streamCtx.pendingReRunSends.clearAfterReRunEnded(cmd.uuid)
                  }
                  lastResultIsError =
                    !!resultMsg.is_error || hasAutoModeNoCheckDenial(resultMsg)
                  lastResultTerminalReason =
                    typeof resultMsg.terminal_reason === 'string'
                      ? resultMsg.terminal_reason
                      : undefined
                  lastResultNumTurns =
                    typeof resultMsg.num_turns === 'number'
                      ? resultMsg.num_turns
                      : 0
                  lastResultBody =
                    typeof resultMsg.result === 'string' ? resultMsg.result : ''
                  // Official 2.1.337 (#329): latch usage-limit guard on rate/usage-limit
                  // error results and clear it after a normal successful turn.
                  if (
                    lastResultIsError &&
                    /usage limit|rate_limit|rate limit|over_limit|429/i.test(
                      `${lastResultBody} ${lastResultTerminalReason ?? ''}`,
                    )
                  ) {
                    streamCtx.usageLimitNotificationGuard.markUsageLimitReached()
                  } else if (!lastResultIsError) {
                    streamCtx.usageLimitNotificationGuard.clearUsageLimit()
                  }
                  // Flush pending SDK events so they appear before result on the stream.
                  streamCtx.drainPrintSdkEvents(true)

                  // Hold-back: don't emit result while background agents are running
                  // (or pending notification / Monitor / bash / inbound message, #34),
                  // unless Stop reached this turn (#176) — in which case emit
                  // immediately so Stop never stalls waiting on background agents.
                  const currentState = streamCtx.getAppState()
                  const pendingBgForHold = collectPendingPrintBgTasks(
                    Object.values(currentState.tasks ?? {}).filter(t =>
                      isBackgroundTask(t),
                    ),
                    { queuedCommands: getCommandQueue() },
                  )
                  if (
                    !streamCtx.sendNowDrainLatch.stopReachedTurn &&
                    pendingBgForHold.some(
                      t =>
                        t.type === 'local_agent' || t.type === 'local_workflow',
                    )
                  ) {
                    streamCtx.heldBackResult =
                      wireResult as unknown as StdoutMessage
                  } else {
                    streamCtx.heldBackResult = null
                    streamCtx.output.enqueue(
                      wireResult as unknown as StdoutMessage,
                    )
                    // Official 2.1.336 (#176): clear resultOwed once emitted so
                    // post-turn / abort drain never double-emits.
                    streamCtx.sendNowDrainLatch.markResultEmitted()
                    // Official 2.1.335 (#18): release SIGTERM result wait once result is written.
                    streamCtx.interruptedResultWait.noteResultWritten()
                  }
                } else {
                  // Flush SDK events (task_started, task_progress) so background
                  // agent progress is streamed in real-time, not batched until result.
                  // task_progress stays a status payload. Tool frames with
                  // parent_tool_use_id are additionally written to Remote
                  // Control (densable Ce / idt).
                  streamCtx.drainPrintSdkEvents(true)
                  forwardParentToolUseSdkFrame(
                    streamCtx.bridgeHandle,
                    message as {
                      type?: string
                      parent_tool_use_id?: string | null
                      message?: { content?: unknown }
                    },
                  )
                  const wireMsg = serializePrintWireMessage(
                    message as unknown as Record<string, unknown>,
                    streamCtx.wireRetractedTracker,
                    autoModeWireOpts,
                  )
                  // Official 2.1.341 (#236): emit canonical safeguard model
                  // fallback frame and mirror it over Remote Control bridge.
                  if (
                    wireMsg.type === 'system' &&
                    (wireMsg.subtype === 'model_fallback' ||
                      wireMsg.subtype === 'model_refusal_no_fallback' ||
                      wireMsg.subtype === 'model_consent_fallback')
                  ) {
                    const fallbackFrame = formatSafeguardModelFallbackEvent({
                      subtype: wireMsg.subtype,
                      originalModel:
                        typeof wireMsg.original_model === 'string'
                          ? wireMsg.original_model
                          : '',
                      fallbackModel:
                        typeof wireMsg.fallback_model === 'string'
                          ? wireMsg.fallback_model
                          : undefined,
                      safeguardFallbackByCategory:
                        typeof wireMsg.safeguard_fallback_by_category ===
                        'string'
                          ? wireMsg.safeguard_fallback_by_category
                          : undefined,
                      reason:
                        typeof wireMsg.reason === 'string'
                          ? wireMsg.reason
                          : undefined,
                      sessionId:
                        typeof wireMsg.session_id === 'string'
                          ? wireMsg.session_id
                          : '',
                      uuid:
                        typeof wireMsg.uuid === 'string' ? wireMsg.uuid : '',
                    })
                    streamCtx.bridgeHandle?.sendModelFallback?.({
                      kind: fallbackFrame.subtype,
                      originalModel: fallbackFrame.original_model,
                      fallbackModel: fallbackFrame.fallback_model,
                      safeguardFallbackByCategory:
                        fallbackFrame.safeguard_fallback_by_category,
                      reason: fallbackFrame.reason,
                    })
                    streamCtx.output.enqueue({
                      ...wireMsg,
                      ...fallbackFrame,
                    } as unknown as StdoutMessage)
                  } else {
                    streamCtx.output.enqueue(
                      wireMsg as unknown as StdoutMessage,
                    )
                  }
                }
              }
            },
          ), // end runWithWorkload
      ) // end runWithTurnAttribution
      if (lastResultIsError) {
        await finalizeAutonomyCommandsForTurn({
          commands: claimedAutonomyCommands,
          outcome: {
            type: 'failed',
            message: 'ask() returned an error result',
          },
          currentDir: getCwd(),
          priority: 'later',
          workload: cmd.workload ?? streamCtx.options.workload,
        })
      } else {
        const nextCommands = await finalizeAutonomyCommandsForTurn({
          commands: claimedAutonomyCommands,
          outcome: { type: 'completed' },
          currentDir: getCwd(),
          priority: 'later',
          workload: cmd.workload ?? streamCtx.options.workload,
        })
        for (const nextCommand of nextCommands) {
          enqueue({
            ...nextCommand,
            uuid: randomUUID(),
          })
        }
      }
      // densable Kc.noteTurnEnded — A=drain.abortController.signal.aborted
      // at the result frame (not lastDispatchAborted, which is still
      // false after a cooperative aborted_tools return).
      lifecycleState.inTurn = false
      const abortedAtResult =
        drainState.lastDispatchAborted ||
        streamCtx.abortController?.signal.aborted === true
      // Official 2.1.336 (#176): if Stop reached the turn while a result is
      // owed (either parked in heldBackResult or ask() exited on abort before
      // yielding a result frame), flush/emit one clean result without stalling
      // or double-emitting.
      if (
        streamCtx.heldBackResult !== null &&
        streamCtx.sendNowDrainLatch.shouldFlushHeldBackResultOnStop()
      ) {
        const flushedResult = streamCtx.heldBackResult
        streamCtx.heldBackResult = null
        streamCtx.output.enqueue(flushedResult)
        streamCtx.sendNowDrainLatch.markResultEmitted()
        streamCtx.interruptedResultWait.noteResultWritten()
      } else if (
        streamCtx.sendNowDrainLatch.shouldEmitInterruptedResultOnExit(
          abortedAtResult,
        ) &&
        streamCtx.heldBackResult === null
      ) {
        lastResultIsError = true
        lastResultTerminalReason =
          lastResultTerminalReason ?? 'aborted_streaming'
        streamCtx.output.enqueue({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          duration_ms: 0,
          duration_api_ms: 0,
          num_turns: lastResultNumTurns,
          terminal_reason: lastResultTerminalReason,
          session_id: getSessionId(),
          total_cost_usd: 0,
          usage: {
            input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            output_tokens: 0,
          },
          modelUsage: {},
          permission_denials: [],
          errors: [],
          uuid: randomUUID(),
        } as unknown as StdoutMessage)
        streamCtx.sendNowDrainLatch.markResultEmitted()
        streamCtx.interruptedResultWait.noteResultWritten()
      }
      drainState.taskNotificationCoalesce.noteTurnEnded({
        aborted: abortedAtResult,
        command: cmd,
        numTurns: lastResultNumTurns,
        result: lastResultBody,
      })
      drainState.lastDispatchAborted = abortedAtResult
      // densable Dm.dropParkedBatch + Tl.clearAhead after turn settles.
      stopAllHookHeartbeatsForSession()
      streamCtx.rapidFollowupPreempt.noteTurnEnd()
      settleTaken({ turnEnded: true })
      drainState.prewait.dropParkedBatch()
      drainState.startGate.clearAhead()
    } catch (error) {
      lifecycleState.inTurn = false
      // Official 2.1.336 (#176): if a Stop/abort threw before a result was
      // emitted while resultOwed is still true, flush heldBackResult cleanly
      // so the caller is never left stalled without a result.
      if (
        streamCtx.heldBackResult !== null &&
        streamCtx.sendNowDrainLatch.shouldFlushHeldBackResultOnStop()
      ) {
        const flushedResult = streamCtx.heldBackResult
        streamCtx.heldBackResult = null
        streamCtx.output.enqueue(flushedResult)
        streamCtx.sendNowDrainLatch.markResultEmitted()
        streamCtx.interruptedResultWait.noteResultWritten()
      }
      stopAllHookHeartbeatsForSession()
      streamCtx.rapidFollowupPreempt.noteTurnEnd()
      settleTaken({ turnEnded: true })
      flushDeferredPrintTerminalCommandLifecycles(streamCtx)
      for (const uuid of batchUuids) {
        if (uuid !== cmd.uuid) {
          notifyCommandLifecycle(uuid, 'cancelled')
        }
      }
      streamCtx.drainPrintSdkEvents()
      await finalizeAutonomyCommandsForTurn({
        commands: claimedAutonomyCommands,
        outcome: { type: 'failed', error },
        currentDir: getCwd(),
        priority: 'later',
        workload: cmd.workload ?? streamCtx.options.workload,
      })
      drainState.lastDispatchAborted = true
      streamCtx.drainingHandoff = undefined
      drainState.taskNotificationCoalesce.noteTurnEnded({
        aborted: true,
        command: cmd,
        numTurns: 0,
        result: '',
      })
      drainState.prewait.dropParkedBatch()
      drainState.startGate.clearAhead()
      // Official 2.1.335 (#72): surface clear host-disconnected error if stdin
      // closed while a host-provided tool call failed.
      if (isPrintInputClosed()) {
        const failedToolName =
          error &&
          typeof error === 'object' &&
          'toolName' in error &&
          typeof (error as { toolName?: unknown }).toolName === 'string' &&
          (error as { toolName: string }).toolName.length > 0
            ? (error as { toolName: string }).toolName
            : undefined
        logForDebugging(
          failedToolName
            ? formatHostDisconnectedToolError(failedToolName)
            : `Host input closed during turn execution: ${error instanceof Error ? error.message : String(error)}`,
          { level: 'warn' },
        )
      }
      throw error
    } finally {
      // Official 2.1.336 (#176): guaranteed reset of turnUnderWay/resultOwed/sendNowCutTurn.
      streamCtx.sendNowDrainLatch.resetOnTurnFinally()
    }

    const batchTerminalState: CommandLifecycleState = resolveTurnLifecycleState(
      lastResultTerminalReason,
      drainState.lastDispatchAborted,
    )
    if (streamCtx.heldBackResult !== null) {
      for (const uuid of batchUuids) {
        if (uuid !== cmd.uuid) {
          lifecycleState.deferredTerminals.push({
            uuid,
            state: batchTerminalState,
          })
        }
      }
    } else {
      flushDeferredPrintTerminalCommandLifecycles(streamCtx)
      for (const uuid of batchUuids) {
        if (uuid !== cmd.uuid) {
          notifyCommandLifecycle(uuid, batchTerminalState)
        }
      }
      streamCtx.drainPrintSdkEvents()
    }

    // Forward messages to bridge after each turn
    streamCtx.forwardMessagesToBridge()
    streamCtx.costMetadataPusher.pushIfChanged()
    streamCtx.pluginCeilingTurns += lastResultNumTurns
    streamCtx.bridgeHandle?.sendResult()

    if (feature('FILE_PERSISTENCE') && turnStartTime !== undefined) {
      void executeFilePersistence(
        {
          turnStartTime,
        } as import('src/utils/filePersistence/types.js').TurnStartTime,
        streamCtx.abortController.signal,
        result => {
          const filesResult = result as unknown as {
            persistedFiles: { filename: string; file_id: string }[]
            failedFiles: { filename: string; error: string }[]
          }
          streamCtx.output.enqueue({
            type: 'system' as const,
            subtype: 'files_persisted' as const,
            files: filesResult.persistedFiles,
            failed: filesResult.failedFiles,
            processed_at: new Date().toISOString(),
            uuid: randomUUID(),
            session_id: getSessionId(),
          })
        },
      )
    }

    // Generate and emit prompt suggestion for SDK consumers.
    // #175 SEA `AMt` (@298675596): honor CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION
    // and cloud/setting gates.
    const { shouldAllowPromptSuggestionInSdk } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../services/PromptSuggestion/promptSuggestion.js') as typeof import('../../services/PromptSuggestion/promptSuggestion.js')
    if (
      streamCtx.options.promptSuggestions &&
      shouldAllowPromptSuggestionInSdk()
    ) {
      // TS narrows suggestionState to never in the while loop body;
      // cast via unknown to reset narrowing.
      const state =
        streamCtx.suggestionState as unknown as PromptSuggestionState
      state.abortController?.abort()
      const localAbort = new AbortController()
      streamCtx.suggestionState.abortController = localAbort

      const cacheSafeParams = getLastCacheSafeParams()
      if (!cacheSafeParams) {
        logSuggestionSuppressed('sdk_no_params', undefined, undefined, 'sdk')
      } else {
        // Use a ref object so the IIFE's finally can compare against its own
        // promise without a self-reference (which upsets TypeScript's flow analysis).
        const ref: { promise: Promise<void> | null } = { promise: null }
        ref.promise = (async () => {
          try {
            const result = await tryGenerateSuggestion(
              localAbort,
              streamCtx.mutableMessages,
              streamCtx.getAppState,
              cacheSafeParams,
              'sdk',
            )
            if (!result || localAbort.signal.aborted) return
            const suggestionMsg = {
              type: 'prompt_suggestion' as const,
              suggestion: result.suggestion,
              uuid: randomUUID(),
              session_id: getSessionId(),
            }
            const lastEmittedEntry = {
              text: result.suggestion,
              emittedAt: Date.now(),
              promptId: result.promptId,
              generationRequestId: result.generationRequestId,
            }
            // Defer emission if the result is being held for background agents,
            // so that prompt_suggestion always arrives after result.
            // Only set lastEmitted when the suggestion is actually delivered
            // to the consumer; deferred suggestions may be discarded before
            // delivery if a new command arrives first.
            if (streamCtx.heldBackResult) {
              streamCtx.suggestionState.pendingSuggestion = suggestionMsg
              streamCtx.suggestionState.pendingLastEmittedEntry = {
                text: lastEmittedEntry.text,
                promptId: lastEmittedEntry.promptId,
                generationRequestId: lastEmittedEntry.generationRequestId,
              }
            } else {
              streamCtx.suggestionState.lastEmitted = lastEmittedEntry
              streamCtx.output.enqueue(suggestionMsg)
            }
          } catch (error) {
            if (
              error instanceof Error &&
              (error.name === 'AbortError' ||
                error.name === 'APIUserAbortError')
            ) {
              logSuggestionSuppressed('aborted', undefined, undefined, 'sdk')
              return
            }
            logError(toError(error))
          } finally {
            if (streamCtx.suggestionState.inflightPromise === ref.promise) {
              streamCtx.suggestionState.inflightPromise = null
            }
          }
        })()
        streamCtx.suggestionState.inflightPromise = ref.promise
      }
    }

    // Log headless profiler metrics for this turn and start next turn
    logHeadlessProfilerTurn()
    logQueryProfileReport()
    headlessProfilerStartTurn()
    streamCtx.drainingHandoff = undefined
  }
}

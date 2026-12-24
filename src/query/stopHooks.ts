import { feature } from 'bun:bundle'
import { getShortcutDisplay } from '../keybindings/shortcutFormat.js'
import { isExtractModeActive } from '../memdir/paths.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import type { ToolUseContext } from '../Tool.js'
import type { HookProgress } from '../types/hooks.js'
import type {
  AssistantMessage,
  Message,
  RequestStartEvent,
  StopHookInfo,
  StreamEvent,
  TombstoneMessage,
  ToolUseSummaryMessage,
} from '../types/message.js'
import { createAttachmentMessage } from '../utils/attachments.js'
import { logForDebugging } from '../utils/debug.js'
import {
  ControlStreamClosedError,
  errorMessage,
  isAbortError,
} from '../utils/errors.js'
import { logError } from '../utils/log.js'
import type { REPLHookContext } from '../utils/hooks/postSamplingHooks.js'
import {
  executeStopHooks,
  executeTaskCompletedHooks,
  executeTeammateIdleHooks,
  getStopHookMessage,
  getTaskCompletedHookMessage,
  getTeammateIdleHookMessage,
} from '../utils/hooks.js'
import {
  isShutdownAbortReason,
  shouldSuppressInterruptionMessage,
} from '../utils/abortController.js'
import { markResumableOrphanedAgentsToldAtTurnEnd } from './turnHelpers.js'
import {
  createStopHookSummaryMessage,
  createSystemMessage,
  createUserInterruptionMessage,
  createUserMessage,
} from '../utils/messages.js'
import type { SystemPrompt } from '../utils/systemPromptType.js'
import { getTaskListId, listTasks } from '../utils/tasks.js'
import {
  getAgentId,
  getAgentName,
  getTeamName,
  isTeammate,
} from '../utils/teammate.js'

import type { QuerySource } from '../constants/querySource.js'
import type { ToolEndTurnSource } from './endTurnFromToolResult.js'
import type { GoalCheckinActiveGoal } from '../services/goal/goalCheckin.js'
import { executeAutoDream } from '../services/autoDream/autoDream.js'
import { executePromptSuggestion } from '../services/PromptSuggestion/promptSuggestion.js'
import { isBareMode, isEnvDefinedFalsy } from '../utils/envUtils.js'
import {
  createCacheSafeParams,
  saveCacheSafeParams,
} from '../utils/forkedAgent.js'
import { getSessionId } from '../bootstrap/state.js'
import { isGoalOwnedStopHook } from '../commands/goal.js'
import { getTotalOutputTokens } from '../cost-tracker.js'
import { classifyStopHookErrorHeadline } from '../utils/hooks/hookErrorDisplay.js'
import { isHookEqual } from '../utils/hooks/hooksSettings.js'
import { getSessionHooks } from '../utils/hooks/sessionHooks.js'

import {
  resolvePromptSuggestionEnvOverride,
  resolveBriefModeStopHookEnforce,
} from '../utils/residualFinalEnvGates.js'
/** Internal forks must not run extractMemories (gold stopHooks is !agentId). */
function isInternalExtractQuerySource(querySource: QuerySource): boolean {
  return (
    querySource === 'away_summary' ||
    querySource === 'prompt_suggestion' ||
    querySource === 'extract_memories' ||
    querySource === 'compact' ||
    querySource === 'auto_dream' ||
    querySource === 'agent_summary' ||
    querySource === 'memdir_aki_extract'
  )
}

function isGoalPromptHook(
  hook: unknown,
  condition: string | undefined,
): hook is { type: 'prompt'; prompt: string } {
  if (!condition) return false
  // Official 2.1.328 (#607): only `/goal`-owned Stop hooks match; never a
  // skill's or another hook's Stop hook that happens to share the same wording.
  if (!isGoalOwnedStopHook(hook)) return false
  return hook.prompt === condition
}

/**
 * densable Ne + 2.1.328 (#607) — hook still registered as a `/goal`-owned
 * Stop hook (matcher has no `skillRoot` and exact hook identity matches).
 * SubagentStop never hits this: Stop registry only.
 */
function matchRegisteredStopHook(
  appState: Parameters<typeof getSessionHooks>[0],
  sessionId: string,
  hook: unknown,
): hook is { type: 'prompt'; prompt: string } {
  if (!isGoalOwnedStopHook(hook)) return false
  const matchers =
    getSessionHooks(appState, sessionId, 'Stop').get('Stop') ?? []
  return matchers.some(
    matcher =>
      matcher.skillRoot === undefined &&
      matcher.hooks.some(
        registered =>
          registered === hook ||
          (isGoalOwnedStopHook(registered) && isHookEqual(registered, hook)),
      ),
  )
}

type StopHookResult = {
  blockingErrors: Message[]
  preventContinuation: boolean
  /** densable `goalPass` / `me` — not_met still yields to the model. */
  goalPass?: string
  /** User Esc / abort during Stop — query maps this to aborted_streaming. */
  aborted?: boolean
}

/**
 * densable Ot — Stop/SubagentStop function-hooks-only pass. Blocking and
 * preventContinuation are discarded (no model re-invoke).
 */
export async function* runTurnEndReactions(
  messages: Message[],
  toolUseContext: ToolUseContext,
  stopHookActive?: boolean,
): AsyncGenerator<
  | StreamEvent
  | RequestStartEvent
  | Message
  | TombstoneMessage
  | ToolUseSummaryMessage
> {
  try {
    const permissionMode =
      toolUseContext.getAppState().toolPermissionContext.mode
    const generator = executeStopHooks(
      permissionMode,
      toolUseContext.abortController.signal,
      undefined,
      stopHookActive ?? false,
      toolUseContext.agentId,
      toolUseContext,
      messages,
      toolUseContext.agentType,
      undefined,
      'turn_end_reactions',
    )
    for await (const result of generator) {
      if (result.message) yield result.message
      if (result.blockingError || result.preventContinuation) {
        logForDebugging(
          `[stop-hooks] Turn-end reaction hook block discarded: ${
            result.blockingError?.blockingError ??
            result.stopReason ??
            'preventContinuation'
          }`,
        )
      }
    }
  } catch (err) {
    if (
      isAbortError(err) &&
      (toolUseContext.abortController.signal.aborted ||
        err instanceof ControlStreamClosedError)
    ) {
      logForDebugging(
        '[stop-hooks] Turn-end reactions pass cancelled (abort or stream teardown)',
      )
      return
    }
    logForDebugging('[stop-hooks] Turn-end reactions pass failed', {
      level: 'error',
    })
    logError(err)
  }
}

/**
 * Official 2.1.354 (#112): `SubagentStop` hooks cannot block `StructuredOutput`
 * or read structured output in `last_assistant_message`; direct users to a
 * `PreToolUse` hook on `StructuredOutput`.
 */
export const SUBAGENT_STOP_STRUCTURED_OUTPUT_REDIRECT_NOTE =
  'SubagentStop hooks cannot block StructuredOutput or read it in last_assistant_message. Use a PreToolUse hook on StructuredOutput instead.'

export function formatEndTurnStopHookDiscardLog(params: {
  endTurnSource: ToolEndTurnSource
  isSubagent: boolean
  detail: string
}): string {
  if (params.isSubagent && params.endTurnSource === 'tool') {
    return `[end-turn] SubagentStop hook block discarded: ${SUBAGENT_STOP_STRUCTURED_OUTPUT_REDIRECT_NOTE} (${params.detail})`
  }
  const why = params.endTurnSource === 'tool' ? 'tool result' : 'MCP end-turn'
  const label = params.isSubagent ? 'SubagentStop' : 'Stop'
  return `[end-turn] ${label} hook block discarded (turn ended by ${why}, no model re-invoke): ${params.detail}`
}

export async function* handleStopHooks(
  messagesForQuery: Message[],
  assistantMessages: AssistantMessage[],
  systemPrompt: SystemPrompt,
  userContext: { [k: string]: string },
  systemContext: { [k: string]: string },
  toolUseContext: ToolUseContext,
  querySource: QuerySource,
  stopHookActive?: boolean,
  /**
   * densable 2.1.283 Br last arg `w` @ 190672336. When the turn already ended
   * via StructuredOutput / MCP claude/endTurn, Stop-hook blocks are discarded
   * (no model re-invoke).
   */
  endTurnSource?: ToolEndTurnSource,
): AsyncGenerator<
  | StreamEvent
  | RequestStartEvent
  | Message
  | TombstoneMessage
  | ToolUseSummaryMessage,
  StopHookResult
> {
  const hookStartTime = Date.now()

  const stopHookContext: REPLHookContext = {
    messages: [...messagesForQuery, ...assistantMessages],
    systemPrompt,
    userContext,
    systemContext,
    toolUseContext,
    querySource,
  }
  // Only save params for main session queries — subagents must not overwrite.
  // Outside the prompt-suggestion gate: the REPL /btw command and the
  // side_question SDK control_request both read this snapshot, and neither
  // depends on prompt suggestions being enabled.
  // Official 2.1.328 (`chunk@305854618.js:126150`): match `repl_main_thread*`
  // so custom output styles (`repl_main_thread:outputStyle:...`) still save fork params.
  if (
    !toolUseContext.agentId &&
    (querySource.startsWith('repl_main_thread') || querySource === 'sdk')
  ) {
    saveCacheSafeParams(createCacheSafeParams(stopHookContext))
  }

  // --bare / SIMPLE: skip background bookkeeping (prompt suggestion,
  // memory extraction, auto-dream). Scripted -p calls don't want auto-memory
  // or forked agents contending for resources during shutdown.
  if (!isBareMode()) {
    // Official ENABLE_PROMPT_SUGGESTION densable pure env half.
    let promptSuggestionEnvOff = isEnvDefinedFalsy(
      process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION,
    )
    promptSuggestionEnvOff = resolvePromptSuggestionEnvOverride() === false
    if (!promptSuggestionEnvOff) {
      void executePromptSuggestion(stopHookContext)
    }
    if (
      feature('EXTRACT_MEMORIES') &&
      !toolUseContext.agentId &&
      isExtractModeActive() &&
      !isInternalExtractQuerySource(querySource)
    ) {
      // Fire-and-forget in both interactive and non-interactive. For -p/SDK,
      // print.ts drains the in-flight promise after flushing the response
      // but before gracefulShutdownSync (see drainPendingExtraction).
      void import('../services/extractMemories/extractMemories.js')
        .then(({ executeExtractMemories }) =>
          executeExtractMemories(
            stopHookContext,
            toolUseContext.appendSystemMessage as
              | ((msg: import('../types/message.js').SystemMessage) => void)
              | undefined,
          ),
        )
        .catch(() => {})
    }
    if (!toolUseContext.agentId) {
      void executeAutoDream(stopHookContext, toolUseContext.appendSystemMessage)
    }
  }

  // chicago MCP: auto-unhide + lock release at turn end.
  // Main thread only — the CU lock is a process-wide module-level variable,
  // so a subagent's stopHooks releasing it leaves the main thread's cleanup
  // seeing isLockHeldLocally()===false → no exit notification, and unhides
  // mid-turn. Subagents don't start CU sessions so this is a pure skip.
  if (feature('CHICAGO_MCP') && !toolUseContext.agentId) {
    try {
      const { cleanupComputerUseAfterTurn } = await import(
        '../utils/computerUse/cleanup.js'
      )
      await cleanupComputerUseAfterTurn(toolUseContext)
    } catch {
      // Failures are silent — this is dogfooding cleanup, not critical path
    }
  }

  // Official brief-mode stop-hook densable (pre-Stop): when brief is active and
  // the turn produced no SendUserMessage tool_use, inject one meta enforce
  // message so the model retries. DISABLE_BRIEF_MODE_STOP_HOOK force-off.
  const briefEnforceBlocking: Message[] = []
  try {
    const { isBriefEnabled, resolveBriefEnforceText, BRIEF_ENFORCE_SENTINEL } =
      await import('src/tools/BriefTool/BriefTool.js')
    const { BRIEF_TOOL_NAME, LEGACY_BRIEF_TOOL_NAME } = await import(
      'src/tools/BriefTool/prompt.js'
    )
    const { toolMatchesName } = await import('../Tool.js')
    // Official cOd densable: slice after last non-meta non-tool_result user msg.
    let lastUserIdx = -1
    for (let i = messagesForQuery.length - 1; i >= 0; i--) {
      const m = messagesForQuery[i]
      if (!m || m.type !== 'user' || m.isMeta) continue
      const content = m.message?.content
      const isToolResult =
        Array.isArray(content) &&
        content.some(
          block =>
            block &&
            typeof block === 'object' &&
            (block as { type?: string }).type === 'tool_result',
        )
      if (isToolResult) continue
      lastUserIdx = i
      break
    }
    const sinceLastUser = messagesForQuery.slice(lastUserIdx + 1)
    const toolsIncludeBrief = toolUseContext.options.tools.some(
      t =>
        toolMatchesName(t, BRIEF_TOOL_NAME) ||
        toolMatchesName(t, LEGACY_BRIEF_TOOL_NAME),
    )
    const enforceContent = resolveBriefModeStopHookEnforce({
      querySource,
      isBriefEnabled: isBriefEnabled(),
      agentId: toolUseContext.agentId,
      toolsIncludeBrief,
      messagesSinceLastUser: sinceLastUser,
      assistantMessages,
      briefToolNames: [BRIEF_TOOL_NAME, LEGACY_BRIEF_TOOL_NAME],
      sentinel: BRIEF_ENFORCE_SENTINEL,
      enforceText: resolveBriefEnforceText(),
    })
    if (enforceContent) {
      const enforceMsg = createUserMessage({
        content: enforceContent,
        isMeta: true,
      })
      briefEnforceBlocking.push(enforceMsg)
      yield enforceMsg
    }
  } catch (err) {
    logForDebugging(`Brief mode enforcement failed: ${errorMessage(err)}`, {
      level: 'error',
    })
  }

  // densable 2.1.236 Bqn: arm idle+parked check-in after Stop hooks (finally).
  // densable: y = removed goal Stop hook; finally{if(y) registry.add(...y)}
  // Official 2.1.326 #54: snapshot goalMutationEpoch before async Stop hook work
  // so concurrent `/goal clear` or `/goal <new>` can never be overwritten.
  // Loaded dynamically to avoid a static circular-import TDZ with Tool.ts.
  const {
    applyGoalStateUpdateIfUnchanged,
    getGoalMutationEpoch,
    isSameActiveGoal,
  } = await import('../commands/goal.js')
  const goalEpoch = getGoalMutationEpoch()
  let goalToArm: GoalCheckinActiveGoal | undefined
  let deferredGoalSnapshot:
    | NonNullable<ReturnType<typeof toolUseContext.getAppState>['activeGoal']>
    | undefined
  let removedGoalStopHook:
    | import('../utils/settings/types.js').HookCommand
    | undefined
  // Hoisted so the abort/error catch can return what Stop already collected
  // (densable H=[...Qe,...Ye], _t=yt||B).
  let blockingErrors: Message[] = [...briefEnforceBlocking]
  let preventedContinuation = false
  let teammateBlockingErrors: Message[] = []
  let teammatePreventedContinuation = false
  let goalPass: string | undefined
  try {
    const appState = toolUseContext.getAppState()
    const permissionMode = appState.toolPermissionContext.mode

    // Official 2.1.345 (#318): reconcile completed background agents orphaned
    // by a rewind, retry, or message edit before evaluating turn-end hooks or
    // goal deferrals so Claude never hangs waiting for finished agents.
    if (!toolUseContext.agentId) {
      markResumableOrphanedAgentsToldAtTurnEnd(toolUseContext, messagesForQuery)
    }

    // densable 2.1.234: defer goal Stop while DMv bg work runs; iYp/rbf check-in
    // after CLAUDE_CODE_GOAL_CHECKIN_MINUTES (default 30). 2.1.236 Bqn idle
    // timer then backs off 30→60→120. Do not bump iterations on defer.
    if (!toolUseContext.agentId) {
      const { cancelPendingGoalIdleCheckin } = await import(
        '../services/goal/goalIdleCheckin.js'
      )
      cancelPendingGoalIdleCheckin()
    }
    if (appState.activeGoal && !toolUseContext.agentId) {
      const snapshotGoal = appState.activeGoal
      const tasks = appState.tasks ?? {}
      const {
        listGoalDeferringTasks,
        planGoalCheckin,
        clearGoalDeferralFields,
      } = await import('../services/goal/goalCheckin.js')
      const deferring = listGoalDeferringTasks(tasks)
      // densable: X=DMv(...); if(X.length>0) iYp else clear deferral.
      // Do not OR invent hasActiveBackgroundWork — empty DMv must not defer.
      if (deferring.length > 0) {
        deferredGoalSnapshot = snapshotGoal
        logForDebugging(
          '[goal] evaluation deferred \u2014 background work still running',
        )
        const { getSessionHooks, removeSessionHook } = await import(
          '../utils/hooks/sessionHooks.js'
        )
        const sessionId =
          toolUseContext.agentId ??
          (await import('../bootstrap/state.js')).getSessionId()
        const hooks = getSessionHooks(appState, sessionId, 'Stop')
        const stopMatchers = hooks.get('Stop')
        if (stopMatchers) {
          outer: for (const matcher of stopMatchers) {
            if (matcher.skillRoot !== undefined) continue
            for (const hook of matcher.hooks) {
              if (
                isGoalOwnedStopHook(hook) &&
                hook.prompt === snapshotGoal.condition
              ) {
                removedGoalStopHook = hook
                removeSessionHook(
                  toolUseContext.setAppState,
                  sessionId,
                  'Stop',
                  hook,
                  { skillRoot: undefined, matchByIdentity: true },
                )
                break outer
              }
            }
          }
        }
        try {
          const plan = planGoalCheckin(snapshotGoal, deferring, Date.now(), {
            onInjected: info => {
              const shells = info.deferring.filter(
                t => t.type === 'local_bash' || t.type === 'local_shell',
              ).length
              logEvent('tengu_goal_checkin_injected', {
                deferredMs: info.deferredMs,
                activeShells: shells,
                activeAgents: info.deferring.length - shells,
                checkinCount: info.checkinCount,
              })
              logForDebugging(
                `[goal] check-in injected (turn_end) after ${Math.round(info.deferredMs / 1000)}s deferred`,
              )
            },
          })
          goalToArm = plan.nextGoal
          if (plan.nextGoal !== snapshotGoal) {
            applyGoalStateUpdateIfUnchanged(
              toolUseContext.setAppState,
              snapshotGoal,
              plan.nextGoal as typeof snapshotGoal,
              goalEpoch,
            )
          }
          if (plan.checkinText) {
            const checkinMsg = createUserMessage({
              content: plan.checkinText,
              isMeta: true,
            })
            blockingErrors.push(checkinMsg)
            yield checkinMsg
          }
        } catch (err) {
          goalToArm = snapshotGoal
          logForDebugging(`[goal] check-in plan failed: ${errorMessage(err)}`, {
            level: 'error',
          })
        }
      } else if (snapshotGoal.deferredSince !== undefined) {
        const cleared = clearGoalDeferralFields(snapshotGoal)
        applyGoalStateUpdateIfUnchanged(
          toolUseContext.setAppState,
          snapshotGoal,
          cleared as typeof snapshotGoal,
          goalEpoch,
        )
      }
    }

    const generator = executeStopHooks(
      permissionMode,
      toolUseContext.abortController.signal,
      undefined,
      stopHookActive ?? false,
      toolUseContext.agentId,
      toolUseContext,
      [...messagesForQuery, ...assistantMessages],
      toolUseContext.agentType,
    )

    // densable ht — main-thread snapshot for error/timeout only.
    // met / not_met re-read live getAppState().activeGoal after Ne.
    const goalAtStop = toolUseContext.agentId
      ? undefined
      : toolUseContext.getAppState().activeGoal

    // Consume all progress messages and get blocking errors
    let stopHookToolUseID = ''
    let hookCount = 0
    let stopReason = ''
    let hasOutput = false
    const hookErrors: string[] = []
    const failedToRunErrorIndices: number[] = []
    const hookInfos: StopHookInfo[] = []
    const hookAdditionalContexts: string[] = []

    for await (const result of generator) {
      if (result.message) {
        yield result.message
        // Track toolUseID from progress messages and count hooks
        if (result.message.type === 'progress' && result.message.toolUseID) {
          stopHookToolUseID = result.message.toolUseID as string
          hookCount++
          // Extract hook command and prompt text from progress data
          const progressData = result.message.data as HookProgress
          if (progressData.command) {
            hookInfos.push({
              command: progressData.command,
              promptText: progressData.promptText,
            })
          }
        }
        // Track errors and output from attachments
        if (result.message.type === 'attachment') {
          const attachment = result.message.attachment!
          if (
            'hookEvent' in attachment &&
            (attachment.hookEvent === 'Stop' ||
              attachment.hookEvent === 'SubagentStop')
          ) {
            if (attachment.type === 'hook_non_blocking_error') {
              failedToRunErrorIndices.push(hookErrors.length)
              hookErrors.push(
                (attachment.stderr as string) ||
                  `Exit code ${attachment.exitCode}`,
              )
              // Non-blocking errors always have output
              hasOutput = true
              if (isGoalPromptHook(result.hook, goalAtStop?.condition)) {
                logEvent('tengu_feature_bad', {
                  feature_name:
                    'goal_met' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                  error_code:
                    'evaluator_error' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                })
              }
            } else if (attachment.type === 'hook_error_during_execution') {
              failedToRunErrorIndices.push(hookErrors.length)
              hookErrors.push(attachment.content as string)
              hasOutput = true
              if (isGoalPromptHook(result.hook, goalAtStop?.condition)) {
                logEvent('tengu_feature_bad', {
                  feature_name:
                    'goal_met' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                  error_code:
                    'evaluator_error' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                })
              }
            } else if (attachment.type === 'hook_success') {
              // Check if successful hook produced any stdout/stderr
              if (
                (attachment.stdout && (attachment.stdout as string).trim()) ||
                (attachment.stderr && (attachment.stderr as string).trim())
              ) {
                hasOutput = true
              }
              // densable: Ne then live $e. ht is not the met gate.
              // Official 2.1.326 #54: verify goal epoch + identity unchanged before mutating goal state.
              const goalHook = result.hook
              const sessionId = getSessionId()
              const preLiveGoal = toolUseContext.getAppState().activeGoal
              const goalUnchanged =
                getGoalMutationEpoch() === goalEpoch &&
                isSameActiveGoal(preLiveGoal, goalAtStop)
              if (
                attachment.hookEvent === 'Stop' &&
                goalUnchanged &&
                matchRegisteredStopHook(
                  toolUseContext.getAppState(),
                  sessionId,
                  goalHook,
                )
              ) {
                const { removeSessionHook } = await import(
                  '../utils/hooks/sessionHooks.js'
                )
                const liveGoal = toolUseContext.getAppState().activeGoal
                if (
                  getGoalMutationEpoch() === goalEpoch &&
                  isSameActiveGoal(liveGoal, goalAtStop)
                ) {
                  removeSessionHook(
                    toolUseContext.setAppState,
                    sessionId,
                    'Stop',
                    goalHook,
                    { skillRoot: undefined, matchByIdentity: true },
                  )
                  if (liveGoal?.condition === goalHook.prompt) {
                    const iterations = (liveGoal.iterations ?? 0) + 1
                    const durationMs =
                      Date.now() - (liveGoal.setAt ?? Date.now())
                    const tokens =
                      getTotalOutputTokens() - (liveGoal.tokensAtStart ?? 0)
                    yield { type: 'active_goal', value: undefined }
                    // Official 2.1.328 (`chunk@305854618.js @133368`):
                    // respect `result.impossible` — emit failed goal_status (`met: false, failed: true`)
                    // instead of marking the goal met.
                    goalPass = result.impossible ? 'impossible' : 'met'
                    if (result.impossible) {
                      yield createAttachmentMessage({
                        type: 'goal_status',
                        met: false,
                        failed: true,
                        condition: goalHook.prompt,
                        reason: result.stopReason,
                        iterations,
                        durationMs,
                        tokens,
                      })
                      logEvent('tengu_goal_failed', {
                        promptLength: goalHook.prompt.length,
                        reasonLength: result.stopReason?.length ?? 0,
                        iterations,
                        durationMs,
                        tokens,
                        origin: (liveGoal.origin ??
                          'user') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                      })
                      logEvent('tengu_feature_bad', {
                        feature_name:
                          'goal_met' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                        error_code:
                          'impossible' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                      })
                    } else {
                      const unfinished = result.unfinished === true
                      yield createAttachmentMessage({
                        type: 'goal_status',
                        met: true,
                        ...(unfinished ? { unfinished: true } : {}),
                        condition: goalHook.prompt,
                        reason: result.stopReason,
                        iterations,
                        durationMs,
                        tokens,
                      })
                      logEvent('tengu_goal_achieved', {
                        promptLength: goalHook.prompt.length,
                        iterations,
                        durationMs,
                        tokens,
                        unfinished,
                        origin: (liveGoal.origin ??
                          'user') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                      })
                    }
                  }
                }
              }
            }
            // Extract per-hook duration for timing visibility.
            // Hooks run in parallel; match by command + first unassigned entry.
            if ('durationMs' in attachment && 'command' in attachment) {
              const info = hookInfos.find(
                i =>
                  i.command === attachment.command &&
                  i.durationMs === undefined,
              )
              if (info) {
                info.durationMs = attachment.durationMs as number
              }
            }
          }
        }
      }
      // densable ae.timedOut: ht snapshot only; skip blocking/additionalContexts/success for this result.
      if (result.timedOut) {
        if (goalAtStop && isGoalPromptHook(result.hook, goalAtStop.condition)) {
          logEvent('tengu_feature_bad', {
            feature_name:
              'goal_met' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            error_code:
              'evaluator_timeout' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
        }
        continue
      }
      if (result.additionalContexts && result.additionalContexts.length > 0) {
        const hookEventName = toolUseContext.agentId ? 'SubagentStop' : 'Stop'
        const contextMessage = createAttachmentMessage({
          type: 'hook_additional_context',
          content: result.additionalContexts,
          hookName: hookEventName,
          toolUseID: stopHookToolUseID,
          hookEvent: hookEventName,
        })
        if (!endTurnSource && !isBareMode()) {
          blockingErrors.push(contextMessage)
        }
        yield contextMessage
        hasOutput = true
        hookAdditionalContexts.push(...result.additionalContexts)
      }
      if (result.blockingError || result.preventContinuation) {
        if (endTurnSource) {
          // densable Br @ 190672336 + Official 2.1.354 (#112): discard Stop /
          // SubagentStop hook block when the turn already ended (StructuredOutput
          // / MCP end-turn) — no model re-invoke; direct SubagentStop users to a
          // PreToolUse hook on StructuredOutput.
          logForDebugging(
            formatEndTurnStopHookDiscardLog({
              endTurnSource,
              isSubagent: Boolean(toolUseContext.agentId),
              detail:
                result.blockingError?.blockingError ??
                result.stopReason ??
                'preventContinuation',
            }),
          )
        } else {
          if (result.blockingError) {
            // Official 2.1.328 (`chunk@305854618.js @134390`): when the active goal
            // is paused, update its iterations/lastReason and skip pushing blockingErrors
            // so a paused goal does not force another model turn.
            const liveGoalForPause = toolUseContext.getAppState().activeGoal
            if (
              liveGoalForPause &&
              (liveGoalForPause as { paused?: boolean }).paused === true &&
              getGoalMutationEpoch() === goalEpoch &&
              isSameActiveGoal(liveGoalForPause, goalAtStop) &&
              isGoalPromptHook(result.hook, liveGoalForPause.condition)
            ) {
              goalPass = 'not_met'
              yield {
                type: 'active_goal',
                value: {
                  ...liveGoalForPause,
                  iterations: liveGoalForPause.iterations + 1,
                  lastReason: result.stopReason,
                },
              }
              continue
            }
            const userMessage = createUserMessage({
              content: getStopHookMessage(result.blockingError),
              isMeta: true, // Hide from UI (shown in summary message instead)
            })
            blockingErrors.push(userMessage)
            yield userMessage
            hasOutput = true
            // densable not_met: Ne then live $e. SubagentStop never matches Stop registry.
            const registered = matchRegisteredStopHook(
              toolUseContext.getAppState(),
              getSessionId(),
              result.hook,
            )
            const liveGoal = toolUseContext.getAppState().activeGoal
            if (
              registered &&
              liveGoal &&
              getGoalMutationEpoch() === goalEpoch &&
              isSameActiveGoal(liveGoal, goalAtStop) &&
              isGoalPromptHook(result.hook, liveGoal.condition)
            ) {
              goalPass = 'not_met'
              const nextGoal = {
                ...liveGoal,
                iterations: liveGoal.iterations + 1,
                lastReason: result.stopReason,
              }
              yield { type: 'active_goal', value: nextGoal }
              yield createAttachmentMessage({
                type: 'goal_status',
                met: false,
                condition: liveGoal.condition,
                reason: result.stopReason,
              })
            } else {
              hookErrors.push(result.blockingError.blockingError)
            }
          }
          // Check if hook wants to prevent continuation
          if (result.preventContinuation) {
            preventedContinuation = true
            stopReason = result.stopReason || 'Stop hook prevented continuation'
            // Create attachment to track the stopped continuation (for structured data)
            yield createAttachmentMessage({
              type: 'hook_stopped_continuation',
              message: stopReason,
              hookName: 'Stop',
              toolUseID: stopHookToolUseID,
              hookEvent: 'Stop',
            })
          }
        }
      }

      // Check if we were aborted during hook execution
      if (toolUseContext.abortController.signal.aborted) {
        logEvent('tengu_pre_stop_hooks_cancelled', {
          queryChainId: toolUseContext.queryTracking
            ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,

          queryDepth: toolUseContext.queryTracking?.depth,
        })
        // densable m0e/Cxg — suppress spurious interrupt markers (2.1.218 #12)
        if (
          !shouldSuppressInterruptionMessage(
            toolUseContext.abortController.signal.reason,
          )
        ) {
          yield createUserInterruptionMessage({
            toolUse: false,
            interruptedByShutdown: isShutdownAbortReason(
              toolUseContext.abortController.signal.reason,
            )
              ? true
              : undefined,
          })
        }
        return { blockingErrors: [], preventContinuation: true, aborted: true }
      }
    }

    // Create summary system message if hooks ran
    if (hookCount > 0) {
      const summaryMessage = createStopHookSummaryMessage(
        hookCount,
        hookInfos,
        hookErrors,
        preventedContinuation,
        stopReason,
        hasOutput,
        'suggestion',
        stopHookToolUseID,
        undefined,
        undefined,
        hookAdditionalContexts.length > 0 ? hookAdditionalContexts : undefined,
      )
      if (failedToRunErrorIndices.length > 0) {
        ;(
          summaryMessage as typeof summaryMessage & {
            hookErrorFailedIndices?: number[]
          }
        ).hookErrorFailedIndices = failedToRunErrorIndices
      }
      yield summaryMessage

      // Official 2.1.327 (#432, #433) + 2.1.328 (`chunk@305854618.js @135840`):
      // Distinguish failed-to-run Stop hooks from hooks that ran and reported a
      // problem, notify on SubagentStop failures, and suppress the error toast
      // on stop-hook retry turns (`stopHookActive === true`).
      if (hookErrors.length > 0 && !stopHookActive) {
        const expandShortcut = getShortcutDisplay(
          'app:toggleTranscript',
          'Global',
          'ctrl+o',
        )
        const anyFailedToRun = failedToRunErrorIndices.length > 0
        const { headline } = classifyStopHookErrorHeadline({
          failedToRun: anyFailedToRun,
        })
        const hookLabel = toolUseContext.agentId ? 'SubagentStop' : 'Stop'
        const prefix =
          hookLabel === 'SubagentStop'
            ? anyFailedToRun
              ? 'SubagentStop hook failed'
              : 'SubagentStop hook reported a problem'
            : headline
        toolUseContext.addNotification?.({
          key: toolUseContext.agentId
            ? `subagent-stop-hook-error-${toolUseContext.agentId}`
            : 'stop-hook-error',
          text: `${prefix} \u00b7 ${expandShortcut} to see`,
          priority: 'immediate',
        })
      }
    }

    if (preventedContinuation) {
      // densable Aa: yield*Ot before preventContinuation so session-function
      // Stop (turn_end_reactions) still runs when command Stop already blocked.
      yield* runTurnEndReactions(
        stopHookContext.messages,
        toolUseContext,
        stopHookActive,
      )
      return { blockingErrors: [], preventContinuation: true, goalPass }
    }

    // Collect blocking errors from stop hooks
    if (blockingErrors.length > 0) {
      return { blockingErrors, preventContinuation: false, goalPass }
    }

    // After Stop hooks pass, run TeammateIdle and TaskCompleted hooks if this is a teammate
    // Official @298812800: `if (eo !== void 0 && h.agentId === eo.agentId)` — skip subagents/forks spawned by a teammate.
    if (
      isTeammate() &&
      (!toolUseContext.agentId || toolUseContext.agentId === getAgentId())
    ) {
      const teammateName = getAgentName() ?? ''
      const teamName = getTeamName() ?? ''
      teammateBlockingErrors = []
      teammatePreventedContinuation = false
      let teammateStopReason: string | undefined
      // Each hook executor generates its own toolUseID — capture from progress
      // messages (same pattern as stopHookToolUseID at L142), not the Stop ID.
      let teammateHookToolUseID = ''

      // Run TaskCompleted hooks for any in-progress tasks owned by this teammate
      const taskListId = getTaskListId()
      const tasks = await listTasks(taskListId)
      const inProgressTasks = tasks.filter(
        t => t.status === 'in_progress' && t.owner === teammateName,
      )

      for (const task of inProgressTasks) {
        const taskCompletedGenerator = executeTaskCompletedHooks(
          task.id,
          task.subject,
          task.description,
          teammateName,
          teamName,
          permissionMode,
          toolUseContext.abortController.signal,
          undefined,
          toolUseContext,
        )

        for await (const result of taskCompletedGenerator) {
          if (result.message) {
            if (
              result.message.type === 'progress' &&
              result.message.toolUseID
            ) {
              teammateHookToolUseID = result.message.toolUseID as string
            }
            yield result.message
          }
          if (result.blockingError) {
            const userMessage = createUserMessage({
              content: getTaskCompletedHookMessage(result.blockingError),
              isMeta: true,
            })
            teammateBlockingErrors.push(userMessage)
            yield userMessage
          }
          // Match Stop hook behavior: allow preventContinuation/stopReason
          if (result.preventContinuation) {
            teammatePreventedContinuation = true
            teammateStopReason =
              result.stopReason || 'TaskCompleted hook prevented continuation'
            yield createAttachmentMessage({
              type: 'hook_stopped_continuation',
              message: teammateStopReason,
              hookName: 'TaskCompleted',
              toolUseID: teammateHookToolUseID,
              hookEvent: 'TaskCompleted',
            })
          }
          if (toolUseContext.abortController.signal.aborted) {
            return {
              blockingErrors: [],
              preventContinuation: true,
              aborted: true,
            }
          }
        }
      }

      // Run TeammateIdle hooks
      // Official 2.1.328 (`chunk@305854618.js @137201`): pass `toolUseContext`
      // so TeammateIdle hooks receive agentId/agentType and session hooks.
      const teammateIdleGenerator = executeTeammateIdleHooks(
        teammateName,
        teamName,
        permissionMode,
        toolUseContext.abortController.signal,
        undefined,
        toolUseContext,
      )

      for await (const result of teammateIdleGenerator) {
        if (result.message) {
          if (result.message.type === 'progress' && result.message.toolUseID) {
            teammateHookToolUseID = result.message.toolUseID as string
          }
          yield result.message
        }
        if (result.blockingError) {
          const userMessage = createUserMessage({
            content: getTeammateIdleHookMessage(result.blockingError),
            isMeta: true,
          })
          teammateBlockingErrors.push(userMessage)
          yield userMessage
        }
        // Match Stop hook behavior: allow preventContinuation/stopReason
        if (result.preventContinuation) {
          teammatePreventedContinuation = true
          teammateStopReason =
            result.stopReason || 'TeammateIdle hook prevented continuation'
          yield createAttachmentMessage({
            type: 'hook_stopped_continuation',
            message: teammateStopReason,
            hookName: 'TeammateIdle',
            toolUseID: teammateHookToolUseID,
            hookEvent: 'TeammateIdle',
          })
        }
        if (toolUseContext.abortController.signal.aborted) {
          return {
            blockingErrors: [],
            preventContinuation: true,
            aborted: true,
          }
        }
      }

      if (teammatePreventedContinuation) {
        yield* runTurnEndReactions(
          stopHookContext.messages,
          toolUseContext,
          stopHookActive,
        )
        return { blockingErrors: [], preventContinuation: true }
      }

      if (teammateBlockingErrors.length > 0) {
        return {
          blockingErrors: teammateBlockingErrors,
          preventContinuation: false,
        }
      }
    }

    // densable Aa: if(!b()) yield*Ot — session-function Stop is a reaction
    // pass (blocks discarded). Command Stop already ran above.
    if (!endTurnSource) {
      yield* runTurnEndReactions(
        stopHookContext.messages,
        toolUseContext,
        stopHookActive,
      )
    }
    return { blockingErrors: [], preventContinuation: false, goalPass }
  } catch (error) {
    const collectedBlockingErrors = [
      ...blockingErrors,
      ...teammateBlockingErrors,
    ]
    const alreadyStopped =
      preventedContinuation || teammatePreventedContinuation
    // User Esc / abortController.abort: empty blocking, aborted so query
    // records cancelled not stop_hook_prevented / failed.
    if (
      isAbortError(error) &&
      (toolUseContext.abortController.signal.aborted ||
        error instanceof ControlStreamClosedError)
    ) {
      logForDebugging('Stop hook cancelled (abort or stream teardown)')
      if (toolUseContext.abortController.signal.aborted) {
        return { blockingErrors: [], preventContinuation: true, aborted: true }
      }
      // densable Aa: ControlStreamClosed without abort keeps H / yt||B.
      if (
        alreadyStopped ||
        (collectedBlockingErrors.length === 0 && !endTurnSource)
      ) {
        yield* runTurnEndReactions(
          stopHookContext.messages,
          toolUseContext,
          stopHookActive,
        )
      }
      return {
        blockingErrors: collectedBlockingErrors,
        preventContinuation: alreadyStopped,
      }
    }
    const durationMs = Date.now() - hookStartTime
    logEvent('tengu_stop_hook_error', {
      duration: durationMs,

      queryChainId: toolUseContext.queryTracking
        ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      queryDepth: toolUseContext.queryTracking?.depth,
    })
    // Yield a system message that is not visible to the model for the user
    // to debug their hook.
    yield createSystemMessage(
      `Stop hook failed: ${errorMessage(error)}`,
      'warning',
    )
    if (collectedBlockingErrors.length === 0 && !endTurnSource) {
      yield* runTurnEndReactions(
        stopHookContext.messages,
        toolUseContext,
        stopHookActive,
      )
    }
    // densable V on throw is enforce-only. Keep preventContinuation when
    // a prior Stop already blocked so query does not complete or retry.
    return {
      blockingErrors: alreadyStopped ? [] : briefEnforceBlocking,
      preventContinuation: alreadyStopped,
      goalPass,
    }
  } finally {
    // densable: finally{if(y) sessionHooksRegistry.add(Vt(),"Stop","",y)}
    // DMv defer tip-removes Stop; must re-arm so later turns re-evaluate.
    // Official 2.1.326 #54: skip re-arming if the goal was cleared or replaced while Stop ran.
    const deferredGoalStillLive =
      deferredGoalSnapshot !== undefined &&
      getGoalMutationEpoch() === goalEpoch &&
      isSameActiveGoal(
        toolUseContext.getAppState().activeGoal,
        deferredGoalSnapshot,
      )
    if (removedGoalStopHook !== undefined && deferredGoalStillLive) {
      try {
        const { addSessionHook } = await import(
          '../utils/hooks/sessionHooks.js'
        )
        const sessionId =
          toolUseContext.agentId ??
          (await import('../bootstrap/state.js')).getSessionId()
        addSessionHook(
          toolUseContext.setAppState,
          sessionId,
          'Stop',
          '',
          removedGoalStopHook,
        )
      } catch (err) {
        logForDebugging(
          `[goal] Stop hook restore failed: ${errorMessage(err)}`,
          { level: 'error' },
        )
      }
    }
    // densable Bqn: interactive + planned nextGoal only (not after clear).
    if (
      goalToArm !== undefined &&
      deferredGoalStillLive &&
      !toolUseContext.options.isNonInteractiveSession
    ) {
      try {
        const { armGoalIdleCheckin } = await import(
          '../services/goal/goalIdleCheckin.js'
        )
        armGoalIdleCheckin({
          goal: goalToArm,
          now: Date.now(),
          getAppState: toolUseContext.getAppState,
          setAppState: toolUseContext.setAppState,
        })
      } catch (err) {
        logForDebugging(`[goal] check-in arm failed: ${errorMessage(err)}`, {
          level: 'error',
        })
      }
    }
  }
}

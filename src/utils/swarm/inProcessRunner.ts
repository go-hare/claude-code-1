/**
 * In-process teammate runner
 *
 * Wraps runAgent() for in-process teammates, providing:
 * - AsyncLocalStorage-based context isolation via runWithTeammateContext()
 * - Progress tracking and AppState updates
 * - Idle notification to leader when complete
 * - Plan mode approval flow support
 * - Cleanup on completion or abort
 */

import { randomUUID } from 'crypto'
import { feature } from 'bun:bundle'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { getSystemPrompt } from '../../constants/prompts.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import {
  processMailboxPermissionResponse,
  registerPermissionCallback,
  unregisterPermissionCallback,
} from '../../hooks/useSwarmPermissionPoller.js'
import {
  filterBridgeAlwaysAllowUpdates,
  shouldSuppressAlwaysAllowRule,
} from '../../bridge/bridgePermissionCallbacks.js'
import { redactSecrets } from '../../services/teamMemorySync/secretScanner.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { getAutoCompactThreshold } from '../../services/compact/autoCompact.js'
import {
  buildPostCompactMessages,
  compactConversation,
  ERROR_MESSAGE_USER_ABORT,
} from '../../services/compact/compact.js'
import { resetMicrocompactState } from '../../services/compact/microCompact.js'
import type { AppState } from '../../state/AppState.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import {
  appendTeammateMessage,
  findTeammateTaskByAgentId,
} from '../../tasks/InProcessTeammateTask/InProcessTeammateTask.js'
import type {
  InProcessTeammateTaskState,
  TeammateIdentity,
} from '../../tasks/InProcessTeammateTask/types.js'
import {
  appendCappedMessage,
  appendTeammateTranscriptMessage,
} from '../../tasks/InProcessTeammateTask/types.js'
import {
  EMPTY_TASK_TRANSCRIPT,
  setTaskTranscriptTurnStart,
} from '../taskRegistry.js'
import {
  createActivityDescriptionResolver,
  createProgressTracker,
  getProgressUpdate,
  rebuildProgressFromMessages,
  registerAgentPermissionWait,
  scheduleDeferredAgentProgressRebuild,
  updateAgentProgress,
} from '../../tasks/LocalAgentTask/LocalAgentTask.js'
import { bytesPerTokenForModel } from '../analyzeContext.js'
import { getSessionId } from '../../bootstrap/state.js'
import { getAgentModel } from '../model/agent.js'
import type { CustomAgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import {
  isRunAgentSpinnerMode,
  runAgent,
} from 'src/tools/AgentTool/runAgent.js'
import { awaitClassifierAutoApproval } from 'src/tools/BashTool/bashPermissions.js'
import type { AgentToolResult } from 'src/tools/AgentTool/agentToolUtils.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { SEND_MESSAGE_TOOL_NAME } from 'src/tools/SendMessageTool/constants.js'
import { TASK_CREATE_TOOL_NAME } from 'src/tools/TaskCreateTool/constants.js'
import { TASK_GET_TOOL_NAME } from 'src/tools/TaskGetTool/constants.js'
import { TASK_LIST_TOOL_NAME } from 'src/tools/TaskListTool/constants.js'
import { TASK_UPDATE_TOOL_NAME } from 'src/tools/TaskUpdateTool/constants.js'
import type { ContentItem, Message } from '../../types/message.js'
import { asAgentId } from '../../types/ids.js'
import type { PermissionDecision } from '../../types/permissions.js'
import {
  createAssistantAPIErrorMessage,
  createUserMessage,
} from '../../utils/messages.js'
import { evictTaskOutput } from '../../utils/task/diskOutput.js'
import { evictTerminalTask } from '../../utils/task/framework.js'
import { monotonicNowMs } from '../sleep.js'
import {
  tokenCountWithEstimation,
  getTokenCountFromUsage,
} from '../../utils/tokens.js'
import { createAbortController } from '../abortController.js'
import { formatAgentId } from '../agentId.js'
import type { EffortValue } from '../effort.js'
import { isEnvTruthy } from '../envUtils.js'
import { type AgentContext, runWithAgentContext } from '../agentContext.js'
import {
  markAutonomyRunCompleted,
  markAutonomyRunFailed,
  markAutonomyRunRunning,
} from '../autonomyRuns.js'
import { count } from '../array.js'
import { logForDebugging } from '../debug.js'
import { cloneFileStateCache } from '../fileStateCache.js'
import {
  SUBAGENT_REJECT_MESSAGE,
  SUBAGENT_REJECT_MESSAGE_WITH_REASON_PREFIX,
} from '../messages.js'
import type { ModelAlias } from '../model/aliases.js'
import {
  applyPermissionUpdates,
  persistPermissionUpdates,
} from '../permissions/PermissionUpdate.js'
import type { PermissionUpdate } from '../permissions/PermissionUpdateSchema.js'
import type { PermissionDecisionReason } from '../permissions/PermissionResult.js'
import {
  hasPermissionsToUseTool,
  stripWholeToolGrantsForAsk,
} from '../permissions/permissions.js'
import { restoreDangerousPermissions } from '../permissions/permissionSetup.js'
import { emitTaskTerminatedSdk } from '../sdkEventQueue.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import { jsonStringify } from '../slowOperations.js'
import { asSystemPrompt } from '../systemPromptType.js'
import {
  claimTask,
  getTaskListId,
  listTasks,
  type Task,
  updateTask,
} from '../tasks.js'
import type { TeammateContext } from '../teammateContext.js'
import { runWithTeammateContext } from '../teammateContext.js'
import {
  formatPlanApprovalForModel,
  resolvePlanApprovalForInProcessTeammate,
} from '../inProcessTeammateHelpers.js'
import {
  createIdleNotification,
  extractIdleNotificationResult,
  formatTeammateMessage,
  getActiveLeadVerifyKey,
  getLastPeerDmSummary,
  isShutdownRequest,
  isStructuredProtocolMessage,
  isVerifiedModeSetRequest,
  isVerifiedPermissionResponse,
  isVerifiedPlanApprovalResponse,
  isVerifiedShutdownRequest,
  MAILBOX_MARK_RETRY_LIMIT,
  mailboxMessageIdentityKey,
  markMessageAsReadByIdentity,
  markMessagesAsRead,
  readMailbox,
  writeToMailbox,
} from '../teammateMailbox.js'
import { permissionModeFromString } from '../permissions/PermissionMode.js'
import { sanitizeInheritedPermissionMode } from '../permissions/permissionSetup.js'
import { unregisterAgent as unregisterPerfettoAgent } from '../telemetry/perfettoTracing.js'
import { createContentReplacementState } from '../toolResultStorage.js'
import { TEAM_LEAD_NAME } from './constants.js'
import {
  getLeaderSetToolPermissionContext,
  getLeaderToolUseConfirmQueue,
  pushLeaderToolUseConfirm,
  removeLeaderToolUseConfirm,
} from './leaderPermissionBridge.js'
import {
  createPermissionRequest,
  sendPermissionRequestViaMailbox,
} from './permissionSync.js'
import { setMemberActive, setMemberMode } from './teamHelpers.js'
import { TEAMMATE_SYSTEM_PROMPT_ADDENDUM } from './teammatePromptAddendum.js'

type SetAppStateFn = (updater: (prev: AppState) => AppState) => void

const PERMISSION_POLL_INTERVAL_MS = 500

const teammateWakeCallbacksHostSlot = new HostSlot<
  Map<string, Set<() => void>>
>(() => new Map())

function getTeammateWakeCallbacks(): Map<string, Set<() => void>> {
  return teammateWakeCallbacksHostSlot.of(getBootstrapSessionHost())
}

/**
 * Official 2.1.331 `nni` — wake an idle in-process teammate immediately after
 * writing a new mailbox message or shutdown request instead of waiting for the
 * next 500ms poll tick. Supports both live `inProcessRunner` sleep waiters and
 * task-level `retryWake.emit()` hooks.
 */
export function wakeIdleTeammate(
  tasks: AppState['tasks'] | undefined,
  recipientName: string,
  teamName: string | undefined,
): boolean {
  if (!teamName) return false
  const agentId = formatAgentId(recipientName, teamName)
  let woken = false

  if (tasks) {
    const task = findTeammateTaskByAgentId(agentId, tasks)
    if (task?.status === 'running' && 'retryWake' in task) {
      const retryWake = (task as { retryWake?: { emit?: () => void } })
        .retryWake
      if (typeof retryWake?.emit === 'function') {
        retryWake.emit()
        woken = true
      }
    }
  }

  const callbacks = getTeammateWakeCallbacks().get(agentId)
  if (callbacks && callbacks.size > 0) {
    for (const wake of [...callbacks]) {
      wake()
    }
    woken = true
  }
  return woken
}

function sleepOrWake(
  ms: number,
  agentId: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  const wakeCallbacks = getTeammateWakeCallbacks()
  return new Promise<void>(resolve => {
    let settled = false
    const cleanup = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', cleanup)
      const set = wakeCallbacks.get(agentId)
      if (set) {
        set.delete(cleanup)
        if (set.size === 0) {
          wakeCallbacks.delete(agentId)
        }
      }
      resolve()
    }
    let set = wakeCallbacks.get(agentId)
    if (!set) {
      set = new Set()
      wakeCallbacks.set(agentId, set)
    }
    set.add(cleanup)
    signal.addEventListener('abort', cleanup, { once: true })
    const timer = setTimeout(cleanup, ms)
  })
}

export function _sleepOrWakeForTesting(
  ms: number,
  agentId: string,
  signal: AbortSignal,
): Promise<void> {
  return sleepOrWake(ms, agentId, signal)
}

/**
 * Official 2.1.327 (#423): compute an in-process teammate's own resolved model,
 * compaction threshold, and model-rate-adjusted token estimate so teammates
 * running on a different model from the team lead compact at their own limit
 * and on their own model, at that model's bytes-per-token rate.
 */
export function resolveTeammateCompactionParams(
  messages: readonly Message[],
  options: {
    agentModel?: string
    requestedModel?: string
    leadModel: string
    permissionMode?: AppState['toolPermissionContext']['mode']
  },
): {
  model: string
  bytesPerToken: number
  estimatedTokens: number
  threshold: number
} {
  const model = getAgentModel(
    options.agentModel,
    options.leadModel,
    options.requestedModel,
    options.permissionMode,
  )
  const bytesPerToken = bytesPerTokenForModel(model)
  // tokenCountWithEstimation preserves exact API-reported usage unscaled and
  // scales only the unmeasured tail estimate proportionally to bytesPerToken.
  const estimatedTokens = tokenCountWithEstimation(messages, bytesPerToken)
  const threshold = getAutoCompactThreshold(model)
  return { model, bytesPerToken, estimatedTokens, threshold }
}

/**
 * Creates a canUseTool function for in-process teammates that properly resolves
 * 'ask' permissions via the UI rather than treating them as denials.
 *
 * Always uses the leader's ToolUseConfirm dialog with a worker badge when
 * the bridge is available, giving teammates the same tool-specific UI
 * (BashPermissionRequest, FileEditToolDiff, etc.) as the leader's own tools.
 *
 * Falls back to the mailbox system when the bridge is unavailable:
 * sends a permission request to the leader's inbox, waits for the response
 * in the teammate's own mailbox.
 */
/**
 * Official 2.1.336 #130 (`chunk-bd03k70m.js@387102`, `chunk-35ayxpvf.js`):
 * Tag an in-process teammate's permission request with `agent_id` so Remote
 * Control can route `can_use_tool` prompts and `control_response` answers back
 * to the teammate without clearing main-thread turn state.
 */
export function buildTeammateRemoteControlPermissionRequest(
  identity: Pick<TeammateIdentity, 'agentId' | 'agentName' | 'teamName'>,
  toolName: string,
  input: Record<string, unknown>,
  toolUseID: string,
): {
  subtype: 'can_use_tool'
  tool_name: string
  input: Record<string, unknown>
  tool_use_id: string
  agent_id: string
  teammate_name: string
  team_name: string
} {
  return {
    subtype: 'can_use_tool',
    tool_name: toolName,
    input,
    tool_use_id: toolUseID,
    agent_id: identity.agentId,
    teammate_name: identity.agentName,
    team_name: identity.teamName,
  }
}

export function createInProcessCanUseTool(
  identity: TeammateIdentity,
  abortController: AbortController,
  onPermissionWaitMs?: (waitMs: number) => void,
  lifecycleSignal?: AbortSignal,
): CanUseToolFn {
  return async (
    tool,
    input,
    toolUseContext,
    assistantMessage,
    toolUseID,
    forceDecision,
  ) => {
    const result =
      forceDecision ??
      (await hasPermissionsToUseTool(
        tool,
        input,
        toolUseContext,
        assistantMessage,
        toolUseID,
      ))

    // Pass through allow/deny decisions directly
    if (result.behavior !== 'ask') {
      return result
    }

    // For bash commands, try classifier auto-approval before showing leader dialog.
    // Agents await the classifier result (rather than racing it against user
    // interaction like the main agent).
    if (
      feature('BASH_CLASSIFIER') &&
      tool.name === BASH_TOOL_NAME &&
      result.pendingClassifierCheck
    ) {
      const classifierDecision = await awaitClassifierAutoApproval(
        result.pendingClassifierCheck,
        abortController.signal,
        toolUseContext.options.isNonInteractiveSession,
      )
      if (classifierDecision) {
        return {
          behavior: 'allow',
          updatedInput: input as Record<string, unknown>,
          decisionReason: classifierDecision,
        }
      }
    }

    // Check if aborted before showing UI (either work abort or teammate lifecycle stop, #159)
    if (abortController.signal.aborted || lifecycleSignal?.aborted) {
      return { behavior: 'ask', message: SUBAGENT_REJECT_MESSAGE }
    }

    const appState = toolUseContext.getAppState()

    const description = await (tool as Tool).description(input as never, {
      isNonInteractiveSession: toolUseContext.options.isNonInteractiveSession,
      toolPermissionContext: appState.toolPermissionContext,
      tools: toolUseContext.options.tools,
    })

    if (abortController.signal.aborted || lifecycleSignal?.aborted) {
      return { behavior: 'ask', message: SUBAGENT_REJECT_MESSAGE }
    }

    const setToolUseConfirmQueue = getLeaderToolUseConfirmQueue()
    const bridgeCallbacks = appState.replBridgePermissionCallbacks

    // Standard path: use ToolUseConfirm dialog with worker badge, racing
    // alongside Remote Control bridge permission forwarding (#130) when connected.
    if (setToolUseConfirmQueue || bridgeCallbacks) {
      return new Promise<PermissionDecision>(resolve => {
        let decisionMade = false
        const permissionStartMs = monotonicNowMs()
        const bridgeRequestId = bridgeCallbacks ? randomUUID() : undefined
        let bridgeUnsubscribe: (() => void) | undefined

        // Official 2.1.327 (#426): register permission wait so >= 30s prompts surface
        // an agent_ask_notice instead of reporting the agent as merely running.
        const clearPermissionWait = registerAgentPermissionWait(
          getSessionId(),
          toolUseID,
          identity.agentId,
          { name: (tool as Tool).name, isMcp: (tool as Tool).isMcp },
          permissionStartMs,
        )

        // Report permission wait time to the caller so it can be
        // subtracted from the displayed elapsed time.
        const reportPermissionWait = () => {
          clearPermissionWait()
          onPermissionWaitMs?.(
            Math.max(0, monotonicNowMs() - permissionStartMs),
          )
        }

        const applyLeaderPermissionUpdates = (
          permissionUpdates: PermissionUpdate[],
        ) => {
          persistPermissionUpdates(permissionUpdates)
          // densable m4n override path: s(Bie(Ina(un(r)), d)) with preserveMode
          if (permissionUpdates.length > 0) {
            const setToolPermissionContext = getLeaderSetToolPermissionContext()
            if (setToolPermissionContext) {
              const currentAppState = toolUseContext.getAppState()
              const updatedContext = applyPermissionUpdates(
                restoreDangerousPermissions(
                  currentAppState.toolPermissionContext,
                ),
                permissionUpdates,
              )
              // Preserve the leader's mode to prevent workers'
              // transformed 'acceptEdits' context from leaking back
              // to the coordinator
              setToolPermissionContext(updatedContext, {
                preserveMode: true,
              })
            }
          }
        }

        const cleanupWaiters = (
          bridgeCleanup:
            | { kind: 'responded' }
            | { kind: 'cancel' }
            | {
                kind: 'send_and_cancel'
                response:
                  | {
                      behavior: 'allow'
                      updatedInput?: Record<string, unknown>
                      updatedPermissions?: PermissionUpdate[]
                    }
                  | { behavior: 'deny'; message: string }
              },
        ) => {
          abortController.signal.removeEventListener('abort', onAbortListener)
          lifecycleSignal?.removeEventListener('abort', onLifecycleAbort)
          bridgeUnsubscribe?.()
          bridgeUnsubscribe = undefined
          if (bridgeCallbacks && bridgeRequestId) {
            if (bridgeCleanup.kind === 'send_and_cancel') {
              bridgeCallbacks.sendResponse(
                bridgeRequestId,
                bridgeCleanup.response,
              )
              bridgeCallbacks.cancelRequest(bridgeRequestId)
            } else if (bridgeCleanup.kind === 'cancel') {
              bridgeCallbacks.cancelRequest(bridgeRequestId)
            }
          }
          reportPermissionWait()
        }

        const onAbortListener = () => {
          if (decisionMade) return
          decisionMade = true
          cleanupWaiters({ kind: 'cancel' })
          if (setToolUseConfirmQueue) {
            removeLeaderToolUseConfirm(toolUseID)
          }
          resolve({ behavior: 'ask', message: SUBAGENT_REJECT_MESSAGE })
        }
        // Official 2.1.336 #159 (`chunk-35ayxpvf.js@3275`): stopping the
        // teammate immediately aborts workController & dismisses the leader prompt.
        const onLifecycleAbort = () => {
          abortController.abort()
          onAbortListener()
        }

        abortController.signal.addEventListener('abort', onAbortListener, {
          once: true,
        })
        lifecycleSignal?.addEventListener('abort', onLifecycleAbort, {
          once: true,
        })

        const hasNonClassifierApprovableSafetyCheck = (
          reason: PermissionDecisionReason | undefined,
        ): boolean => {
          if (!reason) return false
          if (reason.type === 'safetyCheck') {
            return reason.classifierApprovable === false
          }
          if (reason.type === 'subcommandResults') {
            for (const sub of reason.reasons.values()) {
              if (
                'decisionReason' in sub &&
                hasNonClassifierApprovableSafetyCheck(sub.decisionReason)
              ) {
                return true
              }
            }
          }
          return false
        }

        // Official 2.1.336 #130 (`chunk-35ayxpvf.js@4651`): forward teammate
        // permission prompt to Remote Control with `agent_id` alongside local UI.
        if (bridgeCallbacks && bridgeRequestId) {
          const remoteReq = buildTeammateRemoteControlPermissionRequest(
            identity,
            (tool as Tool).name,
            input as Record<string, unknown>,
            toolUseID,
          )
          const suppressAlwaysAllowOnSend = shouldSuppressAlwaysAllowRule(
            toolUseContext,
            (tool as Tool).suppressesAlwaysAllowRule?.(input) === true ||
              result.suppressAlwaysAllowRule === true,
          )
          bridgeCallbacks.sendRequest(
            bridgeRequestId,
            remoteReq.tool_name,
            remoteReq.input,
            remoteReq.tool_use_id,
            redactSecrets(description),
            result.suggestions,
            result.blockedPath,
            suppressAlwaysAllowOnSend || undefined,
            undefined,
            remoteReq.agent_id,
          )
          bridgeUnsubscribe = bridgeCallbacks.onResponse(
            bridgeRequestId,
            response => {
              if (
                response.toolName !== undefined &&
                response.toolName !== remoteReq.tool_name
              ) {
                return
              }
              if (decisionMade) return
              decisionMade = true
              cleanupWaiters({ kind: 'responded' })
              if (setToolUseConfirmQueue) {
                removeLeaderToolUseConfirm(toolUseID)
              }
              if (response.behavior === 'allow') {
                const finalInput =
                  response.updatedInput &&
                  Object.keys(response.updatedInput).length > 0
                    ? response.updatedInput
                    : input
                if (response.updatedPermissions?.length) {
                  const shouldStrip = shouldSuppressAlwaysAllowRule(
                    toolUseContext,
                    (tool as Tool).suppressesAlwaysAllowRule?.(finalInput) ===
                      true || result.suppressAlwaysAllowRule === true,
                  )
                  const filtered = filterBridgeAlwaysAllowUpdates(
                    response.updatedPermissions,
                    {
                      suppressAlwaysAllowRule: shouldStrip,
                      hasNonClassifierApprovableSafetyCheck:
                        hasNonClassifierApprovableSafetyCheck(
                          result.decisionReason,
                        ),
                      allowedSuggestions: result.suggestions,
                    },
                  )
                  const withoutWholeTool = shouldStrip
                    ? stripWholeToolGrantsForAsk(
                        filtered,
                        tool as Tool,
                        toolUseContext.getAppState().toolPermissionContext,
                      )
                    : filtered
                  const safeUpdates = withoutWholeTool.filter(
                    u => u.type !== 'setMode',
                  )
                  if (safeUpdates.length > 0) {
                    applyLeaderPermissionUpdates(safeUpdates)
                  }
                }
                resolve({
                  behavior: 'allow',
                  updatedInput: finalInput,
                  userModified: false,
                })
              } else {
                const message = response.message
                  ? `${SUBAGENT_REJECT_MESSAGE_WITH_REASON_PREFIX}${response.message}`
                  : SUBAGENT_REJECT_MESSAGE
                resolve({ behavior: 'ask', message })
              }
            },
            remoteReq.tool_name,
            remoteReq.agent_id,
          )
        }

        if (setToolUseConfirmQueue) {
          // densable NMs: leader bridge mirrors DialogStore (not tip overlay)
          pushLeaderToolUseConfirm({
            assistantMessage,
            tool: tool as Tool,
            description,
            input,
            toolUseContext: {
              ...toolUseContext,
              agentId: asAgentId(identity.agentId),
            },
            toolUseID,
            permissionResult: result,
            permissionPromptStartTimeMs: Date.now(),
            workerBadge: identity.color
              ? { name: identity.agentName, color: identity.color }
              : undefined,
            onUserInteraction() {
              // No-op for teammates (no classifier auto-approval)
            },
            onAbort() {
              if (decisionMade) return
              decisionMade = true
              cleanupWaiters({
                kind: 'send_and_cancel',
                response: { behavior: 'deny', message: 'User aborted' },
              })
              removeLeaderToolUseConfirm(toolUseID)
              resolve({ behavior: 'ask', message: SUBAGENT_REJECT_MESSAGE })
            },
            async onAllow(
              updatedInput: Record<string, unknown>,
              permissionUpdates: PermissionUpdate[],
              feedback?: string,
              contentBlocks?: ContentBlockParam[],
            ) {
              if (decisionMade) return
              decisionMade = true
              cleanupWaiters({
                kind: 'send_and_cancel',
                response: {
                  behavior: 'allow',
                  updatedInput,
                  updatedPermissions: permissionUpdates,
                },
              })
              removeLeaderToolUseConfirm(toolUseID)
              applyLeaderPermissionUpdates(permissionUpdates)
              const trimmedFeedback = feedback?.trim()
              resolve({
                behavior: 'allow',
                updatedInput,
                userModified: false,
                acceptFeedback: trimmedFeedback || undefined,
                ...(contentBlocks &&
                  contentBlocks.length > 0 && { contentBlocks }),
              })
            },
            onReject(feedback?: string, contentBlocks?: ContentBlockParam[]) {
              if (decisionMade) return
              decisionMade = true
              const message = feedback
                ? `${SUBAGENT_REJECT_MESSAGE_WITH_REASON_PREFIX}${feedback}`
                : SUBAGENT_REJECT_MESSAGE
              cleanupWaiters({
                kind: 'send_and_cancel',
                response: {
                  behavior: 'deny',
                  message: feedback || 'User rejected',
                },
              })
              removeLeaderToolUseConfirm(toolUseID)
              resolve({ behavior: 'ask', message, contentBlocks })
            },
            async recheckPermission() {
              if (decisionMade) return
              const freshResult = await hasPermissionsToUseTool(
                tool,
                input,
                toolUseContext,
                assistantMessage,
                toolUseID,
              )
              if (freshResult.behavior === 'allow') {
                decisionMade = true
                cleanupWaiters({ kind: 'cancel' })
                removeLeaderToolUseConfirm(toolUseID)
                resolve({
                  ...freshResult,
                  updatedInput: input,
                  userModified: false,
                })
              }
            },
          })
        }
      })
    }

    // Fallback: use mailbox system when leader UI queue is unavailable
    return new Promise<PermissionDecision>(resolve => {
      const request = createPermissionRequest({
        toolName: (tool as Tool).name,
        toolUseId: toolUseID,
        input,
        description,
        permissionSuggestions: result.suggestions,
        workerId: identity.agentId,
        workerName: identity.agentName,
        workerColor: identity.color,
        teamName: identity.teamName,
      })

      let settled = false
      let pollInterval: ReturnType<typeof setInterval> | undefined
      const onAbortListener = () => {
        cleanup()
        if (settled) return
        settled = true
        resolve({ behavior: 'ask', message: SUBAGENT_REJECT_MESSAGE })
      }

      function cleanup() {
        if (pollInterval !== undefined) clearInterval(pollInterval)
        unregisterPermissionCallback(request.id)
        abortController.signal.removeEventListener('abort', onAbortListener)
      }

      // Register callback to be invoked when the leader responds
      registerPermissionCallback({
        requestId: request.id,
        toolUseId: toolUseID,
        onAllow(
          updatedInput: Record<string, unknown> | undefined,
          permissionUpdates: PermissionUpdate[],
          _feedback?: string,
          contentBlocks?: ContentBlockParam[],
        ) {
          cleanup()
          if (settled) return
          settled = true
          persistPermissionUpdates(permissionUpdates)
          const finalInput =
            updatedInput && Object.keys(updatedInput).length > 0
              ? updatedInput
              : input
          resolve({
            behavior: 'allow',
            updatedInput: finalInput,
            userModified: false,
            ...(contentBlocks && contentBlocks.length > 0 && { contentBlocks }),
          })
        },
        onReject(feedback?: string, contentBlocks?: ContentBlockParam[]) {
          cleanup()
          if (settled) return
          settled = true
          const message = feedback
            ? `${SUBAGENT_REJECT_MESSAGE_WITH_REASON_PREFIX}${feedback}`
            : SUBAGENT_REJECT_MESSAGE
          resolve({ behavior: 'ask', message, contentBlocks })
        },
      })

      abortController.signal.addEventListener('abort', onAbortListener, {
        once: true,
      })

      // densable BQo: await mailbox soft-fail before arming poll / hang.
      void (async () => {
        const delivered = await sendPermissionRequestViaMailbox(request)
        if (!delivered) {
          cleanup()
          if (settled) return
          settled = true
          resolve({
            behavior: 'ask',
            message:
              'Failed to deliver permission request to team lead via mailbox',
          })
          return
        }
        if (settled) return
        // Poll teammate's mailbox for the response only after delivery
        pollInterval = setInterval(async () => {
          if (abortController.signal.aborted) {
            cleanup()
            if (settled) return
            settled = true
            resolve({ behavior: 'ask', message: SUBAGENT_REJECT_MESSAGE })
            return
          }

          const allMessages = await readMailbox(
            identity.agentName,
            identity.teamName,
          )
          for (let i = 0; i < allMessages.length; i++) {
            const msg = allMessages[i]
            if (msg && !msg.read) {
              const parsed = isVerifiedPermissionResponse(msg)
              if (parsed && parsed.request_id === request.id) {
                await markMessageAsReadByIdentity(
                  identity.agentName,
                  identity.teamName,
                  msg,
                )
                if (parsed.subtype === 'success') {
                  processMailboxPermissionResponse({
                    requestId: parsed.request_id,
                    decision: 'approved',
                    updatedInput: parsed.response?.updated_input,
                    permissionUpdates: parsed.response?.permission_updates,
                  })
                } else {
                  processMailboxPermissionResponse({
                    requestId: parsed.request_id,
                    decision: 'rejected',
                    feedback: parsed.error,
                  })
                }
                return // Callback already resolves the promise
              }
            }
          }
        }, PERMISSION_POLL_INTERVAL_MS)
      })()
    })
  }
}

/**
 * Formats a message as <teammate-message> XML for injection into the conversation.
 * densable cZt — shared with formatTeammateMessages (Ll attrs + I6e body).
 */
function formatAsTeammateMessage(
  from: string,
  content: string,
  color?: string,
  summary?: string,
): string {
  return formatTeammateMessage({ from, text: content, color, summary })
}

/**
 * Configuration for running an in-process teammate.
 */
export type InProcessRunnerConfig = {
  /** Teammate identity for context */
  identity: TeammateIdentity
  /** Task ID in AppState */
  taskId: string
  /** Initial prompt for the teammate */
  prompt: string
  /** Optional agent definition (for specialized agents) */
  agentDefinition?: CustomAgentDefinition
  /** Teammate context for AsyncLocalStorage */
  teammateContext: TeammateContext
  /** Parent's tool use context */
  toolUseContext: ToolUseContext
  /** Abort controller linked to parent */
  abortController: AbortController
  /** Optional model override for this teammate */
  model?: string
  /** Optional reasoning effort level override for this teammate */
  effort?: EffortValue
  /** Optional system prompt override for this teammate */
  systemPrompt?: string
  /** How to apply the system prompt: 'replace' or 'append' to default */
  systemPromptMode?: 'default' | 'replace' | 'append'
  /** Tool permissions to auto-allow for this teammate */
  allowedTools?: string[]
  /** Whether this teammate can show permission prompts for unlisted tools.
   * When false (default), unlisted tools are auto-denied. */
  allowPermissionPrompts?: boolean
  /** Short description of the task (used as summary for the initial prompt header) */
  description?: string
  /** request_id of the API call that spawned this teammate, for lineage
   *  tracing on tengu_api_* events. */
  invokingRequestId?: string
}

/**
 * Result from running an in-process teammate.
 */
export type InProcessRunnerResult = {
  /** Whether the run completed successfully */
  success: boolean
  /** Error message if failed */
  error?: string
  /** Messages produced by the agent */
  messages: Message[]
}

/**
 * Updates task state in AppState.
 */
function updateTaskState(
  taskId: string,
  updater: (task: InProcessTeammateTaskState) => InProcessTeammateTaskState,
  setAppState: SetAppStateFn,
): void {
  setAppState(prev => {
    const task = prev.tasks[taskId]
    if (!task || task.type !== 'in_process_teammate') {
      return prev
    }
    const updated = updater(task)
    if (updated === task) {
      return prev
    }
    return {
      ...prev,
      tasks: {
        ...prev.tasks,
        [taskId]: updated,
      },
    }
  })
}

/**
 * Sends a message to the leader's file-based mailbox.
 * Uses the same mailbox system as tmux teammates for consistency.
 */
async function sendMessageToLeader(
  from: string,
  text: string,
  color: string | undefined,
  teamName: string,
): Promise<void> {
  // densable dO soft-fail — log when leader notify does not land
  const msgId = await writeToMailbox(
    TEAM_LEAD_NAME,
    {
      from,
      text,
      timestamp: new Date().toISOString(),
      color,
    },
    teamName,
  )
  if (msgId === undefined) {
    logForDebugging(
      `[InProcessRunner] FAILED mailbox write to team-lead from ${from}`,
    )
  }
}

/**
 * Sends idle notification to the leader via file-based mailbox.
 * Uses agentName (not agentId) for consistency with process-based teammates.
 */
async function sendIdleNotification(
  agentName: string,
  agentColor: string | undefined,
  teamName: string,
  options?: {
    idleReason?: 'available' | 'interrupted' | 'failed'
    summary?: string
    result?: string
    completedTaskId?: string
    completedStatus?: 'resolved' | 'blocked' | 'failed'
    failureReason?: string
  },
): Promise<void> {
  const notification = createIdleNotification(agentName, options)

  await sendMessageToLeader(
    agentName,
    jsonStringify(notification),
    agentColor,
    teamName,
  )
}

/**
 * Find an available task from the team's task list.
 * A task is available if it's pending, has no owner, and is not blocked.
 */
function findAvailableTask(tasks: Task[]): Task | undefined {
  const unresolvedTaskIds = new Set(
    tasks.filter(t => t.status !== 'completed').map(t => t.id),
  )

  return tasks.find(task => {
    if (task.status !== 'pending') return false
    if (task.owner) return false
    return task.blockedBy.every(id => !unresolvedTaskIds.has(id))
  })
}

/**
 * Format a task as a prompt for the teammate to work on.
 */
function formatTaskAsPrompt(task: Task): string {
  let prompt = `Complete all open tasks. Start with task #${task.id}: \n\n ${task.subject}`

  if (task.description) {
    prompt += `\n\n${task.description}`
  }

  return prompt
}

/**
 * Try to claim an available task from the team's task list.
 * Returns the formatted prompt if a task was claimed, or undefined if none available.
 */
async function tryClaimNextTask(
  taskListId: string,
  agentName: string,
): Promise<string | undefined> {
  try {
    const tasks = await listTasks(taskListId)
    const availableTask = findAvailableTask(tasks)

    if (!availableTask) {
      return undefined
    }

    const result = await claimTask(taskListId, availableTask.id, agentName)

    if (!result.success) {
      logForDebugging(
        `[inProcessRunner] Failed to claim task #${availableTask.id}: ${result.reason}`,
      )
      return undefined
    }

    // Also set status to in_progress so the UI reflects it immediately
    await updateTask(taskListId, availableTask.id, { status: 'in_progress' })

    logForDebugging(
      `[inProcessRunner] Claimed task #${availableTask.id}: ${availableTask.subject}`,
    )

    return formatTaskAsPrompt(availableTask)
  } catch (err) {
    logForDebugging(`[inProcessRunner] Error checking task list: ${err}`)
    return undefined
  }
}

/**
 * Result of waiting for messages.
 */
type WaitResult =
  | {
      type: 'shutdown_request'
      request: ReturnType<typeof isShutdownRequest>
      originalMessage: string
    }
  | {
      type: 'new_message'
      message: string
      autonomyRunId?: string
      autonomyRootDir?: string
      from: string
      color?: string
      summary?: string
    }
  | {
      type: 'aborted'
    }

const STALE_MARK_RETRY_MS = 10_000

/**
 * Official 2.1.334 (#236): per-teammate poll state tracking consecutive mark-read
 * and read failures so an unreadable or unwritable inbox never causes infinite
 * turn repetition.
 */
export type MailboxPollState = {
  count: number
  reported: boolean
  readFailures: number
  consumedUnmarked: Set<string>
  deliveredUnmarked: Set<string>
  shutdownsHandedOver: Set<string>
  staleMarkDueAt: number
}

export function createMailboxPollState(): MailboxPollState {
  return {
    count: 0,
    reported: false,
    readFailures: 0,
    consumedUnmarked: new Set(),
    deliveredUnmarked: new Set(),
    shutdownsHandedOver: new Set(),
    staleMarkDueAt: 0,
  }
}

export function shouldRetryMailboxPoll(state: MailboxPollState): boolean {
  return (
    state.count > 0 &&
    state.readFailures < MAILBOX_MARK_RETRY_LIMIT &&
    (state.count < MAILBOX_MARK_RETRY_LIMIT || state.readFailures > 0)
  )
}

/**
 * Official 2.1.334 `Se` (#236): single mailbox poll pass with bounded mark-read
 * retry, unmarked-delivery deduplication, and shutdown handover deduplication.
 */
export async function pollTeammateMailboxOnce(
  identity: TeammateIdentity,
  taskId: string,
  setAppState: SetAppStateFn,
  pollState: MailboxPollState,
  deps?: {
    readMailboxFn?: typeof readMailbox
    markSingleFn?: typeof markMessageAsReadByIdentity
    markBatchFn?: typeof markMessagesAsRead
    now?: () => number
  },
): Promise<WaitResult | null> {
  const readFn = deps?.readMailboxFn ?? readMailbox
  const markSingleFn = deps?.markSingleFn ?? markMessageAsReadByIdentity
  const markBatchFn = deps?.markBatchFn ?? markMessagesAsRead
  const now = deps?.now ?? Date.now

  let allMessages: Awaited<ReturnType<typeof readMailbox>>
  try {
    allMessages = await readFn(identity.agentName, identity.teamName)
    pollState.readFailures = 0
  } catch (err) {
    pollState.readFailures++
    logForDebugging(
      `[inProcessRunner] ${identity.agentName} could not read mailbox (${pollState.readFailures} consecutive): ${err}`,
      { level: 'warn' },
    )
    return null
  }

  const unreadKeys = new Set(
    allMessages
      .filter(m => m && !m.read)
      .map(m => mailboxMessageIdentityKey(m)),
  )
  for (const set of [
    pollState.consumedUnmarked,
    pollState.deliveredUnmarked,
    pollState.shutdownsHandedOver,
  ]) {
    for (const key of set) {
      if (!unreadKeys.has(key)) {
        set.delete(key)
      }
    }
  }

  // Scan unread messages for shutdown requests first (highest priority),
  // skipping any shutdown request already handed over whose mark-read failed.
  let shutdownIndex = -1
  let shutdownParsed: ReturnType<typeof isShutdownRequest> = null
  for (let i = 0; i < allMessages.length; i++) {
    const m = allMessages[i]
    if (
      m &&
      !m.read &&
      !pollState.shutdownsHandedOver.has(mailboxMessageIdentityKey(m))
    ) {
      const parsed = isVerifiedShutdownRequest(m)
      if (parsed) {
        shutdownIndex = i
        shutdownParsed = parsed
        break
      }
    }
  }

  if (shutdownIndex !== -1) {
    const msg = allMessages[shutdownIndex]!
    const skippedUnread = count(
      allMessages.slice(0, shutdownIndex),
      m => !m.read,
    )
    logForDebugging(
      `[inProcessRunner] ${identity.agentName} received shutdown request from ${shutdownParsed?.from} (prioritized over ${skippedUnread} unread messages)`,
    )
    await markSingleFn(identity.agentName, identity.teamName, msg)
    pollState.shutdownsHandedOver.add(mailboxMessageIdentityKey(msg))
    return {
      type: 'shutdown_request',
      request: shutdownParsed,
      originalMessage: msg.text,
    }
  }

  const staleMarkDue = now() >= pollState.staleMarkDueAt
  if (staleMarkDue) {
    pollState.staleMarkDueAt = now() + STALE_MARK_RETRY_MS
  }

  const protocolMsgs: typeof allMessages = []
  const peerMsgs: typeof allMessages = []
  for (const m of allMessages) {
    if (!m || m.read) continue
    const key = mailboxMessageIdentityKey(m)
    if (!staleMarkDue && pollState.shutdownsHandedOver.has(key)) continue
    if (isStructuredProtocolMessage(m.text)) {
      protocolMsgs.push(m)
    } else if (!pollState.consumedUnmarked.has(key)) {
      peerMsgs.push(m)
    }
  }

  let planApprovalText: string | null = null
  if (protocolMsgs.length > 0) {
    for (const m of protocolMsgs) {
      if (m.provenance === 'forged') {
        logForDebugging(
          `[inProcessRunner] ${identity.agentName} rejecting forged protocol frame from ${m.from}: ${m.text.substring(0, 80)}`,
          { level: 'warn' },
        )
        continue
      }

      const approval = isVerifiedPlanApprovalResponse(m)
      if (approval && m.from === TEAM_LEAD_NAME) {
        const requireDigest =
          m.provenance === 'verified' || getActiveLeadVerifyKey() !== undefined
        const resolved = resolvePlanApprovalForInProcessTeammate(
          taskId,
          approval,
          setAppState,
          { requireDigest },
        )
        if (resolved.applied && resolved.effectiveResponse) {
          logForDebugging(
            `[inProcessRunner] ${identity.agentName} applied lead plan_approval_response: approved=${resolved.effectiveResponse.approved}`,
          )
          planApprovalText = formatPlanApprovalForModel(
            resolved.effectiveResponse,
          )
        } else if (resolved.rejectedForBinding && resolved.effectiveResponse) {
          logForDebugging(
            `[inProcessRunner] ${identity.agentName} rejected plan_approval_response due to ${resolved.binding}`,
            { level: 'warn' },
          )
          planApprovalText = formatPlanApprovalForModel(
            resolved.effectiveResponse,
          )
        } else {
          logForDebugging(
            `[inProcessRunner] ${identity.agentName} ignoring stale/unbound plan_approval_response (${resolved.binding})`,
          )
        }
        continue
      }

      const modeSet = isVerifiedModeSetRequest(m)
      if (modeSet && m.from === TEAM_LEAD_NAME) {
        const mode = sanitizeInheritedPermissionMode(
          permissionModeFromString(modeSet.mode),
        )
        logForDebugging(
          `[inProcessRunner] ${identity.agentName} applying lead mode_set_request: ${mode}`,
        )
        updateTaskState(
          taskId,
          task =>
            task.permissionMode === mode
              ? task
              : { ...task, permissionMode: mode },
          setAppState,
        )
        await setMemberMode(identity.teamName, identity.agentName, mode)
        continue
      }

      logForDebugging(
        `[inProcessRunner] ${identity.agentName} dropping protocol frame from ${m.from}: ${m.text.substring(0, 80)}`,
        { level: 'warn' },
      )
    }

    const markedProtocol = await markBatchFn(
      identity.agentName,
      identity.teamName,
      protocolMsgs,
    )
    if (!markedProtocol) {
      logForDebugging(
        `[inProcessRunner] ${identity.agentName} could not mark ${protocolMsgs.length} protocol frame(s) read; retrying on a later poll`,
        { level: 'warn' },
      )
    }

    if (planApprovalText) {
      return {
        type: 'new_message',
        message: planApprovalText,
        from: TEAM_LEAD_NAME,
      }
    }
  }

  if (peerMsgs.length > 0) {
    const freshPeerMsgs = peerMsgs.filter(
      m => !pollState.deliveredUnmarked.has(mailboxMessageIdentityKey(m)),
    )
    if (
      freshPeerMsgs.length === 0 &&
      pollState.count >= MAILBOX_MARK_RETRY_LIMIT &&
      !staleMarkDue
    ) {
      return null
    }

    // Prioritize team-lead peer messages over other peers — lead-first FIFO.
    const orderedFresh =
      freshPeerMsgs.length > 0
        ? [
            ...freshPeerMsgs.filter(m => m.from === TEAM_LEAD_NAME),
            ...freshPeerMsgs.filter(m => m.from !== TEAM_LEAD_NAME),
          ]
        : []
    const targetMsg = orderedFresh[0]
    const toMark = targetMsg ? [targetMsg] : peerMsgs

    const marked = await markBatchFn(
      identity.agentName,
      identity.teamName,
      toMark,
    )
    if (marked) {
      pollState.count = 0
      pollState.reported = false
      pollState.deliveredUnmarked.clear()
    } else {
      const nextCount = ++pollState.count
      if (nextCount < MAILBOX_MARK_RETRY_LIMIT) {
        logForDebugging(
          `[inProcessRunner] ${identity.agentName} could not mark ${toMark.length} message(s) read (${nextCount}/${MAILBOX_MARK_RETRY_LIMIT}); delivery retried next poll`,
          { level: 'warn' },
        )
        return null
      }
    }

    if (!targetMsg) {
      return null
    }

    if (!marked) {
      logForDebugging(
        `[inProcessRunner] ${identity.agentName} could not mark ${toMark.length} message(s) read for ${pollState.count} poll(s); delivering unmarked once`,
        { level: 'warn' },
      )
      if (!pollState.reported) {
        pollState.reported = true
      }
      pollState.deliveredUnmarked.add(mailboxMessageIdentityKey(targetMsg))
    }

    logForDebugging(
      `[inProcessRunner] ${identity.agentName} received new message from ${targetMsg.from}`,
    )
    return {
      type: 'new_message',
      message: targetMsg.text,
      from: targetMsg.from,
      color: targetMsg.color,
      summary: targetMsg.summary,
    }
  }

  if (pollState.count > 0) {
    pollState.count = 0
    pollState.reported = false
    pollState.deliveredUnmarked.clear()
  }
  return null
}

/**
 * Waits for new prompts or shutdown request.
 * Polls the teammate's mailbox every 500ms, checking for:
 * - Shutdown request from leader (returned to caller for model decision)
 * - New messages/prompts from leader
 * - Abort signal
 *
 * This keeps the teammate alive in 'idle' state instead of terminating.
 * Does NOT auto-approve shutdown - the model should make that decision.
 */
async function waitForNextPromptOrShutdown(
  identity: TeammateIdentity,
  abortController: AbortController,
  taskId: string,
  getAppState: () => AppState,
  setAppState: SetAppStateFn,
  taskListId: string,
  pollState: MailboxPollState,
): Promise<WaitResult> {
  const POLL_INTERVAL_MS = 500

  logForDebugging(
    `[inProcessRunner] ${identity.agentName} starting poll loop (abort=${abortController.signal.aborted})`,
  )

  let pollCount = 0
  while (!abortController.signal.aborted) {
    // Check for in-memory pending messages on every iteration (from transcript viewing)
    const appState = getAppState()
    const task = appState.tasks[taskId]
    if (
      task &&
      task.type === 'in_process_teammate' &&
      task.pendingUserMessages.length > 0
    ) {
      const pending = task.pendingUserMessages[0]! // Safe: checked length > 0
      // Pop the message from the queue
      setAppState(prev => {
        const prevTask = prev.tasks[taskId]
        if (!prevTask || prevTask.type !== 'in_process_teammate') {
          return prev
        }
        return {
          ...prev,
          tasks: {
            ...prev.tasks,
            [taskId]: {
              ...prevTask,
              pendingUserMessages: prevTask.pendingUserMessages.slice(1),
            },
          },
        }
      })
      logForDebugging(
        `[inProcessRunner] ${identity.agentName} found pending user message (poll #${pollCount})`,
      )
      if (pending.autonomyRunId) {
        await markAutonomyRunRunning(
          pending.autonomyRunId,
          pending.autonomyRootDir,
        )
      }
      return {
        type: 'new_message',
        message: pending.message,
        autonomyRunId: pending.autonomyRunId,
        autonomyRootDir: pending.autonomyRootDir,
        from: 'user',
      }
    }

    // Wait before next poll (skip on first iteration to check immediately)
    if (pollCount > 0) {
      await sleepOrWake(
        POLL_INTERVAL_MS,
        identity.agentId,
        abortController.signal,
      )
    }
    pollCount++

    // Check for abort
    if (abortController.signal.aborted) {
      logForDebugging(
        `[inProcessRunner] ${identity.agentName} aborted while waiting (poll #${pollCount})`,
      )
      return { type: 'aborted' }
    }

    // Check for messages in mailbox
    logForDebugging(
      `[inProcessRunner] ${identity.agentName} poll #${pollCount}: checking mailbox`,
    )
    try {
      const mailboxResult = await pollTeammateMailboxOnce(
        identity,
        taskId,
        setAppState,
        pollState,
      )
      if (mailboxResult) {
        return mailboxResult
      }
      if (shouldRetryMailboxPoll(pollState)) {
        continue
      }
    } catch (err) {
      logForDebugging(
        `[inProcessRunner] ${identity.agentName} poll error: ${err}`,
      )
      // Continue polling even if one read fails
    }

    // Check the team's task list for unclaimed tasks
    const taskPrompt = await tryClaimNextTask(taskListId, identity.agentName)
    if (taskPrompt) {
      return {
        type: 'new_message',
        message: taskPrompt,
        from: 'task-list',
      }
    }
  }

  logForDebugging(
    `[inProcessRunner] ${identity.agentName} exiting poll loop (abort=${abortController.signal.aborted}, polls=${pollCount})`,
  )
  return { type: 'aborted' }
}

/**
 * Runs an in-process teammate with a continuous prompt loop.
 *
 * Executes runAgent() within the teammate's AsyncLocalStorage context,
 * tracks progress, updates task state, sends idle notification on completion,
 * then waits for new prompts or shutdown requests.
 *
 * Unlike background tasks, teammates stay alive and can receive multiple prompts.
 * The loop only exits on abort or after shutdown is approved by the model.
 *
 * @param config - Runner configuration
 * @returns Result with messages and success status
 */
/** Drop the Phn(taskId) spinner slice once the teammate reaches a terminal state. */
function evictTeammateSpinnerSlice(taskId: string): void {
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { leftoverIhrEvict } =
      require('../collapseReadSearch.js') as typeof import('../collapseReadSearch.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    leftoverIhrEvict(taskId)
  } catch {
    // isolation — optional
  }
}

export async function runInProcessTeammate(
  config: InProcessRunnerConfig,
): Promise<InProcessRunnerResult> {
  const {
    identity,
    taskId,
    prompt,
    description,
    agentDefinition,
    teammateContext,
    toolUseContext,
    abortController,
    model,
    effort,
    systemPrompt,
    systemPromptMode,
    allowedTools,
    allowPermissionPrompts,
    invokingRequestId,
  } = config
  const { setAppState } = toolUseContext
  const startTime = Date.now()
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { leftoverIhrPhn } =
      require('../collapseReadSearch.js') as typeof import('../collapseReadSearch.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    leftoverIhrPhn(taskId).setMode('responding')
  } catch {
    // isolation — optional
  }

  logForDebugging(
    `[inProcessRunner] Starting agent loop for ${identity.agentId}`,
  )

  // Create AgentContext for analytics attribution
  const agentContext: AgentContext = {
    agentId: identity.agentId,
    parentSessionId: identity.parentSessionId,
    agentName: identity.agentName,
    teamName: identity.teamName,
    agentColor: identity.color,
    planModeRequired: identity.planModeRequired,
    isTeamLead: false,
    agentType: 'teammate',
    invokingRequestId,
    invocationKind: 'spawn',
    invocationEmitted: false,
    // Teammates always run off the main loop (official isBackgroundAgent:!0).
    isBackgroundAgent: true,
  }

  // Resolve teammate's initial model so system prompt matches its own model.
  const initialTeammateModel = getAgentModel(
    agentDefinition?.model,
    toolUseContext.options.mainLoopModel,
    model,
    toolUseContext.getAppState().toolPermissionContext.mode,
  )

  // Build system prompt based on systemPromptMode
  let teammateSystemPrompt: string
  if (systemPromptMode === 'replace' && systemPrompt) {
    teammateSystemPrompt = systemPrompt
  } else {
    const fullSystemPromptParts = await getSystemPrompt(
      toolUseContext.options.tools,
      initialTeammateModel,
      undefined,
      toolUseContext.options.mcpClients,
    )

    const systemPromptParts = [
      ...fullSystemPromptParts,
      TEAMMATE_SYSTEM_PROMPT_ADDENDUM,
    ]

    // If custom agent definition provided, append its prompt
    if (agentDefinition) {
      const customPrompt = agentDefinition.getSystemPrompt()
      if (customPrompt) {
        systemPromptParts.push(`\n# Custom Agent Instructions\n${customPrompt}`)
      }

      // Log agent memory loaded event for in-process teammates
      if (agentDefinition.memory) {
        logEvent('tengu_agent_memory_loaded', {
          ...(process.env.USER_TYPE === 'ant'
            ? {
                agent_type:
                  agentDefinition.agentType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              }
            : {}),
          scope:
            agentDefinition.memory as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          source:
            'in-process-teammate' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
      }
    }

    // Append mode: add provided system prompt after default
    if (systemPromptMode === 'append' && systemPrompt) {
      systemPromptParts.push(systemPrompt)
    }

    teammateSystemPrompt = systemPromptParts.join('\n')
  }

  // Official 2.1.331: thread explicit effort override (or agent frontmatter effort)
  const resolvedEffort = effort ?? agentDefinition?.effort

  // Resolve agent definition - use full system prompt with teammate addendum
  // IMPORTANT: Set permissionMode to 'default' so teammates always get full tool
  // access regardless of the leader's permission mode.
  const resolvedAgentDefinition: CustomAgentDefinition = {
    agentType: identity.agentName,
    whenToUse: `In-process teammate: ${identity.agentName}`,
    getSystemPrompt: () => teammateSystemPrompt,
    // Inject team-essential tools so teammates can always respond to
    // shutdown requests, send messages, and coordinate via the task list,
    // even with explicit tool lists
    tools: agentDefinition?.tools
      ? [
          ...new Set([
            ...agentDefinition.tools,
            SEND_MESSAGE_TOOL_NAME,
            TASK_CREATE_TOOL_NAME,
            TASK_GET_TOOL_NAME,
            TASK_LIST_TOOL_NAME,
            TASK_UPDATE_TOOL_NAME,
          ]),
        ]
      : ['*'],
    source: 'projectSettings',
    permissionMode: 'default',
    // Propagate model from custom agent definition so getAgentModel()
    // can use it as a fallback when no tool-level model is specified
    ...(agentDefinition?.model ? { model: agentDefinition.model } : {}),
    ...(resolvedEffort !== undefined ? { effort: resolvedEffort } : {}),
    ...(agentDefinition?.omitClaudeMd ? { omitClaudeMd: true } : {}),
  }

  // All messages across all prompts
  const allMessages: Message[] = []
  // Wrap initial prompt with XML for proper styling in transcript view
  const wrappedInitialPrompt = formatAsTeammateMessage(
    'team-lead',
    prompt,
    undefined,
    description,
  )
  let currentPrompt = wrappedInitialPrompt
  let currentAutonomyRunId: string | undefined
  let currentAutonomyRootDir: string | undefined
  let shouldExit = false

  // Try to claim an available task immediately so the UI can show activity
  // from the very start. The idle loop handles claiming for subsequent tasks.
  // Use getTaskListId() inside teammate context so session task list overrides
  // (e.g. after /clear or --resume) are honored while defaulting to teamName.
  const initialTaskListId = runWithTeammateContext(
    teammateContext,
    getTaskListId,
  )
  await tryClaimNextTask(initialTaskListId, identity.agentName)

  try {
    // Official 2.1.331 (@351220377): mirror initial prompt to both
    // AppState.transcripts[taskId] and legacy task.messages.
    const initialPromptMsg = createUserMessage({
      content: wrappedInitialPrompt,
    })
    setAppState(prev => {
      const task = prev.tasks[taskId]
      if (!task || task.type !== 'in_process_teammate') return prev
      const currentTr = prev.transcripts?.[taskId] ?? EMPTY_TASK_TRANSCRIPT
      return {
        ...prev,
        tasks: {
          ...prev.tasks,
          [taskId]: {
            ...task,
            messages: appendCappedMessage(task.messages, initialPromptMsg),
          },
        },
        transcripts: {
          ...prev.transcripts,
          [taskId]: {
            ...currentTr,
            messages: appendCappedMessage(currentTr.messages, initialPromptMsg),
          },
        },
      }
    })

    // Per-teammate content replacement state. The while-loop below calls
    // runAgent repeatedly over an accumulating `allMessages` buffer (which
    // carries FULL original tool result content, not previews — query() yields
    // originals, enforcement is non-mutating). Without persisting state across
    // iterations, each call gets a fresh empty state from createSubagentContext
    // and makes holistic replace-globally-largest decisions, diverging from
    // earlier iterations' incremental frozen-first decisions → wire prefix
    // differs → cache miss. Gated on parent to inherit feature-flag-off.
    let teammateReplacementState = toolUseContext.contentReplacementState
      ? createContentReplacementState()
      : undefined

    const mailboxPollState = createMailboxPollState()

    // Main teammate loop - runs until abort or shutdown approved
    while (!abortController.signal.aborted && !shouldExit) {
      logForDebugging(
        `[inProcessRunner] ${identity.agentId} processing prompt: ${currentPrompt.substring(0, 50)}...`,
      )

      // Create a per-turn abort controller for this iteration.
      // This allows Escape to stop current work without killing the whole teammate.
      // Official 2.1.336 #159: link to lifecycle abortController.signal so stopping
      // the teammate immediately aborts current work and dismisses any open leader prompt.
      const currentWorkAbortController = createAbortController()
      const forwardLifecycleAbort = () => currentWorkAbortController.abort()
      if (abortController.signal.aborted) {
        currentWorkAbortController.abort()
      } else {
        abortController.signal.addEventListener(
          'abort',
          forwardLifecycleAbort,
          {
            once: true,
          },
        )
      }

      // Official 2.1.337 #325 (`chunk-35ayxpvf.js@15808`): build teammate-scoped
      // effort permissionLayers so between-turn compaction & spinner use the
      // teammate's own effort level rather than the lead's.
      const teammatePermissionLayers =
        resolvedEffort !== undefined
          ? [
              ...(toolUseContext.permissionLayers ?? []),
              { kind: 'effort' as const, effort: resolvedEffort },
            ]
          : toolUseContext.permissionLayers
      const teammateToolUseContext: ToolUseContext =
        teammatePermissionLayers !== toolUseContext.permissionLayers
          ? {
              ...toolUseContext,
              permissionLayers: teammatePermissionLayers,
            }
          : toolUseContext

      // Store the work controller in task state so UI can abort it, and stamp
      // Official 2.1.331 `turnStartTime` (@351222948) on AppState.transcripts[taskId].
      updateTaskState(
        taskId,
        task => ({ ...task, currentWorkAbortController }),
        setAppState,
      )
      setTaskTranscriptTurnStart(taskId, Date.now(), setAppState)

      // Prepare prompt messages for this iteration
      // For the first iteration, start fresh
      // For subsequent iterations, pass accumulated messages as context
      const userMessage = createUserMessage({ content: currentPrompt })
      const promptMessages: Message[] = [userMessage]

      // Official 2.1.327 (#423): Check if compaction is needed using the
      // teammate's own resolved model, context limit, and bytes-per-token rate
      // (not the team lead's model or context limit).
      let contextMessages = allMessages
      const compactionParams = resolveTeammateCompactionParams(allMessages, {
        agentModel: resolvedAgentDefinition.model,
        requestedModel: model,
        leadModel: toolUseContext.options.mainLoopModel,
        permissionMode: toolUseContext.getAppState().toolPermissionContext.mode,
      })
      const tokenCount = compactionParams.estimatedTokens
      if (
        !isEnvTruthy(process.env.DISABLE_COMPACT) &&
        tokenCount > compactionParams.threshold
      ) {
        logForDebugging(
          `[inProcessRunner] ${identity.agentId} compacting history (${tokenCount} tokens, model=${compactionParams.model}, threshold=${compactionParams.threshold})`,
        )
        // Create an isolated copy of toolUseContext so that compaction
        // runs on the teammate's own model and does not clear the main
        // session's readFileState cache or trigger the main session's UI callbacks.
        // Gold `_Bo` `onRetryStatus:void 0` — compact isolate does not Phn.
        const isolatedContext: ToolUseContext = {
          ...teammateToolUseContext,
          options: {
            ...teammateToolUseContext.options,
            mainLoopModel: compactionParams.model,
          },
          readFileState: cloneFileStateCache(toolUseContext.readFileState),
          onCompactProgress: undefined,
          setStreamMode: undefined,
          setRetryStatus: undefined,
        }
        const compactedSummary = await compactConversation(
          allMessages,
          isolatedContext,
          {
            systemPrompt: asSystemPrompt([]),
            userContext: {},
            systemContext: {},
            toolUseContext: isolatedContext,
            forkContextMessages: [],
          },
          true, // suppressFollowUpQuestions
          undefined, // customInstructions
          true, // isAutoCompact
        )
        contextMessages = buildPostCompactMessages(compactedSummary)
        // Reset microcompact state since full compact replaces all
        // messages — old tool IDs are no longer relevant
        resetMicrocompactState()
        // Reset content replacement state — compact replaces all messages
        // so old tool_use_ids are gone. Stale Map entries are harmless
        // (UUID keys never match) but accumulate memory over long runs.
        if (teammateReplacementState) {
          teammateReplacementState = createContentReplacementState()
        }
        // Update allMessages in place with compacted version
        allMessages.length = 0
        allMessages.push(...contextMessages)

        // Official 2.1.331 (@351222029): mirror compaction into both
        // AppState.transcripts[taskId] and legacy task.messages.
        const compactedMessages = [...contextMessages, userMessage]
        setAppState(prev => {
          const task = prev.tasks[taskId]
          if (!task || task.type !== 'in_process_teammate') return prev
          const currentTr = prev.transcripts?.[taskId] ?? EMPTY_TASK_TRANSCRIPT
          return {
            ...prev,
            tasks: {
              ...prev.tasks,
              [taskId]: { ...task, messages: compactedMessages },
            },
            transcripts: {
              ...prev.transcripts,
              [taskId]: { ...currentTr, messages: compactedMessages },
            },
          }
        })
      }

      // Pass previous messages as context to preserve conversation history
      // allMessages accumulates all previous messages (user + assistant) from prior iterations
      const forkContextMessages =
        contextMessages.length > 0 ? [...contextMessages] : undefined

      // Add the user message to allMessages so it's included in future context
      // This ensures the full conversation (user + assistant turns) is preserved
      allMessages.push(userMessage)

      // Create fresh progress tracker for this prompt
      const tracker = createProgressTracker()
      const resolveActivity = createActivityDescriptionResolver(
        toolUseContext.options.tools,
      )
      const iterationMessages: Message[] = []

      // Read current permission mode from task state (may have been cycled by leader via Shift+Tab)
      const currentAppState = toolUseContext.getAppState()
      const currentTask = currentAppState.tasks[taskId]
      const currentPermissionMode =
        currentTask && currentTask.type === 'in_process_teammate'
          ? currentTask.permissionMode
          : 'default'
      const iterationAgentDefinition = {
        ...resolvedAgentDefinition,
        permissionMode: currentPermissionMode,
      }

      // Track if this iteration was interrupted by work abort (not lifecycle abort)
      let workWasAborted = false

      // Run agent within contexts
      await runWithTeammateContext(teammateContext, async () => {
        return runWithAgentContext(agentContext, async () => {
          // Mark task as running (not idle) and stamp teammate's own effort (#325)
          updateTaskState(
            taskId,
            task => ({
              ...task,
              status: 'running',
              isIdle: false,
              ...(resolvedEffort !== undefined
                ? { effort: resolvedEffort }
                : {}),
            }),
            setAppState,
          )
          await setMemberActive(identity.teamName, identity.agentName, true)

          // Run the normal agent loop - same runAgent() used by AgentTool/subagents.
          // This calls query() internally, so we share the core API infrastructure.
          // Pass forkContextMessages to preserve conversation history across prompts.
          // In-process teammates are async but run in the same process as the leader,
          // so they CAN show permission prompts (unlike true background agents).
          // Use currentWorkAbortController so Escape stops this turn only, not the teammate.
          const leftoverTeammatePhn = (() => {
            try {
              /* eslint-disable @typescript-eslint/no-require-imports */
              const { leftoverIhrPhn } =
                require('../collapseReadSearch.js') as typeof import('../collapseReadSearch.js')
              /* eslint-enable @typescript-eslint/no-require-imports */
              return leftoverIhrPhn(taskId)
            } catch {
              return null
            }
          })()
          leftoverTeammatePhn?.setMode('responding')
          // Official 2.1.337 #325: stamp teammate's own effort onto its spinner
          if (resolvedEffort !== undefined || model !== undefined) {
            leftoverTeammatePhn?.setTurnEffort?.(
              resolvedEffort ?? null,
              compactionParams.model,
            )
          }
          try {
            for await (const message of runAgent({
              agentDefinition: iterationAgentDefinition,
              promptMessages,
              toolUseContext: teammateToolUseContext,
              canUseTool: createInProcessCanUseTool(
                identity,
                currentWorkAbortController,
                (waitMs: number) => {
                  updateTaskState(
                    taskId,
                    task => ({
                      ...task,
                      totalPausedMs: (task.totalPausedMs ?? 0) + waitMs,
                    }),
                    setAppState,
                  )
                },
                abortController.signal,
              ),
              isAsync: true,
              canShowPermissionPrompts: allowPermissionPrompts ?? true,
              forkContextMessages,
              querySource: 'agent:custom',
              override: {
                abortController: currentWorkAbortController,
                agentId: asAgentId(taskId),
                setRetryStatus: status => {
                  leftoverTeammatePhn?.setRetryStatus(status)
                },
              },
              model: model as ModelAlias | undefined,
              preserveToolUseResults: true,
              availableTools: toolUseContext.options.tools,
              allowedTools,
              contentReplacementState: teammateReplacementState,
            })) {
              if (isRunAgentSpinnerMode(message)) {
                leftoverTeammatePhn?.setMode(message.mode)
                continue
              }
              // Check lifecycle abort first (kills whole teammate)
              if (abortController.signal.aborted) {
                logForDebugging(
                  `[inProcessRunner] ${identity.agentId} lifecycle aborted`,
                )
                break
              }

              // Check work abort (stops current turn only)
              if (currentWorkAbortController.signal.aborted) {
                logForDebugging(
                  `[inProcessRunner] ${identity.agentId} current work aborted (Escape pressed)`,
                )
                workWasAborted = true
                break
              }

              iterationMessages.push(message)
              allMessages.push(message)

              // Rebuild so late message_delta usage mutations stick.
              rebuildProgressFromMessages(
                tracker,
                iterationMessages,
                resolveActivity,
                toolUseContext.options.tools,
              )
              const progress = getProgressUpdate(tracker, iterationMessages)

              setAppState(prev => {
                const task = prev.tasks[taskId]
                if (!task || task.type !== 'in_process_teammate') return prev
                // Track in-progress tool use IDs for animation in transcript view
                let inProgressToolUseIDs = task.inProgressToolUseIDs
                if (message.type === 'assistant') {
                  for (const block of Array.isArray(message.message!.content)
                    ? message.message!.content
                    : []) {
                    if (
                      typeof block !== 'string' &&
                      block.type === 'tool_use'
                    ) {
                      inProgressToolUseIDs = new Set([
                        ...(inProgressToolUseIDs ?? []),
                        block.id,
                      ])
                    }
                  }
                } else if (message.type === 'user') {
                  const content = message.message!.content
                  if (Array.isArray(content)) {
                    for (const block of content) {
                      if (
                        typeof block === 'object' &&
                        'type' in block &&
                        block.type === 'tool_result'
                      ) {
                        if (inProgressToolUseIDs) {
                          inProgressToolUseIDs = new Set(inProgressToolUseIDs)
                          inProgressToolUseIDs.delete(block.tool_use_id)
                        }
                      }
                    }
                  }
                }

                // Never regress live footer tokens (pre-message_delta zeros /
                // stale sibling snapshots must not wipe a higher count).
                const tokenCount = Math.max(
                  progress.tokenCount ?? 0,
                  task.progress?.tokenCount ?? 0,
                )
                const toolUseCount = Math.max(
                  progress.toolUseCount ?? 0,
                  task.progress?.toolUseCount ?? 0,
                )

                const currentTr =
                  prev.transcripts?.[taskId] ?? EMPTY_TASK_TRANSCRIPT
                const nextInProgressSet =
                  inProgressToolUseIDs ?? currentTr.inProgressToolUseIDs
                const toolWindowPatch =
                  currentTr.inProgressToolUseIDs.size === 0 &&
                  nextInProgressSet.size > 0
                    ? { toolWindowStartTime: Date.now() }
                    : {}

                return {
                  ...prev,
                  tasks: {
                    ...prev.tasks,
                    [taskId]: {
                      ...task,
                      progress: {
                        ...progress,
                        tokenCount,
                        toolUseCount,
                      },
                      messages: appendTeammateTranscriptMessage(
                        task.messages,
                        message,
                      ),
                      inProgressToolUseIDs,
                    },
                  },
                  transcripts: {
                    ...prev.transcripts,
                    [taskId]: {
                      ...currentTr,
                      messages: appendTeammateTranscriptMessage(
                        currentTr.messages,
                        message,
                      ),
                      inProgressToolUseIDs: nextInProgressSet,
                      ...toolWindowPatch,
                    },
                  },
                }
              })
              // message_delta often lands with no further yields until the next
              // tool result — deferred rebuild unfreezes footer tokens.
              // updateAgentProgress works for any running task with progress.
              scheduleDeferredAgentProgressRebuild(
                taskId,
                tracker,
                iterationMessages,
                setAppState as Parameters<typeof updateAgentProgress>[2],
                resolveActivity,
                toolUseContext.options.tools,
              )
            }

            // Final rebuild after stream ends — last message_delta may mutate
            // usage after the final content_block_stop with no further yields.
            rebuildProgressFromMessages(
              tracker,
              iterationMessages,
              resolveActivity,
              toolUseContext.options.tools,
            )
            const finalProgress = getProgressUpdate(tracker, iterationMessages)
            updateTaskState(
              taskId,
              task => ({
                ...task,
                progress: {
                  ...finalProgress,
                  tokenCount: Math.max(
                    finalProgress.tokenCount ?? 0,
                    task.progress?.tokenCount ?? 0,
                  ),
                  toolUseCount: Math.max(
                    finalProgress.toolUseCount ?? 0,
                    task.progress?.toolUseCount ?? 0,
                  ),
                },
              }),
              setAppState,
            )

            return { success: true, messages: iterationMessages }
          } finally {
            abortController.signal.removeEventListener(
              'abort',
              forwardLifecycleAbort,
            )
            leftoverTeammatePhn?.setTurnEffort(null, null)
          }
        })
      })

      // Clear the work controller from state (it's no longer valid)
      updateTaskState(
        taskId,
        task => ({ ...task, currentWorkAbortController: undefined }),
        setAppState,
      )

      // Check if lifecycle aborted during agent run (kills whole teammate)
      if (abortController.signal.aborted) {
        break
      }

      // If work was aborted (Escape), log it and add interrupt message, then continue to idle state
      if (workWasAborted) {
        logForDebugging(
          `[inProcessRunner] ${identity.agentId} work interrupted, returning to idle`,
        )

        // Official 2.1.331 (@351225585): mirror interrupt message to both
        // AppState.transcripts[taskId] and legacy task.messages.
        const interruptMessage = createAssistantAPIErrorMessage({
          content: ERROR_MESSAGE_USER_ABORT,
        })
        setAppState(prev => {
          const task = prev.tasks[taskId]
          if (!task || task.type !== 'in_process_teammate') return prev
          const currentTr = prev.transcripts?.[taskId] ?? EMPTY_TASK_TRANSCRIPT
          return {
            ...prev,
            tasks: {
              ...prev.tasks,
              [taskId]: {
                ...task,
                messages: appendCappedMessage(task.messages, interruptMessage),
              },
            },
            transcripts: {
              ...prev.transcripts,
              [taskId]: {
                ...currentTr,
                messages: appendCappedMessage(
                  currentTr.messages,
                  interruptMessage,
                ),
                inProgressToolUseIDs: new Set<string>(),
              },
            },
          }
        })
        if (currentAutonomyRunId) {
          await markAutonomyRunFailed(
            currentAutonomyRunId,
            ERROR_MESSAGE_USER_ABORT,
            currentAutonomyRootDir,
          )
          currentAutonomyRunId = undefined
          currentAutonomyRootDir = undefined
        }
      } else if (currentAutonomyRunId) {
        await markAutonomyRunCompleted(
          currentAutonomyRunId,
          currentAutonomyRootDir,
        )
        currentAutonomyRunId = undefined
        currentAutonomyRootDir = undefined
      }

      // Check if already idle before updating (to skip duplicate notification)
      const prevAppState = toolUseContext.getAppState()
      const prevTask = prevAppState.tasks[taskId]
      const wasAlreadyIdle =
        prevTask?.type === 'in_process_teammate' && prevTask.isIdle

      // Mark task as idle (NOT completed) and notify any waiters
      updateTaskState(
        taskId,
        task => {
          // Call any registered idle callbacks
          task.onIdleCallbacks?.forEach(cb => cb())
          return { ...task, isIdle: true, onIdleCallbacks: [] }
        },
        setAppState,
      )
      await setMemberActive(identity.teamName, identity.agentName, false)

      // Note: We do NOT automatically send the teammate's response to the leader.
      // Teammates should use the Teammate tool to communicate with the leader.
      // This matches process-based teammates where output is not visible to the leader.

      // Only send idle notification on transition to idle (not if already idle)
      if (!wasAlreadyIdle) {
        await sendIdleNotification(
          identity.agentName,
          identity.color,
          identity.teamName,
          {
            idleReason: workWasAborted ? 'interrupted' : 'available',
            summary: getLastPeerDmSummary(allMessages),
            result: workWasAborted
              ? undefined
              : extractIdleNotificationResult(allMessages),
          },
        )
      } else {
        logForDebugging(
          `[inProcessRunner] Skipping duplicate idle notification for ${identity.agentName}`,
        )
      }

      logForDebugging(
        `[inProcessRunner] ${identity.agentId} finished prompt, waiting for next`,
      )

      // Wait for next message or shutdown
      const activeTaskListId = runWithTeammateContext(
        teammateContext,
        getTaskListId,
      )
      const waitResult = await waitForNextPromptOrShutdown(
        identity,
        abortController,
        taskId,
        toolUseContext.getAppState,
        setAppState,
        activeTaskListId,
        mailboxPollState,
      )

      switch (waitResult.type) {
        case 'shutdown_request':
          // Pass shutdown request to model for decision
          // Format as teammate-message for consistency with how tmux teammates receive it
          // The model will use approveShutdown or rejectShutdown tool
          logForDebugging(
            `[inProcessRunner] ${identity.agentId} received shutdown request - passing to model`,
          )
          currentPrompt = formatAsTeammateMessage(
            waitResult.request?.from || 'team-lead',
            waitResult.originalMessage,
          )
          // Add shutdown request to task.messages for transcript display
          appendTeammateMessage(
            taskId,
            createUserMessage({ content: currentPrompt }),
            setAppState,
          )
          currentAutonomyRunId = undefined
          currentAutonomyRootDir = undefined
          break

        case 'new_message':
          // New prompt from leader or teammate
          logForDebugging(
            `[inProcessRunner] ${identity.agentId} received new message from ${waitResult.from}`,
          )
          // Messages from the user should be plain text (not wrapped in XML)
          // Messages from other teammates get XML wrapper for identification
          if (waitResult.from === 'user') {
            currentPrompt = waitResult.message
            currentAutonomyRunId = waitResult.autonomyRunId
            currentAutonomyRootDir = waitResult.autonomyRootDir
          } else {
            currentPrompt = formatAsTeammateMessage(
              waitResult.from,
              waitResult.message,
              waitResult.color,
              waitResult.summary,
            )
            // Add to task.messages for transcript display (only for non-user messages)
            // Messages from 'user' come from pendingUserMessages which are already
            // added by injectUserMessageToTeammate
            appendTeammateMessage(
              taskId,
              createUserMessage({ content: currentPrompt }),
              setAppState,
            )
            currentAutonomyRunId = undefined
            currentAutonomyRootDir = undefined
          }
          break

        case 'aborted':
          logForDebugging(
            `[inProcessRunner] ${identity.agentId} aborted while waiting`,
          )
          shouldExit = true
          break
      }
    }

    // Mark as completed when exiting the loop
    let alreadyTerminal = false
    let toolUseId: string | undefined

    // Compute result so the detail dialog can show token usage.
    // Walk backwards for the last API usage (cumulative input_tokens from the
    // Anthropic API already includes all prior context).
    let completionTokens = 0
    let completionToolUseCount = 0
    let lastAssistantContent: AgentToolResult['content'] = []
    let lastUsage: AgentToolResult['usage'] | undefined
    for (let i = allMessages.length - 1; i >= 0; i--) {
      const m = allMessages[i]!
      if (m.type === 'assistant') {
        const rawContent = m.message?.content
        const blocks: readonly ContentItem[] = Array.isArray(rawContent)
          ? rawContent
          : []
        for (const b of blocks) {
          if (b?.type === 'tool_use') completionToolUseCount++
        }
        const textBlocks = blocks.filter(
          (b): b is Extract<ContentItem, { type: 'text' }> =>
            b?.type === 'text',
        )
        if (textBlocks.length > 0 && lastAssistantContent.length === 0) {
          lastAssistantContent = textBlocks.map(b => ({
            type: 'text' as const,
            text: b.text,
          }))
        }
        if (!lastUsage && m.message?.usage) {
          lastUsage = m.message.usage as AgentToolResult['usage']
          completionTokens = getTokenCountFromUsage(
            m.message.usage as Parameters<typeof getTokenCountFromUsage>[0],
          )
        }
        if (completionTokens > 0 && lastAssistantContent.length > 0) break
      }
    }

    const teammateResult: AgentToolResult = {
      agentId: identity.agentId,
      agentType: 'teammate',
      content: lastAssistantContent,
      totalToolUseCount: completionToolUseCount,
      totalDurationMs: Date.now() - startTime,
      totalTokens: completionTokens,
      usage: lastUsage as AgentToolResult['usage'],
    } as unknown as AgentToolResult

    setAppState(prev => {
      const task = prev.tasks[taskId]
      if (!task || task.type !== 'in_process_teammate') return prev
      // killInProcessTeammate may have already set status:killed +
      // notified:true + cleared fields. Don't overwrite (would flip
      // killed → completed and double-emit the SDK bookend).
      if (task.status !== 'running') {
        alreadyTerminal = true
        return prev
      }
      toolUseId = task.toolUseId
      task.onIdleCallbacks?.forEach(cb => cb())
      task.unregisterCleanup?.()
      const viewingThis = prev.viewingAgentTaskId === taskId
      const currentTr = prev.transcripts?.[taskId]
      const preservedMessages = viewingThis
        ? task.messages
        : task.messages?.length
          ? [task.messages.at(-1)!]
          : undefined
      const preservedTrMessages = viewingThis
        ? (currentTr?.messages ?? task.messages ?? [])
        : currentTr?.messages.length
          ? [currentTr.messages.at(-1)!]
          : []
      return {
        ...prev,
        tasks: {
          ...prev.tasks,
          [taskId]: {
            ...task,
            status: 'completed' as const,
            notified: true,
            endTime: Date.now(),
            result: teammateResult,
            messages: preservedMessages,
            pendingUserMessages: [],
            inProgressToolUseIDs: undefined,
            abortController: undefined,
            unregisterCleanup: undefined,
            currentWorkAbortController: undefined,
            onIdleCallbacks: [],
          },
        },
        ...(currentTr !== undefined
          ? {
              transcripts: {
                ...prev.transcripts,
                [taskId]: {
                  ...currentTr,
                  messages: preservedTrMessages,
                  inProgressToolUseIDs: new Set<string>(),
                },
              },
            }
          : {}),
      }
    })
    void evictTaskOutput(taskId)
    evictTeammateSpinnerSlice(taskId)
    // Eagerly evict task from AppState since it's been consumed
    evictTerminalTask(taskId, setAppState)
    // notified:true pre-set → no XML notification → print.ts won't emit
    // the SDK task_notification. Close the task_started bookend directly.
    if (!alreadyTerminal) {
      emitTaskTerminatedSdk(taskId, 'completed', {
        toolUseId,
        summary: identity.agentId,
      })
    }
    unregisterPerfettoAgent(identity.agentId)
    return { success: true, messages: allMessages }
  } catch (error) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error'

    logForDebugging(
      `[inProcessRunner] Agent ${identity.agentId} failed: ${errorMessage}`,
    )

    // Mark task as failed and notify any waiters
    let alreadyTerminal = false
    let toolUseId: string | undefined
    setAppState(prev => {
      const task = prev.tasks[taskId]
      if (!task || task.type !== 'in_process_teammate') return prev
      if (task.status !== 'running') {
        alreadyTerminal = true
        return prev
      }
      toolUseId = task.toolUseId
      task.onIdleCallbacks?.forEach(cb => cb())
      task.unregisterCleanup?.()
      const viewingThis = prev.viewingAgentTaskId === taskId
      const currentTr = prev.transcripts?.[taskId]
      const preservedMessages = viewingThis
        ? task.messages
        : task.messages?.length
          ? [task.messages.at(-1)!]
          : undefined
      const preservedTrMessages = viewingThis
        ? (currentTr?.messages ?? task.messages ?? [])
        : currentTr?.messages.length
          ? [currentTr.messages.at(-1)!]
          : []
      return {
        ...prev,
        tasks: {
          ...prev.tasks,
          [taskId]: {
            ...task,
            status: 'failed' as const,
            notified: true,
            error: errorMessage,
            isIdle: true,
            endTime: Date.now(),
            onIdleCallbacks: [],
            messages: preservedMessages,
            pendingUserMessages: [],
            inProgressToolUseIDs: undefined,
            abortController: undefined,
            unregisterCleanup: undefined,
            currentWorkAbortController: undefined,
          },
        },
        ...(currentTr !== undefined
          ? {
              transcripts: {
                ...prev.transcripts,
                [taskId]: {
                  ...currentTr,
                  messages: preservedTrMessages,
                  inProgressToolUseIDs: new Set<string>(),
                },
              },
            }
          : {}),
      }
    })
    void evictTaskOutput(taskId)
    evictTeammateSpinnerSlice(taskId)
    // Eagerly evict task from AppState since it's been consumed
    evictTerminalTask(taskId, setAppState)
    // notified:true pre-set → no XML notification → close SDK bookend directly.
    if (!alreadyTerminal) {
      emitTaskTerminatedSdk(taskId, 'failed', {
        toolUseId,
        summary: identity.agentId,
      })
    }
    if (currentAutonomyRunId) {
      await markAutonomyRunFailed(
        currentAutonomyRunId,
        errorMessage,
        currentAutonomyRootDir,
      )
    }

    // Send idle notification with failure via file-based mailbox
    await sendIdleNotification(
      identity.agentName,
      identity.color,
      identity.teamName,
      {
        idleReason: 'failed',
        completedStatus: 'failed',
        failureReason: errorMessage,
        result: extractIdleNotificationResult(allMessages),
      },
    )

    unregisterPerfettoAgent(identity.agentId)
    return {
      success: false,
      error: errorMessage,
      messages: allMessages,
    }
  }
}

/**
 * Starts an in-process teammate in the background.
 *
 * This is the main entry point called after spawn. It starts the agent
 * execution loop in a fire-and-forget manner.
 *
 * @param config - Runner configuration
 */
export function startInProcessTeammate(config: InProcessRunnerConfig): void {
  // Extract agentId before the closure so the catch handler doesn't retain
  // the full config object (including toolUseContext) while the promise is
  // pending - which can be hours for a long-running teammate.
  const agentId = config.identity.agentId
  void runInProcessTeammate(config).catch(error => {
    logForDebugging(`[inProcessRunner] Unhandled error in ${agentId}: ${error}`)
  })
}

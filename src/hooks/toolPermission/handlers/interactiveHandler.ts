import { feature } from 'bun:bundle'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import { randomUUID } from 'crypto'
import { CHANNEL_TAG } from 'src/constants/xml.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../../services/analytics/index.js'
import { startDesignProjectGrantWatch } from '../serverApprovalWatch.js'
import { logForDebugging } from 'src/utils/debug.js'
import { getAllowedChannels } from '../../../bootstrap/state.js'
import {
  type BridgePermissionCallbacks,
  filterBridgeAlwaysAllowUpdates,
  isBridgePermissionToolNameMismatch,
  shouldSuppressAlwaysAllowRule,
} from '../../../bridge/bridgePermissionCallbacks.js'
import { resolveChromeSiteForPermissionPrompt } from '../../../utils/claudeInChrome/chromeCallPermission.js'
import type { ToolUseConfirm } from '../../../components/permissions/PermissionRequest.js'
import { getTerminalFocused } from '@anthropic/ink'
import {
  CHANNEL_PERMISSION_REQUEST_METHOD,
  type ChannelPermissionRequestParams,
  findChannelEntry,
} from '../../../services/mcp/channelNotification.js'
import type { ChannelPermissionCallbacks } from '../../../services/mcp/channelPermissions.js'
import {
  filterPermissionRelayClients,
  shortRequestId,
  truncateForPreview,
} from '../../../services/mcp/channelPermissions.js'
import {
  redactSecrets,
  redactSecretsForDisplay,
} from '../../../services/teamMemorySync/secretScanner.js'
import { executeAsyncClassifierCheck } from 'src/tools/BashTool/bashPermissions.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import {
  clearClassifierChecking,
  setClassifierApproval,
  setClassifierChecking,
  setYoloClassifierApproval,
} from '../../../utils/classifierApprovals.js'
import { errorMessage } from '../../../utils/errors.js'
import { userPermissionDeniedAbortReason } from '../../../utils/hooks/interruptReason.js'
import {
  forgetPipePermissionRequest,
  notifyPipePermissionCancel,
  tryRelayPipePermissionRequest,
} from '../../../utils/pipePermissionRelay.js'
import { SUBAGENT_USER_DECLINED_REJECT_MESSAGE } from '../../../utils/messages.js'
import type {
  PermissionDecision,
  PermissionDecisionReason,
} from '../../../utils/permissions/PermissionResult.js'
import type { PermissionUpdate } from '../../../utils/permissions/PermissionUpdateSchema.js'
import {
  hasPermissionsToUseTool,
  stripWholeToolGrantsForAsk,
} from '../../../utils/permissions/permissions.js'
import { hasHostPersonOnlySafetyCheck } from '../../../utils/permissions/nhoGates.js'
import { popQueuedCommandsOnPermissionDeny } from '../../../dialog/permissionDenyQueuePop.js'
import { shouldQueuePermissionBehind } from '../../../dialog/permissionQueueBehind.js'
import type {
  PermissionDooReprompt,
  PermissionDooSession,
} from '../../../dialog/openPermissionDoo.js'
import type { PermissionContext } from '../PermissionContext.js'
import {
  createResolveOnce,
  isPermissionHookReprompt,
} from '../PermissionContext.js'
import { notifyBridgeFromDooResult } from '../notifyBridgeFromDooResult.js'
import {
  blockedOutsideReadUserChoiceMessage,
  getOutsideReadPrompt,
  markSeenAutoModeOutsideReadPrompt,
  outsideReadAskAgainDecision,
  persistBlockReadsOutsideWorkingDirectories,
} from '../../../utils/permissions/outsideReads.js'

type InteractivePermissionParams = {
  ctx: PermissionContext
  description: string
  result: PermissionDecision & { behavior: 'ask' }
  awaitAutomatedChecksBeforeDialog: boolean | undefined
  bridgeCallbacks?: BridgePermissionCallbacks
  channelCallbacks?: ChannelPermissionCallbacks
}

type ChannelContextHint = {
  sourceServer?: string
  chatId?: string
}

function getTextBlocksText(content: unknown): string {
  if (typeof content === 'string') {
    return content
  }
  if (!Array.isArray(content)) {
    return ''
  }
  return content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    .map(block => block.text)
    .join('\n')
}

function parseChannelContextHintFromText(
  text: string,
): ChannelContextHint | null {
  const tagMatch = text.match(new RegExp(`<${CHANNEL_TAG}\\b([^>]*)>`))
  if (!tagMatch?.[1]) {
    return null
  }

  const attrs = tagMatch[1]
  const sourceServer = attrs.match(/\bsource="([^"]+)"/)?.[1]
  const chatId = attrs.match(/\bchat_id="([^"]+)"/)?.[1]

  if (!sourceServer && !chatId) {
    return null
  }

  return { sourceServer, chatId }
}

export function getLatestChannelContextHint(
  messages: readonly unknown[],
): ChannelContextHint | null {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as {
      type?: unknown
      origin?: { kind?: unknown; server?: unknown }
      message?: { content?: unknown }
    }

    if (message?.type !== 'user' || message?.origin?.kind !== 'channel') {
      continue
    }

    const text = getTextBlocksText(message.message?.content)
    const parsed = parseChannelContextHintFromText(text)
    if (parsed) {
      return {
        sourceServer:
          parsed.sourceServer ||
          (typeof message.origin.server === 'string'
            ? message.origin.server
            : undefined),
        chatId: parsed.chatId,
      }
    }
  }

  return null
}

function hasNonClassifierApprovableSafetyCheckReason(
  reason: PermissionDecisionReason | undefined,
): boolean {
  if (!reason) return false
  if (reason.type === 'safetyCheck') {
    return reason.classifierApprovable === false
  }
  if (reason.type === 'subcommandResults') {
    for (const sub of reason.reasons.values()) {
      if (
        'decisionReason' in sub &&
        hasNonClassifierApprovableSafetyCheckReason(sub.decisionReason)
      ) {
        return true
      }
    }
  }
  return false
}

/**
 * Handles the interactive (main-agent) permission flow.
 *
 * Pushes a ToolUseConfirm entry to the confirm queue with callbacks:
 * onAbort, onAllow, onReject, recheckPermission, onUserInteraction.
 *
 * Runs permission hooks and bash classifier checks asynchronously in the
 * background, racing them against user interaction. Uses a resolve-once
 * guard and `userInteracted` flag to prevent multiple resolutions.
 *
 * This function does NOT return a Promise -- it sets up callbacks that
 * eventually call `resolve()` to resolve the outer promise owned by
 * the caller.
 */
function handleInteractivePermission(
  params: InteractivePermissionParams,
  resolve: (decision: PermissionDecision) => void,
): void {
  const {
    ctx,
    description,
    result,
    awaitAutomatedChecksBeforeDialog,
    bridgeCallbacks,
    channelCallbacks,
  } = params

  // Official 2.1.326 #94 / #325: release handle when a terminal-only ask
  // (e.g. outside-reads prompt or hook reprompt after cancelling bridge request)
  // reported `requires_action` via bridgeCallbacks.reportTerminalOnlyAsk().
  let releaseTerminalOnlyAsk: (() => void) | undefined
  function clearTerminalOnlyAsk(): void {
    releaseTerminalOnlyAsk?.()
    releaseTerminalOnlyAsk = undefined
  }
  function markTerminalOnlyAsk(): void {
    if (!releaseTerminalOnlyAsk && !isResolved()) {
      releaseTerminalOnlyAsk = bridgeCallbacks?.reportTerminalOnlyAsk?.()
    }
  }

  // gold USt: every winning resolve closeFor's the yBt latch (not DualInk-only).
  const {
    resolve: resolveOnce,
    isResolved,
    claim,
  } = createResolveOnce((decision: PermissionDecision) => {
    clearTerminalOnlyAsk()
    getOutsideReadPrompt().closeFor(ctx.toolUseID)
    resolve(decision)
  })
  let userInteracted = false
  let checkmarkTransitionTimer: ReturnType<typeof setTimeout> | undefined
  // Hoisted so onDismissCheckmark (Esc during checkmark window) can also
  // remove the abort listener — not just the timer callback.
  let checkmarkAbortHandler: (() => void) | undefined
  const isTerminalOnlyAsk =
    result.offersBlockOutsideReads === true ||
    hasHostPersonOnlySafetyCheck(result.decisionReason)
  const bridgeRequestId =
    bridgeCallbacks && !isTerminalOnlyAsk ? randomUUID() : undefined
  if (bridgeCallbacks && isTerminalOnlyAsk) {
    markTerminalOnlyAsk()
    ctx.toolUseContext.abortController.signal.addEventListener(
      'abort',
      clearTerminalOnlyAsk,
      { once: true },
    )
  }
  // Hoisted so local/hook/classifier wins can remove the pending channel
  // entry. No "tell remote to dismiss" equivalent — the text sits in your
  // phone, and a stale "yes abc123" after local-resolve falls through
  // tryConsumeReply (entry gone) and gets enqueued as normal chat.
  let channelUnsubscribe: (() => void) | undefined

  const permissionPromptStartTimeMs = Date.now()
  let displayInput = result.updatedInput ?? ctx.input
  let pipePermissionRequestId: string | null = null

  function forgetPipePermission(reason?: string): void {
    notifyPipePermissionCancel(pipePermissionRequestId, reason)
    forgetPipePermissionRequest(pipePermissionRequestId)
    pipePermissionRequestId = null
  }

  function forgetPipePermissionSilently(): void {
    forgetPipePermissionRequest(pipePermissionRequestId)
    pipePermissionRequestId = null
  }

  function abortTaggedPermissionDenial(
    via: 'terminal' | 'client',
    opts?: {
      feedback?: string
      isAbort?: boolean
      contentBlocks?: ContentBlockParam[]
    },
  ): void {
    const sub = !!ctx.toolUseContext.agentId
    const willAbort =
      opts?.isAbort || (!opts?.feedback && !opts?.contentBlocks?.length && !sub)
    if (willAbort && !ctx.toolUseContext.abortController.signal.aborted) {
      ctx.toolUseContext.abortController.abort(
        userPermissionDeniedAbortReason(via),
      )
    }
  }

  function clearClassifierIndicator(): void {
    if (feature('BASH_CLASSIFIER')) {
      ctx.updateQueueItem({ classifierCheckInProgress: false })
    }
  }

  // densable doo — onReprompt + onWin O() dismissAndTeardown (mailbox + IDE).
  // Boxed: the racer callbacks below assign it, and TS would otherwise keep the
  // initial `null` narrowing inside every closure created after this point.
  const permissionDoo: { current: PermissionDooSession | null } = {
    current: null,
  }
  let pendingDooReprompt: PermissionDooReprompt | null = null

  function dismissPermissionDoo(): void {
    permissionDoo.current?.dismissAndTeardown()
    permissionDoo.current = null
  }

  const toolUseConfirm: ToolUseConfirm = {
    assistantMessage: ctx.assistantMessage,
    tool: ctx.tool,
    description,
    input: displayInput,
    toolUseContext: ctx.toolUseContext,
    toolUseID: ctx.toolUseID,
    permissionResult: result,
    permissionPromptStartTimeMs,
    ...(feature('BASH_CLASSIFIER')
      ? {
          classifierCheckInProgress:
            !!result.pendingClassifierCheck &&
            !awaitAutomatedChecksBeforeDialog,
        }
      : {}),
    onUserInteraction() {
      // Called when user starts interacting with the permission dialog
      // (e.g., arrow keys, tab, typing feedback)
      // Hide the classifier indicator since auto-approve is no longer possible
      //
      // Grace period: ignore interactions in the first 200ms to prevent
      // accidental keypresses from canceling the classifier prematurely
      const GRACE_PERIOD_MS = 200
      if (Date.now() - permissionPromptStartTimeMs < GRACE_PERIOD_MS) {
        return
      }
      userInteracted = true
      clearClassifierChecking(ctx.toolUseID)
      clearClassifierIndicator()
    },
    onDismissCheckmark() {
      if (checkmarkTransitionTimer) {
        clearTimeout(checkmarkTransitionTimer)
        checkmarkTransitionTimer = undefined
        if (checkmarkAbortHandler) {
          ctx.toolUseContext.abortController.signal.removeEventListener(
            'abort',
            checkmarkAbortHandler,
          )
          checkmarkAbortHandler = undefined
        }
        ctx.removeFromQueue()
      }
    },
    onAbort() {
      if (!claim()) return
      popQueuedCommandsOnPermissionDeny()
      forgetPipePermission('Permission request was aborted locally in sub.')
      if (bridgeCallbacks && bridgeRequestId) {
        bridgeCallbacks.sendResponse(bridgeRequestId, {
          behavior: 'deny',
          message: 'User aborted',
        })
        bridgeCallbacks.cancelRequest(bridgeRequestId)
      }
      channelUnsubscribe?.()
      dismissPermissionDoo()
      ctx.logCancelled()
      ctx.logDecision(
        { decision: 'reject', source: { type: 'user_abort' } },
        { permissionPromptStartTimeMs },
      )
      abortTaggedPermissionDenial('terminal', { isAbort: true })
      resolveOnce(ctx.cancelAndAbort(undefined, true))
    },
    async onAllow(
      updatedInput,
      permissionUpdates: PermissionUpdate[],
      feedback?: string,
      contentBlocks?: ContentBlockParam[],
    ) {
      if (!claim()) return // atomic check-and-mark before await
      forgetPipePermission('Permission request was approved locally in sub.')

      if (bridgeCallbacks && bridgeRequestId) {
        bridgeCallbacks.sendResponse(bridgeRequestId, {
          behavior: 'allow',
          updatedInput,
          updatedPermissions: permissionUpdates,
        })
        bridgeCallbacks.cancelRequest(bridgeRequestId)
      }
      channelUnsubscribe?.()
      dismissPermissionDoo()

      resolveOnce(
        await ctx.handleUserAllow(
          updatedInput,
          permissionUpdates,
          feedback,
          permissionPromptStartTimeMs,
          contentBlocks,
          result.decisionReason,
          {
            askSuppressesAlwaysAllowRule:
              result.suppressAlwaysAllowRule === true,
          },
        ),
      )
    },
    onReject(feedback?: string, contentBlocks?: ContentBlockParam[]) {
      if (!claim()) return
      popQueuedCommandsOnPermissionDeny()
      forgetPipePermission('Permission request was rejected locally in sub.')

      if (bridgeCallbacks && bridgeRequestId) {
        bridgeCallbacks.sendResponse(bridgeRequestId, {
          behavior: 'deny',
          message: feedback ?? 'User denied permission',
        })
        bridgeCallbacks.cancelRequest(bridgeRequestId)
      }
      channelUnsubscribe?.()
      dismissPermissionDoo()

      ctx.logDecision(
        {
          decision: 'reject',
          source: { type: 'user_reject', hasFeedback: !!feedback },
        },
        { permissionPromptStartTimeMs },
      )
      abortTaggedPermissionDenial('terminal', { feedback, contentBlocks })
      resolveOnce(ctx.cancelAndAbort(feedback, undefined, contentBlocks))
    },
    async recheckPermission() {
      if (isResolved()) return
      const freshResult = await hasPermissionsToUseTool(
        ctx.tool,
        displayInput,
        ctx.toolUseContext,
        ctx.assistantMessage,
        ctx.toolUseID,
      )
      if (freshResult.behavior === 'allow') {
        if (!claim()) return
        forgetPipePermission('Permission request was resolved locally in sub.')
        if (bridgeCallbacks && bridgeRequestId) {
          bridgeCallbacks.cancelRequest(bridgeRequestId)
        }
        channelUnsubscribe?.()
        dismissPermissionDoo()
        ctx.removeFromQueue()
        ctx.logDecision({ decision: 'accept', source: 'config' })
        resolveOnce(ctx.buildAllow(freshResult.updatedInput ?? displayInput))
      }
    },
  }

  const requestDialog = ctx.toolUseContext.requestDialog
  if (requestDialog) {
    // densable doo — open via Bgp/requestDialog; W() handles allow|deny|cancelled
    void Promise.all([
      import('../../../dialog/openPermissionDoo.js'),
      import('../../../dialog/ideDiffEligibility.js'),
      import('../../../dialog/ideDiffRacer.js'),
    ]).then(
      ([
        { startPermissionDoo },
        { getIdeDiffEligibility },
        { startIdeDiffRacer },
      ]) => {
        // Tip dynamic import gap vs densable sync doo: claim may already have
        // won (classifier/bridge/pipe/hook) while modules were loading.
        if (isResolved()) return
        const notifyBridge = (msg: {
          behavior: 'allow' | 'deny'
          updatedInput?: Record<string, unknown>
          updatedPermissions?: PermissionUpdate[]
          message?: string
        }): void => {
          if (!bridgeCallbacks || !bridgeRequestId) return
          if (msg.behavior === 'allow') {
            bridgeCallbacks.sendResponse(bridgeRequestId, {
              behavior: 'allow',
              updatedInput: msg.updatedInput,
              ...(msg.updatedPermissions !== undefined
                ? { updatedPermissions: msg.updatedPermissions }
                : {}),
            })
          } else {
            bridgeCallbacks.sendResponse(bridgeRequestId, {
              behavior: 'deny',
              message: msg.message ?? 'User denied permission',
            })
          }
          bridgeCallbacks.cancelRequest(bridgeRequestId)
        }
        const session = startPermissionDoo({
          requestDialog: requestDialog as never,
          confirm: toolUseConfirm,
          signal: ctx.toolUseContext.abortController.signal,
          notifyBridge,
          onRacersReady: api => {
            // densable foo file arm: odm → idm/Mrf claim racer + addTeardown(closeTab)
            const elig = getIdeDiffEligibility(
              ctx.tool,
              displayInput,
              ctx.toolUseContext,
            )
            if (!elig) return
            const localDisplayOnly =
              (
                toolUseConfirm.permissionResult as {
                  localDisplayOnly?: boolean
                }
              )?.localDisplayOnly === true
            const { closeTab } = startIdeDiffRacer({
              toolUseID: ctx.toolUseID,
              tool: ctx.tool,
              input: displayInput as Record<string, unknown>,
              toolUseContext: ctx.toolUseContext,
              eligibility: elig,
              localDisplayOnly,
              claim,
              dismissAndTeardown: api.dismissAndTeardown,
              notifyBridge: api.notifyBridge,
              resolveAllow: updatedInput => {
                forgetPipePermission('Permission resolved via IDE diff racer')
                channelUnsubscribe?.()
                clearClassifierChecking(ctx.toolUseID)
                clearClassifierIndicator()
                ctx.removeFromQueue()
                void (async () => {
                  resolveOnce(
                    await ctx.handleUserAllow(
                      updatedInput,
                      [],
                      undefined,
                      permissionPromptStartTimeMs,
                    ),
                  )
                })()
              },
              resolveDeny: () => {
                forgetPipePermission('Permission denied via IDE diff racer')
                channelUnsubscribe?.()
                clearClassifierChecking(ctx.toolUseID)
                clearClassifierIndicator()
                ctx.removeFromQueue()
                ctx.logDecision(
                  {
                    decision: 'reject',
                    source: { type: 'user_reject', hasFeedback: false },
                  },
                  { permissionPromptStartTimeMs, input: displayInput },
                )
                abortTaggedPermissionDenial('terminal')
                resolveOnce(ctx.cancelAndAbort(undefined))
              },
            })
            api.addTeardown(closeTab)
          },
        })
        permissionDoo.current = session
        if (pendingDooReprompt) {
          session.onReprompt(pendingDooReprompt)
          pendingDooReprompt = null
        }
        void session.result.then(async dialogResult => {
          if (!claim()) return
          forgetPipePermission(
            dialogResult.behavior === 'cancelled'
              ? 'Permission dialog cancelled'
              : 'Permission dialog resolved via requestDialog',
          )
          channelUnsubscribe?.()
          // densable W() / kdm D: sendResponse then cancelRequest.
          // cancelled is deny + "User aborted", not cancel-only.
          notifyBridgeFromDooResult(
            notifyBridge,
            dialogResult,
            displayInput as Record<string, unknown>,
          )
          clearClassifierChecking(ctx.toolUseID)
          clearClassifierIndicator()
          // densable W() settles the turn; tip queue must clear or REPL keeps
          // a phantom tool-permission after typing-suppress Esc abort.
          ctx.removeFromQueue()
          const outsideReadPrompt = getOutsideReadPrompt()
          outsideReadPrompt.closeFor(ctx.toolUseID)

          switch (dialogResult.behavior) {
            case 'allow': {
              if (
                toolUseConfirm.permissionResult.behavior === 'ask' &&
                toolUseConfirm.permissionResult.offersBlockOutsideReads === true
              ) {
                // densable 2.1.289: one-off Yes sets askAgainOutsideReads and
                // must not latch hasSeen / session answered.
                if (dialogResult.askAgainOutsideReads !== true) {
                  outsideReadPrompt.markAnswered()
                  markSeenAutoModeOutsideReadPrompt()
                }
              }
              resolveOnce(
                await ctx.handleUserAllow(
                  (dialogResult.updatedInput as Record<string, unknown>) ??
                    displayInput,
                  (dialogResult.permissionUpdates as never) ?? [],
                  dialogResult.feedback,
                  permissionPromptStartTimeMs,
                  dialogResult.contentBlocks as never,
                  result.decisionReason,
                  {
                    askSuppressesAlwaysAllowRule:
                      result.suppressAlwaysAllowRule === true,
                  },
                ),
              )
              return
            }
            case 'deny': {
              ctx.logDecision(
                {
                  decision: 'reject',
                  source: {
                    type: 'user_reject',
                    hasFeedback: !!dialogResult.feedback,
                  },
                },
                { permissionPromptStartTimeMs, input: displayInput },
              )
              if (dialogResult.blockOutsideReads === true) {
                popQueuedCommandsOnPermissionDeny()
                const persisted = persistBlockReadsOutsideWorkingDirectories({
                  setSessionToolPermissionContext:
                    ctx.toolUseContext.setSessionToolPermissionContext,
                })
                resolveOnce({
                  behavior: 'deny',
                  message: blockedOutsideReadUserChoiceMessage({
                    saveError: persisted.error?.message,
                    sandboxRefreshed: persisted.sandboxRefreshed,
                  }),
                  decisionReason: {
                    type: 'other',
                    reason:
                      'Reads outside the working directories are blocked (permissions.blockReadsOutsideWorkingDirectories). Add the directory with /add-dir, or remove that setting.',
                  },
                })
                return
              }
              // official W(): DualInk deny without blockOutsideReads, while
              // offersBlockOutsideReads, is ask-again — not cancelAndAbort.
              if (
                toolUseConfirm.permissionResult.behavior === 'ask' &&
                toolUseConfirm.permissionResult.offersBlockOutsideReads === true
              ) {
                resolveOnce(
                  outsideReadAskAgainDecision({
                    feedback: dialogResult.feedback,
                    contentBlocks: dialogResult.contentBlocks as never,
                  }),
                )
                return
              }
              popQueuedCommandsOnPermissionDeny()
              abortTaggedPermissionDenial('terminal', {
                feedback: dialogResult.feedback,
                contentBlocks: dialogResult.contentBlocks as
                  | ContentBlockParam[]
                  | undefined,
              })
              resolveOnce(
                ctx.cancelAndAbort(
                  dialogResult.feedback,
                  undefined,
                  dialogResult.contentBlocks as never,
                ),
              )
              return
            }
            case 'cancelled': {
              popQueuedCommandsOnPermissionDeny()
              ctx.logCancelled()
              ctx.logDecision(
                { decision: 'reject', source: { type: 'user_abort' } },
                { permissionPromptStartTimeMs, input: displayInput },
              )
              if (shouldQueuePermissionBehind(toolUseConfirm)) {
                resolveOnce({
                  behavior: 'ask',
                  message: SUBAGENT_USER_DECLINED_REJECT_MESSAGE,
                })
                return
              }
              abortTaggedPermissionDenial('terminal', { isAbort: true })
              resolveOnce(ctx.cancelAndAbort(undefined, true))
              return
            }
          }
        })
      },
    )
  }

  ctx.pushToQueue(toolUseConfirm)
  let grantWatchStopped = false
  const serverWatchInput = displayInput
  startDesignProjectGrantWatch({
    watch: result.behavior === 'ask' ? result.serverApprovalWatch : undefined,
    context: ctx.toolUseContext,
    signal: ctx.toolUseContext.abortController.signal,
    shouldStop: () => grantWatchStopped || isResolved(),
    isPlanMode: () => {
      try {
        const mode = ctx.toolUseContext.getAppState().toolPermissionContext.mode
        return mode === 'plan'
      } catch {
        return false
      }
    },
    onApproved: () => {
      if (!claim()) return
      logEvent('tengu_feature_ok', {
        feature_name:
          'permission_server_approval_watch' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      forgetPipePermissionSilently()
      clearClassifierChecking(ctx.toolUseID)
      clearClassifierIndicator()
      dismissPermissionDoo()
      ctx.removeFromQueue()
      channelUnsubscribe?.()
      if (bridgeCallbacks && bridgeRequestId) {
        bridgeCallbacks.cancelRequest(bridgeRequestId)
      }
      ctx.logDecision(
        {
          decision: 'accept',
          source: { type: 'user', permanent: false },
        },
        { permissionPromptStartTimeMs },
      )
      resolveOnce(
        ctx.buildAllow({
          ...serverWatchInput,
          __projectGrantServerObserved: true,
        }),
      )
    },
  })
  pipePermissionRequestId = tryRelayPipePermissionRequest(
    toolUseConfirm,
    response => {
      if (!claim()) return
      forgetPipePermissionSilently()
      clearClassifierChecking(ctx.toolUseID)
      clearClassifierIndicator()
      dismissPermissionDoo()
      ctx.removeFromQueue()
      channelUnsubscribe?.()
      if (bridgeCallbacks && bridgeRequestId) {
        bridgeCallbacks.cancelRequest(bridgeRequestId)
      }

      if (response.behavior === 'allow') {
        void (async () => {
          if (response.permissionUpdates?.length) {
            // densable 2.1.235 #12 — strip bare whole-tool allows on pipe accept.
            const finalInput = response.updatedInput ?? displayInput
            const shouldStrip =
              ctx.tool.suppressesAlwaysAllowRule?.(finalInput) === true ||
              result.suppressAlwaysAllowRule === true
            const updates = shouldStrip
              ? stripWholeToolGrantsForAsk(
                  response.permissionUpdates,
                  ctx.tool,
                  ctx.toolUseContext.getAppState().toolPermissionContext,
                )
              : response.permissionUpdates
            void ctx.persistPermissions(updates)
          }
          ctx.logDecision(
            {
              decision: 'accept',
              source: {
                type: 'user',
                permanent: !!response.permissionUpdates?.length,
              },
            },
            { permissionPromptStartTimeMs },
          )
          resolveOnce(
            ctx.buildAllow(response.updatedInput ?? displayInput, {
              acceptFeedback: response.feedback,
              contentBlocks: response.contentBlocks,
            }),
          )
        })()
      } else {
        popQueuedCommandsOnPermissionDeny()
        ctx.logDecision(
          {
            decision: 'reject',
            source: {
              type: 'user_reject',
              hasFeedback: !!response.feedback,
            },
          },
          { permissionPromptStartTimeMs },
        )
        abortTaggedPermissionDenial('client', {
          feedback: response.feedback,
          contentBlocks: response.contentBlocks,
        })
        resolveOnce(
          ctx.cancelAndAbort(
            response.feedback,
            undefined,
            response.contentBlocks,
          ),
        )
      }
    },
  )

  // Race 4: Bridge permission response from CCR (claude.ai)
  // When the bridge is connected, send the permission request to CCR and
  // subscribe for a response. Whichever side (CLI or CCR) responds first
  // wins via claim().
  //
  // All tools are forwarded — CCR's generic allow/deny modal handles any
  // tool, and can return `updatedInput` when it has a dedicated renderer
  // (e.g. plan edit). Tools whose local dialog injects fields (ReviewArtifact
  // `selected`, AskUserQuestion `answers`) tolerate the field being missing
  // so generic remote approval degrades gracefully instead of throwing.
  if (bridgeCallbacks && bridgeRequestId) {
    // Official 2.1.326 #254 & #325: include resolved Chrome site name on
    // Claude-in-Chrome asks and forward suppressAlwaysAllowRule.
    const suppressAlwaysAllow = shouldSuppressAlwaysAllowRule(
      ctx.toolUseContext,
      result.suppressAlwaysAllowRule === true ||
        ctx.tool.suppressesAlwaysAllowRule?.(displayInput) === true,
    )
    const chromeSite = ctx.tool.name.startsWith('mcp__claude-in-chrome__')
      ? resolveChromeSiteForPermissionPrompt(ctx.toolUseID, displayInput)
      : undefined
    // densable: bridge summary uses full-strength `pp` (redactSecrets).
    bridgeCallbacks.sendRequest(
      bridgeRequestId,
      ctx.tool.name,
      displayInput,
      ctx.toolUseID,
      redactSecrets(description),
      result.suggestions,
      result.blockedPath,
      suppressAlwaysAllow || undefined,
      chromeSite,
      ctx.toolUseContext.agentId,
    )

    const signal = ctx.toolUseContext.abortController.signal
    const unsubscribe = bridgeCallbacks.onResponse(
      bridgeRequestId,
      response => {
        if (
          isBridgePermissionToolNameMismatch(
            response.toolName,
            ctx.tool.name,
            bridgeRequestId,
          )
        ) {
          return
        }
        if (!claim()) return // Local user/hook/classifier already responded
        forgetPipePermission(
          'Permission request was resolved by bridge before pipe response.',
        )
        signal.removeEventListener('abort', unsubscribe)
        clearClassifierChecking(ctx.toolUseID)
        clearClassifierIndicator()
        dismissPermissionDoo()
        ctx.removeFromQueue()
        channelUnsubscribe?.()

        if (response.behavior === 'allow') {
          let appliedUpdatesCount = 0
          if (response.updatedPermissions?.length) {
            // Official 2.1.326 #325 & densable 2.1.235 #12: filter bridge
            // "always allow" permission updates and strip bare whole-tool grants.
            const finalInput = response.updatedInput ?? displayInput
            const shouldStrip = shouldSuppressAlwaysAllowRule(
              ctx.toolUseContext,
              ctx.tool.suppressesAlwaysAllowRule?.(finalInput) === true ||
                result.suppressAlwaysAllowRule === true,
            )
            const filtered = filterBridgeAlwaysAllowUpdates(
              response.updatedPermissions,
              {
                suppressAlwaysAllowRule: shouldStrip,
                hasNonClassifierApprovableSafetyCheck:
                  hasNonClassifierApprovableSafetyCheckReason(
                    result.decisionReason,
                  ),
                allowedSuggestions: result.suggestions,
              },
            )
            const updates = shouldStrip
              ? stripWholeToolGrantsForAsk(
                  filtered,
                  ctx.tool,
                  ctx.toolUseContext.getAppState().toolPermissionContext,
                )
              : filtered
            appliedUpdatesCount = updates.length
            if (updates.length > 0) {
              void ctx.persistPermissions(updates)
            }
          }
          ctx.logDecision(
            {
              decision: 'accept',
              source: {
                type: 'user',
                permanent: appliedUpdatesCount > 0,
              },
            },
            { permissionPromptStartTimeMs },
          )
          resolveOnce(ctx.buildAllow(response.updatedInput ?? displayInput))
        } else {
          ctx.logDecision(
            {
              decision: 'reject',
              source: {
                type: 'user_reject',
                hasFeedback: !!response.message,
              },
            },
            { permissionPromptStartTimeMs },
          )
          abortTaggedPermissionDenial('client', {
            feedback: response.message,
          })
          resolveOnce(ctx.cancelAndAbort(response.message))
        }
      },
      ctx.tool.name,
      ctx.toolUseContext.agentId,
    )

    signal.addEventListener('abort', unsubscribe, { once: true })
  }

  // Channel permission relay — races alongside the bridge block above. Send a
  // permission prompt to every active channel (Telegram, iMessage, etc.) via
  // its MCP send_message tool, then race the reply against local/bridge/hook/
  // classifier. The inbound "yes abc123" is intercepted in the notification
  // handler (useManageMCPConnections.ts) BEFORE enqueue, so it never reaches
  // Claude as a conversation turn.
  //
  // Unlike the bridge block, this still guards on `requiresUserInteraction` —
  // channel replies are pure yes/no with no `updatedInput` path. In practice
  // the guard is dead code today: all three `requiresUserInteraction` tools
  // (ExitPlanMode, AskUserQuestion, ReviewArtifact) return `isEnabled()===false`
  // when channels are configured, so they never reach this handler.
  //
  // Fire-and-forget send: if callTool fails (channel down, tool missing),
  // the subscription never fires and another racer wins. Graceful degradation
  // — the local dialog is always there as the floor.
  if (
    (feature('KAIROS') || feature('KAIROS_CHANNELS')) &&
    channelCallbacks &&
    !ctx.tool.requiresUserInteraction?.()
  ) {
    const channelRequestId = shortRequestId(ctx.toolUseID)
    const allowedChannels = getAllowedChannels()
    const channelClients = filterPermissionRelayClients(
      ctx.toolUseContext.getAppState().mcp.clients,
      name => findChannelEntry(name, allowedChannels) !== undefined,
      name => channelCallbacks.isServerRegistered(name),
    )

    if (channelClients.length > 0) {
      // Outbound is structured too (Kenneth's symmetry ask) — server owns
      // message formatting for its platform (Telegram markdown, iMessage
      // rich text, Discord embed). CC sends the RAW parts; server composes.
      // The old callTool('send_message', {text,content,message}) triple-key
      // hack is gone — no more guessing which arg name each plugin takes.
      const params: ChannelPermissionRequestParams = {
        request_id: channelRequestId,
        tool_name: ctx.tool.name,
        // densable: channel description uses display redact `tAt`.
        description: redactSecretsForDisplay(description),
        input_preview: truncateForPreview(displayInput),
      }
      const channelContext = getLatestChannelContextHint(
        ctx.toolUseContext.messages,
      )
      if (channelContext?.sourceServer || channelContext?.chatId) {
        params.channel_context = {
          ...(channelContext.sourceServer && {
            source_server: channelContext.sourceServer,
          }),
          ...(channelContext.chatId && { chat_id: channelContext.chatId }),
        }
      }

      for (const client of channelClients) {
        if (client.type !== 'connected') continue // refine for TS
        void client.client
          .notification({
            method: CHANNEL_PERMISSION_REQUEST_METHOD,
            params,
          })
          .catch(e => {
            logForDebugging(
              `Channel permission_request failed for ${client.name}: ${errorMessage(e)}`,
              { level: 'error' },
            )
          })
      }

      const channelSignal = ctx.toolUseContext.abortController.signal
      // Wrap so BOTH the map delete AND the abort-listener teardown happen
      // at every call site. The 6 channelUnsubscribe?.() sites after local/
      // hook/classifier wins previously only deleted the map entry — the
      // dead closure stayed registered on the session-scoped abort signal
      // until the session ended. Not a functional bug (Map.delete is
      // idempotent), but it held the closure alive.
      const mapUnsub = channelCallbacks.onResponse(
        channelRequestId,
        response => {
          if (!claim()) return // Another racer won
          forgetPipePermission(
            'Permission request was resolved by channel before pipe response.',
          )
          channelUnsubscribe?.() // both: map delete + listener remove
          clearClassifierChecking(ctx.toolUseID)
          clearClassifierIndicator()
          dismissPermissionDoo()
          ctx.removeFromQueue()
          // Bridge is the other remote — tell it we're done.
          if (bridgeCallbacks && bridgeRequestId) {
            bridgeCallbacks.cancelRequest(bridgeRequestId)
          }

          if (response.behavior === 'allow') {
            ctx.logDecision(
              {
                decision: 'accept',
                source: { type: 'user', permanent: false },
              },
              { permissionPromptStartTimeMs },
            )
            resolveOnce(ctx.buildAllow(displayInput))
          } else {
            ctx.logDecision(
              {
                decision: 'reject',
                source: { type: 'user_reject', hasFeedback: false },
              },
              { permissionPromptStartTimeMs },
            )
            resolveOnce(
              ctx.cancelAndAbort(`Denied via channel ${response.fromServer}`),
            )
          }
        },
      )
      channelUnsubscribe = () => {
        mapUnsub()
        channelSignal.removeEventListener('abort', channelUnsubscribe!)
      }

      channelSignal.addEventListener('abort', channelUnsubscribe, {
        once: true,
      })
    }
  }

  // Skip hooks if they were already awaited in the coordinator branch above
  if (!awaitAutomatedChecksBeforeDialog) {
    // Execute PermissionRequest hooks asynchronously.
    // densable tnf/L4n: allow+updatedInput that still asks → reprompt
    // (close IDE tab via remount + claim gate); do NOT claim/resolve.
    void (async () => {
      if (isResolved()) return
      const currentAppState = ctx.toolUseContext.getAppState()
      const hookDecision = await ctx.runHooks(
        currentAppState.toolPermissionContext.mode,
        result.suggestions,
        result.updatedInput,
        permissionPromptStartTimeMs,
        {
          askSuppressesAlwaysAllowRule: result.suppressAlwaysAllowRule === true,
        },
      )
      if (!hookDecision) return
      if (isPermissionHookReprompt(hookDecision)) {
        // densable tnf/L4n onReprompt: abort dialog+IDE racers, rebuild. Do NOT claim.
        // Gold q() sets ue so a website grant no longer accepts this card.
        grantWatchStopped = true
        if (isResolved()) return
        forgetPipePermission(
          'Permission request was rewritten by hook; re-prompting.',
        )
        if (bridgeCallbacks && bridgeRequestId) {
          bridgeCallbacks.cancelRequest(bridgeRequestId)
        }
        // Official 2.1.326 #94 / #325: once the bridge request is cancelled for
        // a hook reprompt, the prompt can only be answered in the terminal.
        if (bridgeCallbacks) {
          markTerminalOnlyAsk()
          ctx.toolUseContext.abortController.signal.addEventListener(
            'abort',
            clearTerminalOnlyAsk,
            { once: true },
          )
        }
        channelUnsubscribe?.()
        clearClassifierChecking(ctx.toolUseID)
        clearClassifierIndicator()
        displayInput = hookDecision.finalInput
        ctx.updateQueueItem({
          input: hookDecision.finalInput,
          permissionResult: hookDecision.reprompted,
          description: hookDecision.reprompted.message || description,
        })
        const reprompt = {
          finalInput: hookDecision.finalInput,
          permissionResult: hookDecision.reprompted,
          description: hookDecision.reprompted.message || description,
        }
        if (permissionDoo.current) permissionDoo.current.onReprompt(reprompt)
        else pendingDooReprompt = reprompt
        return
      }
      if (!claim()) return
      forgetPipePermission(
        'Permission request was resolved by hook before pipe response.',
      )
      if (bridgeCallbacks && bridgeRequestId) {
        bridgeCallbacks.cancelRequest(bridgeRequestId)
      }
      channelUnsubscribe?.()
      dismissPermissionDoo()
      ctx.removeFromQueue()
      resolveOnce(hookDecision)
    })()
  }

  // Execute bash classifier check asynchronously (if applicable)
  if (
    feature('BASH_CLASSIFIER') &&
    result.pendingClassifierCheck &&
    ctx.tool.name === BASH_TOOL_NAME &&
    !awaitAutomatedChecksBeforeDialog
  ) {
    // UI indicator for "classifier running" — set here (not in
    // toolExecution.ts) so commands that auto-allow via prefix rules
    // don't flash the indicator for a split second before allow returns.
    setClassifierChecking(ctx.toolUseID)
    void executeAsyncClassifierCheck(
      result.pendingClassifierCheck,
      ctx.toolUseContext.abortController.signal,
      ctx.toolUseContext.options.isNonInteractiveSession,
      {
        shouldContinue: () => !isResolved() && !userInteracted,
        onComplete: () => {
          clearClassifierChecking(ctx.toolUseID)
          clearClassifierIndicator()
        },
        onAllow: decisionReason => {
          if (!claim()) return
          forgetPipePermission(
            'Permission request was auto-approved before pipe response.',
          )
          if (bridgeCallbacks && bridgeRequestId) {
            bridgeCallbacks.cancelRequest(bridgeRequestId)
          }
          channelUnsubscribe?.()
          clearClassifierChecking(ctx.toolUseID)
          dismissPermissionDoo()

          const matchedRule =
            decisionReason.type === 'classifier'
              ? (decisionReason.reason.match(
                  /^Allowed by prompt rule: "(.+)"$/,
                )?.[1] ?? decisionReason.reason)
              : undefined

          // Show auto-approved transition with dimmed options
          if (feature('TRANSCRIPT_CLASSIFIER')) {
            ctx.updateQueueItem({
              classifierCheckInProgress: false,
              classifierAutoApproved: true,
              classifierMatchedRule: matchedRule,
            })
          }

          if (
            feature('TRANSCRIPT_CLASSIFIER') &&
            decisionReason.type === 'classifier'
          ) {
            if (decisionReason.classifier === 'auto-mode') {
              setYoloClassifierApproval(ctx.toolUseID, decisionReason.reason)
            } else if (matchedRule) {
              setClassifierApproval(ctx.toolUseID, matchedRule)
            }
          }

          ctx.logDecision(
            { decision: 'accept', source: { type: 'classifier' } },
            { permissionPromptStartTimeMs },
          )
          resolveOnce(ctx.buildAllow(displayInput, { decisionReason }))

          // Keep checkmark visible, then remove dialog.
          // 3s if terminal is focused (user can see it), 1s if not.
          // User can dismiss early with Esc via onDismissCheckmark.
          const signal = ctx.toolUseContext.abortController.signal
          checkmarkAbortHandler = () => {
            if (checkmarkTransitionTimer) {
              clearTimeout(checkmarkTransitionTimer)
              checkmarkTransitionTimer = undefined
              // Sibling Bash error can fire this (StreamingToolExecutor
              // cascades via siblingAbortController) — must drop the
              // cosmetic ✓ dialog or it blocks the next queued item.
              ctx.removeFromQueue()
            }
          }
          const checkmarkMs = getTerminalFocused() ? 3000 : 1000
          checkmarkTransitionTimer = setTimeout(() => {
            checkmarkTransitionTimer = undefined
            if (checkmarkAbortHandler) {
              signal.removeEventListener('abort', checkmarkAbortHandler)
              checkmarkAbortHandler = undefined
            }
            ctx.removeFromQueue()
          }, checkmarkMs)
          signal.addEventListener('abort', checkmarkAbortHandler, {
            once: true,
          })
        },
      },
    ).catch(error => {
      // Log classifier API errors for debugging but don't propagate them as interruptions
      // These errors can be network failures, rate limits, or model issues - not user cancellations
      logForDebugging(`Async classifier check failed: ${errorMessage(error)}`, {
        level: 'error',
      })
    })
  }
}

// --

export { handleInteractivePermission }
export type { InteractivePermissionParams }

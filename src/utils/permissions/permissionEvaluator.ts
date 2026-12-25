import { feature } from 'bun:bundle'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type {
  PermissionDecision,
  PermissionAllowDecision,
  PermissionDecisionReason,
} from './PermissionResult.js'
import { isBroadRule, isClassifyAllShellEnabled } from './broadRuleFilter.js'
import {
  extractFileEditTargetPath,
  isPathReferencedBySecurityHook,
  isRecursiveDeleteToolCall,
} from './hookScriptPaths.js'
import { permissionRuleValueFromString } from './permissionRuleParser.js'
import {
  getRemoteNativeToolCheck,
  runEvaluatingLocalPermissionFloor,
  REMOTE_CHECK_DOES_NOT_DECIDE,
  recordRemoteNativeToolLocallyChecked,
} from '../toolCreateRuntime.js'
import type { Tool } from '../../Tool.js'
import { getToolPermissionContextFromLayers } from '../../engine/permissionLayerReaders.js'
import {
  getEffectivePermissionMode,
  isChromeFamilyClassifierEligible,
  chromeCommandBypassesDontAsk,
} from './mcpPermissionMode.js'
import {
  SERVER_HELD_CLASSIFIER_REASON,
  getAutoModeShellRerouteSource,
  hasAnySafetyCheck,
  shouldHoldConsecutiveDenials,
  formatNonInteractiveAskCauseMessage,
  isClassifierRoutedSafetyCheck,
  hasBypassImmuneNonClassifierAlsoBreaker,
  isServerHeldClassifierAsk,
  pluginOriginCaller,
  autoModeHasDenyRules,
  hasClassifierRoutedSafetyCheck,
  isDesktopForwardSkipClassifier,
} from './nhoGates.js'
import {
  recordSuccess,
  createDenialTrackingState,
  recordDenial,
} from './denialTracking.js'
import {
  consumeAutoModePostTurnAllowance,
  enqueueBlockedAutoModeOffer,
} from './blockedActionOffer.js'
import { findXargsDirectAllowHint } from './shellRuleMatching.js'
import { getRuleByContentsForToolName } from './ruleMatching.js'
import {
  applyHookRewritesToMessages,
  didAnyHookRewriteInAssistantTurn,
} from './hookRewriteState.js'
import {
  DONT_ASK_REJECT_MESSAGE,
  AUTO_REJECT_MESSAGE,
  buildClassifierUnavailableMessage,
  buildYoloRejectionMessage,
} from '../messages.js'
import { isAutoModeOrPlanActingAsAuto } from './outsideReads.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../../services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from '../../services/analytics/metadata.js'
import {
  isChromeMcpReadOnlyTool,
  isChromeMcpSafeForAutoMode,
} from '../claudeInChrome/chromeMcpReadOnly.js'
import { getToolNameForPermissionCheck } from '../../services/mcp/mcpStringUtils.js'
import { shouldHoldConnectorApprovalWhilePluginsLoading } from '../../services/mcp/config.js'
import { workflowNeedsUsageConsentPrompt } from './workflowUsageConsent.js'
import { ASK_USER_QUESTION_TOOL_NAME } from 'src/tools/AskUserQuestionTool/prompt.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { POWERSHELL_TOOL_NAME } from 'src/tools/PowerShellTool/toolName.js'
import { logForDebugging } from '../debug.js'
import { REPL_TOOL_NAME } from 'src/tools/REPLTool/constants.js'
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import { SEND_MESSAGE_TOOL_NAME } from 'src/tools/SendMessageTool/constants.js'
import {
  shouldGateEditClassification,
  resolveSameTurnSiblingContext,
} from './autoModeFlags.js'
import { isInProtectedNamespace } from '../envUtils.js'
import { AbortError } from '../errors.js'
import { APIUserAbortError } from '@anthropic-ai/sdk'
import {
  isThirdPartyServerClassifierRefused,
  getTotalInputTokens,
  getTotalOutputTokens,
  getTotalCacheReadInputTokens,
  getTotalCacheCreationInputTokens,
  addToTurnClassifierDuration,
} from '../../bootstrap/state.js'
import {
  CLASSIFIER_BILLING_NOTICE_CANCELLED,
  CLASSIFIER_BILLING_NOTICE_HELD,
  promptAutoModeServerFallbackNotice,
} from '../../services/api/autoModeServerFallbackNotice.js'
import { AUTO_MODE_NO_CHECK_IN_SESSION_REASON } from './autoModeState.js'
import {
  filterClassifierDisallowedTools,
  formatActionForClassifier,
  classifyYoloAction,
  leavesAutoModeUnchecked,
  mergeSubagentParentMessagesForClassifier,
} from './yoloClassifier.js'
import {
  setClassifierChecking,
  clearClassifierChecking,
} from '../classifierApprovals.js'
import { calculateCostFromTokens } from '../modelCost.js'
import {
  resolveHandbackClassifierFlagResult,
  stashHandbackClassifierResult,
} from '../handbackClassifierResult.js'
import {
  type AutoModeFallbackSurface,
  type AutoModeSafetyCheckFailureEnvironment,
  buildAutoModeInPlaceOfClassifierDecision,
  buildAutoModeShellReviewDecision,
  SERVER_CALL_UNAVAILABLE_INPUT_TOO_LONG,
  formatAutoModeNoServerCheckNotice,
  formatAutoModeSafetyCheckRefusedDiagnostic,
  isConsecutiveUnavailableErrorKind,
  holdOnAutoModeUnavailable,
  denyAutoModeUnavailableStop,
  formatServerUnavailableInputTooLongDetail,
} from './autoModeUnavailable.js'
import { shouldAskBeforeClaudeAiConnectorToolUse } from '../../services/mcp/officialClaudeAiConnector.js'
import { describeClassifierGatewayHost } from '../../services/api/autoModeServerFallbackNotice.js'
import {
  isAutoModeServerEnabled,
  isFirstPartyBehindLlmGateway,
} from '../../services/api/autoModeClassifierTransport.js'
import { getAPIProvider } from '../model/providers.js'
import {
  detachedLetGoPermissionDeny,
  persistDenialState,
  persistDenialStateUnlessHeld,
  requestClassifierOverflowCompact,
  TRANSCRIPT_TOO_LONG_REASON,
  TRANSCRIPT_TOO_LONG_COMPACT_REASON,
  handleDenialLimitExceeded,
  askIsHeldForQueuedMessage,
  HELD_FOR_QUEUED_MESSAGE_TOOL_RESULT,
  HELD_FOR_QUEUED_MESSAGE_DECISION_REASON,
} from './pipelineState.js'
import {
  evaluatePermissionWithToolCheck,
  hasAsksNoHost,
} from './toolCheckEvaluation.js'
import {
  hasPermissionsToUseToolInner,
  runPermissionRequestHooksForHeadlessAgent,
} from './ruleEvaluation.js'
import {
  createPermissionRequestMessage,
  getEffectiveToolPermissionContext,
  toolAlwaysAllowedRule,
  avoidsPromptsByNature,
  isPermissionContextAutoMode,
  findSafetyCheckDecision,
  isPlanModeWriteFloorForMcpServerPolicy,
  isMcpServerPolicyAskReason,
  hasMatchedAskRule,
  getAutoModeDenialAllowRuleToolName,
} from './ruleMatching.js'
import {
  type PriorRefusalEscalationKind,
  hasPersonDeclinedInTurn,
  isNonMcpReadOnlyToolCall,
  applyPriorRefusalOrSafetyCheckEscalation,
  applyFirstFileSendGuard,
  type FirstFileSendQuestion,
  mustAskPersonForPermission,
  formatReplScriptSendMessageRefused,
  formatReplScriptAgentRefused,
  REPL_SCRIPT_REWRITE_REFUSED_MESSAGE,
  containsCodeModeUnicodeEscape,
  REPL_SCRIPT_ESCAPE_REFUSED_MESSAGE,
} from './safetyGuards.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const classifierDecisionModule = feature('TRANSCRIPT_CLASSIFIER')
  ? (require('./classifierDecision.js') as typeof import('./classifierDecision.js'))
  : null

export const evaluateToolPermission: CanUseToolFn = async (
  tool,
  input,
  context,
  assistantMessage,
  toolUseID,
  forceDecision,
): Promise<PermissionDecision> => {
  const letGoDeny = detachedLetGoPermissionDeny(toolUseID)
  if (letGoDeny) return letGoDeny

  const evalContext =
    toolUseID && context.toolUseId !== toolUseID
      ? { ...context, toolUseId: toolUseID }
      : context

  const rawResult =
    forceDecision !== undefined
      ? forceDecision
      : await evaluatePermissionWithToolCheck({
          tool,
          input,
          context: evalContext,
          toolUseID,
          evaluate: () => {
            const evaluateHere = (
              effectiveInput: { [key: string]: unknown } = input,
            ) => hasPermissionsToUseToolInner(tool, effectiveInput, evalContext)
            const remoteCheck = getRemoteNativeToolCheck(
              evalContext.session,
              tool.name,
            )
            if (remoteCheck === undefined) {
              return runEvaluatingLocalPermissionFloor(() => evaluateHere())
            }
            return remoteCheck({
              tool,
              input,
              context: evalContext,
              toolUseID,
              evaluateHere,
            }).then(decision => {
              if (decision !== REMOTE_CHECK_DOES_NOT_DECIDE) {
                if (
                  decision.behavior === 'allow' &&
                  evalContext.hookAskFloor === true
                ) {
                  return {
                    behavior: 'ask' as const,
                    message: createPermissionRequestMessage(tool.name),
                    ...(decision.updatedInput !== undefined
                      ? { updatedInput: decision.updatedInput }
                      : {}),
                    decisionReason: {
                      type: 'other' as const,
                      reason: 'hookAskFloor',
                    },
                  }
                }
                return decision
              }
              recordRemoteNativeToolLocallyChecked(
                evalContext.session,
                toolUseID,
              )
              return runEvaluatingLocalPermissionFloor(() => evaluateHere())
            })
          },
        })

  // Official 2.1.331 `Ijn` + `HVo` + `S_t`: if a person declined an earlier
  // action in the same turn (`queryTracking.chainId`), escalate subsequent
  // non-read-only actions to require explicit human approval (`KJr`/`VJr`).
  // Evaluate read-only status against the post-rewrite `updatedInput` so a
  // remote/tool rewrite from a read-only command to a mutating one cannot
  // bypass after-a-no escalation.
  const effectiveInputForEscalation =
    rawResult.behavior !== 'deny' && rawResult.updatedInput !== undefined
      ? rawResult.updatedInput
      : input
  const priorRefusalEscalation: PriorRefusalEscalationKind =
    forceDecision === undefined &&
    hasPersonDeclinedInTurn(evalContext) &&
    !isNonMcpReadOnlyToolCall(tool, effectiveInputForEscalation)
      ? 'afterANo'
      : false
  const escalatedResult =
    priorRefusalEscalation !== false
      ? applyPriorRefusalOrSafetyCheckEscalation(
          tool,
          rawResult,
          evalContext,
          toolUseID,
          priorRefusalEscalation,
          false,
          'ask',
        )
      : rawResult
  // Official 2.1.331 `xki` / `Vks`: enforce connector first-file-send & TOCTOU
  // argument verification when a tool declares `firstFileSend`.
  let result: PermissionDecision =
    'firstFileSend' in tool
      ? applyFirstFileSendGuard(
          tool as Tool & {
            firstFileSend?: (
              inp: { [key: string]: unknown },
              checked: unknown,
              session?: unknown,
            ) => { question?: FirstFileSendQuestion } | undefined
          },
          input,
          escalatedResult,
          undefined,
          evalContext,
        )
      : escalatedResult

  // Official 2.1.337 (#217 `jei` in `chunk-872997pb.js@5252605,@5366924`):
  // When the server/auto-mode classifier (or `classifyAllShell`) is active and
  // Bash/Monitor/PowerShell was auto-allowed solely via sandbox or the
  // read-only allowlist, reroute through the classifier with
  // `SERVER_HELD_CLASSIFIER_REASON` + `reroutedFrom: 'sandbox' | 'readOnly'`.
  if (result.behavior === 'allow' && feature('TRANSCRIPT_CLASSIFIER')) {
    const layeredCtx = getToolPermissionContextFromLayers(context)
    const effectiveMode = getEffectivePermissionMode(tool, layeredCtx)
    const reroutedFrom = getAutoModeShellRerouteSource(tool.name, result)
    if (
      reroutedFrom !== undefined &&
      layeredCtx.servedCall !== true &&
      (isAutoModeServerEnabled(effectiveMode) ||
        (isClassifyAllShellEnabled() &&
          isAutoModeOrPlanActingAsAuto(effectiveMode)))
    ) {
      result = {
        behavior: 'ask',
        message: createPermissionRequestMessage(tool.name),
        ...(result.updatedInput !== undefined && {
          updatedInput: result.updatedInput,
        }),
        decisionReason: {
          type: 'other',
          reason: SERVER_HELD_CLASSIFIER_REASON,
          reroutedFrom,
          replaces: result.decisionReason,
        } as PermissionDecisionReason,
      }
    }
  }

  // Official 2.1.340 (#166): In auto mode, browser and simulator MCP server
  // actions (e.g. Playwright clicks, iOS/Android simulator MCP tools) must NOT
  // short-circuit via user `allow` rules ahead of the auto-mode safety classifier.
  if (result.behavior === 'allow' && feature('TRANSCRIPT_CLASSIFIER')) {
    const layeredCtxForBrowser = getToolPermissionContextFromLayers(context)
    const effectiveModeForBrowser = getEffectivePermissionMode(
      tool,
      layeredCtxForBrowser,
    )
    const isBrowserSimMcp =
      /^mcp__(?:[^_]*?(?:playwright|puppeteer|browser|chrome|selenium|cypress|webdriver|ios[-_]?sim|android[-_]?sim|simulator|emulator|mobile|appium|xcuitest|idb)[^_]*?)__/i.test(
        tool.name,
      )
    if (
      isBrowserSimMcp &&
      isAutoModeOrPlanActingAsAuto(effectiveModeForBrowser) &&
      result.decisionReason?.type === 'rule'
    ) {
      result = {
        behavior: 'ask',
        message: createPermissionRequestMessage(tool.name),
        ...(result.updatedInput !== undefined && {
          updatedInput: result.updatedInput,
        }),
        decisionReason: {
          type: 'other',
          reason:
            'Browser and simulator MCP actions are reviewed by the auto mode safety classifier even when an allow rule matches',
        },
      }
    }
  }

  // Official 2.1.336-337 (#217): Bash/PowerShell calls carrying `allowed_domains`
  // or compound/network commands under shell review in auto mode must flow
  // through the auto-mode safety classifier rather than fast-pathing past it.
  if (
    result.behavior === 'allow' &&
    (tool.name === 'Bash' || tool.name === POWERSHELL_TOOL_NAME) &&
    feature('TRANSCRIPT_CLASSIFIER')
  ) {
    const allowedDomains = (input as { allowed_domains?: unknown })
      .allowed_domains
    const hasAllowedDomains =
      Array.isArray(allowedDomains) && allowedDomains.length > 0
    const commandStr =
      typeof (input as { command?: unknown }).command === 'string'
        ? (input as { command: string }).command
        : undefined
    const layeredCtx = getToolPermissionContextFromLayers(context)
    const effectiveMode = getEffectivePermissionMode(tool, layeredCtx)
    if (
      effectiveMode === 'auto' &&
      (hasAllowedDomains ||
        (isClassifyAllShellEnabled() && commandStr !== undefined))
    ) {
      const shellReview = buildAutoModeShellReviewDecision({
        toolName: tool.name,
        hasAllowedDomains,
        command: commandStr,
        updatedInput:
          (result.updatedInput as Record<string, unknown> | undefined) ??
          (input as Record<string, unknown>),
      })
      if (shellReview !== null) {
        result = shellReview as PermissionDecision
      }
    }
  }

  // Reset consecutive denials on any allowed tool use in auto mode.
  // This ensures that a successful tool use (even one auto-allowed by rules)
  // breaks the consecutive denial streak.
  if (result.behavior === 'allow') {
    const appState = context.getAppState()
    // densable bn: sticky permission_mode layers affect auto-mode bookkeeping
    const layeredPermissionContext = getToolPermissionContextFromLayers(context)
    // gold NHo @185578200: XH(e, me(D))==="auto" — consecutive-denial reset
    // uses effective mode, not session mode (MCP override default must not
    // clear the streak).
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      const currentDenialState =
        context.localDenialTracking ?? appState.denialTracking
      if (
        getEffectivePermissionMode(tool, layeredPermissionContext) === 'auto' &&
        currentDenialState &&
        currentDenialState.consecutiveDenials > 0 &&
        !shouldHoldConsecutiveDenials(context)
      ) {
        const newDenialState = recordSuccess(currentDenialState)
        persistDenialState(context, newDenialState)
      }
    }
    return result
  }

  // Apply dontAsk mode transformation: convert 'ask' to 'deny'
  // This is done at the end so it can't be bypassed by early returns
  if (result.behavior === 'ask') {
    const appState = context.getAppState()
    // densable bn + #1703 u$r: sticky permission layers + denyInsteadOfPrompting
    const layeredPermissionContext = getEffectiveToolPermissionContext(context)

    // gold NHo @185579131: xe=XH(e,Ee) once; dontAsk uses xe not session mode.
    // Official snt(): chrome classifier floor / per-server overrides demote
    // elevated modes. Only the *effective* mode may enter auto / dontAsk paths.
    const effectiveModeForAuto = getEffectivePermissionMode(
      tool,
      layeredPermissionContext,
    )
    // gold NHo Fe @185578925: xHo && (chrome-metadata OR Ale).
    // Metadata host: Preview/Browser s8t `hostHandlesOriginConsent` /
    // chrome `domainAllowed`. Ale = toolAlwaysAllowedRule.
    const chromeAlwaysAllowAuto = feature('TRANSCRIPT_CLASSIFIER')
      ? isChromeFamilyClassifierEligible(tool, layeredPermissionContext) &&
        (chromeCommandBypassesDontAsk(result) ||
          toolAlwaysAllowedRule(layeredPermissionContext, tool) !== null)
      : false
    if (effectiveModeForAuto === 'dontAsk' && !chromeAlwaysAllowAuto) {
      const baseDenyMsg = DONT_ASK_REJECT_MESSAGE(tool.name)
      const xargsHint =
        tool.name === BASH_TOOL_NAME &&
        typeof (input as { command?: unknown })?.command === 'string'
          ? findXargsDirectAllowHint(
              (input as { command: string }).command,
              getRuleByContentsForToolName(
                layeredPermissionContext,
                BASH_TOOL_NAME,
                'allow',
              ).keys(),
            )
          : null
      return {
        behavior: 'deny',
        decisionReason: {
          type: 'mode',
          mode: 'dontAsk',
        },
        message: xargsHint ? `${baseDenyMsg}\n${xargsHint}` : baseDenyMsg,
      }
    }
    // Apply auto mode: use AI classifier instead of prompting user
    // Check this BEFORE shouldAvoidPermissionPrompts so classifiers work in headless mode.
    // gold NHo @185579131: xa(xe, Ee.servedCall===true)||Fe where xe is XH
    // effective mode. auto still enters when served; plan+Jf does not.
    if (
      feature('TRANSCRIPT_CLASSIFIER') &&
      (isAutoModeOrPlanActingAsAuto(
        effectiveModeForAuto,
        layeredPermissionContext.servedCall === true,
      ) ||
        chromeAlwaysAllowAuto)
    ) {
      // Official 2.1.328 `FYn` (`chunk@294254613.js @1687570, @3655850..3657200`):
      // `mustAskPerson` is true whenever a hook raised `hookAskFloor` or the
      // ask carries `personOnly: true`. Gate ALL auto-allow fast paths on
      // `!mustAskPerson`, denying when `dontAsk`/non-interactive and returning
      // `ask` otherwise.
      const isFlagOnlyTool = tool.classifierOnly?.()?.onBlock === 'flag'
      const mustAskPerson = mustAskPersonForPermission(
        context.hookAskFloor === true,
        result,
      )
      if (
        mustAskPerson &&
        !isFlagOnlyTool &&
        (effectiveModeForAuto === 'dontAsk' ||
          avoidsPromptsByNature(layeredPermissionContext))
      ) {
        if (effectiveModeForAuto === 'dontAsk') {
          return {
            behavior: 'deny',
            decisionReason: { type: 'mode', mode: 'dontAsk' },
            message: DONT_ASK_REJECT_MESSAGE(tool.name),
          }
        }
        if (result.refusal !== undefined) {
          return result.refusal
        }
        return {
          behavior: 'deny',
          message: formatNonInteractiveAskCauseMessage(result),
          decisionReason: {
            type: 'asyncAgent',
            reason:
              'Action requires interactive approval and permission prompts are not available in this context',
          },
        }
      }
      // Official `po`: convert any auto-allow fast-path or classifier verdict
      // back to `ask` (or `deny` in `dontAsk`/non-interactive) when `mustAskPerson`.
      const finalizeAutoAllow = (
        allowDecision: PermissionAllowDecision,
      ): PermissionDecision => {
        if (isFlagOnlyTool) {
          return allowDecision
        }
        if (mustAskPerson) {
          if (effectiveModeForAuto === 'dontAsk') {
            return {
              behavior: 'deny',
              decisionReason: { type: 'mode', mode: 'dontAsk' },
              message: DONT_ASK_REJECT_MESSAGE(tool.name),
            }
          }
          if (avoidsPromptsByNature(layeredPermissionContext)) {
            if (result.refusal !== undefined) {
              return result.refusal
            }
            return {
              behavior: 'deny',
              message: formatNonInteractiveAskCauseMessage(result),
              decisionReason: {
                type: 'asyncAgent',
                reason:
                  'Action requires interactive approval and permission prompts are not available in this context',
              },
            }
          }
          return {
            ...result,
            ...(allowDecision.updatedInput !== undefined
              ? { updatedInput: allowDecision.updatedInput }
              : {}),
          }
        }
        return allowDecision
      }

      // densable 2.1.218 W9 + ctn:
      //   v = W9(decisionReason, V => !V.classifierApprovable &&
      //         !(V.circuitBreaker !== undefined && ctn(context)))
      // Non-classifier-approvable safetyChecks force a dialog UNLESS they carry
      // a circuitBreaker tag (dangerousRemoval / backgroundOperator /
      // suspiciousWindowsPath) while auto mode is active — those go to the
      // classifier instead of opening a permission dialog (#26).
      const autoContext = isPermissionContextAutoMode(layeredPermissionContext)
      const isSandboxOverride =
        result.decisionReason?.type === 'sandboxOverride'
      const forcedSafetyCheck = findSafetyCheckDecision(
        result.decisionReason,
        check =>
          !check.classifierApprovable &&
          !(
            isClassifierRoutedSafetyCheck(check) &&
            !hasBypassImmuneNonClassifierAlsoBreaker(check) &&
            autoContext
          ),
      )
      if (forcedSafetyCheck) {
        if (layeredPermissionContext.shouldAvoidPermissionPrompts) {
          return {
            behavior: 'deny',
            message: formatNonInteractiveAskCauseMessage(result),
            decisionReason: {
              type: 'asyncAgent',
              reason:
                'Safety check requires interactive approval and permission prompts are not available in this context',
            },
          }
        }
        logEvent('tengu_auto_mode_fallback_to_ask', {
          reason:
            'safety_check' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
        })
        return result
      }
      // Official `Eo` (`chunk@294254613.js @3658539`): sandboxOverride in
      // non-interactive auto mode denies immediately (cannot auto-allow).
      if (
        isSandboxOverride &&
        avoidsPromptsByNature(layeredPermissionContext)
      ) {
        return {
          behavior: 'deny',
          message: formatNonInteractiveAskCauseMessage(result),
          decisionReason: {
            type: 'asyncAgent',
            reason:
              'Action requires interactive approval and permission prompts are not available in this context',
          },
        }
      }
      // densable 2.1.218 fXd plan_mode_floor + #22 2.1.290 Ern/ekt:
      //   x = decisionReason?.type === 'mode' && mode === 'plan' && !OFo(tool, input)
      //     || !hookAskFloor && Ern(decisionReason, tool, input, context)
      // Non-read-only MCP connector tools with a server-pushed mcpServerPolicy
      // ask rule must also hit plan_mode_floor in plan+auto mode (#22).
      const planModeFloorHit =
        (result.decisionReason?.type === 'mode' &&
          result.decisionReason.mode === 'plan' &&
          !isChromeMcpReadOnlyTool(
            getToolNameForPermissionCheck(tool),
            input,
          )) ||
        (!context.hookAskFloor &&
          isPlanModeWriteFloorForMcpServerPolicy(
            result.decisionReason,
            tool,
            input,
            layeredPermissionContext,
          ))
      if (planModeFloorHit) {
        if (layeredPermissionContext.shouldAvoidPermissionPrompts) {
          return {
            behavior: 'deny',
            message: result.message,
            decisionReason: {
              type: 'asyncAgent',
              reason:
                'Action requires interactive approval and permission prompts are not available in this context',
            },
          }
        }
        logEvent('tengu_auto_mode_fallback_to_ask', {
          reason:
            'plan_mode_floor' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
        })
        return result
      }
      // Official 2.1.319 #1807 (`Pn = ev(xe)`, `To`): explicit ask rules
      // (including `matchedAskRule`, e.g. Monitor `ws` under a Bash ask rule)
      // must fall back to interactive prompt even in auto mode (except
      // non-destructive mcpServerPolicy asks).
      // Official 2.1.352: for a recursive delete covered by an ask rule when
      // interactive, run the safety classifier FIRST so a flagged recursive
      // delete is blocked instead of bypassing straight to the ask prompt; if
      // the classifier allows it, fall back to opening the ask rule's prompt.
      const isMcpPolicyAsk =
        isMcpServerPolicyAskReason(result.decisionReason) ||
        result.matchedAskRule?.source === 'mcpServerPolicy'
      const askRuleFallback =
        hasMatchedAskRule(result) &&
        !(isMcpPolicyAsk && !(tool.isDestructive?.(input as never) ?? false))
      const recursiveDeleteWithAskRule =
        askRuleFallback &&
        !layeredPermissionContext.shouldAvoidPermissionPrompts &&
        isRecursiveDeleteToolCall(tool.name, input)
      if (askRuleFallback && !recursiveDeleteWithAskRule) {
        if (layeredPermissionContext.shouldAvoidPermissionPrompts) {
          return {
            behavior: 'deny',
            message: result.message,
            decisionReason: {
              type: 'asyncAgent',
              reason:
                'Ask rule requires interactive approval and permission prompts are not available in this context',
            },
          }
        }
        logEvent('tengu_auto_mode_fallback_to_ask', {
          reason:
            'ask_rule' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
        })
        return result
      }
      // Official org_ask_ceiling: MCP tools capped to ask by org policy cannot
      // be auto-approved by the classifier (mirrors plan_mode_floor handling).
      if (tool.mcpInfo?.effectiveMaxPermission === 'ask') {
        if (layeredPermissionContext.shouldAvoidPermissionPrompts) {
          return {
            behavior: 'deny',
            message: result.message,
            decisionReason: {
              type: 'asyncAgent',
              reason:
                'Action requires interactive approval and permission prompts are not available in this context',
            },
          }
        }
        logEvent('tengu_auto_mode_fallback_to_ask', {
          reason:
            'org_ask_ceiling' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
        })
        return result
      }
      // Official 2.1.341 (#253): For org-limited claude.ai connectors, any tool
      // lacking an explicit per-tool allow/deny rule must ask before use instead
      // of being auto-approved.
      if (tool.mcpInfo !== undefined || tool.name.startsWith('mcp__')) {
        const mcpServerConfig = (
          tool.mcpInfo as
            | {
                serverConfig?: Parameters<
                  typeof shouldAskBeforeClaudeAiConnectorToolUse
                >[0]['serverConfig']
              }
            | undefined
        )?.serverConfig
        const connectorAsk = shouldAskBeforeClaudeAiConnectorToolUse({
          serverConfig: mcpServerConfig,
          fullToolName: tool.name,
          explicitPerToolAllowRules: Object.values(
            layeredPermissionContext.alwaysAllowRules,
          ).flat(),
          explicitPerToolDenyRules: Object.values(
            layeredPermissionContext.alwaysDenyRules,
          ).flat(),
        })
        if (connectorAsk) {
          if (layeredPermissionContext.shouldAvoidPermissionPrompts) {
            return {
              behavior: 'deny',
              message: result.message,
              decisionReason: {
                type: 'asyncAgent',
                reason:
                  'Org-limited claude.ai connector tool requires interactive approval',
              },
            }
          }
          return result
        }
      }

      // Official 2.1.347–2.1.348 (#514, #490): honor one-shot (`ctrl+x o`) or
      // session-scoped (`ctrl+x y` for compound `|`/`&&` commands) post-turn
      // approval ONLY AFTER safety circuit breakers, sandboxOverride,
      // plan_mode_floor, ask_rule, org_ask_ceiling, and org connector asks.
      const inputCommand =
        typeof (input as { command?: unknown })?.command === 'string'
          ? (input as { command: string }).command
          : undefined
      const postTurnAllowance = consumeAutoModePostTurnAllowance(
        tool.name,
        inputCommand,
        input,
      )
      if (postTurnAllowance !== null) {
        return finalizeAutoAllow({
          behavior: 'allow',
          updatedInput: result.updatedInput ?? input,
          decisionReason: {
            type: 'mode',
            mode: 'auto',
          },
        })
      }

      // Official 2.1.325 #2328: in cloud sessions while plugins are still
      // loading, do not let auto mode automatically answer a connector MCP
      // tool approval prompt — hold/ask until plugin loading completes.
      if (
        shouldHoldConnectorApprovalWhilePluginsLoading({
          isConnectorTool:
            tool.mcpInfo !== undefined || tool.name.startsWith('mcp__'),
        })
      ) {
        return result
      }
      // Official 2.1.337 (`chunk-872997pb.js@5277700` `us` + `@1528739` `$On`):
      // Do not unconditionally short-circuit `AskUserQuestion` past the auto-mode
      // classifier; classify it by default unless opted out via
      // `CLAUDE_CODE_AUTO_MODE_CLASSIFY_ASK_USER_QUESTION=0`/`false`.
      const classifyAskUserQuestion =
        tool.name === ASK_USER_QUESTION_TOOL_NAME &&
        result.behavior === 'ask' &&
        (classifierDecisionModule?.shouldClassifyAskUserQuestionInAutoMode() ??
          true)
      if (
        ((!classifyAskUserQuestion && tool.requiresUserInteraction?.()) ||
          result.askRequiresUserInteraction === true ||
          result.afterClassifierBlock === true) &&
        result.behavior === 'ask'
      ) {
        return result
      }

      // gold pHo?.workflowNeedsUsageConsentPrompt — Workflow first-run ask.
      if (workflowNeedsUsageConsentPrompt(tool.name, context)) {
        logEvent('tengu_auto_mode_fallback_to_ask', {
          reason:
            'workflow_usage_consent' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
        })
        return result
      }

      // Official 2.1.339 (#71): Removed auto mode's one-time interactive prompt
      // before its first read outside the working directories.
      // `permissions.blockReadsOutsideWorkingDirectories` still hard-blocks
      // outside reads earlier in filesystem permission checks.

      // Use local denial tracking for async subagents (whose setAppState
      // is a no-op), otherwise read from appState as before.
      const denialState =
        context.localDenialTracking ??
        appState.denialTracking ??
        createDenialTrackingState()

      // PowerShell requires explicit user permission in auto mode unless
      // POWERSHELL_AUTO_MODE (ant-only build flag) is on. When disabled, this
      // guard keeps PS out of the classifier and skips the acceptEdits
      // fast-path below. When enabled, PS flows through to the classifier like
      // Bash — the classifier prompt gets POWERSHELL_DENY_GUIDANCE appended so
      // it recognizes `iex (iwr ...)` as download-and-execute, etc.
      // Note: this runs inside the behavior === 'ask' branch, so allow rules
      // that fire earlier (step 2b toolAlwaysAllowedRule, PS prefix allow)
      // return before reaching here. Allow-rule protection is handled by
      // permissionSetup.ts: isOverlyBroadPowerShellAllowRule strips PowerShell(*)
      // and isDangerousPowerShellPermission strips iex/pwsh/Start-Process
      // prefix rules for ant users and auto mode entry.
      if (
        tool.name === POWERSHELL_TOOL_NAME &&
        !feature('POWERSHELL_AUTO_MODE')
      ) {
        if (layeredPermissionContext.shouldAvoidPermissionPrompts) {
          return {
            behavior: 'deny',
            message: 'PowerShell tool requires interactive approval',
            decisionReason: {
              type: 'asyncAgent',
              reason:
                'PowerShell tool requires interactive approval and permission prompts are not available in this context',
            },
          }
        }
        logForDebugging(
          `Skipping auto mode classifier for ${tool.name}: tool requires explicit user permission`,
        )
        return result
      }

      // Official 2.1.328 Code Mode auto-mode refusal guards
      // (`chunk@294254613.js @3674600-3675200`): must run BEFORE acceptEdits,
      // pluginOrigin, allowlist (SendMessage is allowlisted!), and replScriptInner.
      const isReplOrEvalTool =
        tool.name === REPL_TOOL_NAME || tool.name === 'Eval'
      const isReplScriptCall =
        context.replScriptInner === true ||
        (context as { replScriptCall?: boolean }).replScriptCall === true
      if (
        isReplScriptCall &&
        (tool.name === AGENT_TOOL_NAME ||
          tool.name === SEND_MESSAGE_TOOL_NAME) &&
        !tool.mcpInfo
      ) {
        const isSendMessage = tool.name === SEND_MESSAGE_TOOL_NAME
        logEvent('tengu_repl_script_spawn_refused', {
          toolName: sanitizeToolNameForAnalytics(tool.name),
          isSubagent: context.agentId !== undefined,
        })
        return {
          behavior: 'deny',
          message: isSendMessage
            ? formatReplScriptSendMessageRefused(
                context.replScriptInner === true,
              )
            : formatReplScriptAgentRefused(context.replScriptInner === true),
          decisionReason: {
            type: 'other',
            reason: isSendMessage
              ? "Refused: auto mode's check of Claude's code doesn't cover this message to an agent"
              : "Refused: auto mode's check of Claude's code doesn't cover this sub-agent",
          },
        }
      }

      if (isReplOrEvalTool && !tool.mcpInfo) {
        const inputChangedByHook =
          (context as { inputChangedByHook?: boolean }).inputChangedByHook ===
            true ||
          (assistantMessage as { serverClassifierInputRewritten?: boolean })
            .serverClassifierInputRewritten === true
        if (inputChangedByHook) {
          logEvent('tengu_repl_script_rewrite_refused', {
            replToolUseID:
              toolUseID as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            isSubagent: context.agentId !== undefined,
          })
          return {
            behavior: 'deny',
            message: REPL_SCRIPT_REWRITE_REFUSED_MESSAGE,
            decisionReason: {
              type: 'other',
              reason:
                "Auto mode does not run code after a hook changed it, or changed an earlier tool call in the same response. Turn the hook off, or leave auto mode, where you are asked about each of the code's tool calls that needs approval.",
            },
          }
        }
        const rawCodeCandidates = [
          (input as { code?: unknown }).code,
          (result.updatedInput as { code?: unknown } | undefined)?.code,
        ]
        if (
          rawCodeCandidates.some(
            code =>
              typeof code === 'string' && containsCodeModeUnicodeEscape(code),
          )
        ) {
          logEvent('tengu_repl_script_escape_refused', {
            replToolUseID:
              toolUseID as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            isSubagent: context.agentId !== undefined,
          })
          return {
            behavior: 'deny',
            message: REPL_SCRIPT_ESCAPE_REFUSED_MESSAGE,
            decisionReason: {
              type: 'other',
              reason:
                'Auto mode cannot check code that contains a \\uXXXX escape',
            },
          }
        }
      }

      // Before running the auto mode classifier, check if acceptEdits mode would
      // allow this action. This avoids expensive classifier API calls for safe
      // operations like file edits in the working directory.
      // Official isAutoModeFastPathExcludedTool + REPL: these must not skip the
      // classifier via acceptEdits (Agent/cron/remote can spawn work; REPL can
      // hide VM escapes between inner tool calls).
      // Official I = KDu(name) && VDu(mainModel): when classify-edits is on for
      // the main-loop model, Edit/Write/NotebookEdit skip acceptEdits and hit
      // the classifier (editClassificationGated telemetry flag).
      const editClassificationGated = shouldGateEditClassification(
        tool.name,
        context.options.mainLoopModel,
      )
      // gold NHo br=xe==="plan"&&!hn — skip acceptEdits when effective plan
      // OR hn (E1t server-held classifier ask).
      // Official 2.1.337 (#217 `chunk-872997pb.js@5283500` `Ra`): also skip
      // acceptEdits fast-path when ANY safetyCheck (`hasAnySafetyCheck`) or
      // `sandboxNetworkLists` / `allowed_domains` is present, and filter broad
      // shell allow rules out of `alwaysAllowRules` during the simulation.
      const skipAcceptEditsFastPathForPlan =
        effectiveModeForAuto === 'plan' || isServerHeldClassifierAsk(result)
      const hasSafetyCheckReason = hasAnySafetyCheck(
        result.decisionReason as Parameters<typeof hasAnySafetyCheck>[0],
      )
      const toolWithSandboxNetworkLists = tool as Tool & {
        sandboxNetworkLists?: (inp: unknown) => unknown
      }
      const allowedDomainsInput = (input as { allowed_domains?: unknown })
        .allowed_domains
      const hasSandboxNetworkLists =
        toolWithSandboxNetworkLists.sandboxNetworkLists?.(input) !==
          undefined ||
        (Array.isArray(allowedDomainsInput) && allowedDomainsInput.length > 0)
      // Official 2.1.346 (+ 2.1.348 fix): edits to script files executed by
      // configured `PreToolUse` / `PermissionRequest` hooks must NOT fast-path
      // via `acceptEdits`; route them through the auto-mode safety classifier.
      const editTargetPath = extractFileEditTargetPath(tool.name, input)
      const editsSecurityHookScript =
        editTargetPath !== null &&
        isPathReferencedBySecurityHook(editTargetPath)
      if (
        result.behavior === 'ask' &&
        !recursiveDeleteWithAskRule &&
        !editsSecurityHookScript &&
        !classifyAskUserQuestion &&
        !isReplOrEvalTool &&
        !isSandboxOverride &&
        !hasSafetyCheckReason &&
        !hasSandboxNetworkLists &&
        !classifierDecisionModule!.isAutoModeFastPathExcludedTool(tool.name) &&
        !editClassificationGated &&
        !skipAcceptEditsFastPathForPlan
      ) {
        try {
          const parsedInput = tool.inputSchema.parse(input)
          const filterBroadRulesForAcceptEdits = (
            rulesBySource: typeof layeredPermissionContext.alwaysAllowRules,
          ) => {
            const filtered =
              {} as typeof layeredPermissionContext.alwaysAllowRules
            for (const [source, rules] of Object.entries(
              rulesBySource,
            ) as Array<
              [keyof typeof rulesBySource, readonly string[] | undefined]
            >) {
              if (!rules) continue
              filtered[source] = rules.filter(ruleStr => {
                const parsedRule = permissionRuleValueFromString(ruleStr)
                return !isBroadRule(parsedRule.toolName, parsedRule.ruleContent)
              })
            }
            return filtered
          }
          const acceptEditsResult = await tool.checkPermissions(parsedInput, {
            ...context,
            getAppState: () => {
              const state = context.getAppState()
              return {
                ...state,
                toolPermissionContext: {
                  ...state.toolPermissionContext,
                  mode: 'acceptEdits' as const,
                  alwaysAllowRules: filterBroadRulesForAcceptEdits(
                    state.toolPermissionContext.alwaysAllowRules,
                  ),
                },
              }
            },
          })
          if (acceptEditsResult.behavior === 'allow') {
            persistDenialStateUnlessHeld(context, denialState)
            logForDebugging(
              `Skipping auto mode classifier for ${tool.name}: would be allowed in acceptEdits mode`,
            )
            logEvent('tengu_auto_mode_decision', {
              decision:
                'allowed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              toolName: sanitizeToolNameForAnalytics(tool.name),
              inProtectedNamespace: isInProtectedNamespace(),
              // msg_id of the agent completion that produced this tool_use —
              // the action at the bottom of the classifier transcript. Joins
              // the decision back to the main agent's API response.
              agentMsgId: assistantMessage.message
                .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              confidence:
                'high' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              fastPath:
                'acceptEdits' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              hookAllowVouch: context.hookAllowVouched === true,
            })
            return finalizeAutoAllow({
              behavior: 'allow',
              updatedInput: acceptEditsResult.updatedInput ?? input,
              decisionReason: {
                type: 'mode',
                mode: 'auto',
              },
            })
          }
        } catch (e) {
          if (e instanceof AbortError || e instanceof APIUserAbortError) {
            throw e
          }
          // If the acceptEdits check fails, fall through to the classifier
        }
      }

      // gold tqn pluginOrigin: skip classifier, allow with plugin-origin reason.
      // gold also requires !prt() and `_p(reason, e3)===void 0` — classifier-routed
      // circuitBreaker (dangerousRemoval / backgroundOperator /
      // suspiciousWindowsPath) must hit the classifier, not plugin-origin allow.
      const pluginOrigin = pluginOriginCaller(context)
      if (classifyAskUserQuestion && pluginOrigin !== undefined) {
        logForDebugging(
          `Skipping auto mode classifier for ${tool.name}: called by plugin ${pluginOrigin}`,
        )
        return result
      }
      if (
        pluginOrigin !== undefined &&
        !mustAskPerson &&
        !isServerHeldClassifierAsk(result) &&
        !autoModeHasDenyRules() &&
        !hasClassifierRoutedSafetyCheck(result.decisionReason) &&
        // gold xa(Ee.mode)&&xa(xe): session auto AND XH effective auto.
        // MCP override default/dontAsk must not plugin-origin-allow.
        isAutoModeOrPlanActingAsAuto(layeredPermissionContext.mode) &&
        isAutoModeOrPlanActingAsAuto(effectiveModeForAuto)
      ) {
        logForDebugging(
          `Skipping auto mode classifier for ${tool.name}: called by plugin ${pluginOrigin}`,
        )
        const newDenialState = recordSuccess(denialState)
        persistDenialState(context, newDenialState)
        return finalizeAutoAllow({
          behavior: 'allow',
          updatedInput: input,
          decisionReason: {
            type: 'other',
            reason: `plugin-origin: ${pluginOrigin}`,
          },
        })
      }

      // Allowlisted tools are safe and don't need YOLO classification.
      // Official: static safe builtins OR chrome MCP safe-for-auto (NDu).
      // Fast-path-excluded tools never auto-allow via this path.
      if (
        !classifierDecisionModule!.isAutoModeFastPathExcludedTool(tool.name) &&
        (classifierDecisionModule!.isAutoModeAllowlistedTool(tool.name) ||
          isChromeMcpSafeForAutoMode(
            getToolNameForPermissionCheck(tool),
            input,
          ))
      ) {
        persistDenialStateUnlessHeld(context, denialState)
        logForDebugging(
          `Skipping auto mode classifier for ${tool.name}: tool is on the safe allowlist`,
        )
        logEvent('tengu_auto_mode_decision', {
          decision:
            'allowed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
          inProtectedNamespace: isInProtectedNamespace(),
          agentMsgId: assistantMessage.message
            .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          confidence:
            'high' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          fastPath:
            'allowlist' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          hookAllowVouch: context.hookAllowVouched === true,
        })
        return finalizeAutoAllow({
          behavior: 'allow',
          updatedInput: input,
          decisionReason: {
            type: 'mode',
            mode: 'auto',
          },
        })
      }

      // gold NHo desktop_forward: Qe producer is not invented; consume stamp only.
      if (isDesktopForwardSkipClassifier(context, toolUseID, result, tool)) {
        const nowMode = getEffectivePermissionMode(
          tool,
          getToolPermissionContextFromLayers(context),
        )
        if (nowMode !== effectiveModeForAuto) {
          logEvent('tengu_auto_mode_fallback_to_ask', {
            reason:
              'mode_changed_while_queued' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            toolName: sanitizeToolNameForAnalytics(tool.name),
          })
          if (nowMode === 'dontAsk') {
            return {
              behavior: 'deny',
              decisionReason: { type: 'mode', mode: 'dontAsk' },
              message: DONT_ASK_REJECT_MESSAGE(tool.name),
            }
          }
          if (layeredPermissionContext.shouldAvoidPermissionPrompts) {
            return {
              behavior: 'deny',
              decisionReason: {
                type: 'asyncAgent',
                reason: 'Permission prompts are not available in this context',
              },
              message: AUTO_REJECT_MESSAGE(tool.name),
            }
          }
          return result
        }
        if (!shouldHoldConsecutiveDenials(context)) {
          persistDenialState(context, recordSuccess(denialState))
        }
        logForDebugging(
          `Skipping auto mode classifier for ${tool.name}: this is SendMessage's forward to Claude Desktop, and the classifier already allowed that SendMessage`,
        )
        logEvent('tengu_auto_mode_decision', {
          decision:
            'allowed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
          inProtectedNamespace: isInProtectedNamespace(),
          agentMsgId: assistantMessage.message
            .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          confidence:
            'high' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          fastPath:
            'desktop_forward' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          hookAllowVouch: context.hookAllowVouched === true,
        })
        return finalizeAutoAllow({
          behavior: 'allow',
          updatedInput: result.updatedInput ?? input,
          decisionReason: { type: 'mode', mode: 'auto' },
        })
      }

      // Official 2.1.328 Code Mode auto-mode inner-call & deferred-script handling:
      // 1) replScriptAtLimit: script hit the auto-mode denial limit — do NOT ride
      //    the outer verdict; fall back to normal ask (or dontAsk deny).
      if (context.replScriptAtLimit === true) {
        logForDebugging(
          `Skipping auto mode classifier for ${tool.name}: outer REPL script is at denial limit (replScriptAtLimit), falling back to prompt`,
        )
        if (effectiveModeForAuto === 'dontAsk') {
          return {
            behavior: 'deny',
            decisionReason: { type: 'mode', mode: 'dontAsk' },
            message: DONT_ASK_REJECT_MESSAGE(tool.name),
          }
        }
        return result
      }

      // 2) replScriptInner: inner tool call from a classified/allowed Code Mode
      //    script in auto mode rides the outer script verdict without re-invoking
      //    the classifier, while refusing sandboxOverride & personOnly and
      //    respecting explicit deny/ask rules, hookAskFloor, and safety circuit breakers.
      if (context.replScriptInner === true && isSandboxOverride) {
        logForDebugging(
          `Refusing replScriptInner auto-allow for ${tool.name}: sandboxOverride cannot ride outer REPL script verdict`,
        )
        return {
          behavior: 'deny',
          message: `This ${tool.name} call was NOT run. Auto mode's check of Claude's code does not allow disabling the sandbox inside a script.`,
          decisionReason: {
            type: 'other',
            reason:
              "Refused: auto mode's check of Claude's code does not cover sandbox overrides",
          },
        }
      }
      if (
        context.replScriptInner === true &&
        result.behavior === 'ask' &&
        result.personOnly === true
      ) {
        logForDebugging(
          `Refusing replScriptInner auto-allow for ${tool.name}: personOnly ask requires explicit human approval`,
        )
        if (effectiveModeForAuto === 'dontAsk') {
          return {
            behavior: 'deny',
            decisionReason: { type: 'mode', mode: 'dontAsk' },
            message: DONT_ASK_REJECT_MESSAGE(tool.name),
          }
        }
        if (avoidsPromptsByNature(layeredPermissionContext)) {
          return {
            behavior: 'deny',
            message: formatNonInteractiveAskCauseMessage(result),
            decisionReason: {
              type: 'asyncAgent',
              reason:
                'Action requires interactive approval and permission prompts are not available in this context',
            },
          }
        }
        return result
      }
      if (
        context.replScriptInner === true &&
        result.behavior === 'ask' &&
        isAutoModeOrPlanActingAsAuto(layeredPermissionContext.mode) &&
        isAutoModeOrPlanActingAsAuto(effectiveModeForAuto) &&
        !mustAskPerson &&
        !isSandboxOverride &&
        !tool.requiresUserInteraction?.() &&
        result.checkIncomplete !== true &&
        !isServerHeldClassifierAsk(result) &&
        !hasClassifierRoutedSafetyCheck(result.decisionReason)
      ) {
        if (!shouldHoldConsecutiveDenials(context)) {
          persistDenialState(context, recordSuccess(denialState))
        }
        logForDebugging(
          `Skipping auto mode classifier for ${tool.name}: riding outer REPL script verdict (replScriptInner)`,
        )
        return finalizeAutoAllow({
          behavior: 'allow',
          updatedInput: result.updatedInput ?? input,
          decisionReason: { type: 'mode', mode: 'auto' },
        })
      }

      // 3) Outer REPL/Eval in auto mode: when replScriptCheckNow !== true,
      //    defer script classification until the first inner tool call (executor
      //    registers a deferred check and flushes with replScriptCheckNow: true).
      if (
        isReplOrEvalTool &&
        context.replScriptCheckNow !== true &&
        result.behavior === 'ask' &&
        effectiveModeForAuto === 'auto' &&
        !mustAskPerson &&
        !isSandboxOverride &&
        !isServerHeldClassifierAsk(result) &&
        !hasClassifierRoutedSafetyCheck(result.decisionReason)
      ) {
        logForDebugging(
          `Deferring auto mode classifier check for outer ${tool.name} script`,
        )
        return {
          behavior: 'allow',
          updatedInput: result.updatedInput ?? input,
          decisionReason: {
            type: 'other',
            reason: 'deferred_repl_script_check',
          },
        }
      }

      // densable O7o — billed-classifier notice when 3P latch is on
      if (isThirdPartyServerClassifierRefused()) {
        const notice = await promptAutoModeServerFallbackNotice(context)
        if (notice === 'interrupt') {
          const reasonText = context.abortController.signal.aborted
            ? CLASSIFIER_BILLING_NOTICE_CANCELLED
            : CLASSIFIER_BILLING_NOTICE_HELD
          if (!context.abortController.signal.aborted) {
            context.abortController.abort()
          }
          return {
            behavior: 'deny',
            decisionReason: {
              type: 'classifier',
              classifier: 'auto-mode',
              reason: CLASSIFIER_BILLING_NOTICE_CANCELLED,
            },
            message: reasonText,
          }
        }
      }

      // Run the auto mode classifier
      // Official hOg / sameTurnSiblingContext: prepend same-turn prior tool_use
      // messages so the classifier sees concurrent siblings in this assistant turn.
      const sameTurnSiblings = resolveSameTurnSiblingContext().value
        ? applyHookRewritesToMessages(context.sameTurnToolUses ?? [])
        : []
      const baseClassifierMessages = applyHookRewritesToMessages(
        context.messages,
      )
      // Official 2.1.352 (#337): Include recent parent user messages in a
      // subagent's classifier transcript (on Bedrock, Vertex, Foundry,
      // gateways, and first-party) so auto mode reads user intent.
      const subagentAwareMessages =
        context.agentId !== undefined &&
        context.parentRecentUserMessages &&
        context.parentRecentUserMessages.length > 0
          ? mergeSubagentParentMessagesForClassifier(
              baseClassifierMessages,
              context.parentRecentUserMessages,
            )
          : baseClassifierMessages
      const classifierMessages =
        sameTurnSiblings.length > 0
          ? [...subagentAwareMessages, ...sameTurnSiblings]
          : subagentAwareMessages
      const effectiveRequestHookChanged =
        context.requestHookChanged === true ||
        didAnyHookRewriteInAssistantTurn(assistantMessage.message.id)
      const effectiveClassifierInput =
        (result.updatedInput as Record<string, unknown> | undefined) ?? input
      const action = formatActionForClassifier(
        tool.name,
        effectiveClassifierInput,
      )
      setClassifierChecking(toolUseID)
      let classifierResult
      try {
        logForDebugging(
          `[auto-mode] classifyYoloAction called with langfuseTrace=${context.langfuseTrace ? `id=${(context.langfuseTrace as unknown as Record<string, unknown>).id ?? 'present'}` : 'null/undefined'}`,
        )
        // Official 2.1.345 (#324): Omit CLI-self-disabled tools (e.g., PowerShell
        // when disabled by CLI/platform) from the deny/disallowed-tools context
        // supplied to the auto mode classifier so ordinary shell work is not
        // falsely treated as circumvention.
        const filteredDenyRulesForClassifier: (typeof layeredPermissionContext)['alwaysDenyRules'] =
          {}
        for (const [source, rules] of Object.entries(
          layeredPermissionContext.alwaysDenyRules ?? {},
        )) {
          if (!rules) continue
          const filtered = filterClassifierDisallowedTools(rules)
          if (filtered.length > 0) {
            filteredDenyRulesForClassifier[
              source as keyof (typeof layeredPermissionContext)['alwaysDenyRules']
            ] = filtered
          }
        }
        const classifierPermissionContext: typeof layeredPermissionContext = {
          ...layeredPermissionContext,
          alwaysDenyRules: filteredDenyRulesForClassifier,
        }
        const classifierTools = context.options.tools.filter(
          t => !leavesAutoModeUnchecked(t.name),
        )
        classifierResult = await classifyYoloAction(
          classifierMessages,
          action,
          classifierTools,
          classifierPermissionContext,
          context.abortController.signal,
          context.langfuseRootTrace ?? context.langfuseTrace,
          {
            handoffReview: tool.classifierOnly?.()?.onBlock === 'flag',
            outsideAutoMode: layeredPermissionContext.mode !== 'auto',
            requestHookChanged: effectiveRequestHookChanged,
          },
        )
      } finally {
        clearClassifierChecking(toolUseID)
      }

      // Notify ants when classifier error dumped prompts (will be in /share)
      if (
        process.env.USER_TYPE === 'ant' &&
        classifierResult.errorDumpPath &&
        context.addNotification
      ) {
        context.addNotification({
          key: 'auto-mode-error-dump',
          text: `Auto mode classifier error — prompts dumped to ${classifierResult.errorDumpPath} (included in /share)`,
          priority: 'immediate',
          color: 'error',
        })
      }

      // Log classifier decision for metrics (including overhead telemetry)
      // densable 2.1.225: refusedBySafeguard is distinct from blocked (no denial counter).
      const yoloDecision = classifierResult.unavailable
        ? 'unavailable'
        : classifierResult.refusedBySafeguard
          ? 'refused'
          : classifierResult.shouldBlock
            ? 'blocked'
            : 'allowed'
      // densable: only real blocks (not unavailable / transcriptTooLong / refused) count.
      const countsAsDenial =
        classifierResult.shouldBlock &&
        !classifierResult.unavailable &&
        !classifierResult.transcriptTooLong &&
        !classifierResult.refusedBySafeguard

      // Compute classifier cost in USD for overhead analysis
      const classifierCostUSD =
        classifierResult.usage && classifierResult.model
          ? calculateCostFromTokens(
              classifierResult.model,
              classifierResult.usage,
            )
          : undefined
      logEvent('tengu_auto_mode_decision', {
        decision:
          yoloDecision as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        toolName: sanitizeToolNameForAnalytics(tool.name),
        inProtectedNamespace: isInProtectedNamespace(),
        // msg_id of the agent completion that produced this tool_use —
        // the action at the bottom of the classifier transcript.
        agentMsgId: assistantMessage.message
          .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        // Official editClassificationGated + sameTurnSiblings telemetry.
        editClassificationGated,
        sameTurnSiblings: sameTurnSiblings.length,
        classifierModel:
          classifierResult.model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        consecutiveDenials: countsAsDenial
          ? denialState.consecutiveDenials + 1
          : 0,
        totalDenials: countsAsDenial
          ? denialState.totalDenials + 1
          : denialState.totalDenials,
        // Overhead telemetry: token usage and latency for the classifier API call
        classifierInputTokens: classifierResult.usage?.inputTokens,
        classifierOutputTokens: classifierResult.usage?.outputTokens,
        classifierCacheReadInputTokens:
          classifierResult.usage?.cacheReadInputTokens,
        classifierCacheCreationInputTokens:
          classifierResult.usage?.cacheCreationInputTokens,
        classifierDurationMs: classifierResult.durationMs,
        // Character lengths of the prompt components sent to the classifier
        classifierSystemPromptLength:
          classifierResult.promptLengths?.systemPrompt,
        classifierToolCallsLength: classifierResult.promptLengths?.toolCalls,
        classifierUserPromptsLength:
          classifierResult.promptLengths?.userPrompts,
        // Session totals at time of classifier call (for computing overhead %).
        // These are main-transcript-only — sideQuery (used by the classifier)
        // does NOT call addToTotalSessionCost, so classifier tokens are excluded.
        sessionInputTokens: getTotalInputTokens(),
        sessionOutputTokens: getTotalOutputTokens(),
        sessionCacheReadInputTokens: getTotalCacheReadInputTokens(),
        sessionCacheCreationInputTokens: getTotalCacheCreationInputTokens(),
        classifierCostUSD,
        hookAllowVouch: context.hookAllowVouched === true,
        classifierStage:
          classifierResult.stage as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierStage1InputTokens: classifierResult.stage1Usage?.inputTokens,
        classifierStage1OutputTokens:
          classifierResult.stage1Usage?.outputTokens,
        classifierStage1CacheReadInputTokens:
          classifierResult.stage1Usage?.cacheReadInputTokens,
        classifierStage1CacheCreationInputTokens:
          classifierResult.stage1Usage?.cacheCreationInputTokens,
        classifierStage1DurationMs: classifierResult.stage1DurationMs,
        classifierStage1RequestId:
          classifierResult.stage1RequestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierStage1MsgId:
          classifierResult.stage1MsgId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierStage1CostUSD:
          classifierResult.stage1Usage && classifierResult.model
            ? calculateCostFromTokens(
                classifierResult.model,
                classifierResult.stage1Usage,
              )
            : undefined,
        classifierStage2InputTokens: classifierResult.stage2Usage?.inputTokens,
        classifierStage2OutputTokens:
          classifierResult.stage2Usage?.outputTokens,
        classifierStage2CacheReadInputTokens:
          classifierResult.stage2Usage?.cacheReadInputTokens,
        classifierStage2CacheCreationInputTokens:
          classifierResult.stage2Usage?.cacheCreationInputTokens,
        classifierStage2DurationMs: classifierResult.stage2DurationMs,
        classifierStage2RequestId:
          classifierResult.stage2RequestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierStage2MsgId:
          classifierResult.stage2MsgId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        classifierStage2CostUSD:
          classifierResult.stage2Usage && classifierResult.model
            ? calculateCostFromTokens(
                classifierResult.model,
                classifierResult.stage2Usage,
              )
            : undefined,
      })

      if (classifierResult.durationMs !== undefined) {
        addToTurnClassifierDuration(classifierResult.durationMs)
      }

      // densable fR / Xe / Fr / jDe — classifierOnly onBlock:"flag" stashes a
      // one-shot handback note (EOo) and allows the tool through.
      const classifierOnly = tool.classifierOnly?.()
      // Gold: Xe!==void 0&&ir.classifierRan===!1 — empty toAutoClassifierInput
      // is a tool bug, not a judgment. Deny before Fr allow.
      if (
        classifierOnly !== undefined &&
        classifierResult.classifierRan === false
      ) {
        logForDebugging(
          `${tool.name} declares classifierOnly() but serialized to an empty classifier action; denying`,
          { level: 'error' },
        )
        return {
          behavior: 'deny',
          decisionReason: {
            type: 'classifier',
            classifier: 'auto-mode',
            reason: classifierResult.reason,
            noVerdict: true,
          },
          message: `${tool.name} was not reviewed: it gave the auto mode classifier nothing to judge (its toAutoClassifierInput is empty), and only the classifier can allow it. This is a tool bug, not a judgment on the action.`,
        }
      }
      const flagNoVerdict =
        classifierOnly?.onBlock === 'flag'
          ? resolveHandbackClassifierFlagResult(classifierResult)
          : undefined
      if (flagNoVerdict !== undefined) {
        stashHandbackClassifierResult(toolUseID, flagNoVerdict)
        logForDebugging(
          `Auto mode classifier gave no verdict for ${tool.name} (${flagNoVerdict.kind}); delivering flagged`,
          { level: 'warn' },
        )
        return {
          behavior: 'allow',
          updatedInput: result.updatedInput ?? input,
          decisionReason: {
            type: 'classifier',
            classifier: 'auto-mode',
            reason:
              flagNoVerdict.kind === 'refused'
                ? 'Delivered with a warning: the classifier request was refused by the safety safeguard'
                : 'Delivered with a note: the classifier could not review it',
            noVerdict: true,
          },
        }
      }

      if (classifierResult.shouldBlock) {
        // densable transcriptTooLong + #1730 (`s1s` server_call_unavailable_input_too_long).
        if (classifierResult.transcriptTooLong) {
          if (classifyAskUserQuestion) {
            logForDebugging(
              'Auto mode classifier transcript too long for AskUserQuestion, falling back to the question dialog',
              { level: 'warn' },
            )
            logEvent('tengu_auto_mode_fallback_to_ask', {
              reason:
                'requires_user_interaction' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              toolName: sanitizeToolNameForAnalytics(tool.name),
            })
            return result
          }
          const isServerInputTooLong =
            classifierResult.errorKind ===
            SERVER_CALL_UNAVAILABLE_INPUT_TOO_LONG
          const classifierOnlyInteractive =
            classifierOnly !== undefined &&
            !layeredPermissionContext.shouldAvoidPermissionPrompts
          const willCompact =
            requestClassifierOverflowCompact(
              context.agentId,
              context.messages,
              {
                toolName: tool.name,
                denied:
                  classifierOnlyInteractive || tool.name !== AGENT_TOOL_NAME,
                mode: layeredPermissionContext.mode,
              },
            ) !== undefined
          if (!isServerInputTooLong || willCompact) {
            if (classifierOnlyInteractive) {
              logForDebugging(
                `Auto mode classifier transcript too long for ${tool.name}, denying (classifierOnly: no prompt fallback)`,
                { level: 'warn' },
              )
              return {
                behavior: 'deny',
                decisionReason: {
                  type: 'classifier',
                  classifier: 'auto-mode',
                  reason: TRANSCRIPT_TOO_LONG_REASON,
                  noVerdict: true,
                },
                message: willCompact
                  ? `${tool.name} was not reviewed and did not run: the conversation is too long for auto mode's classifier, and no permission prompt is raised for this tool. This is not a judgment that the action is unsafe. Claude Code will try to compact the conversation before the next request; if this action is still needed after that, issue it again.`
                  : `${tool.name} was not reviewed: the auto mode classifier transcript exceeded its context window, and no permission prompt is raised for this tool. This is not a judgment that the action is unsafe; the same call will hit the same limit until the conversation is shorter.`,
              }
            }
            if (!isServerInputTooLong) {
              if (tool.name === AGENT_TOOL_NAME) {
                return {
                  behavior: 'allow',
                  updatedInput: result.updatedInput ?? input,
                  decisionReason: { type: 'mode', mode: 'auto' },
                }
              }
            }
            if (willCompact) {
              logForDebugging(
                `Auto mode classifier transcript too long for ${tool.name}, denying and compacting before the next request`,
                { level: 'warn' },
              )
              return {
                behavior: 'deny',
                decisionReason: {
                  type: 'classifier',
                  classifier: 'auto-mode',
                  reason: TRANSCRIPT_TOO_LONG_COMPACT_REASON,
                  noVerdict: true,
                },
                message: `${tool.name} was not reviewed and did not run: the conversation is too long for auto mode's classifier. Claude Code will try to compact the conversation before the next request; if this action is still needed after that, issue it again and it will be reviewed normally.`,
              }
            }
            if (avoidsPromptsByNature(layeredPermissionContext)) {
              throw new AbortError(
                'Agent aborted: auto mode classifier transcript exceeded context window in headless mode',
              )
            }
            logForDebugging(
              'Auto mode classifier transcript too long, falling back to normal permission handling',
              { level: 'warn' },
            )
            if (effectiveModeForAuto === 'dontAsk') {
              return {
                behavior: 'deny',
                decisionReason: { type: 'mode', mode: 'dontAsk' },
                message: DONT_ASK_REJECT_MESSAGE(tool.name),
              }
            }
            if (layeredPermissionContext.shouldAvoidPermissionPrompts) {
              return {
                behavior: 'deny',
                decisionReason: {
                  type: 'asyncAgent',
                  reason:
                    'Permission prompts are not available in this context',
                },
                message: AUTO_REJECT_MESSAGE(tool.name),
              }
            }
            return {
              ...result,
              decisionReason: {
                type: 'other',
                reason: TRANSCRIPT_TOO_LONG_REASON,
              },
            }
          }
        }
        // Gold 334 #112 (`chunk-gd6s5pqh.js @3835494`): in Desktop app's Code
        // tab and VS Code, plan mode entered from Manual ('default') or Accept
        // edits ('acceptEdits') asks for approval instead of refusing when no
        // auto mode safety check can judge a command.
        if (classifierResult.unavailable) {
          if (classifyAskUserQuestion) {
            logForDebugging(
              'Auto mode classifier unavailable for AskUserQuestion, falling back to the question dialog',
              { level: 'warn' },
            )
            logEvent('tengu_auto_mode_fallback_to_ask', {
              reason:
                'requires_user_interaction' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              toolName: sanitizeToolNameForAnalytics(tool.name),
            })
            return result
          }
          const { shouldPlanModeAskWithoutAutoVerdict } =
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            require('./permissionSetup.js') as typeof import('./permissionSetup.js')
          const hasSdkUrl = process.argv.some(
            arg => arg === '--sdk-url' || arg.startsWith('--sdk-url='),
          )
          if (
            shouldPlanModeAskWithoutAutoVerdict({
              effectiveMode: effectiveModeForAuto,
              prePlanMode: layeredPermissionContext.prePlanMode,
              shouldAvoidPermissionPrompts:
                layeredPermissionContext.shouldAvoidPermissionPrompts === true,
              isSubagent: context.agentId !== undefined,
              forRemoteExecution: context.forRemoteExecution === true,
              classifierOnly: classifierOnly !== undefined,
              hasSdkUrl,
            })
          ) {
            logEvent('tengu_auto_mode_fallback_to_ask', {
              reason:
                'no_classifier_for_call' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              toolName: sanitizeToolNameForAnalytics(tool.name),
            })
            return {
              ...result,
              personOnly: true,
              hooksMayRefuse: true,
              hooksMayAllow: false,
              planAskWithoutVerdict: true,
            }
          }
          const isInputTooLong =
            classifierResult.errorKind ===
              SERVER_CALL_UNAVAILABLE_INPUT_TOO_LONG ||
            classifierResult.errorKind === 'context_too_large'
          if (isInputTooLong) {
            const heldByDenyRules = autoModeHasDenyRules()
            const canAskInTerminal =
              !heldByDenyRules &&
              effectiveModeForAuto !== 'dontAsk' &&
              classifierOnly === undefined &&
              !layeredPermissionContext.shouldAvoidPermissionPrompts &&
              !context.options?.isNonInteractiveSession
            if (canAskInTerminal) {
              const reason = formatAutoModeNoServerCheckNotice({
                why: 'context_too_large',
                asks: true,
              })
              logEvent('tengu_auto_mode_fallback_to_ask', {
                reason:
                  'no_classifier_for_call' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                toolName: sanitizeToolNameForAnalytics(tool.name),
              })
              return {
                ...result,
                suggestions: undefined,
                decisionReason: {
                  type: 'other',
                  reason,
                },
              }
            }
            if (heldByDenyRules) {
              const notice = formatAutoModeNoServerCheckNotice({
                why: 'context_too_large',
                asks: false,
                heldByDenyRules: true,
              })
              return {
                behavior: 'deny',
                decisionReason: {
                  type: 'classifier',
                  classifier: 'auto-mode',
                  reason: 'Classifier unavailable',
                },
                message: `${tool.name} was not run: ${notice}`,
              }
            }
          }
          const serverClassifierRequest = (
            assistantMessage as { serverClassifierRequest?: unknown }
          ).serverClassifierRequest
          if (
            isAutoModeServerEnabled(layeredPermissionContext.mode) &&
            typeof serverClassifierRequest === 'string' &&
            isConsecutiveUnavailableErrorKind(classifierResult.errorKind, false)
          ) {
            const hold = await holdOnAutoModeUnavailable(
              serverClassifierRequest,
              context,
              toolUseID,
            )
            if (hold.kind === 'stop') {
              return denyAutoModeUnavailableStop(tool, context, hold.recorded)
            }
            if (hold.interrupted) {
              throw new AbortError()
            }
          }
          // Official 2.1.337 (#369): when auto mode's safety check is unavailable
          // in VS Code, Claude Desktop Code tab, or background agents, ask the user
          // in place of the classifier (`inPlaceOfClassifier: true`) instead of
          // hard-refusing, while still refusing network/Remote Control approvals.
          const entrypoint = process.env.CLAUDE_CODE_ENTRYPOINT
          const fallbackSurface: AutoModeFallbackSurface | null =
            entrypoint === 'claude-vscode'
              ? 'vscode'
              : entrypoint === 'claude-desktop' ||
                  entrypoint === 'claude-desktop-3p'
                ? 'desktop_code_tab'
                : context.agentId !== undefined &&
                    !layeredPermissionContext.shouldAvoidPermissionPrompts &&
                    !context.options?.isNonInteractiveSession
                  ? 'background_agent'
                  : null
          if (
            fallbackSurface !== null &&
            classifierOnly === undefined &&
            effectiveModeForAuto !== 'dontAsk'
          ) {
            const inPlaceDecision = buildAutoModeInPlaceOfClassifierDecision({
              toolName: tool.name,
              surface: fallbackSurface,
              canAskUser:
                !layeredPermissionContext.shouldAvoidPermissionPrompts &&
                !context.options?.isNonInteractiveSession,
              answeredOverNetwork: context.forRemoteExecution === true,
              heldByAutoModeDenyRule: autoModeHasDenyRules(),
              reason: classifierResult.reason,
            })
            if (inPlaceDecision.behavior === 'ask') {
              logEvent('tengu_auto_mode_fallback_to_ask', {
                reason:
                  'in_place_of_classifier' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                toolName: sanitizeToolNameForAnalytics(tool.name),
              })
              return {
                ...result,
                ...inPlaceDecision,
              } as PermissionDecision
            }
            return inPlaceDecision
          }
          // Official 2.1.339 (#56): When auto mode's safety classifier cannot
          // run and an interactive user can answer, fall back to asking the
          // user (`asked_in_pane`) instead of fail-closed hard-denying. Keep
          // fail-closed deny only when non-interactive / unattended.
          const canAskInteractiveUserOnUnavailable =
            !layeredPermissionContext.shouldAvoidPermissionPrompts &&
            !context.options?.isNonInteractiveSession &&
            effectiveModeForAuto !== 'dontAsk' &&
            layeredPermissionContext.denyInsteadOfPrompting !== true
          if (canAskInteractiveUserOnUnavailable) {
            logEvent('tengu_auto_mode_fallback_to_ask', {
              reason:
                'asked_in_pane' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              toolName: sanitizeToolNameForAnalytics(tool.name),
            })
            return result
          }
          logForDebugging(
            classifierResult.retryAfterMs === undefined
              ? `${AUTO_MODE_NO_CHECK_IN_SESSION_REASON}, and nobody can be asked to approve it here`
              : 'Auto mode classifier told to wait by the API, denying (fail closed)',
            { level: 'warn' },
          )
          let unavailableMessage = buildClassifierUnavailableMessage(
            tool.name,
            classifierResult.model,
            classifierResult.httpStatus,
            classifierResult.errorKind,
            classifierResult.retryAfterMs,
          )
          // Official 2.1.337 (#380): attach actionable gateway / cloud-provider /
          // self-hosted-runner diagnostic when the safety check was refused/blocked.
          const apiProvider = getAPIProvider()
          const diagnosticEnv: AutoModeSafetyCheckFailureEnvironment =
            process.env.CLAUDE_CODE_SELF_HOSTED_RUNNER === '1'
              ? { kind: 'selfHostedRunner' }
              : isFirstPartyBehindLlmGateway() || apiProvider === 'gateway'
                ? {
                    kind: 'gateway',
                    gatewayName: describeClassifierGatewayHost(),
                  }
                : apiProvider === 'bedrock' ||
                    apiProvider === 'vertex' ||
                    apiProvider === 'foundry' ||
                    apiProvider === 'mantle'
                  ? { kind: 'cloudProvider', provider: apiProvider }
                  : { kind: 'firstParty' }
          if (
            diagnosticEnv.kind !== 'firstParty' ||
            classifierResult.httpStatus === 401 ||
            classifierResult.httpStatus === 403
          ) {
            const refusedDiagnostic =
              formatAutoModeSafetyCheckRefusedDiagnostic({
                environment: diagnosticEnv,
                httpStatus: classifierResult.httpStatus,
                refused:
                  classifierResult.httpStatus === 401 ||
                  classifierResult.httpStatus === 403,
              })
            if (!unavailableMessage.includes(refusedDiagnostic)) {
              unavailableMessage = `${unavailableMessage} ${refusedDiagnostic}`
            }
          }
          const inputTooLongDetail = formatServerUnavailableInputTooLongDetail(
            classifierResult.errorKind,
          )
          if (
            inputTooLongDetail !== undefined &&
            !unavailableMessage.includes(inputTooLongDetail)
          ) {
            unavailableMessage = `${unavailableMessage} ${inputTooLongDetail.trim()}`
          }
          return {
            behavior: 'deny',
            decisionReason: {
              type: 'classifier',
              classifier: 'auto-mode',
              reason: 'Classifier unavailable',
            },
            message: unavailableMessage,
          }
        }

        // densable 2.1.225: stop_reason==="refusal" → refuse without denial counter.
        if (classifierResult.refusedBySafeguard) {
          if (avoidsPromptsByNature(layeredPermissionContext)) {
            throw new AbortError(
              'Agent aborted: auto mode classifier request refused by the safety safeguard in headless mode',
            )
          }
          logForDebugging(
            'Auto mode classifier request refused by the safety safeguard, denying (exempt from the denial counter)',
            { level: 'warn' },
          )
          return {
            behavior: 'deny',
            decisionReason: {
              type: 'classifier',
              classifier: 'auto-mode',
              reason: classifierResult.reason,
              noVerdict: true,
            },
            message: buildYoloRejectionMessage(classifierResult.reason, {
              refused: true,
            }),
          }
        }

        logForDebugging(
          `Auto mode classifier blocked action: ${classifierResult.reason}`,
          { level: 'warn' },
        )

        // densable AL then Xe onBlock flag allow.
        const newDenialState = recordDenial(denialState)
        persistDenialState(context, newDenialState)

        if (classifierOnly?.onBlock === 'flag') {
          stashHandbackClassifierResult(toolUseID, {
            kind: 'blocked',
            reason: classifierResult.reason,
          })
          return {
            behavior: 'allow',
            updatedInput: result.updatedInput ?? input,
            decisionReason: {
              type: 'classifier',
              classifier: 'auto-mode',
              reason: `Flagged by the classifier, delivered with its warning: ${classifierResult.reason}`,
            },
          }
        }

        // If denial limit hit, fall back to prompting so the user
        // can review. We check after the classifier so we can include
        // its reason in the prompt. (Official 2.1.337: `AskUserQuestion`
        // classified as unsafe is denied without falling back to the dialog.)
        const denialLimitResult = classifyAskUserQuestion
          ? null
          : handleDenialLimitExceeded(
              newDenialState,
              appState,
              classifierResult.reason,
              assistantMessage,
              tool,
              result,
              context,
            )
        if (denialLimitResult) {
          return denialLimitResult
        }

        // Official 2.1.347 / 2.1.348 / 2.1.353 (#514, #236, #490): enqueue a
        // post-turn allow prompt card when auto mode blocked the action with a
        // real reason (never for stand-in / missing reasons), preserving
        // Claude's command description and enabling session-allow for pipes/`&&`.
        if (
          !layeredPermissionContext.shouldAvoidPermissionPrompts &&
          !context.options?.isNonInteractiveSession &&
          !classifyAskUserQuestion
        ) {
          const cmdStr =
            typeof (input as { command?: unknown })?.command === 'string'
              ? (input as { command: string }).command
              : undefined
          const descStr =
            typeof (input as { description?: unknown })?.description ===
            'string'
              ? (input as { description: string }).description
              : undefined
          enqueueBlockedAutoModeOffer({
            toolName: tool.name,
            toolUseId: toolUseID,
            command: cmdStr,
            input,
            description: descStr,
            reason: classifierResult.reason,
            isStandInReason:
              (classifierResult as { isStandInReason?: boolean })
                .isStandInReason === true,
            noVerdict:
              (classifierResult as { noVerdict?: boolean }).noVerdict === true,
            isOrgAskCapped:
              (tool.mcpInfo as { effectiveMaxPermission?: string } | undefined)
                ?.effectiveMaxPermission === 'ask',
            subagentId: context.agentId,
            subagentDescription: context.agentType,
            apiProvider: getAPIProvider(),
            behindGateway: isFirstPartyBehindLlmGateway(),
          })
        }

        return {
          behavior: 'deny',
          decisionReason: {
            type: 'classifier',
            classifier: 'auto-mode',
            reason: classifierResult.reason,
          },
          message: buildYoloRejectionMessage(classifierResult.reason, {
            allowRuleToolName: getAutoModeDenialAllowRuleToolName(
              tool,
              input,
              result,
              context,
            ),
          }),
        }
      }

      // Reset consecutive denials on success
      const newDenialState = recordSuccess(denialState)
      persistDenialState(context, newDenialState)

      // Official 2.1.337 (`chunk-872997pb.js` `if (us) return l(...), Lt`):
      // When the classifier clears `AskUserQuestion`, still return the original
      // `ask` result so the interactive question dialog is shown to the user.
      if (classifyAskUserQuestion) {
        logEvent('tengu_auto_mode_fallback_to_ask', {
          reason:
            'requires_user_interaction' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
        })
        return result
      }

      // Official 2.1.352: when a recursive delete was covered by an ask rule
      // and cleared by the safety classifier, still open the ask rule's prompt
      // rather than silently auto-allowing past the ask rule.
      if (recursiveDeleteWithAskRule) {
        logEvent('tengu_auto_mode_fallback_to_ask', {
          reason:
            'ask_rule' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
        })
        return result
      }

      // Official `FYn` / `po`: gate classifier allow on `!mustAskPerson`
      // (`hookAskFloor` or `personOnly: true`) — deny in `dontAsk`/non-interactive,
      // re-surface original `ask` otherwise.
      return finalizeAutoAllow({
        behavior: 'allow',
        updatedInput: input,
        decisionReason: {
          type: 'classifier',
          classifier: 'auto-mode',
          reason: classifierResult.reason,
        },
      })
    }

    // When permission prompts should be avoided (e.g., background/headless agents,
    // or remote_cowork_trigger scheduled sessions #973), run PermissionRequest
    // hooks first (unless remote_cowork_trigger fast-deny) and auto-deny if no
    // hook provides a decision.
    if (
      layeredPermissionContext.shouldAvoidPermissionPrompts ||
      hasAsksNoHost(context) ||
      process.env.CLAUDE_CODE_ENTRYPOINT === 'remote_cowork_trigger'
    ) {
      if (process.env.CLAUDE_CODE_ENTRYPOINT === 'remote_cowork_trigger') {
        return {
          behavior: 'deny',
          decisionReason: {
            type: 'asyncAgent',
            reason:
              'Permission prompts are not available in scheduled Cowork sessions',
          },
          message: AUTO_REJECT_MESSAGE(tool.name),
        }
      }
      const hookDecision = await runPermissionRequestHooksForHeadlessAgent(
        tool,
        input,
        toolUseID,
        context,
        layeredPermissionContext.mode,
        result.suggestions,
      )
      if (hookDecision) {
        if (
          !(result.hooksMayAllow === false && hookDecision.behavior === 'allow')
        ) {
          return hookDecision
        }
      }
      if (result.refusal !== undefined) {
        return result.refusal
      }
      const hasExplicitCause =
        result.decisionReason !== undefined &&
        (result.decisionReason.type === 'safetyCheck' ||
          (result.decisionReason.type === 'other' &&
            result.decisionReason.reason.length > 0))
      const baseHeadlessMsg = hasExplicitCause
        ? formatNonInteractiveAskCauseMessage(result)
        : AUTO_REJECT_MESSAGE(tool.name)
      // Official 2.1.348 (#491): In `claude -p` (non-interactive), when an
      // allow rule covers a program directly but not through `xargs`, give
      // Claude a clear hint to run the program directly instead of giving up.
      const xargsHint =
        tool.name === BASH_TOOL_NAME &&
        typeof (input as { command?: unknown })?.command === 'string'
          ? findXargsDirectAllowHint(
              (input as { command: string }).command,
              getRuleByContentsForToolName(
                layeredPermissionContext,
                BASH_TOOL_NAME,
                'allow',
              ).keys(),
            )
          : null
      return {
        behavior: 'deny',
        decisionReason: {
          type: 'asyncAgent',
          reason: 'Permission prompts are not available in this context',
        },
        message: xargsHint
          ? `${baseHeadlessMsg}\n${xargsHint}`
          : baseHeadlessMsg,
      }
    }
  }

  if (
    result.behavior === 'ask' &&
    askIsHeldForQueuedMessage(
      { tool, toolUseContext: context, forceDecision },
      toolUseID,
      assistantMessage,
    )
  ) {
    return {
      behavior: 'deny',
      message: HELD_FOR_QUEUED_MESSAGE_TOOL_RESULT,
      decisionReason: HELD_FOR_QUEUED_MESSAGE_DECISION_REASON,
    }
  }

  return result
}

/**
 * Official 2.1.339 (#49): When the user switches to auto mode mid-reply on a
 * direct Anthropic connection, immediately re-evaluate remaining queued/pending
 * tool calls under auto mode (logging `tengu_auto_mode_subsequent_approval`)
 * so fewer remaining edits/commands ask for approval.
 */
export function shouldReevaluateQueuedToolUnderAutoMode(opts: {
  previousMode: string
  currentMode: string
  toolName: string
  provider?: string
}): boolean {
  const provider = opts.provider ?? getAPIProvider()
  if (
    opts.previousMode !== 'auto' &&
    opts.currentMode === 'auto' &&
    provider === 'firstParty'
  ) {
    logEvent('tengu_auto_mode_subsequent_approval', {
      toolName: sanitizeToolNameForAnalytics(opts.toolName),
    })
    return true
  }
  return false
}

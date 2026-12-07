/**
 * densable consecutive-unavailable hold (vPt / Y7o / TPt / COo / EPt / cLt / X7o).
 */
import {
  clearClassifierChecking,
  setClassifierChecking,
} from '../classifierApprovals.js'
import {
  clearAutoModeUnavailableResponses,
  countAutoModeUnavailableResponsesInARow,
  dropAutoModeUnavailableResponsesOfOtherTurns,
  getAutoModeUnavailableResponse,
  noteAutoModeUnavailableResponse,
  setAutoModeUnavailableStopNotice,
} from '../../bootstrap/state.js'
import type { RetryStatus } from '../advisorNetworkStall.js'
import { describeClassifierGatewayHost } from '../../services/api/autoModeServerFallbackNotice.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { getRetryDelay } from '../../services/api/withRetry.js'
import type { Tool } from '../../Tool.js'

/** densable `Ib`. */
export const AUTO_MODE_UNAVAILABLE_STREAK_LIMIT = 10

/** Official 2.1.319 `s1s` (#1730). */
export const SERVER_CALL_UNAVAILABLE_INPUT_TOO_LONG =
  'server_call_unavailable_input_too_long'

/**
 * Official 2.1.319 `jFo` detail suffix for `server_call_unavailable_input_too_long` (#1730).
 */
export function formatServerUnavailableInputTooLongDetail(
  errorKind: string | undefined,
): string | undefined {
  if (errorKind === SERVER_CALL_UNAVAILABLE_INPUT_TOO_LONG) {
    return ' (the conversation is too long for the check)'
  }
  return undefined
}

export type AutoModeNoServerCheckReason =
  | 'context_too_large'
  | 'not_requested'
  | 'not_served'
  | 'no_allowed_model'
  | 'betas_off'
  | 'own_switch_off'
  | 'not_offered'

/**
 * Official 2.1.319 `FEr` (#1730): user-facing explanation when auto mode's
 * server-side safety check cannot run (including `context_too_large` when
 * permission rules / `autoMode` settings exceed ~1 MB).
 */
export function formatAutoModeNoServerCheckNotice({
  why,
  asks,
  heldByDenyRules = false,
  gatewayName,
}: {
  why: AutoModeNoServerCheckReason
  asks: boolean
  heldByDenyRules?: boolean
  gatewayName?: string
}): string {
  const defaultGuidance = 'Switch to another permission mode to continue.'
  let reasonSentence: string
  let actionSentence: string
  switch (why) {
    case 'context_too_large':
      reasonSentence =
        "Its safety check runs on the server, and this session's permission rules and auto mode settings are too large to send to it."
      actionSentence =
        'To use auto mode, shorten the deny and ask rules under permissions and the lists under autoMode in your settings to under about 1 MB in all. If your organization or the app that runs this session sets them, only its admin can change them.'
      break
    case 'no_allowed_model':
      reasonSentence =
        "None of the models allowed to check this session's actions can be used here."
      actionSentence =
        'Ask whoever runs this machine which models its provider offers, or ask your admin whether its model settings block them.'
      break
    case 'not_requested':
      reasonSentence = `Its safety check runs on the server, and Claude Code's requests in this conversation don't ask for it${gatewayName !== undefined ? `, which can happen after ${gatewayName} rejects one that does` : ''}.`
      actionSentence = `A new conversation may bring the check back. ${gatewayName !== undefined ? `If it doesn't, ask whoever runs ${gatewayName} to pass Claude Code's server-side safety check through.` : defaultGuidance}`
      break
    case 'not_served':
      reasonSentence =
        gatewayName !== undefined
          ? `Its safety check runs on the server, and your requests go through ${gatewayName}, which doesn't pass it through.`
          : "Its safety check runs on the server, and the server isn't running it for this session."
      actionSentence =
        gatewayName !== undefined
          ? `To use auto mode, ask whoever runs ${gatewayName} to pass Claude Code's server-side safety check through.`
          : defaultGuidance
      break
    default:
      reasonSentence =
        "Its safety check runs on the server, and the server isn't running it for this session."
      actionSentence = defaultGuidance
      break
  }
  const fallbackSentence = asks
    ? 'Actions that need the check now ask for your approval. To work without these prompts, switch permission mode with Shift+Tab.'
    : heldByDenyRules
      ? 'The settings here hold auto mode deny rules, which only the automatic check applies, so every action that needs the check is refused and you are not asked. To run these actions, use another permission mode.'
      : 'Nobody can be asked to approve actions in this session, so every action that needs the check is refused. To run these actions, use another permission mode.'
  return [
    "Auto mode can't check actions in this session.",
    reasonSentence,
    fallbackSentence,
    actionSentence,
  ].join(' ')
}

/**
 * densable `zTn` — `decisionReason.reason` on the X7o stop denial, not the
 * user-facing copy.
 */
export const AUTO_MODE_UNAVAILABLE_STOP_REASON =
  'Auto mode unavailable — stopped after repeated responses with no safety verdict'

/** densable `cpo=!0` — leftover-at-limit always resets the streak. */
const RESET_UNAVAILABLE_STREAK_AT_LIMIT = true

/** densable `dpo`. */
const defaultScheduleTimeout = (fn: () => void, ms: number): (() => void) => {
  const handle = setTimeout(fn, ms)
  return () => clearTimeout(handle)
}

export type AutoModeUnavailableHoldResult =
  | { kind: 'stop'; position: number; recorded: boolean }
  | { kind: 'deny'; position: number; interrupted: boolean }

export type AutoModeUnavailableWaitBanner = {
  position: number
  limit: number
  delayMs: number
}

export type AutoModeUnavailableHoldOptions = {
  runKey: string
  signal: AbortSignal
  scheduleTimeout?: (fn: () => void, ms: number) => () => void
  onWait?: (banner: AutoModeUnavailableWaitBanner | null) => void
}

/** densable `xV`. */
export function autoModeUnavailableRunKey(agentId?: string): string {
  return agentId ?? 'main'
}

/** densable `upo` — `BL(attempt)` on existing getRetryDelay. */
export function autoModeUnavailableDelayMs(attempt: number): number {
  return getRetryDelay(attempt)
}

/** densable `TPt`. */
export function isConsecutiveUnavailableErrorKind(
  errorKind: string | undefined,
  perCall: boolean,
): boolean {
  if (errorKind === undefined) return false
  if (errorKind.startsWith('server_call_unavailable_')) {
    return errorKind !== 'server_call_unavailable_truncated'
  }
  return (
    errorKind.startsWith('server_unavailable_') ||
    errorKind === 'server_stream_ended' ||
    errorKind === 'server_unrecognized_result' ||
    (!perCall &&
      (errorKind === 'server_no_result' ||
        errorKind === 'server_unsupported' ||
        errorKind === 'server_thread_unsupported'))
  )
}

/** densable `COo`. */
export function autoModeUnavailableAgentStopCopy(): string {
  return `Auto mode is unavailable: the server returned no safety verdict for ${AUTO_MODE_UNAVAILABLE_STREAK_LIMIT} responses in a row, so this agent was stopped before it finished. Nobody interrupted it; whatever it returned is partial. Retrying now will likely stop the same way — wait for the user's next message.`
}

/** densable `EPt`. */
export function autoModeUnavailableToolStopCopy(toolName: string): string {
  return `Auto mode is unavailable: the server returned no safety verdict for ${AUTO_MODE_UNAVAILABLE_STREAK_LIMIT} responses in a row, so ${toolName} was not run and this turn has ended. Wait for the user's next message before doing anything further.`
}

/** densable `cLt`. */
export function autoModeUnavailableUserStopCopy(gatewayHost?: string): string {
  const copy = `Auto mode is unavailable — the server returned no safety verdict for the last ${AUTO_MODE_UNAVAILABLE_STREAK_LIMIT} responses, so Claude stopped. Send a message to try again, or switch out of auto mode.`
  return gatewayHost === undefined
    ? copy
    : `${copy} Requests in this session go through ${gatewayHost}; a proxy that alters responses could cause this.`
}

/** densable `nie`. */
export function clearAutoModeUnavailableStreakIfAny(runKey: string): void {
  if (countAutoModeUnavailableResponsesInARow(runKey) > 0) {
    clearAutoModeUnavailableResponses(runKey)
  }
}

/** densable `fpo`. */
export function waitAutoModeUnavailableHold(
  delayMs: number,
  position: number,
  options: Pick<
    AutoModeUnavailableHoldOptions,
    'signal' | 'scheduleTimeout' | 'onWait'
  >,
): Promise<boolean> {
  const scheduleTimeout = options.scheduleTimeout ?? defaultScheduleTimeout
  const notify = (banner: AutoModeUnavailableWaitBanner | null): void => {
    try {
      options.onWait?.(banner)
    } catch (err) {
      logForDebugging(
        `[server-classifier] retry banner update failed: ${errorMessage(err)}`,
        { level: 'warn' },
      )
    }
  }
  return new Promise(resolve => {
    let cancel = (): void => {}
    const finish = (completed: boolean): void => {
      cancel()
      options.signal.removeEventListener('abort', onAbort)
      notify(null)
      resolve(completed)
    }
    const onAbort = (): void => finish(false)
    options.signal.addEventListener('abort', onAbort, { once: true })
    notify({
      position,
      limit: AUTO_MODE_UNAVAILABLE_STREAK_LIMIT,
      delayMs,
    })
    cancel = scheduleTimeout(() => finish(true), delayMs)
  })
}

/** densable `vPt`. */
export async function holdForConsecutiveAutoModeUnavailable(
  request: unknown,
  options: AutoModeUnavailableHoldOptions,
): Promise<AutoModeUnavailableHoldResult> {
  const existing = getAutoModeUnavailableResponse(request)
  if (existing !== undefined) {
    return existing.position >= AUTO_MODE_UNAVAILABLE_STREAK_LIMIT
      ? {
          kind: 'stop',
          position: existing.position,
          recorded: false,
        }
      : {
          kind: 'deny',
          position: existing.position,
          interrupted: !(await existing.waited),
        }
  }
  let inRow = countAutoModeUnavailableResponsesInARow(options.runKey)
  if (options.signal.aborted) {
    return { kind: 'deny', position: inRow, interrupted: true }
  }
  if (
    RESET_UNAVAILABLE_STREAK_AT_LIMIT &&
    inRow >= AUTO_MODE_UNAVAILABLE_STREAK_LIMIT
  ) {
    clearAutoModeUnavailableResponses(options.runKey)
    inRow = 0
  }
  const activeTurn =
    (options as { turn?: number | string; turnNow?: number | string }).turn ??
    (options as { turnNow?: number | string }).turnNow
  if (activeTurn !== undefined) {
    dropAutoModeUnavailableResponsesOfOtherTurns(options.runKey, activeTurn)
    inRow = countAutoModeUnavailableResponsesInARow(options.runKey)
  }
  const noCheck = (options as { noCheck?: boolean }).noCheck
  const turn = (options as { turn?: number | string }).turn
  const extraFields = {
    ...(turn !== undefined ? { turn } : {}),
    ...(noCheck ? { noCheck } : {}),
  }
  const position = inRow + 1
  if (position >= AUTO_MODE_UNAVAILABLE_STREAK_LIMIT) {
    noteAutoModeUnavailableResponse(request, {
      runKey: options.runKey,
      position,
      waited: Promise.resolve(true),
      ...extraFields,
    })
    return { kind: 'stop', position, recorded: true }
  }
  const delayMs = autoModeUnavailableDelayMs(position)
  const waited = waitAutoModeUnavailableHold(delayMs, position, options)
  noteAutoModeUnavailableResponse(request, {
    runKey: options.runKey,
    position,
    waited,
    ...extraFields,
  })
  return {
    kind: 'deny',
    position,
    interrupted: !(await waited),
  }
}

type HoldOnUnavailableContext = {
  agentId?: string
  abortController: AbortController
  scheduleTimeout?: (fn: () => void, ms: number) => () => void
  setRetryStatus?: (status: RetryStatus | null) => void
}

/**
 * densable `Y7o(e,n,r,s)` — WPe/qne are leftover setClassifierChecking /
 * clearClassifierChecking (module Set, not React bag).
 */
export async function holdOnAutoModeUnavailable(
  request: unknown,
  context: HoldOnUnavailableContext,
  toolUseId: string,
): Promise<AutoModeUnavailableHoldResult> {
  setClassifierChecking(toolUseId)
  try {
    return await holdForConsecutiveAutoModeUnavailable(request, {
      runKey: autoModeUnavailableRunKey(context.agentId),
      signal: context.abortController.signal,
      scheduleTimeout: context.scheduleTimeout,
      onWait: banner => {
        if (banner === null) {
          context.setRetryStatus?.(null)
          return
        }
        logForDebugging(
          `[server-classifier] no usable verdict for ${banner.position} response(s) in a row; holding this response's denials ${banner.delayMs}ms before the model may retry (${banner.position}/${banner.limit})`,
          { level: 'warn' },
        )
        context.setRetryStatus?.({
          kind: 'auto_mode_unavailable',
          attempt: banner.position,
          maxRetries: banner.limit,
          retryInMs: banner.delayMs,
          deadline: Date.now() + banner.delayMs,
        })
      },
    })
  } finally {
    clearClassifierChecking(toolUseId)
  }
}

/**
 * Official 2.1.328 `kLs` (`chunk@294254613.js @3717400` + `chunk@283886268.js @9666`):
 * host-facing stop codes populated on `decisionReason.hostCode` for headless/cloud turns.
 */
export type AutoModeUnavailableStopReason =
  | 'no_verdict'
  | 'no_classifier_for_session'
  | 'no_classifier_for_call'

export type AutoModeUnavailableHostCode =
  | 'auto_mode_stop_no_verdict'
  | 'auto_mode_stop_no_check_in_session'
  | 'auto_mode_stop_no_result_for_calls'

export const AUTO_MODE_UNAVAILABLE_HOST_CODES: Readonly<
  Record<AutoModeUnavailableStopReason, AutoModeUnavailableHostCode>
> = {
  no_verdict: 'auto_mode_stop_no_verdict',
  no_classifier_for_session: 'auto_mode_stop_no_check_in_session',
  no_classifier_for_call: 'auto_mode_stop_no_result_for_calls',
}

/**
 * Official 2.1.328 `Cao` (formerly `X7o`) — consecutive-unavailable stop denial.
 */
export function denyAutoModeUnavailableStop(
  tool: Tool,
  context: { agentId?: string },
  recorded: boolean,
  stopReason: AutoModeUnavailableStopReason = 'no_verdict',
): {
  behavior: 'deny'
  decisionReason: {
    type: 'classifier'
    classifier: 'auto-mode'
    reason: string
    noVerdict: true
    hostCode: AutoModeUnavailableHostCode
    endsTurn: true
  }
  message: string
  endsTurn: true
} {
  if (recorded) {
    const isSubagent = context.agentId !== undefined
    logEvent('tengu_auto_mode_unavailable_stop', {
      reason:
        stopReason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      isSubagent,
      gatewayConfigured: describeClassifierGatewayHost() !== undefined,
    })
    logForDebugging(
      `[server-classifier] no usable verdict for ${AUTO_MODE_UNAVAILABLE_STREAK_LIMIT} responses in a row; stopping the ${isSubagent ? "agent's run" : 'turn'}`,
      { level: 'warn' },
    )
    if (isSubagent) {
      setAutoModeUnavailableStopNotice(
        'Auto mode stopped a subagent because the safety check was unavailable.',
      )
    }
  }
  return {
    behavior: 'deny',
    decisionReason: {
      type: 'classifier',
      classifier: 'auto-mode',
      reason: AUTO_MODE_UNAVAILABLE_STOP_REASON,
      noVerdict: true,
      hostCode: AUTO_MODE_UNAVAILABLE_HOST_CODES[stopReason],
      endsTurn: true,
    },
    message: autoModeUnavailableToolStopCopy(tool.name),
    endsTurn: true,
  }
}

/**
 * Official 2.1.336 (#217 `chunk-872997pb.js@1228888` `PJ`):
 * Route Bash/PowerShell commands carrying `allowed_domains` or requiring
 * safety review through the auto-mode safety classifier (`classifierApprovable: true`)
 * rather than fast-pathing past classifier inspection.
 */
export function buildAutoModeShellReviewDecision(opts: {
  toolName: 'Bash' | 'PowerShell' | string
  hasAllowedDomains?: boolean
  command?: string
  isCompoundOrScripted?: boolean
  updatedInput?: Record<string, unknown>
}): {
  behavior: 'ask'
  message: string
  updatedInput?: Record<string, unknown>
  decisionReason: {
    type: 'safetyCheck'
    reason: string
    classifierApprovable: true
  }
} | null {
  if (opts.hasAllowedDomains) {
    return {
      behavior: 'ask',
      message: `${opts.toolName} carries allowed_domains, which the auto-mode classifier reviews together with the command.`,
      ...(opts.updatedInput !== undefined && {
        updatedInput: opts.updatedInput,
      }),
      decisionReason: {
        type: 'safetyCheck',
        reason: `A ${opts.toolName} call that carries allowed_domains is reviewed by the auto-mode classifier; allow rules and hook allows approve the command, not the hosts.`,
        classifierApprovable: true,
      },
    }
  }
  if (
    opts.isCompoundOrScripted ||
    (opts.command !== undefined &&
      (/[;&|`$()]|\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm|iex|Invoke-Expression)\b/i.test(
        opts.command,
      ) ||
        opts.command.includes('\n')))
  ) {
    return {
      behavior: 'ask',
      message: `${opts.toolName} command requires auto-mode safety review.`,
      ...(opts.updatedInput !== undefined && {
        updatedInput: opts.updatedInput,
      }),
      decisionReason: {
        type: 'safetyCheck',
        reason: `Auto mode reviews this ${opts.toolName} command with the safety classifier before running it.`,
        classifierApprovable: true,
      },
    }
  }
  return null
}

export type AutoModeFallbackSurface =
  | 'vscode'
  | 'desktop_code_tab'
  | 'background_agent'
  | 'terminal'
  | 'headless'

export type AutoModeInPlaceOfClassifierDecision =
  | {
      behavior: 'ask'
      message: string
      inPlaceOfClassifier: true
      defaultToNo: true
      suppressAlwaysAllowRule: true
      hooksMayAllow: false
      askRequiresUserInteraction: true
      localDisplayOnly: true
      personOnly: true
      decisionReason: {
        type: 'other'
        reason: string
      }
    }
  | {
      behavior: 'deny'
      message: string
      decisionReason: {
        type: 'classifier'
        classifier: 'auto-mode'
        reason: string
      }
    }

/**
 * Official 2.1.337 (#369 `chunk-872997pb.js@5310305`):
 * When auto mode's safety check cannot run in VS Code, Claude Desktop Code tab,
 * or background agents, ask the user for approval (`inPlaceOfClassifier: true`,
 * `defaultToNo: true`, `suppressAlwaysAllowRule: true`, `hooksMayAllow: false`)
 * instead of hard-refusing, while still refusing network/Remote Control approvals
 * and headless sessions where nobody can approve.
 */
export function buildAutoModeInPlaceOfClassifierDecision(opts: {
  toolName: string
  surface: AutoModeFallbackSurface
  canAskUser?: boolean
  answeredOverNetwork?: boolean
  heldByAutoModeDenyRule?: boolean
  reason?: string
}): AutoModeInPlaceOfClassifierDecision {
  if (opts.answeredOverNetwork) {
    return {
      behavior: 'deny',
      message: `${opts.toolName} was not run: an approval given while Remote Control is on doesn't count in the check's place.`,
      decisionReason: {
        type: 'classifier',
        classifier: 'auto-mode',
        reason:
          "an approval given while Remote Control is on doesn't count in the check's place",
      },
    }
  }
  const canPrompt =
    opts.canAskUser !== false &&
    opts.heldByAutoModeDenyRule !== true &&
    opts.surface !== 'headless'
  if (!canPrompt) {
    return {
      behavior: 'deny',
      message: `${opts.toolName} was not run: auto mode's safety check cannot judge this call in this session, and nobody can be asked to approve it here. This is not a judgment that it is unsafe.`,
      decisionReason: {
        type: 'classifier',
        classifier: 'auto-mode',
        reason:
          opts.reason ??
          "auto mode's safety check cannot run and nobody can approve this call",
      },
    }
  }
  const reason =
    opts.reason ??
    "Auto mode's safety check could not run for this action; asking you to approve it in the check's place."
  return {
    behavior: 'ask',
    message: reason,
    inPlaceOfClassifier: true,
    defaultToNo: true,
    suppressAlwaysAllowRule: true,
    hooksMayAllow: false,
    askRequiresUserInteraction: true,
    localDisplayOnly: true,
    personOnly: true,
    decisionReason: {
      type: 'other',
      reason,
    },
  }
}

export type AutoModeSafetyCheckFailureEnvironment =
  | { kind: 'gateway'; gatewayName?: string }
  | {
      kind: 'cloudProvider'
      provider: 'bedrock' | 'vertex' | 'foundry' | 'mantle'
    }
  | { kind: 'selfHostedRunner' }
  | { kind: 'firstParty' }

/**
 * Official 2.1.337 (#380 `chunk-872997pb.js@5310305,5332952`):
 * Actionable diagnostic naming that auto mode's safety check was refused or
 * may be blocked, and who can fix it on gateways, cloud providers, and
 * self-hosted runners.
 */
export function formatAutoModeSafetyCheckRefusedDiagnostic(opts: {
  environment: AutoModeSafetyCheckFailureEnvironment
  httpStatus?: number
  refused?: boolean
}): string {
  const statusSuffix =
    opts.httpStatus !== undefined ? ` (HTTP ${opts.httpStatus})` : ''
  const verb = opts.refused ? 'was refused' : 'may be blocked'
  switch (opts.environment.kind) {
    case 'gateway': {
      const host = opts.environment.gatewayName ?? 'your LLM gateway'
      return `Auto mode's safety check ${verb}${statusSuffix} because requests go through ${host}. Ask your gateway or organization administrator to allow and pass through Claude Code's auto-mode safety check requests, or switch out of auto mode.`
    }
    case 'cloudProvider': {
      const providerLabel =
        opts.environment.provider === 'bedrock'
          ? 'Amazon Bedrock'
          : opts.environment.provider === 'mantle'
            ? 'Amazon Bedrock (Mantle)'
            : opts.environment.provider === 'vertex'
              ? 'Google Vertex AI'
              : 'Microsoft Foundry'
      return `Auto mode's safety check ${verb}${statusSuffix} on ${providerLabel}. Ask your cloud administrator to enable the safety-check model/permissions in ${providerLabel} or check your provider configuration, or switch out of auto mode.`
    }
    case 'selfHostedRunner':
      return `Auto mode's safety check ${verb}${statusSuffix} on this self-hosted runner. Ask the self-hosted runner operator to check runner network/gateway policy and managed settings for auto mode, or switch out of auto mode.`
    case 'firstParty':
      return `Auto mode's safety check ${verb}${statusSuffix}. Try again or switch to another permission mode.`
  }
}

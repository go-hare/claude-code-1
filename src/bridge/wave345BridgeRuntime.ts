/**
 * Official 2.1.339–2.1.345 Remote Control & Bridge shared runtime helpers.
 *
 * Wired into BOTH v1 (`replBridge.ts`) AND v2 (`remoteBridgeCore.ts`) bridges,
 * plus `initReplBridge.ts`, `bridgeMessaging.ts`, `bridgeApi.ts`, `remintRecovery.ts`,
 * `hostSignedOut.ts`, `bridgeEnabled.ts`, `bridgeUI.ts`, and `HeadlessControlPlane.ts`.
 *
 * Covers:
 * - #4:   Code Mode support in Remote Control, `/background`, and `/fork`
 * - #5:   Paginated / live follow `get_task_output` (`after`, `follow`, `done`, `lostOutput`, `appendTrailer`, `taskOutputSwapRefused`)
 * - #36:  Synthetic / host-initiated automatic "continue" origin classification (`bridge_projects_human_origin`, `tengu_bridge_ingress_demoted`)
 * - #39:  Preserve Remote Control multi-question card answers when typing final answer (`typeInstead`, `keepsOpenAsk`, `remoteBrowserCardAnswers`)
 * - #40:  Mirror `/goal` (`active_goal` / `goal_status` / `session_goal`) over bridge
 * - #54:  Terminal consent prompt before Remote Control autostart (`tengu_rc_autostart_resolved`, `tengu_iterative_dusk`)
 * - #134: Startup typeahead isolation from Remote Control consent prompt (`remote-control-auto-on`)
 * - #159: Unread inbound bridge message requeue on shutdown/restart (`requeue_if_interrupted_within_ms`, `pendingBesidesTop`)
 * - #169: Account identity change detection (`held_reply_account_changed`, `remoteControlLockReason`, `signedInAs`)
 * - #194: Transcript upload ack barrier (`noteTranscriptUploadAccepted`, `transcriptUploadAccepted`) before Open in Terminal / `/teleport`
 * - #234: Transient 401/403 single-refusal retry + remint before teardown
 * - #235: Preserve authoritative custom title (`latestAppliedName`) across reconnect & propagate outbound
 * - #236: Safeguard model fallback mirror system frames (`model_fallback`, `model_refusal_no_fallback`, `model_consent_fallback`, `safeguard_fallback_by_category`)
 * - #337: Clock-skew-aware token refresh (`Date` header / `clockSkewCorrected`) & ANSI-free log output
 * - #338: Sync remote session title changed while terminal/VS Code was closed (`customTitleFromTail`, `sessionTitleChanged`)
 * - #392: Remote Control Fast mode switch (`fast_mode_state`, `fast_mode_disabled_reason`, `fastModeState`, `fastModeDisabledReason`)
 */

import { randomUUID } from 'crypto'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logForDebugging } from '../utils/debug.js'
import { getBootstrapSessionHost, HostSlot } from '../utils/sessionHost.js'

function meta(
  s: string,
): AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  return s as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
}

// ---------------------------------------------------------------------------
// #4: Code Mode support in Remote Control, /background, and /fork
// ---------------------------------------------------------------------------

export type BridgeCodeModeDecision = {
  allowed: boolean
  codeModeRouted: boolean
  codeModeWhy: string
  code_mode_refusal?: string
}

export function resolveBridgeCodeModePropagation(input: {
  codeModeOptIn: boolean
  isRemoteControl?: boolean
  isBackground?: boolean
  isFork?: boolean
  isTeammate?: boolean
}): BridgeCodeModeDecision {
  if (!input.codeModeOptIn) {
    return {
      allowed: false,
      codeModeRouted: false,
      codeModeWhy: 'opt_in_off',
    }
  }
  if (input.isTeammate) {
    return {
      allowed: false,
      codeModeRouted: false,
      codeModeWhy: 'teammate_restricted',
      code_mode_refusal: 'teammate',
    }
  }
  if (input.isRemoteControl) {
    return {
      allowed: true,
      codeModeRouted: true,
      codeModeWhy: 'remote_control_enabled',
    }
  }
  if (input.isBackground) {
    return {
      allowed: true,
      codeModeRouted: true,
      codeModeWhy: 'background_enabled',
    }
  }
  if (input.isFork) {
    return {
      allowed: true,
      codeModeRouted: true,
      codeModeWhy: 'fork_enabled',
    }
  }
  return {
    allowed: true,
    codeModeRouted: true,
    codeModeWhy: 'opt_in_active',
  }
}

// ---------------------------------------------------------------------------
// #5: Paginated & live follow `get_task_output` for Remote Control
// ---------------------------------------------------------------------------

export type TaskOutputPageRequest = {
  task_id: string
  after?: number
  max_bytes?: number
  follow?: boolean
}

export type TaskOutputPageResponse = {
  task_id: string
  output: string
  after: number
  next_after: number
  done: boolean
  follow?: boolean
  lostOutput?: boolean
  appendTrailer?: string
  taskOutputSwapRefused?: boolean
}

export function sliceTaskOutputPage(params: {
  taskId: string
  fullOutput: string
  after?: number
  maxBytes?: number
  follow?: boolean
  isTaskRunning: boolean
  previousSize?: number
  outputSwapped?: boolean
}): TaskOutputPageResponse {
  const rawAfter =
    typeof params.after === 'number' &&
    Number.isFinite(params.after) &&
    params.after >= 0
      ? Math.floor(params.after)
      : 0
  const buf = Buffer.from(params.fullOutput, 'utf8')
  const totalBytes = buf.byteLength

  if (params.outputSwapped) {
    return {
      task_id: params.taskId,
      output: '',
      after: rawAfter,
      next_after: rawAfter,
      done: !params.isTaskRunning,
      ...(params.follow ? { follow: true } : {}),
      taskOutputSwapRefused: true,
    }
  }

  let startByte = rawAfter
  let lostOutput = false
  if (startByte > totalBytes) {
    // Output was truncated or rotated underneath the cursor
    startByte = 0
    lostOutput = true
  }

  const maxBytes =
    typeof params.maxBytes === 'number' &&
    Number.isFinite(params.maxBytes) &&
    params.maxBytes > 0
      ? Math.floor(params.maxBytes)
      : 64 * 1024

  let endByte = Math.min(totalBytes, startByte + maxBytes)
  if (endByte < totalBytes) {
    // Official 2.1.339 (#5): back up to a UTF-8 codepoint boundary so
    // multi-byte characters are never split into U+FFFD across pages.
    let backed = endByte
    while (backed > startByte && (buf[backed]! & 0xc0) === 0x80) {
      backed--
    }
    if (backed > startByte) {
      endByte = backed
    } else {
      // Single codepoint exceeds maxBytes: advance to its end to ensure forward progress.
      while (endByte < totalBytes && (buf[endByte]! & 0xc0) === 0x80) {
        endByte++
      }
    }
  }
  const chunk = buf.subarray(startByte, endByte).toString('utf8')
  const hasMoreBytes = endByte < totalBytes
  const done = !params.isTaskRunning && !hasMoreBytes
  const appendTrailer =
    !done && hasMoreBytes
      ? `[Output truncated at ${maxBytes} bytes; request after=${endByte} to continue]`
      : undefined

  return {
    task_id: params.taskId,
    output: chunk,
    after: startByte,
    next_after: endByte,
    done,
    ...(params.follow ? { follow: true } : {}),
    ...(lostOutput ? { lostOutput: true } : {}),
    ...(appendTrailer ? { appendTrailer } : {}),
  }
}

export function buildLiveTaskOutputBridgeFrame(
  sessionId: string,
  page: TaskOutputPageResponse,
): {
  type: 'system'
  subtype: 'task_output'
  task_id: string
  output: string
  after: number
  next_after: number
  done: boolean
  follow?: boolean
  lostOutput?: boolean
  appendTrailer?: string
  session_id: string
  uuid: string
} {
  return {
    type: 'system',
    subtype: 'task_output',
    task_id: page.task_id,
    output: page.output,
    after: page.after,
    next_after: page.next_after,
    done: page.done,
    ...(page.follow ? { follow: true } : {}),
    ...(page.lostOutput ? { lostOutput: true } : {}),
    ...(page.appendTrailer ? { appendTrailer: page.appendTrailer } : {}),
    session_id: sessionId,
    uuid: randomUUID(),
  }
}

// ---------------------------------------------------------------------------
// #36: Synthetic / host-initiated automatic "continue" origin classification
// ---------------------------------------------------------------------------

export type BridgeMessageOriginClassification = {
  isHumanTyped: boolean
  bridge_projects_human_origin: boolean
  synthetic_message: boolean
  syntheticLabelIsFlagged: boolean
  text_not_typed: boolean
  host_initiator?: string
  isTypedInAnApp: boolean
  demoted: boolean
}

const AUTO_CONTINUE_PATTERNS = [
  /^continue$/i,
  /^continue from where you left off\.?$/i,
  /^please continue\.?$/i,
]

export function classifyBridgeMessageOrigin(input: {
  text?: string
  isSynthetic?: boolean
  isMeta?: boolean
  hostInitiator?: string
  clientPlatform?: string
  projectsHumanEnabled?: boolean
  isTypedInAnApp?: boolean
  autoContinue?: boolean
}): BridgeMessageOriginClassification {
  const trimmed = (input.text ?? '').trim()
  const hostInitiator = input.hostInitiator
  const isHostAutoContinue =
    input.autoContinue === true ||
    (hostInitiator !== undefined &&
      hostInitiator !== 'human' &&
      hostInitiator !== 'user') ||
    (input.isSynthetic === true &&
      (input.isMeta === true ||
        AUTO_CONTINUE_PATTERNS.some(re => re.test(trimmed))))

  const isTypedInAnApp =
    input.isTypedInAnApp !== undefined
      ? input.isTypedInAnApp && !isHostAutoContinue
      : !isHostAutoContinue &&
        !input.isSynthetic &&
        !input.isMeta &&
        Boolean(input.clientPlatform)

  const projectsHumanEnabled = input.projectsHumanEnabled !== false
  const demoted =
    !isTypedInAnApp &&
    (isHostAutoContinue ||
      input.isSynthetic === true ||
      (!input.clientPlatform && hostInitiator !== undefined))

  if (demoted) {
    logForDebugging(
      `[bridge] demoting unwrapped inbound message to peer origin: client_platform=${input.clientPlatform ?? '(absent)'}`,
    )
    logEvent('tengu_bridge_ingress_demoted', {
      client_platform: meta(input.clientPlatform ?? 'absent'),
      host_initiator: meta(hostInitiator ?? 'unknown'),
    })
  }

  return {
    isHumanTyped: isTypedInAnApp,
    bridge_projects_human_origin: projectsHumanEnabled && isTypedInAnApp,
    synthetic_message: isHostAutoContinue || input.isSynthetic === true,
    syntheticLabelIsFlagged: isHostAutoContinue || input.isSynthetic === true,
    text_not_typed: !isTypedInAnApp,
    ...(hostInitiator ? { host_initiator: hostInitiator } : {}),
    isTypedInAnApp,
    demoted,
  }
}

// ---------------------------------------------------------------------------
// #39: Preserve Remote Control multi-question card answers on typed final answer
// ---------------------------------------------------------------------------

export type OpenAskQuestionRecord = {
  requestId: string
  questionIds: string[]
  question_asked_at: number
  keepsOpenAsk: boolean
  remoteBrowserCardAnswers: Record<string, string>
}

/**
 * Official 2.1.339 (#36/#39): extract text from either string content or
 * ContentBlock[] (`{ type: 'text', text: string }`) on inbound bridge messages.
 */
export function extractBridgeMessageText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const block of content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      texts.push((block as { text: string }).text)
    }
  }
  return texts.length > 0 ? texts.join('\n') : undefined
}

/**
 * Official 2.1.339 (#39): replace the text payload of either string content or
 * ContentBlock[] while preserving any non-text blocks (e.g. images).
 */
export function replaceBridgeMessageText(
  content: unknown,
  formattedText: string,
): unknown {
  if (typeof content === 'string' || !Array.isArray(content)) {
    return formattedText
  }
  const out: unknown[] = []
  let inserted = false
  for (const block of content) {
    if (
      typeof block === 'object' &&
      block !== null &&
      (block as { type?: unknown }).type === 'text'
    ) {
      if (!inserted) {
        out.push({ type: 'text', text: formattedText })
        inserted = true
      }
      continue
    }
    out.push(block)
  }
  if (!inserted) {
    out.push({ type: 'text', text: formattedText })
  }
  return out
}

/**
 * Official 2.1.340 (#159): extract queueable message content (`string | ContentBlock[]`)
 * from an inbound `SDKMessage` or raw content value so unread requeue never drops objects.
 */
export function extractRequeueableBridgeContent(
  input: unknown,
): string | unknown[] | undefined {
  if (typeof input === 'string' || Array.isArray(input)) {
    return input
  }
  if (typeof input === 'object' && input !== null) {
    const rec = input as { message?: { content?: unknown } }
    const inner = rec.message?.content
    if (typeof inner === 'string' || Array.isArray(inner)) {
      return inner
    }
  }
  return undefined
}

export class RemoteQuestionCardAnswerMerger {
  private openAsk: OpenAskQuestionRecord | null = null

  openQuestionPrompt(params: {
    requestId: string
    questionIds: string[]
    askedAt?: number
  }): void {
    this.openAsk = {
      requestId: params.requestId,
      questionIds: [...params.questionIds],
      question_asked_at: params.askedAt ?? Date.now(),
      keepsOpenAsk: true,
      remoteBrowserCardAnswers: {},
    }
  }

  recordCardAnswers(
    requestId: string,
    answers: Record<string, string>,
  ): Record<string, string> {
    if (!this.openAsk || this.openAsk.requestId !== requestId) {
      this.openAsk = {
        requestId,
        questionIds: Object.keys(answers),
        question_asked_at: Date.now(),
        keepsOpenAsk: true,
        remoteBrowserCardAnswers: { ...answers },
      }
      return { ...this.openAsk.remoteBrowserCardAnswers }
    }
    this.openAsk.remoteBrowserCardAnswers = {
      ...this.openAsk.remoteBrowserCardAnswers,
      ...answers,
    }
    return { ...this.openAsk.remoteBrowserCardAnswers }
  }

  getOpenAsk(): OpenAskQuestionRecord | null {
    return this.openAsk
      ? {
          ...this.openAsk,
          questionIds: [...this.openAsk.questionIds],
          remoteBrowserCardAnswers: {
            ...this.openAsk.remoteBrowserCardAnswers,
          },
        }
      : null
  }

  /**
   * When the user types the last answer as a plain message (`typeInstead`),
   * merge any partial `remoteBrowserCardAnswers` collected on earlier cards
   * with the typed text instead of discarding the picked card answers.
   */
  mergeTypedAnswerIfOpen(typedText: string): {
    merged: boolean
    typeInstead: boolean
    requestId?: string
    answers?: Record<string, string>
    formattedText: string
  } {
    if (!this.openAsk) {
      return {
        merged: false,
        typeInstead: false,
        formattedText: typedText,
      }
    }
    const existing = this.openAsk.remoteBrowserCardAnswers
    const entries = Object.entries(existing)
    if (entries.length === 0) {
      return {
        merged: false,
        typeInstead: true,
        requestId: this.openAsk.requestId,
        formattedText: typedText,
      }
    }
    const remainingQuestionId = this.openAsk.questionIds.find(
      qid => !(qid in existing),
    )
    const combined: Record<string, string> = {
      ...existing,
      ...(remainingQuestionId
        ? { [remainingQuestionId]: typedText }
        : { typed_response: typedText }),
    }
    const requestId = this.openAsk.requestId
    this.openAsk = null
    const summaryLines = entries.map(([q, a]) => `${q}: ${a}`)
    const formattedText = [
      '[Selected question card answers]',
      ...summaryLines,
      '',
      typedText,
    ].join('\n')
    return {
      merged: true,
      typeInstead: true,
      requestId,
      answers: combined,
      formattedText,
    }
  }

  clear(requestId?: string): void {
    if (!requestId || this.openAsk?.requestId === requestId) {
      this.openAsk = null
    }
  }
}

// ---------------------------------------------------------------------------
// #40: Mirror `/goal` (`active_goal` / `session_goal`) to Remote Control
// ---------------------------------------------------------------------------

export type BridgeActiveGoalSnapshot = {
  goal: string
  status?: string
  updatedAt?: string
}

export function buildActiveGoalBridgeFrame(
  sessionId: string,
  activeGoal: BridgeActiveGoalSnapshot | null,
): {
  type: 'active_goal'
  active_goal: string | null
  goal_status: string | null
  session_goal: BridgeActiveGoalSnapshot | null
  session_id: string
  uuid: string
} {
  return {
    type: 'active_goal',
    active_goal: activeGoal?.goal ?? null,
    goal_status: activeGoal?.status ?? (activeGoal ? 'active' : null),
    session_goal: activeGoal,
    session_id: sessionId,
    uuid: randomUUID(),
  }
}

// ---------------------------------------------------------------------------
// #54 & #134: Remote Control terminal consent prompt & startup typeahead guard
// ---------------------------------------------------------------------------

export type RemoteControlAutostartDecision = {
  mode: 'policy_autostart' | 'ask_in_terminal' | 'enabled' | 'disabled'
  shouldPromptInTerminal: boolean
  reason: string
}

export function resolveRemoteControlAutostartDecision(input: {
  policyRemoteControlAtStartup?: boolean
  userRemoteControlAtStartup?: boolean
  defaultAutoOnEnabled?: boolean
  hasUserConsentDecision?: boolean
  userConsented?: boolean
  isInteractiveTty?: boolean
}): RemoteControlAutostartDecision {
  // Admin MDM / managed-settings.json (`policySettings`) always wins without prompting
  if (input.policyRemoteControlAtStartup === true) {
    logEvent('tengu_rc_autostart_resolved', {
      outcome: meta('policy_autostart'),
    })
    return {
      mode: 'policy_autostart',
      shouldPromptInTerminal: false,
      reason: 'managed_policy_remoteControlAtStartup',
    }
  }
  if (input.policyRemoteControlAtStartup === false) {
    logEvent('tengu_rc_autostart_resolved', {
      outcome: meta('policy_disabled'),
    })
    return {
      mode: 'disabled',
      shouldPromptInTerminal: false,
      reason: 'managed_policy_disabled',
    }
  }
  if (input.userRemoteControlAtStartup === true) {
    logEvent('tengu_rc_autostart_resolved', {
      outcome: meta('user_setting_enabled'),
    })
    return {
      mode: 'enabled',
      shouldPromptInTerminal: false,
      reason: 'user_setting_remoteControlAtStartup',
    }
  }
  if (input.userRemoteControlAtStartup === false) {
    logEvent('tengu_rc_autostart_resolved', {
      outcome: meta('user_setting_disabled'),
    })
    return {
      mode: 'disabled',
      shouldPromptInTerminal: false,
      reason: 'user_setting_disabled',
    }
  }
  if (input.hasUserConsentDecision) {
    const mode = input.userConsented ? 'enabled' : 'disabled'
    logEvent('tengu_rc_autostart_resolved', {
      outcome: meta(mode),
    })
    return {
      mode,
      shouldPromptInTerminal: false,
      reason: input.userConsented
        ? 'terminal_consent_accepted'
        : 'terminal_consent_declined',
    }
  }
  if (input.defaultAutoOnEnabled && input.isInteractiveTty !== false) {
    logEvent('tengu_iterative_dusk', {
      outcome: meta('ask_in_terminal'),
    })
    logEvent('tengu_rc_autostart_resolved', {
      outcome: meta('ask_in_terminal'),
    })
    return {
      mode: 'ask_in_terminal',
      shouldPromptInTerminal: true,
      reason: 'terminal_consent_required',
    }
  }
  return {
    mode: 'disabled',
    shouldPromptInTerminal: false,
    reason: 'not_enabled',
  }
}

/**
 * Official 2.1.340 (#134): Isolate startup composer typeahead from the Remote
 * Control consent prompt (`remote-control-auto-on`) so messages typed during
 * startup are never mistaken for the answer to the Remote Control prompt.
 */
export class RemoteControlStartupPromptGuard {
  private promptActive = false
  private promptOpenedAtMs = 0
  private readonly preservedTypeahead: string[] = []

  captureStartupTypeahead(text: string): void {
    if (text.length > 0) {
      this.preservedTypeahead.push(text)
    }
  }

  openPrompt(nowMs = Date.now()): void {
    this.promptActive = true
    this.promptOpenedAtMs = nowMs
  }

  closePrompt(): string[] {
    this.promptActive = false
    const flushed = [...this.preservedTypeahead]
    this.preservedTypeahead.length = 0
    return flushed
  }

  isPromptActive(): boolean {
    return this.promptActive
  }

  getPromptOpenedAtMs(): number {
    return this.promptOpenedAtMs
  }

  /**
   * Returns whether an input event should be accepted as a direct answer to
   * the Remote Control consent prompt. Queued/buffered startup typeahead or
   * multi-character composer text is rejected and preserved for the prompt
   * input box instead.
   */
  shouldAcceptAsPromptAnswer(input: {
    text: string
    fromTypeaheadBuffer?: boolean
    receivedAtMs?: number
  }): boolean {
    if (!this.promptActive) return false
    if (input.fromTypeaheadBuffer) {
      this.captureStartupTypeahead(input.text)
      return false
    }
    if (
      input.receivedAtMs !== undefined &&
      input.receivedAtMs < this.promptOpenedAtMs
    ) {
      this.captureStartupTypeahead(input.text)
      return false
    }
    const trimmed = input.text.trim().toLowerCase()
    if (
      trimmed === 'y' ||
      trimmed === 'n' ||
      trimmed === 'yes' ||
      trimmed === 'no'
    ) {
      return true
    }
    // Non-confirmation freeform text typed at startup is preserved as composer draft
    if (trimmed.length > 1) {
      this.captureStartupTypeahead(input.text)
      return false
    }
    return false
  }
}

// ---------------------------------------------------------------------------
// #159: Unread inbound bridge message requeue on shutdown/restart
// ---------------------------------------------------------------------------

export const DEFAULT_REQUEUE_IF_INTERRUPTED_WITHIN_MS = 60_000

export type TrackedInboundBridgeMessage = {
  uuid: string
  content: unknown
  receivedAtMs: number
  requeue_if_interrupted_within_ms: number
  consumed: boolean
}

export class InboundBridgeRequeueTracker {
  private readonly entries = new Map<string, TrackedInboundBridgeMessage>()

  trackInbound(params: {
    uuid: string
    content: unknown
    requeue_if_interrupted_within_ms?: number
    nowMs?: number
  }): void {
    const windowMs =
      typeof params.requeue_if_interrupted_within_ms === 'number' &&
      Number.isFinite(params.requeue_if_interrupted_within_ms) &&
      params.requeue_if_interrupted_within_ms > 0
        ? params.requeue_if_interrupted_within_ms
        : DEFAULT_REQUEUE_IF_INTERRUPTED_WITHIN_MS
    this.entries.set(params.uuid, {
      uuid: params.uuid,
      content: params.content,
      receivedAtMs: params.nowMs ?? Date.now(),
      requeue_if_interrupted_within_ms: windowMs,
      consumed: false,
    })
  }

  markConsumed(uuid: string): void {
    const entry = this.entries.get(uuid)
    if (entry) {
      entry.consumed = true
      this.entries.delete(uuid)
    }
  }

  /**
   * Returns all unread messages besides the currently executing top item (if any)
   * that are eligible for requeue when interrupted/restarting.
   */
  pendingBesidesTop(
    topUuid?: string,
    nowMs = Date.now(),
  ): TrackedInboundBridgeMessage[] {
    const out: TrackedInboundBridgeMessage[] = []
    for (const entry of this.entries.values()) {
      if (entry.consumed) continue
      if (topUuid && entry.uuid === topUuid) continue
      if (
        nowMs - entry.receivedAtMs <=
        entry.requeue_if_interrupted_within_ms
      ) {
        out.push(entry)
      }
    }
    return out
  }

  /**
   * Drain all unread messages eligible for requeue on shutdown/restart.
   */
  drainForShutdownRequeue(nowMs = Date.now()): TrackedInboundBridgeMessage[] {
    const eligible: TrackedInboundBridgeMessage[] = []
    for (const entry of this.entries.values()) {
      if (
        !entry.consumed &&
        nowMs - entry.receivedAtMs <= entry.requeue_if_interrupted_within_ms
      ) {
        eligible.push(entry)
      }
    }
    this.entries.clear()
    return eligible
  }

  get size(): number {
    return this.entries.size
  }
}

// ---------------------------------------------------------------------------
// #169: Account identity change detection (stop RC on account switch)
// ---------------------------------------------------------------------------

export type AccountIdentitySnapshot = {
  accountUuid?: string
  organizationUuid?: string
  emailAddress?: string
}

export type AccountIdentityCheckResult =
  | { changed: false }
  | {
      changed: true
      reason: 'host_account_changed'
      remoteControlLockReason: 'held_reply_account_changed'
      initialAccount: string
      currentAccount: string
    }

export class BridgeAccountIdentityWatcher {
  private initialIdentity: AccountIdentitySnapshot | null = null

  recordInitialIdentity(
    identity: AccountIdentitySnapshot | null | undefined,
  ): void {
    if (!identity) return
    const key = identity.accountUuid || identity.emailAddress
    if (!key) return
    this.initialIdentity = {
      accountUuid: identity.accountUuid,
      organizationUuid: identity.organizationUuid,
      emailAddress: identity.emailAddress,
    }
  }

  checkCurrentIdentity(
    current: AccountIdentitySnapshot | null | undefined,
  ): AccountIdentityCheckResult {
    if (!this.initialIdentity || !current) return { changed: false }
    const initialKey =
      this.initialIdentity.accountUuid || this.initialIdentity.emailAddress
    const currentKey = current.accountUuid || current.emailAddress
    if (!initialKey || !currentKey) return { changed: false }
    if (initialKey !== currentKey) {
      return {
        changed: true,
        reason: 'host_account_changed',
        remoteControlLockReason: 'held_reply_account_changed',
        initialAccount: initialKey,
        currentAccount: currentKey,
      }
    }
    if (
      this.initialIdentity.organizationUuid &&
      current.organizationUuid &&
      this.initialIdentity.organizationUuid !== current.organizationUuid
    ) {
      return {
        changed: true,
        reason: 'host_account_changed',
        remoteControlLockReason: 'held_reply_account_changed',
        initialAccount: `${initialKey}:${this.initialIdentity.organizationUuid}`,
        currentAccount: `${currentKey}:${current.organizationUuid}`,
      }
    }
    return { changed: false }
  }
}

// ---------------------------------------------------------------------------
// #194: Transcript upload ack barrier for Open in Terminal & `/teleport`
// ---------------------------------------------------------------------------

export const MAX_ACCEPTED_TRANSCRIPT_SESSIONS = 512

type TranscriptUploadWaiter = {
  accept: () => void
  cancel: () => void
}

export class TranscriptUploadAckBarrier {
  private readonly maxAcceptedSessionIds: number
  private acceptedSessionIds = new Set<string>()
  private waiters = new Map<string, Array<TranscriptUploadWaiter>>()

  constructor(maxAcceptedSessionIds = MAX_ACCEPTED_TRANSCRIPT_SESSIONS) {
    this.maxAcceptedSessionIds = Math.max(1, maxAcceptedSessionIds)
  }

  noteTranscriptUploadAccepted(sessionId: string): void {
    if (!sessionId) return
    // Maintain insertion order as LRU and evict oldest entries when bounded cap is exceeded.
    if (this.acceptedSessionIds.has(sessionId)) {
      this.acceptedSessionIds.delete(sessionId)
    }
    this.acceptedSessionIds.add(sessionId)
    while (this.acceptedSessionIds.size > this.maxAcceptedSessionIds) {
      const oldest = this.acceptedSessionIds.values().next().value
      if (oldest === undefined) break
      this.acceptedSessionIds.delete(oldest)
    }
    const list = this.waiters.get(sessionId)
    if (list) {
      this.waiters.delete(sessionId)
      for (const waiter of list) {
        waiter.accept()
      }
    }
  }

  transcriptUploadAccepted(sessionId: string): boolean {
    return this.acceptedSessionIds.has(sessionId)
  }

  pendingWaiterCount(sessionId?: string): number {
    if (sessionId !== undefined) {
      return this.waiters.get(sessionId)?.length ?? 0
    }
    let total = 0
    for (const list of this.waiters.values()) {
      total += list.length
    }
    return total
  }

  acceptedSessionCount(): number {
    return this.acceptedSessionIds.size
  }

  async waitForTranscriptUploadAccepted(
    sessionId: string,
    timeoutMs = 5_000,
  ): Promise<boolean> {
    if (!sessionId) return false
    if (this.acceptedSessionIds.has(sessionId)) return true
    return await new Promise<boolean>(resolve => {
      let settled = false
      const waiter: TranscriptUploadWaiter = {
        accept: () => done(true),
        cancel: () => done(false),
      }
      const removeWaiter = () => {
        const current = this.waiters.get(sessionId)
        if (!current) return
        const idx = current.indexOf(waiter)
        if (idx !== -1) {
          current.splice(idx, 1)
        }
        if (current.length === 0) {
          this.waiters.delete(sessionId)
        }
      }
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        removeWaiter()
        resolve(ok)
      }
      const timer = setTimeout(() => done(false), timeoutMs)
      timer.unref?.()
      const list = this.waiters.get(sessionId) ?? []
      list.push(waiter)
      this.waiters.set(sessionId, list)
    })
  }

  reset(sessionId?: string): void {
    if (!sessionId) {
      this.acceptedSessionIds.clear()
      const allWaiters = [...this.waiters.values()].flat()
      this.waiters.clear()
      for (const waiter of allWaiters) {
        waiter.cancel()
      }
      return
    }
    this.acceptedSessionIds.delete(sessionId)
    const list = this.waiters.get(sessionId)
    this.waiters.delete(sessionId)
    if (list) {
      for (const waiter of list) {
        waiter.cancel()
      }
    }
  }
}

const transcriptUploadBarrierHostSlot =
  new HostSlot<TranscriptUploadAckBarrier>(
    () => new TranscriptUploadAckBarrier(),
  )

export function getTranscriptUploadAckBarrier(): TranscriptUploadAckBarrier {
  return transcriptUploadBarrierHostSlot.of(getBootstrapSessionHost())
}

export const sharedTranscriptUploadBarrier: Pick<
  TranscriptUploadAckBarrier,
  | 'noteTranscriptUploadAccepted'
  | 'transcriptUploadAccepted'
  | 'waitForTranscriptUploadAccepted'
  | 'reset'
  | 'pendingWaiterCount'
  | 'acceptedSessionCount'
> = {
  noteTranscriptUploadAccepted(sessionId: string): void {
    getTranscriptUploadAckBarrier().noteTranscriptUploadAccepted(sessionId)
  },
  transcriptUploadAccepted(sessionId: string): boolean {
    return getTranscriptUploadAckBarrier().transcriptUploadAccepted(sessionId)
  },
  waitForTranscriptUploadAccepted(
    sessionId: string,
    timeoutMs?: number,
  ): Promise<boolean> {
    return getTranscriptUploadAckBarrier().waitForTranscriptUploadAccepted(
      sessionId,
      timeoutMs,
    )
  },
  reset(sessionId?: string): void {
    getTranscriptUploadAckBarrier().reset(sessionId)
  },
  pendingWaiterCount(sessionId?: string): number {
    return getTranscriptUploadAckBarrier().pendingWaiterCount(sessionId)
  },
  acceptedSessionCount(): number {
    return getTranscriptUploadAckBarrier().acceptedSessionCount()
  },
}

// ---------------------------------------------------------------------------
// #234 & #337: Clock-skew-aware token refresh & transient 401/403 retry policy
// ---------------------------------------------------------------------------

export const CLOCK_SKEW_CORRECTION_THRESHOLD_MS = 30_000

export class BridgeClockSkewTracker {
  private offsetMs = 0
  private corrected = false

  /**
   * Observe an HTTP `Date` response header from the server and compute
   * `serverTime - localTime`. Positive offset means local clock is behind;
   * negative offset means local clock is ahead of the server.
   */
  observeServerDateHeader(
    dateHeader: string | undefined | null,
    localNowMs = Date.now(),
  ): { offsetMs: number; clockSkewCorrected: boolean } {
    if (!dateHeader) {
      return { offsetMs: this.offsetMs, clockSkewCorrected: this.corrected }
    }
    const serverMs = Date.parse(dateHeader)
    if (!Number.isFinite(serverMs)) {
      return { offsetMs: this.offsetMs, clockSkewCorrected: this.corrected }
    }
    const delta = serverMs - localNowMs
    if (Math.abs(delta) >= CLOCK_SKEW_CORRECTION_THRESHOLD_MS) {
      this.offsetMs = delta
      this.corrected = true
    } else {
      this.offsetMs = 0
      this.corrected = false
    }
    return { offsetMs: this.offsetMs, clockSkewCorrected: this.corrected }
  }

  get clockSkewMs(): number {
    return this.offsetMs
  }

  get clockSkewCorrected(): boolean {
    return this.corrected
  }

  /** Local time corrected to server clock (ms). */
  correctedNowMs(localNowMs = Date.now()): number {
    return localNowMs + this.offsetMs
  }

  /**
   * Returns true if a token expiring at `expiresAtMs` is expired or within
   * `marginMs` of expiring, evaluated on the server-aligned clock so a
   * computer whose clock is ahead does not misclassify a valid token or miss
   * a needed refresh.
   */
  isTokenExpiringSoon(
    expiresAtMs: number,
    marginMs = 60_000,
    localNowMs = Date.now(),
  ): boolean {
    return this.correctedNowMs(localNowMs) + marginMs >= expiresAtMs
  }
}

export const sharedBridgeClockSkew = new BridgeClockSkewTracker()

export function shouldRetryTransientBridgeRefusal(params: {
  status: number | undefined
  attempt: number
  maxRetries?: number
  hasRefreshHandler: boolean
  clockSkewCorrected?: boolean
}): boolean {
  if (params.status !== 401 && params.status !== 403) return false
  const limit = params.maxRetries ?? (params.clockSkewCorrected ? 2 : 1)
  if (params.attempt >= limit) return false
  return params.hasRefreshHandler || params.clockSkewCorrected === true
}

// ---------------------------------------------------------------------------
// #235 & #338: Authoritative title sync across reconnect & offline renames
// ---------------------------------------------------------------------------

export class BridgeTitleSyncCoordinator {
  private _latestAppliedName: string | undefined
  private _customTitleFromTail: string | undefined

  get latestAppliedName(): string | undefined {
    return this._latestAppliedName
  }

  get customTitleFromTail(): string | undefined {
    return this._customTitleFromTail
  }

  seedFromTail(customTitleFromTail: string | undefined): void {
    const trimmed = customTitleFromTail?.trim()
    if (trimmed) {
      this._customTitleFromTail = trimmed
      this._latestAppliedName ??= trimmed
    }
  }

  recordAppliedName(name: string): string | undefined {
    const trimmed = name.trim()
    if (!trimmed) return undefined
    this._latestAppliedName = trimmed
    return trimmed
  }

  /**
   * Resolve the authoritative title on reconnect/reattach:
   * - If the remote server title changed while terminal/VS Code was closed
   *   (differs from `customTitleFromTail` and `latestAppliedName`), adopt the
   *   server title and mark `sessionTitleChanged = true` so local transcript &
   *   state are updated (#338).
   * - Otherwise preserve `latestAppliedName` / `customTitleFromTail` so a
   *   reconnect never reverts a custom title to a stale/default title (#235).
   */
  reconcileOnReconnect(params: {
    serverTitle?: string | null
    defaultTitle?: string
    localTailTitle?: string
  }): {
    authoritativeTitle: string | undefined
    sessionTitleChanged: boolean
    source:
      | 'server_rename_while_closed'
      | 'latest_applied'
      | 'local_tail'
      | 'default'
  } {
    if (params.localTailTitle?.trim()) {
      this.seedFromTail(params.localTailTitle)
    }
    const server = params.serverTitle?.trim() || undefined
    const defaultTitle = params.defaultTitle?.trim() || undefined
    const knownLocal = this._latestAppliedName ?? this._customTitleFromTail

    if (server && server !== defaultTitle && server !== knownLocal) {
      this._latestAppliedName = server
      return {
        authoritativeTitle: server,
        sessionTitleChanged: true,
        source: 'server_rename_while_closed',
      }
    }
    if (this._latestAppliedName) {
      return {
        authoritativeTitle: this._latestAppliedName,
        sessionTitleChanged: false,
        source: 'latest_applied',
      }
    }
    if (this._customTitleFromTail) {
      this._latestAppliedName = this._customTitleFromTail
      return {
        authoritativeTitle: this._customTitleFromTail,
        sessionTitleChanged: false,
        source: 'local_tail',
      }
    }
    return {
      authoritativeTitle: server ?? defaultTitle,
      sessionTitleChanged: false,
      source: 'default',
    }
  }
}

export function buildSessionTitleChangedBridgeFrame(
  sessionId: string,
  title: string,
  givenBy: 'user' | 'remote' | 'session_start' = 'user',
): {
  type: 'system'
  subtype: 'session_title_changed'
  title: string
  given_by: 'user' | 'remote' | 'session_start'
  session_id: string
  uuid: string
} {
  return {
    type: 'system',
    subtype: 'session_title_changed',
    title,
    given_by: givenBy,
    session_id: sessionId,
    uuid: randomUUID(),
  }
}

// ---------------------------------------------------------------------------
// #236: Safeguard model fallback mirror system frames
// ---------------------------------------------------------------------------

export type SafeguardModelFallbackKind =
  | 'model_fallback'
  | 'model_refusal_no_fallback'
  | 'model_consent_fallback'

export type SafeguardModelFallbackInfo = {
  kind: SafeguardModelFallbackKind
  originalModel: string
  fallbackModel?: string
  safeguardFallbackByCategory?: string
  reason?: string
}

export function buildModelFallbackBridgeFrame(
  sessionId: string,
  info: SafeguardModelFallbackInfo,
): {
  type: 'system'
  subtype: SafeguardModelFallbackKind
  original_model: string
  fallback_model?: string
  safeguard_fallback_by_category?: string
  reason?: string
  session_id: string
  uuid: string
} {
  return {
    type: 'system',
    subtype: info.kind,
    original_model: info.originalModel,
    ...(info.fallbackModel ? { fallback_model: info.fallbackModel } : {}),
    ...(info.safeguardFallbackByCategory
      ? { safeguard_fallback_by_category: info.safeguardFallbackByCategory }
      : {}),
    ...(info.reason ? { reason: info.reason } : {}),
    session_id: sessionId,
    uuid: randomUUID(),
  }
}

// ---------------------------------------------------------------------------
// #392: Remote Control Fast mode switch (`fast_mode_state`, `fast_mode_disabled_reason`)
// ---------------------------------------------------------------------------

export type BridgeFastModeState = 'on' | 'cooldown' | 'off'

export function normalizeBridgeFastModeState(
  raw: unknown,
): BridgeFastModeState | undefined {
  if (raw === 'on' || raw === 'cooldown' || raw === 'off') {
    return raw
  }
  if (raw !== undefined && raw !== null) {
    logForDebugging(
      `[useRemoteSession] Ignoring fast_mode_state that is not on/cooldown/off: ${String(raw)}`,
    )
  }
  return undefined
}

export type BridgeFastModeSnapshot = {
  fastModeState: BridgeFastModeState
  fastModeDisabledReason?: string
  fast_mode_state: BridgeFastModeState
  fast_mode_disabled_reason?: string
}

export function buildBridgeFastModeSnapshot(input: {
  fastModeState?: unknown
  fastModeDisabledReason?: string
}): BridgeFastModeSnapshot {
  const normalized = normalizeBridgeFastModeState(input.fastModeState) ?? 'off'
  const disabledReason = input.fastModeDisabledReason
  return {
    fastModeState: normalized,
    ...(disabledReason ? { fastModeDisabledReason: disabledReason } : {}),
    fast_mode_state: normalized,
    ...(disabledReason ? { fast_mode_disabled_reason: disabledReason } : {}),
  }
}

/**
 * Official 2.1.335–2.1.337 headless / print / SDK / cloud session runtime helpers:
 * - #14:  `buildModelSessionMetadataFrame` (`system/session_metadata` `{ model }`)
 * - #18:  `InterruptedResultWait` (hold SIGTERM shutdown for active command tool_result + transcript flush)
 * - #26, #144, #356: `StopRetirementTracker` (`stopRowsWritten`, `parkedPermissionRetirement`, `rescueSuppressed`, `tail_not_a_stored_prompt`, pre-reply cancel marker)
 * - #152: `PreTurnInterruptSparesTracker` (`stopsReadAheadOfTheirTurn`)
 * - #153: `buildSessionStartTitleChangedFrame` (`system/session_title_changed` `given_by: 'session_start'`)
 * - #176, #202: `SendNowAndDrainLatch` (`sendNowCutTurn`, `stopReachedTurn`, `resultOwed`, guaranteed reset)
 * - #185, #203: `isOneShotNestedPrintRun`, `isSandboxedEnterprisePrintSkip`
 * - #195: `extractMcpPromptServerName`, `waitForPendingMcpServer`
 * - #329: `CloudUsageLimitNotificationGuard` (`repeatsUsageLimitAlert`)
 * - #396: `applyAutoModeUncheckedResultError` (exact gold `CO(e, o)`)
 */
import { randomUUID, type UUID } from 'node:crypto'
import type { MCPServerConnection } from 'src/services/mcp/types.js'
import type { Message } from 'src/types/message.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { logForDebugging } from 'src/utils/debug.js'
import { logEvent } from 'src/services/analytics/index.js'
import type { InterruptHookSource } from 'src/utils/hooks/interruptReason.js'
import type { LoadedRewindCut } from 'src/utils/sessionStorage/transcriptLoader.js'
import { extractRewindCutPrefillText } from 'src/utils/sessionStorage/transcriptChain.js'
import { sleep } from 'src/utils/sleep.js'

// ---------------------------------------------------------------------------
// #14: system/session_metadata { model } on model change
// ---------------------------------------------------------------------------

export function buildModelSessionMetadataFrame(
  model: string,
  sessionId: string,
): {
  type: 'system'
  subtype: 'session_metadata'
  metadata: { model: string }
  session_id: string
  uuid: string
} {
  return {
    type: 'system',
    subtype: 'session_metadata',
    metadata: { model },
    session_id: sessionId,
    uuid: randomUUID(),
  }
}

// ---------------------------------------------------------------------------
// #153: system/session_title_changed (given_by: 'session_start')
// ---------------------------------------------------------------------------

export function buildSessionStartTitleChangedFrame(
  title: string,
  sessionId: string,
  givenBy: 'session_start' | 'user' = 'session_start',
): {
  type: 'system'
  subtype: 'session_title_changed'
  title: string
  given_by: 'session_start' | 'user'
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
// #18: InterruptedResultWait holding SIGTERM for command tool_result + flush
// ---------------------------------------------------------------------------

export const INTERRUPTED_RESULT_WAIT_MAX_MS = 2_000
export const INTERRUPTED_RESULT_FLUSH_MAX_MS = 1_000
export const INTERRUPTED_RESULT_SHORTEN_MS = 500

/**
 * Official 2.1.354 (#37): decide whether SIGTERM / SIGINT (Ctrl+C) in
 * `claude -p` must hold shutdown briefly so a reply (including a held-back
 * result while waiting for background work) can be flushed and printed.
 */
export function shouldHoldShutdownForPrintSignal(opts: {
  running: boolean
  hasActiveAbortController: boolean
  hasHeldBackResult: boolean
  runPhase?: string
}): boolean {
  return (
    opts.running ||
    opts.hasActiveAbortController ||
    opts.hasHeldBackResult ||
    opts.runPhase === 'waiting_for_agents'
  )
}

export class InterruptedResultWait {
  private held: { until: 'output_end' | 'result'; atMs: number } | undefined
  private resolveEnded!: () => void
  readonly ended: Promise<void>
  private settled = false
  private shortenTimer: ReturnType<typeof setTimeout> | undefined

  constructor() {
    this.ended = new Promise<void>(resolve => {
      this.resolveEnded = () => {
        if (!this.settled) {
          this.settled = true
          resolve()
        }
      }
    })
  }

  get isHolding(): boolean {
    return this.held !== undefined && !this.settled
  }

  get waitsForOutputEnd(): boolean {
    return this.held?.until === 'output_end' && !this.settled
  }

  hold(until: 'output_end' | 'result'): void {
    if (this.settled) return
    this.held = { until, atMs: performance.now() }
  }

  shorten(shortenMs = INTERRUPTED_RESULT_SHORTEN_MS): void {
    if (this.held === undefined || this.settled) return
    const delay = Math.max(0, this.held.atMs + shortenMs - performance.now())
    if (this.shortenTimer) clearTimeout(this.shortenTimer)
    this.shortenTimer = setTimeout(() => this.end(), delay)
    this.shortenTimer.unref?.()
  }

  noteResultWritten(): void {
    if (this.held?.until === 'result') {
      this.end()
    }
  }

  end(): void {
    if (this.shortenTimer) {
      clearTimeout(this.shortenTimer)
      this.shortenTimer = undefined
    }
    this.held = undefined
    this.resolveEnded()
  }

  async waitForShutdownDrain(
    flushTranscript: () => Promise<unknown>,
    opts?: { resultBudgetMs?: number; flushBudgetMs?: number },
  ): Promise<void> {
    const resultBudget = opts?.resultBudgetMs ?? INTERRUPTED_RESULT_WAIT_MAX_MS
    const flushBudget = opts?.flushBudgetMs ?? INTERRUPTED_RESULT_FLUSH_MAX_MS
    if (this.isHolding) {
      await Promise.race([this.ended, sleep(resultBudget)])
    }
    await Promise.race([flushTranscript().catch(() => {}), sleep(flushBudget)])
  }
}

// ---------------------------------------------------------------------------
// #26, #144, #356: StopRetirementTracker (parked permissions, Esc-stop, pre-reply cancel)
// ---------------------------------------------------------------------------

export type StopRowKind =
  | 'parked_permission_stopped'
  | 'pre_reply_cancelled'
  | 'esc_stopped'
  | 'taken_back_prompt'
  | 'stop_hook_limit'

export type DurableStopRow = {
  uuid: UUID
  type: 'system'
  subtype: 'turn_stopped_durable'
  kind: StopRowKind
  isMeta: true
  requestId?: string
  toolUseId?: string
  userMessageUuid?: string
  timestamp: string
}

export type AlreadyMadeRewindMatch = {
  rewound: true
  targetMessageUuid: string
  prefillText: string
  precedingAssistantUuid: string | null
}

/**
 * Official 2.1.335 (#42, `chunk-84g9fb67.js` `Dq` / `bn` / `Kh`):
 * When a transcript was resumed after a rewind cut already removed the target
 * user message, a retried `rewind_conversation` targeting that cut UUID must
 * succeed with the official payload (`rewound`, `targetMessageUuid`,
 * `prefillText`, `precedingAssistantUuid`) without resurrecting messages.
 * A plain `/clear` (`clearedToEmpty && !cutRow`) returns `undefined` so bogus
 * UUIDs never falsely succeed.
 */
export function matchAlreadyMadeRewindCut(
  messages: readonly { type?: string; uuid?: string }[],
  rewindCut: LoadedRewindCut,
  targetMessageUuid: string,
): AlreadyMadeRewindMatch | undefined {
  if (!rewindCut || !rewindCut.cutRow) return undefined
  if (rewindCut.cutRow.uuid !== targetMessageUuid) {
    return undefined
  }
  const conversational = messages.filter(
    m => m.type === 'user' || m.type === 'assistant',
  )
  const prefillText = extractRewindCutPrefillText(rewindCut.cutRow)
  if (rewindCut.clearedToEmpty || rewindCut.anchorUuid == null) {
    if (conversational.length > 0) return undefined
    return {
      rewound: true,
      targetMessageUuid: rewindCut.cutRow.uuid,
      prefillText,
      precedingAssistantUuid: null,
    }
  }
  const lastConv = conversational[conversational.length - 1]
  if (lastConv?.uuid !== rewindCut.anchorUuid) {
    return undefined
  }
  return {
    rewound: true,
    targetMessageUuid: rewindCut.cutRow.uuid,
    prefillText,
    precedingAssistantUuid: rewindCut.anchorUuid,
  }
}

/**
 * Official 2.1.335 (#11, `chunk-5zassbkv.js@1273` `NHo`):
 * Resolve the interrupt hook source (`'user' | 'session' | 'system'`) from an
 * incoming `control_request` (`interrupt`).
 */
export function resolveInterruptHookSource(
  requestId: string | undefined,
  request: { interrupted_by?: unknown; worker_epoch?: unknown },
): InterruptHookSource {
  if (
    (typeof requestId === 'string' &&
      requestId.startsWith('late-bind-interrupt-')) ||
    request.worker_epoch !== undefined
  ) {
    return 'system'
  }
  if (
    request.interrupted_by === 'session' ||
    request.interrupted_by === 'system'
  ) {
    return request.interrupted_by
  }
  return 'user'
}

/**
 * Official 2.1.335 (#26): Persist a durable stop retirement row into both
 * `mutableMessages` and session JSONL storage (`recordTranscript` +
 * `flushSessionStorage`) so restart/resume loads it back and suppresses
 * interrupted-turn rescue.
 */
export async function persistDurableStopRow(
  row: DurableStopRow,
  mutableMessages: Message[],
  deps?: {
    recordTranscript?: (messages: Message[]) => Promise<unknown>
    flushSessionStorage?: () => Promise<void>
  },
): Promise<void> {
  const alreadyPresent = mutableMessages.some(
    m => 'uuid' in m && m.uuid === row.uuid,
  )
  if (!alreadyPresent) {
    mutableMessages.push(row as unknown as Message)
  }
  if (deps?.recordTranscript) {
    await deps.recordTranscript(mutableMessages)
    if (deps.flushSessionStorage) {
      await deps.flushSessionStorage()
    }
    return
  }
  const { recordTranscript, flushSessionStorage } = await import(
    'src/utils/sessionStorage.js'
  )
  await recordTranscript(mutableMessages)
  await flushSessionStorage()
}

export class StopRetirementTracker {
  private _stopRowsWritten: Promise<void> = Promise.resolve()
  private _parkedPermissionRetirement = false
  private _rescueSuppressed = false
  private _wasLastTurnStopped = false
  private _stopAllLatched = false
  private _loadedRewindCut: LoadedRewindCut = undefined
  private readonly writtenRows: DurableStopRow[] = []

  get stopRowsWritten(): Promise<void> {
    return this._stopRowsWritten
  }

  get parkedPermissionRetirement(): boolean {
    return this._parkedPermissionRetirement
  }

  get rescueSuppressed(): boolean {
    return this._rescueSuppressed
  }

  /** Official 2.1.339 (#37 & #45): true when the previous turn ended via Stop/Stop all tasks. */
  get wasLastTurnStopped(): boolean {
    return this._wasLastTurnStopped
  }

  /** Official 2.1.339 (#37): true after Stop all tasks until a fresh human prompt arrives. */
  get isStopAllLatched(): boolean {
    return this._stopAllLatched
  }

  markStopAll(): void {
    this._wasLastTurnStopped = true
    this._stopAllLatched = true
    this._rescueSuppressed = true
  }

  markLastTurnStopped(): void {
    this._wasLastTurnStopped = true
  }

  clearStopAllOnNewHumanTurn(): void {
    this._wasLastTurnStopped = false
    this._stopAllLatched = false
  }

  get rows(): readonly DurableStopRow[] {
    return this.writtenRows
  }

  get loadedRewindCut(): LoadedRewindCut {
    return this._loadedRewindCut
  }

  setLoadedRewindCut(cut: LoadedRewindCut): void {
    this._loadedRewindCut = cut
  }

  clearLoadedRewindCut(): void {
    this._loadedRewindCut = undefined
  }

  tryMatchAlreadyMadeRewindCut(
    messages: readonly { type?: string; uuid?: string }[],
    targetMessageUuid: string,
  ): AlreadyMadeRewindMatch | undefined {
    const matched = matchAlreadyMadeRewindCut(
      messages,
      this._loadedRewindCut,
      targetMessageUuid,
    )
    if (matched) {
      this._loadedRewindCut = undefined
    }
    return matched
  }

  recordStopRow(
    kind: StopRowKind,
    details: {
      requestId?: string
      toolUseId?: string
      userMessageUuid?: string
    },
    persist?: (row: DurableStopRow) => Promise<void>,
  ): Promise<void> {
    if (kind === 'parked_permission_stopped') {
      this._parkedPermissionRetirement = true
    }
    this._rescueSuppressed = true
    const row: DurableStopRow = {
      uuid: randomUUID(),
      type: 'system',
      subtype: 'turn_stopped_durable',
      kind,
      isMeta: true,
      ...(details.requestId !== undefined
        ? { requestId: details.requestId }
        : {}),
      ...(details.toolUseId !== undefined
        ? { toolUseId: details.toolUseId }
        : {}),
      ...(details.userMessageUuid !== undefined
        ? { userMessageUuid: details.userMessageUuid }
        : {}),
      timestamp: new Date().toISOString(),
    }
    this.writtenRows.push(row)
    if (persist) {
      const p = this._stopRowsWritten.then(() => persist(row).catch(() => {}))
      this._stopRowsWritten = p
      return p
    }
    return this._stopRowsWritten
  }
}

function isSyntheticNoResponseAssistant(m: Record<string, unknown>): boolean {
  if (m.type !== 'assistant') return false
  const msg = m.message as { model?: unknown; content?: unknown } | undefined
  if (msg?.model === '<synthetic>') return true
  if (typeof msg?.content === 'string') {
    return msg.content === 'No response requested.'
  }
  if (Array.isArray(msg?.content) && msg.content.length === 1) {
    const first = msg.content[0] as
      | { type?: unknown; text?: unknown }
      | undefined
    return first?.type === 'text' && first.text === 'No response requested.'
  }
  return false
}

/**
 * Official 2.1.335 (#26) & 2.1.336 (#144) & 2.1.337 (#356):
 * Determine whether an interrupted turn on resume/restart must NOT be auto-rerun.
 */
export function evaluateRestartRescueSuppression(params: {
  messages: readonly Record<string, unknown>[]
  rescueSuppressed?: boolean
}): { suppress: boolean; reason: string | undefined } {
  if (params.rescueSuppressed === true) {
    return { suppress: true, reason: 'rescue_suppressed' }
  }
  if (params.messages.length === 0) {
    return { suppress: true, reason: 'tail_not_a_stored_prompt' }
  }
  for (let i = params.messages.length - 1; i >= 0; i--) {
    const m = params.messages[i]!
    if (m.type === 'system' && m.subtype === 'turn_stopped_durable') {
      return {
        suppress: true,
        reason: typeof m.kind === 'string' ? m.kind : 'durable_stop_row',
      }
    }
    if (m.type === 'system' && m.subtype === 'stop_hook_summary') {
      return { suppress: true, reason: 'stop_hook_limit' }
    }
    if (
      m.type === 'attachment' &&
      (m as { attachment?: { type?: string; met?: boolean } }).attachment
        ?.type === 'goal_status' &&
      (m as { attachment?: { met?: boolean } }).attachment?.met === true
    ) {
      return { suppress: true, reason: 'stop_hook_limit' }
    }
    // Step over trailing progress/meta/synthetic rows (e.g. continuation
    // prompt + NO_RESPONSE_REQUESTED sentinel) so a durable stop row sitting
    // behind them still suppresses restart rescue.
    if (
      m.type === 'progress' ||
      m.type === 'system' ||
      (m.type === 'user' && m.isMeta === true) ||
      isSyntheticNoResponseAssistant(m)
    ) {
      continue
    }
    if (m.type === 'user') {
      return { suppress: false, reason: undefined }
    }
    return { suppress: true, reason: 'tail_not_a_stored_prompt' }
  }
  return { suppress: true, reason: 'tail_not_a_stored_prompt' }
}

// ---------------------------------------------------------------------------
// #152: stopsReadAheadOfTheirTurn sparing just-sent user messages
// ---------------------------------------------------------------------------

export class PreTurnInterruptSparesTracker {
  private _stopsReadAheadOfTheirTurn = 0
  private readonly sparedMessageUuids = new Set<string>()

  noteInterruptAheadOfTurn(queuedUserMessageUuid?: string): void {
    this._stopsReadAheadOfTheirTurn += 1
    if (queuedUserMessageUuid) {
      this.sparedMessageUuids.add(queuedUserMessageUuid)
    }
  }

  get stopsReadAheadOfTheirTurn(): number {
    return this._stopsReadAheadOfTheirTurn
  }

  isMessageSpared(uuid: string | undefined): boolean {
    return uuid !== undefined && this.sparedMessageUuids.has(uuid)
  }

  consumeSpared(uuid: string | undefined): boolean {
    if (!uuid || !this.sparedMessageUuids.has(uuid)) return false
    this.sparedMessageUuids.delete(uuid)
    return true
  }
}

// ---------------------------------------------------------------------------
// #176 & #202: sendNowCutTurn & turn-drain error/queue reset latch
// ---------------------------------------------------------------------------

export class SendNowAndDrainLatch {
  turnUnderWay = false
  resultOwed = false
  stopReachedTurn = false
  sendNowCutTurn = false
  /** Official 2.1.345 (#319): task IDs moved to background by "Send now" that Stop/Esc must still kill. */
  private readonly sendNowBackgroundedTaskIds = new Set<string>()

  beginTurn(): void {
    this.turnUnderWay = true
    this.resultOwed = true
    this.stopReachedTurn = false
    this.sendNowCutTurn = false
  }

  markSendNowCut(): void {
    this.sendNowCutTurn = true
  }

  /** Official 2.1.345 (#319): link a command backgrounded by "Send now" (`backgroundedToDeliverMessage`) to Stop/Esc kill. */
  trackSendNowBackgroundedTask(taskId: string): void {
    if (taskId) {
      this.sendNowBackgroundedTaskIds.add(taskId)
    }
  }

  hasSendNowBackgroundedTasks(): boolean {
    return this.sendNowBackgroundedTaskIds.size > 0
  }

  consumeSendNowBackgroundedTasks(): string[] {
    const ids = [...this.sendNowBackgroundedTaskIds]
    this.sendNowBackgroundedTaskIds.clear()
    return ids
  }

  /** Clear `sendNowCutTurn` once a subsequent Stop has propagated kill (#202). */
  clearSendNowCut(): void {
    this.sendNowCutTurn = false
  }

  /** Mark that the current turn's `result` frame has been emitted (#176). */
  markResultEmitted(): void {
    this.resultOwed = false
  }

  /**
   * Official 2.1.336 (#202): if Stop/Esc arrives right after Send Now cut the
   * turn, still return `true` so active child commands/shells are aborted and
   * killed rather than treated as already stopped by Send Now.
   */
  shouldPropagateStopAfterSendNow(): boolean {
    if (this.sendNowCutTurn || this.turnUnderWay) {
      this.stopReachedTurn = true
      return true
    }
    return false
  }

  /**
   * Official 2.1.336 (#176): returns true when a turn ended/aborted while a
   * `result` frame is still owed to the caller (prevents stalling without a
   * result or double-emitting when a result was already sent).
   */
  shouldEmitInterruptedResultOnExit(aborted: boolean): boolean {
    return this.resultOwed && (this.stopReachedTurn || aborted)
  }

  /**
   * Official 2.1.336 (#176): if Stop reached the turn while a result is parked
   * behind background agents, release it so Stop does not stall waiting.
   */
  shouldFlushHeldBackResultOnStop(): boolean {
    return this.resultOwed && this.stopReachedTurn
  }

  /** Official 2.1.336 (#176): guaranteed reset on turn completion/throw/abort. */
  resetOnTurnFinally(): void {
    this.turnUnderWay = false
    this.resultOwed = false
    this.stopReachedTurn = false
    this.sendNowCutTurn = false
  }
}

// ---------------------------------------------------------------------------
// #185 & #203: one-shot `-p` nested & sandboxed Enterprise Admin Console skips
// ---------------------------------------------------------------------------

export function isOneShotNestedPrintRun(opts: {
  hasSdkUrl: boolean
  isStreamJsonInput: boolean
  env?: NodeJS.ProcessEnv
}): boolean {
  if (opts.hasSdkUrl || opts.isStreamJsonInput) return false
  const env = opts.env ?? process.env
  return Boolean(
    isEnvTruthy(env.CLAUDE_CODE_REMOTE) ||
      env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop' ||
      isEnvTruthy(env.CLAUDE_CODE_BRIDGE_SESSION) ||
      isEnvTruthy(env.CLAUDECODE),
  )
}

/**
 * Official 2.1.336 (#203, `chunk-gyz6azq8.js@8134` `SANDBOX_RUNTIME` &
 * `chunk-3jap22d9.js@5468` `sandboxed_entrypoint`):
 * True when running non-interactive `-p` inside a sandboxed runtime where
 * Enterprise Admin Console remote settings/commands must be skipped.
 * Note: does NOT skip GrowthBook or general `SessionStart` hooks.
 */
export function isSandboxedEnterprisePrintSkip(
  env: NodeJS.ProcessEnv = process.env,
  opts?: { isNonInteractive?: boolean },
): boolean {
  if (opts?.isNonInteractive === false) return false
  return Boolean(env.SANDBOX_RUNTIME) || isEnvTruthy(env.CLAUDE_CODE_SANDBOXED)
}

// ---------------------------------------------------------------------------
// #195: waitForPendingMcp before dispatching `/mcp__<server>__<prompt>`
// ---------------------------------------------------------------------------

const MCP_PROMPT_PREFIX_RE = /^\/mcp__([a-zA-Z0-9_-]+)__[^\s]+/

export function extractMcpPromptServerName(
  promptText: string,
): string | undefined {
  const m = MCP_PROMPT_PREFIX_RE.exec(promptText.trim())
  return m?.[1]
}

export async function waitForPendingMcpServer(params: {
  promptText: string
  getClients: () => readonly MCPServerConnection[]
  timeoutMs?: number
  pollIntervalMs?: number
}): Promise<{ waited: boolean; serverName?: string; settled: boolean }> {
  const serverName = extractMcpPromptServerName(params.promptText)
  if (!serverName) return { waited: false, settled: true }
  const normTarget = serverName.toLowerCase().replace(/[^a-z0-9_-]/g, '_')
  const findMatch = () =>
    params.getClients().find(c => {
      const normName = c.name.toLowerCase().replace(/[^a-z0-9_-]/g, '_')
      return c.name === serverName || normName === normTarget
    })

  const initial = findMatch()
  if (!initial || initial.type !== 'pending') {
    return { waited: false, serverName, settled: true }
  }

  const budget = Math.max(0, params.timeoutMs ?? 10_000)
  const pollMs = Math.max(10, params.pollIntervalMs ?? 50)
  const deadline = Date.now() + budget
  while (Date.now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())))
    const current = findMatch()
    if (!current || current.type !== 'pending') {
      return { waited: true, serverName, settled: true }
    }
  }
  return { waited: true, serverName, settled: false }
}

// ---------------------------------------------------------------------------
// #329: Cloud usage-limit notification suppression (`repeatsUsageLimitAlert`)
// ---------------------------------------------------------------------------

export class CloudUsageLimitNotificationGuard {
  private atUsageLimit = false
  private suppressedCount = 0

  markUsageLimitReached(): void {
    this.atUsageLimit = true
  }

  clearUsageLimit(): void {
    this.atUsageLimit = false
  }

  get isAtUsageLimit(): boolean {
    return this.atUsageLimit
  }

  get suppressedNotifications(): number {
    return this.suppressedCount
  }

  /**
   * Official 2.1.337 (#329) & 2.1.339 (#45):
   * Suppress background/task notifications after Stop (`wasLastTurnStopped`)
   * so usage-limit refusals NEVER auto-retrigger a turn after the user pressed
   * Stop, while preserving usage-limit alert suppression for repeated alerts.
   */
  repeatsUsageLimitAlert(cmd: {
    mode?: string
    isTaskNotification?: boolean
    origin?: string
    wasLastTurnStopped?: boolean
  }): boolean {
    const isNotification =
      cmd.mode === 'task-notification' ||
      cmd.mode === 'poll-event' ||
      cmd.isTaskNotification === true ||
      cmd.origin === 'task-notification'
    if (cmd.wasLastTurnStopped === true && isNotification) {
      this.suppressedCount += 1
      return true
    }
    if (!this.atUsageLimit) return false
    if (isNotification) {
      this.suppressedCount += 1
      return true
    }
    return false
  }
}

// ---------------------------------------------------------------------------
// #228 & #336: Cloud/RC pending action sync, parked response & permission mode pin
// ---------------------------------------------------------------------------

export function reportCcrPendingActionLate(params: {
  requestId: string
  toolName?: string
  waitMs: number
}): void {
  logEvent('tengu_ccr_pending_action_reported_late', {
    wait_ms: params.waitMs,
  })
  logForDebugging(
    `[print.ts] tengu_ccr_pending_action_reported_late request_id=${params.requestId} tool=${params.toolName ?? 'unknown'} wait_ms=${params.waitMs}`,
  )
}

export function noteControlResponseUnreadAtParkEnd(params: {
  requestId: string
  toolUseId?: string
}): void {
  logEvent('tengu_pending_action_republished', {
    reason:
      'control_response_unread_at_park_end' as import('src/services/analytics/index.js').AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  logForDebugging(
    `[print.ts] control_response_unread_at_park_end request_id=${params.requestId} tool_use_id=${params.toolUseId ?? 'unknown'}`,
  )
}

/**
 * Official 2.1.345 (#336): Protect user-chosen permission modes from being
 * overwritten by stale defaults or worker metadata (`startupModePinned`).
 */
export class PermissionModePinTracker {
  private _startupModePinned = false
  private _userChosenMode: string | undefined

  get startupModePinned(): boolean {
    return this._startupModePinned
  }

  get userChosenMode(): string | undefined {
    return this._userChosenMode
  }

  pinUserChosenMode(mode: string): void {
    this._startupModePinned = true
    this._userChosenMode = mode
  }

  shouldRejectStaleModeOverwrite(
    incomingMode: string,
    source: 'user' | 'worker_metadata' | 'default',
  ): boolean {
    if (source === 'user') return false
    return (
      this._startupModePinned &&
      this._userChosenMode !== undefined &&
      incomingMode !== this._userChosenMode
    )
  }
}

// ---------------------------------------------------------------------------
// #396: auto_mode_unchecked result error & exit 1 (exact gold `CO(e, o)`)
// ---------------------------------------------------------------------------

export type AutoModeUncheckedPermissionDenial = {
  tool_name: string
  tool_use_id: string
  auto_mode_unchecked?: string
  [key: string]: unknown
}

export type SdkResultLike = {
  type?: string
  subtype?: string
  is_error?: boolean
  deferred_tool_use?: unknown
  terminal_reason?: string
  stopped_by_permission_check?: boolean
  permission_denials?: AutoModeUncheckedPermissionDenial[]
  errors?: string[]
  [key: string]: unknown
}

const uncheckedErrorArrays = new WeakSet<readonly string[]>()

const TERMINAL_REASONS_EXEMPT_FROM_UNCHECKED = new Set([
  'aborted_tools',
  'aborted_streaming',
  'max_turns',
])

/**
 * Official 2.1.337 (#396, `chunk-84g9fb67.js@239296` `CO(e, o)`):
 * Marks `claude -p` and Agent SDK results with `is_error: true` when auto mode
 * could not check one or more actions Claude tried (`auto_mode_unchecked`).
 * Opt-out via `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1`.
 */
export function applyAutoModeUncheckedResultError<T extends SdkResultLike>(
  result: T,
  opts: {
    outputFormat?: string
    sdkUrl?: string
    isInteractiveRemoteHost?: boolean
    env?: NodeJS.ProcessEnv
  } = {},
): T {
  const denials = Array.isArray(result.permission_denials)
    ? result.permission_denials
    : []
  const uncheckedMap = new Map<string, AutoModeUncheckedPermissionDenial>()
  for (const d of denials) {
    if (d && typeof d === 'object' && d.auto_mode_unchecked !== undefined) {
      uncheckedMap.set(d.tool_use_id, d)
    }
  }
  if (uncheckedMap.size === 0) return result

  const isSuccess =
    result.subtype === 'success' &&
    !result.is_error &&
    result.deferred_tool_use === undefined &&
    !(
      typeof result.terminal_reason === 'string' &&
      TERMINAL_REASONS_EXEMPT_FROM_UNCHECKED.has(result.terminal_reason)
    )
  const isStoppedByPerm =
    result.subtype === 'error_during_execution' &&
    result.stopped_by_permission_check === true

  if (!isSuccess && !isStoppedByPerm) return result

  const env = opts.env ?? process.env
  if (
    isEnvTruthy(env.CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR) ||
    isEnvTruthy(env.CLAUDE_CODE_EVAL_CONFINED)
  ) {
    return result
  }
  if (
    opts.outputFormat === 'stream-json' &&
    (opts.sdkUrl !== undefined || opts.isInteractiveRemoteHost === true)
  ) {
    return result
  }

  const toolCounts = new Map<string, number>()
  for (const { tool_name } of uncheckedMap.values()) {
    toolCounts.set(tool_name, (toolCounts.get(tool_name) ?? 0) + 1)
  }
  const summary = [...toolCounts]
    .map(([name, count]) => (count > 1 ? `${name} (${count} calls)` : name))
    .join(', ')
  const noCheckInSession = [...uncheckedMap.values()].some(
    d => d.auto_mode_unchecked === 'no_check_in_session',
  )
  const errorMsg = `Auto mode could not check some actions Claude tried, so they did not run: ${summary}. To run them, ${noCheckInSession ? '' : 'try again or '}use another permission mode. [auto_mode_unchecked]`
  const nextErrors = [...(result.errors ?? []), errorMsg]
  uncheckedErrorArrays.add(nextErrors)
  return {
    ...result,
    is_error: true,
    errors: nextErrors,
  }
}

export function getAutoModeUncheckedErrorLine(
  result: Pick<SdkResultLike, 'errors'>,
): string | undefined {
  return result.errors !== undefined && uncheckedErrorArrays.has(result.errors)
    ? result.errors.at(-1)
    : undefined
}

// ---------------------------------------------------------------------------
// #390: Self-hosted runner `ready_idle` emission (`writeReadyIdle` & `Pv`)
// ---------------------------------------------------------------------------

/** Official `vz` (`chunk-84g9fb67.js@255462`) — readiness conditions polled before emitting `ready_idle`. */
export const READY_IDLE_CONDITIONS = [
  'loop_waits',
  'reader_waits',
  'stream_heard',
  'no_session_start',
  'no_turn_imminent',
  'no_prompt',
  'no_mcp_request',
  'worker_idle',
  'no_background_task',
] as const

export type ReadyIdleConditionKey = (typeof READY_IDLE_CONDITIONS)[number]
export type ReadyIdleState = Record<ReadyIdleConditionKey, boolean>

/** Official `Rz = 1000` ms poll interval & `bz = 3` consecutive checks required. */
export const READY_IDLE_POLL_INTERVAL_MS = 1_000
export const READY_IDLE_REQUIRED_STREAK = 3

/** Official `Cz(e)` — returns the first unmet condition key, or `undefined` when all hold. */
export function findFirstUnmetReadyIdleCondition(
  state: ReadyIdleState,
): ReadyIdleConditionKey | undefined {
  return READY_IDLE_CONDITIONS.find(key => !state[key])
}

/** Official `writeReadyIdle` payload (`chunk-nkdzmqz2.js@98602`, matching `sessionActivity.ts:558`). */
export function formatReadyIdleLine(): string {
  return `${JSON.stringify({ type: 'system', subtype: 'ready_idle' })}\n`
}

/**
 * Official `chunk-nkdzmqz2.js@98602` (`writeReadyIdle`):
 * Emit `{ type: 'system', subtype: 'ready_idle' }\n` to stdout / activity stream
 * so the self-hosted runner knows startup/resume hydration finished idle.
 */
export function writeReadyIdle(
  write: (line: string) => void = line => {
    process.stdout.write(line)
  },
): void {
  write(formatReadyIdleLine())
}

/**
 * Official `chunk-84g9fb67.js@1004391`: enable `ReadyIdleMonitor` when running
 * under a self-hosted runner (`CLAUDE_RUNNER_REPORT_READY_IDLE` + `sdkUrl` +
 * not opted out via `CLAUDE_CODE_DISABLE_BOOT_IDLE_REPORT`).
 */
export function shouldEnableReadyIdleMonitor(opts: {
  sdkUrl?: string
  env?: NodeJS.ProcessEnv
}): boolean {
  const env = opts.env ?? process.env
  if (isEnvTruthy(env.CLAUDE_CODE_DISABLE_BOOT_IDLE_REPORT)) {
    return false
  }
  return (
    Boolean(isEnvTruthy(env.CLAUDE_RUNNER_REPORT_READY_IDLE)) &&
    opts.sdkUrl !== undefined
  )
}

export type ReadyIdleMonitorOptions = {
  readState: () => ReadyIdleState
  hasWorkBegun: () => boolean
  say: () => void
  intervalMs?: number
  requiredStreak?: number
  onLog?: (msg: string) => void
  onError?: (err: unknown) => void
}

/**
 * Official 2.1.337 (#390, `chunk-84g9fb67.js@255586` `Pv`):
 * Polls startup/resume idle invariants on an unref'd timer and invokes `say()`
 * (`writeReadyIdle`) once all conditions hold for `requiredStreak` (3) checks
 * with no turn started and no queued work.
 */
export class ReadyIdleMonitor {
  private readonly readState: () => ReadyIdleState
  private readonly hasWorkBegun: () => boolean
  private readonly say: () => void
  private readonly intervalMs: number
  private readonly requiredStreak: number
  private readonly onLog: (msg: string) => void
  private readonly onError?: (err: unknown) => void
  private looksHeld = 0
  private firstUnmet: ReadyIdleConditionKey | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private isOver = false

  constructor(opts: ReadyIdleMonitorOptions) {
    this.readState = opts.readState
    this.hasWorkBegun = opts.hasWorkBegun
    this.say = opts.say
    this.intervalMs = opts.intervalMs ?? READY_IDLE_POLL_INTERVAL_MS
    this.requiredStreak = opts.requiredStreak ?? READY_IDLE_REQUIRED_STREAK
    this.onLog = opts.onLog ?? (msg => logForDebugging(msg))
    this.onError = opts.onError
    this.armNextLook()
  }

  get finished(): boolean {
    return this.isOver
  }

  cancel(): void {
    this.isOver = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private armNextLook(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.look()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  /** Exposed for deterministic testing and timer ticks. */
  look(): void {
    if (this.isOver) return
    try {
      if (this.hasWorkBegun()) {
        this.isOver = true
      } else {
        this.judge(findFirstUnmetReadyIdleCondition(this.readState()))
      }
      if (!this.isOver) {
        this.armNextLook()
      }
    } catch (err) {
      this.endAfterThrow(err)
    }
  }

  private judge(unmet: ReadyIdleConditionKey | undefined): void {
    if (this.isOver) return
    if (unmet !== undefined && unmet !== this.firstUnmet) {
      this.onLog(
        `[readyIdle] not reporting ready_idle yet: ${unmet} does not hold`,
      )
    }
    this.firstUnmet = unmet
    this.looksHeld = unmet === undefined ? this.looksHeld + 1 : 0
    if (this.looksHeld === this.requiredStreak) {
      this.isOver = true
      this.say()
      try {
        logEvent('tengu_self_hosted_ready_idle', {})
      } catch {
        // Best-effort telemetry
      }
    }
  }

  private endAfterThrow(err: unknown): void {
    this.isOver = true
    try {
      this.onError?.(err)
      logForDebugging(
        `[readyIdle] gave up, so the runner will not be told: ${err instanceof Error ? err.message : String(err)}`,
        { level: 'warn' },
      )
    } catch {
      // Never throw out of readyIdle monitor
    }
  }
}

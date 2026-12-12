export type SessionState = 'idle' | 'running' | 'requires_action'

import { isProactiveActive } from '../proactive/index.js'

/**
 * Context carried with requires_action transitions so downstream
 * surfaces (CCR sidebar, push notifications) can show what the
 * session is blocked on, not just that it's blocked.
 *
 * Two delivery paths:
 * - tool_name + action_description → RequiresActionDetails proto
 *   (webhook payload, typed, logged in Datadog)
 * - full object → external_metadata.pending_action (queryable JSON
 *   on the Session, lets the frontend iterate on shape without
 *   proto round-trips)
 */
export type RequiresActionDetails = {
  tool_name: string
  /**
   * Official display_tool_name for host UIs (e.g. dialog park uses
   * "Claude needs your input"). Optional for permission prompts.
   */
  display_tool_name?: string
  /** Human-readable summary, e.g. "Editing src/foo.ts", "Running npm test" */
  action_description: string
  tool_use_id: string
  request_id: string
  /** Raw tool input — the frontend reads from external_metadata.pending_action.input
   * to parse question options / plan content without scanning the event stream. */
  input?: Record<string, unknown>
}

export type AutomationStatePhase = 'standby' | 'sleeping'

export type AutomationStateMetadata = {
  enabled: boolean
  phase: AutomationStatePhase | null
  next_tick_at: number | null
  sleep_until: number | null
}

import { isEnvTruthy } from './envUtils.js'
import { applySessionViewMode, getEffectiveViewMode } from './focusView.js'
import { NestedChainIdleTracker } from './nestedChainIdle.js'
import type { PermissionMode } from './permissions/PermissionMode.js'
import { enqueueSdkEvent } from './sdkEventQueue.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'

// CCR external_metadata keys — push in onChangeAppState, restore in
// externalMetadataToAppState.
export type SessionExternalMetadata = {
  permission_mode?: string | null
  model?: string | null
  pending_action?: RequiresActionDetails | null
  automation_state?: AutomationStateMetadata | null
  // Opaque — typed at the emit site. Importing PostTurnSummaryOutput here
  // would leak the import path string into sdk.d.ts via agentSdkBridge's
  // re-export of SessionState.
  post_turn_summary?: unknown
  // Host mid-turn progress phrase (external_metadata.task_summary). densable
  // 2.1.211 ships stream mirror + idle null clear only; non-null writer is not
  // present in the official binary (BG midturn LLM writes job `detail`, not
  // this key). Callers may still set a string; Host sees it via stream mirror.
  task_summary?: string | null
  is_ultracode_active?: boolean | null
  /** Official 2.1.333 (#270): active/terminal goal snapshot for Desktop/host UIs. */
  goal?: GoalMetadataSnapshot | null
  /** Official 2.1.337 (`chunk-6y23d5s1.js`): remote turn-end recap pushed on idle. */
  recap?: string | null
}

/** Official 2.1.333 (#270): goal snapshot mirrored via session_metadata / onGoalReported. */
export type GoalMetadataSnapshot = {
  condition: string
  iterations: number
  set_at: number
  tokens_at_start: number
  last_reason?: string
  met?: boolean
}

/**
 * Official CCR worker GET shape (densable 2.1.239 #13).
 * `internal` carries `worker_permission_mode` — not the external
 * `permission_mode` key.
 */
export type RestoredWorkerState = {
  external: SessionExternalMetadata | Record<string, unknown> | null
  internal: Record<string, unknown> | null
  readFailed?: boolean
} | null

type SessionStateChangedListener = (
  state: SessionState,
  details?: RequiresActionDetails,
) => void
type SessionMetadataChangedListener = (
  metadata: SessionExternalMetadata,
) => void
type PermissionModeChangedListener = (mode: PermissionMode) => void
type WaitingOnUserChangedListener = (waiting: boolean) => void
type SessionMetadataListenerOptions = {
  replayCurrent?: boolean
}
type SessionInternalMetadataChangedListener = (
  metadata: Record<string, unknown>,
) => void
type GoalReportedListener = (goal: GoalMetadataSnapshot | null) => void
type HeldRequiresActionProvider = () => RequiresActionDetails | undefined

type SessionStateHostState = {
  stateListener: SessionStateChangedListener | null
  metadataListener: SessionMetadataChangedListener | null
  permissionModeListener: PermissionModeChangedListener | null
  waitingOnUserListener: WaitingOnUserChangedListener | null
  internalMetadataListener: SessionInternalMetadataChangedListener | null
  /** Official 2.1.333 (#270) & 2.1.339 (#40): multi-listener goal metadata forwarders (`onGoalReported`). */
  goalReportedListeners: Set<GoalReportedListener>
  /** Official 2.1.332 (#66): standing prompt / parked permission provider (`heldRequiresAction`). */
  heldRequiresActionProvider: HeldRequiresActionProvider | null
  workerPermissionModeRecordEnabled: boolean
  ultracodeActiveSent: boolean | undefined
  ultracodeActiveWritten: boolean
  /**
   * Official Imn nested-chain idle densable tracker (per-host).
   * waitingOnUser = requires_action && mainLoopRefcount - nestedBlocked <= 0.
   */
  nestedChainIdleTracker: NestedChainIdleTracker
  hasPendingAction: boolean
  hasTerminalGoalSnapshot: boolean
  isTurnKeptOpen: boolean
  wipeOwedAfterCompact: boolean
  currentState: SessionState
  currentAutomationState: AutomationStateMetadata | null
  currentMetadata: SessionExternalMetadata
  /** Official 2.1.335 (#53): focus view mode persisted across cloud/RC wake & restart. */
  viewMode: SessionViewMode
  viewModeListeners: Set<(mode: SessionViewMode) => void>
  /** Official 2.1.335 (#41, `chunk-3tpnt3ec.js` `Ver`): critical-path waits & user decisions. */
  userDecisionsPending: number
  userDecisionPendingListeners: Set<(pending: boolean) => void>
  criticalPathWaitKeys: Set<string>
}

export type SessionViewMode = 'focus' | 'default'

const sessionStateHostSlot = new HostSlot<SessionStateHostState>(() => {
  const hostState: SessionStateHostState = {
    stateListener: null,
    metadataListener: null,
    permissionModeListener: null,
    waitingOnUserListener: null,
    internalMetadataListener: null,
    goalReportedListeners: new Set(),
    heldRequiresActionProvider: null,
    workerPermissionModeRecordEnabled: false,
    ultracodeActiveSent: false,
    ultracodeActiveWritten: false,
    nestedChainIdleTracker: new NestedChainIdleTracker({
      onWaitingOnUserChanged: waiting => {
        hostState.waitingOnUserListener?.(waiting)
      },
    }),
    hasPendingAction: false,
    hasTerminalGoalSnapshot: false,
    isTurnKeptOpen: false,
    wipeOwedAfterCompact: false,
    currentState: 'idle',
    currentAutomationState: null,
    currentMetadata: {},
    viewMode: 'default',
    viewModeListeners: new Set(),
    userDecisionsPending: 0,
    userDecisionPendingListeners: new Set(),
    criticalPathWaitKeys: new Set(),
  }
  return hostState
})

function getSessionStateHost(): SessionStateHostState {
  return sessionStateHostSlot.of(getBootstrapSessionHost())
}

export function setSessionStateChangedListener(
  cb: SessionStateChangedListener | null,
): void {
  getSessionStateHost().stateListener = cb
}

/** Official onWaitingOnUserChanged densable consumer registration. */
export function setWaitingOnUserChangedListener(
  cb: WaitingOnUserChangedListener | null,
): void {
  getSessionStateHost().waitingOnUserListener = cb
}

/** Official waitingOnUser densable — requires_action with no open main-loop refs beyond nested blocks. */
export function isWaitingOnUser(): boolean {
  return getSessionStateHost().nestedChainIdleTracker.waitingOnUser
}

/** Read current mainLoopRefcount from the single-owner session tracker. */
export function getMainLoopRefcount(): number {
  return getSessionStateHost().nestedChainIdleTracker.mainLoopRefcount
}

/** Read current nested blocked chain count from the single-owner session tracker. */
export function getNestedBlockedChainCount(): number {
  return getSessionStateHost().nestedChainIdleTracker.nestedBlockedChainCount
}

/** Read current nested blocked chain refcounts from the single-owner session tracker. */
export function getNestedBlockedChains(): Readonly<Record<string, number>> {
  return getSessionStateHost().nestedChainIdleTracker.nestedBlockedChains
}

/**
 * Sync the tracker's session state without firing `stateListener` (safe to call
 * from bridge state listeners and unit tests).
 */
export function setSessionTrackerState(state: SessionState): void {
  const hostState = getSessionStateHost()
  hostState.currentState = state
  hostState.nestedChainIdleTracker.setState(state)
}

/** Sweep orphaned critical-path waits when mainLoopRefcount drops to 0. */
export function sweepOrphanedCriticalPathWaits(): number {
  const hostState = getSessionStateHost()
  const keys = [...hostState.criticalPathWaitKeys]
  if (keys.length === 0) return 0
  for (const key of keys) {
    hostState.criticalPathWaitKeys.delete(key)
    hostState.nestedChainIdleTracker.notifyNestedPromptUnblocking(key)
  }
  return keys.length
}

/** Official setMainLoopRefcount densable (+ #41 orphan critical-path sweep). */
export function setMainLoopRefcount(n: number): void {
  const hostState = getSessionStateHost()
  if (n === 0) {
    sweepOrphanedCriticalPathWaits()
  }
  hostState.nestedChainIdleTracker.setMainLoopRefcount(n)
}

/** Official 2.1.335 (#41, `Ver.beginUserDecision`): mark a plugin user-decision wait active. */
export function beginUserDecision(): void {
  const hostState = getSessionStateHost()
  hostState.userDecisionsPending += 1
  if (hostState.userDecisionsPending === 1) {
    for (const listener of [...hostState.userDecisionPendingListeners]) {
      try {
        listener(true)
      } catch {
        // ignore listener errors
      }
    }
  }
}

/** Official 2.1.335 (#41, `Ver.endUserDecision`): release a plugin user-decision wait. */
export function endUserDecision(): void {
  const hostState = getSessionStateHost()
  if (hostState.userDecisionsPending === 0) return
  hostState.userDecisionsPending -= 1
  if (hostState.userDecisionsPending === 0) {
    for (const listener of [...hostState.userDecisionPendingListeners]) {
      try {
        listener(false)
      } catch {
        // ignore listener errors
      }
    }
  }
}

/** Official 2.1.335 (#41, `Ver.userDecisionPending`). */
export function isUserDecisionPending(): boolean {
  return getSessionStateHost().userDecisionsPending > 0
}

/** Read current pending user-decision count from the single-owner session state. */
export function getUserDecisionsPendingCount(): number {
  return getSessionStateHost().userDecisionsPending
}

/** Official 2.1.335 (#41, `Ver.userDecisionPendingChanged`). */
export function onUserDecisionPendingChanged(
  listener: (pending: boolean) => void,
): () => void {
  const listeners = getSessionStateHost().userDecisionPendingListeners
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Official 2.1.335 (#41, `Ver.notifyCriticalPathWaitBlocking`):
 * Register a plugin critical-path wait (`ui.ask` / `ui.pane(wait: true)`) on
 * the real `nestedChainIdleTracker` so `waitingOnUser` fires immediately and
 * queued IDE/Desktop turns unblock instead of stalling.
 * Returns `true` when `key` was newly registered.
 */
export function notifyCriticalPathWaitBlocking(key: string): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_NESTED_CHAIN_IDLE)) {
    return false
  }
  const hostState = getSessionStateHost()
  const tracker = hostState.nestedChainIdleTracker
  if (tracker.droppedChainAgentIds[key]) {
    return false
  }
  const wasNew = tracker.nestedBlockedChains[key] === undefined
  tracker.notifyNestedPromptBlocking(key)
  if (wasNew && tracker.nestedBlockedChains[key] !== undefined) {
    hostState.criticalPathWaitKeys.add(key)
    return true
  }
  return false
}

/** Official 2.1.335 (#41, `Ver.notifyCriticalPathWaitUnblocking`). */
export function notifyCriticalPathWaitUnblocking(key: string): void {
  const hostState = getSessionStateHost()
  hostState.nestedChainIdleTracker.notifyNestedPromptUnblocking(key)
  if (hostState.nestedChainIdleTracker.nestedBlockedChains[key] === undefined) {
    hostState.criticalPathWaitKeys.delete(key)
  }
}

/** Official 2.1.335 (#41): inspect active critical-path wait keys on real sessionState. */
export function getCriticalPathWaitKeys(): readonly string[] {
  return [...getSessionStateHost().criticalPathWaitKeys]
}

/** Reset critical-path & nested-chain tracker state for tests. */
export function resetCriticalPathState(): void {
  const hostState = getSessionStateHost()
  hostState.userDecisionsPending = 0
  hostState.criticalPathWaitKeys.clear()
  hostState.currentState = 'idle'
  hostState.nestedChainIdleTracker.reset()
}

/** Official notifyNestedPromptBlocking densable. */
export function notifyNestedPromptBlocking(agentId: string): void {
  getSessionStateHost().nestedChainIdleTracker.notifyNestedPromptBlocking(
    agentId,
  )
}

/** Official notifyNestedPromptUnblocking densable. */
export function notifyNestedPromptUnblocking(agentId: string): void {
  getSessionStateHost().nestedChainIdleTracker.notifyNestedPromptUnblocking(
    agentId,
  )
}

/** Official dropNestedBlockedChain densable. */
export function dropNestedBlockedChain(agentId: string): void {
  getSessionStateHost().nestedChainIdleTracker.dropNestedBlockedChain(agentId)
}

/**
 * Official Imn.reteeWaitingOnUser — force re-emit current waitingOnUser
 * (e.g. after one of several concurrent parks resolves).
 */
export function reteeWaitingOnUser(): void {
  getSessionStateHost().nestedChainIdleTracker.reteeWaitingOnUser()
}

/**
 * Official Imn.republishPendingAction — re-publish surviving pending_action
 * metadata without a full state transition (multi-prompt race).
 */
export function republishPendingAction(details: RequiresActionDetails): void {
  getSessionStateHost().hasPendingAction = true
  notifySessionMetadataChanged({ pending_action: details })
}

export function setSessionMetadataChangedListener(
  cb: SessionMetadataChangedListener | null,
  options?: SessionMetadataListenerOptions,
): void {
  getSessionStateHost().metadataListener = cb
  if (!cb || !options?.replayCurrent) {
    return
  }

  const snapshot = getSessionMetadataSnapshot()
  if (Object.keys(snapshot).length === 0) {
    return
  }

  cb(snapshot)
}

export function hasSessionMetadataChangedListener(): boolean {
  return getSessionStateHost().metadataListener !== null
}

/**
 * Register a listener for permission-mode changes from onChangeAppState.
 * Wired by print.ts to emit an SDK system:status message so CCR/IDE clients
 * see mode transitions in real time — regardless of which code path mutated
 * toolPermissionContext.mode (Shift+Tab, ExitPlanMode dialog, slash command,
 * bridge set_permission_mode, etc.).
 */
export function setPermissionModeChangedListener(
  cb: PermissionModeChangedListener | null,
): void {
  getSessionStateHost().permissionModeListener = cb
}

function normalizeAutomationState(
  state: AutomationStateMetadata | null | undefined,
): AutomationStateMetadata | null {
  if (!state || state.enabled !== true) {
    return null
  }

  return {
    enabled: true,
    phase:
      state.phase === 'standby' || state.phase === 'sleeping'
        ? state.phase
        : null,
    next_tick_at:
      typeof state.next_tick_at === 'number' ? state.next_tick_at : null,
    sleep_until:
      typeof state.sleep_until === 'number' ? state.sleep_until : null,
  }
}

function automationStateKey(state: AutomationStateMetadata | null): string {
  return JSON.stringify(state)
}

function applyMetadataUpdate(metadata: SessionExternalMetadata): void {
  const hostState = getSessionStateHost()
  const nextMetadata = { ...hostState.currentMetadata }
  for (const key of Object.keys(metadata) as Array<
    keyof SessionExternalMetadata
  >) {
    const value = metadata[key]
    if (value === undefined) {
      delete nextMetadata[key]
      continue
    }
    ;(nextMetadata as Record<string, unknown>)[key] = value
  }
  hostState.currentMetadata = nextMetadata
}

export function getSessionMetadataSnapshot(): SessionExternalMetadata {
  const hostState = getSessionStateHost()
  const snapshot: SessionExternalMetadata = { ...hostState.currentMetadata }
  if (hostState.currentAutomationState) {
    snapshot.automation_state = { ...hostState.currentAutomationState }
  } else if ('automation_state' in hostState.currentMetadata) {
    snapshot.automation_state =
      hostState.currentMetadata.automation_state ?? null
  }
  return snapshot
}

export function getSessionState(): SessionState {
  return getSessionStateHost().currentState
}

/** Official 2.1.332 (#65): keep turn open (e.g. while `/compact` or parked prompt runs). */
export function keepSessionTurnOpen(): void {
  getSessionStateHost().isTurnKeptOpen = true
}

/** Official 2.1.332 (#65): allow turn to close on idle again. */
export function letSessionTurnClose(): void {
  getSessionStateHost().isTurnKeptOpen = false
}

/** Official 2.1.332 (#65): whether the turn is pinned open. */
export function isSessionTurnKeptOpen(): boolean {
  return getSessionStateHost().isTurnKeptOpen
}

/**
 * Official 2.1.333 (#246 `wipeTurnScopedMetadata`): clear turn-scoped status
 * and summary metadata when starting a non-compact turn.
 */
export function wipeTurnScopedMetadata(): void {
  const hostState = getSessionStateHost()
  hostState.wipeOwedAfterCompact = false
  if (
    hostState.currentMetadata.post_turn_summary !== undefined ||
    hostState.currentMetadata.task_summary !== undefined
  ) {
    notifySessionMetadataChanged({
      post_turn_summary: null,
      task_summary: null,
    })
  }
}

/**
 * Official 2.1.333 (#270 `onGoalReported`) & 2.1.339 (#40): register a
 * forwarder for goal metadata updates so local, SSH, WSL, and Remote Control
 * bridge sessions can independently mirror active goal state without
 * clobbering one another. Returns an unsubscribe callback. Passing `null`
 * clears all registered listeners (legacy behavior).
 */
export function setGoalReportedListener(
  cb: GoalReportedListener | null,
): () => void {
  const listeners = getSessionStateHost().goalReportedListeners
  if (cb === null) {
    listeners.clear()
    return () => {}
  }
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/**
 * Official 2.1.332 (#66 `heldRequiresAction`): register a provider that
 * returns any standing permission/dialog prompt still awaiting user input,
 * preventing background task reports from clearing `requires_action`.
 */
export function setHeldRequiresActionProvider(
  provider: HeldRequiresActionProvider | null,
): void {
  getSessionStateHost().heldRequiresActionProvider = provider
}

/** Official 2.1.332 (#66): current standing prompt details, if any. */
export function getHeldRequiresAction(): RequiresActionDetails | undefined {
  return getSessionStateHost().heldRequiresActionProvider?.()
}

/**
 * Official 2.1.332 (#66 `decideIdleReport` in `chunk-jd7trdek.js @205907`):
 * Before transitioning a session to `'idle'` (e.g. after a background task's
 * report finishes), check whether a standing prompt / parked permission is
 * still waiting for user input. If so, withhold `'idle'` and re-assert
 * `'requires_action'` with the held card details if state drifted.
 */
export function decideIdleReportState(): 'idle' | 'withheld' {
  const hostState = getSessionStateHost()
  if (hostState.isTurnKeptOpen) {
    return 'withheld'
  }
  const held = hostState.heldRequiresActionProvider?.()
  if (held) {
    if (hostState.currentState !== 'requires_action') {
      notifySessionStateChanged('requires_action', held)
    }
    return 'withheld'
  }
  return 'idle'
}

export function notifySessionStateChanged(
  state: SessionState,
  details?: RequiresActionDetails,
  options?: {
    keepsTurnScopedMetadata?: boolean
    /** Official 2.1.332 (#66): keep standing requires_action/pending_action across background task reports. */
    preservePendingAction?: boolean
  },
): void {
  const hostState = getSessionStateHost()
  // Official 2.1.332 (#65): if a turn is pinned open (e.g. `/compact` in
  // progress), suppress premature `idle` transitions so Remote Control hosts
  // don't show the session as idle while compaction is running.
  if (state === 'idle' && hostState.isTurnKeptOpen) {
    return
  }
  // Official 2.1.332 (#66): when a background task notification runs while a
  // standing prompt (`requires_action`) is active, do not lose the "needs
  // input" status or wipe `pending_action`.
  const heldStanding = hostState.heldRequiresActionProvider?.()
  if (state === 'idle' && heldStanding !== undefined) {
    if (hostState.currentState !== 'requires_action') {
      notifySessionStateChanged('requires_action', heldStanding)
    }
    return
  }
  const keepPendingForBg =
    options?.preservePendingAction === true &&
    (hostState.hasPendingAction || heldStanding !== undefined)
  hostState.currentState = keepPendingForBg ? 'requires_action' : state
  // Official Imn.notifyStateChanged — keep nested-chain waitingOnUser in sync.
  hostState.nestedChainIdleTracker.setState(hostState.currentState)
  hostState.stateListener?.(
    hostState.currentState,
    keepPendingForBg ? (heldStanding ?? details) : details,
  )

  // Official 2.1.333 (#177): emit `session.state` hook on busy/waiting/idle transitions.
  const hookStatus =
    hostState.currentState === 'running'
      ? ('busy' as const)
      : hostState.currentState === 'requires_action'
        ? ('waiting' as const)
        : ('idle' as const)
  const effectiveDetails = keepPendingForBg
    ? (heldStanding ?? details)
    : details
  const waitingFor:
    | 'permission prompt'
    | 'input needed'
    | 'dialog open'
    | undefined =
    hookStatus === 'waiting'
      ? effectiveDetails?.tool_name === 'AskUserQuestion'
        ? 'input needed'
        : effectiveDetails?.tool_name?.startsWith('dialog:')
          ? 'dialog open'
          : 'permission prompt'
      : undefined
  void import('./plugins/functionHooks/promptAndSession.js')
    .then(({ dispatchSessionStateChange }) =>
      dispatchSessionStateChange(
        waitingFor !== undefined
          ? { status: hookStatus, waitingFor }
          : { status: hookStatus },
      ),
    )
    .catch(() => {})

  // Mirror details into external_metadata so GetSession carries the
  // pending-action context without proto changes. Cleared via RFC 7396
  // null on the next non-blocked transition.
  if (state === 'requires_action' && details) {
    hostState.hasPendingAction = true
    // Official GMg — blocked post_turn_summary for host UIs (CCR sidebar).
    // Lazy require avoids bootstrap cycles (classifierSummary → sessionState types).
    let postTurn: SessionExternalMetadata['post_turn_summary']
    try {
      const {
        shouldEmitBlockedClassifierSummary,
        buildBlockedPostTurnSummary,
      } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./permissions/classifierSummary.js') as typeof import('./permissions/classifierSummary.js')
      if (shouldEmitBlockedClassifierSummary()) {
        postTurn = buildBlockedPostTurnSummary(details)
      }
    } catch {
      postTurn = undefined
    }
    notifySessionMetadataChanged({
      pending_action: details,
      ...(postTurn !== undefined ? { post_turn_summary: postTurn } : {}),
    })
  } else if (hostState.hasPendingAction && !keepPendingForBg) {
    hostState.hasPendingAction = false
    notifySessionMetadataChanged({
      pending_action: null,
      post_turn_summary: null,
    })
  }

  // Official 2.1.333 (#246): entering `running` wipes turn-scoped metadata
  // unless `keepsTurnScopedMetadata` is true (during `/compact`), preserving
  // the session's last status and one-line summary across `/compact`.
  if (state === 'running') {
    if (options?.keepsTurnScopedMetadata) {
      hostState.wipeOwedAfterCompact = true
    } else if (hostState.wipeOwedAfterCompact) {
      wipeTurnScopedMetadata()
    }
  }

  // densable 2.1.211: clear task_summary at idle (hasTaskSummary path) so the
  // next turn doesn't briefly show prior progress. Non-null mid-turn writer is
  // not in official 211 either — only mirror + this clear. Completed-turn
  // densable: heuristic post_turn_summary immediately; optional LLM upgrade.
  // Official 2.1.333 (#246): when returning to idle after `/compact`
  // (`wipeOwedAfterCompact === true`), preserve the existing last status and
  // one-line summary (`post_turn_summary` / `task_summary`) instead of wiping.
  if (state === 'idle' && !hostState.wipeOwedAfterCompact) {
    let completedSummary: SessionExternalMetadata['post_turn_summary']
    // Capture any prior task_summary before clear (LLM completed context).
    const priorTaskSummary =
      typeof hostState.currentMetadata.task_summary === 'string'
        ? hostState.currentMetadata.task_summary
        : null
    try {
      const {
        shouldEmitCompletedClassifierSummary,
        buildCompletedPostTurnSummary,
        buildCompletedPostTurnSummaryWithHost,
        ensureCompletedClassifierLlmHost,
        getCompletedClassifierLlmHost,
      } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./permissions/classifierSummary.js') as typeof import('./permissions/classifierSummary.js')
      if (shouldEmitCompletedClassifierSummary()) {
        // Immediate heuristic so hosts see status without waiting on LLM.
        completedSummary = buildCompletedPostTurnSummary({
          assistantText: priorTaskSummary,
        })
        // Official default Haiku host densable when mode is llm.
        ensureCompletedClassifierLlmHost()
        // Optional LLM densable upgrade when host is installed.
        if (getCompletedClassifierLlmHost()) {
          void buildCompletedPostTurnSummaryWithHost({
            assistantText: priorTaskSummary,
            context: priorTaskSummary,
          })
            .then(llmSummary => {
              if (
                llmSummary &&
                typeof llmSummary.status_detail === 'string' &&
                llmSummary.status_detail.length > 0
              ) {
                notifySessionMetadataChanged({
                  post_turn_summary: llmSummary,
                })
              }
            })
            .catch(() => {
              // heuristic already emitted
            })
        }
      }
    } catch {
      completedSummary = undefined
    }
    notifySessionMetadataChanged({
      task_summary: null,
      ...(completedSummary !== undefined
        ? { post_turn_summary: completedSummary }
        : {}),
    })
  }

  if (state !== 'idle') {
    notifyAutomationStateChanged(
      isProactiveActive()
        ? {
            enabled: true,
            phase: null,
            next_tick_at: null,
            sleep_until: null,
          }
        : null,
    )
  }

  // Mirror to the SDK event stream so non-CCR consumers (scmuxd, VS Code)
  // see the same authoritative idle/running signal the CCR bridge does.
  // 'idle' fires after heldBackResult flushes — lets scmuxd flip IDLE and
  // show the bg-task dot instead of a stuck generating spinner.
  //
  // Opt-in until CCR web + mobile clients learn to ignore this subtype in
  // their isWorking() last-message heuristics — the trailing idle event
  // currently pins them at "Running...".
  // https://anthropic.slack.com/archives/C093BJBD1CP/p1774152406752229
  let emitSessionState = isEnvTruthy(
    process.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS,
  )
  try {
    const { isEmitSessionStateEventsEnabled } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./residualFinalEnvGates.js') as typeof import('./residualFinalEnvGates.js')
    emitSessionState = isEmitSessionStateEventsEnabled()
  } catch {
    // residual helpers optional
  }
  if (emitSessionState) {
    enqueueSdkEvent({
      type: 'system',
      subtype: 'session_state_changed',
      state: hostState.currentState,
    })
  }
}

export function notifySessionMetadataChanged(
  metadata: SessionExternalMetadata,
): void {
  const hostState = getSessionStateHost()
  applyMetadataUpdate(metadata)
  hostState.metadataListener?.(metadata)
  if ('is_ultracode_active' in metadata && hostState.metadataListener) {
    hostState.ultracodeActiveSent = metadata.is_ultracode_active === true
    hostState.ultracodeActiveWritten = true
  }
  // Official 2.1.333 (#270 `onGoalReported` in `chunk-xpk7x7k8.js @15578`):
  // forward goal metadata updates so local/SSH/WSL Desktop hosts see active goals.
  if ('goal' in metadata) {
    hostState.hasTerminalGoalSnapshot = metadata.goal?.met === true
    for (const listener of hostState.goalReportedListeners) {
      listener(metadata.goal ?? null)
    }
  }
  // densable 2.1.211 notifyMetadataChanged: stream system/task_summary so
  // non-CCR Hosts mirror external_metadata.task_summary (detail null = clear).
  if (Object.hasOwn(metadata, 'task_summary')) {
    try {
      const { emitTaskSummarySdk } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./sdkEventQueue.js') as typeof import('./sdkEventQueue.js')
      const detail =
        typeof metadata.task_summary === 'string'
          ? metadata.task_summary
          : metadata.task_summary === null
            ? null
            : null
      emitTaskSummarySdk(detail)
    } catch {
      // optional
    }
  }
}

export function notifyAutomationStateChanged(
  state: AutomationStateMetadata | null | undefined,
): void {
  const hostState = getSessionStateHost()
  const nextState = normalizeAutomationState(state)
  if (
    automationStateKey(nextState) ===
    automationStateKey(hostState.currentAutomationState)
  ) {
    return
  }

  hostState.currentAutomationState = nextState
  applyMetadataUpdate({ automation_state: nextState })
  hostState.metadataListener?.({ automation_state: nextState })
}

/**
 * Fired by onChangeAppState when toolPermissionContext.mode changes.
 * Downstream listeners (CCR external_metadata PUT, SDK status stream) are
 * both wired through this single choke point so no mode-mutation path can
 * silently bypass them.
 */
export function notifyPermissionModeChanged(mode: PermissionMode): void {
  getSessionStateHost().permissionModeListener?.(mode)
}

/** Official `Aio.enableWorkerPermissionModeRecord`. */
export function enableWorkerPermissionModeRecord(): void {
  getSessionStateHost().workerPermissionModeRecordEnabled = true
}

/** Official 2.1.325 `ultracodeActivePatch` (#1373). */
export function ultracodeActivePatch(active: boolean): {
  is_ultracode_active?: boolean | null
} {
  return active === getSessionStateHost().ultracodeActiveSent
    ? {}
    : { is_ultracode_active: active || null }
}

/** Official 2.1.325 `notifyUltracodeActive` (#1373). */
export function notifyUltracodeActive(active: boolean): void {
  const patch = ultracodeActivePatch(active)
  if ('is_ultracode_active' in patch) {
    notifySessionMetadataChanged(patch)
  }
}

/** Official 2.1.325 `settleUltracodeActive` (#1373). */
export function settleUltracodeActive(
  active: boolean,
  restored?: RestoredWorkerState,
): void {
  const hostState = getSessionStateHost()
  if (!hostState.ultracodeActiveWritten) {
    const ext = restored?.external as Record<string, unknown> | null | undefined
    hostState.ultracodeActiveSent =
      restored?.readFailed === true
        ? undefined
        : ext?.is_ultracode_active === true
  }
  notifyUltracodeActive(active)
}

export function resetUltracodeActiveForTesting(): void {
  const hostState = getSessionStateHost()
  hostState.ultracodeActiveSent = false
  hostState.ultracodeActiveWritten = false
}

/** Official `Aio.isWorkerPermissionModeRecordEnabled`. */
export function isWorkerPermissionModeRecordEnabled(): boolean {
  return getSessionStateHost().workerPermissionModeRecordEnabled
}

export function setInternalMetadataChangedListener(
  cb: SessionInternalMetadataChangedListener | null,
): void {
  getSessionStateHost().internalMetadataListener = cb
}

/** Official `Aio.notifyInternalMetadataChanged`. */
export function notifyInternalMetadataChanged(
  metadata: Record<string, unknown>,
): void {
  getSessionStateHost().internalMetadataListener?.(metadata)
}

/** Official 2.1.335 (#50): read current session state. */
export function getCurrentSessionState(): SessionState {
  return getSessionStateHost().currentState
}

/**
 * Official 2.1.335 (#50): clear pending_action metadata when an MCP URL
 * elicitation completes or is cancelled by Stop.
 */
export function clearHeldRequiresActionIfMatching(
  elicitationIdOrRequestId?: string,
): void {
  const hostState = getSessionStateHost()
  const pending = hostState.currentMetadata.pending_action
  if (!pending) return
  if (
    elicitationIdOrRequestId === undefined ||
    pending.request_id === elicitationIdOrRequestId ||
    pending.tool_use_id === elicitationIdOrRequestId ||
    pending.tool_name.includes('elicitation')
  ) {
    hostState.hasPendingAction = false
    hostState.currentMetadata = {
      ...hostState.currentMetadata,
      pending_action: null,
    }
    hostState.metadataListener?.({ pending_action: null })
  }
}

/**
 * Official 2.1.335 (#53, `chunk-84g9fb67.js@427106` `cY`):
 * Parse persisted `internal.view_mode` from restored worker metadata.
 */
export function parseRestoredViewMode(
  restored:
    | RestoredWorkerState
    | { internal?: Record<string, unknown> | null }
    | null
    | undefined,
): SessionViewMode | undefined {
  const raw = restored?.internal?.view_mode
  return raw === 'focus' || raw === 'default' ? raw : undefined
}

export function getSessionViewMode(): SessionViewMode {
  return getEffectiveViewMode()
}

export function setSessionViewMode(
  mode: SessionViewMode,
  options?: { forceNotify?: boolean },
): void {
  const hostState = getSessionStateHost()
  const prevEffective = getEffectiveViewMode()
  applySessionViewMode(mode)
  const nextEffective = getEffectiveViewMode()
  const changed =
    options?.forceNotify === true ||
    hostState.viewMode !== mode ||
    prevEffective !== nextEffective
  hostState.viewMode = nextEffective
  if (!changed) return
  for (const listener of [...hostState.viewModeListeners]) {
    try {
      listener(nextEffective)
    } catch {
      // ignore listener errors
    }
  }
}

export function onSessionViewModeChanged(
  listener: (mode: SessionViewMode) => void,
): () => void {
  const listeners = getSessionStateHost().viewModeListeners
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * Official 2.1.335 (#53, `chunk-84g9fb67.js@427106` `oU`):
 * Restores `internal.view_mode` (`'focus' | 'default'`) across cloud/RC wake
 * or restart into `flagSettings.viewMode` / `focusView` and syncs subsequent
 * changes via `notifyInternalMetadataChanged`.
 */
export function restoreAndSyncViewMode(
  restored:
    | RestoredWorkerState
    | { internal?: Record<string, unknown> | null }
    | null
    | undefined,
  sink: {
    notifyInternalMetadataChanged: (meta: Record<string, unknown>) => void
  } = { notifyInternalMetadataChanged },
): () => void {
  if (restored === null || restored === undefined) {
    return () => {}
  }
  let lastSynced = parseRestoredViewMode(restored)
  if (lastSynced !== undefined) {
    setSessionViewMode(lastSynced)
  }
  return onSessionViewModeChanged(() => {
    const nextMode = getEffectiveViewMode()
    if (nextMode !== lastSynced) {
      lastSynced = nextMode
      sink.notifyInternalMetadataChanged({ view_mode: nextMode })
    }
  })
}

export function resetSessionStateForTests(): void {
  const hostState = getSessionStateHost()
  hostState.stateListener = null
  hostState.metadataListener = null
  hostState.permissionModeListener = null
  hostState.waitingOnUserListener = null
  hostState.internalMetadataListener = null
  hostState.goalReportedListeners.clear()
  hostState.heldRequiresActionProvider = null
  hostState.workerPermissionModeRecordEnabled = false
  hostState.hasPendingAction = false
  hostState.hasTerminalGoalSnapshot = false
  hostState.isTurnKeptOpen = false
  hostState.wipeOwedAfterCompact = false
  hostState.currentState = 'idle'
  hostState.currentAutomationState = null
  hostState.viewMode = 'default'
  hostState.viewModeListeners.clear()
  applySessionViewMode(null)
  hostState.currentMetadata = {}
  hostState.viewMode = 'default'
  hostState.viewModeListeners.clear()
  hostState.userDecisionsPending = 0
  hostState.userDecisionPendingListeners.clear()
  hostState.criticalPathWaitKeys.clear()
  hostState.nestedChainIdleTracker.reset()
}

/**
 * Official 2.1.335 (#50, `chunk-ah2r6fe3.js`):
 * Turn-end pending hold state machine for Remote Control sessions.
 * Tracks when a pending MCP form / user dialog / tool permission holds the
 * session in `requires_action` after turn end, and transitions back to `idle`
 * (or updates `pending_actions`) when resolved or cancelled by Stop / URL elicitation accept.
 */
import type {
  RequiresActionDetails,
  SessionState,
} from '../utils/sessionState.js'

export type PendingControlRequestEntry = {
  request: {
    request: {
      subtype?: string
      tool_name?: string
      tool_use_id?: string
    }
  }
  details?: RequiresActionDetails
}

export type TurnEndPendingHoldState = {
  holding: boolean
  reported?: {
    details: RequiresActionDetails | null
    open: number
  }
}

export type TurnEndPendingMetadataReporter = {
  reportMetadata: (meta: {
    pending_action: RequiresActionDetails
    pending_actions: RequiresActionDetails[]
  }) => void
  buildPendingActionsPlural: (
    primary: RequiresActionDetails,
    others: RequiresActionDetails[],
  ) => RequiresActionDetails[]
}

/**
 * Official 2.1.337 (`chunk-sq8fp65e.js` `$ne`):
 * Script / form prompt tool_use_ids use `repl_` or `toolu_cc_` prefixes.
 * Ordinary tool permission prompts (`toolu_01...`) are NOT script/form prompts.
 */
export function isScriptOrFormToolUseId(toolUseId: string): boolean {
  return toolUseId.startsWith('repl_') || toolUseId.startsWith('toolu_cc_')
}

export function isHoldableControlRequest(
  req: PendingControlRequestEntry['request'],
  isScriptOrFormPrompt: (
    toolUseId: string,
  ) => boolean = isScriptOrFormToolUseId,
): boolean {
  const inner = req.request
  if (
    inner.subtype !== 'can_use_tool' &&
    inner.subtype !== 'request_user_dialog'
  ) {
    return false
  }
  if (typeof inner.tool_use_id !== 'string') return false
  return isScriptOrFormPrompt(inner.tool_use_id)
}

/**
 * Official 2.1.336 (#151): skip redundant `idle` / result writes during
 * `host_exit` teardown when the RC session is already idle with no pending
 * prompts so claude.ai does not bump `updated_at` and move idle sessions to
 * the top of session lists.
 */
export function shouldSkipIdleTouchOnHostExit(params: {
  reason: string | undefined
  currentState: SessionState
  globalSessionState: SessionState
  hasPendingHold: boolean
}): boolean {
  return (
    params.reason === 'host_exit' &&
    params.currentState === 'idle' &&
    params.globalSessionState === 'idle' &&
    !params.hasPendingHold
  )
}

export function createTurnEndPendingHoldState(): TurnEndPendingHoldState {
  return { holding: false }
}

export function noteStateReported(
  state: TurnEndPendingHoldState,
  pendingRequests: ReadonlyMap<string, PendingControlRequestEntry>,
  reportedState: SessionState,
  details?: RequiresActionDetails,
): void {
  if (reportedState === 'requires_action') {
    state.reported = {
      details: details ?? null,
      open: pendingRequests.size,
    }
  } else {
    state.reported = undefined
    if (reportedState === 'idle') {
      state.holding = false
    }
  }
}

export function keepsTurnEnded(
  state: TurnEndPendingHoldState,
  request: PendingControlRequestEntry['request'],
  isScriptOrFormPrompt?: (toolUseId: string) => boolean,
): boolean {
  if (!isHoldableControlRequest(request, isScriptOrFormPrompt)) {
    return false
  }
  state.holding = true
  return true
}

export function noteScriptPromptsShown(
  state: TurnEndPendingHoldState,
  pendingRequests: ReadonlyMap<string, PendingControlRequestEntry>,
  isScriptOrFormPrompt?: (toolUseId: string) => boolean,
): void {
  for (const entry of pendingRequests.values()) {
    if (isHoldableControlRequest(entry.request, isScriptOrFormPrompt)) {
      state.holding = true
      return
    }
  }
}

function findLatestActiveHoldable(
  pendingRequests: ReadonlyMap<string, PendingControlRequestEntry>,
  isActive: (requestId: string) => boolean,
  isScriptOrFormPrompt?: (toolUseId: string) => boolean,
): PendingControlRequestEntry | undefined {
  let latest: PendingControlRequestEntry | undefined
  for (const [requestId, entry] of pendingRequests) {
    if (
      isActive(requestId) &&
      isHoldableControlRequest(entry.request, isScriptOrFormPrompt)
    ) {
      latest = entry
    }
  }
  return latest
}

/**
 * Official `O` (`holdAtTurnEnd`): when a turn ends while a holdable MCP form /
 * prompt is still open, holds the session in `requires_action` and reports its
 * details instead of prematurely transitioning to `idle`.
 */
export function holdAtTurnEnd(
  state: TurnEndPendingHoldState,
  pendingRequests: ReadonlyMap<string, PendingControlRequestEntry>,
  isActive: (requestId: string) => boolean,
  currentState: SessionState,
  reportState: (
    nextState: SessionState,
    details?: RequiresActionDetails,
  ) => void,
  isScriptOrFormPrompt?: (toolUseId: string) => boolean,
): boolean {
  const latest = findLatestActiveHoldable(
    pendingRequests,
    isActive,
    isScriptOrFormPrompt,
  )
  if (latest === undefined) return false
  state.holding = true
  if (
    currentState !== 'requires_action' ||
    state.reported?.details !== (latest.details ?? null)
  ) {
    reportState('requires_action', latest.details)
  }
  return true
}

/**
 * Official `_` (`reportAfterTurnEnded`): called when a pending prompt/form is
 * answered, cancelled (Stop), or a URL elicitation completes after turn end.
 * If no active holdable prompts remain, transitions session state back to `idle`.
 */
export function reportAfterTurnEnded(
  state: TurnEndPendingHoldState,
  pendingRequests: ReadonlyMap<string, PendingControlRequestEntry>,
  isActive: (requestId: string) => boolean,
  currentState: SessionState,
  reportState: (
    nextState: SessionState,
    details?: RequiresActionDetails,
  ) => void,
  options: {
    metadata?: TurnEndPendingMetadataReporter
    isScriptOrFormPrompt?: (toolUseId: string) => boolean
  } = {},
): void {
  if (!state.holding) return
  const latest = findLatestActiveHoldable(
    pendingRequests,
    isActive,
    options.isScriptOrFormPrompt,
  )
  if (latest === undefined) {
    state.holding = false
    state.reported = undefined
    reportState('idle')
    return
  }
  const reported = state.reported
  if (
    currentState !== 'requires_action' ||
    reported?.details !== (latest.details ?? null)
  ) {
    reportState('requires_action', latest.details)
  } else if (
    options.metadata !== undefined &&
    latest.details !== undefined &&
    reported !== undefined &&
    pendingRequests.size < reported.open
  ) {
    const primary = latest.details
    const others = [...pendingRequests.values()]
      .flatMap(entry => (entry.details ? [entry.details] : []))
      .reverse()
      .filter(d => d !== primary)
    options.metadata.reportMetadata({
      pending_action: primary,
      pending_actions: options.metadata.buildPendingActionsPlural(
        primary,
        others,
      ),
    })
    state.reported = {
      details: reported.details,
      open: pendingRequests.size,
    }
  }
}

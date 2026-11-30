import type { PermissionMode } from './PermissionMode.js'
import { RootSessionSlot } from '../sessionHost.js'
import { getBootstrapSession } from '../sessionRoot.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import type {
  PermissionDenyDecision,
  PermissionDecision,
} from './PermissionResult.js'
import { detachedToolCallWasLetGo } from '../detachedToolCallStore.js'
import { REJECT_MESSAGE } from '../messages.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import type { AssistantMessage } from '../../types/message.js'
import {
  isMidTurnFoldSuspended,
  getCommandsByMaxPriority,
} from '../messageQueueManager.js'
import { logError } from '../log.js'
import {
  type DenialTrackingState,
  recordSuccess,
  shouldFallbackToPrompting,
  DENIAL_LIMITS,
} from './denialTracking.js'
import { shouldHoldConsecutiveDenials } from './nhoGates.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../../services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from '../../services/analytics/metadata.js'
import { AbortError } from '../errors.js'
import { logForDebugging } from '../debug.js'
import {
  getEffectiveToolPermissionContext,
  avoidsPromptsByNature,
} from './ruleMatching.js'

/** densable Qet — transcript overflow manual-approval reason (Xr stays false). */
export const TRANSCRIPT_TOO_LONG_REASON =
  'Auto mode classifier transcript exceeded context window — falling back to manual approval (try /compact to reduce conversation size)'

export const TRANSCRIPT_TOO_LONG_COMPACT_REASON =
  'Auto mode classifier transcript exceeded context window; will try to compact the conversation before the next request'

type ClassifierOverflowCompactEntry = {
  canCompact: boolean
  spentEpoch?: string
  pending?: {
    epoch: string
    mode: PermissionMode
    toolName: string
    deniedToolNames: string[]
  }
}

// Official 2.1.331 [$e-095]: per-root-session classifier overflow compact tracker.
const classifierOverflowCompactBySession = new RootSessionSlot(
  () => new Map<string, ClassifierOverflowCompactEntry>(),
)

function getClassifierOverflowCompactByAgent(): Map<
  string,
  ClassifierOverflowCompactEntry
> {
  return classifierOverflowCompactBySession.of(getBootstrapSession())
}

export function consumeClassifierOverflowCompact(
  agentId: string | undefined,
  messages: readonly { uuid?: string }[],
  canCompactNext: boolean,
  currentMode?: PermissionMode,
): {
  pending?: ClassifierOverflowCompactEntry['pending']
  stale?: 'epoch' | 'mode'
} {
  const key = agentId ?? 'main'
  const classifierOverflowCompactByAgent = getClassifierOverflowCompactByAgent()
  const prev = classifierOverflowCompactByAgent.get(key)
  classifierOverflowCompactByAgent.set(key, {
    canCompact: canCompactNext,
    spentEpoch: prev?.spentEpoch,
  })
  const pending = prev?.pending
  if (pending === undefined) return {}
  if (pending.epoch !== messages[0]?.uuid) {
    return { pending, stale: 'epoch' }
  }
  if (currentMode !== undefined && pending.mode !== currentMode) {
    return { pending, stale: 'mode' }
  }
  return { pending }
}

/**
 * Official 325 `Fhn` — marks the classifier overflow compact epoch as spent
 * once compaction completes (or fails non-aborted), leaving `pending` cleared.
 */
export function markClassifierOverflowCompactSpent(
  agentId: string | undefined,
  epoch: string,
): void {
  const key = agentId ?? 'main'
  const classifierOverflowCompactByAgent = getClassifierOverflowCompactByAgent()
  const prev = classifierOverflowCompactByAgent.get(key)
  classifierOverflowCompactByAgent.set(key, {
    canCompact: prev?.canCompact ?? false,
    ...prev,
    pending: undefined,
    spentEpoch: epoch,
  })
}

export function requestClassifierOverflowCompact(
  agentId: string | undefined,
  messages: readonly { uuid?: string }[],
  opts: { toolName: string; denied: boolean; mode: PermissionMode },
): 'requested' | 'joined' | undefined {
  if (
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_merry_popcorn', true) !== true
  ) {
    return undefined
  }
  const epoch = messages[0]?.uuid
  if (epoch === undefined) return undefined
  const key = agentId ?? 'main'
  const classifierOverflowCompactByAgent = getClassifierOverflowCompactByAgent()
  const entry = classifierOverflowCompactByAgent.get(key)
  if (entry?.canCompact !== true || entry.spentEpoch === epoch) {
    return undefined
  }
  const existing = entry.pending?.epoch === epoch ? entry.pending : undefined
  const base = existing ?? {
    epoch,
    mode: opts.mode,
    toolName: opts.toolName,
    deniedToolNames: [],
  }
  classifierOverflowCompactByAgent.set(key, {
    ...entry,
    pending: opts.denied
      ? { ...base, deniedToolNames: [...base.deniedToolNames, opts.toolName] }
      : base,
  })
  return existing ? 'joined' : 'requested'
}

/** densable UPt.wasLetGo — send-now took the call; later Allow must refuse. */
export function detachedLetGoPermissionDeny(
  toolUseID: string,
): PermissionDenyDecision | null {
  if (!detachedToolCallWasLetGo(toolUseID)) return null
  return {
    behavior: 'deny',
    message: REJECT_MESSAGE,
    decisionReason: {
      type: 'other',
      reason: 'detached tool call was let go',
    },
  }
}

export const HELD_FOR_QUEUED_MESSAGE_TOOL_RESULT =
  '[Tool call not run: a message from the user arrived first, so the user was not asked about this call. The call had no effects.]'

export const HELD_FOR_QUEUED_MESSAGE_DECISION_REASON = {
  type: 'other' as const,
  reason: 'tool permission request held back for a queued message',
}

class HeldAskResponseState {
  responseOf = new WeakMap<object, string>()
}

const fallbackHeldAskResponseMap = new WeakMap<object, string>()

/**
 * Official 325 `cn()` / `askIsHeldForQueuedMessage` (#861) — when a user
 * message is already queued in the same turn, hold back the permission prompt
 * and report a non-rejection tool result instead of user-rejected.
 */
export function askIsHeldForQueuedMessage(
  {
    tool,
    toolUseContext,
    forceDecision,
  }: {
    tool: Tool
    toolUseContext: ToolUseContext
    forceDecision?: PermissionDecision
  },
  toolUseID: string,
  assistantMessage: AssistantMessage,
): boolean {
  try {
    if (
      toolUseContext.agentId !== undefined ||
      (assistantMessage as { isVirtual?: boolean }).isVirtual === true ||
      forceDecision !== undefined ||
      !Array.isArray(assistantMessage.message.content) ||
      !assistantMessage.message.content.some(
        (b: { type?: string; id?: string }) =>
          b.type === 'tool_use' && b.id === toolUseID,
      ) ||
      tool.requiresUserInteraction?.() === true ||
      isMidTurnFoldSuspended()
    ) {
      return false
    }
    const msgId = assistantMessage.message.id ?? ''
    const responseOf =
      toolUseContext.toolState?.get(HeldAskResponseState).responseOf ??
      fallbackHeldAskResponseMap
    const ready: object[] = []
    for (const cmd of getCommandsByMaxPriority('next')) {
      const c = cmd as unknown as Record<string, unknown>
      if (c.drainOnly === true || c.screeningPending === true) break
      if (
        typeof c.value === 'string' &&
        c.mode === 'prompt' &&
        (c.bearsNoUntypedMark === true || c.typedByPerson === true) &&
        (responseOf.get(cmd) ?? msgId) === msgId
      ) {
        ready.push(cmd)
      }
    }
    if (
      ready.length === 0 ||
      !getFeatureValue_CACHED_MAY_BE_STALE('tengu_wild_forest', false)
    ) {
      return false
    }
    for (const cmd of ready) {
      responseOf.set(cmd, msgId)
    }
    return true
  } catch {
    logError(
      new Error(
        "askIsHeldForQueuedMessage: the check threw, so this ask was not held back for a queued message. The error text is left out because it may hold a person's words or tool input.",
      ),
    )
    return false
  }
}

const MAX_RECORDED_PIPELINE_RESULTS = 256

// Official 2.1.331 [$e-095]: per-root-session permission pipeline result cache.
const permissionPipelineResultsBySession = new RootSessionSlot(
  () => new Map<string, PermissionDecision>(),
)

function getPermissionPipelineResultsByToolUseId(): Map<
  string,
  PermissionDecision
> {
  return permissionPipelineResultsBySession.of(getBootstrapSession())
}

/**
 * Record the post-pipeline `hasPermissionsToUseTool` result for a tool use so
 * `toolExecution.ts` can surface the real pipeline outcome (e.g. `ask` with
 * `personOnly: true` vs a rule/mode/classifier `allow`) to `tool.call`
 * (official 2.1.328 `permissionPhase.pipeline.result`).
 */
export function recordPermissionPipelineResult(
  toolUseID: string | undefined,
  decision: PermissionDecision,
): void {
  if (!toolUseID) return
  const permissionPipelineResultsByToolUseId =
    getPermissionPipelineResultsByToolUseId()
  permissionPipelineResultsByToolUseId.set(toolUseID, decision)
  if (
    permissionPipelineResultsByToolUseId.size > MAX_RECORDED_PIPELINE_RESULTS
  ) {
    const oldest = permissionPipelineResultsByToolUseId.keys().next().value
    if (oldest !== undefined) {
      permissionPipelineResultsByToolUseId.delete(oldest)
    }
  }
}

export function consumePermissionPipelineResult(
  toolUseID: string | undefined,
): PermissionDecision | undefined {
  if (!toolUseID) return undefined
  const permissionPipelineResultsByToolUseId =
    getPermissionPipelineResultsByToolUseId()
  const result = permissionPipelineResultsByToolUseId.get(toolUseID)
  permissionPipelineResultsByToolUseId.delete(toolUseID)
  return result
}

/**
 * Persist denial tracking state. For async subagents with localDenialTracking,
 * mutate the local state in place (since setAppState is a no-op). Otherwise,
 * write to appState as usual.
 */
/** densable NHo `if(!k0(requestDialog)) bM` on acceptEdits / allowlist. */
export function persistDenialStateUnlessHeld(
  context: ToolUseContext,
  denialState: DenialTrackingState,
): void {
  if (shouldHoldConsecutiveDenials(context)) return
  persistDenialState(context, recordSuccess(denialState))
}

export function persistDenialState(
  context: ToolUseContext,
  newState: DenialTrackingState,
): void {
  if (context.localDenialTracking) {
    Object.assign(context.localDenialTracking, newState)
  } else {
    context.setAppState(prev => {
      // recordSuccess returns the same reference when state is
      // unchanged. Returning prev here lets store.setState's Object.is check
      // skip the listener loop entirely.
      if (prev.denialTracking === newState) return prev
      return { ...prev, denialTracking: newState }
    })
  }
}

/**
 * Check if a denial limit was exceeded and return an 'ask' result
 * so the user can review. Returns null if no limit was hit.
 */
export function handleDenialLimitExceeded(
  denialState: DenialTrackingState,
  appState: {
    toolPermissionContext: { shouldAvoidPermissionPrompts?: boolean }
  },
  classifierReason: string,
  assistantMessage: AssistantMessage,
  tool: Tool,
  result: PermissionDecision,
  context: ToolUseContext,
): PermissionDecision | null {
  if (!shouldFallbackToPrompting(denialState)) {
    return null
  }

  const hitTotalLimit = denialState.totalDenials >= DENIAL_LIMITS.maxTotal
  const effectivePermCtx = getEffectiveToolPermissionContext(context)
  const isHeadless =
    appState.toolPermissionContext.shouldAvoidPermissionPrompts ||
    effectivePermCtx.shouldAvoidPermissionPrompts
  // Capture counts before persistDenialState, which may mutate denialState
  // in-place via Object.assign for subagents with localDenialTracking.
  const totalCount = denialState.totalDenials
  const consecutiveCount = denialState.consecutiveDenials
  const warning = hitTotalLimit
    ? `${totalCount} actions were blocked this session. Please review the transcript before continuing.`
    : `${consecutiveCount} consecutive actions were blocked. Please review the transcript before continuing.`

  logEvent('tengu_auto_mode_denial_limit_exceeded', {
    limit: (hitTotalLimit
      ? 'total'
      : 'consecutive') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    mode: (isHeadless
      ? 'headless'
      : 'cli') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    messageID: assistantMessage.message
      .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    consecutiveDenials: consecutiveCount,
    totalDenials: totalCount,
    toolName: sanitizeToolNameForAnalytics(tool.name),
  })

  if (avoidsPromptsByNature(effectivePermCtx)) {
    throw new AbortError(
      'Agent aborted: too many classifier denials in headless mode',
    )
  }

  logForDebugging(
    `Classifier denial limit exceeded, falling back to prompting: ${warning}`,
    { level: 'warn' },
  )

  if (hitTotalLimit) {
    persistDenialState(context, {
      ...denialState,
      totalDenials: 0,
      consecutiveDenials: 0,
    })
  }

  // Preserve the original classifier value (e.g. 'dangerous-agent-action')
  // so downstream analytics in interactiveHandler can log the correct
  // user override event.
  const originalClassifier =
    result.decisionReason?.type === 'classifier'
      ? result.decisionReason.classifier
      : 'auto-mode'

  return {
    ...result,
    decisionReason: {
      type: 'classifier',
      classifier: originalClassifier,
      reason: `${warning}\n\nLatest blocked action: ${classifierReason}`,
    },
  }
}

import type { ToolUseBlock } from '@anthropic-ai/sdk/resources/index.mjs'
import type { QuerySource } from '../constants/querySource.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { resolveCryptanalysisSafeguardFallback } from '../services/api/errors.js'
import type { ToolUseContext } from '../Tool.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  StreamEvent,
  UserMessage,
} from '../types/message.js'
import type { AutonomyTurnOutcome } from '../utils/autonomyQueueLifecycle.js'
import { logForDebugging } from '../utils/debug.js'
import { errorMessage } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import { createUserMessage } from '../utils/messages.js'
import type { Continue, Terminal } from './transitions.js'

/** densable Acn / ip — tool_calls payload from the resolved batch. */
export function collectPostToolBatchCalls(
  toolUseBlocks: ToolUseBlock[],
  toolResults: Array<UserMessage | AttachmentMessage>,
): Array<{
  tool_name: string
  tool_input: unknown
  tool_use_id: string
  tool_response?: unknown
}> {
  const responses = new Map<string, unknown>()
  for (const result of toolResults) {
    if (result.type === 'user' && Array.isArray(result.message.content)) {
      for (const block of result.message.content) {
        if (block.type === 'tool_result') {
          responses.set(block.tool_use_id, block.content)
        }
      }
    }
  }
  return toolUseBlocks.map(block => ({
    tool_name: block.name,
    tool_input: block.input,
    tool_use_id: block.id,
    tool_response: responses.get(block.id),
  }))
}

export function* yieldMissingToolResultBlocks(
  assistantMessages: AssistantMessage[],
  errorMessage: string,
  answeredToolUseIds?: ReadonlySet<string>,
) {
  for (const assistantMessage of assistantMessages) {
    // Extract all tool use blocks from this assistant message
    const toolUseBlocks = (
      Array.isArray(assistantMessage.message?.content)
        ? assistantMessage.message.content
        : []
    ).filter(
      (content: { type: string }) => content.type === 'tool_use',
    ) as ToolUseBlock[]

    // Emit an interruption message for each tool use not already answered
    for (const toolUse of toolUseBlocks) {
      if (answeredToolUseIds?.has(toolUse.id)) {
        continue
      }
      yield createUserMessage({
        content: [
          {
            type: 'tool_result',
            content: errorMessage,
            is_error: true,
            tool_use_id: toolUse.id,
          },
        ],
        toolUseResult: errorMessage,
        sourceToolAssistantUUID: assistantMessage.uuid,
      })
    }
  }
}

export const MAX_OUTPUT_TOKENS_RECOVERY_LIMIT = 3

/** Main-thread max_output_tokens_recovery nudge copy. */
export const MAIN_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT =
  `Output token limit hit. Resume directly — no apology, no recap of what you were doing. ` +
  `Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.`

/**
 * Official 2.1.325 #2342 (`cmo`): subagent max_output_tokens_recovery asks for
 * the WHOLE answer again, more briefly, because the caller only receives the
 * final message rather than concatenated pieces.
 */
export const SUBAGENT_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT =
  `Output token limit hit. Your caller does not receive an answer in pieces. ` +
  `If you were giving your final answer, give the whole answer again, more briefly — no apology, no mention of the cut-off. ` +
  `Otherwise continue the work in smaller pieces.`

/**
 * Official 2.1.327 #480 (`Yus`): when a subagent hits the output token limit a
 * second time, tighten to half the length (keeping exact text untouched) and
 * instruct it to say up front in the first line if the answer is partial.
 */
export const SUBAGENT_MAX_OUTPUT_TOKENS_SECOND_RECOVERY_PROMPT =
  `Output token limit hit again. Your caller does not receive an answer in pieces. ` +
  `If you were giving your final answer, give the whole answer in at most half the length of your last attempt: ` +
  `keep every item and cut the detail. Do not shorten text that must stay exact, such as code, data or translations. ` +
  `If it cannot be made that short, say so in your first line, then give what fits. ` +
  `If you were not giving your final answer, continue the work in smaller pieces.`

/**
 * Official 2.1.332 #12 (`qmo`, `chunk-s9erqytd.js`): when a compaction summary
 * keeps running past the output token limit (3 cut-off replies in a row), the
 * final retry asks for a shorter summary in one `<summary>` block of at most
 * ~2,000 words without an `<analysis>` block.
 */
export const COMPACT_MAX_OUTPUT_TOKENS_RESTATE_SUMMARY_PROMPT =
  `Output token limit hit again, so this summary is too long to finish. ` +
  `Give the whole summary again from the start in one <summary> block of at most about 2,000 words. ` +
  `Think only briefly and leave out the <analysis> block. ` +
  `Keep every section, above all the user's requests and who each came from, pending tasks, current work and next step. ` +
  `Keep security-relevant instructions and limits verbatim, and what any additional instructions ask to keep. ` +
  `Cut other code, quotes and detail.`

/**
 * Official 2.1.332 #12 (`ab`, `chunk-g6e9k9g0.js`): count consecutive trailing
 * resume-nudge cycles (`MAIN_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT`) where each
 * nudge was followed by non-empty assistant text. Used to detect 3 cut-off
 * summary replies (`ab(messages) === attempt - 1` when `attempt === 3`).
 */
export function countConsecutiveOutputLimitResumeNudges(
  messages: readonly Message[],
): number {
  let count = 0
  let sawTextAfterNudge = true
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue
    if (
      msg.type === 'user' &&
      msg.message?.content === MAIN_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT
    ) {
      if (!sawTextAfterNudge) return count
      count++
      sawTextAfterNudge = false
    } else if (msg.type !== 'assistant') {
      break
    } else if (
      !sawTextAfterNudge &&
      !msg.isApiErrorMessage &&
      Array.isArray(msg.message?.content) &&
      msg.message.content.some(
        block =>
          block.type === 'text' &&
          typeof block.text === 'string' &&
          block.text.trim() !== '',
      )
    ) {
      sawTextAfterNudge = true
    }
  }
  return sawTextAfterNudge ? count : count - 1
}

export function getMaxOutputTokensRecoveryPrompt(
  isSubagent: boolean,
  attempt = 1,
): string {
  if (!isSubagent) {
    return MAIN_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT
  }
  return attempt >= 2
    ? SUBAGENT_MAX_OUTPUT_TOKENS_SECOND_RECOVERY_PROMPT
    : SUBAGENT_MAX_OUTPUT_TOKENS_RECOVERY_PROMPT
}

/**
 * densable fl(e, o) — emit spinner recovering bag when the loop continues
 * for max_output_tokens_recovery. Gold skips when o (agentId) is set.
 */
export function announceOutputLimitRecovery(
  transition: Continue | undefined,
  toolUseContext: ToolUseContext,
): void {
  try {
    if (toolUseContext.agentId !== undefined) return
    if (transition?.reason !== 'max_output_tokens_recovery') return
    // densable u(r,o): setMode("requesting", recovery) atomically.
    toolUseContext.setStreamMode?.('requesting')
    toolUseContext.setOutputLimitRecovery?.({
      attempt: transition.attempt,
      limit: MAX_OUTPUT_TOKENS_RECOVERY_LIMIT,
    })
  } catch (err) {
    logError(err)
  }
}

/** densable `Blt` — inserted meta user text on the first malformed tool_use. */
export const MALFORMED_TOOL_USE_RETRY_PROMPT =
  'The previous response failed to produce a valid tool call. Please retry the tool call now.'

/** Second failure. densable does not insert the neighbor `bin` prompt here. */
export const MALFORMED_TOOL_USE_EXHAUSTED_TEXT =
  "The model's tool call could not be parsed (retry also failed)."

/** densable `jlt` @184252339 — thinking-only visible-output nudge. */
export const THINKING_ONLY_RETRY_PROMPT =
  '[Your previous response had no visible output. Please continue and produce a user-visible response.]'

/** densable `bjn` @186859505. */
export const LEAKED_INVOKE_RE = /<antml:invoke\b/

export type MalformedToolUseRetryAction =
  | { action: 'retry'; prompt: typeof MALFORMED_TOOL_USE_RETRY_PROMPT }
  | { action: 'exhausted'; text: typeof MALFORMED_TOOL_USE_EXHAUSTED_TEXT }
  | { action: 'continue' }

/**
 * densable `CAt` @186859544.
 * `e.flatMap((r)=>r.message.content).findLast((r)=>r.type==="text")?.text??""`
 */
export function assistantTextHasLeakedInvoke(
  messages: readonly AssistantMessage[],
): boolean {
  const lastText =
    messages
      .flatMap(
        r =>
          r.message.content as unknown as {
            type: string
            text?: string
          }[],
      )
      .findLast(r => r.type === 'text')?.text ?? ''
  return LEAKED_INVOKE_RE.test(lastText)
}

export const MAX_MALFORMED_TOOL_USE_RETRIES = 2

/**
 * densable query loop: stop_reason tool_use, zero parsed tool uses, not an
 * API error. Retries up to MAX_MALFORMED_TOOL_USE_RETRIES (2) times before exhausted.
 */
export function malformedToolUseRetryAction(input: {
  stopReason: string | null | undefined
  parsedToolUseCount: number
  isApiErrorMessage: boolean
  previousReason: string | undefined
  retryCount?: number
}): MalformedToolUseRetryAction {
  if (
    input.stopReason !== 'tool_use' ||
    input.parsedToolUseCount !== 0 ||
    input.isApiErrorMessage
  ) {
    return { action: 'continue' }
  }
  if (input.retryCount !== undefined) {
    if (input.retryCount < MAX_MALFORMED_TOOL_USE_RETRIES) {
      return { action: 'retry', prompt: MALFORMED_TOOL_USE_RETRY_PROMPT }
    }
    return { action: 'exhausted', text: MALFORMED_TOOL_USE_EXHAUSTED_TEXT }
  }
  if (input.previousReason !== 'malformed_tool_use_retry') {
    return { action: 'retry', prompt: MALFORMED_TOOL_USE_RETRY_PROMPT }
  }
  return { action: 'exhausted', text: MALFORMED_TOOL_USE_EXHAUSTED_TEXT }
}

/**
 * Official 2.1.325 (#1374): tracks retracted wire UUIDs across malformed
 * `tool_use` retries so both the synthetic retry message (`retractedWireUuids`
 * -> `retracted_message_uuids`) and any subsequent assistant message
 * (`supersedes`) can name them.
 */
export class RetractedWireUuidTracker {
  private uuids: string[] = []

  add(messages: readonly { uuid: string }[]): string[] {
    const added: string[] = []
    for (const msg of messages) {
      if (!this.uuids.includes(msg.uuid)) {
        this.uuids.push(msg.uuid)
      }
      added.push(msg.uuid)
    }
    return added
  }

  getAll(): readonly string[] {
    return this.uuids
  }

  consumeForSupersedes(): string[] | undefined {
    if (this.uuids.length === 0) return undefined
    const out = [...this.uuids]
    this.uuids = []
    return out
  }
}

export function buildRetractedWireFields(msg: {
  retractedWireUuids?: readonly string[]
}): { retracted_message_uuids?: string[] } {
  if (msg.retractedWireUuids && msg.retractedWireUuids.length > 0) {
    return { retracted_message_uuids: [...msg.retractedWireUuids] }
  }
  return {}
}

/**
 * densable ap / GJn.
 * truncatedAfterOutput && (subagent || (main && noninteractive)) && GB.
 */
export function querySourceFamilyOf(
  querySource: QuerySource,
): string | undefined {
  try {
    const { getQuerySourceFamily } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/observerAgents.js') as typeof import('../utils/observerAgents.js')
    return getQuerySourceFamily(querySource)
  } catch {
    return undefined
  }
}

export function isTruncatedAfterOutputRecovery(
  msg: Message | StreamEvent | undefined,
  toolUseContext: ToolUseContext,
  querySource: QuerySource,
): msg is AssistantMessage {
  if (!msg || msg.type !== 'assistant') return false
  const assistant = msg as AssistantMessage
  if (assistant.isApiErrorMessage !== true) return false
  if (assistant.truncatedAfterOutput !== true) return false
  if (
    getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_truncated_response_recovery',
      true,
    ) !== true
  ) {
    return false
  }
  const family = querySourceFamilyOf(querySource)
  if (family === 'subagent') return true
  return (
    family === 'main' && toolUseContext.options.isNonInteractiveSession === true
  )
}

/** densable gwt — main / non-subagent truncated recovery. */
const TRUNCATED_RECOVERY_RESUME =
  `Your response above was cut off mid-stream. Resume directly from where it stops — no apology, no recap. ` +
  `If none of it survived, answer the request from the start.`

/** densable hwt — subagent truncated recovery. */
const TRUNCATED_RECOVERY_REWRITE =
  `Your response above was cut off mid-stream and only your next message is delivered. ` +
  `Write the complete response again from the start — no apology, no mention of the cut-off.`

export function truncatedRecoveryCopy(querySource: QuerySource): string {
  return querySourceFamilyOf(querySource) === 'subagent'
    ? TRUNCATED_RECOVERY_REWRITE
    : TRUNCATED_RECOVERY_RESUME
}

/**
 * Is this a max_output_tokens error message? If so, the streaming loop should
 * withhold it from SDK callers until we know whether the recovery loop can
 * continue. Yielding early leaks an intermediate error to SDK callers (e.g.
 * cowork/desktop) that terminate the session on any `error` field — the
 * recovery loop keeps running but nobody is listening.
 *
 * Mirrors reactiveCompact.isWithheldPromptTooLong.
 */
export function isWithheldMaxOutputTokens(
  msg: Message | StreamEvent | undefined,
): msg is AssistantMessage {
  return msg?.type === 'assistant' && msg.apiError === 'max_output_tokens'
}

export function getAutonomyTurnOutcome(params: {
  terminal?: Terminal
  thrownError?: unknown
}): AutonomyTurnOutcome {
  if (params.thrownError !== undefined) {
    return { type: 'failed', error: params.thrownError }
  }

  const terminal = params.terminal
  const reason = terminal?.reason
  switch (reason) {
    case 'completed':
      return { type: 'completed' }
    case undefined:
    case 'aborted_streaming':
    case 'aborted_tools':
      return { type: 'cancelled' }
    case 'model_error':
      return { type: 'failed', error: terminal.error }
    case 'api_error':
      return { type: 'failed', error: terminal.error ?? terminal.errorKind }
    default:
      return {
        type: 'failed',
        message: `query ended without successful completion: ${reason}`,
      }
  }
}

/**
 * densable Aa p7e / bounce — if the subagent is armed for SubagentHandback
 * and has not delivered, inject a meta bounce (capped at yGo=3) instead of
 * ending the turn. Never export minify `p7e`/`yGo`.
 */
function* enforceHandbackSend(
  toolUseContext: ToolUseContext,
): Generator<UserMessage, UserMessage | undefined> {
  const agentId = toolUseContext.agentId
  if (agentId === undefined) return undefined
  try {
    const {
      formatHandbackSendEnforceMessage,
      HANDBACK_SEND_ENFORCE_MAX,
      lookupHandbackReport,
    } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/subagentHandback.js') as typeof import('../utils/subagentHandback.js')
    const { hasHandbackWaitKids, sweepStaleKeepaliveReasons, updateTaskState } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/task/framework.js') as typeof import('../utils/task/framework.js')
    const { isLocalAgentTask } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../tasks/LocalAgentTask/LocalAgentTask.js') as typeof import('../tasks/LocalAgentTask/LocalAgentTask.js')
    const getAppState = toolUseContext.getAppState
    const setAppState =
      toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState
    const { createTaskRegistry } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/taskRegistry.js') as typeof import('../utils/taskRegistry.js')
    const registry =
      toolUseContext.taskRegistry ??
      createTaskRegistry(getAppState, setAppState)
    const task = getAppState().tasks[agentId]
    const delivered = lookupHandbackReport(
      isLocalAgentTask(task) ? task : undefined,
      agentId,
    )
    const bounces =
      isLocalAgentTask(task) && typeof task.handbackBounces === 'number'
        ? task.handbackBounces
        : 0
    // densable Yq — sweep stale keepalive holds before d9e wait-kids.
    sweepStaleKeepaliveReasons(agentId, registry)
    const waitingOnChildren = hasHandbackWaitKids(agentId, registry)
    if (
      delivered !== undefined &&
      delivered.length === 0 &&
      !waitingOnChildren &&
      bounces < HANDBACK_SEND_ENFORCE_MAX
    ) {
      updateTaskState(agentId, setAppState, t => {
        if (!isLocalAgentTask(t)) return t
        return { ...t, handbackBounces: bounces + 1 }
      })
      const bounce = createUserMessage({
        content: formatHandbackSendEnforceMessage(),
        isMeta: true,
      })
      yield bounce
      return bounce
    }
  } catch (err) {
    logForDebugging(
      `Subagent hand-back enforcement failed: ${errorMessage(err)}`,
      {
        level: 'error',
      },
    )
  }
  return undefined
}

/**
 * densable Aa turn-end p7e — bounce on the zero-tool_use completed exit.
 * Gold does not bounce on max_turns / toolRequestedEndTurn / hook_stopped.
 */
export function* maybeHandbackBounce(
  params: { requiresHandback?: boolean },
  querySource: QuerySource,
  toolUseContext: ToolUseContext,
): Generator<UserMessage, UserMessage | undefined> {
  if (!params.requiresHandback || toolUseContext.agentId === undefined) {
    return undefined
  }
  const { getQuerySourceFamily: querySourceFamily } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../utils/observerAgents.js') as typeof import('../utils/observerAgents.js')
  if (querySourceFamily(querySource) === 'auxiliary') return undefined
  return yield* enforceHandbackSend(toolUseContext)
}

/**
 * densable Aa after bounce: Z3n && CDo leftover → skill_inline_command_handoff.
 */
export function maybeSkillInlineCommandHandoffNotRun(
  messages: Message[],
  thisTurnAssistants: Message[],
  querySource: QuerySource,
  agentId: string | undefined,
): void {
  const { getQuerySourceFamily: querySourceFamily } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../utils/observerAgents.js') as typeof import('../utils/observerAgents.js')
  if (querySourceFamily(querySource) === 'auxiliary') return
  const { maybeLogSkillInlineCommandHandoffNotRun } =
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../utils/skills/skillInlineCommandHandoff.js') as typeof import('../utils/skills/skillInlineCommandHandoff.js')
  maybeLogSkillInlineCommandHandoffNotRun(
    messages,
    thisTurnAssistants,
    agentId ?? null,
  )
}

/**
 * v2.1.314 (#1445): SEA Ad(jp(e), "walk_down_opus_lineup") — resolve a
 * refusal-fallback model when ANTHROPIC_DEFAULT_OPUS_MODEL, availableModels,
 * or deniedModels restricts the default fallback target.
 */
export function resolveRefusalFallbackCandidate(input: {
  currentModel: string
  fallbackModel?: string
  apiRefusalCategory?: unknown
}): string | undefined {
  const { currentModel, fallbackModel, apiRefusalCategory } = input
  const isCandidateUsable = (
    candidate: string | undefined,
  ): candidate is string => {
    if (!candidate || candidate === currentModel) return false
    try {
      const { isModelAllowed } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../utils/model/modelAllowlist.js') as typeof import('../utils/model/modelAllowlist.js')
      if (!isModelAllowed(candidate)) return false
    } catch {
      // Allowlist module unavailable in minimal test environments
    }
    try {
      const { isModelDenied } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../utils/model/entitlementOverlay.js') as typeof import('../utils/model/entitlementOverlay.js')
      if (isModelDenied(candidate)) return false
    } catch {
      // Entitlement overlay unavailable in minimal test environments
    }
    return true
  }

  // Official 2.1.345 (#292): On `cryptanalysis` safeguard refusals, auto-switch
  // claude-fable-5-2 -> claude-fable-5-1 and claude-opus-5-5 -> claude-opus-5
  // (preserving `[1m]`).
  if (apiRefusalCategory === 'cryptanalysis') {
    const cryptFallback = resolveCryptanalysisSafeguardFallback(
      currentModel,
      apiRefusalCategory,
    )
    if (cryptFallback && isCandidateUsable(cryptFallback.targetModel)) {
      return cryptFallback.targetModel
    }
  }

  const raw =
    fallbackModel && fallbackModel !== currentModel ? fallbackModel : undefined
  if (raw !== undefined) {
    let target = raw
    try {
      const { applyEntitlementBlindFallbackTarget } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../utils/model/entitlementOverlay.js') as typeof import('../utils/model/entitlementOverlay.js')
      target = applyEntitlementBlindFallbackTarget(raw)
    } catch {
      // ignore
    }
    if (isCandidateUsable(target)) return target
  }

  const candidates: Array<string | undefined> = []
  const envOpus = process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
  if (envOpus) candidates.push(envOpus)
  try {
    const { newestAllowedModelInFamily } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/model/modelAllowlist.js') as typeof import('../utils/model/modelAllowlist.js')
    candidates.push(
      newestAllowedModelInFamily('opus') ?? undefined,
      newestAllowedModelInFamily('sonnet') ?? undefined,
      newestAllowedModelInFamily('haiku') ?? undefined,
    )
  } catch {
    // ignore
  }
  try {
    const { getDefaultOpusModel, getDefaultSonnetModel, getDefaultHaikuModel } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/model/model.js') as typeof import('../utils/model/model.js')
    candidates.push(
      getDefaultOpusModel(),
      getDefaultSonnetModel(),
      getDefaultHaikuModel(),
    )
  } catch {
    // ignore
  }

  for (const cand of candidates) {
    if (isCandidateUsable(cand)) return cand
  }
  return undefined
}

const BRIEF_REPLIED_BLOCKING_ATTACHMENT_TYPES = new Set([
  'queued_command',
  'poll_events',
  'teammate_mailbox',
  'hook_blocking_error',
])

const BRIEF_NOT_DELIVERED_MARKER =
  'NOT delivered to Remote Control (phone/web) viewers'
const BRIEF_IMAGE_LIMIT_MARKER = 'because the server accepts images at most'

function isUserMessageInterruptingBriefReply(msg: Message): boolean {
  // Official `Enn(y)` for user messages: returns true when the message is a
  // real user prompt rather than a tool_result carrier or compact summary.
  const uMsg = msg as UserMessage
  const content = uMsg.message?.content
  const hasToolResultCarrier =
    uMsg.toolUseResult !== undefined ||
    uMsg.sourceToolAssistantUUID !== undefined ||
    (Array.isArray(content) && content.some(b => b.type === 'tool_result'))
  return !hasToolResultCarrier && uMsg.isCompactSummary !== true
}

/**
 * Official 2.1.328 `Pf(e)` (`chunk@305854618.js @212416`, gated by
 * `tengu_jazzy_wren` default true):
 * Inspect the transcript to determine whether the immediately preceding
 * assistant turn already delivered a successful `SendUserMessage` / `Brief`
 * reply with no intervening user prompt, queued command, poll event, teammate
 * mailbox, hook blocking error, non-brief tool call, or failed/undelivered
 * brief result.
 */
export function hasBriefRepliedInTranscript(
  messages: readonly Message[],
  options?: { briefEnabled?: boolean },
): boolean {
  try {
    let briefEnabled = options?.briefEnabled
    if (briefEnabled === undefined) {
      try {
        const { isBriefEnabled } =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('src/tools/BriefTool/BriefTool.js') as typeof import('src/tools/BriefTool/BriefTool.js')
        briefEnabled = isBriefEnabled()
      } catch {
        briefEnabled = false
      }
    }
    if (
      !briefEnabled ||
      !getFeatureValue_CACHED_MAY_BE_STALE('tengu_jazzy_wren', true)
    ) {
      return false
    }
    let lastAssistantIdx = -1
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.type === 'assistant') {
        lastAssistantIdx = i
        break
      }
    }
    if (lastAssistantIdx === -1) return false

    const deliveredToolUseIds = new Set<string>()
    for (const msg of messages.slice(lastAssistantIdx + 1)) {
      if (msg.type === 'attachment') {
        const attType = msg.attachment?.type
        if (
          typeof attType === 'string' &&
          BRIEF_REPLIED_BLOCKING_ATTACHMENT_TYPES.has(attType)
        ) {
          return false
        }
        continue
      }
      if (msg.type !== 'user') continue
      if (isUserMessageInterruptingBriefReply(msg)) return false
      const content = msg.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block.type !== 'tool_result' || block.is_error) continue
        const texts =
          typeof block.content === 'string'
            ? [block.content]
            : (block.content ?? []).map(c => (c.type === 'text' ? c.text : ''))
        if (
          !texts.some(
            t =>
              t.includes(BRIEF_NOT_DELIVERED_MARKER) ||
              t.includes(BRIEF_IMAGE_LIMIT_MARKER),
          )
        ) {
          deliveredToolUseIds.add(block.tool_use_id)
        }
      }
    }

    let hasDeliveredBrief = false
    for (let i = lastAssistantIdx; i >= 0; i--) {
      const msg = messages[i]
      if (!msg || msg.type !== 'assistant') break
      const content = msg.message?.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block.type !== 'tool_use') continue
        if (
          (block.name !== 'SendUserMessage' && block.name !== 'Brief') ||
          !deliveredToolUseIds.has(block.id)
        ) {
          return false
        }
        hasDeliveredBrief = true
      }
    }
    if (hasDeliveredBrief) {
      logForDebugging('query_thinking_only_response: nudge_skipped_brief_reply')
    }
    return hasDeliveredBrief
  } catch (err) {
    logError(err)
    return false
  }
}

const EMPTY_COMPLETION_ALLOWED_TURN_ORIGINS = new Set([
  'human',
  'sdk',
  'auto_continuation',
  'host_synthetic',
  'peer',
])

/**
 * Official 2.1.328 `DS(e)` / `FS(e)` (`chunk@305854618.js @215167`):
 * Determine whether the trailing request turn is a direct user/host turn
 * eligible for empty-completion resend/give-up under `tengu_calm_waffle`.
 */
export function isRequestEligibleForEmptyCompletionResend(
  messages: readonly Message[],
  options?: { gateOverride?: boolean },
): boolean {
  try {
    const enabled =
      options?.gateOverride ??
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_calm_waffle', false)
    if (!enabled) return false
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (!msg) continue
      if (msg.type === 'assistant') return false
      if (msg.type !== 'user') continue
      const content = msg.message?.content
      if (
        Array.isArray(content) &&
        content.some(b => b.type === 'tool_result')
      ) {
        return false
      }
      if ((msg as { turnCompanion?: boolean }).turnCompanion) continue
      if (
        msg.isMeta ||
        msg.isCompactSummary ||
        (msg as { isVirtual?: boolean }).isVirtual
      ) {
        return false
      }
      const origin = (msg as { origin?: { kind?: string } }).origin
      if (origin !== undefined && origin.kind !== 'human') {
        return false
      }
      const turnOrigin = (msg as { turnOrigin?: string }).turnOrigin
      return (
        turnOrigin === undefined ||
        EMPTY_COMPLETION_ALLOWED_TURN_ORIGINS.has(turnOrigin)
      )
    }
    return false
  } catch (err) {
    logError(err)
    return false
  }
}

/**
 * Official 2.1.337 #376 (`chunk-872997pb.js@3328015`):
 * Collect `refusedMessageId` from BOTH `assistant` and `user` entries (plus
 * assistant messages whose `stop_reason === 'refusal'`) so an earlier flagged
 * exchange does not continue blocking every subsequent turn in the session.
 */
export function collectRefusedMessageIds(
  messages: readonly Message[],
): Set<string> {
  const refusedIds = new Set<string>()
  for (const msg of messages) {
    if (msg.type !== 'assistant' && msg.type !== 'user') continue
    const tagged = msg as { refusedMessageId?: unknown }
    if (
      typeof tagged.refusedMessageId === 'string' &&
      tagged.refusedMessageId.length > 0
    ) {
      refusedIds.add(tagged.refusedMessageId)
    }
    if (msg.type === 'assistant') {
      const stopReason = (msg.message as { stop_reason?: unknown } | undefined)
        ?.stop_reason
      const messageId = (msg.message as { id?: unknown } | undefined)?.id
      if (stopReason === 'refusal' && typeof messageId === 'string') {
        refusedIds.add(messageId)
      }
    }
  }
  return refusedIds
}

/**
 * Official 2.1.337 #376 (`zZn` in `chunk-8pfzpdj9.js@2344`):
 * Filter/neutralize earlier refused exchanges from the outbound API message
 * list when matching a collected `refusedMessageId`:
 * - Collects all `tool_use` IDs from every stripped refused `assistant` message
 * - Strips refused `assistant` messages and `user` messages tagged with matching `refusedMessageId`
 * - Strips orphaned `tool_result` blocks matching those `tool_use` IDs from subsequent `user` messages
 * - Drops any `user` message whose content array becomes empty after stripping
 * Returns the original array reference when no message needs filtering.
 */
export function filterRefusedMessagesForApi(
  messages: readonly Message[],
): Message[] {
  const refusedIds = new Set<string>()
  const strippedToolUseIds = new Set<string>()

  for (const msg of messages) {
    if (msg.type === 'assistant') {
      const stopReason = (msg.message as { stop_reason?: unknown } | undefined)
        ?.stop_reason
      const messageId = (msg.message as { id?: unknown } | undefined)?.id
      const tagged = (msg as { refusedMessageId?: unknown }).refusedMessageId
      if (stopReason === 'refusal') {
        const content = msg.message?.content
        let hasNonThinking = !Array.isArray(content) || content.length === 0
        if (Array.isArray(content)) {
          for (const block of content) {
            if (
              block &&
              typeof block === 'object' &&
              'type' in block &&
              block.type !== 'thinking' &&
              block.type !== 'redacted_thinking'
            ) {
              hasNonThinking = true
            }
            if (
              block &&
              typeof block === 'object' &&
              'type' in block &&
              block.type === 'tool_use' &&
              'id' in block &&
              typeof block.id === 'string'
            ) {
              strippedToolUseIds.add(block.id)
            }
          }
        }
        if (hasNonThinking) {
          if (typeof messageId === 'string') refusedIds.add(messageId)
          if (typeof tagged === 'string') refusedIds.add(tagged)
        }
      }
    }
  }

  if (refusedIds.size === 0) {
    return messages as Message[]
  }

  // Second pass: collect tool_use IDs from any other assistant message sharing a refused ID
  for (const msg of messages) {
    if (msg.type !== 'assistant') continue
    const msgId = (msg.message as { id?: unknown } | undefined)?.id
    const tagged = (msg as { refusedMessageId?: unknown }).refusedMessageId
    const isRefusalMsg =
      (typeof msgId === 'string' && refusedIds.has(msgId)) ||
      (typeof tagged === 'string' && refusedIds.has(tagged))
    if (!isRefusalMsg) continue
    const content = msg.message?.content
    if (Array.isArray(content)) {
      for (const block of content) {
        if (
          block &&
          typeof block === 'object' &&
          'type' in block &&
          block.type === 'tool_use' &&
          'id' in block &&
          typeof block.id === 'string'
        ) {
          strippedToolUseIds.add(block.id)
        }
      }
    }
  }

  const filtered: Message[] = []
  let changed = false
  for (const msg of messages) {
    if (msg.type === 'assistant') {
      const msgId = (msg.message as { id?: unknown } | undefined)?.id
      const tagged = (msg as { refusedMessageId?: unknown }).refusedMessageId
      const isRefusalMsg =
        (typeof msgId === 'string' && refusedIds.has(msgId)) ||
        (typeof tagged === 'string' && refusedIds.has(tagged))
      if (isRefusalMsg) {
        changed = true
        continue
      }
      filtered.push(msg)
      continue
    }
    if (msg.type !== 'user') {
      filtered.push(msg)
      continue
    }
    const tagged = (msg as { refusedMessageId?: unknown }).refusedMessageId
    if (typeof tagged === 'string' && refusedIds.has(tagged)) {
      changed = true
      continue
    }
    const content = msg.message?.content
    if (strippedToolUseIds.size > 0 && Array.isArray(content)) {
      const remaining = content.filter(
        block =>
          !(
            block &&
            typeof block === 'object' &&
            'type' in block &&
            block.type === 'tool_result' &&
            'tool_use_id' in block &&
            typeof block.tool_use_id === 'string' &&
            strippedToolUseIds.has(block.tool_use_id)
          ),
      )
      if (remaining.length !== content.length) {
        changed = true
        if (remaining.length > 0) {
          filtered.push({
            ...msg,
            message: {
              ...msg.message,
              content: remaining,
            },
          })
        }
        continue
      }
    }
    filtered.push(msg)
  }
  return changed ? filtered : (messages as Message[])
}

/**
 * Official 2.1.337 #362 (`chunk-872997pb.js@4943843,5002906` `MXt`):
 * Detect API rejections caused by an invalid/unsupported advisor model so the
 * turn can strip the advisor tool and retry cleanly instead of failing every message.
 */
export function isAdvisorModelRejectionError(
  error: unknown,
  advisorModel: string | undefined,
): boolean {
  if (!advisorModel) return false
  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? (error as { status?: unknown }).status
      : undefined
  if (
    status !== undefined &&
    status !== 400 &&
    status !== 404 &&
    status !== 422
  ) {
    return false
  }
  const text = errorMessage(error).toLowerCase()
  const modelLower = advisorModel.toLowerCase()
  const mentionsAdvisor =
    text.includes('advisor') ||
    text.includes('advisor_202') ||
    (text.includes(modelLower) &&
      (text.includes('model') ||
        text.includes('not_found') ||
        text.includes('not found') ||
        text.includes('unsupported') ||
        text.includes('invalid')))
  return mentionsAdvisor
}

/**
 * Official 2.1.337 #381 (`chunk-872997pb.js@5060000`):
 * Detect damaged/incomplete streamed `tool_use` blocks or malformed stream errors
 * so tool calls never execute on corrupted/truncated input.
 */
export function isStreamMalformedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error.name === 'StreamMalformedEventError') return true
  const msg = error.message.toLowerCase()
  return (
    msg.includes('stream malformed') ||
    msg.includes('content_block_closed_start') ||
    msg.includes('input_json_delta_without_partial_json') ||
    msg.includes('content_block_type_mismatch')
  )
}

export function isCorruptedStreamedToolUseBlock(block: ToolUseBlock): boolean {
  if (!block || block.type !== 'tool_use') return true
  if (typeof block.name !== 'string' || block.name.trim() === '') return true
  if (typeof block.id !== 'string' || block.id.trim() === '') return true
  if (
    block.input === null ||
    block.input === undefined ||
    typeof block.input !== 'object' ||
    Array.isArray(block.input)
  ) {
    return true
  }
  const inputRecord = block.input as Record<string, unknown>
  if (inputRecord.__malformed_stream_input === true) {
    return true
  }
  return false
}

export function validateStreamedToolUseBlocks(
  blocks: readonly ToolUseBlock[],
): { valid: ToolUseBlock[]; corrupted: ToolUseBlock[] } {
  const valid: ToolUseBlock[] = []
  const corrupted: ToolUseBlock[] = []
  for (const block of blocks) {
    if (isCorruptedStreamedToolUseBlock(block)) {
      corrupted.push(block)
    } else {
      valid.push(block)
    }
  }
  return { valid, corrupted }
}

/**
 * Helper for running forked agent query loops with usage tracking.
 *
 * This utility ensures forked agents:
 * 1. Share identical cache-critical params with the parent to guarantee prompt cache hits
 * 2. Track full usage metrics across the entire query loop
 * 3. Log metrics via the tengu_fork_agent_query event when complete
 * 4. Isolate mutable state to prevent interference with the main agent loop
 */

import type { UUID } from 'crypto'
import { randomUUID } from 'crypto'
import type { CommandBase, PromptCommand } from '../commands.js'
import type { QuerySource } from '../constants/querySource.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import { query } from '../query.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { accumulateUsage, updateUsage } from '../services/api/claude.js'
import { EMPTY_USAGE, type NonNullableUsage } from '@ant/model-provider'
import type {
  BetaRawMessageDeltaEvent,
  BetaRawMessageStreamEvent,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.js'
import type { ToolUseContext } from '../Tool.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import type { AgentId } from '../types/ids.js'
import type { Message, StreamEvent } from '../types/message.js'
import type { AdvisorStripPlan } from './messages.js'
import type { ThinkingStripPlan } from './thinking.js'
import type { ActiveTaskExecutionContext } from './tasks.js'
import { createChildAbortController } from './abortController.js'
import { ToolStateSlots } from './toolState.js'
import { logForDebugging } from './debug.js'
import {
  createFileStateCacheWithSizeLimit,
  READ_FILE_STATE_CACHE_SIZE,
  type FileStateCache,
} from './fileStateCache.js'
import type { REPLHookContext } from './hooks/postSamplingHooks.js'
import {
  createUserMessage,
  extractTextContent,
  getLastAssistantMessage,
} from './messages.js'
import { createDenialTrackingState } from './permissions/denialTracking.js'
import {
  mergeAllowedToolsLayer,
  mergeDisallowedToolsLayer,
  uniqueStrings,
} from '../engine/permissionLayerReaders.js'
import type { HostPermissionLayer } from '../engine/hostPermissionLayers.js'
import { parseToolListFromCLI } from './permissions/permissionSetup.js'
import { resolveTrustedSkillAllowedTools } from './permissions/skillAllowedToolsTrust.js'
import { getSkillPromptBlocks } from './skills/skillPromptHook.js'
import {
  admitWebFetchTool,
  agentContextSpawnDepth,
  filterWebFetchFromForkBase,
  isWebFetchReadmissionDenied,
  toolsListMentions,
} from './webFetchAdmission.js'
import {
  addInvokedSkill,
  getInvokedSkillsForAgent,
  getSessionId,
} from '../bootstrap/state.js'
import { getAgentContext } from './agentContext.js'
import {
  getActiveSessionFromAls,
  getActiveSubconversationFromAls,
  getBootstrapSession,
  RootSessionSlot,
  runWithSession,
  runWithSubconversationContext,
  type Session,
  type SubconversationAlsContext,
} from './sessionRoot.js'
import { WEB_FETCH_TOOL_NAME } from 'src/tools/WebFetchTool/prompt.js'
import {
  isLoggableMessage,
  recordSidechainTranscript,
} from './sessionStorage.js'
import type { SystemPrompt } from './systemPromptType.js'
import {
  type ContentReplacementState,
  cloneContentReplacementState,
} from './toolResultStorage.js'
import { createAgentId } from './uuid.js'

/**
 * Parameters that must be identical between the fork and parent API requests
 * to share the parent's prompt cache. The Anthropic API cache key is composed of:
 * system prompt, tools, model, messages (prefix), and thinking config.
 *
 * CacheSafeParams carries the first five. Thinking config is derived from the
 * inherited toolUseContext.options.thinkingConfig — but can be inadvertently
 * changed if the fork sets maxOutputTokens, which clamps budget_tokens in
 * claude.ts (but only for older models that do not use adaptive thinking).
 * See the maxOutputTokens doc on ForkedAgentParams.
 */
export type CacheSafeParams = {
  /** System prompt - must match parent for cache hits */
  systemPrompt: SystemPrompt
  /** User context - prepended to messages, affects cache */
  userContext: { [k: string]: string }
  /** System context - appended to system prompt, affects cache */
  systemContext: { [k: string]: string }
  /** Tool use context containing tools, model, and other options */
  toolUseContext: ToolUseContext
  /** Parent context messages for prompt cache sharing */
  forkContextMessages: Message[]
}

// Slot written by handleStopHooks after each turn so post-turn forks
// (promptSuggestion, postTurnSummary, /btw) can share the main loop's
// prompt cache without each caller threading params through.
// Official 2.1.331: `var yAs = new $e(() => new U8n)` (`RootSessionSlot` on `getBootstrapSession()`).
type CacheSafeParamsSlotState = {
  sessionId: string | null
  params: CacheSafeParams | null
}

const cacheSafeParamsSlot = new RootSessionSlot<CacheSafeParamsSlotState>(
  () => ({
    sessionId: null,
    params: null,
  }),
)

type CapturedParamsAlsContext = {
  session: Session | undefined
  subconversation: SubconversationAlsContext | undefined
}

const paramsContextMap = new WeakMap<
  CacheSafeParams,
  CapturedParamsAlsContext
>()
const paramsToolUseContextMap = new WeakMap<object, CapturedParamsAlsContext>()

function recordParamsContext(params: CacheSafeParams): void {
  const session = getActiveSessionFromAls()
  const subconversation = getActiveSubconversationFromAls()
  if (!session && !subconversation) return
  const captured: CapturedParamsAlsContext = { session, subconversation }
  paramsContextMap.set(params, captured)
  if (
    typeof params.toolUseContext === 'object' &&
    params.toolUseContext !== null
  ) {
    paramsToolUseContextMap.set(params.toolUseContext, captured)
  }
}

export function saveCacheSafeParams(params: CacheSafeParams | null): void {
  const slot = cacheSafeParamsSlot.of(getBootstrapSession())
  slot.params = params
  slot.sessionId = params ? getSessionId() : null
  if (params) {
    recordParamsContext(params)
  }
}

export function getLastCacheSafeParams(): CacheSafeParams | null {
  const slot = cacheSafeParamsSlot.of(getBootstrapSession())
  if (!slot.params || slot.sessionId !== getSessionId()) {
    return null
  }
  return slot.params
}

export type ForkedAgentParams = {
  /** Messages to start the forked query loop with */
  promptMessages: Message[]
  /** Cache-safe parameters that must match the parent query */
  cacheSafeParams: CacheSafeParams
  /** Permission check function for the forked agent */
  canUseTool: CanUseToolFn
  /** Source identifier for tracking */
  querySource: QuerySource
  /** Label for analytics (e.g., 'session_memory', 'supervisor') */
  forkLabel: string
  /** Optional overrides for the subagent context (e.g., readFileState from setup phase) */
  overrides?: SubagentContextOverrides
  /**
   * Optional cap on output tokens. CAUTION: setting this changes both max_tokens
   * AND budget_tokens (via clamping in claude.ts). If the fork uses cacheSafeParams
   * to share the parent's prompt cache, a different budget_tokens will invalidate
   * the cache — thinking config is part of the cache key. Only set this when cache
   * sharing is not a goal (e.g., compact summaries).
   */
  maxOutputTokens?: number
  /** Optional cap on number of turns (API round-trips) */
  maxTurns?: number
  /** Optional callback invoked for each message as it arrives (for streaming UI) */
  onMessage?: (message: Message) => void
  /** Skip sidechain transcript recording (e.g., for ephemeral work like speculation) */
  skipTranscript?: boolean
  /** Skip writing new prompt cache entries on the last message. For
   *  fire-and-forget forks where no future request will read from this prefix. */
  skipCacheWrite?: boolean
  /**
   * densable qC `thinkingStripPlan` / `advisorStripPlan` — compact qjt
   * threads these into runQuery/Gut. Gold qC does not peel the fork prefix
   * here; Lv peels at normalize.
   */
  thinkingStripPlan?: ThinkingStripPlan
  advisorStripPlan?: AdvisorStripPlan
  /** Pinned effort value for the forked query (e.g. plugin model.fork). */
  pinnedEffort?: import('./effort.js').EffortValue
  /**
   * Official 2.1.323 (#2075): by default `runForkedAgent` filters out any
   * preserved/replayed messages whose UUID was already in `initialMessages` so
   * recap / `awaySummary` / `/btw` never confuse an earlier parent reply for a
   * fresh fork response. Set `true` to keep preserved messages.
   */
  keepPreservedMessages?: boolean
}

export type ForkedAgentResult = {
  /** All messages yielded during the query loop */
  messages: Message[]
  /** Accumulated usage across all API calls in the loop */
  totalUsage: NonNullableUsage
}

/**
 * Creates CacheSafeParams from REPLHookContext.
 * Use this helper when forking from a post-sampling hook context.
 *
 * To override specific fields (e.g., toolUseContext with cloned file state),
 * spread the result and override: `{ ...createCacheSafeParams(context), toolUseContext: clonedContext }`
 *
 * @param context - The REPLHookContext from the post-sampling hook
 */
export function createCacheSafeParams(
  context: REPLHookContext,
): CacheSafeParams {
  const params: CacheSafeParams = {
    systemPrompt: context.systemPrompt,
    userContext: context.userContext,
    systemContext: context.systemContext,
    toolUseContext: context.toolUseContext,
    forkContextMessages: context.messages,
  }
  recordParamsContext(params)
  return params
}

export type OverlayForkedCommandAppStateOptions = {
  replaceCommandRules?: boolean
  replaceDenyRules?: boolean
  frozenCommandDenies?: string[]
}

/**
 * Official `oSi` — wrap getAppState with allow/deny overlays.
 * `pollEventDeliveryGuard` skips replace/merge of alwaysAllow command.
 */
export function overlayForkedCommandAppState(
  getAppState: ToolUseContext['getAppState'],
  allowedTools: string[],
  disallowedTools: string[],
  options?: OverlayForkedCommandAppStateOptions,
): ToolUseContext['getAppState'] {
  if (
    !options?.replaceCommandRules &&
    !options?.replaceDenyRules &&
    options?.frozenCommandDenies === undefined &&
    allowedTools.length === 0 &&
    disallowedTools.length === 0
  ) {
    return getAppState
  }
  return () => {
    const appState = getAppState()
    const base = appState.toolPermissionContext
    const guarded =
      'pollEventDeliveryGuard' in base &&
      (base as { pollEventDeliveryGuard?: boolean }).pollEventDeliveryGuard ===
        true
    const withAllow = guarded
      ? base
      : options?.replaceCommandRules
        ? {
            ...base,
            alwaysAllowRules: {
              ...base.alwaysAllowRules,
              command: allowedTools,
            },
          }
        : mergeAllowedToolsLayer(base, allowedTools)
    const withDeny = options?.replaceDenyRules
      ? {
          ...withAllow,
          alwaysDenyRules: {
            ...withAllow.alwaysDenyRules,
            command: disallowedTools,
          },
        }
      : options?.frozenCommandDenies !== undefined
        ? {
            ...withAllow,
            alwaysDenyRules: {
              ...withAllow.alwaysDenyRules,
              command: uniqueStrings([
                ...options.frozenCommandDenies,
                ...(withAllow.alwaysDenyRules.command ?? []),
                ...disallowedTools,
              ]),
            },
          }
        : mergeDisallowedToolsLayer(withAllow, disallowedTools)
    return { ...appState, toolPermissionContext: withDeny }
  }
}

/**
 * Allowed-only merge — official oSi(getAppState, allowed, [], undefined).
 */
export function createGetAppStateWithAllowedTools(
  baseGetAppState: ToolUseContext['getAppState'],
  allowedTools: string[],
): ToolUseContext['getAppState'] {
  return overlayForkedCommandAppState(baseGetAppState, allowedTools, [])
}

/**
 * Result from preparing a forked command context.
 */
export type PreparedForkedContext = {
  /** Skill content with args replaced */
  skillContent: string
  /** Modified getAppState with allowed tools */
  modifiedGetAppState: ToolUseContext['getAppState']
  /** The general-purpose agent to use */
  baseAgent: AgentDefinition
  /** Initial prompt messages */
  promptMessages: Message[]
  /** Official `webFetchReadmissionAllowed` (`S = !dpw`). */
  webFetchReadmissionAllowed: boolean
  /** Official Lto `availableTools` — parent pool, or GIe-readmitted. */
  availableTools: ToolUseContext['options']['tools']
  /** Official Lto `contextLayers` (`p`). */
  contextLayers: HostPermissionLayer[]
  /** Official Lto `frozenCommandDenies` (`u`). */
  frozenCommandDenies: string[] | undefined
  /** Official Lto `recordInvocation` (`a`). */
  recordInvocation: () => void
  /** Official Lto `forkReadFileState` (`g` = PG(pq), then drop isPartialView). */
  forkReadFileState: FileStateCache
}

export type PrepareForkedCommandOptions = {
  replaceCommandRules?: boolean
  replaceDenyRules?: boolean
  freezeCommandDenies?: boolean
  deferInvocationRecording?: boolean
  /**
   * Official Lto `o.extractAttachments`. Slash passes `n4t` when not
   * background; Skill omits it. Tip does not host `n4t` — callers may pass
   * a collector; otherwise attachments stay empty.
   */
  extractAttachments?: (
    skillContent: string,
    context: ToolUseContext,
  ) => AsyncIterable<Message> | Iterable<Message>
}

/**
 * Prepares the context for executing a forked command/skill.
 * This handles the common setup that both SkillTool and slash commands need.
 */
export async function prepareForkedCommandContext(
  command: CommandBase & PromptCommand,
  args: string,
  context: ToolUseContext,
  options?: PrepareForkedCommandOptions,
): Promise<PreparedForkedContext> {
  // densable sNt: KVn(name, getPromptForCommand) then join text.
  // Gold `promptShellHandOff:e.agent===void 0?h:void 0` — collect only when
  // the skill has no dedicated agent.
  const promptShellHandOff: Array<{ tool: string; command: string }> = []
  const skillPrompt = await getSkillPromptBlocks(command, args, {
    ...context,
    renderedCommand: { name: command.name, source: command.source },
    promptShellHandOff:
      command.agent === undefined ? promptShellHandOff : undefined,
  })
  const skillContent = skillPrompt
    .map(block => (block.type === 'text' ? block.text : ''))
    .join('\n')

  // Official zI(ije(e)) — getAllowedTools ?? allowedTools; untrusted → [].
  const allowedTools = parseToolListFromCLI(
    await resolveTrustedSkillAllowedTools(command),
  )
  const disallowedTools = parseToolListFromCLI(command.disallowedTools ?? [])
  const frozenCommandDenies =
    options?.freezeCommandDenies && !options?.replaceDenyRules
      ? (context.getAppState().toolPermissionContext.alwaysDenyRules.command ??
        [])
      : undefined
  const modifiedGetAppState = overlayForkedCommandAppState(
    context.getAppState,
    allowedTools,
    disallowedTools,
    {
      replaceCommandRules: options?.replaceCommandRules,
      replaceDenyRules: options?.replaceDenyRules,
      frozenCommandDenies,
    },
  )
  const contextLayers: HostPermissionLayer[] = [
    ...(allowedTools.length === 0
      ? []
      : [{ kind: 'allowed_tools' as const, allowedTools }]),
    ...(disallowedTools.length === 0
      ? []
      : [{ kind: 'disallowed_tools' as const, disallowedTools }]),
  ]

  // Use command.agent if specified, otherwise 'general-purpose'
  const agentTypeName = command.agent ?? 'general-purpose'
  const agents = filterWebFetchFromForkBase(
    context.options.agentDefinitions.activeAgents,
  )
  const baseAgent =
    agents.find(a => a.agentType === agentTypeName) ??
    agents.find(a => a.agentType === 'general-purpose') ??
    agents[0]

  if (!baseAgent) {
    throw new Error('No agent available for forked execution')
  }

  // Official a(): w=iXe().get(`${r.agentId??""}:${e.name}`)?.content??""
  // then bft(name, source?source:name, w, r.agentId??null). First call
  // records empty unless a prior invoke already cached content.
  const recordInvocation = (): void => {
    const agentId = context.agentId ?? null
    const existing =
      getInvokedSkillsForAgent(agentId).get(`${agentId ?? ''}:${command.name}`)
        ?.content ?? ''
    addInvokedSkill(
      command.name,
      command.source ? `${command.source}:${command.name}` : command.name,
      existing,
      agentId,
    )
  }
  if (!options?.deferInvocationRecording) {
    recordInvocation()
  }

  // Official g=PG(pq); n4t writes into g via readFileState overlay.
  // Gold sNt: xe=Lje(e), Pe=g?.extractAttachments&&!xe ? CTe(...) : []
  const forkReadFileState = createFileStateCacheWithSizeLimit(
    READ_FILE_STATE_CACHE_SIZE,
  )
  const { shouldSkipSkillAttachments } = await import(
    './skills/skillAttachmentSkip.js'
  )
  const skipAttachments = shouldSkipSkillAttachments(command)
  const attachmentMessages =
    options?.extractAttachments !== undefined && !skipAttachments
      ? await collectAttachmentMessages(
          options.extractAttachments(skillContent, {
            ...context,
            readFileState: forkReadFileState,
          }),
        )
      : []
  for (const [path, state] of forkReadFileState.entries()) {
    if (state.isPartialView) {
      forkReadFileState.delete(path)
    }
  }

  // Official b=[Cn({content:s,isMeta:!0,...h.length>0&&{promptShellHandOff}}),..._]
  const promptMessages = [
    createUserMessage({
      content: skillContent,
      isMeta: true,
      ...(promptShellHandOff.length > 0 && {
        promptShellHandOff: {
          agentId: context.agentId ?? null,
          commands: promptShellHandOff,
        },
      }),
    }),
    ...attachmentMessages,
  ]

  const webFetchReadmissionAllowed = !isWebFetchReadmissionDenied(context)
  const availableTools = !webFetchReadmissionAllowed
    ? context.options.tools
    : admitWebFetchTool(
        {
          tools: toolsListMentions(allowedTools, WEB_FETCH_TOOL_NAME)
            ? allowedTools
            : undefined,
          disallowedTools,
        },
        context.options.tools,
        context.getAppState().toolPermissionContext,
        {
          depth: agentContextSpawnDepth(getAgentContext()),
          activeAgents: context.options.agentDefinitions.activeAgents,
        },
      )

  return {
    skillContent,
    modifiedGetAppState,
    baseAgent,
    promptMessages,
    webFetchReadmissionAllowed,
    availableTools,
    contextLayers,
    frozenCommandDenies,
    recordInvocation,
    forkReadFileState,
  }
}

/** Official SXr — drain an async/sync iterable of attachment messages. */
async function collectAttachmentMessages(
  source: AsyncIterable<Message> | Iterable<Message>,
): Promise<Message[]> {
  const out: Message[] = []
  for await (const message of source) {
    out.push(message)
  }
  return out
}

/**
 * Extracts result text from agent messages.
 */
export function extractResultText(
  agentMessages: Message[],
  defaultText = 'Execution completed',
): string {
  const lastAssistantMessage = getLastAssistantMessage(agentMessages)
  if (!lastAssistantMessage) return defaultText

  const textContent = extractTextContent(
    Array.isArray(lastAssistantMessage.message.content)
      ? lastAssistantMessage.message.content
      : [],
    '\n',
  )

  return textContent || defaultText
}

/**
 * Options for creating a subagent context.
 *
 * By default, all mutable state is isolated to prevent interference with the parent.
 * Use these options to:
 * - Override specific fields (e.g., custom options, agentId, messages)
 * - Explicitly opt-in to sharing specific callbacks (for interactive subagents)
 */
export type SubagentContextOverrides = {
  /** Override the options object (e.g., custom tools, model) */
  options?: ToolUseContext['options']
  /** Override the agentId (for subagents with their own ID) */
  agentId?: AgentId
  /** Override the agentType (for subagents with a specific type) */
  agentType?: string
  /**
   * densable 2.1.217 #5 — agent isolation worktree path (`agentWorktree`).
   * When set, write tools gate shared-checkout edits via `hsr`.
   * Defaults to parentContext.agentWorktree when omitted (densable createSubagentContext copy).
   */
  agentWorktree?: string
  /**
   * Official isBackgroundAgent. Defaults to true for isolated subagents
   * (A$/Who fork default); set false for interactive sync subagents that
   * should still bump mainLoopRefcount.
   */
  isBackgroundAgent?: boolean
  /** Override the messages array */
  messages?: Message[]
  /** Override the readFileState (e.g., fresh cache instead of clone) */
  readFileState?: ToolUseContext['readFileState']
  /** Override the abortController */
  abortController?: AbortController
  /** Override the getAppState function */
  getAppState?: ToolUseContext['getAppState']
  /**
   * Gold Eqn `onRetryStatus: n?.onRetryStatus`. Absent means the child has
   * no retry callback. Do not invent Phn(child) here.
   */
  setRetryStatus?: ToolUseContext['setRetryStatus']

  /**
   * Explicit opt-in to share parent's setAppState callback.
   * Use for interactive subagents that need to update shared state.
   * @default false (isolated no-op)
   */
  shareSetAppState?: boolean
  /**
   * Explicit opt-in to share parent's setResponseLength callback.
   * Use for subagents that contribute to parent's response metrics.
   * @default false (isolated no-op)
   */
  shareSetResponseLength?: boolean
  /**
   * Explicit opt-in to share parent's abortController.
   * Use for interactive subagents that should abort with parent.
   * Note: Only applies if abortController override is not provided.
   * @default false (new controller linked to parent)
   */
  shareAbortController?: boolean
  /** Critical system reminder to re-inject at every user turn */
  criticalSystemReminder_EXPERIMENTAL?: string
  /**
   * densable 2.1.222 #2 — when true, canUseTool must always run even if a
   * PreToolUse hook returns allow (so bg canUseTool restrictions still apply:
   * summaries / compaction / renames). runForkedAgent defaults this to true
   * (`i?.requireCanUseTool ?? !0`); speculation also sets it for overlay rewrite.
   */
  requireCanUseTool?: boolean
  /** Override replacement state — used by resumeAgentBackground to thread
   * state reconstructed from the resumed sidechain so the same results
   * are re-replaced (prompt cache stability). */
  contentReplacementState?: ContentReplacementState
  activeTaskExecutionContext?: ActiveTaskExecutionContext
  /** densable Eqn @194788100 — appended after parentContext.permissionLayers */
  permissionLayers?: HostPermissionLayer[]
}

/**
 * Creates an isolated ToolUseContext for subagents.
 *
 * By default, ALL mutable state is isolated to prevent interference:
 * - readFileState: cloned from parent
 * - abortController: new controller linked to parent (parent abort propagates)
 * - getAppState: wrapped to set shouldAvoidPermissionPrompts
 * - All mutation callbacks (setAppState, etc.): no-op
 * - Fresh collections: nestedMemoryAttachmentTriggers, toolDecisions
 *
 * Callers can:
 * - Override specific fields via the overrides parameter
 * - Explicitly opt-in to sharing specific callbacks (shareSetAppState, etc.)
 *
 * @param parentContext - The parent's ToolUseContext to create subagent context from
 * @param overrides - Optional overrides and sharing options
 *
 * @example
 * // Full isolation (for background agents like session memory)
 * const ctx = createSubagentContext(parentContext)
 *
 * @example
 * // Custom options and agentId (for AgentTool async agents)
 * const ctx = createSubagentContext(parentContext, {
 *   options: customOptions,
 *   agentId: newAgentId,
 *   messages: initialMessages,
 * })
 *
 * @example
 * // Interactive subagent that shares some state
 * const ctx = createSubagentContext(parentContext, {
 *   options: customOptions,
 *   agentId: newAgentId,
 *   shareSetAppState: true,
 *   shareSetResponseLength: true,
 *   shareAbortController: true,
 * })
 */
/**
 * Official 2.1.328 (`EOe(..., { stripSeededFromContext: true })`,
 * `chunk@289026028.js @4470`, called by `gVr` at `chunk@294254613.js @2818250`):
 * clone a FileStateCache for a subagent while stripping `seededFromContext`
 * flags so parent startup-seeded reads do not masquerade as explicit subagent
 * reads.
 */
function cloneReadFileStateForSubagent(source: FileStateCache): FileStateCache {
  const cloned = createFileStateCacheWithSizeLimit(source.max, source.maxSize)
  const dumped = source.dump()
  for (const entry of dumped) {
    const value = entry[1].value as
      | ((typeof entry)[1]['value'] & { seededFromContext?: boolean })
      | undefined
    if (value?.seededFromContext) {
      entry[1] = {
        ...entry[1],
        value: {
          ...value,
          seededFromContext: false,
        } as unknown as (typeof entry)[1]['value'],
      }
    }
  }
  cloned.load(dumped)
  cloned.copyReadsBeforeCompactionFrom(source)
  for (const p of source.startOnlyPaths()) {
    cloned.markStartOnly(p)
  }
  return cloned
}

export function createSubagentContext(
  parentContext: ToolUseContext,
  overrides?: SubagentContextOverrides,
): ToolUseContext {
  // Determine abortController: explicit override > share parent's > new child
  const abortController =
    overrides?.abortController ??
    (overrides?.shareAbortController
      ? parentContext.abortController
      : createChildAbortController(parentContext.abortController))

  // Determine getAppState - wrap to set shouldAvoidPermissionPrompts +
  // avoidsPromptsByNature unless sharing abortController (interactive agent)
  const getAppState: ToolUseContext['getAppState'] = overrides?.getAppState
    ? overrides.getAppState
    : overrides?.shareAbortController
      ? parentContext.getAppState
      : () => {
          const state = parentContext.getAppState()
          if (
            state.toolPermissionContext.shouldAvoidPermissionPrompts &&
            state.toolPermissionContext.avoidsPromptsByNature
          ) {
            return state
          }
          return {
            ...state,
            toolPermissionContext: {
              ...state.toolPermissionContext,
              shouldAvoidPermissionPrompts: true,
              avoidsPromptsByNature: true,
            },
          }
        }

  // Official 2.1.328 (`gVr`, `chunk@294254613.js @2817500-2817950`):
  // when `options.tools` is overridden, strip parent-inherited `refreshTools`
  // and `refreshMcpClients` callbacks so a later refresh cannot overwrite the
  // subagent's restricted tool surface with the parent's full pool.
  let resolvedOptions = overrides?.options ?? parentContext.options
  if (
    overrides?.options &&
    overrides.options.tools !== parentContext.options.tools
  ) {
    const staleRefreshTools =
      overrides.options.refreshTools !== undefined &&
      overrides.options.refreshTools === parentContext.options.refreshTools
    const staleRefreshMcpClients =
      overrides.options.refreshMcpClients !== undefined &&
      overrides.options.refreshMcpClients ===
        parentContext.options.refreshMcpClients
    if (staleRefreshTools || staleRefreshMcpClients) {
      resolvedOptions = {
        ...overrides.options,
        refreshTools: staleRefreshTools
          ? undefined
          : overrides.options.refreshTools,
        refreshMcpClients: staleRefreshMcpClients
          ? undefined
          : overrides.options.refreshMcpClients,
      }
    }
  }

  // Official 2.1.328 (`gVr`, `chunk@294254613.js @2817515`):
  // append `{ kind: 'avoid_prompts' }` when the child avoids prompts by nature.
  const avoidPromptsLayers: HostPermissionLayer[] =
    overrides?.shareAbortController || overrides?.getAppState
      ? []
      : [{ kind: 'avoid_prompts' }]
  const mergedPermissionLayers: ToolUseContext['permissionLayers'] =
    parentContext.permissionLayers !== undefined ||
    avoidPromptsLayers.length > 0 ||
    overrides?.permissionLayers !== undefined
      ? [
          ...(parentContext.permissionLayers ?? []),
          ...avoidPromptsLayers,
          ...(overrides?.permissionLayers ?? []),
        ]
      : undefined

  const childAgentId = overrides?.agentId ?? createAgentId()

  return {
    // Preserve the parent Langfuse trace separately so nested side queries
    // like auto_mode can attach to the main agent trace instead of the
    // subagent's own trace.
    langfuseRootTrace: parentContext.langfuseTrace,
    activeTaskExecutionContext: overrides?.activeTaskExecutionContext,
    // Mutable state - cloned by default to maintain isolation, stripping
    // `seededFromContext` flags (`EOe(..., { stripSeededFromContext: true })`).
    readFileState: cloneReadFileStateForSubagent(
      overrides?.readFileState ?? parentContext.readFileState,
    ),
    // densable createSubagentContext copies the parent's wN by reference.
    toolState: (parentContext.toolState ??= new ToolStateSlots()),
    credentials: parentContext.credentials,
    nestedMemoryAttachmentTriggers: new Set<string>(),
    // Fresh loaded set for the child; parent pending is shared so cleanup can
    // push CLAUDE.md paths discovered by the subagent (official createSubagentContext).
    loadedNestedMemoryPaths: new Set<string>(),
    pendingNestedMemoryTriggers: parentContext.pendingNestedMemoryTriggers,
    dynamicSkillDirTriggers: new Set<string>(),
    // Per-subagent: tracks skills surfaced by discovery for was_discovered telemetry (SkillTool.ts:116)
    discoveredSkillNames: new Set<string>(),
    toolDecisions: undefined,
    // Budget decisions: override > clone of parent > undefined (feature off).
    //
    // Clone by default (not fresh): cache-sharing forks process parent
    // messages containing parent tool_use_ids. A fresh state would see
    // them as unseen and make divergent replacement decisions → wire
    // prefix differs → cache miss. A clone makes identical decisions →
    // cache hit. For non-forking subagents the parent UUIDs never match
    // — clone is a harmless no-op.
    //
    // Override: AgentTool resume (reconstructed from sidechain records)
    // and inProcessRunner (per-teammate persistent loop state).
    contentReplacementState:
      overrides?.contentReplacementState ??
      (parentContext.contentReplacementState
        ? cloneContentReplacementState(parentContext.contentReplacementState)
        : undefined),

    // AbortController
    abortController,

    // AppState access
    getAppState,
    session: parentContext.session,
    // Official 2.1.328 (`v5n = ["frameUrls"]`, `chunk@294254613.js @2817250, @2818850`):
    // when `!shareSetAppState`, still forward `frameUrls` changes to parent state
    // while isolating all other AppState fields.
    setAppState: overrides?.shareSetAppState
      ? parentContext.setAppState
      : updater =>
          parentContext.setAppState(prev => {
            const next = updater(prev)
            if (next === prev) return prev
            if (next.frameUrls !== prev.frameUrls) {
              return { ...prev, frameUrls: next.frameUrls }
            }
            return prev
          }),
    // densable createSubagentContext: setToolPermissionContext noop when
    // !shareSetAppState; setSessionToolPermissionContext ALWAYS inherited so
    // bg subagent permission answers (incl. session deny rules) persist.
    setToolPermissionContext: overrides?.shareSetAppState
      ? parentContext.setToolPermissionContext
      : () => {},
    setSessionToolPermissionContext:
      parentContext.setSessionToolPermissionContext,
    // Task registration/kill must always reach the root store, even when
    // setAppState is a no-op — otherwise async agents' background bash tasks
    // are never registered and never killed (PPID=1 zombie).
    setAppStateForTasks:
      parentContext.setAppStateForTasks ?? parentContext.setAppState,
    // Same Xm instance as parent — nested concurrent cap / WebSearch budget.
    taskRegistry: parentContext.taskRegistry,
    // Async subagents whose setAppState is a no-op need local denial tracking
    // so the denial counter actually accumulates across retries.
    localDenialTracking: overrides?.shareSetAppState
      ? parentContext.localDenialTracking
      : createDenialTrackingState(),

    // Mutation callbacks - no-op by default
    setInProgressToolUseIDs: () => {},
    setResponseLength: overrides?.shareSetResponseLength
      ? parentContext.setResponseLength
      : () => {},
    pushApiMetricsEntry: overrides?.shareSetResponseLength
      ? parentContext.pushApiMetricsEntry
      : undefined,
    updateFileHistoryState: () => {},

    // UI callbacks - undefined for subagents (can't control parent UI).
    // Gold Eqn copies onRetryStatus: n?.onRetryStatus. It does not Phn(child).
    // runAgent then copies override.onRetryStatus onto the child when set.
    addNotification: undefined,
    setToolJSX: undefined,
    setStreamMode: undefined,
    setRetryStatus: overrides?.setRetryStatus,
    setSDKStatus: undefined,
    openMessageSelector: undefined,

    // Fields that can be overridden or copied from parent
    options: resolvedOptions,
    messages: overrides?.messages ?? parentContext.messages,
    // Generate new agentId for subagents (each subagent should have its own ID)
    agentId: childAgentId,
    agentType: overrides?.agentType,
    // densable 2.1.289 Ct/innerCall: nested-in-tool only — do NOT default true
    // for subagents (they use agentId). Leave unset unless an override adds it.
    // densable: agentWorktree:e.agentWorktree (override or copy from parent)
    agentWorktree: overrides?.agentWorktree ?? parentContext.agentWorktree,
    // Official Who/A$ — forks default isBackgroundAgent true; interactive
    // sync agents (shareSetAppState) default false so mainLoopRefcount bumps.
    isBackgroundAgent:
      overrides?.isBackgroundAgent ??
      (overrides?.shareSetAppState ? false : true),

    // Official Who — copy requestDialog so nested FXl/X6e can park on host.
    requestDialog: parentContext.requestDialog,
    handleElicitation: parentContext.handleElicitation,

    // Create new query tracking chain for subagent with incremented depth
    queryTracking: {
      chainId: randomUUID(),
      depth: (parentContext.queryTracking?.depth ?? -1) + 1,
    },
    fileReadingLimits: parentContext.fileReadingLimits,
    userModified: parentContext.userModified,
    criticalSystemReminder_EXPERIMENTAL:
      overrides?.criticalSystemReminder_EXPERIMENTAL,
    requireCanUseTool: overrides?.requireCanUseTool,
    ...(mergedPermissionLayers !== undefined && {
      permissionLayers: mergedPermissionLayers,
    }),
  }
}

/**
 * Runs a forked agent query loop and tracks cache hit metrics.
 *
 * This function:
 * 1. Uses identical cache-safe params from parent to enable prompt caching
 * 2. Accumulates usage across all query iterations
 * 3. Logs tengu_fork_agent_query with full usage when complete
 *
 * @example
 * ```typescript
 * const result = await runForkedAgent({
 *   promptMessages: [createUserMessage({ content: userPrompt })],
 *   cacheSafeParams: {
 *     systemPrompt,
 *     userContext,
 *     systemContext,
 *     toolUseContext: clonedToolUseContext,
 *     forkContextMessages: messages,
 *   },
 *   canUseTool,
 *   querySource: 'session_memory',
 *   forkLabel: 'session_memory',
 * })
 * ```
 */

type StreamEventMessage = StreamEvent & {
  type: 'stream_event'
  event: BetaRawMessageStreamEvent
}

function isMessageDeltaStreamEvent(
  message: Message | StreamEvent,
): message is StreamEventMessage & { event: BetaRawMessageDeltaEvent } {
  return (
    message.type === 'stream_event' &&
    typeof (message as StreamEventMessage).event === 'object' &&
    (message as StreamEventMessage).event !== null &&
    'type' in (message as StreamEventMessage).event &&
    (message as StreamEventMessage).event.type === 'message_delta'
  )
}

const FORKED_TRANSCRIPT_TYPES = new Set([
  'user',
  'assistant',
  'attachment',
  'progress',
  'system',
])

export async function runForkedAgent(
  forkedAgentParams: ForkedAgentParams,
): Promise<ForkedAgentResult> {
  const { cacheSafeParams } = forkedAgentParams
  const captured =
    paramsContextMap.get(cacheSafeParams) ??
    (typeof cacheSafeParams.toolUseContext === 'object' &&
    cacheSafeParams.toolUseContext !== null
      ? paramsToolUseContextMap.get(cacheSafeParams.toolUseContext)
      : undefined)
  const targetSession = captured?.session
  const targetSubconversation = captured?.subconversation
  const currentSession = getActiveSessionFromAls()
  const currentSubconversation = getActiveSubconversationFromAls()
  const runImpl = () => runForkedAgentImpl(forkedAgentParams)

  if (targetSession !== undefined && currentSession !== targetSession) {
    return runWithSession(targetSession, () =>
      targetSubconversation !== undefined
        ? runWithSubconversationContext(targetSubconversation, runImpl)
        : runImpl(),
    )
  }
  if (
    targetSubconversation !== undefined &&
    currentSubconversation !== targetSubconversation
  ) {
    return runWithSubconversationContext(targetSubconversation, runImpl)
  }
  return runImpl()
}

async function runForkedAgentImpl({
  promptMessages,
  cacheSafeParams,
  canUseTool,
  querySource,
  forkLabel,
  overrides,
  maxOutputTokens,
  maxTurns,
  onMessage,
  skipTranscript,
  skipCacheWrite,
  thinkingStripPlan,
  advisorStripPlan,
  pinnedEffort,
  keepPreservedMessages,
}: ForkedAgentParams): Promise<ForkedAgentResult> {
  const startTime = Date.now()
  const outputMessages: Message[] = []
  let totalUsage: NonNullableUsage = { ...EMPTY_USAGE }

  const {
    systemPrompt,
    userContext,
    systemContext,
    toolUseContext,
    forkContextMessages: forkContextMessagesRaw,
  } = cacheSafeParams
  // densable qC: plans go to runQuery; do not peel the fork prefix here.
  const forkContextMessages = forkContextMessagesRaw

  // Create isolated context to prevent mutation of parent state.
  // densable O3 (2.1.222 #2): requireCanUseTool:i?.requireCanUseTool??!0 —
  // bg forked agents (summaries/compaction/session memory/etc.) must not let
  // PreToolUse auto-allow skip their canUseTool tool restrictions.
  const isolatedToolUseContext = createSubagentContext(toolUseContext, {
    ...overrides,
    requireCanUseTool: overrides?.requireCanUseTool ?? true,
  })

  // Do NOT filterIncompleteToolCalls here — it drops the whole assistant on
  // partial tool batches, orphaning the paired results (API 400). Dangling
  // tool_uses are repaired downstream by ensureToolResultPairing in claude.ts,
  // same as the main thread — identical post-repair prefix keeps the cache hit.
  const initialMessages: Message[] = [...forkContextMessages, ...promptMessages]
  // Official 2.1.323 (#2075): capture initial UUIDs before query() and before
  // `finally` clears `initialMessages` so preserved/replayed parent replies are
  // excluded unless `keepPreservedMessages === true`.
  const initialUuids = new Set(initialMessages.map(m => m.uuid))

  // Generate agent ID and record ONLY promptMessages (not forkContextMessages)
  // for the sidechain transcript — official 2.1.328 (`nTs`, `chunk@294254613.js @2824650`)
  // avoids O(N) parent transcript duplication into every forked sidechain JSONL.
  // When skipTranscript is set, skip agent ID creation and all transcript I/O.
  const agentId = skipTranscript ? undefined : createAgentId(forkLabel)
  let lastRecordedUuid: UUID | null = null
  if (agentId) {
    await recordSidechainTranscript(promptMessages, agentId).catch(err =>
      logForDebugging(
        `Forked agent [${forkLabel}] failed to record initial transcript: ${err}`,
      ),
    )
    // Track the last recorded prompt message UUID for parent chain continuity
    lastRecordedUuid = promptMessages.findLast(isLoggableMessage)?.uuid ?? null
  }

  // Run the query loop with isolated context (cache-safe params preserved)
  try {
    for await (const message of query({
      messages: initialMessages,
      systemPrompt,
      userContext,
      systemContext,
      canUseTool,
      toolUseContext: isolatedToolUseContext,
      querySource,
      maxOutputTokensOverride: maxOutputTokens,
      maxTurns,
      skipCacheWrite,
      thinkingStripPlan,
      advisorStripPlan,
      ...(pinnedEffort !== undefined
        ? ({ pinnedEffort } as Record<string, unknown>)
        : {}),
    })) {
      // Extract real usage from message_delta stream events (final usage per API call)
      if (message.type === 'stream_event') {
        if (isMessageDeltaStreamEvent(message)) {
          const turnUsage = updateUsage({ ...EMPTY_USAGE }, message.event.usage)
          totalUsage = accumulateUsage(totalUsage, turnUsage)
        } else {
          // Feed streamed text length into the (optionally shared) response
          // length callback so callers with shareSetResponseLength can drive
          // token-based UI (e.g. the compaction progress bar). No-op by default.
          const event = (message as StreamEventMessage).event
          if (
            event.type === 'content_block_delta' &&
            event.delta.type === 'text_delta'
          ) {
            const textLength = event.delta.text.length
            isolatedToolUseContext.setResponseLength(len => len + textLength)
          }
        }
        continue
      }
      if (message.type === 'stream_request_start') {
        continue
      }
      // densable eZe: a tombstone retracts the message it carries; every
      // other control event (spinner_mode, query_model_change, …) is dropped
      // so only transcript messages reach outputMessages / onMessage.
      if (message.type === 'tombstone') {
        const retracted = (message as { message?: { uuid?: string } }).message
        const idx = outputMessages.findLastIndex(
          m => m.uuid === retracted?.uuid,
        )
        if (idx !== -1) outputMessages.splice(idx, 1)
        continue
      }
      if (!FORKED_TRANSCRIPT_TYPES.has(message.type)) {
        continue
      }

      logForDebugging(
        `Forked agent [${forkLabel}] received message: type=${message.type}`,
      )

      outputMessages.push(message as Message)
      onMessage?.(message as Message)

      // Record transcript for recordable message types (same pattern as runAgent.ts)
      const msg = message as Message
      if (
        agentId &&
        (msg.type === 'assistant' ||
          msg.type === 'user' ||
          msg.type === 'progress')
      ) {
        await recordSidechainTranscript([msg], agentId, lastRecordedUuid).catch(
          err =>
            logForDebugging(
              `Forked agent [${forkLabel}] failed to record transcript: ${err}`,
            ),
        )
        if (msg.type !== 'progress' && isLoggableMessage(msg)) {
          lastRecordedUuid = msg.uuid
        }
      }
    }
  } finally {
    // Official `chunk@294254613.js @2826907`: tear down this forked agent's
    // Code Mode REPL session, reap its shell tasks, and dequeue its agent-scoped
    // messages in isolated try/catch blocks before releasing memory.
    const cleanupAgentId = isolatedToolUseContext.agentId ?? agentId
    if (cleanupAgentId) {
      try {
        /* eslint-disable @typescript-eslint/no-require-imports */
        const { endSubagentRepl } =
          require('../services/codeMode/executor.js') as typeof import('../services/codeMode/executor.js')
        /* eslint-enable @typescript-eslint/no-require-imports */
        endSubagentRepl(cleanupAgentId)
      } catch (err) {
        logForDebugging(
          `[runForkedAgent] REPL session end failed (continuing teardown): ${err}`,
        )
      }
      try {
        /* eslint-disable @typescript-eslint/no-require-imports */
        const { killShellTasksForAgent } =
          require('../tasks/LocalShellTask/killShellTasks.js') as typeof import('../tasks/LocalShellTask/killShellTasks.js')
        const { dequeueAllMatching } =
          require('./messageQueueManager.js') as typeof import('./messageQueueManager.js')
        /* eslint-enable @typescript-eslint/no-require-imports */
        const rootSetAppState =
          isolatedToolUseContext.setAppStateForTasks ??
          isolatedToolUseContext.setAppState
        if (
          typeof isolatedToolUseContext.getAppState === 'function' &&
          typeof rootSetAppState === 'function'
        ) {
          killShellTasksForAgent(
            cleanupAgentId,
            isolatedToolUseContext.getAppState,
            rootSetAppState,
          )
        }
        dequeueAllMatching(cmd => cmd.agentId === cleanupAgentId)
      } catch (err) {
        logForDebugging(
          `[runForkedAgent] shell-task reap failed (continuing teardown): ${err}`,
        )
      }
    }
    // Release cloned file state cache memory (same pattern as runAgent.ts)
    isolatedToolUseContext.readFileState.clear()
    // Release the cloned fork context messages
    initialMessages.length = 0
  }

  const finalMessages =
    keepPreservedMessages === true
      ? outputMessages
      : outputMessages.filter(m => !initialUuids.has(m.uuid))

  logForDebugging(
    `Forked agent [${forkLabel}] finished: ${finalMessages.length} messages, types=[${finalMessages.map(m => m.type).join(', ')}], totalUsage: input=${totalUsage.input_tokens} output=${totalUsage.output_tokens} cacheRead=${totalUsage.cache_read_input_tokens} cacheCreate=${totalUsage.cache_creation_input_tokens}`,
  )

  const durationMs = Date.now() - startTime

  // Log the fork query metrics with full NonNullableUsage
  logForkAgentQueryEvent({
    forkLabel,
    querySource,
    durationMs,
    messageCount: finalMessages.length,
    totalUsage,
    queryTracking: toolUseContext.queryTracking,
  })

  return {
    messages: finalMessages,
    totalUsage,
  }
}

/**
 * Logs the tengu_fork_agent_query event with full NonNullableUsage fields.
 */
function logForkAgentQueryEvent({
  forkLabel,
  querySource,
  durationMs,
  messageCount,
  totalUsage,
  queryTracking,
}: {
  forkLabel: string
  querySource: QuerySource
  durationMs: number
  messageCount: number
  totalUsage: NonNullableUsage
  queryTracking?: { chainId: string; depth: number }
}): void {
  // Calculate cache hit rate
  const totalInputTokens =
    totalUsage.input_tokens +
    totalUsage.cache_creation_input_tokens +
    totalUsage.cache_read_input_tokens
  const cacheHitRate =
    totalInputTokens > 0
      ? totalUsage.cache_read_input_tokens / totalInputTokens
      : 0

  logEvent('tengu_fork_agent_query', {
    // Metadata
    forkLabel:
      forkLabel as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    querySource:
      querySource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    durationMs,
    messageCount,

    // NonNullableUsage fields
    inputTokens: totalUsage.input_tokens,
    outputTokens: totalUsage.output_tokens,
    cacheReadInputTokens: totalUsage.cache_read_input_tokens,
    cacheCreationInputTokens: totalUsage.cache_creation_input_tokens,
    serviceTier:
      totalUsage.service_tier as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    cacheCreationEphemeral1hTokens:
      totalUsage.cache_creation.ephemeral_1h_input_tokens,
    cacheCreationEphemeral5mTokens:
      totalUsage.cache_creation.ephemeral_5m_input_tokens,

    // Derived metrics
    cacheHitRate,

    // Query tracking
    ...(queryTracking
      ? {
          queryChainId:
            queryTracking.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          queryDepth: queryTracking.depth,
        }
      : {}),
  })
}

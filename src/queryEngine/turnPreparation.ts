import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import {
  getMainLoopModelOverride,
  getPromptRenderEpoch,
  getRefusalFallbackModelLatch,
  getSessionId,
  isSessionPersistenceDisabled,
} from 'src/bootstrap/state.js'
import type {
  PermissionMode,
  SDKMessage,
} from 'src/entrypoints/agentSdkTypes.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from 'src/tools/SyntheticOutputTool/SyntheticOutputTool.js'
import { getSlashCommandToolSkills } from '../commands.js'
import { createSessionToolUseContext } from '../engine/createSessionToolUseContext.js'
import type { HostTurnReturn } from '../engine/hostEngine.js'
import type { HostPermissionLayer } from '../engine/hostPermissionLayers.js'
import { getToolPermissionContextFromLayers } from '../engine/permissionLayerReaders.js'
import type { QueryEngineHostTurnRuntime } from '../engine/queryEngineHostAdapter.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import { loadMemoryPrompt } from '../memdir/memdir.js'
import { hasAutoMemPathOverride } from '../memdir/paths.js'
import { getMcpConfigServerErrors } from '../services/mcp/config.js'
import type { AppState } from '../state/AppState.js'
import { toolMatchesName } from '../Tool.js'
import type { Message } from '../types/message.js'
import { resolveChromeAppendSystemPrompt } from '../utils/claudeInChrome/prompt.js'
import { getCwd } from '../utils/cwd.js'
import { pruneDetachedToolCalls } from '../utils/detachedToolCallStore.js'
import { isBareMode } from '../utils/envUtils.js'
import { headlessProfilerCheckpoint } from '../utils/headlessProfiler.js'
import { registerStructuredOutputEnforcement } from '../utils/hooks/hookHelpers.js'
import { logError } from '../utils/log.js'
import {
  applyTurnStartOriginFraming,
  isHumanLikeOrigin,
  stampQueueOriginOnUserMessages,
} from '../utils/messages.js'
import { buildSystemInitMessage } from '../utils/messages/systemInit.js'
import {
  getDefaultMainLoopModel,
  getMainLoopModel,
  parseUserSpecifiedModel,
} from '../utils/model/model.js'
import { resolveModelFacts } from '../utils/model/modelFacts.js'
import {
  getScratchpadDir,
  isScratchpadEnabled,
} from '../utils/permissions/filesystem.js'
import { clearCommandScopedAllowRules } from '../utils/permissions/permissionSetup.js'
import { loadAllPluginsCacheOnly } from '../utils/plugins/pluginLoader.js'
import {
  applyPluginToolListDenyRules,
  applyPluginToolListFilter,
} from '../utils/plugins/pluginToolList.js'
import {
  hasHearthRelayStamps,
  resolveQueuedMessageUuid,
  stampHearthRelay,
  stampQueueSkipAttachments,
  stampVerifiedSlackHumanTurn,
} from '../utils/processUserInput/artStamps.js'
import {
  type ProcessUserInputContext,
  processUserInput,
} from '../utils/processUserInput/processUserInput.js'
import { createPromptSubmitEntries } from '../utils/processUserInput/promptSubmitEntries.js'
import {
  createSetInProgressToolUseIDs,
  fetchSystemPromptParts,
} from '../utils/queryContext.js'
import {
  flushSessionStorage,
  recordTranscript,
} from '../utils/sessionStorage.js'
import type { SystemPrompt } from '../utils/systemPromptType.js'
import { resolveThemeSetting } from '../utils/systemTheme.js'
import { getThemeSetting } from '../utils/themeSetting.js'
import {
  shouldEnableThinkingByDefault,
  type ThinkingConfig,
} from '../utils/thinking.js'
import { createTrackedCanUseTool } from './permissionTracking.js'
import {
  handleTurnDeferredToolResume,
  handleTurnOrphanedPermission,
} from './resumeHandlers.js'
import {
  composeSystemPrompt,
  getCoordinatorUserContext,
  headlessCredentials,
  leftoverIhrSdkMode,
  leftoverIhrSdkRetry,
  messageSelector,
} from './sdkHelpers.js'
import type { QueryEngineTurnState, SubmitMessageOptions } from './types.js'
import { setCwdOrPinMissing } from './workingDirectoryHold.js'

export type PreparedQueryTurn = {
  turnAbortController: AbortController
  stickyModel: string | undefined
  initialAppStateFastMode: boolean | undefined
  mainLoopModel: string
  fallbackModel: string | undefined
  maxTurns: number | undefined
  maxBudgetUsd: number | undefined
  taskBudget: { total: number } | undefined
  jsonSchema: Record<string, unknown> | undefined
  replayUserMessages: boolean
  includePartialMessages: boolean
  replayRequestingStatus: boolean
  persistSession: boolean
  startTime: number
  setAppState: (f: (prev: AppState) => AppState) => void
  getAppState: () => AppState
  customPrompt: string | undefined
  memoryMechanicsPrompt: string | null
  chromeResolvedAppend: string | undefined
  systemPrompt: SystemPrompt
  userContext: { [k: string]: string }
  systemContext: { [k: string]: string }
  promptRenderEpoch: number
  modelFacts: Awaited<ReturnType<typeof resolveModelFacts>> | undefined
  processUserInputContext: ProcessUserInputContext
  wrappedCanUseTool: CanUseToolFn
  getAutoModeNoVerdictStopMessage: () => string | undefined
  drainPendingPermissionDeniedEvents: () => SDKMessage[]
  messagesFromUserInput: Message[]
  messages: Message[]
  messagesToAck: Message[]
  shouldQuery: boolean
  resultText: string | undefined
}

type TurnPreparationOutcome =
  | { kind: 'early_return'; hostReturn: HostTurnReturn }
  | { kind: 'ready'; prepared: PreparedQueryTurn }

function resolveModelSpec(spec: string): string | undefined {
  const trimmed = spec.trim()
  if (trimmed.length === 0) return undefined
  return trimmed.toLowerCase() === 'default'
    ? getDefaultMainLoopModel()
    : parseUserSpecifiedModel(trimmed)
}

/**
 * Prepare a QueryEngine turn: validate/pin CWD, resolve model/thinking/facts,
 * assemble initial system prompt, handle orphaned permissions & deferred tool
 * resume, run `processUserInput`, persist user messages, refresh tools/prompt,
 * rebuild `ToolUseContext`, and emit `system/init`.
 */
export async function* prepareQueryTurn(
  state: QueryEngineTurnState,
  prompt: string | ContentBlockParam[],
  options?: SubmitMessageOptions,
  hostTurnRuntime?: QueryEngineHostTurnRuntime,
): AsyncGenerator<SDKMessage, TurnPreparationOutcome, unknown> {
  const turnAbortController =
    hostTurnRuntime?.abortController ?? state.abortController
  const basePermissionLayers = hostTurnRuntime?.permissionLayers
  const stickyControl = hostTurnRuntime?.sticky
  const {
    cwd,
    commands,
    tools: initialTools,
    mcpClients: initialMcpClients,
    verbose = false,
    thinkingConfig,
    maxTurns,
    maxBudgetUsd,
    taskBudget,
    canUseTool,
    customSystemPrompt,
    appendSystemPrompt,
    appendSubagentSystemPrompt,
    userSpecifiedModel,
    fallbackModel,
    jsonSchema,
    getAppState,
    setAppState,
    replayUserMessages = false,
    includePartialMessages = false,
    replayAcksAtRequestDispatch,
    forwardSubagentText = false,
    agents = [],
    setSDKStatus,
    orphanedPermission,
    deferredToolUse: configDeferredToolUse,
    keptDeferredToolNotice,
    dropsUnavailableDeferredTool = false,
    toolAliases,
    refreshTools,
    refreshMcpClients,
  } = state.config
  let tools = applyPluginToolListFilter(initialTools)
  let mcpClients = initialMcpClients
  // Official 2.1.323 #2199: forward host prompt provenance onto toolUseContext.
  const promptProvenance =
    options?.isHumanTypedPrompt !== undefined ||
    options?.suppressWorkflowKeyword !== undefined ||
    options?.origin !== undefined
      ? {
          ...(options?.isHumanTypedPrompt !== undefined
            ? { isHumanTypedPrompt: options.isHumanTypedPrompt }
            : {}),
          ...(options?.suppressWorkflowKeyword !== undefined
            ? { suppressWorkflowKeyword: options.suppressWorkflowKeyword }
            : {}),
          ...(options?.origin !== undefined ? { origin: options.origin } : {}),
        }
      : undefined
  const replayRequestingStatus =
    includePartialMessages && (replayAcksAtRequestDispatch?.() ?? false)

  state.discoveredSkillNames.clear()
  state.permissionDenials = []
  const missingDirWarning = setCwdOrPinMissing(cwd, state.sessionKey)
  if (missingDirWarning !== undefined) {
    yield missingDirWarning
  }
  const persistSession = !isSessionPersistenceDisabled()
  const startTime = Date.now()

  // Official 2.1.328 #1492 & #1640: track permission denials, decision_reason_code,
  // auto-mode no-verdict stops, pre-ask permission_denied events, and shell directory hold.
  const {
    wrappedCanUseTool,
    getAutoModeNoVerdictStopMessage,
    drainPendingPermissionDeniedEvents,
  } = createTrackedCanUseTool({
    canUseTool,
    sessionKey: state.sessionKey,
    permissionDenials: state.permissionDenials,
  })

  const initialAppState = getAppState()
  const stickyModel = stickyControl?.model
  const refusalLatch = getRefusalFallbackModelLatch()
  const currentOverride = getMainLoopModelOverride()
  const refusalLatchedModel =
    refusalLatch?.fallbackModel &&
    (currentOverride == null ||
      currentOverride.toLowerCase() ===
        refusalLatch.fallbackModel.toLowerCase())
      ? (resolveModelSpec(refusalLatch.fallbackModel) ??
        refusalLatch.fallbackModel)
      : undefined
  const initialMainLoopModel =
    refusalLatchedModel ??
    (stickyModel ? resolveModelSpec(stickyModel) : undefined) ??
    (userSpecifiedModel ? resolveModelSpec(userSpecifiedModel) : undefined) ??
    getMainLoopModel()
  // Normalize any `{ kind: 'model' }` layer entries so raw aliases (e.g.
  // `'sonnet'`, `'opus'`, `'default'`, `'opus[1m]'`) are resolved to concrete
  // model IDs before passing `permissionLayers` to `ToolUseContext` / `query`.
  const normalizedBasePermissionLayers: HostPermissionLayer[] | undefined =
    basePermissionLayers?.flatMap<HostPermissionLayer>(layer => {
      if (layer.kind !== 'model') return [layer]
      if (refusalLatchedModel !== undefined) {
        return [{ kind: 'model', mainLoopModel: refusalLatchedModel }]
      }
      const resolved = resolveModelSpec(layer.mainLoopModel)
      return resolved !== undefined
        ? [{ kind: 'model', mainLoopModel: resolved }]
        : []
    })

  const initialThinkingConfig: ThinkingConfig =
    stickyControl?.thinkingConfig ??
    (thinkingConfig
      ? thinkingConfig
      : shouldEnableThinkingByDefault() !== false
        ? { type: 'adaptive' }
        : { type: 'disabled' })

  // densable Aa=Tqe then Ss=tte(), before fetchSystemPromptParts.
  const modelFacts =
    options?.shouldQuery === false
      ? undefined
      : await resolveModelFacts(initialMainLoopModel, {
          credentials: headlessCredentials(state.config.credentials),
          abortController: turnAbortController,
        })
  const promptRenderEpoch = getPromptRenderEpoch()

  headlessProfilerCheckpoint('before_getSystemPrompt')
  // Narrow once so TS tracks the type through the conditionals below.
  const customPrompt =
    typeof customSystemPrompt === 'string' ? customSystemPrompt : undefined
  const {
    defaultSystemPrompt,
    userContext: baseUserContext,
    systemContext: initialSystemContext,
  } = await fetchSystemPromptParts({
    tools,
    mainLoopModel: initialMainLoopModel,
    additionalWorkingDirectories: Array.from(
      initialAppState.toolPermissionContext.additionalWorkingDirectories.keys(),
    ),
    mcpClients,
    customSystemPrompt: customPrompt,
  })
  headlessProfilerCheckpoint('after_getSystemPrompt')
  let systemContext = initialSystemContext

  // When an SDK caller provides a custom system prompt AND has set
  // CLAUDE_COWORK_MEMORY_PATH_OVERRIDE, inject the memory-mechanics prompt.
  // The env var is an explicit opt-in signal — the caller has wired up
  // a memory directory and needs Claude to know how to use it (which
  // Write/Edit tools to call, MEMORY.md filename, loading semantics).
  // The caller can layer their own policy text via appendSystemPrompt.
  const memoryMechanicsPrompt =
    customPrompt !== undefined && hasAutoMemPathOverride()
      ? await loadMemoryPrompt()
      : null

  const chromeResolvedAppend =
    resolveChromeAppendSystemPrompt(appendSystemPrompt)
  let systemPrompt = composeSystemPrompt(
    customPrompt,
    defaultSystemPrompt,
    memoryMechanicsPrompt,
    chromeResolvedAppend,
  )
  let userContext = {
    ...baseUserContext,
    ...getCoordinatorUserContext(
      mcpClients,
      isScratchpadEnabled() ? getScratchpadDir() : undefined,
      tools,
    ),
  }

  // Register function hook for structured output enforcement
  const hasStructuredOutputTool = tools.some(t =>
    toolMatchesName(t, SYNTHETIC_OUTPUT_TOOL_NAME),
  )
  if (jsonSchema && hasStructuredOutputTool) {
    registerStructuredOutputEnforcement(setAppState, getSessionId())
  }

  let processUserInputContext = createSessionToolUseContext({
    messages: state.mutableMessages,
    // Slash commands that mutate the message array (e.g. /force-snip)
    // call setMessages(fn).  In interactive mode this writes back to
    // AppState; in print mode we write back to mutableMessages so the
    // rest of the query loop sees the result. The second
    // processUserInputContext below (after slash-command processing)
    // keeps the no-op — nothing else calls setMessages past that point.
    setMessages: fn => {
      const next = fn(state.mutableMessages)
      pruneDetachedToolCalls(state.mutableMessages, next)
      if (next !== state.mutableMessages) {
        state.mutableMessages.length = 0
        state.mutableMessages.push(...next)
      }
    },
    handleElicitation: state.config.handleElicitation,
    requestDialog: state.config.requestDialog,
    commands,
    debug: false, // we use stdout, so don't want to clobber it
    tools,
    verbose,
    mainLoopModel: initialMainLoopModel,
    fallbackModel,
    thinkingConfig: initialThinkingConfig,
    mcpClients,
    mcpResources: {},
    ideInstallationStatus: null,
    isNonInteractiveSession: true,
    customSystemPrompt,
    appendSystemPrompt,
    appendSubagentSystemPrompt,
    baseAgentDefinitions: { activeAgents: agents, allAgents: [] },
    theme: resolveThemeSetting(getThemeSetting()),
    maxBudgetUsd,
    // densable 2.1.219 #6 — plumb into ToolUseContext for AgentTool
    forwardSubagentText,
    toolAliases,
    messageClientPlatform: options?.clientPlatform,
    getAppState,
    taskRegistry: state.taskRegistry,
    setAppState,
    abortController: turnAbortController,
    readFileState: state.readFileState,
    toolState: state.sessionToolState,
    credentials: headlessCredentials(state.config.credentials),
    permissionLayers: normalizedBasePermissionLayers,
    loadedNestedMemoryPaths: state.loadedNestedMemoryPaths,
    pendingNestedMemoryTriggers: state.pendingNestedMemoryTriggers,
    discoveredSkillNames: state.discoveredSkillNames,
    setInProgressToolUseIDs: createSetInProgressToolUseIDs(state.taskRegistry),
    setRetryStatus: leftoverIhrSdkRetry,
    setStreamMode: leftoverIhrSdkMode,
    setSDKStatus,
  })
  if (promptProvenance) {
    processUserInputContext.promptProvenance = promptProvenance
  }

  // Handle orphaned permission (only once per engine lifetime)
  yield* handleTurnOrphanedPermission({
    state,
    orphanedPermission,
    tools,
    cwd,
    processUserInputContext,
  })

  // Handle deferred tool resume (only once per engine lifetime)
  const deferredReturn = yield* handleTurnDeferredToolResume({
    state,
    configDeferredToolUse,
    tools,
    toolAliases,
    keptDeferredToolNotice,
    dropsUnavailableDeferredTool,
    persistSession,
    wrappedCanUseTool,
    processUserInputContext,
    startTime,
    initialMainLoopModel,
    initialAppStateFastMode: initialAppState.fastMode,
  })
  if (deferredReturn !== undefined) {
    return { kind: 'early_return', hostReturn: deferredReturn }
  }

  // densable X9t: generate uuid when Slack/hearth identity stamps need a key.
  const hearthRelay = hasHearthRelayStamps(options ?? {})
  const identityUuid = resolveQueuedMessageUuid(
    options?.uuid,
    options?.verifiedSlackHumanTurn === true || hearthRelay,
  )

  using promptSubmitEntries = createPromptSubmitEntries()
  let {
    messages: messagesFromUserInput,
    shouldQuery,
    allowedTools,
    disallowedTools,
    model: modelFromUserInput,
    resultText,
  } = await processUserInput({
    input: prompt,
    mode: 'prompt',
    setToolJSX: () => {},
    context: {
      ...processUserInputContext,
      messages: state.mutableMessages,
    },
    messages: state.mutableMessages,
    uuid: identityUuid,
    isMeta: options?.isMeta,
    // densable 2.1.221: headless cron fire stamps thread through ask → submitMessage
    skipSlashCommands: options?.skipSlashCommands,
    skipAttachments: options?.skipAttachments
      ? options.shouldQuery === false
        ? 'all'
        : 'mentions'
      : undefined,
    skipSubmissionHooks: options?.skipSubmissionHooks,
    bridgeOrigin: options?.bridgeOrigin,
    modelScheduledOrigin: options?.modelScheduledOrigin,
    wakeupSource: options?.wakeupSource,
    origin: options?.origin,
    suppressWorkflowKeyword: options?.suppressWorkflowKeyword,
    shouldQuery: options?.shouldQuery,
    queryHeldForNextTurn: options?.queryHeldForNextTurn,
    querySource: 'sdk',
    localStdinOrigin: options?.localStdinOrigin,
    sessionChannelPersonTyped: options?.sessionChannelPersonTyped,
    hostInitiator: options?.hostInitiator,
    artifactCommentTurn: options?.artifactCommentTurn,
    verifiedSlackHumanTurn: options?.verifiedSlackHumanTurn,
    inlinedImagePaths: options?.inlinedImagePaths,
    stampThreadState: options?.stampThreadState,
    pollEventDelivery: options?.pollEventDelivery,
    pollEventProvenance: options?.pollEventProvenance,
    pollEventDeclared: options?.pollEventDeclared,
    aheadOfSessionStart: state.config.orphanedPermission !== undefined,
    entries: promptSubmitEntries,
    taskDelivery: options?.taskDelivery,
  })

  // densable: coalesce/hold may force shouldQuery:false even when
  // processUserInput would default plain-text notifications to true.
  if (options?.shouldQuery === false) {
    shouldQuery = false
  }

  // densable cun after Art: skip human-like (jy); fill origin only when unset.
  // Fws on !isMeta users so scheduled-task RZn still lands on the prompt.
  if (options?.origin) {
    stampQueueOriginOnUserMessages(messagesFromUserInput, options.origin)
    if (!isHumanLikeOrigin(options.origin)) {
      for (const m of messagesFromUserInput) {
        if (m.type === 'user' && !m.isMeta) {
          applyTurnStartOriginFraming(
            m,
            options.origin as {
              kind?: string
              from?: string
              trigger?: string
            },
          )
        }
      }
    }
  }

  // densable dun: Me.skipAttachments===true stamps queueSkipAttachments.
  if (options?.skipAttachments === true) {
    stampQueueSkipAttachments(messagesFromUserInput)
  }

  // densable Y9t / $8o after Art — rrr Object.assign onto the matching uuid.
  if (options?.verifiedSlackHumanTurn && identityUuid) {
    stampVerifiedSlackHumanTurn(messagesFromUserInput, identityUuid, {
      projectsUserTurn: options.projectsUserTurn === true,
    })
  }
  if (hearthRelay && identityUuid) {
    stampHearthRelay(messagesFromUserInput, identityUuid, {
      messageIds: options?.hearthRelayMessageIds,
      rows: options?.hearthRelayRows,
      threadTs: options?.hearthRelayThreadTs,
    })
  }
  promptSubmitEntries.handedOff()

  // Push new messages, including user input and any attachments
  state.mutableMessages.push(...messagesFromUserInput)

  // Update params to reflect updates from processing /slash commands
  const messages = [...state.mutableMessages]

  // Persist the user's message(s) to transcript BEFORE entering the query
  // loop. The for-await below only calls recordTranscript when ask() yields
  // an assistant/user/compact_boundary message — which doesn't happen until
  // the API responds. If the process is killed before that (e.g. user clicks
  // Stop in cowork seconds after send), the transcript is left with only
  // queue-operation entries; getLastSessionLog filters those out, returns
  // null, and --resume fails with "No conversation found". Writing now makes
  // the transcript resumable from the point the user message was accepted,
  // even if no API response ever arrives.
  //
  // --bare / SIMPLE: fire-and-forget. Scripted calls don't --resume after
  // kill-mid-request. The await is ~4ms on SSD, ~30ms under disk contention
  // — the single largest controllable critical-path cost after module eval.
  // Transcript is still written (for post-hoc debugging); just not blocking.
  if (persistSession && messagesFromUserInput.length > 0) {
    const transcriptPromise = recordTranscript(messages)
    if (isBareMode()) {
      void transcriptPromise
    } else {
      await transcriptPromise
      await flushSessionStorage()
    }
  }

  // Filter messages that should be acknowledged after transcript
  const _selector = messageSelector()
  const replayableMessages = messagesFromUserInput.filter(
    msg =>
      (msg.type === 'user' &&
        !msg.isMeta && // Skip synthetic caveat messages
        !msg.toolUseResult && // Skip tool results (they'll be acked from query)
        (_selector?.selectableUserMessagesFilter(msg) ?? true)) || // Skip non-user-authored messages (task notifications, etc.)
      (msg.type === 'system' && msg.subtype === 'compact_boundary'), // Always ack compact boundaries
  )
  const messagesToAck = replayUserMessages ? replayableMessages : []

  // Update the ToolPermissionContext based on user input processing (as necessary)
  // densable 2.1.229 xai — disallowedTools → alwaysDenyRules.command:
  // union only when length>0; empty does NOT clear (sticky session harden).
  // Contrast alwaysAllowRules.command which is replaced each turn.
  setAppState(prev => {
    const denyExtra =
      options?.skipSkillPermissionReset === true ? [] : (disallowedTools ?? [])
    const curDeny = prev.toolPermissionContext.alwaysDenyRules.command ?? []
    const nextDeny =
      denyExtra.length === 0
        ? curDeny
        : Array.from(new Set([...curDeny, ...denyExtra]))
    const cleared = clearCommandScopedAllowRules(prev.toolPermissionContext)
    return {
      ...prev,
      toolPermissionContext: applyPluginToolListDenyRules({
        ...cleared,
        alwaysAllowRules: {
          ...cleared.alwaysAllowRules,
          command: allowedTools,
        },
        alwaysDenyRules: {
          ...cleared.alwaysDenyRules,
          command: nextDeny.length > 0 ? nextDeny : undefined,
        },
        pollEventDeliveryGuard: undefined,
      }),
    }
  })

  const resolvedModelFromUserInput =
    modelFromUserInput !== undefined
      ? resolveModelSpec(modelFromUserInput)
      : undefined
  const mainLoopModel = resolvedModelFromUserInput ?? initialMainLoopModel

  // densable after-Art refreshTools:Wi — rebuild system prompt when the
  // live tool-name list identity changes (Km analog).
  const toolsBeforeRefresh = tools
  try {
    const refreshed = applyPluginToolListFilter(refreshTools?.() ?? tools)
    tools =
      refreshed.length === tools.length &&
      refreshed.every((tool, index) => tool.name === tools[index]?.name)
        ? tools
        : refreshed
    mcpClients = refreshMcpClients?.() ?? mcpClients
  } catch (err) {
    logError(err)
  }
  if (tools !== toolsBeforeRefresh) {
    try {
      const {
        defaultSystemPrompt: rebuiltDefault,
        userContext: rebuiltBase,
        systemContext: rebuiltSystem,
      } = await fetchSystemPromptParts({
        tools,
        mainLoopModel: initialMainLoopModel,
        additionalWorkingDirectories: Array.from(
          initialAppState.toolPermissionContext.additionalWorkingDirectories.keys(),
        ),
        mcpClients,
        customSystemPrompt: customPrompt,
      })
      systemPrompt = composeSystemPrompt(
        customPrompt,
        rebuiltDefault,
        memoryMechanicsPrompt,
        chromeResolvedAppend,
      )
      userContext = {
        ...rebuiltBase,
        ...getCoordinatorUserContext(
          mcpClients,
          isScratchpadEnabled() ? getScratchpadDir() : undefined,
          tools,
        ),
      }
      systemContext = rebuiltSystem
    } catch (err) {
      logError(err)
    }
  }

  // Recreate after processing the prompt to pick up updated messages and
  // model (from slash commands). If a slash command switched the model
  // mid-turn, layer it after sticky layers so last-wins readers observe it.
  const postInputPermissionLayers: HostPermissionLayer[] | undefined =
    resolvedModelFromUserInput !== undefined
      ? [
          ...(normalizedBasePermissionLayers ?? []),
          { kind: 'model', mainLoopModel: resolvedModelFromUserInput },
        ]
      : normalizedBasePermissionLayers
  processUserInputContext = createSessionToolUseContext({
    messages,
    setMessages: () => {},
    handleElicitation: state.config.handleElicitation,
    requestDialog: state.config.requestDialog,
    commands,
    debug: false,
    tools,
    verbose,
    mainLoopModel,
    thinkingConfig: initialThinkingConfig,
    mcpClients,
    mcpResources: {},
    ideInstallationStatus: null,
    isNonInteractiveSession: true,
    customSystemPrompt,
    appendSystemPrompt,
    appendSubagentSystemPrompt,
    theme: resolveThemeSetting(getThemeSetting()),
    baseAgentDefinitions: { activeAgents: agents, allAgents: [] },
    maxBudgetUsd,
    // densable 2.1.219 #6
    forwardSubagentText,
    toolAliases,
    messageClientPlatform: options?.clientPlatform,
    getAppState,
    taskRegistry: state.taskRegistry,
    setAppState,
    abortController: turnAbortController,
    readFileState: state.readFileState,
    toolState: state.sessionToolState,
    credentials: headlessCredentials(state.config.credentials),
    permissionLayers: postInputPermissionLayers,
    loadedNestedMemoryPaths: state.loadedNestedMemoryPaths,
    pendingNestedMemoryTriggers: state.pendingNestedMemoryTriggers,
    discoveredSkillNames: state.discoveredSkillNames,
    setInProgressToolUseIDs: createSetInProgressToolUseIDs(state.taskRegistry),
    setRetryStatus: leftoverIhrSdkRetry,
    setStreamMode: leftoverIhrSdkMode,
    setSDKStatus,
  })
  if (promptProvenance) {
    processUserInputContext.promptProvenance = promptProvenance
  }

  const effectivePermissionContext = getToolPermissionContextFromLayers(
    processUserInputContext,
  )

  headlessProfilerCheckpoint('before_skills_plugins')
  // Cache-only: headless/SDK/CCR startup must not block on network for
  // ref-tracked plugins. CCR populates the cache via CLAUDE_CODE_SYNC_PLUGIN_INSTALL
  // (headlessPluginInstall) or CLAUDE_CODE_PLUGIN_SEED_DIR before this runs;
  // SDK callers that need fresh source can call /reload-plugins.
  const [skills, pluginLoad] = await Promise.all([
    getSlashCommandToolSkills(getCwd()),
    loadAllPluginsCacheOnly(),
  ])
  headlessProfilerCheckpoint('after_skills_plugins')
  const { enabled: enabledPlugins, errors: pluginLoadErrors } = pluginLoad

  yield buildSystemInitMessage({
    tools,
    mcpClients,
    model: mainLoopModel,
    permissionMode: effectivePermissionContext.mode as PermissionMode,
    commands,
    agents,
    skills,
    plugins: enabledPlugins,
    fastMode: initialAppState.fastMode,
    // densable 2.1.219 #4 — yEm() soft-skip store → mcp_server_errors
    mcpServerErrors: getMcpConfigServerErrors(),
    // Official 2.1.323 #2043 — selectInitPluginErrors with policyEnabledPluginIds + persisted redaction
    rawPluginErrors: pluginLoadErrors,
    isPersistedTransport: state.config.isPersistedTransport,
  })

  // Record when system message is yielded for headless latency tracking
  headlessProfilerCheckpoint('system_message_yielded')

  return {
    kind: 'ready',
    prepared: {
      turnAbortController,
      stickyModel,
      initialAppStateFastMode: initialAppState.fastMode,
      mainLoopModel,
      fallbackModel,
      maxTurns,
      maxBudgetUsd,
      taskBudget,
      jsonSchema,
      replayUserMessages,
      includePartialMessages,
      replayRequestingStatus,
      persistSession,
      startTime,
      setAppState,
      getAppState,
      customPrompt,
      memoryMechanicsPrompt,
      chromeResolvedAppend,
      systemPrompt,
      userContext,
      systemContext,
      promptRenderEpoch,
      modelFacts,
      processUserInputContext,
      wrappedCanUseTool,
      getAutoModeNoVerdictStopMessage,
      drainPendingPermissionDeniedEvents,
      messagesFromUserInput,
      messages,
      messagesToAck,
      shouldQuery,
      resultText,
    },
  }
}

import type {
  ToolResultBlockParam,
  ToolUseBlockParam,
} from '@anthropic-ai/sdk/resources/index.mjs'
export type { ToolResultBlockParam }
import type {
  ElicitRequestURLParams,
  ElicitResult,
  ScopedMcpServerConfig,
} from './services/mcp/types.js'
import type { UUID } from 'crypto'
import type { z } from 'zod/v4'
import type { Command } from './commands.js'
import type { CanUseToolFn } from './hooks/useCanUseTool.js'
import type { ThinkingConfig } from './utils/thinking.js'
import type { ActiveTaskExecutionContext } from './utils/tasks.js'

export type ToolInputJSONSchema = {
  [x: string]: unknown
  type: 'object'
  properties?: {
    [x: string]: unknown
  }
}

import type { Notification } from './context/notifications.js'
import type {
  MCPServerConnection,
  ServerResource,
} from './services/mcp/types.js'
import type {
  AgentDefinition,
  AgentDefinitionsResult,
} from 'src/tools/AgentTool/loadAgentsDir.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  ProgressMessage,
  SystemLocalCommandMessage,
  SystemMessage,
  UserMessage,
} from './types/message.js'
// Import permission types from centralized location to break import cycles
// Import PermissionResult from centralized location to break import cycles
import type {
  AdditionalWorkingDirectory,
  PermissionMode,
  PermissionResult,
} from './types/permissions.js'
// Import tool progress types from centralized location to break import cycles
import type {
  AgentToolProgress,
  BashProgress,
  MCPProgress,
  REPLToolProgress,
  SkillToolProgress,
  TaskOutputProgress,
  ToolProgressData,
  WebSearchProgress,
} from './types/tools.js'
import type { FileStateCache } from './utils/fileStateCache.js'
import type { DenialTrackingState } from './utils/permissions/denialTracking.js'
import type { SystemPrompt } from './utils/systemPromptType.js'
import type { ContentReplacementState } from './utils/toolResultStorage.js'

import type { SpinnerMode } from './components/Spinner.js'
import type { QuerySource } from './constants/querySource.js'
import type { SDKStatus } from './entrypoints/agentSdkTypes.js'
import type { AppState } from './state/AppState.js'
import type { SessionAppState, UIAppState } from './state/AppStateStore.js'

/**
 * State shape available in headless / print mode (session-layer state plus
 * optional UI fields).
 */
export type HeadlessAppState = SessionAppState & Partial<UIAppState>
import type { LangfuseSpan } from './services/langfuse/index.js'
import type {
  HookProgress,
  PromptRequest,
  PromptResponse,
} from './types/hooks.js'
import type { AgentId } from './types/ids.js'
import type { DeepImmutable } from './types/utils.js'
import type { FileHistoryState } from './utils/fileHistory.js'
import type { Theme, ThemeName } from './utils/theme.js'

export type QueryChainTracking = {
  chainId: string
  depth: number
}

export type ValidationResult =
  | { result: true }
  | {
      result: false
      message: string
      errorCode: number
    }

export type SetToolJSXFn = (
  args: {
    jsx: React.ReactNode | null
    shouldHidePromptInput: boolean
    shouldContinueAnimation?: true
    showSpinner?: boolean
    isLocalJSXCommand?: boolean
    isImmediate?: boolean
    /** Set to true to clear a local JSX command (e.g., from its onDone callback) */
    clearLocalJSX?: boolean
  } | null,
) => void

// Import tool permission types from centralized location to break import cycles
import type { ToolPermissionRulesBySource } from './types/permissions.js'

// Re-export for backwards compatibility
export type { ToolPermissionRulesBySource }

// Apply DeepImmutable to the imported type
export type ToolPermissionContext = DeepImmutable<{
  mode: PermissionMode
  additionalWorkingDirectories: Map<string, AdditionalWorkingDirectory>
  alwaysAllowRules: ToolPermissionRulesBySource
  alwaysDenyRules: ToolPermissionRulesBySource
  alwaysAskRules: ToolPermissionRulesBySource
  isBypassPermissionsModeAvailable: boolean
  isAutoModeAvailable?: boolean
  strippedDangerousRules?: ToolPermissionRulesBySource
  /** When true, permission prompts are auto-denied (e.g., background agents that can't show UI) */
  shouldAvoidPermissionPrompts?: boolean
  /** #1703: When true, `permissions.denyInsteadOfPrompting` auto-denies instead of prompting */
  denyInsteadOfPrompting?: boolean
  /** #1703: When true, prompts are avoided by nature (headless / background / subagent / avoid_prompts layer) */
  avoidsPromptsByNature?: boolean
  /** When true, automated checks (classifier, hooks) are awaited before showing the permission dialog (coordinator workers) */
  awaitAutomatedChecksBeforeDialog?: boolean
  /** Stores the permission mode before model-initiated plan mode entry, so it can be restored on exit */
  prePlanMode?: PermissionMode
  /**
   * Official: per MCP serverName → forced mode when session is elevated
   * (bypass/auto/plan+bypass).
   */
  mcpPermissionModeOverrides?: Readonly<
    Record<string, PermissionMode | undefined>
  >
  /** Official: claude-in-chrome tools demote elevated modes via classifier floor. */
  chromeClassifierFloorEnabled?: boolean
  /** Official: Claude Preview/Browser tools demote elevated modes via classifier floor. */
  previewClassifierFloorEnabled?: boolean
  /**
   * Official: when classifier floor applies, demote to `auto` if true, else
   * `default`.
   */
  canAutoClassifierRun?: boolean
  /**
   * densable 2.1.248 #1 rrn `...o&&{restricted:o}`
   */
  restricted?: boolean
  /**
   * official tke / blockReadsOutsideWorkingDirectories — refuse file-tool
   * reads outside working directories when the setting is on.
   */
  blockReadsOutsideWorkingDirectories?: boolean
  /**
   * official permissions.blockWritesOutsideWorkingDirectories — refuse file-tool
   * writes outside working directories (and to settings/.json files) in every mode.
   */
  blockWritesOutsideWorkingDirectories?: boolean
  /**
   * densable 2.1.283 `servedCall` — CCR/remote served permission context
   * (`servedCall:!0` @200392185). yBt skips DualInk first-ask; lL xa second
   * arg; outside-read deny→ask + circuitBreaker:"outsideReadsBlocked"; KDt
   * skips implicit allows. Do not invent the CCR producer (honorLocalRules /
   * launchDir).
   */
  servedCall?: boolean
  /**
   * densable 2.1.283 `trustedNetworkDirectories` — flagSettings mapped-drive
   * aliases (`Ier` @190949411). Key = additionalDirectory; value = `[drive, unc]`.
   */
  trustedNetworkDirectories?: Map<string, readonly string[]>
  /**
   * densable W — `--tools` provided, not a preset, keeps zero tools.
   * Session takes no built-in tools and none from plugins either.
   */
  builtInToolsDisabled?: boolean
  /**
   * #379 SEA `toolsKeptByLaunchList`: frozen list of tool names kept by `--tools`
   * at launch (when `--tools` is not a preset / `preset:default`).
   */
  toolsKeptByLaunchList?: readonly string[]
  /**
   * #206 SEA `pollEventDeliveryGuard`: guards against replacing/merging
   * command-scoped allow rules during poll-event delivery.
   */
  pollEventDeliveryGuard?: boolean
}>

export const getEmptyToolPermissionContext: () => ToolPermissionContext =
  () => ({
    mode: 'default',
    additionalWorkingDirectories: new Map(),
    alwaysAllowRules: {},
    alwaysDenyRules: {},
    alwaysAskRules: {},
    isBypassPermissionsModeAvailable: true,
    // Official 2.1.x: empty map so control-channel overrides can merge cleanly.
    mcpPermissionModeOverrides: {},
    trustedNetworkDirectories: new Map(),
  })

export type CompactProgressEvent =
  | {
      type: 'hooks_start'
      hookType: 'pre_compact' | 'post_compact' | 'session_start'
    }
  | { type: 'compact_start'; hintText?: string | null }
  | { type: 'compact_end' }

export type UntilHooksEndStack = {
  readonly disposed: boolean
  use<T extends { [Symbol.dispose](): void } | null | undefined>(value: T): T
  defer(onDispose: () => void): void
  move(): UntilHooksEndStack
  dispose(): void
  [Symbol.dispose](): void
}

/**
 * Create a `DisposableStack`-compatible cleanup stack for `ToolUseContext.untilHooksEnd`.
 * Works identically under both Bun and Node.js runtimes.
 */
export function createUntilHooksEndStack(): UntilHooksEndStack {
  let disposed = false
  let callbacks: Array<() => void> = []

  const stack: UntilHooksEndStack = {
    get disposed() {
      return disposed
    },
    use<T extends { [Symbol.dispose](): void } | null | undefined>(
      value: T,
    ): T {
      if (disposed) {
        throw new ReferenceError('Cannot add resources to a disposed stack')
      }
      if (value != null) {
        callbacks.push(() => value[Symbol.dispose]())
      }
      return value
    },
    defer(onDispose: () => void): void {
      if (disposed) {
        throw new ReferenceError('Cannot defer callbacks on a disposed stack')
      }
      callbacks.push(onDispose)
    },
    move(): UntilHooksEndStack {
      if (disposed) {
        throw new ReferenceError('Cannot move a disposed stack')
      }
      const moved = createUntilHooksEndStack()
      const owned = callbacks
      callbacks = []
      disposed = true
      for (const fn of owned) {
        moved.defer(fn)
      }
      return moved
    },
    dispose(): void {
      if (disposed) return
      disposed = true
      const toRun = callbacks.splice(0).reverse()
      for (const fn of toRun) {
        try {
          fn()
        } catch {
          // Best-effort cleanup matching DisposableStack error isolation for temp artifacts
        }
      }
    },
    [Symbol.dispose](): void {
      stack.dispose()
    },
  }
  return stack
}

export type ToolUseContext = {
  options: {
    commands: Command[]
    debug: boolean
    mainLoopModel: string
    /**
     * densable 2.1.247 s.options.fallbackModel — first-call 404 fallback
     * for sub-agent query(). string or settings array (flattened).
     */
    fallbackModel?: string | string[]
    tools: Tools
    verbose: boolean
    thinkingConfig: ThinkingConfig
    mcpClients: MCPServerConnection[]
    mcpResources: Record<string, ServerResource[]>
    isNonInteractiveSession: boolean
    agentDefinitions: AgentDefinitionsResult
    maxBudgetUsd?: number
    /** Custom system prompt that replaces the default system prompt */
    customSystemPrompt?: string
    /** Additional system prompt appended after the main system prompt */
    appendSystemPrompt?: string
    /**
     * Official --append-subagent-system-prompt. Appended to Task-tool
     * subagent system prompts (and nested) when
     * CLAUDE_CODE_ENABLE_APPEND_SUBAGENT_PROMPT is set.
     */
    appendSubagentSystemPrompt?: string
    /** Override querySource for analytics tracking */
    querySource?: QuerySource
    /**
     * densable 2.1.219 #6 — `--forward-subagent-text`: forward subagent
     * text/thinking (not only tool_use/tool_result) as agent_progress so
     * stream-json consumers see nested depth-2+ assistant/user with
     * parent_tool_use_id. Propagated into nested Task-tool agents.
     */
    forwardSubagentText?: boolean
    /** Optional callback to get the latest tools (e.g., after MCP servers connect mid-query) */
    refreshTools?: () => Tools
    /**
     * densable 2.1.289 refreshMcpClients. query() after PostToolBatch
     * replaces options.mcpClients so newly-connected MCP clients are
     * visible on the next turn. Gold `ev`: refreshMcpClients?.() ??
     * getMcp?.().clients ?? options.mcpClients.
     */
    refreshMcpClients?: () => MCPServerConnection[]
    /**
     * @internal TEST-ONLY ESCAPE HATCH. MUST remain undefined in production.
     *
     * Allows non-bundled unit-test harnesses to exercise the background
     * forked slash command path that production assistant mode gates behind
     * `feature('KAIROS')`. Still requires `AppState.kairosEnabled`. This
     * field is constructed in-process by trusted application code only;
     * no external surface (MCP, plugin, slash command, network) writes to
     * `ToolUseContext.options`. Setting this true outside a test bypasses
     * the KAIROS feature flag; `processSlashCommand` rejects this flag
     * outside `NODE_ENV=test`.
     */
    allowBackgroundForkedSlashCommands?: boolean
    /**
     * densable 2.1.221 `modelScheduledOrigin` — set when expanding a prompt
     * skill from a scheduled/cron/loop fire. Skills (e.g. `/loop`) skip
     * tengu_loop_command analytics and clearLoopEnded when this is true.
     */
    modelScheduledOrigin?: boolean
    /**
     * densable `isSkillPreload` — skill content preload path; same analytics
     * skip as modelScheduledOrigin for `/loop`.
     */
    isSkillPreload?: boolean
    /**
     * densable `readOnlySkillLoad` — Skill tool passes this on coordinator
     * main (`IQ`). Le loads the body without fork/hooks/grants/shell.
     */
    readOnlySkillLoad?: boolean
    /**
     * densable `promptShellHandOff` collector. Skill prompt shell expansion
     * pushes `{tool, command}` here when the skill has no dedicated agent.
     */
    promptShellHandOff?: Array<{ tool: string; command: string }>
    /**
     * Official toolAliases — SDK-renamed tools. leftover Ld walks this
     * map before findToolByName so resume does not miss a renamed tool.
     */
    toolAliases?: Record<string, string>
    /**
     * densable Fl / pe — omitClaudeMd kept only managed policy CLAUDE.md.
     * Nested memory inject filters to type==="Managed" when this is set.
     */
    managedInstructionsOnly?: boolean
    /**
     * densable 2.1.222 #6 — sticky MCP attribution stamps set by MCP tool
     * `call` wrap. Captured + cleared at next main/subagent API request so
     * only requests that consumed that server's tool results attribute cost.
     */
    activeMcpServer?: string
    activeMcpTool?: string
    /**
     * densable `options.activeSkill`. Skill tool sets this before
     * processPromptSlashCommand. Coordinator main thread with it set loads
     * the skill body read-only; user slash leaves it unset and gets the
     * worker delegation summary.
     */
    activeSkill?: string
    /**
     * densable `messageClientPlatform` — remote/SDK client platform string
     * from QueuedCommand.clientPlatform.
     */
    messageClientPlatform?: string
    /**
     * densable `s.options.settingsHooksOff` — policy `disableAllHooks`.
     * `tool.call` passes `withoutModuleHandlers` when this is true.
     */
    settingsHooksOff?: boolean
    /**
     * densable `s.options.bareFork` — Nx skips JSON tool hooks (with
     * EndConversation and settingsHooksOff). Gold 2.1.289 only *reads*
     * this option (no CLI write site); SDK/tests set it.
     */
    bareFork?: boolean
  }
  /**
   * Official 2.1.323 #2199: prompt provenance plumbed from host/SDK turn
   * metadata so workflow agents can gate out non-human-typed prompts.
   */
  promptProvenance?: {
    isHumanTypedPrompt?: boolean
    suppressWorkflowKeyword?: boolean
    origin?: { kind?: string }
  }
  /**
   * densable `s.managedPass` — AVt stashes the managed PreToolUse pass so
   * inner PreToolUse can replay it and PostToolUse can exclude policy hooks.
   */
  managedPass?: {
    toolUseId: string
    input: unknown
    inputKey: () => string
    pass: {
      result: {
        deny?: string
        ask?: string
        allow?: boolean
        updatedInput?: Record<string, unknown>
        additionalContext?: string[]
      }
      yields: unknown[]
    }
  }
  /**
   * densable `promptShellHandOff` collector on the context root
   * (`n.promptShellHandOff`). Le always passes it; sNt only when
   * `e.agent===void 0`. nue pushes `{tool, command}` here.
   */
  promptShellHandOff?: Array<{ tool: string; command: string }>
  /** Official 2.1.332 (#2): who invoked a skill/command running inline shell commands. */
  skillInvokedBy?: 'user' | 'claude' | 'other'
  /** Official 2.1.332 (#2): metadata for the skill/command currently being rendered. */
  renderedCommand?: {
    name?: string
    source?: string
    preloadedBy?: { agentId?: string; agentType?: string }
  }
  abortController: AbortController
  /**
   * densable permission-context `scheduleTimeout` — Y7o/fpo hold timer.
   * Defaults to setTimeout/clearTimeout when omitted.
   */
  scheduleTimeout?: (fn: () => void, ms: number) => () => void
  /**
   * densable `wN` — per-session slot map. Subagents share the parent's
   * object. Design grants live at `toolState.get(DesignSessionState)`.
   */
  toolState?: import('./utils/toolState.js').ToolStateSlots
  /**
   * densable `e.taskRegistry` / `Xm` — GetTask `Po` `.get`; xSl `.all()`.
   */
  taskRegistry?: import('./utils/taskRegistry.js').TaskRegistry
  /**
   * densable `s.session` — TTe.of(s.session) / TTe.peek(session) keyed by `.root`.
   */
  session?: { readonly root: object }
  /**
   * densable 2.1.283 `forRemoteExecution` — this hasPermissionsToUseTool
   * run is for a remote agent, not the local REPL. yBt skips DualInk.
   * Dialog hosts already duck-type this field (permissionQueueBehind / xSl).
   */
  forRemoteExecution?: boolean
  /**
   * densable persist handles (official tool context `storageV5` / `credentials`).
   * Pinned createLocalFsBackend from pinStorageV5.
   */
  storageV5?: unknown
  credentials?: unknown
  /**
   * densable shouldStopBeforeNextApiCall — when true at the top of a main-thread
   * query iteration (before the next API request), query returns
   * `{ reason: 'background_requested' }` so left-arrow defer-then-fork can
   * finish the turn without starting another model call (Ki armed).
   */
  shouldStopBeforeNextApiCall?: () => boolean
  /**
   * Official 2.1.335 #84 (`chunk-872997pb.js@3693395,5485842`): per-tool-call
   * cleanup stack (`untilHooksEnd`) spanning `tool.call` and awaited
   * `PostToolUse` hooks before disposing temporary resources (such as Read's
   * extracted PDF page image `outputDir`).
   */
  untilHooksEnd?: UntilHooksEndStack
  /**
   * Official 2.1.352 (#337): Recent real user messages from the parent
   * conversation so auto mode's safety classifier can read user intent when
   * evaluating a subagent's actions (including on Bedrock, Vertex, Foundry,
   * and gateways). Omitted for read-only subagents limited to Read/Grep/Glob.
   */
  parentRecentUserMessages?: readonly Message[]
  activeTaskExecutionContext?: ActiveTaskExecutionContext
  readFileState: FileStateCache
  getAppState(): AppState
  /**
   * densable ev fallback `e.getMcp?.().clients`. Optional; REPL uses
   * refreshMcpClients instead.
   */
  getMcp?: () => { clients: MCPServerConnection[] }
  /**
   * official getProactivityLevel() — AppState.proactivityLevel.
   * Optional on leftover hosts that have not yet wired the slot.
   */
  getProactivityLevel?: () => unknown
  setAppState(f: (prev: AppState) => AppState): void
  /**
   * densable `setToolPermissionContext` — UI / mode writes. Async subagents
   * get a noop when `!shareSetAppState` (createSubagentContext).
   */
  setToolPermissionContext: (
    update:
      | ToolPermissionContext
      | ((prev: ToolPermissionContext) => ToolPermissionContext),
  ) => void
  /**
   * densable `setSessionToolPermissionContext` — session-scoped permission
   * rule writes from permission prompts. Always inherited by subagents so
   * background-agent allow/deny answers are not dropped (#8 / 2.1.234).
   * Main session: same writer as setToolPermissionContext (densable `y8r`).
   */
  setSessionToolPermissionContext: (
    update:
      | ToolPermissionContext
      | ((prev: ToolPermissionContext) => ToolPermissionContext),
  ) => void
  /**
   * Always-shared setAppState for session-scoped infrastructure (background
   * tasks, session hooks). Unlike setAppState, which is no-op for async agents
   * (see createSubagentContext), this always reaches the root store so agents
   * at any nesting depth can register/clean up infrastructure that outlives
   * a single turn. Only set by createSubagentContext; main-thread contexts
   * fall back to setAppState.
   */
  setAppStateForTasks?: (f: (prev: AppState) => AppState) => void
  /**
   * Optional handler for URL elicitations triggered by tool call errors (-32042).
   * In print/SDK mode, this delegates to structuredIO.handleElicitation.
   * In REPL mode, this is undefined and the queue-based UI path is used.
   */
  handleElicitation?: (
    serverName: string,
    params: ElicitRequestURLParams,
    signal: AbortSignal,
  ) => Promise<ElicitResult>
  /**
   * Official requestDialog (cvf / densable Bgp host).
   * Print/SDK: createPrintRequestDialog. REPL: createRequestDialog(mailbox).
   * densable doo opens permission_prompt through this when set.
   */
  requestDialog?: (
    spec: {
      kind: string
      default: unknown
      payload?: () => {
        safeParse: (v: unknown) => { success: boolean; data?: unknown }
      }
      result?: () => {
        safeParse: (v: unknown) => { success: boolean; data?: unknown }
      }
    },
    payload: unknown,
    options?: {
      signal?: AbortSignal
      queueBehind?: boolean
      place?: 'under' | 'queue'
      succeeds?: boolean
    },
  ) => Promise<unknown>
  /**
   * densable Iby — Chrome install mounts claude-in-chrome MCP.
   * Accepts a next map or an updater over the current dynamic config.
   */
  onChangeDynamicMcpConfig?: (
    next:
      | Record<string, ScopedMcpServerConfig>
      | ((
          prev: Record<string, ScopedMcpServerConfig> | undefined,
        ) => Record<string, ScopedMcpServerConfig>),
  ) => void
  setToolJSX?: SetToolJSXFn
  addNotification?: (notif: Notification) => void
  /** Append a UI-only system message to the REPL message list. Stripped at the
   *  normalizeMessagesForAPI boundary — the Exclude<> makes that type-enforced. */
  appendSystemMessage?: (
    msg: Exclude<SystemMessage, SystemLocalCommandMessage>,
  ) => void
  /** Send an OS-level notification (iTerm2, Kitty, Ghostty, bell, etc.) */
  sendOSNotification?: (opts: {
    message: string
    notificationType: string
  }) => void
  nestedMemoryAttachmentTriggers?: Set<string>
  /**
   * CLAUDE.md paths already injected as nested_memory attachments this
   * session. Dedup for memoryFilesToAttachments — readFileState is an LRU
   * that evicts entries in busy sessions, so its .has() check alone can
   * re-inject the same CLAUDE.md dozens of times.
   */
  loadedNestedMemoryPaths?: Set<string>
  /**
   * Official pendingNestedMemoryTriggers — coordinator parent queue filled by
   * subagent cleanup when CLAUDE_CODE_COORDINATOR_PROPAGATE_NESTED_MEMORY is
   * on. Drained into nestedMemoryAttachmentTriggers on the next root turn.
   */
  pendingNestedMemoryTriggers?: Set<string>
  dynamicSkillDirTriggers?: Set<string>
  /** Skill names surfaced via skill_discovery this session. Telemetry only (feeds was_discovered). */
  discoveredSkillNames?: Set<string>
  userModified?: boolean
  setInProgressToolUseIDs: (f: (prev: Set<string>) => Set<string>) => void
  /** Only wired in interactive (REPL) contexts; SDK/QueryEngine don't set this. */
  setHasInterruptibleToolInProgress?: (v: boolean) => void
  setResponseLength: (f: (prev: number) => number) => void
  /** Ant-only: push a new API metrics entry for OTPS tracking.
   *  Called by subagent streaming when a new API request starts. */
  pushApiMetricsEntry?: (ttftMs: number) => void
  setStreamMode?: (mode: SpinnerMode) => void
  /**
   * densable 2.1.214 #39 setRetryStatus / onRetryStatus — stalled API /
   * retry countdown shown on the spinner row (advisor grace uses byte lastAt).
   */
  setRetryStatus?: (
    status: import('./utils/advisorNetworkStall.js').RetryStatus | null,
  ) => void
  /**
   * densable fl / Ihr.setMode(requesting, {attempt, limit}) — spinner
   * "picking the thought back up" while max_output_tokens_recovery continues.
   */
  setOutputLimitRecovery?: (
    recovery:
      | import('./components/Spinner/statusKind.js').OutputLimitRecovery
      | null,
  ) => void
  onCompactProgress?: (event: CompactProgressEvent) => void
  setSDKStatus?: (status: SDKStatus) => void
  openMessageSelector?: () => void
  updateFileHistoryState: (
    updater: (prev: FileHistoryState) => FileHistoryState,
  ) => void
  setConversationId?: (id: UUID) => void
  agentId?: AgentId // Only set for subagents; use getSessionId() for session ID. Hooks use this to distinguish subagent calls.
  agentType?: string // Subagent type name. For the main thread's --agent type, hooks fall back to getMainThreadAgentType().
  /**
   * densable 2.1.289 gold `Ct` (`e.innerCall===!0`) — nested-in-tool call
   * (e.g. skill prompt shell expansion). Not a subagent marker; `createSubagentContext`
   * must not set this true by default. AgentTool headless formula excludes Ct.
   */
  innerCall?: boolean
  /**
   * densable 2.1.217 #5 `agentWorktree` — absolute path of the agent isolation
   * worktree when spawned with `isolation: "worktree"`. Consumed by write tools
   * (`hsr`) and shell isolation guards so shared-checkout paths are blocked even
   * if the cwd ALS override is lost.
   */
  agentWorktree?: string
  /**
   * Official isBackgroundAgent — when true, session activity passes agentId to
   * $Qn/$BQn so mainLoopRefcount is not bumped. Async agents and forked side
   * queries set this; foreground sync subagents leave it false/undefined.
   */
  isBackgroundAgent?: boolean
  /**
   * densable 2.1.222 #2 / O3 — when true, canUseTool must always be called even
   * when PreToolUse hooks auto-approve. runForkedAgent defaults true so bg
   * agent task restrictions (summaries, compaction, renames) cannot be bypassed;
   * speculation also sets it for overlay file path rewriting.
   */
  requireCanUseTool?: boolean
  /**
   * densable `hookAskFloor` @184443170 — PreToolUse hook asked AND a rule/safety
   * ask still requires the permission pipeline. NHo keeps the ask even when
   * the classifier would allow ("a classifier allow re-surfaces as this ask").
   */
  hookAskFloor?: boolean
  /**
   * densable `hookAllowVouched` — PreToolUse allow was funneled through the
   * auto-mode classifier (tengu_virtual_knuth). NHo reports `hookAllowVouch`.
   */
  hookAllowVouched?: boolean
  /**
   * Official 2.1.340 (#139) `requestHookChanged` — true when a PreToolUse or
   * PermissionRequest hook actually rewrote the tool input via `updatedInput`.
   */
  requestHookChanged?: boolean
  /**
   * densable `hookCaller` — plugin that invoked this tool on the main thread.
   * `tqn` skips the auto classifier when this is set (`plugin-origin`).
   */
  hookCaller?: string
  /**
   * densable `desktopForwardToolUseId` — SendMessage→Claude Desktop synthetic
   * tool_use id. NHo skips the classifier when this equals the current
   * toolUseID (`fastPath: desktop_forward`). Producer `Qe` is not invented;
   * tool.call always clears the stamp (gold @184489530).
   */
  desktopForwardToolUseId?: string
  /**
   * Official 2.1.328 Code Mode auto-mode verdict fields.
   * - `autoModeClassified`: set on outer REPL/Eval tool.call context when the
   *   auto-mode classifier approved the script.
   * - `autoModeScriptCheckDeferred`: set on outer REPL/Eval tool.call context
   *   when outer script classification was deferred until an inner tool call.
   * - `replScriptInner`: set on inner tool calls riding an allowed outer script
   *   verdict in auto mode.
   * - `replScriptCheckNow`: set when executor flushes a deferred outer script
   *   check through canUseTool so permissions.ts runs the classifier immediately.
   * - `replScriptAtLimit`: set on inner tool calls when the script hit the
   *   auto-mode denial limit and must not ride the outer verdict.
   */
  autoModeClassified?: boolean
  autoModeScriptCheckDeferred?: boolean
  replScriptInner?: boolean
  replScriptCheckNow?: boolean
  replScriptAtLimit?: boolean
  messages: Message[]
  /**
   * Official sameTurnToolUses — prior tool_use blocks from the same assistant
   * turn that started before this tool. StreamingToolExecutor populates this
   * when CLAUDE_CODE_AUTO_MODE_SIBLING_CONTEXT / sameTurnSiblingContext is on
   * so the auto-mode classifier can see concurrent siblings.
   */
  sameTurnToolUses?: Message[]
  /**
   * densable 2.1.218 #11 S8o sticky control plane → per-turn permission layers.
   * Host engine Me appends model / permission_mode / max_thinking_tokens /
   * flag_settings layers latched via setModel / setPermissionMode / etc.
   * Consumers (bn/qO/_Kr/obs) walk last-wins; optional so non-Host paths ignore.
   */
  permissionLayers?: Array<
    | { kind: 'model'; mainLoopModel: string }
    | { kind: 'permission_mode'; mode: string }
    | {
        kind: 'max_thinking_tokens'
        maxThinkingTokens: number | null | undefined
      }
    | { kind: 'flag_settings'; settings: Record<string, unknown> }
    | { kind: 'effort'; effort: unknown }
    | { kind: 'working_directory'; directory: string }
    | { kind: 'allowed_tools'; allowedTools: unknown }
    | { kind: string; [key: string]: unknown }
  >
  fileReadingLimits?: {
    maxTokens?: number
    maxSizeBytes?: number
  }
  globLimits?: {
    maxResults?: number
  }
  toolDecisions?: Map<
    string,
    {
      source: string
      decision: 'accept' | 'reject'
      timestamp: number
    }
  >
  queryTracking?: QueryChainTracking
  /** Callback factory for requesting interactive prompts from the user.
   * Returns a prompt callback bound to the given source name.
   * Only available in interactive (REPL) contexts. */
  requestPrompt?: (
    sourceName: string,
    toolInputSummary?: string | null,
  ) => (request: PromptRequest) => Promise<PromptResponse>
  toolUseId?: string
  criticalSystemReminder_EXPERIMENTAL?: string
  /** Langfuse root trace span for this query turn. Passed down to tool execution for observability. */
  langfuseTrace?: LangfuseSpan | null
  /** Langfuse root trace span for the outer/main agent trace. Used when subagents need to nest observations under the parent agent trace. */
  langfuseRootTrace?: LangfuseSpan | null
  /** Langfuse batch span wrapping a concurrent tool group. When set, tool observations are nested under it. */
  langfuseBatchSpan?: LangfuseSpan | null
  /** When true, preserve toolUseResult on messages even for subagents.
   * Used by in-process teammates whose transcripts are viewable by the user. */
  preserveToolUseResults?: boolean
  /** Local denial tracking state for async subagents whose setAppState is a
   *  no-op. Without this, the denial counter never accumulates and the
   *  fallback-to-prompting threshold is never reached. Mutable — the
   *  permissions code updates it in place. */
  localDenialTracking?: DenialTrackingState
  /**
   * Per-conversation-thread content replacement state for the tool result
   * budget. When present, query.ts applies the aggregate tool result budget.
   * Main thread: REPL provisions once (never resets — stale UUID keys
   * are inert). Subagents: createSubagentContext clones the parent's state
   * by default (cache-sharing forks need identical decisions), or
   * resumeAgentBackground threads one reconstructed from sidechain records.
   */
  contentReplacementState?: ContentReplacementState
  /**
   * Parent's rendered system prompt bytes, frozen at turn start.
   * Used by fork subagents to share the parent's prompt cache — re-calling
   * getSystemPrompt() at fork-spawn time can diverge (GrowthBook cold→warm)
   * and bust the cache. See forkSubagent.ts.
   */
  renderedSystemPrompt?: SystemPrompt
}

// Re-export ToolProgressData from centralized location
export type { ToolProgressData }

export type Progress = ToolProgressData | HookProgress

export type ToolProgress<P extends ToolProgressData> = {
  toolUseID: string
  data: P
  /**
   * densable 2.1.219 #6 — when reforwarding nested agent_progress, preserve
   * the nested parent's tool_use id so stream-json parent_tool_use_id chains
   * correctly at depth 2+.
   */
  parentToolUseID?: string
}

export function filterToolProgressMessages(
  progressMessagesForMessage: ProgressMessage[],
): ProgressMessage<ToolProgressData>[] {
  return progressMessagesForMessage.filter(
    (msg): msg is ProgressMessage<ToolProgressData> =>
      (msg.data as { type?: string })?.type !== 'hook_progress',
  )
}

export type ToolResult<T> = {
  data: T
  classifierContext?: string
  newMessages?: (
    | UserMessage
    | AssistantMessage
    | AttachmentMessage
    | SystemMessage
  )[]
  // contextModifier is only honored for tools that aren't concurrency safe.
  contextModifier?: (context: ToolUseContext) => ToolUseContext
  /** #1894: Context/permission layers emitted by tools (e.g. working_directory from EnterWorktreeTool). */
  contextLayers?: NonNullable<ToolUseContext['permissionLayers']>
  /** MCP protocol metadata (structuredContent, _meta) to pass through to SDK consumers */
  mcpMeta?: {
    _meta?: Record<string, unknown>
    structuredContent?: Record<string, unknown>
  }
  /**
   * densable 2.1.283 `oo.endsTurn` @ 184495149 — successful StructuredOutput
   * (and MCP `_meta["claude/endTurn"]`) ask query not to recurse.
   */
  endsTurn?: boolean
  /**
   * Official 2.1.331 cross-process sidecar frame result returned alongside `data`
   * by a remote native-tool runner.
   */
  subagentFrameResult?: unknown
  /**
   * Official 2.1.331 freshness predicate for `subagentFrameResult`. When
   * provided and it resolves to `false` (or throws), the frame result is
   * considered stale and omitted from tool results / MCP `_meta`.
   */
  subagentFrameResultHolds?: () => boolean | Promise<boolean>
  /**
   * Official 2.1.331 structured output payload emitted by SyntheticOutputTool.
   */
  structured_output?: unknown
}

export type ToolCallProgress<P extends ToolProgressData = ToolProgressData> = (
  progress: ToolProgress<P> | { type: string; [key: string]: unknown },
) => void

// Type for any schema that outputs an object with string keys
export type AnyObject = z.ZodType<{ [key: string]: unknown }>

/**
 * Checks if a tool matches the given name (primary name or alias).
 */
export function toolMatchesName(
  tool: { name: string; aliases?: string[] },
  name: string,
): boolean {
  return tool.name === name || (tool.aliases?.includes(name) ?? false)
}

/**
 * Finds a tool by name or alias from a list of tools.
 *
 * Exact primary-name matches always win over aliases so an older alias cannot
 * shadow a different tool that is actually named that identifier.
 */
export function findToolByName(tools: Tools, name: string): Tool | undefined {
  return (
    tools.find(t => t.name === name) ??
    tools.find(t => toolMatchesName(t, name))
  )
}

/**
 * densable `jh` — batch-tool duck type used by tHr / QOs.
 * A batch tool expands one tool_use into per-entry synthetics (`id_0`, `id_1`).
 */
export type BatchTool = Tool & {
  underlyingV1ToolName: string
  entryFieldName: string
  perEntryHookInputs: (input: unknown) => {
    v1Tool: Tool
    entries: unknown[]
  }
  reassemble: (inputs: unknown[]) => unknown
}

/** densable `jh` */
export function isBatchTool(tool: Tool): tool is BatchTool {
  const t = tool
  return (
    typeof t.underlyingV1ToolName === 'string' &&
    typeof t.entryFieldName === 'string' &&
    typeof t.perEntryHookInputs === 'function' &&
    typeof t.reassemble === 'function'
  )
}

function hasSameMcpToolIdentity(a: Tool, b: Tool): boolean {
  return (
    a.mcpInfo !== undefined &&
    b.mcpInfo !== undefined &&
    a.mcpInfo.serverName === b.mcpInfo.serverName &&
    a.mcpInfo.toolName === b.mcpInfo.toolName
  )
}

function describeToolIdentity(tool: Tool): string {
  if (tool.mcpInfo) {
    return `MCP(${tool.mcpInfo.serverName}/${tool.mcpInfo.toolName})`
  }
  return `built-in(${tool.name})`
}

/**
 * Deduplicates tools by primary name while rejecting conflicting implementations.
 *
 * Duplicate entries are only tolerated when they point at the same tool object,
 * or when they are the same MCP logical tool surfaced through multiple merge
 * paths (same serverName + toolName).
 */
export function dedupeToolsByName(tools: Tools): Tool[] {
  const deduped: Tool[] = []
  const seen = new Map<string, Tool>()

  for (const tool of tools) {
    const existing = seen.get(tool.name)
    if (!existing) {
      seen.set(tool.name, tool)
      deduped.push(tool)
      continue
    }

    if (existing === tool || hasSameMcpToolIdentity(existing, tool)) {
      continue
    }

    throw new Error(
      `Conflicting tools share primary name "${tool.name}": ${describeToolIdentity(existing)} vs ${describeToolIdentity(tool)}`,
    )
  }

  return deduped
}

export type Tool<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = {
  /**
   * Optional aliases for backwards compatibility when a tool is renamed.
   * The tool can be looked up by any of these names in addition to its primary name.
   */
  aliases?: string[]
  /**
   * One-line capability phrase used by SearchExtraTools for keyword matching.
   * Helps the model find this tool via keyword search when it's deferred.
   * 3–10 words, no trailing period.
   * Prefer terms not already in the tool name (e.g. 'jupyter' for NotebookEdit).
   */
  searchHint?: string
  /**
   * Official 2.1.331 guidance string explaining when to choose this tool over alternatives.
   */
  readonly whenToUse?: string
  /**
   * densable 2.1.248 #1 Unt — official `enablesCodeExecution:!0` on
   * Bash / PowerShell / REPL / Monitor / CronCreate / Workflow / RemoteTrigger.
   */
  enablesCodeExecution?: boolean
  /**
   * densable `jh` batch-tool fields. When all four are set, normalize `tHr`
   * merges per-entry `tool_result` ids (`${id}_0`) back onto the parent.
   */
  underlyingV1ToolName?: string
  entryFieldName?: string
  perEntryHookInputs?(input: z.infer<Input>): {
    v1Tool: Tool
    entries: unknown[]
  }
  reassemble?(inputs: unknown[]): unknown
  /**
   * Official 2.1.331 `Tool.create(deps)` — explicit dependency-injected tool
   * instance factory that runs without ALS or a full host `ToolUseContext`.
   */
  create?(deps: ToolDeps): ToolInstance<Input, Output, P>
  call(
    args: z.infer<Input>,
    context: ToolUseContext,
    canUseTool: CanUseToolFn,
    parentMessage: AssistantMessage,
    onProgress?: ToolCallProgress<P>,
    opts?: ToolCallExecutionOptions,
  ): Promise<ToolResult<Output>>
  description(
    input: z.infer<Input>,
    options: {
      isNonInteractiveSession: boolean
      toolPermissionContext: ToolPermissionContext
      tools: Tools
    },
  ): Promise<string>
  readonly inputSchema: Input
  // Type for MCP tools that can specify their input schema directly in JSON Schema format
  // rather than converting from Zod schema
  readonly inputJSONSchema?: ToolInputJSONSchema
  // Optional because TungstenTool doesn't define this. TODO: Make it required.
  // When we do that, we can also go through and make this a bit more type-safe.
  outputSchema?: z.ZodType<unknown>
  /**
   * Official 2.1.331 cross-process wire output schema validated by
   * `dispatchRemoteNativeToolCall` before hydrating with `fromAnotherProcess`.
   */
  outputSchemaAcrossProcesses?: z.ZodType<unknown>
  /**
   * Official 2.1.331 host-side hydration hook invoked after validating a remote
   * native tool's cross-process result.
   */
  fromAnotherProcess?(
    data: Output,
    input: z.infer<Input>,
    opts?: ToolCallExecutionOptions,
    model?: string,
    agentId?: AgentId,
  ): {
    data?: Output
    newMessages?: ToolResult<Output>['newMessages']
  }
  restoreTransientForRemap?(original: Output, rewritten: Output): Output
  inputsEquivalent?(a: z.infer<Input>, b: z.infer<Input>): boolean
  /**
   * densable 2.1.235 #12 — when true for this input, hosts must omit the
   * persistent "don't ask again" affordance and accept-path must strip
   * whole-tool allow grants (see stripWholeToolGrantsForAsk).
   */
  suppressesAlwaysAllowRule?(input: z.infer<Input>): boolean
  /**
   * Official 2.1.323 #2173: when true for this input, a whole-tool allow rule
   * must not skip asking for permission (e.g., externally visible Artifact
   * updates or unverified audience checks).
   */
  ignoresWholeToolAllowRule?(input: unknown): boolean
  isConcurrencySafe(input: z.infer<Input>): boolean
  isEnabled(): boolean
  isReadOnly(input: z.infer<Input>): boolean
  /** Defaults to false. Only set when the tool performs irreversible operations (delete, overwrite, send). */
  isDestructive?(input: z.infer<Input>): boolean
  /**
   * What should happen when the user submits a new message while this tool
   * is running.
   *
   * - `'cancel'` — stop the tool and discard its result
   * - `'block'`  — keep running; the new message waits
   *
   * Defaults to `'block'` when not implemented.
   */
  interruptBehavior?(): 'cancel' | 'block'
  /**
   * Returns information about whether this tool use is a search or read operation
   * that should be collapsed into a condensed display in the UI. Examples include
   * file searching (Grep, Glob), file reading (Read), and bash commands like find,
   * grep, wc, etc.
   *
   * Returns an object indicating whether the operation is a search or read operation:
   * - `isSearch: true` for search operations (grep, find, glob patterns)
   * - `isRead: true` for read operations (cat, head, tail, file read)
   * - `isList: true` for directory-listing operations (ls, tree, du)
   * - All can be false if the operation shouldn't be collapsed
   */
  isSearchOrReadCommand?(input: z.infer<Input>): {
    isSearch: boolean
    isRead: boolean
    isList?: boolean
  }
  isOpenWorld?(input: z.infer<Input>): boolean
  requiresUserInteraction?(): boolean
  isMcp?: boolean
  isLsp?: boolean
  /**
   * When true, this tool is deferred (sent with defer_loading: true) and requires
   * SearchExtraTools to be used before it can be called.
   */
  readonly shouldDefer?: boolean
  /**
   * densable ySu: in focus/brief transcript, keep the last tool_use of this
   * name per turn (plus its tool_result) as a standalone visible block rather
   * than folding it into collapsed_read_search. Used by SendUserMessage /
   * SendUserFile / Artifact — primary user-visible output channels.
   */
  readonly briefStandalone?: boolean
  /**
   * When true, this tool is never deferred — its full schema appears in the
   * initial prompt even when SearchExtraTools is enabled. For MCP tools, set via
   * `_meta['anthropic/alwaysLoad']`. Use for tools the model must see on
   * turn 1 without a SearchExtraTools round-trip.
   */
  readonly alwaysLoad?: boolean
  /**
   * densable `classifierOnly` — when present, auto-classifier deny can `flag`
   * instead of hard-block (gold `fR` / `Qie` `onBlock:"flag"`). Used by
   * SubagentHandback (`cen`).
   */
  classifierOnly?(): { onBlock: 'flag' | 'block' } | undefined
  /**
   * densable `backgrounding` — spawn/background policy hint (`never` keeps
   * the tool foreground-only). Gold SubagentHandback sets `never`; Bash
   * sets `self` (tool manages its own backgrounding).
   */
  readonly backgrounding?: 'never' | 'allow' | 'prefer' | 'self' | 'detach'
  /**
   * densable `Dy(tool)` — remote execution may name a machine via input
   * `_host`. `a9e` gates on `supported`. Gold also carries
   * `decidingInputFields` / `refusedInputFields` for remote approval shape.
   */
  readonly remoteExecution?: {
    supported?: boolean
    decidingInputFields?: string[]
    refusedInputFields?: string[]
  }
  /**
   * For MCP tools: the server and tool names as received from the MCP server (unnormalized).
   * Present on all MCP tools regardless of whether `name` is prefixed (mcp__server__tool)
   * or unprefixed (CLAUDE_AGENT_SDK_MCP_NO_PREFIX mode).
   *
   * Official 2.1.x: `effectiveMaxPermission` is the org/admin ceiling from
   * server config `toolPermissions` (`allow` | `ask` | `blocked`). `ask`
   * forces interactive approval (org_ask_ceiling); `blocked` tools are
   * stripped from the model-visible tool list.
   */
  mcpInfo?: {
    serverName: string
    toolName: string
    /**
     * densable `Dn` / `Tj` — config scope (`enterprise`/`managed` →
     * `hQ` prepend). Auth stubs put the same value on `source`.
     */
    scope?: string
    source?: string
    effectiveMaxPermission?: 'allow' | 'ask' | 'blocked'
    /**
     * densable `Dn` `...U&&{cliOwned:!0}` — config is in the CLI-owned WeakSet.
     */
    cliOwned?: boolean
    /**
     * densable `Dn` `...Z&&{accountMemory:!0}` — X2e(server, toolName).
     */
    accountMemory?: boolean
    /**
     * Official 2.1.337 #311 (`chunk-872997pb.js@2713043` `aSe`): host-supplied
     * data-flow server identity and provenance for `mcp_server.built_in: true`.
     */
    dataFlowServerGiven?: {
      type?: string
      id?: string
    }
    serverProvenance?: string
    builtIn?: boolean
    built_in?: boolean
  }
  readonly name: string
  /**
   * Maximum size in characters for tool result before it gets persisted to disk.
   * When exceeded, the result is saved to a file and Claude receives a preview
   * with the file path instead of the full content.
   *
   * Set to Infinity for tools whose output must never be persisted (e.g. Read,
   * where persisting creates a circular Read→file→Read loop and the tool
   * already self-bounds via its own limits).
   */
  maxResultSizeChars: number
  /**
   * When true, enables strict mode for this tool, which causes the API to
   * more strictly adhere to tool instructions and parameter schemas.
   * Only applied when the tengu_tool_pear is enabled.
   */
  readonly strict?: boolean
  /**
   * densable `preserveToolUseResultInSubagents` — I$ keeps managed PostToolUse
   * for this tool even when the caller is a subagent without
   * `preserveToolUseResults`.
   */
  readonly preserveToolUseResultInSubagents?: boolean

  /**
   * Called on copies of tool_use input before observers see it (SDK stream,
   * transcript, canUseTool, PreToolUse/PostToolUse hooks). Mutate in place
   * to add legacy/derived fields. Must be idempotent. The original API-bound
   * input is never mutated (preserves prompt cache). Not re-applied when a
   * hook/permission returns a fresh updatedInput — those own their shape.
   */
  backfillObservableInput?(input: Record<string, unknown>): void

  /**
   * densable coerceInput — pure reshape of raw tool_use input *before*
   * `inputSchema.safeParse`. Return null when no reshape is needed.
   * Used for legacy alias remaps and soft truncations (e.g. SendMessage
   * summary Cpr=200) so schema validation does not reject recoverable shapes.
   * Telemetry: tengu_tool_input_coerced with shapeClass.
   */
  coerceInput?(input: unknown): {
    input: z.infer<Input>
    shapeClass: string
    /** Official 2.1.328 (#493): optional note appended to the tool_result telling Claude which unread fields were ignored. */
    resultNote?: string
  } | null

  /**
   * Determines if this tool is allowed to run with this input in the current context.
   * It informs the model of why the tool use failed, and does not directly display any UI.
   * @param input
   * @param context
   */
  validateInput?(
    input: z.infer<Input>,
    context: ToolUseContext,
  ): Promise<ValidationResult>

  /**
   * Determines if the user is asked for permission. Only called after validateInput() passes.
   * General permission logic is in permissions.ts. This method contains tool-specific logic.
   * @param input
   * @param context
   */
  checkPermissions(
    input: z.infer<Input>,
    context: ToolUseContext,
  ): Promise<PermissionResult>

  /**
   * Official 2.1.331 fail-closed fallback decision when `checkPermissions`
   * throws or cannot complete (e.g. bashCommandClamp or remote native tool).
   */
  permissionCheckFailureDecision?(
    input: z.infer<Input>,
    context: ToolUseContext,
  ): PermissionResult | undefined

  /**
   * Official 2.1.331 async observable-input derivation hook.
   */
  deriveObservableInput?(
    input: z.infer<Input>,
    context: ToolUseContext,
  ): Promise<Record<string, unknown> | undefined>

  // Optional method for tools that operate on a file path
  getPath?(input: z.infer<Input>): string

  /**
   * Optional note displayed in permission prompts for this tool (e.g., Code Mode
   * REPL/Eval permission context note).
   */
  permissionNote?: (input: unknown, mode?: string) => string | undefined

  /**
   * Prepare a matcher for hook `if` conditions (permission-rule patterns like
   * "git *" from "Bash(git *)"). Called once per hook-input pair; any
   * expensive parsing happens here. Returns a closure that is called per
   * hook pattern. If not implemented, only tool-name-level matching works.
   */
  preparePermissionMatcher?(
    input: z.infer<Input>,
  ): Promise<(pattern: string) => boolean>

  prompt(options: {
    getToolPermissionContext: () => Promise<ToolPermissionContext>
    tools: Tools
    agents: AgentDefinition[]
    allowedAgentTypes?: string[]
    /** Official YHp `e` — current model for lean WebFetch prompt. */
    model?: string
    /**
     * densable 2.1.289 kLo/HJn — Agent short prompt when Ix({model, leanPrompt}).
     * Never minify-export `Ix`/`kLo`.
     */
    leanPrompt?: boolean
    delegationCostsFirst?: boolean
    delegationCostsFirstText?: string
  }): Promise<string>
  userFacingName(input: Partial<z.infer<Input>> | undefined): string
  userFacingNameBackgroundColor?(
    input: Partial<z.infer<Input>> | undefined,
  ): keyof Theme | undefined
  /**
   * Transparent wrappers (e.g. REPL) delegate all rendering to their progress
   * handler, which emits native-looking blocks for each inner tool call.
   * The wrapper itself shows nothing.
   */
  isTransparentWrapper?(): boolean
  /**
   * Returns a short string summary of this tool use for display in compact views.
   * @param input The tool input
   * @returns A short string summary, or null to not display
   */
  getToolUseSummary?(input: Partial<z.infer<Input>> | undefined): string | null
  /**
   * Returns a human-readable present-tense activity description for spinner display.
   * Example: "Reading src/foo.ts", "Running bun test", "Searching for pattern"
   * @param input The tool input
   * @returns Activity description string, or null to fall back to tool name
   */
  getActivityDescription?(
    input: Partial<z.infer<Input>> | undefined,
  ): string | null
  /**
   * Returns a compact representation of this tool use for the auto-mode
   * security classifier. Examples: `ls -la` for Bash, `/tmp/x: new content`
   * for Edit. Return '' to skip this tool in the classifier transcript
   * (e.g. tools with no security relevance). May return an object to avoid
   * double-encoding when the caller JSON-wraps the value.
   */
  toAutoClassifierInput(input: z.infer<Input>): unknown
  mapToolResultToToolResultBlockParam(
    content: Output,
    toolUseID: string,
  ): ToolResultBlockParam
  /**
   * Optional. When omitted, the tool result renders nothing (same as returning
   * null). Omit for tools whose results are surfaced elsewhere (e.g., TodoWrite
   * updates the todo panel, not the transcript).
   */
  renderToolResultMessage?(
    content: Output,
    progressMessagesForMessage: ProgressMessage<P>[],
    options: {
      style?: 'condensed'
      theme: ThemeName
      tools: Tools
      verbose: boolean
      isTranscriptMode?: boolean
      isBriefOnly?: boolean
      /** Original tool_use input, when available. Useful for compact result
       * summaries that reference what was requested (e.g. "Sent to #foo"). */
      input?: unknown
    },
  ): React.ReactNode
  /**
   * Flattened text of what renderToolResultMessage shows IN TRANSCRIPT
   * MODE (verbose=true, isTranscriptMode=true). For transcript search
   * indexing: the index counts occurrences in this string, the highlight
   * overlay scans the actual screen buffer. For count ≡ highlight, this
   * must return the text that ends up visible — not the model-facing
   * serialization from mapToolResultToToolResultBlockParam (which adds
   * system-reminders, persisted-output wrappers).
   *
   * Chrome can be skipped (under-count is fine). "Found 3 files in 12ms"
   * isn't worth indexing. Phantoms are not fine — text that's claimed
   * here but doesn't render is a count≠highlight bug.
   *
   * Optional: omitted → field-name heuristic in transcriptSearch.ts.
   * Drift caught by test/utils/transcriptSearch.renderFidelity.test.tsx
   * which renders sample outputs and flags text that's indexed-but-not-
   * rendered (phantom) or rendered-but-not-indexed (under-count warning).
   */
  extractSearchText?(out: Output): string
  /**
   * Render the tool use message. Note that `input` is partial because we render
   * the message as soon as possible, possibly before tool parameters have fully
   * streamed in.
   */
  renderToolUseMessage(
    input: Partial<z.infer<Input>>,
    options: {
      theme: ThemeName
      verbose: boolean
      commands?: Command[]
      isTranscriptMode?: boolean
      toolUseResult?: unknown
    },
  ): React.ReactNode
  /**
   * Returns true when the non-verbose rendering of this output is truncated
   * (i.e., clicking to expand would reveal more content). Gates
   * click-to-expand in fullscreen — only messages where verbose actually
   * shows more get a hover/click affordance. Unset means never truncated.
   */
  isResultTruncated?(output: Output, options?: { columns?: number }): boolean
  /**
   * densable Write stripForStorage — drop bulky update body from session
   * persistence. Omit or return input unchanged when nothing to strip.
   */
  stripForStorage?(output: Output): Output
  /**
   * Renders an optional tag to display after the tool use message.
   * Used for additional metadata like timeout, model, resume ID, etc.
   * Returns null to not display anything.
   */
  renderToolUseTag?(input: Partial<z.infer<Input>>): React.ReactNode
  /**
   * Optional. When omitted, no progress UI is shown while the tool runs.
   */
  renderToolUseProgressMessage?(
    progressMessagesForMessage: ProgressMessage<P>[],
    options: {
      tools: Tools
      verbose: boolean
      terminalSize?: { columns: number; rows: number }
      inProgressToolCallCount?: number
      isTranscriptMode?: boolean
    },
  ): React.ReactNode
  renderToolUseQueuedMessage?(): React.ReactNode
  /**
   * Optional. When omitted, falls back to <FallbackToolUseRejectedMessage />.
   * Only define this for tools that need custom rejection UI (e.g., file edits
   * that show the rejected diff).
   */
  renderToolUseRejectedMessage?(
    input: z.infer<Input>,
    options: {
      columns: number
      messages: Message[]
      style?: 'condensed'
      theme: ThemeName
      tools: Tools
      verbose: boolean
      progressMessagesForMessage: ProgressMessage<P>[]
      isTranscriptMode?: boolean
    },
  ): React.ReactNode
  /**
   * Optional. When omitted, falls back to <FallbackToolUseErrorMessage />.
   * Only define this for tools that need custom error UI (e.g., search tools
   * that show "File not found" instead of the raw error).
   */
  renderToolUseErrorMessage?(
    result: ToolResultBlockParam['content'],
    options: {
      progressMessagesForMessage: ProgressMessage<P>[]
      tools: Tools
      verbose: boolean
      isTranscriptMode?: boolean
    },
  ): React.ReactNode

  /**
   * Renders multiple parallel instances of this tool as a group.
   * @returns React node to render, or null to fall back to individual rendering
   */
  /**
   * Renders multiple tool uses as a group (non-verbose mode only).
   * In verbose mode, individual tool uses render at their original positions.
   * @returns React node to render, or null to fall back to individual rendering
   */
  renderGroupedToolUse?(
    toolUses: Array<{
      param: ToolUseBlockParam
      isResolved: boolean
      isError: boolean
      isInProgress: boolean
      progressMessages: ProgressMessage<P>[]
      result?: {
        param: ToolResultBlockParam
        output: unknown
      }
    }>,
    options: {
      shouldAnimate: boolean
      tools: Tools
      addMargin?: boolean
    },
  ): React.ReactNode | null
}

/**
 * A collection of tools. Use this type instead of `Tool[]` to make it easier
 * to track where tool sets are assembled, passed, and filtered across the codebase.
 */
export type Tools = readonly Tool[]

/**
 * densable ev(e) — current MCP clients for a query turn.
 * refreshMcpClients?.() ?? getMcp?.().clients ?? options.mcpClients
 */
export function resolveMcpClients(
  context: ToolUseContext,
): MCPServerConnection[] {
  return (
    context.options.refreshMcpClients?.() ??
    context.getMcp?.().clients ??
    context.options.mcpClients
  )
}

import { applyPendingUiInvalidations } from './utils/plugins/functionHooksModules.js'
import {
  assertNativeToolCanRunLocally,
  attachToolCreateAndRemoteRuntime,
  clearRemoteNativeToolRunners,
  consumeRemoteNativeToolLocallyChecked,
  createDefaultCanUseTool,
  createExplicitToolDeps,
  createToolCallContext,
  createToolDeps,
  dispatchRemoteNativeToolCall,
  getRemoteNativeToolCheck,
  getRemoteNativeToolRunner,
  hasRemoteNativeToolCheck,
  isDisklessForSession,
  isNativeToolDisabledInThisProcess,
  LOCAL_ONLY_NATIVE_TOOL_NAMES,
  NativeToolElsewhereError,
  type NativeToolElsewhereErrorCode,
  NeverRunsInThisProcessError,
  recordRemoteNativeToolLocallyChecked,
  registerRemoteNativeToolRunner,
  REMOTE_CHECK_DOES_NOT_DECIDE,
  type RemoteNativeToolCheck,
  type RemoteNativeToolCheckParams,
  type RemoteNativeToolResult,
  type RemoteNativeToolRunner,
  type RemoteNativeToolSession,
  isProjectedToolDeps,
  resolveToolUseContext,
  sanitizeRemoteWireText,
  type ToolCallContext,
  type ToolCallExecutionOptions,
  type ToolDeps,
  type ToolInstance,
  unregisterRemoteNativeToolRunner,
} from './utils/toolCreateRuntime.js'

export {
  assertNativeToolCanRunLocally,
  clearRemoteNativeToolRunners,
  consumeRemoteNativeToolLocallyChecked,
  createDefaultCanUseTool,
  createExplicitToolDeps,
  createToolCallContext,
  createToolDeps,
  dispatchRemoteNativeToolCall,
  getRemoteNativeToolCheck,
  getRemoteNativeToolRunner,
  hasRemoteNativeToolCheck,
  isDisklessForSession,
  isNativeToolDisabledInThisProcess,
  LOCAL_ONLY_NATIVE_TOOL_NAMES,
  NativeToolElsewhereError,
  type NativeToolElsewhereErrorCode,
  NeverRunsInThisProcessError,
  recordRemoteNativeToolLocallyChecked,
  registerRemoteNativeToolRunner,
  REMOTE_CHECK_DOES_NOT_DECIDE,
  type RemoteNativeToolCheck,
  type RemoteNativeToolCheckParams,
  type RemoteNativeToolResult,
  type RemoteNativeToolRunner,
  type RemoteNativeToolSession,
  isProjectedToolDeps,
  resolveToolUseContext,
  sanitizeRemoteWireText,
  type ToolCallContext,
  type ToolCallExecutionOptions,
  type ToolDeps,
  type ToolInstance,
  unregisterRemoteNativeToolRunner,
}

/**
 * Methods that `buildTool` supplies a default for. A `ToolDef` may omit these;
 * the resulting `Tool` always has them.
 */
type DefaultableToolKeys =
  | 'isEnabled'
  | 'isConcurrencySafe'
  | 'isReadOnly'
  | 'isDestructive'
  | 'checkPermissions'
  | 'toAutoClassifierInput'
  | 'userFacingName'

type RuntimeOverrideKeys =
  | 'create'
  | 'call'
  | 'validateInput'
  | 'checkPermissions'
  | 'permissionCheckFailureDecision'
  | 'deriveObservableInput'

type ToolDefBase<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = Omit<Tool<Input, Output, P>, DefaultableToolKeys | RuntimeOverrideKeys> &
  Partial<
    Pick<
      Tool<Input, Output, P>,
      Exclude<DefaultableToolKeys, 'checkPermissions'>
    >
  >

/**
 * Official 2.1.331 factory-style `ToolDef`: defines `create(deps) => ToolInstance`
 * for explicit dependency injection and cross-process execution without ALS.
 */
export type FactoryToolDef<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = ToolDefBase<Input, Output, P> & {
  create(deps: ToolDeps): ToolInstance<Input, Output, P>
  call?: never
  validateInput?: never
  checkPermissions?: never
  permissionCheckFailureDecision?: never
  deriveObservableInput?: never
}

/**
 * Legacy `ToolDef` providing top-level `call`/`validateInput`/`checkPermissions`.
 * `buildTool` still wraps these with `create(deps)` and cross-process runtime dispatch.
 */
export type LegacyToolDef<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = ToolDefBase<Input, Output, P> & {
  create?: never
  call: Tool<Input, Output, P>['call']
  validateInput?: Tool<Input, Output, P>['validateInput']
  checkPermissions?: Tool<Input, Output, P>['checkPermissions']
  permissionCheckFailureDecision?: Tool<
    Input,
    Output,
    P
  >['permissionCheckFailureDecision']
  deriveObservableInput?: Tool<Input, Output, P>['deriveObservableInput']
}

/**
 * Tool definition accepted by `buildTool`. Supports both the official 2.1.331
 * `create(deps)` factory contract and the legacy top-level `call` contract.
 */
export type ToolDef<
  Input extends AnyObject = AnyObject,
  Output = unknown,
  P extends ToolProgressData = ToolProgressData,
> = FactoryToolDef<Input, Output, P> | LegacyToolDef<Input, Output, P>

type AnyFactoryInstance = {
  call: (...args: never[]) => Promise<ToolResult<unknown>>
}

type InferToolInput<D> = D extends { inputSchema: infer S extends AnyObject }
  ? z.infer<S>
  : Record<string, unknown>

type InferFactoryProgress<D> = D extends {
  renderToolUseProgressMessage?: (
    msgs: ProgressMessage<infer P>[],
    ...rest: never[]
  ) => unknown
}
  ? P
  : D extends {
        create: (deps: ToolDeps) => {
          call: (args: never, callCtx: ToolCallContext<infer P>) => unknown
        }
      }
    ? unknown extends P
      ? ToolProgressData
      : P
    : ToolProgressData

type InferFactoryOutput<D> = D extends {
  create: (...args: never[]) => {
    call: (...args: never[]) => Promise<ToolResult<infer O>>
  }
}
  ? O
  : unknown

type BuiltFactoryTool<
  D extends { create: (deps: ToolDeps) => AnyFactoryInstance },
> = Omit<D, DefaultableToolKeys | RuntimeOverrideKeys> & {
  [K in Exclude<DefaultableToolKeys, 'checkPermissions'>]-?: K extends keyof D
    ? undefined extends D[K]
      ? ToolDefaults[K]
      : D[K]
    : ToolDefaults[K]
} & {
  create: (
    deps: ToolDeps,
  ) => ToolInstance<
    D extends { inputSchema: infer S extends AnyObject } ? S : AnyObject,
    InferFactoryOutput<D>,
    InferFactoryProgress<D>
  >
  call: (
    args: InferToolInput<D>,
    context?: ToolUseContext | Partial<ToolUseContext>,
    canUseTool?: CanUseToolFn,
    parentMessage?: AssistantMessage,
    onProgress?: ToolCallProgress<InferFactoryProgress<D>>,
    opts?: ToolCallExecutionOptions,
  ) => Promise<ToolResult<InferFactoryOutput<D>>>
  validateInput: (
    input: InferToolInput<D>,
    context?: ToolUseContext,
  ) => D extends {
    create: (...args: never[]) => {
      validateInput: (...args: never[]) => infer R
    }
  }
    ? R
    : Promise<ValidationResult>
  checkPermissions: (
    input: InferToolInput<D>,
    context: ToolUseContext,
  ) => Promise<PermissionResult>
  permissionCheckFailureDecision: (
    input: InferToolInput<D> | Record<string, unknown>,
    context?: ToolUseContext,
  ) => PermissionResult | undefined
  deriveObservableInput: (
    input: InferToolInput<D>,
    context?: ToolUseContext,
  ) => Promise<Record<string, unknown> | undefined>
}

type BuiltLegacyTool<D> = Omit<
  D,
  | DefaultableToolKeys
  | 'create'
  | 'permissionCheckFailureDecision'
  | 'deriveObservableInput'
> & {
  [K in DefaultableToolKeys]-?: K extends keyof D
    ? undefined extends D[K]
      ? ToolDefaults[K]
      : D[K]
    : ToolDefaults[K]
} & {
  create: (
    deps: ToolDeps,
  ) => ToolInstance<
    D extends { inputSchema: infer S extends AnyObject } ? S : AnyObject,
    D extends { call: (...args: never[]) => Promise<ToolResult<infer O>> }
      ? O
      : unknown,
    ToolProgressData
  >
  permissionCheckFailureDecision: (
    input: InferToolInput<D> | Record<string, unknown>,
    context?: ToolUseContext,
  ) => PermissionResult | undefined
  deriveObservableInput: (
    input: InferToolInput<D>,
    context?: ToolUseContext,
  ) => Promise<Record<string, unknown> | undefined>
}

/**
 * Type-level spread mirroring `buildTool(def)`. Preserves concrete input/output/
 * progress inference for both `create(deps)` factory tools and legacy tools.
 */
type BuiltTool<D> = D extends {
  create: (deps: ToolDeps) => AnyFactoryInstance
}
  ? BuiltFactoryTool<D>
  : BuiltLegacyTool<D>

/**
 * Build a complete `Tool` from a partial definition, filling in safe defaults
 * for the commonly-stubbed methods and attaching the official 2.1.331
 * `create(deps)` + cross-process native-tool runtime (`vn(e)`).
 *
 * Defaults (fail-closed where it matters):
 * - `isEnabled` → `true`
 * - `isConcurrencySafe` → `false` (assume not safe)
 * - `isReadOnly` → `false` (assume writes)
 * - `isDestructive` → `false`
 * - `checkPermissions` → `{ behavior: 'allow', updatedInput }` (defer to general permission system)
 * - `toAutoClassifierInput` → `''` (skip classifier — security-relevant tools must override)
 * - `userFacingName` → `name`
 */
const TOOL_DEFAULTS = {
  isEnabled: () => true,
  isConcurrencySafe: (_input?: unknown) => false,
  isReadOnly: (_input?: unknown) => false,
  isDestructive: (_input?: unknown) => false,
  checkPermissions: (
    input: { [key: string]: unknown },
    _ctx?: ToolUseContext,
  ): Promise<PermissionResult> =>
    Promise.resolve({ behavior: 'allow', updatedInput: input }),
  toAutoClassifierInput: (_input?: unknown) => '',
  userFacingName: (_input?: unknown) => '',
}

// The defaults type is the ACTUAL shape of TOOL_DEFAULTS (optional params so
// both 0-arg and full-arg call sites type-check — stubs varied in arity and
// tests relied on that), not the interface's strict signatures.
type ToolDefaults = typeof TOOL_DEFAULTS

// D infers the concrete object-literal type from the call site. The
// constraint provides contextual typing for method parameters; `any` in
// constraint position is structural and never leaks into the return type.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyToolDef = ToolDef<any, any, any>

/**
 * densable `eDr.get()?.flushInvalidations()` / `cxr()` — flush pending
 * `$.ui.invalidate(...)` entries (e.g. `tool.describe`, `tool.list`).
 */
export function flushToolUiInvalidations(
  handlers: Partial<Record<string, () => void>> = {},
): string[] {
  return applyPendingUiInvalidations(handlers)
}

export function buildTool<D extends AnyToolDef>(def: D): BuiltTool<D> {
  // Do NOT object-spread `def`: tools often define `get outputSchema()` (and
  // similar) that close over sibling lazySchema factories. Spreading invokes
  // getters immediately, which re-enters incomplete modules under circular
  // imports (AgentTool ↔ agentToolUtils) and TDZs exports like
  // agentToolResultSchema. Copy property descriptors so getters stay lazy.
  const built = {
    ...TOOL_DEFAULTS,
    userFacingName: () => def.name,
  }
  Object.defineProperties(built, Object.getOwnPropertyDescriptors(def))
  attachToolCreateAndRemoteRuntime(def, built)
  return built as BuiltTool<D>
}

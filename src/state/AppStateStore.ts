import type { Notification } from 'src/context/notifications.js'
import type { TodoList } from 'src/utils/todo/types.js'
import type { BridgePermissionCallbacks } from '../bridge/bridgePermissionCallbacks.js'
import type { Command } from '../commands.js'
import type { ChannelPermissionCallbacks } from '../services/mcp/channelPermissions.js'
import type { ElicitationRequestEvent } from '../services/mcp/elicitationHandler.js'
import type {
  MCPServerConnection,
  ServerResource,
  ServerResourceTemplate,
  SuppressedPluginMcpServer,
} from '../services/mcp/types.js'
import { getPromptSuggestionEnabledChecker } from './promptSuggestionProvider.js'
import {
  getEmptyToolPermissionContext,
  type Tool,
  type ToolPermissionContext,
} from '../Tool.js'
import type { TaskState } from '../tasks/types.js'
import type { AgentColorName } from 'src/tools/AgentTool/agentColorManager.js'
import type { AgentDefinitionsResult } from 'src/tools/AgentTool/loadAgentsDir.js'
import type { AllowedPrompt } from 'src/tools/ExitPlanModeTool/ExitPlanModeV2Tool.js'
import type { AgentId } from '../types/ids.js'
import type { Message, UserMessage } from '../types/message.js'
import type { LoadedPlugin, PluginError } from '../types/plugin.js'
import type { DeepImmutable } from '../types/utils.js'
import type {
  EffortValue,
  SessionEffortTag,
  SettingsEffortTable,
} from '../utils/effort.js'
import type { FileHistoryState } from '../utils/fileHistory.js'
import type { REPLHookContext } from '../utils/hooks/postSamplingHooks.js'
import type { SessionHooksState } from '../utils/hooks/sessionHooks.js'
import type { ModelSetting } from '../utils/model/model.js'
import type { DenialTrackingState } from '../utils/permissions/denialTracking.js'
import type { PermissionMode } from '../utils/permissions/PermissionMode.js'
import { getGlobalConfig } from '../utils/config.js'
import {
  isBareMode,
  isEnvDefinedFalsy,
  isEnvTruthy,
} from '../utils/envUtils.js'
import { getInitialSettings } from '../utils/settings/settings.js'
import type { SettingsJson } from '../utils/settings/types.js'
import { shouldEnableThinkingByDefault } from '../utils/thinking.js'
import type { PipeIpcState } from '../utils/pipeTransport.js'
import type { Store } from './store.js'

/**
 * densable 2.1.289 AppState.liveReplicas. Official default state sets
 * workingCopyPath / settleFileChange / liveFileEnded / pushHeldSaves /
 * heldSavesExitCleanup to void 0, and the 2.1.289 binary never reads them.
 * Structure is 1:1; do not assign hosts.
 */
export type LiveReplicasState = {
  replicas: Map<string, unknown>
  unanswered: Map<string, unknown>
  unavailable: Map<string, unknown>
  tooOld: Set<string>
  cloudUnserved: Set<string>
  opening: Map<string, unknown>
  binding: Map<string, unknown>
  transport: undefined
  engine: undefined
  renderLevel: undefined
  headMoved: undefined
  workingCopyPath: undefined
  settleFileChange: undefined
  liveFileEnded: undefined
  pushHeldSaves: undefined
  heldSavesExitCleanup: undefined
}

export function createEmptyLiveReplicas(): LiveReplicasState {
  return {
    replicas: new Map(),
    unanswered: new Map(),
    unavailable: new Map(),
    tooOld: new Set(),
    cloudUnserved: new Set(),
    opening: new Map(),
    binding: new Map(),
    transport: undefined,
    engine: undefined,
    renderLevel: undefined,
    headMoved: undefined,
    workingCopyPath: undefined,
    settleFileChange: undefined,
    liveFileEnded: undefined,
    pushHeldSaves: undefined,
    heldSavesExitCleanup: undefined,
  }
}

export type CompletionBoundary =
  | { type: 'complete'; completedAt: number; outputTokens: number }
  | { type: 'bash'; command: string; completedAt: number }
  | { type: 'edit'; toolName: string; filePath: string; completedAt: number }
  | {
      type: 'denied_tool'
      toolName: string
      detail: string
      completedAt: number
    }

export type SpeculationResult = {
  messages: Message[]
  boundary: CompletionBoundary | null
  timeSavedMs: number
}

export type SpeculationState =
  | { status: 'idle' }
  | {
      status: 'active'
      id: string
      abort: () => void
      startTime: number
      messagesRef: { current: Message[] } // Mutable ref - avoids array spreading per message
      writtenPathsRef: { current: Set<string> } // Mutable ref - relative paths written to overlay
      boundary: CompletionBoundary | null
      suggestionLength: number
      toolUseCount: number
      isPipelined: boolean
      contextRef: { current: REPLHookContext }
      pipelinedSuggestion?: {
        text: string
        promptId: 'user_intent' | 'stated_intent'
        generationRequestId: string | null
      } | null
    }

export const IDLE_SPECULATION_STATE: SpeculationState = { status: 'idle' }

export type FooterItem =
  | 'tasks'
  | 'tmux'
  | 'bagel'
  | 'teams'
  | 'bridge'
  | 'companion'

export type UIAppState = DeepImmutable<{
  statusLineText: string | undefined
  expandedView: 'none' | 'tasks' | 'teammates'
  /**
   * densable 2.1.239 `replTab` — convo | diff. Fullscreen sidebar when
   * `tengu_willow_crate` is on; default convo.
   */
  replTab: 'convo' | 'diff'
  /**
   * densable `panelFileView` — clicked file detail inside the side panel
   * (2.1.335 #3 / 2.1.337 #375, #383).
   * Toggle/reset always clear this to null.
   */
  panelFileView: {
    path: string
    line?: number
    returnTo?: 'closed' | 'diff'
    hasKeys?: boolean
  } | null
  /**
   * densable `diffPanelVisible` (`ruo`/`auo`) — toast-hold latch while
   * the Obe panel is mounted. Distinct from `replTab`.
   */
  diffPanelVisible: boolean
  /**
   * densable `paneHoldsToasts` — toast-hold latch while a shown pane has
   * `holdToasts` and placements>0 (`FFr`/`usePaneToastHold`). Distinct from
   * `diffPanelVisible`; gold `Pte` ORs both.
   */
  paneHoldsToasts: boolean
  selectedIPAgentIndex: number
  // CoordinatorTaskPanel selection: -1 = pill, 0 = main, 1..N = agent rows.
  // AppState (not local) so the panel can read it directly without prop-drilling
  // through PromptInput → PromptInputFooter.
  coordinatorTaskIndex: number
  /**
   * densable idleTeammatesExpanded — when false, G7 collapses idle rows past
   * cIa=3 into a single idle_summary panel row.
   */
  idleTeammatesExpanded: boolean
  viewSelectionMode: 'none' | 'selecting-agent' | 'viewing-agent'
  /**
   * densable 2.1.234 `queueEditIndex` — index into editable queued commands
   * when ↑/↓ selects a still-queued entry for edit. Esc clears this without
   * interrupting the turn (#20).
   */
  queueEditIndex: number | null
  // Which footer pill is focused (arrow-key navigation below the prompt).
  // Lives in AppState so pill components rendered outside PromptInput
  // (CompanionSprite in REPL.tsx) can read their own focused state.
  footerSelection: FooterItem | null
  // Remote session URL for --remote mode (shown in footer indicator)
  remoteSessionUrl: string | undefined
  // Remote session WS state (`claude assistant` viewer). 'connected' means the
  // live event stream is open; 'reconnecting' = transient WS drop, backoff
  // in progress; 'disconnected' = permanent close or reconnects exhausted.
  remoteConnectionStatus:
    | 'connecting'
    | 'connected'
    | 'reconnecting'
    | 'disconnected'
  // `claude assistant`: count of background tasks (Agent calls, teammates,
  // workflows) running inside the REMOTE daemon child. Event-sourced from
  // system/task_started and system/task_notification on the WS. The local
  // AppState.tasks is always empty in viewer mode — the tasks live in a
  // different process.
  remoteBackgroundTaskCount: number
  // Always-on bridge: env registered + session created (= "Ready")
  replBridgeConnected: boolean
  // Always-on bridge: poll loop is in error backoff (= "Reconnecting")
  replBridgeReconnecting: boolean
  // Always-on bridge: connect URL for Ready state (?bridge=envId)
  replBridgeConnectUrl: string | undefined
  // Always-on bridge: session URL on claude.ai (set when connected)
  replBridgeSessionUrl: string | undefined
  // Always-on bridge: IDs for debugging (shown in dialog when --verbose)
  replBridgeEnvironmentId: string | undefined
  replBridgeSessionId: string | undefined
  // Always-on bridge: error message when connection fails (shown in BridgeDialog)
  replBridgeError: string | undefined
  // densable 2.1.224 #22 — failure kind ("terminal" default); kept with error after auto-disable
  replBridgeErrorKind: string | undefined
  // Always-on bridge: session name set via `/remote-control <name>` (used as session title)
  replBridgeInitialName: string | undefined
  // Always-on bridge: first-time remote dialog pending (set by /remote-control command)
  showRemoteCallout: boolean
}> & {
  /**
   * densable taskDecorations — per-task custom status content from
   * settings.subagentStatusLine command (agent panel row override).
   * Excluded from DeepImmutable (plain mutable map).
   */
  taskDecorations: { [taskId: string]: { content: string } }
  notifications: {
    current: Notification | null
    queue: Notification[]
    pinned: Notification[]
  }
  // Active overlays (Select dialogs, etc.) for Escape key coordination
  activeOverlays: ReadonlySet<string>
  // Official 2.1.339 (#54) & 2.1.340 (#134): Ink-safe interactive Remote Control
  // autostart consent request with startup typeahead isolation guard.
  replBridgeStartupConsent?: ReplBridgeStartupConsentRequest | null
}

export type ReplBridgeStartupConsentGuard = {
  captureStartupTypeahead: (text: string) => void
  shouldAcceptAsPromptAnswer: (input: {
    text: string
    fromTypeaheadBuffer?: boolean
    receivedAtMs?: number
  }) => boolean
  closePrompt: () => string[]
  isPromptActive: () => boolean
  getPromptOpenedAtMs: () => number
}

export type ReplBridgeStartupConsentRequest = {
  guard: ReplBridgeStartupConsentGuard
  resolve: (accepted: boolean) => void
}

export type SessionAppState = DeepImmutable<{
  settings: SettingsJson
  verbose: boolean
  mainLoopModel: ModelSetting
  mainLoopModelForSession: ModelSetting
  isBriefOnly: boolean
  // Optional - only present when ENABLE_AGENT_SWARMS is true (for dead code elimination)
  showTeammateMessagePreview?: boolean
  /**
   * densable briefTranscript — focus-view style brief transcript (Xat + /focus).
   * Session-scoped AppState mirror of settings.briefTranscript when toggled.
   */
  briefTranscript: boolean
  toolPermissionContext: ToolPermissionContext
  spinnerTip?: string
  /** densable 2.1.247 `spinnerTipLabel` — trusted org `tip.label`; UI Et fallback `"Tip"`. */
  spinnerTipLabel?: string
  // Agent name from --agent CLI flag or settings (for logo display)
  agent: string | undefined
  // Assistant mode fully enabled (settings + GrowthBook gate + trust).
  // Single source of truth - computed once in main.tsx before option
  // mutation, consumers read this instead of re-calling isAssistantMode().
  kairosEnabled: boolean
  // Always-on bridge: desired state (controlled by /config or footer toggle)
  replBridgeEnabled: boolean
  // Always-on bridge: true when activated via /remote-control command, false when config-driven
  replBridgeExplicit: boolean
  // Outbound-only mode: forward events to CCR but reject inbound prompts/control
  replBridgeOutboundOnly: boolean
  // Always-on bridge: ingress WebSocket is open (= "Connected" - user on claude.ai)
  replBridgeSessionActive: boolean
  /**
   * densable `authChangeGeneration` default 0. `/login` increments so
   * in-flight token snapshots abort and the revive attempt-cap is bypassed.
   */
  authChangeGeneration: number
  /** densable leftover hook Gi `replBridgeSessionGroupingId:void 0`. */
  replBridgeSessionGroupingId: string | undefined
  /** densable leftover hook Gi `replBridgeSkipNextArchive:!0`. */
  replBridgeSkipNextArchive: boolean | undefined
  ultraplanLaunching?: boolean
  ultraplanSessionUrl?: string
  ultraplanPendingChoice?: { plan: string; sessionId: string; taskId: string }
  ultraplanLaunchPending?: { blurb: string }
  // Pipe IPC state — added at runtime when feature('PIPE_IPC') is enabled.
  pipeIpc?: PipeIpcState
}> & {
  // Unified task state - excluded from DeepImmutable because TaskState contains function types
  tasks: { [taskId: string]: TaskState }
  /**
   * densable `transcripts` — Xm.getTranscript / updateTranscript (`Cft`).
   */
  transcripts: {
    [taskId: string]: {
      messages: readonly Message[]
      brief?: readonly Message[]
      inProgressToolUseIDs: Set<string>
      toolWindowStartTime?: number
      turnStartTime?: number
      totalPausedMs?: number
    }
  }
  // Name → AgentId registry populated by Agent tool when `name` is provided.
  // Latest-wins on collision. Used by SendMessage to route by name.
  agentNameRegistry: Map<string, AgentId>
  /**
   * densable 2.1.225 sendMessagePins — name → confirmed SendMessage recipient.
   * Pins a prior successful send so a same-named local session cannot swap a
   * confirmed Remote Control / local peer identity mid-conversation.
   * Key is densable M3(name) (NFKC + lower + whitespace→hyphen).
   */
  sendMessagePins: {
    [normalizedName: string]: { id: string; name: string; ref: string }
  }
  /**
   * densable storedImagePaths — imageId → absolute file path for [Image #N]
   * click-to-open (ClickableImageRef / UserImageMessage). Module-level Map
   * alone does not re-render when async storeImage finishes; AppState does.
   */
  storedImagePaths: Map<number, string>
  /**
   * densable displayedMessageContent — api message id → MessageDisplay
   * transformed text for first text block (SFa when !verbose).
   */
  displayedMessageContent: { [apiMessageId: string]: string }
  // Task ID that has been foregrounded - its messages are shown in main view
  foregroundedTaskId?: string
  // Task ID of in-process teammate whose transcript is being viewed (undefined = leader's view)
  viewingAgentTaskId?: string
  /**
   * densable `runningSubagents` — Xm.takeConcurrencySlot / getConcurrentSubagents.
   */
  runningSubagents: number
  // Latest companion reaction from buddy_react API (src/buddy/companionReact.ts)
  companionReaction?: string
  // Timestamp of last /buddy pet — CompanionSprite renders hearts while recent
  companionPetAt?: number
  // TODO (ashwin): see if we can use utility-types DeepReadonly for this
  mcp: {
    /**
     * densable `clientsInitialized` — flips true after the first pending-init
     * pass (useManageMCPConnections initializeServersAsPending). gDs /
     * isMcpClientsSettled requires this === true before deferred adopt resume.
     */
    clientsInitialized: boolean
    clients: MCPServerConnection[]
    tools: Tool[]
    commands: Command[]
    resources: Record<string, ServerResource[]>
    /**
     * densable `resourceTemplates` — per-server MCP resource templates.
     * Official `rS` / `Hl` / `jn` read and clear this map.
     */
    resourceTemplates: Record<string, ServerResourceTemplate[]>
    /**
     * densable `suppressedPluginMcpServers` — plugin servers dropped as
     * duplicates of a manual/earlier plugin server. Official headless
     * connector mount reads this list.
     */
    suppressedPluginMcpServers: SuppressedPluginMcpServer[]
    /**
     * Incremented by /reload-plugins to trigger MCP effects to re-run
     * and pick up newly-enabled plugin MCP servers. Effects read this
     * as a dependency; the value itself is not consumed.
     */
    pluginReconnectKey: number
  }
  plugins: {
    enabled: LoadedPlugin[]
    disabled: LoadedPlugin[]
    commands: Command[]
    /**
     * Plugin system errors collected during loading and initialization.
     * See {@link PluginError} type documentation for complete details on error
     * structure, context fields, and display format.
     */
    errors: PluginError[]
    // Installation status for background plugin/marketplace installation
    installationStatus: {
      marketplaces: Array<{
        name: string
        status: 'pending' | 'installing' | 'installed' | 'failed'
        error?: string
      }>
      plugins: Array<{
        id: string
        name: string
        status: 'pending' | 'installing' | 'installed' | 'failed'
        error?: string
      }>
    }
    /**
     * Set to true when plugin state on disk has changed (background reconcile,
     * /plugin menu install, external settings edit) and active components are
     * stale. In interactive mode, user runs /reload-plugins to consume. In
     * headless mode, refreshPluginState() auto-consumes via refreshActivePlugins().
     */
    needsRefresh: boolean
  }
  agentDefinitions: AgentDefinitionsResult
  fileHistory: FileHistoryState
  todos: { [agentId: string]: TodoList }
  remoteAgentTaskSuggestions: { summary: string; task: string }[]
  elicitation: {
    queue: ElicitationRequestEvent[]
  }
  thinkingEnabled: boolean | undefined
  promptSuggestionEnabled: boolean
  /** densable bvr `awaySummaryEnabled` — Session recap. Absent/true = on. */
  awaySummaryEnabled?: boolean
  /** densable bvr `timestamps` / showMessageTimestamps. Default false. */
  showMessageTimestamps?: boolean
  sessionHooks: SessionHooksState
  activeGoal?: {
    condition: string
    setAt: number
    iterations: number
    tokensAtStart: number
    /** densable 2.1.239 ueu — `"restored"` on --resume picker / print. */
    origin?: string
    /** densable 2.1.234 iYp — deferral clock while bg work blocks Stop eval. */
    deferredSince?: number
    checkinCount?: number
    lastDeferralPassAt?: number
    /** densable 2.1.246 idleCheckinCount — burst cap, cleared by d9n. */
    idleCheckinCount?: number
    /** densable lastReason — Stop not_met evaluator reason (`/goal` Last check). */
    lastReason?: string
  }
  tungstenActiveSession?: {
    sessionName: string
    socketName: string
    target: string // The tmux target (e.g., "session:window.pane")
  }
  tungstenLastCapturedTime?: number // Timestamp when frame was captured for model
  tungstenLastCommand?: {
    command: string // The command string to display (e.g., "Enter", "echo hello")
    timestamp: number // When the command was sent
  }
  // Sticky tmux panel visibility — mirrors globalConfig.tungstenPanelVisible for reactivity.
  tungstenPanelVisible?: boolean
  // Transient auto-hide at turn end — separate from tungstenPanelVisible so the
  // pill stays in the footer (user can reopen) but the panel content doesn't take
  // screen space when idle. Cleared on next Tmux tool use or user toggle. NOT persisted.
  tungstenPanelAutoHidden?: boolean
  // WebBrowser tool (codename bagel): pill visible in footer
  bagelActive?: boolean
  // WebBrowser tool: current page URL shown in pill label
  bagelUrl?: string
  // WebBrowser tool: sticky panel visibility toggle
  bagelPanelVisible?: boolean
  // Artifact read consent for this conversation, by slug. Only valid while
  // artifactConsentEpoch matches the artifact store's accountEpoch.
  artifactConsentEpoch?: number
  /** densable NCo — page HTML `action:"read"` shared-read consent. */
  artifactReadConsentSlugs?: Record<string, true>
  artifactAssetReadConsentSlugs?: Record<string, true>
  artifactAssetReadHumanConsentSlugs?: Record<string, true>
  artifactOutsideOrgConsentSlugs?: Record<string, true>
  // Reserved gold maps. E() / Ktn wipe them on account or conversation
  // reset; no tip writer has landed (db / upload / handlers). Empty ≠ granted.
  artifactDbReadConsentSlugs?: Record<string, true>
  artifactDbReadHumanConsentSlugs?: Record<string, true>
  artifactAssetUploadConsentSlugs?: Record<string, true>
  artifactAssetUploadHumanConsentSlugs?: Record<string, true>
  /**
   * densable N9e / vm `frameUrls` — conversation-published artifact frames.
   * Optional; delete `mp()` reads this to stamp publishedThisSession.
   */
  frameUrls?: Record<
    string,
    { url: string; title?: string; updatedAt?: number; sessionMinted?: boolean }
  >
  artifactHandlersReadConsentSlugs?: Record<string, true>
  artifactHandlersReadHumanConsentSlugs?: Record<string, true>
  artifactHandlersWriteConsentSlugs?: Record<string, true>
  artifactHandlersWriteHumanConsentSlugs?: Record<string, true>
  /** densable N9e / Vtn — last-read artifact version by slug. */
  artifactReadVersions?: Record<string, string>
  /**
   * densable N9e JXt — observer watermarks keyed by slug, then lane
   * (`{main:""}` on empty restore).
   */
  artifactReadObservers?: Record<string, Record<string, string>>
  /** densable N9e — resumed artifact refs (`{slug, pin?}`). */
  artifactRefs?: Array<{ slug: string; pin?: string }>
  /**
   * densable 2.1.289 liveReplicas — DualInk replica store (gold AppState
   * neighbor of autoReact). Host function slots stay undefined.
   */
  liveReplicas: LiveReplicasState
  // chicago MCP session state. Types inlined (not imported from
  // @ant/computer-use-mcp/types) so external typecheck passes without the
  // ant-scoped dep resolved. Shapes match `AppGrant`/`CuGrantFlags`
  // structurally — wrapper.tsx assigns via structural compatibility. Only
  // populated when feature('CHICAGO_MCP') is active.
  computerUseMcpState?: {
    // Session-scoped app allowlist. NOT persisted across resume.
    allowedApps?: readonly {
      bundleId: string
      displayName: string
      grantedAt: number
    }[]
    // Clipboard/system-key grant flags (orthogonal to allowlist).
    grantFlags?: {
      clipboardRead: boolean
      clipboardWrite: boolean
      systemKeyCombos: boolean
    }
    // Dims-only (NOT the blob) for scaleCoord after compaction. The full
    // `ScreenshotResult` including base64 is process-local in wrapper.tsx.
    lastScreenshotDims?: {
      width: number
      height: number
      displayWidth: number
      displayHeight: number
      displayId?: number
      originX?: number
      originY?: number
    }
    // Accumulated by onAppsHidden, cleared + unhidden at turn end.
    hiddenDuringTurn?: ReadonlySet<string>
    // Which display CU targets. Written back by the package's
    // `autoTargetDisplay` resolver via `onResolvedDisplayUpdated`. Persisted
    // across resume so clicks stay on the display the model last saw.
    selectedDisplayId?: number
    // True when the model explicitly picked a display via `switch_display`.
    // Makes `handleScreenshot` skip the resolver chase chain and honor
    // `selectedDisplayId` directly. Cleared on resolver writeback (pinned
    // display unplugged → Swift fell back to main) and on
    // `switch_display("auto")`.
    displayPinnedByModel?: boolean
    // Sorted comma-joined bundle-ID set the display was last auto-resolved
    // for. `handleScreenshot` only re-resolves when the allowed set has
    // changed since — keeps the resolver from yanking on every screenshot.
    displayResolvedForApps?: string
  }
  // REPL tool VM context - persists across REPL calls for state sharing
  replContext?: {
    vmContext: import('vm').Context
    registeredTools: Map<
      string,
      {
        name: string
        description: string
        schema: Record<string, unknown>
        handler: (args: Record<string, unknown>) => Promise<unknown>
      }
    >
    console: {
      log: (...args: unknown[]) => void
      error: (...args: unknown[]) => void
      warn: (...args: unknown[]) => void
      info: (...args: unknown[]) => void
      debug: (...args: unknown[]) => void
      getStdout: () => string
      getStderr: () => string
      clear: () => void
    }
  }
  teamContext?: {
    teamName: string
    teamFilePath: string
    leadAgentId: string
    // Self-identity for swarm members (separate processes in tmux panes)
    // Note: This is different from toolUseContext.agentId which is for in-process subagents
    selfAgentId?: string // Swarm member's own ID (same as leadAgentId for leaders)
    selfAgentName?: string // Swarm member's name ('team-lead' for leaders)
    isLeader?: boolean // True if this swarm member is the team leader
    selfAgentColor?: string // Assigned color for UI (used by dynamically joined sessions)
    teammates: {
      [teammateId: string]: {
        name: string
        agentType?: string
        color?: string
        tmuxSessionName: string
        tmuxPaneId: string
        cwd: string
        worktreePath?: string
        spawnedAt: number
      }
    }
  }
  // Standalone agent context for non-swarm sessions with custom name/color
  standaloneAgentContext?: {
    name?: string
    color?: AgentColorName
    /** densable prideGradient — raw color list; 239 `tZg` is undefined so $Ir uses this as-is. */
    prideGradient?: string[]
  }
  inbox: {
    messages: Array<{
      id: string
      from: string
      text: string
      timestamp: string
      status: 'pending' | 'processing' | 'processed'
      color?: string
      summary?: string
    }>
  }
  // Worker sandbox permission requests (leader side) - for network access approval
  workerSandboxPermissions: {
    queue: Array<{
      requestId: string
      workerId: string
      workerName: string
      workerColor?: string
      host: string
      createdAt: number
    }>
    selectedIndex: number
  }
  // Pending permission request on worker side (shown while waiting for leader approval)
  pendingWorkerRequest: {
    toolName: string
    toolUseId: string
    description: string
  } | null
  // Pending sandbox permission request on worker side
  pendingSandboxRequest: {
    requestId: string
    host: string
  } | null
  promptSuggestion: {
    text: string | null
    promptId: 'user_intent' | 'stated_intent' | null
    shownAt: number
    acceptedAt: number
    generationRequestId: string | null
  }
  speculation: SpeculationState
  speculationSessionTimeSavedMs: number
  skillImprovement: {
    suggestion: {
      skillName: string
      updates: { section: string; change: string; reason: string }[]
    } | null
  }
  // Auth version - incremented on login/logout to trigger re-fetching of auth-dependent data
  authVersion: number
  // Initial message to process (from CLI args or plan mode exit)
  // When set, REPL will process the message and trigger a query.
  // densable `a.replyOnResume?{replay:!0}` — mid-turn bg fork sets replay
  // without a fresh user string; REPL strips NRR sentinel and onQuery([]).
  initialMessage:
    | {
        message: UserMessage
        clearContext?: boolean
        mode?: PermissionMode
        // Session-scoped permission rules from plan mode (e.g., "run tests", "install dependencies")
        allowedPrompts?: AllowedPrompt[]
      }
    | {
        /** densable reply-on-resume interactive consume path */
        replay: true
      }
    | null
  // Pending plan verification state (set when exiting plan mode)
  // Used by VerifyPlanExecution tool to trigger background verification
  pendingPlanVerification?: {
    plan: string
    verificationStarted: boolean
    verificationCompleted: boolean
  }
  // Denial tracking for classifier modes (YOLO, headless, etc.) - falls back to prompting when limits exceeded
  denialTracking?: DenialTrackingState
  // Fast mode
  fastMode?: boolean
  // Advisor model for server-side advisor tool (undefined = disabled).
  advisorModel?: string
  /** densable AppState.sessionEffort — `{kind:"inherit"|"default"|"level"}`. */
  sessionEffort: SessionEffortTag
  /** densable AppState.settingsEffortTable — `te()` per-model table. */
  settingsEffortTable: SettingsEffortTable
  /**
   * official AppState.proactivityLevel — leftover getProactivityLevel().
   */
  proactivityLevel?: unknown
  // densable AppState.ultracode — session multi-agent orchestration mode.
  // Orthogonal to EffortLevel; wire effort is set separately (prefer catalog top).
  ultracode?: boolean
  /**
   * densable ultrareviewOverageConfirmed — session flag after user confirms
   * Extra Usage billing for /ultrareview. Survives within a conversation but
   * must reset on /clear (fresh AppState / explicit clear) so the dialog
   * re-prompts. densable M6e / isUltrareviewOverageConfirmed.
   */
  ultrareviewOverageConfirmed: boolean
  // Always-on bridge: permission callbacks for bidirectional permission checks
  replBridgePermissionCallbacks?: BridgePermissionCallbacks
  // Channel permission callbacks — permission prompts over Telegram/iMessage/etc.
  // Races against local UI + bridge + hooks + classifier via claim() in
  // interactiveHandler.ts. Constructed once in useManageMCPConnections.
  channelPermissionCallbacks?: ChannelPermissionCallbacks
  /**
   * densable 2.1.214 endedByModel — set by EndConversation on successful end
   * (interactive path). Blocks further queries until /clear or new session.
   */
  endedByModel: boolean
  /**
   * densable ProposeGoal latch — UUID while an approval dialog is open.
   * Gold `pendingGoalProposal`; cleared in finally / stale-check.
   */
  pendingGoalProposal?: string
  /**
   * densable ebl/smw — /goal consumes this after ProposeGoal enqueue.
   */
  queuedGoalOrigin?: {
    condition: string
    origin: 'proposal_direct' | 'proposal_approved'
  }
}

export type AppState = SessionAppState & UIAppState

export type AppStateStore = Store<AppState>

/**
 * Official `vN()` @195294000 — pure session-layer default state (headless / SDK / worker core).
 * `getDefaultAppState()` (`Lot()`) spreads this and overlays TUI-only view/panel fields.
 */
export function getDefaultSessionAppState(): SessionAppState {
  // Determine initial permission mode for teammates spawned with plan_mode_required
  // Use lazy require to avoid circular dependency with teammate.ts
  /* eslint-disable @typescript-eslint/no-require-imports */
  const teammateUtils =
    require('../utils/teammate.js') as typeof import('../utils/teammate.js')
  /* eslint-enable @typescript-eslint/no-require-imports */
  const initialMode: PermissionMode =
    teammateUtils.isTeammate() && teammateUtils.isPlanModeRequired()
      ? 'plan'
      : 'default'

  return {
    settings: getInitialSettings(),
    tasks: {} as { [taskId: string]: TaskState },
    transcripts: {} as AppState['transcripts'],
    runningSubagents: 0,
    agentNameRegistry: new Map<string, AgentId>(),
    sendMessagePins: {} as AppState['sendMessagePins'],
    storedImagePaths: new Map<number, string>(),
    displayedMessageContent: {} as { [apiMessageId: string]: string },
    verbose: false,
    mainLoopModel: null as ModelSetting, // alias, full name (as with --model or env var), or null (default)
    mainLoopModelForSession: null as ModelSetting,
    isBriefOnly: false,
    // densable J7t seed via isFocusViewActive.
    briefTranscript: (() => {
      const s = getInitialSettings()
      // Lazy require avoids circular import at module init (settings ↔ AppState).
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { isFocusViewActive } =
        require('../utils/focusView.js') as typeof import('../utils/focusView.js')
      return isFocusViewActive(s.viewMode, s.briefTranscript)
    })(),
    kairosEnabled: false,
    replBridgeEnabled: false,
    replBridgeExplicit: false,
    replBridgeOutboundOnly: false,
    replBridgeSessionActive: false,
    replBridgeSkipNextArchive: undefined as boolean | undefined,
    replBridgeSessionGroupingId: undefined as string | undefined,
    authChangeGeneration: 0,
    toolPermissionContext: {
      ...getEmptyToolPermissionContext(),
      mode: initialMode,
    },
    agent: undefined as string | undefined,
    agentDefinitions: {
      activeAgents: [],
      allAgents: [],
    } as AgentDefinitionsResult,
    fileHistory: {
      snapshots: [],
      trackedFiles: new Set(),
      snapshotSequence: 0,
    } as FileHistoryState,
    mcp: {
      clientsInitialized: false,
      clients: [] as MCPServerConnection[],
      tools: [] as Tool[],
      commands: [] as Command[],
      resources: {} as Record<string, ServerResource[]>,
      resourceTemplates: {} as Record<string, ServerResourceTemplate[]>,
      suppressedPluginMcpServers: [] as SuppressedPluginMcpServer[],
      pluginReconnectKey: 0,
    },
    plugins: {
      enabled: [] as LoadedPlugin[],
      disabled: [] as LoadedPlugin[],
      commands: [] as Command[],
      errors: [] as PluginError[],
      installationStatus: {
        marketplaces: [],
        plugins: [],
      },
      needsRefresh: false,
    } as AppState['plugins'],
    todos: {} as { [agentId: string]: TodoList },
    remoteAgentTaskSuggestions: [] as { summary: string; task: string }[],
    elicitation: {
      queue: [] as ElicitationRequestEvent[],
    },
    thinkingEnabled: shouldEnableThinkingByDefault(),
    promptSuggestionEnabled: (() => {
      const checker = getPromptSuggestionEnabledChecker()
      if (checker) return checker()
      const raw = process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION
      if (isEnvDefinedFalsy(raw)) return false
      if (isEnvTruthy(raw)) return true
      // Align with official shouldEnablePromptSuggestion(): GrowthBook
      // tengu_chomp_inflection defaults to false when promptSuggestion.ts is
      // not loaded yet, so fail closed unless explicitly enabled via env.
      return false
    })(),
    awaySummaryEnabled: (() => {
      const envVal = process.env.CLAUDE_CODE_ENABLE_AWAY_SUMMARY
      if (isEnvDefinedFalsy(envVal)) return false
      if (isEnvTruthy(envVal)) return true
      if (isBareMode()) return false
      return getInitialSettings().awaySummaryEnabled !== false
    })(),
    showMessageTimestamps: Boolean(
      getInitialSettings().showMessageTimestamps ??
        getGlobalConfig().showMessageTimestamps,
    ),
    sessionHooks: new Map() as SessionHooksState,
    inbox: {
      messages: [],
    } as AppState['inbox'],
    workerSandboxPermissions: {
      queue: [],
      selectedIndex: 0,
    },
    pendingWorkerRequest: null as AppState['pendingWorkerRequest'],
    pendingSandboxRequest: null as AppState['pendingSandboxRequest'],
    promptSuggestion: {
      text: null,
      promptId: null,
      shownAt: 0,
      acceptedAt: 0,
      generationRequestId: null,
    } as AppState['promptSuggestion'],
    speculation: IDLE_SPECULATION_STATE,
    speculationSessionTimeSavedMs: 0,
    skillImprovement: {
      suggestion: null,
    } as AppState['skillImprovement'],
    authVersion: 0,
    initialMessage: null as AppState['initialMessage'],
    sessionEffort: { kind: 'inherit' } as SessionEffortTag,
    settingsEffortTable: {
      default: undefined,
      legacyUserEffort: undefined,
      byModel: {},
    } as SettingsEffortTable,
    proactivityLevel: undefined as unknown,
    ultracode: false,
    // densable default ultrareviewOverageConfirmed:!1
    ultrareviewOverageConfirmed: false,
    // densable 2.1.214 EndConversation
    endedByModel: false,
    fastMode: false,
    liveReplicas: createEmptyLiveReplicas(),
  }
}

/**
 * Official `Lot()` @195642649 — interactive TUI AppState (`...vN()`, plus UI view/panel/bridge fields).
 */
export function getDefaultAppState(): AppState {
  return {
    ...getDefaultSessionAppState(),
    taskDecorations: {},
    statusLineText: undefined,
    expandedView: 'none',
    // densable defaults: replTab:"convo", panelFileView:null, diffPanelVisible:!1, paneHoldsToasts:!1
    replTab: 'convo',
    panelFileView: null,
    diffPanelVisible: false,
    paneHoldsToasts: false,
    showTeammateMessagePreview: false,
    selectedIPAgentIndex: -1,
    coordinatorTaskIndex: -1,
    idleTeammatesExpanded: false,
    viewSelectionMode: 'none',
    queueEditIndex: null,
    footerSelection: null,
    remoteSessionUrl: undefined,
    remoteConnectionStatus: 'connecting',
    remoteBackgroundTaskCount: 0,
    replBridgeConnected: false,
    replBridgeReconnecting: false,
    replBridgeConnectUrl: undefined,
    replBridgeSessionUrl: undefined,
    replBridgeEnvironmentId: undefined,
    replBridgeSessionId: undefined,
    replBridgeError: undefined,
    replBridgeErrorKind: undefined,
    replBridgeInitialName: undefined,
    showRemoteCallout: false,
    ultraplanLaunching: undefined,
    ultraplanSessionUrl: undefined,
    ultraplanPendingChoice: undefined,
    ultraplanLaunchPending: undefined,
    notifications: {
      current: null,
      queue: [],
      pinned: [],
    },
    activeOverlays: new Set<string>(),
    replBridgeStartupConsent: null,
  }
}

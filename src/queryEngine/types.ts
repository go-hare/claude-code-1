import type { Command } from '../commands.js'
import type { HostEngineLog } from '../engine/hostEngine.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import type { query } from '../query.js'
import type { MCPServerConnection } from '../services/mcp/types.js'
import type { AppState } from '../state/AppState.js'
import type { Tools, ToolUseContext } from '../Tool.js'
import type { Message, MessageOrigin } from '../types/message.js'
import type { OrphanedPermission } from '../types/textInputTypes.js'
import type { HookDeferredToolAttachment } from '../utils/attachments.js'
import type { CommandLifecycleState } from '../utils/commandLifecycle.js'
import type { FileStateCache } from '../utils/fileStateCache.js'
import type { Session } from '../utils/sessionRoot.js'
import type { TaskRegistry } from '../utils/taskRegistry.js'
import type { ThinkingConfig } from '../utils/thinking.js'
import type { ToolStateSlots } from '../utils/toolState.js'
import type { NonNullableUsage } from '@ant/model-provider'
import type {
  SDKPermissionDenial,
  SDKStatus,
} from 'src/entrypoints/agentSdkTypes.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'

export type QueryEngineConfig = {
  cwd: string
  tools: Tools
  commands: Command[]
  mcpClients: MCPServerConnection[]
  agents: AgentDefinition[]
  canUseTool: CanUseToolFn
  getAppState: () => AppState
  setAppState: (f: (prev: AppState) => AppState) => void
  initialMessages?: Message[]
  readFileCache: FileStateCache
  customSystemPrompt?: string
  appendSystemPrompt?: string
  /** Official --append-subagent-system-prompt for Task-tool subagents. */
  appendSubagentSystemPrompt?: string
  userSpecifiedModel?: string
  fallbackModel?: string
  thinkingConfig?: ThinkingConfig
  maxTurns?: number
  maxBudgetUsd?: number
  taskBudget?: { total: number }
  jsonSchema?: Record<string, unknown>
  verbose?: boolean
  replayUserMessages?: boolean
  /** Handler for URL elicitations triggered by MCP tool -32042 errors. */
  handleElicitation?: ToolUseContext['handleElicitation']
  /**
   * Official requestDialog host (print cvf) for refusal_fallback /
   * fable_overage / mcp_url_elicitation parks. Plumbed onto ToolUseContext.
   */
  requestDialog?: ToolUseContext['requestDialog']
  includePartialMessages?: boolean
  /**
   * densable `replayAcksAtRequestDispatch`. Print sets this only for CCR
   * `jV` transport + GB `tengu_ccr_replay_acks_at_request_dispatch`.
   * `Fi = includePartialMessages && (getter() ?? false)`.
   */
  replayAcksAtRequestDispatch?: () => boolean
  /**
   * densable print `refreshTools:Wi`. After Art, QE may rebuild the
   * system prompt when the live tool list identity changes.
   */
  refreshTools?: () => Tools
  /** densable print `refreshMcpClients:Mo`. */
  refreshMcpClients?: () => MCPServerConnection[]
  /** densable 2.1.219 #6 — nested subagent text/thinking on stream-json */
  forwardSubagentText?: boolean
  setSDKStatus?: (status: SDKStatus) => void
  abortController?: AbortController
  orphanedPermission?: OrphanedPermission
  /** Official JNs `F` — `$2l` attachment from resume, not a message scan. */
  deferredToolUse?: HookDeferredToolAttachment
  /** #1733 / official `keptDeferredToolNotice` — error notice returned when a deferred tool's MCP server is missing and the call is preserved. */
  keptDeferredToolNotice?: string
  /** #1733 / official `dropsUnavailableDeferredTool` — when false (default), preserve the deferred tool call in the transcript instead of dropping it. */
  dropsUnavailableDeferredTool?: boolean
  /** Official toolAliases — SDK-renamed tools for leftover Ld resume. */
  toolAliases?: Record<string, string>
  /** Official 2.1.323 #2043: true on persisted/remote transports (e.g. sdkUrl). */
  isPersistedTransport?: boolean
  /**
   * densable `wN`. Print passes one bag into every `ask()`; a missing
   * bag becomes one slot map for this engine.
   */
  toolState?: ToolStateSlots
  /** Session registry shared by print turns and side questions. */
  taskRegistry?: TaskRegistry
  /** Session credentials handle. Headless falls back to the pinned store. */
  credentials?: ToolUseContext['credentials']
  /** Optional isolated Session bound to this QueryEngine across yields and turns. */
  session?: Session
  /**
   * Snip-boundary handler: receives each yielded system message plus the
   * current mutableMessages store. Returns undefined if the message is not a
   * snip boundary; otherwise returns the replayed snip result. Injected by
   * ask() when HISTORY_SNIP is enabled so feature-gated strings stay inside
   * the gated module (keeps QueryEngine free of excluded strings and testable
   * despite feature() returning false under bun test). SDK-only: the REPL
   * keeps full history for UI scrollback and projects on demand via
   * projectSnippedView; QueryEngine truncates here to bound memory in long
   * headless sessions (no UI to preserve).
   */
  snipReplay?: (
    yieldedSystemMsg: Message,
    store: Message[],
  ) => { messages: Message[]; executed: boolean } | undefined
  /**
   * Optional lifecycle observer forwarded into the unified `HostEngine`
   * control plane (`queued` / `started` / `completed` / `cancelled` / `discarded`).
   */
  onCommandLifecycle?: (uuid: string, state: CommandLifecycleState) => void
  /**
   * Forwarded to `createHostEngine`: when false, skips the automatic
   * `notifyCommandLifecycle` mirror inside `HostEngine.emitLifecycle` so a host
   * (e.g. headless `print`) can align terminal lifecycle emission with `result`
   * / `heldBackResult` via `onCommandLifecycle`. Defaults to `true`.
   */
  mirrorCommandLifecycleToSdk?: boolean
  /**
   * Forwarded to `createHostEngine`: when true, sticky `permission_mode` is
   * latched on `HostEngine` without emitting a `permission_mode` layer
   * (e.g. headless print owns AppState mode transitions).
   */
  hostOwnsPermissionMode?: boolean
  /** Optional logger forwarded to the underlying `HostEngine`. */
  hostEngineLog?: HostEngineLog
  /**
   * Optional query loop override (defaults to `query`). Used for isolated
   * control-plane / parity testing without global module mocking.
   */
  queryFn?: typeof query
}

export type CapturedCwdScope =
  | { kind: 'scoped'; cwd: string }
  | { kind: 'exit' }

export type SubmitMessageOptions = {
  uuid?: string
  isMeta?: boolean
  skipSlashCommands?: boolean
  skipAttachments?: boolean
  skipSubmissionHooks?: boolean
  /** Official drain: seed query() stopHookActive from the SDK host. */
  stopHookActive?: boolean
  bridgeOrigin?: boolean
  /** densable 2.1.221 modelScheduledOrigin fire stamp */
  modelScheduledOrigin?: boolean
  /** densable 2.1.221 wakeupSource fire stamp */
  wakeupSource?: string
  origin?: MessageOrigin
  /** Official 2.1.323 #2199: host-provided prompt provenance for workflow gating. */
  isHumanTypedPrompt?: boolean
  suppressWorkflowKeyword?: boolean
  shouldQuery?: boolean
  /** densable 2.1.289 print task-notification coalesce hold stamp */
  queryHeldForNextTurn?: boolean
  localStdinOrigin?: boolean
  sessionChannelPersonTyped?: boolean
  hostInitiator?: unknown
  artifactCommentTurn?: unknown
  verifiedSlackHumanTurn?: boolean
  projectsUserTurn?: boolean
  hearthRelayRows?: unknown
  hearthRelayThreadTs?: unknown
  hearthRelayMessageIds?: unknown
  inlinedImagePaths?: string[]
  stampThreadState?: boolean
  pollEventDelivery?: boolean
  pollEventProvenance?: unknown[]
  pollEventDeclared?: unknown
  skipSkillPermissionReset?: boolean
  pollEmptyDispatch?: boolean
  fileAttachments?: unknown[]
  frameTiming?: { enqueuedWallMs: number }
  clientPlatform?: string
  /** densable BX `taskDelivery` — GetTask snapshot on As. */
  taskDelivery?: unknown
}

/**
 * Live state view exposed by `QueryEngine` to its internal turn-execution
 * submodules so they never back-import `../QueryEngine.js`.
 */
export type QueryEngineTurnState = {
  readonly sessionKey: object
  readonly config: QueryEngineConfig
  readonly mutableMessages: Message[]
  readonly abortController: AbortController
  permissionDenials: SDKPermissionDenial[]
  totalUsage: NonNullableUsage
  hasHandledOrphanedPermission: boolean
  hasHandledDeferredToolUse: boolean
  readonly readFileState: FileStateCache
  readonly discoveredSkillNames: Set<string>
  readonly loadedNestedMemoryPaths: Set<string>
  readonly pendingNestedMemoryTriggers: Set<string>
  readonly sessionToolState: ToolStateSlots
  readonly taskRegistry: TaskRegistry
  setModel: (model: string | null | undefined) => void
}

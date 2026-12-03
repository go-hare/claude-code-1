import type { UUID } from 'crypto'
import type { FileHistorySnapshot } from 'src/utils/fileHistory.js'
import type { ContentReplacementRecord } from 'src/utils/toolResultStorage.js'
import type { AgentId } from './ids.js'
import type { Message } from './message.js'
import type { QueueOperationMessage } from './messageQueueTypes.js'
import type { PermissionMode } from './permissions.js'

export type SerializedMessage = Message & {
  cwd: string
  userType: string
  entrypoint?: string // CLAUDE_CODE_ENTRYPOINT — distinguishes cli/sdk-ts/sdk-py/etc.
  sessionId: string
  timestamp: string
  version: string
  gitBranch?: string
  slug?: string // Session slug for files like plans (used for resume)
}

export type LogOption = {
  date: string
  messages: SerializedMessage[]
  fullPath?: string
  value: number
  created: Date
  modified: Date
  firstPrompt: string
  messageCount: number
  fileSize?: number // File size in bytes (for display)
  isSidechain: boolean
  isLite?: boolean // True for lite logs (messages not loaded)
  sessionId?: string // Session ID for lite logs
  teamName?: string // Team name if this is a spawned agent session
  agentName?: string // Agent's custom name (from /rename or swarm)
  agentColor?: string // Agent's color (from /rename or swarm)
  agentSetting?: string // Agent definition used (from --agent flag or settings.agent)
  isTeammate?: boolean // Whether this session was created by a swarm teammate
  leafUuid?: UUID // If given, this uuid must appear in the DB
  summary?: string // Optional conversation summary
  customTitle?: string // Optional user-set custom title
  /** AI-generated tab title (`ai-title` entry). Distinct from customTitle so /rename always wins. */
  aiTitle?: string
  tag?: string // Optional tag for the session (searchable in /resume)
  fileHistorySnapshots?: FileHistorySnapshot[] // Optional file history snapshots
  attributionSnapshots?: AttributionSnapshotMessage[] // Optional attribution snapshots
  contextCollapseCommits?: ContextCollapseCommitEntry[] // Ordered — commit B may reference commit A's summary
  contextCollapseSnapshot?: ContextCollapseSnapshotEntry // Last-wins — staged queue + spawn state
  gitBranch?: string // Git branch at the end of the session
  projectPath?: string // Original project directory path
  /**
   * densable 2.1.239 #17 — git worktree paths for the listing cwd.
   * Used by `cNr` so a session recorded under an own worktree is kept
   * even when its slug collides with `projectPath`.
   */
  ownWorktrees?: string[]
  /**
   * densable 2.1.223 #8 — last mid-session `/cd` relocated stamp
   * (`type:"relocated"`). When set, preferred over first-message cwd for
   * resume listing / restoreSessionMetadata cache.
   */
  relocatedCwd?: string
  prNumber?: number // GitHub PR number linked to this session
  prUrl?: string // Full URL to the linked PR
  prRepository?: string // Repository in "owner/repo" format
  artifactCount?: number // Published artifact count shown in /resume
  mode?: 'coordinator' | 'normal' // Session mode for coordinator/normal detection
  /** Official 2.1.328 (`chunk@294254613.js @491708`): persisted permission mode (`permission-mode` JSONL entry). */
  permissionMode?: PermissionMode
  /** Persisted user-selected model (`session-model` JSONL entry). */
  sessionModel?: string
  sessionKind?: string // Session kind: 'interactive' | 'bg' | 'daemon' | 'daemon-worker'
  worktreeSession?: PersistedWorktreeSession | null // Worktree state at session end (null = exited, undefined = never entered)
  /** densable currentSessionDevModsFolder — last-wins `type:"dev-mods"`. */
  devModsFolder?: string
  contentReplacements?: ContentReplacementRecord[] // Replacement decisions for resume reconstruction
  goal?: GoalState // Active goal state at session end (for resume)
  /**
   * densable 2.1.214 — session has an `ended-by-model` transcript marker
   * (EndConversation succeeded). Hydrated into AppState.endedByModel on resume.
   */
  endedByModel?: boolean
  /**
   * densable 2.1.224 #30 — last non-empty `bridge-session` pointer. Absent when
   * never connected or after clearBridgeSession tombstone (`bridgeSessionId:""`).
   * Resume force-on only when this is a non-empty string.
   */
  bridgeSessionId?: string
  bridgeLastSeq?: number
  bridgeDialogKinds?: string[]
  bridgeSessionGroupingId?: string
  bridgeNoHistoryBackfill?: boolean
  /** densable currentSessionBridgeOwnerAccountUuid via Bkn last-wins. */
  bridgeOwnerAccountUuid?: string
  /** densable currentSessionBridgeOwnerOrganizationUuid via Bkn last-wins. */
  bridgeOwnerOrganizationUuid?: string
  /** densable sessionHistorySuppressed — history-suppression last-wins / taint. */
  sessionHistorySuppressed?: boolean
  /** Official 2.1.319 (#1752): parent session ID when branched via /branch for file-history copy. */
  forkedFromSessionId?: string
  /** Official 2.1.332 (#7): true when transcript reading stopped early / was truncated. */
  readTruncated?: boolean
}

export type SummaryMessage = {
  type: 'summary'
  leafUuid: UUID
  summary: string
}

export type CustomTitleMessage = {
  type: 'custom-title'
  sessionId: UUID
  customTitle: string
}

/**
 * AI-generated session title. Distinct from CustomTitleMessage so that:
 * - User renames (custom-title) always win over AI titles in read preference
 * - reAppendSessionMetadata never re-appends AI titles (they're ephemeral/
 *   regeneratable; re-appending would clobber user renames on resume)
 * - VS Code's onlyIfNoCustomTitle CAS check only matches user titles,
 *   allowing AI to overwrite its own previous AI title but not user titles
 */
export type AiTitleMessage = {
  type: 'ai-title'
  sessionId: UUID
  aiTitle: string
}

export type LastPromptMessage = {
  type: 'last-prompt'
  sessionId: UUID
  /** densable optional when D6e writes leaf-only boundary. */
  lastPrompt?: string
  /**
   * densable D6e leafUuid — hard boundary for keepParent `/fork` snapshot.
   * null = no leaf (still explicit boundary).
   */
  leafUuid?: string | null
  /** densable D6e explicit:true — fork/rewind boundary, not a soft re-append. */
  explicit?: boolean
  /**
   * densable 2.1.227 / rewind path — last-prompt stamped with `rewound:!0` when
   * the conversation was rewound (including before the first message under
   * tengu_rewind_first_message). Resume / /tui relaunch use this + empty leaf
   * to avoid restoring a pre-first-message conversation.
   */
  rewound?: boolean
  timestamp?: string
}

/**
 * Periodic fork-generated summary of what the agent is currently doing.
 * Written every min(5 steps, 2min) by forking the main thread mid-turn so
 * `claude ps` can show something more useful than the last user prompt
 * (which is often "ok go" or "fix it").
 */
export type TaskSummaryMessage = {
  type: 'task-summary'
  sessionId: UUID
  summary: string
  timestamp: string
}

export type TagMessage = {
  type: 'tag'
  sessionId: UUID
  tag: string
}

/**
 * densable 2.1.214 `ended-by-model` — written by EndConversation on successful
 * end. Last-wins / set-membership on read (session ended by model).
 */
export type EndedByModelMessage = {
  type: 'ended-by-model'
  sessionId: UUID
  timestamp: string
}

export type AgentNameMessage = {
  type: 'agent-name'
  sessionId: UUID
  agentName: string
}

export type AgentColorMessage = {
  type: 'agent-color'
  sessionId: UUID
  agentColor: string
}

export type AgentSettingMessage = {
  type: 'agent-setting'
  sessionId: UUID
  agentSetting: string
}

/**
 * PR link message stored in session transcript.
 * Links a session to a GitHub pull request for tracking and navigation.
 */
export type PRLinkMessage = {
  type: 'pr-link'
  sessionId: UUID
  prNumber: number
  prUrl: string
  prRepository: string // e.g., "owner/repo"
  timestamp: string // ISO timestamp when linked
}

export type ModeEntry = {
  type: 'mode'
  sessionId: UUID
  mode: 'coordinator' | 'normal'
}

export type PermissionModeEntry = {
  type: 'permission-mode'
  sessionId: UUID
  permissionMode: PermissionMode
}

export type SessionModelEntry = {
  type: 'session-model'
  sessionId: UUID
  model: string
}

/**
 * Lifecycle states for a persistent thread goal.
 * - active: agent should auto-continue toward the objective
 * - paused: user temporarily halted progress
 * - blocked: model reported the same blocker for >=3 consecutive turns
 * - budget_limited: tokensUsed >= tokenBudget (auto-transition)
 * - usage_limited: provider rate/usage limit triggered (auto-transition)
 * - max_turns: auto-continuation reached MAX_GOAL_TURNS safety cap
 * - complete: model audit confirmed objective achieved
 */
export type GoalStatus =
  | 'active'
  | 'paused'
  | 'blocked'
  | 'budget_limited'
  | 'usage_limited'
  | 'max_turns'
  | 'complete'

/**
 * Per-session goal state. Persisted to the JSONL transcript as a `goal`
 * entry on every mutation; last-wins on read.
 *
 * Timing fields handle pause correctly: `getActiveElapsedMs(state)`
 * = accumulatedActiveMs + (now - startTime if active, else 0).
 *
 * `turnsExecuted` is a defensive upper bound for the auto-continuation
 * loop so a runaway goal cannot spin indefinitely.
 *
 * `blockedAttempts` + `lastBlockReason` implement CODEX's "blocked
 * only after 3 consecutive same-reason attempts" audit rule.
 */
export type GoalState = {
  objective: string
  status: GoalStatus
  tokenBudget: number | null
  tokensUsed: number
  startTime: number
  pausedAt: number | null
  accumulatedActiveMs: number
  blockedAttempts: number
  lastBlockReason: string | null
  createdAt: number
  updatedAt: number
  turnsExecuted: number
}

/**
 * JSONL entry representing a goal-state checkpoint. Written on every
 * mutation (set / pause / resume / complete / token update). Readers
 * use the latest entry by sessionId as the authoritative state.
 */
export type GoalMetadataEntry = {
  type: 'goal'
  sessionId: UUID
  state: GoalState
  timestamp: string
}

/**
 * JSONL entry signalling the user explicitly cleared the goal.
 * Distinct from `complete` (which preserves the achievement). Readers
 * encountering this entry after a `goal` entry should treat the goal
 * as absent.
 */
export type GoalClearedEntry = {
  type: 'goal-cleared'
  sessionId: UUID
  timestamp: string
}

/**
 * Worktree session state persisted to the transcript for resume.
 * Subset of WorktreeSession from utils/worktree.ts — excludes ephemeral
 * fields (creationDurationMs, usedSparsePaths) that are only used for
 * first-run analytics.
 */
export type PersistedWorktreeSession = {
  originalCwd: string
  worktreePath: string
  worktreeName: string
  worktreeBranch?: string
  originalBranch?: string
  originalHeadCommit?: string
  sessionId: string
  tmuxSessionName?: string
  hookBased?: boolean
}

/**
 * Records whether the session is currently inside a worktree created by
 * EnterWorktree or --worktree. Last-wins: an enter writes the session,
 * an exit writes null. On --resume, restored only if the worktreePath
 * still exists on disk (the /exit dialog may have removed it).
 */
export type WorktreeStateEntry = {
  type: 'worktree-state'
  sessionId: UUID
  worktreeSession: PersistedWorktreeSession | null
}

/** densable `dev-mods` JSONL — last-wins consented mods folder (`iLr` / `aLr`). */
export type DevModsFolderEntry = {
  type: 'dev-mods'
  sessionId: UUID
  folder: string
}

/**
 * densable `bridge-session` (Bkn / EGt) — last-wins Remote Control server session
 * pointer for --resume / mid-session resume. `bridgeSessionId:""` is a tombstone
 * written by clearBridgeSession when the user turns RC off so resume does not
 * silently force-on (2.1.224 #30).
 */
export type BridgeSessionEntry = {
  type: 'bridge-session'
  sessionId: UUID
  /** Empty string = cleared / user-off tombstone. */
  bridgeSessionId: string
  lastSequenceNum: number
  declaredDialogKinds?: string[]
  sessionGroupingId?: string
  noHistoryBackfill?: boolean
  /** densable Bkn `a.accountUuid` — OAuth account that owned this pointer. */
  ownerAccountUuid?: string
  /** densable Bkn `a.organizationUuid`. */
  ownerOrganizationUuid?: string
}

/**
 * densable `history-suppression` (g4t / JKt) — permanent taint that the
 * conversation's history must not backfill into a newly minted RC session.
 */
export type HistorySuppressionEntry = {
  type: 'history-suppression'
  sessionId: UUID
  cause: string
  vetoedAgainstAccountUuid?: string
  ts: string
}

/**
 * Records content blocks whose in-context representation was replaced with a
 * smaller stub (the full content was persisted elsewhere). Replayed on resume
 * for prompt cache stability. Written once per enforcement pass that replaces
 * at least one block. When agentId is set, the record belongs to a subagent
 * sidechain (AgentTool resume reads these); when absent, it's main-thread
 * (/resume reads these).
 */
export type ContentReplacementEntry = {
  type: 'content-replacement'
  sessionId: UUID
  agentId?: AgentId
  replacements: ContentReplacementRecord[]
}

/**
 * Official xZi / IZi densable (2.1.207) — transcript entry recording the
 * main-session (or observed-agent) observer pairing pointer so VOu can
 * reattach across process restarts / resume. Written after successful
 * observer delivery batches; last matching entry wins on read.
 */
export type ObserverRefEntry = {
  type: 'observer-ref'
  /** Observed agent id when observing a subagent; omitted for main session. */
  agentId?: string
  observerTaskId: string
  observerAgentType?: string
  armingPermissionMode?: string
  timestamp?: string
  sessionId?: UUID
}

/**
 * densable ykl / artifact-autoreact-ledger — session transcript ledger append
 * (storageV5 Rc().appendEntry). Tip also keeps JSON fallback under
 * ~/.claude/autoreact-ledgers/ when storageV5 is unset.
 */
export type ArtifactAutoreactLedgerEntry = {
  type: 'artifact-autoreact-ledger'
  v: 1
  sessionId: string
  accountUuid: string | null
  artifacts: Record<string, unknown>
  timestamp?: string
}

export type FileHistorySnapshotMessage = {
  type: 'file-history-snapshot'
  messageId: UUID
  snapshot: FileHistorySnapshot
  isSnapshotUpdate: boolean
}

/**
 * Per-file attribution state tracking Claude's character contributions.
 */
export type FileAttributionState = {
  contentHash: string // SHA-256 hash of file content
  claudeContribution: number // Characters written by Claude
  mtime: number // File modification time
}

/**
 * Attribution snapshot message stored in session transcript.
 * Tracks character-level contributions by Claude for commit attribution.
 */
export type AttributionSnapshotMessage = {
  type: 'attribution-snapshot'
  messageId: UUID
  surface: string // Client surface (cli, ide, web, api)
  fileStates: Record<string, FileAttributionState>
  promptCount?: number // Total prompts in session
  promptCountAtLastCommit?: number // Prompts at last commit
  permissionPromptCount?: number // Total permission prompts shown
  permissionPromptCountAtLastCommit?: number // Permission prompts at last commit
  escapeCount?: number // Total ESC presses (cancelled permission prompts)
  escapeCountAtLastCommit?: number // ESC presses at last commit
}

export type TranscriptMessage = SerializedMessage & {
  parentUuid: UUID | null
  logicalParentUuid?: UUID | null // Preserves logical parent when parentUuid is nullified for session breaks
  isSidechain: boolean
  gitBranch?: string
  agentId?: string // Agent ID for sidechain transcripts to enable resuming agents
  teamName?: string // Team name if this is a spawned agent session
  agentName?: string // Agent's custom name (from /rename or swarm)
  agentColor?: string // Agent's color (from /rename or swarm)
  promptId?: string // Correlates with OTel prompt.id for user prompt messages
}

export type SpeculationAcceptMessage = {
  type: 'speculation-accept'
  timestamp: string
  timeSavedMs: number
}

/**
 * Persisted context-collapse commit. The archived messages themselves are
 * NOT persisted — they're already in the transcript as ordinary user/
 * assistant messages. We only persist enough to reconstruct the splice
 * instruction (boundary uuids) and the summary placeholder (which is NOT
 * in the transcript because it's never yielded to the REPL).
 *
 * On restore, the store reconstructs CommittedCollapse with archived=[];
 * projectView lazily fills the archive the first time it finds the span.
 *
 * Discriminator is obfuscated to match the gate name. sessionStorage.ts
 * isn't feature-gated (it's the generic transcript plumbing used by every
 * entry type), so a descriptive string here would leak into external builds
 * via the appendEntry dispatch / loadTranscriptFile parser even though
 * nothing in an external build ever writes or reads this entry.
 */
export type ContextCollapseCommitEntry = {
  type: 'marble-origami-commit'
  sessionId: UUID
  /** 16-digit collapse ID. Max across entries reseeds the ID counter. */
  collapseId: string
  /** The summary placeholder's uuid — registerSummary() needs it. */
  summaryUuid: string
  /** Full <collapsed id="...">text</collapsed> string for the placeholder. */
  summaryContent: string
  /** Plain summary text for context-collapse inspection and logging. */
  summary: string
  /** Span boundaries — projectView finds these in the resumed Message[]. */
  firstArchivedUuid: string
  lastArchivedUuid: string
}

/**
 * Snapshot of the staged queue and spawn trigger state. Unlike commits
 * (append-only, replay-all), snapshots are last-wins — only the most
 * recent snapshot entry is applied on restore. Written after every
 * ctx-agent spawn resolves (when staged contents may have changed).
 *
 * Staged boundaries are UUIDs (session-stable), not collapse IDs (which
 * reset with the uuidToId bimap). Restoring a staged span issues fresh
 * collapse IDs for those messages on the next decorate/display, but the
 * span itself resolves correctly.
 */
export type ContextCollapseSnapshotEntry = {
  type: 'marble-origami-snapshot'
  sessionId: UUID
  staged: Array<{
    startUuid: string
    endUuid: string
    summary: string
    risk: number
    stagedAt: number
  }>
  /** Spawn trigger state — so the +interval clock picks up where it left off. */
  armed: boolean
  lastSpawnTokens: number
}

/**
 * densable tNt relocated stamp — written when the session transcript is rehomed
 * after a cwd change (or when cwd changes without the jsonl path changing).
 * Resume / tooling can read the last stamp to know which cwd the file lives under.
 */
export type RelocatedEntry = {
  type: 'relocated'
  sessionId: string
  relocatedCwd: string
}

/**
 * densable `cost-state` JSONL (`HY` parse / `dRn` write). `rf` reads
 * `costState.totalCostUSD`.
 */
export type CostStateEntry = {
  type: 'cost-state'
  sessionId: string
  totalCostUSD: number
  totalAPIDuration?: number
  totalAPIDurationWithoutRetries?: number
  totalToolDuration?: number
  totalLinesAdded?: number
  totalLinesRemoved?: number
  totalDuration?: number
  startTime?: number
  modelUsage?: Record<string, unknown>
}

export type Entry =
  | TranscriptMessage
  | SummaryMessage
  | CustomTitleMessage
  | AiTitleMessage
  | LastPromptMessage
  | TaskSummaryMessage
  | TagMessage
  | EndedByModelMessage
  | AgentNameMessage
  | AgentColorMessage
  | AgentSettingMessage
  | PRLinkMessage
  | FileHistorySnapshotMessage
  | AttributionSnapshotMessage
  | QueueOperationMessage
  | SpeculationAcceptMessage
  | ModeEntry
  | PermissionModeEntry
  | SessionModelEntry
  | WorktreeStateEntry
  | DevModsFolderEntry
  | BridgeSessionEntry
  | HistorySuppressionEntry
  | ContentReplacementEntry
  | ContextCollapseCommitEntry
  | ContextCollapseSnapshotEntry
  | GoalMetadataEntry
  | GoalClearedEntry
  | ObserverRefEntry
  | ArtifactAutoreactLedgerEntry
  | RelocatedEntry
  | CostStateEntry

export function sortLogs(logs: LogOption[]): LogOption[] {
  return logs.sort((a, b) => {
    // Sort by modified date (newest first)
    const modifiedDiff = b.modified.getTime() - a.modified.getTime()
    if (modifiedDiff !== 0) {
      return modifiedDiff
    }

    // If modified dates are equal, sort by created date (newest first)
    return b.created.getTime() - a.created.getTime()
  })
}

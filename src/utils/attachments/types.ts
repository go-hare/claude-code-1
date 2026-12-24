import type { Output as FileReadToolOutput } from 'src/tools/FileReadTool/FileReadTool.js'
import type {
  HookEvent,
  SyncHookJSONOutput,
} from 'src/entrypoints/agentSdkTypes.js'
import type { HookBlockingError } from '../hooks.js'
import type { TodoList } from '../todo/types.js'
import type { Task } from '../tasks.js'
import type {
  MemoryFileInfo,
  WithheldMemoryAttachmentEntry,
} from '../claudemd.js'
import type { DiscoverySignal } from '../../services/skillSearch/signals.js'
import type { ToolDiscoveryResult } from '../../services/searchExtraTools/prefetch.js'
import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { UUID } from 'crypto'
import type { MessageOrigin } from 'src/types/message.js'
import type { DiagnosticFile } from '../../services/diagnosticTracking.js'
import type { ReadResourceResult } from 'src/services/mcp/types.js'
import type { TaskType, TaskStatus } from '../../Task.js'

export const TODO_REMINDER_CONFIG = {
  TURNS_SINCE_WRITE: 10,
  TURNS_BETWEEN_REMINDERS: 10,
} as const

export const PLAN_MODE_ATTACHMENT_CONFIG = {
  TURNS_BETWEEN_ATTACHMENTS: 5,
  FULL_REMINDER_EVERY_N_ATTACHMENTS: 5,
} as const

export const AUTO_MODE_ATTACHMENT_CONFIG = {
  TURNS_BETWEEN_ATTACHMENTS: 5,
  FULL_REMINDER_EVERY_N_ATTACHMENTS: 5,
} as const

/** densable Lxd — sparse ultra_effort_enter every N human turns while mode stays on. */
export const ULTRA_EFFORT_CONFIG = {
  TURNS_BETWEEN_MAINTENANCE: 10,
} as const

export const MAX_MEMORY_LINES = 200

// Line cap alone doesn't bound size (200 × 500-char lines = 100KB).  The
// surfacer injects up to 5 files per turn via <system-reminder>, bypassing
// the per-message tool-result budget, so a tight per-file byte cap keeps
// aggregate injection bounded (5 × 4KB = 20KB/turn).  Enforced via
// readFileInRange's truncateOnByteLimit option.  Truncation means the
// most-relevant memory still surfaces: the frontmatter + opening context
// is usually what matters.
export const MAX_MEMORY_BYTES = 4096

export const RELEVANT_MEMORIES_CONFIG = {
  // Per-turn cap (5 × 4KB = 20KB) bounds a single injection, but over a
  // long session the selector keeps surfacing distinct files — ~26K tokens/
  // session observed in prod.  Cap the cumulative bytes: once hit, stop
  // prefetching entirely.  Budget is ~3 full injections; after that the
  // most-relevant memories are already in context.  Scanning messages
  // (rather than tracking in toolUseContext) means compact naturally
  // resets the counter — old attachments are gone from context, so
  // re-surfacing is valid.
  MAX_SESSION_BYTES: 60 * 1024,
} as const

const VERIFY_PLAN_REMINDER_CONFIG = {
  TURNS_BETWEEN_REMINDERS: 10,
} as const

export type FileAttachment = {
  type: 'file'
  filename: string
  content: FileReadToolOutput
  /**
   * Whether the file was truncated due to size limits
   */
  truncated?: boolean
  /** Path relative to CWD at creation time, for stable display */
  displayPath: string
}

export type CompactFileReferenceAttachment = {
  type: 'compact_file_reference'
  filename: string
  /** Path relative to CWD at creation time, for stable display */
  displayPath: string
}

export type PDFReferenceAttachment = {
  type: 'pdf_reference'
  filename: string
  pageCount: number
  fileSize: number
  /** Path relative to CWD at creation time, for stable display */
  displayPath: string
  wholeRefusedByModel?: boolean
  modelReadsByPage?: boolean
}

export type AlreadyReadFileAttachment = {
  type: 'already_read_file'
  filename: string
  content: FileReadToolOutput
  /**
   * Whether the file was truncated due to size limits
   */
  truncated?: boolean
  /** Path relative to CWD at creation time, for stable display */
  displayPath: string
}

/**
 * densable read_truncation_notice — emitted after FileRead when token-cap
 * auto-page set YAu banner on the Output object (XAu lookup in toolExecution).
 */
type ReadTruncationNoticeAttachment = {
  type: 'read_truncation_notice'
  banner: string
  toolUseID: string
}

export type AgentMentionAttachment = {
  type: 'agent_mention'
  agentType: string
}

/**
 * densable 2.1.232 #2 `_mv` — user @-mentioned another live Claude session.
 * status resolved → SendMessage to candidate.token; ask → disambiguate.
 */
type PeerMentionAttachment = {
  type: 'peer_mention'
  mention: string
  status: 'resolved' | 'ask'
  candidates: Array<{ token: string; where: string }>
  total: number
}

export type AsyncHookResponseAttachment = {
  type: 'async_hook_response'
  processId: string
  hookName: string
  hookEvent: HookEvent | 'StatusLine' | 'FileSuggestion'
  toolName?: string
  command?: string
  pluginId?: string
  response: SyncHookJSONOutput
  stdout: string
  stderr: string
  exitCode?: number
  /** Official 2.1.345 (#311): true when background async hook exited non-zero. */
  hookFailed?: boolean
}

export type HookAttachment =
  | HookCancelledAttachment
  | {
      type: 'hook_blocking_error'
      blockingError: HookBlockingError
      hookName: string
      toolUseID: string
      hookEvent: HookEvent
    }
  | HookNonBlockingErrorAttachment
  | HookErrorDuringExecutionAttachment
  | {
      type: 'hook_stopped_continuation'
      message: string
      hookName: string
      toolUseID: string
      hookEvent: HookEvent
    }
  | HookSuccessAttachment
  | {
      type: 'hook_additional_context'
      content: string[]
      hookName: string
      toolUseID: string
      hookEvent: HookEvent
    }
  | HookSystemMessageAttachment
  | HookPermissionDecisionAttachment
  | HookDeferredToolAttachment

export type HookPermissionDecisionAttachment = {
  type: 'hook_permission_decision'
  decision: 'allow' | 'deny'
  toolUseID: string
  hookEvent: HookEvent
}

/** Official 2.1.239 PreToolUse `permissionDecision: "defer"` (print/SDK only). */
export type HookDeferredToolAttachment = {
  type: 'hook_deferred_tool'
  toolUseID: string
  toolName: string
  toolInput: unknown
  hookName: string
  hookEvent: HookEvent
  permissionMode: string
  traceparent?: string
}

type HookSystemMessageAttachment = {
  type: 'hook_system_message'
  content: string
  hookName: string
  toolUseID: string
  hookEvent: HookEvent
}

type HookCancelledAttachment = {
  type: 'hook_cancelled'
  hookName: string
  toolUseID: string
  hookEvent: HookEvent
  command?: string
  durationMs?: number
}

type HookErrorDuringExecutionAttachment = {
  type: 'hook_error_during_execution'
  content: string
  hookName: string
  toolUseID: string
  hookEvent: HookEvent
  command?: string
  durationMs?: number
}

type HookSuccessAttachment = {
  type: 'hook_success'
  content: string
  hookName: string
  toolUseID: string
  hookEvent: HookEvent
  stdout?: string
  stderr?: string
  exitCode?: number
  command?: string
  durationMs?: number
}

type HookNonBlockingErrorAttachment = {
  type: 'hook_non_blocking_error'
  hookName: string
  stderr: string
  stdout: string
  exitCode: number
  toolUseID: string
  hookEvent: HookEvent
  command?: string
  durationMs?: number
}

export type AtMentionReferenceAttachment = {
  type: 'at_mention_reference'
  mentions: string[]
  unread?: 'too_large' | 'unexamined' | 'in_ranges'
  fileSize?: number
  totalLines?: number
  ranges?: Array<{ offset: number; limit: number }>
  readAllOfIt?: 'over_size_limit' | 'within_size_limit'
  displayPath?: string
}

export type Attachment =
  /**
   * User at-mentioned the file
   */
  | FileAttachment
  | CompactFileReferenceAttachment
  | PDFReferenceAttachment
  | AlreadyReadFileAttachment
  | ReadTruncationNoticeAttachment
  | AtMentionReferenceAttachment
  /**
   * An at-mentioned file was edited
   */
  | {
      type: 'edited_text_file'
      filename: string
      snippet: string
      rereadEntry?: {
        timestamp: number
        contentHash: string
        contentLength: number
        isPartialView?: boolean
        readBaseline?: unknown
      }
    }
  | {
      type: 'edited_image_file'
      filename: string
      content: FileReadToolOutput
    }
  | {
      type: 'directory'
      path: string
      content: string
      /** Path relative to CWD at creation time, for stable display */
      displayPath: string
    }
  | {
      type: 'tool_results_cut'
      callIds: string[]
      standIn: string
    }
  | {
      type: 'selected_lines_in_ide'
      ideName: string
      lineStart: number
      lineEnd: number
      filename: string
      content: string
      /** Path relative to CWD at creation time, for stable display */
      displayPath: string
    }
  | {
      /** densable 2.1.218 selected_lines_in_diff (gIy when source==="diff") */
      type: 'selected_lines_in_diff'
      lineCount: number
      content: string
      filePath?: string
    }
  | {
      type: 'opened_file_in_ide'
      filename: string
    }
  | {
      type: 'todo_reminder'
      content: TodoList
      itemCount: number
    }
  | {
      type: 'task_reminder'
      content: Task[]
      itemCount: number
    }
  | {
      type: 'nested_memory'
      path: string
      content: MemoryFileInfo
      /** Path relative to CWD at creation time, for stable display */
      displayPath: string
    }
  | {
      type: 'withheld_memory'
      entries: WithheldMemoryAttachmentEntry[]
      by: string
    }
  | {
      type: 'relevant_memories'
      memories: {
        path: string
        content: string
        mtimeMs: number
        /**
         * Pre-computed header string (age + path prefix).  Computed once
         * at attachment-creation time so the rendered bytes are stable
         * across turns — recomputing memoryAge(mtimeMs) at render time
         * calls Date.now(), so "saved 3 days ago" becomes "saved 4 days
         * ago" across turns → different bytes → prompt cache bust.
         * Optional for backward compat with resumed sessions; render
         * path falls back to recomputing if missing.
         */
        header?: string
        /**
         * lineCount when the file was truncated by readMemoriesForSurfacing,
         * else undefined. Threaded to the readFileState write so
         * getChangedFiles skips truncated memories (partial content would
         * yield a misleading diff).
         */
        limit?: number
      }[]
    }
  | {
      type: 'dynamic_skill'
      skillDir: string
      skillNames: string[]
      /** Path relative to CWD at creation time, for stable display */
      displayPath: string
    }
  | {
      type: 'skill_listing'
      content: string
      skillCount: number
      isInitial: boolean
      names?: string[]
    }
  | {
      type: 'skill_discovery'
      skills: {
        name: string
        description: string
        shortId?: string
        score?: number
        autoLoaded?: boolean
        content?: string
        path?: string
      }[]
      signal: DiscoverySignal
      source: 'native' | 'aki' | 'both'
      gap?: {
        key: string
        status: 'pending' | 'draft' | 'active'
        draftName?: string
        draftPath?: string
        activeName?: string
        activePath?: string
      }
    }
  | {
      type: 'tool_discovery'
      tools: ToolDiscoveryResult[]
      trigger: 'assistant_turn' | 'user_input'
      queryText: string
      durationMs: number
      indexSize: number
    }
  | {
      type: 'queued_command'
      prompt: string | Array<ContentBlockParam>
      source_uuid?: UUID
      imagePasteIds?: number[]
      /** Original queue mode — 'prompt' for user messages, 'task-notification' for system events */
      commandMode?: string
      /** Provenance carried from QueuedCommand so mid-turn drains preserve it */
      origin?: MessageOrigin
      /** Carried from QueuedCommand.isMeta — distinguishes human-typed from system-injected */
      isMeta?: boolean
      /** densable KRr drain — GetTask snapshot on mid-turn queued_command. */
      taskDelivery?: unknown
      /** Official 2.1.332 #104 (`j7o` / `hostsOwnTurn`): SDK / `claude -p` mid-turn user prompt. */
      hostsOwnTurn?: boolean
    }
  | {
      type: 'output_style'
      style: string
      /** densable SEA turnReminder (Concise BAT); optional for other styles */
      turnReminder?: string
    }
  | {
      type: 'diagnostics'
      files: DiagnosticFile[]
      isNew: boolean
    }
  | {
      type: 'plan_mode'
      reminderType: 'full' | 'sparse'
      isSubAgent?: boolean
      planFilePath: string
      planExists: boolean
    }
  | {
      type: 'plan_mode_reentry'
      planFilePath: string
    }
  | {
      type: 'plan_mode_exit'
      planFilePath: string
      planExists: boolean
    }
  | {
      type: 'auto_mode'
      reminderType: 'full' | 'sparse'
      /** Official 2.1.353 (#243): formatted block rules from settings shown on every provider. */
      blockRulesSection?: string
    }
  | {
      type: 'auto_mode_exit'
    }
  | {
      /**
       * densable ultra_effort_enter — session ultracode orchestration reminder.
       * full on first enter / re-enter; sparse maintenance every
       * ULTRA_EFFORT_CONFIG.TURNS_BETWEEN_MAINTENANCE human turns.
       */
      type: 'ultra_effort_enter'
      reminderType: 'full' | 'sparse'
    }
  | {
      /** densable ultra_effort_exit — one-shot when ultracode mode turns off. */
      type: 'ultra_effort_exit'
    }
  | {
      /**
       * densable workflow_keyword_request (p2y) — turn-scoped opt-in when the
       * user typed the word "ultracode" (not session ultracode mode).
       */
      type: 'workflow_keyword_request'
    }
  | {
      type: 'critical_system_reminder'
      content: string
    }
  | {
      type: 'plan_file_reference'
      planFilePath: string
      planContent: string
    }
  | {
      type: 'mcp_resource'
      server: string
      uri: string
      name: string
      description?: string
      content: ReadResourceResult
    }
  | {
      type: 'command_permissions'
      allowedTools: string[]
      model?: string
    }
  | AgentMentionAttachment
  | PeerMentionAttachment
  | {
      type: 'task_status'
      taskId: string
      taskType: TaskType
      status: TaskStatus
      description: string
      deltaSummary: string | null
      outputFilePath?: string
      /** Official 2.1.327 #482: whether the caller can continue the agent via SendMessage. */
      canContinueAgent?: boolean
    }
  | AsyncHookResponseAttachment
  | {
      type: 'token_usage'
      used: number
      total: number
      remaining: number
    }
  | {
      type: 'total_tokens_reminder'
      text: string
    }
  | {
      /** densable `$pr` — Ltn D2 silent_turn_reminder. */
      type: 'silent_turn_reminder'
      text: string
    }
  | {
      /**
       * densable batching_reminder — mid-conv toasty-thimble tip inserted
       * after a tool_result user (mXn). Model-facing; C latch → ephemeral.
       */
      type: 'batching_reminder'
      text: string
    }
  | {
      /**
       * densable batching_reminder_sent — transcript marker only
       * (j9e → []). Not sent as the API reminder body.
       */
      type: 'batching_reminder_sent'
      text: string
      model: string
    }
  | {
      type: 'budget_usd'
      used: number
      total: number
      remaining: number
    }
  | {
      type: 'output_token_usage'
      turn: number
      session: number
      budget: number | null
    }
  | {
      type: 'structured_output'
      data: unknown
    }
  | TeammateMailboxAttachment
  | TeamContextAttachment
  | HookAttachment
  | {
      type: 'invoked_skills'
      skills: Array<{
        name: string
        path: string
        content: string
      }>
      /** Official 2.1.328: skills truncated/omitted during compaction that should be reloaded via Skill tool. */
      skillsToReload?: string[]
    }
  | {
      type: 'verify_plan_reminder'
    }
  | {
      type: 'max_turns_reached'
      maxTurns: number
      turnCount: number
    }
  | {
      type: 'current_session_memory'
      content: string
      path: string
      tokenCount: number
    }
  | {
      type: 'teammate_shutdown_batch'
      count: number
    }
  | {
      type: 'compaction_reminder'
    }
  | {
      type: 'context_efficiency'
    }
  | {
      type: 'date_change'
      newDate: string
    }
  | {
      type: 'ultrathink_effort'
      level: 'high' | 'xhigh'
    }
  | {
      type: 'deferred_tools_delta'
      addedNames: string[]
      addedLines: string[]
      removedNames: string[]
      /** densable readdedNames — reconnect after prior full listing */
      readdedNames?: string[]
      /** densable pendingMcpServers */
      pendingMcpServers?: string[]
      /** densable needsAuthMcpServers (non-interactive) */
      needsAuthMcpServers?: string[]
      /** densable failedMcpServers */
      failedMcpServers?: Array<{
        name: string
        errorCode?: string
        error?: string
      }>
    }
  | {
      type: 'agent_listing_delta'
      addedTypes: string[]
      addedLines: string[]
      builtInTypes?: string[]
      removedTypes: string[]
      /** True when this is the first announcement in the conversation */
      isInitial: boolean
      /** Whether to include the "launch multiple agents concurrently" note (non-pro subscriptions) */
      showConcurrencyNote: boolean
    }
  | {
      type: 'mcp_instructions_delta'
      addedNames: string[]
      addedBlocks: string[]
      addedServerInstructions?: string[]
      removedNames: string[]
    }
  | {
      type: 'companion_intro'
      name: string
      species: string
    }
  | {
      /** densable on({type:"thinking_stripped"}) @184764480 */
      type: 'thinking_stripped'
      scope: 'all' | 'partial'
      from?: { messageId: string; thinkingIndex: number }
    }
  | {
      /** densable `ln({type:"advisor_stripped"})` — compact KEEP / retry marker. */
      type: 'advisor_stripped'
    }
  | {
      type: 'bagel_console'
      errorCount: number
      warningCount: number
      sample: string
    }
  | {
      /** densable `Mpr` / `t1e` poll_events attachment. */
      type: 'poll_events'
      envelopes: string[]
      kinds: string[]
      remainingWakeCount: number
      provenance?: unknown[]
      timestamp?: string
      /** densable `KXe` media blocks. */
      media?: unknown[][]
      /**
       * densable Art stamp `deliveredVia:"value_dispatch"` — transcript marker
       * only; normalizeAttachmentForAPI returns [] when set.
       */
      deliveredVia?: string
      /** densable `VXe` declared rows. */
      declared?: unknown
    }
  | {
      /** densable `g_n` inlined_image_paths — model-facing, UI null. */
      type: 'inlined_image_paths'
      paths: string[]
    }
  | {
      /** densable `KJe` thread_state — model-facing, UI null. */
      type: 'thread_state'
      sinceUser: string
      repliesSinceUser: number
    }
  | {
      /** Official 2.1.327 (#426): background agents waiting >=30s on permission prompts. */
      type: 'agent_ask_notice'
      lines: string[]
      open: string[]
    }
  | {
      type: 'goal_status'
      met: boolean
      sentinel?: boolean
      failed?: boolean
      unfinished?: boolean
      condition: string
      reason?: string
      iterations?: number
      durationMs?: number
      tokens?: number
    }
  | {
      /** Official 2.1.331 `prompt_as_file` — oversized user prompt saved to disk. */
      type: 'prompt_as_file'
      promptUuid: string
      path: string
      characters: number
      hasCopiesBehind?: boolean
    }

/**
 * Official 2.1.328 model-facing attachment variants handled by
 * `normalizeAttachmentForAPI`. Kept as a companion union so `Attachment`
 * stays in sync with `AttachmentMessage.tsx` / `nullRenderingAttachments.ts`.
 */
export type ExtendedAttachment328 =
  | {
      /** Official 2.1.328 (`pqi`): unknown `/foo` fallback note for `-p` / headless sessions. */
      type: 'unknown_command_fallback'
      commandName?: string
      availableCommandNames?: string[]
      availableCommandCount?: number
      suggestion?: string
      reservedName?: boolean
    }
  | {
      /** Official 2.1.328 (`Sgo`): user message mentions `/skillName` mid-prompt. */
      type: 'skill_mention'
      skillName: string
    }
  | {
      /** Official 2.1.328 (`iRt`): MCP tools excluded due to invalid API schemas. */
      type: 'mcp_dropped_tools_delta'
      addedEntries: string[]
    }
  | {
      /** Official 2.1.328 (`SWs`): background memory directory update notice. */
      type: 'memory_update'
      source: string
      summary: string
      paths?: string[]
      inContextPaths?: string[]
    }
  | {
      /** Official 2.1.328 (`yWs`): periodic reminder to use ToolSearch for unloaded tools. */
      type: 'tool_search_usage_reminder'
      undiscoveredToolNames: string[]
      undiscoveredCount: number
    }
  | {
      /** Official 2.1.328 (`Ggo`): elapsed time reminder for long-running sessions. */
      type: 'elapsed_time_reminder'
      text: string
    }
  | {
      /** Official 2.1.328 (`RXn`): dynamic sandbox instructions delta. */
      type: 'sandbox_instructions'
      content: string
    }

type TeammateMailboxAttachment = {
  type: 'teammate_mailbox'
  messages: Array<{
    from: string
    text: string
    timestamp: string
    color?: string
    summary?: string
  }>
  /** densable: when true, formatTeammateMessages applies peer framing (jot). */
  recipientIsLead?: boolean
}

type TeamContextAttachment = {
  type: 'team_context'
  agentId: string
  agentName: string
  teamName: string
  teamConfigPath: string
  taskListPath: string
}

/**
 * This is janky
 * TODO: Generate attachments when we create messages
 */
export type GetAttachmentsOptions = {
  skipSkillDiscovery?: boolean
  /** Official 2.1.333 (#337): true when replaying/resuming attachments so `prompt.attachment` cache may be reused. */
  isResume?: boolean
  /**
   * densable 2.1.228 #12 xTt — skip @-file / MCP resource / agent mention
   * expansion for hardened skill bodies (syncedSkills on local machine, mcp).
   */
  skipAtMentions?: boolean
  /**
   * densable gn `inputMentionsOnly` — only expand @-mentions (file / MCP /
   * agent / peer). Used after prompt.submit rewrites the user text.
   */
  inputMentionsOnly?: boolean
  /**
   * densable isRegularUserPrompt — non-meta prompt turns (ultra_effort path).
   * densable only ran f2y on this gate; we still run ultra_effort more broadly
   * but keyword p2y requires isHumanTypedPrompt.
   */
  isRegularUserPrompt?: boolean
  /**
   * Official 2.1.299 (#679) `deliveredTurnStart`: true on delivered headless
   * turns (task-notification / skipAttachments / null input) so ultra_effort_enter
   * is still announced when ultracode is enabled in settings.
   */
  deliveredTurnStart?: boolean
  /**
   * Official 2.1.300: prompt originated from a connector; when `tengu_pure_squid`
   * is enabled, `@`-mentions emit path-only `at_mention_reference` instead of
   * reading file contents.
   */
  fromConnector?: boolean
  /**
   * densable isHumanTypedPrompt = isRegularUserPrompt && Wzn(origin).
   * Required for workflow_keyword_request (p2y).
   */
  isHumanTypedPrompt?: boolean
  /**
   * densable preExpansionInput — keyword detection uses pre-paste-expansion text.
   */
  preExpansionInput?: string
  /** densable suppressWorkflowKeyword — force-skip p2y for this turn. */
  suppressWorkflowKeyword?: boolean
  /**
   * Official 2.1.328 #674: prompt text after `markPastedTextForModel` wraps
   * pasted blocks in `<pasted_content id="...">` so Turn-1 reminders and
   * paste-aware checks see the marked text immediately.
   */
  markedInput?: string | null
}

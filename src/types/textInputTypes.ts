import type { ContentBlockParam } from '@anthropic-ai/sdk/resources/messages.mjs'
import type { UUID } from 'crypto'
import type React from 'react'
import type { PermissionResult } from '../entrypoints/agentSdkTypes.js'
import type { Color, InputEvent, Key, KeyboardEvent } from '@anthropic/ink'
import type { PastedContent } from '../utils/config.js'
import type { AgentId } from './ids.js'
import type { AssistantMessage, MessageOrigin } from './message.js'
import type { Theme } from './theme.js'

export type ImageDimensions = {
  originalWidth?: number
  originalHeight?: number
  displayWidth?: number
  displayHeight?: number
}

export type TextHighlight = {
  start: number
  end: number
  /** Theme key or raw Ink Color (densable spellcheck underline uses either). */
  color: keyof Theme | Color | undefined
  dimColor?: boolean
  inverse?: boolean
  underline?: boolean
  shimmerColor?: keyof Theme
  priority: number
}

/**
 * Inline ghost text for mid-input command autocomplete
 */
export type InlineGhostText = {
  /** The ghost text to display (e.g., "mit" for /commit) */
  readonly text: string
  /** The full command name (e.g., "commit") */
  readonly fullCommand: string
  /** Position in the input where the ghost text should appear */
  readonly insertPosition: number
}

/**
 * Base props for text input components
 */
export type BaseTextInputProps = {
  /**
   * Optional callback for handling history navigation on up arrow at start of input
   */
  readonly onHistoryUp?: () => void

  /**
   * Optional callback for handling history navigation on down arrow at end of input
   */
  readonly onHistoryDown?: () => void

  /**
   * Optional callback when left arrow is pressed on empty input (cursor at 0).
   * Used by bg sessions to detach back to FleetView.
   */
  readonly onLeftArrowOnEmpty?: () => void

  /**
   * Optional callback to show "← again for agents" hint on first press.
   * When provided, first press shows hint, second press triggers onLeftArrowOnEmpty.
   */
  readonly onLeftArrowOnEmptyMessage?: (show: boolean) => void

  /**
   * Text to display when `value` is empty.
   */
  readonly placeholder?: string

  /**
   * Allow multi-line input via line ending with backslash (default: `true`)
   */
  readonly multiline?: boolean

  /**
   * Listen to user's input. Useful in case there are multiple input components
   * at the same time and input must be "routed" to a specific component.
   */
  readonly focus?: boolean

  /**
   * Replace all chars and mask the value. Useful for password inputs.
   */
  readonly mask?: string

  /**
   * Whether to show cursor and allow navigation inside text input with arrow keys.
   */
  readonly showCursor?: boolean

  /**
   * Highlight pasted text
   */
  readonly highlightPastedText?: boolean

  /**
   * Value to display in a text input.
   */
  readonly value: string

  /**
   * Function to call when value updates.
   */
  readonly onChange: (value: string) => void

  /**
   * Function to call when `Enter` is pressed, where first argument is a value of the input.
   */
  readonly onSubmit?: (value: string) => void

  /**
   * Function to call when Ctrl+C is pressed to exit.
   */
  readonly onExit?: () => void

  /**
   * Optional callback to show exit message
   */
  readonly onExitMessage?: (show: boolean, key?: string) => void

  /**
   * Optional callback to reset history position
   */
  readonly onHistoryReset?: () => void

  /**
   * Optional callback when input is cleared (e.g., double-escape)
   */
  readonly onClearInput?: () => void

  /**
   * densable 2.1.289 holdCleared — before Ctrl+C clears a non-empty value.
   */
  readonly onHoldCleared?: () => void

  /**
   * Number of columns to wrap text at
   */
  readonly columns: number

  /**
   * Maximum visible lines for the input viewport. When the wrapped input
   * exceeds this many lines, only lines around the cursor are rendered.
   */
  readonly maxVisibleLines?: number

  /**
   * Optional callback when an image is pasted
   */
  readonly onImagePaste?: (
    base64Image: string,
    mediaType?: string,
    filename?: string,
    dimensions?: ImageDimensions,
    sourcePath?: string,
  ) => void

  /**
   * Optional callback when a large text (over 800 chars) is pasted
   */
  readonly onPaste?: (text: string) => void

  /**
   * Callback when the pasting state changes
   */
  readonly onIsPastingChange?: (isPasting: boolean) => void

  /**
   * Whether to disable cursor movement for up/down arrow keys
   */
  readonly disableCursorMovementForUpDownKeys?: boolean

  /**
   * Skip the text-level double-press escape handler. Set this when a
   * keybinding context (e.g. Autocomplete) owns escape — the keybinding's
   * stopImmediatePropagation can't shield the text input because child
   * effects register useInput listeners before parent effects.
   */
  readonly disableEscapeDoublePress?: boolean

  /**
   * The offset of the cursor within the text
   */
  readonly cursorOffset: number

  /**
   * Callback to set the offset of the cursor
   */
  onChangeCursorOffset: (offset: number) => void

  /**
   * Optional hint text to display after command input
   * Used for showing available arguments for commands
   */
  readonly argumentHint?: string

  /**
   * Optional callback for undo functionality
   */
  readonly onUndo?: () => void

  /**
   * Whether to render the text with dim color
   */
  readonly dimColor?: boolean

  /**
   * Optional text highlights for search results or other highlighting
   */
  readonly highlights?: TextHighlight[]

  /**
   * Optional custom React element to render as placeholder.
   * When provided, overrides the standard `placeholder` string rendering.
   */
  readonly placeholderElement?: React.ReactNode

  /**
   * Optional inline ghost text for mid-input command autocomplete
   */
  readonly inlineGhostText?: InlineGhostText

  /**
   * Optional filter applied to raw input before key routing. Return the
   * (possibly transformed) input string; returning '' for a non-empty
   * input drops the event.
   */
  readonly inputFilter?: (input: string, key: Key) => string

  /**
   * densable rfo `onKeyDownBefore`: runs before BaseTextInput insert/submit.
   * Typeahead / history should preventDefault here so Enter is not double-handled.
   */
  readonly onKeyDownBefore?: (event: KeyboardEvent) => void

  /**
   * Optional shared live value ref (PromptInput dual-write / densable Ct).
   * Image/text paste inserts via insertTextAtCursor write this before React
   * re-renders. useTextInput must share it so the next keystroke rebuilds from
   * the post-paste buffer instead of the stale value prop (pill wipe → swallow).
   */
  readonly liveValueRef?: React.MutableRefObject<string>

  /**
   * Optional shared live cursor offset ref (PromptInput dual-write / densable ze).
   * Paired with liveValueRef for paste-then-type same-batch correctness.
   */
  readonly liveOffsetRef?: React.MutableRefObject<number>
}

/**
 * Extended props for VimTextInput
 */
export type VimTextInputProps = BaseTextInputProps & {
  /**
   * Initial vim mode to use
   */
  readonly initialMode?: VimMode

  /**
   * Optional callback for mode changes
   */
  readonly onModeChange?: (mode: VimMode) => void
}

/**
 * Vim editor modes
 */
export type VimMode = 'INSERT' | 'NORMAL'

/**
 * Common properties for input hook results
 */
export type BaseInputState = {
  onInput: (input: string, key: Key, event?: InputEvent) => void
  renderedValue: string
  offset: number
  setOffset: (offset: number) => void
  /** Cursor line (0-indexed) within the rendered text, accounting for wrapping. */
  cursorLine: number
  /** Cursor column (display-width) within the current line. */
  cursorColumn: number
  /** Character offset in the full text where the viewport starts (0 when no windowing). */
  viewportCharOffset: number
  /** Character offset in the full text where the viewport ends (text.length when no windowing). */
  viewportCharEnd: number

  // For paste handling (UI feedback while image clipboard / path paste runs)
  isPasting?: boolean
}

/**
 * State for text input
 */
export type TextInputState = BaseInputState

/**
 * State for vim input with mode
 */
export type VimInputState = BaseInputState & {
  mode: VimMode
  setMode: (mode: VimMode) => void
}

/**
 * Input modes for the prompt
 */
export type PromptInputMode =
  | 'bash'
  | 'prompt'
  | 'orphaned-permission'
  | 'task-notification'
  | 'poll-event'

export type EditablePromptInputMode = Exclude<
  PromptInputMode,
  `${string}-notification` | 'poll-event'
>

/**
 * Queue priority levels. Same semantics in both normal and proactive mode.
 *
 *  - `now`   — Interrupt and send immediately. Aborts any in-flight tool
 *              call (equivalent to Esc + send). Consumers (print.ts,
 *              REPL.tsx) subscribe to queue changes and abort when they
 *              see a 'now' command.
 *  - `next`  — Mid-turn drain. Let the current tool call finish, then
 *              send this message between the tool result and the next API
 *              round-trip. Wakes an in-progress SleepTool call.
 *  - `later` — End-of-turn drain. Wait for the current turn to finish,
 *              then process as a new query. Wakes an in-progress SleepTool
 *              call (query.ts upgrades the drain threshold after sleep so
 *              the message is attached to the same turn).
 *
 * The SleepTool is only available in proactive mode, so "wakes SleepTool"
 * is a no-op in normal mode.
 */
export type QueuePriority = 'now' | 'next' | 'later'

/**
 * Queued command type
 */
export type QueuedCommand = {
  value: string | Array<ContentBlockParam>
  mode: PromptInputMode
  /** Defaults to the priority implied by `mode` when enqueued. */
  priority?: QueuePriority
  uuid?: UUID
  orphanedPermission?: OrphanedPermission
  /** Raw pasted contents including images. Images are resized at execution time. */
  pastedContents?: Record<number, PastedContent>
  /**
   * densable 2.1.234 `historyEntry` — built at submit, written on drain (JDr).
   * Mid-turn queue must not addToHistory until the command actually runs (#20).
   */
  historyEntry?: {
    display: string
    pastedContents: Record<number, PastedContent>
  }
  /**
   * The input string before [Pasted text #N] placeholders were expanded.
   * Used for ultracode/ultrareview keyword detection so pasted content
   * containing the keyword does not trigger. Falls back to `value` when
   * unset (bridge/UDS/MCP sources have no paste expansion).
   */
  preExpansionValue?: string
  /**
   * Official 2.1.247 ADt `skipAttachments:!0` — task-notification enqueue
   * skips turn-level attachment extraction (avoids internal error on
   * carried-over shell finish).
   */
  skipAttachments?: boolean
  /**
   * densable `skipSubmissionHooks` — attachment-only poll empty prompt
   * skips UserPromptSubmit.
   */
  skipSubmissionHooks?: boolean
  /**
   * densable `pollEmptyDispatch` — attachment-only empty prompt synthesized
   * by takeHead. Not a minify class.
   */
  pollEmptyDispatch?: boolean
  /**
   * When true, the input is treated as plain text even if it starts with `/`.
   * Used for remotely-received messages (e.g. bridge/CCR) that should not
   * trigger local slash commands or skills.
   */
  skipSlashCommands?: boolean
  /**
   * densable Stt `pasteTagged` — paste expansion tagged this command, so
   * restore uses preExpansionValue (with skipSlashCommands).
   */
  pasteTagged?: boolean
  /**
   * densable WZe abort `admissionExempt:"resurrected"` — re-enqueue ahead
   * after a generation-changed abort; peer hop guard skips.
   */
  admissionExempt?: string
  /**
   * Official 2.1.332 (#77): true when a queued item (such as resuming a paused
   * workflow) should immediately wake an idle/lingering Code Mode turn.
   */
  endsIdleTurn?: boolean
  /**
   * When true, slash commands are dispatched but filtered through
   * isBridgeSafeCommand() — 'local-jsx' and terminal-only commands return
   * a helpful error instead of executing. Set by the Remote Control bridge
   * inbound path so mobile/web clients can run skills and benign commands
   * without re-exposing the PR #19134 bug (/model popping the local picker).
   */
  bridgeOrigin?: boolean
  /**
   * densable 2.1.221 `modelScheduledOrigin` — scheduled/cron/loop fire stamp.
   * Fire paths set this with `skipSlashCommands:true`; processUserInput then
   * re-opens slash dispatch for model-invocable commands and threads the flag
   * into skill `getPromptForCommand` (skip `tengu_loop_command` analytics).
   */
  modelScheduledOrigin?: boolean
  /**
   * densable 2.1.221 `wakeupSource` — `loop_wakeup` | `schedule_wakeup` (and
   * c2o-derived user/sdk/system). Stamped on cron/loop fire and threaded through
   * processUserInput / QueryEngine. densable Qjt UserPromptSubmit still has the
   * hook `source` field gated off (`...!1`) — plumbing only until product enables.
   * Re-open slash uses modelScheduledOrigin + skipSlash, not this field.
   */
  wakeupSource?: string
  /**
   * When true, the resulting UserMessage gets `isMeta: true` — hidden in the
   * transcript UI but visible to the model. Used by system-generated prompts
   * (proactive ticks, teammate messages, resource updates) that route through
   * the queue instead of calling `onQuery` directly.
   */
  isMeta?: boolean
  /**
   * Provenance of this command. Stamped onto the resulting UserMessage so the
   * transcript records origin structurally (not just via XML tags in content).
   * undefined = human (keyboard).
   */
  origin?: MessageOrigin
  /**
   * Workload tag threaded through to cc_workload= in the billing-header
   * attribution block. The queue is the async boundary between the cron
   * scheduler firing and the turn actually running — a user prompt can slip
   * in between — so the tag rides on the QueuedCommand itself and is only
   * hoisted into bootstrap state when THIS command is dequeued.
   */
  workload?: string
  /**
   * Agent that should receive this notification.
   * densable: main thread = mi() (session main AgentId); nested = Qc(owner).
   * Omit at call site → enqueue stamps mi() (official IT/cf). Not dual-OR.
   * Subagents share the process queue; drain gates filter by this field.
   */
  agentId?: AgentId
  /**
   * Official BRt/Hao/Jeo task id stamped on task-notification queue entries.
   * Jeo skips tB for keepalive children still waiting in the queue.
   * Main-thread AL is agentId===mi() (densable AL).
   */
  taskId?: string
  /**
   * Autonomy-run provenance for system-generated automatic turns.
   * Used by the autonomy ledger to track queue → execution lifecycle.
   */
  autonomy?: {
    runId: string
    rootDir?: string
    trigger: 'scheduled-task' | 'proactive-tick' | 'managed-flow-step'
    sourceId?: string
    sourceLabel?: string
    flowId?: string
    flowStepId?: string
    flowStepName?: string
  }
  /**
   * Official concurrent onQuery re-queue + drain field: when true, the turn
   * was already inside a stop-hook continuation. handlePromptSubmit aggregates
   * `commands.some(c => c.stopHookActive)` and passes it into query() so nested
   * stop hooks see stop_hook_active=true.
   */
  stopHookActive?: boolean
  /**
   * Official concurrent onQuery re-queue + drain field: remote/SDK client
   * platform string (e.g. mobile/web). Stamped onto queue entries from remote
   * inject paths; preserved across concurrent re-queue.
   */
  clientPlatform?: string
  /**
   * densable concurrent onQuery: Ad.verifiedSlackHumanTurn — when true, drain
   * stamps the matching user message so foreign_user_input guards treat it
   * as human Slack turn (not later/meta noise).
   */
  verifiedSlackHumanTurn?: boolean
  /**
   * densable concurrent onQuery: Ad.promptSource === "suggestion_accepted"
   * → inputSource: "suggestion_accepted". Other sources omit.
   */
  inputSource?: 'suggestion_accepted' | string
  /**
   * densable suppressWorkflowKeyword — skip ultracode keyword attachment
   * for this turn (e.g. suggestion accept / agent-view paths that must not
   * auto-opt into multi-agent orchestration).
   */
  suppressWorkflowKeyword?: boolean
  /**
   * Official Cuy `passive!==true` — wake/receipt drains skip these.
   * Omitted = active (same as official undefined).
   */
  passive?: boolean
  /**
   * densable Put / _Fn `usage` on background agent / workflow task-notification.
   */
  usage?: {
    totalTokens: number
    toolUses: number
    durationMs: number
  }
  /**
   * densable 2.1.289 poll_event enqueue bag. Drain treats mode==='poll-event'
   * (not a user prompt / slash). envelope is the event string (value).
   */
  pollEvent?: {
    kind: string
    envelope: string
    wake: boolean
    provenance?: unknown
    /** densable `VXe` declared row, spread onto pollEventDeclared. */
    declared?: unknown
    /** densable `V3` settleDropped callback. */
    settleDropped?: (error: Error) => void
    media?: unknown[]
  }
  /**
   * densable `mv` `handedOffTurn` on orphaned-permission enqueue.
   * `continues` = gold continues (prefer this orphan while !holdsBack).
   */
  handedOffTurn?: {
    toolUseIDs: string[]
    continues?: boolean
    kind?: 'run' | 'history' | 'stopped'
    messages?: unknown
    relayMarker?: { uuid: string; content: string } | 'malformed'
    fileNames?: Array<{ fileUuid: string; name: string }> | 'malformed'
    memoryLine?: {
      type: 'cowork_memory_context'
      uuid: string
      version: string | null
      content: string | null
    }
  }
  /**
   * densable `shouldQuery===false` — odo: orphan with handedOffTurn &&
   * !continues dequeues a queued-before prompt with this flag first.
   */
  shouldQuery?: boolean
  /**
   * Official 2.1.332 (#35) — marks a subagent completion notification routed
   * to an owner agent (or re-enqueued onto main when its owner stops).
   */
  childCompletion?: { handbackRecipient?: string; isCopied?: boolean }
  /**
   * densable 2.1.289 print task-notification coalesce — head held its model
   * query because a coalescable follower notification is next. Paired with
   * `shouldQuery:false` so processUserInput still records the notification
   * without starting a query turn.
   */
  queryHeldForNextTurn?: boolean
  /**
   * densable `$c` / Ph extras — optional stamps copied when print merges a
   * prompt batch. Absent = gold undefined.
   */
  drainOnly?: boolean
  resumedTurnUserMessageUuid?: string
  seededSummon?: boolean
  hearthRelayRows?: unknown
  hearthRelayThreadTs?: unknown
  hearthRelayMessageIds?: unknown
  inlinedImagePaths?: string[]
  taskDelivery?: unknown
  /** Official iie.run preserves these stamps when resurrecting a turn. */
  scheduledTaskId?: string
  scheduledFireId?: string
  fromConnector?: boolean
  textNotTyped?: boolean
  noPersonArrived?: boolean
  toolsUsed?: string[]
  answeredPost?: unknown
  emailSenderTurn?: unknown
  hostInitiator?: unknown
  localStdinOrigin?: boolean
  sessionChannelPersonTyped?: boolean
  projectsUserTurn?: boolean
  fileAttachments?: unknown[]
  /** densable Vwr token — live composer Enter only. */
  composerEnter?: unknown
  /** densable Unn `shouldWait` — plugin prompt.submit wait. */
  wait?: boolean
  /**
   * densable Enter Unn — mid-turn prompt is in the queue but Unn is still
   * running. Drain must not dequeue this head (gold KJ / btt Pe stop).
   */
  screeningPending?: boolean
  /**
   * densable YH `takeIdeSelectionForQueue` — stamped at mid-turn enqueue so
   * drain uses the selection captured at Enter, not the live IDE cursor.
   */
  ideSelection?: {
    lineCount: number
    lineStart?: number
    text?: string
    filePath?: string
    source?: 'diff' | string
  }
  /** densable Art `promptSubmitted` — Enter screening reuse. */
  promptSubmitted?: {
    text: string
    under: {
      permissionMode: string
      hooks: string
      plugins: string
      hooksSkippedByTrust: boolean
    }
    context?: string[]
    sessionTitle?: string
    stopped?: string
    messages?: unknown[]
  }
  ccrTurnId?: unknown
  traceContext?: { traceparent: string }
  linkedTraceContexts?: Array<{ traceparent: string }>
  turnAttributionKey?: unknown
  /** densable `inheritedTurnAttributionKey` — xbt for task-notification. */
  inheritedTurnAttributionKey?: string
  frameTiming?: { enqueuedWallMs: number }
  stampThreadState?: boolean
  attachmentSourceUuid?: unknown
  deliveryId?: unknown
  /**
   * densable print drain `artifactCommentTurn` — ELt allowlist
   * handoff|handback|seeded|unmarked. No local producer; threaded 1:1.
   */
  artifactCommentTurn?: unknown
  /** Official 2.1.336 #169 (`chunk-2rx0gnpg.js@2094` `khn`/`_Rr`): notification suppressed from querying because session is already at usage limit. */
  repeatsUsageLimitAlert?: boolean
}

/**
 * Type guard for image PastedContent with non-empty data. Empty-content
 * images (e.g. from a 0-byte file drag) yield empty base64 strings that
 * the API rejects with `image cannot be empty`. Use this at every site
 * that converts PastedContent → ImageBlockParam so the filter and the
 * ID list stay in sync.
 */
export function isValidImagePaste(c: PastedContent): boolean {
  return c.type === 'image' && c.content.length > 0
}

/** Extract image paste IDs from a QueuedCommand's pastedContents. */
export function getImagePasteIds(
  pastedContents: Record<number, PastedContent> | undefined,
): number[] | undefined {
  if (!pastedContents) {
    return undefined
  }
  const ids = Object.values(pastedContents)
    .filter(isValidImagePaste)
    .map(c => c.id)
  return ids.length > 0 ? ids : undefined
}

export type OrphanedPermission = {
  permissionResult: PermissionResult
  assistantMessage: AssistantMessage
}

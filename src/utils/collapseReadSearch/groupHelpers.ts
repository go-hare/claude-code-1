import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import {
  type BranchAction,
  type CommitKind,
  detectGitOperation,
  type PrAction,
} from 'src/tools/shared/gitOperationTracking.js'
import type {
  CollapsedReadSearchGroup,
  CollapsibleMessage,
  RenderableMessage,
  StopHookInfo,
} from '../../types/message.js'
import { isHumanLikeOrigin, NO_RESPONSE_REQUESTED } from '../messages.js'
import { NO_CONTENT_MESSAGE } from '../../constants/messages.js'
import { isFullscreenEnvEnabled } from '../fullscreen.js'
import { getContentItems, getFirstContentItem } from './contentHelpers.js'
import {
  leftoverDve,
  type LeftoverSpnMemo,
  leftoverTr,
  THOUGHT_FOR_MS_CAP,
} from './thinking.js'

export type WorkshopEditMarker = {
  count: number
  added: number
  removed: number
  spent: boolean
}

type GroupAccumulator = {
  messages: CollapsibleMessage[]
  searchCount: number
  readFilePaths: Set<string>
  // Count of read operations that don't have file paths (e.g., Bash cat commands)
  readOperationCount: number
  // Count of directory-listing operations (ls, tree, du)
  listCount: number
  toolUseIds: Set<string>
  // Memory file operation counts (tracked separately from regular counts)
  memorySearchCount: number
  memoryReadFilePaths: Set<string>
  memoryWriteCount: number
  // Team memory file operation counts (tracked separately)
  teamMemorySearchCount?: number
  teamMemoryReadFilePaths?: Set<string>
  teamMemoryWriteCount?: number
  // Non-memory search patterns for display beneath the collapsed summary
  nonMemSearchArgs: string[]
  /** Most recently added non-memory operation, pre-formatted for display */
  latestDisplayHint: string | undefined
  // MCP tool calls (tracked separately so display says "Queried slack" not "Read N files")
  mcpCallCount?: number
  mcpServerNames?: Set<string>
  // Bash commands that aren't search/read (tracked separately for "Ran N bash commands")
  bashCount?: number
  // Bash tool_use_id → command string, so tool results can be scanned for
  // commit SHAs / PR URLs (surfaced as "committed abc123, created PR #42")
  bashCommands?: Map<string, string>
  commits?: { sha: string; kind: CommitKind }[]
  pushes?: { branch: string }[]
  branches?: { ref: string; action: BranchAction }[]
  prs?: { number: number; url?: string; action: PrAction }[]
  gitOpBashCount?: number
  // PreToolUse hook timing absorbed from hook summary messages
  hookTotalMs: number
  hookCount: number
  hookInfos: StopHookInfo[]
  // relevant_memories attachments absorbed into this group (auto-injected
  // memories, not explicit Read calls). Paths mirrored into readFilePaths +
  // memoryReadFilePaths so the inline "recalled N memories" text is accurate.
  relevantMemories?: { path: string; content: string; mtimeMs: number }[]
  /**
   * densable workshopEditsByToolUseId — workshop writes stash real line deltas;
   * Qoi popsOutOnError tools stash zero-count markers so edv can eject on error.
   */
  workshopEditsByToolUseId?: Map<string, WorkshopEditMarker>
  workshopWriteCount?: number
  workshopLinesAdded?: number
  workshopLinesRemoved?: number
  scratchpadWriteCount?: number
  scratchpadLinesAdded?: number
  scratchpadLinesRemoved?: number
  accountMemoryReadKeys?: Set<string>
  accountMemorySearchCount?: number
  accountMemoryRecalls?: { paths: string[]; content: unknown }[]
  /** densable thoughtForMs — absorbed thinking duration (cap 600_000). */
  thoughtForMs?: number
  latestThinkingSummary?: string
}

/** densable Spn absorb — stamp summary unconditionally when non-blank. */
export function absorbThinking(
  msg: RenderableMessage,
  group: GroupAccumulator,
  lastTimestamp: string | undefined,
  memo: LeftoverSpnMemo,
): void {
  const summary = (memo.summary ??= leftoverTr(memo.thinking))
  if (summary) group.latestThinkingSummary = summary
  const ts = typeof msg.timestamp === 'string' ? msg.timestamp : undefined
  if (lastTimestamp !== undefined && ts !== undefined) {
    const delta = Date.parse(ts) - Date.parse(lastTimestamp)
    if (Number.isFinite(delta) && delta > 0) {
      group.thoughtForMs =
        (group.thoughtForMs ?? 0) + Math.min(delta, THOUGHT_FOR_MS_CAP)
    }
  }
  group.messages.push(msg as CollapsibleMessage)
}

/** densable J1p `Y1p` — thinking/redacted, attachment, or system. */
export function leftoverY1p(msg: RenderableMessage): boolean {
  if (leftoverDve(msg)) return true
  if (msg.type === 'attachment') return true
  if (msg.type === 'system') return true
  return false
}

/**
 * densable 2.1.289 `Bhe` — queued prompt that flushes the open group.
 * `!isMeta && jy(origin)` then channel / peer / slack-ping.
 */
export function leftoverUka(msg: RenderableMessage): boolean {
  if (msg.type !== 'attachment') return false
  const att = msg.attachment
  if (att.type !== 'queued_command' || att.commandMode !== 'prompt') {
    return false
  }
  const origin =
    att.origin !== null && typeof att.origin === 'object'
      ? (att.origin as { kind?: string })
      : undefined
  if (att.isMeta !== true && isHumanLikeOrigin(origin)) return true
  const kind = origin?.kind
  return kind === 'channel' || kind === 'peer' || kind === 'slack-ping'
}

type QueueOrigin = { kind?: string; senderTaskId?: string }

function leftoverQueueOrigin(msg: RenderableMessage): QueueOrigin | undefined {
  if (msg.type !== 'attachment' || msg.attachment.type !== 'queued_command') {
    return undefined
  }
  const origin = msg.attachment.origin
  if (origin === null || typeof origin !== 'object') return undefined
  return origin as QueueOrigin
}

/** densable 2.1.289 `uM` — peer with a sender, or an observer. */
function leftoverUm(origin: QueueOrigin | undefined): boolean {
  return (
    (origin?.kind === 'peer' && origin.senderTaskId !== undefined) ||
    origin?.kind === 'observer'
  )
}

/** densable 2.1.289 `ywr` — task-notification queued commands flush. */
function leftoverYwr(msg: RenderableMessage): boolean {
  return (
    msg.type === 'attachment' &&
    msg.attachment.type === 'queued_command' &&
    msg.attachment.commandMode === 'task-notification'
  )
}

/** densable 2.1.289 `_wr` — observer / coordinator queued commands flush. */
function leftoverWr(msg: RenderableMessage): boolean {
  if (msg.type !== 'attachment' || msg.attachment.type !== 'queued_command') {
    return false
  }
  const origin = leftoverQueueOrigin(msg)
  return leftoverUm(origin) || origin?.kind === 'coordinator'
}

const LEFTOVER_SHUTDOWN_KEYS = new Set([
  'type',
  'requestId',
  'from',
  'timestamp',
  'paneId',
  'backendType',
])

function leftoverMailboxRecord(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

/** densable `kT(Lgt(), text)` — strict shutdown_approved JSON. */
function leftoverShutdownApproved(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as unknown
    if (!leftoverMailboxRecord(parsed) || Array.isArray(parsed)) return false
    for (const key of Object.keys(parsed)) {
      if (!LEFTOVER_SHUTDOWN_KEYS.has(key)) return false
    }
    if (parsed.type !== 'shutdown_approved') return false
    if (typeof parsed.requestId !== 'string') return false
    if (typeof parsed.from !== 'string') return false
    if (typeof parsed.timestamp !== 'string') return false
    if (parsed.paneId !== undefined && typeof parsed.paneId !== 'string') {
      return false
    }
    if (
      parsed.backendType !== undefined &&
      typeof parsed.backendType !== 'string'
    ) {
      return false
    }
    return true
  } catch {
    return false
  }
}

/** densable `Fgt` — mailbox rows that are not a bare shutdown_approved frame. */
function leftoverFgt(messages: unknown[]): unknown[] {
  return messages.filter(row => {
    if (!leftoverMailboxRecord(row)) return false
    if (row.provenance === 'forged') return true
    if (row.summary !== undefined && typeof row.summary !== 'string') {
      return true
    }
    if (typeof row.summary === 'string' && row.summary.trim() !== '') {
      return true
    }
    if (typeof row.text !== 'string') return true
    return !leftoverShutdownApproved(row.text)
  })
}

/** densable `kwr` — teammate_mailbox with a visible message flushes. */
function leftoverKwr(msg: RenderableMessage): boolean {
  if (msg.type !== 'attachment' || msg.attachment.type !== 'teammate_mailbox') {
    return false
  }
  const mailbox = msg.attachment.messages
  return Array.isArray(mailbox) && leftoverFgt(mailbox).length > 0
}

/** densable 2.1.289 `_Mr` — Bhe || ywr || _wr || kwr. */
export function leftoverMr(msg: RenderableMessage): boolean {
  return (
    leftoverUka(msg) || leftoverYwr(msg) || leftoverWr(msg) || leftoverKwr(msg)
  )
}

/** densable `hj` — non-empty string line count. */
function leftoverLineCount(value: unknown): number {
  if (typeof value !== 'string' || value.length === 0) return 0
  let lines = 1
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) === 10) lines++
  }
  return lines
}

/** densable `Bcn` — added/removed lines for Write/Edit. */
export function leftoverEditLines(
  toolName: string,
  msg: RenderableMessage,
): { added: number; removed: number } {
  const blocks =
    msg.type === 'grouped_tool_use'
      ? msg.messages.map(row => getFirstContentItem(row.message?.content))
      : msg.type === 'assistant'
        ? [getFirstContentItem(msg.message?.content)]
        : []
  let added = 0
  let removed = 0
  for (const block of blocks) {
    if (block?.type !== 'tool_use') continue
    const input = (block as { input?: unknown }).input
    if (input === null || typeof input !== 'object') continue
    const row = input as {
      edits?: unknown
      new_string?: unknown
      old_string?: unknown
      content?: unknown
    }
    if (toolName === FILE_EDIT_TOOL_NAME) {
      if (Array.isArray(row.edits)) {
        for (const edit of row.edits) {
          if (edit === null || typeof edit !== 'object') continue
          const pair = edit as { new_string?: unknown; old_string?: unknown }
          added += leftoverLineCount(pair.new_string)
          removed += leftoverLineCount(pair.old_string)
        }
      } else {
        added += leftoverLineCount(row.new_string)
        removed += leftoverLineCount(row.old_string)
      }
    } else if (toolName === FILE_WRITE_TOOL_NAME) {
      added += leftoverLineCount(row.content)
    }
  }
  return { added, removed }
}

/** densable `QRe`. */
export function leftoverQre(filePath: string): string {
  return ('/' + filePath).replace(/\/{2,}/g, '/')
}

/** densable `awr` — own `path` string or string array, cap 20. */
function leftoverAwr(input: unknown): string[] {
  if (input === null || typeof input !== 'object') return []
  const desc = Object.getOwnPropertyDescriptor(input, 'path')
  if (!desc || !('value' in desc)) return []
  const value = desc.value
  if (typeof value === 'string') return [leftoverQre(value)]
  if (value === null || typeof value !== 'object' || !Array.isArray(value)) {
    return []
  }
  if (!Number.isSafeInteger(value.length)) return []
  const out: string[] = []
  for (let i = 0; i < value.length && i < 20; i++) {
    const item = Object.getOwnPropertyDescriptor(value, i)
    if (item && 'value' in item && typeof item.value === 'string') {
      out.push(leftoverQre(item.value))
    }
  }
  return out
}

export function leftoverAccountMemoryPaths(msg: RenderableMessage): string[] {
  const blocks =
    msg.type === 'grouped_tool_use'
      ? msg.messages.map(row => getFirstContentItem(row.message?.content))
      : msg.type === 'assistant'
        ? [getFirstContentItem(msg.message?.content)]
        : []
  const paths: string[] = []
  for (const block of blocks) {
    if (block?.type !== 'tool_use') continue
    paths.push(...leftoverAwr((block as { input?: unknown }).input))
  }
  return paths
}

/** densable `gwr` — bashEditDiff result that should eject the tool use. */
export function leftoverGwr(msg: RenderableMessage): boolean {
  if (msg.type !== 'user') return false
  const raw = msg.toolUseResult
  if (raw === null || typeof raw !== 'object' || !('bashEditDiff' in raw)) {
    return false
  }
  const diff = (raw as { bashEditDiff?: unknown }).bashEditDiff
  if (diff === null || typeof diff !== 'object') return false
  const row = diff as Record<string, unknown>
  const skipped = 'skipped' in row && Boolean(row.skipped)
  const unavailableEmpty =
    'unavailable' in row &&
    Boolean(row.unavailable) &&
    'files' in row &&
    Array.isArray(row.files) &&
    row.files.length === 0 &&
    'moreFiles' in row &&
    row.moreFiles === 0
  return !(skipped || unavailableEmpty)
}

/** densable `bwr` — cowork context until an account_memory_recall. */
export function leftoverBwr(
  messages: RenderableMessage[],
  index: number,
): boolean {
  for (let i = index + 1; i < messages.length; i++) {
    const next = messages[i]
    if (next?.type !== 'attachment') return false
    if (next.attachment.type === 'account_memory_recall') return true
    if (next.attachment.type !== 'cowork_memory_context') return false
  }
  return false
}

/** densable `Swr` — checkpoint skips these attachments. */
export function leftoverSwr(msg: RenderableMessage | undefined): boolean {
  return (
    msg?.type === 'attachment' &&
    (msg.attachment.type === 'relevant_memories' ||
      msg.attachment.type === 'cowork_memory_context')
  )
}

/** densable `Lka` / `K1p` — sentinel assistant text is skippable, not a breaker. */
export function leftoverLka(msg: RenderableMessage): boolean {
  if (msg.type !== 'assistant') return false
  const content = getFirstContentItem(msg.message?.content)
  if (content?.type !== 'text') return false
  const text = (content as { text?: unknown }).text
  if (typeof text !== 'string') return false
  return text.trim() === NO_CONTENT_MESSAGE || text === NO_RESPONSE_REQUESTED
}

/**
 * Scan a bash tool result for commit SHAs and PR URLs and push them into the
 * group accumulator. Called only for results whose tool_use_id was recorded
 * in bashCommands (non-search/read bash).
 */
export function scanBashResultForGitOps(
  msg: CollapsibleMessage,
  group: GroupAccumulator,
): void {
  if (msg.type !== 'user') return
  const out = msg.toolUseResult as
    | { stdout?: string; stderr?: string }
    | undefined
  if (!out?.stdout && !out?.stderr) return
  // git push writes the ref update to stderr — scan both streams.
  const combined = (out.stdout ?? '') + '\n' + (out.stderr ?? '')
  for (const c of getContentItems(msg.message?.content)) {
    if (c.type !== 'tool_result') continue
    const toolResult = c as { type: 'tool_result'; tool_use_id: string }
    const command = group.bashCommands?.get(toolResult.tool_use_id)
    if (!command) continue
    const {
      commit,
      push,
      branch,
      pr: rawPr,
    } = detectGitOperation(command, combined)
    const pr = rawPr?.changed === false ? undefined : rawPr
    if (commit) group.commits?.push(commit)
    if (push) group.pushes?.push(push)
    if (branch) group.branches?.push(branch)
    if (pr) group.prs?.push(pr)
    if (commit || push || branch || pr) {
      group.gitOpBashCount = (group.gitOpBashCount ?? 0) + 1
    }
  }
}

/**
 * densable edv — on error tool_result, spend workshopEditsByToolUseId markers
 * (real workshop writes reverse their counts; Qoi zero-count markers just mark
 * spent so the caller can eject the absorb from the collapse group).
 */
export function applyWorkshopEditsOnError(
  msg: RenderableMessage,
  group: GroupAccumulator,
): boolean {
  if (msg.type !== 'user' || !group.workshopEditsByToolUseId) return false
  let spent = false
  for (const c of getContentItems(msg.message?.content)) {
    if (c.type !== 'tool_result') continue
    const toolResult = c as {
      type: 'tool_result'
      tool_use_id: string
      is_error?: boolean
    }
    if (!toolResult.is_error) continue
    const marker = group.workshopEditsByToolUseId.get(toolResult.tool_use_id)
    if (!marker || marker.spent) continue
    marker.spent = true
    group.workshopWriteCount = Math.max(
      0,
      (group.workshopWriteCount ?? 0) - marker.count,
    )
    group.workshopLinesAdded = Math.max(
      0,
      (group.workshopLinesAdded ?? 0) - marker.added,
    )
    group.workshopLinesRemoved = Math.max(
      0,
      (group.workshopLinesRemoved ?? 0) - marker.removed,
    )
    spent = true
  }
  return spent
}

export function createEmptyGroup(): GroupAccumulator {
  const group: GroupAccumulator = {
    messages: [],
    searchCount: 0,
    readFilePaths: new Set(),
    readOperationCount: 0,
    listCount: 0,
    toolUseIds: new Set(),
    memorySearchCount: 0,
    memoryReadFilePaths: new Set(),
    memoryWriteCount: 0,
    nonMemSearchArgs: [],
    latestDisplayHint: undefined,
    hookTotalMs: 0,
    hookCount: 0,
    hookInfos: [],
    thoughtForMs: 0,
    latestThinkingSummary: undefined,
  }
  if (feature('TEAMMEM')) {
    group.teamMemorySearchCount = 0
    group.teamMemoryReadFilePaths = new Set()
    group.teamMemoryWriteCount = 0
  }
  group.mcpCallCount = 0
  group.mcpServerNames = new Set()
  if (isFullscreenEnvEnabled()) {
    group.bashCount = 0
    group.bashCommands = new Map()
    group.commits = []
    group.pushes = []
    group.branches = []
    group.prs = []
    group.gitOpBashCount = 0
  }
  return group
}

export function createCollapsedGroup(
  group: GroupAccumulator,
): CollapsedReadSearchGroup {
  const firstMsg = group.messages[0]!
  // When file-path-based reads exist, use unique file count (Set.size) only.
  // Adding bash operation count on top would double-count — e.g. Read(README.md)
  // followed by Bash(wc -l README.md) should still show as 1 file, not 2.
  // Fall back to operation count only when there are no file-path reads (bash-only).
  const totalReadCount =
    group.readFilePaths.size > 0
      ? group.readFilePaths.size
      : group.readOperationCount
  // memoryReadFilePaths ⊆ readFilePaths (both populated from Read tool calls),
  // so this count is safe to subtract from totalReadCount at readCount below.
  // Absorbed relevant_memories attachments are NOT in readFilePaths — added
  // separately after the subtraction so readCount stays correct.
  const toolMemoryReadCount = group.memoryReadFilePaths.size
  const memoryReadCount =
    toolMemoryReadCount + (group.relevantMemories?.length ?? 0)
  // Non-memory read file paths: exclude memory and team memory paths
  const teamMemReadPaths = feature('TEAMMEM')
    ? group.teamMemoryReadFilePaths
    : undefined
  const nonMemReadFilePaths = [...group.readFilePaths].filter(
    p =>
      !group.memoryReadFilePaths.has(p) && !(teamMemReadPaths?.has(p) ?? false),
  )
  const teamMemSearchCount = feature('TEAMMEM')
    ? (group.teamMemorySearchCount ?? 0)
    : 0
  const teamMemReadCount = feature('TEAMMEM')
    ? (group.teamMemoryReadFilePaths?.size ?? 0)
    : 0
  const teamMemWriteCount = feature('TEAMMEM')
    ? (group.teamMemoryWriteCount ?? 0)
    : 0
  const result: CollapsedReadSearchGroup = {
    type: 'collapsed_read_search',
    // Subtract memory + team memory counts so regular counts only reflect non-memory operations
    searchCount: Math.max(
      0,
      group.searchCount - group.memorySearchCount - teamMemSearchCount,
    ),
    readCount: Math.max(
      0,
      totalReadCount - toolMemoryReadCount - teamMemReadCount,
    ),
    listCount: group.listCount,
    // REPL operations are absorbed silently without incrementing counts
    // (see REPL_TOOL_NAME handling in toolClassification.ts), so replCount in
    // collapsed groups is always 0. The replCount field is kept for
    // sub-agent progress display in AgentTool/UI.tsx which has a separate code path.
    replCount: 0,
    memorySearchCount: group.memorySearchCount,
    memoryReadCount,
    memoryWriteCount: group.memoryWriteCount,
    readFilePaths: nonMemReadFilePaths,
    searchArgs: group.nonMemSearchArgs,
    latestDisplayHint: group.latestDisplayHint,
    messages: group.messages,
    displayMessage: firstMsg,
    uuid: `collapsed-${firstMsg.uuid}` as UUID,
    timestamp: firstMsg.timestamp,
  }
  if (feature('TEAMMEM')) {
    result.teamMemorySearchCount = teamMemSearchCount
    result.teamMemoryReadCount = teamMemReadCount
    result.teamMemoryWriteCount = teamMemWriteCount
  }
  if ((group.mcpCallCount ?? 0) > 0) {
    result.mcpCallCount = group.mcpCallCount
    result.mcpServerNames = [...(group.mcpServerNames ?? [])]
  }
  if (isFullscreenEnvEnabled()) {
    if ((group.bashCount ?? 0) > 0) {
      result.bashCount = group.bashCount
      result.gitOpBashCount = group.gitOpBashCount
    }
    if ((group.commits?.length ?? 0) > 0) result.commits = group.commits
    if ((group.pushes?.length ?? 0) > 0) result.pushes = group.pushes
    if ((group.branches?.length ?? 0) > 0) result.branches = group.branches
    if ((group.prs?.length ?? 0) > 0) result.prs = group.prs
  }
  if (group.hookCount > 0) {
    result.hookTotalMs = group.hookTotalMs
    result.hookCount = group.hookCount
    result.hookInfos = group.hookInfos
  }
  if (group.relevantMemories && group.relevantMemories.length > 0) {
    result.relevantMemories = group.relevantMemories
  }
  if ((group.thoughtForMs ?? 0) > 0) {
    result.thoughtForMs = group.thoughtForMs
  }
  if (group.latestThinkingSummary !== undefined) {
    result.latestThinkingSummary = group.latestThinkingSummary
  }
  if ((group.accountMemoryReadKeys?.size ?? 0) > 0) {
    result.accountMemoryReadKeys = [...(group.accountMemoryReadKeys ?? [])]
  }
  if ((group.accountMemorySearchCount ?? 0) > 0) {
    result.accountMemorySearchCount = group.accountMemorySearchCount
  }
  if ((group.accountMemoryRecalls?.length ?? 0) > 0) {
    result.accountMemoryRecalls = group.accountMemoryRecalls
  }
  if ((group.scratchpadWriteCount ?? 0) > 0) {
    result.scratchpadWriteCount = group.scratchpadWriteCount
    result.scratchpadLinesAdded = group.scratchpadLinesAdded
    result.scratchpadLinesRemoved = group.scratchpadLinesRemoved
  }
  if ((group.workshopWriteCount ?? 0) > 0) {
    result.workshopWriteCount = group.workshopWriteCount
    result.workshopLinesAdded = group.workshopLinesAdded
    result.workshopLinesRemoved = group.workshopLinesRemoved
  }
  return result
}

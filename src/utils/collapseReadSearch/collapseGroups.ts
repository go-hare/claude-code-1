import { feature } from 'bun:bundle'
import { getCwdState } from '../../bootstrap/state.js'
import type { Tools } from '../../Tool.js'
import { extractBashCommentLabel } from 'src/tools/BashTool/commentLabel.js'
import type { RenderableMessage } from '../../types/message.js'
import { getDisplayPath } from '../file.js'
import { isFullscreenEnvEnabled } from '../fullscreen.js'
import { isAutoManagedMemoryFile } from '../memoryFileDetection.js'
import { extractSafeToolInputFields } from '../safeToolInput.js'
import { getContentItems, getFirstContentItem } from './contentHelpers.js'
import {
  commandAsHint,
  countToolUses,
  getCollapsibleToolInfo,
  getFilePathFromToolInput,
  getFilePathsFromReadMessage,
  getToolUseIdsFromMessage,
  isCollapsibleToolResult,
  isCollapsibleToolUse,
  isMemorySearch,
  isPreToolHookSummary,
} from './toolClassification.js'
import { leftoverSpn, leftoverXut } from './thinking.js'
import {
  absorbThinking,
  applyWorkshopEditsOnError,
  createCollapsedGroup,
  createEmptyGroup,
  leftoverAccountMemoryPaths,
  leftoverBwr,
  leftoverEditLines,
  leftoverGwr,
  leftoverLka,
  leftoverMr,
  leftoverQre,
  leftoverSwr,
  leftoverUka,
  leftoverY1p,
  scanBashResultForGitOps,
  type WorkshopEditMarker,
} from './groupHelpers.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const teamMemOps = feature('TEAMMEM')
  ? (require('../teamMemoryOps.js') as typeof import('../teamMemoryOps.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

const LEFTOVER_COLLAPSE_CHECKPOINT = 32

type LeftoverCollapseCheckpoint = {
  inputIndex: number
  resultLength: number
  prevTimestamp: string | undefined
}

type LeftoverCollapseCacheKey = {
  tools: Tools
  replVerbose: boolean
  fullscreenEnv: boolean
  cwd: string
}

/** densable `Wcn` — resume a collapse when the message prefix is unchanged. */
export class LeftoverCollapseCache {
  #messages: RenderableMessage[] = []
  #results: RenderableMessage[] = []
  #key: LeftoverCollapseCacheKey | undefined
  #checkpoints: LeftoverCollapseCheckpoint[] = []

  resume(
    messages: RenderableMessage[],
    key: LeftoverCollapseCacheKey,
  ): {
    start: number
    result: RenderableMessage[]
    prevTimestamp: string | undefined
  } {
    let hit = -1
    const prev = this.#key
    if (
      prev !== undefined &&
      prev.tools === key.tools &&
      prev.replVerbose === key.replVerbose &&
      prev.fullscreenEnv === key.fullscreenEnv &&
      prev.cwd === key.cwd
    ) {
      const stored = this.#messages
      const limit = Math.min(stored.length, messages.length)
      let prefix = 0
      while (prefix < limit && stored[prefix] === messages[prefix]) prefix++
      for (let i = this.#checkpoints.length - 1; i >= 0; i--) {
        if ((this.#checkpoints[i]?.inputIndex ?? 0) <= prefix) {
          hit = i
          break
        }
      }
    } else {
      this.#key = key
    }
    this.#checkpoints.length = hit + 1
    this.#messages = messages
    const point = hit >= 0 ? this.#checkpoints[hit] : undefined
    const start = point?.inputIndex ?? 0
    const result =
      point === undefined ? [] : this.#results.slice(0, point.resultLength)
    this.#results = result
    return { start, result, prevTimestamp: point?.prevTimestamp }
  }

  checkpoint(
    inputIndex: number,
    resultLength: number,
    prevTimestamp: string | undefined,
  ): void {
    const last = this.#checkpoints.at(-1)
    if (
      last === undefined ||
      inputIndex - last.inputIndex >= LEFTOVER_COLLAPSE_CHECKPOINT
    ) {
      this.#checkpoints.push({ inputIndex, resultLength, prevTimestamp })
    }
  }

  reset(): void {
    this.#messages = []
    this.#results = []
    this.#key = undefined
    this.#checkpoints = []
  }
}

type LeftoverCollapseOptions = {
  /** densable `yMr` `transcriptV2` — return the messages unchanged. */
  transcriptV2?: boolean
  /** densable `yMr` `expandRows` — keep rows, dedupe hook decisions. */
  expandRows?: boolean
  /** Stable `Wcn`. Omitted calls use a fresh cache, same as gold's default. */
  cache?: LeftoverCollapseCache
}

function leftoverOve(rows: RenderableMessage[]): RenderableMessage[] {
  const seen = new Set<string>()
  const out: RenderableMessage[] = []
  for (const row of rows) {
    if (
      row.type === 'attachment' &&
      row.attachment.type === 'hook_permission_decision'
    ) {
      const decision = String(row.attachment.decision)
      const hookEvent = String(row.attachment.hookEvent)
      const key = `${decision}:${hookEvent}`
      if (seen.has(key)) continue
      seen.add(key)
    }
    out.push(row)
  }
  return out
}

function leftoverTpn(msg: RenderableMessage): boolean {
  if (msg.type === 'assistant') {
    return getFirstContentItem(msg.message?.content)?.type === 'tool_use'
  }
  if (msg.type === 'grouped_tool_use') {
    return (
      getFirstContentItem(msg.messages[0]?.message?.content)?.type ===
      'tool_use'
    )
  }
  return false
}

/** densable `yMr` expandRows pass. */
function leftoverExpandRows(
  messages: RenderableMessage[],
  tools: Tools,
): RenderableMessage[] {
  if (
    !messages.some(
      msg =>
        msg.type === 'attachment' &&
        msg.attachment.type === 'hook_permission_decision',
    )
  ) {
    return messages
  }
  const out: RenderableMessage[] = []
  let bucket: RenderableMessage[] = []
  let ids = new Set<string>()
  for (const msg of messages) {
    const info = leftoverTpn(msg) ? getCollapsibleToolInfo(msg, tools) : null
    if (info) {
      for (const id of getToolUseIdsFromMessage(msg)) ids.add(id)
      bucket.push(msg)
    } else if (leftoverSpn(msg) !== undefined && !leftoverXut(msg)) {
      bucket.push(msg)
    } else if (
      bucket.length > 0 &&
      !leftoverUka(msg) &&
      (isCollapsibleToolResult(msg, ids) ||
        leftoverY1p(msg) ||
        leftoverLka(msg))
    ) {
      bucket.push(msg)
    } else {
      out.push(...leftoverOve(bucket), msg)
      bucket = []
      ids = new Set()
    }
  }
  out.push(...leftoverOve(bucket))
  return out
}

/**
 * Collapse consecutive Read/Search operations into summary groups.
 *
 * Rules:
 * - Groups consecutive search/read tool uses (Grep, Glob, Read, and Bash search/read commands)
 * - Includes their corresponding tool results in the group
 * - Breaks groups when assistant text appears
 */
export function collapseReadSearchGroups(
  messages: RenderableMessage[],
  tools: Tools,
  options: LeftoverCollapseOptions = {},
): RenderableMessage[] {
  const cache = options.cache ?? new LeftoverCollapseCache()
  if (options.transcriptV2) {
    cache.reset()
    return messages
  }
  if (options.expandRows) {
    cache.reset()
    return leftoverExpandRows(messages, tools)
  }
  const resumed = cache.resume(messages, {
    tools,
    replVerbose: false,
    fullscreenEnv: isFullscreenEnvEnabled(),
    cwd: getCwdState(),
  })
  const result = resumed.result
  let currentGroup = createEmptyGroup()
  let deferredSkippable: RenderableMessage[] = []
  let lastTimestamp = resumed.prevTimestamp
  let stashedMemories:
    | { path: string; content: string; mtimeMs: number }[]
    | undefined

  // densable J1p `a()`: drain deferred skippable rows, dropping duplicate
  // hook_permission_decision keys (`decision:hookEvent`).
  function leftoverEmitDeferred(): void {
    result.push(...leftoverOve(deferredSkippable))
    deferredSkippable = []
  }

  // densable J1p `l()` / `ve()`: open group always emits, then `a()`.
  function flushGroup(): void {
    if (currentGroup.messages.length === 0) return
    result.push(createCollapsedGroup(currentGroup))
    leftoverEmitDeferred()
    currentGroup = createEmptyGroup()
  }

  // densable 2.1.289 yMr — virtual rows stay in the chain. ULt absorbs REPL.
  for (let index = resumed.start; index < messages.length; index++) {
    const msg = messages[index]!
    if (
      currentGroup.messages.length === 0 &&
      deferredSkippable.length === 0 &&
      stashedMemories === undefined &&
      !leftoverSwr(messages[index - 1]) &&
      index >= resumed.start
    ) {
      cache.checkpoint(index, result.length, lastTimestamp)
    }
    if (isCollapsibleToolUse(msg, tools)) {
      // densable: tool use clears latestThinkingSummary on the open group.
      currentGroup.latestThinkingSummary = undefined
      const toolInfo = getCollapsibleToolInfo(msg, tools)!

      if (toolInfo.isMemoryWrite) {
        // Memory file write/edit — check if it's team memory
        const count = countToolUses(msg)
        if (
          feature('TEAMMEM') &&
          teamMemOps?.isTeamMemoryWriteOrEdit(toolInfo.name, toolInfo.input)
        ) {
          currentGroup.teamMemoryWriteCount =
            (currentGroup.teamMemoryWriteCount ?? 0) + count
        } else {
          currentGroup.memoryWriteCount += count
        }
      } else if (toolInfo.isWorkshopWrite) {
        const count = countToolUses(msg)
        const lines = leftoverEditLines(toolInfo.name, msg)
        currentGroup.workshopWriteCount =
          (currentGroup.workshopWriteCount ?? 0) + count
        currentGroup.workshopLinesAdded =
          (currentGroup.workshopLinesAdded ?? 0) + lines.added
        currentGroup.workshopLinesRemoved =
          (currentGroup.workshopLinesRemoved ?? 0) + lines.removed
        const marker: WorkshopEditMarker = {
          count,
          added: lines.added,
          removed: lines.removed,
          spent: false,
        }
        currentGroup.workshopEditsByToolUseId ??= new Map()
        for (const id of getToolUseIdsFromMessage(msg)) {
          currentGroup.workshopEditsByToolUseId.set(id, marker)
        }
        const filePath = getFilePathFromToolInput(toolInfo.input)
        if (filePath) {
          const hint = getDisplayPath(filePath)
          if (hint) currentGroup.latestDisplayHint = hint
        }
      } else if (toolInfo.isScratchpadWrite) {
        const count = countToolUses(msg)
        const lines = leftoverEditLines(toolInfo.name, msg)
        currentGroup.scratchpadWriteCount =
          (currentGroup.scratchpadWriteCount ?? 0) + count
        currentGroup.scratchpadLinesAdded =
          (currentGroup.scratchpadLinesAdded ?? 0) + lines.added
        currentGroup.scratchpadLinesRemoved =
          (currentGroup.scratchpadLinesRemoved ?? 0) + lines.removed
        const filePath = getFilePathFromToolInput(toolInfo.input)
        if (filePath) {
          const hint = getDisplayPath(filePath)
          if (hint) currentGroup.latestDisplayHint = hint
        }
      } else if (toolInfo.isAbsorbedSilently) {
        // Snip/SearchExtraTools/Qoi absorbed silently — no count, no summary text.
        // Hidden from the default view but still shown in verbose mode
        // (Ctrl+O) via the groupMessages iteration in CollapsedReadSearchContent.
        // densable: popsOutOnError Qoi tools register zero-count workshop markers
        // so an error tool_result can eject them from the group (edv).
        if (toolInfo.popsOutOnError) {
          const marker: WorkshopEditMarker = {
            count: 0,
            added: 0,
            removed: 0,
            spent: false,
          }
          currentGroup.workshopEditsByToolUseId ??= new Map()
          for (const id of getToolUseIdsFromMessage(msg)) {
            currentGroup.workshopEditsByToolUseId.set(id, marker)
          }
        }
      } else if (toolInfo.accountMemory === 'read') {
        currentGroup.accountMemoryReadKeys ??= new Set()
        const paths = leftoverAccountMemoryPaths(msg)
        const keys = paths.length > 0 ? paths : getToolUseIdsFromMessage(msg)
        for (const key of keys) currentGroup.accountMemoryReadKeys.add(key)
      } else if (toolInfo.accountMemory === 'search') {
        const count = countToolUses(msg)
        currentGroup.accountMemorySearchCount =
          (currentGroup.accountMemorySearchCount ?? 0) + count
      } else if (toolInfo.mcpServerName) {
        // MCP search/read — counted separately so the summary says
        // "Queried slack N times" instead of "Read N files".
        const count = countToolUses(msg)
        currentGroup.mcpCallCount = (currentGroup.mcpCallCount ?? 0) + count
        currentGroup.mcpServerNames?.add(toolInfo.mcpServerName)
        // densable nst: only string query becomes display hint
        const { query } = extractSafeToolInputFields(toolInfo.input)
        if (query) {
          currentGroup.latestDisplayHint = `"${query}"`
        }
      } else if (
        isFullscreenEnvEnabled() &&
        toolInfo.isBash &&
        !toolInfo.isSearch &&
        !toolInfo.isList &&
        !toolInfo.isRead
      ) {
        // #193 (2.1.326): never double-count a search, listing, or read Bash call
        // as a shell command — for grouped_tool_use batches, classify per inner call.
        const innerMessages =
          msg.type === 'grouped_tool_use' ? msg.messages : [msg]
        let nonSearchBashCount = 0
        for (const inner of innerMessages) {
          const innerInfo =
            msg.type === 'grouped_tool_use'
              ? getCollapsibleToolInfo(inner, tools)
              : toolInfo
          if (innerInfo?.isList) {
            currentGroup.listCount += countToolUses(inner)
            const { command } = extractSafeToolInputFields(innerInfo.input)
            if (command) currentGroup.latestDisplayHint = commandAsHint(command)
            continue
          }
          if (innerInfo?.isSearch) {
            currentGroup.searchCount += countToolUses(inner)
            const { pattern } = extractSafeToolInputFields(innerInfo.input)
            if (pattern) {
              currentGroup.nonMemSearchArgs.push(pattern)
              currentGroup.latestDisplayHint = `"${pattern}"`
            }
            continue
          }
          if (innerInfo?.isRead) {
            const fps = getFilePathsFromReadMessage(inner)
            for (const fp of fps) {
              currentGroup.readFilePaths.add(fp)
              currentGroup.latestDisplayHint = getDisplayPath(fp)
            }
            if (fps.length === 0) {
              currentGroup.readOperationCount += countToolUses(inner)
            }
            continue
          }
          nonSearchBashCount += countToolUses(inner)
          const { command } = extractSafeToolInputFields(
            innerInfo?.input ?? toolInfo.input,
          )
          if (command) {
            // Prefer the stripped `# comment` if present (it's what Claude wrote
            // for the human — same trigger as the comment-as-label tool-use render).
            currentGroup.latestDisplayHint =
              extractBashCommentLabel(command) ?? commandAsHint(command)
            // Remember tool_use_id → command so the result (arriving next) can
            // be scanned for commit SHA / PR URL.
            for (const id of getToolUseIdsFromMessage(inner)) {
              currentGroup.bashCommands?.set(id, command)
            }
          }
        }
        currentGroup.bashCount =
          (currentGroup.bashCount ?? 0) + nonSearchBashCount
      } else if (toolInfo.isList) {
        // Directory-listing bash commands (ls, tree, du) — counted separately
        // so the summary says "Listed N directories" instead of "Read N files".
        currentGroup.listCount += countToolUses(msg)
        const { command } = extractSafeToolInputFields(toolInfo.input)
        if (command) {
          currentGroup.latestDisplayHint = commandAsHint(command)
        }
      } else if (toolInfo.isSearch) {
        // Use the isSearch flag from the tool to properly categorize bash search commands
        const count = countToolUses(msg)
        currentGroup.searchCount += count
        // Check if the search targets memory files (via path or glob pattern)
        if (
          feature('TEAMMEM') &&
          teamMemOps?.isTeamMemorySearch(toolInfo.input)
        ) {
          currentGroup.teamMemorySearchCount =
            (currentGroup.teamMemorySearchCount ?? 0) + count
        } else if (isMemorySearch(toolInfo.input)) {
          currentGroup.memorySearchCount += count
        } else {
          // Regular (non-memory) search — collect pattern for display
          const { pattern } = extractSafeToolInputFields(toolInfo.input)
          if (pattern) {
            currentGroup.nonMemSearchArgs.push(pattern)
            currentGroup.latestDisplayHint = `"${pattern}"`
          }
        }
      } else {
        // For reads, track unique file paths instead of counting operations
        const filePaths = getFilePathsFromReadMessage(msg)
        for (const filePath of filePaths) {
          currentGroup.readFilePaths.add(filePath)
          if (feature('TEAMMEM') && teamMemOps?.isTeamMemFile(filePath)) {
            currentGroup.teamMemoryReadFilePaths?.add(filePath)
          } else if (isAutoManagedMemoryFile(filePath)) {
            currentGroup.memoryReadFilePaths.add(filePath)
          } else {
            // Non-memory file read — update display hint
            currentGroup.latestDisplayHint = getDisplayPath(filePath)
          }
        }
        // If no file paths found (e.g., Bash read commands like ls, cat), count the operations
        if (filePaths.length === 0) {
          currentGroup.readOperationCount += countToolUses(msg)
          // Use the Bash command as the display hint (truncated for readability)
          const { command } = extractSafeToolInputFields(toolInfo.input)
          if (command) {
            currentGroup.latestDisplayHint = commandAsHint(command)
          }
        }
      }

      // Track tool use IDs for matching results
      for (const id of getToolUseIdsFromMessage(msg)) {
        currentGroup.toolUseIds.add(id)
      }

      currentGroup.messages.push(msg)
    } else if (
      isCollapsibleToolResult(msg, currentGroup.toolUseIds) &&
      applyWorkshopEditsOnError(msg, currentGroup)
    ) {
      // densable: error tool_result for popsOutOnError absorb (or workshop write)
      // — if the last group message's tool_use_ids are all errored and the group
      // has no hooks/memories yet, eject that absorb out of the collapsed group.
      const last = currentGroup.messages.at(-1)
      const lastIds = last ? getToolUseIdsFromMessage(last) : []
      // CollapsibleMessage predicate excludes `user` at the type level even though
      // isCollapsibleToolResult only returns true for user tool_results — read via
      // RenderableMessage to keep densable edv eject logic typed.
      const resultMsg = msg as RenderableMessage
      const erroredIds = new Set(
        resultMsg.type === 'user'
          ? getContentItems(resultMsg.message?.content).flatMap(c =>
              c.type === 'tool_result' && (c as { is_error?: boolean }).is_error
                ? [(c as { tool_use_id: string }).tool_use_id]
                : [],
            )
          : [],
      )
      const mcpEntries = currentGroup.messages.flatMap(m => {
        const info = isCollapsibleToolUse(m, tools)
          ? getCollapsibleToolInfo(m, tools)
          : null
        return info?.mcpServerName
          ? [
              {
                info,
                serverName: info.mcpServerName,
                ids: getToolUseIdsFromMessage(m),
              },
            ]
          : []
      })
      const failedMcpEntries = new Set(
        mcpEntries.filter(
          entry =>
            entry.info.popsOutOnError &&
            entry.ids.length > 0 &&
            entry.ids.every(id => erroredIds.has(id)),
        ),
      )
      if (failedMcpEntries.size > 0) {
        let failedCount = 0
        for (const entry of failedMcpEntries) {
          failedCount += entry.ids.length
        }
        currentGroup.mcpCallCount = Math.max(
          0,
          (currentGroup.mcpCallCount ?? 0) - failedCount,
        )
        currentGroup.mcpServerNames = new Set(
          mcpEntries.flatMap(entry =>
            failedMcpEntries.has(entry) ? [] : [entry.serverName],
          ),
        )
      }
      if (
        !(
          currentGroup.hookCount > 0 ||
          (currentGroup.relevantMemories?.length ?? 0) > 0 ||
          (currentGroup.accountMemoryRecalls?.length ?? 0) > 0 ||
          (currentGroup.accountMemoryReadKeys?.size ?? 0) > 0 ||
          (currentGroup.accountMemorySearchCount ?? 0) > 0 ||
          (currentGroup.workshopWriteCount ?? 0) > 0 ||
          (currentGroup.scratchpadWriteCount ?? 0) > 0
        ) &&
        last &&
        lastIds.length > 0 &&
        lastIds.every(id => erroredIds.has(id))
      ) {
        currentGroup.messages.pop()
        const info = getCollapsibleToolInfo(last, tools)
        const count = countToolUses(last)
        const readPaths = getFilePathsFromReadMessage(last)
        if (info?.mcpServerName) {
          // If not already decremented above via failedMcpEntries, decrement now
          if (
            !mcpEntries.some(
              e =>
                failedMcpEntries.has(e) &&
                e.ids.every(id => lastIds.includes(id)),
            )
          ) {
            currentGroup.mcpCallCount = Math.max(
              0,
              (currentGroup.mcpCallCount ?? 0) - count,
            )
          }
        } else if (isFullscreenEnvEnabled() && info?.isBash) {
          currentGroup.bashCount = Math.max(
            0,
            (currentGroup.bashCount ?? 0) - count,
          )
        } else if (info?.isList) {
          currentGroup.listCount = Math.max(0, currentGroup.listCount - count)
        } else if (info?.isSearch) {
          currentGroup.searchCount = Math.max(
            0,
            currentGroup.searchCount - count,
          )
        } else if (readPaths.length === 0) {
          currentGroup.readOperationCount = Math.max(
            0,
            currentGroup.readOperationCount - count,
          )
        }
        for (const id of lastIds) {
          currentGroup.toolUseIds.delete(id)
          currentGroup.bashCommands?.delete(id)
        }
        if (currentGroup.messages.length > 0) {
          flushGroup()
          result.push(last)
        } else {
          result.push(last)
          leftoverEmitDeferred()
          currentGroup = createEmptyGroup()
        }
      } else {
        flushGroup()
      }
      result.push(msg)
    } else if (
      isCollapsibleToolResult(msg, currentGroup.toolUseIds) &&
      leftoverGwr(msg)
    ) {
      // Same predicate overlap as the popsOutOnError arm: both tool-use and
      // tool-result guards narrow to CollapsibleMessage, so the second true
      // branch is `never` unless we read through RenderableMessage.
      const diffMsg = msg as RenderableMessage
      const resultIds = new Set(
        diffMsg.type === 'user'
          ? getContentItems(diffMsg.message?.content).flatMap(block =>
              block.type === 'tool_result'
                ? [(block as { tool_use_id: string }).tool_use_id]
                : [],
            )
          : [],
      )
      const blocked =
        currentGroup.messages.length === 1 &&
        (currentGroup.hookCount > 0 ||
          (currentGroup.relevantMemories?.length ?? 0) > 0 ||
          (currentGroup.accountMemoryRecalls?.length ?? 0) > 0 ||
          (currentGroup.accountMemoryReadKeys?.size ?? 0) > 0 ||
          (currentGroup.accountMemorySearchCount ?? 0) > 0 ||
          (currentGroup.workshopWriteCount ?? 0) > 0 ||
          (currentGroup.scratchpadWriteCount ?? 0) > 0)
      // #1384: Match the errored/blocked/not-run tool_use even when it is not at
      // the tail of currentGroup.messages (e.g. batched/interleaved shell calls).
      let matchIdx = -1
      let matchIds: string[] = []
      if (!blocked && resultIds.size > 0) {
        for (let i = currentGroup.messages.length - 1; i >= 0; i--) {
          const candidate = currentGroup.messages[i]
          if (!candidate || candidate.type !== 'assistant') continue
          const ids = getToolUseIdsFromMessage(candidate)
          if (ids.length > 0 && ids.every(id => resultIds.has(id))) {
            matchIdx = i
            matchIds = ids
            break
          }
        }
      }
      if (matchIdx !== -1) {
        const [matched] = currentGroup.messages.splice(matchIdx, 1)
        if (matched) {
          const info = getCollapsibleToolInfo(matched, tools)
          const count = countToolUses(matched)
          const readPaths = getFilePathsFromReadMessage(matched)
          if (isFullscreenEnvEnabled() && info?.isBash) {
            currentGroup.bashCount = Math.max(
              0,
              (currentGroup.bashCount ?? 0) - count,
            )
          } else if (info?.isList) {
            currentGroup.listCount = Math.max(0, currentGroup.listCount - count)
          } else if (info?.isSearch) {
            currentGroup.searchCount = Math.max(
              0,
              currentGroup.searchCount - count,
            )
          } else if (readPaths.length === 0) {
            currentGroup.readOperationCount = Math.max(
              0,
              currentGroup.readOperationCount - count,
            )
          }
          for (const id of matchIds) {
            currentGroup.toolUseIds.delete(id)
            currentGroup.bashCommands?.delete(id)
          }
          if (currentGroup.messages.length > 0) {
            flushGroup()
            result.push(matched)
          } else {
            result.push(matched)
            leftoverEmitDeferred()
            currentGroup = createEmptyGroup()
          }
        } else {
          flushGroup()
        }
      } else {
        flushGroup()
      }
      result.push(msg)
    } else if (isCollapsibleToolResult(msg, currentGroup.toolUseIds)) {
      currentGroup.messages.push(msg)
      // Scan bash results for commit SHAs / PR URLs to surface in the summary
      if (isFullscreenEnvEnabled() && currentGroup.bashCommands?.size) {
        scanBashResultForGitOps(msg, currentGroup)
      }
    } else if (currentGroup.messages.length > 0 && isPreToolHookSummary(msg)) {
      // Absorb PreToolUse hook summaries into the group instead of deferring
      currentGroup.hookCount += msg.hookCount
      currentGroup.hookTotalMs +=
        msg.totalDurationMs ??
        msg.hookInfos.reduce((sum, h) => sum + (h.durationMs ?? 0), 0)
      currentGroup.hookInfos.push(...msg.hookInfos)
    } else if (
      currentGroup.messages.length > 0 &&
      msg.type === 'attachment' &&
      msg.attachment.type === 'relevant_memories'
    ) {
      // Absorb auto-injected memory attachments so "recalled N memories"
      // renders inline with "ran N bash commands" instead of as a separate
      // ⏺ block. Do NOT add paths to readFilePaths/memoryReadFilePaths —
      // that would poison the readOperationCount fallback (bash-only reads
      // have no paths; adding memory paths makes readFilePaths.size > 0 and
      // suppresses the fallback). createCollapsedGroup adds .length to
      // memoryReadCount after the readCount subtraction instead.
      currentGroup.relevantMemories ??= []
      currentGroup.relevantMemories.push(...(msg.attachment.memories ?? []))
    } else if (
      currentGroup.messages.length > 0 &&
      msg.type === 'attachment' &&
      msg.attachment.type === 'account_memory_recall'
    ) {
      currentGroup.accountMemoryReadKeys ??= new Set()
      const files = msg.attachment.files
      if (Array.isArray(files)) {
        for (const file of files) {
          if (
            file !== null &&
            typeof file === 'object' &&
            typeof (file as { path?: unknown }).path === 'string'
          ) {
            currentGroup.accountMemoryReadKeys.add(
              leftoverQre((file as { path: string }).path),
            )
          }
        }
      }
      const paths = Array.isArray(files)
        ? files.flatMap(file =>
            file !== null &&
            typeof file === 'object' &&
            typeof (file as { path?: unknown }).path === 'string'
              ? [(file as { path: string }).path]
              : [],
          )
        : []
      currentGroup.accountMemoryRecalls ??= []
      currentGroup.accountMemoryRecalls.push({
        paths,
        content: msg.attachment.content,
      })
    } else if (
      msg.type === 'attachment' &&
      msg.attachment.type === 'relevant_memories' &&
      leftoverBwr(messages, index)
    ) {
      stashedMemories = msg.attachment.memories
    } else if (
      stashedMemories !== undefined &&
      msg.type === 'attachment' &&
      msg.attachment.type === 'account_memory_recall'
    ) {
      result.push({
        ...msg,
        attachment: { ...msg.attachment, localRecall: stashedMemories },
      })
      stashedMemories = undefined
    } else {
      // densable 2.1.289 yMr: `_Mr(xe) || ($e && xut)` flushes, then absorb.
      const leftoverSpnHit = leftoverSpn(msg)
      if (
        leftoverMr(msg) ||
        (leftoverSpnHit !== undefined && leftoverXut(leftoverSpnHit.message))
      ) {
        flushGroup()
        result.push(msg)
      } else if (leftoverSpnHit) {
        absorbThinking(
          leftoverSpnHit.message,
          currentGroup,
          lastTimestamp,
          leftoverSpnHit.memo,
        )
      } else if (leftoverY1p(msg) || leftoverLka(msg)) {
        if (currentGroup.messages.length > 0) deferredSkippable.push(msg)
        else result.push(msg)
      } else {
        flushGroup()
        result.push(msg)
      }
    }
    if (typeof msg.timestamp === 'string') lastTimestamp = msg.timestamp
  }

  flushGroup()
  return result
}

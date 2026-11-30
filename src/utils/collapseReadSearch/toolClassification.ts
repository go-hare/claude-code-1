import { feature } from 'bun:bundle'
import { isAbsolute, normalize, resolve, sep } from 'path'
import { getCwdState } from '../../bootstrap/state.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { findToolByName, type Tool, type Tools } from '../../Tool.js'
import { getPlansDirectory } from '../plans.js'
import { isPluginToolServerKeyMinted } from '../plugins/pluginToolRegistry.js'
import {
  getScratchpadDir,
  isScratchpadFile,
} from '../permissions/filesystem.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { FILE_EDIT_TOOL_NAME } from 'src/tools/FileEditTool/constants.js'
import { FILE_WRITE_TOOL_NAME } from 'src/tools/FileWriteTool/prompt.js'
import { REPL_TOOL_NAME } from 'src/tools/REPLTool/constants.js'
import { getReplPrimitiveTools } from 'src/tools/REPLTool/primitiveTools.js'
import { SEARCH_EXTRA_TOOLS_TOOL_NAME } from 'src/tools/SearchExtraToolsTool/prompt.js'
import { TASK_CREATE_TOOL_NAME } from 'src/tools/TaskCreateTool/constants.js'
import { TASK_GET_TOOL_NAME } from 'src/tools/TaskGetTool/constants.js'
import { TASK_LIST_TOOL_NAME } from 'src/tools/TaskListTool/constants.js'
import { TASK_UPDATE_TOOL_NAME } from 'src/tools/TaskUpdateTool/constants.js'
import { TODO_WRITE_TOOL_NAME } from 'src/tools/TodoWriteTool/constants.js'
import type {
  CollapsedReadSearchGroup,
  CollapsibleMessage,
  ContentItem,
  RenderableMessage,
  SystemStopHookSummaryMessage,
} from '../../types/message.js'
import { isFullscreenEnvEnabled } from '../fullscreen.js'
import {
  isAutoManagedMemoryFile,
  isAutoManagedMemoryPattern,
  isMemoryDirectory,
  isShellCommandTargetingMemory,
} from '../memoryFileDetection.js'
import {
  extractSafeToolInputFields,
  getSafeToolFilePath,
} from '../safeToolInput.js'
import { getContentItems, getFirstContentItem } from './contentHelpers.js'

/**
 * densable Qoi — TodoWrite + Task* absorbed into collapse groups without
 * contributing counts, so interleaved todo/task updates don't split
 * fullscreen "Ran N bash commands" rows (changelog #17).
 * popsOutOnError: error tool_results eject the absorb from the group.
 */
const QOI_SILENT_ABSORB_TOOLS: readonly string[] = [
  TODO_WRITE_TOOL_NAME,
  TASK_CREATE_TOOL_NAME,
  TASK_GET_TOOL_NAME,
  TASK_UPDATE_TOOL_NAME,
  TASK_LIST_TOOL_NAME,
]

/* eslint-disable @typescript-eslint/no-require-imports */
const SNIP_TOOL_NAME = feature('HISTORY_SNIP')
  ? (
      require('src/tools/SnipTool/prompt.js') as typeof import('src/tools/SnipTool/prompt.js')
    ).SNIP_TOOL_NAME
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * Result of checking if a tool use is a search or read operation.
 */
type SearchOrReadResult = {
  isCollapsible: boolean
  isSearch: boolean
  isRead: boolean
  isList: boolean
  isREPL: boolean
  /** True if this is a Write/Edit targeting a memory file */
  isMemoryWrite: boolean
  /** densable `rwr` — Write/Edit under the session scratchpad display path. */
  isScratchpadWrite?: boolean
  /** densable `swr` — absolute Write/Edit of a workshop file outside plans. */
  isWorkshopWrite?: boolean
  /** densable `Pe.accountMemory` — read paths or search count. */
  accountMemory?: 'read' | 'search'
  /**
   * True for meta-operations that should be absorbed into a collapse group
   * without incrementing any count (Snip, SearchExtraTools, densable Qoi
   * TodoWrite/Task*). They remain visible in verbose mode via the
   * groupMessages iteration.
   */
  isAbsorbedSilently: boolean
  /**
   * densable popsOutOnError — Qoi tools register a zero-count workshop marker
   * so an error tool_result can eject the absorb from the group (edv).
   */
  popsOutOnError?: boolean
  /** MCP server name when this is an MCP tool */
  mcpServerName?: string
  /** Bash command that is NOT a search/read (under fullscreen mode) */
  isBash?: boolean
}

/**
 * Extract the primary file/directory path from a tool_use input.
 * Handles both `file_path` (Read/Write/Edit) and `path` (Grep/Glob).
 * densable 2.1.229 #7: route through nst/CIr so non-string resume values don't crash.
 */
export function getFilePathFromToolInput(
  toolInput: unknown,
): string | undefined {
  return getSafeToolFilePath(extractSafeToolInputFields(toolInput))
}

/**
 * Check if a search tool use targets memory files by examining its path, pattern, and glob.
 * densable yab(e) after nst(t) — only string path/glob/command are considered.
 */
export function isMemorySearch(toolInput: unknown): boolean {
  // densable: nst before path/glob/command string ops
  const input = extractSafeToolInputFields(toolInput)
  // Check if the search path targets a memory file or directory (Grep/Glob tools)
  if (input.path) {
    if (isAutoManagedMemoryFile(input.path) || isMemoryDirectory(input.path)) {
      return true
    }
  }
  // Check glob patterns that indicate memory file access
  if (input.glob && isAutoManagedMemoryPattern(input.glob)) {
    return true
  }
  // For shell commands (bash grep/rg, PowerShell Select-String, etc.),
  // check if the command targets memory paths
  if (input.command && isShellCommandTargetingMemory(input.command)) {
    return true
  }
  return false
}

/**
 * Check if a Write or Edit tool use targets a memory file and should be collapsed.
 */
function isMemoryWriteOrEdit(toolName: string, toolInput: unknown): boolean {
  if (toolName !== FILE_WRITE_TOOL_NAME && toolName !== FILE_EDIT_TOOL_NAME) {
    return false
  }
  const filePath = getFilePathFromToolInput(toolInput)
  return filePath !== undefined && isAutoManagedMemoryFile(filePath)
}

/** densable `yXr` — path segments that keep a write out of the collapse group. */
const LEFTOVER_PATH_DENY_SEGMENTS = new Set([
  '.git',
  'hooks',
  '.husky',
  '.githooks',
  'node_modules',
  '.vscode',
  '.idea',
  'head',
  'config',
  'objects',
  'refs',
  '.claude',
  'skills',
  'commands',
  'agents',
  '.cargo',
  '.devcontainer',
  '.yarn',
  '.mvn',
])

/** densable `OU` — last-segment filenames (`zWt` lowercased). */
const LEFTOVER_PATH_DENY_FILES = new Set([
  '.gitconfig',
  '.gitmodules',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  '.zshenv',
  '.zlogin',
  '.zlogout',
  '.bash_login',
  '.bash_aliases',
  '.bash_logout',
  '.envrc',
  '.ripgreprc',
  '.mcp.json',
  '.claude.json',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  '.pnp.cjs',
  '.pnp.loader.mjs',
  '.pnpmfile.cjs',
  'bunfig.toml',
  '.bunfig.toml',
  '.bazelrc',
  '.bazelversion',
  '.bazeliskrc',
  '.pre-commit-config.yaml',
  'lefthook.yml',
  '.lefthook.yml',
  'lefthook.yaml',
  '.lefthook.yaml',
  'gradle-wrapper.properties',
  'maven-wrapper.properties',
  '.devcontainer.json',
  'pyrightconfig.json',
])

const LEFTOVER_BIDI = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g

/** densable `Nc` — lowercase, strip bidi, drop `:suffix`, strip trailing dots. */
function leftoverNormalizeSegment(segment: string): string {
  const lower = segment
    .toLowerCase()
    .replace(/\u0131/g, 'i')
    .replace(/\u017f/g, 's')
  const stripped = lower.replace(LEFTOVER_BIDI, '')
  return stripped.replace(/:.*$/, '').replace(/[. ]+$/, '') || lower
}

/** densable `t4` — a denied segment after `prefix`, or a denied final filename. */
function leftoverDeniedPath(filePath: string, prefix: string): boolean {
  const rest = filePath.slice(prefix.length).split(sep)
  const last = rest.length - 1
  for (let i = 0; i < rest.length; i++) {
    const segment = leftoverNormalizeSegment(rest[i] ?? '')
    if (LEFTOVER_PATH_DENY_SEGMENTS.has(segment)) return true
    if (i === last && LEFTOVER_PATH_DENY_FILES.has(segment)) return true
  }
  return false
}

/** densable `Dwn` — `.workshop.html` or `.workshop.md`. */
function leftoverWorkshopSuffix(filePath: string): boolean {
  return (
    filePath.endsWith('.workshop.html') || filePath.endsWith('.workshop.md')
  )
}

/** densable `kyt` / `isWorkshopDisplayPath`. */
function leftoverWorkshopDisplayPath(filePath: string): boolean {
  if (!leftoverWorkshopSuffix(filePath)) return false
  const resolved = isAbsolute(filePath)
    ? normalize(filePath)
    : normalize(resolve(getCwdState(), filePath))
  return !leftoverDeniedPath(resolved, '')
}

/** densable `swr` — absolute Write/Edit, not under plans, workshop display path. */
function leftoverWorkshopWrite(toolName: string, toolInput: unknown): boolean {
  if (toolName !== FILE_WRITE_TOOL_NAME && toolName !== FILE_EDIT_TOOL_NAME) {
    return false
  }
  const filePath = getFilePathFromToolInput(toolInput)
  if (filePath === undefined || !isAbsolute(filePath)) return false
  const plans = normalize(getPlansDirectory())
  const plansPrefix = plans.endsWith(sep) ? plans : plans + sep
  if (normalize(filePath).startsWith(plansPrefix)) return false
  return leftoverWorkshopDisplayPath(filePath)
}

/** densable `Ayt` / `isScratchpadDisplayPath`. */
function leftoverScratchpadDisplayPath(filePath: string): boolean {
  const absolute = isAbsolute(filePath)
    ? filePath
    : resolve(getCwdState(), filePath)
  if (!isScratchpadFile(absolute)) return false
  const prefix = normalize(getScratchpadDir()) + sep
  return !leftoverDeniedPath(normalize(absolute), prefix)
}

/** densable `rwr`. */
function leftoverScratchpadWrite(
  toolName: string,
  toolInput: unknown,
): boolean {
  if (toolName !== FILE_WRITE_TOOL_NAME && toolName !== FILE_EDIT_TOOL_NAME) {
    return false
  }
  const filePath = getFilePathFromToolInput(toolInput)
  return filePath !== undefined && leftoverScratchpadDisplayPath(filePath)
}

/**
 * densable `Yf` next to `a9e` — `k("tengu_violin_wood", false)`.
 * The fuller `es()` pegbox check is a different call site.
 */
function leftoverViolinWood(): boolean {
  try {
    return getFeatureValue_CACHED_MAY_BE_STALE('tengu_violin_wood', false)
  } catch {
    return false
  }
}

/**
 * densable `a9e` — remote-capable tool plus a non-empty `_host` and the
 * violin-wood gate means this call is not collapsible.
 */
function leftoverA9eBlocks(tool: Tool, toolInput: unknown): boolean {
  if (!leftoverViolinWood()) return false
  if (tool.remoteExecution?.supported !== true) return false
  if (toolInput === null || typeof toolInput !== 'object') return false
  if (!('_host' in toolInput)) return false
  const host = (toolInput as { _host?: unknown })._host
  return typeof host === 'string' && host.trim() !== ''
}

// ~5 lines × ~60 cols. Cap both line count (#194) and character count so a
// multi-line shell command never fills the fullscreen viewport while running.
const MAX_HINT_CHARS = 300
export const MAX_HINT_LINES = 5

/**
 * Format a bash command for the ⎿ hint. Drops blank lines, collapses runs of
 * inline whitespace, then caps both line count (#194) and total length.
 * Newlines are preserved so the renderer can indent continuation lines under ⎿.
 */
export function commandAsHint(command: string): string {
  const nonEmptyLines = command
    .split('\n')
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(l => l !== '')
  const truncatedByLines = nonEmptyLines.length > MAX_HINT_LINES
  const cappedLines = truncatedByLines
    ? nonEmptyLines.slice(0, MAX_HINT_LINES)
    : nonEmptyLines
  const cleaned = '$ ' + cappedLines.join('\n')
  if (cleaned.length > MAX_HINT_CHARS) {
    return cleaned.slice(0, MAX_HINT_CHARS - 1) + '…'
  }
  return truncatedByLines ? cleaned + '…' : cleaned
}

/**
 * Checks if a tool is a search/read operation using the tool's isSearchOrReadCommand method.
 * Also treats Write/Edit of memory files as collapsible.
 * Returns detailed information about whether it's a search or read operation.
 */
export function getSearchExtraToolsOrReadInfo(
  toolName: string,
  toolInput: unknown,
  tools: Tools,
): SearchOrReadResult {
  // densable 2.1.289 ULt: tool name `uc` is always absorbed.
  if (toolName === REPL_TOOL_NAME) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: true,
      isMemoryWrite: false,
      isAbsorbedSilently: true,
    }
  }

  // Memory file writes/edits are collapsible. densable `owr` then `swr` then `rwr`.
  if (isMemoryWriteOrEdit(toolName, toolInput)) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: true,
      isAbsorbedSilently: false,
    }
  }
  if (leftoverWorkshopWrite(toolName, toolInput)) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: false,
      isWorkshopWrite: true,
      isAbsorbedSilently: false,
    }
  }
  if (leftoverScratchpadWrite(toolName, toolInput)) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: false,
      isScratchpadWrite: true,
      isAbsorbedSilently: false,
    }
  }

  // densable Yrr: Qoi (TodoWrite/Task*) always absorbed silently with
  // popsOutOnError; SearchExtraTools absorbed under fullscreen (Ns&&e===s0).
  // Snip stays absorbed when HISTORY_SNIP is on (local residual).
  const popsOutOnError = QOI_SILENT_ABSORB_TOOLS.includes(toolName)
  if (
    popsOutOnError ||
    (feature('HISTORY_SNIP') && toolName === SNIP_TOOL_NAME) ||
    (isFullscreenEnvEnabled() && toolName === SEARCH_EXTRA_TOOLS_TOOL_NAME)
  ) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: false,
      isAbsorbedSilently: true,
      popsOutOnError,
    }
  }

  // Fallback to REPL primitives: in REPL mode, Bash/Read/Grep/etc. are
  // stripped from the execution tools list, but REPL emits them as virtual
  // messages. Without the fallback they'd return isCollapsible: false and
  // vanish from the summary line.
  const tool =
    findToolByName(tools, toolName) ??
    findToolByName(getReplPrimitiveTools(), toolName)
  // densable ULt: non-minted MCP is collapsible before the search/read check.
  const minted =
    tool?.mcpInfo !== undefined &&
    isPluginToolServerKeyMinted(tool.mcpInfo.serverName)
  if (tool?.isMcp && !minted) {
    return {
      isCollapsible: true,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: false,
      isAbsorbedSilently: false,
      mcpServerName: tool.mcpInfo?.serverName,
    }
  }
  if (!tool?.isSearchOrReadCommand) {
    return {
      isCollapsible: false,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: false,
      isAbsorbedSilently: false,
    }
  }
  if (leftoverA9eBlocks(tool, toolInput)) {
    return {
      isCollapsible: false,
      isSearch: false,
      isRead: false,
      isList: false,
      isREPL: false,
      isMemoryWrite: false,
      isAbsorbedSilently: false,
    }
  }
  // The tool's isSearchOrReadCommand method handles its own input validation via safeParse,
  // so passing the raw input is safe. The type assertion is necessary because Tool[] uses
  // the default generic which expects { [x: string]: any }, but we receive unknown at runtime.
  const result = tool.isSearchOrReadCommand(
    toolInput as { [x: string]: unknown },
  )
  const isList = result.isList ?? false
  const isCollapsible = result.isSearch || result.isRead || isList
  // Under fullscreen mode, non-search/read Bash commands are also collapsible
  // as their own category — "Ran N bash commands" instead of breaking the group.
  return {
    isCollapsible:
      isCollapsible ||
      (isFullscreenEnvEnabled() ? toolName === BASH_TOOL_NAME : false),
    isSearch: result.isSearch,
    isRead: result.isRead,
    isList,
    isREPL: false,
    isMemoryWrite: false,
    isAbsorbedSilently: false,
    ...(tool.isMcp && { mcpServerName: tool.mcpInfo?.serverName }),
    isBash: isFullscreenEnvEnabled()
      ? !isCollapsible && toolName === BASH_TOOL_NAME
      : undefined,
  }
}

export function getToolSearchOrReadInfo(
  toolName: string,
  toolInput: unknown,
  tools: Tools,
): SearchOrReadResult {
  return getSearchExtraToolsOrReadInfo(toolName, toolInput, tools)
}

/**
 * Check if a tool_use content block is a search/read operation.
 * Returns { isSearch, isRead, isREPL } if it's a collapsible search/read, null otherwise.
 */
export function getSearchOrReadFromContent(
  content: { type: string; name?: string; input?: unknown } | undefined,
  tools: Tools,
): {
  isSearch: boolean
  isRead: boolean
  isList: boolean
  isREPL: boolean
  isMemoryWrite: boolean
  isWorkshopWrite?: boolean
  isScratchpadWrite?: boolean
  accountMemory?: 'read' | 'search'
  isAbsorbedSilently: boolean
  popsOutOnError?: boolean
  mcpServerName?: string
  isBash?: boolean
} | null {
  if (content?.type === 'tool_use' && content.name) {
    const info = getSearchExtraToolsOrReadInfo(
      content.name,
      content.input,
      tools,
    )
    if (info.isCollapsible || info.isREPL) {
      return {
        isSearch: info.isSearch,
        isRead: info.isRead,
        isList: info.isList,
        isREPL: info.isREPL,
        isMemoryWrite: info.isMemoryWrite,
        isWorkshopWrite: info.isWorkshopWrite,
        isScratchpadWrite: info.isScratchpadWrite,
        accountMemory: info.accountMemory,
        isAbsorbedSilently: info.isAbsorbedSilently,
        popsOutOnError: info.popsOutOnError,
        mcpServerName: info.mcpServerName,
        isBash: info.isBash,
      }
    }
  }
  return null
}

/**
 * Checks if a tool is a search/read operation (for backwards compatibility).
 */
function isSearchExtraToolsOrRead(
  toolName: string,
  toolInput: unknown,
  tools: Tools,
): boolean {
  return getSearchExtraToolsOrReadInfo(toolName, toolInput, tools).isCollapsible
}

/**
 * Get the tool name, input, and search/read info from a message if it's a collapsible tool use.
 * Returns null if the message is not a collapsible tool use.
 */
export function getCollapsibleToolInfo(
  msg: RenderableMessage,
  tools: Tools,
): {
  name: string
  input: unknown
  isSearch: boolean
  isRead: boolean
  isList: boolean
  isREPL: boolean
  isMemoryWrite: boolean
  isWorkshopWrite?: boolean
  isScratchpadWrite?: boolean
  accountMemory?: 'read' | 'search'
  isAbsorbedSilently: boolean
  popsOutOnError?: boolean
  mcpServerName?: string
  isBash?: boolean
} | null {
  if (msg.type === 'assistant') {
    const content = getFirstContentItem(msg.message?.content)
    if (!content) return null
    const info = getSearchOrReadFromContent(
      content as { type: string; name?: string; input?: unknown },
      tools,
    )
    if (info && content.type === 'tool_use') {
      const toolUse = content as {
        type: 'tool_use'
        name: string
        input: unknown
      }
      return { name: toolUse.name, input: toolUse.input, ...info }
    }
  }
  if (msg.type === 'grouped_tool_use') {
    // For grouped tool uses, check the first message's input
    const firstContent = getFirstContentItem(msg.messages[0]?.message?.content)
    const firstToolUse = firstContent as
      | { type: string; input?: unknown }
      | undefined
    const info = getSearchOrReadFromContent(
      firstToolUse
        ? { type: 'tool_use', name: msg.toolName, input: firstToolUse.input }
        : undefined,
      tools,
    )
    if (info && firstContent && firstContent.type === 'tool_use') {
      return { name: msg.toolName, input: firstToolUse?.input, ...info }
    }
  }
  return null
}

export function isPreToolHookSummary(
  msg: RenderableMessage,
): msg is SystemStopHookSummaryMessage {
  return (
    msg.type === 'system' &&
    msg.subtype === 'stop_hook_summary' &&
    msg.hookLabel === 'PreToolUse'
  )
}

/**
 * Type predicate: Check if a message is a collapsible tool use.
 */
export function isCollapsibleToolUse(
  msg: RenderableMessage,
  tools: Tools,
): msg is CollapsibleMessage {
  if (msg.type === 'assistant') {
    const content = getFirstContentItem(msg.message?.content)
    return (
      content !== undefined &&
      content.type === 'tool_use' &&
      isSearchExtraToolsOrRead(
        (content as { name: string }).name,
        (content as { input: unknown }).input,
        tools,
      )
    )
  }
  if (msg.type === 'grouped_tool_use') {
    const firstContent = getFirstContentItem(msg.messages[0]?.message?.content)
    return (
      firstContent !== undefined &&
      firstContent.type === 'tool_use' &&
      isSearchExtraToolsOrRead(
        msg.toolName,
        (firstContent as { input: unknown }).input,
        tools,
      )
    )
  }
  return false
}

/**
 * Type predicate: Check if a message is a tool result for collapsible tools.
 * Returns true if ALL tool results in the message are for tracked collapsible tools.
 */
export function isCollapsibleToolResult(
  msg: RenderableMessage,
  collapsibleToolUseIds: Set<string>,
): msg is CollapsibleMessage {
  if (msg.type === 'user') {
    const contentItems = getContentItems(msg.message?.content)
    const toolResults = contentItems.filter(
      (c): c is ContentItem & { type: 'tool_result'; tool_use_id: string } =>
        c.type === 'tool_result',
    )
    // Only return true if there are tool results AND all of them are for collapsible tools
    return (
      toolResults.length > 0 &&
      toolResults.every(r => collapsibleToolUseIds.has(r.tool_use_id))
    )
  }
  return false
}

/**
 * Get all tool use IDs from a single message (handles grouped tool uses).
 */
export function getToolUseIdsFromMessage(msg: RenderableMessage): string[] {
  if (msg.type === 'assistant') {
    const content = getFirstContentItem(msg.message?.content)
    if (content && content.type === 'tool_use') {
      return [(content as { id: string }).id]
    }
  }
  if (msg.type === 'grouped_tool_use') {
    return msg.messages
      .map(m => {
        const content = getFirstContentItem(m.message?.content)
        if (!content) return ''
        return content.type === 'tool_use' ? (content as { id: string }).id : ''
      })
      .filter(Boolean)
  }
  return []
}

/**
 * Get all tool use IDs from a collapsed read/search group.
 */
export function getToolUseIdsFromCollapsedGroup(
  message: CollapsedReadSearchGroup,
): string[] {
  const ids: string[] = []
  for (const msg of message.messages) {
    ids.push(...getToolUseIdsFromMessage(msg))
  }
  return ids
}

/**
 * Check if any tool in a collapsed group is in progress.
 */
export function hasAnyToolInProgress(
  message: CollapsedReadSearchGroup,
  inProgressToolUseIDs: Set<string>,
): boolean {
  return getToolUseIdsFromCollapsedGroup(message).some(id =>
    inProgressToolUseIDs.has(id),
  )
}

/**
 * Get the underlying NormalizedMessage for display (timestamp/model).
 * Handles nested GroupedToolUseMessage within collapsed groups.
 * Returns a NormalizedAssistantMessage or NormalizedUserMessage (never GroupedToolUseMessage).
 */
export function getDisplayMessageFromCollapsed(
  message: CollapsedReadSearchGroup,
): Exclude<CollapsibleMessage, { type: 'grouped_tool_use' }> {
  const firstMsg = message.displayMessage
  if (firstMsg.type === 'grouped_tool_use') {
    return firstMsg.displayMessage
  }
  return firstMsg
}

/**
 * Count the number of tool uses in a message (handles grouped tool uses).
 */
export function countToolUses(msg: RenderableMessage): number {
  if (msg.type === 'grouped_tool_use') {
    return msg.messages.length
  }
  return 1
}

/**
 * Extract file paths from read tool inputs in a message.
 * Returns an array of file paths (may have duplicates if same file is read multiple times in one grouped message).
 */
export function getFilePathsFromReadMessage(msg: RenderableMessage): string[] {
  const paths: string[] = []

  if (msg.type === 'assistant') {
    const content = getFirstContentItem(msg.message?.content)
    if (content && content.type === 'tool_use') {
      // densable Rab: nst(r.input) then file_path only when CIr-safe
      const { file_path: filePath } = extractSafeToolInputFields(
        (content as { input: unknown }).input,
      )
      if (filePath) {
        paths.push(filePath)
      }
    }
  } else if (msg.type === 'grouped_tool_use') {
    for (const m of msg.messages) {
      const content = getFirstContentItem(m.message?.content)
      if (content && content.type === 'tool_use') {
        const { file_path: filePath } = extractSafeToolInputFields(
          (content as { input: unknown }).input,
        )
        if (filePath) {
          paths.push(filePath)
        }
      }
    }
  }

  return paths
}

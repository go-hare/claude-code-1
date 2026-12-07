import {
  type WithheldMemoryEntry,
  getWithheldMemoryToken,
  type MemoryFileInfo,
  getManagedAndUserConditionalRules,
  getMemoryFilesForNestedDirectory,
  getConditionalRulesForCwdLevelDirectory,
  drainWithheldMemoryOwed,
} from '../claudemd.js'
import {
  getIsNonInteractiveSession,
  getSdkBetas,
  getOriginalCwd,
} from '../../bootstrap/state.js'
import { getCwd } from 'src/utils/cwd.js'
import { relative, dirname, resolve, parse, join, sep, basename } from 'path'
import { findCanonicalGitRoot, findGitRoot } from '../git.js'
import { normalizePathForComparison } from '../file.js'
import { pathInWorkingPath } from '../permissions/filesystem/workingDirectories.js'
import {
  type InstructionsMemoryType,
  hasInstructionsLoadedHook,
  executeInstructionsLoadedHooks,
} from '../hooks.js'
import { getContextWindowForModel } from '../context.js'
import type { ToolUseContext, ToolPermissionContext } from '../../Tool.js'
import { pathInAllowedWorkingPath } from '../permissions/filesystem.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { logError } from '../log.js'
import { mergePendingNestedMemoryTriggers } from '../propagateNestedMemory.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import type { FileStateCache } from '../fileStateCache.js'
import { getAgentMemoryDir } from 'src/tools/AgentTool/agentMemory.js'
import { getAutoMemPath, isAutoMemoryEnabled } from '../../memdir/paths.js'
import { findRelevantMemories } from '../../memdir/findRelevantMemories.js'
import type { Message } from 'src/types/message.js'
import { readFileInRange } from '../readFileInRange.js'
import { FILE_READ_TOOL_NAME } from 'src/tools/FileReadTool/prompt.js'
import { memoryFreshnessText, memoryAge } from '../../memdir/memoryAge.js'
import { getUserMessageText } from '../messages.js'
import { createChildAbortController } from '../abortController.js'
import { isAbortError } from '../errors.js'
import { logEvent } from 'src/services/analytics/index.js'
import {
  type Attachment,
  MAX_MEMORY_LINES,
  MAX_MEMORY_BYTES,
  RELEVANT_MEMORIES_CONFIG,
} from './types.js'
import {
  extractAgentMentions,
  collectRecentSuccessfulTools,
  resolveAgentByMention,
} from './shared.js'

const AUXILIARY_QUERY_SOURCES = new Set<string>([
  'side_question',
  'app_side_question',
  'extract_memories',
])

/**
 * Official 2.1.337 #353 (`chunk-mr07s9dm.js@70400` `zo(querySource) === 'auxiliary'`):
 * Read-only side chats (`side_question`, `app_side_question`) and memory
 * extraction do not load workspace CLAUDE.md/rules files.
 */
export function isAuxiliaryQuerySource(
  querySource: string | undefined,
): boolean {
  return querySource !== undefined && AUXILIARY_QUERY_SOURCES.has(querySource)
}

/**
 * Official 2.1.337 #353 (`chunk-mr07s9dm.js@70400` `vTt(messages)`):
 * True when instruction files (`CLAUDE.md` / rules) were already announced
 * earlier in the conversation.
 */
export function hasPriorInstructionAnnouncementInMessages(
  messages: readonly Message[],
): boolean {
  for (const msg of messages) {
    if (msg.type === 'attachment') {
      const att = msg.attachment as { type?: string }
      if (
        att?.type === 'nested_memory' ||
        att?.type === 'claude_md' ||
        att?.type === 'instructions'
      ) {
        return true
      }
    }
    if (msg.type === 'user' && msg.isMeta) {
      const content = msg.message?.content
      const text =
        typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? content
                .map(b =>
                  b && typeof b === 'object' && 'text' in b
                    ? String(b.text)
                    : '',
                )
                .join('\n')
            : ''
      if (text.includes('CLAUDE.md') || text.includes('claudeMd')) {
        return true
      }
    }
  }
  return false
}

/**
 * Official 2.1.337 #353 (`chunk-mr07s9dm.js@70400` `!(R && O)`):
 * Suppress spurious "CLAUDE.md and rules files were no longer present"
 * removal announcements inside read-only auxiliary side chats when instructions
 * were already announced in the main conversation.
 */
export function shouldSuppressInstructionRemovalAnnouncement(
  querySource: string | undefined,
  messages: readonly Message[],
): boolean {
  return (
    isAuxiliaryQuerySource(querySource) &&
    hasPriorInstructionAnnouncementInMessages(messages)
  )
}

export function createWithheldMemoryAttachments(
  entries: readonly WithheldMemoryEntry[],
  isNonInteractive = getIsNonInteractiveSession(),
): Attachment[] {
  if (entries.length === 0 || isNonInteractive) {
    return []
  }
  const cwd = getCwd()
  return [
    {
      type: 'withheld_memory',
      entries: entries.map(entry => ({
        ...entry,
        displayPath: relative(cwd, entry.path),
      })),
      by: getWithheldMemoryToken(),
    },
  ]
}

export function filterWithheldMemoryDuplicates(
  attachments: Attachment[],
): Attachment[] {
  const seen = new Set<string>(
    attachments.flatMap(a => (a.type === 'nested_memory' ? [a.path] : [])),
  )
  return attachments.flatMap((a): Attachment[] => {
    if (a.type !== 'withheld_memory') return [a]
    const filtered = a.entries.filter(
      ({ path }) => !seen.has(path) && seen.add(path),
    )
    return filtered.length === 0 ? [] : [{ ...a, entries: filtered }]
  })
}

function isPathWithinDir(target: string, dir: string): boolean {
  return (
    target === dir || target.startsWith(dir.endsWith(sep) ? dir : dir + sep)
  )
}

/**
 * Official 2.1.332 (#22 `eRe`): if `dir` is directly under
 * `<checkout>/.claude/worktrees/<slug>`, return `<checkout>`; else `null`.
 */
function getManagedWorktreeCheckoutOwner(dir: string): string | null {
  const parent = dirname(dir)
  if (parent === dir || basename(parent) !== 'worktrees') return null
  const dotClaude = dirname(parent)
  if (dotClaude === parent || basename(dotClaude) !== '.claude') return null
  const checkout = dirname(dotClaude)
  if (checkout === dotClaude) return null
  return checkout
}

/**
 * Official 2.1.332 (#22 `Lot` in `chunk-gd6s5pqh.js`): detect when `fileDir`
 * lies inside a managed worktree (`<checkout>/.claude/worktrees/<slug>`)
 * relative to `originalCwd` so nested memory traversal maps the worktree root
 * onto `checkout` and does not re-send the repo's CLAUDE.md and rules a second time.
 */
export function findManagedWorktreeOverlay(
  fileDir: string,
  originalCwd: string,
): { worktreeRoot: string; checkout: string } | null {
  let found: { worktreeRoot: string; checkout: string } | null = null
  for (
    let cur = fileDir;
    cur !== originalCwd && cur !== dirname(cur);
    cur = dirname(cur)
  ) {
    const checkout = getManagedWorktreeCheckoutOwner(cur)
    if (
      checkout !== null &&
      (isPathWithinDir(checkout, originalCwd) ||
        (isPathWithinDir(originalCwd, checkout) &&
          !isPathWithinDir(
            originalCwd,
            join(checkout, '.claude', 'worktrees'),
          )))
    ) {
      found = { worktreeRoot: cur, checkout }
    }
  }
  return found
}

/** Official 2.1.332 (#22 `YOe`): map a path inside a worktree to its checkout twin. */
export function mapWorktreePathToCheckout(
  p: string,
  worktree: { worktreeRoot: string; checkout: string } | null,
): string {
  if (worktree !== null && isPathWithinDir(p, worktree.worktreeRoot)) {
    return join(worktree.checkout, relative(worktree.worktreeRoot, p))
  }
  return p
}

/** Official 2.1.332 (#22 `lnn`): map a checkout subdirectory back into the worktree. */
function mapCheckoutDirToWorktree(
  dir: string,
  worktree: { worktreeRoot: string; checkout: string } | null,
): string {
  if (
    worktree !== null &&
    dir !== worktree.checkout &&
    isPathWithinDir(dir, worktree.checkout)
  ) {
    return join(worktree.worktreeRoot, relative(worktree.checkout, dir))
  }
  return dir
}

/** Official 2.1.332 (#22 `ikn` / `t7t`): nested worktree bounds for cwdLevelDirs filtering. */
function isAncestorInMainRepoOutsideWorktree(
  dir: string,
  bounds: { worktreeRoot: string; mainRepoRoot: string } | null,
): boolean {
  return (
    bounds !== null &&
    pathInWorkingPath(dir, bounds.mainRepoRoot) &&
    !pathInWorkingPath(dir, bounds.worktreeRoot)
  )
}

/**
 * Computes the directories to process for nested memory file loading.
 * Returns two lists:
 * - nestedDirs: Directories between CWD and targetPath (processed for CLAUDE.md + all rules)
 * - cwdLevelDirs: Directories from root to CWD (processed for conditional rules only)
 *
 * Official 2.1.332 (#22 `h6t`): when `targetPath` is inside a managed worktree
 * under `.claude/worktrees/<slug>`, map the walk onto its checkout owner so
 * `<repo>/.claude/worktrees/<slug>/CLAUDE.md` and `.claude/rules/` are not
 * sent to the model a second time; and when resumed inside a nested worktree,
 * skip `cwdLevelDirs` belonging to the main repo outside the worktree.
 */
export function getDirectoriesToProcess(
  targetPath: string,
  originalCwd: string,
): {
  nestedDirs: string[]
  cwdLevelDirs: string[]
  worktree: { worktreeRoot: string; checkout: string } | null
} {
  const targetDir = dirname(resolve(targetPath))
  const worktree = findManagedWorktreeOverlay(targetDir, originalCwd)
  const mappedStartDir = mapWorktreePathToCheckout(targetDir, worktree)

  const nestedDirs: string[] = []
  for (
    let cur = mappedStartDir;
    cur !== originalCwd && cur !== parse(cur).root;
    cur = dirname(cur)
  ) {
    if (isPathWithinDir(cur, originalCwd)) {
      nestedDirs.push(mapCheckoutDirToWorktree(cur, worktree))
    }
  }
  nestedDirs.reverse()

  const cwdLevelRaw: string[] = []
  let currentDir = originalCwd
  while (currentDir !== parse(currentDir).root) {
    cwdLevelRaw.push(currentDir)
    currentDir = dirname(currentDir)
  }
  cwdLevelRaw.reverse()

  const gitRoot = findGitRoot(originalCwd)
  const canonicalRoot = findCanonicalGitRoot(originalCwd)
  const bounds =
    gitRoot !== null &&
    canonicalRoot !== null &&
    normalizePathForComparison(gitRoot) !==
      normalizePathForComparison(canonicalRoot) &&
    pathInWorkingPath(gitRoot, canonicalRoot)
      ? { worktreeRoot: gitRoot, mainRepoRoot: canonicalRoot }
      : null

  const cwdLevelDirs = cwdLevelRaw.filter(
    d => !isAncestorInMainRepoOutsideWorktree(d, bounds),
  )

  return { nestedDirs, cwdLevelDirs, worktree }
}

/**
 * Converts memory files to attachments, filtering out already-loaded files.
 *
 * @param memoryFiles The memory files to convert
 * @param toolUseContext The tool use context (for tracking loaded files)
 * @returns Array of nested memory attachments
 */
function isInstructionsMemoryType(
  type: MemoryFileInfo['type'],
): type is InstructionsMemoryType {
  return (
    type === 'User' ||
    type === 'Project' ||
    type === 'Local' ||
    type === 'Managed'
  )
}

const NESTED_MEMORY_MIN_CHAR_LIMIT = 40_000

const NESTED_MEMORY_ONLY_START_MARKER =
  '\n\n> Only the start of this file is shown.'

export function getNestedMemoryCharLimit(model?: string): number {
  const contextWindow = model
    ? getContextWindowForModel(model, getSdkBetas())
    : 200_000
  const safeWindow =
    Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : 200_000
  return Math.max(
    NESTED_MEMORY_MIN_CHAR_LIMIT,
    Math.round(safeWindow * 0.05 * 4),
  )
}

export function truncateNestedMemoryToStart(
  content: string,
  filePath: string | undefined,
  limit: number,
): string {
  if (content.length <= limit) return content
  const lastNewline = content.lastIndexOf('\n', limit)
  const cut = lastNewline > 0 ? lastNewline : limit
  const head = content.slice(0, cut)
  if (filePath === undefined) {
    return `${head}${NESTED_MEMORY_ONLY_START_MARKER}`
  }
  const offset = lastNewline > 0 ? head.split('\n').length + 1 : 1
  return `${head}${NESTED_MEMORY_ONLY_START_MARKER} For the rest, call Read on ${filePath} with offset=${offset} and a limit.`
}

/** Exported for testing — regression guard for LRU-eviction re-injection. */
export function memoryFilesToAttachments(
  memoryFiles: MemoryFileInfo[],
  toolUseContext: ToolUseContext,
  triggerFilePath?: string,
): Attachment[] {
  const attachments: Attachment[] = []
  const shouldFireHook = hasInstructionsLoadedHook()
  const charLimit = getNestedMemoryCharLimit(
    toolUseContext.options?.mainLoopModel,
  )

  for (const memoryFile of memoryFiles) {
    // Official 2.1.332 (#22 `tce`): map a path inside `.claude/worktrees/<slug>`
    // to its main-checkout twin so a CLAUDE.md or rule already sent from the
    // main checkout is not sent a second time after EnterWorktree.
    const checkoutTwinPath = mapWorktreePathToCheckout(
      memoryFile.path,
      findManagedWorktreeOverlay(
        dirname(memoryFile.path),
        parse(memoryFile.path).root,
      ),
    )
    // Dedup: loadedNestedMemoryPaths is a non-evicting Set; readFileState
    // is a 100-entry LRU that drops entries in busy sessions, so relying
    // on it alone re-injects the same CLAUDE.md on every eviction cycle.
    if (
      toolUseContext.loadedNestedMemoryPaths?.has(memoryFile.path) ||
      (checkoutTwinPath !== memoryFile.path &&
        toolUseContext.loadedNestedMemoryPaths?.has(checkoutTwinPath))
    ) {
      continue
    }
    if (
      !toolUseContext.readFileState.has(memoryFile.path) &&
      (checkoutTwinPath === memoryFile.path ||
        !toolUseContext.readFileState.has(checkoutTwinPath))
    ) {
      const trimmed = memoryFile.content.trim()
      const isTruncated =
        memoryFile.type !== 'Managed' && trimmed.length > charLimit
      const attachmentContent = isTruncated
        ? {
            ...memoryFile,
            content: truncateNestedMemoryToStart(
              trimmed,
              memoryFile.path,
              charLimit,
            ),
            rawContent: undefined,
          }
        : memoryFile
      attachments.push({
        type: 'nested_memory',
        path: memoryFile.path,
        content: attachmentContent,
        displayPath: relative(getCwd(), memoryFile.path),
      })
      toolUseContext.loadedNestedMemoryPaths?.add(memoryFile.path)

      // Mark as loaded in readFileState — this provides cross-function and
      // cross-turn dedup via the .has() check above.
      //
      // When the injected content doesn't match disk (stripped HTML comments,
      // stripped frontmatter, truncated MEMORY.md), cache the RAW disk bytes
      // with `isPartialView: true`. Edit/Write see the flag and require a real
      // Read first; getChangedFiles sees real content + undefined offset/limit
      // so mid-session change detection still works.
      toolUseContext.readFileState.set(memoryFile.path, {
        content: memoryFile.contentDiffersFromDisk
          ? (memoryFile.rawContent ?? memoryFile.content)
          : memoryFile.content,
        timestamp: Date.now(),
        offset: undefined,
        limit: undefined,
        isPartialView: isTruncated || memoryFile.contentDiffersFromDisk,
      })

      // Fire InstructionsLoaded hook for audit/observability (fire-and-forget)
      if (shouldFireHook && isInstructionsMemoryType(memoryFile.type)) {
        const loadReason = memoryFile.globs
          ? 'path_glob_match'
          : memoryFile.parent
            ? 'include'
            : 'nested_traversal'
        void executeInstructionsLoadedHooks(
          memoryFile.path,
          memoryFile.type,
          loadReason,
          {
            globs: memoryFile.globs,
            triggerFilePath,
            parentFilePath: memoryFile.parent,
          },
        )
      }
    }
  }

  return attachments
}

/**
 * Loads nested memory files for a given file path and returns them as attachments.
 * This function performs directory traversal to find CLAUDE.md files and conditional rules
 * that apply to the target file path.
 *
 * Processing order (must be preserved):
 * 1. Managed/User conditional rules matching targetPath
 * 2. Nested directories (CWD → target): CLAUDE.md + unconditional + conditional rules
 * 3. CWD-level directories (root → CWD): conditional rules only
 *
 * @param filePath The file path to get nested memory files for
 * @param toolUseContext The tool use context
 * @param appState The app state containing tool permission context
 * @returns Array of nested memory attachments
 */
export async function getNestedMemoryAttachmentsForFile(
  filePath: string,
  toolUseContext: ToolUseContext,
  appState: { toolPermissionContext: ToolPermissionContext },
): Promise<Attachment[]> {
  const attachments: Attachment[] = []

  try {
    // Early return if path is not in allowed working path
    if (!pathInAllowedWorkingPath(filePath, appState.toolPermissionContext)) {
      return attachments
    }

    const processedPaths = new Set<string>()
    const originalCwd = getOriginalCwd()

    // Phase 1: Process Managed and User conditional rules
    const managedUserRules = await getManagedAndUserConditionalRules(
      filePath,
      processedPaths,
    )
    const managedOnly = toolUseContext.options.managedInstructionsOnly === true
    attachments.push(
      ...memoryFilesToAttachments(
        managedOnly
          ? managedUserRules.filter(f => f.type === 'Managed')
          : managedUserRules,
        toolUseContext,
        filePath,
      ),
    )

    // Phase 2: Get directories to process
    const { nestedDirs, cwdLevelDirs } = getDirectoriesToProcess(
      filePath,
      originalCwd,
    )

    // Official GB tengu_paper_halyard — skip Project/Local CLAUDE.md.
    // CLAUDE_CODE_SKIP_PROJECT_BACKFILL is schema-only in 2.1.207.
    const skipProjectLevel = getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_paper_halyard',
      false,
    )

    // Phase 3: Process nested directories (CWD → target)
    // Each directory gets: CLAUDE.md + unconditional rules + conditional rules
    for (const dir of nestedDirs) {
      const memoryFiles = (
        await getMemoryFilesForNestedDirectory(dir, filePath, processedPaths)
      ).filter(
        f =>
          (!skipProjectLevel || (f.type !== 'Project' && f.type !== 'Local')) &&
          (!managedOnly || f.type === 'Managed'),
      )
      attachments.push(
        ...memoryFilesToAttachments(memoryFiles, toolUseContext, filePath),
      )
    }

    // Phase 4: Process CWD-level directories (root → CWD)
    // Only conditional rules (unconditional rules are already loaded eagerly)
    for (const dir of cwdLevelDirs) {
      const conditionalRules = (
        await getConditionalRulesForCwdLevelDirectory(
          dir,
          filePath,
          processedPaths,
        )
      ).filter(
        f =>
          (!skipProjectLevel || (f.type !== 'Project' && f.type !== 'Local')) &&
          (!managedOnly || f.type === 'Managed'),
      )
      attachments.push(
        ...memoryFilesToAttachments(conditionalRules, toolUseContext, filePath),
      )
    }
  } catch (error) {
    logError(error)
  }

  return attachments
}

/**
 * Processes paths that need nested memory attachments and checks for nested CLAUDE.md files
 * Uses nestedMemoryAttachmentTriggers field from ToolUseContext
 */
export async function getNestedMemoryAttachments(
  toolUseContext: ToolUseContext,
  querySource?: string,
  messages?: readonly Message[],
): Promise<Attachment[]> {
  // Official 2.1.337 #353: suppress spurious instruction/CLAUDE.md removal or
  // withheld notices inside read-only auxiliary side chats when instructions
  // were already announced earlier in the conversation.
  const resolvedQuerySource =
    querySource ??
    (toolUseContext.options as { querySource?: string } | undefined)
      ?.querySource
  const resolvedMessages =
    messages ??
    (toolUseContext as { messages?: readonly Message[] }).messages ??
    []
  if (
    shouldSuppressInstructionRemovalAnnouncement(
      resolvedQuerySource,
      resolvedMessages,
    )
  ) {
    return []
  }

  // Official oFy: drain coordinator-propagated pending triggers onto the root
  // nestedMemoryAttachmentTriggers set before processing (agentId must be unset).
  mergePendingNestedMemoryTriggers(toolUseContext)

  // Check triggers first — getAppState() waits for a React render cycle,
  // and the common case is an empty trigger set.
  if (
    !toolUseContext.nestedMemoryAttachmentTriggers ||
    toolUseContext.nestedMemoryAttachmentTriggers.size === 0
  ) {
    return []
  }

  const appState = toolUseContext.getAppState()
  const attachments: Attachment[] = []

  for (const filePath of toolUseContext.nestedMemoryAttachmentTriggers) {
    const nestedAttachments = await getNestedMemoryAttachmentsForFile(
      filePath,
      toolUseContext,
      appState,
    )
    attachments.push(...nestedAttachments)
  }

  toolUseContext.nestedMemoryAttachmentTriggers.clear()

  if (!toolUseContext.agentId) {
    const owed = drainWithheldMemoryOwed([])
    if (owed.length > 0) {
      attachments.push(...createWithheldMemoryAttachments(owed))
    }
  }

  return attachments
}

async function getRelevantMemoryAttachments(
  input: string,
  agents: AgentDefinition[],
  readFileState: FileStateCache,
  recentTools: readonly string[],
  signal: AbortSignal,
  alreadySurfaced: ReadonlySet<string>,
  parentSpan?: unknown,
): Promise<Attachment[]> {
  // If an agent is @-mentioned, search only its memory dir (isolation).
  // Otherwise search the auto-memory dir.
  const memoryDirs = extractAgentMentions(input).flatMap(mention => {
    const agentDef = resolveAgentByMention(agents, mention)
    return agentDef?.memory
      ? [getAgentMemoryDir(agentDef.agentType, agentDef.memory)]
      : []
  })
  const dirs = memoryDirs.length > 0 ? memoryDirs : [getAutoMemPath()]

  const allResults = await Promise.all(
    dirs.map(dir =>
      findRelevantMemories(
        input,
        dir,
        signal,
        recentTools,
        alreadySurfaced,
        parentSpan as Parameters<typeof findRelevantMemories>[5],
      ).catch(() => []),
    ),
  )
  // alreadySurfaced is filtered inside the selector so Sonnet spends its
  // 5-slot budget on fresh candidates; readFileState catches files the
  // model read via FileReadTool. The redundant alreadySurfaced check here
  // is a belt-and-suspenders guard (multi-dir results may re-introduce a
  // path the selector filtered in a different dir).
  const selected = allResults
    .flat()
    .filter(m => !readFileState.has(m.path) && !alreadySurfaced.has(m.path))
    .slice(0, 5)

  const memories = await readMemoriesForSurfacing(selected, signal)

  if (memories.length === 0) {
    return []
  }
  return [{ type: 'relevant_memories' as const, memories }]
}

/**
 * Scan messages for past relevant_memories attachments.  Returns both the
 * set of surfaced paths (for selector de-dup) and cumulative byte count
 * (for session-total throttle).  Scanning messages rather than tracking
 * in toolUseContext means compact naturally resets both — old attachments
 * are gone from the compacted transcript, so re-surfacing is valid again.
 */
function collectSurfacedMemories(messages: ReadonlyArray<Message>): {
  paths: Set<string>
  totalBytes: number
} {
  const paths = new Set<string>()
  let totalBytes = 0
  for (const m of messages) {
    if (m.type === 'attachment' && m.attachment!.type === 'relevant_memories') {
      for (const mem of m.attachment!.memories as {
        path: string
        content: string
        mtimeMs: number
      }[]) {
        paths.add(mem.path)
        totalBytes += mem.content.length
      }
    }
  }
  return { paths, totalBytes }
}

/**
 * Reads a set of relevance-ranked memory files for injection as
 * <system-reminder> attachments. Enforces both MAX_MEMORY_LINES and
 * MAX_MEMORY_BYTES via readFileInRange's truncateOnByteLimit option.
 * Truncation surfaces partial
 * content with a note rather than dropping the file — findRelevantMemories
 * already picked this as most-relevant, so the frontmatter + opening context
 * is worth surfacing even if later lines are cut.
 *
 * Exported for direct testing without mocking the ranker + GB gates.
 */
async function readMemoriesForSurfacing(
  selected: ReadonlyArray<{ path: string; mtimeMs: number }>,
  signal?: AbortSignal,
): Promise<
  Array<{
    path: string
    content: string
    mtimeMs: number
    header: string
    limit?: number
  }>
> {
  const results = await Promise.all(
    selected.map(async ({ path: filePath, mtimeMs }) => {
      try {
        const result = await readFileInRange(
          filePath,
          0,
          MAX_MEMORY_LINES,
          MAX_MEMORY_BYTES,
          signal,
          { truncateOnByteLimit: true },
        )
        const truncated =
          result.totalLines > MAX_MEMORY_LINES || result.truncatedByBytes
        const content = truncated
          ? result.content +
            `\n\n> This memory file was truncated (${result.truncatedByBytes ? `${MAX_MEMORY_BYTES} byte limit` : `first ${MAX_MEMORY_LINES} lines`}). Use the ${FILE_READ_TOOL_NAME} tool to view the complete file at: ${filePath}`
          : result.content
        return {
          path: filePath,
          content,
          mtimeMs,
          header: memoryHeader(filePath, mtimeMs),
          limit: truncated ? result.lineCount : undefined,
        }
      } catch {
        return null
      }
    }),
  )
  return results.filter(r => r !== null)
}

/**
 * Header string for a relevant-memory block.  Exported so messages.ts
 * can fall back for resumed sessions where the stored header is missing.
 */
export function memoryHeader(path: string, mtimeMs: number): string {
  const staleness = memoryFreshnessText(mtimeMs)
  return staleness
    ? `${staleness}\n\nMemory: ${path}:`
    : `Memory (saved ${memoryAge(mtimeMs)}): ${path}:`
}

/**
 * A memory relevance-selector prefetch handle. The promise is started once
 * per user turn and runs while the main model streams and tools execute.
 * At the collect point (post-tools), the caller reads settledAt to
 * consume-if-ready or skip-and-retry-next-iteration — the prefetch never
 * blocks the turn.
 *
 * Disposable: query.ts binds with `using`, so [Symbol.dispose] fires on all
 * generator exit paths (return, throw, .return() closure) — aborting the
 * in-flight request and emitting terminal telemetry without instrumenting
 * each of the ~13 return sites inside the while loop.
 */
type MemoryPrefetch = {
  promise: Promise<Attachment[]>
  /** Set by promise.finally(). null until the promise settles. */
  settledAt: number | null
  /** Set by the collect point in query.ts. -1 until consumed. */
  consumedOnIteration: number
  [Symbol.dispose](): void
}

/**
 * Starts the relevant memory search as an async prefetch.
 * Extracts the last real user prompt from messages (skipping isMeta system
 * injections) and kicks off a non-blocking search. Returns a Disposable
 * handle with settlement tracking. Bound with `using` in query.ts.
 */
export function startRelevantMemoryPrefetch(
  messages: ReadonlyArray<Message>,
  toolUseContext: ToolUseContext,
): MemoryPrefetch | undefined {
  if (
    !isAutoMemoryEnabled() ||
    !getFeatureValue_CACHED_MAY_BE_STALE('tengu_moth_copse', false)
  ) {
    return undefined
  }

  const lastUserMessage = messages.findLast(m => m.type === 'user' && !m.isMeta)
  if (!lastUserMessage) {
    return undefined
  }

  const input = getUserMessageText(lastUserMessage)
  // Single-word prompts lack enough context for meaningful term extraction
  if (!input || !/\s/.test(input.trim())) {
    return undefined
  }

  const surfaced = collectSurfacedMemories(messages)
  if (surfaced.totalBytes >= RELEVANT_MEMORIES_CONFIG.MAX_SESSION_BYTES) {
    return undefined
  }

  // Chained to the turn-level abort so user Escape cancels the sideQuery
  // immediately, not just on [Symbol.dispose] when queryLoop exits.
  const controller = createChildAbortController(toolUseContext.abortController)
  const firedAt = Date.now()
  const promise = getRelevantMemoryAttachments(
    input,
    toolUseContext.options.agentDefinitions.activeAgents,
    toolUseContext.readFileState,
    collectRecentSuccessfulTools(messages, lastUserMessage),
    controller.signal,
    surfaced.paths,
    toolUseContext.langfuseTrace,
  ).catch(e => {
    if (!isAbortError(e)) {
      logError(e)
    }
    return []
  })

  const handle: MemoryPrefetch = {
    promise,
    settledAt: null,
    consumedOnIteration: -1,
    [Symbol.dispose]() {
      controller.abort()
      logEvent('tengu_memdir_prefetch_collected', {
        hidden_by_first_iteration:
          handle.settledAt !== null && handle.consumedOnIteration === 0,
        consumed_on_iteration: handle.consumedOnIteration,
        latency_ms: (handle.settledAt ?? Date.now()) - firedAt,
      })
    },
  }
  void promise.finally(() => {
    handle.settledAt = Date.now()
  })
  return handle
}

/**
 * Filters prefetched memory attachments to exclude memories the model already
 * has in context via FileRead/Write/Edit tool calls (any iteration this turn)
 * or a previous turn's memory surfacing — both tracked in the cumulative
 * readFileState. Survivors are then marked in readFileState so subsequent
 * turns won't re-surface them.
 *
 * The mark-after-filter ordering is load-bearing: readMemoriesForSurfacing
 * used to write to readFileState during the prefetch, which meant the filter
 * saw every prefetch-selected path as "already in context" and dropped them
 * all (self-referential filter). Deferring the write to here, after the
 * filter runs, breaks that cycle while still deduping against tool calls
 * from any iteration.
 */
export function filterDuplicateMemoryAttachments(
  attachments: Attachment[],
  readFileState: FileStateCache,
): Attachment[] {
  return attachments
    .map(attachment => {
      if (attachment.type !== 'relevant_memories') return attachment
      const filtered = attachment.memories.filter(
        m => !readFileState.has(m.path),
      )
      for (const m of filtered) {
        readFileState.set(m.path, {
          content: m.content,
          timestamp: m.mtimeMs,
          offset: undefined,
          limit: m.limit,
        })
      }
      return filtered.length > 0 ? { ...attachment, memories: filtered } : null
    })
    .filter((a): a is Attachment => a !== null)
}

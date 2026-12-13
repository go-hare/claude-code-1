import { getOriginalCwd } from '../../bootstrap/state.js'
import { getBuiltInCommandNames } from '../commandRegistry.js'
import { COMMAND_NAME_TAG, TICK_TAG } from '../../constants/xml.js'
import { type LogOption, sortLogs } from '../../types/logs.js'
import { logForDebugging } from '../debug.js'
import { isDisklessActive } from '../disklessGuards.js'
import { getWorktreePaths } from '../getWorktreePaths.js'
import { extractTag } from '../messages.js'
import { sanitizePath } from '../path.js'
import {
  getProjectDir,
  getProjectsDir,
  getTranscriptPathForSession,
} from '../sessionPaths.js'
import {
  LITE_READ_BUF_SIZE,
  MAX_SANITIZED_LENGTH,
  dirBelongsToProject,
  extractJsonStringField,
  extractLastJsonStringField,
  extractTypedJsonlField,
  findProjectDirs,
  getShortenedProjectDirNameForEncryptedHome,
  isSlugCollisionCollapsedCwd,
  lastMessageAtMsFromTail,
  readHeadAndTail,
  recordedCwdCollidesWithProjectResolved,
  recordedCwdIsWithinOwnWorktrees,
  sanitizePathRaw,
  slugCollisionGuardFoldsCase,
} from '../sessionStoragePortable.js'
import { jsonParse } from '../slowOperations.js'
import { validateUuid } from '../uuid.js'
import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import type { Dirent } from 'fs'
import { open as fsOpen, readdir, stat } from 'fs/promises'
import { basename, join } from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import {
  BOOKKEEPING_SCAN_CHUNK_BYTES,
  BOOKKEEPING_SCAN_MAX_BYTES,
  INITIAL_ENRICH_COUNT,
  type LiteMetadata,
  PARENT_UUID_MARKER,
  SKIP_FIRST_PROMPT_PATTERN,
  type SessionLogResult,
} from './types.js'
import { getSessionMessagesCache } from './sessionState.js'
import { readCustomTitleSidecar } from './sidecars.js'
import {
  buildAttributionSnapshotChain,
  buildConversationChain,
  buildFileHistorySnapshotChain,
  convertToLogOption,
  findLatestMessage,
  getSessionIdFromLog,
} from './transcriptChain.js'
import {
  loadAllLogsFromSessionFile,
  loadSessionFile,
} from './transcriptLoader.js'

async function trackSessionBranchingAnalytics(
  logs: LogOption[],
): Promise<void> {
  const sessionIdCounts = new Map<string, number>()
  let maxCount = 0
  for (const log of logs) {
    const sessionId = getSessionIdFromLog(log)
    if (sessionId) {
      const newCount = (sessionIdCounts.get(sessionId) || 0) + 1
      sessionIdCounts.set(sessionId, newCount)
      maxCount = Math.max(newCount, maxCount)
    }
  }

  // Early exit if no duplicates detected
  if (maxCount <= 1) {
    return
  }

  // Count sessions with branches and calculate stats using functional approach
  const branchCounts = Array.from(sessionIdCounts.values()).filter(c => c > 1)
  const sessionsWithBranches = branchCounts.length
  const totalBranches = branchCounts.reduce((sum, count) => sum + count, 0)

  logEvent('tengu_session_forked_branches_fetched', {
    total_sessions: sessionIdCounts.size,
    sessions_with_branches: sessionsWithBranches,
    max_branches_per_session: Math.max(...branchCounts),
    avg_branches_per_session: Math.round(totalBranches / sessionsWithBranches),
    total_transcript_count: logs.length,
  })
}

export async function fetchLogs(limit?: number): Promise<LogOption[]> {
  const cwd = getOriginalCwd()
  const projectDirs = await findProjectDirs(cwd)
  let logs: LogOption[]
  if (projectDirs.length <= 1) {
    logs = await getSessionFilesLite(
      projectDirs[0] ?? getProjectDir(cwd),
      limit,
      cwd,
    )
  } else {
    const perDir = await Promise.all(
      projectDirs.map(dir => getSessionFilesLite(dir, undefined, cwd)),
    )
    const deduped = deduplicateLogsBySessionId(perDir.flat())
    logs = limit && deduped.length > limit ? deduped.slice(0, limit) : deduped
  }

  await trackSessionBranchingAnalytics(logs)

  return logs
}

/**
 * Searches for sessions by custom title match.
 * Returns matches sorted by recency (newest first).
 * Uses case-insensitive matching for better UX.
 * Deduplicates by sessionId (keeps most recent per session).
 * Searches across same-repo worktrees by default.
 */
/**
 * Official 2.1.335 (#37) & 2.1.337 (#323):
 * Normalize session names for `--resume <name>` / `/resume <name>` lookup while
 * preserving ZWJ (`\u200d`) and ZWNJ (`\u200c`) used in Persian, Urdu, Hindi,
 * and joined emoji, stripping only directional/BOM controls.
 */
const STRIPPABLE_FORMAT_CHARS_RE =
  /[\u200e\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g

export function normalizeSessionNameForLookup(name: string): string {
  return name
    .normalize('NFC')
    .replace(STRIPPABLE_FORMAT_CHARS_RE, '')
    .toLowerCase()
    .trim()
}

export function sessionNameMatchesQuery(
  title: string | undefined,
  query: string,
  exact = false,
): boolean {
  if (typeof title !== 'string') return false
  const normTitle = normalizeSessionNameForLookup(title)
  const normQuery = normalizeSessionNameForLookup(query)
  if (!normTitle || !normQuery) return false
  if (exact ? normTitle === normQuery : normTitle.includes(normQuery)) {
    return true
  }
  // Fallback: match when user typed the query without ZWNJ/ZWJ or vice versa
  const strippedTitle = normTitle.replace(/[\u200c\u200d]/g, '')
  const strippedQuery = normQuery.replace(/[\u200c\u200d]/g, '')
  if (!strippedQuery) return false
  return exact
    ? strippedTitle === strippedQuery
    : strippedTitle.includes(strippedQuery)
}

/**
 * Official 2.1.337 (#323): grapheme-cluster-safe truncation that never splits
 * Persian/Urdu/Hindi words at ZWNJ (`\u200c`) or joined emoji at ZWJ (`\u200d`).
 */
export function truncateSessionNameGraphemeSafe(
  name: string,
  maxGraphemes: number,
  ellipsis = '…',
): string {
  if (maxGraphemes <= 0) return ''
  const SegmenterCtor = (
    Intl as unknown as {
      Segmenter?: new (
        locale?: string,
        opts?: { granularity: 'grapheme' },
      ) => { segment(input: string): Iterable<{ segment: string }> }
    }
  ).Segmenter
  if (!SegmenterCtor) {
    const cps = [...name]
    return cps.length <= maxGraphemes
      ? name
      : cps.slice(0, Math.max(0, maxGraphemes - 1)).join('') + ellipsis
  }
  const seg = new SegmenterCtor(undefined, { granularity: 'grapheme' })
  const clusters: string[] = []
  for (const part of seg.segment(name)) {
    clusters.push(part.segment)
  }
  if (clusters.length <= maxGraphemes) return name
  let cut = Math.max(1, maxGraphemes - ellipsis.length)
  // Avoid cutting immediately before or after ZWNJ/ZWJ so joined words/emoji stay intact
  while (
    cut > 1 &&
    (clusters[cut - 1]?.includes('\u200c') ||
      clusters[cut - 1]?.includes('\u200d') ||
      clusters[cut]?.startsWith('\u200c') ||
      clusters[cut]?.startsWith('\u200d'))
  ) {
    cut -= 1
  }
  return clusters.slice(0, cut).join('') + ellipsis
}

export async function searchSessionsByCustomTitle(
  query: string,
  options?: { limit?: number; exact?: boolean },
): Promise<LogOption[]> {
  const { limit, exact } = options || {}
  // Use worktree-aware loading to search across same-repo sessions
  const worktreePaths = await getWorktreePaths(getOriginalCwd())
  const allStatLogs = await getStatOnlyLogsForWorktrees(worktreePaths)
  // Enrich all logs to access customTitle metadata
  const { logs } = await enrichLogs(allStatLogs, 0, allStatLogs.length)

  const matchingLogs = logs.filter(log =>
    sessionNameMatchesQuery(log.customTitle, query, Boolean(exact)),
  )

  // Deduplicate by sessionId - multiple logs can have the same sessionId
  // if they're different branches of the same conversation. Keep most recent.
  const sessionIdToLog = new Map<UUID, LogOption>()
  for (const log of matchingLogs) {
    const sessionId = getSessionIdFromLog(log)
    if (sessionId) {
      const existing = sessionIdToLog.get(sessionId)
      if (!existing || log.modified > existing.modified) {
        sessionIdToLog.set(sessionId, log)
      }
    }
  }
  const deduplicated = Array.from(sessionIdToLog.values())

  // Sort by recency
  deduplicated.sort((a, b) => b.modified.getTime() - a.modified.getTime())

  // Apply limit if specified
  if (limit) {
    return deduplicated.slice(0, limit)
  }

  return deduplicated
}

export async function getLastSessionLog(
  sessionId: UUID,
): Promise<LogOption | null> {
  // Single read: load all session data at once instead of reading the file twice
  const {
    messages,
    summaries,
    customTitles,
    aiTitles,
    tags,
    agentSettings,
    modes,
    permissionModes,
    sessionModels,
    worktreeStates,
    replModes,
    devModsFolders,
    fileHistorySnapshots,
    attributionSnapshots,
    contentReplacements,
    goals,
    contextCollapseCommits,
    contextCollapseSnapshot,
    leafUuids,
    bridgeSessionIds,
    bridgeLastSeqs,
    bridgeDialogKindsBySession,
    bridgeSessionGroupingIds,
    bridgeNoBackfill,
    bridgeOwnerAccountUuids,
    bridgeOwnerOrganizationUuids,
    historySuppressed,
    sessionOwners,
  } = await loadSessionFile(sessionId)
  if (messages.size === 0) return null
  // Prime getSessionMessages cache so recordTranscript (called after REPL
  // mount on --resume) skips a second full file load. -170~227ms on large sessions.
  // Guard: only prime if cache is empty. Mid-session callers (e.g. IssueFeedback)
  // may call getLastSessionLog on the current session — overwriting a live cache
  // with a stale disk snapshot would lose unflushed UUIDs and break dedup.
  const messagesCache = getSessionMessagesCache()
  if (!messagesCache.has(sessionId)) {
    messagesCache.set(sessionId, Promise.resolve(new Set(messages.keys())))
  }

  // Find the most recent non-sidechain leaf message (honors CheckpointReachTracker
  // so rewound or explicitly `/clear`-ed turns are never resurrected).
  const lastMessage = findLatestMessage(
    messages.values(),
    m => !m.isSidechain && leafUuids.has(m.uuid),
  )
  if (!lastMessage) return null

  // Build the transcript chain from the last message
  const transcript = buildConversationChain(messages, lastMessage)

  const summary = summaries.get(lastMessage.uuid)
  const customTitle = customTitles.get(lastMessage.sessionId as UUID)
  const tag = tags.get(lastMessage.sessionId as UUID)
  const agentSetting = agentSettings.get(sessionId)
  const bridgeSessionId = bridgeSessionIds.get(sessionId)
  return {
    ...convertToLogOption(
      transcript,
      0,
      summary,
      customTitle,
      buildFileHistorySnapshotChain(fileHistorySnapshots, transcript),
      tag,
      getTranscriptPathForSession(sessionId),
      buildAttributionSnapshotChain(attributionSnapshots, transcript),
      agentSetting,
      contentReplacements.get(sessionId) ?? [],
    ),
    aiTitle: aiTitles.get(sessionId),
    mode: modes.get(sessionId) as LogOption['mode'],
    permissionMode: permissionModes.get(sessionId),
    sessionModel: sessionModels.get(sessionId),
    worktreeSession: worktreeStates.get(sessionId),
    ...(replModes.has(sessionId) ? { replMode: replModes.get(sessionId) } : {}),
    devModsFolder: devModsFolders.get(sessionId),
    goal: goals.get(sessionId),
    contextCollapseCommits: contextCollapseCommits.filter(
      e => e.sessionId === sessionId,
    ),
    contextCollapseSnapshot:
      contextCollapseSnapshot?.sessionId === sessionId
        ? contextCollapseSnapshot
        : undefined,
    // densable 2.1.224 #30
    ...(bridgeSessionId
      ? {
          bridgeSessionId,
          bridgeLastSeq: bridgeLastSeqs.get(sessionId),
          bridgeDialogKinds: bridgeDialogKindsBySession.get(sessionId),
          bridgeSessionGroupingId: bridgeSessionGroupingIds.get(sessionId),
          bridgeNoHistoryBackfill: bridgeNoBackfill.get(sessionId),
          bridgeOwnerAccountUuid: bridgeOwnerAccountUuids.get(sessionId),
          bridgeOwnerOrganizationUuid:
            bridgeOwnerOrganizationUuids.get(sessionId),
        }
      : {}),
    ...(historySuppressed.has(sessionId)
      ? { sessionHistorySuppressed: true }
      : {}),
    ...(sessionOwners.get(sessionId) !== undefined
      ? { sessionOwner: sessionOwners.get(sessionId) }
      : {}),
  }
}

/**
 * Loads the list of message logs
 * @param limit Optional limit on number of session files to load
 * @returns List of message logs sorted by date
 */
export async function loadMessageLogs(limit?: number): Promise<LogOption[]> {
  const sessionLogs = await fetchLogs(limit)
  // fetchLogs returns lite (stat-only) logs — enrich them to get metadata.
  // enrichLogs already filters out sidechains, empty sessions, etc.
  const { logs: enriched } = await enrichLogs(
    sessionLogs,
    0,
    sessionLogs.length,
  )

  // enrichLogs returns fresh unshared objects — mutate in place to avoid
  // re-spreading every 30-field LogOption just to renumber the index.
  const sorted = sortLogs(enriched)
  sorted.forEach((log, i) => {
    log.value = i
  })
  return sorted
}

/**
 * Loads message logs from all project directories.
 * @param limit Optional limit on number of session files to load per project (used when no index exists)
 * @returns List of message logs sorted by date
 */
export async function loadAllProjectsMessageLogs(
  limit?: number,
  options?: { skipIndex?: boolean; initialEnrichCount?: number },
): Promise<LogOption[]> {
  if (options?.skipIndex) {
    // Load all sessions with full message data (e.g. for /insights analysis)
    return loadAllProjectsMessageLogsFull(limit)
  }
  const result = await loadAllProjectsMessageLogsProgressive(
    limit,
    options?.initialEnrichCount ?? INITIAL_ENRICH_COUNT,
  )
  return result.logs
}

async function loadAllProjectsMessageLogsFull(
  limit?: number,
): Promise<LogOption[]> {
  if (isDisklessActive()) return []
  const projectsDir = getProjectsDir()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return []
  }

  const projectDirs = dirents
    .filter(dirent => dirent.isDirectory())
    .map(dirent => join(projectsDir, dirent.name))

  const logsPerProject = await Promise.all(
    projectDirs.map(projectDir => getLogsWithoutIndex(projectDir, limit)),
  )
  const allLogs = logsPerProject.flat()

  // Deduplicate — same session+leaf can appear in multiple project dirs.
  // This path creates one LogOption per leaf, so use sessionId+leafUuid key.
  const deduped = new Map<string, LogOption>()
  for (const log of allLogs) {
    const key = `${log.sessionId ?? ''}:${log.leafUuid ?? ''}`
    const existing = deduped.get(key)
    if (!existing || log.modified.getTime() > existing.modified.getTime()) {
      deduped.set(key, log)
    }
  }

  // deduped values are fresh from getLogsWithoutIndex — safe to mutate
  const sorted = sortLogs([...deduped.values()])
  sorted.forEach((log, i) => {
    log.value = i
  })
  return sorted
}

export async function loadAllProjectsMessageLogsProgressive(
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<SessionLogResult> {
  if (isDisklessActive()) {
    return { logs: [], allStatLogs: [], nextIndex: 0 }
  }
  const projectsDir = getProjectsDir()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return { logs: [], allStatLogs: [], nextIndex: 0 }
  }

  const projectDirs = dirents
    .filter(dirent => dirent.isDirectory())
    .map(dirent => join(projectsDir, dirent.name))

  const rawLogs: LogOption[] = []
  for (const projectDir of projectDirs) {
    rawLogs.push(...(await getSessionFilesLite(projectDir, limit)))
  }
  // Deduplicate — same session can appear in multiple project dirs
  const sorted = deduplicateLogsBySessionId(rawLogs)

  const { logs, nextIndex } = await enrichLogs(sorted, 0, initialEnrichCount)

  // enrichLogs returns fresh unshared objects — safe to mutate in place
  logs.forEach((log, i) => {
    log.value = i
  })
  return { logs, allStatLogs: sorted, nextIndex }
}

export async function loadSameRepoMessageLogs(
  worktreePaths: string[],
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<LogOption[]> {
  const result = await loadSameRepoMessageLogsProgressive(
    worktreePaths,
    limit,
    initialEnrichCount,
  )
  return result.logs
}

export async function loadSameRepoMessageLogsProgressive(
  worktreePaths: string[],
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<SessionLogResult> {
  logForDebugging(
    `/resume: loading sessions for cwd=${getOriginalCwd()}, worktrees=[${worktreePaths.join(', ')}]`,
  )
  const allStatLogs = await getStatOnlyLogsForWorktrees(worktreePaths, limit)
  logForDebugging(`/resume: found ${allStatLogs.length} session files on disk`)

  const { logs, nextIndex } = await enrichLogs(
    allStatLogs,
    0,
    initialEnrichCount,
  )

  // enrichLogs returns fresh unshared objects — safe to mutate in place
  logs.forEach((log, i) => {
    log.value = i
  })
  return { logs, allStatLogs, nextIndex }
}

/**
 * Gets stat-only logs for worktree paths (no file reads).
 */
async function getStatOnlyLogsForWorktrees(
  worktreePaths: string[],
  limit?: number,
): Promise<LogOption[]> {
  if (isDisklessActive()) return []
  const projectsDir = getProjectsDir()

  if (worktreePaths.length <= 1) {
    const cwd = getOriginalCwd()
    const ownWorktrees = worktreePaths.length > 0 ? worktreePaths : undefined
    const projectDirs = await findProjectDirs(cwd)
    if (projectDirs.length <= 1) {
      return getSessionFilesLite(
        projectDirs[0] ?? getProjectDir(cwd),
        undefined,
        cwd,
        ownWorktrees,
      )
    }
    const perDir = await Promise.all(
      projectDirs.map(dir =>
        getSessionFilesLite(dir, undefined, cwd, ownWorktrees),
      ),
    )
    return deduplicateLogsBySessionId(perDir.flat())
  }

  // On Windows, drive letter case can differ between git worktree list
  // output (e.g. C:/Users/...) and how paths were stored in project
  // directories (e.g. c:/Users/...). Use case-insensitive comparison.
  const caseInsensitive = process.platform === 'win32'

  // densable p$/mar (2.1.224 #8): long-path prefix is sanitizePathRaw first
  // MAX_SANITIZED_LENGTH chars + '-', NOT full sanitizePath (hash suffix).
  // Sort by long-prefix length (longest first) so more specific matches win.
  // Without this, a short prefix like -code-myrepo could match
  // -code-myrepo-worktree1 before the longer, more specific prefix.
  const indexed = worktreePaths.map(wt => {
    const exact = sanitizePath(wt)
    const shortened = getShortenedProjectDirNameForEncryptedHome(exact)
    const longPrefix = sanitizePathRaw(wt).slice(0, MAX_SANITIZED_LENGTH) + '-'
    return {
      path: wt,
      exact: caseInsensitive ? exact.toLowerCase() : exact,
      shortened: caseInsensitive ? shortened.toLowerCase() : shortened,
      longPrefix: caseInsensitive ? longPrefix.toLowerCase() : longPrefix,
      isLong: sanitizePathRaw(wt).length > MAX_SANITIZED_LENGTH,
    }
  })
  indexed.sort((a, b) => b.longPrefix.length - a.longPrefix.length)

  const allLogs: LogOption[] = []
  const seenDirs = new Set<string>()

  let allDirents: Dirent[]
  try {
    allDirents = await readdir(projectsDir, { withFileTypes: true })
  } catch (e) {
    // Fall back to current project
    logForDebugging(
      `Failed to read projects dir ${projectsDir}, falling back to current project: ${e}`,
    )
    const projectDir = getProjectDir(getOriginalCwd())
    return getSessionFilesLite(
      projectDir,
      limit,
      getOriginalCwd(),
      worktreePaths.length > 0 ? worktreePaths : undefined,
    )
  }

  for (const dirent of allDirents) {
    if (!dirent.isDirectory()) continue
    const dirName = caseInsensitive ? dirent.name.toLowerCase() : dirent.name
    if (seenDirs.has(dirName)) continue

    for (const {
      path: wtPath,
      exact,
      shortened,
      longPrefix,
      isLong,
    } of indexed) {
      // densable p$/mar (2.1.224 #8) + Official 2.1.339 (#16): exact match
      // includes both standard and <=143-byte encrypted-home shortened dir names.
      const exactMatch = dirName === exact || dirName === shortened
      const longPrefixMatch = isLong && dirName.startsWith(longPrefix)
      if (!exactMatch && !longPrefixMatch) continue

      const candidateDir = join(projectsDir, dirent.name)
      if (
        longPrefixMatch &&
        !(await dirBelongsToProject(candidateDir, wtPath, caseInsensitive))
      ) {
        continue
      }

      seenDirs.add(dirName)
      allLogs.push(
        ...(await getSessionFilesLite(
          candidateDir,
          undefined,
          wtPath,
          worktreePaths,
        )),
      )
      break
    }
  }

  // Deduplicate by sessionId — the same session can appear in multiple
  // worktree project dirs. Keep the entry with the newest modified time.
  return deduplicateLogsBySessionId(allLogs)
}

/**
 * Gets a log by its index
 * @param index Index in the sorted list of logs (0-based)
 * @returns Log data or null if not found
 */
export async function getLogByIndex(index: number): Promise<LogOption | null> {
  const logs = await loadMessageLogs()
  return logs[index] || null
}

/**
 * Gets all session JSONL files in a project directory with their stats.
 * Returns a map of sessionId → {path, mtime, ctime, size}.
 * Stats are batched via Promise.all to avoid serial syscalls in the hot loop.
 */
export async function getSessionFilesWithMtime(
  projectDir: string,
): Promise<
  Map<string, { path: string; mtime: number; ctime: number; size: number }>
> {
  const sessionFilesMap = new Map<
    string,
    { path: string; mtime: number; ctime: number; size: number }
  >()
  if (isDisklessActive()) {
    return sessionFilesMap
  }

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectDir, { withFileTypes: true })
  } catch {
    // Directory doesn't exist - return empty map
    return sessionFilesMap
  }

  const candidates: Array<{ sessionId: string; filePath: string }> = []
  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.endsWith('.jsonl')) continue
    const sessionId = validateUuid(basename(dirent.name, '.jsonl'))
    if (!sessionId) continue
    candidates.push({ sessionId, filePath: join(projectDir, dirent.name) })
  }

  await Promise.all(
    candidates.map(async ({ sessionId, filePath }) => {
      try {
        const st = await stat(filePath)
        sessionFilesMap.set(sessionId, {
          path: filePath,
          mtime: st.mtime.getTime(),
          ctime: st.birthtime.getTime(),
          size: st.size,
        })
      } catch {
        logForDebugging(`Failed to stat session file: ${filePath}`)
      }
    }),
  )

  return sessionFilesMap
}

/**
 * Gets logs by loading all session files fully, bypassing the session index.
 * Use this when you need full message data (e.g., for /insights analysis).

 */
async function getLogsWithoutIndex(
  projectDir: string,
  limit?: number,
): Promise<LogOption[]> {
  const sessionFilesMap = await getSessionFilesWithMtime(projectDir)
  if (sessionFilesMap.size === 0) return []

  // If limit specified, only load N most recent files by mtime
  let filesToProcess: Array<{ path: string; mtime: number }>
  if (limit && sessionFilesMap.size > limit) {
    filesToProcess = [...sessionFilesMap.values()]
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
  } else {
    filesToProcess = [...sessionFilesMap.values()]
  }

  const logs: LogOption[] = []
  for (const fileInfo of filesToProcess) {
    try {
      const fileLogOptions = await loadAllLogsFromSessionFile(fileInfo.path)
      logs.push(...fileLogOptions)
    } catch {
      logForDebugging(`Failed to load session file: ${fileInfo.path}`)
    }
  }

  return logs
}

/**
 * 2.1.305 #1045 (SEA zBn): Returns true if the transcript file contains at least
 * one message entry (`"parentUuid":`). Files smaller than `LITE_READ_BUF_SIZE`
 * were already fully read in `head`/`tail`.
 */
export async function hasTranscriptMessages(
  filePath: string,
  head: string,
  tail: string,
  fileSize: number,
): Promise<boolean> {
  if (head.includes(PARENT_UUID_MARKER) || tail.includes(PARENT_UUID_MARKER)) {
    return true
  }
  if (fileSize <= LITE_READ_BUF_SIZE) {
    return false
  }
  try {
    const handle = await fsOpen(filePath, 'r')
    try {
      const markerBuf = Buffer.from(PARENT_UUID_MARKER, 'utf8')
      const chunk = Buffer.allocUnsafe(
        BOOKKEEPING_SCAN_CHUNK_BYTES + markerBuf.length,
      )
      let carry = 0
      let offset = 0
      while (offset < BOOKKEEPING_SCAN_MAX_BYTES) {
        const { bytesRead } = await handle.read(
          chunk,
          carry,
          BOOKKEEPING_SCAN_CHUNK_BYTES,
          offset,
        )
        if (bytesRead === 0) return false
        const len = carry + bytesRead
        if (chunk.subarray(0, len).includes(markerBuf)) return true
        carry = Math.min(markerBuf.length, len)
        chunk.copyWithin(0, len - carry, len)
        offset += bytesRead
      }
      return true
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

async function readLiteMetadata(
  filePath: string,
  fileSize: number,
  buf: Buffer,
): Promise<LiteMetadata> {
  const { head, tail } = await readHeadAndTail(filePath, fileSize, buf)
  if (!head) {
    return { firstPrompt: '', isSidechain: false, bookkeepingOnly: true }
  }

  // Extract stable metadata from the first line via string search.
  // Works even when the first line is truncated (>64KB message).
  const isSidechain =
    head.includes('"isSidechain":true') || head.includes('"isSidechain": true')
  // densable 2.1.223 #8 — lite projectPath prefers last relocated stamp
  const relocatedCwd = extractTypedJsonlField(tail, 'relocated', 'relocatedCwd')
  const headCwdStrict = extractJsonStringField(head, 'cwd')
  const projectPath = relocatedCwd || headCwdStrict
  const lastMessageAtMs = lastMessageAtMsFromTail(tail)
  const teamName = extractJsonStringField(head, 'teamName')
  const agentSetting = extractJsonStringField(head, 'agentSetting')

  // Prefer the last-prompt tail entry — captured by extractFirstPrompt at
  // write time (filtered, authoritative) and shows what the user was most
  // recently doing. Head scan is the fallback for sessions written before
  // last-prompt entries existed. Raw string scrapes of head are last resort
  // and catch array-format content blocks (VS Code <ide_selection> metadata).
  const firstPrompt =
    extractLastJsonStringField(tail, 'lastPrompt') ||
    extractFirstPromptFromChunk(head) ||
    extractJsonStringFieldPrefix(head, 'content', 200) ||
    extractJsonStringFieldPrefix(head, 'text', 200) ||
    ''

  // Extract tail metadata via string search (last occurrence wins).
  // Keep customTitle and aiTitle distinct so resume can hydrate the tab
  // title without treating an AI title as a user /rename.
  const customTitleFromTail = extractLastJsonStringField(tail, 'customTitle')
  const customTitle =
    customTitleFromTail ?? extractLastJsonStringField(head, 'customTitle')
  const aiTitle =
    extractLastJsonStringField(tail, 'aiTitle') ??
    extractLastJsonStringField(head, 'aiTitle')
  const summary = extractLastJsonStringField(tail, 'summary')
  const tag = extractLastJsonStringField(tail, 'tag')
  const gitBranch =
    extractLastJsonStringField(tail, 'gitBranch') ??
    extractJsonStringField(head, 'gitBranch')

  // PR link fields — prNumber is a number not a string, so try both
  const prUrl = extractLastJsonStringField(tail, 'prUrl')
  const prRepository = extractLastJsonStringField(tail, 'prRepository')
  let prNumber: number | undefined
  const prNumStr = extractLastJsonStringField(tail, 'prNumber')
  if (prNumStr) {
    prNumber = parseInt(prNumStr, 10) || undefined
  }
  if (!prNumber) {
    const prNumMatch = tail.lastIndexOf('"prNumber":')
    if (prNumMatch >= 0) {
      const afterColon = tail.slice(prNumMatch + 11, prNumMatch + 25)
      const num = parseInt(afterColon.trim(), 10)
      if (num > 0) prNumber = num
    }
  }

  const bookkeepingOnly = !(await hasTranscriptMessages(
    filePath,
    head,
    tail,
    fileSize,
  ))

  return {
    firstPrompt,
    gitBranch,
    isSidechain,
    projectPath,
    headCwdStrict,
    lastMessageAtMs,
    relocatedCwd,
    teamName,
    customTitle,
    customTitleFromTail,
    aiTitle,
    summary,
    tag,
    agentSetting,
    prNumber,
    prUrl,
    prRepository,
    sessionKind: extractJsonStringField(head, 'sessionKind') ?? undefined,
    bookkeepingOnly,
  }
}

/**
 * Scans a chunk of text for the first meaningful user prompt.
 */
function extractFirstPromptFromChunk(chunk: string): string {
  let start = 0
  let hasTickMessages = false
  let firstCommandFallback = ''
  while (start < chunk.length) {
    const newlineIdx = chunk.indexOf('\n', start)
    const line =
      newlineIdx >= 0 ? chunk.slice(start, newlineIdx) : chunk.slice(start)
    start = newlineIdx >= 0 ? newlineIdx + 1 : chunk.length

    if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) {
      continue
    }
    if (line.includes('"tool_result"')) continue
    if (line.includes('"isMeta":true') || line.includes('"isMeta": true'))
      continue

    try {
      const entry = jsonParse(line) as Record<string, unknown>
      if (entry.type !== 'user') continue

      const message = entry.message as Record<string, unknown> | undefined
      if (!message) continue

      const content = message.content
      // Collect all text values from the message content. For array content
      // (common in VS Code where IDE metadata tags come before the user's
      // actual prompt), iterate all text blocks so we don't miss the real
      // prompt hidden behind <ide_selection>/<ide_opened_file> blocks.
      const texts: string[] = []
      if (typeof content === 'string') {
        texts.push(content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          const b = block as Record<string, unknown>
          if (b.type === 'text' && typeof b.text === 'string') {
            texts.push(b.text as string)
          }
        }
      }

      for (const text of texts) {
        if (!text) continue

        let result = text.replace(/\n/g, ' ').trim()

        // Skip command messages (slash commands) but remember the first one
        // as a fallback title. Matches skip logic in
        // getFirstMeaningfulUserMessageTextContent, but instead of discarding
        // command messages entirely, we format them cleanly (e.g. "/clear")
        // so the session still appears in the resume picker.
        const commandNameTag = extractTag(result, COMMAND_NAME_TAG)
        if (commandNameTag) {
          const name = commandNameTag.replace(/^\//, '')
          const commandArgs = extractTag(result, 'command-args')?.trim() || ''
          if (getBuiltInCommandNames().has(name) || !commandArgs) {
            if (!firstCommandFallback) {
              firstCommandFallback = commandNameTag
            }
            continue
          }
          // Custom command with meaningful args — use clean display
          return commandArgs
            ? `${commandNameTag} ${commandArgs}`
            : commandNameTag
        }

        // Format bash input with ! prefix before the generic XML skip
        const bashInput = extractTag(result, 'bash-input')
        if (bashInput) return `! ${bashInput}`

        if (SKIP_FIRST_PROMPT_PATTERN.test(result)) {
          if (
            (feature('PROACTIVE') || feature('KAIROS')) &&
            result.startsWith(`<${TICK_TAG}>`)
          )
            hasTickMessages = true
          continue
        }
        if (result.length > 200) {
          result = truncateSessionNameGraphemeSafe(result, 200)
        }
        return result
      }
    } catch {}
  }
  // Session started with a slash command but had no subsequent real message —
  // use the clean command name so the session still appears in the resume picker
  if (firstCommandFallback) return firstCommandFallback
  // Proactive sessions have only tick messages — give them a synthetic prompt
  // so they're not filtered out by enrichLogs
  if ((feature('PROACTIVE') || feature('KAIROS')) && hasTickMessages)
    return 'Proactive session'
  return ''
}

/**
 * Like extractJsonStringField but returns the first `maxLen` characters of the
 * value even when the closing quote is missing (truncated buffer). Newline
 * escapes are replaced with spaces and the result is trimmed.
 */
function extractJsonStringFieldPrefix(
  text: string,
  key: string,
  maxLen: number,
): string {
  const patterns = [`"${key}":"`, `"${key}": "`]
  for (const pattern of patterns) {
    const idx = text.indexOf(pattern)
    if (idx < 0) continue

    const valueStart = idx + pattern.length
    // Grab up to maxLen characters from the value, stopping at closing quote
    let i = valueStart
    let collected = 0
    while (i < text.length && collected < maxLen) {
      if (text[i] === '\\') {
        i += 2 // skip escaped char
        collected++
        continue
      }
      if (text[i] === '"') break
      i++
      collected++
    }
    const raw = text.slice(valueStart, i)
    return raw.replace(/\\n/g, ' ').replace(/\\t/g, ' ').trim()
  }
  return ''
}

/**
 * Deduplicates logs by sessionId, keeping the entry with the newest
 * modified time. Returns sorted logs with sequential value indices.
 */
function deduplicateLogsBySessionId(logs: LogOption[]): LogOption[] {
  const deduped = new Map<string, LogOption>()
  for (const log of logs) {
    if (!log.sessionId) continue
    const existing = deduped.get(log.sessionId)
    if (!existing || log.modified.getTime() > existing.modified.getTime()) {
      deduped.set(log.sessionId, log)
    }
  }
  return sortLogs([...deduped.values()]).map((log, i) => ({
    ...log,
    value: i,
  }))
}

/**
 * Returns lite LogOption[] from pure filesystem metadata (stat only).
 * No file reads — instant. Call `enrichLogs` to enrich
 * visible sessions with firstPrompt, gitBranch, customTitle, etc.
 */
export async function getSessionFilesLite(
  projectDir: string,
  limit?: number,
  projectPath?: string,
  ownWorktrees?: string[],
): Promise<LogOption[]> {
  const sessionFilesMap = await getSessionFilesWithMtime(projectDir)

  // Sort by mtime descending and apply limit
  let entries = [...sessionFilesMap.entries()].sort(
    (a, b) => b[1].mtime - a[1].mtime,
  )
  if (limit && entries.length > limit) {
    entries = entries.slice(0, limit)
  }

  const logs: LogOption[] = []

  for (const [sessionId, fileInfo] of entries) {
    logs.push({
      date: new Date(fileInfo.mtime).toISOString(),
      messages: [],
      isLite: true,
      fullPath: fileInfo.path,
      value: 0,
      created: new Date(fileInfo.ctime),
      modified: new Date(fileInfo.mtime),
      firstPrompt: '',
      messageCount: 0,
      fileSize: fileInfo.size,
      isSidechain: false,
      sessionId,
      projectPath,
      ownWorktrees,
    })
  }

  // logs are freshly pushed above — safe to mutate in place
  const sorted = sortLogs(logs)
  sorted.forEach((log, i) => {
    log.value = i
  })
  return sorted
}

/**
 * Enriches a lite log with metadata from its JSONL file.
 * Returns the enriched log, or null if the log has no meaningful content
 * (no firstPrompt, no customTitle — e.g., metadata-only session files).
 */
async function enrichLog(
  log: LogOption,
  readBuf: Buffer,
): Promise<LogOption | null> {
  if (!log.isLite || !log.fullPath) return log

  const meta = await readLiteMetadata(log.fullPath, log.fileSize ?? 0, readBuf)

  // densable `_uh` — slug collision before building the picker row.
  const recordedCwd = meta.relocatedCwd ?? meta.headCwdStrict
  if (
    log.projectPath !== undefined &&
    recordedCwd !== undefined &&
    !recordedCwdIsWithinOwnWorktrees(
      recordedCwd,
      log.ownWorktrees,
      slugCollisionGuardFoldsCase(),
    ) &&
    (await recordedCwdCollidesWithProjectResolved(
      recordedCwd,
      log.projectPath,
      slugCollisionGuardFoldsCase(),
      isSlugCollisionCollapsedCwd,
    ))
  ) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: recorded cwd is a different directory with the same project slug`,
    )
    return null
  }

  // densable `Llh` — touch/reopen must not rank above last user/assistant.
  const lastMessageAt =
    meta.lastMessageAtMs !== undefined
      ? new Date(Math.min(meta.lastMessageAtMs, log.modified.getTime()))
      : undefined

  let customTitle = meta.customTitleFromTail
  if (customTitle === undefined) {
    customTitle =
      (log.sessionId !== undefined
        ? await readCustomTitleSidecar(log.fullPath, log.sessionId)
        : undefined) ?? meta.customTitle
  }

  const enriched: LogOption = {
    ...log,
    isLite: false,
    firstPrompt: meta.firstPrompt,
    gitBranch: meta.gitBranch,
    isSidechain: meta.isSidechain,
    teamName: meta.teamName,
    customTitle,
    aiTitle: meta.aiTitle,
    summary: meta.summary,
    tag: meta.tag,
    agentSetting: meta.agentSetting,
    prNumber: meta.prNumber,
    prUrl: meta.prUrl,
    prRepository: meta.prRepository,
    projectPath: meta.projectPath ?? log.projectPath,
    // densable 2.1.223 #8 — surface stamp for restoreSessionMetadata
    relocatedCwd: meta.relocatedCwd ?? log.relocatedCwd,
    sessionKind: meta.sessionKind,
    ...(lastMessageAt !== undefined
      ? { date: lastMessageAt.toISOString(), modified: lastMessageAt }
      : {}),
  }

  // Provide a fallback title for sessions where we couldn't extract the first
  // prompt (e.g., large first messages that exceed the 16KB read buffer).
  // Previously these sessions were silently dropped, making them inaccessible
  // via /resume after crashes or large-context sessions.
  if (meta.bookkeepingOnly) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: bookkeepingOnly=true`,
    )
    return null
  }
  if (!enriched.firstPrompt && !enriched.customTitle && !enriched.aiTitle) {
    enriched.firstPrompt = '(session)'
  }
  // Filter: skip sidechains and agent sessions
  if (enriched.isSidechain) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: isSidechain=true`,
    )
    return null
  }
  if (enriched.teamName) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: teamName=${enriched.teamName}`,
    )
    return null
  }

  return enriched
}

/**
 * Enriches enough lite logs from `allLogs` (starting at `startIndex`) to
 * produce `count` valid results. Returns the valid enriched logs and the
 * index where scanning stopped (for progressive loading to continue from).
 */
export async function enrichLogs(
  allLogs: LogOption[],
  startIndex: number,
  count: number,
): Promise<{ logs: LogOption[]; nextIndex: number }> {
  const result: LogOption[] = []
  const readBuf = Buffer.alloc(LITE_READ_BUF_SIZE)
  let i = startIndex

  while (i < allLogs.length && result.length < count) {
    const log = allLogs[i]!
    i++

    const enriched = await enrichLog(log, readBuf)
    if (enriched) {
      result.push(enriched)
    }
  }

  const scanned = i - startIndex
  const filtered = scanned - result.length
  if (filtered > 0) {
    logForDebugging(
      `/resume: enriched ${scanned} sessions, ${filtered} filtered out, ${result.length} visible (${allLogs.length - i} remaining on disk)`,
    )
  }

  return { logs: result, nextIndex: i }
}

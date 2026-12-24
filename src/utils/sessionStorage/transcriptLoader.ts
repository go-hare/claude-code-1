import {
  getOriginalCwd,
  getSessionId,
  getSessionProjectDir,
} from '../../bootstrap/state.js'
import { type AgentId, asAgentId } from '../../types/ids.js'
import type {
  AttributionSnapshotMessage,
  ContextCollapseCommitEntry,
  ContextCollapseSnapshotEntry,
  CostStateEntry,
  Entry,
  FileHistorySnapshotMessage,
  GoalState,
  LastPromptMessage,
  LogOption,
  PersistedWorktreeSession,
  SerializedMessage,
  TranscriptMessage,
} from '../../types/logs.js'
import type { AssistantMessage, Message } from '../../types/message.js'
import type { PermissionMode } from '../../types/permissions.js'
import { uniq } from '../array.js'
import { getCwd } from '../cwd.js'
import { logForDebugging } from '../debug.js'
import { isDisklessActive } from '../disklessGuards.js'
import { isEnvTruthy } from '../envUtils.js'
import { parseJSONL } from '../json.js'
import {
  isCompactBoundaryMessage,
  rewriteResumedSubagentShutdownToolResults,
} from '../messages.js'
import { isPrecompactSkipDisabled } from '../residualFinalEnvGates.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import {
  getAgentTranscriptPath,
  getProjectDir,
  getTranscriptPath,
  isTranscriptMessage,
} from '../sessionPaths.js'
import {
  MAX_SANITIZED_LENGTH,
  SKIP_PRECOMPACT_THRESHOLD,
  findProjectDirs,
  readTranscriptForLoad,
  sanitizePathRaw,
} from '../sessionStoragePortable.js'
import { jsonParse } from '../slowOperations.js'
import type { TranscriptPersistedStateEntry } from '../plugins/functionHooks/runtimeWave334.js'
import type { ContentReplacementRecord } from '../toolResultStorage.js'
import { validateUuid } from '../uuid.js'
import type { UUID } from 'crypto'
import type { Dirent } from 'fs'
import { open as fsOpen, readFile, readdir, stat } from 'fs/promises'
import { basename, dirname, join, resolve } from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { StringDecoder } from 'string_decoder'
import {
  isMetadataLineBuffer,
  LOW_MEMORY_CHUNK_BYTES,
  LOW_MEMORY_MAX_LINE_BYTES,
  MAX_CACHED_SESSION_FILES,
  METADATA_MARKER_BUFS,
  RESUME_HEAD_MAX_PRESERVED_BYTES,
} from './types.js'
import {
  awaitWithOptionalAbort,
  getActiveProjectSessionFile,
  getHostSessionStorageState,
  markTornTailForNextAppend,
} from './sessionState.js'
import { fileEndsWithNewline } from './fsHelpers.js'
import {
  getResumeHeadPath,
  planResumeHeadForTranscript,
  readCustomTitleSidecar,
  scheduleWriteResumeHead,
  tryLoadResumeHeadRows,
} from './sidecars.js'
import {
  CheckpointReachTracker,
  ToolUseNameWindow,
  applyPreservedSegmentRelinks,
  applySnipRemovals,
  bridgeBrokenParentChain,
  buildAttributionSnapshotChain,
  buildConversationChain,
  buildFileHistorySnapshotChain,
  convertToLogOption,
  countVisibleMessages,
  createMissingEarlierMessagesWarning,
  dropMalformedAttachmentsOnLoad,
  extractFirstPrompt,
  findLatestMessage,
  hasMissingEarlierMessages as hasMissingEarlierMessagesInChain,
  isDurableStopTranscriptEntry,
  isExitSlashCommandEntry,
  isLegacyProgressEntry,
  isLiteLog,
  leftoverDevModsFolderMatches,
  preservePostCompactionHeadOnReplay,
  relinkDroppedTranscriptRows,
  removeExtraFields,
  repairTranscriptMessageContent,
  resolveTerminalConversationalAncestors,
  slimToolUseResultForResume,
} from './transcriptChain.js'

/**
 * Official 2.1.335 (#42): Rewind cut metadata returned by `loadTranscriptFile()`
 * and threaded into headless streaming so `rewind_conversation` returns
 * `cut_already_made` instead of resurrecting already-cut retried/edited messages.
 */
export type LoadedRewindCut = ReturnType<
  CheckpointReachTracker['rewindCutOfLoad']
>

const loadedRewindCutSlot = new HostSlot<{
  byKey: Map<string, LoadedRewindCut>
}>(() => ({
  byKey: new Map(),
}))

function recordLoadedRewindCut(
  filePath: string,
  fileSessionId: UUID | null,
  rewindCut: LoadedRewindCut,
): void {
  const slot = loadedRewindCutSlot.of(getBootstrapSessionHost())
  if (slot.byKey.size > 64) {
    slot.byKey.clear()
  }
  if (rewindCut === undefined) {
    slot.byKey.delete(filePath)
    if (fileSessionId) {
      slot.byKey.delete(fileSessionId)
    }
    return
  }
  slot.byKey.set(filePath, rewindCut)
  if (fileSessionId) {
    slot.byKey.set(fileSessionId, rewindCut)
  }
}

export function getLoadedRewindCut(sessionIdOrPath?: string): LoadedRewindCut {
  if (sessionIdOrPath === undefined) return undefined
  const slot = loadedRewindCutSlot.peek(getBootstrapSessionHost())
  if (!slot) return undefined
  return slot.byKey.get(sessionIdOrPath)
}

export function clearLoadedRewindCutForTests(): void {
  const slot = loadedRewindCutSlot.peek(getBootstrapSessionHost())
  if (!slot) return
  slot.byKey.clear()
}

/**
 * Official 2.1.339 (#2/#3) & 2.1.341 (#251): host-scoped cache of hydrated
 * transcript `sessionOwner` metadata keyed by transcript path and sessionId,
 * mirroring `loadedRewindCutSlot` so resume callers always see the real owner.
 */
type LoadedSessionOwner = import('../accountSwitch.js').SessionOwnerInfo

const loadedSessionOwnerSlot = new HostSlot<{
  byKey: Map<string, LoadedSessionOwner>
}>(() => ({
  byKey: new Map(),
}))

function parseSessionOwnerRecord(raw: unknown): LoadedSessionOwner | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const obj = raw as Record<string, unknown>
  const authKind = obj.authKind
  if (
    authKind !== 'claudeai' &&
    authKind !== 'apiKey' &&
    authKind !== 'other'
  ) {
    return undefined
  }
  return {
    authKind,
    ...(typeof obj.accountUuid === 'string' && obj.accountUuid
      ? { accountUuid: obj.accountUuid }
      : {}),
    ...(typeof obj.accountEmail === 'string' && obj.accountEmail
      ? { accountEmail: obj.accountEmail }
      : {}),
    ...(typeof obj.organizationUuid === 'string' && obj.organizationUuid
      ? { organizationUuid: obj.organizationUuid }
      : {}),
    ...(typeof obj.workspaceName === 'string' && obj.workspaceName
      ? { workspaceName: obj.workspaceName }
      : {}),
  }
}

function recordLoadedSessionOwner(
  filePath: string,
  fileSessionId: UUID | null,
  owner: LoadedSessionOwner | undefined,
): void {
  const slot = loadedSessionOwnerSlot.of(getBootstrapSessionHost())
  if (slot.byKey.size > 64) {
    slot.byKey.clear()
  }
  if (owner === undefined) {
    slot.byKey.delete(filePath)
    if (fileSessionId) {
      slot.byKey.delete(fileSessionId)
    }
    return
  }
  slot.byKey.set(filePath, owner)
  if (fileSessionId) {
    slot.byKey.set(fileSessionId, owner)
  }
}

export function getLoadedSessionOwner(
  sessionIdOrPath?: string,
): LoadedSessionOwner | undefined {
  if (sessionIdOrPath === undefined) return undefined
  const slot = loadedSessionOwnerSlot.peek(getBootstrapSessionHost())
  if (!slot) return undefined
  return slot.byKey.get(sessionIdOrPath)
}

export function clearLoadedSessionOwnerForTests(): void {
  const slot = loadedSessionOwnerSlot.peek(getBootstrapSessionHost())
  if (!slot) return
  slot.byKey.clear()
}

/**
 * Loads a transcript from a JSON or JSONL file and converts it to LogOption format
 * @param filePath Path to the transcript file (.json or .jsonl)
 * @returns LogOption containing the transcript messages
 * @throws Error if file doesn't exist or contains invalid data
 */
export async function loadTranscriptFromFile(
  filePath: string,
): Promise<LogOption> {
  if (filePath.endsWith('.jsonl')) {
    const {
      messages,
      summaries,
      customTitles,
      aiTitles,
      tags,
      fileHistorySnapshots,
      attributionSnapshots,
      contextCollapseCommits,
      contextCollapseSnapshot,
      leafUuids,
      contentReplacements,
      modes,
      permissionModes,
      sessionModels,
      worktreeStates,
      replModes,
      devModsFolders,
      endedByModelSessions,
      relocatedCwds,
      bridgeSessionIds,
      bridgeLastSeqs,
      bridgeDialogKindsBySession,
      bridgeSessionGroupingIds,
      bridgeNoBackfill,
      bridgeOwnerAccountUuids,
      bridgeOwnerOrganizationUuids,
      sessionOwners,
      historySuppressed,
      pluginTranscriptStates,
      latestPluginTranscriptState,
      readTruncated,
    } = await loadTranscriptFile(filePath)

    if (messages.size === 0) {
      throw new Error('No messages found in JSONL file')
    }

    // Find the most recent leaf message using pre-computed leaf UUIDs
    const leafMessage = findLatestMessage(messages.values(), msg =>
      leafUuids.has(msg.uuid),
    )

    if (!leafMessage) {
      throw new Error('No valid conversation chain found in JSONL file')
    }

    // Build the conversation chain backwards from leaf to root
    const transcript = buildConversationChain(messages, leafMessage)
    const truncatedEarlier = hasMissingEarlierMessagesInChain(
      transcript,
      messages,
      readTruncated,
    )

    const summary = summaries.get(leafMessage.uuid)
    const customTitle = customTitles.get(leafMessage.sessionId as UUID)
    const tag = tags.get(leafMessage.sessionId as UUID)
    const sessionId = leafMessage.sessionId as UUID
    const bridgeSessionId = bridgeSessionIds.get(sessionId)
    const baseLog = convertToLogOption(
      transcript,
      0,
      summary,
      customTitle,
      buildFileHistorySnapshotChain(fileHistorySnapshots, transcript),
      tag,
      filePath,
      buildAttributionSnapshotChain(attributionSnapshots, transcript),
      undefined,
      contentReplacements.get(sessionId) ?? [],
    )
    // Official 2.1.328 (#370): prepend a non-persisted warning when earlier
    // messages couldn't be loaded due to a missing or damaged session file.
    if (truncatedEarlier) {
      baseLog.messages = [
        {
          ...createMissingEarlierMessagesWarning(),
          parentUuid: null,
          isSidechain: false,
          userType: 'external',
          cwd: getCwd(),
          sessionId,
          version: MACRO.VERSION,
        } as unknown as SerializedMessage,
        ...baseLog.messages,
      ]
    }
    const log = {
      ...baseLog,
      aiTitle: aiTitles.get(sessionId),
      mode: modes.get(sessionId) as LogOption['mode'],
      permissionMode: permissionModes.get(sessionId),
      sessionModel: sessionModels.get(sessionId),
      contextCollapseCommits: contextCollapseCommits.filter(
        e => e.sessionId === sessionId,
      ),
      contextCollapseSnapshot:
        contextCollapseSnapshot?.sessionId === sessionId
          ? contextCollapseSnapshot
          : undefined,
      worktreeSession: worktreeStates.has(sessionId)
        ? worktreeStates.get(sessionId)
        : undefined,
      ...(replModes.has(sessionId)
        ? { replMode: replModes.get(sessionId) }
        : {}),
      devModsFolder: devModsFolders.get(sessionId),
      // densable OGe({}, sessionId ? endedSet.has(sessionId) : false)
      endedByModel: endedByModelSessions.has(sessionId),
      // densable 2.1.224 #30 — non-empty bridge-session only (tombstone deleted map)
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
      ...((pluginTranscriptStates.get(sessionId) ??
        latestPluginTranscriptState) !== undefined
        ? {
            pluginTranscriptState:
              pluginTranscriptStates.get(sessionId) ??
              latestPluginTranscriptState,
          }
        : {}),
      ...(sessionOwners.get(sessionId) !== undefined
        ? { sessionOwner: sessionOwners.get(sessionId) }
        : {}),
      ...(readTruncated ? { readTruncated: true } : {}),
    }
    // densable 2.1.223 #8 — prefer last relocated stamp for projectPath
    const relocated = relocatedCwds.get(sessionId)
    if (relocated) {
      log.projectPath = relocated
      log.relocatedCwd = relocated
    }
    return log
  }

  // json log files
  if (isDisklessActive()) {
    throw new Error('No messages found in transcript file')
  }
  const content = await readFile(filePath, { encoding: 'utf-8' })
  let parsed: unknown

  try {
    parsed = jsonParse(content)
  } catch (error) {
    throw new Error(`Invalid JSON in transcript file: ${error}`)
  }

  let messages: TranscriptMessage[]

  if (Array.isArray(parsed)) {
    messages = parsed
  } else if (parsed && typeof parsed === 'object' && 'messages' in parsed) {
    if (!Array.isArray(parsed.messages)) {
      throw new Error('Transcript messages must be an array')
    }
    messages = parsed.messages
  } else {
    throw new Error(
      'Transcript must be an array of messages or an object with a messages array',
    )
  }

  return convertToLogOption(
    messages,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    filePath,
  )
}

/**
 * Loads full messages for a lite log by reading its JSONL file.
 * Returns a new LogOption with populated messages array.
 * If the log is already full or loading fails, returns the original log.
 */
export async function loadFullLog(log: LogOption): Promise<LogOption> {
  // If already full, return as-is
  if (!isLiteLog(log)) {
    return log
  }

  // Use the fullPath from the index entry directly
  const sessionFile = log.fullPath
  if (!sessionFile) {
    return log
  }

  try {
    const {
      messages,
      summaries,
      customTitles,
      aiTitles,
      tags,
      agentNames,
      agentColors,
      agentSettings,
      prNumbers,
      prUrls,
      prRepositories,
      modes,
      permissionModes,
      sessionModels,
      worktreeStates,
      replModes,
      devModsFolders,
      goals,
      fileHistorySnapshots,
      attributionSnapshots,
      contentReplacements,
      contextCollapseCommits,
      contextCollapseSnapshot,
      leafUuids,
      endedByModelSessions,
      relocatedCwds,
      bridgeSessionIds,
      bridgeLastSeqs,
      bridgeDialogKindsBySession,
      bridgeSessionGroupingIds,
      bridgeNoBackfill,
      bridgeOwnerAccountUuids,
      bridgeOwnerOrganizationUuids,
      sessionOwners,
      historySuppressed,
      pluginTranscriptStates,
      latestPluginTranscriptState,
      readTruncated,
    } = await loadTranscriptFile(sessionFile)

    // Official 2.1.334 (#460 `Wut` in `chunk-gd6s5pqh.js`): when a transcript
    // has no user/assistant messages or no leaf (e.g. a session that held only
    // slash commands), still restore session-level metadata including
    // permissionMode and worktreeState so `--continue` restores them.
    const hydrateEmptySessionMetadata = (): LogOption => {
      const sid = log.sessionId as UUID | undefined
      if (!sid) return log
      const fallbackGoal = goals.get(sid)
      const relocated = relocatedCwds.get(sid)
      const suppressed = historySuppressed.has(sid)
      const restoredCustomTitle = customTitles.get(sid)
      const restoredAiTitle = aiTitles.get(sid)
      const restoredTag = tags.get(sid)
      const restoredAgentName = agentNames.get(sid)
      const restoredAgentColor = agentColors.get(sid)
      const restoredAgentSetting = agentSettings.get(sid)
      const restoredMode = modes.get(sid) as LogOption['mode'] | undefined
      const restoredPermissionMode = permissionModes.get(sid)
      const restoredSessionModel = sessionModels.get(sid)
      const restoredWorktreeState = worktreeStates.has(sid)
        ? worktreeStates.get(sid)
        : undefined
      const restoredReplMode = replModes.has(sid)
        ? replModes.get(sid)
        : undefined
      const restoredDevModsFolder = devModsFolders.get(sid)
      const restoredPrNumber = prNumbers.get(sid)
      const restoredPrUrl = prUrls.get(sid)
      const restoredPrRepository = prRepositories.get(sid)
      const restoredBridgeSessionId = bridgeSessionIds.get(sid)
      const restoredBridgeLastSeq = bridgeLastSeqs.get(sid)
      const restoredBridgeDialogKinds = bridgeDialogKindsBySession.get(sid)
      const restoredBridgeSessionGroupingId = bridgeSessionGroupingIds.get(sid)
      const restoredBridgeNoBackfill = bridgeNoBackfill.get(sid)
      const restoredBridgeOwnerAccountUuid = bridgeOwnerAccountUuids.get(sid)
      const restoredBridgeOwnerOrganizationUuid =
        bridgeOwnerOrganizationUuids.get(sid)
      const restoredSessionOwner = sessionOwners.get(sid)
      const restoredPluginTranscriptState =
        pluginTranscriptStates.get(sid) ?? latestPluginTranscriptState

      const hydratedEmpty: LogOption & {
        pluginTranscriptState?: TranscriptPersistedStateEntry[]
        sessionOwner?: LoadedSessionOwner
      } = {
        ...log,
        ...(fallbackGoal ? { goal: fallbackGoal } : {}),
        ...(relocated
          ? { relocatedCwd: relocated, projectPath: relocated }
          : {}),
        ...(suppressed ? { sessionHistorySuppressed: true } : {}),
        ...(restoredCustomTitle !== undefined
          ? { customTitle: restoredCustomTitle }
          : {}),
        ...(restoredAiTitle !== undefined ? { aiTitle: restoredAiTitle } : {}),
        ...(restoredTag !== undefined ? { tag: restoredTag } : {}),
        ...(restoredAgentName !== undefined
          ? { agentName: restoredAgentName }
          : {}),
        ...(restoredAgentColor !== undefined
          ? { agentColor: restoredAgentColor }
          : {}),
        ...(restoredAgentSetting !== undefined
          ? { agentSetting: restoredAgentSetting }
          : {}),
        ...(restoredMode !== undefined ? { mode: restoredMode } : {}),
        ...(restoredPermissionMode !== undefined
          ? { permissionMode: restoredPermissionMode }
          : {}),
        ...(restoredSessionModel !== undefined
          ? { sessionModel: restoredSessionModel }
          : {}),
        ...(worktreeStates.has(sid)
          ? { worktreeSession: restoredWorktreeState }
          : {}),
        ...(restoredReplMode !== undefined
          ? { replMode: restoredReplMode }
          : {}),
        ...(restoredDevModsFolder !== undefined
          ? { devModsFolder: restoredDevModsFolder }
          : {}),
        ...(restoredPrNumber !== undefined
          ? { prNumber: restoredPrNumber }
          : {}),
        ...(restoredPrUrl !== undefined ? { prUrl: restoredPrUrl } : {}),
        ...(restoredPrRepository !== undefined
          ? { prRepository: restoredPrRepository }
          : {}),
        ...(restoredBridgeSessionId !== undefined
          ? { bridgeSessionId: restoredBridgeSessionId }
          : {}),
        ...(restoredBridgeLastSeq !== undefined
          ? { bridgeLastSeq: restoredBridgeLastSeq }
          : {}),
        ...(restoredBridgeDialogKinds !== undefined
          ? { bridgeDialogKinds: restoredBridgeDialogKinds }
          : {}),
        ...(restoredBridgeSessionGroupingId !== undefined
          ? { bridgeSessionGroupingId: restoredBridgeSessionGroupingId }
          : {}),
        ...(restoredBridgeNoBackfill !== undefined
          ? { bridgeNoBackfill: restoredBridgeNoBackfill }
          : {}),
        ...(restoredBridgeOwnerAccountUuid !== undefined
          ? { bridgeOwnerAccountUuid: restoredBridgeOwnerAccountUuid }
          : {}),
        ...(restoredBridgeOwnerOrganizationUuid !== undefined
          ? {
              bridgeOwnerOrganizationUuid: restoredBridgeOwnerOrganizationUuid,
            }
          : {}),
        ...(restoredPluginTranscriptState !== undefined
          ? { pluginTranscriptState: restoredPluginTranscriptState }
          : {}),
        ...(restoredSessionOwner !== undefined
          ? { sessionOwner: restoredSessionOwner }
          : {}),
        ...(readTruncated ? { readTruncated: true } : {}),
      }
      return hydratedEmpty
    }

    if (messages.size === 0) {
      return hydrateEmptySessionMetadata()
    }

    // Find the most recent user/assistant leaf message from the transcript
    const mostRecentLeaf = findLatestMessage(
      messages.values(),
      msg =>
        leafUuids.has(msg.uuid) &&
        (msg.type === 'user' || msg.type === 'assistant'),
    )
    if (!mostRecentLeaf) {
      return hydrateEmptySessionMetadata()
    }

    // Build the conversation chain from this leaf
    const transcript = buildConversationChain(messages, mostRecentLeaf)
    // Leaf's sessionId — forked sessions copy chain[0] from the source, but
    // metadata entries (custom-title etc.) are keyed by the current session.
    const sessionId = mostRecentLeaf.sessionId as UUID | undefined
    const restoredPluginTranscriptState =
      (sessionId ? pluginTranscriptStates.get(sessionId) : undefined) ??
      latestPluginTranscriptState
    const restoredSessionOwner = sessionId
      ? sessionOwners.get(sessionId)
      : undefined
    const hydratedFull: LogOption & {
      pluginTranscriptState?: TranscriptPersistedStateEntry[]
      sessionOwner?: LoadedSessionOwner
    } = {
      ...log,
      messages: dropMalformedAttachmentsOnLoad(removeExtraFields(transcript)),
      firstPrompt: extractFirstPrompt(transcript),
      messageCount: countVisibleMessages(transcript),
      summary: mostRecentLeaf
        ? summaries.get(mostRecentLeaf.uuid)
        : log.summary,
      customTitle: sessionId ? customTitles.get(sessionId) : log.customTitle,
      aiTitle: sessionId ? aiTitles.get(sessionId) : log.aiTitle,
      tag: sessionId ? tags.get(sessionId) : log.tag,
      agentName: sessionId ? agentNames.get(sessionId) : log.agentName,
      agentColor: sessionId ? agentColors.get(sessionId) : log.agentColor,
      agentSetting: sessionId ? agentSettings.get(sessionId) : log.agentSetting,
      mode: sessionId ? (modes.get(sessionId) as LogOption['mode']) : log.mode,
      permissionMode: sessionId
        ? (permissionModes.get(sessionId) ?? log.permissionMode)
        : log.permissionMode,
      sessionModel: sessionId
        ? (sessionModels.get(sessionId) ?? log.sessionModel)
        : log.sessionModel,
      ...(sessionId && replModes.has(sessionId)
        ? { replMode: replModes.get(sessionId) }
        : (log as LogOption & { replMode?: boolean }).replMode !== undefined
          ? { replMode: (log as LogOption & { replMode?: boolean }).replMode }
          : {}),
      worktreeSession:
        sessionId && worktreeStates.has(sessionId)
          ? worktreeStates.get(sessionId)
          : log.worktreeSession,
      devModsFolder: sessionId
        ? (devModsFolders.get(sessionId) ?? log.devModsFolder)
        : log.devModsFolder,
      goal: sessionId ? goals.get(sessionId) : log.goal,
      endedByModel: sessionId
        ? endedByModelSessions.has(sessionId)
        : log.endedByModel,
      prNumber: sessionId ? prNumbers.get(sessionId) : log.prNumber,
      prUrl: sessionId ? prUrls.get(sessionId) : log.prUrl,
      prRepository: sessionId
        ? prRepositories.get(sessionId)
        : log.prRepository,
      gitBranch: mostRecentLeaf?.gitBranch ?? log.gitBranch,
      isSidechain: transcript[0]?.isSidechain ?? log.isSidechain,
      teamName: transcript[0]?.teamName ?? log.teamName,
      leafUuid: mostRecentLeaf?.uuid ?? log.leafUuid,
      // densable 2.1.223 #8 — prefer relocated stamp for resume projectPath
      projectPath: sessionId
        ? (relocatedCwds.get(sessionId) ?? log.projectPath)
        : log.projectPath,
      relocatedCwd: sessionId
        ? (relocatedCwds.get(sessionId) ?? log.relocatedCwd)
        : log.relocatedCwd,
      fileHistorySnapshots: buildFileHistorySnapshotChain(
        fileHistorySnapshots,
        transcript,
      ),
      attributionSnapshots: buildAttributionSnapshotChain(
        attributionSnapshots,
        transcript,
      ),
      contentReplacements: sessionId
        ? (contentReplacements.get(sessionId) ?? [])
        : log.contentReplacements,
      // Filter to the resumed session's entries. loadTranscriptFile reads
      // the file sequentially so the array is already in commit order;
      // filter preserves that.
      contextCollapseCommits: sessionId
        ? contextCollapseCommits.filter(e => e.sessionId === sessionId)
        : undefined,
      contextCollapseSnapshot:
        sessionId && contextCollapseSnapshot?.sessionId === sessionId
          ? contextCollapseSnapshot
          : undefined,
      // densable 2.1.224 #30 — hydrate non-empty bridge-session for resume force-on
      ...(sessionId && bridgeSessionIds.get(sessionId)
        ? {
            bridgeSessionId: bridgeSessionIds.get(sessionId),
            bridgeLastSeq: bridgeLastSeqs.get(sessionId),
            bridgeDialogKinds: bridgeDialogKindsBySession.get(sessionId),
            bridgeSessionGroupingId: bridgeSessionGroupingIds.get(sessionId),
            bridgeNoHistoryBackfill: bridgeNoBackfill.get(sessionId),
            bridgeOwnerAccountUuid: bridgeOwnerAccountUuids.get(sessionId),
            bridgeOwnerOrganizationUuid:
              bridgeOwnerOrganizationUuids.get(sessionId),
          }
        : { bridgeSessionId: undefined }),
      ...(sessionId && historySuppressed.has(sessionId)
        ? { sessionHistorySuppressed: true }
        : log.sessionHistorySuppressed
          ? { sessionHistorySuppressed: true }
          : {}),
      ...(restoredPluginTranscriptState !== undefined
        ? { pluginTranscriptState: restoredPluginTranscriptState }
        : {}),
      ...(restoredSessionOwner !== undefined
        ? { sessionOwner: restoredSessionOwner }
        : {}),
      ...(readTruncated ? { readTruncated: true } : {}),
    }
    return hydratedFull
  } catch {
    // If loading fails, return the original log
    return log
  }
}

/**
 * Lightweight forward scan of [0, endOffset) collecting genuine top-level
 * metadata-entry lines AND their exact `(rowOffsets, rowLengths)` byte spans so
 * `planResumeHeadForTranscript` can reuse them without a redundant full-file scan.
 *
 * Uses raw Buffer chunks and byte-level marker matching — no readline, no per-line
 * string conversion for the ~99% of lines that are message content.
 * Fast path: if a chunk contains zero markers and no carry is pending, the entire
 * chunk is skipped without line splitting.
 */
async function scanPreBoundaryMetadata(
  filePath: string,
  endOffset: number,
): Promise<{
  metadataLines: string[]
  rowOffsets: number[]
  rowLengths: number[]
}> {
  const NEWLINE = 0x0a
  const CHUNK_SIZE = 64 * 1024
  const MAX_META_LINE_BYTES = 256 * 1024

  const metadataLines: string[] = []
  const rowOffsets: number[] = []
  const rowLengths: number[] = []
  let totalPreservedBytes = 0

  if (endOffset <= 0) {
    return { metadataLines, rowOffsets, rowLengths }
  }

  const fh = await fsOpen(filePath, 'r')
  const readBuf = Buffer.allocUnsafe(CHUNK_SIZE)
  let filePos = 0
  let lineStartOffset = 0
  let lineBuf: Buffer = Buffer.alloc(0)
  let skipOversizeLine = false

  const inspectCompleteLine = (fullLine: Buffer, offset: number): void => {
    if (fullLine.length === 0) return
    if (!isMetadataLineBuffer(fullLine)) return
    metadataLines.push(fullLine.toString('utf8'))
    if (
      offset + fullLine.length < endOffset &&
      fullLine.length <= RESUME_HEAD_MAX_PRESERVED_BYTES &&
      totalPreservedBytes + fullLine.length + 1 <=
        RESUME_HEAD_MAX_PRESERVED_BYTES
    ) {
      rowOffsets.push(offset)
      rowLengths.push(fullLine.length)
      totalPreservedBytes += fullLine.length + 1
    }
  }

  try {
    while (filePos < endOffset) {
      const toRead = Math.min(CHUNK_SIZE, endOffset - filePos)
      const res = await fh.read(readBuf, 0, toRead, filePos)
      if (res.bytesRead <= 0) break
      const chunk = readBuf.subarray(0, res.bytesRead)
      let cursor = 0

      // If a previous line straddled the chunk boundary, finish that single
      // line first before testing whether the remainder of `chunk` can be
      // fast-skipped (prevents missing a marker split across chunk boundaries).
      if (lineBuf.length > 0 || skipOversizeLine) {
        const firstNl = chunk.indexOf(NEWLINE)
        if (firstNl === -1) {
          if (!skipOversizeLine) {
            if (lineBuf.length + chunk.length > MAX_META_LINE_BYTES) {
              skipOversizeLine = true
              lineBuf = Buffer.alloc(0)
            } else {
              lineBuf = Buffer.concat([lineBuf, chunk])
            }
          }
          filePos += res.bytesRead
          continue
        }
        if (!skipOversizeLine) {
          const seg = chunk.subarray(0, firstNl)
          const fullLine =
            lineBuf.length === 0 ? seg : Buffer.concat([lineBuf, seg])
          inspectCompleteLine(fullLine, lineStartOffset)
        }
        lineBuf = Buffer.alloc(0)
        skipOversizeLine = false
        cursor = firstNl + 1
        lineStartOffset = filePos + cursor
      }

      const rest = cursor === 0 ? chunk : chunk.subarray(cursor)
      let hasAnyMarker = false
      for (const m of METADATA_MARKER_BUFS) {
        if (rest.includes(m)) {
          hasAnyMarker = true
          break
        }
      }

      if (!hasAnyMarker) {
        const lastNl = chunk.lastIndexOf(NEWLINE)
        if (lastNl >= cursor) {
          lineStartOffset = filePos + lastNl + 1
          const tail = chunk.subarray(lastNl + 1)
          if (tail.length > MAX_META_LINE_BYTES) {
            skipOversizeLine = true
            lineBuf = Buffer.alloc(0)
          } else {
            lineBuf = tail.length > 0 ? Buffer.from(tail) : Buffer.alloc(0)
          }
        } else if (rest.length > 0) {
          if (rest.length > MAX_META_LINE_BYTES) {
            skipOversizeLine = true
            lineBuf = Buffer.alloc(0)
          } else {
            lineBuf = Buffer.from(rest)
          }
        }
        filePos += res.bytesRead
        continue
      }

      while (cursor < chunk.length) {
        const nl = chunk.indexOf(NEWLINE, cursor)
        if (nl === -1) {
          const tail = chunk.subarray(cursor)
          if (tail.length > MAX_META_LINE_BYTES) {
            skipOversizeLine = true
            lineBuf = Buffer.alloc(0)
          } else if (tail.length > 0) {
            lineBuf = Buffer.from(tail)
          }
          break
        }
        inspectCompleteLine(chunk.subarray(cursor, nl), lineStartOffset)
        cursor = nl + 1
        lineStartOffset = filePos + cursor
      }
      filePos += res.bytesRead
    }

    // Final incomplete line (no trailing newline before endOffset): include in
    // metadataLines if valid, but do NOT index into resume-head rowOffsets.
    if (
      !skipOversizeLine &&
      lineBuf.length > 0 &&
      isMetadataLineBuffer(lineBuf)
    ) {
      metadataLines.push(lineBuf.toString('utf8'))
    }
  } finally {
    await fh.close().catch(() => {})
  }

  return { metadataLines, rowOffsets, rowLengths }
}

/**
 * Byte-level pre-filter that excises dead fork branches before parseJSONL.
 *
 * Every rewind/ctrl-z leaves an orphaned chain branch in the append-only
 * JSONL forever. buildConversationChain walks parentUuid from the latest leaf
 * and discards everything else, but by then parseJSONL has already paid to
 * JSON.parse all of it. Measured on fork-heavy sessions:
 *
 *   41 MB, 99% dead: parseJSONL 56.0 ms -> 3.9 ms (-93%)
 *   151 MB, 92% dead: 47.3 ms -> 9.4 ms (-80%)
 *
 * Sessions with few dead branches (5-7%) see a small win from the overhead of
 * the index pass roughly canceling the parse savings, so this is gated on
 * buffer size (same threshold as SKIP_PRECOMPACT_THRESHOLD).
 *
 * Relies on two invariants verified across 25k+ message lines in local
 * sessions (0 violations):
 *
 *   1. Transcript messages always serialize with parentUuid as the first key.
 *      JSON.stringify emits keys in insertion order and recordTranscript's
 *      object literal puts parentUuid first. So `{"parentUuid":` is a stable
 *      line prefix that distinguishes transcript messages from metadata.
 *
 *   2. Top-level uuid detection is handled by a suffix check + depth check
 *      (see inline comment in the scan loop). toolUseResult/mcpMeta serialize
 *      AFTER uuid with arbitrary server-controlled objects, and agent_progress
 *      entries serialize a nested Message in data BEFORE uuid — both can
 *      produce nested `"uuid":"<36>","timestamp":"` bytes, so suffix alone
 *      is insufficient. When multiple suffix matches exist, a brace-depth
 *      scan disambiguates.
 *
 * The append-only write discipline guarantees parents appear at earlier file
 * offsets than children, so walking backward from EOF always finds them.
 */

/**
 * Disambiguate multiple `"uuid":"<36>","timestamp":"` matches in one line by
 * finding the one at JSON nesting depth 1. String-aware brace counter:
 * `{`/`}` inside string values don't count; `\"` and `\\` inside strings are
 * handled. Candidates is sorted ascending (the scan loop produces them in
 * byte order). Returns the first depth-1 candidate, or the last candidate if
 * none are at depth 1 (shouldn't happen for well-formed JSONL — depth-1 is
 * where the top-level object's fields live).
 *
 * Only called when ≥2 suffix matches exist (agent_progress with a nested
 * Message, or mcpMeta with a coincidentally-suffixed object). Cost is
 * O(max(candidates) - lineStart) — one forward byte pass, stopping at the
 * first depth-1 hit.
 */
function pickDepthOneUuidCandidate(
  buf: Buffer,
  lineStart: number,
  candidates: number[],
): number {
  const QUOTE = 0x22
  const BACKSLASH = 0x5c
  const OPEN_BRACE = 0x7b
  const CLOSE_BRACE = 0x7d
  let depth = 0
  let inString = false
  let escapeNext = false
  let ci = 0
  for (let i = lineStart; ci < candidates.length; i++) {
    if (i === candidates[ci]) {
      if (depth === 1 && !inString) return candidates[ci]!
      ci++
    }
    const b = buf[i]!
    if (escapeNext) {
      escapeNext = false
    } else if (inString) {
      if (b === BACKSLASH) escapeNext = true
      else if (b === QUOTE) inString = false
    } else if (b === QUOTE) inString = true
    else if (b === OPEN_BRACE) depth++
    else if (b === CLOSE_BRACE) depth--
  }
  return candidates.at(-1)!
}

function isTopLevelSidechainTrue(
  buf: Buffer,
  lineStart: number,
  lineEnd: number,
  sidechainTrue: Buffer,
): boolean {
  const firstHit = buf.indexOf(sidechainTrue, lineStart)
  if (firstHit === -1 || firstHit >= lineEnd) return false
  const QUOTE = 0x22
  const BACKSLASH = 0x5c
  const OPEN_BRACE = 0x7b
  const CLOSE_BRACE = 0x7d
  let depth = 0
  let inString = false
  let escapeNext = false
  let nextHit = firstHit
  for (let i = lineStart; i < lineEnd; i++) {
    if (i === nextHit) {
      if (depth === 1 && !inString) return true
      nextHit = buf.indexOf(sidechainTrue, i + 1)
      if (nextHit === -1 || nextHit >= lineEnd) return false
    }
    const b = buf[i]!
    if (escapeNext) {
      escapeNext = false
    } else if (inString) {
      if (b === BACKSLASH) escapeNext = true
      else if (b === QUOTE) inString = false
    } else if (b === QUOTE) {
      inString = true
    } else if (b === OPEN_BRACE) {
      depth++
    } else if (b === CLOSE_BRACE) {
      depth--
    }
  }
  return false
}

export function walkChainBeforeParse(buf: Buffer): Buffer {
  const NEWLINE = 0x0a
  const OPEN_BRACE = 0x7b
  const QUOTE = 0x22
  const PARENT_PREFIX = Buffer.from('{"parentUuid":')
  const PARENT_KEY = Buffer.from('"parentUuid":')
  const UUID_KEY = Buffer.from('"uuid":"')
  const SIDECHAIN_TRUE = Buffer.from('"isSidechain":true')
  const LAST_PROMPT_TYPE = Buffer.from('"type":"last-prompt"')
  const LEAF_UUID_KEY = Buffer.from('"leafUuid":')
  const COMPACT_BOUNDARY_MARKER = Buffer.from('"compact_boundary"')
  const SYSTEM_TYPE_MARKER = Buffer.from('"type":"system"')
  const UUID_LEN = 36
  const TS_SUFFIX = Buffer.from('","timestamp":"')
  const TS_SUFFIX_LEN = TS_SUFFIX.length
  const PREFIX_LEN = PARENT_PREFIX.length
  const PARENT_KEY_LEN = PARENT_KEY.length
  const KEY_LEN = UUID_KEY.length

  // Stride-3 flat index of transcript messages: [lineStart, lineEnd, parentStart].
  // parentStart is the byte offset of the parent uuid's first char, or -1 for null.
  // Metadata lines (summary, mode, file-history-snapshot, etc.) go in metaRanges
  // unfiltered - they lack parentUuid and downstream needs all of them.
  const msgIdx: number[] = []
  const metaRanges: number[] = []
  const uuidToSlot = new Map<string, number>()
  let otherKeyOrderRowCount = 0

  // Track `last-prompt` rewind/clear checkpoints so pre-parse pruning never
  // discards `checkpointLeafUuid` and resurrects a rewound branch.
  let checkpointLeafUuid: string | undefined
  let checkpointCutUuid: string | undefined
  let checkpointCleared = false
  let checkpointByteOffset = -1

  let pos = 0
  const len = buf.length
  while (pos < len) {
    const nl = buf.indexOf(NEWLINE, pos)
    const lineEnd = nl === -1 ? len : nl + 1
    // Official 2.1.341 (#210, `resume_transcript_listed_rows_other_key_order`):
    // Support JSONL rows whose keys arrive in any order (not just `{"parentUuid":`
    // as the first key) so `walkChainBeforeParse` never breaks the parent chain
    // and drops earlier messages on `claude -p --resume`.
    let parentValPos = -1
    if (
      lineEnd - pos > PREFIX_LEN &&
      buf[pos] === OPEN_BRACE &&
      buf.compare(PARENT_PREFIX, 0, PREFIX_LEN, pos, pos + PREFIX_LEN) === 0
    ) {
      parentValPos = pos + PREFIX_LEN
    } else if (lineEnd - pos > PARENT_KEY_LEN + 2 && buf[pos] === OPEN_BRACE) {
      const pkIdx = buf.indexOf(PARENT_KEY, pos)
      if (pkIdx !== -1 && pkIdx + PARENT_KEY_LEN < lineEnd) {
        parentValPos = pkIdx + PARENT_KEY_LEN
        while (
          parentValPos < lineEnd &&
          (buf[parentValPos] === 0x20 || buf[parentValPos] === 0x09)
        ) {
          parentValPos++
        }
        otherKeyOrderRowCount++
      }
    }
    if (parentValPos >= 0) {
      // `"parentUuid":null,` or `"parentUuid":"<36 chars>",`
      const parentStart = buf[parentValPos] === QUOTE ? parentValPos + 1 : -1
      let firstAny = -1
      let suffix0 = -1
      let suffixN: number[] | undefined
      let from = pos
      for (;;) {
        const next = buf.indexOf(UUID_KEY, from)
        if (next < 0 || next >= lineEnd) break
        if (firstAny < 0) firstAny = next
        const after = next + KEY_LEN + UUID_LEN
        if (
          after + TS_SUFFIX_LEN <= lineEnd &&
          buf.compare(
            TS_SUFFIX,
            0,
            TS_SUFFIX_LEN,
            after,
            after + TS_SUFFIX_LEN,
          ) === 0
        ) {
          if (suffix0 < 0) suffix0 = next
          else (suffixN ??= [suffix0]).push(next)
        }
        from = next + KEY_LEN
      }
      const uk = suffixN
        ? pickDepthOneUuidCandidate(buf, pos, suffixN)
        : suffix0 >= 0
          ? suffix0
          : firstAny
      if (uk >= 0) {
        const uuidStart = uk + KEY_LEN
        // UUIDs are pure ASCII so latin1 avoids UTF-8 decode overhead.
        const uuid = buf.toString('latin1', uuidStart, uuidStart + UUID_LEN)
        uuidToSlot.set(uuid, msgIdx.length)
        msgIdx.push(pos, lineEnd, parentStart)
        const cbIdx = buf.indexOf(COMPACT_BOUNDARY_MARKER, pos)
        if (cbIdx !== -1 && cbIdx < lineEnd) {
          const sysIdx = buf.indexOf(SYSTEM_TYPE_MARKER, pos)
          if (sysIdx !== -1 && sysIdx < lineEnd) {
            try {
              const parsed = jsonParse(
                buf.toString('utf8', pos, nl === -1 ? len : nl),
              ) as { type?: unknown; subtype?: unknown }
              if (
                parsed?.type === 'system' &&
                parsed.subtype === 'compact_boundary'
              ) {
                checkpointLeafUuid = undefined
                checkpointCutUuid = undefined
                checkpointCleared = false
                checkpointByteOffset = -1
              }
            } catch {
              // ignore malformed line
            }
          }
        }
      } else {
        metaRanges.push(pos, lineEnd)
      }
    } else {
      metaRanges.push(pos, lineEnd)
      const cbIdx = buf.indexOf(COMPACT_BOUNDARY_MARKER, pos)
      if (cbIdx !== -1 && cbIdx < lineEnd) {
        const sysIdx = buf.indexOf(SYSTEM_TYPE_MARKER, pos)
        if (sysIdx !== -1 && sysIdx < lineEnd) {
          try {
            const parsed = jsonParse(
              buf.toString('utf8', pos, nl === -1 ? len : nl),
            ) as { type?: unknown; subtype?: unknown }
            if (
              parsed?.type === 'system' &&
              parsed.subtype === 'compact_boundary'
            ) {
              checkpointLeafUuid = undefined
              checkpointCutUuid = undefined
              checkpointCleared = false
              checkpointByteOffset = -1
            }
          } catch {
            // ignore malformed line
          }
        }
      }
      const lpIdx = buf.indexOf(LAST_PROMPT_TYPE, pos)
      if (lpIdx !== -1 && lpIdx < lineEnd) {
        const luIdx = buf.indexOf(LEAF_UUID_KEY, pos)
        if (luIdx !== -1 && luIdx < lineEnd) {
          try {
            const parsed = jsonParse(
              buf.toString('utf8', pos, nl === -1 ? len : nl),
            ) as {
              type?: unknown
              leafUuid?: unknown
              explicit?: unknown
              rewound?: unknown
              cutUuid?: unknown
            }
            if (parsed?.type === 'last-prompt') {
              if (typeof parsed.leafUuid === 'string' && parsed.leafUuid) {
                checkpointLeafUuid = parsed.leafUuid
                checkpointCutUuid =
                  parsed.rewound === true && typeof parsed.cutUuid === 'string'
                    ? parsed.cutUuid
                    : undefined
                checkpointCleared = false
                checkpointByteOffset = pos
              } else if (parsed.leafUuid === null && parsed.explicit === true) {
                checkpointLeafUuid = undefined
                checkpointCutUuid = undefined
                checkpointCleared = true
                checkpointByteOffset = pos
              }
            }
          } catch {
            // ignore malformed line
          }
        }
      }
    }
    pos = lineEnd
  }

  // Last non-sidechain entry (verified at JSON depth 1 so message content
  // quoting `"isSidechain":true` never misclassifies a main-chain row).
  let lastNonSidechainSlot = -1
  for (let i = msgIdx.length - 3; i >= 0; i -= 3) {
    if (
      !isTopLevelSidechainTrue(buf, msgIdx[i]!, msgIdx[i + 1]!, SIDECHAIN_TRUE)
    ) {
      lastNonSidechainSlot = i
      break
    }
  }

  if (otherKeyOrderRowCount > 0) {
    logForDebugging(
      `[sessionStorage] resume_transcript_listed_rows_other_key_order=${otherKeyOrderRowCount}`,
    )
  }

  const sawMsgAfterCheckpoint =
    checkpointByteOffset >= 0 &&
    lastNonSidechainSlot >= 0 &&
    msgIdx[lastNonSidechainSlot]! > checkpointByteOffset

  if (checkpointCleared && !sawMsgAfterCheckpoint) {
    return buf
  }

  const seedSlots: number[] = []
  if (checkpointLeafUuid !== undefined) {
    const cpSlot = uuidToSlot.get(checkpointLeafUuid)
    if (cpSlot === undefined) {
      // Checkpoint leaf wasn't indexed (e.g. non-standard key ordering);
      // bail out rather than risk dropping the checkpoint and reviving a dead branch.
      return buf
    }
    seedSlots.push(cpSlot)
    if (
      sawMsgAfterCheckpoint &&
      lastNonSidechainSlot >= 0 &&
      lastNonSidechainSlot !== cpSlot
    ) {
      seedSlots.push(lastNonSidechainSlot)
    }
    if (checkpointCutUuid !== undefined) {
      const cutSlot = uuidToSlot.get(checkpointCutUuid)
      if (cutSlot !== undefined && !seedSlots.includes(cutSlot)) {
        seedSlots.push(cutSlot)
      }
    }
  } else {
    if (lastNonSidechainSlot < 0) return buf
    seedSlots.push(lastNonSidechainSlot)
  }

  // Walk parentUuid to root from all active seed leaves. Collect kept-message
  // line starts and sum their byte lengths so we can decide whether the concat
  // is worth it.
  const seen = new Set<number>()
  const chain = new Set<number>()
  let chainBytes = 0
  for (const seedSlot of seedSlots) {
    let slot: number | undefined = seedSlot
    while (slot !== undefined) {
      if (seen.has(slot)) break
      seen.add(slot)
      chain.add(msgIdx[slot]!)
      chainBytes += msgIdx[slot + 1]! - msgIdx[slot]!
      const parentStart = msgIdx[slot + 2]!
      if (parentStart < 0) break
      const parent = buf.toString('latin1', parentStart, parentStart + UUID_LEN)
      slot = uuidToSlot.get(parent)
    }
  }

  // parseJSONL cost scales with bytes, not entry count. A session can have
  // thousands of dead entries by count but only single-digit-% of bytes if
  // the dead branches are short turns and the live chain holds the fat
  // assistant responses (measured: 107 MB session, 69% dead entries, 30%
  // dead bytes - index+concat overhead exceeded parse savings). Gate on
  // bytes: only stitch if we would drop at least half the buffer. Metadata
  // is tiny so len - chainBytes approximates dead bytes closely enough.
  // Near break-even the concat memcpy (copying chainBytes into a fresh
  // allocation) dominates, so a conservative 50% gate stays safely on the
  // winning side.
  if (len - chainBytes < len >> 1) return buf

  // Merge chain entries with metadata in original file order. Both msgIdx and
  // metaRanges are already sorted by offset; interleave them into subarray
  // views and concat once.
  const parts: Buffer[] = []
  let m = 0
  for (let i = 0; i < msgIdx.length; i += 3) {
    const start = msgIdx[i]!
    while (m < metaRanges.length && metaRanges[m]! < start) {
      parts.push(buf.subarray(metaRanges[m]!, metaRanges[m + 1]!))
      m += 2
    }
    if (chain.has(start)) {
      parts.push(buf.subarray(start, msgIdx[i + 1]!))
    }
  }
  while (m < metaRanges.length) {
    parts.push(buf.subarray(metaRanges[m]!, metaRanges[m + 1]!))
    m += 2
  }
  return Buffer.concat(parts)
}

/**
 * densable bridge-session last-wins: non-empty id sets maps; empty tombstone
 * deletes (user turned RC off — 2.1.224 #30).
 */
function applyBridgeSessionEntry(
  entry: {
    sessionId?: UUID
    bridgeSessionId?: string
    lastSequenceNum?: number
    declaredDialogKinds?: string[]
    sessionGroupingId?: string
    noHistoryBackfill?: boolean
    ownerAccountUuid?: string
    ownerOrganizationUuid?: string
  },
  bridgeSessionIds: Map<UUID, string>,
  bridgeLastSeqs: Map<UUID, number>,
  bridgeDialogKindsBySession: Map<UUID, string[]>,
  bridgeSessionGroupingIds: Map<UUID, string>,
  bridgeNoBackfill: Map<UUID, boolean>,
  bridgeOwnerAccountUuids: Map<UUID, string>,
  bridgeOwnerOrganizationUuids: Map<UUID, string>,
): void {
  if (!entry.sessionId) return
  const sid = entry.sessionId
  const id = entry.bridgeSessionId
  if (id) {
    bridgeSessionIds.set(sid, id)
    if (typeof entry.lastSequenceNum === 'number') {
      bridgeLastSeqs.set(sid, entry.lastSequenceNum)
    }
    if (entry.declaredDialogKinds?.length) {
      bridgeDialogKindsBySession.set(sid, entry.declaredDialogKinds)
    } else {
      bridgeDialogKindsBySession.delete(sid)
    }
    if (entry.sessionGroupingId) {
      bridgeSessionGroupingIds.set(sid, entry.sessionGroupingId)
    } else {
      bridgeSessionGroupingIds.delete(sid)
    }
    if (entry.noHistoryBackfill) {
      bridgeNoBackfill.set(sid, true)
    } else {
      bridgeNoBackfill.delete(sid)
    }
    // densable FKt: invalid uuid on either owner field drops both maps.
    const ownerAccountUuid = entry.ownerAccountUuid
    const ownerOrganizationUuid = entry.ownerOrganizationUuid
    const ownerInvalid =
      (ownerAccountUuid !== undefined &&
        validateUuid(ownerAccountUuid) === null) ||
      (ownerOrganizationUuid !== undefined &&
        validateUuid(ownerOrganizationUuid) === null)
    if (!ownerInvalid && ownerAccountUuid) {
      bridgeOwnerAccountUuids.set(sid, ownerAccountUuid)
    } else {
      bridgeOwnerAccountUuids.delete(sid)
    }
    if (!ownerInvalid && ownerOrganizationUuid) {
      bridgeOwnerOrganizationUuids.set(sid, ownerOrganizationUuid)
    } else {
      bridgeOwnerOrganizationUuids.delete(sid)
    }
  } else {
    // Empty-string tombstone (clearBridgeSession) — drop pointer
    bridgeSessionIds.delete(sid)
    bridgeLastSeqs.delete(sid)
    bridgeDialogKindsBySession.delete(sid)
    bridgeSessionGroupingIds.delete(sid)
    bridgeNoBackfill.delete(sid)
    bridgeOwnerAccountUuids.delete(sid)
    bridgeOwnerOrganizationUuids.delete(sid)
  }
}

/**
 * Official 2.1.326 #31: detect memory-pressure / allocation failures thrown
 * when attempting to read or stringify an entire transcript in one buffer.
 */
export function isLowMemoryReadError(err: unknown): boolean {
  if (err instanceof RangeError) return true
  if (err && typeof err === 'object') {
    const code = (err as { code?: unknown }).code
    if (
      code === 'ENOMEM' ||
      code === 'EFBIG' ||
      code === 'ERR_STRING_TOO_LONG' ||
      code === 'ERR_OUT_OF_MEMORY' ||
      code === 'ERR_FILE_TOO_LARGE'
    ) {
      return true
    }
    const msg = (err as { message?: unknown }).message
    if (
      typeof msg === 'string' &&
      /out of memory|allocation failed|cannot create a string longer|string length|enomem/i.test(
        msg,
      )
    ) {
      return true
    }
  }
  return false
}

/**
 * Official 2.1.326 #31: streaming low-memory transcript reader. Reads fixed
 * small chunks from disk and parses line-by-line (skipping `attribution-snapshot`
 * rows and oversized corrupt lines) so resumed sessions retain earlier
 * conversation history even when Claude Code runs low on memory.
 */
export async function streamTranscriptFileLowMemory(
  filePath: string,
  onEntries: (entries: Entry[]) => void,
  opts?: { chunkBytes?: number; maxLineBytes?: number },
): Promise<{ linesParsed: number; linesSkipped: number }> {
  if (isDisklessActive()) {
    return { linesParsed: 0, linesSkipped: 0 }
  }
  const chunkBytes = Math.max(4096, opts?.chunkBytes ?? LOW_MEMORY_CHUNK_BYTES)
  const maxLineBytes = opts?.maxLineBytes ?? LOW_MEMORY_MAX_LINE_BYTES
  const chunkBuf = Buffer.allocUnsafe(chunkBytes)
  const fh = await fsOpen(filePath, 'r')
  let carry = ''
  let droppingOversizedLine = false
  let linesParsed = 0
  let linesSkipped = 0

  const flushLine = (rawLine: string): void => {
    const trimmed = rawLine.trim()
    if (!trimmed) return
    // Fast skip only for top-level attribution-snapshot lines (never match
    // substrings quoted inside user/assistant message bodies).
    if (trimmed.startsWith('{"type":"attribution-snapshot"')) return
    try {
      const parsed = jsonParse(trimmed) as Entry
      if (parsed && typeof parsed === 'object') {
        if ((parsed as { type?: unknown }).type === 'attribution-snapshot') {
          return
        }
        onEntries([parsed])
        linesParsed++
      }
    } catch {
      linesSkipped++
    }
  }

  const decoder = new StringDecoder('utf8')

  const processDecodedChunk = (sliceText: string): void => {
    let start = 0
    for (;;) {
      const nl = sliceText.indexOf('\n', start)
      if (nl === -1) {
        const tail = sliceText.slice(start)
        if (!droppingOversizedLine) {
          if (carry.length + tail.length > maxLineBytes) {
            carry = ''
            droppingOversizedLine = true
            linesSkipped++
          } else {
            carry += tail
          }
        }
        break
      }
      const piece = sliceText.slice(start, nl)
      start = nl + 1
      if (droppingOversizedLine) {
        droppingOversizedLine = false
        carry = ''
        continue
      }
      const fullLine = carry ? carry + piece : piece
      carry = ''
      flushLine(fullLine)
    }
  }

  try {
    let offset = 0
    for (;;) {
      const { bytesRead } = await fh.read(chunkBuf, 0, chunkBytes, offset)
      if (bytesRead === 0) break
      offset += bytesRead
      processDecodedChunk(decoder.write(chunkBuf.subarray(0, bytesRead)))
    }
    const trailing = decoder.end()
    if (trailing) {
      processDecodedChunk(trailing)
    }
    if (!droppingOversizedLine && carry) {
      flushLine(carry)
    }
  } finally {
    await fh.close()
  }
  return { linesParsed, linesSkipped }
}

/**
 * Loads and parses a JSONL transcript file.
 * Returns the messages, summaries, custom titles, tags, file history snapshots, and attribution snapshots.
 */
export async function loadTranscriptFile(
  filePath: string,
  opts?: {
    keepAllLeaves?: boolean
    lowMemoryMode?: boolean
    /** Official 2.1.328 (#479): internal flag preventing >1 retry when transcript read ends early. */
    afterEarlyEnd?: boolean
    /** Official 2.1.328 (`vsn`): force slimming duplicated toolUseResult payloads during hydration. */
    slimToolUseResults?: boolean
  },
): Promise<{
  messages: Map<UUID, TranscriptMessage>
  summaries: Map<UUID, string>
  customTitles: Map<UUID, string>
  /** AI-generated tab titles (`ai-title` entries). Distinct from customTitles. */
  aiTitles: Map<UUID, string>
  tags: Map<UUID, string>
  agentNames: Map<UUID, string>
  agentColors: Map<UUID, string>
  agentSettings: Map<UUID, string>
  prNumbers: Map<UUID, number>
  prUrls: Map<UUID, string>
  prRepositories: Map<UUID, string>
  modes: Map<UUID, string>
  /** Official 2.1.328 (`chunk@294254613.js @491708`): last-wins `type:"permission-mode"` per sessionId. */
  permissionModes: Map<UUID, PermissionMode>
  /** Persisted `type:"session-model"` user model selection per sessionId. */
  sessionModels: Map<UUID, string>
  replModes: Map<UUID, boolean>
  worktreeStates: Map<UUID, PersistedWorktreeSession | null>
  /** densable currentSessionDevModsFolder last-wins. */
  devModsFolders: Map<UUID, string>
  goals: Map<UUID, GoalState>
  fileHistorySnapshots: Map<UUID, FileHistorySnapshotMessage>
  attributionSnapshots: Map<UUID, AttributionSnapshotMessage>
  contentReplacements: Map<UUID, ContentReplacementRecord[]>
  agentContentReplacements: Map<AgentId, ContentReplacementRecord[]>
  contextCollapseCommits: ContextCollapseCommitEntry[]
  contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined
  leafUuids: Set<UUID>
  /**
   * densable 2.1.214 — sessionIds that have an `ended-by-model` marker
   * (unless hard-disable stub eKn() is true — always false in 214).
   */
  endedByModelSessions: Set<UUID>
  /** densable 2.1.223 #8 — last relocatedCwd per sessionId (mid-session /cd). */
  relocatedCwds: Map<UUID, string>
  /**
   * densable bridgeSessionIds — last-wins non-empty bridge-session pointer.
   * Empty-string tombstone deletes the map entry (user-off, 2.1.224 #30).
   */
  bridgeSessionIds: Map<UUID, string>
  bridgeLastSeqs: Map<UUID, number>
  bridgeDialogKindsBySession: Map<UUID, string[]>
  bridgeSessionGroupingIds: Map<UUID, string>
  bridgeNoBackfill: Map<UUID, boolean>
  bridgeOwnerAccountUuids: Map<UUID, string>
  bridgeOwnerOrganizationUuids: Map<UUID, string>
  /** Official 2.1.339 (#2/#3) & 2.1.341 (#251): last-wins `type:"session-owner"` per sessionId. */
  sessionOwners: Map<UUID, LoadedSessionOwner>
  historySuppressed: Set<UUID>
  /** densable costStates — last-wins `type:"cost-state"` per sessionId. */
  costStates: Map<UUID, CostStateEntry>
  /** Official 2.1.333 (#165): last-wins `type:"plugin-transcript-state"` per sessionId. */
  pluginTranscriptStates: Map<UUID, TranscriptPersistedStateEntry[]>
  latestPluginTranscriptState: TranscriptPersistedStateEntry[] | undefined
  /** Official 2.1.328 (#370/#479): true when transcript read ended short or damaged. */
  readTruncated?: boolean
  /** Official 2.1.335 (#42): active rewind cut metadata for cloud restart/retry pruning. */
  rewindCut?: ReturnType<CheckpointReachTracker['rewindCutOfLoad']>
  /** Official 2.1.336 (#192): true when >5 MB pre-fold pruning ran during load. */
  prunedBeforeFold?: boolean
}> {
  const messages = new Map<UUID, TranscriptMessage>()
  const summaries = new Map<UUID, string>()
  const customTitles = new Map<UUID, string>()
  const aiTitles = new Map<UUID, string>()
  const tags = new Map<UUID, string>()
  const agentNames = new Map<UUID, string>()
  const agentColors = new Map<UUID, string>()
  const agentSettings = new Map<UUID, string>()
  const prNumbers = new Map<UUID, number>()
  const prUrls = new Map<UUID, string>()
  const prRepositories = new Map<UUID, string>()
  const modes = new Map<UUID, string>()
  const permissionModes = new Map<UUID, PermissionMode>()
  const sessionModels = new Map<UUID, string>()
  const replModes = new Map<UUID, boolean>()
  const worktreeStates = new Map<UUID, PersistedWorktreeSession | null>()
  const devModsFolders = new Map<UUID, string>()
  const goals = new Map<UUID, GoalState>()
  const bridgeSessionIds = new Map<UUID, string>()
  const bridgeLastSeqs = new Map<UUID, number>()
  const bridgeDialogKindsBySession = new Map<UUID, string[]>()
  const bridgeSessionGroupingIds = new Map<UUID, string>()
  const bridgeNoBackfill = new Map<UUID, boolean>()
  const bridgeOwnerAccountUuids = new Map<UUID, string>()
  const bridgeOwnerOrganizationUuids = new Map<UUID, string>()
  const sessionOwners = new Map<UUID, LoadedSessionOwner>()
  const historySuppressed = new Set<UUID>()
  const costStates = new Map<UUID, CostStateEntry>()
  const pluginTranscriptStates = new Map<
    UUID,
    TranscriptPersistedStateEntry[]
  >()
  let latestPluginTranscriptState: TranscriptPersistedStateEntry[] | undefined
  const fileHistorySnapshots = new Map<UUID, FileHistorySnapshotMessage>()
  const attributionSnapshots = new Map<UUID, AttributionSnapshotMessage>()
  const contentReplacements = new Map<UUID, ContentReplacementRecord[]>()
  const agentContentReplacements = new Map<
    AgentId,
    ContentReplacementRecord[]
  >()
  // densable: sessions with ended-by-model marker (i.add when !eKn())
  const endedByModelSessions = new Set<UUID>()
  /** densable 2.1.223 #8 — last relocatedCwd per sessionId (mid-session /cd). */
  const relocatedCwds = new Map<UUID, string>()
  // Array, not Map — commit order matters (nested collapses).
  const contextCollapseCommits: ContextCollapseCommitEntry[] = []
  // Last-wins — later entries supersede.
  let contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined

  // Official #437 + 2.1.328 (#390/#391/#392/#586): track last-prompt
  // rewind/checkpoint state via CheckpointReachTracker so removed turns do not
  // come back, rewind + /clear stays cleared, and new prompts after Stop/rewind
  // are preserved.
  const checkpoint = new CheckpointReachTracker()
  let lastNonSidechainUuid: UUID | undefined
  let readEndedEarly = false
  let prunedBeforeFold = false
  let expectedFileSize: number | undefined
  const droppedParentMap = new Map<UUID, UUID | null>()

  function isTypedUserPromptRow(msg: TranscriptMessage | undefined): boolean {
    if (!msg || msg.type !== 'user') return false
    const rec = msg as unknown as {
      promptSource?: string
      isMeta?: boolean
    }
    return (
      rec.promptSource !== undefined &&
      rec.promptSource !== 'system' &&
      rec.isMeta !== true
    )
  }

  function findPromptRoot(
    startUuid: UUID,
    cutUuid: UUID | undefined,
  ): UUID | undefined {
    const seen = new Set<UUID>()
    let cur = messages.get(startUuid)
    while (cur && cur.uuid !== cutUuid && !seen.has(cur.uuid)) {
      const rec = cur as unknown as { promptSource?: string }
      if (
        (cur.type === 'user' && rec.promptSource !== undefined) ||
        (cur.type === 'user' && cur.isMeta !== true) ||
        !cur.parentUuid
      ) {
        return cur.uuid
      }
      seen.add(cur.uuid)
      cur = messages.get(cur.parentUuid)
    }
    return undefined
  }

  function hasNewPromptPastRewind(
    rows: Map<UUID, UUID | null> | undefined,
    lastRowUuid: UUID,
    cpUuid: UUID,
    cutUuid: UUID | undefined,
  ): boolean {
    if (!rows) return false
    let sawPrompt = false
    let cur: UUID | null | undefined = lastRowUuid
    for (let i = 0; cur && rows.has(cur) && i < rows.size; i++) {
      const msg = messages.get(cur)
      if (
        !msg ||
        cur === cutUuid ||
        (msg.parentUuid ?? null) !== rows.get(cur)
      ) {
        return false
      }
      if (
        isTypedUserPromptRow(msg) ||
        (msg.type === 'user' && msg.isMeta !== true)
      ) {
        sawPrompt = true
      }
      cur = msg.parentUuid
    }
    if (!sawPrompt || !cur || rows.has(cur)) return false
    const root = findPromptRoot(cur, cutUuid)
    return root !== undefined && root === findPromptRoot(cpUuid, cutUuid)
  }

  if (isDisklessActive()) {
    return {
      messages,
      summaries,
      customTitles,
      aiTitles,
      tags,
      agentNames,
      agentColors,
      agentSettings,
      prNumbers,
      prUrls,
      prRepositories,
      modes,
      permissionModes,
      sessionModels,
      worktreeStates,
      replModes,
      devModsFolders,
      goals,
      fileHistorySnapshots,
      attributionSnapshots,
      contentReplacements,
      agentContentReplacements,
      contextCollapseCommits,
      contextCollapseSnapshot,
      leafUuids: new Set<UUID>(),
      endedByModelSessions,
      relocatedCwds,
      bridgeSessionIds,
      bridgeLastSeqs,
      bridgeDialogKindsBySession,
      bridgeSessionGroupingIds,
      bridgeNoBackfill,
      bridgeOwnerAccountUuids,
      bridgeOwnerOrganizationUuids,
      sessionOwners,
      historySuppressed,
      costStates,
      pluginTranscriptStates,
      latestPluginTranscriptState,
      readTruncated: false,
    }
  }

  try {
    // For large transcripts, avoid materializing megabytes of stale content.
    // Single forward chunked read: attribution-snapshot lines are skipped at
    // the fd level (never buffered), compact boundaries truncate the
    // accumulator in-stream. Peak allocation is the OUTPUT size, not the
    // file size — a 151 MB session that is 84% stale attr-snaps allocates
    // ~32 MB instead of 159+64 MB. This matters because mimalloc does not
    // return those pages to the OS even after JS-level GC frees the backing
    // buffers (measured: arrayBuffers=0 after Bun.gc(true) but RSS stuck at
    // ~316 MB on the old scan+strip path vs ~155 MB here).
    //
    // Pre-boundary metadata (agent-setting, mode, pr-link, etc.) is recovered
    // via a cheap byte-level forward scan of [0, boundary).
    let buf: Buffer | null = null
    let metadataLines: string[] | null = null
    let hasPreservedSegment = false
    let tailTorn: boolean | undefined
    let useStreamingLowMemory = opts?.lowMemoryMode === true
    // Official DISABLE_PRECOMPACT_SKIP densable + 2.1.336 (#207/#379).
    const precompactSkipDisabled =
      isPrecompactSkipDisabled() || !shouldSkipPreCompactRowsOnResume()
    if (!useStreamingLowMemory) {
      try {
        if (!precompactSkipDisabled) {
          const { size } = await stat(filePath)
          expectedFileSize = size
          if (size > SKIP_PRECOMPACT_THRESHOLD) {
            const fastHead = !opts?.keepAllLeaves
              ? await tryLoadResumeHeadRows(filePath, size).catch(() => null)
              : null
            if (fastHead) {
              buf = fastHead.postBoundaryBuf
              hasPreservedSegment = fastHead.hasPreservedSegment
              tailTorn = !(await fileEndsWithNewline(filePath, size))
              const preLines: string[] = []
              fastHead.preservedRows.scan((rowBuf, start, length) => {
                preLines.push(rowBuf.toString('utf8', start, start + length))
              })
              metadataLines = preLines
            } else {
              const scan = await readTranscriptForLoad(filePath, size)
              buf = scan.postBoundaryBuf
              hasPreservedSegment = scan.hasPreservedSegment
              tailTorn = !(await fileEndsWithNewline(filePath, size))
              if (scan.boundaryStartOffset > 0) {
                const preScan = await scanPreBoundaryMetadata(
                  filePath,
                  scan.boundaryStartOffset,
                )
                metadataLines = preScan.metadataLines
                // Official 2.1.328 (`Pde`, `chunk@294254613.js @420598, @714199`):
                // persist `resume-head.jsonl` so subsequent loads skip pre-compact bytes.
                // Pass pre-collected metadata row spans to avoid a 3rd full-file scan.
                const headPath = getResumeHeadPath(
                  filePath,
                  dirname(dirname(filePath)),
                )
                if (headPath) {
                  void planResumeHeadForTranscript(
                    filePath,
                    size,
                    scan.boundaryStartOffset,
                    {
                      precomputedRows: {
                        rowOffsets: preScan.rowOffsets,
                        rowLengths: preScan.rowLengths,
                      },
                    },
                  )
                    .then(planned => {
                      if (planned) {
                        scheduleWriteResumeHead(headPath, planned)
                      }
                    })
                    .catch(() => {})
                }
              }
            }
          }
        }
        if (buf === null) {
          if (expectedFileSize === undefined) {
            try {
              expectedFileSize = (await stat(filePath)).size
            } catch {
              // ignore stat error before readFile
            }
          }
          buf = await readFile(filePath)
          if (
            expectedFileSize !== undefined &&
            expectedFileSize > 0 &&
            buf.length < expectedFileSize
          ) {
            readEndedEarly = true
          }
          tailTorn = buf.length > 0 && buf[buf.length - 1] !== 0x0a
        }
      } catch (readErr) {
        if (isLowMemoryReadError(readErr)) {
          logForDebugging(
            `loadTranscriptFile: low memory reading ${filePath}, falling back to chunked streaming reader`,
            { level: 'warn' },
          )
          buf = null
          useStreamingLowMemory = true
        } else {
          throw readErr
        }
      }
    }
    if (
      buf !== null &&
      tailTorn &&
      !opts?.keepAllLeaves &&
      (filePath === getActiveProjectSessionFile() ||
        filePath === getTranscriptPath())
    ) {
      markTornTailForNextAppend(filePath)
    }
    if (
      buf !== null &&
      !opts?.keepAllLeaves &&
      !hasPreservedSegment &&
      !precompactSkipDisabled &&
      buf.length > SKIP_PRECOMPACT_THRESHOLD
    ) {
      try {
        buf = walkChainBeforeParse(buf)
        prunedBeforeFold = true
      } catch (walkErr) {
        if (isLowMemoryReadError(walkErr)) {
          logForDebugging(
            `loadTranscriptFile: low memory in walkChainBeforeParse for ${filePath}, keeping full buffer for chunked parse`,
            { level: 'warn' },
          )
        } else {
          throw walkErr
        }
      }
    }

    // First pass: process metadata-only lines collected during the boundary scan.
    // These populate the session-scoped maps (agentSettings, modes, prNumbers,
    // etc.) for entries written before the compact boundary. Any overlap with
    // the post-boundary buffer is harmless — later values overwrite earlier ones.
    if (metadataLines && metadataLines.length > 0) {
      const metaEntries = parseJSONL<Entry>(
        Buffer.from(metadataLines.join('\n')),
      )
      for (const entry of metaEntries) {
        if (entry.type === 'summary' && entry.leafUuid) {
          summaries.set(entry.leafUuid, entry.summary)
        } else if (entry.type === 'custom-title' && entry.sessionId) {
          // Official 2.1.336 (#191): guard non-string customTitle in corrupted session files.
          if (typeof entry.customTitle === 'string') {
            customTitles.set(entry.sessionId, entry.customTitle)
          }
        } else if (entry.type === 'ai-title' && entry.sessionId) {
          if (typeof entry.aiTitle === 'string') {
            aiTitles.set(entry.sessionId, entry.aiTitle)
          }
        } else if (entry.type === 'ended-by-model' && entry.sessionId) {
          // densable: eKn() always false → always record marker
          endedByModelSessions.add(entry.sessionId)
        } else if (entry.type === 'tag' && entry.sessionId) {
          tags.set(entry.sessionId, entry.tag)
        } else if (entry.type === 'agent-name' && entry.sessionId) {
          agentNames.set(entry.sessionId, entry.agentName)
        } else if (entry.type === 'agent-color' && entry.sessionId) {
          agentColors.set(entry.sessionId, entry.agentColor)
        } else if (entry.type === 'agent-setting' && entry.sessionId) {
          agentSettings.set(entry.sessionId, entry.agentSetting)
        } else if (entry.type === 'mode' && entry.sessionId) {
          modes.set(entry.sessionId, entry.mode)
        } else if (entry.type === 'permission-mode' && entry.sessionId) {
          permissionModes.set(entry.sessionId, entry.permissionMode)
        } else if (entry.type === 'session-model' && entry.sessionId) {
          sessionModels.set(entry.sessionId, entry.model)
        } else if (
          (entry as { type?: string }).type === 'repl-mode' &&
          'sessionId' in entry &&
          typeof (entry as unknown as { sessionId?: unknown }).sessionId ===
            'string' &&
          typeof (entry as unknown as { replMode?: unknown }).replMode ===
            'boolean'
        ) {
          replModes.set(
            (entry as unknown as { sessionId: UUID }).sessionId,
            (entry as unknown as { replMode: boolean }).replMode,
          )
        } else if (entry.type === 'worktree-state' && entry.sessionId) {
          worktreeStates.set(entry.sessionId, entry.worktreeSession)
        } else if (entry.type === 'dev-mods' && entry.sessionId) {
          if (
            typeof entry.folder === 'string' &&
            leftoverDevModsFolderMatches(entry.folder, entry.sessionId)
          ) {
            devModsFolders.set(entry.sessionId, entry.folder)
          } else {
            logForDebugging(
              'dev mods: dropped a dev-mods entry naming a folder not its own',
            )
          }
        } else if (entry.type === 'goal' && entry.sessionId) {
          goals.set(entry.sessionId, entry.state)
        } else if (entry.type === 'goal-cleared' && entry.sessionId) {
          goals.delete(entry.sessionId)
        } else if (entry.type === 'pr-link' && entry.sessionId) {
          prNumbers.set(entry.sessionId, entry.prNumber)
          prUrls.set(entry.sessionId, entry.prUrl)
          prRepositories.set(entry.sessionId, entry.prRepository)
        } else if (
          entry.type === 'relocated' &&
          entry.sessionId &&
          entry.relocatedCwd
        ) {
          relocatedCwds.set(entry.sessionId as UUID, entry.relocatedCwd)
        } else if (entry.type === 'bridge-session') {
          applyBridgeSessionEntry(
            entry,
            bridgeSessionIds,
            bridgeLastSeqs,
            bridgeDialogKindsBySession,
            bridgeSessionGroupingIds,
            bridgeNoBackfill,
            bridgeOwnerAccountUuids,
            bridgeOwnerOrganizationUuids,
          )
        } else if (entry.type === 'history-suppression' && entry.sessionId) {
          historySuppressed.add(entry.sessionId)
        } else if (entry.type === 'cost-state' && entry.sessionId) {
          costStates.set(entry.sessionId as UUID, entry)
        } else if ((entry as { type?: string }).type === 'session-owner') {
          const ownerEntry = entry as unknown as {
            type: 'session-owner'
            sessionId?: UUID
            sessionOwner?: unknown
          }
          const parsedOwner = parseSessionOwnerRecord(ownerEntry.sessionOwner)
          if (parsedOwner && ownerEntry.sessionId) {
            sessionOwners.set(ownerEntry.sessionId, parsedOwner)
          }
        } else if (
          (entry as { type?: string }).type === 'plugin-transcript-state'
        ) {
          const stateEntry = entry as unknown as {
            type: 'plugin-transcript-state'
            sessionId?: UUID
            entries?: readonly TranscriptPersistedStateEntry[]
          }
          if (Array.isArray(stateEntry.entries)) {
            const copied = stateEntry.entries.map(item => ({ ...item }))
            latestPluginTranscriptState = copied
            if (stateEntry.sessionId) {
              pluginTranscriptStates.set(stateEntry.sessionId, copied)
            }
          }
        } else if (entry.type === 'content-replacement') {
          if (entry.agentId) {
            const existing = agentContentReplacements.get(entry.agentId) ?? []
            agentContentReplacements.set(entry.agentId, existing)
            existing.push(...entry.replacements)
          } else {
            const existing = contentReplacements.get(entry.sessionId) ?? []
            contentReplacements.set(entry.sessionId, existing)
            existing.push(...entry.replacements)
          }
        }
      }
    }

    const progressBridge = new Map<UUID, UUID | null>()
    const hydrateToolUseWindow =
      opts?.slimToolUseResults === true ||
      getHostSessionStorageState().toolResultCopiesOnDiskState === 'slim'
        ? new ToolUseNameWindow()
        : undefined

    const processEntries = (entries: Entry[]): void => {
      for (const entry of entries) {
        // Legacy progress check runs before the Entry-typed else-if chain —
        // progress is not in the Entry union, so checking it after TypeScript
        // has narrowed `entry` intersects to `never`.
        if (isLegacyProgressEntry(entry)) {
          // Chain-resolve through consecutive progress entries so a later
          // message pointing at the tail of a progress run bridges to the
          // nearest non-progress ancestor in one lookup.
          const parent = entry.parentUuid
          progressBridge.set(
            entry.uuid,
            parent && progressBridge.has(parent)
              ? (progressBridge.get(parent) ?? null)
              : parent,
          )
          continue
        }
        let admittedTranscriptEntry: TranscriptMessage | undefined
        if (isTranscriptMessage(entry)) {
          if (entry.type === 'user' || entry.type === 'assistant') {
            const repair = repairTranscriptMessageContent(
              entry.type,
              entry.message,
            )
            if (repair === 'keep') {
              admittedTranscriptEntry = entry
            } else if (repair !== 'drop') {
              admittedTranscriptEntry = {
                ...entry,
                message: {
                  ...(entry.message as unknown as Record<string, unknown>),
                  content: repair.content,
                },
              } as TranscriptMessage
            }
          } else {
            admittedTranscriptEntry = entry
          }
        }
        if (admittedTranscriptEntry) {
          if (
            admittedTranscriptEntry.parentUuid &&
            progressBridge.has(admittedTranscriptEntry.parentUuid)
          ) {
            admittedTranscriptEntry = {
              ...admittedTranscriptEntry,
              parentUuid:
                progressBridge.get(admittedTranscriptEntry.parentUuid) ?? null,
            }
          }
          const isNewMessage = !messages.has(admittedTranscriptEntry.uuid)
          // Official 2.1.328 (#390): when a headless/remote message is resent
          // with the same UUID after a process kill, do NOT clobber its
          // already-recorded parentUuid chain link with null or a disconnected
          // parent.
          const existing = isNewMessage
            ? undefined
            : messages.get(admittedTranscriptEntry.uuid)
          const mergedEntryRaw =
            existing &&
            existing.parentUuid &&
            !admittedTranscriptEntry.parentUuid
              ? { ...admittedTranscriptEntry, parentUuid: existing.parentUuid }
              : admittedTranscriptEntry
          const mergedEntry = hydrateToolUseWindow
            ? slimToolUseResultForResume(mergedEntryRaw, hydrateToolUseWindow)
            : mergedEntryRaw
          messages.set(mergedEntry.uuid, mergedEntry)
          checkpoint.onMessage(mergedEntry, isNewMessage)
          if (!mergedEntry.isSidechain) {
            lastNonSidechainUuid = mergedEntry.uuid
          }
          // Compact boundary: prior marble-origami-commit entries reference
          // messages that won't be in the post-boundary chain. The >5MB
          // backward-scan path discards them naturally by never reading the
          // pre-boundary bytes; the <5MB path reads everything, so discard
          // here. Without this, getStats().collapsedSpans in /context
          // overcounts (projectView silently skips the stale commits but
          // they're still in the log).
          if (isCompactBoundaryMessage(mergedEntry)) {
            contextCollapseCommits.length = 0
            contextCollapseSnapshot = undefined
            checkpoint.onCompactBoundary()
            const meta = mergedEntry.compactMetadata as
              | { preservedSegment?: unknown; preservedMessages?: unknown }
              | undefined
            if (!meta?.preservedSegment && !meta?.preservedMessages) {
              // Official 2.1.352 (#289): obsolete pre-compaction tool-call
              // replacement records are unreachable past a non-preserved
              // compact_boundary; discard them so resume stays fast and lean.
              if (mergedEntry.agentId) {
                agentContentReplacements.delete(asAgentId(mergedEntry.agentId))
              } else if (mergedEntry.sessionId) {
                contentReplacements.delete(mergedEntry.sessionId as UUID)
              }
            }
            // In streaming low-memory mode, evict pre-boundary messages on
            // non-preserved boundaries so `messages` stays bounded to the
            // active post-compaction working set instead of accumulating the
            // entire multi-GB history in RAM.
            if (useStreamingLowMemory && !opts?.keepAllLeaves) {
              if (!meta?.preservedSegment && !meta?.preservedMessages) {
                messages.clear()
                messages.set(mergedEntry.uuid, mergedEntry)
                droppedParentMap.clear()
                progressBridge.clear()
              }
            }
          }
        } else if (entry.type === 'last-prompt') {
          const lp = entry as LastPromptMessage & { cutUuid?: UUID }
          checkpoint.onLastPrompt({
            leafUuid: lp.leafUuid as UUID | null | undefined,
            explicit: lp.explicit,
            rewound: lp.rewound,
            cutUuid: lp.cutUuid,
          })
        } else if (
          'uuid' in entry &&
          typeof (entry as unknown as { uuid?: unknown }).uuid === 'string' &&
          'parentUuid' in entry &&
          ['user', 'assistant', 'system', 'attachment', 'progress'].includes(
            (entry as unknown as { type?: string }).type ?? '',
          )
        ) {
          // Official 2.1.328 (#391) `vrn`: remember dropped/non-transcript row
          // parent pointers (only when uuid is not already admitted) so
          // surviving children re-link cleanly.
          const droppedRec = entry as unknown as {
            uuid: UUID
            parentUuid?: UUID | null
          }
          if (!messages.has(droppedRec.uuid)) {
            const rawParent = droppedRec.parentUuid ?? null
            const bridgedParent =
              rawParent && progressBridge.has(rawParent)
                ? (progressBridge.get(rawParent) ?? null)
                : rawParent
            droppedParentMap.set(droppedRec.uuid, bridgedParent)
          }
        } else if (entry.type === 'summary' && entry.leafUuid) {
          summaries.set(entry.leafUuid, entry.summary)
        } else if (entry.type === 'custom-title' && entry.sessionId) {
          // Official 2.1.336 (#191): guard non-string customTitle in corrupted session files.
          if (typeof entry.customTitle === 'string') {
            customTitles.set(entry.sessionId, entry.customTitle)
          }
        } else if (entry.type === 'ai-title' && entry.sessionId) {
          if (typeof entry.aiTitle === 'string') {
            aiTitles.set(entry.sessionId, entry.aiTitle)
          }
        } else if (entry.type === 'ended-by-model' && entry.sessionId) {
          // densable: if (X.type==="ended-by-model"&&X.sessionId&&!eKn()) i.add
          endedByModelSessions.add(entry.sessionId)
        } else if (entry.type === 'tag' && entry.sessionId) {
          tags.set(entry.sessionId, entry.tag)
        } else if (entry.type === 'agent-name' && entry.sessionId) {
          agentNames.set(entry.sessionId, entry.agentName)
        } else if (entry.type === 'agent-color' && entry.sessionId) {
          agentColors.set(entry.sessionId, entry.agentColor)
        } else if (entry.type === 'agent-setting' && entry.sessionId) {
          agentSettings.set(entry.sessionId, entry.agentSetting)
        } else if (entry.type === 'mode' && entry.sessionId) {
          modes.set(entry.sessionId, entry.mode)
        } else if (entry.type === 'permission-mode' && entry.sessionId) {
          permissionModes.set(entry.sessionId, entry.permissionMode)
        } else if (entry.type === 'session-model' && entry.sessionId) {
          sessionModels.set(entry.sessionId, entry.model)
        } else if (
          (entry as { type?: string }).type === 'repl-mode' &&
          'sessionId' in entry &&
          typeof (entry as unknown as { sessionId?: unknown }).sessionId ===
            'string' &&
          typeof (entry as unknown as { replMode?: unknown }).replMode ===
            'boolean'
        ) {
          replModes.set(
            (entry as unknown as { sessionId: UUID }).sessionId,
            (entry as unknown as { replMode: boolean }).replMode,
          )
        } else if (entry.type === 'worktree-state' && entry.sessionId) {
          worktreeStates.set(entry.sessionId, entry.worktreeSession)
        } else if (entry.type === 'dev-mods' && entry.sessionId) {
          if (
            typeof entry.folder === 'string' &&
            leftoverDevModsFolderMatches(entry.folder, entry.sessionId)
          ) {
            devModsFolders.set(entry.sessionId, entry.folder)
          } else {
            logForDebugging(
              'dev mods: dropped a dev-mods entry naming a folder not its own',
            )
          }
        } else if (entry.type === 'goal' && entry.sessionId) {
          goals.set(entry.sessionId, entry.state)
        } else if (entry.type === 'goal-cleared' && entry.sessionId) {
          goals.delete(entry.sessionId)
        } else if (entry.type === 'pr-link' && entry.sessionId) {
          prNumbers.set(entry.sessionId, entry.prNumber)
          prUrls.set(entry.sessionId, entry.prUrl)
          prRepositories.set(entry.sessionId, entry.prRepository)
        } else if (entry.type === 'file-history-snapshot') {
          fileHistorySnapshots.set(entry.messageId, entry)
        } else if (entry.type === 'attribution-snapshot') {
          attributionSnapshots.set(entry.messageId, entry)
        } else if (entry.type === 'content-replacement') {
          // Subagent decisions key by agentId (sidechain resume); main-thread
          // decisions key by sessionId (/resume).
          // Official 2.1.352 (#289): deduplicate by toolUseId (last-wins) so
          // legacy transcripts with repeated compaction tool-call dumps load
          // without unbounded duplicate growth.
          const mergeDeduped = (
            target: ContentReplacementRecord[],
            incoming: readonly ContentReplacementRecord[],
          ): void => {
            const byId = new Map<string, number>()
            for (let i = 0; i < target.length; i++) {
              const id = target[i]?.toolUseId
              if (id) byId.set(id, i)
            }
            for (const rec of incoming) {
              if (!rec || typeof rec.toolUseId !== 'string') continue
              const existingIdx = byId.get(rec.toolUseId)
              if (existingIdx !== undefined) {
                target[existingIdx] = rec
              } else {
                byId.set(rec.toolUseId, target.length)
                target.push(rec)
              }
            }
          }
          if (entry.agentId) {
            const existing = agentContentReplacements.get(entry.agentId) ?? []
            agentContentReplacements.set(entry.agentId, existing)
            mergeDeduped(existing, entry.replacements)
          } else {
            const existing = contentReplacements.get(entry.sessionId) ?? []
            contentReplacements.set(entry.sessionId, existing)
            mergeDeduped(existing, entry.replacements)
          }
        } else if (entry.type === 'marble-origami-commit') {
          contextCollapseCommits.push(entry)
        } else if (entry.type === 'marble-origami-snapshot') {
          contextCollapseSnapshot = entry
        } else if (
          entry.type === 'relocated' &&
          entry.sessionId &&
          entry.relocatedCwd
        ) {
          // densable 2.1.223 #8 — last-wins per sessionId
          relocatedCwds.set(entry.sessionId as UUID, entry.relocatedCwd)
        } else if (entry.type === 'bridge-session') {
          applyBridgeSessionEntry(
            entry,
            bridgeSessionIds,
            bridgeLastSeqs,
            bridgeDialogKindsBySession,
            bridgeSessionGroupingIds,
            bridgeNoBackfill,
            bridgeOwnerAccountUuids,
            bridgeOwnerOrganizationUuids,
          )
        } else if (entry.type === 'history-suppression' && entry.sessionId) {
          historySuppressed.add(entry.sessionId)
        } else if (entry.type === 'cost-state' && entry.sessionId) {
          costStates.set(entry.sessionId as UUID, entry)
        } else if ((entry as { type?: string }).type === 'session-owner') {
          const ownerEntry = entry as unknown as {
            type: 'session-owner'
            sessionId?: UUID
            sessionOwner?: unknown
          }
          const parsedOwner = parseSessionOwnerRecord(ownerEntry.sessionOwner)
          if (parsedOwner && ownerEntry.sessionId) {
            sessionOwners.set(ownerEntry.sessionId, parsedOwner)
          }
        } else if (
          (entry as { type?: string }).type === 'plugin-transcript-state'
        ) {
          const stateEntry = entry as unknown as {
            type: 'plugin-transcript-state'
            sessionId?: UUID
            entries?: readonly TranscriptPersistedStateEntry[]
          }
          if (Array.isArray(stateEntry.entries)) {
            const copied = stateEntry.entries.map(item => ({ ...item }))
            latestPluginTranscriptState = copied
            if (stateEntry.sessionId) {
              pluginTranscriptStates.set(stateEntry.sessionId, copied)
            }
          }
        }
      }
    }

    // #139 + #31: parse & process large transcripts in chunks with setImmediate
    // yields, or stream directly from disk when low on memory so earlier
    // conversation history is preserved.
    const TRANSCRIPT_PARSE_CHUNK_BYTES = 256 * 1024
    const resetForLowMemoryStreamFallback = (): void => {
      useStreamingLowMemory = true
      messages.clear()
      summaries.clear()
      customTitles.clear()
      aiTitles.clear()
      tags.clear()
      agentNames.clear()
      agentColors.clear()
      agentSettings.clear()
      prNumbers.clear()
      prUrls.clear()
      prRepositories.clear()
      modes.clear()
      permissionModes.clear()
      sessionModels.clear()
      replModes.clear()
      worktreeStates.clear()
      devModsFolders.clear()
      sessionOwners.clear()
      goals.clear()
      bridgeSessionIds.clear()
      bridgeLastSeqs.clear()
      bridgeDialogKindsBySession.clear()
      bridgeSessionGroupingIds.clear()
      bridgeNoBackfill.clear()
      bridgeOwnerAccountUuids.clear()
      bridgeOwnerOrganizationUuids.clear()
      historySuppressed.clear()
      costStates.clear()
      pluginTranscriptStates.clear()
      latestPluginTranscriptState = undefined
      fileHistorySnapshots.clear()
      attributionSnapshots.clear()
      endedByModelSessions.clear()
      relocatedCwds.clear()
      droppedParentMap.clear()
      progressBridge.clear()
      contentReplacements.clear()
      agentContentReplacements.clear()
      contextCollapseCommits.length = 0
      contextCollapseSnapshot = undefined
      checkpoint.reset()
      lastNonSidechainUuid = undefined
    }
    if (useStreamingLowMemory) {
      await streamTranscriptFileLowMemory(filePath, processEntries)
    } else if (buf !== null && buf.length <= TRANSCRIPT_PARSE_CHUNK_BYTES) {
      try {
        processEntries(parseJSONL<Entry>(buf))
      } catch (parseErr) {
        if (isLowMemoryReadError(parseErr)) {
          resetForLowMemoryStreamFallback()
          await streamTranscriptFileLowMemory(filePath, processEntries)
        } else {
          throw parseErr
        }
      }
    } else if (buf !== null) {
      try {
        let offset = 0
        while (offset < buf.length) {
          let end = Math.min(offset + TRANSCRIPT_PARSE_CHUNK_BYTES, buf.length)
          if (end < buf.length) {
            const nl = buf.indexOf(0x0a, end)
            end = nl === -1 ? buf.length : nl + 1
          }
          processEntries(parseJSONL<Entry>(buf.subarray(offset, end)))
          offset = end
          if (offset < buf.length) {
            await new Promise<void>(resolve => setImmediate(resolve))
          }
        }
      } catch (parseErr) {
        if (isLowMemoryReadError(parseErr)) {
          logForDebugging(
            `loadTranscriptFile: low memory parsing chunks of ${filePath}, falling back to chunked streaming reader`,
            { level: 'warn' },
          )
          resetForLowMemoryStreamFallback()
          await streamTranscriptFileLowMemory(filePath, processEntries)
        } else {
          throw parseErr
        }
      }
    }
    // Official 2.1.332 (#93): release raw file buffer & pre-boundary string
    // array immediately after parsing so GC can reclaim multi-MB buffers
    // before leaf computation, sidecar I/O, and conversation chain building.
    buf = null
    metadataLines = null
  } catch {
    // File doesn't exist or can't be read
  }

  // Official 2.1.328 (#391): re-link children whose parent was a dropped row.
  relinkDroppedTranscriptRows(messages, droppedParentMap)
  droppedParentMap.clear()
  applyPreservedSegmentRelinks(messages)
  applySnipRemovals(messages)

  // Official 2.1.326 #30 + 2.1.328 #562/#645: bridge dangling parentUuid gaps
  // on cloud/CCR sessions (local sessions use non-mutating 5s fallback in
  // buildConversationChain).
  const isCloudOrCcrSession =
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) ||
    Boolean(process.env.CLAUDE_CODE_REMOTE_SESSION_ID)
  if (lastNonSidechainUuid && isCloudOrCcrSession) {
    bridgeBrokenParentChain(messages, lastNonSidechainUuid)
  }

  // Official 2.1.332 (#93): compute parent/terminal sets directly from
  // `messages.values()` without materializing extra full-conversation arrays.
  const parentUuids = new Set<UUID>()
  for (const msg of messages.values()) {
    if (msg.parentUuid !== null) {
      parentUuids.add(msg.parentUuid)
    }
  }

  const terminalMessages: TranscriptMessage[] = []
  for (const msg of messages.values()) {
    if (!parentUuids.has(msg.uuid)) {
      terminalMessages.push(msg)
    }
  }

  let leafUuids = new Set<UUID>()
  let hasCycle = false
  const rewindCut = checkpoint.rewindCutOfLoad(messages)

  if (
    !opts?.keepAllLeaves &&
    (checkpoint.cleared || rewindCut?.clearedToEmpty)
  ) {
    // Rewound to before the first message or explicitly cleared via `/clear`:
    // return empty leafUuids so removed/cleared turns do not come back on resume.
  } else if (
    !opts?.keepAllLeaves &&
    checkpoint.checkpointLeafUuid &&
    messages.has(checkpoint.checkpointLeafUuid)
  ) {
    let selectedUuid: UUID = checkpoint.checkpointLeafUuid
    if (
      lastNonSidechainUuid &&
      lastNonSidechainUuid !== checkpoint.checkpointLeafUuid &&
      hasNewPromptPastRewind(
        checkpoint.postRewindRows,
        lastNonSidechainUuid,
        checkpoint.checkpointLeafUuid,
        checkpoint.rewindCutUuid,
      )
    ) {
      selectedUuid = lastNonSidechainUuid
    }
    // Official 2.1.337 (#361): preserve post-compact_boundary head when replay
    // points at a pre-compaction message UUID.
    const replayPreservation = preservePostCompactionHeadOnReplay({
      currentMessages: Array.from(messages.values()) as unknown as Array<{
        uuid?: string
        type?: string
        subtype?: string
      }>,
      incomingMessageUuid: selectedUuid,
    })
    if (
      replayPreservation.shouldKeepCurrentHead &&
      replayPreservation.latestLeafUuid &&
      messages.has(replayPreservation.latestLeafUuid as UUID)
    ) {
      selectedUuid = replayPreservation.latestLeafUuid as UUID
    }
    const seen = new Set<UUID>()
    let current: TranscriptMessage | undefined = messages.get(selectedUuid)
    while (current) {
      if (seen.has(current.uuid)) {
        hasCycle = true
        break
      }
      seen.add(current.uuid)
      if (
        (current.type === 'user' ||
          current.type === 'assistant' ||
          isDurableStopTranscriptEntry(current)) &&
        !isExitSlashCommandEntry(
          current as unknown as {
            type?: string
            message?: { content?: unknown }
          },
        )
      ) {
        leafUuids.add(current.uuid)
        break
      }
      current = current.parentUuid
        ? messages.get(current.parentUuid)
        : undefined
    }
  } else {
    // Official 2.1.328 (`chunk@294254613.js @705342`): unconditionally build
    // `hasUserAssistantChild` and pass it into `Jnn` (no invented GB gate).
    const hasUserAssistantChild = new Set<UUID>()
    for (const msg of messages.values()) {
      if (
        msg.parentUuid &&
        (msg.type === 'user' ||
          msg.type === 'assistant' ||
          isDurableStopTranscriptEntry(msg))
      ) {
        hasUserAssistantChild.add(msg.parentUuid)
      }
    }
    const resolved = resolveTerminalConversationalAncestors(
      terminalMessages,
      messages,
      hasUserAssistantChild,
    )
    leafUuids = resolved.leafUuids
    hasCycle = resolved.hasCycle
  }

  if (hasCycle) {
    logEvent('tengu_transcript_parent_cycle', {})
  }

  // 2.1.309 #1139: Fall back to `<dir>/<sessionId>/custom-title.json` sidecar
  // when custom-title is absent from the JSONL transcript.
  const fileSessionId = validateUuid(basename(filePath, '.jsonl'))
  recordLoadedRewindCut(filePath, fileSessionId, rewindCut)
  const resolvedOwner =
    (fileSessionId ? sessionOwners.get(fileSessionId) : undefined) ??
    [...sessionOwners.values()].at(-1)
  recordLoadedSessionOwner(filePath, fileSessionId, resolvedOwner)
  if (fileSessionId && !customTitles.has(fileSessionId)) {
    const sidecarTitle = await readCustomTitleSidecar(filePath, fileSessionId)
    if (sidecarTitle) {
      customTitles.set(fileSessionId, sidecarTitle)
    }
  }

  const firstResult = {
    messages,
    summaries,
    customTitles,
    aiTitles,
    tags,
    agentNames,
    agentColors,
    agentSettings,
    prNumbers,
    prUrls,
    prRepositories,
    modes,
    permissionModes,
    sessionModels,
    worktreeStates,
    replModes,
    devModsFolders,
    goals,
    fileHistorySnapshots,
    attributionSnapshots,
    contentReplacements,
    agentContentReplacements,
    contextCollapseCommits,
    contextCollapseSnapshot,
    leafUuids,
    endedByModelSessions,
    relocatedCwds,
    bridgeSessionIds,
    bridgeLastSeqs,
    bridgeDialogKindsBySession,
    bridgeSessionGroupingIds,
    bridgeNoBackfill,
    bridgeOwnerAccountUuids,
    bridgeOwnerOrganizationUuids,
    sessionOwners,
    historySuppressed,
    costStates,
    pluginTranscriptStates,
    latestPluginTranscriptState,
    readTruncated: readEndedEarly,
    rewindCut,
    prunedBeforeFold,
  }

  // Official 2.1.328 (#479) `Wxe`: if the transcript read ended early (fewer
  // bytes than stat size), retry ONCE before returning. Keep the retry result
  // if it returned at least one message; otherwise keep the first read.
  if (readEndedEarly) {
    if (!opts?.afterEarlyEnd) {
      logForDebugging(
        `[sessionStorage] transcript_read_ended_early (loaded_again): ${filePath}`,
      )
      const secondResult = await loadTranscriptFile(filePath, {
        ...opts,
        afterEarlyEnd: true,
      })
      if (secondResult.messages.size > 0) {
        return secondResult
      }
      logForDebugging(
        `[sessionStorage] transcript_read_ended_early (kept_first): ${filePath}`,
      )
      return firstResult
    }
    logForDebugging(
      `[sessionStorage] transcript_read_ended_early (kept_short): ${filePath}`,
    )
  }

  return firstResult
}

/**
 * Loads all messages, summaries, file history snapshots, and attribution snapshots from a specific session file.
 * Return type follows loadTranscriptFile (incl. densable bridge-session maps).
 */
export async function loadSessionFile(
  sessionId: UUID,
): Promise<Awaited<ReturnType<typeof loadTranscriptFile>>> {
  if (isDisklessActive()) {
    return loadTranscriptFile('')
  }
  const pinnedDir = getSessionProjectDir()
  if (pinnedDir) {
    return loadTranscriptFile(join(pinnedDir, `${sessionId}.jsonl`))
  }
  const cwd = getOriginalCwd()
  const primaryFile = join(getProjectDir(cwd), `${sessionId}.jsonl`)
  if (sanitizePathRaw(cwd).length > MAX_SANITIZED_LENGTH) {
    const primaryExists = await stat(primaryFile).then(
      s => s.isFile(),
      () => false,
    )
    if (!primaryExists) {
      const projectDirs = await findProjectDirs(cwd)
      for (const dir of projectDirs) {
        const candidate = join(dir, `${sessionId}.jsonl`)
        if (candidate === primaryFile) continue
        const exists = await stat(candidate).then(
          s => s.isFile(),
          () => false,
        )
        if (exists) {
          return loadTranscriptFile(candidate)
        }
      }
    }
  }
  return loadTranscriptFile(primaryFile)
}

/**
 * Gets message UUIDs for a specific session without loading all sessions.
 * Cached (bounded per host) to avoid re-reading the same session file multiple
 * times. Concurrent calls for the same `sessionId` share one in-flight
 * load promise.
 *
 * Exported so tests can verify cache eviction behavior directly; not
 * intended as a public API — prefer {@link doesMessageExistInSession}.
 */
export async function getSessionMessages(sessionId: UUID): Promise<Set<UUID>> {
  const sessionMessagesCache = getHostSessionStorageState().sessionMessagesCache
  const existing = sessionMessagesCache.get(sessionId)
  if (existing !== undefined) {
    return existing
  }
  // Evict oldest entry when at capacity so the Map stays bounded.
  if (sessionMessagesCache.size >= MAX_CACHED_SESSION_FILES) {
    const oldestKey = sessionMessagesCache.keys().next().value
    if (oldestKey !== undefined) {
      sessionMessagesCache.delete(oldestKey)
    }
  }
  const promise: Promise<Set<UUID>> = loadSessionFile(sessionId).then(
    ({ messages }) => new Set(messages.keys()),
    err => {
      // #1896: On OOM / RangeError / ERR_STRING_TOO_LONG / read failure, evict
      // the failed promise from the cache and degrade gracefully to an empty
      // Set so transcript appends never hang or stay stuck on a rejected entry.
      if (sessionMessagesCache.get(sessionId) === promise) {
        sessionMessagesCache.delete(sessionId)
      }
      logForDebugging(
        `getSessionMessages: loadSessionFile failed: ${err instanceof Error ? err.message : String(err)}`,
        { level: 'error' },
      )
      return new Set<UUID>()
    },
  )
  sessionMessagesCache.set(sessionId, promise)
  return promise
}

/**
 * Check if a message UUID exists in the session storage
 */
export async function doesMessageExistInSession(
  sessionId: UUID,
  messageUuid: UUID,
): Promise<boolean> {
  const messageSet = await getSessionMessages(sessionId)
  return messageSet.has(messageUuid)
}

/**
 * Retrieves the transcript for a specific agent by agentId.
 * Directly loads the agent-specific transcript file.
 * @param agentId The agent ID to search for
 * @returns The conversation chain and budget replacement records for the agent,
 *          or null if not found
 */
export async function getAgentTranscript(
  agentId: AgentId,
  options?: { signal?: AbortSignal },
): Promise<{
  messages: Message[]
  contentReplacements: ContentReplacementRecord[]
} | null> {
  const signal = options?.signal
  if (signal?.aborted) {
    return null
  }
  const agentFile = getAgentTranscriptPath(agentId)

  // Official 2.1.331 `bde` / `_td` (@316271011): settle in-flight sidechain
  // writes and flush queued writes for this file before reading disk so
  // entering a newly spawned subagent's view never races ENOENT.
  const hostState = getHostSessionStorageState()
  const pendingWrite = hostState.inFlightSidechainWrites.get(agentId)
  if (pendingWrite) {
    await awaitWithOptionalAbort(pendingWrite, signal)
    if (signal?.aborted) {
      return null
    }
  }
  if (hostState.project?.hasPendingWritesForFile(agentFile)) {
    await awaitWithOptionalAbort(hostState.project.flush(), signal)
    if (signal?.aborted) {
      return null
    }
  }

  try {
    const { messages, agentContentReplacements } =
      await loadTranscriptFile(agentFile)
    if (signal?.aborted) {
      return null
    }

    // Find messages with matching agentId
    const agentMessages = Array.from(messages.values()).filter(
      msg => msg.agentId === agentId && msg.isSidechain,
    )

    if (agentMessages.length === 0) {
      return null
    }

    // Find the most recent leaf message with this agentId
    // Official 2.1.328 (@294985027): exclude trailing compact_boundary leaves.
    const parentUuids = new Set(agentMessages.map(msg => msg.parentUuid))
    const leafMessage = findLatestMessage(
      agentMessages,
      msg =>
        !parentUuids.has(msg.uuid) &&
        !(
          msg.type === 'system' &&
          'subtype' in msg &&
          msg.subtype === 'compact_boundary'
        ),
    )

    if (!leafMessage) {
      return null
    }

    // Build the conversation chain
    const transcript = buildConversationChain(messages, leafMessage)

    // Filter to only include messages with this agentId
    const agentTranscript = transcript.filter(msg => msg.agentId === agentId)

    return {
      // Convert TranscriptMessage[] to Message[], drop malformed attachments
      // (`nxe`), and rewrite shutdown-interrupted tool_result blocks (#499 SEA HKr/bxn, updated 2.1.309 #1166 YR)
      messages: rewriteResumedSubagentShutdownToolResults(
        dropMalformedAttachmentsOnLoad(
          agentTranscript.map(({ isSidechain, parentUuid, ...msg }) => msg),
        ),
        "[Tool call interrupted: the session ended before this call's result was recorded, so its outcome is unknown. Check whether it took effect before relying on it or running it again.]",
      ),
      contentReplacements: agentContentReplacements.get(agentId) ?? [],
    }
  } catch {
    return null
  }
}

/**
 * Extract agent IDs from progress messages in the conversation.
 * Agent/skill progress messages have type 'progress' with data.type
 * 'agent_progress' or 'skill_progress' and data.agentId.
 * This captures sync agents that emit progress messages during execution.
 */
export function extractAgentIdsFromMessages(messages: Message[]): string[] {
  const agentIds: string[] = []

  for (const message of messages) {
    if (
      message.type === 'progress' &&
      message.data &&
      typeof message.data === 'object' &&
      'type' in message.data &&
      (message.data.type === 'agent_progress' ||
        message.data.type === 'skill_progress') &&
      'agentId' in message.data &&
      typeof message.data.agentId === 'string'
    ) {
      agentIds.push(message.data.agentId)
    }
  }

  return uniq(agentIds)
}

/**
 * Extract teammate transcripts directly from AppState tasks.
 * In-process teammates store their messages in task.messages,
 * which is more reliable than loading from disk since each teammate turn
 * uses a random agentId for transcript storage.
 */
export function extractTeammateTranscriptsFromTasks(
  tasks: {
    [taskId: string]: {
      type: string
      identity?: { agentId: string }
      messages?: Message[]
    }
  },
  appTranscripts?: {
    [taskId: string]: { messages: readonly Message[] } | undefined
  },
): { [agentId: string]: Message[] } {
  const transcripts: { [agentId: string]: Message[] } = {}

  for (const [taskId, task] of Object.entries(tasks)) {
    if (task.type === 'in_process_teammate' && task.identity?.agentId) {
      const fromStore = appTranscripts?.[taskId]?.messages
      const msgs =
        fromStore && fromStore.length > 0 ? [...fromStore] : task.messages
      if (msgs && msgs.length > 0) {
        transcripts[task.identity.agentId] = msgs
      }
    }
  }

  return transcripts
}

/**
 * Load subagent transcripts for the given agent IDs
 */
export async function loadSubagentTranscripts(
  agentIds: string[],
): Promise<{ [agentId: string]: Message[] }> {
  const results = await Promise.all(
    agentIds.map(async agentId => {
      try {
        const result = await getAgentTranscript(asAgentId(agentId))
        if (result && result.messages.length > 0) {
          return { agentId, transcript: result.messages }
        }
        return null
      } catch {
        // Skip if transcript can't be loaded
        return null
      }
    }),
  )

  const transcripts: { [agentId: string]: Message[] } = {}
  for (const result of results) {
    if (result) {
      transcripts[result.agentId] = result.transcript
    }
  }
  return transcripts
}

// Globs the session's subagents dir directly — unlike AppState.tasks, this survives task eviction.
export async function loadAllSubagentTranscriptsFromDisk(): Promise<{
  [agentId: string]: Message[]
}> {
  if (isDisklessActive()) return {}
  const subagentsDir = join(
    getSessionProjectDir() ?? getProjectDir(getOriginalCwd()),
    getSessionId(),
    'subagents',
  )
  let entries: Dirent[]
  try {
    entries = await readdir(subagentsDir, { withFileTypes: true })
  } catch {
    return {}
  }
  // Filename format is the inverse of getAgentTranscriptPath() — keep in sync.
  const agentIds = entries
    .filter(
      d =>
        d.isFile() && d.name.startsWith('agent-') && d.name.endsWith('.jsonl'),
    )
    .map(d => d.name.slice('agent-'.length, -'.jsonl'.length))
  return loadSubagentTranscripts(agentIds)
}

/**
 * Looks up unresolved tool uses in the transcript by tool_use_id.
 * Returns the assistant message containing the tool_use, or null if not found
 * or the tool call already has a tool_result.
 */
export async function findUnresolvedToolUse(
  toolUseId: string,
): Promise<AssistantMessage | null> {
  try {
    const transcriptPath = getTranscriptPath()
    const { messages, prunedBeforeFold } =
      await loadTranscriptFile(transcriptPath)

    let toolUseMessage: TranscriptMessage | null = null
    for (const message of messages.values()) {
      if (message.type === 'assistant') {
        const content = message.message!.content
        if (Array.isArray(content)) {
          for (const block of content as Array<{ type: string; id: string }>) {
            if (block.type === 'tool_use' && block.id === toolUseId) {
              toolUseMessage = message
              break
            }
          }
        }
      }
    }
    if (!toolUseMessage) return null

    // Official 2.1.336 (#192): check all loaded branches AND bounded raw tail
    // scan when >5 MB pre-fold pruning ran so finished tool calls never re-run.
    let rawTranscriptTail: Buffer | undefined
    if (prunedBeforeFold) {
      try {
        rawTranscriptTail = await readFile(transcriptPath)
      } catch {
        // ignore tail read error
      }
    }
    const resolution = findUnresolvedToolUseAcrossBranches({
      toolUseId,
      loadedEntries: Array.from(messages.values()) as unknown as Record<
        string,
        unknown
      >[],
      prunedBeforeFold,
      rawTranscriptTail,
    })
    if (!resolution.unresolved) {
      return null
    }

    return toolUseMessage as AssistantMessage
  } catch {
    return null
  }
}

/**
 * Loads all logs from a single session file with full message data.
 * Builds a LogOption for each leaf message in the file.
 */
export async function loadAllLogsFromSessionFile(
  sessionFile: string,
  projectPathOverride?: string,
): Promise<LogOption[]> {
  const {
    messages,
    summaries,
    customTitles,
    aiTitles,
    tags,
    agentNames,
    agentColors,
    agentSettings,
    prNumbers,
    prUrls,
    prRepositories,
    modes,
    permissionModes,
    sessionModels,
    replModes,
    fileHistorySnapshots,
    attributionSnapshots,
    contentReplacements,
    leafUuids,
    endedByModelSessions,
    relocatedCwds,
    bridgeSessionIds,
    bridgeLastSeqs,
    bridgeDialogKindsBySession,
    bridgeSessionGroupingIds,
    bridgeNoBackfill,
    bridgeOwnerAccountUuids,
    bridgeOwnerOrganizationUuids,
    sessionOwners,
    historySuppressed,
    pluginTranscriptStates,
    latestPluginTranscriptState,
    readTruncated,
  } = await loadTranscriptFile(sessionFile, { keepAllLeaves: true })

  if (messages.size === 0) return []

  const leafMessages: TranscriptMessage[] = []
  // Build parentUuid → children index once (O(n)), so trailing-message lookup is O(1) per leaf
  const childrenByParent = new Map<UUID, TranscriptMessage[]>()
  for (const msg of messages.values()) {
    if (leafUuids.has(msg.uuid)) {
      leafMessages.push(msg)
    } else if (msg.parentUuid) {
      const siblings = childrenByParent.get(msg.parentUuid)
      if (siblings) {
        siblings.push(msg)
      } else {
        childrenByParent.set(msg.parentUuid, [msg])
      }
    }
  }

  const logs: LogOption[] = []

  for (const leafMessage of leafMessages) {
    const chain = buildConversationChain(messages, leafMessage)
    if (chain.length === 0) continue

    // Append trailing messages that are children of the leaf
    const trailingMessages = childrenByParent.get(leafMessage.uuid)
    if (trailingMessages) {
      // ISO-8601 UTC timestamps are lexically sortable
      trailingMessages.sort((a, b) =>
        a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0,
      )
      chain.push(...trailingMessages)
    }

    const firstMessage = chain[0]!
    const sessionId = leafMessage.sessionId as UUID
    const bridgeSessionId = bridgeSessionIds.get(sessionId)

    logs.push({
      date: leafMessage.timestamp,
      messages: dropMalformedAttachmentsOnLoad(removeExtraFields(chain)),
      fullPath: sessionFile,
      value: 0,
      created: new Date(firstMessage.timestamp),
      modified: new Date(leafMessage.timestamp),
      firstPrompt: extractFirstPrompt(chain),
      messageCount: countVisibleMessages(chain),
      isSidechain: firstMessage.isSidechain ?? false,
      sessionId,
      leafUuid: leafMessage.uuid,
      summary: summaries.get(leafMessage.uuid),
      customTitle: customTitles.get(sessionId),
      aiTitle: aiTitles.get(sessionId),
      tag: tags.get(sessionId),
      agentName: agentNames.get(sessionId),
      agentColor: agentColors.get(sessionId),
      agentSetting: agentSettings.get(sessionId),
      mode: modes.get(sessionId) as LogOption['mode'],
      permissionMode: permissionModes.get(sessionId),
      sessionModel: sessionModels.get(sessionId),
      ...(replModes.has(sessionId)
        ? { replMode: replModes.get(sessionId) }
        : {}),
      prNumber: prNumbers.get(sessionId),
      prUrl: prUrls.get(sessionId),
      prRepository: prRepositories.get(sessionId),
      gitBranch: leafMessage.gitBranch,
      // densable 2.1.223 #8 — prefer relocated stamp over first-message cwd
      projectPath:
        projectPathOverride ?? relocatedCwds.get(sessionId) ?? firstMessage.cwd,
      relocatedCwd: relocatedCwds.get(sessionId),
      fileHistorySnapshots: buildFileHistorySnapshotChain(
        fileHistorySnapshots,
        chain,
      ),
      attributionSnapshots: buildAttributionSnapshotChain(
        attributionSnapshots,
        chain,
      ),
      contentReplacements: contentReplacements.get(sessionId) ?? [],
      endedByModel: endedByModelSessions.has(sessionId),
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
      ...((pluginTranscriptStates.get(sessionId) ??
        latestPluginTranscriptState) !== undefined
        ? {
            pluginTranscriptState:
              pluginTranscriptStates.get(sessionId) ??
              latestPluginTranscriptState,
          }
        : {}),
      ...(sessionOwners.get(sessionId) !== undefined
        ? { sessionOwner: sessionOwners.get(sessionId) }
        : {}),
      ...(readTruncated ? { readTruncated: true } : {}),
    })
  }

  return logs
}

/**
 * Official 2.1.332 (#7 `UQi` / `oDr` in `chunk-gd6s5pqh.js @2156143`):
 * Format the warning notice shown when earlier messages from a resumed session
 * weren't loaded (e.g. truncated transcript or cut-off history).
 */
export function formatEarlierMessagesNotLoadedNotice(
  subject = 'Earlier messages in this session',
): string {
  return `${subject} weren't loaded. Claude won't see them, so repeat anything it still needs.`
}

/**
 * Official 2.1.332 (#7 `oDr` / `readTruncated`): returns true when the loaded
 * transcript indicates earlier messages were not loaded.
 */
export function hasMissingEarlierMessages(
  messages: readonly Record<string, unknown>[],
  readTruncated?: boolean,
): boolean {
  if (readTruncated === true) return true
  const first = messages[0]
  if (!first || typeof first !== 'object') return false
  if (
    'earlierMessagesNotLoaded' in first &&
    first.earlierMessagesNotLoaded === true
  ) {
    return true
  }
  if (
    'cutOffAt' in first &&
    typeof first.cutOffAt === 'string' &&
    first.cutOffAt.length > 0
  ) {
    return true
  }
  return false
}

// ---------------------------------------------------------------------------
// Official 2.1.336 (#192, `chunk-872997pb.js@535240,805500` `sgd`/`bPr`/`$Ze`/`Rpn`):
// Bounded cross-branch scan for >5 MB transcripts when `prunedBeforeFold` is true
// so a repeated `control_response` never re-executes an already-finished tool call.
// ---------------------------------------------------------------------------

export const TRANSCRIPT_LARGE_FOLD_BYTES = 5_242_880 // 5 MiB (`sgd`)
export const CROSS_BRANCH_SCAN_BUDGET_MS = 2_000 // 2 s (`bPr`)
export const CROSS_BRANCH_SCAN_MAX_BYTES = 52_428_800 // 50 MiB (`$Ze`)

export type CrossBranchToolResolutionResult = {
  resolvedOnAnotherBranch: boolean
  scannedBytes: number
  timedOut: boolean
}

/**
 * Scan raw JSONL transcript content (bounded to `maxBytes` and `budgetMs`)
 * across ALL branches after the last `compact_boundary` to determine whether
 * `toolUseId` already has a `tool_result`.
 */
export function scanTranscriptForToolResultAcrossBranches(
  rawJsonl: string | Buffer,
  toolUseId: string,
  options?: {
    maxBytes?: number
    budgetMs?: number
  },
): CrossBranchToolResolutionResult {
  const maxBytes = options?.maxBytes ?? CROSS_BRANCH_SCAN_MAX_BYTES
  const budgetMs = options?.budgetMs ?? CROSS_BRANCH_SCAN_BUDGET_MS
  const buf =
    typeof rawJsonl === 'string' ? Buffer.from(rawJsonl, 'utf8') : rawJsonl
  const startOffset = Math.max(0, buf.length - maxBytes)
  const slice = startOffset > 0 ? buf.subarray(startOffset) : buf
  const text = slice.toString('utf8')
  const deadline = Date.now() + budgetMs

  const lines = text.split('\n')
  // Scan backwards from tail to the most recent compact_boundary so we check
  // all branches in the current compaction epoch.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if ((i & 63) === 0 && Date.now() > deadline) {
      return {
        resolvedOnAnotherBranch: false,
        scannedBytes: slice.length,
        timedOut: true,
      }
    }
    const line = lines[i]
    if (!line) continue
    if (line.includes('"compact_boundary"')) {
      try {
        const parsed = jsonParse(line) as { type?: string; subtype?: string }
        if (parsed.type === 'system' && parsed.subtype === 'compact_boundary') {
          break
        }
      } catch {
        // ignore malformed line
      }
    }
    if (!line.includes(toolUseId) || !line.includes('tool_result')) {
      continue
    }
    try {
      const parsed = jsonParse(line) as {
        type?: string
        message?: { content?: unknown }
      }
      if (parsed.type === 'user' && Array.isArray(parsed.message?.content)) {
        for (const block of parsed.message.content) {
          if (
            typeof block === 'object' &&
            block !== null &&
            (block as { type?: unknown }).type === 'tool_result' &&
            (block as { tool_use_id?: unknown }).tool_use_id === toolUseId
          ) {
            return {
              resolvedOnAnotherBranch: true,
              scannedBytes: slice.length,
              timedOut: false,
            }
          }
        }
      }
    } catch {
      // ignore malformed line
    }
  }
  return {
    resolvedOnAnotherBranch: false,
    scannedBytes: slice.length,
    timedOut: false,
  }
}

/**
 * Official 2.1.336 (#192, `Zdt` `"every branch"`):
 * Check if an unresolved `tool_use_id` was actually answered on another branch
 * (either present in loaded `allEntries` or discovered via bounded raw scan
 * when `prunedBeforeFold` is true on a >5 MB transcript).
 */
export function findUnresolvedToolUseAcrossBranches(params: {
  toolUseId: string
  loadedEntries: readonly Record<string, unknown>[]
  prunedBeforeFold?: boolean
  rawTranscriptTail?: string | Buffer
  budgetMs?: number
}): { unresolved: boolean; answeredOnAnotherBranch: boolean } {
  const {
    toolUseId,
    loadedEntries,
    prunedBeforeFold,
    rawTranscriptTail,
    budgetMs,
  } = params
  for (const entry of loadedEntries) {
    if (entry.type !== 'user') continue
    const msg = entry.message as { content?: unknown } | undefined
    if (!Array.isArray(msg?.content)) continue
    for (const block of msg.content) {
      if (
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: unknown }).type === 'tool_result' &&
        (block as { tool_use_id?: unknown }).tool_use_id === toolUseId
      ) {
        return { unresolved: false, answeredOnAnotherBranch: true }
      }
    }
  }

  if (prunedBeforeFold && rawTranscriptTail !== undefined) {
    const scan = scanTranscriptForToolResultAcrossBranches(
      rawTranscriptTail,
      toolUseId,
      { budgetMs },
    )
    if (scan.resolvedOnAnotherBranch) {
      return { unresolved: false, answeredOnAnotherBranch: true }
    }
  }
  return { unresolved: true, answeredOnAnotherBranch: false }
}

/**
 * Official 2.1.336 (#207) & 2.1.337 (#379):
 * Skip unused pre-compact transcript rows during resume load to reduce memory
 * footprint unless `CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP` is truthy.
 */
export function shouldSkipPreCompactRowsOnResume(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const v = env.CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP
  return !(
    v !== undefined &&
    v !== '' &&
    v !== '0' &&
    v.toLowerCase() !== 'false'
  )
}

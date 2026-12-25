import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import { statSync } from 'fs'
import { dirname, win32 as pathWin32 } from 'path'
import {
  getMainLoopModelOverride,
  getSessionId,
  setMainLoopModelOverride,
  setMainThreadAgentType,
  setOriginalCwd,
  switchSession,
} from '../bootstrap/state.js'
import { applyMainThreadAgentHooks } from './hooks/applyMainThreadAgentHooks.js'
import { clearSystemPromptSections } from '../constants/systemPromptSections.js'
import { restoreCostStateForSession } from '../cost-tracker.js'
import { restoreResumedArtifactFrameState } from '../services/artifactAutoReact/conversationBoundary.js'
import {
  extractResumedArtifactFrameSeed,
  isArtifactResumeSeedEligible,
} from '../services/artifactAutoReact/resumeFrameExtract.js'
import * as contextCollapsePersistModule from '../services/contextCollapse/persist.js'
import * as restoreGoalModule from '../services/goal/restoreGoalFromTranscript.js'
import type { AppState } from '../state/AppState.js'
import type { AgentColorName } from 'src/tools/AgentTool/agentColorManager.js'
import {
  type AgentDefinition,
  type AgentDefinitionsResult,
  getActiveAgentsFromList,
  getAgentDefinitionsWithOverrides,
} from 'src/tools/AgentTool/loadAgentsDir.js'
import { TODO_WRITE_TOOL_NAME } from 'src/tools/TodoWriteTool/constants.js'
import { asSessionId } from '../types/ids.js'
import type {
  AttributionSnapshotMessage,
  ContextCollapseCommitEntry,
  ContextCollapseSnapshotEntry,
  PersistedWorktreeSession,
} from '../types/logs.js'
import type { Message } from '../types/message.js'
import type { PermissionMode } from '../types/permissions.js'
import { isAgentSwarmsEnabled } from './agentSwarmsEnabled.js'
import { renameRecordingForSession } from './asciicast.js'
import { clearMemoryFileCaches } from './claudemd.js'
import { updateSessionName } from './concurrentSessions.js'
import { getCwd, hasScopedCwd } from './cwd.js'
import {
  getBootstrapSession,
  hasActiveSessionAls,
  RootSessionSlot,
} from './sessionHost.js'
import { isNetworkUncPath, isNtObjectNamespacePath } from './path.js'
import { getErrnoCode } from './errors.js'
import {
  isHardIsolationPinRefuse,
  liveLaunchDirs,
  probeIsolationWorktreePinSync,
  processLaunchCwd,
  realpathOrSelf,
  uniqueLiveRoots,
} from './isolationWorktreePin.js'
import { logEvent } from '../services/analytics/index.js'
import { logForDebugging } from './debug.js'
import type { FileHistorySnapshot } from './fileHistory.js'
import { fileHistoryRestoreStateFromLog } from './fileHistory.js'
import { createSystemMessage } from './messages.js'
import { parseUserSpecifiedModel } from './model/model.js'
import * as planModeResumeModule from './permissions/planModeResume.js'
import { getPlansDirectory } from './plans.js'
import {
  resolveResumeRefusalFallbackModel,
  restoreModelOnResume,
} from './refusalFallback.js'
import {
  isCoordinatorModeEnvEnabled,
  syncCoordinatorModeEnvFromSession,
} from './residualFinalEnvGates.js'
import { setCwd } from './Shell.js'
import {
  adoptResumedSessionFile,
  recordContentReplacement,
  rehydrateAgentNameRegistry,
  resetSessionFilePointer,
  restoreSessionMetadata,
  saveMode,
  saveWorktreeState,
} from './sessionStorage.js'
import { resolveResumedLeafUuid } from './sessionStorage/transcriptWriter.js'
import { isTodoV2Enabled } from './tasks.js'
import type { TodoList } from './todo/types.js'
import { TodoListSchema } from './todo/types.js'
import type { ContentReplacementRecord } from './toolResultStorage.js'
import {
  getCurrentWorktreeSession,
  restoreWorktreeSession,
} from './worktree.js'

type ResumeResult = {
  messages?: Message[]
  fileHistorySnapshots?: FileHistorySnapshot[]
  attributionSnapshots?: AttributionSnapshotMessage[]
  contextCollapseCommits?: ContextCollapseCommitEntry[]
  contextCollapseSnapshot?: ContextCollapseSnapshotEntry
  sessionModel?: string
  permissionMode?: PermissionMode | string
}

/**
 * Scan the transcript for the last TodoWrite tool_use block and return its todos.
 * Used to hydrate AppState.todos on SDK --resume so the model's todo list
 * survives session restarts without file persistence.
 */
function extractTodosFromTranscript(messages: Message[]): TodoList {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg?.type !== 'assistant') continue
    const content = msg.message?.content
    if (!Array.isArray(content)) continue
    let toolUse: { type: 'tool_use'; name: string; input?: unknown } | undefined
    for (const block of content) {
      if (
        block !== null &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'tool_use' &&
        (block as { name?: unknown }).name === TODO_WRITE_TOOL_NAME
      ) {
        toolUse = block as { type: 'tool_use'; name: string; input?: unknown }
        break
      }
    }
    if (!toolUse || toolUse.type !== 'tool_use') continue
    const input = toolUse.input
    if (input === null || typeof input !== 'object') return []
    const parsed = TodoListSchema().safeParse(
      (input as Record<string, unknown>).todos,
    )
    return parsed.success ? parsed.data : []
  }
  return []
}

const pendingRestoredAgentModelSlot = new RootSessionSlot<{
  model: string | undefined
}>(() => ({ model: undefined }))

function getPendingRestoredAgentModelState(): { model: string | undefined } {
  return pendingRestoredAgentModelSlot.of(getBootstrapSession())
}

/**
 * Official 2.1.328 (`chunk@319736883.js @430550, @480074, @499088`):
 * Shared transcript-derived resume hydration used by BOTH `/resume`
 * (`restoreSessionStateFromLog`) and CLI `--resume`/`--continue`
 * (`processResumedConversation`), eliminating split-brain restoration of
 * artifact frame state, active goals, model/refusal-fallback state, and
 * `agentNameRegistry`.
 */
function hydrateResumedTranscriptState(
  result: Pick<ResumeResult, 'messages' | 'sessionModel'>,
  setAppState: (f: (prev: AppState) => AppState) => void,
  options?: {
    forkSession?: boolean
    respectExplicitModelOverride?: boolean
  },
): void {
  // densable N9e @190201509 / Iun @190201339 — local resume walks XXt.
  // seedEligible is DPe KEEP (no !g()&&A() host).
  restoreResumedArtifactFrameState(
    setAppState,
    extractResumedArtifactFrameSeed(result.messages ?? [], {
      origin: 'local',
      seedEligible: isArtifactResumeSeedEligible(),
    }),
    { continuesConversation: true },
  )

  // densable 2.1.239 OMo: restoreGoalFromTranscript.
  // Official always calls (undefined messages → clear leftover activeGoal).
  restoreGoalModule.restoreGoalFromTranscript(result.messages, setAppState)

  // Restore session model choice (from /model command), guarding refusal fallback on fork (#1392)
  const sessionModel = result.sessionModel
  const resumeEntries = (result.messages ?? []) as Parameters<
    typeof restoreModelOnResume
  >[0]
  const restoredFallback = restoreModelOnResume(resumeEntries, {
    isFork: !!options?.forkSession,
  })
  const hasExplicitCliModel =
    options?.respectExplicitModelOverride === true &&
    getMainLoopModelOverride() !== undefined
  const effectiveSessionModel = hasExplicitCliModel
    ? undefined
    : sessionModel
      ? (restoredFallback.model ??
        resolveResumeRefusalFallbackModel(
          resumeEntries,
          sessionModel,
          !!options?.forkSession,
        ))
      : restoredFallback.model
  const pendingModelState = getPendingRestoredAgentModelState()
  const agentModelToSync = pendingModelState.model
  pendingModelState.model = undefined
  const targetModel = effectiveSessionModel ?? agentModelToSync
  if (targetModel) {
    setAppState(prev =>
      prev.mainLoopModel === targetModel
        ? prev
        : {
            ...prev,
            mainLoopModel: targetModel,
          },
    )
  }

  // Official xpr (#688): rebuild agentNameRegistry from resumed transcript
  // messages (skipped on fork so forked session doesn't inherit parent's names).
  // Always start from a fresh Map so prior session names never leak across /resume.
  if (!options?.forkSession && result.messages && result.messages.length > 0) {
    const messages = result.messages
    try {
      setAppState(prev => {
        const next = rehydrateAgentNameRegistry(messages, new Map())
        if (next !== null) {
          return { ...prev, agentNameRegistry: next }
        }
        return prev.agentNameRegistry && prev.agentNameRegistry.size > 0
          ? { ...prev, agentNameRegistry: new Map() }
          : prev
      })
    } catch (err) {
      logForDebugging(
        `session rehydration threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
        { level: 'error' },
      )
    }
  } else {
    setAppState(prev =>
      prev.agentNameRegistry && prev.agentNameRegistry.size > 0
        ? { ...prev, agentNameRegistry: new Map() }
        : prev,
    )
  }
}

/**
 * Restore session state (file history, attribution, todos) from log on resume.
 * Used by both SDK (print.ts) and interactive (REPL.tsx, main.tsx) resume paths.
 */
export function restoreSessionStateFromLog(
  result: ResumeResult,
  setAppState: (f: (prev: AppState) => AppState) => void,
  options?: {
    restoredInternal?: { worker_permission_mode?: unknown } | null
    restoredWorker?: import('./permissions/planModeResume.js').RestoredWorkerMetadata
    forkSession?: boolean
    /** densable: continue must not pass this / must not call y_u */
    applyPlanModeResume?: boolean
    planModeResumeLane?: 'interactive' | 'print' | 'sdk_url'
  },
): void {
  // densable 2.1.214 Ern(Brt(ur), setAppState) — hydrate EndConversation lock
  // and clear per-session ephemeral UI state so prior session records never leak.
  const endedByModel = Boolean(
    (result as { endedByModel?: boolean }).endedByModel,
  )
  setAppState(prev => ({
    ...prev,
    endedByModel,
    storedImagePaths: new Map(),
    displayedMessageContent: {},
    ultrareviewOverageConfirmed: false,
    sendMessagePins: {},
    pendingPlanVerification: undefined,
  }))

  // Restore file history state (always reset to empty default when snapshots are absent)
  // Official 2.1.333 (#165): restore transcript-persisted mod `$.state` entries on resume.
  const persistedPluginState = (
    result as {
      pluginTranscriptState?: readonly import('./plugins/functionHooks/runtimeWave334.js').TranscriptPersistedStateEntry[]
    }
  ).pluginTranscriptState
  if (Array.isArray(persistedPluginState) && persistedPluginState.length > 0) {
    void Promise.all([
      import('./plugins/functionHooks/runtimeWave334.js'),
      import('./plugins/functionHooks/state.js'),
    ])
      .then(([{ restoreTranscriptPersistedState }, { fhState }]) => {
        restoreTranscriptPersistedState(
          persistedPluginState,
          fhState().pluginState,
        )
      })
      .catch(() => {})
  }
  if (result.fileHistorySnapshots && result.fileHistorySnapshots.length > 0) {
    fileHistoryRestoreStateFromLog(result.fileHistorySnapshots, newState => {
      setAppState(prev => ({ ...prev, fileHistory: newState }))
    })
  } else {
    setAppState(prev => ({
      ...prev,
      fileHistory: {
        snapshots: [],
        trackedFiles: new Set(),
        snapshotSequence: 0,
      },
    }))
  }

  // Restore context-collapse commit log + staged snapshot. Must run before
  // the first query() so projectView() can rebuild the collapsed view from
  // the resumed Message[]. Called unconditionally (even with
  // undefined/empty entries) because restoreFromEntries resets the store
  // first — without that, an in-session /resume into a session with no
  // commits would leave the prior session's stale commit log intact.
  if (feature('CONTEXT_COLLAPSE')) {
    contextCollapsePersistModule.restoreFromEntries(
      result.contextCollapseCommits ?? [],
      result.contextCollapseSnapshot,
    )
  }

  // Restore TodoWrite state from transcript (SDK/non-interactive only).
  // Interactive mode uses file-backed v2 tasks, so AppState.todos is unused there.
  if (!isTodoV2Enabled() && result.messages && result.messages.length > 0) {
    const todos = extractTodosFromTranscript(result.messages)
    if (todos.length > 0) {
      const agentId = getSessionId()
      setAppState(prev => ({
        ...prev,
        todos: { ...prev.todos, [agentId]: todos },
      }))
    }
  }

  // Unified transcript-derived hydration: artifact frames, active goals,
  // session model / refusal-fallback unwind, and agentNameRegistry.
  hydrateResumedTranscriptState(result, setAppState, {
    forkSession: options?.forkSession,
  })

  // densable #13 y_u after OMo — interactive / resume only (never continue)
  if (options?.applyPlanModeResume) {
    const {
      hydratePlanModeFromRestoredWorker,
      setSkipPlanModeResumeBecauseContinue,
    } = planModeResumeModule
    // Mid-session /resume after --continue: lift the Jqy continue skip.
    setSkipPlanModeResumeBecauseContinue(false)
    const restored =
      options.restoredWorker ??
      (options.restoredInternal
        ? { external: null, internal: options.restoredInternal }
        : null)
    hydratePlanModeFromRestoredWorker(setAppState, restored, {
      forkSession: !!options.forkSession,
      lane: options.planModeResumeLane ?? 'interactive',
    })
  }
}

/**
 * densable LMo + g8: name/color from the session log, prideGradient from
 * the previous AppState. Returns undefined only when all three are empty.
 */
export function computeStandaloneAgentContext(
  agentName: string | undefined,
  agentColor: string | undefined,
  prideGradient?: string[],
): AppState['standaloneAgentContext'] | undefined {
  if (!agentName && !agentColor && !prideGradient?.length) {
    return undefined
  }
  return {
    name: agentName ?? '',
    color: (agentColor === 'default' ? undefined : agentColor) as
      | AgentColorName
      | undefined,
    ...(prideGradient?.length ? { prideGradient } : {}),
  }
}

/**
 * Restore agent setting from a resumed session.
 *
 * When resuming a conversation that used a custom agent, this re-applies the
 * agent type and model override (unless the user specified --agent on the CLI).
 * Mutates bootstrap state via setMainThreadAgentType / setMainLoopModelOverride.
 *
 * Returns the restored agent definition and its agentType string, or undefined
 * if no agent was restored.
 */
export function restoreAgentFromSession(
  agentSetting: string | undefined,
  currentAgentDefinition: AgentDefinition | undefined,
  agentDefinitions: AgentDefinitionsResult,
  setAppState?: (f: (prev: AppState) => AppState) => void,
): {
  agentDefinition: AgentDefinition | undefined
  agentType: string | undefined
  restoredModel?: string
} {
  getPendingRestoredAgentModelState().model = undefined

  // If user already specified --agent on CLI, keep that definition
  if (currentAgentDefinition) {
    return { agentDefinition: currentAgentDefinition, agentType: undefined }
  }

  // If session had no agent, clear any stale bootstrap state
  if (!agentSetting) {
    setMainThreadAgentType(undefined)
    applyMainThreadAgentHooks(undefined)
    return { agentDefinition: undefined, agentType: undefined }
  }

  const resumedAgent = agentDefinitions.activeAgents.find(
    agent => agent.agentType === agentSetting,
  )
  if (!resumedAgent) {
    logForDebugging(
      `Resumed session had agent "${agentSetting}" but it is no longer available. Using default behavior.`,
    )
    setMainThreadAgentType(undefined)
    applyMainThreadAgentHooks(undefined)
    return { agentDefinition: undefined, agentType: undefined }
  }

  setMainThreadAgentType(resumedAgent.agentType)
  // densable NQe → QEt: re-apply origin-trust gate on resume
  applyMainThreadAgentHooks(resumedAgent)

  // Apply agent's model if user didn't specify one, and propagate to AppState
  // (directly when setAppState is provided, or deferred to restoreSessionStateFromLog).
  let restoredModel: string | undefined
  if (
    !getMainLoopModelOverride() &&
    resumedAgent.model &&
    resumedAgent.model !== 'inherit'
  ) {
    const resolvedModel = parseUserSpecifiedModel(resumedAgent.model)
    restoredModel = resolvedModel
    setMainLoopModelOverride(resolvedModel)
    if (setAppState) {
      setAppState(prev =>
        prev.mainLoopModel === resolvedModel
          ? prev
          : { ...prev, mainLoopModel: resolvedModel },
      )
    } else {
      getPendingRestoredAgentModelState().model = resolvedModel
    }
  }

  return {
    agentDefinition: resumedAgent,
    agentType: resumedAgent.agentType,
    ...(restoredModel ? { restoredModel } : {}),
  }
}

/**
 * Refresh agent definitions after a coordinator/normal mode switch.
 *
 * When resuming a session that was in a different mode (coordinator vs normal),
 * the built-in agents need to be re-derived to match the new mode. CLI-provided
 * agents (from --agents flag) are merged back in.
 */
export async function refreshAgentDefinitionsForModeSwitch(
  modeWasSwitched: boolean,
  currentCwd: string,
  cliAgents: AgentDefinition[],
  currentAgentDefinitions: AgentDefinitionsResult,
): Promise<AgentDefinitionsResult> {
  if (!feature('COORDINATOR_MODE') || !modeWasSwitched) {
    return currentAgentDefinitions
  }

  // Re-derive agent definitions after mode switch so built-in agents
  // reflect the new coordinator/normal mode
  getAgentDefinitionsWithOverrides.cache.clear?.()
  const freshAgentDefs = await getAgentDefinitionsWithOverrides(currentCwd)
  const freshAllAgents = [...freshAgentDefs.allAgents, ...cliAgents]
  return {
    ...freshAgentDefs,
    allAgents: freshAllAgents,
    activeAgents: getActiveAgentsFromList(freshAllAgents),
  }
}

/**
 * Result of processing a resumed/continued conversation for rendering.
 */
export type ProcessedResume = {
  messages: Message[]
  fileHistorySnapshots?: FileHistorySnapshot[]
  contentReplacements?: ContentReplacementRecord[]
  agentName: string | undefined
  agentColor: AgentColorName | undefined
  restoredAgentDef: AgentDefinition | undefined
  initialState: AppState
}

/**
 * Subset of the coordinator mode module API needed for session resume.
 */
type CoordinatorModeApi = {
  matchSessionMode(mode?: string): string | undefined
  isCoordinatorMode(): boolean
}

/**
 * The loaded conversation data (return type of loadConversationForResume).
 */
type ResumeLoadResult = {
  messages: Message[]
  fileHistorySnapshots?: FileHistorySnapshot[]
  attributionSnapshots?: AttributionSnapshotMessage[]
  contentReplacements?: ContentReplacementRecord[]
  contextCollapseCommits?: ContextCollapseCommitEntry[]
  contextCollapseSnapshot?: ContextCollapseSnapshotEntry
  sessionId: UUID | undefined
  agentName?: string
  agentColor?: string
  agentSetting?: string
  customTitle?: string
  /** AI-generated tab title (`ai-title` entry) for restoreSessionMetadata. */
  aiTitle?: string
  tag?: string
  mode?: 'coordinator' | 'normal'
  worktreeSession?: PersistedWorktreeSession | null
  /** densable currentSessionDevModsFolder */
  devModsFolder?: string
  prNumber?: number
  prUrl?: string
  prRepository?: string
  goal?: import('../types/logs.js').GoalState
  /** densable 2.1.214 EndConversation marker → AppState.endedByModel */
  endedByModel?: boolean
  /**
   * densable 2.1.224 #30 — non-empty bridge-session pointer. Force RC on
   * resume only when set; tombstone (user-off) leaves this undefined.
   */
  bridgeSessionId?: string
  /** densable 2.1.290 #97 — persisted permissionMode from transcript/metadata. */
  permissionMode?: PermissionMode | string
  /** Persisted user-selected model (`session-model` JSONL entry). */
  sessionModel?: string
}

/**
 * densable `k0c` / GGc — transcript/worktree path is network UNC or
 * NT-namespace → do not chdir (warn). Returns true when unsafe.
 */
export function isUnsafeSessionRestorePath(path: string): boolean {
  if (
    isNetworkUncPath(path) ||
    isNtObjectNamespacePath(path) ||
    isNtObjectNamespacePath(pathWin32.normalize(path))
  ) {
    logForDebugging(
      '[sessionRestore] transcript path is a network/NT-namespace path — not chdir-ing',
      { level: 'warn' },
    )
    return true
  }
  return false
}

/**
 * densable `dvr` — refuse cross-host session home shape (UNC / NT-object).
 */
export function isCrossHostSessionHomeShape(path: string): boolean {
  const resolved = pathWin32.resolve(path)
  return (
    isUncOrNtObjectLike(path) ||
    isUncOrNtObjectLike(resolved) ||
    isNtObjectNamespacePath(path) ||
    isNtObjectNamespacePath(resolved) ||
    isNtObjectNamespacePath(pathWin32.normalize(path))
  )
}

function isUncOrNtObjectLike(path: string): boolean {
  return (
    /^[\\/]{2}/.test(path) ||
    isNtObjectNamespacePath(path) ||
    (path.includes('??') && isNtObjectNamespacePath(pathWin32.normalize(path)))
  )
}

/**
 * Restore the worktree working directory on resume. The transcript records
 * the last worktree enter/exit; if the session crashed while inside a
 * worktree (last entry = session object, not null), cd back into it.
 *
 * process.chdir is the TOCTOU-safe existence check — it throws ENOENT if
 * the /exit dialog removed the directory, or if the user deleted it
 * manually between sessions.
 *
 * When --worktree already created a fresh worktree, that takes precedence
 * over the resumed session's state. restoreSessionMetadata just overwrote
 * project.currentSessionWorktree with the stale transcript value, so
 * re-assert the fresh worktree here before adoptResumedSessionFile writes
 * it back to disk.
 */
export function restoreWorktreeForResume(
  worktreeSession: PersistedWorktreeSession | null | undefined,
): void {
  const fresh = getCurrentWorktreeSession()
  if (fresh) {
    saveWorktreeState(fresh)
    return
  }
  if (!worktreeSession) return

  // densable k0c / GGc — refuse network/NT worktree paths before chdir
  if (isUnsafeSessionRestorePath(worktreeSession.worktreePath)) {
    saveWorktreeState(null)
    return
  }

  const launchCwd = processLaunchCwd()
  const pin = probeIsolationWorktreePinSync(
    worktreeSession.worktreePath,
    liveLaunchDirs(worktreeSession.originalCwd),
    uniqueLiveRoots([
      realpathOrSelf(launchCwd),
      ...liveLaunchDirs(launchCwd),
      realpathOrSelf(processLaunchCwd()),
      ...liveLaunchDirs(processLaunchCwd()),
    ]),
    { declineSelfOwningPinUnderLiveRoot: true },
  )
  if (!pin.ok) {
    const poisoned = isHardIsolationPinRefuse(pin.reason)
    logForDebugging(
      `[worktree] declining to resume into ${worktreeSession.worktreePath} (${pin.reason}): ${pin.message}`,
      { level: 'error' },
    )
    logEvent('tengu_worktree_resume_root_rejected', {
      poisoned,
    })
    if (poisoned) {
      saveWorktreeState(null)
    }
    return
  }

  try {
    if (!hasActiveSessionAls() && !hasScopedCwd()) {
      process.chdir(worktreeSession.worktreePath)
    } else {
      // eslint-disable-next-line custom-rules/no-sync-fs -- TOCTOU existence check without mutating process.cwd() under ALS
      const st = statSync(worktreeSession.worktreePath)
      if (!st.isDirectory()) {
        const notDir = new Error(
          `ENOTDIR: not a directory, stat '${worktreeSession.worktreePath}'`,
        ) as NodeJS.ErrnoException
        notDir.code = 'ENOTDIR'
        throw notDir
      }
    }
  } catch (err) {
    const code = getErrnoCode(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      saveWorktreeState(null)
      logEvent('tengu_worktree_resume_root_rejected', {
        poisoned: true,
      })
      return
    }
    logEvent('tengu_worktree_resume_root_rejected', {
      poisoned: false,
    })
    return
  }

  setCwd(worktreeSession.worktreePath)
  setOriginalCwd(getCwd())
  // projectRoot is intentionally NOT set here. The transcript doesn't record
  // whether the worktree was entered via --worktree (which sets projectRoot)
  // or EnterWorktreeTool (which doesn't). Leaving projectRoot stable matches
  // EnterWorktreeTool's behavior — skills/history stay anchored to the
  // original project.
  restoreWorktreeSession(worktreeSession)
  // The /resume slash command calls this mid-session after caches have been
  // populated against the old cwd. Cheap no-ops for the CLI-flag path
  // (caches aren't populated yet there).
  clearMemoryFileCaches()
  clearSystemPromptSections()
  getPlansDirectory.cache.clear?.()
}

/**
 * Undo restoreWorktreeForResume before a mid-session /resume switches to
 * another session. Without this, /resume from a worktree session to a
 * non-worktree session leaves the user in the old worktree directory with
 * currentWorktreeSession still pointing at the prior session. /resume to a
 * *different* worktree fails entirely — the getCurrentWorktreeSession()
 * guard above blocks the switch.
 *
 * Not needed by CLI --resume/--continue: those run once at startup where
 * getCurrentWorktreeSession() is only truthy if --worktree was used (fresh
 * worktree that should take precedence, handled by the re-assert above).
 */
export function exitRestoredWorktree(): void {
  const current = getCurrentWorktreeSession()
  if (!current) return

  restoreWorktreeSession(null)
  // Worktree state changed, so cached prompt sections that reference it are
  // stale whether or not chdir succeeds below.
  clearMemoryFileCaches()
  clearSystemPromptSections()
  getPlansDirectory.cache.clear?.()

  try {
    if (!hasActiveSessionAls() && !hasScopedCwd()) {
      process.chdir(current.originalCwd)
    } else {
      // eslint-disable-next-line custom-rules/no-sync-fs -- existence check without mutating process.cwd() under ALS
      if (!statSync(current.originalCwd).isDirectory()) {
        return
      }
    }
  } catch {
    // Original dir is gone (rare). Stay put — restoreWorktreeForResume
    // will cd into the target worktree next if there is one.
    return
  }
  setCwd(current.originalCwd)
  setOriginalCwd(getCwd())
}

/**
 * Process a loaded conversation for resume/continue.
 *
 * Handles coordinator mode matching, session ID setup, agent restoration,
 * mode persistence, and initial state computation. Called by both --continue
 * and --resume paths in main.tsx.
 */
export async function processResumedConversation(
  result: ResumeLoadResult,
  opts: {
    forkSession: boolean
    sessionIdOverride?: string
    transcriptPath?: string
    /**
     * densable a.replyOnResume — seed initialMessage:{replay:true} when
     * interactive mid-turn fork has no CLI prompt string.
     */
    replyOnResume?: boolean
    /** densable Jqy: continue must not run y_u even if CCR stash leaks. */
    continueRequested?: boolean
    /** densable 2.1.290 #97: CLI --permission-mode / pinned startup mode. */
    permissionModeSuppliedOnInvocation?: boolean
  },
  context: {
    modeApi: CoordinatorModeApi | null
    mainThreadAgentDefinition: AgentDefinition | undefined
    agentDefinitions: AgentDefinitionsResult
    currentCwd: string
    cliAgents: AgentDefinition[]
    initialState: AppState
  },
): Promise<ProcessedResume> {
  // Match coordinator/normal mode to the resumed session
  let modeWarning: string | undefined
  if (feature('COORDINATOR_MODE')) {
    modeWarning = context.modeApi
      ? context.modeApi.matchSessionMode(result.mode)
      : syncCoordinatorModeEnvFromSession(result.mode)
    if (modeWarning) {
      result.messages.push(createSystemMessage(modeWarning, 'warning'))
    }
  }

  // Reuse the resumed session's ID unless --fork-session is specified
  let rekeyedSessionTeam:
    | Awaited<
        ReturnType<
          typeof import('./swarm/sessionTeam.js').rekeySessionTeamAtStartup
        >
      >
    | undefined
  if (!opts.forkSession) {
    const sid = opts.sessionIdOverride ?? result.sessionId
    if (sid) {
      // When resuming from a different project directory (git worktrees,
      // cross-project), transcriptPath points to the actual file; its dirname
      // is the project dir. Otherwise the session lives in the current project.
      // densable k0c/dvr: refuse network/NT session-home shapes
      let projectDirOverride: string | null = opts.transcriptPath
        ? dirname(opts.transcriptPath)
        : null
      if (
        projectDirOverride !== null &&
        (isUnsafeSessionRestorePath(projectDirOverride) ||
          isCrossHostSessionHomeShape(projectDirOverride) ||
          (opts.transcriptPath !== undefined &&
            isUnsafeSessionRestorePath(opts.transcriptPath)))
      ) {
        logForDebugging(
          `Resume: refusing cross-host session home shape "${projectDirOverride}"`,
        )
        projectDirOverride = null
      }
      switchSession(asSessionId(sid), projectDirOverride, 'resume')
      // Rename asciicast recording to match the resumed session ID so
      // getSessionRecordingPaths() can discover it during /share
      await renameRecordingForSession()
      await resetSessionFilePointer()
      restoreCostStateForSession(sid)
      if (isAgentSwarmsEnabled()) {
        const { rekeySessionTeamAtStartup } = await import(
          './swarm/sessionTeam.js'
        )
        rekeyedSessionTeam = await rekeySessionTeamAtStartup()
      }
    }
  } else if (result.contentReplacements?.length) {
    // --fork-session keeps the fresh startup session ID. useLogMessages will
    // copy source messages into the new JSONL via recordTranscript, but
    // content-replacement entries are a separate entry type only written by
    // recordContentReplacement (which query.ts calls for newlyReplaced, never
    // the pre-loaded records). Without this seed, `claude -r {newSessionId}`
    // finds source tool_use_ids in messages but no matching replacement records
    // → they're classified as FROZEN → full content sent (cache miss, permanent
    // overage). insertContentReplacement stamps sessionId = getSessionId() =
    // the fresh ID, so loadTranscriptFile's keyed lookup will match.
    await recordContentReplacement(result.contentReplacements)
  }

  // Restore session metadata so /status shows the saved name and metadata
  // is re-appended on session exit. Fork doesn't take ownership of the
  // original session's worktree — a "Remove" on the fork's exit dialog
  // would delete a worktree the original session still references — so
  // strip worktreeSession from the fork path so the cache stays unset.
  const resumedLeafUuid = resolveResumedLeafUuid(result)
  restoreSessionMetadata(
    opts.forkSession
      ? {
          ...result,
          permissionMode: result.permissionMode as PermissionMode | undefined,
          worktreeSession: undefined,
          leafUuid: undefined,
        }
      : {
          ...result,
          permissionMode: result.permissionMode as PermissionMode | undefined,
          ...(resumedLeafUuid ? { leafUuid: resumedLeafUuid } : {}),
        },
  )

  if (!opts.forkSession) {
    // Cd back into the worktree the session was in when it last exited.
    // Done after restoreSessionMetadata (which caches the worktree state
    // from the transcript) so if the directory is gone we can override
    // the cache before adoptResumedSessionFile writes it.
    restoreWorktreeForResume(result.worktreeSession)

    // Point sessionFile at the resumed transcript and re-append metadata
    // now. resetSessionFilePointer above nulled it (so the old fresh-session
    // path doesn't leak), but that blocks reAppendSessionMetadata — which
    // bails on null — from running in the exit cleanup handler. For fork,
    // useLogMessages populates a *new* file via recordTranscript on REPL
    // mount; the normal lazy-materialize path is correct there.
    adoptResumedSessionFile()
  }

  // Restore context-collapse commit log + staged snapshot. The interactive
  // /resume path goes through restoreSessionStateFromLog (REPL.tsx); CLI
  // --continue/--resume goes through here instead. Called unconditionally
  // — see the restoreSessionStateFromLog callsite above for why.
  if (feature('CONTEXT_COLLAPSE')) {
    contextCollapsePersistModule.restoreFromEntries(
      result.contextCollapseCommits ?? [],
      result.contextCollapseSnapshot,
    )
  }

  // Restore agent setting from resumed session
  const {
    agentDefinition: restoredAgent,
    agentType: resumedAgentType,
    restoredModel: resumedAgentModel,
  } = restoreAgentFromSession(
    result.agentSetting,
    context.mainThreadAgentDefinition,
    context.agentDefinitions,
  )
  if (resumedAgentModel) {
    getPendingRestoredAgentModelState().model = undefined
  }

  // Persist the current mode so future resumes know what mode this session was in.
  // Prefer result.mode (transcript) so a null modeApi that skipped matchSessionMode
  // cannot persist 'normal' for a coordinator session. Fall back to the densable
  // env gate for older transcripts that omit mode.
  if (feature('COORDINATOR_MODE')) {
    saveMode(
      result.mode ?? (isCoordinatorModeEnvEnabled() ? 'coordinator' : 'normal'),
    )
  }

  // Compute initial state before render (per CLAUDE.md guidelines)
  const standaloneAgentContext = computeStandaloneAgentContext(
    result.agentName,
    result.agentColor,
    context.initialState.standaloneAgentContext?.prideGradient,
  )
  void updateSessionName(result.agentName)
  const refreshedAgentDefs = await refreshAgentDefinitionsForModeSwitch(
    !!modeWarning,
    context.currentCwd,
    context.cliAgents,
    context.agentDefinitions,
  )

  // densable: Fr?{message}:a.replyOnResume?{replay:!0}:null
  // Keep any CLI prompt initialMessage; else when --reply-on-resume seed replay.
  const seededInitialMessage =
    context.initialState.initialMessage ??
    (opts.replyOnResume ? ({ replay: true as const } as const) : null)

  // densable 2.1.224 #30:
  // !forkSession && e.bridgeSessionId && !(already full RC) → force RC on.
  // User-off wrote clearBridgeSession tombstone → bridgeSessionId absent → no force-on.
  // feature() must stay in if/ternary condition position (bun:bundle).
  let forceRcOn = false
  if (feature('BRIDGE_MODE')) {
    const alreadyFullRc =
      context.initialState.replBridgeEnabled &&
      !context.initialState.replBridgeOutboundOnly
    forceRcOn = !opts.forkSession && !!result.bridgeSessionId && !alreadyFullRc
  }

  // densable #13 / Jqy: continue never y_u. Resume applies CCR stash.
  // densable 2.1.290 #97 (`EXt` / `VKa`): interactive planModeOnInteractiveResume.
  let planHydratedState = context.initialState
  {
    const {
      applyStashedPlanModeResumeForLaunch,
      preparePlanModeRestoreOnInteractiveResume,
    } = planModeResumeModule
    planHydratedState = applyStashedPlanModeResumeForLaunch<AppState>(
      planHydratedState,
      {
        forkSession: opts.forkSession,
        continueRequested: !!opts.continueRequested,
      },
    )
    const applyPlanModeResume = await preparePlanModeRestoreOnInteractiveResume(
      {
        storedPermissionMode: result.permissionMode,
        messages:
          result.messages as unknown as readonly import('./permissions/planModeResume.js').TranscriptPlanScanMessage[],
        forkSession: opts.forkSession,
        permissionModeSuppliedOnInvocation:
          !!opts.permissionModeSuppliedOnInvocation,
        lane: 'interactive',
      },
    )
    const restoredToolPermissionContext = applyPlanModeResume(
      planHydratedState.toolPermissionContext,
    )
    if (restoredToolPermissionContext !== undefined) {
      planHydratedState = {
        ...planHydratedState,
        toolPermissionContext: restoredToolPermissionContext,
      }
    }
  }

  let nextInitialState: AppState = {
    ...planHydratedState,
    ...(rekeyedSessionTeam
      ? { teamContext: rekeyedSessionTeam.teamContext }
      : {}),
    initialMessage: seededInitialMessage,
    // densable: ...e.endedByModel?{endedByModel:!0}:{}
    ...(result.endedByModel ? { endedByModel: true } : {}),
    ...(resumedAgentType && { agent: resumedAgentType }),
    ...(resumedAgentModel && { mainLoopModel: resumedAgentModel }),
    ...(standaloneAgentContext && { standaloneAgentContext }),
    agentDefinitions: refreshedAgentDefs,
    ...(forceRcOn
      ? { replBridgeEnabled: true, replBridgeOutboundOnly: false }
      : {}),
  }

  // Official 2.1.328 (`chunk@319736883.js @430550, @480074, @499088`):
  // Unify CLI `--resume`/`--continue` with `/resume` (`restoreSessionStateFromLog`)
  // so artifact frame state, active goals, model/refusal-fallback state, and
  // `agentNameRegistry` are hydrated identically on CLI startup resume.
  hydrateResumedTranscriptState(
    result,
    updater => {
      nextInitialState = updater(nextInitialState)
    },
    {
      forkSession: opts.forkSession,
      respectExplicitModelOverride: true,
    },
  )

  return {
    messages: result.messages,
    fileHistorySnapshots: result.fileHistorySnapshots,
    contentReplacements: result.contentReplacements,
    agentName: result.agentName,
    agentColor: (result.agentColor === 'default'
      ? undefined
      : result.agentColor) as AgentColorName | undefined,
    restoredAgentDef: restoredAgent,
    initialState: nextInitialState,
  }
}

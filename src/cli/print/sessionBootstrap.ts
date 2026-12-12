/**
 * Headless session resume/bootstrap loading, plan-mode resume, SEP-2663 task restoration,
 * and StructuredIO / RemoteIO stream construction.
 */
import {
  getMainLoopModelOverride,
  getSessionId,
  isSessionPersistenceDisabled,
  switchSession,
  setMainLoopModelOverride,
  setSdkSupportedDialogKinds,
} from 'src/bootstrap/state.js'
import { EMPTY_USAGE } from '@ant/model-provider'
import { randomUUID } from 'crypto'
import { jsonStringify } from '../../utils/slowOperations.js'
import type { Message } from 'src/types/message.js'
import {
  type TurnInterruptionState,
  type OverdueSessionStartHooks,
  loadConversationForResume,
  rerunWouldLeavePlanMode,
} from 'src/utils/conversationRecovery.js'
import {
  type PlanModeOnResume,
  hydratePlanModeFromRestoredWorker,
  hydratePlanModeFromTranscript,
} from 'src/utils/permissions/planModeResume.js'
import type { HookDeferredToolAttachment } from 'src/utils/attachments.js'
import type {
  HeadlessAppState,
  HeadlessSetAppState,
} from 'src/cli/headless/HeadlessControlPlane.js'
import type { AppState } from 'src/state/AppStateStore.js'
import type {
  RestoredWorkerState,
  SessionExternalMetadata,
} from 'src/utils/sessionState.js'
import { processSessionStartHooks } from 'src/utils/sessionStart.js'
import { logEvent } from 'src/services/analytics/index.js'
import { feature } from 'bun:bundle'
import { syncCoordinatorModeEnvFromSession } from 'src/utils/residualFinalEnvGates.js'
import { getCwd } from 'src/utils/cwd.js'
import { asSessionId } from 'src/types/ids.js'
import { dirname } from 'path'
import {
  resetSessionFilePointer,
  restoreSessionMetadata,
  adoptResumedSessionFile,
  saveMode,
  hydrateFromCCRv2InternalEvents,
  hydrateRemoteSession,
  searchSessionsByCustomTitle,
  getSessionIdFromLog,
} from 'src/utils/sessionStorage.js'
import {
  restoreSessionStateFromLog,
  restoreWorktreeForResume,
} from 'src/utils/sessionRestore.js'
import { SandboxManager } from 'src/utils/sandbox/sandbox-adapter.js'
import { logError } from 'src/utils/log.js'
import {
  planCodeModeFromSession,
  applyCodeModePlan,
} from 'src/services/codeMode/executor.js'
import {
  gracefulShutdownSync,
  gracefulShutdown,
} from 'src/utils/gracefulShutdown.js'
import { errorMessage } from '../../utils/errors.js'
import { parseSessionIdentifier } from 'src/utils/sessionUrl.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { externalMetadataToAppState } from 'src/state/onChangeAppState.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  type Sep2663TaskSidecarMeta,
  type RestoredMcpTaskBinding,
  readPersistedSep2663TaskMetas,
  restoreSep2663Tasks,
} from 'src/tasks/McpTask/McpTask.js'
import type { MCPServerConnection } from 'src/services/mcp/types.js'
import { enqueuePendingNotification } from 'src/utils/messageQueueManager.js'
import { StructuredIO } from 'src/cli/structuredIO.js'
import { fromArray } from 'src/utils/generators.js'
import type { SDKUserMessage } from 'src/entrypoints/agentSdkTypes.js'
import { RemoteIO } from 'src/cli/remoteIO.js'
import {
  formatEarlierMessagesNotLoadedNotice,
  getLoadedRewindCut,
  getLoadedSessionOwner,
  hasMissingEarlierMessages,
  type LoadedRewindCut,
} from 'src/utils/sessionStorage/transcriptLoader.js'
import {
  resolveCurrentSessionOwner,
  saveSessionOwner,
} from 'src/utils/sessionStorage/transcriptWriter.js'
import {
  evaluateSessionOwnerMismatch,
  type SessionOwnerInfo,
} from 'src/utils/accountSwitch.js'
import { resolveResumedSessionModelForGateway } from 'src/utils/model/model.js'
import { isCustomAnthropicBaseUrlProxy } from 'src/utils/model/providers.js'
import { enqueueSdkEvent } from 'src/utils/sdkEventQueue.js'
import { getCoordinatorModeModule } from './featureLoaders.js'
import { reportPrintStartupFatalToJobDir } from './startupAndAccount.js'

/**
 * Emits an error message in the correct format based on outputFormat.
 * When using stream-json, writes JSON to stdout; otherwise writes plain text to stderr.
 */
export function emitLoadError(
  message: string,
  outputFormat: string | undefined,
): void {
  // #1927: Record fatal startup/resume error in CLAUDE_JOB_DIR/exit-detail so
  // `claude --bg` agent view shows the error from its beginning.
  reportPrintStartupFatalToJobDir('startup_error', message)
  if (outputFormat === 'stream-json') {
    const errorResult = {
      type: 'result',
      subtype: 'error_during_execution',
      duration_ms: 0,
      duration_api_ms: 0,
      is_error: true,
      num_turns: 0,
      stop_reason: null,
      session_id: getSessionId(),
      total_cost_usd: 0,
      usage: EMPTY_USAGE,
      modelUsage: {},
      permission_denials: [],
      uuid: randomUUID(),
      errors: [message],
    }
    process.stdout.write(jsonStringify(errorResult) + '\n')
  } else {
    process.stderr.write(message + '\n')
  }
}

/**
 * Official 2.1.334 (#507) `Jj(e, phase)` — format a transcript load error for
 * `claude -p --continue` / `--resume` so symlink, non-regular file, oversize,
 * and transient read failures explain why the conversation could not be loaded.
 */
export function formatResumeLoadError(
  error: unknown,
  phase: 'load_error' | 'processing_error',
): string {
  const msg = errorMessage(error)
  if (phase !== 'load_error') return msg
  const code =
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : undefined
  switch (code) {
    case 'ELOOP':
      return "this session's transcript is a symbolic link, which session storage does not read through. If you made that link yourself, put the original file back in its place; otherwise remove the link."
    case 'ENXIO':
      return "this session's transcript path is not a regular file (a folder, pipe, socket or device sits where the transcript file should be), which session storage does not read. Remove whatever replaced the file; the session cannot be resumed from it."
    case 'EFBIG':
      return "this session's transcript is over the size limits session storage applies when loading one (the whole transcript, a single entry in it, or the number of entries), so it cannot be resumed here."
    case 'EAGAIN':
      return "this session's transcript could not be read in one consistent pass (it changed, or was briefly unavailable, while being read); run the command again."
    default:
      return msg
  }
}

/**
 * Official 2.1.332 (#7 `Ys.tell` / `BQi` in `chunk-d3ddcmea.js @59914`):
 * Build the informational warning notice emitted on the SDK stream for VS Code
 * and Claude Desktop's Code tab when earlier messages from a resumed session
 * weren't loaded.
 */
export function createMissingEarlierMessagesNotice(cutOffAt?: string): {
  type: 'system'
  subtype: 'informational'
  content: string
  level: 'warning'
  uuid: string
  session_id: string
  cutOffAt?: string
} {
  const subject =
    cutOffAt && Number.isFinite(Date.parse(cutOffAt))
      ? `Messages in this session from before ${new Date(cutOffAt).toLocaleString()}`
      : undefined
  return {
    type: 'system',
    subtype: 'informational',
    content: formatEarlierMessagesNotLoadedNotice(subject),
    level: 'warning',
    uuid: randomUUID(),
    session_id: getSessionId(),
    ...(cutOffAt ? { cutOffAt } : {}),
  }
}

export function maybeEmitMissingEarlierMessagesNotice(
  result: {
    messages: Message[]
    readTruncated?: boolean
    cutOffAt?: string
  },
  outputFormat: string | undefined,
): ReturnType<typeof createMissingEarlierMessagesNotice> | undefined {
  const rawMsgs = result.messages as unknown as Record<string, unknown>[]
  if (!hasMissingEarlierMessages(rawMsgs, result.readTruncated)) {
    return undefined
  }
  const firstCutOff =
    result.cutOffAt ??
    (rawMsgs[0] && typeof rawMsgs[0].cutOffAt === 'string'
      ? rawMsgs[0].cutOffAt
      : undefined)
  const notice = createMissingEarlierMessagesNotice(firstCutOff)
  if (outputFormat === 'stream-json') {
    enqueueSdkEvent(notice)
  }
  return notice
}

export type LoadInitialMessagesResult = {
  messages: Message[]
  turnInterruptionState?: TurnInterruptionState
  agentSetting?: string
  planModeOnResume?: PlanModeOnResume
  deferredToolUse?: HookDeferredToolAttachment
  overdueSessionStartHooks?: OverdueSessionStartHooks
  codeModeWaitForNextPrompt?: boolean
  codeModeSwitched?: boolean
  /** Official 2.1.332 (#7): emitted when earlier messages weren't loaded. */
  missingEarlierMessagesNotice?: ReturnType<
    typeof createMissingEarlierMessagesNotice
  >
  /** Official 2.1.335 (#42): rewind cut metadata loaded from transcript. */
  rewindCut?: LoadedRewindCut
  /** Official 2.1.339 (#2/#3) & 2.1.341 (#251): hydrated transcript session owner. */
  sessionOwner?: SessionOwnerInfo
}

function parseEnvResumeSessionOwner(
  env: NodeJS.ProcessEnv = process.env,
): SessionOwnerInfo | undefined {
  const raw = env.CLAUDE_CODE_RESUME_SESSION_OWNER_JSON
  if (!raw) return undefined
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null
    if (!parsed || typeof parsed !== 'object') return undefined
    const authKind = parsed.authKind
    if (
      authKind !== 'claudeai' &&
      authKind !== 'apiKey' &&
      authKind !== 'other'
    ) {
      return undefined
    }
    return {
      authKind,
      ...(typeof parsed.accountUuid === 'string' && parsed.accountUuid
        ? { accountUuid: parsed.accountUuid }
        : {}),
      ...(typeof parsed.accountEmail === 'string' && parsed.accountEmail
        ? { accountEmail: parsed.accountEmail }
        : {}),
      ...(typeof parsed.organizationUuid === 'string' && parsed.organizationUuid
        ? { organizationUuid: parsed.organizationUuid }
        : {}),
      ...(typeof parsed.workspaceName === 'string' && parsed.workspaceName
        ? { workspaceName: parsed.workspaceName }
        : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Official 2.1.345 (#308): Preserve recorded gateway model ID verbatim on `-p`
 * `--resume` / `--continue` behind a custom `ANTHROPIC_BASE_URL` proxy unless
 * the caller already specified an explicit `--model` override.
 */
export function applyPrintGatewayResumedSessionModel(
  result: {
    sessionModel?: string | null
    messages?: Message[]
  },
  setAppState: (f: (prev: AppState) => AppState) => void,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!isCustomAnthropicBaseUrlProxy(env) || getMainLoopModelOverride()) {
    return undefined
  }
  let recordedModel = result.sessionModel ?? undefined
  if (!recordedModel && Array.isArray(result.messages)) {
    for (let i = result.messages.length - 1; i >= 0; i--) {
      const msg = result.messages[i]
      if (
        msg &&
        msg.type === 'assistant' &&
        'message' in msg &&
        msg.message &&
        typeof (msg.message as { model?: unknown }).model === 'string'
      ) {
        recordedModel = (msg.message as { model: string }).model
        break
      }
    }
  }
  const preserved = resolveResumedSessionModelForGateway(recordedModel, env)
  if (!preserved) return undefined
  setMainLoopModelOverride(preserved)
  setAppState(prev =>
    prev.mainLoopModel === preserved
      ? prev
      : { ...prev, mainLoopModel: preserved },
  )
  return preserved
}

/**
 * Official 2.1.339 (#2/#3) & 2.1.341 (#251): enforce cross-account resume
 * protection on `-p --resume` / `-p --continue` using the real hydrated
 * transcript `sessionOwner` (with `CLAUDE_CODE_RESUME_SESSION_OWNER_JSON` env
 * fallback). Returns `{ allowed: false }` after emitting the error and
 * initiating shutdown when a cross-account resume is refused.
 */
export function enforcePrintSessionOwnerMatch(params: {
  sessionId: string
  transcriptPath?: string
  hydratedOwner?: SessionOwnerInfo
  allowAccountSwitch?: boolean
  forkSession?: boolean
  outputFormat?: string
  currentOwner?: SessionOwnerInfo | null
  env?: NodeJS.ProcessEnv
}): {
  allowed: boolean
  sessionOwner?: SessionOwnerInfo
  switchedToOwner?: SessionOwnerInfo
} {
  const sessionOwner =
    params.hydratedOwner ??
    getLoadedSessionOwner(params.transcriptPath) ??
    getLoadedSessionOwner(params.sessionId) ??
    parseEnvResumeSessionOwner(params.env)
  if (!sessionOwner || params.forkSession) {
    return { allowed: true, sessionOwner }
  }
  const currentOwner =
    params.currentOwner !== undefined
      ? params.currentOwner
      : resolveCurrentSessionOwner()
  const evalRes = evaluateSessionOwnerMismatch({
    sessionId: params.sessionId,
    sessionOwner,
    currentOwner,
    allowAccountSwitch: Boolean(params.allowAccountSwitch),
  })
  if (evalRes.mismatch && !evalRes.bypassed) {
    emitLoadError(
      `${evalRes.interactiveNotice}\n${evalRes.printGuidance}\n${evalRes.forkGuidance}`,
      params.outputFormat,
    )
    gracefulShutdownSync(1)
    return { allowed: false, sessionOwner }
  }
  return {
    allowed: true,
    sessionOwner,
    ...(evalRes.mismatch && evalRes.bypassed && currentOwner
      ? { switchedToOwner: currentOwner }
      : {}),
  }
}

function applyPrintPlanModeResume<TState extends HeadlessAppState = AppState>(
  setAppStateParam: HeadlessSetAppState<TState>,
  restored: RestoredWorkerState,
  options: {
    forkSession?: boolean
    sdkUrl?: string
    permissionModeSuppliedOnInvocation?: boolean
  },
  messages?: Message[],
): PlanModeOnResume {
  const setAppState = setAppStateParam as unknown as (
    f: (prev: AppState) => AppState,
  ) => void
  return hydratePlanModeFromRestoredWorker(setAppState, restored, {
    forkSession: !!options.forkSession,
    lane: options.sdkUrl ? 'sdk_url' : 'print',
    transcript: messages,
    applyTranscriptHydrate: messages !== undefined,
    sdkUrl: options.sdkUrl,
    permissionModeSuppliedOnInvocation:
      options.permissionModeSuppliedOnInvocation,
  })
}

export async function loadInitialMessages<
  TState extends HeadlessAppState = AppState,
>(
  setAppStateParam: HeadlessSetAppState<TState>,
  options: {
    continue: boolean | undefined
    teleport: string | true | null | undefined
    resume: string | boolean | undefined
    resumeSessionAt: string | undefined
    forkSession: boolean | undefined
    outputFormat: string | undefined
    /** Official sdkUrl densable — enables RESUME_FROM_SESSION hydrate when empty. */
    sdkUrl?: string | undefined
    permissionModeSuppliedOnInvocation?: boolean
    /** Official 2.1.339 (#2/#3) & 2.1.341 (#251): allow cross-account `-p` resume. */
    allowAccountSwitch?: boolean
    sessionStartHooksPromise?: ReturnType<typeof processSessionStartHooks>
    restoredWorkerState: Promise<RestoredWorkerState>
    /** densable hydratePrefetch — [fg, sub, tip] from RemoteIO */
    hydratePrefetch?: Promise<
      | [
          unknown,
          unknown,
          { eventId?: string; fallbackReason?: string } | undefined,
        ]
      | null
    > | null
  },
): Promise<LoadInitialMessagesResult> {
  const setAppState = setAppStateParam as unknown as (
    f: (prev: AppState) => AppState,
  ) => void
  const persistSession = !isSessionPersistenceDisabled()
  // Handle continue in print mode
  if (options.continue) {
    let continuePhase: 'load_error' | 'processing_error' = 'load_error'
    try {
      logEvent('tengu_continue_print', {})

      // Print path keeps interrupt+NRR sentinel so removeInterruptedMessage +
      // re-enqueue works; interactive mid-turn uses {replay:true} instead.
      // densable 2.1.214 #47: forkSession → SessionStart source "fork"
      const result = await loadConversationForResume(
        undefined /* sessionId */,
        undefined /* file path */,
        {
          forkSession: !!options.forkSession,
          supportOverdueSessionStartHooks: true,
          ...(!options.sdkUrl
            ? {
                rerunWouldLeaveMode: msgs => {
                  let wouldLeave = false
                  setAppState(prev => {
                    wouldLeave = rerunWouldLeavePlanMode(
                      msgs,
                      prev.toolPermissionContext.mode,
                      false,
                    )
                    return prev
                  })
                  return wouldLeave
                },
              }
            : {}),
        },
      )
      continuePhase = 'processing_error'
      if (result) {
        const ownerCheck = enforcePrintSessionOwnerMatch({
          sessionId: result.sessionId ?? getSessionId(),
          transcriptPath: result.fullPath,
          hydratedOwner: result.sessionOwner,
          allowAccountSwitch: options.allowAccountSwitch,
          forkSession: options.forkSession,
          outputFormat: options.outputFormat,
        })
        if (!ownerCheck.allowed) {
          return { messages: [] }
        }
        // Match coordinator mode to the resumed session's mode.
        // When lazy require yields an incomplete namespace, still flip env so
        // tool filter / footer match the transcript (saveMode already does).
        if (feature('COORDINATOR_MODE')) {
          const coordinatorMod = getCoordinatorModeModule()
          const warning = coordinatorMod
            ? coordinatorMod.matchSessionMode(result.mode)
            : syncCoordinatorModeEnvFromSession(result.mode)
          if (warning) {
            process.stderr.write(warning + '\n')
            // Refresh agent definitions to reflect the mode switch
            const {
              getAgentDefinitionsWithOverrides,
              getActiveAgentsFromList,
            } =
              // eslint-disable-next-line @typescript-eslint/no-require-imports
              require('src/tools/AgentTool/loadAgentsDir.js') as typeof import('src/tools/AgentTool/loadAgentsDir.js')
            getAgentDefinitionsWithOverrides.cache.clear?.()
            const freshAgentDefs = await getAgentDefinitionsWithOverrides(
              getCwd(),
            )

            setAppState(prev => ({
              ...prev,
              agentDefinitions: {
                ...freshAgentDefs,
                allAgents: freshAgentDefs.allAgents,
                activeAgents: getActiveAgentsFromList(freshAgentDefs.allAgents),
              },
            }))
          }
        }

        // Reuse the resumed session's ID
        if (!options.forkSession) {
          if (result.sessionId) {
            switchSession(
              asSessionId(result.sessionId),
              result.fullPath ? dirname(result.fullPath) : null,
              'resume',
            )
            if (persistSession) {
              await resetSessionFilePointer()
            }
          }
        }
        restoreSessionStateFromLog(result, setAppState)
        applyPrintGatewayResumedSessionModel(result, setAppState)

        // Restore session metadata so it's re-appended on exit via reAppendSessionMetadata
        restoreSessionMetadata(
          options.forkSession
            ? { ...result, worktreeSession: undefined }
            : {
                ...result,
                ...(ownerCheck.sessionOwner
                  ? { sessionOwner: ownerCheck.sessionOwner }
                  : {}),
              },
        )

        // densable e_t(worktreeSession) + E$e: print/SDK --continue must rehydrate
        // currentWorktreeSession so ExitWorktree is not a no-op (#21).
        if (!options.forkSession) {
          try {
            restoreWorktreeForResume(result.worktreeSession)
            if (
              result.worktreeSession &&
              SandboxManager.isSandboxingEnabled()
            ) {
              SandboxManager.refreshConfig()
            }
          } catch (error) {
            logError(error)
          }
          if (persistSession && result.sessionId) {
            adoptResumedSessionFile()
            if (ownerCheck.switchedToOwner) {
              saveSessionOwner(
                result.sessionId,
                ownerCheck.switchedToOwner,
                result.fullPath,
              )
            }
          }
        }

        // Write mode entry for the resumed session — align sessionRestore:
        // result.mode ?? env; do not skip when coordinator module is null.
        if (feature('COORDINATOR_MODE')) {
          const { isCoordinatorModeEnvEnabled } =
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            require('../../utils/residualFinalEnvGates.js') as typeof import('../../utils/residualFinalEnvGates.js')
          saveMode(
            result.mode ??
              (isCoordinatorModeEnvEnabled() ? 'coordinator' : 'normal'),
          )
        }

        // Official 2.1.325 #2316: reconcile Code Mode state on --continue and
        // skip auto-resuming an interrupted turn when the session ended mid-script.
        const continueCodeModePlan = planCodeModeFromSession({
          replMode: (result as { replMode?: boolean }).replMode,
          sessionId: result.sessionId ?? getSessionId(),
          headless: true,
          withinSession: false,
          source: 'store',
          messages: result.messages,
        })
        if (continueCodeModePlan.refused) {
          emitLoadError(continueCodeModePlan.refused, options.outputFormat)
          gracefulShutdownSync(1)
          return { messages: [] }
        }
        applyCodeModePlan(continueCodeModePlan)

        // Official 246 `my(messages)` — transcript plan, not y_u.
        const planModeOnResume = hydratePlanModeFromTranscript(
          setAppState,
          result.messages,
          {
            forkSession: !!options.forkSession,
            sdkUrl: options.sdkUrl,
            permissionModeSuppliedOnInvocation:
              options.permissionModeSuppliedOnInvocation,
          },
        )

        const missingEarlierMessagesNotice =
          maybeEmitMissingEarlierMessagesNotice(
            result as {
              messages: Message[]
              readTruncated?: boolean
              cutOffAt?: string
            },
            options.outputFormat,
          )

        const rewindCut = getLoadedRewindCut(
          result.fullPath ?? result.sessionId,
        )
        return {
          messages: result.messages,
          turnInterruptionState: result.turnInterruptionState,
          agentSetting: result.agentSetting,
          planModeOnResume,
          deferredToolUse: result.deferredToolUse,
          overdueSessionStartHooks: result.overdueSessionStartHooks,
          ...(rewindCut !== undefined ? { rewindCut } : {}),
          ...(ownerCheck.sessionOwner
            ? { sessionOwner: ownerCheck.sessionOwner }
            : {}),
          ...(missingEarlierMessagesNotice
            ? { missingEarlierMessagesNotice }
            : {}),
          ...(continueCodeModePlan.waitForNextPrompt
            ? { codeModeWaitForNextPrompt: true }
            : {}),
          ...(continueCodeModePlan.switched ? { codeModeSwitched: true } : {}),
        }
      }
    } catch (error) {
      logError(error)
      // Official 2.1.334 (#507): emit the load/processing failure message
      // instead of exiting silently when `claude -p --continue` cannot load.
      emitLoadError(
        `Failed to resume session: ${formatResumeLoadError(error, continuePhase)}`,
        options.outputFormat,
      )
      gracefulShutdownSync(1)
      return { messages: [] }
    }
  }

  // Handle teleport in print mode
  if (options.teleport) {
    try {
      const { waitForPolicyLimitsToLoad, isRemotePolicyAllowed } = await import(
        'src/services/policyLimits/index.js'
      )
      await waitForPolicyLimitsToLoad()
      if (!isRemotePolicyAllowed('allow_remote_sessions')) {
        throw new Error(
          "Remote sessions are disabled by your organization's policy.",
        )
      }

      logEvent('tengu_teleport_print', {})

      if (typeof options.teleport !== 'string') {
        throw new Error('No session ID provided for teleport')
      }

      const {
        checkOutTeleportedSessionBranch,
        processMessagesForTeleportResume,
        teleportResumeCodeSession,
        validateGitState,
      } = await import('src/utils/teleport.js')
      await validateGitState()
      const teleportResult = await teleportResumeCodeSession(options.teleport)
      // Official 2.1.323 #2073: fail explicitly instead of opening an empty
      // session when the server could not find the teleported session's history.
      if (!teleportResult.log || teleportResult.log.length === 0) {
        throw new Error(
          `Could not find session history for teleport session ${options.teleport}`,
        )
      }
      const { branchError } = await checkOutTeleportedSessionBranch(
        teleportResult.branch,
      )
      return {
        messages: processMessagesForTeleportResume(
          teleportResult.log,
          branchError,
        ),
      }
    } catch (error) {
      logError(error)
      // Official 2.1.323 #2073: surface the failure and exit non-zero in
      // `claude -p --teleport` instead of silently returning empty messages.
      emitLoadError(errorMessage(error), options.outputFormat)
      await gracefulShutdown(1)
      return { messages: [] }
    }
  }

  // Handle resume in print mode (accepts session ID or URL)
  // URLs are [ANT-ONLY]
  if (options.resume) {
    try {
      logEvent('tengu_resume_print', {})

      // In print mode - accept a valid session ID, JSONL file, URL, or exact
      // session title (Official 2.1.334 #455).
      const trimmedResume =
        typeof options.resume === 'string' ? options.resume.trim() : ''
      let parsedSessionId = parseSessionIdentifier(trimmedResume)
      let restored: RestoredWorkerState = null

      if (!parsedSessionId && trimmedResume) {
        const titleMatches = await searchSessionsByCustomTitle(trimmedResume, {
          exact: true,
        })
        if (titleMatches.length === 1) {
          const matchedId = getSessionIdFromLog(titleMatches[0]!)
          if (matchedId) {
            parsedSessionId = parseSessionIdentifier(matchedId)
          }
        } else if (titleMatches.length > 1) {
          const list = titleMatches
            .map(
              m =>
                `  ${getSessionIdFromLog(m) ?? '(unknown)'}  (modified ${m.modified.toISOString()})`,
            )
            .join('\n')
          emitLoadError(
            `Error: --resume "${trimmedResume}" matches ${titleMatches.length} sessions. Pass one of these session IDs to disambiguate:\n${list}`,
            options.outputFormat,
          )
          gracefulShutdownSync(1)
          return { messages: [] }
        }
      }

      if (!parsedSessionId) {
        let errText =
          'Error: --resume requires a valid session ID or session title when used with --print. Usage: claude -p --resume <session-id|title>'
        if (trimmedResume) {
          errText += `. Provided value "${trimmedResume}" is not a UUID and does not match any session title.`
        }
        emitLoadError(errText, options.outputFormat)
        gracefulShutdownSync(1)
        return { messages: [] }
      }

      // Hydrate local transcript from remote before loading
      // Official USE_CCR_V2 densable.
      let useCcrV2 = isEnvTruthy(process.env.CLAUDE_CODE_USE_CCR_V2)
      try {
        const { isCcrV2EnvEnabled } =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('../../utils/residualFinalEnvGates.js') as typeof import('../../utils/residualFinalEnvGates.js')
        useCcrV2 = isCcrV2EnvEnabled()
      } catch {
        // keep raw env fallback
      }
      if (useCcrV2) {
        // densable Q0a(sessionId, prefetch, w3i(), C3i()) — tip-validated
        // delta rehydrate when tengu_ccr_delta_rehydrate is on (#10).
        const { getFeatureValue_CACHED_MAY_BE_STALE: gb } = await import(
          '../../services/analytics/growthbook.js'
        )
        const enableDelta = gb('tengu_ccr_delta_rehydrate', false)
        const skipSubagentOnDelta = gb(
          'tengu_ccr_subagent_skip_on_delta',
          false,
        )
        const prefetch = options.hydratePrefetch
          ? await options.hydratePrefetch
          : null
        // Await restore alongside hydration so SSE catchup lands on
        // restored state, not a fresh default.
        const [, metadata] = await Promise.all([
          hydrateFromCCRv2InternalEvents(
            parsedSessionId.sessionId,
            prefetch as Parameters<typeof hydrateFromCCRv2InternalEvents>[1],
            enableDelta,
            skipSubagentOnDelta,
          ),
          options.restoredWorkerState,
        ])
        if (metadata) {
          restored = metadata
          if (metadata.external) {
            setAppState(
              externalMetadataToAppState(
                metadata.external as SessionExternalMetadata,
              ),
            )
            if (typeof metadata.external.model === 'string') {
              setMainLoopModelOverride(metadata.external.model)
            }
          }
          // Official hvf — restore declared_dialog_kinds from prior worker epoch.
          try {
            const internal = metadata.internal as {
              declared_dialog_kinds?: unknown
            } | null
            const { getSdkSupportedDialogKinds } =
              // eslint-disable-next-line @typescript-eslint/no-require-imports
              require('../../bootstrap/state.js') as typeof import('../../bootstrap/state.js')
            if (
              Array.isArray(internal?.declared_dialog_kinds) &&
              getSdkSupportedDialogKinds() === undefined
            ) {
              const { sanitizeDeclaredDialogKinds } =
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                require('../../utils/userDialog.js') as typeof import('../../utils/userDialog.js')
              const kinds = sanitizeDeclaredDialogKinds(
                internal.declared_dialog_kinds,
              )
              setSdkSupportedDialogKinds(
                kinds.length > 0 ? kinds : undefined,
                'restored',
              )
              logForDebugging(
                `[print.ts] restored ${kinds.length} declared dialog kind(s) from prior worker epoch`,
              )
            }
          } catch {
            // densable optional
          }
        }
      } else if (
        parsedSessionId.isUrl &&
        parsedSessionId.ingressUrl &&
        isEnvTruthy(process.env.ENABLE_SESSION_PERSISTENCE)
      ) {
        // v1: fetch session logs from Session Ingress
        await hydrateRemoteSession(
          parsedSessionId.sessionId,
          parsedSessionId.ingressUrl,
        )
      }

      // Load the conversation with the specified session ID
      // densable 2.1.214 #47: forkSession → SessionStart source "fork"
      const result = await loadConversationForResume(
        parsedSessionId.sessionId,
        parsedSessionId.jsonlFile || undefined,
        {
          forkSession: !!options.forkSession,
          supportOverdueSessionStartHooks: true,
          ...(!options.sdkUrl
            ? {
                rerunWouldLeaveMode: msgs => {
                  let wouldLeave = false
                  setAppState(prev => {
                    wouldLeave = rerunWouldLeavePlanMode(
                      msgs,
                      prev.toolPermissionContext.mode,
                      false,
                    )
                    return prev
                  })
                  return wouldLeave
                },
              }
            : {}),
        },
      )

      // hydrateFromCCRv2InternalEvents writes an empty transcript file for
      // fresh sessions (writeFile(sessionFile, '') with zero events), so
      // loadConversationForResume returns {messages: []} not null. Treat
      // empty the same as null so SessionStart still fires.
      if (!result || result.messages.length === 0) {
        // Official RESUME_FROM_SESSION hydrate densable (xit + env + url/sdkUrl).
        // When source session loads messages, use them instead of empty startup.
        try {
          const {
            shouldAttemptResumeFromSessionHydrate,
            hydrateMessagesFromResumeSourceSession,
          } = await import('src/utils/resumeFromSessionHydrate.js')
          const attempt = shouldAttemptResumeFromSessionHydrate({
            isUrl: parsedSessionId.isUrl,
            sdkUrl: options.sdkUrl,
          })
          if (attempt.attempt) {
            const { prepareApiRequest } = await import(
              'src/utils/teleport/api.js'
            )
            const { teleportFromSessionsAPI } = await import(
              'src/utils/teleport.js'
            )
            const { deserializeMessages } = await import(
              'src/utils/conversationRecovery.js'
            )
            const hydrated = await hydrateMessagesFromResumeSourceSession(
              attempt.sourceSessionId,
              {
                prepareApiRequest,
                teleportFromSessionsAPI: async (sid, org, token) => {
                  const res = await teleportFromSessionsAPI(sid, org, token)
                  return { log: res.log as Message[] }
                },
                deserializeMessages: msgs =>
                  deserializeMessages(msgs as Message[]),
                log: msg => logForDebugging(msg),
              },
            )
            if (hydrated.length > 0) {
              return {
                messages: hydrated,
                planModeOnResume: applyPrintPlanModeResume(
                  setAppState,
                  restored,
                  options,
                ),
              }
            }
          }
        } catch {
          // Best-effort densable — fall through to empty/error paths.
        }
        // For URL-based or CCR v2 resume, start with empty session (it was hydrated but empty)
        if (parsedSessionId.isUrl || useCcrV2) {
          // Execute SessionStart hooks for startup since we're starting a new session
          return {
            messages: await (options.sessionStartHooksPromise ??
              processSessionStartHooks('startup')),
            planModeOnResume: applyPrintPlanModeResume(
              setAppState,
              restored,
              options,
            ),
          }
        } else {
          emitLoadError(
            `No conversation found with session ID: ${parsedSessionId.sessionId}`,
            options.outputFormat,
          )
          gracefulShutdownSync(1)
          return { messages: [] }
        }
      }

      // Official 2.1.339 (#2/#3) & 2.1.341 (#251): enforce cross-account resume
      // protection using the real hydrated transcript `sessionOwner`.
      const resumeOwnerCheck = enforcePrintSessionOwnerMatch({
        sessionId: result.sessionId ?? parsedSessionId.sessionId,
        transcriptPath:
          result.fullPath ?? (parsedSessionId.jsonlFile || undefined),
        hydratedOwner: result.sessionOwner,
        allowAccountSwitch: options.allowAccountSwitch,
        forkSession: options.forkSession,
        outputFormat: options.outputFormat,
      })
      if (!resumeOwnerCheck.allowed) {
        return { messages: [] }
      }

      // Handle resumeSessionAt feature
      if (options.resumeSessionAt) {
        const index = result.messages.findIndex(
          m => m.uuid === options.resumeSessionAt,
        )
        if (index < 0) {
          emitLoadError(
            `No message found with message.uuid of: ${options.resumeSessionAt}`,
            options.outputFormat,
          )
          gracefulShutdownSync(1)
          return { messages: [] }
        }

        result.messages = index >= 0 ? result.messages.slice(0, index + 1) : []
      }

      // Match coordinator mode to the resumed session's mode.
      // Incomplete lazy module → sync env without matchSessionMode.
      if (feature('COORDINATOR_MODE')) {
        const coordinatorMod = getCoordinatorModeModule()
        const warning = coordinatorMod
          ? coordinatorMod.matchSessionMode(result.mode)
          : syncCoordinatorModeEnvFromSession(result.mode)
        if (warning) {
          process.stderr.write(warning + '\n')
          // Refresh agent definitions to reflect the mode switch
          const { getAgentDefinitionsWithOverrides, getActiveAgentsFromList } =
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            require('src/tools/AgentTool/loadAgentsDir.js') as typeof import('src/tools/AgentTool/loadAgentsDir.js')
          getAgentDefinitionsWithOverrides.cache.clear?.()
          const freshAgentDefs = await getAgentDefinitionsWithOverrides(
            getCwd(),
          )

          setAppState(prev => ({
            ...prev,
            agentDefinitions: {
              ...freshAgentDefs,
              allAgents: freshAgentDefs.allAgents,
              activeAgents: getActiveAgentsFromList(freshAgentDefs.allAgents),
            },
          }))
        }
      }

      // Reuse the resumed session's ID
      if (!options.forkSession && result.sessionId) {
        switchSession(
          asSessionId(result.sessionId),
          result.fullPath ? dirname(result.fullPath) : null,
          'resume',
        )
        if (persistSession) {
          await resetSessionFilePointer()
        }
      }
      restoreSessionStateFromLog(result, setAppState)
      applyPrintGatewayResumedSessionModel(result, setAppState)
      const planModeOnResume = applyPrintPlanModeResume(
        setAppState,
        restored,
        options,
        result.messages,
      )

      // Restore session metadata so it's re-appended on exit via reAppendSessionMetadata
      restoreSessionMetadata(
        options.forkSession
          ? { ...result, worktreeSession: undefined }
          : {
              ...result,
              ...(resumeOwnerCheck.sessionOwner
                ? { sessionOwner: resumeOwnerCheck.sessionOwner }
                : {}),
            },
      )

      // densable e_t(worktreeSession) + E$e: print/SDK --resume rehydrate
      // worktree session for ExitWorktree (#21).
      if (!options.forkSession) {
        try {
          restoreWorktreeForResume(result.worktreeSession)
          if (result.worktreeSession && SandboxManager.isSandboxingEnabled()) {
            SandboxManager.refreshConfig()
          }
        } catch (error) {
          logError(error)
        }
        if (persistSession && result.sessionId) {
          adoptResumedSessionFile()
          if (resumeOwnerCheck.switchedToOwner) {
            saveSessionOwner(
              result.sessionId,
              resumeOwnerCheck.switchedToOwner,
              result.fullPath,
            )
          }
        }
      }

      // Write mode entry for the resumed session — align sessionRestore:
      // result.mode ?? env; do not skip when coordinator module is null.
      if (feature('COORDINATOR_MODE')) {
        const { isCoordinatorModeEnvEnabled } =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('../../utils/residualFinalEnvGates.js') as typeof import('../../utils/residualFinalEnvGates.js')
        saveMode(
          result.mode ??
            (isCoordinatorModeEnvEnabled() ? 'coordinator' : 'normal'),
        )
      }

      // Official 2.1.325 #2316: reconcile Code Mode state on --resume and
      // skip auto-resuming an interrupted turn when the session ended mid-script.
      const resumeCodeModePlan = planCodeModeFromSession({
        replMode: (result as { replMode?: boolean }).replMode,
        sessionId: result.sessionId ?? getSessionId(),
        headless: true,
        withinSession: false,
        source: 'store',
        messages: result.messages,
      })
      if (resumeCodeModePlan.refused) {
        emitLoadError(resumeCodeModePlan.refused, options.outputFormat)
        gracefulShutdownSync(1)
        return { messages: [] }
      }
      applyCodeModePlan(resumeCodeModePlan)

      const missingEarlierMessagesNotice =
        maybeEmitMissingEarlierMessagesNotice(
          result as {
            messages: Message[]
            readTruncated?: boolean
            cutOffAt?: string
          },
          options.outputFormat,
        )

      const rewindCut = getLoadedRewindCut(result.fullPath ?? result.sessionId)
      return {
        messages: result.messages,
        turnInterruptionState: result.turnInterruptionState,
        agentSetting: result.agentSetting,
        planModeOnResume,
        deferredToolUse: result.deferredToolUse,
        overdueSessionStartHooks: result.overdueSessionStartHooks,
        ...(rewindCut !== undefined ? { rewindCut } : {}),
        ...(resumeOwnerCheck.sessionOwner
          ? { sessionOwner: resumeOwnerCheck.sessionOwner }
          : {}),
        ...(missingEarlierMessagesNotice
          ? { missingEarlierMessagesNotice }
          : {}),
        ...(resumeCodeModePlan.waitForNextPrompt
          ? { codeModeWaitForNextPrompt: true }
          : {}),
        ...(resumeCodeModePlan.switched ? { codeModeSwitched: true } : {}),
      }
    } catch (error) {
      logError(error)
      const errorMessage =
        error instanceof Error
          ? `Failed to resume session: ${error.message}`
          : 'Failed to resume session with --print mode'
      emitLoadError(errorMessage, options.outputFormat)
      gracefulShutdownSync(1)
      return { messages: [] }
    }
  }

  // Join the SessionStart hooks promise kicked in main.tsx (or run fresh if
  // it wasn't kicked — e.g. --continue with no prior session falls through
  // here with sessionStartHooksPromise undefined because main.tsx guards on continue)
  return {
    messages: await (options.sessionStartHooksPromise ??
      processSessionStartHooks('startup')),
  }
}

function createHeadlessSep2663Binding(
  meta: Sep2663TaskSidecarMeta,
  getMcpClients: () => readonly MCPServerConnection[],
): RestoredMcpTaskBinding | undefined {
  const server = getMcpClients().find(
    c => c.type === 'connected' && c.name === meta.serverName,
  )
  if (!server || server.type !== 'connected') {
    return undefined
  }
  const rawClient = server.client as unknown as {
    request: (
      req: { method: string; params?: Record<string, unknown> },
      opts?: { signal?: AbortSignal },
    ) => Promise<Record<string, unknown>>
  }
  const intervalMs = Math.max(50, meta.pollIntervalMs ?? 2000)
  return {
    async pollToCompletion(signal: AbortSignal) {
      while (!signal.aborted) {
        if (
          meta.ttlExpiresAt !== undefined &&
          Date.now() >= meta.ttlExpiresAt
        ) {
          return {
            status: 'failed' as const,
            statusMessage: `MCP task ${meta.mcpTaskId} expired before completion`,
          }
        }
        const statusRes = await rawClient.request(
          {
            method: 'tasks/get',
            params: { taskId: meta.mcpTaskId },
          },
          { signal },
        )
        const st = String(statusRes?.status ?? '')
        if (st === 'completed') {
          const resultRes = await rawClient.request(
            {
              method: 'tasks/result',
              params: { taskId: meta.mcpTaskId },
            },
            { signal },
          )
          const content = Array.isArray(resultRes?.content)
            ? (resultRes.content as Array<{ type?: string; text?: string }>)
            : []
          const textParts = content
            .filter(
              (b): b is { type: 'text'; text: string } =>
                b?.type === 'text' && typeof b.text === 'string',
            )
            .map(b => b.text)
          return {
            status: 'completed' as const,
            resultText: textParts.length > 0 ? textParts.join('\n') : undefined,
            statusMessage:
              typeof statusRes?.statusMessage === 'string'
                ? statusRes.statusMessage
                : undefined,
          }
        }
        if (st === 'failed' || st === 'cancelled') {
          return {
            status: 'failed' as const,
            statusMessage:
              typeof statusRes?.statusMessage === 'string'
                ? statusRes.statusMessage
                : `MCP task ${meta.mcpTaskId} ${st}`,
          }
        }
        await new Promise<void>(resolve => {
          if (signal.aborted) {
            resolve()
            return
          }
          const onAbort = () => {
            clearTimeout(timer)
            resolve()
          }
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort)
            resolve()
          }, intervalMs)
          timer.unref?.()
          signal.addEventListener('abort', onAbort, { once: true })
        })
      }
      return {
        status: 'failed' as const,
        statusMessage: 'MCP task polling aborted',
      }
    },
  }
}

/**
 * Official 2.1.325 #1717: headless `--resume` / `--continue` restoration for
 * persisted SEP-2663 MCP task sidecars.
 */
export async function restoreHeadlessSep2663Tasks(params: {
  sessionId: string
  projectDir?: string
  setAppState: (f: (prevState: AppState) => AppState) => void
  getMcpClients: () => readonly MCPServerConnection[]
  bindingFactory?: (
    meta: Sep2663TaskSidecarMeta,
  ) =>
    | RestoredMcpTaskBinding
    | Promise<RestoredMcpTaskBinding | undefined>
    | undefined
  onNotify?: (notification: {
    taskId: string
    serverName: string
    toolName: string
    status: 'completed' | 'failed'
    resultText?: string
    statusMessage?: string
  }) => void
}): Promise<{ restoredTaskIds: string[]; skippedTaskIds: string[] }> {
  const metas = await readPersistedSep2663TaskMetas(
    params.sessionId,
    params.projectDir,
  )
  if (metas.length === 0) {
    return { restoredTaskIds: [], skippedTaskIds: [] }
  }
  const sep2663Metas = metas.filter(m => m.protocol === 'sep2663')
  const skippedLegacy = metas
    .filter(m => m.protocol !== 'sep2663')
    .map(m => m.taskId)
  if (sep2663Metas.length === 0) {
    return { restoredTaskIds: [], skippedTaskIds: skippedLegacy }
  }
  const res = await restoreSep2663Tasks({
    metas: sep2663Metas,
    setAppState: params.setAppState,
    sidecarSessionId: params.sessionId,
    sidecarProjectDir: params.projectDir,
    bindingFactory:
      params.bindingFactory ??
      (meta => createHeadlessSep2663Binding(meta, params.getMcpClients)),
    onNotify:
      params.onNotify ??
      (n => {
        const summary =
          n.status === 'completed'
            ? `MCP task ${n.serverName}/${n.toolName} completed`
            : `MCP task ${n.serverName}/${n.toolName} failed`
        const body = n.resultText ?? n.statusMessage ?? ''
        const xml = `<task-notification>\n<task-id>${n.taskId}</task-id>\n<status>${n.status}</status>\n<summary>${summary}</summary>${body ? `\n<result>${body}</result>` : ''}\n</task-notification>`
        enqueuePendingNotification({
          value: xml,
          mode: 'task-notification',
        })
      }),
  })
  return {
    restoredTaskIds: res.restoredTaskIds,
    skippedTaskIds: [...skippedLegacy, ...res.skippedTaskIds],
  }
}

export function getStructuredIO(
  inputPrompt: string | AsyncIterable<string>,
  options: {
    sdkUrl: string | undefined
    replayUserMessages?: boolean
  },
): StructuredIO {
  let inputStream: AsyncIterable<string>
  if (typeof inputPrompt === 'string') {
    if (inputPrompt.trim() !== '') {
      // Normalize to a streaming input.
      inputStream = fromArray([
        jsonStringify({
          type: 'user',
          content: inputPrompt,
          uuid: '',
          session_id: '',
          message: {
            role: 'user',
            content: inputPrompt,
          },
          parent_tool_use_id: null,
        } satisfies SDKUserMessage),
      ])
    } else {
      // Empty string - create empty stream
      inputStream = fromArray([])
    }
  } else {
    inputStream = inputPrompt
  }

  // Use RemoteIO if sdkUrl is provided, otherwise use regular StructuredIO
  return options.sdkUrl
    ? new RemoteIO(options.sdkUrl, inputStream, options.replayUserMessages)
    : new StructuredIO(inputStream, options.replayUserMessages)
}

// ---------------------------------------------------------------------------
// Official 2.1.341 (#210): Hydrate readFileState on `claude -p --resume` so
// FileEditTool never refuses edits to unchanged files after resume.
// ---------------------------------------------------------------------------

let _filesPlacedByNameRead: ReadonlySet<string> = new Set()

export function filesPlacedByNameRead(): ReadonlySet<string> {
  return _filesPlacedByNameRead
}

export function setFilesPlacedByNameRead(paths: Iterable<string>): void {
  _filesPlacedByNameRead = new Set(paths)
}

/**
 * Refresh `timestamp` on resumed `readFileState` entries whose on-disk content
 * matches the recorded read snapshot (unchanged files), so `FileEditTool`
 * mtime checks never falsely report "file modified since read" after resume.
 */
export function hydrateResumedReadFileStateForUnchangedFiles(
  readFileState: {
    keys(): Iterable<string>
    get(key: string):
      | {
          content: string
          timestamp: number
          offset?: number
          limit?: number
          isPartialView?: boolean
        }
      | undefined
    set(
      key: string,
      value: {
        content: string
        timestamp: number
        offset?: number
        limit?: number
        isPartialView?: boolean
      },
    ): void
  },
  deps?: {
    statMtimeMs?: (path: string) => number | undefined
    readFileUtf8?: (path: string) => string | undefined
  },
): string[] {
  const hydrated: string[] = []
  const statMtimeMs =
    deps?.statMtimeMs ??
    ((p: string) => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fs = require('fs') as typeof import('fs')
        return fs.statSync(p).mtimeMs
      } catch {
        return undefined
      }
    })
  const readFileUtf8 =
    deps?.readFileUtf8 ??
    ((p: string) => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const fs = require('fs') as typeof import('fs')
        return fs.readFileSync(p, 'utf8')
      } catch {
        return undefined
      }
    })

  for (const filePath of readFileState.keys()) {
    const entry = readFileState.get(filePath)
    if (!entry) continue
    const diskMtime = statMtimeMs(filePath)
    if (diskMtime === undefined) continue
    if (diskMtime > entry.timestamp) {
      const diskContent = readFileUtf8(filePath)
      if (diskContent !== undefined && diskContent === entry.content) {
        readFileState.set(filePath, {
          ...entry,
          timestamp: Math.ceil(diskMtime),
        })
        hydrated.push(filePath)
      }
    } else {
      hydrated.push(filePath)
    }
  }
  setFilesPlacedByNameRead(hydrated)
  return hydrated
}

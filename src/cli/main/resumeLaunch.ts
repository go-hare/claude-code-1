import { feature } from 'bun:bundle'
import type { AgentColorName } from 'src/tools/AgentTool/agentColorManager.js'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import chalk from 'chalk'
import { resolve } from 'path'
import {
  getMainLoopModelOverride,
  getOriginalCwd,
  getSessionId,
} from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import { launchResumeChooser } from '../../dialogLaunchers.js'
import { exitWithError, renderAndRun } from '../../interactiveHelpers.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import type { DownloadResult } from '../../services/api/filesApi.js'
import {
  applyCodeModePlan,
  planCodeModeFromSession,
} from '../../services/codeMode/executor.js'
import type { MCPServerConnection } from '../../services/mcp/types.js'
import {
  isRemotePolicyAllowed,
  waitForPolicyLimitsToLoad,
} from '../../services/policyLimits/index.js'
import type { AppState } from '../../state/AppStateStore.js'
import type { LogOption } from '../../types/logs.js'
import type { Message as MessageType } from '../../types/message.js'
import { count } from '../../utils/array.js'
import { isClaudeAISubscriber } from '../../utils/auth.js'
import { detectConcurrentOpenSessionNotice } from '../../utils/concurrentSessions.js'
import { loadConversationForResume } from '../../utils/conversationRecovery.js'
import { getCwd } from '../../utils/cwd.js'
import { buildDeepLinkBanner } from '../../utils/deepLink/banner.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { errorMessage, isENOENT } from '../../utils/errors.js'
import { getWorktreePaths } from '../../utils/getWorktreePaths.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'
import { logError } from '../../utils/log.js'
import {
  evaluateSessionOwnerMismatch,
  type SessionOwnerInfo,
} from '../../utils/accountSwitch.js'
import { resolveResumedSessionModelForGateway } from '../../utils/model/model.js'
import { isCustomAnthropicBaseUrlProxy } from '../../utils/model/providers.js'
import { createSystemMessage } from '../../utils/messages.js'
import { ensurePluginAgentLoadedForResume } from '../../utils/plugins/refresh.js'
import {
  type ProcessedResume,
  processResumedConversation,
} from '../../utils/sessionRestore.js'
import type { processSessionStartHooks } from '../../utils/sessionStart.js'
import {
  getSessionIdFromLog,
  loadTranscriptFromFile,
  saveMode,
  searchSessionsByCustomTitle,
} from '../../utils/sessionStorage.js'
import { getLoadedSessionOwner } from '../../utils/sessionStorage/transcriptLoader.js'
import {
  resolveCurrentSessionOwner,
  resolveExpiredClaudeAiFallbackState,
} from '../../utils/sessionStorage/transcriptWriter.js'
import { profileCheckpoint } from '../../utils/startupProfiler.js'
import type { ThinkingConfig } from '../../utils/thinking.js'
import { validateUuid } from '../../utils/uuid.js'
import {
  isCoordinatorModeEnv,
  maybeActivateBrief,
  maybeActivateProactive,
} from '../mainBootstrap.js'
import type { ReplHandoffLauncher } from './agentsHandoff.js'
import { restorePersistedSep2663TasksOnResume } from './sep2663Resume.js'
import type {
  InteractiveRenderHandles,
  MainResumeContext,
  MainSessionConfig,
  ParsedCloudLaunch,
  RootCliOptions,
  StartupNotification,
} from './types.js'

async function prepareResumeContextWithPluginAgent(
  resumedAgentName: string | undefined,
  baseContext: MainResumeContext,
): Promise<MainResumeContext> {
  const updatedAgentDefs = await ensurePluginAgentLoadedForResume({
    resumedAgentName,
    mainThreadAgentDefinition: baseContext.mainThreadAgentDefinition,
    agentDefinitions: baseContext.agentDefinitions,
    cliAgents: baseContext.cliAgents,
    cwd: baseContext.currentCwd,
  })
  if (updatedAgentDefs === baseContext.agentDefinitions) {
    return baseContext
  }
  return {
    ...baseContext,
    agentDefinitions: updatedAgentDefs,
    initialState: {
      ...baseContext.initialState,
      agentDefinitions: updatedAgentDefs,
    },
  }
}

export function applyGatewayResumedSessionModel(
  result: {
    sessionModel?: string | null
    model?: string | null
    messages?: MessageType[]
  },
  initialState: AppState | undefined,
): void {
  if (
    !initialState ||
    getMainLoopModelOverride() ||
    !isCustomAnthropicBaseUrlProxy()
  ) {
    return
  }
  let recordedModel = result.sessionModel ?? result.model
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
  const preserved = resolveResumedSessionModelForGateway(recordedModel)
  if (preserved) {
    initialState.mainLoopModel = preserved
  }
}

export async function enforceSessionOwnerOnResume(params: {
  root: InteractiveRenderHandles['root']
  result: unknown
  fallbackLog?: LogOption | null
  sessionId: string
  options: RootCliOptions
  isNonInteractiveSession: boolean
  initialNotifications: StartupNotification[]
}): Promise<boolean> {
  const {
    root,
    result,
    fallbackLog,
    sessionId,
    options,
    isNonInteractiveSession,
    initialNotifications,
  } = params
  const resultFullPath =
    (result as { fullPath?: string } | null | undefined)?.fullPath ??
    fallbackLog?.fullPath
  const recordedOwner =
    (result as { sessionOwner?: SessionOwnerInfo } | null | undefined)
      ?.sessionOwner ??
    (fallbackLog as { sessionOwner?: SessionOwnerInfo } | null | undefined)
      ?.sessionOwner ??
    getLoadedSessionOwner(resultFullPath) ??
    getLoadedSessionOwner(sessionId)
  if (!options.forkSession && !isNonInteractiveSession && sessionId) {
    try {
      const concurrentNotice =
        await detectConcurrentOpenSessionNotice(sessionId)
      if (concurrentNotice) {
        initialNotifications.push({
          key: `concurrent-resume-${sessionId}`,
          text: concurrentNotice,
          color: 'warning',
          priority: 'high',
        })
      }
    } catch {
      // Best-effort notice — never block resume
    }
  }
  if (!recordedOwner || options.forkSession) {
    return true
  }
  const currentOwner = resolveCurrentSessionOwner()
  const { claudeAiLoginExpired, hasConfiguredApiKeyOrProfile } =
    resolveExpiredClaudeAiFallbackState()
  const ownerEval = evaluateSessionOwnerMismatch({
    sessionId,
    sessionOwner: recordedOwner,
    currentOwner,
    allowAccountSwitch: Boolean(options.allowAccountSwitch),
    claudeAiLoginExpired,
    hasConfiguredApiKeyOrProfile,
  })
  if (!ownerEval.mismatch || ownerEval.bypassed) {
    return true
  }
  if (isNonInteractiveSession) {
    await exitWithError(
      root,
      `${ownerEval.interactiveNotice}\n${ownerEval.printGuidance}`,
    )
    return false
  }
  if (process.env.NODE_ENV !== 'test' && currentOwner) {
    const { promptAccountSwitchDialog } = await import(
      '../../components/AccountSwitchDialog.js'
    )
    const choice = await promptAccountSwitchDialog(root, {
      sessionId,
      sessionOwner: recordedOwner,
      currentOwner,
    })
    if (choice === 'exit') {
      await exitWithError(root, ownerEval.forkGuidance)
      return false
    }
    if (choice === 'change-login') {
      await exitWithError(
        root,
        `Run \`claude /login\` to switch accounts, or ${ownerEval.forkGuidance}`,
      )
      return false
    }
    return true
  }
  initialNotifications.push({
    key: 'session-owner-mismatch',
    text: `${ownerEval.interactiveNotice} ${ownerEval.forkGuidance}`,
    color: 'warning',
    priority: 'high',
  })
  return true
}

export async function launchContinueSession(params: {
  options: RootCliOptions
  handles: InteractiveRenderHandles
  isNonInteractiveSession: boolean
  initialNotifications: StartupNotification[]
  rebuildToolsForCodeModeSwitch: () => Promise<void>
  resumeContext: MainResumeContext
  sessionConfig: MainSessionConfig
  mainThreadAgentDefinition: AgentDefinition | undefined
  handoffLauncher: ReplHandoffLauncher
}): Promise<void> {
  const {
    options,
    handles: { root, getFpsMetrics, stats },
    isNonInteractiveSession,
    initialNotifications,
    rebuildToolsForCodeModeSwitch,
    resumeContext,
    sessionConfig,
    handoffLauncher: { launchReplWithAgentsHandoff },
  } = params
  let mainThreadAgentDefinition = params.mainThreadAgentDefinition

  // Continue the most recent conversation directly
  let resumeSucceeded = false
  try {
    const resumeStart = performance.now()

    // Clear stale caches before resuming to ensure fresh file/skill discovery
    const { clearSessionCaches } = await import(
      '../../commands/clear/caches.js'
    )
    clearSessionCaches()

    // densable p1e(..., {forkSession, replyOnResume})
    const result = await loadConversationForResume(
      undefined /* sessionId */,
      undefined /* sourceFile */,
      {
        replyOnResume: !!options.replyOnResume,
        forkSession: !!options.forkSession,
      },
    )
    if (!result) {
      logEvent('tengu_continue', {
        success: false,
      })
      await exitWithError(root, 'No conversation found to continue')
      return
    }

    // Official 2.1.339 (#2, #3) + 2.1.341 (#251): Check session owner before
    // continuing a resumed session on a different account/org/API key.
    const ownerAllowed = await enforceSessionOwnerOnResume({
      root,
      result,
      sessionId: (result as { sessionId?: string }).sessionId ?? getSessionId(),
      options,
      isNonInteractiveSession,
      initialNotifications,
    })
    if (!ownerAllowed) {
      return
    }

    // Official 2.1.323 #1964 & 2.1.325 #2316: reconcile Code Mode state
    // with resumed session, and wait for the next user prompt if it ended mid-script.
    const continueCodeModePlan = planCodeModeFromSession(
      {
        replMode: (result as { replMode?: boolean }).replMode,
        sessionId:
          (result as { sessionId?: string }).sessionId ?? getSessionId(),
        headless: isNonInteractiveSession,
        withinSession: false,
        messages: result.messages,
      },
      notice => {
        initialNotifications.push({
          key: 'code-mode-resume-notice',
          text: notice,
          color: 'warning',
          priority: 'high',
        })
      },
    )
    // Official 2.1.339 (#60): When resuming a Code Mode session while Code Mode
    // is off, move permanently onto ordinary tools instead of refusing unless
    // strict policy explicitly forbids it.
    if (continueCodeModePlan.refused) {
      const isCodeModeOffRefusal = /resumed only with Code Mode on/i.test(
        continueCodeModePlan.refused,
      )
      if (isCodeModeOffRefusal) {
        initialNotifications.push({
          key: 'code-mode-resume-downgrade',
          text: 'Code Mode is off; this session has moved to ordinary tools.',
          color: 'warning',
          priority: 'high',
        })
        await rebuildToolsForCodeModeSwitch()
      } else {
        await exitWithError(root, continueCodeModePlan.refused)
        return
      }
    } else {
      applyCodeModePlan(continueCodeModePlan)
      if (continueCodeModePlan.switched) {
        await rebuildToolsForCodeModeSwitch()
      }
    }
    const skipAutoResumeForCodeModeContinue =
      continueCodeModePlan.waitForNextPrompt === true

    const loaded = await processResumedConversation(
      result,
      {
        forkSession: !!options.forkSession,
        transcriptPath: result.fullPath,
        replyOnResume: skipAutoResumeForCodeModeContinue
          ? false
          : !!options.replyOnResume,
        continueRequested: true,
      },
      await prepareResumeContextWithPluginAgent(
        result.agentSetting,
        skipAutoResumeForCodeModeContinue &&
          resumeContext.initialState.initialMessage &&
          'replay' in resumeContext.initialState.initialMessage
          ? {
              ...resumeContext,
              initialState: {
                ...resumeContext.initialState,
                initialMessage: null,
              },
            }
          : resumeContext,
      ),
    )
    if (!options.forkSession) {
      const { restoreSessionTaskListId } = await import('../../utils/tasks.js')
      await restoreSessionTaskListId(getSessionId())
    }

    if (loaded.restoredAgentDef) {
      mainThreadAgentDefinition = loaded.restoredAgentDef
    }
    // Official 2.1.345 (#308): Behind an ANTHROPIC_BASE_URL gateway, preserve
    // the resumed session's recorded gateway model ID verbatim.
    applyGatewayResumedSessionModel(result, loaded.initialState)

    maybeActivateProactive(options)
    maybeActivateBrief(options)

    logEvent('tengu_continue', {
      success: true,
      resume_duration_ms: Math.round(performance.now() - resumeStart),
    })
    resumeSucceeded = true

    await launchReplWithAgentsHandoff(
      root,
      {
        getFpsMetrics,
        stats,
        initialState: loaded.initialState,
      },
      {
        ...sessionConfig,
        mainThreadAgentDefinition:
          loaded.restoredAgentDef ?? mainThreadAgentDefinition,
        initialMessages: loaded.messages,
        initialFileHistorySnapshots: loaded.fileHistorySnapshots,
        initialContentReplacements: loaded.contentReplacements,
        initialAgentName: loaded.agentName,
        initialAgentColor: loaded.agentColor,
      },
      renderAndRun,
    )
  } catch (error) {
    if (!resumeSucceeded) {
      logEvent('tengu_continue', {
        success: false,
      })
    }
    logError(error)
    process.exit(1)
  }
}

export async function launchResumeLikeSession(params: {
  options: RootCliOptions
  prompt: string | undefined
  remote: string | null
  teleport: string | true | null
  cloudLaunch: ParsedCloudLaunch
  handles: InteractiveRenderHandles
  isNonInteractiveSession: boolean
  initialState: AppState
  initialNotifications: StartupNotification[]
  rebuildToolsForCodeModeSwitch: () => Promise<void>
  resumeContext: MainResumeContext
  sessionConfig: MainSessionConfig
  debug: boolean
  debugToStderr: boolean
  commands: Command[]
  ide: boolean
  mainThreadAgentDefinition: AgentDefinition | undefined
  disableSlashCommands: boolean
  thinkingConfig: ThinkingConfig
  fileDownloadPromise: Promise<DownloadResult[]> | undefined
  mcpClients: MCPServerConnection[]
  mcpPromise: Promise<{ clients: MCPServerConnection[] }>
  handoffLauncher: ReplHandoffLauncher
}): Promise<void> {
  const {
    options,
    prompt,
    remote,
    teleport,
    cloudLaunch,
    handles,
    isNonInteractiveSession,
    initialState,
    initialNotifications,
    rebuildToolsForCodeModeSwitch,
    resumeContext,
    sessionConfig,
    debug,
    debugToStderr,
    commands,
    ide,
    disableSlashCommands,
    thinkingConfig,
    fileDownloadPromise,
    mcpClients,
    mcpPromise,
    handoffLauncher,
  } = params
  const { root, getFpsMetrics, stats } = handles
  const { handleAgentsHandoffResult, launchReplWithAgentsHandoff } =
    handoffLauncher
  let mainThreadAgentDefinition = params.mainThreadAgentDefinition

  // Clear stale caches before resuming to ensure fresh file/skill discovery
  const { clearSessionCaches } = await import('../../commands/clear/caches.js')
  clearSessionCaches()

  let messages: MessageType[] | null = null
  let processedResume: ProcessedResume | undefined

  let maybeSessionId = validateUuid(options.resume)
  let searchTerm: string | undefined
  // Store full LogOption when found by custom title (for cross-worktree resume)
  let matchedLog: LogOption | null = null
  // PR filter for --from-pr flag
  let filterByPr: boolean | number | string | undefined

  // Handle --from-pr flag
  if (options.fromPr) {
    if (options.fromPr === true) {
      filterByPr = true
    } else if (typeof options.fromPr === 'string') {
      filterByPr = options.fromPr
    }
  }

  // If resume value is not a UUID, try exact match by custom title first
  if (options.resume && typeof options.resume === 'string' && !maybeSessionId) {
    const trimmedValue = options.resume.trim()
    if (trimmedValue) {
      const matches = await searchSessionsByCustomTitle(trimmedValue, {
        exact: true,
      })

      if (matches.length === 1) {
        matchedLog = matches[0]!
        maybeSessionId = getSessionIdFromLog(matchedLog) ?? null
      } else {
        searchTerm = trimmedValue
      }
    }
  }

  // Official 2.1.325 #2347 & 2.1.335 #6 (`chunk-cezrhbnw.js@34093`):
  // `--desktop` first checks platform support (macOS, Windows x64/arm64, or local
  // Linux desktop — not WSL, Docker, or SSH), then requires a Claude account sign-in.
  if (options.desktop) {
    const { DESKTOP_UNSUPPORTED_PLATFORM_ERROR, isDesktopSupportedPlatform } =
      await import('../../commands/desktop/index.js')
    if (!isDesktopSupportedPlatform()) {
      await exitWithError(root, DESKTOP_UNSUPPORTED_PLATFORM_ERROR, () =>
        gracefulShutdown(1),
      )
      return
    }
    if (!isClaudeAISubscriber()) {
      const { formatDesktopSignInError } = await import(
        '../../components/DesktopHandoff.js'
      )
      await exitWithError(root, formatDesktopSignInError(), () =>
        gracefulShutdown(1),
      )
      return
    }
    const { openCurrentSessionInDesktop } = await import(
      '../../utils/desktopDeepLink.js'
    )
    const desktopResult = await openCurrentSessionInDesktop()
    if (!desktopResult.success) {
      await exitWithError(
        root,
        desktopResult.error ?? 'Failed to open Claude Desktop',
        () => gracefulShutdown(1),
      )
      return
    }
    await gracefulShutdown(0, 'other')
    return
  }

  // --remote and --teleport both create/resume Claude Code Web (CCR) sessions.
  // Remote Control (--rc) is a separate feature gated in initReplBridge.ts.
  if (remote !== null || teleport) {
    await waitForPolicyLimitsToLoad()
    if (!isRemotePolicyAllowed('allow_remote_sessions')) {
      await exitWithError(
        root,
        "Error: Remote sessions are disabled by your organization's policy.",
        () => gracefulShutdown(1),
      )
      return
    }
  }

  if (remote !== null) {
    const { launchInteractiveCloudSession } = await import(
      './remoteAndSshLaunch.js'
    )
    await launchInteractiveCloudSession({
      remote,
      cloudLaunch,
      prompt,
      handles,
      initialState,
      debug,
      debugToStderr,
      commands,
      ide,
      mainThreadAgentDefinition,
      disableSlashCommands,
      thinkingConfig,
      handoffLauncher,
    })
    return
  } else if (teleport) {
    const { loadTeleportSessionMessages } = await import(
      './remoteAndSshLaunch.js'
    )
    messages = await loadTeleportSessionMessages({ teleport, root })
  }

  if (process.env.USER_TYPE === 'ant') {
    if (
      options.resume &&
      typeof options.resume === 'string' &&
      !maybeSessionId
    ) {
      const resolvedPath = resolve(options.resume)
      try {
        const resumeStart = performance.now()
        let logOption
        try {
          logOption = await loadTranscriptFromFile(resolvedPath)
        } catch (error) {
          if (!isENOENT(error)) throw error
        }
        if (logOption) {
          const result = await loadConversationForResume(
            logOption,
            undefined /* sourceFile */,
            {
              forkSession: !!options.forkSession,
            },
          )
          if (result) {
            const ownerAllowed = await enforceSessionOwnerOnResume({
              root,
              result,
              fallbackLog: logOption,
              sessionId:
                (result as { sessionId?: string }).sessionId ?? getSessionId(),
              options,
              isNonInteractiveSession,
              initialNotifications,
            })
            if (!ownerAllowed) {
              return
            }
            const fileResumeCodeModePlan = planCodeModeFromSession(
              {
                replMode: (result as { replMode?: boolean }).replMode,
                sessionId:
                  (result as { sessionId?: string }).sessionId ??
                  getSessionId(),
                headless: isNonInteractiveSession,
                withinSession: false,
                messages: result.messages,
              },
              notice => {
                initialNotifications.push({
                  key: 'code-mode-resume-notice',
                  text: notice,
                  color: 'warning',
                  priority: 'high',
                })
              },
            )
            if (fileResumeCodeModePlan.refused) {
              await exitWithError(root, fileResumeCodeModePlan.refused)
              return
            }
            applyCodeModePlan(fileResumeCodeModePlan)
            if (fileResumeCodeModePlan.switched) {
              await rebuildToolsForCodeModeSwitch()
            }
            const skipAutoResumeForFileCodeMode =
              fileResumeCodeModePlan.waitForNextPrompt === true

            processedResume = await processResumedConversation(
              result,
              {
                forkSession: !!options.forkSession,
                transcriptPath: result.fullPath,
                ...(skipAutoResumeForFileCodeMode
                  ? { replyOnResume: false }
                  : {}),
              },
              await prepareResumeContextWithPluginAgent(
                result.agentSetting,
                skipAutoResumeForFileCodeMode &&
                  resumeContext.initialState.initialMessage &&
                  'replay' in resumeContext.initialState.initialMessage
                  ? {
                      ...resumeContext,
                      initialState: {
                        ...resumeContext.initialState,
                        initialMessage: null,
                      },
                    }
                  : resumeContext,
              ),
            )
            if (!options.forkSession) {
              const { restoreSessionTaskListId } = await import(
                '../../utils/tasks.js'
              )
              await restoreSessionTaskListId(getSessionId())
            }
            if (processedResume.restoredAgentDef) {
              mainThreadAgentDefinition = processedResume.restoredAgentDef
            }
            applyGatewayResumedSessionModel(
              result,
              processedResume.initialState,
            )
            logEvent('tengu_session_resumed', {
              entrypoint:
                'file' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              success: true,
              resume_duration_ms: Math.round(performance.now() - resumeStart),
            })
          } else {
            logEvent('tengu_session_resumed', {
              entrypoint:
                'file' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              success: false,
            })
          }
        }
      } catch (error) {
        logEvent('tengu_session_resumed', {
          entrypoint:
            'file' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          success: false,
        })
        logError(error)
        await exitWithError(
          root,
          `Unable to load transcript from file: ${options.resume}`,
          () => gracefulShutdown(1),
        )
      }
    }
  }

  // If not loaded as a file, try as session ID
  if (maybeSessionId) {
    const sessionId = maybeSessionId
    try {
      const resumeStart = performance.now()
      // densable p1e(sid, ..., {forkSession, replyOnResume})
      const result = await loadConversationForResume(
        matchedLog ?? sessionId,
        undefined,
        {
          replyOnResume: !!options.replyOnResume,
          forkSession: !!options.forkSession,
        },
      )

      if (!result) {
        logEvent('tengu_session_resumed', {
          entrypoint:
            'cli_flag' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          success: false,
        })
        await exitWithError(
          root,
          `No conversation found with session ID: ${sessionId}`,
        )
        return
      }

      const ownerAllowed = await enforceSessionOwnerOnResume({
        root,
        result,
        fallbackLog: matchedLog,
        sessionId,
        options,
        isNonInteractiveSession,
        initialNotifications,
      })
      if (!ownerAllowed) {
        return
      }

      const resumeCodeModePlan = planCodeModeFromSession(
        {
          replMode: (result as { replMode?: boolean }).replMode,
          sessionId,
          headless: isNonInteractiveSession,
          withinSession: false,
          messages: result.messages,
        },
        notice => {
          initialNotifications.push({
            key: 'code-mode-resume-notice',
            text: notice,
            color: 'warning',
            priority: 'high',
          })
        },
      )
      if (resumeCodeModePlan.refused) {
        await exitWithError(root, resumeCodeModePlan.refused)
        return
      }
      applyCodeModePlan(resumeCodeModePlan)
      if (resumeCodeModePlan.switched) {
        await rebuildToolsForCodeModeSwitch()
      }
      const skipAutoResumeForCodeMode =
        resumeCodeModePlan.waitForNextPrompt === true

      const fullPath = matchedLog?.fullPath ?? result.fullPath
      processedResume = await processResumedConversation(
        result,
        {
          forkSession: !!options.forkSession,
          sessionIdOverride: sessionId,
          transcriptPath: fullPath,
          replyOnResume: skipAutoResumeForCodeMode
            ? false
            : !!options.replyOnResume,
        },
        await prepareResumeContextWithPluginAgent(
          result.agentSetting,
          skipAutoResumeForCodeMode &&
            resumeContext.initialState.initialMessage &&
            'replay' in resumeContext.initialState.initialMessage
            ? {
                ...resumeContext,
                initialState: {
                  ...resumeContext.initialState,
                  initialMessage: null,
                },
              }
            : resumeContext,
        ),
      )
      if (!options.forkSession) {
        const { restoreSessionTaskListId } = await import(
          '../../utils/tasks.js'
        )
        await restoreSessionTaskListId(getSessionId())
      }

      if (processedResume.restoredAgentDef) {
        mainThreadAgentDefinition = processedResume.restoredAgentDef
      }
      applyGatewayResumedSessionModel(result, processedResume.initialState)
      logEvent('tengu_session_resumed', {
        entrypoint:
          'cli_flag' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        success: true,
        resume_duration_ms: Math.round(performance.now() - resumeStart),
      })
    } catch (error) {
      logEvent('tengu_session_resumed', {
        entrypoint:
          'cli_flag' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        success: false,
      })
      logError(error)
      await exitWithError(root, `Failed to resume session ${sessionId}`)
    }
  }

  // Await file downloads before rendering REPL (files must be available)
  if (fileDownloadPromise) {
    try {
      const results = await fileDownloadPromise
      const failedCount = count(results, r => !r.success)
      if (failedCount > 0) {
        process.stderr.write(
          chalk.yellow(
            `Warning: ${failedCount}/${results.length} file(s) failed to download.\n`,
          ),
        )
      }
    } catch (error) {
      await exitWithError(
        root,
        `Error downloading files: ${errorMessage(error)}`,
      )
      return
    }
  }

  // If we have a processed resume or teleport messages, render the REPL
  const resumeData =
    processedResume ??
    (Array.isArray(messages)
      ? {
          messages,
          fileHistorySnapshots: undefined,
          agentName: undefined,
          agentColor: undefined as AgentColorName | undefined,
          restoredAgentDef: mainThreadAgentDefinition,
          initialState,
          contentReplacements: undefined,
        }
      : undefined)
  if (resumeData) {
    maybeActivateProactive(options)
    maybeActivateBrief(options)

    const resumedSessionId = getSessionId()
    // #1717: Defer SEP-2663 MCP task restoration until REPL mounts with
    // live AppState (`setAppState`), instead of updating the dead local
    // `resumeData.initialState` snapshot before `launchRepl`.
    const resumeSep2663Tasks =
      !options.forkSession &&
      !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_MCP_TASKS)
        ? {
            sessionId: resumedSessionId,
            restore: ({
              setAppState: liveSetAppState,
              getMcpClients: getLiveClients,
            }: {
              setAppState: (updater: (prev: AppState) => AppState) => void
              getMcpClients: () => readonly MCPServerConnection[]
            }) =>
              restorePersistedSep2663TasksOnResume({
                sessionId: resumedSessionId,
                setAppState: liveSetAppState,
                getMcpClients: () => {
                  const live = getLiveClients()
                  return live.length > 0 ? live : mcpClients
                },
                mcpPromise,
              }),
          }
        : undefined

    await launchReplWithAgentsHandoff(
      root,
      {
        getFpsMetrics,
        stats,
        initialState: resumeData.initialState,
      },
      {
        ...sessionConfig,
        mainThreadAgentDefinition:
          resumeData.restoredAgentDef ?? mainThreadAgentDefinition,
        initialMessages: resumeData.messages,
        initialFileHistorySnapshots: resumeData.fileHistorySnapshots,
        initialContentReplacements: resumeData.contentReplacements,
        initialAgentName: resumeData.agentName,
        initialAgentColor: resumeData.agentColor,
        resumeSep2663Tasks,
      },
      renderAndRun,
    )
  } else {
    // Show interactive selector (includes same-repo worktrees)
    const resumeChooserResult = await launchResumeChooser(
      root,
      { getFpsMetrics, stats, initialState },
      getWorktreePaths(getOriginalCwd()),
      {
        ...sessionConfig,
        initialSearchQuery: searchTerm,
        forkSession: options.forkSession,
        allowAccountSwitch: Boolean(options.allowAccountSwitch),
        filterByPr,
      },
    )
    await handleAgentsHandoffResult(resumeChooserResult)
  }
}

export async function launchFreshReplSession(params: {
  options: RootCliOptions
  handles: InteractiveRenderHandles
  initialState: AppState
  sessionConfig: MainSessionConfig
  hooksPromise: ReturnType<typeof processSessionStartHooks> | null
  hookMessages: Awaited<ReturnType<typeof processSessionStartHooks>>
  handoffLauncher: ReplHandoffLauncher
}): Promise<void> {
  const {
    options,
    handles: { root, getFpsMetrics, stats },
    initialState,
    sessionConfig,
    hooksPromise,
    hookMessages,
    handoffLauncher: { launchReplWithAgentsHandoff },
  } = params

  // densable 2.1.289: defaultToAgentsView → mount Fleet (entryChannel default_home)
  // instead of REPL when fleet is enabled and not disableAgentView-gated.
  if (feature('BG_SESSIONS')) {
    const { getGlobalConfig } = await import('../../utils/config.js')
    const { getAgentViewDisabledReason, isBareLaunchArgv } = await import(
      '../../utils/residualUiEnvGates.js'
    )
    const { getInitialSettings } = await import(
      '../../utils/settings/settings.js'
    )
    const bareTtyLaunch =
      isBareLaunchArgv(process.argv.slice(2)) &&
      process.stdin.isTTY === true &&
      process.stdout.isTTY === true
    const wantAgentsHome =
      bareTtyLaunch && getGlobalConfig().defaultToAgentsView === true
    const settingsDisableAgentView =
      getInitialSettings()?.disableAgentView === true
    const disabledReason = getAgentViewDisabledReason(
      process.env,
      settingsDisableAgentView,
    )
    if (wantAgentsHome && !disabledReason) {
      try {
        root.unmount()
      } catch {
        // ignore unmount races before agents mount
      }
      const { agentsMain } = await import('../agents.js')
      await agentsMain([])
      // process.exit — FleetView/Ink can leave event-loop handles (same as cli agents).
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(0)
    }
  }

  // Pass unresolved hooks promise to REPL so it can render immediately
  const pendingHookMessages =
    hooksPromise && hookMessages.length === 0 ? hooksPromise : undefined

  profileCheckpoint('action_after_hooks')
  maybeActivateProactive(options)
  maybeActivateBrief(options)
  // Persist the current mode for fresh sessions so future resumes know what mode was used
  if (feature('COORDINATOR_MODE')) {
    saveMode(isCoordinatorModeEnv() ? 'coordinator' : 'normal')
  }

  let deepLinkBanner: ReturnType<typeof createSystemMessage> | null = null
  if (feature('LODESTONE')) {
    if (options.deepLinkOrigin) {
      logEvent('tengu_deep_link_opened', {
        has_prefill: Boolean(options.prefill),
        has_repo: Boolean(options.deepLinkRepo),
      })
      deepLinkBanner = createSystemMessage(
        buildDeepLinkBanner({
          cwd: getCwd(),
          prefillLength: options.prefill?.length,
          repo: options.deepLinkRepo,
          lastFetch:
            options.deepLinkLastFetch !== undefined
              ? new Date(options.deepLinkLastFetch)
              : undefined,
        }),
        'warning',
      )
    } else if (options.prefill) {
      deepLinkBanner = createSystemMessage(
        'Launched with a pre-filled prompt — review it before pressing Enter.',
        'warning',
      )
    }
  }
  const initialMessages = deepLinkBanner
    ? [deepLinkBanner, ...hookMessages]
    : hookMessages.length > 0
      ? hookMessages
      : undefined

  await launchReplWithAgentsHandoff(
    root,
    { getFpsMetrics, stats, initialState },
    {
      ...sessionConfig,
      initialMessages,
      pendingHookMessages,
    },
    renderAndRun,
  )
}

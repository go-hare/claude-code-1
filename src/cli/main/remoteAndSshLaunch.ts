import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import chalk from 'chalk'
import {
  setCwdState,
  setDirectConnectServerUrl,
  setIsRemoteMode,
  setKairosActive,
  setOriginalCwd,
  setTeleportedSessionInfo,
  setUserMsgOptIn,
  switchSession,
} from '../../bootstrap/state.js'
import { type Command, filterCommandsForRemoteMode } from '../../commands.js'
import { getRemoteSessionUrl } from '../../constants/product.js'
import {
  launchAssistantInstallWizard,
  launchAssistantSessionChooser,
  launchTeleportRepoMismatchDialog,
  launchTeleportResumeWrapper,
} from '../../dialogLaunchers.js'
import {
  exitWithError,
  exitWithMessage,
  renderAndRun,
} from '../../interactiveHelpers.js'
import { createRemoteSessionConfig } from '../../remote/RemoteSessionManager.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import type { AppState } from '../../state/AppStateStore.js'
import { asSessionId } from '../../types/ids.js'
import type { Message as MessageType } from '../../types/message.js'
import { logForDebugging } from '../../utils/debug.js'
import {
  errorMessage,
  TeleportOperationError,
  toError,
} from '../../utils/errors.js'
import { getBranch } from '../../utils/git.js'
import {
  filterExistingPaths,
  getKnownPathsForRepo,
} from '../../utils/githubRepoPathMapping.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'
import { logError } from '../../utils/log.js'
import { createSystemMessage, createUserMessage } from '../../utils/messages.js'
import { setCwd } from '../../utils/Shell.js'
import {
  checkOutTeleportedSessionBranch,
  processMessagesForTeleportResume,
  resolveRemoteSessionEffortLevel,
  teleportToRemote,
  teleportToRemoteWithErrorHandling,
  validateGitState,
  validateSessionRepository,
} from '../../utils/teleport.js'
import {
  extractTeleportSessionId,
  fetchSession,
  prepareApiRequest,
} from '../../utils/teleport/api.js'
import type { ThinkingConfig } from '../../utils/thinking.js'
import {
  CLOUD_ATTACH_DISABLED_ERROR,
  CLOUD_REQUIRES_DESCRIPTION_ERROR,
  cloudSessionViewUrl,
  ENVIRONMENT_PIPED_STDIN_ERROR,
  formatCreatedCloudSession,
  parseCloudSessionId,
  UNABLE_TO_CREATE_CLOUD_SESSION_ERROR,
} from '../cloudSession.js'
import type { ReplHandoffLauncher } from './agentsHandoff.js'
import type {
  InteractiveRenderHandles,
  ParsedCloudLaunch,
  PendingAssistantChat,
  PendingSSH,
} from './types.js'

export async function launchSshRemoteSession(params: {
  pendingSSH: PendingSSH
  handles: InteractiveRenderHandles
  initialState: AppState
  debug: boolean
  debugToStderr: boolean
  commands: Command[]
  ide: boolean
  mainThreadAgentDefinition: AgentDefinition | undefined
  disableSlashCommands: boolean
  thinkingConfig: ThinkingConfig
  handoffLauncher: ReplHandoffLauncher
}): Promise<void> {
  const {
    pendingSSH,
    handles: { root, getFpsMetrics, stats },
    initialState,
    debug,
    debugToStderr,
    commands,
    ide,
    mainThreadAgentDefinition,
    disableSlashCommands,
    thinkingConfig,
    handoffLauncher: { launchReplWithAgentsHandoff },
  } = params

  if (!pendingSSH.host) {
    return
  }

  // `claude ssh <host> [dir]` — probe remote, deploy binary if needed,
  // spawn ssh with unix-socket -R forward to a local auth proxy, hand
  // the REPL an SSHSession. Tools run remotely, UI renders locally.
  const { createSSHSession, createLocalSSHSession, SSHSessionError } =
    await import('../../ssh/createSSHSession.js')
  let sshSession: import('../../ssh/createSSHSession.js').SSHSession | undefined
  try {
    if (pendingSSH.local) {
      process.stderr.write('Starting local ssh-proxy test session...\n')
      sshSession = await createLocalSSHSession({
        cwd: pendingSSH.cwd,
        permissionMode: pendingSSH.permissionMode,
        dangerouslySkipPermissions: pendingSSH.dangerouslySkipPermissions,
      })
    } else {
      process.stderr.write(`Connecting to ${pendingSSH.host}…\n`)
      const isTTY = process.stderr.isTTY
      let hadProgress = false
      sshSession = await createSSHSession(
        {
          host: pendingSSH.host,
          cwd: pendingSSH.cwd,
          localVersion: MACRO.VERSION,
          permissionMode: pendingSSH.permissionMode,
          dangerouslySkipPermissions: pendingSSH.dangerouslySkipPermissions,
          extraCliArgs: pendingSSH.extraCliArgs,
          remoteBin: pendingSSH.remoteBin,
        },
        isTTY
          ? {
              onProgress: (msg: string) => {
                hadProgress = true
                process.stderr.write(`\r  ${msg}\x1b[K`)
              },
            }
          : {},
      )
      if (hadProgress) process.stderr.write('\n')
    }
    setOriginalCwd(sshSession.remoteCwd)
    setCwdState(sshSession.remoteCwd)
    setDirectConnectServerUrl(pendingSSH.local ? 'local' : pendingSSH.host)
  } catch (err) {
    await exitWithError(
      root,
      err instanceof SSHSessionError ? err.message : String(err),
      () => gracefulShutdown(1),
    )
    return
  }

  const sshInfoMessage = createSystemMessage(
    pendingSSH.local
      ? `Local ssh-proxy test session\ncwd: ${sshSession.remoteCwd}\nAuth: unix socket → local proxy`
      : `SSH session to ${pendingSSH.host}\nRemote cwd: ${sshSession.remoteCwd}\nAuth: unix socket -R → local proxy`,
    'info',
  )

  await launchReplWithAgentsHandoff(
    root,
    { getFpsMetrics, stats, initialState },
    {
      debug: debug || debugToStderr,
      commands,
      initialTools: [],
      initialMessages: [sshInfoMessage],
      mcpClients: [],
      autoConnectIdeFlag: ide,
      mainThreadAgentDefinition,
      disableSlashCommands,
      sshSession,
      thinkingConfig,
    },
    renderAndRun,
  )
}

export async function launchAssistantChatSession(params: {
  pendingAssistantChat: PendingAssistantChat
  handles: InteractiveRenderHandles
  initialState: AppState
  debug: boolean
  debugToStderr: boolean
  commands: Command[]
  ide: boolean
  mainThreadAgentDefinition: AgentDefinition | undefined
  disableSlashCommands: boolean
  thinkingConfig: ThinkingConfig
  handoffLauncher: ReplHandoffLauncher
}): Promise<void> {
  const {
    pendingAssistantChat,
    handles: { root, getFpsMetrics, stats },
    initialState,
    debug,
    debugToStderr,
    commands,
    ide,
    mainThreadAgentDefinition,
    disableSlashCommands,
    thinkingConfig,
    handoffLauncher: { launchReplWithAgentsHandoff },
  } = params

  // `claude assistant [sessionId]` — REPL as a pure viewer client
  // of a remote assistant session.
  const { discoverAssistantSessions } = await import(
    '../../assistant/sessionDiscovery.js'
  )

  let targetSessionId = pendingAssistantChat.sessionId

  // Discovery flow — list bridge environments, filter sessions
  if (!targetSessionId) {
    let sessions
    try {
      sessions = await discoverAssistantSessions()
    } catch (e) {
      await exitWithError(
        root,
        `Failed to discover sessions: ${e instanceof Error ? e.message : e}`,
        () => gracefulShutdown(1),
      )
      return
    }
    if (sessions.length === 0) {
      let installedDir: string | null
      try {
        installedDir = await launchAssistantInstallWizard(root)
      } catch (e) {
        await exitWithError(
          root,
          `Assistant installation failed: ${e instanceof Error ? e.message : e}`,
          () => gracefulShutdown(1),
        )
        return
      }
      if (installedDir === null) {
        await gracefulShutdown(0)
        process.exit(0)
      }
      await exitWithMessage(
        root,
        `Assistant installed in ${installedDir}. The daemon is starting up — run \`claude assistant\` again in a few seconds to connect.`,
        {
          exitCode: 0,
          beforeExit: () => gracefulShutdown(0),
        },
      )
      return
    }
    if (sessions.length === 1) {
      targetSessionId = sessions[0]!.id
    } else {
      const picked = await launchAssistantSessionChooser(root, {
        sessions,
      })
      if (!picked) {
        await gracefulShutdown(0)
        process.exit(0)
      }
      targetSessionId = picked
    }
  }

  // Auth — call prepareApiRequest() once for orgUUID, but use a
  // getAccessToken closure for the token so reconnects get fresh tokens.
  const { checkAndRefreshOAuthTokenIfNeeded, getClaudeAIOAuthTokens } =
    await import('../../utils/auth.js')
  await checkAndRefreshOAuthTokenIfNeeded()
  let apiCreds
  try {
    apiCreds = await prepareApiRequest()
  } catch (e) {
    await exitWithError(
      root,
      `Error: ${e instanceof Error ? e.message : 'Failed to authenticate'}`,
      () => gracefulShutdown(1),
    )
    return
  }
  const getAccessToken = (): string =>
    getClaudeAIOAuthTokens()?.accessToken ?? apiCreds.accessToken

  // Brief mode activation: setKairosActive(true) satisfies BOTH opt-in
  // and entitlement for isBriefEnabled() (BriefTool.ts:124-132).
  setKairosActive(true)
  setUserMsgOptIn(true)
  setIsRemoteMode(true)

  const remoteSessionConfig = createRemoteSessionConfig(
    targetSessionId,
    getAccessToken,
    apiCreds.orgUUID,
    /* hasInitialPrompt */ false,
    /* viewerOnly */ true,
  )

  const infoMessage = createSystemMessage(
    `Attached to assistant session ${targetSessionId.slice(0, 8)}…`,
    'info',
  )

  const assistantInitialState: AppState = {
    ...initialState,
    isBriefOnly: true,
    kairosEnabled: false,
    replBridgeEnabled: false,
  }

  const remoteCommands = filterCommandsForRemoteMode(commands)
  await launchReplWithAgentsHandoff(
    root,
    {
      getFpsMetrics,
      stats,
      initialState: assistantInitialState,
    },
    {
      debug: debug || debugToStderr,
      commands: remoteCommands,
      initialTools: [],
      initialMessages: [infoMessage],
      mcpClients: [],
      autoConnectIdeFlag: ide,
      mainThreadAgentDefinition,
      disableSlashCommands,
      remoteSessionConfig,
      thinkingConfig,
    },
    renderAndRun,
  )
}

export async function launchInteractiveCloudSession(params: {
  remote: string
  cloudLaunch: ParsedCloudLaunch
  prompt: string | undefined
  handles: InteractiveRenderHandles
  initialState: AppState
  debug: boolean
  debugToStderr: boolean
  commands: Command[]
  ide: boolean
  mainThreadAgentDefinition: AgentDefinition | undefined
  disableSlashCommands: boolean
  thinkingConfig: ThinkingConfig
  handoffLauncher: ReplHandoffLauncher
}): Promise<void> {
  const {
    remote,
    cloudLaunch,
    prompt,
    handles: { root, getFpsMetrics, stats },
    initialState,
    debug,
    debugToStderr,
    commands,
    ide,
    mainThreadAgentDefinition,
    disableSlashCommands,
    thinkingConfig,
    handoffLauncher: { launchReplWithAgentsHandoff },
  } = params

  // densable interactive `--cloud` / `--remote` @192151632
  const attachId = cloudLaunch.cloudAttachId ?? parseCloudSessionId(remote)
  const isRemoteTuiEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_remote_backend',
    false,
  )
  if (
    cloudLaunch.poolId !== null &&
    !attachId &&
    typeof prompt === 'string' &&
    prompt.length > 0 &&
    !cloudLaunch.poolPromotedRemote &&
    !process.stdin.isTTY
  ) {
    await exitWithError(root, ENVIRONMENT_PIPED_STDIN_ERROR, () =>
      gracefulShutdown(1),
    )
    return
  }
  if (attachId && !isRemoteTuiEnabled) {
    await exitWithError(root, CLOUD_ATTACH_DISABLED_ERROR, () =>
      gracefulShutdown(1),
    )
    return
  }
  const hasInitialPrompt = !attachId && remote.length > 0
  if (!isRemoteTuiEnabled && !hasInitialPrompt && cloudLaunch.poolId === null) {
    await exitWithError(root, CLOUD_REQUIRES_DESCRIPTION_ERROR, () =>
      gracefulShutdown(1),
    )
    return
  }

  if (attachId) {
    logEvent('tengu_remote_attach_session', {
      session_id:
        attachId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    setIsRemoteMode(true)
    switchSession(asSessionId(attachId), null, 'remote_attach')
    let attachCreds: { accessToken: string; orgUUID: string }
    try {
      attachCreds = await prepareApiRequest()
    } catch (error) {
      logError(toError(error))
      await exitWithError(
        root,
        `Couldn't attach to cloud session: ${errorMessage(error)}`,
        () => gracefulShutdown(1),
      )
      return
    }
    const { getClaudeAIOAuthTokens: getTokensForAttach } = await import(
      '../../utils/auth.js'
    )
    const getAccessTokenForAttach = (): string =>
      getTokensForAttach()?.accessToken ?? attachCreds.accessToken
    const attachSessionConfig = createRemoteSessionConfig(
      attachId,
      getAccessTokenForAttach,
      attachCreds.orgUUID,
      false,
    )
    const attachUrl = cloudSessionViewUrl(attachId)
    const attachInfoMessage = createSystemMessage(
      `/remote-control is active. Code in CLI or at ${attachUrl}`,
      'info',
    )
    const attachInitialState = {
      ...initialState,
      remoteSessionUrl: attachUrl,
    }
    const attachCommands = filterCommandsForRemoteMode(commands)
    await launchReplWithAgentsHandoff(
      root,
      {
        getFpsMetrics,
        stats,
        initialState: attachInitialState,
      },
      {
        debug: debug || debugToStderr,
        commands: attachCommands,
        initialTools: [],
        initialMessages: [attachInfoMessage],
        mcpClients: [],
        autoConnectIdeFlag: ide,
        mainThreadAgentDefinition,
        disableSlashCommands,
        remoteSessionConfig: attachSessionConfig,
        thinkingConfig,
      },
      renderAndRun,
    )
    return
  }

  logEvent('tengu_remote_create_session', {
    has_initial_prompt: String(
      hasInitialPrompt,
    ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(cloudLaunch.poolId !== null && {
      entry_point:
        'pool' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
  })

  const currentBranch =
    cloudLaunch.poolOnBranch ??
    cloudLaunch.poolRef ??
    ((await getBranch()) || undefined)
  let poolCreateFailMessage: string | undefined
  const remoteEffort = resolveRemoteSessionEffortLevel({
    cliEffort:
      initialState.sessionEffort.kind === 'level'
        ? initialState.sessionEffort.value
        : undefined,
    envEffort: process.env.CLAUDE_CODE_EFFORT_LEVEL,
  })
  const createdSession = cloudLaunch.poolId
    ? await teleportToRemote({
        initialMessage: hasInitialPrompt ? remote : null,
        signal: new AbortController().signal,
        source: 'remote',
        branchName: currentBranch,
        reuseOutcomeBranch: cloudLaunch.poolOnBranch ?? undefined,
        explicitRef:
          cloudLaunch.poolOnBranch ?? cloudLaunch.poolRef ?? undefined,
        poolId: cloudLaunch.poolId,
        correlationId: cloudLaunch.correlationId ?? undefined,
        sessionMetadata: cloudLaunch.sessionMetadata ?? undefined,
        ...(remoteEffort ? { effort: remoteEffort } : {}),
        onCreateFail: message => {
          poolCreateFailMessage = message
          process.stderr.write(`\n${message}\n`)
        },
      })
    : await teleportToRemoteWithErrorHandling(
        root,
        hasInitialPrompt ? remote : null,
        new AbortController().signal,
        currentBranch,
        remoteEffort ? { effort: remoteEffort } : undefined,
      )
  if (!createdSession) {
    logEvent('tengu_remote_create_session_error', {
      error:
        'unable_to_create_session' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...(cloudLaunch.poolId !== null && {
        entry_point:
          'pool' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
    })
    await exitWithError(
      root,
      poolCreateFailMessage
        ? `Error: ${poolCreateFailMessage}`
        : cloudLaunch.poolId !== null
          ? UNABLE_TO_CREATE_CLOUD_SESSION_ERROR
          : 'Error: Unable to create remote session',
      () => gracefulShutdown(1),
    )
    return
  }
  logEvent('tengu_remote_create_session_success', {
    session_id:
      createdSession.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(cloudLaunch.poolId !== null && {
      entry_point:
        'pool' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    }),
  })

  // Check if new remote TUI mode is enabled via feature gate
  if (!isRemoteTuiEnabled) {
    process.stdout.write(
      formatCreatedCloudSession({
        id: createdSession.id,
        title: createdSession.title,
        includeSessionId: cloudLaunch.poolId !== null,
      }),
    )
    await gracefulShutdown(0)
    process.exit(0)
  }

  // New behavior: start local TUI with CCR engine
  setIsRemoteMode(true)
  switchSession(asSessionId(createdSession.id), null, 'remote_attach')

  // Get OAuth credentials for remote session
  let apiCreds: { accessToken: string; orgUUID: string }
  try {
    apiCreds = await prepareApiRequest()
  } catch (error) {
    logError(toError(error))
    await exitWithError(
      root,
      `Error: ${errorMessage(error) || 'Failed to authenticate'}`,
      () => gracefulShutdown(1),
    )
    return
  }

  const { getClaudeAIOAuthTokens: getTokensForRemote } = await import(
    '../../utils/auth.js'
  )
  const getAccessTokenForRemote = (): string =>
    getTokensForRemote()?.accessToken ?? apiCreds.accessToken
  const remoteSessionConfig = createRemoteSessionConfig(
    createdSession.id,
    getAccessTokenForRemote,
    apiCreds.orgUUID,
    hasInitialPrompt,
  )

  const remoteSessionUrl = `${getRemoteSessionUrl(createdSession.id)}?m=0`
  const remoteInfoMessage = createSystemMessage(
    `/remote-control is active. Code in CLI or at ${remoteSessionUrl}`,
    'info',
  )

  const initialUserMessage = hasInitialPrompt
    ? createUserMessage({ content: remote })
    : null

  const remoteInitialState = {
    ...initialState,
    remoteSessionUrl,
  }

  const remoteCommands = filterCommandsForRemoteMode(commands)
  await launchReplWithAgentsHandoff(
    root,
    {
      getFpsMetrics,
      stats,
      initialState: remoteInitialState,
    },
    {
      debug: debug || debugToStderr,
      commands: remoteCommands,
      initialTools: [],
      initialMessages: initialUserMessage
        ? [remoteInfoMessage, initialUserMessage]
        : [remoteInfoMessage],
      mcpClients: [],
      autoConnectIdeFlag: ide,
      mainThreadAgentDefinition,
      disableSlashCommands,
      remoteSessionConfig,
      thinkingConfig,
    },
    renderAndRun,
  )
}

export async function loadTeleportSessionMessages(params: {
  teleport: string | true
  root: InteractiveRenderHandles['root']
}): Promise<MessageType[] | null> {
  const { teleport, root } = params
  let messages: MessageType[] | null = null

  if (teleport === true || teleport === '') {
    // Interactive mode: show task selector and handle resume
    logEvent('tengu_teleport_interactive_mode', {})
    logForDebugging('selectAndResumeTeleportTask: Starting teleport flow...')
    const teleportResult = await launchTeleportResumeWrapper(root)
    if (!teleportResult) {
      await gracefulShutdown(0)
      process.exit(0)
    }
    const { branchError } = await checkOutTeleportedSessionBranch(
      teleportResult.branch,
    )
    if (!teleportResult.log || teleportResult.log.length === 0) {
      const envKind = (teleportResult as { environmentKind?: string | null })
        .environmentKind
      const msg =
        envKind === 'bridge'
          ? "Can't teleport this Remote Control session because there's nothing to copy from the cloud. Continue it on the computer that runs it, or in the Claude app."
          : 'Error: Could not find session history for the teleported session.'
      process.stderr.write(chalk.red(`${msg}\n`))
      await gracefulShutdown(1)
    }
    messages = processMessagesForTeleportResume(teleportResult.log, branchError)
  } else if (typeof teleport === 'string') {
    // Official 2.1.341 (#226): accept full claude.ai/code session links and
    // normalize to the bare session ID upfront for API calls, info, and logs.
    const sessionId = extractTeleportSessionId(teleport)
    logEvent('tengu_teleport_resume_session', {
      mode: 'direct' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    try {
      // First, fetch session and validate repository before checking git state
      const sessionData = await fetchSession(sessionId)
      const repoValidation = await validateSessionRepository(sessionData)

      if (
        repoValidation.status === 'mismatch' ||
        repoValidation.status === 'not_in_repo'
      ) {
        const sessionRepo = repoValidation.sessionRepo
        if (sessionRepo) {
          const knownPaths = getKnownPathsForRepo(sessionRepo)
          const existingPaths = await filterExistingPaths(knownPaths)

          if (existingPaths.length > 0) {
            const selectedPath = await launchTeleportRepoMismatchDialog(root, {
              targetRepo: sessionRepo,
              initialPaths: existingPaths,
            })

            if (selectedPath) {
              process.chdir(selectedPath)
              setCwd(selectedPath)
              setOriginalCwd(selectedPath)
            } else {
              await gracefulShutdown(0)
            }
          } else {
            throw new TeleportOperationError(
              `You must run claude --teleport ${sessionId} from a checkout of ${sessionRepo}.`,
              chalk.red(
                `You must run claude --teleport ${sessionId} from a checkout of ${chalk.bold(sessionRepo)}.\n`,
              ),
            )
          }
        }
      } else if (repoValidation.status === 'error') {
        throw new TeleportOperationError(
          repoValidation.errorMessage || 'Failed to validate session',
          chalk.red(
            `Error: ${repoValidation.errorMessage || 'Failed to validate session'}\n`,
          ),
        )
      }

      await validateGitState()

      const { teleportWithProgress } = await import(
        '../../components/TeleportProgress.js'
      )
      const result = await teleportWithProgress(root, sessionId)
      // Official 2.1.323 #2073 & 2.1.337 #351: do not open an empty session
      // when the server could not find history, and give a specific error for
      // empty Remote Control (`bridge`) sessions.
      if (!result.messages || result.messages.length === 0) {
        const envKind =
          (
            sessionData as {
              environment_kind?: string | null
              session_context?: { environment_kind?: string | null }
            }
          ).environment_kind ??
          (
            sessionData as {
              session_context?: { environment_kind?: string | null }
            }
          ).session_context?.environment_kind
        if (envKind === 'bridge') {
          const bridgeMsg =
            "Can't teleport this Remote Control session because there's nothing to copy from the cloud. Continue it on the computer that runs it, or in the Claude app."
          throw new TeleportOperationError(
            bridgeMsg,
            chalk.red(`${bridgeMsg}\n`),
          )
        }
        throw new TeleportOperationError(
          `Could not find session history for ${sessionId}.`,
          chalk.red(
            `Error: Could not find session history for ${sessionId}.\n`,
          ),
        )
      }
      setTeleportedSessionInfo({ sessionId })
      messages = result.messages
    } catch (error) {
      if (error instanceof TeleportOperationError) {
        process.stderr.write(error.formattedMessage + '\n')
      } else {
        logError(error)
        process.stderr.write(chalk.red(`Error: ${errorMessage(error)}\n`))
      }
      await gracefulShutdown(1)
    }
  }

  return messages
}

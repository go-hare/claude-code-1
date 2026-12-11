import { feature } from 'bun:bundle'
import type { AgentDefinition } from 'src/tools/AgentTool/loadAgentsDir.js'
import pickBy from 'lodash-es/pickBy.js'
import uniqBy from 'lodash-es/uniqBy.js'
import {
  setIsRemoteMode,
  setSdkBetas,
  setSessionPersistenceDisabled,
} from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import { initializeTelemetryAfterTrust } from '../../entrypoints/init.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import {
  clearServerCache,
  getMcpToolsCommandsAndResources,
} from '../../services/mcp/client.js'
import {
  dedupClaudeAiMcpServers,
  getMcpServerSignature,
} from '../../services/mcp/config.js'
import type {
  MCPServerConnection,
  McpSdkServerConfig,
  ScopedMcpServerConfig,
} from '../../services/mcp/types.js'
import {
  excludeCommandsByServer,
  excludeResourcesByServer,
} from '../../services/mcp/utils.js'
import {
  type AppState,
  getDefaultSessionAppState,
  type SessionAppState,
} from '../../state/AppStateStore.js'
import { onChangeAppState } from '../../state/onChangeAppState.js'
import { createStore } from '../../state/store.js'
import type {
  HeadlessAppState,
  Tool,
  ToolInputJSONSchema,
  ToolPermissionContext,
  Tools,
} from '../../Tool.js'
import { isAdvisorEnabled } from '../../utils/advisor.js'
import { validateForceLoginOrg } from '../../utils/auth.js'
import { filterAllowedSdkBetas } from '../../utils/betas.js'
import { CLAUDE_IN_CHROME_MCP_SERVER_NAME } from '../../utils/claudeInChrome/common.js'
import { COMPUTER_USE_MCP_SERVER_NAME } from '../../utils/computerUse/common.js'
import { logForDebugging, setHasFormattedOutput } from '../../utils/debug.js'
import {
  bootstrapSessionEffort,
  emitOrgEffortExceedWarning,
  pdSessionEffort,
  resolveBootstrapUltracodeFlag,
  teSettingsEffortTable,
} from '../../utils/effort.js'
import { isBareMode } from '../../utils/envUtils.js'
import {
  getInitialFastModeSetting,
  isFastModeEnabled,
} from '../../utils/fastMode.js'
import { getBranch } from '../../utils/git.js'
import { gracefulShutdown } from '../../utils/gracefulShutdown.js'
import { applyConfigEnvironmentVariables } from '../../utils/managedEnv.js'
import { tryResolveMaxTurnsFromEnv } from '../../utils/maxTurnsEnv.js'
import {
  initializeGrowthBook,
  resetGrowthBook,
} from '../../services/analytics/growthbook.js'
import { getMainLoopModel } from '../../utils/model/model.js'
import {
  permissionModeSuppliedOnInvocationFromKo,
  verifyAutoModeGateAccess,
} from '../../utils/permissions/permissionSetup.js'
import { getPluginAgentStartupNotice } from '../../utils/plugins/pluginLoader.js'
import { isRemoteEnvEnabled } from '../../utils/residualFinalEnvGates.js'
import { processSessionStartHooks } from '../../utils/sessionStart.js'
import { getInitialSettings } from '../../utils/settings/settings.js'
import { profileCheckpoint } from '../../utils/startupProfiler.js'
import { computeInitialTeamContext } from '../../utils/swarm/reconnection.js'
import { teleportToRemote } from '../../utils/teleport.js'
import type { ThinkingConfig } from '../../utils/thinking.js'
import {
  cloudSessionViewUrl,
  formatCreatedCloudSession,
  formatHeadlessCloudPrintSuccess,
  HEADLESS_CLOUD_STDIN_TTY_ERROR,
  NON_INTERACTIVE_ENVIRONMENT_PROMPT_ERROR,
  runHeadlessCloudAttach,
  runHeadlessCloudCreate,
  runHeadlessCloudPrintAttach,
  UNABLE_TO_CREATE_CLOUD_SESSION_ERROR,
} from '../cloudSession.js'
import {
  logSessionTelemetry,
  startDeferredPrefetches,
} from '../mainBootstrap.js'
import { holdBackMcpConfigsForClaim, isSpareParked } from '../spareClaim.js'
import { splitBlockingAndNonBlockingMcpConfigs } from './mcpStartup.js'
import type { ParsedCloudLaunch, RootCliOptions } from './types.js'

export async function runHeadlessLaunch(params: {
  options: RootCliOptions
  cloudLaunch: ParsedCloudLaunch
  inputPrompt: string | AsyncIterable<string>
  effectiveReplayUserMessages: boolean
  effectiveIncludePartialMessages: boolean
  effectiveForwardSubagentText: boolean
  effectiveModel: string | undefined
  userSpecifiedFallbackModel: string | undefined
  tools: Tools
  commands: Command[]
  activeAgents: AgentDefinition[]
  sessionNameArg: string | undefined
  permissionModeCli: string | undefined
  dangerouslySkipPermissions: boolean | undefined
  systemPrompt: string | undefined
  appendSystemPrompt: string | undefined
  appendSubagentSystemPrompt: string | undefined
  outputFormat: 'text' | 'json' | 'stream-json' | undefined
  verbose: boolean | undefined
  jsonSchema: ToolInputJSONSchema | undefined
  allowedTools: string[]
  thinkingConfig: ThinkingConfig
  teleport: string | true | null
  sdkUrl: string | undefined
  sessionMirror: boolean | undefined
  agentCli: string | undefined
  setupTrigger: 'init' | 'maintenance' | null
  disableSlashCommands: boolean
  toolPermissionContext: ToolPermissionContext
  mcpClients: MCPServerConnection[]
  mcpCommands: Command[]
  mcpTools: Tool[]
  regularMcpConfigs: Record<string, ScopedMcpServerConfig>
  sdkMcpConfigs: Record<string, McpSdkServerConfig>
  claudeaiConfigPromise: Promise<Record<string, ScopedMcpServerConfig>>
  betas: string[]
  advisorModel: string | undefined
  kairosEnabled: boolean
  assistantTeamContext: AppState['teamContext'] | undefined
  sessionTeamContext: AppState['teamContext'] | undefined
}): Promise<void> {
  const {
    options,
    cloudLaunch,
    inputPrompt,
    effectiveReplayUserMessages,
    effectiveIncludePartialMessages,
    effectiveForwardSubagentText,
    effectiveModel,
    userSpecifiedFallbackModel,
    tools,
    commands,
    activeAgents,
    sessionNameArg,
    permissionModeCli,
    dangerouslySkipPermissions,
    systemPrompt,
    appendSystemPrompt,
    appendSubagentSystemPrompt,
    outputFormat,
    verbose,
    jsonSchema,
    allowedTools,
    thinkingConfig,
    teleport,
    sdkUrl,
    sessionMirror,
    agentCli,
    setupTrigger,
    disableSlashCommands,
    toolPermissionContext,
    mcpClients,
    mcpCommands,
    mcpTools,
    regularMcpConfigs,
    sdkMcpConfigs,
    claudeaiConfigPromise,
    betas,
    advisorModel,
    kairosEnabled,
    assistantTeamContext,
    sessionTeamContext,
  } = params

  if (cloudLaunch.headlessCloud && process.stdin.isTTY) {
    process.stderr.write(`${HEADLESS_CLOUD_STDIN_TTY_ERROR}\n`)
    process.exit(1)
  }
  // gold Gr() @192080xxx: `if(rt){… return C===null?EVo:vVo}` before print-attach.
  if (cloudLaunch.headlessCloud) {
    const { getBootstrapSessionHost } = await import(
      '../../utils/sessionHost.js'
    )
    const sessionHost = getBootstrapSessionHost()
    setHasFormattedOutput(true)
    setIsRemoteMode(true)
    const headlessArgs = {
      inputPrompt,
      effectiveReplayUserMessages,
      effectiveIncludePartialMessages,
      effectiveModel,
      tools,
      sessionNameArg,
      permissionModeCli,
      systemPrompt,
      appendSystemPrompt,
      appendSubagentSystemPrompt,
      poolOnBranch: cloudLaunch.poolOnBranch,
      poolRef: cloudLaunch.poolRef,
      remote: cloudLaunch.remote,
      forwardHomeSettings: cloudLaunch.forwardHomeSettings,
      homeSettingsConsent: cloudLaunch.homeSettingsConsent,
    }
    if (cloudLaunch.cloudAttachId === null) {
      await runHeadlessCloudCreate(headlessArgs, tools, sessionHost)
    } else {
      await runHeadlessCloudAttach(
        headlessArgs,
        tools,
        cloudLaunch.cloudAttachId,
        sessionHost,
        {
          serveOnly: cloudLaunch.serveOnly,
        },
      )
    }
    return
  }
  if (cloudLaunch.cloudAttachId !== null) {
    const printed = await runHeadlessCloudPrintAttach({
      sessionId: cloudLaunch.cloudAttachId,
      prompt: typeof inputPrompt === 'string' ? inputPrompt : null,
      outputFormat,
    })
    if (printed.kind === 'error') {
      logEvent('tengu_remote_send_headless_error', {
        entry_point:
          'cloud_attach_headless' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      if (outputFormat === 'json' && printed.json) {
        process.stdout.write(`${JSON.stringify(printed.json)}\n`)
      }
      process.stderr.write(`${printed.message}\n`)
      process.exit(1)
    }
    logEvent('tengu_remote_send_headless_success', {
      entry_point:
        'cloud_attach_headless' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (outputFormat === 'json') {
      process.stdout.write(
        `${JSON.stringify({ ok: true, session_id: printed.sessionId, url: printed.url })}\n`,
      )
    } else {
      process.stdout.write(formatHeadlessCloudPrintSuccess(printed))
    }
    await gracefulShutdown(0)
    return
  }
  if (cloudLaunch.poolId !== null) {
    const poolPrompt =
      typeof inputPrompt === 'string' && inputPrompt.trim() !== ''
        ? inputPrompt
        : null
    if (poolPrompt === null) {
      process.stderr.write(`${NON_INTERACTIVE_ENVIRONMENT_PROMPT_ERROR}\n`)
      process.exit(1)
    }
    logEvent('tengu_remote_create_session', {
      has_initial_prompt:
        'true' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      entry_point:
        'pool_headless' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    const createdPool = await teleportToRemote({
      initialMessage: poolPrompt,
      signal: new AbortController().signal,
      source: 'remote',
      branchName:
        cloudLaunch.poolOnBranch ??
        cloudLaunch.poolRef ??
        ((await getBranch()) || undefined),
      reuseOutcomeBranch: cloudLaunch.poolOnBranch ?? undefined,
      explicitRef: cloudLaunch.poolOnBranch ?? cloudLaunch.poolRef ?? undefined,
      poolId: cloudLaunch.poolId,
      correlationId: cloudLaunch.correlationId ?? undefined,
      sessionMetadata: cloudLaunch.sessionMetadata ?? undefined,
      onCreateFail: message => {
        process.stderr.write(`Error: ${message}\n`)
      },
    })
    if (!createdPool) {
      logEvent('tengu_remote_create_session_error', {
        error:
          'unable_to_create_session' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        entry_point:
          'pool_headless' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      if (outputFormat === 'json') {
        process.stdout.write(
          `${JSON.stringify({ ok: false, error: 'Unable to create cloud session' })}\n`,
        )
      }
      process.stderr.write(`${UNABLE_TO_CREATE_CLOUD_SESSION_ERROR}\n`)
      process.exit(1)
    }
    logEvent('tengu_remote_create_session_success', {
      session_id:
        createdPool.id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      entry_point:
        'pool_headless' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (outputFormat === 'json') {
      process.stdout.write(
        `${JSON.stringify({
          ok: true,
          session_id: createdPool.id,
          title: createdPool.title,
          url: cloudSessionViewUrl(createdPool.id),
          pool_id: cloudLaunch.poolId,
        })}\n`,
      )
    } else {
      process.stdout.write(
        formatCreatedCloudSession({
          id: createdPool.id,
          title: createdPool.title,
          includeSessionId: true,
        }),
      )
    }
    await gracefulShutdown(0)
    return
  }
  if (outputFormat === 'stream-json' || outputFormat === 'json') {
    setHasFormattedOutput(true)
  }

  // Apply full environment variables in print mode since trust dialog is bypassed
  // This includes potentially dangerous environment variables from untrusted sources
  // but print mode is considered trusted (as documented in help text)
  const transportEnvKeys = [
    'HTTPS_PROXY',
    'https_proxy',
    'HTTP_PROXY',
    'http_proxy',
    'ALL_PROXY',
    'all_proxy',
    'NO_PROXY',
    'no_proxy',
    'ANTHROPIC_BASE_URL',
    'NODE_EXTRA_CA_CERTS',
    'CLAUDE_CODE_CLIENT_CERT',
    'CLAUDE_CODE_CLIENT_KEY',
  ] as const
  const prevTransportEnv = transportEnvKeys.map(k => process.env[k])
  applyConfigEnvironmentVariables()
  if (transportEnvKeys.some((k, i) => process.env[k] !== prevTransportEnv[i])) {
    resetGrowthBook({ preservePendingExposures: true })
    void initializeGrowthBook()
  }

  // Initialize telemetry after env vars are applied so OTEL endpoint env vars and
  // otelHeadersHelper (which requires trust to execute) are available.
  initializeTelemetryAfterTrust()

  // Kick SessionStart hooks now so the subprocess spawn overlaps with
  // MCP connect + plugin init + print.ts import below. loadInitialMessages
  // joins this at print.ts:4397. Guarded same as loadInitialMessages —
  // continue/resume/teleport paths don't fire startup hooks (or fire them
  // conditionally inside the resume branch, where this promise is
  // undefined and the ?? fallback runs). Also skip when setupTrigger is
  // set — those paths run setup hooks first (print.ts:544), and session
  // start hooks must wait until setup completes.
  const sessionStartHooksPromise =
    options.continue || options.resume || teleport || setupTrigger
      ? undefined
      : processSessionStartHooks('startup')
  // Suppress transient unhandledRejection if this rejects before
  // loadInitialMessages awaits it. Downstream await still observes the
  // rejection — this just prevents the spurious global handler fire.
  sessionStartHooksPromise?.catch(() => {})

  profileCheckpoint('before_validateForceLoginOrg')
  // Validate org restriction for non-interactive sessions
  const orgValidation = await validateForceLoginOrg()
  if (!orgValidation.valid) {
    process.stderr.write(
      (orgValidation as { valid: false; message: string }).message + '\n',
    )
    process.exit(1)
  }

  // Headless mode supports all prompt commands and some local commands
  // If disableSlashCommands is true, return empty array
  const commandsHeadless = disableSlashCommands
    ? []
    : commands.filter(
        command =>
          (command.type === 'prompt' && !command.disableNonInteractive) ||
          (command.type === 'local' && command.supportsNonInteractive),
      )

  // Official vN(): headless / print path seeds pure session-layer defaults.
  const defaultState = getDefaultSessionAppState()
  const headlessInitialState: SessionAppState = {
    ...defaultState,
    mcp: {
      ...defaultState.mcp,
      // Prefetched clients are already known — densable clientsInitialized.
      clientsInitialized: true,
      clients: mcpClients,
      commands: mcpCommands,
      tools: mcpTools,
    },
    toolPermissionContext,
    // densable QBn/Qwi + sAi: cli effort / ultracode alias / settings.ultracode
    // QBn unpins on parseable CLI level; no trailing ?? — Qwi already
    // falls through to settings.effortLevel (explicit ultracode with no
    // wire stays undefined instead of re-applying stale settings).
    // densable Ulc after QBn: org maxEffortLevel exceed warn.
    ...(() => {
      const bootstrapModel = effectiveModel ?? getMainLoopModel()
      // densable 2.1.289 d_t: sessionEffort + te() settingsEffortTable,
      // then Pd(state, model) for org maxEffortLevel exceed warning.
      const sessionEffort = bootstrapSessionEffort(
        options.effort,
        bootstrapModel,
      )
      const settingsEffortTable = teSettingsEffortTable()
      const bootstrapEffort = pdSessionEffort(
        { sessionEffort, settingsEffortTable },
        bootstrapModel,
      )
      emitOrgEffortExceedWarning(bootstrapEffort, bootstrapModel, {
        outputFormat: outputFormat ?? 'text',
      })
      return {
        sessionEffort,
        settingsEffortTable,
        ultracode: resolveBootstrapUltracodeFlag({
          cliEffort: options.effort,
          settingsUltracode: getInitialSettings().ultracode,
          model: bootstrapModel,
        }),
      }
    })(),
    ...(isFastModeEnabled() && {
      fastMode: getInitialFastModeSetting(effectiveModel ?? null),
    }),
    ...(isAdvisorEnabled() && advisorModel && { advisorModel }),
    // kairosEnabled gates the async fire-and-forget path in
    // executeForkedSlashCommand (processSlashCommand.tsx:132) and
    // AgentTool's shouldRunAsync.
    ...(feature('KAIROS') ? { kairosEnabled } : {}),
    // densable MQA: implicit session team so Agent(name) can spawn
    // without TeamCreate. Assistant context wins when KAIROS already
    // seeded the same team (keeps isLeader / selfAgent*).
    teamContext: (assistantTeamContext ??
      sessionTeamContext ??
      computeInitialTeamContext()) as SessionAppState['teamContext'],
  }

  // Init app state
  const headlessStore = createStore<HeadlessAppState>(
    headlessInitialState,
    ({ newState, oldState }) =>
      onChangeAppState({
        newState: newState as AppState,
        oldState: oldState as AppState,
      }),
  )

  // Official `uZr` engineStore.current — adopt headlessStore on the active
  // root Session and point memory reads at the live permission context
  // (mid-session /permissions and settings sync changes), not just launch.
  {
    const { getBootstrapSession } = await import('../../utils/sessionHost.js')
    getBootstrapSession().engineStore.adopt(headlessStore)
    const { registerClaudeMdPermissionContextSource } = await import(
      '../../utils/claudemd.js'
    )
    registerClaudeMdPermissionContextSource(
      () => headlessStore.getState().toolPermissionContext,
    )
  }

  // Async check of auto mode gate — corrects state and disables auto if needed.
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    void verifyAutoModeGateAccess(
      toolPermissionContext,
      headlessStore.getState().fastMode,
    ).then(({ updateContext }) => {
      headlessStore.setState(prev => {
        const nextCtx = updateContext(prev.toolPermissionContext)
        if (nextCtx === prev.toolPermissionContext) return prev
        return { ...prev, toolPermissionContext: nextCtx }
      })
    })
  }

  // Set global state for session persistence
  if (options.sessionPersistence === false) {
    setSessionPersistenceDisabled(true)
  }

  // Store SDK betas in global state for context window calculation
  // Only store allowed betas (filters by allowlist and subscriber status)
  setSdkBetas(filterAllowedSdkBetas(betas))

  // Print-mode MCP: per-server incremental push into headlessStore.
  // Mirrors useManageMCPConnections — push pending first (so SearchExtraTools's
  // pending-check at SearchExtraToolsTool.ts:334 sees them), then replace with
  // connected/failed as each server settles.
  const connectMcpBatch = (
    configs: Record<string, ScopedMcpServerConfig>,
    label: string,
  ): Promise<void> => {
    if (Object.keys(configs).length === 0) return Promise.resolve()
    headlessStore.setState(prev => ({
      ...prev,
      mcp: {
        ...prev.mcp,
        // densable: stamp clientsInitialized when server registry known
        // (pending entries still block gDs until they leave "pending").
        clientsInitialized: true,
        clients: [
          ...prev.mcp.clients,
          ...Object.entries(configs).map(([name, config]) => ({
            name,
            type: 'pending' as const,
            config,
          })),
        ],
      },
    }))
    return getMcpToolsCommandsAndResources(
      ({ client, tools: srvTools, commands: srvCommands }) => {
        headlessStore.setState(prev => ({
          ...prev,
          mcp: {
            ...prev.mcp,
            clientsInitialized: true,
            clients: prev.mcp.clients.some(c => c.name === client.name)
              ? prev.mcp.clients.map(c => (c.name === client.name ? client : c))
              : [...prev.mcp.clients, client],
            tools: uniqBy([...prev.mcp.tools, ...srvTools], 'name'),
            commands: uniqBy([...prev.mcp.commands, ...srvCommands], 'name'),
          },
        }))
      },
      configs,
    ).catch(err => logForDebugging(`[MCP] ${label} connect error: ${err}`))
  }

  // Await all MCP configs — print mode is often single-turn, so
  // "late-connecting servers visible next turn" doesn't help. SDK init
  // message and turn-1 tool list both need configured MCP tools present.
  profileCheckpoint('before_connectMcp')
  // densable Xt @192086918 — parked spare holds stdio MCP (not chrome /
  // computer-use, not project/local) until claim startDeferredMcpServers.
  let mcpConfigsToConnect = regularMcpConfigs
  if (isSpareParked()) {
    const held: Record<string, ScopedMcpServerConfig> = {}
    const connectNow: Record<string, ScopedMcpServerConfig> = {}
    for (const [name, config] of Object.entries(regularMcpConfigs)) {
      const isStdio = config.type === 'stdio' || config.type === undefined
      const isHostLocal =
        name === CLAUDE_IN_CHROME_MCP_SERVER_NAME ||
        name === COMPUTER_USE_MCP_SERVER_NAME
      if (
        isStdio &&
        !isHostLocal &&
        config.scope !== 'project' &&
        config.scope !== 'local'
      ) {
        held[name] = config
      } else {
        connectNow[name] = config
      }
    }
    holdBackMcpConfigsForClaim(held)
    mcpConfigsToConnect = connectNow
  }
  const { blocking: blockingMcpConfigs, nonBlocking: nonBlockingMcpConfigs } =
    splitBlockingAndNonBlockingMcpConfigs(
      mcpConfigsToConnect,
      isRemoteEnvEnabled() &&
        process.env.MCP_CONNECTION_NONBLOCKING !== 'false',
    )
  if (Object.keys(nonBlockingMcpConfigs).length > 0) {
    void connectMcpBatch(nonBlockingMcpConfigs, 'regular-synced-stdio')
  }
  await connectMcpBatch(blockingMcpConfigs, 'regular')
  profileCheckpoint('after_connectMcp')

  // Dedup: suppress plugin MCP servers that duplicate a claude.ai
  // connector (connector wins), then connect claude.ai servers.
  const CLAUDE_AI_MCP_TIMEOUT_MS = 5_000
  const claudeaiConnect = claudeaiConfigPromise.then(claudeaiConfigs => {
    if (Object.keys(claudeaiConfigs).length > 0) {
      const claudeaiSigs = new Set<string>()
      for (const config of Object.values(claudeaiConfigs)) {
        const sig = getMcpServerSignature(config)
        if (sig) claudeaiSigs.add(sig)
      }
      const suppressed = new Set<string>()
      for (const [name, config] of Object.entries(regularMcpConfigs)) {
        if (!name.startsWith('plugin:')) continue
        const sig = getMcpServerSignature(config)
        if (sig && claudeaiSigs.has(sig)) suppressed.add(name)
      }
      if (suppressed.size > 0) {
        logForDebugging(
          `[MCP] Lazy dedup: suppressing ${suppressed.size} plugin server(s) that duplicate claude.ai connectors: ${[...suppressed].join(', ')}`,
        )
        // Disconnect before filtering from state. Only connected
        // servers need cleanup — clearServerCache on a never-connected
        // server triggers a real connect just to kill it.
        for (const c of headlessStore.getState().mcp.clients) {
          if (!suppressed.has(c.name) || c.type !== 'connected') continue
          c.client.onclose = undefined
          void clearServerCache(c.name, c.config).catch(() => {})
        }
        headlessStore.setState(prev => {
          let {
            clients,
            tools: prevTools,
            commands: prevCommands,
            resources,
          } = prev.mcp
          clients = clients.filter(c => !suppressed.has(c.name))
          prevTools = prevTools.filter(
            t => !t.mcpInfo || !suppressed.has(t.mcpInfo.serverName),
          )
          for (const name of suppressed) {
            prevCommands = excludeCommandsByServer(prevCommands, name)
            resources = excludeResourcesByServer(resources, name)
          }
          return {
            ...prev,
            mcp: {
              ...prev.mcp,
              clients,
              tools: prevTools,
              commands: prevCommands,
              resources,
            },
          }
        })
      }
    }
    const nonPluginConfigs = pickBy(
      regularMcpConfigs,
      (_, n) => !n.startsWith('plugin:'),
    )
    const { servers: dedupedClaudeAi } = dedupClaudeAiMcpServers(
      claudeaiConfigs,
      nonPluginConfigs,
    )
    return connectMcpBatch(dedupedClaudeAi, 'claudeai')
  })
  let claudeaiTimer: ReturnType<typeof setTimeout> | undefined
  const claudeaiTimedOut = await Promise.race([
    claudeaiConnect.then(() => false),
    new Promise<boolean>(resolveTimer => {
      claudeaiTimer = setTimeout(
        r => r(true),
        CLAUDE_AI_MCP_TIMEOUT_MS,
        resolveTimer,
      )
    }),
  ])
  if (claudeaiTimer) clearTimeout(claudeaiTimer)
  if (claudeaiTimedOut) {
    logForDebugging(
      `[MCP] claude.ai connectors not ready after ${CLAUDE_AI_MCP_TIMEOUT_MS}ms — proceeding; background connection continues`,
    )
  }
  profileCheckpoint('after_connectMcp_claudeai')

  // In headless mode, start deferred prefetches immediately (no user typing delay)
  if (!isBareMode()) {
    startDeferredPrefetches()
    void import('../../utils/backgroundHousekeeping.js').then(m =>
      m.startBackgroundHousekeeping(),
    )
    if (process.env.USER_TYPE === 'ant') {
      void import('../../utils/sdkHeapDumpMonitor.js').then(m =>
        m.startSdkMemoryMonitor(),
      )
    }
  }

  // Official 2.1.323 #2211: surface plugin `settings.agent` deprecation notice in text mode.
  if (outputFormat !== 'json' && outputFormat !== 'stream-json') {
    const pluginAgentNotice = getPluginAgentStartupNotice()
    if (pluginAgentNotice) {
      process.stderr.write(`${pluginAgentNotice}\n`)
    }
  }
  // Official 2.1.341 (#251): In `claude -p` resuming another account's or API
  // key's session without `--allow-account-switch` or
  // `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG=1`, refuse to send and print guidance.
  // Reads real hydrated `sessionOwner` from the resumed session when available,
  // keeping `CLAUDE_CODE_RESUME_SESSION_OWNER_JSON` only as an explicit fallback.
  if ((options.resume || options.continue) && !options.forkSession) {
    try {
      const { evaluateSessionOwnerMismatch } = await import(
        '../../utils/accountSwitch.js'
      )
      type SessionOwnerParam = Parameters<
        typeof evaluateSessionOwnerMismatch
      >[0]['sessionOwner']
      let recordedOwner: SessionOwnerParam
      let resolvedSessionId =
        typeof options.resume === 'string' ? options.resume : 'session'
      try {
        const {
          getLastSessionLog,
          getLogByIndex,
          getSessionIdFromLog,
          getTranscriptPathForSession,
          loadTranscriptFromFile,
          searchSessionsByCustomTitle,
        } = await import('../../utils/sessionStorage.js')
        const { validateUuid } = await import('../../utils/uuid.js')
        let logOption: unknown
        if (options.continue) {
          const latest = await getLogByIndex(0)
          logOption = latest
          const latestId = latest ? getSessionIdFromLog(latest) : undefined
          if (latestId) resolvedSessionId = latestId
        } else if (typeof options.resume === 'string') {
          const maybeId = validateUuid(options.resume)
          if (maybeId) {
            resolvedSessionId = maybeId
            logOption =
              (await getLastSessionLog(maybeId).catch(() => null)) ??
              (await loadTranscriptFromFile(
                getTranscriptPathForSession(maybeId),
              ).catch(() => undefined))
          } else {
            const trimmed = options.resume.trim()
            if (trimmed) {
              const matches = await searchSessionsByCustomTitle(trimmed, {
                exact: true,
              }).catch(() => [])
              if (matches.length === 1) {
                logOption = matches[0]
                const matchedId = getSessionIdFromLog(matches[0]!)
                if (matchedId) resolvedSessionId = matchedId
              }
            }
          }
        }
        const hydratedOwner = (
          logOption as { sessionOwner?: SessionOwnerParam } | null | undefined
        )?.sessionOwner
        if (hydratedOwner) {
          recordedOwner = hydratedOwner
        }
      } catch {
        // Proceed to optional env fallback if transcript inspection fails
      }
      if (!recordedOwner && process.env.CLAUDE_CODE_RESUME_SESSION_OWNER_JSON) {
        recordedOwner = JSON.parse(
          process.env.CLAUDE_CODE_RESUME_SESSION_OWNER_JSON,
        ) as SessionOwnerParam
      }
      if (recordedOwner) {
        const { getGlobalConfig } = await import('../../utils/config.js')
        const oauthAcct = getGlobalConfig().oauthAccount
        const currentOwner = oauthAcct
          ? {
              authKind: 'claudeai' as const,
              accountUuid: oauthAcct.accountUuid,
              accountEmail: oauthAcct.emailAddress,
              organizationUuid: oauthAcct.organizationUuid,
              workspaceName: oauthAcct.organizationName ?? undefined,
            }
          : { authKind: 'apiKey' as const }
        const evalRes = evaluateSessionOwnerMismatch({
          sessionId: resolvedSessionId,
          sessionOwner: recordedOwner,
          currentOwner,
          allowAccountSwitch: Boolean(options.allowAccountSwitch),
        })
        if (evalRes.mismatch && !evalRes.bypassed) {
          process.stderr.write(
            `${evalRes.interactiveNotice}\n${evalRes.printGuidance}\n`,
          )
          process.exit(1)
        }
      }
    } catch {
      // ignore malformed env override
    }
  }

  logSessionTelemetry()
  profileCheckpoint('before_print_import')
  const { runHeadless } = await import('../print.js')
  profileCheckpoint('after_print_import')
  try {
    await runHeadless(
      inputPrompt as Parameters<typeof runHeadless>[0],
      // TODO(print.ts): widen runHeadless getAppState/setAppState to HeadlessAppState
      () => headlessStore.getState() as AppState,
      updater => headlessStore.setState(prev => updater(prev as AppState)),
      commandsHeadless,
      tools,
      sdkMcpConfigs,
      activeAgents,
      {
        subscribeAppState: headlessStore.subscribe,
        continue: options.continue,
        resume: options.resume,
        verbose: verbose,
        outputFormat: outputFormat,
        jsonSchema,
        permissionPromptToolName: options.permissionPromptTool,
        allowedTools,
        thinkingConfig,
        maxTurns: options.maxTurns ?? tryResolveMaxTurnsFromEnv(),
        maxBudgetUsd: options.maxBudgetUsd,
        taskBudget: options.taskBudget
          ? { total: options.taskBudget }
          : undefined,
        systemPrompt,
        appendSystemPrompt,
        appendSubagentSystemPrompt,
        userSpecifiedModel: effectiveModel,
        fallbackModel: userSpecifiedFallbackModel,
        teleport: teleport ?? undefined,
        sdkUrl,
        permissionModeSuppliedOnInvocation:
          permissionModeSuppliedOnInvocationFromKo({
            permissionModeCli,
            dangerouslySkipPermissions,
            agentPermissionMode: agentCli
              ? activeAgents.find(a => a.agentType === agentCli)?.permissionMode
              : undefined,
          }),
        replayUserMessages: effectiveReplayUserMessages,
        includePartialMessages: effectiveIncludePartialMessages,
        sessionMirror: Boolean(sessionMirror),
        forwardSubagentText: effectiveForwardSubagentText,
        forkSession: options.forkSession || false,
        replyOnResume: options.replyOnResume || false,
        resumeSessionAt: options.resumeSessionAt || undefined,
        rewindFiles: options.rewindFiles,
        enableAuthStatus: options.enableAuthStatus,
        agent: agentCli,
        workload: options.workload,
        setupTrigger: setupTrigger ?? undefined,
        sessionStartHooksPromise,
      },
    )
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`Error: ${msg}\n`)
    await gracefulShutdown(1)
  }
}

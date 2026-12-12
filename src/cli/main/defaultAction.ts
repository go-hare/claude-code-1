import { feature } from 'bun:bundle'
import type { Root } from '@anthropic/ink'
import {
  getActiveAgentsFromList,
  isBuiltInAgent,
  parseAgentsFromJsonOrThrow,
} from 'src/tools/AgentTool/loadAgentsDir.js'
import type { Command as CommanderCommand } from '@commander-js/extra-typings'
import chalk from 'chalk'
import { readFileSync, statSync } from 'fs'
import uniqBy from 'lodash-es/uniqBy.js'
import { resolve } from 'path'
import {
  getInitialMainLoopModel,
  getIsNonInteractiveSession,
  getResolvedOrgDefault,
  getRestrictedSession,
  getSessionId,
  getUserMsgOptIn,
  setAdditionalDirectoriesForClaudeMd,
  setInitialEnvDefaultModel,
  setInitialMainLoopModel,
  setKairosActive,
  setMainLoopModelOverride,
  setMainThreadAgentType,
  setRestrictedSession,
  setSessionBypassPermissionsMode,
  setThinkingDisplayExplicit,
  setUserMsgOptIn,
} from '../../bootstrap/state.js'
import { getOauthConfig } from '../../constants/oauth.js'
import {
  getSystemContext,
  getUserContextReadAhead,
  USER_CONTEXT_READ_AHEAD_TTL_MS,
} from '../../context.js'
import type { StatsStore } from '../../context/stats.js'
import {
  awaitGrowthBookBeforePermissionMode,
  getFeatureValue_CACHED_MAY_BE_STALE,
  hasGrowthBookEnvOverride,
  initializeGrowthBook,
  resetGrowthBook,
} from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { fetchBootstrapData } from '../../services/api/bootstrap.js'
import {
  type DownloadResult,
  downloadSessionFiles,
  type FilesApiConfig,
  parseFileSpecs,
} from '../../services/api/filesApi.js'
import { prefetchPassesEligibility } from '../../services/api/referral.js'
import { checkQuotaStatus } from '../../services/claudeAiLimits.js'
import { logPermissionContextForAnts } from '../../services/internalLogging.js'
import { initializeLspServerManager } from '../../services/lsp/manager.js'
import { prefetchAllMcpResources } from '../../services/mcp/client.js'
import type {
  McpSdkServerConfig,
  ScopedMcpServerConfig,
} from '../../services/mcp/types.js'
import type { AppState } from '../../state/AppStateStore.js'
import {
  canUserConfigureAdvisor,
  getInitialAdvisorSetting,
  isAdvisorEnabled,
  isValidAdvisorModel,
  modelSupportsAdvisor,
} from '../../utils/advisor.js'
import { resolveRunnerSystemPromptSemantics } from '../../self-hosted-runner/sessionChild.js'
import { isAgentSwarmsEnabled } from '../../utils/agentSwarmsEnabled.js'
import { logContextMetrics } from '../../utils/api.js'
import { isInBundledMode } from '../../utils/bundledMode.js'
import { registerCleanup } from '../../utils/cleanupRegistry.js'
import {
  countConcurrentSessions,
  registerSession,
  updateSessionName,
} from '../../utils/concurrentSessions.js'
import {
  checkHasTrustDialogAccepted,
  getGlobalConfig,
  saveGlobalConfig,
} from '../../utils/config.js'
import { getCwd } from '../../utils/cwd.js'
import { logForDebugging } from '../../utils/debug.js'
import { logForDiagnosticsNoPII } from '../../utils/diagLogs.js'
import { seedEarlyInput } from '../../utils/earlyInput.js'
import { getInitialEffortSetting } from '../../utils/effort.js'
import { isBareMode, isEnvTruthy } from '../../utils/envUtils.js'
import { errorMessage, getErrnoCode } from '../../utils/errors.js'
import { refreshExampleCommands } from '../../utils/exampleCommands.js'
import {
  prefetchFastModeStatus,
  resolveFastModeStatusFromCache,
} from '../../utils/fastMode.js'
import type { FpsMetrics } from '../../utils/fpsTracker.js'
import {
  consumeRelaunchResumeHintFlags,
  extractResumeHintLaunchFlags,
  gracefulShutdownSync,
  setResumeHintLaunchFlags,
} from '../../utils/gracefulShutdown.js'
import { applyMainThreadAgentHooks } from '../../utils/hooks/applyMainThreadAgentHooks.js'
import {
  enableStopHookEventsFromEnv,
  setAllHookEventsEnabled,
} from '../../utils/hooks/hookEvents.js'
import { safeParseJSON } from '../../utils/json.js'
import { logError } from '../../utils/log.js'
import { applyConfigEnvironmentVariables } from '../../utils/managedEnv.js'
import {
  getDefaultMainLoopModel,
  getUserSpecifiedModelSetting,
  normalizeModelStringForAPI,
  parseUserSpecifiedModel,
} from '../../utils/model/model.js'
import {
  formatDeniedModelsBlockMessage,
  isModelAllowed,
  resolveFallbackModelList,
  stepDownRestrictedFamilyAliasPick,
  stepDownUnavailableDefaultModel,
} from '../../utils/model/modelAllowlist.js'
import { modelSupportsAutoMode } from '../../utils/betas.js'
import { isAutoModeActive } from '../../utils/permissions/autoModeState.js'
import { ensureModelStringsInitialized } from '../../utils/model/modelStrings.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import {
  applyRepinnedWorktreeAddDirsToPermissionContext,
  getWorktreeAddDirPinState,
  initialPermissionModeFromCLI,
  isDefaultPermissionModeAuto,
  repinAddDirsAfterWorktreeEnter,
} from '../../utils/permissions/permissionSetup.js'
import { getPlatform } from '../../utils/platform.js'
import { cleanupOrphanedPluginVersionsInBackground } from '../../utils/plugins/cacheUtils.js'
import { initializeVersionedPlugins } from '../../utils/plugins/installedPluginsManager.js'
import { getGlobExclusionsForPluginCache } from '../../utils/plugins/orphanedPluginFilter.js'
import { mergeCliAgentsIntoDefinitions } from '../../utils/plugins/refresh.js'
import { writeToStderr } from '../../utils/process.js'
import {
  isIncludePartialMessagesEnabled,
  isProactiveEnvEnabled,
  isRemoteEnvEnabled,
} from '../../utils/residualFinalEnvGates.js'
import {
  foldRestrictedLaunchOptions,
  RESTRICTED_CLOUD_SSH_REFUSE,
  refuseRestrictedBypass,
} from '../../utils/restricted.js'
import { getBootstrapSessionHost, HostSlot } from '../../utils/sessionHost.js'
import { getSessionIngressAuthToken } from '../../utils/sessionIngressAuth.js'
import {
  processSessionStartHooks,
  processSetupHooks,
} from '../../utils/sessionStart.js'
import {
  cacheSessionTitle,
  saveAgentSetting,
  sessionIdExists,
} from '../../utils/sessionStorage.js'
import {
  getInitialSettings,
  getSettingsForSource,
} from '../../utils/settings/settings.js'
import { profileCheckpoint } from '../../utils/startupProfiler.js'
import { setSystemPromptSnapshotOption } from '../../utils/systemPromptSnapshot.js'
import {
  DEFAULT_TASKS_MODE_TASK_LIST_ID,
  restoreSessionTaskListId,
  setSessionTaskListId,
} from '../../utils/tasks.js'
import {
  isThinkingDisplay,
  isThinkingDisplayOmittedByDefault,
  resolveThinkingDisplay,
  shouldEnableThinkingByDefault,
  type ThinkingConfig,
  type ThinkingDisplay,
} from '../../utils/thinking.js'
import { validateUuid } from '../../utils/uuid.js'
import {
  getTmuxInstallInstructions,
  isTmuxAvailable,
  parsePRReference,
} from '../../utils/worktree.js'
import { isWorktreeModeEnabled } from '../../utils/worktreeModeEnabled.js'
import {
  applyHomeSettingsHostConsent,
  applyMayForwardHomeSettings,
  isCloudRemoteLaunch,
  parseCloudLaunch,
} from '../cloudSession.js'
import {
  preloadCommandAssembly,
  primeBundledCommandSources,
  resolveCommandAssembly,
} from '../commandAssembly.js'
import { fatalDeniedAtStart } from '../deniedAtStart.js'
import { emitClaudeAppsGatewayStartupWarnings } from '../handlers/claudeAppsGateway.js'
import {
  getCommandWordHint,
  isRetiredCommandWord,
} from '../handlers/cliSubcommandHint.js'
import {
  extractTeammateOptions,
  getInputPrompt,
  isCoordinatorModeEnv,
  loadCoordinatorModeModule,
  logManagedSettings,
  logTenguInit,
  maybeActivateBrief,
  maybeActivateProactive,
  type TeammateOptions,
} from '../mainBootstrap.js'
import { determineMainLaunchMode } from '../modeDispatch.js'
import {
  determineSetupTrigger,
  runSessionStartupSideEffects,
  runStartupPrefetches,
  runVersionedPluginStartup,
} from '../startupAssembly.js'
import { isViolinWoodEnabled } from '../violinWood.js'
import {
  kickoffStartupMcpConfigLoads,
  setupDynamicMcpConfig,
} from './mcpStartup.js'
import {
  initializeCodeModeAndTools,
  initializeStartupPermissions,
  parseStartupChannels,
  validateStreamAndPrintFlags,
} from './permissionsAndTools.js'
import { getTeammateUtils } from './teammateUtils.js'
import type {
  MainResumeContext,
  PendingAssistantChat,
  PendingSSH,
  RootCliOptions,
} from './types.js'

// Lazy require to avoid circular dependency: teammate.ts -> AppState.tsx -> ...
/* eslint-disable @typescript-eslint/no-require-imports */
const getTeammatePromptAddendum = () =>
  require('../../utils/swarm/teammatePromptAddendum.js') as typeof import('../../utils/swarm/teammatePromptAddendum.js')
const getTeammateModeSnapshot = () =>
  require('../../utils/swarm/backends/teammateModeSnapshot.js') as typeof import('../../utils/swarm/backends/teammateModeSnapshot.js')
const assistantModule = feature('KAIROS')
  ? (require('../../assistant/index.js') as typeof import('../../assistant/index.js'))
  : null
const kairosGate = feature('KAIROS')
  ? (require('../../assistant/gate.js') as typeof import('../../assistant/gate.js'))
  : null
const autoModeStateModule = feature('TRANSCRIPT_CLASSIFIER')
  ? (require('../../utils/permissions/autoModeState.js') as typeof import('../../utils/permissions/autoModeState.js'))
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

const MAX_AGENTS_FILE_BYTES = 256 * 1024 * 1024

export const AGENTS_FILE_REQUIRES_PRINT_ERROR =
  'Error: --agents takes a JSON object, or a file path only with --print (-p). Pass the agents as inline JSON, or run with -p to read them from a file.'

const sessionFallbackModelChainSlot = new HostSlot<{ chain: string[] }>(() => ({
  chain: [],
}))

/** Official 2.1.337 `vXd`: store the resolved ordered fallback model chain. */
export function setSessionFallbackModelChain(chain: readonly string[]): void {
  sessionFallbackModelChainSlot.of(getBootstrapSessionHost()).chain = [...chain]
}

/** Official 2.1.337 `ACo`: read the resolved ordered fallback model chain. */
export function getSessionFallbackModelChain(): readonly string[] {
  return sessionFallbackModelChainSlot.of(getBootstrapSessionHost()).chain
}

/**
 * Official 2.1.337 (`chunk-e6tajm8b.js@12568` `y5d`/`XJa`/`Me`):
 * Resolve the full ordered `--fallback-model` chain (up to 3 models, preserving
 * comma-separated order instead of truncating to `[0]`).
 */
export function resolveCliFallbackModelChain(
  cliFallbackModel: string | undefined,
  settingsFallbackModel?: string | readonly string[],
  opts?: {
    isAllowed?: (model: string) => boolean
    defaultModel?: () => string
    maxItems?: number
  },
): { chain: string[]; serialized: string | undefined } {
  const defaultModelFn = opts?.defaultModel ?? getDefaultMainLoopModel
  const rawSource =
    cliFallbackModel !== undefined && cliFallbackModel.trim() !== ''
      ? cliFallbackModel
      : settingsFallbackModel
  const resolvedList = rawSource
    ? resolveFallbackModelList(rawSource, {
        defaultModel: defaultModelFn,
        isAllowed: opts?.isAllowed,
        maxItems: opts?.maxItems,
      })
    : undefined
  if (resolvedList && resolvedList.length > 0) {
    return {
      chain: resolvedList,
      serialized: resolvedList.join(','),
    }
  }
  const fallbackSerialized =
    cliFallbackModel === 'default' ? defaultModelFn() : cliFallbackModel
  return {
    chain: [],
    serialized: fallbackSerialized,
  }
}

/** Official 2.1.337 `DLr`: detect whether `--agents` is inline JSON vs file path. */
export function isInlineJsonAgentsArg(raw: string): boolean {
  const trimmed = raw.replace(/^\uFEFF/, '').trimStart()
  return trimmed.startsWith('{') || safeParseJSON(trimmed, false) !== null
}

/**
 * Official 2.1.337 (`chunk-rv79w4wq.js` `DLr`/`YUl` + `chunk-wrpzfabt.js@80263`):
 * Parse `--agents <json-or-file>` from inline JSON or (in `--print` / non-interactive
 * mode) from a regular readable JSON file on disk.
 */
export function resolveAgentsCliInput(
  rawAgents: string,
  opts?: { isPrintOrNonInteractive?: boolean },
):
  | {
      ok: true
      json: string
      parsed: Record<string, unknown>
      filePath?: string
    }
  | { ok: false; error: string } {
  if (isInlineJsonAgentsArg(rawAgents)) {
    const parsed = safeParseJSON(rawAgents.replace(/^\uFEFF/, ''), false)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        error: 'Error: Invalid --agents configuration: expected a JSON object',
      }
    }
    return {
      ok: true,
      json: rawAgents,
      parsed: parsed as Record<string, unknown>,
    }
  }

  if (opts?.isPrintOrNonInteractive === false) {
    return { ok: false, error: AGENTS_FILE_REQUIRES_PRINT_ERROR }
  }

  const filePath = resolve(rawAgents)
  let rawContent: string
  try {
    const info = statSync(filePath)
    if (!info.isFile()) {
      return {
        ok: false,
        error: `Error reading --agents file ${filePath}: path is not a regular file`,
      }
    }
    if (info.nlink > 1) {
      return {
        ok: false,
        error: `Error: --agents file has more than one hard link: ${filePath} (its other names are not write-protected; pass a file with one name)`,
      }
    }
    if (info.size > MAX_AGENTS_FILE_BYTES) {
      return {
        ok: false,
        error: `Error: --agents file is larger than ${MAX_AGENTS_FILE_BYTES} bytes: ${filePath}`,
      }
    }
    rawContent = readFileSync(filePath, 'utf8')
  } catch (err) {
    if (getErrnoCode(err) === 'ENOENT') {
      return {
        ok: false,
        error: `Error: --agents file not found: ${filePath} (a value that is not a JSON object is read as a file path)`,
      }
    }
    return {
      ok: false,
      error: `Error reading --agents file ${filePath}: ${errorMessage(err)}`,
    }
  }

  const parsed = safeParseJSON(rawContent.replace(/^\uFEFF/, ''), false)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: `Error: Invalid --agents configuration: expected a JSON object\n(read from ${filePath})`,
    }
  }
  return {
    ok: true,
    json: rawContent,
    parsed: parsed as Record<string, unknown>,
    filePath,
  }
}

export async function runDefaultAction(params: {
  prompt: string | undefined
  options: RootCliOptions
  program: CommanderCommand
  pendingSSH: PendingSSH | undefined
  pendingAssistantChat: PendingAssistantChat | undefined
}): Promise<void> {
  const { options, program, pendingSSH, pendingAssistantChat } = params
  let prompt = params.prompt

  profileCheckpoint('action_handler_start')

  // --bare = one-switch minimal mode. Sets SIMPLE so all the existing
  // gates fire (CLAUDE.md, skills, hooks inside executeHooks, agent
  // dir-walk). Must be set before setup() / any of the gated work runs.
  if (options.bare) {
    process.env.CLAUDE_CODE_SIMPLE = '1'
  }

  if (options.safeMode) {
    process.env.CLAUDE_CODE_SAFE_MODE = '1'
  }

  if (options.holdRepositoryWhileParked && !options.awaitClaim) {
    console.error(
      'Error: --hold-repository-while-parked requires --await-claim.',
    )
    process.exit(1)
  }

  // Official 2.1.345 (#350): `claude login` and `claude logout` ALWAYS point
  // users to `claude auth login` / `claude auth logout` in BOTH interactive TTY
  // and non-TTY invocations, instead of starting a session.
  if (
    typeof prompt === 'string' &&
    !options.print &&
    !options.continue &&
    !options.resume
  ) {
    const lowerPrompt = prompt.trim().toLowerCase()
    if (lowerPrompt === 'login' || lowerPrompt === 'logout') {
      const hint = getCommandWordHint(lowerPrompt)
      console.error(
        hint ??
          (lowerPrompt === 'login'
            ? 'To log in, run claude auth login'
            : 'To log out, run claude auth logout'),
      )
      process.exit(1)
    }
  }

  // Official 2.1.331 `Mn`/`Dn` (`Fo`/`Do`): when output is not a TTY and
  // the sole positional argument is a retired/non-command word (e.g. `config`,
  // `migrate-installer`, `login`, `logout`, `status`), print the helpful hint
  // instead of starting an unintended session.
  if (
    typeof prompt === 'string' &&
    !process.stdout.isTTY &&
    !options.print &&
    !options.continue &&
    !options.resume
  ) {
    const hint = getCommandWordHint(prompt)
    if (hint !== undefined) {
      console.error(
        `"${prompt}" isn't a Claude Code command, so this would have started a session.\n${hint}. To start a session, run this at a terminal. If you trust this folder, add -p and a prompt instead: -p runs the folder's hooks and settings.`,
      )
      process.exit(isRetiredCommandWord(prompt) ? 0 : 1)
    }
  }

  // Ignore "code" as a prompt - treat it the same as no prompt
  if (prompt === 'code') {
    logEvent('tengu_code_prompt_ignored', {})
    console.warn(
      chalk.yellow('Tip: You can launch Claude Code with just `claude`'),
    )
    prompt = undefined
  }

  // Official 2.1.326 #45 (`oTt`): warn when a prompt typed after `--add-dir`,
  // `--allowedTools`, or another variadic list option was absorbed as a value.
  {
    const { detectPromptReadAsOptionValue } = await import(
      '../promptAfterListOption.js'
    )
    const swallowedPrompt = detectPromptReadAsOptionValue(process.argv.slice(2))
    if (swallowedPrompt !== undefined && !prompt) {
      console.error(
        chalk.yellow(
          `Warning: ${swallowedPrompt.problem} · ${swallowedPrompt.fix}`,
        ),
      )
    }
  }

  // Log event for any single-word prompt
  if (
    prompt &&
    typeof prompt === 'string' &&
    !/\s/.test(prompt) &&
    prompt.length > 0
  ) {
    logEvent('tengu_single_word_prompt', { length: prompt.length })
  }

  // Assistant mode (KAIROS)
  let kairosEnabled = false
  let assistantTeamContext:
    | Awaited<
        ReturnType<
          NonNullable<typeof assistantModule>['initializeAssistantTeam']
        >
      >
    | undefined
  if (feature('KAIROS') && options.assistant && assistantModule) {
    assistantModule.markAssistantForced()
  }
  if (
    feature('KAIROS') &&
    assistantModule &&
    (assistantModule.isAssistantForced() || options.assistant === true) &&
    !options.agentId &&
    kairosGate
  ) {
    if (!checkHasTrustDialogAccepted()) {
      console.warn(
        chalk.yellow(
          'Assistant mode disabled: directory is not trusted. Accept the trust dialog and restart.',
        ),
      )
    } else {
      kairosEnabled =
        assistantModule.isAssistantForced() ||
        (await kairosGate.isKairosEnabled())
      if (kairosEnabled) {
        options.brief = true
        setKairosActive(true)
        assistantTeamContext = await assistantModule.initializeAssistantTeam()
      }
    }
  }

  setResumeHintLaunchFlags(
    options.sdkUrl !== undefined
      ? ''
      : (consumeRelaunchResumeHintFlags(program.options) ??
          extractResumeHintLaunchFlags(program.options, process.argv.slice(2))),
  )

  const {
    debug = false,
    debugToStderr = false,
    dangerouslySkipPermissions,
    allowDangerouslySkipPermissions = false,
    tools: baseTools = [],
    allowedTools = [],
    disallowedTools = [],
    mcpConfig = [],
    permissionMode: permissionModeCli,
    addDir = [],
    fallbackModel,
    betas = [],
    ide = false,
    sessionId,
    includeHookEvents,
    includePartialMessages,
    sessionMirror,
    forwardSubagentText,
    restricted: restrictedOpt,
  } = options

  const resolvedPrefill = options.prefill ?? options.prefillB64
  if (resolvedPrefill) {
    seedEarlyInput(resolvedPrefill)
  }

  // Promise for file downloads - started early, awaited before REPL renders
  let fileDownloadPromise: Promise<DownloadResult[]> | undefined

  const agentsJson = options.agents
  const agentCli = options.agent
  if (feature('BG_SESSIONS') && agentCli) {
    process.env.CLAUDE_CODE_AGENT = agentCli
  }

  // Official 2.1.337 (`chunk-2wxxezyv.js@5938` `jDe`): configure host-scoped
  // `--system-prompt-snapshot <on|off>` runtime behavior.
  setSystemPromptSnapshotOption(options.systemPromptSnapshot)

  // densable 2.1.248 launch sticky for keepParent /fork (Ie.#w / #L / #g):
  //   Cwn(Win(C)) + Rwn({appendSystemPrompt, agent, agents}) + qYe/rti argv
  //   #w = forkRestrictedLaunchConfig — NOT #1 Yk / restrictedSession (#l)
  try {
    const {
      setForkReplayLaunchConfig,
      setForkRestrictedLaunchConfig,
      setReplConfigArgv,
      setSettingsEffortAtStartup,
      isForkRestrictedLaunchOptions,
      buildReplConfigArgv,
    } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../utils/forkReplayLaunchConfig.js') as typeof import('../../utils/forkReplayLaunchConfig.js')
    const rawAppend =
      typeof options.appendSystemPrompt === 'string'
        ? options.appendSystemPrompt
        : undefined
    // densable Rwn / Iei
    setForkReplayLaunchConfig({
      ...(typeof rawAppend === 'string' &&
        rawAppend !== '' && { appendSystemPrompt: rawAppend }),
      ...(options.systemPromptSnapshot !== undefined && {
        systemPromptSnapshot: options.systemPromptSnapshot,
      }),
      ...(typeof agentCli === 'string' &&
        agentCli !== '' && { agent: agentCli }),
      ...(typeof agentsJson === 'string' &&
        agentsJson !== '' && { agents: agentsJson }),
    })
    // official Cwn(Win(C)) @191374601 — sticky #w for GC()/nZ_/Hei()
    setForkRestrictedLaunchConfig(
      isForkRestrictedLaunchOptions({
        systemPrompt: options.systemPrompt,
        systemPromptFile: options.systemPromptFile,
        appendSystemPromptFile: options.appendSystemPromptFile,
        permissionPromptTool: options.permissionPromptTool,
        settingSources: options.settingSources,
        managedSettings: options.managedSettings,
        tools: options.tools,
      }),
    )
    // densable rti([...Q4t(J4t({...})), fallback-model, allow-dangerously…, channels])
    setReplConfigArgv(
      buildReplConfigArgv({
        settings:
          typeof options.settings === 'string' ? options.settings : undefined,
        pluginDir: options.pluginDir,
        // densable gXe includes pluginDirNoMcp (Hfe)
        pluginDirNoMcp: options.pluginDirNoMcp,
        addDir: options.addDir,
        mcpConfig: options.mcpConfig,
        strictMcpConfig: Boolean(options.strictMcpConfig),
        fallbackModel:
          typeof options.fallbackModel === 'string'
            ? options.fallbackModel
            : undefined,
        allowDangerouslySkipPermissions: Boolean(
          options.allowDangerouslySkipPermissions,
        ),
        disableSlashCommands: Boolean(options.disableSlashCommands),
        channels: options.channels,
      }),
    )
    // densable O_s(M_s) — settings effort baseline for /tui nMr/kXs carry
    const settingsEffort = getInitialEffortSetting()
    setSettingsEffortAtStartup(
      typeof settingsEffort === 'string' ? settingsEffort : undefined,
    )
  } catch {
    /* optional at launch */
  }

  // Extract these separately so they can be modified if needed
  let outputFormat = options.outputFormat
  let inputFormat = options.inputFormat
  let verbose = options.verbose ?? getGlobalConfig().verbose
  let print = options.print
  const initFlag = options.init ?? false
  const initOnly = options.initOnly ?? false
  const maintenance = options.maintenance ?? false

  // Official 208: if (!print && stdout.isTTY && screenReader) console.log(banner)
  // densable 2.1.217: after banner, Yqc() starts SR startup quiet window
  if (!print && process.stdout.isTTY) {
    const { formatScreenReaderModeBanner } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../utils/screenReaderGate.js') as typeof import('../../utils/screenReaderGate.js')
    const banner = formatScreenReaderModeBanner()
    if (banner !== null) {
      console.log(banner)
      try {
        const { markScreenReaderStartupQuietStart } =
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          require('@anthropic/ink') as typeof import('@anthropic/ink')
        markScreenReaderStartupQuietStart()
      } catch {
        // ink package optional in some test entrypoints
      }
    }
  }

  if (options.excludeDynamicSystemPromptSections) {
    process.env.CLAUDE_CODE_EXCLUDE_DYNAMIC_CONTEXT = '1'
  }

  const disableSlashCommands = options.disableSlashCommands || false

  // Extract tasks mode options (ant-only)
  const tasksOption = process.env.USER_TYPE === 'ant' && options.tasks
  const taskListId = tasksOption
    ? typeof tasksOption === 'string'
      ? tasksOption
      : DEFAULT_TASKS_MODE_TASK_LIST_ID
    : undefined
  if (process.env.USER_TYPE === 'ant' && taskListId) {
    process.env.CLAUDE_CODE_TASK_LIST_ID = taskListId
  }
  // #1252: consume internal session task list ID override if passed.
  const internalSessionTaskListId =
    process.env.CLAUDE_INTERNAL_SESSION_TASK_LIST_ID?.trim()
  delete process.env.CLAUDE_INTERNAL_SESSION_TASK_LIST_ID
  if (
    internalSessionTaskListId &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(internalSessionTaskListId)
  ) {
    setSessionTaskListId(internalSessionTaskListId)
  }

  // Extract worktree option
  const worktreeOption = isWorktreeModeEnabled() ? options.worktree : undefined
  let worktreeName =
    typeof worktreeOption === 'string' ? worktreeOption : undefined
  const worktreeEnabled = worktreeOption !== undefined

  let worktreePRNumber: number | undefined
  if (worktreeName) {
    const prNum = parsePRReference(worktreeName)
    if (prNum !== null) {
      worktreePRNumber = prNum
      worktreeName = undefined
    }
  }

  // Extract tmux option (requires --worktree)
  const tmuxEnabled = isWorktreeModeEnabled() && options.tmux === true
  if (tmuxEnabled) {
    if (!worktreeEnabled) {
      process.stderr.write(chalk.red('Error: --tmux requires --worktree\n'))
      process.exit(1)
    }
    if (getPlatform() === 'windows') {
      process.stderr.write(
        chalk.red('Error: --tmux is not supported on Windows\n'),
      )
      process.exit(1)
    }
    if (!(await isTmuxAvailable())) {
      process.stderr.write(
        chalk.red(
          `Error: tmux is not installed.\n${getTmuxInstallInstructions()}\n`,
        ),
      )
      process.exit(1)
    }
  }

  // Extract teammate options (for tmux-spawned agents)
  let storedTeammateOpts: TeammateOptions | undefined
  if (isAgentSwarmsEnabled()) {
    const teammateOpts = extractTeammateOptions(options)
    storedTeammateOpts = teammateOpts

    const hasAnyTeammateOpt =
      teammateOpts.agentId || teammateOpts.agentName || teammateOpts.teamName
    const hasAllRequiredTeammateOpts =
      teammateOpts.agentId && teammateOpts.agentName && teammateOpts.teamName

    if (hasAnyTeammateOpt && !hasAllRequiredTeammateOpts) {
      process.stderr.write(
        chalk.red(
          'Error: --agent-id, --agent-name, and --team-name must all be provided together\n',
        ),
      )
      process.exit(1)
    }

    if (
      teammateOpts.agentId &&
      teammateOpts.agentName &&
      teammateOpts.teamName
    ) {
      getTeammateUtils().setDynamicTeamContext?.({
        agentId: teammateOpts.agentId,
        agentName: teammateOpts.agentName,
        teamName: teammateOpts.teamName,
        color: teammateOpts.agentColor,
        planModeRequired: teammateOpts.planModeRequired ?? false,
        parentSessionId: teammateOpts.parentSessionId,
      })
    }

    if (teammateOpts.teammateMode) {
      getTeammateModeSnapshot().setCliTeammateModeOverride?.(
        teammateOpts.teammateMode,
      )
    }
  }

  // Extract remote sdk options
  const sdkUrl = options.sdkUrl ?? undefined

  // Official INCLUDE_PARTIAL_MESSAGES densable (used by sandbox gateway for baku).
  const effectiveIncludePartialMessages =
    includePartialMessages || isIncludePartialMessagesEnabled()

  if (includeHookEvents || isRemoteEnvEnabled()) {
    setAllHookEventsEnabled(true)
  }
  enableStopHookEventsFromEnv()

  // Auto-set input/output formats, verbose mode, and print mode when SDK URL is provided
  if (sdkUrl) {
    if (!inputFormat) {
      inputFormat = 'stream-json'
    }
    if (!outputFormat) {
      outputFormat = 'stream-json'
    }
    if (options.verbose === undefined) {
      verbose = true
    }
    if (!options.print) {
      print = true
    }
  }

  // Official 2.1.333 (#325 `Hgt`): stop launch before granting tools when
  // `--allowedTools` or `--tools` consumed several values that look like a
  // prompt or non-tool tokens (unless input is stream-json or bg session).
  if (
    inputFormat !== 'stream-json' &&
    process.env.CLAUDE_CODE_SESSION_KIND !== 'bg'
  ) {
    const { formatToolListLaunchStopError } = await import(
      '../toolListWarnings.js'
    )
    const toolListStopError = formatToolListLaunchStopError(
      process.argv.slice(2),
    )
    if (toolListStopError !== undefined) {
      console.error(toolListStopError)
      process.exit(1)
    }
  }

  const teleport = options.teleport ?? null

  // densable os() @191780828 — `--cloud` / `--remote` alias / `--environment`
  const cloudParsed = await parseCloudLaunch(options, {
    prompt: typeof prompt === 'string' ? prompt : undefined,
    sessionId,
    outputFormat,
    inputFormat,
    hasSdkUrl: Boolean(sdkUrl),
    nonInteractive: getIsNonInteractiveSession(),
    hasConnect: false,
    hasSSH: Boolean(pendingSSH?.host),
    hasAssistant: Boolean(
      pendingAssistantChat?.sessionId || pendingAssistantChat?.discover,
    ),
    isViolinWoodEnabled,
  })
  if (!cloudParsed.ok) {
    process.stderr.write(`${cloudParsed.error}\n`)
    process.exit(1)
  }
  const cloudLaunch = cloudParsed.value
  applyMayForwardHomeSettings(cloudLaunch.forwardHomeSettings)
  applyHomeSettingsHostConsent(cloudLaunch.homeSettingsConsent)
  const remote = cloudLaunch.remote

  const remoteControlOption = options.remoteControl ?? options.rc
  let remoteControl = false
  const remoteControlName =
    typeof remoteControlOption === 'string' && remoteControlOption.length > 0
      ? remoteControlOption
      : undefined

  const watchArtifactRaw =
    options.watchArtifact ?? options.watchArtifactNoAutoreact
  if (watchArtifactRaw !== undefined) {
    const {
      parseWatchArtifactArg,
      setPendingWatchArtifact,
      WATCH_ARTIFACT_REMOTE,
      WATCH_ARTIFACT_INTERACTIVE,
    } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../watchArtifactCli.js') as typeof import('../watchArtifactCli.js')
    if (process.env.CLAUDE_CODE_REMOTE) {
      console.error(WATCH_ARTIFACT_REMOTE)
      process.exit(1)
    }
    if (getIsNonInteractiveSession()) {
      console.error(WATCH_ARTIFACT_INTERACTIVE)
      process.exit(1)
    }
    const parsedWatch = parseWatchArtifactArg(watchArtifactRaw)
    if ('error' in parsedWatch) {
      console.error(parsedWatch.error)
      process.exit(1)
    }
    setPendingWatchArtifact({
      ...parsedWatch,
      autoReactDisarmed: typeof options.watchArtifactNoAutoreact === 'string',
    })
  }

  const clientDataUrl = options.clientDataUrl
  if (clientDataUrl) {
    process.env.CLAUDE_CODE_CLIENT_DATA_URL = clientDataUrl
  }

  // Official 2.1.332 (#46 `Fcr`): when running under Remote Control
  // (`CLAUDE_CODE_REMOTE_SESSION_ID`), adopt the deterministic UUIDv5 derived
  // from that ID before MCP servers start so local MCP servers see the same
  // session ID after a Remote Control process restart.
  if (!sessionId && !options.continue && !options.resume) {
    const { deriveRootSessionIdFromRemoteEnv } = await import(
      '../../utils/sessionUrl.js'
    )
    const derivedRemoteId = deriveRootSessionIdFromRemoteEnv()
    if (derivedRemoteId !== null && derivedRemoteId !== getSessionId()) {
      const { switchSession } = await import('../../bootstrap/state.js')
      const { asSessionId } = await import('../../types/ids.js')
      switchSession(asSessionId(derivedRemoteId), null, 'remote_attach')
    }
  }

  // Validate session ID if provided
  if (sessionId) {
    if ((options.continue || options.resume) && !options.forkSession) {
      process.stderr.write(
        chalk.red(
          'Error: --session-id can only be used with --continue or --resume if --fork-session is also specified.\n',
        ),
      )
      process.exit(1)
    }

    if (!sdkUrl) {
      const validatedSessionId = validateUuid(sessionId)
      if (!validatedSessionId) {
        process.stderr.write(
          chalk.red('Error: Invalid session ID. Must be a valid UUID.\n'),
        )
        process.exit(1)
      }

      if (sessionIdExists(validatedSessionId)) {
        process.stderr.write(
          chalk.red(
            `Error: Session ID ${validatedSessionId} is already in use.\n`,
          ),
        )
        process.exit(1)
      }
    }
  }

  // Download file resources if specified via --file flag
  const fileSpecs = options.file
  if (fileSpecs && fileSpecs.length > 0) {
    const sessionToken = getSessionIngressAuthToken()
    if (!sessionToken) {
      process.stderr.write(
        chalk.red(
          'Error: Session token required for file downloads. CLAUDE_CODE_SESSION_ACCESS_TOKEN must be set.\n',
        ),
      )
      process.exit(1)
    }

    const fileSessionId =
      process.env.CLAUDE_CODE_REMOTE_SESSION_ID || getSessionId()

    const files = parseFileSpecs(fileSpecs)
    if (files.length > 0) {
      const config: FilesApiConfig = {
        baseUrl:
          process.env.ANTHROPIC_BASE_URL || getOauthConfig().BASE_API_URL,
        oauthToken: sessionToken,
        sessionId: fileSessionId,
      }

      fileDownloadPromise = downloadSessionFiles(files, config)
    }
  }

  const isNonInteractiveSession = getIsNonInteractiveSession()

  if (fallbackModel && options.model && fallbackModel === options.model) {
    process.stderr.write(
      chalk.red(
        'Error: Fallback model cannot be the same as the main model. Please specify a different model for --fallback-model.\n',
      ),
    )
    process.exit(1)
  }

  const isSelfHostedRunnerChild =
    isEnvTruthy(process.env.CLAUDE_CODE_SELF_HOSTED_RUNNER) ||
    process.env.CLAUDE_CODE_RUNNER_SERVER_SYSTEM_PROMPT !== undefined

  // Handle system prompt options
  let systemPrompt = options.systemPrompt
  let systemPromptFileContent: string | undefined
  if (options.systemPromptFile) {
    if (options.systemPrompt && !isSelfHostedRunnerChild) {
      process.stderr.write(
        chalk.red(
          'Error: Cannot use both --system-prompt and --system-prompt-file. Please use only one.\n',
        ),
      )
      process.exit(1)
    }

    try {
      const filePath = resolve(options.systemPromptFile)
      systemPromptFileContent = readFileSync(filePath, 'utf8')
      if (!isSelfHostedRunnerChild) {
        systemPrompt = systemPromptFileContent
      }
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ENOENT') {
        process.stderr.write(
          chalk.red(
            `Error: System prompt file not found: ${resolve(options.systemPromptFile)}\n`,
          ),
        )
        process.exit(1)
      }
      process.stderr.write(
        chalk.red(`Error reading system prompt file: ${errorMessage(error)}\n`),
      )
      process.exit(1)
    }
  }

  // Handle append system prompt options
  let appendSystemPrompt = options.appendSystemPrompt
  let appendSystemPromptFileContent: string | undefined
  const appendSubagentSystemPrompt =
    typeof options.appendSubagentSystemPrompt === 'string'
      ? options.appendSubagentSystemPrompt
      : undefined
  if (appendSubagentSystemPrompt) {
    const { implyAppendSubagentPromptEnv } = await import(
      '../../utils/appendSubagentPrompt.js'
    )
    implyAppendSubagentPromptEnv(appendSubagentSystemPrompt)
  }
  if (options.appendSystemPromptFile) {
    if (options.appendSystemPrompt && !isSelfHostedRunnerChild) {
      process.stderr.write(
        chalk.red(
          'Error: Cannot use both --append-system-prompt and --append-system-prompt-file. Please use only one.\n',
        ),
      )
      process.exit(1)
    }

    try {
      const filePath = resolve(options.appendSystemPromptFile)
      appendSystemPromptFileContent = readFileSync(filePath, 'utf8')
      if (!isSelfHostedRunnerChild) {
        appendSystemPrompt = appendSystemPromptFileContent
      }
    } catch (error) {
      const code = getErrnoCode(error)
      if (code === 'ENOENT') {
        process.stderr.write(
          chalk.red(
            `Error: Append system prompt file not found: ${resolve(options.appendSystemPromptFile)}\n`,
          ),
        )
        process.exit(1)
      }
      process.stderr.write(
        chalk.red(
          `Error reading append system prompt file: ${errorMessage(error)}\n`,
        ),
      )
      process.exit(1)
    }
  }

  // Official 2.1.345 (#369): Under self-hosted runner, wrapper --system-prompt
  // / --append-system-prompt add to the server's prompt, while *-file flags
  // replace the server's prompt slot.
  if (isSelfHostedRunnerChild) {
    const resolvedPrompt = resolveRunnerSystemPromptSemantics({
      serverSystemPrompt: process.env.CLAUDE_CODE_RUNNER_SERVER_SYSTEM_PROMPT,
      serverAppendSystemPrompt:
        process.env.CLAUDE_CODE_RUNNER_SERVER_APPEND_SYSTEM_PROMPT,
      wrapperSystemPrompt: options.systemPrompt,
      wrapperAppendSystemPrompt: options.appendSystemPrompt,
      wrapperSystemPromptFileContent: systemPromptFileContent,
      wrapperAppendSystemPromptFileContent: appendSystemPromptFileContent,
    })
    systemPrompt = resolvedPrompt.systemPrompt
    appendSystemPrompt = resolvedPrompt.appendSystemPrompt
  }

  // Add teammate-specific system prompt addendum for tmux teammates
  if (
    isAgentSwarmsEnabled() &&
    storedTeammateOpts?.agentId &&
    storedTeammateOpts?.agentName &&
    storedTeammateOpts?.teamName
  ) {
    const addendum = getTeammatePromptAddendum().TEAMMATE_SYSTEM_PROMPT_ADDENDUM
    appendSystemPrompt = appendSystemPrompt
      ? `${appendSystemPrompt}\n\n${addendum}`
      : addendum
  }

  // densable 2.1.243 #13 — official Vo/wd before qc: wait up to 1500ms
  await awaitGrowthBookBeforePermissionMode()

  const inheritPermissionModeCli = options.inheritPermissionMode
  const { mode: permissionMode, notification: permissionModeNotification } =
    initialPermissionModeFromCLI({
      permissionModeCli,
      inheritPermissionModeCli,
      dangerouslySkipPermissions,
    })

  // official zin @182966251 then c7e(xe) + D2n({restricted, permissionMode, allowDangerouslySkipPermissions})
  const { restricted } = foldRestrictedLaunchOptions(
    { restricted: Boolean(restrictedOpt) },
    getRestrictedSession(),
  )
  setRestrictedSession(restricted)
  const restrictedBypassRefuse = refuseRestrictedBypass({
    restricted,
    permissionMode,
    allowDangerouslySkipPermissions,
  })
  if (restrictedBypassRefuse) {
    process.stderr.write(chalk.red(`Error: ${restrictedBypassRefuse}\n`))
    process.exit(1)
  }
  if (
    restricted &&
    (Boolean(pendingSSH?.host) || isCloudRemoteLaunch(cloudLaunch))
  ) {
    process.stderr.write(chalk.red(`${RESTRICTED_CLOUD_SSH_REFUSE}\n`))
    process.exit(1)
  }

  setSessionBypassPermissionsMode(permissionMode === 'bypassPermissions')
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    if (
      options.enableAutoMode ||
      permissionModeCli === 'auto' ||
      (permissionMode === 'auto' &&
        !(autoModeStateModule?.isAutoModeFromFallback() ?? false)) ||
      (!permissionModeCli && isDefaultPermissionModeAuto())
    ) {
      autoModeStateModule?.setAutoModeFlagCli(true)
    }
  }

  // Phase A: dynamic MCP config, Chrome & Computer Use MCP, enterprise checks
  const mcpSetup = await setupDynamicMcpConfig({
    options,
    mcpConfig,
    sdkUrl,
    sessionId,
    allowedTools,
    appendSystemPrompt,
  })
  const dynamicMcpConfig = mcpSetup.dynamicMcpConfig
  const strictMcpConfig = mcpSetup.strictMcpConfig
  const enableClaudeInChrome = mcpSetup.enableClaudeInChrome
  appendSystemPrompt = mcpSetup.appendSystemPrompt

  // Store additional directories for CLAUDE.md loading
  setAdditionalDirectoriesForClaudeMd(addDir)

  // Phase B (part 1): channels & permission context
  const { devChannels } = parseStartupChannels({
    options,
    isNonInteractiveSession,
  })
  const permInit = await initializeStartupPermissions({
    options,
    baseTools,
    allowedTools,
    disallowedTools,
    restricted,
    permissionMode,
    allowDangerouslySkipPermissions,
    addDir,
    sdkUrl,
    worktreeEnabled,
  })
  const preSetupCwd = permInit.preSetupCwd
  let toolPermissionContext = permInit.toolPermissionContext
  const overlyBroadBashPermissions = permInit.overlyBroadBashPermissions

  // Official 2.1.328 (`Wut(ee, he)` + `uZr` engineStore fallback): register
  // the launch permission context and a live-context source closing over
  // `toolPermissionContext` so recursive CLAUDE.md / @include / .claude/rules
  // reads apply `Read(...)` deny rules against the same context the tools see
  // (including after `--worktree` + `--add-dir` repinning below). Registered
  // here (before the interactive or headless store exists) so both headless
  // and REPL loads are covered; the live getter is wired to the store below
  // where each is created.
  const {
    setClaudeMdPermissionContext,
    registerClaudeMdPermissionContextSource,
  } = await import('../../utils/claudemd.js')
  setClaudeMdPermissionContext(toolPermissionContext)
  // Default live source mirrors the launch context until a store-backed
  // getter replaces it at store creation.
  registerClaudeMdPermissionContextSource(() => toolPermissionContext)

  // Kick off MCP config loads & 3P catalog / gateway warnings
  const {
    claudeaiConfigPromise,
    mcpConfigPromise,
    mcpConfigStart,
    getMcpConfigResolvedMs,
  } = kickoffStartupMcpConfigLoads({
    isNonInteractiveSession,
    strictMcpConfig,
    dynamicMcpConfig,
  })

  // Official 2.1.325 (#1295) & 2.1.328: kick off 3P model catalog startup load
  const startupProvider = getAPIProvider()
  let thirdPartyModelCatalogStartupPromise: Promise<unknown> | undefined
  if (
    startupProvider === 'bedrock' ||
    startupProvider === 'vertex' ||
    startupProvider === 'mantle' ||
    startupProvider === 'foundry'
  ) {
    thirdPartyModelCatalogStartupPromise = import(
      '../../utils/model/thirdPartyModelUpgrade.js'
    )
      .then(mod =>
        mod.initThirdPartyModelCatalogStartup({
          headless: isNonInteractiveSession,
        }),
      )
      .catch(() => {})
  }
  if (startupProvider === 'gateway') {
    const gatewayPolicySettings = getSettingsForSource('policySettings')
    if (gatewayPolicySettings) {
      emitClaudeAppsGatewayStartupWarnings(
        {
          managedPolicies: [
            {
              payload: {
                settings: gatewayPolicySettings as Record<string, unknown>,
              },
            },
          ],
        },
        warning => {
          logForDebugging(`[gateway-startup] ${warning}`, { level: 'warn' })
          if (
            !isNonInteractiveSession ||
            (outputFormat !== 'json' && outputFormat !== 'stream-json')
          ) {
            process.stderr.write(`Warning: ${warning}\n`)
          }
        },
      )
    }
  }

  // Phase B (part 2): stream/print flag validation
  const { effectiveForwardSubagentText } = validateStreamAndPrintFlags({
    options,
    inputFormat,
    outputFormat,
    sdkUrl,
    effectiveIncludePartialMessages,
    forwardSubagentText,
    isNonInteractiveSession,
  })

  const effectivePrompt = prompt || ''
  let inputPrompt = await getInputPrompt(
    effectivePrompt,
    (inputFormat ?? 'text') as 'text' | 'stream-json',
  )
  profileCheckpoint('action_after_input_prompt')

  // Activate proactive mode BEFORE getTools() so SleepTool.isEnabled() passes
  maybeActivateProactive(options)

  // Phase B (part 3): Code Mode startup opt-in, tool pool, and --json-schema
  const codeModeTools = await initializeCodeModeAndTools({
    options,
    isNonInteractiveSession,
    remote,
    teleport,
    storedTeammateOpts,
    getRemoteControl: () => remoteControl,
    getToolPermissionContext: () => toolPermissionContext,
    outputFormat,
  })
  let codeModeDecision = codeModeTools.codeModeDecision
  const {
    buildCodeModeStartupInput,
    getToolsList,
    rebuildToolsForCodeModeSwitch,
    jsonSchema,
  } = codeModeTools

  // IMPORTANT: setup() must be called before any other code that depends on the cwd or worktree setup
  profileCheckpoint('action_before_setup')
  logForDebugging('[STARTUP] Running setup()...')
  const setupStart = Date.now()
  const { setup } = await import('../../setup.js')
  const messagingSocketPath = feature('UDS_INBOX')
    ? options.messagingSocketPath
    : undefined
  primeBundledCommandSources(process.env.CLAUDE_CODE_ENTRYPOINT)
  const worktreeProgressLabel =
    worktreePRNumber !== undefined
      ? `pr-${worktreePRNumber}`
      : (worktreeName ?? 'session')
  const worktreeProgressTimer =
    worktreeEnabled && !getIsNonInteractiveSession() && process.stderr.isTTY
      ? setTimeout(() => {
          process.stderr.write(
            `${chalk.dim(`Setting up worktree ${worktreeProgressLabel}\u2026`)}\n`,
          )
        }, 1000)
      : undefined
  const setupPromise = setup(
    preSetupCwd,
    permissionMode,
    allowDangerouslySkipPermissions,
    worktreeEnabled,
    worktreeName,
    tmuxEnabled,
    sessionId ? validateUuid(sessionId) : undefined,
    worktreePRNumber,
    messagingSocketPath,
  )
  const preloadedCommandAssembly = preloadCommandAssembly(
    preSetupCwd,
    worktreeEnabled,
  )
  try {
    await setupPromise
  } catch (err) {
    // #1927 (official RT + Zqo): write exit-cause and exit-detail on fatal
    // worktree chdir failure so daemon/bg callers see the exact cause.
    if (
      worktreeEnabled &&
      err &&
      typeof err === 'object' &&
      'syscall' in err &&
      (err as NodeJS.ErrnoException).syscall === 'chdir'
    ) {
      const errnoCode = (err as NodeJS.ErrnoException).code ?? 'unknown'
      const targetPath = (err as NodeJS.ErrnoException).path ?? ''
      const reason =
        errnoCode === 'ENOENT' || errnoCode === 'ENOTDIR'
          ? 'does not exist or is not a directory. It may have been removed out from under this session; retrying will recreate it.'
          : errnoCode === 'EACCES' || errnoCode === 'EPERM'
            ? `is not accessible (${errnoCode}). Check the directory's permissions.`
            : `cannot be entered (${errorMessage(err)}).`
      const detail = targetPath
        ? `Error: worktree directory ${targetPath} ${reason}`
        : `Error: worktree directory ${reason}`
      process.stderr.write(chalk.red(`${detail}\n`))
      logError(err instanceof Error ? err : new Error(String(err)))
      const { writeExitCause, writeExitDetail } = await import(
        '../../daemon/bgWorker.js'
      )
      writeExitCause(`worktree_chdir:${errnoCode}`)
      writeExitDetail(`worktree_chdir:${errnoCode}`, detail)
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
    throw err
  } finally {
    if (worktreeProgressTimer !== undefined) {
      clearTimeout(worktreeProgressTimer)
    }
  }
  logForDebugging(`[STARTUP] setup() completed in ${Date.now() - setupStart}ms`)
  let repinnedAddDirsForTrust: readonly string[] | undefined
  if (worktreeEnabled) {
    const previousPinnedAddDirs = [...getWorktreeAddDirPinState().pinned]
    const repinnedAddDirs = repinAddDirsAfterWorktreeEnter(getCwd())
    repinnedAddDirsForTrust = repinnedAddDirs
    if (addDir.length > 0) {
      const repinResult = await applyRepinnedWorktreeAddDirsToPermissionContext(
        toolPermissionContext,
        previousPinnedAddDirs,
        repinnedAddDirs,
      )
      toolPermissionContext = repinResult.toolPermissionContext
      // Refresh both the static fallback and clear CLAUDE.md memory caches so
      // early headless getUserContext() and interactive setup screens evaluate
      // against the repinned worktree permission boundaries.
      setClaudeMdPermissionContext(toolPermissionContext)
      repinResult.warnings.forEach(warning => {
        console.error(warning)
      })
    }
  }
  profileCheckpoint('action_after_setup')

  let effectiveReplayUserMessages = !!options.replayUserMessages
  if (feature('UDS_INBOX')) {
    if (!effectiveReplayUserMessages && outputFormat === 'stream-json') {
      effectiveReplayUserMessages = !!options.messagingSocketPath
    }
  }

  if (getIsNonInteractiveSession()) {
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
    if (
      transportEnvKeys.some((k, i) => process.env[k] !== prevTransportEnv[i])
    ) {
      resetGrowthBook({ preservePendingExposures: true })
      void initializeGrowthBook()
    }
    void getSystemContext()
    // Official 2.1.336 #198: warm userContext via read-ahead (12s TTL) without
    // latching `userContextConsumed = true` before `/btw` or the first real turn.
    void getUserContextReadAhead(USER_CONTEXT_READ_AHEAD_TTL_MS)
    void ensureModelStringsInitialized()
  }

  const sessionNameArg = options.name?.trim()
  if (sessionNameArg) {
    cacheSessionTitle(sessionNameArg)
  }

  const explicitModel =
    options.model ||
    process.env.ANTHROPIC_MODEL ||
    process.env.ANTHROPIC_DEFAULT_MODEL
  if (
    process.env.USER_TYPE === 'ant' &&
    explicitModel &&
    explicitModel !== 'default' &&
    !hasGrowthBookEnvOverride('tengu_ant_model_override') &&
    getGlobalConfig().cachedGrowthBookFeatures?.['tengu_ant_model_override'] ==
      null
  ) {
    await initializeGrowthBook()
  }

  // Official 2.1.337 (#364, `chunk-dmbbd5b1.js@13675`, `chunk-9ssbqhzn.js`):
  // run Bedrock Mantle 3P default model fallbacks during interactive/headless
  // startup when the model is unset or `default` so unavailable Opus defaults
  // fall back cleanly and apply to the active main-loop model.
  let mantleFallbackOverride: string | undefined
  if (getAPIProvider() === 'mantle') {
    const requestedModelNorm = options.model?.trim().toLowerCase()
    if (!requestedModelNorm || requestedModelNorm === 'default') {
      try {
        const { apply3PDefaultFallbacks } = await import(
          '../../utils/model/mantleFallback.js'
        )
        const fallbackRes = await apply3PDefaultFallbacks({
          requestedModel: options.model,
          headless: getIsNonInteractiveSession(),
          provider: 'mantle',
        })
        if (fallbackRes.mantleOverride) {
          mantleFallbackOverride = fallbackRes.mantleOverride
          setMainLoopModelOverride(fallbackRes.mantleOverride)
        }
        for (const line of fallbackRes.lines) {
          logForDebugging(`[mantle-fallback] ${line}`)
          process.stderr.write(`${line}\n`)
        }
      } catch {
        // Optional 3P fallback probe
      }
    }
  }

  const launchModelRequest =
    options.launchModelRequest ?? process.env.CLAUDE_BG_LAUNCH_MODEL_REQUEST
  const isDefaultPick =
    options.model === 'default' || launchModelRequest === 'default'
  let userSpecifiedModel =
    options.model === 'default' ? getDefaultMainLoopModel() : options.model
  // Official 2.1.332 (#101) / 2.1.333 (#203): when `--model default` or a
  // carried launch request (`default` or a blocked family alias like `sonnet`)
  // resolves to an unavailable/blocked model, step down to an older allowed
  // model instead of stopping with an error.
  if (userSpecifiedModel && !isModelAllowed(userSpecifiedModel)) {
    const steppedFamily = stepDownRestrictedFamilyAliasPick(
      launchModelRequest && launchModelRequest !== 'default'
        ? launchModelRequest
        : userSpecifiedModel,
    )
    if (steppedFamily !== null) {
      userSpecifiedModel = steppedFamily
    } else if (isDefaultPick) {
      const steppedDefault = stepDownUnavailableDefaultModel(
        userSpecifiedModel,
        {
          isAutoMode:
            options.permissionMode === 'auto' ||
            isDefaultPermissionModeAuto() ||
            isAutoModeActive(),
          isAutoModeSupported: modelSupportsAutoMode,
        },
      )
      if (steppedDefault !== null) {
        userSpecifiedModel = steppedDefault
      }
    }
  }
  // Official 2.1.337 (`chunk-e6tajm8b.js@12568` `y5d` + `chunk-zcwbv349.js@16398` `vXd`):
  // resolve the full ordered comma-separated `--fallback-model` chain (or
  // `settings.fallbackModel`) instead of truncating to `[0]`.
  const resolvedFallback = resolveCliFallbackModelChain(
    fallbackModel,
    getInitialSettings()?.fallbackModel,
  )
  setSessionFallbackModelChain(resolvedFallback.chain)
  const userSpecifiedFallbackModel = resolvedFallback.serialized

  const currentCwd = worktreeEnabled ? getCwd() : preSetupCwd
  logForDebugging('[STARTUP] Loading commands and agents...')
  const commandsStart = Date.now()
  const { commands, agentDefinitionsResult } = await resolveCommandAssembly({
    currentCwd,
    preloaded: preloadedCommandAssembly,
  })
  logForDebugging(
    `[STARTUP] Commands and agents loaded in ${Date.now() - commandsStart}ms`,
  )
  profileCheckpoint('action_commands_loaded')

  // Parse CLI agents if provided via --agents flag (inline JSON or file path under --print).
  let cliAgents: typeof agentDefinitionsResult.activeAgents = []
  if (agentsJson) {
    const resolvedAgents = resolveAgentsCliInput(agentsJson, {
      isPrintOrNonInteractive: Boolean(
        options.print || isNonInteractiveSession,
      ),
    })
    if (!resolvedAgents.ok) {
      process.stderr.write(`${resolvedAgents.error}\n`)
      process.exit(1)
    }
    try {
      cliAgents = parseAgentsFromJsonOrThrow(
        resolvedAgents.parsed,
        'flagSettings',
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const fileSuffix = resolvedAgents.filePath
        ? `\n(read from ${resolvedAgents.filePath})`
        : ''
      process.stderr.write(
        `Error: Invalid --agents configuration: ${message}${fileSuffix}\n`,
      )
      process.exit(1)
    }
  }

  const mergedAgentDefs = mergeCliAgentsIntoDefinitions(
    agentDefinitionsResult,
    cliAgents,
  )
  const agentDefinitions = {
    ...mergedAgentDefs,
    activeAgents: getActiveAgentsFromList(mergedAgentDefs.allAgents),
  }

  // Gold #1251 (`qm()`): Cowork cloud ignores the `agent` setting (CLI `--agent` still applies).
  const isCoworkCloudEntrypoint =
    process.env.CLAUDE_CODE_ENTRYPOINT === 'remote_cowork' ||
    process.env.CLAUDE_CODE_ENTRYPOINT === 'remote_cowork_trigger'
  const agentSetting =
    agentCli ??
    (isCoworkCloudEntrypoint ? undefined : getInitialSettings().agent)
  let mainThreadAgentDefinition:
    | (typeof agentDefinitions.activeAgents)[number]
    | undefined
  if (agentSetting) {
    mainThreadAgentDefinition = agentDefinitions.activeAgents.find(
      agent => agent.agentType === agentSetting,
    )
    if (!mainThreadAgentDefinition) {
      if (
        agentCli &&
        inputFormat !== 'stream-json' &&
        agentCli !== 'general-purpose' &&
        !options.resume &&
        !options.continue &&
        !isEnvTruthy(process.env.CLAUDE_BG_POST_CLEAR_RESPAWN)
      ) {
        const available = agentDefinitions.activeAgents
          .map(a => a.agentType)
          .join(', ')
        writeToStderr(
          `--agent '${agentCli}' not found. Available agents: ${available || '(none)'}`,
        )
        process.exit(1)
      }
      logForDebugging(
        `Warning: agent "${agentSetting}" not found. ` +
          `Available agents: ${agentDefinitions.activeAgents.map(a => a.agentType).join(', ')}. ` +
          `Using default behavior.`,
      )
    }
  }

  setMainThreadAgentType(mainThreadAgentDefinition?.agentType)
  applyMainThreadAgentHooks(mainThreadAgentDefinition)

  if (mainThreadAgentDefinition) {
    logEvent('tengu_agent_flag', {
      agentType: isBuiltInAgent(mainThreadAgentDefinition)
        ? (mainThreadAgentDefinition.agentType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
        : ('custom' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS),
      ...(agentCli && {
        source:
          'cli' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
    })
  }

  if (mainThreadAgentDefinition?.agentType) {
    saveAgentSetting(mainThreadAgentDefinition.agentType)
  }

  if (
    isNonInteractiveSession &&
    mainThreadAgentDefinition &&
    !systemPrompt &&
    !isBuiltInAgent(mainThreadAgentDefinition)
  ) {
    const agentSystemPrompt = mainThreadAgentDefinition.getSystemPrompt()
    if (agentSystemPrompt) {
      systemPrompt = agentSystemPrompt
    }
  }

  if (mainThreadAgentDefinition?.initialPrompt) {
    if (typeof inputPrompt === 'string') {
      inputPrompt = inputPrompt
        ? `${mainThreadAgentDefinition.initialPrompt}\n\n${inputPrompt}`
        : mainThreadAgentDefinition.initialPrompt
    } else if (!inputPrompt) {
      inputPrompt = mainThreadAgentDefinition.initialPrompt
    }
  }

  // Official 2.1.328: await 3P published model catalog load BEFORE resolving startup model defaults.
  if (thirdPartyModelCatalogStartupPromise) {
    await thirdPartyModelCatalogStartupPromise
  }
  profileCheckpoint('action_model_catalog_decided')

  let effectiveModel = userSpecifiedModel
  if (
    !effectiveModel &&
    mainThreadAgentDefinition?.model &&
    mainThreadAgentDefinition.model !== 'inherit'
  ) {
    effectiveModel = parseUserSpecifiedModel(mainThreadAgentDefinition.model)
  }
  if (!effectiveModel && mantleFallbackOverride) {
    effectiveModel = mantleFallbackOverride
  }

  setMainLoopModelOverride(effectiveModel)

  setInitialMainLoopModel(getUserSpecifiedModelSetting() || null)
  // densable VVt(odt()) then Txs + model_env_default feature telemetry.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { resolveOrgDefaultSetting, resolveAnthropicDefaultModelEnv } =
    require('../../utils/model/orgDefaultModel.js') as typeof import('../../utils/model/orgDefaultModel.js')
  resolveOrgDefaultSetting()
  setInitialEnvDefaultModel(process.env.ANTHROPIC_DEFAULT_MODEL ?? null)
  if (process.env.ANTHROPIC_DEFAULT_MODEL !== undefined) {
    if (resolveAnthropicDefaultModelEnv() === null) {
      logEvent('tengu_feature_sad', {
        feature_name:
          'model_env_default' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'inert' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    } else if (getResolvedOrgDefault()) {
      logEvent('tengu_feature_sad', {
        feature_name:
          'model_env_default' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        error_code:
          'outranked_by_org_default' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    } else {
      logEvent('tengu_feature_ok', {
        feature_name:
          'model_env_default' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }
  }
  const initialMainLoopModel = getInitialMainLoopModel()
  const resolvedInitialModel = parseUserSpecifiedModel(
    initialMainLoopModel ?? getDefaultMainLoopModel(),
  )
  profileCheckpoint('action_model_resolved')

  {
    // gold xso then Pso (SEA 191853774 / 191854295).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { coverLoadedClientDataDocument, loadClientDataUrl } =
      require('../clientDataUrl.js') as typeof import('../clientDataUrl.js')
    const clientDataLoadError = await loadClientDataUrl({
      runsOnAnotherMachine:
        isRemoteEnvEnabled() ||
        Boolean(pendingSSH?.host) ||
        Boolean(
          process.env.SSH_CONNECTION ||
            process.env.SSH_CLIENT ||
            process.env.SSH_TTY,
        ),
    })
    if (clientDataLoadError !== undefined) {
      process.stderr.write(`${clientDataLoadError}\n`)
      process.exit(1)
    }
    const clientDataCoverError =
      coverLoadedClientDataDocument(resolvedInitialModel)
    if (clientDataCoverError !== undefined) {
      process.stderr.write(`${clientDataCoverError}\n`)
      process.exit(1)
    }
  }

  // densable RH(je) / Sx(Bn)
  const deniedAtStart = formatDeniedModelsBlockMessage(
    resolvedInitialModel,
    'start',
  )
  if (deniedAtStart !== null) {
    await fatalDeniedAtStart(deniedAtStart)
  }

  let advisorModel: string | undefined
  if (isAdvisorEnabled()) {
    const advisorOption = canUserConfigureAdvisor()
      ? options.advisor
      : undefined
    if (advisorOption) {
      logForDebugging(`[AdvisorTool] --advisor ${advisorOption}`)
      if (!modelSupportsAdvisor(resolvedInitialModel)) {
        process.stderr.write(
          chalk.red(
            `Error: The model "${resolvedInitialModel}" does not support the advisor tool.\n`,
          ),
        )
        process.exit(1)
      }
      const normalizedAdvisorModel = normalizeModelStringForAPI(
        parseUserSpecifiedModel(advisorOption),
      )
      if (!isValidAdvisorModel(normalizedAdvisorModel)) {
        process.stderr.write(
          chalk.red(
            `Error: The model "${advisorOption}" cannot be used as an advisor.\n`,
          ),
        )
        process.exit(1)
      }
    }
    advisorModel = canUserConfigureAdvisor()
      ? (advisorOption ?? getInitialAdvisorSetting())
      : advisorOption
    if (advisorModel) {
      logForDebugging(`[AdvisorTool] Advisor model: ${advisorModel}`)
    }
  }

  // For tmux teammates with --agent-type, append the custom agent's prompt
  if (
    isAgentSwarmsEnabled() &&
    storedTeammateOpts?.agentId &&
    storedTeammateOpts?.agentName &&
    storedTeammateOpts?.teamName &&
    storedTeammateOpts?.agentType
  ) {
    const customAgent = agentDefinitions.activeAgents.find(
      a => a.agentType === storedTeammateOpts.agentType,
    )
    if (customAgent) {
      let customPrompt: string | undefined
      if (customAgent.source === 'built-in') {
        logForDebugging(
          `[teammate] Built-in agent ${storedTeammateOpts.agentType} - skipping custom prompt (not supported)`,
        )
      } else {
        customPrompt = customAgent.getSystemPrompt()
      }

      if (customAgent.memory) {
        logEvent('tengu_agent_memory_loaded', {
          agent_type:
            customAgent.agentType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          scope:
            customAgent.memory as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          source:
            'teammate' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
      }

      if (customPrompt) {
        const customInstructions = `\n# Custom Agent Instructions\n${customPrompt}`
        appendSystemPrompt = appendSystemPrompt
          ? `${appendSystemPrompt}\n\n${customInstructions}`
          : customInstructions
      }
    } else {
      logForDebugging(
        `[teammate] Custom agent ${storedTeammateOpts.agentType} not found in available agents`,
      )
    }
  }

  maybeActivateBrief(options)
  if (
    (feature('KAIROS') || feature('KAIROS_BRIEF')) &&
    !getIsNonInteractiveSession() &&
    !getUserMsgOptIn() &&
    getInitialSettings().defaultView === 'chat'
  ) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { isBriefEntitled } =
      require('src/tools/BriefTool/BriefTool.js') as typeof import('src/tools/BriefTool/BriefTool.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    if (isBriefEntitled()) {
      setUserMsgOptIn(true)
    }
  }

  if (
    (feature('PROACTIVE') || feature('KAIROS')) &&
    (options.proactive || isProactiveEnvEnabled()) &&
    !isCoordinatorModeEnv()
  ) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const briefVisibility =
      feature('KAIROS') || feature('KAIROS_BRIEF')
        ? (
            require('src/tools/BriefTool/BriefTool.js') as typeof import('src/tools/BriefTool/BriefTool.js')
          ).isBriefEnabled()
          ? 'Call SendUserMessage at checkpoints to mark where things stand.'
          : 'The user will see any text you output.'
        : 'The user will see any text you output.'
    /* eslint-enable @typescript-eslint/no-require-imports */
    const proactivePrompt = `\n# Proactive Mode\n\nYou are in proactive mode. Take initiative — explore, act, and make progress without waiting for instructions.\n\nStart by briefly greeting the user.\n\nYou will receive periodic <tick> prompts. These are check-ins. Do whatever seems most useful, or call Sleep if there's nothing to do. ${briefVisibility}`
    appendSystemPrompt = appendSystemPrompt
      ? `${appendSystemPrompt}\n\n${proactivePrompt}`
      : proactivePrompt
  }

  if (feature('KAIROS') && kairosEnabled && assistantModule) {
    const assistantAddendum = assistantModule.getAssistantSystemPromptAddendum()
    appendSystemPrompt = appendSystemPrompt
      ? `${appendSystemPrompt}\n\n${assistantAddendum}`
      : assistantAddendum
  }

  // Ink root is only needed for interactive sessions
  let root!: Root
  let getFpsMetrics!: () => FpsMetrics | undefined
  let stats!: StatsStore
  let mcpApprovalSkipWarning: { key: string; text: string } | null = null
  let interactiveSetupModule: typeof import('./interactiveSetup.js') | undefined

  if (!isNonInteractiveSession) {
    const { setSetupDialogPermissionContextSource } = await import(
      '../../interactiveHelpers.js'
    )
    setSetupDialogPermissionContextSource(() => toolPermissionContext)
    interactiveSetupModule = await import('./interactiveSetup.js')
    const setupResult = await interactiveSetupModule.runInteractiveSetupScreens(
      {
        permissionMode,
        allowDangerouslySkipPermissions,
        commands,
        enableClaudeInChrome,
        devChannels,
        strictMcpConfig,
        addDir,
        repinnedAddDirsForTrust,
        worktreeEnabled,
        preSetupCwd,
        remoteControlOption,
        mainThreadAgentDefinition,
        prompt,
        inputPrompt,
        buildCodeModeStartupInput,
        rebuildToolsForCodeModeSwitch,
        startupProvider,
        codeModeDecision,
        allowedTools,
        disallowedTools,
        baseTools,
        setRemoteControl: val => {
          remoteControl = val
        },
      },
    )
    root = setupResult.root
    getFpsMetrics = setupResult.getFpsMetrics
    stats = setupResult.stats
    mcpApprovalSkipWarning = setupResult.mcpApprovalSkipWarning
    remoteControl = setupResult.remoteControl
    codeModeDecision = setupResult.codeModeDecision
    prompt = setupResult.prompt
    inputPrompt = setupResult.inputPrompt
    if (setupResult.exitedEarly) {
      return
    }
    // Official 2.1.337 (#216): when the user declined untrusted startup
    // `--add-dir` folder(s) via "No, start without it", strip them from
    // `toolPermissionContext`, `CLAUDE.md` caches, and `SandboxManager`.
    if (setupResult.leftOutAddDirs.length > 0) {
      const { applyLeftOutStartupAddDirs } = await import(
        './permissionsAndTools.js'
      )
      const cleaned = await applyLeftOutStartupAddDirs({
        toolPermissionContext,
        keptAddDirs: addDir,
        declinedDirs: [
          ...setupResult.leftOutAddDirs,
          ...setupResult.leftOutResolvedDirs,
        ],
        baseCwd: preSetupCwd,
      })
      toolPermissionContext = cleaned.toolPermissionContext
    }
  }

  if (process.exitCode !== undefined) {
    logForDebugging(
      'Graceful shutdown initiated, skipping further initialization',
    )
    return
  }

  // Initialize LSP manager AFTER trust is established
  initializeLspServerManager()

  if (!isNonInteractiveSession) {
    const { runInteractiveInvalidSettingsCheck } =
      interactiveSetupModule ?? (await import('./interactiveSetup.js'))
    inputPrompt = await runInteractiveInvalidSettingsCheck({
      root,
      inputPrompt,
    })
  }

  const bgRefreshThrottleMs = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_cicada_nap_ms',
    0,
  )
  const lastPrefetched = getGlobalConfig().startupPrefetchedAt ?? 0
  runStartupPrefetches({
    bareMode: isBareMode(),
    isNonInteractiveSession,
    bgRefreshThrottleMs,
    lastPrefetched,
    fastModeKillSwitchEnabled: getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_miraculo_the_bard',
      false,
    ),
    logForDebugging,
    checkQuotaStatus,
    onQuotaError: logError,
    fetchBootstrapData,
    prefetchPassesEligibility,
    prefetchFastModeStatus,
    resolveFastModeStatusFromCache,
    saveStartupPrefetchedAt: timestamp => {
      saveGlobalConfig(current => ({
        ...current,
        startupPrefetchedAt: timestamp,
      }))
    },
    refreshExampleCommands,
  })

  // Resolve MCP configs
  const { servers: existingMcpConfigs } = await mcpConfigPromise
  logForDebugging(
    `[STARTUP] MCP configs resolved in ${getMcpConfigResolvedMs()}ms (awaited at +${Date.now() - mcpConfigStart}ms)`,
  )
  const allMcpConfigs = {
    ...existingMcpConfigs,
    ...dynamicMcpConfig,
  }

  const sdkMcpConfigs: Record<string, McpSdkServerConfig> = {}
  const regularMcpConfigs: Record<string, ScopedMcpServerConfig> = {}

  for (const [name, config] of Object.entries(allMcpConfigs)) {
    const typedConfig = config as ScopedMcpServerConfig | McpSdkServerConfig
    if (typedConfig.type === 'sdk') {
      sdkMcpConfigs[name] = typedConfig as McpSdkServerConfig
    } else {
      regularMcpConfigs[name] = typedConfig as ScopedMcpServerConfig
    }
  }

  profileCheckpoint('action_mcp_configs_loaded')

  const localMcpPromise = isNonInteractiveSession
    ? Promise.resolve({ clients: [], tools: [], commands: [] })
    : prefetchAllMcpResources(regularMcpConfigs)
  const claudeaiMcpPromise = isNonInteractiveSession
    ? Promise.resolve({ clients: [], tools: [], commands: [] })
    : claudeaiConfigPromise.then(configs =>
        Object.keys(configs).length > 0
          ? prefetchAllMcpResources(configs)
          : { clients: [], tools: [], commands: [] },
      )
  const mcpPromise = Promise.all([localMcpPromise, claudeaiMcpPromise]).then(
    ([local, claudeai]) => ({
      clients: [...local.clients, ...claudeai.clients],
      tools: uniqBy([...local.tools, ...claudeai.tools], 'name'),
      commands: uniqBy([...local.commands, ...claudeai.commands], 'name'),
    }),
  )

  const hooksPromise =
    initOnly ||
    initFlag ||
    maintenance ||
    isNonInteractiveSession ||
    options.continue ||
    options.resume
      ? null
      : processSessionStartHooks('startup', {
          agentType: mainThreadAgentDefinition?.agentType,
          model: resolvedInitialModel,
        })

  const hookMessages: Awaited<NonNullable<typeof hooksPromise>> = []
  mcpPromise.catch(() => {})

  const mcpClients: Awaited<typeof mcpPromise>['clients'] = []
  const mcpTools: Awaited<typeof mcpPromise>['tools'] = []
  const mcpCommands: Awaited<typeof mcpPromise>['commands'] = []

  let thinkingEnabled = shouldEnableThinkingByDefault()
  let thinkingConfig: ThinkingConfig =
    thinkingEnabled !== false ? { type: 'adaptive' } : { type: 'disabled' }

  if (options.thinking === 'adaptive' || options.thinking === 'enabled') {
    thinkingEnabled = true
    thinkingConfig = { type: 'adaptive' }
  } else if (options.thinking === 'disabled') {
    thinkingEnabled = false
    thinkingConfig = { type: 'disabled' }
  } else {
    const maxThinkingTokens = process.env.MAX_THINKING_TOKENS
      ? parseInt(process.env.MAX_THINKING_TOKENS, 10)
      : options.maxThinkingTokens
    if (maxThinkingTokens !== undefined) {
      if (maxThinkingTokens > 0) {
        thinkingEnabled = true
        thinkingConfig = {
          type: 'enabled',
          budgetTokens: maxThinkingTokens,
        }
      } else if (maxThinkingTokens === 0) {
        thinkingEnabled = false
        thinkingConfig = { type: 'disabled' }
      }
    }
  }

  const thinkingDisplay = isThinkingDisplay(options.thinkingDisplay)
    ? (options.thinkingDisplay as ThinkingDisplay)
    : undefined
  if (thinkingConfig.type !== 'disabled') {
    if (thinkingDisplay) setThinkingDisplayExplicit(true)
    const display = resolveThinkingDisplay({
      explicitDisplay: thinkingDisplay,
      isNonInteractive: isNonInteractiveSession,
      outputFormat: outputFormat ?? 'text',
      verbose: Boolean(verbose),
      showThinkingSummaries: getInitialSettings().showThinkingSummaries,
    })
    if (display) thinkingConfig.display = display
    if (
      display === 'omitted' &&
      isThinkingDisplayOmittedByDefault({
        isNonInteractive: isNonInteractiveSession,
        outputFormat: outputFormat ?? 'text',
        verbose: Boolean(verbose),
      })
    ) {
      thinkingConfig.displayExplicit = false
    }
  }

  logForDiagnosticsNoPII('info', 'started', {
    version: MACRO.VERSION,
    is_native_binary: isInBundledMode(),
  })

  registerCleanup(async () => {
    logForDiagnosticsNoPII('info', 'exited')
  })

  void logTenguInit({
    hasInitialPrompt: Boolean(prompt),
    hasStdin: Boolean(inputPrompt),
    verbose,
    debug,
    debugToStderr,
    print: print ?? false,
    outputFormat: outputFormat ?? 'text',
    inputFormat: inputFormat ?? 'text',
    numAllowedTools: allowedTools.length,
    numDisallowedTools: disallowedTools.length,
    mcpClientCount: Object.keys(allMcpConfigs).length,
    worktreeEnabled,
    skipWebFetchPreflight: getInitialSettings().skipWebFetchPreflight,
    githubActionInputs: process.env.GITHUB_ACTION_INPUTS,
    dangerouslySkipPermissionsPassed: dangerouslySkipPermissions ?? false,
    permissionMode,
    modeIsBypass: permissionMode === 'bypassPermissions',
    allowDangerouslySkipPermissionsPassed: allowDangerouslySkipPermissions,
    systemPromptFlag: systemPrompt
      ? options.systemPromptFile
        ? 'file'
        : 'flag'
      : undefined,
    appendSystemPromptFlag: appendSystemPrompt
      ? options.appendSystemPromptFile
        ? 'file'
        : 'flag'
      : undefined,
    thinkingConfig,
    assistantActivationPath:
      feature('KAIROS') && kairosEnabled
        ? assistantModule?.getAssistantActivationPath()
        : undefined,
  })

  runSessionStartupSideEffects({
    logContextMetrics: () => {
      void logContextMetrics(regularMcpConfigs, toolPermissionContext)
    },
    logPermissionContext: () => {
      void logPermissionContextForAnts(null, 'initialization')
    },
    logManagedSettings,
    sessionNameArg,
    registerSession,
    updateSessionName,
    countConcurrentSessions,
    onConcurrentSessions: sessionCount => {
      logEvent('tengu_concurrent_sessions', {
        num_sessions: sessionCount,
      })
    },
  })

  await runVersionedPluginStartup({
    bareMode: isBareMode(),
    isNonInteractiveSession,
    initializeVersionedPlugins,
    cleanupOrphanedPluginVersionsInBackground,
    warmGlobExclusions: () => {
      void getGlobExclusionsForPluginCache()
    },
    onPluginsInitComplete: () => {
      profileCheckpoint('action_after_plugins_init')
    },
  })

  // densable MQA / initializeSessionTeam
  let sessionTeamContext: AppState['teamContext'] | undefined
  if (isAgentSwarmsEnabled() && !storedTeammateOpts?.agentId) {
    try {
      const { initializeSessionTeam } = await import(
        '../../utils/swarm/sessionTeam.js'
      )
      sessionTeamContext = (
        await initializeSessionTeam({
          existingTeamName: assistantTeamContext?.teamName,
        })
      ).teamContext
      if (options.sessionId && !options.forkSession) {
        await restoreSessionTaskListId(getSessionId())
      }
    } catch (err) {
      logError(err)
    }
  }

  const setupTrigger = determineSetupTrigger({
    initOnly,
    init: initFlag,
    maintenance,
  })
  if (initOnly) {
    applyConfigEnvironmentVariables()
    await processSetupHooks('init', { forceSyncExecution: true })
    await processSessionStartHooks('startup', {
      forceSyncExecution: true,
    })
    gracefulShutdownSync(0)
    return
  }

  // --print mode
  if (isNonInteractiveSession) {
    const { runHeadlessLaunch } = await import('./headlessLaunch.js')
    await runHeadlessLaunch({
      options,
      cloudLaunch,
      inputPrompt,
      effectiveReplayUserMessages,
      effectiveIncludePartialMessages,
      effectiveForwardSubagentText,
      effectiveModel,
      userSpecifiedFallbackModel,
      tools: getToolsList(),
      commands,
      activeAgents: agentDefinitions.activeAgents,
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
    })
    return
  }

  const { buildInteractiveInitialStateAndSessionConfig } =
    interactiveSetupModule ?? (await import('./interactiveSetup.js'))
  const { initialState, initialNotifications, sessionConfig } =
    buildInteractiveInitialStateAndSessionConfig({
      options,
      agentSetting,
      resolvedInitialModel,
      initialMainLoopModel,
      codeModeDecision,
      permissionModeNotification,
      permissionModeCli,
      dangerouslySkipPermissions,
      mainThreadAgentDefinition,
      mcpApprovalSkipWarning,
      overlyBroadBashPermissions,
      toolPermissionContext,
      remoteControl,
      remoteControlName,
      kairosEnabled,
      verbose,
      agentDefinitions,
      thinkingEnabled,
      thinkingConfig,
      inputPrompt,
      outputFormat,
      advisorModel,
      assistantTeamContext,
      sessionTeamContext,
      debug,
      debugToStderr,
      commands,
      mcpCommands,
      mcpTools,
      mcpClients,
      ide,
      disableSlashCommands,
      dynamicMcpConfig,
      strictMcpConfig,
      systemPrompt,
      appendSystemPrompt,
      appendSubagentSystemPrompt,
      taskListId,
      userSpecifiedFallbackModel,
    })

  // Shared context for processResumedConversation calls
  const coordinatorModeModule = await loadCoordinatorModeModule()
  const resumeContext: MainResumeContext = {
    modeApi: coordinatorModeModule,
    mainThreadAgentDefinition,
    agentDefinitions,
    currentCwd,
    cliAgents,
    initialState,
  }
  const { createReplHandoffLauncher } = await import('./agentsHandoff.js')
  const handoffLauncher = createReplHandoffLauncher(permissionMode)
  const handles = { root, getFpsMetrics, stats }

  const launchMode = determineMainLaunchMode({
    isNonInteractiveSession,
    continueRequested: !!options.continue,
    hasPendingSsh: feature('SSH_REMOTE') ? !!pendingSSH?.host : false,
    hasPendingAssistantChat: feature('KAIROS')
      ? !!pendingAssistantChat &&
        !!(pendingAssistantChat.sessionId || pendingAssistantChat.discover)
      : false,
    hasResumeLikeRequest: !!(
      options.resume ||
      options.fromPr ||
      options.desktop ||
      teleport ||
      remote !== null ||
      cloudLaunch.cloudAttachId !== null ||
      cloudLaunch.poolId !== null
    ),
  })

  if (launchMode === 'continue') {
    const { launchContinueSession } = await import('./resumeLaunch.js')
    await launchContinueSession({
      options,
      handles,
      isNonInteractiveSession,
      initialNotifications,
      rebuildToolsForCodeModeSwitch,
      resumeContext,
      sessionConfig,
      mainThreadAgentDefinition,
      handoffLauncher,
    })
  } else if (
    launchMode === 'ssh-remote' &&
    feature('SSH_REMOTE') &&
    pendingSSH?.host
  ) {
    const { launchSshRemoteSession } = await import('./remoteAndSshLaunch.js')
    await launchSshRemoteSession({
      pendingSSH,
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
  } else if (
    launchMode === 'assistant-chat' &&
    feature('KAIROS') &&
    pendingAssistantChat &&
    (pendingAssistantChat.sessionId || pendingAssistantChat.discover)
  ) {
    const { launchAssistantChatSession } = await import(
      './remoteAndSshLaunch.js'
    )
    await launchAssistantChatSession({
      pendingAssistantChat,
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
  } else if (launchMode === 'resume-like') {
    const { launchResumeLikeSession } = await import('./resumeLaunch.js')
    await launchResumeLikeSession({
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
      mainThreadAgentDefinition,
      disableSlashCommands,
      thinkingConfig,
      fileDownloadPromise,
      mcpClients,
      mcpPromise,
      handoffLauncher,
    })
  } else {
    const { launchFreshReplSession } = await import('./resumeLaunch.js')
    await launchFreshReplSession({
      options,
      handles,
      initialState,
      sessionConfig,
      hooksPromise,
      hookMessages,
      handoffLauncher,
    })
  }
}

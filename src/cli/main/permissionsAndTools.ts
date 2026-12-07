import { feature } from 'bun:bundle'
import { realpathSync } from 'fs'
import { resolve as resolvePath } from 'path'
import {
  createSyntheticOutputTool,
  isSyntheticOutputToolEnabled,
  SYNTHETIC_OUTPUT_TOOL_NAME,
} from 'src/tools/SyntheticOutputTool/SyntheticOutputTool.js'
import chalk from 'chalk'
import {
  type ChannelEntry,
  setAdditionalDirectoriesForClaudeMd,
  setAllowedChannels,
  setTodoToolsOptIn,
  setUserMsgOptIn,
} from '../../bootstrap/state.js'
import { getUserContext } from '../../context.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import {
  codeModeWarningNotice,
  doToolsOrSettingsLeaveReplOut,
  hasAcceptedCodeModeCaveats,
  isCodeModeModelSupported,
  markPollEventWiringForPrintRun,
  markPollEventWiringForTerminalRun,
  recordCodeModeSignedInAccount,
  settleCodeModeOptInAtStartup,
} from '../../services/codeMode/optIn.js'
import type { ToolInputJSONSchema, ToolPermissionContext } from '../../Tool.js'
import { getTools } from '../../tools.js'
import { isAgentSwarmsEnabled } from '../../utils/agentSwarmsEnabled.js'
import {
  getOauthAccountInfo,
  getRateLimitTier,
  getSubscriptionType,
} from '../../utils/auth.js'
import { isBgSession } from '../../utils/concurrentSessions.js'
import { getRemoteControlAtStartup } from '../../utils/config.js'
import { getCwd } from '../../utils/cwd.js'
import { logForDebugging } from '../../utils/debug.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { errorMessage } from '../../utils/errors.js'
import { applyConfigEnvironmentVariables } from '../../utils/managedEnv.js'
import {
  getDefaultMainLoopModel,
  parseUserSpecifiedModel,
} from '../../utils/model/model.js'
import { getAPIProvider } from '../../utils/model/providers.js'
import type { PermissionMode } from '../../utils/permissions/PermissionMode.js'
import {
  initializeToolPermissionContext,
  parseToolListFromCLI,
  pinAddDirsForWorktreeLaunch,
  removeDangerousPermissions,
  stripDangerousPermissionsForAutoMode,
} from '../../utils/permissions/permissionSetup.js'
import { writeToStderr } from '../../utils/process.js'
import {
  getInitialSettings,
  rereadManagedSettingsIfNeeded,
} from '../../utils/settings/settings.js'
import { jsonParse } from '../../utils/slowOperations.js'
import { profileCheckpoint } from '../../utils/startupProfiler.js'
import { isCoordinatorModeEnv, type TeammateOptions } from '../mainBootstrap.js'
import { isSubprocessEnvScrubEnabled, markSpareParked } from '../spareClaim.js'
import type { RootCliOptions } from './types.js'

export function parseStartupChannels(params: {
  options: RootCliOptions
  isNonInteractiveSession: boolean
}): { devChannels: ChannelEntry[] | undefined } {
  const { options, isNonInteractiveSession } = params

  // Channel server allowlist from --channels flag — servers whose
  // inbound push notifications should register this session.
  // devChannels is deferred: showSetupScreens shows a confirmation dialog
  // and only appends to allowedChannels on accept.
  let devChannels: ChannelEntry[] | undefined
  // Parse plugin:name@marketplace / server:Y tags into typed entries.
  // Tag decides trust model downstream: plugin-kind hits marketplace
  // verification + GrowthBook allowlist, server-kind always fails
  // allowlist (schema is plugin-only) unless dev flag is set.
  // Untagged or marketplace-less plugin entries are hard errors —
  // silently not-matching in the gate would look like channels are
  // "on" but nothing ever fires.
  const parseChannelEntries = (raw: string[], flag: string): ChannelEntry[] => {
    const entries: ChannelEntry[] = []
    const bad: string[] = []
    for (const c of raw) {
      if (c.startsWith('plugin:')) {
        const rest = c.slice(7)
        const at = rest.indexOf('@')
        if (at <= 0 || at === rest.length - 1) {
          bad.push(c)
        } else {
          entries.push({
            kind: 'plugin',
            name: rest.slice(0, at),
            marketplace: rest.slice(at + 1),
          })
        }
      } else if (c.startsWith('server:') && c.length > 7) {
        entries.push({ kind: 'server', name: c.slice(7) })
      } else {
        bad.push(c)
      }
    }
    if (bad.length > 0) {
      process.stderr.write(
        chalk.red(
          `${flag} entries must be tagged: ${bad.join(', ')}\n` +
            `  plugin:<name>@<marketplace>  — plugin-provided channel (allowlist enforced)\n` +
            `  server:<name>                — manually configured MCP server\n`,
        ),
      )
      process.exit(1)
    }
    return entries
  }

  const rawChannels = options.channels
  const rawDev = options.dangerouslyLoadDevelopmentChannels
  // Always parse + set. ChannelsNotice reads getAllowedChannels() and
  // renders the appropriate branch (disabled/noAuth/policyBlocked/
  // listening) in the startup screen. gateChannelServer() enforces.
  // --channels works in both interactive and print/SDK modes; dev-channels
  // stays interactive-only (requires a confirmation dialog).
  let channelEntries: ChannelEntry[] = []
  if (rawChannels && rawChannels.length > 0) {
    channelEntries = parseChannelEntries(rawChannels, '--channels')
    setAllowedChannels(channelEntries)
  }
  if (!isNonInteractiveSession) {
    if (rawDev && rawDev.length > 0) {
      devChannels = parseChannelEntries(
        rawDev,
        '--dangerously-load-development-channels',
      )
    }
  }
  // Flag-usage telemetry. Plugin identifiers are logged (same tier as
  // tengu_plugin_installed — public-registry-style names); server-kind
  // names are not (MCP-server-name tier, opt-in-only elsewhere).
  // Per-server gate outcomes land in tengu_mcp_channel_gate once
  // servers connect. Dev entries go through a confirmation dialog after
  // this — dev_plugins captures what was typed, not what was accepted.
  if (channelEntries.length > 0 || (devChannels?.length ?? 0) > 0) {
    const joinPluginIds = (entries: ChannelEntry[]) => {
      const ids = entries.flatMap(e =>
        e.kind === 'plugin' ? [`${e.name}@${e.marketplace}`] : [],
      )
      return ids.length > 0
        ? (ids
            .sort()
            .join(
              ',',
            ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS)
        : undefined
    }
    logEvent('tengu_mcp_channel_flags', {
      channels_count: channelEntries.length,
      dev_count: devChannels?.length ?? 0,
      plugins: joinPluginIds(channelEntries),
      dev_plugins: joinPluginIds(devChannels ?? []),
    })
  }

  return { devChannels }
}

export async function initializeStartupPermissions(params: {
  options: RootCliOptions
  baseTools: string[]
  allowedTools: string[]
  disallowedTools: string[]
  restricted: boolean
  permissionMode: PermissionMode
  allowDangerouslySkipPermissions: boolean
  addDir: string[]
  sdkUrl: string | undefined
  worktreeEnabled: boolean
}) {
  const {
    options,
    baseTools: rawBaseTools,
    allowedTools: rawAllowedTools,
    disallowedTools: rawDisallowedTools,
    restricted,
    permissionMode,
    allowDangerouslySkipPermissions,
    addDir,
    sdkUrl,
    worktreeEnabled,
  } = params

  // Official 2.1.337 (#328): warn & skip legacy/removed tool names and bare `*`
  // rather than aborting launch.
  const sanitizedCliTools = sanitizeCliToolListWithWarnings({
    allowedTools: rawAllowedTools,
    disallowedTools: rawDisallowedTools,
    tools: rawBaseTools,
  })
  for (const warning of sanitizedCliTools.warnings) {
    console.error(chalk.yellow(`Warning: ${warning}`))
  }
  const baseTools = sanitizedCliTools.tools
  const allowedTools = sanitizedCliTools.allowedTools
  const disallowedTools = sanitizedCliTools.disallowedTools

  // SDK opt-in for SendUserMessage via --tools. All sessions require
  // explicit opt-in; listing it in --tools signals intent. Runs BEFORE
  // initializeToolPermissionContext so getToolsForDefaultPreset() sees
  // the tool as enabled when computing the base-tools disallow filter.
  // Conditional require avoids leaking the tool-name string into
  // external builds.
  if ((feature('KAIROS') || feature('KAIROS_BRIEF')) && baseTools.length > 0) {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { BRIEF_TOOL_NAME, LEGACY_BRIEF_TOOL_NAME } =
      require('src/tools/BriefTool/prompt.js') as typeof import('src/tools/BriefTool/prompt.js')
    const { isBriefEntitled } =
      require('src/tools/BriefTool/BriefTool.js') as typeof import('src/tools/BriefTool/BriefTool.js')
    const { shouldToolsListOptInToBrief, isPewterOwlToolEnabled } =
      require('../../utils/residualFinalEnvGates.js') as typeof import('../../utils/residualFinalEnvGates.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    // Official Xtg: tools list includes brief name && !pewter_owl_tool && entitled.
    const parsed = parseToolListFromCLI(baseTools)
    if (
      shouldToolsListOptInToBrief({
        toolNames: parsed,
        briefToolNames: [BRIEF_TOOL_NAME, LEGACY_BRIEF_TOOL_NAME],
        isPewterOwlTool: isPewterOwlToolEnabled(),
        isBriefEntitled: isBriefEntitled(),
      })
    ) {
      setUserMsgOptIn(true)
    }
  }

  // densable Tds(rGp.some(p)) — --tools / --allowedTools listing any Task*
  // or TodoWrite forces todoToolsOptIn so uX allows them on model floors
  // that would otherwise disable the tools.
  {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { TASK_CREATE_TOOL_NAME } =
      require('src/tools/TaskCreateTool/constants.js') as typeof import('src/tools/TaskCreateTool/constants.js')
    const { TASK_GET_TOOL_NAME } =
      require('src/tools/TaskGetTool/constants.js') as typeof import('src/tools/TaskGetTool/constants.js')
    const { TASK_UPDATE_TOOL_NAME } =
      require('src/tools/TaskUpdateTool/constants.js') as typeof import('src/tools/TaskUpdateTool/constants.js')
    const { TASK_LIST_TOOL_NAME } =
      require('src/tools/TaskListTool/constants.js') as typeof import('src/tools/TaskListTool/constants.js')
    const { TODO_WRITE_TOOL_NAME } =
      require('src/tools/TodoWriteTool/constants.js') as typeof import('src/tools/TodoWriteTool/constants.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    const rGp = [
      TASK_CREATE_TOOL_NAME,
      TASK_GET_TOOL_NAME,
      TASK_UPDATE_TOOL_NAME,
      TASK_LIST_TOOL_NAME,
      TODO_WRITE_TOOL_NAME,
    ]
    const fromTools =
      baseTools.length > 0 ? parseToolListFromCLI(baseTools) : []
    const fromAllowed =
      allowedTools.length > 0 ? parseToolListFromCLI(allowedTools) : []
    const names = new Set(
      [...fromTools, ...fromAllowed].map(n => n.toLowerCase()),
    )
    if (rGp.some(n => names.has(n.toLowerCase()))) {
      setTodoToolsOptIn(true)
    }
  }

  // This await replaces blocking existsSync/statSync calls that were already in
  // the startup path. Wall-clock time is unchanged; we just yield to the event
  // loop during the fs I/O instead of blocking it. See #19661.
  const permissionPromptsNone = options.permissionPrompts === 'none'
  if (permissionPromptsNone && (options.permissionPromptTool || sdkUrl)) {
    logForDebugging(
      `--permission-prompts none: permission prompts are answered with a local deny; the ${sdkUrl ? 'SDK host' : '--permission-prompt-tool'} is not consulted`,
    )
  }
  if (await rereadManagedSettingsIfNeeded()) {
    applyConfigEnvironmentVariables()
  }
  const preSetupCwd = getCwd()
  // Official 2.1.327 (#511/#512): pin CLI `--add-dir` entries against launchCwd
  // BEFORE initializeToolPermissionContext and before entering the worktree so
  // `--worktree --add-dir ..` never grants parent access, then repin against
  // the worktree dir after setup() chdirs.
  if (worktreeEnabled) {
    pinAddDirsForWorktreeLaunch(preSetupCwd, true)
  }
  const initResult = await initializeToolPermissionContext({
    allowedToolsCli: allowedTools,
    disallowedToolsCli: disallowedTools,
    baseToolsCli: baseTools,
    restricted,
    permissionMode,
    allowDangerouslySkipPermissions,
    addDirs: addDir,
    shouldAvoidPermissionPrompts: permissionPromptsNone,
  })
  let toolPermissionContext = initResult.toolPermissionContext
  const { warnings, dangerousPermissions, overlyBroadBashPermissions } =
    initResult

  // Handle overly broad shell allow rules (Bash(*), PowerShell(*))
  if (overlyBroadBashPermissions.length > 0) {
    for (const permission of overlyBroadBashPermissions) {
      logForDebugging(
        `Ignoring overly broad shell permission ${permission.ruleDisplay} from ${permission.sourceDisplay}`,
      )
    }
    toolPermissionContext = removeDangerousPermissions(
      toolPermissionContext,
      overlyBroadBashPermissions,
    )
  }

  if (feature('TRANSCRIPT_CLASSIFIER') && dangerousPermissions.length > 0) {
    toolPermissionContext = stripDangerousPermissionsForAutoMode(
      toolPermissionContext,
    )
  }

  // Print any warnings from initialization
  warnings.forEach(warning => {
    console.error(warning)
  })

  // Official 2.1.326 #2 (`Wl`): warn when `--allowedTools`, `--disallowedTools`
  // or `--tools` has an entry that doesn't look like a complete rule.
  {
    const { detectIncompleteCliToolListWarnings } = await import(
      '../toolListWarnings.js'
    )
    const toolListWarnings = detectIncompleteCliToolListWarnings({
      allowedTools,
      disallowedTools,
      tools: baseTools,
    })
    for (const warning of toolListWarnings) {
      console.error(chalk.yellow(`Warning: ${warning}`))
    }
  }

  return {
    preSetupCwd,
    toolPermissionContext,
    overlyBroadBashPermissions,
  }
}

/**
 * Official 2.1.337 (#328, `chunk-wrpzfabt.js@100588` `vl`):
 * Legacy/removed tool names and bare `*` in `--allowedTools`, `--disallowedTools`,
 * or `--tools` warn rather than aborting launch, and format valid exit resume flags.
 */
const LEGACY_OR_REMOVED_TOOL_NAMES = new Set([
  'Task',
  'TaskOutput',
  'TeamCreate',
  'TeamDelete',
  'Config',
  'LS',
  'Batch',
  'NotebookRead',
])

export function sanitizeCliToolListWithWarnings(params: {
  allowedTools?: readonly string[]
  disallowedTools?: readonly string[]
  tools?: readonly string[]
}): {
  allowedTools: string[]
  disallowedTools: string[]
  tools: string[]
  warnings: string[]
} {
  const warnings: string[] = []
  const processList = (
    flag: string,
    items: readonly string[] | undefined,
  ): string[] => {
    if (!items) return []
    const kept: string[] = []
    for (const raw of items) {
      const trimmed = raw.trim()
      if (!trimmed) continue
      if (trimmed === '*') {
        warnings.push(
          `${flag} contains bare "*", which is ignored rather than aborting launch.`,
        )
        continue
      }
      const baseName = trimmed.split('(')[0]?.trim() ?? trimmed
      if (LEGACY_OR_REMOVED_TOOL_NAMES.has(baseName)) {
        warnings.push(
          `${flag} references legacy tool "${baseName}", which is no longer built in and was skipped.`,
        )
        continue
      }
      kept.push(trimmed)
    }
    return kept
  }

  return {
    allowedTools: processList('--allowedTools', params.allowedTools),
    disallowedTools: processList('--disallowedTools', params.disallowedTools),
    tools: processList('--tools', params.tools),
    warnings,
  }
}

/**
 * Official 2.1.337 (#328, `chunk-mxtn9y3z.js@6861`):
 * Format `--allowedTools` / `--tools` lists for printed exit resume hints so
 * shell-quoting and comma/space lists are always accepted on relaunch.
 */
export function formatResumeToolListFlag(
  flag: '--allowedTools' | '--disallowedTools' | '--tools',
  entries: readonly string[],
): string {
  const cleaned = entries.map(e => e.trim()).filter(Boolean)
  if (cleaned.length === 0) return ''
  const joined = cleaned.join(',')
  const escaped = joined.replace(/'/g, `'\\''`)
  return `${flag} '${escaped}'`
}

export function formatResumeToolListFlags(params: {
  allowedTools?: readonly string[]
  disallowedTools?: readonly string[]
  tools?: readonly string[]
}): string {
  return [
    params.allowedTools
      ? formatResumeToolListFlag('--allowedTools', params.allowedTools)
      : '',
    params.disallowedTools
      ? formatResumeToolListFlag('--disallowedTools', params.disallowedTools)
      : '',
    params.tools ? formatResumeToolListFlag('--tools', params.tools) : '',
  ]
    .filter(Boolean)
    .join(' ')
}

export function validateStreamAndPrintFlags(params: {
  options: RootCliOptions
  inputFormat: 'text' | 'stream-json' | undefined
  outputFormat: 'text' | 'json' | 'stream-json' | undefined
  sdkUrl: string | undefined
  effectiveIncludePartialMessages: boolean
  forwardSubagentText: boolean | undefined
  isNonInteractiveSession: boolean
}): { effectiveForwardSubagentText: boolean } {
  const {
    options,
    inputFormat,
    outputFormat,
    sdkUrl,
    effectiveIncludePartialMessages,
    forwardSubagentText,
    isNonInteractiveSession,
  } = params

  if (inputFormat && inputFormat !== 'text' && inputFormat !== 'stream-json') {
    console.error(`Error: Invalid input format "${inputFormat}".`)
    process.exit(1)
  }
  if (inputFormat === 'stream-json' && outputFormat !== 'stream-json') {
    console.error(
      `Error: --input-format=stream-json requires output-format=stream-json.`,
    )
    process.exit(1)
  }

  // Validate sdkUrl is only used with appropriate formats (formats are auto-set above)
  if (sdkUrl) {
    if (inputFormat !== 'stream-json' || outputFormat !== 'stream-json') {
      console.error(
        `Error: --sdk-url requires both --input-format=stream-json and --output-format=stream-json.`,
      )
      process.exit(1)
    }
  }

  // densable 2.1.283 gates @191846271 — nn strings 1:1
  if (options.awaitInitialize) {
    if (inputFormat !== 'stream-json') {
      writeToStderr(
        'Error: --await-initialize requires --input-format=stream-json.',
      )
      process.exit(1)
    }
    if (sdkUrl) {
      writeToStderr('Error: --await-initialize cannot be used with --sdk-url.')
      process.exit(1)
    }
  }
  if (options.awaitClaim) {
    if (inputFormat !== 'stream-json' || outputFormat !== 'stream-json') {
      writeToStderr(
        'Error: --await-claim requires --print with --input-format=stream-json and --output-format=stream-json.',
      )
      process.exit(1)
    }
    if (options.continue || options.resume || options.forkSession) {
      writeToStderr(
        'Error: --await-claim cannot be combined with --continue, --resume or --fork-session.',
      )
      process.exit(1)
    }
    if (isSubprocessEnvScrubEnabled()) {
      writeToStderr(
        'Error: --await-claim cannot be used with CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: the subprocess sandbox pins its protected paths to the launch directory at start-up.',
      )
      process.exit(1)
    }
    markSpareParked()
  }

  // Validate replayUserMessages is only used with stream-json formats
  if (options.replayUserMessages) {
    if (inputFormat !== 'stream-json' || outputFormat !== 'stream-json') {
      console.error(
        `Error: --replay-user-messages requires both --input-format=stream-json and --output-format=stream-json.`,
      )
      process.exit(1)
    }
  }

  // Validate includePartialMessages is only used with print mode and stream-json output
  if (effectiveIncludePartialMessages) {
    if (!isNonInteractiveSession || outputFormat !== 'stream-json') {
      writeToStderr(
        `Error: --include-partial-messages requires --print and --output-format=stream-json.`,
      )
      process.exit(1)
    }
  }

  // densable 2.1.219 #6: --forward-subagent-text requires print + stream-json
  // (same gate as include-partial-messages). If flag was not explicitly set
  // but somehow true without stream-json, soft-disable; if user set it wrong,
  // hard-error when non-interactive path is intentional.
  const effectiveForwardSubagentText = Boolean(forwardSubagentText)
  if (effectiveForwardSubagentText) {
    if (!isNonInteractiveSession || outputFormat !== 'stream-json') {
      writeToStderr(
        `Error: --forward-subagent-text requires --print and --output-format=stream-json.`,
      )
      process.exit(1)
    }
  }

  // Validate --no-session-persistence is only used with print mode
  if (options.sessionPersistence === false && !isNonInteractiveSession) {
    writeToStderr(
      `Error: --no-session-persistence can only be used with --print mode.`,
    )
    process.exit(1)
  }

  return { effectiveForwardSubagentText }
}

export async function initializeCodeModeAndTools(params: {
  options: RootCliOptions
  isNonInteractiveSession: boolean
  remote: string | null
  teleport: string | true | null
  storedTeammateOpts: TeammateOptions | undefined
  getRemoteControl: () => boolean
  getToolPermissionContext: () => ReturnType<
    typeof initializeToolPermissionContext
  > extends Promise<infer R>
    ? R extends { toolPermissionContext: infer C }
      ? C
      : never
    : never
  outputFormat: 'text' | 'json' | 'stream-json' | undefined
}) {
  const {
    options,
    isNonInteractiveSession,
    remote,
    teleport,
    storedTeammateOpts,
    getRemoteControl,
    getToolPermissionContext,
    outputFormat,
  } = params

  // Official 2.1.328 (`Gsr` / `HXo`): mark poll-event wiring for terminal vs print runs.
  if (isNonInteractiveSession) {
    markPollEventWiringForPrintRun()
  } else {
    markPollEventWiringForTerminalRun()
  }

  // Official 2.1.328 (`IAl` / `F()` / `chunk@304812526.js @139429`):
  // record signed-in account identity and settle Code Mode opt-in BEFORE
  // getTools() and BEFORE runHeadless() so both interactive and `-p`
  // sessions build their tool pools with the settled Code Mode state.
  const startupOauthAccount = getOauthAccountInfo()
  recordCodeModeSignedInAccount({
    accountUuid: startupOauthAccount?.accountUuid,
    organizationUuid: startupOauthAccount?.organizationUuid,
    subscriptionType: getSubscriptionType(),
    rateLimitTier: getRateLimitTier() ?? undefined,
  })
  const startupModelForCodeMode = parseUserSpecifiedModel(
    options.model ?? getDefaultMainLoopModel(),
  )
  const buildCodeModeStartupInput = () => ({
    isNonInteractive: isNonInteractiveSession,
    isRemote: remote !== null || teleport !== null,
    isTeammate: Boolean(storedTeammateOpts?.agentId),
    isRemoteControl: Boolean(getRemoteControl() || getRemoteControlAtStartup()),
    isBackground: process.env.CLAUDE_CODE_SESSION_KIND === 'bg',
    isDemoOrCi: isEnvTruthy(process.env.CI) || isEnvTruthy(process.env.IS_DEMO),
    hasAgentTeams: isAgentSwarmsEnabled(),
    isFirstPartyProvider: getAPIProvider() === 'firstParty',
    hasUnsupportedCredentials: Boolean(
      process.env.ANTHROPIC_AUTH_TOKEN ||
        process.env.ANTHROPIC_CUSTOM_HEADERS ||
        getInitialSettings()?.apiKeyHelper,
    ),
    isOtelEnabled:
      isEnvTruthy(process.env.CLAUDE_CODE_ENABLE_TELEMETRY) ||
      isEnvTruthy(process.env.ENABLE_BETA_TRACING_DETAILED),
    isModelSupported: isCodeModeModelSupported(startupModelForCodeMode),
    hasFeatureFlags: !(
      Boolean(process.env.DISABLE_TELEMETRY) ||
      isEnvTruthy(process.env.DO_NOT_TRACK) ||
      isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) ||
      isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_FEATURE_FLAGS) ||
      isEnvTruthy(process.env.DISABLE_GROWTHBOOK)
    ),
    caveatsAccepted: isNonInteractiveSession
      ? undefined
      : hasAcceptedCodeModeCaveats(),
    toolsLeaveReplOut: doToolsOrSettingsLeaveReplOut({
      restricted: getToolPermissionContext().restricted,
      disallowedTools: options.disallowedTools,
      baseTools: Array.isArray(options.tools) ? options.tools : undefined,
    }),
  })
  const codeModeDecision = await settleCodeModeOptInAtStartup(
    buildCodeModeStartupInput(),
  )
  // Official 2.1.328 (`chunk@304812526.js @139429`): print refusal warning
  // to stderr in headless `-p` mode unless structured output is requested.
  if (
    isNonInteractiveSession &&
    codeModeDecision.state === 'refused' &&
    outputFormat !== 'json' &&
    outputFormat !== 'stream-json'
  ) {
    process.stderr.write(
      `Warning: ${codeModeWarningNotice(codeModeDecision.why)}\n`,
    )
  }

  let tools = getTools(getToolPermissionContext())

  // Apply coordinator mode tool filtering for headless path
  // (mirrors useMergedTools.ts filtering for REPL/interactive path)
  // Official COORDINATOR_MODE densable (isCoordinatorMode reads same densable).
  if (feature('COORDINATOR_MODE') && isCoordinatorModeEnv()) {
    const { applyCoordinatorToolFilter } = await import(
      '../../utils/toolPool.js'
    )
    tools = applyCoordinatorToolFilter(tools)
  }

  const rebuildToolsForCodeModeSwitch = async (): Promise<void> => {
    const syntheticTool = tools.find(t => t.name === SYNTHETIC_OUTPUT_TOOL_NAME)
    let rebuilt = getTools(getToolPermissionContext())
    if (feature('COORDINATOR_MODE') && isCoordinatorModeEnv()) {
      const { applyCoordinatorToolFilter } = await import(
        '../../utils/toolPool.js'
      )
      rebuilt = applyCoordinatorToolFilter(rebuilt)
    }
    tools =
      syntheticTool && !rebuilt.some(t => t.name === SYNTHETIC_OUTPUT_TOOL_NAME)
        ? [...rebuilt, syntheticTool]
        : rebuilt
  }

  profileCheckpoint('action_tools_loaded')

  // densable 2.1.283: `Vko` then `X(o.jsonSchema)` try/catch (`nn` / `Fi`).
  let jsonSchema: ToolInputJSONSchema | undefined
  if (
    isSyntheticOutputToolEnabled({
      isNonInteractiveSession,
      isBgSession: isBgSession(),
    }) &&
    options.jsonSchema
  ) {
    try {
      jsonSchema = jsonParse(options.jsonSchema) as ToolInputJSONSchema
    } catch (s) {
      writeToStderr(
        `Error: --json-schema is not valid JSON: ${errorMessage(s)}`,
      )
      process.exit(1)
    }
    if (
      typeof jsonSchema !== 'object' ||
      jsonSchema === null ||
      Array.isArray(jsonSchema)
    ) {
      writeToStderr('Error: --json-schema must be a JSON object')
      process.exit(1)
    }
  }

  if (jsonSchema) {
    const syntheticOutputResult = createSyntheticOutputTool(jsonSchema)
    if ('tool' in syntheticOutputResult) {
      // Add SyntheticOutputTool to the tools array AFTER getTools() filtering.
      // This tool is excluded from normal filtering (see tools.ts) because it's
      // an implementation detail for structured output, not a user-controlled tool.
      tools = [...tools, syntheticOutputResult.tool]

      logEvent('tengu_structured_output_enabled', {
        schema_property_count: Object.keys(
          (jsonSchema.properties as Record<string, unknown>) || {},
        ).length as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        has_required_fields: Boolean(
          jsonSchema.required,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    } else {
      logEvent('tengu_structured_output_failure', {
        error:
          'Invalid JSON schema' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      writeToStderr(
        `Error: --json-schema is not a valid JSON Schema: ${syntheticOutputResult.error}`,
      )
      process.exit(1)
    }
  }

  return {
    codeModeDecision,
    buildCodeModeStartupInput,
    getToolsList: () => tools,
    rebuildToolsForCodeModeSwitch,
    jsonSchema,
  }
}

export type AddedFoldersCannotBeLeftOutReason =
  | 'first_run'
  | 'switched_off'
  | 'prompt_given'
  | 'agent_chosen'
  | 'remote_session'
  | 'in_worktree'
  | 'already_restarted'

/**
 * Official 2.1.337 (#216 `whyAddedFoldersCannotBeLeftOut` in `chunk-gewt4tpv.js`
 * & `chunk-vaqaxtdt.js@19225`): returns a reason string when declining an
 * untrusted startup `--add-dir` must exit (`'No, exit'`) instead of offering
 * `'No, start without it'`.
 */
export function whyAddedFoldersCannotBeLeftOut(opts: {
  onboardingShown?: boolean
  prompt?: string
  inputPrompt?: string | AsyncIterable<string>
  isStdinTty?: boolean
  agentChosen?: boolean
  remoteSession?: boolean
  inWorktree?: boolean
  alreadyRestarted?: boolean
  flagEnabled?: boolean
  env?: NodeJS.ProcessEnv
}): AddedFoldersCannotBeLeftOutReason | undefined {
  if (opts.onboardingShown) return 'first_run'
  const flagEnabled =
    opts.flagEnabled ??
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_curious_valley', true)
  if (!flagEnabled) return 'switched_off'
  const hasPrompt =
    (typeof opts.prompt === 'string' && opts.prompt.length > 0) ||
    (typeof opts.inputPrompt === 'string' && opts.inputPrompt.length > 0)
  const isStdinTty = opts.isStdinTty ?? Boolean(process.stdin.isTTY)
  if (hasPrompt || !isStdinTty) return 'prompt_given'
  if (opts.agentChosen) return 'agent_chosen'
  const env = opts.env ?? process.env
  if (opts.remoteSession || isEnvTruthy(env.CLAUDE_CODE_REMOTE)) {
    return 'remote_session'
  }
  if (opts.inWorktree) return 'in_worktree'
  if (
    opts.alreadyRestarted ||
    Boolean(env.CLAUDE_CODE_RELAUNCH_FOLDERS_LEFT_OUT)
  ) {
    return 'already_restarted'
  }
  return undefined
}

function normalizeDirKeyForCompare(dir: string): string {
  const trimmed = dir.replace(/[/\\]+$/, '') || dir
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

function expandDirPathVariants(dir: string, baseCwd: string): string[] {
  const variants = new Set<string>()
  variants.add(normalizeDirKeyForCompare(dir))
  const resolved = resolvePath(baseCwd, dir)
  variants.add(normalizeDirKeyForCompare(resolved))
  try {
    variants.add(normalizeDirKeyForCompare(realpathSync(resolved)))
  } catch {
    // path may not exist or be unreadable
  }
  return [...variants]
}

/**
 * Official 2.1.337 (#216): remove declined startup `--add-dir` paths from
 * `toolPermissionContext.additionalWorkingDirectories`.
 */
export function pruneDeclinedAddDirsFromPermissionContext(
  toolPermissionContext: ToolPermissionContext,
  declinedDirs: readonly string[],
  baseCwd: string = getCwd(),
): ToolPermissionContext {
  if (
    declinedDirs.length === 0 ||
    toolPermissionContext.additionalWorkingDirectories.size === 0
  ) {
    return toolPermissionContext
  }
  const declinedKeys = new Set<string>()
  for (const dir of declinedDirs) {
    for (const variant of expandDirPathVariants(dir, baseCwd)) {
      declinedKeys.add(variant)
    }
  }
  let removedAny = false
  const nextDirs = new Map(toolPermissionContext.additionalWorkingDirectories)
  for (const [key, entry] of nextDirs.entries()) {
    const keyVariants = expandDirPathVariants(key, baseCwd)
    const entryVariants = expandDirPathVariants(entry.path, baseCwd)
    if (
      keyVariants.some(v => declinedKeys.has(v)) ||
      entryVariants.some(v => declinedKeys.has(v))
    ) {
      nextDirs.delete(key)
      removedAny = true
    }
  }
  if (!removedAny) {
    return toolPermissionContext
  }
  return {
    ...toolPermissionContext,
    additionalWorkingDirectories: nextDirs,
  }
}

/**
 * Official 2.1.337 (#216): strip declined startup `--add-dir` directories from
 * permissions, `CLAUDE.md` discovery caches, and sandbox allowlists when the
 * user chooses "No, start without it".
 */
export async function applyLeftOutStartupAddDirs(opts: {
  toolPermissionContext: ToolPermissionContext
  keptAddDirs: readonly string[]
  declinedDirs: readonly string[]
  baseCwd?: string
}): Promise<{ toolPermissionContext: ToolPermissionContext }> {
  const prunedContext = pruneDeclinedAddDirsFromPermissionContext(
    opts.toolPermissionContext,
    opts.declinedDirs,
    opts.baseCwd ?? getCwd(),
  )
  setAdditionalDirectoriesForClaudeMd([...opts.keptAddDirs])
  const [
    { setClaudeMdPermissionContext, resetGetMemoryFilesCache },
    { SandboxManager },
  ] = await Promise.all([
    import('../../utils/claudemd.js'),
    import('../../utils/sandbox/sandbox-adapter.js'),
  ])
  setClaudeMdPermissionContext(prunedContext)
  getUserContext.cache.clear?.()
  resetGetMemoryFilesCache('session_start')
  if (SandboxManager.isSandboxingEnabled()) {
    SandboxManager.refreshConfig()
  }
  return { toolPermissionContext: prunedContext }
}

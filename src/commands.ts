// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import addDir from './commands/add-dir/index.js'
import autofixPr from './commands/autofix-pr/index.js'
import backfillSessions from './commands/backfill-sessions/index.js'
import btw from './commands/btw/index.js'
import goal, { goalNonInteractive } from './commands/goal/index.js'
import {
  autoModeSetup,
  autoModeSetupNonInteractive,
} from './commands/auto-mode-setup/index.js'
import goodClaude from './commands/good-claude/index.js'
import issue from './commands/issue/index.js'
import feedback from './commands/feedback/index.js'
import bug from './commands/bug/index.js'
import clear from './commands/clear/index.js'
import cdCommand from './commands/cd/index.js'
import color from './commands/color/index.js'
import commit from './commands/commit.js'
import copy from './commands/copy/index.js'
import desktop from './commands/desktop/index.js'
import commitPushPr from './commands/commit-push-pr.js'
import compact from './commands/compact/index.js'
import config, { configNonInteractive } from './commands/config/index.js'
import { context, contextNonInteractive } from './commands/context/index.js'
// cost/index.ts re-exports usage — /cost is now an alias of /usage
import diff from './commands/diff/index.js'
// Session /doctor is the official 2.1.208 bundled skill (registerDoctorSkill).
// Terminal `claude doctor` remains via main.tsx → cli/handlers/util → screens/Doctor.
import memory from './commands/memory/index.js'
import mode from './commands/mode/index.js'
import help from './commands/help/index.js'
import ide from './commands/ide/index.js'
import init from './commands/init.js'
import initVerifiers from './commands/init-verifiers.js'
import keybindings from './commands/keybindings/index.js'
import lang from './commands/lang/index.js'
import login from './commands/login/index.js'
import logout from './commands/logout/index.js'
import designConsent from './commands/design-consent/index.js'
import designRevoke from './commands/design-revoke/index.js'
import designLogin from './commands/design-login/index.js'
import installGitHubApp from './commands/install-github-app/index.js'
import installSlackApp from './commands/install-slack-app/index.js'
import breakCache, {
  breakCacheNonInteractive,
} from './commands/break-cache/index.js'
import mcp from './commands/mcp/index.js'
import mobile from './commands/mobile/index.js'
import onboarding from './commands/onboarding/index.js'
import pr_comments from './commands/pr_comments/index.js'
import releaseNotes from './commands/release-notes/index.js'
import rename from './commands/rename/index.js'
import resume from './commands/resume/index.js'
import review, {
  ultrareview,
  ultrareviewNonInteractive,
} from './commands/review.js'
import session from './commands/session/index.js'
import share from './commands/share/index.js'
import skills from './commands/skills/index.js'
import skillDoctor, {
  isSkillDoctorEnabled,
  skillDoctorNonInteractive,
} from './commands/skill-doctor/index.js'
import status from './commands/status/index.js'
import tasks from './commands/tasks/index.js'
import teamOnboarding from './commands/team-onboarding/index.js'
import teleport from './commands/teleport/index.js'
import agentsPlatform from './commands/agents-platform/index.js'
import scheduleCommand from './commands/schedule/index.js'
import memoryStoresCommand from './commands/memory-stores/index.js'
import skillStoreCommand from './commands/skill-store/index.js'
import vaultCommand from './commands/vault/index.js'
import localVaultCommand from './commands/local-vault/index.js'
import localMemoryCommand from './commands/local-memory/index.js'
import securityReview from './commands/security-review.js'
import bughunter from './commands/bughunter/index.js'
import terminalSetup from './commands/terminalSetup/index.js'
import usage from './commands/usage/index.js'
import theme from './commands/theme/index.js'
import vim from './commands/vim/index.js'
import webTools from './commands/web-tools/index.js'
import { feature } from 'bun:bundle'
import { isBuddyEnabled } from './buddy/enabled.js'
// Dead code elimination: conditional imports
/* eslint-disable @typescript-eslint/no-require-imports */
const proactive =
  feature('PROACTIVE') || feature('KAIROS')
    ? require('./commands/proactive.js').default
    : null
const briefCommand =
  feature('KAIROS') || feature('KAIROS_BRIEF')
    ? require('./commands/brief.js').default
    : null
// densable /focus residual (v0d) — always registered; runtime-gated by fullscreen feature gate.
const focusCommand = require('./commands/focus.js').default
const assistantCommand = feature('KAIROS')
  ? require('./commands/assistant/index.js').default
  : null
const bridge = feature('BRIDGE_MODE')
  ? require('./commands/bridge/index.js').default
  : null
const remoteControlServerCommand = feature('BRIDGE_MODE')
  ? require('./commands/remoteControlServer/index.js').default
  : null
const remoteControlAddServerCommand = feature('BRIDGE_MODE')
  ? require('./commands/remoteControlAddServer/index.js').default
  : null
const remoteControlServersListCommand = feature('BRIDGE_MODE')
  ? require('./commands/remoteControlServers/index.js').remoteControlServersList
  : null
const remoteControlServersRemoveCommand = feature('BRIDGE_MODE')
  ? require('./commands/remoteControlServers/index.js')
      .remoteControlServersRemove
  : null
const voiceCommand = feature('VOICE_MODE')
  ? require('./commands/voice/index.js').default
  : null
const monitorCmd = feature('MONITOR_TOOL')
  ? require('./commands/monitor.js').default
  : null
const coordinatorCmd = feature('COORDINATOR_MODE')
  ? require('./commands/coordinator.js').default
  : null
const forceSnip = feature('HISTORY_SNIP')
  ? require('./commands/force-snip.js').default
  : null
const workflowsCmd = feature('WORKFLOW_SCRIPTS')
  ? (
      require('./commands/workflows/index.js') as typeof import('./commands/workflows/index.js')
    ).default
  : null
const webCmd = feature('CCR_REMOTE_SETUP')
  ? (
      require('./commands/remote-setup/index.js') as typeof import('./commands/remote-setup/index.js')
    ).default
  : null
const clearSkillIndexCache = feature('EXPERIMENTAL_SKILL_SEARCH')
  ? (
      require('./services/skillSearch/localSearch.js') as typeof import('./services/skillSearch/localSearch.js')
    ).clearSkillIndexCache
  : null
const subscribePr = feature('KAIROS_GITHUB_WEBHOOKS')
  ? require('./commands/subscribe-pr.js').default
  : null
// densable BZt — always registered; isEnabled is jj() / isUltraplanProductEnabled.
const ultraplan = (
  require('./commands/ultraplan.js') as typeof import('./commands/ultraplan.js')
).default
const daemonCmd =
  feature('DAEMON') || feature('BG_SESSIONS')
    ? require('./commands/daemon/index.js').default
    : null
const listAgentsCmd = feature('UDS_INBOX')
  ? (
      require('./commands/list-agents/index.js') as typeof import('./commands/list-agents/index.js')
    ).default
  : null
const attachCmd = feature('UDS_INBOX')
  ? require('./commands/attach/index.js').default
  : null
const detachCmd = feature('UDS_INBOX')
  ? require('./commands/detach/index.js').default
  : null
const sendCmd = feature('UDS_INBOX')
  ? require('./commands/send/index.js').default
  : null
const pipesCmd = feature('UDS_INBOX')
  ? require('./commands/pipes/index.js').default
  : null
const pipeStatusCmd = feature('UDS_INBOX')
  ? require('./commands/pipe-status/index.js').default
  : null
const historyCmd = feature('UDS_INBOX')
  ? require('./commands/history/index.js').default
  : null
const claimMainCmd = feature('UDS_INBOX')
  ? require('./commands/claim-main/index.js').default
  : null
// densable 2.1.212 dual registration:
//   CP() && !IS_DEMO ? [_wd, vwd] : [gwd]
// Resolved at COMMANDS() call time (not module load) so settings/env are live.
function isAgentViewEnabledForFleetBackground(): boolean {
  try {
    const { isAgentViewDisabled } =
      require('./utils/residualUiEnvGates.js') as typeof import('./utils/residualUiEnvGates.js')
    let settingsDisable: boolean | undefined
    try {
      const { getSettings_DEPRECATED } =
        require('./utils/settings/settings.js') as typeof import('./utils/settings/settings.js')
      const s = getSettings_DEPRECATED?.() as
        | { disableAgentView?: boolean }
        | undefined
      settingsDisable = s?.disableAgentView
    } catch {
      /* settings optional */
    }
    return !isAgentViewDisabled(process.env, settingsDisable)
  } catch {
    return true
  }
}
function isAgentViewOffForFork(): boolean {
  if (process.env.IS_DEMO) return true
  return !isAgentViewEnabledForFleetBackground()
}
// densable _wd — session-copy keepParent /fork
const sessionForkCmd = (
  require('./commands/fork/index.js') as typeof import('./commands/fork/index.js')
).default
// densable gwd — in-session xZr /fork. isEnabled is coordinator-only.
// call() does not re-check Yne or headless.
const inSessionForkCmd = (
  require('./commands/fork/inSessionIndex.js') as typeof import('./commands/fork/inSessionIndex.js')
).default
// densable vwd — /subtask is registered whenever the process loads commands.
// isEnabled is coordinator-only (`!Ta`). Imo no longer consults USER_TYPE,
// so the 2.1.232 ant gate must not hide the command.
const subtaskCmdModule = (
  require('./commands/subtask/index.js') as typeof import('./commands/subtask/index.js')
).default
const buddy = isBuddyEnabled()
  ? (
      require('./commands/buddy/index.js') as typeof import('./commands/buddy/index.js')
    ).default
  : null
/* eslint-enable @typescript-eslint/no-require-imports */
import thinkback from './commands/thinkback/index.js'
import thinkbackPlay from './commands/thinkback-play/index.js'
import permissions from './commands/permissions/index.js'
import plan from './commands/plan/index.js'
import fast from './commands/fast/index.js'
import passes from './commands/passes/index.js'
import privacySettings from './commands/privacy-settings/index.js'
import hooks from './commands/hooks/index.js'
import files from './commands/files/index.js'
import branch from './commands/branch/index.js'
import artifacts from './commands/artifacts/index.js'
import agents from './commands/agents/index.js'
import plugin from './commands/plugin/index.js'
import reloadPlugins from './commands/reload-plugins/index.js'
import reloadSkills from './commands/reloadSkills.js'
import { codeReview, simplify } from './commands/codeReview.js'
import rewind from './commands/rewind/index.js'
import scrollSpeed from './commands/scrollSpeed.js'
import heapDump from './commands/heapdump/index.js'
import mockLimits from './commands/mock-limits/index.js'
import bridgeKick from './commands/bridge-kick.js'
import version from './commands/version.js'
import summary from './commands/summary/index.js'
import recap from './commands/recap/index.js'
import skillLearning from './commands/skill-learning/index.js'
import skillSearch from './commands/skill-search/index.js'
import antTrace from './commands/ant-trace/index.js'
import perfIssue from './commands/perf-issue/index.js'
import sandboxToggle from './commands/sandbox-toggle/index.js'
import tui, { tuiNonInteractive } from './commands/tui/index.js'
import chrome from './commands/chrome/index.js'
import stickers from './commands/stickers/index.js'
import radio from './commands/radio/index.js'
import advisor from './commands/advisor/index.js'
import autocompact from './commands/autocompact/index.js'
import autonomy from './commands/autonomy.js'
import provider from './commands/provider.js'
import setupBedrock from './commands/setup-bedrock/index.js'
import setupVertex from './commands/setup-vertex/index.js'
import access from './commands/access/index.js'
import background from './commands/background/index.js'
import cloudPlugins from './commands/cloud-plugins/index.js'
import importCommand, { importNonInteractive } from './commands/import/index.js'
import pauseMemory from './commands/pause-memory/index.js'
import powerup from './commands/powerup/index.js'
import proTrialExpired from './commands/pro-trial-expired/index.js'
import project from './commands/project/index.js'
import remoteWorkflow from './commands/remote-workflow/index.js'
import stop, { stopNonInteractive } from './commands/stop/index.js'
import useCase from './commands/use-case/index.js'
import wellbeing from './commands/wellbeing/index.js'
import workflowLaunchExec from './commands/workflow-launch-exec/index.js'
import { logError } from './utils/log.js'
import { toError } from './utils/errors.js'
import { logForDebugging } from './utils/debug.js'
import { getIsNonInteractiveSession } from './bootstrap/state.js'
import { getCwd } from './utils/cwd.js'
import {
  filterCommandsBySkillAllowlist,
  invocableMemoryStoreSkillCommands,
  sessionSkillAllowlist,
} from './utils/memoryStoreSkills.js'
import {
  getSkillDirCommands,
  clearSkillCaches,
  getDynamicSkills,
  onDynamicSkillsLoaded,
} from './skills/loadSkillsDir.js'
import { getBundledSkills } from './skills/bundledSkills.js'
import { getBuiltinPluginSkillCommands } from './plugins/builtinPlugins.js'
import {
  getPluginCommands,
  clearPluginCommandCache,
  getPluginSkills,
  clearPluginSkillsCache,
} from './utils/plugins/loadPluginCommands.js'
import {
  getLiveHookEvent,
  getPluginRegisteredCommands,
  hasMatchingFunctionHook,
  runFunctionHookChain,
} from './utils/plugins/functionHooksModules.js'
import { isFullscreenEnvEnabled } from './utils/fullscreen.js'
import { getBootstrapSessionHost, HostSlot } from './utils/sessionHost.js'
import uniqBy from 'lodash-es/uniqBy.js'
import { isUsing3PServices, isClaudeAISubscriber } from './utils/auth.js'
import { isFirstPartyAnthropicBaseUrl } from './utils/model/providers.js'
import {
  hasEnterpriseAdminConsole3PIdpSession,
  resolveConfiguredGatewayIdpConnection,
} from './services/oauth/gatewayIdp.js'
import env from './commands/env/index.js'
import exit from './commands/exit/index.js'
import exportCommand from './commands/export/index.js'
import model from './commands/model/index.js'
import tag from './commands/tag/index.js'
import outputStyle, {
  outputStyleMapleAlias,
} from './commands/output-style/index.js'
import remoteEnv from './commands/remote-env/index.js'
import upgrade from './commands/upgrade/index.js'
import updateCommand from './commands/update/index.js'
import {
  extraUsage,
  extraUsageNonInteractive,
  usageCredits,
  usageCreditsNonInteractive,
} from './commands/extra-usage/index.js'
import rateLimitOptions from './commands/rate-limit-options/index.js'
import statusline from './commands/statusline.js'
import effort from './commands/effort/index.js'
// stats/index.ts re-exports usage — /stats is now an alias of /usage
// insights.ts is 113KB (3200 lines, includes diffLines/html rendering). Lazy
// shim defers the heavy module until /insights is actually invoked.
const usageReport: Command = {
  type: 'prompt',
  name: 'insights',
  description: 'Generate a report analyzing your Claude Code sessions',
  contentLength: 0,
  progressMessage: 'analyzing your sessions',
  source: 'builtin',
  async getPromptForCommand(args, context) {
    const real = (await import('./commands/insights.js')).default
    if (real.type !== 'prompt') throw new Error('unreachable')
    return real.getPromptForCommand(args, context)
  },
}
import oauthRefresh from './commands/oauth-refresh/index.js'
import debugToolCall from './commands/debug-tool-call/index.js'
import { getSettingSourceName } from './utils/settings/constants.js'
import {
  type Command,
  getCommandName,
  isCommandEnabled,
} from './types/command.js'

// Re-export types from the centralized location
export type {
  Command,
  CommandBase,
  CommandResultDisplay,
  LocalCommandResult,
  LocalJSXCommandContext,
  PromptCommand,
  ResumeEntrypoint,
} from './types/command.js'
export { getCommandName, isCommandEnabled } from './types/command.js'

// Commands that get eliminated from the external build
// Public-but-previously-locked commands moved to the main COMMANDS array below:
//   commit, commitPushPr, bridgeKick, initVerifiers, autofixPr, onboarding
// Remaining items here are truly Anthropic-internal (admin/diagnostics endpoints
// with no fork backend), so they only show up under USER_TYPE=ant.
export const INTERNAL_ONLY_COMMANDS = [
  backfillSessions,
  bughunter,
  goodClaude,
  mockLimits,
  antTrace,
  oauthRefresh,
].filter(Boolean)

type HostCachedFn<Args extends unknown[], Result, Key = Args[0]> = ((
  ...args: Args
) => Result) & {
  cache: Map<Key, Result>
}

function memoizePerHost<Args extends unknown[], Result, Key = Args[0]>(
  func: (...args: Args) => Result,
): HostCachedFn<Args, Result, Key> {
  const caches = new HostSlot<Map<Key, Result>>(() => new Map())
  const fn = (...args: Args): Result => {
    const cache = caches.of(getBootstrapSessionHost())
    const key = args[0] as Key
    if (cache.has(key)) {
      return cache.get(key) as Result
    }
    const result = func(...args)
    cache.set(key, result)
    return result
  }
  Object.defineProperty(fn, 'cache', {
    get(): Map<Key, Result> {
      return caches.of(getBootstrapSessionHost())
    },
    configurable: true,
    enumerable: true,
  })
  return fn as unknown as HostCachedFn<Args, Result, Key>
}

// Declared as a function so that we don't run this until getCommands is called,
// since underlying functions read from config, which can't be read at module initialization time
const COMMANDS = memoizePerHost<[], Command[], undefined>((): Command[] => [
  addDir,
  advisor,
  autocompact,
  agentsPlatform,
  scheduleCommand,
  memoryStoresCommand,
  skillStoreCommand,
  vaultCommand,
  localVaultCommand,
  localMemoryCommand,
  autonomy,
  provider,
  setupBedrock,
  setupVertex,
  access,
  cloudPlugins,
  importCommand,
  importNonInteractive,
  pauseMemory,
  powerup,
  proTrialExpired,
  project,
  remoteWorkflow,
  useCase,
  wellbeing,
  workflowLaunchExec,
  artifacts,
  agents,
  branch,
  btw,
  chrome,
  clear,
  cdCommand,
  color,
  compact,
  config,
  configNonInteractive,
  copy,
  desktop,
  context,
  contextNonInteractive,
  diff,
  effort,
  exit,
  fast,
  files,
  goal,
  goalNonInteractive,
  autoModeSetup,
  autoModeSetupNonInteractive,
  heapDump,
  help,
  ide,
  init,
  keybindings,
  lang,
  installGitHubApp,
  installSlackApp,
  mcp,
  memory,
  mobile,
  mode,
  model,
  outputStyle,
  outputStyleMapleAlias,
  remoteEnv,
  plugin,
  pr_comments,
  releaseNotes,
  reloadPlugins,
  reloadSkills,
  codeReview,
  simplify,
  scrollSpeed,
  rename,
  resume,
  session,
  skills,
  // densable `skillDoctor:{open:()=>JP(),whenOpen:[q0e,Nae],whenClosed:[]}`
  ...(isSkillDoctorEnabled() ? [skillDoctor, skillDoctorNonInteractive] : []),
  status,
  statusline,
  stickers,
  radio,
  tag,
  theme,
  feedback,
  bug,
  review,
  ultrareview,
  ultrareviewNonInteractive,
  rewind,
  securityReview,
  terminalSetup,
  upgrade,
  updateCommand,
  usageCredits,
  usageCreditsNonInteractive,
  extraUsage,
  extraUsageNonInteractive,
  rateLimitOptions,
  usage,
  usageReport,
  vim,
  webTools,
  ...(webCmd ? [webCmd] : []),
  // densable CP()&&!IS_DEMO ? [_wd,vwd] : [gwd] — live at COMMANDS() time
  ...(isAgentViewOffForFork()
    ? [inSessionForkCmd]
    : [sessionForkCmd, ...(subtaskCmdModule ? [subtaskCmdModule] : [])]),
  // Official 2.1.331 `eco().fleetBackground` (`xx()` = !isAgentViewDisabled)
  ...(isAgentViewEnabledForFleetBackground()
    ? [background, stop, stopNonInteractive]
    : []),
  ...(buddy ? [buddy] : []),
  ...(proactive ? [proactive] : []),
  ...(monitorCmd ? [monitorCmd] : []),
  ...(coordinatorCmd ? [coordinatorCmd] : []),
  ...(briefCommand ? [briefCommand] : []),
  focusCommand,
  ...(assistantCommand ? [assistantCommand] : []),
  ...(bridge ? [bridge] : []),
  ...(remoteControlServerCommand ? [remoteControlServerCommand] : []),
  ...(remoteControlAddServerCommand ? [remoteControlAddServerCommand] : []),
  ...(remoteControlServersListCommand ? [remoteControlServersListCommand] : []),
  ...(remoteControlServersRemoveCommand
    ? [remoteControlServersRemoveCommand]
    : []),
  ...(voiceCommand ? [voiceCommand] : []),
  thinkback,
  thinkbackPlay,
  permissions,
  plan,
  privacySettings,
  hooks,
  exportCommand,
  sandboxToggle,
  // Official 2.1.340 (#125, #153, #293): Always register /logout and /login in
  // COMMANDS and gate 3P visibility dynamically via isEnabled() so Enterprise
  // Admin Console 3P IdP sign-in/sign-out works on Bedrock, Vertex, and Foundry.
  {
    ...logout,
    isEnabled: () => {
      if (!isUsing3PServices()) return logout.isEnabled()
      if (hasEnterpriseAdminConsole3PIdpSession()) return true
      const conn = resolveConfiguredGatewayIdpConnection()
      const has3PIdp =
        conn !== undefined &&
        (conn.provider === 'bedrock' ||
          conn.provider === 'vertex' ||
          conn.provider === 'foundry')
      return has3PIdp && logout.isEnabled()
    },
  },
  (() => {
    const loginCmd = login()
    return {
      ...loginCmd,
      isEnabled: () => {
        if (!isUsing3PServices()) return loginCmd.isEnabled()
        if (hasEnterpriseAdminConsole3PIdpSession()) {
          return loginCmd.isEnabled()
        }
        const conn = resolveConfiguredGatewayIdpConnection()
        const has3PIdp =
          conn !== undefined &&
          (conn.provider === 'bedrock' ||
            conn.provider === 'vertex' ||
            conn.provider === 'foundry')
        return has3PIdp && loginCmd.isEnabled()
      },
    }
  })(),
  designConsent,
  designRevoke,
  designLogin,
  passes,
  ...(listAgentsCmd ? [listAgentsCmd] : []),
  ...(attachCmd ? [attachCmd] : []),
  ...(detachCmd ? [detachCmd] : []),
  ...(sendCmd ? [sendCmd] : []),
  ...(pipesCmd ? [pipesCmd] : []),
  ...(pipeStatusCmd ? [pipeStatusCmd] : []),
  ...(historyCmd ? [historyCmd] : []),
  ...(claimMainCmd ? [claimMainCmd] : []),
  tasks,
  ...(workflowsCmd ? [workflowsCmd] : []),
  ultraplan,
  ...(daemonCmd ? [daemonCmd] : []),
  ...(forceSnip ? [forceSnip] : []),
  summary,
  recap,
  skillLearning,
  skillSearch,
  autofixPr,
  commit,
  commitPushPr,
  bridgeKick,
  version,
  ...(subscribePr ? [subscribePr] : []),
  initVerifiers,
  env,
  debugToolCall,
  perfIssue,
  breakCache,
  breakCacheNonInteractive,
  issue,
  share,
  teamOnboarding,
  teleport,
  tui,
  tuiNonInteractive,
  onboarding,
  ...(process.env.USER_TYPE === 'ant' && !process.env.IS_DEMO
    ? INTERNAL_ONLY_COMMANDS
    : []),
])

/** densable `getBuiltinCommands` — sync COMMANDS() bag for Pi `Lo`. */
export function getBuiltinCommands(): Command[] {
  return COMMANDS()
}

export const builtInCommandNames = memoizePerHost<[], Set<string>, undefined>(
  (): Set<string> =>
    new Set(COMMANDS().flatMap(_ => [_.name, ...(_.aliases ?? [])])),
)

/**
 * densable 2.1.221 `Vua` / `HEADLESS_YIELDABLE_NAMES`.
 * Terminal-only built-ins (local-jsx) that headless sessions cannot run.
 * Plugin/org skills may reuse these names as aliases; when the built-in is
 * unavailable in non-interactive mode, those aliases must not be stripped.
 */
export const HEADLESS_YIELDABLE_NAMES: ReadonlySet<string> = new Set([
  'help',
  'feedback',
])

/**
 * densable `zFp` — command is invocable in non-interactive / headless sessions.
 * Matches main.tsx headless filter and densable `filterCommandsForHeadless`.
 */
export function isCommandAvailableInHeadless(cmd: Command): boolean {
  return (
    (cmd.type === 'prompt' && !cmd.disableNonInteractive) ||
    (cmd.type === 'local' && cmd.supportsNonInteractive)
  )
}

/**
 * densable `U6e` / `filterCommandsForHeadless`.
 */
export function filterCommandsForHeadless(commands: Command[]): Command[] {
  return commands.filter(isCommandAvailableInHeadless)
}

/**
 * densable 2.1.221 `Hxb` — strip plugin skill aliases that collide with other
 * commands' claimed names, EXCEPT when the claimer is a headless-unavailable
 * terminal built-in in {@link HEADLESS_YIELDABLE_NAMES} (e.g. /help, /feedback).
 *
 * Without this, plugin skills that expose `aliases: ["help"]` lose the alias
 * to the local-jsx built-in and become un-invocable under `-p` / headless.
 */
export function stripCollidingPluginAliases(
  commands: Command[],
  isNonInteractiveSession: boolean = getIsNonInteractiveSession(),
): Command[] {
  const isPluginPrompt = (cmd: Command): boolean =>
    cmd.type === 'prompt' && cmd.source === 'plugin'

  const claimed = new Set<string>()
  for (const cmd of commands) {
    const unavailableInHeadless =
      isNonInteractiveSession && !isCommandAvailableInHeadless(cmd)
    // Yield help/feedback claims when the built-in cannot run headless.
    if (!unavailableInHeadless || !HEADLESS_YIELDABLE_NAMES.has(cmd.name)) {
      claimed.add(cmd.name)
    }
    if (!isPluginPrompt(cmd)) {
      for (const alias of cmd.aliases ?? []) {
        if (!unavailableInHeadless || !HEADLESS_YIELDABLE_NAMES.has(alias)) {
          claimed.add(alias)
        }
      }
    }
  }

  return commands.map(cmd => {
    if (!isPluginPrompt(cmd)) return cmd
    const aliases = cmd.aliases
    if (!aliases?.some(a => claimed.has(a))) return cmd
    const kept = aliases.filter(a => !claimed.has(a))
    return { ...cmd, aliases: kept.length ? kept : undefined }
  })
}

async function getSkills(cwd: string): Promise<{
  skillDirCommands: Command[]
  pluginSkills: Command[]
  bundledSkills: Command[]
  builtinPluginSkills: Command[]
}> {
  try {
    const [skillDirCommands, pluginSkills] = await Promise.all([
      getSkillDirCommands(cwd).catch(err => {
        logError(toError(err))
        logForDebugging(
          'Skill directory commands failed to load, continuing without them',
        )
        return []
      }),
      getPluginSkills().catch(err => {
        logError(toError(err))
        logForDebugging('Plugin skills failed to load, continuing without them')
        return []
      }),
    ])
    // Bundled skills are registered synchronously at startup
    const bundledSkills = getBundledSkills()
    // Built-in plugin skills come from enabled built-in plugins
    const builtinPluginSkills = getBuiltinPluginSkillCommands()
    logForDebugging(
      `getSkills returning: ${skillDirCommands.length} skill dir commands, ${pluginSkills.length} plugin skills, ${bundledSkills.length} bundled skills, ${builtinPluginSkills.length} builtin plugin skills`,
    )
    return {
      skillDirCommands,
      pluginSkills,
      bundledSkills,
      builtinPluginSkills,
    }
  } catch (err) {
    // This should never happen since we catch at the Promise level, but defensive
    logError(toError(err))
    logForDebugging('Unexpected error in getSkills, returning empty')
    return {
      skillDirCommands: [],
      pluginSkills: [],
      bundledSkills: [],
      builtinPluginSkills: [],
    }
  }
}

/* eslint-disable @typescript-eslint/no-require-imports */
const getWorkflowCommands = feature('WORKFLOW_SCRIPTS')
  ? (
      require('./workflow/namedWorkflowCommands.js') as typeof import('./workflow/namedWorkflowCommands.js')
    ).getWorkflowCommands
  : null
/* eslint-enable @typescript-eslint/no-require-imports */

/**
 * Filters commands by their declared `availability` (auth/provider requirement).
 * Commands without `availability` are treated as universal.
 * This runs before `isEnabled()` so that provider-gated commands are hidden
 * regardless of feature-flag state.
 *
 * Not memoized — auth state can change mid-session (e.g. after /login),
 * so this must be re-evaluated on every getCommands() call.
 */
export function meetsAvailabilityRequirement(cmd: Command): boolean {
  if (!cmd.availability || cmd.availability.length === 0) return true
  for (const a of cmd.availability) {
    switch (a) {
      case 'claude-ai':
        if (isClaudeAISubscriber()) return true
        break
      case 'console':
        // Console API key user = direct 1P API customer (not 3P, not claude.ai).
        // Excludes 3P (Bedrock/Vertex/Foundry) who don't set ANTHROPIC_BASE_URL
        // and gateway users who proxy through a custom base URL.
        if (
          !isClaudeAISubscriber() &&
          !isUsing3PServices() &&
          isFirstPartyAnthropicBaseUrl()
        )
          return true
        break
      default: {
        const _exhaustive: never = a
        void _exhaustive
        break
      }
    }
  }
  return false
}

const MAX_MCP_COMMAND_NAME_LENGTH = 512

/**
 * Gold `ygo` — drop commands whose `name` or `userFacingName()` is not a string
 * (or whose MCP name/display name/alias exceeds 512 chars) instead of letting
 * a single malformed command break all command loading (#1321).
 */
export function filterValidCommands(commands: Command[]): Command[] {
  const valid: Command[] = []
  for (const cmd of commands) {
    let displayName: unknown
    try {
      displayName = cmd.userFacingName ? cmd.userFacingName() : cmd.name
    } catch {
      displayName = undefined
    }
    if (typeof cmd.name !== 'string' || typeof displayName !== 'string') {
      const nameTypes = [cmd.name, displayName].map(v =>
        Array.isArray(v) ? 'array' : typeof v,
      )
      const meta = [
        cmd.type,
        cmd.type === 'prompt' ? cmd.source : undefined,
        cmd.loadedFrom,
        (cmd as { kind?: unknown }).kind,
      ].map(v =>
        typeof v === 'string' && /^[\w-]{1,24}$/.test(v) ? v : typeof v,
      )
      logError(
        new Error(
          `Command not listed: its name or display name is not a string. Types of its name and display name: ${nameTypes.join(', ')}. Its command type, source, loadedFrom and kind: ${meta.join(', ')}`,
        ),
      )
      continue
    }
    if (
      cmd.isMcp === true &&
      [cmd.name, displayName, ...(cmd.aliases ?? [])].some(
        n => n.length > MAX_MCP_COMMAND_NAME_LENGTH,
      )
    ) {
      logForDebugging(
        `MCP command not listed: its name, display name or an alias has over ${MAX_MCP_COMMAND_NAME_LENGTH} characters`,
      )
      continue
    }
    valid.push(cmd)
  }
  return valid
}

/**
 * Loads all command sources (skills, plugins, workflows). Memoized by cwd
 * because loading is expensive (disk I/O, dynamic imports).
 */
const loadAllCommands = memoizePerHost(
  async (cwd: string): Promise<Command[]> => {
    ensureDynamicSkillsInvalidationSubscribed()
    const [
      { skillDirCommands, pluginSkills, bundledSkills, builtinPluginSkills },
      pluginCommands,
      workflowCommands,
    ] = await Promise.all([
      getSkills(cwd),
      getPluginCommands().catch(err => {
        logError(toError(err))
        logForDebugging(
          'Plugin commands failed to load, continuing without them',
        )
        return []
      }),
      (getWorkflowCommands
        ? getWorkflowCommands(cwd)
        : Promise.resolve([])
      ).catch(err => {
        logError(toError(err))
        logForDebugging(
          'Workflow commands failed to load, continuing without them',
        )
        return []
      }),
    ])

    // densable Hxb after assemble (skills/plugins/… then builtins).
    // densable 2.1.228 #12 Vyn/ULo: drop syncedSkills that shadow local/plugin/MCP/builtins.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { applySyncedSkillShadowFilter } =
      require('./skills/syncedSkillsHarden.js') as typeof import('./skills/syncedSkillsHarden.js')
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { disambiguateAddDirSkills } =
      require('./skills/loadSkillsDir.js') as typeof import('./skills/loadSkillsDir.js')
    const headless = getIsNonInteractiveSession()
    const filteredPluginCommands = headless
      ? (pluginCommands as Command[]).filter(isCommandAvailableInHeadless)
      : (pluginCommands as Command[])

    return applySyncedSkillShadowFilter(
      disambiguateAddDirSkills(
        stripCollidingPluginAliases(
          filterValidCommands([
            ...bundledSkills,
            ...builtinPluginSkills,
            ...skillDirCommands,
            ...(workflowCommands as Command[]),
            ...filteredPluginCommands,
            ...pluginSkills,
            ...COMMANDS(),
          ]),
        ),
        cwd,
      ),
    )
  },
)

/**
 * densable `KLn` + `Jln` — convert a `$.command.register` entry (`Fst`) into a
 * `local` session command (`loadedFrom: 'plugin'`) backed by `command.run`.
 */
function createPluginRegisteredCommand(entry: {
  plugin: string
  spec: {
    name: string
    description: string
    argumentHint?: unknown
    immediate?: unknown
  }
}): Command {
  const { plugin, spec } = entry
  return {
    type: 'local',
    name: spec.name,
    description: spec.description,
    ...(typeof spec.argumentHint === 'string' && {
      argumentHint: spec.argumentHint,
    }),
    immediate: spec.immediate === true,
    loadedFrom: 'plugin',
    supportsNonInteractive: true,
    load: async () => ({
      call: async (args, context) => {
        if (getLiveHookEvent() === 'command.run') {
          return { type: 'text', value: '' }
        }
        const ctxRecord = context as unknown as Record<string, unknown>
        const rawOrigin = ctxRecord.submissionOrigin
        const origin =
          typeof rawOrigin === 'object' &&
          rawOrigin !== null &&
          'kind' in rawOrigin &&
          typeof (rawOrigin as { kind?: unknown }).kind === 'string'
            ? (rawOrigin as { kind: string; name?: string })
            : { kind: 'composer' as const }
        const rawPresentation = ctxRecord.presentation
        const stdoutColumns = process.stdout.columns
        const presentation = {
          isFullscreen:
            rawPresentation === 'fullscreen' ||
            (rawPresentation !== 'inline' && isFullscreenEnvEnabled()),
          columns:
            typeof stdoutColumns === 'number' && stdoutColumns > 0
              ? stdoutColumns
              : 80,
        }
        const hasHook = hasMatchingFunctionHook('command.run', {
          command: spec.name,
        })
        const answered = await runFunctionHookChain(
          'command.run',
          {
            command: spec.name,
            args,
            origin,
            presentation,
          },
          async () => ({ text: '' }),
          undefined,
          undefined,
          context?.abortController?.signal
            ? { signal: context.abortController.signal }
            : undefined,
        )
        if (!hasHook) {
          return {
            type: 'text',
            value: `${plugin} registered /${spec.name} but no command.run hook answered it: add on("command.run", { command: "${spec.name}" }, ($, e) => ({ text: ... })) to the plugin.`,
          }
        }
        const text =
          typeof answered === 'object' &&
          answered !== null &&
          'text' in answered &&
          typeof (answered as { text?: unknown }).text === 'string'
            ? (answered as { text: string }).text
            : undefined
        if (text === undefined) {
          return { type: 'skip' }
        }
        return { type: 'text', value: text }
      },
    }),
  }
}

function appendPluginRegisteredCommands(commands: Command[]): Command[] {
  const registered = getPluginRegisteredCommands()
  if (registered.length === 0) return commands
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { isAccountSyncedSkill } =
    require('./skills/syncedSkillsHarden.js') as typeof import('./skills/syncedSkillsHarden.js')
  const claimed = new Set<string>()
  for (const cmd of commands) {
    if (isAccountSyncedSkill(cmd)) continue
    claimed.add(cmd.name)
    claimed.add(getCommandName(cmd))
    for (const alias of cmd.aliases ?? []) {
      claimed.add(alias)
    }
  }
  const additions: Command[] = []
  for (const entry of registered) {
    if (claimed.has(entry.spec.name)) continue
    claimed.add(entry.spec.name)
    additions.push(createPluginRegisteredCommand(entry))
  }
  return additions.length === 0 ? commands : [...commands, ...additions]
}

/**
 * densable Ade — drop local-jsx in headless so findCommand hits the local twin
 * (`goalNonInteractive`, `contextNonInteractive`, `configNonInteractive`, …). Gold `kDe`.
 */
function finalizeCommandList(commands: Command[]): Command[] {
  return getIsNonInteractiveSession()
    ? filterCommandsForHeadless(commands)
    : commands
}

/**
 * Returns commands available to the current user. The expensive loading is
 * memoized, but availability and isEnabled checks run fresh every call so
 * auth changes (e.g. /login) take effect immediately.
 */
export async function getCommands(cwd: string): Promise<Command[]> {
  ensureDynamicSkillsInvalidationSubscribed()
  const allCommands = await loadAllCommands(cwd)

  // Get dynamic skills discovered during file operations
  const dynamicSkills = getDynamicSkills()

  // Build base commands without dynamic skills
  const baseCommands = allCommands.filter(
    _ => meetsAvailabilityRequirement(_) && isCommandEnabled(_),
  )

  // densable 2.1.228 #12 — re-apply Vyn after dynamic skill merge so a late
  // synced skill still cannot shadow local/plugin names.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { applySyncedSkillShadowFilter } =
    require('./skills/syncedSkillsHarden.js') as typeof import('./skills/syncedSkillsHarden.js')

  if (dynamicSkills.length === 0) {
    const withRegistered = appendPluginRegisteredCommands(baseCommands)
    return finalizeCommandList(
      applySyncedSkillShadowFilter(
        withRegistered === baseCommands
          ? baseCommands
          : stripCollidingPluginAliases(withRegistered),
      ),
    )
  }

  // Dedupe dynamic skills - only add if not already present
  const baseCommandNames = new Set(baseCommands.map(c => c.name))
  const uniqueDynamicSkills = dynamicSkills.filter(
    s =>
      !baseCommandNames.has(s.name) &&
      meetsAvailabilityRequirement(s) &&
      isCommandEnabled(s),
  )

  if (uniqueDynamicSkills.length === 0) {
    // Re-run Hxb so session interactivity changes after load still yield
    // help/feedback claims for plugin aliases (loadAllCommands is memoized).
    return finalizeCommandList(
      applySyncedSkillShadowFilter(
        stripCollidingPluginAliases(
          appendPluginRegisteredCommands(baseCommands),
        ),
      ),
    )
  }

  // Insert dynamic skills after plugin skills but before built-in commands
  const builtInNames = new Set(COMMANDS().map(c => c.name))
  const insertIndex = baseCommands.findIndex(c => builtInNames.has(c.name))

  if (insertIndex === -1) {
    return finalizeCommandList(
      applySyncedSkillShadowFilter(
        stripCollidingPluginAliases(
          appendPluginRegisteredCommands([
            ...baseCommands,
            ...uniqueDynamicSkills,
          ]),
        ),
      ),
    )
  }

  return finalizeCommandList(
    applySyncedSkillShadowFilter(
      stripCollidingPluginAliases(
        appendPluginRegisteredCommands([
          ...baseCommands.slice(0, insertIndex),
          ...uniqueDynamicSkills,
          ...baseCommands.slice(insertIndex),
        ]),
      ),
    ),
  )
}

/**
 * Clears only the memoization caches for commands, WITHOUT clearing skill caches.
 * Use this when dynamic skills are added to invalidate cached command lists.
 */
export function clearCommandMemoizationCaches(): void {
  // Built-in list is memoized once; clear so dual-reg (fork/subtask vs gwd)
  // and other env/settings-gated built-ins re-evaluate after /clear / plugin
  // reloads. densable re-reads CP() when command lists are rebuilt.
  COMMANDS.cache?.clear?.()
  builtInCommandNames.cache?.clear?.()
  loadAllCommands.cache?.clear?.()
  getSkillToolCommands.cache?.clear?.()
  getSlashCommandToolSkills.cache?.clear?.()
  // getSkillIndex in skillSearch/localSearch.ts is a separate memoization layer
  // built ON TOP of getSkillToolCommands/getCommands. Clearing only the inner
  // caches is a no-op for the outer — lodash memoize returns the cached result
  // without ever reaching the cleared inners. Must clear it explicitly.
  clearSkillIndexCache?.()
}

export function clearCommandsCache(): void {
  clearCommandMemoizationCaches()
  clearPluginCommandCache()
  clearPluginSkillsCache()
  clearSkillCaches()
}

/**
 * Filter AppState.mcp.commands to MCP-provided skills (prompt-type,
 * model-invocable, loaded from MCP). These live outside getCommands() so
 * callers that need MCP skills in their skill index thread them through
 * separately.
 */
export function getMcpSkillCommands(
  mcpCommands: readonly Command[],
): readonly Command[] {
  if (feature('MCP_SKILLS')) {
    return mcpCommands.filter(
      cmd =>
        cmd.type === 'prompt' &&
        cmd.loadedFrom === 'mcp' &&
        !cmd.disableModelInvocation,
    )
  }
  return []
}

/**
 * densable `xMn(e, n, r)` merge: local SkillTool commands + Eae() memory-store
 * + MCP skills. Default allowlist is gold `Z$()` when `n === undefined`.
 */
export async function mergeSkillToolCommands(
  mcpCommands: readonly Command[] = [],
  allowlist?: readonly string[],
): Promise<{ merged: Command[]; included: Command[] }> {
  const cwd = getCwd()
  const local = await getSkillToolCommands(cwd)
  const memory = invocableMemoryStoreSkillCommands()
  const mcp = getMcpSkillCommands(mcpCommands)
  const merged =
    mcp.length > 0
      ? uniqBy([...local, ...memory, ...mcp], 'name')
      : uniqBy([...local, ...memory], 'name')
  const included = filterCommandsBySkillAllowlist(
    merged,
    allowlist === undefined ? sessionSkillAllowlist() : allowlist,
  )
  return { merged, included }
}

type HostCommandsState = {
  dynamicSkillsInvalidationSubscribed: boolean
}

const hostCommandsSlot = new HostSlot<HostCommandsState>(() => ({
  dynamicSkillsInvalidationSubscribed: false,
}))

function ensureDynamicSkillsInvalidationSubscribed(): void {
  const state = hostCommandsSlot.of(getBootstrapSessionHost())
  if (state.dynamicSkillsInvalidationSubscribed) return
  state.dynamicSkillsInvalidationSubscribed = true
  onDynamicSkillsLoaded(() => {
    getSkillToolCommands.cache?.clear?.()
    getSlashCommandToolSkills.cache?.clear?.()
    clearSkillIndexCache?.()
  })
}

// SkillTool shows ALL prompt-based commands that the model can invoke
// This includes both skills (from /skills/) and commands (from /commands/)
// Official Lqe densable — skillOverrides / disableBundledSkills may hide items.
export const getSkillToolCommands = memoizePerHost(
  async (cwd: string): Promise<Command[]> => {
    ensureDynamicSkillsInvalidationSubscribed()
    const allCommands = await getCommands(cwd)
    let skillOverrides:
      | Readonly<
          Record<
            string,
            | 'on'
            | 'name-only'
            | 'user-invocable-only'
            | 'off'
            | 'model-invocable'
          >
        >
      | undefined
    let settingsDisableBundledSkills: boolean | undefined
    try {
      const { getInitialSettings } = await import(
        './utils/settings/settings.js'
      )
      const settings = getInitialSettings()
      skillOverrides = settings.skillOverrides
      settingsDisableBundledSkills = settings.disableBundledSkills
    } catch {
      // Settings optional.
    }
    const { isSkillModelListable } = await import(
      './utils/residualFinalEnvGates.js'
    )
    return allCommands.filter(cmd =>
      isSkillModelListable(cmd, {
        skillOverrides,
        settingsDisableBundledSkills,
      }),
    )
  },
)

// Filters commands to include only skills. Skills are commands that provide
// specialized capabilities for the model to use. They are identified by
// loadedFrom being 'skills', 'plugin', or 'bundled', or having disableModelInvocation set.
export const getSlashCommandToolSkills = memoizePerHost(
  async (cwd: string): Promise<Command[]> => {
    ensureDynamicSkillsInvalidationSubscribed()
    try {
      const allCommands = await getCommands(cwd)
      return allCommands.filter(
        cmd =>
          cmd.type === 'prompt' &&
          cmd.source !== 'builtin' &&
          (cmd.hasUserSpecifiedDescription || cmd.whenToUse) &&
          (cmd.loadedFrom === 'skills' ||
            cmd.loadedFrom === 'plugin' ||
            cmd.loadedFrom === 'bundled' ||
            cmd.disableModelInvocation),
      )
    } catch (error) {
      logError(toError(error))
      // Return empty array rather than throwing - skills are non-critical
      // This prevents skill loading failures from breaking the entire system
      logForDebugging('Returning empty skills array due to load failure')
      return []
    }
  },
)

/**
 * Commands that are safe to use in remote mode (--remote).
 * These only affect local TUI state and don't depend on local filesystem,
 * git, shell, IDE, MCP, or other local execution context.
 *
 * Used in two places:
 * 1. Pre-filtering commands in main.tsx before REPL renders (prevents race with CCR init)
 * 2. Preserving local-only commands in REPL's handleRemoteInit after CCR filters
 */
export const REMOTE_SAFE_COMMANDS: Set<Command> = new Set([
  session, // Shows QR code / URL for remote session
  exit, // Exit the TUI
  clear, // Clear screen
  help, // Show help
  theme, // Change terminal theme
  color, // Change agent color
  vim, // Toggle vim mode
  usage, // Show session cost, plan usage, and activity stats (/cost and /stats are aliases)
  copy, // Copy last message
  btw, // Quick note
  feedback, // Send feedback
  bug,
  plan, // Plan mode toggle
  proactive, // Toggle proactive mode
  keybindings, // Keybinding management
  statusline, // Status line toggle
  stickers, // Stickers
  mobile, // Mobile QR code
  cloudPlugins, // Official 2.1.331 Nus (`P_t`)
  pauseMemory, // Official 2.1.331 Nus (`GMt`)
  powerup, // Official 2.1.331 Nus (`oIt`)
  wellbeing, // Official 2.1.331 Nus (`lLt`)
])

/**
 * Builtin commands of type 'local' that ARE safe to execute when received
 * over the Remote Control bridge. These produce text output that streams
 * back to the mobile/web client and have no terminal-only side effects.
 *
 * 'local-jsx' commands are blocked by type (they render Ink UI) and
 * 'prompt' commands are allowed by type (they expand to text sent to the
 * model) — this set only gates 'local' commands.
 *
 * When adding a new 'local' command that should work from mobile, add it
 * here. Default is blocked.
 */
export const BRIDGE_SAFE_COMMANDS: Set<Command> = new Set(
  [
    compact, // Shrink context — useful mid-session from a phone
    clear, // Wipe transcript
    usage, // Show session cost (/cost alias)
    summary, // Summarize conversation
    releaseNotes, // Show changelog
    files, // List tracked files
    stopNonInteractive, // Official 2.1.331 Acr (`Xuo`) — stop bg session from bridge
  ].filter((c): c is Command => c !== null),
)

/**
 * Whether a slash command is safe to execute when its input arrived over the
 * Remote Control bridge (mobile/web client).
 *
 * PR #19134 blanket-blocked all slash commands from bridge inbound because
 * `/model` from iOS was popping the local Ink picker. This predicate relaxes
 * that with an explicit allowlist: 'prompt' commands (skills) expand to text
 * and are safe by construction; 'local' commands need an explicit opt-in via
 * BRIDGE_SAFE_COMMANDS; 'local-jsx' commands render Ink UI and stay blocked.
 */
export function isBridgeSafeCommand(cmd: Command): boolean {
  if (cmd.type === 'local-jsx') return cmd.bridgeSafe === true
  if (cmd.type === 'prompt') return true
  return cmd.bridgeSafe === true || BRIDGE_SAFE_COMMANDS.has(cmd)
}

export function getBridgeCommandSafety(
  cmd: Command,
  args: string,
): { ok: true } | { ok: false; reason?: string } {
  if (!isBridgeSafeCommand(cmd)) return { ok: false }
  const reason = cmd.getBridgeInvocationError?.(args)
  return reason ? { ok: false, reason } : { ok: true }
}

/**
 * Filter commands to only include those safe for remote mode.
 * Used to pre-filter commands when rendering the REPL in --remote mode,
 * preventing local-only commands from being briefly available before
 * the CCR init message arrives.
 */
export function filterCommandsForRemoteMode(commands: Command[]): Command[] {
  return commands.filter(cmd => REMOTE_SAFE_COMMANDS.has(cmd))
}

export function findCommand(
  commandName: string,
  commands: Command[],
): Command | undefined {
  return commands.find(
    _ =>
      _.name === commandName ||
      getCommandName(_) === commandName ||
      _.aliases?.includes(commandName),
  )
}

export function hasCommand(commandName: string, commands: Command[]): boolean {
  return findCommand(commandName, commands) !== undefined
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ASCII-range check for mYe comparator
const ASCII_NAME_RE = /^[\x00-\x7f]*$/

/**
 * Official `mYe` (2.1.293 #330) — sort ASCII names before non-ASCII names.
 */
export function compareAsciiFirst(a: string, b: string): number {
  const aAscii = ASCII_NAME_RE.test(a)
  if (aAscii !== ASCII_NAME_RE.test(b)) return aAscii ? -1 : 1
  if (aAscii) return a.localeCompare(b)
  if (a === b) return 0
  return a < b ? -1 : 1
}

export function getCommand(commandName: string, commands: Command[]): Command {
  const command = findCommand(commandName, commands)
  if (!command) {
    throw ReferenceError(
      `Command ${commandName} not found. Available commands: ${commands
        .map(_ => {
          const name = getCommandName(_)
          return _.aliases ? `${name} (aliases: ${_.aliases.join(', ')})` : name
        })
        .sort(compareAsciiFirst)
        .join(', ')}`,
    )
  }

  return command
}

/**
 * Formats a command's description with its source annotation for user-facing UI.
 * Use this in typeahead, help screens, and other places where users need to see
 * where a command comes from.
 *
 * For model-facing prompts (like SkillTool), use cmd.description directly.
 */
export function formatDescriptionWithSource(cmd: Command): string {
  if (cmd.type !== 'prompt') {
    return cmd.description
  }

  if (cmd.kind === 'workflow') {
    return `${cmd.description} (dynamic workflow)`
  }

  // densable 2.1.228 #12 — description already carries `[claude.ai sync]` via $vr
  if (cmd.loadedFrom === 'syncedSkills') {
    return cmd.description
  }

  if (cmd.source === 'plugin') {
    const pluginName = cmd.pluginInfo?.pluginManifest.name
    if (pluginName) {
      return `(${pluginName}) ${cmd.description}`
    }
    return `${cmd.description} (plugin)`
  }

  // densable q9e
  if (
    cmd.source === 'builtin' ||
    cmd.source === 'mcp' ||
    cmd.source === 'memoryStore' ||
    cmd.source === 'bundled'
  ) {
    return cmd.description
  }

  return `${cmd.description} (${getSettingSourceName(cmd.source)})`
}

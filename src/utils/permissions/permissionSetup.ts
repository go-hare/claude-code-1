import { feature } from 'bun:bundle'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import {
  getAdditionalDirectoriesForClaudeMd,
  getIsNonInteractiveSession,
  getOriginalCwd,
  handleAutoModeTransition,
  handlePlanModeTransition,
  setAdditionalDirectoriesForClaudeMd,
  setHasExitedPlanMode,
  setNeedsAutoModeExitAttachment,
} from '../../bootstrap/state.js'
import type {
  ToolPermissionContext,
  ToolPermissionRulesBySource,
} from '../../Tool.js'
import { getCwd } from '../cwd.js'
import { isEnvTruthy } from '../envUtils.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import type { SettingSource } from '../settings/constants.js'
import {
  getEnabledSettingSources,
  isSettingSourceEnabled,
  SETTING_SOURCES,
} from '../settings/constants.js'
import { isAdminManagedPolicyOrigin } from '../forceLoginMethod.js'
import {
  canTrustAdminPolicyCascade,
  getPolicySettingsOrigin,
  getSettings_DEPRECATED,
  getSettingsFilePathForSource,
  getSettingsForSource,
  getUseAutoModeDuringPlan,
  hasAutoModeOptIn,
} from '../settings/settings.js'
import {
  isExternalPermissionMode,
  isModeBlockedByHeldToAuto,
  type PermissionMode,
  permissionModeFromString,
  toExternalPermissionMode,
} from './PermissionMode.js'
import { isAutoDefaultLaunchEnabled } from '../../services/mcp/vscodeIdeBridgeCallbacks.js'
import { planHarborWillowAutoFallback } from './autoModeHarborWillow.js'
import { isBridgeChildAutoDefaultEnabled } from '../residualFinalEnvGates.js'
import {
  applyDenyInsteadOfPrompting,
  clearCommandScopedAllowRules,
} from './ruleMatching.js'
import { applyPermissionRulesToPermissionContext } from './rulePersistence.js'
import { settingsHaveBlockReadsOutsideWorkingDirectories } from './outsideReads.js'
import { emitPermissionRecheck } from './permissionRecheck.js'
import { loadAllPermissionRulesFromDisk } from './permissionsLoader.js'
import {
  collectUngatedAdditionalDirectories,
  getProjectGrantsGates,
} from './projectGrantsGate.js'

/* eslint-disable @typescript-eslint/no-require-imports */
const autoModeStateModule = feature('TRANSCRIPT_CLASSIFIER')
  ? (require('./autoModeState.js') as typeof import('./autoModeState.js'))
  : null

import { expandPath } from '../path.js'
import {
  pathInWorkingPath,
  settingsHaveBlockWritesOutsideWorkingDirectories,
} from './filesystem.js'
import {
  checkSecurityRestrictionGate,
  checkStatsigFeatureGate_CACHED_MAY_BE_STALE,
  getApiBaseUrlHost,
  getDynamicConfig_BLOCKS_ON_INIT,
  getFeatureValue_CACHED_MAY_BE_STALE,
  getFeatureValueWithSource,
} from 'src/services/analytics/growthbook.js'
import {
  addDirHelpMessage,
  validateDirectoryForWorkspace,
} from '../addDirValidation.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { ENTER_WORKTREE_TOOL_NAME } from 'src/tools/EnterWorktreeTool/constants.js'
import { EXIT_WORKTREE_TOOL_NAME } from 'src/tools/ExitWorktreeTool/constants.js'
import { SYNTHETIC_OUTPUT_TOOL_NAME } from 'src/tools/SyntheticOutputTool/SyntheticOutputTool.js'
/* eslint-enable @typescript-eslint/no-require-imports */
import { POWERSHELL_TOOL_NAME } from 'src/tools/PowerShellTool/toolName.js'
import {
  restrictedAlwaysCodeRunningNames,
  restrictedDenyToolNames,
  restrictedNamedKeepSet,
  RESTRICTED_BYPASS_REFUSE,
} from '../restricted.js'
import {
  getAllBaseTools,
  getToolsForDefaultPreset,
  parseToolPreset,
} from '../../tools.js'
import {
  getFsImplementation,
  safeResolvePath,
} from '../../utils/fsOperations.js'
import { modelSupportsAutoMode, providerSupportsAutoMode } from '../betas.js'
import { modelSupportsAutoModeClassifier } from '../model/modelFacts.js'
import { isBgSession } from '../concurrentSessions.js'
import { getGlobalConfig } from '../config.js'
import { logForDebugging } from '../debug.js'
import { gracefulShutdown } from '../gracefulShutdown.js'
import { getMainLoopModel } from '../model/model.js'
import { getAPIProvider } from '../model/providers.js'
import {
  CROSS_PLATFORM_CODE_EXEC,
  DANGEROUS_BASH_PATTERNS,
} from './dangerousPatterns.js'
import type {
  PermissionRule,
  PermissionRuleSource,
  PermissionRuleValue,
} from './PermissionRule.js'
import {
  type AdditionalWorkingDirectory,
  applyPermissionUpdate,
} from './PermissionUpdate.js'
import type { PermissionUpdateDestination } from './PermissionUpdateSchema.js'
import {
  normalizeLegacyToolName,
  parseDisallowedToolListFromCLI,
  permissionRuleValueFromString,
  permissionRuleValueToString,
} from './permissionRuleParser.js'
import {
  matchesWildcardBroadPrefix,
  normalizeBroadRuleContent,
} from './broadRuleFilter.js'

/**
 * Checks if a Bash permission rule is dangerous for auto mode.
 * A rule is dangerous if it would auto-allow commands that execute arbitrary code,
 * bypassing the classifier's safety evaluation.
 *
 * Dangerous patterns:
 * 1. Tool-level allow (Bash with no ruleContent) - allows ALL commands
 * 2. Prefix rules for script interpreters (python:*, node:*, etc.)
 * 3. Wildcard rules matching interpreters (python*, node*, etc.)
 */
export function isDangerousBashPermission(
  toolName: string,
  ruleContent: string | undefined,
): boolean {
  // Only check Bash rules
  if (toolName !== BASH_TOOL_NAME) {
    return false
  }

  // Tool-level allow (Bash with no content, or Bash(*)) - allows ALL commands
  if (ruleContent === undefined || ruleContent === '') {
    return true
  }

  const content = normalizeBroadRuleContent(ruleContent)

  // Standalone wildcard (*) matches everything
  if (content === '*') {
    return true
  }

  // Official 2.1.327 (#506): wildcard rules with path/version prefixes or
  // package runners like `pnpm dlx *` or `/usr/bin/npm run:*` are broad.
  if (matchesWildcardBroadPrefix(ruleContent, DANGEROUS_BASH_PATTERNS)) {
    return true
  }

  // Check for dangerous patterns with prefix syntax (e.g., "python:*")
  // or wildcard syntax (e.g., "python*")
  for (const pattern of DANGEROUS_BASH_PATTERNS) {
    const lowerPattern = pattern.toLowerCase()

    // Exact match to the pattern itself (e.g., "python" as a rule)
    if (content === lowerPattern) {
      return true
    }

    // Prefix syntax: "python:*" allows any python command
    if (content === `${lowerPattern}:*`) {
      return true
    }

    // Wildcard at end: "python*" matches python, python3, etc.
    if (content === `${lowerPattern}*`) {
      return true
    }

    // Wildcard with space: "python *" would match "python script.py"
    if (content === `${lowerPattern} *`) {
      return true
    }

    // Check for patterns like "python -*" which would match "python -c 'code'"
    if (content.startsWith(`${lowerPattern} -`) && content.endsWith('*')) {
      return true
    }
  }

  return false
}

/**
 * Checks if a PowerShell permission rule is dangerous for auto mode.
 * A rule is dangerous if it would auto-allow commands that execute arbitrary
 * code (nested shells, Invoke-Expression, Start-Process, etc.), bypassing the
 * classifier's safety evaluation.
 *
 * PowerShell is case-insensitive, so rule content is lowercased before matching.
 */
export function isDangerousPowerShellPermission(
  toolName: string,
  ruleContent: string | undefined,
): boolean {
  if (toolName !== POWERSHELL_TOOL_NAME) {
    return false
  }

  // Tool-level allow (PowerShell with no content, or PowerShell(*)) - allows ALL commands
  if (ruleContent === undefined || ruleContent === '') {
    return true
  }

  const content = normalizeBroadRuleContent(ruleContent)

  // Standalone wildcard (*) matches everything
  if (content === '*') {
    return true
  }

  // Official 2.1.327 (#506): wildcard rules with path/version prefixes or
  // package runners like `pnpm dlx *` or `/usr/bin/npm run:*` are broad.
  // PS-specific cmdlet names. CROSS_PLATFORM_CODE_EXEC is shared with bash.
  const patterns: readonly string[] = [
    ...CROSS_PLATFORM_CODE_EXEC,
    // Nested PS + shells launchable from PS
    'pwsh',
    'powershell',
    'cmd',
    'wsl',
    // String/scriptblock evaluators
    'iex',
    'invoke-expression',
    'icm',
    'invoke-command',
    // Process spawners
    'start-process',
    'saps',
    'start',
    'start-job',
    'sajb',
    'start-threadjob', // bundled PS 6.1+; takes -ScriptBlock like Start-Job
    // Event/session code exec
    'register-objectevent',
    'register-engineevent',
    'register-wmievent',
    'register-scheduledjob',
    'new-pssession',
    'nsn', // alias
    'enter-pssession',
    'etsn', // alias
    // .NET escape hatches
    'add-type', // Add-Type -TypeDefinition '<C#>' → P/Invoke
    'new-object', // New-Object -ComObject WScript.Shell → .Run()
  ]

  if (matchesWildcardBroadPrefix(ruleContent, patterns)) {
    return true
  }

  for (const pattern of patterns) {
    // patterns stored lowercase; content lowercased above
    if (content === pattern) return true
    if (content === `${pattern}:*`) return true
    if (content === `${pattern}*`) return true
    if (content === `${pattern} *`) return true
    if (content.startsWith(`${pattern} -`) && content.endsWith('*')) return true
    // .exe — goes on the FIRST word. `python` → `python.exe`.
    // `npm run` → `npm.exe run` (npm.exe is the real Windows binary name).
    // A rule like `PowerShell(npm.exe run:*)` needs to match `npm run`.
    const sp = pattern.indexOf(' ')
    const exe =
      sp === -1
        ? `${pattern}.exe`
        : `${pattern.slice(0, sp)}.exe${pattern.slice(sp)}`
    if (content === exe) return true
    if (content === `${exe}:*`) return true
    if (content === `${exe}*`) return true
    if (content === `${exe} *`) return true
    if (content.startsWith(`${exe} -`) && content.endsWith('*')) return true
  }
  return false
}

/**
 * Checks if an Agent (sub-agent) permission rule is dangerous for auto mode.
 * Any Agent allow rule would auto-approve sub-agent spawns before the auto mode classifier
 * can evaluate the sub-agent's prompt, defeating delegation attack prevention.
 */
export function isDangerousTaskPermission(
  toolName: string,
  _ruleContent: string | undefined,
): boolean {
  return normalizeLegacyToolName(toolName) === AGENT_TOOL_NAME
}

function formatPermissionSource(source: PermissionRuleSource): string {
  if ((SETTING_SOURCES as readonly string[]).includes(source)) {
    const filePath = getSettingsFilePathForSource(source as SettingSource)
    if (filePath) {
      const relativePath = relative(getCwd(), filePath)
      return relativePath.length < filePath.length ? relativePath : filePath
    }
  }
  return source
}

export type DangerousPermissionInfo = {
  ruleValue: PermissionRuleValue
  source: PermissionRuleSource
  /** The permission rule formatted for display, e.g. "Bash(*)" or "Bash(python:*)" */
  ruleDisplay: string
  /** The source formatted for display, e.g. a file path or "--allowed-tools" */
  sourceDisplay: string
}

/**
 * Checks if a permission rule is dangerous for auto mode.
 * A rule is dangerous if it would auto-allow actions before the auto mode classifier
 * can evaluate them, bypassing safety checks.
 */
function isDangerousClassifierPermission(
  toolName: string,
  ruleContent: string | undefined,
): boolean {
  if (process.env.USER_TYPE === 'ant') {
    // Tmux send-keys executes arbitrary shell, bypassing the classifier same as Bash(*)
    if (toolName === 'Tmux') return true
  }
  return (
    isDangerousBashPermission(toolName, ruleContent) ||
    isDangerousPowerShellPermission(toolName, ruleContent) ||
    isDangerousTaskPermission(toolName, ruleContent)
  )
}

/**
 * Finds all dangerous permissions from rules loaded from disk and CLI arguments.
 * Returns structured info about each dangerous permission found.
 *
 * Checks Bash permissions (wildcard/interpreter patterns), PowerShell permissions
 * (wildcard/iex/Start-Process patterns), and Agent permissions (any allow rule
 * bypasses the classifier's sub-agent evaluation).
 */
export function findDangerousClassifierPermissions(
  rules: PermissionRule[],
  cliAllowedTools: string[],
): DangerousPermissionInfo[] {
  const dangerous: DangerousPermissionInfo[] = []

  // Check rules loaded from settings
  for (const rule of rules) {
    if (
      rule.ruleBehavior === 'allow' &&
      isDangerousClassifierPermission(
        rule.ruleValue.toolName,
        rule.ruleValue.ruleContent,
      )
    ) {
      const ruleString = rule.ruleValue.ruleContent
        ? `${rule.ruleValue.toolName}(${rule.ruleValue.ruleContent})`
        : `${rule.ruleValue.toolName}(*)`
      dangerous.push({
        ruleValue: rule.ruleValue,
        source: rule.source,
        ruleDisplay: ruleString,
        sourceDisplay: formatPermissionSource(rule.source),
      })
    }
  }

  // Check CLI --allowed-tools arguments
  for (const toolSpec of cliAllowedTools) {
    // Parse tool spec: "Bash" or "Bash(pattern)" or "Agent" or "Agent(subagent_type)"
    const match = toolSpec.match(/^([^(]+)(?:\(([^)]*)\))?$/)
    if (match) {
      const toolName = match[1]!.trim()
      const ruleContent = match[2]?.trim()

      if (isDangerousClassifierPermission(toolName, ruleContent)) {
        dangerous.push({
          ruleValue: { toolName, ruleContent },
          source: 'cliArg',
          ruleDisplay: ruleContent ? toolSpec : `${toolName}(*)`,
          sourceDisplay: '--allowed-tools',
        })
      }
    }
  }

  return dangerous
}

/**
 * Checks if a Bash allow rule is overly broad (equivalent to YOLO mode).
 * Returns true for tool-level Bash allow rules with no content restriction,
 * which auto-allow every bash command.
 *
 * Matches: Bash, Bash(*), Bash() — all parse to { toolName: 'Bash' } with no ruleContent.
 */
export function isOverlyBroadBashAllowRule(
  ruleValue: PermissionRuleValue,
): boolean {
  return (
    ruleValue.toolName === BASH_TOOL_NAME && ruleValue.ruleContent === undefined
  )
}

/**
 * PowerShell equivalent of isOverlyBroadBashAllowRule.
 *
 * Matches: PowerShell, PowerShell(*), PowerShell() — all parse to
 * { toolName: 'PowerShell' } with no ruleContent.
 */
export function isOverlyBroadPowerShellAllowRule(
  ruleValue: PermissionRuleValue,
): boolean {
  return (
    ruleValue.toolName === POWERSHELL_TOOL_NAME &&
    ruleValue.ruleContent === undefined
  )
}

/**
 * Finds all overly broad Bash allow rules from settings and CLI arguments.
 * An overly broad rule allows ALL bash commands (e.g., Bash or Bash(*)),
 * which is effectively equivalent to YOLO/bypass-permissions mode.
 */
export function findOverlyBroadBashPermissions(
  rules: PermissionRule[],
  cliAllowedTools: string[],
): DangerousPermissionInfo[] {
  const overlyBroad: DangerousPermissionInfo[] = []

  for (const rule of rules) {
    if (
      rule.ruleBehavior === 'allow' &&
      isOverlyBroadBashAllowRule(rule.ruleValue)
    ) {
      overlyBroad.push({
        ruleValue: rule.ruleValue,
        source: rule.source,
        ruleDisplay: `${BASH_TOOL_NAME}(*)`,
        sourceDisplay: formatPermissionSource(rule.source),
      })
    }
  }

  for (const toolSpec of cliAllowedTools) {
    const parsed = permissionRuleValueFromString(toolSpec)
    if (isOverlyBroadBashAllowRule(parsed)) {
      overlyBroad.push({
        ruleValue: parsed,
        source: 'cliArg',
        ruleDisplay: `${BASH_TOOL_NAME}(*)`,
        sourceDisplay: '--allowed-tools',
      })
    }
  }

  return overlyBroad
}

/**
 * PowerShell equivalent of findOverlyBroadBashPermissions.
 */
export function findOverlyBroadPowerShellPermissions(
  rules: PermissionRule[],
  cliAllowedTools: string[],
): DangerousPermissionInfo[] {
  const overlyBroad: DangerousPermissionInfo[] = []

  for (const rule of rules) {
    if (
      rule.ruleBehavior === 'allow' &&
      isOverlyBroadPowerShellAllowRule(rule.ruleValue)
    ) {
      overlyBroad.push({
        ruleValue: rule.ruleValue,
        source: rule.source,
        ruleDisplay: `${POWERSHELL_TOOL_NAME}(*)`,
        sourceDisplay: formatPermissionSource(rule.source),
      })
    }
  }

  for (const toolSpec of cliAllowedTools) {
    const parsed = permissionRuleValueFromString(toolSpec)
    if (isOverlyBroadPowerShellAllowRule(parsed)) {
      overlyBroad.push({
        ruleValue: parsed,
        source: 'cliArg',
        ruleDisplay: `${POWERSHELL_TOOL_NAME}(*)`,
        sourceDisplay: '--allowed-tools',
      })
    }
  }

  return overlyBroad
}

/**
 * Type guard to check if a PermissionRuleSource is a valid PermissionUpdateDestination.
 * Sources like 'flagSettings', 'policySettings', and 'command' are not valid destinations.
 */
function isPermissionUpdateDestination(
  source: PermissionRuleSource,
): source is PermissionUpdateDestination {
  return [
    'userSettings',
    'projectSettings',
    'localSettings',
    'session',
    'cliArg',
  ].includes(source)
}

/**
 * Removes dangerous permissions from the in-memory context, and optionally
 * persists the removal to settings files on disk.
 */
export function removeDangerousPermissions(
  context: ToolPermissionContext,
  dangerousPermissions: DangerousPermissionInfo[],
): ToolPermissionContext {
  // Group dangerous rules by their source (destination for updates)
  const rulesBySource = new Map<
    PermissionUpdateDestination,
    PermissionRuleValue[]
  >()
  for (const perm of dangerousPermissions) {
    // Skip sources that can't be persisted (flagSettings, policySettings, command)
    if (!isPermissionUpdateDestination(perm.source)) {
      continue
    }
    const destination = perm.source
    const existing = rulesBySource.get(destination) || []
    existing.push(perm.ruleValue)
    rulesBySource.set(destination, existing)
  }

  let updatedContext = context
  for (const [destination, rules] of rulesBySource) {
    updatedContext = applyPermissionUpdate(updatedContext, {
      type: 'removeRules' as const,
      rules,
      behavior: 'allow' as const,
      destination,
    })
  }

  return updatedContext
}

/**
 * Prepares a ToolPermissionContext for auto mode by stripping
 * dangerous permissions that would bypass the classifier.
 * Returns the cleaned context (with mode unchanged — caller sets the mode).
 */
export function stripDangerousPermissionsForAutoMode(
  context: ToolPermissionContext,
): ToolPermissionContext {
  const rules: PermissionRule[] = []
  for (const [source, ruleStrings] of Object.entries(
    context.alwaysAllowRules,
  )) {
    if (!ruleStrings) {
      continue
    }
    for (const ruleString of ruleStrings) {
      const ruleValue = permissionRuleValueFromString(ruleString)
      rules.push({
        source: source as PermissionRuleSource,
        ruleBehavior: 'allow',
        ruleValue,
      })
    }
  }
  const dangerousPermissions = findDangerousClassifierPermissions(rules, [])
  if (dangerousPermissions.length === 0) {
    return {
      ...context,
      strippedDangerousRules: context.strippedDangerousRules ?? {},
    }
  }
  for (const permission of dangerousPermissions) {
    logForDebugging(
      `Ignoring dangerous permission ${permission.ruleDisplay} from ${permission.sourceDisplay} (bypasses classifier)`,
    )
  }
  // Mirror removeDangerousPermissions' source filter so stash == what was actually removed.
  const stripped: ToolPermissionRulesBySource = {}
  for (const perm of dangerousPermissions) {
    if (!isPermissionUpdateDestination(perm.source)) continue
    ;(stripped[perm.source] ??= []).push(
      permissionRuleValueToString(perm.ruleValue),
    )
  }
  return {
    ...removeDangerousPermissions(context, dangerousPermissions),
    strippedDangerousRules: stripped,
  }
}

/**
 * Restores dangerous allow rules previously stashed by
 * stripDangerousPermissionsForAutoMode. Called when leaving auto mode so that
 * the user's Bash(python:*), Agent(*), etc. rules work again in default mode.
 * Clears the stash so a second exit is a no-op.
 */
export function restoreDangerousPermissions(
  context: ToolPermissionContext,
): ToolPermissionContext {
  const stash = context.strippedDangerousRules
  if (!stash) {
    return context
  }
  let result = context
  for (const [source, ruleStrings] of Object.entries(stash)) {
    if (!ruleStrings || ruleStrings.length === 0) continue
    if (!isPermissionUpdateDestination(source as PermissionRuleSource)) continue
    result = applyPermissionUpdate(result, {
      type: 'addRules',
      rules: ruleStrings.map(permissionRuleValueFromString),
      behavior: 'allow',
      destination: source as PermissionUpdateDestination,
    })
  }
  return { ...result, strippedDangerousRules: undefined }
}

export { clearCommandScopedAllowRules }

/**
 * Official 2.1.328 (`AZt`, `chunk@288422663.js @583`):
 * Strip slash-command `allowed-tools` grants (`alwaysAllowRules.command` via
 * `clearCommandScopedAllowRules` / `FOe`, preserving `alwaysDenyRules.command`)
 * and set `pollEventDeliveryGuard: true` on the returned context.
 */
export function applyPollEventDeliveryGuard(
  context: ToolPermissionContext,
): ToolPermissionContext {
  const cleared = clearCommandScopedAllowRules(context)
  return cleared.pollEventDeliveryGuard === true
    ? cleared
    : { ...cleared, pollEventDeliveryGuard: true }
}

/** densable kick-out qLe trigger (inAuto only; plan+auto has no qLe) */
export const AUTO_GATE_DENIED_TRIGGER = 'auto_gate_denied'

/** densable ExitPlanMode / teu qLe trigger */
export const EXIT_PLAN_MODE_TRIGGER = 'exit_plan_mode'

/**
 * densable qLe — Kd("permission_mode_changed", {from_mode, to_mode, trigger?}).
 * xge 4th arg is the trigger (m0n "workflow_permission_prompt", Veu
 * "auto_default_nudge"). Kick-out / teu / ExitPlanMode call qLe directly.
 */
export function logPermissionModeChanged(
  fromMode: string,
  toMode: string,
  trigger?: string,
): void {
  if (fromMode === toMode) return
  logEvent('permission_mode_changed', {
    from_mode:
      fromMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    to_mode:
      toMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    ...(trigger
      ? {
          trigger:
            trigger as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        }
      : {}),
  })
}

/**
 * densable oHe — mode transition side-effects + qLe(trigger).
 * Centralises side-effects so that every activation path (CLI Shift+Tab,
 * SDK control messages, etc.) behaves identically.
 *
 * Currently handles:
 * - Plan mode enter/exit attachments (via handlePlanModeTransition)
 * - Auto mode activation: setAutoModeActive, stripDangerousPermissionsForAutoMode
 *
 * Returns the (possibly modified) context. Caller is responsible for setting
 * the mode on the returned context.
 *
 * @param fromMode The current permission mode
 * @param toMode The target permission mode
 * @param context The current tool permission context
 * @param trigger densable qLe trigger (xge 4th arg)
 */
export function transitionPermissionMode(
  fromMode: string,
  toMode: string,
  context: ToolPermissionContext,
  trigger?: string,
): ToolPermissionContext {
  // plan→plan (SDK set_permission_mode) would wrongly hit the leave branch below
  if (fromMode === toMode) return context

  logPermissionModeChanged(fromMode, toMode, trigger)
  handlePlanModeTransition(fromMode, toMode)
  handleAutoModeTransition(fromMode, toMode)

  if (fromMode === 'plan' && toMode !== 'plan') {
    setHasExitedPlanMode(true)
  }

  if (toMode === 'plan' && fromMode !== 'plan') {
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      return prepareContextForPlanMode(context)
    }
    return {
      ...context,
      prePlanMode: fromMode as PermissionMode,
    }
  }

  if (feature('TRANSCRIPT_CLASSIFIER')) {
    // Plan with auto active counts as using the classifier (for the leaving side).
    // isAutoModeActive() is the authoritative signal — prePlanMode/strippedDangerousRules
    // are unreliable proxies because auto can be deactivated mid-plan (non-opt-in
    // entry, transitionPlanAutoMode) while those fields remain set/unset.
    const fromUsesClassifier =
      fromMode === 'auto' ||
      (fromMode === 'plan' &&
        (autoModeStateModule?.isAutoModeActive() ?? false))
    const toUsesClassifier = toMode === 'auto' // plan entry handled above

    if (toUsesClassifier && !fromUsesClassifier) {
      if (!isAutoModeGateEnabled()) {
        throw new Error('Cannot transition to auto mode: gate is not enabled')
      }
      autoModeStateModule?.setAutoModeActive(true)
      context = stripDangerousPermissionsForAutoMode(context)
      const fallbackMode =
        fromMode !== 'auto' && fromMode !== 'plan' ? fromMode : 'default'
      void autoModeStateModule
        ?.checkManagedDisableAutoModeOnEntry({
          refreshManagedSettings: async () => {
            const [
              { refreshMdmSettings, setMdmSettingsCache },
              { isRetryableMdmUnreadCause },
              { resetSettingsCache },
            ] = await Promise.all([
              import('../settings/mdm/settings.js'),
              import('../settings/mdm/rawRead.js'),
              import('../settings/settingsCache.js'),
            ])
            const { mdm, hkcu } = await refreshMdmSettings()
            const hasRetryableMdmUnread =
              Object.keys(mdm.settings).length === 0 &&
              mdm.errors.some(
                e =>
                  e.severity !== 'warning' &&
                  isRetryableMdmUnreadCause(e.unreadCause),
              )
            if (!hasRetryableMdmUnread) {
              setMdmSettingsCache(mdm, hkcu)
            }
            resetSettingsCache()
          },
        })
        .then(async res => {
          if (!res?.disabled) return
          autoModeStateModule?.setAutoModeCircuitBroken(true)
          setNeedsAutoModeExitAttachment(true)
          const notice =
            res.reason ??
            'Auto mode has been disabled by your organization managed settings.'
          logForDebugging(`[auto-mode] ${notice}`, { level: 'warn' })
          try {
            const { getBootstrapSession } = await import('../sessionHost.js')
            const store = getBootstrapSession().engineStore.current as
              | {
                  setState?: (
                    updater: (
                      prev: Record<string, unknown>,
                    ) => Record<string, unknown>,
                  ) => void
                }
              | undefined
            if (store?.setState) {
              store.setState(prev => {
                const prevCtx = prev.toolPermissionContext as
                  | ToolPermissionContext
                  | undefined
                if (!prevCtx || prevCtx.mode !== 'auto') {
                  return prev
                }
                const restored = restoreDangerousPermissions({
                  ...prevCtx,
                  mode: fallbackMode as PermissionMode,
                  isAutoModeAvailable: false,
                })
                const prevNotifs = prev.notifications as
                  | {
                      current?: unknown
                      queue?: unknown[]
                      pinned?: unknown[]
                    }
                  | undefined
                const nextNotif = {
                  key: 'auto-mode-disabled-by-managed-settings',
                  text: notice,
                  color: 'warning',
                  priority: 'immediate',
                }
                return {
                  ...prev,
                  toolPermissionContext: restored,
                  ...(prevNotifs
                    ? {
                        notifications: {
                          ...prevNotifs,
                          current: prevNotifs.current ?? nextNotif,
                          queue: prevNotifs.current
                            ? [...(prevNotifs.queue ?? []), nextNotif]
                            : (prevNotifs.queue ?? []),
                        },
                      }
                    : {}),
                }
              })
            }
          } catch {
            // Non-store context (unit test or early bootstrap)
          }
        })
    } else if (fromUsesClassifier && !toUsesClassifier) {
      autoModeStateModule?.setAutoModeActive(false)
      setNeedsAutoModeExitAttachment(true)
      context = restoreDangerousPermissions(context)
    }
  }

  // Only spread if there's something to clear (preserves ref equality)
  if (fromMode === 'plan' && toMode !== 'plan' && context.prePlanMode) {
    return { ...context, prePlanMode: undefined }
  }

  return context
}

/**
 * Parse base tools specification from CLI
 * Handles both preset names (default, none) and custom tool lists
 */
export function parseBaseToolsFromCLI(baseTools: string[]): string[] {
  // Join all array elements and check if it's a single preset name
  const joinedInput = baseTools.join(' ').trim()
  const preset = parseToolPreset(joinedInput)

  if (preset) {
    return getToolsForDefaultPreset()
  }

  // Parse as a custom tool list using the same parsing logic as allowedTools/disallowedTools
  const parsedTools = parseToolListFromCLI(baseTools)

  return parsedTools
}

/** densable W — --tools provided, not a preset, keeps zero tools. */
export function isBuiltInToolsDisabledFromCli(
  baseToolsCli?: string[],
): boolean {
  if (!baseToolsCli || baseToolsCli.length === 0) return false
  const joined = baseToolsCli.join(' ').trim()
  if (parseToolPreset(joined)) return false
  // also treat preset: prefix like initializeToolPermissionContext
  if (baseToolsCli.some(t => t.startsWith('preset:'))) return false
  return parseBaseToolsFromCLI(baseToolsCli).length === 0
}

/**
 * Check if processPwd is a symlink that resolves to originalCwd
 */
function isSymlinkTo({
  processPwd,
  originalCwd,
}: {
  processPwd: string
  originalCwd: string
}): boolean {
  // Use safeResolvePath to check if processPwd is a symlink and get its resolved path
  const { resolvedPath: resolvedProcessPwd, isSymlink: isProcessPwdSymlink } =
    safeResolvePath(getFsImplementation(), processPwd)

  return isProcessPwdSymlink
    ? resolvedProcessPwd === resolve(originalCwd)
    : false
}

/**
 * Official `Ko` `d = Boolean(r||a||i)` — `fu` hydrates only when this is
 * false (or sdkUrl). Scrub early-return pins `true`.
 */
export function permissionModeSuppliedOnInvocationFromKo({
  permissionModeCli,
  dangerouslySkipPermissions,
  agentPermissionMode,
}: {
  permissionModeCli: string | undefined
  dangerouslySkipPermissions?: boolean
  agentPermissionMode?: string
}): boolean {
  if (isEnvTruthy(process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB)) {
    return true
  }
  return Boolean(
    dangerouslySkipPermissions || permissionModeCli || agentPermissionMode,
  )
}

/**
 * densable 2.1.227 iTu: CLAUDE_CODE_SUBPROCESS_ENV_SCRUB (allowed_non_write_users
 * hardening under claude-code-action) forces permission mode default so Bash is
 * not run under bypass/auto without explicit allowedTools. Notify only when a
 * non-default mode was requested (CLI flag, permission-mode, or agent frontmatter).
 *
 * Exported because `initialPermissionModeFromCLI` runs at startup before agent
 * definitions are loaded, so it can never supply `agentPermissionMode`. The
 * notification is not displayed until the initial-notification pass, by which
 * point the main-thread agent is resolved — that site fills in the agent term.
 */
export function subprocessEnvScrubNotification({
  permissionModeCli,
  inheritPermissionModeCli,
  dangerouslySkipPermissions,
  agentPermissionMode,
}: {
  permissionModeCli: string | undefined
  inheritPermissionModeCli?: string
  dangerouslySkipPermissions?: boolean
  agentPermissionMode?: string
}): string | undefined {
  if (!isEnvTruthy(process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB)) {
    return undefined
  }
  const requestedMode = permissionModeCli
    ? permissionModeFromString(permissionModeCli)
    : undefined
  const inheritedMode = inheritPermissionModeCli
    ? permissionModeFromString(inheritPermissionModeCli)
    : undefined
  const nonDefaultRequested =
    Boolean(dangerouslySkipPermissions) ||
    (requestedMode !== undefined && requestedMode !== 'default') ||
    (inheritedMode !== undefined && inheritedMode !== 'default') ||
    Boolean(agentPermissionMode && agentPermissionMode !== 'default')
  return nonDefaultRequested
    ? 'Permission mode forced to default — CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is set (allowed_non_write_users hardening). Declare allowedTools explicitly, or set CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=0 to opt out.'
    : undefined
}

/** Gold U3s / UGt — background worker bypass consent guard. */
export const BG_BYPASS_UNCONSENTED_MESSAGE =
  'bypass in a background worker needs consent recorded in your user settings — add "skipDangerousModePermissionPrompt": true to ~/.claude/settings.json (accepting the interactive disclaimer writes the same key, but that dialog is skipped while consent already exists in .claude/settings.local.json or via --settings, which does not count here). A launch with user settings off does not read that file: relaunch with them on'

export const BG_BYPASS_DOWNGRADED_NOTIFICATION = `Permission mode downgraded to default: ${BG_BYPASS_UNCONSENTED_MESSAGE}`

/** Gold $Rt — only policySettings or userSettings vouch for bypass in bg workers. */
export function hasVouchedSkipDangerousModePermissionPrompt(): boolean {
  return !!(
    getSettingsForSource('policySettings')?.skipDangerousModePermissionPrompt ||
    getSettingsForSource('userSettings')?.skipDangerousModePermissionPrompt
  )
}

/** Gold hKn — true when a bg worker asks for bypassPermissions without user/policy consent. */
export function isUnconsentedBgBypass(mode: PermissionMode): boolean {
  if (!isBgSession()) return false
  if (mode === 'bypassPermissions') {
    return (
      !hasVouchedSkipDangerousModePermissionPrompt() &&
      !getGlobalConfig().bypassPermissionsModeAccepted
    )
  }
  return false
}

/**
 * Safely convert CLI flags to a PermissionMode
 *
 * Official 2.1.196+: may return `fromAutoFallback` when auto was chosen as a
 * silent fallback (no explicit CLI/settings mode) via tengu_harbor_willow.
 */
export function initialPermissionModeFromCLI({
  permissionModeCli,
  inheritPermissionModeCli,
  dangerouslySkipPermissions,
  agentPermissionMode,
}: {
  permissionModeCli: string | undefined
  inheritPermissionModeCli?: string
  dangerouslySkipPermissions: boolean | undefined
  agentPermissionMode?: string
}): {
  mode: PermissionMode
  notification?: string
  fromAutoFallback?: boolean
  modeSuppliedOnInvocation: boolean
} {
  const modeSuppliedOnInvocation = permissionModeSuppliedOnInvocationFromKo({
    permissionModeCli,
    dangerouslySkipPermissions,
    agentPermissionMode,
  })
  // densable 2.1.227 iTu — see subprocessEnvScrubNotification. The forced mode
  // below is unconditional; only the notification depends on what was requested.
  if (isEnvTruthy(process.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB)) {
    const notification = subprocessEnvScrubNotification({
      permissionModeCli,
      inheritPermissionModeCli,
      dangerouslySkipPermissions,
      agentPermissionMode,
    })
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      autoModeStateModule?.setAutoModeFromFallback(false)
    }
    return {
      mode: 'default',
      notification,
      fromAutoFallback: false,
      modeSuppliedOnInvocation,
    }
  }

  const settings = getSettings_DEPRECATED() || {}

  // Check GrowthBook gate first - highest precedence
  const growthBookDisableBypassPermissionsMode =
    checkStatsigFeatureGate_CACHED_MAY_BE_STALE(
      'tengu_disable_bypass_permissions_mode',
    )

  // Then check settings - lower precedence
  const settingsDisableBypassPermissionsMode =
    settings.permissions?.disableBypassPermissionsMode === 'disable'

  // Statsig gate takes precedence over settings
  const disableBypassPermissionsMode =
    growthBookDisableBypassPermissionsMode ||
    settingsDisableBypassPermissionsMode

  // Sync circuit-breaker check (cached GB read). Prevents the
  // AutoModeOptInDialog from showing in showSetupScreens() when auto can't
  // actually be entered. autoModeFlagCli still carries intent through to
  // verifyAutoModeGateAccess, which notifies the user why.
  const autoModeCircuitBrokenSync = feature('TRANSCRIPT_CLASSIFIER')
    ? getAutoModeEnabledStateIfCached() === 'disabled'
    : false

  // Modes in order of priority
  const orderedModes: PermissionMode[] = []
  let notification: string | undefined

  if (dangerouslySkipPermissions) {
    if (isUnconsentedBgBypass('bypassPermissions')) {
      notification = BG_BYPASS_DOWNGRADED_NOTIFICATION
      orderedModes.push('default')
    } else {
      orderedModes.push('bypassPermissions')
    }
  }
  // 2.1.323 #2013: explicit `--permission-mode auto` or `defaultMode: auto`
  // must fall back to Manual (`default`) mode when auto mode is unavailable,
  // never falling through to a lower-priority more permissive mode.
  const autoModeUnavailableSync =
    autoModeCircuitBrokenSync ||
    isAutoModeDisabledBySettings() ||
    (feature('TRANSCRIPT_CLASSIFIER') ? false : true)

  if (permissionModeCli) {
    const parsedMode = permissionModeFromString(permissionModeCli)
    if (isUnconsentedBgBypass(parsedMode)) {
      notification = BG_BYPASS_DOWNGRADED_NOTIFICATION
      orderedModes.push('default')
    } else if (parsedMode === 'auto') {
      if (autoModeUnavailableSync) {
        logForDebugging(
          'auto mode unavailable (circuit breaker, disableAutoMode, or classifier disabled) — falling back to default',
          { level: 'warn' },
        )
        orderedModes.push('default')
      } else {
        orderedModes.push('auto')
      }
    } else {
      orderedModes.push(parsedMode)
    }
  }
  // gold inheritPermissionMode: parent session mode, only when nothing else configures one
  if (!permissionModeCli && inheritPermissionModeCli) {
    const inheritedParsed = permissionModeFromString(inheritPermissionModeCli)
    if (isUnconsentedBgBypass(inheritedParsed)) {
      if (orderedModes.length === 0) {
        notification = BG_BYPASS_DOWNGRADED_NOTIFICATION
      }
      orderedModes.push('default')
    } else if (inheritedParsed === 'auto' && autoModeUnavailableSync) {
      logForDebugging(
        'inherited auto mode dropped — auto mode unavailable; falling back to default',
        { level: 'warn' },
      )
      orderedModes.push('default')
    } else {
      orderedModes.push(inheritedParsed)
    }
  }
  // Official 2.1.341 (#200): Honor top-level `defaultMode` (e.g. `"defaultMode": "default"`)
  // in managed or user settings as well as `permissions.defaultMode` so sessions
  // do not start in auto mode when top-level `"defaultMode": "default"` is set.
  const configuredDefaultMode =
    settings.permissions?.defaultMode ?? settings.defaultMode
  if (configuredDefaultMode) {
    const settingsMode = configuredDefaultMode as PermissionMode
    // CCR supports acceptEdits, plan, default, and auto (2.1.196+).
    // Official REMOTE densable.
    let isRemoteModePerms = isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
    try {
      const { isRemoteEnvEnabled } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../residualFinalEnvGates.js') as typeof import('../residualFinalEnvGates.js')
      isRemoteModePerms = isRemoteEnvEnabled()
    } catch {
      // keep raw env fallback
    }
    if (
      isRemoteModePerms &&
      !['acceptEdits', 'plan', 'default', 'auto'].includes(settingsMode)
    ) {
      logForDebugging(
        `settings defaultMode "${settingsMode}" is not supported in CLAUDE_CODE_REMOTE — only acceptEdits, plan, default, and auto are allowed`,
        { level: 'warn' },
      )
      logEvent('tengu_ccr_unsupported_default_mode_ignored', {
        mode: settingsMode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }
    // official O(): only policy/user/flag may grant bypassPermissions (257#89)
    else if (settingsMode === 'bypassPermissions') {
      if (!trustedSourceGrantsDefaultMode('bypassPermissions')) {
        logForDebugging(
          'settings defaultMode "bypassPermissions" ignored — only policy/user/flag settings may grant bypass mode (projectSettings and localSettings are repo-controllable)',
          { level: 'warn' },
        )
        logEvent('tengu_settings_bypass_mode_untrusted_source_ignored', {})
        if (!agentPermissionMode) {
          orderedModes.push('default')
        }
      } else if (isUnconsentedBgBypass('bypassPermissions')) {
        if (orderedModes.length === 0) {
          notification = BG_BYPASS_DOWNGRADED_NOTIFICATION
        }
        orderedModes.push('default')
      } else {
        orderedModes.push(settingsMode)
      }
    }
    // auto from settings requires the same gate check as from CLI (2.1.323 #2013)
    else if (settingsMode === 'auto') {
      if (!trustedSourceGrantsDefaultMode('auto')) {
        logForDebugging(
          'settings defaultMode "auto" ignored — only policy/user/flag settings may grant auto mode (projectSettings and localSettings are repo-controllable)',
          { level: 'warn' },
        )
        logEvent('tengu_settings_auto_mode_untrusted_source_ignored', {})
      } else if (autoModeUnavailableSync) {
        logForDebugging(
          'auto mode unavailable (circuit breaker, disableAutoMode, or classifier disabled) — falling back to default',
          { level: 'warn' },
        )
        if (!agentPermissionMode) {
          orderedModes.push('default')
        }
      } else {
        orderedModes.push('auto')
      }
    } else {
      orderedModes.push(settingsMode)
    }
  }

  let result: { mode: PermissionMode; notification?: string } | undefined

  for (const mode of orderedModes) {
    // Official 2.1.331 `RIo`: bridge child sessions held to auto drop any mode
    // above/outside the auto ceiling (`bypassPermissions`, `acceptEdits`).
    if (isModeBlockedByHeldToAuto(mode)) {
      logForDebugging(`${mode} mode dropped: this session is held to auto`, {
        level: 'warn',
      })
      if (mode === 'bypassPermissions') {
        notification = BYPASS_DISABLED_BY_HELD_TO_AUTO_MESSAGE
      }
      continue
    }
    if (mode === 'bypassPermissions' && disableBypassPermissionsMode) {
      if (growthBookDisableBypassPermissionsMode) {
        logForDebugging('bypassPermissions mode is disabled by Statsig gate', {
          level: 'warn',
        })
        notification =
          'Bypass permissions mode was disabled by your organization policy'
      } else {
        logForDebugging('bypassPermissions mode is disabled by settings', {
          level: 'warn',
        })
        notification = BYPASS_DISABLED_BY_SETTINGS_MESSAGE
      }
      continue // Skip this mode if it's disabled
    }

    result = { mode, notification } // Use the first valid mode
    break
  }

  // Official 2.1.207: when no explicit mode resolved, optionally fall back
  // to auto (tengu_harbor_willow + non-interactive moss_anchor) and mark
  // fromAutoFallback so resume / flagCli don't treat it as user intent.
  let fromAutoFallback = false
  if (!result) {
    let mode: PermissionMode = 'default'
    if (feature('TRANSCRIPT_CLASSIFIER')) {
      const isIdeSession =
        process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-vscode'
      // Official 2.1.326 #290 / #291 (`goo()`): harbor_willow defaults ON so
      // terminal and VS Code sessions (including HIPAA Cowork orgs and sessions
      // whose org policy hasn't loaded yet) start in auto mode unless
      // disableAutoMode or circuit breaker turns it off.
      const harborWillow =
        isAutoDefaultLaunchEnabled() ||
        getFeatureValue_CACHED_MAY_BE_STALE('tengu_harbor_willow', true) ===
          true
      const planned = planHarborWillowAutoFallback({
        hasResolvedMode: false,
        circuitBroken: autoModeCircuitBrokenSync,
        disableAutoMode: isAutoModeDisabledBySettings(),
        harborWillow,
        isNonInteractiveSession: getIsNonInteractiveSession(),
        isIdeSession,
        mossAnchor:
          checkStatsigFeatureGate_CACHED_MAY_BE_STALE('tengu_moss_anchor'),
        bridgeChildAutoDefault: isBridgeChildAutoDefaultEnabled(),
        isRemote: isEnvTruthy(process.env.CLAUDE_CODE_REMOTE),
      })
      mode = planned.mode
      fromAutoFallback = planned.fromAutoFallback
    }
    result = { mode, notification }
  }

  if (feature('TRANSCRIPT_CLASSIFIER')) {
    autoModeStateModule?.setAutoModeFromFallback(fromAutoFallback)
    autoModeStateModule?.setAutoDefaultAwaitsServedSettings(fromAutoFallback)
    if (result.mode === 'auto') {
      autoModeStateModule?.setAutoModeActive(true)
    }
  }

  return { ...result, fromAutoFallback, modeSuppliedOnInvocation }
}

export function parseToolListFromCLI(tools: string[]): string[] {
  if (tools.length === 0) {
    return []
  }

  const result: string[] = []

  // Process each string in the array
  for (const toolString of tools) {
    if (!toolString) continue

    let current = ''
    let isInParens = false

    // Parse each character in the string
    for (const char of toolString) {
      switch (char) {
        case '(':
          isInParens = true
          current += char
          break
        case ')':
          isInParens = false
          current += char
          break
        case ',':
          if (isInParens) {
            current += char
          } else {
            // Comma separator - push current tool and start new one
            if (current.trim()) {
              result.push(current.trim())
            }
            current = ''
          }
          break
        case ' ':
          if (isInParens) {
            current += char
          } else if (current.trim()) {
            // Space separator - push current tool and start new one
            result.push(current.trim())
            current = ''
          }
          break
        default:
          current += char
      }
    }

    // Push any remaining tool
    if (current.trim()) {
      result.push(current.trim())
    }
  }

  return result
}

/**
 * Official 2.1.328 `jLo` (@303353903):
 * Enable `blockWritesOutsideWorkingDirectories` on the permission context and
 * narrow out worktree tools (`EnterWorktree` / `ExitWorktree`, official `[uT, AZ]`)
 * via `alwaysDenyRules.toolsNarrowing`.
 */
export function applyBlockWritesOutsideWorkingDirectories(
  context: ToolPermissionContext,
): ToolPermissionContext {
  const existingNarrowing = context.alwaysDenyRules.toolsNarrowing ?? []
  const nextNarrowing = Array.from(
    new Set([
      ...existingNarrowing,
      ENTER_WORKTREE_TOOL_NAME,
      EXIT_WORKTREE_TOOL_NAME,
    ]),
  )
  return {
    ...context,
    blockWritesOutsideWorkingDirectories: true,
    alwaysDenyRules: {
      ...context.alwaysDenyRules,
      toolsNarrowing: nextNarrowing,
    },
  }
}

export async function initializeToolPermissionContext({
  allowedToolsCli,
  disallowedToolsCli,
  baseToolsCli,
  restricted = false,
  permissionMode,
  allowDangerouslySkipPermissions,
  addDirs,
  shouldAvoidPermissionPrompts = false,
}: {
  allowedToolsCli: string[]
  disallowedToolsCli: string[]
  baseToolsCli?: string[]
  /** densable 2.1.248 #1 rrn `restricted:o=!1` */
  restricted?: boolean
  permissionMode: PermissionMode
  allowDangerouslySkipPermissions: boolean
  addDirs: string[]
  /** official vfe — --permission-prompts none latches local deny */
  shouldAvoidPermissionPrompts?: boolean
}): Promise<{
  toolPermissionContext: ToolPermissionContext
  warnings: string[]
  dangerousPermissions: DangerousPermissionInfo[]
  overlyBroadBashPermissions: DangerousPermissionInfo[]
}> {
  // Parse comma-separated allowed and disallowed tools if provided
  // Normalize legacy tool names (e.g., 'Task' → 'Agent') so that in-memory
  // rule removal in stripDangerousPermissionsForAutoMode matches correctly.
  const parsedAllowedToolsCli = parseToolListFromCLI(allowedToolsCli).map(
    rule => permissionRuleValueToString(permissionRuleValueFromString(rule)),
  )
  let parsedDisallowedToolsCli =
    parseDisallowedToolListFromCLI(disallowedToolsCli)

  // If base tools are specified, automatically deny all tools NOT in the base set
  // via toolsNarrowing (SEA fja / cO / yln) and record toolsKeptByLaunchList.
  let baseToolsNarrowing: string[] = []
  let toolsKeptByLaunchList: readonly string[] | undefined
  if (baseToolsCli && baseToolsCli.length > 0) {
    const joined = baseToolsCli.join(' ').trim()
    const baseToolsIsPreset =
      parseToolPreset(joined) !== null ||
      baseToolsCli.some(t => t.startsWith('preset:default'))
    const baseToolsResult = parseBaseToolsFromCLI(baseToolsCli)
    // Normalize legacy tool names (e.g., 'Task' → 'Agent') so user-provided
    // base tool lists using old names still match canonical names.
    const baseToolsSet = new Set(baseToolsResult.map(normalizeLegacyToolName))
    const allToolNames = baseToolsIsPreset
      ? getToolsForDefaultPreset()
      : getAllBaseTools().map(t => t.name)
    // densable 2.1.283: `--tools ""` denies the default preset, but
    // StructuredOutput is an implementation detail for `--json-schema` / SDK
    // output_format json_schema — never put it on the disallow list.
    baseToolsNarrowing = allToolNames.filter(
      tool => tool !== SYNTHETIC_OUTPUT_TOOL_NAME && !baseToolsSet.has(tool),
    )
    if (!baseToolsIsPreset) {
      toolsKeptByLaunchList = Object.freeze([...baseToolsSet])
    }
  }

  // official rrn: if(o)G=se([...G,...Nnt(Unt(),Fnt(U))]) into toolsNarrowing
  let restrictedToolsNarrowing: string[] = []
  if (restricted) {
    const joined = (baseToolsCli ?? []).join(' ').trim()
    const isPreset =
      Boolean(parseToolPreset(joined)) ||
      (baseToolsCli ?? []).some(t => t.startsWith('preset:'))
    const namedKeep = isPreset
      ? []
      : parseToolListFromCLI(baseToolsCli ?? []).map(normalizeLegacyToolName)
    const codeRunning = new Set([
      ...getAllBaseTools()
        .filter(tool => tool.enablesCodeExecution)
        .map(tool => tool.name),
      ...restrictedAlwaysCodeRunningNames(),
    ])
    restrictedToolsNarrowing = restrictedDenyToolNames(
      codeRunning,
      restrictedNamedKeepSet(namedKeep),
    )
  }

  const warnings: string[] = []
  const additionalWorkingDirectories = new Map<
    string,
    AdditionalWorkingDirectory
  >()
  // process.env.PWD may be a symlink, while getOriginalCwd() uses the real path
  const processPwd = process.env.PWD
  if (
    processPwd &&
    processPwd !== getOriginalCwd() &&
    isSymlinkTo({ originalCwd: getOriginalCwd(), processPwd })
  ) {
    additionalWorkingDirectories.set(processPwd, {
      path: processPwd,
      source: 'session',
    })
  }

  // densable 2.1.289: bypass joins the shift+tab cycle only when launched in
  // bypass or with --allow-dangerously-skip-permissions.
  const bypassDisabledBySettings =
    getSettings_DEPRECATED()?.permissions?.disableBypassPermissionsMode ===
    'disable'
  const isBypassPermissionsModeAvailable =
    (permissionMode === 'bypassPermissions' ||
      allowDangerouslySkipPermissions) &&
    !bypassDisabledBySettings &&
    !isModeBlockedByHeldToAuto('bypassPermissions') &&
    !restricted

  // Load all permission rules from disk
  const rulesFromDisk = loadAllPermissionRulesFromDisk()

  // Ant-only: Detect overly broad shell allow rules for all modes.
  // Bash(*) or PowerShell(*) are equivalent to YOLO mode for that shell.
  // Skip in CCR/BYOC where --allowed-tools is the intended pre-approval mechanism.
  // Variable name kept for return-field compat; contains both shells.
  let overlyBroadBashPermissions: DangerousPermissionInfo[] = []
  // Official REMOTE densable.
  let isRemoteBroad = isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
  try {
    const { isRemoteEnvEnabled } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../residualFinalEnvGates.js') as typeof import('../residualFinalEnvGates.js')
    isRemoteBroad = isRemoteEnvEnabled()
  } catch {
    // keep raw env fallback
  }
  if (
    process.env.USER_TYPE === 'ant' &&
    !isRemoteBroad &&
    process.env.CLAUDE_CODE_ENTRYPOINT !== 'local-agent'
  ) {
    overlyBroadBashPermissions = [
      ...findOverlyBroadBashPermissions(rulesFromDisk, parsedAllowedToolsCli),
      ...findOverlyBroadPowerShellPermissions(
        rulesFromDisk,
        parsedAllowedToolsCli,
      ),
    ]
  }

  // Ant-only: Detect dangerous shell permissions for auto mode
  // Dangerous permissions (like Bash(*), Bash(python:*), PowerShell(iex:*)) would auto-allow
  // before the classifier can evaluate them, defeating the purpose of safer YOLO mode
  let dangerousPermissions: DangerousPermissionInfo[] = []
  if (feature('TRANSCRIPT_CLASSIFIER') && permissionMode === 'auto') {
    dangerousPermissions = findDangerousClassifierPermissions(
      rulesFromDisk,
      parsedAllowedToolsCli,
    )
  }

  // Official 2.1.x (initializeToolPermissionContext / CZi):
  // - mcpPermissionModeOverrides starts empty (control channel may pin servers)
  // - chrome/preview classifier floors demote elevated modes for browser MCP
  // - canAutoClassifierRun tracks whether auto-mode gate can run the classifier
  //   (kept in lockstep with isAutoModeAvailable by verifyAutoModeGateAccess)
  const chromeClassifierFloorEnabled = resolveChromeClassifierFloorEnabled()
  const previewClassifierFloorEnabled = isEnvTruthy(
    process.env.CLAUDE_PREVIEW_CLASSIFIER_FLOOR,
  )

  const combinedToolsNarrowing = Array.from(
    new Set([...baseToolsNarrowing, ...restrictedToolsNarrowing]),
  )

  let toolPermissionContext = applyPermissionRulesToPermissionContext(
    {
      mode: permissionMode,
      additionalWorkingDirectories,
      alwaysAllowRules: { cliArg: parsedAllowedToolsCli },
      alwaysDenyRules: {
        cliArg: parsedDisallowedToolsCli,
        ...(combinedToolsNarrowing.length > 0
          ? { toolsNarrowing: combinedToolsNarrowing }
          : {}),
      },
      alwaysAskRules: {},
      isBypassPermissionsModeAvailable,
      ...(restricted ? { restricted: true } : {}),
      ...(settingsHaveBlockReadsOutsideWorkingDirectories()
        ? { blockReadsOutsideWorkingDirectories: true }
        : {}),
      ...(shouldAvoidPermissionPrompts
        ? {
            shouldAvoidPermissionPrompts: true,
            avoidsPromptsByNature: true,
          }
        : {}),
      mcpPermissionModeOverrides: {},
      chromeClassifierFloorEnabled,
      previewClassifierFloorEnabled,
      // feature() must stay in ternary condition position (bun:bundle restriction)
      ...(feature('TRANSCRIPT_CLASSIFIER')
        ? { isAutoModeAvailable: true, canAutoClassifierRun: true }
        : {}),
      ...(isBuiltInToolsDisabledFromCli(baseToolsCli)
        ? { builtInToolsDisabled: true }
        : {}),
      ...(toolsKeptByLaunchList !== undefined ? { toolsKeptByLaunchList } : {}),
    },
    rulesFromDisk,
  )
  if (settingsHaveBlockWritesOutsideWorkingDirectories()) {
    toolPermissionContext = applyBlockWritesOutsideWorkingDirectories(
      toolPermissionContext,
    )
  }
  toolPermissionContext = applyDenyInsteadOfPrompting(toolPermissionContext)

  // densable `xy` — skip gated project/local additionalDirectories
  // Official 2.1.327 #511/#512: if a worktree launch folder was pinned, resolve
  // relative CLI `--add-dir` entries against the launch folder (mapping dirs
  // above the launch folder to only the worktree).
  const pinState = getWorktreeAddDirPinStateInternal()
  const resolvedCliAddDirs =
    pinState.launchFolder !== undefined
      ? addDirs.map(dir =>
          resolveWorktreeAddDirEntry(dir, pinState.launchFolder!, true, rel =>
            join(getCwd(), rel),
          ),
        )
      : addDirs
  // Official 2.1.328 (`chunk@303338446.js @18800` + `Hdr`):
  // Tag settings-sourced `additionalDirectories` with `'projectSettings'`
  // (when repo-only) or `'localSettings'`, reserving `'cliArg'` strictly for
  // CLI `--add-dir` entries.
  const normalizeAdditionalDir = (dir: string): string | null => {
    try {
      return resolve(expandPath(dir))
    } catch {
      return null
    }
  }
  const { gateLocal } = getProjectGrantsGates()
  const enabledSources = getEnabledSettingSources()
  const repoSources: SettingSource[] = gateLocal
    ? ['projectSettings', 'localSettings']
    : ['projectSettings']
  const nonRepoSources = enabledSources.filter(s => !repoSources.includes(s))
  const repoOnlyAdditionalDirs = new Set<string>()
  for (const source of repoSources) {
    if (!enabledSources.includes(source)) continue
    const dirs =
      getSettingsForSource(source)?.permissions?.additionalDirectories ?? []
    for (const dir of dirs) {
      const normalized = normalizeAdditionalDir(dir)
      if (normalized !== null) repoOnlyAdditionalDirs.add(normalized)
    }
  }
  for (const source of nonRepoSources) {
    const dirs =
      getSettingsForSource(source)?.permissions?.additionalDirectories ?? []
    for (const dir of dirs) {
      const normalized = normalizeAdditionalDir(dir)
      if (normalized !== null) repoOnlyAdditionalDirs.delete(normalized)
    }
  }
  for (const dir of resolvedCliAddDirs) {
    const normalized = normalizeAdditionalDir(dir)
    if (normalized !== null) repoOnlyAdditionalDirs.delete(normalized)
  }

  const taggedAdditionalDirectories: Array<{
    dir: string
    destination: PermissionUpdateDestination
  }> = [
    ...collectUngatedAdditionalDirectories().map(dir => ({
      dir,
      destination: 'localSettings' as const,
    })),
    ...resolvedCliAddDirs.map(dir => ({
      dir,
      destination: 'cliArg' as const,
    })),
  ]
  // Parallelize fs validation; apply updates serially (cumulative context).
  // validateDirectoryForWorkspace only reads permissionContext to check if the
  // dir is already covered — behavioral difference from parallelizing is benign
  // (two overlapping --add-dirs both succeed instead of one being flagged
  // alreadyInWorkingDirectory, which was silently skipped anyway).
  const validationResults = await Promise.all(
    taggedAdditionalDirectories.map(async ({ dir, destination }) => ({
      destination,
      result: await validateDirectoryForWorkspace(dir, toolPermissionContext),
    })),
  )
  for (const { result, destination } of validationResults) {
    if (result.resultType === 'success') {
      const effectiveDestination: PermissionUpdateDestination =
        destination === 'localSettings' &&
        repoOnlyAdditionalDirs.has(result.absolutePath)
          ? 'projectSettings'
          : destination
      toolPermissionContext = applyPermissionUpdate(toolPermissionContext, {
        type: 'addDirectories',
        directories: [result.absolutePath],
        destination: effectiveDestination,
      })
    } else if (
      result.resultType !== 'alreadyInWorkingDirectory' &&
      result.resultType !== 'pathNotFound'
    ) {
      // Warn for actual config mistakes (e.g. specifying a file instead of a
      // directory). But if the directory doesn't exist anymore (e.g. someone
      // was working under /tmp and it got cleared), silently skip. They'll get
      // prompted again if they try to access it later.
      warnings.push(addDirHelpMessage(result))
    }
  }

  return {
    toolPermissionContext,
    warnings,
    dangerousPermissions,
    overlyBroadBashPermissions,
  }
}

export type AutoModeGateCheckResult = {
  // Transform function (not a pre-computed context) so callers can apply it
  // inside setAppState(prev => ...) against the CURRENT context. Pre-computing
  // the context here captured a stale snapshot: the async GrowthBook await
  // below can be outrun by a mid-turn shift-tab, and returning
  // { ...currentContext, ... } would overwrite the user's mode change.
  updateContext: (ctx: ToolPermissionContext) => ToolPermissionContext
  notification?: string
}

// Official Kne reason set — 'provider' kept for t8t residual (208 always open).
export type AutoModeUnavailableReason =
  | 'settings'
  | 'circuit-breaker'
  | 'provider'
  | 'model'

export function getAutoModeUnavailableNotification(
  reason: AutoModeUnavailableReason,
): string {
  let base: string
  switch (reason) {
    case 'settings':
      base = 'auto mode disabled by settings'
      break
    case 'circuit-breaker':
      base = 'auto mode is unavailable for your plan'
      break
    case 'provider':
      // Official tue case "provider" — residual string when t8t closes.
      base = 'auto mode requires CLAUDE_CODE_ENABLE_AUTO_MODE=1'
      break
    case 'model':
      base = 'auto mode unavailable for this model'
      break
  }
  return process.env.USER_TYPE === 'ant'
    ? `${base} · #claude-code-feedback`
    : base
}

/**
 * Async check of auto mode availability.
 *
 * Returns a transform function (not a pre-computed context) that callers
 * apply inside setAppState(prev => ...) against the CURRENT context. This
 * prevents the async GrowthBook await from clobbering mid-turn mode changes
 * (e.g., user shift-tabs to acceptEdits while this check is in flight).
 *
 * The transform re-checks mode/prePlanMode against the fresh ctx to avoid
 * kicking the user out of a mode they've already left during the await.
 */
export async function verifyAutoModeGateAccess(
  currentContext: ToolPermissionContext,
  // Runtime AppState.fastMode — passed from callers with AppState access so
  // the disableFastMode circuit breaker reads current state, not stale
  // settings.fastMode (which is intentionally sticky across /model auto-
  // downgrades). Optional for callers without AppState (e.g. SDK init paths).
  fastMode?: boolean,
): Promise<AutoModeGateCheckResult> {
  // Auto-mode config — runs in ALL builds (circuit breaker, carousel, kick-out)
  // Fresh read of tengu_auto_mode_config.enabled — this async check runs once
  // after GrowthBook initialization and is the authoritative source for
  // isAutoModeAvailable. The sync startup path uses stale cache; this
  // corrects it. Circuit breaker (enabled==='disabled') takes effect here.
  const autoModeConfig = await getDynamicConfig_BLOCKS_ON_INIT<{
    enabled?: AutoModeEnabledState
    disableFastMode?: boolean
  }>('tengu_auto_mode_config', {})
  const enabledState = parseAutoModeEnabledState(autoModeConfig?.enabled)
  const disabledBySettings = isAutoModeDisabledBySettings()
  // Treat settings-disable the same as GrowthBook 'disabled' for circuit-breaker
  // semantics — blocks SDK/explicit re-entry via isAutoModeGateEnabled().
  autoModeStateModule?.setAutoModeCircuitBroken(
    enabledState === 'disabled' || disabledBySettings,
  )

  // Carousel availability: not circuit-broken, not disabled-by-settings,
  // model supports it, disableFastMode breaker not firing, and (enabled or opted-in)
  const mainModel = getMainLoopModel()
  // Temp circuit breaker: tengu_auto_mode_config.disableFastMode blocks auto
  // mode when fast mode is on. Checks runtime AppState.fastMode (if provided)
  // and, for ants, model name '-fast' substring (ant-internal fast models
  // like capybara-v2-fast[1m] encode speed in the model ID itself).
  // Remove once auto+fast mode interaction is validated.
  const disableFastModeBreakerFires =
    !!autoModeConfig?.disableFastMode &&
    (!!fastMode ||
      (process.env.USER_TYPE === 'ant' &&
        mainModel.toLowerCase().includes('-fast')))
  const modelSupported =
    modelSupportsAutoMode(mainModel) && !disableFastModeBreakerFires
  let carouselAvailable = false
  if (enabledState !== 'disabled' && !disabledBySettings && modelSupported) {
    carouselAvailable =
      enabledState === 'enabled' || hasAutoModeOptInAnySource()
  }
  // canEnterAuto gates explicit entry (--permission-mode auto, defaultMode: auto)
  // — explicit entry IS an opt-in, so we only block on circuit breaker + settings + model
  const canEnterAuto =
    enabledState !== 'disabled' && !disabledBySettings && modelSupported
  logForDebugging(
    `[auto-mode] verifyAutoModeGateAccess: enabledState=${enabledState} disabledBySettings=${disabledBySettings} model=${mainModel} modelSupported=${modelSupported} disableFastModeBreakerFires=${disableFastModeBreakerFires} carouselAvailable=${carouselAvailable} canEnterAuto=${canEnterAuto}`,
  )

  // Capture CLI-flag intent now (doesn't depend on context).
  const autoModeFlagCli = autoModeStateModule?.getAutoModeFlagCli() ?? false

  // Return a transform function that re-evaluates context-dependent conditions
  // against the CURRENT context at setAppState time. The async GrowthBook
  // results above (canEnterAuto, carouselAvailable, enabledState, reason) are
  // closure-captured — those don't depend on context. But mode, prePlanMode,
  // and isAutoModeAvailable checks MUST use the fresh ctx or a mid-await
  // shift-tab gets reverted (or worse, the user stays in auto despite the
  // circuit breaker if they entered auto DURING the await — which is possible
  // because setAutoModeCircuitBroken above runs AFTER the await).
  // Official: isAutoModeAvailable tracks carousel visibility; canAutoClassifierRun
  // tracks whether the classifier itself may run (and thus whether chrome floor
  // demotes to `auto` vs `default`). Both stay in lockstep with canEnterAuto /
  // carouselAvailable.
  const setAvailable = (
    ctx: ToolPermissionContext,
    available: boolean,
  ): ToolPermissionContext => {
    if (ctx.isAutoModeAvailable !== available) {
      logForDebugging(
        `[auto-mode] verifyAutoModeGateAccess setAvailable: ${ctx.isAutoModeAvailable} -> ${available}`,
      )
    }
    return ctx.isAutoModeAvailable === available &&
      ctx.canAutoClassifierRun === canEnterAuto
      ? ctx
      : {
          ...ctx,
          isAutoModeAvailable: available,
          canAutoClassifierRun: canEnterAuto,
        }
  }

  if (canEnterAuto) {
    return { updateContext: ctx => setAvailable(ctx, carouselAvailable) }
  }

  // Gate is off or circuit-broken — determine reason (context-independent).
  let reason: AutoModeUnavailableReason
  if (disabledBySettings) {
    reason = 'settings'
    logForDebugging('auto mode disabled: disableAutoMode in settings', {
      level: 'warn',
    })
  } else if (enabledState === 'disabled') {
    reason = 'circuit-breaker'
    logForDebugging(
      'auto mode disabled: tengu_auto_mode_config.enabled === "disabled" (circuit breaker)',
      { level: 'warn' },
    )
  } else if (!providerSupportsAutoMode(getAPIProvider())) {
    // Official: else if (!t8t(vn())) p = "provider"
    reason = 'provider'
    logForDebugging(
      `auto mode disabled: provider ${getAPIProvider()} requires the CLAUDE_CODE_ENABLE_AUTO_MODE opt-in`,
      { level: 'warn' },
    )
  } else {
    reason = 'model'
    logForDebugging(
      `auto mode disabled: model ${getMainLoopModel()} does not support auto mode`,
      { level: 'warn' },
    )
  }
  const notification = getAutoModeUnavailableNotification(reason)

  // Unified kick-out transform. Re-checks the FRESH ctx and only fires
  // side effects (setAutoModeActive(false), setNeedsAutoModeExitAttachment)
  // when the kick-out actually applies. This keeps autoModeActive in sync
  // with toolPermissionContext.mode even if the user changed modes during
  // the await: if they already left auto on their own, handleCycleMode
  // already deactivated the classifier and we don't fire again; if they
  // ENTERED auto during the await (possible before setAutoModeCircuitBroken
  // landed), we kick them out here.
  const kickOutOfAutoIfNeeded = (
    ctx: ToolPermissionContext,
  ): ToolPermissionContext => {
    const inAuto = ctx.mode === 'auto'
    logForDebugging(
      `[auto-mode] kickOutOfAutoIfNeeded applying: ctx.mode=${ctx.mode} ctx.prePlanMode=${ctx.prePlanMode} reason=${reason}`,
    )
    // Plan mode with auto active: either from prePlanMode='auto' (entered
    // from auto) or from opt-in (strippedDangerousRules present).
    const inPlanWithAutoActive =
      ctx.mode === 'plan' &&
      (ctx.prePlanMode === 'auto' || !!ctx.strippedDangerousRules)
    if (!inAuto && !inPlanWithAutoActive) {
      return setAvailable(ctx, false)
    }
    if (inAuto) {
      autoModeStateModule?.setAutoModeActive(false)
      setNeedsAutoModeExitAttachment(true)
      logPermissionModeChanged('auto', 'default', AUTO_GATE_DENIED_TRIGGER)
      return {
        ...applyPermissionUpdate(restoreDangerousPermissions(ctx), {
          type: 'setMode',
          mode: 'default',
          destination: 'session',
        }),
        isAutoModeAvailable: false,
        canAutoClassifierRun: false,
      }
    }
    // Plan with auto active: deactivate auto, restore permissions, defuse
    // prePlanMode so ExitPlanMode goes to default.
    autoModeStateModule?.setAutoModeActive(false)
    setNeedsAutoModeExitAttachment(true)
    return {
      ...restoreDangerousPermissions(ctx),
      prePlanMode: ctx.prePlanMode === 'auto' ? 'default' : ctx.prePlanMode,
      isAutoModeAvailable: false,
      canAutoClassifierRun: false,
    }
  }

  // Notification decisions use the stale context — that's OK: we're deciding
  // WHETHER to notify based on what the user WAS doing when this check started.
  // (Side effects and mode mutation are decided inside the transform above,
  // against the fresh ctx.)
  const wasInAuto = currentContext.mode === 'auto'
  // Auto was used during plan: entered from auto or opt-in auto active
  const autoActiveDuringPlan =
    currentContext.mode === 'plan' &&
    (currentContext.prePlanMode === 'auto' ||
      !!currentContext.strippedDangerousRules)
  const wantedAuto = wasInAuto || autoActiveDuringPlan || autoModeFlagCli

  if (!wantedAuto) {
    // User didn't want auto at call time — no notification. But still apply
    // the full kick-out transform: if they shift-tabbed INTO auto during the
    // await (before setAutoModeCircuitBroken landed), we need to evict them.
    return { updateContext: kickOutOfAutoIfNeeded }
  }

  if (wasInAuto || autoActiveDuringPlan) {
    // User was in auto or had auto active during plan — kick out + notify.
    return { updateContext: kickOutOfAutoIfNeeded, notification }
  }

  // autoModeFlagCli only: defaultMode was auto but sync check rejected it.
  // Suppress notification if isAutoModeAvailable is already false (already
  // notified on a prior check; prevents repeat notifications on successive
  // unsupported-model switches).
  return {
    updateContext: kickOutOfAutoIfNeeded,
    notification: currentContext.isAutoModeAvailable ? notification : undefined,
  }
}

/**
 * Core logic to check if bypassPermissions should be disabled based on Statsig gate
 */
export function shouldDisableBypassPermissions(): Promise<boolean> {
  return checkSecurityRestrictionGate('tengu_disable_bypass_permissions_mode')
}

function isAutoModeDisabledBySettings(): boolean {
  const settings = getSettings_DEPRECATED() || {}
  return (
    (settings as { disableAutoMode?: 'disable' }).disableAutoMode ===
      'disable' ||
    (settings.permissions as { disableAutoMode?: 'disable' } | undefined)
      ?.disableAutoMode === 'disable'
  )
}

/**
 * Official sR — can auto mode be entered right now?
 * Order: circuit-breaker → settings disable → modelSupportsAutoMode (u3e).
 * Synchronous. Classifier feature off → closed (fork DCE).
 */
// Official 2.1.331 [W-268]: per-host autoModeGateEnabledOverride slot.
const autoModeGateEnabledOverrideByHost = new HostSlot<{
  override: boolean | undefined
}>(() => ({ override: undefined }))

/** Unit-test only. Classifier is off in bun:test, so sR cannot open otherwise. */
export function _setAutoModeGateEnabledForTesting(
  value: boolean | undefined,
): void {
  autoModeGateEnabledOverrideByHost.of(getBootstrapSessionHost()).override =
    value
}

export function isAutoModeGateEnabled(): boolean {
  const autoModeGateEnabledOverride = autoModeGateEnabledOverrideByHost.peek(
    getBootstrapSessionHost(),
  )?.override
  if (autoModeGateEnabledOverride !== undefined) {
    return autoModeGateEnabledOverride
  }
  if (autoModeStateModule?.isAutoModeCircuitBroken() ?? false) return false
  if (isAutoModeDisabledBySettings()) return false
  // Avoid getMainLoopModel when classifier is off (no auth / no model resolve).
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    const mainModel = getMainLoopModel()
    return (
      modelSupportsAutoMode(mainModel) ||
      (/haiku-5|sonnet-5/i.test(mainModel) &&
        modelSupportsAutoModeClassifier(mainModel))
    )
  }
  return false
}

/**
 * #514 SEA `_uo()`: Resolve `chromeClassifierFloorEnabled`.
 * In cloud sessions (`CLAUDE_CODE_REMOTE`), when feature flags have not loaded
 * yet (`source !== 'payload'`), fail closed (enabled = true) via `Je(..., {safe: true})`
 * so Chrome actions are still checked by auto mode.
 */
export function resolveChromeClassifierFloorEnabled(): boolean {
  if (process.env.CLAUDE_CHROME_CLASSIFIER_FLOOR !== undefined) {
    return isEnvTruthy(process.env.CLAUDE_CHROME_CLASSIFIER_FLOOR)
  }
  if (isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)) {
    const { value, source } = getFeatureValueWithSource(
      'tengu_cowork_chrome_automode_default',
      true,
    )
    const defaultHost = getApiBaseUrlHost() === undefined
    return value === false && source === 'payload' && defaultHost ? false : true
  }
  return getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_cowork_chrome_automode_default',
    false,
  )
}

/**
 * Official Kne — reason auto mode is unavailable, or null if available.
 * Order differs slightly from sR: settings → circuit-breaker → provider → model.
 * Synchronous.
 */
export function getAutoModeUnavailableReason(
  model?: string,
): AutoModeUnavailableReason | null {
  if (isAutoModeDisabledBySettings()) return 'settings'
  if (autoModeStateModule?.isAutoModeCircuitBroken() ?? false) {
    return 'circuit-breaker'
  }
  // Official t8t(vn()) — currently always true; keeps 'provider' reason live.
  if (!providerSupportsAutoMode(getAPIProvider())) return 'provider'
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    const candidateModel = model ?? getMainLoopModel()
    const supported =
      modelSupportsAutoMode(candidateModel) ||
      (/haiku-5|sonnet-5/i.test(candidateModel) &&
        modelSupportsAutoModeClassifier(candidateModel))
    if (!supported) return 'model'
    return null
  }
  // Classifier feature off — treat as model-unavailable for notification path.
  return 'model'
}

/**
 * The `enabled` field in the tengu_auto_mode_config GrowthBook JSON config.
 * Controls auto mode availability in UI surfaces (CLI, IDE, Desktop).
 * - 'enabled': auto mode is available in the shift-tab carousel (or equivalent)
 * - 'disabled': auto mode is fully unavailable — circuit breaker for incident response
 * - 'opt-in': auto mode is available only if the user has explicitly opted in
 *   (via --enable-auto-mode in CLI, or a settings toggle in IDE/Desktop)
 */
export type AutoModeEnabledState = 'enabled' | 'disabled' | 'opt-in'

const AUTO_MODE_ENABLED_DEFAULT: AutoModeEnabledState = feature(
  'TRANSCRIPT_CLASSIFIER',
)
  ? 'enabled'
  : 'disabled'

function parseAutoModeEnabledState(value: unknown): AutoModeEnabledState {
  if (value === 'enabled' || value === 'disabled' || value === 'opt-in') {
    return value
  }
  return AUTO_MODE_ENABLED_DEFAULT
}

/**
 * Reads the `enabled` field from tengu_auto_mode_config (cached, may be stale).
 * Defaults to 'disabled' if GrowthBook is unavailable or the field is unset.
 * Other surfaces (IDE, Desktop) should call this to decide whether to surface
 * auto mode in their mode pickers.
 */
export function getAutoModeEnabledState(): AutoModeEnabledState {
  const config = getFeatureValue_CACHED_MAY_BE_STALE<{
    enabled?: AutoModeEnabledState
  }>('tengu_auto_mode_config', {})
  return parseAutoModeEnabledState(config?.enabled)
}

const NO_CACHED_AUTO_MODE_CONFIG = Symbol('no-cached-auto-mode-config')

/**
 * Like getAutoModeEnabledState but returns undefined when no cached value
 * exists (cold start, before GrowthBook init). Used by the sync
 * circuit-breaker check in initialPermissionModeFromCLI, which must not
 * conflate "not yet fetched" with "fetched and disabled" — the former
 * defers to verifyAutoModeGateAccess, the latter blocks immediately.
 */
export function getAutoModeEnabledStateIfCached():
  | AutoModeEnabledState
  | undefined {
  const config = getFeatureValue_CACHED_MAY_BE_STALE<
    { enabled?: AutoModeEnabledState } | typeof NO_CACHED_AUTO_MODE_CONFIG
  >('tengu_auto_mode_config', NO_CACHED_AUTO_MODE_CONFIG)
  if (config === NO_CACHED_AUTO_MODE_CONFIG) return undefined
  return parseAutoModeEnabledState(config?.enabled)
}

/**
 * Returns true if the user has opted in to auto mode via any trusted mechanism:
 * - CLI flag (--enable-auto-mode / --permission-mode auto) — session-scoped
 *   availability request; the startup dialog in showSetupScreens enforces
 *   persistent consent before the REPL renders.
 * - skipAutoPermissionPrompt setting (persistent; set by accepting the opt-in
 *   dialog or by IDE/Desktop settings toggle)
 */
export function hasAutoModeOptInAnySource(): boolean {
  if (autoModeStateModule?.getAutoModeFlagCli() ?? false) return true
  return hasAutoModeOptIn()
}

/** official _e — sources that may grant bypass/auto defaultMode */
const TRUSTED_DEFAULT_MODE_SOURCES: SettingSource[] = [
  'policySettings',
  'flagSettings',
  'userSettings',
]

/** official O(e) — a trusted enabled source sets permissions.defaultMode */
export function trustedSourceGrantsDefaultMode(mode: PermissionMode): boolean {
  return TRUSTED_DEFAULT_MODE_SOURCES.filter(isSettingSourceEnabled).some(
    source => {
      const s = getSettingsForSource(source)
      return (s?.permissions?.defaultMode ?? s?.defaultMode) === mode
    },
  )
}

export const BYPASS_DISABLED_BY_SETTINGS_MESSAGE =
  'Bypass permissions mode was disabled by settings'

export const BYPASS_DISABLED_BY_HELD_TO_AUTO_MESSAGE =
  'Bypass permissions mode is not available in a session held to auto mode'

export { isModeBlockedByHeldToAuto }

/**
 * Official 2.1.331 `xIo()`:
 * Returns the reason bypassPermissions mode is currently unavailable, or
 * `undefined` if it is allowed by policy, settings, and held-to-auto session cap.
 */
export function getBypassPermissionsDisabledReason(): string | undefined {
  const growthBookDisableBypassPermissionsMode =
    checkStatsigFeatureGate_CACHED_MAY_BE_STALE(
      'tengu_disable_bypass_permissions_mode',
    )
  if (growthBookDisableBypassPermissionsMode) {
    return 'Bypass permissions mode was disabled by your organization policy'
  }
  const settings = getSettings_DEPRECATED() || {}
  if (settings.permissions?.disableBypassPermissionsMode === 'disable') {
    return BYPASS_DISABLED_BY_SETTINGS_MESSAGE
  }
  if (isModeBlockedByHeldToAuto('bypassPermissions')) {
    return BYPASS_DISABLED_BY_HELD_TO_AUTO_MESSAGE
  }
  return undefined
}

/**
 * Official 2.1.331 `FC()` (`xIo() !== undefined`):
 * Checks if bypassPermissions mode is currently disabled by Statsig gate,
 * settings, or held-to-auto session cap (`CLAUDE_CODE_BRIDGE_CHILD_HELD_TO_AUTO`).
 * This is a synchronous version that uses cached Statsig values.
 */
export function isBypassPermissionsModeDisabled(): boolean {
  return getBypassPermissionsDisabledReason() !== undefined
}

/**
 * Creates an updated context with bypassPermissions disabled
 */
export function createDisabledBypassPermissionsContext(
  currentContext: ToolPermissionContext,
): ToolPermissionContext {
  let updatedContext = currentContext
  if (currentContext.mode === 'bypassPermissions') {
    updatedContext = applyPermissionUpdate(currentContext, {
      type: 'setMode',
      mode: 'default',
      destination: 'session',
    })
  }

  return {
    ...updatedContext,
    isBypassPermissionsModeAvailable: false,
  }
}

/**
 * Asynchronously checks if the bypassPermissions mode should be disabled based on Statsig gate
 * and returns an updated toolPermissionContext if needed
 */
export async function checkAndDisableBypassPermissions(
  currentContext: ToolPermissionContext,
): Promise<void> {
  // Only proceed if bypassPermissions mode is available
  if (!currentContext.isBypassPermissionsModeAvailable) {
    return
  }

  const shouldDisable = await shouldDisableBypassPermissions()
  if (!shouldDisable) {
    return
  }

  // Gate is enabled, need to disable bypassPermissions mode
  logForDebugging(
    'bypassPermissions mode is being disabled by Statsig gate (async check)',
    { level: 'warn' },
  )

  void gracefulShutdown(1, 'bypass_permissions_disabled')
}

export function isDefaultPermissionModeAuto(): boolean {
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    const settings = getSettings_DEPRECATED() || {}
    return settings.permissions?.defaultMode === 'auto'
  }
  return false
}

/**
 * Whether plan mode should use auto mode semantics (classifier runs during
 * plan). True when the user has opted in to auto mode and the gate is enabled.
 * Evaluated at permission-check time so it's reactive to config changes.
 */
export function shouldPlanUseAutoMode(): boolean {
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    return (
      hasAutoModeOptIn() &&
      isAutoModeGateEnabled() &&
      getUseAutoModeDuringPlan()
    )
  }
  return false
}

/**
 * Centralized plan-mode entry. Stashes the current mode as prePlanMode so
 * ExitPlanMode can restore it. When the user has opted in to auto mode,
 * auto semantics stay active during plan mode.
 */
export function prepareContextForPlanMode(
  context: ToolPermissionContext,
): ToolPermissionContext {
  const currentMode = context.mode
  if (currentMode === 'plan') return context
  if (feature('TRANSCRIPT_CLASSIFIER')) {
    const planAutoMode = shouldPlanUseAutoMode()
    if (currentMode === 'auto') {
      if (planAutoMode) {
        return { ...context, prePlanMode: 'auto' }
      }
      autoModeStateModule?.setAutoModeActive(false)
      setNeedsAutoModeExitAttachment(true)
      return {
        ...restoreDangerousPermissions(context),
        prePlanMode: 'auto',
      }
    }
    if (planAutoMode && currentMode !== 'bypassPermissions') {
      autoModeStateModule?.setAutoModeActive(true)
      return {
        ...stripDangerousPermissionsForAutoMode(context),
        prePlanMode: currentMode,
      }
    }
  }
  logForDebugging(
    `[prepareContextForPlanMode] plain plan entry, prePlanMode=${currentMode}`,
    { level: 'info' },
  )
  return { ...context, prePlanMode: currentMode }
}

/**
 * densable `$at` — managed policySettings `disableAutoMode: "disable"`.
 */
export function managedPolicyDisablesAutoMode(): boolean {
  const policy = getSettingsForSource('policySettings')
  if (!policy) return false
  const permissions = policy.permissions as
    | { disableAutoMode?: 'disable' }
    | undefined
  return (
    (policy as { disableAutoMode?: 'disable' }).disableAutoMode === 'disable' ||
    permissions?.disableAutoMode === 'disable'
  )
}

/**
 * densable `Qan` — trusted policy origin plus `$at(policySettings)`.
 * `Fx` is helper|plist|hklm|file; remote also counts when `yN`.
 */
export function managedPolicyDisablesAutoModeFromTrustedOrigin(): boolean {
  const origin = getPolicySettingsOrigin()
  return isAdminManagedPolicyOrigin(origin) && managedPolicyDisablesAutoMode()
}

/**
 * densable `Bdt` — live auto, or plan that is still auto (prePlanMode or stash).
 */
export function isManagedAutoModeSession(
  context: ToolPermissionContext,
): boolean {
  return (
    context.mode === 'auto' ||
    (context.mode === 'plan' &&
      (context.prePlanMode === 'auto' || !!context.strippedDangerousRules))
  )
}

/**
 * densable `BFt` — fk(false), zM(true); auto → setMode default + PG auto_gate_denied
 * + vY restore; else restore stash and defuse prePlanMode auto.
 * Always clears isAutoModeAvailable / canAutoClassifierRun.
 */
export function exitAutoModeWhenManagedDisable(
  context: ToolPermissionContext,
  policyDisablesAuto: boolean,
): ToolPermissionContext {
  if (!policyDisablesAuto) return context
  if (!isManagedAutoModeSession(context)) return context
  autoModeStateModule?.setAutoModeActive(false)
  setNeedsAutoModeExitAttachment(true)
  const restored = restoreDangerousPermissions(context)
  if (context.mode === 'auto') {
    logPermissionModeChanged('auto', 'default', AUTO_GATE_DENIED_TRIGGER)
    return {
      ...applyPermissionUpdate(restored, {
        type: 'setMode',
        mode: 'default',
        destination: 'session',
      }),
      isAutoModeAvailable: false,
      canAutoClassifierRun: false,
    }
  }
  return {
    ...restored,
    prePlanMode:
      context.prePlanMode === 'auto' ? 'default' : context.prePlanMode,
    isAutoModeAvailable: false,
    canAutoClassifierRun: false,
  }
}

/**
 * densable `Int` → `iJt` → `BFt` on settings change.
 * iJt predicate: `(hM().length===0||o5()) && Bdt(r) && Qan()`.
 */
export function applyManagedAutoModeExit(
  context: ToolPermissionContext,
): ToolPermissionContext {
  return exitAutoModeWhenManagedDisable(
    context,
    canTrustAdminPolicyCascade() &&
      isManagedAutoModeSession(context) &&
      managedPolicyDisablesAutoModeFromTrustedOrigin(),
  )
}

/**
 * Reconciles auto-mode state during plan mode after a settings change.
 * Compares desired state (shouldPlanUseAutoMode) against actual state
 * (isAutoModeActive) and activates/deactivates auto accordingly. No-op when
 * not in plan mode. Called from applySettingsChange so that toggling
 * useAutoModeDuringPlan mid-plan takes effect immediately.
 */
export function transitionPlanAutoMode(
  context: ToolPermissionContext,
): ToolPermissionContext {
  if (!feature('TRANSCRIPT_CLASSIFIER')) return context
  if (context.mode !== 'plan') return context
  // Mirror prepareContextForPlanMode's entry-time exclusion — never activate
  // auto mid-plan when the user entered from a dangerous mode.
  if (context.prePlanMode === 'bypassPermissions') {
    return context
  }

  const want = shouldPlanUseAutoMode()
  const have = autoModeStateModule?.isAutoModeActive() ?? false

  if (want && have) {
    // syncPermissionRulesFromDisk (called before us in applySettingsChange)
    // re-adds dangerous rules from disk without touching strippedDangerousRules.
    // Re-strip so the classifier isn't bypassed by prefix-rule allow matches.
    return stripDangerousPermissionsForAutoMode(context)
  }
  if (!want && !have) return context

  if (want) {
    autoModeStateModule?.setAutoModeActive(true)
    setNeedsAutoModeExitAttachment(false)
    return stripDangerousPermissionsForAutoMode(context)
  }
  autoModeStateModule?.setAutoModeActive(false)
  setNeedsAutoModeExitAttachment(true)
  return restoreDangerousPermissions(context)
}

/**
 * densable Urs — soft sanitize of an inherited permission mode for in-process
 * teammate task state (mFu). Falls back to default when bypass/auto are
 * policy-disabled; does not check session launch flags.
 */
export function sanitizeInheritedPermissionMode(
  mode: string | undefined,
): PermissionMode {
  const parsed = permissionModeFromString(mode ?? 'default')
  const external = isExternalPermissionMode(parsed)
    ? parsed
    : toExternalPermissionMode(parsed)
  if (isModeBlockedByHeldToAuto(external)) {
    return isAutoModeGateEnabled() ? 'auto' : 'default'
  }
  if (external === 'bypassPermissions' && isBypassPermissionsModeDisabled()) {
    return 'default'
  }
  if (external === 'auto' && !isAutoModeGateEnabled()) {
    return 'default'
  }
  return external
}

export type SetPermissionModeResult =
  | { ok: true; mode: PermissionMode }
  | { ok: false; error: string }

/**
 * densable xge / Sce — apply a permission mode with policy guards (bypass
 * settings / session availability, auto gate). Caller supplies `apply` to
 * write the transitioned context (session AppState or equivalent).
 * `trigger` is gold xge 4th arg → oHe → qLe.
 */
export function setPermissionModeWithGuards(
  mode: PermissionMode,
  context: ToolPermissionContext,
  apply: (
    updater: (ctx: ToolPermissionContext) => ToolPermissionContext,
  ) => void,
  trigger?: string,
): SetPermissionModeResult {
  if (mode === 'bypassPermissions') {
    // official dRe @185215800 — `if(t.restricted)return{ok:!1,error:RSe}`
    if (context.restricted) {
      return {
        ok: false,
        error: RESTRICTED_BYPASS_REFUSE,
      }
    }
    if (isModeBlockedByHeldToAuto('bypassPermissions')) {
      return {
        ok: false,
        error: BYPASS_DISABLED_BY_HELD_TO_AUTO_MESSAGE,
      }
    }
    if (isBypassPermissionsModeDisabled()) {
      return {
        ok: false,
        error:
          'Cannot set permission mode to bypassPermissions because it is disabled by settings or configuration',
      }
    }
    if (!context.isBypassPermissionsModeAvailable) {
      return {
        ok: false,
        error:
          'Cannot set permission mode to bypassPermissions because the session was not launched with --dangerously-skip-permissions',
      }
    }
  } else if (isModeBlockedByHeldToAuto(mode)) {
    return {
      ok: false,
      error: `${mode} mode is not available in a session held to auto mode`,
    }
  }
  if (mode === 'auto' && !isAutoModeGateEnabled()) {
    const reason = getAutoModeUnavailableReason()
    return {
      ok: false,
      error: reason
        ? `Cannot set permission mode to auto: ${getAutoModeUnavailableNotification(reason)}`
        : 'Cannot set permission mode to auto',
    }
  }

  apply(ctx => {
    if (ctx.mode === mode) return ctx
    return {
      ...transitionPermissionMode(ctx.mode, mode, ctx, trigger),
      mode,
    }
  })
  // densable Gqe.emit after successful xge (permissionRecheck).
  setImmediate(() => {
    emitPermissionRecheck()
  })
  return { ok: true, mode }
}

/**
 * densable B$a — inherit a leader-provided mode into a teammate session.
 * When the target is bypassPermissions, temporarily marks the mode available
 * so Sce's session-launch check does not block lead-pushed bypass; settings
 * disable (UM) still rejects.
 */
export function applyInheritedPermissionMode<
  S extends { toolPermissionContext: ToolPermissionContext },
>(
  modeInput: string,
  context: ToolPermissionContext,
  // AppState setter; avoid circular import on AppState type
  setAppState: (updater: (prev: S) => S) => void,
): SetPermissionModeResult {
  const parsed = permissionModeFromString(modeInput)
  const mode: PermissionMode = isExternalPermissionMode(parsed)
    ? parsed
    : toExternalPermissionMode(parsed)
  // densable B$a: force bypass availability for lead-pushed bypass (settings
  // disable still rejected by Sce via isBypassPermissionsModeDisabled).
  const forceBypassAvailable = mode === 'bypassPermissions'
  const guardedContext = forceBypassAvailable
    ? { ...context, isBypassPermissionsModeAvailable: true }
    : context

  return setPermissionModeWithGuards(mode, guardedContext, updater => {
    setAppState(prev => {
      const prevCtx = prev.toolPermissionContext
      const ctxForUpdate =
        forceBypassAvailable && !prevCtx.isBypassPermissionsModeAvailable
          ? { ...prevCtx, isBypassPermissionsModeAvailable: true }
          : prevCtx
      const nextCtx = updater(ctxForUpdate)
      if (nextCtx === ctxForUpdate) return prev
      return {
        ...prev,
        toolPermissionContext: nextCtx,
      }
    })
  })
}

/**
 * Official 2.1.326 #297 (`B()` + `h2n` @306338500):
 * Once server-managed policy settings load (or fail with no stored copy),
 * resolve a session that started in `auto` by default:
 * - If managed `policySettings.permissions.defaultMode` specifies a valid mode
 *   other than `auto` / `bypassPermissions`, adopt that server-managed mode
 *   (setting `prePlanMode: 'default'` when transitioning to `plan`).
 * - Else if served settings failed with no stored copy AND org policy failed
 *   or requires HIPAA/policy enforcement, fall back to `'default'` (Manual).
 */
export function resolveAutoDefaultOnPolicySettingsLoad(
  context: ToolPermissionContext,
  opts: {
    source: SettingSource
    remoteSettingsFailed?: boolean
    policyRequiresDefault?: boolean
    bridgeChildAutoDefault?: boolean
    policyDefaultModeOverride?: string
  },
): { context: ToolPermissionContext; exitedAutoMode: boolean } {
  if (opts.source !== 'policySettings' || context.mode !== 'auto') {
    return { context, exitedAutoMode: false }
  }
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const stateMod =
    autoModeStateModule ??
    (require('./autoModeState.js') as typeof import('./autoModeState.js'))
  if (!stateMod.isAutoDefaultAwaitsServedSettings()) {
    return { context, exitedAutoMode: false }
  }

  stateMod.setAutoDefaultAwaitsServedSettings(false)
  if (opts.bridgeChildAutoDefault ?? isBridgeChildAutoDefaultEnabled()) {
    return { context, exitedAutoMode: false }
  }

  const rawPolicyDefault =
    opts.policyDefaultModeOverride ??
    getSettingsForSource('policySettings')?.permissions?.defaultMode
  let targetMode: PermissionMode | undefined
  if (
    rawPolicyDefault !== undefined &&
    rawPolicyDefault !== 'auto' &&
    rawPolicyDefault !== 'bypassPermissions'
  ) {
    const parsed = permissionModeFromString(rawPolicyDefault)
    if (isExternalPermissionMode(parsed)) {
      targetMode = parsed
    }
  } else if (opts.remoteSettingsFailed && opts.policyRequiresDefault) {
    targetMode = 'default'
  }

  if (targetMode === undefined) {
    return { context, exitedAutoMode: false }
  }

  logForDebugging(
    `[auto-mode] the built-in auto default gave way to ${targetMode}; served settings failed: ${Boolean(opts.remoteSettingsFailed)}`,
  )
  stateMod.setAutoModeFromFallback(false)
  const nextContext: ToolPermissionContext = {
    ...transitionPermissionMode(
      'auto',
      targetMode,
      context,
      'startup_reresolve',
    ),
    mode: targetMode,
    ...(targetMode === 'plan' ? { prePlanMode: 'default' as const } : {}),
  }
  return { context: nextContext, exitedAutoMode: true }
}

/**
 * Official 2.1.327 #511 & #512 (`SLe`, `dEa`, `cEa`, `uEa` @295651333):
 * Resolve relative `--add-dir` paths when launching with `--worktree`:
 * - Relative paths inside the launch folder (e.g. `./sub`) map to the same
 *   relative path inside the worktree (or `./sub` for `--bg`).
 * - Relative paths beside the launch folder (e.g. `../sibling`, #511) resolve
 *   against the launch folder so the Bash sandbox gets that sibling folder,
 *   not a path beside the worktree.
 * - Relative paths above the launch folder (e.g. `..` or `../..`, #512) are
 *   collapsed to only the worktree (or `.` for `--bg`) so the sandbox and
 *   background session do not gain write access to parent directories outside
 *   the worktree.
 */
type WorktreeAddDirPinState = {
  typed: string[]
  pinned: string[]
  launchFolder?: string
}

// Official 2.1.331 [W-268]: per-host worktree `--add-dir` pin state.
const worktreeAddDirPinStateByHost = new HostSlot<WorktreeAddDirPinState>(
  () => ({
    typed: [],
    pinned: [],
    launchFolder: undefined,
  }),
)

function getWorktreeAddDirPinStateInternal(): WorktreeAddDirPinState {
  return worktreeAddDirPinStateByHost.of(getBootstrapSessionHost())
}

function stripGlobTailRelativeTo(targetPath: string, baseDir: string): string {
  const parts = relative(baseDir, targetPath).split(sep)
  const globIndex = parts.findIndex(part => /[*?[]/.test(part))
  return globIndex === -1
    ? targetPath
    : resolve(baseDir, ...parts.slice(0, globIndex))
}

export function resolveWorktreeAddDirEntry(
  rawEntry: string,
  launchFolder: string,
  isWorktree: boolean,
  mapRelativeToTarget: (rel: string) => string,
): string {
  const expanded = expandPath(rawEntry, launchFolder)
  if (!expanded) return rawEntry
  const resolvedAgainstLaunch = resolve(launchFolder, expanded)
  const probeBase = join(
    launchFolder,
    ...rawEntry.split('..').map(() => 'elsewhere'),
  )
  const isRelative = expandPath(rawEntry, probeBase) !== expanded
  const isInsideLaunch =
    isRelative && pathInWorkingPath(resolvedAgainstLaunch, launchFolder)
  const targetBase = mapRelativeToTarget('')
  if (
    isRelative &&
    isWorktree &&
    !isInsideLaunch &&
    !(
      isAbsolute(targetBase) &&
      pathInWorkingPath(resolvedAgainstLaunch, targetBase)
    ) &&
    pathInWorkingPath(
      launchFolder,
      stripGlobTailRelativeTo(resolvedAgainstLaunch, launchFolder),
    )
  ) {
    return resolveWorktreeAddDirEntry(
      '.',
      launchFolder,
      false,
      mapRelativeToTarget,
    )
  }
  const result = isInsideLaunch
    ? mapRelativeToTarget(relative(launchFolder, resolvedAgainstLaunch))
    : resolvedAgainstLaunch
  return result === result.trimEnd() ? result : `${result}${sep}.`
}

function replacePinnedAdditionalDirectories(
  state: WorktreeAddDirPinState,
  replacement: string[],
): void {
  const current = getAdditionalDirectoriesForClaudeMd()
  setAdditionalDirectoriesForClaudeMd(
    current.map((entry, idx) =>
      entry === state.pinned[idx] ? (replacement[idx] ?? entry) : entry,
    ),
  )
}

/** Official `dEa(launchFolder, isWorktree)` — pin CLI `--add-dir` entries at launch. */
export function pinAddDirsForWorktreeLaunch(
  launchFolder: string,
  isWorktree: boolean,
  targetDir: string = getCwd(),
): string[] {
  const current = getAdditionalDirectoriesForClaudeMd()
  if (current.length === 0) return []
  const worktreeAddDirPinState = getWorktreeAddDirPinStateInternal()
  worktreeAddDirPinState.typed = [...current]
  worktreeAddDirPinState.launchFolder = launchFolder
  worktreeAddDirPinState.pinned = current.map(entry =>
    resolveWorktreeAddDirEntry(entry, launchFolder, isWorktree, rel =>
      join(targetDir, rel),
    ),
  )
  setAdditionalDirectoriesForClaudeMd([...worktreeAddDirPinState.pinned])
  return [...worktreeAddDirPinState.pinned]
}

/** Official `cEa(worktreeDir)` — re-pin previously pinned `--add-dir` entries once worktree cwd is known. */
export function repinAddDirsAfterWorktreeEnter(worktreeDir: string): string[] {
  const worktreeAddDirPinState = getWorktreeAddDirPinStateInternal()
  const { launchFolder, typed } = worktreeAddDirPinState
  if (launchFolder === undefined) return getAdditionalDirectoriesForClaudeMd()
  worktreeAddDirPinState.launchFolder = undefined
  const repinned = typed.map(entry =>
    resolveWorktreeAddDirEntry(entry, launchFolder, true, rel =>
      join(worktreeDir, rel),
    ),
  )
  replacePinnedAdditionalDirectories(worktreeAddDirPinState, repinned)
  worktreeAddDirPinState.pinned = repinned
  return repinned
}

/**
 * Official 2.1.328 (#511/#512): reconcile `toolPermissionContext.additionalWorkingDirectories`
 * after entering a `--worktree` so pre-worktree CLI `--add-dir` entries are cleanly
 * replaced by their post-worktree resolved paths without dropping ungated settings dirs.
 */
export async function applyRepinnedWorktreeAddDirsToPermissionContext(
  toolPermissionContext: ToolPermissionContext,
  previousCliAddDirs: readonly string[],
  repinnedCliAddDirs: readonly string[],
): Promise<{
  toolPermissionContext: ToolPermissionContext
  warnings: string[]
}> {
  const ungatedSet = new Set<string>()
  for (const dir of collectUngatedAdditionalDirectories()) {
    try {
      ungatedSet.add(resolve(expandPath(dir)))
    } catch {
      // ignore invalid settings path
    }
  }

  const prevKeys = new Set<string>()
  for (const dir of previousCliAddDirs) {
    prevKeys.add(dir)
    try {
      prevKeys.add(resolve(expandPath(dir)))
    } catch {
      // ignore invalid path
    }
  }

  const prunedAdditionalDirs = new Map(
    toolPermissionContext.additionalWorkingDirectories,
  )
  for (const [key, entry] of prunedAdditionalDirs) {
    if (
      entry.source === 'cliArg' &&
      prevKeys.has(key) &&
      !ungatedSet.has(key)
    ) {
      prunedAdditionalDirs.delete(key)
    }
  }

  let nextContext: ToolPermissionContext = {
    ...toolPermissionContext,
    additionalWorkingDirectories: prunedAdditionalDirs,
  }
  const warnings: string[] = []
  const validationResults = await Promise.all(
    repinnedCliAddDirs.map(dir =>
      validateDirectoryForWorkspace(dir, nextContext),
    ),
  )
  for (const result of validationResults) {
    if (result.resultType === 'success') {
      nextContext = applyPermissionUpdate(nextContext, {
        type: 'addDirectories',
        directories: [result.absolutePath],
        destination: 'cliArg',
      })
    } else if (
      result.resultType !== 'alreadyInWorkingDirectory' &&
      result.resultType !== 'pathNotFound'
    ) {
      warnings.push(addDirHelpMessage(result))
    }
  }
  return { toolPermissionContext: nextContext, warnings }
}

/** Official `uEa(entry, launchFolder, isWorktree)` — rewrite `--add-dir` for `--bg` child launch. */
export function rewriteAddDirForBgWorktree(
  rawEntry: string,
  launchFolder: string,
  isWorktree: boolean,
): string {
  return resolveWorktreeAddDirEntry(rawEntry, launchFolder, isWorktree, rel =>
    isWorktree ? `.${sep}${rel}` : join(launchFolder, rel),
  )
}

export function getWorktreeAddDirPinState(): Readonly<WorktreeAddDirPinState> {
  return getWorktreeAddDirPinStateInternal()
}

export function _resetWorktreeAddDirPinStateForTesting(): void {
  const worktreeAddDirPinState = worktreeAddDirPinStateByHost.peek(
    getBootstrapSessionHost(),
  )
  if (!worktreeAddDirPinState) return
  worktreeAddDirPinState.typed = []
  worktreeAddDirPinState.pinned = []
  worktreeAddDirPinState.launchFolder = undefined
}

/**
 * Gold 334 `rP()` (`chunk-hscbqxh8.js @10938`, #112): returns true when running
 * inside VS Code or the Desktop app's Code tab (and not a child/sub-agent).
 */
export function isDesktopCodeTabOrVsCodeHost(
  entrypoint: string | undefined = process.env.CLAUDE_CODE_ENTRYPOINT,
): boolean {
  if (isEnvTruthy(process.env.CLAUDECODE)) return false
  if (isEnvTruthy(process.env.CLAUDE_CODE_CHILD_SESSION)) return false
  return entrypoint === 'claude-vscode' || entrypoint === 'claude-desktop'
}

/**
 * Gold 334 `P3s()` (`chunk-gd6s5pqh.js @3787707`, #112): returns true if
 * configured auto-mode hard_deny or non-flag soft_deny rules exist, which
 * prevent falling back to manual ask in plan mode without a classifier verdict.
 */
export function hasAutoModeDenyRulesBlockingPlanFallback(): boolean {
  const sources: readonly SettingSource[] = [
    'userSettings',
    'flagSettings',
    'policySettings',
  ]
  for (const src of sources) {
    const autoMode = getSettingsForSource(src)?.autoMode as
      | { hard_deny?: unknown[]; soft_deny?: unknown[] }
      | undefined
    if (Array.isArray(autoMode?.hard_deny) && autoMode.hard_deny.length > 0) {
      return true
    }
    if (
      src !== 'flagSettings' &&
      Array.isArray(autoMode?.soft_deny) &&
      autoMode.soft_deny.length > 0
    ) {
      return true
    }
  }
  return false
}

/**
 * Gold 334 #112 (`chunk-gd6s5pqh.js @3835494`): in Desktop app's Code tab or
 * VS Code, when in plan mode entered from Manual (`default`) or Accept edits
 * (`acceptEdits`) and no auto-mode safety check can judge a command, ask for
 * user approval instead of refusing.
 */
export function shouldPlanModeAskWithoutAutoVerdict(params: {
  effectiveMode: PermissionMode
  prePlanMode: PermissionMode | undefined
  shouldAvoidPermissionPrompts: boolean
  isSubagent?: boolean
  forRemoteExecution?: boolean
  classifierOnly?: boolean
  hasSdkUrl?: boolean
  entrypoint?: string
  hasBlockingDenyRules?: boolean
}): boolean {
  if (params.isSubagent) return false
  if (params.forRemoteExecution) return false
  if (params.hasSdkUrl) return false
  if (params.shouldAvoidPermissionPrompts) return false
  if (params.classifierOnly) return false
  if (!isDesktopCodeTabOrVsCodeHost(params.entrypoint)) return false
  if (params.effectiveMode !== 'plan') return false
  if (
    params.prePlanMode !== 'default' &&
    params.prePlanMode !== 'acceptEdits'
  ) {
    return false
  }
  if (
    params.hasBlockingDenyRules ??
    hasAutoModeDenyRulesBlockingPlanFallback()
  ) {
    return false
  }
  return true
}

import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { POWERSHELL_TOOL_NAME } from 'src/tools/PowerShellTool/toolName.js'
import { RootSessionSlot } from '../sessionHost.js'
import { getBootstrapSession } from '../sessionRoot.js'
import {
  CIRCUIT_BREAKER_POLICY,
  type CircuitBreakerName,
  isUnwaivableBypassImmuneSafetyCheck,
} from './nhoGates.js'
import type { ToolPermissionContext, ToolUseContext } from '../../Tool.js'
import { permissionRuleValueFromString } from './permissionRuleParser.js'
import { getEnabledSettingSources } from '../settings/constants.js'
import { getSettingsForSource } from '../settings/settings.js'
import { isEnvTruthy } from '../envUtils.js'
import { getFeatureValueWithSource } from '../../services/analytics/growthbook.js'
import type {
  PermissionDecisionReason,
  PermissionDecision,
} from './PermissionResult.js'
import type { PermissionMode } from './PermissionMode.js'

const REMOVAL_WAIVER_DISQUALIFYING_TOOLS = new Set([
  BASH_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  'Edit',
  'Write',
  'Read',
  'MultiEdit',
  'NotebookEdit',
  '*',
])

const REMOVAL_WAIVER_EPHEMERAL_SOURCES = new Set(['cliArg', 'session'])

/**
 * Official 2.1.328 `Ir().removalWaiverRulesClear` (`chunk@289034284.js@211038`,
 * `chunk@294254613.js@3741033`): monotonic one-way latch. Once set to `false`
 * (due to disqualifying deny/ask rules, `blockReadsOutsideWorkingDirectories`,
 * or an active `PermissionRequest` hook), it stays `false` for the rest of the
 * session so clearing rules mid-session cannot unlock dangerous-removal waivers.
 * Official 2.1.331 [$e-095]: per-root-session `RootSessionSlot`.
 */
const removalWaiverRulesClearBySession = new RootSessionSlot<{
  clear: boolean | undefined
}>(() => ({ clear: undefined }))

function getRemovalWaiverSlot(): { clear: boolean | undefined } {
  return removalWaiverRulesClearBySession.of(getBootstrapSession())
}

export function isWaivableBypassSafetyCheck(check: {
  circuitBreaker?: string
  also?: readonly string[]
}): boolean {
  if (!check.circuitBreaker) return false
  if (!Object.hasOwn(CIRCUIT_BREAKER_POLICY, check.circuitBreaker)) return false
  const policy =
    CIRCUIT_BREAKER_POLICY[check.circuitBreaker as CircuitBreakerName]
  if (!policy.bypassImmune || !policy.waivableInBypass) return false
  // Any secondary unwaivable breaker in `also` prevents waiver.
  return !isUnwaivableBypassImmuneSafetyCheck(check)
}

/** Official 2.1.328 `Fl(e)` (`chunk@289034284.js`): disqualifying rules/blocks check. */
function hasRemovalWaiverDisqualifyingRules(
  toolPermissionContext: ToolPermissionContext,
): boolean {
  if (toolPermissionContext.blockReadsOutsideWorkingDirectories === true) {
    return true
  }
  const ruleMaps = [
    toolPermissionContext.alwaysDenyRules,
    toolPermissionContext.alwaysAskRules,
  ]
  for (const bySource of ruleMaps) {
    if (!bySource) continue
    for (const [source, rawRules] of Object.entries(bySource)) {
      if (!rawRules) continue
      for (const rawRule of rawRules) {
        const parsed = permissionRuleValueFromString(rawRule)
        if (
          REMOVAL_WAIVER_EPHEMERAL_SOURCES.has(source) &&
          parsed.ruleContent === undefined
        ) {
          continue
        }
        if (REMOVAL_WAIVER_DISQUALIFYING_TOOLS.has(parsed.toolName)) {
          return true
        }
      }
    }
  }
  return false
}

/** Official 2.1.328 `Czr` / `pG('PermissionRequest')`: true when any PermissionRequest hook is active. */
function hasActivePermissionRequestHook(
  context?: Pick<ToolUseContext, 'getAppState'>,
): boolean {
  for (const source of getEnabledSettingSources()) {
    const hooks = getSettingsForSource(source)?.hooks?.PermissionRequest
    if (Array.isArray(hooks) && hooks.length > 0) {
      return true
    }
  }
  const policyHooks =
    getSettingsForSource('policySettings')?.hooks?.PermissionRequest
  if (Array.isArray(policyHooks) && policyHooks.length > 0) {
    return true
  }
  try {
    const sessionHooks = context?.getAppState?.()?.sessionHooks
    if (sessionHooks instanceof Map) {
      for (const store of sessionHooks.values()) {
        const matchers = store?.hooks?.PermissionRequest
        if (Array.isArray(matchers) && matchers.length > 0) {
          return true
        }
      }
    }
  } catch {
    // If app state is unavailable, fall through to settings-only check
  }
  return false
}

/** Official `Tlr(e)` + `Czr(context)`: monotonically latch `removalWaiverRulesClear`. */
export function checkAndLatchRemovalWaiverRulesClear(
  toolPermissionContext: ToolPermissionContext,
  context?: Pick<ToolUseContext, 'getAppState'>,
): void {
  if (
    !isEnvTruthy(process.env.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS)
  ) {
    return
  }
  const slot = getRemovalWaiverSlot()
  if (
    hasRemovalWaiverDisqualifyingRules(toolPermissionContext) ||
    hasActivePermissionRequestHook(context)
  ) {
    slot.clear = false
  } else if (slot.clear === undefined) {
    slot.clear = true
  }
}

/**
 * Official 2.1.328 `tes(e) && pG('PermissionRequest') === 'none'`:
 * Waive `waivableInBypass` dangerous-removal prompts ONLY when
 * `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS` is truthy (and not in a
 * child session), no `PermissionRequest` hook is active, and
 * `removalWaiverRulesClear` has never been invalidated.
 */
export function isRemovalWaiverAllowed(
  toolPermissionContext: ToolPermissionContext,
  context?: Pick<ToolUseContext, 'getAppState'>,
): boolean {
  if (
    !isEnvTruthy(
      process.env.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS,
    ) ||
    isEnvTruthy(process.env.CLAUDE_CODE_CHILD_SESSION)
  ) {
    return false
  }
  checkAndLatchRemovalWaiverRulesClear(toolPermissionContext, context)
  return (
    getRemovalWaiverSlot().clear === true &&
    !hasActivePermissionRequestHook(context)
  )
}

export function getRemovalWaiverRulesClearForTesting(): boolean | undefined {
  return removalWaiverRulesClearBySession.peek(getBootstrapSession())?.clear
}

export function resetRemovalWaiverRulesClearForTesting(): void {
  const slot = removalWaiverRulesClearBySession.peek(getBootstrapSession())
  if (slot) {
    slot.clear = undefined
  }
}

type SplendidHorizonConfig = {
  enabled: boolean
  showDialog: boolean
  denyOnHostCard: boolean
  timeoutMs: number
  maxDialogTimeouts: number
}

const SPLENDID_HORIZON_DEFAULTS: SplendidHorizonConfig = {
  enabled: true,
  showDialog: true,
  denyOnHostCard: true,
  timeoutMs: 120_000,
  maxDialogTimeouts: 3,
}

/**
 * densable `wP()` (#1171): GrowthBook config for `tengu_splendid_horizon`
 * controlling dangerous `rm`/`rmdir` deny in bypassPermissions mode on host cards.
 */
export function getSplendidHorizonConfig(): SplendidHorizonConfig {
  const { value: raw, source } = getFeatureValueWithSource<
    Partial<SplendidHorizonConfig>
  >('tengu_splendid_horizon', {})
  return {
    enabled: process.env.CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT
      ? false
      : typeof raw?.enabled === 'boolean' && source === 'payload'
        ? raw.enabled
        : SPLENDID_HORIZON_DEFAULTS.enabled,
    showDialog:
      typeof raw?.showDialog === 'boolean'
        ? raw.showDialog
        : SPLENDID_HORIZON_DEFAULTS.showDialog,
    denyOnHostCard:
      typeof raw?.denyOnHostCard === 'boolean'
        ? raw.denyOnHostCard
        : SPLENDID_HORIZON_DEFAULTS.denyOnHostCard,
    timeoutMs:
      typeof raw?.timeoutMs === 'number' &&
      Number.isFinite(raw.timeoutMs) &&
      raw.timeoutMs >= 5000 &&
      raw.timeoutMs <= 3_600_000
        ? raw.timeoutMs
        : SPLENDID_HORIZON_DEFAULTS.timeoutMs,
    maxDialogTimeouts:
      typeof raw?.maxDialogTimeouts === 'number' &&
      Number.isInteger(raw.maxDialogTimeouts) &&
      raw.maxDialogTimeouts >= 0 &&
      raw.maxDialogTimeouts <= 100
        ? raw.maxDialogTimeouts
        : SPLENDID_HORIZON_DEFAULTS.maxDialogTimeouts,
  }
}

/**
 * densable `Ra` (#1171): locate a `dangerousRemoval` safetyCheck reason
 * directly or inside `subcommandResults`.
 */
export function findDangerousRemovalReason(
  decisionReason: PermissionDecisionReason | undefined,
): PermissionDecisionReason | undefined {
  if (!decisionReason) return undefined
  if (
    decisionReason.type === 'safetyCheck' &&
    decisionReason.circuitBreaker === 'dangerousRemoval'
  ) {
    return decisionReason
  }
  if (decisionReason.type === 'subcommandResults') {
    for (const sub of decisionReason.reasons.values()) {
      if (sub.behavior === 'ask') {
        const found = findDangerousRemovalReason(sub.decisionReason)
        if (found) return found
      }
    }
  }
  return undefined
}

const HOST_CARD_ENTRYPOINTS = new Set([
  'claude-desktop',
  'claude-desktop-3p',
  'claude-vscode',
])

export function isHostCardEntrypoint(): boolean {
  const ep = process.env.CLAUDE_CODE_ENTRYPOINT
  return ep !== undefined && HOST_CARD_ENTRYPOINTS.has(ep)
}

function formatDangerousRmBypassDenyMessage(
  innerMessage: string,
  timeoutCount?: number,
): string {
  const countNote =
    timeoutCount !== undefined
      ? `The prompt for such removals has already gone unanswered ${timeoutCount} times in this session, so it was not shown again. `
      : ''
  return `Dangerous removal blocked in bypassPermissions mode, not by the user. The check stops removals that can delete far more than intended: a system, home or workspace directory, or a target it cannot resolve, such as a shell variable that, if unset or empty, turns this into \`rm -rf /\` or \`rm -rf /*\`. Only a person may approve such a removal, and no person did (the permission prompt timed out, or none was shown). ${countNote}The command was NOT run; do not claim it succeeded. Do not work around the check by splitting, scripting, or re-issuing the removal through another tool or shell: the check exists because a removal like this can destroy the user's data, and getting past it would not make it safe. If the text below suggests a safe rewrite, run that instead; it goes through the same check.\n\n${innerMessage}`
}

/**
 * Official 325 `Wyo(e, n)` — extract the nested safetyCheck message when the
 * outer result is a `subcommandResults` wrapper.
 */
function extractSafetyCheckMessage(
  result: PermissionDecision & { behavior: 'ask' },
  reason: PermissionDecisionReason,
): string {
  if (result.decisionReason?.type === 'subcommandResults') {
    for (const sub of result.decisionReason.reasons.values()) {
      if (sub.behavior === 'ask' && sub.decisionReason === reason) {
        return sub.message
      }
    }
  }
  return result.message
}

/**
 * densable `uVn` (#1171): in bypassPermissions mode on host-card surfaces
 * (Desktop, VS Code), deny dangerous `rm`/`rmdir` at once with a rewrite hint.
 */
export function applySplendidHorizonBypassDeny(
  result: PermissionDecision,
  effectiveMode: PermissionMode,
  isHostCard = isHostCardEntrypoint(),
  config: SplendidHorizonConfig = getSplendidHorizonConfig(),
): PermissionDecision {
  if (effectiveMode !== 'bypassPermissions' || result.behavior !== 'ask') {
    return result
  }
  const dangerousReason = findDangerousRemovalReason(result.decisionReason)
  if (!dangerousReason || !config.enabled) return result
  if (!isHostCard || !config.denyOnHostCard) return result
  return {
    behavior: 'deny',
    message: formatDangerousRmBypassDenyMessage(
      extractSafetyCheckMessage(result, dangerousReason),
    ),
    decisionReason: dangerousReason,
  }
}

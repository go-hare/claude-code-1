import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type { ToolPermissionContext } from '../../Tool.js'
import type { PermissionRule, PermissionBehavior } from './PermissionRule.js'
import { shouldAllowManagedPermissionRulesOnly } from './permissionsLoader.js'
import type { PermissionUpdateDestination } from './PermissionUpdateSchema.js'
import {
  applyPermissionUpdate,
  applyPermissionUpdates,
} from './PermissionUpdate.js'
import { SETTING_SOURCES } from '../settings/constants.js'
import { settingsHaveBlockWritesOutsideWorkingDirectories } from './filesystem.js'
import { applyBlockWritesOutsideWorkingDirectories } from './permissionSetup.js'
import { settingsHaveBlockFileToolReadsOutsideWorkingDirectories } from './outsideReads.js'
import {
  detachedLetGoPermissionDeny,
  recordPermissionPipelineResult,
} from './pipelineState.js'
import { evaluateToolPermission } from './permissionEvaluator.js'
import { checkAndLatchRemovalWaiverRulesClear } from './removalWaiver.js'
import { convertRulesToUpdates } from './rulePersistence.js'

export { isEvalConfined } from './evalConfined.js'
export {
  permissionRuleSourceDisplayString,
  isAutoModeDroppedHearthbotAllow,
  getAllowRules,
  findSafetyCheckDecision,
  applyDenyInsteadOfPrompting,
  avoidsPromptsByNature,
  hasMatchedAskRule,
  isPermissionContextAutoMode,
  createPermissionRequestMessage,
  getDenyRules,
  getAskRules,
  getMcpServerRuleNames,
  standsInForBuiltInArtifactTool,
  stripCommandAllowedToolsForBackgroundAgent,
  toolMatchesRule,
  toolAlwaysAllowedRule,
  isMcpServerPolicyAskReason,
  isPlanModeWriteFloorForMcpServerPolicy,
  getAutoModeDenialAllowRuleToolName,
  isSandboxAutoAllowSuspended,
  stripWholeToolGrantsForAsk,
  getDenyRuleForTool,
  getAskRuleForTool,
  getDenyRuleForAgent,
  filterDeniedAgents,
  getRuleByContentsForTool,
  getRuleByContentsForToolName,
  isFileToolOutsideReadFenceActive,
} from './ruleMatching.js'
export {
  checkAndLatchRemovalWaiverRulesClear,
  isRemovalWaiverAllowed,
  getRemovalWaiverRulesClearForTesting,
  resetRemovalWaiverRulesClearForTesting,
  getSplendidHorizonConfig,
  findDangerousRemovalReason,
  isHostCardEntrypoint,
  applySplendidHorizonBypassDeny,
} from './removalWaiver.js'
export {
  mustAskPersonForPermission,
  SAFETY_CHECK_FLAGGED_ASK_MESSAGE,
  PRIOR_REFUSAL_ASK_MESSAGE,
  PRIOR_REFUSAL_DECISION_REASON,
  SAFETY_CHECK_FLAGGED_DECISION_REASON,
  AGENT_CALL_SAFETY_CHECK_DENY,
  buildUnjudgedHandoffDeny,
  isNonMcpReadOnlyToolCall,
  recordPersonDeclinedInTurn,
  hasPersonDeclinedInTurn,
  applyPriorRefusalOrSafetyCheckEscalation,
  PROJECT_DOC_SAFETY_UNAVAILABLE_MESSAGE,
  PROJECT_DOC_ASK_MESSAGE,
  PROJECT_DOC_FLAGGED_REASON,
  PROJECT_DOC_PRIOR_REFUSAL_REASON,
  PROJECT_DOC_EVERY_CALL_REASON,
  buildProjectDocApprovalAsk,
  applyProjectDocSaveVerdict,
  hasPriorRefusedProjectDocMutation,
  buildProjectDocMutationAskForReason,
  FIRST_FILE_SEND_REFUSAL_MESSAGES,
  applyFirstFileSendGuard,
  containsCodeModeUnicodeEscape,
} from './safetyGuards.js'
export {
  hasEvaluatedToolCheckForCall,
  stripToolCheckHookResult,
  evaluatePermissionWithToolCheck,
} from './toolCheckEvaluation.js'
export {
  consumeClassifierOverflowCompact,
  markClassifierOverflowCompactSpent,
  requestClassifierOverflowCompact,
  detachedLetGoPermissionDeny,
  HELD_FOR_QUEUED_MESSAGE_TOOL_RESULT,
  HELD_FOR_QUEUED_MESSAGE_DECISION_REASON,
  askIsHeldForQueuedMessage,
  recordPermissionPipelineResult,
  consumePermissionPipelineResult,
} from './pipelineState.js'
export {
  deletePermissionRule,
  applyPermissionRulesToPermissionContext,
} from './rulePersistence.js'
export {
  isCoworkCloudAutoHookAllowBlocked,
  checkRemoteNativeToolPermissionOverride,
  checkRuleBasedPermissions,
} from './ruleEvaluation.js'

export const hasPermissionsToUseTool: CanUseToolFn = async (...args) => {
  const toolUseID = args[4]
  const before = detachedLetGoPermissionDeny(toolUseID)
  if (before) {
    recordPermissionPipelineResult(toolUseID, before)
    return before
  }
  const result = await evaluateToolPermission(...args)
  const finalResult = detachedLetGoPermissionDeny(toolUseID) ?? result
  recordPermissionPipelineResult(toolUseID, finalResult)
  return finalResult
}

/**
 * Sync permission rules from disk (replacement - for settings changes)
 */
export function syncPermissionRulesFromDisk(
  toolPermissionContext: ToolPermissionContext,
  rules: PermissionRule[],
): ToolPermissionContext {
  // Official 2.1.328 (`chunk@294254613.js@3740800`): check BEFORE clearing so
  // removing prior deny/ask rules mid-session cannot retroactively unlock
  // `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS` removal waivers.
  checkAndLatchRemovalWaiverRulesClear(toolPermissionContext)

  let context = toolPermissionContext

  // Official 2.1.328 `jYn` (`chunk@294254613.js @3740296`):
  // When allowManagedPermissionRulesOnly is enabled, clear user/project/local
  // rules for all behaviors, and clear ONLY `'allow'` for `'cliArg'`/`'session'`
  // (preserving `'deny'`/`'ask'` so `--disallowedTools` is never wiped).
  if (shouldAllowManagedPermissionRulesOnly()) {
    const sourcesToClear: PermissionUpdateDestination[] = [
      'userSettings',
      'projectSettings',
      'localSettings',
      'cliArg',
      'session',
    ]
    const behaviors: PermissionBehavior[] = ['allow', 'deny', 'ask']

    for (const source of sourcesToClear) {
      for (const behavior of behaviors) {
        if (
          (source === 'cliArg' || source === 'session') &&
          behavior !== 'allow'
        ) {
          continue
        }
        context = applyPermissionUpdate(context, {
          type: 'replaceRules',
          rules: [],
          behavior,
          destination: source,
        })
      }
    }
  }

  // Clear all 5 SettingSource destinations (`Gs`: userSettings, projectSettings,
  // localSettings, flagSettings, policySettings) across all behaviors before
  // replaying updates so removed rules from any settings tier never persist.
  for (const settingSource of SETTING_SOURCES) {
    for (const behavior of ['allow', 'deny', 'ask'] as PermissionBehavior[]) {
      context = applyPermissionUpdate(context, {
        type: 'replaceRules',
        rules: [],
        behavior,
        destination: settingSource as unknown as PermissionUpdateDestination,
      })
    }
  }

  const updates = convertRulesToUpdates(rules, 'replaceRules')
  let next = applyPermissionUpdates(context, updates)
  if (settingsHaveBlockWritesOutsideWorkingDirectories()) {
    next = applyBlockWritesOutsideWorkingDirectories(next)
  }
  if (settingsHaveBlockFileToolReadsOutsideWorkingDirectories()) {
    next = {
      ...next,
      blockFileToolReadsOutsideWorkingDirectories: true,
    } as ToolPermissionContext
  }
  // Official `jYn` end (`Tlr(h); Czr(void 0)`): latch after replacing rules too.
  checkAndLatchRemovalWaiverRulesClear(next)
  return next
}

/**
 * Official 2.1.345 (#294): Managed-only `permissions.webFetchAllowRulesSkipAsk`.
 * When true in `policySettings`, specific WebFetch site allow rules short-circuit
 * before broad/catch-all WebFetch ask rules (deny rules still win).
 */
export function shouldWebFetchAllowRulesSkipAsk(): boolean {
  try {
    const { getSettingsForSource } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../settings/settings.js') as typeof import('../settings/settings.js')
    return (
      getSettingsForSource('policySettings')?.permissions
        ?.webFetchAllowRulesSkipAsk === true
    )
  } catch {
    return false
  }
}

/**
 * Official 2.1.340 (#166): Identify browser and simulator MCP server actions
 * (e.g. Playwright clicks/navigation, iOS/Android simulator MCP tools) that
 * must NOT short-circuit via user allow rules ahead of the auto-mode safety
 * classifier.
 */
const BROWSER_OR_SIMULATOR_MCP_RE =
  /^mcp__(?:[^_]*?(?:playwright|puppeteer|browser|chrome|selenium|cypress|webdriver|ios[-_]?sim|android[-_]?sim|simulator|emulator|mobile|appium|xcuitest|idb)[^_]*?)__/i

export function isBrowserOrSimulatorMcpTool(toolName: string): boolean {
  return BROWSER_OR_SIMULATOR_MCP_RE.test(toolName)
}

export type HookApprovalOrigin =
  | 'userSettings'
  | 'projectSettings'
  | 'localSettings'
  | 'policySettings'
  | 'flagSettings'
  | 'plugin'
  | 'skill'
  | 'command'
  | 'agent'
  | string
  | undefined

/**
 * Official 2.1.345 (#351): In auto mode (`mode === 'auto'`), ignore `allow`
 * approvals from hooks defined in skills, commands, or agents; hooks in
 * settings (`userSettings`/`projectSettings`/`localSettings`/`policySettings`/
 * `flagSettings`) and plugins can still approve.
 */
export {
  filterClassifierDisallowedTools,
  leavesAutoModeUnchecked,
} from './yoloClassifier.js'

export function shouldIgnoreAutoModeHookApproval(
  mode: string,
  hookOrigin: HookApprovalOrigin,
): boolean {
  if (mode !== 'auto') return false
  if (!hookOrigin) return false
  return (
    hookOrigin === 'skill' || hookOrigin === 'command' || hookOrigin === 'agent'
  )
}

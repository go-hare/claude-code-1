import { feature } from 'bun:bundle'
import {
  SETTING_SOURCES,
  getSettingSourceDisplayNameLowercase,
  type SettingSource,
} from '../settings/constants.js'
import type {
  PermissionRuleSource,
  PermissionRule,
  PermissionBehavior,
} from './PermissionRule.js'
import {
  buildMcpToolName,
  mcpInfoFromString,
  getToolNameForPermissionCheck,
} from '../../services/mcp/mcpStringUtils.js'
import {
  parseMcpParamRuleContent,
  permissionRuleValueFromString,
  permissionRuleValueToString,
} from './permissionRuleParser.js'
import type { ToolPermissionContext, ToolUseContext, Tool } from '../../Tool.js'
import { isAutoModeFilteringActive, isBroadRule } from './broadRuleFilter.js'
import { isEvalConfined } from './evalConfined.js'
import type {
  PermissionDecisionReason,
  PermissionResult,
  PermissionDecision,
} from './PermissionResult.js'
import { getSettingsForSource } from '../settings/settings.js'
import { applyPluginToolListDenyRules } from '../plugins/pluginToolList.js'
import { getToolPermissionContextFromLayers } from '../../engine/permissionLayerReaders.js'
import { extractOutputRedirections } from '../bash/commands.js'
import { plural } from '../stringUtils.js'
import { permissionModeTitle } from './PermissionMode.js'
import { normalizeNameForMCP } from '../../services/mcp/normalization.js'
import type { MCPServerConnection } from '../../services/mcp/types.js'
import {
  toolMatchesWithConnectorAliases,
  expandConnectorToolAliases,
} from '../../services/mcp/utils.js'
import { getAgentContext } from '../agentContext.js'
import { isChromeMcpReadOnlyTool } from '../claudeInChrome/chromeMcpReadOnly.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { POWERSHELL_TOOL_NAME } from 'src/tools/PowerShellTool/toolName.js'
import { SandboxManager } from '../sandbox/sandbox-adapter.js'
import { isSandboxAutoAllowSuspendedInLayers } from '../../engine/hostPermissionLayers.js'
import type { PermissionUpdate } from './PermissionUpdateSchema.js'
import { logError } from '../log.js'
import {
  contextBlocksOutsideReads,
  isAutoModeOrPlanActingAsAuto,
} from './outsideReads.js'

const autoModeStateModule = feature('TRANSCRIPT_CLASSIFIER')
  ? (require('./autoModeState.js') as typeof import('./autoModeState.js'))
  : null

const PERMISSION_RULE_SOURCES = [
  ...SETTING_SOURCES,
  'cliArg',
  'command',
  'session',
  // densable Ryl — dynamic MCP tools[].permission_policy buckets
  'mcpServerPolicy',
  // densable 2.1.248 #1 rrn toolsNarrowing
  'toolsNarrowing',
  // densable hostCredential — cloud-session credential guard
  'hostCredential',
] as const satisfies readonly PermissionRuleSource[]

export function permissionRuleSourceDisplayString(
  source: PermissionRuleSource,
): string {
  return getSettingSourceDisplayNameLowercase(source)
}

/**
 * densable `pNo` @177781217 / `t6n` @179623476 — CCR hearthbot MCP leaves
 * whose whole-tool allow is dropped while xa auto-filter is on (`fa(Pc,e)`
 * with `Pc="hearthbot"`). Wrap `buildMcpToolName`; do not invent chrome FQNs.
 */
const HEARTHBOT_AUTO_DROPPED_ALLOW_TOOLS = new Set(
  [
    'update_memory',
    'update_message',
    'set_thread_resolved',
    'switch_model',
    'pin_artifact',
    'unpin_artifact',
    'report_issue',
    'set_time_zone',
    'cookie_sign_in_request',
    'post_widget',
    'suggest_connectors',
  ].map(leaf => buildMcpToolName('hearthbot', leaf)),
)

/** densable `t6n` — hearthbot FQN whole-tool allow skip under xa. */
export function isAutoModeDroppedHearthbotAllow(toolName: string): boolean {
  return HEARTHBOT_AUTO_DROPPED_ALLOW_TOOLS.has(toolName)
}

/**
 * Official 2.1.327 (#441, SEA `J` / `Se` WeakMap):
 * Cache parsed permission rules and a per-tool index (`withContentByToolName`)
 * per rule-string array so sessions with tens of thousands of connector tool
 * permissions do not re-parse every rule string on every tool call / turn.
 */
type ParsedRuleBucket = {
  readonly rules: readonly PermissionRule[]
  readonly withContentByToolName: ReadonlyMap<string, readonly PermissionRule[]>
}

type CachedRuleBucketEntry = {
  readonly source: PermissionRuleSource
  readonly ruleBehavior: PermissionBehavior
  readonly ruleStrings: readonly string[]
  readonly parsed: ParsedRuleBucket
}

const parsedRuleBucketCache = new WeakMap<
  readonly string[],
  CachedRuleBucketEntry
>()

function clonePermissionRule(rule: PermissionRule): PermissionRule {
  return {
    source: rule.source,
    ruleBehavior: rule.ruleBehavior,
    ruleValue: { ...rule.ruleValue },
  }
}

function getParsedRuleBucket(
  rawRules: readonly string[],
  source: PermissionRuleSource,
  ruleBehavior: PermissionBehavior,
): ParsedRuleBucket {
  const cached = parsedRuleBucketCache.get(rawRules)
  if (
    cached !== undefined &&
    cached.source === source &&
    cached.ruleBehavior === ruleBehavior &&
    cached.ruleStrings.length === rawRules.length
  ) {
    // Official 2.1.353 (#240): O(1) cache hit when the rule array is frozen.
    if (Object.isFrozen(rawRules)) {
      return cached.parsed
    }
    let same = true
    for (let i = 0; i < rawRules.length; i++) {
      if (cached.ruleStrings[i] !== rawRules[i]) {
        same = false
        break
      }
    }
    if (same) {
      return cached.parsed
    }
  }

  const snapshot = rawRules.slice()
  const rules: PermissionRule[] = []
  const withContentByToolName = new Map<string, PermissionRule[]>()
  for (const ruleString of snapshot) {
    const ruleValue = Object.freeze(permissionRuleValueFromString(ruleString))
    const rule: PermissionRule = Object.freeze({
      source,
      ruleBehavior,
      ruleValue,
    })
    rules.push(rule)
    if (ruleValue.ruleContent !== undefined) {
      const bucket = withContentByToolName.get(ruleValue.toolName)
      if (bucket === undefined) {
        withContentByToolName.set(ruleValue.toolName, [rule])
      } else {
        bucket.push(rule)
      }
    }
  }
  const parsed: ParsedRuleBucket = { rules, withContentByToolName }
  parsedRuleBucketCache.set(rawRules, {
    source,
    ruleBehavior,
    ruleStrings: snapshot,
    parsed,
  })
  return parsed
}

function collectRulesForBehavior(
  rulesBySource: Partial<Record<PermissionRuleSource, readonly string[]>>,
  sources: readonly PermissionRuleSource[],
  behavior: PermissionBehavior,
  onlyWithContentForTool?: string,
): PermissionRule[] {
  const out: PermissionRule[] = []
  for (const source of sources) {
    const rawRules = rulesBySource[source]
    if (!rawRules || rawRules.length === 0) continue
    const bucket = getParsedRuleBucket(rawRules, source, behavior)
    const slice =
      onlyWithContentForTool !== undefined
        ? (bucket.withContentByToolName.get(onlyWithContentForTool) ?? [])
        : bucket.rules
    for (const rule of slice) {
      out.push(rule)
    }
  }
  return out
}

export function getAllowRules(
  context: ToolPermissionContext,
): PermissionRule[] {
  // Auto-mode broad-rule filter (official `PL4` + `ERH`).
  // When active, broad Bash/PowerShell/Agent allow rules are dropped so the
  // classifier can evaluate each invocation individually.
  const filterBroadRules = isAutoModeFilteringActive(
    context.mode,
    autoModeStateModule?.isAutoModeActive() ?? false,
    context.servedCall === true,
  )
  const sources = isEvalConfined()
    ? (['cliArg'] as const satisfies readonly PermissionRuleSource[])
    : PERMISSION_RULE_SOURCES
  const rules = collectRulesForBehavior(
    context.alwaysAllowRules,
    sources,
    'allow',
  )
  const out: PermissionRule[] = []
  for (const rule of rules) {
    if (
      filterBroadRules &&
      (isBroadRule(rule.ruleValue.toolName, rule.ruleValue.ruleContent) ||
        isAutoModeDroppedHearthbotAllow(rule.ruleValue.toolName))
    ) {
      continue
    }
    out.push(clonePermissionRule(rule))
  }
  return out
}

type SafetyCheckDecisionReason = Extract<
  PermissionDecisionReason,
  { type: 'safetyCheck' }
>

/**
 * densable W9 — walk decisionReason (including nested subcommandResults) for a
 * safetyCheck matching the optional predicate.
 */
export function findSafetyCheckDecision(
  decisionReason: PermissionDecisionReason | undefined,
  predicate: (check: SafetyCheckDecisionReason) => boolean = () => true,
): SafetyCheckDecisionReason | undefined {
  if (!decisionReason) return undefined
  if (decisionReason.type === 'safetyCheck') {
    return predicate(decisionReason) ? decisionReason : undefined
  }
  if (decisionReason.type === 'subcommandResults') {
    for (const sub of decisionReason.reasons.values()) {
      const nested = findSafetyCheckDecision(sub.decisionReason, predicate)
      if (nested) return nested
    }
  }
  return undefined
}

/**
 * densable BTe @177386524 — auto, or plan acting as auto:
 * `plan && servedCall!==true && Jf() && !isBypassPermissionsModeAvailable`.
 * Do not substitute prePlanMode inherit (that's plan+bypass class, not BTe).
 */
/**
 * Official 2.1.319 #1703 (`Ave` / `u$r` / `sI`):
 * `permissions.denyInsteadOfPrompting` is read from trusted settings sources
 * (`userSettings`, `flagSettings`, `policySettings`; project/local settings are
 * ignored, and `true` in any trusted source wins).
 */
export type ToolPermissionContextWithDenyInsteadOfPrompting =
  ToolPermissionContext

const TRUSTED_DENY_INSTEAD_OF_PROMPTING_SOURCES: readonly SettingSource[] = [
  'userSettings',
  'flagSettings',
  'policySettings',
]

export function isDenyInsteadOfPromptingEnabled(): boolean {
  if (isEvalConfined()) return false
  return TRUSTED_DENY_INSTEAD_OF_PROMPTING_SOURCES.some(source => {
    const perms = getSettingsForSource(source)?.permissions as
      | { denyInsteadOfPrompting?: boolean }
      | undefined
    return perms?.denyInsteadOfPrompting === true
  })
}

export function applyDenyInsteadOfPrompting(
  context: ToolPermissionContext,
): ToolPermissionContext {
  const enabled = isDenyInsteadOfPromptingEnabled()
  if (enabled === (context.denyInsteadOfPrompting === true)) {
    return context
  }
  const avoidsByNature =
    context.avoidsPromptsByNature === true ||
    (context.shouldAvoidPermissionPrompts === true &&
      context.denyInsteadOfPrompting !== true)
  return {
    ...context,
    denyInsteadOfPrompting: enabled,
    ...(avoidsByNature ? { avoidsPromptsByNature: true } : {}),
    shouldAvoidPermissionPrompts: enabled || avoidsByNature,
  }
}

/**
 * Official `sI(e)`: returns true when prompts are avoided by nature (headless /
 * background / subagent), rather than solely because `permissions.denyInsteadOfPrompting`
 * is set in an interactive session.
 */
export function avoidsPromptsByNature(context: ToolPermissionContext): boolean {
  return (
    context.shouldAvoidPermissionPrompts === true &&
    (context.denyInsteadOfPrompting !== true ||
      context.avoidsPromptsByNature === true)
  )
}

export function getEffectiveToolPermissionContext(
  context: ToolUseContext,
): ToolPermissionContext {
  return applyPluginToolListDenyRules(
    applyDenyInsteadOfPrompting(
      stripCommandAllowedToolsForBackgroundAgent(
        getToolPermissionContextFromLayers(context),
        context,
      ),
    ),
  )
}

/**
 * Official 2.1.319 #1807 (`t1t` + `ev`):
 * Returns true when a permission result carries an explicit `ask` rule,
 * either directly in `decisionReason`, nested inside `subcommandResults`,
 * or via `matchedAskRule` (e.g. Monitor `ws` under a Bash ask rule).
 */
export function hasAskRuleInDecisionReason(
  reason: PermissionDecisionReason | undefined,
): boolean {
  if (reason?.type === 'rule' && reason.rule.ruleBehavior === 'ask') {
    return true
  }
  if (reason?.type === 'subcommandResults') {
    for (const sub of reason.reasons.values()) {
      if (
        sub.behavior === 'ask' &&
        hasAskRuleInDecisionReason(sub.decisionReason)
      ) {
        return true
      }
    }
  }
  return false
}

export function hasMatchedAskRule(
  result: PermissionResult | undefined,
): boolean {
  if (!result || result.behavior !== 'ask') return false
  return (
    hasAskRuleInDecisionReason(result.decisionReason) ||
    result.matchedAskRule?.ruleBehavior === 'ask'
  )
}

export function isPermissionContextAutoMode(
  context: ToolPermissionContext,
): boolean {
  if (context.mode === 'auto') return true
  if (
    context.mode === 'plan' &&
    context.servedCall !== true &&
    (autoModeStateModule?.isAutoModeActive() ?? false) &&
    context.isBypassPermissionsModeAvailable !== true
  ) {
    return true
  }
  return false
}

/**
 * Creates a permission request message that explain the permission request
 */
export function createPermissionRequestMessage(
  toolName: string,
  decisionReason?: PermissionDecisionReason,
): string {
  // Handle different decision reason types
  if (decisionReason) {
    if (
      (feature('BASH_CLASSIFIER') || feature('TRANSCRIPT_CLASSIFIER')) &&
      decisionReason.type === 'classifier'
    ) {
      return `Classifier '${decisionReason.classifier}' requires approval for this ${toolName} command: ${decisionReason.reason}`
    }
    switch (decisionReason.type) {
      case 'hook': {
        const hookMessage = decisionReason.reason
          ? `Hook '${decisionReason.hookName}' blocked this action: ${decisionReason.reason}`
          : `Hook '${decisionReason.hookName}' requires approval for this ${toolName} command`
        return hookMessage
      }
      case 'rule': {
        const ruleString = permissionRuleValueToString(
          decisionReason.rule.ruleValue,
        )
        const sourceString = permissionRuleSourceDisplayString(
          decisionReason.rule.source,
        )
        return `Permission rule '${ruleString}' from ${sourceString} requires approval for this ${toolName} command`
      }
      case 'subcommandResults': {
        const needsApproval: string[] = []
        for (const [cmd, result] of decisionReason.reasons) {
          if (result.behavior === 'ask' || result.behavior === 'passthrough') {
            // Strip output redirections for display to avoid showing filenames as commands
            // Only do this for Bash tool to avoid affecting other tools
            if (toolName === 'Bash') {
              const { commandWithoutRedirections, redirections } =
                extractOutputRedirections(cmd)
              // Only use stripped version if there were actual redirections
              const displayCmd =
                redirections.length > 0 ? commandWithoutRedirections : cmd
              needsApproval.push(displayCmd)
            } else {
              needsApproval.push(cmd)
            }
          }
        }
        if (needsApproval.length > 0) {
          const n = needsApproval.length
          return `This ${toolName} command contains multiple operations. The following ${plural(n, 'part')} ${plural(n, 'requires', 'require')} approval: ${needsApproval.join(', ')}`
        }
        return `This ${toolName} command contains multiple operations that require approval`
      }
      case 'permissionPromptTool':
        return `Tool '${decisionReason.permissionPromptToolName}' requires approval for this ${toolName} command`
      case 'sandboxOverride':
        return 'Run outside of the sandbox'
      case 'workingDir':
        return decisionReason.reason
      case 'safetyCheck':
      case 'other':
        return decisionReason.reason
      case 'mode': {
        const modeTitle = permissionModeTitle(decisionReason.mode)
        return `Current permission mode (${modeTitle}) requires approval for this ${toolName} command`
      }
      case 'asyncAgent':
        return decisionReason.reason
    }
  }

  // Default message without listing allowed commands
  const message = `Claude requested permissions to use ${toolName}, but you haven't granted it yet.`

  return message
}

export function getDenyRules(context: ToolPermissionContext): PermissionRule[] {
  return collectRulesForBehavior(
    context.alwaysDenyRules,
    PERMISSION_RULE_SOURCES,
    'deny',
  ).map(clonePermissionRule)
}

export function getAskRules(context: ToolPermissionContext): PermissionRule[] {
  return collectRulesForBehavior(
    context.alwaysAskRules,
    PERMISSION_RULE_SOURCES,
    'ask',
  ).map(clonePermissionRule)
}

const MCP_PREFIX = 'mcp__'

// Official 2.1.353 (#240): Memoize compiled tool-name wildcard matchers so
// turns with many permission rules avoid splitting & recreating closures per check.
const MAX_TOOL_WILDCARD_CACHE_SIZE = 4096
const compiledToolWildcardCache = new Map<string, (value: string) => boolean>()

function compileWildcardMatcher(pattern: string): (value: string) => boolean {
  const cached = compiledToolWildcardCache.get(pattern)
  if (cached !== undefined) {
    return cached
  }
  const parts = pattern.split('*')
  const head = parts[0] ?? ''
  let matcher: (value: string) => boolean
  if (parts.length === 1) {
    matcher = value => head === value
  } else {
    const tail = parts.at(-1) ?? ''
    const middle = parts.slice(1, -1).filter(p => p !== '')
    matcher = value => {
      const endLimit = value.length - tail.length
      if (
        endLimit < head.length ||
        !value.startsWith(head) ||
        !value.endsWith(tail)
      ) {
        return false
      }
      let cursor = head.length
      for (const part of middle) {
        const idx = value.indexOf(part, cursor)
        if (idx === -1 || idx + part.length > endLimit) {
          return false
        }
        cursor = idx + part.length
      }
      return true
    }
  }
  if (compiledToolWildcardCache.size >= MAX_TOOL_WILDCARD_CACHE_SIZE) {
    const oldest = compiledToolWildcardCache.keys().next().value
    if (oldest !== undefined) compiledToolWildcardCache.delete(oldest)
  }
  compiledToolWildcardCache.set(pattern, matcher)
  return matcher
}

/**
 * Official qee(e): returns all possible `mcp__<server>` rule names for a tool.
 * When `mcpInfo` is present, uses the normalized serverName; otherwise collects
 * every `__` boundary prefix so deny/ask rules like `mcp__my__server` match
 * `mcp__my__server__tool` even when the server name contains `__`.
 */
export function getMcpServerRuleNames(
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
): string[] {
  if (tool.mcpInfo) {
    const norm = normalizeNameForMCP(tool.mcpInfo.serverName)
    const parsedServer =
      mcpInfoFromString(`${MCP_PREFIX}${norm}__x`)?.serverName ?? norm
    return parsedServer === norm
      ? [`${MCP_PREFIX}${norm}`]
      : [`${MCP_PREFIX}${norm}`, `${MCP_PREFIX}${parsedServer}`]
  }
  const names: string[] = []
  if (!tool.name.startsWith(MCP_PREFIX)) {
    return names
  }
  for (
    let idx = tool.name.indexOf('__', MCP_PREFIX.length);
    idx !== -1;
    idx = tool.name.indexOf('__', idx + 1)
  ) {
    names.push(tool.name.slice(0, idx))
  }
  return names
}

/**
 * Official zii(e, n): ensures an MCP allow rule only reaches the exact server
 * it names (e.g. `mcp__a` does not allow `a__b` or `a_`).
 */
function mcpAllowRuleMatchesServerExactly(
  ruleToolName: string,
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
): boolean {
  const prefixes = tool.mcpInfo
    ? [`${MCP_PREFIX}${normalizeNameForMCP(tool.mcpInfo.serverName)}`]
    : getMcpServerRuleNames(tool)
  return prefixes.every(
    prefix => ruleToolName === prefix || ruleToolName.startsWith(`${prefix}__`),
  )
}

/**
 * Official oEn(e): checks whether an MCP rule name covers the parsed toolInfo,
 * supporting `*` globs in the toolName position (e.g. `mcp__a__b__*`).
 */
function coversMcpTool(
  ruleToolName: string,
  toolInfo: ReturnType<typeof mcpInfoFromString>,
): boolean {
  const ruleInfo = mcpInfoFromString(ruleToolName)
  if (ruleInfo === null || toolInfo === null) {
    return false
  }
  if (ruleInfo.serverName !== toolInfo.serverName) {
    return false
  }
  if (ruleInfo.toolName === undefined || ruleInfo.toolName === '*') {
    return true
  }
  if (!ruleInfo.toolName.includes('*') || toolInfo.toolName === undefined) {
    return false
  }
  return compileWildcardMatcher(ruleInfo.toolName)(toolInfo.toolName)
}

/**
 * #1779: Match claude.ai connector terminal/Desktop alias spellings for deny,
 * ask, and `disallowedTools` rules ONLY. Callers MUST NEVER invoke this for
 * `allow` rules.
 */
function matchesConnectorAliasForDenyOrAsk(
  toolName: string,
  ruleToolName: string,
  mcpClients?: readonly MCPServerConnection[],
): boolean {
  if (
    !toolName.startsWith(MCP_PREFIX) ||
    !ruleToolName.startsWith(MCP_PREFIX)
  ) {
    return false
  }
  if (toolMatchesWithConnectorAliases(toolName, ruleToolName, mcpClients)) {
    return true
  }
  const toolInfo = mcpInfoFromString(toolName)
  const ruleInfo = mcpInfoFromString(ruleToolName)
  if (!toolInfo || !ruleInfo) {
    return false
  }
  const ruleAliases = expandConnectorToolAliases(ruleToolName)
  const ruleIsServerOnly = ruleInfo.toolName === undefined
  for (const alias of ruleAliases) {
    const aliasInfo = mcpInfoFromString(alias)
    if (!aliasInfo) continue
    if (ruleIsServerOnly) {
      // Server-level rule (e.g. `mcp__claude_ai_Slack`): only match server-level
      // aliases (e.g. `mcp__Slack`), ignoring synthetic `mcp__Slack__undefined`.
      if (aliasInfo.toolName !== undefined) continue
      if (coversMcpTool(alias, toolInfo)) return true
    } else {
      // Tool-level or wildcard rule (e.g. `mcp__claude_ai_Slack__post` or
      // `mcp__claude_ai_Slack__*`): require tool-level alias so a single-tool
      // deny rule never widens to the whole server.
      if (aliasInfo.toolName === undefined) continue
      if (alias === toolName || coversMcpTool(alias, toolInfo)) return true
    }
  }
  return false
}

/**
 * Official 2.1.325 #2313 (SEA `mYa` / `Lbt` / `Vho` @289722180, @292689088,
 * @306535905): True when a tool (including a cloud session's MCP Artifacts
 * stand-in tool or Artifact family sub-tool) stands in for the built-in
 * `Artifact` tool so `Artifact` deny/ask permission rules apply to it.
 */
const ARTIFACT_FAMILY_TOOLS = new Set([
  'ArtifactComments',
  'ArtifactData',
  'ArtifactCheck',
])

const ARTIFACT_STANDIN_MCP_SERVERS = new Set([
  'artifacts',
  'claude_ai_artifacts',
  'claude_ai_artifact',
])

export function standsInForBuiltInArtifactTool(
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
): boolean {
  if (ARTIFACT_FAMILY_TOOLS.has(tool.name)) {
    return true
  }
  const mcpInfo = tool.mcpInfo as
    | (NonNullable<Tool['mcpInfo']> & { standsInForBuiltIn?: boolean })
    | undefined
  if (mcpInfo?.standsInForBuiltIn === true) {
    return true
  }
  if (mcpInfo?.serverName) {
    const normServer = normalizeNameForMCP(mcpInfo.serverName).toLowerCase()
    if (ARTIFACT_STANDIN_MCP_SERVERS.has(normServer)) {
      return true
    }
  }
  const parsed = mcpInfoFromString(tool.name)
  if (
    parsed !== null &&
    ARTIFACT_STANDIN_MCP_SERVERS.has(parsed.serverName.toLowerCase())
  ) {
    return true
  }
  return false
}

export function standsInForBuiltInArtifactToolName(toolName: string): boolean {
  if (ARTIFACT_FAMILY_TOOLS.has(toolName)) {
    return true
  }
  const parsed = mcpInfoFromString(toolName)
  return (
    parsed !== null &&
    ARTIFACT_STANDIN_MCP_SERVERS.has(parsed.serverName.toLowerCase())
  )
}

/**
 * Official 2.1.328 `FOe` (@288422663 @260): Clear command-scoped allow rules
 * (`alwaysAllowRules.command` and `strippedDangerousRules.command`) so a
 * skill/slash-command's `allowed-tools` grants do not leak into later turns or
 * background/async subagents.
 *
 * NEVER clears `alwaysDenyRules.command`: background/async subagents and forked
 * skills call this via `stripCommandAllowedToolsForBackgroundAgent` on every
 * permission check and rely on `alwaysDenyRules.command` to enforce
 * `disallowedTools` and `frozenCommandDenies`. Turn boundaries (`runReplTurn`)
 * explicitly replace `alwaysDenyRules.command` per turn.
 */
export function clearCommandScopedAllowRules(
  context: ToolPermissionContext,
): ToolPermissionContext {
  const stripped = context.strippedDangerousRules
  if (
    context.alwaysAllowRules.command === undefined &&
    stripped?.command === undefined
  ) {
    return context
  }
  return {
    ...context,
    alwaysAllowRules: { ...context.alwaysAllowRules, command: undefined },
    ...(stripped
      ? { strippedDangerousRules: { ...stripped, command: undefined } }
      : {}),
  }
}

/**
 * Official 2.1.325 #2319 (SEA `a5e` / `fzt` / `IWr` @283106674):
 * A slash command's `allowed-tools` grants (`alwaysAllowRules.command`) must
 * NEVER leak to background/async subagents woken during or after its turn.
 */
export function stripCommandAllowedToolsForBackgroundAgent(
  permissionContext: ToolPermissionContext,
  context?: Pick<ToolUseContext, 'agentId'>,
): ToolPermissionContext {
  const agentCtx = getAgentContext()
  const isBackgroundAgent =
    agentCtx !== undefined &&
    (agentCtx.isBackgroundAgent === true ||
      (agentCtx.agentType === 'subagent' && agentCtx.isAsync === true))
  const isPollGuarded =
    (
      permissionContext as ToolPermissionContext & {
        pollEventDeliveryGuard?: boolean
      }
    ).pollEventDeliveryGuard === true
  if (
    !isBackgroundAgent &&
    !isPollGuarded &&
    !(context?.agentId !== undefined && agentCtx?.isBackgroundAgent === true)
  ) {
    return permissionContext
  }
  return clearCommandScopedAllowRules(permissionContext)
}

/**
 * Check if the tool name portion of a rule matches `tool` (ignoring ruleContent).
 * Shared between whole-tool matching (`toolMatchesRule`) and MCP single-parameter
 * matching (`toolMatchesMcpParamRule`).
 */
function toolNameMatchesRule(
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
  rule: PermissionRule,
  mcpClients?: readonly MCPServerConnection[],
): boolean {
  // MCP tools are matched by their fully qualified mcp__server__tool name. In
  // skip-prefix mode (CLAUDE_AGENT_SDK_MCP_NO_PREFIX), MCP tools have unprefixed
  // display names (e.g., "Write") that collide with builtin names; rules targeting
  // builtins should not match their MCP replacements.
  const nameForRuleMatch = getToolNameForPermissionCheck(tool)

  // Direct tool name match
  if (rule.ruleValue.toolName === nameForRuleMatch) {
    return true
  }

  // Official 2.1.325 #2313: Deny and ask rules for `Artifact` also apply to
  // cloud-session MCP Artifact stand-in tools and Artifact family tools.
  // Never widen `allow` rules here.
  if (
    rule.ruleBehavior !== 'allow' &&
    rule.ruleValue.toolName === 'Artifact' &&
    standsInForBuiltInArtifactTool(tool)
  ) {
    return true
  }

  // Glob match on tool name (e.g. mcp__a__b__*)
  // Official 2.1.325 #2322 (SEA `x` @283306800): deny and ask rules starting
  // with `mcp__plugin_*_` match plugin MCP server/tool names case-insensitively.
  if (rule.ruleValue.toolName.includes('*')) {
    const caseInsensitivePluginRule =
      rule.ruleBehavior !== 'allow' &&
      rule.ruleValue.toolName.startsWith('mcp__plugin_*_')
    const rulePattern = caseInsensitivePluginRule
      ? rule.ruleValue.toolName.toLowerCase()
      : rule.ruleValue.toolName
    const targetName = caseInsensitivePluginRule
      ? nameForRuleMatch.toLowerCase()
      : nameForRuleMatch
    if (compileWildcardMatcher(rulePattern)(targetName)) {
      return true
    }
  }

  // MCP server-level permission:
  // - For allow rules (#722): require exact server prefix match (zii) so
  //   `mcp__a` does not allow `a__b` or `a_`; callers must use `mcp__<server>__*`
  //   when the server name contains `__`.
  //   STRICT (#1779): Never expand claude.ai connector aliases for `allow`.
  // - For deny/ask rules (#629, #1779): also match any `mcp__<server>` prefix in
  //   getMcpServerRuleNames(tool) and claude.ai connector terminal/Desktop aliases.
  const toolInfo = mcpInfoFromString(nameForRuleMatch)
  const coversMcp = coversMcpTool(rule.ruleValue.toolName, toolInfo)
  if (rule.ruleBehavior === 'allow') {
    if (!coversMcp) {
      return false
    }
    return mcpAllowRuleMatchesServerExactly(rule.ruleValue.toolName, tool)
  }

  return (
    coversMcp ||
    (rule.source !== 'mcpServerPolicy' &&
      rule.ruleValue.toolName.startsWith(MCP_PREFIX) &&
      getMcpServerRuleNames(tool).includes(rule.ruleValue.toolName)) ||
    (rule.source !== 'mcpServerPolicy' &&
      matchesConnectorAliasForDenyOrAsk(
        nameForRuleMatch,
        rule.ruleValue.toolName,
        mcpClients,
      ))
  )
}

/**
 * Official 2.1.352: match a single MCP tool parameter value against a glob
 * pattern (`*` wildcard supported).
 */
export function matchMcpParamRuleValue(
  actualValue: unknown,
  valuePattern: string,
): boolean {
  if (actualValue === undefined) return false
  const matcher = compileWildcardMatcher(valuePattern)
  if (actualValue === null) {
    return matcher('null')
  }
  if (typeof actualValue === 'string') {
    return matcher(actualValue)
  }
  if (typeof actualValue === 'number' || typeof actualValue === 'boolean') {
    return matcher(String(actualValue))
  }
  if (Array.isArray(actualValue)) {
    return actualValue.some(item => matchMcpParamRuleValue(item, valuePattern))
  }
  try {
    return matcher(JSON.stringify(actualValue))
  } catch {
    return false
  }
}

/**
 * Official 2.1.352: match an MCP single-parameter `deny` or `ask` rule such as
 * `mcp__github__create_pull_request(repo:acme*)` against a tool call's input.
 * Strictly ignored for `allow` rules.
 */
export function toolMatchesMcpParamRule(
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
  rule: PermissionRule,
  input: Record<string, unknown> | undefined,
  mcpClients?: readonly MCPServerConnection[],
): boolean {
  if (rule.ruleBehavior === 'allow') return false
  if (rule.ruleValue.ruleContent === undefined) return false
  if (!input || typeof input !== 'object') return false
  const nameForRuleMatch = getToolNameForPermissionCheck(tool)
  if (
    !nameForRuleMatch.startsWith(MCP_PREFIX) &&
    !rule.ruleValue.toolName.startsWith(MCP_PREFIX)
  ) {
    return false
  }
  if (!toolNameMatchesRule(tool, rule, mcpClients)) {
    return false
  }
  const parsedParam = parseMcpParamRuleContent(rule.ruleValue.ruleContent)
  if (!parsedParam) return false
  if (!Object.hasOwn(input, parsedParam.paramName)) {
    return false
  }
  return matchMcpParamRuleValue(
    input[parsedParam.paramName],
    parsedParam.valuePattern,
  )
}

/**
 * Check if the entire tool matches a rule
 * For example, this matches "Bash" but not "Bash(prefix:*)" for BashTool
 * This also matches MCP tools with a server name, e.g. the rule "mcp__server1"
 */
export function toolMatchesRule(
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
  rule: PermissionRule,
  mcpClients?: readonly MCPServerConnection[],
): boolean {
  // Rule must not have content to match the entire tool
  if (rule.ruleValue.ruleContent !== undefined) {
    return false
  }

  return toolNameMatchesRule(tool, rule, mcpClients)
}

/**
 * Check if the entire tool is listed in the always allow rules
 * For example, this finds "Bash" but not "Bash(prefix:*)" for BashTool
 */
export function toolAlwaysAllowedRule(
  context: ToolPermissionContext,
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
): PermissionRule | null {
  return (
    getAllowRules(context).find(rule => toolMatchesRule(tool, rule)) || null
  )
}

/**
 * #22 SEA `$Fe`: true when the decisionReason is a server-pushed ask rule
 * (`mcpServerPolicy`).
 */
export function isMcpServerPolicyAskReason(
  reason: PermissionDecisionReason | undefined,
): boolean {
  return (
    reason?.type === 'rule' &&
    reason.rule.ruleBehavior === 'ask' &&
    reason.rule.source === 'mcpServerPolicy'
  )
}

/**
 * #22 SEA `Ern` / `ekt`: in plan mode, non-read-only MCP connector tools
 * carrying a server-pushed `mcpServerPolicy` ask rule must hit `plan_mode_floor`
 * instead of being sent to the auto mode classifier.
 */
export function isPlanModeNonReadOnlyWrite(
  tool: Pick<
    Tool,
    | 'name'
    | 'mcpInfo'
    | 'inputSchema'
    | 'isReadOnly'
    | 'requiresUserInteraction'
  >,
  input: { [key: string]: unknown },
  context: ToolUseContext,
): boolean {
  const permissionContext = getToolPermissionContextFromLayers(context)
  if (permissionContext.mode !== 'plan') return false
  try {
    const parsedInput = tool.inputSchema.parse(input)
    return (
      !tool.isReadOnly(parsedInput) &&
      !isChromeMcpReadOnlyTool(getToolNameForPermissionCheck(tool), parsedInput)
    )
  } catch {
    return true
  }
}

export function isBypassedByPrePlanMode(
  permissionContext: Pick<
    ToolPermissionContext,
    'prePlanMode' | 'isBypassPermissionsModeAvailable'
  >,
): boolean {
  return (
    permissionContext.prePlanMode === 'bypassPermissions' &&
    Boolean(permissionContext.isBypassPermissionsModeAvailable)
  )
}

export function isPlanModeWriteFloorForMcpServerPolicy(
  reason: PermissionDecisionReason | undefined,
  tool: Pick<Tool, 'name' | 'mcpInfo' | 'inputSchema' | 'isReadOnly'>,
  input: { [key: string]: unknown },
  permissionContext: Pick<ToolPermissionContext, 'mode'>,
): boolean {
  if (!isMcpServerPolicyAskReason(reason)) return false
  if (permissionContext.mode !== 'plan') return false
  if (!tool.mcpInfo) return false
  try {
    const parsedInput = tool.inputSchema.parse(input)
    return (
      !tool.isReadOnly(parsedInput) &&
      !isChromeMcpReadOnlyTool(getToolNameForPermissionCheck(tool), parsedInput)
    )
  } catch {
    return true
  }
}

/**
 * #64 SEA `yis` + `e1n` + `wBr`: return the tool name to suggest for an
 * allow rule in an auto-mode denial message, or `undefined` if suggesting a
 * whole-tool rule would skip the classifier or be ignored by Claude Code.
 */
export function getAutoModeDenialAllowRuleToolName(
  tool: Pick<
    Tool,
    'name' | 'mcpInfo' | 'requiresUserInteraction' | 'suppressesAlwaysAllowRule'
  > & {
    suppressesAllPermissionUpdates?: (input: Record<string, unknown>) => boolean
    ignoresWholeToolAllowRule?: (input: Record<string, unknown>) => boolean
  },
  input: Record<string, unknown>,
  permissionResult: PermissionDecision | undefined,
  context: Pick<ToolUseContext, 'forRemoteExecution'>,
): string | undefined {
  if (permissionResult === undefined) return undefined
  if (
    isMcpServerPolicyAskReason(permissionResult.decisionReason) ||
    (permissionResult.behavior === 'ask' &&
      permissionResult.matchedAskRule?.source === 'mcpServerPolicy')
  ) {
    return undefined
  }
  if (
    permissionResult.decisionReason?.type === 'hook' ||
    permissionResult.decisionReason?.type === 'sandboxOverride' ||
    findSafetyCheckDecision(permissionResult.decisionReason) !== undefined
  ) {
    return undefined
  }
  if (
    (permissionResult.behavior === 'ask' &&
      permissionResult.suppressAlwaysAllowRule === true) ||
    context.forRemoteExecution === true
  ) {
    return undefined
  }
  if (
    tool.requiresUserInteraction?.() === true ||
    tool.suppressesAlwaysAllowRule?.(input) === true ||
    tool.suppressesAllPermissionUpdates?.(input) === true ||
    tool.ignoresWholeToolAllowRule?.(input) === true
  ) {
    return undefined
  }
  const toolName = getToolNameForPermissionCheck(tool)
  if (toolName === BASH_TOOL_NAME || toolName === POWERSHELL_TOOL_NAME) {
    // SEA `wBr` / `ece`: omit Bash/PowerShell when sandbox auto-allow or
    // classifier-skip would be bypassed by a whole-tool rule.
    if (
      SandboxManager.isSandboxingEnabled() &&
      SandboxManager.isAutoAllowBashIfSandboxedEnabled()
    ) {
      return undefined
    }
    return toolName
  }
  return toolName
}

function isBlanketBashAskRule(rule: unknown): boolean {
  return rule === 'Bash' || rule === 'Bash(*)' || rule === 'Bash(:*)'
}

/**
 * Official 2.1.328 (`Z` / `e$t`): returns true when sandbox auto-allow is
 * suspended either directly on `toolPermissionContext` or via an active
 * `sandbox_auto_allow_suspended` entry in `context.permissionLayers`.
 */
export function isSandboxAutoAllowSuspended(
  toolPermissionContext: ToolPermissionContext,
  context?: Pick<ToolUseContext, 'permissionLayers'>,
  opts?: { ignoreAllowOnly?: boolean },
): boolean {
  // Official 2.1.345 (#352): In auto mode (or plan mode acting as auto),
  // `sandbox.autoAllowBashIfSandboxed` never auto-approves sandboxed Bash
  // commands; route them through the auto mode safety classifier like any
  // other command.
  let effectiveMode: string = toolPermissionContext.mode
  let effectivePrePlanMode = toolPermissionContext.prePlanMode
  if (context?.permissionLayers) {
    for (const layer of context.permissionLayers) {
      if (
        layer &&
        typeof layer === 'object' &&
        layer.kind === 'permission_mode' &&
        typeof (layer as { mode?: unknown }).mode === 'string'
      ) {
        const nextMode = (layer as { mode: string }).mode
        if (nextMode === 'plan' && effectiveMode !== 'plan') {
          effectivePrePlanMode =
            effectiveMode as ToolPermissionContext['prePlanMode']
        }
        effectiveMode = nextMode
      }
    }
  }
  if (
    isAutoModeOrPlanActingAsAuto(
      effectiveMode,
      toolPermissionContext.servedCall,
    ) ||
    (effectiveMode === 'plan' &&
      effectivePrePlanMode === 'auto' &&
      toolPermissionContext.servedCall !== true)
  ) {
    return true
  }
  // Official 2.1.345 (#352): A blanket `Bash` ask rule (in toolPermissionContext
  // or in `context.permissionLayers`) also asks for sandboxed Bash commands
  // instead of being bypassed by `autoAllowBashIfSandboxed`.
  const allAskRules = Object.values(
    toolPermissionContext.alwaysAskRules ?? {},
  ).flat()
  if (allAskRules.some(isBlanketBashAskRule)) {
    return true
  }
  if (context?.permissionLayers) {
    for (const layer of context.permissionLayers) {
      if (!layer || typeof layer !== 'object') continue
      if (layer.kind === 'flag_settings') {
        const layerAsk = (
          layer as { settings?: { permissions?: { ask?: unknown } } }
        ).settings?.permissions?.ask
        if (Array.isArray(layerAsk) && layerAsk.some(isBlanketBashAskRule)) {
          return true
        }
      }
    }
  }
  if (
    (toolPermissionContext as { sandboxAutoAllowSuspended?: boolean })
      .sandboxAutoAllowSuspended === true
  ) {
    return true
  }
  return isSandboxAutoAllowSuspendedInLayers(context?.permissionLayers, opts)
}

/**
 * densable 2.1.235 #12 `jze` / stripWholeToolGrantsForAsk.
 *
 * When an ask sets suppressAlwaysAllowRule (or the tool's
 * suppressesAlwaysAllowRule(input) is true), accepting with permanent updates
 * must not mint a bare whole-tool allow broader than the ask verb. Strip
 * addRules(allow) entries whose ruleContent is absent and match this tool.
 */
export function stripWholeToolGrantsForAsk(
  updates: PermissionUpdate[],
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
  _context?: ToolPermissionContext,
): PermissionUpdate[] {
  const out: PermissionUpdate[] = []
  for (const update of updates) {
    if (update.type !== 'addRules' || update.behavior !== 'allow') {
      out.push(update)
      continue
    }
    const rules = update.rules.filter(rule => {
      // Keep scoped rules (have content) and rules that do not whole-match tool.
      if (rule.ruleContent !== undefined) return true
      return !toolMatchesRule(tool, {
        source: 'session',
        ruleBehavior: 'allow',
        ruleValue: rule,
      })
    })
    if (rules.length === 0) continue
    if (rules.length === update.rules.length) {
      out.push(update)
      continue
    }
    out.push({ ...update, rules })
  }
  return out
}

/**
 * Check if the tool is listed in the always deny rules
 */
export function getDenyRuleForTool(
  context: ToolPermissionContext,
  tool: Pick<Tool, 'name' | 'mcpInfo'> & {
    enablesCodeExecution?: boolean
    underlyingV1ToolName?: string
  },
  mcpClients?: readonly MCPServerConnection[],
  input?: Record<string, unknown>,
): PermissionRule | null {
  const rules = getDenyRules(context)
  const direct = rules.find(
    rule =>
      toolMatchesRule(tool, rule, mcpClients) ||
      (input !== undefined &&
        toolMatchesMcpParamRule(tool, rule, input, mcpClients)),
  )
  if (direct) return direct
  if (tool.underlyingV1ToolName) {
    const v1Rule = rules.find(rule =>
      toolMatchesRule({ name: tool.underlyingV1ToolName! }, rule, mcpClients),
    )
    if (v1Rule) return v1Rule
  }
  if (
    context.restricted &&
    context.toolsKeptByLaunchList === undefined &&
    tool.enablesCodeExecution
  ) {
    return {
      source: 'toolsNarrowing',
      ruleBehavior: 'deny',
      ruleValue: { toolName: tool.name },
    }
  }
  return null
}

/**
 * Check if the tool is listed in the always ask rules
 */
export function getAskRuleForTool(
  context: ToolPermissionContext,
  tool: Pick<Tool, 'name' | 'mcpInfo'>,
  mcpClients?: readonly MCPServerConnection[],
  input?: Record<string, unknown>,
): PermissionRule | null {
  return (
    getAskRules(context).find(
      rule =>
        toolMatchesRule(tool, rule, mcpClients) ||
        (input !== undefined &&
          toolMatchesMcpParamRule(tool, rule, input, mcpClients)),
    ) || null
  )
}

/**
 * Check if a specific agent is denied via Agent(agentType) syntax.
 * For example, Agent(Explore) would deny the Explore agent.
 *
 * Official 2.1.207 `_5e` has no CLAUDE_CODE_AGENT_RULE_DISABLED gate —
 * that env only appears near unrelated Bun schema noise.
 */
export function getDenyRuleForAgent(
  context: ToolPermissionContext,
  agentToolName: string,
  agentType: string,
): PermissionRule | null {
  return (
    getDenyRules(context).find(
      rule =>
        rule.ruleValue.toolName === agentToolName &&
        rule.ruleValue.ruleContent === agentType,
    ) || null
  )
}

/**
 * Filter agents to exclude those that are denied via Agent(agentType) syntax.
 * Official 2.1.207 `_nt` — no AGENT_RULE_DISABLED short-circuit.
 */
export function filterDeniedAgents<T extends { agentType: string }>(
  agents: T[],
  context: ToolPermissionContext,
  agentToolName: string,
): T[] {
  // Parse deny rules once and collect Agent(x) contents into a Set.
  // Previously this called getDenyRuleForAgent per agent, which re-parsed
  // every deny rule for every agent (O(agents×rules) parse calls).
  const deniedAgentTypes = new Set<string>()
  for (const rule of getDenyRules(context)) {
    if (
      rule.ruleValue.toolName === agentToolName &&
      rule.ruleValue.ruleContent !== undefined
    ) {
      deniedAgentTypes.add(rule.ruleValue.ruleContent)
    }
  }
  return agents.filter(agent => !deniedAgentTypes.has(agent.agentType))
}

/**
 * Map of rule contents to the associated rule for a given tool.
 * e.g. the string key is "prefix:*" from "Bash(prefix:*)" for BashTool
 */
export function getRuleByContentsForTool(
  context: ToolPermissionContext,
  tool: Tool,
  behavior: PermissionBehavior,
): Map<string, PermissionRule> {
  return getRuleByContentsForToolName(
    context,
    getToolNameForPermissionCheck(tool),
    behavior,
  )
}

// Used to break circular dependency where a Tool calls this function
export function getRuleByContentsForToolName(
  context: ToolPermissionContext,
  toolName: string,
  behavior: PermissionBehavior,
): Map<string, PermissionRule> {
  const ruleByContents = new Map<string, PermissionRule>()
  const sources =
    behavior === 'allow' && isEvalConfined()
      ? (['cliArg'] as const satisfies readonly PermissionRuleSource[])
      : PERMISSION_RULE_SOURCES
  const filterBroadRules =
    behavior === 'allow' &&
    isAutoModeFilteringActive(
      context.mode,
      autoModeStateModule?.isAutoModeActive() ?? false,
      context.servedCall === true,
    )
  const rulesBySource =
    behavior === 'allow'
      ? context.alwaysAllowRules
      : behavior === 'deny'
        ? context.alwaysDenyRules
        : context.alwaysAskRules

  // Official 2.1.327 (#441, SEA `ROe`/`Pe`): O(1) per-tool bucket lookup for
  // exact tool names so tens of thousands of connector tool permissions never
  // slow down Bash/Read/Edit/etc. lookups on every turn.
  const isMcpOrArtifactTool =
    toolName.startsWith(MCP_PREFIX) ||
    standsInForBuiltInArtifactToolName(toolName)

  if (behavior === 'allow' || !isMcpOrArtifactTool) {
    const matchingRules = collectRulesForBehavior(
      rulesBySource,
      sources,
      behavior,
      toolName,
    )
    for (const rule of matchingRules) {
      if (rule.ruleValue.ruleContent === undefined) continue
      if (
        filterBroadRules &&
        (isBroadRule(rule.ruleValue.toolName, rule.ruleValue.ruleContent) ||
          isAutoModeDroppedHearthbotAllow(rule.ruleValue.toolName))
      ) {
        continue
      }
      ruleByContents.set(rule.ruleValue.ruleContent, clonePermissionRule(rule))
    }
    return ruleByContents
  }

  // For MCP/Artifact deny/ask queries, also check aliased tool names using
  // the cached parsed buckets (still avoids re-parsing all strings).
  const candidateRules = collectRulesForBehavior(
    rulesBySource,
    sources,
    behavior,
  )
  for (const rule of candidateRules) {
    if (
      rule.ruleValue.ruleContent !== undefined &&
      (rule.ruleValue.toolName === toolName ||
        matchesConnectorAliasForDenyOrAsk(toolName, rule.ruleValue.toolName) ||
        (rule.ruleValue.toolName === 'Artifact' &&
          standsInForBuiltInArtifactToolName(toolName)))
    ) {
      ruleByContents.set(rule.ruleValue.ruleContent, clonePermissionRule(rule))
    }
  }
  return ruleByContents
}

/**
 * Check only the rule-based steps of the permission pipeline — the subset
 * that bypassPermissions mode respects (everything that fires before step 2a).
 *
 * Returns a deny/ask decision if a rule blocks the tool, or null if no rule
 * objects. Unlike hasPermissionsToUseTool, this does NOT run the auto mode classifier,
 * mode-based transformations (dontAsk/auto/asyncAgent), PermissionRequest hooks,
 * or bypassPermissions / always-allowed checks.
 *
 * Caller must pre-check tool.requiresUserInteraction() — step 1e is not replicated.
 */
export function resolvePermissionCheckFailureDecision(
  tool: Tool,
  input: { [key: string]: unknown },
  context: ToolUseContext,
): PermissionDecision | undefined {
  const fn = (
    tool as {
      permissionCheckFailureDecision?: (
        input: unknown,
        context: ToolUseContext,
      ) => PermissionResult | undefined
    }
  ).permissionCheckFailureDecision
  if (typeof fn !== 'function') {
    return undefined
  }
  try {
    const failureDecision = fn(input, context)
    if (
      failureDecision?.behavior === 'deny' ||
      failureDecision?.behavior === 'ask'
    ) {
      return failureDecision
    }
    return undefined
  } catch (err) {
    logError(err)
    return {
      behavior: 'deny',
      message: `${tool.name} was not run: its permission check could not be completed.`,
      decisionReason: {
        type: 'other',
        reason: 'permission check crashed; tool declares a fail-closed posture',
      },
    }
  }
}

/**
 * Official 2.1.328 (`chunk@284607801.js@93742`, `chunk@283886268.js@6708`):
 * True when file-tool reads outside working directories are fenced via either
 * `permissions.blockReadsOutsideWorkingDirectories` or launch `--settings`
 * `permissions.blockFileToolReadsOutsideWorkingDirectories`.
 */
export function isFileToolOutsideReadFenceActive(
  toolPermissionContext: ToolPermissionContext,
): boolean {
  return contextBlocksOutsideReads(
    toolPermissionContext as ToolPermissionContext & {
      blockFileToolReadsOutsideWorkingDirectories?: boolean
    },
  )
}

/**
 * Extract updatedInput from a permission result, falling back to the original input.
 * Handles the case where some PermissionResult variants don't have updatedInput.
 */
export function getUpdatedInputOrFallback(
  permissionResult: PermissionResult,
  fallback: Record<string, unknown>,
): Record<string, unknown> {
  return (
    ('updatedInput' in permissionResult
      ? permissionResult.updatedInput
      : undefined) ?? fallback
  )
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

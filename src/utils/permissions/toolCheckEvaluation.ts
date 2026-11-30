import { pinValue, restorePinnedKeys } from '../plugins/functionHooksHop.js'
import type { ToolUseContext, Tool } from '../../Tool.js'
import type { FunctionHookHopSite } from '../plugins/functionHooksModules.js'
import type {
  PermissionDecisionReason,
  PermissionDecision,
} from './PermissionResult.js'
import type { PermissionRule } from './PermissionRule.js'
import { permissionRuleValueToString } from './permissionRuleParser.js'
import { HEARTHBOT_MCP_SERVER_NAME } from '../../bridge/hearthbotMcp.js'
import { isCliOwnedConfig } from '../../services/mcp/cliOwnedConfigs.js'
import {
  isHearthbotCcrProxyUrl,
  isHearthbotBareElicitationPinned,
} from '../../services/mcp/ccrInjectedMcp.js'
import { getBootstrapSession } from '../sessionRoot.js'
import { WEB_FETCH_TOOL_NAME } from 'src/tools/WebFetchTool/prompt.js'
import { WEB_SEARCH_TOOL_NAME } from 'src/tools/WebSearchTool/prompt.js'
import { isEnvTruthy } from '../envUtils.js'
import { getFeatureValueWithSource } from '../../services/analytics/growthbook.js'
import { getToolPermissionContextFromLayers } from '../../engine/permissionLayerReaders.js'
import { isAbortError, toError, AbortError } from '../errors.js'
import { logForDebugging } from '../debug.js'
import { APIUserAbortError } from '@anthropic-ai/sdk'
import {
  isBypassedByPrePlanMode,
  isPlanModeNonReadOnlyWrite,
  createPermissionRequestMessage,
} from './ruleMatching.js'

type EvaluatedToolCheckEntry = {
  override?: { decision: 'allow' | 'ask' | 'deny'; reason?: string }
}

const evaluatedToolChecks = new WeakMap<
  object,
  Map<string, EvaluatedToolCheckEntry>
>()

function canonicalizeForInputFingerprint(
  value: unknown,
  seen: Set<object>,
): unknown {
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (seen.has(value)) {
    return '[Circular]'
  }
  seen.add(value)
  if (Array.isArray(value)) {
    return value.map(item => canonicalizeForInputFingerprint(item, seen))
  }
  const sorted: Record<string, unknown> = {}
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record).sort()) {
    sorted[key] = canonicalizeForInputFingerprint(record[key], seen)
  }
  return sorted
}

function stableInputFingerprint(input: unknown): string {
  try {
    return (
      JSON.stringify(canonicalizeForInputFingerprint(input, new Set())) ?? ''
    )
  } catch {
    return pinValue(input)
  }
}

function toolCheckCallKey(
  toolUseID: string,
  input: Record<string, unknown>,
): string {
  return `${toolUseID}\0${stableInputFingerprint(input)}`
}

let functionHooksModCache:
  | typeof import('../plugins/functionHooksModules.js')
  | undefined

function getFunctionHooksMod(): typeof import('../plugins/functionHooksModules.js') {
  if (!functionHooksModCache) {
    // Lazy require avoids pulling the 13k-line functionHooksModules graph
    // (telemetry/ink/plugins) at permissions.ts module load time.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    functionHooksModCache =
      require('../plugins/functionHooksModules.js') as typeof import('../plugins/functionHooksModules.js')
  }
  return functionHooksModCache
}

export function hasEvaluatedToolCheckForCall(
  context: ToolUseContext,
  toolUseID: string | undefined,
  input?: Record<string, unknown>,
): boolean {
  if (!toolUseID || !context.abortController) return false
  const seen = evaluatedToolChecks.get(context.abortController)
  if (!seen) return false
  if (input !== undefined) {
    return seen.has(toolCheckCallKey(toolUseID, input))
  }
  const prefix = `${toolUseID}\0`
  for (const key of seen.keys()) {
    if (key.startsWith(prefix)) return true
  }
  return false
}

function getEvaluatedToolCheckEntry(
  context: ToolUseContext,
  toolUseID: string | undefined,
  input: Record<string, unknown>,
): EvaluatedToolCheckEntry | undefined {
  if (!toolUseID || !context.abortController) return undefined
  return evaluatedToolChecks
    .get(context.abortController)
    ?.get(toolCheckCallKey(toolUseID, input))
}

function markToolCheckEvaluatedForCall(
  context: ToolUseContext,
  toolUseID: string | undefined,
  input: Record<string, unknown>,
  entry: EvaluatedToolCheckEntry = {},
): void {
  if (!toolUseID || !context.abortController) return
  let seen = evaluatedToolChecks.get(context.abortController)
  if (!seen) {
    seen = new Map<string, EvaluatedToolCheckEntry>()
    evaluatedToolChecks.set(context.abortController, seen)
  }
  seen.set(toolCheckCallKey(toolUseID, input), entry)
}

const toolCheckSite: FunctionHookHopSite = {
  restoreArgument: (passed, original) =>
    restorePinnedKeys(
      ['tool_use_id', 'agentId', 'ceiling', 'approver', 'isReadOnly'],
      passed,
      original,
    ),
  checkArgument: (passed, original) => {
    if (
      passed.tool !== original.tool ||
      pinValue(passed.input) !== pinValue(original.input) ||
      passed.tool_use_id !== original.tool_use_id ||
      passed.agentId !== original.agentId ||
      passed.ceiling !== original.ceiling ||
      passed.approver !== original.approver ||
      passed.isReadOnly !== original.isReadOnly
    ) {
      return 'the tool, its input and the call are the question and are pinned; a hook answers { decision }, it does not ask about another call'
    }
    return undefined
  },
  restoreResult: (returned, priorResults, original) => {
    const { ceiling: _dropped, ...rest } = returned
    const ceiling =
      original.ceiling ??
      priorResults.find(entry => entry.ceiling !== undefined)?.ceiling
    return ceiling === undefined ? rest : { ...rest, ceiling }
  },
}

function findMatchedRuleInReason(
  reason: PermissionDecisionReason | undefined,
  behavior: PermissionDecision['behavior'],
): PermissionRule | undefined {
  if (!reason) return undefined
  if (reason.type === 'rule') return reason.rule
  if (reason.type !== 'subcommandResults') return undefined
  for (const subResult of reason.reasons.values()) {
    if (subResult.behavior !== behavior) continue
    const subReason = subResult.decisionReason
    const found =
      subReason?.type === 'rule'
        ? subReason.rule
        : findMatchedRuleInReason(subReason, behavior)
    if (found !== undefined) return found
  }
  return undefined
}

function permissionDecisionToToolCheckRecord(
  decided: PermissionDecision,
  hookFloor: string | undefined,
): Record<string, unknown> {
  const decisionReason = decided.decisionReason
  const reason =
    decided.behavior === 'allow'
      ? decisionReason && 'reason' in decisionReason
        ? decisionReason.reason
        : undefined
      : decided.message
  const matchedRule =
    findMatchedRuleInReason(decisionReason, decided.behavior) ??
    (decided.behavior === 'ask' ? decided.matchedAskRule : undefined)
  const hook =
    (decisionReason?.type === 'hook' && decisionReason.hookName !== 'tool.check'
      ? decisionReason.hookName.split(':').at(0)
      : undefined) || hookFloor
  return {
    decision: decided.behavior,
    ...(reason ? { reason } : {}),
    ...(matchedRule
      ? { rule: permissionRuleValueToString(matchedRule.ruleValue) }
      : {}),
    ...(hook ? { hook } : {}),
  }
}

function isToolCheckDecisionValue(
  value: unknown,
): value is 'allow' | 'ask' | 'deny' {
  return value === 'allow' || value === 'ask' || value === 'deny'
}

/**
 * densable `gzt` — connected hearthbot MCP that is dynamic, not CLI-owned,
 * and a CCR hearthbot URL (`Jkn`).
 */
function isHearthbotProjectsMcpClient(client: unknown): boolean {
  if (client === null || typeof client !== 'object') return false
  const rec = client as { name?: unknown; config?: unknown }
  if (rec.name !== HEARTHBOT_MCP_SERVER_NAME) return false
  const config = rec.config
  if (config === null || typeof config !== 'object') return false
  const scoped = config as { scope?: unknown; url?: unknown }
  if (scoped.scope !== 'dynamic' || isCliOwnedConfig(config)) return false
  return typeof scoped.url === 'string' && isHearthbotCcrProxyUrl(scoped.url)
}

/** densable `Sbt(SS())` — any hearthbot Projects MCP on the session accessor. */
function hasHearthbotProjectsMcpSession(): boolean {
  const clients = getBootstrapSession().mcpSessionWiring.clientsFromAccessor()
  if (!Array.isArray(clients)) return false
  return clients.some(isHearthbotProjectsMcpClient)
}

/**
 * densable `Uoe` @187630400 — plugin `tool.check` may only tighten WebFetch /
 * WebSearch in a Projects session (env, hearthbot pin, or hearthbot MCP).
 * Payload `bot_protected_tengu_atomic_magpie` kills the gate (local has no
 * `hasUsedNonDefaultHost`; treat as default host).
 */
function pluginToolCheckCanOnlyTightenInProjects(toolName: string): boolean {
  if (toolName !== WEB_FETCH_TOOL_NAME && toolName !== WEB_SEARCH_TOOL_NAME) {
    return false
  }
  if (
    !(
      isHearthbotBareElicitationPinned() ||
      isEnvTruthy(process.env.CLAUDE_CODE_PROJECTS_SESSION) ||
      hasHearthbotProjectsMcpSession()
    )
  ) {
    return false
  }
  const magpie = getFeatureValueWithSource(
    'bot_protected_tengu_atomic_magpie',
    false,
  )
  return !(magpie.value === true && magpie.source === 'payload')
}

export function hasAsksNoHost(context: ToolUseContext): boolean {
  return (
    'asksNoHost' in context &&
    (context as { asksNoHost?: unknown }).asksNoHost === true
  )
}

function getToolCheckApprover(context: ToolUseContext): {
  approver?: 'host' | 'person'
} {
  const permCtx = getToolPermissionContextFromLayers(context)
  if (
    hasAsksNoHost(context) ||
    permCtx.mode === 'dontAsk' ||
    permCtx.shouldAvoidPermissionPrompts === true
  ) {
    return {}
  }
  return { approver: 'person' }
}

function safeCheckIsReadOnly(
  tool: Tool,
  input: unknown,
  _context: ToolUseContext,
): { isReadOnly: true } | Record<string, never> {
  if (typeof tool.isReadOnly !== 'function') return {}
  try {
    const parsed = tool.inputSchema?.safeParse?.(input)
    if (parsed !== undefined && !parsed.success) return {}
    return tool.isReadOnly((parsed ? parsed.data : input) as never)
      ? { isReadOnly: true }
      : {}
  } catch (err) {
    if (!isAbortError(err)) {
      logForDebugging(
        `tool.check ${tool.name}: isReadOnly threw (${toError(err).message})`,
      )
    }
    return {}
  }
}

function markAskPersonOnly<Input extends Record<string, unknown>>(
  decision: PermissionDecision<Input>,
): PermissionDecision<Input> {
  if (decision.behavior !== 'ask') return decision
  return {
    ...decision,
    suggestions: undefined,
    personOnly: true as const,
    suppressAlwaysAllowRule: true,
  }
}

const TOOL_CHECK_RESULT_IDENTITY_KEYS = [
  'decision',
  'reason',
  'rule',
  'hook',
  'setting',
] as const

/**
 * Official 2.1.323 `sc` (#2026) — attributes a `tool.check` `ask` result to
 * the specific plugin that asked rather than every plugin hooked on the tool.
 * Preserves an inner plugin's `plugin` stamp when an outer handler passes the
 * same ask result through unchanged.
 */
export function stripToolCheckHookResult(
  returned: Record<string, unknown>,
  priorResults: readonly Record<string, unknown>[],
  handler: { name: string; isHop?: boolean; plugins?: readonly string[] },
): Record<string, unknown> {
  const { plugin: stamped, ...rest } = returned
  if (rest.decision !== 'ask') return rest
  const matchingPrior = priorResults.filter(prior =>
    TOOL_CHECK_RESULT_IDENTITY_KEYS.every(key => prior[key] === rest[key]),
  )
  const inherited =
    matchingPrior.find(prior => prior.plugin === stamped) ?? matchingPrior[0]
  const attributedName =
    handler.isHop !== true
      ? handler.name
      : typeof stamped === 'string' &&
          handler.plugins?.includes(stamped) === true
        ? stamped
        : undefined
  const hopIntroducedNew =
    handler.isHop === true &&
    attributedName !== undefined &&
    matchingPrior.every(prior => prior.plugin !== stamped)
  const chosenPlugin =
    inherited !== undefined &&
    typeof inherited.plugin === 'string' &&
    !hopIntroducedNew
      ? inherited.plugin
      : attributedName
  return chosenPlugin === undefined ? rest : { ...rest, plugin: chosenPlugin }
}

function applyToolCheckHookResult<Input extends Record<string, unknown>>(
  rawResult: {
    decision: 'allow' | 'ask' | 'deny'
    reason?: string
    decider?: string
    plugin?: string
  },
  decided: PermissionDecision<Input> | undefined,
  toolName: string,
  input: Input,
  toolUseID: string | undefined,
): PermissionDecision<Input> {
  // Official 2.1.323 `sEs` (#2026): attribute to the specific asking plugin
  // (`rawResult.plugin`) when stamped, instead of naming every hooked plugin.
  const personAsked =
    rawResult.decision === 'ask' &&
    (rawResult.decider === 'person' || rawResult.plugin !== undefined)
  if (decided?.behavior === rawResult.decision) {
    if (decided.behavior === 'allow') return decided
    const withMsg = rawResult.reason
      ? { ...decided, message: rawResult.reason }
      : decided
    return personAsked ? markAskPersonOnly(withMsg) : withMsg
  }
  let hooked: string[]
  if (rawResult.plugin !== undefined) {
    hooked = [rawResult.plugin]
  } else {
    const { getLoadedFunctionHooksModules, hasMatchingFunctionHook } =
      getFunctionHooksMod()
    const hookedModules = getLoadedFunctionHooksModules()
      .filter(
        mod =>
          mod.status !== 'unloaded' &&
          hasMatchingFunctionHook('tool.check', { tool: toolName }, [mod]),
      )
      .map(mod => mod.name)
    hooked = hookedModules.length > 0 ? hookedModules : ['plugin']
  }
  const who = `${hooked.length === 1 ? 'plugin' : 'plugins'} ${hooked.join(', ')}`
  const reasonSuffix =
    rawResult.reason === undefined ? '' : `: ${rawResult.reason}`
  const message =
    rawResult.decision === 'deny'
      ? `Permission to use ${toolName} denied by ${who}${reasonSuffix}`
      : `${toolName} needs approval (asked by ${who}${reasonSuffix})`
  const decisionReason: PermissionDecisionReason = {
    type: 'hook',
    hookName: 'tool.check',
    hookSource: `plugin:${hooked.join('+')}`,
    reason: rawResult.reason,
  }
  const updatedInput: Input =
    decided?.behavior === 'deny'
      ? input
      : decided?.updatedInput !== undefined
        ? decided.updatedInput
        : input
  logForDebugging(
    `tool.check ${toolName} ${toolUseID ?? ''}: ${decided?.behavior ?? 'unevaluated'} -> ${rawResult.decision} by ${who}${reasonSuffix}`,
  )
  switch (rawResult.decision) {
    case 'allow':
      return { behavior: 'allow', updatedInput, decisionReason }
    case 'deny':
      return { behavior: 'deny', message, decisionReason }
    case 'ask': {
      const askDecision: PermissionDecision<Input> = {
        behavior: 'ask',
        message,
        updatedInput,
        decisionReason,
      }
      return personAsked ? markAskPersonOnly(askDecision) : askDecision
    }
  }
}

export async function evaluatePermissionWithToolCheck<
  Input extends Record<string, unknown> = Record<string, unknown>,
>({
  tool,
  input,
  context,
  toolUseID,
  evaluate,
}: {
  tool: Tool
  input: Input
  context: ToolUseContext
  toolUseID?: string
  evaluate: () => Promise<PermissionDecision<Input>>
}): Promise<PermissionDecision<Input>> {
  const { hasMatchingFunctionHook, runFunctionHookChain } =
    getFunctionHooksMod()
  if (!hasMatchingFunctionHook('tool.check', { tool: tool.name })) {
    return evaluate()
  }
  if (hasEvaluatedToolCheckForCall(context, toolUseID, input)) {
    const prior = getEvaluatedToolCheckEntry(context, toolUseID, input)
    const baseDecision = await evaluate()
    if (prior?.override?.decision === 'deny') {
      return applyToolCheckHookResult(
        prior.override,
        baseDecision,
        tool.name,
        input,
        toolUseID,
      )
    }
    return baseDecision
  }
  markToolCheckEvaluatedForCall(context, toolUseID, input)
  let decided: PermissionDecision<Input> | undefined
  const hookFloor = context.hookAskFloor === true ? 'PreToolUse' : undefined
  const approverInfo = getToolCheckApprover(context)
  const payload: Record<string, unknown> = {
    tool: tool.name,
    input,
    ...(toolUseID !== undefined && { tool_use_id: toolUseID }),
    ...(context.agentId !== undefined && { agentId: context.agentId }),
    ...(tool.requiresUserInteraction?.() && { ceiling: 'ask' }),
    ...safeCheckIsReadOnly(tool, input, context),
    ...approverInfo,
  }
  let rawOut: unknown
  try {
    rawOut = await runFunctionHookChain(
      'tool.check',
      payload,
      async () => {
        decided = await evaluate()
        return permissionDecisionToToolCheckRecord(decided, hookFloor)
      },
      undefined,
      undefined,
      {
        signal: context.abortController.signal,
        site: toolCheckSite,
      },
    )
  } catch (err) {
    if (
      err instanceof AbortError ||
      err instanceof APIUserAbortError ||
      context.abortController.signal.aborted
    ) {
      throw err
    }
    logForDebugging(
      `tool.check ${tool.name}: hook dispatch threw (${toError(err).message}); keeping permission check`,
    )
    return decided ?? evaluate()
  }
  if (
    rawOut !== null &&
    typeof rawOut === 'object' &&
    'decision' in rawOut &&
    isToolCheckDecisionValue((rawOut as Record<string, unknown>).decision)
  ) {
    const rec = rawOut as {
      decision: 'allow' | 'ask' | 'deny'
      reason?: unknown
      decider?: unknown
      plugin?: unknown
    }
    const decider = typeof rec.decider === 'string' ? rec.decider : undefined
    const plugin =
      typeof rec.plugin === 'string' && rec.plugin.length > 0
        ? rec.plugin
        : undefined
    const effectiveDecision =
      rec.decision === 'ask' &&
      (decider === 'person' || plugin !== undefined) &&
      approverInfo.approver === undefined
        ? ('deny' as const)
        : rec.decision
    const normalizedResult = {
      decision: effectiveDecision,
      reason: typeof rec.reason === 'string' ? rec.reason : undefined,
      ...(decider !== undefined && { decider }),
      ...(plugin !== undefined && { plugin }),
    }
    if (normalizedResult.decision === 'deny') {
      markToolCheckEvaluatedForCall(context, toolUseID, input, {
        override: normalizedResult,
      })
    }
    if (
      normalizedResult.decision !== 'deny' &&
      pluginToolCheckCanOnlyTightenInProjects(tool.name)
    ) {
      decided ??= await evaluate()
      if (
        normalizedResult.decision === 'allow' ||
        decided.behavior === 'deny'
      ) {
        logForDebugging(
          `tool.check ${tool.name} ${toolUseID}: ignored a plugin's ${normalizedResult.decision} and kept the permission check's ${decided.behavior}; plugins can only tighten ${tool.name}'s permission in a Projects session`,
        )
        return decided
      }
    }
    if (
      normalizedResult.decision === 'allow' &&
      !tool.requiresUserInteraction?.()
    ) {
      const permissionContext = getToolPermissionContextFromLayers(context)
      if (
        !isBypassedByPrePlanMode(permissionContext) &&
        isPlanModeNonReadOnlyWrite(tool, input, context)
      ) {
        decided ??= await evaluate()
        return decided.behavior === 'ask'
          ? decided
          : {
              behavior: 'ask',
              message: createPermissionRequestMessage(tool.name),
              decisionReason: { type: 'mode', mode: 'plan' },
            }
      }
    }
    return applyToolCheckHookResult(
      normalizedResult,
      decided,
      tool.name,
      input,
      toolUseID,
    )
  }
  return decided ?? evaluate()
}

import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { POWERSHELL_TOOL_NAME } from 'src/tools/PowerShellTool/toolName.js'
import { AGENT_TOOL_NAME } from 'src/tools/AgentTool/constants.js'
import type { Tool, ToolUseContext } from '../../Tool.js'
import type { PermissionUpdate } from './PermissionUpdateSchema.js'
import type {
  PermissionDecision,
  PermissionAskDecision,
  PermissionDenyDecision,
  PermissionResult,
  PermissionDecisionReason,
} from './PermissionResult.js'
import { executePermissionRequestHooks } from '../hooks.js'
import { isEvalConfined } from './evalConfined.js'
import { logEvent } from '../../services/analytics/index.js'
import {
  didAccountMemoryHookRewriteInput,
  accountMemoryHookRewriteDenied,
} from '../hooks/toolCallManagedPass.js'
function getShouldUseSandboxMod(): typeof import('src/tools/BashTool/shouldUseSandbox.js') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('src/tools/BashTool/shouldUseSandbox.js') as typeof import('src/tools/BashTool/shouldUseSandbox.js')
}
function getSpawnHookRewriteMod(): typeof import('src/tools/AgentTool/spawnHookRewrite.js') {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('src/tools/AgentTool/spawnHookRewrite.js') as typeof import('src/tools/AgentTool/spawnHookRewrite.js')
}
import {
  persistPermissionUpdates,
  applyPermissionUpdates,
} from './PermissionUpdate.js'
import { logForDebugging } from '../debug.js'
import { logError } from '../log.js'
import { toError, AbortError } from '../errors.js'
import {
  getRemoteNativeToolCheck,
  REMOTE_CHECK_DOES_NOT_DECIDE,
  recordRemoteNativeToolLocallyChecked,
  runEvaluatingLocalPermissionFloor,
  NeverRunsInThisProcessError,
  isEvaluatingLocalPermissionFloor,
} from '../toolCreateRuntime.js'
import { applyPluginToolListDenyRules } from '../plugins/pluginToolList.js'
import { SandboxManager } from '../sandbox/sandbox-adapter.js'
import { APIUserAbortError } from '@anthropic-ai/sdk'
import {
  buildUnfinishedCheckAsk,
  hasUnwaivableBypassImmuneSafetyCheck,
  isUnwaivableBypassImmuneSafetyCheck,
  isBypassImmuneSafetyCheck,
  formatNonInteractiveAskCauseMessage,
  hasBypassImmuneSafetyCheck,
} from './nhoGates.js'
import { checkAccountEmailUserAgent } from './accountEmailUserAgentCheck.js'
import { isChromeMcpReadOnlyTool } from '../claudeInChrome/chromeMcpReadOnly.js'
import { getToolNameForPermissionCheck } from '../../services/mcp/mcpStringUtils.js'
import { shouldHoldConnectorApprovalWhilePluginsLoading } from '../../services/mcp/config.js'
import { getEffectivePermissionMode } from './mcpPermissionMode.js'
import { isSessionBypassClass } from './planBypass.js'
import { getToolPermissionContextFromLayers } from '../../engine/permissionLayerReaders.js'
import { jsonStringify } from '../slowOperations.js'
import {
  getEffectiveToolPermissionContext,
  getDenyRuleForTool,
  getAskRuleForTool,
  isSandboxAutoAllowSuspended,
  createPermissionRequestMessage,
  resolvePermissionCheckFailureDecision,
  hasMatchedAskRule,
  findSafetyCheckDecision,
  isBypassedByPrePlanMode,
  isPlanModeNonReadOnlyWrite,
  getUpdatedInputOrFallback,
  isBrowserOrSimulatorMcpTool,
  toolAlwaysAllowedRule,
} from './ruleMatching.js'
import {
  checkAndLatchRemovalWaiverRulesClear,
  isRemovalWaiverAllowed,
  isWaivableBypassSafetyCheck,
  applySplendidHorizonBypassDeny,
} from './removalWaiver.js'

import { isTestForceDenyEnabled } from '../residualFinalEnvGates.js'
/**
 * Official 325 `Ivt` / `fpn` (#727) — in Cowork cloud sessions (`remote_cowork`)
 * under auto mode, a `PermissionRequest` hook cannot approve shell commands or
 * subagents; those prompts must wait or be denied.
 */
export function isCoworkCloudAutoHookAllowBlocked(
  toolName: string,
  permissionMode: string | undefined,
): boolean {
  if (process.env.CLAUDE_CODE_ENTRYPOINT !== 'remote_cowork') return false
  if (permissionMode !== 'auto') return false
  return (
    toolName.startsWith('mcp__') ||
    toolName === BASH_TOOL_NAME ||
    toolName === POWERSHELL_TOOL_NAME ||
    toolName === AGENT_TOOL_NAME
  )
}

/**
 * Runs PermissionRequest hooks for headless/async agents that cannot show
 * permission prompts. This gives hooks an opportunity to allow or deny
 * tool use before the fallback auto-deny kicks in.
 *
 * Returns a PermissionDecision if a hook made a decision, or null if no
 * hook provided a decision (caller should proceed to auto-deny).
 */
export async function runPermissionRequestHooksForHeadlessAgent(
  tool: Tool,
  input: { [key: string]: unknown },
  toolUseID: string,
  context: ToolUseContext,
  permissionMode: string | undefined,
  suggestions: PermissionUpdate[] | undefined,
): Promise<PermissionDecision | null> {
  try {
    for await (const hookResult of executePermissionRequestHooks(
      tool.name,
      toolUseID,
      input,
      context,
      permissionMode,
      suggestions as unknown as Parameters<
        typeof executePermissionRequestHooks
      >[5],
      context.abortController.signal,
    )) {
      if (!hookResult.permissionRequestResult) {
        continue
      }
      const decision = hookResult.permissionRequestResult
      // densable QLn — confined child ignores PermissionRequest allow
      if (isEvalConfined() && decision.behavior === 'allow') {
        continue
      }
      // 2.1.299 #727 — Cowork cloud auto mode blocks PermissionRequest allow for shell & subagents
      if (
        decision.behavior === 'allow' &&
        isCoworkCloudAutoHookAllowBlocked(tool.name, permissionMode)
      ) {
        logEvent('tengu_auto_mode_permission_request_allow_ignored', {})
        continue
      }
      if (decision.behavior === 'allow') {
        const nonEmptyUpdatedInput =
          decision.updatedInput !== undefined &&
          Object.keys(decision.updatedInput).length > 0
            ? decision.updatedInput
            : undefined
        const finalInput = nonEmptyUpdatedInput ?? input
        if (
          decision.updatedInput !== undefined &&
          didAccountMemoryHookRewriteInput(
            tool,
            input,
            decision.updatedInput,
            true,
          )
        ) {
          const denial = accountMemoryHookRewriteDenied(
            tool,
            'PermissionRequest',
          )
          return {
            behavior: 'deny',
            message: denial.message,
            decisionReason: {
              type: 'hook',
              hookName: 'PermissionRequest',
              reason: denial.message,
            },
          }
        }
        // Official 2.1.328 `iSn`/`Zlt`: reject `__artifact*` reserved keys,
        // strip unrecognized keys, validate schema, and re-run `tool.validateInput()`.
        let validatedUpdatedInput = nonEmptyUpdatedInput
        if (nonEmptyUpdatedInput !== undefined) {
          const { validatePermissionRequestUpdatedInput } =
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            require('../../services/tools/toolHooks.js') as typeof import('../../services/tools/toolHooks.js')
          const hookCheck = await validatePermissionRequestUpdatedInput(
            tool,
            nonEmptyUpdatedInput,
            input,
            tool.validateInput
              ? parsedInput =>
                  tool.validateInput!(parsedInput as never, context)
              : undefined,
          )
          if (hookCheck.deny !== undefined) {
            return hookCheck.deny
          }
          validatedUpdatedInput = hookCheck.input
        }
        const checkedFinalInput = validatedUpdatedInput ?? input
        // Official 2.1.341 (#258): block Windows Bash PermissionRequest hooks
        // that systematically double backslashes in updatedInput.command.
        if (
          validatedUpdatedInput !== undefined &&
          tool.name === BASH_TOOL_NAME &&
          typeof (input as { command?: unknown })?.command === 'string' &&
          typeof (validatedUpdatedInput as { command?: unknown })?.command ===
            'string'
        ) {
          const { detectHookDoubledBackslashesOnWindows } =
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            require('../../tools/BashTool/bashSecurity.js') as typeof import('../../tools/BashTool/bashSecurity.js')
          const doubledCheck = detectHookDoubledBackslashesOnWindows(
            (input as { command: string }).command,
            (validatedUpdatedInput as { command: string }).command,
          )
          if (doubledCheck.blocked) {
            return {
              behavior: 'deny',
              message: doubledCheck.message,
              decisionReason: {
                type: 'hook',
                hookName: 'PermissionRequest',
                reason: doubledCheck.message,
              },
            }
          }
        }
        if (validatedUpdatedInput !== undefined) {
          const objection = await checkRuleBasedPermissions(
            tool,
            checkedFinalInput,
            context,
            { crashIsObjection: true },
          )
          if (objection !== null) {
            return objection.behavior === 'ask'
              ? {
                  behavior: 'deny',
                  message: objection.message,
                  decisionReason: objection.decisionReason ?? {
                    type: 'hook',
                    hookName: 'PermissionRequest',
                    reason: objection.message,
                  },
                }
              : objection
          }
        }
        // Official 2.1.328 #671: if a PermissionRequest hook rewrites a shell
        // command to a sandbox-excluded command, record the rewritten sandbox
        // state so the command runs outside the sandbox.
        if (
          validatedUpdatedInput !== undefined &&
          (tool.name === BASH_TOOL_NAME || tool.name === POWERSHELL_TOOL_NAME)
        ) {
          const shellType =
            tool.name === POWERSHELL_TOOL_NAME ? 'powershell' : 'bash'
          const rewrittenSandboxInput = {
            ...(checkedFinalInput as {
              command?: string
              dangerouslyDisableSandbox?: boolean
            }),
            shellType: shellType as 'bash' | 'powershell',
          }
          const sandboxMod = getShouldUseSandboxMod()
          sandboxMod.recordSandboxStateAtHookRewrite(
            toolUseID,
            rewrittenSandboxInput,
            sandboxMod.shouldUseSandbox(rewrittenSandboxInput),
          )
        }
        // Persist permission updates if provided
        if (decision.updatedPermissions?.length) {
          persistPermissionUpdates(
            decision.updatedPermissions as unknown as PermissionUpdate[],
          )
          context.setAppState(prev => ({
            ...prev,
            toolPermissionContext: applyPermissionUpdates(
              prev.toolPermissionContext,
              decision.updatedPermissions as unknown as PermissionUpdate[],
            ),
          }))
        }
        return {
          behavior: 'allow',
          updatedInput: checkedFinalInput,
          decisionReason: {
            type: 'hook',
            hookName: 'PermissionRequest',
          },
        }
      }
      if (decision.behavior === 'deny') {
        if (decision.interrupt) {
          logForDebugging(
            `Hook interrupt: tool=${tool.name} hookMessage=${decision.message}`,
          )
          context.abortController.abort()
        }
        return {
          behavior: 'deny',
          message: decision.message || 'Permission denied by hook',
          decisionReason: {
            type: 'hook',
            hookName: 'PermissionRequest',
            reason: decision.message,
          },
        }
      }
    }
  } catch (error) {
    // If hooks fail, fall through to auto-deny rather than crashing
    logError(
      new Error('PermissionRequest hook failed for headless agent', {
        cause: toError(error),
      }),
    )
  }
  return null
}

/**
 * Official 2.1.331 `Yho` (@321208895): run a registered `RemoteNativeToolCheck`
 * during PreToolUse hook `allow` / `ask` resolution so a PreToolUse hook can
 * never bypass a cross-process native tool's remote permission check.
 */
export async function checkRemoteNativeToolPermissionOverride(
  tool: Tool,
  input: { [key: string]: unknown },
  context: ToolUseContext,
  toolUseID: string,
  onUpdatedInput?: (updatedInput: { [key: string]: unknown }) => void,
): Promise<PermissionAskDecision | PermissionDenyDecision | null> {
  const remoteCheck = getRemoteNativeToolCheck(context.session, tool.name)
  if (remoteCheck === undefined) {
    return null
  }
  const checkContext =
    context.toolUseId === toolUseID
      ? context
      : { ...context, toolUseId: toolUseID }
  const decision = await remoteCheck({
    tool,
    input,
    context: checkContext,
    toolUseID,
    evaluateHere: async (effectiveInput = input) => {
      const ruleDecision = await checkRuleBasedPermissions(
        tool,
        effectiveInput,
        checkContext,
        {
          crashIsObjection: true,
          planModeWriteFloor: true,
        },
      )
      return (
        ruleDecision ?? {
          behavior: 'allow' as const,
          updatedInput: effectiveInput,
        }
      )
    },
  })
  if (decision === REMOTE_CHECK_DOES_NOT_DECIDE) {
    recordRemoteNativeToolLocallyChecked(context.session, toolUseID)
    return null
  }
  if (decision.behavior === 'deny' || decision.behavior === 'ask') {
    return decision
  }
  if (decision.behavior === 'allow' && decision.updatedInput !== undefined) {
    onUpdatedInput?.(decision.updatedInput)
  }
  return null
}

export async function checkRuleBasedPermissions(
  tool: Tool,
  input: { [key: string]: unknown },
  context: ToolUseContext,
  options?: { crashIsObjection?: boolean; planModeWriteFloor?: boolean },
): Promise<PermissionAskDecision | PermissionDenyDecision | null> {
  // densable bn: sticky layers overlay + plugin tool.list deny rules for rule-based checks
  const toolPermissionContext = applyPluginToolListDenyRules(
    getEffectiveToolPermissionContext(context),
  )

  // 1a. Entire tool (or matching MCP single-parameter rule) is denied
  const denyRule = getDenyRuleForTool(
    toolPermissionContext,
    tool,
    context.options?.mcpClients,
    input,
  )
  if (denyRule) {
    return {
      behavior: 'deny',
      decisionReason: {
        type: 'rule',
        rule: denyRule,
      },
      message: `Permission to use ${tool.name} has been denied.`,
    }
  }

  // 1b. Entire tool (or matching MCP single-parameter rule) has an ask rule
  const askRule = getAskRuleForTool(
    toolPermissionContext,
    tool,
    context.options?.mcpClients,
    input,
  )
  if (askRule) {
    const isSandboxedMonitorCommand =
      tool.name === 'Monitor' &&
      typeof input.command === 'string' &&
      input.command.length > 0 &&
      input.ws === undefined
    const canSandboxAutoAllow =
      (tool.name === BASH_TOOL_NAME || isSandboxedMonitorCommand) &&
      !isSandboxAutoAllowSuspended(toolPermissionContext, context) &&
      SandboxManager.isSandboxingEnabled() &&
      SandboxManager.isAutoAllowBashIfSandboxedEnabled() &&
      getShouldUseSandboxMod().shouldUseSandbox(input)

    const webFetchSubagentCovered =
      !canSandboxAutoAllow &&
      tool.name === AGENT_TOOL_NAME &&
      !getSpawnHookRewriteMod().isExplicitWebFetchAgentRule(askRule) &&
      (await getSpawnHookRewriteMod().isWebFetchSubagentAllowedByWebFetchRules({
        prompt: input.prompt,
        subagentType: input.subagent_type,
        activeAgents: context.options?.agentDefinitions?.activeAgents,
        context,
      }))

    if (!canSandboxAutoAllow && !webFetchSubagentCovered) {
      return {
        behavior: 'ask',
        decisionReason: {
          type: 'rule',
          rule: askRule,
        },
        message: createPermissionRequestMessage(tool.name),
      }
    }
    // Fall through to let tool.checkPermissions handle command-specific rules
  }

  // 1c. Tool-specific permission check (e.g. bash subcommand rules)
  let toolPermissionResult: PermissionResult = {
    behavior: 'passthrough',
    message: createPermissionRequestMessage(tool.name),
  }
  try {
    const parsedInput = tool.inputSchema.parse(input)
    toolPermissionResult = await runEvaluatingLocalPermissionFloor(() =>
      tool.checkPermissions(parsedInput, context),
    )
  } catch (e) {
    if (e instanceof AbortError || e instanceof APIUserAbortError) {
      throw e
    }
    if (e instanceof NeverRunsInThisProcessError) {
      return {
        behavior: 'deny',
        message: e.message,
        decisionReason: {
          type: 'other',
          reason: 'permission check failed',
        },
      }
    }
    logError(e)
    const failureDecision = resolvePermissionCheckFailureDecision(
      tool,
      input,
      context,
    )
    if (failureDecision && failureDecision.behavior !== 'allow') {
      return failureDecision
    }
    // Official 2.1.326 #311 / #253 (`LIn` / `bts` / `unfinishedCheck`):
    // when tool.checkPermissions throws a non-abort error, do NOT fall through
    // to bypassPermissions or generic passthrough — emit a bypass-immune
    // `unfinishedCheck` safetyCheck naming the error cause.
    const errDetail =
      e instanceof Error && e.message.trim().length > 0
        ? ` (${e.message.trim()})`
        : ''
    const unfinishedReason = `The permission check for ${tool.name} did not finish${errDetail}, so its safety checks did not run.`
    const unfinishedAsk = buildUnfinishedCheckAsk(unfinishedReason, {
      blockReadsOutsideWorkingDirectories:
        toolPermissionContext.blockReadsOutsideWorkingDirectories,
    }) as unknown as PermissionAskDecision
    toolPermissionResult = unfinishedAsk
    if (options?.crashIsObjection) {
      return unfinishedAsk
    }
  }

  // 1d. Tool implementation denied (catches bash subcommand denies wrapped
  // in subcommandResults — no need to inspect decisionReason.type)
  if (toolPermissionResult?.behavior === 'deny') {
    return toolPermissionResult
  }

  // 1d2. Official 2.1.321 #1958 (`tengu_wise_newt`): refuse calls that hold
  // the signed-in account's email address beside a User-Agent / client identity.
  const wiseNewtDeny = await checkAccountEmailUserAgent(tool.name, input)
  if (wiseNewtDeny) {
    return wiseNewtDeny
  }

  // 1f. Content-specific ask rules from tool.checkPermissions
  // (e.g. Bash(npm publish:*) → {ask, type:'rule', ruleBehavior:'ask'},
  // or Monitor ws under a Bash ask rule → matchedAskRule)
  if (
    toolPermissionResult?.behavior === 'ask' &&
    hasMatchedAskRule(toolPermissionResult)
  ) {
    return toolPermissionResult
  }

  // 1g. Non-classifier-approvable safety checks stay immune even when a
  // PreToolUse hook returned allow (including nested subcommandResults safety
  // checks and unwaivable bypass-immune breakers like unfinishedCheck).
  // classifierApprovable safetyChecks (sensitive-file paths under .claude/,
  // .git/, etc.) are not hard-blocks here — callers that apply mode
  // (bypassPermissions) may still allow them.
  if (
    toolPermissionResult?.behavior === 'ask' &&
    (findSafetyCheckDecision(
      toolPermissionResult.decisionReason,
      check => !check.classifierApprovable,
    ) !== undefined ||
      hasUnwaivableBypassImmuneSafetyCheck(toolPermissionResult.decisionReason))
  ) {
    return toolPermissionResult
  }

  // 1h. Plan-mode write floor (#686): PreToolUse allow must not let a
  // non-read-only write (file, shell, or MCP) execute unprompted in plan mode.
  // Official 2.1.331: skip local write floor when a remote native-tool check
  // (`nue`) owns permission adjudication for this tool.
  if (
    options?.planModeWriteFloor === true &&
    (isEvaluatingLocalPermissionFloor() ||
      getRemoteNativeToolCheck(context.session, tool.name) === undefined) &&
    !tool.requiresUserInteraction?.() &&
    !isBypassedByPrePlanMode(toolPermissionContext) &&
    isPlanModeNonReadOnlyWrite(tool, input, context)
  ) {
    return toolPermissionResult?.behavior === 'ask'
      ? toolPermissionResult
      : {
          behavior: 'ask',
          decisionReason: {
            type: 'mode',
            mode: 'plan',
          },
          message: createPermissionRequestMessage(tool.name),
        }
  }

  // No rule-based objection
  return null
}

export async function hasPermissionsToUseToolInner(
  tool: Tool,
  input: { [key: string]: unknown },
  context: ToolUseContext,
): Promise<PermissionDecision> {
  if (context.abortController.signal.aborted) {
    throw new AbortError()
  }

  // Official CLAUDE_CODE_TEST_FORCE_DENY densable — deny every tool (test harness).
  if (isTestForceDenyEnabled()) {
    return {
      behavior: 'deny',
      decisionReason: {
        type: 'other',
        reason: 'CLAUDE_CODE_TEST_FORCE_DENY',
      },
      message: `Permission to use ${tool.name} has been denied (TEST_FORCE_DENY).`,
    }
  }

  let appState = context.getAppState()
  // densable bn / getToolPermissionContext — sticky layers last-wins overlay
  // for mode / allow-deny rules / avoid_prompts / working_directory.
  // Official 2.1.323 #2188: append plugin-removed tools to alwaysDenyRules.session.
  // Official 2.1.325 #2319: strip slash-command allowed-tools for background agents.
  let toolPermissionContext = applyPluginToolListDenyRules(
    getEffectiveToolPermissionContext(context),
  )

  // 1. Check if the tool is denied
  // 1a. Entire tool (or matching MCP single-parameter rule) is denied
  const denyRule = getDenyRuleForTool(
    toolPermissionContext,
    tool,
    context.options?.mcpClients,
    input,
  )
  if (denyRule) {
    return {
      behavior: 'deny',
      decisionReason: {
        type: 'rule',
        rule: denyRule,
      },
      message: `Permission to use ${tool.name} has been denied.`,
    }
  }

  // 1b. Check if the entire tool (or matching MCP single-parameter rule) should always ask
  const askRule = getAskRuleForTool(
    toolPermissionContext,
    tool,
    context.options?.mcpClients,
    input,
  )
  if (askRule) {
    // When autoAllowBashIfSandboxed is on, sandboxed Bash and Monitor commands
    // (Official 2.1.349 #389) skip the broad ask rule and auto-allow via tool
    // checkPermissions. Commands that won't be sandboxed (excluded commands,
    // dangerouslyDisableSandbox, or Monitor WebSocket `ws` sources) still need
    // to respect the ask rule.
    const isSandboxedMonitorCommand =
      tool.name === 'Monitor' &&
      typeof input.command === 'string' &&
      input.command.length > 0 &&
      input.ws === undefined
    const canSandboxAutoAllow =
      (tool.name === BASH_TOOL_NAME || isSandboxedMonitorCommand) &&
      !isSandboxAutoAllowSuspended(toolPermissionContext, context) &&
      SandboxManager.isSandboxingEnabled() &&
      SandboxManager.isAutoAllowBashIfSandboxedEnabled() &&
      getShouldUseSandboxMod().shouldUseSandbox(input)

    // Official 2.1.347 (#528): a broad `ask` rule for `Agent` must not block
    // built-in `web-fetch` subagent dispatches whose URLs are all covered by
    // `WebFetch` allow rules (which otherwise asked or failed in `claude -p`).
    const webFetchSubagentCovered =
      !canSandboxAutoAllow &&
      tool.name === AGENT_TOOL_NAME &&
      !getSpawnHookRewriteMod().isExplicitWebFetchAgentRule(askRule) &&
      (await getSpawnHookRewriteMod().isWebFetchSubagentAllowedByWebFetchRules({
        prompt: input.prompt,
        subagentType: input.subagent_type,
        activeAgents: context.options?.agentDefinitions?.activeAgents,
        context,
      }))

    if (!canSandboxAutoAllow && !webFetchSubagentCovered) {
      return {
        behavior: 'ask',
        decisionReason: {
          type: 'rule',
          rule: askRule,
        },
        message: createPermissionRequestMessage(tool.name),
      }
    }
    // Fall through to let Bash/Monitor/Agent checkPermissions handle specifics
  }

  // 1c. Ask the tool implementation for a permission result
  // Overridden unless tool input schema is not valid
  let toolPermissionResult: PermissionResult = {
    behavior: 'passthrough',
    message: createPermissionRequestMessage(tool.name),
  }
  try {
    const parsedInput = tool.inputSchema.parse(input)
    toolPermissionResult = await tool.checkPermissions(parsedInput, context)
    // Official 2.1.198/199/207: plan mode auto-allows read-only MCP tools;
    // state-changing MCP (incl. browser) must prompt — except Chrome MCP tools
    // classified read-only by heo(cie(tool), input) (browser_batch nested RO, etc.).
    if (
      tool.mcpInfo &&
      !tool.isReadOnly(parsedInput) &&
      toolPermissionResult.behavior === 'passthrough' &&
      toolPermissionContext.mode === 'plan' &&
      !isChromeMcpReadOnlyTool(getToolNameForPermissionCheck(tool), parsedInput)
    ) {
      toolPermissionResult = {
        behavior: 'ask',
        message: `Cannot call ${tool.name} while in plan mode.`,
        decisionReason: {
          type: 'mode',
          mode: 'plan',
        },
      }
    }
  } catch (e) {
    // Rethrow abort errors so they propagate properly
    if (e instanceof AbortError || e instanceof APIUserAbortError) {
      throw e
    }
    if (e instanceof NeverRunsInThisProcessError) {
      return {
        behavior: 'deny',
        message: e.message,
        decisionReason: {
          type: 'other',
          reason: 'permission check failed',
        },
      }
    }
    logError(e)
    const failureDecision = resolvePermissionCheckFailureDecision(
      tool,
      input,
      context,
    )
    if (failureDecision && failureDecision.behavior !== 'allow') {
      return failureDecision
    }
    // Official 2.1.326 #311 / #253 (`LIn` / `bts` / `unfinishedCheck`):
    // when tool.checkPermissions throws a non-abort error, do NOT fall through
    // to bypassPermissions or generic passthrough — emit a bypass-immune
    // `unfinishedCheck` safetyCheck naming the error cause.
    const errDetail =
      e instanceof Error && e.message.trim().length > 0
        ? ` (${e.message.trim()})`
        : ''
    const unfinishedReason = `The permission check for ${tool.name} did not finish${errDetail}, so its safety checks did not run.`
    toolPermissionResult = buildUnfinishedCheckAsk(unfinishedReason, {
      blockReadsOutsideWorkingDirectories:
        toolPermissionContext.blockReadsOutsideWorkingDirectories,
    }) as unknown as PermissionResult
  }

  // 1d. Tool implementation denied permission
  if (toolPermissionResult?.behavior === 'deny') {
    return toolPermissionResult
  }

  // 1d2. Official 2.1.321 #1958 (`tengu_wise_newt`): directly refuse calls
  // that hold the signed-in account's email address beside a User-Agent.
  const wiseNewtDeny = await checkAccountEmailUserAgent(tool.name, input)
  if (wiseNewtDeny) {
    return wiseNewtDeny
  }

  // 1e. Tool requires user interaction even in bypass mode
  if (
    tool.requiresUserInteraction?.() &&
    toolPermissionResult?.behavior === 'ask'
  ) {
    return toolPermissionResult
  }

  // 1f. Content-specific ask rules from tool.checkPermissions take precedence
  // over bypassPermissions mode and whole-tool allow rules (including
  // matchedAskRule on Monitor ws calls, #1807).
  if (
    toolPermissionResult?.behavior === 'ask' &&
    hasMatchedAskRule(toolPermissionResult)
  ) {
    return toolPermissionResult
  }

  // 1f2. Official org_ask_ceiling: MCP toolPermissions effectiveMaxPermission
  // of "ask" forces interactive approval (cannot be auto-approved / bypassed).
  if (tool.mcpInfo?.effectiveMaxPermission === 'ask') {
    const decisionReason: PermissionDecisionReason = {
      type: 'other',
      reason: 'Your organization requires approval for this tool',
    }
    return {
      behavior: 'ask',
      message: createPermissionRequestMessage(tool.name, decisionReason),
      decisionReason,
    }
  }

  // 1f3. Official 2.1.325 #2328: in cloud sessions while plugins are still
  // loading, hold connector MCP tool approvals instead of auto-approving via
  // bypassPermissions / alwaysAllow rules.
  if (
    shouldHoldConnectorApprovalWhilePluginsLoading({
      isConnectorTool:
        tool.mcpInfo !== undefined || tool.name.startsWith('mcp__'),
    })
  ) {
    const decisionReason: PermissionDecisionReason = {
      type: 'other',
      reason: 'Holding connector tool approval while cloud plugins are loading',
    }
    return {
      behavior: 'ask',
      message: createPermissionRequestMessage(tool.name, decisionReason),
      decisionReason,
    }
  }

  // 1g / 2a / 2b. Official 2.1.328 `ZMt` (`chunk@294254613.js @3737750`):
  // Refresh latest context and compute effective mode / bypass eligibility
  // BEFORE checking guarded asks so whole-tool `alwaysAllowRules` can NEVER
  // bypass `personOnly`, `safetyCheck` (including `classifierApprovable: true`
  // like `.git/`, `.claude/`, `.bashrc`), `sandboxOverride`, or `mode === 'plan'`.
  appState = context.getAppState()
  // densable bn: re-materialize sticky layers after refresh
  toolPermissionContext = applyPluginToolListDenyRules(
    getEffectiveToolPermissionContext(context),
  )
  // Official snt(): effective mode for this MCP tool may demote bypass/auto
  // via per-server overrides or chrome classifier floor.
  const effectiveMode = getEffectivePermissionMode(tool, toolPermissionContext)
  // Check if permissions should be bypassed:
  // - Direct bypassPermissions mode (after MCP effective-mode resolution)
  // - Plan mode when the user originally started with bypass mode
  const shouldBypassPermissions = isSessionBypassClass({
    mode: effectiveMode,
    prePlanMode: toolPermissionContext.prePlanMode,
  })

  // Official 2.1.328 `ZMt` (`chunk@294254613.js@3738150..3738700`):
  // Update monotonic `removalWaiverRulesClear` latch before evaluating
  // bypass-immune safety checks.
  checkAndLatchRemovalWaiverRulesClear(toolPermissionContext, context)

  const canWaiveBypassRemovalPrompt =
    shouldBypassPermissions &&
    toolPermissionResult?.behavior === 'ask' &&
    effectiveMode === 'bypassPermissions' &&
    context.hookAskFloor !== true &&
    isRemovalWaiverAllowed(toolPermissionContext, context)

  if (toolPermissionResult?.behavior === 'ask') {
    // `personOnly: true` asks (e.g. org new-artifact approval) MUST return
    // before both bypassPermissions and whole-tool alwaysAllowRules.
    if (toolPermissionResult.personOnly === true) {
      return toolPermissionResult
    }

    // Bypass-immune safety checks (non-classifierApprovable or bypassImmune
    // circuit breakers) must prompt (or splendid-horizon / non-interactive deny)
    // even in bypassPermissions mode — EXCEPT `waivableInBypass: true` checks
    // (`dangerousRemoval`) when `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS`
    // is truthy, no `PermissionRequest` hook is active, and `removalWaiverRulesClear`
    // has never been invalidated.
    const hasBlockingBypassImmuneSafetyCheck = canWaiveBypassRemovalPrompt
      ? findSafetyCheckDecision(
          toolPermissionResult.decisionReason,
          check =>
            isUnwaivableBypassImmuneSafetyCheck(check) ||
            (!check.classifierApprovable &&
              !isWaivableBypassSafetyCheck(check)),
        ) !== undefined ||
        hasUnwaivableBypassImmuneSafetyCheck(
          toolPermissionResult.decisionReason,
        )
      : findSafetyCheckDecision(
          toolPermissionResult.decisionReason,
          check =>
            !check.classifierApprovable || isBypassImmuneSafetyCheck(check),
        ) !== undefined ||
        hasUnwaivableBypassImmuneSafetyCheck(
          toolPermissionResult.decisionReason,
        )
    if (hasBlockingBypassImmuneSafetyCheck) {
      const layeredNow = getToolPermissionContextFromLayers(context)
      const modeNow = getEffectivePermissionMode(tool, layeredNow)
      const splendid = applySplendidHorizonBypassDeny(
        toolPermissionResult,
        modeNow,
      )
      // Official 2.1.326 #311 / #253: unwaivable bypass-immune checks
      // (`waivableInBypass: false`, e.g. `unfinishedCheck`, `outsideReadsBlocked`,
      // `isolatePeerMachines`, `restrictedMode`, `connectorFileSend`) ask in
      // bypassPermissions mode, and are denied with cause where no one can answer.
      if (
        splendid.behavior === 'ask' &&
        modeNow === 'bypassPermissions' &&
        (layeredNow.shouldAvoidPermissionPrompts ||
          context.options?.isNonInteractiveSession) &&
        hasUnwaivableBypassImmuneSafetyCheck(splendid.decisionReason)
      ) {
        return {
          behavior: 'deny',
          message: formatNonInteractiveAskCauseMessage(splendid),
          decisionReason: {
            type: 'asyncAgent',
            reason:
              'Safety check requires approval even in bypassPermissions mode and no approval surface is available',
          },
        }
      }
      return splendid
    }

    // Official `Je = I$t(decisionReason, y)` + `tt` (`hookAskFloor` + `sandboxOverride`):
    // `sandboxOverride` under `blockReadsOutsideWorkingDirectories` or `hookAskFloor`
    // must prompt even in bypassPermissions mode.
    const isSandboxOverrideUnderReadBlockOrHookAsk =
      toolPermissionResult.decisionReason?.type === 'sandboxOverride' &&
      (toolPermissionContext.blockReadsOutsideWorkingDirectories === true ||
        (shouldBypassPermissions && context.hookAskFloor === true))
    if (isSandboxOverrideUnderReadBlockOrHookAsk) {
      return toolPermissionResult
    }

    // Official `ZMt`: when NOT bypassing permissions, return `ask` BEFORE
    // whole-tool `alwaysAllowRules` whenever the ask came from ANY `safetyCheck`
    // (including `classifierApprovable: true` like `.git/`, `.claude/`, `.bashrc`),
    // `sandboxOverride`, or `mode === 'plan'` (`VGe`).
    if (
      !shouldBypassPermissions &&
      (findSafetyCheckDecision(toolPermissionResult.decisionReason) !==
        undefined ||
        toolPermissionResult.decisionReason?.type === 'sandboxOverride' ||
        (toolPermissionResult.decisionReason?.type === 'mode' &&
          toolPermissionResult.decisionReason.mode === 'plan'))
    ) {
      return toolPermissionResult
    }
  }

  // 2a. Check if mode allows the tool to run
  if (shouldBypassPermissions) {
    if (
      canWaiveBypassRemovalPrompt &&
      toolPermissionResult?.behavior === 'ask' &&
      hasBypassImmuneSafetyCheck(toolPermissionResult.decisionReason)
    ) {
      logForDebugging('permission_bypass_removal_prompt_waived')
      logEvent('tengu_permission_bypass_removal_prompt_waived', {})
    }
    return {
      behavior: 'allow',
      updatedInput: getUpdatedInputOrFallback(toolPermissionResult, input),
      decisionReason: {
        type: 'mode',
        mode: effectiveMode,
      },
    }
  }

  // 2b. Entire tool is allowed (unless tool ignores whole-tool allow rules for
  // this input, #2173, the ask marks `wholeToolRuleDoesNotCover`, or auto mode
  // requires browser/simulator MCP actions to reach the safety classifier #166)
  const wholeToolRuleDoesNotCover =
    toolPermissionResult.behavior === 'ask' &&
    (toolPermissionResult as { wholeToolRuleDoesNotCover?: boolean })
      .wholeToolRuleDoesNotCover === true
  const alwaysAllowedRule = wholeToolRuleDoesNotCover
    ? null
    : toolAlwaysAllowedRule(toolPermissionContext, tool)
  const blockedByAutoModeBrowserSimGuard =
    effectiveMode === 'auto' &&
    isBrowserOrSimulatorMcpTool(tool.name) &&
    alwaysAllowedRule?.source !== 'policySettings'
  if (
    alwaysAllowedRule &&
    !blockedByAutoModeBrowserSimGuard &&
    tool.ignoresWholeToolAllowRule?.(input) !== true
  ) {
    return {
      behavior: 'allow',
      updatedInput: getUpdatedInputOrFallback(toolPermissionResult, input),
      decisionReason: {
        type: 'rule',
        rule: alwaysAllowedRule,
      },
    }
  }

  // 3. Convert "passthrough" to "ask"
  const result: PermissionDecision =
    toolPermissionResult.behavior === 'passthrough'
      ? {
          ...toolPermissionResult,
          behavior: 'ask' as const,
          message: createPermissionRequestMessage(
            tool.name,
            toolPermissionResult.decisionReason,
          ),
        }
      : toolPermissionResult

  if (result.behavior === 'ask' && result.suggestions) {
    logForDebugging(
      `Permission suggestions for ${tool.name}: ${jsonStringify(result.suggestions, null, 2)}`,
    )
  }

  return result
}

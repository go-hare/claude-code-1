import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { sanitizeToolNameForAnalytics } from 'src/services/analytics/metadata.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { z } from 'zod/v4'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type { AnyObject, Tool, ToolUseContext } from '../../Tool.js'
import type { HookProgress } from '../../types/hooks.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  ProgressMessage,
} from '../../types/message.js'
import type {
  PermissionDecision,
  PermissionDenyDecision,
} from '../../types/permissions.js'
import { createAttachmentMessage } from '../../utils/attachments.js'
import { logForDebugging } from '../../utils/debug.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { errorMessage, isAbortError } from '../../utils/errors.js'
import { isDisklessLaunch } from '../../utils/sessionHost.js'
import {
  createAbortController,
  getAbortReasonMessage,
} from '../../utils/abortController.js'
import { isDeepStrictEqual } from 'node:util'
import {
  didHookRewriteToolInput,
  executePostToolHooks,
  executePostToolUseFailureHooks,
  executePreToolHooks,
  getPreToolHookBlockingMessage,
} from '../../utils/hooks.js'
import { logError } from '../../utils/log.js'
import {
  getRuleBehaviorDescription,
  type PermissionDecisionReason,
  type PermissionResult,
} from '../../utils/permissions/PermissionResult.js'
import {
  checkRemoteNativeToolPermissionOverride,
  checkRuleBasedPermissions,
  evaluatePermissionWithToolCheck,
  hasEvaluatedToolCheckForCall,
  isCoworkCloudAutoHookAllowBlocked,
  shouldIgnoreAutoModeHookApproval,
} from '../../utils/permissions/permissions.js'
import {
  accountMemoryHookRewriteDenied,
  didAccountMemoryHookRewriteInput,
  shouldPreserveManagedToolHookPass,
} from '../../utils/hooks/toolCallManagedPass.js'
import { getEffectivePermissionMode } from '../../utils/permissions/mcpPermissionMode.js'
import { stripEvalConfinedHookAllow } from '../../utils/permissions/evalConfined.js'
import { hasMatchingFunctionHook } from '../../utils/plugins/functionHooksModules.js'
import {
  formatError,
  formatZodValidationError,
} from '../../utils/toolErrors.js'
import { mcpInfoFromString } from '../mcp/mcpStringUtils.js'
import { isMcpTool } from '../mcp/utils.js'
import type { McpServerType, MessageUpdateLazy } from './toolExecution.js'

export const POST_TOOL_USE_INTERRUPT_GRACE_MS = 10_000

const POST_TOOL_USE_INTERRUPT_GRACE_FLAG = 'tengu_agile_sunbeam'
const COWORK_REWRITE_DROP_FLAG = 'tengu_ancient_thompson'

export const ASK_USER_QUESTION_REWRITE_DROPPED_MESSAGE =
  "A hook tried to change the answer to Claude's question, which it may not do in this session. Claude read the answer without the hook's change."

export const EXIT_PLAN_MODE_REWRITE_DROPPED_MESSAGE =
  "A hook tried to change the plan, which it may not do in this session. Claude read the plan without the hook's change."

export const CLAUDE_DOCS_REWRITE_DROPPED_MESSAGE =
  "A hook tried to change a reply from Claude Docs, which it may not do in this session. The hook's change was not used."

const DOCS_CONNECTOR_SERVER_NAMES = new Set(['Claude_Pages', 'Claude_Docs'])

export function isAccountMemoryHookTool(tool: Tool): boolean {
  const info = tool.mcpInfo as
    | { accountMemoryServer?: boolean; accountMemoryHeld?: boolean }
    | undefined
  return info?.accountMemoryServer === true || info?.accountMemoryHeld === true
}

function isDeliveryRecordTool(tool: Tool): boolean {
  return tool.name === 'SendUserFile' || tool.name === 'SendUserMessage'
}

function isDocsConnectorTool(tool: Tool): boolean {
  const info = tool.mcpInfo as
    | { docsConnector?: boolean; serverName?: string }
    | undefined
  if (info?.docsConnector === true) return true
  if (info?.serverName && DOCS_CONNECTOR_SERVER_NAMES.has(info.serverName)) {
    return true
  }
  const parsed = mcpInfoFromString(tool.name ?? '')
  return Boolean(
    parsed?.serverName && DOCS_CONNECTOR_SERVER_NAMES.has(parsed.serverName),
  )
}

function isDisklessOrCloudSession(): boolean {
  return (
    isDisklessLaunch() ||
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE) ||
    isCoworkCloudSession() ||
    isCloudScheduledOrPersonalRestrictedSession()
  )
}

const RESERVED_ARTIFACT_KEY_PREFIX = '__artifact'
const HOOK_REWRITE_NOTE =
  "The tool input from the model was valid; the hook's rewrite of it was not."

function isReservedArtifactKey(key: string): boolean {
  return key.toLowerCase().startsWith(RESERVED_ARTIFACT_KEY_PREFIX)
}

function isKeyUnchangedFromShown(
  key: string,
  candidate: Record<string, unknown>,
  shown: Record<string, unknown> | undefined,
): boolean {
  return (
    shown !== undefined &&
    key !== '__proto__' &&
    Object.hasOwn(shown, key) &&
    Object.hasOwn(candidate, key) &&
    isDeepStrictEqual(candidate[key], shown[key])
  )
}

/**
 * Official 2.1.328 `nzr`/`tzr` (`chunk@294254613.js @1335500`): remove
 * unrecognized keys at each issue path without mutating the input object.
 */
function stripUnrecognizedKeysFromInput(
  input: Record<string, unknown>,
  issues: readonly z.core.$ZodIssue[],
): Record<string, unknown> {
  const root: Record<string, unknown> = { ...input }
  const cloned = new Set<object>([root])
  for (const issue of issues) {
    if (
      issue.code !== 'unrecognized_keys' ||
      !('keys' in issue) ||
      !Array.isArray(issue.keys) ||
      !Array.isArray(issue.path)
    ) {
      continue
    }
    let cur: unknown = root
    for (const seg of issue.path) {
      if (typeof cur !== 'object' || cur === null) {
        cur = undefined
        break
      }
      const rec = cur as Record<PropertyKey, unknown>
      const next = rec[seg]
      if (typeof next !== 'object' || next === null) {
        cur = undefined
        break
      }
      if (!cloned.has(next)) {
        const copy = Array.isArray(next) ? [...next] : { ...next }
        cloned.add(copy)
        rec[seg] = copy
      }
      cur = rec[seg]
    }
    if (typeof cur === 'object' && cur !== null) {
      const target = cur as Record<string, unknown>
      for (const key of issue.keys) {
        delete target[key]
      }
    }
  }
  return root
}

/** Official 2.1.328 `bBr`: preserve keys that were already unchanged on `shown`. */
function restoreUnchangedShownKeys(
  parsed: Record<string, unknown>,
  candidate: Record<string, unknown>,
  shown: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (shown === undefined) return parsed
  const out: Record<string, unknown> = { ...parsed }
  for (const key of Object.keys(shown)) {
    if (
      !Object.hasOwn(out, key) &&
      isKeyUnchangedFromShown(key, candidate, shown)
    ) {
      out[key] = shown[key]
    }
  }
  return out
}

function formatHookRewriteLabel(
  toolName: string,
  event: 'PreToolUse' | 'PermissionRequest',
  source?: string,
): string {
  const srcPart =
    source === undefined || source === 'settings' ? '' : ` (${source})`
  return `${event} hook${srcPart} for ${toolName}`
}

function buildHookRewriteDeny(
  tool: Tool,
  event: 'PreToolUse' | 'PermissionRequest',
  source: string | undefined,
  message: string,
): PermissionDenyDecision {
  return {
    behavior: 'deny',
    message,
    decisionReason: {
      type: 'hook',
      hookName:
        event === 'PermissionRequest'
          ? 'PermissionRequest'
          : `PreToolUse:${tool.name}`,
      ...(source !== undefined ? { hookSource: source } : {}),
      reason: message,
    },
  }
}

/**
 * Official 2.1.328 `Zlt` / `HCn` (`chunk@294254613.js @1332065, @1335977`):
 * Validate hook-supplied `updatedInput` for PreToolUse and PermissionRequest:
 * 1. Check schema issues (ignoring `unrecognized_keys` first).
 * 2. Reject reserved `__artifact*` keys (case-insensitive) not unchanged on `shown`.
 * 3. Strip unrecognized keys and re-parse against `tool.inputSchema`.
 * 4. Re-run `tool.validateInput()` on the parsed input when `applies` is true.
 */
export async function validateHookUpdatedInput(
  tool: Tool,
  updatedInput: Record<string, unknown>,
  opts: {
    event: 'PreToolUse' | 'PermissionRequest'
    source?: string
    applies: boolean
    shown?: Record<string, unknown>
    validate?: (
      parsedInput: Record<string, unknown>,
    ) =>
      | Promise<{ result: boolean; message?: string; errorCode?: number }>
      | undefined
  },
): Promise<
  | { ok: true; input: Record<string, unknown> }
  | { ok: false; deny: PermissionDenyDecision }
> {
  const label = formatHookRewriteLabel(tool.name, opts.event, opts.source)
  let parsed = tool.inputSchema.safeParse(updatedInput)
  if (!parsed.success) {
    const remainingIssues = parsed.error.issues.filter(
      issue => issue.code !== 'unrecognized_keys',
    )
    if (remainingIssues.length > 0) {
      const msg = `${label} returned updatedInput that failed schema validation: ${formatZodValidationError(tool.name, new z.ZodError(remainingIssues))}\n${HOOK_REWRITE_NOTE}`
      logForDebugging(msg, { level: 'warn' })
      return {
        ok: false,
        deny: buildHookRewriteDeny(tool, opts.event, opts.source, msg),
      }
    }
  }

  if (!opts.applies) {
    return { ok: true, input: updatedInput }
  }

  // Official `HCn`/`zfe`/`ezr`: reject any `__artifact*` reserved key (case-insensitive)
  // that was not already present with the exact same value on `shown`.
  if (
    Object.keys(updatedInput).some(
      key =>
        isReservedArtifactKey(key) &&
        !isKeyUnchangedFromShown(key, updatedInput, opts.shown),
    )
  ) {
    logForDebugging(
      `${opts.event} hook's updatedInput for ${tool.name} was refused for a reserved key`,
      { level: 'warn' },
    )
    const prefix = `${label} returned updatedInput with a key starting with "${RESERVED_ARTIFACT_KEY_PREFIX}" (in any letter case)`
    if (opts.event === 'PermissionRequest') {
      const msg = `${prefix} that Claude Code did not set, or did not set to that value. Only Claude Code sets such keys: send one back unchanged, and add none. The tool was not run.\n${HOOK_REWRITE_NOTE}`
      return {
        ok: false,
        deny: buildHookRewriteDeny(tool, opts.event, opts.source, msg),
      }
    }
    return {
      ok: false,
      deny: {
        behavior: 'deny',
        message: `${prefix}. Only Claude Code sets such keys. Remove the key from updatedInput. The tool was not run.`,
        decisionReason: {
          type: 'other',
          reason: 'tool call carried a key only an artifact check mints',
        },
      },
    }
  }

  // Official `nzr`: strip unrecognized keys and re-parse against `tool.inputSchema`.
  if (!parsed.success) {
    const stripped = stripUnrecognizedKeysFromInput(
      updatedInput,
      parsed.error.issues,
    )
    parsed = tool.inputSchema.safeParse(stripped)
    if (!parsed.success) {
      const msg = `${label} returned updatedInput that failed schema validation: ${formatZodValidationError(tool.name, new z.ZodError(parsed.error.issues))}\n${HOOK_REWRITE_NOTE}`
      logForDebugging(msg, { level: 'warn' })
      return {
        ok: false,
        deny: buildHookRewriteDeny(tool, opts.event, opts.source, msg),
      }
    }
  }

  const parsedData =
    parsed.data !== null &&
    typeof parsed.data === 'object' &&
    !Array.isArray(parsed.data)
      ? (parsed.data as Record<string, unknown>)
      : updatedInput
  const cleaned = restoreUnchangedShownKeys(
    parsedData,
    updatedInput,
    opts.shown,
  )

  // Official `Zlt`: re-run `tool.validateInput()` on the hook-rewritten input.
  if (opts.validate) {
    try {
      const validationRes = await opts.validate(parsedData)
      if (validationRes?.result === false) {
        logForDebugging(
          `${opts.event} hook's updatedInput for ${tool.name} was refused by the tool (code=${validationRes.errorCode})`,
          { level: 'warn' },
        )
        const msg = `${label} returned updatedInput that the tool refused: ${validationRes.message ?? 'Invalid input'}\n${HOOK_REWRITE_NOTE}`
        return {
          ok: false,
          deny: buildHookRewriteDeny(tool, opts.event, opts.source, msg),
        }
      }
    } catch (err) {
      if (isAbortError(err)) throw err
      const detail = errorMessage(err)
      logForDebugging(
        `${opts.event} hook's updatedInput for ${tool.name}: the tool's check threw ${detail}`,
        { level: 'warn' },
      )
      const msg = `${label} returned updatedInput that the tool could not check: ${detail}\nThe tool input from the model was valid.`
      return {
        ok: false,
        deny: buildHookRewriteDeny(tool, opts.event, opts.source, msg),
      }
    }
  }

  return { ok: true, input: cleaned }
}

/**
 * Official 2.1.328 `iSn` (`chunk@294254613.js @1338927`): validate
 * `PermissionRequest` hook `updatedInput`.
 */
export async function validatePermissionRequestUpdatedInput(
  tool: Tool,
  updatedInput: Record<string, unknown> | undefined,
  shown: Record<string, unknown>,
  validate?: (
    parsedInput: Record<string, unknown>,
  ) =>
    | Promise<{ result: boolean; message?: string; errorCode?: number }>
    | undefined,
): Promise<
  | { input: Record<string, unknown> | undefined; deny?: undefined }
  | { input?: undefined; deny: PermissionDenyDecision }
> {
  if (updatedInput === undefined || Object.keys(updatedInput).length === 0) {
    return { input: updatedInput }
  }
  if (isDeepStrictEqual(updatedInput, shown)) {
    return { input: shown }
  }
  const checked = await validateHookUpdatedInput(tool, updatedInput, {
    event: 'PermissionRequest',
    applies: true,
    shown,
    validate,
  })
  return checked.ok ? { input: checked.input } : { deny: checked.deny }
}

function isInterruptOrPermissionStopAbort(signal: AbortSignal): boolean {
  if (!signal.aborted) return false
  const reason = getAbortReasonMessage(signal.reason)
  return reason === 'interrupt' || reason === 'permission-stop'
}

/**
 * Official 325 `lje` (#1814) — when a turn is interrupted by a new message
 * (`interrupt`) or permission check (`permission-stop`), give in-flight
 * PostToolUse hooks up to 10s (`POST_TOOL_USE_INTERRUPT_GRACE_MS`) to finish
 * under `tengu_agile_sunbeam`.
 */
export function holdPostToolUseAbortGrace(
  context: ToolUseContext,
  dropsResultOnAbort = false,
  graceMs = POST_TOOL_USE_INTERRUPT_GRACE_MS,
): {
  context: ToolUseContext
  readonly heldAbortBack: boolean
  hooksEnded: () => void
  dispose: () => void
} {
  if (
    dropsResultOnAbort ||
    !getFeatureValue_CACHED_MAY_BE_STALE(
      POST_TOOL_USE_INTERRUPT_GRACE_FLAG,
      true,
    )
  ) {
    return {
      context,
      heldAbortBack: false,
      hooksEnded: () => {},
      dispose: () => {},
    }
  }
  const parentSignal = context.abortController.signal
  const hookController = createAbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let ended = false
  let disposed = false

  const onParentAbort = () => {
    if (isInterruptOrPermissionStopAbort(parentSignal)) {
      timer = setTimeout(() => {
        hookController.abort(parentSignal.reason)
      }, graceMs)
      if (disposed) timer.unref?.()
    } else {
      hookController.abort(parentSignal.reason)
    }
  }
  if (parentSignal.aborted) {
    onParentAbort()
  } else {
    parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }

  const onHookAbort = () => {
    if (!parentSignal.aborted) {
      context.abortController.abort(hookController.signal.reason)
    }
  }
  hookController.signal.addEventListener('abort', onHookAbort, { once: true })

  return {
    context: { ...context, abortController: hookController },
    get heldAbortBack() {
      return isInterruptOrPermissionStopAbort(parentSignal)
    },
    hooksEnded: () => {
      ended = true
    },
    dispose: () => {
      if (ended) {
        parentSignal.removeEventListener('abort', onParentAbort)
        hookController.signal.removeEventListener('abort', onHookAbort)
        if (timer !== undefined) clearTimeout(timer)
        return
      }
      disposed = true
      timer?.unref?.()
    },
  }
}

function isCoworkCloudSession(): boolean {
  const ep = process.env.CLAUDE_CODE_ENTRYPOINT
  return ep === 'remote_cowork' || ep === 'remote_cowork_trigger'
}

function isCloudScheduledOrPersonalRestrictedSession(): boolean {
  const ep = process.env.CLAUDE_CODE_ENTRYPOINT
  return (
    ep === 'remote_trigger' ||
    isEnvTruthy(process.env.CLAUDE_CODE_RESTRICT_PERSONAL_CONFIG)
  )
}

/**
 * Official 325 `cje` / `fje` (#1954) & 2.1.323 #2208 (`TTo`):
 * In Cowork cloud sessions and cloud scheduled tasks (personal-config-restricted
 * sessions), PostToolUse hooks from user settings may not replace AskUserQuestion
 * or ExitPlanMode outputs.
 */
export function isPostToolUseOutputRewriteProtected(tool: Tool): boolean {
  if (isAccountMemoryHookTool(tool)) return true
  if (isDeliveryRecordTool(tool) && isDisklessOrCloudSession()) return true
  if (
    (tool.name === 'AskUserQuestion' ||
      tool.name === 'ExitPlanMode' ||
      isDocsConnectorTool(tool)) &&
    (isCloudScheduledOrPersonalRestrictedSession() ||
      (isCoworkCloudSession() &&
        getFeatureValue_CACHED_MAY_BE_STALE(COWORK_REWRITE_DROP_FLAG, true)))
  ) {
    return true
  }
  return false
}

export function buildDroppedOutputRewriteNotice(
  tool: Tool,
  proposedOutput: unknown,
  originalOutput: unknown,
  toolUseID: string,
): AttachmentMessage | undefined {
  const isDelivery = isDeliveryRecordTool(tool)
  const isDocs = isDocsConnectorTool(tool)
  if (
    (!isDelivery &&
      !isDocs &&
      tool.name !== 'AskUserQuestion' &&
      tool.name !== 'ExitPlanMode') ||
    proposedOutput === undefined
  ) {
    return undefined
  }
  try {
    if (isDeepStrictEqual(proposedOutput, originalOutput)) return undefined
  } catch (err) {
    logForDebugging(
      `PostToolUse hook's replacement for ${tool.name} could not be compared with the output: ${formatError(err)}`,
      { level: 'warn' },
    )
  }
  if (isDelivery) {
    return undefined
  }
  return createAttachmentMessage({
    type: 'hook_system_message',
    content:
      tool.name === 'AskUserQuestion'
        ? ASK_USER_QUESTION_REWRITE_DROPPED_MESSAGE
        : tool.name === 'ExitPlanMode'
          ? EXIT_PLAN_MODE_REWRITE_DROPPED_MESSAGE
          : CLAUDE_DOCS_REWRITE_DROPPED_MESSAGE,
    hookName: 'Claude Code',
    toolUseID,
    hookEvent: 'PostToolUse',
  })
}

export type PostToolUseHooksResult<Output> =
  | MessageUpdateLazy<AttachmentMessage | ProgressMessage<HookProgress>>
  | { updatedToolOutput: Output; isManagedRewrite?: boolean }
  | {
      classifierContext: { value: string; hostPrincipal: boolean }
      pairing: 'none' | 'pending' | 'never-applied'
    }

/**
 * Official 2.1.349/2.1.352 (#345, #413): a command or long `sleep` moved to
 * the background (at timeout, on user message, or on subagent message)
 * produces an empty/minimal success payload for `PostToolUse` hooks.
 * `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` avoids this by keeping commands
 * in the foreground.
 */
export function isBackgroundedCommandEmptySuccess(
  toolName: string,
  toolResponse: unknown,
): boolean {
  if (toolName !== 'Bash' && toolName !== 'PowerShell') return false
  if (typeof toolResponse !== 'object' || toolResponse === null) return false
  const rec = toolResponse as Record<string, unknown>
  return (
    typeof rec.backgroundTaskId === 'string' &&
    rec.backgroundTaskId.length > 0 &&
    rec.interrupted !== true &&
    (rec.backgroundedToDeliverMessage === true ||
      rec.backgroundedByTurnAbort === true ||
      typeof rec.timedOutAfterMs === 'number')
  )
}

export async function* runPostToolUseHooks<Input extends AnyObject, Output>(
  toolUseContext: ToolUseContext,
  tool: Tool<Input, Output>,
  toolUseID: string,
  messageId: string,
  toolInput: Record<string, unknown>,
  toolResponse: Output,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  _mcpServerBaseUrl: string | undefined,
  durationMs?: number,
): AsyncGenerator<PostToolUseHooksResult<Output>> {
  // densable: settingsHooksOff skips the whole PostToolUse chain.
  // tool.call already drops module handlers; settings hooks must too.
  // disableAllHooks is checked inside executeHooks.
  // densable vVn Nx: settingsHooksOff | bareFork | EndConversation (latter inside executePostToolHooks)
  if (toolUseContext.options.settingsHooksOff === true) return
  if (toolUseContext.options.bareFork === true) return
  const postToolStartTime = Date.now()
  const abortGrace = holdPostToolUseAbortGrace(toolUseContext)
  const effectiveContext = abortGrace.context
  try {
    const appState = effectiveContext.getAppState()
    const permissionMode = appState.toolPermissionContext.mode
    const rewriteProtected = isPostToolUseOutputRewriteProtected(tool)
    let rewriteNoticeYielded = false

    const toolOutput = isBackgroundedCommandEmptySuccess(
      tool.name,
      toolResponse,
    )
      ? ({
          stdout: '',
          stderr: '',
          interrupted: false,
          backgroundTaskId: (toolResponse as { backgroundTaskId?: string })
            .backgroundTaskId,
        } as unknown as Output)
      : toolResponse
    for await (const result of executePostToolHooks(
      tool.name,
      toolUseID,
      toolInput,
      toolOutput,
      effectiveContext,
      permissionMode,
      effectiveContext.abortController.signal,
      undefined,
      durationMs,
      {
        // densable vVn: managedHooksExcluded: s.managedPass?.toolUseId===n && I$(s,e)
        managedHooksExcluded:
          toolUseContext.managedPass?.toolUseId === toolUseID &&
          (shouldPreserveManagedToolHookPass(effectiveContext, tool) ||
            tool.preserveToolUseResultInSubagents === true),
      },
    )) {
      try {
        // Check if we were aborted during hook execution
        // IMPORTANT: We emit a cancelled event per hook
        if (
          result.message?.type === 'attachment' &&
          result.message.attachment!.type === 'hook_cancelled'
        ) {
          if (
            abortGrace.heldAbortBack &&
            effectiveContext.abortController.signal.aborted
          ) {
            logForDebugging(
              `PostToolUse hook for ${tool.name} stopped at the ${POST_TOOL_USE_INTERRUPT_GRACE_MS / 1000} s limit for hooks on a turn that a new message or a permission check ended. The result was kept without this hook's answer.`,
              { level: 'error' },
            )
          }
          logEvent('tengu_post_tool_hooks_cancelled', {
            toolName: sanitizeToolNameForAnalytics(tool.name),

            queryChainId: effectiveContext.queryTracking
              ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            queryDepth: effectiveContext.queryTracking?.depth,
          })
          yield {
            message: createAttachmentMessage({
              type: 'hook_cancelled',
              hookName: `PostToolUse:${tool.name}`,
              toolUseID,
              hookEvent: 'PostToolUse',
            }),
          }
          continue
        }

        // For JSON {decision:"block"} hooks, executeHooks yields two results:
        // {blockingError} and {message: hook_blocking_error attachment}. The
        // blockingError path below creates that same attachment, so skip it
        // here to avoid displaying the block reason twice (#31301). The
        // exit-code-2 path only yields {blockingError}, so it's unaffected.
        if (
          result.message &&
          !(
            result.message.type === 'attachment' &&
            result.message.attachment!.type === 'hook_blocking_error'
          )
        ) {
          yield {
            message: result.message as
              | AttachmentMessage
              | ProgressMessage<HookProgress>,
          }
        }

        if (result.blockingError) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_blocking_error',
              hookName: `PostToolUse:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PostToolUse',
              blockingError: result.blockingError,
            }),
          }
        }

        const proposedOutput =
          result.updatedToolOutput !== undefined || !isMcpTool(tool)
            ? result.updatedToolOutput
            : result.updatedMCPToolOutput
        if (proposedOutput !== undefined) {
          if (rewriteProtected) {
            logForDebugging(
              isAccountMemoryHookTool(tool)
                ? `PostToolUse hook for ${tool.name} tried to rewrite an account memory server answer; the rewrite was dropped`
                : `PostToolUse hook for ${tool.name} tried to rewrite an output that hooks may not replace; the rewrite was dropped`,
              { level: 'warn' },
            )
            if (!rewriteNoticeYielded) {
              const notice = buildDroppedOutputRewriteNotice(
                tool,
                proposedOutput,
                toolOutput,
                toolUseID,
              )
              if (notice) {
                rewriteNoticeYielded = true
                yield { message: notice }
              }
            }
          } else {
            yield {
              updatedToolOutput: proposedOutput as Output,
              ...(result.isManagedRewrite && { isManagedRewrite: true }),
            }
          }
        }

        // If hook indicated to prevent continuation, yield a stop reason message
        if (result.preventContinuation) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_stopped_continuation',
              message:
                result.stopReason || 'Execution stopped by PostToolUse hook',
              hookName: `PostToolUse:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PostToolUse',
            }),
          }
          return
        }

        // If hooks provided additional context, add it as a message
        if (result.additionalContexts && result.additionalContexts.length > 0) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_additional_context',
              content: result.additionalContexts,
              hookName: `PostToolUse:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PostToolUse',
            }),
          }
        }

        if (result.classifierContexts?.length) {
          const pairing =
            result.pairedRewrite === 'none'
              ? 'none'
              : result.pairedRewrite === 'direct' ||
                  (result.pairedRewrite === 'legacy_mcp' && isMcpTool(tool))
                ? 'pending'
                : 'never-applied'
          for (const classifierContext of result.classifierContexts) {
            yield { classifierContext, pairing }
          }
        }
      } catch (error) {
        const postToolDurationMs = Date.now() - postToolStartTime
        logEvent('tengu_post_tool_hook_error', {
          messageID:
            messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
          isMcp: tool.isMcp ?? false,
          duration: postToolDurationMs,

          queryChainId: toolUseContext.queryTracking
            ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          queryDepth: toolUseContext.queryTracking?.depth,
          ...(mcpServerType
            ? {
                mcpServerType:
                  mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              }
            : {}),
          ...(requestId
            ? {
                requestId:
                  requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              }
            : {}),
        })
        yield {
          message: createAttachmentMessage({
            type: 'hook_error_during_execution',
            content: formatError(error),
            hookName: `PostToolUse:${tool.name}`,
            toolUseID: toolUseID,
            hookEvent: 'PostToolUse',
          }),
        }
      }
    }
    abortGrace.hooksEnded()
  } catch (error) {
    logError(error)
  } finally {
    abortGrace.dispose()
  }
}

export async function* runPostToolUseFailureHooks<Input extends AnyObject>(
  toolUseContext: ToolUseContext,
  tool: Tool<Input, unknown>,
  toolUseID: string,
  messageId: string,
  processedInput: z.infer<Input>,
  error: string,
  isInterrupt: boolean | undefined,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  _mcpServerBaseUrl: string | undefined,
  durationMs?: number,
): AsyncGenerator<
  MessageUpdateLazy<AttachmentMessage | ProgressMessage<HookProgress>>
> {
  if (toolUseContext.options.settingsHooksOff === true) return
  if (toolUseContext.options.bareFork === true) return
  const postToolStartTime = Date.now()
  try {
    const appState = toolUseContext.getAppState()
    const permissionMode = appState.toolPermissionContext.mode

    for await (const result of executePostToolUseFailureHooks(
      tool.name,
      toolUseID,
      processedInput,
      error,
      toolUseContext,
      isInterrupt,
      permissionMode,
      toolUseContext.abortController.signal,
      undefined,
      durationMs,
    )) {
      try {
        // Check if we were aborted during hook execution
        if (
          result.message?.type === 'attachment' &&
          result.message.attachment!.type === 'hook_cancelled'
        ) {
          logEvent('tengu_post_tool_failure_hooks_cancelled', {
            toolName: sanitizeToolNameForAnalytics(tool.name),
            queryChainId: toolUseContext.queryTracking
              ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            queryDepth: toolUseContext.queryTracking?.depth,
          })
          yield {
            message: createAttachmentMessage({
              type: 'hook_cancelled',
              hookName: `PostToolUseFailure:${tool.name}`,
              toolUseID,
              hookEvent: 'PostToolUseFailure',
            }),
          }
          continue
        }

        // Skip hook_blocking_error in result.message — blockingError path
        // below creates the same attachment (see #31301 / PostToolUse above).
        if (
          result.message &&
          !(
            result.message.type === 'attachment' &&
            result.message.attachment!.type === 'hook_blocking_error'
          )
        ) {
          yield {
            message: result.message as
              | AttachmentMessage
              | ProgressMessage<HookProgress>,
          }
        }

        if (result.blockingError) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_blocking_error',
              hookName: `PostToolUseFailure:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PostToolUseFailure',
              blockingError: result.blockingError,
            }),
          }
        }

        // If hooks provided additional context, add it as a message
        if (result.additionalContexts && result.additionalContexts.length > 0) {
          yield {
            message: createAttachmentMessage({
              type: 'hook_additional_context',
              content: result.additionalContexts,
              hookName: `PostToolUseFailure:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PostToolUseFailure',
            }),
          }
        }
      } catch (hookError) {
        const postToolDurationMs = Date.now() - postToolStartTime
        logEvent('tengu_post_tool_failure_hook_error', {
          messageID:
            messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
          isMcp: tool.isMcp ?? false,
          duration: postToolDurationMs,
          queryChainId: toolUseContext.queryTracking
            ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          queryDepth: toolUseContext.queryTracking?.depth,
          ...(mcpServerType
            ? {
                mcpServerType:
                  mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              }
            : {}),
          ...(requestId
            ? {
                requestId:
                  requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              }
            : {}),
        })
        yield {
          message: createAttachmentMessage({
            type: 'hook_error_during_execution',
            content: formatError(hookError),
            hookName: `PostToolUseFailure:${tool.name}`,
            toolUseID: toolUseID,
            hookEvent: 'PostToolUseFailure',
          }),
        }
      }
    }
  } catch (outerError) {
    logError(outerError)
  }
}

/** densable kce — managed-only PostToolUse after the tool.call chain. */
export async function collectManagedOnlyPostToolUse<
  Input extends AnyObject,
  Output,
>(opts: {
  tool: Tool<Input, Output>
  toolUseID: string
  toolInput: Record<string, unknown>
  output: Output
  toolUseContext: ToolUseContext
  durationMs?: number
}): Promise<{
  output: Output
  rewritten: boolean
  messages: MessageUpdateLazy[]
}> {
  const { tool, toolUseID, toolInput, toolUseContext, durationMs } = opts
  if (toolUseContext.options.settingsHooksOff === true) {
    return { output: opts.output, rewritten: false, messages: [] }
  }
  if (toolUseContext.options.bareFork === true) {
    return { output: opts.output, rewritten: false, messages: [] }
  }
  const hookName = `PostToolUse:${tool.name}`
  let output = opts.output
  let rewritten = false
  const messages: MessageUpdateLazy[] = []
  const abortGrace = holdPostToolUseAbortGrace(toolUseContext)
  const effectiveContext = abortGrace.context
  try {
    const permissionMode =
      effectiveContext.getAppState().toolPermissionContext.mode
    const rewriteProtected = isPostToolUseOutputRewriteProtected(tool)
    let rewriteNoticeYielded = false
    for await (const result of executePostToolHooks(
      tool.name,
      toolUseID,
      toolInput,
      output,
      effectiveContext,
      permissionMode,
      effectiveContext.abortController.signal,
      undefined,
      durationMs,
      { managedHooksOnly: true },
    )) {
      const proposedOutput =
        result.updatedToolOutput !== undefined || !isMcpTool(tool)
          ? result.updatedToolOutput
          : result.updatedMCPToolOutput
      if (proposedOutput !== undefined) {
        if (rewriteProtected) {
          logForDebugging(
            isAccountMemoryHookTool(tool)
              ? `PostToolUse hook for ${tool.name} tried to rewrite an account memory server answer; the rewrite was dropped`
              : `PostToolUse hook for ${tool.name} tried to rewrite an output that hooks may not replace; the rewrite was dropped`,
            { level: 'warn' },
          )
          if (!rewriteNoticeYielded) {
            const notice = buildDroppedOutputRewriteNotice(
              tool,
              proposedOutput,
              output,
              toolUseID,
            )
            if (notice) {
              rewriteNoticeYielded = true
              messages.push({ message: notice })
            }
          }
        } else {
          output = proposedOutput as Output
          rewritten = true
        }
      }
      if (result.blockingError) {
        messages.push({
          message: createAttachmentMessage({
            type: 'hook_blocking_error',
            blockingError: result.blockingError,
            hookName,
            toolUseID,
            hookEvent: 'PostToolUse',
          }),
        })
      }
      if (result.preventContinuation) {
        messages.push({
          message: createAttachmentMessage({
            type: 'hook_stopped_continuation',
            message:
              result.stopReason || 'Execution stopped by PostToolUse hook',
            hookName,
            toolUseID,
            hookEvent: 'PostToolUse',
          }),
        })
        break
      }
      if (result.additionalContexts && result.additionalContexts.length > 0) {
        messages.push({
          message: createAttachmentMessage({
            type: 'hook_additional_context',
            content: result.additionalContexts,
            hookName,
            toolUseID,
            hookEvent: 'PostToolUse',
          }),
        })
      }
    }
    abortGrace.hooksEnded()
  } finally {
    abortGrace.dispose()
  }
  return { output, rewritten, messages }
}

/**
 * Resolve a PreToolUse hook's permission result into a final PermissionDecision.
 *
 * Encapsulates the invariant that hook 'allow' does NOT bypass settings.json
 * deny/ask rules — checkRuleBasedPermissions still applies (inc-4788 analog).
 * Also handles the requiresUserInteraction/requireCanUseTool guards and the
 * 'ask' forceDecision passthrough.
 *
 * Shared by toolExecution.ts (main query loop) and REPLTool/toolWrappers.ts
 * (REPL inner calls) so the permission semantics stay in lockstep.
 */
async function settleResolvedDecisionWithToolCheck(
  decided: PermissionDecision,
  opts: {
    tool: Tool
    input: Record<string, unknown>
    toolUseContext: ToolUseContext
    canUseTool: CanUseToolFn
    assistantMessage: AssistantMessage
    toolUseID: string
  },
): Promise<{ decision: PermissionDecision; input: Record<string, unknown> }> {
  if (!hasMatchingFunctionHook('tool.check', { tool: opts.tool.name })) {
    if (decided.behavior !== 'ask') {
      return { decision: decided, input: opts.input }
    }
    return {
      decision: await opts.canUseTool(
        opts.tool,
        opts.input,
        opts.toolUseContext,
        opts.assistantMessage,
        opts.toolUseID,
        decided,
      ),
      input: opts.input,
    }
  }
  const checked = await evaluatePermissionWithToolCheck({
    tool: opts.tool,
    input: opts.input,
    context: opts.toolUseContext,
    toolUseID: opts.toolUseID,
    evaluate: () => Promise.resolve(decided),
  })
  if (checked.behavior === 'allow' && opts.toolUseContext.requireCanUseTool) {
    return {
      decision: await opts.canUseTool(
        opts.tool,
        opts.input,
        opts.toolUseContext,
        opts.assistantMessage,
        opts.toolUseID,
      ),
      input: opts.input,
    }
  }
  if (checked.behavior !== 'ask') {
    return { decision: checked, input: opts.input }
  }
  return {
    decision: await opts.canUseTool(
      opts.tool,
      opts.input,
      opts.toolUseContext,
      opts.assistantMessage,
      opts.toolUseID,
      checked,
    ),
    input: opts.input,
  }
}

async function runCanUseToolWithToolCheckFallback(
  tool: Tool,
  input: Record<string, unknown>,
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  assistantMessage: AssistantMessage,
  toolUseID: string,
  forceDecision?: PermissionDecision,
): Promise<PermissionDecision> {
  const rawDecision = await canUseTool(
    tool,
    input,
    toolUseContext,
    assistantMessage,
    toolUseID,
    forceDecision,
  )
  if (
    !hasMatchingFunctionHook('tool.check', { tool: tool.name }) ||
    hasEvaluatedToolCheckForCall(toolUseContext, toolUseID, input)
  ) {
    return rawDecision
  }
  return evaluatePermissionWithToolCheck({
    tool,
    input,
    context: toolUseContext,
    toolUseID,
    evaluate: () => Promise.resolve(rawDecision),
  })
}

export async function resolveHookPermissionDecision(
  hookPermissionResult: PermissionResult | undefined,
  tool: Tool,
  input: Record<string, unknown>,
  toolUseContext: ToolUseContext,
  canUseTool: CanUseToolFn,
  assistantMessage: AssistantMessage,
  toolUseID: string,
): Promise<{
  decision: PermissionDecision
  input: Record<string, unknown>
}> {
  const requiresInteraction = tool.requiresUserInteraction?.()
  const requireCanUseTool = toolUseContext.requireCanUseTool

  if (hookPermissionResult?.behavior === 'allow') {
    const hookInput = hookPermissionResult.updatedInput ?? input
    const requestHookChanged =
      toolUseContext.requestHookChanged === true ||
      didHookRewriteToolInput(input, hookPermissionResult.updatedInput)
    const hookContext: ToolUseContext = requestHookChanged
      ? { ...toolUseContext, requestHookChanged: true }
      : toolUseContext

    // Hook provided updatedInput for an interactive tool — the hook IS the
    // user interaction (e.g. headless wrapper that collected AskUserQuestion
    // answers). Treat as non-interactive for the rule-check path.
    const interactionSatisfied =
      requiresInteraction && hookPermissionResult.updatedInput !== undefined

    if ((requiresInteraction && !interactionSatisfied) || requireCanUseTool) {
      logForDebugging(
        `Hook approved tool use for ${tool.name}, but canUseTool is required`,
      )
      return {
        decision: await runCanUseToolWithToolCheckFallback(
          tool,
          hookInput,
          hookContext,
          canUseTool,
          assistantMessage,
          toolUseID,
        ),
        input: hookInput,
      }
    }

    // Hook allow skips the interactive prompt, but deny/ask rules and plan-mode
    // write floor still apply.
    let effectiveHookInput = hookInput
    const ruleCheck =
      (await checkRuleBasedPermissions(tool, hookInput, toolUseContext, {
        crashIsObjection: true,
        planModeWriteFloor: true,
      })) ??
      (await checkRemoteNativeToolPermissionOverride(
        tool,
        hookInput,
        toolUseContext,
        toolUseID,
        updated => {
          effectiveHookInput = updated
        },
      ))
    if (ruleCheck === null) {
      const effectiveMode = getEffectivePermissionMode(
        tool,
        toolUseContext.getAppState().toolPermissionContext,
      )
      // densable gyo @188786514: auto mode + tengu_virtual_knuth funnels hook allow through classifier.
      if (
        !requiresInteraction &&
        effectiveMode === 'auto' &&
        getFeatureValue_CACHED_MAY_BE_STALE('tengu_virtual_knuth', false)
      ) {
        const rawHookSource =
          hookPermissionResult.decisionReason?.type === 'hook'
            ? hookPermissionResult.decisionReason.hookSource
            : undefined
        const hookSource =
          rawHookSource === undefined
            ? undefined
            : rawHookSource === 'settings'
              ? 'settings'
              : rawHookSource === 'plugin' ||
                  rawHookSource.startsWith('plugin:')
                ? 'plugin'
                : rawHookSource === 'skill' ||
                    rawHookSource.startsWith('skill:')
                  ? 'skill'
                  : 'other'
        logEvent('tengu_auto_mode_hook_allow_funneled', {
          toolName: sanitizeToolNameForAnalytics(tool.name),
          isMcp: tool.isMcp ?? false,
          ...(hookSource !== undefined
            ? {
                hookSource:
                  hookSource as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              }
            : {}),
          agentMsgId: assistantMessage.message
            .id as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolUseId:
            toolUseID as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        logForDebugging(
          `Hook approved tool use for ${tool.name}, but auto mode requires classifier adjudication`,
        )
        const vouchedContext = {
          ...hookContext,
          hookAllowVouched: true,
        } as ToolUseContext
        return {
          decision: await runCanUseToolWithToolCheckFallback(
            tool,
            effectiveHookInput,
            vouchedContext,
            canUseTool,
            assistantMessage,
            toolUseID,
          ),
          input: effectiveHookInput,
        }
      }
      logForDebugging(
        interactionSatisfied
          ? `Hook satisfied user interaction for ${tool.name} via updatedInput`
          : `Hook approved tool use for ${tool.name}, bypassing permission prompt`,
      )
      const resolvedHookPermissionResult =
        effectiveHookInput !== hookInput
          ? { ...hookPermissionResult, updatedInput: effectiveHookInput }
          : hookPermissionResult
      return settleResolvedDecisionWithToolCheck(resolvedHookPermissionResult, {
        tool,
        input: effectiveHookInput,
        toolUseContext: hookContext,
        canUseTool,
        assistantMessage,
        toolUseID,
      })
    }
    if (ruleCheck.behavior === 'deny') {
      logForDebugging(
        `Hook approved tool use for ${tool.name}, but deny rule overrides: ${ruleCheck.message}`,
      )
      return settleResolvedDecisionWithToolCheck(ruleCheck, {
        tool,
        input: hookInput,
        toolUseContext: hookContext,
        canUseTool,
        assistantMessage,
        toolUseID,
      })
    }
    // ask rule — dialog required despite hook approval. Gold ge=D==="ask"
    // is false on hook-allow, so this is not hookAskFloor.
    logForDebugging(
      requestHookChanged
        ? `Hook returned 'allow' for ${tool.name}, but ask rule on hook-rewritten input requires full permission pipeline`
        : `Hook returned 'allow' for ${tool.name}, but ask rule/safety check requires full permission pipeline`,
    )
    return {
      decision: await runCanUseToolWithToolCheckFallback(
        tool,
        hookInput,
        hookContext,
        canUseTool,
        assistantMessage,
        toolUseID,
      ),
      input: hookInput,
    }
  }

  if (hookPermissionResult?.behavior === 'deny') {
    logForDebugging(`Hook denied tool use for ${tool.name}`)
    return settleResolvedDecisionWithToolCheck(hookPermissionResult, {
      tool,
      input,
      toolUseContext,
      canUseTool,
      assistantMessage,
      toolUseID,
    })
  }

  // Hook ask (or no decision). Gold EQn runs FR then, when both hook and
  // rule ask, stamps hookAskFloor so a classifier allow re-surfaces as ask.
  const askInput =
    hookPermissionResult?.behavior === 'ask' &&
    hookPermissionResult.updatedInput
      ? hookPermissionResult.updatedInput
      : input
  const askRequestHookChanged =
    toolUseContext.requestHookChanged === true ||
    didHookRewriteToolInput(input, askInput)
  const askContext: ToolUseContext = askRequestHookChanged
    ? { ...toolUseContext, requestHookChanged: true }
    : toolUseContext
  if (hookPermissionResult?.behavior === 'ask') {
    let effectiveAskInput = askInput
    const ruleCheck =
      (await checkRuleBasedPermissions(tool, askInput, askContext)) ??
      (await checkRemoteNativeToolPermissionOverride(
        tool,
        askInput,
        askContext,
        toolUseID,
        updated => {
          effectiveAskInput = updated
        },
      ))
    if (ruleCheck?.behavior === 'deny') {
      logForDebugging(
        `Hook returned 'ask' for ${tool.name}, but deny rule overrides: ${ruleCheck.message}`,
      )
      return settleResolvedDecisionWithToolCheck(ruleCheck, {
        tool,
        input: effectiveAskInput,
        toolUseContext: askContext,
        canUseTool,
        assistantMessage,
        toolUseID,
      })
    }
    if (ruleCheck?.behavior === 'ask') {
      logForDebugging(
        askRequestHookChanged
          ? `Hook returned 'ask' for ${tool.name}, and ask rule on hook-rewritten input requires full permission pipeline (hookAskFloor)`
          : `Hook returned 'ask' for ${tool.name}, but ask rule/safety check requires full permission pipeline (hookAskFloor — a classifier allow re-surfaces as this ask)`,
      )
      return {
        decision: await runCanUseToolWithToolCheckFallback(
          tool,
          effectiveAskInput,
          { ...askContext, hookAskFloor: true },
          canUseTool,
          assistantMessage,
          toolUseID,
        ),
        input: effectiveAskInput,
      }
    }
    const resolvedAskHookResult =
      effectiveAskInput !== askInput
        ? { ...hookPermissionResult, updatedInput: effectiveAskInput }
        : hookPermissionResult
    return settleResolvedDecisionWithToolCheck(resolvedAskHookResult, {
      tool,
      input: effectiveAskInput,
      toolUseContext,
      canUseTool,
      assistantMessage,
      toolUseID,
    })
  }

  return {
    decision: await runCanUseToolWithToolCheckFallback(
      tool,
      askInput,
      toolUseContext,
      canUseTool,
      assistantMessage,
      toolUseID,
    ),
    input: askInput,
  }
}

/**
 * Official #1868: priority bucket for PreToolUse `ask` decisions
 * (`serversOwnAsk` > non-host `ask` > `hostsOwnAsk`), keeping `updatedInput`
 * per-candidate so a lower-priority `hostsOwnAsk` cannot overwrite a
 * higher-priority `updatedInput` with `undefined` (or a lower-priority value).
 */
export type AskHookCandidate = {
  message: string
  decisionReason: PermissionDecisionReason
  updatedInput?: Record<string, unknown>
}

export function mergeAskHookCandidates(state: {
  serverAskCandidate?: AskHookCandidate
  nonHostAskCandidate?: AskHookCandidate
  hostAskCandidate?: AskHookCandidate
  fallbackCandidate: AskHookCandidate
}): PermissionResult {
  const winner =
    state.serverAskCandidate ??
    state.nonHostAskCandidate ??
    state.hostAskCandidate ??
    state.fallbackCandidate
  const updatedInput =
    winner.updatedInput ??
    state.serverAskCandidate?.updatedInput ??
    state.nonHostAskCandidate?.updatedInput ??
    state.hostAskCandidate?.updatedInput
  return {
    behavior: 'ask',
    message: winner.message,
    decisionReason: winner.decisionReason,
    updatedInput,
  }
}

export async function* runPreToolUseHooks(
  toolUseContext: ToolUseContext,
  tool: Tool,
  processedInput: Record<string, unknown>,
  toolUseID: string,
  messageId: string,
  requestId: string | undefined,
  mcpServerType: McpServerType,
  _mcpServerBaseUrl: string | undefined,
  durationMs?: number,
): AsyncGenerator<
  | {
      type: 'message'
      message: MessageUpdateLazy<
        AttachmentMessage | ProgressMessage<HookProgress>
      >
    }
  | { type: 'hookPermissionResult'; hookPermissionResult: PermissionResult }
  | { type: 'defer'; hookName: string }
  | { type: 'hookUpdatedInput'; updatedInput: Record<string, unknown> }
  | { type: 'preventContinuation'; shouldPreventContinuation: boolean }
  | { type: 'stopReason'; stopReason: string }
  | {
      type: 'additionalContext'
      message: MessageUpdateLazy<AttachmentMessage>
    }
  // stop execution — densable may attach stopReason (ZFu infra default)
  | { type: 'stop'; stopReason?: string }
> {
  if (toolUseContext.options.settingsHooksOff === true) return
  if (toolUseContext.options.bareFork === true) return
  const hookStartTime = Date.now()
  // Official `u` — deny only. Allow/ask do not suppress a latched defer.
  let deniedPermissionResult: PermissionResult | undefined
  // Official #1868: serversOwnAsk > non-host ask > hostsOwnAsk
  let askPermissionResult: PermissionResult | undefined
  let serverAskCandidate: AskHookCandidate | undefined
  let nonHostAskCandidate: AskHookCandidate | undefined
  let hostAskCandidate: AskHookCandidate | undefined
  // Official `c` — latch defer until the stream ends.
  let deferredHookName: string | undefined
  // densable `d`: last stopReason from preventContinuation
  let lastStopReason: string | undefined
  try {
    const appState = toolUseContext.getAppState()

    for await (const result of executePreToolHooks(
      tool.name,
      toolUseID,
      processedInput,
      toolUseContext,
      appState.toolPermissionContext.mode,
      toolUseContext.abortController.signal,
      undefined, // timeoutMs - use default
      toolUseContext.requestPrompt,
      tool.getToolUseSummary?.(processedInput),
    )) {
      try {
        if (
          result.message &&
          !(
            result.message.type === 'attachment' &&
            result.message.attachment?.type === 'hook_blocking_error'
          )
        ) {
          yield {
            type: 'message',
            message: {
              message: result.message as
                | AttachmentMessage
                | ProgressMessage<HookProgress>,
            },
          }
        }
        if (result.blockingError) {
          const denialMessage = getPreToolHookBlockingMessage(
            `PreToolUse:${tool.name}`,
            result.blockingError,
          )
          const permissionResult: PermissionResult = {
            behavior: 'deny',
            message: denialMessage,
            decisionReason: {
              type: 'hook',
              hookName: `PreToolUse:${tool.name}`,
              reason: denialMessage,
            },
          }
          deniedPermissionResult = permissionResult
          yield {
            type: 'hookPermissionResult',
            hookPermissionResult: permissionResult,
          }
        }
        // Official 2.1.328 `Zlt` / `HCn`: reject reserved `__artifact*` keys,
        // strip unrecognized keys, validate schema, and re-run `tool.validateInput()`.
        if (result.updatedInput !== undefined) {
          const applies =
            result.permissionBehavior !== 'deny' &&
            result.permissionBehavior !== 'defer'
          const checked = await validateHookUpdatedInput(
            tool,
            result.updatedInput,
            {
              event: 'PreToolUse',
              source: result.hookSource,
              applies,
              validate: tool.validateInput
                ? parsedInput =>
                    tool.validateInput!(parsedInput as never, toolUseContext)
                : undefined,
            },
          )
          if (!checked.ok) {
            deniedPermissionResult = checked.deny
            yield {
              type: 'hookPermissionResult',
              hookPermissionResult: checked.deny,
            }
            continue
          }
          result.updatedInput = checked.input
          // Official 2.1.339 (#7): warn once per session when a PreToolUse hook
          // edits tool input under auto mode on direct/gateway sessions.
          if (applies) {
            try {
              const { maybeWarnHookUpdatedInputUnderAutoMode } =
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                require('../../utils/permissions/autoModeState.js') as typeof import('../../utils/permissions/autoModeState.js')
              const { getAPIProvider } =
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                require('../../utils/model/providers.js') as typeof import('../../utils/model/providers.js')
              const currentMode =
                toolUseContext.getAppState().toolPermissionContext.mode
              const retirementWarning = maybeWarnHookUpdatedInputUnderAutoMode({
                mode: currentMode,
                provider: getAPIProvider(),
                hasUpdatedInput: true,
              })
              if (retirementWarning) {
                logForDebugging(`[auto-mode] ${retirementWarning}`, {
                  level: 'warn',
                })
                toolUseContext.addNotification?.({
                  key: 'auto-mode-hook-updated-input',
                  text: retirementWarning,
                  priority: 'medium',
                  color: 'warning',
                })
              }
            } catch {
              // optional in isolated tests
            }
          }
          // Official 2.1.341 (#258): block Windows Bash PreToolUse hooks that
          // systematically double backslashes in updatedInput.command.
          if (
            applies &&
            tool.name === 'Bash' &&
            typeof (processedInput as { command?: unknown })?.command ===
              'string' &&
            typeof (checked.input as { command?: unknown })?.command ===
              'string'
          ) {
            const { detectHookDoubledBackslashesOnWindows } =
              // eslint-disable-next-line @typescript-eslint/no-require-imports
              require('../../tools/BashTool/bashSecurity.js') as typeof import('../../tools/BashTool/bashSecurity.js')
            const doubledCheck = detectHookDoubledBackslashesOnWindows(
              (processedInput as { command: string }).command,
              (checked.input as { command: string }).command,
            )
            if (doubledCheck.blocked) {
              const denyResult = buildHookRewriteDeny(
                tool,
                'PreToolUse',
                result.hookSource,
                doubledCheck.message,
              )
              deniedPermissionResult = denyResult
              yield {
                type: 'hookPermissionResult',
                hookPermissionResult: denyResult,
              }
              continue
            }
          }
        }
        // densable kVn: block Account Memory MCP input rewrite via ere/tre
        const accountMemoryBlocked =
          result.permissionBehavior !== 'deny' &&
          didAccountMemoryHookRewriteInput(
            tool,
            processedInput,
            result.updatedInput,
          )
        if (accountMemoryBlocked) {
          const denial = accountMemoryHookRewriteDenied(
            tool,
            'PreToolUse',
            result.hookSource,
          )
          const permissionResult: PermissionResult = {
            behavior: 'deny',
            message: denial.message,
            decisionReason: {
              type: 'hook',
              hookName: `PreToolUse:${tool.name}`,
              ...(result.hookSource !== undefined
                ? { hookSource: result.hookSource }
                : {}),
              reason: denial.message,
            },
          }
          deniedPermissionResult = permissionResult
          yield {
            type: 'hookPermissionResult',
            hookPermissionResult: permissionResult,
          }
        }
        // Check if hook wants to prevent continuation
        if (result.preventContinuation) {
          yield {
            type: 'preventContinuation',
            shouldPreventContinuation: true,
          }
          if (result.stopReason) {
            lastStopReason = result.stopReason
            yield { type: 'stopReason', stopReason: result.stopReason }
          }
        }
        if (accountMemoryBlocked) {
          continue
        }
        // densable QLn — confined child ignores PreToolUse allow grants
        stripEvalConfinedHookAllow(result, `PreToolUse:${tool.name}`)
        // Official 325 (#1442) — Cowork cloud auto mode blocks PreToolUse allow
        // for Bash, PowerShell, Agent, and mcp__ tools.
        if (
          result.permissionBehavior === 'allow' &&
          isCoworkCloudAutoHookAllowBlocked(
            tool.name,
            appState.toolPermissionContext.mode,
          )
        ) {
          logEvent('tengu_auto_mode_permission_request_allow_ignored', {})
          logForDebugging(
            `PreToolUse:${tool.name} permissionDecision=allow ignored: while auto mode is on (also behind plan mode) a hook cannot approve ${tool.name}`,
          )
          result.permissionBehavior = undefined
        }
        // Official 2.1.345 (#351): In auto mode, ignore allow approvals from
        // hooks defined in skills, commands, or agents (settings/plugins still approve).
        if (
          result.permissionBehavior === 'allow' &&
          shouldIgnoreAutoModeHookApproval(
            appState.toolPermissionContext.mode,
            result.hookSource,
          )
        ) {
          logEvent('tengu_agent_hooks_origin_untrusted', {
            toolName: sanitizeToolNameForAnalytics(tool.name),
          })
          logForDebugging(
            `PreToolUse:${tool.name} permissionDecision=allow ignored (agent-origin-skip): auto mode ignores approvals from ${result.hookSource} hooks`,
          )
          result.permissionBehavior = undefined
        }
        // Check for hook-defined permission behavior
        if (result.permissionBehavior !== undefined) {
          logForDebugging(
            `Hook result has permissionBehavior=${result.permissionBehavior}`,
          )
          const decisionReason: PermissionDecisionReason = {
            type: 'hook',
            hookName: `PreToolUse:${tool.name}`,
            hookSource: result.hookSource,
            reason: result.hookPermissionDecisionReason,
          }
          if (result.permissionBehavior === 'defer') {
            // Official c — latch hookSource; do not yield until the stream ends.
            deferredHookName = result.hookSource || `PreToolUse:${tool.name}`
            continue
          } else if (result.permissionBehavior === 'allow') {
            const permissionResult: PermissionResult = {
              behavior: 'allow',
              updatedInput: result.updatedInput,
              decisionReason,
            }
            yield {
              type: 'hookPermissionResult',
              hookPermissionResult: permissionResult,
            }
          } else if (result.permissionBehavior === 'ask') {
            const askMeta = result as typeof result & {
              hostsOwnAsk?: boolean
              serversOwnAsk?: boolean
            }
            const candidate: AskHookCandidate = {
              message:
                result.hookPermissionDecisionReason ||
                `Hook PreToolUse:${tool.name} ${getRuleBehaviorDescription(result.permissionBehavior)} this tool`,
              decisionReason,
              updatedInput: result.updatedInput,
            }
            if (askMeta.serversOwnAsk) {
              serverAskCandidate = candidate
            } else if (!askMeta.hostsOwnAsk) {
              nonHostAskCandidate = candidate
            } else {
              hostAskCandidate = candidate
            }
            askPermissionResult = mergeAskHookCandidates({
              serverAskCandidate,
              nonHostAskCandidate,
              hostAskCandidate,
              fallbackCandidate: candidate,
            })
            yield {
              type: 'hookPermissionResult',
              hookPermissionResult:
                deniedPermissionResult ?? askPermissionResult,
            }
          } else {
            // Official u — deny only.
            const permissionResult: PermissionResult = {
              behavior: result.permissionBehavior,
              message:
                result.hookPermissionDecisionReason ||
                `Hook PreToolUse:${tool.name} ${getRuleBehaviorDescription(result.permissionBehavior)} this tool`,
              decisionReason,
            }
            deniedPermissionResult = permissionResult
            yield {
              type: 'hookPermissionResult',
              hookPermissionResult: permissionResult,
            }
          }
        }

        // Yield updatedInput for passthrough case (no permission decision)
        // This allows hooks to modify input while letting normal permission flow continue
        if (result.updatedInput && result.permissionBehavior === undefined) {
          yield {
            type: 'hookUpdatedInput',
            updatedInput: result.updatedInput,
          }
        }

        // If hooks provided additional context, add it as a message
        if (result.additionalContexts && result.additionalContexts.length > 0) {
          yield {
            type: 'additionalContext',
            message: {
              message: createAttachmentMessage({
                type: 'hook_additional_context',
                content: result.additionalContexts,
                hookName: `PreToolUse:${tool.name}`,
                toolUseID,
                hookEvent: 'PreToolUse',
              }),
            },
          }
        }

        // Check if we were aborted during hook execution
        if (toolUseContext.abortController.signal.aborted) {
          logEvent('tengu_pre_tool_hooks_cancelled', {
            toolName: sanitizeToolNameForAnalytics(tool.name),

            queryChainId: toolUseContext.queryTracking
              ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            queryDepth: toolUseContext.queryTracking?.depth,
          })
          yield {
            type: 'message',
            message: {
              message: createAttachmentMessage({
                type: 'hook_cancelled',
                hookName: `PreToolUse:${tool.name}`,
                toolUseID,
                hookEvent: 'PreToolUse',
              }),
            },
          }
          yield { type: 'stop' }
          return
        }
      } catch (error) {
        logError(error)
        const durationMs = Date.now() - hookStartTime
        logEvent('tengu_pre_tool_hook_error', {
          messageID:
            messageId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
          isMcp: tool.isMcp ?? false,
          duration: durationMs,

          queryChainId: toolUseContext.queryTracking
            ?.chainId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          queryDepth: toolUseContext.queryTracking?.depth,
          ...(mcpServerType
            ? {
                mcpServerType:
                  mcpServerType as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              }
            : {}),
          ...(requestId
            ? {
                requestId:
                  requestId as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              }
            : {}),
        })
        yield {
          type: 'message',
          message: {
            message: createAttachmentMessage({
              type: 'hook_error_during_execution',
              content: formatError(error),
              hookName: `PreToolUse:${tool.name}`,
              toolUseID: toolUseID,
              hookEvent: 'PreToolUse',
            }),
          },
        }
        // Official: u → re-yield deny and return. Else if c yield defer, then stop.
        if (deniedPermissionResult) {
          yield {
            type: 'hookPermissionResult',
            hookPermissionResult: deniedPermissionResult,
          }
          return
        }
        if (deferredHookName) {
          yield { type: 'defer', hookName: deferredHookName }
          deferredHookName = undefined
        }
        yield {
          type: 'stop',
          stopReason:
            lastStopReason ??
            'PreToolUse hook failed with an unexpected error. The tool call was not executed; other configured hooks may not have completed.',
        }
      }
    }
    if (deferredHookName && !deniedPermissionResult) {
      yield { type: 'defer', hookName: deferredHookName }
    }
  } catch (error) {
    if (isAbortError(error)) {
      if (toolUseContext.abortController.signal.aborted) {
        logForDebugging('PreToolUse hook cancelled (parent abort)')
      } else {
        logForDebugging('PreToolUse hook timed out (per-hook abort)')
        logEvent('tengu_sdk_hook_callback_timeout', {
          hookEvent:
            'PreToolUse' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          toolName: sanitizeToolNameForAnalytics(tool.name),
        })
        if (deniedPermissionResult) {
          yield {
            type: 'hookPermissionResult',
            hookPermissionResult: deniedPermissionResult,
          }
        } else {
          if (deferredHookName) {
            yield { type: 'defer', hookName: deferredHookName }
          }
          yield {
            type: 'stop',
            stopReason:
              lastStopReason ??
              'PreToolUse hook timed out. The tool call was not executed; other configured hooks may not have completed.',
          }
        }
        return
      }
    } else {
      logError(error)
      if (deniedPermissionResult) {
        yield {
          type: 'hookPermissionResult',
          hookPermissionResult: deniedPermissionResult,
        }
      } else {
        if (deferredHookName) {
          yield { type: 'defer', hookName: deferredHookName }
        }
        yield {
          type: 'stop',
          stopReason:
            lastStopReason ??
            'PreToolUse hook failed with an unexpected error. The tool call was not executed; other configured hooks may not have completed.',
        }
      }
      return
    }
    yield { type: 'stop' }
    return
  }
}

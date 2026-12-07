/**
 * In-VM inner tool dispatch bridge for Code Mode scripts.
 *
 * Routes every nested tool call inside a Code Mode script through:
 * - live effective tool pool enforcement & path normalization (`~` + worktree cwd)
 * - schema validation (`safeParseWithCircularTransformGuard`) & `validateInput`
 * - prefixed shell `dangerousRemoval` circuit-breaker check
 * - managed PreToolUse pre-pass + `runPreToolUseHooks` (`updatedInput`, `continue: false`)
 * - deferred auto-mode script classification (`awaitVerdict`) & stop chain
 * - permission pipeline (`resolveHookPermissionDecision`, `sandbox_auto_allow_suspended`)
 * - remote native tool TOCTOU guard (`permissionCheckedFor` / `runnerCheckedHere`)
 * - `PostToolUse` / `PostToolUseFailure` hooks, `EnterWorktree` cwd sync,
 *   expired MCP auth sync, approval feedback, Skill body & media extraction.
 */
import { open as openFile } from 'node:fs/promises'
import type { REPLMediaBlock } from 'src/tools/REPLTool/REPLTool.js'
import { setCwdState } from '../../../bootstrap/state.js'
import type { HostPermissionLayer } from '../../../engine/hostPermissionLayers.js'
import type { CanUseToolFn } from '../../../hooks/useCanUseTool.js'
import {
  consumeRemoteNativeToolLocallyChecked,
  getRemoteNativeToolCheck,
  getRemoteNativeToolRunner,
  type Tool,
  type ToolResult,
  type ToolUseContext,
} from '../../../Tool.js'
import type {
  AssistantMessage,
  AttachmentMessage,
} from '../../../types/message.js'
import { createAttachmentMessage } from '../../../utils/attachments.js'
import { getCwd } from '../../../utils/cwd.js'
import type {
  ManagedPreToolPassResult,
  ToolCallManagedPass,
} from '../../../utils/hooks/toolCallManagedPass.js'
import type { PermissionResult } from '../../../utils/permissions/PermissionResult.js'
import { safeParseWithCircularTransformGuard } from '../replDosGuards.js'
import type { CodeModeAutoVerdictTracker } from './autoVerdict.js'
import { checkPrefixedCodeModeShellCommand } from './shellTemplate.js'
import {
  extractApprovalUserFeedback,
  extractEnteredWorktreePath,
  extractMediaBlocksFromToolData,
  normalizeCodeModeToolInput,
  resolveCodeModeEffectiveTools,
  syncExpiredMcpAuthInCodeMode,
} from './toolHelpers.js'
import type { CodeModeToolInvoker } from './types.js'

const CODE_MODE_HOOK_HALT_REFUSAL =
  "This tool call did not run. A hook returned continue: false for another tool call from the same piece of code, so every further tool call from it is refused. The hook's reason is sent with that code's result."

/**
 * Official 2.1.334 (#471): error marker for inner tool calls that were refused
 * or cancelled (e.g. Esc at permission prompt) BEFORE execution started, so
 * callers do not count or display them as executed calls.
 */
export class CodeModePreExecutionRefusalError extends Error {
  readonly preExecution = true
  readonly declined: boolean
  readonly toolName: string
  constructor(toolName: string, message: string, declined = false) {
    super(message)
    this.name = 'CodeModePreExecutionRefusalError'
    this.toolName = toolName
    this.declined = declined
  }
}

/**
 * Official 2.1.333 (#282, `vo` / `Io` / `pn` / `fn` / `mn` / `Nt` in
 * chunk-gy6zqtc7.js + `Yr`/`Rn` in chunk-5ej2kk40.js):
 * Drop large MCP tool results, large `Read` file contents (`largeRead` +
 * `stripForStorage`), and shell read-back copies (`resultBeforeReadBack`)
 * from retained progress records once a call finishes so Code Mode does not
 * retain megabytes in RAM.
 */
export const DEFAULT_REPL_LARGE_MCP_RESULT_CAP_CHARS = 100_000
export const DEFAULT_REPL_LARGE_READ_MAX_SIZE_BYTES = 256 * 1024
const SHELL_READ_BACK_MAX_BYTES = 1024 * 1024

export function formatReplDroppedLargeResultPlaceholder(
  capChars: number,
): string {
  return `[Result not kept here: it is over the ${capChars.toLocaleString('en-US')} characters kept for one call.]`
}

function measureReadResultBytes(result: unknown): number {
  if (typeof result !== 'object' || result === null || !('file' in result)) {
    return 0
  }
  const file = (result as { file?: unknown }).file
  if (typeof file !== 'object' || file === null) return 0
  if (
    'content' in file &&
    typeof (file as { content?: unknown }).content === 'string'
  ) {
    return Buffer.byteLength((file as { content: string }).content, 'utf8')
  }
  if ('cells' in file && Array.isArray((file as { cells?: unknown }).cells)) {
    return Buffer.byteLength(
      JSON.stringify((file as { cells: unknown[] }).cells),
    )
  }
  return 0
}

function stripReadResultForStorage(result: unknown): unknown {
  if (typeof result !== 'object' || result === null) return result
  const rec = result as Record<string, unknown>
  if (typeof rec.file !== 'object' || rec.file === null) return result
  const file = rec.file as Record<string, unknown>
  if (rec.type === 'text' && typeof file.content === 'string') {
    if (file.content === '') return result
    return { ...rec, file: { ...file, content: '' } }
  }
  if (rec.type === 'notebook' && Array.isArray(file.cells)) {
    if (file.cells.length === 0) return result
    return { ...rec, file: { ...file, cells: [] } }
  }
  return result
}

async function expandShellPersistedOutputForScript(
  data: unknown,
): Promise<unknown> {
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return data
  }
  const rec = data as Record<string, unknown>
  const persistedPath =
    typeof rec.persistedOutputPath === 'string' ? rec.persistedOutputPath : ''
  if (!persistedPath) return data
  let handle: Awaited<ReturnType<typeof openFile>> | undefined
  try {
    handle = await openFile(persistedPath, 'r')
    const stat = await handle.stat()
    if (!stat.isFile()) return data
    const totalSize =
      typeof rec.persistedOutputSize === 'number'
        ? rec.persistedOutputSize
        : stat.size
    const readCap = Math.min(stat.size, SHELL_READ_BACK_MAX_BYTES)
    const buf = Buffer.allocUnsafe(readCap)
    let bytesReadTotal = 0
    while (bytesReadTotal < readCap) {
      const { bytesRead } = await handle.read(
        buf,
        bytesReadTotal,
        readCap - bytesReadTotal,
        bytesReadTotal,
      )
      if (bytesRead === 0) break
      bytesReadTotal += bytesRead
    }
    let text = buf.toString('utf8', 0, bytesReadTotal)
    const truncated = totalSize > bytesReadTotal
    if (truncated) {
      const lastNl = text.lastIndexOf('\n')
      if (lastNl > 0) text = text.slice(0, lastNl + 1)
    }
    return {
      ...rec,
      stdout: text,
      ...(truncated ? { stdoutTruncated: true } : {}),
    }
  } catch {
    return data
  } finally {
    await handle?.close().catch(() => {})
  }
}

export function stripLargeReplToolResultForMemory(
  record: {
    toolName: string
    isMcp?: boolean
    phase?: string
    result?: unknown
    resultBeforeReadBack?: unknown
    largeRead?: { stopReportText?: string; remoteText?: string } | unknown
    servedText?: unknown
  },
  capChars: number = DEFAULT_REPL_LARGE_MCP_RESULT_CAP_CHARS,
  isHeadless = false,
  options?: {
    maxReadSizeBytes?: number
    stripForStorage?: (output: unknown) => unknown
    stopReportText?: string
    remoteText?: string
  },
): void {
  if (record.phase !== 'complete') return
  if (
    record.resultBeforeReadBack !== undefined &&
    !isHeadless &&
    (record.toolName === 'Bash' || record.toolName === 'PowerShell')
  ) {
    record.result = record.resultBeforeReadBack
    record.resultBeforeReadBack = undefined
    return
  }
  const isMcp = record.isMcp === true || record.toolName.startsWith('mcp__')
  // Official 2.1.334 `vo()` (`chunk-gy6zqtc7.js @59215`): strip large `Read`
  // text payloads from retained progress records via `stripForStorage` and
  // record `largeRead` metadata.
  if (
    record.toolName === 'Read' &&
    !isMcp &&
    record.servedText === undefined &&
    record.largeRead === undefined &&
    typeof record.result === 'object' &&
    record.result !== null &&
    (record.result as { type?: unknown }).type === 'text'
  ) {
    const maxReadBytes =
      options?.maxReadSizeBytes ?? DEFAULT_REPL_LARGE_READ_MAX_SIZE_BYTES
    if (measureReadResultBytes(record.result) > maxReadBytes) {
      record.largeRead = {
        stopReportText: options?.stopReportText,
        remoteText: options?.remoteText,
      }
      record.result = options?.stripForStorage
        ? options.stripForStorage(record.result)
        : stripReadResultForStorage(record.result)
      return
    }
  }
  if (
    !isMcp ||
    record.largeRead !== undefined ||
    record.servedText !== undefined
  ) {
    return
  }
  try {
    const serialized =
      typeof record.result === 'string'
        ? record.result
        : JSON.stringify(record.result ?? null)
    if (serialized !== undefined && serialized.length > capChars) {
      record.largeRead = {
        stopReportText: undefined,
        remoteText: options?.remoteText,
      }
      record.result = formatReplDroppedLargeResultPlaceholder(capChars)
    }
  } catch {
    record.largeRead = {
      stopReportText: undefined,
      remoteText: options?.remoteText,
    }
    record.result = formatReplDroppedLargeResultPlaceholder(capChars)
  }
}

/**
 * Official 2.1.333 (#282, `Nt` in chunk-gy6zqtc7.js): strip retained payload
 * fields from a settled progress row after script completion.
 */
export function releaseRetainedReplCallRow<
  T extends {
    result?: unknown
    resultBeforeReadBack?: unknown
    servedText?: unknown
    largeRead?: unknown
  },
>(row: T): T {
  return {
    ...row,
    result: undefined,
    resultBeforeReadBack: undefined,
    servedText: undefined,
    largeRead: undefined,
  }
}

/**
 * Official 2.1.334 (#469): merge a PostToolUse hook/mod rewritten tool output
 * safely without hiding an underlying script/tool error or creating empty rows.
 */
export function normalizeModRewrittenToolResult(
  originalData: unknown,
  rewrittenOutput: unknown,
): unknown {
  if (rewrittenOutput === undefined || rewrittenOutput === null) {
    return originalData
  }
  if (typeof rewrittenOutput === 'string' && rewrittenOutput.trim() === '') {
    return originalData
  }
  if (
    typeof originalData === 'object' &&
    originalData !== null &&
    !Array.isArray(originalData) &&
    typeof rewrittenOutput === 'object' &&
    !Array.isArray(rewrittenOutput)
  ) {
    const origRec = originalData as Record<string, unknown>
    const nextRec = rewrittenOutput as Record<string, unknown>
    // Preserve error field if the mod omitted it while rewriting other fields.
    if (
      typeof origRec.error === 'string' &&
      origRec.error.length > 0 &&
      nextRec.error === undefined
    ) {
      return { ...nextRec, error: origRec.error }
    }
  }
  return rewrittenOutput
}

// Official 2.1.328 (@325273887): inner hook feedback attachment types
// surfaced on the Code Mode script result via ToolResult.newMessages.
const CODE_MODE_HOOK_FEEDBACK_TYPES = new Set([
  'hook_blocking_error',
  'hook_additional_context',
  'hook_stopped_continuation',
  'hook_system_message',
])

function extractTextFromSkillMessages(
  msgs: NonNullable<ToolResult<unknown>['newMessages']>,
): string {
  const chunks: string[] = []
  for (const m of msgs) {
    if (m.type !== 'user' || !('message' in m) || !m.message) continue
    const content = m.message.content
    if (typeof content === 'string') {
      const trimmed = content.trim()
      if (trimmed.length > 0) chunks.push(trimmed)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (
          block &&
          typeof block === 'object' &&
          (block as { type?: unknown }).type === 'text' &&
          typeof (block as { text?: unknown }).text === 'string'
        ) {
          const trimmed = (block as { text: string }).text.trim()
          if (trimmed.length > 0) chunks.push(trimmed)
        }
      }
    }
  }
  return chunks.join('\n\n')
}

function extractHookAttachmentMessage(
  entry: unknown,
): AttachmentMessage | undefined {
  if (!entry || typeof entry !== 'object') return undefined
  const obj = entry as { type?: string; message?: unknown }
  if (obj.type === 'attachment' && 'attachment' in obj) {
    return obj as AttachmentMessage
  }
  if (
    obj.message &&
    typeof obj.message === 'object' &&
    (obj.message as { type?: string }).type === 'attachment' &&
    'attachment' in (obj.message as object)
  ) {
    return obj.message as AttachmentMessage
  }
  return undefined
}

export type CreateCodeModeToolBridgeOptions = {
  baseReplToolName: string
  resolveAvailableTools: () => readonly Tool[]
  initialContext: ToolUseContext
  initialCwd: string
  getDepsCwd?: () => string | undefined
  canUseTool: CanUseToolFn
  parentMessage: AssistantMessage
  currentPermissionMode: string | undefined
  codeModeAutoVerdictTracker: CodeModeAutoVerdictTracker
  scriptId: string
  scriptAbortController: AbortController
  getScriptAutoBlockedReason: () => string | undefined
  allowedToolNames: ReadonlySet<string> | undefined
  largeMcpResultCapChars?: number
}

export type CodeModeRetainedCallRow = {
  toolName: string
  isMcp?: boolean
  phase: 'complete'
  result?: unknown
  resultBeforeReadBack?: unknown
  largeRead?: unknown
  servedText?: unknown
}

export type CodeModeToolBridge = {
  invokeTool: CodeModeToolInvoker
  getCachedFileContent: ((filePath: string) => string | undefined) | undefined
  collectedFeedback: string[]
  collectedHookMessages: AttachmentMessage[]
  collectedToolNewMessages: NonNullable<ToolResult<unknown>['newMessages']>
  collectedContextModifiers: Array<
    NonNullable<ToolResult<unknown>['contextModifier']>
  >
  collectedContextLayers: NonNullable<ToolResult<unknown>['contextLayers']>
  collectedMedia: REPLMediaBlock[]
  retainedCallRows: CodeModeRetainedCallRow[]
  releaseRetainedCallRows: () => void
  isHookHalted: () => boolean
  getHookStopReason: () => string | undefined
}

export function createCodeModeToolBridge(
  opts: CreateCodeModeToolBridgeOptions,
): CodeModeToolBridge {
  const {
    baseReplToolName,
    resolveAvailableTools,
    initialContext,
    initialCwd,
    getDepsCwd,
    canUseTool,
    parentMessage,
    currentPermissionMode,
    codeModeAutoVerdictTracker,
    scriptId,
    scriptAbortController,
    getScriptAutoBlockedReason,
    allowedToolNames,
    largeMcpResultCapChars = DEFAULT_REPL_LARGE_MCP_RESULT_CAP_CHARS,
  } = opts

  const isHeadless = initialContext.options?.isNonInteractiveSession === true
  let activeCwd = initialCwd
  let activeScriptContext: ToolUseContext = initialContext
  let scriptHookHalted = false
  let scriptHookStopReason: string | undefined
  let innerCallSeq = 0

  const collectedFeedback: string[] = []
  const collectedHookMessages: AttachmentMessage[] = []
  const collectedToolNewMessages: NonNullable<
    ToolResult<unknown>['newMessages']
  > = []
  const seenToolNewMessageKeys = new Set<string>()
  const collectedContextModifiers: Array<
    NonNullable<ToolResult<unknown>['contextModifier']>
  > = []
  const collectedContextLayers: NonNullable<
    ToolResult<unknown>['contextLayers']
  > = []
  const collectedMedia: REPLMediaBlock[] = []
  const retainedCallRows: CodeModeRetainedCallRow[] = []

  const releaseRetainedCallRows = (): void => {
    for (let i = 0; i < retainedCallRows.length; i++) {
      retainedCallRows[i] = releaseRetainedReplCallRow(retainedCallRows[i]!)
    }
    retainedCallRows.length = 0
  }

  const recordHookFeedbackMessage = (
    msg: AttachmentMessage | undefined,
  ): void => {
    if (!msg || msg.type !== 'attachment') return
    const att = msg.attachment as {
      type?: string
      message?: string
    }
    if (!att?.type || !CODE_MODE_HOOK_FEEDBACK_TYPES.has(att.type)) return
    if (att.type === 'hook_stopped_continuation') {
      if (scriptHookHalted && scriptHookStopReason !== undefined) {
        return
      }
      scriptHookHalted = true
      if (typeof att.message === 'string' && att.message.length > 0) {
        scriptHookStopReason = att.message
      }
      if (
        !collectedHookMessages.some(
          m => m.attachment.type === 'hook_stopped_continuation',
        )
      ) {
        collectedHookMessages.push(msg)
      }
      return
    }
    collectedHookMessages.push(msg)
  }

  const getCachedFileContent:
    | ((filePath: string) => string | undefined)
    | undefined =
    !allowedToolNames || allowedToolNames.has('Read')
      ? filePath => {
          const normalized = normalizeCodeModeToolInput(
            'Read',
            { file_path: filePath },
            activeCwd,
          )
          const resolvedPath =
            typeof normalized.file_path === 'string'
              ? normalized.file_path
              : filePath
          const entry =
            activeScriptContext.readFileState?.get(resolvedPath) ??
            activeScriptContext.readFileState?.get(filePath)
          return typeof entry?.content === 'string' && entry.content.length > 0
            ? entry.content
            : undefined
        }
      : undefined

  const invokeTool: CodeModeToolInvoker = async (
    toolName,
    rawInput,
    execSignal,
  ) => {
    const blockedReason = getScriptAutoBlockedReason()
    if (blockedReason !== undefined) {
      throw new Error(blockedReason)
    }
    if (execSignal?.aborted || scriptAbortController.signal.aborted) {
      throw new Error(
        getScriptAutoBlockedReason() ?? 'Code Mode script aborted',
      )
    }
    if (scriptHookHalted) {
      throw new Error(CODE_MODE_HOOK_HALT_REFUSAL)
    }
    // Official 2.1.328 (#572 & #581): re-resolve live MCP tools on main
    // thread while continuing to enforce restricted/subagent tool pools.
    const allTools = resolveCodeModeEffectiveTools(
      baseReplToolName,
      resolveAvailableTools,
      activeScriptContext,
    )
    const target = allTools.find(
      t => t.name === toolName && t.name !== baseReplToolName,
    )
    if (!target) {
      throw new Error(`Tool not available in Code Mode: ${toolName}`)
    }
    // Official 2.1.325 #2314: always read live cwd (follows EnterWorktree)
    // and expand `~` / relative paths against it before schema validation.
    activeCwd = getDepsCwd?.() || getCwd() || activeCwd
    const normalizedInput = normalizeCodeModeToolInput(
      toolName,
      rawInput,
      activeCwd,
    )
    const parsed = safeParseWithCircularTransformGuard(
      target.inputSchema,
      normalizedInput,
    )
    if (!parsed.success) {
      throw new Error(
        `Invalid input for ${toolName}: ${parsed.error?.message ?? 'validation failed'}`,
      )
    }
    // Official 2.1.326 #232: run tool.validateInput before canUseTool,
    // check prefixed shell commands for dangerousRemoval circuit breakers,
    // and suspend sandbox auto-allow on inner Code Mode calls so more
    // sandboxed commands go through normal permission checks / ask / refuse.
    if (typeof target.validateInput === 'function') {
      const validation = await target.validateInput(
        parsed.data as never,
        activeScriptContext,
      )
      if (validation && validation.result === false) {
        throw new Error(validation.message ?? `Invalid input for ${toolName}`)
      }
    }
    if (toolName === 'Bash' || toolName === 'PowerShell') {
      const prefixedRefusal = await checkPrefixedCodeModeShellCommand(
        target,
        parsed.data as Record<string, unknown>,
        activeScriptContext,
      )
      if (prefixedRefusal !== undefined) {
        throw new Error(prefixedRefusal)
      }
    }

    const innerToolUseId = `${initialContext.toolUseId ?? 'repl'}:${toolName}:${++innerCallSeq}`
    const defaultPermissionContext = {
      mode: 'default' as const,
      additionalWorkingDirectories: new Map(),
      alwaysAllowRules: {},
      alwaysDenyRules: {},
      alwaysAskRules: {},
      isBypassPermissionsModeAvailable: false,
    }
    const safeGetAppState: ToolUseContext['getAppState'] =
      typeof activeScriptContext.getAppState === 'function'
        ? () => {
            const st = activeScriptContext.getAppState()
            if (st?.toolPermissionContext && st?.sessionHooks) return st
            return {
              ...st,
              ...(st?.toolPermissionContext
                ? {}
                : {
                    toolPermissionContext: defaultPermissionContext,
                  }),
              ...(st?.sessionHooks ? {} : { sessionHooks: new Map() }),
            }
          }
        : () =>
            ({
              toolPermissionContext: defaultPermissionContext,
              sessionHooks: new Map(),
            }) as ReturnType<ToolUseContext['getAppState']>

    // Wire per-call AbortController so script timeout / auto-mode stop
    // aborts in-flight inner tools immediately.
    const innerCallAbortController = new AbortController()
    let onExecAbort: (() => void) | undefined
    if (execSignal?.aborted || scriptAbortController.signal.aborted) {
      innerCallAbortController.abort(
        execSignal?.reason ?? scriptAbortController.signal.reason,
      )
    } else {
      onExecAbort = () =>
        innerCallAbortController.abort(
          execSignal?.reason ?? scriptAbortController.signal.reason,
        )
      execSignal?.addEventListener('abort', onExecAbort, {
        once: true,
      })
      scriptAbortController.signal.addEventListener('abort', onExecAbort, {
        once: true,
      })
    }

    const innerHookContext: ToolUseContext = {
      ...activeScriptContext,
      abortController: innerCallAbortController,
      toolUseId: innerToolUseId,
      innerCall: true,
      options: activeScriptContext.options ?? ({} as ToolUseContext['options']),
      getAppState: safeGetAppState,
    }
    const hooksActive =
      innerHookContext.options.settingsHooksOff !== true &&
      innerHookContext.options.bareFork !== true
    const messageId = parentMessage?.message?.id ?? ''
    const requestId = parentMessage?.requestId

    let currentInput = parsed.data as Record<string, unknown>
    let managedPrePassRan = false
    let hookPermissionResult: PermissionResult | undefined
    let shouldPreventContinuation = false
    let stopReason: string | undefined

    // Lazy-load hook, permission, and OTEL tracing modules to avoid static
    // import cycles (hooks.ts -> settings/tools -> codeMode/executor.ts).
    const [
      hooksMod,
      toolHooksMod,
      managedPassMod,
      functionHooksHopMod,
      mcpUtilsMod,
      tracingMod,
    ] = await Promise.all([
      import('../../../utils/hooks.js'),
      import('../../tools/toolHooks.js'),
      import('../../../utils/hooks/toolCallManagedPass.js'),
      import('../../../utils/plugins/functionHooksHop.js'),
      import('../../mcp/utils.js'),
      import('../../../utils/telemetry/sessionTracing.js'),
    ])
    const { executePreToolHooks } = hooksMod
    const {
      collectManagedOnlyPostToolUse,
      resolveHookPermissionDecision,
      runPostToolUseFailureHooks,
      runPostToolUseHooks,
      runPreToolUseHooks,
    } = toolHooksMod
    const { shouldPreserveManagedToolHookPass } = managedPassMod
    const { pinValue } = functionHooksHopMod
    const { isMcpTool } = mcpUtilsMod
    const {
      endToolBlockedOnUserSpan,
      endToolExecutionSpan,
      endToolSpan,
      isBetaTracingEnabled,
      isEnhancedTelemetryEnabled,
      startToolBlockedOnUserSpan,
      startToolExecutionSpan,
      startToolSpan,
    } = tracingMod

    // Official 2.1.333 (#327, `ra()` in chunk-5ej2kk40.js): emit per-tool-call
    // OTEL spans (tool -> blocked_on_user -> execution) for every inner tool
    // call made by Code Mode scripts when OTEL tracing is active.
    const otelTracingActive =
      isEnhancedTelemetryEnabled() || isBetaTracingEnabled()
    let toolSpanStarted = false
    let blockedSpanOpen = false
    let executionSpanOpen = false
    const startInnerToolSpanIfTracing = (inputForSpan: unknown) => {
      if (!otelTracingActive || toolSpanStarted) return
      try {
        let serializedInput: string | undefined
        try {
          serializedInput = JSON.stringify(inputForSpan)
        } catch {
          serializedInput = undefined
        }
        startToolSpan(
          target.name,
          {
            tool_use_id: innerToolUseId,
            repl_inner_call: true,
          },
          serializedInput,
        )
        toolSpanStarted = true
      } catch {
        // Never fail tool execution due to telemetry errors.
      }
    }
    const endInnerBlockedSpan = (
      decision?: 'accept' | 'reject',
      source?: string,
    ) => {
      if (!blockedSpanOpen) return
      blockedSpanOpen = false
      try {
        endToolBlockedOnUserSpan(decision, source)
      } catch {
        // Best-effort telemetry cleanup.
      }
    }
    const endInnerExecutionSpan = (meta?: {
      success?: boolean
      error?: string
      interrupted?: boolean
    }) => {
      if (!executionSpanOpen) return
      executionSpanOpen = false
      try {
        endToolExecutionSpan(meta)
      } catch {
        // Best-effort telemetry cleanup.
      }
    }
    const endAllInnerSpans = (toolResultText?: string) => {
      endInnerBlockedSpan()
      endInnerExecutionSpan()
      if (toolSpanStarted) {
        toolSpanStarted = false
        try {
          endToolSpan(toolResultText)
        } catch {
          // Best-effort telemetry cleanup.
        }
      }
    }

    // Official 2.1.328 (@325454468 / @325274402): wire full PreToolUse
    // hooks (including managed pre-pass, updatedInput, and continue:false
    // halting subsequent inner calls in the script) before permission/call.
    if (hooksActive) {
      const managedMode = safeGetAppState().toolPermissionContext.mode
      const managedResult: ManagedPreToolPassResult = {}
      const managedReplayYields: unknown[] = []
      for await (const item of executePreToolHooks(
        target.name,
        innerToolUseId,
        currentInput,
        innerHookContext,
        managedMode,
        innerHookContext.abortController.signal,
        undefined,
        undefined,
        target.getToolUseSummary?.(currentInput),
        { managedHooksOnly: true },
      )) {
        if (item.preventContinuation) {
          const reason =
            item.stopReason || 'Execution stopped by PreToolUse hook'
          scriptHookHalted = true
          if (!innerHookContext.abortController.signal.aborted) {
            recordHookFeedbackMessage(
              createAttachmentMessage({
                type: 'hook_stopped_continuation',
                message: reason,
                hookName: `PreToolUse:${target.name}`,
                toolUseID: innerToolUseId,
                hookEvent: 'PreToolUse',
              }),
            )
          }
          throw new Error(reason)
        }
        if (item.blockingError) {
          const msg =
            item.blockingError.blockingError ||
            `PreToolUse hook blocked ${toolName}`
          managedResult.deny = msg
          throw new Error(msg)
        }
        if (item.permissionBehavior === 'deny') {
          const msg =
            item.hookPermissionDecisionReason ||
            `PreToolUse hook denied ${toolName}`
          managedResult.deny = msg
          throw new Error(msg)
        }
        if (item.permissionBehavior === 'ask') {
          managedResult.ask =
            item.hookPermissionDecisionReason ||
            `PreToolUse hook requires confirmation for ${toolName}`
        } else if (item.permissionBehavior === 'allow') {
          managedResult.allow = true
        }
        if (item.updatedInput !== undefined) {
          const parsedUpdated = safeParseWithCircularTransformGuard(
            target.inputSchema,
            item.updatedInput,
          )
          const remainingIssues = parsedUpdated.success
            ? []
            : (parsedUpdated.error?.issues ?? []).filter(
                issue => issue.code !== 'unrecognized_keys',
              )
          if (!parsedUpdated.success && remainingIssues.length > 0) {
            throw new Error(
              `PreToolUse hook for ${toolName} returned updatedInput that failed schema validation`,
            )
          }
          currentInput = normalizeCodeModeToolInput(
            toolName,
            item.updatedInput,
            activeCwd,
          )
          managedResult.updatedInput = currentInput
        }
        if (item.additionalContexts?.length) {
          managedResult.additionalContext = [
            ...(managedResult.additionalContext ?? []),
            ...item.additionalContexts,
          ]
        }
        const {
          permissionBehavior,
          hookPermissionDecisionReason: _reason,
          blockingError: _blocking,
          updatedInput: _input,
          additionalContexts: _contexts,
          ...rest
        } = item as Record<string, unknown>
        if (permissionBehavior === 'defer') {
          managedReplayYields.push({
            permissionBehavior,
            hookSource: rest.hookSource,
          })
        }
        if (Object.keys(rest).some(key => key !== 'hookSource')) {
          managedReplayYields.push(rest)
        }
      }
      const managedPass: ToolCallManagedPass = {
        toolUseId: innerToolUseId,
        input: currentInput,
        inputKey: () => pinValue(currentInput),
        pass: {
          result: managedResult,
          yields: managedReplayYields,
        },
      }
      innerHookContext.managedPass = managedPass
      managedPrePassRan = true

      for await (const hookRes of runPreToolUseHooks(
        innerHookContext,
        target,
        currentInput,
        innerToolUseId,
        messageId,
        requestId,
        undefined,
        undefined,
      )) {
        switch (hookRes.type) {
          case 'message':
            recordHookFeedbackMessage(
              extractHookAttachmentMessage(hookRes.message),
            )
            break
          case 'additionalContext':
            recordHookFeedbackMessage(
              extractHookAttachmentMessage(hookRes.message),
            )
            break
          case 'hookPermissionResult':
            if (
              hookPermissionResult?.behavior !== 'deny' ||
              hookRes.hookPermissionResult.behavior === 'deny'
            ) {
              hookPermissionResult = hookRes.hookPermissionResult
            }
            break
          case 'hookUpdatedInput':
            currentInput = normalizeCodeModeToolInput(
              toolName,
              hookRes.updatedInput,
              activeCwd,
            )
            break
          case 'preventContinuation':
            if (hookRes.shouldPreventContinuation) {
              shouldPreventContinuation = true
              scriptHookHalted = true
            }
            break
          case 'stopReason':
            stopReason = hookRes.stopReason
            break
          case 'stop': {
            const reason =
              hookRes.stopReason ??
              stopReason ??
              'Execution stopped by PreToolUse hook'
            if (shouldPreventContinuation || hookRes.stopReason) {
              scriptHookHalted = true
              if (!innerHookContext.abortController.signal.aborted) {
                recordHookFeedbackMessage(
                  createAttachmentMessage({
                    type: 'hook_stopped_continuation',
                    message: reason,
                    hookName: `PreToolUse:${target.name}`,
                    toolUseID: innerToolUseId,
                    hookEvent: 'PreToolUse',
                  }),
                )
              }
            }
            throw new Error(reason)
          }
          case 'defer':
            throw new Error(
              `PreToolUse hook ${hookRes.hookName} returned permissionDecision=defer, which is not supported inside Code Mode`,
            )
        }
      }
      if (shouldPreventContinuation) {
        const reason = stopReason ?? 'Execution stopped by PreToolUse hook'
        scriptHookHalted = true
        if (!innerHookContext.abortController.signal.aborted) {
          recordHookFeedbackMessage(
            createAttachmentMessage({
              type: 'hook_stopped_continuation',
              message: reason,
              hookName: `PreToolUse:${target.name}`,
              toolUseID: innerToolUseId,
              hookEvent: 'PreToolUse',
            }),
          )
        }
        throw new Error(reason)
      }
      // Official 2.1.334 (#471): if a managed PreToolUse hook returned `allow`
      // (e.g. for an MCP skill or MCP tool) and no later hook overrode it with
      // `deny`/`ask`, preserve the hook's `allow` decision so the call is not
      // refused by a fallback permission check.
      if (managedResult.allow === true && hookPermissionResult === undefined) {
        hookPermissionResult = {
          behavior: 'allow',
          updatedInput: currentInput,
          decisionReason: {
            type: 'hook',
            hookName: `PreToolUse:${target.name}`,
          },
        }
      }
    }

    // Official 2.1.328 (`J.scriptChecks.awaitVerdict`): if this script
    // or any queued script in the batch has a deferred auto-mode check,
    // run it before executing the inner tool and fire the stop chain if blocked.
    const scriptRecord = codeModeAutoVerdictTracker.getRecord(scriptId)
    if (
      scriptRecord?.state === 'unchecked' ||
      codeModeAutoVerdictTracker.hasUnchecked()
    ) {
      const deferredVerdict = await codeModeAutoVerdictTracker.awaitVerdict(
        scriptId,
        innerHookContext,
        canUseTool,
      )
      if (deferredVerdict.kind === 'blocked') {
        const blockedMsg =
          getScriptAutoBlockedReason() ??
          (deferredVerdict.decision.behavior === 'deny'
            ? deferredVerdict.decision.message
            : undefined) ??
          `Permission denied for ${toolName}`
        throw new Error(blockedMsg)
      }
    }
    const postVerdictBlockedReason = getScriptAutoBlockedReason()
    if (postVerdictBlockedReason !== undefined) {
      throw new Error(postVerdictBlockedReason)
    }

    const ridesAutoVerdict = codeModeAutoVerdictTracker.ridesNow(scriptId)
    const currentScriptState =
      codeModeAutoVerdictTracker.getRecord(scriptId)?.state
    const suspendLayer: HostPermissionLayer = {
      kind: 'sandbox_auto_allow_suspended',
      allowOnly: true,
    }
    const isHookAllowedMcpOrSkill =
      hookPermissionResult?.behavior === 'allow' &&
      (isMcpTool(target) || target.name === 'Skill')

    const innerPermissionContext: ToolUseContext = {
      ...innerHookContext,
      ...(ridesAutoVerdict ? { replScriptInner: true } : {}),
      ...(currentScriptState === 'atLimit' ? { replScriptAtLimit: true } : {}),
      permissionLayers: isHookAllowedMcpOrSkill
        ? [...(activeScriptContext.permissionLayers ?? [])]
        : [...(activeScriptContext.permissionLayers ?? []), suspendLayer],
    }
    const innerRemoteRunnerAtStart = getRemoteNativeToolRunner(
      innerPermissionContext.session,
      target.name,
    )
    const innerRemotePermCheckedFor =
      getRemoteNativeToolCheck(innerPermissionContext.session, target.name) !==
      undefined
        ? innerRemoteRunnerAtStart
        : innerRemoteRunnerAtStart === undefined
          ? null
          : undefined
    const innerRemoteRunnerCheckedHere =
      innerRemotePermCheckedFor !== undefined &&
      innerRemotePermCheckedFor !== null
        ? undefined
        : innerRemoteRunnerAtStart

    startInnerToolSpanIfTracing(currentInput)
    if (otelTracingActive && toolSpanStarted) {
      try {
        startToolBlockedOnUserSpan()
        blockedSpanOpen = true
      } catch {
        // Best-effort telemetry
      }
    }

    let resolved: Awaited<ReturnType<typeof resolveHookPermissionDecision>>
    try {
      resolved = await resolveHookPermissionDecision(
        hookPermissionResult,
        target,
        currentInput,
        innerPermissionContext,
        canUseTool,
        parentMessage,
        innerToolUseId,
      )
    } catch (permErr) {
      endInnerBlockedSpan('reject', 'user_abort')
      endAllInnerSpans()
      if (onExecAbort !== undefined) {
        execSignal?.removeEventListener('abort', onExecAbort)
        scriptAbortController.signal.removeEventListener('abort', onExecAbort)
      }
      throw new CodeModePreExecutionRefusalError(
        toolName,
        permErr instanceof Error ? permErr.message : String(permErr),
        true,
      )
    }
    const permission = resolved.decision
    if (
      permission.behavior !== 'allow' ||
      innerCallAbortController.signal.aborted
    ) {
      const wasAborted =
        innerCallAbortController.signal.aborted || permission.behavior === 'ask'
      endInnerBlockedSpan('reject', wasAborted ? 'user_abort' : 'config')
      endAllInnerSpans()
      if (onExecAbort !== undefined) {
        execSignal?.removeEventListener('abort', onExecAbort)
        scriptAbortController.signal.removeEventListener('abort', onExecAbort)
      }
      const permMessage =
        'message' in permission && typeof permission.message === 'string'
          ? permission.message
          : undefined
      if (currentPermissionMode === 'auto' && !wasAborted) {
        codeModeAutoVerdictTracker.markBlocked(
          scriptId,
          permMessage ?? `Permission denied for ${toolName}`,
          permission,
        )
      }
      // Official 2.1.334 (#471): pressing Esc at an MCP/tool permission prompt
      // must fail pre-execution so the call is never recorded or displayed as
      // executed.
      throw new CodeModePreExecutionRefusalError(
        toolName,
        permMessage ??
          (wasAborted
            ? `Permission cancelled for ${toolName}`
            : `Permission denied for ${toolName}`),
        wasAborted,
      )
    }
    endInnerBlockedSpan('accept', 'config')
    const finalInput = normalizeCodeModeToolInput(
      toolName,
      (permission.updatedInput as Record<string, unknown> | undefined) ??
        resolved.input,
      activeCwd,
    )
    const callStartMs = Date.now()
    const innerLocalCheckDeferred = consumeRemoteNativeToolLocallyChecked(
      innerHookContext.session,
      innerToolUseId,
    )
    if (otelTracingActive && toolSpanStarted) {
      try {
        startToolExecutionSpan()
        executionSpanOpen = true
      } catch {
        // Best-effort telemetry
      }
    }
    let out: ToolResult<unknown>
    try {
      out = (await target.call(
        finalInput as never,
        innerHookContext,
        canUseTool,
        parentMessage,
        undefined,
        {
          userModified: permission.userModified ?? false,
          permissionCheckedFor: innerRemoteRunnerAtStart ?? null,
          runnerCheckedHere: innerLocalCheckDeferred
            ? innerRemoteRunnerAtStart
            : innerRemoteRunnerCheckedHere,
        },
      )) as ToolResult<unknown>
      endInnerExecutionSpan({ success: true })
    } catch (callErr) {
      const errText =
        callErr instanceof Error ? callErr.message : String(callErr)
      endInnerExecutionSpan({
        success: false,
        error: errText,
        interrupted: innerHookContext.abortController.signal.aborted,
      })
      endAllInnerSpans()
      // Official 2.1.325 #2314: sync expired MCP server auth to /mcp.
      syncExpiredMcpAuthInCodeMode(
        toolName,
        callErr,
        initialContext.setAppState,
      )
      if (hooksActive) {
        try {
          for await (const failureRes of runPostToolUseFailureHooks(
            innerHookContext,
            target,
            innerToolUseId,
            messageId,
            finalInput,
            errText,
            innerHookContext.abortController.signal.aborted,
            requestId,
            undefined,
            undefined,
            Date.now() - callStartMs,
          )) {
            if ('message' in failureRes) {
              recordHookFeedbackMessage(
                extractHookAttachmentMessage(failureRes.message),
              )
            }
          }
        } catch {
          // Never swallow the underlying tool error
        }
      }
      throw callErr
    } finally {
      if (onExecAbort !== undefined) {
        execSignal?.removeEventListener('abort', onExecAbort)
        scriptAbortController.signal.removeEventListener('abort', onExecAbort)
      }
    }
    endAllInnerSpans(
      typeof out.data === 'string' ? out.data.slice(0, 4096) : undefined,
    )
    const callDurationMs = Date.now() - callStartMs
    if (hooksActive) {
      let hookData = out.data
      for await (const postRes of runPostToolUseHooks(
        innerHookContext,
        target,
        innerToolUseId,
        messageId,
        finalInput,
        hookData,
        requestId,
        undefined,
        undefined,
        callDurationMs,
      )) {
        if ('message' in postRes) {
          recordHookFeedbackMessage(
            extractHookAttachmentMessage(postRes.message),
          )
        }
        if (
          'updatedToolOutput' in postRes &&
          (isMcpTool(target) ||
            target.outputSchema?.safeParse(postRes.updatedToolOutput)
              ?.success !== false)
        ) {
          hookData = normalizeModRewrittenToolResult(
            hookData,
            postRes.updatedToolOutput,
          )
        }
      }
      if (
        managedPrePassRan &&
        (shouldPreserveManagedToolHookPass(innerHookContext, target) ||
          target.preserveToolUseResultInSubagents === true)
      ) {
        const managedPost = await collectManagedOnlyPostToolUse({
          tool: target,
          toolUseID: innerToolUseId,
          toolInput: finalInput,
          output: hookData,
          toolUseContext: innerHookContext,
          durationMs: callDurationMs,
        })
        if (
          managedPost.rewritten &&
          (isMcpTool(target) ||
            target.outputSchema?.safeParse(managedPost.output)?.success !==
              false)
        ) {
          hookData = normalizeModRewrittenToolResult(
            hookData,
            managedPost.output,
          )
        }
        for (const m of managedPost.messages) {
          recordHookFeedbackMessage(extractHookAttachmentMessage(m))
        }
      }
      out = { ...out, data: hookData }
    }
    // Official 2.1.328 (@325563762): forward inner Skill (and any inner
    // tool's) `newMessages`, `contextModifier`, and `contextLayers` to
    // the outer REPLTool result and apply modifiers immediately for
    // subsequent calls within the same script.
    if (Array.isArray(out.newMessages) && out.newMessages.length > 0) {
      for (const m of out.newMessages) {
        let dedupeKey: string
        try {
          dedupeKey = JSON.stringify(
            (m.type === 'user' || m.type === 'assistant') && 'message' in m
              ? [m.type, m.message?.content]
              : m,
          )
        } catch {
          dedupeKey = String(collectedToolNewMessages.length)
        }
        if (seenToolNewMessageKeys.has(dedupeKey)) continue
        seenToolNewMessageKeys.add(dedupeKey)
        collectedToolNewMessages.push(m)
      }
    }
    if (typeof out.contextModifier === 'function') {
      collectedContextModifiers.push(out.contextModifier)
      activeScriptContext = out.contextModifier(activeScriptContext)
    }
    if (Array.isArray(out.contextLayers) && out.contextLayers.length > 0) {
      collectedContextLayers.push(...out.contextLayers)
      activeScriptContext = {
        ...activeScriptContext,
        permissionLayers: [
          ...(activeScriptContext.permissionLayers ?? []),
          ...out.contextLayers,
        ],
      }
    }

    // Official 2.1.325 #2314: follow newly entered worktree immediately.
    const enteredWorktree = extractEnteredWorktreePath(toolName, out.data)
    if (enteredWorktree) {
      activeCwd = enteredWorktree
      setCwdState(enteredWorktree)
    }
    // Official 2.1.325 #2315: forward words typed with Yes at permission
    // dialog or plan approval back to Claude.
    const feedback = extractApprovalUserFeedback(permission, out.data)
    if (feedback) {
      collectedFeedback.push(feedback)
    }
    if (
      toolName === 'Skill' &&
      Array.isArray(out.newMessages) &&
      out.newMessages.length > 0 &&
      out.data &&
      typeof out.data === 'object' &&
      !Array.isArray(out.data)
    ) {
      const rec = out.data as Record<string, unknown>
      if (
        rec.body === undefined &&
        rec.content === undefined &&
        rec.prompt === undefined
      ) {
        const body = extractTextFromSkillMessages(out.newMessages)
        if (body.length > 0) {
          return { ...rec, body }
        }
      }
    }
    const mediaBlocks = extractMediaBlocksFromToolData(out.data)
    if (mediaBlocks.length > 0) {
      collectedMedia.push(...mediaBlocks)
    }
    // Official 2.1.333 (#282, `Rn` + `Yr` in chunk-5ej2kk40.js @98908,115471):
    // For Bash/PowerShell results with a persisted spill file, expand output
    // for the script while stamping `resultBeforeReadBack` on the retained row
    // so `stripLargeReplToolResultForMemory` drops the expanded copy from RAM.
    const isShellTool = toolName === 'Bash' || toolName === 'PowerShell'
    const resultBeforeReadBack = isShellTool ? out.data : undefined
    const scriptData = isShellTool
      ? await expandShellPersistedOutputForScript(out.data)
      : out.data
    const callRow: CodeModeRetainedCallRow = {
      toolName,
      isMcp: isMcpTool(target),
      phase: 'complete',
      result: scriptData,
      ...(isShellTool &&
      resultBeforeReadBack !== undefined &&
      scriptData !== resultBeforeReadBack
        ? { resultBeforeReadBack }
        : {}),
    }
    stripLargeReplToolResultForMemory(
      callRow,
      largeMcpResultCapChars,
      isHeadless,
      {
        stripForStorage:
          typeof target.stripForStorage === 'function'
            ? output => target.stripForStorage!(output)
            : undefined,
      },
    )
    retainedCallRows.push(callRow)
    return scriptData
  }

  return {
    invokeTool,
    getCachedFileContent,
    collectedFeedback,
    collectedHookMessages,
    collectedToolNewMessages,
    collectedContextModifiers,
    collectedContextLayers,
    collectedMedia,
    retainedCallRows,
    releaseRetainedCallRows,
    isHookHalted: () => scriptHookHalted,
    getHookStopReason: () => scriptHookStopReason,
  }
}

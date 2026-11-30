import { randomUUID } from 'crypto'
import { getSessionId } from 'src/bootstrap/state.js'
import type { SDKMessage } from 'src/entrypoints/agentSdkTypes.js'
import { getModelUsage, getTotalCost } from '../cost-tracker.js'
import type { HostTurnReturn } from '../engine/hostEngine.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import { findToolByName, type Tools } from '../Tool.js'
import type { Message } from '../types/message.js'
import type { OrphanedPermission } from '../types/textInputTypes.js'
import type { HookDeferredToolAttachment } from '../utils/attachments.js'
import { getCwd } from '../utils/cwd.js'
import { logForDebugging } from '../utils/debug.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { getFastModeState } from '../utils/fastMode.js'
import type { ProcessUserInputContext } from '../utils/processUserInput/processUserInput.js'
import {
  handleDeferredToolUse,
  handleOrphanedPermission,
} from '../utils/queryHelpers.js'
import { recordTranscript } from '../utils/sessionStorage.js'
import type { QueryEngineTurnState } from './types.js'
import { verifyApprovedShellDirectory } from './workingDirectoryHold.js'

/**
 * Handle an orphaned permission once per engine lifetime, enforcing `#1640`
 * `verifyApprovedShellDirectory` for approved Bash/PowerShell resumes.
 */
export async function* handleTurnOrphanedPermission(params: {
  state: QueryEngineTurnState
  orphanedPermission: OrphanedPermission | undefined
  tools: Tools
  cwd: string
  processUserInputContext: ProcessUserInputContext
}): AsyncGenerator<SDKMessage, void, unknown> {
  const { state, orphanedPermission, tools, cwd, processUserInputContext } =
    params
  if (!orphanedPermission || state.hasHandledOrphanedPermission) {
    return
  }
  state.hasHandledOrphanedPermission = true
  const { clearTurnAttributionKey } = await import(
    '../utils/turnAttribution.js'
  )
  clearTurnAttributionKey()
  // Official 2.1.328 #1640 (`chunk@303112704.js @80605`): if an approved
  // orphaned shell call carries `askedInDirectory`, verify the shell is
  // still in the approved directory before executing; otherwise deny with
  // `shellNotInApprovedDirectory`.
  let effectiveOrphanedPermission = orphanedPermission
  const orphanExtra = orphanedPermission as OrphanedPermission & {
    askedInDirectory?: string
  }
  const permResultRec = orphanedPermission.permissionResult as {
    behavior?: string
    toolUseID?: string
  }
  if (
    orphanExtra.askedInDirectory !== undefined &&
    permResultRec.behavior === 'allow' &&
    typeof permResultRec.toolUseID === 'string'
  ) {
    const orphanToolUseId = permResultRec.toolUseID
    const content = orphanedPermission.assistantMessage.message?.content
    const matchedBlock = Array.isArray(content)
      ? content.find(
          b =>
            typeof b === 'object' &&
            b !== null &&
            'type' in b &&
            b.type === 'tool_use' &&
            'id' in b &&
            b.id === orphanToolUseId,
        )
      : undefined
    const blockName =
      matchedBlock &&
      'name' in matchedBlock &&
      typeof matchedBlock.name === 'string'
        ? matchedBlock.name
        : undefined
    if (blockName === 'Bash' || blockName === 'PowerShell') {
      const check = verifyApprovedShellDirectory({
        askedInDirectory: orphanExtra.askedInDirectory,
        projectRoot: cwd,
        currentCwd: getCwd(),
        toolUseID: orphanToolUseId,
      })
      if (!check.ok) {
        effectiveOrphanedPermission = {
          ...orphanedPermission,
          permissionResult:
            check.denial as unknown as OrphanedPermission['permissionResult'],
        }
      }
    }
  }
  for await (const message of handleOrphanedPermission(
    effectiveOrphanedPermission,
    tools,
    state.mutableMessages,
    processUserInputContext,
  )) {
    yield message
  }
}

/**
 * Resume a hook-deferred tool call from constructor config (`deferredToolUse`),
 * preserving unavailable deferred tool calls when `#1733`
 * `dropsUnavailableDeferredTool` is false. Returns a terminal `HostTurnReturn`
 * when the turn ends immediately on the deferred call, or `undefined` to
 * proceed with normal prompt processing.
 */
export async function* handleTurnDeferredToolResume(params: {
  state: QueryEngineTurnState
  configDeferredToolUse: HookDeferredToolAttachment | undefined
  tools: Tools
  toolAliases: Record<string, string> | undefined
  keptDeferredToolNotice: string | undefined
  dropsUnavailableDeferredTool: boolean
  persistSession: boolean
  wrappedCanUseTool: CanUseToolFn
  processUserInputContext: ProcessUserInputContext
  startTime: number
  initialMainLoopModel: string
  initialAppStateFastMode: boolean | undefined
}): AsyncGenerator<SDKMessage, HostTurnReturn | undefined, unknown> {
  const {
    state,
    configDeferredToolUse,
    tools,
    toolAliases,
    keptDeferredToolNotice,
    dropsUnavailableDeferredTool,
    persistSession,
    wrappedCanUseTool,
    processUserInputContext,
    startTime,
    initialMainLoopModel,
    initialAppStateFastMode,
  } = params

  // Official JNs + 2.1.328 (#545): skip resuming hook-deferred tool calls
  // when CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME is truthy.
  const deferredToolResumeDisabled = isEnvTruthy(
    process.env.CLAUDE_CODE_DISABLE_DEFERRED_TOOL_RESUME,
  )
  const deferredToolUse =
    state.hasHandledDeferredToolUse || deferredToolResumeDisabled
      ? undefined
      : configDeferredToolUse
  if (deferredToolUse) {
    state.hasHandledDeferredToolUse = true
    const { clearTurnAttributionKey } = await import(
      '../utils/turnAttribution.js'
    )
    clearTurnAttributionKey()
    const deferredToolAvailable =
      findToolByName(tools, deferredToolUse.toolName) !== undefined ||
      (toolAliases !== undefined &&
        Object.entries(toolAliases).some(
          ([alias, canonical]) =>
            (alias === deferredToolUse.toolName ||
              canonical === deferredToolUse.toolName) &&
            findToolByName(tools, canonical) !== undefined,
        ))
    let resumeOutcome: HookDeferredToolAttachment | 'unavailable' | undefined
    if (!deferredToolAvailable && !dropsUnavailableDeferredTool) {
      // #1733: Keep the deferred tool call intact when its MCP server is missing
      // (do NOT drop it via handleDeferredToolUse). Re-persist the deferred
      // attachment if a notice is set, yield is_error: true with
      // stop_reason/terminal_reason: 'tool_deferred_unavailable' and exit 1.
      logForDebugging(
        `Deferred tool resume: tool '${deferredToolUse.toolName}' is no longer available (MCP server disconnected or tool removed)`,
        { level: 'warn' },
      )
      if (keptDeferredToolNotice !== undefined && persistSession) {
        try {
          await recordTranscript([
            ...state.mutableMessages,
            {
              type: 'attachment',
              attachment: deferredToolUse,
              uuid: randomUUID(),
              timestamp: new Date().toISOString(),
            } as unknown as Message,
          ])
        } catch (err) {
          logForDebugging(
            `Deferred tool resume: not recorded: ${err instanceof Error ? err.message : String(err)}`,
            { level: 'error' },
          )
        }
      }
      resumeOutcome = 'unavailable'
    } else {
      resumeOutcome = yield* handleDeferredToolUse(
        deferredToolUse,
        tools,
        state.mutableMessages,
        wrappedCanUseTool,
        processUserInputContext,
      )
    }
    if (resumeOutcome) {
      const unavailable = resumeOutcome === 'unavailable'
      const attachment =
        resumeOutcome === 'unavailable' ? deferredToolUse : resumeOutcome
      yield {
        type: 'result',
        subtype: 'success',
        is_error: unavailable,
        duration_ms: Date.now() - startTime,
        duration_api_ms: 0,
        num_turns: state.mutableMessages.length,
        result: unavailable ? (keptDeferredToolNotice ?? '') : '',
        stop_reason: unavailable
          ? 'tool_deferred_unavailable'
          : 'tool_deferred',
        session_id: getSessionId(),
        total_cost_usd: getTotalCost(),
        usage: state.totalUsage,
        modelUsage: getModelUsage(),
        permission_denials: state.permissionDenials,
        ...(unavailable
          ? { terminal_reason: 'tool_deferred_unavailable' }
          : {}),
        deferred_tool_use: {
          id: attachment.toolUseID,
          name: attachment.toolName,
          input: attachment.toolInput,
        },
        fast_mode_state: getFastModeState(
          initialMainLoopModel,
          initialAppStateFastMode,
        ),
        uuid: randomUUID(),
      } as SDKMessage
      return {
        reason: unavailable ? 'tool_deferred_unavailable' : 'tool_deferred',
      }
    }
  }
  return undefined
}

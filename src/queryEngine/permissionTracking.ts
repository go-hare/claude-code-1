import { randomUUID } from 'crypto'
import { getSessionId } from 'src/bootstrap/state.js'
import type {
  SDKMessage,
  SDKPermissionDenial,
} from 'src/entrypoints/agentSdkTypes.js'
import type { CanUseToolFn } from '../hooks/useCanUseTool.js'
import { getCwd } from '../utils/cwd.js'
import { sdkCompatToolName } from '../utils/messages/systemInit.js'
import {
  checkCallDirectoryHold,
  getPermissionCheckedCwd,
  missingWorkingDirectoryPins,
  recordPermissionCheckedCwd,
} from './workingDirectoryHold.js'

// ---------------------------------------------------------------------------
// Official 2.1.328 #1492: decision_reason_code extraction (`eCe`, chunk@283886268.js)
// ---------------------------------------------------------------------------

const CLASSIFIER_TRANSCRIPT_TOO_LONG_FALLBACK =
  'Auto mode classifier transcript exceeded context window \u2014 falling back to manual approval (try /compact to reduce conversation size)'
const CLASSIFIER_TRANSCRIPT_TOO_LONG_COMPACT =
  'Auto mode classifier transcript exceeded context window; will try to compact the conversation before the next request'
const MEMORY_PAUSED_REASON =
  'Memory is paused for this session; only the user can turn it back on.'
const MEMORY_PAUSED_COMMAND_REASON = 'memory access blocked by /pause-memory'

const AUTO_MODE_NO_CHECK_HOST_CODES = new Set<string>([
  'auto_mode_no_check_in_session',
  'auto_mode_stop_no_check_in_session',
  'auto_mode_stop_no_result_for_calls',
  'auto_mode_stop_no_verdict',
])

function extractDecisionReasonType(
  decisionReason: unknown,
): string | undefined {
  if (!decisionReason || typeof decisionReason !== 'object') return undefined
  const r = decisionReason as { type?: unknown; typeOnWire?: unknown }
  if (r.type === 'subcommandResults' && typeof r.typeOnWire === 'string') {
    return r.typeOnWire
  }
  return typeof r.type === 'string' ? r.type : undefined
}

/**
 * Official 2.1.328 `eCe` (`chunk@283886268.js @9666`): map an internal
 * PermissionDecisionReason onto the wire `decision_reason_code` string.
 */
export function extractDecisionReasonCode(
  decisionReason: unknown,
): string | undefined {
  if (!decisionReason || typeof decisionReason !== 'object') return undefined
  const r = decisionReason as {
    type?: unknown
    noVerdict?: unknown
    reason?: unknown
    hostCode?: unknown
    circuitBreaker?: unknown
    reasons?: Map<string, { decisionReason?: unknown }>
  }
  switch (r.type) {
    case 'classifier':
      if (
        r.noVerdict === true &&
        (r.reason === CLASSIFIER_TRANSCRIPT_TOO_LONG_FALLBACK ||
          r.reason === CLASSIFIER_TRANSCRIPT_TOO_LONG_COMPACT)
      ) {
        return 'classifier_transcript_too_long'
      }
      return typeof r.hostCode === 'string' ? r.hostCode : undefined
    case 'other':
    case 'safetyCheck':
      if (r.circuitBreaker === 'outsideReadsBlocked') {
        return 'outside_reads_blocked'
      }
      switch (r.reason) {
        case CLASSIFIER_TRANSCRIPT_TOO_LONG_FALLBACK:
          return 'classifier_transcript_too_long'
        case MEMORY_PAUSED_REASON:
        case MEMORY_PAUSED_COMMAND_REASON:
          return 'memory_paused'
        default:
          return typeof r.hostCode === 'string' ? r.hostCode : undefined
      }
    case 'subcommandResults': {
      if (!(r.reasons instanceof Map)) return undefined
      let first: string | undefined
      for (const entry of r.reasons.values()) {
        const code = extractDecisionReasonCode(entry.decisionReason)
        if (code === 'outside_reads_blocked') return code
        first ??= code
      }
      return first
    }
    default:
      return undefined
  }
}

export function isAutoModeNoVerdictDenialResult(result: {
  behavior?: unknown
  decisionReason?: unknown
  endsTurn?: unknown
}): boolean {
  if (result.behavior !== 'deny') return false
  const code = extractDecisionReasonCode(result.decisionReason)
  if (
    code !== undefined &&
    (AUTO_MODE_NO_CHECK_HOST_CODES.has(code) ||
      code.startsWith('auto_mode_stop_'))
  ) {
    return true
  }
  if (
    result.endsTurn === true &&
    result.decisionReason &&
    typeof result.decisionReason === 'object'
  ) {
    const r = result.decisionReason as { type?: unknown; noVerdict?: unknown }
    if (r.type === 'classifier' && r.noVerdict === true) {
      return true
    }
  }
  return false
}

type TrackedCanUseToolController = {
  wrappedCanUseTool: CanUseToolFn
  getAutoModeNoVerdictStopMessage: () => string | undefined
  drainPendingPermissionDeniedEvents: () => SDKMessage[]
}

/**
 * Wrap `canUseTool` to enforce `#1640` shell directory pin/hold checks,
 * track permission denials with `decision_reason_code` (`#1492`), capture
 * auto-mode no-verdict stops, and queue pre-ask `system/permission_denied`
 * wire frames.
 */
export function createTrackedCanUseTool(params: {
  canUseTool: CanUseToolFn
  sessionKey: object
  permissionDenials: SDKPermissionDenial[]
}): TrackedCanUseToolController {
  const { canUseTool, sessionKey, permissionDenials } = params
  let autoModeNoVerdictStopMessage: string | undefined
  const pendingPermissionDeniedEvents: SDKMessage[] = []

  const wrappedCanUseTool: CanUseToolFn = async (
    tool,
    input,
    toolUseContext,
    assistantMessage,
    toolUseID,
    forceDecision,
  ) => {
    const isShellTool = tool.name === 'Bash' || tool.name === 'PowerShell'
    if (isShellTool) {
      const priorChecked = getPermissionCheckedCwd(sessionKey, toolUseID)
      const isPinned =
        missingWorkingDirectoryPins.get(sessionKey)?.pinned === true
      if (isPinned || priorChecked !== undefined) {
        const hold = checkCallDirectoryHold({
          cwd: getCwd(),
          checkedPhysicalCwd: priorChecked,
          sessionKey,
        })
        if (!hold.ok) {
          const denial = {
            behavior: 'deny' as const,
            message: hold.message,
            decisionReason: {
              type: 'other' as const,
              reason: hold.message,
            },
          }
          permissionDenials.push({
            type: 'permission_denial',
            tool_name: sdkCompatToolName(tool.name),
            tool_use_id: toolUseID,
            tool_input: input,
            decision_reason_type: 'other',
          })
          return denial
        }
      }
    }

    const result = await canUseTool(
      tool,
      input,
      toolUseContext,
      assistantMessage,
      toolUseID,
      forceDecision,
    )

    if (result.behavior === 'allow' && isShellTool) {
      recordPermissionCheckedCwd(sessionKey, toolUseID, getCwd())
    }

    // Track denials for SDK reporting (including decision_reason_code for #1492)
    if (result.behavior !== 'allow') {
      const resRec = result as {
        behavior: string
        message?: string
        decisionReason?: unknown
        decideLocation?: string
        invalidInput?: boolean
        endsTurn?: boolean
      }
      const decisionReasonType = extractDecisionReasonType(
        resRec.decisionReason,
      )
      const decisionReasonCode = extractDecisionReasonCode(
        resRec.decisionReason,
      )
      permissionDenials.push({
        type: 'permission_denial',
        tool_name: sdkCompatToolName(tool.name),
        tool_use_id: toolUseID,
        tool_input: input,
        ...(decisionReasonType !== undefined
          ? { decision_reason_type: decisionReasonType }
          : {}),
        ...(decisionReasonCode !== undefined
          ? { decision_reason_code: decisionReasonCode }
          : {}),
      })

      if (isAutoModeNoVerdictDenialResult(resRec)) {
        const reasonText =
          resRec.decisionReason &&
          typeof resRec.decisionReason === 'object' &&
          'reason' in resRec.decisionReason &&
          typeof (resRec.decisionReason as { reason?: unknown }).reason ===
            'string'
            ? (resRec.decisionReason as { reason: string }).reason
            : undefined
        autoModeNoVerdictStopMessage =
          resRec.message ||
          reasonText ||
          'Auto mode unavailable \u2014 stopped after repeated responses with no safety verdict'
      }

      if (
        resRec.behavior === 'deny' &&
        resRec.decideLocation === 'pre-ask' &&
        resRec.invalidInput !== true
      ) {
        const humanReason =
          resRec.decisionReason &&
          typeof resRec.decisionReason === 'object' &&
          'reason' in resRec.decisionReason &&
          typeof (resRec.decisionReason as { reason?: unknown }).reason ===
            'string'
            ? (resRec.decisionReason as { reason: string }).reason
            : undefined
        pendingPermissionDeniedEvents.push({
          type: 'system',
          subtype: 'permission_denied',
          tool_name: tool.name,
          tool_use_id: toolUseID,
          ...(toolUseContext.agentId !== undefined
            ? { agent_id: toolUseContext.agentId }
            : {}),
          ...(decisionReasonType !== undefined
            ? { decision_reason_type: decisionReasonType }
            : {}),
          ...(decisionReasonCode !== undefined
            ? { decision_reason_code: decisionReasonCode }
            : {}),
          ...(humanReason !== undefined
            ? { decision_reason: humanReason }
            : {}),
          message: resRec.message ?? '',
          session_id: getSessionId(),
          uuid: randomUUID(),
        } as unknown as SDKMessage)
      }
    }

    return result
  }

  return {
    wrappedCanUseTool,
    getAutoModeNoVerdictStopMessage: () => autoModeNoVerdictStopMessage,
    drainPendingPermissionDeniedEvents: () =>
      pendingPermissionDeniedEvents.splice(0),
  }
}

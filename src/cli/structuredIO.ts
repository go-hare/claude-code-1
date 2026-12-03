import { feature } from 'bun:bundle'
import {
  recordSandboxStateAtHookRewrite,
  shouldUseSandbox,
} from 'src/tools/BashTool/shouldUseSandbox.js'
import { BASH_TOOL_NAME } from 'src/tools/BashTool/toolName.js'
import { POWERSHELL_TOOL_NAME } from 'src/tools/PowerShellTool/toolName.js'
import type { ElicitResult, JSONRPCMessage } from 'src/services/mcp/types.js'
import { randomUUID } from 'crypto'
import type { AssistantMessage } from 'src//types/message.js'
import type {
  HookInput,
  HookJSONOutput,
  PermissionUpdate as SDKPermissionUpdate,
  SDKMessage,
  SDKUserMessage,
} from 'src/entrypoints/agentSdkTypes.js'
import {
  SDKControlElicitationResponseSchema,
  SDKControlHostAuthTokenRefreshResponseSchema,
  SDKControlOauthTokenRefreshResponseSchema,
  SDKControlRequestUserDialogResponseSchema,
  SDKControlUiPromptReadResponseSchema,
} from 'src/entrypoints/sdk/controlSchemas.js'
import { DEFAULT_SDK_AUTH_REFRESH_CONTROL_TIMEOUT_MS } from 'src/utils/residualFinalEnvGates.js'
import {
  buildUserDialogRequiresActionDetails,
  resolveUserDialogParkTimeoutMs,
  type UserDialogResponse,
} from 'src/utils/userDialog.js'
import type {
  SDKControlCancelRequest,
  SDKControlRequest,
  SDKControlResponse,
  StdinMessage,
  StdoutMessage,
} from 'src/entrypoints/sdk/controlTypes.js'
import type { PermissionUpdate as InternalPermissionUpdate } from 'src/types/permissions.js'
import type { CanUseToolFn } from 'src/hooks/useCanUseTool.js'
import type { Tool, ToolUseContext } from 'src/Tool.js'
import type { HookCallback } from 'src/types/hooks.js'
import { hookJSONOutputSchema } from 'src/utils/hooks/hookSchemas.js'
import { createCombinedAbortSignal } from 'src/utils/combinedAbortSignal.js'
import { stampIdLessAssistantEntry } from 'src/utils/conversationRecovery.js'
import { logForDebugging } from 'src/utils/debug.js'
import { logForDiagnosticsNoPII } from 'src/utils/diagLogs.js'
import {
  getCurrentStructuredIO as getCurrentStructuredIOState,
  SANDBOX_NETWORK_ACCESS_TOOL_NAME,
  setCurrentStructuredIO as setCurrentStructuredIOState,
  type StructuredIOHandle,
} from 'src/utils/structuredIOState.js'
import {
  AbortError,
  ControlStreamClosedError,
  isAbortError,
} from 'src/utils/errors.js'
import {
  type Output as PermissionToolOutput,
  permissionPromptToolResultToPermissionDecision,
  outputSchema as permissionToolOutputSchema,
} from 'src/utils/permissions/PermissionPromptToolResultSchema.js'
import {
  canUseToolAbortedDenyReason,
  canUseToolInvalidResultDenyReason,
  canUseToolRequestFailedDenyReason,
  PERMISSION_RESULT_SHAPE_HINT,
  permissionStreamClosedDenyReason,
  TOOL_PERMISSION_STREAM_CLOSED_REASON,
} from 'src/utils/permissions/permissionDecisionReasons.js'
import type {
  PermissionDecision,
  PermissionDecisionReason,
} from 'src/utils/permissions/PermissionResult.js'
import {
  accountMemoryHookRewriteDenied,
  didAccountMemoryHookRewriteInput,
} from 'src/utils/hooks/toolCallManagedPass.js'
import {
  checkRuleBasedPermissions,
  hasPermissionsToUseTool,
  isCoworkCloudAutoHookAllowBlocked,
  isEvalConfined,
  stripWholeToolGrantsForAsk,
} from 'src/utils/permissions/permissions.js'
import { writeToStdout } from 'src/utils/process.js'

const RULE_OFFER_VERIFIED_TOOLS = new Set(['Bash', 'PowerShell'])
const MAX_VERIFIED_SUGGESTION_RULES = 20

/**
 * Official 2.1.325 #2357 (SEA `fn` / `ln` @309053000):
 * Before offering `permission_suggestions` ("Always allow") to Desktop, IDE,
 * and SDK hosts for a Bash/PowerShell ask, verify that applying those
 * `addRules` allow suggestions alone would actually allow the command on
 * re-check. If not (e.g. a safety check, compound command, or ask rule still
 * blocks it), withhold the rule suggestions so hosts do not offer a misleading
 * "Always allow" option.
 */
export async function filterEffectiveHostAlwaysAllowSuggestions(
  tool: Tool,
  input: Record<string, unknown>,
  suggestions: InternalPermissionUpdate[] | undefined,
  toolUseContext: ToolUseContext,
): Promise<InternalPermissionUpdate[] | undefined> {
  if (!RULE_OFFER_VERIFIED_TOOLS.has(tool.name) || !suggestions?.length) {
    return suggestions
  }
  if (suggestions.some(s => s.type !== 'addRules')) {
    return suggestions
  }
  const allRules = suggestions.flatMap(s =>
    s.type === 'addRules' ? s.rules : [],
  )
  if (allRules.every(r => r.toolName === 'Read')) {
    return suggestions
  }
  if (allRules.length > MAX_VERIFIED_SUGGESTION_RULES) {
    return undefined
  }
  try {
    const parsedInput = tool.inputSchema.parse(input)
    const simulatedContext: ToolUseContext = {
      ...toolUseContext,
      toolUseId: undefined,
      getAppState() {
        const appState = toolUseContext.getAppState()
        return {
          ...appState,
          toolPermissionContext: applyPermissionUpdates(
            appState.toolPermissionContext,
            suggestions,
          ),
        }
      },
    }
    const recheck = await tool.checkPermissions(parsedInput, simulatedContext)
    if (recheck.behavior === 'allow') {
      return suggestions
    }
    return undefined
  } catch {
    return undefined
  }
}
import { jsonStringify } from 'src/utils/slowOperations.js'
import { z } from 'zod/v4'
import { notifyCommandLifecycle } from '../utils/commandLifecycle.js'
import { normalizeControlMessageKeys } from '../utils/controlMessageCompat.js'
import { executePermissionRequestHooks } from '../utils/hooks.js'
import {
  applyPermissionUpdates,
  persistPermissionUpdates,
} from '../utils/permissions/PermissionUpdate.js'
import {
  notifyNestedPromptBlocking,
  notifyNestedPromptUnblocking,
  notifySessionStateChanged,
  republishPendingAction,
  reteeWaitingOnUser,
  type RequiresActionDetails,
  type RestoredWorkerState,
} from '../utils/sessionState.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { jsonParse } from '../utils/slowOperations.js'
import { Stream } from '../utils/stream.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { ndjsonSafeStringify } from './ndjsonSafeStringify.js'

/** densable TM0 — keys allowed on a plain nested-user unwrap envelope. */
const PLAIN_NESTED_USER_KEYS = new Set([
  'type',
  'message',
  'uuid',
  'session_id',
  'parent_tool_use_id',
  'timestamp',
])

type NestedUserRepairOutcome =
  | 'dropped'
  | 'unwrap_refused'
  | 'repair_disabled'
  | 'repaired'

type NestedUserUnwrap = {
  inner: { role: 'user'; content: string | unknown[] }
  plain: boolean
}

/** densable wM0 — envelope entry is a known SDK user-message field (or default flag). */
function isPlainNestedUserEntry([key, value]: [string, unknown]): boolean {
  return (
    PLAIN_NESTED_USER_KEYS.has(key) ||
    (key === 'isSynthetic' && value === false) ||
    (key === 'shouldQuery' && value === true)
  )
}

/**
 * densable EM0 — one-level unwrap of `{message:{role:"user",content}}` nested
 * inside the user-message payload. Returns undefined when the shape is not
 * a nested user envelope.
 */
export function tryUnwrapNestedUserMessage(
  payload: unknown,
): NestedUserUnwrap | undefined {
  if (
    typeof payload !== 'object' ||
    payload === null ||
    !('message' in payload)
  ) {
    return undefined
  }
  const inner = (payload as { message: unknown }).message
  if (
    typeof inner !== 'object' ||
    inner === null ||
    !('role' in inner) ||
    (inner as { role: unknown }).role !== 'user' ||
    !('content' in inner)
  ) {
    return undefined
  }
  const content = (inner as { content: unknown }).content
  if (typeof content !== 'string' && !Array.isArray(content)) {
    return undefined
  }
  const rec = payload as Record<string, unknown>
  const plain =
    (!('type' in rec) || rec.type === 'user') &&
    Object.entries(rec).every(isPlainNestedUserEntry)
  return {
    inner: inner as { role: 'user'; content: string | unknown[] },
    plain,
  }
}

export { SANDBOX_NETWORK_ACCESS_TOOL_NAME } from 'src/utils/structuredIOState.js'

function serializeDecisionReason(
  reason: PermissionDecisionReason | undefined,
): string | undefined {
  if (!reason) {
    return undefined
  }

  if (
    (feature('BASH_CLASSIFIER') || feature('TRANSCRIPT_CLASSIFIER')) &&
    reason.type === 'classifier'
  ) {
    return reason.reason
  }
  switch (reason.type) {
    case 'rule':
    case 'mode':
    case 'subcommandResults':
    case 'permissionPromptTool':
      return undefined
    case 'hook':
    case 'asyncAgent':
    case 'sandboxOverride':
    case 'workingDir':
    case 'safetyCheck':
    case 'other':
      return reason.reason
  }
}

function buildRequiresActionDetails(
  tool: Tool,
  input: Record<string, unknown>,
  toolUseID: string,
  requestId: string,
): RequiresActionDetails {
  // Per-tool summary methods may throw on malformed input; permission
  // handling must not break because of a bad description.
  let description: string
  try {
    description =
      tool.getActivityDescription?.(input) ??
      tool.getToolUseSummary?.(input) ??
      tool.userFacingName(input)
  } catch {
    description = tool.name
  }
  return {
    tool_name: tool.name,
    action_description: description,
    tool_use_id: toolUseID,
    request_id: requestId,
    input,
  }
}

type PendingRequest<T> = {
  resolve: (result: T) => void
  reject: (error: unknown) => void
  schema?: z.Schema
  request: SDKControlRequest
  holdHostOnlyWait?: () => void
  endHostOnlyWait?: () => void
}

const HOST_PROMPT_OPEN_DEFAULT_TIMEOUT_MS = 90_000

/**
 * Official 2.1.332 (#20 `Jxs` in `chunk-2vkazhey.js`): debounced refcount
 * tracker for dialogs / MCP elicitations waiting exclusively on the host
 * (desktop app, VS Code, or Agent SDK) while a Remote Control bridge is
 * attached. Reports blocking dialog after 1s hold and clears after 500ms
 * release so brief transitions do not flicker Remote Control status.
 */
export class HostOnlyWaitTracker {
  private onEnter?: () => () => void
  private count = 0
  private leave?: () => void
  private timer?: ReturnType<typeof setTimeout>

  constructor(
    private readonly enterDelayMs = 1000,
    private readonly leaveDelayMs = 500,
  ) {}

  connect(onEnter: () => () => void): void {
    this.teardown()
    this.onEnter = onEnter
    this.sync()
  }

  disconnect(): void {
    this.onEnter = undefined
    this.teardown()
  }

  get activeHoldCount(): number {
    return this.count
  }

  hold(): () => void {
    this.count += 1
    this.sync()
    let active = true
    return () => {
      if (!active) return
      active = false
      this.count -= 1
      this.sync()
    }
  }

  private sync(): void {
    const want = this.count > 0 && this.onEnter !== undefined
    if (want === (this.leave !== undefined)) {
      if (this.timer !== undefined) {
        clearTimeout(this.timer)
        this.timer = undefined
      }
      return
    }
    if (this.timer !== undefined) return
    const t = setTimeout(
      () => {
        this.timer = undefined
        const enter = this.onEnter
        if (enter !== undefined && this.count > 0) {
          this.leave ??= enter()
          return
        }
        this.teardown()
      },
      want ? this.enterDelayMs : this.leaveDelayMs,
    )
    t.unref?.()
    this.timer = t
  }

  private teardown(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.leave?.()
    this.leave = undefined
  }
}

/**
 * Provides a structured way to read and write SDK messages from stdio,
 * capturing the SDK protocol.
 */
// Maximum number of resolved tool_use IDs to track. Once exceeded, the oldest
// entry is evicted. This bounds memory in very long sessions while keeping
// enough history to catch duplicate control_response deliveries.
const MAX_RESOLVED_TOOL_USE_IDS = 1000

/** densable `_e` — host wait for a non-request SDK MCP message. */
export const SDK_MCP_NON_REQUEST_TIMEOUT_MS = 70_000

/**
 * densable `rot` — true when the message is a JSON-RPC request
 * (`method` present and `id` present and not null). Those do not get the
 * 70s host timer.
 */
export function isJsonRpcRequestMessage(message: JSONRPCMessage): boolean {
  if (typeof message !== 'object' || message === null) return false
  if (!('method' in message) || !('id' in message)) return false
  return message.id !== null
}

/** densable `r` for the live headless stream. prompt.read sends through it. */
export function setCurrentStructuredIO(io: StructuredIO | undefined): void {
  setCurrentStructuredIOState(io)
}

export function getCurrentStructuredIO(): StructuredIO | undefined {
  return getCurrentStructuredIOState() as StructuredIO | undefined
}

/**
 * Official 2.1.332 (#95 `re(e)` in `chunk-a43smy83.js`): for large `initialize`
 * JSON lines (>= 32 KiB) with sparse non-ASCII characters (<= 1.5625% UTF-8
 * expansion), escape non-latin1 code units as `\uXXXX` and convert to a latin1
 * 8-bit string before `JSON.parse` so JSC/Bun avoids 2-byte UTF-16 string
 * doubling at the start of `claude -p` / SDK-hosted conversations.
 */
export function compactLargeInitializeLine(line: string): string {
  if (
    line.length < 32768 ||
    !line.slice(0, 256).includes('"subtype":"initialize"')
  ) {
    return line
  }
  const extraUtf8Bytes = Buffer.byteLength(line, 'utf8') - line.length
  if (extraUtf8Bytes === 0 || extraUtf8Bytes > line.length * 0.015625) {
    return line
  }
  try {
    let hasOddEscape = false
    const escaped = line.replace(/[^\0-\xff]/g, (ch, offset: number) => {
      let backslashes = 0
      while (line.charCodeAt(offset - 1 - backslashes) === 92) {
        backslashes++
      }
      hasOddEscape ||= backslashes % 2 === 1
      return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
    })
    return hasOddEscape
      ? line
      : Buffer.from(escaped, 'latin1').toString('latin1')
  } catch {
    return line
  }
}

/**
 * Official 2.1.334 (`chunk-xa7frv11.js` `jzn` / `USr`, #20):
 * Dialog kinds handled on Remote Control vs exclusively on the SDK host.
 * `USr(kind)` returns true if `kind` can be forwarded to Remote Control
 * (either supported on remote_control or not an sdk_host-only kind).
 */
const REMOTE_CONTROL_SUPPORTED_DIALOG_KINDS = new Set([
  'refusal_fallback_prompt',
  'fable_overage_consent_prompt',
])

const SDK_HOST_ONLY_DIALOG_KINDS = new Set([
  'auto_mode_server_fallback',
  'enum_prompt',
  'send_to_project_remote_control_offer',
])

export function isDialogKindForwardableToRemoteControl(
  dialogKind: string,
): boolean {
  if (REMOTE_CONTROL_SUPPORTED_DIALOG_KINDS.has(dialogKind)) return true
  return !SDK_HOST_ONLY_DIALOG_KINDS.has(dialogKind)
}

export class StructuredIO implements StructuredIOHandle {
  readonly structuredInput: AsyncGenerator<
    StdinMessage | SDKControlCancelRequest | SDKMessage
  >
  private readonly pendingRequests = new Map<string, PendingRequest<unknown>>()
  /** Official 2.1.328 (#673): tools with pending `can_use_tool` parks when input closed. */
  private readonly streamClosedPendingPermissionTools = new Set<string>()
  /**
   * densable `L` with `holdAtDeadline`. The first deadline already returned
   * timed_out. The same request stays so a late answer can be classified
   * without replacing that result.
   */
  private readonly heldRequests = new Map<
    string,
    {
      heldAt: number
      late: Promise<Record<string, unknown>>
      resolveLate: (body: Record<string, unknown>) => void
      /** densable `ft`: queued, in_flight, or delivered. */
      delivery: 'queued' | 'in_flight' | 'delivered'
    }
  >()
  /** densable `ft`, sampled at enqueue. `accepted` promotes in_flight. */
  private readonly remoteDelivery = new Map<
    string,
    'queued' | 'in_flight' | 'delivered'
  >()
  /**
   * densable `D` in `W`. An `outcome_of` answer marked `sender_below_floor`
   * is held until the deadline, then used instead of timed_out.
   */
  private readonly belowFloorAnswers = new Map<
    string,
    Record<string, unknown>
  >()

  // CCR worker GET {external, internal}; null when the transport
  // doesn't restore. Assigned by RemoteIO.
  restoredWorkerState: Promise<RestoredWorkerState> = Promise.resolve(null)

  private inputClosed = false
  private unexpectedResponseCallback?: (
    response: SDKControlResponse,
  ) => Promise<void>

  // Tracks tool_use IDs that have been resolved through the normal permission
  // flow (or aborted by a hook). When a duplicate control_response arrives
  // after the original was already handled, this Set prevents the orphan
  // handler from re-processing it — which would push duplicate assistant
  // messages into mutableMessages and cause a 400 "tool_use ids must be unique"
  // error from the API.
  private readonly resolvedToolUseIds = new Set<string>()
  private prependedLines: string[] = []
  private onControlRequestSent?: (
    request: SDKControlRequest,
  ) => boolean | undefined
  private onControlRequestResolved?: (requestId: string) => void

  /**
   * Official 2.1.332 (#20): refcount tracker for dialogs / elicitations parked
   * exclusively on the host (Desktop, VS Code, Agent SDK) so Remote Control
   * does not falsely display the session as running while waiting on the host.
   */
  readonly hostOnlyWait = new HostOnlyWaitTracker()
  private endHostPromptWait?: () => void
  private hostPromptLapse?: ReturnType<typeof setTimeout>

  /**
   * Official onUserDialogParked — fired when a request_user_dialog parks
   * requires_action details for host UIs.
   */
  onUserDialogParked?: (details: RequiresActionDetails) => void

  /**
   * Official publishedPendingActionDetails — request_id → details for
   * concurrent parks; republishSurvivingPendingAction re-emits survivors.
   */
  private readonly publishedPendingActionDetails = new Map<
    string,
    RequiresActionDetails
  >()

  /**
   * Official timedOutUserDialogs — request_ids cancelled by W1n timer so
   * finally does not reteeWaitingOnUser for the timed-out park.
   */
  private readonly timedOutUserDialogs = new Map<
    string,
    { dialogKind: string; timedOutAt: number }
  >()

  // sendRequest() and print.ts both enqueue here; the drain loop is the
  // only writer. Prevents control_request from overtaking queued stream_events.
  readonly outbound = new Stream<StdoutMessage>()

  constructor(
    private readonly input: AsyncIterable<string>,
    private readonly replayUserMessages?: boolean,
  ) {
    this.input = input
    this.structuredInput = this.read()
  }

  /**
   * densable YPo.isRemoteTransport — false on local StructuredIO; RemoteIO
   * overrides to true. Remote transports drop/repair malformed frames instead
   * of process.exit.
   */
  isRemoteTransport(): boolean {
    return false
  }

  /**
   * densable retireDroppedFrame — close command_lifecycle for a dropped inbound
   * uuid so the host does not wait on a frame that will never yield.
   */
  private retireDroppedFrame(uuid: unknown): void {
    if (typeof uuid === 'string' && uuid.length > 0) {
      notifyCommandLifecycle(uuid, 'completed')
    }
  }

  /**
   * Records a tool_use ID as resolved so that late/duplicate control_response
   * messages for the same tool are ignored by the orphan handler.
   */
  private trackResolvedToolUseId(request: SDKControlRequest): void {
    const inner = request.request as { subtype?: string; tool_use_id?: string }
    if (inner.subtype === 'can_use_tool') {
      this.resolvedToolUseIds.add(inner.tool_use_id as string)
      if (this.resolvedToolUseIds.size > MAX_RESOLVED_TOOL_USE_IDS) {
        // Evict the oldest entry (Sets iterate in insertion order)
        const first = this.resolvedToolUseIds.values().next().value
        if (first !== undefined) {
          this.resolvedToolUseIds.delete(first)
        }
      }
    }
  }

  /** Flush pending internal events. No-op for non-remote IO. Overridden by RemoteIO. */
  flushInternalEvents(): Promise<void> {
    return Promise.resolve()
  }

  /** Internal-event queue depth. Overridden by RemoteIO; zero otherwise. */
  get internalEventsPending(): number {
    return 0
  }

  /**
   * Queue a user turn to be yielded before the next message from this.input.
   * Works before iteration starts and mid-stream — read() re-checks
   * prependedLines between each yielded message.
   */
  prependUserMessage(content: string): void {
    this.prependedLines.push(
      jsonStringify({
        type: 'user',
        content,
        uuid: '',
        session_id: '',
        message: { role: 'user', content },
        parent_tool_use_id: null,
      } satisfies SDKUserMessage) + '\n',
    )
  }

  private async *read() {
    let content = ''

    // Called once before for-await (an empty this.input otherwise skips the
    // loop body entirely), then again per block. prependedLines re-check is
    // inside the while so a prepend pushed between two messages in the SAME
    // block still lands first.
    const splitAndProcess = async function* (this: StructuredIO) {
      for (;;) {
        if (this.prependedLines.length > 0) {
          content = this.prependedLines.join('') + content
          this.prependedLines = []
        }
        const newline = content.indexOf('\n')
        if (newline === -1) break
        const line = content.slice(0, newline)
        content = content.slice(newline + 1)
        const message = await this.processLine(line)
        if (message) {
          logForDiagnosticsNoPII('info', 'cli_stdin_message_parsed', {
            type: message.type,
          })
          yield message
        }
      }
    }.bind(this)

    yield* splitAndProcess()

    for await (const block of this.input) {
      content += block
      yield* splitAndProcess()
    }
    if (content) {
      const message = await this.processLine(content)
      if (message) {
        yield message
      }
    }
    this.inputClosed = true
    for (const request of this.pendingRequests.values()) {
      const inner = request.request.request as {
        subtype?: string
        tool_name?: string
      }
      if (
        inner.subtype === 'can_use_tool' &&
        typeof inner.tool_name === 'string'
      ) {
        this.streamClosedPendingPermissionTools.add(inner.tool_name)
      }
      // densable jS: stream closed ≠ user interrupt — telemetry maps to config
      // (permissionStreamClosed), not user_reject / user_abort.
      request.reject(
        new ControlStreamClosedError(TOOL_PERMISSION_STREAM_CLOSED_REASON),
      )
    }
  }

  getPendingPermissionRequests() {
    return Array.from(this.pendingRequests.values())
      .map(entry => entry.request)
      .filter(
        pr => (pr.request as { subtype?: string }).subtype === 'can_use_tool',
      )
  }

  /**
   * Official 2.1.328 (#673): return true when a `can_use_tool` permission
   * request for `toolName` (e.g. `'AskUserQuestion'`) is currently pending, or
   * was still pending when the input stream closed.
   */
  hasPendingPermissionForTool(toolName: string): boolean {
    if (this.streamClosedPendingPermissionTools.has(toolName)) {
      return true
    }
    return this.getPendingPermissionRequests().some(
      pr => (pr.request as { tool_name?: string }).tool_name === toolName,
    )
  }

  /**
   * Official getPendingUserDialogRequests — pending request_user_dialog parks.
   */
  getPendingUserDialogRequests() {
    return Array.from(this.pendingRequests.values())
      .map(entry => entry.request)
      .filter(
        pr =>
          (pr.request as { subtype?: string }).subtype ===
          'request_user_dialog',
      )
  }

  /**
   * Official 2.1.332 (#66): return the first still-pending permission/dialog
   * prompt details so `heldRequiresActionProvider` keeps `requires_action`
   * sticky across background task reports.
   */
  getFirstPendingActionDetails(): RequiresActionDetails | undefined {
    for (const [requestId, details] of this.publishedPendingActionDetails) {
      if (this.pendingRequests.has(requestId)) {
        return details
      }
    }
    return undefined
  }

  /**
   * Official republishSurvivingPendingAction — after one park resolves, re-emit
   * the remaining pending_action so host UIs stay blocked on the survivor.
   */
  republishSurvivingPendingAction(): void {
    const survivor = this.getFirstPendingActionDetails()
    if (!survivor) return
    republishPendingAction(survivor)
  }

  /**
   * Official cancelPendingUserDialogs — cancel all parks of a given dialog_kind
   * with reason telemetry (queued_at_park, etc.).
   */
  cancelPendingUserDialogs(dialogKind: string, _reason: string): number {
    let cancelled = 0
    for (const { request } of Array.from(this.pendingRequests.values())) {
      const inner = request.request as {
        subtype?: string
        dialog_kind?: string
      }
      if (
        inner.subtype !== 'request_user_dialog' ||
        inner.dialog_kind !== dialogKind
      ) {
        continue
      }
      this.injectControlResponse({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request.request_id,
          response: { behavior: 'cancelled' },
        },
      })
      cancelled += 1
    }
    return cancelled
  }

  setUnexpectedResponseCallback(
    callback: (response: SDKControlResponse) => Promise<void>,
  ): void {
    this.unexpectedResponseCallback = callback
  }

  /**
   * Official ignoresErrorShapedDialogResponse — error control_response for a
   * parked request_user_dialog is not a human choice; keep the dialog parked.
   */
  ignoresErrorShapedDialogResponse(
    pending: PendingRequest<unknown>,
    responseInner: {
      subtype?: string
      request_id?: string
      error?: string
    },
  ): boolean {
    if (responseInner.subtype !== 'error') return false
    const subtype = (pending.request.request as { subtype?: string }).subtype
    if (subtype !== 'request_user_dialog') return false
    logForDebugging(
      `Ignoring error-shaped control_response for parked request_user_dialog request_id=${responseInner.request_id} — not a human choice; dialog stays parked (error: ${responseInner.error ?? ''})`,
    )
    return true
  }

  /**
   * Inject a control_response message to resolve a pending permission request.
   * Used by the bridge to feed permission responses from claude.ai into the
   * SDK permission flow.
   *
   * Also sends a control_cancel_request to the SDK consumer so its canUseTool
   * callback is aborted via the signal — otherwise the callback hangs.
   */
  injectControlResponse(response: SDKControlResponse): void {
    const responseInner = response.response as
      | {
          request_id?: string
          subtype?: string
          error?: string
          response?: unknown
        }
      | undefined
    const requestId = responseInner?.request_id
    if (!requestId) return
    const request = this.pendingRequests.get(requestId as string)
    if (!request) return
    if (this.ignoresErrorShapedDialogResponse(request, responseInner)) {
      return
    }
    this.trackResolvedToolUseId(request.request)
    this.pendingRequests.delete(requestId as string)
    // Cancel the SDK consumer's canUseTool callback — the bridge won.
    void this.write({
      type: 'control_cancel_request',
      request_id: requestId,
    })
    if (responseInner.subtype === 'error') {
      request.reject(new Error(responseInner.error as string))
    } else {
      const result = responseInner.response
      if (request.schema) {
        try {
          request.resolve(request.schema.parse(result))
        } catch (error) {
          request.reject(error)
        }
      } else {
        request.resolve({})
      }
    }
  }

  /**
   * Register a callback invoked whenever a can_use_tool control_request
   * is written to stdout. Used by the bridge to forward permission
   * requests to claude.ai.
   */
  setOnControlRequestSent(
    callback: ((request: SDKControlRequest) => boolean | undefined) | undefined,
  ): void {
    this.onControlRequestSent = callback
  }

  /**
   * Register a callback invoked when a can_use_tool control_response arrives
   * from the SDK consumer (via stdin). Used by the bridge to cancel the
   * stale permission prompt on claude.ai when the SDK consumer wins the race.
   */
  setOnControlRequestResolved(
    callback: ((requestId: string) => void) | undefined,
  ): void {
    this.onControlRequestResolved = callback
  }

  /** Official 2.1.332 (#20): mark a pending request as waiting on host UI only. */
  holdHostOnlyWait(requestId: string): void {
    this.pendingRequests.get(requestId)?.holdHostOnlyWait?.()
  }

  /** Official 2.1.332 (#20): release a host-only wait hold for a pending request. */
  endHostOnlyWait(requestId: string): void {
    this.pendingRequests.get(requestId)?.endHostOnlyWait?.()
  }

  /**
   * Official 2.1.332 (#20 `setHostPromptOpen`): called on inbound
   * `set_host_prompt_open` control request when Desktop/VS Code/SDK opens or
   * closes a host-only dialog. Auto-clears after `timeoutMs` (default 90s).
   */
  setHostPromptOpen(
    open: boolean,
    timeoutMs: number = HOST_PROMPT_OPEN_DEFAULT_TIMEOUT_MS,
  ): void {
    if (this.hostPromptLapse !== undefined) {
      clearTimeout(this.hostPromptLapse)
      this.hostPromptLapse = undefined
    }
    if (open) {
      this.endHostPromptWait ??= this.hostOnlyWait.hold()
      this.hostPromptLapse = setTimeout(() => {
        this.setHostPromptOpen(false)
      }, timeoutMs)
      this.hostPromptLapse.unref?.()
      return
    }
    this.endHostPromptWait?.()
    this.endHostPromptWait = undefined
  }

  private async processLine(
    line: string,
  ): Promise<StdinMessage | SDKControlCancelRequest | SDKMessage | undefined> {
    // Skip empty lines (e.g. from double newlines in piped stdin)
    if (!line) {
      return undefined
    }
    try {
      const message = normalizeControlMessageKeys(
        jsonParse(compactLargeInitializeLine(line)),
      ) as StdinMessage | SDKControlCancelRequest | SDKMessage
      if (message.type === 'keep_alive') {
        // Silently ignore keep-alive messages
        return undefined
      }
      if (message.type === 'update_environment_variables') {
        // Apply environment variable updates directly to process.env.
        // Used by bridge session runner for auth token refresh
        // (CLAUDE_CODE_SESSION_ACCESS_TOKEN) which must be readable
        // by the REPL process itself, not just child Bash commands.
        const variables = message.variables ?? {}
        const keys = Object.keys(variables)
        for (const [key, value] of Object.entries(variables)) {
          process.env[key] = value
        }
        logForDebugging(
          `[structuredIO] applied update_environment_variables: ${keys.join(', ')}`,
        )
        return undefined
      }
      if (message.type === 'control_response') {
        // Close lifecycle for every control_response, including duplicates
        // and orphans — orphans don't yield to print.ts's main loop, so this
        // is the only path that sees them. uuid is server-injected into the
        // payload.
        const uuid =
          'uuid' in message && typeof message.uuid === 'string'
            ? message.uuid
            : undefined
        if (uuid) {
          notifyCommandLifecycle(uuid, 'completed')
        }
        const resp = message.response as {
          request_id: string
          subtype: string
          response?: Record<string, unknown>
          error?: string
        }
        const request = this.pendingRequests.get(resp.request_id)
        if (!request) {
          // Check if this tool_use was already resolved through the normal
          // permission flow. Duplicate control_response deliveries (e.g. from
          // WebSocket reconnects) arrive after the original was handled, and
          // re-processing them would push duplicate assistant messages into
          // the conversation, causing API 400 errors.
          const responsePayload =
            resp.subtype === 'success' ? resp.response : undefined
          const toolUseID = responsePayload?.toolUseID
          if (
            typeof toolUseID === 'string' &&
            this.resolvedToolUseIds.has(toolUseID)
          ) {
            logForDebugging(
              `Ignoring duplicate control_response for already-resolved toolUseID=${toolUseID} request_id=${resp.request_id}`,
            )
            return undefined
          }
          if (this.unexpectedResponseCallback) {
            await this.unexpectedResponseCallback(
              message as SDKControlResponse & { uuid?: string },
            )
          }
          return undefined // Ignore responses for requests we don't know about
        }
        // Official ignoresErrorShapedDialogResponse — keep request_user_dialog
        // parked on error-shaped responses (not a human choice). Must run
        // before delete so the dialog stays in pendingRequests.
        if (
          resp.subtype === 'error' &&
          this.ignoresErrorShapedDialogResponse(request, {
            subtype: 'error',
            request_id: resp.request_id,
            error: resp.error,
          })
        ) {
          return undefined
        }
        const pendingRequest = request.request.request as {
          subtype?: string
          envelope?: { op?: unknown }
        }
        if (
          pendingRequest.subtype === 'remote_tool_call' &&
          pendingRequest.envelope?.op === 'outcome_of' &&
          resp.subtype === 'success' &&
          resp.response?.sender_below_floor === true
        ) {
          const { sender_below_floor: _mark, ...body } = resp.response
          this.belowFloorAnswers.set(resp.request_id, body)
          logForDebugging(
            `remote tool ${resp.request_id} held a below-floor answer; still waiting`,
          )
          return undefined
        }
        const held = this.heldRequests.get(resp.request_id)
        if (held) {
          this.heldRequests.delete(resp.request_id)
          this.pendingRequests.delete(resp.request_id)
          // densable `late`: the body is classified on the side. It does
          // not resolve the promise that already returned timed_out.
          const body =
            resp.subtype === 'success' && resp.response
              ? resp.response
              : { kind: 'failed', detail: resp.error ?? 'send failed' }
          held.resolveLate(body)
          logForDebugging(
            `remote tool ${resp.request_id} answered after its deadline; the result already returned timed_out`,
          )
          return undefined
        }
        this.trackResolvedToolUseId(request.request)
        this.pendingRequests.delete(resp.request_id)
        // Notify the bridge when the SDK consumer resolves a can_use_tool
        // request, so it can cancel the stale permission prompt on claude.ai.
        if (
          (request.request.request as { subtype?: string }).subtype ===
            'can_use_tool' &&
          this.onControlRequestResolved
        ) {
          this.onControlRequestResolved(resp.request_id)
        }

        if (resp.subtype === 'error') {
          request.reject(new Error(resp.error ?? 'Unknown error'))
          return undefined
        }
        const result = resp.response
        if (request.schema) {
          try {
            request.resolve(request.schema.parse(result))
          } catch (error) {
            request.reject(error)
          }
        } else {
          request.resolve({})
        }
        // Propagate control responses when replay is enabled
        if (this.replayUserMessages) {
          return message
        }
        return undefined
      }
      if (
        message.type !== 'user' &&
        message.type !== 'control_request' &&
        message.type !== 'control_cancel_request' &&
        message.type !== 'assistant' &&
        message.type !== 'system'
      ) {
        logForDebugging(`Ignoring unknown message type: ${message.type}`, {
          level: 'warn',
        })
        this.retireDroppedFrame(
          typeof message === 'object' && message !== null && 'uuid' in message
            ? (message as { uuid?: unknown }).uuid
            : undefined,
        )
        return undefined
      }
      if (message.type === 'control_cancel_request') {
        return typeof (message as { request_id?: unknown }).request_id ===
          'string'
          ? (message as SDKControlCancelRequest)
          : undefined
      }
      if (message.type === 'control_request') {
        if (this.isRemoteTransport()) {
          const request = (message as { request?: unknown }).request
          const missing =
            typeof request !== 'object' ||
            request === null ||
            Array.isArray(request)
          if (
            missing ||
            !('subtype' in request) ||
            typeof (request as { subtype?: unknown }).subtype !== 'string'
          ) {
            logEvent('tengu_sdk_malformed_input', {
              message_type:
                'control_request' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              reason: (missing
                ? 'missing_request'
                : 'subtype_not_string') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              transport:
                'remote' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
              outcome:
                'dropped' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            })
            logForDebugging(
              'Dropping control_request: missing request object or non-string subtype',
              { level: 'warn' },
            )
            this.retireDroppedFrame(
              'uuid' in message
                ? (message as { uuid?: unknown }).uuid
                : undefined,
            )
            return undefined
          }
        } else if (!message.request) {
          exitWithMessage(`Error: Missing request on control_request`)
        }
        return message
      }
      if (message.type === 'assistant' || message.type === 'system') {
        if (message.type === 'assistant') {
          return stampIdLessAssistantEntry(message)
        }
        return message
      }
      if (
        (message as { message?: { role?: string } }).message?.role !== 'user'
      ) {
        if (!this.isRemoteTransport()) {
          exitWithMessage(
            `Error: Expected message role 'user', got '${(message as { message?: { role?: string } }).message?.role}'`,
          )
        }
        const unwrap = tryUnwrapNestedUserMessage(
          (message as { message?: unknown }).message,
        )
        const outcome: NestedUserRepairOutcome =
          unwrap === undefined
            ? 'dropped'
            : !unwrap.plain
              ? 'unwrap_refused'
              : isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_NESTED_USER_REPAIR)
                ? 'repair_disabled'
                : 'repaired'
        logEvent('tengu_sdk_malformed_input', {
          message_type:
            'user' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          reason:
            'invalid_message_role' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          transport:
            'remote' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          outcome:
            outcome as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        logForDiagnosticsNoPII('warn', 'cli_malformed_user_message', {
          outcome,
        })
        if (unwrap === undefined || outcome !== 'repaired') {
          const inner = (message as { message?: unknown }).message
          const role =
            inner && typeof inner === 'object' && 'role' in inner
              ? (inner as { role?: unknown }).role
              : undefined
          const got =
            inner === undefined || inner === null
              ? 'no message'
              : typeof inner !== 'object'
                ? 'a non-object message'
                : role === undefined
                  ? 'no role'
                  : `a role of JSON type ${role === null ? 'null' : Array.isArray(role) ? 'array' : typeof role}`
          logForDebugging(
            `Dropping malformed user message (${outcome}): expected message role 'user', got ${got}`,
            { level: 'warn' },
          )
          this.retireDroppedFrame(
            'uuid' in message
              ? (message as { uuid?: unknown }).uuid
              : undefined,
          )
          return undefined
        }
        ;(message as { message: unknown }).message = unwrap.inner
        logForDebugging('Repaired a nested user message (one level)')
      }
      // Official 2.1.334 (#499): a stream-json user message whose `uuid` is
      // null is handled as one without a uuid.
      const userWithMaybeNullUuid = message as SDKMessage & { uuid?: unknown }
      if (userWithMaybeNullUuid.uuid === null) {
        const { uuid: _nullUuid, ...rest } = userWithMaybeNullUuid
        return rest as SDKMessage
      }
      return message
    } catch (error) {
      console.error(`Error parsing streaming input line: ${line}: ${error}`)
      // eslint-disable-next-line custom-rules/no-process-exit
      process.exit(1)
    }
  }

  async write(message: StdoutMessage): Promise<void> {
    writeToStdout(ndjsonSafeStringify(message) + '\n')
  }

  private async sendRequest<Response>(
    request: SDKControlRequest['request'],
    schema: z.Schema,
    signal?: AbortSignal,
    requestId: string = randomUUID(),
    holdMs?: number,
  ): Promise<Response> {
    const message: SDKControlRequest = {
      type: 'control_request',
      request_id: requestId,
      request,
    }
    if (this.inputClosed) {
      throw new Error('Stream closed')
    }
    if (signal?.aborted) {
      throw new Error('Request aborted')
    }
    this.outbound.enqueue(message)
    // densable `ft`. A reader already waiting took it (in_flight). Still in
    // the array means the write has not started (queued).
    const subtype = (request as { subtype?: string }).subtype
    if (subtype === 'remote_tool_call' || subtype === 'remote_tools_probe') {
      this.remoteDelivery.set(
        requestId,
        this.outbound.queued > 0 ? 'queued' : 'in_flight',
      )
    }
    // Official 2.1.332 (#20): track host-only waits for dialogs / elicitations
    // and unforwarded can_use_tool prompts so Remote Control shows waiting
    // instead of running.
    let releaseHostOnlyWait: (() => void) | undefined
    const holdHostOnlyWait = () => {
      releaseHostOnlyWait ??= this.hostOnlyWait.hold()
    }
    const endHostOnlyWait = () => {
      releaseHostOnlyWait?.()
      releaseHostOnlyWait = undefined
    }
    const isInteractiveHostRequest =
      subtype === 'can_use_tool' ||
      subtype === 'elicitation' ||
      subtype === 'request_user_dialog'
    if (
      subtype === 'can_use_tool' &&
      this.onControlRequestSent &&
      this.onControlRequestSent(message) === false
    ) {
      holdHostOnlyWait()
    }
    if (
      isInteractiveHostRequest &&
      subtype !== 'can_use_tool' &&
      !(
        subtype === 'request_user_dialog' &&
        (request as { dialog_kind?: string }).dialog_kind ===
          'send_to_project_remote_control_offer'
      )
    ) {
      holdHostOnlyWait()
    }
    const aborted = () => {
      this.outbound.enqueue({
        type: 'control_cancel_request',
        request_id: requestId,
      })
      // Immediately reject the outstanding promise, without
      // waiting for the host to acknowledge the cancellation.
      const request = this.pendingRequests.get(requestId)
      if (request) {
        // Track the tool_use ID as resolved before rejecting, so that a
        // late response from the host is ignored by the orphan handler.
        this.trackResolvedToolUseId(request.request)
        request.reject(new AbortError())
      }
    }
    if (signal) {
      signal.addEventListener('abort', aborted, {
        once: true,
      })
    }
    let holdTimer: ReturnType<typeof setTimeout> | undefined
    const clearHold = () => {
      if (holdTimer !== undefined) clearTimeout(holdTimer)
      holdTimer = undefined
    }
    // densable holdAtDeadline: the first deadline returns timed_out. The
    // same request stays for one more deadline. A late answer goes to the
    // side callback and is not this result.
    if (holdMs !== undefined) {
      holdTimer = setTimeout(() => {
        const pending = this.pendingRequests.get(requestId)
        if (!pending) return
        let resolveLate: (body: Record<string, unknown>) => void = () => {}
        const late = new Promise<Record<string, unknown>>(resolve => {
          resolveLate = resolve
        })
        // Mark before reject so the finally does not drop the request.
        let delivery = this.remoteDelivery.get(requestId) ?? 'in_flight'
        if (delivery === 'queued' && this.outbound.queued === 0) {
          delivery = 'in_flight'
        }
        this.remoteDelivery.delete(requestId)
        this.heldRequests.set(requestId, {
          heldAt: Date.now(),
          late,
          resolveLate,
          delivery,
        })
        const timeout = new Error('The operation was aborted due to timeout')
        timeout.name = 'TimeoutError'
        pending.reject(timeout)
        // The first timer is cleared once the result returns. This second
        // one must keep running: it is the extra deadline the request stands.
        setTimeout(() => {
          this.pendingRequests.delete(requestId)
          const still = this.heldRequests.get(requestId)
          if (!still) return
          this.heldRequests.delete(requestId)
          // Second deadline with no body. The side wait ends as a deadline.
          still.resolveLate({ kind: 'deadline' })
        }, holdMs)
      }, holdMs)
    }
    try {
      return await new Promise<Response>((resolve, reject) => {
        this.pendingRequests.set(requestId, {
          request: {
            type: 'control_request',
            request_id: requestId,
            request,
          },
          resolve: result => {
            resolve(result as Response)
          },
          reject,
          schema,
          holdHostOnlyWait,
          endHostOnlyWait,
        })
      })
    } finally {
      endHostOnlyWait()
      if (!this.heldRequests.has(requestId)) {
        clearHold()
        this.pendingRequests.delete(requestId)
      }
      if (signal) {
        signal.removeEventListener('abort', aborted)
      }
    }
  }

  createCanUseTool(
    onPermissionPrompt?: (details: RequiresActionDetails) => void,
  ): CanUseToolFn {
    return async (
      tool: Tool,
      input: { [key: string]: unknown },
      toolUseContext: ToolUseContext,
      assistantMessage: AssistantMessage,
      toolUseID: string,
      forceDecision?: PermissionDecision,
    ): Promise<PermissionDecision> => {
      const mainPermissionResult =
        forceDecision ??
        (await hasPermissionsToUseTool(
          tool,
          input,
          toolUseContext,
          assistantMessage,
          toolUseID,
        ))
      // If the tool is allowed or denied, return the result
      if (
        mainPermissionResult.behavior === 'allow' ||
        mainPermissionResult.behavior === 'deny'
      ) {
        return mainPermissionResult
      }

      // Run PermissionRequest hooks in parallel with the SDK permission
      // prompt.  In the terminal CLI, hooks race against the interactive
      // prompt so that e.g. a hook with --delay 20 doesn't block the UI.
      // We need the same behavior here: the SDK host (VS Code, etc.) shows
      // its permission dialog immediately while hooks run in the background.
      // Whichever resolves first wins; the loser is cancelled/ignored.

      // AbortController used to cancel the SDK request if a hook decides first
      const hookAbortController = new AbortController()
      const parentSignal = toolUseContext.abortController.signal
      // Forward parent abort to our local controller
      const onParentAbort = () => hookAbortController.abort()
      parentSignal.addEventListener('abort', onParentAbort, { once: true })

      try {
        // Official 2.1.325 #2357: only offer "Always allow" rule suggestions to
        // Desktop/IDE/SDK hosts when saving them would actually allow the command.
        const effectiveSuggestions =
          await filterEffectiveHostAlwaysAllowSuggestions(
            tool,
            input,
            mainPermissionResult.suggestions,
            toolUseContext,
          )

        // Start the hook evaluation (runs in background)
        const hookPromise = executePermissionRequestHooksForSDK(
          tool.name,
          toolUseID,
          input,
          toolUseContext,
          effectiveSuggestions,
          tool,
          mainPermissionResult.suppressAlwaysAllowRule === true,
        ).then(decision => ({ source: 'hook' as const, decision }))

        // Start the SDK permission prompt immediately (don't wait for hooks)
        const requestId = randomUUID()
        const details = buildRequiresActionDetails(
          tool,
          input,
          toolUseID,
          requestId,
        )
        this.publishedPendingActionDetails.set(requestId, details)
        // Official Imn: nested agent permission parks block waitingOnUser.
        const nestedAgentId = toolUseContext.agentId
        let nestedBlocked = false
        if (nestedAgentId !== undefined) {
          nestedBlocked = true
          notifyNestedPromptBlocking(nestedAgentId)
        }
        onPermissionPrompt?.(details)
        try {
          const sdkPromise = this.sendRequest<PermissionToolOutput>(
            {
              subtype: 'can_use_tool',
              tool_name: tool.name,
              input,
              permission_suggestions: effectiveSuggestions,
              blocked_path: mainPermissionResult.blockedPath,
              decision_reason: serializeDecisionReason(
                mainPermissionResult.decisionReason,
              ),
              tool_use_id: toolUseID,
              agent_id: toolUseContext.agentId,
              // densable 2.1.235 #12 egress — omit when unset (|| void 0).
              suppress_always_allow_rule:
                mainPermissionResult.suppressAlwaysAllowRule || undefined,
            },
            permissionToolOutputSchema(),
            hookAbortController.signal,
            requestId,
          ).then(result => ({ source: 'sdk' as const, result }))

          // Race: hook completion vs SDK prompt response.
          // The hook promise always resolves (never rejects), returning
          // undefined if no hook made a decision.
          const winner = await Promise.race([hookPromise, sdkPromise])

          if (winner.source === 'hook') {
            if (winner.decision) {
              // Hook decided — abort the pending SDK request.
              // Suppress the expected AbortError rejection from sdkPromise.
              sdkPromise.catch(() => {})
              hookAbortController.abort()
              return winner.decision
            }
            // Hook passed through (no decision) — wait for the SDK prompt
            const sdkResult = await sdkPromise
            return permissionPromptToolResultToPermissionDecision(
              sdkResult.result,
              tool,
              input,
              toolUseContext,
              {
                askSuppressesAlwaysAllowRule:
                  mainPermissionResult.suppressAlwaysAllowRule === true,
              },
            )
          }

          // SDK prompt responded first — use its result (hook still running
          // in background but its result will be ignored)
          return permissionPromptToolResultToPermissionDecision(
            winner.result,
            tool,
            input,
            toolUseContext,
            {
              askSuppressesAlwaysAllowRule:
                mainPermissionResult.suppressAlwaysAllowRule === true,
            },
          )
        } finally {
          if (nestedBlocked && nestedAgentId !== undefined) {
            notifyNestedPromptUnblocking(nestedAgentId)
          }
          this.publishedPendingActionDetails.delete(requestId)
        }
      } catch (error) {
        // densable createCanUseTool catch — do NOT wrap as permissionPromptTool
        // (that would OTel as user_reject). Classify:
        //   ZodError → canUseToolInvalidResult (config)
        //   ControlStreamClosedError → permissionStreamClosed (config)
        //   AbortError + parent aborted → user_abort
        //   else → canUseToolRequestFailed (config)
        let message = `Tool permission request failed: ${error}`
        let decisionReason: PermissionDecisionReason =
          canUseToolRequestFailedDenyReason
        if (
          error instanceof Error &&
          (error.name === 'ZodError' ||
            // zod v4 may use ZodError class name
            error.constructor?.name === 'ZodError')
        ) {
          logForDebugging(
            `canUseTool returned a schema-invalid permission result for ${tool.name}: ${error.message.slice(0, 2000)}`,
            { level: 'error' },
          )
          message = `The canUseTool callback returned an invalid permission result. ${PERMISSION_RESULT_SHAPE_HINT}`
          decisionReason = canUseToolInvalidResultDenyReason
        } else if (error instanceof ControlStreamClosedError) {
          decisionReason = permissionStreamClosedDenyReason
        } else if (isAbortError(error) && parentSignal.aborted) {
          message = 'Tool permission request aborted'
          decisionReason = canUseToolAbortedDenyReason
        }
        return {
          behavior: 'deny',
          message,
          toolUseID,
          decisionReason,
        }
      } finally {
        // Only transition back to 'running' if no other permission prompts
        // are pending (concurrent tool execution can have multiple in-flight).
        if (
          this.getPendingPermissionRequests().length === 0 &&
          this.getPendingUserDialogRequests().length === 0
        ) {
          notifySessionStateChanged('running')
        } else {
          reteeWaitingOnUser()
          this.republishSurvivingPendingAction()
        }
        parentSignal.removeEventListener('abort', onParentAbort)
      }
    }
  }

  createHookCallback(
    callbackId: string,
    timeout?: number,
    onFailure?: 'continue' | 'block',
  ): HookCallback {
    return {
      type: 'callback',
      timeout,
      ...(onFailure !== undefined ? { onFailure } : {}),
      callback: async (
        input: HookInput,
        toolUseID: string | null,
        abort: AbortSignal | undefined,
      ): Promise<HookJSONOutput> => {
        // Official 2.1.328 (`chunk@294254613.js:4333200`, `chunk@322496717.js:54626`):
        // `timeout` in hook config / SDK initialize is in seconds (matching
        // `hooks.ts` `hook.timeout * 1000`). Always enforce `deadlineMs` even
        // when a caller `abort` signal is passed, and propagate fatal
        // `ControlStreamClosedError` / caller `AbortError` instead of swallowing.
        const deadlineMs = timeout !== undefined ? timeout * 1000 : 30_000
        const timeoutSignal = AbortSignal.timeout(deadlineMs)
        const signal = abort
          ? AbortSignal.any([abort, timeoutSignal])
          : timeoutSignal
        try {
          const result = await this.sendRequest<HookJSONOutput>(
            {
              subtype: 'hook_callback',
              callback_id: callbackId,
              input: input as unknown as Extract<
                SDKControlRequest['request'],
                { subtype: 'hook_callback' }
              >['input'],
              tool_use_id: toolUseID || undefined,
              issued_at: Date.now(),
              deadline_ms: deadlineMs,
            },
            hookJSONOutputSchema(),
            signal,
          )
          return result
        } catch (error) {
          if (error instanceof ControlStreamClosedError) {
            throw error
          }
          if (isAbortError(error)) {
            throw error
          }
          if (
            error instanceof Error &&
            error.name === 'TimeoutError' &&
            !abort?.aborted
          ) {
            const seconds = Math.round(deadlineMs / 1000)
            logForDebugging(
              `A hook did not answer within ${seconds}s; continuing without it. If it keeps missing, hooks from that machine pause until it registers again.`,
            )
            if (onFailure === 'block') {
              throw error
            }
            return {}
          }
          console.error(`Error in hook callback ${callbackId}:`, error)
          if (onFailure === 'block') {
            throw error
          }
          return {}
        }
      },
    }
  }

  /**
   * Sends an elicitation request to the SDK consumer and returns the response.
   */
  async handleElicitation(
    serverName: string,
    message: string,
    requestedSchema?: Record<string, unknown>,
    signal?: AbortSignal,
    mode?: 'form' | 'url',
    url?: string,
    elicitationId?: string,
  ): Promise<ElicitResult> {
    try {
      const result = await this.sendRequest<ElicitResult>(
        {
          subtype: 'elicitation',
          mcp_server_name: serverName,
          message,
          mode,
          url,
          elicitation_id: elicitationId,
          requested_schema: requestedSchema,
        },
        SDKControlElicitationResponseSchema(),
        signal,
      )
      return result
    } catch {
      return { action: 'cancel' as const }
    }
  }

  /**
   * Official requestOAuthTokenRefresh — control_request subtype
   * oauth_token_refresh; response accessToken (nullable). Timeout 30s (fNb).
   */
  /**
   * densable `Iss.read` → `sendUiHostRequest({subtype:"ui_prompt_read"})`.
   * Unanswered or unparsable resolves the empty box. 5s.
   */
  async requestUiPromptRead(
    surface: string,
    clientId: string,
  ): Promise<{ text: string; cursor: number } | undefined> {
    try {
      return await this.sendRequest<{ text: string; cursor: number }>(
        { subtype: 'ui_prompt_read', surface, client_id: clientId },
        SDKControlUiPromptReadResponseSchema(),
        AbortSignal.timeout(5000),
      )
    } catch {
      return undefined
    }
  }

  /** densable `Pss.copy` → `{copied}`. 5s. */
  async requestUiCopy(
    surface: string,
    clientId: string,
    plugin: string,
    text: string,
  ): Promise<boolean> {
    try {
      const answer = await this.sendRequest<{ copied?: boolean }>(
        {
          subtype: 'ui_copy',
          surface,
          client_id: clientId,
          plugin,
          text,
        },
        z.object({ copied: z.boolean().optional() }),
        AbortSignal.timeout(5000),
      )
      return answer.copied === true
    } catch {
      return false
    }
  }

  /** densable `Pss.fillPrompt` → `{filled}`. 5s. */
  async requestUiPromptFill(request: {
    surface: string
    clientId: string
    text: string
    mode: 'replace' | 'append' | 'insert'
    decorations?: unknown[]
  }): Promise<boolean> {
    try {
      const answer = await this.sendRequest<{ filled?: boolean }>(
        {
          subtype: 'ui_prompt_fill',
          surface: request.surface,
          client_id: request.clientId,
          text: request.text,
          mode: request.mode,
          ...(request.decorations &&
            request.decorations.length > 0 && {
              decorations: request.decorations,
            }),
        },
        z.object({ filled: z.boolean().optional() }),
        AbortSignal.timeout(5000),
      )
      return answer.filled === true
    } catch {
      return false
    }
  }

  /** densable `Pss.suggestPrompt` → `{shown}`. 5s. */
  async requestUiPromptSuggest(
    surface: string,
    clientId: string,
    text: string,
  ): Promise<boolean> {
    try {
      const answer = await this.sendRequest<{ shown?: boolean }>(
        {
          subtype: 'ui_prompt_suggest',
          surface,
          client_id: clientId,
          text,
        },
        z.object({ shown: z.boolean().optional() }),
        AbortSignal.timeout(5000),
      )
      return answer.shown === true
    } catch {
      return false
    }
  }

  /** densable `Pss.readSelection` → `{text, instance_id}`. 5s. */
  async requestUiReadSelection(
    surface: string,
    clientId: string,
  ): Promise<{ text: string; instance_id?: string } | undefined> {
    try {
      return await this.sendRequest<{ text: string; instance_id?: string }>(
        { subtype: 'ui_read_selection', surface, client_id: clientId },
        z.object({
          text: z.string(),
          instance_id: z.string().optional(),
        }),
        AbortSignal.timeout(5000),
      )
    } catch {
      return undefined
    }
  }

  /**
   * densable `L`'s holder. `late` is the body that arrives after the first
   * deadline, already classified by the caller. `withdraw` / `takeBack`
   * cancel the standing request. `accepted` is true once the write was
   * handed to the stream.
   */
  takeHeldRemoteTool(requestId: string):
    | {
        late: Promise<Record<string, unknown>>
        withdraw: () => void
        takeBack: () => boolean
        accepted: () => boolean
        delivery: () => 'queued' | 'in_flight' | 'delivered'
      }
    | undefined {
    const held = this.heldRequests.get(requestId)
    if (!held) return undefined
    const drop = (kind: 'cancelled' | 'taken_back') => {
      this.pendingRequests.delete(requestId)
      this.heldRequests.delete(requestId)
      this.outbound.enqueue({
        type: 'control_cancel_request',
        request_id: requestId,
      })
      // The standing wait ends here. The first result already returned.
      held.resolveLate({ kind })
    }
    return {
      late: held.late,
      withdraw: () => drop('cancelled'),
      takeBack: () => {
        drop('taken_back')
        return true
      },
      accepted: () => held.delivery === 'delivered',
      delivery: () => held.delivery,
    }
  }

  /**
   * densable `sendServedCallRequest` / `mqo` — forward `remote_tool_call`.
   * Deadline is the call's own `deadlineMs` (gold `RU`, default 58000).
   * The first deadline returns `{kind:'deadline', requestId}` and leaves
   * the request standing. It does not send a second call.
   */
  async requestRemoteToolCall(
    request: {
      instanceId: string
      host: string
      name: string
      input: Record<string, unknown>
      envelope: Record<string, unknown>
      toolUseId: string
      issuedAt: number
      deadlineMs: number
    },
    onUpload?: (
      phase: 'sending' | 'accepted' | 'not_accepted' | 'indeterminate',
    ) => void,
  ): Promise<Record<string, unknown> | undefined> {
    const requestId = randomUUID()
    try {
      if (this.inputClosed) {
        onUpload?.('not_accepted')
        return {
          kind: 'unreachable',
          detail: "this session's event stream is closed; nothing was sent",
        }
      }
      // densable upload leg. `sending` is the write starting. Still in the
      // outbound array is `queued` — nothing has been written, so it is not
      // accepted. A handed-off write is `in_flight`, then `delivered`.
      const answer = this.sendRequest<Record<string, unknown>>(
        {
          subtype: 'remote_tool_call',
          instance_id: request.instanceId,
          host: request.host,
          name: request.name,
          input: request.input,
          envelope: request.envelope,
          tool_use_id: request.toolUseId,
          issued_at: Math.max(0, Math.trunc(request.issuedAt)),
          deadline_ms: request.deadlineMs,
        },
        z.record(z.string(), z.unknown()),
        undefined,
        requestId,
        request.deadlineMs,
      )
      const issuedAt = Math.max(0, Math.trunc(request.issuedAt))
      const startedAt = Date.now()
      onUpload?.('sending')
      if (this.remoteDelivery.get(requestId) !== 'queued') {
        onUpload?.('accepted')
        if (this.remoteDelivery.get(requestId) === 'in_flight') {
          this.remoteDelivery.set(requestId, 'delivered')
        }
        const acceptedAt = Date.now()
        logForDebugging(
          `remote tool ${requestId} post accepted queue_ms=${startedAt - issuedAt} post_ms=${acceptedAt - startedAt}`,
        )
      } else {
        // densable `x`: queued with nobody reading is not accepted.
        onUpload?.('not_accepted')
        logForDebugging(
          `remote tool ${requestId} post not accepted phase=not_accepted queue_ms=${startedAt - issuedAt}`,
        )
      }
      return await answer
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        const held = this.heldRequests.get(requestId)
        // densable `L`: still queued at the deadline is stalled, not a
        // standing timed_out. Withdrawable calls are taken back.
        const below = this.belowFloorAnswers.get(requestId)
        if (below) {
          this.belowFloorAnswers.delete(requestId)
          this.pendingRequests.delete(requestId)
          this.heldRequests.delete(requestId)
          logForDebugging(
            `remote tool ${requestId} query deadline; taking the below-floor answer held for it`,
          )
          return below
        }
        if (held?.delivery === 'queued') {
          const approval = request.envelope.approval
          const deny =
            approval !== null &&
            typeof approval === 'object' &&
            (approval as { decision?: unknown }).decision === 'deny'
          const withdrawable = request.envelope.op !== 'outcome_of' && !deny
          const holder = this.takeHeldRemoteTool(requestId)
          if (withdrawable) holder?.takeBack()
          else holder?.withdraw()
          return { kind: 'stalled', takenBack: withdrawable, requestId }
        }
        return { kind: 'deadline', requestId }
      }
      if (err instanceof Error && err.name === 'AbortError') {
        return { kind: 'cancelled' }
      }
      if (!this.inputClosed) {
        onUpload?.('indeterminate')
        logForDebugging(
          `remote tool ${requestId} post not accepted phase=indeterminate`,
        )
        return {
          kind: 'delivery_unknown',
          detail: err instanceof Error ? err.message : String(err),
        }
      }
      return {
        kind: 'failed',
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  }

  /**
   * densable `askOnce` — one shot asking the attached client to announce
   * again. The deadline is the wait's own.
   */
  async requestRemoteToolsReannounce(request: {
    workerEpoch: number
    deadlineMs: number
  }): Promise<void> {
    try {
      await this.sendRequest(
        {
          subtype: 'remote_tools_reannounce',
          worker_epoch: request.workerEpoch,
          deadline_ms: request.deadlineMs,
        },
        z.object({}).passthrough(),
        AbortSignal.timeout(request.deadlineMs),
      )
    } catch {
      // The wait keeps going whether or not the client answered.
    }
  }

  /**
   * densable `q` — `remote_tools_probe`. An answer is `{result:{epoch}}`.
   * No answer, or a throw, is the probe outcome `q` already named.
   */
  async requestRemoteToolsProbe(request: {
    instanceId: string
    issuedAt: number
    deadlineMs: number
  }): Promise<Record<string, unknown> | undefined> {
    const requestId = randomUUID()
    try {
      return await this.sendRequest<Record<string, unknown>>(
        {
          subtype: 'remote_tools_probe',
          instance_id: request.instanceId,
          issued_at: Math.max(0, Math.trunc(request.issuedAt)),
          deadline_ms: request.deadlineMs,
        },
        z.record(z.string(), z.unknown()),
        undefined,
        requestId,
        request.deadlineMs,
      )
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        const delivery = this.remoteDelivery.get(requestId)
        this.remoteDelivery.delete(requestId)
        // densable `L` with hold off. A write that started and did not
        // finish is unconfirmed. Still queued is a missed probe.
        if (delivery === 'in_flight') return { kind: 'unconfirmed' }
        return { kind: 'deadline' }
      }
      return { kind: 'unsent' }
    }
  }

  /**
   * densable `E` / `hqo` — `remote_plumbing_call`. Hold is off. The
   * deadline cancels the standing request.
   */
  async requestRemotePlumbingCall(request: {
    instanceId: string
    host: string
    name: string
    args: Record<string, unknown>
    issuedAt: number
    deadlineMs: number
  }): Promise<Record<string, unknown> | undefined> {
    try {
      if (this.inputClosed) {
        return {
          kind: 'unreachable',
          detail: "this session's event stream is closed; nothing was sent",
        }
      }
      return await this.sendRequest<Record<string, unknown>>(
        {
          subtype: 'remote_plumbing_call',
          instance_id: request.instanceId,
          host: request.host,
          name: request.name,
          args: request.args,
          issued_at: Math.max(0, Math.trunc(request.issuedAt)),
          deadline_ms: request.deadlineMs,
        },
        z.record(z.string(), z.unknown()),
        AbortSignal.timeout(request.deadlineMs),
      )
    } catch (err) {
      if (err instanceof Error && err.name === 'TimeoutError') {
        return { kind: 'timed_out', capMs: request.deadlineMs }
      }
      if (err instanceof Error && err.name === 'AbortError') {
        return { kind: 'cancelled' }
      }
      return {
        kind: 'transport_error',
        detail: err instanceof Error ? err.message : String(err),
      }
    }
  }

  async requestOAuthTokenRefresh(): Promise<string | null> {
    const result = await this.sendRequest<{ accessToken: string | null }>(
      { subtype: 'oauth_token_refresh' },
      SDKControlOauthTokenRefreshResponseSchema(),
      AbortSignal.timeout(DEFAULT_SDK_AUTH_REFRESH_CONTROL_TIMEOUT_MS),
    )
    return result.accessToken
  }

  /**
   * Official requestHostAuthTokenRefresh — control_request subtype
   * host_auth_token_refresh; response authToken (nullable). Default 30s (mNb).
   */
  async requestHostAuthTokenRefresh(
    timeoutMs: number = DEFAULT_SDK_AUTH_REFRESH_CONTROL_TIMEOUT_MS,
  ): Promise<string | null> {
    const result = await this.sendRequest<{ authToken: string | null }>(
      { subtype: 'host_auth_token_refresh' },
      SDKControlHostAuthTokenRefreshResponseSchema(),
      AbortSignal.timeout(timeoutMs),
    )
    return result.authToken
  }

  /**
   * Official requestUserDialog densable consumer — park a host-rendered
   * dialog via control_request subtype request_user_dialog.
   *
   * - Publishes requires_action details (dialog:kind)
   * - Optional W1n timeout injects cancelled
   * - On settle: clear published details; retee/republish survivors
   */
  async requestUserDialog(
    dialogKind: string,
    payload: unknown,
    options?: {
      signal?: AbortSignal
      toolUseId?: string
    },
  ): Promise<UserDialogResponse> {
    const requestId = randomUUID()
    const details = buildUserDialogRequiresActionDetails(
      dialogKind,
      payload,
      requestId,
      options?.toolUseId,
    )
    this.publishedPendingActionDetails.set(requestId, details)
    notifySessionStateChanged('requires_action', details)
    this.onUserDialogParked?.(details)

    const timeoutMs = resolveUserDialogParkTimeoutMs()
    let timer: ReturnType<typeof setTimeout> | undefined
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (!this.pendingRequests.has(requestId)) return
        this.timedOutUserDialogs.set(requestId, {
          dialogKind,
          timedOutAt: Date.now(),
        })
        this.injectControlResponse({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: requestId,
            response: { behavior: 'cancelled' },
          },
        })
      }, timeoutMs)
      timer.unref?.()
    }

    try {
      return await this.sendRequest<UserDialogResponse>(
        {
          subtype: 'request_user_dialog',
          dialog_kind: dialogKind,
          payload,
          tool_use_id: options?.toolUseId,
        },
        SDKControlRequestUserDialogResponseSchema(),
        options?.signal,
        requestId,
      )
    } catch {
      return { behavior: 'cancelled' }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      this.publishedPendingActionDetails.delete(requestId)
      if (
        this.getPendingUserDialogRequests().length === 0 &&
        this.getPendingPermissionRequests().length === 0
      ) {
        notifySessionStateChanged('running')
      } else {
        if (!this.timedOutUserDialogs.has(requestId)) {
          reteeWaitingOnUser()
        }
        this.republishSurvivingPendingAction()
      }
    }
  }

  /**
   * Creates a SandboxAskCallback that forwards sandbox network permission
   * requests to the SDK host as can_use_tool control_requests.
   *
   * This piggybacks on the existing can_use_tool protocol with a synthetic
   * tool name so that SDK hosts (VS Code, CCR, etc.) can prompt the user
   * for network access without requiring a new protocol subtype.
   */
  createSandboxAskCallback(): (hostPattern: {
    host: string
    port?: number
  }) => Promise<boolean> {
    // densable: dedupe concurrent same-host asks; on allow → addSessionAllowedHost
    const inFlight = new Map<string, Promise<boolean>>()
    const askOne = async (host: string): Promise<boolean> => {
      try {
        const result = await this.sendRequest<PermissionToolOutput>(
          {
            subtype: 'can_use_tool',
            tool_name: SANDBOX_NETWORK_ACCESS_TOOL_NAME,
            input: { host },
            tool_use_id: randomUUID(),
            description: `Allow network connection to ${host}?`,
          },
          permissionToolOutputSchema(),
        )
        if (result.behavior !== 'allow') return false
        const { SandboxManager } = await import(
          '../utils/sandbox/sandbox-adapter.js'
        )
        SandboxManager.addSessionAllowedHost(host)
        return true
      } catch {
        // If the request fails (stream closed, abort, etc.), deny the connection
        return false
      }
    }
    return (hostPattern): Promise<boolean> => {
      const host = hostPattern.host
      const existing = inFlight.get(host)
      if (existing) return existing
      const promise = askOne(host).finally(() => {
        inFlight.delete(host)
      })
      inFlight.set(host, promise)
      return promise
    }
  }

  /**
   * Sends an MCP message to an SDK server and waits for the response.
   * densable `sendMcpMessage` / `rot`: the 70s host wait is armed only when
   * the message is not a JSON-RPC request (method + non-null id). Requests
   * keep their own wait. Timeout rejects this call so setupSdkMcpClients
   * marks only that server failed.
   */
  async sendMcpMessage(
    serverName: string,
    message: JSONRPCMessage,
    timeoutMs = SDK_MCP_NON_REQUEST_TIMEOUT_MS,
  ): Promise<JSONRPCMessage> {
    const wait = isJsonRpcRequestMessage(message)
      ? undefined
      : createCombinedAbortSignal(undefined, { timeoutMs })
    try {
      const response = await this.sendRequest<{ mcp_response: JSONRPCMessage }>(
        {
          subtype: 'mcp_message',
          server_name: serverName,
          message,
        },
        z.object({
          mcp_response: z.any() as z.Schema<JSONRPCMessage>,
        }),
        wait?.signal,
      )
      return response.mcp_response
    } finally {
      wait?.cleanup()
    }
  }
}

function exitWithMessage(message: string): never {
  console.error(message)
  // eslint-disable-next-line custom-rules/no-process-exit
  process.exit(1)
}

/**
 * Execute PermissionRequest hooks and return a decision if one is made.
 * Returns undefined if no hook made a decision.
 */
export async function executePermissionRequestHooksForSDK(
  toolName: string,
  toolUseID: string,
  input: Record<string, unknown>,
  toolUseContext: ToolUseContext,
  suggestions: InternalPermissionUpdate[] | undefined,
  tool: Tool,
  askSuppressesAlwaysAllowRule = false,
): Promise<PermissionDecision | undefined> {
  const appState = toolUseContext.getAppState()
  const permissionMode = appState.toolPermissionContext.mode

  // Iterate directly over the generator instead of using `all`
  const hookGenerator = executePermissionRequestHooks(
    toolName,
    toolUseID,
    input,
    toolUseContext,
    permissionMode,
    suggestions as unknown as SDKPermissionUpdate[] | undefined,
    toolUseContext.abortController.signal,
  )

  for await (const hookResult of hookGenerator) {
    if (
      hookResult.permissionRequestResult &&
      (hookResult.permissionRequestResult.behavior === 'allow' ||
        hookResult.permissionRequestResult.behavior === 'deny')
    ) {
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
        if (nonEmptyUpdatedInput !== undefined) {
          const objection = await checkRuleBasedPermissions(
            tool,
            finalInput,
            toolUseContext,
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
          nonEmptyUpdatedInput !== undefined &&
          (tool.name === BASH_TOOL_NAME || tool.name === POWERSHELL_TOOL_NAME)
        ) {
          const shellType =
            tool.name === POWERSHELL_TOOL_NAME ? 'powershell' : 'bash'
          const rewrittenSandboxInput = {
            ...(finalInput as {
              command?: string
              dangerouslyDisableSandbox?: boolean
            }),
            shellType: shellType as 'bash' | 'powershell',
          }
          recordSandboxStateAtHookRewrite(
            toolUseID,
            rewrittenSandboxInput,
            shouldUseSandbox(rewrittenSandboxInput),
          )
        }

        // Apply permission updates if provided by hook ("always allow")
        const permissionUpdates = (decision.updatedPermissions ??
          []) as unknown as InternalPermissionUpdate[]
        if (permissionUpdates.length > 0) {
          // densable 2.1.235 #12 — strip bare whole-tool allows on SDK hook allow.
          const shouldStrip =
            tool.suppressesAlwaysAllowRule?.(finalInput) === true ||
            askSuppressesAlwaysAllowRule
          const updatesToPersist = shouldStrip
            ? stripWholeToolGrantsForAsk(
                permissionUpdates,
                tool,
                toolUseContext.getAppState().toolPermissionContext,
              )
            : permissionUpdates
          if (updatesToPersist.length > 0) {
            const persistRes = persistPermissionUpdates(updatesToPersist)
            if (persistRes.warning !== undefined) {
              // Official 2.1.333 (#253 `zQi`): inform SDK host when a
              // PermissionRequest hook's "Always allow" rules could not be saved.
              const { enqueueSdkEvent } =
                // eslint-disable-next-line @typescript-eslint/no-require-imports
                require('../utils/sdkEventQueue.js') as typeof import('../utils/sdkEventQueue.js')
              enqueueSdkEvent({
                type: 'system',
                subtype: 'informational',
                content: persistRes.warning,
                level: 'warning',
                tag: 'permission_rule_not_saved',
              })
            }
            const currentAppState = toolUseContext.getAppState()
            const updatedContext = applyPermissionUpdates(
              currentAppState.toolPermissionContext,
              updatesToPersist,
            )
            // Update permission context via setAppState
            toolUseContext.setAppState(prev => {
              if (prev.toolPermissionContext === updatedContext) return prev
              return { ...prev, toolPermissionContext: updatedContext }
            })
          }
        }

        return {
          behavior: 'allow',
          updatedInput: finalInput,
          userModified: false,
          decisionReason: {
            type: 'hook',
            hookName: 'PermissionRequest',
          },
        }
      } else {
        // Hook denied the permission
        if (decision.interrupt) {
          logForDebugging(
            `Hook interrupt: tool=${tool.name} hookMessage=${decision.message}`,
          )
          toolUseContext.abortController.abort()
        }
        return {
          behavior: 'deny',
          message:
            decision.message || 'Permission denied by PermissionRequest hook',
          decisionReason: {
            type: 'hook',
            hookName: 'PermissionRequest',
            reason: decision.message,
          },
        }
      }
    }
  }

  return undefined
}

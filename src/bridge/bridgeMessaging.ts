/**
 * Shared transport-layer helpers for bridge message handling.
 *
 * Extracted from replBridge.ts so both the env-based core (initBridgeCore)
 * and the env-less core (initEnvLessBridgeCore) can use the same ingress
 * parsing, control-request handling, and echo-dedup machinery.
 *
 * Everything here is pure — no closure over bridge-specific state. All
 * collaborators (transport, sessionId, UUID sets, callbacks) are passed
 * as params.
 */

import { randomUUID } from 'crypto'
import {
  getModelUsage,
  getTotalAPIDuration,
  getTotalAPIDurationWithoutRetries,
  getTotalCacheCreationInputTokens,
  getTotalCacheReadInputTokens,
  getTotalCostUSD,
  getTotalDuration,
  getTotalInputTokens,
  getTotalLinesAdded,
  getTotalLinesRemoved,
  getTotalOutputTokens,
  getTotalToolDuration,
} from '../bootstrap/state/costAndBudget.js'
import type { SDKMessage } from '../entrypoints/agentSdkTypes.js'
import type {
  SDKControlRequest,
  SDKControlResponse,
} from '../entrypoints/sdk/controlTypes.js'
import type { SDKResultSuccess } from '../entrypoints/sdk/coreTypes.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../services/analytics/index.js'
import { EMPTY_USAGE } from '@ant/model-provider'
import type { Message } from '../types/message.js'
import { normalizeControlMessageKeys } from '../utils/controlMessageCompat.js'
import { logForDebugging } from '../utils/debug.js'
import { logForDiagnosticsNoPII } from '../utils/diagLogs.js'
import { rcLog } from './rcDebugLog.js'
import { stripDisplayTagsAllowEmpty } from '../utils/displayTags.js'
import { errorMessage } from '../utils/errors.js'
import type { PermissionMode } from '../utils/permissions/PermissionMode.js'
import { jsonParse } from '../utils/slowOperations.js'
import type { ReplBridgeTransport } from './replBridgeTransport.js'
import {
  GET_WORKSPACE_DIFF_NOT_SUPPORTED,
  GET_WORKSPACE_DIFF_TIMEOUT_ERROR,
  GET_WORKSPACE_DIFF_TIMEOUT_MS,
} from './workspaceDiffBudget.js'
import {
  buildBridgeFastModeSnapshot,
  buildSessionTitleChangedBridgeFrame,
  type BridgeFastModeSnapshot,
  type TaskOutputPageRequest,
  type TaskOutputPageResponse,
} from './wave345BridgeRuntime.js'
import {
  BASH_INPUT_TAG,
  CHANNEL_MESSAGE_TAG,
  CROSS_SESSION_MESSAGE_TAG,
  LOCAL_COMMAND_CAVEAT_TAG,
  REMOTE_REVIEW_PROGRESS_TAG,
  REMOTE_REVIEW_TAG,
  TASK_NOTIFICATION_TAG,
  TEAMMATE_MESSAGE_TAG,
  TICK_TAG,
} from '../constants/xml.js'

// ─── Type guards ─────────────────────────────────────────────────────────────

/** Type predicate for parsed WebSocket messages. SDKMessage is a
 *  discriminated union on `type` — validating the discriminant is
 *  sufficient for the predicate; callers narrow further via the union. */
export function isSDKMessage(value: unknown): value is SDKMessage {
  return (
    value !== null &&
    typeof value === 'object' &&
    'type' in value &&
    typeof value.type === 'string'
  )
}

/** Type predicate for control_response messages from the server. */
export function isSDKControlResponse(
  value: unknown,
): value is SDKControlResponse {
  return (
    value !== null &&
    typeof value === 'object' &&
    'type' in value &&
    value.type === 'control_response' &&
    'response' in value
  )
}

/** Type predicate for control_request messages from the server. */
export function isSDKControlRequest(
  value: unknown,
): value is SDKControlRequest {
  return (
    value !== null &&
    typeof value === 'object' &&
    'type' in value &&
    value.type === 'control_request' &&
    'request_id' in value &&
    'request' in value
  )
}

/**
 * densable O7 — queued_command origin is human / auto-continuation / unset.
 */
export function isBridgeQueuedCommandOriginEligible(
  origin: { kind?: string } | undefined,
): boolean {
  return (
    origin === undefined ||
    origin.kind === 'human' ||
    origin.kind === 'auto-continuation'
  )
}

/**
 * densable SOt — messages forwarded to the bridge transport.
 * Virtual user/assistant are display-only. Attachments: hook_system_message
 * always; queued_command when prompt + !isMeta + O7 origin. System:
 * local_command, plus compact_boundary (no tip bridgeStateFramesGate → true).
 */
export function isEligibleBridgeMessage(m: Message): boolean {
  if ((m.type === 'user' || m.type === 'assistant') && m.isVirtual) {
    return false
  }
  // Official 2.1.333 (#283): never forward internal meta/companion user
  // scaffolding (background command restart notices, failed-turn recovery text,
  // or skill expansion bodies over Remote Control) as visible messages in apps.
  if (m.type === 'user') {
    const userExtras = m as {
      isMeta?: boolean
      isVisibleInTranscriptOnly?: boolean
      turnCompanion?: boolean
      message?: { content?: unknown }
    }
    if (
      userExtras.isMeta === true ||
      userExtras.isVisibleInTranscriptOnly === true ||
      userExtras.turnCompanion === true
    ) {
      const content = userExtras.message?.content
      const hasToolResult =
        Array.isArray(content) &&
        content.some(
          block =>
            typeof block === 'object' &&
            block !== null &&
            (block as { type?: unknown }).type === 'tool_result',
        )
      if (!hasToolResult) {
        return false
      }
    }
  }
  const hintMeta = m as {
    displayTextIsHintOnly?: boolean
    localCommandOutput?: string
  }
  if (
    hintMeta.displayTextIsHintOnly === true ||
    hintMeta.localCommandOutput === 'terminal-hint'
  ) {
    return false
  }
  if (m.type === 'attachment') {
    const attachment = m.attachment as
      | {
          type?: string
          commandMode?: string
          isMeta?: boolean
          origin?: { kind?: string }
        }
      | undefined
    if (attachment?.type === 'hook_system_message') return true
    if (attachment?.type === 'tool_host_result_lines') return true
    return (
      attachment?.type === 'queued_command' &&
      attachment.commandMode === 'prompt' &&
      !attachment.isMeta &&
      isBridgeQueuedCommandOriginEligible(attachment.origin)
    )
  }
  return (
    m.type === 'user' ||
    m.type === 'assistant' ||
    (m.type === 'system' &&
      (m.subtype === 'local_command' || m.subtype === 'compact_boundary'))
  )
}

/**
 * Extract title-worthy text from a Message for onUserMessage. Returns
 * undefined for messages that shouldn't title the session: non-user, meta
 * (nudges), tool results, compact summaries, non-human origins (task
 * notifications, channel messages), or pure display-tag content
 * (<ide_opened_file>, <session-start-hook>, etc.).
 *
 * Synthetic interrupts ([Request interrupted by user]) are NOT filtered here —
 * isSyntheticMessage lives in messages.ts (heavy import, pulls command
 * registry). The initialMessages path in initReplBridge checks it; the
 * writeMessages path reaching an interrupt as the *first* message is
 * implausible (an interrupt implies a prior prompt already flowed through).
 */
export function extractTitleText(m: Message): string | undefined {
  if (m.type !== 'user' || m.isMeta || m.toolUseResult || m.isCompactSummary)
    return undefined
  if (m.origin && (m.origin as { kind?: string }).kind !== 'human')
    return undefined
  const content = m.message!.content
  let raw: string | undefined
  if (typeof content === 'string') {
    raw = content
  } else {
    for (const block of content ?? []) {
      if (block.type === 'text') {
        raw = block.text
        break
      }
    }
  }
  if (!raw) return undefined
  const clean = stripDisplayTagsAllowEmpty(raw)
  return clean || undefined
}

const SYSTEM_REMINDER_TAG = 'system-reminder'
const XML_BLOCK_PATTERN = /\s*<([a-z][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>\s*/gy
const RUNNING_STATE_META_TAGS = new Set([
  BASH_INPUT_TAG,
  CHANNEL_MESSAGE_TAG,
  CROSS_SESSION_MESSAGE_TAG,
  REMOTE_REVIEW_PROGRESS_TAG,
  REMOTE_REVIEW_TAG,
  TASK_NOTIFICATION_TAG,
  TEAMMATE_MESSAGE_TAG,
  TICK_TAG,
])

function extractUserMessageText(message: Message): string {
  const content = message.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (
        block,
      ): block is {
        type: 'text'
        text: string
      } =>
        !!block &&
        typeof block === 'object' &&
        block.type === 'text' &&
        typeof block.text === 'string',
    )
    .map(block => block.text)
    .join('')
}

function getEnvelopeTagNames(text: string): string[] | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  XML_BLOCK_PATTERN.lastIndex = 0
  const tags: string[] = []
  while (XML_BLOCK_PATTERN.lastIndex < trimmed.length) {
    const match = XML_BLOCK_PATTERN.exec(trimmed)
    if (!match) return null
    tags.push(match[1]!)
  }
  return tags.length > 0 ? tags : null
}

/**
 * Remote Control uses user messages to infer "a turn is actively running" in
 * places where the server does not derive that state for us. Hidden local
 * slash-command scaffolding (for example `<local-command-caveat>` and pure
 * `<system-reminder>` wrappers from `/proactive`) should not flip the session
 * back to running after the command has already completed.
 */
export function shouldReportRunningForMessage(message: Message): boolean {
  if (message.type !== 'user') return false
  if (message.isVisibleInTranscriptOnly) return false
  if (message.toolUseResult !== undefined) return true
  if (!message.isMeta) return true

  const tags = getEnvelopeTagNames(extractUserMessageText(message))
  if (!tags) return true

  return tags.some(
    tag =>
      tag !== LOCAL_COMMAND_CAVEAT_TAG &&
      tag !== SYSTEM_REMINDER_TAG &&
      RUNNING_STATE_META_TAGS.has(tag),
  )
}

export function shouldReportRunningForMessages(
  messages: readonly Message[],
): boolean {
  return messages.some(shouldReportRunningForMessage)
}

// ─── Ingress routing ─────────────────────────────────────────────────────────

export type InboundQueuedNotificationFrame = {
  type: 'queued_notification'
  notification: unknown
}

function isQueuedNotificationFrame(
  value: unknown,
): value is InboundQueuedNotificationFrame & { uuid?: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    (value as { type?: unknown }).type === 'queued_notification'
  )
}

function isForkDisplayFrame(value: Record<string, unknown>): boolean {
  const type = value.type
  return (
    (type === 'user' || type === 'assistant' || type === 'system') &&
    value.historical === true &&
    value.display_only === true
  )
}

/**
 * Official 2.1.337 `X5i` (`chunk-zz0x6t98.js`): convert a cross-session
 * `mcp_send_message` queued_notification payload into a synthetic inbound
 * user frame. Returns `undefined` for non-matching notification payloads so
 * callers can route them to the notification buffer instead.
 */
function tryConvertCrossSessionQueuedNotification(
  notification: unknown,
  frameUuid: unknown,
  preservePriority: boolean,
): SDKMessage | undefined {
  if (typeof notification !== 'object' || notification === null) {
    return undefined
  }
  const rec = notification as Record<string, unknown>
  if (
    typeof rec.notification_id !== 'string' ||
    rec.notification_id.length === 0 ||
    rec.origin !== 'mcp_send_message' ||
    typeof rec.content !== 'string'
  ) {
    return undefined
  }
  const showToAutoMode = rec.show_to_auto_mode === true
  const uuid =
    showToAutoMode && typeof frameUuid === 'string'
      ? frameUuid
      : rec.notification_id
  const userFrame: Record<string, unknown> = {
    type: 'user',
    uuid,
    message: { role: 'user', content: rec.content },
    parent_tool_use_id: null,
    isSynthetic: true,
    inbound_origin: 'mcp_send_message',
  }
  if (preservePriority && rec.priority === 'later' && !showToAutoMode) {
    userFrame.priority = 'later'
  }
  return userFrame as unknown as SDKMessage
}

/**
 * Parse an ingress WebSocket message and route it to the appropriate handler.
 * Ignores messages whose UUID is in recentPostedUUIDs (echoes of what we sent)
 * or in recentInboundUUIDs (re-deliveries we've already forwarded — e.g.
 * server replayed history after a transport swap lost the seq-num cursor).
 */
export function handleIngressMessage(
  data: string,
  recentPostedUUIDs: BoundedUUIDSet,
  recentInboundUUIDs: BoundedUUIDSet,
  onInboundMessage: ((msg: SDKMessage) => void | Promise<void>) | undefined,
  onPermissionResponse?: ((response: SDKControlResponse) => void) | undefined,
  onControlRequest?: ((request: SDKControlRequest) => void) | undefined,
  onControlCancelRequest?: ((requestId: string) => void) | undefined,
  onQueuedNotification?:
    | ((frame: InboundQueuedNotificationFrame) => void)
    | undefined,
  preserveNotificationPriority = false,
): void {
  try {
    let parsed: unknown = normalizeControlMessageKeys(jsonParse(data))

    // control_response is not an SDKMessage — check before the type guard
    if (isSDKControlResponse(parsed)) {
      logForDebugging('[bridge:repl] Ingress message type=control_response')
      onPermissionResponse?.(parsed)
      return
    }

    // control_request from the server (initialize, set_model, can_use_tool).
    // Must respond promptly or the server kills the WS (~10-14s timeout).
    if (isSDKControlRequest(parsed)) {
      logForDebugging(
        `[bridge:repl] Inbound control_request subtype=${(parsed.request as { subtype?: string }).subtype}`,
      )
      onControlRequest?.(parsed)
      return
    }

    // Official 2.1.337 `QFl` (`chunk-zz0x6t98.js`): route control_cancel_request
    // to abort and remove the matching in-flight cancellable control request.
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'type' in parsed &&
      (parsed as { type?: unknown }).type === 'control_cancel_request' &&
      'request_id' in parsed &&
      typeof (parsed as { request_id?: unknown }).request_id === 'string'
    ) {
      const requestId = (parsed as { request_id: string }).request_id
      logForDebugging(
        `[bridge:repl] Inbound control_cancel_request request_id=${requestId}`,
      )
      onControlCancelRequest?.(requestId)
      return
    }

    // Official 2.1.337 `QFl`: handle queued_notification frames — either convert
    // cross-session `mcp_send_message` notifications into user frames or pass
    // generic notifications to the host notification buffer.
    if (isQueuedNotificationFrame(parsed)) {
      const converted = tryConvertCrossSessionQueuedNotification(
        parsed.notification,
        parsed.uuid,
        preserveNotificationPriority,
      )
      if (converted === undefined) {
        if (onQueuedNotification) {
          logForDebugging(
            '[bridge:repl] Ingress message type=queued_notification',
          )
          onQueuedNotification({
            type: 'queued_notification',
            notification: parsed.notification,
          })
        } else {
          logForDebugging(
            '[bridge:repl] Ignoring queued_notification: host has no notification buffer',
          )
        }
        return
      }
      logForDebugging(
        '[bridge:repl] Ingress queued_notification from another session: delivering as its user frame',
      )
      parsed = converted
    }

    if (!isSDKMessage(parsed)) return

    // Check for UUID to detect echoes of our own messages
    const uuid =
      'uuid' in parsed && typeof parsed.uuid === 'string'
        ? parsed.uuid
        : undefined

    if (uuid && recentPostedUUIDs.has(uuid)) {
      logForDebugging(
        `[bridge:repl] Ignoring echo: type=${parsed.type} uuid=${uuid}`,
      )
      return
    }

    // Defensive dedup: drop inbound prompts we've already forwarded. The
    // SSE seq-num carryover (lastTransportSequenceNum) is the primary fix
    // for history-replay; this catches edge cases where that negotiation
    // fails (server ignores from_sequence_num, transport died before
    // receiving any frames, etc).
    if (uuid && recentInboundUUIDs.has(uuid)) {
      logForDebugging(
        `[bridge:repl] Ignoring re-delivered inbound: type=${parsed.type} uuid=${uuid}`,
      )
      return
    }

    logForDebugging(
      `[bridge:repl] Ingress message type=${parsed.type}${uuid ? ` uuid=${uuid}` : ''}`,
    )

    if (parsed.type === 'user') {
      const userRecord = parsed as unknown as Record<string, unknown>
      // Official 2.1.337 `QFl`: ignore historical replay frames so replayed
      // prompts are never re-executed as fresh turns.
      if (userRecord.isReplay === true) {
        logForDebugging(
          `[bridge:repl] Ignoring replay echo: uuid=${uuid ?? 'none'}`,
        )
        return
      }
      if (isForkDisplayFrame(userRecord)) {
        logForDebugging(
          `[bridge:repl] Ignoring fork display frame at ingress: uuid=${uuid ?? 'none'}`,
        )
        return
      }
      if (uuid) recentInboundUUIDs.add(uuid)
      // #1885: Preserve inbound priority: 'later' ("Queue for later") so remote
      // messages queued for later do not interrupt the currently running turn.
      const inboundPriority = extractInboundBridgePriority(parsed)
      const messageToDeliver: SDKMessage =
        inboundPriority === 'later'
          ? ({ ...parsed, priority: 'later' } as SDKMessage)
          : parsed
      if (inboundPriority === 'later') {
        logForDiagnosticsNoPII('info', 'bridge_queue_later')
      }
      logEvent('tengu_bridge_message_received', {
        is_repl: true,
      })
      // Fire-and-forget — handler may be async (attachment resolution).
      void onInboundMessage?.(messageToDeliver)
    } else {
      logForDebugging(
        `[bridge:repl] Ignoring non-user inbound message: type=${parsed.type}`,
      )
    }
  } catch (err) {
    logForDebugging(
      `[bridge:repl] Failed to parse ingress message: ${errorMessage(err)}`,
    )
  }
}

// ─── Server-initiated control requests ───────────────────────────────────────

export type SetModelVerdict =
  | { ok: true; model?: string; notices?: string[] }
  | { ok: false; error: string; code?: string; model?: string }

const KNOWN_SET_MODEL_ERROR_CODES = new Set([
  'internal_error',
  'invalid_model',
  'model_unavailable',
  'not_allowed',
])

function isPromiseLike<T>(v: unknown): v is PromiseLike<T> {
  return (
    (typeof v === 'object' || typeof v === 'function') &&
    v !== null &&
    'then' in v &&
    typeof (v as { then?: unknown }).then === 'function'
  )
}

export async function resolveAsyncSetModelVerdict(opts: {
  // biome-ignore lint/suspicious/noConfusingVoidType: load-bearing void for async () => {} implementors
  verdict: PromiseLike<SetModelVerdict | void>
  respond: (
    payload:
      | { subtype: 'success'; response?: { model: string } }
      | {
          subtype: 'error'
          error: string
          error_code?: string
          model?: string
        },
  ) => void
  inform: (notices: string[]) => void
}): Promise<void> {
  let resolved: SetModelVerdict
  try {
    resolved = (await opts.verdict) ?? { ok: true }
  } catch (err) {
    logForDebugging(
      `[bridge:repl] set_model verdict rejected: ${errorMessage(err)}`,
      { level: 'error' },
    )
    opts.respond({
      subtype: 'error',
      error: 'set_model failed',
      error_code: 'internal_error',
    })
    return
  }
  const model = typeof resolved.model === 'string' ? resolved.model : undefined
  if (resolved.ok) {
    if (Array.isArray(resolved.notices)) {
      opts.inform(resolved.notices.filter(n => typeof n === 'string'))
    }
    opts.respond(
      model === undefined
        ? { subtype: 'success' }
        : { subtype: 'success', response: { model } },
    )
    return
  }
  const code =
    typeof resolved.code === 'string' &&
    KNOWN_SET_MODEL_ERROR_CODES.has(resolved.code)
      ? resolved.code
      : undefined
  opts.respond({
    subtype: 'error',
    error: resolved.error,
    ...(code !== undefined ? { error_code: code } : {}),
    ...(model !== undefined ? { model } : {}),
  })
}

/**
 * #1885 / official `tir(msg, ...)` — extract inbound bridge queue priority.
 * Preserves `'later'` ("Queue for later") so it reaches Claude after the
 * current turn completes rather than mid-turn.
 */
export function extractInboundBridgePriority(
  msg: unknown,
): 'later' | 'next' | undefined {
  if (!msg || typeof msg !== 'object') return undefined
  const raw = (msg as { priority?: unknown }).priority
  if (raw === 'later' || raw === 'next') return raw
  return undefined
}

export type BridgeSlashCommandInput = {
  name: string
  description?: string
  menuDescription?: string | null
  argumentHint?: string
  aliases?: string[]
  isHidden?: boolean
  loadedFrom?: string
  userFacingName?: () => string
}

export type BridgeSlashCommand = {
  name: string
  description: string
  argumentHint?: string
  aliases?: string[]
  builtin?: boolean
}

/**
 * #1860 / official `LTs` (`toBridgeSlashCommands`) — build a deduplicated,
 * hidden-filtered slash command list for Remote Control `initialize` responses
 * so commands like `/compact` never appear twice on web/mobile.
 */
export function toBridgeSlashCommands(
  commands: readonly BridgeSlashCommandInput[],
): BridgeSlashCommand[] {
  const seenNames = new Set<string>()
  const result: BridgeSlashCommand[] = []
  for (const cmd of commands) {
    if (cmd.isHidden) continue
    const displayName = cmd.userFacingName?.() ?? cmd.name
    if (!displayName || seenNames.has(displayName)) continue
    seenNames.add(displayName)
    const description =
      cmd.menuDescription != null && cmd.menuDescription !== ''
        ? cmd.menuDescription
        : (cmd.description ?? '')
    const aliases = (cmd.aliases ?? []).filter(
      alias => alias !== displayName && !seenNames.has(alias),
    )
    const entry: BridgeSlashCommand = {
      name: displayName,
      description,
      ...(cmd.argumentHint ? { argumentHint: cmd.argumentHint } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
      ...(cmd.loadedFrom === 'builtin' ? { builtin: true } : {}),
    }
    result.push(entry)
  }
  return result
}

/**
 * #1860 / official `nir` (`bridge_initialize_commands`) — build and record the
 * deduplicated slash commands reported in `initialize` responses.
 */
export function getBridgeInitializeCommands(
  commands: readonly BridgeSlashCommandInput[],
): BridgeSlashCommand[] {
  const list = toBridgeSlashCommands(commands)
  if (list.length > 0) {
    logForDiagnosticsNoPII('info', 'bridge_initialize_commands', {
      count: list.length,
    })
  }
  return list
}

export type ServerControlRequestHandlers = {
  transport: ReplBridgeTransport | null
  sessionId: string
  /**
   * #1860: Provide deduplicated slash commands for Remote Control `initialize`.
   */
  getInitializeCommands?: () => BridgeSlashCommand[]
  /**
   * When true, all mutable requests (interrupt, set_model, set_permission_mode,
   * set_max_thinking_tokens, set_mcp_permission_mode_override) reply with an
   * error instead of false-success.
   * initialize still replies success — the server kills the connection otherwise.
   * Used by the outbound-only bridge mode and the SDK's /bridge subpath so claude.ai sees a
   * proper error instead of "action succeeded but nothing happened locally".
   */
  outboundOnly?: boolean
  onInterrupt?: () => void
  /**
   * densable 2.1.238 #19 — control field onStopTask. Host maps to
   * stopTask(..., source:"user"). Async; UHr writes the control_response.
   */
  onStopTask?: (taskId: string) => Promise<unknown>
  onSetModel?: (
    model: string | undefined,
    // Load-bearing void: narrowing to `undefined` rejects `() => {}` implementors.
    // biome-ignore lint/suspicious/noConfusingVoidType: see above
  ) => void | SetModelVerdict | Promise<SetModelVerdict | void>
  onSetMaxThinkingTokens?: (maxTokens: number | null) => void
  onSetPermissionMode?: (
    mode: PermissionMode,
  ) => { ok: true } | { ok: false; error: string }
  /**
   * Official 2.1.x: per-MCP-server tighten-only mode pin. Callback owns
   * parse/auto-gate/state (same bootstrap-isolation pattern as
   * onSetPermissionMode). `mode` is the raw control-channel value
   * (`'default' | 'auto' | null` or rejected string).
   */
  onSetMcpPermissionModeOverride?: (
    serverName: string,
    mode: string | null,
  ) => { ok: true; warning?: string } | { ok: false; error: string }
  /**
   * Official leftover Pi. Control subtype rename_session.
   * Missing callback → error "not registered".
   */
  onRenameSession?: (
    title: string,
  ) => { ok: true } | { ok: false; error: string }
  /**
   * densable 2.1.247 jn `onGetWorkspaceDiff`. Host callback for
   * `get_workspace_diff`. Missing → official not-supported string.
   */
  onGetWorkspaceDiff?: (signal: AbortSignal) => Promise<unknown>
  /**
   * Official getPendingPrompts (248 xi / 247 dP). Initialize includes
   * pending_permission_requests / pending_user_dialog_requests.
   * 248 xi also Ze.clear().
   */
  getPendingPrompts?: () => SDKControlRequest[]
  onSideQuestion?: (
    input: {
      question: string
      history?: Array<{
        question: string
        response: string
        fallback_notice?: string
      }>
    },
    ctx: {
      signal: AbortSignal
      onProgress?: (progress: Record<string, unknown>) => void
      /** Official 2.1.336 (#163): synthesize fallback CacheSafeParams right after --resume or /clear. */
      buildFallbackParams?: () => Promise<Record<string, unknown> | undefined>
    },
  ) => Promise<{
    response: string | null
    synthetic?: boolean
    [key: string]: unknown
  }>
  /** Official 2.1.336 (#163): passed into `onSideQuestion` so `/btw` works before any turn completes. */
  buildFallbackParams?: () => Promise<Record<string, unknown> | undefined>
  sideQuestionDeadlineMs?: number
  cancellableRequests?: Map<string, AbortController>
  /** Official 2.1.333 #225: deduplicate replayed interrupt requests after reconnect so Stop never applies twice. */
  seenInterruptRequestIds?: BoundedUUIDSet
  /** Official 2.1.339 (#5): live/paginated task output pull for running commands. */
  onGetTaskOutput?: (
    params: TaskOutputPageRequest,
  ) => Promise<TaskOutputPageResponse>
  /** Official 2.1.345 (#392): report & toggle Fast mode in claude.ai/code model menu. */
  getFastModeSnapshot?: () => BridgeFastModeSnapshot | undefined
  onSetFastMode?: (enabled: boolean) =>
    | { ok: true; fast_mode_state: string; fast_mode_disabled_reason?: string }
    | { ok: false; error: string }
    | Promise<
        | {
            ok: true
            fast_mode_state: string
            fast_mode_disabled_reason?: string
          }
        | { ok: false; error: string }
      >
  /** Official 2.1.339 (#39): record partial question card answers from Remote Control clients. */
  onRecordQuestionCardAnswers?: (
    requestId: string,
    answers: Record<string, string>,
  ) => void
  /** Official 2.1.340 (#195): read unchanged workspace diff lines via diff_root anchor. */
  onReadDiffContext?: (params: {
    rootId: string
    path: string
    startLine?: number
    endLine?: number
  }) => Promise<
    | { ok: true; lines: string[]; totalLines: number; startLine: number }
    | { ok: false; error: string }
  >
  /** Official 2.1.337 (`chunk-zz0x6t98.js` `e1l`): set session accent color. */
  onSetColor?: (color: unknown) => { ok: true } | { ok: false; error: string }
  /** Official 2.1.337: file path autocomplete suggestions for remote clients. */
  onFileSuggestions?: (query: string) => Promise<unknown>
  /** Official 2.1.337: context window usage breakdown for remote clients. */
  onGetContextUsage?: (opts: {
    detail?: unknown
  }) => Promise<Record<string, unknown>>
  /** Official 2.1.337: MCP server status snapshot (defaults to `{ mcpServers: [] }`). */
  onMcpStatus?: () =>
    | { mcpServers: unknown[] }
    | Promise<{ mcpServers: unknown[] }>
  /** Official 2.1.337: initiate OAuth authentication for an MCP server. */
  onMcpAuthenticate?: (
    serverName: string,
    redirectUri?: string,
    redirectUriOnly?: boolean,
  ) => Promise<Record<string, unknown>>
  /** Official 2.1.337: deliver OAuth callback URL for an MCP server. */
  onMcpOauthCallbackUrl?: (
    serverName: string,
    callbackUrl: string,
  ) => Promise<Record<string, unknown>>
  /** Official 2.1.337: reconnect an MCP server. */
  onMcpReconnect?: (serverName: string) => Promise<Record<string, unknown>>
  /** Official 2.1.337: apply remote flag settings (`effortLevel` / `ultracode`). */
  onApplyFlagSettings?: (
    settings: { effortLevel?: string | null; ultracode?: boolean },
    requestId: string,
  ) => { ok: true } | { ok: false; error: string }
  /** Official 2.1.337: update project-injected MCP servers over Remote Control. */
  onMcpSetServers?: (servers: Record<string, unknown>) =>
    | {
        ok: true
        added: string[]
        removed: string[]
        errors: Record<string, string>
        unknownServerCount: number
      }
    | { ok: false; error: string }
  /** Official 2.1.337: background active local shell task(s). */
  onBackgroundTasks?: (
    toolUseId: string | undefined,
  ) => boolean | undefined | Promise<boolean | undefined>
  /** Official 2.1.337: whether background tasks are disabled in this session. */
  isBackgroundTasksDisabled?: () => boolean
  /** Official 2.1.337: cancel a queued async message by UUID. */
  onCancelAsyncMessage?: (
    messageUuid: string,
  ) => boolean | 'read' | Promise<boolean | 'read'>
  /** Official 2.1.337: fork conversation into a new session. */
  onForkConversation?: (
    request: Record<string, unknown>,
    ctx: { promptPending: boolean; requestId: string },
  ) => Promise<Record<string, unknown>>
  /** Official 2.1.337: whether any permission/dialog prompt is currently pending. */
  hasPendingPrompts?: () => boolean
}

const ALLOWED_BRIDGE_FLAG_SETTINGS = new Set(['effortLevel', 'ultracode'])
const MAX_FLAG_SETTINGS_UNKNOWN_KEYS = 5
const MAX_FLAG_SETTINGS_KEY_LEN = 40
const BACKGROUND_TASKS_DISABLED_ERROR =
  'Background tasks are disabled in this session.'
const BACKGROUND_TASKS_INVALID_TOOL_USE_ID_ERROR =
  'background_tasks: tool_use_id must be a string'
const MCP_SERVERS_NOT_ADOPTED_KEY = '(servers not adopted)'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function makeControlErrorResponse(
  requestId: string,
  error: string,
  errorCode?: string,
): SDKControlResponse {
  return {
    type: 'control_response',
    response: {
      subtype: 'error',
      request_id: requestId,
      error,
      ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    },
  } as SDKControlResponse
}

function makeUnsupportedControlResponse(
  requestId: string,
  error: string,
): SDKControlResponse {
  return makeControlErrorResponse(requestId, error, 'unsupported_request')
}

function validateBridgeFlagSettings(raw: unknown):
  | {
      ok: true
      settings: { effortLevel?: string | null; ultracode?: boolean }
    }
  | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return {
      ok: false,
      error: 'apply_flag_settings: settings must be an object',
    }
  }
  const unknownKeys = Object.keys(raw).filter(
    k => !ALLOWED_BRIDGE_FLAG_SETTINGS.has(k),
  )
  if (unknownKeys.length > 0) {
    const shown = unknownKeys
      .slice(0, MAX_FLAG_SETTINGS_UNKNOWN_KEYS)
      .map(k =>
        k.length > MAX_FLAG_SETTINGS_KEY_LEN
          ? `${k.slice(0, MAX_FLAG_SETTINGS_KEY_LEN)}…`
          : k,
      )
    const extra =
      unknownKeys.length > shown.length
        ? ` (+${unknownKeys.length - shown.length} more)`
        : ''
    return {
      ok: false,
      error: `apply_flag_settings: ${shown.join(', ')}${extra} cannot be changed over Remote Control (only effortLevel and ultracode can)`,
    }
  }
  const settings: { effortLevel?: string | null; ultracode?: boolean } = {}
  if ('effortLevel' in raw) {
    const val = raw.effortLevel
    if (val !== null && typeof val !== 'string') {
      return {
        ok: false,
        error: 'apply_flag_settings: effortLevel must be a string or null',
      }
    }
    settings.effortLevel = val
  }
  if ('ultracode' in raw) {
    const val = raw.ultracode
    if (typeof val !== 'boolean') {
      return {
        ok: false,
        error: 'apply_flag_settings: ultracode must be a boolean',
      }
    }
    settings.ultracode = val
  }
  if (!('effortLevel' in settings) && !('ultracode' in settings)) {
    return {
      ok: false,
      error:
        'apply_flag_settings: nothing to apply — only effortLevel and ultracode can be changed over Remote Control',
    }
  }
  return { ok: true, settings }
}

function formatMcpSetServersErrors(
  errors: Record<string, string>,
  unknownServerCount: number,
): Record<string, string> {
  if (unknownServerCount <= 0) return errors
  return {
    ...errors,
    [MCP_SERVERS_NOT_ADOPTED_KEY]: `${unknownServerCount} server(s) not adopted: a Remote Control bridge only honors the injected Project servers`,
  }
}

function parseBackgroundTasksToolUseId(
  raw: unknown,
): { valid: true; toolUseId: string | undefined } | { valid: false } {
  if (raw == null || raw === '') {
    return { valid: true, toolUseId: undefined }
  }
  if (typeof raw === 'string') {
    return { valid: true, toolUseId: raw }
  }
  return { valid: false }
}

function stripPathAndPluginId(
  items: unknown,
): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(items)) return undefined
  return items.map(item => {
    if (!isPlainRecord(item)) return {}
    const { path: _path, pluginId: _pluginId, ...rest } = item
    return rest
  })
}

function sanitizeBridgeContextUsage(
  usage: Record<string, unknown>,
): Record<string, unknown> {
  const sanitizedAgents = stripPathAndPluginId(usage.agents)
  const rawSkills = isPlainRecord(usage.skills) ? usage.skills : undefined
  const sanitizedSkills = rawSkills
    ? {
        ...rawSkills,
        ...(Array.isArray(rawSkills.skillFrontmatter)
          ? {
              skillFrontmatter: stripPathAndPluginId(
                rawSkills.skillFrontmatter,
              ),
            }
          : {}),
      }
    : usage.skills
  return {
    ...usage,
    memoryFiles: [],
    mcpInstructions: undefined,
    ...(sanitizedAgents !== undefined ? { agents: sanitizedAgents } : {}),
    ...(sanitizedSkills !== undefined ? { skills: sanitizedSkills } : {}),
    lastCompactedAt: undefined,
  }
}

function replyAsyncControlRequest(
  request: SDKControlRequest,
  transport: ReplBridgeTransport,
  sessionId: string,
  subtype: string,
  result: Promise<unknown>,
): void {
  void result
    .then(
      payload =>
        ({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
            response: isPlainRecord(payload) ? payload : {},
          },
        }) satisfies SDKControlResponse,
    )
    .catch(
      err =>
        ({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: errorMessage(err),
          },
        }) satisfies SDKControlResponse,
    )
    .then(response => {
      const event = { ...response, session_id: sessionId }
      void transport.write(event)
      const resultSubtype = response.response.subtype
      rcLog(
        `control_response: subtype=${subtype}` +
          ` request_id=${request.request_id}` +
          ` result=${resultSubtype}`,
      )
      logForDebugging(
        `[bridge:repl] Sent control_response for ${subtype} request_id=${request.request_id} result=${resultSubtype}`,
      )
    })
}

export const SIDE_QUESTION_TIMEOUT_MS = 660_000
export const SIDE_QUESTION_TIMEOUT_ERROR =
  'side_question timed out: the host did not answer in time'
const SIDE_QUESTION_FALLBACK =
  '(No answer available for this side question. Try again, or ask in the main conversation.)'

const OUTBOUND_ONLY_ERROR =
  'This session is outbound-only. Enable Remote Control locally to allow inbound control.'

/**
 * densable UHr — async stop_task control_response. Must return from the
 * switch so the sync write at the end of handleServerControlRequest is skipped.
 */
function replyStopTaskAsync(
  request: SDKControlRequest,
  transport: ReplBridgeTransport,
  sessionId: string,
  result: Promise<unknown>,
): void {
  void result
    .then(
      payload =>
        ({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
            response:
              payload && typeof payload === 'object' && !Array.isArray(payload)
                ? (payload as Record<string, unknown>)
                : {},
          },
        }) satisfies SDKControlResponse,
    )
    .catch(
      err =>
        ({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: errorMessage(err),
          },
        }) satisfies SDKControlResponse,
    )
    .then(response => {
      const event = { ...response, session_id: sessionId }
      void transport.write(event)
      const resultSubtype = response.response.subtype
      rcLog(
        `control_response: subtype=stop_task` +
          ` request_id=${request.request_id}` +
          ` result=${resultSubtype}`,
      )
      logForDebugging(
        `[bridge:repl] Sent control_response for stop_task request_id=${request.request_id} result=${resultSubtype}`,
      )
    })
}

/** densable 2.1.247 `_838` `T` / `mmd` — `ye(promise, ht, kt)`. */
function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Error(message)), timeoutMs)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

/**
 * densable 2.1.247 `E` — async control_response for get_workspace_diff.
 */
function replyGetWorkspaceDiffAsync(
  request: SDKControlRequest,
  transport: ReplBridgeTransport,
  sessionId: string,
  result: Promise<unknown>,
): void {
  void result
    .then(
      payload =>
        ({
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
            response:
              payload && typeof payload === 'object' && !Array.isArray(payload)
                ? (payload as Record<string, unknown>)
                : {},
          },
        }) satisfies SDKControlResponse,
    )
    .catch(
      err =>
        ({
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: errorMessage(err),
          },
        }) satisfies SDKControlResponse,
    )
    .then(response => {
      const event = { ...response, session_id: sessionId }
      void transport.write(event)
      const resultSubtype = response.response.subtype
      rcLog(
        `control_response: subtype=get_workspace_diff` +
          ` request_id=${request.request_id}` +
          ` result=${resultSubtype}`,
      )
      logForDebugging(
        `[bridge:repl] Sent control_response for get_workspace_diff request_id=${request.request_id} result=${resultSubtype}`,
      )
    })
}

/**
 * Respond to inbound control_request messages from the server. The server
 * sends these for session lifecycle events (initialize, set_model) and
 * for turn-level coordination (interrupt, set_max_thinking_tokens). If we
 * don't respond, the server hangs and kills the WS after ~10-14s.
 *
 * Previously a closure inside initBridgeCore's onWorkReceived; now takes
 * collaborators as params so both cores can use it.
 */
export function handleServerControlRequest(
  request: SDKControlRequest,
  handlers: ServerControlRequestHandlers,
): void {
  const {
    transport,
    sessionId,
    outboundOnly,
    onInterrupt,
    onStopTask,
    onSetModel,
    onSetMaxThinkingTokens,
    onSetPermissionMode,
    onSetMcpPermissionModeOverride,
    onRenameSession,
    onGetWorkspaceDiff,
    getPendingPrompts,
    getInitializeCommands,
    onSideQuestion,
    buildFallbackParams,
    sideQuestionDeadlineMs,
    cancellableRequests,
    seenInterruptRequestIds,
    onGetTaskOutput,
    getFastModeSnapshot,
    onSetFastMode,
    onRecordQuestionCardAnswers,
    onReadDiffContext,
    onSetColor,
    onFileSuggestions,
    onGetContextUsage,
    onMcpStatus,
    onMcpAuthenticate,
    onMcpOauthCallbackUrl,
    onMcpReconnect,
    onApplyFlagSettings,
    onMcpSetServers,
    onBackgroundTasks,
    isBackgroundTasksDisabled,
    onCancelAsyncMessage,
    onForkConversation,
    hasPendingPrompts,
  } = handlers
  if (!transport) {
    logForDebugging(
      '[bridge:repl] Cannot respond to control_request: transport not configured',
    )
    return
  }

  let response: SDKControlResponse
  const postResponseEvents: Array<Parameters<ReplBridgeTransport['write']>[0]> =
    []

  // Outbound-only: reply error for mutable requests so claude.ai doesn't show
  // false success. initialize must still succeed (server kills the connection
  // if it doesn't — see comment above).
  const req = request.request as {
    subtype: string
    model?: unknown
    max_thinking_tokens?: number | null
    mode?: string
    [key: string]: unknown
  }
  if (outboundOnly && req.subtype !== 'initialize') {
    response = {
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: request.request_id,
        error: OUTBOUND_ONLY_ERROR,
      },
    }
    const event = { ...response, session_id: sessionId }
    void transport.write(event)
    logForDebugging(
      `[bridge:repl] Rejected ${req.subtype} (outbound-only) request_id=${request.request_id}`,
    )
    return
  }

  switch (req.subtype) {
    case 'initialize': {
      // Respond with minimal capabilities — the REPL handles
      // commands, models, and account info itself.
      // official LKn: u=i?.()??[]; split can_use_tool / request_user_dialog
      const pending = getPendingPrompts?.() ?? []
      const pendingPermissionRequests = pending.filter(
        e => e.request.subtype === 'can_use_tool',
      )
      const pendingUserDialogRequests = pending.filter(
        e => e.request.subtype === 'request_user_dialog',
      )
      const fastMode = getFastModeSnapshot?.()
      response = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request.request_id,
          response: {
            commands: getInitializeCommands?.() ?? [],
            output_style: 'normal',
            available_output_styles: ['normal'],
            models: [],
            account: {},
            pid: process.pid,
            ...(fastMode !== undefined
              ? {
                  fast_mode_state: fastMode.fast_mode_state,
                  ...(fastMode.fast_mode_disabled_reason !== undefined
                    ? {
                        fast_mode_disabled_reason:
                          fastMode.fast_mode_disabled_reason,
                      }
                    : {}),
                }
              : {}),
            capabilities: [
              'get_task_output_live_reply_v1',
              'interrupt_requeue_taken_v1',
            ],
          },
          ...(pendingPermissionRequests.length > 0 && {
            pending_permission_requests: pendingPermissionRequests,
          }),
          ...(pendingUserDialogRequests.length > 0 && {
            pending_user_dialog_requests: pendingUserDialogRequests,
          }),
        },
      }
      break
    }

    case 'set_model': {
      // densable Zkd: non-string (except null/undefined) → invalid_model_type;
      // callback `{ok:false}` → error control_response; else success.
      const requested = req.model
      if (requested != null && typeof requested !== 'string') {
        logEvent('tengu_feature_bad', {
          feature_name:
            'model_switch' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          error_code:
            'invalid_model_type' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: 'set_model: model must be a string',
          },
        }
        break
      }
      const onlyIfCurrent = req.only_if_model_is_current
      if (onlyIfCurrent !== undefined && onlyIfCurrent !== false) {
        logEvent('tengu_feature_bad', {
          feature_name:
            'model_switch' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          error_code:
            'only_if_model_is_current_unserved' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error:
              'set_model: Remote Control does not implement only_if_model_is_current. The request changed nothing.',
          },
        }
        break
      }
      const verdict = onSetModel?.(
        typeof requested === 'string' ? requested : undefined,
      )
      // biome-ignore lint/suspicious/noConfusingVoidType: matches onSetModel Promise<SetModelVerdict | void>
      if (isPromiseLike<SetModelVerdict | void>(verdict)) {
        void resolveAsyncSetModelVerdict({
          verdict,
          respond: payload => {
            const event = {
              type: 'control_response' as const,
              response: {
                ...payload,
                request_id: request.request_id,
              },
              session_id: sessionId,
            } as unknown as Parameters<ReplBridgeTransport['write']>[0]
            void transport.write(event)
            logForDebugging(
              `[bridge:repl] Sent control_response for set_model request_id=${request.request_id} result=${payload.subtype}`,
            )
          },
          inform: notices => {
            for (const content of notices) {
              const notice = {
                type: 'system',
                subtype: 'informational',
                content,
                level: 'notice',
                uuid: randomUUID(),
                session_id: sessionId,
              } as unknown as Parameters<ReplBridgeTransport['write']>[0]
              void transport.write(notice)
            }
          },
        })
        return
      }
      if (verdict && !verdict.ok) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: verdict.error,
          },
        }
      } else {
        response = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
          },
        }
      }
      break
    }

    case 'set_max_thinking_tokens':
      onSetMaxThinkingTokens?.(req.max_thinking_tokens ?? null)
      response = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request.request_id,
        },
      }
      break

    case 'set_permission_mode': {
      // The callback returns a policy verdict so we can send an error
      // control_response without importing isAutoModeGateEnabled /
      // isBypassPermissionsModeDisabled here (bootstrap-isolation). If no
      // callback is registered (daemon context, which doesn't wire this —
      // see daemonBridge.ts), return an error verdict rather than a silent
      // false-success: the mode is never actually applied in that context,
      // so success would lie to the client.
      const verdict = onSetPermissionMode?.(req.mode as PermissionMode) ?? {
        ok: false,
        error:
          'set_permission_mode is not supported in this context (onSetPermissionMode callback not registered)',
      }
      if (verdict.ok) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
          },
        }
      } else {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: (verdict as { ok: false; error: string }).error,
          },
        }
      }
      break
    }

    case 'interrupt':
      // Official 2.1.333 #225: if a Stop (interrupt) control_request with the
      // same request_id is replayed after reconnect, ack it without firing
      // onInterrupt a second time.
      if (
        request.request_id &&
        seenInterruptRequestIds?.has(request.request_id)
      ) {
        logForDebugging(
          `[bridge:repl] Ignoring replayed interrupt control_request request_id=${request.request_id}`,
        )
      } else {
        if (request.request_id) {
          seenInterruptRequestIds?.add(request.request_id)
        }
        onInterrupt?.()
      }
      response = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request.request_id,
        },
      }
      break

    case 'stop_task': {
      const taskId = req.task_id
      if (typeof taskId !== 'string') {
        logForDiagnosticsNoPII('info', 'task_stop_user', {
          invalid_task_id: true,
        })
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: 'stop_task: task_id must be a string',
          },
        }
        break
      }
      if (!onStopTask) {
        logForDiagnosticsNoPII('info', 'task_stop_user', {
          not_supported: true,
        })
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error:
              'stop_task is not supported in this context (callback not registered)',
          },
        }
        break
      }
      replyStopTaskAsync(request, transport, sessionId, onStopTask(taskId))
      return
    }

    case 'rename_session': {
      // Official leftover @209373645: title must be a string; Le?.(title)
      // else "not registered"; ok → success else error a.error.
      if (typeof req.title !== 'string') {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: 'rename_session: title must be a string',
          },
        }
        break
      }
      const verdict = onRenameSession?.(req.title) ?? {
        ok: false,
        error:
          'rename_session is not supported in this context (onRenameSession callback not registered)',
      }
      if (verdict.ok) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
          },
        }
        // Official 2.1.341 (#235): propagate accepted rename outbound so VS Code
        // and Claude apps immediately receive the updated session name (after
        // control_response so control_response stays first on the wire).
        const trimmedTitle = req.title.trim()
        if (trimmedTitle) {
          const titleFrame = buildSessionTitleChangedBridgeFrame(
            sessionId,
            trimmedTitle,
            'remote',
          )
          postResponseEvents.push(
            titleFrame as unknown as Parameters<
              ReplBridgeTransport['write']
            >[0],
          )
        }
      } else {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: (verdict as { ok: false; error: string }).error,
          },
        }
      }
      break
    }

    case 'get_workspace_diff': {
      if (!onGetWorkspaceDiff) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: GET_WORKSPACE_DIFF_NOT_SUPPORTED,
          },
        }
        break
      }
      const abort = new AbortController()
      replyGetWorkspaceDiffAsync(
        request,
        transport,
        sessionId,
        raceWithTimeout(
          onGetWorkspaceDiff(abort.signal),
          GET_WORKSPACE_DIFF_TIMEOUT_MS,
          GET_WORKSPACE_DIFF_TIMEOUT_ERROR,
        ).catch(err => {
          abort.abort()
          throw err
        }),
      )
      return
    }

    case 'side_question': {
      if (
        typeof req.question !== 'string' ||
        (req.history !== undefined &&
          (!Array.isArray(req.history) ||
            req.history.some(
              item =>
                !item ||
                typeof item !== 'object' ||
                typeof (item as { question?: unknown }).question !== 'string' ||
                typeof (item as { response?: unknown }).response !== 'string',
            )))
      ) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error:
              'side_question: question must be a string and history an array of {question, response} strings',
          },
        }
        break
      }
      if (!onSideQuestion) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error:
              'side_question is not supported in this context (onSideQuestion callback not registered)',
          },
        }
        break
      }
      if (cancellableRequests?.has(request.request_id)) {
        logForDebugging(
          `[bridge:repl] side_question request_id=${request.request_id} already in flight — ignoring duplicate delivery`,
        )
        return
      }
      const abort = new AbortController()
      cancellableRequests?.set(request.request_id, abort)
      const work = Promise.resolve().then(() =>
        onSideQuestion(
          {
            question: req.question as string,
            history: req.history as
              | Array<{
                  question: string
                  response: string
                  fallback_notice?: string
                }>
              | undefined,
          },
          {
            signal: abort.signal,
            buildFallbackParams,
            onProgress: progress => {
              void transport.write({
                type: 'system',
                subtype: 'control_request_progress',
                request_id: request.request_id,
                ...progress,
                uuid: randomUUID(),
                session_id: sessionId,
              } as unknown as Parameters<typeof transport.write>[0])
            },
          },
        ),
      )
      replyGetWorkspaceDiffAsync(
        request,
        transport,
        sessionId,
        raceWithTimeout(
          work,
          sideQuestionDeadlineMs ?? SIDE_QUESTION_TIMEOUT_MS,
          SIDE_QUESTION_TIMEOUT_ERROR,
        )
          .then(
            res =>
              res.response === null
                ? { ...res, response: SIDE_QUESTION_FALLBACK, synthetic: true }
                : res,
            err => {
              if (errorMessage(err) === SIDE_QUESTION_TIMEOUT_ERROR) {
                abort.abort()
                throw new Error(SIDE_QUESTION_TIMEOUT_ERROR)
              }
              throw err
            },
          )
          .finally(() => {
            if (cancellableRequests?.get(request.request_id) === abort) {
              cancellableRequests.delete(request.request_id)
            }
          }),
      )
      return
    }

    case 'set_mcp_permission_mode_override': {
      // Official 2.1.x tighten-only per-server pin (print.ts snt / WDu).
      const serverName =
        typeof req.serverName === 'string' ? req.serverName : ''
      const mode = req.mode === undefined ? null : (req.mode as string | null)
      if (!serverName) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error:
              'set_mcp_permission_mode_override requires a non-empty serverName',
          },
        }
        break
      }
      const verdict = onSetMcpPermissionModeOverride?.(serverName, mode) ?? {
        ok: false,
        error:
          'set_mcp_permission_mode_override is not supported in this context (onSetMcpPermissionModeOverride callback not registered)',
      }
      if (verdict.ok) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
            ...(verdict.warning
              ? { response: { warning: verdict.warning } }
              : {}),
          },
        }
      } else {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: (verdict as { ok: false; error: string }).error,
          },
        }
      }
      break
    }

    case 'get_task_output': {
      // Official 2.1.339 (#5): paginated/live follow output for running commands.
      const taskId = typeof req.task_id === 'string' ? req.task_id : ''
      if (!taskId) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: 'get_task_output: task_id must be a string',
          },
        }
        break
      }
      if (!onGetTaskOutput) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error: 'get_task_output is not available on this connection',
          },
        }
        break
      }
      const after = typeof req.after === 'number' ? req.after : undefined
      const maxBytes =
        typeof req.max_bytes === 'number' ? req.max_bytes : undefined
      const follow = typeof req.follow === 'boolean' ? req.follow : undefined
      void onGetTaskOutput({
        task_id: taskId,
        after,
        max_bytes: maxBytes,
        follow,
      }).then(
        page => {
          const reply: SDKControlResponse = {
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: request.request_id,
              response: page as unknown as Record<string, unknown>,
            },
          }
          const event = { ...reply, session_id: sessionId }
          void transport.write(event)
        },
        err => {
          const reply: SDKControlResponse = {
            type: 'control_response',
            response: {
              subtype: 'error',
              request_id: request.request_id,
              error: errorMessage(err),
            },
          }
          const event = { ...reply, session_id: sessionId }
          void transport.write(event)
        },
      )
      return
    }

    case 'set_fast_mode': {
      // Official 2.1.345 (#392): toggle Fast mode from claude.ai/code model menu.
      const enabled =
        typeof req.enabled === 'boolean'
          ? req.enabled
          : req.fast_mode_state === 'on'
      if (!onSetFastMode) {
        const snapshot = getFastModeSnapshot?.()
        response = {
          type: 'control_response',
          response: {
            subtype: 'error',
            request_id: request.request_id,
            error:
              snapshot?.fast_mode_disabled_reason ??
              'set_fast_mode is not supported in this context',
          },
        }
        break
      }
      const verdict = onSetFastMode(enabled)
      const writeFastModeReply = (
        res:
          | {
              ok: true
              fast_mode_state: string
              fast_mode_disabled_reason?: string
            }
          | { ok: false; error: string },
      ) => {
        if (res.ok) {
          const normalized = buildBridgeFastModeSnapshot({
            fastModeState: res.fast_mode_state,
            fastModeDisabledReason: res.fast_mode_disabled_reason,
          })
          const reply: SDKControlResponse = {
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: request.request_id,
              response: {
                fast_mode_state: normalized.fast_mode_state,
                ...(normalized.fast_mode_disabled_reason !== undefined
                  ? {
                      fast_mode_disabled_reason:
                        normalized.fast_mode_disabled_reason,
                    }
                  : {}),
              },
            },
          }
          const event = { ...reply, session_id: sessionId }
          void transport.write(event)
        } else {
          const reply: SDKControlResponse = {
            type: 'control_response',
            response: {
              subtype: 'error',
              request_id: request.request_id,
              error: res.error,
            },
          }
          const event = { ...reply, session_id: sessionId }
          void transport.write(event)
        }
      }
      if (isPromiseLike(verdict)) {
        void verdict.then(writeFastModeReply, err =>
          writeFastModeReply({ ok: false, error: errorMessage(err) }),
        )
        return
      }
      writeFastModeReply(verdict)
      return
    }

    case 'question_card_answers': {
      // Official 2.1.339 (#39): stash partial card selections from Remote Control
      // clients so typing the final answer as a message preserves earlier cards.
      const cardRequestId =
        typeof req.question_request_id === 'string'
          ? req.question_request_id
          : request.request_id
      const rawAnswers = req.answers
      const answers: Record<string, string> = {}
      if (rawAnswers && typeof rawAnswers === 'object') {
        for (const [k, v] of Object.entries(
          rawAnswers as Record<string, unknown>,
        )) {
          if (typeof v === 'string') {
            answers[k] = v
          }
        }
      }
      onRecordQuestionCardAnswers?.(cardRequestId, answers)
      response = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request.request_id,
          response: { stored: Object.keys(answers).length },
        },
      }
      break
    }

    case 'read_file': {
      // Official 2.1.340 (#195): support anchor { kind: 'diff_root' } + rootId
      // for expanding unchanged lines in workspace diffs on claude.ai/code.
      const anchor = req.anchor as
        | { kind?: unknown; rootId?: unknown }
        | undefined
      const rootId =
        typeof req.rootId === 'string'
          ? req.rootId
          : typeof anchor?.rootId === 'string'
            ? anchor.rootId
            : ''
      const filePath = typeof req.path === 'string' ? req.path.trim() : ''
      if (
        anchor?.kind === 'diff_root' &&
        rootId &&
        filePath &&
        onReadDiffContext
      ) {
        const startLine =
          typeof req.start_line === 'number' ? req.start_line : undefined
        const endLine =
          typeof req.end_line === 'number' ? req.end_line : undefined
        void onReadDiffContext({
          rootId,
          path: filePath,
          startLine,
          endLine,
        }).then(
          res => {
            const reply: SDKControlResponse = res.ok
              ? {
                  type: 'control_response',
                  response: {
                    subtype: 'success',
                    request_id: request.request_id,
                    response: {
                      lines: res.lines,
                      totalLines: res.totalLines,
                      startLine: res.startLine,
                    },
                  },
                }
              : {
                  type: 'control_response',
                  response: {
                    subtype: 'error',
                    request_id: request.request_id,
                    error: res.error,
                  },
                }
            const event = { ...reply, session_id: sessionId }
            void transport.write(event)
          },
          err => {
            const reply: SDKControlResponse = {
              type: 'control_response',
              response: {
                subtype: 'error',
                request_id: request.request_id,
                error: errorMessage(err),
              },
            }
            const event = { ...reply, session_id: sessionId }
            void transport.write(event)
          },
        )
        return
      }
      response = {
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: request.request_id,
          error: `REPL bridge does not handle control_request subtype: ${req.subtype}`,
        },
      }
      break
    }

    case 'set_color': {
      const verdict = onSetColor?.(req.color)
      if (!verdict) {
        response = makeUnsupportedControlResponse(
          request.request_id,
          'set_color is not supported in this context (onSetColor callback not registered)',
        )
      } else if (verdict.ok) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
          },
        }
      } else {
        response = makeControlErrorResponse(request.request_id, verdict.error)
      }
      break
    }

    case 'file_suggestions': {
      if (!onFileSuggestions) {
        response = makeUnsupportedControlResponse(
          request.request_id,
          'file_suggestions is not supported in this context (onFileSuggestions callback not registered)',
        )
        break
      }
      const query = typeof req.query === 'string' ? req.query : ''
      replyAsyncControlRequest(
        request,
        transport,
        sessionId,
        'file_suggestions',
        Promise.resolve()
          .then(() => onFileSuggestions(query))
          .then(suggestions => ({ suggestions })),
      )
      return
    }

    case 'get_context_usage': {
      if (!onGetContextUsage) {
        response = makeUnsupportedControlResponse(
          request.request_id,
          'get_context_usage is not supported in this context (onGetContextUsage callback not registered)',
        )
        break
      }
      replyAsyncControlRequest(
        request,
        transport,
        sessionId,
        'get_context_usage',
        Promise.resolve()
          .then(() => onGetContextUsage({ detail: req.detail }))
          .then(usage => sanitizeBridgeContextUsage(usage)),
      )
      return
    }

    case 'mcp_status': {
      if (!onMcpStatus) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
            response: { mcpServers: [] },
          },
        }
        break
      }
      const statusResult = onMcpStatus()
      if (isPromiseLike(statusResult)) {
        replyAsyncControlRequest(
          request,
          transport,
          sessionId,
          'mcp_status',
          Promise.resolve(statusResult),
        )
        return
      }
      response = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request.request_id,
          response: statusResult as Record<string, unknown>,
        },
      }
      break
    }

    case 'mcp_authenticate':
    case 'mcp_oauth_callback_url':
    case 'mcp_reconnect': {
      const serverName =
        typeof req.serverName === 'string' ? req.serverName : ''
      const handler =
        req.subtype === 'mcp_authenticate'
          ? onMcpAuthenticate &&
            ((name: string) =>
              onMcpAuthenticate(
                name,
                typeof req.redirectUri === 'string'
                  ? req.redirectUri
                  : undefined,
                typeof req.redirectUriOnly === 'boolean'
                  ? req.redirectUriOnly
                  : undefined,
              ))
          : req.subtype === 'mcp_oauth_callback_url'
            ? onMcpOauthCallbackUrl &&
              ((name: string) =>
                onMcpOauthCallbackUrl(
                  name,
                  typeof req.callbackUrl === 'string' ? req.callbackUrl : '',
                ))
            : onMcpReconnect
      if (!handler) {
        response = makeUnsupportedControlResponse(
          request.request_id,
          `${req.subtype} is not supported in this context (callback not registered)`,
        )
        break
      }
      replyAsyncControlRequest(
        request,
        transport,
        sessionId,
        req.subtype,
        Promise.resolve().then(() => handler(serverName)),
      )
      return
    }

    case 'apply_flag_settings': {
      const validated = validateBridgeFlagSettings(req.settings)
      let verdict: { ok: true } | { ok: false; error: string }
      if (!validated.ok) {
        verdict = validated
      } else if (!onApplyFlagSettings) {
        response = makeUnsupportedControlResponse(
          request.request_id,
          'apply_flag_settings is not supported in this context (onApplyFlagSettings callback not registered)',
        )
        break
      } else {
        verdict = onApplyFlagSettings(validated.settings, request.request_id)
      }
      if (verdict.ok) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
          },
        }
      } else {
        response = makeControlErrorResponse(request.request_id, verdict.error)
      }
      break
    }

    case 'mcp_set_servers': {
      const servers = req.servers
      const hint = 'hint' in req ? req.hint : undefined
      let result:
        | {
            ok: true
            added: string[]
            removed: string[]
            errors: Record<string, string>
            unknownServerCount: number
          }
        | { ok: false; error: string }
      if (servers === undefined && typeof hint === 'string') {
        logForDebugging(
          '[bridge:repl] mcp_set_servers carried an advisory hint and no servers; acknowledged, nothing to apply',
        )
        result = {
          ok: true,
          added: [],
          removed: [],
          errors: {},
          unknownServerCount: 0,
        }
      } else if (!isPlainRecord(servers)) {
        result = {
          ok: false,
          error: 'mcp_set_servers: servers must be an object',
        }
      } else if (!onMcpSetServers) {
        response = makeUnsupportedControlResponse(
          request.request_id,
          'mcp_set_servers is not supported in this context (onMcpSetServers callback not registered)',
        )
        break
      } else {
        try {
          result = onMcpSetServers(servers)
        } catch (err) {
          logForDebugging(
            `[bridge:repl] mcp_set_servers handler threw: ${errorMessage(err)}`,
            { level: 'error' },
          )
          result = { ok: false, error: 'mcp_set_servers failed to apply' }
        }
      }
      if (result.ok) {
        response = {
          type: 'control_response',
          response: {
            subtype: 'success',
            request_id: request.request_id,
            response: {
              added: result.added,
              removed: result.removed,
              errors: formatMcpSetServersErrors(
                result.errors,
                result.unknownServerCount,
              ),
            },
          },
        }
      } else {
        response = makeControlErrorResponse(request.request_id, result.error)
      }
      break
    }

    case 'background_tasks': {
      const parsedId = parseBackgroundTasksToolUseId(req.tool_use_id)
      if (!parsedId.valid) {
        response = makeControlErrorResponse(
          request.request_id,
          BACKGROUND_TASKS_INVALID_TOOL_USE_ID_ERROR,
        )
        break
      }
      if (!onBackgroundTasks) {
        response = makeUnsupportedControlResponse(
          request.request_id,
          'background_tasks is not supported in this context (callback not registered)',
        )
        break
      }
      if (isBackgroundTasksDisabled?.()) {
        response = makeControlErrorResponse(
          request.request_id,
          BACKGROUND_TASKS_DISABLED_ERROR,
        )
        break
      }
      const { toolUseId } = parsedId
      replyAsyncControlRequest(
        request,
        transport,
        sessionId,
        'background_tasks',
        Promise.resolve()
          .then(() => onBackgroundTasks(toolUseId))
          .then(backgrounded =>
            toolUseId === undefined
              ? {}
              : { backgrounded: Boolean(backgrounded) },
          ),
      )
      return
    }

    case 'cancel_async_message': {
      const messageUuid = req.message_uuid
      if (typeof messageUuid !== 'string') {
        response = makeControlErrorResponse(
          request.request_id,
          'cancel_async_message: message_uuid must be a string',
        )
        break
      }
      if (!onCancelAsyncMessage) {
        response = makeUnsupportedControlResponse(
          request.request_id,
          'cancel_async_message is not supported in this context (callback not registered)',
        )
        break
      }
      replyAsyncControlRequest(
        request,
        transport,
        sessionId,
        'cancel_async_message',
        Promise.resolve()
          .then(() => onCancelAsyncMessage(messageUuid))
          .then(res =>
            res === true
              ? { cancelled: true, message_uuid: messageUuid }
              : { cancelled: res === 'read' },
          ),
      )
      return
    }

    case 'fork_conversation': {
      if (onForkConversation) {
        replyAsyncControlRequest(
          request,
          transport,
          sessionId,
          'fork_conversation',
          Promise.resolve().then(() =>
            onForkConversation(req, {
              promptPending: hasPendingPrompts?.() ?? false,
              requestId: request.request_id,
            }),
          ),
        )
        return
      }
      response = {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: request.request_id,
          response: {
            forked: false,
            error: 'unsupported',
            reason: 'requires_remote_control_server',
          },
        },
      }
      break
    }

    default:
      // Unknown subtype — respond with error so the server doesn't
      // hang waiting for a reply that never comes.
      response = {
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: request.request_id,
          error: `REPL bridge does not handle control_request subtype: ${req.subtype}`,
        },
      }
  }

  const event = { ...response, session_id: sessionId }
  void transport.write(event)
  for (const followUp of postResponseEvents) {
    void transport.write(followUp)
  }
  rcLog(
    `control_response: subtype=${req.subtype}` +
      ` request_id=${request.request_id}` +
      ` result=${(response.response as { subtype?: string }).subtype}`,
  )
  logForDebugging(
    `[bridge:repl] Sent control_response for ${req.subtype} request_id=${request.request_id} result=${(response.response as { subtype?: string }).subtype}`,
  )
}

// ─── Result message (for session archival on teardown) ───────────────────────

/**
 * Official 2.1.345 (#195): build cumulative terminal session cost & token
 * metadata so Remote Control clients (`claude.ai/code`) display real cost
 * instead of `$0.00`.
 */
export function buildBridgeCostMetadata(): {
  cumulative_cost_usd: number
  cumulative_input_tokens: number
  cumulative_output_tokens: number
  cumulative_cache_read_tokens: number
  cumulative_cache_write_tokens: number
  cost_state: string
} {
  const totalCostUSD = getTotalCostUSD()
  const modelUsage = getModelUsage()
  const costState = JSON.stringify({
    totalCostUSD,
    totalAPIDuration: getTotalAPIDuration(),
    totalAPIDurationWithoutRetries: getTotalAPIDurationWithoutRetries(),
    totalToolDuration: getTotalToolDuration(),
    totalLinesAdded: getTotalLinesAdded(),
    totalLinesRemoved: getTotalLinesRemoved(),
    lastDuration: getTotalDuration(),
    modelUsage,
  })
  return {
    cumulative_cost_usd: totalCostUSD,
    cumulative_input_tokens: getTotalInputTokens(),
    cumulative_output_tokens: getTotalOutputTokens(),
    cumulative_cache_read_tokens: getTotalCacheReadInputTokens(),
    cumulative_cache_write_tokens: getTotalCacheCreationInputTokens(),
    cost_state: costState,
  }
}

/**
 * Build an `SDKResultSuccess` message for turn completion / session archival.
 * Official 2.1.345 (#195): populate real cumulative session cost and token
 * usage from `bootstrap/state.js` (`cost-tracker.ts`) instead of hardcoding
 * `total_cost_usd: 0` so `claude.ai/code` shows actual terminal session cost.
 */
export function makeResultMessage(sessionId: string): SDKResultSuccess {
  const totalCostUsd = getTotalCostUSD()
  const inputTokens = getTotalInputTokens()
  const outputTokens = getTotalOutputTokens()
  const cacheReadTokens = getTotalCacheReadInputTokens()
  const cacheCreationTokens = getTotalCacheCreationInputTokens()
  const modelUsage = getModelUsage()
  return {
    type: 'result_success',
    subtype: 'success',
    duration_ms: getTotalDuration(),
    duration_api_ms: getTotalAPIDuration(),
    is_error: false,
    num_turns: 0,
    result: '',
    stop_reason: null,
    total_cost_usd: totalCostUsd,
    usage: {
      ...EMPTY_USAGE,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_input_tokens: cacheReadTokens,
      cache_creation_input_tokens: cacheCreationTokens,
    },
    modelUsage: { ...modelUsage },
    permission_denials: [],
    session_id: sessionId,
    uuid: randomUUID(),
  }
}

/**
 * densable mzu(e,t) — host-exit reason before result on teardown.
 * Written when teardown({ reason }) is set (useReplBridge host_exit / disable).
 */
export function makeWorkerShuttingDownMessage(
  sessionId: string,
  reason: string,
): {
  type: 'system'
  subtype: 'worker_shutting_down'
  reason: string
  session_id: string
  uuid: string
} {
  return {
    type: 'system',
    subtype: 'worker_shutting_down',
    reason,
    session_id: sessionId,
    uuid: randomUUID(),
  }
}

// ─── Remote Control /btw (side_question) default handler (#163) ──────────────

/**
 * Official 2.1.336 (#163, `chunk-rgr8rzm0.js@171324` / `chunk-84g9fb67.js@1089987`):
 * Wire Remote Control `/btw` (`side_question`) and `buildFallbackParams` into
 * both `replBridge.ts` and `remoteBridgeCore.ts` so `/btw` works end-to-end
 * (including immediately after `--resume` or `/clear` before any turn completes)
 * instead of returning `'onSideQuestion callback not registered'`.
 */
export function createBridgeSideQuestionHandler(opts: {
  onSideQuestion?: ServerControlRequestHandlers['onSideQuestion']
  buildFallbackParams?: ServerControlRequestHandlers['buildFallbackParams']
  getLiveMessages?: () => Message[]
  isEnded?: () => boolean
}): {
  onSideQuestion: NonNullable<ServerControlRequestHandlers['onSideQuestion']>
  buildFallbackParams: NonNullable<
    ServerControlRequestHandlers['buildFallbackParams']
  >
} {
  const buildFallbackParams: NonNullable<
    ServerControlRequestHandlers['buildFallbackParams']
  > = async () => {
    if (opts.buildFallbackParams) {
      return await opts.buildFallbackParams()
    }
    const [
      { buildSideQuestionFallbackParams },
      { getDefaultAppState },
      { createFileStateCacheWithSizeLimit },
      { ToolStateSlots },
      { createTaskRegistry },
    ] = await Promise.all([
      import('../utils/queryContext.js'),
      import('../state/AppStateStore.js'),
      import('../utils/fileStateCache.js'),
      import('../utils/toolState.js'),
      import('../utils/taskRegistry.js'),
    ])
    let appState = getDefaultAppState()
    const getAppState = () => appState
    const setAppState = (
      updater: (prev: typeof appState) => typeof appState,
    ) => {
      appState = updater(appState)
    }
    const fallback = await buildSideQuestionFallbackParams({
      tools: [],
      commands: [],
      mcpClients: appState.mcp.clients,
      messages: opts.getLiveMessages?.() ?? [],
      readFileState: createFileStateCacheWithSizeLimit(100),
      toolState: new ToolStateSlots(),
      taskRegistry: createTaskRegistry(getAppState, setAppState),
      getAppState,
      setAppState,
      customSystemPrompt: undefined,
      appendSystemPrompt: undefined,
      thinkingConfig: undefined,
      agents: [],
    })
    return fallback as unknown as Record<string, unknown>
  }

  const onSideQuestion: NonNullable<
    ServerControlRequestHandlers['onSideQuestion']
  > = async (input, ctx) => {
    if (opts.onSideQuestion) {
      return await opts.onSideQuestion(input, {
        ...ctx,
        buildFallbackParams: ctx.buildFallbackParams ?? buildFallbackParams,
      })
    }
    if (opts.isEnded?.()) {
      logForDebugging(
        '[bridge:repl] side_question refused: current conversation is ended',
      )
      return { response: null, synthetic: false }
    }
    const [
      { getLastCacheSafeParams },
      { resolveSideQuestionCacheSafeParams, runSideQuestion },
    ] = await Promise.all([
      import('../utils/forkedAgent.js'),
      import('../utils/sideQuestion.js'),
    ])
    const parentController = new AbortController()
    const onAbort = () => parentController.abort()
    if (ctx.signal.aborted) {
      onAbort()
    } else {
      ctx.signal.addEventListener('abort', onAbort, { once: true })
    }
    try {
      const saved = getLastCacheSafeParams()
      const savedWithFreshAbort = saved
        ? {
            ...saved,
            toolUseContext: {
              ...saved.toolUseContext,
              abortController: parentController,
            },
          }
        : undefined
      const fallbackFn = async () => {
        const raw = await (ctx.buildFallbackParams ?? buildFallbackParams)()
        if (!raw) return undefined
        const params =
          raw as unknown as import('../utils/forkedAgent.js').CacheSafeParams
        return {
          ...params,
          toolUseContext: {
            ...params.toolUseContext,
            abortController: parentController,
          },
        }
      }
      const resolvedCacheSafeParams = await resolveSideQuestionCacheSafeParams(
        savedWithFreshAbort,
        fallbackFn,
      )
      const result = await runSideQuestion({
        question: input.question,
        cacheSafeParams: resolvedCacheSafeParams,
        buildFallbackParams: fallbackFn,
        parentController,
        threadHistory: !input.history?.length,
      })
      if (parentController.signal.aborted) {
        throw new Error('Side question cancelled')
      }
      return {
        response: result.response,
        synthetic: false,
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort)
    }
  }

  return { onSideQuestion, buildFallbackParams }
}

// ─── BoundedUUIDSet (echo-dedup ring buffer) ─────────────────────────────────

/**
 * FIFO-bounded set backed by a circular buffer. Evicts the oldest entry
 * when capacity is reached, keeping memory usage constant at O(capacity).
 *
 * Messages are added in chronological order, so evicted entries are always
 * the oldest. The caller relies on external ordering (the hook's
 * lastWrittenIndexRef) as the primary dedup — this set is a secondary
 * safety net for echo filtering and race-condition dedup.
 */
export class BoundedUUIDSet {
  private readonly capacity: number
  private readonly ring: (string | undefined)[]
  private readonly set = new Set<string>()
  private writeIdx = 0

  constructor(capacity: number) {
    this.capacity = capacity
    this.ring = new Array<string | undefined>(capacity)
  }

  add(uuid: string): void {
    if (this.set.has(uuid)) return
    // Evict the entry at the current write position (if occupied)
    const evicted = this.ring[this.writeIdx]
    if (evicted !== undefined) {
      this.set.delete(evicted)
    }
    this.ring[this.writeIdx] = uuid
    this.set.add(uuid)
    this.writeIdx = (this.writeIdx + 1) % this.capacity
  }

  has(uuid: string): boolean {
    return this.set.has(uuid)
  }

  clear(): void {
    this.set.clear()
    this.ring.fill(undefined)
    this.writeIdx = 0
  }
}

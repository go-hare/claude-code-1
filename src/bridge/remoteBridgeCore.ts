// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
/**
 * Env-less Remote Control bridge core.
 *
 * "Env-less" = no Environments API layer. Distinct from "CCR v2" (the
 * /worker/* transport protocol) — the env-based path (replBridge.ts) can also
 * use CCR v2 transport via CLAUDE_CODE_USE_CCR_V2. This file is about removing
 * the poll/dispatch layer, not about which transport protocol is underneath.
 *
 * Unlike initBridgeCore (env-based, ~2400 lines), this connects directly
 * to the session-ingress layer without the Environments API work-dispatch
 * layer:
 *
 *   1. POST /v1/code/sessions              (OAuth, no env_id)  → session.id
 *   2. POST /v1/code/sessions/{id}/bridge  (OAuth)             → {worker_jwt, expires_in, api_base_url, worker_epoch}
 *      Each /bridge call bumps epoch — it IS the register. No separate /worker/register.
 *   3. createV2ReplTransport(worker_jwt, worker_epoch)         → SSE + CCRClient
 *   4. createTokenRefreshScheduler                             → proactive /bridge re-call (new JWT + new epoch)
 *   5. 401 on SSE → rebuild transport with fresh /bridge credentials (same seq-num)
 *
 * No register/poll/ack/stop/heartbeat/deregister environment lifecycle.
 * The Environments API historically existed because CCR's /worker/*
 * endpoints required a session_id+role=worker JWT that only the work-dispatch
 * layer could mint. Server PR #292605 (renamed in #293280) adds the /bridge endpoint as a direct
 * OAuth→worker_jwt exchange, making the env layer optional for REPL sessions.
 *
 * Gated by `tengu_bridge_repl_v2` GrowthBook flag in initReplBridge.ts.
 * REPL-only — daemon/print stay on env-based.
 */

import { feature } from 'bun:bundle'
import { randomUUID } from 'crypto'
import axios from 'axios'
import {
  createV2ReplTransport,
  type ReplBridgeTransport,
} from './replBridgeTransport.js'
import { buildCCRv2SdkUrl } from './workSecret.js'
import { toCompatSessionId } from './sessionIdCompat.js'
import { FlushGate } from './flushGate.js'
import { createTokenRefreshScheduler } from './jwtUtils.js'
import {
  CLOSE_CODE_RECOVERY,
  computeRecoveryLeakCeilingMs,
  createHeartbeatRecoveryBudget,
  createRecoveryFlight,
  type DeferredClose,
  disposeTransportClose,
  evaluateEpochStaleRecoveryBudget,
  evaluateClockSkewAwareRemint,
  evaluateRecoverableCloseBudgets,
  classifyProactiveRemintResult,
  formatCloseCause,
  formatOAuthAdoptRetryStatus,
  formatRemintExhaustedMessage,
  formatRemintRetryStatus,
  isEpochStaleRecoverableClose,
  isRecoverableCloseCode,
  isTransientMidReplyUnavailableClose,
  noteHealthyAuthBeat,
  noteRecoverySuccess,
  CLAUDE_AI_LOGIN_EXPIRED_RESTORE_DETAIL,
  CLAUDE_AI_LOGIN_EXPIRED_THEN_REMOTE_CONTROL_DETAIL,
  CLAUDE_AI_LOGIN_REJECTED_DETAIL,
  JWT_REFRESH_NO_OAUTH_DETAIL,
  OAUTH_REAUTH_REQUIRED_DETAIL,
  OAUTH_TOKEN_UNAVAILABLE_RESTORE_DETAIL,
  oauthAdoptBackoffMs,
  type RecoveryBudgetCounters,
  REMINT_EXHAUSTED_DETAIL,
  remintBackoffMs,
  PREVIOUS_SESSION_UNAVAILABLE_DETAIL,
  SESSION_TELEPORTED_DETAIL,
} from './remintRecovery.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  isValidChromeSiteName,
  resolveChromeSiteForPermissionPrompt,
} from '../utils/claudeInChrome/chromeCallPermission.js'
import {
  getReplBridgeSessionId,
  isTeleportedSessionId,
  setReplBridgeSessionId,
} from '../bootstrap/state.js'
import {
  enrollTrustedDevice,
  clearTrustedDeviceTokenCache,
  getTrustedDeviceToken,
  getTrustedDeviceTokenIfGateOn,
  isTrustedDeviceActiveForOrg,
  isTrustedDeviceGateEnabled,
  retryAfterTrustedDeviceRenew,
} from './trustedDevice.js'
import {
  getEnvLessBridgeConfig,
  type EnvLessBridgeConfig,
} from './envLessBridgeConfig.js'
import {
  type BridgeSlashCommand,
  type BridgeSlashCommandInput,
  buildBridgeCostMetadata,
  createBridgeSideQuestionHandler,
  getBridgeInitializeCommands,
  handleIngressMessage,
  handleServerControlRequest,
  type InboundQueuedNotificationFrame,
  makeResultMessage,
  makeWorkerShuttingDownMessage,
  isEligibleBridgeMessage,
  extractTitleText,
  shouldReportRunningForMessage,
  shouldReportRunningForMessages,
  BoundedUUIDSet,
  type ServerControlRequestHandlers,
} from './bridgeMessaging.js'
import {
  type AccountIdentitySnapshot,
  type TrackedInboundBridgeMessage,
  BridgeAccountIdentityWatcher,
  BridgeTitleSyncCoordinator,
  InboundBridgeRequeueTracker,
  RemoteQuestionCardAnswerMerger,
  buildActiveGoalBridgeFrame,
  buildLiveTaskOutputBridgeFrame,
  buildModelFallbackBridgeFrame,
  buildSessionTitleChangedBridgeFrame,
  classifyBridgeMessageOrigin,
  extractBridgeMessageText,
  extractRequeueableBridgeContent,
  replaceBridgeMessageText,
  resolveBridgeCodeModePropagation,
  sharedBridgeClockSkew,
  sharedTranscriptUploadBarrier,
  shouldRetryTransientBridgeRefusal,
} from './wave345BridgeRuntime.js'
import {
  clearBridgeSessionMeta,
  saveBridgeSessionMeta,
} from './bridgeSessionMeta.js'
import { resolveForkSessionTitle } from './createSession.js'
import {
  isArchiveSuccessStatus,
  registerBridgePlaceholder,
  removeBridgePlaceholder,
  sweepBridgePlaceholders,
} from './bridgePlaceholders.js'
import { logBridgeSkip } from './debugUtils.js'
import { logForDebugging } from '../utils/debug.js'
import { logForDiagnosticsNoPII } from '../utils/diagLogs.js'
import {
  classifyAccountIdentityChange,
  classifyMissingOAuthToken,
  formatSignedOutStoppingLog,
  HELD_REPLY_ACCOUNT_CHANGED,
  HOST_ACCOUNT_CHANGED_HINT,
  hostHintForTeardownReason,
  SIGNED_OUT_CLI_HINT,
  teardownReasonForMissingOAuth,
} from './hostSignedOut.js'
import {
  formatNonOrigin403RecoverLog,
  recovered403EventName,
  takeFirstInEpisodeFlag,
  type FirstInEpisodeLatch,
  type NonOrigin403Streak,
} from '../cli/transports/nonOrigin403.js'
import { isInProtectedNamespace } from '../utils/envUtils.js'
import { errorMessage } from '../utils/errors.js'
import { sleep } from '../utils/sleep.js'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import type {
  ReplBridgeHandle,
  BridgeState,
  ReplBridgeTeardownOpts,
} from './replBridge.js'
import type { Message } from '../types/message.js'
import type { SDKMessage } from '../entrypoints/agentSdkTypes.js'
import type {
  SDKControlRequest,
  SDKControlResponse,
} from '../entrypoints/sdk/controlTypes.js'
import type { StdoutMessage } from '../entrypoints/sdk/controlTypes.js'
import type { PermissionMode } from '../utils/permissions/PermissionMode.js'
import {
  getCurrentSessionState,
  onSessionViewModeChanged,
  setSessionMetadataChangedListener,
  type RequiresActionDetails,
  type SessionState,
} from '../utils/sessionState.js'
import {
  createTurnEndPendingHoldState,
  holdAtTurnEnd,
  keepsTurnEnded,
  noteScriptPromptsShown,
  noteStateReported,
  reportAfterTurnEnded,
  shouldSkipIdleTouchOnHostExit,
  type TurnEndPendingMetadataReporter,
} from './turnEndPendingHold.js'
import {
  buildDroppedPeerMessageHoldFrame,
  type PeerReceiptDropReason,
} from '../utils/peerAdmission.js'
import { buildUserDialogRequiresActionDetails } from '../utils/userDialog.js'
import { generateShortWordSlug } from '../utils/words.js'

/**
 * StdoutMessage with optional session_id. The transport layer accepts
 * StdoutMessage but we add session_id at runtime. Using optional because
 * the type system can't verify that adding session_id to a union type
 * is always valid, even though it is at runtime.
 *
 * We need to use 'as StdoutMessage' when passing to transport because
 * TypeScript can't verify that objects with session_id are valid StdoutMessage.
 */
type TransportMessage = StdoutMessage & { session_id?: string }

/**
 * densable 2.1.248 #31 official strings (sendControlRequest / cancel).
 * Gold: `[remote-bridge] Not forwarding request_user_dialog while writes
 * are gated / transport recovering (local-only): ${id}`
 * and `Local-only retract of a declined dialog forward request_id=`.
 */
export const NOT_FORWARDING_GATED_DIALOG =
  '[remote-bridge] Not forwarding request_user_dialog while writes are gated / transport recovering (local-only):'
export const LOCAL_ONLY_RETRACT =
  '[remote-bridge] Local-only retract of a declined dialog forward request_id='

/** Official 248 pe entry. */
export type PendingControlForward = {
  request: SDKControlRequest
  details?: RequiresActionDetails
}

export function isBridgePermissionForwardSubtype(
  subtype: string | undefined,
): subtype is 'can_use_tool' | 'request_user_dialog' {
  return subtype === 'can_use_tool' || subtype === 'request_user_dialog'
}

/**
 * Official 248 remote-bridge pe / Ze / ot / xi host (closure locals in
 * densable). Leftover-readable names; comments cite official names.
 * Hht (attestation resolvedPromptRequestIds) has no leftover host — ot
 * still deletes pe/Ze; do not invent attestation.
 */
export function createRemoteBridgePendingForwards(): {
  /** official pe */
  readonly pendingControlForwards: Map<string, PendingControlForward>
  /** official Ze — shown local-only, not forwarded */
  readonly localOnlyDialogForwards: Set<string>
  noteForward(request: SDKControlRequest, details?: RequiresActionDetails): void
  markLocalOnly(requestId: string): void
  /** official cancel: `if (Ze.delete(e)) { pe.delete(e); return }` */
  retractLocalOnly(requestId: string): boolean
  /** official ot(e,r) without Hht */
  forgetPendingForward(requestId: string): void
  /**
   * official setOnConnect: `if (pe.size>0) { findLast details; ye;
   * Ze.clear() }`. pe stays so xi can still return requests.
   */
  onReconnect(): {
    reemit: boolean
    details: RequiresActionDetails | undefined
  }
  /** official xi */
  getPendingPrompts(): SDKControlRequest[]
} {
  const pendingControlForwards = new Map<string, PendingControlForward>()
  const localOnlyDialogForwards = new Set<string>()
  return {
    pendingControlForwards,
    localOnlyDialogForwards,
    noteForward(request, details) {
      pendingControlForwards.delete(request.request_id)
      pendingControlForwards.set(
        request.request_id,
        details ? { request, details } : { request },
      )
      localOnlyDialogForwards.delete(request.request_id)
    },
    markLocalOnly(requestId) {
      localOnlyDialogForwards.add(requestId)
    },
    retractLocalOnly(requestId) {
      if (!localOnlyDialogForwards.delete(requestId)) return false
      pendingControlForwards.delete(requestId)
      return true
    },
    forgetPendingForward(requestId) {
      localOnlyDialogForwards.delete(requestId)
      pendingControlForwards.delete(requestId)
    },
    onReconnect() {
      if (pendingControlForwards.size === 0) {
        return { reemit: false, details: undefined }
      }
      const details = [...pendingControlForwards.values()].findLast(
        t => t.details !== undefined,
      )?.details
      localOnlyDialogForwards.clear()
      return { reemit: true, details }
    },
    getPendingPrompts() {
      localOnlyDialogForwards.clear()
      return [...pendingControlForwards.values()].map(e => e.request)
    },
  }
}

const ANTHROPIC_VERSION = '2023-06-01'

// Telemetry discriminator for ws_connected. 'initial' is the default and
// never passed to rebuildTransport (which can only be called post-init);
// Exclude<> makes that constraint explicit at both signatures.
type ConnectCause = 'initial' | 'proactive_refresh' | 'auth_401_recovery'

function oauthHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
  }
}

export type EnvLessBridgeParams = {
  baseUrl: string
  orgUUID: string
  title: string
  /** Optional parent session title when minting a forked remote bridge session (#1601 / #1686). */
  forkFromTitle?: string
  getAccessToken: () => string | undefined
  onAuth401?: (staleAccessToken: string) => Promise<boolean>
  /**
   * Converts internal Message[] → SDKMessage[] for writeMessages() and the
   * initial-flush/drain paths. Injected rather than imported — mappers.ts
   * transitively pulls in src/commands.ts (entire command registry + React
   * tree) which would bloat bundles that don't already have it.
   */
  toSDKMessages: (messages: Message[]) => SDKMessage[]
  initialHistoryCap: number
  initialMessages?: Message[]
  onInboundMessage?: (msg: SDKMessage) => void | Promise<void>
  /**
   * Fired on each title-worthy user message seen in writeMessages() until
   * the callback returns true (done). Mirrors replBridge.ts's onUserMessage —
   * caller derives a title and PATCHes /v1/sessions/{id} so auto-started
   * sessions don't stay at the generic fallback. The caller owns the
   * derive-at-count-1-and-3 policy; the transport just keeps calling until
   * told to stop. sessionId is the raw cse_* — updateBridgeSessionTitle
   * retags internally.
   */
  onUserMessage?: (text: string, sessionId: string) => boolean
  onPermissionResponse?: (response: SDKControlResponse) => void
  onInterrupt?: () => void
  onStopTask?: (taskId: string) => Promise<unknown>
  onSetModel?: (
    model: string | undefined,
    // biome-ignore lint/suspicious/noConfusingVoidType: load-bearing, see bridgeMessaging.ts
  ) => void | { ok: true } | { ok: false; error: string }
  onSetMaxThinkingTokens?: (maxTokens: number | null) => void
  onSetPermissionMode?: (
    mode: PermissionMode,
  ) => { ok: true } | { ok: false; error: string }
  onSetMcpPermissionModeOverride?: (
    serverName: string,
    mode: string | null,
  ) => { ok: true; warning?: string } | { ok: false; error: string }
  /**
   * Official leftover Pi / MCc onRenameSession. Control subtype
   * rename_session. `{ok:false}` → error control_response.
   */
  onRenameSession?: (
    title: string,
  ) => { ok: true } | { ok: false; error: string }
  /** densable 2.1.247 `onGetWorkspaceDiff` — RC working-tree diff pull. */
  onGetWorkspaceDiff?: (signal: AbortSignal) => Promise<unknown>
  /** Official 2.1.336 (#163): Remote Control `/btw` (`side_question`) handler override. */
  onSideQuestion?: ServerControlRequestHandlers['onSideQuestion']
  /** Official 2.1.336 (#163): fallback CacheSafeParams builder for `/btw` before any turn completes. */
  buildFallbackParams?: ServerControlRequestHandlers['buildFallbackParams']
  /** Official 2.1.339 (#5): live/paginated task output callback for running commands. */
  onGetTaskOutput?: ServerControlRequestHandlers['onGetTaskOutput']
  /** Official 2.1.345 (#392): Fast mode state & toggle callbacks for claude.ai/code model menu. */
  getFastModeSnapshot?: ServerControlRequestHandlers['getFastModeSnapshot']
  onSetFastMode?: ServerControlRequestHandlers['onSetFastMode']
  /** Official 2.1.340 (#195): expandable workspace diff context reader. */
  onReadDiffContext?: ServerControlRequestHandlers['onReadDiffContext']
  /** Official 2.1.337 (`QFl`): generic inbound queued_notification handler. */
  onQueuedNotification?: (frame: InboundQueuedNotificationFrame) => void
  /** Official 2.1.337 (`e1l`): 12 bridge control_request handlers. */
  onSetColor?: ServerControlRequestHandlers['onSetColor']
  onFileSuggestions?: ServerControlRequestHandlers['onFileSuggestions']
  onGetContextUsage?: ServerControlRequestHandlers['onGetContextUsage']
  onMcpStatus?: ServerControlRequestHandlers['onMcpStatus']
  onMcpAuthenticate?: ServerControlRequestHandlers['onMcpAuthenticate']
  onMcpOauthCallbackUrl?: ServerControlRequestHandlers['onMcpOauthCallbackUrl']
  onMcpReconnect?: ServerControlRequestHandlers['onMcpReconnect']
  onApplyFlagSettings?: ServerControlRequestHandlers['onApplyFlagSettings']
  onMcpSetServers?: ServerControlRequestHandlers['onMcpSetServers']
  onBackgroundTasks?: ServerControlRequestHandlers['onBackgroundTasks']
  isBackgroundTasksDisabled?: ServerControlRequestHandlers['isBackgroundTasksDisabled']
  onCancelAsyncMessage?: ServerControlRequestHandlers['onCancelAsyncMessage']
  onForkConversation?: ServerControlRequestHandlers['onForkConversation']
  /** Official 2.1.340 (#159): requeue unread inbound messages on shutdown/restart. */
  onRequeueUnreadMessages?: (messages: TrackedInboundBridgeMessage[]) => void
  /** Official 2.1.340 (#169): read current signed-in account identity to detect account switch. */
  getAccountIdentity?: () => AccountIdentitySnapshot | null | undefined
  /** Official 2.1.341 (#235) & 2.1.345 (#338): custom title loaded from transcript tail. */
  initialCustomTitle?: string
  /** Official 2.1.339 (#4): whether Code Mode opt-in is active for Remote Control propagation. */
  codeModeOptIn?: boolean
  /**
   * Official 2.1.323 #2119 + 2.1.328 #592 (`backgroundHold` / `runningHold`):
   * hold Remote Control state at `'running'` only while a turn or background
   * subagents are actually active; idle Desktop/VS Code sessions turning
   * Remote Control on must report `'idle'`.
   */
  backgroundHold?: {
    holdsRunning: () => boolean
    queuedTurnCount?: () => number
    isTurnUnderWay?: () => boolean
    sessionState?: () => 'idle' | 'running' | 'requires_action'
  }
  /**
   * Official 2.1.326 #94: initial worker state when Remote Control is turned on
   * (e.g. `'running'` when a tool or turn is already in progress in the terminal).
   */
  initialWorkerState?: 'idle' | 'running'
  /** #1860: Provide slash commands to deduplicate and advertise on `initialize`. */
  getInitializeCommands?: () => readonly BridgeSlashCommandInput[]
  onStateChange?: (state: BridgeState, detail?: string) => void
  /**
   * When true, skip opening the SSE read stream — only the CCRClient write
   * path is activated. Threaded to createV2ReplTransport and
   * handleServerControlRequest.
   */
  outboundOnly?: boolean
  /** Free-form tags for session categorization (e.g. ['ccr-mirror']). */
  tags?: string[]
  /**
   * densable sessionGroupingId (He) → handle.sessionGroupingId → rit GROUPING.
   * Optional until bootstrap currentSessionBridgeGroupingId is fully densified.
   */
  sessionGroupingId?: string
  /**
   * densable reattachSessionId (se) — resume an existing cse_* session
   * (left-arrow / teleport child). Unarchives then reuses the id; on gone
   * falls back to createCodeSession.
   */
  reattachSessionId?: string
  /**
   * densable reattachSequenceNum (ie) → createV2ReplTransport initialSequenceNum
   * so SSE resumes from the parent high-water mark (CLAUDE_BRIDGE_REATTACH_SEQ).
   */
  reattachSequenceNum?: number
  /**
   * densable noHistoryBackfill (ie from q5o / NO_BACKFILL env) — force skip of
   * initial history flush + stamp handle/meta so title/history cannot leak into
   * a connected RC session on non-owner / suppressed reattach (2.1.228 #5).
   */
  noHistoryBackfill?: boolean
  /**
   * densable reattachOrFail (o / ae) — gone / teleported / missing pointer
   * fail terminally instead of minting fresh.
   */
  reattachOrFail?: boolean
  /** densable reattachOrigin (s / de) — analytics on gone mint / fail. */
  reattachOrigin?: string
  /** densable onReattachGoneBounce (u). */
  onReattachGoneBounce?: () => void
  /** densable onReattachPointerDead (p) — tombstone the gone pointer. */
  onReattachPointerDead?: () => void
  /**
   * densable mOp `neutralFallbackTitle:c` — when unarchive is `gone` and we mint
   * a fresh server session, createCodeSession title is reset to this (or a new
   * slug) so the resumed conversation title is not stamped onto the new remote
   * session. densable: `Pe=c??\`${xAt()}-${Aet()}\``. Owner-mismatch mint in
   * init keeps the caller-supplied title (same as densable).
   */
  neutralFallbackTitle?: string
  /**
   * densable leftover `Ne` / `onTransportPersistenceReady`.
   * Official @215484192: `$t=qt.getInternalEventWriter?.()`,
   * `en=qt.getInternalEventReaders?.()`, `if($t&&en)Ne($t,en)` after
   * `ws_connected`, before `flushHistory`.
   */
  onTransportPersistenceReady?: (
    writer: (
      eventType: string,
      payload: Record<string, unknown>,
      options?: Record<string, unknown>,
    ) => Promise<void>,
    readers: {
      readMain: () => Promise<{
        events?: Array<{ payload?: { uuid?: string } }>
      } | null>
      readSubagents: () => Promise<{
        events?: Array<{ payload?: { uuid?: string } }>
      } | null>
    },
  ) => void
}

/**
 * Official 2.1.326 #239 (`uJi`): filter SDK messages for bridge streaming
 * forwarding. Drops empty keepalive `ping` stream events while allowing partial
 * `stream_event` text/thinking/tool deltas to stream to claude.ai / mobile.
 */
export function filterStreamEventForBridge(msg: SDKMessage): boolean {
  if (msg.type !== 'stream_event') return true
  const ev = (msg as { event?: { type?: unknown } }).event
  if (ev && ev.type === 'ping') return false
  return true
}

/**
 * Official 2.1.326 #254: build `RequiresActionDetails` for a `can_use_tool`
 * permission request, including `chrome_site` for Claude in Chrome tools even
 * when the site is already allowed so claude.ai names the target site.
 */
export function buildCanUseToolDetailsPayload(
  requestId: string,
  inner: Record<string, unknown>,
): RequiresActionDetails & { chrome_site?: string } {
  const toolName =
    typeof inner.tool_name === 'string' && inner.tool_name
      ? inner.tool_name
      : 'Tool'
  const toolUseId =
    typeof inner.tool_use_id === 'string' ? inner.tool_use_id : ''
  const inputObj =
    inner.input && typeof inner.input === 'object'
      ? (inner.input as Record<string, unknown>)
      : {}
  const rawCommand =
    typeof inputObj.command === 'string' ? inputObj.command : undefined

  const explicitChromeSite =
    typeof inner.chrome_site === 'string' &&
    isValidChromeSiteName(inner.chrome_site)
      ? inner.chrome_site
      : undefined
  const isChromeTool = toolName.startsWith('mcp__claude-in-chrome__')
  const chromeSite =
    explicitChromeSite ??
    (isChromeTool
      ? resolveChromeSiteForPermissionPrompt(toolUseId, inputObj)
      : undefined)

  const explicitDesc =
    typeof inner.description === 'string' && inner.description
      ? inner.description
      : typeof inputObj.description === 'string' && inputObj.description
        ? inputObj.description
        : undefined
  let actionDescription =
    explicitDesc ??
    (rawCommand
      ? rawCommand.slice(0, 160)
      : chromeSite
        ? `Approve or deny ${toolName} on ${chromeSite}`
        : `Approve or deny ${toolName}`)
  if (chromeSite && !actionDescription.includes(chromeSite)) {
    actionDescription = `${actionDescription} (${chromeSite})`
  }
  return {
    tool_name: toolName,
    display_tool_name: toolName,
    action_description: actionDescription,
    ...(rawCommand ? { raw_command: rawCommand } : {}),
    ...(chromeSite ? { chrome_site: chromeSite } : {}),
    tool_use_id: toolUseId,
    request_id: requestId,
    input: inputObj,
  }
}

/**
 * Official 2.1.328 (#592): compute the effective initial worker status when
 * Remote Control is turned on in Desktop/VS Code/CLI. An idle session with no
 * active turn, no queued turns, and no running background subagents MUST start
 * as `'idle'` rather than `'running'`.
 */
export function resolveInitialRemoteWorkerState(opts: {
  isTurnUnderWay?: boolean
  holdsRunning?: boolean
  queuedTurnCount?: number
  explicitInitialState?: 'idle' | 'running'
}): 'idle' | 'running' {
  if (
    opts.isTurnUnderWay === true ||
    opts.holdsRunning === true ||
    (opts.queuedTurnCount ?? 0) > 0
  ) {
    return 'running'
  }
  if (
    opts.isTurnUnderWay === false &&
    opts.holdsRunning === false &&
    (opts.queuedTurnCount ?? 0) === 0
  ) {
    return 'idle'
  }
  return opts.explicitInitialState ?? 'idle'
}

/**
 * Create a session, fetch a worker JWT, connect the v2 transport.
 *
 * Returns null on any pre-flight failure (session create failed, /bridge
 * failed, transport setup failed). Caller (initReplBridge) surfaces this
 * as a generic "initialization failed" state.
 */
export async function initEnvLessBridgeCore(
  params: EnvLessBridgeParams,
): Promise<ReplBridgeHandle | null> {
  const {
    baseUrl,
    orgUUID,
    title,
    forkFromTitle,
    getAccessToken,
    onAuth401,
    toSDKMessages,
    initialHistoryCap,
    initialMessages,
    onInboundMessage,
    onUserMessage,
    onPermissionResponse,
    onInterrupt,
    onStopTask,
    onSetModel,
    onSetMaxThinkingTokens,
    onSetPermissionMode,
    onSetMcpPermissionModeOverride,
    onRenameSession,
    onGetWorkspaceDiff,
    onSideQuestion: onSideQuestionParam,
    buildFallbackParams: buildFallbackParamsParam,
    onGetTaskOutput,
    getFastModeSnapshot,
    onSetFastMode,
    onReadDiffContext,
    onQueuedNotification,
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
    onRequeueUnreadMessages,
    getAccountIdentity,
    initialCustomTitle,
    codeModeOptIn,
    onStateChange,
    outboundOnly,
    tags,
    sessionGroupingId,
    reattachSessionId,
    reattachSequenceNum,
    noHistoryBackfill: noHistoryBackfillOpt,
    reattachOrFail,
    reattachOrigin,
    onReattachGoneBounce,
    onReattachPointerDead,
    neutralFallbackTitle,
    onTransportPersistenceReady,
    backgroundHold,
    initialWorkerState,
  } = params

  const effectiveInitialWorkerState = resolveInitialRemoteWorkerState({
    isTurnUnderWay: backgroundHold?.isTurnUnderWay?.(),
    holdsRunning: backgroundHold?.holdsRunning(),
    queuedTurnCount: backgroundHold?.queuedTurnCount?.(),
    explicitInitialState: initialWorkerState,
  })
  let replyTurnActive = effectiveInitialWorkerState === 'running'
  const MAX_LIVE_BRIDGE_MESSAGES = 500
  const liveBridgeMessages: Message[] = initialMessages
    ? initialMessages.slice(-MAX_LIVE_BRIDGE_MESSAGES)
    : []
  const cancellableControlRequests = new Map<string, AbortController>()
  // Official 2.1.339–2.1.345 shared bridge trackers (v2 parity with v1)
  const questionCardMerger = new RemoteQuestionCardAnswerMerger()
  const inboundRequeueTracker = new InboundBridgeRequeueTracker()
  const accountIdentityWatcher = new BridgeAccountIdentityWatcher()
  const titleSyncCoordinator = new BridgeTitleSyncCoordinator()
  const initialAccountIdentity = getAccountIdentity?.()
  accountIdentityWatcher.recordInitialIdentity(initialAccountIdentity)
  titleSyncCoordinator.seedFromTail(initialCustomTitle ?? title)
  const codeModeDecision = resolveBridgeCodeModePropagation({
    codeModeOptIn: Boolean(codeModeOptIn),
    isRemoteControl: true,
  })
  if (codeModeDecision.codeModeRouted) {
    logForDebugging(
      `[remote-bridge] Code Mode enabled in Remote Control (${codeModeDecision.codeModeWhy})`,
    )
  }
  let transientRefusalAttempts = 0

  const cfg = await getEnvLessBridgeConfig()

  const etherealMistEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_ethereal_mist',
    true,
  )

  // densable zs: first recover/fail in the episode reports 1, later 0.
  const nonOrigin403Episode: FirstInEpisodeLatch = { seen: false }
  function onNonOrigin403Recover(streak: NonOrigin403Streak): void {
    logForDebugging(formatNonOrigin403RecoverLog(streak))
    const streakS = Math.round((streak.lastAtMs - streak.startedAtMs) / 1000)
    logEvent(recovered403EventName(streak.source), {
      attempts: streak.attempts,
      streak_s: streakS,
      first_in_episode: takeFirstInEpisodeFlag(nonOrigin403Episode),
    })
  }

  const nonOrigin403 = {
    enabled: etherealMistEnabled,
    onRecover: onNonOrigin403Recover,
  }

  // ── 1. Create or reattach session ───────────────────────────────────────
  const initialAccessToken = getAccessToken()
  if (!initialAccessToken) {
    logForDebugging('[remote-bridge] No OAuth token')
    return null
  }
  // Stable non-undefined fallback for nested async paths (tsc control-flow).
  const fallbackAccessToken: string = initialAccessToken

  // densable Hzu: reattachSessionId → unarchive → reuse Se; gone → mint fresh.
  // `isReattaching` tracks whether the final sessionId is the reattached one
  // (affects archive-on-creds-fail: densable skips archive when reattaching).
  let isReattaching = Boolean(reattachSessionId)
  // densable Ge: set when unarchive is gone and we mint a *new* server session.
  // flushHistory of local prior conversation into that fresh session is the
  // 2.1.224 #19 bug (old history appears on a newly minted remote session).
  // densable 2.1.228 #5: q5o/NO_BACKFILL also forces Ge before connect.
  let skipInitialHistoryFlush = noHistoryBackfillOpt === true
  // densable Pe=n — createCodeSession title; reset to neutral on mint-after-gone.
  let sessionTitle = title
  if (forkFromTitle !== undefined) {
    sessionTitle =
      resolveForkSessionTitle({
        explicitTitle: title,
        parentTitle: forkFromTitle,
        fallbackTitle: 'Forked session',
      }) ?? 'Forked session'
  }
  let sessionId: string

  async function mintFreshSession(): Promise<CodeSessionCreateResult> {
    const created = await withRetry(
      () =>
        createCodeSession(
          baseUrl,
          // Prefer a fresh token if the caller refreshed mid-flight.
          getAccessToken() ?? fallbackAccessToken,
          sessionTitle,
          cfg.http_timeout_ms,
          tags,
          sessionGroupingId,
        ),
      'createCodeSession',
      cfg,
    )
    if (typeof created === 'string') {
      logForDebugging(`[remote-bridge] Created session ${created}`)
      logForDiagnosticsNoPII('info', 'bridge_repl_v2_session_created')
    }
    return created
  }

  /** densable Ot — 401 soe → kt; else mr(PAi). 2-arg onStateChange only. */
  function reportSessionCreateFailure(created: CodeSessionCreateResult): void {
    if (created !== null && isNonTerminalBridgeFailure(created)) {
      onStateChange?.('failed', CLAUDE_AI_LOGIN_REJECTED_DETAIL)
      logBridgeSkip('v2_session_create_oauth_rejected', undefined, true)
      return
    }
    onStateChange?.(
      'failed',
      formatCodeSessionCreateFailure(
        isTerminalBridgeFailure(created) ? created : null,
        { groupingId: sessionGroupingId },
      ),
    )
    logBridgeSkip('v2_session_create_failed', undefined, true)
  }

  if (reattachSessionId && isTeleportedSessionId(reattachSessionId)) {
    if (reattachOrFail) {
      logForDebugging(
        `[remote-bridge] Reattach-or-fail: ${reattachSessionId} is teleported; failing terminally instead of minting fresh`,
      )
      logForDiagnosticsNoPII(
        'info',
        'bridge_repl_v2_revive_reattach_teleported',
      )
      onReattachPointerDead?.()
      onStateChange?.('failed', PREVIOUS_SESSION_UNAVAILABLE_DETAIL)
      logBridgeSkip('v2_revive_reattach_teleported', undefined, true)
      logEvent('tengu_bridge_connect', {
        event:
          'bridge_connect_reattach_teleported' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return null
    }
    logForDebugging(
      `[remote-bridge] Reattach suppressed for teleported session ${reattachSessionId} — minting fresh`,
    )
    const minted = await mintFreshSession()
    if (typeof minted !== 'string') {
      reportSessionCreateFailure(minted)
      return null
    }
    sessionId = minted
    isReattaching = false
  } else if (reattachSessionId) {
    sessionId = reattachSessionId
    logForDebugging(`[remote-bridge] Reattaching to session ${sessionId}`)
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_session_reattached')
    const unarchiveResult = await withRetry(
      () =>
        unarchiveSession(
          sessionId,
          baseUrl,
          getAccessToken() ?? fallbackAccessToken,
          orgUUID,
          cfg.http_timeout_ms,
        ),
      'unarchiveSession',
      cfg,
    )
    if (unarchiveResult?.outcome === 'elevated_auth') {
      logForDebugging(
        `[remote-bridge] Reattach ${sessionId}: unarchive elevated-auth (${unarchiveResult.reason}) — surfacing auth failure, pointer preserved`,
      )
      logForDiagnosticsNoPII('info', 'bridge_repl_v2_reattach_elevated_auth')
      const fail =
        unarchiveResult.reason === 'untrusted_device' &&
        !isTrustedDeviceActiveForOrg()
          ? {
              terminal: true as const,
              reason: 'request_rejected' as const,
              status: 403,
            }
          : {
              terminal: true as const,
              reason: unarchiveResult.reason,
            }
      onStateChange?.('failed', formatBridgeCredentialFailure(fail))
      logBridgeSkip('v2_reattach_elevated_auth', undefined, true)
      logEvent('tengu_bridge_connect', {
        event:
          'bridge_connect_reattach_elevated_auth' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return null
    }
    if (unarchiveResult?.outcome === 'gone' && reattachOrFail) {
      logForDebugging(
        `[remote-bridge] Reattach-or-fail: ${sessionId} gone (unarchive ${String(unarchiveResult.status)}); failing terminally instead of minting fresh`,
      )
      logForDiagnosticsNoPII('info', 'bridge_repl_v2_revive_reattach_gone')
      onReattachGoneBounce?.()
      onReattachPointerDead?.()
      onStateChange?.('failed', PREVIOUS_SESSION_UNAVAILABLE_DETAIL)
      logBridgeSkip('v2_revive_reattach_gone', undefined, true)
      logEvent('tengu_bridge_connect', {
        event:
          'bridge_connect_reattach_gone' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        reattach_origin:
          reattachOrigin as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return null
    }
    if (unarchiveResult?.outcome === 'gone') {
      logForDebugging(
        `[remote-bridge] Reattach ${sessionId} gone (unarchive ${String(unarchiveResult.status)}); minting fresh session`,
      )
      logForDiagnosticsNoPII('info', 'bridge_repl_v2_reattach_fallback')
      logEvent('tengu_bridge_repl_env_expired_fresh_session', {
        v2: true,
        via: 'unarchive' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        reattach_origin:
          reattachOrigin as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      // densable Ge=!0 *before* mint: new server session must not receive
      // prior local history via initialMessages flush (#19).
      skipInitialHistoryFlush = true
      onReattachGoneBounce?.()
      // densable Pe=c??`${xAt()}-${Aet()}` — drop resumed-derived title when
      // the remote session is gone and we mint a new cse_* (#5 title path).
      sessionTitle =
        neutralFallbackTitle ?? `remote-control-${generateShortWordSlug()}`
      const minted = await mintFreshSession()
      if (typeof minted !== 'string') {
        reportSessionCreateFailure(minted)
        return null
      }
      sessionId = minted
      isReattaching = false
    }
    // unarchiveResult null = transient failure after retries; still try
    // /bridge — server may accept without unarchive (409 already-active).
  } else if (reattachOrFail) {
    logForDebugging(
      '[remote-bridge] Reattach-or-fail: no reattach pointer for this init; failing terminally instead of minting fresh',
    )
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_revive_fresh_refused')
    onReattachGoneBounce?.()
    onStateChange?.('failed', PREVIOUS_SESSION_UNAVAILABLE_DETAIL)
    logBridgeSkip('v2_revive_fresh_refused', undefined, true)
    logEvent('tengu_bridge_connect', {
      event:
        'bridge_connect_revive_fresh_refused' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return null
  } else {
    const minted = await mintFreshSession()
    if (typeof minted !== 'string') {
      reportSessionCreateFailure(minted)
      return null
    }
    sessionId = minted
  }

  // densable G7: mint-time write of cse_* so teleport zNn / remint suppress
  // do not depend on React ready/connected hooks (which race failed reconnect).
  setReplBridgeSessionId(sessionId)

  // densable 2.1.224 #28: if(!G)FLp(rt); ULp({skipSessionId:rt, archive:Zxr})
  // G = outboundOnly — mirror path does not claim placeholder ownership.
  // Register + sweep after session id is final, before /bridge credentials.
  if (!outboundOnly) {
    void registerBridgePlaceholder(sessionId)
  }
  void sweepBridgePlaceholders({
    baseUrl,
    getAccessToken: () => getAccessToken() ?? fallbackAccessToken,
    skipSessionId: sessionId,
    archive: id =>
      archiveSession(
        id,
        baseUrl,
        getAccessToken() ?? fallbackAccessToken,
        orgUUID,
        cfg.http_timeout_ms,
      ),
  })

  // Clear mint-time cse_* when abandoning this session (not transient reattach).
  // Keep cse_* on reattach fail so G7 teleport mark still matches for remint.
  const clearAbandonedBridgeSessionId = (): void => {
    if (getReplBridgeSessionId() === sessionId) {
      setReplBridgeSessionId(undefined)
    }
  }

  // ── 2. Fetch bridge credentials (POST /bridge → worker_jwt, expires_in, api_base_url) ──
  const credentialsResult = await withRetry(
    () =>
      fetchRemoteCredentials(
        sessionId,
        baseUrl,
        getAccessToken() ?? fallbackAccessToken,
        cfg.http_timeout_ms,
      ),
    'fetchRemoteCredentials',
    cfg,
  )
  if (!isRemoteCredentials(credentialsResult)) {
    if (isReattaching) {
      // densable: reattach /bridge fail is transient — surface retry prompt,
      // do NOT archive the parent session. Keep mint-time cse_* for G7.
      logForDebugging(
        `[remote-bridge] Reattach ${sessionId}: /bridge failed after unarchive; surfacing retry prompt`,
      )
      logForDiagnosticsNoPII('info', 'v2_remote_creds_reattach_transient')
      onStateChange?.(
        'failed',
        "Couldn't reconnect to your Remote Control session. Retry, or start a fresh session without --resume.",
      )
      logBridgeSkip('v2_remote_creds_reattach_transient', undefined, true)
      return null
    }
    const failDetail = isNonTerminalBridgeFailure(credentialsResult)
      ? CLAUDE_AI_LOGIN_EXPIRED_THEN_REMOTE_CONTROL_DETAIL
      : isTerminalBridgeFailure(credentialsResult)
        ? `Remote credentials rejected (${credentialsResult.reason})`
        : 'Remote credentials fetch failed — see debug log'
    onStateChange?.('failed', failDetail)
    logBridgeSkip(
      isNonTerminalBridgeFailure(credentialsResult)
        ? 'v2_remote_creds_oauth_rejected'
        : 'v2_remote_creds_failed',
      undefined,
      true,
    )
    clearAbandonedBridgeSessionId()
    void archiveSession(
      sessionId,
      baseUrl,
      getAccessToken() ?? fallbackAccessToken,
      orgUUID,
      cfg.http_timeout_ms,
    )
    return null
  }
  // Narrowed: isRemoteCredentials check above
  const credentials = credentialsResult
  logForDebugging(
    `[remote-bridge] Fetched bridge credentials (expires_in=${credentials.expires_in}s)`,
  )

  // ── 3. Build v2 transport (SSETransport + CCRClient) ────────────────────
  const sessionUrl = buildCCRv2SdkUrl(credentials.api_base_url, sessionId)
  logForDebugging(`[remote-bridge] v2 session URL: ${sessionUrl}`)

  let transport: ReplBridgeTransport
  try {
    transport = await createV2ReplTransport({
      sessionUrl,
      ingressToken: credentials.worker_jwt,
      sessionId,
      epoch: credentials.worker_epoch,
      heartbeatIntervalMs: cfg.heartbeat_interval_ms,
      heartbeatJitterFraction: cfg.heartbeat_jitter_fraction,
      // densable: initialSequenceNum only when still reattaching (ne?ie:void 0)
      initialSequenceNum: isReattaching ? reattachSequenceNum : undefined,
      // Per-instance closure — keeps the worker JWT out of
      // process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN, which mcp/client.ts
      // reads ungatedly and would otherwise send to user-configured ws/http
      // MCP servers. Frozen-at-construction is correct: transport is fully
      // rebuilt on refresh (rebuildTransport below).
      getAuthToken: () => credentials.worker_jwt,
      outboundOnly,
      nonOrigin403,
    })
  } catch (err) {
    logForDebugging(
      `[remote-bridge] v2 transport setup failed: ${errorMessage(err)}`,
      { level: 'error' },
    )
    onStateChange?.('failed', `Transport setup failed: ${errorMessage(err)}`)
    logBridgeSkip('v2_transport_setup_failed', undefined, true)
    // densable: skip archive on failed reattach transport so parent session
    // remains recoverable. Keep mint-time cse_* for G7 on reattach.
    if (!isReattaching) {
      clearAbandonedBridgeSessionId()
      void archiveSession(
        sessionId,
        baseUrl,
        getAccessToken() ?? fallbackAccessToken,
        orgUUID,
        cfg.http_timeout_ms,
      )
    }
    return null
  }
  logForDebugging(
    `[remote-bridge] v2 transport created (epoch=${credentials.worker_epoch})`,
  )
  onStateChange?.('ready')

  // ── 4. State ────────────────────────────────────────────────────────────

  // Echo dedup: messages we POST come back on the read stream. Seeded with
  // initial message UUIDs so server echoes of flushed history are recognized.
  // Both sets cover initial UUIDs — recentPostedUUIDs is a 2000-cap ring buffer
  // and could evict them after enough live writes; initialMessageUUIDs is the
  // unbounded fallback. Defense-in-depth; mirrors replBridge.ts.
  const recentPostedUUIDs = new BoundedUUIDSet(cfg.uuid_dedup_buffer_size)
  const initialMessageUUIDs = new Set<string>()
  if (initialMessages) {
    for (const msg of initialMessages) {
      initialMessageUUIDs.add(msg.uuid)
      recentPostedUUIDs.add(msg.uuid)
    }
  }

  // Defensive dedup for re-delivered inbound prompts (seq-num negotiation
  // edge cases, server history replay after transport swap).
  const recentInboundUUIDs = new BoundedUUIDSet(cfg.uuid_dedup_buffer_size)
  // Official 2.1.333 #225: deduplicate replayed interrupt control_requests across reconnects.
  const seenInterruptRequestIds = new BoundedUUIDSet(cfg.uuid_dedup_buffer_size)
  // Official 2.1.333 #225 (`ds` / `tl = 20000`): backoff when SSE keeps rejecting fresh credentials
  // with 401 before delivering any frame, preventing a tight CPU spin.
  let consecutiveEmpty401s = 0
  let seenFrameOnCurrentTransport = false
  const EMPTY_401_BACKOFF_CAP_MS = 20_000

  // FlushGate: queue live writes while the history flush POST is in flight,
  // so the server receives [history..., live...] in order.
  const flushGate = new FlushGate<Message>()
  // densable 2.1.248 #31 pe / Ze — pending permission forwards + local-only ids.
  const pendingForwards = createRemoteBridgePendingForwards()
  // Official 2.1.335 (#50) + #53 + #151: turn-end script/form pending hold &
  // focus view metadata sync on the production v2 RC path.
  const turnEndHoldState = createTurnEndPendingHoldState()
  let turnEnded = false
  let lastReportedBridgeState: SessionState =
    effectiveInitialWorkerState === 'running' ? 'running' : 'idle'
  const pendingHoldMetadataReporter: TurnEndPendingMetadataReporter = {
    reportMetadata: meta => {
      if (tornDown || permanentlyClosed) return
      transport.reportMetadata(meta)
    },
    buildPendingActionsPlural: (primary, others) => [primary, ...others],
  }
  const hasPendingElicitation = (): boolean =>
    [...pendingForwards.pendingControlForwards.values()].some(
      ({ request }) =>
        (request as { request?: { subtype?: string } }).request?.subtype ===
        'elicitation',
    )
  const unsubscribeViewModeSync = onSessionViewModeChanged(mode => {
    if (!tornDown && !permanentlyClosed) {
      transport.reportMetadata({ view_mode: mode })
    }
  })

  let initialFlushDone = false
  let tornDown = false
  // #1889: Set when transport closes permanently so in-flight history backfill
  // never calls drainFlushGate() or onStateChange('connected') after permanent close.
  let permanentlyClosed = false
  // #1767: Deduplicated mirror of remote rate_limit_info (supports clearing via null).
  let lastMirroredRateLimitJson: string | undefined

  function markFailedState(detail: string): void {
    permanentlyClosed = true
    if (!tornDown) {
      onStateChange?.('failed', detail)
    }
  }

  function mirrorRateLimitMetadata(info: Record<string, unknown> | null): void {
    if (tornDown || permanentlyClosed) return
    const serialized = JSON.stringify(info)
    if (lastMirroredRateLimitJson === serialized) return
    lastMirroredRateLimitJson = serialized
    transport.reportMetadata({ rate_limit_info: info })
  }
  // densable Tr / Fi / Xn / To / Vo — recovery ownership (not bare bool).
  const recoveryFlight = createRecoveryFlight()
  const authRecoveryInFlight = () => recoveryFlight.state.inFlight
  /**
   * densable 232 #39 — transport generation for onClose filtering.
   * Bumped when wiring a new transport; stale callbacks (old gen) are ignored
   * so rebuild/close of the previous transport cannot fail the session.
   */
  let transportGeneration = 0
  /**
   * densable Ei — close observed on the *current* generation while recovery
   * is in flight. Re-dispatched after recovery clears authRecoveryInFlight
   * so a new transport that dies mid-rebuild is not swallowed.
   */
  let deferredClose: DeferredClose | undefined
  // densable ms — leak ceiling for authRecoveryInFlight (Ls).
  const recoveryLeakCeilingMs = computeRecoveryLeakCeilingMs(cfg)
  // densable Ua / _o / Ws / Ba — recovery budgets.
  const heartbeatBudget = createHeartbeatRecoveryBudget()
  let recoveryBudgets: RecoveryBudgetCounters = {
    consecutiveRecoveries: 0,
    cred4094WithoutBeat: 0,
    epochStaleTimestamps: [],
  }
  // densable Ot() = tengu_bridge_recover_stale_epoch, default **false**.
  const recoverStaleEpochEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_bridge_recover_stale_epoch',
    false,
  )
  // densable ut() = tengu_bridge_recovery_patience, default true.
  const recoveryPatienceEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_bridge_recovery_patience',
    true,
  )
  /** densable ul() + th onConnect `_o=0` after a live transport is up. */
  function onHealthyTransport(): void {
    recoveryBudgets = noteRecoverySuccess(
      noteHealthyAuthBeat(recoveryBudgets, heartbeatBudget),
    )
  }
  // Latch for onUserMessage — flips true when the callback returns true
  // (policy says "done deriving"). sessionId is const (no re-create path —
  // rebuildTransport swaps JWT/epoch, same session), so no reset needed.
  let userMessageCallbackDone = !onUserMessage

  // Telemetry: why did onConnect fire? Set by rebuildTransport before
  // wireTransportCallbacks; read asynchronously by onConnect. Race-safe
  // because authRecoveryInFlight serializes rebuild callers, and a fresh
  // initEnvLessBridgeCore() call gets a fresh closure defaulting to 'initial'.
  let connectCause: ConnectCause = 'initial'

  // Deadline for onConnect after transport.connect(). Cleared by onConnect
  // (connected) and onClose (got a close — not silent). If neither fires
  // before cfg.connect_timeout_ms, onConnectTimeout emits — the only
  // signal for the `started → (silence)` gap.
  let connectDeadline: ReturnType<typeof setTimeout> | undefined
  function onConnectTimeout(cause: ConnectCause): void {
    if (tornDown) return
    logEvent('tengu_bridge_repl_connect_timeout', {
      v2: true,
      elapsed_ms: cfg.connect_timeout_ms,
      cause:
        cause as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
  }

  // Mirror external metadata updates from the live REPL into the bridge's
  // CCR worker channel. Without this, proactive wait/sleep only changes local
  // UI state and the web session detail falls back to the generic working
  // spinner because automation_state never reaches remote-control.
  setSessionMetadataChangedListener(
    metadata => {
      if (tornDown) return
      transport.reportMetadata(metadata)
    },
    { replayCurrent: true },
  )

  // ── 5. JWT refresh scheduler ────────────────────────────────────────────
  // Schedule a callback 5min before expiry (per response.expires_in). On fire,
  // re-fetch /bridge with OAuth → rebuild transport with fresh credentials.
  // Each /bridge call bumps epoch server-side, so a JWT-only swap would leave
  // the old CCRClient heartbeating with a stale epoch → 409 within 20s.
  // JWT is opaque — do not decode.
  const refresh = createTokenRefreshScheduler({
    refreshBufferMs: cfg.token_refresh_buffer_ms,
    onExhausted: sid => {
      if (tornDown) return
      logForDebugging(
        `[remote-bridge] Token refresh chain exhausted for ${sid} — surfacing auth failure`,
        { level: 'error' },
      )
      onStateChange?.('failed', OAUTH_TOKEN_UNAVAILABLE_RESTORE_DETAIL)
    },
    getAccessToken: async () => {
      // Unconditionally refresh OAuth before calling /bridge — getAccessToken()
      // returns expired tokens as non-null strings (doesn't check expiresAt),
      // so truthiness doesn't mean valid. Pass the stale token to onAuth401
      // so handleOAuth401Error's keychain-comparison can detect parallel refresh.
      const stale = getAccessToken()
      if (onAuth401) await onAuth401(stale ?? '')
      return getAccessToken() ?? stale
    },
    onRefresh: (sid, oauthToken) => {
      void (async () => {
        // Laptop wake: overdue proactive timer + SSE 401 fire ~simultaneously.
        // Claim the flag BEFORE the /bridge fetch so the other path skips
        // entirely — prevents double epoch bump (each /bridge call bumps; if
        // both fetch, the first rebuild gets a stale epoch and 409s).
        if (authRecoveryInFlight() || tornDown) {
          logForDebugging(
            '[remote-bridge] Recovery already in flight, skipping proactive refresh',
          )
          return
        }
        const flightGen = recoveryFlight.begin()
        try {
          const result = await withRetry(
            () =>
              fetchRemoteCredentials(
                sid,
                baseUrl,
                oauthToken,
                cfg.http_timeout_ms,
              ),
            'fetchRemoteCredentials (proactive)',
            cfg,
          )
          if (tornDown) return
          // #1884: Distinguish transient token handover failure (`null`) from
          // permanent login expiry / terminal refusal. A transient `null` leaves
          // the live connection up instead of marking Remote Control "login expired".
          const outcome = classifyProactiveRemintResult(result)
          if (outcome === 'transient_null') {
            logForDebugging(
              '[remote-bridge] Proactive /bridge re-mint failed (transient); fallback refresh will retry',
            )
            logForDiagnosticsNoPII(
              'warn',
              'bridge_repl_v2_proactive_remint_null',
            )
            return
          }
          if (outcome === 'terminal_other') return
          if (outcome === 'terminal_relogin' || outcome === 'oauth_rejected') {
            markFailedState(CLAUDE_AI_LOGIN_EXPIRED_RESTORE_DETAIL)
            return
          }
          if (!isRemoteCredentials(result)) {
            return
          }
          const rebuilt = await rebuildTransport(result, 'proactive_refresh')
          if (rebuilt === 'suppressed_teleported') {
            if (!tornDown) {
              onStateChange?.('failed', SESSION_TELEPORTED_DETAIL)
            }
            return
          }
          // densable: _o / Ws reset on connect (th/ul), not at rebuild return.
          logForDebugging(
            '[remote-bridge] Transport rebuilt (proactive refresh)',
          )
        } catch (err) {
          logForDebugging(
            `[remote-bridge] Proactive refresh rebuild failed: ${errorMessage(err)}`,
            { level: 'error' },
          )
          logForDiagnosticsNoPII(
            'error',
            'bridge_repl_v2_proactive_refresh_failed',
          )
          if (!tornDown) {
            onStateChange?.('failed', `Refresh failed: ${errorMessage(err)}`)
          }
        } finally {
          recoveryFlight.endIfOwner(flightGen)
        }
      })()
    },
    label: 'remote',
  })
  refresh.scheduleFromExpiresIn(sessionId, credentials.expires_in)

  // ── 6. Wire callbacks (extracted so transport-rebuild can re-wire) ──────
  function wireTransportCallbacks(): void {
    transport.setOnConnect(() => {
      clearTimeout(connectDeadline)
      // official 248: if(pe.size>0){ findLast details; ye("requires_action",
      // details); Ze.clear() }. Leftover persist/flush below stays.
      const replay = pendingForwards.onReconnect()
      if (replay.reemit) {
        // official ye: reportState + pending_action when details exist
        lastReportedBridgeState = 'requires_action'
        transport.reportState('requires_action', replay.details)
        noteStateReported(
          turnEndHoldState,
          pendingForwards.pendingControlForwards,
          'requires_action',
          replay.details,
        )
        if (replay.details) {
          transport.reportMetadata({ pending_action: replay.details })
        }
        if (turnEnded) {
          noteScriptPromptsShown(
            turnEndHoldState,
            pendingForwards.pendingControlForwards,
          )
        }
      }
      logForDebugging('[remote-bridge] v2 transport connected')
      logForDiagnosticsNoPII('info', 'bridge_repl_v2_transport_connected')
      logEvent('tengu_bridge_repl_ws_connected', {
        v2: true,
        cause:
          connectCause as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      // densable leftover `if($t&&en)Ne($t,en)` before flushHistory.
      const persistHost = transport as {
        getInternalEventWriter?: () =>
          | ((
              eventType: string,
              payload: Record<string, unknown>,
              options?: Record<string, unknown>,
            ) => Promise<void>)
          | undefined
        getInternalEventReaders?: () =>
          | {
              readMain: () => Promise<{
                events?: Array<{ payload?: { uuid?: string } }>
              } | null>
              readSubagents: () => Promise<{
                events?: Array<{ payload?: { uuid?: string } }>
              } | null>
            }
          | undefined
      }
      const persistWriter = persistHost.getInternalEventWriter?.()
      const persistReaders = persistHost.getInternalEventReaders?.()
      if (persistWriter && persistReaders) {
        onTransportPersistenceReady?.(persistWriter, persistReaders)
      }
      // densable th(): _o=0; densable ul() via onRequestAuthOk: Ws=0 + noteHealthyBeat.
      // Local transport has no separate auth-ok hook — onConnect is the live signal.
      onHealthyTransport()

      // densable: !ur && f.length > 0 && !Ge — skip flush when Ge (mint-after-gone).
      if (
        !initialFlushDone &&
        initialMessages &&
        initialMessages.length > 0 &&
        !skipInitialHistoryFlush
      ) {
        initialFlushDone = true
        // Capture current transport — if 401/teardown happens mid-flush,
        // the stale .finally() must not drain the gate or signal connected.
        // (Same guard pattern as replBridge.ts:1119.)
        const flushTransport = transport
        void flushHistory(initialMessages)
          .catch(e =>
            logForDebugging(`[remote-bridge] flushHistory failed: ${e}`),
          )
          .finally(() => {
            // authRecoveryInFlight catches the v1-vs-v2 asymmetry: v1 nulls
            // transport synchronously in setOnClose (replBridge.ts:1175), so
            // transport !== flushTransport trips immediately. v2 doesn't null —
            // transport reassigned only at rebuildTransport:346, 3 awaits deep.
            // authRecoveryInFlight is set synchronously at rebuildTransport entry.
            if (
              transport !== flushTransport ||
              tornDown ||
              permanentlyClosed ||
              authRecoveryInFlight()
            ) {
              return
            }
            drainFlushGate()
            sharedTranscriptUploadBarrier.noteTranscriptUploadAccepted(
              sessionId,
            )
            onStateChange?.('connected')
          })
      } else if (!flushGate.active && !permanentlyClosed) {
        onStateChange?.('connected')
      }
    })

    transport.setOnData((data: string) => {
      seenFrameOnCurrentTransport = true
      consecutiveEmpty401s = 0
      handleIngressMessage(
        data,
        recentPostedUUIDs,
        recentInboundUUIDs,
        onInboundMessage
          ? msg => {
              // Official 2.1.340 (#169): stop active RC immediately if machine switched accounts.
              const currentIdentity = getAccountIdentity?.()
              const acctCheck =
                accountIdentityWatcher.checkCurrentIdentity(currentIdentity)
              const identityClassification = initialAccountIdentity
                ? classifyAccountIdentityChange(
                    initialAccountIdentity,
                    currentIdentity,
                  )
                : undefined
              if (
                acctCheck.changed ||
                identityClassification === 'identity_changed'
              ) {
                const lockReason = acctCheck.changed
                  ? acctCheck.remoteControlLockReason
                  : HELD_REPLY_ACCOUNT_CHANGED
                const reason = acctCheck.changed
                  ? acctCheck.reason
                  : teardownReasonForMissingOAuth('identity_changed')
                logForDebugging(
                  `[remote-bridge] Account switched (${lockReason}) — stopping Remote Control`,
                )
                onStateChange?.('failed', HOST_ACCOUNT_CHANGED_HINT)
                void teardown({ reason })
                return
              }
              transientRefusalAttempts = 0
              turnEnded = false
              // Official 2.1.339 (#36): classify synthetic/auto-continue origin.
              const rawRec = msg as unknown as Record<string, unknown>
              const rawMessage = rawRec.message as
                | { content?: unknown }
                | undefined
              const textContent = extractBridgeMessageText(rawMessage?.content)
              const originInfo = classifyBridgeMessageOrigin({
                text: textContent,
                isSynthetic: rawRec.isSynthetic === true,
                isMeta: rawRec.isMeta === true,
                hostInitiator:
                  typeof rawRec.host_initiator === 'string'
                    ? rawRec.host_initiator
                    : undefined,
                clientPlatform:
                  typeof rawRec.client_platform === 'string'
                    ? rawRec.client_platform
                    : undefined,
                autoContinue: rawRec.auto_continue === true,
              })
              let deliveredMsg: SDKMessage = msg
              if (originInfo.synthetic_message) {
                deliveredMsg = {
                  ...rawRec,
                  synthetic_message: true,
                  bridge_projects_human_origin:
                    originInfo.bridge_projects_human_origin,
                  text_not_typed: originInfo.text_not_typed,
                } as unknown as SDKMessage
              }
              // Official 2.1.339 (#39): merge partial question card answers with typed final message.
              if (textContent !== undefined) {
                const merged =
                  questionCardMerger.mergeTypedAnswerIfOpen(textContent)
                if (merged.merged) {
                  deliveredMsg = {
                    ...(deliveredMsg as unknown as Record<string, unknown>),
                    message: {
                      ...(rawMessage ?? {}),
                      content: replaceBridgeMessageText(
                        rawMessage?.content,
                        merged.formattedText,
                      ),
                    },
                    remoteBrowserCardAnswers: merged.answers,
                    typeInstead: true,
                  } as unknown as SDKMessage
                }
              }
              // Official 2.1.340 (#159): track unread inbound message content (`string | ContentBlock[]`)
              // for requeue on shutdown/restart. Stamp synthesized uuid onto deliveredMsg so
              // markInboundMessageConsumed / queuedUuids match and UUID-less messages never duplicate.
              const hasRawUuid =
                typeof rawRec.uuid === 'string' && rawRec.uuid.length > 0
              const msgUuid = hasRawUuid
                ? (rawRec.uuid as string)
                : randomUUID()
              if (!hasRawUuid) {
                deliveredMsg = {
                  ...(deliveredMsg as unknown as Record<string, unknown>),
                  uuid: msgUuid,
                } as unknown as SDKMessage
              }
              const requeueWindow =
                typeof rawRec.requeue_if_interrupted_within_ms === 'number'
                  ? rawRec.requeue_if_interrupted_within_ms
                  : undefined
              const requeueContent =
                extractRequeueableBridgeContent(deliveredMsg)
              if (requeueContent !== undefined) {
                inboundRequeueTracker.trackInbound({
                  uuid: msgUuid,
                  content: requeueContent,
                  requeue_if_interrupted_within_ms: requeueWindow,
                })
              }
              return onInboundMessage(deliveredMsg)
            }
          : undefined,
        // Remote client answered the permission prompt — the turn resumes, or
        // if the turn already ended with a held script/form prompt, transitions
        // back to idle once the last held prompt closes (official #50).
        onPermissionResponse
          ? res => {
              const hadElicitation = hasPendingElicitation()
              // official inbound: ot(request_id, success)
              pendingForwards.forgetPendingForward(res.response.request_id)
              if (!turnEnded || hadElicitation) {
                reportPostPendingControlState(hadElicitation)
              }
              if (turnEnded && !hadElicitation) {
                reportAfterTurnEnded(
                  turnEndHoldState,
                  pendingForwards.pendingControlForwards,
                  id => !pendingForwards.localOnlyDialogForwards.has(id),
                  lastReportedBridgeState,
                  reportEffectiveState,
                  { metadata: pendingHoldMetadataReporter },
                )
              }
              onPermissionResponse(res)
            }
          : undefined,
        req => {
          const sideQuestionWiring = createBridgeSideQuestionHandler({
            onSideQuestion: onSideQuestionParam,
            buildFallbackParams: buildFallbackParamsParam,
            getLiveMessages: () => liveBridgeMessages,
            isEnded: () => tornDown,
          })
          return handleServerControlRequest(req, {
            transport,
            sessionId,
            onInterrupt,
            onStopTask,
            onSetModel,
            onSetMaxThinkingTokens,
            onSetPermissionMode,
            onSetMcpPermissionModeOverride,
            onRenameSession: onRenameSession
              ? rawTitle => {
                  const res = onRenameSession(rawTitle)
                  if (res.ok) {
                    titleSyncCoordinator.recordAppliedName(rawTitle)
                  }
                  return res
                }
              : undefined,
            onGetWorkspaceDiff,
            onGetTaskOutput,
            getFastModeSnapshot,
            onSetFastMode,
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
            hasPendingPrompts: () =>
              pendingForwards.pendingControlForwards.size > 0,
            onRecordQuestionCardAnswers: (reqId, answers) => {
              questionCardMerger.recordCardAnswers(reqId, answers)
            },
            onSideQuestion: sideQuestionWiring.onSideQuestion,
            buildFallbackParams: sideQuestionWiring.buildFallbackParams,
            cancellableRequests: cancellableControlRequests,
            getPendingPrompts: () => pendingForwards.getPendingPrompts(),
            getInitializeCommands: params.getInitializeCommands
              ? () =>
                  getBridgeInitializeCommands(params.getInitializeCommands!())
              : undefined,
            outboundOnly,
            seenInterruptRequestIds,
          })
        },
        requestId => {
          const controller = cancellableControlRequests.get(requestId)
          if (controller) {
            cancellableControlRequests.delete(requestId)
            controller.abort()
          }
        },
        onQueuedNotification,
      )
    })

    // Capture generation for this wiring; rebuild bumps generation so this
    // callback becomes stale and cannot fail the session mid-rebuild.
    const myGen = ++transportGeneration
    transport.setOnClose((code?: number, cause?: string) => {
      clearTimeout(connectDeadline)
      // densable Ls($t, Jr): SSE may only have code; classified closes pass Jr
      // (epoch_conflict / token_expired / …) via causeTypedCloseCodes path.
      handleTransportClose(code, cause, {
        staleTransport: myGen !== transportGeneration,
        reentry: false,
      })
    })
  }

  /**
   * densable Ls($t, Jr, qo=!1) — onClose disposition with leak ceiling + budgets.
   * Structure: defer/leak gate → kd budgets+nn → else epoch_stale+Ot → else fail.
   */
  function handleTransportClose(
    code: number | undefined,
    cause: string | undefined,
    opts: { staleTransport: boolean; reentry: boolean },
  ): boolean {
    if (tornDown) return false
    if (!opts.reentry) {
      logForDebugging(
        `[remote-bridge] v2 transport closed (code=${code}, gen=${transportGeneration})`,
      )
      logEvent('tengu_bridge_repl_ws_closed', {
        code,
        v2: true,
        // densable Co(Jr)
        close_cause: formatCloseCause(
          cause,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        recovery_in_flight: authRecoveryInFlight(),
      })
    }

    // densable: stale transport (our gen filter) is local; densable has no gen.
    // Treat stale as ignore before Tr/leak handling.
    if (opts.staleTransport) return false

    const disposition = disposeTransportClose({
      tornDown,
      staleTransport: false,
      authRecoveryInFlight: authRecoveryInFlight(),
      code,
      recoveryStartedAtMs: recoveryFlight.state.startedAtMs,
      leakCeilingMs: recoveryLeakCeilingMs,
      // recover disposition is unused below — we re-check kd / epoch_stale
      isRecoverable: () => false,
    })

    if (disposition === 'ignore') return false

    if (disposition === 'defer') {
      // densable: Ei={code: $t??4092, cause: Jr}
      deferredClose = { code: code ?? 4092, cause }
      return false
    }

    if (disposition === 'leak') {
      // densable: held > ms → treating as leaked, Vo(), continue handle.
      // qo (reentry) still false here — 4093/4094 budgets still charge.
      const started = recoveryFlight.state.startedAtMs
      const held = started ? Date.now() - started : recoveryLeakCeilingMs
      logForDebugging(
        `[remote-bridge] authRecoveryInFlight held ${Math.round(held / 1000)}s (> ceiling ${Math.round(recoveryLeakCeilingMs / 1000)}s) — treating as leaked, handling close directly`,
        { level: 'error' },
      )
      logForDiagnosticsNoPII('error', 'bridge_repl_v2_recovery_flag_leaked')
      recoveryFlight.forceClear()
      deferredClose = undefined
    }

    // Official 2.1.326 #91: brief server unavailability mid-reply must recover
    // via remint/reconnect instead of permanently disconnecting the session.
    const transientMidReply = isTransientMidReplyUnavailableClose(
      code,
      cause,
      replyTurnActive,
    )
    const effectiveRecoverCode = transientMidReply ? 4093 : code

    // densable: if(kd($t)) { budgets; _o++; nn($t) }
    if (
      effectiveRecoverCode !== undefined &&
      isRecoverableCloseCode(effectiveRecoverCode)
    ) {
      if (transientMidReply) {
        logForDebugging(
          `[remote-bridge] Transient server unavailability mid-reply (code=${code}, cause=${cause ?? 'none'}) — recovering instead of disconnecting`,
        )
      }
      const budget = evaluateRecoverableCloseBudgets({
        code: effectiveRecoverCode,
        reentry: opts.reentry,
        counters: recoveryBudgets,
        heartbeatBudget,
        recoveryPatienceEnabled,
      })
      if (!budget.ok) {
        logForDebugging(`[remote-bridge] ${budget.message}`, {
          level: 'error',
        })
        logForDiagnosticsNoPII('error', budget.diagnostic)
        logEvent(
          budget.event as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          budget.eventMeta ?? {},
        )
        markFailedState(budget.message)
        return false
      }
      recoveryBudgets = budget.counters
      void recoverFromCloseCode(effectiveRecoverCode, budget.delayMs)
      return false
    }

    // densable: else if 4090+epoch_stale+Ot() { Ba; _o++; nn(4090, jitter) }
    // SSE path has no cause today — without cause this branch never fires
    // (matches densable: Jr must be "epoch_stale").
    if (isEpochStaleRecoverableClose(code, cause, recoverStaleEpochEnabled)) {
      const budget = evaluateEpochStaleRecoveryBudget({
        counters: recoveryBudgets,
      })
      if (!budget.ok) {
        logForDebugging(`[remote-bridge] ${budget.message}`, {
          level: 'error',
        })
        logForDiagnosticsNoPII('error', budget.diagnostic)
        logEvent(
          budget.event as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          budget.eventMeta ?? {},
        )
        markFailedState(budget.message)
        return false
      }
      recoveryBudgets = budget.counters
      void recoverFromCloseCode(4090, budget.delayMs)
      return false
    }

    // Official 2.1.341 (#234) & 2.1.345 (#337): single transient 403/401 refusal
    // (including when local clock is ahead) retries via 401 remint recovery
    // instead of immediately terminating the Remote Control session.
    const remintDecision = evaluateClockSkewAwareRemint({
      status: code,
      attempt: transientRefusalAttempts,
      hasRefreshHandler: Boolean(onAuth401),
      clockSkewCorrected: sharedBridgeClockSkew.clockSkewCorrected,
      clockSkewMs: sharedBridgeClockSkew.clockSkewMs,
    })
    if (
      remintDecision.shouldRemint &&
      shouldRetryTransientBridgeRefusal({
        status: code,
        attempt: transientRefusalAttempts,
        hasRefreshHandler: Boolean(onAuth401),
        clockSkewCorrected: remintDecision.clockSkewCorrected,
      })
    ) {
      transientRefusalAttempts++
      logForDebugging(
        `[remote-bridge] Retrying transient ${code} refusal via remint recovery (attempt=${transientRefusalAttempts}, clockSkewCorrected=${sharedBridgeClockSkew.clockSkewCorrected})`,
      )
      void recoverFromCloseCode(401, 0)
      return false
    }

    // densable fail path
    markFailedState(
      `Transport closed (code ${code}${cause ? `, ${cause}` : ''})`,
    )
    return false
  }

  // ── 7. Transport rebuild (shared by proactive refresh + 401 recovery) ──
  // Every /bridge call bumps epoch server-side. Both refresh paths must
  // rebuild the transport with the new epoch — a JWT-only swap leaves the
  // old CCRClient heartbeating stale epoch → 409. SSE resumes from the old
  // transport's high-water-mark seq-num so no server-side replay.
  // Caller MUST set authRecoveryInFlight = true before calling (synchronously,
  // before any await) and clear it in a finally. This function doesn't manage
  // the flag — moving it here would be too late to prevent a double /bridge
  // fetch, and each fetch bumps epoch.
  /**
   * densable Xl — rebuild transport after fresh /bridge creds.
   * Returns `suppressed_teleported` when densable G7(Er) (session teleported).
   */
  async function rebuildTransport(
    fresh: RemoteCredentials,
    cause: Exclude<ConnectCause, 'initial'>,
  ): Promise<'rebuilt' | 'suppressed_teleported'> {
    // densable Xl: if(G7(Er)) return "suppressed_teleported"
    if (isTeleportedSessionId(sessionId)) {
      logForDebugging(
        `[remote-bridge] Rebuild suppressed for teleported session ${sessionId}`,
      )
      return 'suppressed_teleported'
    }
    connectCause = cause
    // Queue writes during rebuild — once /bridge returns, the old transport's
    // epoch is stale and its next write/heartbeat 409s. Without this gate,
    // writeMessages adds UUIDs to recentPostedUUIDs then writeBatch silently
    // no-ops (closed uploader after 409) → permanent silent message loss.
    flushGate.start()
    try {
      if (seenFrameOnCurrentTransport) {
        consecutiveEmpty401s = 0
      }
      seenFrameOnCurrentTransport = false
      const seq = transport.getLastSequenceNum()
      // Invalidate old onClose callbacks before close (sse.close may not fire
      // onClose, but epoch-mismatch / hybrid paths can). Stale gen → ignore.
      // densable keeps Ei across rebuild; stale gen onClose is ignored so it
      // cannot overwrite deferredClose — do NOT clear Ei here.
      transportGeneration++
      transport.close()
      await transport.flushGoodbye?.()
      transport = await createV2ReplTransport({
        sessionUrl: buildCCRv2SdkUrl(fresh.api_base_url, sessionId),
        ingressToken: fresh.worker_jwt,
        sessionId,
        epoch: fresh.worker_epoch,
        heartbeatIntervalMs: cfg.heartbeat_interval_ms,
        heartbeatJitterFraction: cfg.heartbeat_jitter_fraction,
        initialSequenceNum: seq,
        getAuthToken: () => fresh.worker_jwt,
        outboundOnly,
        nonOrigin403,
      })
      if (tornDown) {
        // Teardown fired during the async createV2ReplTransport window.
        // Don't wire/connect/schedule — we'd re-arm timers after cancelAll()
        // and fire onInboundMessage into a torn-down bridge.
        transport.close()
        await transport.flushGoodbye?.()
        return 'rebuilt'
      }
      wireTransportCallbacks()
      transport.connect()
      connectDeadline = setTimeout(
        onConnectTimeout,
        cfg.connect_timeout_ms,
        connectCause,
      )
      refresh.scheduleFromExpiresIn(sessionId, fresh.expires_in)
      // Drain queued writes into the new uploader. Runs before
      // ccr.initialize() resolves (transport.connect() is fire-and-forget),
      // but the uploader serializes behind the initial PUT /worker. If
      // init fails (4091), events drop — but only recentPostedUUIDs
      // (per-instance) is populated, so re-enabling the bridge re-flushes.
      drainFlushGate()
      return 'rebuilt'
    } finally {
      // End the gate on failure paths too — drainFlushGate already ended
      // it on success. Queued messages are dropped (transport still dead).
      flushGate.drop()
    }
  }

  // ── 8. Close-code recovery (401 + densable 232 #39 remint table) ──────────
  async function recoverFromAuthFailure(): Promise<void> {
    return recoverFromCloseCode(401)
  }

  /**
   * densable nn / oa/kd recovery for close codes 401/4090/4091/4093/4094.
   *
   * densable shape:
   *   Xn claim → optional pre-delay → OAuth (needsOAuthRefresh) → /bridge
   *   → if null/reject + needsOAuth + first refresh failed: adopt-loop
   *     (oauth_retry_max_attempts × backoff+jitter, wait for fresh login)
   *   → remintCap loop only when fetchFailure==="retry" && ut() patience
   *   → Xl rebuild; To(gen) finally + re-dispatch Ei
   *
   * Optional delayMs = densable epoch_stale jitter (nn($t, Jr)).
   */
  async function recoverFromCloseCode(
    code: number,
    delayMs?: number,
  ): Promise<void> {
    // densable nn: if(G7(Er)){Ds("Session teleported to cloud");return}
    // before Tr / Xn claim.
    if (isTeleportedSessionId(sessionId)) {
      logForDebugging(
        `[remote-bridge] ${SESSION_TELEPORTED_DETAIL} — remint suppressed`,
      )
      logForDiagnosticsNoPII('info', 'bridge_repl_v2_remint_loop_teleported')
      if (!tornDown) {
        onStateChange?.('failed', SESSION_TELEPORTED_DETAIL)
      }
      return
    }
    // densable: if(Tr)return; let wi=Xn()
    if (authRecoveryInFlight() || tornDown) return
    const flightGen = recoveryFlight.begin()
    const policy = CLOSE_CODE_RECOVERY[code] ?? CLOSE_CODE_RECOVERY[401]!
    onStateChange?.('reconnecting', policy.reconnectingDetail)
    logForDebugging(
      `[remote-bridge] ${code} on transport — attempting credential refresh + rebuild`,
    )
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_remint_loop_entered')
    const startedAt = Date.now()
    let remintAttempts = 0
    try {
      // Official 2.1.333 #225 (`ds` / `tl = 20000`): if SSE keeps returning 401
      // without delivering any frame, back off before re-minting again to avoid
      // a 100% CPU spin loop.
      if (
        code === 401 &&
        !seenFrameOnCurrentTransport &&
        ++consecutiveEmpty401s > 1
      ) {
        onStateChange?.('reconnecting', 'Connection refused again — retrying')
        const backoffMs = Math.min(
          oauthAdoptBackoffMs(
            consecutiveEmpty401s - 1,
            cfg.oauth_retry_base_delay_ms,
            cfg.init_retry_jitter_fraction,
          ),
          EMPTY_401_BACKOFF_CAP_MS,
        )
        await sleep(backoffMs)
        if (tornDown || recoveryFlight.state.activeGen !== flightGen) return
        if (isTeleportedSessionId(sessionId)) {
          if (!tornDown) onStateChange?.('failed', SESSION_TELEPORTED_DETAIL)
          return
        }
      }
      if (delayMs !== undefined && delayMs > 0) {
        await sleep(delayMs)
        if (tornDown || recoveryFlight.state.activeGen !== flightGen) return
        // densable remint loop mid-check G7(Er)
        if (isTeleportedSessionId(sessionId)) {
          logForDiagnosticsNoPII(
            'info',
            'bridge_repl_v2_remint_loop_teleported',
          )
          if (!tornDown) onStateChange?.('failed', SESSION_TELEPORTED_DETAIL)
          return
        }
      }

      // densable: first OAuth refresh when needsOAuthRefresh (m)
      let firstOAuthOk = true
      const staleBefore = getAccessToken()
      if (policy.needsOAuthRefresh && onAuth401) {
        try {
          firstOAuthOk = (await onAuth401(staleBefore ?? '')) !== false
        } catch (err) {
          firstOAuthOk = false
          logForDebugging(
            `[remote-bridge] ${code} recovery OAuth refresh threw: ${errorMessage(err)}`,
            { level: 'error' },
          )
        }
      }
      if (tornDown || recoveryFlight.state.activeGen !== flightGen) return

      let oauthToken = getAccessToken() ?? staleBefore
      if (!oauthToken) {
        // densable 2.1.238 #26 & 2.1.340 #169 — missing Claude.ai OAuth or
        // switched account → signed_out / identity_changed, not remint.
        const classified =
          classifyAccountIdentityChange(
            initialAccountIdentity,
            getAccountIdentity?.(),
          ) ?? classifyMissingOAuthToken()
        if (classified === 'signed_out' || classified === 'identity_changed') {
          const reason = teardownReasonForMissingOAuth(classified)
          const envKind = process.env.CLAUDE_CODE_ENVIRONMENT_KIND ?? 'unknown'
          logForDebugging(formatSignedOutStoppingLog(envKind, reason))
          logForDiagnosticsNoPII('info', 'bridge_repl_v2_signed_out')
          if (!tornDown) {
            void teardown({ reason })
            onStateChange?.(
              'failed',
              classified === 'signed_out'
                ? SIGNED_OUT_CLI_HINT
                : hostHintForTeardownReason(reason),
            )
          }
          return
        }
        logForDiagnosticsNoPII('error', 'bridge_repl_v2_remint_loop_no_oauth')
        if (!tornDown) {
          onStateChange?.(
            'failed',
            policy.needsOAuthRefresh
              ? JWT_REFRESH_NO_OAUTH_DETAIL
              : 'Remote credentials fetch failed: no OAuth token',
          )
        }
        return
      }

      // densable: first /bridge fetch (RFr/Me) — typed BridgeCredentialResult
      let result = await withRetry(
        () =>
          fetchRemoteCredentials(
            sessionId,
            baseUrl,
            oauthToken!,
            cfg.http_timeout_ms,
          ),
        `fetchRemoteCredentials (${policy.cause})`,
        cfg,
      )
      if (tornDown || recoveryFlight.state.activeGen !== flightGen) return

      // densable adopt-loop: (!tu||Hde(tu)) && needsOAuthRefresh && m && !Va
      // Hde = terminal:false oauth_rejected; null is transient (not Hde alone).
      if (
        (!result || isNonTerminalBridgeFailure(result)) &&
        policy.needsOAuthRefresh &&
        onAuth401 &&
        !firstOAuthOk
      ) {
        let adopted = false
        const maxAdopt = cfg.oauth_retry_max_attempts
        for (let mt = 1; mt <= maxAdopt && !tornDown; mt++) {
          onStateChange?.(
            'reconnecting',
            formatOAuthAdoptRetryStatus(mt, maxAdopt),
          )
          await sleep(
            oauthAdoptBackoffMs(
              mt,
              cfg.oauth_retry_base_delay_ms,
              cfg.init_retry_jitter_fraction,
            ),
          )
          if (tornDown || recoveryFlight.state.activeGen !== flightGen) return
          let nextToken: string | undefined
          try {
            const ok = await onAuth401(staleBefore ?? '')
            const candidate = getAccessToken()
            if (
              ok !== false &&
              candidate !== undefined &&
              candidate !== (staleBefore ?? '')
            ) {
              nextToken = candidate
            }
          } catch (err) {
            logForDebugging(
              `[remote-bridge] Adopt-loop token read threw (attempt ${mt}): ${errorMessage(err)}`,
              { level: 'error' },
            )
          }
          if (!nextToken) continue
          adopted = true
          oauthToken = nextToken
          result = await withRetry(
            () =>
              fetchRemoteCredentials(
                sessionId,
                baseUrl,
                oauthToken!,
                cfg.http_timeout_ms,
              ),
            'fetchRemoteCredentials (recovery re-poll)',
            cfg,
          )
          break
        }
        if (tornDown || recoveryFlight.state.activeGen !== flightGen) return
        if (isNonTerminalBridgeFailure(result) && !adopted) {
          if (!tornDown) {
            onStateChange?.('failed', OAUTH_REAUTH_REQUIRED_DETAIL)
            logForDiagnosticsNoPII(
              'error',
              'bridge_repl_v2_recovery_reauth_required',
            )
          }
          return
        }
      }

      // densable: Hde after adopt without refresh success → reauth required already handled.
      // densable: Hde && !needsOAuth && m → late OAuth refresh once.
      if (
        isNonTerminalBridgeFailure(result) &&
        !policy.needsOAuthRefresh &&
        onAuth401
      ) {
        let lateOk = false
        try {
          lateOk = (await onAuth401(staleBefore ?? '')) !== false
        } catch (err) {
          logForDebugging(
            `[remote-bridge] ${code} late OAuth refresh threw: ${errorMessage(err)}`,
            { level: 'error' },
          )
        }
        if (tornDown || recoveryFlight.state.activeGen !== flightGen) return
        if (lateOk) {
          result = await withRetry(
            () =>
              fetchRemoteCredentials(
                sessionId,
                baseUrl,
                getAccessToken() ?? staleBefore ?? '',
                cfg.http_timeout_ms,
              ),
            `fetchRemoteCredentials (${code} late refresh)`,
            cfg,
          )
          if (tornDown || recoveryFlight.state.activeGen !== flightGen) return
        }
      }

      // densable: Hde(tu) still soft-rejected → recovery_credentials_rejected
      if (isNonTerminalBridgeFailure(result)) {
        logForDiagnosticsNoPII(
          'error',
          'bridge_repl_v2_recovery_credentials_rejected',
        )
        if (!tornDown) {
          onStateChange?.('failed', OAUTH_REAUTH_REQUIRED_DETAIL)
        }
        return
      }

      // densable mdt — terminal credential failure
      if (isTerminalBridgeFailure(result)) {
        logForDiagnosticsNoPII(
          'error',
          'bridge_repl_v2_recovery_credentials_rejected',
        )
        if (!tornDown) {
          onStateChange?.(
            'failed',
            `Remote credentials rejected (${result.reason})`,
          )
        }
        return
      }

      // densable: remintCap only when fetchFailure==="retry" && ut()
      // When patience off, a single null fetch fails without multi-attempt remint.
      const remintCap =
        policy.fetchFailure === 'retry' && recoveryPatienceEnabled
          ? policy.remintCap
          : undefined
      const maxAttempts = remintCap?.attempts ?? 1

      // Transient null only — remint loop (rh). Failures already returned.
      while (
        !isRemoteCredentials(result) &&
        remintAttempts < maxAttempts &&
        !tornDown
      ) {
        remintAttempts++
        if (remintCap && remintAttempts > 1) {
          const elapsed = Date.now() - startedAt
          onStateChange?.(
            'reconnecting',
            formatRemintRetryStatus(remintAttempts, elapsed),
          )
          await sleep(remintBackoffMs(remintAttempts - 1))
          if (tornDown || recoveryFlight.state.activeGen !== flightGen) return
        } else if (!remintCap) {
          // terminal single-shot already failed
          break
        }

        if (policy.needsOAuthRefresh && onAuth401) {
          const stale = getAccessToken()
          try {
            await onAuth401(stale ?? '')
          } catch (err) {
            logForDebugging(
              `[remote-bridge] ${code} remint OAuth refresh threw: ${errorMessage(err)}`,
              { level: 'error' },
            )
          }
        }
        oauthToken = getAccessToken()
        if (!oauthToken) {
          logForDiagnosticsNoPII('error', 'bridge_repl_v2_remint_loop_no_oauth')
          if (!tornDown) {
            onStateChange?.(
              'failed',
              'Remote credentials fetch failed: no OAuth token',
            )
          }
          return
        }
        result = await withRetry(
          () =>
            fetchRemoteCredentials(
              sessionId,
              baseUrl,
              oauthToken!,
              cfg.http_timeout_ms,
            ),
          `fetchRemoteCredentials (${policy.cause})`,
          cfg,
        )
        if (tornDown || recoveryFlight.state.activeGen !== flightGen) return
        // densable remint loop: Hde/mdt abort; null continues
        if (
          isTerminalBridgeFailure(result) ||
          isNonTerminalBridgeFailure(result)
        ) {
          logForDiagnosticsNoPII(
            'error',
            'bridge_repl_v2_recovery_credentials_rejected',
          )
          if (!tornDown) {
            onStateChange?.(
              'failed',
              isTerminalBridgeFailure(result)
                ? `Remote credentials rejected (${result.reason})`
                : OAUTH_REAUTH_REQUIRED_DETAIL,
            )
          }
          return
        }
        if (isRemoteCredentials(result)) break
        if (!remintCap) break
      }

      if (isRemoteCredentials(result)) {
        // densable: await Xl(...)==="suppressed_teleported" → Ds teleported
        if (isTeleportedSessionId(sessionId)) {
          logForDiagnosticsNoPII(
            'info',
            'bridge_repl_v2_remint_loop_teleported',
          )
          if (!tornDown) onStateChange?.('failed', SESSION_TELEPORTED_DETAIL)
          return
        }
        const rebuilt = await rebuildTransport(
          result,
          code === 401 ? 'auth_401_recovery' : 'proactive_refresh',
        )
        if (rebuilt === 'suppressed_teleported') {
          if (!tornDown) onStateChange?.('failed', SESSION_TELEPORTED_DETAIL)
          return
        }
        // densable: _o=0 on connect (th), not at rebuild return.
        const attemptLabel = Math.max(1, remintAttempts)
        logForDebugging(
          `[remote-bridge] Transport rebuilt after ${code} (attempt ${attemptLabel})`,
        )
        logForDiagnosticsNoPII('info', policy.recoveredCode)
        logEvent(
          policy.recoveredCode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          remintAttempts > 0
            ? {
                remint_attempts: attemptLabel,
              }
            : {},
        )
        return
      }

      // terminal fail or remint exhausted
      if (!remintCap) {
        logForDiagnosticsNoPII('error', policy.failureDiagnostic)
        if (!tornDown) {
          onStateChange?.(
            'failed',
            code === 401
              ? 'JWT refresh failed after 401'
              : `could not fetch fresh session credentials after code ${code}`,
          )
        }
        return
      }

      const elapsed = Date.now() - startedAt
      const detail = remintCap.exhaustedDetail ?? REMINT_EXHAUSTED_DETAIL
      logForDebugging(
        `[remote-bridge] ${formatRemintExhaustedMessage(code, remintAttempts, elapsed, detail)}`,
        { level: 'error' },
      )
      logForDiagnosticsNoPII('error', 'bridge_repl_v2_remint_loop_exhausted')
      logEvent('tengu_bridge_repl_v2_remint_loop_exhausted', {
        code,
        attempts: remintAttempts,
        elapsed_ms: elapsed,
      })
      if (!tornDown) {
        onStateChange?.(
          'failed',
          formatRemintExhaustedMessage(code, remintAttempts, elapsed, detail),
        )
      }
    } catch (err) {
      logForDebugging(
        `[remote-bridge] ${code} recovery failed: ${errorMessage(err)}`,
        { level: 'error' },
      )
      logForDiagnosticsNoPII('error', policy.failureDiagnostic)
      if (!tornDown) {
        onStateChange?.(
          'failed',
          `Transport recovery failed (${code}): ${errorMessage(err)}`,
        )
      }
    } finally {
      // densable To(wi): only owner clears; then re-dispatch Ei
      if (recoveryFlight.endIfOwner(flightGen)) {
        if (!tornDown && deferredClose !== undefined) {
          const deferred = deferredClose
          deferredClose = undefined
          handleTransportClose(deferred.code, deferred.cause, {
            staleTransport: false,
            reentry: true,
          })
        }
      }
    }
  }

  wireTransportCallbacks()

  // Start flushGate BEFORE connect so writeMessages() during handshake
  // queues instead of racing the history POST. densable Ge: no initial
  // history flush after mint-from-gone — leave gate inactive so connect
  // can signal connected without waiting on a flush that will not run.
  if (
    initialMessages &&
    initialMessages.length > 0 &&
    !skipInitialHistoryFlush
  ) {
    flushGate.start()
  }
  transport.connect()
  connectDeadline = setTimeout(
    onConnectTimeout,
    cfg.connect_timeout_ms,
    connectCause,
  )

  // ── 8. History flush + drain helpers ────────────────────────────────────
  function drainFlushGate(): void {
    const msgs = flushGate.end()
    if (msgs.length === 0) return
    for (const msg of msgs) recentPostedUUIDs.add(msg.uuid)
    const events: TransportMessage[] = toSDKMessages(msgs).map(m => ({
      ...m,
      session_id: sessionId,
    })) as TransportMessage[]
    if (shouldReportRunningForMessages(msgs)) {
      transport.reportState('running')
    }
    logForDebugging(
      `[remote-bridge] Drained ${msgs.length} queued message(s) after flush`,
    )
    void transport.writeBatch(events as StdoutMessage[])
  }

  async function flushHistory(msgs: Message[]): Promise<void> {
    // v2 always creates a fresh server session (unconditional createCodeSession
    // above) — no session reuse, no double-post risk. Unlike v1, we do NOT
    // filter by previouslyFlushedUUIDs: that set persists across REPL enable/
    // disable cycles (useRef), so it would wrongly suppress history on re-enable.
    const eligible = msgs.filter(isEligibleBridgeMessage)
    const capped =
      initialHistoryCap > 0 && eligible.length > initialHistoryCap
        ? eligible.slice(-initialHistoryCap)
        : eligible
    if (capped.length < eligible.length) {
      logForDebugging(
        `[remote-bridge] Capped initial flush: ${eligible.length} -> ${capped.length} (cap=${initialHistoryCap})`,
      )
    }
    const events: TransportMessage[] = toSDKMessages(capped).map(m => ({
      ...m,
      session_id: sessionId,
    })) as TransportMessage[]
    if (events.length === 0) return
    // Mid-turn init: if Remote Control is enabled while a query is running,
    // the last eligible message may be a real user prompt or tool_result.
    // Hidden slash-command scaffolding and pure reminder wrappers should not
    // resurrect a completed turn into "running". Check eligible (pre-cap),
    // not capped: the cap may truncate to a user message even when the actual
    // trailing message is assistant.
    const lastEligible = eligible.at(-1)
    if (lastEligible && shouldReportRunningForMessage(lastEligible)) {
      transport.reportState('running')
    }
    logForDebugging(`[remote-bridge] Flushing ${events.length} history events`)
    if (tornDown || permanentlyClosed) return
    await transport.writeBatch(events as StdoutMessage[])
  }

  // ── 9. Teardown ───────────────────────────────────────────────────────────
  // On SIGINT/SIGTERM/⁠/exit, gracefulShutdown races runCleanupFunctions()
  // against a 2s cap before forceExit kills the process. Budget accordingly:
  //   - archive: teardown_archive_timeout_ms (default 1500, cap 2000)
  //   - result write: fire-and-forget, archive latency covers the drain
  //   - 401 retry: only if first archive 401s, shares the same budget
  // densable To/Ks: skipArchive → idle/result + close, no archive
  // (left-arrow rit reattach).
  let teardownPromise: Promise<void> | undefined
  let skipArchiveLatch = false
  let teardownReason: string | undefined
  async function teardown(opts?: ReplBridgeTeardownOpts): Promise<void> {
    if (opts?.skipArchive) skipArchiveLatch = true
    if (opts?.reason) teardownReason = opts.reason
    if (teardownPromise) return teardownPromise
    tornDown = true
    teardownPromise = runTeardown()
    return teardownPromise
  }
  async function runTeardown(): Promise<void> {
    // Official 2.1.337: abort any in-flight cancellable control requests and
    // drop cached live messages so teardown never leaks controllers or stale context.
    for (const controller of cancellableControlRequests.values()) {
      controller.abort()
    }
    cancellableControlRequests.clear()
    liveBridgeMessages.length = 0
    // Official 2.1.340 (#159): flush/requeue unread inbound bridge messages
    // received within requeue_if_interrupted_within_ms before closing.
    const unreadForRequeue = inboundRequeueTracker.drainForShutdownRequeue()
    if (unreadForRequeue.length > 0) {
      logForDebugging(
        `[remote-bridge] Requeuing ${unreadForRequeue.length} unread inbound message(s) on shutdown`,
      )
      onRequeueUnreadMessages?.(unreadForRequeue)
    }
    unsubscribeViewModeSync()
    refresh.cancelAll()
    clearTimeout(connectDeadline)
    flushGate.drop()

    // Official 2.1.336 (#151): skip redundant `idle`/result touch on `host_exit`
    // when the RC session is already idle with no pending prompts so exiting does
    // not bump `updated_at` and push idle sessions to the top of session lists.
    const skipIdleTouch = shouldSkipIdleTouchOnHostExit({
      reason: teardownReason,
      currentState: lastReportedBridgeState,
      globalSessionState: getCurrentSessionState(),
      hasPendingHold: turnEndHoldState.holding,
    })
    // densable Ks: idle → optional mzu(reason) → qls(result) → skip or archive.
    if (!skipIdleTouch) {
      transport.reportState('idle')
      if (teardownReason !== undefined) {
        const reasonMsg = {
          ...makeWorkerShuttingDownMessage(sessionId, teardownReason),
          session_id: sessionId,
        } as unknown as TransportMessage
        void transport.write(reasonMsg as StdoutMessage)
      }
      const resultMsg = {
        ...makeResultMessage(sessionId),
        session_id: sessionId,
      } as unknown as TransportMessage
      void transport.write(resultMsg as StdoutMessage)
    }

    // densable Ks Kr: skipArchive → flush(300) only when reason set + close; no archive.
    // Leave CXr meta so child/re-init can wXr (hook kEo on left-arrow Rt).
    if (skipArchiveLatch) {
      try {
        const seq = transport.getLastSequenceNum()
        // Partial CXr (seq + grouping) — merge retains noHistoryBackfill / owner
        // stamped at connect so same-process wXr reattach keeps #5 suppress (C1).
        saveBridgeSessionMeta(sessionId, seq, {
          groupingId: sessionGroupingId,
        })
      } catch {
        /* best-effort CXr */
      }
      // densable: if (eo!==void 0) await Promise.race([flush, 300])
      if (teardownReason !== undefined) {
        try {
          await Promise.race([
            transport.flush?.() ?? Promise.resolve(),
            sleep(300),
          ])
        } catch {
          /* best-effort */
        }
      }
      transport.close()
      await transport.flushGoodbye?.()
      logForDebugging(
        `[remote-bridge] Teardown complete (skipArchive): session=${sessionId}`,
      )
      logForDiagnosticsNoPII('info', 'bridge_repl_v2_teardown')
      logEvent(
        feature('CCR_MIRROR') && outboundOnly
          ? 'tengu_ccr_mirror_teardown'
          : 'tengu_bridge_repl_teardown',
        {
          v2: true,
          archive_status:
            'skipped_teleport' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          archive_ok: false,
        },
      )
      return
    }

    // Full teardown: densable kEo — clear in-process bridge meta + mint-time cse_*.
    clearBridgeSessionMeta()
    clearAbandonedBridgeSessionId()

    let token = getAccessToken()
    let status = await archiveSession(
      sessionId,
      baseUrl,
      token,
      orgUUID,
      cfg.teardown_archive_timeout_ms,
    )

    // Token is usually fresh (refresh scheduler runs 5min before expiry) but
    // laptop-wake past the refresh window leaves getAccessToken() returning a
    // stale string. Retry once on 401 — onAuth401 (= handleOAuth401Error)
    // clears keychain cache + force-refreshes. No proactive refresh on the
    // happy path: handleOAuth401Error force-refreshes even valid tokens,
    // which would waste budget 99% of the time. try/catch mirrors
    // recoverFromAuthFailure: keychain reads can throw (macOS locked after
    // wake); an uncaught throw here would skip transport.close + telemetry.
    if (status === 401 && onAuth401) {
      try {
        await onAuth401(token ?? '')
        token = getAccessToken()
        status = await archiveSession(
          sessionId,
          baseUrl,
          token,
          orgUUID,
          cfg.teardown_archive_timeout_ms,
        )
      } catch (err) {
        logForDebugging(
          `[remote-bridge] Teardown 401 retry threw: ${errorMessage(err)}`,
          { level: 'error' },
        )
      }
    }

    transport.close()
    await transport.flushGoodbye?.()

    const archiveStatus: ArchiveTelemetryStatus =
      status === 'no_token'
        ? 'skipped_no_token'
        : status === 'timeout' || status === 'error'
          ? 'network_error'
          : status >= 500
            ? 'server_5xx'
            : status >= 400
              ? 'server_4xx'
              : 'ok'

    logForDebugging(`[remote-bridge] Torn down (archive=${status})`)
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_teardown')
    logEvent(
      feature('CCR_MIRROR') && outboundOnly
        ? 'tengu_ccr_mirror_teardown'
        : 'tengu_bridge_repl_teardown',
      {
        v2: true,
        archive_status:
          archiveStatus as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        archive_ok: typeof status === 'number' && status < 400,
        archive_http_status: typeof status === 'number' ? status : undefined,
        archive_timeout: status === 'timeout',
        archive_no_token: status === 'no_token',
      },
    )
  }
  const unregister = registerCleanup(() => teardown())

  if (feature('CCR_MIRROR') && outboundOnly) {
    logEvent('tengu_ccr_mirror_started', {
      v2: true,
      expires_in_s: credentials.expires_in,
    })
  } else {
    logEvent('tengu_bridge_repl_started', {
      has_initial_messages: !!(initialMessages && initialMessages.length > 0),
      v2: true,
      expires_in_s: credentials.expires_in,
      inProtectedNamespace: isInProtectedNamespace(),
    })
  }

  // ── 10. Handle ──────────────────────────────────────────────────────────
  // densable CXr: seed process meta so re-init / wXr can reattach without
  // REATTACH env (same-process disable→enable). skipArchive leaves this set.
  const effectiveGrouping = sessionGroupingId
  // densable CXr stamps owner uuids from live OAuth when available (sEe owner fields).
  let ownerAccountUuid: string | undefined
  let ownerOrganizationUuid: string | undefined
  try {
    const { getOauthAccountInfo } = await import('../utils/auth.js')
    const acct = getOauthAccountInfo()
    ownerAccountUuid = acct?.accountUuid || undefined
    ownerOrganizationUuid = acct?.organizationUuid || undefined
  } catch {
    // optional
  }
  saveBridgeSessionMeta(
    sessionId,
    isReattaching ? (reattachSequenceNum ?? 0) : 0,
    {
      groupingId: effectiveGrouping,
      // densable 2.1.225 #7 / 2.1.228 #5 — mint-after-gone + NO_BACKFILL.
      ...(skipInitialHistoryFlush ? { noHistoryBackfill: true } : {}),
      ...(ownerAccountUuid ? { ownerAccountUuid } : {}),
      ...(ownerOrganizationUuid ? { ownerOrganizationUuid } : {}),
    },
  )

  // Official 2.1.323 #2113 (`Jt` / `rs` / `Mo`) + 2.1.326 #94: track
  // terminal-only permission prompts / blocking dialogs so Remote Control
  // reports `requires_action` instead of `running` while awaiting terminal input.
  const terminalOnlyBlockingDialogs = new Map<
    string,
    RequiresActionDetails | undefined
  >()
  const blockingDialogRefCounts = new Map<string, number>()
  let lastUnderlyingState: 'idle' | 'running' | 'requires_action' =
    effectiveInitialWorkerState === 'running' ? 'running' : 'idle'
  let hasReportedPendingAction = false

  function reportPostPendingControlState(hadElicitation: boolean): void {
    let nextDetails: RequiresActionDetails | undefined
    let hasActivePending = false
    for (const [reqId, entry] of pendingForwards.pendingControlForwards) {
      if (pendingForwards.localOnlyDialogForwards.has(reqId)) continue
      hasActivePending = true
      nextDetails = entry.details ?? nextDetails
    }
    if (hasActivePending) {
      reportEffectiveState('requires_action', nextDetails)
    } else if (
      hadElicitation &&
      turnEnded &&
      backgroundHold?.holdsRunning() !== true
    ) {
      reportEffectiveState('idle')
    } else {
      reportEffectiveState('running')
    }
  }

  function reportEffectiveState(
    state: 'idle' | 'running' | 'requires_action',
    details?: RequiresActionDetails,
  ): void {
    if (state !== 'requires_action') {
      lastUnderlyingState = state
      replyTurnActive = state === 'running'
      if (state === 'running') {
        turnEnded = false
      }
      if (terminalOnlyBlockingDialogs.size > 0) {
        const lastEntry = [...terminalOnlyBlockingDialogs.entries()].at(-1)
        const dialogDetails =
          lastEntry?.[1] ??
          (lastEntry &&
          getFeatureValue_CACHED_MAY_BE_STALE(
            'tengu_bridge_requires_action_details',
            true,
          )
            ? buildUserDialogRequiresActionDetails(lastEntry[0], {}, '')
            : undefined)
        lastReportedBridgeState = 'requires_action'
        transport.reportState('requires_action', dialogDetails)
        noteStateReported(
          turnEndHoldState,
          pendingForwards.pendingControlForwards,
          'requires_action',
          dialogDetails,
        )
        if (dialogDetails) {
          hasReportedPendingAction = true
          transport.reportMetadata({ pending_action: dialogDetails })
        }
        return
      }
    }
    lastReportedBridgeState = state
    transport.reportState(state, details)
    noteStateReported(
      turnEndHoldState,
      pendingForwards.pendingControlForwards,
      state,
      details,
    )
    if (state === 'requires_action' && details) {
      hasReportedPendingAction = true
      transport.reportMetadata({ pending_action: details })
    } else if (state !== 'requires_action') {
      // Official 2.1.328 (#585): preserve a waiting server-side permission
      // card during slow restarts when `clearsCardAfterLateRead` is enabled
      // until the worker has actually reported/cleared a card itself.
      const { shouldClearPendingActionAfterLateRead } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./replBridgeTransport.js') as typeof import('./replBridgeTransport.js')
      if (
        hasReportedPendingAction ||
        !shouldClearPendingActionAfterLateRead()
      ) {
        hasReportedPendingAction = false
        transport.reportMetadata({ pending_action: null })
      }
    }
  }

  // Official 2.1.326 #94 + 2.1.328 #592: report the effective initial worker
  // state (`'running'` only when a turn/subagent is active; `'idle'` otherwise
  // so idle Desktop/VS Code sessions turning RC on never appear as running).
  reportEffectiveState(effectiveInitialWorkerState)

  function buildCanUseToolDetails(
    requestId: string,
    inner: Record<string, unknown>,
  ): RequiresActionDetails {
    return buildCanUseToolDetailsPayload(requestId, inner)
  }

  // densable Qt: sessionGroupingId:He, outboundOnly:B??!1,
  // getLastSequenceNum, flush for left-arrow rit CLAUDE_BRIDGE_REATTACH_SEQ.
  // outboundOnly must be a boolean on the handle so left-arrow rit() sees
  // false (omit env) when unset — not undefined (local rit treated as true).
  // densable noHistoryBackfill:a||tr — mint-after-gone / q5o sets Ge.
  return {
    bridgeSessionId: sessionId,
    environmentId: '',
    sessionIngressUrl: credentials.api_base_url,
    outboundOnly: outboundOnly ?? false,
    // densable He — pass-through from params / reattach bootstrap when present.
    sessionGroupingId: effectiveGrouping,
    // densable 2.1.225 #7 / 2.1.228 #5 — suppress history flush + compact re-upload.
    noHistoryBackfill: skipInitialHistoryFlush || undefined,
    getLastSequenceNum() {
      return transport.getLastSequenceNum()
    },
    getSSESequenceNum() {
      return transport.getLastSequenceNum()
    },
    flush() {
      return transport.flush?.() ?? Promise.resolve()
    },
    markTranscriptReset() {
      liveBridgeMessages.length = 0
    },
    reportMetadata(metadata: Record<string, unknown>) {
      if (tornDown || permanentlyClosed) return
      transport.reportMetadata(metadata)
    },
    reportRateLimitInfo(info: Record<string, unknown> | null) {
      mirrorRateLimitMetadata(info)
    },
    clearRateLimitInfo() {
      mirrorRateLimitMetadata(null)
    },
    writeMessages(messages) {
      const filtered = messages.filter(
        m =>
          isEligibleBridgeMessage(m) &&
          !initialMessageUUIDs.has(m.uuid) &&
          !recentPostedUUIDs.has(m.uuid),
      )
      if (filtered.length === 0) return
      liveBridgeMessages.push(...filtered)
      if (liveBridgeMessages.length > MAX_LIVE_BRIDGE_MESSAGES) {
        liveBridgeMessages.splice(
          0,
          liveBridgeMessages.length - MAX_LIVE_BRIDGE_MESSAGES,
        )
      }

      // Fire onUserMessage for title derivation. Scan before the flushGate
      // check — prompts are title-worthy even if they queue. Keeps calling
      // on every title-worthy message until the callback returns true; the
      // caller owns the policy (derive at 1st and 3rd, skip if explicit).
      if (!userMessageCallbackDone) {
        for (const m of filtered) {
          const text = extractTitleText(m)
          if (text !== undefined && onUserMessage?.(text, sessionId)) {
            userMessageCallbackDone = true
            break
          }
        }
      }

      if (flushGate.enqueue(...filtered)) {
        logForDebugging(
          `[remote-bridge] Queued ${filtered.length} message(s) during flush`,
        )
        return
      }

      for (const msg of filtered) recentPostedUUIDs.add(msg.uuid)
      const events: TransportMessage[] = toSDKMessages(filtered).map(m => ({
        ...m,
        session_id: sessionId,
      })) as TransportMessage[]
      // v2 does not derive worker_status from events server-side (unlike v1
      // session-ingress session_status_updater.go). Push it from here so the
      // CCR web session list shows Running instead of stuck on Idle. Only
      // work-starting user messages mark turn start; hidden local-command
      // scaffolding and pure reminders should not re-open a completed turn.
      // CCRClient.reportState dedupes consecutive same-state pushes.
      if (shouldReportRunningForMessages(filtered)) {
        reportEffectiveState('running')
      }
      logForDebugging(`[remote-bridge] Sending ${filtered.length} message(s)`)
      void transport.writeBatch(events as StdoutMessage[])
    },
    writeSdkMessages(messages: SDKMessage[]) {
      const filtered = messages.filter(
        m =>
          filterStreamEventForBridge(m) &&
          (m.type === 'stream_event' ||
            !m.uuid ||
            !recentPostedUUIDs.has(m.uuid as string)),
      )
      if (filtered.length === 0) return
      let hasStreamingDelta = false
      for (const msg of filtered) {
        if (msg.type === 'stream_event') {
          hasStreamingDelta = true
        } else if (msg.uuid) {
          recentPostedUUIDs.add(msg.uuid as string)
        }
      }
      if (hasStreamingDelta && lastUnderlyingState !== 'running') {
        reportEffectiveState('running')
      }
      const events = filtered.map(m => ({
        ...m,
        session_id: sessionId,
      })) as StdoutMessage[]
      void transport.writeBatch(events)
    },
    sendControlRequest(request: SDKControlRequest): boolean {
      const subtype = (request as { request?: { subtype?: string } }).request
        ?.subtype
      const isPendingActionForward =
        isBridgePermissionForwardSubtype(subtype) || subtype === 'elicitation'
      // Check auth recovery BEFORE noting forward for non-dialog requests so
      // rejected requests never leak into pendingControlForwards.
      if (
        subtype === 'request_user_dialog' &&
        (flushGate.active || authRecoveryInFlight())
      ) {
        pendingForwards.noteForward(request)
        pendingForwards.markLocalOnly(request.request_id)
        logForDebugging(`${NOT_FORWARDING_GATED_DIALOG} ${request.request_id}`)
        return false
      }
      if (authRecoveryInFlight()) {
        logForDebugging(
          `[remote-bridge] Dropping control_request during 401 recovery: ${request.request_id}`,
        )
        return false
      }
      // official pe.set({request}); Ze.delete
      if (isPendingActionForward) {
        pendingForwards.noteForward(request)
      }
      const event: TransportMessage = {
        ...request,
        session_id: sessionId,
      } as TransportMessage
      if (isPendingActionForward) {
        let details: RequiresActionDetails | undefined
        // Official 2.1.323 #2116: default to `true` so `DISABLE_TELEMETRY` /
        // `DO_NOT_TRACK` (which disable GrowthBook) still send permission
        // details to phones and other devices.
        const includeDetails = getFeatureValue_CACHED_MAY_BE_STALE(
          'tengu_bridge_requires_action_details',
          true,
        )
        if (includeDetails) {
          if (subtype === 'request_user_dialog') {
            // Official 2.1.323 #2112: includes `fable_overage_consent_prompt`
            // so usage-credit consent prompts show in the Claude app.
            const inner = request.request as {
              dialog_kind?: string
              payload?: unknown
              tool_use_id?: string
            }
            details = buildUserDialogRequiresActionDetails(
              inner.dialog_kind ?? 'dialog',
              inner.payload,
              request.request_id,
              inner.tool_use_id,
            )
            pendingForwards.noteForward(request, details)
          } else if (subtype === 'can_use_tool') {
            details = buildCanUseToolDetails(
              request.request_id,
              request.request as Record<string, unknown>,
            )
            pendingForwards.noteForward(request, details)
          }
        }
        // Official 2.1.335 (#50, `chunk-rgr8rzm0.js`): preserve `turnEnded`
        // only for post-turn script/form prompts (`keepsTurnEnded`) or
        // elicitations; mid-turn prompts clear `turnEnded`.
        if (
          subtype !== 'elicitation' &&
          !(
            turnEnded &&
            backgroundHold?.holdsRunning() !== true &&
            keepsTurnEnded(turnEndHoldState, request)
          )
        ) {
          turnEnded = false
        }
        reportEffectiveState('requires_action', details)
      }
      void transport.write(event as StdoutMessage)
      logForDebugging(
        `[remote-bridge] Sent control_request request_id=${request.request_id}`,
      )
      return true
    },
    sendControlResponse(response: SDKControlResponse) {
      const hadElicitation = hasPendingElicitation()
      pendingForwards.forgetPendingForward(
        (response as { response?: { request_id?: string } }).response
          ?.request_id ?? '',
      )
      if (authRecoveryInFlight()) {
        logForDebugging(
          '[remote-bridge] Dropping control_response during 401 recovery',
        )
        return
      }
      const event: TransportMessage = {
        ...response,
        session_id: sessionId,
      } as TransportMessage
      if (!turnEnded || hadElicitation) {
        reportPostPendingControlState(hadElicitation)
      }
      if (turnEnded && !hadElicitation) {
        reportAfterTurnEnded(
          turnEndHoldState,
          pendingForwards.pendingControlForwards,
          id => !pendingForwards.localOnlyDialogForwards.has(id),
          lastReportedBridgeState,
          reportEffectiveState,
          { metadata: pendingHoldMetadataReporter },
        )
      }
      void transport.write(event as StdoutMessage)
      logForDebugging('[remote-bridge] Sent control_response')
    },
    sendControlCancelRequest(requestId: string) {
      // Official: Ze.delete → Local-only retract; do not write cancel.
      if (pendingForwards.retractLocalOnly(requestId)) {
        logForDebugging(`${LOCAL_ONLY_RETRACT}${requestId}`)
        return
      }
      const hadElicitation = hasPendingElicitation()
      pendingForwards.forgetPendingForward(requestId)
      if (authRecoveryInFlight()) {
        logForDebugging(
          `[remote-bridge] Dropping control_cancel_request during 401 recovery: ${requestId}`,
        )
        return
      }
      const event: TransportMessage = {
        type: 'control_cancel_request' as const,
        request_id: requestId,
        session_id: sessionId,
      } as TransportMessage
      // Hook/classifier/channel/recheck resolved the permission locally —
      // interactiveHandler calls only cancelRequest (no sendResponse) on
      // those paths, so without this the server stays on requires_action.
      if (!turnEnded || hadElicitation) {
        reportPostPendingControlState(hadElicitation)
      }
      if (turnEnded && !hadElicitation) {
        reportAfterTurnEnded(
          turnEndHoldState,
          pendingForwards.pendingControlForwards,
          id => !pendingForwards.localOnlyDialogForwards.has(id),
          lastReportedBridgeState,
          reportEffectiveState,
          { metadata: pendingHoldMetadataReporter },
        )
      }
      void transport.write(event as StdoutMessage)
      logForDebugging(
        `[remote-bridge] Sent control_cancel_request request_id=${requestId}`,
      )
    },
    sendResult() {
      turnEnded = true
      if (authRecoveryInFlight()) {
        logForDebugging('[remote-bridge] Dropping result during 401 recovery')
        return
      }
      // Official 2.1.323 #2119 (`Sn` / `backgroundHold`) + 2.1.335 #50
      // (`holdAtTurnEnd`): do not report `idle` while background subagents or
      // script/form prompts / elicitations are still open.
      const subagentsStillRunning = backgroundHold?.holdsRunning() === true
      if (subagentsStillRunning) {
        reportEffectiveState('running')
      } else if (
        !holdAtTurnEnd(
          turnEndHoldState,
          pendingForwards.pendingControlForwards,
          id => !pendingForwards.localOnlyDialogForwards.has(id),
          lastReportedBridgeState,
          reportEffectiveState,
        ) &&
        !hasPendingElicitation()
      ) {
        reportEffectiveState('idle')
      }
      const resultMsg = {
        ...makeResultMessage(sessionId),
        session_id: sessionId,
      } as unknown as TransportMessage
      void transport.write(resultMsg as StdoutMessage)
      // Official 2.1.340 (#195): report cumulative terminal cost metadata so
      // claude.ai/code displays real session cost instead of $0.00.
      const costMetadata = buildBridgeCostMetadata()
      if (costMetadata.cumulative_cost_usd > 0) {
        transport.reportMetadata(costMetadata)
      }
      sharedTranscriptUploadBarrier.noteTranscriptUploadAccepted(sessionId)
      logForDebugging(`[remote-bridge] Sent result`)
    },
    sendActiveGoal(goal) {
      if (authRecoveryInFlight()) return
      const frame = buildActiveGoalBridgeFrame(sessionId, goal)
      void transport.write(frame as unknown as StdoutMessage)
    },
    sendModelFallback(info) {
      if (authRecoveryInFlight()) return
      const frame = buildModelFallbackBridgeFrame(sessionId, info)
      void transport.write(frame as unknown as StdoutMessage)
    },
    sendLiveTaskOutput(page) {
      if (authRecoveryInFlight()) return
      const frame = buildLiveTaskOutputBridgeFrame(sessionId, page)
      void transport.write(frame as unknown as StdoutMessage)
    },
    sendSessionTitleChanged(newTitle, givenBy = 'user') {
      const applied = titleSyncCoordinator.recordAppliedName(newTitle)
      if (!applied || authRecoveryInFlight()) return
      const frame = buildSessionTitleChangedBridgeFrame(
        sessionId,
        applied,
        givenBy,
      )
      void transport.write(frame as unknown as StdoutMessage)
    },
    reconcileRemoteTitleOnReconnect(reconcileParams) {
      return titleSyncCoordinator.reconcileOnReconnect(reconcileParams)
    },
    markInboundMessageConsumed(uuid) {
      inboundRequeueTracker.markConsumed(uuid)
    },
    getPendingUnreadInboundMessages(topUuid) {
      return inboundRequeueTracker.pendingBesidesTop(topUuid)
    },
    checkAccountIdentityChange(current) {
      const result = accountIdentityWatcher.checkCurrentIdentity(current)
      const classified = initialAccountIdentity
        ? classifyAccountIdentityChange(initialAccountIdentity, current)
        : undefined
      if (result.changed || classified === 'identity_changed') {
        const reason = result.changed
          ? result.reason
          : teardownReasonForMissingOAuth('identity_changed')
        onStateChange?.('failed', HOST_ACCOUNT_CHANGED_HINT)
        void teardown({ reason })
        if (!result.changed) {
          return {
            changed: true,
            reason: 'host_account_changed',
            remoteControlLockReason: HELD_REPLY_ACCOUNT_CHANGED,
            initialAccount:
              initialAccountIdentity?.accountUuid ??
              initialAccountIdentity?.emailAddress ??
              '',
            currentAccount: current?.accountUuid ?? current?.emailAddress ?? '',
          }
        }
      }
      return result
    },
    waitForTranscriptUploadAccepted(timeoutMs) {
      return sharedTranscriptUploadBarrier.waitForTranscriptUploadAccepted(
        sessionId,
        timeoutMs,
      )
    },
    recordQuestionCardAnswers(requestId, answers) {
      questionCardMerger.recordCardAnswers(requestId, answers)
    },
    setTerminalOnlyBlockingDialog(
      kind: string,
      active: boolean,
      details?: RequiresActionDetails,
    ) {
      if (active) {
        terminalOnlyBlockingDialogs.delete(kind)
        terminalOnlyBlockingDialogs.set(kind, details)
        const effectiveDetails =
          details ??
          (getFeatureValue_CACHED_MAY_BE_STALE(
            'tengu_bridge_requires_action_details',
            true,
          )
            ? buildUserDialogRequiresActionDetails(kind, {}, '')
            : undefined)
        reportEffectiveState('requires_action', effectiveDetails)
      } else {
        if (!terminalOnlyBlockingDialogs.delete(kind)) return
        if (terminalOnlyBlockingDialogs.size > 0) {
          const lastEntry = [...terminalOnlyBlockingDialogs.entries()].at(-1)
          const effectiveDetails =
            lastEntry?.[1] ??
            (lastEntry &&
            getFeatureValue_CACHED_MAY_BE_STALE(
              'tengu_bridge_requires_action_details',
              true,
            )
              ? buildUserDialogRequiresActionDetails(lastEntry[0], {}, '')
              : undefined)
          reportEffectiveState('requires_action', effectiveDetails)
        } else {
          reportEffectiveState(lastUnderlyingState)
        }
      }
    },
    reportBlockingDialog(kind: string, open: boolean) {
      if (tornDown) return
      const prev = blockingDialogRefCounts.get(kind) ?? 0
      if (open) {
        blockingDialogRefCounts.set(kind, prev + 1)
      } else if (prev > 1) {
        blockingDialogRefCounts.set(kind, prev - 1)
      } else {
        blockingDialogRefCounts.delete(kind)
      }
      if (prev !== (open ? 0 : 1)) return
      logForDebugging(
        `[remote-bridge] Local blocking dialog ${kind} ${open ? 'opened → requires_action' : 'closed'}`,
      )
      if (open) {
        terminalOnlyBlockingDialogs.delete(kind)
        terminalOnlyBlockingDialogs.set(kind, undefined)
        const effectiveDetails = getFeatureValue_CACHED_MAY_BE_STALE(
          'tengu_bridge_requires_action_details',
          true,
        )
          ? buildUserDialogRequiresActionDetails(kind, {}, '')
          : undefined
        reportEffectiveState('requires_action', effectiveDetails)
      } else {
        terminalOnlyBlockingDialogs.delete(kind)
        if (terminalOnlyBlockingDialogs.size > 0) {
          const lastEntry = [...terminalOnlyBlockingDialogs.entries()].at(-1)
          const effectiveDetails =
            lastEntry?.[1] ??
            (lastEntry &&
            getFeatureValue_CACHED_MAY_BE_STALE(
              'tengu_bridge_requires_action_details',
              true,
            )
              ? buildUserDialogRequiresActionDetails(lastEntry[0], {}, '')
              : undefined)
          reportEffectiveState('requires_action', effectiveDetails)
        } else {
          const holdsRunning = backgroundHold?.holdsRunning() === true
          reportEffectiveState(holdsRunning ? 'running' : lastUnderlyingState)
        }
      }
    },
    reportPeerMessageDropped(input: {
      messageUuid?: string
      from: string
      outcome: PeerReceiptDropReason
      lane?: 'bridge' | 'stdin' | 'socket'
    }) {
      // Official 2.1.323 #2101: emit dropped peer_message_hold frame and
      // settle idle state if no turn/subagent is active so Claude Desktop
      // never remains stuck as busy after duplicate/burst peer sends.
      const frame = buildDroppedPeerMessageHoldFrame({
        sessionId,
        messageUuid: input.messageUuid,
        lane: input.lane ?? 'bridge',
        from: input.from,
        outcome: input.outcome,
      })
      void transport.write(frame as unknown as StdoutMessage)
      if (
        lastUnderlyingState === 'idle' &&
        backgroundHold?.holdsRunning() !== true
      ) {
        reportEffectiveState('idle')
      }
    },
    async teardown(opts?: ReplBridgeTeardownOpts) {
      unregister()
      await teardown(opts)
    },
  }
}

// ─── Session API (v2 /code/sessions, no env) ─────────────────────────────────

/**
 * Retry an async init call with exponential backoff + jitter.
 * densable RFr: only **null** (transient) is retried. Terminal/oauth_rejected
 * objects and success values return immediately.
 */
async function withRetry<T>(
  fn: () => Promise<T | null>,
  label: string,
  cfg: EnvLessBridgeConfig,
): Promise<T | null> {
  const max = cfg.init_retry_max_attempts
  for (let attempt = 1; attempt <= max; attempt++) {
    const result = await fn()
    if (result !== null) return result
    if (attempt < max) {
      const base = cfg.init_retry_base_delay_ms * 2 ** (attempt - 1)
      const jitter =
        base * cfg.init_retry_jitter_fraction * (2 * Math.random() - 1)
      const delay = Math.min(base + jitter, cfg.init_retry_max_delay_ms)
      logForDebugging(
        `[remote-bridge] ${label} failed (attempt ${attempt}/${max}), retrying in ${Math.round(delay)}ms`,
      )
      await sleep(delay)
    }
  }
  return null
}

// Moved to codeSessionApi.ts so the SDK /bridge subpath can bundle them
// without pulling in this file's heavy CLI tree (analytics, transport).
export {
  createCodeSession,
  unarchiveCodeSession,
  type RemoteCredentials,
  type BridgeCredentialResult,
  isRemoteCredentials,
  isNonTerminalBridgeFailure,
  isTerminalBridgeFailure,
} from './codeSessionApi.js'
import {
  createCodeSession,
  fetchRemoteCredentials as fetchRemoteCredentialsRaw,
  formatBridgeCredentialFailure,
  formatCodeSessionCreateFailure,
  isNonTerminalBridgeFailure,
  isRemoteCredentials,
  isTerminalBridgeFailure,
  type BridgeCredentialResult,
  type CodeSessionCreateResult,
  type RemoteCredentials,
  unarchiveCodeSession,
} from './codeSessionApi.js'
import { getBridgeBaseUrlOverride } from './bridgeConfig.js'

// CLI-side wrapper that applies the CLAUDE_BRIDGE_BASE_URL dev override and
// injects the trusted-device token (both are env/GrowthBook reads that the
// SDK-facing codeSessionApi.ts export must stay free of).
// densable `Ra` @198068113: `gy` then `cdt` on 403 untrusted_device.
export async function fetchRemoteCredentials(
  sessionId: string,
  baseUrl: string,
  accessToken: string,
  timeoutMs: number,
): Promise<BridgeCredentialResult> {
  const token = await getTrustedDeviceTokenIfGateOn()
  const once = (deviceToken?: string) =>
    fetchRemoteCredentialsRaw(
      sessionId,
      baseUrl,
      accessToken,
      timeoutMs,
      deviceToken,
    )
  let creds = await once(token)
  if (isTerminalBridgeFailure(creds) && creds.reason === 'untrusted_device') {
    creds =
      (await retryAfterTrustedDeviceRenew(token, next => once(next))) ?? creds
  }
  if (!creds) return null
  if (isNonTerminalBridgeFailure(creds)) return creds
  if (isTerminalBridgeFailure(creds)) {
    if (creds.reason === 'untrusted_device' && !isTrustedDeviceGateEnabled()) {
      return { terminal: true, reason: 'request_rejected', status: 403 }
    }
    return creds
  }
  if (!isRemoteCredentials(creds)) return creds
  return getBridgeBaseUrlOverride()
    ? { ...creds, api_base_url: baseUrl }
    : creds
}

type ArchiveStatus = number | 'timeout' | 'error' | 'no_token'

// Single categorical for BQ `GROUP BY archive_status`. The booleans on
// _teardown predate this and are redundant with it (except archive_timeout,
// which distinguishes ECONNABORTED from other network errors — both map to
// 'network_error' here since the dominant cause in a 1.5s window is timeout).
type ArchiveTelemetryStatus =
  | 'ok'
  | 'skipped_no_token'
  | 'network_error'
  | 'server_4xx'
  | 'server_5xx'
  | 'skipped_teleport'

/**
 * densable $Xg / vfs unarchive outcome for reattach.
 * - ok: 2xx or 409 (already active)
 * - elevated_auth: 403 untrusted_device / session_stale_relogin — fail, keep pointer
 * - gone: invalid id / 400 / generic 403 / 404 — mint fresh session
 * - null: transient failure — still try /bridge
 */
type UnarchiveOutcome =
  | { outcome: 'ok' }
  | { outcome: 'gone'; status: number | 'invalid' }
  | {
      outcome: 'elevated_auth'
      reason: 'untrusted_device' | 'session_stale_relogin'
    }
  | null

async function unarchiveSession(
  sessionId: string,
  baseUrl: string,
  accessToken: string | undefined,
  orgUUID: string,
  timeoutMs: number,
): Promise<UnarchiveOutcome> {
  // densable $Xg: missing token → treat as ok (skip unarchive).
  if (!accessToken) return { outcome: 'ok' }
  const status = await unarchiveCodeSession(
    sessionId,
    baseUrl,
    accessToken,
    orgUUID,
    timeoutMs,
    getTrustedDeviceToken(),
  )
  if (status === 'invalid') {
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_unarchive_invalid_id')
    return { outcome: 'gone', status: 'invalid' }
  }
  if (status === 'untrusted_device' || status === 'session_stale_relogin') {
    // densable vfs nLt: untrusted_device retries once after enroll.
    if (status === 'untrusted_device') {
      clearTrustedDeviceTokenCache()
      await enrollTrustedDevice()
      const next = getTrustedDeviceToken()
      if (next) {
        const retried = await unarchiveCodeSession(
          sessionId,
          baseUrl,
          accessToken,
          orgUUID,
          timeoutMs,
          next,
        )
        if (typeof retried === 'number' && (retried < 300 || retried === 409)) {
          logForDiagnosticsNoPII('info', 'bridge_repl_v2_unarchive_ok')
          return { outcome: 'ok' }
        }
      }
    }
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_unarchive_elevated_auth')
    return { outcome: 'elevated_auth', reason: status }
  }
  if (typeof status !== 'number') {
    logForDiagnosticsNoPII('info', 'bridge_repl_v2_unarchive_failed')
    return null
  }
  const ok = status < 300 || status === 409
  logForDiagnosticsNoPII(
    'info',
    ok ? 'bridge_repl_v2_unarchive_ok' : 'bridge_repl_v2_unarchive_failed',
  )
  if (ok) return { outcome: 'ok' }
  if (status === 400 || status === 403 || status === 404) {
    return { outcome: 'gone', status }
  }
  return null
}

async function archiveSession(
  sessionId: string,
  baseUrl: string,
  accessToken: string | undefined,
  orgUUID: string,
  timeoutMs: number,
): Promise<ArchiveStatus> {
  if (!accessToken) return 'no_token'
  // Archive lives at the compat layer (/v1/sessions/*, not /v1/code/sessions).
  // compat.parseSessionID only accepts TagSession (session_*), so retag cse_*.
  // anthropic-beta + x-organization-uuid are required — without them the
  // compat gateway 404s before reaching the handler.
  //
  // Unlike bridgeMain.ts (which caches compatId in sessionCompatIds to keep
  // in-memory titledSessions/logger keys consistent across a mid-session
  // gate flip), this compatId is only a server URL path segment — no
  // in-memory state. Fresh compute matches whatever the server currently
  // validates: if the gate is OFF, the server has been updated to accept
  // cse_* and we correctly send it.
  const compatId = toCompatSessionId(sessionId)
  let status: ArchiveStatus
  try {
    const response = await axios.post(
      `${baseUrl}/v1/sessions/${compatId}/archive`,
      {},
      {
        headers: {
          ...oauthHeaders(accessToken),
          'anthropic-beta': 'ccr-byoc-2025-07-29',
          'x-organization-uuid': orgUUID,
        },
        timeout: timeoutMs,
        validateStatus: () => true,
      },
    )
    logForDebugging(
      `[remote-bridge] Archive ${compatId} status=${response.status}`,
    )
    status = response.status
  } catch (err) {
    const msg = errorMessage(err)
    logForDebugging(`[remote-bridge] Archive failed: ${msg}`)
    status =
      axios.isAxiosError(err) && err.code === 'ECONNABORTED'
        ? 'timeout'
        : 'error'
  }
  // densable Zxr: if(Npa(s))BLp(e) — drop placeholder map entry on success.
  if (isArchiveSuccessStatus(status)) {
    void removeBridgePlaceholder(sessionId)
  }
  return status
}

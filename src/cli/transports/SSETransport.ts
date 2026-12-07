import axios, { type AxiosError } from 'axios'
import { networkInterfaces } from 'os'
import type { StdoutMessage } from 'src/entrypoints/sdk/controlTypes.js'
import { logForDebugging } from '../../utils/debug.js'
import { rcLog } from '../../bridge/rcDebugLog.js'
import { logForDiagnosticsNoPII } from '../../utils/diagLogs.js'
import { errorMessage } from '../../utils/errors.js'
import { getProxyFetchOptions } from '../../utils/proxy.js'
import { getSessionIngressAuthHeaders } from '../../utils/sessionIngressAuth.js'
import { sleep } from '../../utils/sleep.js'
import { jsonParse, jsonStringify } from '../../utils/slowOperations.js'
import { parseSSEFrames } from '../../utils/sseParser.js'
import { getClaudeCodeUserAgent } from '../../utils/userAgent.js'
import type { Transport } from './Transport.js'
import {
  advanceNonOriginStreak,
  classify403RejectSource,
  closedCauseFor403,
  isNonOrigin403Retryable,
  type NonOrigin403Streak,
} from './nonOrigin403.js'

export { parseSSEFrames }

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const RECONNECT_BASE_DELAY_MS = 1000
const RECONNECT_MAX_DELAY_MS = 30_000
/** Time budget for reconnection attempts before giving up (10 minutes). */
const RECONNECT_GIVE_UP_MS = 600_000
/** Server sends keepalives every 15s; treat connection as dead after 45s of silence. */
const LIVENESS_TIMEOUT_MS = 45_000
/** Maximum time to wait for initial HTTP response headers before aborting and retrying. */
const CONNECT_TIMEOUT_MS = 30_000
/** Maximum time for a single HTTP POST write before retrying. */
const POST_TIMEOUT_MS = 30_000
/**
 * Official 2.1.328 #1666 (`s_n = 1e4`, `Zs = 20`, `n1o`, `qzs` in
 * `chunk@314581121.js @189198, @211151`): detect host sleep/pause from late
 * liveness timer or stall detector and reopen at once on a fresh socket with
 * zero backoff.
 */
export const SSE_SLEEP_LATE_THRESHOLD_MS = 10_000
export const SSE_SLEEP_FRAME_WAIT_MS = 20
const LIVENESS_OR_SLEEP_ABORT_REASON = new DOMException(
  'no frame within the liveness timeout, or the process slept',
  'AbortError',
)
const RENEWAL_ABORT_REASON = new DOMException(
  'the connection is renewed',
  'AbortError',
)
/**
 * Official 2.1.323 #2111: poll OS network interface addresses every 3s so
 * switching Wi-Fi or reconnecting a VPN triggers an immediate redial instead
 * of waiting 45–60s+ for liveness timeout or exponential backoff.
 */
const NETWORK_CHANGE_POLL_MS = 3_000

export function computeNetworkInterfacesFingerprint(): string {
  try {
    const ifaces = networkInterfaces()
    const entries: string[] = []
    for (const [name, addrs] of Object.entries(ifaces)) {
      if (!addrs) continue
      for (const addr of addrs) {
        if (addr.internal) continue
        entries.push(`${name}:${addr.family}:${addr.address}`)
      }
    }
    entries.sort()
    return entries.join('|')
  } catch {
    return ''
  }
}

/**
 * HTTP status codes that indicate a permanent server-side rejection.
 * The transport transitions to 'closed' immediately without retrying.
 */
const PERMANENT_HTTP_CODES = new Set([401, 403, 404])

// POST retry configuration (matches HybridTransport)
const POST_MAX_RETRIES = 10
const POST_BASE_DELAY_MS = 500
const POST_MAX_DELAY_MS = 8000

/** Hoisted TextDecoder options to avoid per-chunk allocation in readStream. */
const STREAM_DECODE_OPTS: TextDecodeOptions = { stream: true }

/** Hoisted axios validateStatus callback to avoid per-request closure allocation. */
function alwaysValidStatus(): boolean {
  return true
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type SSETransportState =
  | 'idle'
  | 'connected'
  | 'reconnecting'
  | 'closing'
  | 'closed'

/**
 * Payload for `event: client_event` frames, matching the StreamClientEvent
 * proto message in session_stream.proto. This is the only event type sent
 * to worker subscribers — delivery_update, session_update, ephemeral_event,
 * and catch_up_truncated are client-channel-only (see notifier.go and
 * event_stream.go SubscriberClient guard).
 */
const SERVER_ONLY_SSE_EVENT_TYPES = new Set([
  'workflow_launch',
  'queued_notification',
  'session_notice',
])

export type StreamClientEvent = {
  event_id: string
  sequence_num: number
  event_type: string
  source: string
  payload: Record<string, unknown>
  created_at: string
}

// ---------------------------------------------------------------------------
// SSETransport
// ---------------------------------------------------------------------------

/**
 * Transport that uses SSE for reading and HTTP POST for writing.
 *
 * Reads events via Server-Sent Events from the CCR v2 event stream endpoint.
 * Writes events via HTTP POST with retry logic (same pattern as HybridTransport).
 *
 * Each `event: client_event` frame carries a StreamClientEvent proto JSON
 * directly in `data:`. The transport extracts `payload` and passes it to
 * `onData` as newline-delimited JSON for StructuredIO consumers.
 *
 * Supports automatic reconnection with exponential backoff and Last-Event-ID
 * for resumption after disconnection.
 */
export class SSETransport implements Transport {
  private state: SSETransportState = 'idle'
  private onData?: (data: string) => void
  private onCloseCallback?: (closeCode?: number, cause?: string) => void
  private onEventCallback?: (event: StreamClientEvent) => void
  private headers: Record<string, string>
  private sessionId?: string
  private refreshHeaders?: () => Record<string, string>
  private readonly getAuthHeaders: () => Record<string, string>

  // SSE connection state
  private abortController: AbortController | null = null
  private lastSequenceNum = 0
  private seenSequenceNums = new Set<number>()

  // Reconnection state
  private reconnectAttempts = 0
  private reconnectStartTime: number | null = null
  private reconnectTimer: NodeJS.Timeout | null = null

  // Liveness & sleep detection (#1666)
  private livenessTimer: NodeJS.Timeout | null = null
  private lastActivityTime = 0
  private lastLivenessEvidenceAtMs = 0
  private lastLivenessEvidenceMonotonicMs = 0
  private frameWaitTimer: NodeJS.Timeout | null = null
  private redialsOnNewSocket = false
  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: official 2.1.328 reopenAtOnce state
  private quietRedial = false
  private stopListeningForSleep?: () => void
  private onDiagnostic?: (
    message: string,
    level: 'info' | 'warn' | 'error',
    kind?: string,
  ) => void
  // Network-change fast recovery (#2111)
  private networkCheckTimer: NodeJS.Timeout | null = null
  private lastNetworkFingerprint: string | null = null

  // POST URL (derived from SSE URL)
  private postUrl: string

  // Runtime epoch for CCR v2 event format

  /**
   * densable 2.1.238 #33 — non-origin 403 streak. Default on; remote-bridge
   * may pass tengu_ethereal_mist. Origin 403 / expired streak still close.
   */
  private nonOrigin403Enabled: boolean
  private onNonOrigin403Recover?: (streak: NonOrigin403Streak) => void
  private nonOrigin403Streak: NonOrigin403Streak | null = null

  constructor(
    private readonly url: URL,
    headers: Record<string, string> = {},
    sessionId?: string,
    refreshHeaders?: () => Record<string, string>,
    initialSequenceNum?: number,
    /**
     * Per-instance auth header source. Omit to read the process-wide
     * CLAUDE_CODE_SESSION_ACCESS_TOKEN (single-session callers). Required
     * for concurrent multi-session callers — the env-var path is a process
     * global and would stomp across sessions.
     */
    getAuthHeaders?: () => Record<string, string>,
    nonOrigin403?: {
      enabled?: boolean
      onRecover?: (streak: NonOrigin403Streak) => void
      onProcessSlept?: (listener: (stalledMs: number) => void) => () => void
      onDiagnostic?: (
        message: string,
        level: 'info' | 'warn' | 'error',
        kind?: string,
      ) => void
    },
  ) {
    this.headers = headers
    this.sessionId = sessionId
    this.refreshHeaders = refreshHeaders
    this.getAuthHeaders = getAuthHeaders ?? getSessionIngressAuthHeaders
    this.nonOrigin403Enabled = nonOrigin403?.enabled ?? true
    this.onNonOrigin403Recover = nonOrigin403?.onRecover
    this.onDiagnostic = nonOrigin403?.onDiagnostic
    this.stopListeningForSleep = nonOrigin403?.onProcessSlept?.(
      this.onSleepNotice,
    )
    this.postUrl = convertSSEUrlToPostUrl(url)
    // Seed with a caller-provided high-water mark so the first connect()
    // sends from_sequence_num / Last-Event-ID. Without this, a fresh
    // SSETransport always asks the server to replay from sequence 0 —
    // the entire session history on every transport swap.
    if (initialSequenceNum !== undefined && initialSequenceNum > 0) {
      this.lastSequenceNum = initialSequenceNum
    }
    logForDebugging(`SSETransport: SSE URL = ${url.href}`)
    logForDebugging(`SSETransport: POST URL = ${this.postUrl}`)
    logForDiagnosticsNoPII('info', 'cli_sse_transport_initialized')
  }

  /**
   * High-water mark of sequence numbers seen on this stream. Callers that
   * recreate the transport (e.g. replBridge onWorkReceived) read this before
   * close() and pass it as `initialSequenceNum` to the next instance so the
   * server resumes from the right point instead of replaying everything.
   */
  getLastSequenceNum(): number {
    return this.lastSequenceNum
  }

  async connect(): Promise<void> {
    if (this.state !== 'idle' && this.state !== 'reconnecting') {
      logForDebugging(
        `SSETransport: Cannot connect, current state is ${this.state}`,
        { level: 'error' },
      )
      logForDiagnosticsNoPII('error', 'cli_sse_connect_failed')
      return
    }
    this.startNetworkChangeMonitor()

    this.state = 'reconnecting'
    const connectStartTime = Date.now()

    // Build SSE URL with sequence number for resumption
    const sseUrl = new URL(this.url.href)
    if (this.lastSequenceNum > 0) {
      sseUrl.searchParams.set('from_sequence_num', String(this.lastSequenceNum))
    }

    // Build headers -- use fresh auth headers (supports Cookie for session keys).
    // Remove stale Authorization header from this.headers when Cookie auth is used,
    // since sending both confuses the auth interceptor.
    const authHeaders = this.getAuthHeaders()
    const headers: Record<string, string> = {
      ...this.headers,
      ...authHeaders,
      Accept: 'text/event-stream',
      'anthropic-version': '2023-06-01',
      'User-Agent': getClaudeCodeUserAgent(),
    }
    if (authHeaders['Cookie']) {
      delete headers['Authorization']
    }
    if (this.lastSequenceNum > 0) {
      headers['Last-Event-ID'] = String(this.lastSequenceNum)
    }

    logForDebugging(`SSETransport: Opening ${sseUrl.href}`)
    logForDiagnosticsNoPII('info', 'cli_sse_connect_opening')

    const controller = new AbortController()
    this.abortController = controller
    const freshSocket = this.redialsOnNewSocket
    let connectTimedOut = false
    const connectTimer = setTimeout(() => {
      connectTimedOut = true
      controller.abort()
    }, CONNECT_TIMEOUT_MS)
    connectTimer.unref?.()

    try {
      const proxyOpts = getProxyFetchOptions({ url: sseUrl.href })
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      const response = await fetch(sseUrl.href, {
        ...proxyOpts,
        headers,
        signal: controller.signal,
        redirect: 'error',
        ...(freshSocket ? { keepalive: false } : {}),
      } as RequestInit)
      clearTimeout(connectTimer)

      if (controller.signal.aborted || this.abortController !== controller) {
        await response.body?.cancel().catch(() => {})
        if (
          connectTimedOut &&
          this.abortController === controller &&
          !this.isClosingOrClosed()
        ) {
          logForDebugging(
            `SSETransport: Connect timed out after ${CONNECT_TIMEOUT_MS}ms, reconnecting`,
            { level: 'error' },
          )
          logForDiagnosticsNoPII('error', 'cli_sse_connect_error')
          this.handleConnectionError()
        }
        return
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        const now = Date.now()
        const rejectSource =
          response.status === 403
            ? classify403RejectSource(response.headers)
            : undefined
        if (this.nonOrigin403Enabled && response.status === 403) {
          this.nonOrigin403Streak = advanceNonOriginStreak(
            this.nonOrigin403Streak,
            rejectSource,
            now,
          )
        } else if (response.status === 403) {
          this.nonOrigin403Streak = null
        }
        const retryNonOrigin =
          this.nonOrigin403Enabled &&
          isNonOrigin403Retryable(this.nonOrigin403Streak, now)
        const isPermanent =
          PERMANENT_HTTP_CODES.has(response.status) && !retryNonOrigin
        logForDebugging(
          `SSETransport: HTTP ${response.status}${isPermanent ? ' (permanent)' : ''}${rejectSource ? ` source=${rejectSource}` : ''}`,
          { level: 'error' },
        )
        logForDiagnosticsNoPII('error', 'cli_sse_connect_http_error', {
          status: response.status,
        })

        if (isPermanent) {
          const cause =
            response.status === 403
              ? closedCauseFor403(rejectSource, this.nonOrigin403Streak)
              : undefined
          this.nonOrigin403Streak = null
          this.cleanupTimersAndMonitors()
          this.state = 'closed'
          this.abortController = null
          this.onCloseCallback?.(response.status, cause)
          return
        }

        this.handleConnectionError()
        return
      }

      if (!response.body) {
        logForDebugging('SSETransport: No response body')
        this.handleConnectionError()
        return
      }

      // Successfully connected
      const connectDuration = Date.now() - connectStartTime
      logForDebugging('SSETransport: Connected')
      logForDiagnosticsNoPII('info', 'cli_sse_connect_connected', {
        duration_ms: connectDuration,
      })

      this.state = 'connected'
      this.redialsOnNewSocket = false
      this.reconnectAttempts = 0
      this.reconnectStartTime = null
      this.resetLivenessTimer()

      // Read the SSE stream
      await this.readStream(response.body, controller)
    } catch (error) {
      clearTimeout(connectTimer)
      if (this.abortController !== controller) {
        // Superseded by a newer connection (e.g. onNetworkChange) or closed
        return
      }
      if (connectTimedOut && !this.isClosingOrClosed()) {
        logForDebugging(
          `SSETransport: Connect timed out after ${CONNECT_TIMEOUT_MS}ms, reconnecting`,
          { level: 'error' },
        )
        logForDiagnosticsNoPII('error', 'cli_sse_connect_error')
        this.handleConnectionError()
        return
      }
      if (controller.signal.aborted) {
        // Intentional close
        return
      }

      logForDebugging(
        `SSETransport: Connection error: ${errorMessage(error)}`,
        { level: 'error' },
      )
      logForDiagnosticsNoPII('error', 'cli_sse_connect_error')
      this.handleConnectionError()
    }
  }

  /**
   * Read and process the SSE stream body.
   */
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  private async readStream(
    body: ReadableStream<Uint8Array>,
    controller: AbortController,
  ): Promise<void> {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    // Official 2.1.336 (#146): large messages (e.g. with pictures) exceed 1MB;
    // allow up to 32MB while still bounding unbounded memory growth.
    const MAX_BUFFER_BYTES = 32 * 1024 * 1024

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (
          controller.signal.aborted ||
          this.abortController !== controller ||
          this.isClosingOrClosed()
        ) {
          return
        }

        // Official 2.1.336 (#146): raw bytes arriving prove the stream is still
        // actively delivering a large frame on a slow connection — reset the
        // liveness timer immediately instead of waiting for the closing \n\n.
        if (value && value.byteLength > 0) {
          this.resetLivenessTimer()
        }

        buffer += decoder.decode(value, STREAM_DECODE_OPTS)
        if (buffer.length > MAX_BUFFER_BYTES) {
          logForDebugging(
            `SSETransport: Buffer exceeded ${MAX_BUFFER_BYTES} bytes — dropping connection`,
            { level: 'error' },
          )
          logForDiagnosticsNoPII('error', 'cli_sse_buffer_overflow')
          break
        }
        const { frames, remaining } = parseSSEFrames(buffer)
        buffer = remaining

        for (const frame of frames) {
          if (
            controller.signal.aborted ||
            this.abortController !== controller ||
            this.isClosingOrClosed()
          ) {
            return
          }
          // Any frame (including keepalive comments) proves the connection is alive
          this.resetLivenessTimer()
          this.settleNonOrigin403Recovered()

          if (frame.id) {
            const seqNum = parseInt(frame.id, 10)
            if (!isNaN(seqNum)) {
              if (this.seenSequenceNums.has(seqNum)) {
                logForDebugging(
                  `SSETransport: DUPLICATE frame seq=${seqNum} (lastSequenceNum=${this.lastSequenceNum}, seenCount=${this.seenSequenceNums.size})`,
                  { level: 'warn' },
                )
                logForDiagnosticsNoPII('warn', 'cli_sse_duplicate_sequence')
              } else {
                this.seenSequenceNums.add(seqNum)
                // Prevent unbounded growth: once we have many entries, prune
                // old sequence numbers that are well below the high-water mark.
                // Only sequence numbers near lastSequenceNum matter for dedup.
                if (this.seenSequenceNums.size > 1000) {
                  const threshold = this.lastSequenceNum - 200
                  for (const s of this.seenSequenceNums) {
                    if (s < threshold) {
                      this.seenSequenceNums.delete(s)
                    }
                  }
                }
              }
              if (seqNum > this.lastSequenceNum) {
                this.lastSequenceNum = seqNum
              }
            }
          }

          if (frame.event && frame.data) {
            this.handleSSEFrame(frame.event, frame.data)
          } else if (frame.data) {
            // data: without event: — server is emitting the old envelope format
            // or a bug. Log so incidents show as a signal instead of silent drops.
            logForDebugging(
              'SSETransport: Frame has data: but no event: field — dropped',
              { level: 'warn' },
            )
            logForDiagnosticsNoPII('warn', 'cli_sse_frame_missing_event_field')
          }
        }
      }
    } catch (error) {
      if (controller.signal.aborted || this.abortController !== controller) {
        return
      }
      logForDebugging(
        `SSETransport: Stream read error: ${errorMessage(error)}`,
        { level: 'error' },
      )
      logForDiagnosticsNoPII('error', 'cli_sse_stream_read_error')
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }

    if (controller.signal.aborted || this.abortController !== controller) {
      return
    }

    // Stream ended — reconnect unless we're closing
    if (this.state !== 'closing' && this.state !== 'closed') {
      logForDebugging('SSETransport: Stream ended, reconnecting')
      this.handleConnectionError()
    }
  }

  /**
   * Handle a single SSE frame. The event: field names the variant; data:
   * carries the inner proto JSON directly (no envelope).
   *
   * Worker subscribers only receive client_event frames (see notifier.go) —
   * any other event type indicates a server-side change that CC doesn't yet
   * understand. Log a diagnostic so we notice in telemetry.
   */
  private handleSSEFrame(eventType: string, data: string): void {
    if (eventType !== 'client_event') {
      logForDebugging(
        `SSETransport: Unexpected SSE event type '${eventType}' on worker stream`,
        { level: 'warn' },
      )
      logForDiagnosticsNoPII('warn', 'cli_sse_unexpected_event_type', {
        event_type: eventType,
      })
      return
    }

    let ev: StreamClientEvent
    try {
      ev = jsonParse(data) as StreamClientEvent
    } catch (error) {
      logForDebugging(
        `SSETransport: Failed to parse client_event data: ${errorMessage(error)}`,
        { level: 'error' },
      )
      return
    }

    const payload = ev.payload
    if (payload && typeof payload === 'object' && 'type' in payload) {
      const sessionLabel = this.sessionId ? ` session=${this.sessionId}` : ''
      logForDebugging(
        `SSETransport: Event seq=${ev.sequence_num} event_id=${ev.event_id} event_type=${ev.event_type} payload_type=${String(payload.type)}${sessionLabel}`,
      )
      logForDiagnosticsNoPII('info', 'cli_sse_message_received')
      // Official 2.1.328 `Jzs` / `Ajr`: enforce server-only event types match
      // envelope `ev.event_type` and drop worker-echoed `control_request` frames.
      if (
        typeof payload.type === 'string' &&
        SERVER_ONLY_SSE_EVENT_TYPES.has(payload.type) &&
        ev.event_type !== payload.type
      ) {
        logForDiagnosticsNoPII(
          'warn',
          'cli_sse_server_only_event_type_mismatch',
          {
            event_type: ev.event_type,
            payload_type: payload.type,
          },
        )
      } else if (payload.type === 'control_request' && ev.source === 'worker') {
        logForDiagnosticsNoPII('warn', 'cli_sse_worker_control_request_dropped')
      } else {
        // Pass the unwrapped payload as newline-delimited JSON,
        // matching the format that StructuredIO/WebSocketTransport consumers expect
        this.onData?.(jsonStringify(payload) + '\n')
      }
    } else {
      logForDebugging(
        `SSETransport: Ignoring client_event with no type in payload: event_id=${ev.event_id}`,
      )
    }

    if (!this.isClosingOrClosed()) {
      this.onEventCallback?.(ev)
    }
  }

  /**
   * Handle connection errors with exponential backoff and time budget.
   */
  private handleConnectionError(): void {
    rcLog(
      `SSE handleConnectionError: state=${this.state}` +
        ` lastSeqNum=${this.getLastSequenceNum()}` +
        ` reconnectAttempts=${this.reconnectAttempts}` +
        ` msSinceLastActivity=${this.lastActivityTime > 0 ? Date.now() - this.lastActivityTime : -1}`,
    )
    this.clearLivenessTimer()

    if (this.state === 'closing' || this.state === 'closed') return

    // Abort any in-flight SSE fetch
    this.abortController?.abort()
    this.abortController = null

    const now = Date.now()
    if (!this.reconnectStartTime) {
      this.reconnectStartTime = now
    }

    const elapsed = now - this.reconnectStartTime
    if (elapsed < RECONNECT_GIVE_UP_MS) {
      // Clear any existing timer
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }

      // Refresh headers before reconnecting
      if (this.refreshHeaders) {
        const freshHeaders = this.refreshHeaders()
        Object.assign(this.headers, freshHeaders)
        logForDebugging('SSETransport: Refreshed headers for reconnect')
      }

      this.state = 'reconnecting'
      this.reconnectAttempts++

      const baseDelay = Math.min(
        RECONNECT_BASE_DELAY_MS * 2 ** (this.reconnectAttempts - 1),
        RECONNECT_MAX_DELAY_MS,
      )
      // Add ±25% jitter
      const delay = Math.max(
        0,
        baseDelay + baseDelay * 0.25 * (2 * Math.random() - 1),
      )

      logForDebugging(
        `SSETransport: Reconnecting in ${Math.round(delay)}ms (attempt ${this.reconnectAttempts}, ${Math.round(elapsed / 1000)}s elapsed)`,
      )
      logForDiagnosticsNoPII('error', 'cli_sse_reconnect_attempt', {
        reconnectAttempts: this.reconnectAttempts,
      })

      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null
        if (this.state === 'closing' || this.state === 'closed') return
        void this.connect()
      }, delay)
      this.reconnectTimer.unref?.()
    } else {
      logForDebugging(
        `SSETransport: Reconnection time budget exhausted after ${Math.round(elapsed / 1000)}s`,
        { level: 'error' },
      )
      logForDiagnosticsNoPII('error', 'cli_sse_reconnect_exhausted', {
        reconnectAttempts: this.reconnectAttempts,
        elapsedMs: elapsed,
      })
      this.cleanupTimersAndMonitors()
      this.state = 'closed'
      this.abortController = null
      this.onCloseCallback?.()
    }
  }

  /**
   * Official 2.1.328 #1666 (`chunk@314581121.js @207602`): immediately reopen
   * the SSE connection with zero backoff. When `reason === 'sleep'`, sets
   * `redialsOnNewSocket = true` so the next `fetch()` dials on a fresh socket
   * (`keepalive: false`) instead of reusing a stale half-open pooled socket.
   */
  public reopenAtOnce(reason: 'renewal' | 'sleep' | 'long_poll'): void {
    if (this.state === 'closing' || this.state === 'closed') return
    if (this.refreshHeaders) {
      const freshHeaders = this.refreshHeaders()
      Object.assign(this.headers, freshHeaders)
    }
    this.clearLivenessTimer()
    if (this.frameWaitTimer) {
      clearTimeout(this.frameWaitTimer)
      this.frameWaitTimer = null
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (reason !== 'long_poll' && this.abortController !== null) {
      this.abortController.abort(
        reason === 'renewal'
          ? RENEWAL_ABORT_REASON
          : LIVENESS_OR_SLEEP_ABORT_REASON,
      )
    }
    this.abortController = null
    this.reconnectAttempts = 0
    this.state = 'reconnecting'
    this.quietRedial = reason === 'long_poll'
    this.redialsOnNewSocket = reason === 'sleep'
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.state === 'closing' || this.state === 'closed') return
      void this.connect()
    }, 0)
    this.reconnectTimer.unref?.()
  }

  /**
   * Official 2.1.328 #1666 (`chunk@314581121.js @211151`): reopen immediately
   * with zero backoff after host sleep or process pause.
   */
  public reopenAfterSleep(
    lateMs: number,
    seenBy: 'liveness_timer' | 'stall_detector',
  ): boolean {
    if (this.state !== 'connected') return false
    if (this.frameWaitTimer) {
      clearTimeout(this.frameWaitTimer)
      this.frameWaitTimer = null
    }
    try {
      this.reopenAtOnce('sleep')
    } catch (err) {
      logForDebugging(
        `SSETransport: Could not reconnect at once after a pause or sleep, so leaving it to the liveness timeout: ${errorMessage(err)}`,
        { level: 'error' },
      )
      return false
    }
    logForDebugging(
      `SSETransport: Reconnecting now with no backoff: the process was probably paused or asleep (the ${
        seenBy === 'liveness_timer' ? 'liveness timer' : 'stall detector'
      } ran at least ${Math.round(lateMs / 1000)}s late)`,
    )
    logForDiagnosticsNoPII('warn', 'cli_sse_reopened_after_sleep', {
      late_ms: Math.round(lateMs),
      seen_by: seenBy,
    })
    this.onDiagnostic?.(
      `SSE: reconnecting at once: the process was probably paused or asleep (a check ran at least ${Math.round(lateMs / 1000)}s late)`,
      'warn',
      'sse_reopened_after_sleep',
    )
    return true
  }

  /**
   * Official 2.1.328 #1666 (`chunk@314581121.js @211790`): called by an
   * external stall/sleep detector when wall-clock jump or event-loop stall
   * exceeds threshold. Gives the socket `SSE_SLEEP_FRAME_WAIT_MS` (20ms) to
   * deliver a buffered frame before forcing a fresh-socket reopen.
   */
  public readonly onSleepNotice = (stalledMs: number): void => {
    if (this.state !== 'connected' || this.frameWaitTimer !== null) return
    if (this.silentForMs() < stalledMs) {
      logForDebugging(
        `SSETransport: Keeping the stream after a pause or stall of at least ${Math.round(stalledMs / 1000)}s: it has connected or delivered a frame since then`,
      )
      return
    }
    this.frameWaitTimer = setTimeout(
      this.onFrameWaitEnd,
      SSE_SLEEP_FRAME_WAIT_MS,
      this.lastLivenessEvidenceMonotonicMs,
      stalledMs,
    )
    this.frameWaitTimer.unref?.()
  }

  private readonly onFrameWaitEnd = (
    prevMonotonicMs: number,
    stalledMs: number,
  ): void => {
    this.frameWaitTimer = null
    if (this.lastLivenessEvidenceMonotonicMs !== prevMonotonicMs) {
      logForDebugging(
        `SSETransport: Keeping the stream after a pause or stall of at least ${Math.round(stalledMs / 1000)}s: it connected or delivered a frame within ${SSE_SLEEP_FRAME_WAIT_MS} ms of the notice`,
      )
      return
    }
    this.reopenAfterSleep(stalledMs, 'stall_detector')
  }

  public silentForMs(): number {
    return Math.max(
      Date.now() - this.lastLivenessEvidenceAtMs,
      performance.now() - this.lastLivenessEvidenceMonotonicMs,
    )
  }

  /**
   * Bound timeout callback. Hoisted from an inline closure so that
   * resetLivenessTimer (called per-frame) does not allocate a new closure
   * on every SSE frame.
   */
  private readonly onLivenessTimeout = (): void => {
    this.livenessTimer = null
    if (this.isClosingOrClosed()) return
    const lateMs = this.silentForMs() - LIVENESS_TIMEOUT_MS
    if (
      (lateMs > SSE_SLEEP_LATE_THRESHOLD_MS || this.frameWaitTimer !== null) &&
      this.reopenAfterSleep(lateMs, 'liveness_timer')
    ) {
      return
    }
    rcLog(
      `SSE liveness timeout (${LIVENESS_TIMEOUT_MS}ms)` +
        ` lastSeqNum=${this.getLastSequenceNum()}` +
        ` state=${this.state}`,
    )
    logForDebugging('SSETransport: Liveness timeout, reconnecting', {
      level: 'error',
    })
    logForDiagnosticsNoPII('error', 'cli_sse_liveness_timeout')
    this.abortController?.abort(LIVENESS_OR_SLEEP_ABORT_REASON)
    this.handleConnectionError()
  }

  /**
   * Reset the liveness timer. If no SSE frame arrives within the timeout,
   * treat the connection as dead and reconnect.
   */
  private resetLivenessTimer(): void {
    if (this.isClosingOrClosed()) return
    const nowWall = Date.now()
    this.lastActivityTime = nowWall
    this.lastLivenessEvidenceAtMs = nowWall
    this.lastLivenessEvidenceMonotonicMs = performance.now()
    this.clearLivenessTimer()
    this.livenessTimer = setTimeout(this.onLivenessTimeout, LIVENESS_TIMEOUT_MS)
    this.livenessTimer.unref?.()
  }

  private clearLivenessTimer(): void {
    if (this.livenessTimer) {
      clearTimeout(this.livenessTimer)
      this.livenessTimer = null
    }
  }

  /**
   * Official 2.1.323 #2111: detect Wi-Fi switches / VPN reconnects and redial
   * immediately (resetting backoff) instead of staying disconnected for 60s+.
   */
  public startNetworkChangeMonitor(): void {
    if (this.networkCheckTimer) return
    this.lastNetworkFingerprint = computeNetworkInterfacesFingerprint()
    this.networkCheckTimer = setInterval(() => {
      if (this.state === 'closing' || this.state === 'closed') {
        this.stopNetworkChangeMonitor()
        return
      }
      const next = computeNetworkInterfacesFingerprint()
      if (
        this.lastNetworkFingerprint !== null &&
        next !== this.lastNetworkFingerprint
      ) {
        this.lastNetworkFingerprint = next
        this.onNetworkChange()
      }
    }, NETWORK_CHANGE_POLL_MS)
    this.networkCheckTimer.unref?.()
  }

  private stopNetworkChangeMonitor(): void {
    if (this.networkCheckTimer) {
      clearInterval(this.networkCheckTimer)
      this.networkCheckTimer = null
    }
  }

  /** @internal Trigger immediate redial on network change (e.g. Wi-Fi / VPN). */
  public onNetworkChange(): void {
    if (this.state === 'closing' || this.state === 'closed') return
    logForDebugging(
      'SSETransport: Network interface change detected — reconnecting immediately',
    )
    this.reconnectAttempts = 0
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
      void this.connect()
      return
    }
    if (this.state === 'connected' || this.abortController !== null) {
      this.clearLivenessTimer()
      this.abortController?.abort()
      this.abortController = null
      this.state = 'reconnecting'
      void this.connect()
    }
  }

  // -----------------------------------------------------------------------
  // Write (HTTP POST) — same pattern as HybridTransport
  // -----------------------------------------------------------------------

  async write(message: StdoutMessage): Promise<void> {
    const authHeaders = this.getAuthHeaders()
    if (Object.keys(authHeaders).length === 0) {
      logForDebugging('SSETransport: No session token available for POST')
      logForDiagnosticsNoPII('warn', 'cli_sse_post_no_token')
      return
    }

    const headers: Record<string, string> = {
      ...authHeaders,
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      'User-Agent': getClaudeCodeUserAgent(),
    }

    logForDebugging(
      `SSETransport: POST body keys=${Object.keys(message as Record<string, unknown>).join(',')}`,
    )

    for (let attempt = 1; attempt <= POST_MAX_RETRIES; attempt++) {
      try {
        const response = await axios.post(this.postUrl, message, {
          headers,
          timeout: POST_TIMEOUT_MS,
          maxRedirects: 0,
          validateStatus: alwaysValidStatus,
        })

        if (response.status === 200 || response.status === 201) {
          logForDebugging(`SSETransport: POST success type=${message.type}`)
          return
        }

        logForDebugging(
          `SSETransport: POST ${response.status} body=${jsonStringify(response.data).slice(0, 200)}`,
        )
        // 3xx redirects (blocked by maxRedirects: 0) and 4xx errors (except 429) are permanent - don't retry
        if (
          (response.status >= 300 && response.status < 400) ||
          (response.status >= 400 &&
            response.status < 500 &&
            response.status !== 429)
        ) {
          logForDebugging(
            `SSETransport: POST returned ${response.status} (non-retryable), not retrying`,
          )
          logForDiagnosticsNoPII('warn', 'cli_sse_post_client_error', {
            status: response.status,
          })
          return
        }

        // 429 or 5xx - retry
        logForDebugging(
          `SSETransport: POST returned ${response.status}, attempt ${attempt}/${POST_MAX_RETRIES}`,
        )
        logForDiagnosticsNoPII('warn', 'cli_sse_post_retryable_error', {
          status: response.status,
          attempt,
        })
      } catch (error) {
        const axiosError = error as AxiosError
        logForDebugging(
          `SSETransport: POST error: ${axiosError.message}, attempt ${attempt}/${POST_MAX_RETRIES}`,
        )
        logForDiagnosticsNoPII('warn', 'cli_sse_post_network_error', {
          attempt,
        })
      }

      if (attempt === POST_MAX_RETRIES) {
        logForDebugging(
          `SSETransport: POST failed after ${POST_MAX_RETRIES} attempts, continuing`,
        )
        logForDiagnosticsNoPII('warn', 'cli_sse_post_retries_exhausted')
        return
      }

      const delayMs = Math.min(
        POST_BASE_DELAY_MS * 2 ** (attempt - 1),
        POST_MAX_DELAY_MS,
      )
      await sleep(delayMs)
    }
  }

  // -----------------------------------------------------------------------
  // Transport interface
  // -----------------------------------------------------------------------

  isConnectedStatus(): boolean {
    return this.state === 'connected'
  }

  isClosedStatus(): boolean {
    return this.state === 'closed'
  }

  private isClosingOrClosed(): boolean {
    return this.state === 'closing' || this.state === 'closed'
  }

  setOnData(callback: (data: string) => void): void {
    this.onData = callback
  }

  setOnClose(callback: (closeCode?: number, cause?: string) => void): void {
    this.onCloseCallback = callback
  }

  /** densable settleNonOriginStreakRecovered — first live frame after a streak. */
  private settleNonOrigin403Recovered(): void {
    const streak = this.nonOrigin403Streak
    if (!streak) return
    this.nonOrigin403Streak = null
    this.onNonOrigin403Recover?.(streak)
  }

  setOnEvent(callback: (event: StreamClientEvent) => void): void {
    this.onEventCallback = callback
  }

  private cleanupTimersAndMonitors(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.frameWaitTimer) {
      clearTimeout(this.frameWaitTimer)
      this.frameWaitTimer = null
    }
    this.stopListeningForSleep?.()
    this.stopListeningForSleep = undefined
    this.clearLivenessTimer()
    this.stopNetworkChangeMonitor()
  }

  close(): void {
    this.cleanupTimersAndMonitors()
    this.state = 'closed'
    this.abortController?.abort()
    this.abortController = null
  }
}

// ---------------------------------------------------------------------------
// URL Conversion
// ---------------------------------------------------------------------------

/**
 * Convert an SSE URL to the HTTP POST endpoint URL.
 * The SSE stream URL and POST URL share the same base; the POST endpoint
 * is at `/events` (without `/stream`).
 *
 * From: https://api.example.com/v2/session_ingress/session/<session_id>/events/stream
 * To:   https://api.example.com/v2/session_ingress/session/<session_id>/events
 */
function convertSSEUrlToPostUrl(sseUrl: URL): string {
  let pathname = sseUrl.pathname
  // Remove /stream suffix to get the POST events endpoint
  if (pathname.endsWith('/stream')) {
    pathname = pathname.slice(0, -'/stream'.length)
  }
  return `${sseUrl.protocol}//${sseUrl.host}${pathname}`
}

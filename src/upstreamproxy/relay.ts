/* eslint-disable eslint-plugin-n/no-unsupported-features/node-builtins */
/**
 * CONNECT-over-WebSocket relay for CCR upstreamproxy.
 *
 * Listens on localhost TCP, accepts HTTP CONNECT from curl/gh/kubectl/etc,
 * and tunnels bytes over WebSocket to the CCR upstreamproxy endpoint.
 * The CCR server-side terminates the tunnel, MITMs TLS, injects org-configured
 * credentials (e.g. DD-API-KEY), and forwards to the real upstream.
 *
 * WHY WebSocket and not raw CONNECT: CCR ingress is GKE L7 with path-prefix
 * routing; there's no connect_matcher in cdk-constructs. The session-ingress
 * tunnel (sessions/tunnel/v1alpha/tunnel.proto) already uses this pattern.
 *
 * Protocol: bytes are wrapped in UpstreamProxyChunk protobuf messages
 * (`message UpstreamProxyChunk { bytes data = 1; }`) for compatibility with
 * gateway.NewWebSocketStreamAdapter on the server side.
 */

import { createServer, type Socket as NodeSocket } from 'node:net'
import {
  classifyProxyConnectError,
  type ProxyConnectErrorKind,
} from '../bridge/remoteControlEndpointReason.js'
import { logForDebugging } from '../utils/debug.js'
import { getWebSocketTLSOptions } from '../utils/mtls.js'
import { getWebSocketProxyAgent, getWebSocketProxyUrl } from '../utils/proxy.js'
import { getBootstrapSessionHost, HostSlot } from '../utils/sessionHost.js'

// The CCR container runs behind an egress gateway — direct outbound is
// blocked, so the WS upgrade must go through the same HTTP CONNECT proxy
// everything else uses. undici's globalThis.WebSocket does not consult
// the global dispatcher for the upgrade, so under Node we use the ws package
// with an explicit agent (same pattern as SessionsWebSocket). Bun's native
// WebSocket takes a proxy URL directly. Preloaded in startNodeRelay so
// openTunnel stays synchronous and the CONNECT state machine doesn't race.
type WSCtor = typeof import('ws').default

// Intersection of the surface openTunnel touches. Both undici's
// globalThis.WebSocket and the ws package satisfy this via property-style
// onX handlers.
type WebSocketLike = Pick<
  WebSocket,
  | 'onopen'
  | 'onmessage'
  | 'onerror'
  | 'onclose'
  | 'send'
  | 'close'
  | 'readyState'
  | 'binaryType'
> & {
  OPEN?: number
  bufferedAmount?: number
  _socket?: {
    pause?: () => void
    resume?: () => void
  }
}

const WS_OPEN = 1

// Envoy per-request buffer cap. Week-1 Datadog payloads won't hit this, but
// design for it so git-push doesn't need a relay rewrite.
const MAX_CHUNK_BYTES = 512 * 1024

// Cap HTTP CONNECT request head (bytes before CRLF CRLF).
const MAX_CONNECT_HEAD_BYTES = 8192

// Cap buffered client bytes before upstream WS opens (prevents pre-open OOM).
export const MAX_PENDING_BYTES = 4 * 1024 * 1024

// Cap buffered downstream bytes when TCP client stalls reading (prevents OOM).
export const MAX_WRITE_BUF_BYTES = 8 * 1024 * 1024

// Cap buffered upstream WS bytes when client writes faster than WS drains.
export const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024

// Upstream WS handshake timeout so stalled upgrades cannot leak connections.
export const DEFAULT_WS_CONNECT_TIMEOUT_MS = 30_000

// Sidecar idle timeout is 50s; ping well inside that.
const PING_INTERVAL_MS = 30_000

// Official 2.1.328 (#405): cap concurrent client TCP connections and sweep
// connections that open a socket without sending a complete CONNECT request
// head within `requestHeadTimeoutMs`.
export const DEFAULT_MAX_CLIENT_CONNECTIONS = 8192
export const DEFAULT_REQUEST_HEAD_TIMEOUT_MS = 30_000

export type UpstreamProxyRelayStats = {
  maxClientConnections: number
  clientConnections: number
  clientConnectionsPeak: number
  clientConnectionsRefused: number
  requestHeadTimeoutMs: number
  requestHeadTimeouts: number
}

type UpstreamProxyRelayHostState = {
  relayStats: UpstreamProxyRelayStats
  recentRelayFailures: RelayFailureRecord[]
  activeDestroyTimerCount: number
}

const upstreamProxyRelayHostSlot = new HostSlot<UpstreamProxyRelayHostState>(
  () => ({
    relayStats: {
      maxClientConnections: DEFAULT_MAX_CLIENT_CONNECTIONS,
      clientConnections: 0,
      clientConnectionsPeak: 0,
      clientConnectionsRefused: 0,
      requestHeadTimeoutMs: DEFAULT_REQUEST_HEAD_TIMEOUT_MS,
      requestHeadTimeouts: 0,
    },
    recentRelayFailures: [],
    activeDestroyTimerCount: 0,
  }),
)

function getUpstreamProxyRelayHostState(): UpstreamProxyRelayHostState {
  return upstreamProxyRelayHostSlot.of(getBootstrapSessionHost())
}

export function getUpstreamProxyRelayStats(): Readonly<UpstreamProxyRelayStats> {
  return { ...getUpstreamProxyRelayHostState().relayStats }
}

export function resetUpstreamProxyRelayStatsForTests(): void {
  const { relayStats } = getUpstreamProxyRelayHostState()
  relayStats.maxClientConnections = DEFAULT_MAX_CLIENT_CONNECTIONS
  relayStats.clientConnections = 0
  relayStats.clientConnectionsPeak = 0
  relayStats.clientConnectionsRefused = 0
  relayStats.requestHeadTimeoutMs = DEFAULT_REQUEST_HEAD_TIMEOUT_MS
  relayStats.requestHeadTimeouts = 0
}

export function buildTooManyConnectionsResponse(maxConns: number): string {
  const body =
    `this proxy already has ${maxConns} connections open, the most it allows, ` +
    `so it refused this one. Run fewer downloads or requests at once, or stop ` +
    `a program that leaves connections open, then retry.`
  return (
    'HTTP/1.1 503 Service Unavailable\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    'Connection: close\r\n\r\n' +
    body
  )
}

export function buildRequestHeadTimeoutResponse(timeoutMs: number): string {
  const secs = Math.max(1, Math.round(timeoutMs / 1000))
  const body =
    `no complete CONNECT request arrived within ${secs} s after this connection ` +
    `opened, so the proxy closed it. Open a new connection to retry.`
  return (
    'HTTP/1.1 408 Request Timeout\r\n' +
    'Content-Type: text/plain; charset=utf-8\r\n' +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    'Connection: close\r\n\r\n' +
    body
  )
}

/**
 * Encode an UpstreamProxyChunk protobuf message by hand.
 *
 * For `message UpstreamProxyChunk { bytes data = 1; }` the wire format is:
 *   tag = (field_number << 3) | wire_type = (1 << 3) | 2 = 0x0a
 *   followed by varint length, followed by the bytes.
 *
 * protobufjs would be the general answer; for a single-field bytes message
 * the hand encoding is 10 lines and avoids a runtime dep in the hot path.
 */
export function encodeChunk(data: Uint8Array): Uint8Array {
  const len = data.length
  // varint encoding of length — most chunks fit in 1–3 length bytes
  const varint: number[] = []
  let n = len
  while (n > 0x7f) {
    varint.push((n & 0x7f) | 0x80)
    n >>>= 7
  }
  varint.push(n)
  const out = new Uint8Array(1 + varint.length + len)
  out[0] = 0x0a
  out.set(varint, 1)
  out.set(data, 1 + varint.length)
  return out
}

/**
 * Decode an UpstreamProxyChunk. Returns the data field, or null if malformed.
 * Tolerates the server sending a zero-length chunk (keepalive semantics).
 */
export function decodeChunk(buf: Uint8Array): Uint8Array | null {
  if (buf.length === 0) return new Uint8Array(0)
  if (buf[0] !== 0x0a) return null
  let len = 0
  let shift = 0
  let i = 1
  let terminated = false
  while (i < buf.length) {
    const b = buf[i]!
    if (shift === 28 && (b & 0x7f) > 0x0f) {
      return null
    }
    // Use unsigned 32-bit arithmetic so shift === 28 cannot produce a negative int
    len = (len + (b & 0x7f) * 2 ** shift) >>> 0
    i++
    if ((b & 0x80) === 0) {
      terminated = true
      break
    }
    shift += 7
    if (shift > 28) return null
  }
  if (!terminated) return null
  if (len > buf.length - i) return null
  return buf.subarray(i, i + len)
}

export type UpstreamProxyRelay = {
  port: number
  stop: () => void
}

/** densable 2.1.251 #48 / official 2.1.325 #1892 — status recentRelayFailures entries. */
export type RelayFailureRecord = {
  host?: string
  reason: string
  kind?: ProxyConnectErrorKind
  at: number
}

const MAX_RELAY_FAILURES = 32

function recordRelayFailure(
  reason: string,
  host?: string,
  kind?: ProxyConnectErrorKind,
  hostState: UpstreamProxyRelayHostState = getUpstreamProxyRelayHostState(),
): void {
  const { recentRelayFailures } = hostState
  recentRelayFailures.push({
    host,
    reason,
    ...(kind !== undefined ? { kind } : {}),
    at: Date.now(),
  })
  while (recentRelayFailures.length > MAX_RELAY_FAILURES) {
    recentRelayFailures.shift()
  }
}

/** Test/read helper for status. */
export function getRecentRelayFailures(): readonly RelayFailureRecord[] {
  return getUpstreamProxyRelayHostState().recentRelayFailures
}

export function clearRecentRelayFailuresForTests(): void {
  getUpstreamProxyRelayHostState().recentRelayFailures.length = 0
}

/**
 * densable GET /__agentproxy/status body — includes recentRelayFailures so
 * tools can name host+reason after a bare mid-transfer reset (#48).
 */
export function buildAgentProxyStatusBody(
  extra?: Record<string, unknown>,
  hostState: UpstreamProxyRelayHostState = getUpstreamProxyRelayHostState(),
): string {
  return JSON.stringify(
    {
      ...hostState.relayStats,
      ...extra,
      recentRelayFailures: [...hostState.recentRelayFailures],
    },
    null,
    2,
  )
}

type HeadTimeoutEntry = {
  sock: ClientSocket
  st: ConnState
}

/**
 * Short grace window after writing HTTP 408/503 and calling `sock.end()`
 * before forcibly destroying the socket so slowloris peers that never send
 * TCP FIN cannot hold FDs in `FIN_WAIT_2` indefinitely.
 */
const HEAD_TIMEOUT_DESTROY_GRACE_MS = 250

export function getActiveDestroyTimerCountForTests(): number {
  return getUpstreamProxyRelayHostState().activeDestroyTimerCount
}

/**
 * Official 2.1.328 (#405): two-bucket (`young` / `old`) request-head timeout
 * sweeper so idle/half-open client sockets that never finish sending a CONNECT
 * request head are closed with HTTP 408 without allocating a per-socket timer.
 */
function createHeadTimeoutSweeper(
  timeoutMs: number,
  hostState: UpstreamProxyRelayHostState,
): {
  track: (entry: HeadTimeoutEntry) => void
  untrack: (st: ConnState) => void
  scheduleDestroy: (sock: ClientSocket, st: ConnState) => void
  cancelDestroy: (st: ConnState) => void
  stop: () => void
} {
  let young = new Map<ConnState, HeadTimeoutEntry>()
  let old = new Map<ConnState, HeadTimeoutEntry>()
  let timer: ReturnType<typeof setInterval> | null = null
  const destroyTimers = new Map<ReturnType<typeof setTimeout>, () => void>()

  const cancelDestroy = (st: ConnState): void => {
    const dt = st.destroyTimer
    if (!dt) return
    clearTimeout(dt)
    if (destroyTimers.delete(dt)) {
      hostState.activeDestroyTimerCount = Math.max(
        0,
        hostState.activeDestroyTimerCount - 1,
      )
    }
    st.destroyTimer = undefined
    st.cancelDestroy = undefined
  }

  const scheduleDestroy = (sock: ClientSocket, st: ConnState): void => {
    if (!sock.destroy) return
    if (st.destroyTimer) {
      cancelDestroy(st)
    }
    const destroySock = () => {
      try {
        sock.destroy?.()
      } catch {
        // ignore
      }
    }
    const dt = setTimeout(() => {
      if (destroyTimers.delete(dt)) {
        hostState.activeDestroyTimerCount = Math.max(
          0,
          hostState.activeDestroyTimerCount - 1,
        )
      }
      if (st.destroyTimer === dt) {
        st.destroyTimer = undefined
        st.cancelDestroy = undefined
      }
      destroySock()
    }, HEAD_TIMEOUT_DESTROY_GRACE_MS)
    if (typeof dt === 'object' && 'unref' in dt) {
      dt.unref()
    }
    st.destroyTimer = dt
    st.cancelDestroy = () => cancelDestroy(st)
    destroyTimers.set(dt, destroySock)
    hostState.activeDestroyTimerCount++
  }

  const sweep = (): void => {
    const expired = old
    old = young
    young = new Map()
    for (const { sock, st } of expired.values()) {
      if (st.closed || !st.awaitingHead) continue
      st.awaitingHead = false
      hostState.relayStats.requestHeadTimeouts++
      recordRelayFailure(
        'request_head_timeout',
        st.connectTarget,
        undefined,
        hostState,
      )
      try {
        sock.write(buildRequestHeadTimeoutResponse(timeoutMs))
      } catch {
        // ignore write errors on half-closed socket
      }
      try {
        sock.end()
      } catch {
        // ignore
      }
      // Immediately release the connection slot (cleanupConn is idempotent via
      // st.counted) and schedule hard destroy so stalled peers that never send
      // TCP FIN cannot leak slots or FDs.
      cleanupConn(st)
      scheduleDestroy(sock, st)
    }
    if (young.size === 0 && old.size === 0 && timer !== null) {
      clearInterval(timer)
      timer = null
    }
  }

  const ensureTimer = (): void => {
    if (timer !== null || timeoutMs <= 0) return
    timer = setInterval(sweep, timeoutMs)
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref()
    }
  }

  return {
    track(entry) {
      if (timeoutMs <= 0) return
      young.set(entry.st, entry)
      ensureTimer()
    },
    untrack(st) {
      young.delete(st)
      old.delete(st)
    },
    scheduleDestroy,
    cancelDestroy,
    stop() {
      young.clear()
      old.clear()
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
      const pendingDestroys = [...destroyTimers.entries()]
      destroyTimers.clear()
      hostState.activeDestroyTimerCount = Math.max(
        0,
        hostState.activeDestroyTimerCount - pendingDestroys.length,
      )
      for (const [dt, destroySock] of pendingDestroys) {
        clearTimeout(dt)
        destroySock()
      }
    },
  }
}

type ConnState = {
  hostState: UpstreamProxyRelayHostState
  ws?: WebSocketLike
  connectBuf: Buffer
  pinger?: ReturnType<typeof setInterval>
  wsConnectTimer?: ReturnType<typeof setTimeout>
  uploadBackpressureTimer?: ReturnType<typeof setInterval>
  pending: Buffer[]
  pendingBytes: number
  wsOpen: boolean
  established: boolean
  connectRejected?: boolean
  closed: boolean
  connectTarget?: string
  /** Official 2.1.328 (#405): true until complete request head arrives or socket closes. */
  awaitingHead: boolean
  /** True once counted in `relayStats.clientConnections`. */
  counted: boolean
  /** Callback to remove from the head-timeout sweeper. */
  untrackHead?: () => void
  /** Bounded hard-destroy fallback timer after half-close (408/503/400/405/status). */
  destroyTimer?: ReturnType<typeof setTimeout>
  /** Callback to cancel `destroyTimer` and remove it from the sweeper set. */
  cancelDestroy?: () => void
  /** Schedule bounded hard-destroy after sock.end(). */
  scheduleDestroy?: () => void
}

type ClientSocket = {
  write: (data: Uint8Array | string) => boolean
  end: () => void
  destroy?: () => void
  pause?: () => void
  resume?: () => void
}

function newConnState(hostState: UpstreamProxyRelayHostState): ConnState {
  return {
    hostState,
    connectBuf: Buffer.alloc(0),
    pending: [],
    pendingBytes: 0,
    wsOpen: false,
    established: false,
    closed: false,
    awaitingHead: true,
    counted: false,
  }
}

function trackAcceptedConn(
  sock: ClientSocket,
  st: ConnState,
  maxClientConnections: number,
  sweeper: ReturnType<typeof createHeadTimeoutSweeper>,
): boolean {
  const { relayStats } = st.hostState
  if (relayStats.clientConnections >= maxClientConnections) {
    relayStats.clientConnectionsRefused++
    st.awaitingHead = false
    try {
      sock.write(buildTooManyConnectionsResponse(maxClientConnections))
    } catch {
      // ignore
    }
    st.closed = true
    try {
      sock.end()
    } catch {
      // ignore
    }
    sweeper.scheduleDestroy(sock, st)
    return false
  }
  relayStats.clientConnections++
  st.counted = true
  if (relayStats.clientConnections > relayStats.clientConnectionsPeak) {
    relayStats.clientConnectionsPeak = relayStats.clientConnections
  }
  sweeper.track({ sock, st })
  st.untrackHead = () => sweeper.untrack(st)
  st.scheduleDestroy = () => sweeper.scheduleDestroy(sock, st)
  return true
}

/**
 * Start the relay. Returns the ephemeral port it bound and a stop function.
 * Uses Bun.listen when available, otherwise Node's net.createServer — the CCR
 * container runs the CLI under Node, not Bun.
 */
export async function startUpstreamProxyRelay(opts: {
  wsUrl: string
  sessionId: string
  token: string
  maxClientConnections?: number
  requestHeadTimeoutMs?: number
  wsConnectTimeoutMs?: number
}): Promise<UpstreamProxyRelay> {
  const hostState = getUpstreamProxyRelayHostState()
  const authHeader =
    'Basic ' + Buffer.from(`${opts.sessionId}:${opts.token}`).toString('base64')
  const wsAuthHeader = `Bearer ${opts.token}`
  const maxClientConnections =
    opts.maxClientConnections ?? DEFAULT_MAX_CLIENT_CONNECTIONS
  const requestHeadTimeoutMs =
    opts.requestHeadTimeoutMs ?? DEFAULT_REQUEST_HEAD_TIMEOUT_MS
  const wsConnectTimeoutMs =
    opts.wsConnectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS
  hostState.relayStats.maxClientConnections = maxClientConnections
  hostState.relayStats.requestHeadTimeoutMs = requestHeadTimeoutMs

  const relay =
    typeof Bun !== 'undefined'
      ? startBunRelay(
          opts.wsUrl,
          authHeader,
          wsAuthHeader,
          maxClientConnections,
          requestHeadTimeoutMs,
          wsConnectTimeoutMs,
        )
      : await startNodeRelay(
          opts.wsUrl,
          authHeader,
          wsAuthHeader,
          maxClientConnections,
          requestHeadTimeoutMs,
          wsConnectTimeoutMs,
        )

  logForDebugging(`[upstreamproxy] relay listening on 127.0.0.1:${relay.port}`)
  return relay
}

function startBunRelay(
  wsUrl: string,
  authHeader: string,
  wsAuthHeader: string,
  maxClientConnections = DEFAULT_MAX_CLIENT_CONNECTIONS,
  requestHeadTimeoutMs = DEFAULT_REQUEST_HEAD_TIMEOUT_MS,
  wsConnectTimeoutMs = DEFAULT_WS_CONNECT_TIMEOUT_MS,
): UpstreamProxyRelay {
  type BunState = ConnState & { writeBuf: Uint8Array[]; writeBufBytes: number }
  const hostState = getUpstreamProxyRelayHostState()
  const sweeper = createHeadTimeoutSweeper(requestHeadTimeoutMs, hostState)
  const activeStates = new Set<BunState>()
  hostState.relayStats.maxClientConnections = maxClientConnections
  hostState.relayStats.requestHeadTimeoutMs = requestHeadTimeoutMs

  const makeAdapter = (
    sock: {
      write: (d: Uint8Array) => number
      end: () => void
      terminate?: () => void
    },
    st: BunState,
  ): ClientSocket => ({
    write: payload => {
      if (st.closed) return false
      const bytes =
        typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
      if (st.writeBuf.length > 0) {
        if (st.writeBufBytes + bytes.length > MAX_WRITE_BUF_BYTES) {
          abortWriteOverflow(sock, st)
          return false
        }
        st.writeBuf.push(bytes)
        st.writeBufBytes += bytes.length
        return false
      }
      const n = sock.write(bytes)
      if (n < bytes.length) {
        const rem = bytes.subarray(n)
        if (st.writeBufBytes + rem.length > MAX_WRITE_BUF_BYTES) {
          abortWriteOverflow(sock, st)
          return false
        }
        st.writeBuf.push(rem)
        st.writeBufBytes += rem.length
        return false
      }
      return true
    },
    end: () => sock.end(),
    destroy: () => {
      if (typeof sock.terminate === 'function') {
        sock.terminate()
      } else {
        sock.end()
      }
    },
  })

  const abortWriteOverflow = (
    sock: { end: () => void; terminate?: () => void },
    st: BunState,
  ): void => {
    recordRelayFailure(
      'client_write_buffer_overflow',
      st.connectTarget,
      undefined,
      st.hostState,
    )
    st.writeBuf = []
    st.writeBufBytes = 0
    cleanupConn(st)
    try {
      if (typeof sock.terminate === 'function') {
        sock.terminate()
      } else {
        sock.end()
      }
    } catch {
      // ignore
    }
  }

  // eslint-disable-next-line custom-rules/require-bun-typeof-guard -- caller dispatches on typeof Bun
  const server = Bun.listen<BunState>({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open(sock) {
        const st: BunState = {
          ...newConnState(hostState),
          writeBuf: [],
          writeBufBytes: 0,
        }
        sock.data = st
        activeStates.add(st)
        trackAcceptedConn(
          makeAdapter(sock, st),
          st,
          maxClientConnections,
          sweeper,
        )
      },
      data(sock, data) {
        const st = sock.data
        if (!st || st.closed) return
        handleData(
          makeAdapter(sock, st),
          st,
          data,
          wsUrl,
          authHeader,
          wsAuthHeader,
          undefined,
          wsConnectTimeoutMs,
        )
      },
      drain(sock) {
        const st = sock.data
        if (!st) return
        while (st.writeBuf.length > 0) {
          const chunk = st.writeBuf[0]!
          const n = sock.write(chunk)
          if (n < chunk.length) {
            st.writeBuf[0] = chunk.subarray(n)
            st.writeBufBytes = Math.max(0, st.writeBufBytes - n)
            return
          }
          st.writeBuf.shift()
          st.writeBufBytes = Math.max(0, st.writeBufBytes - chunk.length)
        }
      },
      close(sock) {
        const st = sock.data
        if (!st) return
        activeStates.delete(st)
        st.writeBuf = []
        st.writeBufBytes = 0
        sweeper.cancelDestroy(st)
        cleanupConn(st)
      },
      error(sock, err) {
        logForDebugging(`[upstreamproxy] client socket error: ${err.message}`)
        const st = sock.data
        if (!st) return
        activeStates.delete(st)
        st.writeBuf = []
        st.writeBufBytes = 0
        sweeper.cancelDestroy(st)
        cleanupConn(st)
      },
    },
  })

  return {
    port: server.port,
    stop: () => {
      for (const st of activeStates) {
        st.writeBuf = []
        st.writeBufBytes = 0
        cleanupConn(st)
      }
      activeStates.clear()
      sweeper.stop()
      server.stop(true)
    },
  }
}

// Exported so tests can exercise the Node path directly — the test runner is
// Bun, so the runtime dispatch in startUpstreamProxyRelay always picks Bun.
export async function startNodeRelay(
  wsUrl: string,
  authHeader: string,
  wsAuthHeader: string,
  maxClientConnections = DEFAULT_MAX_CLIENT_CONNECTIONS,
  requestHeadTimeoutMs = DEFAULT_REQUEST_HEAD_TIMEOUT_MS,
  wsConnectTimeoutMs = DEFAULT_WS_CONNECT_TIMEOUT_MS,
): Promise<UpstreamProxyRelay> {
  const hostState = getUpstreamProxyRelayHostState()
  const wsCtor: WSCtor = (await import('ws')).default
  const states = new WeakMap<NodeSocket, ConnState>()
  const activeSockets = new Set<NodeSocket>()
  const sweeper = createHeadTimeoutSweeper(requestHeadTimeoutMs, hostState)
  hostState.relayStats.maxClientConnections = maxClientConnections
  hostState.relayStats.requestHeadTimeoutMs = requestHeadTimeoutMs

  const server = createServer(sock => {
    const st = newConnState(hostState)
    states.set(sock, st)
    activeSockets.add(sock)
    const adapter: ClientSocket = {
      write: payload => {
        if (st.closed || sock.destroyed) return false
        const buf = typeof payload === 'string' ? payload : Buffer.from(payload)
        const nextLen =
          sock.writableLength +
          (typeof buf === 'string' ? Buffer.byteLength(buf) : buf.length)
        if (nextLen > MAX_WRITE_BUF_BYTES) {
          recordRelayFailure(
            'client_write_buffer_overflow',
            st.connectTarget,
            undefined,
            st.hostState,
          )
          cleanupConn(st)
          sock.destroy()
          return false
        }
        const ok = sock.write(buf)
        if (!ok) {
          st.ws?._socket?.pause?.()
        }
        return ok
      },
      end: () => sock.end(),
      destroy: () => sock.destroy(),
      pause: () => sock.pause(),
      resume: () => sock.resume(),
    }
    sock.on('drain', () => {
      st.ws?._socket?.resume?.()
    })
    sock.on('close', () => {
      activeSockets.delete(sock)
      const s = states.get(sock)
      if (s) sweeper.cancelDestroy(s)
      cleanupConn(s)
    })
    sock.on('error', err => {
      logForDebugging(`[upstreamproxy] client socket error: ${err.message}`)
      activeSockets.delete(sock)
      const s = states.get(sock)
      if (s) sweeper.cancelDestroy(s)
      cleanupConn(s)
    })
    if (!trackAcceptedConn(adapter, st, maxClientConnections, sweeper)) {
      return
    }
    sock.on('data', (data: Buffer) => {
      if (st.closed) return
      handleData(
        adapter,
        st,
        data,
        wsUrl,
        authHeader,
        wsAuthHeader,
        wsCtor,
        wsConnectTimeoutMs,
      )
    })
  })

  return new Promise((resolve, reject) => {
    const onStartupError = (err: Error) => {
      reject(err)
    }
    server.once('error', onStartupError)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onStartupError)
      server.on('error', err => {
        logForDebugging(`[upstreamproxy] relay server error: ${err.message}`)
      })
      const addr = server.address()
      if (addr === null || typeof addr === 'string') {
        reject(new Error('upstreamproxy: server has no TCP address'))
        return
      }
      resolve({
        port: addr.port,
        stop: () => {
          sweeper.stop()
          for (const sock of activeSockets) {
            const s = states.get(sock)
            cleanupConn(s)
            try {
              sock.destroy()
            } catch {
              // ignore
            }
          }
          activeSockets.clear()
          server.close()
        },
      })
    })
  })
}

function parseCanonicalIPv4Octets(
  addr: string,
): [number, number, number, number] | null {
  const parts = addr.split('.')
  if (parts.length !== 4) return null
  const out: number[] = []
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null
    const val = Number(part)
    if (!Number.isInteger(val) || val < 0 || val > 255) return null
    out.push(val)
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!]
}

function isBlockedIPv4Octets(
  a: number,
  b: number,
  _c: number,
  _d: number,
): boolean {
  // 0.0.0.0/8 (unspecified / "this host"), 127.0.0.0/8 (loopback),
  // 169.254.0.0/16 (link-local / cloud metadata 169.254.169.254).
  return a === 0 || a === 127 || (a === 169 && b === 254)
}

/**
 * Parse an IPv6 address literal (including compressed `::`, expanded leading
 * zeros, and trailing dotted-quad IPv4-mapped forms) into 8 16-bit hextets.
 * Returns `null` if syntactically invalid.
 */
function parseIPv6Hextets(addr: string): number[] | null {
  if (!addr || !addr.includes(':')) return null
  const lower = addr.toLowerCase()
  const halves = lower.split('::')
  if (halves.length > 2) return null

  const parseSide = (
    side: string,
    allowTrailingIPv4: boolean,
  ): number[] | null => {
    if (side === '') return []
    const tokens = side.split(':')
    const hextets: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!
      if (tok === '') return null
      if (tok.includes('.')) {
        if (!allowTrailingIPv4 || i !== tokens.length - 1) return null
        const v4 = parseCanonicalIPv4Octets(tok)
        if (!v4) return null
        hextets.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3])
        continue
      }
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
      hextets.push(Number.parseInt(tok, 16))
    }
    return hextets
  }

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!, true)
    if (!groups || groups.length !== 8) return null
    return groups
  }

  const left = parseSide(halves[0]!, false)
  const right = parseSide(halves[1]!, true)
  if (!left || !right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  return [...left, ...new Array<number>(missing).fill(0), ...right]
}

function isBlockedIPv6Hextets(h: readonly number[]): boolean {
  if (h.length !== 8) return true
  const h0 = h[0]!
  const h1 = h[1]!
  const h2 = h[2]!
  const h3 = h[3]!
  const h4 = h[4]!
  const h5 = h[5]!
  const h6 = h[6]!
  const h7 = h[7]!

  // :: (unspecified) and ::1 (loopback)
  if (
    h0 === 0 &&
    h1 === 0 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    h6 === 0 &&
    (h7 === 0 || h7 === 1)
  ) {
    return true
  }
  // fe80::/10 (link-local: fe80:: through febf:ffff:...)
  if ((h0 & 0xffc0) === 0xfe80) {
    return true
  }
  // AWS IMDSv2 IPv6 endpoint: fd00:ec2::254
  if (
    h0 === 0xfd00 &&
    h1 === 0x0ec2 &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0 &&
    h6 === 0 &&
    h7 === 0x0254
  ) {
    return true
  }
  // ::ffff:0:0/96 (IPv4-mapped IPv6), ::/96 (IPv4-compatible IPv6),
  // and 64:ff9b::/96 (NAT64 well-known prefix).
  const isV4Mapped =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff
  const isV4Compat =
    h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0
  const isNat64 =
    h0 === 0x0064 &&
    h1 === 0xff9b &&
    h2 === 0 &&
    h3 === 0 &&
    h4 === 0 &&
    h5 === 0
  if (isV4Mapped || isV4Compat || isNat64) {
    return isBlockedIPv4Octets(h6 >> 8, h6 & 0xff, h7 >> 8, h7 & 0xff)
  }
  return false
}

/**
 * Parse and validate an HTTP CONNECT authority (`host:port`).
 * Returns `{ host, port }` when syntactically valid, or `null` otherwise.
 */
export function parseConnectTarget(
  target: string,
): { host: string; port: number } | null {
  if (!target || /[\s\r\n\0]/.test(target)) return null
  let host: string
  let portStr: string
  if (target.startsWith('[')) {
    const close = target.indexOf(']:')
    if (close === -1) return null
    host = target.slice(1, close)
    portStr = target.slice(close + 2)
    if (!host || !/^[0-9a-fA-F:.]+$/.test(host) || !parseIPv6Hextets(host)) {
      return null
    }
  } else {
    const colon = target.lastIndexOf(':')
    if (colon <= 0 || target.indexOf(':') !== colon) return null
    host = target.slice(0, colon)
    portStr = target.slice(colon + 1)
    if (
      host.length > 253 ||
      !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host) ||
      host.includes('..')
    ) {
      return null
    }
  }
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return null
  const port = Number(portStr)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return { host, port }
}

const NUMERIC_IP_LABEL = /^(?:0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)$/

/**
 * Defense-in-depth client-side blocklist for loopback, link-local, unspecified,
 * non-canonical IPv4 literals, and cloud metadata hosts on CONNECT targets.
 */
export function isBlockedConnectHost(host: string): boolean {
  let normalized = host.trim()
  if (normalized.startsWith('[') && normalized.endsWith(']')) {
    normalized = normalized.slice(1, -1)
  }
  // Strip optional trailing FQDN dot(s)
  normalized = normalized.replace(/\.+$/, '').toLowerCase()
  if (!normalized) return true

  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized === 'metadata.google.internal' ||
    normalized === 'metadata.goog'
  ) {
    return true
  }

  // IPv6 literal (with optional zone suffix stripped)
  if (normalized.includes(':')) {
    const zoneIdx = normalized.indexOf('%')
    const addr = zoneIdx === -1 ? normalized : normalized.slice(0, zoneIdx)
    const hextets = parseIPv6Hextets(addr)
    if (!hextets) return true
    return isBlockedIPv6Hextets(hextets)
  }

  // Reject decimal/hex/octal/short-form non-canonical IPv4 literals
  // (e.g. 2130706433, 0x7f000001, 0177.0.0.1, 127.1, 0).
  const labels = normalized.split('.')
  if (labels.every(label => NUMERIC_IP_LABEL.test(label))) {
    const canonicalV4 = parseCanonicalIPv4Octets(normalized)
    if (!canonicalV4) return true
    return isBlockedIPv4Octets(...canonicalV4)
  }

  // Canonicalize via WHATWG URL parser as defense-in-depth against alternate
  // encodings that resolve to loopback/metadata/unspecified IPs.
  try {
    const parsedHost = new URL(`http://${normalized}/`).hostname.toLowerCase()
    if (
      parsedHost === 'localhost' ||
      parsedHost.endsWith('.localhost') ||
      parsedHost === 'metadata.google.internal' ||
      parsedHost === 'metadata.goog'
    ) {
      return true
    }
    if (parsedHost.startsWith('[') && parsedHost.endsWith(']')) {
      const hextets = parseIPv6Hextets(parsedHost.slice(1, -1))
      return !hextets || isBlockedIPv6Hextets(hextets)
    }
    const v4 = parseCanonicalIPv4Octets(parsedHost)
    if (v4) {
      return isBlockedIPv4Octets(...v4)
    }
  } catch {
    return true
  }

  return false
}

function closeClientResponse(
  sock: ClientSocket,
  st: ConnState,
  response: string,
): void {
  st.connectBuf = Buffer.alloc(0)
  st.awaitingHead = false
  st.untrackHead?.()
  try {
    sock.write(response)
  } catch {
    // ignore
  }
  try {
    sock.end()
  } catch {
    // ignore
  }
  const schedule = st.scheduleDestroy
  cleanupConn(st)
  schedule?.()
}

function enqueuePending(
  sock: ClientSocket,
  st: ConnState,
  chunk: Buffer,
): boolean {
  if (st.pendingBytes + chunk.length > MAX_PENDING_BYTES) {
    recordRelayFailure(
      'pending_buffer_overflow',
      st.connectTarget,
      undefined,
      st.hostState,
    )
    closeClientResponse(
      sock,
      st,
      'HTTP/1.1 413 Payload Too Large\r\nConnection: close\r\n\r\n',
    )
    return false
  }
  st.pending.push(Buffer.from(chunk))
  st.pendingBytes += chunk.length
  return true
}

/**
 * Shared per-connection data handler. Phase 1 accumulates the CONNECT request;
 * phase 2 forwards client bytes over the WS tunnel.
 */
function handleData(
  sock: ClientSocket,
  st: ConnState,
  data: Buffer,
  wsUrl: string,
  authHeader: string,
  wsAuthHeader: string,
  wsCtor: WSCtor | undefined,
  wsConnectTimeoutMs: number,
): void {
  // Phase 1: accumulate until we've seen the full CONNECT request
  // (terminated by CRLF CRLF). curl/gh send this in one packet, but
  // don't assume that.
  if (!st.ws) {
    const combined =
      st.connectBuf.length === 0 ? data : Buffer.concat([st.connectBuf, data])
    const searchLimit = Math.min(combined.length, MAX_CONNECT_HEAD_BYTES + 4)
    const headerEnd = combined.subarray(0, searchLimit).indexOf('\r\n\r\n')
    if (headerEnd === -1) {
      if (combined.length > MAX_CONNECT_HEAD_BYTES) {
        closeClientResponse(
          sock,
          st,
          'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n',
        )
        return
      }
      st.connectBuf = Buffer.from(combined)
      return
    }
    if (headerEnd > MAX_CONNECT_HEAD_BYTES) {
      closeClientResponse(
        sock,
        st,
        'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n',
      )
      return
    }
    st.connectBuf = combined
    const reqHead = st.connectBuf.subarray(0, headerEnd).toString('utf8')
    st.awaitingHead = false
    st.untrackHead?.()
    const headLines = reqHead.split('\r\n')
    if (headLines.some(line => line.includes('\r') || line.includes('\n'))) {
      closeClientResponse(
        sock,
        st,
        'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n',
      )
      return
    }
    const firstLine = headLines[0] ?? ''
    // densable 2.1.251 #48: GET /__agentproxy/status → recentRelayFailures.
    if (
      /^GET[ \t]+\/__agentproxy\/status(\?[^\s\r\n]*)?[ \t]+HTTP\/1\.[01]$/i.test(
        firstLine,
      )
    ) {
      const body = buildAgentProxyStatusBody(undefined, st.hostState)
      closeClientResponse(
        sock,
        st,
        'HTTP/1.1 200 OK\r\n' +
          'Content-Type: application/json; charset=utf-8\r\n' +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          'Connection: close\r\n\r\n' +
          body,
      )
      return
    }
    const m = firstLine.match(
      /^CONNECT[ \t]+([^\s\r\n]+)[ \t]+(HTTP\/1\.[01])$/i,
    )
    if (!m) {
      closeClientResponse(
        sock,
        st,
        'HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n',
      )
      return
    }
    const target = m[1]!
    const parsedTarget = parseConnectTarget(target)
    if (!parsedTarget) {
      closeClientResponse(
        sock,
        st,
        'HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n',
      )
      return
    }
    if (isBlockedConnectHost(parsedTarget.host)) {
      recordRelayFailure(
        'connect_target_blocked',
        target,
        'connect_rejected',
        st.hostState,
      )
      closeClientResponse(
        sock,
        st,
        'HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n',
      )
      return
    }
    const sanitizedConnectLine = `CONNECT ${target} ${m[2]!.toUpperCase()}`
    st.connectTarget = target
    // Stash any bytes that arrived after the CONNECT header so
    // openTunnel can flush them once the WS is open.
    const trailing = st.connectBuf.subarray(headerEnd + 4)
    st.connectBuf = Buffer.alloc(0)
    if (trailing.length > 0 && !enqueuePending(sock, st, trailing)) {
      return
    }
    openTunnel(
      sock,
      st,
      sanitizedConnectLine,
      wsUrl,
      authHeader,
      wsAuthHeader,
      wsCtor,
      wsConnectTimeoutMs,
    )
    return
  }
  // Phase 2: WS exists. If it isn't OPEN yet, buffer; ws.onopen will
  // flush. Once open, pump client bytes to WS in chunks.
  if (!st.wsOpen) {
    enqueuePending(sock, st, data)
    return
  }
  forwardToWs(sock, st, st.ws, data)
}

function clearWsConnectTimer(st: ConnState): void {
  if (st.wsConnectTimer) {
    clearTimeout(st.wsConnectTimer)
    st.wsConnectTimer = undefined
  }
}

function openTunnel(
  sock: ClientSocket,
  st: ConnState,
  connectLine: string,
  wsUrl: string,
  authHeader: string,
  wsAuthHeader: string,
  wsCtor: WSCtor | undefined,
  wsConnectTimeoutMs: number,
): void {
  // core/websocket/stream.go picks JSON vs binary-proto from the upgrade
  // request's Content-Type header (defaults to JSON). Without application/proto
  // the server protojson.Unmarshals our hand-encoded binary chunks and fails
  // silently with EOF.
  const headers = {
    'Content-Type': 'application/proto',
    Authorization: wsAuthHeader,
  }
  let ws: WebSocketLike
  if (wsCtor) {
    ws = new wsCtor(wsUrl, {
      headers,
      agent: getWebSocketProxyAgent(wsUrl),
      ...getWebSocketTLSOptions(),
    }) as unknown as WebSocketLike
  } else {
    ws = new globalThis.WebSocket(wsUrl, {
      // @ts-expect-error — Bun extension; not in lib.dom WebSocket types
      headers,
      proxy: getWebSocketProxyUrl(wsUrl),
      tls: getWebSocketTLSOptions() || undefined,
    })
  }
  ws.binaryType = 'arraybuffer'
  st.ws = ws

  if (wsConnectTimeoutMs > 0) {
    const ct = setTimeout(() => {
      st.wsConnectTimer = undefined
      if (st.closed || st.wsOpen) return
      recordRelayFailure(
        'ws_connect_timeout',
        st.connectTarget,
        'connect_unreachable',
        st.hostState,
      )
      closeClientResponse(
        sock,
        st,
        'HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n',
      )
    }, wsConnectTimeoutMs)
    if (typeof ct === 'object' && 'unref' in ct) {
      ct.unref()
    }
    st.wsConnectTimer = ct
  }

  ws.onopen = () => {
    clearWsConnectTimer(st)
    if (st.closed) {
      try {
        ws.close()
      } catch {
        // already closing
      }
      return
    }
    // First chunk carries the CONNECT line plus Proxy-Authorization so the
    // server can auth the tunnel and know the target host:port. Server
    // responds with its own "HTTP/1.1 200" over the tunnel; we just pipe it.
    const head =
      `${connectLine}\r\n` + `Proxy-Authorization: ${authHeader}\r\n` + `\r\n`
    try {
      ws.send(
        encodeChunk(
          new Uint8Array(Buffer.from(head, 'utf8')),
        ) as unknown as Parameters<WebSocketLike['send']>[0],
      )
    } catch (err) {
      logForDebugging(
        `[upstreamproxy] ws.send(head) failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      cleanupConn(st)
      try {
        sock.destroy?.()
      } catch {
        // ignore
      }
      return
    }
    // Flush anything that arrived while the WS handshake was in flight —
    // trailing bytes from the CONNECT packet and any data() callbacks that
    // fired before onopen.
    st.wsOpen = true
    const pending = st.pending
    st.pending = []
    st.pendingBytes = 0
    for (const buf of pending) {
      if (!forwardToWs(sock, st, ws, buf)) return
    }
    // Not all WS implementations expose ping(); empty chunk works as an
    // application-level keepalive the server can ignore.
    st.pinger = setInterval(sendKeepalive, PING_INTERVAL_MS, ws, st, sock)
    if (typeof st.pinger === 'object' && 'unref' in st.pinger) {
      st.pinger.unref()
    }
  }

  ws.onmessage = ev => {
    if (st.closed) return
    const raw =
      ev.data instanceof ArrayBuffer
        ? new Uint8Array(ev.data)
        : new Uint8Array(Buffer.from(ev.data))
    const payload = decodeChunk(raw)
    if (payload && payload.length > 0) {
      if (!st.established) {
        // Official 2.1.325 #1892: inspect the first chunk's HTTP status line to
        // distinguish HTTP 502 (connect_unreachable) from other 4xx/5xx refusals
        // (connect_rejected).
        const statusPrefix = Buffer.from(payload.subarray(0, 16)).toString(
          'utf8',
        )
        const classified = classifyProxyConnectError(statusPrefix)
        if (classified) {
          st.connectRejected = true
          recordRelayFailure(
            classified.detail,
            st.connectTarget,
            classified.kind,
            st.hostState,
          )
          logForDebugging(
            `[upstreamproxy] ${classified.kind}: ${classified.detail} (${st.connectTarget ?? 'unknown'})`,
          )
        }
        st.established = true
      }
      try {
        sock.write(payload)
      } catch (err) {
        logForDebugging(
          `[upstreamproxy] client sock.write failed: ${err instanceof Error ? err.message : String(err)}`,
        )
        cleanupConn(st)
        try {
          sock.destroy?.()
        } catch {
          // ignore
        }
      }
    }
  }

  ws.onerror = ev => {
    clearWsConnectTimer(st)
    const msg = 'message' in ev ? String(ev.message) : 'websocket error'
    logForDebugging(`[upstreamproxy] ws error: ${msg}`)
    // densable #48: mid-tunnel drop → bare reset at tool; status names host/reason.
    if (st.established && !st.connectRejected) {
      recordRelayFailure(msg, st.connectTarget, undefined, st.hostState)
    }
    if (st.closed) return
    if (!st.established) {
      try {
        sock.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      } catch {
        // ignore
      }
    }
    st.closed = true
    try {
      sock.end()
    } catch {
      // ignore
    }
    const schedule = st.scheduleDestroy
    cleanupConn(st)
    schedule?.()
  }

  ws.onclose = () => {
    clearWsConnectTimer(st)
    if (st.closed) return
    st.closed = true
    if (st.established && !st.connectRejected) {
      recordRelayFailure(
        'connection reset',
        st.connectTarget,
        undefined,
        st.hostState,
      )
    }
    try {
      sock.end()
    } catch {
      // ignore
    }
    const schedule = st.scheduleDestroy
    cleanupConn(st)
    schedule?.()
  }
}

function sendKeepalive(
  ws: WebSocketLike,
  st: ConnState,
  sock: ClientSocket,
): void {
  if (st.closed || ws.readyState !== (ws.OPEN ?? WS_OPEN)) return
  try {
    ws.send(
      encodeChunk(new Uint8Array(0)) as unknown as Parameters<
        WebSocketLike['send']
      >[0],
    )
  } catch (err) {
    logForDebugging(
      `[upstreamproxy] ws keepalive send failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    cleanupConn(st)
    try {
      sock.destroy?.()
    } catch {
      // ignore
    }
  }
}

function forwardToWs(
  sock: ClientSocket,
  st: ConnState,
  ws: WebSocketLike,
  data: Buffer,
): boolean {
  if (st.closed || ws.readyState !== (ws.OPEN ?? WS_OPEN)) return false
  if (
    typeof ws.bufferedAmount === 'number' &&
    ws.bufferedAmount + data.length > MAX_WS_BUFFERED_BYTES
  ) {
    recordRelayFailure(
      'ws_upload_buffer_overflow',
      st.connectTarget,
      undefined,
      st.hostState,
    )
    cleanupConn(st)
    try {
      sock.destroy?.()
    } catch {
      // ignore
    }
    return false
  }
  for (let off = 0; off < data.length; off += MAX_CHUNK_BYTES) {
    if (
      typeof ws.bufferedAmount === 'number' &&
      ws.bufferedAmount > MAX_WS_BUFFERED_BYTES
    ) {
      recordRelayFailure(
        'ws_upload_buffer_overflow',
        st.connectTarget,
        undefined,
        st.hostState,
      )
      cleanupConn(st)
      try {
        sock.destroy?.()
      } catch {
        // ignore
      }
      return false
    }
    const slice = new Uint8Array(data.subarray(off, off + MAX_CHUNK_BYTES))
    try {
      ws.send(
        encodeChunk(slice) as unknown as Parameters<WebSocketLike['send']>[0],
      )
    } catch (err) {
      logForDebugging(
        `[upstreamproxy] ws.send failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      cleanupConn(st)
      try {
        sock.destroy?.()
      } catch {
        // ignore
      }
      return false
    }
  }
  // Apply soft backpressure on readable client sockets when WS send buffer is > 50% full.
  if (
    typeof ws.bufferedAmount === 'number' &&
    ws.bufferedAmount > MAX_WS_BUFFERED_BYTES / 2 &&
    sock.pause &&
    sock.resume &&
    !st.uploadBackpressureTimer
  ) {
    try {
      sock.pause()
    } catch {
      // ignore
    }
    const timer = setInterval(() => {
      if (st.closed || !st.ws) {
        clearInterval(timer)
        st.uploadBackpressureTimer = undefined
        return
      }
      const buffered = st.ws.bufferedAmount ?? 0
      if (buffered <= MAX_WS_BUFFERED_BYTES / 4) {
        clearInterval(timer)
        st.uploadBackpressureTimer = undefined
        try {
          sock.resume?.()
        } catch {
          // ignore
        }
      }
    }, 25)
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref()
    }
    st.uploadBackpressureTimer = timer
  }
  return true
}

function cleanupConn(st: ConnState | undefined): void {
  if (!st) return
  if (st.pinger) {
    clearInterval(st.pinger)
    st.pinger = undefined
  }
  if (st.uploadBackpressureTimer) {
    clearInterval(st.uploadBackpressureTimer)
    st.uploadBackpressureTimer = undefined
  }
  clearWsConnectTimer(st)
  st.pending = []
  st.pendingBytes = 0
  st.awaitingHead = false
  st.untrackHead?.()
  st.cancelDestroy?.()
  if (st.counted) {
    st.counted = false
    st.hostState.relayStats.clientConnections = Math.max(
      0,
      st.hostState.relayStats.clientConnections - 1,
    )
  }
  // Client hangup hits sock close → here → ws.close() → onclose. Latch
  // closed first so onclose does not record a successful hangup as
  // #48 "connection reset". Server/WS abort still records in onerror/onclose
  // before calling cleanupConn.
  st.closed = true
  if (st.ws && st.ws.readyState <= (st.ws.OPEN ?? WS_OPEN)) {
    try {
      st.ws.close()
    } catch {
      // already closing
    }
  }
  st.ws = undefined
}

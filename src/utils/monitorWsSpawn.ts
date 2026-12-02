/**
 * densable `vIt` — Monitor({ws}) via `ws` (proxy / tls / maxPayload / cf-mitigated).
 */
import { createHash, randomBytes } from 'crypto'
import type { LookupAddress } from 'dns'
import { lookup as dnsLookup } from 'dns/promises'
import { EventEmitter } from 'events'
import type { Agent, IncomingMessage } from 'http'
import { isIP, type LookupFunction } from 'net'
import {
  connect as tlsConnect,
  type ConnectionOptions,
  type TLSSocket,
} from 'tls'
import WebSocket from 'ws'
import { monitorSocketRegistry, oF } from '../services/artifactAutoReact/oF.js'
import {
  createTaskStateBase,
  generateTaskId,
  type SetAppState,
} from '../Task.js'
import type { MonitorWsFrameLive } from '../tasks/MonitorWsTask/MonitorWsTask.js'
import type { AgentId } from '../types/ids.js'
import { registerCleanup } from './cleanupRegistry.js'
import { logForDebugging } from './debug.js'
import { isEnvTruthy } from './envUtils.js'
import { getErrnoCode } from './errors.js'
import { isBlockedAddress } from './hooks/ssrfGuard.js'
import {
  MONITOR_STREAM_DEBOUNCE_MS,
  createMonitorStreamPump,
  monitorExpiredEvent,
  notifyMonitorStreamEvent,
} from './monitorStreamNotify.js'
import { getWebSocketTLSOptions } from './mtls.js'
import { getWebSocketProxyAgent, getWebSocketProxyUrl } from './proxy.js'
import { leftoverPolicyLimitsDp } from './policyLimitsCore.js'
import { shouldAllowManagedSandboxDomainsOnly } from './sandbox/sandbox-adapter.js'
import { getBootstrapSession, runWithSession } from './sessionHost.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from './settings/settings.js'
import {
  addKeepaliveReason,
  monitorKeepaliveReason,
  removeKeepaliveReason,
} from './task/framework.js'
import type { TaskRegistry } from './taskRegistry.js'

const MAX_PAYLOAD = 1_048_576
const HANDSHAKE_MS = 30_000

export class MonitorWsPreconditionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MonitorWsPreconditionError'
  }
}

export type MonitorWsPreconditionFailure = {
  kind: 'compliance' | 'ssrf' | 'sandbox-policy'
  host: string
  detail: string
}

function parseSandboxDomainPattern(pattern: string): {
  hostPattern: string
  port?: number
} {
  const trimmed = pattern.trim().toLowerCase()
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed)
  if (bracketed) {
    return {
      hostPattern: bracketed[1]!,
      ...(bracketed[2] !== undefined ? { port: Number(bracketed[2]) } : {}),
    }
  }
  const colonIdx = trimmed.lastIndexOf(':')
  if (colonIdx > 0 && !trimmed.slice(0, colonIdx).includes(':')) {
    const portStr = trimmed.slice(colonIdx + 1)
    if (/^\d+$/.test(portStr)) {
      return { hostPattern: trimmed.slice(0, colonIdx), port: Number(portStr) }
    }
  }
  return { hostPattern: trimmed }
}

function matchesSandboxHostPattern(hostPattern: string, host: string): boolean {
  const target = host.toLowerCase()
  if (hostPattern === '*') return true
  if (hostPattern.startsWith('*.')) {
    const suffix = hostPattern.slice(1)
    return target.endsWith(suffix) && target.length > suffix.length
  }
  return target === hostPattern
}

function collectSandboxDomains(
  sources: Array<ReturnType<typeof getSettingsForSource>>,
  kind: 'allow' | 'deny',
): string[] {
  const key = kind === 'allow' ? 'allowedDomains' : 'deniedDomains'
  const out: string[] = []
  for (const s of sources) {
    if (!s) continue
    for (const d of s.sandbox?.network?.[key] ?? []) {
      out.push(d)
    }
    for (const rule of s.permissions?.[kind] ?? []) {
      const m = /^WebFetch\(domain:([^)]+)\)$/.exec(rule)
      if (m?.[1]) out.push(m[1])
    }
  }
  return out
}

/** Official 2.1.331 `Edt` — sandbox.network.deniedDomains + allowManagedDomainsOnly check. */
export function checkMonitorSandboxNetworkHost(
  host: string,
  port: number,
): { allowed: true } | { allowed: false; reason: string } {
  const policy = getSettingsForSource('policySettings')
  const merged = getSettings_DEPRECATED()
  const denied = collectSandboxDomains([merged, policy], 'deny')
  const matchesEntry = (entry: string): boolean => {
    const parsed = parseSandboxDomainPattern(entry)
    if (!matchesSandboxHostPattern(parsed.hostPattern, host)) return false
    return parsed.port === undefined || parsed.port === port
  }
  if (denied.some(matchesEntry)) {
    return {
      allowed: false,
      reason: `${host} is in sandbox.network.deniedDomains`,
    }
  }
  if (!shouldAllowManagedSandboxDomainsOnly()) {
    return { allowed: true }
  }
  const allowed = collectSandboxDomains([policy], 'allow')
  if (allowed.some(matchesEntry)) {
    return { allowed: true }
  }
  return {
    allowed: false,
    reason: `sandbox.network.allowManagedDomainsOnly is set and ${host} is not in the policy allowlist`,
  }
}

/**
 * Official 2.1.331 `vIn` (@326867700) — synchronous compliance (`allow_web_fetch`)
 * + literal-IP SSRF + sandbox network policy (`deniedDomains` / `allowManagedDomainsOnly`)
 * check shared by `MonitorTool.checkPermissions`, `MonitorTool.call`, and `spawnMonitorWebSocket`.
 */
export function monitorWebSocketPrecondition(
  url: string,
): MonitorWsPreconditionFailure | null {
  const policyDenied = leftoverPolicyLimitsDp(
    'allow_web_fetch',
    'Arbitrary-URL egress',
    'is',
  )
  if (policyDenied !== null) {
    return {
      kind: 'compliance',
      host: '',
      detail: policyDenied,
    }
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new MonitorWsPreconditionError(`could not resolve ${url}`)
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host) && isBlockedAddress(host)) {
    return {
      kind: 'ssrf',
      host,
      detail:
        'the address is in a private, link-local, or cloud-metadata range',
    }
  }
  const port =
    parsed.port !== ''
      ? Number(parsed.port)
      : parsed.protocol === 'wss:'
        ? 443
        : 80
  const sandboxCheck = checkMonitorSandboxNetworkHost(host, port)
  if (!sandboxCheck.allowed) {
    return {
      kind: 'sandbox-policy',
      host,
      detail: sandboxCheck.reason,
    }
  }
  return null
}

/** Official 2.1.331 `ce(r)` (@326868410) */
export function formatMonitorWebSocketPreconditionError(
  failure: MonitorWsPreconditionFailure,
): string {
  return failure.kind === 'compliance'
    ? `Monitor cannot open a WebSocket. ${failure.detail}`
    : `Monitor cannot open a WebSocket to ${failure.host}: ${failure.detail}.`
}

export type MonitorWsSpawnInput = {
  url: string
  protocols?: string[]
  description: string
  timeoutMs: number
  persistent: boolean
  toolUseId?: string
  agentId?: AgentId
  setAppState: SetAppState
  taskRegistry: TaskRegistry
  keepalive?: {
    intervalMs: number
    frame: string | string[] | (() => string[])
    deadlineMs?: number
    sendEveryMs: number
    openFrames?: string[]
  }
  handshakeDeadlineMs?: number
  quietLifecycle?: boolean
  /** densable vIt `e.ambient` — handshake 30s only when set. */
  ambient?: boolean
  headers?: Record<string, string>
  /** densable vIt `e.transform` — null drops the frame. */
  transform?: (text: string) => string | null
  /** densable vIt `e.onSender` — send hook after open. */
  onSender?: (send: (frame: string) => void) => void
  onSenderClosed?: () => void
  reuseTaskId?: string
  bounded?: boolean
  autoReactArmed?: boolean
  autoReactSlug?: string
  frameLive?: MonitorWsFrameLive
  onLifecycle?: (
    event: 'open' | 'close',
    extra: string | undefined,
    durationMs: number,
  ) => void
}

function frameBytes(data: WebSocket.RawData): number {
  if (Array.isArray(data)) return data.reduce((n, b) => n + b.length, 0)
  if (data instanceof ArrayBuffer) return data.byteLength
  return data.length
}

export type ResolveMonitorWsOptions = {
  proxy?: string | Agent
  tls?: ConnectionOptions
}

const BLOCKED_MONITOR_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'metadata.azure.com',
])

/**
 * Official 2.1.319 #1747 (`G3`): refuse delegating loopback, cloud-metadata,
 * or empty-label hostnames to an outbound proxy when local DNS fails.
 */
export function isBlockedMonitorHostname(host: string): boolean {
  const normalized = host
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.+$/, '')
  if (
    normalized === '' ||
    BLOCKED_MONITOR_HOSTNAMES.has(normalized) ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.metadata.google.internal') ||
    (normalized.startsWith('instance-data.') &&
      normalized.endsWith('.compute.internal'))
  ) {
    return true
  }
  const ipVer = isIP(normalized)
  if (ipVer === 4 || ipVer === 6) {
    return isBlockedAddress(normalized, { allowLoopback: false })
  }
  return false
}

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_UPGRADE_HEADER_BYTES = 65_536
const RESERVED_UPGRADE_HEADERS = new Set([
  'host',
  'upgrade',
  'connection',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-protocol',
  'sec-websocket-extensions',
])

export type MonitorWsSocketLike = EventEmitter & {
  readyState: number
  send: (data: string) => void
  terminate: () => void
  readonly _socket?: { remoteAddress?: string }
}

function encodeMaskedClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let headerLen = 2
  if (len >= 126 && len <= 0xffff) headerLen = 4
  else if (len > 0xffff) headerLen = 10
  const mask = randomBytes(4)
  const out = Buffer.allocUnsafe(headerLen + 4 + len)
  out[0] = 0x80 | (opcode & 0x0f)
  if (len < 126) {
    out[1] = 0x80 | len
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126
    out.writeUInt16BE(len, 2)
  } else {
    out[1] = 0x80 | 127
    out.writeBigUInt64BE(BigInt(len), 2)
  }
  mask.copy(out, headerLen)
  const bodyOffset = headerLen + 4
  for (let i = 0; i < len; i++) {
    out[bodyOffset + i] = payload[i]! ^ mask[i & 3]!
  }
  return out
}

/**
 * RFC 6455 WebSocket client over `node:tls.connect` pinned to a pre-validated IP.
 *
 * Bun's built-in `ws` shim (`BunWebSocket`) silently ignores `options.lookup`,
 * ignores `tls.serverName` / `checkServerIdentity` on IP URLs, and exposes no
 * `_socket`. Dialing `node:tls.connect({ host: pinned.address, servername })`
 * guarantees zero second DNS lookup (no DNS-rebinding TOCTOU) while preserving
 * full TLS SNI and OpenSSL certificate SAN/CN verification against the URL host.
 */
class PinnedTlsWebSocket extends EventEmitter implements MonitorWsSocketLike {
  readyState: number = WebSocket.CONNECTING
  protocol = ''
  readonly _socket: TLSSocket
  private readonly maxPayload: number
  private readonly expectedAccept: string
  private readonly requestedProtocols: string[]
  private upgraded = false
  private closed = false
  private sentCloseFrame = false
  private closeCode = 1006
  private closeReason: Buffer = Buffer.alloc(0)
  private rxBuf: Buffer = Buffer.alloc(0)
  private fragOpcode: number | null = null
  private fragChunks: Buffer[] = []
  private fragBytes = 0

  constructor(
    url: string,
    pinned: LookupAddress,
    protocols: string[] | undefined,
    opts: {
      headers?: Record<string, string>
      tls?: ConnectionOptions
      maxPayload?: number
    } = {},
  ) {
    super()
    const parsed = new URL(url)
    if (parsed.protocol !== 'wss:') {
      throw new MonitorWsPreconditionError(
        `PinnedTlsWebSocket requires wss: URL, got ${parsed.protocol}`,
      )
    }
    if (!isIP(pinned.address)) {
      throw new MonitorWsPreconditionError(
        `PinnedTlsWebSocket requires a pinned IP literal, got ${pinned.address}`,
      )
    }
    if (isBlockedAddress(pinned.address)) {
      throw new MonitorWsPreconditionError(
        `${parsed.hostname} resolves to ${pinned.address}, which is in a private, link-local, or cloud-metadata range`,
      )
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    const port = parsed.port !== '' ? Number(parsed.port) : 443
    const pathTarget = `${parsed.pathname || '/'}${parsed.search}`
    if (/[\r\n]/.test(pathTarget) || /[\r\n]/.test(parsed.host)) {
      throw new MonitorWsPreconditionError(
        `invalid control characters in WebSocket target ${url}`,
      )
    }
    this.maxPayload = opts.maxPayload ?? MAX_PAYLOAD
    this.requestedProtocols = protocols ? [...protocols] : []
    const wsKey = randomBytes(16).toString('base64')
    this.expectedAccept = createHash('sha1')
      .update(`${wsKey}${WS_MAGIC_GUID}`)
      .digest('base64')

    const headerLines: string[] = [
      `GET ${pathTarget} HTTP/1.1`,
      `Host: ${parsed.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${wsKey}`,
      'Sec-WebSocket-Version: 13',
    ]
    if (this.requestedProtocols.length > 0) {
      headerLines.push(
        `Sec-WebSocket-Protocol: ${this.requestedProtocols.join(', ')}`,
      )
    }
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      const lower = k.toLowerCase()
      if (RESERVED_UPGRADE_HEADERS.has(lower)) continue
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(k) || /[\r\n\0]/.test(v)) {
        continue
      }
      headerLines.push(`${k}: ${v}`)
    }
    const upgradeRequest = `${headerLines.join('\r\n')}\r\n\r\n`

    // Always bind SNI & cert verification to `host` while connecting directly
    // to the already-validated pinned IP literal (zero DNS queries inside tlsConnect).
    const tlsSock = tlsConnect({
      ...(opts.tls ?? {}),
      host: pinned.address,
      port,
      servername: host,
    })
    this._socket = tlsSock

    tlsSock.once('secureConnect', () => {
      if (this.closed || this.readyState !== WebSocket.CONNECTING) return
      const peerAddr = tlsSock.remoteAddress
      if (peerAddr && isBlockedAddress(peerAddr)) {
        this.failAndTerminate(
          new MonitorWsPreconditionError(
            `peer address ${peerAddr} is in a private, link-local, or cloud-metadata range`,
          ),
        )
        return
      }
      tlsSock.write(upgradeRequest)
    })

    tlsSock.on('data', (chunk: Buffer) => {
      if (this.closed) return
      this.rxBuf =
        this.rxBuf.length === 0 ? chunk : Buffer.concat([this.rxBuf, chunk])
      if (!this.upgraded) {
        this.tryConsumeUpgradeResponse()
      }
      if (this.upgraded && !this.closed && this.rxBuf.length > 0) {
        this.consumeFrames()
      }
    })

    tlsSock.on('error', (err: Error) => {
      if (this.closed) return
      this.emitErrorSafe(err)
      this.finishClose(1006, Buffer.alloc(0))
    })

    tlsSock.on('close', () => {
      this.finishClose(this.closeCode, this.closeReason)
    })
  }

  private emitErrorSafe(err: Error): void {
    if (this.listenerCount('error') > 0) {
      this.emit('error', err)
    }
  }

  private failAndTerminate(err: Error, closeCode?: number): void {
    if (this.closed) return
    if (closeCode !== undefined && this.upgraded && !this.sentCloseFrame) {
      this.sendCloseFrame(closeCode)
    }
    this.emitErrorSafe(err)
    this.terminate()
  }

  private sendCloseFrame(code?: number): void {
    if (this.sentCloseFrame || this._socket.destroyed) return
    this.sentCloseFrame = true
    const payload = code !== undefined ? Buffer.allocUnsafe(2) : Buffer.alloc(0)
    if (code !== undefined) payload.writeUInt16BE(code, 0)
    try {
      this._socket.write(encodeMaskedClientFrame(0x8, payload))
    } catch {
      // ignore write error on closing socket
    }
  }

  private finishClose(code: number, reason: Buffer): void {
    if (this.closed) return
    this.closed = true
    this.readyState = WebSocket.CLOSED
    this.rxBuf = Buffer.alloc(0)
    this.fragChunks = []
    this.fragOpcode = null
    this.fragBytes = 0
    if (!this._socket.destroyed) {
      this._socket.destroy()
    }
    this.emit('close', code, reason)
  }

  private tryConsumeUpgradeResponse(): void {
    const headerEnd = this.rxBuf.indexOf('\r\n\r\n')
    if (headerEnd === -1) {
      if (this.rxBuf.length > MAX_UPGRADE_HEADER_BYTES) {
        this.failAndTerminate(
          new Error('WebSocket upgrade response headers exceeded limit'),
        )
      }
      return
    }
    const headerText = this.rxBuf.subarray(0, headerEnd).toString('latin1')
    this.rxBuf = this.rxBuf.subarray(headerEnd + 4)
    const lines = headerText.split('\r\n')
    const statusLine = lines[0] ?? ''
    const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})(?:\s|$)/i.exec(statusLine)
    if (!statusMatch) {
      this.failAndTerminate(
        new Error(`Malformed HTTP upgrade status line: ${statusLine}`),
      )
      return
    }
    const statusCode = Number(statusMatch[1])
    const headers: Record<string, string> = {}
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]!
      const colon = line.indexOf(':')
      if (colon <= 0) continue
      const key = line.slice(0, colon).trim().toLowerCase()
      const val = line.slice(colon + 1).trim()
      headers[key] =
        headers[key] !== undefined ? `${headers[key]}, ${val}` : val
    }

    if (statusCode !== 101) {
      const fakeRes = {
        statusCode,
        headers,
        resume: () => {},
      } as unknown as IncomingMessage
      if (this.listenerCount('unexpected-response') > 0) {
        this.emit('unexpected-response', null, fakeRes)
      } else {
        this.emitErrorSafe(
          new Error(`Unexpected server response: ${statusCode}`),
        )
      }
      this.terminate()
      return
    }

    const upgrade = (headers.upgrade ?? '').toLowerCase()
    const connTokens = (headers.connection ?? '')
      .toLowerCase()
      .split(',')
      .map(s => s.trim())
    const accept = headers['sec-websocket-accept'] ?? ''
    if (
      upgrade !== 'websocket' ||
      !connTokens.includes('upgrade') ||
      accept !== this.expectedAccept
    ) {
      this.failAndTerminate(
        new Error('Invalid WebSocket 101 upgrade handshake headers'),
      )
      return
    }
    const serverProto = headers['sec-websocket-protocol']
    if (serverProto !== undefined) {
      if (
        this.requestedProtocols.length === 0 ||
        !this.requestedProtocols.includes(serverProto)
      ) {
        this.failAndTerminate(
          new Error(
            `Server sent unrequested WebSocket subprotocol: ${serverProto}`,
          ),
        )
        return
      }
      this.protocol = serverProto
    }

    this.upgraded = true
    this.readyState = WebSocket.OPEN
    this.emit('open')
  }

  private consumeFrames(): void {
    while (!this.closed && this.rxBuf.length >= 2) {
      const b0 = this.rxBuf[0]!
      const b1 = this.rxBuf[1]!
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      const len7 = b1 & 0x7f

      if (rsv !== 0 || masked) {
        this.failAndTerminate(
          new Error('Invalid WebSocket frame flags from server'),
          1002,
        )
        return
      }

      const isControl = opcode >= 0x8
      if (isControl) {
        if (
          !fin ||
          len7 > 125 ||
          (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0xa)
        ) {
          this.failAndTerminate(
            new Error('Invalid WebSocket control frame'),
            1002,
          )
          return
        }
      } else if (opcode !== 0x0 && opcode !== 0x1 && opcode !== 0x2) {
        this.failAndTerminate(
          new Error(`Unsupported WebSocket opcode: ${opcode}`),
          1002,
        )
        return
      }

      let headerLen = 2
      let payloadLen = len7
      if (len7 === 126) {
        if (this.rxBuf.length < 4) return
        headerLen = 4
        payloadLen = this.rxBuf.readUInt16BE(2)
      } else if (len7 === 127) {
        if (this.rxBuf.length < 10) return
        headerLen = 10
        const hi = this.rxBuf.readUInt32BE(2)
        const lo = this.rxBuf.readUInt32BE(6)
        if ((hi & 0x80000000) !== 0) {
          this.failAndTerminate(
            new Error('Invalid 64-bit WebSocket payload length'),
            1002,
          )
          return
        }
        payloadLen = hi * 0x100000000 + lo
        if (!Number.isSafeInteger(payloadLen)) {
          this.failAndTerminate(
            new RangeError('Max payload size exceeded'),
            1009,
          )
          return
        }
      }

      if (!isControl) {
        const totalSize = (opcode === 0x0 ? this.fragBytes : 0) + payloadLen
        if (totalSize > this.maxPayload) {
          this.failAndTerminate(
            new RangeError(
              `Max payload size exceeded (${totalSize} > ${this.maxPayload})`,
            ),
            1009,
          )
          return
        }
      }

      if (this.rxBuf.length < headerLen + payloadLen) return

      const payload = Buffer.from(
        this.rxBuf.subarray(headerLen, headerLen + payloadLen),
      )
      this.rxBuf = this.rxBuf.subarray(headerLen + payloadLen)

      if (opcode === 0x8) {
        let code = 1005
        let reason: Buffer = Buffer.alloc(0)
        if (payload.length === 1) {
          code = 1002
        } else if (payload.length >= 2) {
          code = payload.readUInt16BE(0)
          reason = payload.subarray(2)
        }
        this.closeCode = code
        this.closeReason = reason
        if (!this.sentCloseFrame) {
          this.sendCloseFrame(code === 1005 ? undefined : code)
        }
        this.readyState = WebSocket.CLOSING
        this._socket.end()
        this.finishClose(code, reason)
        return
      }
      if (opcode === 0x9) {
        this.emit('ping', payload)
        if (this.readyState === WebSocket.OPEN && !this._socket.destroyed) {
          try {
            this._socket.write(encodeMaskedClientFrame(0xa, payload))
          } catch {
            // ignore write error
          }
        }
        continue
      }
      if (opcode === 0xa) {
        this.emit('pong', payload)
        continue
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragOpcode !== null) {
          this.failAndTerminate(
            new Error(
              'Received new data frame before fragmented message ended',
            ),
            1002,
          )
          return
        }
        if (fin) {
          this.emit('message', payload, opcode === 0x2)
        } else {
          this.fragOpcode = opcode
          this.fragChunks = [payload]
          this.fragBytes = payload.length
        }
        continue
      }

      // Continuation frame (0x0)
      if (this.fragOpcode === null) {
        this.failAndTerminate(
          new Error('Unexpected WebSocket continuation frame'),
          1002,
        )
        return
      }
      this.fragChunks.push(payload)
      this.fragBytes += payload.length
      if (fin) {
        const full = Buffer.concat(this.fragChunks, this.fragBytes)
        const isBinary = this.fragOpcode === 0x2
        this.fragOpcode = null
        this.fragChunks = []
        this.fragBytes = 0
        this.emit('message', full, isBinary)
      }
    }
  }

  send(data: string): void {
    if (this.readyState !== WebSocket.OPEN || this._socket.destroyed) {
      throw new Error('WebSocket is not open')
    }
    this._socket.write(encodeMaskedClientFrame(0x1, Buffer.from(data, 'utf8')))
  }

  terminate(): void {
    if (!this._socket.destroyed) {
      this._socket.destroy()
    }
    this.finishClose(this.closeCode, this.closeReason)
  }
}

export function createPinnedTlsWebSocket(
  url: string,
  pinned: LookupAddress,
  protocols?: string[],
  opts?: {
    headers?: Record<string, string>
    tls?: ConnectionOptions
    maxPayload?: number
  },
): MonitorWsSocketLike {
  return new PinnedTlsWebSocket(url, pinned, protocols, opts)
}

/**
 * densable `ue(e, n)` + 2.1.319 #1747 (`he`) — SSRF check + Host-header IP pin
 * for direct unproxied `ws:`. Always tries local DNS lookup first; only
 * delegates DNS resolution to the proxy when `opts.proxy` is set,
 * `CLAUDE_CODE_PROXY_RESOLVES_HOSTS` is truthy, local lookup fails with
 * `EAI_AGAIN` or `ENOTFOUND`, and the hostname is not loopback/metadata/empty-label.
 */
function createPinnedMonitorLookup(
  expectedHost: string,
  pinned: LookupAddress,
): LookupFunction {
  const normalizedExpected = expectedHost.trim().toLowerCase()
  return (hostname, options, callback) => {
    const cb =
      typeof options === 'function'
        ? (options as unknown as (
            err: NodeJS.ErrnoException | null,
            address: string | LookupAddress[],
            family?: number,
          ) => void)
        : (callback as unknown as (
            err: NodeJS.ErrnoException | null,
            address: string | LookupAddress[],
            family?: number,
          ) => void)
    const opts = typeof options === 'object' && options !== null ? options : {}
    const reqHost = hostname
      .trim()
      .replace(/^\[|\]$/g, '')
      .toLowerCase()
    if (reqHost !== normalizedExpected) {
      cb(
        new MonitorWsPreconditionError(
          `pinned lookup refused unexpected hostname ${hostname} (expected ${expectedHost})`,
        ) as NodeJS.ErrnoException,
        '',
      )
      return
    }
    if (isBlockedAddress(pinned.address)) {
      cb(
        new MonitorWsPreconditionError(
          `${expectedHost} resolves to ${pinned.address}, which is in a private, link-local, or cloud-metadata range`,
        ) as NodeJS.ErrnoException,
        '',
      )
      return
    }
    if (opts.all) {
      cb(null, [{ address: pinned.address, family: pinned.family }])
    } else {
      cb(null, pinned.address, pinned.family)
    }
  }
}

export async function resolveMonitorWsUrl(
  url: string,
  opts: ResolveMonitorWsOptions = {},
  lookup: typeof dnsLookup = dnsLookup,
): Promise<{
  url: string
  headers?: Record<string, string>
  tls?: ConnectionOptions
  lookup?: LookupFunction
  pinnedAddress?: LookupAddress
}> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new MonitorWsPreconditionError(`could not resolve ${url}`)
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) {
    if (isBlockedAddress(host)) {
      throw new MonitorWsPreconditionError(
        `${host} is in a private, link-local, or cloud-metadata range`,
      )
    }
    return { url, ...(opts.tls !== undefined ? { tls: opts.tls } : {}) }
  }
  let records: Array<{ address: string; family: number }>
  try {
    records = await lookup(host, { all: true })
  } catch (err) {
    const code = getErrnoCode(err)
    if (
      opts.proxy &&
      isEnvTruthy(process.env.CLAUDE_CODE_PROXY_RESOLVES_HOSTS) &&
      (code === 'EAI_AGAIN' || code === 'ENOTFOUND')
    ) {
      if (
        isBlockedMonitorHostname(host) ||
        host.replace(/\.$/, '').split('.').includes('')
      ) {
        throw new MonitorWsPreconditionError(
          `${host} did not resolve here and is not left to the proxy: the name means loopback or cloud metadata, or has an empty label`,
        )
      }
      return { url, ...(opts.tls !== undefined ? { tls: opts.tls } : {}) }
    }
    throw new MonitorWsPreconditionError(
      `could not resolve ${host}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (records.length === 0) {
    throw new MonitorWsPreconditionError(`could not resolve ${host}`)
  }
  for (const rec of records) {
    if (isBlockedAddress(rec.address)) {
      throw new MonitorWsPreconditionError(
        `${host} resolves to ${rec.address}, which is in a private, link-local, or cloud-metadata range`,
      )
    }
  }
  if (opts.proxy) {
    return { url, ...(opts.tls !== undefined ? { tls: opts.tls } : {}) }
  }
  const v4 = records.find(r => r.family === 4) ?? records[0]!
  if (parsed.protocol === 'wss:') {
    // Keep original URL so TLS SNI and certificate hostname verification use
    // the real hostname, while pinning DNS resolution via `pinnedAddress` (used
    // by `PinnedTlsWebSocket` on Bun where `BunWebSocket` ignores `lookup`) and
    // custom `lookup` (used by Node `ws`) to prevent DNS-rebinding TOCTOU.
    return {
      url,
      lookup: createPinnedMonitorLookup(host, v4),
      pinnedAddress: { address: v4.address, family: v4.family },
      ...(opts.tls !== undefined ? { tls: opts.tls } : {}),
    }
  }
  const originalHost = parsed.host
  parsed.hostname = v4.family === 6 ? `[${v4.address}]` : v4.address
  return {
    url: parsed.toString(),
    headers: { Host: originalHost },
    ...(opts.tls !== undefined ? { tls: opts.tls } : {}),
  }
}

function stripHostHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'host') continue
    out[k] = v
  }
  return out
}

function upgradeRejectCode(status: number, cfMitigated: boolean): string {
  const s =
    Number.isInteger(status) && status >= 100 && status <= 599 ? status : 0
  return `${cfMitigated ? 'cf_mitigated' : 'upgrade_rejected'}_${s}`
}

export async function spawnMonitorWebSocket(
  input: MonitorWsSpawnInput,
): Promise<{ taskId: string }> {
  if (
    input.protocols?.some(
      protocol => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(protocol),
    ) ||
    new Set(input.protocols).size !== (input.protocols?.length ?? 0)
  ) {
    throw new Error('WebSocket protocols must be unique, non-empty HTTP tokens')
  }
  // Official 2.1.331 `Ke` / `vIn` (@326868480): re-run compliance (`allow_web_fetch`),
  // literal-IP SSRF, and sandbox network policy (`deniedDomains`, `allowManagedDomainsOnly`)
  // immediately before opening the WebSocket so policy changes or direct spawns cannot bypass.
  if (input.ambient !== true) {
    const precondition = monitorWebSocketPrecondition(input.url)
    if (precondition !== null) {
      throw new MonitorWsPreconditionError(
        formatMonitorWebSocketPreconditionError(precondition),
      )
    }
  }
  // Capture the active SessionHost ALS context so all socket listeners, timers,
  // and shutdown cleanup callbacks access this host's monitorSocketRegistry,
  // message queue, and task keepalives instead of falling back to default host.
  const capturedSession = getBootstrapSession()
  const inSession = <T>(fn: () => T): T => runWithSession(capturedSession, fn)

  const registry = input.taskRegistry
  const taskId = input.reuseTaskId ?? generateTaskId('monitor_ws')
  const startedAt = Date.now()
  const taskRef: { id?: string } = { id: taskId }
  let socket: MonitorWsSocketLike | undefined
  let closeHandle: (() => void) | undefined
  const pump = createMonitorStreamPump({
    description: input.description,
    agentId: input.agentId,
    taskRef,
    schedule: flush => {
      const timer = setTimeout(
        () => inSession(flush),
        MONITOR_STREAM_DEBOUNCE_MS,
      )
      timer.unref?.()
      return () => clearTimeout(timer)
    },
    isStopped: () =>
      inSession(() => {
        const task = registry.get(taskId)
        return task === undefined || task.status === 'killed'
      }),
    killTask: () =>
      inSession(() => {
        if (
          closeHandle === undefined ||
          monitorSocketRegistry.get(taskId)?.close !== closeHandle
        ) {
          return false
        }
        oF(taskId, registry as unknown as Parameters<typeof oF>[1], {
          quiet: true,
        })
        return true
      }),
  })

  const proxyUrl =
    typeof Bun !== 'undefined' ? getWebSocketProxyUrl(input.url) : undefined
  const agent =
    typeof Bun === 'undefined' ? getWebSocketProxyAgent(input.url) : undefined
  const tls = getWebSocketTLSOptions()
  const resolved = await resolveMonitorWsUrl(input.url, {
    proxy: proxyUrl ?? agent,
    tls,
  })
  const extraHeaders = stripHostHeaders(input.headers ?? {})
  const abortController = new AbortController()
  const timeoutId = input.persistent
    ? undefined
    : setTimeout(() => {
        inSession(() => {
          if (pump.isClosed()) return
          if (!input.quietLifecycle) {
            pump.flush()
            if (pump.isClosed()) return
            notifyMonitorStreamEvent(
              input.description,
              monitorExpiredEvent(
                input.timeoutMs,
                pump.eventCount(),
                input.bounded === true,
              ),
              taskId,
              { isHousekeeping: true, agentId: input.agentId },
            )
          }
          oF(taskId, registry as unknown as Parameters<typeof oF>[1], {
            quiet: true,
          })
        })
      }, input.timeoutMs)
  timeoutId?.unref?.()

  registry.register({
    ...createTaskStateBase(
      taskId,
      'monitor_ws',
      input.description,
      input.toolUseId,
    ),
    type: 'monitor_ws',
    status: 'running',
    url: input.url,
    ...(timeoutId !== undefined ? { timeoutId } : {}),
    agentId: input.agentId,
    abortController,
    ...(input.ambient === true ? { ambient: true } : {}),
    ...(input.autoReactArmed === true ? { autoReactArmed: true } : {}),
    ...(input.autoReactSlug !== undefined
      ? { autoReactSlug: input.autoReactSlug }
      : {}),
    ...(input.frameLive !== undefined
      ? { frameLive: { ...input.frameLive, armedAt: Date.now() } }
      : {}),
  })
  if (input.agentId) {
    addKeepaliveReason(input.agentId, monitorKeepaliveReason(taskId), registry)
  }
  const unregisterCleanup = registerCleanup(async () => {
    inSession(() => {
      oF(taskId, registry as unknown as Parameters<typeof oF>[1], {
        quiet: true,
      })
    })
  })

  try {
    if (
      typeof Bun !== 'undefined' &&
      !proxyUrl &&
      resolved.pinnedAddress !== undefined
    ) {
      socket = createPinnedTlsWebSocket(
        resolved.url,
        resolved.pinnedAddress,
        input.protocols,
        {
          headers: { ...extraHeaders, ...(resolved.headers ?? {}) },
          tls: resolved.tls,
          maxPayload: MAX_PAYLOAD,
        },
      )
    } else {
      socket = new WebSocket(resolved.url, input.protocols, {
        ...(typeof Bun !== 'undefined'
          ? proxyUrl
            ? { proxy: proxyUrl }
            : {}
          : agent !== undefined
            ? { agent }
            : {}),
        ...(resolved.lookup ? { lookup: resolved.lookup } : {}),
        ...resolved.tls,
        ...(resolved.tls ? { tls: resolved.tls } : {}),
        headers: { ...extraHeaders, ...(resolved.headers ?? {}) },
        maxPayload: MAX_PAYLOAD,
      }) as unknown as MonitorWsSocketLike
    }
  } catch (error) {
    if (timeoutId) clearTimeout(timeoutId)
    unregisterCleanup()
    if (input.agentId) {
      removeKeepaliveReason(
        input.agentId,
        monitorKeepaliveReason(taskId),
        registry,
      )
    }
    oF(taskId, registry as unknown as Parameters<typeof oF>[1], { quiet: true })
    throw error
  }
  const sock = socket
  const terminate = (): void => {
    inSession(() => {
      unregisterCleanup()
      if (keepaliveTimer) clearInterval(keepaliveTimer)
      if (timeoutId) clearTimeout(timeoutId)
      pump.dropAndClose()
      try {
        sock.terminate()
      } catch {
        // already closed
      }
    })
  }
  closeHandle = terminate
  // gold Hnr / `D=()=>E1n(i,l)` — register including CONNECTING so oF can close.
  monitorSocketRegistry.set(taskId, { close: terminate })
  abortController.signal.addEventListener('abort', terminate, { once: true })
  let lastActivity = Date.now()
  let keepaliveTimer: ReturnType<typeof setInterval> | undefined
  let upgradeReject: string | undefined
  // gold `D=()=>E1n(i,l)` — socket still registered, including CONNECTING.
  // OPEN would skip unexpected-response / handshake error j6.
  let live = true
  const stillRunning = (): boolean =>
    live &&
    monitorSocketRegistry.get(taskId)?.close === terminate &&
    registry.get(taskId)?.status === 'running'

  sock.on('open', () => {
    inSession(() => {
      if (!stillRunning()) return
      // Defense-in-depth: if the underlying socket exposes the connected peer IP
      // (e.g. Node `ws`), verify it was not rebound to an SSRF-blocked address.
      const peerAddr = (
        sock as unknown as { _socket?: { remoteAddress?: string } }
      )._socket?.remoteAddress
      if (peerAddr && isBlockedAddress(peerAddr)) {
        logForDebugging(
          `[callWs] closing socket: peer address ${peerAddr} is in an SSRF-blocked range`,
          { level: 'warn' },
        )
        oF(taskId, registry as unknown as Parameters<typeof oF>[1], {
          quiet: true,
        })
        return
      }
      try {
        input.onLifecycle?.('open', undefined, Date.now() - startedAt)
      } catch {
        // ignore
      }
      const ka = input.keepalive
      if (ka) {
        for (const frame of ka.openFrames ?? []) {
          try {
            sock.send(frame)
          } catch {
            // ignore
          }
        }
        lastActivity = Date.now()
        const stamp = { lastAt: lastActivity }
        keepaliveTimer = setInterval(() => {
          inSession(() => {
            const now = Date.now()
            if (
              ka.deadlineMs !== undefined &&
              now - lastActivity > ka.deadlineMs
            ) {
              try {
                sock.terminate()
              } catch {
                // ignore
              }
              return
            }
            let every = ka.sendEveryMs
            try {
              const dyn =
                typeof ka.sendEveryMs === 'function'
                  ? (ka.sendEveryMs as () => number)()
                  : ka.sendEveryMs
              every = dyn ?? ka.intervalMs
            } catch {
              every = ka.intervalMs
            }
            if (
              !(
                ka.deadlineMs !== undefined &&
                now - lastActivity > ka.deadlineMs - every * 2
              ) &&
              now - stamp.lastAt < every - ka.intervalMs / 2
            ) {
              return
            }
            stamp.lastAt = now
            const frames =
              typeof ka.frame === 'function'
                ? ka.frame()
                : typeof ka.frame === 'string'
                  ? [ka.frame]
                  : ka.frame
            for (const frame of frames) {
              try {
                sock.send(frame)
              } catch {
                // ignore
              }
            }
          })
        }, ka.intervalMs)
        keepaliveTimer.unref?.()
      }
      if (input.onSender && stillRunning()) {
        try {
          input.onSender((frame: string) => {
            sock.send(frame)
          })
        } catch {
          // ignore
        }
      }
    })
  })

  sock.on('ping', () => {
    inSession(() => {
      lastActivity = Date.now()
    })
  })

  sock.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
    inSession(() => {
      if (!stillRunning()) return
      lastActivity = Date.now()
      const n = frameBytes(data)
      if (n > MAX_PAYLOAD) {
        notifyMonitorStreamEvent(
          input.description,
          `[Dropped ${n}-byte frame (exceeds ${MAX_PAYLOAD}); closing]`,
          taskId,
          {
            isHousekeeping: true,
            agentId: input.agentId,
            turnAttribution: 'none',
          },
        )
        oF(taskId, registry as unknown as Parameters<typeof oF>[1], {
          quiet: true,
        })
        return
      }
      if (isBinary) {
        if (typeof input.transform === 'function') return
        pump.onData(`[binary frame, ${n} bytes]\n`)
        return
      }
      let text = Buffer.isBuffer(data) ? data.toString('utf8') : String(data)
      if (typeof input.transform === 'function') {
        let next: string | null
        try {
          next = input.transform(text)
        } catch {
          next = null
        }
        if (next === null) return
        text = next
      }
      pump.onData(`${text}\n`)
    })
  })

  // densable vIt @194298050 — register unconditionally (on Bun Windows 101 may
  // fire here too; `if (g === 101) return` ignores a working upgrade).
  sock.on(
    'unexpected-response',
    (_req: unknown, res: IncomingMessage | undefined) => {
      inSession(() => {
        const g = res?.statusCode ?? 0
        if (g === 101) return
        const headers = res?.headers ?? {}
        const cf = headers['cf-mitigated'] !== undefined
        upgradeReject = upgradeRejectCode(g, cf)
        logForDebugging(
          `[callWs] upgrade rejected: status=${g} cf-mitigated=${String(headers['cf-mitigated'])} cf-ray=${String(headers['cf-ray'])}`,
        )
        res?.resume?.()
        if (!input.quietLifecycle && stillRunning()) {
          notifyMonitorStreamEvent(
            input.description,
            `[WebSocket upgrade rejected: HTTP ${g}]`,
            taskId,
            {
              isHousekeeping: true,
              agentId: input.agentId,
              turnAttribution: 'none',
            },
          )
        }
        try {
          sock.terminate()
        } catch {
          // ignore
        }
      })
    },
  )

  sock.on('error', (err: Error) => {
    inSession(() => {
      if (keepaliveTimer) clearInterval(keepaliveTimer)
      try {
        input.onSenderClosed?.()
      } catch {
        // ignore
      }
      logForDebugging(`[callWs] socket error: ${err.message}`)
      if (
        !input.quietLifecycle &&
        upgradeReject === undefined &&
        stillRunning()
      ) {
        notifyMonitorStreamEvent(
          input.description,
          `[WebSocket error: ${err.message}]`,
          taskId,
          {
            isHousekeeping: true,
            agentId: input.agentId,
            turnAttribution: 'none',
          },
        )
      }
    })
  })

  const finish = (code: number, reason: Buffer): void => {
    inSession(() => {
      if (timeoutId) clearTimeout(timeoutId)
      if (keepaliveTimer) clearInterval(keepaliveTimer)
      const wasRunning = stillRunning()
      if (wasRunning) pump.flushAndClose()
      else pump.dropAndClose()
      try {
        input.onSenderClosed?.()
      } catch {
        // ignore
      }
      live = false
      unregisterCleanup()
      if (!wasRunning) {
        if (monitorSocketRegistry.get(taskId)?.close === terminate) {
          monitorSocketRegistry.delete(taskId)
        }
        const current = registry.get(taskId)
        if (
          input.agentId &&
          (!current ||
            ('abortController' in current &&
              current.abortController === abortController))
        ) {
          removeKeepaliveReason(
            input.agentId,
            monitorKeepaliveReason(taskId),
            registry,
          )
        }
        return
      }
      try {
        input.onLifecycle?.(
          'close',
          upgradeReject ?? String(code),
          Date.now() - startedAt,
        )
      } catch {
        // ignore
      }
      if (!input.quietLifecycle) {
        const extra = reason.length ? ` ${reason.toString('utf8')}` : ''
        notifyMonitorStreamEvent(
          input.description,
          `[WebSocket closed: ${code}${extra}]`,
          taskId,
          {
            isHousekeeping: true,
            agentId: input.agentId,
            turnAttribution: 'none',
          },
        )
      }
      oF(taskId, registry as unknown as Parameters<typeof oF>[1], {
        quiet: true,
        connectionLost: true,
      })
    })
  }
  sock.on('close', finish)

  sock.once('close', () => {
    if (timeoutId) clearTimeout(timeoutId)
  })
  // gold: handshake 30s only when `e.ambient`
  if (input.ambient) {
    const handshakeMs = input.handshakeDeadlineMs ?? HANDSHAKE_MS
    const handshake = setTimeout(() => {
      inSession(() => {
        if (
          sock.readyState === WebSocket.CONNECTING &&
          monitorSocketRegistry.get(taskId)?.close === terminate
        ) {
          try {
            input.onLifecycle?.(
              'close',
              'handshake_timeout',
              Date.now() - startedAt,
            )
          } catch {
            // ignore
          }
          oF(taskId, registry as unknown as Parameters<typeof oF>[1], {
            quiet: true,
            connectionLost: true,
          })
        }
      })
    }, handshakeMs)
    handshake.unref?.()
    abortController.signal.addEventListener(
      'abort',
      () => clearTimeout(handshake),
      { once: true },
    )
    sock.once('open', () => {
      clearTimeout(handshake)
    })
    sock.once('close', () => {
      clearTimeout(handshake)
    })
  }

  return { taskId }
}

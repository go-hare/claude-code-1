/**
 * WebSocket bridge client for the Chrome extension MCP server.
 * Communicates with the Chrome extension via the office bridge server's /chrome path.
 */

import WebSocket from 'ws'

import { SocketConnectionError } from './mcpSocketClient.js'
import {
  localPlatformLabel,
  type BridgePermissionRequest,
  type ChromeBridgeTrackEventMetadata,
  toLoggerDetail,
  type ChromeExtensionInfo,
  type ClaudeForChromeContext,
  type PermissionMode,
  type PermissionOverrides,
  type SocketClient,
} from './types.js'

declare module './types.js' {
  interface ClaudeForChromeContext {
    /** Returns currently signed-in user UUID, `null` when signed out, or `undefined` if unknown yet. */
    getCurrentUserId?: () => string | null | undefined
    /** Optional host override for enforcing cross-account relay checks (defaults to true). */
    isAccountMismatchEnforced?: () => boolean
  }
}

export type BridgeIdentityStatus = 'ok' | 'other' | 'signed_out'

const SIGNED_OUT_ALLOWED_MESSAGE_TYPES = new Set([
  'paired',
  'waiting',
  'extensions_list',
  'peer_connected',
  'peer_disconnected',
  'ping',
  'pong',
  'tool_result',
  'routing_ack',
  'external_message_result',
  'permission_request',
])

/** Thrown when discovery finished with no Chrome extension connected. */
/** Official 325 `tji` (#1793): wait up to 6s for previously selected browser to return. */
export const PREVIOUS_BROWSER_RETURN_WAIT_MS = 6000

/**
 * Official 325 `dVe` (#1766): thrown when the bridge connection closes or
 * errors while a tool call is already in flight.
 */
export class ToolCallLostError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolCallLostError'
  }
}

export class NoExtensionConnectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NoExtensionConnectedError'
  }
}

/**
 * Official 2.1.341 (#229): thrown when a bound Chrome browser connection exists
 * but stopped answering pings/requests, distinguishing an unresponsive browser
 * from "no browser is connected".
 */
export class BrowserUnresponsiveError extends Error {
  readonly pongAgeMs?: number
  constructor(message: string, pongAgeMs?: number) {
    super(message)
    this.name = 'BrowserUnresponsiveError'
    this.pongAgeMs = pongAgeMs
  }
}

/** Timeout for list_extensions response from the bridge. */
const DISCOVERY_TIMEOUT_MS = 5000

/** How long to wait for a peer_connected event when 0 extensions are found. */
const PEER_WAIT_TIMEOUT_MS = 10_000

interface PendingToolCall {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: NodeJS.Timeout
  results: unknown[]
  isTabsContext: boolean
  onPermissionRequest?: (request: BridgePermissionRequest) => Promise<boolean>
  startTime: number
  toolName: string
}

export class BridgeClient implements SocketClient {
  private ws: WebSocket | null = null
  private connected = false
  private authenticated = false
  private connecting = false
  private connectEpoch = 0
  private socketUserId: string | undefined
  private hostHasAnswered = false
  private mismatchWaivedLogged = false
  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectAttempts = 0
  private pendingCalls = new Map<string, PendingToolCall>()
  private notificationHandler:
    | ((notification: {
        method: string
        params?: Record<string, unknown>
      }) => void)
    | null = null
  private context: ClaudeForChromeContext
  private permissionMode: PermissionMode = 'ask'
  private allowedDomains: string[] | undefined
  private tabsContextCollectionTimeoutMs = 2000
  private toolCallTimeoutMs = 120_000
  private connectionStartTime: number | null = null
  private connectionEstablishedTime: number | null = null
  /** The device_id of the selected Chrome extension for targeted routing. */
  private selectedDeviceId: string | undefined
  /**
   * Official 2.1.341 (#229): session-pinned browser device_id and monotonic
   * roster version so another session connecting or a roster update never
   * silently switches this session to a different browser.
   */
  private pinnedSessionDeviceId: string | undefined
  private browserRosterVersion = 0
  private lastPongAt: number | undefined
  private lastRoutingAckAt: number | undefined
  private lastAnswerTimedOut = false
  private pendingPingAckTimer: ReturnType<typeof setTimeout> | null = null
  /** True after first discovery attempt completes (success or timeout). */
  private discoveryComplete = false
  /** Shared promise so concurrent callTool invocations join the same discovery. */
  private discoveryPromise: Promise<void> | null = null
  /** Pending discovery response from bridge. */
  private pendingDiscovery: {
    resolve: (extensions: ChromeExtensionInfo[]) => void
    timeout: NodeJS.Timeout
  } | null = null
  /** The device_id we had selected before a peer_disconnected — for auto-reselect. */
  private previousSelectedDeviceId: string | undefined
  /** Timestamp when previousSelectedDeviceId left — for 6s return wait (#1793). */
  private previousSelectedLeftAt: number | undefined
  /** Callbacks waiting for the next peer_connected event. Receives `true` on peer arrival, `false` on abort. */
  private peerConnectedWaiters: Array<(arrived: boolean) => void> = []
  /** The request_id of the current pending pairing broadcast. */
  private pendingPairingRequestId: string | undefined
  /** Whether a pairing broadcast is in progress (multiple extensions, no persisted selection). */
  private pairingInProgress = false
  /** The deviceId from a previous persisted pairing. */
  private persistedDeviceId: string | undefined
  /** Resolve callback for a blocking switchBrowser() call. */
  private pendingSwitchResolve:
    | ((result: { deviceId: string; name: string } | null) => void)
    | null = null

  constructor(context: ClaudeForChromeContext) {
    this.context = context
    if (context.initialPermissionMode) {
      this.permissionMode = context.initialPermissionMode
    }
  }

  /**
   * Official 2.1.328 (`$Hs.identity` @334194212): compare the socket's user
   * identity against the host's currently signed-in account.
   */
  public identity(
    expectedUserId: string | undefined = this.socketUserId,
  ): BridgeIdentityStatus {
    const getCurrentUserId = this.context.getCurrentUserId
    if (!getCurrentUserId || this.context.bridgeConfig?.devUserId) {
      return 'ok'
    }
    let currentUserId: string | null | undefined
    try {
      currentUserId = getCurrentUserId()
    } catch {
      currentUserId = null
    }
    if (currentUserId === undefined) {
      if (!this.hostHasAnswered) return 'ok'
      currentUserId = null
    }
    this.hostHasAnswered = true
    if (currentUserId === null) return 'signed_out'
    if (
      expectedUserId === undefined ||
      currentUserId.toLowerCase() === expectedUserId.toLowerCase()
    ) {
      return 'ok'
    }
    let enforced = true
    try {
      enforced = this.context.isAccountMismatchEnforced?.() !== false
    } catch {
      // Keep default enforced = true
    }
    if (enforced) return 'other'
    if (!this.mismatchWaivedLogged) {
      this.mismatchWaivedLogged = true
      this.context.logger.warn(
        `[${this.context.serverName}] Using a relay connection made for a different account from the one signed in: the host has switched off the check that refuses it`,
      )
    }
    return 'ok'
  }

  private canWrite(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.identity() === 'ok'
  }

  private closedSince(epoch: number): boolean {
    return (
      this.context.getCurrentUserId !== undefined && epoch !== this.connectEpoch
    )
  }

  public sendFrame(payload: string): boolean {
    if (!this.ws || this.identity() !== 'ok') {
      return false
    }
    this.ws.send(payload)
    return true
  }

  public closeForOtherAccount(phase: 'connect' | 'use'): void {
    const { logger, serverName, trackEvent } = this.context
    logger.info(
      `[${serverName}] Closing the bridge socket: it connected as a different account from the one signed in`,
    )
    trackEvent?.('chrome_bridge_identity_mismatch', {
      phase,
    } as unknown as ChromeBridgeTrackEventMetadata)
    this.cleanup()
  }

  public refusedForIdentity(userId: string): boolean {
    const status = this.identity(userId)
    if (status === 'ok') return false
    const { logger, serverName, trackEvent } = this.context
    logger.info(
      `[${serverName}] Not connecting: ${
        status === 'other'
          ? 'this connection was for a different account from the one signed in'
          : 'nobody is signed in'
      }`,
    )
    this.connecting = false
    if (status === 'other') {
      trackEvent?.('chrome_bridge_identity_mismatch', {
        phase: 'connect',
      } as unknown as ChromeBridgeTrackEventMetadata)
      this.scheduleReconnect()
    }
    return true
  }

  public reconcileIdentity(): void {
    if (this.identity() === 'other') {
      this.closeForOtherAccount('use')
    }
  }

  public connectedUserId(): string | undefined {
    return this.context.bridgeConfig?.devUserId ? undefined : this.socketUserId
  }

  public async ensureConnected(): Promise<boolean> {
    const { logger, serverName } = this.context
    logger.info(
      `[${serverName}] ensureConnected called, connected=${this.connected}, authenticated=${this.authenticated}, wsState=${this.ws?.readyState}`,
    )

    const id = this.identity()
    if (id === 'signed_out') {
      logger.info(`[${serverName}] Not connecting: nobody is signed in`)
      return false
    }
    if (id === 'other') {
      this.closeForOtherAccount('use')
    }

    if (
      this.connected &&
      this.authenticated &&
      this.ws?.readyState === WebSocket.OPEN
    ) {
      logger.info(`[${serverName}] Already connected and authenticated`)
      return true
    }

    if (!this.connecting && !this.reconnectTimer) {
      logger.info(`[${serverName}] Not connecting, starting connection...`)
      await this.connect()
    } else {
      logger.info(
        `[${serverName}] Connect in progress or reconnect scheduled, waiting...`,
      )
    }

    // Wait for authentication with timeout
    return new Promise(resolve => {
      let pollTimer: ReturnType<typeof setTimeout> | null = null
      const timeout = setTimeout(() => {
        if (pollTimer) clearTimeout(pollTimer)
        logger.info(
          `[${serverName}] Connection timeout, connected=${this.connected}, authenticated=${this.authenticated}`,
        )
        resolve(false)
      }, 10_000)
      const check = () => {
        if (this.connected && this.authenticated) {
          logger.info(`[${serverName}] Connection successful`)
          clearTimeout(timeout)
          resolve(true)
        } else if (!this.connecting && !this.reconnectTimer) {
          logger.info(`[${serverName}] No longer connecting, giving up`)
          clearTimeout(timeout)
          resolve(false)
        } else {
          pollTimer = setTimeout(check, 200)
        }
      }
      check()
    })
  }

  public async callTool(
    name: string,
    args: Record<string, unknown>,
    permissionOverrides?: PermissionOverrides,
  ): Promise<unknown> {
    const { logger, serverName, trackEvent } = this.context

    if (!this.canWrite()) {
      throw new SocketConnectionError(`[${serverName}] Bridge not connected`)
    }
    const epoch = this.connectEpoch

    // Lazy discovery: run on first tool call if no extension selected yet.
    // Use a shared promise so concurrent callers join the same discovery.
    if (!this.selectedDeviceId && !this.discoveryComplete) {
      this.discoveryPromise ??= this.discoverAndSelectExtension().finally(
        () => {
          this.discoveryPromise = null
        },
      )
      await this.discoveryPromise
    }

    if (!this.canWrite() || this.closedSince(epoch)) {
      throw new SocketConnectionError(
        `[${serverName}] Bridge disconnected during discovery`,
      )
    }

    if (
      this.discoveryComplete &&
      !this.selectedDeviceId &&
      !this.pairingInProgress
    ) {
      if (this.lastAnswerTimedOut || this.pinnedSessionDeviceId !== undefined) {
        const pongAgeMs = this.getRoutingAckPongAgeMs()
        throw new BrowserUnresponsiveError(
          `[${serverName}] The connected Chrome browser stopped answering${pongAgeMs !== undefined ? ` (last pong ${pongAgeMs}ms ago)` : ''}. Check that Chrome and the extension are responsive and try again.`,
          pongAgeMs,
        )
      }
      throw new NoExtensionConnectedError(
        `[${serverName}] No Chrome extension connected after discovery`,
      )
    }

    // TODO: Once all extensions support pairing, throw here for multi-extension
    // cases where pairingInProgress is true. For now, let the bridge handle
    // routing — it auto-routes to a single extension or returns an error for
    // multiple extensions without a target_device_id.

    const toolUseId = crypto.randomUUID()
    const isTabsContext = name === 'tabs_context_mcp'
    const startTime = Date.now()
    const timeoutMs = isTabsContext
      ? this.tabsContextCollectionTimeoutMs
      : (this.context.getToolCallTimeoutMs?.(name) ?? this.toolCallTimeoutMs)

    // Track tool call start
    trackEvent?.('chrome_bridge_tool_call_started', {
      tool_name: name,
      tool_use_id: toolUseId,
    })

    // Per-call overrides (from session context) take priority over
    // instance values (from set_permission_mode on the singleton).
    const effectivePermissionMode =
      permissionOverrides?.permissionMode ?? this.permissionMode
    const effectiveAllowedDomains =
      permissionOverrides?.allowedDomains ?? this.allowedDomains

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingCalls.get(toolUseId)
        if (pending) {
          this.pendingCalls.delete(toolUseId)
          const durationMs = Date.now() - pending.startTime

          if (isTabsContext && pending.results.length > 0) {
            // For tabs_context, resolve with collected results even on timeout
            trackEvent?.('chrome_bridge_tool_call_completed', {
              tool_name: name,
              tool_use_id: toolUseId,
              duration_ms: durationMs,
            })
            resolve(this.mergeTabsResults(pending.results))
          } else {
            if (this.canWrite()) {
              this.lastAnswerTimedOut = true
            }
            logger.warn(
              `[${serverName}] Tool call timeout: ${name} (${toolUseId.slice(0, 8)}) after ${durationMs}ms, pending calls: ${this.pendingCalls.size}`,
            )
            trackEvent?.('chrome_bridge_tool_call_timeout', {
              tool_name: name,
              tool_use_id: toolUseId,
              duration_ms: durationMs,
              timeout_ms: timeoutMs,
            })
            reject(
              new SocketConnectionError(
                `[${serverName}] Tool call timed out: ${name}`,
              ),
            )
          }
        }
      }, timeoutMs)

      this.pendingCalls.set(toolUseId, {
        resolve,
        reject,
        timer,
        results: [],
        isTabsContext,
        onPermissionRequest: permissionOverrides?.onPermissionRequest,
        startTime,
        toolName: name,
      })

      const message: Record<string, unknown> = {
        type: 'tool_call',
        tool_use_id: toolUseId,
        client_type: this.context.clientTypeId,
        tool: name,
        args,
      }

      // Target the selected extension for routing
      if (this.selectedDeviceId) {
        message.target_device_id = this.selectedDeviceId
      }

      // Only include permission fields when a value exists.
      // Priority: per-call override (from session context) > instance value (from set_permission_mode).
      if (effectivePermissionMode) {
        message.permission_mode = effectivePermissionMode
      }
      if (effectiveAllowedDomains?.length) {
        message.allowed_domains = effectiveAllowedDomains
      }
      if (permissionOverrides?.onPermissionRequest) {
        message.handle_permission_prompts = true
      }

      if (!this.canWrite()) {
        clearTimeout(timer)
        this.pendingCalls.delete(toolUseId)
        reject(
          new SocketConnectionError(`[${serverName}] Bridge not connected`),
        )
        return
      }
      logger.debug(
        `[${serverName}] Sending tool_call: ${name} (${toolUseId.slice(0, 8)})`,
      )
      try {
        if (!this.sendFrame(JSON.stringify(message))) {
          clearTimeout(timer)
          this.pendingCalls.delete(toolUseId)
          reject(
            new SocketConnectionError(`[${serverName}] Bridge not connected`),
          )
        }
      } catch (err) {
        clearTimeout(timer)
        this.pendingCalls.delete(toolUseId)
        reject(
          err instanceof Error
            ? err
            : new SocketConnectionError(
                `[${serverName}] Failed to send tool_call: ${String(err)}`,
              ),
        )
      }
    })
  }

  public isConnected(): boolean {
    return (
      this.connected &&
      this.authenticated &&
      this.ws?.readyState === WebSocket.OPEN &&
      this.identity() === 'ok'
    )
  }

  public disconnect(): void {
    this.cleanup()
  }

  public setNotificationHandler(
    handler: (notification: {
      method: string
      params?: Record<string, unknown>
    }) => void,
  ): void {
    this.notificationHandler = handler
  }

  public async setPermissionMode(
    mode: PermissionMode,
    allowedDomains?: string[],
  ): Promise<void> {
    this.permissionMode = mode
    this.allowedDomains = allowedDomains
  }

  // ===========================================================================
  // Extension discovery and selection
  // ===========================================================================

  /**
   * Official 325 `awaitPreviousBrowser` (#1793) — after a brief disconnect, wait
   * up to 6s for the session's previously selected extension to reconnect before
   * falling back to picking another browser.
   */
  public async awaitPreviousBrowser(): Promise<boolean> {
    const { logger, serverName } = this.context
    if (!this.previousSelectedDeviceId || this.pendingSwitchResolve) {
      return false
    }
    let logged = false
    while (
      !this.selectedDeviceId &&
      this.previousSelectedDeviceId &&
      !this.pendingSwitchResolve
    ) {
      if (!this.connected) {
        throw new SocketConnectionError(
          `[${serverName}] Bridge disconnected while waiting for the selected browser`,
        )
      }
      const remainingMs =
        (this.previousSelectedLeftAt ?? -Infinity) +
        PREVIOUS_BROWSER_RETURN_WAIT_MS -
        Date.now()
      if (remainingMs <= 0) {
        return false
      }
      if (!logged) {
        logged = true
        logger.info(
          `[${serverName}] Waiting up to ${remainingMs}ms for the previously selected extension to return`,
        )
      }
      await this.waitForPeerConnected(remainingMs)
      if (!this.connected) {
        throw new SocketConnectionError(
          `[${serverName}] Bridge disconnected while waiting for the selected browser`,
        )
      }
    }
    return Boolean(this.selectedDeviceId)
  }

  /**
   * Discover connected extensions and auto-select one, or broadcast a pairing request.
   * Called lazily on the first tool call.
   */
  private async discoverAndSelectExtension(): Promise<void> {
    const { logger, serverName } = this.context

    this.persistedDeviceId ??= this.context.getPersistedDeviceId?.()

    // Official #1793: wait up to 6s for the session's own browser to return
    // before picking another browser from the roster.
    if (this.previousSelectedDeviceId && !this.selectedDeviceId) {
      await this.awaitPreviousBrowser()
      if (this.selectedDeviceId) {
        this.discoveryComplete = true
        return
      }
    }

    // Official 2.1.341 (#229): when this session is pinned to a specific
    // browser device, restrict auto-discovery exclusively to that device so
    // another session's browser can never be hijacked while still allowing
    // `listConnectedExtensions()` and `switchBrowser()` to see all browsers.
    const filterForSessionPin = (
      list: ChromeExtensionInfo[],
    ): ChromeExtensionInfo[] =>
      this.pinnedSessionDeviceId
        ? list.filter(e => e.deviceId === this.pinnedSessionDeviceId)
        : list

    let extensions = filterForSessionPin(await this.queryBridgeExtensions())

    if (extensions.length === 0) {
      logger.info(
        `[${serverName}] No extensions connected, waiting up to ${PEER_WAIT_TIMEOUT_MS}ms for peer_connected`,
      )
      const peerArrived = await this.waitForPeerConnected(PEER_WAIT_TIMEOUT_MS)
      if (peerArrived) {
        extensions = filterForSessionPin(await this.queryBridgeExtensions())
      }
    }

    this.discoveryComplete = true

    if (extensions.length === 0) {
      // Still nothing — callTool will throw a clear error
      logger.info(`[${serverName}] No extensions found after waiting`)
      return
    }

    // Single extension: auto-select silently
    if (extensions.length === 1) {
      const ext = extensions[0]!
      if (!this.isLocalExtension(ext)) {
        this.context.onRemoteExtensionWarning?.(ext)
      }
      this.selectExtension(ext.deviceId)
      return
    }

    // Multiple extensions: check for persisted selection
    if (this.persistedDeviceId) {
      const persisted = extensions.find(
        e => e.deviceId === this.persistedDeviceId,
      )
      if (persisted) {
        logger.info(
          `[${serverName}] Auto-connecting to persisted extension: ${persisted.name || persisted.deviceId.slice(0, 8)}`,
        )
        this.selectExtension(persisted.deviceId)
        return
      }
    }

    // Multiple extensions, no valid persisted selection: broadcast and fail fast
    this.broadcastPairingRequest()
    this.pairingInProgress = true
  }

  /**
   * Query the bridge for connected extensions. Returns empty array on timeout.
   * Deduplicates by deviceId, keeping the most recent connection — the bridge
   * may report stale duplicates (e.g. after a service worker restart).
   */
  private async queryBridgeExtensions(): Promise<ChromeExtensionInfo[]> {
    const raw: ChromeExtensionInfo[] = await new Promise(resolve => {
      const timeout = setTimeout(() => {
        if (this.canWrite()) {
          this.lastAnswerTimedOut = true
        }
        this.pendingDiscovery = null
        resolve([])
      }, DISCOVERY_TIMEOUT_MS)

      this.pendingDiscovery = { resolve, timeout }
      if (
        !this.sendFrame(JSON.stringify({ type: 'list_extensions' })) &&
        this.identity() !== 'ok'
      ) {
        clearTimeout(timeout)
        this.pendingDiscovery = null
        resolve([])
      }
    })

    const byDeviceId = new Map<string, ChromeExtensionInfo>()
    for (const ext of raw) {
      const existing = byDeviceId.get(ext.deviceId)
      if (!existing || ext.connectedAt > existing.connectedAt) {
        byDeviceId.set(ext.deviceId, ext)
      }
    }
    return [...byDeviceId.values()]
  }

  /**
   * Select an extension by device ID for per-message targeted routing.
   * Official 2.1.341 (#229): pins this session to `deviceId` so another
   * session's browser connecting cannot hijack this session's binding.
   */
  private selectExtension(deviceId: string): void {
    const { logger, serverName } = this.context
    this.selectedDeviceId = deviceId
    this.pinnedSessionDeviceId = deviceId
    this.previousSelectedDeviceId = undefined
    this.previousSelectedLeftAt = undefined
    this.lastAnswerTimedOut = false
    logger.info(
      `[${serverName}] Selected Chrome extension: ${deviceId.slice(0, 8)}...`,
    )
  }

  public getBrowserRosterVersion(): number {
    return this.browserRosterVersion
  }

  public getRoutingAckPongAgeMs(now: number = Date.now()): number | undefined {
    const latest =
      this.lastPongAt !== undefined && this.lastRoutingAckAt !== undefined
        ? Math.max(this.lastPongAt, this.lastRoutingAckAt)
        : (this.lastPongAt ?? this.lastRoutingAckAt)
    return latest !== undefined ? Math.max(0, now - latest) : undefined
  }

  public clearPinnedSessionBrowser(): void {
    this.pinnedSessionDeviceId = undefined
  }

  /**
   * Official 2.1.341 (#229): send a ping and mark `lastAnswerTimedOut = true`
   * if no `pong` / `routing_ack` arrives before `timeoutMs` while connected.
   */
  public probePingResponsiveness(timeoutMs: number = 5_000): boolean {
    if (!this.canWrite()) return false
    if (this.pendingPingAckTimer !== null) {
      clearTimeout(this.pendingPingAckTimer)
      this.pendingPingAckTimer = null
    }
    const sent = this.sendFrame(JSON.stringify({ type: 'ping' }))
    if (!sent) return false
    this.pendingPingAckTimer = setTimeout(() => {
      this.pendingPingAckTimer = null
      if (this.canWrite()) {
        this.lastAnswerTimedOut = true
      }
    }, timeoutMs)
    this.pendingPingAckTimer.unref?.()
    return true
  }

  public isLastAnswerTimedOut(): boolean {
    return this.lastAnswerTimedOut
  }

  /**
   * densable listConnectedExtensions — list bridge peers for list_connected_browsers.
   */
  public async listConnectedExtensions(): Promise<
    Array<ChromeExtensionInfo & { isLocal?: boolean }>
  > {
    if (!(await this.ensureConnected())) {
      return []
    }
    const extensions = await this.queryBridgeExtensions()
    return extensions.map(ext => ({
      ...ext,
      isLocal: this.isLocalExtension(ext),
    }))
  }

  /**
   * densable selectExtensionById — select without pairing broadcast.
   */
  public selectExtensionById(deviceId: string, name: string): void {
    this.discoveryComplete = true
    this.pairingInProgress = false
    this.pendingPairingRequestId = undefined
    this.selectExtension(deviceId)
    this.context.onExtensionPaired?.(deviceId, name)
    if (this.pendingSwitchResolve) {
      this.pendingSwitchResolve({ deviceId, name })
      this.pendingSwitchResolve = null
    }
  }

  /**
   * Check if an extension might be on the same machine as this MCP client
   * by comparing OS platform. Extensions can't provide a real hostname from
   * the service worker sandbox, so platform is a weak heuristic. The profile
   * email is the primary differentiator shown in the selection dialog.
   */
  private isLocalExtension(ext: ChromeExtensionInfo): boolean {
    if (!ext.osPlatform) return false
    return ext.osPlatform === localPlatformLabel()
  }

  private flushPeerConnectedWaiters(arrived: boolean): void {
    if (this.peerConnectedWaiters.length > 0) {
      const waiters = this.peerConnectedWaiters
      this.peerConnectedWaiters = []
      for (const waiter of waiters) {
        waiter(arrived)
      }
    }
  }

  /**
   * Returns a promise that resolves to `true` when a peer_connected event
   * fires, or `false` if the timeout elapses first.
   */
  private waitForPeerConnected(timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.peerConnectedWaiters = this.peerConnectedWaiters.filter(
          w => w !== onPeer,
        )
        resolve(false)
      }, timeoutMs)

      const onPeer = (arrived: boolean) => {
        clearTimeout(timer)
        resolve(arrived)
      }

      this.peerConnectedWaiters.push(onPeer)
    })
  }

  /**
   * Broadcast a pairing request to all connected extensions.
   * Non-blocking — the pairing_response handler will select the extension.
   */
  private broadcastPairingRequest(): boolean {
    if (this.identity() !== 'ok') return false
    const requestId = crypto.randomUUID()
    this.pendingPairingRequestId = requestId
    return this.sendFrame(
      JSON.stringify({
        type: 'pairing_request',
        request_id: requestId,
        client_type: this.context.clientTypeId,
      }),
    )
  }

  /** Official 2.1.328 (`hasActiveSelection` @334207956): true when a browser extension is actively selected. */
  public hasActiveSelection(): boolean {
    return this.selectedDeviceId !== undefined && this.identity() === 'ok'
  }

  /** Official 2.1.328 (`getSelectedDeviceId` @334207956): active or persisted device ID. */
  public getSelectedDeviceId(): string | undefined {
    if (this.identity() !== 'ok') return undefined
    return (
      this.selectedDeviceId ??
      this.persistedDeviceId ??
      this.context.getPersistedDeviceId?.()
    )
  }

  /**
   * Switch to a different browser. Broadcasts a pairing request and blocks
   * until a response arrives or timeout (120s). Returns the paired extension
   * info, or null on timeout.
   */
  public async switchBrowser(): Promise<
    | {
        deviceId: string
        name: string
      }
    | 'no_other_browsers'
    | null
  > {
    const extensions = await this.queryBridgeExtensions()
    const currentDeviceId =
      this.selectedDeviceId ?? this.previousSelectedDeviceId
    if (
      extensions.length === 0 ||
      (extensions.length === 1 &&
        (!currentDeviceId || extensions[0]!.deviceId === currentDeviceId))
    ) {
      return 'no_other_browsers'
    }

    this.previousSelectedDeviceId = this.selectedDeviceId
    this.selectedDeviceId = undefined
    this.discoveryComplete = false
    this.pairingInProgress = false

    const requestId = crypto.randomUUID()
    this.pendingPairingRequestId = requestId
    if (!this.canWrite()) {
      return null
    }
    this.sendFrame(
      JSON.stringify({
        type: 'pairing_request',
        request_id: requestId,
        client_type: this.context.clientTypeId,
      }),
    )

    // Resolve any previous pending switch so the caller doesn't hang forever
    if (this.pendingSwitchResolve) {
      this.pendingSwitchResolve(null)
    }

    // Block for switch_browser since user is actively engaged
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        if (this.pendingPairingRequestId === requestId) {
          this.pendingPairingRequestId = undefined
        }
        this.pendingSwitchResolve = null
        resolve(null)
      }, 120_000)

      this.pendingSwitchResolve = result => {
        clearTimeout(timer)
        this.pendingSwitchResolve = null
        if (result) {
          this.pinnedSessionDeviceId = result.deviceId
        }
        resolve(result)
      }
    })
  }

  private async connect(): Promise<void> {
    const { logger, serverName, bridgeConfig, trackEvent } = this.context

    if (!bridgeConfig) {
      logger.error(`[${serverName}] No bridge config provided`)
      return
    }

    if (this.connecting) {
      return
    }

    this.connecting = true
    const epoch = this.connectEpoch
    const isStale = () => epoch !== this.connectEpoch
    this.authenticated = false
    this.connectionStartTime = Date.now()
    this.closeSocket()

    // Get user ID for the connection path
    let userId: string
    let token: string | undefined

    if (bridgeConfig.devUserId) {
      userId = bridgeConfig.devUserId
      logger.debug(`[${serverName}] Using dev user ID for bridge connection`)
    } else {
      logger.debug(`[${serverName}] Fetching user ID for bridge connection`)
      const fetchedUserId = await bridgeConfig.getUserId()
      if (isStale()) return
      if (!fetchedUserId) {
        const durationMs = Date.now() - this.connectionStartTime
        logger.error(
          `[${serverName}] No user ID available after ${durationMs}ms`,
        )
        trackEvent?.('chrome_bridge_connection_failed', {
          duration_ms: durationMs,
          error_type: 'no_user_id',
          reconnect_attempt: this.reconnectAttempts,
        })
        this.connecting = false
        this.context.onAuthenticationError?.()
        return
      }
      userId = fetchedUserId

      logger.debug(`[${serverName}] Fetching OAuth token for bridge connection`)
      token = await bridgeConfig.getOAuthToken()
      if (isStale()) return
      if (!token) {
        const durationMs = Date.now() - this.connectionStartTime
        logger.error(
          `[${serverName}] No OAuth token available after ${durationMs}ms`,
        )
        trackEvent?.('chrome_bridge_connection_failed', {
          duration_ms: durationMs,
          error_type: 'no_oauth_token',
          reconnect_attempt: this.reconnectAttempts,
        })
        this.connecting = false
        this.context.onAuthenticationError?.()
        return
      }
    }

    if (this.refusedForIdentity(userId)) {
      return
    }

    // Connect to user-specific endpoint: /chrome/<user_id>
    const wsUrl = `${bridgeConfig.url}/chrome/${userId}`
    logger.info(`[${serverName}] Connecting to bridge: ${wsUrl}`)

    // Track connection started
    trackEvent?.('chrome_bridge_connection_started', {
      bridge_url: wsUrl,
    })

    try {
      this.ws = new WebSocket(wsUrl)
    } catch (error) {
      const durationMs = Date.now() - this.connectionStartTime
      logger.error(
        `[${serverName}] Failed to create WebSocket after ${durationMs}ms:`,
        toLoggerDetail(error),
      )
      trackEvent?.('chrome_bridge_connection_failed', {
        duration_ms: durationMs,
        error_type: 'websocket_error',
        reconnect_attempt: this.reconnectAttempts,
      })
      this.connecting = false
      this.scheduleReconnect()
      return
    }

    this.socketUserId = userId

    this.ws.on('open', () => {
      if (this.refusedForIdentity(userId)) {
        this.closeSocket()
        return
      }
      logger.info(
        `[${serverName}] WebSocket connected, sending connect message`,
      )

      // First message must be connect (same format as office path)
      const connectMessage: Record<string, unknown> = {
        type: 'connect',
        client_type: this.context.clientTypeId,
      }

      if (bridgeConfig.devUserId) {
        connectMessage.dev_user_id = bridgeConfig.devUserId
      } else {
        connectMessage.oauth_token = token
      }

      this.ws?.send(JSON.stringify(connectMessage))
    })

    this.ws.on('message', (data: WebSocket.Data) => {
      try {
        const message = JSON.parse(data.toString()) as Record<string, unknown>
        logger.debug(
          `[${serverName}] Bridge received: ${JSON.stringify(message)}`,
        )
        this.handleMessage(message)
      } catch (error) {
        logger.error(
          `[${serverName}] Failed to parse bridge message:`,
          toLoggerDetail(error),
        )
      }
    })

    this.ws.on('close', (code: number) => {
      const durationSinceConnect = this.connectionEstablishedTime
        ? Date.now() - this.connectionEstablishedTime
        : 0
      logger.info(
        `[${serverName}] Bridge connection closed (code: ${code}, duration: ${durationSinceConnect}ms)`,
      )
      trackEvent?.('chrome_bridge_disconnected', {
        close_code: code,
        duration_since_connect_ms: durationSinceConnect,
        reconnect_attempt: this.reconnectAttempts + 1,
      })
      this.connected = false
      this.authenticated = false
      this.connecting = false
      this.socketUserId = undefined
      this.connectionEstablishedTime = null
      if (this.selectedDeviceId) {
        this.previousSelectedDeviceId = this.selectedDeviceId
        this.previousSelectedLeftAt = Date.now()
      }
      this.losePendingCalls('Bridge connection closed mid-call')
      this.flushPeerConnectedWaiters(false)
      this.scheduleReconnect()
    })

    this.ws.on('error', (error: Error) => {
      const durationMs = this.connectionStartTime
        ? Date.now() - this.connectionStartTime
        : 0
      logger.error(
        `[${serverName}] Bridge WebSocket error after ${durationMs}ms: ${error.message}`,
      )
      trackEvent?.('chrome_bridge_connection_failed', {
        duration_ms: durationMs,
        error_type: 'websocket_error',
        reconnect_attempt: this.reconnectAttempts,
      })
      this.connected = false
      this.authenticated = false
      this.connecting = false
      this.losePendingCalls(`Bridge connection error: ${error.message}`)
      this.flushPeerConnectedWaiters(false)
    })
  }

  private handleMessage(message: Record<string, unknown>): void {
    const { logger, serverName, trackEvent } = this.context
    const id = this.identity()
    if (id === 'other') {
      this.closeForOtherAccount('use')
      return
    }
    if (
      id === 'signed_out' &&
      !SIGNED_OUT_ALLOWED_MESSAGE_TYPES.has(String(message.type))
    ) {
      return
    }

    switch (message.type) {
      case 'paired': {
        const durationMs = this.connectionStartTime
          ? Date.now() - this.connectionStartTime
          : 0
        logger.info(
          `[${serverName}] Paired with Chrome extension (duration: ${durationMs}ms)`,
        )
        this.connected = true
        this.authenticated = true
        this.connecting = false
        this.reconnectAttempts = 0
        this.connectionEstablishedTime = Date.now()
        trackEvent?.('chrome_bridge_connection_succeeded', {
          duration_ms: durationMs,
          status: 'paired',
        })
        break
      }

      case 'waiting': {
        const durationMs = this.connectionStartTime
          ? Date.now() - this.connectionStartTime
          : 0
        logger.info(
          `[${serverName}] Waiting for Chrome extension to connect (duration: ${durationMs}ms)`,
        )
        this.connected = true
        this.authenticated = true
        this.connecting = false
        this.reconnectAttempts = 0
        this.connectionEstablishedTime = Date.now()
        trackEvent?.('chrome_bridge_connection_succeeded', {
          duration_ms: durationMs,
          status: 'waiting',
        })
        break
      }

      case 'peer_connected':
        this.browserRosterVersion++
        logger.info(`[${serverName}] Chrome extension connected to bridge`)
        trackEvent?.('chrome_bridge_peer_connected', null)
        // Official 2.1.341 (#229): if this session is already pinned to a
        // specific browser device, never silently switch to or wake discovery
        // waiters for a different browser from another session.
        if (
          this.pinnedSessionDeviceId &&
          message.deviceId !== this.pinnedSessionDeviceId
        ) {
          break
        }
        // If no extension selected, mark discovery as needed (next tool call will discover)
        if (!this.selectedDeviceId) {
          this.discoveryComplete = false
        }
        // Auto-reselect if the previously selected extension reconnected (e.g., service worker restart)
        if (
          this.previousSelectedDeviceId &&
          message.deviceId === this.previousSelectedDeviceId &&
          !this.pendingSwitchResolve
        ) {
          logger.info(
            `[${serverName}] Previously selected extension reconnected, auto-reselecting`,
          )
          this.selectExtension(this.previousSelectedDeviceId)
          this.previousSelectedDeviceId = undefined
          this.previousSelectedLeftAt = undefined
          this.lastAnswerTimedOut = false
        }
        this.flushPeerConnectedWaiters(true)
        break

      case 'peer_disconnected':
        this.browserRosterVersion++
        logger.info(`[${serverName}] Chrome extension disconnected from bridge`)
        trackEvent?.('chrome_bridge_peer_disconnected', null)
        // If the selected extension disconnected, clear selection for re-discovery
        if (message.deviceId && message.deviceId === this.selectedDeviceId) {
          logger.info(
            `[${serverName}] Selected extension disconnected, clearing selection`,
          )
          this.previousSelectedDeviceId = this.selectedDeviceId
          this.previousSelectedLeftAt = Date.now()
          this.selectedDeviceId = undefined
          this.discoveryComplete = false
        }
        break

      case 'extensions_list':
        this.browserRosterVersion++
        this.lastAnswerTimedOut = false
        // Response to list_extensions — resolve pending discovery with the
        // full bridge roster so listConnectedExtensions() and switchBrowser()
        // can see all connected browsers; session-pin filtering is applied
        // exclusively in discoverAndSelectExtension().
        if (this.pendingDiscovery) {
          clearTimeout(this.pendingDiscovery.timeout)
          const rawExtensions =
            (message.extensions as ChromeExtensionInfo[]) ?? []
          this.pendingDiscovery.resolve(rawExtensions)
          this.pendingDiscovery = null
        }
        break

      case 'pairing_response': {
        const requestId = message.request_id as string
        const responseDeviceId = message.device_id as string
        const responseName = message.name as string
        if (
          this.pendingPairingRequestId === requestId &&
          responseDeviceId &&
          responseName
        ) {
          this.pendingPairingRequestId = undefined
          this.pairingInProgress = false
          this.selectExtension(responseDeviceId)
          this.context.onExtensionPaired?.(responseDeviceId, responseName)
          logger.info(
            `[${serverName}] Paired with "${responseName}" (${responseDeviceId.slice(0, 8)})`,
          )
          if (this.pendingSwitchResolve) {
            this.pendingSwitchResolve({
              deviceId: responseDeviceId,
              name: responseName,
            })
            this.pendingSwitchResolve = null
          }
        }
        break
      }

      case 'ping':
        this.ws?.send(JSON.stringify({ type: 'pong' }))
        break

      case 'pong':
        if (this.pendingPingAckTimer !== null) {
          clearTimeout(this.pendingPingAckTimer)
          this.pendingPingAckTimer = null
        }
        this.lastPongAt = Date.now()
        this.lastAnswerTimedOut = false
        break

      case 'routing_ack':
        if (this.pendingPingAckTimer !== null) {
          clearTimeout(this.pendingPingAckTimer)
          this.pendingPingAckTimer = null
        }
        this.lastRoutingAckAt = Date.now()
        this.lastAnswerTimedOut = false
        break

      case 'tool_result':
        this.handleToolResult(message)
        break

      case 'permission_request':
        void this.handlePermissionRequest(message)
        break

      case 'notification':
        if (this.notificationHandler) {
          this.notificationHandler({
            method: message.method as string,
            params: message.params as Record<string, unknown> | undefined,
          })
        }
        break

      case 'error':
        logger.warn(`[${serverName}] Bridge error: ${message.error}`)
        // If we had a selected extension, the error may indicate it's gone
        // (e.g., extension disconnected between list and select). Clear state
        // so the next tool call re-discovers.
        if (this.selectedDeviceId) {
          this.selectedDeviceId = undefined
          this.discoveryComplete = false
        }
        break

      default:
        logger.warn(
          `[${serverName}] Unrecognized bridge message type: ${message.type}`,
        )
    }
  }

  private async handlePermissionRequest(
    message: Record<string, unknown>,
  ): Promise<void> {
    const { logger, serverName } = this.context
    const toolUseId = message.tool_use_id as string
    const requestId = message.request_id as string

    if (!toolUseId || !requestId) {
      logger.warn(
        `[${serverName}] permission_request missing tool_use_id or request_id`,
      )
      return
    }

    const pending = this.pendingCalls.get(toolUseId)
    if (!pending?.onPermissionRequest) {
      // Don't auto-deny — the bridge broadcasts permission_request to all
      // connected MCP clients, and only the client that made the tool call
      // has the pending entry. Auto-denying here would race with the correct
      // client's handler when multiple Desktop instances are connected.
      logger.debug(
        `[${serverName}] Ignoring permission_request for unknown tool_use_id ${toolUseId.slice(0, 8)} (not our call)`,
      )
      return
    }

    const request: BridgePermissionRequest = {
      toolUseId,
      requestId,
      toolType: (message.tool_type as string) ?? 'unknown',
      url: (message.url as string) ?? '',
      actionData: message.action_data as Record<string, unknown> | undefined,
    }

    try {
      const allowed = await pending.onPermissionRequest(request)
      this.sendPermissionResponse(requestId, allowed)
    } catch (error) {
      logger.error(
        `[${serverName}] Error handling permission request:`,
        toLoggerDetail(error),
      )
      this.sendPermissionResponse(requestId, false)
    }
  }

  private sendPermissionResponse(requestId: string, allowed: boolean): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      const message: Record<string, unknown> = {
        type: 'permission_response',
        request_id: requestId,
        allowed,
      }
      if (this.selectedDeviceId) {
        message.target_device_id = this.selectedDeviceId
      }
      this.sendFrame(JSON.stringify(message))
    }
  }

  private handleToolResult(message: Record<string, unknown>): void {
    const { logger, serverName, trackEvent } = this.context
    this.lastAnswerTimedOut = false
    const toolUseId = message.tool_use_id as string
    if (!toolUseId) {
      logger.warn(`[${serverName}] Received tool_result without tool_use_id`)
      return
    }

    const pending = this.pendingCalls.get(toolUseId)
    if (!pending) {
      logger.debug(
        `[${serverName}] Received tool_result for unknown call: ${toolUseId.slice(0, 8)}`,
      )
      return
    }

    const durationMs = Date.now() - pending.startTime

    // Normalize bridge response format to match socket client format.
    // Bridge sends: { type, tool_use_id, content: [...], is_error?: boolean }
    // Socket sends: { result: { content: [...] } } or { error: { content: [...] } }
    const normalized = this.normalizeBridgeResponse(message)
    const isError = Boolean(message.is_error) || 'error' in normalized

    if (pending.isTabsContext && !this.selectedDeviceId) {
      // No extension selected: collect results from all extensions (pre-selection / backward compat)
      pending.results.push(normalized)
      // Don't resolve yet — let the timer handle collection
    } else {
      // For other tools, resolve on first result
      clearTimeout(pending.timer)
      this.pendingCalls.delete(toolUseId)

      if (isError) {
        // Extract error message for telemetry
        const errorContent = (normalized as { error?: { content?: unknown[] } })
          .error?.content
        let errorMessage = 'Unknown error'
        if (Array.isArray(errorContent)) {
          const textItem = errorContent.find(
            item => typeof item === 'object' && item !== null && 'text' in item,
          ) as { text?: string } | undefined
          if (textItem?.text) {
            errorMessage = textItem.text.slice(0, 200)
          }
        }

        logger.warn(
          `[${serverName}] Tool call error: ${pending.toolName} (${toolUseId.slice(0, 8)}) after ${durationMs}ms`,
        )
        trackEvent?.('chrome_bridge_tool_call_error', {
          tool_name: pending.toolName,
          tool_use_id: toolUseId,
          duration_ms: durationMs,
          error_message: errorMessage,
        })
      } else {
        logger.debug(
          `[${serverName}] Tool call completed: ${pending.toolName} (${toolUseId.slice(0, 8)}) in ${durationMs}ms`,
        )
        trackEvent?.('chrome_bridge_tool_call_completed', {
          tool_name: pending.toolName,
          tool_use_id: toolUseId,
          duration_ms: durationMs,
        })
      }

      pending.resolve(normalized)
    }
  }

  private normalizeBridgeResponse(
    message: Record<string, unknown>,
  ): Record<string, unknown> {
    // Already has result/error wrapper (socket format) — pass through
    if (message.result || message.error) {
      return message
    }

    // Bridge format has content at top level — wrap it
    if (message.content) {
      if (message.is_error) {
        return { error: { content: message.content } }
      }
      return { result: { content: message.content } }
    }

    return message
  }

  private mergeTabsResults(results: unknown[]): unknown {
    const mergedTabs: unknown[] = []

    for (const result of results) {
      const msg = result as Record<string, unknown>
      const resultData = msg.result as
        | { content?: Array<{ type: string; text?: string }> }
        | undefined
      const content = resultData?.content

      if (!content || !Array.isArray(content)) continue

      for (const item of content) {
        if (item.type === 'text' && item.text) {
          try {
            const parsed = JSON.parse(item.text)
            if (Array.isArray(parsed)) {
              mergedTabs.push(...parsed)
            } else if (
              parsed?.availableTabs &&
              Array.isArray(parsed.availableTabs)
            ) {
              mergedTabs.push(...parsed.availableTabs)
            }
          } catch {
            // Not JSON, skip
          }
        }
      }
    }

    if (mergedTabs.length > 0) {
      const tabListText = mergedTabs
        .map(t => {
          const tab = t as { tabId: number; title: string; url: string }
          return `  \u2022 tabId ${tab.tabId}: "${tab.title}" (${tab.url})`
        })
        .join('\n')

      return {
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ availableTabs: mergedTabs }),
            },
            {
              type: 'text',
              text: `\n\nTab Context:\n- Available tabs:\n${tabListText}`,
            },
          ],
        },
      }
    }

    // Return first result as fallback
    return results[0]
  }

  private scheduleReconnect(): void {
    const { logger, serverName, trackEvent } = this.context

    if (this.reconnectTimer) return
    if (this.identity() === 'signed_out') return

    this.reconnectAttempts++

    if (this.reconnectAttempts > 100) {
      logger.warn(
        `[${serverName}] Giving up bridge reconnection after 100 attempts`,
      )
      trackEvent?.('chrome_bridge_reconnect_exhausted', {
        total_attempts: 100,
      })
      this.reconnectAttempts = 0
      return
    }

    const delay = Math.min(2000 * 1.5 ** (this.reconnectAttempts - 1), 30_000)

    if (this.reconnectAttempts <= 10 || this.reconnectAttempts % 10 === 0) {
      logger.info(
        `[${serverName}] Bridge reconnecting in ${Math.round(delay)}ms (attempt ${this.reconnectAttempts})`,
      )
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect()
    }, delay)
  }

  private closeSocket(): void {
    this.socketUserId = undefined
    if (this.pendingPingAckTimer !== null) {
      clearTimeout(this.pendingPingAckTimer)
      this.pendingPingAckTimer = null
    }
    if (this.ws) {
      this.ws.removeAllListeners()
      this.ws.close()
      this.ws = null
    }
    this.connected = false
    this.authenticated = false
    if (this.selectedDeviceId) {
      this.previousSelectedDeviceId = this.selectedDeviceId
      this.previousSelectedLeftAt ??= Date.now()
    }
    // Clear extension selection state so reconnections start fresh
    this.selectedDeviceId = undefined
    this.discoveryComplete = false
    this.pendingPairingRequestId = undefined
    this.pairingInProgress = false
    if (this.pendingSwitchResolve) {
      this.pendingSwitchResolve(null)
      this.pendingSwitchResolve = null
    }
    if (this.pendingDiscovery) {
      clearTimeout(this.pendingDiscovery.timeout)
      this.pendingDiscovery.resolve([])
      this.pendingDiscovery = null
    }
    // Unblock any in-progress waitForPeerConnected so it doesn't hang until its timeout
    this.flushPeerConnectedWaiters(false)
  }

  /**
   * Official 325 `losePendingCalls` (#1766): fail all in-flight calls with
   * `ToolCallLostError` instead of `SocketConnectionError` so Claude checks
   * page state before repeating an action that may have already run.
   */
  public losePendingCalls(reason: string): void {
    for (const [id, pending] of this.pendingCalls) {
      this.context.trackEvent?.('chrome_bridge_tool_call_lost', {
        tool_name: `browser:${pending.toolName}`,
        tool_use_id: id,
        duration_ms: Date.now() - pending.startTime,
      })
      clearTimeout(pending.timer)
      this.pendingCalls.delete(id)
      pending.reject(new ToolCallLostError(reason))
    }
  }

  private cleanup(): void {
    this.connectEpoch++
    this.connecting = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.pendingPingAckTimer !== null) {
      clearTimeout(this.pendingPingAckTimer)
      this.pendingPingAckTimer = null
    }

    this.losePendingCalls('Bridge client disconnected')

    this.closeSocket()
    this.reconnectAttempts = 0
  }
}

export function createBridgeClient(
  context: ClaudeForChromeContext,
): BridgeClient {
  return new BridgeClient(context)
}

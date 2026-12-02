import { randomUUID } from 'crypto'
import { promises as fsPromises } from 'fs'
import { createConnection } from 'net'
import type { Socket } from 'net'
import { platform } from 'os'
import { dirname } from 'path'

import type {
  ChromeExtensionInfo,
  ClaudeForChromeContext,
  PermissionMode,
  PermissionOverrides,
} from './types.js'
import { localPlatformLabel, toLoggerDetail } from './types.js'

/** Maximum permitted single JSON frame payload over the local socket (32 MiB). */
export const MAX_SOCKET_MESSAGE_BYTES = 32 * 1024 * 1024

/** Maximum buffered unread bytes allowed before rejecting and closing the socket. */
export const MAX_SOCKET_BUFFER_BYTES = MAX_SOCKET_MESSAGE_BYTES + 64 * 1024

export class SocketConnectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SocketConnectionError'
  }
}

interface ToolRequest {
  id?: string
  method: string // "execute_tool"
  params?: {
    request_id?: string
    client_id?: string // "desktop" | "claude-code"
    tool?: string
    args?: Record<string, unknown>
  }
}

interface ToolResponse {
  id?: string
  request_id?: string
  result?: unknown
  error?: string
}

interface PendingSocketRequest {
  id: string
  resolve: (response: ToolResponse) => void
  reject: (error: Error) => void
  timeout: NodeJS.Timeout
}

interface Notification {
  method: string
  params?: Record<string, unknown>
}

type SocketMessage = ToolResponse | Notification

function isToolResponse(message: SocketMessage): message is ToolResponse {
  return 'result' in message || 'error' in message
}

function isNotification(message: SocketMessage): message is Notification {
  return 'method' in message && typeof message.method === 'string'
}

class McpSocketClient {
  private socket: Socket | null = null
  private connected = false
  private connecting = false
  private pendingRequests = new Map<string, PendingSocketRequest>()
  private requestQueue: Promise<void> = Promise.resolve()
  private notificationHandler: ((notification: Notification) => void) | null =
    null
  private responseBuffer = Buffer.alloc(0)
  private reconnectAttempts = 0
  private maxReconnectAttempts = 10
  private reconnectDelay = 1000
  private reconnectTimer: NodeJS.Timeout | null = null
  private context: ClaudeForChromeContext
  // When true, disables automatic reconnection. Used by McpSocketPool which
  // manages reconnection externally by rescanning available sockets.
  public disableAutoReconnect = false

  constructor(context: ClaudeForChromeContext) {
    this.context = context
  }

  private async connect(): Promise<void> {
    const { serverName, logger } = this.context

    if (this.connecting) {
      logger.info(
        `[${serverName}] Already connecting, skipping duplicate attempt`,
      )
      return
    }

    this.closeSocket()
    this.connecting = true

    const socketPath = this.context.getSocketPath?.() ?? this.context.socketPath
    logger.info(`[${serverName}] Attempting to connect to: ${socketPath}`)

    try {
      await this.validateSocketSecurity(socketPath)
    } catch (error) {
      this.connecting = false
      logger.info(
        `[${serverName}] Security validation failed:`,
        toLoggerDetail(error),
      )
      // Don't retry on security failures (wrong perms/owner) - those won't
      // self-resolve. Only the error handler retries on transient errors.
      return
    }

    this.socket = createConnection(socketPath)

    // Timeout the initial connection attempt - if socket file exists but native
    // host is dead, the connect can hang indefinitely
    const connectTimeout = setTimeout(() => {
      if (!this.connected) {
        logger.info(`[${serverName}] Connection attempt timed out after 5000ms`)
        this.closeSocket()
        this.scheduleReconnect()
      }
    }, 5000)

    this.socket.on('connect', () => {
      clearTimeout(connectTimeout)
      this.connected = true
      this.connecting = false
      this.reconnectAttempts = 0
      logger.info(`[${serverName}] Successfully connected to bridge server`)
    })

    this.socket.on('data', (data: Buffer) => {
      this.handleData(data)
    })

    this.socket.on('error', (error: Error & { code?: string }) => {
      clearTimeout(connectTimeout)
      logger.info(
        `[${serverName}] Socket error (code: ${error.code}):`,
        toLoggerDetail(error),
      )
      this.connected = false
      this.connecting = false
      this.responseBuffer = Buffer.alloc(0)
      this.failPendingRequests(
        new SocketConnectionError(
          `[${serverName}] Socket error: ${error.message}`,
        ),
      )

      if (
        error.code &&
        [
          'ECONNREFUSED', // Native host not listening (stale socket)
          'ECONNRESET', // Connection reset by peer
          'EPIPE', // Broken pipe (native host died mid-write)
          'ENOENT', // Socket file was deleted
          'EOPNOTSUPP', // Socket file exists but is not a valid socket
          'ECONNABORTED', // Connection aborted
        ].includes(error.code)
      ) {
        this.scheduleReconnect()
      }
    })

    this.socket.on('close', () => {
      clearTimeout(connectTimeout)
      this.connected = false
      this.connecting = false
      this.responseBuffer = Buffer.alloc(0)
      this.failPendingRequests(
        new SocketConnectionError(`[${serverName}] Socket closed`),
      )
      this.scheduleReconnect()
    })
  }

  private handleData(data: Buffer): void {
    const { serverName, logger } = this.context

    // Reject impossible header sizes before buffering/copying the incoming chunk
    if (this.responseBuffer.length === 0 && data.length >= 4) {
      const firstLength = data.readUInt32LE(0)
      if (firstLength === 0 || firstLength > MAX_SOCKET_MESSAGE_BYTES) {
        const err = new SocketConnectionError(
          `[${serverName}] Invalid socket message length: ${firstLength} (allowed: 1..${MAX_SOCKET_MESSAGE_BYTES} bytes)`,
        )
        logger.warn(err.message)
        this.responseBuffer = Buffer.alloc(0)
        this.failPendingRequests(err)
        this.closeSocket()
        this.scheduleReconnect()
        return
      }
    }

    if (this.responseBuffer.length + data.length > MAX_SOCKET_BUFFER_BYTES) {
      const err = new SocketConnectionError(
        `[${serverName}] Socket response buffer exceeded limit (${MAX_SOCKET_BUFFER_BYTES} bytes)`,
      )
      logger.warn(err.message)
      this.responseBuffer = Buffer.alloc(0)
      this.failPendingRequests(err)
      this.closeSocket()
      this.scheduleReconnect()
      return
    }

    this.responseBuffer =
      this.responseBuffer.length === 0
        ? Buffer.from(data)
        : Buffer.concat([this.responseBuffer, data])

    while (this.responseBuffer.length >= 4) {
      const length = this.responseBuffer.readUInt32LE(0)

      if (length === 0 || length > MAX_SOCKET_MESSAGE_BYTES) {
        const err = new SocketConnectionError(
          `[${serverName}] Invalid socket message length: ${length} (allowed: 1..${MAX_SOCKET_MESSAGE_BYTES} bytes)`,
        )
        logger.warn(err.message)
        this.responseBuffer = Buffer.alloc(0)
        this.failPendingRequests(err)
        this.closeSocket()
        this.scheduleReconnect()
        return
      }

      if (this.responseBuffer.length < 4 + length) {
        break
      }

      const messageBytes = this.responseBuffer.subarray(4, 4 + length)
      this.responseBuffer =
        this.responseBuffer.length === 4 + length
          ? Buffer.alloc(0)
          : Buffer.from(this.responseBuffer.subarray(4 + length))

      try {
        const message = JSON.parse(
          messageBytes.toString('utf-8'),
        ) as SocketMessage

        if (isNotification(message)) {
          logger.info(
            `[${serverName}] Received notification: ${message.method}`,
          )
          if (this.notificationHandler) {
            this.notificationHandler(message)
          }
        } else if (isToolResponse(message)) {
          logger.info(`[${serverName}] Received tool response`)
          this.handleResponse(message)
        } else {
          logger.info(`[${serverName}] Received unknown message`)
        }
      } catch (error) {
        logger.info(
          `[${serverName}] Failed to parse message:`,
          toLoggerDetail(error),
        )
      }
    }
  }

  private scheduleReconnect(): void {
    const { serverName, logger } = this.context

    if (this.disableAutoReconnect) {
      return
    }

    if (this.reconnectTimer) {
      logger.info(`[${serverName}] Reconnect already scheduled, skipping`)
      return
    }

    this.reconnectAttempts++

    // Give up after extended polling (~50 min). A new ensureConnected() call
    // from a tool request will restart the cycle if needed.
    const maxTotalAttempts = 100
    if (this.reconnectAttempts > maxTotalAttempts) {
      logger.info(
        `[${serverName}] Giving up after ${maxTotalAttempts} attempts. Will retry on next tool call.`,
      )
      this.reconnectAttempts = 0
      return
    }

    // Use aggressive backoff for first 10 attempts, then slow poll every 30s.
    const delay = Math.min(
      this.reconnectDelay * 1.5 ** (this.reconnectAttempts - 1),
      30000,
    )

    if (this.reconnectAttempts <= this.maxReconnectAttempts) {
      logger.info(
        `[${serverName}] Reconnecting in ${Math.round(delay)}ms (attempt ${
          this.reconnectAttempts
        })`,
      )
    } else if (this.reconnectAttempts % 10 === 0) {
      // Log every 10th slow-poll attempt to avoid log spam
      logger.info(
        `[${serverName}] Still polling for native host (attempt ${this.reconnectAttempts})`,
      )
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect()
    }, delay)
  }

  private failPendingRequests(error: Error): void {
    if (this.pendingRequests.size === 0) {
      return
    }
    const entries = [...this.pendingRequests.values()]
    this.pendingRequests.clear()
    for (const pending of entries) {
      clearTimeout(pending.timeout)
      pending.reject(error)
    }
  }

  private enqueueRequest<T>(task: () => Promise<T>): Promise<T> {
    const prev = this.requestQueue
    let release!: () => void
    this.requestQueue = new Promise<void>(resolve => {
      release = resolve
    })
    return prev.then(async () => {
      try {
        return await task()
      } finally {
        release()
      }
    })
  }

  private handleResponse(response: ToolResponse): void {
    const responseId =
      typeof response.id === 'string'
        ? response.id
        : typeof response.request_id === 'string'
          ? response.request_id
          : undefined

    let pending: PendingSocketRequest | undefined
    if (responseId !== undefined) {
      pending = this.pendingRequests.get(responseId)
      if (!pending) {
        this.context.logger.warn(
          `[${this.context.serverName}] Dropping tool response for unknown or expired request id: ${responseId}`,
        )
        return
      }
      this.pendingRequests.delete(responseId)
    } else {
      const oldestKey = this.pendingRequests.keys().next().value
      if (oldestKey === undefined) {
        return
      }
      pending = this.pendingRequests.get(oldestKey)
      this.pendingRequests.delete(oldestKey)
    }

    if (pending) {
      clearTimeout(pending.timeout)
      pending.resolve(response)
    }
  }

  public setNotificationHandler(
    handler: (notification: Notification) => void,
  ): void {
    this.notificationHandler = handler
  }

  public async ensureConnected(): Promise<boolean> {
    const { serverName } = this.context

    if (this.connected && this.socket) {
      return true
    }

    if (!this.socket && !this.connecting) {
      await this.connect()
    }

    // Wait for connection with timeout
    return new Promise((resolve, reject) => {
      let checkTimeoutId: NodeJS.Timeout | null = null

      const timeout = setTimeout(() => {
        if (checkTimeoutId) {
          clearTimeout(checkTimeoutId)
        }
        reject(
          new SocketConnectionError(
            `[${serverName}] Connection attempt timed out after 5000ms`,
          ),
        )
      }, 5000)

      const checkConnection = () => {
        if (this.connected) {
          clearTimeout(timeout)
          resolve(true)
        } else {
          checkTimeoutId = setTimeout(checkConnection, 500)
        }
      }
      checkConnection()
    })
  }

  private async sendRequest(
    request: ToolRequest,
    timeoutMs = 30000,
  ): Promise<ToolResponse> {
    const { serverName } = this.context

    if (!this.socket || this.socket.destroyed) {
      throw new SocketConnectionError(
        `[${serverName}] Cannot send request: not connected`,
      )
    }

    const socket = this.socket
    const requestId = request.id ?? request.params?.request_id ?? randomUUID()
    const wireRequest: ToolRequest = {
      ...request,
      id: requestId,
      params: {
        ...request.params,
        request_id: requestId,
      },
    }

    const requestJson = JSON.stringify(wireRequest)
    const requestBytes = Buffer.from(requestJson, 'utf-8')
    if (requestBytes.length > MAX_SOCKET_MESSAGE_BYTES) {
      throw new SocketConnectionError(
        `[${serverName}] Outgoing request exceeds maximum frame size (${requestBytes.length} > ${MAX_SOCKET_MESSAGE_BYTES} bytes)`,
      )
    }

    const lengthPrefix = Buffer.allocUnsafe(4)
    lengthPrefix.writeUInt32LE(requestBytes.length, 0)
    const message = Buffer.concat([lengthPrefix, requestBytes])

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(requestId)
        reject(
          new SocketConnectionError(
            `[${serverName}] Tool request timed out after ${timeoutMs}ms`,
          ),
        )
      }, timeoutMs)

      this.pendingRequests.set(requestId, {
        id: requestId,
        resolve,
        reject,
        timeout,
      })

      socket.write(message, writeErr => {
        if (writeErr) {
          const pending = this.pendingRequests.get(requestId)
          if (pending) {
            this.pendingRequests.delete(requestId)
            clearTimeout(pending.timeout)
            pending.reject(
              new SocketConnectionError(
                `[${serverName}] Failed to write tool request: ${writeErr.message}`,
              ),
            )
          }
        }
      })
    })
  }

  public async callTool(
    name: string,
    args: Record<string, unknown>,
    _permissionOverrides?: PermissionOverrides,
  ): Promise<unknown> {
    const request: ToolRequest = {
      method: 'execute_tool',
      params: {
        client_id: this.context.clientTypeId,
        tool: name,
        args,
      },
    }

    const timeoutMs = this.context.getToolCallTimeoutMs?.(name) ?? 30000
    return this.sendRequestWithRetry(request, timeoutMs)
  }

  /**
   * Send a request with automatic retry on connection errors.
   *
   * Requests are serialized via `enqueueRequest` so concurrent `callTool`
   * invocations never race on the shared socket or overwrite pending callbacks,
   * while `pendingRequests` correlates responses by request ID when echoed.
   *
   * On connection error or timeout, the native host may be a zombie (connected
   * to dead Chrome). Force reconnect to pick up a fresh native host process
   * and retry once.
   */
  private async sendRequestWithRetry(
    request: ToolRequest,
    timeoutMs = 30000,
  ): Promise<unknown> {
    return this.enqueueRequest(async () => {
      const { serverName, logger } = this.context

      try {
        return await this.sendRequest(request, timeoutMs)
      } catch (error) {
        if (!(error instanceof SocketConnectionError)) {
          throw error
        }

        logger.info(
          `[${serverName}] Connection error, forcing reconnect and retrying: ${error.message}`,
        )

        this.closeSocket()
        await this.ensureConnected()

        return await this.sendRequest(request, timeoutMs)
      }
    })
  }

  public async setPermissionMode(
    _mode: PermissionMode,
    _allowedDomains?: string[],
  ): Promise<void> {
    // No-op: permission mode is only supported over the bridge (WebSocket) transport
  }

  /**
   * Native single-socket: one local browser (this socket). No OAuth.
   * deviceId is the socket path so select_browser can match.
   */
  public async listConnectedExtensions(): Promise<
    Array<ChromeExtensionInfo & { isLocal?: boolean }>
  > {
    if (!(await this.ensureConnected().catch(() => false))) {
      return []
    }
    const socketPath = this.context.getSocketPath?.() ?? this.context.socketPath
    return [
      {
        deviceId: socketPath,
        name: 'Local Chrome',
        osPlatform: localPlatformLabel(),
        connectedAt: Date.now(),
        isLocal: true,
      },
    ]
  }

  public selectExtensionById(deviceId: string, name: string): void {
    // Single socket has nothing to switch; still notify host for UI/config.
    this.context.onExtensionPaired?.(deviceId, name)
  }

  public async switchBrowser(): Promise<
    { deviceId: string; name: string } | 'no_other_browsers' | null
  > {
    return 'no_other_browsers'
  }

  public isConnected(): boolean {
    return this.connected
  }

  private closeSocket(): void {
    if (this.socket) {
      this.socket.removeAllListeners()
      this.socket.end()
      this.socket.destroy()
      this.socket = null
    }
    this.connected = false
    this.connecting = false
    this.responseBuffer = Buffer.alloc(0)
    this.failPendingRequests(
      new SocketConnectionError(
        `[${this.context.serverName}] Socket connection closed`,
      ),
    )
  }

  private cleanup(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }

    this.closeSocket()
    this.reconnectAttempts = 0
    this.responseBuffer = Buffer.alloc(0)
  }

  public disconnect(): void {
    this.cleanup()
  }

  private async validateSocketSecurity(socketPath: string): Promise<void> {
    const { serverName, logger } = this.context
    if (platform() === 'win32') {
      return
    }
    try {
      // Validate the parent directory permissions if it's the socket directory
      // (not /tmp itself, which has mode 1777 for legacy single-socket paths)
      const dirPath = dirname(socketPath)
      const dirBasename = dirPath.split('/').pop() || ''
      const isSocketDir = dirBasename.startsWith('claude-mcp-browser-bridge-')
      if (isSocketDir) {
        try {
          const dirStats = await fsPromises.stat(dirPath)
          if (dirStats.isDirectory()) {
            const dirMode = dirStats.mode & 0o777
            if (dirMode !== 0o700) {
              throw new Error(
                `[${serverName}] Insecure socket directory permissions: ${dirMode.toString(
                  8,
                )} (expected 0700). Directory may have been tampered with.`,
              )
            }
            const currentUid = process.getuid?.()
            if (currentUid !== undefined && dirStats.uid !== currentUid) {
              throw new Error(
                `Socket directory not owned by current user (uid: ${currentUid}, dir uid: ${dirStats.uid}). ` +
                  `Potential security risk.`,
              )
            }
          }
        } catch (dirError) {
          if ((dirError as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw dirError
          }
          // Directory doesn't exist yet - native host will create it
        }
      }

      const stats = await fsPromises.stat(socketPath)

      if (!stats.isSocket()) {
        throw new Error(
          `[${serverName}] Path exists but it's not a socket: ${socketPath}`,
        )
      }

      const mode = stats.mode & 0o777
      if (mode !== 0o600) {
        throw new Error(
          `[${serverName}] Insecure socket permissions: ${mode.toString(
            8,
          )} (expected 0600). Socket may have been tampered with.`,
        )
      }

      const currentUid = process.getuid?.()
      if (currentUid !== undefined && stats.uid !== currentUid) {
        throw new Error(
          `Socket not owned by current user (uid: ${currentUid}, socket uid: ${stats.uid}). ` +
            `Potential security risk.`,
        )
      }

      logger.info(`[${serverName}] Socket security validation passed`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        logger.info(
          `[${serverName}] Socket not found, will be created by server`,
        )
        return
      }
      throw error
    }
  }
}

export function createMcpSocketClient(
  context: ClaudeForChromeContext,
): McpSocketClient {
  return new McpSocketClient(context)
}

export type { McpSocketClient }

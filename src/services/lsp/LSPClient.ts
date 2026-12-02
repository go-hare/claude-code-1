import { type ChildProcess, spawn } from 'child_process'
import type { Readable } from 'stream'
import {
  createMessageConnection,
  type MessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  Trace,
} from 'vscode-jsonrpc/node.js'
import type {
  InitializeParams,
  InitializeResult,
  ServerCapabilities,
} from 'vscode-languageserver-protocol'
import { logForDebugging, mayWriteDebugLog } from '../../utils/debug.js'
import { errorMessage } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { sleep } from '../../utils/sleep.js'
import { subprocessEnv } from '../../utils/subprocessEnv.js'

const STDERR_THROTTLE_WINDOW_MS = 100
const STDERR_THROTTLE_MAX_BYTES = 2_000_000
const STDERR_THROTTLE_CHUNK_OVERHEAD = 1_000
const STDERR_THROTTLE_BURST_BUDGET_MS = 3_000
const STDERR_THROTTLE_LOW_WATER_BYTES = STDERR_THROTTLE_MAX_BYTES / 10

function yieldNextTurn(): Promise<void> {
  if (typeof setImmediate === 'function') {
    return new Promise(resolve => setImmediate(resolve))
  }
  return sleep(0)
}

/**
 * Gold 334 `nFe` (#27): throttle/yield a child process stderr stream so a
 * language server flooding stderr (especially with debug logging on) cannot
 * starve keystrokes on the event loop.
 */
export function throttleChildStderrStream(
  stream: Readable,
  shouldYieldImmediately: () => boolean = () => false,
  canUseBurstBudget: () => boolean = () => false,
): void {
  let windowEnd = 0
  let bytesInWindow = 0
  let burstBudgetMs = STDERR_THROTTLE_BURST_BUDGET_MS
  let bursting = false
  let paused = false

  stream.on('data', (chunk: Buffer | string) => {
    if (shouldYieldImmediately()) {
      stream.pause()
      void yieldNextTurn().then(() => stream.resume())
      return
    }
    const now = performance.now()
    if (now >= windowEnd) {
      if (bytesInWindow < STDERR_THROTTLE_LOW_WATER_BYTES) {
        burstBudgetMs += STDERR_THROTTLE_WINDOW_MS
        bursting = false
      } else if (bursting && bytesInWindow <= STDERR_THROTTLE_MAX_BYTES) {
        burstBudgetMs -= STDERR_THROTTLE_WINDOW_MS
      }
      if (now - windowEnd >= STDERR_THROTTLE_WINDOW_MS) {
        burstBudgetMs += now - windowEnd
      }
      burstBudgetMs = Math.max(
        0,
        Math.min(burstBudgetMs, STDERR_THROTTLE_BURST_BUDGET_MS),
      )
      bursting &&= burstBudgetMs > 0
      windowEnd = now + STDERR_THROTTLE_WINDOW_MS
      bytesInWindow = 0
    }
    bytesInWindow += chunk.length + STDERR_THROTTLE_CHUNK_OVERHEAD
    const overLimit = bytesInWindow > STDERR_THROTTLE_MAX_BYTES
    if (!overLimit && !bursting) return
    stream.pause()
    if (paused) return
    paused = true
    let delayMs = 0
    if (overLimit) {
      delayMs = windowEnd - now
      if (canUseBurstBudget()) {
        delayMs = Math.max(0, delayMs - burstBudgetMs)
        burstBudgetMs = Math.max(0, burstBudgetMs - STDERR_THROTTLE_WINDOW_MS)
      }
      windowEnd = now + delayMs
      bursting = delayMs === 0
    }
    void (delayMs > 0 ? sleep(delayMs) : yieldNextTurn()).then(() => {
      windowEnd = Math.max(windowEnd, performance.now())
      stream.read(
        stream.readableEncoding
          ? undefined
          : Math.min(stream.readableLength, stream.readableHighWaterMark),
      )
      paused = false
      stream.resume()
    })
  })
}

/**
 * LSP client interface.
 */
export type LSPClient = {
  readonly capabilities: ServerCapabilities | undefined
  readonly isInitialized: boolean
  start: (
    command: string,
    args: string[],
    options?: {
      env?: Record<string, string>
      cwd?: string
    },
  ) => Promise<void>
  initialize: (params: InitializeParams) => Promise<InitializeResult>
  sendRequest: <TResult>(method: string, params: unknown) => Promise<TResult>
  sendNotification: (method: string, params: unknown) => Promise<void>
  onNotification: (method: string, handler: (params: unknown) => void) => void
  onRequest: <TParams, TResult>(
    method: string,
    handler: (params: TParams) => TResult | Promise<TResult>,
  ) => void
  stop: (timeoutMs?: number) => Promise<void>
}

/**
 * Create an LSP client wrapper using vscode-jsonrpc.
 * Manages communication with an LSP server process via stdio.
 *
 * @param onCrash - Called when the server process exits unexpectedly (non-zero
 *   exit code during operation, not during intentional stop). Allows the owner
 *   to propagate crash state so the server can be restarted on next use.
 */
export function createLSPClient(
  serverName: string,
  onCrash?: (error: Error) => void,
): LSPClient {
  // State variables in closure
  let process: ChildProcess | undefined
  let connection: MessageConnection | undefined
  let capabilities: ServerCapabilities | undefined
  let isInitialized = false
  let hasInitializedOnce = false
  let startFailed = false
  let startError: Error | undefined
  let isStopping = false // Track intentional shutdown to avoid spurious error logging
  let stderrListener: ((data: string) => void) | undefined
  let processErrorListener: ((error: Error) => void) | undefined
  let processExitListener:
    | ((code: number | null, signal: NodeJS.Signals | null) => void)
    | undefined
  let stdinErrorListener: ((error: Error) => void) | undefined
  // Queue handlers registered before connection ready (lazy initialization support)
  const pendingHandlers: Array<{
    method: string
    handler: (params: unknown) => void
  }> = []
  const pendingRequestHandlers: Array<{
    method: string
    handler: (params: unknown) => unknown | Promise<unknown>
  }> = []

  function checkStartFailed(): void {
    if (startFailed) {
      throw startError || new Error(`LSP server ${serverName} failed to start`)
    }
  }

  function disposeConnectionSafe(conn: MessageConnection | undefined): void {
    if (!conn) return
    try {
      conn.dispose()
    } catch (error) {
      logForDebugging(
        `Connection disposal failed for ${serverName}: ${errorMessage(error)}`,
      )
    }
  }

  function cleanupChildProcess(
    child: ChildProcess,
    conn: MessageConnection | undefined,
  ): void {
    disposeConnectionSafe(conn)
    if (child === process) {
      if (processErrorListener) {
        child.removeListener('error', processErrorListener)
      }
      if (processExitListener) {
        child.removeListener('exit', processExitListener)
      }
      if (child.stdin && stdinErrorListener) {
        child.stdin.removeListener('error', stdinErrorListener)
      }
      if (child.stderr && stderrListener) {
        child.stderr.removeListener('data', stderrListener)
      }
      processErrorListener = undefined
      processExitListener = undefined
      stdinErrorListener = undefined
      stderrListener = undefined
    }
    if (
      typeof child.exitCode === 'number' ||
      typeof child.signalCode === 'string'
    ) {
      return
    }
    try {
      child.kill()
    } catch (error) {
      logForDebugging(
        `Process kill failed for ${serverName} (may already be dead): ${errorMessage(error)}`,
      )
    }
  }

  return {
    get capabilities(): ServerCapabilities | undefined {
      return capabilities
    },

    get isInitialized(): boolean {
      return isInitialized
    },

    async start(
      command: string,
      args: string[],
      options?: {
        env?: Record<string, string>
        cwd?: string
      },
    ): Promise<void> {
      startFailed = false
      startError = undefined
      isInitialized = false
      hasInitializedOnce = false
      isStopping = false
      try {
        // 1. Spawn LSP server process
        process = spawn(command, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...subprocessEnv(), ...options?.env },
          cwd: options?.cwd,
          // Prevent visible console window on Windows (no-op on other platforms)
          windowsHide: true,
        })

        if (!process.stdout || !process.stdin) {
          throw new Error('LSP server process stdio not available')
        }

        // 1.5. Wait for process to successfully spawn before using streams
        // This is CRITICAL: spawn() returns immediately, but the 'error' event
        // (e.g., ENOENT for command not found) fires asynchronously.
        // If we use the streams before confirming spawn succeeded, we get
        // unhandled promise rejections when writes fail on invalid streams.
        const spawnedProcess = process // Capture for closure
        await new Promise<void>((resolve, reject) => {
          const onSpawn = (): void => {
            cleanup()
            resolve()
          }
          const onError = (error: Error): void => {
            cleanup()
            reject(error)
          }
          const cleanup = (): void => {
            spawnedProcess.removeListener('spawn', onSpawn)
            spawnedProcess.removeListener('error', onError)
          }
          spawnedProcess.once('spawn', onSpawn)
          spawnedProcess.once('error', onError)
        })

        // Capture stderr for server diagnostics and errors, with gold 334 nFe
        // flood throttling so debug logging never starves keystrokes (#27).
        if (process.stderr) {
          stderrListener = (data: string) => {
            const output = data.trim()
            if (output) {
              logForDebugging(`[LSP SERVER ${serverName}] ${output}`)
            }
          }
          process.stderr.setEncoding('utf8').on('data', stderrListener)
          throttleChildStderrStream(
            process.stderr,
            () => process === spawnedProcess && mayWriteDebugLog(),
            () => process === spawnedProcess,
          )
        }

        // Handle process errors (after successful spawn, e.g., crash during operation)
        processErrorListener = error => {
          if (process !== spawnedProcess) return
          if (!isStopping) {
            startFailed = true
            startError = error
            logError(
              new Error(
                `LSP server ${serverName} failed to start: ${error.message}`,
              ),
            )
          }
        }
        process.on('error', processErrorListener)

        // Gold 334 #204: fail pending initialize/requests immediately when the
        // server exits during startup (even with exit code 0) or crashes later.
        processExitListener = (code, signal) => {
          if (process !== spawnedProcess) return
          const unexpectedExit =
            code === null ? signal !== null : code !== 0 || !hasInitializedOnce
          if (unexpectedExit && !isStopping) {
            isInitialized = false
            const exitDetail =
              code === null ? `killed by signal ${signal}` : `exit code ${code}`
            const message =
              code === 0
                ? `LSP server ${serverName} exited with code 0 before it finished starting`
                : `LSP server ${serverName} crashed with ${exitDetail}`
            const crashError = new Error(message)
            logError(crashError)
            startFailed = true
            startError = crashError
            cleanupChildProcess(spawnedProcess, connection)
            process = undefined
            connection = undefined
            onCrash?.(crashError)
          }
        }
        process.on('exit', processExitListener)

        // Handle stdin stream errors to prevent unhandled promise rejections
        // when the LSP server process exits before we finish writing
        stdinErrorListener = (error: Error) => {
          if (!isStopping) {
            logForDebugging(
              `LSP server ${serverName} stdin error: ${error.message}`,
            )
          }
          // Error is logged but not thrown - the connection error handler will catch this
        }
        process.stdin.on('error', stdinErrorListener)

        // 2. Create JSON-RPC connection
        const reader = new StreamMessageReader(process.stdout)
        const writer = new StreamMessageWriter(process.stdin)
        connection = createMessageConnection(reader, writer)

        // 2.5. Register error/close handlers BEFORE listen() to catch all errors
        // This prevents unhandled promise rejections when the server crashes or closes unexpectedly
        connection.onError(([error, _message, _code]) => {
          // Only log if not intentionally stopping (avoid spurious errors during shutdown)
          if (!isStopping && process === spawnedProcess) {
            startFailed = true
            startError = error
            logError(
              new Error(
                `LSP server ${serverName} connection error: ${error.message}`,
              ),
            )
          }
        })

        connection.onClose(() => {
          // Only treat as error if not intentionally stopping
          if (!isStopping && process === spawnedProcess) {
            isInitialized = false
            // Don't set startFailed here - the connection may close after graceful shutdown
            logForDebugging(`LSP server ${serverName} connection closed`)
          }
        })

        // 3. Start listening for messages
        connection.listen()

        // 3.5. Enable protocol tracing for debugging
        // Note: trace() sends a $/setTrace notification which can fail if the server
        // process has already exited. We catch and log the error rather than letting
        // it become an unhandled promise rejection.
        connection
          .trace(Trace.Verbose, {
            log: (message: string) => {
              logForDebugging(`[LSP PROTOCOL ${serverName}] ${message}`)
            },
          })
          .catch((error: Error) => {
            logForDebugging(
              `Failed to enable tracing for ${serverName}: ${error.message}`,
            )
          })

        // 4. Apply any queued notification handlers
        for (const { method, handler } of pendingHandlers) {
          connection.onNotification(method, handler)
          logForDebugging(
            `Applied queued notification handler for ${serverName}.${method}`,
          )
        }
        pendingHandlers.length = 0 // Clear the queue

        // 5. Apply any queued request handlers
        for (const { method, handler } of pendingRequestHandlers) {
          connection.onRequest(method, handler)
          logForDebugging(
            `Applied queued request handler for ${serverName}.${method}`,
          )
        }
        pendingRequestHandlers.length = 0 // Clear the queue

        logForDebugging(`LSP client started for ${serverName}`)
      } catch (error) {
        const err = error as Error
        logError(
          new Error(`LSP server ${serverName} failed to start: ${err.message}`),
        )
        throw error
      }
    },

    async initialize(params: InitializeParams): Promise<InitializeResult> {
      if (!connection) {
        throw new Error('LSP client not started')
      }

      checkStartFailed()
      const conn = connection

      try {
        const result: InitializeResult = await conn.sendRequest(
          'initialize',
          params,
        )

        capabilities = result.capabilities

        // Send initialized notification
        await conn.sendNotification('initialized', {})

        checkStartFailed()
        if (connection !== conn) {
          throw new Error('LSP server stopped during initialize')
        }

        isInitialized = true
        hasInitializedOnce = true
        logForDebugging(`LSP server ${serverName} initialized`)

        return result
      } catch (error) {
        const err = error as Error
        logError(
          new Error(
            `LSP server ${serverName} initialize failed: ${err.message}`,
          ),
        )
        throw (startFailed && startError) || error
      }
    },

    async sendRequest<TResult>(
      method: string,
      params: unknown,
    ): Promise<TResult> {
      if (!connection) {
        throw new Error('LSP client not started')
      }

      checkStartFailed()

      if (!isInitialized) {
        throw new Error('LSP server not initialized')
      }

      try {
        return await connection.sendRequest(method, params)
      } catch (error) {
        const err = error as Error
        logError(
          new Error(
            `LSP server ${serverName} request ${method} failed: ${err.message}`,
          ),
        )
        throw error
      }
    },

    async sendNotification(method: string, params: unknown): Promise<void> {
      if (!connection) {
        throw new Error('LSP client not started')
      }

      checkStartFailed()

      try {
        await connection.sendNotification(method, params)
      } catch (error) {
        const err = error as Error
        logError(
          new Error(
            `LSP server ${serverName} notification ${method} failed: ${err.message}`,
          ),
        )
        // Don't re-throw for notifications - they're fire-and-forget
        logForDebugging(`Notification ${method} failed but continuing`)
      }
    },

    onNotification(method: string, handler: (params: unknown) => void): void {
      if (!connection) {
        // Queue handler for application when connection is ready (lazy initialization)
        pendingHandlers.push({ method, handler })
        logForDebugging(
          `Queued notification handler for ${serverName}.${method} (connection not ready)`,
        )
        return
      }

      checkStartFailed()

      connection.onNotification(method, handler)
    },

    onRequest<TParams, TResult>(
      method: string,
      handler: (params: TParams) => TResult | Promise<TResult>,
    ): void {
      if (!connection) {
        // Queue handler for application when connection is ready (lazy initialization)
        pendingRequestHandlers.push({
          method,
          handler: handler as (params: unknown) => unknown | Promise<unknown>,
        })
        logForDebugging(
          `Queued request handler for ${serverName}.${method} (connection not ready)`,
        )
        return
      }

      checkStartFailed()

      connection.onRequest(method, handler)
    },

    async stop(timeoutMs?: number): Promise<void> {
      let shutdownError: Error | undefined

      // Mark as stopping to prevent error handlers from logging spurious errors
      isStopping = true
      const proc = process
      const conn = connection
      let exitSent = false

      try {
        if (conn) {
          const shutdownTask = (async () => {
            let reqErr: unknown
            try {
              await conn.sendRequest('shutdown', {})
            } catch (err) {
              reqErr = err
            }
            try {
              exitSent = true
              await conn.sendNotification('exit', {})
            } catch (err) {
              throw reqErr ?? err
            }
            if (reqErr !== undefined) throw reqErr
          })()
          shutdownTask.catch(() => {})
          if (timeoutMs !== undefined) {
            let timer: ReturnType<typeof setTimeout>
            await Promise.race([
              shutdownTask,
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      new Error(
                        `LSP server '${serverName}' timed out after ${timeoutMs}ms during shutdown`,
                      ),
                    ),
                  timeoutMs,
                )
              }),
            ]).finally(() => clearTimeout(timer!))
          } else {
            await shutdownTask
          }
        }
      } catch (error) {
        const err = error as Error
        logError(
          new Error(`LSP server ${serverName} stop failed: ${err.message}`),
        )
        shutdownError = err
        if (!exitSent) {
          try {
            conn?.sendNotification('exit', {}).catch(() => {})
          } catch {
            // ignore
          }
        }
      } finally {
        const isCurrentProc = process === proc
        if (proc) {
          cleanupChildProcess(proc, conn)
        } else if (conn) {
          disposeConnectionSafe(conn)
        }
        if (process === proc) {
          process = undefined
        }
        if (connection === conn) {
          connection = undefined
        }
        if (isCurrentProc) {
          isInitialized = false
          capabilities = undefined
          isStopping = false // Reset for potential restart
          if (shutdownError) {
            startFailed = true
            startError = shutdownError
          }
        }

        logForDebugging(`LSP client stopped for ${serverName}`)
      }

      // Re-throw shutdown error after cleanup is complete
      if (shutdownError) {
        throw shutdownError
      }
    },
  }
}

import * as path from 'path'
import { pathToFileURL } from 'url'
import type { InitializeParams } from 'vscode-languageserver-protocol'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import { getCwd } from '../../utils/cwd.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage, getErrnoCode } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import {
  getActiveSessionFromAls,
  getBootstrapSession,
  RootSessionSlot,
  runWithSession,
} from '../../utils/sessionHost.js'
import { sleep } from '../../utils/sleep.js'
import type { createLSPClient as createLSPClientType } from './LSPClient.js'
import type { LspServerState, ScopedLspServerConfig } from './types.js'

function sanitizeLspLabel(text: string): string {
  // Strip control / bidi characters for safe terminal rendering
  return text.replace(/[\p{Cc}\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, '')
}

/**
 * Official 2.1.323 #1974 (`nMo`): format an actionable warning naming the
 * language server and what to check when it cannot start.
 */
export function formatLspServerStartFailureWarning(
  serverName: string,
  command: string,
  error: unknown,
  opts?: { isNonInteractive?: boolean; startupTimeoutMs?: number },
): string {
  const heading = `Language server "${sanitizeLspLabel(serverName)}" couldn't start`
  const hasWhitespace = /\s/.test(command)
  const programLabel = hasWhitespace
    ? 'its program'
    : `its program "${sanitizeLspLabel(path.basename(command))}"`
  const isNonInteractive =
    opts?.isNonInteractive ?? getIsNonInteractiveSession()
  const disableHint =
    "If you don't need it, disable the plugin that provides it."

  if (opts?.startupTimeoutMs !== undefined) {
    return `${heading}: it timed out, with no answer within ${opts.startupTimeoutMs}ms. If it needs longer, raise startupTimeout in the plugin's LSP config. ${disableHint}`
  }

  switch (getErrnoCode(error)) {
    case 'ENOENT':
      if (hasWhitespace) {
        return `${heading}: ${programLabel} wasn't found. Check that it's installed at the path the plugin gives, and that any arguments are in "args", not in "command". ${disableHint}`
      }
      if (path.basename(command) === command) {
        return `${heading}: ${programLabel} wasn't found. Check that it's installed and on your PATH. ${disableHint}`
      }
      return `${heading}: ${programLabel} wasn't found. Check that it's installed at the path the plugin gives. ${disableHint}`
    case 'EACCES':
    case 'EPERM':
      return `${heading}: ${programLabel} can't be run. Check that the file is executable and that you have permission to run it. ${disableHint}`
    default:
      return isNonInteractive
        ? `${heading}. Start claude --debug in a terminal and have Claude work on a file that server handles. The debug log may have the reason.`
        : `${heading}. The Errors tab in /plugin may have the reason.`
  }
}

type LspStartFailureWarningListener = (
  serverName: string,
  warning: string,
) => void

const lspStartFailureWarningListenersSlot = new RootSessionSlot<
  Set<LspStartFailureWarningListener>
>(() => new Set())

function getLspStartFailureWarningListeners(): Set<LspStartFailureWarningListener> {
  return lspStartFailureWarningListenersSlot.of(getBootstrapSession())
}

/**
 * Subscribe to immediate LSP server start failure warnings (#1974) so UI /
 * notification hosts can display them right away.
 */
export function subscribeLspStartFailureWarnings(
  listener: LspStartFailureWarningListener,
): () => void {
  const listeners = getLspStartFailureWarningListeners()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function emitLspStartFailureWarning(
  serverName: string,
  command: string,
  error: unknown,
  startupTimeoutMs?: number,
): string {
  const warning = formatLspServerStartFailureWarning(
    serverName,
    command,
    error,
    { startupTimeoutMs },
  )
  for (const listener of getLspStartFailureWarningListeners()) {
    try {
      listener(serverName, warning)
    } catch {
      /* listener isolation */
    }
  }
  if (
    getIsNonInteractiveSession() &&
    process.env.CLAUDE_CODE_SESSION_KIND !== 'bg'
  ) {
    try {
      process.stderr.write(`${warning}\n`)
    } catch {
      /* ignore broken pipe */
    }
  }
  return warning
}

/**
 * LSP error code for "content modified" - indicates the server's state changed
 * during request processing (e.g., rust-analyzer still indexing the project).
 * This is a transient error that can be retried.
 */
const LSP_ERROR_CONTENT_MODIFIED = -32801

/**
 * Maximum number of retries for transient LSP errors like "content modified".
 */
const MAX_RETRIES_FOR_TRANSIENT_ERRORS = 3

/**
 * Base delay in milliseconds for exponential backoff on transient errors.
 * Actual delays: 500ms, 1000ms, 2000ms
 */
const RETRY_BASE_DELAY_MS = 500
/** Gold 334 `RZn`: default request & silent-server startup wait timeout (60s, #204). */
export const DEFAULT_LSP_REQUEST_TIMEOUT_MS = 60_000
/** Gold 334 `KTs`: default graceful shutdown timeout (60s). */
const DEFAULT_LSP_SHUTDOWN_TIMEOUT_MS = 60_000
/** Gold 334 `vZn`: fast shutdown timeout when aborting a starting/failed server (1s). */
const FAST_SHUTDOWN_TIMEOUT_MS = 1_000
/** Max cap for explicit startupTimeout (same as gold `Zd` = 600s). */
const MAX_STARTUP_TIMEOUT_MS = 600_000
/**
 * LSP server instance interface returned by createLSPServerInstance.
 * Manages the lifecycle of a single LSP server with state tracking and health monitoring.
 */
export type LSPServerInstance = {
  /** Unique server identifier */
  readonly name: string
  /** Server configuration */
  readonly config: ScopedLspServerConfig
  /** Current server state */
  readonly state: LspServerState
  /** When the server was last started */
  readonly startTime: Date | undefined
  /** Last error encountered */
  readonly lastError: Error | undefined
  /** Official 2.1.323 #1974: actionable startup failure warning emitted once per server */
  readonly lastStartWarning?: string | undefined
  /** Number of times restart() has been called */
  readonly restartCount: number
  /** Start the server and initialize it */
  start(): Promise<void>
  /** Stop the server gracefully */
  stop(): Promise<void>
  /** Manually restart the server (stop then start) */
  restart(): Promise<void>
  /** Check if server is healthy and ready for requests */
  isHealthy(): boolean
  /** Send an LSP request to the server */
  sendRequest<T>(method: string, params: unknown): Promise<T>
  /** Send an LSP notification to the server (fire-and-forget) */
  sendNotification(method: string, params: unknown): Promise<void>
  /** Register a handler for LSP notifications */
  onNotification(method: string, handler: (params: unknown) => void): void
  /** Register a handler for LSP requests from the server */
  onRequest<TParams, TResult>(
    method: string,
    handler: (params: TParams) => TResult | Promise<TResult>,
  ): void
}

/**
 * Creates and manages a single LSP server instance.
 *
 * Uses factory function pattern with closures for state encapsulation (avoiding classes).
 * Provides state tracking, health monitoring, and request forwarding for an LSP server.
 * Supports manual restart with configurable retry limits.
 *
 * State machine transitions:
 * - stopped → starting → running
 * - running → stopping → stopped
 * - any → error (on failure)
 * - error → starting (on retry)
 *
 * @param name - Unique identifier for this server instance
 * @param config - Server configuration including command, args, and limits
 * @returns LSP server instance with lifecycle management methods
 *
 * @example
 * const instance = createLSPServerInstance('my-server', config)
 * await instance.start()
 * const result = await instance.sendRequest('textDocument/definition', params)
 * await instance.stop()
 */
export function createLSPServerInstance(
  name: string,
  config: ScopedLspServerConfig,
): LSPServerInstance {
  // Private state encapsulated via closures. Lazy-require LSPClient so
  // vscode-jsonrpc (~129KB) only loads when an LSP server is actually
  // instantiated, not when the static import chain reaches this module.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createLSPClient } = require('./LSPClient.js') as {
    createLSPClient: typeof createLSPClientType
  }
  let state: LspServerState = 'stopped'
  let startTime: Date | undefined
  let lastError: Error | undefined
  let lastStartWarning: string | undefined
  let warnedStartFailure = false
  let restartCount = 0
  let crashRecoveryCount = 0
  let maxRecoveryLogged = false
  let inFlightStart: Promise<void> | undefined
  let stoppedWhileStarting = false
  let cleanupPromise: Promise<void> | undefined
  let startBeganAt = 0
  const startupTimeoutMs =
    config.startupTimeout === undefined
      ? undefined
      : Math.min(config.startupTimeout, MAX_STARTUP_TIMEOUT_MS)
  const startupTimeoutMessage = `LSP server '${name}' timed out after ${startupTimeoutMs}ms during initialization. If it needs longer, raise startupTimeout in the plugin's LSP config.`
  const requestTimeoutMs =
    config.requestTimeout ?? DEFAULT_LSP_REQUEST_TIMEOUT_MS
  const stillStartingMessage = `LSP server '${name}' is still starting. It did not answer within ${requestTimeoutMs}ms. Try again later, or run /reload-plugins.`
  const fastShutdownTimeoutMs = Math.min(
    config.shutdownTimeout ?? FAST_SHUTDOWN_TIMEOUT_MS,
    FAST_SHUTDOWN_TIMEOUT_MS,
  )
  // Propagate crash state so ensureServerStarted can restart on next use.
  // Without this, state stays 'running' after crash and the server is never
  // restarted (zombie state).
  const client = createLSPClient(name, error => {
    state = 'error'
    lastError = error
    crashRecoveryCount++
  })

  function waitWithStartBudget(promise: Promise<void>): Promise<void> {
    const elapsed =
      startupTimeoutMs === undefined ? performance.now() - startBeganAt : 0
    if (elapsed >= requestTimeoutMs) {
      return Promise.reject(new Error(stillStartingMessage))
    }
    return withTimeout(
      promise,
      requestTimeoutMs - elapsed,
      stillStartingMessage,
    )
  }

  /**
   * Starts the LSP server and initializes it with workspace information.
   * Gold 334 `tt` / `st` / `yt` (#204):
   * - If the server exits during startup, fails immediately.
   * - If the server stays silent with no `startupTimeout` configured, the call
   *   gives up after `requestTimeout` (60s by default) instead of hanging forever.
   *
   * @throws {Error} If server fails to start or initialize
   */
  async function start(): Promise<void> {
    while (inFlightStart) {
      if (state === 'starting') {
        return waitWithStartBudget(inFlightStart)
      }
      await inFlightStart.catch(() => {})
    }
    if (state === 'running') {
      return
    }
    startBeganAt = performance.now()
    inFlightStart = startImpl().finally(() => {
      inFlightStart = undefined
    })
    if (startupTimeoutMs !== undefined) {
      return inFlightStart
    }
    return waitWithStartBudget(inFlightStart)
  }

  async function startImpl(): Promise<void> {
    if (
      state === 'error' &&
      crashRecoveryCount > 0 &&
      config.restartOnCrash === false
    ) {
      throw (
        lastError ??
        new Error(`LSP server '${name}' crashed (restartOnCrash is false)`)
      )
    }

    // Cap crash-recovery attempts so a persistently crashing server doesn't
    // spawn unbounded child processes on every incoming request.
    const maxRestarts = config.maxRestarts ?? 3
    if (state === 'error' && crashRecoveryCount > maxRestarts) {
      if (!maxRecoveryLogged) {
        maxRecoveryLogged = true
        const error = new Error(
          `LSP server '${name}' exceeded max crash recovery attempts (${maxRestarts})` +
            (lastError ? `; last crash: ${lastError.message}` : ''),
        )
        lastError = error
        logError(error)
      }
      throw (
        lastError ??
        new Error(
          `LSP server '${name}' exceeded max crash recovery attempts (${maxRestarts})`,
        )
      )
    }

    let initPromise: Promise<unknown> | undefined
    try {
      state = 'starting'
      stoppedWhileStarting = false
      logForDebugging(`Starting LSP server instance: ${name}`)

      // Start the client
      await client.start(config.command, config.args || [], {
        env: config.env,
        cwd: config.workspaceFolder,
      })

      // Initialize with workspace info
      const workspaceFolder = config.workspaceFolder || getCwd()
      const workspaceUri = pathToFileURL(workspaceFolder).href

      const initParams: InitializeParams = {
        processId: process.pid,

        // Pass server-specific initialization options from plugin config
        // Required by vue-language-server, optional for others
        // Provide empty object as default to avoid undefined errors in servers
        // that expect this field to exist
        initializationOptions: config.initializationOptions ?? {},

        // Modern approach (LSP 3.16+) - required for Pyright, gopls
        workspaceFolders: [
          {
            uri: workspaceUri,
            name: path.basename(workspaceFolder),
          },
        ],

        // Deprecated fields - some servers still need these for proper URI resolution
        rootPath: workspaceFolder, // Deprecated in LSP 3.8 but needed by some servers
        rootUri: workspaceUri, // Deprecated in LSP 3.16 but needed by typescript-language-server for goToDefinition

        // Client capabilities - declare what features we support
        capabilities: {
          workspace: {
            // Don't claim to support workspace/configuration since we don't implement it
            // This prevents servers from requesting config we can't provide
            configuration: false,
            // Don't claim to support workspace folders changes since we don't handle
            // workspace/didChangeWorkspaceFolders notifications
            workspaceFolders: false,
          },
          textDocument: {
            synchronization: {
              dynamicRegistration: false,
              willSave: false,
              willSaveWaitUntil: false,
              didSave: true,
            },
            publishDiagnostics: {
              relatedInformation: true,
              tagSupport: {
                valueSet: [1, 2], // Unnecessary (1), Deprecated (2)
              },
              versionSupport: false,
              codeDescriptionSupport: true,
              dataSupport: false,
            },
            hover: {
              dynamicRegistration: false,
              contentFormat: ['markdown', 'plaintext'],
            },
            definition: {
              dynamicRegistration: false,
              linkSupport: true,
            },
            references: {
              dynamicRegistration: false,
            },
            documentSymbol: {
              dynamicRegistration: false,
              hierarchicalDocumentSymbolSupport: true,
            },
            callHierarchy: {
              dynamicRegistration: false,
            },
          },
          general: {
            positionEncodings: ['utf-16'],
          },
        },
      }

      initPromise = client.initialize(initParams)
      if (startupTimeoutMs !== undefined) {
        await withTimeout(initPromise, startupTimeoutMs, startupTimeoutMessage)
      } else {
        await initPromise
      }

      if (state !== 'starting') {
        throw lastError ?? new Error('LSP server crashed during startup')
      }

      state = 'running'
      startTime = new Date()
      crashRecoveryCount = 0
      maxRecoveryLogged = false
      lastStartWarning = undefined
      logForDebugging(`LSP server instance started: ${name}`)
    } catch (error) {
      // Prevent unhandled rejection from abandoned initialize promise
      initPromise?.catch(() => {})
      if (stoppedWhileStarting) {
        throw new Error(`LSP server '${name}' was stopped while starting`)
      }
      // Clean up the spawned child process on timeout/error
      cleanupPromise = client.stop(fastShutdownTimeoutMs).catch(() => {})
      state = 'error'
      lastError = error as Error
      const timedOut = errorMessage(error) === startupTimeoutMessage
      if (!warnedStartFailure) {
        warnedStartFailure = true
        lastStartWarning = emitLspStartFailureWarning(
          name,
          config.command,
          error,
          timedOut ? startupTimeoutMs : undefined,
        )
      }
      if (timedOut) {
        crashRecoveryCount++
      }
      logError(error)
      throw error
    }
  }

  /**
   * Stops the LSP server gracefully.
   *
   * If already stopped or stopping, returns immediately.
   * On failure, sets state to 'error', logs for monitoring, and throws.
   *
   * @throws {Error} If server fails to stop
   */
  async function stop(): Promise<void> {
    if (state === 'stopped' || state === 'stopping') {
      return
    }
    const wasStarting = state === 'starting'
    stoppedWhileStarting = wasStarting

    try {
      state = 'stopping'
      if (cleanupPromise) {
        await cleanupPromise
      }
      await client.stop(
        wasStarting
          ? fastShutdownTimeoutMs
          : (config.shutdownTimeout ?? DEFAULT_LSP_SHUTDOWN_TIMEOUT_MS),
      )
      state = 'stopped'
      logForDebugging(`LSP server instance stopped: ${name}`)
    } catch (error) {
      if (wasStarting) {
        state = 'stopped'
        return
      }
      state = 'error'
      lastError = error as Error
      logError(error)
      throw error
    }
  }

  /**
   * Manually restarts the server by stopping and starting it.
   *
   * Increments restartCount and enforces maxRestarts limit.
   * Note: This is NOT automatic - must be called explicitly.
   *
   * @throws {Error} If stop or start fails, or if restartCount exceeds config.maxRestarts (default: 3)
   */
  async function restart(): Promise<void> {
    try {
      await stop()
    } catch (error) {
      const stopError = new Error(
        `Failed to stop LSP server '${name}' during restart: ${errorMessage(error)}`,
      )
      logError(stopError)
      throw stopError
    }

    restartCount++

    const maxRestarts = config.maxRestarts ?? 3
    if (restartCount > maxRestarts) {
      const error = new Error(
        `Max restart attempts (${maxRestarts}) exceeded for server '${name}'`,
      )
      logError(error)
      throw error
    }

    try {
      await start()
    } catch (error) {
      const startError = new Error(
        `Failed to start LSP server '${name}' during restart (attempt ${restartCount}/${maxRestarts}): ${errorMessage(error)}`,
      )
      logError(startError)
      throw startError
    }
  }

  /**
   * Checks if the server is healthy and ready to handle requests.
   *
   * @returns true if state is 'running' AND the client has completed initialization
   */
  function isHealthy(): boolean {
    return state === 'running' && client.isInitialized
  }

  /**
   * Sends an LSP request to the server with retry logic for transient errors.
   *
   * Checks server health before sending and wraps errors with context.
   * Automatically retries on "content modified" errors (code -32801) which occur
   * when servers like rust-analyzer are still indexing. This is expected LSP behavior
   * and clients should retry silently per the LSP specification.
   *
   * @param method - LSP method name (e.g., 'textDocument/definition')
   * @param params - Method-specific parameters
   * @returns The server's response
   * @throws {Error} If server is not healthy or request fails after all retries
   */
  async function sendRequest<T>(method: string, params: unknown): Promise<T> {
    if (!isHealthy()) {
      const error = new Error(
        `Cannot send request to LSP server '${name}': server is ${state}` +
          `${lastError ? `, last error: ${lastError.message}` : ''}`,
      )
      logError(error)
      throw error
    }

    let lastAttemptError: Error | undefined
    const timeoutMessage = `no response after ${requestTimeoutMs}ms`

    for (
      let attempt = 0;
      attempt <= MAX_RETRIES_FOR_TRANSIENT_ERRORS;
      attempt++
    ) {
      try {
        return await withTimeout(
          client.sendRequest<T>(method, params),
          requestTimeoutMs,
          timeoutMessage,
        )
      } catch (error) {
        lastAttemptError = error as Error

        // Check if this is a transient "content modified" error that we should retry
        // This commonly happens with rust-analyzer during initial project indexing.
        // We use duck typing instead of instanceof because there may be multiple
        // versions of vscode-jsonrpc in the dependency tree (8.2.0 vs 8.2.1).
        const errorCode = (error as { code?: number }).code
        const isContentModifiedError =
          typeof errorCode === 'number' &&
          errorCode === LSP_ERROR_CONTENT_MODIFIED

        if (
          isContentModifiedError &&
          attempt < MAX_RETRIES_FOR_TRANSIENT_ERRORS
        ) {
          const delay = RETRY_BASE_DELAY_MS * 2 ** attempt
          logForDebugging(
            `LSP request '${method}' to '${name}' got ContentModified error, ` +
              `retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES_FOR_TRANSIENT_ERRORS})…`,
          )
          await sleep(delay)
          continue
        }

        // Non-retryable error or max retries exceeded
        break
      }
    }

    // All retries failed or non-retryable error
    const requestError = new Error(
      `LSP request '${method}' failed for server '${name}': ${lastAttemptError?.message ?? 'unknown error'}`,
    )
    logError(requestError)
    throw requestError
  }

  /**
   * Send a notification to the LSP server (fire-and-forget).
   * Used for file synchronization (didOpen, didChange, didClose).
   */
  async function sendNotification(
    method: string,
    params: unknown,
  ): Promise<void> {
    if (!isHealthy()) {
      const error = new Error(
        `Cannot send notification to LSP server '${name}': server is ${state}`,
      )
      logError(error)
      throw error
    }

    try {
      await client.sendNotification(method, params)
    } catch (error) {
      const notificationError = new Error(
        `LSP notification '${method}' failed for server '${name}': ${errorMessage(error)}`,
      )
      logError(notificationError)
      throw notificationError
    }
  }

  /**
   * Registers a handler for LSP notifications from the server.
   *
   * @param method - LSP notification method (e.g., 'window/logMessage')
   * @param handler - Callback function to handle the notification
   */
  function onNotification(
    method: string,
    handler: (params: unknown) => void,
  ): void {
    const capturedSession = getActiveSessionFromAls()
    client.onNotification(method, params => {
      if (
        capturedSession !== undefined &&
        getActiveSessionFromAls() !== capturedSession
      ) {
        runWithSession(capturedSession, () => handler(params))
        return
      }
      handler(params)
    })
  }

  /**
   * Registers a handler for LSP requests from the server.
   *
   * Some LSP servers send requests TO the client (reverse direction).
   * This allows registering handlers for such requests.
   *
   * @param method - LSP request method (e.g., 'workspace/configuration')
   * @param handler - Callback function to handle the request and return a response
   */
  function onRequest<TParams, TResult>(
    method: string,
    handler: (params: TParams) => TResult | Promise<TResult>,
  ): void {
    const capturedSession = getActiveSessionFromAls()
    client.onRequest(method, (params: TParams) => {
      if (
        capturedSession !== undefined &&
        getActiveSessionFromAls() !== capturedSession
      ) {
        return runWithSession(capturedSession, () => handler(params))
      }
      return handler(params)
    })
  }

  // Return public API
  return {
    name,
    config,
    get state() {
      return state
    },
    get startTime() {
      return startTime
    },
    get lastError() {
      return lastError
    },
    get lastStartWarning() {
      return lastStartWarning
    },
    get restartCount() {
      return restartCount
    },
    start,
    stop,
    restart,
    isHealthy,
    sendRequest,
    sendNotification,
    onNotification,
    onRequest,
  }
}

/**
 * Race a promise against a timeout. Cleans up the timer regardless of outcome
 * to avoid unhandled rejections from orphaned setTimeout callbacks.
 */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout((rej, msg) => rej(new Error(msg)), ms, reject, message)
  })
  return Promise.race([promise, timeoutPromise]).finally(() =>
    clearTimeout(timer!),
  )
}

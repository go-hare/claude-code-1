import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { feature } from 'bun:bundle'
import {
  createFetchWithInit,
  SSEClientTransport,
  type SSEClientTransportOptions,
  StreamableHTTPClientTransport,
  type StreamableHTTPClientTransportOptions,
  type FetchLike,
  type Transport,
} from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import {
  isMcpCcrProxyServerConfig,
  shouldApplyLegacyHttpSseGet401Guard,
  wrapLegacyHttpSseGet401Guard,
  createLegacyHttpSseFallbackFetches,
} from '../mcpConnectTimeout.js'
import {
  HTTP_MCP_MAX_RESPONSE_BYTES,
  wrapFetchWithResponseLimit,
} from '../httpResponseLimit.js'
import mapValues from 'lodash-es/mapValues.js'
import { getProjectRoot, getSessionId } from '../../../bootstrap/state.js'
import { getOauthConfig } from '../../../constants/oauth.js'
import { getClaudeAIOAuthTokens } from '../../../utils/auth.js'
import { getMCPUserAgent } from '../../../utils/http.js'
import { logMCPDebug } from '../../../utils/log.js'
import { WebSocketTransport } from '../../../utils/mcpWebSocketTransport.js'
import { getWebSocketTLSOptions } from '../../../utils/mtls.js'
import {
  getProxyFetchOptions,
  getWebSocketProxyAgent,
  getWebSocketProxyUrl,
} from '../../../utils/proxy.js'
import {
  getCliOwnedBearerProvider,
  isCliOwnedBearerConfig,
} from '../cliOwnedConfigs.js'
import {
  getRegisteredUpstreamProxyEnv,
  subprocessEnv,
} from '../../../utils/subprocessEnv.js'
import { stripAdminConsoleBaseUrlFromSubprocessEnv } from '../../../utils/managedEnv.js'
import { ClaudeAuthProvider } from '../auth.js'
import {
  isStatelessClaudeAiProxy,
  suppressGetSseOnEndpoint,
} from '../claudeAiProxyStateless.js'
import { getMcpServerHeaders } from '../headersHelper.js'
import type { ConnectAuthFlags } from '../connectAuthClassify.js'
import {
  isFirstPartyAnthropicMcpUrl,
  wrapFirstPartyAutoAuthFetch,
  type FirstPartyBearerBag,
} from '../mcpFirstPartyAutoAuth.js'
import type { McpStdioServerConfig, ScopedMcpServerConfig } from '../types.js'
import { createSsrfGuardedLookup } from '../../../utils/hooks/ssrfGuard.js'
import {
  createClaudeAiProxyFetch,
  createNodeWsClient,
  getMcpServerSsrfPolicy,
  MCP_REQUEST_TIMEOUT_MS,
  resolveRemoteConnectAuth,
  wrapFetchWithTimeout,
  wrapMcpTransportFetchWithSsrfGuard,
  wrapRemoteMcpFetch,
  type WsClientLike,
} from '../connectionHelpers.js'
import { isClaudeInChromeMCPServer } from '../../../utils/claudeInChrome/common.js'
import { jsonStringify } from '../../../utils/slowOperations.js'
import {
  isComputerUseMCPServer,
  unsetEmptyAwsBearerTokenBedrock,
} from './errorsAndKeys.js'

export type InProcessMcpServer = {
  connect(t: Transport): Promise<void>
  close(): Promise<void>
}

export type LegacySseFallbackFactory = (opts: {
  postMethodNotAllowed: boolean
  dialSignal: AbortSignal
  dialConnected: () => boolean
}) => Transport

export type McpTransportBuildState = {
  inProcessServer: InProcessMcpServer | undefined
  connectAuthFlags: ConnectAuthFlags | undefined
  connectAuthProvider: ClaudeAuthProvider | undefined
  useFirstPartyAuth: boolean
  lacksHelperHeaders: boolean
  firstPartyBearerBag: FirstPartyBearerBag
}

export type InitialMcpTransportResult = {
  transport: Transport
  legacySseFallback: LegacySseFallbackFactory | undefined
}

/**
 * Official 2.1.332 (#16) `Ei` (`chunk-1yjfm3ma.js`): yield to the event loop
 * so stdin & SIGINT (Ctrl+C) remain responsive when a local stdio MCP server
 * floods stdout.
 */
export function yieldToEventLoop(): Promise<void> {
  if (typeof setImmediate === 'function') {
    return new Promise<void>(resolve => {
      setImmediate(resolve)
    })
  }
  if (typeof MessageChannel === 'function') {
    return new Promise<void>(resolve => {
      const ch = new MessageChannel()
      ch.port1.onmessage = () => {
        ch.port1.close()
        resolve()
      }
      ch.port2.postMessage(null)
    })
  }
  return new Promise<void>(resolve => {
    setTimeout(resolve, 0)
  })
}

/**
 * Official 2.1.332 (#16) `ec(e)` (`chunk-qr1speva.js @66600`): pause a stdio
 * child's stdout on every `'data'` event and resume after yielding to the event
 * loop so flooded stdout cannot freeze the terminal or starve Ctrl+C.
 */
export function paceStdioStdout(stdout: {
  on(event: 'data', listener: () => void): unknown
  pause(): unknown
  resume(): unknown
}): void {
  stdout.on('data', () => {
    stdout.pause()
    void yieldToEventLoop().then(() => {
      stdout.resume()
    })
  })
}

/**
 * Official 2.1.332 (#16) `class pr` (`chunk-qr1speva.js @67294`): thrown when a
 * stdio MCP server exceeds the stdout line buffer cap without a newline.
 */
export class StdoutOverflowError extends Error {
  constructor(capBytes: number = HTTP_MCP_MAX_RESPONSE_BYTES) {
    super(
      `wrote >${Math.round(capBytes / 1024 / 1024)}MB to stdout without a JSON-RPC message boundary. The server is likely writing logs or other non-protocol data to stdout instead of stderr. Disconnecting to prevent unbounded memory growth.`,
    )
    this.name = 'StdoutOverflowError'
  }
}

/**
 * Official 2.1.332 (#16) `class Js` (`chunk-qr1speva.js @67550`): bounded stdio
 * JSON-RPC read buffer that trips `onOverflow` and drops buffered chunks when
 * stdout grows past `capBytes` without a newline.
 */
export class BoundedReadBuffer {
  readonly capBytes: number
  readonly onOverflow: (err: StdoutOverflowError) => void
  private chunks: Buffer[] = []
  private byteLength = 0
  private overflowed = false
  private overflowThrown = false

  constructor(
    capBytes: number,
    onOverflow: (err: StdoutOverflowError) => void,
  ) {
    this.capBytes = capBytes
    this.onOverflow = onOverflow
  }

  append(chunk: Buffer): void {
    if (this.overflowed) return
    if (this.byteLength + chunk.length > this.capBytes) {
      this.chunks = []
      this.byteLength = 0
      this.overflowed = true
      this.onOverflow(new StdoutOverflowError(this.capBytes))
      return
    }
    this.chunks.push(chunk)
    this.byteLength += chunk.length
  }

  readMessage(): unknown {
    if (this.overflowed) {
      if (this.overflowThrown) return null
      this.overflowThrown = true
      throw new StdoutOverflowError(this.capBytes)
    }
    if (this.chunks.length === 0) return null
    const last = this.chunks[this.chunks.length - 1]!
    const nl = last.indexOf(10)
    if (nl === -1) return null
    const combined =
      this.chunks.length === 1 ? last : Buffer.concat(this.chunks)
    const splitAt = combined.length - last.length + nl
    const line = combined.toString('utf8', 0, splitAt).replace(/\r$/, '')
    const rest = combined.subarray(splitAt + 1)
    this.chunks = rest.length > 0 ? [rest] : []
    this.byteLength = rest.length
    return JSON.parse(line)
  }

  clear(): void {
    this.chunks = []
    this.byteLength = 0
  }
}

/**
 * #160 (2.1.340): On Windows (`win32`), local Python MCP servers spawning child
 * processes (e.g. `git`) can hang when stdio buffering or inherited pipe handles
 * block parent/child I/O. Ensure unbuffered UTF-8 Python stdio and non-blocking
 * handle behavior on Windows.
 */
const PYTHON_CMD_RE = /(?:^|[\\/])python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i

export function isPythonMcpCommand(
  command: string,
  args?: readonly string[],
): boolean {
  if (PYTHON_CMD_RE.test(command.trim())) return true
  if (
    /(?:^|[\\/])(?:uv|uvx|poetry|pipx|conda)(?:\.exe)?$/i.test(command.trim())
  ) {
    return true
  }
  return Boolean(args?.some(a => a.endsWith('.py')))
}

export function buildWindowsStdioSpawnEnv(
  command: string,
  args: readonly string[] | undefined,
  env: Record<string, string>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (platform !== 'win32') return env
  if (!isPythonMcpCommand(command, args)) return env
  return {
    PYTHONUNBUFFERED: '1',
    PYTHONUTF8: '1',
    ...env,
  }
}

/**
 * #302 (2.1.345): Read a stable OS-level process start time token for `pid` on
 * macOS/Linux so we can verify process identity before sending SIGTERM/SIGKILL
 * and never terminate an unrelated program after PID reuse.
 */
export function getProcessStartTimeForMcp(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
      const closeParen = stat.lastIndexOf(')')
      if (closeParen === -1) return null
      const fields = stat
        .slice(closeParen + 2)
        .trim()
        .split(/\s+/)
      // Field 22 in /proc/<pid>/stat is index 19 after comm + state
      return fields[19] ?? null
    } catch {
      return null
    }
  }
  if (platform === 'darwin') {
    try {
      const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 1_000,
      }).trim()
      return out !== '' ? out : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * #302 (2.1.345): Verify that `pid` still matches the `expectedStartTime`
 * recorded when Claude Code spawned the MCP server process. Returns `false` if
 * the PID has exited or was recycled by an unrelated program.
 */
export function verifyMcpChildProcessIdentity(
  pid: number,
  expectedStartTime: string | null | undefined,
  readStartTime: (pid: number) => string | null = getProcessStartTimeForMcp,
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (!expectedStartTime) return true
  const current = readStartTime(pid)
  if (!current) return false
  return current === expectedStartTime
}

/**
 * Official 2.1.332 (#16) `class _n extends StdioClientTransport`:
 * paces child stdout (`paceStdioStdout`) to prevent terminal freezes & Ctrl+C
 * starvation on stdout floods, enforces a 16 MiB bounded read buffer, detects
 * unexpected stdio close (`stdioClosedWithoutEnd`, #140), applies Windows
 * Python stdio hardening (#160), and records child start time (#302).
 */
export class BoundedStdioClientTransport extends StdioClientTransport {
  overflowError: StdoutOverflowError | undefined
  /** #140 (2.1.340): true when stdio child closed unexpectedly without clean end. */
  stdioClosedWithoutEnd = false
  /** #302 (2.1.345): OS start time captured at spawn to prevent killing recycled PIDs. */
  spawnedStartTime: string | null = null
  private _closingCleanly = false

  constructor(
    params: ConstructorParameters<typeof StdioClientTransport>[0],
    capBytes: number = HTTP_MCP_MAX_RESPONSE_BYTES,
  ) {
    const adjustedEnv = params.env
      ? buildWindowsStdioSpawnEnv(params.command, params.args, params.env)
      : params.env
    super({
      ...params,
      ...(adjustedEnv !== undefined ? { env: adjustedEnv } : {}),
    })
    Reflect.set(
      this,
      '_readBuffer',
      new BoundedReadBuffer(capBytes, err => {
        this.overflowError = err
        this.onerror?.(err)
        queueMicrotask(() => {
          void this.close().catch(() => {})
        })
      }),
    )
  }

  override async start(): Promise<void> {
    await super.start()
    const proc = Reflect.get(this, '_process') as
      | {
          pid?: number
          on?: (
            event: string,
            listener: (...args: unknown[]) => void,
          ) => unknown
          stdout?: {
            on(event: 'data', listener: () => void): unknown
            pause(): unknown
            resume(): unknown
          } | null
          stderr?: {
            on(event: 'data', listener: () => void): unknown
            resume?: () => unknown
          } | null
        }
      | undefined
    if (typeof proc?.pid === 'number' && proc.pid > 0) {
      this.spawnedStartTime = getProcessStartTimeForMcp(proc.pid)
    }
    if (proc?.stdout) {
      paceStdioStdout(proc.stdout)
    }
    // #140 (2.1.340): Surface unexpected child process close immediately so
    // in-flight calls reject instead of hanging until timeout.
    proc?.on?.('close', (code: unknown, signal: unknown) => {
      if (!this._closingCleanly) {
        this.stdioClosedWithoutEnd = true
        this.onerror?.(
          new Error(
            `MCP stdio server closed unexpectedly without ending (code=${String(code)}, signal=${String(signal)})`,
          ),
        )
      }
    })
    // #160 (2.1.340): On Windows, keep stderr pipe drained even when no listener
    // is attached so spawned child processes (like git) never deadlock on a full
    // inherited stderr buffer.
    if (process.platform === 'win32' && proc?.stderr) {
      proc.stderr.resume?.()
    }
  }

  override async close(): Promise<void> {
    this._closingCleanly = true
    await super.close()
  }
}

/**
 * Official 2.1.336 (#143, `chunk-hfb00yyq.js@344036`):
 * Ensures HTTP `202` responses for `notifications/initialized` fire-and-forget
 * `_startOrAuthSse({ resumptionToken: undefined }).catch(err => this.onerror?.(err))`
 * rather than blocking `send()` / `connect()` up to 25s waiting for an
 * unacknowledged GET SSE stream.
 */
export class NonBlockingInitSseStreamableHTTPTransport extends StreamableHTTPClientTransport {
  private _inInitializedNotificationSend = false

  constructor(url: URL, options?: StreamableHTTPClientTransportOptions) {
    super(url, options)
    const origStartOrAuthSse = Reflect.get(this, '_startOrAuthSse') as
      | ((opts: { resumptionToken?: string }) => Promise<void>)
      | undefined
    if (typeof origStartOrAuthSse === 'function') {
      const boundOrig = origStartOrAuthSse.bind(this)
      Reflect.set(
        this,
        '_startOrAuthSse',
        (opts: { resumptionToken?: string }) => {
          if (this._inInitializedNotificationSend) {
            void boundOrig(opts).catch(err => {
              this.onerror?.(
                err instanceof Error ? err : new Error(String(err)),
              )
            })
            return Promise.resolve()
          }
          return boundOrig(opts)
        },
      )
    }
  }

  override async send(
    message: Parameters<StreamableHTTPClientTransport['send']>[0],
    options?: Parameters<StreamableHTTPClientTransport['send']>[1],
  ): Promise<void> {
    const isInitNotif =
      !Array.isArray(message) &&
      typeof message === 'object' &&
      message !== null &&
      'method' in message &&
      (message as { method?: unknown }).method === 'notifications/initialized'
    if (!isInitNotif) {
      return super.send(message, options)
    }
    this._inInitializedNotificationSend = true
    try {
      return await super.send(message, options)
    } finally {
      this._inInitializedNotificationSend = false
    }
  }
}

export async function buildInitialMcpTransport(
  name: string,
  serverRef: ScopedMcpServerConfig,
  sessionIngressToken: string | null | undefined,
  transportState: McpTransportBuildState,
): Promise<InitialMcpTransportResult> {
  let transport: Transport
  let legacySseFallback: LegacySseFallbackFactory | undefined
  if (serverRef.type === 'sse') {
    // Get combined headers (static + dynamic) before deciding on OAuth.
    const combinedHeaders = await getMcpServerHeaders(name, serverRef, {
      onHelperFailed: () => {
        transportState.lacksHelperHeaders = true
      },
    })
    const remoteAuth = await resolveRemoteConnectAuth(
      name,
      serverRef,
      combinedHeaders,
    )
    transportState.connectAuthFlags = remoteAuth.flags
    transportState.useFirstPartyAuth = remoteAuth.useFirstPartyAuth
    const authProvider = remoteAuth.authProvider
    const firstPartyBag = transportState.useFirstPartyAuth
      ? transportState.firstPartyBearerBag
      : undefined

    // Use the auth provider with SSEClientTransport
    const combinedHeaderKeys = Object.keys(combinedHeaders)
    const manualRedirectOnly =
      isMcpCcrProxyServerConfig(serverRef) ||
      isFirstPartyAnthropicMcpUrl(serverRef.url)
    const transportOptions: SSEClientTransportOptions = {
      ...(authProvider
        ? { authProvider, skipIssuerMetadataValidation: true }
        : {}),
      // Use fresh timeout per request to avoid stale AbortSignal bug.
      // Step-up detection wraps innermost so the 403 is seen before the
      // SDK's handler calls auth() → tokens().
      fetch: wrapRemoteMcpFetch(
        authProvider,
        firstPartyBag,
        serverRef,
        combinedHeaderKeys,
      ),
      requestInit: {
        ...(manualRedirectOnly && {
          redirect: 'manual' as const,
        }),
        headers: {
          'User-Agent': getMCPUserAgent(),
          ...combinedHeaders,
        },
      },
    }

    // IMPORTANT: Always set eventSourceInit with a fetch that does NOT use the
    // timeout wrapper. The EventSource connection is long-lived (stays open indefinitely
    // to receive server-sent events), so applying a 60-second timeout would kill it.
    // The timeout is only meant for individual API requests (POST, auth refresh), not
    // the persistent SSE stream.
    const guardedSseBaseFetch = wrapMcpTransportFetchWithSsrfGuard(
      createFetchWithInit(),
      serverRef,
      combinedHeaderKeys,
    )
    const sseEventSourceFetch: FetchLike = async (url, init) => {
      // Get auth headers from the auth provider
      const authHeaders: Record<string, string> = {}
      const tokens = await authProvider?.tokens()
      if (tokens) {
        authHeaders.Authorization = `Bearer ${tokens.access_token}`
      }

      const proxyOptions = getProxyFetchOptions()
      return guardedSseBaseFetch(url, {
        ...init,
        ...proxyOptions,
        ...(manualRedirectOnly &&
          init?.redirect === undefined && {
            redirect: 'manual' as const,
          }),
        headers: {
          'User-Agent': getMCPUserAgent(),
          ...authHeaders,
          ...init?.headers,
          ...combinedHeaders,
          Accept: 'text/event-stream',
        },
      })
    }
    // Gold: Ao(v?Trn(ve,v):X?Bt(ve,u,he):ve) — response limit + rapid SSE retry pacer (#475).
    const sseFetch = firstPartyBag
      ? wrapFirstPartyAutoAuthFetch(sseEventSourceFetch, firstPartyBag)
      : sseEventSourceFetch
    transportOptions.eventSourceInit = {
      fetch: wrapFetchWithResponseLimit(sseFetch),
    }

    transport = new SSEClientTransport(new URL(serverRef.url), transportOptions)
    logMCPDebug(name, `SSE transport initialized, awaiting connection`)
  } else if (serverRef.type === 'sse-ide') {
    logMCPDebug(name, `Setting up SSE-IDE transport to ${serverRef.url}`)
    // IDE servers don't need authentication
    // TODO: Use the auth token provided in the lockfile
    const proxyOptions = getProxyFetchOptions()
    const transportOptions: SSEClientTransportOptions = proxyOptions.dispatcher
      ? {
          eventSourceInit: {
            fetch: async (url, init) => {
              // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
              return fetch(url, {
                ...init,
                ...proxyOptions,
                headers: {
                  'User-Agent': getMCPUserAgent(),
                  ...init?.headers,
                },
              })
            },
          },
        }
      : {}

    transport = new SSEClientTransport(
      new URL(serverRef.url),
      Object.keys(transportOptions).length > 0 ? transportOptions : undefined,
    )
  } else if (serverRef.type === 'ws-ide') {
    const tlsOptions = getWebSocketTLSOptions()
    const wsHeaders = {
      'User-Agent': getMCPUserAgent(),
      ...(serverRef.authToken && {
        'X-Claude-Code-Ide-Authorization': serverRef.authToken,
      }),
    }

    const wsSsrfPolicy = getMcpServerSsrfPolicy(serverRef)
    const wsProxyUrl = getWebSocketProxyUrl(serverRef.url)
    let wsClient: WsClientLike
    if (typeof Bun !== 'undefined' && !wsSsrfPolicy) {
      // Bun's WebSocket supports headers/proxy/tls options but the DOM typings don't
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      wsClient = new globalThis.WebSocket(serverRef.url, {
        protocols: ['mcp'],
        headers: wsHeaders,
        proxy: wsProxyUrl,
        tls: tlsOptions || undefined,
      } as unknown as string[])
    } else {
      wsClient = await createNodeWsClient(serverRef.url, {
        headers: wsHeaders,
        agent: getWebSocketProxyAgent(serverRef.url),
        ...(wsSsrfPolicy && !wsProxyUrl
          ? {
              lookup: createSsrfGuardedLookup(
                { allowLoopback: wsSsrfPolicy.allowLoopback },
                wsSsrfPolicy.lookup,
              ),
              followRedirects: false,
            }
          : {}),
        ...(tlsOptions || {}),
      })
    }
    transport = new WebSocketTransport(wsClient)
  } else if (serverRef.type === 'ws') {
    logMCPDebug(name, `Initializing WebSocket transport to ${serverRef.url}`)

    const combinedHeaders = await getMcpServerHeaders(name, serverRef)

    const tlsOptions = getWebSocketTLSOptions()
    const wsHeaders = {
      'User-Agent': getMCPUserAgent(),
      ...(sessionIngressToken && {
        Authorization: `Bearer ${sessionIngressToken}`,
      }),
      ...combinedHeaders,
    }

    // Redact sensitive headers before logging
    const wsHeadersForLogging = mapValues(wsHeaders, (value, key) =>
      key.toLowerCase() === 'authorization' ? '[REDACTED]' : value,
    )

    logMCPDebug(
      name,
      `WebSocket transport options: ${jsonStringify({
        url: serverRef.url,
        headers: wsHeadersForLogging,
        hasSessionAuth: !!sessionIngressToken,
      })}`,
    )

    const wsSsrfPolicy = getMcpServerSsrfPolicy(serverRef)
    const wsProxyUrl = getWebSocketProxyUrl(serverRef.url)
    let wsClient: WsClientLike
    if (typeof Bun !== 'undefined' && !wsSsrfPolicy) {
      // Bun's WebSocket supports headers/proxy/tls options but the DOM typings don't
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      wsClient = new globalThis.WebSocket(serverRef.url, {
        protocols: ['mcp'],
        headers: wsHeaders,
        proxy: wsProxyUrl,
        tls: tlsOptions || undefined,
      } as unknown as string[])
    } else {
      wsClient = await createNodeWsClient(serverRef.url, {
        headers: wsHeaders,
        agent: getWebSocketProxyAgent(serverRef.url),
        ...(wsSsrfPolicy && !wsProxyUrl
          ? {
              lookup: createSsrfGuardedLookup(
                { allowLoopback: wsSsrfPolicy.allowLoopback },
                wsSsrfPolicy.lookup,
              ),
              followRedirects: false,
            }
          : {}),
        ...(tlsOptions || {}),
      })
    }
    transport = new WebSocketTransport(wsClient)
  } else if (serverRef.type === 'http') {
    logMCPDebug(name, `Initializing HTTP transport to ${serverRef.url}`)
    logMCPDebug(
      name,
      `Node version: ${process.version}, Platform: ${process.platform}`,
    )
    logMCPDebug(
      name,
      `Environment: ${jsonStringify({
        NODE_OPTIONS: process.env.NODE_OPTIONS || 'not set',
        UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || 'default',
        HTTP_PROXY: process.env.HTTP_PROXY || 'not set',
        HTTPS_PROXY: process.env.HTTPS_PROXY || 'not set',
        NO_PROXY: process.env.NO_PROXY || 'not set',
      })}`,
    )

    // Get combined headers (static + dynamic) before deciding on OAuth.
    const combinedHeaders = await getMcpServerHeaders(name, serverRef, {
      onHelperFailed: () => {
        transportState.lacksHelperHeaders = true
      },
    })
    const remoteAuth = await resolveRemoteConnectAuth(
      name,
      serverRef,
      combinedHeaders,
    )
    transportState.connectAuthFlags = remoteAuth.flags
    transportState.useFirstPartyAuth = remoteAuth.useFirstPartyAuth
    const authProvider = remoteAuth.authProvider
    transportState.connectAuthProvider = authProvider
    const firstPartyBag = transportState.useFirstPartyAuth
      ? transportState.firstPartyBearerBag
      : undefined

    // Check if this server has stored OAuth tokens. If so, the SDK's
    // authProvider will set Authorization — don't override with the
    // session ingress token (SDK merges requestInit AFTER authProvider).
    // CCR proxy URLs (ccr_shttp_mcp) have no stored OAuth, so they still
    // get the ingress token. See PR #24454 discussion.
    const hasOAuthTokens = !!(await authProvider?.tokens())
    // densable cliOwnedBearerProviders — bridge projects/meta mounts.
    // Prefer owned bearer; do not overwrite Authorization already in headers.
    const cliOwnedBearer = getCliOwnedBearerProvider(serverRef)?.()
    const hasAuthHeader = Object.keys(combinedHeaders).some(
      k => k.toLowerCase() === 'authorization',
    )
    const bearerToken =
      !hasOAuthTokens && !hasAuthHeader
        ? cliOwnedBearer || sessionIngressToken
        : undefined

    // Use the auth provider with StreamableHTTPClientTransport
    const proxyOptions = getProxyFetchOptions()
    logMCPDebug(
      name,
      `Proxy options: ${proxyOptions.dispatcher ? 'custom dispatcher' : 'default'}`,
    )

    const httpBaseFetch = wrapFetchWithResponseLimit(
      wrapRemoteMcpFetch(
        authProvider,
        firstPartyBag,
        serverRef,
        Object.keys(combinedHeaders),
      ),
    )
    const allowLegacySse = shouldApplyLegacyHttpSseGet401Guard({
      isCcrProxy: isMcpCcrProxyServerConfig(serverRef),
      isFirstPartyAnthropicMcp: isFirstPartyAnthropicMcpUrl(serverRef.url),
      isCliOwnedBearer: isCliOwnedBearerConfig(serverRef),
    })
    const transportOptions: StreamableHTTPClientTransportOptions = {
      ...(authProvider
        ? { authProvider, skipIssuerMetadataValidation: true }
        : {}),
      // Use fresh timeout per request to avoid stale AbortSignal bug.
      // Step-up detection wraps innermost so the 403 is seen before the
      // SDK's handler calls auth() → tokens().
      fetch: httpBaseFetch,
      requestInit: {
        ...proxyOptions,
        ...((isMcpCcrProxyServerConfig(serverRef) ||
          isFirstPartyAnthropicMcpUrl(serverRef.url)) && {
          redirect: 'manual' as const,
        }),
        headers: {
          'User-Agent': getMCPUserAgent(),
          ...(bearerToken && {
            Authorization: `Bearer ${bearerToken}`,
          }),
          ...combinedHeaders,
        },
      },
    }

    // Redact sensitive headers before logging
    const headersForLogging = transportOptions.requestInit?.headers
      ? mapValues(
          transportOptions.requestInit.headers as Record<string, string>,
          (value, key) =>
            key.toLowerCase() === 'authorization' ? '[REDACTED]' : value,
        )
      : undefined

    logMCPDebug(
      name,
      `HTTP transport options: ${jsonStringify({
        url: serverRef.url,
        headers: headersForLogging,
        hasAuthProvider: !!authProvider,
        timeoutMs: MCP_REQUEST_TIMEOUT_MS,
      })}`,
    )

    transport = new NonBlockingInitSseStreamableHTTPTransport(
      new URL(serverRef.url),
      transportOptions,
    )
    logMCPDebug(name, `HTTP transport created successfully`)
    // densable W — HTTP→legacy SSE rescue factory (!HEe && !o$ && !ce).
    if (allowLegacySse) {
      const sseUrl = new URL(serverRef.url)
      const sseAuth = authProvider
      const sseRequestInit = transportOptions.requestInit
      legacySseFallback = ({
        postMethodNotAllowed,
        dialSignal,
        dialConnected,
      }) => {
        const { fetch, eventSourceFetch } = createLegacyHttpSseFallbackFetches({
          baseFetch: httpBaseFetch,
          postMethodNotAllowed,
          dialSignal,
          dialConnected,
        })
        return new SSEClientTransport(sseUrl, {
          ...(sseAuth
            ? { authProvider: sseAuth, skipIssuerMetadataValidation: true }
            : {}),
          fetch,
          eventSourceInit: { fetch: eventSourceFetch },
          requestInit: sseRequestInit,
        })
      }
    }
  } else if (serverRef.type === 'sdk') {
    throw new Error('SDK servers should be handled in print.ts')
  } else if (serverRef.type === 'claudeai-proxy') {
    logMCPDebug(
      name,
      `Initializing claude.ai proxy transport for server ${serverRef.id}`,
    )

    const tokens = getClaudeAIOAuthTokens()
    if (!tokens) {
      throw new Error('No claude.ai OAuth token found')
    }

    const oauthConfig = getOauthConfig()
    const proxyUrl = `${oauthConfig.MCP_PROXY_URL}${oauthConfig.MCP_PROXY_PATH.replace('{server_id}', serverRef.id)}`

    logMCPDebug(name, `Using claude.ai proxy at ${proxyUrl}`)

    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const fetchWithAuth = createClaudeAiProxyFetch(globalThis.fetch)

    const proxyOptions = getProxyFetchOptions()
    const timedFetch = wrapFetchWithResponseLimit(
      wrapFetchWithTimeout(fetchWithAuth),
    )
    const transportOptions: StreamableHTTPClientTransportOptions = {
      // Wrap fetchWithAuth with fresh timeout per request.
      // densable: oGn(t)?F_f(dGn(oe,t),re):dGn(oe,t) + Accept-Encoding identity.
      fetch: isStatelessClaudeAiProxy(serverRef)
        ? suppressGetSseOnEndpoint(timedFetch, proxyUrl)
        : timedFetch,
      requestInit: {
        ...proxyOptions,
        headers: {
          'User-Agent': getMCPUserAgent(),
          'Accept-Encoding': 'identity',
          'X-Mcp-Client-Session-Id': getSessionId(),
        },
      },
    }

    transport = new NonBlockingInitSseStreamableHTTPTransport(
      new URL(proxyUrl),
      transportOptions,
    )
    logMCPDebug(name, `claude.ai proxy transport created successfully`)
  } else if (
    ((serverRef as ScopedMcpServerConfig).type === 'stdio' ||
      !(serverRef as ScopedMcpServerConfig).type) &&
    isClaudeInChromeMCPServer(name)
  ) {
    // Run the Chrome MCP server in-process to avoid spawning a ~325 MB subprocess
    const { createChromeContext } = await import(
      '../../../utils/claudeInChrome/mcpServer.js'
    )
    const { createChromeSocketClient, createClaudeForChromeMcpServer } =
      await import('@ant/claude-for-chrome-mcp')
    const { createLinkedTransportPair } = await import(
      '../InProcessTransport.js'
    )
    const { registerChromeTabGroupCleanup, setChromeBinding } = await import(
      '../../../utils/claudeInChrome/tabGroupCleanup.js'
    )
    const context = createChromeContext((serverRef as McpStdioServerConfig).env)
    const socketClient = createChromeSocketClient(context)
    setChromeBinding(context, socketClient)
    registerChromeTabGroupCleanup()
    const chromeServer = createClaudeForChromeMcpServer(context, socketClient)
    transportState.inProcessServer = chromeServer
    const [clientTransport, serverTransport] = createLinkedTransportPair()
    await transportState.inProcessServer.connect(serverTransport)
    transport = clientTransport
    logMCPDebug(name, `In-process Chrome MCP server started`)
  } else if (
    feature('CHICAGO_MCP') &&
    ((serverRef as ScopedMcpServerConfig).type === 'stdio' ||
      !(serverRef as ScopedMcpServerConfig).type) &&
    isComputerUseMCPServer!(name)
  ) {
    // Run the Computer Use MCP server in-process — same rationale as
    // Chrome above. The package's CallTool handler is a stub; real
    // dispatch goes through wrapper.tsx's .call() override.
    const { createComputerUseMcpServerForCli } = await import(
      '../../../utils/computerUse/mcpServer.js'
    )
    const { createLinkedTransportPair } = await import(
      '../InProcessTransport.js'
    )
    transportState.inProcessServer = await createComputerUseMcpServerForCli()
    const [clientTransport, serverTransport] = createLinkedTransportPair()
    await transportState.inProcessServer.connect(serverTransport)
    transport = clientTransport
    logMCPDebug(name, `In-process Computer Use MCP server started`)
  } else if (
    (serverRef as ScopedMcpServerConfig).type === 'stdio' ||
    !(serverRef as ScopedMcpServerConfig).type
  ) {
    const stdioRef = serverRef as McpStdioServerConfig
    // Official SHELL_PREFIX densable.
    let shellPrefix: string | null =
      process.env.CLAUDE_CODE_SHELL_PREFIX || null
    try {
      const { resolveShellPrefix } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../../utils/residualFinalEnvGates.js') as typeof import('../../../utils/residualFinalEnvGates.js')
      shellPrefix = resolveShellPrefix()
    } catch {
      // keep raw env fallback
    }
    const finalCommand = shellPrefix || stdioRef.command
    const finalArgs = shellPrefix
      ? [[stdioRef.command, ...stdioRef.args].join(' ')]
      : stdioRef.args
    // Official eUi densable consumer: eUi()?{...lqi(),...kVt()}:GO(), then
    // strip CLAUDE_CODE_CHILD_SESSION and inject PROJECT_DIR/SESSION_ID/CLAUDECODE.
    // Official 2.1.336 (#214): strip Enterprise Admin Console ANTHROPIC_BASE_URL
    // and host auth socket/tokens from managed MCP stdio subprocess env before
    // applying server-specific env overrides.
    let stdioEnv: Record<string, string>
    try {
      const {
        shouldEnforceMcpAllowlistEnv,
        buildMcpStdioBaseEnv,
        buildMcpStdioTransportEnv,
      } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../../utils/residualMoreEnvGates.js') as typeof import('../../../utils/residualMoreEnvGates.js')
      const base = stripAdminConsoleBaseUrlFromSubprocessEnv(
        buildMcpStdioBaseEnv({
          enforceAllowlist: shouldEnforceMcpAllowlistEnv(),
          processEnv: process.env,
          injectedEnv: getRegisteredUpstreamProxyEnv(),
          managedEnv: subprocessEnv(),
        }),
      )
      stdioEnv = buildMcpStdioTransportEnv({
        baseEnv: base,
        projectDir: getProjectRoot(),
        sessionId: getSessionId(),
        serverEnv: stdioRef.env ?? null,
      })
    } catch {
      // raw-env fallback when densables unavailable
      const { CLAUDE_CODE_CHILD_SESSION: _child, ...rest } =
        stripAdminConsoleBaseUrlFromSubprocessEnv(
          subprocessEnv() as Record<string, string | undefined>,
        )
      stdioEnv = {
        ...(Object.fromEntries(
          Object.entries(rest).filter(
            (e): e is [string, string] => e[1] !== undefined,
          ),
        ) as Record<string, string>),
        CLAUDE_PROJECT_DIR: getProjectRoot(),
        CLAUDE_CODE_SESSION_ID: getSessionId(),
        CLAUDECODE: '1',
        ...stdioRef.env,
      }
    }
    unsetEmptyAwsBearerTokenBedrock(stdioEnv)
    transport = new BoundedStdioClientTransport({
      command: finalCommand,
      args: finalArgs,
      env: stdioEnv,
      stderr: 'pipe', // prevents error output from the MCP server from printing to the UI
    })
  } else {
    throw new Error(
      `Unsupported server type: ${(serverRef as ScopedMcpServerConfig).type}`,
    )
  }
  return { transport, legacySseFallback }
}

export async function recreateMcpTransportForPinnedLegacy(
  name: string,
  serverRef: ScopedMcpServerConfig,
  sessionIngressToken: string | null | undefined,
  transportState: McpTransportBuildState,
): Promise<Transport> {
  // densable `l=u()` / `l=new por(c)` — rebuild same transport kind for legacy.
  if (serverRef.type === 'http') {
    const combinedHeaders = await getMcpServerHeaders(name, serverRef, {
      onHelperFailed: () => {
        transportState.lacksHelperHeaders = true
      },
    })
    const remoteAuth = await resolveRemoteConnectAuth(
      name,
      serverRef,
      combinedHeaders,
    )
    transportState.connectAuthFlags = remoteAuth.flags
    transportState.useFirstPartyAuth = remoteAuth.useFirstPartyAuth
    const authProvider = remoteAuth.authProvider
    transportState.connectAuthProvider = authProvider
    const firstPartyBag = transportState.useFirstPartyAuth
      ? transportState.firstPartyBearerBag
      : undefined
    const hasOAuthTokens = !!(await authProvider?.tokens())
    const cliOwnedBearer = getCliOwnedBearerProvider(serverRef)?.()
    const hasAuthHeader = Object.keys(combinedHeaders).some(
      k => k.toLowerCase() === 'authorization',
    )
    const bearerToken =
      !hasOAuthTokens && !hasAuthHeader
        ? cliOwnedBearer || sessionIngressToken
        : undefined
    const proxyOptions = getProxyFetchOptions()
    const httpFetch = wrapFetchWithResponseLimit(
      wrapLegacyHttpSseGet401Guard(
        wrapRemoteMcpFetch(
          authProvider,
          firstPartyBag,
          serverRef,
          Object.keys(combinedHeaders),
        ),
        shouldApplyLegacyHttpSseGet401Guard({
          isCcrProxy: isMcpCcrProxyServerConfig(serverRef),
          isFirstPartyAnthropicMcp: isFirstPartyAnthropicMcpUrl(serverRef.url),
          isCliOwnedBearer: isCliOwnedBearerConfig(serverRef),
        }),
      ),
    )
    const transportOptions: StreamableHTTPClientTransportOptions = {
      ...(authProvider
        ? { authProvider, skipIssuerMetadataValidation: true }
        : {}),
      fetch: httpFetch,
      requestInit: {
        ...proxyOptions,
        ...((isMcpCcrProxyServerConfig(serverRef) ||
          isFirstPartyAnthropicMcpUrl(serverRef.url)) && {
          redirect: 'manual' as const,
        }),
        headers: {
          'User-Agent': getMCPUserAgent(),
          ...(bearerToken && {
            Authorization: `Bearer ${bearerToken}`,
          }),
          ...combinedHeaders,
        },
      },
    }
    return new NonBlockingInitSseStreamableHTTPTransport(
      new URL(serverRef.url),
      transportOptions,
    )
  }
  if (serverRef.type === 'claudeai-proxy') {
    const tokens = getClaudeAIOAuthTokens()
    if (!tokens) {
      throw new Error('No claude.ai OAuth token found')
    }
    const oauthConfig = getOauthConfig()
    const proxyUrl = `${oauthConfig.MCP_PROXY_URL}${oauthConfig.MCP_PROXY_PATH.replace('{server_id}', serverRef.id)}`
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const fetchWithAuth = createClaudeAiProxyFetch(globalThis.fetch)
    const proxyOptions = getProxyFetchOptions()
    const timedFetch = wrapFetchWithResponseLimit(
      wrapFetchWithTimeout(fetchWithAuth),
    )
    const transportOptions: StreamableHTTPClientTransportOptions = {
      fetch: isStatelessClaudeAiProxy(serverRef)
        ? suppressGetSseOnEndpoint(timedFetch, proxyUrl)
        : timedFetch,
      requestInit: {
        ...proxyOptions,
        headers: {
          'User-Agent': getMCPUserAgent(),
          'Accept-Encoding': 'identity',
          'X-Mcp-Client-Session-Id': getSessionId(),
        },
      },
    }
    return new NonBlockingInitSseStreamableHTTPTransport(
      new URL(proxyUrl),
      transportOptions,
    )
  }
  // stdio (or untyped stdio)
  const stdioRef = serverRef as McpStdioServerConfig
  let shellPrefix: string | null = process.env.CLAUDE_CODE_SHELL_PREFIX || null
  try {
    const { resolveShellPrefix } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../../utils/residualFinalEnvGates.js') as typeof import('../../../utils/residualFinalEnvGates.js')
    shellPrefix = resolveShellPrefix()
  } catch {
    // keep raw env fallback
  }
  const finalCommand = shellPrefix || stdioRef.command
  const finalArgs = shellPrefix
    ? [[stdioRef.command, ...stdioRef.args].join(' ')]
    : stdioRef.args
  let stdioEnv: Record<string, string>
  try {
    const {
      shouldEnforceMcpAllowlistEnv,
      buildMcpStdioBaseEnv,
      buildMcpStdioTransportEnv,
    } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../../../utils/residualMoreEnvGates.js') as typeof import('../../../utils/residualMoreEnvGates.js')
    const base = stripAdminConsoleBaseUrlFromSubprocessEnv(
      buildMcpStdioBaseEnv({
        enforceAllowlist: shouldEnforceMcpAllowlistEnv(),
        processEnv: process.env,
        injectedEnv: getRegisteredUpstreamProxyEnv(),
        managedEnv: subprocessEnv(),
      }),
    )
    stdioEnv = buildMcpStdioTransportEnv({
      baseEnv: base,
      projectDir: getProjectRoot(),
      sessionId: getSessionId(),
      serverEnv: stdioRef.env ?? null,
    })
  } catch {
    const { CLAUDE_CODE_CHILD_SESSION: _child, ...rest } =
      stripAdminConsoleBaseUrlFromSubprocessEnv(
        subprocessEnv() as Record<string, string | undefined>,
      )
    stdioEnv = {
      ...(Object.fromEntries(
        Object.entries(rest).filter(
          (e): e is [string, string] => e[1] !== undefined,
        ),
      ) as Record<string, string>),
      CLAUDE_PROJECT_DIR: getProjectRoot(),
      CLAUDE_CODE_SESSION_ID: getSessionId(),
      CLAUDECODE: '1',
      ...stdioRef.env,
    }
  }
  unsetEmptyAwsBearerTokenBedrock(stdioEnv)
  return new BoundedStdioClientTransport({
    command: finalCommand,
    args: finalArgs,
    env: stdioEnv,
    stderr: 'pipe',
  })
}

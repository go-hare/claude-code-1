/**
 * densable 2.1.289 `$.tool.register` HTTP loopback registrar
 * (LHt / MHt / OHt / DHt / Ais / YLo / YNo).
 *
 * Semantic exports only — never export minify LHt|MHt|OHt|DHt|Ais|YLo|YNo.
 */
import { randomUUID, timingSafeEqual } from 'crypto'
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import {
  Server,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server'
import { buildMcpToolName } from 'src/services/mcp/mcpStringUtils.js'
import type { ScopedMcpServerConfig } from 'src/services/mcp/types.js'
import { registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import {
  getActiveSessionFromAls,
  getBootstrapSessionHost,
  HostSlot,
  runWithSession,
} from '../sessionHost.js'
import type { Session } from '../sessionRoot.js'
import {
  listPluginRegisteredTools,
  type PluginRegisteredToolSpec,
} from './pluginToolRegistry.js'

export const PLUGIN_TOOL_REGISTER_VISIBLE_TIMEOUT_MS = 8000
export const PLUGIN_TOOL_REGISTER_POLL_MS = 100
export const MAX_LOOPBACK_BODY_BYTES = 1024 * 1024 // 1 MiB

function parseUrlOrigin(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).origin
  } catch {
    return undefined
  }
}

export type PluginToolRegistrarResult = {
  key: string
  config: ScopedMcpServerConfig
}

export type PluginToolRegistrar = ((
  plugin: string,
  tools: PluginRegisteredToolSpec[],
) => PluginToolRegistrarResult) & {
  serves?: (url: string) => boolean
  /** Resolves with the bound loopback port once the server is listening (required on Node.js). */
  ready?: () => Promise<number>
}

type LoopbackState = {
  port: number
}

type LoopbackServer = {
  readonly port: number
  readonly ready: Promise<number>
  stop(closeActiveConnections?: boolean): void
}

type SessionLoopbackScope = {
  secret: string
  sessionRef: WeakRef<Session> | undefined
  /** plugin → generation (MCP Server.version suffix) */
  generations: Map<string, number>
}

type LoopbackInstance = {
  state: LoopbackState
  server: LoopbackServer
  /** Session (or sentinel for no-ALS calls) → scoped secret & plugin generations */
  scopesBySession: WeakMap<object, SessionLoopbackScope>
  /** Active scopes list for constant-time auth lookup */
  activeScopes: Set<SessionLoopbackScope>
}

const NO_ALS_SESSION_KEY = {}

type HostPluginToolLoopbackState = {
  current: PluginToolRegistrar | undefined
  loopback: LoopbackInstance | undefined
}

const hostPluginToolLoopbackSlot = new HostSlot<HostPluginToolLoopbackState>(
  () => ({
    current: undefined,
    loopback: undefined,
  }),
)

function loopbackHostState(): HostPluginToolLoopbackState {
  return hostPluginToolLoopbackSlot.of(getBootstrapSessionHost())
}

/** densable Ais — install registrar into the YLo slot. */
export function installPluginToolRegistrar(
  registrar: PluginToolRegistrar = createBunPluginToolRegistrar(),
): void {
  loopbackHostState().current = registrar
}

/** densable YLo */
export function getPluginToolRegistrar(): PluginToolRegistrar | undefined {
  return loopbackHostState().current
}

/** densable YNo — install once if missing. */
export function ensurePluginToolRegistrarInstalled(): void {
  if (loopbackHostState().current) return
  installPluginToolRegistrar()
}

export function clearPluginToolRegistrarForTests(): void {
  const hostState = loopbackHostState()
  hostState.current = undefined
  stopLoopbackServerForState(hostState)
}

function stopLoopbackServerForState(
  hostState: HostPluginToolLoopbackState,
): void {
  if (!hostState.loopback) return
  try {
    hostState.loopback.server.stop(true)
  } catch {
    // ignore
  }
  hostState.loopback = undefined
}

/**
 * densable Bx(plugin, _k(plugin)) — the raw plugin name. Gold only swaps in a
 * legacy alias for `@builtin` ids; this build ships no builtin alias table.
 */
function pluginToolServerKey(pluginName: string): string {
  return pluginName
}

/** densable DHt / 325 Rpo — dynamic HTTP MCP config for a plugin's registered tools. */
export function buildPluginToolsDynamicHttpConfig(input: {
  pluginName: string
  port: number
  secret: string
  version: number
}): PluginToolRegistrarResult {
  const key = pluginToolServerKey(input.pluginName)
  const config: ScopedMcpServerConfig = {
    type: 'http',
    url: `http://127.0.0.1:${input.port}/${encodeURIComponent(input.pluginName)}?v=${input.version}`,
    headers: {
      Authorization: `Bearer ${input.secret}`,
    },
    scope: 'dynamic',
  }
  return { key, config }
}

/** 325 `Tpo` — attach `anthropic/alwaysLoad` when `isDeferred` is specified. */
function toolMeta(
  tool: PluginRegisteredToolSpec,
): { _meta: { 'anthropic/alwaysLoad': boolean } } | Record<string, never> {
  return tool.isDeferred === undefined
    ? {}
    : { _meta: { 'anthropic/alwaysLoad': tool.isDeferred === false } }
}

/**
 * densable MHt / 325 Epo — MCP Server listing bag tools; CallTool returns gold stub error
 * until a plugin `tool.call` hook answers.
 */
export function createPluginToolsMcpServer(
  plugin: string,
  version: number,
): Server {
  const qualifiedServer = pluginToolServerKey(plugin)
  const server = new Server(
    {
      name: plugin,
      version: `plugin-tools-${version}`,
    },
    {
      capabilities: { tools: {} },
      instructions: `Tools registered by the ${plugin} plugin through $.tool.register.`,
    },
  )

  server.setRequestHandler('tools/list', async () => {
    const tools = listPluginRegisteredTools(plugin).map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: {
        ...tool.inputSchema,
        type: 'object' as const,
      },
      ...toolMeta(tool),
    }))
    return { tools }
  })

  server.setRequestHandler('tools/call', async request => {
    const params = (
      request as {
        params?: { name?: string }
      }
    ).params
    const toolName = params?.name ?? ''
    // Advertise the session-visible matcher (normalized), not the raw config-map key.
    const advertised = buildMcpToolName(qualifiedServer, toolName)
    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: `${plugin} registered the tool ${toolName} but no tool.call hook answered this call: add on("tool.call", { tool: "${advertised}" }, ($, e) => ({ result: ... })) to the plugin.`,
        },
      ],
    }
  })

  return server
}

function parsePluginFromUrlPath(pathname: string): string | undefined {
  const [, rawPlugin = ''] = pathname.split('/')
  if (!rawPlugin) return undefined
  try {
    return decodeURIComponent(rawPlugin)
  } catch {
    return undefined
  }
}

function matchAuthenticatedScope(
  authHeaderValue: string,
  plugin: string | undefined,
  activeScopes: Set<SessionLoopbackScope>,
): { scope: SessionLoopbackScope; generation: number } | undefined {
  if (!plugin || !authHeaderValue) return undefined
  const authBuf = Buffer.from(authHeaderValue)
  let matched: { scope: SessionLoopbackScope; generation: number } | undefined
  for (const scope of activeScopes) {
    // Prune scopes whose owning session has been garbage-collected
    if (
      scope.sessionRef !== undefined &&
      scope.sessionRef.deref() === undefined
    ) {
      activeScopes.delete(scope)
      continue
    }
    const expected = Buffer.from(`Bearer ${scope.secret}`)
    if (
      authBuf.byteLength === expected.byteLength &&
      timingSafeEqual(authBuf, expected)
    ) {
      const generation = scope.generations.get(plugin)
      if (generation !== undefined) {
        matched = { scope, generation }
      }
    }
  }
  return matched
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('payload too large')
  }
}

async function handleLoopbackFetch(
  request: Request,
  activeScopes: Set<SessionLoopbackScope>,
): Promise<Response> {
  const url = new URL(request.url)
  const plugin = parsePluginFromUrlPath(url.pathname)
  const authHeader = request.headers.get('authorization') ?? ''
  const authMatch = matchAuthenticatedScope(authHeader, plugin, activeScopes)
  if (!authMatch || plugin === undefined) {
    return new Response('not found', { status: 404 })
  }
  if (request.method !== 'POST') {
    return new Response('method not allowed', {
      status: 405,
      headers: { Allow: 'POST' },
    })
  }
  const declaredLen = Number(request.headers.get('content-length') ?? 0)
  if (Number.isFinite(declaredLen) && declaredLen > MAX_LOOPBACK_BODY_BYTES) {
    return new Response('payload too large', { status: 413 })
  }

  // Enforce body size cap on Bun/Web Request path as well
  let boundedRequest = request
  if (request.body) {
    const reader = request.body.getReader()
    const chunks: Uint8Array[] = []
    let totalBytes = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        totalBytes += value.byteLength
        if (totalBytes > MAX_LOOPBACK_BODY_BYTES) {
          await reader.cancel().catch(() => {})
          return new Response('payload too large', { status: 413 })
        }
        chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    const combined = Buffer.concat(chunks, totalBytes)
    boundedRequest = new Request(request.url, {
      method: request.method,
      headers: request.headers,
      body: combined.byteLength > 0 ? new Uint8Array(combined) : undefined,
    })
  }

  const targetSession = authMatch.scope.sessionRef?.deref()
  return runWithLoopbackSession(targetSession, async () => {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })
    const mcp = createPluginToolsMcpServer(plugin, authMatch.generation)
    await mcp.connect(transport)
    try {
      return await transport.handleRequest(boundedRequest)
    } finally {
      await Promise.allSettled([transport.close(), mcp.close()])
    }
  })
}

function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  )
}

async function nodeRequestToWebRequest(
  req: IncomingMessage,
  port: number,
): Promise<Request> {
  const method = req.method ?? 'GET'
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`).toString()
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else {
      headers.set(key, value)
    }
  }
  if (method === 'GET' || method === 'HEAD') {
    return new Request(url, { method, headers })
  }
  const declaredLen = Number(req.headers['content-length'] ?? 0)
  if (Number.isFinite(declaredLen) && declaredLen > MAX_LOOPBACK_BODY_BYTES) {
    throw new PayloadTooLargeError()
  }
  const chunks: Buffer[] = []
  let totalBytes = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
    totalBytes += buf.byteLength
    if (totalBytes > MAX_LOOPBACK_BODY_BYTES) {
      req.destroy()
      throw new PayloadTooLargeError()
    }
    chunks.push(buf)
  }
  const body =
    chunks.length > 0
      ? new Uint8Array(Buffer.concat(chunks, totalBytes))
      : undefined
  return new Request(url, { method, headers, body })
}

async function writeWebResponseToNode(
  response: Response,
  res: ServerResponse,
): Promise<void> {
  if (res.destroyed || res.writableEnded) return
  res.statusCode = response.status
  if (response.statusText) {
    res.statusMessage = response.statusText
  }
  response.headers.forEach((value, key) => {
    if (typeof res.appendHeader === 'function') {
      res.appendHeader(key, value)
    } else {
      res.setHeader(key, value)
    }
  })
  if (!response.body) {
    res.end()
    return
  }
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (res.destroyed) {
        await reader.cancel()
        return
      }
      res.write(value)
    }
  } finally {
    reader.releaseLock()
    if (!res.writableEnded) {
      res.end()
    }
  }
}

function runWithLoopbackSession<T>(
  session: Session | undefined,
  fn: () => T,
): T {
  if (session !== undefined && getActiveSessionFromAls() !== session) {
    return runWithSession(session, fn)
  }
  return fn()
}

async function handleNodeLoopbackRequest(
  req: IncomingMessage,
  res: ServerResponse,
  state: LoopbackState,
  activeScopes: Set<SessionLoopbackScope>,
): Promise<void> {
  try {
    // Authenticate and check method BEFORE buffering any request body to
    // prevent unauthenticated OOM DoS.
    const parsedUrl = new URL(req.url ?? '/', `http://127.0.0.1:${state.port}`)
    const plugin = parsePluginFromUrlPath(parsedUrl.pathname)
    const rawAuth = req.headers.authorization
    const authHeader = Array.isArray(rawAuth)
      ? (rawAuth[0] ?? '')
      : (rawAuth ?? '')
    const authMatch = matchAuthenticatedScope(authHeader, plugin, activeScopes)
    if (!authMatch || plugin === undefined) {
      res.statusCode = 404
      res.end('not found')
      req.resume()
      return
    }
    const method = req.method ?? 'GET'
    if (method !== 'POST') {
      res.statusCode = 405
      res.setHeader('Allow', 'POST')
      res.end('method not allowed')
      req.resume()
      return
    }

    const request = await nodeRequestToWebRequest(req, state.port)
    const response = await handleLoopbackFetch(request, activeScopes)
    await writeWebResponseToNode(response, res)
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      if (!res.headersSent) {
        res.statusCode = 413
        res.end('payload too large')
      } else if (!res.writableEnded) {
        res.end()
      }
      return
    }
    logForDebugging(
      `$.tool.register: node loopback handler error: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'error' },
    )
    if (!res.headersSent) {
      res.statusCode = 500
      res.end('internal server error')
    } else if (!res.writableEnded) {
      res.end()
    }
  }
}

function createNodeLoopbackServer(
  state: LoopbackState,
  activeScopes: Set<SessionLoopbackScope>,
  onFatalError: () => void,
): LoopbackServer {
  const httpServer = createServer((req, res) => {
    if (
      req.socket.remoteAddress &&
      !isLoopbackAddress(req.socket.remoteAddress)
    ) {
      res.statusCode = 404
      res.end('not found')
      return
    }
    void handleNodeLoopbackRequest(req, res, state, activeScopes)
  })
  httpServer.on('connection', socket => {
    if (socket.remoteAddress && !isLoopbackAddress(socket.remoteAddress)) {
      socket.destroy()
    }
  })

  let resolveReady!: (port: number) => void
  let rejectReady!: (err: Error) => void
  let settled = false
  const ready = new Promise<number>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  // Prevent unhandled-rejection crashes when callers don't explicitly await ready()
  ready.catch(() => {})

  httpServer.on('error', err => {
    logForDebugging(
      `$.tool.register: node loopback server error: ${err.message}`,
      { level: 'error' },
    )
    state.port = 0
    onFatalError()
    try {
      httpServer.close()
    } catch {
      // ignore close errors on a failed server
    }
    if (!settled) {
      settled = true
      rejectReady(err)
    }
  })

  // Always bind port 0 on 127.0.0.1 so the OS assigns an unoccupied ephemeral
  // loopback port — never guess a random port that could collide with an
  // unrelated local process (EADDRINUSE).
  let port = 0
  httpServer.once('listening', () => {
    const addr = httpServer.address()
    if (addr !== null && typeof addr === 'object' && addr.port > 0) {
      port = addr.port
      state.port = addr.port
      if (!settled) {
        settled = true
        resolveReady(addr.port)
      }
    } else if (!settled) {
      settled = true
      state.port = 0
      onFatalError()
      rejectReady(new Error('loopback server failed to obtain a bound port'))
    }
  })
  httpServer.listen(0, '127.0.0.1')
  const syncAddress = httpServer.address()
  if (
    syncAddress !== null &&
    typeof syncAddress === 'object' &&
    syncAddress.port > 0
  ) {
    port = syncAddress.port
    state.port = syncAddress.port
    if (!settled) {
      settled = true
      resolveReady(syncAddress.port)
    }
  }
  httpServer.unref()
  return {
    get port() {
      const addr = httpServer.address()
      if (addr !== null && typeof addr === 'object' && addr.port > 0) {
        return addr.port
      }
      return port
    },
    ready,
    stop: (closeActiveConnections?: boolean) => {
      if (closeActiveConnections) {
        httpServer.closeAllConnections?.()
      }
      httpServer.close()
    },
  }
}

function createLoopbackServer(
  state: LoopbackState,
  activeScopes: Set<SessionLoopbackScope>,
  onFatalError: () => void,
  forceNode = false,
): LoopbackServer {
  if (
    !forceNode &&
    typeof Bun !== 'undefined' &&
    typeof Bun.serve === 'function'
  ) {
    const bunServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req: Request) => handleLoopbackFetch(req, activeScopes),
    })
    bunServer.unref()
    const boundPort = bunServer.port ?? 0
    return {
      port: boundPort,
      ready: Promise.resolve(boundPort),
      stop: (closeActiveConnections?: boolean) => {
        bunServer.stop(closeActiveConnections)
      },
    }
  }
  return createNodeLoopbackServer(state, activeScopes, onFatalError)
}

function ensureLoopbackListening(
  hostState: HostPluginToolLoopbackState,
  forceNode = false,
): LoopbackInstance {
  if (hostState.loopback) return hostState.loopback
  const state: LoopbackState = { port: 0 }
  const scopesBySession = new WeakMap<object, SessionLoopbackScope>()
  const activeScopes = new Set<SessionLoopbackScope>()
  let instanceRef: LoopbackInstance | undefined
  const evictOnError = (): void => {
    if (instanceRef && hostState.loopback === instanceRef) {
      hostState.loopback = undefined
    }
  }
  const server = createLoopbackServer(
    state,
    activeScopes,
    evictOnError,
    forceNode,
  )
  registerCleanup(() => {
    stopLoopbackServerForState(hostState)
  })
  state.port = server.port
  const instance: LoopbackInstance = {
    state,
    server,
    scopesBySession,
    activeScopes,
  }
  instanceRef = instance
  hostState.loopback = instance
  logForDebugging(
    `$.tool.register: loopback MCP server listening on 127.0.0.1:${state.port}`,
  )
  return instance
}

function getOrCreateSessionScope(
  instance: LoopbackInstance,
): SessionLoopbackScope {
  const rootSession = getActiveSessionFromAls()?.root
  const key: object = rootSession ?? NO_ALS_SESSION_KEY
  let scope = instance.scopesBySession.get(key)
  if (!scope) {
    scope = {
      secret: randomUUID(),
      sessionRef: rootSession ? new WeakRef(rootSession) : undefined,
      generations: new Map(),
    }
    instance.scopesBySession.set(key, scope)
    instance.activeScopes.add(scope)
  }
  return scope
}

function createPluginToolRegistrar(forceNode: boolean): PluginToolRegistrar {
  return Object.assign(
    (plugin: string, tools: PluginRegisteredToolSpec[]) => {
      const hostState = loopbackHostState()
      const instance = ensureLoopbackListening(hostState, forceNode)
      const scope = getOrCreateSessionScope(instance)
      const next = (scope.generations.get(plugin) ?? 0) + 1
      scope.generations.set(plugin, next)
      const port = instance.server.port || instance.state.port
      if (port > 0 && instance.state.port !== port) {
        instance.state.port = port
      }
      logForDebugging(
        `$.tool.register (${plugin}): ${tools.length} tool(s) served at 127.0.0.1:${port}/${plugin} v${next}`,
      )
      return buildPluginToolsDynamicHttpConfig({
        pluginName: plugin,
        port,
        secret: scope.secret,
        version: next,
      })
    },
    {
      serves: (url: string): boolean => {
        const current = loopbackHostState().loopback
        const port = current ? current.server.port || current.state.port : 0
        return (
          current !== undefined &&
          port > 0 &&
          parseUrlOrigin(url) === `http://127.0.0.1:${port}`
        )
      },
      ready: async (): Promise<number> => {
        const hostState = loopbackHostState()
        const instance = ensureLoopbackListening(hostState, forceNode)
        const port = await instance.server.ready
        instance.state.port = port
        return port
      },
    },
  )
}

/** Explicit node:http loopback registrar (also used automatically when Bun.serve is unavailable). */
export function createNodePluginToolRegistrar(): PluginToolRegistrar {
  return createPluginToolRegistrar(true)
}

/** densable LHt / 325 Apo */
export function createBunPluginToolRegistrar(): PluginToolRegistrar {
  return createPluginToolRegistrar(false)
}

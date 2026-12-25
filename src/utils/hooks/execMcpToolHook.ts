import { setTimeout as delay } from 'node:timers/promises'
import type { HookEvent } from 'src/entrypoints/agentSdkTypes.js'
import type {
  ConnectedMCPServer,
  MCPServerConnection,
} from 'src/services/mcp/types.js'
import { isAccountMemoryTool } from '../../services/mcp/accountMemoryMcp.js'
import { getMcpTimeoutMs } from '../../services/mcp/mcpConnectTimeout.js'
import { createCombinedAbortSignal } from '../combinedAbortSignal.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import { getBootstrapSession } from '../sessionRoot.js'
import type { McpToolHook } from '../settings/types.js'

const NON_BLOCKING_EVENTS = new Set<string>([
  'Notification',
  'SessionStart',
  'SessionEnd',
  'Setup',
  'StopFailure',
  'Interrupt',
  'SubagentStart',
  'PostToolUseFailure',
  'PostCompact',
  'PostModelSwitch',
  'PermissionDenied',
  'WorktreeCreate',
  'WorktreeRemove',
  'InstructionsLoaded',
  'CwdChanged',
  'FileChanged',
  'DirectoryAdded',
  'MessageDisplay',
  'StatusLine',
  'FileSuggestion',
])
const MEMORY_READ_TOOLS = new Set([
  'memory_read',
  'memory_list',
  'memory_search',
])

export type McpToolHookResult = {
  ok: boolean
  body: string
  error?: string
  aborted?: boolean
  withheld?: boolean
  connectionOrSessionLost?: boolean
}

const MCP_CONNECTION_OR_SESSION_LOST_RE =
  /not connected|connection closed|transport dropped|invalid session|session expired|session not found|session.*lost|server.*closed|socket hang up|econnrefused|econnreset|epipe|fetch failed|failed to reconnect|mcp error -32000/i

const MCP_FAIL_CLOSED_EXCLUDED_EVENTS = new Set<string>([
  ...NON_BLOCKING_EVENTS,
  'Stop',
  'SubagentStop',
  'TaskCompleted',
  'TeammateIdle',
])

export function isMcpToolHookConnectionOrSessionLostError(
  error: unknown,
): boolean {
  if (!error) return false
  if (typeof error === 'string') {
    return MCP_CONNECTION_OR_SESSION_LOST_RE.test(error)
  }
  if (error instanceof Error) {
    if (
      error.name === 'McpSessionExpiredError' ||
      error.name === 'McpConnectionClosedError'
    ) {
      return true
    }
    if (MCP_CONNECTION_OR_SESSION_LOST_RE.test(error.message)) {
      return true
    }
    const code = (error as NodeJS.ErrnoException).code
    if (
      code === 'ECONNREFUSED' ||
      code === 'ECONNRESET' ||
      code === 'EPIPE' ||
      code === 'ENOTCONN'
    ) {
      return true
    }
  }
  return false
}

/**
 * Official 2.1.354 (#128): `mcp_tool` hooks retry once when their server
 * restarts or drops its connection instead of blocking by default. Set
 * `"onFailure": "block"` on the hook to block if the retry also fails.
 */
export function shouldFailClosedMcpToolHook(
  hook: { type: string; onFailure?: 'continue' | 'block' },
  hookEvent: HookEvent,
  result: Pick<McpToolHookResult, 'ok' | 'error' | 'connectionOrSessionLost'>,
): boolean {
  if (hook.type !== 'mcp_tool') return false
  if (result.ok) return false
  if (hook.onFailure !== 'block') return false
  if (MCP_FAIL_CLOSED_EXCLUDED_EVENTS.has(hookEvent)) return false
  return (
    result.connectionOrSessionLost === true ||
    isMcpToolHookConnectionOrSessionLostError(result.error)
  )
}

/** densable jzo: interpolation preserves non-string values and recursively visits containers. */
export function interpolateMcpHookInput(
  input: Record<string, unknown>,
  hookInput: unknown,
): Record<string, unknown> {
  const interpolate = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.replace(
        /\$\{([a-zA-Z_][a-zA-Z0-9_.]*)\}/g,
        (_, path: string) => {
          let resolved: unknown = hookInput
          for (const key of path.split('.')) {
            if (resolved === null || typeof resolved !== 'object') return ''
            resolved = (resolved as Record<string, unknown>)[key]
          }
          if (resolved === undefined || resolved === null) return ''
          return typeof resolved === 'object'
            ? JSON.stringify(resolved)
            : String(resolved)
        },
      )
    }
    if (Array.isArray(value)) return value.map(interpolate)
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, interpolate(entry)]),
      )
    }
    return value
  }
  return interpolate(input) as Record<string, unknown>
}

function currentClients(): readonly MCPServerConnection[] | undefined {
  const clients = getBootstrapSession().mcpSessionWiring.clientsFromAccessor()
  return Array.isArray(clients) ? clients : undefined
}

async function waitForClient(
  name: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<MCPServerConnection | undefined> {
  let deadline = Date.now() + timeoutMs
  let retryBounded = false
  for (;;) {
    const client = currentClients()?.find(candidate => candidate.name === name)
    if (client?.type !== 'pending') return client
    if (!retryBounded && client.reconnectAttempt !== undefined) {
      deadline = Math.min(deadline, Date.now() + 5000)
      retryBounded = true
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0 || signal?.aborted) return undefined
    try {
      await delay(Math.min(50, remaining), undefined, { signal })
    } catch {
      return undefined
    }
  }
}

function memoryHookWithheld(
  client: ConnectedMCPServer,
  toolName: string,
): boolean {
  if (!isAccountMemoryTool(client, 'memory_read')) return false
  const capability = client.capabilities.experimental?.['anthropic/memory']
  if (capability !== undefined) {
    if (
      capability === null ||
      typeof capability !== 'object' ||
      Array.isArray(capability)
    )
      return true
    const mode = capability.subagent_memory
    if (
      mode !== undefined &&
      mode !== 'all' &&
      mode !== 'read_only' &&
      mode !== 'none'
    )
      return true
    if (mode === 'none') return true
  }
  return !MEMORY_READ_TOOLS.has(toolName)
}

/** densable GFe: invokes an already configured server and returns raw hook output. */
export async function execMcpToolHook(
  hook: McpToolHook,
  hookEvent: HookEvent,
  jsonInput: string,
  clients?: readonly MCPServerConnection[],
  signal?: AbortSignal,
  defaultTimeoutMs = 600_000,
): Promise<McpToolHookResult> {
  const available = clients ?? currentClients()
  if (available === undefined) {
    const error = `mcp_tool hooks are not available for the '${hookEvent}' hook event (no MCP client context)`
    logForDebugging(`Hooks: mcp_tool hook skipped — ${error}`, {
      level: 'warn',
    })
    return { ok: false, body: '', error }
  }
  const timeoutMs = hook.timeout ? hook.timeout * 1000 : defaultTimeoutMs
  const deadline = Date.now() + timeoutMs
  let client = available.find(candidate => candidate.name === hook.server)
  if (client === undefined && clients !== undefined) {
    client = currentClients()?.find(candidate => candidate.name === hook.server)
  }
  if (client?.type === 'pending' && !NON_BLOCKING_EVENTS.has(hookEvent)) {
    client =
      (await waitForClient(
        hook.server,
        Math.min(timeoutMs, getMcpTimeoutMs()),
        signal,
      )) ?? client
  }
  // Official 2.1.354 (#69): if the server is in `failed` state (e.g. a remote
  // HTTPS server previously refused connections), attempt a forced reconnect
  // instead of leaving `mcp_tool` hooks permanently skipped/off.
  if (client?.type !== 'connected') {
    const ensureConnectedForRecovery =
      getBootstrapSession().host.mcpProcessWiring.ensureConnectedClient() as
        | ((
            client: MCPServerConnection,
            options?: {
              signal?: AbortSignal
              timeoutMs: number
              context: string
              forceReconnect?: boolean
            },
          ) => Promise<ConnectedMCPServer>)
        | undefined
    if (
      client?.type === 'failed' &&
      ensureConnectedForRecovery &&
      !NON_BLOCKING_EVENTS.has(hookEvent)
    ) {
      const remainingBeforeRecovery = deadline - Date.now()
      if (remainingBeforeRecovery > 0 && !signal?.aborted) {
        try {
          const recovered = await ensureConnectedForRecovery(client, {
            signal,
            timeoutMs: Math.min(remainingBeforeRecovery, getMcpTimeoutMs()),
            context: 'mcp_tool hook recovery',
            forceReconnect: true,
          })
          if (recovered?.type === 'connected') {
            client = recovered
          }
        } catch (recoveryErr) {
          logForDebugging(
            `Hooks: mcp_tool hook recovery reconnect failed for '${hook.server}': ${errorMessage(recoveryErr)}`,
            { level: 'warn' },
          )
        }
      }
    }
  }
  if (signal?.aborted) return { ok: false, body: '', aborted: true }
  if (client?.type !== 'connected') {
    const error = `MCP server '${hook.server}' not connected`
    logForDebugging(`Hooks: mcp_tool hook skipped — ${error}`, {
      level: 'warn',
    })
    return { ok: false, body: '', error, connectionOrSessionLost: true }
  }
  const remaining = deadline - Date.now()
  if (remaining <= 0) return { ok: false, body: '', aborted: true }
  const combined = createCombinedAbortSignal(signal, { timeoutMs: remaining })
  try {
    const args = hook.input
      ? interpolateMcpHookInput(hook.input, JSON.parse(jsonInput))
      : {}
    const ensureConnected =
      getBootstrapSession().host.mcpProcessWiring.ensureConnectedClient() as
        | ((
            client: ConnectedMCPServer,
            options?: {
              signal?: AbortSignal
              timeoutMs: number
              context: string
              forceReconnect?: boolean
            },
          ) => Promise<ConnectedMCPServer>)
        | undefined
    if (!ensureConnected)
      return {
        ok: false,
        body: '',
        error: `MCP server '${hook.server}' not connected`,
        connectionOrSessionLost: true,
      }
    // Official 2.1.354 (#128): Retry once if the MCP server restarts or drops
    // its connection mid-call so the hook can recover without blocking.
    const maxAttempts = 2
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let attemptClient: ConnectedMCPServer = client
      if (attempt > 1) {
        const refreshed = currentClients()?.find(
          candidate => candidate.name === hook.server,
        )
        if (refreshed?.type === 'connected') {
          attemptClient = refreshed
        } else if (
          refreshed?.type === 'pending' &&
          !NON_BLOCKING_EVENTS.has(hookEvent)
        ) {
          const waited = await waitForClient(
            hook.server,
            Math.min(Math.max(1, deadline - Date.now()), getMcpTimeoutMs()),
            combined.signal,
          )
          if (waited?.type === 'connected') {
            attemptClient = waited
          }
        }
      }
      const attemptRemaining = deadline - Date.now()
      if (attemptRemaining <= 0 || combined.signal.aborted) {
        return { ok: false, body: '', aborted: true }
      }
      const connection = createCombinedAbortSignal(combined.signal, {
        timeoutMs: Math.min(attemptRemaining, getMcpTimeoutMs()),
      })
      let live: ConnectedMCPServer
      let onAbort: (() => void) | undefined
      try {
        try {
          const aborted = new Promise<never>((_, reject) => {
            onAbort = () =>
              reject(
                new Error('MCP hook connection timed out or was cancelled'),
              )
            if (connection.signal.aborted) onAbort()
            else
              connection.signal.addEventListener('abort', onAbort, {
                once: true,
              })
          })
          live = await Promise.race([
            ensureConnected(attemptClient, {
              signal: connection.signal,
              timeoutMs: Math.min(attemptRemaining, getMcpTimeoutMs()),
              context: 'mcp_tool hook',
              // Official 2.1.354 (#69): force a fresh reconnect on retry after
              // session expiry or connection drop (crucial in `claude -p`/SDK
              // where no UI loop replaces the stale client entry).
              ...(attempt > 1 ? { forceReconnect: true } : {}),
            }),
            aborted,
          ])
        } finally {
          if (onAbort) connection.signal.removeEventListener('abort', onAbort)
          connection.cleanup()
        }
        if (combined.signal.aborted) {
          return { ok: false, body: '', aborted: true }
        }
        if (memoryHookWithheld(live, hook.tool)) {
          const error = `The account memory server's ${hook.tool} is not available to a hook in this session`
          return { ok: false, body: '', error, withheld: true }
        }
        const memory = isAccountMemoryTool(live, 'memory_read')
        const result = await live.client.callTool(
          {
            name: hook.tool,
            arguments: args,
            ...(memory
              ? { _meta: { 'anthropic/memory.caller': 'worker' } }
              : {}),
          },
          {
            signal: combined.signal,
            timeout: Math.max(1, deadline - Date.now()),
          },
        )
        const body = Array.isArray(result.content)
          ? result.content
              .map(part =>
                part.type === 'text' ? part.text : `[${part.type}]`,
              )
              .join('\n')
          : ''
        // Official #1910: 16 MiB cap on returned MCP hook answer.
        if (Buffer.byteLength(body, 'utf8') > 16 * 1024 * 1024) {
          const error = `MCP tool "${hook.tool}" on server "${hook.server}" gave no answer that could be read, because a message from the server was too large, so this hook gave no verdict. If this keeps happening, the tool must send a smaller answer.`
          logForDebugging(`Hooks: mcp_tool hook refused — ${error}`, {
            level: 'warn',
          })
          return { ok: false, body: '', error, withheld: true }
        }
        return result.isError
          ? { ok: false, body, error: body || 'MCP tool returned an error' }
          : { ok: true, body }
      } catch (attemptError) {
        if (
          attempt < maxAttempts &&
          !combined.signal.aborted &&
          deadline - Date.now() > 0 &&
          isMcpToolHookConnectionOrSessionLostError(attemptError)
        ) {
          logForDebugging(
            `Hooks: mcp_tool hook '${hook.server}:${hook.tool}' lost connection (${errorMessage(attemptError)}); retrying once`,
            { level: 'warn' },
          )
          continue
        }
        throw attemptError
      }
    }
    return {
      ok: false,
      body: '',
      error: `MCP server '${hook.server}' not connected`,
      connectionOrSessionLost: true,
    }
  } catch (error) {
    const closeReason = (
      client as ConnectedMCPServer & {
        transportErrorState?: { closeReason?: string }
      }
    )?.transportErrorState?.closeReason
    const overflowReason =
      error instanceof Error &&
      (error.name === 'HttpBodyOverflowError' ||
        error.name === 'StdoutOverflowError' ||
        /exceeded.*16\s*m(?:i?b)?|larger than 16MB|stdout overflow|http body overflow/i.test(
          error.message,
        ))
        ? 'gave no answer that could be read, because a message from the server was too large'
        : closeReason === 'stdout overflow' ||
            closeReason === 'http body overflow'
          ? 'gave no answer that could be read, because a message from the server was too large'
          : undefined
    if (combined.signal.aborted && overflowReason === undefined) {
      return { ok: false, body: '', aborted: true }
    }
    const message = errorMessage(error)
    logForDebugging(`Hooks: mcp_tool hook error: ${message}`, {
      level: 'error',
    })
    if (overflowReason !== undefined) {
      return {
        ok: false,
        body: '',
        error: `MCP tool "${hook.tool}" on server "${hook.server}" ${overflowReason}, so this hook gave no verdict. If this keeps happening, the tool must send a smaller answer.`,
        withheld: true,
      }
    }
    if (isMcpToolHookConnectionOrSessionLostError(error)) {
      return {
        ok: false,
        body: '',
        error: message,
        connectionOrSessionLost: true,
      }
    }
    return { ok: false, body: '', error: message }
  } finally {
    combined.cleanup()
  }
}

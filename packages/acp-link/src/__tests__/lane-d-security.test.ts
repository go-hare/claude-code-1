import { afterEach, describe, expect, mock, test } from 'bun:test'
import { spawn } from 'node:child_process'
import type { WSContext } from 'hono/ws'
import { ProcessManager } from '../manager/manager.js'
import { dispatchJsonRpcMessage } from '../server/dispatch.js'
import {
  clients,
  getDefaultPermissionMode,
  getServerConfig,
  setServerConfig,
} from '../server/runtime-state.js'
import type { ClientState } from '../server/types.js'

describe('Lane D: acp-link bypassPermissions gate, session/delete, and ProcessManager.stop', () => {
  const prevPermMode = process.env.ACP_PERMISSION_MODE
  const prevConfig = getServerConfig()
  const prevDefaultPerm = getDefaultPermissionMode()

  afterEach(() => {
    clients.clear()
    setServerConfig({
      ...prevConfig,
      permissionMode: prevDefaultPerm,
    })
    if (prevPermMode === undefined) {
      delete process.env.ACP_PERMISSION_MODE
    } else {
      process.env.ACP_PERMISSION_MODE = prevPermMode
    }
  })

  test('P0-2: blocks bypassPermissions across session/new (_meta & top-level), session/set_mode, and session/set_config_option unless locally enabled', async () => {
    delete process.env.ACP_PERMISSION_MODE
    setServerConfig({
      port: 0,
      host: '127.0.0.1',
      command: 'claude',
      args: [],
      cwd: '/tmp',
    })

    const sent: Array<Record<string, unknown>> = []
    const ws = {
      readyState: 1,
      send(raw: string) {
        sent.push(JSON.parse(raw) as Record<string, unknown>)
      },
    } as unknown as WSContext

    const newSession = mock(async () => ({
      sessionId: 'sess-created',
      modes: null,
      models: null,
      configOptions: null,
    }))
    const setSessionMode = mock(async () => ({}))
    const setSessionConfigOption = mock(async () => ({ configOptions: [] }))
    const extMethod = mock(async () => ({}))

    const state = {
      process: { killed: false, exitCode: null },
      connection: {
        newSession,
        setSessionMode,
        setSessionConfigOption,
        extMethod,
      },
      sessionId: 'sess-1',
      pendingPermissions: new Map(),
      agentCapabilities: null,
      promptCapabilities: null,
      modelState: null,
      isAlive: true,
      protocolMode: 'jsonrpc',
      connectingPromise: null,
      inFlightPromptSessions: new Map([['prompt-99', 'sess-1']]),
      clientInfo: { name: 'test', version: '1.0' },
      clientCapabilities: {},
      lastInitResult: null,
      protocolVersion: 1,
      agentInfo: null,
    } as unknown as ClientState
    clients.set(ws, state)

    await dispatchJsonRpcMessage(ws, {
      jsonrpc: '2.0',
      id: 1,
      method: 'session/new',
      params: { cwd: '/tmp', _meta: { permissionMode: 'bypassPermissions' } },
    })
    await dispatchJsonRpcMessage(ws, {
      jsonrpc: '2.0',
      id: 2,
      method: 'session/new',
      params: { cwd: '/tmp', _meta: { permissionMode: 'bypass' } },
    })
    await dispatchJsonRpcMessage(ws, {
      jsonrpc: '2.0',
      id: 3,
      method: 'session/set_mode',
      params: { sessionId: 'sess-1', modeId: 'bypassPermissions' },
    })
    await dispatchJsonRpcMessage(ws, {
      jsonrpc: '2.0',
      id: 4,
      method: 'session/set_config_option',
      params: {
        sessionId: 'sess-1',
        configId: 'mode',
        value: 'bypassPermissions',
      },
    })

    expect(newSession).not.toHaveBeenCalled()
    expect(setSessionMode).not.toHaveBeenCalled()
    expect(setSessionConfigOption).not.toHaveBeenCalled()
    expect(
      sent.map(f => (f.error as { code?: number } | undefined)?.code),
    ).toEqual([-32602, -32602, -32602, -32602])

    sent.length = 0
    await dispatchJsonRpcMessage(ws, {
      jsonrpc: '2.0',
      id: 5,
      method: 'session/delete',
      params: { sessionId: 'sess-1' },
    })
    expect(extMethod).toHaveBeenCalledWith('session/delete', {
      sessionId: 'sess-1',
    })
    expect(state.sessionId).toBeNull()
    expect(state.inFlightPromptSessions.size).toBe(0)
    expect(sent).toEqual([{ jsonrpc: '2.0', id: 5, result: {} }])

    process.env.ACP_PERMISSION_MODE = 'bypassPermissions'
    sent.length = 0
    await dispatchJsonRpcMessage(ws, {
      jsonrpc: '2.0',
      id: 6,
      method: 'session/new',
      params: { cwd: '/tmp', _meta: { permissionMode: 'bypassPermissions' } },
    })
    await dispatchJsonRpcMessage(ws, {
      jsonrpc: '2.0',
      id: 7,
      method: 'session/set_mode',
      params: { sessionId: 'sess-created', modeId: 'bypassPermissions' },
    })
    await dispatchJsonRpcMessage(ws, {
      jsonrpc: '2.0',
      id: 8,
      method: 'session/set_config_option',
      params: {
        sessionId: 'sess-created',
        configId: 'mode',
        value: 'bypassPermissions',
      },
    })
    expect(newSession).toHaveBeenCalledTimes(1)
    expect(setSessionMode).toHaveBeenCalledTimes(1)
    expect(setSessionConfigOption).toHaveBeenCalledTimes(1)
  })

  test('P1-23: ProcessManager.stop awaits exit with SIGKILL escalation before marking stopped or allowing remove()', async () => {
    const pm = new ProcessManager()
    const child = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const pid = child.pid!
    try {
      const internal = pm as unknown as {
        instances: Map<string, Record<string, unknown>>
        processes: Map<string, { child: typeof child }>
      }
      internal.instances.set('inst-sigkill', {
        id: 'inst-sigkill',
        group: 'g1',
        command: 'stub',
        status: 'running',
        pid,
        startTime: Date.now(),
        exitCode: null,
        logs: [],
        subscribers: new Set(),
      })
      internal.processes.set('inst-sigkill', { child })

      const stopPromise = pm.stop('inst-sigkill', 80)
      expect(pm.get('inst-sigkill')?.status).toBe('running')
      expect(pm.remove('inst-sigkill')).toBe(false)

      expect(await stopPromise).toBe(true)
      expect(pm.get('inst-sigkill')?.status).toBe('stopped')

      let stillAlive = false
      try {
        process.kill(pid, 0)
        stillAlive = true
      } catch {
        stillAlive = false
      }
      expect(stillAlive).toBe(false)
      expect(pm.remove('inst-sigkill')).toBe(true)
    } finally {
      try {
        child.kill('SIGKILL')
      } catch {}
    }
  })
})

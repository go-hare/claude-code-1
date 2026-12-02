import { afterEach, describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { WebSocketServer } from 'ws'
import { monitorSocketRegistry } from '../../services/artifactAutoReact/oF.js'
import type { AppState } from '../../state/AppState.js'
import type { AgentId } from '../../types/ids.js'
import { runCleanupFunctions } from '../../utils/cleanupRegistry.js'
import {
  getCommandQueue,
  resetCommandQueue,
} from '../../utils/messageQueueManager.js'
import {
  resolveMonitorWsUrl,
  spawnMonitorWebSocket,
} from '../../utils/monitorWsSpawn.js'
import { runWithNewHostSession } from '../../utils/sessionRoot.js'
import { createTaskRegistry } from '../../utils/taskRegistry.js'
import {
  completeAgentTask,
  failAgentTask,
  killAsyncAgent,
  registerAsyncAgent,
} from '../LocalAgentTask/LocalAgentTask.js'
import { killTask } from '../LocalShellTask/killShellTasks.js'
import {
  backgroundTask,
  spawnShellTask,
} from '../LocalShellTask/LocalShellTask.js'
import {
  registerCompletionHook,
  RemoteAgentTask,
} from '../RemoteAgentTask/RemoteAgentTask.js'

afterEach(() => {
  resetCommandQueue()
})

describe('D-H13: MonitorWs multi-host ALS capture & wss: DNS-rebinding pinning', () => {
  test('resolveMonitorWsUrl returns pinned custom lookup for unproxied wss: preventing DNS rebinding', async () => {
    let dnsCalls = 0
    const fakeDns = (async () => {
      dnsCalls++
      // Second lookup would rebind to metadata IP if invoked
      return [
        {
          address: dnsCalls === 1 ? '93.184.216.34' : '169.254.169.254',
          family: 4,
        },
      ]
    }) as unknown as Parameters<typeof resolveMonitorWsUrl>[2]

    const resolved = await resolveMonitorWsUrl(
      'wss://stream.example.com:8443/ws',
      {},
      fakeDns,
    )
    expect(dnsCalls).toBe(1)
    expect(resolved.url).toBe('wss://stream.example.com:8443/ws')
    expect(typeof resolved.lookup).toBe('function')

    // Invoke custom lookup directly in both single-address and `{ all: true }` modes
    const single = await new Promise<{ address: string; family: number }>(
      (resolve, reject) => {
        resolved.lookup!('stream.example.com', {}, (err, address, family) => {
          if (err) reject(err)
          else resolve({ address: String(address), family: Number(family) })
        })
      },
    )
    expect(single).toEqual({ address: '93.184.216.34', family: 4 })

    const allRes = await new Promise<unknown>((resolve, reject) => {
      resolved.lookup!('stream.example.com', { all: true }, (err, addrs) => {
        if (err) reject(err)
        else resolve(addrs)
      })
    })
    expect(allRes).toEqual([{ address: '93.184.216.34', family: 4 }])

    // Mismatched hostname is refused by pinned lookup
    await expect(
      new Promise((resolve, reject) => {
        resolved.lookup!('evil.other.com', {}, (err, addr) => {
          if (err) reject(err)
          else resolve(addr)
        })
      }),
    ).rejects.toThrow(/refused unexpected hostname/)
    // DNS was NEVER queried a second time
    expect(dnsCalls).toBe(1)
  })

  test('spawnMonitorWebSocket under non-default SessionHost delivers frames & cleans up inside that host', async () => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    const addr = wss.address() as { port: number }
    wss.on('connection', ws => {
      ws.send('hello-isolated-host')
    })

    const prevNoProxy = process.env.NO_PROXY
    process.env.NO_PROXY = '*'
    try {
      let defaultQueueHadEvent = false
      await runWithNewHostSession({}, async () => {
        let app = { tasks: {} } as unknown as AppState
        const setAppState = (updater: (prev: AppState) => AppState): void => {
          app = updater(app)
        }
        const registry = createTaskRegistry(() => app, setAppState)
        const { taskId } = await spawnMonitorWebSocket({
          url: `ws://127.0.0.1:${addr.port}`,
          description: 'isolated-host-ws',
          persistent: true,
          timeoutMs: 5000,
          setAppState,
          taskRegistry: registry,
        })

        // Wait for message + debounce flush (200ms) inside this non-default host
        for (let i = 0; i < 60; i++) {
          const items = getCommandQueue()
          if (
            items.some(
              c =>
                typeof c.value === 'string' &&
                c.value.includes('hello-isolated-host'),
            )
          ) {
            break
          }
          await Bun.sleep(25)
        }

        const hostItems = getCommandQueue()
        expect(
          hostItems.some(
            c =>
              typeof c.value === 'string' &&
              c.value.includes('hello-isolated-host'),
          ),
        ).toBe(true)
        expect(monitorSocketRegistry.get(taskId)).toBeDefined()

        // Cleanup runs inside captured non-default host and tears down socket/task
        await runCleanupFunctions()
        expect(monitorSocketRegistry.get(taskId)).toBeUndefined()
        expect(registry.get(taskId)?.status).toBe('killed')
        resetCommandQueue()
      })

      defaultQueueHadEvent = getCommandQueue().some(
        c =>
          typeof c.value === 'string' &&
          c.value.includes('hello-isolated-host'),
      )
      expect(defaultQueueHadEvent).toBe(false)
    } finally {
      if (prevNoProxy === undefined) delete process.env.NO_PROXY
      else process.env.NO_PROXY = prevNoProxy
      wss.close()
    }
  })
})

describe('D-H14 & D-M5: Shell, LocalAgent, and RemoteAgent lifecycle & pure updater fixes', () => {
  test('killShellTasks.killTask succeeds in diskless mode and executes side effects outside setAppState updater', async () => {
    await runWithNewHostSession({ diskless: true }, () => {
      let killCalls = 0
      let cleanupCalls = 0
      let unregisterCalls = 0
      let app = {
        tasks: {
          'shell-1': {
            id: 'shell-1',
            type: 'local_bash',
            status: 'running',
            description: 'sleep',
            command: 'sleep 10',
            startTime: Date.now(),
            outputFile: '',
            outputOffset: 0,
            notified: false,
            isBackgrounded: true,
            agentId: 'owner-agent' as AgentId,
            shellCommand: {
              kill: () => {
                killCalls++
              },
              cleanup: () => {
                cleanupCalls++
              },
            },
            unregisterCleanup: () => {
              unregisterCalls++
            },
          },
          'owner-agent': {
            id: 'owner-agent',
            type: 'local_agent',
            status: 'completed',
            description: 'owner',
            startTime: Date.now(),
            outputFile: '',
            outputOffset: 0,
            notified: false,
            keepaliveReasons: new Set(['bash:shell-1']),
          },
        },
      } as unknown as AppState

      // Simulate React StrictMode double-invoking the state updater
      const setAppState = (updater: (prev: AppState) => AppState): void => {
        updater(app)
        app = updater(app)
      }
      const registry = createTaskRegistry(() => app, setAppState)

      expect(() => killTask('shell-1', registry)).not.toThrow()
      expect(killCalls).toBe(1)
      expect(cleanupCalls).toBe(1)
      expect(unregisterCalls).toBe(1)
      expect(app.tasks['shell-1']?.status).toBe('killed')
      const ownerTask = app.tasks['owner-agent'] as {
        keepaliveReasons?: Set<string>
      }
      expect(ownerTask.keepaliveReasons?.size).toBe(0)
    })
  })

  test('LocalShellTask spawnShellTask calls unregisterCleanup on exit and handles rejected shellCommand.result', async () => {
    await runWithNewHostSession({}, async () => {
      let app = { tasks: {} } as unknown as AppState
      const setAppState = (updater: (prev: AppState) => AppState): void => {
        app = updater(app)
      }
      let rejectResult!: (err: Error) => void
      const resultPromise = new Promise<never>((_resolve, reject) => {
        rejectResult = reject
      })
      let killCalls = 0
      const fakeShell = {
        taskOutput: {
          taskId: `sh-rej-${Date.now()}`,
          flush: async () => {},
          clear: () => {},
        },
        background: () => true,
        kill: () => {
          killCalls++
        },
        cleanup: () => {},
        result: resultPromise,
      }
      const handle = await spawnShellTask(
        {
          command: 'bad-cmd',
          description: 'bad-cmd',
          shellCommand: fakeShell as never,
        },
        {
          getAppState: () => app,
          setAppState,
        } as never,
      )
      rejectResult(new Error('synthetic spawn failure'))
      const settled = await handle.settled
      expect(settled.terminalNotification).toBeUndefined()
      expect(app.tasks[handle.taskId]?.status).toBe('failed')
      // Cleanup callback was unregistered on failure, so process shutdown won't re-kill
      await runCleanupFunctions()
      expect(killCalls).toBe(0)
    })
  })

  test('LocalShellTask backgroundTask returns false without attaching duplicate handlers when already backgrounded', () => {
    let app = {
      tasks: {
        'bg-already': {
          id: 'bg-already',
          type: 'local_bash',
          status: 'running',
          description: 'already-bg',
          command: 'echo hi',
          startTime: Date.now(),
          outputFile: '',
          outputOffset: 0,
          notified: false,
          isBackgrounded: true,
          shellCommand: {
            background: () => true,
            result: new Promise(() => {}),
          },
        },
      },
    } as unknown as AppState
    const registry = createTaskRegistry(
      () => app,
      u => {
        app = u(app)
      },
    )
    expect(backgroundTask('bg-already', registry)).toBe(false)
  })

  test('LocalAgentTask killAsyncAgent/completeAgentTask/failAgentTask keep updaters pure under StrictMode double-invoke', () => {
    let abortCount = 0
    let unregCount = 0
    const ac = new AbortController()
    const origAbort = ac.abort.bind(ac)
    ac.abort = () => {
      abortCount++
      origAbort()
    }
    let app = {
      tasks: {
        'a-kill': {
          id: 'a-kill',
          type: 'local_agent',
          status: 'running',
          agentId: 'a-kill',
          description: 'worker',
          prompt: 'hi',
          startTime: Date.now(),
          outputFile: '',
          outputOffset: 0,
          notified: false,
          abortController: ac,
          unregisterCleanup: () => {
            unregCount++
          },
          keepaliveReasons: new Set(),
        },
        'a-complete': {
          id: 'a-complete',
          type: 'local_agent',
          status: 'running',
          agentId: 'a-complete',
          description: 'worker2',
          prompt: 'hi',
          startTime: Date.now(),
          outputFile: '',
          outputOffset: 0,
          notified: false,
          unregisterCleanup: () => {
            unregCount++
          },
          keepaliveReasons: new Set(),
        },
        'a-fail': {
          id: 'a-fail',
          type: 'local_agent',
          status: 'running',
          agentId: 'a-fail',
          description: 'worker3',
          prompt: 'hi',
          startTime: Date.now(),
          outputFile: '',
          outputOffset: 0,
          notified: false,
          unregisterCleanup: () => {
            unregCount++
          },
          keepaliveReasons: new Set(),
        },
      },
    } as unknown as AppState

    const strictSetAppState = (updater: (prev: AppState) => AppState): void => {
      updater(app)
      app = updater(app)
    }
    const registry = createTaskRegistry(() => app, strictSetAppState)

    killAsyncAgent('a-kill', registry, 'user')
    completeAgentTask(
      {
        agentId: 'a-complete',
        content: [{ type: 'text', text: 'done' }],
        totalTokens: 10,
        totalToolUseCount: 1,
        totalDurationMs: 5,
      } as never,
      registry,
    )
    failAgentTask('a-fail', 'boom', registry)

    expect(abortCount).toBe(1)
    expect(unregCount).toBe(3)
    expect(app.tasks['a-kill']?.status).toBe('killed')
    expect(app.tasks['a-complete']?.status).toBe('completed')
    expect(app.tasks['a-fail']?.status).toBe('failed')
  })

  test('LocalAgentTask registerAsyncAgent captures ALS for cleanup in non-default host', async () => {
    await runWithNewHostSession({}, async () => {
      let app = { tasks: {} } as unknown as AppState
      const setAppState = (updater: (prev: AppState) => AppState): void => {
        app = updater(app)
      }
      const task = registerAsyncAgent({
        agentId: `als-agent-${Date.now()}`,
        description: 'test-als',
        prompt: 'work',
        selectedAgent: {
          agentType: 'general-purpose',
          whenToUse: '',
          tools: [],
          source: 'built-in',
        } as never,
        setAppState,
        getAppState: () => app,
      })
      expect(app.tasks[task.id]?.status).toBe('running')
      await runCleanupFunctions()
      expect(app.tasks[task.id]?.status).toBe('killed')
    })
  })

  test('RemoteAgentTask.kill invokes completionHook and cleans up cleanly', async () => {
    await runWithNewHostSession({ diskless: true }, async () => {
      const hookCalls: Array<{ taskId: string; meta: unknown }> = []
      registerCompletionHook('remote-agent', (id, meta) => {
        hookCalls.push({ taskId: id, meta })
      })

      let app = {
        tasks: {
          'rem-1': {
            id: 'rem-1',
            type: 'remote_agent',
            remoteTaskType: 'remote-agent',
            remoteTaskMetadata: { lockKey: 'singleton-1' },
            status: 'running',
            sessionId: 'sess-rem-1',
            command: 'run',
            title: 'Remote job',
            description: 'Remote job',
            todoList: [],
            log: [],
            pollStartedAt: Date.now(),
            startTime: Date.now(),
            outputFile: '',
            outputOffset: 0,
            notified: false,
          },
        },
      } as unknown as AppState
      const registry = createTaskRegistry(
        () => app,
        u => {
          app = u(app)
        },
      )

      await RemoteAgentTask.kill('rem-1', registry)
      expect(app.tasks['rem-1']?.status).toBe('killed')
      expect(hookCalls).toEqual([
        { taskId: 'rem-1', meta: { lockKey: 'singleton-1' } },
      ])
    })

    // Also verify bounded log + timer unref in RemoteAgentTask source
    const src = readFileSync(
      join(import.meta.dir, '../RemoteAgentTask/RemoteAgentTask.tsx'),
      'utf8',
    )
    expect(src).toContain('MAX_REMOTE_LOG_EVENTS')
    expect(src).toContain('pollTimer.unref?.()')
    expect(src).toContain('clearTimeout(pollTimer)')
  })
})

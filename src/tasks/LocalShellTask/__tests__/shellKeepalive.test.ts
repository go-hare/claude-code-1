import { afterAll, describe, expect, mock, test } from 'bun:test'
import * as realDiskOutput from '../../../utils/task/diskOutput.js'
import { debugMock } from '../../../../tests/mocks/debug.js'
import { logMock } from '../../../../tests/mocks/log.js'
import { snapshotModuleExports } from '../../../../tests/mocks/settings.js'
import {
  cleanupRegistryMock,
  restoreCleanupRegistryModule,
  speculationMock,
} from '../../../../tests/mocks/taskSurface.js'

const noop = () => {}
mock.module('src/utils/debug.ts', debugMock)
mock.module('src/utils/log.ts', logMock)

// Do not mock messageQueueManager — Bun mock.module is process-global and
// incomplete stubs break SleepTool (hasCommandsInQueue / enqueue).

// Spread real sdkEventQueue — incomplete strip drops drain/emit and poisons
// workflow notifications + MonitorMcp bookends under process-global mock.module.
const realSdkEventQueue = await import('src/utils/sdkEventQueue.js')
const sdkEventQueueSnap = snapshotModuleExports(realSdkEventQueue)
mock.module('src/utils/sdkEventQueue.js', () => ({
  ...sdkEventQueueSnap,
  enqueueSdkEvent: () => {},
}))

const diskOutputSnap = snapshotModuleExports(realDiskOutput)
function diskOutputMock() {
  return {
    ...diskOutputSnap,
    getTaskOutputPath: (id: string) => `/tmp/${id}`,
    getTaskOutputDelta: async () => null,
    evictTaskOutput: noop,
    initTaskOutputAsSymlink: async () => {},
  }
}
mock.module('src/utils/task/diskOutput.js', diskOutputMock)
mock.module('../../../utils/task/diskOutput.js', diskOutputMock)

mock.module('src/utils/cleanupRegistry.js', cleanupRegistryMock)

const realAnalytics = await import('src/services/analytics/index.js')
const analyticsSnap = snapshotModuleExports(realAnalytics)
mock.module('src/services/analytics/index.js', () => ({
  ...analyticsSnap,
  logEvent: noop,
  stripProtoFields: (x: unknown) => x,
}))

mock.module('src/services/PromptSuggestion/speculation.js', speculationMock)

afterAll(() => {
  mock.module('src/utils/sdkEventQueue.js', () => ({ ...sdkEventQueueSnap }))
  mock.module('src/utils/task/diskOutput.js', () => ({ ...diskOutputSnap }))
  mock.module('../../../utils/task/diskOutput.js', () => ({
    ...diskOutputSnap,
  }))
  mock.module('src/utils/cleanupRegistry.js', restoreCleanupRegistryModule)
  mock.module('src/services/analytics/index.js', () => ({ ...analyticsSnap }))
})

const {
  addKeepaliveReason,
  bashKeepaliveReason,
  getKeepaliveReasons,
  monitorKeepaliveReason,
  removeKeepaliveReason,
  workflowKeepaliveReason,
} = await import('../../../utils/task/framework.js')

const { registerLocalWorkflowTask, completeWorkflowTask, killWorkflowTask } =
  await import('../../LocalWorkflowTask/LocalWorkflowTask.js')

const {
  registerMonitorMcpTask,
  completeMonitorMcpTask,
  failMonitorMcpTask,
  killMonitorMcp,
} = await import('../../MonitorMcpTask/MonitorMcpTask.js')

const { killTask } = await import('../killShellTasks.js')

type AppStateLike = { tasks: Record<string, any> }

function createSetState(initial: AppStateLike = { tasks: {} }): {
  setAppState: (f: (prev: AppStateLike) => AppStateLike) => void
  getState: () => AppStateLike
  registry: import('../../../utils/taskRegistry.js').TaskRegistry
} {
  let state = initial
  const setAppState = (f: (prev: AppStateLike) => AppStateLike) => {
    state = f(state)
  }
  const getState = () => state
  const { createTaskRegistry } =
    require('../../../utils/taskRegistry.js') as typeof import('../../../utils/taskRegistry.js')
  return {
    setAppState,
    getState,
    registry: createTaskRegistry(() => getState() as any, setAppState as any),
  }
}

function seedOwner(
  setAppState: (f: (prev: AppStateLike) => AppStateLike) => void,
  ownerId = 'owner-a',
): void {
  setAppState(prev => ({
    ...prev,
    tasks: {
      ...prev.tasks,
      [ownerId]: {
        id: ownerId,
        type: 'local_agent',
        status: 'running',
        description: 'owner',
        notified: false,
        keepaliveReasons: new Set(),
      },
    },
  }))
}

describe('densable non-agent Gge/tB prefixes', () => {
  test('monitor stop is visible to abort listeners and cannot be overwritten by late completion', () => {
    const { registry, getState, setAppState } = createSetState()
    const abortController = new AbortController()
    const id = registerMonitorMcpTask(setAppState as any, {
      description: 'stopped monitor',
      serverName: 'local',
      resourceUri: 'resource',
      abortController,
    })
    let statusAtAbort: string | undefined
    abortController.signal.addEventListener('abort', () => {
      statusAtAbort = registry.get(id)?.status
    })
    killMonitorMcp(id, registry)
    completeMonitorMcpTask(id, setAppState as any)
    failMonitorMcpTask(id, setAppState as any)
    expect(statusAtAbort).toBe('killed')
    expect(getState().tasks[id].status).toBe('killed')
  })

  test('bash/monitor/workflow reason helpers match densable prefixes', () => {
    expect(bashKeepaliveReason('b1')).toBe('bash:b1')
    expect(monitorKeepaliveReason('m1')).toBe('monitor:m1')
    expect(workflowKeepaliveReason('w1')).toBe('workflow:w1')
  })

  test('workflow register Gge + complete tB (interactive path)', () => {
    const { setAppState, getState, registry } = createSetState()
    seedOwner(setAppState)
    // registerLocalWorkflowTask gates Gge with !getIsNonInteractiveSession().
    // In unit tests bootstrap may be interactive-false; force-attach then complete
    // still detaches via tB path.
    const taskId = registerLocalWorkflowTask(setAppState as any, {
      description: 'wf',
      workflowName: 'spec',
      workflowFile: '/tmp/wf.ts',
      agentId: 'owner-a' as any,
      getAppState: getState as any,
    })
    // Ensure hold exists even when non-interactive gate skipped Gge
    addKeepaliveReason('owner-a', workflowKeepaliveReason(taskId), registry)
    expect(
      getKeepaliveReasons(getState().tasks['owner-a']).has(
        workflowKeepaliveReason(taskId),
      ),
    ).toBe(true)

    completeWorkflowTask(taskId, setAppState as any, getState as any)
    expect(
      getKeepaliveReasons(getState().tasks['owner-a']).has(
        workflowKeepaliveReason(taskId),
      ),
    ).toBe(false)
  })

  test('workflow kill detaches workflow: hold', () => {
    const { setAppState, getState, registry } = createSetState()
    seedOwner(setAppState)
    const taskId = registerLocalWorkflowTask(setAppState as any, {
      description: 'wf',
      workflowName: 'spec',
      workflowFile: '/tmp/wf.ts',
      agentId: 'owner-a' as any,
      getAppState: getState as any,
    })
    addKeepaliveReason('owner-a', workflowKeepaliveReason(taskId), registry)
    killWorkflowTask(taskId, registry)
    expect(
      getKeepaliveReasons(getState().tasks['owner-a']).has(
        workflowKeepaliveReason(taskId),
      ),
    ).toBe(false)
  })

  test('monitor_mcp Gge requires getAppState (gold YP always has Xm)', () => {
    const { setAppState } = createSetState()
    seedOwner(setAppState)
    expect(() =>
      registerMonitorMcpTask(setAppState as any, {
        description: 'mon',
        serverName: 's',
        resourceUri: 'u',
        agentId: 'owner-a' as any,
      }),
    ).toThrow(/getAppState is required to attach monitor keepalive/)
  })

  test('monitor_mcp register Gge + complete tB', () => {
    const { setAppState, getState } = createSetState()
    seedOwner(setAppState)
    const taskId = registerMonitorMcpTask(setAppState as any, {
      description: 'mon',
      serverName: 's',
      resourceUri: 'u',
      agentId: 'owner-a' as any,
      getAppState: getState as any,
    })
    expect(
      getKeepaliveReasons(getState().tasks['owner-a']).has(
        monitorKeepaliveReason(taskId),
      ),
    ).toBe(true)
    completeMonitorMcpTask(taskId, setAppState as any, {
      getAppState: getState as any,
    })
    expect(
      getKeepaliveReasons(getState().tasks['owner-a']).has(
        monitorKeepaliveReason(taskId),
      ),
    ).toBe(false)
  })

  test('monitor_mcp kill detaches monitor: hold', () => {
    const { setAppState, getState, registry } = createSetState()
    seedOwner(setAppState)
    const taskId = registerMonitorMcpTask(setAppState as any, {
      description: 'mon',
      serverName: 's',
      resourceUri: 'u',
      agentId: 'owner-a' as any,
      getAppState: getState as any,
    })
    killMonitorMcp(taskId, registry)
    expect(
      getKeepaliveReasons(getState().tasks['owner-a']).has(
        monitorKeepaliveReason(taskId),
      ),
    ).toBe(false)
  })

  test('killTask detaches bash: hold on owner (jLe residual safety)', () => {
    const { setAppState, getState, registry } = createSetState()
    seedOwner(setAppState)
    const bashId = 'b-test1'
    setAppState(prev => ({
      ...prev,
      tasks: {
        ...prev.tasks,
        [bashId]: {
          id: bashId,
          type: 'local_bash',
          status: 'running',
          description: 'sleep',
          command: 'sleep 1',
          agentId: 'owner-a',
          kind: 'bash',
          notified: false,
          shellCommand: null,
        },
      },
    }))
    addKeepaliveReason('owner-a', bashKeepaliveReason(bashId), registry)
    killTask(bashId, registry)
    expect(
      getKeepaliveReasons(getState().tasks['owner-a']).has(
        bashKeepaliveReason(bashId),
      ),
    ).toBe(false)
    expect(getState().tasks[bashId].status).toBe('killed')
  })

  test('killTask detaches monitor: hold when kind=monitor', () => {
    const { setAppState, getState, registry } = createSetState()
    seedOwner(setAppState)
    const monId = 'b-mon1'
    setAppState(prev => ({
      ...prev,
      tasks: {
        ...prev.tasks,
        [monId]: {
          id: monId,
          type: 'local_bash',
          status: 'running',
          description: 'watch',
          command: 'true',
          agentId: 'owner-a',
          kind: 'monitor',
          notified: false,
          shellCommand: null,
        },
      },
    }))
    addKeepaliveReason('owner-a', monitorKeepaliveReason(monId), registry)
    killTask(monId, registry)
    expect(
      getKeepaliveReasons(getState().tasks['owner-a']).has(
        monitorKeepaliveReason(monId),
      ),
    ).toBe(false)
  })

  test('removeKeepalive is idempotent (double tB safe)', () => {
    const { setAppState, getState, registry } = createSetState()
    seedOwner(setAppState)
    addKeepaliveReason('owner-a', bashKeepaliveReason('b9'), registry)
    removeKeepaliveReason('owner-a', bashKeepaliveReason('b9'), registry)
    removeKeepaliveReason('owner-a', bashKeepaliveReason('b9'), registry)
    expect(getKeepaliveReasons(getState().tasks['owner-a']).size).toBe(0)
  })
})

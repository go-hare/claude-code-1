import type { AppState } from './state/AppState.js'
import type { AgentId } from './types/ids.js'
import { getTaskOutputPath } from './utils/task/diskOutput.js'
import {
  generateTaskId,
  isTerminalTaskStatus,
  type TaskStatus,
  type TaskType,
} from './utils/task/taskIds.js'
export {
  generateTaskId,
  isTerminalTaskStatus,
  type TaskStatus,
  type TaskType,
} from './utils/task/taskIds.js'
import type { TaskRegistry } from './utils/taskRegistry.js'

export type TaskHandle = {
  taskId: string
  cleanup?: () => void
}

export type SetAppState = (f: (prev: AppState) => AppState) => void

export type TaskContext = {
  abortController: AbortController
  getAppState: () => AppState
  setAppState: SetAppState
}

// Base fields shared by all task states
export type TaskStateBase = {
  id: string
  type: TaskType
  status: TaskStatus
  description: string
  toolUseId?: string
  startTime: number
  endTime?: number
  totalPausedMs?: number
  outputFile: string
  outputOffset: number
  notified: boolean
  /** Official 2.1.328 (`chunk@292558663.js @1700`): optional use-case tag active when task started. */
  startedUnderUseCase?: string
}

export type LocalShellSpawnInput = {
  command: string
  description: string
  timeout?: number
  toolUseId?: string
  agentId?: AgentId
  /**
   * densable `KMt` `innerCall===!0` — nested-in-tool bash (skill prompt
   * expansion). Stamps `caller: "inner"`.
   */
  innerCall?: boolean
  /** UI display variant: description-as-label, dialog title, status bar pill. */
  kind?: 'bash' | 'monitor'
  /** densable `shell` (`jhe` @191205950) — semantic exit-code interpretation. */
  shell?: 'bash' | 'powershell'
}

// densable LocalAgentTask.kill(e,t,r,n) → XV(e,t,n): t=registry, n=killedBy.
export type TaskKilledBy = 'user' | 'parent' | 'system'

// What getTaskByType dispatches for: kill. spawn/render were never
// called polymorphically (removed in #22546). Gold kill 2nd arg is Xm.
export type Task = {
  name: string
  type: TaskType
  kill(
    taskId: string,
    registry: TaskRegistry,
    killedBy?: TaskKilledBy,
  ): Promise<void>
}

export function createTaskStateBase(
  id: string,
  type: TaskType,
  description: string,
  toolUseId?: string,
  outputKey: string = id,
  startedUnderUseCase?: string,
): TaskStateBase {
  return {
    id,
    type,
    status: 'pending',
    description,
    toolUseId,
    startTime: Date.now(),
    outputFile: getTaskOutputPath(outputKey),
    outputOffset: 0,
    notified: false,
    ...(startedUnderUseCase !== undefined ? { startedUnderUseCase } : {}),
  }
}

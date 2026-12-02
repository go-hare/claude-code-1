import type { TaskStateBase } from '../../Task.js'

/**
 * Pure leaf helpers for looking up running workflow agents across `AppState.tasks`
 * without pulling `LocalWorkflowTask.ts` into the global static import cycle.
 */
export type WorkflowAgentTaskLike = TaskStateBase & {
  type: 'local_workflow'
  workflowRunId: string
  workflowName: string
  ownerAgentId?: string
  withholdScriptFromSdkEvents?: boolean
  agentControllers?: Map<string, AbortController>
  workflowProgress?: ReadonlyArray<{
    type: string
    agentId?: string
    coreAgentId?: string
    index?: number
    label?: string
  }>
}

export type RunningWorkflowAgentRef = {
  agentId: string
  coreAgentId: string
  controller: AbortController
  label: string | undefined
  workflow: WorkflowAgentTaskLike
}

function isRunningLocalWorkflowTaskLike(
  task: TaskStateBase | undefined,
): task is WorkflowAgentTaskLike {
  return (
    task !== undefined &&
    task.type === 'local_workflow' &&
    task.status === 'running'
  )
}

/**
 * Official 2.1.334 (#152): extract the string message from an AbortSignal reason
 * (handles `DOMException('user-skip', 'AbortError')`, `Error`, or string).
 */
export function extractAbortReasonMessage(reason: unknown): string | undefined {
  if (typeof reason === 'string') return reason
  if (
    reason !== null &&
    typeof reason === 'object' &&
    'message' in reason &&
    typeof (reason as { message?: unknown }).message === 'string'
  ) {
    return (reason as { message: string }).message
  }
  return undefined
}

/**
 * Official 2.1.334 `LIs` (#152): enumerate all currently running agents owned
 * by running `local_workflow` tasks.
 */
export function listRunningWorkflowAgents(
  tasks: Record<string, TaskStateBase | undefined> | undefined,
): RunningWorkflowAgentRef[] {
  if (!tasks) return []
  const result: RunningWorkflowAgentRef[] = []
  for (const task of Object.values(tasks)) {
    if (!isRunningLocalWorkflowTaskLike(task)) continue
    const controllers = task.agentControllers
    if (!controllers || controllers.size === 0) continue
    for (const [agentId, controller] of controllers.entries()) {
      const progressEntry = task.workflowProgress?.find(
        item =>
          item.type === 'workflow_agent' &&
          (item.agentId === agentId ||
            item.coreAgentId === agentId ||
            String(item.index) === agentId),
      )
      result.push({
        agentId,
        coreAgentId:
          progressEntry?.agentId ?? progressEntry?.coreAgentId ?? agentId,
        controller,
        label:
          progressEntry?.type === 'workflow_agent'
            ? progressEntry.label
            : undefined,
        workflow: task,
      })
    }
  }
  return result
}

/**
 * Official 2.1.334 `Oqt` (#152 / #258): look up a running workflow agent by ID.
 */
export function findRunningWorkflowAgent(
  agentId: string,
  tasks: Record<string, TaskStateBase | undefined> | undefined,
): RunningWorkflowAgentRef | undefined {
  return listRunningWorkflowAgents(tasks).find(a => a.agentId === agentId)
}

/**
 * Official 2.1.334 `I_t` (#152): stop a single running agent inside a workflow
 * by aborting its controller with `DOMException('user-skip', 'AbortError')`
 * while the rest of the workflow continues.
 */
export function stopSingleWorkflowAgent<
  S extends {
    tasks: Record<string, TaskStateBase | undefined>
  },
>(
  workflowTaskId: string,
  agentId: string,
  setAppState: (updater: (prev: S) => S) => void,
  _source: 'user' | 'client' | 'system' | 'model' = 'user',
): boolean {
  let aborted = false
  setAppState(prev => {
    const task = prev.tasks[workflowTaskId]
    if (!isRunningLocalWorkflowTaskLike(task)) return prev
    const controller = task.agentControllers?.get(agentId)
    if (controller && !controller.signal.aborted) {
      controller.abort(new DOMException('user-skip', 'AbortError'))
      aborted = true
    }
    return prev
  })
  return aborted
}

import { z } from 'zod/v4'
import {
  buildTool,
  resolveToolUseContext,
  type ToolDef,
  type ToolDeps,
  type ToolUseContext,
} from 'src/Tool.js'
import { isAgentSwarmsEnabled } from 'src/utils/agentSwarmsEnabled.js'
import {
  executeTaskCompletedHooks,
  getTaskCompletedHookMessage,
} from 'src/utils/hooks.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import {
  blockTask,
  deleteTask,
  getTask,
  getTaskListId,
  isTodoV2ToolsEnabled,
  type TaskStatus,
  TaskStatusSchema,
  updateTask,
} from 'src/utils/tasks.js'
import {
  getAgentId,
  getAgentName,
  getTeammateColor,
  getTeamName,
} from 'src/utils/teammate.js'
import { writeToMailbox } from 'src/utils/teammateMailbox.js'
import { TASK_UPDATE_TOOL_NAME } from './constants.js'
import { DESCRIPTION, PROMPT } from './prompt.js'

const inputSchema = lazySchema(() => {
  // Extended status schema that includes 'deleted' as a special action
  const TaskUpdateStatusSchema = TaskStatusSchema().or(z.literal('deleted'))

  return z.strictObject({
    taskId: z.string().describe('The ID of the task to update'),
    subject: z.string().optional().describe('New subject for the task'),
    description: z.string().optional().describe('New description for the task'),
    activeForm: z
      .string()
      .optional()
      .describe(
        'Present continuous form shown in spinner when in_progress (e.g., "Running tests")',
      ),
    status: TaskUpdateStatusSchema.optional().describe(
      'New status for the task',
    ),
    addBlocks: z
      .array(z.string())
      .optional()
      .describe('Task IDs that this task blocks'),
    addBlockedBy: z
      .array(z.string())
      .optional()
      .describe('Task IDs that block this task'),
    owner: z.string().optional().describe('New owner for the task'),
    metadata: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'Metadata keys to merge into the task. Set a key to null to delete it.',
      ),
  })
})
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    success: z.boolean(),
    taskId: z.string(),
    updatedFields: z.array(z.string()),
    error: z.string().optional(),
    statusChange: z
      .object({
        from: z.string(),
        to: z.string(),
      })
      .optional(),
    /** densable dO: owner mailbox notify soft-failed after task update */
    ownerNotifyFailed: z.boolean().optional(),
    /** Official 2.1.353 (#228): warning when claiming a task still blocked by unresolved tasks. */
    blockedByWarning: z.string().optional(),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>

export type Output = z.infer<OutputSchema>

const TASK_UPDATE_ID_ALIASES = ['id', 'task_id'] as const
const TASK_UPDATE_ACTIVE_FORM_ALIASES = ['active_form'] as const

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

export function coerceTaskUpdateInput(input: unknown): {
  input: z.infer<InputSchema>
  shapeClass: string
} | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return null
  }
  const shapeParts: string[] = []
  const reshaped: Record<string, unknown> = {
    ...(input as Record<string, unknown>),
  }
  const aliasPairs: ReadonlyArray<[readonly string[], string]> = [
    [TASK_UPDATE_ID_ALIASES, 'taskId'],
    [TASK_UPDATE_ACTIVE_FORM_ALIASES, 'activeForm'],
  ]
  for (const [aliases, target] of aliasPairs) {
    for (const alias of aliases) {
      if (
        alias in reshaped &&
        !(target in reshaped) &&
        isNonEmptyString(reshaped[alias])
      ) {
        reshaped[target] = reshaped[alias]
        delete reshaped[alias]
        shapeParts.push(`alias_${alias}`)
      }
    }
  }
  if (shapeParts.length === 0) return null
  return {
    input: reshaped as z.infer<InputSchema>,
    shapeClass: shapeParts.join('+'),
  }
}

export const TaskUpdateTool = buildTool({
  name: TASK_UPDATE_TOOL_NAME,
  searchHint: 'update a task',
  maxResultSizeChars: 100_000,
  async description() {
    return DESCRIPTION
  },
  async prompt() {
    return PROMPT
  },
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  userFacingName() {
    return 'TaskUpdate'
  },
  coerceInput: coerceTaskUpdateInput,
  shouldDefer: true,
  // densable 2.1.233 Eee: h5() && uX()
  isEnabled() {
    return isTodoV2ToolsEnabled()
  },
  isConcurrencySafe() {
    return true
  },
  toAutoClassifierInput(input) {
    const coerced = coerceTaskUpdateInput(input)?.input ?? input
    const parts = [coerced.taskId]
    if (coerced.status) parts.push(coerced.status)
    if (coerced.subject) parts.push(coerced.subject)
    return parts.join(' ')
  },
  renderToolUseMessage() {
    return null
  },
  create(deps: ToolDeps) {
    return {
      async call(
        {
          taskId,
          subject,
          description,
          activeForm,
          status,
          owner,
          addBlocks,
          addBlockedBy,
          metadata,
        },
        callCtx,
      ) {
        const taskListId = getTaskListId()

        // densable: 5th-arg onProgress({type:"set_expanded_view"}) before getTask.
        // Gold CLI host onQueryEvent drops this; do not setAppState here.
        callCtx.onProgress?.({
          type: 'set_expanded_view',
          expandedView: 'tasks',
        })

        // Check if task exists
        const existingTask = await getTask(taskListId, taskId)
        if (!existingTask) {
          return {
            data: {
              success: false,
              taskId,
              updatedFields: [],
              error: 'Task not found',
            },
          }
        }

        const updatedFields: string[] = []

        // Update basic fields if provided and different from current value
        const updates: {
          subject?: string
          description?: string
          activeForm?: string
          status?: TaskStatus
          owner?: string
          metadata?: Record<string, unknown>
        } = {}
        if (subject !== undefined && subject !== existingTask.subject) {
          updates.subject = subject
          updatedFields.push('subject')
        }
        if (
          description !== undefined &&
          description !== existingTask.description
        ) {
          updates.description = description
          updatedFields.push('description')
        }
        if (
          activeForm !== undefined &&
          activeForm !== existingTask.activeForm
        ) {
          updates.activeForm = activeForm
          updatedFields.push('activeForm')
        }
        if (owner !== undefined && owner !== existingTask.owner) {
          updates.owner = owner
          updatedFields.push('owner')
        }
        // Auto-set owner when a teammate marks a task as in_progress without
        // explicitly providing an owner. This ensures the task list can match
        // todo items to teammates for showing activity status.
        if (
          isAgentSwarmsEnabled() &&
          status === 'in_progress' &&
          owner === undefined &&
          !existingTask.owner
        ) {
          const agentName = getAgentName()
          if (agentName) {
            updates.owner = agentName
            updatedFields.push('owner')
          }
        }
        if (metadata !== undefined) {
          const merged = { ...(existingTask.metadata ?? {}) }
          for (const [key, value] of Object.entries(metadata)) {
            if (value === null) {
              delete merged[key]
            } else {
              merged[key] = value
            }
          }
          updates.metadata = merged
          updatedFields.push('metadata')
        }
        if (status !== undefined) {
          // Handle deletion - delete the task file and return early
          if (status === 'deleted') {
            const deleted = await deleteTask(taskListId, taskId)
            return {
              data: {
                success: deleted,
                taskId,
                updatedFields: deleted ? ['deleted'] : [],
                error: deleted ? undefined : 'Failed to delete task',
                statusChange: deleted
                  ? { from: existingTask.status, to: 'deleted' }
                  : undefined,
              },
              contextModifier: deleted
                ? (ctx: ToolUseContext) => {
                    if (ctx.activeTaskExecutionContext?.taskId !== taskId) {
                      return ctx
                    }
                    return {
                      ...ctx,
                      activeTaskExecutionContext: undefined,
                    }
                  }
                : undefined,
            }
          }

          // For regular status updates, validate and apply if different
          if (status !== existingTask.status) {
            // Run TaskCompleted hooks when marking a task as completed
            if (status === 'completed') {
              const blockingErrors: string[] = []
              const hookContext = resolveToolUseContext(deps, callCtx)

              const generator = executeTaskCompletedHooks(
                taskId,
                updates.subject ?? existingTask.subject,
                updates.description ?? existingTask.description,
                getAgentName(),
                getTeamName(),
                undefined,
                callCtx.signal,
                undefined,
                hookContext,
              )

              for await (const result of generator) {
                if (result.blockingError) {
                  blockingErrors.push(
                    getTaskCompletedHookMessage(result.blockingError),
                  )
                }
              }

              if (blockingErrors.length > 0) {
                return {
                  data: {
                    success: false,
                    taskId,
                    updatedFields: [],
                    error: blockingErrors.join('\n'),
                  },
                }
              }
            }

            updates.status = status
            updatedFields.push('status')
          }
        }

        if (Object.keys(updates).length > 0) {
          await updateTask(taskListId, taskId, updates)
        }

        const latestTask =
          Object.keys(updates).length > 0
            ? { ...existingTask, ...updates }
            : existingTask

        const activeTaskExecutionContext =
          latestTask.status === 'in_progress'
            ? {
                taskListId,
                taskId,
              }
            : undefined

        const updateActiveTaskExecutionContext = (
          ctx: ToolUseContext,
        ): ToolUseContext => {
          if (activeTaskExecutionContext) {
            return {
              ...ctx,
              activeTaskExecutionContext,
            }
          }
          if (ctx.activeTaskExecutionContext?.taskId !== taskId) {
            return ctx
          }
          return {
            ...ctx,
            activeTaskExecutionContext: undefined,
          }
        }

        // Notify new owner via mailbox when ownership changes
        // densable dO: soft-fail — task update still succeeds; surface notify miss
        let ownerNotifyFailed = false
        if (updates.owner && isAgentSwarmsEnabled()) {
          const senderName = getAgentName() || 'team-lead'
          const senderColor = getTeammateColor()
          const assignmentMessage = JSON.stringify({
            type: 'task_assignment',
            taskId,
            subject: updates.subject ?? existingTask.subject,
            description: updates.description ?? existingTask.description,
            assignedBy: senderName,
            timestamp: new Date().toISOString(),
          })
          const assignMsgId = await writeToMailbox(
            updates.owner,
            {
              from: senderName,
              text: assignmentMessage,
              timestamp: new Date().toISOString(),
              color: senderColor,
            },
            taskListId,
          )
          if (assignMsgId === undefined) {
            ownerNotifyFailed = true
          }
        }

        // Official 2.1.335 (#19): capture blockTask boolean return, track
        // missing/unreadable peer task IDs, and only push 'blocks'/'blockedBy'
        // when a dependency was actually added.
        const missingDependencyIds = new Set<string>()

        // Add blocks if provided and not already present
        if (addBlocks && addBlocks.length > 0) {
          for (const blockId of addBlocks) {
            if (existingTask.blocks.includes(blockId)) continue
            const added = await blockTask(taskListId, taskId, blockId)
            if (!added) {
              missingDependencyIds.add(blockId)
            } else if (!updatedFields.includes('blocks')) {
              updatedFields.push('blocks')
            }
          }
        }

        // Add blockedBy if provided and not already present (reverse: the blocker blocks this task)
        if (addBlockedBy && addBlockedBy.length > 0) {
          for (const blockerId of addBlockedBy) {
            if (existingTask.blockedBy.includes(blockerId)) continue
            const added = await blockTask(taskListId, blockerId, taskId)
            if (!added) {
              missingDependencyIds.add(blockerId)
            } else if (!updatedFields.includes('blockedBy')) {
              updatedFields.push('blockedBy')
            }
          }
        }

        // Official 2.1.353 (#228): Warn when an agent claims a task (sets
        // status to in_progress or claims ownership) that is still blocked by
        // one or more non-completed tasks.
        let blockedByWarning: string | undefined
        const isClaimingTask =
          updates.status === 'in_progress' ||
          (updates.owner !== undefined && latestTask.status !== 'completed')
        const effectiveBlockedBy = Array.from(
          new Set([...existingTask.blockedBy, ...(addBlockedBy ?? [])]),
        )
        if (isClaimingTask && effectiveBlockedBy.length > 0) {
          const unresolvedBlockers: string[] = []
          for (const blockerId of effectiveBlockedBy) {
            const blocker = await getTask(taskListId, blockerId)
            if (blocker && blocker.status !== 'completed') {
              unresolvedBlockers.push(blockerId)
            }
          }
          if (unresolvedBlockers.length > 0) {
            blockedByWarning = `Warning: Task #${taskId} is still blocked by ${unresolvedBlockers.map(id => `#${id}`).join(', ')}. Complete or resolve blocking tasks before proceeding.`
          }
        }

        return {
          data: {
            success: true,
            taskId,
            updatedFields,
            ...(missingDependencyIds.size > 0 && {
              error: `No dependency added between #${taskId} and ${[...missingDependencyIds].map(id => `#${id}`).join(', ')}: one of the tasks is missing or could not be read`,
            }),
            statusChange:
              updates.status !== undefined
                ? { from: existingTask.status, to: updates.status }
                : undefined,
            ownerNotifyFailed: ownerNotifyFailed || undefined,
            ...(blockedByWarning !== undefined ? { blockedByWarning } : {}),
          },
          contextModifier: updateActiveTaskExecutionContext,
        }
      },
    }
  },
  mapToolResultToToolResultBlockParam(content, toolUseID) {
    const {
      success,
      taskId,
      updatedFields,
      error,
      statusChange,
      ownerNotifyFailed,
      blockedByWarning,
    } = content as Output
    if (!success) {
      // Return as non-error so it doesn't trigger sibling tool cancellation
      // in StreamingToolExecutor. "Task not found" is a benign condition
      // (e.g., task list already cleaned up) that the model can handle.
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: error || `Task #${taskId} not found`,
      }
    }

    let resultContent = `Updated task #${taskId} ${updatedFields.join(', ')}`
    if (error) {
      resultContent += `\n\n${error}`
    }
    if (ownerNotifyFailed) {
      resultContent +=
        ' (owner assignment notification could not be written to mailbox — mailbox_write_failed)'
    }
    if (blockedByWarning) {
      resultContent += `\n\n${blockedByWarning}`
    }

    // Add reminder for teammates when they complete a task (supports in-process teammates)
    if (
      statusChange?.to === 'completed' &&
      getAgentId() &&
      isAgentSwarmsEnabled()
    ) {
      resultContent +=
        '\n\nTask completed. Call TaskList now to find your next available task or see if your work unblocked others.'
    }

    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: resultContent,
    }
  },
} satisfies ToolDef<InputSchema, Output>)

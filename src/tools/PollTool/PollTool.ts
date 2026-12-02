import { z } from 'zod/v4'
import {
  buildTool,
  type ToolDef,
  type ToolDeps,
  type ToolResultBlockParam,
} from 'src/Tool.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import * as codeModeOptIn from 'src/services/codeMode/optIn.js'
import { REPL_MAIN_THREAD_KEY } from 'src/services/codeMode/constants.js'
import { isEnvTruthy } from 'src/utils/envUtils.js'
import { lazySchema } from 'src/utils/lazySchema.js'
import {
  drainPollEventChunk,
  endPollCall,
  enqueueReplStatusPollEvent,
  getActiveMessageQueue,
  type MessageQueueInstance,
  tryBeginPollCall,
} from 'src/utils/messageQueueManager.js'
import {
  buildPollToolPrompt,
  buildPollToolResultContent,
  formatPollDeliveryText,
  NO_PENDING_EVENTS,
  POLL_CACHE_TTL_DEFAULT_MS,
  POLL_CACHE_TTL_MARGIN_MS,
  POLL_EVENT_KIND_REPL_STATUS,
  POLL_TOOL_NAME,
  type PollMediaBlock,
  settleDeliveredPollEvents,
} from './constants.js'

const MAIN_THREAD_KEY = REPL_MAIN_THREAD_KEY

export interface ReplSessionLedgerEntry {
  id: number
  state: string
  runningMs: number
  snippet: string
}

export interface ReplSessionsLike {
  outstanding(key?: string): number
  ledger(key: string): ReadonlyArray<ReplSessionLedgerEntry>
  pending(key: string): ReadonlyArray<{ id: number }>
  onOutstandingChange(fn: () => void): () => void
  takeUnwaited(key: string, filterIds?: Set<number>): unknown
  noteStatusLine(key: string): void
  takeStatusLineGiven(key: string): boolean
}

export interface PollWaitOptions {
  queue?: MessageQueueInstance
  signal?: AbortSignal
  replSessions?: ReplSessionsLike
  agentId?: string
  waitMs?: number
  liveTasks?: () => string[]
  /** Optional listener for background task state transitions (#62). */
  subscribeTasks?: (fn: () => void) => () => void
  /** Optional liveness recheck interval in ms when waiting on liveTasks without subscribeTasks (#62). */
  taskLivenessPollMs?: number
}

const pollMediaBlockSchema = lazySchema(() =>
  z.union([
    z.object({
      type: z.literal('image'),
      source: z.object({
        type: z.literal('base64'),
        media_type: z.enum([
          'image/jpeg',
          'image/png',
          'image/gif',
          'image/webp',
        ]),
        data: z.string(),
      }),
    }),
    z.object({
      type: z.literal('document'),
      source: z.object({
        type: z.literal('base64'),
        media_type: z.literal('application/pdf'),
        data: z.string(),
      }),
    }),
  ]),
)

const inputSchema = lazySchema(() => z.strictObject({}))

const outputSchema = lazySchema(() =>
  z.object({
    content: z
      .string()
      .describe(`Rendered event envelopes, or "${NO_PENDING_EVENTS}"`),
    eventCount: z
      .number()
      .int()
      .describe('Number of events delivered in this result'),
    remainingWakeCount: z
      .number()
      .int()
      .describe(
        'Wake events still queued after this chunk; they follow in the next delivery',
      ),
    media: z
      .array(z.array(pollMediaBlockSchema()))
      .optional()
      .describe(
        "Each delivered event's images and documents, 1:1 with the events. Absent when none has any",
      ),
    toolsUsed: z.array(z.string()).optional(),
  }),
)

type InputSchema = ReturnType<typeof inputSchema>
type OutputSchema = ReturnType<typeof outputSchema>
export type PollOutput = z.infer<OutputSchema>

type PollEndReason =
  | 'delivered'
  | 'status_work_running'
  | 'duplicate_call'
  | 'aborted'
  | 'queued_input'
  | 'queued_input_for_turn_end'
  | 'nothing_to_wait_for'

type PollWaitResult = {
  data: PollOutput
  endReason: PollEndReason
}

function resolveIsPollToolEnabled(): boolean {
  const optInMod = codeModeOptIn as typeof codeModeOptIn & {
    isPollToolEnabled?: () => boolean
  }
  if (typeof optInMod.isPollToolEnabled === 'function') {
    return optInMod.isPollToolEnabled()
  }
  return (
    isEnvTruthy(process.env.CLAUDE_CODE_POLL_EVENTS) ||
    codeModeOptIn.isCodeModeEnabled()
  )
}

function getDefaultReplSessions(): ReplSessionsLike | undefined {
  try {
    // Lazy require: replSessions.ts is optional when Code Mode is off.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('src/services/codeMode/replSessions.js') as {
      getReplSessions?: () => ReplSessionsLike
    }
    return mod.getReplSessions?.()
  } catch {
    return undefined
  }
}

function computeDefaultWaitMs(cacheTtlMs?: number | null): number {
  const ttl = Math.min(
    cacheTtlMs ?? POLL_CACHE_TTL_DEFAULT_MS,
    POLL_CACHE_TTL_DEFAULT_MS,
  )
  return Math.max(0, ttl - POLL_CACHE_TTL_MARGIN_MS)
}

function findPendingEndsIdleTurnCommand(
  queue: MessageQueueInstance,
  agentId?: string,
) {
  const all = queue.getCommands()
  return all.find(cmd => {
    if (cmd.endsIdleTurn !== true || cmd.endedAWait === true) return false
    if (agentId !== undefined && cmd.agentId !== agentId) return false
    return true
  })
}

function hasQueuedUserInput(
  queue: MessageQueueInstance,
  agentId?: string,
): boolean {
  const commands = queue.getCommandsByMaxPriority('next')
  return commands.some(cmd => {
    if (cmd.mode === 'poll-event') return false
    if (agentId !== undefined && cmd.agentId !== agentId) return false
    return cmd.mode === 'prompt' || cmd.mode === 'bash'
  })
}

function emitPollCallEndTelemetry(
  reason: PollEndReason,
  waitedMs: number,
  deliveredEventCount: number,
): void {
  try {
    logEvent('tengu_poll_call_end', {
      reason:
        reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      waitedMs,
      deliveredEventCount,
    })
  } catch {
    // Telemetry must never break Poll tool execution.
  }
}

function isPollMediaBlock(value: unknown): value is PollMediaBlock {
  if (typeof value !== 'object' || value === null) return false
  const rec = value as Record<string, unknown>
  if (rec.type !== 'image' && rec.type !== 'document') return false
  const src = rec.source as Record<string, unknown> | undefined
  return (
    typeof src === 'object' &&
    src !== null &&
    src.type === 'base64' &&
    typeof src.media_type === 'string' &&
    typeof src.data === 'string'
  )
}

function extractMediaFromCommands(
  commands: ReadonlyArray<{ pollEvent?: { media?: unknown[] } }>,
): PollMediaBlock[][] | undefined {
  const hasAny = commands.some(
    cmd =>
      Array.isArray(cmd.pollEvent?.media) && cmd.pollEvent.media.length > 0,
  )
  if (!hasAny) return undefined
  return commands.map(cmd =>
    (cmd.pollEvent?.media ?? []).filter(isPollMediaBlock),
  )
}

/**
 * Official 2.1.332 (#62): extract only genuinely live background tasks from
 * deps — excluding stopped/killed/completed/failed tasks, foreground
 * `local_bash` commands (`isBackgrounded === false`), already-aborted tasks,
 * and `in_process_teammate` tasks so Poll never waits minutes on a command
 * that was already stopped.
 */
export function getLiveTasksFromTaskMap(
  tasks:
    | Record<
        string,
        {
          status?: string
          type?: string
          description?: string
          isBackgrounded?: boolean
          notified?: boolean
          abortController?: { signal?: { aborted?: boolean } }
        }
      >
    | undefined,
): string[] {
  if (!tasks) return []
  const running: string[] = []
  for (const task of Object.values(tasks)) {
    if (!task) continue
    if (task.status !== 'running') continue
    if (task.type === 'in_process_teammate') continue
    if (task.type === 'local_bash' && task.isBackgrounded === false) continue
    if (task.notified === true) continue
    if (task.abortController?.signal?.aborted === true) continue
    running.push(task.description ?? task.type ?? 'background task')
  }
  return running
}

function getLiveTasksFromDeps(deps: ToolDeps): string[] {
  try {
    const tasks = deps.tasks() as
      | Record<
          string,
          {
            status?: string
            type?: string
            description?: string
            isBackgrounded?: boolean
            notified?: boolean
            abortController?: { signal?: { aborted?: boolean } }
          }
        >
      | undefined
    return getLiveTasksFromTaskMap(tasks)
  } catch {
    return []
  }
}

const DEFAULT_TASK_LIVENESS_POLL_MS = 500

/**
 * Official 2.1.328 `xPo` — core wait/drain loop for `PollTool`.
 */
export async function runPollWaitLoop(
  options: PollWaitOptions = {},
): Promise<PollWaitResult> {
  const queue = options.queue ?? getActiveMessageQueue()
  const signal = options.signal
  const replSessions = options.replSessions
  const agentId = options.agentId
  const sessionKey = agentId ?? MAIN_THREAD_KEY
  const waitMs = options.waitMs ?? computeDefaultWaitMs()
  const getLiveTasks = options.liveTasks ?? (() => [])

  replSessions?.takeStatusLineGiven(sessionKey)
  const startedAt = Date.now()

  const nothingToWaitFor = (): boolean => {
    const outstanding = replSessions ? replSessions.outstanding(sessionKey) : 0
    return outstanding === 0 && getLiveTasks().length === 0
  }

  for (;;) {
    if (signal?.aborted) {
      return {
        data: {
          content: NO_PENDING_EVENTS,
          eventCount: 0,
          remainingWakeCount: 0,
        },
        endReason: 'aborted',
      }
    }

    const { commands, remainingWakeCount } =
      queue === getActiveMessageQueue()
        ? drainPollEventChunk(agentId)
        : queue.drainPollEventChunk(agentId)

    if (commands.length > 0) {
      const envelopes = commands.map(cmd => cmd.pollEvent?.envelope ?? '')
      settleDeliveredPollEvents(commands)
      const media = extractMediaFromCommands(commands)
      const content = formatPollDeliveryText(envelopes, remainingWakeCount)
      const isStatusOnly = commands.every(
        cmd => cmd.pollEvent?.kind === POLL_EVENT_KIND_REPL_STATUS,
      )
      return {
        data: {
          content,
          eventCount: commands.length,
          remainingWakeCount,
          ...(media !== undefined && { media }),
        },
        endReason: isStatusOnly ? 'status_work_running' : 'delivered',
      }
    }

    if (hasQueuedUserInput(queue, agentId)) {
      return {
        data: {
          content: NO_PENDING_EVENTS,
          eventCount: 0,
          remainingWakeCount: 0,
        },
        endReason: 'queued_input',
      }
    }

    // Official 2.1.332 (#77, `F()` / `q()` / `Yvs()` in chunk-rrwhf6fx.js):
    // When a paused workflow is resumed in Code Mode, it enqueues a command
    // with `endsIdleTurn: true` (at `priority: 'later'`). Wake immediately
    // even while other background work is running instead of waiting minutes.
    const endsIdleCmd = findPendingEndsIdleTurnCommand(queue, agentId)
    if (endsIdleCmd !== undefined) {
      endsIdleCmd.endedAWait = true
      return {
        data: {
          content: NO_PENDING_EVENTS,
          eventCount: 0,
          remainingWakeCount: 0,
        },
        endReason: 'queued_input_for_turn_end',
      }
    }

    if (nothingToWaitFor()) {
      return {
        data: {
          content: NO_PENDING_EVENTS,
          eventCount: 0,
          remainingWakeCount: 0,
        },
        endReason: 'nothing_to_wait_for',
      }
    }

    const elapsed = Date.now() - startedAt
    const ledger = replSessions ? replSessions.ledger(sessionKey) : []
    const liveTasks = ledger.length > 0 ? [] : getLiveTasks()

    if (elapsed >= waitMs) {
      if (ledger.length > 0) {
        enqueueReplStatusPollEvent({ ledger, agentId })
        replSessions?.noteStatusLine(sessionKey)
        continue
      }
      if (liveTasks.length > 0) {
        const taskWord = liveTasks.length === 1 ? 'task' : 'tasks'
        return {
          data: {
            content: `No events yet — ${liveTasks.length} background ${taskWord} still running: ${liveTasks.join('; ')}. Poll again to keep waiting.`,
            eventCount: 0,
            remainingWakeCount: 0,
          },
          endReason: 'status_work_running',
        }
      }
      return {
        data: {
          content: NO_PENDING_EVENTS,
          eventCount: 0,
          remainingWakeCount: 0,
        },
        endReason: 'nothing_to_wait_for',
      }
    }

    const remainingMs = Math.max(0, waitMs - elapsed)
    const livenessPollMs =
      options.taskLivenessPollMs ?? DEFAULT_TASK_LIVENESS_POLL_MS
    await new Promise<void>(resolve => {
      let settled = false
      const done = (): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (livenessTimer !== undefined) clearInterval(livenessTimer)
        unsubQueue()
        unsubRepl()
        unsubTasks()
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, remainingMs)
      // Official 2.1.332 (#62): when waiting on background tasks without an
      // explicit task-store subscription, poll task liveness briefly so a
      // stopped command wakes Poll right away instead of sleeping for minutes.
      const livenessTimer =
        liveTasks.length > 0 &&
        options.subscribeTasks === undefined &&
        livenessPollMs > 0
          ? setInterval(
              () => {
                if (nothingToWaitFor()) done()
              },
              Math.min(livenessPollMs, Math.max(10, remainingMs)),
            )
          : undefined
      if (livenessTimer && typeof livenessTimer.unref === 'function') {
        livenessTimer.unref()
      }
      const unsubQueue = queue.subscribe(done)
      const unsubRepl = replSessions
        ? replSessions.onOutstandingChange(done)
        : () => {}
      const unsubTasks = options.subscribeTasks
        ? options.subscribeTasks(done)
        : () => {}
      signal?.addEventListener('abort', done)
      if (
        signal?.aborted ||
        hasQueuedUserInput(queue, agentId) ||
        findPendingEndsIdleTurnCommand(queue, agentId) !== undefined ||
        nothingToWaitFor()
      ) {
        done()
      }
    })
  }
}

export const PollTool = buildTool({
  name: POLL_TOOL_NAME,
  searchHint: 'wait for and receive queued harness events',
  maxResultSizeChars: 200_000,
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isEnabled() {
    return resolveIsPollToolEnabled()
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return true
  },
  isTransparentWrapper() {
    return codeModeOptIn.isCodeModeEnabled()
  },
  async description() {
    return 'Wait for pending harness events'
  },
  async prompt() {
    return buildPollToolPrompt({
      codeMode: codeModeOptIn.isCodeModeEnabled(),
    })
  },
  mapToolResultToToolResultBlockParam(
    output: PollOutput,
    toolUseId: string,
  ): ToolResultBlockParam {
    return {
      tool_use_id: toolUseId,
      type: 'tool_result',
      content: buildPollToolResultContent(output.content, output.media),
    }
  },
  renderToolUseMessage() {
    return ''
  },
  create(deps: ToolDeps) {
    return {
      async call(_input, callCtx) {
        const agentId = deps.agentId
        if (agentId !== undefined) {
          throw new Error(
            codeModeOptIn.isCodeModeEnabled()
              ? `${POLL_TOOL_NAME} isn't available here and isn't needed: each REPL call you make here waits for its script to finish and returns the result.`
              : 'Poll is available on the main thread only',
          )
        }

        if (!tryBeginPollCall(agentId)) {
          emitPollCallEndTelemetry('duplicate_call', 0, 0)
          return {
            data: {
              content: NO_PENDING_EVENTS,
              eventCount: 0,
              remainingWakeCount: 0,
            },
          }
        }

        const startedAt = Date.now()
        const replSessions = getDefaultReplSessions()
        try {
          const result = await runPollWaitLoop({
            signal: callCtx.signal,
            replSessions,
            agentId,
            liveTasks: () => getLiveTasksFromDeps(deps),
          })
          emitPollCallEndTelemetry(
            result.endReason,
            Date.now() - startedAt,
            result.endReason === 'delivered' ? result.data.eventCount : 0,
          )
          if (result.data.eventCount > 0) {
            replSessions?.takeUnwaited(MAIN_THREAD_KEY)
          }
          return { data: result.data }
        } finally {
          endPollCall(agentId)
        }
      },
    }
  },
} satisfies ToolDef<InputSchema, PollOutput>)

import { getMainThreadAgentId } from '../../bootstrap/state.js'
import {
  OUTPUT_FILE_TAG,
  STATUS_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
  TASK_TYPE_TAG,
  TOOL_USE_ID_TAG,
} from '../../constants/xml.js'
import type { AppState } from '../../state/AppState.js'
import type { TaskRegistry } from '../taskRegistry.js'
import {
  isTerminalTaskStatus,
  type TaskStatus,
  type TaskType,
} from './taskIds.js'
import type { TaskState } from '../../tasks/types.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { isAgentKillLoopSettled } from '../agentStopBag.js'
import { isDisklessActive } from '../disklessGuards.js'
import {
  enqueuePendingNotification,
  getCommandQueue,
} from '../messageQueueManager.js'
import { emitTaskTerminatedSdk, enqueueSdkEvent } from '../sdkEventQueue.js'
import {
  getBootstrapSession,
  getBootstrapSessionHost,
  HostSlot,
  runWithSession,
} from '../sessionHost.js'
import { escapeXml } from '../xml.js'
import { getTaskOutputDelta, getTaskOutputPath } from './diskOutput.js'

// Standard polling interval for all tasks
export const POLL_INTERVAL_MS = 1000

// Duration to display killed tasks before eviction
export const STOPPED_DISPLAY_MS = 3_000

// Grace period for terminal local_agent tasks in the coordinator panel
// densable _re=30000 (tB empty-KA schedule + QYi non-park path)
export const PANEL_GRACE_MS = 30_000

// densable gx=30000 — mcp_task hold after endTime in gold `en`
export const MCP_TASK_GRACE_MS = 30_000

/**
 * densable bot="flag:idle-window" + CSu/okg helpers.
 * Gold DSu leaves `a=!1` so complete never stamps bot / never arms okg —
 * dead code in 2.1.211. Helpers kept 1:1 for fidelity (manual arm / tests).
 */
export const IDLE_WINDOW_KEEPALIVE_REASON = 'flag:idle-window'

/** densable CSu=30000 — idle-window timer delay (same as panel grace). */
export const IDLE_WINDOW_MS = PANEL_GRACE_MS

// Attachment type for task status updates
export type TaskAttachment = {
  type: 'task_status'
  taskId: string
  toolUseId?: string
  taskType: TaskType
  status: TaskStatus
  description: string
  deltaSummary: string | null // New output since last attachment
}

type SetAppState = (updater: (prev: AppState) => AppState) => void

/**
 * Update a task's state in AppState.
 * Helper function for task implementations.
 * Generic to allow type-safe updates for specific task types.
 */
export function updateTaskState<T extends TaskState>(
  taskId: string,
  setAppState: SetAppState,
  updater: (task: T) => T,
): void {
  let before: TaskState | undefined
  let after: TaskState | undefined
  let nextTasks: Record<string, TaskState> | undefined
  setAppState(prev => {
    const task = prev.tasks?.[taskId] as T | undefined
    if (!task) {
      return prev
    }
    const updated = updater(task)
    if (updated === task) {
      // Updater returned the same reference (early-return no-op). Skip the
      // spread so s.tasks subscribers don't re-render on unchanged state.
      return prev
    }
    before = task
    after = updated
    nextTasks = {
      ...prev.tasks,
      [taskId]: updated,
    }
    return {
      ...prev,
      tasks: nextTasks,
    }
  })
  // Official 2.1.x system/task_updated — Host merges wire-safe patch.
  if (before && after) {
    emitTaskUpdatedPatch(taskId, before, after)
  }
  // densable shs producer (JFa): stamp t7r when bg job so ihs→u7u can write.
  if (nextTasks) {
    scheduleBgInFlightStamp(nextTasks)
  }
}

/** Wire-safe subset for Host Tasks map (official task_updated.patch). */
function emitTaskUpdatedPatch(
  taskId: string,
  before: TaskState,
  after: TaskState,
): void {
  try {
    const { emitTaskUpdatedSdk } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../sdkEventQueue.js') as typeof import('../sdkEventQueue.js')
    type Patch = Parameters<typeof emitTaskUpdatedSdk>[1]
    const patch: Patch = {}
    if (before.status !== after.status) {
      // Map internal statuses to official wire enum when possible.
      const s = after.status as string
      if (
        s === 'pending' ||
        s === 'running' ||
        s === 'completed' ||
        s === 'failed' ||
        s === 'killed' ||
        s === 'paused'
      ) {
        patch.status = s
      }
    }
    if (before.description !== after.description) {
      patch.description = after.description
    }
    const beforeBg =
      'isBackgrounded' in before
        ? Boolean((before as { isBackgrounded?: boolean }).isBackgrounded)
        : undefined
    const afterBg =
      'isBackgrounded' in after
        ? Boolean((after as { isBackgrounded?: boolean }).isBackgrounded)
        : undefined
    if (beforeBg !== afterBg && afterBg !== undefined) {
      patch.is_backgrounded = afterBg
    }
    const beforeErr =
      'error' in before ? (before as { error?: string }).error : undefined
    const afterErr =
      'error' in after ? (after as { error?: string }).error : undefined
    if (beforeErr !== afterErr && afterErr !== undefined) {
      patch.error = afterErr
    }
    const beforeEnd =
      'endTime' in before ? (before as { endTime?: number }).endTime : undefined
    const afterEnd =
      'endTime' in after ? (after as { endTime?: number }).endTime : undefined
    if (beforeEnd !== afterEnd && typeof afterEnd === 'number') {
      patch.end_time = afterEnd
    }
    const beforePaused =
      'totalPausedMs' in before
        ? (before as { totalPausedMs?: number }).totalPausedMs
        : undefined
    const afterPaused =
      'totalPausedMs' in after
        ? (after as { totalPausedMs?: number }).totalPausedMs
        : undefined
    if (beforePaused !== afterPaused && typeof afterPaused === 'number') {
      patch.total_paused_ms = afterPaused
    }
    if (Object.keys(patch).length > 0) {
      emitTaskUpdatedSdk(taskId, patch)
    }
  } catch {
    // sdkEventQueue optional / bootstrap
  }
}

/**
 * Register a new task in AppState.
 */
export function registerTask(task: TaskState, setAppState: SetAppState): void {
  let isReplacement = false
  let nextTasks: Record<string, TaskState> | undefined
  setAppState(prev => {
    const existing = prev.tasks[task.id]
    isReplacement = existing !== undefined
    // Carry forward UI-held state on re-register (resumeAgentBackground
    // replaces the task; user's retain shouldn't reset). startTime keeps
    // the panel sort stable; messages + diskLoaded preserve the viewed
    // transcript across the replace (the user's just-appended prompt lives
    // in messages and isn't on disk yet).
    // Official ekg merge: retain/startTime/diskLoaded/pendingMessages +
    // keepaliveReasons/ownerAgentId/parentAgentId/spawnDepth so resume
    // replace does not drop live Gge holds or adopt owner tree.
    // Local also preserves messages (viewed transcript not yet on disk).
    // Optional local carry: isIdle (densable ekg omits; avoids panel flash
    // on resume re-register before stream tracker re-yields).
    type EkgCarry = {
      retain: boolean
      startTime: number
      diskLoaded?: boolean
      pendingMessages?: unknown
      messages?: unknown
      keepaliveReasons?: Set<string>
      ownerAgentId?: string
      parentAgentId?: string
      spawnDepth?: number
      isObserver?: boolean
      isIdle?: boolean
      spawnedSubagent?: unknown
      handbackRecipient?: string
      handbackReport?: unknown
      webFetchSavedFiles?: unknown
      forkedSkillName?: string
    }
    const prevTask = existing as EkgCarry | undefined
    const merged: TaskState =
      prevTask && 'retain' in existing
        ? ({
            ...task,
            retain: prevTask.retain,
            startTime: prevTask.startTime,
            ...(prevTask.messages !== undefined
              ? { messages: prevTask.messages }
              : {}),
            diskLoaded: prevTask.diskLoaded,
            pendingMessages: prevTask.pendingMessages as unknown[] | undefined,
            ...(prevTask.keepaliveReasons !== undefined
              ? { keepaliveReasons: prevTask.keepaliveReasons }
              : {}),
            ...(prevTask.ownerAgentId !== undefined
              ? { ownerAgentId: prevTask.ownerAgentId }
              : {}),
            ...(prevTask.parentAgentId !== undefined
              ? { parentAgentId: prevTask.parentAgentId }
              : {}),
            ...(prevTask.spawnDepth !== undefined
              ? { spawnDepth: prevTask.spawnDepth }
              : {}),
            // Official ekg: ...s.isObserver!==void 0&&{isObserver:s.isObserver}
            ...(prevTask.isObserver !== undefined
              ? { isObserver: prevTask.isObserver }
              : {}),
            ...(typeof prevTask.isIdle === 'boolean'
              ? { isIdle: prevTask.isIdle }
              : {}),
            ...(prevTask.spawnedSubagent !== undefined
              ? { spawnedSubagent: prevTask.spawnedSubagent }
              : {}),
            ...(prevTask.handbackRecipient !== undefined
              ? { handbackRecipient: prevTask.handbackRecipient }
              : {}),
            ...(prevTask.handbackReport !== undefined
              ? { handbackReport: prevTask.handbackReport }
              : {}),
            ...(prevTask.webFetchSavedFiles !== undefined
              ? { webFetchSavedFiles: prevTask.webFetchSavedFiles }
              : {}),
            ...(prevTask.forkedSkillName !== undefined
              ? { forkedSkillName: prevTask.forkedSkillName }
              : {}),
          } as TaskState)
        : task
    nextTasks = { ...prev.tasks, [task.id]: merged }
    return { ...prev, tasks: nextTasks }
  })

  // Replacement (resume) — not a new start. Skip to avoid double-emit.
  if (isReplacement) {
    if (nextTasks) scheduleBgInFlightStamp(nextTasks)
    return
  }

  enqueueSdkEvent({
    type: 'system',
    subtype: 'task_started',
    task_id: task.id,
    tool_use_id: task.toolUseId,
    description: task.description,
    subagent_type:
      'agentType' in task ? (task.agentType as string | undefined) : undefined,
    is_backgrounded:
      'isBackgrounded' in task
        ? (task.isBackgrounded as boolean | undefined)
        : undefined,
    spawn_depth:
      'spawnDepth' in task
        ? (task.spawnDepth as number | undefined)
        : undefined,
    task_type: task.type,
    workflow_name:
      'workflowName' in task
        ? (task.workflowName as string | undefined)
        : undefined,
    prompt:
      'prompt' in task && !shouldSuppressTaskStartedPrompt(task)
        ? (task.prompt as string)
        : undefined,
    skip_transcript:
      'skipTranscript' in task
        ? (task.skipTranscript as boolean | undefined)
        : undefined,
    ambient:
      'ambient' in task ? (task.ambient as boolean | undefined) : undefined,
  })
  if (nextTasks) scheduleBgInFlightStamp(nextTasks)
}

/**
 * densable JFa/shs — when running as a bg job worker, recompute t7r from
 * live tasks + command queue so c7u→u7u can patch fan/budget/inFlight.
 * Debounced microtask; no-op outside CLAUDE_JOB_DIR sessions.
 */
type BgInFlightStampHostState = {
  scheduled: boolean
  tasks: Record<string, TaskState> | null
}

const bgInFlightStampByHost = new HostSlot<BgInFlightStampHostState>(() => ({
  scheduled: false,
  tasks: null,
}))

function scheduleBgInFlightStamp(tasks: Record<string, TaskState>): void {
  const state = bgInFlightStampByHost.of(getBootstrapSessionHost())
  state.tasks = tasks
  if (state.scheduled) return
  state.scheduled = true
  const rootSessionRef = new WeakRef(getBootstrapSession().root)
  queueMicrotask(() => {
    state.scheduled = false
    const snap = state.tasks
    state.tasks = null
    if (!snap) return
    const session = rootSessionRef.deref()
    if (!session) return
    runWithSession(session, () => {
      void stampBgInFlightFromLiveState(snap)
    })
  })
}

/**
 * densable JFa/shs producer — full VFa/qFa/zFa + W6e + AWt/vWt budget.
 * Partial running-only stamp would clear budget/items on shs full replace.
 */
async function stampBgInFlightFromLiveState(
  tasks: Record<string, TaskState>,
): Promise<void> {
  try {
    const { stampJFaInFlightFromLiveState } = await import(
      './jfaInFlightStamp.js'
    )
    await stampJFaInFlightFromLiveState(tasks)
  } catch {
    // never throw into task path
  }
}

/**
 * densable `en` skip holds — keepalive only when `'retain' in task`.
 * local_workflow: future evictAfter OR live kill-loop (`!db(id)`).
 * mcp_task: (endTime ?? 0) + gx, gx=30000.
 */
function shouldSkipTerminalEviction(task: TaskState, taskId: string): boolean {
  const now = Date.now()
  if ('retain' in task && (task.keepaliveReasons?.size ?? 0) > 0) {
    return true
  }
  // Panel grace — 'retain' in task narrows to LocalAgentTaskState.
  // evictAfter is optional; default Infinity so unset never auto-evicts.
  if ('retain' in task && (task.evictAfter ?? Infinity) > now) {
    return true
  }
  if (task.type === 'in_process_teammate') {
    const evictAfter = (task as { evictAfter?: number }).evictAfter
    if ((evictAfter ?? 0) > now) {
      return true
    }
  }
  if (task.type === 'local_workflow') {
    const evictAfter = (task as { evictAfter?: number }).evictAfter
    if ((evictAfter ?? 0) > now || !isAgentKillLoopSettled(taskId)) {
      return true
    }
  }
  if (
    task.type === 'mcp_task' &&
    (task.endTime ?? 0) + MCP_TASK_GRACE_MS > now
  ) {
    return true
  }
  return false
}

/**
 * Eagerly evict a terminal task from AppState.
 * The task must be in a terminal state (completed/failed/killed) with notified=true.
 * This allows memory to be freed without waiting for the next query loop iteration.
 * The lazy GC in generateTaskAttachments() remains as a safety net.
 */
export function evictTerminalTask(
  taskId: string,
  setAppState: SetAppState,
): void {
  // densable `en(e,n)` `r` — emit Qn().taskEvicted only after a real drop.
  let evicted = false
  setAppState(prev => {
    const task = prev.tasks?.[taskId]
    if (!task) return prev
    if (!isTerminalTaskStatus(task.status)) return prev
    if (!task.notified) return prev
    // Never evict a task while the user is actively viewing its transcript.
    if (prev.viewingAgentTaskId === taskId) return prev
    if (shouldSkipTerminalEviction(task, taskId)) return prev
    evicted = true
    const { [taskId]: _removed, ...remainingTasks } = prev.tasks
    const transcripts = prev.transcripts ?? {}
    const { [taskId]: _transcript, ...remainingTranscripts } = transcripts
    return {
      ...prev,
      tasks: remainingTasks,
      transcripts: taskId in transcripts ? remainingTranscripts : transcripts,
    }
  })
  if (evicted) {
    // densable Qn().taskEvicted.emit(e). require() avoids framework↔Xm cycle.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../taskRegistry.js').taskEvicted.emit(taskId)
  }
}

/**
 * Official Wge — read keepalive reason set (empty default).
 * Only local_agent tasks carry keepaliveReasons (Wl guard on Gge/tB).
 */
export function getKeepaliveReasons(task: {
  keepaliveReasons?: Set<string>
}): Set<string> {
  return task.keepaliveReasons ?? new Set()
}

/**
 * Official Gge(owner, reason, registry) portable.
 * Adds a keepalive reason on a local_agent owner so panel GC waits until
 * the child (workflow/bash/monitor/agent) detaches via removeKeepaliveReason.
 * No-op when owner missing or not a local_agent task.
 */
export function addKeepaliveReason(
  ownerAgentId: string | undefined | null,
  reason: string,
  registry: TaskRegistry,
): void {
  if (!ownerAgentId || !reason) return
  registry.update(ownerAgentId, task => {
    if (task.type !== 'local_agent') return task
    const current = getKeepaliveReasons(
      task as { keepaliveReasons?: Set<string> },
    )
    if (current.has(reason)) return task
    return {
      ...task,
      keepaliveReasons: new Set(current).add(reason),
    }
  })
}

/**
 * Official tB(owner, reason, registry) portable.
 * Removes a keepalive reason. When the set becomes empty and the owner is
 * terminal + not retained + no evictAfter yet, sets PANEL_GRACE_MS deadline
 * (official Date.now()+_re with _re=30000).
 */
export function removeKeepaliveReason(
  ownerAgentId: string | undefined | null,
  reason: string,
  registry: TaskRegistry,
): void {
  if (!ownerAgentId || !reason) return
  registry.update(ownerAgentId, task => {
    if (task.type !== 'local_agent') return task
    const agent = task as {
      type: 'local_agent'
      status: TaskStatus
      retain?: boolean
      evictAfter?: number
      keepaliveReasons?: Set<string>
    }
    const current = getKeepaliveReasons(agent)
    if (!current.has(reason)) return task
    const next = new Set(current)
    next.delete(reason)
    const shouldScheduleEvict =
      next.size === 0 &&
      isTerminalTaskStatus(agent.status) &&
      !agent.retain &&
      agent.evictAfter === undefined
    return {
      ...task,
      keepaliveReasons: next,
      ...(shouldScheduleEvict
        ? { evictAfter: Date.now() + PANEL_GRACE_MS }
        : {}),
    }
  })
}

/** Official Gge/tB reason prefixes for child task types. */
export function agentKeepaliveReason(taskId: string): string {
  return `agent:${taskId}`
}
export function bashKeepaliveReason(taskId: string): string {
  return `bash:${taskId}`
}
export function monitorKeepaliveReason(taskId: string): string {
  return `monitor:${taskId}`
}
export function workflowKeepaliveReason(taskId: string): string {
  return `workflow:${taskId}`
}

/** densable bot self-KA reason (not a child prefix). */
export function idleWindowKeepaliveReason(): string {
  return IDLE_WINDOW_KEEPALIVE_REASON
}

/**
 * True when the set has any keepalive reason other than flag:idle-window.
 * densable DSu `l` flag: for (p of Wge) if p!==bot { l=true }.
 */
export function hasNonIdleWindowKeepalive(
  reasons: Iterable<string> | undefined | null,
): boolean {
  if (!reasons) return false
  for (const r of reasons) {
    if (r !== IDLE_WINDOW_KEEPALIVE_REASON) return true
  }
  return false
}

/**
 * Official QYi(task, {park}) — panel eviction deadline.
 * - retain → undefined (never auto-evict)
 * - park && keepaliveReasons non-empty → undefined (held open by children)
 * - else → Date.now() + PANEL_GRACE_MS (_re=30000)
 */
export function computePanelEvictAfter(
  task: {
    retain?: boolean
    keepaliveReasons?: Set<string>
  },
  opts: { park: boolean },
): number | undefined {
  if (task.retain) return undefined
  if (opts.park && (task.keepaliveReasons?.size ?? 0) > 0) return undefined
  return Date.now() + PANEL_GRACE_MS
}

/**
 * densable YC(task): completed + keepaliveReasons non-empty.
 * Local also requires type===local_agent. BRt ownerBusy uses YC(owner)&&!pn().
 */
export function isParkedKeepaliveAgent(task: {
  type?: string
  status?: TaskStatus
  keepaliveReasons?: Set<string>
}): boolean {
  return (
    task.type === 'local_agent' &&
    task.status === 'completed' &&
    (task.keepaliveReasons?.size ?? 0) > 0
  )
}

/**
 * densable Yqe park pe — count `agent:` keepalive reasons on owner task.
 * Gold: for (let He of Ce.keepaliveReasons) if(He.startsWith("agent:")) pe++
 */
export function countAgentKeepaliveChildren(
  ownerAgentId: string | undefined | null,
  registry: TaskRegistry,
): number {
  if (!ownerAgentId) return 0
  const task = registry.get(ownerAgentId)
  if (!task || task.type !== 'local_agent') return 0
  const reasons = getKeepaliveReasons(
    task as { keepaliveReasons?: Set<string> },
  )
  let pe = 0
  for (const r of reasons) {
    if (r.startsWith('agent:')) pe++
  }
  return pe
}

/**
 * Official JXt(ownerId, registry): owner still holds any `agent:` keepalive.
 * Used after Jeo to decide whether the finishing agent has live children.
 */
export function hasLiveAgentKeepaliveChildren(
  ownerAgentId: string | undefined | null,
  registry: TaskRegistry,
): boolean {
  return countAgentKeepaliveChildren(ownerAgentId, registry) > 0
}

/**
 * densable `d9e` — wait-kids after Yq, before handback bounce.
 * agent: always; workflow: when backgrounded (`a$r` is gold `!1`);
 * bash: when backgrounded and `tengu_concurrent_shore` (default true).
 * Never export minify d9e|a$r|GB.
 */
export function hasHandbackWaitKids(
  ownerAgentId: string | undefined | null,
  registry: TaskRegistry,
): boolean {
  if (!ownerAgentId) return false
  const task = registry.get(ownerAgentId)
  if (!task || task.type !== 'local_agent') return false
  const reasons = getKeepaliveReasons(
    task as { keepaliveReasons?: Set<string> },
  )
  const backgrounded = 'isBackgrounded' in task && task.isBackgrounded === true
  const bashKidsEnabled = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_concurrent_shore',
    true,
  )
  for (const reason of reasons) {
    if (reason.startsWith('agent:')) return true
    if (backgrounded && reason.startsWith('workflow:')) return true
    if (backgrounded && bashKidsEnabled && reason.startsWith('bash:')) {
      return true
    }
  }
  return false
}

/**
 * densable Jr (pure status/JXt half): skip async_launched promote when the
 * agent is already non-running and has no live agent: children.
 * Gold full: Jr = Nt==="backgrounded" && !Zt && Vt!==void0 && Vt!=="running" && !JXt
 * Caller supplies backgrounded && !Zt (or mid-bg isBackgrounded).
 */
export function isJrDeadBackgroundPromote(
  status: TaskStatus | string | undefined,
  hasLiveAgentChildren: boolean,
): boolean {
  return status !== undefined && status !== 'running' && !hasLiveAgentChildren
}

/**
 * Official Lfe/Jeo(ownerId, registry) — sweep stale keepalive holds.
 *
 * For each `agent:` / `workflow:` / `bash:` reason on the owner:
 * - if a task-notification is still queued for that child+owner → keep
 * - else if child missing OR local_agent notified OR ownerAgentId !== owner
 *   OR local_workflow notified OR local_bash notified+terminal → tB detach
 *
 * densable Yq: `Tn(h)&&(h.notified||h.ownerAgentId!==e)` — a live local_agent
 * whose owner is missing or not this parent must not hold `agent:` occupancy.
 *
 * 2.1.243 #21: bash: is in the official prefix set (was leftover-omitted).
 * Called before DSu complete so a finishing parent drops children that already
 * notified (or vanished) and no longer need panel parking.
 */
export function sweepStaleKeepaliveReasons(
  ownerAgentId: string | undefined | null,
  registry: TaskRegistry,
): void {
  if (!ownerAgentId) return

  const owner = registry.get(ownerAgentId)
  if (!owner || owner.type !== 'local_agent') return
  const reasons = [
    ...getKeepaliveReasons(owner as { keepaliveReasons?: Set<string> }),
  ]
  if (reasons.length === 0) return

  const pendingChildIds = new Set<string>()
  for (const cmd of getCommandQueue()) {
    if (
      cmd.mode === 'task-notification' &&
      cmd.agentId === ownerAgentId &&
      typeof cmd.taskId === 'string' &&
      cmd.taskId.length > 0
    ) {
      pendingChildIds.add(cmd.taskId)
    }
  }

  const tasks = registry.all()

  for (const reason of reasons) {
    let childId: string | undefined
    if (reason.startsWith('agent:')) childId = reason.slice('agent:'.length)
    else if (reason.startsWith('workflow:'))
      childId = reason.slice('workflow:'.length)
    else if (reason.startsWith('bash:')) childId = reason.slice('bash:'.length)
    else if (reason.startsWith('monitor:'))
      childId = reason.slice('monitor:'.length)
    else continue

    if (pendingChildIds.has(childId)) continue

    const child = tasks[childId]
    const shouldDetach =
      !child ||
      (child.type === 'local_agent' &&
        (child.notified || child.ownerAgentId !== ownerAgentId)) ||
      (child.type === 'local_workflow' && child.notified) ||
      ((child.type === 'local_bash' ||
        child.type === 'monitor_mcp' ||
        child.type === 'monitor_ws') &&
        child.notified &&
        isTerminalTaskStatus(child.status))
    if (shouldDetach) {
      removeKeepaliveReason(ownerAgentId, reason, registry)
    }
  }
}

/**
 * Get all running tasks.
 */
export function getRunningTasks(state: AppState): TaskState[] {
  const tasks = state.tasks ?? {}
  return Object.values(tasks).filter(task => task.status === 'running')
}

/**
 * Generate attachments for tasks with new output or status changes.
 * Called by the framework to create push notifications.
 */
export async function generateTaskAttachments(state: AppState): Promise<{
  attachments: TaskAttachment[]
  // Only the offset patch — NOT the full task. The task may transition to
  // completed during getTaskOutputDelta's async disk read, and spreading the
  // full stale snapshot would clobber that transition (zombifying the task).
  updatedTaskOffsets: Record<string, number>
  evictedTaskIds: string[]
}> {
  const attachments: TaskAttachment[] = []
  const updatedTaskOffsets: Record<string, number> = {}
  const evictedTaskIds: string[] = []
  const tasks = state.tasks ?? {}

  for (const taskState of Object.values(tasks)) {
    if (taskState.notified) {
      switch (taskState.status) {
        case 'completed':
        case 'failed':
        case 'killed':
          // Evict terminal tasks — they've been consumed and can be GC'd
          evictedTaskIds.push(taskState.id)
          continue
        case 'pending':
          // Keep in map — hasn't run yet, but parent already knows about it
          continue
        case 'running':
          // Fall through to running logic below
          break
      }
    }

    if (taskState.status === 'running') {
      const delta = await getTaskOutputDelta(
        taskState.id,
        taskState.outputOffset,
      )
      if (delta.content) {
        updatedTaskOffsets[taskState.id] = delta.newOffset
      }
    }

    // Completed tasks are NOT notified here — each task type handles its own
    // completion notification via enqueuePendingNotification(). Generating
    // attachments here would race with those per-type callbacks, causing
    // dual delivery (one inline attachment + one separate API turn).
  }

  return { attachments, updatedTaskOffsets, evictedTaskIds }
}

/**
 * Apply the outputOffset patches and evictions from generateTaskAttachments.
 * Merges patches against FRESH prev.tasks (not the stale pre-await snapshot),
 * so concurrent status transitions aren't clobbered.
 */
export function applyTaskOffsetsAndEvictions(
  setAppState: SetAppState,
  updatedTaskOffsets: Record<string, number>,
  evictedTaskIds: string[],
): void {
  const offsetIds = Object.keys(updatedTaskOffsets)
  if (offsetIds.length === 0 && evictedTaskIds.length === 0) {
    return
  }
  const evicted: string[] = []
  setAppState(prev => {
    let changed = false
    const newTasks = { ...prev.tasks }
    let transcripts: typeof prev.transcripts | undefined
    for (const id of offsetIds) {
      const fresh = newTasks[id]
      // Re-check status on fresh state — task may have completed during the
      // await. If it's no longer running, the offset update is moot.
      if (fresh?.status === 'running') {
        newTasks[id] = { ...fresh, outputOffset: updatedTaskOffsets[id]! }
        changed = true
      }
    }
    for (const id of evictedTaskIds) {
      const fresh = newTasks[id]
      // Re-check terminal+notified on fresh state (TOCTOU: resume may have
      // replaced the task during the generateTaskAttachments await)
      if (!fresh || !isTerminalTaskStatus(fresh.status) || !fresh.notified) {
        continue
      }
      if (
        prev.viewingAgentTaskId === id ||
        shouldSkipTerminalEviction(fresh, id)
      ) {
        continue
      }
      delete newTasks[id]
      if (id in prev.transcripts) {
        transcripts ??= { ...prev.transcripts }
        delete transcripts[id]
      }
      evicted.push(id)
      changed = true
    }
    return changed
      ? {
          ...prev,
          tasks: newTasks,
          ...(transcripts !== undefined ? { transcripts } : {}),
        }
      : prev
  })
  for (const id of evicted) {
    require('../taskRegistry.js').taskEvicted.emit(id)
  }
}

/**
 * Poll all running tasks and check for updates.
 * This is the main polling loop called by the framework.
 */
export async function pollTasks(
  getAppState: () => AppState,
  setAppState: SetAppState,
): Promise<void> {
  const state = getAppState()
  const { attachments, updatedTaskOffsets, evictedTaskIds } =
    await generateTaskAttachments(state)

  applyTaskOffsetsAndEvictions(setAppState, updatedTaskOffsets, evictedTaskIds)

  // Send notifications for completed tasks
  for (const attachment of attachments) {
    enqueueTaskNotification(attachment)
  }
}

const TASK_NOTIFICATION_CLOSE_RE = new RegExp(
  `<(?=\\s*/\\s*${TASK_NOTIFICATION_TAG}\\b)`,
  'gi',
)

/**
 * Official 2.1.331 `zi` (@7584116): escape any literal `</task-notification>`
 * (including whitespace/case variants) inside trailing content so untrusted
 * output cannot close or spoof the `<task-notification>` XML envelope early.
 */
export function escapeTaskNotificationTrailing(trailing: string): string {
  return trailing.replace(TASK_NOTIFICATION_CLOSE_RE, '&lt;')
}

/**
 * Official 2.1.331 `zi` (@7584116): format a `<task-notification>` XML envelope
 * and sanitize any literal closing `</task-notification>` tags in `trailing`.
 */
export function formatTaskNotificationXml(opts: {
  taskId: string
  toolUseId?: string
  taskType?: string
  outputFile?: string
  status: string
  summary: string
  summaryLead?: string
  body?: string
  trailing?: string
}): string {
  const fields: Array<[string, string | undefined]> = [
    [TASK_ID_TAG, opts.taskId],
    [TOOL_USE_ID_TAG, opts.toolUseId],
    [TASK_TYPE_TAG, opts.taskType],
    [OUTPUT_FILE_TAG, opts.outputFile],
    [STATUS_TAG, opts.status],
    [SUMMARY_TAG, opts.summary],
  ]
  let xml = `<${TASK_NOTIFICATION_TAG}>`
  for (const [tag, value] of fields) {
    if (value) {
      xml += `\n${tag === SUMMARY_TAG ? (opts.summaryLead ?? '') : ''}<${tag}>${value}</${tag}>`
    }
  }
  const safeTrailing = opts.trailing
    ? escapeTaskNotificationTrailing(opts.trailing)
    : ''
  return `${xml}${opts.body ?? ''}\n</${TASK_NOTIFICATION_TAG}>${safeTrailing}`
}

/**
 * Enqueue a task notification to the message queue.
 */
function enqueueTaskNotification(attachment: TaskAttachment): void {
  const statusText = getStatusText(attachment.status)
  const outputPath = isDisklessActive()
    ? ''
    : getTaskOutputPath(attachment.taskId)
  const message = formatTaskNotificationXml({
    taskId: escapeXml(attachment.taskId),
    toolUseId: attachment.toolUseId
      ? escapeXml(attachment.toolUseId)
      : undefined,
    taskType: escapeXml(attachment.taskType),
    outputFile: escapeXml(outputPath),
    status: escapeXml(attachment.status),
    summary: escapeXml(`Task "${attachment.description}" ${statusText}`),
  })

  enqueuePendingNotification({ value: message, mode: 'task-notification' })
}

/**
 * Official 2.1.328 (#428): omit `prompt` on `task_started` when a
 * `local_agent` task was woken by a background task notification
 * (`promptIsNotice: true`), so desktop/web/VS Code do not show raw
 * `<task-notification>` XML as the subagent prompt.
 */
export function shouldSuppressTaskStartedPrompt(task: {
  type?: string
  promptIsNotice?: boolean
}): boolean {
  return task.type === 'local_agent' && task.promptIsNotice === true
}

export type SweptBackgroundAgentNotification = {
  value: string
  mode: 'task-notification'
  shouldQuery: false
  isMeta: true
  skipAttachments: true
  priority: 'next'
  taskId: string
  userStopNotice: true
}

/**
 * Official 2.1.328 (#593) `fae` / `mMr` / `task_swept_agent_notice`:
 * When an SDK interrupt sweeps running background `local_agent` tasks owned by
 * the main thread, enqueue a `task-notification` for each stopped agent so the
 * model knows the agent was stopped and does not claim it is still running.
 */
export function notifySweptBackgroundAgents(
  tasks: Readonly<Record<string, TaskState>>,
  setAppState: SetAppState,
  opts?: {
    reason?: string
    sweptIds?: Iterable<string>
    enqueue?: (notification: SweptBackgroundAgentNotification) => void
    emitTerminatedSdk?: typeof emitTaskTerminatedSdk
  },
): string[] {
  const enqueue = opts?.enqueue ?? enqueuePendingNotification
  const emitTerminated = opts?.emitTerminatedSdk ?? emitTaskTerminatedSdk
  const reason = opts?.reason ?? 'was stopped by user interrupt'
  const sweptIdSet = opts?.sweptIds ? new Set(opts.sweptIds) : null
  const mainAgentId = String(getMainThreadAgentId())
  const notifiedIds: string[] = []

  for (const task of Object.values(tasks)) {
    if (sweptIdSet && !sweptIdSet.has(task.id)) continue
    if (task.type !== 'local_agent') continue
    if (task.status !== 'running' && task.status !== 'killed') continue
    if (task.notified) continue
    if ('isBackgrounded' in task && !task.isBackgrounded) continue
    const ownerAgentId =
      'ownerAgentId' in task
        ? (task.ownerAgentId as string | undefined)
        : undefined
    if (
      ownerAgentId !== undefined &&
      ownerAgentId !== 'main' &&
      ownerAgentId !== mainAgentId
    ) {
      continue
    }

    const outputPath = isDisklessActive() ? '' : getTaskOutputPath(task.id)
    const summary = `Agent "${task.description}" ${reason}`
    const message = formatTaskNotificationXml({
      taskId: escapeXml(task.id),
      toolUseId: task.toolUseId ? escapeXml(task.toolUseId) : undefined,
      taskType: escapeXml(task.type),
      outputFile: escapeXml(outputPath),
      status: 'killed',
      summary: escapeXml(summary),
    })

    // Because we mark `notified: true` below (preventing enqueueAgentNotification
    // from emitting later), emit the once-gated SDK `system/task_notification`
    // termination event here so SDK/Desktop/VS Code hosts transition the agent
    // out of `running` on `interrupt` / `end_session`.
    emitTerminated(task.id, 'stopped', {
      toolUseId: task.toolUseId,
      outputFile: outputPath,
      summary,
    })

    enqueue({
      value: message,
      mode: 'task-notification',
      shouldQuery: false,
      isMeta: true,
      skipAttachments: true,
      priority: 'next',
      taskId: task.id,
      userStopNotice: true,
    })
    notifiedIds.push(task.id)
  }

  if (notifiedIds.length > 0) {
    const idSet = new Set(notifiedIds)
    setAppState(prev => {
      let changed = false
      const nextTasks = { ...prev.tasks }
      for (const id of idSet) {
        const current = nextTasks[id]
        if (current && !current.notified) {
          nextTasks[id] = { ...current, notified: true }
          changed = true
        }
      }
      return changed ? { ...prev, tasks: nextTasks } : prev
    })
  }

  return notifiedIds
}

/**
 * Get human-readable status text.
 */
function getStatusText(status: TaskStatus): string {
  switch (status) {
    case 'completed':
      return 'completed successfully'
    case 'failed':
      return 'failed'
    case 'killed':
      return 'was stopped'
    case 'running':
      return 'is running'
    case 'pending':
      return 'is pending'
    case 'paused':
      return 'was paused'
  }
}

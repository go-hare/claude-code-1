import { AsyncLocalStorage } from 'async_hooks'
import { lstat, mkdir, readdir, readFile, unlink, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { z } from 'zod/v4'
import { getSessionId } from '../bootstrap/state.js'
import { uniq } from './array.js'
import { logForDebugging } from './debug.js'
import { isDisklessActive } from './disklessGuards.js'
import {
  getClaudeConfigHomeDir,
  getTeamsDir,
  isEnvDefinedFalsy,
} from './envUtils.js'
import { errorMessage, getErrnoCode } from './errors.js'
import { lazySchema } from './lazySchema.js'
import * as lockfile from './lockfile.js'
import { logError } from './log.js'
import { getBootstrapSessionHost } from './sessionHost.js'
import { createSignal } from './signal.js'
import { jsonParse, jsonStringify } from './slowOperations.js'
import { getTeamName } from './teammate.js'
import { getTeammateContext } from './teammateContext.js'

/**
 * Official 2.1.331 `Jo().taskList` — per-`SessionHost` task-list state bag so
 * concurrent hosts in the same process never collide on `leaderTeamName`,
 * `sessionTaskListId`, `ownTaskListId`, or update subscribers.
 */
type InMemoryTaskList = {
  tasks: Map<string, Task>
  highWaterMark: number
}

type HostTaskListState = {
  leaderTeamName: string | undefined
  sessionTaskListId: string | undefined
  ownTaskListId: string | undefined
  tasksUpdated: ReturnType<typeof createSignal>
  memoryLists: Map<string, InMemoryTaskList>
  memorySessionPointers: Map<string, string>
  locks: Map<string, Promise<void>>
  lockWaitedOutAt: Map<string, number>
}

const taskListStateByHost = new WeakMap<object, HostTaskListState>()

function getHostTaskListState(): HostTaskListState {
  const host = getBootstrapSessionHost()
  let state = taskListStateByHost.get(host)
  if (!state) {
    state = {
      leaderTeamName: undefined,
      sessionTaskListId: undefined,
      ownTaskListId: undefined,
      tasksUpdated: createSignal(),
      memoryLists: new Map(),
      memorySessionPointers: new Map(),
      locks: new Map(),
      lockWaitedOutAt: new Map(),
    }
    taskListStateByHost.set(host, state)
  }
  return state
}

function getMemoryTaskList(taskListId: string): InMemoryTaskList {
  const state = getHostTaskListState()
  const key = sanitizePathComponent(taskListId)
  let list = state.memoryLists.get(key)
  if (!list) {
    list = { tasks: new Map(), highWaterMark: 0 }
    state.memoryLists.set(key, list)
  }
  return list
}

function cloneTaskRecord(task: Task): Task {
  return {
    ...task,
    blocks: [...task.blocks],
    blockedBy: [...task.blockedBy],
    ...(task.metadata !== undefined ? { metadata: { ...task.metadata } } : {}),
  }
}

function highestMemoryTaskId(list: InMemoryTaskList): number {
  let highest = list.highWaterMark
  for (const id of list.tasks.keys()) {
    const parsed = parseInt(id, 10)
    if (!isNaN(parsed) && parsed > highest) {
      highest = parsed
    }
  }
  return highest
}

/**
 * Sets the leader's team name for task list resolution.
 * Called when the session team is initialized.
 */
export function setLeaderTeamName(teamName: string): void {
  const state = getHostTaskListState()
  if (state.leaderTeamName === teamName) return
  state.leaderTeamName = teamName
  // Changing the task list ID is a "tasks updated" event for subscribers —
  // they're now looking at a different directory.
  notifyTasksUpdated()
  void persistSessionTaskListId()
}

/**
 * Clears the leader's team name.
 * Called when a team is deleted.
 */
export function clearLeaderTeamName(): void {
  const state = getHostTaskListState()
  if (state.leaderTeamName === undefined) return
  state.leaderTeamName = undefined
  notifyTasksUpdated()
}

export function getLeaderTeamName(): string | undefined {
  return getHostTaskListState().leaderTeamName
}

/**
 * Sets or clears the session-scoped task list ID (e.g. restored on resume/clear).
 */
export function setSessionTaskListId(
  listId: string | undefined,
  opts?: { persist?: boolean },
): void {
  const state = getHostTaskListState()
  if (state.sessionTaskListId === listId) return
  state.sessionTaskListId = listId
  notifyTasksUpdated()
  if (opts?.persist !== false && listId !== undefined) {
    void persistSessionTaskListId()
  }
}

export function getSessionTaskListId(): string | undefined {
  return getHostTaskListState().sessionTaskListId
}

/**
 * Sets or clears the session's own task list ID override (gold `ownTaskListId`).
 */
export function setOwnTaskListId(listId: string | undefined): void {
  const state = getHostTaskListState()
  if (state.ownTaskListId === listId) return
  state.ownTaskListId = listId
  notifyTasksUpdated()
}

export function getOwnTaskListId(
  fallbackSessionId: string = getSessionId(),
): string {
  return getHostTaskListState().ownTaskListId ?? fallbackSessionId
}

export function resetTaskListState(): void {
  const state = getHostTaskListState()
  const hadIds =
    state.leaderTeamName !== undefined ||
    state.sessionTaskListId !== undefined ||
    state.ownTaskListId !== undefined
  const hadMem =
    state.memoryLists.size > 0 || state.memorySessionPointers.size > 0
  if (!hadIds && !hadMem) {
    return
  }
  state.leaderTeamName = undefined
  state.sessionTaskListId = undefined
  state.ownTaskListId = undefined
  state.memoryLists.clear()
  state.memorySessionPointers.clear()
  state.lockWaitedOutAt.clear()
  notifyTasksUpdated()
}

/** Official `Cxo` (#1252) — persisted session task list pointer filename. */
export const SESSION_TASK_LIST_FILE = '.session-task-list'
/** Official 2.1.331 `ebs` — post-/clear session task list pointer filename. */
export const SESSION_LIST_FILE = '.session-list'
const VALID_SESSION_TASK_LIST_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/
const SESSION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function sessionTeamKeyForTasks(sessionId: string): string {
  const suffix = SESSION_UUID_RE.test(sessionId)
    ? sessionId.slice(0, 8).toLowerCase()
    : sessionId.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase()
  return `session-${suffix}`
}

/**
 * Official 2.1.331 `Wmd` — record the active team/session task list ID under
 * the new session's `session-<id>` tasks directory after `/clear` so a later
 * `--resume` / `/resume` can still locate the task list.
 */
export async function noteSessionTaskListAfterClear(
  sessionId: string = getSessionId(),
): Promise<void> {
  const state = getHostTaskListState()
  const listId = state.sessionTaskListId ?? state.leaderTeamName
  if (!listId || process.env.CLAUDE_CODE_TASK_LIST_ID) return
  if (!VALID_SESSION_TASK_LIST_ID_RE.test(listId)) return
  if (isDisklessActive()) {
    state.memorySessionPointers.set(sessionTeamKeyForTasks(sessionId), listId)
    return
  }
  try {
    const dir = getTasksDir(sessionTeamKeyForTasks(sessionId))
    const parent = dirname(dir)
    for (const folder of [parent, dir]) {
      try {
        await mkdir(folder, { recursive: folder === parent })
      } catch (err) {
        if (getErrnoCode(err) !== 'EEXIST') throw err
      }
      const info = await lstat(folder)
      if (!info.isDirectory() || info.isSymbolicLink()) {
        logForDebugging(
          '[sessionTeam] Not noting the task list of the cleared session: its folder is not a plain directory',
          { level: 'warn' },
        )
        return
      }
    }
    await writeFile(join(dir, SESSION_LIST_FILE), listId, 'utf-8')
  } catch (error) {
    logForDebugging(
      `[sessionTeam] Could not note the task list of the cleared session: ${errorMessage(error)}`,
      { level: 'warn' },
    )
  }
}

/**
 * Persist the active team/session task list ID under the session's team task
 * folder so `--resume`/`--continue`/`/clear` can restore it (#1252).
 */
export async function persistSessionTaskListId(
  sessionId: string = getSessionId(),
): Promise<void> {
  const state = getHostTaskListState()
  const activeListId = state.sessionTaskListId ?? state.leaderTeamName
  if (!activeListId || process.env.CLAUDE_CODE_TASK_LIST_ID) return
  if (!VALID_SESSION_TASK_LIST_ID_RE.test(activeListId)) return
  if (isDisklessActive()) {
    state.memorySessionPointers.set(
      sessionTeamKeyForTasks(sessionId),
      activeListId,
    )
    return
  }
  try {
    const teamTasksDir = getTasksDir(sessionTeamKeyForTasks(sessionId))
    await mkdir(teamTasksDir, { recursive: true })
    await writeFile(
      join(teamTasksDir, SESSION_TASK_LIST_FILE),
      activeListId,
      'utf-8',
    )
  } catch (error) {
    logForDebugging(
      `[sessionTeam] Could not persist session task list ID: ${errorMessage(error)}`,
      { level: 'warn' },
    )
  }
}

/**
 * Restore a previously persisted team/session task list ID on `--resume` /
 * `--continue` / `--session-id` (#1252).
 */
export async function restoreSessionTaskListId(
  sessionId: string = getSessionId(),
): Promise<string | undefined> {
  if (process.env.CLAUDE_CODE_TASK_LIST_ID) {
    return process.env.CLAUDE_CODE_TASK_LIST_ID
  }
  if (isDisklessActive()) {
    const saved = getHostTaskListState().memorySessionPointers.get(
      sessionTeamKeyForTasks(sessionId),
    )
    if (saved && VALID_SESSION_TASK_LIST_ID_RE.test(saved)) {
      setSessionTaskListId(saved, { persist: false })
      return saved
    }
    return undefined
  }
  const teamTasksDir = getTasksDir(sessionTeamKeyForTasks(sessionId))
  for (const filename of [SESSION_LIST_FILE, SESSION_TASK_LIST_FILE]) {
    try {
      const saved = (
        await readFile(join(teamTasksDir, filename), 'utf-8')
      ).trim()
      if (VALID_SESSION_TASK_LIST_ID_RE.test(saved)) {
        setSessionTaskListId(saved, { persist: false })
        return saved
      }
    } catch {
      // Try next pointer file
    }
  }
  return undefined
}

/**
 * Register a listener to be called when tasks are updated in this host.
 * Returns an unsubscribe function.
 */
export function onTasksUpdated(listener: () => void): () => void {
  return getHostTaskListState().tasksUpdated.subscribe(listener)
}

/**
 * Notify listeners that tasks have been updated.
 * Called internally after createTask, updateTask, etc.
 * Wraps emit in try/catch so listener failures never propagate to callers
 * (task mutations must succeed from the caller's perspective).
 */
export function notifyTasksUpdated(): void {
  try {
    getHostTaskListState().tasksUpdated.emit()
  } catch {
    // Ignore listener errors — task mutations must not fail due to notification issues
  }
}

export const TASK_STATUSES = ['pending', 'in_progress', 'completed'] as const

export const TaskStatusSchema = lazySchema(() =>
  z.enum(['pending', 'in_progress', 'completed']),
)
export type TaskStatus = z.infer<ReturnType<typeof TaskStatusSchema>>

export const TaskSchema = lazySchema(() =>
  z.object({
    id: z.string(),
    subject: z.string(),
    description: z.string(),
    activeForm: z.string().optional(), // present continuous form for spinner (e.g., "Running tests")
    owner: z.string().optional(), // agent ID
    status: TaskStatusSchema(),
    blocks: z.array(z.string()), // task IDs this task blocks
    blockedBy: z.array(z.string()), // task IDs that block this task
    metadata: z.record(z.string(), z.unknown()).optional(), // arbitrary metadata
  }),
)
export type Task = z.infer<ReturnType<typeof TaskSchema>>

export type ActiveTaskExecutionContext = {
  taskListId: string
  taskId: string
}

export type TaskExecutionMetadata = {
  linkedBackgroundTaskId?: string
  linkedBackgroundTaskType?: string
  linkedAgentId?: string
  completionSuggestedAt?: string
  completionSuggestedByBackgroundTaskId?: string
}

const taskExecutionContextStorage =
  new AsyncLocalStorage<ActiveTaskExecutionContext>()

export function runWithActiveTaskExecutionContext<T>(
  context: ActiveTaskExecutionContext,
  fn: () => T,
): T {
  return taskExecutionContextStorage.run(context, fn)
}

export function getActiveTaskExecutionContext():
  | ActiveTaskExecutionContext
  | undefined {
  return taskExecutionContextStorage.getStore()
}

export async function resolveOpenTaskExecutionContext(
  taskListId = getTaskListId(),
  owner = taskListId,
): Promise<ActiveTaskExecutionContext | undefined> {
  const openOwnedTasks = (await listTasks(taskListId)).filter(
    task => task.status !== 'completed' && task.owner === owner,
  )
  if (openOwnedTasks.length !== 1) {
    return undefined
  }
  const [task] = openOwnedTasks
  return {
    taskListId,
    taskId: task.id,
  }
}

export function getTaskExecutionMetadata(
  task: Task,
): TaskExecutionMetadata | undefined {
  const value = task.metadata?.taskExecution
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  return value as TaskExecutionMetadata
}

async function updateTaskExecutionMetadata(
  taskListId: string,
  taskId: string,
  updater: (
    existing: TaskExecutionMetadata | undefined,
    task: Task,
  ) => TaskExecutionMetadata | undefined,
): Promise<Task | null> {
  const existingTask = await getTask(taskListId, taskId)
  if (!existingTask) {
    return null
  }

  const nextTaskExecution = updater(
    getTaskExecutionMetadata(existingTask),
    existingTask,
  )
  const nextMetadata = { ...(existingTask.metadata ?? {}) }

  if (nextTaskExecution && Object.keys(nextTaskExecution).length > 0) {
    nextMetadata.taskExecution = nextTaskExecution
  } else {
    delete nextMetadata.taskExecution
  }

  return updateTask(taskListId, taskId, {
    metadata: Object.keys(nextMetadata).length > 0 ? nextMetadata : undefined,
  })
}

export async function linkTaskToBackgroundTask(
  taskListId: string,
  taskId: string,
  linkage: {
    backgroundTaskId: string
    backgroundTaskType: string
    agentId?: string
  },
): Promise<Task | null> {
  return updateTaskExecutionMetadata(taskListId, taskId, existing => ({
    ...(existing ?? {}),
    linkedBackgroundTaskId: linkage.backgroundTaskId,
    linkedBackgroundTaskType: linkage.backgroundTaskType,
    linkedAgentId: linkage.agentId,
    completionSuggestedAt: undefined,
    completionSuggestedByBackgroundTaskId: undefined,
  }))
}

export async function markTaskCompletionSuggested(
  taskListId: string,
  taskId: string,
  backgroundTaskId: string,
): Promise<boolean> {
  let wroteSuggestion = false
  const updated = await updateTaskExecutionMetadata(
    taskListId,
    taskId,
    (existing, task) => {
      if (
        task.status !== 'in_progress' ||
        existing?.linkedBackgroundTaskId !== backgroundTaskId ||
        existing?.completionSuggestedByBackgroundTaskId === backgroundTaskId
      ) {
        return existing
      }

      wroteSuggestion = true
      return {
        ...(existing ?? {}),
        completionSuggestedAt: new Date().toISOString(),
        completionSuggestedByBackgroundTaskId: backgroundTaskId,
      }
    },
  )

  if (!updated) {
    return false
  }

  return wroteSuggestion
}

// High water mark file name - stores the maximum task ID ever assigned
const HIGH_WATER_MARK_FILE = '.highwatermark'

// Lock options: retry with backoff so concurrent callers (multiple Claudes
// in a swarm) wait for the lock instead of failing immediately. The sync
// lockSync API blocked the event loop; the async API needs explicit retries
// to achieve the same serialization semantics.
//
// Budget sized for ~10+ concurrent swarm agents: each critical section does
// readdir + N×readFile + writeFile (~50-100ms on slow disks), so the last
// caller in a 10-way race needs ~900ms. retries=30 gives ~2.6s total wait.
const LOCK_OPTIONS = {
  retries: {
    retries: 30,
    minTimeout: 5,
    maxTimeout: 100,
  },
}

/** Official 2.1.334 `Xt` / `Qt` (#57/#251): delete lock wait-out tracking. */
const DELETE_LOCK_WAIT_THRESHOLD_MS = 2000
const DELETE_FALLBACK_LOCK_OPTIONS = {
  list: { ...LOCK_OPTIONS, retries: 0 },
  task: { ...LOCK_OPTIONS, retries: { ...LOCK_OPTIONS.retries, retries: 4 } },
}

function acquireInProcessTaskLock(key: string): Promise<() => Promise<void>> {
  const { locks } = getHostTaskListState()
  return new Promise(resolveAcquire => {
    const prev = locks.get(key) ?? Promise.resolve()
    let releaseTail: () => void = () => {}
    const gate = new Promise<void>(resolveGate => {
      releaseTail = resolveGate
    })
    const tail = prev.then(() => gate)
    locks.set(key, tail)
    void prev.then(() => {
      let released = false
      resolveAcquire(async () => {
        if (released) return
        released = true
        releaseTail()
        if (locks.get(key) === tail) {
          locks.delete(key)
        }
      })
    })
  })
}

async function lockTaskList(
  taskListId: string,
  options: Parameters<typeof lockfile.lock>[1] = LOCK_OPTIONS,
): Promise<() => Promise<void>> {
  if (isDisklessActive()) {
    return acquireInProcessTaskLock(sanitizePathComponent(taskListId))
  }
  const lockPath = await ensureTaskListLockFile(taskListId)
  return lockfile.lock(lockPath, options)
}

function lockTask(
  taskListId: string,
  taskId: string,
  options: Parameters<typeof lockfile.lock>[1] = LOCK_OPTIONS,
): Promise<() => Promise<void>> {
  if (isDisklessActive()) {
    return acquireInProcessTaskLock(
      `${sanitizePathComponent(taskListId)}/${sanitizePathComponent(taskId)}`,
    )
  }
  const taskPath = getTaskPath(taskListId, taskId)
  return lockfile.lock(`${taskPath}.v5-lock-anchor`, {
    lockfilePath: `${taskPath}.lock`,
    realpath: false,
    ...LOCK_OPTIONS,
    ...options,
  })
}

async function acquireDeleteLock(
  ctx: { taskListId: string; taskId: string; at: number },
  kind: 'list' | 'task',
  acquire: (
    opts: Parameters<typeof lockfile.lock>[1],
  ) => Promise<() => Promise<void>>,
): Promise<(() => Promise<void>) | undefined> {
  const { lockWaitedOutAt } = getHostTaskListState()
  const key = `${sanitizePathComponent(ctx.taskListId)}/${kind}`
  const waitedOut = (lockWaitedOutAt.get(key) ?? -Infinity) >= ctx.at
  const startedAt = performance.now()
  try {
    const release = await acquire(
      waitedOut ? DELETE_FALLBACK_LOCK_OPTIONS[kind] : LOCK_OPTIONS,
    )
    lockWaitedOutAt.delete(key)
    return release
  } catch (err) {
    if (performance.now() - startedAt > DELETE_LOCK_WAIT_THRESHOLD_MS) {
      lockWaitedOutAt.set(key, performance.now())
    }
    logForDebugging(
      `[Tasks] deleting task ${ctx.taskId} without a lock: ${errorMessage(err)}`,
      { level: 'warn' },
    )
    return undefined
  }
}

function getHighWaterMarkPath(taskListId: string): string {
  return join(getTasksDir(taskListId), HIGH_WATER_MARK_FILE)
}

async function readHighWaterMark(taskListId: string): Promise<number> {
  const path = getHighWaterMarkPath(taskListId)
  try {
    const content = (await readFile(path, 'utf-8')).trim()
    const value = parseInt(content, 10)
    return isNaN(value) ? 0 : value
  } catch {
    return 0
  }
}

async function writeHighWaterMark(
  taskListId: string,
  value: number,
): Promise<void> {
  const path = getHighWaterMarkPath(taskListId)
  await writeFile(path, String(value))
}

/**
 * densable 2.1.233 `h5` — Task* surface (vs legacy TodoWrite).
 *
 * Gold:
 *   if (q.CLAUDE_CODE_ENABLE_TASKS === false) return false
 *   return true
 *
 * Default is always Task* (true). Only an explicit falsy ENABLE_TASKS
 * (`0`/`false`/`no`/`off`) forces legacy TodoWrite. Non-interactive sessions
 * still get Task* unless the env forces them off (densable does not gate on
 * interactive).
 */
export function isTodoV2Enabled(): boolean {
  // densable: only explicit false disables Task* surface
  if (isEnvDefinedFalsy(process.env.CLAUDE_CODE_ENABLE_TASKS)) {
    return false
  }
  // residual isTasksEnvEnabled is force-on only; truthy already covered by default true
  return true
}

/**
 * densable 2.1.233 uX — model/env/GB gate for TodoWrite + Task* tools.
 * Does not include h5 (TodoV2 surface); use isTodoV2ToolsEnabled for Task*.
 */
export function isTodoToolsEnabled(): boolean {
  try {
    const { isTodoToolsEnabledForModel } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./todoToolsGate.js') as typeof import('./todoToolsGate.js')
    return isTodoToolsEnabledForModel()
  } catch {
    return true
  }
}

/**
 * densable 2.1.233 Eee — TaskCreate/Get/Update/List isEnabled.
 * h5 (isTodoV2Enabled) && uX (isTodoToolsEnabledForModel).
 */
export function isTodoV2ToolsEnabled(): boolean {
  if (!isTodoV2Enabled()) return false
  return isTodoToolsEnabled()
}

/**
 * densable 2.1.233 TodoWrite isEnabled: !h5() && uX().
 */
export function isTodoWriteToolEnabled(): boolean {
  if (isTodoV2Enabled()) return false
  return isTodoToolsEnabled()
}

/**
 * Resets the task list for a new swarm - clears any existing tasks.
 * Writes a high water mark file to prevent ID reuse after reset.
 * Should be called when a new swarm is created to ensure task numbering starts at 1.
 * Uses file locking to prevent race conditions when multiple Claudes run in parallel.
 */
export async function resetTaskList(taskListId: string): Promise<void> {
  if (isDisklessActive()) {
    const list = getMemoryTaskList(taskListId)
    list.highWaterMark = highestMemoryTaskId(list)
    list.tasks.clear()
    notifyTasksUpdated()
    return
  }
  const dir = getTasksDir(taskListId)
  const lockPath = await ensureTaskListLockFile(taskListId)

  let release: (() => Promise<void>) | undefined
  try {
    // Acquire exclusive lock on the task list
    release = await lockfile.lock(lockPath, LOCK_OPTIONS)

    // Find the current highest ID and save it to the high water mark file
    const currentHighest = await findHighestTaskIdFromFiles(taskListId)
    if (currentHighest > 0) {
      const existingMark = await readHighWaterMark(taskListId)
      if (currentHighest > existingMark) {
        await writeHighWaterMark(taskListId, currentHighest)
      }
    }

    // Delete all task files
    let files: string[]
    try {
      files = await readdir(dir)
    } catch {
      files = []
    }
    for (const file of files) {
      if (file.endsWith('.json') && !file.startsWith('.')) {
        const filePath = join(dir, file)
        try {
          await unlink(filePath)
        } catch {
          // Ignore errors, file may already be deleted
        }
      }
    }
    notifyTasksUpdated()
  } finally {
    if (release) {
      await release()
    }
  }
}

/**
 * Gets the task list ID based on the current context.
 * Priority:
 * 1. CLAUDE_CODE_TASK_LIST_ID - explicit task list ID
 * 2. In-process teammate: leader's team name (so teammates share the leader's task list)
 * 3. CLAUDE_CODE_TEAM_NAME - set when running as a process-based teammate
 * 4. Leader team name - set when the leader initializes a session team
 * 5. Session ID - fallback for standalone sessions
 */
export function getTaskListId(): string {
  if (process.env.CLAUDE_CODE_TASK_LIST_ID) {
    return process.env.CLAUDE_CODE_TASK_LIST_ID
  }
  const state = getHostTaskListState()
  // In-process teammates use the leader's team name (unless sessionListId overrides it)
  // so teammates share the same task list that tmux/iTerm2 teammates also resolve to.
  const teammateCtx = getTeammateContext()
  if (teammateCtx) {
    return state.sessionTaskListId ?? teammateCtx.teamName
  }
  return (
    getTeamName() ||
    state.sessionTaskListId ||
    state.leaderTeamName ||
    getOwnTaskListId(getSessionId())
  )
}

/**
 * Sanitizes a string for safe use in file paths.
 * Removes path traversal characters and other potentially dangerous characters.
 * Only allows alphanumeric characters, hyphens, and underscores.
 */
export function sanitizePathComponent(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]/g, '-')
}

export function getTasksDir(taskListId: string): string {
  return join(
    getClaudeConfigHomeDir(),
    'tasks',
    sanitizePathComponent(taskListId),
  )
}

export function getTaskPath(taskListId: string, taskId: string): string {
  return join(getTasksDir(taskListId), `${sanitizePathComponent(taskId)}.json`)
}

export async function ensureTasksDir(taskListId: string): Promise<void> {
  if (isDisklessActive()) {
    return
  }
  const dir = getTasksDir(taskListId)
  try {
    await mkdir(dir, { recursive: true })
  } catch {
    // Directory already exists or creation failed; callers will surface
    // errors from subsequent operations.
  }
}

/**
 * Finds the highest task ID from existing task files (not including high water mark).
 */
async function findHighestTaskIdFromFiles(taskListId: string): Promise<number> {
  const dir = getTasksDir(taskListId)
  let files: string[]
  try {
    files = await readdir(dir)
  } catch {
    return 0
  }
  let highest = 0
  for (const file of files) {
    if (!file.endsWith('.json')) {
      continue
    }
    const taskId = parseInt(file.replace('.json', ''), 10)
    if (!isNaN(taskId) && taskId > highest) {
      highest = taskId
    }
  }
  return highest
}

/**
 * Finds the highest task ID ever assigned, considering both existing files
 * and the high water mark (for deleted/reset tasks).
 */
async function findHighestTaskId(taskListId: string): Promise<number> {
  const [fromFiles, fromMark] = await Promise.all([
    findHighestTaskIdFromFiles(taskListId),
    readHighWaterMark(taskListId),
  ])
  return Math.max(fromFiles, fromMark)
}

/**
 * Creates a new task with a unique ID.
 * Uses file locking to prevent race conditions when multiple processes
 * create tasks concurrently.
 */
export async function createTask(
  taskListId: string,
  taskData: Omit<Task, 'id'>,
): Promise<string> {
  if (isDisklessActive()) {
    const list = getMemoryTaskList(taskListId)
    const nextNum = highestMemoryTaskId(list) + 1
    const id = String(nextNum)
    list.highWaterMark = Math.max(list.highWaterMark, nextNum)
    list.tasks.set(
      sanitizePathComponent(id),
      cloneTaskRecord({ id, ...taskData }),
    )
    notifyTasksUpdated()
    return id
  }
  const lockPath = await ensureTaskListLockFile(taskListId)

  let release: (() => Promise<void>) | undefined
  try {
    // Acquire exclusive lock on the task list
    release = await lockfile.lock(lockPath, LOCK_OPTIONS)

    // Read highest ID from disk while holding the lock
    const highestId = await findHighestTaskId(taskListId)
    const id = String(highestId + 1)
    const task: Task = { id, ...taskData }
    const path = getTaskPath(taskListId, id)
    await writeFile(path, jsonStringify(task, null, 2))
    notifyTasksUpdated()
    return id
  } finally {
    if (release) {
      await release()
    }
  }
}

export async function getTask(
  taskListId: string,
  taskId: string,
): Promise<Task | null> {
  if (isDisklessActive()) {
    const existing = getMemoryTaskList(taskListId).tasks.get(
      sanitizePathComponent(taskId),
    )
    if (!existing) return null
    const parsed = TaskSchema().safeParse(cloneTaskRecord(existing))
    return parsed.success ? parsed.data : null
  }
  const path = getTaskPath(taskListId, taskId)
  try {
    const content = await readFile(path, 'utf-8')
    const data = jsonParse(content) as { status?: string }

    // TEMPORARY: Migrate old status names for existing sessions (ant-only)
    if (process.env.USER_TYPE === 'ant') {
      if (data.status === 'open') data.status = 'pending'
      else if (data.status === 'resolved') data.status = 'completed'
      // Migrate development task statuses to in_progress
      else if (
        data.status &&
        ['planning', 'implementing', 'reviewing', 'verifying'].includes(
          data.status,
        )
      ) {
        data.status = 'in_progress'
      }
    }
    const parsed = TaskSchema().safeParse(data)
    if (!parsed.success) {
      logForDebugging(
        `[Tasks] Task ${taskId} failed schema validation: ${parsed.error.message}`,
      )
      return null
    }
    return parsed.data
  } catch (e) {
    const code = getErrnoCode(e)
    if (code === 'ENOENT') {
      return null
    }
    logForDebugging(`[Tasks] Failed to read task ${taskId}: ${errorMessage(e)}`)
    logError(e)
    return null
  }
}

export type TaskUpdates =
  | Partial<Omit<Task, 'id'>>
  | ((existing: Task) => Partial<Omit<Task, 'id'>>)

// Internal: no lock. Callers already holding a lock on taskPath must use this
// to avoid deadlock (claimTask, deleteTask cascade, etc.).
async function updateTaskUnsafe(
  taskListId: string,
  taskId: string,
  updates: TaskUpdates,
): Promise<Task | null> {
  const existing = await getTask(taskListId, taskId)
  if (!existing) {
    return null
  }
  const patch = typeof updates === 'function' ? updates(existing) : updates
  const updated: Task = { ...existing, ...patch, id: taskId }
  if (isDisklessActive()) {
    getMemoryTaskList(taskListId).tasks.set(
      sanitizePathComponent(taskId),
      cloneTaskRecord(updated),
    )
    notifyTasksUpdated()
    return cloneTaskRecord(updated)
  }
  const path = getTaskPath(taskListId, taskId)
  await writeFile(path, jsonStringify(updated, null, 2))
  notifyTasksUpdated()
  return updated
}

export async function updateTask(
  taskListId: string,
  taskId: string,
  updates: TaskUpdates,
): Promise<Task | null> {
  if (isDisklessActive()) {
    const release = await lockTask(taskListId, taskId)
    try {
      return await updateTaskUnsafe(taskListId, taskId, updates)
    } finally {
      await release()
    }
  }

  // Check existence before locking to avoid unnecessary lock churn on missing tasks.
  const taskBeforeLock = await getTask(taskListId, taskId)
  if (!taskBeforeLock) {
    return null
  }

  let release: (() => Promise<void>) | undefined
  try {
    release = await lockTask(taskListId, taskId)
    return await updateTaskUnsafe(taskListId, taskId, updates)
  } finally {
    await release?.()
  }
}

export async function deleteTask(
  taskListId: string,
  taskId: string,
): Promise<boolean> {
  if (isDisklessActive()) {
    const releaseDelete = await acquireInProcessTaskLock(
      `${sanitizePathComponent(taskListId)}/.delete`,
    )
    try {
      const list = getMemoryTaskList(taskListId)
      const numericId = parseInt(taskId, 10)
      if (!isNaN(numericId) && numericId > list.highWaterMark) {
        list.highWaterMark = numericId
      }
      if (!list.tasks.delete(sanitizePathComponent(taskId))) {
        return false
      }
      for (const [key, task] of list.tasks.entries()) {
        const newBlocks = task.blocks.filter(id => id !== taskId)
        const newBlockedBy = task.blockedBy.filter(id => id !== taskId)
        if (
          newBlocks.length !== task.blocks.length ||
          newBlockedBy.length !== task.blockedBy.length
        ) {
          list.tasks.set(key, {
            ...task,
            blocks: newBlocks,
            blockedBy: newBlockedBy,
          })
        }
      }
      notifyTasksUpdated()
      return true
    } finally {
      await releaseDelete()
    }
  }
  const path = getTaskPath(taskListId, taskId)
  const lockCtx = { taskListId, taskId, at: performance.now() }
  const releaseDeleteQueue = await acquireInProcessTaskLock(
    `${sanitizePathComponent(taskListId)}/.delete`,
  )
  let release: (() => Promise<void>) | undefined

  try {
    // Official 2.1.334 `WHn` (#57/#251): update high water mark under the task-list
    // lock before deleting so concurrent creates/deletes never reuse task IDs.
    const numericId = parseInt(taskId, 10)
    if (
      !isNaN(numericId) &&
      numericId > (await readHighWaterMark(taskListId))
    ) {
      release = await acquireDeleteLock(lockCtx, 'list', opts =>
        lockTaskList(taskListId, opts),
      )
      if (numericId > (await readHighWaterMark(taskListId))) {
        await writeHighWaterMark(taskListId, numericId)
      }
      await release?.()
      release = undefined
    }

    // Acquire per-task lock before unlinking so concurrent updateTask cannot
    // resurrect the deleted task via read-before-unlink / write-after-unlink.
    release = await acquireDeleteLock(lockCtx, 'task', opts =>
      lockTask(taskListId, taskId, opts),
    )

    try {
      await unlink(path)
    } catch (e) {
      const code = getErrnoCode(e)
      if (code === 'ENOENT') {
        return false
      }
      throw e
    }
  } catch {
    return false
  } finally {
    await release?.()
    await releaseDeleteQueue()
  }

  try {
    // Remove references to this task from other tasks using an atomic updater
    // callback so concurrent deletions of linked tasks never clobber each other
    // or resurrect a task that was deleted in parallel (#251).
    const allTasks = await listTasks(taskListId)
    for (const task of allTasks) {
      if (task.blocks.includes(taskId) || task.blockedBy.includes(taskId)) {
        await updateTask(taskListId, task.id, current => ({
          blocks: current.blocks.filter(id => id !== taskId),
          blockedBy: current.blockedBy.filter(id => id !== taskId),
        }))
      }
    }

    notifyTasksUpdated()
    return true
  } catch {
    return false
  }
}

export async function listTasks(taskListId: string): Promise<Task[]> {
  if (isDisklessActive()) {
    const list = getMemoryTaskList(taskListId)
    const out: Task[] = []
    for (const id of list.tasks.keys()) {
      const task = await getTask(taskListId, id)
      if (task) out.push(task)
    }
    return out
  }
  const dir = getTasksDir(taskListId)
  let files: string[]
  try {
    files = await readdir(dir)
  } catch (e) {
    // Missing dir is empty. Any other IO error must throw so TasksV2 #k
    // can keep the previous snapshot (densable 2.1.289 jMn e===null).
    if (getErrnoCode(e) === 'ENOENT') {
      return []
    }
    throw e
  }
  const taskIds = files
    .filter(f => f.endsWith('.json'))
    .map(f => f.replace('.json', ''))
  const results = await Promise.all(taskIds.map(id => getTask(taskListId, id)))
  return results.filter((t): t is Task => t !== null)
}

export async function blockTask(
  taskListId: string,
  fromTaskId: string,
  toTaskId: string,
): Promise<boolean> {
  const [fromTask, toTask] = await Promise.all([
    getTask(taskListId, fromTaskId),
    getTask(taskListId, toTaskId),
  ])
  if (!fromTask || !toTask) {
    return false
  }

  // Update source task: A blocks B
  if (!fromTask.blocks.includes(toTaskId)) {
    await updateTask(taskListId, fromTaskId, current => ({
      blocks: uniq([...current.blocks, toTaskId]),
    }))
  }

  // Update target task: B is blockedBy A
  if (!toTask.blockedBy.includes(fromTaskId)) {
    await updateTask(taskListId, toTaskId, current => ({
      blockedBy: uniq([...current.blockedBy, fromTaskId]),
    }))
  }

  return true
}

export type ClaimTaskResult = {
  success: boolean
  reason?:
    | 'task_not_found'
    | 'already_claimed'
    | 'already_resolved'
    | 'blocked'
    | 'agent_busy'
  task?: Task
  busyWithTasks?: string[] // task IDs the agent is busy with (when reason is 'agent_busy')
  blockedByTasks?: string[] // task IDs blocking this task (when reason is 'blocked')
}

/**
 * Gets the lock file path for a task list (used for list-level locking)
 */
function getTaskListLockPath(taskListId: string): string {
  return join(getTasksDir(taskListId), '.lock')
}

/**
 * Ensures the lock file exists for a task list
 */
async function ensureTaskListLockFile(taskListId: string): Promise<string> {
  await ensureTasksDir(taskListId)
  const lockPath = getTaskListLockPath(taskListId)
  // proper-lockfile requires the target file to exist. Create it with the
  // 'wx' flag (write-exclusive) so concurrent callers don't both create it,
  // and the first one to create wins silently.
  try {
    await writeFile(lockPath, '', { flag: 'wx' })
  } catch {
    // EEXIST or other — file already exists, which is fine.
  }
  return lockPath
}

export type ClaimTaskOptions = {
  /**
   * If true, checks whether the agent is already busy (owns other open tasks)
   * before allowing the claim. This check is performed atomically with the claim
   * using a task-list-level lock to prevent TOCTOU race conditions.
   */
  checkAgentBusy?: boolean
}

/**
 * Attempts to claim a task for an agent with file locking to prevent race conditions.
 * Returns success if the task was claimed, or a reason if it wasn't.
 *
 * When checkAgentBusy is true, uses a task-list-level lock to atomically check
 * if the agent owns any other open tasks before claiming.
 */
export async function claimTask(
  taskListId: string,
  taskId: string,
  claimantAgentId: string,
  options: ClaimTaskOptions = {},
): Promise<ClaimTaskResult> {
  if (isDisklessActive()) {
    const allTasks = await listTasks(taskListId)
    const task = allTasks.find(t => t.id === taskId)
    if (!task) {
      return { success: false, reason: 'task_not_found' }
    }
    if (task.owner && task.owner !== claimantAgentId) {
      return { success: false, reason: 'already_claimed', task }
    }
    if (task.status === 'completed') {
      return { success: false, reason: 'already_resolved', task }
    }
    const unresolvedTaskIds = new Set(
      allTasks.filter(t => t.status !== 'completed').map(t => t.id),
    )
    const blockedByTasks = task.blockedBy.filter(id =>
      unresolvedTaskIds.has(id),
    )
    if (blockedByTasks.length > 0) {
      return { success: false, reason: 'blocked', task, blockedByTasks }
    }
    if (options.checkAgentBusy) {
      const agentOpenTasks = allTasks.filter(
        t =>
          t.status !== 'completed' &&
          t.owner === claimantAgentId &&
          t.id !== taskId,
      )
      if (agentOpenTasks.length > 0) {
        return {
          success: false,
          reason: 'agent_busy',
          task,
          busyWithTasks: agentOpenTasks.map(t => t.id),
        }
      }
    }
    const updated = await updateTaskUnsafe(taskListId, taskId, {
      owner: claimantAgentId,
    })
    return { success: true, task: updated! }
  }
  const taskPath = getTaskPath(taskListId, taskId)

  // Check existence before locking — proper-lockfile.lock throws if the
  // target file doesn't exist, and we want a clean task_not_found result.
  const taskBeforeLock = await getTask(taskListId, taskId)
  if (!taskBeforeLock) {
    return { success: false, reason: 'task_not_found' }
  }

  // If we need to check agent busy status, use task-list-level lock
  // to prevent TOCTOU race conditions
  if (options.checkAgentBusy) {
    return claimTaskWithBusyCheck(taskListId, taskId, claimantAgentId)
  }

  // Otherwise, use task-level lock (shared anchor with updateTask/deleteTask)
  let release: (() => Promise<void>) | undefined
  try {
    // Acquire exclusive lock on the task file
    release = await lockTask(taskListId, taskId)

    // Read current task state
    const task = await getTask(taskListId, taskId)
    if (!task) {
      return { success: false, reason: 'task_not_found' }
    }

    // Check if already claimed by another agent
    if (task.owner && task.owner !== claimantAgentId) {
      return { success: false, reason: 'already_claimed', task }
    }

    // Check if already resolved
    if (task.status === 'completed') {
      return { success: false, reason: 'already_resolved', task }
    }

    // Check for unresolved blockers (open or in_progress tasks block)
    const allTasks = await listTasks(taskListId)
    const unresolvedTaskIds = new Set(
      allTasks.filter(t => t.status !== 'completed').map(t => t.id),
    )
    const blockedByTasks = task.blockedBy.filter(id =>
      unresolvedTaskIds.has(id),
    )
    if (blockedByTasks.length > 0) {
      return { success: false, reason: 'blocked', task, blockedByTasks }
    }

    // Claim the task (already holding taskPath lock — use unsafe variant)
    const updated = await updateTaskUnsafe(taskListId, taskId, {
      owner: claimantAgentId,
    })
    return { success: true, task: updated! }
  } catch (error) {
    logForDebugging(
      `[Tasks] Failed to claim task ${taskId}: ${errorMessage(error)}`,
    )
    logError(error)
    return { success: false, reason: 'task_not_found' }
  } finally {
    if (release) {
      await release()
    }
  }
}

/**
 * Claims a task with an atomic check for agent busy status.
 * Uses a task-list-level lock to ensure the busy check and claim are atomic.
 */
async function claimTaskWithBusyCheck(
  taskListId: string,
  taskId: string,
  claimantAgentId: string,
): Promise<ClaimTaskResult> {
  const lockPath = await ensureTaskListLockFile(taskListId)

  let release: (() => Promise<void>) | undefined
  try {
    // Acquire exclusive lock on the task list
    release = await lockfile.lock(lockPath, LOCK_OPTIONS)

    // Read all tasks to check agent status and task state atomically
    const allTasks = await listTasks(taskListId)

    // Find the task we want to claim
    const task = allTasks.find(t => t.id === taskId)
    if (!task) {
      return { success: false, reason: 'task_not_found' }
    }

    // Check if already claimed by another agent
    if (task.owner && task.owner !== claimantAgentId) {
      return { success: false, reason: 'already_claimed', task }
    }

    // Check if already resolved
    if (task.status === 'completed') {
      return { success: false, reason: 'already_resolved', task }
    }

    // Check for unresolved blockers (open or in_progress tasks block)
    const unresolvedTaskIds = new Set(
      allTasks.filter(t => t.status !== 'completed').map(t => t.id),
    )
    const blockedByTasks = task.blockedBy.filter(id =>
      unresolvedTaskIds.has(id),
    )
    if (blockedByTasks.length > 0) {
      return { success: false, reason: 'blocked', task, blockedByTasks }
    }

    // Check if agent is busy with other unresolved tasks
    const agentOpenTasks = allTasks.filter(
      t =>
        t.status !== 'completed' &&
        t.owner === claimantAgentId &&
        t.id !== taskId,
    )
    if (agentOpenTasks.length > 0) {
      return {
        success: false,
        reason: 'agent_busy',
        task,
        busyWithTasks: agentOpenTasks.map(t => t.id),
      }
    }

    // Claim the task
    const updated = await updateTask(taskListId, taskId, {
      owner: claimantAgentId,
    })
    return { success: true, task: updated! }
  } catch (error) {
    logForDebugging(
      `[Tasks] Failed to claim task ${taskId} with busy check: ${errorMessage(error)}`,
    )
    logError(error)
    return { success: false, reason: 'task_not_found' }
  } finally {
    if (release) {
      await release()
    }
  }
}

/**
 * Team member info (subset of TeamFile member structure)
 */
export type TeamMember = {
  agentId: string
  name: string
  agentType?: string
}

/**
 * Agent status based on task ownership
 */
export type AgentStatus = {
  agentId: string
  name: string
  agentType?: string
  status: 'idle' | 'busy'
  currentTasks: string[] // task IDs the agent owns
}

/**
 * Sanitizes a name for use in file paths
 */
function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9]/g, '-').toLowerCase()
}

/**
 * Reads team members from the team file
 */
async function readTeamMembers(
  teamName: string,
): Promise<{ leadAgentId: string; members: TeamMember[] } | null> {
  if (isDisklessActive()) {
    return null
  }
  const teamsDir = getTeamsDir()
  const teamFilePath = join(teamsDir, sanitizeName(teamName), 'config.json')
  try {
    const content = await readFile(teamFilePath, 'utf-8')
    const teamFile = jsonParse(content) as {
      leadAgentId: string
      members: TeamMember[]
    }
    return {
      leadAgentId: teamFile.leadAgentId,
      members: teamFile.members.map(m => ({
        agentId: m.agentId,
        name: m.name,
        agentType: m.agentType,
      })),
    }
  } catch (e) {
    const code = getErrnoCode(e)
    if (code === 'ENOENT') {
      return null
    }
    logForDebugging(
      `[Tasks] Failed to read team file for ${teamName}: ${errorMessage(e)}`,
    )
    return null
  }
}

/**
 * Gets the status of all agents in a team based on task ownership.
 * An agent is considered "idle" if they don't own any open tasks.
 * An agent is considered "busy" if they own at least one open task.
 *
 * @param teamName - The name of the team (also used as taskListId)
 * @returns Array of agent statuses, or null if team not found
 */
export async function getAgentStatuses(
  teamName: string,
): Promise<AgentStatus[] | null> {
  const teamData = await readTeamMembers(teamName)
  if (!teamData) {
    return null
  }

  const taskListId = sanitizeName(teamName)
  const allTasks = await listTasks(taskListId)

  // Get unresolved tasks grouped by owner (open or in_progress)
  const unresolvedTasksByOwner = new Map<string, string[]>()
  for (const task of allTasks) {
    if (task.status !== 'completed' && task.owner) {
      const existing = unresolvedTasksByOwner.get(task.owner) || []
      existing.push(task.id)
      unresolvedTasksByOwner.set(task.owner, existing)
    }
  }

  // Build status for each agent (leader is already in members)
  return teamData.members.map(member => {
    // Check both name (new) and agentId (legacy) for backwards compatibility
    const tasksByName = unresolvedTasksByOwner.get(member.name) || []
    const tasksById = unresolvedTasksByOwner.get(member.agentId) || []
    const currentTasks = uniq([...tasksByName, ...tasksById])
    return {
      agentId: member.agentId,
      name: member.name,
      agentType: member.agentType,
      status: currentTasks.length === 0 ? 'idle' : 'busy',
      currentTasks,
    }
  })
}

/**
 * Result of unassigning tasks from a teammate
 */
export type UnassignTasksResult = {
  unassignedTasks: Array<{ id: string; subject: string }>
  notificationMessage: string
}

/**
 * Unassigns all open tasks from a teammate and builds a notification message.
 * Used when a teammate is killed or gracefully shuts down.
 *
 * @param teamName - The team/task list name
 * @param teammateId - The teammate's agent ID
 * @param teammateName - The teammate's display name
 * @param reason - How the teammate exited ('terminated' | 'shutdown')
 * @returns The unassigned tasks and a formatted notification message
 */
export async function unassignTeammateTasks(
  teamName: string,
  teammateId: string,
  teammateName: string,
  reason: 'terminated' | 'shutdown',
): Promise<UnassignTasksResult> {
  const taskListId = getHostTaskListState().sessionTaskListId ?? teamName
  const tasks = await listTasks(taskListId)
  const unresolvedAssignedTasks = tasks.filter(
    t =>
      t.status !== 'completed' &&
      (t.owner === teammateId || t.owner === teammateName),
  )

  // Unassign each task and reset status to open
  for (const task of unresolvedAssignedTasks) {
    await updateTask(taskListId, task.id, {
      owner: undefined,
      status: 'pending',
    })
  }

  if (unresolvedAssignedTasks.length > 0) {
    logForDebugging(
      `[Tasks] Unassigned ${unresolvedAssignedTasks.length} task(s) from ${teammateName}`,
    )
  }

  // Build notification message
  const actionVerb =
    reason === 'terminated' ? 'was terminated' : 'has shut down'
  let notificationMessage = `${teammateName} ${actionVerb}.`
  if (unresolvedAssignedTasks.length > 0) {
    const taskList = unresolvedAssignedTasks
      .map(t => `#${t.id} "${t.subject}"`)
      .join(', ')
    notificationMessage += ` ${unresolvedAssignedTasks.length} task(s) were unassigned: ${taskList}. Use TaskList to check availability and TaskUpdate with owner to reassign them to idle teammates.`
  }

  return {
    unassignedTasks: unresolvedAssignedTasks.map(t => ({
      id: t.id,
      subject: t.subject,
    })),
    notificationMessage,
  }
}

export const DEFAULT_TASKS_MODE_TASK_LIST_ID = 'tasklist'

export type ReconstructedTaskList = {
  tasks: Task[]
  highestId: number
}

/**
 * Official 2.1.328 `cZi` (#639) — reconstruct the active task list from a
 * resumed session's transcript messages (`TaskCreate` / `TaskUpdate` tool calls
 * and results) so a self-hosted runner session resuming in a fresh Claude
 * config directory does not lose its task list.
 */
export function reconstructTasksFromTranscriptMessages(
  messages: readonly unknown[],
): ReconstructedTaskList {
  const tasksById = new Map<string, Task>()
  const pendingCreates = new Map<
    string,
    {
      subject: string
      description: string
      activeForm?: string
      metadata?: Record<string, unknown>
    }
  >()
  const pendingUpdates = new Map<string, Record<string, unknown>>()
  let highestId = 0

  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue
    const rec = msg as {
      type?: unknown
      message?: { content?: unknown }
      toolUseResult?: unknown
    }
    const content = rec.message?.content
    if (!Array.isArray(content)) continue

    if (rec.type === 'assistant') {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const b = block as {
          type?: unknown
          id?: unknown
          name?: unknown
          input?: unknown
        }
        if (b.type !== 'tool_use' || typeof b.id !== 'string') continue
        const input =
          b.input && typeof b.input === 'object'
            ? (b.input as Record<string, unknown>)
            : undefined
        if (!input) continue

        if (b.name === 'TaskCreate' && typeof input.subject === 'string') {
          pendingCreates.set(b.id, {
            subject: input.subject,
            description:
              typeof input.description === 'string' ? input.description : '',
            ...(typeof input.activeForm === 'string'
              ? { activeForm: input.activeForm }
              : {}),
            ...(input.metadata && typeof input.metadata === 'object'
              ? { metadata: input.metadata as Record<string, unknown> }
              : {}),
          })
        } else if (
          b.name === 'TaskUpdate' &&
          typeof input.taskId === 'string'
        ) {
          pendingUpdates.set(b.id, input)
        }
      }
    } else if (rec.type === 'user') {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        const b = block as {
          type?: unknown
          tool_use_id?: unknown
          is_error?: unknown
          content?: unknown
        }
        if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') {
          continue
        }
        if (b.is_error === true) {
          pendingCreates.delete(b.tool_use_id)
          pendingUpdates.delete(b.tool_use_id)
          continue
        }
        const pendingUpdate = pendingUpdates.get(b.tool_use_id)
        if (pendingUpdate) {
          pendingUpdates.delete(b.tool_use_id)
          const taskId = pendingUpdate.taskId as string
          const numId = Number.parseInt(taskId, 10)
          if (Number.isFinite(numId) && numId > highestId) highestId = numId
          if (pendingUpdate.status === 'deleted') {
            tasksById.delete(taskId)
            continue
          }
          const existing = tasksById.get(taskId)
          if (existing) {
            if (typeof pendingUpdate.subject === 'string') {
              existing.subject = pendingUpdate.subject
            }
            if (typeof pendingUpdate.description === 'string') {
              existing.description = pendingUpdate.description
            }
            if (typeof pendingUpdate.activeForm === 'string') {
              existing.activeForm = pendingUpdate.activeForm
            }
            if (
              pendingUpdate.status === 'pending' ||
              pendingUpdate.status === 'in_progress' ||
              pendingUpdate.status === 'completed'
            ) {
              existing.status = pendingUpdate.status
            }
            if (typeof pendingUpdate.owner === 'string') {
              existing.owner = pendingUpdate.owner
            }
            if (Array.isArray(pendingUpdate.addBlocks)) {
              for (const id of pendingUpdate.addBlocks) {
                if (typeof id === 'string' && !existing.blocks.includes(id)) {
                  existing.blocks.push(id)
                }
              }
            }
            if (Array.isArray(pendingUpdate.addBlockedBy)) {
              for (const id of pendingUpdate.addBlockedBy) {
                if (
                  typeof id === 'string' &&
                  !existing.blockedBy.includes(id)
                ) {
                  existing.blockedBy.push(id)
                }
              }
            }
            if (
              pendingUpdate.metadata &&
              typeof pendingUpdate.metadata === 'object'
            ) {
              existing.metadata = {
                ...(existing.metadata ?? {}),
                ...(pendingUpdate.metadata as Record<string, unknown>),
              }
            }
          }
          continue
        }
        const pending = pendingCreates.get(b.tool_use_id)
        if (!pending) continue
        pendingCreates.delete(b.tool_use_id)

        // Extract assigned task id from toolUseResult.task.id or text `"Task #<id>"`
        let id: string | undefined
        const resultObj =
          rec.toolUseResult && typeof rec.toolUseResult === 'object'
            ? (rec.toolUseResult as { task?: { id?: unknown }; id?: unknown })
            : undefined
        if (typeof resultObj?.task?.id === 'string') {
          id = resultObj.task.id
        } else if (typeof resultObj?.id === 'string') {
          id = resultObj.id
        } else if (typeof b.content === 'string') {
          const match = /Task #(\d+)/.exec(b.content)
          if (match?.[1]) id = match[1]
        } else if (Array.isArray(b.content)) {
          for (const part of b.content) {
            if (
              part &&
              typeof part === 'object' &&
              typeof (part as { text?: unknown }).text === 'string'
            ) {
              const match = /Task #(\d+)/.exec((part as { text: string }).text)
              if (match?.[1]) {
                id = match[1]
                break
              }
            }
          }
        }
        if (!id) {
          id = String(highestId + 1)
        }
        const numId = Number.parseInt(id, 10)
        if (Number.isFinite(numId) && numId > highestId) highestId = numId
        tasksById.set(id, {
          id,
          subject: pending.subject,
          description: pending.description,
          ...(pending.activeForm ? { activeForm: pending.activeForm } : {}),
          status: 'pending',
          blocks: [],
          blockedBy: [],
          ...(pending.metadata ? { metadata: pending.metadata } : {}),
        })
      }
    }
  }

  return {
    tasks: [...tasksById.values()],
    highestId,
  }
}

/**
 * Official 2.1.328 `EE` (`task_list_restore_on_runner`, #639) — when a
 * self-hosted runner session resumes in a new Claude config directory, restore
 * its task list from the resumed transcript if the new config directory has no
 * task files yet, and bump the high-water mark so new tasks do not collide.
 */
export async function restoreTaskListOnSelfHostedRunnerResume(options: {
  sessionId: string
  messages: readonly unknown[]
  isSelfHostedRunner?: boolean
}): Promise<{ restored: boolean; writtenCount: number; highestId: number }> {
  const isSelfHosted =
    options.isSelfHostedRunner ??
    process.env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE === 'self_hosted'
  if (!isSelfHosted) {
    return { restored: false, writtenCount: 0, highestId: 0 }
  }
  setOwnTaskListId(options.sessionId)
  const listId = getTaskListId()
  if (listId !== options.sessionId) {
    return { restored: false, writtenCount: 0, highestId: 0 }
  }

  const { tasks, highestId } = reconstructTasksFromTranscriptMessages(
    options.messages,
  )
  if (tasks.length === 0 && highestId === 0) {
    return { restored: false, writtenCount: 0, highestId: 0 }
  }

  if (isDisklessActive()) {
    const list = getMemoryTaskList(listId)
    if (list.tasks.size > 0) {
      if (highestId > list.highWaterMark) {
        list.highWaterMark = highestId
      }
      return { restored: false, writtenCount: 0, highestId }
    }
    let writtenCount = 0
    for (const task of tasks) {
      const key = sanitizePathComponent(task.id)
      if (!list.tasks.has(key)) {
        list.tasks.set(key, cloneTaskRecord(task))
        writtenCount++
      }
    }
    if (highestId > list.highWaterMark) {
      list.highWaterMark = highestId
    }
    if (writtenCount > 0) {
      notifyTasksUpdated()
    }
    return { restored: writtenCount > 0, writtenCount, highestId }
  }

  const bumpHighWaterMark = async (target: number): Promise<void> => {
    if (target <= 0) return
    const current = await readHighWaterMark(listId)
    if (target > current) {
      await writeHighWaterMark(listId, target)
    }
  }

  const existing = await listTasks(listId)
  if (existing.length > 0) {
    // Already populated — leave existing tasks alone, bump high-water mark
    await bumpHighWaterMark(highestId)
    return { restored: false, writtenCount: 0, highestId }
  }

  await ensureTasksDir(listId)
  const dir = getTasksDir(listId)
  let writtenCount = 0
  for (const task of tasks) {
    const filePath = join(dir, `${sanitizePathComponent(task.id)}.json`)
    try {
      await writeFile(filePath, jsonStringify(task, null, 2), {
        encoding: 'utf-8',
        flag: 'wx',
      })
      writtenCount++
    } catch {
      // Leave existing file alone if another writer raced us
    }
  }
  await bumpHighWaterMark(highestId)
  if (writtenCount > 0) {
    notifyTasksUpdated()
    logForDebugging(
      `[Tasks] boot restore: restored ${writtenCount} of ${tasks.length} task(s) from transcript into ${listId}`,
    )
  }
  return { restored: writtenCount > 0, writtenCount, highestId }
}

/**
 * Function hooks submodule: 2.1.333–2.1.334 runtime state & helpers.
 *
 * Keeps engine read-only state (`plugin: "engine"`), transcript-persisted
 * `$.state` entries (`lasts: "transcript"`), `session.state`, `promptCache`
 * telemetry, `$.session.waitUntil`, named `$.session.append` rows,
 * `prompt.attachment` resume cache (with plugin-update invalidation), and
 * `ui.key` / `ui.offer` / CAS helpers modular and cycle-free.
 */
import { randomUUID } from 'crypto'
import { RootSessionSlot, getBootstrapSession } from '../../sessionHost.js'
import { notifyDrawingReadersOfKeys } from './faultRender.js'
import { stateKey } from './state.js'

// ---------------------------------------------------------------------------
// #191 & #192: Read-only `$.state` under `plugin: "engine"`
// ---------------------------------------------------------------------------

export type EngineStateKey = 'mode' | 'rules' | 'servers' | 'plugins' | 'focus'

export type EnginePermissionRulesState = {
  rules: Array<{
    behavior: 'allow' | 'deny' | 'ask'
    rule: string
    source: string
  }>
  directories: Array<{
    path: string
    source: string
  }>
}

export type EngineMcpServerState = {
  name: string
  scope: string
  state: 'connected' | 'pending' | 'failed' | 'needs-auth' | 'disabled'
}

export type EngineLoadedPluginState = {
  name: string
  scope: string
  state: 'enabled' | 'disabled' | 'failed'
}

export type EngineTerminalFocusState = 'focused' | 'blurred' | 'unknown'

export type EngineStateValues = {
  mode: string
  rules: EnginePermissionRulesState | undefined
  servers: EngineMcpServerState[] | undefined
  plugins: EngineLoadedPluginState[] | undefined
  focus: EngineTerminalFocusState
}

export const ENGINE_READONLY_STATE_KEYS: ReadonlySet<string> = new Set([
  'mode',
  'rules',
  'servers',
  'plugins',
  'focus',
])

export function isEngineReadonlyStateKey(key: string): key is EngineStateKey {
  return ENGINE_READONLY_STATE_KEYS.has(key)
}

type EngineStateSlot<K extends EngineStateKey = EngineStateKey> = {
  value: EngineStateValues[K]
  version: number
}

// ---------------------------------------------------------------------------
// #165: Transcript-persisted plugin state (`lasts: "transcript"`)
// ---------------------------------------------------------------------------

export type TranscriptPersistedStateEntry = {
  plugin: string
  key: string
  id?: string
  value: unknown
  version: number
  turnIndex: number
}

// ---------------------------------------------------------------------------
// #177: `session.state` & `$.session.info().state`
// ---------------------------------------------------------------------------

export type SessionStatus = 'busy' | 'waiting' | 'idle'

export type SessionWaitingFor =
  | 'permission prompt'
  | 'input needed'
  | 'dialog open'
  | 'goal proposal'
  | 'sandbox request'
  | 'worker request'

export type SessionStateSnapshot = {
  status: SessionStatus
  waitingFor?: SessionWaitingFor
}

// ---------------------------------------------------------------------------
// #186: `promptCache` on `$.session.usage()` and `session.measure`
// ---------------------------------------------------------------------------

export type SessionPromptCacheSnapshot = {
  isWarm: boolean
  expiresAt?: number
  ttl?: '5m' | '1h'
  lastMissReason?: string
  lastMissCauses?: string[]
  recacheTokens?: number
}

// ---------------------------------------------------------------------------
// #166, #167, #172, #173: Named rows appended via `$.session.append`
// ---------------------------------------------------------------------------

export type AppendedSessionRow = {
  uuid: string
  handle: string
  role: 'user' | 'assistant'
  text: string
  name?: string
  data?: unknown
  plugin?: string
  timestamp: string
}

// ---------------------------------------------------------------------------
// #337 & #444: `prompt.attachment` resume cache + plugin-update invalidation
// ---------------------------------------------------------------------------

export type PromptAttachmentHookDecision = {
  action: 'keep' | 'rewrite' | 'omit'
  value?: unknown
  hookSignature: string
}

// ---------------------------------------------------------------------------
// #179: `ui.key` allowed action rewrites
// ---------------------------------------------------------------------------

export const UI_KEY_PROMPT_ACTIONS: ReadonlySet<string> = new Set([
  'chat:newline',
  'chat:undo',
  'history:search',
  'autocomplete:next',
  'autocomplete:previous',
  'autocomplete:dismiss',
  'scroll:lineUp',
  'scroll:lineDown',
  'scroll:pageUp',
  'scroll:pageDown',
  'scroll:top',
  'scroll:bottom',
])

export const UI_KEY_OTHER_ACTIONS: ReadonlySet<string> = new Set([
  'abovePrompt:next',
  'abovePrompt:previous',
  'abovePrompt:highlightNext',
  'abovePrompt:highlightPrevious',
  'pane:scrollUp',
  'pane:scrollDown',
  'pane:pageUp',
  'pane:pageDown',
  'pane:top',
  'pane:bottom',
  'pane:grow',
  'pane:shrink',
])

export function isValidUiKeyAction(component: string, action: string): boolean {
  return component === 'Prompt'
    ? UI_KEY_PROMPT_ACTIONS.has(action)
    : UI_KEY_OTHER_ACTIONS.has(action)
}

// ---------------------------------------------------------------------------
// #323: `ui.offer`
// ---------------------------------------------------------------------------

export const UI_OFFER_CLOSED_ISSUE_ID = 'closed-issue-notice'

// ---------------------------------------------------------------------------
// #189: `$.session.waitUntil`
// ---------------------------------------------------------------------------

export const SESSION_WAIT_UNTIL_CAP_MS = 30_000

// ---------------------------------------------------------------------------
// #180 & #182: Version helpers
// ---------------------------------------------------------------------------

export type StoreVersionEntry = {
  value: unknown
  version: number
}

export function computeFsVersion(stat: {
  mtimeMs: number
  size: number
  ino?: number
}): number {
  const mtime = Math.trunc(stat.mtimeMs)
  const size = Math.trunc(stat.size)
  const ino = Math.trunc(stat.ino ?? 0)
  // Positive 53-bit-safe integer hash that changes on mtime/size/inode edits.
  const combined =
    ((mtime * 31 + size) * 17 + (ino & 0xffff)) % Number.MAX_SAFE_INTEGER
  return Math.max(1, Math.abs(combined))
}

// ---------------------------------------------------------------------------
// Per-process runtime store (resettable for tests)
// ---------------------------------------------------------------------------

type Wave334Runtime = {
  engineState: {
    mode: EngineStateSlot<'mode'>
    rules: EngineStateSlot<'rules'>
    servers: EngineStateSlot<'servers'>
    plugins: EngineStateSlot<'plugins'>
    focus: EngineStateSlot<'focus'>
  }
  transcriptState: Map<string, TranscriptPersistedStateEntry>
  transcriptHistory: Array<{
    turnIndex: number
    snapshot: Map<string, TranscriptPersistedStateEntry>
  }>
  currentTurnIndex: number
  sessionState: SessionStateSnapshot
  promptCache: SessionPromptCacheSnapshot | undefined
  sessionStartedAt: number
  waitUntilEntries: Array<{
    plugin: string
    promise: Promise<unknown>
  }>
  appendedRows: AppendedSessionRow[]
  promptAttachmentCache: Map<string, PromptAttachmentHookDecision>
  promptAttachmentGeneration: number
  isSessionResumedForPromptAttachments: boolean
  storeVersions: Map<string, number>
  fsVersionBump: Map<string, number>
  paneWaiters: Map<
    string,
    Set<
      (result: {
        isPlaced: boolean
        origin?: { plugin?: string; kind?: string }
        value?: unknown
      }) => void
    >
  >
  sessionLoadHandler:
    | ((args: {
        id?: string
        messages?: readonly unknown[]
      }) => Promise<{ id: string; skip?: undefined } | { skip: string }>)
    | null
  sessionAppendRowHandler: ((row: AppendedSessionRow) => void) | null
  savedSessionsReader:
    | ((id: string) => Promise<AppendedSessionRow[] | undefined>)
    | null
  awakeHolds: Set<string>
  awakeDriver: { start: () => void; stop: () => void } | null
  dialogClientsBySite: Map<string, unknown>
}

function createInitialWave334Runtime(): Wave334Runtime {
  return {
    engineState: {
      mode: { value: 'default', version: 1 },
      rules: { value: undefined, version: 1 },
      servers: { value: undefined, version: 1 },
      plugins: { value: undefined, version: 1 },
      focus: { value: 'unknown', version: 1 },
    },
    transcriptState: new Map(),
    transcriptHistory: [],
    currentTurnIndex: 0,
    sessionState: { status: 'idle' },
    promptCache: undefined,
    sessionStartedAt: Date.now(),
    waitUntilEntries: [],
    appendedRows: [],
    promptAttachmentCache: new Map(),
    promptAttachmentGeneration: 0,
    isSessionResumedForPromptAttachments: false,
    storeVersions: new Map(),
    fsVersionBump: new Map(),
    paneWaiters: new Map(),
    sessionLoadHandler: null,
    sessionAppendRowHandler: null,
    savedSessionsReader: null,
    awakeHolds: new Set(),
    awakeDriver: null,
    dialogClientsBySite: new Map(),
  }
}

const wave334Slot = new RootSessionSlot<Wave334Runtime>(
  createInitialWave334Runtime,
)

function w334State(): Wave334Runtime {
  return wave334Slot.of(getBootstrapSession())
}

export function resetWave334RuntimeForTests(): void {
  resolveAllPaneCloseWaiters()
  clearAllSessionAwakeHolds()
  Object.assign(w334State(), createInitialWave334Runtime())
}

// --- Engine Read-only State (#191, #192) ---

export function getEngineReadonlyState<K extends EngineStateKey>(
  key: K,
): { value: EngineStateValues[K]; version: number } {
  const slot = w334State().engineState[key]
  return {
    value: slot.value as EngineStateValues[K],
    version: slot.version,
  }
}

export function setEngineReadonlyState<K extends EngineStateKey>(
  key: K,
  value: EngineStateValues[K],
): number {
  const runtime = w334State()
  const slot = runtime.engineState[key]
  const nextVersion = slot.version + 1
  ;(runtime.engineState[key] as EngineStateSlot<K>) = {
    value,
    version: nextVersion,
  }
  notifyDrawingReadersOfKeys([stateKey({ plugin: 'engine', key })])
  return nextVersion
}

export function syncEngineReadonlyState(
  partial: Partial<EngineStateValues>,
): void {
  if (Object.hasOwn(partial, 'mode') && partial.mode !== undefined) {
    setEngineReadonlyState('mode', partial.mode)
  }
  if (Object.hasOwn(partial, 'rules')) {
    setEngineReadonlyState('rules', partial.rules)
  }
  if (Object.hasOwn(partial, 'servers')) {
    setEngineReadonlyState('servers', partial.servers)
  }
  if (Object.hasOwn(partial, 'plugins')) {
    setEngineReadonlyState('plugins', partial.plugins)
  }
  if (Object.hasOwn(partial, 'focus') && partial.focus !== undefined) {
    setEngineReadonlyState('focus', partial.focus)
  }
}

// --- Transcript-Persisted Plugin State (#165) ---

function upsertCurrentTurnTranscriptCheckpoint(): void {
  const runtime = w334State()
  const turnIndex = runtime.currentTurnIndex
  const snapshot = new Map(runtime.transcriptState)
  const existingIndex = runtime.transcriptHistory.findIndex(
    item => item.turnIndex === turnIndex,
  )
  if (existingIndex >= 0) {
    runtime.transcriptHistory[existingIndex] = { turnIndex, snapshot }
  } else {
    runtime.transcriptHistory.push({ turnIndex, snapshot })
  }
}

export function setTranscriptStateTurnIndex(turnIndex: number): void {
  w334State().currentTurnIndex = turnIndex
  upsertCurrentTurnTranscriptCheckpoint()
}

export function recordTranscriptPersistedState(
  entry: Omit<TranscriptPersistedStateEntry, 'turnIndex'>,
): void {
  const runtime = w334State()
  const fullKey = stateKey({
    plugin: entry.plugin,
    key: entry.key,
    id: entry.id,
  })
  runtime.transcriptState.set(fullKey, {
    ...entry,
    turnIndex: runtime.currentTurnIndex,
  })
  upsertCurrentTurnTranscriptCheckpoint()
}

export function snapshotTranscriptPersistedState(): TranscriptPersistedStateEntry[] {
  return [...w334State().transcriptState.values()].map(entry => ({ ...entry }))
}

export function restoreTranscriptPersistedState(
  entries: readonly TranscriptPersistedStateEntry[],
  pluginStateMap: Map<string, { value: unknown; version: number }>,
): void {
  const runtime = w334State()
  const touchedKeys: string[] = []
  for (const entry of entries) {
    const fullKey = stateKey({
      plugin: entry.plugin,
      key: entry.key,
      id: entry.id,
    })
    runtime.transcriptState.set(fullKey, { ...entry })
    const existing = pluginStateMap.get(fullKey)
    const nextVersion = Math.max((existing?.version ?? 0) + 1, entry.version)
    pluginStateMap.set(fullKey, { value: entry.value, version: nextVersion })
    touchedKeys.push(fullKey)
  }
  if (touchedKeys.length > 0) {
    notifyDrawingReadersOfKeys(touchedKeys)
  }
}

export function rewindTranscriptPersistedState(
  toTurnIndex: number,
  pluginStateMap: Map<string, { value: unknown; version: number }>,
): void {
  const runtime = w334State()
  const checkpoint = [...runtime.transcriptHistory]
    .reverse()
    .find(item => item.turnIndex <= toTurnIndex)
  const restored = checkpoint ? new Map(checkpoint.snapshot) : new Map()
  const touched: string[] = []
  for (const key of runtime.transcriptState.keys()) {
    if (!restored.has(key)) {
      pluginStateMap.delete(key)
      touched.push(key)
    }
  }
  runtime.transcriptState = restored
  runtime.currentTurnIndex = toTurnIndex
  runtime.transcriptHistory = runtime.transcriptHistory.filter(
    item => item.turnIndex <= toTurnIndex,
  )
  for (const [key, entry] of restored.entries()) {
    const prev = pluginStateMap.get(key)
    pluginStateMap.set(key, {
      value: entry.value,
      version: (prev?.version ?? 0) + 1,
    })
    touched.push(key)
  }
  if (touched.length > 0) {
    notifyDrawingReadersOfKeys(touched)
  }
}

// --- Session State (#177) ---

export function getSessionStateSnapshot(): SessionStateSnapshot {
  return { ...w334State().sessionState }
}

export function setSessionStateSnapshot(next: SessionStateSnapshot): {
  changed: boolean
  prev: SessionStateSnapshot
  next: SessionStateSnapshot
} {
  const runtime = w334State()
  const prev = runtime.sessionState
  const normalized: SessionStateSnapshot =
    next.status === 'waiting' && next.waitingFor !== undefined
      ? { status: 'waiting', waitingFor: next.waitingFor }
      : { status: next.status }
  const changed =
    prev.status !== normalized.status ||
    prev.waitingFor !== normalized.waitingFor
  runtime.sessionState = normalized
  return { changed, prev, next: normalized }
}

// --- Prompt Cache (#186) ---

export function getSessionPromptCacheSnapshot(
  now = Date.now(),
): SessionPromptCacheSnapshot | undefined {
  const snap = w334State().promptCache
  if (!snap) return undefined
  const isWarm =
    snap.isWarm && (snap.expiresAt === undefined || snap.expiresAt > now)
  return {
    isWarm,
    ...(snap.expiresAt !== undefined ? { expiresAt: snap.expiresAt } : {}),
    ...(snap.lastMissReason !== undefined
      ? { lastMissReason: snap.lastMissReason }
      : {}),
  }
}

export function recordSessionPromptCacheSnapshot(
  next: SessionPromptCacheSnapshot,
): { changed: boolean; snapshot: SessionPromptCacheSnapshot } {
  const runtime = w334State()
  const prev = runtime.promptCache
  const changed =
    prev === undefined ||
    prev.isWarm !== next.isWarm ||
    prev.expiresAt !== next.expiresAt ||
    prev.lastMissReason !== next.lastMissReason
  runtime.promptCache = { ...next }
  return { changed, snapshot: { ...next } }
}

export function getWave334SessionStartedAt(): number {
  return w334State().sessionStartedAt
}

// --- `$.session.waitUntil` (#189) ---

export function registerSessionWaitUntil(
  plugin: string,
  promise: Promise<unknown>,
): void {
  const runtime = w334State()
  const entry = { plugin, promise }
  runtime.waitUntilEntries.push(entry)
  void promise.finally(() => {
    const idx = runtime.waitUntilEntries.indexOf(entry)
    if (idx >= 0) runtime.waitUntilEntries.splice(idx, 1)
  })
}

export function clearSessionWaitUntilForPlugin(plugin: string): void {
  const runtime = w334State()
  runtime.waitUntilEntries = runtime.waitUntilEntries.filter(
    entry => entry.plugin !== plugin,
  )
}

export function getPendingSessionWaitUntilCount(): number {
  return w334State().waitUntilEntries.length
}

export async function drainSessionWaitUntil(options?: {
  capMs?: number
  signal?: AbortSignal
}): Promise<{ settled: number; timedOut: boolean }> {
  const entries = [...w334State().waitUntilEntries]
  if (entries.length === 0) return { settled: 0, timedOut: false }
  const capMs = Math.min(
    Math.max(1, options?.capMs ?? SESSION_WAIT_UNTIL_CAP_MS),
    SESSION_WAIT_UNTIL_CAP_MS,
  )
  let timer: ReturnType<typeof setTimeout> | undefined
  let settledCount = 0
  const allWork = Promise.all(
    entries.map(e =>
      e.promise.then(
        () => {
          settledCount++
        },
        () => {
          settledCount++
        },
      ),
    ),
  )
  let timedOut = false
  const timeoutPromise = new Promise<void>(resolve => {
    timer = setTimeout(() => {
      timedOut = true
      resolve()
    }, capMs)
    if (options?.signal) {
      if (options.signal.aborted) {
        clearTimeout(timer)
        timedOut = true
        resolve()
      } else {
        options.signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            timedOut = true
            resolve()
          },
          { once: true },
        )
      }
    }
  })
  try {
    await Promise.race([allWork, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
  return { settled: settledCount, timedOut }
}

// --- Named Appended Rows (#166, #167, #172, #173) ---

export function appendNamedSessionRow(input: {
  role?: 'user' | 'assistant'
  content?: string
  name?: string
  data?: unknown
  plugin?: string
}): AppendedSessionRow {
  const uuid = randomUUID()
  const row: AppendedSessionRow = {
    uuid,
    handle: `row:${uuid}`,
    role: input.role ?? 'assistant',
    text: typeof input.content === 'string' ? input.content : '',
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.data !== undefined ? { data: input.data } : {}),
    ...(input.plugin !== undefined ? { plugin: input.plugin } : {}),
    timestamp: new Date().toISOString(),
  }
  w334State().appendedRows.push(row)
  return row
}

export function getAppendedSessionRows(filter?: {
  name?: string
}): AppendedSessionRow[] {
  const rows = w334State().appendedRows
  if (filter?.name !== undefined) {
    return rows.filter(row => row.name === filter.name)
  }
  return [...rows]
}

export function setSessionAppendRowHandler(
  handler: ((row: AppendedSessionRow) => void) | null,
): void {
  w334State().sessionAppendRowHandler = handler
}

export function getSessionAppendRowHandler():
  | ((row: AppendedSessionRow) => void)
  | null {
  return w334State().sessionAppendRowHandler
}

export function setSavedSessionsReader(
  reader: ((id: string) => Promise<AppendedSessionRow[] | undefined>) | null,
): void {
  w334State().savedSessionsReader = reader
}

export function getSavedSessionsReader():
  | ((id: string) => Promise<AppendedSessionRow[] | undefined>)
  | null {
  return w334State().savedSessionsReader
}

// --- `$.session.load` host binding (#175, #176) ---

export function setSessionLoadHandler(
  handler:
    | ((args: {
        id?: string
        messages?: readonly unknown[]
      }) => Promise<{ id: string; skip?: undefined } | { skip: string }>)
    | null,
): void {
  w334State().sessionLoadHandler = handler
}

export function getSessionLoadHandler():
  | ((args: {
      id?: string
      messages?: readonly unknown[]
    }) => Promise<{ id: string; skip?: undefined } | { skip: string }>)
  | null {
  return w334State().sessionLoadHandler
}

// --- `prompt.attachment` Resume Cache & Plugin-Update Invalidation (#337, #444) ---

export function getCachedPromptAttachmentDecision(
  attachmentKey: string,
  currentHookSignature: string,
): PromptAttachmentHookDecision | undefined {
  const runtime = w334State()
  const fullKey = `${runtime.promptAttachmentGeneration}\0${attachmentKey}`
  const cached = runtime.promptAttachmentCache.get(fullKey)
  if (!cached) return undefined
  if (cached.hookSignature !== currentHookSignature) {
    runtime.promptAttachmentCache.delete(fullKey)
    return undefined
  }
  return cached
}

export function setCachedPromptAttachmentDecision(
  attachmentKey: string,
  decision: PromptAttachmentHookDecision,
): void {
  const runtime = w334State()
  const fullKey = `${runtime.promptAttachmentGeneration}\0${attachmentKey}`
  runtime.promptAttachmentCache.set(fullKey, decision)
}

export function invalidatePromptAttachmentCache(): void {
  const runtime = w334State()
  runtime.promptAttachmentGeneration += 1
  runtime.promptAttachmentCache.clear()
}

export function setSessionResumedForPromptAttachments(resumed: boolean): void {
  w334State().isSessionResumedForPromptAttachments = resumed
}

export function isSessionResumedForPromptAttachments(): boolean {
  return w334State().isSessionResumedForPromptAttachments
}

// --- Store & FS CAS Version Helpers (#180, #182) ---

export function getStoreKeyVersion(compositeKey: string): number {
  return w334State().storeVersions.get(compositeKey) ?? 0
}

export function bumpStoreKeyVersion(
  compositeKey: string,
  deleted = false,
): number {
  const runtime = w334State()
  if (deleted) {
    runtime.storeVersions.set(compositeKey, 0)
    return 0
  }
  const next = (runtime.storeVersions.get(compositeKey) ?? 0) + 1
  runtime.storeVersions.set(compositeKey, next)
  return next
}

export function getFsPathVersion(
  resolvedPath: string,
  stat: { mtimeMs: number; size: number; ino?: number } | null,
): number {
  if (stat === null) return 0
  const base = computeFsVersion(stat)
  const bump = w334State().fsVersionBump.get(resolvedPath) ?? 0
  return base + bump
}

export function noteFsPathMutated(
  resolvedPath: string,
  previousVersion: number,
  nextStat: { mtimeMs: number; size: number; ino?: number } | null,
): number {
  const runtime = w334State()
  if (nextStat === null) {
    runtime.fsVersionBump.delete(resolvedPath)
    return 0
  }
  let candidate = getFsPathVersion(resolvedPath, nextStat)
  if (candidate <= previousVersion) {
    const bump =
      (runtime.fsVersionBump.get(resolvedPath) ?? 0) +
      (previousVersion - candidate + 1)
    runtime.fsVersionBump.set(resolvedPath, bump)
    candidate = getFsPathVersion(resolvedPath, nextStat)
  }
  return candidate
}

// --- Pane `wait` Resolution (#194) ---

export function registerPaneCloseWaiter(
  paneId: string,
  resolve: (result: {
    isPlaced: boolean
    origin?: { plugin?: string; kind?: string }
    value?: unknown
  }) => void,
): () => void {
  const waiters = w334State().paneWaiters
  let set = waiters.get(paneId)
  if (!set) {
    set = new Set()
    waiters.set(paneId, set)
  }
  set.add(resolve)
  return () => {
    set?.delete(resolve)
    if (set && set.size === 0) {
      waiters.delete(paneId)
    }
  }
}

export function resolvePaneCloseWaiters(
  paneId: string,
  payload: { origin?: { plugin?: string; kind?: string }; value?: unknown },
): void {
  const waiters = w334State().paneWaiters
  const set = waiters.get(paneId)
  if (!set) return
  waiters.delete(paneId)
  for (const fn of set) {
    fn({
      isPlaced: true,
      ...(payload.origin !== undefined ? { origin: payload.origin } : {}),
      ...(payload.value !== undefined ? { value: payload.value } : {}),
    })
  }
}

export function resolveAllPaneCloseWaiters(
  payload: {
    origin?: { plugin?: string; kind?: string }
    value?: unknown
  } = {},
): void {
  const waiters = w334State().paneWaiters
  if (waiters.size === 0) return
  const allSets = [...waiters.values()]
  waiters.clear()
  for (const set of allSets) {
    for (const fn of set) {
      fn({
        isPlaced: true,
        ...(payload.origin !== undefined ? { origin: payload.origin } : {}),
        ...(payload.value !== undefined ? { value: payload.value } : {}),
      })
    }
  }
}

// --- `$.session.awake` (cc-plugin-keep-awake) ---

function invokeAwakeDriver(action: 'start' | 'stop'): void {
  const custom = w334State().awakeDriver
  if (custom !== null) {
    if (action === 'start') custom.start()
    else custom.stop()
    return
  }
  void import('../../../services/preventSleep.js')
    .then(mod => {
      if (action === 'start') mod.startPreventSleep()
      else mod.stopPreventSleep()
    })
    .catch(() => {})
}

export function setSessionAwakeDriver(
  driver: { start: () => void; stop: () => void } | null,
): void {
  w334State().awakeDriver = driver
}

/**
 * Official 2.1.334 (`Q6` in chunk-gd6s5pqh.js): per-plugin keep-awake hold set.
 * Transitions call the host prevent-sleep driver (`startPreventSleep` /
 * `stopPreventSleep`) once per plugin hold added/removed.
 */
export function setSessionAwakeHold(plugin: string, isHeld: boolean): void {
  const holds = w334State().awakeHolds
  if (!isHeld) {
    if (holds.delete(plugin)) {
      invokeAwakeDriver('stop')
    }
  } else if (!holds.has(plugin)) {
    holds.add(plugin)
    invokeAwakeDriver('start')
  }
}

export function clearAllSessionAwakeHolds(): void {
  const holds = w334State().awakeHolds
  for (const plugin of [...holds]) {
    setSessionAwakeHold(plugin, false)
  }
}

export function hasSessionAwakeHold(): boolean {
  return w334State().awakeHolds.size > 0
}

export function getSessionAwakeHolders(): string[] {
  return [...w334State().awakeHolds]
}

// --- Worker `dialog_clients` state (`ILe.holdClients` in hooks-worker.js) ---

export function setDialogClientsForSite(site: string, clients: unknown): void {
  const map = w334State().dialogClientsBySite
  if (
    clients === undefined ||
    clients === null ||
    (Array.isArray(clients) && clients.length === 0)
  ) {
    map.delete(site)
  } else {
    map.set(site, clients)
  }
}

export function getDialogClientsForSite(site: string): unknown {
  return w334State().dialogClientsBySite.get(site)
}

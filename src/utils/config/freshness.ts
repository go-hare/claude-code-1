import { unwatchFile, watchFile } from 'fs'
import { cleanupDrainStarted, registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { isDisklessActive } from '../disklessGuards.js'
import { getGlobalClaudeFile } from '../env.js'
import { getErrnoCode } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import { safeParseJSON } from '../json.js'
import { stripBOM } from '../jsonRead.js'
import { type ConfigHostState, getConfigHostState } from './hostState.js'
import { migrateConfigFields } from './migrations.js'
import { createDefaultGlobalConfig, type GlobalConfig } from './schema.js'

// fs.watchFile poll interval for detecting writes from other instances (ms)
const CONFIG_FRESHNESS_POLL_MS = 1000

function formatGlobalConfigFreshnessWatchError(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

/** Official claimFreshnessResubscribe @ global config cache. */
function claimGlobalConfigFreshnessResubscribe(
  state: ConfigHostState = getConfigHostState(),
): boolean {
  if (state.globalConfigFreshnessResubscribed) return false
  state.globalConfigFreshnessResubscribed = true
  return true
}

function applyGlobalConfigFreshnessStat(
  curr: {
    mtimeMs: number
    size: number
  },
  state: ConfigHostState = getConfigHostState(),
  file: string = getGlobalClaudeFile(),
): void {
  if (curr.mtimeMs <= state.globalConfigCache.mtime) return
  void getFsImplementation()
    .readFile(file, { encoding: 'utf-8' })
    .then(content => {
      if (curr.mtimeMs <= state.globalConfigCache.mtime) return
      const parsed = safeParseJSON(stripBOM(content))
      if (parsed === null || typeof parsed !== 'object') return
      state.globalConfigCache = {
        config: migrateConfigFields({
          ...createDefaultGlobalConfig(),
          ...(parsed as Partial<GlobalConfig>),
        }),
        mtime: curr.mtimeMs,
      }
      state.lastReadFileStats = { mtime: curr.mtimeMs, size: curr.size }
      state.globalConfigFreshnessResubscribed = false
    })
    .catch(error => {
      if (getErrnoCode(error) === 'ENOENT') return
      handleGlobalConfigFreshnessWatchEnded(error, state)
    })
}

/** Official Ma — watchFile host (CD(); no storage wa). */
function ensureGlobalConfigFreshnessMa(options?: {
  allowInTest?: boolean
  isResubscribe?: boolean
  state?: ConfigHostState
}): void {
  if (cleanupDrainStarted()) return
  startGlobalConfigFreshnessWatchCd(options)
}

/** Official CD — fs.watchFile fallback freshness (Nr off / no storage backend). */
function startGlobalConfigFreshnessWatchCd(options?: {
  allowInTest?: boolean
  isResubscribe?: boolean
  state?: ConfigHostState
}): void {
  if (isDisklessActive()) return
  const hostState = options?.state ?? getConfigHostState()
  if (hostState.freshnessWatcherStarted) return
  if (!options?.allowInTest && process.env.NODE_ENV === 'test') return
  if (cleanupDrainStarted()) return
  hostState.freshnessWatcherStarted = true
  if (!options?.isResubscribe) {
    hostState.globalConfigFreshnessResubscribed = false
  }
  const file = getGlobalClaudeFile()
  const listener = (curr: { mtimeMs: number; size: number }) => {
    // Our own writes fire this too — the write-through's Date.now()
    // overshoot makes cache.mtime > file mtime, so we skip the re-read.
    // Bun/Node also fire with curr.mtimeMs=0 when the file doesn't exist
    // (initial callback or deletion) — the <= handles that too.
    applyGlobalConfigFreshnessStat(curr, hostState, file)
  }
  hostState.freshnessWatchedFile = file
  hostState.freshnessWatcherListener = listener
  if (hostState.globalConfigFreshnessCleanup === undefined) {
    const stateRef = new WeakRef(hostState)
    hostState.globalConfigFreshnessCleanup = registerCleanup(async () => {
      const liveState = stateRef.deref()
      if (!liveState) return
      if (liveState.freshnessWatchedFile !== undefined) {
        unwatchFile(
          liveState.freshnessWatchedFile,
          liveState.freshnessWatcherListener,
        )
        liveState.freshnessWatchedFile = undefined
        liveState.freshnessWatcherListener = undefined
      }
      liveState.freshnessWatcherStarted = false
      liveState.globalConfigFreshnessCleanup = undefined
    })
  }
  watchFile(
    file,
    { interval: CONFIG_FRESHNESS_POLL_MS, persistent: false },
    listener,
  )
}

/** Official kD (!e.ok) — resubscribe once on watch/read failure; gated by DYe. */
function handleGlobalConfigFreshnessWatchEnded(
  error: unknown,
  state: ConfigHostState = getConfigHostState(),
): void {
  if (cleanupDrainStarted()) return
  const hostState = state
  logForDebugging(
    `Watching ~/.claude.json through the storage interface ended: ${formatGlobalConfigFreshnessWatchError(error)}`,
    { level: 'warn' },
  )
  const watchedFile = hostState.freshnessWatchedFile ?? getGlobalClaudeFile()
  if (hostState.freshnessWatcherListener !== undefined) {
    unwatchFile(watchedFile, hostState.freshnessWatcherListener)
  } else {
    unwatchFile(watchedFile)
  }
  hostState.freshnessWatchedFile = undefined
  hostState.freshnessWatcherListener = undefined
  hostState.freshnessWatcherStarted = false
  const allowInTest =
    process.env.NODE_ENV === 'test' ? { allowInTest: true } : {}
  if (claimGlobalConfigFreshnessResubscribe(hostState)) {
    ensureGlobalConfigFreshnessMa({
      ...allowInTest,
      isResubscribe: true,
      state: hostState,
    })
  } else {
    logForDebugging(
      'Watching ~/.claude.json already resubscribed once; stopping freshness watcher to avoid retry loop',
      { level: 'warn' },
    )
  }
}

// fs.watchFile polls stat on the libuv threadpool and only calls us when mtime
// changed — a stalled stat never blocks the main thread.
export function startGlobalConfigFreshnessWatcher(): void {
  ensureGlobalConfigFreshnessMa()
}

export function _ensureGlobalConfigFreshnessMaForTesting(): void {
  ensureGlobalConfigFreshnessMa()
}

export function _startGlobalConfigFreshnessWatchCdForTesting(): void {
  startGlobalConfigFreshnessWatchCd({ allowInTest: true })
}

export function _handleGlobalConfigFreshnessWatchEndedForTesting(
  error: unknown,
): void {
  handleGlobalConfigFreshnessWatchEnded(error)
}

export function _isGlobalConfigFreshnessWatcherStartedForTesting(): boolean {
  return getConfigHostState().freshnessWatcherStarted
}

export function _resetGlobalConfigFreshnessWatchForTesting(): void {
  const hostState = getConfigHostState()
  try {
    if (hostState.freshnessWatchedFile !== undefined) {
      unwatchFile(
        hostState.freshnessWatchedFile,
        hostState.freshnessWatcherListener,
      )
    } else if (hostState.freshnessWatcherStarted) {
      unwatchFile(getGlobalClaudeFile())
    }
  } catch {
    // file may never have been watched
  }
  hostState.freshnessWatchedFile = undefined
  hostState.freshnessWatcherListener = undefined
  hostState.freshnessWatcherStarted = false
  hostState.globalConfigFreshnessResubscribed = false
  hostState.globalConfigFreshnessCleanup?.()
  hostState.globalConfigFreshnessCleanup = undefined
}

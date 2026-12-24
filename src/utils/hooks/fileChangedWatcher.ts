import { AsyncLocalStorage } from 'async_hooks'
import chokidar, { type FSWatcher } from 'chokidar'
import {
  existsSync,
  type FSWatcher as NodeFSWatcher,
  watch as fsWatch,
} from 'fs'
import { stat as fsStat } from 'fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import { isToolServerDaemonMode } from '../../services/mcp/sessionTunnel.js'
import { registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { isDisklessActive } from '../disklessGuards.js'
import { errorMessage } from '../errors.js'
import {
  executeCwdChangedHooks,
  executeFileChangedHooks,
  type HookOutsideReplResult,
} from '../hooks.js'
import { clearCwdEnvFiles } from '../sessionEnvironment.js'
import {
  getBootstrapSession,
  getBootstrapSessionHost,
  HostSlot,
  runWithSession,
} from '../sessionHost.js'
import type { Session } from '../sessionRoot.js'
import { formatOutsideReplHookFailures } from './hookErrorDisplay.js'
import { getHooksConfigFromSnapshot } from './hooksConfigSnapshot.js'

type HostFileChangedWatcher = {
  setEnvHookNotifier(
    cb: ((text: string, isError: boolean) => void) | null,
  ): void
  initializeFileChangedWatcher(cwd: string): void
  updateWatchPaths(paths: string[]): void
  onCwdChangedForHooks(oldCwd: string, newCwd: string): Promise<void>
  dispose(): void
}

const liveFileChangedWatchers = new Set<WeakRef<HostFileChangedWatcher>>()
let exitCleanupRegistered = false

function trackLiveFileChangedWatcher(instance: HostFileChangedWatcher): void {
  let found = false
  for (const ref of liveFileChangedWatchers) {
    const deref = ref.deref()
    if (deref === undefined) {
      liveFileChangedWatchers.delete(ref)
    } else if (deref === instance) {
      found = true
    }
  }
  if (!found) {
    liveFileChangedWatchers.add(new WeakRef(instance))
  }
  if (!exitCleanupRegistered) {
    exitCleanupRegistered = true
    if (typeof process !== 'undefined' && typeof process.once === 'function') {
      process.once('exit', () => {
        for (const ref of liveFileChangedWatchers) {
          const w = ref.deref()
          if (w === undefined) {
            liveFileChangedWatchers.delete(ref)
          } else {
            w.dispose()
          }
        }
      })
    }
  }
}

export function setEnvHookNotifier(
  cb: ((text: string, isError: boolean) => void) | null,
): void {
  getHostFileChangedWatcher().setEnvHookNotifier(cb)
}

/**
 * densable J6n — strip Windows long-path / UNC long-path prefixes.
 * Exported for pure unit tests (densable #14).
 */
export function stripWindowsLongPathPrefix(path: string): string {
  if (path.startsWith('\\\\?\\UNC\\')) return `\\\\${path.slice(8)}`
  if (path.startsWith('\\\\?\\') && path.length >= 7 && path[5] === ':') {
    return path.slice(4)
  }
  return path
}

/**
 * densable Hm — WSL UNC (`\\wsl$\\…` / `\\wsl.localhost\\…`) is local-ish; keep.
 */
export function isWslUncPath(path: string): boolean {
  return /^[\\/]{2}wsl(\$|\.localhost)[\\/]/i.test(path)
}

/**
 * densable ku — path begins with `//` or `\\`.
 */
export function isUncPath(path: string): boolean {
  return /^[\\/]{2}/.test(path)
}

/**
 * densable aHe — remote UNC / unsafe volume watch path to drop.
 * densable FileChanged filters with `!aHe` before chokidar.watch.
 */
export function isRemoteUncWatchPath(path: string): boolean {
  // densable D5l: volume device paths with `..` segments or mixed `/` are unsafe
  const hasDotDotOrSlash = (p: string): boolean =>
    /(^|[\\/])\.{1,2}([\\/]|$)/.test(p) || p.includes('/')

  if (/^\\\\\?\\volume\{/i.test(path)) {
    return hasDotDotOrSlash(path)
  }
  const stripped = stripWindowsLongPathPrefix(path)
  if (stripped !== path && hasDotDotOrSlash(stripped)) {
    return true
  }
  // densable: ku(t) && !Hm(t) — UNC that is not WSL
  return isUncPath(stripped) && !isWslUncPath(stripped)
}

/**
 * densable resolveWatchPaths filter — drop remote UNC, log once if any dropped.
 */
export function filterWatchableFileChangedPaths(paths: string[]): string[] {
  const filtered = paths.filter(p => !isRemoteUncWatchPath(p))
  if (filtered.length !== paths.length) {
    logForDebugging('FileChanged: dropped remote UNC watch path(s)', {
      level: 'warn',
    })
  }
  return filtered
}

/**
 * Official #1857 — normalize Windows drive-letter case so a lowercase drive
 * letter (`c:\proj` vs `C:\proj`) does not trigger a spurious CwdChanged pass
 * that clears `dynamicWatchPaths`.
 */
export function normalizeWatchCwdPath(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return path
  if (/^[a-z]:/i.test(path)) {
    return path[0]!.toLowerCase() + path.slice(1)
  }
  return path
}

function disposeState(target: HostFileChangedWatcher): void {
  target.dispose()
}

function registerWeakWatcherCleanup(state: HostFileChangedWatcher): () => void {
  const stateRef = new WeakRef(state)
  return registerCleanup(async () => {
    const deref = stateRef.deref()
    if (deref) {
      disposeState(deref)
    }
  })
}

function untrackLiveFileChangedWatcher(instance: HostFileChangedWatcher): void {
  for (const ref of liveFileChangedWatchers) {
    const deref = ref.deref()
    if (deref === undefined || deref === instance) {
      liveFileChangedWatchers.delete(ref)
    }
  }
}

/** Official 2.1.333 (#230/#232): backoff & throttle constants for missing-path watching. */
export const MISSING_DIR_BACKOFF_BASE_MS = 1_000
export const MISSING_DIR_BACKOFF_CAP_MS = 60_000
export const UNRELATED_DIR_EVENT_THROTTLE_MS = 1_000

/**
 * Official 2.1.345 (#217): coalesce & chunk FileChanged fan-out so massive
 * file bursts (e.g. git checkout, package installs) do not freeze the event
 * loop by spawning hundreds of hooks synchronously on one tick.
 */
export const FILE_CHANGED_BATCH_WINDOW_MS = 50
export const FILE_CHANGED_FANOUT_CHUNK_SIZE = 8

export type FileChangedEventType = 'change' | 'add' | 'unlink'

export type FileChangedBatcher = {
  enqueue(path: string, event: FileChangedEventType): void
  flushNow(): void
  clear(): void
  readonly pendingCount: number
}

export function createFileChangedBatcher(
  onDispatch: (path: string, event: FileChangedEventType) => void,
  opts?: {
    windowMs?: number
    chunkSize?: number
  },
): FileChangedBatcher {
  const windowMs = opts?.windowMs ?? FILE_CHANGED_BATCH_WINDOW_MS
  const chunkSize = Math.max(
    1,
    opts?.chunkSize ?? FILE_CHANGED_FANOUT_CHUNK_SIZE,
  )
  const runInCapturedContext = AsyncLocalStorage.snapshot()
  const dispatchInContext = (path: string, event: FileChangedEventType): void =>
    runInCapturedContext(() => onDispatch(path, event))
  const pending = new Map<string, FileChangedEventType>()
  let batchTimer: ReturnType<typeof setTimeout> | null = null
  let chunkTimer: ReturnType<typeof setTimeout> | null = null
  let drainQueue: Array<[string, FileChangedEventType]> = []

  const scheduleNextChunk = (): void => {
    if (chunkTimer !== null || drainQueue.length === 0) return
    chunkTimer = setTimeout(() => {
      chunkTimer = null
      const slice = drainQueue.splice(0, chunkSize)
      for (const [p, evt] of slice) {
        dispatchInContext(p, evt)
      }
      if (drainQueue.length > 0) {
        scheduleNextChunk()
      }
    }, 0)
    chunkTimer.unref?.()
  }

  const flushBatch = (): void => {
    if (batchTimer !== null) {
      clearTimeout(batchTimer)
      batchTimer = null
    }
    if (pending.size === 0) return
    const items = Array.from(pending.entries())
    pending.clear()
    if (items.length <= chunkSize && drainQueue.length === 0) {
      for (const [p, evt] of items) {
        dispatchInContext(p, evt)
      }
      return
    }
    drainQueue.push(...items)
    const firstSlice = drainQueue.splice(0, chunkSize)
    for (const [p, evt] of firstSlice) {
      dispatchInContext(p, evt)
    }
    if (drainQueue.length > 0) {
      scheduleNextChunk()
    }
  }

  return {
    enqueue(path: string, event: FileChangedEventType) {
      // Latest event wins per path within the burst window
      pending.set(path, event)
      if (batchTimer === null) {
        batchTimer = setTimeout(flushBatch, windowMs)
        batchTimer.unref?.()
      }
    },
    flushNow() {
      flushBatch()
    },
    clear() {
      if (batchTimer !== null) {
        clearTimeout(batchTimer)
        batchTimer = null
      }
      if (chunkTimer !== null) {
        clearTimeout(chunkTimer)
        chunkTimer = null
      }
      pending.clear()
      drainQueue = []
    },
    get pendingCount() {
      return pending.size + drainQueue.length
    },
  }
}

export function computeMissingDirBackoffMs(attempt: number): number {
  const exp = MISSING_DIR_BACKOFF_BASE_MS * 2 ** Math.max(0, attempt - 1)
  return Math.min(exp, MISSING_DIR_BACKOFF_CAP_MS)
}

export type MissingPathWatcherHandle = {
  close(): void
  readonly watchedDirs: number
  readonly pendingFiles: number
}

/**
 * Official 2.1.333 (#230 & #232): watch multiple missing files in the same
 * folder (and folders created after startup) without high CPU use:
 * - Groups all missing watched paths by their parent directory so creating
 *   any of several missing files in the same folder fires `onFileAppeared`.
 * - Ignores unrelated filenames in busy folders (throttling fallback scans
 *   when the OS omits `filename`).
 * - Uses exponential backoff (1s -> 60s cap, unref'd) when a parent folder
 *   does not exist yet or is unreadable (EACCES/EPERM).
 */
export function createMissingPathWatcher(
  missingPaths: readonly string[],
  onFileAppeared: (filePath: string) => void,
  opts?: {
    backoffBaseMs?: number
    backoffCapMs?: number
    throttleMs?: number
  },
): MissingPathWatcherHandle {
  const baseMs = opts?.backoffBaseMs ?? MISSING_DIR_BACKOFF_BASE_MS
  const capMs = opts?.backoffCapMs ?? MISSING_DIR_BACKOFF_CAP_MS
  const throttleMs = opts?.throttleMs ?? UNRELATED_DIR_EVENT_THROTTLE_MS
  const awaitedByDir = new Map<string, Map<string, string>>()
  for (const rawPath of missingPaths) {
    const abs = resolve(rawPath)
    const dir = dirname(abs)
    const name = basename(abs)
    let entries = awaitedByDir.get(dir)
    if (!entries) {
      entries = new Map()
      awaitedByDir.set(dir, entries)
    }
    entries.set(name, rawPath)
  }

  let closed = false
  const dirWatchers = new Map<string, NodeFSWatcher>()
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const throttleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const pendingRescan = new Set<string>()
  const seenExisted = new Set<string>()

  const checkEntries = async (
    dir: string,
    onlyName?: string,
  ): Promise<void> => {
    if (closed) return
    const entries = awaitedByDir.get(dir)
    if (!entries || entries.size === 0) return
    const targets: Array<[string, string]> =
      onlyName !== undefined
        ? entries.has(onlyName)
          ? [[onlyName, entries.get(onlyName)!]]
          : []
        : [...entries.entries()]
    for (const [name, originalPath] of targets) {
      if (closed) return
      const fullPath = join(dir, name)
      const exists = await fsStat(fullPath).then(
        () => true,
        () => false,
      )
      if (exists && !seenExisted.has(fullPath)) {
        seenExisted.add(fullPath)
        entries.delete(name)
        onFileAppeared(originalPath)
      }
    }
    if (entries.size === 0) {
      awaitedByDir.delete(dir)
      dirWatchers.get(dir)?.close()
      dirWatchers.delete(dir)
    }
  }

  const scheduleDirRetry = (dir: string, attempt: number): void => {
    if (closed || !awaitedByDir.has(dir)) return
    const existingTimer = retryTimers.get(dir)
    if (existingTimer) clearTimeout(existingTimer)
    const delay = Math.min(baseMs * 2 ** Math.max(0, attempt - 1), capMs)
    const timer = setTimeout(() => {
      retryTimers.delete(dir)
      void attachDir(dir, attempt + 1)
    }, delay)
    timer.unref?.()
    retryTimers.set(dir, timer)
  }

  const attachDir = async (dir: string, attempt: number): Promise<void> => {
    if (closed || !awaitedByDir.has(dir)) return
    const dirAccessible = await fsStat(dir).then(
      st => st.isDirectory(),
      () => false,
    )
    if (closed) return
    if (!dirAccessible) {
      scheduleDirRetry(dir, attempt)
      return
    }
    try {
      const w = fsWatch(dir, { persistent: false }, (_evt, filename) => {
        if (closed) return
        const entries = awaitedByDir.get(dir)
        if (!entries || entries.size === 0) return
        if (typeof filename === 'string' && filename.length > 0) {
          // Ignore unrelated files in busy folders (#232)
          if (!entries.has(filename)) return
          void checkEntries(dir, filename)
          return
        }
        // OS omitted filename: throttle full check to avoid CPU spikes (#232)
        if (throttleTimers.has(dir)) {
          pendingRescan.add(dir)
          return
        }
        void checkEntries(dir)
        const t = setTimeout(() => {
          throttleTimers.delete(dir)
          if (pendingRescan.delete(dir) && !closed) {
            void checkEntries(dir)
          }
        }, throttleMs)
        t.unref?.()
        throttleTimers.set(dir, t)
      })
      w.on('error', () => {
        w.close()
        if (dirWatchers.get(dir) === w) {
          dirWatchers.delete(dir)
        }
        scheduleDirRetry(dir, 1)
      })
      dirWatchers.set(dir, w)
      // Check immediately in case a file appeared right as the folder was created
      await checkEntries(dir)
    } catch {
      scheduleDirRetry(dir, attempt)
    }
  }

  for (const dir of awaitedByDir.keys()) {
    void attachDir(dir, 1)
  }

  return {
    get watchedDirs() {
      return dirWatchers.size
    },
    get pendingFiles() {
      let total = 0
      for (const entries of awaitedByDir.values()) total += entries.size
      return total
    },
    close() {
      if (closed) return
      closed = true
      for (const w of dirWatchers.values()) {
        try {
          w.close()
        } catch {
          // ignore
        }
      }
      dirWatchers.clear()
      for (const t of retryTimers.values()) clearTimeout(t)
      retryTimers.clear()
      for (const t of throttleTimers.values()) clearTimeout(t)
      throttleTimers.clear()
      pendingRescan.clear()
      awaitedByDir.clear()
    },
  }
}

function createHostFileChangedWatcher(): HostFileChangedWatcher {
  let watcher: FSWatcher | null = null
  let missingWatcher: MissingPathWatcherHandle | null = null
  let activeBatcher: FileChangedBatcher | null = null
  let currentCwd = ''
  let cwdChangeGeneration = 0
  let dynamicWatchPaths: string[] = []
  let dynamicWatchPathsSorted: string[] = []
  let initialized = false
  let hasEnvHooks = false
  let notifyCallback: ((text: string, isError: boolean) => void) | null = null
  let unregisterCleanup: (() => void) | null = null
  let watchGeneration = 0
  // Track all root sessions that interacted with this host's watcher so GC of
  // an earlier session does not tear down watching for sibling sessions.
  const sessionRefs: Array<WeakRef<Session>> = []

  function recordActiveSession(): void {
    const currentSession = getBootstrapSession()
    const root = currentSession.root ?? currentSession
    for (let i = sessionRefs.length - 1; i >= 0; i--) {
      const deref = sessionRefs[i]!.deref()
      if (!deref || deref === root) {
        sessionRefs.splice(i, 1)
      }
    }
    sessionRefs.push(new WeakRef<Session>(root))
  }

  function resolveLiveSession(): Session | undefined {
    for (let i = sessionRefs.length - 1; i >= 0; i--) {
      const deref = sessionRefs[i]!.deref()
      if (deref) {
        return deref
      }
      sessionRefs.splice(i, 1)
    }
    return undefined
  }

  function ensureCleanupRegistered(): void {
    if (!unregisterCleanup) {
      unregisterCleanup = registerWeakWatcherCleanup(instance)
    }
  }

  function resolveWatchPaths(
    config?: ReturnType<typeof getHooksConfigFromSnapshot>,
  ): string[] {
    const matchers = (config ?? getHooksConfigFromSnapshot())?.FileChanged ?? []

    // Matcher field: filenames to watch in cwd, pipe-separated (e.g. ".envrc|.env")
    const staticPaths: string[] = []
    for (const m of matchers) {
      if (!m.matcher) continue
      for (const name of m.matcher.split('|').map(s => s.trim())) {
        if (!name) continue
        staticPaths.push(isAbsolute(name) ? name : join(currentCwd, name))
      }
    }

    // densable: unique + drop remote UNC (aHe)
    return filterWatchableFileChangedPaths([
      ...new Set([...staticPaths, ...dynamicWatchPaths]),
    ])
  }

  function startWatching(paths: string[]): void {
    recordActiveSession()
    ensureCleanupRegistered()
    trackLiveFileChangedWatcher(instance)
    logForDebugging(`FileChanged: watching ${paths.length} paths`)
    // On Linux under Bun, `fs.watch(dir)` (inotify) silently drops events for
    // dotfiles (e.g. `.envrc`, `.env`), so Chokidar's parent-directory watch
    // never detects newly created or atomically replaced dotfiles. Use stat
    // polling for the explicit matcher file list on Linux+Bun.
    const usePolling =
      process.platform === 'linux' && typeof process.versions?.bun === 'string'
    const pollInterval = 200
    // Official 2.1.333 (#230 & #232): separate already-existing paths (watched
    // directly by chokidar) from missing paths / missing parent folders (watched
    // via MissingPathWatcher with shared per-dir awaited Sets, unrelated-file
    // filtering, and exponential backoff).
    const existingPaths: string[] = []
    const missingPaths: string[] = []
    for (const p of paths) {
      if (existsSync(p)) {
        existingPaths.push(p)
      } else {
        missingPaths.push(p)
      }
    }

    const withTargetSession = (fn: () => void): void => {
      const targetSession = resolveLiveSession()
      if (!targetSession) {
        dispose()
        return
      }
      runWithSession(targetSession, fn)
    }

    if (missingPaths.length > 0) {
      missingWatcher = createMissingPathWatcher(missingPaths, appearedPath => {
        withTargetSession(() => {
          watcher?.add(appearedPath)
          handleFileEvent(appearedPath, 'add')
        })
      })
    }

    const current = chokidar.watch(existingPaths, {
      persistent: false,
      ignoreInitial: true,
      awaitWriteFinish: { stabilityThreshold: 500, pollInterval },
      ignorePermissionErrors: true,
      depth: 0,
      ignored: /(^|[/\\])(node_modules|\.git)([/\\]|$)/,
      ...(usePolling
        ? {
            usePolling: true,
            interval: pollInterval,
            binaryInterval: pollInterval,
          }
        : {}),
    })
    watcher = current

    const fileEventBatcher = createFileChangedBatcher((p, evt) =>
      withTargetSession(() => handleFileEvent(p, evt)),
    )
    activeBatcher?.clear()
    activeBatcher = fileEventBatcher

    current.on('change', p => fileEventBatcher.enqueue(p, 'change'))
    current.on('add', p => fileEventBatcher.enqueue(p, 'add'))
    current.on('unlink', p => fileEventBatcher.enqueue(p, 'unlink'))
    // densable #14: unhandled chokidar 'error' crashes process; first event only
    // logs tengu_feature_bad / ok so FS errors during start don't double-count.
    let startOutcomeLogged = false
    current.on('error', (err: unknown) =>
      withTargetSession(() => {
        if (!startOutcomeLogged) {
          startOutcomeLogged = true
          logEvent('tengu_feature_bad', {
            feature_name:
              'file_watcher_start' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            error_code:
              'fs_error' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
        }
        logForDebugging(`FileChanged: watcher error: ${errorMessage(err)}`, {
          level: 'warn',
        })
      }),
    )
    current.on('ready', () =>
      withTargetSession(() => {
        if (!startOutcomeLogged) {
          startOutcomeLogged = true
          logEvent('tengu_feature_ok', {
            feature_name:
              'file_watcher_start' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
        }
      }),
    )
  }

  function handleFileEvent(
    path: string,
    event: 'change' | 'add' | 'unlink',
  ): void {
    logForDebugging(`FileChanged: ${event} ${path}`)
    void executeFileChangedHooks(path, event)
      .then(({ results, watchPaths, systemMessages }) => {
        const targetSession = resolveLiveSession()
        if (!targetSession) {
          dispose()
          return
        }
        runWithSession(targetSession, () => {
          logEvent('tengu_feature_ok', {
            feature_name:
              'file_watcher_change_detected' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          if (watchPaths.length > 0) {
            updateWatchPaths(watchPaths)
          }
          for (const msg of systemMessages) {
            notifyCallback?.(msg, false)
          }
          // Official 2.1.327 (#432): surface all FileChanged hook failures,
          // including in fullscreen and when a failing hook wrote no output.
          for (const errMsg of formatOutsideReplHookFailures(
            'FileChanged',
            results,
          )) {
            notifyCallback?.(errMsg, true)
          }
        })
      })
      .catch(e => {
        const targetSession = resolveLiveSession()
        if (!targetSession) {
          dispose()
          return
        }
        runWithSession(targetSession, () => {
          logEvent('tengu_feature_bad', {
            feature_name:
              'file_watcher_change_detected' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            error_code:
              'hook_exec_failed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          const msg = errorMessage(e)
          logForDebugging(`FileChanged hook failed: ${msg}`, {
            level: 'error',
          })
          notifyCallback?.(msg, true)
        })
      })
  }

  function updateWatchPaths(paths: string[]): void {
    if (isToolServerDaemonMode() || isDisklessActive()) return
    if (!initialized) return
    recordActiveSession()
    // densable: store pre-filter dynamic list; resolveWatchPaths re-filters
    const sorted = paths.slice().sort()
    if (
      sorted.length === dynamicWatchPathsSorted.length &&
      sorted.every((p, i) => p === dynamicWatchPathsSorted[i])
    ) {
      return
    }
    dynamicWatchPaths = paths
    dynamicWatchPathsSorted = sorted
    restartWatching()
  }

  function restartWatching(): void {
    const gen = ++watchGeneration
    // densable teardown: null watcher ref before close so concurrent error/close
    // cannot double-close or race a fresh watcher.
    const previous = watcher
    watcher = null
    activeBatcher?.clear()
    activeBatcher = null
    missingWatcher?.close()
    missingWatcher = null
    const paths = resolveWatchPaths()
    const startNext = () => {
      if (gen !== watchGeneration || !initialized) return
      if (paths.length > 0) {
        startWatching(paths)
      }
    }
    if (previous) {
      void previous
        .close()
        .catch(err => {
          logForDebugging(
            `FileChanged: watcher close error: ${errorMessage(err)}`,
            { level: 'warn' },
          )
        })
        .finally(startNext)
    } else {
      startNext()
    }
  }

  function dispose(): void {
    watchGeneration++
    const previous = watcher
    watcher = null
    activeBatcher?.clear()
    activeBatcher = null
    missingWatcher?.close()
    missingWatcher = null
    if (previous) {
      void previous.close().catch(err => {
        logForDebugging(
          `FileChanged: watcher dispose close error: ${errorMessage(err)}`,
          { level: 'warn' },
        )
      })
    }
    untrackLiveFileChangedWatcher(instance)
    unregisterCleanup?.()
    unregisterCleanup = null
    sessionRefs.length = 0
    dynamicWatchPaths = []
    dynamicWatchPathsSorted = []
    initialized = false
    hasEnvHooks = false
    notifyCallback = null
  }

  const instance: HostFileChangedWatcher = {
    setEnvHookNotifier(cb) {
      if (cb) recordActiveSession()
      notifyCallback = cb
    },
    initializeFileChangedWatcher(cwd: string) {
      if (isToolServerDaemonMode() || isDisklessActive()) {
        logForDebugging(
          isDisklessActive()
            ? 'FileChanged: skipping watcher in a diskless session'
            : 'FileChanged: skipping watcher because claude mcp serve --transport http never runs them (intended)',
        )
        return
      }
      recordActiveSession()
      if (initialized) return
      initialized = true
      currentCwd = cwd

      const config = getHooksConfigFromSnapshot()
      hasEnvHooks =
        (config?.CwdChanged?.length ?? 0) > 0 ||
        (config?.FileChanged?.length ?? 0) > 0

      if (hasEnvHooks) {
        ensureCleanupRegistered()
      }

      const paths = resolveWatchPaths(config)
      if (paths.length === 0) return

      startWatching(paths)
    },
    updateWatchPaths,
    async onCwdChangedForHooks(oldCwd: string, newCwd: string): Promise<void> {
      if (isToolServerDaemonMode() || isDisklessActive()) {
        logForDebugging(
          isDisklessActive()
            ? 'CwdChanged: skipping hooks in a diskless session'
            : 'CwdChanged: skipping hooks because claude mcp serve --transport http never runs them (intended)',
        )
        return
      }
      recordActiveSession()
      if (normalizeWatchCwdPath(oldCwd) === normalizeWatchCwdPath(newCwd)) {
        return
      }

      // Re-evaluate from the current snapshot so mid-session hook changes are picked up
      const config = getHooksConfigFromSnapshot()
      const currentHasEnvHooks =
        (config?.CwdChanged?.length ?? 0) > 0 ||
        (config?.FileChanged?.length ?? 0) > 0
      if (!currentHasEnvHooks) return
      currentCwd = newCwd
      const cwdGen = ++cwdChangeGeneration
      ensureCleanupRegistered()

      await clearCwdEnvFiles()
      const hookResult = await executeCwdChangedHooks(oldCwd, newCwd).catch(
        e => {
          const msg = errorMessage(e)
          logForDebugging(`CwdChanged hook failed: ${msg}`, {
            level: 'error',
          })
          notifyCallback?.(msg, true)
          return {
            results: [] as HookOutsideReplResult[],
            watchPaths: [] as string[],
            systemMessages: [] as string[],
          }
        },
      )
      // Official 2.1.334 (#509): only apply watchPaths if no newer cd occurred
      // while this CwdChanged hook was running.
      if (cwdGen === cwdChangeGeneration) {
        dynamicWatchPaths = hookResult.watchPaths
        dynamicWatchPathsSorted = hookResult.watchPaths.slice().sort()
      }
      for (const msg of hookResult.systemMessages) {
        notifyCallback?.(msg, false)
      }
      // Official 2.1.327 (#432): surface all CwdChanged hook failures, including
      // in fullscreen and when a failing hook wrote no output.
      for (const errMsg of formatOutsideReplHookFailures(
        'CwdChanged',
        hookResult.results,
      )) {
        notifyCallback?.(errMsg, true)
      }

      // Re-resolve matcher paths against the new cwd (only if still latest cwd change
      // so a stale cd outside the project cannot override a subsequent reset back).
      if (initialized && cwdGen === cwdChangeGeneration) {
        restartWatching()
      }
    },
    dispose,
  }

  return instance
}

const hostFileChangedWatcherSlot = new HostSlot<HostFileChangedWatcher>(() =>
  createHostFileChangedWatcher(),
)

function getHostFileChangedWatcher(): HostFileChangedWatcher {
  return hostFileChangedWatcherSlot.of(getBootstrapSessionHost())
}

export function initializeFileChangedWatcher(cwd: string): void {
  getHostFileChangedWatcher().initializeFileChangedWatcher(cwd)
}

export function updateWatchPaths(paths: string[]): void {
  getHostFileChangedWatcher().updateWatchPaths(paths)
}

export async function onCwdChangedForHooks(
  oldCwd: string,
  newCwd: string,
): Promise<void> {
  await getHostFileChangedWatcher().onCwdChangedForHooks(oldCwd, newCwd)
}

export function resetFileChangedWatcherForTesting(): void {
  getHostFileChangedWatcher().dispose()
}

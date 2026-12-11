import chokidar, { type FSWatcher } from 'chokidar'
import type { Stats } from 'fs'
import {
  constants as fsConstants,
  watch as watchDirectory,
  type FSWatcher as DirectoryWatcher,
} from 'fs'
import { lstat, open, readdir, realpath, stat } from 'fs/promises'
import { homedir } from 'os'
import * as platformPath from 'path'
import { getIsRemoteMode, getOriginalCwd } from '../../bootstrap/state.js'
import { registerCleanup } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { isDisklessActive } from '../disklessGuards.js'
import { errorMessage, getErrnoCode } from '../errors.js'
import {
  type ConfigChangeSource,
  executeConfigChangeHooks,
  hasBlockingResult,
} from '../hooks.js'
import {
  exitSessionContext,
  getBootstrapSession,
  getBootstrapSessionHost,
  hasActiveSessionAls,
  HostSlot,
  runWithSession,
  type SessionHost,
} from '../sessionHost.js'
import type { Session } from '../sessionRoot.js'
import { createSignal, type Signal } from '../signal.js'
import { SETTING_SOURCES, type SettingSource } from './constants.js'
import {
  probeNativeFileWatching,
  type FileWatchVerdict,
} from './fsWatchProbe.js'
import {
  clearInternalWrites,
  consumeProcessInternalWrite,
  type FirstReadStatSnapshot,
  forgetFirstReads,
  getFirstReadStat,
  getOwnWriteBeforeFirstCheck,
  hasFirstReadStat,
  hashSettingsContent,
} from './internalWrites.js'
import { getManagedSettingsDropInDir } from './managedPath.js'
import { notifyStrictPluginOnlyPolicyIfChanged } from './pluginOnlyPolicy.js'
import {
  getHkcuSettings,
  getMdmSettings,
  refreshMdmSettings,
  setMdmSettingsCache,
} from './mdm/settings.js'
import {
  clearConfigChangeGate,
  deferExternalRefresh,
  getSettingsFilePathForSource,
  getSettingsWithErrors,
  markSettingsFileHookBlocked,
  setConfigChangeGate,
  settleSettingsFileHookBlocked,
  type SettingsConfigChangeGate,
} from './settings.js'
import type { ValidationError } from './validation.js'
import {
  resetAllLiveHostSettingsCaches,
  resetSettingsCache,
} from './settingsCache.js'

/**
 * Official 2.1.345 (#330, #47): On macOS, skip traversing TCC-protected home
 * subdirectories (`Desktop`, `Documents`, `Downloads`, `Library`, `Movies`,
 * `Music`, `Pictures`, `Trash`) when running in `$HOME` so startup never
 * triggers spurious folder-access dialogs or unbounded home directory scans.
 */
import {
  isMacosTccProtectedHomeSubdir,
  MACOS_TCC_PROTECTED_HOME_SUBDIRS,
  shouldSkipRecursiveHomeWatch,
} from '../macosTcc.js'

export {
  isMacosTccProtectedHomeSubdir,
  MACOS_TCC_PROTECTED_HOME_SUBDIRS,
  shouldSkipRecursiveHomeWatch,
}

/**
 * Official 2.1.339 (#47) + 2.1.345 (#330): Gate macOS TCC subdir skipping on
 * `shouldSkipRecursiveHomeWatch(cwd)` (only when watching `$HOME`), so a target
 * project living explicitly inside `~/Documents`, `~/Desktop`, or `~/Downloads`
 * still receives settings file change notifications.
 */
export function shouldSkipTccProtectedPathForWatchedCwds(
  targetPath: string,
  watchedCwds: readonly string[],
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!isMacosTccProtectedHomeSubdir(targetPath, home, platform)) {
    return false
  }
  const hasHomeWatch = watchedCwds.some(cwd =>
    shouldSkipRecursiveHomeWatch(cwd, home),
  )
  if (!hasHomeWatch) {
    return false
  }
  const resolvedTarget = platformPath.resolve(targetPath)
  const explicitlyWatchedInTcc = watchedCwds.some(cwd => {
    if (shouldSkipRecursiveHomeWatch(cwd, home)) return false
    const resolvedCwd = platformPath.resolve(cwd)
    const relTargetToCwd = platformPath.relative(resolvedCwd, resolvedTarget)
    const relCwdToTarget = platformPath.relative(resolvedTarget, resolvedCwd)
    const targetInCwd =
      relTargetToCwd === '' ||
      (!relTargetToCwd.startsWith('..') &&
        !platformPath.isAbsolute(relTargetToCwd))
    const cwdInTarget =
      relCwdToTarget === '' ||
      (!relCwdToTarget.startsWith('..') &&
        !platformPath.isAbsolute(relCwdToTarget))
    return targetInCwd || cwdInTarget
  })
  return !explicitlyWatchedInTcc
}

function shouldSkipTccSubdirForCurrentWatch(targetPath: string): boolean {
  const cwds =
    watchedProjectCwdCounts.size > 0
      ? [...watchedProjectCwdCounts.keys()]
      : [platformPath.resolve(initialWatchedCwd ?? getOriginalCwd())]
  return shouldSkipTccProtectedPathForWatchedCwds(targetPath, cwds)
}

const FILE_STABILITY_THRESHOLD_MS = 1000
const FILE_STABILITY_POLL_INTERVAL_MS = 500
const INTERNAL_WRITE_WINDOW_MS = 5000
const DELETION_GRACE_MS =
  FILE_STABILITY_THRESHOLD_MS + FILE_STABILITY_POLL_INTERVAL_MS + 200
const WATCH_POLL_INTERVAL_MS = 2000
const MDM_POLL_INTERVAL_MS = 30 * 60 * 1000

let watcher: FSWatcher | null = null
let initialized = false
let disposed = false
// Never reuse a generation: asynchronous callbacks may outlive dispose/reset.
let watchGeneration = 0
let lifecycleGeneration = 0
let polling = false
let probing = false
let watchStartedAt: number | undefined
let catchUpSince: number | undefined
let mdmTimer: ReturnType<typeof setInterval> | undefined
let mdmSnapshot: string | undefined
let mdmRefreshing = false
let resolveReady: (() => void) | undefined
const pendingDeletions = new Map<string, ReturnType<typeof setTimeout>>()
let pendingDirs = new Set<string>()
const appearedDirs = new Set<string>()
const creationWatchers = new Map<string, { close(): void }>()
const symlinkTargetWatchers = new Map<string, { close(): void }>()
let policySymlinkPollTimer: ReturnType<typeof setInterval> | undefined
let directoryCheckTimer: ReturnType<typeof setInterval> | undefined
let realpathToCanonical = new Map<string, string>()
const watchedProjectCwdCounts = new Map<string, number>()
let initialWatchedCwd: string | null = null
const sourceByPath = new Map<string, SettingSource>()
let activeSettingsFiles = new Set<string>()
let activeWatchedDirs = new Set<string>()
const closingWatchers = new Set<Promise<void>>()
let unregisterCleanup: (() => void) | undefined
let firstReadsChecked = false
const firstReadHandledStats = new Map<string, Stats>()
const lastWatchStats = new Map<string, Stats>()

type HostWatchedProjectCwdsState = {
  cwds: Set<string>
  unregisterCleanup: (() => void) | undefined
}

const hostWatchedProjectCwdsSlot = new HostSlot<HostWatchedProjectCwdsState>(
  () => ({
    cwds: new Set(),
    unregisterCleanup: undefined,
  }),
)
const activeHostWatchedStates = new Set<WeakRef<HostWatchedProjectCwdsState>>()

export type SettingsChangeExtra = {
  prevCwd?: string
  trustFlip?: boolean
}

type SettingsChangedListener = (
  source: SettingSource,
  extra?: SettingsChangeExtra,
) => void

type SettingsChangedSubscriber = {
  listener: SettingsChangedListener
  sessionRef: WeakRef<Session> | undefined
  rootSessionRef: WeakRef<Session> | undefined
  hostRef: WeakRef<SessionHost>
}

const settingsChangedSubscribers = new Set<SettingsChangedSubscriber>()

function resolveSubscriberSession(
  sub: SettingsChangedSubscriber,
): Session | undefined {
  return sub.sessionRef?.deref() ?? sub.rootSessionRef?.deref()
}

function pruneDeadSettingsChangedSubscribers(): void {
  for (const sub of settingsChangedSubscribers) {
    if (sub.hostRef.deref() === undefined) {
      settingsChangedSubscribers.delete(sub)
      continue
    }
    if (
      sub.sessionRef !== undefined &&
      resolveSubscriberSession(sub) === undefined
    ) {
      settingsChangedSubscribers.delete(sub)
    }
  }
}

function collectLiveIsolatedSubscribedSessions(): Map<SessionHost, Session> {
  const byHost = new Map<SessionHost, Session>()
  for (const sub of settingsChangedSubscribers) {
    if (sub.sessionRef === undefined) continue
    const session = resolveSubscriberSession(sub)
    if (session === undefined) {
      settingsChangedSubscribers.delete(sub)
      continue
    }
    if (!byHost.has(session.host)) {
      byHost.set(session.host, session)
    }
  }
  for (const rootSession of collectSubscribedIsolatedRootSessions()) {
    if (!byHost.has(rootSession.host)) {
      byHost.set(rootSession.host, rootSession)
    }
  }
  return byHost
}

function invokeSettingsChangedSubscriber(
  sub: SettingsChangedSubscriber,
  source: SettingSource,
  extra?: SettingsChangeExtra,
): void {
  try {
    if (sub.sessionRef !== undefined) {
      const session = resolveSubscriberSession(sub)
      if (session === undefined) {
        settingsChangedSubscribers.delete(sub)
        return
      }
      runWithSession(session, () => {
        sub.listener(source, extra)
      })
    } else {
      sub.listener(source, extra)
    }
  } catch (err) {
    logForDebugging(`[settings] subscriber failed: ${errorMessage(err)}`, {
      level: 'warn',
    })
  }
}

function doesSessionMatchPath(
  session: Session,
  source: SettingSource,
  normalizedPath: string,
): boolean {
  try {
    return runWithSession(session, () => {
      if (isDisklessActive()) return false
      if (source === 'policySettings') return true
      const p = getSettingsFilePathForSource(source)
      return p !== undefined && platformPath.normalize(p) === normalizedPath
    })
  } catch {
    return false
  }
}

/**
 * Official 2.1.326 (#20) `jin`: mid-session settings file error notice emitted
 * when a settings file is saved with an error during a running session.
 */
export type SettingsFileErrorNotice = {
  key: string
  source: SettingSource
  file: string
  fileName: string
  message: string
  cleared?: boolean
}

type SettingsFileErrorNoticeHostState = {
  notices: Signal<[notice: SettingsFileErrorNotice]>
  activeErrors: Map<string, SettingsFileErrorNotice>
  subscriberCount: number
}

const settingsFileErrorNoticeHostSlot =
  new HostSlot<SettingsFileErrorNoticeHostState>(() => ({
    notices: createSignal<[notice: SettingsFileErrorNotice]>(),
    activeErrors: new Map(),
    subscriberCount: 0,
  }))

/**
 * Process-wide weak set of isolated ALS root sessions subscribed to mid-session
 * settings error notices so process-wide chokidar / outside-ALS checks fan out
 * into every live subscribed host inside its own ALS context.
 */
const subscribedErrorNoticeHosts = new Set<WeakRef<Session>>()

function pruneDeadSubscribedErrorNoticeHosts(): void {
  for (const ref of subscribedErrorNoticeHosts) {
    const session = ref.deref()
    if (session === undefined) {
      subscribedErrorNoticeHosts.delete(ref)
      continue
    }
    const hostState = settingsFileErrorNoticeHostSlot.peek(session.host)
    if (!hostState || hostState.subscriberCount <= 0) {
      subscribedErrorNoticeHosts.delete(ref)
    }
  }
}

function collectSubscribedIsolatedRootSessions(): Session[] {
  const seenHosts = new Set<SessionHost>()
  const sessions: Session[] = []
  for (const ref of subscribedErrorNoticeHosts) {
    const session = ref.deref()
    if (session === undefined) {
      subscribedErrorNoticeHosts.delete(ref)
      continue
    }
    const hostState = settingsFileErrorNoticeHostSlot.peek(session.host)
    if (!hostState || hostState.subscriberCount <= 0) {
      subscribedErrorNoticeHosts.delete(ref)
      continue
    }
    if (!seenHosts.has(session.host)) {
      seenHosts.add(session.host)
      sessions.push(session)
    }
  }
  return sessions
}

function getSettingsFileErrorNoticeHostState(): SettingsFileErrorNoticeHostState {
  return settingsFileErrorNoticeHostSlot.of(getBootstrapSessionHost())
}

function isBlockingSettingsLoadError(err: ValidationError): boolean {
  if (err.severity === 'warning') return false
  if (err.message.includes('could not be read')) return false
  return true
}

function displayNameForSettingsFile(filePath: string): string {
  const base = platformPath.basename(filePath)
  const parent = platformPath.basename(platformPath.dirname(filePath))
  if (parent === '.claude' || parent === 'managed-settings.d') {
    return `${parent}/${base}`
  }
  return base || filePath
}

function checkMidSessionSettingsFileErrorsForCurrentHost(
  source: SettingSource,
  errors?: ValidationError[],
): SettingsFileErrorNotice[] {
  const {
    activeErrors: activeMidSessionSettingsErrors,
    notices: settingsFileErrorNotices,
  } = getSettingsFileErrorNoticeHostState()
  const currentErrors = errors ?? getSettingsWithErrors().errors
  const blockingFiles = new Set<string>()
  for (const err of currentErrors) {
    if (!isBlockingSettingsLoadError(err)) continue
    if (!err.file) continue
    const errSource = getSourceForPath(err.file)
    if (errSource && errSource !== source) continue
    blockingFiles.add(err.file)
  }

  const emitted: SettingsFileErrorNotice[] = []

  // Clear previously active notices for this source that are now fixed
  for (const [key, prev] of [...activeMidSessionSettingsErrors.entries()]) {
    if (prev.source !== source) continue
    if (!blockingFiles.has(prev.file)) {
      activeMidSessionSettingsErrors.delete(key)
      const clearedNotice: SettingsFileErrorNotice = { ...prev, cleared: true }
      emitted.push(clearedNotice)
      settingsFileErrorNotices.emit(clearedNotice)
    }
  }

  // Emit notices for newly errored files
  for (const file of blockingFiles) {
    const fileName = displayNameForSettingsFile(file)
    const key = `settings-file-skipped-${source}:${file}`
    if (activeMidSessionSettingsErrors.has(key)) continue
    const notice: SettingsFileErrorNotice = {
      key,
      source,
      file,
      fileName,
      message: `${fileName} has an error and didn't load · run claude doctor`,
    }
    activeMidSessionSettingsErrors.set(key, notice)
    logForDebugging(`[settings] ${notice.message}`, { level: 'warn' })
    emitted.push(notice)
    settingsFileErrorNotices.emit(notice)
  }

  return emitted
}

function fanOutMidSessionSettingsFileErrors(
  source: SettingSource,
  errors?: ValidationError[],
): SettingsFileErrorNotice[] {
  const currentHost = getBootstrapSessionHost()
  const visitedHosts = new Set<SessionHost>([currentHost])
  const emitted = checkMidSessionSettingsFileErrorsForCurrentHost(
    source,
    errors,
  )
  for (const rootSession of collectSubscribedIsolatedRootSessions()) {
    if (visitedHosts.has(rootSession.host)) continue
    visitedHosts.add(rootSession.host)
    try {
      runWithSession(rootSession, () => {
        checkMidSessionSettingsFileErrorsForCurrentHost(source, errors)
      })
    } catch (err) {
      logForDebugging(
        `[settings] mid-session error check failed for isolated host: ${errorMessage(err)}`,
        { level: 'warn' },
      )
    }
  }
  if (hasActiveSessionAls()) {
    exitSessionContext(() => {
      const defaultHost = getBootstrapSessionHost()
      if (visitedHosts.has(defaultHost)) return
      visitedHosts.add(defaultHost)
      const defaultState = settingsFileErrorNoticeHostSlot.peek(defaultHost)
      if (
        defaultState &&
        (defaultState.subscriberCount > 0 || defaultState.activeErrors.size > 0)
      ) {
        try {
          checkMidSessionSettingsFileErrorsForCurrentHost(source, errors)
        } catch (err) {
          logForDebugging(
            `[settings] mid-session error check failed for default host: ${errorMessage(err)}`,
            { level: 'warn' },
          )
        }
      }
    })
  }
  return emitted
}

/**
 * Official 2.1.326 (#20): inspect current settings errors after a mid-session
 * reload for `source`. Emits a warning naming each file that newly failed to
 * load, and clears notices for files that recovered.
 *
 * When fired outside ALS (e.g. from the process-wide chokidar watcher), fans
 * out into every live isolated host subscribed via
 * `subscribeSettingsFileErrorNotices()` inside its own root session context.
 */
export function checkMidSessionSettingsFileErrors(
  source: SettingSource,
  errors?: ValidationError[],
): SettingsFileErrorNotice[] {
  if (!hasActiveSessionAls()) {
    return fanOutMidSessionSettingsFileErrors(source, errors)
  }
  return checkMidSessionSettingsFileErrorsForCurrentHost(source, errors)
}

export function subscribeSettingsFileErrorNotices(
  listener: (notice: SettingsFileErrorNotice) => void,
): () => void {
  const hostState = getSettingsFileErrorNoticeHostState()
  const unsub = hostState.notices.subscribe(listener)
  hostState.subscriberCount++
  let sessionRef: WeakRef<Session> | undefined
  if (hasActiveSessionAls()) {
    const rootSession = getBootstrapSession().root
    sessionRef = new WeakRef(rootSession)
    if (subscribedErrorNoticeHosts.size > 64) {
      pruneDeadSubscribedErrorNoticeHosts()
    }
    subscribedErrorNoticeHosts.add(sessionRef)
  }
  let unsubscribed = false
  return () => {
    if (unsubscribed) return
    unsubscribed = true
    unsub()
    hostState.subscriberCount = Math.max(0, hostState.subscriberCount - 1)
    if (sessionRef !== undefined) {
      subscribedErrorNoticeHosts.delete(sessionRef)
    }
  }
}

export function getActiveSettingsFileErrorNotices(): SettingsFileErrorNotice[] {
  return [...getSettingsFileErrorNoticeHostState().activeErrors.values()]
}

type TimingOverrides = {
  stabilityThreshold?: number
  pollInterval?: number
  deletionGrace?: number
  watchPollInterval?: number
  mdmPollInterval?: number
  fsWatchProbe?: () => Promise<FileWatchVerdict>
}
let testOverrides: TimingOverrides | null = null

type WatchTargets = {
  dirs: string[]
  settingsFiles: Set<string>
  pendingDirs: Set<string>
  dropInDir: string | null
  realpathToCanonical: Map<string, string>
  sourceByPath: Map<string, SettingSource>
}

function stabilityThreshold(): number {
  return testOverrides?.stabilityThreshold ?? FILE_STABILITY_THRESHOLD_MS
}
function watchPollInterval(): number {
  return testOverrides?.watchPollInterval ?? WATCH_POLL_INTERVAL_MS
}
function deletionGrace(): number {
  const grace = testOverrides?.deletionGrace ?? DELETION_GRACE_MS
  return polling
    ? Math.max(grace, watchPollInterval() + stabilityThreshold() + 200)
    : grace
}
function closeWatcher(previous: FSWatcher): void {
  const closing = previous.close().catch(() => {})
  closingWatchers.add(closing)
  void closing.finally(() => closingWatchers.delete(closing))
}
function closeCreationWatchers(): void {
  if (directoryCheckTimer) clearInterval(directoryCheckTimer)
  directoryCheckTimer = undefined
  if (policySymlinkPollTimer) clearInterval(policySymlinkPollTimer)
  policySymlinkPollTimer = undefined
  for (const w of creationWatchers.values()) w.close()
  creationWatchers.clear()
  for (const w of symlinkTargetWatchers.values()) w.close()
  symlinkTargetWatchers.clear()
}

/**
 * Gold 334 `qe` `Z` map (#292): build the map of symlink-target-only
 * directories (such as `/nix/store` under Nix / home-manager) to the exact
 * filename(s) we care about inside them, so the watcher never enumerates or
 * stats unrelated entries in huge, busy folders.
 */
export function buildSymlinkTargetWatchedNames(
  dirs: readonly string[],
  settingsFiles: ReadonlySet<string>,
  symlinkMap: ReadonlyMap<string, string>,
): Map<string, string[]> {
  const watchedNamesByDir = new Map<string, string[]>()
  for (const resolvedTarget of symlinkMap.keys()) {
    watchedNamesByDir.set(
      platformPath.normalize(platformPath.dirname(resolvedTarget)),
      [],
    )
  }
  for (const p of [...settingsFiles, ...dirs]) {
    const dir = platformPath.normalize(platformPath.dirname(p))
    const list = watchedNamesByDir.get(dir)
    if (list) {
      const base = platformPath.basename(p)
      if (!list.includes(base)) {
        list.push(base)
      }
    }
  }
  for (const f of settingsFiles) {
    if (!symlinkMap.has(f)) {
      watchedNamesByDir.delete(platformPath.normalize(platformPath.dirname(f)))
    }
  }
  return watchedNamesByDir
}

const SYMLINK_NULL_FILENAME_THROTTLE_MS = 1000

/**
 * Gold 334 #292 (`R` + `namesToWatch`): attach a filtered `fs.watch` on a
 * symlink-target-only directory (e.g. `/nix/store`) that ignores all unrelated
 * filenames in O(1) without ever calling `readdir`.
 */
function watchSymlinkTargetDirectoryFiltered(
  dir: string,
  names: readonly string[],
  onTargetEvent: (fullPath: string) => void,
): void {
  if (symlinkTargetWatchers.has(dir) || names.length === 0) return
  const allowed = new Set(names)
  let nullThrottleTimer: ReturnType<typeof setTimeout> | undefined
  let nullPending = false
  const emitAll = () => {
    for (const name of allowed) {
      onTargetEvent(platformPath.join(dir, name))
    }
  }
  const triggerThrottled = () => {
    if (nullThrottleTimer) {
      nullPending = true
      return
    }
    emitAll()
    nullThrottleTimer = setTimeout(() => {
      nullThrottleTimer = undefined
      if (nullPending) {
        nullPending = false
        triggerThrottled()
      }
    }, SYMLINK_NULL_FILENAME_THROTTLE_MS)
    nullThrottleTimer.unref()
  }
  try {
    const w: DirectoryWatcher = watchDirectory(dir, (_event, filename) => {
      if (filename === null) {
        triggerThrottled()
        return
      }
      if (!allowed.has(filename)) {
        return
      }
      onTargetEvent(platformPath.join(dir, filename))
    })
    w.on('error', err => {
      logForDebugging(
        `[settings] symlink target watcher error on ${dir}: ${errorMessage(err)}`,
        { level: 'warn' },
      )
      // Official 2.1.333 #222: close failing watcher (Windows deleted folder spin)
      const code = getErrnoCode(err)
      if (
        process.platform === 'win32' ||
        code === 'ENOENT' ||
        code === 'EPERM' ||
        code === 'ENOTDIR'
      ) {
        const entry = symlinkTargetWatchers.get(dir)
        symlinkTargetWatchers.delete(dir)
        entry?.close()
      }
      handleNativeWatchError(err)
    })
    symlinkTargetWatchers.set(dir, {
      close() {
        if (nullThrottleTimer) clearTimeout(nullThrottleTimer)
        nullThrottleTimer = undefined
        w.close()
      },
    })
  } catch (err) {
    logForDebugging(
      `[settings] cannot watch symlink target directory ${dir}: ${errorMessage(err)}`,
      { level: 'warn' },
    )
    handleNativeWatchError(err)
  }
}

/**
 * Gold 334 `Wt` (#292): when `policySettings` is a symlink (e.g. into
 * `/nix/store`), poll its `realpath` so symlink retargeting is detected even
 * without watching the entire store directory.
 */
function startPolicySymlinkRetargetPoll(lifecycle: number): void {
  const policyPath = getSettingsFilePathForSource('policySettings')
  if (!policyPath || policySymlinkPollTimer) return
  const normalizedPolicy = platformPath.normalize(policyPath)
  let currentResolved: string | undefined
  for (const [resolved, canonical] of realpathToCanonical) {
    if (canonical === normalizedPolicy) {
      currentResolved = resolved
      break
    }
  }
  if (currentResolved === undefined) return
  let checking = false
  policySymlinkPollTimer = setInterval(() => {
    if (checking || disposed || lifecycle !== lifecycleGeneration) return
    checking = true
    void realpath(normalizedPolicy)
      .catch(err =>
        getErrnoCode(err) === 'ENOENT' ? undefined : currentResolved,
      )
      .then(next => {
        if (
          disposed ||
          lifecycle !== lifecycleGeneration ||
          next === currentResolved
        ) {
          return
        }
        currentResolved = next
        if (next === undefined) {
          handleDelete(normalizedPolicy)
        }
        appearedDirs.add(platformPath.dirname(normalizedPolicy))
        void rebuildWatchTargets()
      })
      .finally(() => {
        checking = false
      })
  }, watchPollInterval())
  policySymlinkPollTimer.unref()
}

const WATCH_REPLACE_MAX_RETRIES = 3
const WATCH_REPLACE_RETRY_DELAY_MS = 50

/**
 * Gold 334 #474 (`#P` retry loop `ct = 3`): retry transient `ENOENT` when a
 * settings file is being atomically replaced just as Claude Code begins
 * watching it.
 */
export async function statWithReplaceRetry(
  filePath: string,
  retries: number = WATCH_REPLACE_MAX_RETRIES,
  delayMs: number = WATCH_REPLACE_RETRY_DELAY_MS,
): Promise<Stats | null> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await stat(filePath)
    } catch (err) {
      const code = getErrnoCode(err)
      if (code === 'ENOENT' && attempt < retries) {
        await new Promise(resolve => setTimeout(resolve, delayMs))
        continue
      }
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return null
      }
      throw err
    }
  }
  return null
}

/** Official dVr.si — retarget, preserve directories discovered during rehome,
 * and backfill edits made before the replacement watcher's ready event. */
function attachWatchTargets(targets: WatchTargets, generation: number): void {
  exitSessionContext(() => {
    if (disposed || generation !== watchGeneration) return
    const lifecycle = lifecycleGeneration
    const { dirs, settingsFiles, dropInDir } = targets
    realpathToCanonical = targets.realpathToCanonical
    sourceByPath.clear()
    for (const [path, source] of targets.sourceByPath) {
      sourceByPath.set(path, source)
    }
    activeSettingsFiles = new Set(settingsFiles)
    activeWatchedDirs = new Set(dirs)
    for (const dir of pendingDirs) {
      if (!targets.pendingDirs.has(dir)) appearedDirs.add(dir)
    }
    pendingDirs = targets.pendingDirs
    watchStartedAt ??= Date.now()
    const previous = watcher
    watcher = null
    if (previous) closeWatcher(previous)
    resolveReady?.()
    resolveReady = undefined
    closeCreationWatchers()
    for (const dir of pendingDirs) watchForDirectory(dir)
    if (dirs.length === 0) {
      void catchUp(settingsFiles, Promise.resolve(), generation, lifecycle)
      if (!polling && pendingDirs.size > 0) probeNativeWatcher(lifecycle)
      return
    }
    const usesPolling = polling
    const symlinkTargetNamesByDir = buildSymlinkTargetWatchedNames(
      dirs,
      settingsFiles,
      realpathToCanonical,
    )
    // Gold 334 #292: never hand a symlink-target-only directory (such as
    // `/nix/store`) to chokidar as a watched directory, which would readdir
    // and lstat tens of thousands of unrelated entries on every store write.
    const chokidarTargets: string[] = []
    for (const dir of dirs) {
      const normalizedDir = platformPath.normalize(dir)
      if (shouldSkipTccSubdirForCurrentWatch(normalizedDir)) {
        continue
      }
      if (shouldSkipRecursiveHomeWatch(normalizedDir)) {
        for (const f of settingsFiles) {
          if (platformPath.dirname(f) === normalizedDir) {
            chokidarTargets.push(f)
          }
        }
        continue
      }
      const narrowNames = symlinkTargetNamesByDir.get(normalizedDir)
      if (narrowNames && narrowNames.length > 0) {
        if (usesPolling) {
          for (const name of narrowNames) {
            chokidarTargets.push(platformPath.join(normalizedDir, name))
          }
        }
        continue
      }
      chokidarTargets.push(dir)
    }
    logForDebugging(
      `Watching for changes in setting files ${[...settingsFiles].join(', ')}...${dropInDir ? ` and drop-in directory ${dropInDir}` : ''}${usesPolling ? ` (polling every ${watchPollInterval()}ms)` : ''}`,
    )
    const current = chokidar.watch(chokidarTargets, {
      persistent: true,
      ignoreInitial: true,
      depth: 0,
      awaitWriteFinish: {
        stabilityThreshold: stabilityThreshold(),
        pollInterval:
          testOverrides?.pollInterval ?? FILE_STABILITY_POLL_INTERVAL_MS,
      },
      ignored: (path, stats) => {
        if (shouldSkipTccSubdirForCurrentWatch(path)) return true
        if (stats && !stats.isFile() && !stats.isDirectory()) return true
        if (path.split(/[/\\]/).some(dir => dir === '.git')) return true
        if (!stats || stats.isDirectory()) return false
        const normalized = platformPath.normalize(path)
        if (activeSettingsFiles.has(normalized)) return false
        if (
          dropInDir &&
          platformPath.dirname(normalized) === dropInDir &&
          normalized.endsWith('.json')
        )
          return false
        return true
      },
      ignorePermissionErrors: true,
      ...(usesPolling
        ? {
            usePolling: true,
            interval: watchPollInterval(),
            binaryInterval: watchPollInterval(),
          }
        : { usePolling: false }),
      atomic: true,
    })
    watcher = current
    const ready = new Promise<void>(resolve => {
      resolveReady = resolve
      current.once('ready', resolve)
    })
    const isCurrent = () => !disposed && generation === watchGeneration
    if (!usesPolling) {
      for (const [targetDir, names] of symlinkTargetNamesByDir) {
        watchSymlinkTargetDirectoryFiltered(targetDir, names, fullPath => {
          if (!isCurrent()) return
          handleChange(fullPath)
        })
      }
    }
    const wrapWatchReport =
      (handler: (path: string) => void) =>
      (path: string, fileStats?: Stats): void => {
        if (!isCurrent()) return
        const canonical = canonicalPath(path)
        const prevStats = lastWatchStats.get(canonical)
        if (fileStats) lastWatchStats.set(canonical, fileStats)
        // Gold 334 #474: if the file's inode changed (atomic replace), re-watch
        // its path so we never stay pinned to an unlinked inode.
        if (
          prevStats &&
          fileStats &&
          prevStats.ino !== fileStats.ino &&
          !usesPolling
        ) {
          current.add(path)
        }
        const handled = firstReadHandledStats.get(canonical)
        firstReadHandledStats.delete(canonical)
        if (handled && fileStats && sameFileStat(fileStats, handled)) {
          logForDebugging(
            `Ignored a watch report of ${canonical}: the first-read check already dealt with this version`,
          )
          return
        }
        handler(path)
      }
    current.on('change', wrapWatchReport(handleChange))
    current.on('unlink', path => {
      if (!isCurrent()) return
      // FSEvents may stop observing the old inode after unlink/atomic save.
      if (process.platform === 'darwin') current.add(platformPath.dirname(path))
      handleDelete(path)
    })
    current.on('unlinkDir', path => {
      if (!isCurrent()) return
      if (activeSettingsFiles.has(platformPath.normalize(path))) {
        handleDelete(path)
      }
    })
    current.on('add', wrapWatchReport(handleAdd))
    current.on('error', (err: unknown) => {
      if (!isCurrent()) return
      logForDebugging(`[settings] watcher error: ${errorMessage(err)}`, {
        level: 'warn',
      })
      if (!usesPolling) handleNativeWatchError(err)
    })
    void catchUp(settingsFiles, ready, generation, lifecycle)
    startPolicySymlinkRetargetPoll(lifecycle)
    if (!usesPolling) probeNativeWatcher(lifecycle)
  })
}

/** Official tc/ii/Nr: a silent or refused native watcher must fall back. */
function probeNativeWatcher(lifecycle: number): void {
  if (probing || polling || disposed) return
  probing = true
  void (testOverrides?.fsWatchProbe ?? probeNativeFileWatching)()
    .then(verdict => {
      if (disposed || lifecycle !== lifecycleGeneration) return
      probing = false
      if (verdict === 'silent' || verdict === 'refused') {
        switchToPolling(`fs_watch_${verdict}`)
      }
    })
    .catch(err => {
      if (disposed || lifecycle !== lifecycleGeneration) return
      probing = false
      logForDebugging(`[settings] watcher probe error: ${errorMessage(err)}`, {
        level: 'warn',
      })
    })
}
function handleNativeWatchError(err: unknown): void {
  if (!err || typeof err !== 'object') return
  const { code, syscall } = err as { code?: unknown; syscall?: unknown }
  if (
    (code === 'EMFILE' || code === 'ENFILE' || code === 'ENOSPC') &&
    (syscall === undefined || syscall === 'watch')
  )
    switchToPolling(`fs_watch_refused_late_${code.toLowerCase()}`)
}
function switchToPolling(reason: string): void {
  if (polling || disposed) return
  polling = true
  catchUpSince = (watchStartedAt ?? Date.now()) - 2000
  logForDebugging(
    `[settings] native file watching is not delivering events on this host (${reason}); polling settings files every ${watchPollInterval()}ms instead`,
    { level: 'warn' },
  )
  void rebuildWatchTargets()
}

function sameFileStat(
  a: FirstReadStatSnapshot | Stats,
  b: FirstReadStatSnapshot | Stats,
): boolean {
  return (
    a.mtimeMs === b.mtimeMs &&
    a.size === b.size &&
    (a.ino === undefined || b.ino === undefined || a.ino === b.ino)
  )
}

/** Official `gt`: detect edits to settings files between first-read and watcher ready. */
async function checkChangedBeforeWatchLive(
  filePath: string,
): Promise<Stats | null> {
  if (!hasFirstReadStat(filePath)) return null
  const ownWrite = getOwnWriteBeforeFirstCheck(filePath)
  try {
    // Gold 334 #474: retry transient ENOENT when the file is being atomically
    // replaced right as Claude Code begins watching it.
    const currentStat = await statWithReplaceRetry(filePath)
    if (currentStat === null) return null
    const firstStat = getFirstReadStat(filePath)
    if (
      firstStat === undefined ||
      (firstStat !== null && sameFileStat(currentStat, firstStat))
    ) {
      return null
    }
    if (ownWrite !== undefined) {
      const hash = await readSettingsHashForEchoCheck(filePath)
      if (hash === ownWrite.contentHash) {
        return null
      }
    }
    return currentStat
  } catch (err) {
    const code = getErrnoCode(err)
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      logForDebugging(
        `Could not check whether settings file ${filePath} changed before its watch was live: ${code ?? errorMessage(err)}`,
      )
    }
    return null
  }
}

/** Official ai/sc — wait for quiet files before replaying missed changes. */
async function catchUp(
  files: Set<string>,
  ready: Promise<void>,
  generation: number,
  lifecycle: number,
): Promise<void> {
  if (
    appearedDirs.size === 0 &&
    catchUpSince === undefined &&
    firstReadsChecked
  )
    return
  await ready
  if (
    disposed ||
    generation !== watchGeneration ||
    lifecycle !== lifecycleGeneration
  )
    return
  // A replacement watcher may supersede this one before ready. Only the
  // current generation may consume pending catch-up work.
  const appeared = new Set(appearedDirs)
  const since = catchUpSince
  const checkFirstReads = !firstReadsChecked
  if (checkFirstReads) firstReadsChecked = true
  const candidates = new Set(files)
  const dropInDir = platformPath.normalize(getManagedSettingsDropInDir())
  if (appeared.has(dropInDir) || since !== undefined) {
    // Drop-ins have dynamic names. The pre-watch snapshot can be empty even
    // though files arrive before ready and are suppressed by ignoreInitial.
    // Enumerate again only after the replacement watcher has finished scanning.
    try {
      for (const name of await readdir(dropInDir)) {
        if (name.endsWith('.json'))
          candidates.add(platformPath.join(dropInDir, name))
      }
    } catch {
      // The directory can disappear again while the watcher is starting.
    }
  }
  await Promise.all(
    [...candidates].map(async path => {
      const fromAppearedDir = appeared.has(platformPath.dirname(path))
      const preWatchStat = checkFirstReads
        ? await checkChangedBeforeWatchLive(path)
        : null
      if (!fromAppearedDir && since === undefined && preWatchStat === null) {
        return
      }
      try {
        let before = preWatchStat ?? (await statWithReplaceRetry(path))
        if (!before) return
        while (!disposed && generation === watchGeneration) {
          await new Promise(resolve =>
            setTimeout(resolve, stabilityThreshold()),
          )
          const after = await statWithReplaceRetry(path)
          if (!after) return
          if (
            disposed ||
            generation !== watchGeneration ||
            lifecycle !== lifecycleGeneration
          )
            return
          if (
            before.size === after.size &&
            before.mtimeMs === after.mtimeMs &&
            before.ino === after.ino
          ) {
            if (!after.isFile()) return
            const lastWatched = lastWatchStats.get(path)
            if (
              preWatchStat !== null &&
              !fromAppearedDir &&
              since === undefined &&
              lastWatched !== undefined &&
              sameFileStat(lastWatched, after)
            ) {
              return
            }
            if (
              fromAppearedDir ||
              preWatchStat !== null ||
              (since !== undefined && after.mtimeMs >= since)
            ) {
              if (preWatchStat !== null) {
                logForDebugging(
                  `Settings file ${path} changed before its watch was live`,
                )
                firstReadHandledStats.set(path, after)
                // Gold 334 #474: ensure watcher is attached to the new inode
                // (and parent dir on macOS) if the file was atomically replaced
                // while watching started.
                if (watcher && !polling) {
                  watcher.add(path)
                  if (process.platform === 'darwin') {
                    watcher.add(platformPath.dirname(path))
                  }
                }
              }
              handleChange(path)
            }
            return
          }
          before = after
        }
      } catch {
        // The file may disappear while waiting for stability.
      }
    }),
  )
  if (checkFirstReads) {
    forgetFirstReads()
  }
  if (
    !disposed &&
    generation === watchGeneration &&
    lifecycle === lifecycleGeneration
  ) {
    for (const dir of appeared) appearedDirs.delete(dir)
    if (catchUpSince === since) catchUpSince = undefined
  }
}

function watchForDirectory(dir: string): void {
  exitSessionContext(() => {
    // The private-file probe cannot attest delivery on every watched parent.
    // If a creation event is missed after the immediate absence check, native
    // mode otherwise has no way to discover this directory for the whole session.
    // Keep one unref'd recovery timer only while directories are pending.
    if (!directoryCheckTimer) {
      directoryCheckTimer = setInterval(() => {
        for (const pending of pendingDirs) void checkDirectory(pending)
      }, watchPollInterval())
      directoryCheckTimer.unref()
    }
    if (!polling) {
      const parent = platformPath.dirname(dir)
      if (
        shouldSkipTccSubdirForCurrentWatch(dir) ||
        shouldSkipRecursiveHomeWatch(parent)
      ) {
        return
      }
      if (!creationWatchers.has(parent)) {
        try {
          let nullThrottleTimer: ReturnType<typeof setTimeout> | undefined
          let nullPending = false
          const checkPendingForParent = () => {
            for (const pending of pendingDirs) {
              if (platformPath.dirname(pending) === parent) {
                void checkDirectory(pending)
              }
            }
          }
          const triggerNullThrottled = () => {
            if (nullThrottleTimer) {
              nullPending = true
              return
            }
            checkPendingForParent()
            nullThrottleTimer = setTimeout(() => {
              nullThrottleTimer = undefined
              if (nullPending && !disposed) {
                nullPending = false
                triggerNullThrottled()
              }
            }, SYMLINK_NULL_FILENAME_THROTTLE_MS)
            nullThrottleTimer.unref()
          }
          const w: DirectoryWatcher = watchDirectory(parent, (event, name) => {
            if (name === null) {
              // Official 2.1.333 #222: on Windows, deleted watched folder can
              // fire rename+null continuously; close if the parent is gone.
              if (process.platform === 'win32' && event === 'rename') {
                void stat(parent).catch(statErr => {
                  if (getErrnoCode(statErr) === 'ENOENT') {
                    const existing = creationWatchers.get(parent)
                    creationWatchers.delete(parent)
                    existing?.close()
                  }
                })
                return
              }
              // Official 2.1.333 #202/#277: throttle null-filename bursts.
              triggerNullThrottled()
              return
            }
            for (const pending of pendingDirs) {
              if (
                platformPath.dirname(pending) === parent &&
                name === platformPath.basename(pending)
              ) {
                void checkDirectory(pending)
              }
            }
          })
          const handle = {
            close() {
              if (nullThrottleTimer) clearTimeout(nullThrottleTimer)
              nullThrottleTimer = undefined
              w.close()
            },
          }
          w.on('error', err => {
            logForDebugging(
              `[settings] creation watcher error: ${errorMessage(err)}`,
              { level: 'warn' },
            )
            // Official 2.1.333 #222: close broken creation watcher on Windows / deleted dir
            const code = getErrnoCode(err)
            if (
              process.platform === 'win32' ||
              code === 'ENOENT' ||
              code === 'EPERM' ||
              code === 'ENOTDIR'
            ) {
              if (creationWatchers.get(parent) === handle) {
                creationWatchers.delete(parent)
              }
              handle.close()
            }
            handleNativeWatchError(err)
          })
          creationWatchers.set(parent, handle)
        } catch (err) {
          logForDebugging(
            `[settings] cannot watch ${parent}: ${errorMessage(err)}`,
            { level: 'warn' },
          )
          handleNativeWatchError(err)
        }
      }
    }
    void checkDirectory(dir)
  })
}
async function checkDirectory(dir: string): Promise<void> {
  const lifecycle = lifecycleGeneration
  try {
    if (!(await stat(dir)).isDirectory()) return
  } catch {
    return
  }
  if (disposed || lifecycle !== lifecycleGeneration || !pendingDirs.delete(dir))
    return
  appearedDirs.add(dir)
  logForDebugging(`Settings directory ${dir} appeared; watching it`)
  await rebuildWatchTargets()
}
async function rebuildWatchTargets(): Promise<void> {
  return exitSessionContext(async () => {
    const generation = ++watchGeneration
    const targets = await getWatchTargets()
    attachWatchTargets(targets, generation)
  })
}

function getProjectSettingsFilesForCwd(
  cwd: string,
): Array<{ path: string; source: 'projectSettings' | 'localSettings' }> {
  const resolved = platformPath.resolve(cwd)
  return [
    {
      path: platformPath.normalize(
        platformPath.join(resolved, '.claude', 'settings.json'),
      ),
      source: 'projectSettings',
    },
    {
      path: platformPath.normalize(
        platformPath.join(resolved, '.claude', 'settings.local.json'),
      ),
      source: 'localSettings',
    },
  ]
}

async function resolveSettingsFileAlias(
  path: string,
  dir: string,
  knownFiles: ReadonlySet<string>,
): Promise<string | null> {
  try {
    const target = platformPath.normalize(await realpath(path))
    const realDir = await realpath(dir)
    if (
      target === path ||
      platformPath.join(realDir, platformPath.basename(path)) === target
    ) {
      return null
    }
    const targetDir = platformPath.dirname(target)
    const alias =
      targetDir === realDir
        ? platformPath.join(dir, platformPath.basename(target))
        : target
    if (knownFiles.has(alias)) return null
    return alias
  } catch {
    /* Missing files have no symlink target yet. */
    return null
  }
}

function isDirStillReferenced(dir: string): boolean {
  const normalizedDropIn = platformPath.normalize(getManagedSettingsDropInDir())
  if (dir === normalizedDropIn) return true
  for (const file of activeSettingsFiles) {
    if (platformPath.dirname(file) === dir) return true
  }
  for (const file of sourceByPath.keys()) {
    if (platformPath.dirname(file) === dir) return true
  }
  return false
}

function decrementWatchedProjectCwd(cwd: string): void {
  const prev = watchedProjectCwdCounts.get(cwd)
  if (prev === undefined) return
  if (prev > 1) {
    watchedProjectCwdCounts.set(cwd, prev - 1)
    return
  }
  watchedProjectCwdCounts.delete(cwd)
  const entries = getProjectSettingsFilesForCwd(cwd)
  const dirsToCheck = new Set<string>()
  for (const { path } of entries) {
    activeSettingsFiles.delete(path)
    sourceByPath.delete(path)
    dirsToCheck.add(platformPath.dirname(path))
    for (const [alias, target] of [...realpathToCanonical.entries()]) {
      if (target === path) {
        realpathToCanonical.delete(alias)
        activeSettingsFiles.delete(alias)
        dirsToCheck.add(platformPath.dirname(alias))
      }
    }
  }
  for (const dir of dirsToCheck) {
    if (isDirStillReferenced(dir)) continue
    pendingDirs.delete(dir)
    appearedDirs.delete(dir)
    if (activeWatchedDirs.delete(dir) && watcher) {
      exitSessionContext(() => {
        void watcher?.unwatch(dir)
      })
    }
  }
}

function releaseWatchedProjectCwdsForHost(
  hostState: HostWatchedProjectCwdsState,
): void {
  hostState.unregisterCleanup = undefined
  if (hostState.cwds.size === 0) return
  const cwds = [...hostState.cwds]
  hostState.cwds.clear()
  for (const cwd of cwds) {
    decrementWatchedProjectCwd(cwd)
  }
}

export function getWatchedProjectCwdRefCountForTests(cwd: string): number {
  return watchedProjectCwdCounts.get(platformPath.resolve(cwd)) ?? 0
}

export async function ensureProjectWatchedForCurrentHost(): Promise<void> {
  if (isDisklessActive() || getIsRemoteMode() || !initialized || disposed)
    return
  const cwd = platformPath.resolve(getOriginalCwd())
  const hostState = hostWatchedProjectCwdsSlot.of(getBootstrapSessionHost())
  if (hostState.cwds.has(cwd)) return
  hostState.cwds.add(cwd)
  const prevCount = watchedProjectCwdCounts.get(cwd) ?? 0
  watchedProjectCwdCounts.set(cwd, prevCount + 1)
  if (!hostState.unregisterCleanup) {
    if (activeHostWatchedStates.size > 64) {
      for (const ref of activeHostWatchedStates) {
        if (ref.deref() === undefined) activeHostWatchedStates.delete(ref)
      }
    }
    activeHostWatchedStates.add(new WeakRef(hostState))
    hostState.unregisterCleanup = registerCleanup(() => {
      releaseWatchedProjectCwdsForHost(hostState)
    })
  }
  if (prevCount > 0) return

  const lifecycle = lifecycleGeneration
  const entries = getProjectSettingsFilesForCwd(cwd)
  const dirsToAdd: string[] = []
  const newlyAddedFiles: string[] = []

  for (const { path, source } of entries) {
    if (!sourceByPath.has(path)) {
      sourceByPath.set(path, source)
    }
    const dir = platformPath.dirname(path)
    let dirExists = false
    try {
      dirExists = (await stat(dir)).isDirectory()
    } catch {
      dirExists = false
    }
    if (disposed || lifecycle !== lifecycleGeneration) return

    if (dirExists) {
      activeSettingsFiles.add(path)
      newlyAddedFiles.push(path)
      if (!activeWatchedDirs.has(dir)) {
        activeWatchedDirs.add(dir)
        dirsToAdd.push(dir)
      }
    } else if (!pendingDirs.has(dir)) {
      try {
        if ((await stat(platformPath.dirname(dir))).isDirectory()) {
          if (disposed || lifecycle !== lifecycleGeneration) return
          pendingDirs.add(dir)
          watchForDirectory(dir)
        }
      } catch {
        /* No existing parent to watch. */
      }
    }

    const alias = await resolveSettingsFileAlias(path, dir, activeSettingsFiles)
    if (disposed || lifecycle !== lifecycleGeneration) return
    if (alias) {
      realpathToCanonical.set(alias, path)
      activeSettingsFiles.add(alias)
      newlyAddedFiles.push(alias)
      const aliasDir = platformPath.dirname(alias)
      if (!activeWatchedDirs.has(aliasDir)) {
        activeWatchedDirs.add(aliasDir)
        dirsToAdd.push(aliasDir)
      }
    }
  }

  if (dirsToAdd.length === 0) return

  if (watcher) {
    exitSessionContext(() => {
      watcher?.add(dirsToAdd)
    })
    logForDebugging(
      `Added project settings watch paths for ${cwd}: ${newlyAddedFiles.join(', ')}`,
    )
  } else {
    await rebuildWatchTargets()
  }
}

const runConfigChangeGate: SettingsConfigChangeGate = async (
  source,
  filePath,
) => {
  const runId = markSettingsFileHookBlocked(filePath, true)
  const results = await executeConfigChangeHooks(
    settingSourceToConfigChangeSource(source),
    filePath,
  )
  const blocked = hasBlockingResult(results)
  settleSettingsFileHookBlocked(filePath, runId, blocked)
  return blocked
}

export async function initialize(): Promise<void> {
  if (isDisklessActive() || getIsRemoteMode() || disposed) return
  setConfigChangeGate(runConfigChangeGate)
  if (initialized) {
    await ensureProjectWatchedForCurrentHost()
    return
  }
  initialized = true
  lifecycleGeneration++
  const calledInsideAls = hasActiveSessionAls()
  if (!calledInsideAls) {
    initialWatchedCwd = platformPath.resolve(getOriginalCwd())
    watchedProjectCwdCounts.set(
      initialWatchedCwd,
      (watchedProjectCwdCounts.get(initialWatchedCwd) ?? 0) + 1,
    )
  }
  // Attach process-wide settings watcher disposal to the process-default host's
  // cleanup bag so tearing down an isolated ALS host never kills watching for
  // surviving hosts.
  unregisterCleanup = exitSessionContext(() => registerCleanup(dispose))
  startMdmPolling()
  if (calledInsideAls) {
    // Track the isolated caller's cwd via ref-counted per-host cleanup instead
    // of permanently pinning it to `initialWatchedCwd`, while ensuring the
    // process-wide watcher starts outside ALS.
    const initialWatchGeneration = watchGeneration
    await ensureProjectWatchedForCurrentHost()
    if (watchGeneration === initialWatchGeneration && !disposed) {
      await rebuildWatchTargets()
    }
  } else {
    await rebuildWatchTargets()
  }
}

export async function rehome(): Promise<void> {
  if (isDisklessActive() || !initialized || disposed || getIsRemoteMode())
    return
  if (hasActiveSessionAls()) {
    await ensureProjectWatchedForCurrentHost()
    return
  }
  const nextInitialCwd = platformPath.resolve(getOriginalCwd())
  if (initialWatchedCwd !== nextInitialCwd) {
    if (initialWatchedCwd !== null) {
      decrementWatchedProjectCwd(initialWatchedCwd)
    }
    initialWatchedCwd = nextInitialCwd
    watchedProjectCwdCounts.set(
      nextInitialCwd,
      (watchedProjectCwdCounts.get(nextInitialCwd) ?? 0) + 1,
    )
  }
  for (const [path, timer] of pendingDeletions) {
    if (getSourceForPath(path) === undefined) {
      clearTimeout(timer)
      pendingDeletions.delete(path)
    }
  }
  await rebuildWatchTargets()
}

export async function dispose(): Promise<void> {
  disposed = true
  clearConfigChangeGate(runConfigChangeGate)
  lifecycleGeneration++
  watchGeneration++
  unregisterCleanup?.()
  unregisterCleanup = undefined
  if (mdmTimer) clearInterval(mdmTimer)
  mdmTimer = undefined
  mdmSnapshot = undefined
  for (const timer of pendingDeletions.values()) clearTimeout(timer)
  pendingDeletions.clear()
  closeCreationWatchers()
  pendingDirs.clear()
  appearedDirs.clear()
  realpathToCanonical.clear()
  initialWatchedCwd = null
  watchedProjectCwdCounts.clear()
  for (const ref of activeHostWatchedStates) {
    const hostState = ref.deref()
    if (hostState) {
      hostState.unregisterCleanup?.()
      hostState.unregisterCleanup = undefined
      hostState.cwds.clear()
    }
  }
  activeHostWatchedStates.clear()
  sourceByPath.clear()
  activeSettingsFiles.clear()
  activeWatchedDirs.clear()
  firstReadsChecked = false
  firstReadHandledStats.clear()
  lastWatchStats.clear()
  resolveReady?.()
  resolveReady = undefined
  clearInternalWrites()
  settingsChangedSubscribers.clear()
  const previous = watcher
  watcher = null
  if (previous) closeWatcher(previous)
  await Promise.all(closingWatchers)
}

export function subscribe(listener: SettingsChangedListener): () => void {
  if (settingsChangedSubscribers.size > 64) {
    pruneDeadSettingsChangedSubscribers()
  }
  const hostRef = new WeakRef(getBootstrapSessionHost())
  let sessionRef: WeakRef<Session> | undefined
  let rootSessionRef: WeakRef<Session> | undefined
  if (hasActiveSessionAls()) {
    const session = getBootstrapSession()
    sessionRef = new WeakRef(session)
    rootSessionRef = new WeakRef(session.root)
  }
  const entry: SettingsChangedSubscriber = {
    listener,
    sessionRef,
    rootSessionRef,
    hostRef,
  }
  settingsChangedSubscribers.add(entry)
  let unsubscribed = false
  return () => {
    if (unsubscribed) return
    unsubscribed = true
    settingsChangedSubscribers.delete(entry)
  }
}

/** Official Zi: watch existing directories even when their settings are absent;
 * watch a missing directory's parent until it appears. */
async function getWatchTargets(): Promise<WatchTargets> {
  const byDir = new Map<string, Set<string>>()
  const dirs = new Set<string>()
  const missing = new Set<string>()
  const aliases = new Map<string, string>()
  const nextSourceByPath = new Map<string, SettingSource>()
  const fileSet = new Set<string>()
  const files: string[] = []
  const addTrackedFile = (path: string, source: SettingSource) => {
    const normalized = platformPath.normalize(path)
    if (!nextSourceByPath.has(normalized)) {
      nextSourceByPath.set(normalized, source)
    }
    if (!fileSet.has(normalized)) {
      fileSet.add(normalized)
      files.push(normalized)
    }
  }
  if (watchedProjectCwdCounts.size === 0) {
    const fallbackCwd = platformPath.resolve(getOriginalCwd())
    initialWatchedCwd = fallbackCwd
    watchedProjectCwdCounts.set(fallbackCwd, 1)
  }
  for (const source of SETTING_SOURCES) {
    if (source === 'flagSettings') continue
    const path = getSettingsFilePathForSource(source)
    if (path) addTrackedFile(path, source)
  }
  for (const cwd of watchedProjectCwdCounts.keys()) {
    for (const entry of getProjectSettingsFilesForCwd(cwd)) {
      addTrackedFile(entry.path, entry.source)
    }
  }
  const addFile = (dir: string, path: string) => {
    if (!byDir.has(dir)) byDir.set(dir, new Set())
    byDir.get(dir)!.add(path)
  }
  for (const path of files) {
    const dir = platformPath.dirname(path)
    addFile(dir, path)
    if (!dirs.has(dir) && !missing.has(dir)) {
      try {
        if ((await stat(dir)).isDirectory()) dirs.add(dir)
      } catch {
        try {
          if ((await stat(platformPath.dirname(dir))).isDirectory())
            missing.add(dir)
        } catch {
          /* No existing parent to watch. */
        }
      }
    }
    const alias = await resolveSettingsFileAlias(path, dir, fileSet)
    if (alias) {
      aliases.set(alias, path)
      addFile(platformPath.dirname(alias), alias)
      dirs.add(platformPath.dirname(alias))
    }
  }
  const settingsFiles = new Set<string>()
  for (const dir of dirs) {
    for (const file of byDir.get(dir) ?? []) settingsFiles.add(file)
  }
  const dropInDir = platformPath.normalize(getManagedSettingsDropInDir())
  let watchedDropIn: string | null = null
  try {
    if ((await stat(dropInDir)).isDirectory()) {
      dirs.add(dropInDir)
      watchedDropIn = dropInDir
      for (const name of await readdir(dropInDir)) {
        if (name.endsWith('.json'))
          settingsFiles.add(platformPath.join(dropInDir, name))
      }
    }
  } catch {
    try {
      if ((await stat(platformPath.dirname(dropInDir))).isDirectory())
        missing.add(dropInDir)
    } catch {
      /* Managed settings may not be installed on this machine. */
    }
  }
  return {
    dirs: [...dirs],
    settingsFiles,
    pendingDirs: missing,
    dropInDir: watchedDropIn,
    realpathToCanonical: aliases,
    sourceByPath: nextSourceByPath,
  }
}

function settingSourceToConfigChangeSource(
  source: SettingSource,
): ConfigChangeSource {
  switch (source) {
    case 'userSettings':
      return 'user_settings'
    case 'projectSettings':
      return 'project_settings'
    case 'localSettings':
      return 'local_settings'
    case 'flagSettings':
    case 'policySettings':
      return 'policy_settings'
  }
}
function canonicalPath(path: string): string {
  const normalized = platformPath.normalize(path)
  return realpathToCanonical.get(normalized) ?? normalized
}
const MAX_SETTINGS_ECHO_BYTES = 2 * 1024 * 1024

/**
 * SEA `Ne(e)` + `SI` + `TKt`: read settings file safely to compare its content
 * hash against what we wrote, guarding against `noFileSeen` / identity swap /
 * oversize files. Returns `'absent'` on ENOENT/ENOTDIR, or `undefined` when
 * unreadable / unvetted / over size cap.
 */
async function readSettingsHashForEchoCheck(
  filePath: string,
): Promise<string | 'absent' | undefined> {
  try {
    const lstatInfo = await lstat(filePath, { bigint: true })
    let targetPath = filePath
    let expectedIdentity:
      | { dev: bigint; ino: bigint; ctimeNs: bigint }
      | undefined
    if (lstatInfo.isSymbolicLink()) {
      targetPath = await realpath(filePath)
      const targetLstat = await lstat(targetPath, { bigint: true })
      if (!targetLstat.isFile()) {
        // noFileSeen: symlink did not land on a regular file
        return undefined
      }
      expectedIdentity = {
        dev: targetLstat.dev,
        ino: targetLstat.ino,
        ctimeNs: targetLstat.ctimeNs,
      }
    } else if (!lstatInfo.isFile()) {
      // noFileSeen: path is not a regular file
      return undefined
    } else {
      expectedIdentity = {
        dev: lstatInfo.dev,
        ino: lstatInfo.ino,
        ctimeNs: lstatInfo.ctimeNs,
      }
    }

    const flags =
      process.platform === 'win32'
        ? fsConstants.O_RDONLY
        : fsConstants.O_RDONLY |
          fsConstants.O_NONBLOCK |
          fsConstants.O_NOFOLLOW |
          fsConstants.O_NOCTTY
    const handle = await open(targetPath, flags)
    try {
      const fstat = await handle.stat({ bigint: true })
      if (!fstat.isFile()) return undefined
      if (
        fstat.ino !== expectedIdentity.ino ||
        fstat.ctimeNs !== expectedIdentity.ctimeNs ||
        (process.platform !== 'win32' && fstat.dev !== expectedIdentity.dev)
      ) {
        return undefined
      }
      if (Number(fstat.size) > MAX_SETTINGS_ECHO_BYTES) {
        return undefined
      }
      const buf = Buffer.allocUnsafe(Number(fstat.size) + 1)
      let total = 0
      while (total <= MAX_SETTINGS_ECHO_BYTES) {
        const { bytesRead } = await handle.read(
          buf,
          total,
          buf.length - total,
          total,
        )
        if (bytesRead === 0) break
        total += bytesRead
      }
      if (total > MAX_SETTINGS_ECHO_BYTES) return undefined
      return hashSettingsContent(buf.subarray(0, total))
    } finally {
      await handle.close()
    }
  } catch (err) {
    const code = getErrnoCode(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return 'absent'
    }
    logForDebugging(
      `Could not read settings file ${filePath} to compare it with what we wrote, so treating it as changed: ${code ?? errorMessage(err)}`,
    )
    return undefined
  }
}

function scheduleDeletion(source: SettingSource, canonical: string): void {
  if (pendingDeletions.has(canonical)) return
  pendingDeletions.set(
    canonical,
    setTimeout(() => {
      pendingDeletions.delete(canonical)
      applyExternalChange(source, canonical)
    }, deletionGrace()),
  )
}

function handleChange(path: string): void {
  if (disposed) return
  const canonical = canonicalPath(path)
  const source = getSourceForPath(canonical)
  if (!source) return
  const pending = pendingDeletions.get(canonical)
  if (pending) {
    clearTimeout(pending)
    pendingDeletions.delete(canonical)
    logForDebugging(
      `Cancelled pending deletion of ${canonical} — file was recreated`,
    )
  }
  const expectedHash = consumeProcessInternalWrite(
    canonical,
    INTERNAL_WRITE_WINDOW_MS,
  )
  if (expectedHash === undefined) {
    logForDebugging(`Detected change to ${canonical}`)
    applyExternalChange(source, canonical)
    return
  }
  if (expectedHash === '') {
    return
  }
  const lifecycle = lifecycleGeneration
  void readSettingsHashForEchoCheck(canonical).then(currentHash => {
    if (disposed || lifecycle !== lifecycleGeneration) return
    if (currentHash === expectedHash) {
      logForDebugging(
        `Suppressed change to ${canonical} — echo of our own write within the last ${INTERNAL_WRITE_WINDOW_MS}ms`,
      )
      return
    }
    if (currentHash === 'absent') {
      scheduleDeletion(source, canonical)
      return
    }
    logForDebugging(
      `Treating the change to ${canonical} as somebody else's: the file no longer holds what we wrote, or could not be read`,
    )
    applyExternalChange(source, canonical)
  })
}
function handleAdd(path: string): void {
  handleChange(path)
}
function handleDelete(path: string): void {
  if (disposed) return
  const canonical = canonicalPath(path)
  const source = getSourceForPath(canonical)
  if (!source || pendingDeletions.has(canonical)) return
  logForDebugging(`Detected deletion of ${canonical}`)
  scheduleDeletion(source, canonical)
}
function applyExternalChange(source: SettingSource, path: string): void {
  // Official 2.1.341 (#221): defer external refresh while Claude Code holds
  // an in-progress settings.json read-modify-write so external edits are
  // replayed cleanly after endPendingWrite() without clobbering.
  if (deferExternalRefresh(path, () => applyExternalChange(source, path))) {
    logForDebugging(
      `[settings] Deferred external refresh for ${path} while pending write is in progress`,
    )
    return
  }
  const lifecycle = lifecycleGeneration
  const normalizedPath = platformPath.normalize(path)
  const configChangeSource = settingSourceToConfigChangeSource(source)

  if (source === 'projectSettings' || source === 'localSettings') {
    const isolatedSessions = collectLiveIsolatedSubscribedSessions()
    for (const [host, session] of isolatedSessions) {
      if (!doesSessionMatchPath(session, source, normalizedPath)) continue
      const runId = runWithSession(session, () =>
        markSettingsFileHookBlocked(path, true),
      )
      void runWithSession(session, () =>
        executeConfigChangeHooks(configChangeSource, path),
      )
        .then(results => {
          const blocked = hasBlockingResult(results)
          runWithSession(session, () =>
            settleSettingsFileHookBlocked(path, runId, blocked),
          )
          if (disposed || lifecycle !== lifecycleGeneration) return
          if (blocked) {
            logForDebugging(`ConfigChange hook blocked change to ${path}`)
            return
          }
          runWithSession(session, () => {
            resetSettingsCache()
            try {
              checkMidSessionSettingsFileErrorsForCurrentHost(source)
            } catch (err) {
              logForDebugging(
                `[settings] mid-session error check failed: ${errorMessage(err)}`,
                { level: 'warn' },
              )
            }
          })
          for (const sub of [...settingsChangedSubscribers]) {
            if (sub.sessionRef !== undefined && sub.hostRef.deref() === host) {
              invokeSettingsChangedSubscriber(sub, source)
            }
          }
        })
        .catch(err => {
          logForDebugging(
            `[settings] ConfigChange failed: ${errorMessage(err)}`,
            { level: 'warn' },
          )
        })
    }

    const defaultMatches = exitSessionContext(() => {
      if (isDisklessActive()) return false
      const p = getSettingsFilePathForSource(source)
      return p !== undefined && platformPath.normalize(p) === normalizedPath
    })
    const hasGlobalSubscribers = [...settingsChangedSubscribers].some(
      sub => sub.sessionRef === undefined,
    )
    if (defaultMatches || hasGlobalSubscribers) {
      const runId = exitSessionContext(() =>
        markSettingsFileHookBlocked(path, true),
      )
      void exitSessionContext(() =>
        executeConfigChangeHooks(configChangeSource, path),
      )
        .then(results => {
          const blocked = hasBlockingResult(results)
          exitSessionContext(() =>
            settleSettingsFileHookBlocked(path, runId, blocked),
          )
          if (disposed || lifecycle !== lifecycleGeneration) return
          if (blocked) {
            logForDebugging(`ConfigChange hook blocked change to ${path}`)
            return
          }
          if (defaultMatches) {
            exitSessionContext(() => {
              resetSettingsCache()
              try {
                checkMidSessionSettingsFileErrorsForCurrentHost(source)
              } catch (err) {
                logForDebugging(
                  `[settings] mid-session error check failed: ${errorMessage(err)}`,
                  { level: 'warn' },
                )
              }
            })
          }
          for (const sub of [...settingsChangedSubscribers]) {
            if (sub.sessionRef === undefined) {
              invokeSettingsChangedSubscriber(sub, source)
            }
          }
        })
        .catch(err => {
          logForDebugging(
            `[settings] ConfigChange failed: ${errorMessage(err)}`,
            { level: 'warn' },
          )
        })
    }
    return
  }

  const runId = markSettingsFileHookBlocked(path, true)
  void executeConfigChangeHooks(configChangeSource, path)
    .then(results => {
      const blocked = hasBlockingResult(results)
      settleSettingsFileHookBlocked(path, runId, blocked)
      if (disposed || lifecycle !== lifecycleGeneration) return
      if (blocked) {
        logForDebugging(`ConfigChange hook blocked change to ${path}`)
        return
      }
      fanOut(source, undefined, normalizedPath)
    })
    .catch(err => {
      logForDebugging(`[settings] ConfigChange failed: ${errorMessage(err)}`, {
        level: 'warn',
      })
    })
}
function getSourceForPath(path: string): SettingSource | undefined {
  const normalized = platformPath.normalize(path)
  if (
    platformPath.dirname(normalized) ===
      platformPath.normalize(getManagedSettingsDropInDir()) &&
    normalized.endsWith('.json')
  )
    return 'policySettings'
  const currentMatch = SETTING_SOURCES.find(
    source => getSettingsFilePathForSource(source) === normalized,
  )
  if (currentMatch) return currentMatch
  return sourceByPath.get(normalized)
}

/** Official fc: refresh both OS policy caches before invalidating merged state.
 * Remote org policy remains deliberately outside this local watcher. */
function startMdmPolling(): void {
  exitSessionContext(() => {
    mdmSnapshot = JSON.stringify({
      mdm: getMdmSettings(),
      hkcu: getHkcuSettings(),
    })
    const lifecycle = lifecycleGeneration
    mdmTimer = setInterval(() => {
      if (disposed || mdmRefreshing) return
      mdmRefreshing = true
      void refreshMdmSettings()
        .then(({ mdm, hkcu }) => {
          if (disposed || lifecycle !== lifecycleGeneration) return
          setMdmSettingsCache(mdm, hkcu)
          const snapshot = JSON.stringify({ mdm, hkcu })
          if (snapshot !== mdmSnapshot) {
            mdmSnapshot = snapshot
            logForDebugging('Detected MDM settings change via poll')
            fanOut('policySettings')
          }
        })
        .catch(err => {
          logForDebugging(`MDM poll error: ${errorMessage(err)}`)
        })
        .finally(() => {
          if (lifecycle === lifecycleGeneration) mdmRefreshing = false
        })
    }, testOverrides?.mdmPollInterval ?? MDM_POLL_INTERVAL_MS)
    mdmTimer.unref()
  })
}

function fanOut(
  source: SettingSource,
  extra?: SettingsChangeExtra,
  changedPath?: string,
): void {
  if (hasActiveSessionAls()) {
    const callerHost = getBootstrapSessionHost()
    const callerSession = getBootstrapSession()
    const callerDiskless = isDisklessActive()
    const matchingHosts = new Set<SessionHost>([callerHost])
    const matchingSessions = new Map<SessionHost, Session>([
      [callerHost, callerSession],
    ])

    let normCallerPath: string | undefined
    if (
      !callerDiskless &&
      (source === 'projectSettings' ||
        source === 'localSettings' ||
        source === 'userSettings')
    ) {
      const p = changedPath ?? getSettingsFilePathForSource(source)
      if (p !== undefined) {
        normCallerPath = platformPath.normalize(p)
        for (const [host, session] of collectLiveIsolatedSubscribedSessions()) {
          if (host === callerHost) continue
          if (doesSessionMatchPath(session, source, normCallerPath)) {
            matchingHosts.add(host)
            matchingSessions.set(host, session)
          }
        }
      }
    }

    const defaultHostMatches =
      normCallerPath !== undefined &&
      exitSessionContext(() => {
        if (isDisklessActive()) return false
        const p = getSettingsFilePathForSource(source)
        return p !== undefined && platformPath.normalize(p) === normCallerPath
      })

    for (const [, session] of matchingSessions) {
      runWithSession(session, () => {
        resetSettingsCache()
        if (source === 'policySettings') {
          notifyStrictPluginOnlyPolicyIfChanged()
        }
        try {
          checkMidSessionSettingsFileErrorsForCurrentHost(source)
        } catch (err) {
          logForDebugging(
            `[settings] mid-session error check failed: ${errorMessage(err)}`,
            { level: 'warn' },
          )
        }
      })
    }
    if (defaultHostMatches) {
      exitSessionContext(() => {
        resetSettingsCache()
        try {
          checkMidSessionSettingsFileErrorsForCurrentHost(source)
        } catch (err) {
          logForDebugging(
            `[settings] mid-session error check failed: ${errorMessage(err)}`,
            { level: 'warn' },
          )
        }
      })
    }

    for (const sub of [...settingsChangedSubscribers]) {
      if (sub.sessionRef !== undefined) {
        const host = sub.hostRef.deref()
        if (host === undefined) {
          settingsChangedSubscribers.delete(sub)
          continue
        }
        if (matchingHosts.has(host)) {
          invokeSettingsChangedSubscriber(sub, source, extra)
        }
      } else if (defaultHostMatches) {
        invokeSettingsChangedSubscriber(sub, source, extra)
      }
    }
    return
  }

  // Outside ALS (chokidar / MDM poll / process-level programmatic notifyChange)
  if (changedPath !== undefined && source !== 'policySettings') {
    const normalizedPath = platformPath.normalize(changedPath)
    const matchingHosts = new Set<SessionHost>()
    for (const [host, session] of collectLiveIsolatedSubscribedSessions()) {
      if (!doesSessionMatchPath(session, source, normalizedPath)) continue
      matchingHosts.add(host)
      runWithSession(session, () => {
        resetSettingsCache()
        try {
          checkMidSessionSettingsFileErrorsForCurrentHost(source)
        } catch (err) {
          logForDebugging(
            `[settings] mid-session error check failed: ${errorMessage(err)}`,
            { level: 'warn' },
          )
        }
      })
    }
    const defaultMatches =
      !isDisklessActive() &&
      (() => {
        const p = getSettingsFilePathForSource(source)
        return p !== undefined && platformPath.normalize(p) === normalizedPath
      })()
    if (defaultMatches) {
      resetSettingsCache()
      try {
        checkMidSessionSettingsFileErrorsForCurrentHost(source)
      } catch (err) {
        logForDebugging(
          `[settings] mid-session error check failed: ${errorMessage(err)}`,
          { level: 'warn' },
        )
      }
    }
    for (const sub of [...settingsChangedSubscribers]) {
      if (sub.sessionRef !== undefined) {
        const host = sub.hostRef.deref()
        if (host === undefined) {
          settingsChangedSubscribers.delete(sub)
          continue
        }
        if (matchingHosts.has(host)) {
          invokeSettingsChangedSubscriber(sub, source, extra)
        }
      } else {
        invokeSettingsChangedSubscriber(sub, source, extra)
      }
    }
    return
  }

  resetAllLiveHostSettingsCaches()
  // Official 2.1.325 #2332: clear cached skills/agents when managed
  // strictPluginOnlyCustomization changes in a running session.
  notifyStrictPluginOnlyPolicyIfChanged()
  // Official 2.1.326 (#20): warn naming the file if a mid-session edit broke
  // a settings file so it failed to load, and clear once fixed.
  try {
    fanOutMidSessionSettingsFileErrors(source)
  } catch (err) {
    logForDebugging(
      `[settings] mid-session error check failed: ${errorMessage(err)}`,
      { level: 'warn' },
    )
  }
  for (const sub of [...settingsChangedSubscribers]) {
    if (sub.sessionRef !== undefined) {
      const session = resolveSubscriberSession(sub)
      if (session === undefined) {
        settingsChangedSubscribers.delete(sub)
        continue
      }
      if (
        changedPath !== undefined &&
        runWithSession(session, () => isDisklessActive())
      ) {
        continue
      }
      invokeSettingsChangedSubscriber(sub, source, extra)
    } else {
      invokeSettingsChangedSubscriber(sub, source, extra)
    }
  }
}
export function notifyChange(
  source: SettingSource,
  extra?: SettingsChangeExtra,
): void {
  logForDebugging(`Programmatic settings change notification for ${source}`)
  fanOut(source, extra)
}

export async function resetForTesting(
  overrides?: TimingOverrides,
): Promise<void> {
  await dispose()
  initialized = false
  disposed = false
  polling = false
  probing = false
  watchStartedAt = undefined
  catchUpSince = undefined
  mdmRefreshing = false
  getSettingsFileErrorNoticeHostState().activeErrors.clear()
  for (const rootSession of collectSubscribedIsolatedRootSessions()) {
    settingsFileErrorNoticeHostSlot.peek(rootSession.host)?.activeErrors.clear()
  }
  if (hasActiveSessionAls()) {
    exitSessionContext(() => {
      settingsFileErrorNoticeHostSlot
        .peek(getBootstrapSessionHost())
        ?.activeErrors.clear()
    })
  }
  testOverrides = overrides ?? null
}
export const settingsChangeDetector = {
  initialize,
  ensureProjectWatchedForCurrentHost,
  dispose,
  rehome,
  subscribe,
  notifyChange,
  resetForTesting,
}

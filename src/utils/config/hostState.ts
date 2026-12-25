import type { CleanupUnregister } from '../cleanupRegistry.js'
import {
  getBootstrapSessionHost,
  hasActiveSessionAls,
  HostSlot,
} from '../sessionHost.js'
import type { GlobalConfig } from './schema.js'

type LastGetConfigOutcome = 'parsed' | 'enoent' | 'parse-error' | 'read-error'

export type StartupUnreadReason = 'fault' | 'mode'

// Process-boot flag propagated to new hosts spawned after boot `enableConfigs()`
// ran outside ALS, so isolated hosts do not throw 'Config accessed before allowed.'
let defaultConfigReadingAllowed = false

export function setDefaultConfigReadingAllowed(allowed: boolean): void {
  defaultConfigReadingAllowed = allowed
}

export type ConfigHostState = {
  // Re-entrancy guard: prevents getConfig → logEvent → getGlobalConfig → getConfig
  // infinite recursion when the config file is corrupted. logEvent's sampling check
  // reads GrowthBook features from the global config, which calls getConfig again.
  insideGetConfig: boolean
  fullDiskSaveCode: string | undefined
  lastGetConfigOutcome: LastGetConfigOutcome
  readRejectedAtStart: boolean
  unreadAtStart: StartupUnreadReason | undefined
  lastReadErrno: string | undefined
  memoryBeganAsDefaults: boolean
  fallbackReadFoundNoFile: boolean
  doubtsNoFile: boolean
  configCreateRefused: boolean
  createRefusedThisProcess: boolean
  lookedAgainForMissingFile: boolean
  reloadThroughStorageOwed: boolean
  reloadThroughStoragePromise: Promise<void> | null
  startupParseErrorBackupPath: string | null | undefined
  unparseableFileLeftAlone: boolean
  globalConfigCache: { config: GlobalConfig | null; mtime: number }
  lastReadFileStats: { mtime: number; size: number } | null
  configCacheHits: number
  configCacheMisses: number
  globalConfigWriteCount: number
  freshnessWatcherStarted: boolean
  /** Official I.freshnessResubscribed — one resubscribe per watch generation. */
  globalConfigFreshnessResubscribed: boolean
  globalConfigFreshnessCleanup: CleanupUnregister | undefined
  freshnessWatchedFile: string | undefined
  freshnessWatcherListener:
    | ((curr: { mtimeMs: number; size: number }) => void)
    | undefined
  configReadingAllowed: boolean
  disklessWriteChain: Promise<void>
  disklessWritePreExitFlushRegistered: boolean
  unexpandedConfigDirWarningEmitted: boolean
}

const configStateByHost = new HostSlot<ConfigHostState>(() => ({
  insideGetConfig: false,
  fullDiskSaveCode: undefined,
  lastGetConfigOutcome: 'parsed',
  readRejectedAtStart: false,
  unreadAtStart: undefined,
  lastReadErrno: undefined,
  memoryBeganAsDefaults: false,
  fallbackReadFoundNoFile: false,
  doubtsNoFile: false,
  configCreateRefused: false,
  createRefusedThisProcess: false,
  lookedAgainForMissingFile: false,
  reloadThroughStorageOwed: false,
  reloadThroughStoragePromise: null,
  startupParseErrorBackupPath: undefined,
  unparseableFileLeftAlone: false,
  globalConfigCache: { config: null, mtime: 0 },
  lastReadFileStats: null,
  configCacheHits: 0,
  configCacheMisses: 0,
  globalConfigWriteCount: 0,
  freshnessWatcherStarted: false,
  globalConfigFreshnessResubscribed: false,
  globalConfigFreshnessCleanup: undefined,
  freshnessWatchedFile: undefined,
  freshnessWatcherListener: undefined,
  configReadingAllowed: defaultConfigReadingAllowed,
  disklessWriteChain: Promise.resolve(),
  disklessWritePreExitFlushRegistered: false,
  unexpandedConfigDirWarningEmitted: false,
}))

export function getConfigHostState(): ConfigHostState {
  return configStateByHost.of(getBootstrapSessionHost())
}

const fallbackConfigHost: object = {}

export function getActiveConfigHost(): object {
  try {
    const host = getBootstrapSessionHost()
    if (
      host !== null &&
      (typeof host === 'object' || typeof host === 'function')
    ) {
      return host
    }
  } catch {
    // Fall back to module-local sentinel if sessionHost is mocked
  }
  return fallbackConfigHost
}

/**
 * Detect whether writing `fresh` would lose auth/onboarding state that the
 * in-memory cache still has. This happens when `getConfig` hits a corrupted
 * or truncated file mid-write (from another process or a non-atomic fallback)
 * and returns DEFAULT_GLOBAL_CONFIG. Writing that back would permanently
 * wipe auth. See GH #3117.
 */
export function wouldLoseAuthState(fresh: {
  oauthAccount?: unknown
  hasCompletedOnboarding?: boolean
}): boolean {
  const cached = getConfigHostState().globalConfigCache.config
  if (!cached) return false
  const lostOauth =
    cached.oauthAccount !== undefined && fresh.oauthAccount === undefined
  const lostOnboarding =
    cached.hasCompletedOnboarding === true &&
    fresh.hasCompletedOnboarding !== true
  return lostOauth || lostOnboarding
}

// Write-through: what we just wrote IS the new config. cache.mtime overshoots
// the file's real mtime (Date.now() is recorded after the write) so the
// freshness watcher skips re-reading our own write on its next tick.
export function writeThroughGlobalConfigCache(config: GlobalConfig): void {
  const hostState = getConfigHostState()
  hostState.globalConfigCache = { config, mtime: Date.now() }
  hostState.lastReadFileStats = null
}

/** Official 2.1.301 (#851) `pQs()` — ENOSPC/EDQUOT code from config fallback write. */
export function getFullDiskSaveCode(): string | undefined {
  return getConfigHostState().fullDiskSaveCode
}

export function getGlobalConfigWriteCount(): number {
  return getConfigHostState().globalConfigWriteCount
}

export function oweReloadThroughStorage(): void {
  getConfigHostState().reloadThroughStorageOwed = true
}

export function hasOwedReloadThroughStorage(): boolean {
  return getConfigHostState().reloadThroughStorageOwed
}

export function reloadThroughStorageOnce(
  reload: () => Promise<void>,
): Promise<void> {
  const hostState = getConfigHostState()
  if (hostState.reloadThroughStorageOwed) {
    hostState.reloadThroughStorageOwed = false
    hostState.reloadThroughStoragePromise = reload()
  }
  return hostState.reloadThroughStoragePromise ?? Promise.resolve()
}

export function leaveUnparseableFileAlone(): void {
  getConfigHostState().unparseableFileLeftAlone = true
}

export function isUnparseableFileLeftAlone(): boolean {
  return getConfigHostState().unparseableFileLeftAlone
}

export function getGlobalConfigWriteFlagsForTesting(): {
  fallbackReadFoundNoFile: boolean
  doubtsNoFile: boolean
  configCreateRefused: boolean
  createRefusedThisProcess: boolean
  lastGetConfigOutcome: LastGetConfigOutcome
  readRejectedAtStart: boolean
  unreadAtStart: StartupUnreadReason | undefined
  lastReadErrno: string | undefined
  memoryBeganAsDefaults: boolean
} {
  const hostState = getConfigHostState()
  return {
    fallbackReadFoundNoFile: hostState.fallbackReadFoundNoFile,
    doubtsNoFile: hostState.doubtsNoFile,
    configCreateRefused: hostState.configCreateRefused,
    createRefusedThisProcess: hostState.createRefusedThisProcess,
    lastGetConfigOutcome: hostState.lastGetConfigOutcome,
    readRejectedAtStart: hostState.readRejectedAtStart,
    unreadAtStart: hostState.unreadAtStart,
    lastReadErrno: hostState.lastReadErrno,
    memoryBeganAsDefaults: hostState.memoryBeganAsDefaults,
  }
}

export function resetEnableConfigsForTesting(): void {
  if (!hasActiveSessionAls()) {
    defaultConfigReadingAllowed = false
  }
  const hostState = getConfigHostState()
  hostState.configReadingAllowed = false
  hostState.reloadThroughStorageOwed = false
  hostState.reloadThroughStoragePromise = null
}

export function resetGlobalConfigWriteFlagsForTesting(): void {
  const hostState = getConfigHostState()
  hostState.fallbackReadFoundNoFile = false
  hostState.doubtsNoFile = false
  hostState.configCreateRefused = false
  hostState.createRefusedThisProcess = false
  hostState.lookedAgainForMissingFile = false
  hostState.reloadThroughStorageOwed = false
  hostState.reloadThroughStoragePromise = null
  hostState.startupParseErrorBackupPath = undefined
  hostState.unparseableFileLeftAlone = false
  hostState.lastGetConfigOutcome = 'parsed'
  hostState.readRejectedAtStart = false
  hostState.unreadAtStart = undefined
  hostState.lastReadErrno = undefined
  hostState.memoryBeganAsDefaults = false
  hostState.globalConfigCache = { config: null, mtime: 0 }
}

// Exported for testing only
export const _wouldLoseAuthStateForTesting = wouldLoseAuthState

export function _setGlobalConfigCacheForTesting(
  config: GlobalConfig | null,
): void {
  const hostState = getConfigHostState()
  hostState.globalConfigCache.config = config
  hostState.globalConfigCache.mtime = config ? Date.now() : 0
}

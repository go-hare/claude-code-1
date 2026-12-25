import { writeFileSync } from 'fs'
import pickBy from 'lodash-es/pickBy.js'
import { basename, dirname, join } from 'path'
import { logEvent } from '../../services/analytics/index.js'
import { registerCleanup, registerPreExitFlush } from '../cleanupRegistry.js'
import { logForDebugging } from '../debug.js'
import { logForDiagnosticsNoPII } from '../diagLogs.js'
import {
  getRegisteredPinnedStorageV5,
  isDisklessActive,
  logDisklessWriteSkipped,
} from '../disklessGuards.js'
import { getGlobalClaudeFile } from '../env.js'
import { isEnvTruthy } from '../envUtils.js'
import { ConfigParseError, getErrnoCode } from '../errors.js'
import { writeFileSyncAndFlush_DEPRECATED } from '../file.js'
import { getFsImplementation } from '../fsOperations.js'
import { safeParseJSON } from '../json.js'
import { stripBOM } from '../jsonRead.js'
import * as lockfile from '../lockfile.js'
import { logError } from '../log.js'
import { hasActiveSessionAls } from '../sessionHost.js'
import { jsonParse, jsonStringify } from '../slowOperations.js'
import type { StorageV5 } from '../storageV5/createLocalFsBackend.js'
import { isHoverRestOn } from '../storageV5/hoverRestPin.js'
import {
  EMPTY_OR_NULL_RE,
  findMostRecentBackup,
  formatBackupRestoreAdvice,
  getConfigBackupDir,
} from './backups.js'
import { startGlobalConfigFreshnessWatcher } from './freshness.js'
import {
  getConfigHostState,
  isUnparseableFileLeftAlone,
  oweReloadThroughStorage,
  reloadThroughStorageOnce,
  type StartupUnreadReason,
  setDefaultConfigReadingAllowed,
  wouldLoseAuthState,
  writeThroughGlobalConfigCache,
} from './hostState.js'

/**
 * Official 2.1.335 (#35) + 2.1.339 (#41) `s$` / `a$`: errno codes indicating
 * a transient drive/network/cloud-drive I/O fault or timeout at startup, plus
 * unreadable mode check. On Windows, OneDrive/iCloud online-only placeholders
 * can fail with EBUSY/ENOTCONN/EAGAIN/EACCES/EPERM/UNKNOWN/EINVAL/ENODEV.
 */
const STARTUP_READ_FAULT_ERRNOS = new Set([
  'EIO',
  'ESTALE',
  'ETIMEDOUT',
  'EDEADLK',
])

const WINDOWS_CLOUD_READ_FAULT_ERRNOS = new Set([
  'EBUSY',
  'ENOTCONN',
  'EAGAIN',
  'EACCES',
  'EPERM',
  'UNKNOWN',
  'EINVAL',
  'ENODEV',
  'EHOSTUNREACH',
  'ENETUNREACH',
])

export function classifyStartupUnreadReason(
  stats: { isFile?: () => boolean; uid?: number; mode?: number } | null,
  errno: string | undefined,
  platform: NodeJS.Platform = process.platform,
): StartupUnreadReason | undefined {
  if (errno !== undefined && STARTUP_READ_FAULT_ERRNOS.has(errno)) {
    return 'fault'
  }
  if (
    platform === 'win32' &&
    errno !== undefined &&
    errno !== 'ENOENT' &&
    (WINDOWS_CLOUD_READ_FAULT_ERRNOS.has(errno) || errno.startsWith('E'))
  ) {
    return 'fault'
  }
  const currentUid =
    typeof process.getuid === 'function' ? process.getuid() : undefined
  if (
    stats?.isFile?.() &&
    currentUid !== undefined &&
    stats.uid === currentUid &&
    typeof stats.mode === 'number' &&
    (stats.mode & 0o400) === 0
  ) {
    return 'mode'
  }
  return undefined
}

/**
 * Official 2.1.340 (#154): Sanitize parsed `~/.claude.json` fields against
 * default shapes so an invalid value for an individual key (e.g. non-object
 * `projects`, non-number `numStartups`, non-boolean flag) falls back per-key
 * to its default without crashing Claude Code or discarding valid keys.
 */
export function sanitizeConfigFieldsAgainstDefaults<A extends object>(
  parsed: unknown,
  defaults: A,
): A {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ...defaults }
  }
  const src = parsed as Record<string, unknown>
  const def = defaults as Record<string, unknown>
  const out: Record<string, unknown> = { ...def }
  for (const key of Object.keys(src)) {
    const val = src[key]
    if (val === undefined) continue
    if (Object.hasOwn(def, key)) {
      const defVal = def[key]
      if (defVal !== undefined && defVal !== null) {
        if (Array.isArray(defVal)) {
          if (!Array.isArray(val)) continue
        } else if (typeof defVal === 'object') {
          if (typeof val !== 'object' || val === null || Array.isArray(val)) {
            continue
          }
        } else if (typeof defVal !== typeof val) {
          continue
        }
      }
    }
    // Guard common record/map keys even if optional on defaults
    if (
      (key === 'projects' ||
        key === 'mcpServers' ||
        key === 'tipsHistory' ||
        key === 'approvedAccountMoves') &&
      (typeof val !== 'object' || val === null || Array.isArray(val))
    ) {
      continue
    }
    out[key] = val
  }
  return out as A
}
import { migrateConfigFields, removeProjectHistory } from './migrations.js'
import {
  createDefaultGlobalConfig,
  DEFAULT_GLOBAL_CONFIG,
  type GlobalConfig,
  TEST_GLOBAL_CONFIG_FOR_TESTING,
} from './schema.js'

/**
 * Official 2.1.323 (#1986): Detect Out-of-Memory errors (`ENOMEM` or JSC/V8
 * "Out of memory" message) during config persistence so startup and sign-out
 * credential clearing never crash or abort on OOM config saves.
 */
export function isConfigSaveOutOfMemoryError(error: unknown): boolean {
  if (getErrnoCode(error) === 'ENOMEM') {
    return true
  }
  const msg =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : ''
  return /out of memory/i.test(msg)
}

function reportConfigCacheStats(): void {
  const hostState = getConfigHostState()
  const total = hostState.configCacheHits + hostState.configCacheMisses
  if (total > 0) {
    logEvent('tengu_config_cache_stats', {
      cache_hits: hostState.configCacheHits,
      cache_misses: hostState.configCacheMisses,
      hit_rate: hostState.configCacheHits / total,
    })
  }
  hostState.configCacheHits = 0
  hostState.configCacheMisses = 0
}

// Register cleanup to report cache stats at session end
// eslint-disable-next-line custom-rules/no-top-level-side-effects
registerCleanup(async () => {
  reportConfigCacheStats()
})

export function saveConfig<A extends object>(
  file: string,
  config: A,
  defaultConfig: A,
  opts?: { createOnly?: boolean },
): void {
  if (isDisklessActive()) {
    logDisklessWriteSkipped('saveConfig', file)
    return
  }
  // Ensure the directory exists before writing the config file.
  // Official 2.1.348 (#485): skip mkdir when the parent folder already exists
  // (e.g. read-only parent dir on Linux sandbox with writable ~/.claude.json).
  const dir = dirname(file)
  const fs = getFsImplementation()
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir)
  }

  // Filter out any values that match the defaults
  const filteredConfig = pickBy(
    config,
    (value, key) =>
      jsonStringify(value) !== jsonStringify(defaultConfig[key as keyof A]),
  )
  const payload = jsonStringify(filteredConfig, null, 2)
  if (opts?.createOnly) {
    // NFS createOnly guard (#1661): refuse to overwrite if the file appeared
    // concurrently (throws EEXIST without touching the existing file).
    writeFileSync(file, payload, {
      encoding: 'utf-8',
      mode: 0o600,
      flag: 'wx',
    })
  } else {
    // Write config file with secure permissions - mode only applies to new files
    writeFileSyncAndFlush_DEPRECATED(file, payload, {
      encoding: 'utf-8',
      mode: 0o600,
    })
  }
  if (file === getGlobalClaudeFile()) {
    getConfigHostState().globalConfigWriteCount++
  }
}

/**
 * Returns true if a write was performed; false if the write was skipped
 * (no changes, or auth-loss guard tripped). Callers use this to decide
 * whether to invalidate the cache -- invalidating after a skipped write
 * destroys the good cached state the auth-loss guard depends on.
 */
export function saveConfigWithLock<A extends object>(
  file: string,
  createDefault: () => A,
  mergeFn: (current: A) => A,
  opts?: { onCompromised?: (err: unknown) => void },
): boolean {
  if (isDisklessActive()) {
    logDisklessWriteSkipped('saveConfigWithLock', file)
    return false
  }
  const defaultConfig = createDefault()
  const dir = dirname(file)
  const fs = getFsImplementation()

  // Ensure directory exists; skip when already present so read-only parent
  // dirs on Linux sandboxes (#485) don't fail before lock/in-place fallback.
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir)
  }

  let release
  try {
    const lockFilePath = `${file}.lock`
    const startTime = Date.now()
    release = lockfile.lockSync(file, {
      lockfilePath: lockFilePath,
      onCompromised: err => {
        // Default onCompromised throws from a setTimeout callback, which
        // becomes an unhandled exception. Log instead -- the lock being
        // stolen (e.g. after a 10s event-loop stall) is recoverable.
        logForDebugging(`Config lock compromised: ${err}`, { level: 'error' })
        opts?.onCompromised?.(err)
      },
    })
    const lockTime = Date.now() - startTime
    if (lockTime > 100) {
      logForDebugging(
        'Lock acquisition took longer than expected - another Claude instance may be running',
      )
      logEvent('tengu_config_lock_contention', {
        lock_time_ms: lockTime,
      })
    }

    // Check for stale write - file changed since we last read it
    // Only check for global config file since lastReadFileStats tracks that specific file
    const { lastReadFileStats } = getConfigHostState()
    if (lastReadFileStats && file === getGlobalClaudeFile()) {
      try {
        const currentStats = fs.statSync(file)
        if (
          currentStats.mtimeMs !== lastReadFileStats.mtime ||
          currentStats.size !== lastReadFileStats.size
        ) {
          logEvent('tengu_config_stale_write', {
            read_mtime: lastReadFileStats.mtime,
            write_mtime: currentStats.mtimeMs,
            read_size: lastReadFileStats.size,
            write_size: currentStats.size,
          })
        }
      } catch (e) {
        const code = getErrnoCode(e)
        if (code !== 'ENOENT') {
          throw e
        }
        // File doesn't exist yet, no stale check needed
      }
    }

    // Re-read the current config to get latest state. If the file is
    // momentarily corrupted (concurrent writes, kill-during-write), this
    // returns defaults -- we must not write those back over good config.
    const currentConfig = getConfig(file, createDefault)
    const hostStateForSave = getConfigHostState()
    if (
      file === getGlobalClaudeFile() &&
      hostStateForSave.unreadAtStart !== undefined &&
      hostStateForSave.lastGetConfigOutcome === 'read-error'
    ) {
      logForDebugging(
        'saveConfigWithLock: the file could not be read at start-up and still cannot; writing nothing.',
        { level: 'error' },
      )
      hostStateForSave.doubtsNoFile = true
      return false
    }
    if (file === getGlobalClaudeFile() && wouldLoseAuthState(currentConfig)) {
      logForDebugging(
        'saveConfigWithLock: re-read config is missing auth that cache has; refusing to write to avoid wiping ~/.claude.json. See GH #3117.',
        { level: 'error' },
      )
      logEvent('tengu_config_auth_loss_prevented', {})
      return false
    }

    // Apply the merge function to get the updated config
    const mergedConfig = mergeFn(currentConfig)

    // Skip write if no changes (same reference returned)
    if (mergedConfig === currentConfig) {
      return false
    }

    // Filter out any values that match the defaults
    const filteredConfig = pickBy(
      mergedConfig,
      (value, key) =>
        jsonStringify(value) !== jsonStringify(defaultConfig[key as keyof A]),
    )

    // Create timestamped backup of existing config before writing
    // We keep multiple backups to prevent data loss if a reset/corrupted config
    // overwrites a good backup. Backups are stored in ~/.claude/backups/ to
    // keep the home directory clean.
    try {
      const fileBase = basename(file)
      const backupDir = getConfigBackupDir()

      // Ensure backup directory exists
      try {
        fs.mkdirSync(backupDir)
      } catch (mkdirErr) {
        const mkdirCode = getErrnoCode(mkdirErr)
        if (mkdirCode !== 'EEXIST') {
          throw mkdirErr
        }
      }

      // Check existing backups first -- skip creating a new one if a recent
      // backup already exists. During startup, many saveGlobalConfig calls fire
      // within milliseconds of each other; without this check, each call
      // creates a new backup file that accumulates on disk.
      const MIN_BACKUP_INTERVAL_MS = 60_000
      const existingBackups = fs
        .readdirStringSync(backupDir)
        .filter(f => f.startsWith(`${fileBase}.backup.`))
        .sort()
        .reverse() // Most recent first (timestamps sort lexicographically)

      const mostRecentBackup = existingBackups[0]
      const mostRecentTimestamp = mostRecentBackup
        ? Number(mostRecentBackup.split('.backup.').pop())
        : 0
      const shouldCreateBackup =
        Number.isNaN(mostRecentTimestamp) ||
        Date.now() - mostRecentTimestamp >= MIN_BACKUP_INTERVAL_MS

      if (shouldCreateBackup) {
        const backupPath = join(backupDir, `${fileBase}.backup.${Date.now()}`)
        fs.copyFileSync(file, backupPath)
      }

      // Clean up old backups, keeping only the 5 most recent
      const MAX_BACKUPS = 5
      // Re-read if we just created one; otherwise reuse the list
      const backupsForCleanup = shouldCreateBackup
        ? fs
            .readdirStringSync(backupDir)
            .filter(f => f.startsWith(`${fileBase}.backup.`))
            .sort()
            .reverse()
        : existingBackups

      for (const oldBackup of backupsForCleanup.slice(MAX_BACKUPS)) {
        try {
          fs.unlinkSync(join(backupDir, oldBackup))
        } catch {
          // Ignore cleanup errors
        }
      }
    } catch (e) {
      const code = getErrnoCode(e)
      if (code !== 'ENOENT') {
        logForDebugging(`Failed to backup config: ${e}`, {
          level: 'error',
        })
      }
      // No file to backup or backup failed, continue with write
    }

    // Write config file with secure permissions - mode only applies to new files
    writeFileSyncAndFlush_DEPRECATED(
      file,
      jsonStringify(filteredConfig, null, 2),
      {
        encoding: 'utf-8',
        mode: 0o600,
      },
    )
    if (file === getGlobalClaudeFile()) {
      getConfigHostState().globalConfigWriteCount++
    }
    return true
  } finally {
    if (release) {
      release()
    }
  }
}

function readConfigWithNfsRetry(
  file: string,
  allowSecondLook: boolean,
): string {
  const fs = getFsImplementation()
  const hostState = getConfigHostState()
  try {
    return fs.readFileSync(file, { encoding: 'utf-8' })
  } catch (err) {
    if (
      !allowSecondLook ||
      getErrnoCode(err) !== 'ENOENT' ||
      hostState.lookedAgainForMissingFile
    ) {
      throw err
    }
    hostState.lookedAgainForMissingFile = true
    logForDebugging('Config file read as missing at start-up: looking again.')
    try {
      fs.readdirStringSync(dirname(file))
    } catch {
      // Ignore readdir failures; only meant to revalidate NFS dentry cache
    }
    const content = fs.readFileSync(file, { encoding: 'utf-8' })
    logForDebugging('Config file found on the second read.')
    setImmediate(() => {
      try {
        logEvent('tengu_config_missing_read_second_look', {})
      } catch {
        // Ignore telemetry failure
      }
    })
    return content
  }
}

/**
 * Official 2.1.348: when `CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP` is truthy,
 * non-interactive / `claude -p` startup restores a damaged `~/.claude.json`
 * from its newest valid backup instead of exiting with an error.
 */
export function isRestoreConfigFromBackupEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isEnvTruthy(env.CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP)
}

/**
 * Official 2.1.352: emit a startup warning when `CLAUDE_CONFIG_DIR` begins
 * with a literal `~` (tilde is not shell-expanded in env vars, so each project
 * would otherwise get its own relative `~` config folder).
 */
export function getUnexpandedClaudeConfigDirWarning(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const raw = env.CLAUDE_CONFIG_DIR?.trim()
  if (!raw) return null
  if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
    return "CLAUDE_CONFIG_DIR needs a full path — ~ isn't expanded. With ~, each project gets its own config folder."
  }
  return null
}

export function warnIfUnexpandedClaudeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  writeFn?: (line: string) => void,
): string | null {
  const warning = getUnexpandedClaudeConfigDirWarning(env)
  if (!warning) return null
  if (writeFn) {
    writeFn(`${warning}\n`)
    return warning
  }
  const hostState = getConfigHostState()
  if (!hostState.unexpandedConfigDirWarningEmitted) {
    hostState.unexpandedConfigDirWarningEmitted = true
    process.stderr.write(`Warning: ${warning}\n`)
  }
  return warning
}

function collectBackupCandidatesNewestFirst(file: string): string[] {
  const fs = getFsImplementation()
  const fileBase = basename(file)
  const seen = new Set<string>()
  const ordered: string[] = []
  const add = (candidate: string | null | undefined) => {
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate)
      ordered.push(candidate)
    }
  }
  add(findMostRecentBackup(file))
  const dirs = [getConfigBackupDir(), dirname(file)]
  for (const dir of dirs) {
    try {
      const names = fs
        .readdirStringSync(dir)
        .filter(f => f.startsWith(`${fileBase}.backup.`))
        .sort()
        .reverse()
      for (const name of names) {
        add(join(dir, name))
      }
    } catch {
      // Directory may not exist
    }
  }
  add(`${file}.backup`)
  return ordered
}

export function tryRestoreConfigFromBackup<A extends object>(
  file: string,
  createDefault: () => A,
): { restored: true; config: A; backupPath: string } | { restored: false } {
  const fs = getFsImplementation()
  const candidates = collectBackupCandidatesNewestFirst(file)
  for (const backupPath of candidates) {
    try {
      const content = fs.readFileSync(backupPath, { encoding: 'utf-8' })
      if (EMPTY_OR_NULL_RE.test(content)) continue
      const parsed = jsonParse(stripBOM(content))
      if (
        parsed === null ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed)
      ) {
        continue
      }
      const config = sanitizeConfigFieldsAgainstDefaults(
        parsed,
        createDefault(),
      )
      try {
        fs.copyFileSync(backupPath, file)
      } catch {
        // Best-effort restore on disk; still return valid parsed config
      }
      logForDebugging(
        `Restored damaged config ${file} from backup ${backupPath}`,
        { level: 'warn' },
      )
      process.stderr.write(
        `Claude configuration file at ${file} was damaged; restored from backup: ${backupPath}\n`,
      )
      return { restored: true, config, backupPath }
    } catch {
      // Try next older backup
    }
  }
  return { restored: false }
}

/**
 * Official 2.1.332 #75 (`ZNn = [50, 150, 450]` in `E_`): retry reading and
 * parsing `~/.claude.json` briefly when another session is mid-save so a
 * transient half-written read is not reported as corrupted.
 */
export const CONFIG_PARSE_RETRY_DELAYS_MS = [50, 150, 450] as const

const CONFIG_RETRY_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return
  try {
    Atomics.wait(CONFIG_RETRY_SLEEP_BUF, 0, 0, ms)
  } catch {
    // Fallback if Atomics.wait is disallowed on main thread in some host
    const end = Date.now() + ms
    while (Date.now() < end) {
      // spin briefly
    }
  }
}

export function getConfig<A extends object>(
  file: string,
  createDefault: () => A,
  throwOnInvalid?: boolean,
): A {
  const hostState = getConfigHostState()
  // Log a warning if config is accessed before it's allowed
  if (!hostState.configReadingAllowed && process.env.NODE_ENV !== 'test') {
    throw new Error('Config accessed before allowed.')
  }

  const fs = getFsImplementation()

  try {
    let fileContent = readConfigWithNfsRetry(file, Boolean(throwOnInvalid))
    // #1658: empty / whitespace / NUL-only config with no usable backup starts with defaults
    if (
      EMPTY_OR_NULL_RE.test(fileContent) &&
      findMostRecentBackup(file) === null
    ) {
      hostState.lastGetConfigOutcome = throwOnInvalid ? 'enoent' : 'parse-error'
      if (throwOnInvalid) {
        process.stderr.write(
          `Claude configuration file at ${file} was empty and no backup holds anything: starting with defaults.\n`,
        )
      }
      return createDefault()
    }
    for (let attempt = 0; ; attempt++) {
      try {
        // Strip BOM before parsing - PowerShell 5.x adds BOM to UTF-8 files
        const parsedConfig = jsonParse(stripBOM(fileContent))
        if (
          parsedConfig === null ||
          typeof parsedConfig !== 'object' ||
          Array.isArray(parsedConfig)
        ) {
          throw new Error('Configuration file root must be a JSON object')
        }
        if (attempt > 0) {
          logForDebugging('Config file parsed on a later read.')
          setImmediate(() => {
            try {
              logEvent('tengu_config_half_written_read_recovered', {})
            } catch {
              // Ignore telemetry failure
            }
          })
        }
        hostState.lastGetConfigOutcome = 'parsed'
        hostState.lastReadErrno = undefined
        return sanitizeConfigFieldsAgainstDefaults(
          parsedConfig,
          createDefault(),
        )
      } catch (error) {
        const delayMs = CONFIG_PARSE_RETRY_DELAYS_MS[attempt]
        if (delayMs === undefined) {
          // Throw a ConfigParseError with the file path and default config
          const errorMessage =
            error instanceof Error ? error.message : String(error)
          throw new ConfigParseError(errorMessage, file, createDefault())
        }
        sleepSyncMs(delayMs)
        try {
          const nextContent = fs.readFileSync(file, { encoding: 'utf-8' })
          if (!EMPTY_OR_NULL_RE.test(nextContent)) {
            fileContent = nextContent
          }
        } catch (retryErr) {
          if (!throwOnInvalid || getErrnoCode(retryErr) !== 'ENOENT') {
            throw retryErr
          }
        }
      }
    }
  } catch (error) {
    // Handle file not found - check for backup and return default
    const errCode = getErrnoCode(error)
    hostState.lastReadErrno = errCode
    hostState.lastGetConfigOutcome =
      error instanceof ConfigParseError
        ? 'parse-error'
        : errCode === 'ENOENT'
          ? 'enoent'
          : 'read-error'
    if (errCode === 'ENOENT') {
      const backupPath = findMostRecentBackup(file)
      if (backupPath && !hostState.createRefusedThisProcess) {
        process.stderr.write(
          `\nClaude configuration file not found at: ${file}\n` +
            formatBackupRestoreAdvice(file, backupPath) +
            '\n',
        )
      }
      return createDefault()
    }

    // Official 2.1.328 (#636): under CLAUDE_CODE_IGNORE_PERSISTED_TRUST=1 /
    // --ignore-persisted-trust (self-hosted runner `--trust-workspace false`),
    // fall back cleanly to defaults with MCP servers disabled on damaged JSON
    // without crashing or enabling MCP servers.
    if (
      error instanceof ConfigParseError &&
      (isEnvTruthy(process.env.CLAUDE_CODE_IGNORE_PERSISTED_TRUST) ||
        process.argv.includes('--ignore-persisted-trust'))
    ) {
      logForDebugging(
        `Config file at ${file} is damaged under CLAUDE_CODE_IGNORE_PERSISTED_TRUST; falling back to defaults with MCP servers disabled: ${error.message}`,
        { level: 'warn' },
      )
      const fallback = createDefault()
      if (
        fallback &&
        typeof fallback === 'object' &&
        'mcpServers' in fallback
      ) {
        ;(fallback as Record<string, unknown>).mcpServers = {}
      }
      return fallback
    }

    // Official 2.1.348: when CLAUDE_CODE_RESTORE_CONFIG_FROM_BACKUP is truthy,
    // restore a damaged config from its newest valid backup instead of exiting.
    if (
      error instanceof ConfigParseError &&
      isRestoreConfigFromBackupEnabled()
    ) {
      const restored = tryRestoreConfigFromBackup(file, createDefault)
      if (restored.restored) {
        hostState.lastGetConfigOutcome = 'parsed'
        hostState.lastReadErrno = undefined
        return restored.config
      }
    }

    // Re-throw ConfigParseError if throwOnInvalid is true
    if (error instanceof ConfigParseError && throwOnInvalid) {
      if (file === getGlobalClaudeFile()) {
        hostState.startupParseErrorBackupPath = findMostRecentBackup(file)
      }
      throw error
    }

    // Log config parse errors so users know what happened
    if (error instanceof ConfigParseError) {
      logForDebugging(
        `Config file corrupted, resetting to defaults: ${error.message}`,
        { level: 'error' },
      )

      // Guard: logEvent → shouldSampleEvent → getGlobalConfig → getConfig
      // causes infinite recursion when the config file is corrupted, because
      // the sampling check reads a GrowthBook feature from global config.
      // Only log analytics on the outermost call.
      if (!hostState.insideGetConfig) {
        hostState.insideGetConfig = true
        try {
          // Log the error for monitoring
          logError(error)

          // Log analytics event for config corruption
          let hasBackup = false
          try {
            fs.statSync(`${file}.backup`)
            hasBackup = true
          } catch {
            // No backup
          }
          logEvent('tengu_config_parse_error', {
            has_backup: hasBackup,
          })
        } finally {
          hostState.insideGetConfig = false
        }
      }

      process.stderr.write(
        `\nClaude configuration file at ${file} is corrupted: ${error.message}\n`,
      )

      // Try to backup the corrupted config file (only if not already backed up)
      const fileBase = basename(file)
      const corruptedBackupDir = getConfigBackupDir()

      // Ensure backup directory exists
      try {
        fs.mkdirSync(corruptedBackupDir)
      } catch (mkdirErr) {
        const mkdirCode = getErrnoCode(mkdirErr)
        if (mkdirCode !== 'EEXIST') {
          throw mkdirErr
        }
      }

      const existingCorruptedBackups = fs
        .readdirStringSync(corruptedBackupDir)
        .filter(f => f.startsWith(`${fileBase}.corrupted.`))

      let corruptedBackupPath: string | undefined
      let alreadyBackedUp = false

      // Check if current corrupted content matches any existing backup
      const currentContent = fs.readFileSync(file, { encoding: 'utf-8' })
      for (const backup of existingCorruptedBackups) {
        try {
          const backupContent = fs.readFileSync(
            join(corruptedBackupDir, backup),
            { encoding: 'utf-8' },
          )
          if (currentContent === backupContent) {
            alreadyBackedUp = true
            break
          }
        } catch {
          // Ignore read errors on backups
        }
      }

      if (!alreadyBackedUp) {
        corruptedBackupPath = join(
          corruptedBackupDir,
          `${fileBase}.corrupted.${Date.now()}`,
        )
        try {
          fs.copyFileSync(file, corruptedBackupPath)
          logForDebugging(
            `Corrupted config backed up to: ${corruptedBackupPath}`,
            {
              level: 'error',
            },
          )
        } catch {
          // Ignore backup errors
        }
      }

      // Notify user about corrupted config and available backup
      const backupPath = findMostRecentBackup(file)
      if (corruptedBackupPath) {
        process.stderr.write(
          `The corrupted file has been backed up to: ${corruptedBackupPath}\n`,
        )
      } else if (alreadyBackedUp) {
        process.stderr.write(`The corrupted file has already been backed up.\n`)
      }

      if (backupPath) {
        process.stderr.write(formatBackupRestoreAdvice(file, backupPath) + '\n')
      } else {
        process.stderr.write(`\n`)
      }
    }

    return createDefault()
  }
}

/**
 * Official `ML` / `BS` (#1662): reload global config once through a StorageV5
 * backend and install the parsed record into the in-memory cache.
 */
export async function refreshGlobalConfigFromStorage(
  storageV5: StorageV5,
): Promise<void> {
  const hostState = getConfigHostState()
  try {
    const res = await storageV5.readText([
      { key: { namespace: 'globalConfig' } },
    ])
    if (!res.ok) return
    const item = res.value.items[0]
    if (!item?.found || item.value === undefined) return
    const parsed = safeParseJSON(stripBOM(item.value), false)
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed)
    ) {
      return
    }
    const merged = migrateConfigFields({
      ...createDefaultGlobalConfig(),
      ...(parsed as Partial<GlobalConfig>),
    })
    hostState.globalConfigCache = {
      config: merged,
      mtime: item.mtimeMs ?? Date.now(),
    }
    hostState.lastReadFileStats = {
      mtime: item.mtimeMs ?? Date.now(),
      size: item.totalBytes,
    }
  } catch (err) {
    logForDebugging(`Failed to reload global config through storage: ${err}`, {
      level: 'warn',
    })
  }
}

function triggerOwedReloadThroughPinnedStorage(): void {
  if (!getConfigHostState().reloadThroughStorageOwed || !isHoverRestOn()) {
    return
  }
  try {
    const pinned = getRegisteredPinnedStorageV5()
    if (
      pinned !== undefined &&
      pinned !== null &&
      typeof pinned === 'object' &&
      'readText' in pinned
    ) {
      void reloadThroughStorageOnce(() =>
        refreshGlobalConfigFromStorage(pinned as StorageV5),
      )
    }
  } catch {
    // StorageV5 optional
  }
}

export function enableConfigs(storageV5?: StorageV5): void {
  const hostState = getConfigHostState()
  if (!hasActiveSessionAls()) {
    setDefaultConfigReadingAllowed(true)
  }
  if (isDisklessActive()) {
    hostState.configReadingAllowed = true
    const rawStorage = storageV5 ?? getRegisteredPinnedStorageV5()
    const effectiveStorage =
      rawStorage !== null &&
      typeof rawStorage === 'object' &&
      typeof (rawStorage as { read?: unknown }).read === 'function'
        ? (rawStorage as StorageV5)
        : undefined
    if (effectiveStorage !== undefined) {
      hostState.reloadThroughStorageOwed = false
      hostState.reloadThroughStoragePromise =
        refreshGlobalConfigFromStorage(effectiveStorage)
      void hostState.reloadThroughStoragePromise
    }
    return
  }
  if (hostState.configReadingAllowed) {
    // Official `h3t` (#1662): when called again once StorageV5 is handed in,
    // settle the owed one-shot reload through storage.
    if (storageV5 !== undefined && isHoverRestOn()) {
      void reloadThroughStorageOnce(() =>
        refreshGlobalConfigFromStorage(storageV5),
      )
    }
    return
  }

  const startTime = Date.now()
  logForDiagnosticsNoPII('info', 'enable_configs_started')
  if (process.env.NODE_ENV !== 'test') {
    warnIfUnexpandedClaudeConfigDir()
  }

  // Any reads to configuration before this flag is set show an console warning
  // to prevent us from adding config reading during module initialization
  hostState.configReadingAllowed = true
  // Official 2.1.335 (#35): stat before startup read so drive I/O errors or
  // unreadable-mode files are classified and never overwritten with defaults.
  const globalFile = getGlobalClaudeFile()
  let startupStats: {
    isFile?: () => boolean
    uid?: number
    mode?: number
  } | null = null
  try {
    startupStats = getFsImplementation().statSync(globalFile)
  } catch {
    // Missing or unreadable stat
  }
  // We only check the global config because currently all the configs share a file
  getConfig(globalFile, createDefaultGlobalConfig, true /* throw on invalid */)
  hostState.readRejectedAtStart =
    hostState.lastGetConfigOutcome === 'read-error'
  hostState.unreadAtStart = hostState.readRejectedAtStart
    ? classifyStartupUnreadReason(startupStats, hostState.lastReadErrno)
    : undefined
  hostState.memoryBeganAsDefaults =
    hostState.readRejectedAtStart || hostState.lastGetConfigOutcome === 'enoent'

  if (storageV5 === undefined) {
    oweReloadThroughStorage()
  } else if (isHoverRestOn()) {
    // Official `WF` / `orn` (chunk@286370035.js @94979): when `storageV5` is
    // already supplied on the initial `enableConfigs(storageV5)` call, refresh
    // directly through storage instead of short-circuiting on `reloadThroughStorageOwed === false`.
    hostState.reloadThroughStorageOwed = false
    hostState.reloadThroughStoragePromise =
      refreshGlobalConfigFromStorage(storageV5)
    void hostState.reloadThroughStoragePromise
  }

  logForDiagnosticsNoPII('info', 'enable_configs_completed', {
    duration_ms: Date.now() - startTime,
  })
}

/**
 * densable We / Y — read ~/.claude.json from disk, not the memory cache.
 * Jn / env-handoff owner checks must see a login that changed since
 * getGlobalConfig() last loaded. Does not write-through the cache.
 */
export function readGlobalConfigFromDisk(): GlobalConfig | undefined {
  if (isDisklessActive()) {
    return getGlobalConfig()
  }
  if (process.env.NODE_ENV === 'test') {
    return TEST_GLOBAL_CONFIG_FOR_TESTING
  }
  try {
    const raw = getConfig(getGlobalClaudeFile(), createDefaultGlobalConfig)
    // Official `hMe` (#1661): if ENOENT is doubted (prior create refused /
    // unreadable disk), refuse to treat the config as absent defaults.
    const hostState = getConfigHostState()
    if (hostState.lastGetConfigOutcome === 'enoent' && hostState.doubtsNoFile) {
      return undefined
    }
    return migrateConfigFields(raw)
  } catch {
    return undefined
  }
}

export function getGlobalConfig(): GlobalConfig {
  if (isDisklessActive()) {
    const hostState = getConfigHostState()
    let config = hostState.globalConfigCache.config
    if (!config) {
      config = createDefaultGlobalConfig()
      hostState.globalConfigCache = {
        config,
        mtime: Date.now(),
      }
    }
    return config
  }

  if (process.env.NODE_ENV === 'test') {
    return TEST_GLOBAL_CONFIG_FOR_TESTING
  }

  // Official #1662: if enableConfigs() ran before a StorageV5 backend was
  // pinned, perform the owed one-shot reload through storage once available.
  triggerOwedReloadThroughPinnedStorage()

  const hostState = getConfigHostState()
  // Fast path: pure memory read. After startup, this always hits — our own
  // writes go write-through and other instances' writes are picked up by the
  // background freshness watcher (never blocks this path).
  if (hostState.globalConfigCache.config) {
    hostState.configCacheHits++
    return hostState.globalConfigCache.config
  }

  // Slow path: startup load. Sync I/O here is acceptable because it runs
  // exactly once, before any UI is rendered. Stat before read so any race
  // self-corrects (old mtime + new content → watcher re-reads next tick).
  hostState.configCacheMisses++
  try {
    let stats: { mtimeMs: number; size: number } | null = null
    try {
      stats = getFsImplementation().statSync(getGlobalClaudeFile())
    } catch {
      // File doesn't exist
    }
    const config = migrateConfigFields(
      getConfig(getGlobalClaudeFile(), createDefaultGlobalConfig),
    )
    hostState.globalConfigCache = {
      config,
      mtime: stats?.mtimeMs ?? Date.now(),
    }
    hostState.lastReadFileStats = stats
      ? { mtime: stats.mtimeMs, size: stats.size }
      : null
    startGlobalConfigFreshnessWatcher()
    return config
  } catch {
    // If anything goes wrong, fall back to uncached behavior
    return migrateConfigFields(
      getConfig(getGlobalClaudeFile(), createDefaultGlobalConfig),
    )
  }
}

export function saveGlobalConfig(
  updater: (currentConfig: GlobalConfig) => GlobalConfig,
  /**
   * densable ln(K, D) — official persist handle when `$t()`. Unused locally;
   * disk write stays the path when this arg is omitted.
   */
  _storageV5?: unknown,
): boolean {
  if (isDisklessActive()) {
    const hostState = getConfigHostState()
    const current =
      hostState.globalConfigCache.config ?? createDefaultGlobalConfig()
    const next = updater(current)
    if (next === current) {
      return true
    }
    writeThroughGlobalConfigCache(next)
    const rawStorage = _storageV5 ?? getRegisteredPinnedStorageV5()
    const storage =
      rawStorage !== null &&
      typeof rawStorage === 'object' &&
      typeof (rawStorage as { write?: unknown }).write === 'function'
        ? (rawStorage as StorageV5)
        : undefined
    if (storage) {
      const defaults = createDefaultGlobalConfig()
      const filtered = pickBy(
        next,
        (value, key) =>
          jsonStringify(value) !==
          jsonStringify(defaults[key as keyof GlobalConfig]),
      )
      const payload = jsonStringify(filtered, null, 2)
      if (!hostState.disklessWritePreExitFlushRegistered) {
        hostState.disklessWritePreExitFlushRegistered = true
        const stateRef = new WeakRef(hostState)
        registerPreExitFlush(async () => {
          const liveState = stateRef.deref()
          if (!liveState) return
          let prev: Promise<void> | undefined
          while (prev !== liveState.disklessWriteChain) {
            prev = liveState.disklessWriteChain
            await prev.catch(() => {})
          }
        })
      }
      hostState.disklessWriteChain = hostState.disklessWriteChain
        .catch(() => {})
        .then(() =>
          storage
            .write({ namespace: 'globalConfig' }, payload, {
              precondition: { type: 'none' },
            })
            .then(() => undefined),
        )
        .catch(() => {})
      return true
    }
    logForDebugging(
      'saveGlobalConfig: diskless session has no storage backend; keeping config update in memory only',
      { level: 'warn' },
    )
    logDisklessWriteSkipped('saveGlobalConfig', 'globalConfig')
    return false
  }

  void _storageV5
  if (process.env.NODE_ENV === 'test') {
    const config = updater(TEST_GLOBAL_CONFIG_FOR_TESTING)
    // Skip if no changes (same reference returned)
    if (config === TEST_GLOBAL_CONFIG_FOR_TESTING) {
      return true
    }
    Object.assign(TEST_GLOBAL_CONFIG_FOR_TESTING, config)
    return true
  }

  // Official `Sd` (#1657): never overwrite an unparseable global config file
  // that startup left alone for the user to inspect/restore.
  if (isUnparseableFileLeftAlone()) {
    logForDebugging(
      'config: saveGlobalConfig ran in a process that is ending because the global config file does not parse; the change is dropped and the file is left as it is',
      { level: 'warn' },
    )
    return false
  }

  let written: GlobalConfig | null = null
  let unchanged = false
  let compromised = false
  try {
    const didWrite = saveConfigWithLock(
      getGlobalClaudeFile(),
      createDefaultGlobalConfig,
      current => {
        const config = updater(current)
        // Skip if no changes (same reference returned)
        if (config === current) {
          unchanged = true
          return current
        }
        const next: GlobalConfig = {
          ...config,
          projects: removeProjectHistory(config.projects),
        }
        // #1669: skip rewriting ~/.claude.json when serialized content is unchanged
        if (jsonStringify(next) === jsonStringify(current)) {
          unchanged = true
          return current
        }
        written = next
        return written
      },
      {
        onCompromised: () => {
          compromised = true
        },
      },
    )
    // Only write-through if we actually wrote. If the auth-loss guard
    // tripped (or the updater made no changes), the file is untouched and
    // the cache is still valid -- touching it would corrupt the guard.
    if (didWrite && written) {
      writeThroughGlobalConfigCache(written)
    }
    return (didWrite || unchanged) && !compromised
  } catch (error) {
    logForDebugging(`Failed to save config with lock: ${error}`, {
      level: 'error',
    })
    // Official 2.1.323 (#1986): If saving failed with Out of memory / ENOMEM,
    // degrade gracefully without re-throwing so startup and sign-out credential
    // clearing still complete.
    const hostState = getConfigHostState()
    if (isConfigSaveOutOfMemoryError(error)) {
      hostState.doubtsNoFile = true
      logForDebugging(
        'saveGlobalConfig: skipping fallback write after Out of memory error; continuing without persisting.',
        { level: 'error' },
      )
      return false
    }
    // Fall back to non-locked version on error. This fallback is a race
    // window: if another process is mid-write (or the file got truncated),
    // getConfig returns defaults. Refuse to write those over a good cached
    // config to avoid wiping auth. See GH #3117.
    // Official `is`/`kd` (#1661): retry createOnly EEXIST up to 4 times onto
    // the now-visible file, and suppress unlocked fallback when disk is
    // unreadable or ENOENT is doubted.
    const MAX_CREATE_REFUSED_RETRIES = 4
    hostState.configCreateRefused = false
    for (let attempt = 0; attempt < MAX_CREATE_REFUSED_RETRIES; attempt++) {
      let currentConfig: GlobalConfig
      let next: GlobalConfig
      let useCreateOnly = false
      try {
        currentConfig = getConfig(
          getGlobalClaudeFile(),
          createDefaultGlobalConfig,
        )
        if (
          hostState.lastGetConfigOutcome === 'read-error' ||
          hostState.lastGetConfigOutcome === 'parse-error'
        ) {
          hostState.doubtsNoFile = true
          logForDebugging(
            'Config re-read was rejected (disk unreadable); suppressing the unlocked fallback write (saveGlobalConfig).',
            { level: 'error' },
          )
          return false
        }
        const foundNoFile = hostState.lastGetConfigOutcome === 'enoent'
        if (foundNoFile && hostState.doubtsNoFile) {
          logForDebugging(
            'saveGlobalConfig fallback: global config read as missing though there is reason to doubt it; refusing to overwrite.',
            { level: 'warn' },
          )
          return false
        }
        if (foundNoFile) {
          hostState.fallbackReadFoundNoFile = true
        }
        if (wouldLoseAuthState(currentConfig)) {
          hostState.fallbackReadFoundNoFile = false
          logForDebugging(
            'saveGlobalConfig fallback: re-read config is missing auth that cache has; refusing to write. See GH #3117.',
            { level: 'error' },
          )
          logEvent('tengu_config_auth_loss_prevented', {})
          return false
        }
        const config = updater(currentConfig)
        // Skip if no changes (same reference returned)
        if (config === currentConfig) {
          hostState.fallbackReadFoundNoFile = false
          return true
        }
        next = {
          ...config,
          projects: removeProjectHistory(config.projects),
        }
        if (jsonStringify(next) === jsonStringify(currentConfig)) {
          hostState.fallbackReadFoundNoFile = false
          return true
        }
        written = next
        useCreateOnly = hostState.fallbackReadFoundNoFile
        saveConfig(getGlobalClaudeFile(), written, DEFAULT_GLOBAL_CONFIG, {
          createOnly: useCreateOnly,
        })
        hostState.fallbackReadFoundNoFile = false
        writeThroughGlobalConfigCache(written)
        return true
      } catch (fallbackError) {
        hostState.fallbackReadFoundNoFile = false
        const code = getErrnoCode(fallbackError)
        if (useCreateOnly && code === 'EEXIST') {
          hostState.configCreateRefused = true
          hostState.createRefusedThisProcess = true
          hostState.doubtsNoFile = true
          if (attempt + 1 < MAX_CREATE_REFUSED_RETRIES) {
            logForDebugging(
              'A create was refused, so the file is there: saving once more, onto it.',
              { level: 'warn' },
            )
            hostState.configCreateRefused = false
            continue
          }
          logForDebugging(
            `A create was refused ${MAX_CREATE_REFUSED_RETRIES} times: this save is dropped.`,
            { level: 'warn' },
          )
          return false
        }
        hostState.doubtsNoFile = true
        if (
          hostState.fullDiskSaveCode === undefined &&
          (code === 'ENOSPC' || code === 'EDQUOT')
        ) {
          hostState.fullDiskSaveCode = code
        }
        logForDebugging(
          `Config fallback write also failed; continuing without persisting: ${fallbackError}`,
          { level: 'error' },
        )
        return false
      }
    }
    return false
  }
}

// Exported for testing only
export const _getConfigForTesting = getConfig

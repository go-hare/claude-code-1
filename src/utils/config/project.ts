import { createHash } from 'crypto'
import { resolve } from 'path'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { logEvent } from '../../services/analytics/index.js'
import { logForDebugging } from '../debug.js'
import { isDisklessActive } from '../disklessGuards.js'
import { getGlobalClaudeFile } from '../env.js'
import { findCanonicalGitRoot } from '../git.js'
import { safeParseJSON } from '../json.js'
import { normalizePathForConfigKey } from '../path.js'
import { HostSlot } from '../sessionHost.js'
import {
  getActiveConfigHost,
  getConfigHostState,
  isUnparseableFileLeftAlone,
  wouldLoseAuthState,
  writeThroughGlobalConfigCache,
} from './hostState.js'
import {
  createDefaultGlobalConfig,
  DEFAULT_GLOBAL_CONFIG,
  DEFAULT_PROJECT_CONFIG,
  type GlobalConfig,
  type ProjectConfig,
  TEST_PROJECT_CONFIG_FOR_TESTING,
} from './schema.js'
import {
  getConfig,
  getGlobalConfig,
  isConfigSaveOutOfMemoryError,
  saveConfig,
  saveConfigWithLock,
  saveGlobalConfig,
} from './storage.js'

/**
 * Official 2.1.325 #2339 + 2.1.341 #238: on Windows, VS Code and terminal
 * sessions may differ in drive-letter case (`c:/` vs `C:/`), subpath casing,
 * or separator (`\` vs `/`). Match exact key first, then fall back to
 * slash-normalized case-insensitive lookup on Windows-style paths.
 */
function normalizeWindowsProjectLookupKey(key: string): string {
  return key.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function isWindowsStylePathKey(key: string): boolean {
  return /^[a-zA-Z]:/.test(key) || key.includes('\\')
}

export function resolveExistingProjectConfigKey(
  projects: Record<string, ProjectConfig | undefined> | null | undefined,
  pathKey: string,
): string {
  if (!projects) return pathKey
  for (const candidate of getProjectDirCandidateNamesForLookup(pathKey)) {
    if (projects[candidate] !== undefined) return candidate
  }
  if (isWindowsStylePathKey(pathKey)) {
    const targetNorm = normalizeWindowsProjectLookupKey(pathKey)
    for (const [k, v] of Object.entries(projects)) {
      if (v === undefined) continue
      if (
        isWindowsStylePathKey(k) &&
        normalizeWindowsProjectLookupKey(k) === targetNorm
      ) {
        return k
      }
    }
  }
  return pathKey
}

export function getProjectConfigEntryForPath(
  projects: Record<string, ProjectConfig | undefined> | null | undefined,
  pathKey: string,
): ProjectConfig | undefined {
  if (!projects) return undefined
  const matchedKey = resolveExistingProjectConfigKey(projects, pathKey)
  return projects[matchedKey]
}

const projectPathForConfigByHost = new HostSlot<Map<string, string>>(
  () => new Map(),
)

function computeProjectPathForConfig(originalCwd: string): string {
  const gitRoot = findCanonicalGitRoot(originalCwd)

  if (gitRoot) {
    // Normalize for consistent JSON keys (forward slashes on all platforms)
    // This ensures paths like C:\Users\... and C:/Users/... map to the same key
    return normalizePathForConfigKey(gitRoot)
  }

  // Not in a git repo
  return normalizePathForConfigKey(resolve(originalCwd))
}

function createGetProjectPathForConfig() {
  const fn = Object.assign(
    function getProjectPathForConfig(): string {
      const originalCwd = getOriginalCwd()
      const cache = projectPathForConfigByHost.of(getActiveConfigHost())
      if (cache.has(originalCwd)) {
        return cache.get(originalCwd)!
      }
      const computed = computeProjectPathForConfig(originalCwd)
      cache.set(originalCwd, computed)
      return computed
    },
    {
      cache: new Map<string, string>(),
    },
  )
  Object.defineProperty(fn, 'cache', {
    configurable: true,
    enumerable: true,
    get(): Map<string, string> {
      return projectPathForConfigByHost.of(getActiveConfigHost())
    },
    set(next: Map<string, string>): void {
      const cache = projectPathForConfigByHost.of(getActiveConfigHost())
      cache.clear()
      for (const [k, v] of next) {
        cache.set(k, v)
      }
    },
  })
  return fn
}

// Host-scoped memoized function to get the project path for config lookup
export const getProjectPathForConfig = createGetProjectPathForConfig()

export function getCurrentProjectConfig(): ProjectConfig {
  if (!isDisklessActive() && process.env.NODE_ENV === 'test') {
    return TEST_PROJECT_CONFIG_FOR_TESTING
  }

  const absolutePath = getProjectPathForConfig()
  const config = getGlobalConfig()

  if (!config.projects) {
    return DEFAULT_PROJECT_CONFIG
  }

  const projectConfig =
    getProjectConfigEntryForPath(config.projects, absolutePath) ??
    DEFAULT_PROJECT_CONFIG
  // Not sure how this became a string
  // TODO: Fix upstream
  if (typeof projectConfig.allowedTools === 'string') {
    projectConfig.allowedTools =
      (safeParseJSON(projectConfig.allowedTools) as string[]) ?? []
  }

  return projectConfig
}

export function saveCurrentProjectConfig(
  updater: (currentConfig: ProjectConfig) => ProjectConfig,
  /**
   * densable cc(K, D) — official persist handle when `$t()`. Unused locally;
   * disk write stays the path when this arg is omitted.
   */
  _storageV5?: unknown,
): boolean {
  if (isDisklessActive()) {
    const absolutePath = getProjectPathForConfig()
    return saveGlobalConfig(current => {
      const projectKey = resolveExistingProjectConfigKey(
        current.projects,
        absolutePath,
      )
      const currentProjectConfig =
        current.projects?.[projectKey] ?? DEFAULT_PROJECT_CONFIG
      const newProjectConfig = updater(currentProjectConfig)
      if (newProjectConfig === currentProjectConfig) {
        return current
      }
      return {
        ...current,
        projects: {
          ...current.projects,
          [projectKey]: newProjectConfig,
        },
      }
    }, _storageV5)
  }
  void _storageV5
  if (process.env.NODE_ENV === 'test') {
    const config = updater(TEST_PROJECT_CONFIG_FOR_TESTING)
    // Skip if no changes (same reference returned)
    if (config === TEST_PROJECT_CONFIG_FOR_TESTING) {
      return true
    }
    Object.assign(TEST_PROJECT_CONFIG_FOR_TESTING, config)
    return true
  }

  // Official `Sd` (#1657): never overwrite an unparseable global config file.
  if (isUnparseableFileLeftAlone()) {
    logForDebugging(
      'config: saveCurrentProjectConfig ran in a process that is ending because the global config file does not parse; the change is dropped and the file is left as it is',
      { level: 'warn' },
    )
    return false
  }
  const absolutePath = getProjectPathForConfig()

  let written: GlobalConfig | null = null
  try {
    const didWrite = saveConfigWithLock(
      getGlobalClaudeFile(),
      createDefaultGlobalConfig,
      current => {
        const projectKey = resolveExistingProjectConfigKey(
          current.projects,
          absolutePath,
        )
        const currentProjectConfig =
          current.projects?.[projectKey] ?? DEFAULT_PROJECT_CONFIG
        const newProjectConfig = updater(currentProjectConfig)
        // Skip if no changes (same reference returned)
        if (newProjectConfig === currentProjectConfig) {
          return current
        }
        written = {
          ...current,
          projects: {
            ...current.projects,
            [projectKey]: newProjectConfig,
          },
        }
        return written
      },
    )
    if (didWrite && written) {
      writeThroughGlobalConfigCache(written)
    }
    return true
  } catch (error) {
    logForDebugging(`Failed to save config with lock: ${error}`, {
      level: 'error',
    })
    const hostState = getConfigHostState()
    if (isConfigSaveOutOfMemoryError(error)) {
      hostState.doubtsNoFile = true
      logForDebugging(
        'saveCurrentProjectConfig: skipping fallback write after Out of memory error; continuing without persisting.',
        { level: 'error' },
      )
      return false
    }

    // Same race window as saveGlobalConfig's fallback -- refuse to write
    // defaults over good cached config. See GH #3117.
    try {
      const config = getConfig(getGlobalClaudeFile(), createDefaultGlobalConfig)
      if (
        hostState.lastGetConfigOutcome === 'read-error' ||
        hostState.lastGetConfigOutcome === 'parse-error' ||
        (hostState.lastGetConfigOutcome === 'enoent' && hostState.doubtsNoFile)
      ) {
        hostState.doubtsNoFile = true
        logForDebugging(
          'saveCurrentProjectConfig fallback: config re-read was rejected or ENOENT is doubted; refusing to write.',
          { level: 'error' },
        )
        return false
      }
      if (wouldLoseAuthState(config)) {
        logForDebugging(
          'saveCurrentProjectConfig fallback: re-read config is missing auth that cache has; refusing to write. See GH #3117.',
          { level: 'error' },
        )
        logEvent('tengu_config_auth_loss_prevented', {})
        return false
      }
      const projectKey = resolveExistingProjectConfigKey(
        config.projects,
        absolutePath,
      )
      const currentProjectConfig =
        config.projects?.[projectKey] ?? DEFAULT_PROJECT_CONFIG
      const newProjectConfig = updater(currentProjectConfig)
      // Skip if no changes (same reference returned)
      if (newProjectConfig === currentProjectConfig) {
        return true
      }
      written = {
        ...config,
        projects: {
          ...config.projects,
          [projectKey]: newProjectConfig,
        },
      }
      saveConfig(getGlobalClaudeFile(), written, DEFAULT_GLOBAL_CONFIG)
      writeThroughGlobalConfigCache(written)
      return true
    } catch {
      return false
    }
  }
}

/**
 * Official 2.1.339 (#16): On encrypted Linux home folders (eCryptfs 143-byte
 * filename limit / fscrypt), long sanitized project directory names trigger
 * `ENAMETOOLONG`. Cap shortened project dir names to `<= 143` UTF-8 bytes with
 * a deterministic hash suffix and return both candidate names for dual lookup.
 */
export const ECRYPTFS_MAX_FILENAME_BYTES = 143

export function shortenProjectDirForEncryptedHome(
  sanitizedName: string,
  maxBytes: number = ECRYPTFS_MAX_FILENAME_BYTES,
): string {
  if (Buffer.byteLength(sanitizedName, 'utf8') <= maxBytes) {
    return sanitizedName
  }
  const hash = createHash('sha256')
    .update(sanitizedName)
    .digest('hex')
    .slice(0, 12)
  const suffix = `-${hash}`
  const budget = Math.max(1, maxBytes - Buffer.byteLength(suffix, 'utf8'))
  let prefix = sanitizedName
  while (Buffer.byteLength(prefix, 'utf8') > budget && prefix.length > 0) {
    prefix = prefix.slice(0, -1)
  }
  return `${prefix}${suffix}`
}

export function getProjectDirCandidateNamesForLookup(
  sanitizedName: string,
): string[] {
  const shortened = shortenProjectDirForEncryptedHome(sanitizedName)
  return shortened === sanitizedName
    ? [sanitizedName]
    : [sanitizedName, shortened]
}

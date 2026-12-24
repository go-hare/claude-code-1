/**
 * Manages plugin installation metadata stored in installed_plugins.json
 *
 * This module separates plugin installation state (global) from enabled/disabled
 * state (per-repository). The installed_plugins.json file tracks:
 * - Which plugins are installed globally
 * - Installation metadata (version, timestamps, paths)
 *
 * The enabled/disabled state remains in .claude/settings.json for per-repo control.
 *
 * Rationale: Installation is global (a plugin is either on disk or not), while
 * enabled/disabled state is per-repository (different projects may want different
 * plugins active).
 */

import { dirname, join, win32 } from 'path'
import {
  getActiveSessionFromAls,
  getBootstrapSessionHost,
  HostSlot,
  runWithSession,
} from '../sessionHost.js'
import { logForDebugging } from '../debug.js'
import { errorMessage, isENOENT, toError } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import { stripBOM } from '../jsonRead.js'
import { logError } from '../log.js'
import { getPlatform } from '../platform.js'
import {
  jsonParse,
  jsonStringify,
  writeFileSync_DEPRECATED,
} from '../slowOperations.js'
import {
  denyCommandProducerDir,
  emitCommandProducerDirsChanged,
} from './commandProducerDirs.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { isShuttingDown } from '../gracefulShutdown.js'
import { getPluginsDirectory } from './pluginDirectories.js'
import { isSourceAllowedByPolicy } from './marketplaceHelpers.js'
import {
  evaluateUserEnabledPluginStartupDownload,
  shouldSkipUninstalledProjectEnabledPlugin,
} from './projectPluginTrustGuard.js'
import {
  type InstalledPlugin,
  InstalledPluginsFileSchemaV1,
  InstalledPluginsFileSchemaV2,
  type InstalledPluginsFileV1,
  type InstalledPluginsFileV2,
  type MarketplaceSource,
  type PluginInstallationEntry,
  type PluginScope,
} from './schemas.js'

// Type alias for V2 plugins map
type InstalledPluginsMapV2 = Record<string, PluginInstallationEntry[]>

/**
 * Normalize a Windows project path so drive-letter case differences (e.g. `C:\foo`
 * vs `c:\foo`) and trailing separators match the same install record.
 */
export function normalizeWindowsProjectPath(
  projectPath: string,
  platform: string = getPlatform(),
): string {
  if (
    platform !== 'windows' ||
    /^\/(?!\/)/.test(projectPath) ||
    /^[\\/]{2}[?.][\\/]/.test(projectPath) ||
    /(^|[\\/])\.{1,2}([\\/]|$)/.test(projectPath)
  ) {
    return projectPath
  }
  const normalized = win32.normalize(projectPath)
  const stripped =
    normalized.length > win32.parse(normalized).root.length
      ? normalized.replace(/[\\/]+$/, '')
      : normalized
  return /^[a-z]:/i.test(stripped)
    ? stripped[0]!.toLowerCase() + stripped.slice(1)
    : stripped
}

export function sameProjectPath(
  a: string,
  b: string,
  platform: string = getPlatform(),
): boolean {
  return (
    normalizeWindowsProjectPath(a, platform) ===
    normalizeWindowsProjectPath(b, platform)
  )
}

function exactInstallMatch(
  entry: PluginInstallationEntry,
  scope: PluginScope,
  projectPath?: string,
): boolean {
  return entry.scope === scope && entry.projectPath === projectPath
}

function looseInstallMatch(
  entry: PluginInstallationEntry,
  scope: PluginScope,
  projectPath?: string,
  platform: string = getPlatform(),
): boolean {
  if (entry.scope !== scope) return false
  if (entry.projectPath === undefined || projectPath === undefined) {
    return entry.projectPath === projectPath
  }
  return sameProjectPath(entry.projectPath, projectPath, platform)
}

export function findInstallationIndex(
  installations: PluginInstallationEntry[] | undefined,
  scope: PluginScope,
  projectPath?: string,
  platform: string = getPlatform(),
): number {
  if (!installations) return -1
  const exact = installations.findIndex(e =>
    exactInstallMatch(e, scope, projectPath),
  )
  return exact >= 0
    ? exact
    : installations.findIndex(e =>
        looseInstallMatch(e, scope, projectPath, platform),
      )
}

export function findMatchingInstallations(
  installations: PluginInstallationEntry[] | undefined,
  scope: PluginScope,
  projectPath?: string,
  platform: string = getPlatform(),
): PluginInstallationEntry[] {
  const exact = (installations ?? []).filter(e =>
    exactInstallMatch(e, scope, projectPath),
  )
  if (exact.length > 0) return exact
  const idx = findInstallationIndex(installations, scope, projectPath, platform)
  return idx >= 0 && installations ? [installations[idx]!] : []
}

// Type for persistable scopes (excludes 'flag' which is session-only)
export type PersistableScope = Exclude<PluginScope, never> // All scopes are persistable in the schema

import { getOriginalCwd } from '../../bootstrap/state.js'
import { getCwd } from '../cwd.js'
import { getHeadForDir } from '../git/gitFilesystem.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from '../settings/settings.js'
import {
  resolveEnabledPluginScopesForInstallSync,
  shouldRunEnabledPluginsInstallSync,
} from './flagSettingsEnabledPlugins.js'
import { parsePluginIdentifier } from './pluginIdentifier.js'
import {
  copyPluginCacheOptionsFromPin,
  copyPluginToVersionedCache,
  getPluginCachePath,
  getVersionedCachePath,
} from './loader/cachePaths.js'
import {
  hasMatchingInstallRecord,
  syncExistingInstallationsForScope,
} from './syncPluginInstallations.js'

type HostInstalledPluginsState = {
  migrationCompleted: boolean
  installedPluginsCacheV2: InstalledPluginsFileV2 | null
  inMemoryInstalledPlugins: InstalledPluginsFileV2 | null
  enabledPluginsFetchPromise: Promise<void> | undefined
  enabledPluginsBeingFetched: Set<string>
}

const hostInstalledPluginsSlot = new HostSlot<HostInstalledPluginsState>(
  () => ({
    migrationCompleted: false,
    installedPluginsCacheV2: null,
    inMemoryInstalledPlugins: null,
    enabledPluginsFetchPromise: undefined,
    enabledPluginsBeingFetched: new Set(),
  }),
)

function getHostInstalledPluginsState(): HostInstalledPluginsState {
  return hostInstalledPluginsSlot.of(getBootstrapSessionHost())
}

/**
 * Get the path to the installed_plugins.json file
 */
export function getInstalledPluginsFilePath(): string {
  return join(getPluginsDirectory(), 'installed_plugins.json')
}

/**
 * Get the path to the legacy installed_plugins_v2.json file.
 * Used only during migration to consolidate into single file.
 */
export function getInstalledPluginsV2FilePath(): string {
  return join(getPluginsDirectory(), 'installed_plugins_v2.json')
}

/**
 * Clear the installed plugins cache
 * Call this when the file is modified to force a reload
 *
 * Note: This also clears the in-memory session state (inMemoryInstalledPlugins).
 * In most cases, this is only called during initialization or testing.
 * For background updates, use updateInstallationPathOnDisk() which preserves
 * the in-memory state.
 */
export function clearInstalledPluginsCache(): void {
  const state = getHostInstalledPluginsState()
  state.installedPluginsCacheV2 = null
  state.inMemoryInstalledPlugins = null
  logForDebugging('Cleared installed plugins cache')
}

/**
 * Migrate to single plugin file format.
 *
 * This consolidates the V1/V2 dual-file system into a single file:
 * 1. If installed_plugins_v2.json exists: copy to installed_plugins.json (version=2), delete V2 file
 * 2. If only installed_plugins.json exists with version=1: convert to version=2 in-place
 * 3. Clean up legacy non-versioned cache directories
 *
 * This migration runs once per session at startup.
 */
export function migrateToSinglePluginFile(): void {
  const state = getHostInstalledPluginsState()
  if (state.migrationCompleted) {
    return
  }

  const fs = getFsImplementation()
  const mainFilePath = getInstalledPluginsFilePath()
  const v2FilePath = getInstalledPluginsV2FilePath()

  try {
    // Case 1: Try renaming v2→main directly; ENOENT = v2 doesn't exist
    try {
      fs.renameSync(v2FilePath, mainFilePath)
      logForDebugging(
        `Renamed installed_plugins_v2.json to installed_plugins.json`,
      )
      // Clean up legacy cache directories
      const v2Data = loadInstalledPluginsV2()
      cleanupLegacyCache(v2Data)
      state.migrationCompleted = true
      return
    } catch (e) {
      if (!isENOENT(e)) throw e
    }

    // Case 2: v2 absent — try reading main; ENOENT = neither exists (case 3)
    let mainContent: string
    try {
      mainContent = fs.readFileSync(mainFilePath, { encoding: 'utf-8' })
    } catch (e) {
      if (!isENOENT(e)) throw e
      // Case 3: No file exists - nothing to migrate
      state.migrationCompleted = true
      return
    }

    const mainData = jsonParse(mainContent)
    const version = typeof mainData?.version === 'number' ? mainData.version : 1

    if (version === 1) {
      // Convert V1 to V2 format in-place
      const v1Data = InstalledPluginsFileSchemaV1().parse(mainData)
      const v2Data = migrateV1ToV2(v1Data)

      writeFileSync_DEPRECATED(mainFilePath, jsonStringify(v2Data, null, 2), {
        encoding: 'utf-8',
        flush: true,
      })
      logForDebugging(
        `Converted installed_plugins.json from V1 to V2 format (${Object.keys(v1Data.plugins).length} plugins)`,
      )

      // Clean up legacy cache directories
      cleanupLegacyCache(v2Data)
    }
    // If version=2, already in correct format, no action needed

    state.migrationCompleted = true
  } catch (error) {
    const errorMsg = errorMessage(error)
    logForDebugging(`Failed to migrate plugin files: ${errorMsg}`, {
      level: 'error',
    })
    logError(toError(error))
    // Mark as completed to avoid retrying failed migration
    state.migrationCompleted = true
  }
}

/**
 * Clean up legacy non-versioned cache directories.
 *
 * Legacy cache structure: ~/.claude/plugins/cache/{plugin-name}/
 * Versioned cache structure: ~/.claude/plugins/cache/{marketplace}/{plugin}/{version}/
 *
 * This function removes legacy directories that are not referenced by any installation.
 */
function cleanupLegacyCache(v2Data: InstalledPluginsFileV2): void {
  const fs = getFsImplementation()
  const cachePath = getPluginCachePath()
  try {
    // Collect all install paths that are referenced
    const referencedPaths = new Set<string>()
    for (const installations of Object.values(v2Data.plugins)) {
      for (const entry of installations) {
        referencedPaths.add(entry.installPath)
      }
    }

    // List top-level directories in cache
    const entries = fs.readdirSync(cachePath)

    for (const dirent of entries) {
      if (!dirent.isDirectory()) {
        continue
      }

      const entry = dirent.name
      const entryPath = join(cachePath, entry)

      // Check if this is a versioned cache (marketplace dir with plugin/version subdirs)
      // or a legacy cache (flat plugin directory)
      const subEntries = fs.readdirSync(entryPath)
      const hasVersionedStructure = subEntries.some(subDirent => {
        if (!subDirent.isDirectory()) return false
        const subPath = join(entryPath, subDirent.name)
        // Check if subdir contains version directories (semver-like or hash)
        const versionEntries = fs.readdirSync(subPath)
        return versionEntries.some(vDirent => vDirent.isDirectory())
      })

      if (hasVersionedStructure) {
        // This is a marketplace directory with versioned structure - skip
        continue
      }

      // This is a legacy flat cache directory
      // Check if it's referenced by any installation
      if (!referencedPaths.has(entryPath)) {
        // Not referenced - safe to delete
        fs.rmSync(entryPath, { recursive: true, force: true })
        logForDebugging(`Cleaned up legacy cache directory: ${entry}`)
      }
    }
  } catch (error) {
    const errorMsg = errorMessage(error)
    logForDebugging(`Failed to clean up legacy cache: ${errorMsg}`, {
      level: 'warn',
    })
  }
}

/**
 * Reset migration state (for testing)
 */
export function resetMigrationState(): void {
  getHostInstalledPluginsState().migrationCompleted = false
}

/**
 * Read raw file data from installed_plugins.json
 * Returns null if file doesn't exist.
 * Throws error if file exists but can't be parsed.
 */
function readInstalledPluginsFileRaw(): {
  version: number
  data: unknown
} | null {
  const fs = getFsImplementation()
  const filePath = getInstalledPluginsFilePath()

  let fileContent: string
  try {
    fileContent = fs.readFileSync(filePath, { encoding: 'utf-8' })
  } catch (e) {
    if (isENOENT(e)) {
      return null
    }
    throw e
  }
  const data = jsonParse(fileContent)
  const version = typeof data?.version === 'number' ? data.version : 1
  return { version, data }
}

/**
 * Migrate V1 data to V2 format.
 * All V1 plugins are migrated to 'user' scope since V1 had no scope concept.
 */
function migrateV1ToV2(v1Data: InstalledPluginsFileV1): InstalledPluginsFileV2 {
  const v2Plugins: InstalledPluginsMapV2 = {}

  for (const [pluginId, plugin] of Object.entries(v1Data.plugins)) {
    // V2 format uses versioned cache path: ~/.claude/plugins/cache/{marketplace}/{plugin}/{version}
    // Compute it from pluginId and version instead of using the V1 installPath
    const versionedCachePath = getVersionedCachePath(pluginId, plugin.version)

    v2Plugins[pluginId] = [
      {
        scope: 'user', // Default all existing installs to user scope
        installPath: versionedCachePath,
        version: plugin.version,
        installedAt: plugin.installedAt,
        lastUpdated: plugin.lastUpdated,
        gitCommitSha: plugin.gitCommitSha,
      },
    ]
  }

  return { version: 2, plugins: v2Plugins }
}

/**
 * Load installed plugins in V2 format.
 *
 * Reads from installed_plugins.json. If file has version=1,
 * converts to V2 format in memory.
 *
 * @returns V2 format data with array-per-plugin structure
 */
export function loadInstalledPluginsV2(): InstalledPluginsFileV2 {
  const state = getHostInstalledPluginsState()
  // Return cached V2 data if available
  if (state.installedPluginsCacheV2 !== null) {
    return state.installedPluginsCacheV2
  }

  const filePath = getInstalledPluginsFilePath()

  try {
    const rawData = readInstalledPluginsFileRaw()

    if (rawData) {
      if (rawData.version === 2) {
        // V2 format - validate and return
        const validated = InstalledPluginsFileSchemaV2().parse(rawData.data)
        state.installedPluginsCacheV2 = validated
        logForDebugging(
          `Loaded ${Object.keys(validated.plugins).length} installed plugins from ${filePath}`,
        )
        return validated
      }

      // V1 format - convert to V2
      const v1Validated = InstalledPluginsFileSchemaV1().parse(rawData.data)
      const v2Data = migrateV1ToV2(v1Validated)
      state.installedPluginsCacheV2 = v2Data
      logForDebugging(
        `Loaded and converted ${Object.keys(v1Validated.plugins).length} plugins from V1 format`,
      )
      return v2Data
    }

    // File doesn't exist - return empty V2
    logForDebugging(
      `installed_plugins.json doesn't exist, returning empty V2 object`,
    )
    state.installedPluginsCacheV2 = { version: 2, plugins: {} }
    return state.installedPluginsCacheV2
  } catch (error) {
    const errorMsg = errorMessage(error)
    logForDebugging(
      `Failed to load installed_plugins.json: ${errorMsg}. Starting with empty state.`,
      { level: 'error' },
    )
    logError(toError(error))

    state.installedPluginsCacheV2 = { version: 2, plugins: {} }
    return state.installedPluginsCacheV2
  }
}

/**
 * Save installed plugins in V2 format to installed_plugins.json.
 * This is the single source of truth after V1/V2 consolidation.
 */
function saveInstalledPluginsV2(data: InstalledPluginsFileV2): void {
  const fs = getFsImplementation()
  const filePath = getInstalledPluginsFilePath()

  try {
    fs.mkdirSync(getPluginsDirectory())

    const jsonContent = jsonStringify(data, null, 2)
    writeFileSync_DEPRECATED(filePath, jsonContent, {
      encoding: 'utf-8',
      flush: true,
    })

    // Update cache
    getHostInstalledPluginsState().installedPluginsCacheV2 = data

    logForDebugging(
      `Saved ${Object.keys(data.plugins).length} installed plugins to ${filePath}`,
    )
  } catch (error) {
    const _errorMsg = errorMessage(error)
    logError(toError(error))
    throw error
  }
}

/**
 * Add or update a plugin installation entry at a specific scope.
 * Used for V2 format where each plugin has an array of installations.
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 * @param scope - Installation scope (managed/user/project/local)
 * @param installPath - Path to versioned plugin directory
 * @param metadata - Additional installation metadata
 * @param projectPath - Project path (required for project/local scopes)
 */
export function addPluginInstallation(
  pluginId: string,
  scope: PersistableScope,
  installPath: string,
  metadata: Partial<PluginInstallationEntry>,
  projectPath?: string,
): void {
  const data = loadInstalledPluginsFromDisk()

  // Get or create array for this plugin
  const installations = data.plugins[pluginId] || []

  // Find existing entry for this scope+projectPath
  const existingIndex = findInstallationIndex(installations, scope, projectPath)

  const newEntry: PluginInstallationEntry = {
    scope,
    installPath,
    version: metadata.version,
    installedAt: metadata.installedAt || new Date().toISOString(),
    lastUpdated: new Date().toISOString(),
    gitCommitSha: metadata.gitCommitSha,
    ...(projectPath && { projectPath }),
    // densable 2.1.229 #4 — command-source grant + producer paths
    ...(metadata.sourceCommand !== undefined && {
      sourceCommand: metadata.sourceCommand,
    }),
    ...(metadata.sourceProducerPath !== undefined && {
      sourceProducerPath: metadata.sourceProducerPath,
    }),
    ...(metadata.previousProducerPaths !== undefined && {
      previousProducerPaths: metadata.previousProducerPaths,
    }),
  }

  if (existingIndex >= 0) {
    installations[existingIndex] = newEntry
    logForDebugging(`Updated installation for ${pluginId} at scope ${scope}`)
  } else {
    installations.push(newEntry)
    logForDebugging(`Added installation for ${pluginId} at scope ${scope}`)
  }

  data.plugins[pluginId] = installations
  saveInstalledPluginsV2(data)
}

/**
 * Remove a plugin installation entry from a specific scope.
 *
 * densable gUo/Dz_: collect sourceProducerPath + previousProducerPaths from the
 * removed entry, zvt each with emit:false, then one qvt if any producers found.
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 * @param scope - Installation scope to remove
 * @param projectPath - Project path (for project/local scopes)
 */
export function removePluginInstallation(
  pluginId: string,
  scope: PersistableScope,
  projectPath?: string,
): void {
  const data = loadInstalledPluginsFromDisk()
  const installations = data.plugins[pluginId]

  if (!installations) {
    return
  }

  // densable Dz_: gather producer dirs from the installation being removed
  const producerDirs: string[] = []
  const matched = findMatchingInstallations(installations, scope, projectPath)
  const matchedSet = new Set(matched)
  data.plugins[pluginId] = installations.filter(entry => {
    const match = matchedSet.has(entry)
    if (match) {
      if (entry.sourceProducerPath) {
        producerDirs.push(entry.sourceProducerPath)
      }
      for (const p of entry.previousProducerPaths ?? []) {
        if (p) producerDirs.push(p)
      }
    }
    return !match
  })

  // Remove plugin entirely if no installations left
  if (data.plugins[pluginId].length === 0) {
    delete data.plugins[pluginId]
  }

  saveInstalledPluginsV2(data)
  logForDebugging(`Removed installation for ${pluginId} at scope ${scope}`)

  // densable gUo: batch zvt({emit:false}) then single qvt
  if (producerDirs.length > 0) {
    for (const dir of producerDirs) {
      denyCommandProducerDir(dir, { emit: false })
    }
    emitCommandProducerDirsChanged()
  }
}

// =============================================================================
// In-Memory vs Disk State Management (for non-in-place updates)
// =============================================================================

/**
 * Get the in-memory installed plugins (session state).
 * This snapshot is loaded at startup and used for the entire session.
 * It is NOT updated by background operations.
 *
 * @returns V2 format data representing the session's view of installed plugins
 */
export function getInMemoryInstalledPlugins(): InstalledPluginsFileV2 {
  const state = getHostInstalledPluginsState()
  if (state.inMemoryInstalledPlugins === null) {
    state.inMemoryInstalledPlugins = loadInstalledPluginsV2()
  }
  return state.inMemoryInstalledPlugins
}

/**
 * Load installed plugins directly from disk, bypassing all caches.
 * Used by background updater to check for changes without affecting
 * the running session's view.
 *
 * @returns V2 format data read fresh from disk
 */
/**
 * Official 2.1.334 (#464): strict disk read used before write operations
 * (`addInstalledPlugin`, `updateInstallationPathOnDisk`). Returns empty V2 only
 * when `installed_plugins.json` does not exist; throws on read/parse failure so
 * an install never overwrites and drops other plugins' records.
 */
export function loadInstalledPluginsFromDiskStrict(): InstalledPluginsFileV2 {
  const rawData = readInstalledPluginsFileRaw()
  if (!rawData) {
    return { version: 2, plugins: {} }
  }
  if (rawData.version === 2) {
    return InstalledPluginsFileSchemaV2().parse(rawData.data)
  }
  const v1Data = InstalledPluginsFileSchemaV1().parse(rawData.data)
  return migrateV1ToV2(v1Data)
}

export function loadInstalledPluginsFromDisk(): InstalledPluginsFileV2 {
  try {
    return loadInstalledPluginsFromDiskStrict()
  } catch (error) {
    const errorMsg = errorMessage(error)
    logForDebugging(`Failed to load installed plugins from disk: ${errorMsg}`, {
      level: 'error',
    })
    return { version: 2, plugins: {} }
  }
}

/**
 * Update a plugin's install path on disk only, without modifying in-memory state.
 * Used by background updater to record new version on disk while session
 * continues using the old version.
 *
 * densable 2.1.229 #4: optional command-source consent/producer fields from
 * R0v update path (sourceCommand / sourceProducerPath / previousProducerPaths).
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 * @param scope - Installation scope
 * @param projectPath - Project path (for project/local scopes)
 * @param newPath - New install path (to new version directory)
 * @param newVersion - New version string
 */
export function updateInstallationPathOnDisk(
  pluginId: string,
  scope: PersistableScope,
  projectPath: string | undefined,
  newPath: string,
  newVersion: string,
  gitCommitSha?: string,
  commandSourceMeta?: {
    sourceCommand?: string
    sourceProducerPath?: string
    previousProducerPaths?: string[]
  },
): void {
  const diskData = loadInstalledPluginsFromDiskStrict()
  const installations = diskData.plugins[pluginId]

  if (!installations) {
    logForDebugging(
      `Cannot update ${pluginId} on disk: plugin not found in installed plugins`,
    )
    return
  }

  const idx = findInstallationIndex(installations, scope, projectPath)
  const entry = idx >= 0 ? installations[idx] : undefined

  if (entry) {
    entry.installPath = newPath
    entry.version = newVersion
    entry.lastUpdated = new Date().toISOString()
    if (gitCommitSha !== undefined) {
      entry.gitCommitSha = gitCommitSha
    }
    if (commandSourceMeta?.sourceCommand !== undefined) {
      entry.sourceCommand = commandSourceMeta.sourceCommand
    }
    if (commandSourceMeta?.sourceProducerPath !== undefined) {
      entry.sourceProducerPath = commandSourceMeta.sourceProducerPath
    }
    if (commandSourceMeta?.previousProducerPaths !== undefined) {
      entry.previousProducerPaths = commandSourceMeta.previousProducerPaths
    }

    const filePath = getInstalledPluginsFilePath()

    // Write to single file (V2 format with version=2)
    writeFileSync_DEPRECATED(filePath, jsonStringify(diskData, null, 2), {
      encoding: 'utf-8',
      flush: true,
    })

    // Clear cache since disk changed, but do NOT update inMemoryInstalledPlugins
    getHostInstalledPluginsState().installedPluginsCacheV2 = null

    logForDebugging(
      `Updated ${pluginId} on disk to version ${newVersion} at ${newPath}`,
    )
  } else {
    logForDebugging(
      `Cannot update ${pluginId} on disk: no installation for scope ${scope}`,
    )
  }
  // Note: inMemoryInstalledPlugins is NOT updated
}

/**
 * Check if there are pending updates (disk differs from memory).
 * This happens when background updater has downloaded new versions.
 *
 * @returns true if any plugin has a different install path on disk vs memory
 */
export function hasPendingUpdates(): boolean {
  const memoryState = getInMemoryInstalledPlugins()
  const diskState = loadInstalledPluginsFromDisk()

  for (const [pluginId, diskInstallations] of Object.entries(
    diskState.plugins,
  )) {
    const memoryInstallations = memoryState.plugins[pluginId]
    if (!memoryInstallations) continue

    for (const diskEntry of diskInstallations) {
      const idx = findInstallationIndex(
        memoryInstallations,
        diskEntry.scope,
        diskEntry.projectPath,
      )
      const memoryEntry = idx >= 0 ? memoryInstallations[idx] : undefined
      if (memoryEntry && memoryEntry.installPath !== diskEntry.installPath) {
        return true // Disk has different version than memory
      }
    }
  }

  return false
}

/**
 * Get the count of pending updates (installations where disk differs from memory).
 *
 * @returns Number of installations with pending updates
 */
export function getPendingUpdateCount(): number {
  let count = 0
  const memoryState = getInMemoryInstalledPlugins()
  const diskState = loadInstalledPluginsFromDisk()

  for (const [pluginId, diskInstallations] of Object.entries(
    diskState.plugins,
  )) {
    const memoryInstallations = memoryState.plugins[pluginId]
    if (!memoryInstallations) continue

    for (const diskEntry of diskInstallations) {
      const idx = findInstallationIndex(
        memoryInstallations,
        diskEntry.scope,
        diskEntry.projectPath,
      )
      const memoryEntry = idx >= 0 ? memoryInstallations[idx] : undefined
      if (memoryEntry && memoryEntry.installPath !== diskEntry.installPath) {
        count++
      }
    }
  }

  return count
}

/**
 * Get details about pending updates for display.
 *
 * @returns Array of objects with pluginId, scope, oldVersion, newVersion
 */
export function getPendingUpdatesDetails(): Array<{
  pluginId: string
  scope: string
  oldVersion: string
  newVersion: string
}> {
  const updates: Array<{
    pluginId: string
    scope: string
    oldVersion: string
    newVersion: string
  }> = []

  const memoryState = getInMemoryInstalledPlugins()
  const diskState = loadInstalledPluginsFromDisk()

  for (const [pluginId, diskInstallations] of Object.entries(
    diskState.plugins,
  )) {
    const memoryInstallations = memoryState.plugins[pluginId]
    if (!memoryInstallations) continue

    for (const diskEntry of diskInstallations) {
      const idx = findInstallationIndex(
        memoryInstallations,
        diskEntry.scope,
        diskEntry.projectPath,
      )
      const memoryEntry = idx >= 0 ? memoryInstallations[idx] : undefined
      if (memoryEntry && memoryEntry.installPath !== diskEntry.installPath) {
        updates.push({
          pluginId,
          scope: diskEntry.scope,
          oldVersion: memoryEntry.version || 'unknown',
          newVersion: diskEntry.version || 'unknown',
        })
      }
    }
  }

  return updates
}

/**
 * Reset the in-memory session state.
 * This should only be called at startup or for testing.
 */
export function resetInMemoryState(): void {
  getHostInstalledPluginsState().inMemoryInstalledPlugins = null
}

/**
 * Initialize the versioned plugins system.
 * This triggers V1→V2 migration and initializes the in-memory session state.
 *
 * This should be called early during startup in all modes (REPL and headless).
 *
 * @returns Promise that resolves when initialization is complete
 */
export async function initializeVersionedPlugins(): Promise<void> {
  // Step 1: Migrate to single file format (consolidates V1/V2 files, cleans up legacy cache)
  migrateToSinglePluginFile()

  // Step 2: Sync enabledPlugins from settings.json to installed_plugins.json
  // This must complete before CLI exits (especially in headless mode)
  try {
    await migrateFromEnabledPlugins()
  } catch (error) {
    logError(error)
  }

  // Step 3: Initialize in-memory session state
  // Calling getInMemoryInstalledPlugins triggers:
  // 1. Loading from disk
  // 2. Caching in inMemoryInstalledPlugins for session state
  const data = getInMemoryInstalledPlugins()
  logForDebugging(
    `Initialized versioned plugins system with ${Object.keys(data.plugins).length} plugins`,
  )
}

/** densable `TB` / `XX("installed", Fs())` — leftover-wired pluginRegistry key. */
export function installedPluginsRegistryKey(
  pluginsDir: string = getPluginsDirectory(),
): { namespace: 'pluginRegistry'; file: 'installed' } | null {
  if (pluginsDir !== join(getClaudeConfigHomeDir(), 'plugins')) {
    return null
  }
  return { namespace: 'pluginRegistry', file: 'installed' }
}

/**
 * Remove all plugin entries belonging to a specific marketplace from installed_plugins.json.
 *
 * Official `_0n`/`ame` V5 RMW is `j0n` → `z0n`/`qBo`/`F0n` (bodies UNKNOWN).
 * Disk path stays `IR` + `N0n(r)` 1-arg.
 *
 * @param marketplaceName - The marketplace name (matched against `@{name}` suffix)
 * @returns orphanedPaths (for markPluginVersionOrphaned) and removedPluginIds
 *   (for deletePluginOptions) from the removed entries
 */
export async function removeAllPluginsForMarketplace(
  marketplaceName: string,
  _storageV5?: unknown,
): Promise<{
  orphanedPaths: string[]
  removedPluginIds: string[]
}> {
  void _storageV5
  if (!marketplaceName) {
    return { orphanedPaths: [], removedPluginIds: [] }
  }

  const data = loadInstalledPluginsFromDisk()
  const suffix = `@${marketplaceName}`
  const orphanedPaths = new Set<string>()
  const removedPluginIds: string[] = []

  for (const pluginId of Object.keys(data.plugins)) {
    if (!pluginId.endsWith(suffix)) {
      continue
    }

    for (const entry of data.plugins[pluginId] ?? []) {
      if (entry.installPath) {
        orphanedPaths.add(entry.installPath)
      }
    }

    delete data.plugins[pluginId]
    removedPluginIds.push(pluginId)
    logForDebugging(
      `Removed installed plugin for marketplace removal: ${pluginId}`,
    )
  }

  if (removedPluginIds.length > 0) {
    saveInstalledPluginsV2(data)
  }

  return { orphanedPaths: Array.from(orphanedPaths), removedPluginIds }
}

/**
 * Predicate: is this installation relevant to the current project context?
 *
 * V2 installed_plugins.json may contain project-scoped entries from OTHER
 * projects (a single user-level file tracks all scopes). Callers asking
 * "is this plugin installed" almost always mean "installed in a way that's
 * active here" — not "installed anywhere on this machine". See #29608:
 * DiscoverPlugins.tsx was hiding plugins that were only installed in an
 * unrelated project.
 *
 * - user/managed scopes: always relevant (global)
 * - project/local scopes: only if projectPath matches the current project
 *
 * getOriginalCwd() (not getCwd()) because "current project" is where Claude
 * Code was launched from, not wherever the working directory has drifted to.
 */
export function isInstallationRelevantToCurrentProject(
  inst: PluginInstallationEntry,
): boolean {
  if (inst.scope === 'user' || inst.scope === 'managed') return true
  if (!inst.projectPath) return false
  return sameProjectPath(inst.projectPath, getOriginalCwd())
}

/**
 * Check if a plugin is installed in a way relevant to the current project.
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 * @returns True if the plugin has a user/managed-scoped installation, OR a
 *   project/local-scoped installation whose projectPath matches the current
 *   project. Returns false for plugins only installed in other projects.
 */
export function isPluginInstalled(pluginId: string): boolean {
  const v2Data = loadInstalledPluginsV2()
  const installations = v2Data.plugins[pluginId]
  if (!installations || installations.length === 0) {
    return false
  }
  if (!installations.some(isInstallationRelevantToCurrentProject)) {
    return false
  }
  // Plugins are loaded from settings.enabledPlugins
  // If settings.enabledPlugins and installed_plugins.json diverge
  // (via settings.json clobber), return false
  return getSettings_DEPRECATED().enabledPlugins?.[pluginId] !== undefined
}

/**
 * True only if the plugin has a USER or MANAGED scope installation.
 *
 * Use this in UI flows that decide whether to offer installation at all.
 * A user/managed-scope install means the plugin is available everywhere —
 * there's nothing the user can add. A project/local-scope install means the
 * user might still want to install at user scope to make it global.
 *
 * gh-29997 / gh-29240 / gh-29392: the browse UI was blocking on
 * isPluginInstalled() which returns true for project-scope installs,
 * preventing users from adding a user-scope entry for the same plugin.
 * The backend (installPluginOp → addInstalledPlugin) already supports
 * multiple scope entries per plugin — only the UI gate was wrong.
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 */
export function isPluginGloballyInstalled(pluginId: string): boolean {
  const v2Data = loadInstalledPluginsV2()
  const installations = v2Data.plugins[pluginId]
  if (!installations || installations.length === 0) {
    return false
  }
  const hasGlobalEntry = installations.some(
    entry => entry.scope === 'user' || entry.scope === 'managed',
  )
  if (!hasGlobalEntry) return false
  // Same settings divergence guard as isPluginInstalled — if enabledPlugins
  // was clobbered, treat as not-installed so the user can re-enable.
  return getSettings_DEPRECATED().enabledPlugins?.[pluginId] !== undefined
}

/**
 * Add or update a plugin's installation metadata
 *
 * Implements double-write: updates both V1 and V2 files.
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 * @param metadata - Installation metadata
 * @param scope - Installation scope (defaults to 'user' for backward compatibility)
 * @param projectPath - Project path (for project/local scopes)
 */
export type InstalledPluginWriteMetadata = InstalledPlugin & {
  /** densable 2.1.229 #4 — accepted command consent key (HK) */
  sourceCommand?: string
  sourceProducerPath?: string
  previousProducerPaths?: string[]
  /** Official 2.1.340 (#170) — third-party marketplace listing snapshot at install time */
  pinnedListing?: PluginInstallationEntry['pinnedListing']
}

export function addInstalledPlugin(
  pluginId: string,
  metadata: InstalledPluginWriteMetadata,
  scope: PersistableScope = 'user',
  projectPath?: string,
): void {
  const v2Data = loadInstalledPluginsFromDiskStrict()
  const v2Entry: PluginInstallationEntry = {
    scope,
    installPath: metadata.installPath,
    version: metadata.version,
    installedAt: metadata.installedAt,
    lastUpdated: metadata.lastUpdated,
    gitCommitSha: metadata.gitCommitSha,
    ...(projectPath && { projectPath }),
    // densable 2.1.229 #4 — command-source grant + producer paths
    ...(metadata.sourceCommand !== undefined && {
      sourceCommand: metadata.sourceCommand,
    }),
    ...(metadata.sourceProducerPath !== undefined && {
      sourceProducerPath: metadata.sourceProducerPath,
    }),
    ...(metadata.previousProducerPaths !== undefined && {
      previousProducerPaths: metadata.previousProducerPaths,
    }),
    ...(metadata.pinnedListing !== undefined && {
      pinnedListing: metadata.pinnedListing,
    }),
  }

  // Get or create array for this plugin (preserves other scope installations)
  const installations = v2Data.plugins[pluginId] || []

  // Find existing entry for this scope+projectPath
  const existingIndex = findInstallationIndex(installations, scope, projectPath)

  const isUpdate = existingIndex >= 0
  if (isUpdate) {
    installations[existingIndex] = v2Entry
  } else {
    installations.push(v2Entry)
  }

  v2Data.plugins[pluginId] = installations
  saveInstalledPluginsV2(v2Data)

  logForDebugging(
    `${isUpdate ? 'Updated' : 'Added'} installed plugin: ${pluginId} (scope: ${scope})`,
  )
}

/**
 * Remove a plugin from the installed plugins registry
 * This should be called when a plugin is uninstalled.
 *
 * Note: This function only updates the registry file. To fully uninstall,
 * call deletePluginCache() afterward to remove the physical files.
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 * @returns The removed plugin metadata, or undefined if it wasn't installed
 */
export function removeInstalledPlugin(
  pluginId: string,
): InstalledPlugin | undefined {
  const v2Data = loadInstalledPluginsFromDiskStrict()
  const installations = v2Data.plugins[pluginId]

  if (!installations || installations.length === 0) {
    return undefined
  }

  // Extract V1-compatible metadata from first installation for return value
  const firstInstall = installations[0]
  const metadata: InstalledPlugin | undefined = firstInstall
    ? {
        version: firstInstall.version || 'unknown',
        installedAt: firstInstall.installedAt || new Date().toISOString(),
        lastUpdated: firstInstall.lastUpdated,
        installPath: firstInstall.installPath,
        gitCommitSha: firstInstall.gitCommitSha,
      }
    : undefined

  delete v2Data.plugins[pluginId]
  saveInstalledPluginsV2(v2Data)

  logForDebugging(`Removed installed plugin: ${pluginId}`)

  return metadata
}

/**
 * Delete a plugin's cache directory
 * This physically removes the plugin files from disk
 *
 * @param installPath - Absolute path to the plugin's cache directory
 */
/**
 * Export getGitCommitSha for use by pluginInstallationHelpers
 */
export { getGitCommitSha }

export function deletePluginCache(installPath: string): void {
  const fs = getFsImplementation()

  try {
    fs.rmSync(installPath, { recursive: true, force: true })
    logForDebugging(`Deleted plugin cache at ${installPath}`)

    // Clean up empty parent plugin directory (cache/{marketplace}/{plugin})
    // Versioned paths have structure: cache/{marketplace}/{plugin}/{version}
    const cachePath = getPluginCachePath()
    if (installPath.includes('/cache/') && installPath.startsWith(cachePath)) {
      const pluginDir = dirname(installPath) // e.g., cache/{marketplace}/{plugin}
      if (pluginDir !== cachePath && pluginDir.startsWith(cachePath)) {
        try {
          const contents = fs.readdirSync(pluginDir)
          if (contents.length === 0) {
            fs.rmdirSync(pluginDir)
            logForDebugging(`Deleted empty plugin directory at ${pluginDir}`)
          }
        } catch {
          // Parent dir doesn't exist or isn't readable — skip cleanup
        }
      }
    }
  } catch (error) {
    const errorMsg = errorMessage(error)
    logError(toError(error))
    throw new Error(
      `Failed to delete plugin cache at ${installPath}: ${errorMsg}`,
    )
  }
}

/**
 * Get the git commit SHA from a git repository directory
 * Returns undefined if not a git repo or if operation fails
 */
async function getGitCommitSha(dirPath: string): Promise<string | undefined> {
  const sha = await getHeadForDir(dirPath)
  return sha ?? undefined
}

/**
 * Try to read version from plugin manifest
 */
function getPluginVersionFromManifest(
  pluginCachePath: string,
  pluginId: string,
): string {
  const fs = getFsImplementation()
  const manifestPath = join(pluginCachePath, '.claude-plugin', 'plugin.json')

  try {
    const manifestContent = fs.readFileSync(manifestPath, { encoding: 'utf-8' })
    const manifest = jsonParse(stripBOM(manifestContent))
    return manifest.version || 'unknown'
  } catch {
    logForDebugging(`Could not read version from manifest for ${pluginId}`)
    return 'unknown'
  }
}

/**
 * Sync installed_plugins.json with enabledPlugins from settings
 *
 * Checks the schema version and only updates if:
 * - File doesn't exist (version 0 → current)
 * - Schema version is outdated (old version → current)
 * - New plugins appear in enabledPlugins
 *
 * This version-based approach makes it easy to add new fields in the future:
 * 1. Increment CURRENT_SCHEMA_VERSION
 * 2. Add migration logic for the new version
 * 3. File is automatically updated on next startup
 *
 * For each plugin in enabledPlugins that's not in installed_plugins.json:
 * - Queries marketplace to get actual install path
 * - Extracts version from manifest if available
 * - Captures git commit SHA for git-based plugins
 *
 * Being present in enabledPlugins (whether true or false) indicates the plugin
 * has been installed. The enabled/disabled state remains in settings.json.
 */
/**
 * Official 2.1.328 `$t` (#643) — true when a managed-settings plugin has its
 * own external git repository (`github`, `url`, or `git-subdir`) outside the
 * official marketplace and is therefore eligible for background fetching into
 * the plugin cache for a later session.
 */
export function isManagedExternalGitPluginCandidate(
  pluginId: string,
  source: unknown,
  scope: PluginScope,
): boolean {
  if (scope !== 'managed') return false
  if (pluginId.endsWith('@claude-plugins-official')) return false
  if (!source || typeof source !== 'object') return false
  const srcType = (source as { source?: unknown }).source
  return srcType === 'github' || srcType === 'url' || srcType === 'git-subdir'
}

export type UncachedManagedExternalPlugin = {
  pluginId: string
  entry: unknown
  marketplaceInstallLocation: string
  marketplaceSource?: MarketplaceSource
}

/** Return any in-flight background fetch of managed external git plugins (#643). */
export function getInFlightManagedExternalPluginFetch():
  | Promise<void>
  | undefined {
  return getHostInstalledPluginsState().enabledPluginsFetchPromise
}

/**
 * Official 2.1.328 `iNi` (#643) — schedule a background fetch of managed
 * external git plugins (`github`, `url`, `git-subdir`) that were not yet in the
 * plugin cache during `migrateFromEnabledPlugins`, so a subsequent session can
 * load them immediately. Respects `CLAUDE_CODE_SYNC_PLUGIN_INSTALL`,
 * `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, process exit, plugin & marketplace
 * source policy blocks, and in-flight dedupe.
 */
export function scheduleManagedExternalPluginBackgroundFetch(
  candidates: readonly UncachedManagedExternalPlugin[],
  options?: {
    fetcher?: (candidate: UncachedManagedExternalPlugin) => Promise<boolean>
    onFetchedAny?: () => Promise<void>
    isTrafficDisabled?: () => boolean
    isBlockedByPolicy?: (pluginId: string) => boolean
    isExiting?: () => boolean
    isMarketplaceSourceBlocked?: (
      source: MarketplaceSource | undefined,
    ) => boolean
  },
): Promise<void> | undefined {
  if (candidates.length === 0) return undefined
  if (process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL) return undefined
  const state = getHostInstalledPluginsState()
  const captured = getActiveSessionFromAls()
  const trafficDisabled =
    options?.isTrafficDisabled ??
    (() => Boolean(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC))
  const blockedCheck = options?.isBlockedByPolicy ?? (() => false)
  const exitingCheck = options?.isExiting ?? isShuttingDown
  const marketplaceSourceBlockedCheck =
    options?.isMarketplaceSourceBlocked ??
    (source => source !== undefined && !isSourceAllowedByPolicy(source))

  const toFetch = candidates.filter(
    c => !state.enabledPluginsBeingFetched.has(c.pluginId),
  )
  if (toFetch.length === 0) return state.enabledPluginsFetchPromise

  for (const c of toFetch) {
    state.enabledPluginsBeingFetched.add(c.pluginId)
  }

  const prev = state.enabledPluginsFetchPromise ?? Promise.resolve()
  const runFetch = async () => {
    let fetchedAny = false
    for (const candidate of toFetch) {
      if (exitingCheck()) {
        logForDebugging(
          `Not fetching external plugin ${candidate.pluginId}: exiting`,
        )
        continue
      }
      if (trafficDisabled()) {
        logForDebugging(
          `Not fetching external plugin ${candidate.pluginId}: CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC is set; a plugin reload (/reload-plugins) fetches it`,
          { level: 'warn' },
        )
        continue
      }
      if (
        blockedCheck(candidate.pluginId) ||
        marketplaceSourceBlockedCheck(candidate.marketplaceSource)
      ) {
        logForDebugging(
          `Not fetching external plugin ${candidate.pluginId}: blocked by policy`,
        )
        continue
      }
      logForDebugging(
        `Fetching external plugin ${candidate.pluginId} into the cache`,
      )
      try {
        if (options?.fetcher) {
          if (await options.fetcher(candidate)) {
            fetchedAny = true
          }
        } else {
          const { cacheAndRegisterPlugin } = await import(
            './pluginInstallationHelpers.js'
          )
          await cacheAndRegisterPlugin(
            candidate.pluginId,
            candidate.entry as Parameters<typeof cacheAndRegisterPlugin>[1],
            'managed',
            undefined,
          )
          fetchedAny = true
        }
      } catch (err) {
        logForDebugging(
          `Failed background fetch of managed external plugin ${candidate.pluginId}: ${errorMessage(err)}`,
          { level: 'warn' },
        )
      }
    }
    if (fetchedAny) {
      if (options?.onFetchedAny) {
        await options.onFetchedAny()
      } else {
        await migrateFromEnabledPlugins({ fetchMissing: false })
      }
    }
  }
  const next = prev
    .then(() => {
      if (captured !== undefined && getActiveSessionFromAls() !== captured) {
        return runWithSession(captured, runFetch)
      }
      return runFetch()
    })
    .catch(err => {
      logError(err)
    })
    .finally(() => {
      for (const c of toFetch) {
        state.enabledPluginsBeingFetched.delete(c.pluginId)
      }
      if (state.enabledPluginsFetchPromise === next) {
        state.enabledPluginsFetchPromise = undefined
      }
    })

  state.enabledPluginsFetchPromise = next
  return next
}

export async function migrateFromEnabledPlugins(opts?: {
  /** Official 2.1.328 (#643): fetch missing managed external git plugins in background. Default true. */
  fetchMissing?: boolean
  /**
   * Official 2.1.334 (#432 `jHi(e, canRecordNow)`): when provided, only merge
   * newly materialized/found records that are still absent from disk, and
   * abort early if `canRecordNow()` returns false.
   */
  canRecordNow?: () => boolean
}): Promise<void> {
  if (opts?.canRecordNow?.() === false) {
    return
  }
  const recordMissingOnly = opts?.canRecordNow !== undefined

  // Use merged settings for shouldSkipSync check
  const settings = getSettings_DEPRECATED()
  const enabledPlugins = settings.enabledPlugins || {}
  const flagEnabled = getSettingsForSource('flagSettings')?.enabledPlugins || {}
  const policyEnabled =
    getSettingsForSource('policySettings')?.enabledPlugins || {}

  // densable Dhy: do not early-return solely on merged map — flag/policy
  // true entries must still drive install-record sync (#33).
  if (
    !shouldRunEnabledPluginsInstallSync(
      enabledPlugins,
      flagEnabled,
      policyEnabled,
    )
  ) {
    return
  }

  // Check if main file exists and has V2 format
  const rawFileData = readInstalledPluginsFileRaw()
  const fileExists = rawFileData !== null
  const isV2Format = fileExists && rawFileData?.version === 2

  // densable: build scopes before skip check so flag-only ids are included
  const now = new Date().toISOString()
  // Official 2.1.334 (#464): use getOriginalCwd() (launch folder) rather than
  // getCwd() so project/local installs are recorded for the launch folder even
  // after a shell `cd`.
  const projectPath = getOriginalCwd()
  const { scopes: pluginScopeFromSettings, flagOnlyPluginIds } =
    resolveEnabledPluginScopesForInstallSync({
      user: getSettingsForSource('userSettings')?.enabledPlugins,
      project: getSettingsForSource('projectSettings')?.enabledPlugins,
      local: getSettingsForSource('localSettings')?.enabledPlugins,
      flag: flagEnabled,
      policy: policyEnabled,
      projectPath,
    })

  // Official 2.1.334 (#432): verify an existing install record's cache path
  // actually exists on disk so the second start of a new machine heals/loads
  // plugins enabled via --settings or userSettings instead of skipping.
  const hasMaterializedInstallRecord = (
    installations: PluginInstallationEntry[] | undefined,
    scopeInfo: { scope: PluginScope; projectPath?: string },
    isManaged: boolean,
  ): boolean => {
    if (!hasMatchingInstallRecord(installations, scopeInfo, isManaged)) {
      return false
    }
    const matching = installations?.find(
      entry =>
        entry.scope === scopeInfo.scope &&
        (scopeInfo.scope === 'user' ||
          scopeInfo.scope === 'managed' ||
          entry.projectPath === scopeInfo.projectPath),
    )
    if (!matching?.installPath) return false
    try {
      return getFsImplementation().existsSync(matching.installPath)
    } catch {
      return false
    }
  }

  // If file exists with V2 format, check if we can skip the expensive migration
  if (isV2Format && rawFileData && !recordMissingOnly) {
    // Check if all plugins from settings already exist AND have materialized cache paths
    // (The expensive getPluginById/getGitCommitSha only runs for missing plugins)
    const existingData = InstalledPluginsFileSchemaV2().safeParse(
      rawFileData.data,
    )

    if (existingData?.success) {
      const plugins = existingData.data.plugins
      // densable Gry skip: managed → single managed entry; else matching
      // scope+projectPath must already exist and be materialized on disk.
      const allPluginsExist = [...pluginScopeFromSettings.entries()].every(
        ([id, scopeInfo]) =>
          hasMaterializedInstallRecord(
            plugins[id],
            scopeInfo,
            scopeInfo.scope === 'managed',
          ),
      )

      if (allPluginsExist) {
        logForDebugging('All plugins already exist, skipping migration')
        return
      }
    }
  }

  logForDebugging(
    fileExists
      ? 'Syncing installed_plugins.json with enabledPlugins from all settings.json files'
      : 'Creating installed_plugins.json from settings.json files',
  )

  // Step 2: Start with existing data (or start empty if no file exists)
  let v2Plugins: InstalledPluginsMapV2 = {}

  if (fileExists) {
    // File exists - load existing data
    const existingData = loadInstalledPluginsV2()
    v2Plugins = { ...existingData.plugins }
  }

  // Step 3: Update V2 scopes based on settings.json (settings is source of truth)
  let updatedCount = 0
  let addedCount = 0
  const uncachedManagedGitPlugins: UncachedManagedExternalPlugin[] = []
  let marketplaceManagerModule:
    | typeof import('./marketplaceManager.js')
    | undefined

  for (const [pluginId, scopeInfo] of pluginScopeFromSettings) {
    const existingInstallations = v2Plugins[pluginId]

    if (existingInstallations && existingInstallations.length > 0) {
      // Official 2.1.334 (#432): if the matching installation's cached path is
      // missing on disk (e.g. second start on a new machine where an earlier
      // pass recorded installPath before materializing cache), heal it from the
      // marketplace instead of silently keeping an uncached path.
      const existingMatching = existingInstallations.find(
        entry =>
          entry.scope === scopeInfo.scope &&
          (scopeInfo.scope === 'user' ||
            scopeInfo.scope === 'managed' ||
            entry.projectPath === scopeInfo.projectPath),
      )
      const needsCacheHeal =
        existingMatching !== undefined &&
        (scopeInfo.scope === 'user' ||
          scopeInfo.scope === 'managed' ||
          flagOnlyPluginIds.has(pluginId)) &&
        (!existingMatching.installPath ||
          !getFsImplementation().existsSync(existingMatching.installPath))

      if (needsCacheHeal) {
        try {
          marketplaceManagerModule ??= await import('./marketplaceManager.js')
          const pluginInfo =
            await marketplaceManagerModule.getPluginById(pluginId)
          if (pluginInfo && typeof pluginInfo.entry.source === 'string') {
            const marketplaceDir = pluginInfo.marketplaceInstallLocation
            const sourcePluginPath = join(
              marketplaceDir,
              pluginInfo.entry.source,
            )
            let healedVersion = getPluginVersionFromManifest(
              sourcePluginPath,
              pluginId,
            )
            const healedSha = await getGitCommitSha(sourcePluginPath)
            if (healedVersion === 'unknown' && pluginInfo.entry.version) {
              healedVersion = pluginInfo.entry.version
            }
            if (healedVersion === 'unknown' && healedSha) {
              healedVersion = healedSha.substring(0, 12)
            }
            const healedPath = await copyPluginToVersionedCache(
              sourcePluginPath,
              pluginId,
              healedVersion,
              pluginInfo.entry,
              marketplaceDir,
              copyPluginCacheOptionsFromPin(),
            )
            existingMatching.installPath = healedPath
            existingMatching.version = healedVersion
            if (healedSha) {
              existingMatching.gitCommitSha = healedSha
            }
            existingMatching.lastUpdated = now
            updatedCount++
            logForDebugging(
              `Healed missing plugin cache for ${pluginId} at ${healedPath}`,
            )
          }
        } catch (healErr) {
          logForDebugging(
            `Could not heal missing plugin cache for ${pluginId}: ${errorMessage(healErr)}`,
          )
        }
      }

      // densable 2.1.224 #13 / Gry: never overwrite installations[0] when another
      // project already has a record — find/push by scope+projectPath instead.
      const { next, changed } = syncExistingInstallationsForScope(
        existingInstallations,
        scopeInfo,
        now,
      )
      if (changed) {
        if (next.length === 0) {
          delete v2Plugins[pluginId]
        } else {
          v2Plugins[pluginId] = next
        }
        updatedCount++
        logForDebugging(
          `Synced ${pluginId} install records for scope ${scopeInfo.scope}${
            scopeInfo.projectPath ? ` (${scopeInfo.projectPath})` : ''
          }`,
        )
      }
    } else {
      // Official 2.1.349 (#414): Interactive sessions stop loading uninstalled
      // plugins from a project's `enabledPlugins` when its
      // `extraKnownMarketplaces` are set up.
      const isInteractiveSession = Boolean(process.stdin.isTTY)
      if (
        shouldSkipUninstalledProjectEnabledPlugin({
          pluginId,
          isInteractive: isInteractiveSession,
          isInstalled: false,
        })
      ) {
        logForDebugging(
          `Skipping uninstalled project-enabled plugin ${pluginId} in interactive session because project configures extraKnownMarketplaces`,
        )
        continue
      }

      // Official 2.1.349 (#415): Startup stops downloading a plugin from the
      // user's own `enabledPlugins` when only the project declares its
      // marketplace or the project sets custom environment variables.
      if (scopeInfo.scope === 'user') {
        const downloadCheck = evaluateUserEnabledPluginStartupDownload(pluginId)
        if (!downloadCheck.allowed) {
          logForDebugging(
            `Skipping startup download of user-enabled plugin ${pluginId} (${downloadCheck.reason})`,
          )
          continue
        }
      }

      // Plugin not in V2 - try to add it by looking up in marketplace
      const { name: pluginName, marketplace } = parsePluginIdentifier(pluginId)

      if (!pluginName || !marketplace) {
        continue
      }

      try {
        logForDebugging(
          `Looking up plugin ${pluginId} in marketplace ${marketplace}`,
        )
        marketplaceManagerModule ??= await import('./marketplaceManager.js')
        const pluginInfo =
          await marketplaceManagerModule.getPluginById(pluginId)
        if (!pluginInfo) {
          logForDebugging(
            `Plugin ${pluginId} not found in any marketplace, skipping`,
          )
          continue
        }

        const { entry, marketplaceInstallLocation } = pluginInfo

        let installPath: string
        let version = 'unknown'
        let gitCommitSha: string | undefined

        if (typeof entry.source === 'string') {
          const marketplaceDir = marketplaceInstallLocation
          const sourcePluginPath = join(marketplaceDir, entry.source)
          version = getPluginVersionFromManifest(sourcePluginPath, pluginId)
          gitCommitSha = await getGitCommitSha(sourcePluginPath)

          if (version === 'unknown' && entry.version) {
            version = entry.version
          }
          if (version === 'unknown' && gitCommitSha) {
            version = gitCommitSha.substring(0, 12)
          }

          // Official 2.1.334 (#432) + densable LPt: plugins enabled via
          // --settings, userSettings, or policySettings must be materialized
          // into the versioned cache when missing so the second start of a new
          // machine (including resumed and background sessions) actually loads them.
          const candidateCachePath = getVersionedCachePath(pluginId, version)
          if (
            flagOnlyPluginIds.has(pluginId) ||
            scopeInfo.scope === 'user' ||
            scopeInfo.scope === 'managed' ||
            !getFsImplementation().existsSync(candidateCachePath)
          ) {
            try {
              installPath = await copyPluginToVersionedCache(
                sourcePluginPath,
                pluginId,
                version,
                entry,
                marketplaceDir,
                copyPluginCacheOptionsFromPin(),
              )
            } catch (materializeError) {
              logForDebugging(
                `Cannot materialize versioned cache for ${pluginId} from ${sourcePluginPath}: ${errorMessage(materializeError)}, skipping`,
              )
              continue
            }
          } else {
            installPath = candidateCachePath
          }
        } else {
          const cachePath = getPluginCachePath()
          const sanitizedName = pluginName.replace(/[^a-zA-Z0-9-_]/g, '-')
          const pluginCachePath = join(cachePath, sanitizedName)

          // Read the cache directory directly — readdir is the first real
          // operation, not a pre-check. Its ENOENT tells us the cache
          // doesn't exist; its result gates the manifest read below.
          // Not a TOCTOU — downstream operations handle ENOENT gracefully,
          // so a race (dir removed between readdir and read) degrades to
          // version='unknown', not a crash.
          let dirEntries: string[]
          try {
            dirEntries = (
              await getFsImplementation().readdir(pluginCachePath)
            ).map(e => (typeof e === 'string' ? e : e.name))
          } catch (e) {
            if (!isENOENT(e)) throw e
            logForDebugging(
              `External plugin ${pluginId} not in cache, skipping`,
            )
            if (
              isManagedExternalGitPluginCandidate(
                pluginId,
                entry.source,
                scopeInfo.scope,
              )
            ) {
              const knownMarketplaces =
                await marketplaceManagerModule.loadKnownMarketplacesConfigSafe()
              uncachedManagedGitPlugins.push({
                pluginId,
                entry,
                marketplaceInstallLocation,
                marketplaceSource: knownMarketplaces[marketplace]?.source,
              })
            }
            continue
          }

          installPath = pluginCachePath

          // Only read manifest if the .claude-plugin dir is present
          if (dirEntries.includes('.claude-plugin')) {
            version = getPluginVersionFromManifest(pluginCachePath, pluginId)
          }

          gitCommitSha = await getGitCommitSha(pluginCachePath)

          if (version === 'unknown' && entry.version) {
            version = entry.version
          }
          if (version === 'unknown' && gitCommitSha) {
            version = gitCommitSha.substring(0, 12)
          }

          // densable: external plugins still record versioned path when cache
          // content already exists (flag-only or not).
          installPath = getVersionedCachePath(pluginId, version)
        }

        v2Plugins[pluginId] = [
          {
            scope: scopeInfo.scope,
            installPath,
            version,
            installedAt: now,
            lastUpdated: now,
            gitCommitSha,
            ...(scopeInfo.projectPath && {
              projectPath: scopeInfo.projectPath,
            }),
          },
        ]

        addedCount++
        logForDebugging(`Added ${pluginId} with scope ${scopeInfo.scope}`)
      } catch (error) {
        logForDebugging(`Failed to add plugin ${pluginId}: ${error}`)
      }
    }
  }

  // Step 4: Save to single file (V2 format)
  if (!fileExists || updatedCount > 0 || addedCount > 0) {
    const v2Data: InstalledPluginsFileV2 = { version: 2, plugins: v2Plugins }
    saveInstalledPluginsV2(v2Data)
    logForDebugging(
      `Sync completed: ${addedCount} added, ${updatedCount} updated in installed_plugins.json`,
    )
  }

  // Official 2.1.328 (#643): kick off background fetch of uncached managed
  // external git plugins (`github` / `url` / `git-subdir`) for a later session.
  if (opts?.fetchMissing !== false && uncachedManagedGitPlugins.length > 0) {
    const { isPluginBlockedByPolicy } = await import('./pluginPolicy.js')
    scheduleManagedExternalPluginBackgroundFetch(uncachedManagedGitPlugins, {
      isBlockedByPolicy: isPluginBlockedByPolicy,
    })
  }
}

// ---------------------------------------------------------------------------
// #385 (2.1.337): Auto-adopt plugins written to `installed_plugins.json`
// externally or during `SessionStart` without requiring `/reload-plugins`.
// ---------------------------------------------------------------------------

export type InstalledPluginsSnapshot = ReadonlySet<string>

export function snapshotInstalledPluginIds(): InstalledPluginsSnapshot {
  const disk = loadInstalledPluginsFromDisk()
  return new Set(Object.keys(disk.plugins))
}

/**
 * #385 (gold `BR.takeNewPluginsSessionStart` in chunk-84g9fb67.js): re-reads
 * `installed_plugins.json` from disk, diffs against `knownPluginIds`, clears
 * the in-memory installed-plugins cache if new plugins appeared, and returns
 * the newly installed plugin IDs so the session can auto-adopt them and run
 * their `SessionStart` hooks without requiring `/reload-plugins`.
 */
export function takeNewPluginsSessionStart(
  knownPluginIds: ReadonlySet<string>,
  freshPluginIds?: ReadonlySet<string>,
): string[] {
  const added: string[] = []
  if (freshPluginIds !== undefined) {
    for (const id of freshPluginIds) {
      if (!knownPluginIds.has(id)) {
        added.push(id)
      }
    }
  } else {
    const fresh = loadInstalledPluginsFromDisk()
    for (const id of Object.keys(fresh.plugins)) {
      if (!knownPluginIds.has(id) && (fresh.plugins[id]?.length ?? 0) > 0) {
        added.push(id)
      }
    }
  }
  if (added.length > 0) {
    clearInstalledPluginsCache()
    logForDebugging(
      `takeNewPluginsSessionStart: detected ${added.length} newly installed plugin(s): ${added.join(', ')}`,
    )
  }
  return added
}

/**
 * Stateful watcher helper for open sessions to detect externally written
 * `installed_plugins.json` additions on turn boundaries or fs events.
 */
export function createInstalledPluginsAdoptionWatcher(
  initialIds?: Iterable<string>,
): {
  readonly knownIds: ReadonlySet<string>
  pollNewPlugins: () => string[]
  markAdopted: (ids: readonly string[]) => void
} {
  const known = new Set<string>(initialIds ?? snapshotInstalledPluginIds())
  return {
    get knownIds(): ReadonlySet<string> {
      return known
    },
    pollNewPlugins(): string[] {
      const added = takeNewPluginsSessionStart(known)
      for (const id of added) known.add(id)
      return added
    },
    markAdopted(ids: readonly string[]): void {
      for (const id of ids) known.add(id)
    },
  }
}

/**
 * #149 (2.1.340): Canonicalize a plugin identifier (`name@marketplace`) for
 * spelling comparison (case-folded and trimmed) so updates never silently turn
 * off enabled plugins due to capitalization or spelling variants.
 */
export function canonicalizePluginIdSpelling(pluginId: string): string {
  const { name, marketplace } = parsePluginIdentifier(pluginId)
  const normName = name.trim().toLowerCase()
  const normMarket = marketplace?.trim().toLowerCase()
  return normMarket ? `${normName}@${normMarket}` : normName
}

export type ReconciledEnabledPluginsResult = {
  resolved: Record<string, unknown>
  plugins_with_other_spelling: number
  plugins_with_both_spellings: number
}

/**
 * #149 (2.1.340): Reconcile `enabledPlugins` keys against installed plugin IDs
 * so an update that changes plugin ID spelling preserves `enabledPlugins[id] = true`
 * rather than turning the plugin off.
 */
export function reconcileEnabledPluginSpellings(
  enabledPlugins: Record<string, unknown>,
  installedPluginIds: Iterable<string>,
): ReconciledEnabledPluginsResult {
  const resolved: Record<string, unknown> = { ...enabledPlugins }
  const canonicalToInstalled = new Map<string, string>()
  for (const id of installedPluginIds) {
    canonicalToInstalled.set(canonicalizePluginIdSpelling(id), id)
  }

  let otherSpellingCount = 0
  let bothSpellingsCount = 0

  for (const [key, value] of Object.entries(enabledPlugins)) {
    const canonical = canonicalizePluginIdSpelling(key)
    const installedId = canonicalToInstalled.get(canonical)
    if (!installedId || installedId === key) continue
    if (Object.hasOwn(enabledPlugins, installedId)) {
      bothSpellingsCount += 1
      // Preserve enabled=true if either spelling was enabled before update
      if (value === true && resolved[installedId] !== true) {
        resolved[installedId] = true
      }
    } else {
      otherSpellingCount += 1
      resolved[installedId] = value
    }
  }

  return {
    resolved,
    plugins_with_other_spelling: otherSpellingCount,
    plugins_with_both_spellings: bothSpellingsCount,
  }
}

const PINNED_THIRD_PARTY_LISTING_FIELDS = [
  'description',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'commands',
  'agents',
  'skills',
  'hooks',
  'mcpServers',
  'lspServers',
  'outputStyles',
  'themes',
  'workflows',
  'monitors',
  'userConfig',
  'channels',
] as const

/**
 * #170 (2.1.340): Snapshot a third-party marketplace plugin listing at install
 * or version-upgrade time so subsequent remote edits to `marketplace.json` do
 * not mutate already-installed plugins until the user upgrades or reinstalls.
 */
export function snapshotThirdPartyMarketplaceListing(
  marketplaceName: string | undefined,
  entry: Record<string, unknown>,
  version?: string,
): PluginInstallationEntry['pinnedListing'] {
  if (
    !marketplaceName ||
    marketplaceName === 'claude-plugins-official' ||
    marketplaceName === 'builtin'
  ) {
    return undefined
  }
  const manifestFields: Record<string, unknown> = {}
  for (const field of PINNED_THIRD_PARTY_LISTING_FIELDS) {
    if (entry[field] !== undefined) {
      manifestFields[field] = entry[field]
    }
  }
  return {
    ...(version !== undefined
      ? { version }
      : typeof entry.version === 'string'
        ? { version: entry.version }
        : {}),
    ...(typeof entry.strict === 'boolean' ? { strict: entry.strict } : {}),
    manifestFields,
  }
}

/**
 * #170 (2.1.340): Apply pinned third-party marketplace listing metadata onto a
 * loaded marketplace entry while the installed version matches the pinned
 * snapshot (so remote marketplace.json edits only reach the user on a new
 * version or reinstall).
 */
export function applyPinnedMarketplaceListing<
  T extends Record<string, unknown>,
>(
  entry: T,
  installEntry: PluginInstallationEntry | undefined,
  marketplaceName: string | undefined,
): T {
  if (
    !marketplaceName ||
    marketplaceName === 'claude-plugins-official' ||
    marketplaceName === 'builtin'
  ) {
    return entry
  }
  const pinned = installEntry?.pinnedListing
  if (!pinned) return entry
  if (
    pinned.version !== undefined &&
    installEntry?.version !== undefined &&
    pinned.version !== installEntry.version
  ) {
    return entry
  }
  return {
    ...entry,
    ...(pinned.strict !== undefined ? { strict: pinned.strict } : {}),
    ...(pinned.manifestFields ?? {}),
  }
}

/**
 * #303 (2.1.345): Resolve a plugin rename (`renamedTo` or marketplace `renames`
 * map) ONLY when the marketplace catalog is readable. When the marketplace
 * cannot be read (`marketplace === null`), preserve the installed plugin rather
 * than uninstalling it.
 */
export function resolvePluginRenameWhenMarketplaceReadable(options: {
  pluginId: string
  marketplace: {
    plugins: ReadonlyArray<{ name: string; renamedTo?: string }>
    renames?: Record<string, string | null>
  } | null
}): {
  action: 'keep' | 'rename' | 'missing'
  renamedPluginId?: string
} {
  if (options.marketplace === null) {
    // Marketplace unreadable — NEVER uninstall; keep the installed plugin intact.
    return { action: 'keep' }
  }
  const { name, marketplace: mktName } = parsePluginIdentifier(options.pluginId)
  if (!mktName) return { action: 'keep' }
  const direct = options.marketplace.plugins.find(p => p.name === name)
  if (direct) {
    if (direct.renamedTo && direct.renamedTo !== name) {
      return {
        action: 'rename',
        renamedPluginId: `${direct.renamedTo}@${mktName}`,
      }
    }
    return { action: 'keep' }
  }
  const mapped = options.marketplace.renames?.[name]
  if (typeof mapped === 'string' && mapped !== '' && mapped !== name) {
    const targetExists = options.marketplace.plugins.some(
      p => p.name === mapped,
    )
    if (targetExists) {
      return {
        action: 'rename',
        renamedPluginId: `${mapped}@${mktName}`,
      }
    }
  }
  return { action: 'missing' }
}

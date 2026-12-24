/**
 * Marketplace manager for Claude Code plugins
 *
 * Top-level entry point coordinating marketplace source addition/removal
 * and exposing the public marketplace subsystem API.
 */

import { saveGlobalConfig } from '../config.js'
import { logForDebugging } from '../debug.js'
import { errorMessage } from '../errors.js'
import { getFsImplementation } from '../fsOperations.js'
import { logError } from '../log.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../settings/settings.js'
import type { SettingsJson } from '../settings/types.js'
import { isHoverRestOn } from '../storageV5/hoverRestPin.js'
import {
  loadInstalledPluginsV2,
  removeAllPluginsForMarketplace,
} from './installedPluginsManager.js'
import {
  areSourcesEquivalentForBlocklist,
  extractHostFromSource,
  formatSourceForDisplay,
  getHostPatternsFromAllowlist,
  getManagedExtraKnownMarketplaceSource,
  getStrictKnownMarketplaces,
  isMarketplaceNameBlockedByManagedDeclaration,
  isSourceAllowedByPolicy,
  isSourceInBlocklist,
  reconcileManagedMarketplaceTakeover,
} from './marketplaceHelpers.js'
import { deletePluginDataDir, pluginDataDirPath } from './pluginDirectories.js'
import {
  deletePluginOptions,
  formatPluginUninstallCleanupWarning,
} from './pluginOptionsStorage.js'
import { wipePendingPluginUsage } from './pluginUsagePending.js'
import {
  isLocalMarketplaceSource,
  type MarketplaceSource,
  validateOfficialNameSource,
} from './schemas.js'
import isEqual from 'lodash-es/isEqual.js'
import { isAbsolute, join, resolve, sep } from 'path'
import { getMarketplace } from './marketplace/catalogLookup.js'
import { checkReservedOfficialMarketplaceCommitShaRef } from './marketplace/gitSubmodules.js'
import {
  knownMarketplacesSerialQueue,
  loadKnownMarketplacesConfig,
  loadKnownMarketplacesConfigRaw,
  updateKnownMarketplacesConfig,
} from './marketplace/knownMarketplaces.js'
import { loadAndCacheMarketplace } from './marketplace/sourceLoader.js'
import {
  asKnownMarketplacesStorage,
  assertMarketplaceNameCanRecordPluginIds,
  assertMarketplaceNameNotInheritedObjectMember,
  formatSettingsSourceLabel,
  getMarketplacesCacheDir,
  getOwnMarketplaceEntry,
  isMarketplaceCliRef,
  type MarketplaceProgressCallback,
  marketplaceUrlOrSettingsCacheKey,
  seedDirFor,
} from './marketplace/types.js'

export {
  loadPluginDirectoryMarketplaceByPurpose,
  loadPluginDirectoryMarketplaceListing,
  PLUGIN_DIRECTORY_MARKETPLACE_NAME,
} from './pluginDirectoryMarketplace.js'
export {
  clearMarketplacesCache,
  getMarketplace,
  getMarketplaceCacheOnly,
  getPluginById,
  getPluginByIdCacheOnly,
} from './marketplace/catalogLookup.js'
export {
  BITBUCKET_SSH_MIGRATION_DIAGNOSTIC,
  checkGitTemplateInsteadOfFailure,
  cloneMarketplaceAtCommit,
  gitPull,
  isAuthenticationError,
  rewriteBitbucketSshUrl,
} from './marketplace/gitOps.js'
export {
  GIT_LONGPATHS_ARGS,
  buildSparseCheckoutCommands,
  checkReservedOfficialMarketplaceCommitShaRef,
  checkUppercaseCommitShaRefError,
  isCommitShaRef,
  isFullLowercaseCommitSha,
  isGitSparseConeSetSupported,
  matchSubmodulePaths,
  normalizeRelSubmodulePath,
  parseGitVersionTuple,
  selectNeededSubmodules,
  verifySubmoduleShaPins,
} from './marketplace/gitSubmodules.js'
export {
  createKeyedSerialQueue,
  getDeclaredMarketplaces,
  isPathInLocalMarketplacePlugin,
  isPathInLocalMarketplacePluginSync,
  loadKnownMarketplacesConfig,
  loadKnownMarketplacesConfigSafe,
  registerSeedMarketplaces,
  saveKnownMarketplacesConfig,
  saveMarketplaceToSettings,
  setMarketplaceAutoUpdate,
  updateKnownMarketplacesConfig,
} from './marketplace/knownMarketplaces.js'
export {
  logScopedInstallRefreshOutcome,
  refreshAllMarketplaces,
  refreshMarketplace,
  tryRefreshMarketplaceBeforeScopedInstall,
  tryRefreshMarketplaceOnCatalogMiss,
} from './marketplace/refresh.js'
export {
  type DeclaredMarketplace,
  type KnownMarketplacesConfig,
  assertMarketplaceNameCanRecordPluginIds,
  assertMarketplaceNameNotInheritedObjectMember,
  getMarketplacesCacheDir,
  getOwnMarketplaceEntry,
  isOfficialMarketplaceInstallLocation,
  knownMarketplacesRegistryKey,
  reservedMarketplaceLoadRefusal,
  settingsSourceFromMarketplaceScope,
  throwIfReservedMarketplaceUntrusted,
} from './marketplace/types.js'

/**
 * Add a marketplace source to the known marketplaces
 *
 * The marketplace is fetched, validated, and cached locally.
 * The configuration is saved to ~/.claude/plugins/known_marketplaces.json.
 *
 * @param source - MarketplaceSource object representing the marketplace source.
 *                 Callers should parse user input into MarketplaceSource format
 *                 (see AddMarketplace.parseMarketplaceInput for handling shortcuts like "owner/repo").
 * @param onProgress - Optional callback for progress updates during marketplace installation
 * @throws If source format is invalid or marketplace cannot be loaded
 */
export async function addMarketplaceSource(
  source: MarketplaceSource,
  onProgress?: MarketplaceProgressCallback,
  storageV5?: unknown,
): Promise<{
  name: string
  alreadyMaterialized: boolean
  resolvedSource: MarketplaceSource
}> {
  // Resolve relative directory/file paths to absolute so state is cwd-independent
  let resolvedSource = source
  if (isLocalMarketplaceSource(source) && !isAbsolute(source.path)) {
    resolvedSource = { ...source, path: resolve(source.path) }
  }

  // Check policy FIRST, before any network/filesystem operations
  // This prevents downloading/cloning when the source is blocked
  if (!isSourceAllowedByPolicy(resolvedSource)) {
    // Check if explicitly blocked vs not in allowlist for better error messages
    if (isSourceInBlocklist(resolvedSource)) {
      throw new Error(
        `Marketplace source '${formatSourceForDisplay(resolvedSource)}' is blocked by enterprise policy.`,
      )
    }
    // Not in allowlist - build helpful error message
    const allowlist = getStrictKnownMarketplaces() || []
    const hostPatterns = getHostPatternsFromAllowlist()
    const sourceHost = extractHostFromSource(resolvedSource)

    let errorMessage = `Marketplace source '${formatSourceForDisplay(resolvedSource)}'`
    if (sourceHost) {
      errorMessage += ` (${sourceHost})`
    }
    errorMessage += ' is blocked by enterprise policy.'

    if (allowlist.length > 0) {
      errorMessage += ` Allowed sources: ${allowlist.map(s => formatSourceForDisplay(s)).join(', ')}`
    } else {
      errorMessage += ' No external marketplaces are allowed.'
    }

    // If source is a github shorthand and there are hostPatterns, suggest using full URL
    if (resolvedSource.source === 'github' && hostPatterns.length > 0) {
      errorMessage +=
        `\n\nTip: The shorthand "${resolvedSource.repo}" assumes github.com. ` +
        `For internal GitHub Enterprise, use the full URL:\n` +
        `  git@your-github-host.com:${resolvedSource.repo}.git`
    }

    throw new Error(errorMessage)
  }

  // Source-idempotency: if this exact source already exists, skip clone
  const existingConfig = await loadKnownMarketplacesConfig(storageV5)
  for (const [existingName, existingEntry] of Object.entries(existingConfig)) {
    if (isEqual(existingEntry.source, resolvedSource)) {
      logForDebugging(
        `Source already materialized as '${existingName}', skipping clone`,
      )
      return { name: existingName, alreadyMaterialized: true, resolvedSource }
    }
  }

  // Load and cache the marketplace to validate it and get its name
  const { marketplace, cachePath } = await loadAndCacheMarketplace(
    resolvedSource,
    onProgress,
    storageV5,
  )

  // Validate that reserved names come from official sources
  const sourceValidationError =
    validateOfficialNameSource(marketplace.name, resolvedSource) ??
    checkReservedOfficialMarketplaceCommitShaRef(
      marketplace.name,
      'ref' in resolvedSource ? resolvedSource.ref : undefined,
    )
  if (sourceValidationError) {
    throw new Error(sourceValidationError)
  }

  // #1948: A marketplace name declared in managed extraKnownMarketplaces cannot
  // be added from a different source.
  if (
    isMarketplaceNameBlockedByManagedDeclaration(
      marketplace.name,
      resolvedSource,
    )
  ) {
    throw new Error(
      `Marketplace "${marketplace.name}" is declared in managed settings from another source and cannot be added from '${formatSourceForDisplay(resolvedSource)}'.`,
    )
  }

  // #367: refuse marketplace names that cannot form a valid plugin@marketplace id
  assertMarketplaceNameCanRecordPluginIds(marketplace.name, existingConfig)

  // Refuse inherited Object.prototype property names (e.g. "constructor")
  assertMarketplaceNameNotInheritedObjectMember(
    marketplace.name,
    existingConfig,
  )

  // #1960: Detect when a managed extraKnownMarketplaces declaration takes over
  // an existing user-registered marketplace with the same name from a different
  // source. Read the unfiltered config before overwriting because
  // loadKnownMarketplacesConfig hides displaced entries (#1948).
  const managedSource = getManagedExtraKnownMarketplaceSource(marketplace.name)
  let displacedUserSource: MarketplaceSource | undefined
  if (managedSource !== undefined) {
    try {
      const rawConfig = await loadKnownMarketplacesConfigRaw(storageV5)
      const rawEntry = getOwnMarketplaceEntry(rawConfig, marketplace.name)
      if (
        rawEntry &&
        !areSourcesEquivalentForBlocklist(rawEntry.source, managedSource)
      ) {
        displacedUserSource = rawEntry.source
      }
    } catch {
      // Non-fatal: continue updating known_marketplaces.json
    }
  }

  // Name collision with different source: overwrite (settings intent wins).
  // Seed-managed entries are admin-controlled and cannot be overwritten.
  // densable ict: re-read config under lock after clone (may take a while;
  // another process may have written). Cleanup of old cache is best-effort
  // based on the disk snapshot under the same RMW.
  await updateKnownMarketplacesConfig(async config => {
    const oldEntry = getOwnMarketplaceEntry(config, marketplace.name)
    if (oldEntry) {
      const seedDir = seedDirFor(oldEntry.installLocation)
      if (seedDir) {
        throw new Error(
          `Marketplace '${marketplace.name}' is seed-managed (${seedDir}). ` +
            `To use a different source, ask your admin to update the seed, ` +
            `or use a different marketplace name.`,
        )
      }
      logForDebugging(
        `Marketplace '${marketplace.name}' exists with different source — overwriting`,
      )
      const backend = asKnownMarketplacesStorage(storageV5)
      if (isHoverRestOn() && backend !== undefined) {
        const previousKey = marketplaceUrlOrSettingsCacheKey(
          marketplace.name,
          oldEntry.source,
          oldEntry.installLocation,
        )
        const nextKey = marketplaceUrlOrSettingsCacheKey(
          marketplace.name,
          resolvedSource,
          cachePath,
        )
        const sameInstall =
          resolve(oldEntry.installLocation) === resolve(cachePath)
        if (
          previousKey !== null &&
          !isEqual(previousKey, nextKey) &&
          !(nextKey === null && sameInstall)
        ) {
          if (typeof backend.delete === 'function') {
            const deleted = await backend.delete(previousKey)
            if (!deleted.ok) {
              logForDebugging(
                `Failed to delete the previous entry's cached marketplace ${marketplace.name} through the storage backend: ${errorMessage(deleted.error)}`,
                { level: 'warn' },
              )
            }
          }
        }
      }
      // Clean up the old cache if it's not a user-owned local path AND it
      // actually differs from the new cachePath. loadAndCacheMarketplace writes
      // to cachePath BEFORE we get here — rm-ing the same dir deletes the fresh
      // write. Settings sources always land on the same dir (name → path);
      // git sources hit this latently when the source repo changes but the
      // fetched marketplace.json declares the same name. Only rm when locations
      // genuinely differ (the only case where there's a stale dir to clean).
      //
      // Defensively validate the stored path before rm: a corrupted
      // installLocation (gh-32793, gh-32661) could point at the user's project
      // dir. If it's outside the cache dir, skip cleanup — the stale dir (if
      // any) is harmless, and blocking the re-add would prevent the user from
      // fixing the corruption.
      if (!isLocalMarketplaceSource(oldEntry.source)) {
        const cacheDir = resolve(getMarketplacesCacheDir())
        const resolvedOld = resolve(oldEntry.installLocation)
        const resolvedNew = resolve(cachePath)
        if (resolvedOld === resolvedNew) {
          // Same dir — loadAndCacheMarketplace already overwrote in place.
          // Nothing to clean.
        } else if (
          resolvedOld === cacheDir ||
          resolvedOld.startsWith(cacheDir + sep)
        ) {
          const fs = getFsImplementation()
          await fs.rm(oldEntry.installLocation, {
            recursive: true,
            force: true,
          })
        } else {
          logForDebugging(
            `Skipping cleanup of old installLocation (${oldEntry.installLocation}) — ` +
              `outside ${cacheDir}. The path is corrupted; leaving it alone and ` +
              `overwriting the config entry.`,
            { level: 'warn' },
          )
        }
      }
    }

    // Update config using the marketplace's actual name
    config[marketplace.name] = {
      source: resolvedSource,
      installLocation: cachePath,
      lastUpdated: new Date().toISOString(),
    }
    return config
  }, storageV5)

  if (displacedUserSource !== undefined && managedSource !== undefined) {
    // #1960: Set aside displaced plugin data/options/secrets when a managed
    // extraKnownMarketplaces declaration takes over an existing user marketplace.
    try {
      const installed = loadInstalledPluginsV2()
      await reconcileManagedMarketplaceTakeover({
        marketplaceName: marketplace.name,
        previousSource: displacedUserSource,
        managedSource,
        installedPluginIds: Object.keys(installed.plugins),
        declaredMarketplacePluginNames: marketplace.plugins.map(p => p.name),
        getDataDir: pluginDataDirPath,
      })
    } catch (err) {
      logForDebugging(
        `Failed to reconcile managed marketplace takeover for "${marketplace.name}": ${errorMessage(err)}`,
        { level: 'warn' },
      )
    }
  }

  logForDebugging(`Added marketplace source: ${marketplace.name}`)

  return { name: marketplace.name, alreadyMaterialized: false, resolvedSource }
}

/**
 * Remove a marketplace source from known marketplaces
 *
 * Removes the marketplace configuration and cleans up cached files.
 * Deletes both directory caches (for git sources) and file caches (for URL sources).
 * Also cleans up the marketplace from settings.json (extraKnownMarketplaces) and
 * removes related plugin entries from enabledPlugins.
 *
 * @param name - The marketplace name to remove
 * @throws If marketplace with given name is not found
 */
export async function removeMarketplaceSource(
  name: string,
  scope?: 'userSettings' | 'projectSettings' | 'localSettings',
  storageV5?: unknown,
  _credentials?: unknown,
): Promise<{ warnings: string[] }> {
  const config = await loadKnownMarketplacesConfig(storageV5)
  const entry = getOwnMarketplaceEntry(config, name)
  if (!entry) {
    throw new Error(`Marketplace '${name}' not found`)
  }
  const seedDir = seedDirFor(entry.installLocation)
  const disableHint = isMarketplaceCliRef(name)
    ? ` To stop using its plugins: claude plugin disable <plugin>@${name}`
    : ' To stop using its plugins, disable each one in /plugin.'
  if (seedDir && scope === undefined) {
    throw new Error(
      `Marketplace '${name}' is registered from the read-only seed directory (${seedDir}) and will be re-registered on next startup.${disableHint}`,
    )
  }
  const editableSources = [
    'userSettings',
    'projectSettings',
    'localSettings',
  ] as const
  let keepState = false
  if (scope !== undefined) {
    if (!getSettingsForSource(scope)?.extraKnownMarketplaces?.[name]) {
      const hint = seedDir
        ? `It is registered from the read-only seed directory.${disableHint}`
        : 'Omit --scope to remove it from all scopes.'
      throw new Error(
        `Marketplace '${name}' is not declared in ${formatSettingsSourceLabel(scope)} settings. ${hint}`,
      )
    }
    keepState =
      Boolean(seedDir) ||
      editableSources.some(
        source =>
          source !== scope &&
          Boolean(getSettingsForSource(source)?.extraKnownMarketplaces?.[name]),
      ) ||
      Boolean(
        getSettingsForSource('policySettings')?.extraKnownMarketplaces?.[name],
      )
  }
  if (!keepState) {
    await updateKnownMarketplacesConfig(fresh => {
      if (!fresh[name]) return null
      delete fresh[name]
      return fresh
    }, storageV5)
    getMarketplace.cache?.delete?.(name)
    const backend = asKnownMarketplacesStorage(storageV5)
    const cacheKey =
      isHoverRestOn() && backend !== undefined
        ? marketplaceUrlOrSettingsCacheKey(
            name,
            entry.source,
            entry.installLocation,
          )
        : null
    if (backend !== undefined && cacheKey !== null) {
      if (typeof backend.delete === 'function') {
        const deleted = await backend.delete(cacheKey)
        if (!deleted.ok) {
          logForDebugging(
            `Failed to delete cached marketplace ${name} through the storage backend: ${errorMessage(deleted.error)}`,
            { level: 'warn' },
          )
        }
      }
    }
    const fs = getFsImplementation()
    const cacheDir = getMarketplacesCacheDir()
    const cachePath = join(cacheDir, name)
    await fs.rm(cachePath, { recursive: true, force: true })
    await fs.rm(`${cachePath}.bak`, { recursive: true, force: true })
    await fs.rm(join(cacheDir, `${name}.json`), { force: true })
  }

  const wipeEnabledPlugins = !keepState
  for (const source of editableSources) {
    const inRequestedScope = scope === undefined || source === scope
    if (!inRequestedScope && !wipeEnabledPlugins) continue
    const settings = getSettingsForSource(source)
    if (!settings) continue
    let changed = false
    const updates: {
      extraKnownMarketplaces?: SettingsJson['extraKnownMarketplaces']
      enabledPlugins?: SettingsJson['enabledPlugins']
    } = {}
    if (inRequestedScope && settings.extraKnownMarketplaces?.[name]) {
      const extra: Partial<SettingsJson['extraKnownMarketplaces']> = {
        ...settings.extraKnownMarketplaces,
      }
      extra[name] = undefined
      updates.extraKnownMarketplaces =
        extra as SettingsJson['extraKnownMarketplaces']
      changed = true
    }
    if (wipeEnabledPlugins && settings.enabledPlugins) {
      const suffix = `@${name}`
      const enabled = { ...settings.enabledPlugins }
      let removed = false
      for (const pluginId in enabled) {
        if (pluginId.endsWith(suffix)) {
          enabled[pluginId] = undefined
          removed = true
        }
      }
      if (removed) {
        updates.enabledPlugins = enabled
        changed = true
      }
    }
    if (!changed) continue
    const result = updateSettingsForSource(source, updates)
    if (result.error) {
      logError(result.error)
      logForDebugging(
        `Failed to clean up marketplace '${name}' from ${source} settings: ${result.error.message}`,
        { level: 'error' },
      )
    } else {
      logForDebugging(
        `Cleaned up marketplace '${name}' from ${source} settings`,
      )
    }
  }

  if (keepState) {
    logForDebugging(
      `Removed marketplace '${name}' declaration from ${scope}; still declared in another scope, keeping state layer and installed plugins`,
    )
    return { warnings: [] }
  }

  const { orphanedPaths, removedPluginIds } =
    await removeAllPluginsForMarketplace(name, storageV5)
  if (orphanedPaths.length > 0) {
    const { markPluginVersionOrphaned } = await import('./cacheUtils.js')
    for (const installPath of orphanedPaths) {
      await markPluginVersionOrphaned(installPath, storageV5)
    }
  }
  const warnings: string[] = []
  for (const pluginId of removedPluginIds) {
    const res = await deletePluginOptions(pluginId, storageV5, _credentials)
    const warning = formatPluginUninstallCleanupWarning(pluginId, res)
    if (warning) {
      warnings.push(warning)
      logForDebugging(warning, { level: 'warn' })
    }
    await deletePluginDataDir(pluginId)
  }
  wipePluginUsage(removedPluginIds, storageV5)
  logForDebugging(`Removed marketplace source: ${name}`)
  return { warnings }
}

function wipePluginUsage(pluginIds: string[], storageV5?: unknown): void {
  if (pluginIds.length === 0) return
  const wanted = new Set(pluginIds.map(id => id.toLowerCase()))
  wipePendingPluginUsage(wanted)
  saveGlobalConfig(current => {
    const usage = current.pluginUsage
    if (!usage) return current
    const keys = Object.keys(usage).filter(key => wanted.has(key.toLowerCase()))
    if (keys.length === 0) return current
    const next = { ...usage }
    for (const key of keys) {
      delete next[key]
    }
    return { ...current, pluginUsage: next }
  }, storageV5)
}

export const _test = {
  get knownMarketplacesSerialQueue() {
    return knownMarketplacesSerialQueue
  },
}

/**
 * Marketplace-backed plugin discovery, policy/project enabling checks,
 * and cache-only/networked entry loading.
 */

import { BUILTIN_MARKETPLACE_NAME } from '../../../plugins/builtinPlugins.js'
import type {
  LoadedPlugin,
  PluginError,
  PluginManifest,
  PluginWarning,
} from '../../../types/plugin.js'
import { logForDebugging } from '../../debug.js'
import {
  errorMessage,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  toError,
} from '../../errors.js'
import { pathExists } from '../../file.js'
import { logError } from '../../log.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from '../../settings/settings.js'
import type { HooksSettings } from '../../settings/types.js'
import { jsonStringify } from '../../slowOperations.js'
import { getAddDirEnabledPlugins } from '../addDirPluginSettings.js'
import {
  applyPinnedMarketplaceListing,
  getInMemoryInstalledPlugins,
  isInstallationRelevantToCurrentProject,
  reconcileEnabledPluginSpellings,
  resolvePluginRenameWhenMarketplaceReadable,
} from '../installedPluginsManager.js'
import {
  getMarketplaceCacheOnly,
  getPluginByIdCacheOnly,
  loadKnownMarketplacesConfigSafe,
} from '../marketplaceManager.js'
import { rereadMarketplaceCatalogIfNull } from '../marketplaceCatalogReread.js'
import {
  formatSourceForDisplay,
  getBlockedMarketplaces,
  getStrictKnownMarketplaces,
  isSourceAllowedByPolicy,
  isSourceInBlocklist,
} from '../marketplaceHelpers.js'
import { isPluginCacheStorageV5 } from '../pluginCacheStaging.js'
import {
  applyPluginCommandSources,
  resolveCommandPathWithinPlugin,
} from '../pluginCommandPaths.js'
import {
  parsePluginIdentifier,
  SYNCED_MARKETPLACE_NAME,
} from '../pluginIdentifier.js'
import { calculatePluginVersion } from '../pluginVersioning.js'
import {
  type MarketplaceSource,
  PluginIdSchema,
  type PluginMarketplaceEntry,
} from '../schemas.js'
import {
  extractZipToDirectory,
  getSessionPluginCachePath,
  isPluginZipCacheEnabled,
} from '../zipCache.js'
import { rm, stat } from 'fs/promises'
import { join, resolve, sep } from 'path'
import {
  copyPluginCacheOptionsFromPin,
  copyPluginToVersionedCache,
  getVersionedCachePath,
  getVersionedZipCachePath,
  probeSeedCache,
  probeSeedCacheAnyVersion,
} from './cachePaths.js'
import { loadPluginManifest } from './manifest.js'
import {
  createPluginFromPath,
  createPluginLoadFastCache,
  type PluginLoadFastCache,
  validatePluginPaths,
} from './pluginBuilder.js'
import { cachePlugin } from './sourceInstaller.js'

/**
 * Official 2.1.323 #2043: return the set of plugin IDs enabled by managed
 * (`policySettings`) settings for `selectInitPluginErrors`.
 */
export function getPolicyEnabledPluginIds(): Set<string> {
  const policyEnabled = getSettingsForSource('policySettings')?.enabledPlugins
  const ids = new Set<string>()
  if (policyEnabled) {
    for (const [id, value] of Object.entries(policyEnabled)) {
      if (value === true) ids.add(id)
    }
  }
  return ids
}

/**
 * Official 2.1.323 #2038: true when `pluginId` is enabled by projectSettings
 * and NOT enabled by userSettings, localSettings, flagSettings, or policySettings.
 */
function isPluginEnabledOnlyByProjectSettings(pluginId: string): boolean {
  const projectVal =
    getSettingsForSource('projectSettings')?.enabledPlugins?.[pluginId]
  if (projectVal !== true) return false
  for (const source of [
    'userSettings',
    'localSettings',
    'flagSettings',
    'policySettings',
  ] as const) {
    if (getSettingsForSource(source)?.enabledPlugins?.[pluginId] === true) {
      return false
    }
  }
  return true
}

/**
 * Shared discovery/policy/merge pipeline for both load modes.
 *
 * Resolves enabledPlugins → marketplace entries, runs enterprise policy
 * checks, pre-loads catalogs, then dispatches each entry to the full or
 * cache-only per-entry loader. The ONLY difference between loadAllPlugins
 * and loadAllPluginsCacheOnly is which loader runs — discovery and policy
 * are identical.
 */
export async function loadPluginsFromMarketplaces({
  cacheOnly,
}: {
  cacheOnly: boolean
}): Promise<{
  plugins: LoadedPlugin[]
  errors: PluginError[]
  warnings: PluginWarning[]
}> {
  const settings = getSettings_DEPRECATED()
  // Look up installed versions once so spelling reconciliation (#149) and
  // first-pass ZIP cache check can use them without extra disk reads.
  const installedPluginsData = getInMemoryInstalledPlugins()
  // #149 (2.1.340): Reconcile plugin ID spelling variants so updates never
  // turn off enabled plugins due to spelling/casing mismatches.
  const rawEnabledPlugins = {
    ...getAddDirEnabledPlugins(),
    ...(settings.enabledPlugins || {}),
  }
  const { resolved: enabledPlugins } = reconcileEnabledPluginSpellings(
    rawEnabledPlugins,
    Object.keys(installedPluginsData.plugins),
  )
  // #240 (2.1.341): Share a per-pass fast cache (`pluginAssetCache`,
  // `marketplaceTree`, `skipScopeStats`, `skipKeyStats`) across all plugins.
  const fastCache = createPluginLoadFastCache({
    skipScopeStats: true,
    skipKeyStats: true,
  })
  const plugins: LoadedPlugin[] = []
  const errors: PluginError[] = []
  const warnings: PluginWarning[] = []

  // Filter to plugin@marketplace format and validate
  const marketplacePluginEntries = Object.entries(enabledPlugins).filter(
    ([key, value]) => {
      // Check if it's in plugin@marketplace format (includes both enabled and disabled)
      const isValidFormat = PluginIdSchema().safeParse(key).success
      if (!isValidFormat || value === undefined) return false
      // Skip built-in plugins — handled separately by getBuiltinPlugins()
      const { marketplace } = parsePluginIdentifier(key)
      // densable: @builtin via getBuiltinPlugins; @synced via Zpf(lQt(), iN)
      return (
        marketplace !== BUILTIN_MARKETPLACE_NAME &&
        marketplace !== SYNCED_MARKETPLACE_NAME
      )
    },
  )

  // Load known marketplaces config to look up sources for policy checking.
  // Use the Safe variant so a corrupted config file doesn't crash all plugin
  // loading — this is a read-only path, so returning {} degrades gracefully.
  const knownMarketplaces = await loadKnownMarketplacesConfigSafe()

  // Fail-closed guard for enterprise policy: if a policy IS configured and we
  // cannot resolve a marketplace's source (config returned {} due to corruption,
  // or entry missing), we must NOT silently skip the policy check and load the
  // plugin anyway. Before Safe, a corrupted config crashed everything (loud,
  // fail-closed). With Safe + no guard, the policy check short-circuits on
  // undefined marketplaceConfig and the fallback path (getPluginByIdCacheOnly)
  // loads the plugin unchecked — a silent fail-open. This guard restores
  // fail-closed: unknown source + active policy → block.
  //
  // Allowlist: any value (including []) is active — empty allowlist = deny all.
  // Blocklist: empty [] is a semantic no-op — only non-empty counts as active.
  const strictAllowlist = getStrictKnownMarketplaces()
  const blocklist = getBlockedMarketplaces()
  const hasEnterprisePolicy =
    strictAllowlist !== null || (blocklist !== null && blocklist.length > 0)

  // Pre-load marketplace catalogs once per marketplace rather than re-reading
  // known_marketplaces.json + marketplace.json for every plugin. This is the
  // hot path — with N plugins across M marketplaces, the old per-plugin
  // getPluginByIdCacheOnly() did 2N config reads + N catalog reads; this does M.
  const uniqueMarketplaces = new Set(
    marketplacePluginEntries
      .map(([pluginId]) => parsePluginIdentifier(pluginId).marketplace)
      .filter((m): m is string => !!m),
  )
  const marketplaceCatalogs = new Map<
    string,
    Awaited<ReturnType<typeof getMarketplaceCacheOnly>>
  >()
  await Promise.all(
    [...uniqueMarketplaces].map(async name => {
      const registryEntry = Object.hasOwn(knownMarketplaces, name)
        ? knownMarketplaces[name]
        : undefined
      // densable Ev(ke,r,{registryEntry:Pe}) then Be=Pe!==void 0&&$Y(ke,Pe)===null
      const first = await getMarketplaceCacheOnly(name, undefined, {
        registryEntry,
      })
      // Skill-catalog load only: re-read a null marketplace catalog.
      // Command path traversal stays in pluginCommandPaths.ts.
      const catalog = await rereadMarketplaceCatalogIfNull({
        name,
        catalog: first,
        registryEntry,
        read: () => getMarketplaceCacheOnly(name, undefined, { registryEntry }),
      })
      marketplaceCatalogs.set(name, catalog)
    }),
  )

  // installedPluginsData already loaded above for #149 spelling reconciliation.

  // Load all marketplace plugins in parallel for faster startup
  const results = await Promise.allSettled(
    marketplacePluginEntries.map(async ([pluginId, enabledValue]) => {
      const { name: pluginName, marketplace: marketplaceName } =
        parsePluginIdentifier(pluginId)

      // Official 2.1.323 #2049: warn when enabledPlugins entry is a version list
      // (only boolean true turns on a marketplace plugin).
      if (Array.isArray(enabledValue)) {
        warnings.push({
          type: 'version-list-not-enabled',
          source: pluginId,
          plugin: pluginName,
        })
      }

      // Check if marketplace source is allowed by enterprise policy
      const marketplaceConfig = knownMarketplaces[marketplaceName!]

      // Fail-closed: if enterprise policy is active and we can't look up the
      // marketplace source (config corrupted/empty, or entry missing), block
      // rather than silently skip the policy check. See hasEnterprisePolicy
      // comment above for the fail-open hazard this guards against.
      //
      // This also fires for the "stale enabledPlugins entry with no registered
      // marketplace" case, which is a UX trade-off: the user gets a policy
      // error instead of plugin-not-found. Accepted because the fallback path
      // (getPluginByIdCacheOnly) does a raw cast of known_marketplaces.json
      // with NO schema validation — if one entry is malformed enough to fail
      // our validation but readable enough for the raw cast, it would load
      // unchecked. Unverifiable source + active policy → block, always.
      if (!marketplaceConfig && hasEnterprisePolicy) {
        // We can't know whether the unverifiable source would actually be in
        // the blocklist or not in the allowlist — so pick the error variant
        // that matches whichever policy IS configured. If an allowlist exists,
        // "not in allowed list" is the right framing; if only a blocklist
        // exists, "blocked by blocklist" is less misleading than showing an
        // empty allowed-sources list.
        errors.push({
          type: 'marketplace-blocked-by-policy',
          source: pluginId,
          plugin: pluginName,
          marketplace: marketplaceName!,
          blockedByBlocklist: strictAllowlist === null,
          allowedSources: (strictAllowlist ?? []).map(s =>
            formatSourceForDisplay(s),
          ),
        })
        return null
      }

      if (
        marketplaceConfig &&
        !isSourceAllowedByPolicy(marketplaceConfig.source)
      ) {
        // Check if explicitly blocked vs not in allowlist for better error context
        const isBlocked = isSourceInBlocklist(marketplaceConfig.source)
        const allowlist = getStrictKnownMarketplaces() || []
        errors.push({
          type: 'marketplace-blocked-by-policy',
          source: pluginId,
          plugin: pluginName,
          marketplace: marketplaceName!,
          blockedByBlocklist: isBlocked,
          allowedSources: isBlocked
            ? []
            : allowlist.map(s => formatSourceForDisplay(s)),
        })
        return null
      }

      // Look up plugin entry from pre-loaded marketplace catalog (no per-plugin I/O).
      // Fall back to getPluginByIdCacheOnly if the catalog couldn't be pre-loaded.
      let result: Awaited<ReturnType<typeof getPluginByIdCacheOnly>> = null
      const marketplace = marketplaceCatalogs.get(marketplaceName!)
      if (marketplace && marketplaceConfig) {
        const entry = marketplace.plugins.find(p => p.name === pluginName)
        if (entry) {
          result = {
            entry,
            marketplaceInstallLocation: marketplaceConfig.installLocation,
          }
        } else {
          // #303 (2.1.345): Follow `renamedTo` / `renames` only when the
          // marketplace catalog is readable.
          const renameRes = resolvePluginRenameWhenMarketplaceReadable({
            pluginId,
            marketplace,
          })
          if (renameRes.action === 'rename' && renameRes.renamedPluginId) {
            const renamedName = parsePluginIdentifier(
              renameRes.renamedPluginId,
            ).name
            const renamedEntry = marketplace.plugins.find(
              p => p.name === renamedName,
            )
            if (renamedEntry) {
              result = {
                entry: renamedEntry,
                marketplaceInstallLocation: marketplaceConfig.installLocation,
              }
            }
          }
        }
      } else {
        result = await getPluginByIdCacheOnly(pluginId)
      }

      if (!result) {
        errors.push({
          type: 'plugin-not-found',
          source: pluginId,
          pluginId: pluginName!,
          marketplace: marketplaceName!,
        })
        return null
      }

      // installed_plugins.json records what's actually cached on disk
      // (version for the full loader's first-pass probe, installPath for
      // the cache-only loader's direct read). Prefer the installation
      // relevant to this project — [0] is wrong under multi-project records.
      const installations = installedPluginsData.plugins[pluginId] ?? []
      const installEntry =
        installations.find(isInstallationRelevantToCurrentProject) ??
        installations[0]
      // #170 (2.1.340): For third-party marketplaces, apply pinned listing
      // metadata captured at install/version time so remote edits to
      // marketplace.json do not mutate already-installed plugins.
      const effectiveEntry = applyPinnedMarketplaceListing(
        result.entry,
        installEntry,
        marketplaceName,
      )
      // densable archive auth: url marketplace source headers + origin URL
      const mktSource = marketplaceConfig?.source
      const marketplaceHeaders =
        mktSource &&
        typeof mktSource === 'object' &&
        mktSource.source === 'url' &&
        mktSource.headers &&
        Object.keys(mktSource.headers).length > 0
          ? mktSource.headers
          : undefined
      const marketplaceUrl =
        mktSource &&
        typeof mktSource === 'object' &&
        mktSource.source === 'url' &&
        typeof mktSource.url === 'string'
          ? mktSource.url
          : undefined
      // Official 2.1.323 #2038: check whether this plugin is enabled ONLY by
      // project settings (not user/local/policy) so missing installations emit
      // `plugin-not-installed` instead of the misleading `plugin-cache-miss`.
      const enabledOnlyByProjectSettings =
        enabledValue === true &&
        installEntry === undefined &&
        isPluginEnabledOnlyByProjectSettings(pluginId)

      return cacheOnly
        ? loadPluginFromMarketplaceEntryCacheOnly(
            effectiveEntry,
            result.marketplaceInstallLocation,
            pluginId,
            enabledValue === true,
            errors,
            installEntry?.installPath,
            warnings,
            mktSource,
            enabledOnlyByProjectSettings,
            fastCache,
          )
        : loadPluginFromMarketplaceEntry(
            effectiveEntry,
            result.marketplaceInstallLocation,
            pluginId,
            enabledValue === true,
            errors,
            installEntry?.version,
            marketplaceHeaders,
            marketplaceUrl,
            mktSource,
            marketplaceName,
            warnings,
            fastCache,
          )
    }),
  )

  for (const [i, result] of results.entries()) {
    if (result.status === 'fulfilled' && result.value) {
      plugins.push(result.value)
    } else if (result.status === 'rejected') {
      const err = toError(result.reason)
      logError(err)
      const pluginId = marketplacePluginEntries[i]![0]
      errors.push({
        type: 'generic-error',
        source: pluginId,
        plugin: pluginId.split('@')[0],
        error: err.message,
      })
    }
  }

  return { plugins, errors, warnings }
}

/**
 * Cache-only variant of loadPluginFromMarketplaceEntry.
 *
 * Skips network (cachePlugin) and disk-copy (copyPluginToVersionedCache).
 * Reads directly from the recorded installPath; if missing, emits
 * 'plugin-cache-miss'. Still extracts ZIP-cached plugins (local, fast).
 */
async function loadPluginFromMarketplaceEntryCacheOnly(
  entry: PluginMarketplaceEntry,
  marketplaceInstallLocation: string,
  pluginId: string,
  enabled: boolean,
  errorsOut: PluginError[],
  installPath: string | undefined,
  warningsOut?: PluginWarning[],
  marketplaceSource?: MarketplaceSource,
  enabledOnlyByProjectSettings?: boolean,
  fastCache?: PluginLoadFastCache,
): Promise<LoadedPlugin | null> {
  let pluginPath: string

  if (typeof entry.source === 'string') {
    // Local relative path — read from the marketplace source dir directly.
    // Skip copyPluginToVersionedCache; startup doesn't need a fresh copy.
    // #240: Cache `stat(marketplaceInstallLocation).isDirectory()` in `marketplaceTree`.
    let marketplaceDir: string
    const cachedIsDir = fastCache?.marketplaceTree.get(
      marketplaceInstallLocation,
    )
    if (cachedIsDir !== undefined) {
      marketplaceDir = cachedIsDir
        ? marketplaceInstallLocation
        : join(marketplaceInstallLocation, '..')
    } else {
      try {
        const isDir = (await stat(marketplaceInstallLocation)).isDirectory()
        fastCache?.marketplaceTree.set(marketplaceInstallLocation, isDir)
        marketplaceDir = isDir
          ? marketplaceInstallLocation
          : join(marketplaceInstallLocation, '..')
      } catch {
        if (enabledOnlyByProjectSettings) {
          errorsOut.push({
            type: 'plugin-not-installed',
            source: pluginId,
            plugin: entry.name,
          })
        } else {
          errorsOut.push({
            type: 'plugin-cache-miss',
            source: pluginId,
            plugin: entry.name,
            installPath: marketplaceInstallLocation,
          })
        }
        return null
      }
    }
    pluginPath = join(marketplaceDir, entry.source)
    // finishLoadingPluginFromPath reads pluginPath — its error handling
    // surfaces ENOENT as a load failure, no need to pre-check here.
  } else {
    // External source (npm/github/url/git-subdir) — use recorded installPath.
    if (!installPath || !(await pathExists(installPath))) {
      if (enabledOnlyByProjectSettings) {
        errorsOut.push({
          type: 'plugin-not-installed',
          source: pluginId,
          plugin: entry.name,
        })
      } else {
        errorsOut.push({
          type: 'plugin-cache-miss',
          source: pluginId,
          plugin: entry.name,
          installPath: installPath ?? '(not recorded)',
        })
      }
      return null
    }
    pluginPath = installPath
  }

  // Zip cache extraction — must still happen in cacheOnly mode (invariant 4)
  if (isPluginZipCacheEnabled() && pluginPath.endsWith('.zip')) {
    const sessionDir = await getSessionPluginCachePath()
    const extractDir = join(
      sessionDir,
      pluginId.replace(/[^a-zA-Z0-9@\-_]/g, '-'),
    )
    try {
      await extractZipToDirectory(pluginPath, extractDir)
      pluginPath = extractDir
    } catch (error) {
      logForDebugging(`Failed to extract plugin ZIP ${pluginPath}: ${error}`, {
        level: 'error',
      })
      errorsOut.push({
        type: 'plugin-cache-miss',
        source: pluginId,
        plugin: entry.name,
        installPath: pluginPath,
      })
      return null
    }
  }

  // Delegate to the shared tail — identical to the full loader from here
  return finishLoadingPluginFromPath(
    entry,
    pluginId,
    enabled,
    errorsOut,
    pluginPath,
    warningsOut,
    {
      source: marketplaceSource,
      installLocation: marketplaceInstallLocation,
    },
    fastCache,
  )
}

/**
 * Load a plugin from a marketplace entry based on its source configuration.
 *
 * Handles different source types:
 * - Relative path: Loads from marketplace repo directory
 * - npm/github/url: Caches then loads from cache
 *
 * @param installedVersion - Version from installed_plugins.json, used as a
 *   first-pass hint for the versioned cache lookup when the marketplace entry
 *   omits `version`. Avoids re-cloning external plugins just to discover the
 *   version we already recorded at install time.
 *
 * Returns both the loaded plugin and any errors encountered during loading.
 * Errors include missing component files and hook load failures.
 */
async function loadPluginFromMarketplaceEntry(
  entry: PluginMarketplaceEntry,
  marketplaceInstallLocation: string,
  pluginId: string,
  enabled: boolean,
  errorsOut: PluginError[],
  installedVersion?: string,
  marketplaceHeaders?: Record<string, string>,
  marketplaceUrl?: string,
  marketplaceSource?: MarketplaceSource,
  marketplaceName?: string,
  warningsOut?: PluginWarning[],
  fastCache?: PluginLoadFastCache,
): Promise<LoadedPlugin | null> {
  logForDebugging(
    `Loading plugin ${entry.name} from source: ${jsonStringify(entry.source)}`,
  )
  let pluginPath: string

  if (typeof entry.source === 'string') {
    // Relative path - resolve relative to marketplace install location
    // #240: Cache `stat(marketplaceInstallLocation).isDirectory()` in `marketplaceTree`.
    const cachedIsDir = fastCache?.marketplaceTree.get(
      marketplaceInstallLocation,
    )
    let isDir: boolean
    if (cachedIsDir !== undefined) {
      isDir = cachedIsDir
    } else {
      isDir = (await stat(marketplaceInstallLocation)).isDirectory()
      fastCache?.marketplaceTree.set(marketplaceInstallLocation, isDir)
    }
    const marketplaceDir = isDir
      ? marketplaceInstallLocation
      : join(marketplaceInstallLocation, '..')
    const sourcePluginPath = join(marketplaceDir, entry.source)

    if (!(await pathExists(sourcePluginPath))) {
      const error = new Error(`Plugin path not found: ${sourcePluginPath}`)
      logForDebugging(`Plugin path not found: ${sourcePluginPath}`, {
        level: 'error',
      })
      logError(error)
      errorsOut.push({
        type: 'generic-error',
        source: pluginId,
        error: `Plugin directory not found at path: ${sourcePluginPath}. Check that the marketplace entry has the correct path.`,
      })
      return null
    }

    // Always copy local plugins to versioned cache
    try {
      // Try to load manifest from plugin directory to check for version field first
      const manifestPath = join(
        sourcePluginPath,
        '.claude-plugin',
        'plugin.json',
      )
      let pluginManifest: PluginManifest | undefined
      try {
        pluginManifest = await loadPluginManifest(
          manifestPath,
          entry.name,
          entry.source,
        )
      } catch {
        // Manifest loading failed - will fall back to provided version or git SHA
      }

      // Calculate version with fallback order:
      // 1. Plugin manifest version, 2. Marketplace entry version, 3. Git SHA, 4. 'unknown'
      const version = await calculatePluginVersion(
        pluginId,
        entry.source,
        pluginManifest,
        marketplaceDir,
        entry.version, // Marketplace entry version as fallback
      )

      // Copy to versioned cache
      pluginPath = await copyPluginToVersionedCache(
        sourcePluginPath,
        pluginId,
        version,
        entry,
        marketplaceDir,
        copyPluginCacheOptionsFromPin(),
      )

      logForDebugging(
        `Resolved local plugin ${entry.name} to versioned cache: ${pluginPath}`,
      )
    } catch (error) {
      const errorMsg = errorMessage(error)
      if (isPluginCacheStorageV5(copyPluginCacheOptionsFromPin().storageV5)) {
        logForDebugging(
          `Failed to copy plugin ${entry.name} to versioned cache: ${errorMsg}. Not loading it from the marketplace clone (strict plugin cache).`,
          { level: 'error' },
        )
        errorsOut.push({
          type: 'generic-error',
          source: pluginId,
          error: `Plugin ${entry.name} could not be copied into the plugin cache (${error instanceof TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS ? errorMsg : 'see debug log'}); it is not loaded from the marketplace copy. Reinstalling the plugin retries the copy.`,
        })
        return null
      }
      logForDebugging(
        `Failed to copy plugin ${entry.name} to versioned cache: ${errorMsg}. Using marketplace path.`,
        { level: 'warn' },
      )
      pluginPath = sourcePluginPath
    }
  } else {
    // External source (npm, github, url, pip) - always use versioned cache
    try {
      // Calculate version with fallback order:
      // 1. No manifest yet, 2. installed_plugins.json version,
      //    3. Marketplace entry version, 4. source.sha / archive.sha256 pin,
      //    5. 'unknown' → ref-tracked, falls through to clone by design.
      const preResolvedSha =
        typeof entry.source === 'object' && entry.source.source === 'archive'
          ? entry.source.sha256
          : 'sha' in entry.source
            ? entry.source.sha
            : undefined
      const version = await calculatePluginVersion(
        pluginId,
        entry.source,
        undefined,
        undefined,
        installedVersion ?? entry.version,
        preResolvedSha,
      )

      const versionedPath = getVersionedCachePath(pluginId, version)

      // Check for cached version — ZIP file (zip cache mode) or directory
      const zipPath = getVersionedZipCachePath(pluginId, version)
      if (isPluginZipCacheEnabled() && (await pathExists(zipPath))) {
        logForDebugging(
          `Using versioned cached plugin ZIP ${entry.name} from ${zipPath}`,
        )
        pluginPath = zipPath
      } else if (await pathExists(versionedPath)) {
        logForDebugging(
          `Using versioned cached plugin ${entry.name} from ${versionedPath}`,
        )
        pluginPath = versionedPath
      } else {
        // Seed cache probe (CCR pre-baked images, read-only). Seed content is
        // frozen at image build time — no freshness concern, 'whatever's there'
        // is what the image builder put there. Primary cache is NOT probed
        // here; ref-tracked sources fall through to clone (the re-clone IS
        // the freshness mechanism). If the clone fails, the plugin is simply
        // disabled for this session — errorsOut.push below surfaces it.
        const seedPath =
          (await probeSeedCache(pluginId, version)) ??
          (version === 'unknown'
            ? await probeSeedCacheAnyVersion(pluginId)
            : null)
        if (seedPath) {
          pluginPath = seedPath
          logForDebugging(
            `Using seed cache for external plugin ${entry.name} at ${seedPath}`,
          )
        } else {
          // Download to temp location, then copy to versioned cache.
          // densable archive: forward same-origin marketplace headers.
          const cached = await cachePlugin(entry.source, {
            manifest: entry,
            marketplaceHeaders,
            marketplaceUrl,
            pluginName: entry.name,
            marketplaceName,
            marketplaceSource,
          })

          // If the pre-clone version was deterministic (source.sha /
          // entry.version / installedVersion), REUSE it. The post-clone
          // recomputation with cached.manifest can return a DIFFERENT value
          // — manifest.version (step 1) outranks gitCommitSha (step 3) —
          // which would cache at e.g. "2.0.0/" while every warm start
          // probes "{sha12}-{hash}/". Mismatched keys = re-clone forever.
          // Recomputation is only needed when pre-clone was 'unknown'
          // (ref-tracked, no hints) — the clone is the ONLY way to learn.
          const actualVersion =
            version !== 'unknown'
              ? version
              : await calculatePluginVersion(
                  pluginId,
                  entry.source,
                  cached.manifest,
                  cached.path,
                  installedVersion ?? entry.version,
                  cached.gitCommitSha,
                )

          // Copy to versioned cache
          // For external sources, marketplaceDir is not applicable (already downloaded)
          pluginPath = await copyPluginToVersionedCache(
            cached.path,
            pluginId,
            actualVersion,
            entry,
            undefined,
            copyPluginCacheOptionsFromPin(),
          )

          // Clean up temp path
          if (cached.path !== pluginPath) {
            await rm(cached.path, { recursive: true, force: true })
          }
        }
      }
    } catch (error) {
      const errorMsg = errorMessage(error)
      logForDebugging(`Failed to cache plugin ${entry.name}: ${errorMsg}`, {
        level: 'error',
      })
      logError(toError(error))
      errorsOut.push({
        type: 'generic-error',
        source: pluginId,
        error: `Failed to download/cache plugin ${entry.name}: ${errorMsg}`,
      })
      return null
    }
  }

  // Zip cache mode: extract ZIP to session temp dir before loading
  if (isPluginZipCacheEnabled() && pluginPath.endsWith('.zip')) {
    const sessionDir = await getSessionPluginCachePath()
    const extractDir = join(
      sessionDir,
      pluginId.replace(/[^a-zA-Z0-9@\-_]/g, '-'),
    )
    try {
      await extractZipToDirectory(pluginPath, extractDir)
      logForDebugging(`Extracted plugin ZIP to session dir: ${extractDir}`)
      pluginPath = extractDir
    } catch (error) {
      // Corrupt ZIP: delete it so next install attempt re-creates it
      logForDebugging(
        `Failed to extract plugin ZIP ${pluginPath}, deleting corrupt file: ${error}`,
      )
      await rm(pluginPath, { force: true }).catch(() => {})
      throw error
    }
  }

  return finishLoadingPluginFromPath(
    entry,
    pluginId,
    enabled,
    errorsOut,
    pluginPath,
    warningsOut,
    {
      source: marketplaceSource,
      installLocation: marketplaceInstallLocation,
    },
    fastCache,
  )
}

/**
 * Shared tail of both loadPluginFromMarketplaceEntry variants.
 *
 * Once pluginPath is resolved (via clone, cache, or installPath lookup),
 * the rest of the load — manifest probe, createPluginFromPath, marketplace
 * entry supplementation — is identical. Extracted so the cache-only path
 * doesn't duplicate ~500 lines.
 */
async function finishLoadingPluginFromPath(
  entry: PluginMarketplaceEntry,
  pluginId: string,
  enabled: boolean,
  errorsOut: PluginError[],
  pluginPath: string,
  warningsOut?: PluginWarning[],
  marketplace?: { source?: MarketplaceSource; installLocation?: string },
  fastCache?: PluginLoadFastCache,
): Promise<LoadedPlugin | null> {
  const errors: PluginError[] = []

  // Check if plugin.json exists to determine if we should use marketplace manifest
  const manifestPath = join(pluginPath, '.claude-plugin', 'plugin.json')
  const hasManifest = await pathExists(manifestPath)

  const {
    plugin,
    errors: pluginErrors,
    warnings: pluginWarnings,
  } = await createPluginFromPath(
    pluginPath,
    pluginId,
    enabled,
    entry.name,
    entry.strict ?? true, // Respect marketplace entry's strict setting
    fastCache,
  )
  errors.push(...pluginErrors)
  warningsOut?.push(...pluginWarnings)

  // Set sha from source if available (for github and url source types)
  if (
    typeof entry.source === 'object' &&
    'sha' in entry.source &&
    entry.source.sha
  ) {
    plugin.sha = entry.source.sha
  }

  // If there's no plugin.json, use marketplace entry as manifest (regardless of strict mode)
  if (!hasManifest) {
    plugin.manifest = {
      ...entry,
      id: undefined,
      source: undefined,
      strict: undefined,
    } as PluginManifest
    plugin.name = plugin.manifest.name

    // Process commands from marketplace entry (densable VHt)
    if (entry.commands) {
      await applyPluginCommandSources(plugin, entry.commands, {
        pluginPath,
        pluginName: entry.name,
        errorSource: pluginId,
        mode: 'replace',
        origin: 'marketplace',
        resolvePath: resolveCommandPathWithinPlugin,
        registerInlineContent: true,
        errors,
      })
    }

    // Process agents from marketplace entry
    if (entry.agents) {
      const agentPaths = Array.isArray(entry.agents)
        ? entry.agents
        : [entry.agents]

      const validPaths = await validatePluginPaths(
        agentPaths,
        pluginPath,
        entry.name,
        pluginId,
        'agents',
        'Agent',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.agentsPaths = validPaths
      }
    }

    // Process skills from marketplace entry
    if (entry.skills) {
      logForDebugging(
        `Processing ${Array.isArray(entry.skills) ? entry.skills.length : 1} skill paths for plugin ${entry.name}`,
      )
      const skillPaths = Array.isArray(entry.skills)
        ? entry.skills
        : [entry.skills]

      // Parallelize pathExists checks; process results in order.
      // Note: previously this loop called pathExists() TWICE per iteration
      // (once in a debug log template, once in the if) — now called once.
      const checks = await Promise.all(
        skillPaths.map(async skillPath => {
          const fullPath = join(pluginPath, skillPath)
          return { skillPath, fullPath, exists: await pathExists(fullPath) }
        }),
      )
      const validPaths: string[] = []
      for (const { skillPath, fullPath, exists } of checks) {
        logForDebugging(
          `Checking skill path: ${skillPath} -> ${fullPath} (exists: ${exists})`,
        )
        if (exists) {
          validPaths.push(fullPath)
        } else {
          logForDebugging(
            `Skill path ${skillPath} from marketplace entry not found at ${fullPath} for ${entry.name}`,
            { level: 'warn' },
          )
          logError(
            new Error(
              `Plugin component file not found: ${fullPath} for ${entry.name}`,
            ),
          )
          errors.push({
            type: 'path-not-found',
            source: pluginId,
            plugin: entry.name,
            path: fullPath,
            component: 'skills',
          })
        }
      }

      logForDebugging(
        `Found ${validPaths.length} valid skill paths for plugin ${entry.name}, setting skillsPaths`,
      )
      if (validPaths.length > 0) {
        plugin.skillsPaths = validPaths
      }
    } else {
      logForDebugging(`Plugin ${entry.name} has no entry.skills defined`)
    }

    // Process output styles from marketplace entry
    if (entry.outputStyles) {
      const outputStylePaths = Array.isArray(entry.outputStyles)
        ? entry.outputStyles
        : [entry.outputStyles]

      const validPaths = await validatePluginPaths(
        outputStylePaths,
        pluginPath,
        entry.name,
        pluginId,
        'output-styles',
        'Output style',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.outputStylesPaths = validPaths
      }
    }

    // Process inline hooks from marketplace entry
    if (entry.hooks) {
      plugin.hooksConfig = entry.hooks as HooksSettings
    }
  } else if (
    !entry.strict &&
    hasManifest &&
    (entry.commands ||
      entry.agents ||
      entry.skills ||
      entry.hooks ||
      entry.outputStyles)
  ) {
    // In non-strict mode with plugin.json, marketplace entries for commands/agents/skills/hooks/outputStyles are conflicts
    const error = new Error(
      `Plugin ${entry.name} has both plugin.json and marketplace manifest entries for commands/agents/skills/hooks/outputStyles. This is a conflict.`,
    )
    logForDebugging(
      `Plugin ${entry.name} has both plugin.json and marketplace manifest entries for commands/agents/skills/hooks/outputStyles. This is a conflict.`,
      { level: 'error' },
    )
    logError(error)
    errorsOut.push({
      type: 'generic-error',
      source: pluginId,
      error: `Plugin ${entry.name} has conflicting manifests: both plugin.json and marketplace entry specify components. Set strict: true in marketplace entry or remove component specs from one location.`,
    })
    return null
  } else if (hasManifest) {
    // Has plugin.json - marketplace can supplement commands/agents/skills/hooks/outputStyles

    // Supplement commands from marketplace entry (densable VHt)
    if (entry.commands) {
      await applyPluginCommandSources(plugin, entry.commands, {
        pluginPath,
        pluginName: entry.name,
        errorSource: pluginId,
        mode: 'append',
        origin: 'marketplace',
        resolvePath: resolveCommandPathWithinPlugin,
        registerInlineContent: true,
        errors,
      })
    }

    // Supplement agents from marketplace entry
    if (entry.agents) {
      const agentPaths = Array.isArray(entry.agents)
        ? entry.agents
        : [entry.agents]

      const validPaths = await validatePluginPaths(
        agentPaths,
        pluginPath,
        entry.name,
        pluginId,
        'agents',
        'Agent',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.agentsPaths = [...(plugin.agentsPaths || []), ...validPaths]
      }
    }

    // Supplement skills from marketplace entry
    if (entry.skills) {
      const skillPaths = Array.isArray(entry.skills)
        ? entry.skills
        : [entry.skills]

      const validPaths = await validatePluginPaths(
        skillPaths,
        pluginPath,
        entry.name,
        pluginId,
        'skills',
        'Skill',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.skillsPaths = [...(plugin.skillsPaths || []), ...validPaths]
      }
    }

    // Supplement output styles from marketplace entry
    if (entry.outputStyles) {
      const outputStylePaths = Array.isArray(entry.outputStyles)
        ? entry.outputStyles
        : [entry.outputStyles]

      const validPaths = await validatePluginPaths(
        outputStylePaths,
        pluginPath,
        entry.name,
        pluginId,
        'output-styles',
        'Output style',
        'from marketplace entry',
        errors,
      )

      if (validPaths.length > 0) {
        plugin.outputStylesPaths = [
          ...(plugin.outputStylesPaths || []),
          ...validPaths,
        ]
      }
    }

    // Supplement hooks from marketplace entry
    if (entry.hooks) {
      plugin.hooksConfig = {
        ...(plugin.hooksConfig || {}),
        ...(entry.hooks as HooksSettings),
      }
    }
  }

  if (marketplace?.source !== undefined) {
    plugin.marketplaceSource = marketplace.source
    // densable `OVo` — read in place only for a relative-path source whose
    // resolved path stays inside the marketplace directory. A cache, archive
    // or seed copy is not seated.
    if (
      typeof entry.source === 'string' &&
      marketplace.installLocation !== undefined
    ) {
      const root = resolve(marketplace.installLocation)
      const resolved = resolve(pluginPath)
      plugin.readInPlace = resolved === root || resolved.startsWith(root + sep)
    }
  }

  errorsOut.push(...errors)
  return plugin
}

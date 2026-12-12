/**
 * Per-host memoized marketplace cache, cache-only lookups,
 * and plugin-by-ID resolution.
 */

import { logForDebugging } from '../../debug.js'
import { errorMessage, isENOENT, withTelemetryMessage } from '../../errors.js'
import { getFsImplementation } from '../../fsOperations.js'
import { getBootstrapSessionHost, HostSlot } from '../../sessionHost.js'
import { jsonParse } from '../../slowOperations.js'
import { isHoverRestOn } from '../../storageV5/hoverRestPin.js'
import { getInitialSettings } from '../../settings/settings.js'
import { getStrictKnownMarketplaces } from '../marketplaceHelpers.js'
import { parsePluginIdentifier } from '../pluginIdentifier.js'
import {
  loadPluginDirectoryMarketplaceByPurpose,
  loadPluginDirectoryMarketplaceListing,
  PLUGIN_DIRECTORY_MARKETPLACE_NAME,
} from '../pluginDirectoryMarketplace.js'
import {
  formatMarketplaceLookalikeHint,
  isAsciiLookalikeOfficialName,
  isBlockedOfficialName,
  isLocalMarketplaceSource,
  type KnownMarketplace,
  type PluginMarketplace,
  type PluginMarketplaceEntry,
} from '../schemas.js'
import { isAbsolute } from 'path'
import {
  readCachedMarketplaceZfe,
  readMarketplaceCacheEntry,
} from './catalogParser.js'
import {
  loadKnownMarketplacesConfig,
  updateKnownMarketplacesConfig,
} from './knownMarketplaces.js'
import { loadAndCacheMarketplace } from './sourceLoader.js'
import {
  asKnownMarketplacesStorage,
  formatMarketplaceCliCommand,
  getKnownMarketplacesFile,
  getOwnMarketplaceEntry,
  isCommandSourceRefused,
  type KnownMarketplacesConfig,
  knownMarketplacesRegistryKey,
  marketplaceCatalogHint,
  throwIfReservedMarketplaceUntrusted,
} from './types.js'

/**
 * Clear all cached marketplace data (for testing)
 */
export function clearMarketplacesCache(): void {
  getMarketplace.cache?.clear?.()
}

function resolvePluginDirectoryHostFlags(): {
  policyBlocked: boolean
  orgEnabled: boolean
} {
  let policyBlocked = false
  try {
    const allowlist = getStrictKnownMarketplaces()
    if (allowlist !== null) {
      policyBlocked = !allowlist.some(
        entry => (entry as { source?: string }).source === 'pluginDirectory',
      )
    }
  } catch {
    policyBlocked = false
  }
  let orgEnabled = false
  try {
    const extra = getInitialSettings().extraKnownMarketplaces
    if (extra && typeof extra === 'object') {
      orgEnabled = Object.values(extra).some(entry => {
        if (!entry || typeof entry !== 'object') return false
        const src = (entry as { source?: { source?: unknown } }).source
        return src?.source === 'pluginDirectory'
      })
    }
  } catch {
    orgEnabled = false
  }
  return { policyBlocked, orgEnabled }
}

/**
 * Get a specific marketplace by name from cache only (no network).
 * Returns null if cache is missing or corrupted.
 * Use this for startup paths that should never block on network.
 */
export async function getMarketplaceCacheOnly(
  name: string,
  storageV5?: unknown,
  options?: { registryEntry?: KnownMarketplace },
): Promise<PluginMarketplace | null> {
  if (options?.registryEntry) {
    return readMarketplaceCacheEntry(storageV5, name, options.registryEntry)
  }
  if (name === PLUGIN_DIRECTORY_MARKETPLACE_NAME) {
    const directory = await loadPluginDirectoryMarketplaceListing({
      storageV5,
      ...resolvePluginDirectoryHostFlags(),
    })
    if (directory?.marketplace) {
      return directory.marketplace as PluginMarketplace
    }
  }
  const backend = asKnownMarketplacesStorage(storageV5)
  const registryKey =
    isHoverRestOn() && backend !== undefined
      ? knownMarketplacesRegistryKey()
      : null
  if (backend !== undefined && registryKey !== null) {
    const loaded = await backend.read([registryKey])
    if (!loaded.ok) {
      logForDebugging(
        `Failed to read cached marketplace ${name}: ${errorMessage(loaded.error)}`,
        { level: 'warn' },
      )
      return null
    }
    const item = loaded.value.items[0]
    if (!item?.found) {
      return null
    }
    let entry: KnownMarketplace | undefined
    try {
      const parsed = jsonParse(Buffer.from(item.value ?? []).toString('utf-8'))
      entry = (parsed as KnownMarketplacesConfig | undefined)?.[name]
    } catch (error) {
      logForDebugging(
        `Failed to read cached marketplace ${name}: ${errorMessage(error)}`,
        { level: 'warn' },
      )
      return null
    }
    return entry ? readMarketplaceCacheEntry(storageV5, name, entry) : null
  }

  const fs = getFsImplementation()
  const configFile = getKnownMarketplacesFile()

  try {
    const content = await fs.readFile(configFile, { encoding: 'utf-8' })
    const config = jsonParse(content) as KnownMarketplacesConfig
    const entry = getOwnMarketplaceEntry(config, name)
    if (!entry) {
      return null
    }
    return readMarketplaceCacheEntry(storageV5, name, entry)
  } catch (error) {
    if (isENOENT(error)) {
      return null
    }
    logForDebugging(
      `Failed to read cached marketplace ${name}: ${errorMessage(error)}`,
      { level: 'warn' },
    )
    return null
  }
}

/**
 * Get a specific marketplace by name
 *
 * First attempts to read from cache. Only fetches from source if:
 * - No cached version exists
 * - Cache is invalid/corrupted
 *
 * This avoids unnecessary network/git operations on every access.
 * Use refreshMarketplace() to explicitly update from source.
 *
 * @param name - The marketplace name to fetch
 * @returns The marketplace object or null if not found/failed
 */
type CachedGetMarketplaceFn = ((
  name: string,
  storageV5?: unknown,
) => Promise<PluginMarketplace>) & {
  cache: Map<string, Promise<PluginMarketplace>>
}

const hostMarketplaceCacheSlot = new HostSlot<{
  cache: Map<string, Promise<PluginMarketplace>>
}>(() => ({
  cache: new Map(),
}))

function memoizePerHost(
  impl: (name: string, storageV5?: unknown) => Promise<PluginMarketplace>,
): CachedGetMarketplaceFn {
  const fn = (
    name: string,
    storageV5?: unknown,
  ): Promise<PluginMarketplace> => {
    const cache = hostMarketplaceCacheSlot.of(getBootstrapSessionHost()).cache
    if (cache.has(name)) {
      return cache.get(name)!
    }
    const pending = impl(name, storageV5)
    cache.set(name, pending)
    return pending
  }
  Object.defineProperty(fn, 'cache', {
    get(): Map<string, Promise<PluginMarketplace>> {
      return hostMarketplaceCacheSlot.of(getBootstrapSessionHost()).cache
    },
    set(next: Map<string, Promise<PluginMarketplace>>) {
      hostMarketplaceCacheSlot.of(getBootstrapSessionHost()).cache = next
    },
    configurable: true,
    enumerable: true,
  })
  return fn as unknown as CachedGetMarketplaceFn
}

/**
 * Memoized per-host function to get marketplace data.
 * Caches the marketplace in memory after loading from disk or network.
 */
export const getMarketplace = memoizePerHost(
  async (name: string, storageV5?: unknown): Promise<PluginMarketplace> => {
    const config = await loadKnownMarketplacesConfig(storageV5)
    const entry = getOwnMarketplaceEntry(config, name)

    if (!entry) {
      throw withTelemetryMessage(
        new Error(
          `Marketplace '${name}' not found in configuration. Available marketplaces: ${Object.keys(config).join(', ')}`,
        ),
        'Marketplace not found in configuration',
      )
    }
    if (isBlockedOfficialName(name)) {
      const prefix = isAsciiLookalikeOfficialName(name)
        ? `Claude Code refuses the marketplace name "${name}": it looks like one of Anthropic's own`
        : `Failed to load marketplace "${name}": its name is reserved or non-ASCII`
      throw new Error(
        `${prefix}. ${formatMarketplaceLookalikeHint(name, {
          declaredInSettings: entry.source.source === 'settings',
        })}`,
      )
    }

    throwIfReservedMarketplaceUntrusted(name, entry)

    if (
      isLocalMarketplaceSource(entry.source) &&
      !isAbsolute(entry.source.path)
    ) {
      const removeCmd = formatMarketplaceCliCommand(
        'plugin marketplace remove',
        name,
      )
      throw withTelemetryMessage(
        new Error(
          `Marketplace "${name}" has a relative source path (${entry.source.path}) ` +
            `in known_marketplaces.json — this is stale state from an older ` +
            `Claude Code version. ${removeCmd ? `Run \`${removeCmd}\` and re-add` : 'Remove and re-add'} it from the original project directory.`,
        ),
        'Marketplace has relative source path (legacy state)',
      )
    }

    const backend = asKnownMarketplacesStorage(storageV5)
    try {
      const hint =
        isHoverRestOn() && backend !== undefined
          ? marketplaceCatalogHint(name, entry.source, entry.installLocation)
          : null
      return await readCachedMarketplaceZfe(
        entry.installLocation,
        backend,
        hint,
      )
    } catch (error) {
      logForDebugging(
        `Cache corrupted or missing for marketplace ${name}, re-fetching from source: ${errorMessage(error)}`,
        {
          level: 'warn',
        },
      )
    }

    let marketplace: PluginMarketplace
    try {
      ;({ marketplace } = await loadAndCacheMarketplace(
        entry.source,
        undefined,
        storageV5,
        name,
      ))
    } catch (error) {
      if (isCommandSourceRefused(error)) {
        throw error
      }
      throw withTelemetryMessage(
        new Error(
          `Failed to load marketplace "${name}" from source (${entry.source.source}): ${errorMessage(error)}`,
        ),
        'Failed to load marketplace from source',
      )
    }

    await updateKnownMarketplacesConfig(fresh => {
      const n = fresh[name]
      if (!n) return null
      fresh[name] = { ...n, lastUpdated: new Date().toISOString() }
      return fresh
    }, storageV5)

    return marketplace
  },
)

/**
 * Get plugin by ID from cache only (no network calls).
 * Returns null if marketplace cache is missing or corrupted.
 * Use this for startup paths that should never block on network.
 *
 * @param pluginId - The plugin ID in format "name@marketplace"
 * @returns The plugin entry or null if not found/cache missing
 */
export async function getPluginByIdCacheOnly(
  pluginId: string,
  storageV5?: unknown,
): Promise<{
  entry: PluginMarketplaceEntry
  marketplaceInstallLocation: string
} | null> {
  const { name: pluginName, marketplace: marketplaceName } =
    parsePluginIdentifier(pluginId)
  if (!pluginName || !marketplaceName) {
    return null
  }
  if (marketplaceName === PLUGIN_DIRECTORY_MARKETPLACE_NAME) {
    const directory = await loadPluginDirectoryMarketplaceByPurpose(
      pluginName,
      storageV5,
      'load',
      false,
      resolvePluginDirectoryHostFlags(),
    )
    const marketplace = directory?.marketplace as PluginMarketplace | undefined
    const plugin = marketplace?.plugins?.find(p => p.name === pluginName)
    if (directory && plugin) {
      return {
        entry: plugin,
        marketplaceInstallLocation: String(directory.installLocation),
      }
    }
    return null
  }

  const backend = asKnownMarketplacesStorage(storageV5)
  const registryKey =
    isHoverRestOn() && backend !== undefined
      ? knownMarketplacesRegistryKey()
      : null
  if (backend !== undefined && registryKey !== null) {
    const loaded = await backend.read([registryKey])
    if (!loaded.ok) {
      return null
    }
    const item = loaded.value.items[0]
    if (!item?.found) {
      return null
    }
    try {
      const parsed = jsonParse(Buffer.from(item.value ?? []).toString('utf-8'))
      const marketplaceConfig = (
        parsed as KnownMarketplacesConfig | undefined
      )?.[marketplaceName]
      if (!marketplaceConfig) {
        return null
      }
      const marketplace = await getMarketplaceCacheOnly(
        marketplaceName,
        storageV5,
      )
      if (!marketplace) {
        return null
      }
      const plugin = marketplace.plugins.find(p => p.name === pluginName)
      if (!plugin) {
        return null
      }
      return {
        entry: plugin,
        marketplaceInstallLocation: marketplaceConfig.installLocation,
      }
    } catch {
      return null
    }
  }

  const fs = getFsImplementation()
  const configFile = getKnownMarketplacesFile()

  try {
    const content = await fs.readFile(configFile, { encoding: 'utf-8' })
    const config = jsonParse(content) as KnownMarketplacesConfig
    const marketplaceConfig = getOwnMarketplaceEntry(config, marketplaceName)

    if (!marketplaceConfig) {
      return null
    }

    const marketplace = await getMarketplaceCacheOnly(marketplaceName)
    if (!marketplace) {
      return null
    }

    const plugin = marketplace.plugins.find(p => p.name === pluginName)
    if (!plugin) {
      return null
    }

    return {
      entry: plugin,
      marketplaceInstallLocation: marketplaceConfig.installLocation,
    }
  } catch {
    return null
  }
}

/**
 * Get plugin by ID from a specific marketplace
 *
 * First tries cache-only lookup. If cache is missing/corrupted,
 * falls back to fetching from source.
 *
 * @param pluginId - The plugin ID in format "name@marketplace"
 * @returns The plugin entry or null if not found
 */
export async function getPluginById(
  pluginId: string,
  storageV5?: unknown,
): Promise<{
  entry: PluginMarketplaceEntry
  marketplaceInstallLocation: string
} | null> {
  const cached = await getPluginByIdCacheOnly(pluginId, storageV5)
  if (cached) {
    return cached
  }

  const { name: pluginName, marketplace: marketplaceName } =
    parsePluginIdentifier(pluginId)
  if (!pluginName || !marketplaceName) {
    return null
  }

  try {
    let config = await loadKnownMarketplacesConfig(storageV5)
    let marketplaceConfig = getOwnMarketplaceEntry(config, marketplaceName)
    // #304 (2.1.345): On a fresh machine where Claude Code was never opened
    // interactively, auto-bootstrap the official marketplace on demand when
    // resolving an `@claude-plugins-official` plugin.
    if (!marketplaceConfig) {
      const { OFFICIAL_MARKETPLACE_NAME } = await import(
        '../officialMarketplace.js'
      )
      if (marketplaceName === OFFICIAL_MARKETPLACE_NAME) {
        const { ensureOfficialMarketplaceForInstall } = await import(
          '../officialMarketplaceStartupCheck.js'
        )
        const ensured = await ensureOfficialMarketplaceForInstall(pluginId)
        if (ensured.installed) {
          config = await loadKnownMarketplacesConfig(storageV5)
          marketplaceConfig = getOwnMarketplaceEntry(config, marketplaceName)
        }
      }
    }
    if (!marketplaceConfig) {
      return null
    }

    const marketplace = await getMarketplace(marketplaceName, storageV5)
    const plugin = marketplace.plugins.find(p => p.name === pluginName)

    if (!plugin) {
      return null
    }

    return {
      entry: plugin,
      marketplaceInstallLocation: marketplaceConfig.installLocation,
    }
  } catch (error) {
    if (isCommandSourceRefused(error)) {
      throw error
    }
    logForDebugging(
      `Could not find plugin ${pluginId}: ${errorMessage(error)}`,
      { level: 'debug' },
    )
    return null
  }
}

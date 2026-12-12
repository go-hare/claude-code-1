/**
 * Official 2.1.337 p5 / aTe / Qge / sMc — plugin-directory marketplace listing.
 *
 * Gold aTe: host is `ignoreToggle && aH()===null ? Fre : UD()`. Missing host
 * or disabled toggle -> null. `onlyMissedListings` is forwarded to
 * `loadPluginDirectoryMarketplace("cache-only", {onlyMissedListings})`.
 */

import { existsSync, readFileSync, statSync } from 'fs'
import { join } from 'path'
import {
  getClaudeConfigHomeDir,
  isEnvDefinedFalsy,
  isEnvTruthy,
} from '../envUtils.js'
import { isCoworkPluginsEnvEnabled } from '../residualFinalEnvGates.js'

function resolveDefaultPluginsDir(): string {
  const dirName = isCoworkPluginsEnvEnabled() ? 'cowork_plugins' : 'plugins'
  return join(getClaudeConfigHomeDir(), dirName)
}

/** Official 2.1.337 `wo` (`chunk-0tke9r7c.js`). */
export const PLUGIN_DIRECTORY_MARKETPLACE_NAME = 'anthropic-plugin-directory'

const PLUGIN_DIRECTORY_CHOICE_FILE = 'plugin-directory-marketplace.json'
const PLUGIN_DIRECTORY_CACHE_FILE = 'plugin-directory-cache-v2.json'
const INSTALLED_PLUGINS_V2_FILE = 'installed_plugins_v2.json'

export type PluginDirectoryMarketplaceHost = {
  isPluginDirectoryMarketplaceEnabled: () => Promise<boolean>
  loadPluginDirectoryMarketplace: (
    mode: 'cache-only' | 'refresh',
    opts: {
      forInstalledPlugin?: boolean
      onlyMissedListings?: boolean
      installRecords?: unknown
      purpose?: string
      trigger?: string
      signal?: AbortSignal
    },
  ) => Promise<{ marketplace: unknown; message?: string }>
  pluginDirectoryRegistryEntry: () => Promise<{
    installLocation: unknown
    source?: { source: 'pluginDirectory' }
    lastUpdated?: string
  }>
}

export type PluginDirectoryMarketplaceListing = {
  marketplace: unknown
  installLocation: unknown
}

let customPluginDirectoryHost: PluginDirectoryMarketplaceHost | null = null

export function setPluginDirectoryMarketplaceHost(
  host: PluginDirectoryMarketplaceHost | null,
): void {
  customPluginDirectoryHost = host
}

function readPluginDirectoryChoiceEnabled(
  pluginsDir: string,
): boolean | undefined {
  const envVal = process.env.CLAUDE_CODE_ENABLE_PLUGIN_DIRECTORY_MARKETPLACE
  if (envVal !== undefined) {
    if (isEnvTruthy(envVal)) return true
    if (isEnvDefinedFalsy(envVal)) return false
  }
  const choicePath = join(pluginsDir, PLUGIN_DIRECTORY_CHOICE_FILE)
  try {
    if (!existsSync(choicePath)) return undefined
    const parsed = JSON.parse(readFileSync(choicePath, 'utf8')) as {
      enabled?: unknown
    }
    return typeof parsed.enabled === 'boolean' ? parsed.enabled : undefined
  } catch {
    return undefined
  }
}

type CachedDirectoryListingRow = {
  id?: string
  name?: string
  [key: string]: unknown
}

type CachedDirectoryFile = {
  listingsOmitted?: boolean
  listings?: CachedDirectoryListingRow[]
  missedListings?: Array<{ listing?: CachedDirectoryListingRow }>
  entryNames?: Record<string, string>
}

function createBuiltinPluginDirectoryMarketplaceHost(
  pluginsDir: string = resolveDefaultPluginsDir(),
  orgEnabled = false,
): PluginDirectoryMarketplaceHost {
  const cachePath = join(pluginsDir, PLUGIN_DIRECTORY_CACHE_FILE)
  return {
    async isPluginDirectoryMarketplaceEnabled(): Promise<boolean> {
      const choice = readPluginDirectoryChoiceEnabled(pluginsDir)
      if (choice !== undefined) return choice
      return orgEnabled
    },
    async loadPluginDirectoryMarketplace(mode, opts) {
      if (mode !== 'cache-only') {
        return {
          marketplace: null,
          message: 'plugin directory refresh is unavailable in this session',
        }
      }
      if (!existsSync(cachePath)) {
        return { marketplace: null, message: 'it has not been loaded yet' }
      }
      try {
        const parsed = JSON.parse(
          readFileSync(cachePath, 'utf8'),
        ) as CachedDirectoryFile
        if (!parsed || parsed.listingsOmitted === true) {
          return { marketplace: null, message: 'it has not been loaded yet' }
        }
        const listings = Array.isArray(parsed.listings) ? parsed.listings : []
        const entryNames = parsed.entryNames ?? {}
        let rows: CachedDirectoryListingRow[]
        if (opts.onlyMissedListings) {
          const presentIds = new Set(
            listings
              .map(row => row?.id)
              .filter((id): id is string => typeof id === 'string'),
          )
          const missed = Array.isArray(parsed.missedListings)
            ? parsed.missedListings
            : []
          rows = missed
            .map(item => item?.listing)
            .filter(
              (row): row is CachedDirectoryListingRow =>
                Boolean(row) &&
                (typeof row?.id !== 'string' || !presentIds.has(row.id)),
            )
        } else {
          rows = listings
        }
        const plugins = rows.map(row => {
          const mappedName =
            typeof row.id === 'string' && typeof entryNames[row.id] === 'string'
              ? entryNames[row.id]
              : row.name
          return mappedName ? { ...row, name: mappedName } : row
        })
        return {
          marketplace: {
            name: PLUGIN_DIRECTORY_MARKETPLACE_NAME,
            owner: { name: 'Anthropic' },
            plugins,
          },
        }
      } catch {
        return {
          marketplace: null,
          message: 'plugin directory cache unreadable',
        }
      }
    },
    async pluginDirectoryRegistryEntry() {
      let lastUpdated = new Date(0).toISOString()
      try {
        const stat = statSync(cachePath)
        if (stat.isFile()) {
          lastUpdated = stat.mtime.toISOString()
        }
      } catch {
        // epoch fallback
      }
      return {
        source: { source: 'pluginDirectory' as const },
        installLocation: join(
          pluginsDir,
          'marketplaces',
          PLUGIN_DIRECTORY_MARKETPLACE_NAME,
        ),
        lastUpdated,
      }
    },
  }
}

function getPluginDirectoryMarketplaceHost(
  ignoreToggle: boolean,
  opts?: { policyBlocked?: boolean; orgEnabled?: boolean; pluginsDir?: string },
): PluginDirectoryMarketplaceHost | null {
  if (customPluginDirectoryHost !== null) {
    return customPluginDirectoryHost
  }
  if (opts?.policyBlocked) {
    return null
  }
  const pluginsDir = opts?.pluginsDir ?? resolveDefaultPluginsDir()
  const choice = readPluginDirectoryChoiceEnabled(pluginsDir)
  const hasOrgSetting = opts?.orgEnabled === true
  const hasCacheFile = existsSync(join(pluginsDir, PLUGIN_DIRECTORY_CACHE_FILE))
  if (choice === false && !ignoreToggle) {
    return null
  }
  if (!ignoreToggle && choice !== true && !hasOrgSetting) {
    return null
  }
  if (ignoreToggle && !hasCacheFile && choice !== true && !hasOrgSetting) {
    return null
  }
  return createBuiltinPluginDirectoryMarketplaceHost(pluginsDir, hasOrgSetting)
}

/**
 * Official 2.1.337 aTe({ignoreToggle, storageV5, onlyMissedListings})
 */
export async function loadPluginDirectoryMarketplaceListing({
  ignoreToggle = false,
  storageV5: _storageV5,
  onlyMissedListings = false,
  policyBlocked = false,
  orgEnabled = false,
  pluginsDir,
}: {
  ignoreToggle?: boolean
  storageV5?: unknown
  onlyMissedListings?: boolean
  policyBlocked?: boolean
  orgEnabled?: boolean
  pluginsDir?: string
} = {}): Promise<PluginDirectoryMarketplaceListing | null> {
  const host = getPluginDirectoryMarketplaceHost(ignoreToggle, {
    policyBlocked,
    orgEnabled,
    pluginsDir,
  })
  if (
    !host ||
    (!ignoreToggle && !(await host.isPluginDirectoryMarketplaceEnabled()))
  ) {
    return null
  }
  const { marketplace } = await host.loadPluginDirectoryMarketplace(
    'cache-only',
    {
      forInstalledPlugin: ignoreToggle,
      onlyMissedListings,
    },
  )
  if (marketplace === null) return null
  const { installLocation } = await host.pluginDirectoryRegistryEntry()
  return { marketplace, installLocation }
}

function hasInstalledPluginDirectoryRecord(
  name: string,
  pluginsDir: string = resolveDefaultPluginsDir(),
): boolean {
  // Official 2.1.337 BLo(e): installed_plugins_v2.json plugins[`${e}@${wo}`]
  try {
    const filePath = join(pluginsDir, INSTALLED_PLUGINS_V2_FILE)
    if (!existsSync(filePath)) return false
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
      plugins?: Record<string, unknown>
    }
    const records =
      parsed.plugins?.[`${name}@${PLUGIN_DIRECTORY_MARKETPLACE_NAME}`]
    return Array.isArray(records) && records.length > 0
  } catch {
    return false
  }
}

/**
 * Official 2.1.337 Qge/qXe(e, n, r, s=!1) — listing wrapper around aTe.
 * Gold ignoreToggle: purpose!=="install" && installed-plugin record.
 * Invent-ban `export function Qge` (SEA also names the Ask dialog Qge).
 */
export function loadPluginDirectoryMarketplaceByPurpose(
  name: string,
  storageV5: unknown,
  purpose: string,
  onlyMissedListings = false,
  opts?: { policyBlocked?: boolean; orgEnabled?: boolean; pluginsDir?: string },
): Promise<PluginDirectoryMarketplaceListing | null> {
  return loadPluginDirectoryMarketplaceListing({
    onlyMissedListings,
    ignoreToggle:
      purpose !== 'install' &&
      hasInstalledPluginDirectoryRecord(name, opts?.pluginsDir),
    storageV5,
    policyBlocked: opts?.policyBlocked,
    orgEnabled: opts?.orgEnabled,
    pluginsDir: opts?.pluginsDir,
  })
}

import { getInitialSettings } from '../../utils/settings/settings.js'
import { loadInstalledPluginsV2 } from '../../utils/plugins/installedPluginsManager.js'
import { getMarketplaceCacheOnly } from '../../utils/plugins/marketplace/catalogLookup.js'
import { loadKnownMarketplacesConfigSafe } from '../../utils/plugins/marketplace/knownMarketplaces.js'
import { getMarketplaceSourceDisplay } from '../../utils/plugins/marketplaceHelpers.js'
import { parsePluginArgs } from './parseArgs.js'

export type PluginArgumentCompletion = {
  value: string
  description?: string
  isFinal?: boolean
  appendSpace?: boolean
}

const LIST_FILTER_COMPLETIONS: PluginArgumentCompletion[] = [
  {
    value: '--enabled',
    description: 'Show only plugins that are on',
    isFinal: true,
  },
  {
    value: '--disabled',
    description: 'Show only plugins that are off',
    isFinal: true,
  },
]

const MARKETPLACE_ACTION_COMPLETIONS: PluginArgumentCompletion[] = [
  { value: 'add', description: 'Add a marketplace from a URL or path' },
  { value: 'remove', description: 'Remove a known marketplace' },
  { value: 'update', description: 'Refresh a marketplace from its source' },
  { value: 'list', description: 'List known marketplaces', isFinal: true },
]

const TOP_LEVEL_COMPLETIONS: PluginArgumentCompletion[] = [
  { value: 'list', description: 'List installed plugins', isFinal: true },
  { value: 'enable', description: 'Turn on an installed plugin' },
  { value: 'disable', description: 'Turn off an installed plugin' },
  { value: 'install', description: 'Install a plugin from a marketplace' },
  { value: 'uninstall', description: 'Remove an installed plugin' },
  { value: 'marketplace', description: 'Manage plugin marketplaces' },
  {
    value: 'directory',
    description: 'Search the Anthropic Directory in Discover',
  },
  {
    value: 'stats',
    description: 'Show skill usage and context costs',
    isFinal: true,
  },
]

function rankCompletions(
  candidates: readonly PluginArgumentCompletion[],
  prefix: string,
): PluginArgumentCompletion[] {
  if (!prefix) return [...candidates]
  const lower = prefix.toLowerCase()
  const startsWith: PluginArgumentCompletion[] = []
  const includes: PluginArgumentCompletion[] = []
  for (const item of candidates) {
    const val = item.value.toLowerCase()
    if (val.startsWith(lower)) {
      startsWith.push(item)
    } else if (val.includes(lower)) {
      includes.push(item)
    }
  }
  return startsWith.concat(includes)
}

function getEnabledPluginSet(): Set<string> {
  try {
    const settings = getInitialSettings()
    const enabled = settings.enabledPlugins ?? {}
    const out = new Set<string>()
    for (const [id, value] of Object.entries(enabled)) {
      if (value === true) out.add(id)
    }
    return out
  } catch {
    return new Set()
  }
}

async function getInstallablePluginCompletions(): Promise<
  PluginArgumentCompletion[]
> {
  try {
    const installed = loadInstalledPluginsV2()
    const installedIds = new Set(Object.keys(installed.plugins))
    const marketplaces = await loadKnownMarketplacesConfigSafe()
    const names = Object.keys(marketplaces).sort()
    const loaded = await Promise.all(
      names.map(async name => ({
        name,
        marketplace: await getMarketplaceCacheOnly(name).catch(() => null),
      })),
    )
    const items: PluginArgumentCompletion[] = []
    for (const { name, marketplace } of loaded) {
      if (!marketplace) continue
      for (const entry of marketplace.plugins) {
        const pluginId = `${entry.name}@${name}`
        if (installedIds.has(pluginId)) continue
        items.push({
          value: pluginId,
          description: entry.description,
          isFinal: true,
        })
      }
    }
    items.sort((a, b) => a.value.localeCompare(b.value))
    return items
  } catch {
    return []
  }
}

async function getKnownMarketplaceCompletions(
  prefix: string,
): Promise<PluginArgumentCompletion[]> {
  try {
    const marketplaces = await loadKnownMarketplacesConfigSafe()
    const items: PluginArgumentCompletion[] = Object.entries(marketplaces)
      .map(([name, entry]) => ({
        value: name,
        description: getMarketplaceSourceDisplay(entry.source),
        isFinal: true,
      }))
      .sort((a, b) => a.value.localeCompare(b.value))
    return rankCompletions(items, prefix)
  } catch {
    return []
  }
}

/**
 * Official 2.1.337 (#2, `chunk-gdcq7dn0.js` `getPluginArgumentCompletions`):
 * Tab argument completions for `/plugin` (and `/marketplace` alias) subcommands,
 * installed plugins, installable marketplace plugins, and known marketplaces.
 */
export async function getPluginArgumentCompletions(
  args: string,
  options?: { invokedAs?: string },
): Promise<PluginArgumentCompletion[]> {
  const raw = args ?? ''
  const tokens = raw.split(/\s+/).filter(Boolean)
  const endsWithSpace = raw === '' || /\s$/.test(raw)
  const prefix = endsWithSpace ? '' : (tokens.at(-1) ?? '')
  const rawPreceding = endsWithSpace ? tokens : tokens.slice(0, -1)
  const invokedAsMarketplace =
    options?.invokedAs?.toLowerCase() === 'marketplace'
  const preceding =
    invokedAsMarketplace &&
    rawPreceding[0]?.toLowerCase() !== 'marketplace' &&
    rawPreceding[0]?.toLowerCase() !== 'market'
      ? ['marketplace', ...rawPreceding]
      : rawPreceding

  if (preceding.length === 0) {
    return rankCompletions(TOP_LEVEL_COMPLETIONS, prefix)
  }

  const subcommand = preceding[0]?.toLowerCase()
  if (preceding.length === 1) {
    switch (subcommand) {
      case 'enable':
      case 'disable':
      case 'uninstall': {
        try {
          const installed = loadInstalledPluginsV2()
          let entries = Object.entries(installed.plugins).filter(
            ([, list]) => Array.isArray(list) && list.length > 0,
          )
          if (subcommand === 'enable' || subcommand === 'disable') {
            const enabledSet = getEnabledPluginSet()
            const wantEnabled = subcommand === 'disable'
            entries = entries.filter(
              ([id]) => enabledSet.has(id) === wantEnabled,
            )
          }
          const items: PluginArgumentCompletion[] = entries
            .map(([id, list]) => {
              const version = list[0]?.version
              return {
                value: id,
                description: version ? `v${version}` : undefined,
                isFinal: true,
              }
            })
            .sort((a, b) => a.value.localeCompare(b.value))
          return rankCompletions(items, prefix)
        } catch {
          return []
        }
      }
      case 'install':
      case 'i': {
        if (prefix.includes('/') || prefix.includes('\\')) return []
        const items = await getInstallablePluginCompletions()
        return rankCompletions(items, prefix)
      }
      case 'list':
      case 'ls':
        return rankCompletions(LIST_FILTER_COMPLETIONS, prefix)
      case 'marketplace':
      case 'market':
        return rankCompletions(MARKETPLACE_ACTION_COMPLETIONS, prefix)
      // `/marketplace remove <name>` / `/marketplace update <name>` alias invocations
      case 'remove':
      case 'rm':
      case 'update':
        return getKnownMarketplaceCompletions(prefix)
      default:
        return []
    }
  }

  if (
    preceding.length === 2 &&
    (subcommand === 'install' || subcommand === 'i') &&
    prefix !== ''
  ) {
    const parsed = parsePluginArgs(preceding.join(' '))
    if (
      parsed.type === 'install' &&
      parsed.plugin !== undefined &&
      parsed.marketplace === undefined
    ) {
      return rankCompletions(
        [
          {
            value: '--marketplace',
            description: 'Install from a marketplace source, adding it first',
          },
        ],
        prefix,
      )
    }
  }

  if (
    preceding.length === 2 &&
    (subcommand === 'marketplace' || subcommand === 'market')
  ) {
    const action = preceding[1]?.toLowerCase()
    if (action === 'remove' || action === 'rm' || action === 'update') {
      return getKnownMarketplaceCompletions(prefix)
    }
  }

  return []
}

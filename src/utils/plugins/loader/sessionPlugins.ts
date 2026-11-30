/**
 * Session-only (--plugin-dir, inline URLs), synced cloud plugins,
 * plugin directory collection classification, and source merging.
 */

import { getSyncedPluginDirs } from '../../../bootstrap/state.js'
import type {
  LoadedPlugin,
  PluginError,
  PluginManifest,
  PluginWarning,
} from '../../../types/plugin.js'
import { logForDebugging } from '../../debug.js'
import { errorMessage, isENOENT } from '../../errors.js'
import { pathExists } from '../../file.js'
import { logError } from '../../log.js'
import { getSettings_DEPRECATED } from '../../settings/settings.js'
import {
  foldPluginName,
  isSyncedPluginEnabled,
  SYNCED_MARKETPLACE_NAME,
} from '../pluginIdentifier.js'
import { markSyncedDirsLoaded } from '../syncedPluginCloudSync.js'
import {
  applySyncedPluginAttribution,
  hydrateSyncedPluginDirsFromDisk,
  readSyncedPluginAttributionMap,
} from '../syncedPluginHydrate.js'
import {
  downloadZpfUrlZip,
  extractZpfInlineZip,
  isZpfZipPath,
  stripUnprintablePluginVersion,
  zpfAffNameError,
} from '../zpfLoad.js'
import {
  probeZpfPluginPath,
  zpfPathNotFoundError,
  zpfPathNotFoundLog,
} from '../zpfPluginPath.js'
import type { Dirent } from 'fs'
import { lstat, readdir } from 'fs/promises'
import { basename, dirname, join, resolve } from 'path'
import { createPluginFromPath } from './pluginBuilder.js'

/**
 * Load session-only plugins from --plugin-dir / --plugin-dir-no-mcp CLI flags.
 *
 * These plugins are loaded directly without going through the marketplace system.
 * They appear with source='plugin-name@inline' and are always enabled for the current session.
 *
 * densable: `--plugin-dir-no-mcp` sets `skipMcpDiscovery` so the engine will not
 * read the plugin's `.mcp.json` (caller owns MCP connections).
 * Missing paths use the same Zpf `/mnt/` retry + `errno` as synced.
 *
 * @param sessionPluginPaths - Array of plugin directory paths from CLI
 * @returns LoadedPlugin objects and any errors encountered
 */
type ZpfPathLoadItem = {
  plugin?: LoadedPlugin
  errors: PluginError[]
  warnings: PluginWarning[]
}

/** densable Zpf path-kind after resolve: probe → zip → JAi → Aff → Tff. */
async function loadOneZpfPathPlugin(
  initialResolvedPath: string,
  index: number,
  marketplace: 'inline' | typeof SYNCED_MARKETPLACE_NAME,
  options: {
    skipMcp?: boolean
    enabledPlugins?: Record<string, boolean | string[] | undefined>
    allPaths?: readonly string[]
    getHydratedSyncedDirs?: () => Promise<string[]>
  } = {},
): Promise<ZpfPathLoadItem> {
  let resolvedPath = initialResolvedPath
  let probe = await probeZpfPluginPath(resolvedPath)
  // densable 2.1.299 #608: when another process just rotated a synced plugin
  // directory, fall back to the manifest's current successor dir for the same
  // logical item instead of surfacing a spurious `synced[N] commands path not found`.
  if (
    !probe.exists &&
    probe.errno === 'ENOENT' &&
    marketplace === SYNCED_MARKETPLACE_NAME &&
    options.getHydratedSyncedDirs
  ) {
    const stripGen = (name: string): string =>
      name.replace(/~g(?:[2-9]|[1-9]\d+)$/, '')
    const targetBase = stripGen(basename(resolvedPath))
    const targetDir = dirname(resolvedPath)
    const hydrated = await options.getHydratedSyncedDirs()
    const successor = hydrated
      .map(p => resolve(p))
      .find(
        p =>
          p !== resolvedPath &&
          dirname(p) === targetDir &&
          stripGen(basename(p)) === targetBase &&
          !(options.allPaths ?? []).includes(p),
      )
    if (successor !== undefined) {
      const successorProbe = await probeZpfPluginPath(successor)
      if (successorProbe.exists) {
        logForDebugging(
          `Synced plugin dir ${resolvedPath} is gone; the sync manifest now places it at ${successor}, loading that`,
          { level: 'warn' },
        )
        resolvedPath = successor
        probe = successorProbe
      } else {
        logForDebugging(
          `Synced plugin dir ${resolvedPath} is gone and its manifest successor ${successor} did not stat either (${successorProbe.errno ?? 'UNKNOWN'})`,
          { level: 'warn' },
        )
      }
    }
  }
  if (!probe.exists) {
    logForDebugging(zpfPathNotFoundLog(resolvedPath, probe), {
      level: 'warn',
    })
    return {
      plugin: undefined,
      errors: [
        zpfPathNotFoundError(`${marketplace}[${index}]`, resolvedPath, probe),
      ],
      warnings: [],
    }
  }

  let loadPath = resolvedPath
  if (isZpfZipPath(resolvedPath)) {
    loadPath = await extractZpfInlineZip(resolvedPath, index)
  }

  const dirName = basename(loadPath).replace(/\.zip$/i, '')
  const { plugin, errors, warnings } = await createPluginFromPath(
    loadPath,
    `${dirName}@${marketplace}`,
    true,
    dirName,
  )

  const manifestPath = join(loadPath, '.claude-plugin', 'plugin.json')
  const aff = zpfAffNameError(
    plugin,
    `${marketplace}[${index}]`,
    (await pathExists(manifestPath)) ? manifestPath : null,
    marketplace === SYNCED_MARKETPLACE_NAME,
  )
  if (aff) {
    return {
      plugin: undefined,
      errors: [
        aff.type === 'manifest-validation-error'
          ? { ...aff, path: resolvedPath }
          : aff,
        ...errors,
      ],
      warnings,
    }
  }

  stripUnprintablePluginVersion(plugin)
  plugin.source = `${plugin.name}@${marketplace}`
  plugin.repository =
    marketplace === SYNCED_MARKETPLACE_NAME
      ? plugin.source
      : `${plugin.name}@${marketplace}`
  if (marketplace === SYNCED_MARKETPLACE_NAME) {
    plugin.enabled = isSyncedPluginEnabled(
      plugin.source,
      (plugin.manifest as PluginManifest & { defaultEnabled?: boolean })
        .defaultEnabled,
      options.enabledPlugins,
    )
  }
  if (options.skipMcp) {
    plugin.skipMcpDiscovery = true
    plugin.mcpServers = {}
  }

  logForDebugging(
    marketplace === 'inline'
      ? `Loaded inline plugin from path: ${plugin.name}${options.skipMcp ? ' (no-mcp)' : ''}`
      : `Loaded synced plugin from path: ${plugin.name}`,
  )
  return { plugin, errors, warnings }
}

const PLUGIN_DIR_COLLECTION_SKIP = new Set(['__MACOSX', '.DS_Store'])

/**
 * densable Tfn / L5 — a directory is one plugin when `.claude-plugin/plugin.json`
 * or a component marker other than a marketplace-only `.claude-plugin/` is at
 * the top. Otherwise it is a folder of plugins (mQo collection).
 */
async function pluginDirTopMarker(dir: string): Promise<string | undefined> {
  if (await pathExists(join(dir, '.claude-plugin', 'plugin.json'))) {
    return '.claude-plugin/plugin.json'
  }
  for (const name of [
    'commands',
    'skills',
    'agents',
    'hooks',
    'themes',
    'output-styles',
    'monitors',
    'workflows',
    'SKILL.md',
    '.mcp.json',
    '.lsp.json',
  ]) {
    if (name === '.mcp.json') {
      const isEmptyOrMissing = await lstat(join(dir, '.mcp.json')).then(
        st => st.isFile() && st.size === 0,
        err => isENOENT(err),
      )
      if (!isEmptyOrMissing) return name
      continue
    }
    if (await pathExists(join(dir, name))) return name
  }
  return undefined
}

type PluginDirCollectionClass =
  | { kind: 'plugin'; marker: string }
  | {
      kind: 'collection'
      children: string[]
      skipped: string[]
      isMarketplaceRoot: boolean
    }
  | { kind: 'unreadable' }

/** densable L5 — classify a --plugin-dir path as one plugin vs a folder of plugins. */
export async function classifyPluginDirCollection(
  dir: string,
): Promise<PluginDirCollectionClass> {
  let entries: Dirent<string>[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return { kind: 'unreadable' }
  }
  const isMarketplaceRoot =
    (await pathExists(join(dir, '.claude-plugin', 'marketplace.json'))) &&
    !(await pathExists(join(dir, '.claude-plugin', 'plugin.json')))
  const marker = await pluginDirTopMarker(dir)
  if (marker !== undefined) {
    return { kind: 'plugin', marker }
  }
  const childNames = entries
    .filter(
      e =>
        (e.isDirectory() || e.isSymbolicLink()) &&
        !e.name.startsWith('.') &&
        !PLUGIN_DIR_COLLECTION_SKIP.has(e.name),
    )
    .map(e => e.name)
    .toSorted()
  const presence = await Promise.all(
    childNames.map(name =>
      pathExists(join(dir, name, '.claude-plugin', 'plugin.json')),
    ),
  )
  return {
    kind: 'collection',
    children: childNames.filter((_, i) => presence[i]),
    skipped: childNames.filter((_, i) => !presence[i]),
    isMarketplaceRoot,
  }
}

/** densable mQo — zip stays one entry; a folder of plugins expands to children. */
async function expandPluginDirCollectionEntries<T extends { value: string }>(
  entries: T[],
): Promise<T[]> {
  const expanded = await Promise.all(
    entries.map(async entry => {
      if (isZpfZipPath(entry.value)) return [entry]
      const abs = resolve(entry.value)
      const classified = await classifyPluginDirCollection(abs)
      if (classified.kind === 'plugin') {
        logForDebugging(
          `--plugin-dir ${abs} is one plugin: ${classified.marker} at its top marks it`,
        )
      }
      if (classified.kind !== 'collection') return [entry]
      logForDebugging(
        `--plugin-dir ${abs} is a folder of plugins` +
          (classified.isMarketplaceRoot
            ? ` (its marketplace.json lists plugins and is not read here; with no plugin.json beside it the folder is not itself a plugin)`
            : ' (nothing at its top marks it as one plugin)') +
          `: loading ${classified.children.join(', ') || 'none'}` +
          (classified.skipped.length > 0
            ? `; no manifest in ${classified.skipped.join(', ')}`
            : ''),
      )
      return classified.children.map(child => ({
        ...entry,
        value: join(abs, child),
      }))
    }),
  )
  return expanded.flat()
}

export async function loadSessionOnlyPlugins(
  sessionPluginPaths: Array<string>,
  options?: { skipMcpDiscovery?: boolean },
): Promise<{
  plugins: LoadedPlugin[]
  errors: PluginError[]
  warnings: PluginWarning[]
}> {
  if (sessionPluginPaths.length === 0) {
    return { plugins: [], errors: [], warnings: [] }
  }

  const skipMcp = options?.skipMcpDiscovery === true
  // densable mQo: a --plugin-dir folder of plugins loads each child that has
  // .claude-plugin/plugin.json; a zip or a plugin-shaped root stays one entry.
  const expanded = await expandPluginDirCollectionEntries(
    sessionPluginPaths.map(pluginPath => ({
      value: pluginPath,
      skipMcp,
    })),
  )
  // densable Zpf: Promise.all(e.map) then flatMap plugins/errors/warnings
  const items = await Promise.all(
    expanded.map(async (entry, index) => {
      try {
        return await loadOneZpfPathPlugin(
          resolve(entry.value),
          index,
          'inline',
          {
            skipMcp: entry.skipMcp,
          },
        )
      } catch (error) {
        const errorMsg = errorMessage(error)
        logForDebugging(
          `Failed to load session plugin from ${entry.value}: ${errorMsg}`,
          { level: 'warn' },
        )
        return {
          plugin: undefined,
          errors: [
            {
              type: 'generic-error' as const,
              source: `inline[${index}]`,
              error: `Failed to load plugin: ${errorMsg}`,
              path: resolve(entry.value),
            },
          ],
          warnings: [],
        }
      }
    }),
  )

  const plugins = items.flatMap(item => (item.plugin ? [item.plugin] : []))
  const errors = items.flatMap(item => item.errors)
  const warnings = items.flatMap(item => item.warnings)

  if (plugins.length > 0) {
    logForDebugging(
      `Loaded ${plugins.length} session-only plugins from --plugin-dir${skipMcp ? '-no-mcp' : ''}`,
    )
  }

  return { plugins, errors, warnings }
}

/**
 * densable Zpf url-kind — `--plugin-url` zip fetch then the same JAi path.
 */
export async function loadSessionOnlyPluginUrls(urls: Array<string>): Promise<{
  plugins: LoadedPlugin[]
  errors: PluginError[]
  warnings: PluginWarning[]
}> {
  if (urls.length === 0) {
    return { plugins: [], errors: [], warnings: [] }
  }
  const items = await Promise.all(
    urls.map(async (url, index) => {
      try {
        const zipPath = await downloadZpfUrlZip(url, index)
        return await loadOneZpfPathPlugin(zipPath, index, 'inline')
      } catch (error) {
        const errorMsg = errorMessage(error).replace(/\?[^\s"']*/g, '')
        logForDebugging(
          `Failed to load session plugin from ${url.replace(/\?[^\s"']*/g, '')}: ${errorMsg}`,
          { level: 'warn' },
        )
        return {
          plugin: undefined,
          errors: [
            {
              type: 'generic-error' as const,
              source: `inline[${index}]`,
              error: `Failed to load plugin: ${errorMsg}`,
            },
          ],
          warnings: [],
        }
      }
    }),
  )
  const plugins = items.flatMap(item => (item.plugin ? [item.plugin] : []))
  const errors = items.flatMap(item => item.errors)
  const warnings = items.flatMap(item => item.warnings)
  if (plugins.length > 0) {
    logForDebugging(`Loaded ${plugins.length} directory-loaded plugins`)
  }
  return { plugins, errors, warnings }
}

/**
 * densable `Zpf(..., {marketplaceName: iN})` — load claude.ai-synced plugin dirs.
 * Source is `{manifest.name}@synced`. Enabled follows official `f3a`/`AKp`
 * (settings opt-in, else default-on). Does not invent who populated the dirs.
 * Missing W1h leaves stay in `qMr`; this reports official `path-not-found`
 * (`Zpf` `/mnt/` retry + `errno`).
 */
export async function loadSyncedPlugins(
  syncedPluginPaths: Array<string>,
): Promise<{
  plugins: LoadedPlugin[]
  errors: PluginError[]
  warnings: PluginWarning[]
}> {
  if (syncedPluginPaths.length === 0) {
    return { plugins: [], errors: [], warnings: [] }
  }

  const enabledPlugins = getSettings_DEPRECATED()?.enabledPlugins
  const resolvedPaths = syncedPluginPaths.map(p => resolve(p))
  markSyncedDirsLoaded(resolvedPaths)
  let hydratedDirsPromise: Promise<string[]> | undefined
  const getHydratedSyncedDirs = (): Promise<string[]> =>
    (hydratedDirsPromise ??= hydrateSyncedPluginDirsFromDisk()
      .then(() => getSyncedPluginDirs())
      .catch(err => {
        logError(err)
        return []
      }))
  // densable Zpf: Promise.all(e.map) then flatMap plugins/errors/warnings
  const items = await Promise.all(
    resolvedPaths.map(async (resolvedPath, index) => {
      try {
        return await loadOneZpfPathPlugin(
          resolvedPath,
          index,
          SYNCED_MARKETPLACE_NAME,
          {
            enabledPlugins,
            allPaths: resolvedPaths,
            getHydratedSyncedDirs,
          },
        )
      } catch (error) {
        const errorMsg = errorMessage(error)
        logForDebugging(
          `Failed to load synced plugin from ${resolvedPath}: ${errorMsg}`,
          { level: 'warn' },
        )
        return {
          plugin: undefined,
          errors: [
            {
              type: 'generic-error' as const,
              source: `${SYNCED_MARKETPLACE_NAME}[${index}]`,
              error: `Failed to load plugin: ${errorMsg}`,
              path: resolvedPath,
            },
          ],
          warnings: [],
        }
      }
    }),
  )

  const plugins = items.flatMap(item => (item.plugin ? [item.plugin] : []))
  const errors = items.flatMap(item => item.errors)
  const warnings = items.flatMap(item => item.warnings)

  // densable 2.1.246 hyo load copy — Gbn fields onto LoadedPlugin
  const attribution = await readSyncedPluginAttributionMap()
  for (const plugin of plugins) {
    applySyncedPluginAttribution(plugin, attribution.get(plugin.name))
  }

  if (plugins.length > 0) {
    logForDebugging(`Loaded ${plugins.length} claude.ai-synced plugins`)
  }

  return { plugins, errors, warnings }
}

type SyncedCopyFate = 'used' | 'disabled' | 'dropped'

function syncedDuplicateNameError(
  plugin: LoadedPlugin,
  first: LoadedPlugin,
  fate: SyncedCopyFate,
): PluginError {
  const laterDir = basename(plugin.path)
  const firstDir = basename(first.path)
  const error =
    fate === 'used'
      ? `Not loaded \u2014 the claude.ai-synced copy in ${laterDir}/ declares the same plugin name "${plugin.name}" as ${firstDir}/, which is used instead`
      : fate === 'disabled'
        ? `Not loaded \u2014 the claude.ai-synced copy in ${laterDir}/ declares the same plugin name "${plugin.name}" as ${firstDir}/, which is kept as a disabled row`
        : `Not loaded \u2014 the claude.ai-synced copy in ${laterDir}/ declares the same plugin name "${plugin.name}" as ${firstDir}/ (the first claude.ai copy of that name); only one synced copy per name is considered`
  return {
    type: 'generic-error',
    orphan: true,
    source: `${laterDir}@${SYNCED_MARKETPLACE_NAME}`,
    error,
  }
}

/**
 * Merge plugins from session (--plugin-dir), marketplace (installed), and
 * builtin sources. Session plugins override marketplace plugins with the
 * same name — the user explicitly pointed at a directory for this session.
 *
 * Exception: marketplace plugins locked by managed settings (policySettings)
 * cannot be overridden. Enterprise admin intent beats local dev convenience.
 * When a session plugin collides with a managed one, the session copy is
 * dropped and an error is returned for surfacing.
 *
 * Without this dedup, both versions sat in the array and marketplace won
 * on first-match, making --plugin-dir useless for iterating on an
 * installed plugin.
 */
export function mergePluginSources(sources: {
  session: LoadedPlugin[]
  marketplace: LoadedPlugin[]
  builtin: LoadedPlugin[]
  /** Official 2.1.328 `@skills-dir` plugins (`loadSkillsAsPlugins`). */
  skillsDir?: LoadedPlugin[]
  /** densable `e.synced` — claude.ai copies; local same-name wins */
  synced?: LoadedPlugin[]
  managedNames?: Set<string> | null
}): { plugins: LoadedPlugin[]; errors: PluginError[] } {
  const errors: PluginError[] = []
  const managed = sources.managedNames

  // Managed settings win over --plugin-dir. Drop session plugins whose
  // name appears in policySettings.enabledPlugins (whether force-enabled
  // OR force-disabled — both are admin intent that --plugin-dir must not
  // bypass). Surface an error so the user knows why their dev copy was
  // ignored.
  //
  // NOTE: managedNames contains the pluginId prefix (entry.name), which is
  // expected to equal manifest.name by convention (schema description at
  // schemas.ts PluginMarketplaceEntry.name). If a marketplace publishes a
  // plugin where entry.name ≠ manifest.name, this guard will silently miss —
  // but that's a marketplace misconfiguration that breaks other things too
  // (e.g., ManagePlugins constructs pluginIds from manifest.name).
  const sessionPlugins = sources.session.filter(p => {
    if (managed?.has(p.name)) {
      logForDebugging(
        `Plugin "${p.name}" from --plugin-dir is blocked by managed settings`,
        { level: 'warn' },
      )
      errors.push({
        type: 'generic-error',
        source: p.source,
        plugin: p.name,
        error: `--plugin-dir copy of "${p.name}" ignored: plugin is locked by managed settings`,
      })
      return false
    }
    return true
  })

  const sessionNames = new Set(sessionPlugins.map(p => p.name))
  const marketplacePlugins = sources.marketplace.filter(p => {
    if (sessionNames.has(p.name)) {
      logForDebugging(
        `Plugin "${p.name}" from --plugin-dir overrides installed version`,
      )
      return false
    }
    return true
  })
  const higherPriorityNames = new Set([
    ...sessionNames,
    ...marketplacePlugins.map(p => p.name),
  ])
  const skillsDirPlugins = (sources.skillsDir ?? []).filter(p => {
    if (managed?.has(p.name)) {
      errors.push({
        type: 'generic-error',
        orphan: true,
        source: p.source,
        plugin: p.name,
        error: `skills-dir copy of "${p.name}" ignored: plugin is locked by managed settings`,
      })
      return false
    }
    if (higherPriorityNames.has(p.name)) {
      logForDebugging(
        `skills-dir plugin "${p.name}" shadowed by higher-priority plugin`,
      )
      return false
    }
    return true
  })
  // densable kff `e.synced`: first-wins among synced copies; managed drop;
  // enabled local (session / marketplace / skillsDir / builtin) shadows. Official zD
  // applies to this arm only — session↔marketplace matching stays exact.
  let syncedPlugins: LoadedPlugin[] = []
  if (sources.synced?.length) {
    const localByFold = new Map<string, string>()
    for (const group of [
      sessionPlugins,
      marketplacePlugins,
      skillsDirPlugins,
      sources.builtin,
    ]) {
      for (const plugin of group) {
        const folded = foldPluginName(plugin.name)
        if (plugin.enabled !== false && !localByFold.has(folded)) {
          localByFold.set(folded, plugin.source)
        }
      }
    }

    const managedFolded = sources.managedNames
      ? new Set(Array.from(sources.managedNames, foldPluginName))
      : null
    const seen = new Map<
      string,
      { first: LoadedPlugin; fate: SyncedCopyFate }
    >()

    syncedPlugins = sources.synced.filter(plugin => {
      const folded = foldPluginName(plugin.name)
      const previous = seen.get(folded)
      if (previous) {
        errors.push(
          syncedDuplicateNameError(plugin, previous.first, previous.fate),
        )
        return false
      }

      let fate: SyncedCopyFate
      const localSource = localByFold.get(folded)
      if (managedFolded?.has(folded)) {
        errors.push({
          type: 'generic-error',
          orphan: true,
          source: plugin.source,
          error: `claude.ai-synced copy of "${plugin.name}" ignored: plugin is locked by managed settings`,
        })
        fate = 'dropped'
      } else if (localSource === undefined || plugin.enabled === false) {
        fate = plugin.enabled === false ? 'disabled' : 'used'
      } else {
        logForDebugging(
          `Synced plugin "${plugin.name}" shadowed by local copy ${localSource}`,
        )
        errors.push({
          type: 'synced-plugin-shadowed',
          orphan: true,
          source: plugin.source,
          shadowedBy: localSource,
        })
        fate = 'dropped'
      }

      seen.set(folded, { first: plugin, fate })
      return fate !== 'dropped'
    })
  }

  // Official 2.1.328 `[...session, ...marketplace, ...skillsDir, ...synced, ...builtin]`
  return {
    plugins: [
      ...sessionPlugins,
      ...marketplacePlugins,
      ...skillsDirPlugins,
      ...syncedPlugins,
      ...sources.builtin,
    ],
    errors,
  }
}

/**
 * Per-host plugin loader cache slots, session load orchestration,
 * plugin settings cascade caching, startup notices, and initial-load gating.
 */

import {
  getInlinePlugins,
  getInlinePluginsNoMcp,
  getInlinePluginUrls,
  getSyncedPluginDirs,
} from '../../../bootstrap/state.js'
import { getBuiltinPlugins } from '../../../plugins/builtinPlugins.js'
import {
  formatPluginAgentStartupNotice,
  type LoadedPlugin,
  type PluginError,
  type PluginLoadResult,
  type PluginWarning,
} from '../../../types/plugin.js'
import { logForDebugging } from '../../debug.js'
import { logError } from '../../log.js'
import { isSyncPluginInstallEnabled } from '../../residualFinalEnvGates.js'
import { getBootstrapSessionHost, HostSlot } from '../../sessionHost.js'
import {
  clearPluginSettingsBase,
  getPluginSettingsBase,
  resetSettingsCache,
  setPluginSettingsBase,
} from '../../settings/settingsCache.js'
import { verifyAndDemote } from '../dependencyResolver.js'
import { getManagedPluginNames } from '../managedPlugins.js'
import { filterPluginsByEngineRange } from '../pluginEngineRange.js'
import { applyManagedPluginRedirects } from '../pluginRedirects.js'
import { SYNCED_MARKETPLACE_NAME } from '../pluginIdentifier.js'
import {
  ensureSyncedPluginDirsHydrated,
  getSyncedPluginSyncErrors,
} from '../syncedPluginCloudSync.js'
import { loadPluginsFromMarketplaces } from './marketplacePlugins.js'
import {
  loadSessionOnlyPlugins,
  loadSessionOnlyPluginUrls,
  loadSyncedPlugins,
  mergePluginSources,
} from './sessionPlugins.js'
import { loadSkillsAsPlugins } from './skillsPlugins.js'

/**
 * Main plugin loading function that discovers and loads all plugins.
 *
 * This function is memoized to avoid repeated filesystem scanning and is
 * the primary entry point for the plugin system. It discovers plugins from
 * multiple sources and returns categorized results.
 *
 * Loading order and precedence (see mergePluginSources):
 * 1. Session-only plugins (from --plugin-dir CLI flag) — override
 *    installed plugins with the same name, UNLESS that plugin is
 *    locked by managed settings (policySettings, either force-enabled
 *    or force-disabled)
 * 2. Marketplace-based plugins (plugin@marketplace format from settings)
 * 3. claude.ai-synced plugins (`name@synced`) — never override a same-named
 *    local copy (session / marketplace / builtin)
 * 4. Built-in plugins shipped with the CLI
 *
 * Name collision: session plugin wins over installed. The user explicitly
 * pointed at a directory for this session — that intent beats whatever
 * is installed. Exception: managed settings (enterprise policy) win over
 * --plugin-dir. Admin intent beats local dev convenience.
 *
 * Error collection:
 * - Non-fatal errors are collected and returned
 * - System continues loading other plugins on errors
 * - Errors include source information for debugging
 *
 * @returns Promise resolving to categorized plugin results:
 *   - enabled: Array of enabled LoadedPlugin objects
 *   - disabled: Array of disabled LoadedPlugin objects
 *   - errors: Array of loading errors with source information
 */
type CachedPluginLoaderFn = (() => Promise<PluginLoadResult>) & {
  cache: Map<unknown, Promise<PluginLoadResult>>
}

type HostPluginLoaderState = {
  allPluginsCache: Map<unknown, Promise<PluginLoadResult>>
  allPluginsCacheOnlyCache: Map<unknown, Promise<PluginLoadResult>>
  pluginAgentSettingSource: string | undefined
  initialPluginLoadPromise: Promise<void> | undefined
  initialPluginsLoaded: boolean
}

const hostPluginLoaderSlot = new HostSlot<HostPluginLoaderState>(() => ({
  allPluginsCache: new Map(),
  allPluginsCacheOnlyCache: new Map(),
  pluginAgentSettingSource: undefined,
  initialPluginLoadPromise: undefined,
  initialPluginsLoaded: false,
}))

function hostPluginLoaderState(): HostPluginLoaderState {
  return hostPluginLoaderSlot.of(getBootstrapSessionHost())
}

function createLoadAllPlugins(): CachedPluginLoaderFn {
  const fn = (): Promise<PluginLoadResult> => {
    const state = hostPluginLoaderState()
    if (state.allPluginsCache.has(undefined)) {
      return state.allPluginsCache.get(undefined)!
    }
    const pending = (async (): Promise<PluginLoadResult> => {
      const result = await assemblePluginLoadResult(() =>
        loadPluginsFromMarketplaces({ cacheOnly: false }),
      )
      // A fresh full-load result is strictly valid for cache-only callers
      // (both variants share assemblePluginLoadResult). Warm the separate
      // memoize so refreshActivePlugins()'s downstream getPluginCommands() /
      // getAgentDefinitionsWithOverrides() — which now call
      // loadAllPluginsCacheOnly — see just-cloned plugins instead of reading
      // an installed_plugins.json that nothing writes mid-session.
      state.allPluginsCacheOnlyCache.set(undefined, Promise.resolve(result))
      return result
    })()
    state.allPluginsCache.set(undefined, pending)
    // Never memoize transient rejections indefinitely — evict on rejection so
    // subsequent callers can recover.
    void pending.catch(() => {
      if (state.allPluginsCache.get(undefined) === pending) {
        state.allPluginsCache.delete(undefined)
      }
    })
    return pending
  }
  Object.defineProperty(fn, 'cache', {
    get(): Map<unknown, Promise<PluginLoadResult>> {
      return hostPluginLoaderState().allPluginsCache
    },
    configurable: true,
    enumerable: true,
  })
  return fn as unknown as CachedPluginLoaderFn
}

export const loadAllPlugins: CachedPluginLoaderFn = createLoadAllPlugins()

/**
 * Cache-only variant of loadAllPlugins.
 *
 * Same merge/dependency/settings logic, but the marketplace loader never
 * hits the network (no cachePlugin, no copyPluginToVersionedCache). Reads
 * from installed_plugins.json's installPath. Plugins not on disk emit
 * 'plugin-cache-miss' and are skipped.
 *
 * Use this in startup consumers (getCommands, loadPluginAgents, MCP/LSP
 * config) so interactive startup never blocks on git clones for ref-tracked
 * plugins. Use loadAllPlugins() in explicit refresh paths (/plugins,
 * refresh.ts, headlessPluginInstall) where fresh source is the intent.
 *
 * CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1 delegates to the full loader — that
 * mode explicitly opts into blocking install before first query, and
 * main.tsx's getClaudeCodeMcpConfigs()/getInitialSettings().agent run
 * BEFORE runHeadless() can warm this cache. First-run CCR/headless has
 * no installed_plugins.json, so cache-only would miss plugin MCP servers
 * and plugin settings (the agent key). The interactive startup win is
 * preserved since interactive mode doesn't set SYNC_PLUGIN_INSTALL.
 *
 * Separate memoize cache from loadAllPlugins — a cache-only result must
 * never satisfy a caller that wants fresh source. The reverse IS valid:
 * loadAllPlugins warms this cache on completion so refresh paths that run
 * the full loader don't get plugin-cache-miss from their downstream
 * cache-only consumers.
 */
function createLoadAllPluginsCacheOnly(): CachedPluginLoaderFn {
  const fn = (): Promise<PluginLoadResult> => {
    const state = hostPluginLoaderState()
    if (state.allPluginsCacheOnlyCache.has(undefined)) {
      return state.allPluginsCacheOnlyCache.get(undefined)!
    }
    const pending = (async (): Promise<PluginLoadResult> => {
      if (isSyncPluginInstallEnabled()) {
        return loadAllPlugins()
      }
      return assemblePluginLoadResult(() =>
        loadPluginsFromMarketplaces({ cacheOnly: true }),
      )
    })()
    state.allPluginsCacheOnlyCache.set(undefined, pending)
    // Never memoize transient rejections indefinitely — evict on rejection so
    // subsequent callers can recover.
    void pending.catch(() => {
      if (state.allPluginsCacheOnlyCache.get(undefined) === pending) {
        state.allPluginsCacheOnlyCache.delete(undefined)
      }
    })
    return pending
  }
  Object.defineProperty(fn, 'cache', {
    get(): Map<unknown, Promise<PluginLoadResult>> {
      return hostPluginLoaderState().allPluginsCacheOnlyCache
    },
    configurable: true,
    enumerable: true,
  })
  return fn as unknown as CachedPluginLoaderFn
}

export const loadAllPluginsCacheOnly: CachedPluginLoaderFn =
  createLoadAllPluginsCacheOnly()

/**
 * Shared body of loadAllPlugins and loadAllPluginsCacheOnly.
 *
 * The only difference between the two is which marketplace loader runs —
 * session plugins, builtins, merge, verifyAndDemote, and cachePluginSettings
 * are identical (invariants 1-3).
 */
async function assemblePluginLoadResult(
  marketplaceLoader: () => Promise<{
    plugins: LoadedPlugin[]
    errors: PluginError[]
    warnings?: PluginWarning[]
  }>,
): Promise<PluginLoadResult> {
  // Official 2.1.352/2.1.353: Apply managed `pluginRedirects` before loading
  // marketplace plugins so redirected plugins preserve enabled state and
  // non-secret options on the target vetted plugin ID.
  try {
    applyManagedPluginRedirects()
  } catch (error) {
    logForDebugging(
      `Failed to apply managed plugin redirects: ${error instanceof Error ? error.message : String(error)}`,
      { level: 'warn' },
    )
  }
  // Load marketplace plugins and session-only plugins in parallel.
  // getInlinePlugins() is a synchronous state read with no dependency on
  // marketplace loading, so these two sources can be fetched concurrently.
  const inlinePlugins = getInlinePlugins()
  const inlinePluginsNoMcp = getInlinePluginsNoMcp()
  const inlinePluginUrls = getInlinePluginUrls()
  // leftover 239 N1h then T0r — always kick zXl; env only gates AZn under Fhr.
  // Then hydrate qMr from ~/.claude/plugins/synced/manifest.json
  await ensureSyncedPluginDirsHydrated()
  const syncedPluginDirs = getSyncedPluginDirs()
  // densable: Cfe() + Hfe(skipMcpDiscovery) + gft() url-kind + Zpf(lQt(), iN)
  const [
    marketplaceResult,
    sessionMcpResult,
    sessionNoMcpResult,
    sessionUrlResult,
    syncedResult,
    skillsDirResult,
  ] = await Promise.all([
    marketplaceLoader(),
    inlinePlugins.length > 0
      ? loadSessionOnlyPlugins(inlinePlugins)
      : Promise.resolve({ plugins: [], errors: [], warnings: [] }),
    inlinePluginsNoMcp.length > 0
      ? loadSessionOnlyPlugins(inlinePluginsNoMcp, {
          skipMcpDiscovery: true,
        })
      : Promise.resolve({ plugins: [], errors: [], warnings: [] }),
    inlinePluginUrls.length > 0
      ? loadSessionOnlyPluginUrls(inlinePluginUrls)
      : Promise.resolve({ plugins: [], errors: [], warnings: [] }),
    syncedPluginDirs.length > 0
      ? loadSyncedPlugins(syncedPluginDirs)
      : Promise.resolve({ plugins: [], errors: [], warnings: [] }),
    loadSkillsAsPlugins(),
  ])
  const sessionResult = {
    plugins: [
      ...sessionMcpResult.plugins,
      ...sessionNoMcpResult.plugins,
      ...sessionUrlResult.plugins,
    ],
    errors: [
      ...sessionMcpResult.errors,
      ...sessionNoMcpResult.errors,
      ...sessionUrlResult.errors,
    ],
    warnings: [
      ...sessionMcpResult.warnings,
      ...sessionNoMcpResult.warnings,
      ...sessionUrlResult.warnings,
    ],
  }
  // 3. Load built-in plugins that ship with the CLI
  const builtinResult = getBuiltinPlugins()

  // Session plugins (--plugin-dir) override installed ones by name,
  // UNLESS the installed plugin is locked by managed settings
  // (policySettings). See mergePluginSources() for details.
  const { plugins: allPlugins, errors: mergeErrors } = mergePluginSources({
    session: sessionResult.plugins,
    marketplace: marketplaceResult.plugins,
    skillsDir: skillsDirResult.plugins,
    synced: syncedResult.plugins,
    builtin: [...builtinResult.enabled, ...builtinResult.disabled],
    managedNames: getManagedPluginNames(),
  })
  const allErrors = [
    ...marketplaceResult.errors,
    ...sessionResult.errors,
    ...skillsDirResult.errors,
    ...syncedResult.errors,
    ...mergeErrors,
    ...getSyncedPluginSyncErrors(),
  ]
  const allWarnings = [
    ...(marketplaceResult.warnings ?? []),
    ...sessionResult.warnings,
    ...skillsDirResult.warnings,
    ...syncedResult.warnings,
  ]

  // Official 2.1.323 #1965: gate enabled plugins by engines["claude-code"]
  // BEFORE dependency verification so dependents of an incompatible plugin are
  // also cleanly demoted.
  filterPluginsByEngineRange(allPlugins, allErrors, allWarnings)

  // Verify dependencies. Runs AFTER the parallel load — deps are presence
  // checks, not load-order, so no topological sort needed. Demotion is
  // session-local: does NOT write settings (user fixes intent via /doctor).
  const { demoted, errors: depErrors } = verifyAndDemote(allPlugins)
  for (const p of allPlugins) {
    if (demoted.has(p.source)) p.enabled = false
  }
  allErrors.push(...depErrors)

  const enabledPlugins = allPlugins.filter(p => p.enabled)

  // Official 2.1.323 #2211: warn when an enabled plugin provides a deprecated
  // `agent` setting (still applies, warns at startup, list, and validate).
  for (const p of enabledPlugins) {
    if (p.settings?.agent !== undefined) {
      allWarnings.push({
        type: 'plugin-agent-setting-deprecated',
        source: p.source,
        plugin: p.name,
      })
    }
  }

  // Official 2.1.323 #2049: suppress version-list-not-enabled warnings if a
  // same-name @inline or @synced plugin is enabled.
  const enabledNonMarketplaceNames = new Set(
    enabledPlugins
      .filter(
        p =>
          p.source.endsWith('@inline') ||
          p.source.endsWith(`@${SYNCED_MARKETPLACE_NAME}`),
      )
      .map(p => p.name.toLowerCase()),
  )
  const filteredWarnings = allWarnings.filter(
    w =>
      w.type !== 'version-list-not-enabled' ||
      !w.plugin ||
      !enabledNonMarketplaceNames.has(w.plugin.toLowerCase()),
  )

  logForDebugging(
    `Found ${allPlugins.length} plugins (${enabledPlugins.length} enabled, ${allPlugins.length - enabledPlugins.length} disabled)`,
  )

  // 3. Cache plugin settings for synchronous access by the settings cascade
  cachePluginSettings(enabledPlugins)

  // #1858 (2.1.321): Lay `.claude-plugin/types/` for non-builtin `--plugin-dir` plugins
  const pluginDirsForTypes = [...inlinePlugins, ...inlinePluginsNoMcp]
  if (pluginDirsForTypes.length > 0) {
    void import('../pluginDevMods.js')
      .then(({ layPluginDirTypesForLoadedPlugins }) =>
        layPluginDirTypesForLoadedPlugins(allPlugins, pluginDirsForTypes),
      )
      .catch(e => logError(e))
  }

  // densable Nq_ — write `.in_use` pid markers for cache-resident enabled
  // plugins + daily dead-marker sweep (2.1.229 #16). Fire-and-forget so load
  // latency is not blocked on ps/lstart; exit handler still cleans own markers.
  void import('../pluginInUseMarkers.js')
    .then(({ markEnabledPluginVersionsInUse }) =>
      markEnabledPluginVersionsInUse(enabledPlugins),
    )
    .catch(e => logError(e))

  return {
    enabled: enabledPlugins,
    disabled: allPlugins.filter(p => !p.enabled),
    errors: allErrors,
    warnings: filteredWarnings,
  }
}

/**
 * Clears the memoized plugin cache.
 *
 * Call this when plugins are installed, removed, or settings change
 * to force a fresh scan on the next loadAllPlugins call.
 *
 * Use cases:
 * - After installing/uninstalling plugins
 * - After modifying .claude-plugin/ directory (for export)
 * - After changing enabledPlugins settings
 * - When debugging plugin loading issues
 */
export function clearPluginCache(reason?: string): void {
  if (reason) {
    logForDebugging(
      `clearPluginCache: invalidating loadAllPlugins cache (${reason})`,
    )
  }
  loadAllPlugins.cache?.clear?.()
  loadAllPluginsCacheOnly.cache?.clear?.()
  // If a plugin previously contributed settings, the session settings cache
  // holds a merged result that includes them. cachePluginSettings() on reload
  // won't bust the cache when the new base is empty (the startup perf win),
  // so bust it here to drop stale plugin overrides. When the base is already
  // undefined (startup, or no prior plugin settings) this is a no-op.
  if (getPluginSettingsBase() !== undefined) {
    resetSettingsCache()
  }
  clearPluginSettingsBase()
  hostPluginLoaderState().pluginAgentSettingSource = undefined
  // TODO: Clear installed plugins cache when installedPluginsManager is implemented
}

/**
 * Merge settings from all enabled plugins into a single record.
 * Later plugins override earlier ones for the same key.
 * Only allowlisted keys are included (filtering happens at load time).
 */
function mergePluginSettings(
  plugins: LoadedPlugin[],
): Record<string, unknown> | undefined {
  let merged: Record<string, unknown> | undefined

  for (const plugin of plugins) {
    if (!plugin.settings) {
      continue
    }

    if (!merged) {
      merged = {}
    }

    for (const [key, value] of Object.entries(plugin.settings)) {
      if (key in merged) {
        logForDebugging(
          `Plugin "${plugin.name}" overrides setting "${key}" (previously set by another plugin)`,
        )
      }
      merged[key] = value
    }
  }

  return merged
}

/** Official 2.1.323 #2211: returns startup deprecation notice if an enabled plugin set `settings.agent`. */
export function getPluginAgentStartupNotice(): string | undefined {
  const source = hostPluginLoaderState().pluginAgentSettingSource
  return source ? formatPluginAgentStartupNotice(source) : undefined
}

/**
 * Store merged plugin settings in the synchronous cache.
 * Called after loadAllPlugins resolves.
 */
export function cachePluginSettings(plugins: LoadedPlugin[]): void {
  const settings = mergePluginSettings(plugins)
  hostPluginLoaderState().pluginAgentSettingSource = plugins.findLast(
    p => p.settings?.agent !== undefined,
  )?.name
  setPluginSettingsBase(settings)
  // Only bust the session settings cache if there are actually plugin settings
  // to merge. In the common case (no plugins, or plugins without settings) the
  // base layer is empty and loadSettingsFromDisk would produce the same result
  // anyway — resetting here would waste ~17ms on startup re-reading and
  // re-validating every settings file on the next getSettingsWithErrors() call.
  if (settings && Object.keys(settings).length > 0) {
    resetSettingsCache()
    logForDebugging(
      `Cached plugin settings with keys: ${Object.keys(settings).join(', ')}`,
    )
  }
}

/**
 * Official 2.1.327 (#524) — initial plugin load readiness gate (`_O`).
 * Restarted background subagents and autonomous turns await this barrier so
 * they do not run before initial plugins finish loading.
 *
 * Register the in-flight initial plugin load promise. Subsequent callers of
 * `waitForInitialPluginsLoaded` will wait until it settles (or until aborted).
 */
export function beginInitialPluginLoad(loadPromise: Promise<unknown>): void {
  const state = hostPluginLoaderState()
  state.initialPluginsLoaded = false
  const tracked = Promise.resolve(loadPromise).then(
    () => {
      if (state.initialPluginLoadPromise === tracked) {
        state.initialPluginsLoaded = true
        state.initialPluginLoadPromise = undefined
      }
    },
    () => {
      if (state.initialPluginLoadPromise === tracked) {
        state.initialPluginsLoaded = true
        state.initialPluginLoadPromise = undefined
      }
    },
  )
  state.initialPluginLoadPromise = tracked
}

/**
 * Mark initial plugin loading as complete (e.g. after `loadAllPlugins` or
 * `refreshActivePlugins` resolves).
 */
export function markInitialPluginsLoaded(): void {
  const state = hostPluginLoaderState()
  state.initialPluginsLoaded = true
  state.initialPluginLoadPromise = undefined
}

/**
 * Await any in-flight initial plugin load, aborting early if `signal` aborts.
 * Resolves immediately when no initial plugin load is pending.
 */
export function waitForInitialPluginsLoaded(
  signal?: AbortSignal,
): Promise<void> | undefined {
  const state = hostPluginLoaderState()
  if (
    state.initialPluginsLoaded ||
    state.initialPluginLoadPromise === undefined
  ) {
    return undefined
  }
  const pending = state.initialPluginLoadPromise
  if (!signal) return pending
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new DOMException('Aborted', 'AbortError'),
    )
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    pending.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

export function isInitialPluginLoadPending(): boolean {
  const state = hostPluginLoaderState()
  return (
    !state.initialPluginsLoaded && state.initialPluginLoadPromise !== undefined
  )
}

export function resetInitialPluginLoadForTests(): void {
  const state = hostPluginLoaderState()
  state.initialPluginLoadPromise = undefined
  state.initialPluginsLoaded = false
}

/**
 * Plugin Loader Module
 *
 * Public facade for plugin caching, manifest loading, marketplace/session/skills
 * plugin discovery, and per-host memoized session loading.
 */

export {
  copyPluginCacheOptionsFromPin,
  copyPluginToVersionedCache,
  getPluginCachePath,
  getVersionedCachePath,
  getVersionedZipCachePath,
} from './loader/cachePaths.js'
export {
  IGNORABLE_MANIFEST_DISPLAY_FIELDS,
  MANIFEST_FIELD_IGNORED_HINT,
  formatManifestFieldIgnoredMessage,
  loadPluginManifest,
  loadPluginManifestWithDiagnostics,
  parsePluginManifestLenient,
} from './loader/manifest.js'
export { getPolicyEnabledPluginIds } from './loader/marketplacePlugins.js'
export { loadPluginMonitors } from './loader/pluginBuilder.js'
export {
  beginInitialPluginLoad,
  cachePluginSettings,
  clearPluginCache,
  getPluginAgentStartupNotice,
  isInitialPluginLoadPending,
  loadAllPlugins,
  loadAllPluginsCacheOnly,
  markInitialPluginsLoaded,
  resetInitialPluginLoadForTests,
  waitForInitialPluginsLoaded,
} from './loader/sessionLoad.js'
export {
  classifyPluginDirCollection,
  loadSyncedPlugins,
  mergePluginSources,
} from './loader/sessionPlugins.js'
export {
  SKILLS_DIR_MARKETPLACE_NAME,
  loadSkillsAsPlugins,
} from './loader/skillsPlugins.js'
export {
  cachePlugin,
  generateTemporaryCacheNameForPlugin,
} from './loader/sourceInstaller.js'

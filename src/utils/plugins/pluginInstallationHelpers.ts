/**
 * Shared helper functions for plugin installation
 *
 * This module contains common utilities used across the plugin installation
 * system to reduce code duplication and improve maintainability.
 */

import * as semver from 'semver'
import { execFileNoThrow } from '../execFileNoThrow.js'
import { logForDebugging } from '../debug.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
  logEvent,
} from '../../services/analytics/index.js'
import { getCwd } from '../cwd.js'
import { toError } from '../errors.js'
import { logError } from '../log.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../settings/settings.js'
import { buildPluginTelemetryFields } from '../telemetry/pluginTelemetry.js'
import { clearAllCaches } from './cacheUtils.js'
import {
  formatDependencyCountSuffix,
  getEnabledPluginIdsForScope,
  type ResolutionResult,
  resolveDependencyClosure,
  resolveOptionalDependencies,
} from './dependencyResolver.js'
import {
  compareConsentedEntryHelper,
  formatEntryHelperPolicyRefusalMessage,
  formatHeadersHelperPaneMismatch,
  lookupTrustedSettingsEntryAuth,
  overlayTrustedSettingsEntryAuth,
  getShownArchiveHeadersHelperFromOverlay,
  type HeadersHelperPaneShown,
} from './marketplaceHeadersHelper.js'
import {
  EntryHelperPolicyError,
  PluginCommandRefusedError,
  classifyPluginCommandRefusal,
  entryHelperPaneMismatchFailureCode,
  entryHelperPolicyFailureCode,
} from './pluginCommandRefusal.js'
import { denyCommandProducerDir } from './commandProducerDirs.js'
import {
  addInstalledPlugin,
  getGitCommitSha,
  loadInstalledPluginsV2,
  snapshotThirdPartyMarketplaceListing,
} from './installedPluginsManager.js'
import { getManagedPluginNames } from './managedPlugins.js'
import {
  getMarketplaceCacheOnly,
  getPluginById,
  loadKnownMarketplacesConfigSafe,
} from './marketplaceManager.js'
import { validatePathWithinBase } from './pathGuard.js'
import {
  isPluginCacheStorageV5,
  movePluginCacheDest,
} from './pluginCacheStaging.js'
import {
  commandPluginConsentKey,
  isCommandPluginSource,
  mergePreviousProducerPaths,
  formatCommandSourceStderrNote,
  formatCommandSourceWarningHint,
  type CommandSourceConsent,
} from './pluginCommandSource.js'
import {
  PluginEngineRangeError,
  checkClaudeCodeEngineRange,
  extractClaudeCodeEngineRange,
  formatOlderCompatibleInstallNote,
  selectOlderCompatibleVersionCandidates,
  verifyOlderCandidateManifestVersion,
} from './pluginEngineRange.js'
import {
  isOfficialMarketplaceName,
  parsePluginIdentifier,
  scopeToSettingSource,
} from './pluginIdentifier.js'
import {
  cachePlugin,
  copyPluginCacheOptionsFromPin,
  getVersionedCachePath,
  getVersionedZipCachePath,
} from './pluginLoader.js'
import {
  headersHelperPolicyRefusal,
  isPluginBlockedByPolicy,
} from './pluginPolicy.js'
import { calculatePluginVersion } from './pluginVersioning.js'
import {
  isLocalPluginSource,
  isValidGitHubRepoSlug,
  type MarketplaceSource,
  type PluginMarketplaceEntry,
  type PluginScope,
  type PluginSource,
} from './schemas.js'
import { maybeProvisionPluginBinaryAssets } from './pluginBinaryAssets.js'
import {
  convertDirectoryToZipInPlace,
  isPluginZipCacheEnabled,
} from './zipCache.js'

/**
 * Plugin installation metadata for installed_plugins.json
 */
export type PluginInstallationInfo = {
  pluginId: string
  installPath: string
  version?: string
}

/**
 * Get current ISO timestamp
 */
export function getCurrentTimestamp(): string {
  return new Date().toISOString()
}

export { validatePathWithinBase } from './pathGuard.js'

/**
 * densable archive auth for install/update: when pluginId is `name@marketplace`
 * and known_marketplaces records a url-source, forward that source's **static**
 * headers (and origin URL) into cachePlugin. Marketplace `headersHelper` is
 * minted later by SEA `P5r`/`_5n` (pluginLoader archive case) from `ret()`,
 * never from this state copy — and never before ayi `qhi`.
 */
export async function resolveMarketplaceArchiveAuth(pluginId: string): Promise<{
  marketplaceHeaders?: Record<string, string>
  marketplaceUrl?: string
}> {
  // SEA Fme/hyt: marketplace name only when exactly one '@' and non-empty right.
  // Multi-'@' ids must not resolve static marketplace auth via join('@').
  const pluginIdParts = pluginId.split('@')
  const marketplaceName =
    pluginIdParts.length === 2 && pluginIdParts[1]
      ? pluginIdParts[1]
      : undefined
  if (marketplaceName === undefined) {
    return {}
  }
  try {
    const known = await loadKnownMarketplacesConfigSafe()
    const src = known[marketplaceName]?.source
    if (
      src &&
      typeof src === 'object' &&
      src.source === 'url' &&
      typeof src.url === 'string'
    ) {
      return {
        marketplaceUrl: src.url,
        ...(src.headers && Object.keys(src.headers).length > 0
          ? { marketplaceHeaders: src.headers }
          : {}),
      }
    }
  } catch {
    // config miss — proceed without marketplace auth
  }
  return {}
}

/**
 * Cache a plugin (local or external) and add it to installed_plugins.json
 *
 * This function combines the common pattern of:
 * 1. Caching a plugin to ~/.claude/plugins/cache/
 * 2. Adding it to the installed plugins registry
 *
 * Both local plugins (with string source like "./path") and external plugins
 * (with object source like {source: "github", ...}) are cached to the same
 * location to ensure consistent behavior.
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 * @param entry - Plugin marketplace entry
 * @param scope - Installation scope (user, project, local, or managed). Defaults to 'user'.
 *                'managed' scope is used for plugins installed automatically from managed settings.
 * @param projectPath - Project path (required for project/local scopes)
 * @param localSourcePath - For local plugins, the resolved absolute path to the source directory
 * @returns The installation path
 */
/**
 * Official 2.1.328 `B2o` candidate shape (`chunk@294254613.js @5366860`).
 */
export type OlderPluginVersionCandidate = {
  version: string
  entry: PluginMarketplaceEntry
  tag?: { ref: string; version: string }
}

/**
 * Injectable version-lister hook for deterministic tests and custom registries.
 */
export type OlderPluginVersionLister = (args: {
  entry: PluginMarketplaceEntry
  marketplaceSource?: MarketplaceSource
}) => Promise<readonly string[]>

const OLDER_VERSION_LIST_TIMEOUT_MS = 10_000

function getGitUrlForPluginSource(
  source: PluginSource,
  marketplaceSource?: MarketplaceSource,
): string | null {
  if (typeof source === 'string') {
    if (!marketplaceSource) return null
    if (marketplaceSource.source === 'github') {
      if (!isValidGitHubRepoSlug(marketplaceSource.repo)) return null
      return `https://github.com/${marketplaceSource.repo}.git`
    }
    if (marketplaceSource.source === 'git') {
      return marketplaceSource.url
    }
    return null
  }
  switch (source.source) {
    case 'github':
      if (!isValidGitHubRepoSlug(source.repo)) return null
      return `https://github.com/${source.repo}.git`
    case 'url':
    case 'git-subdir':
      return source.url
    default:
      return null
  }
}

/**
 * Official 2.1.328 `rVr` (`chunk@294254613.js @5365033`):
 * True when an `engines["claude-code"]` mismatch may fall back to an older
 * published version (unpinned npm or git/github source, not `@inline`).
 */
export function isOlderVersionFallbackEligible(
  pluginId: string,
  entry: Pick<PluginMarketplaceEntry, 'source'>,
  marketplaceSource?: MarketplaceSource,
): boolean {
  if (pluginId.endsWith('@inline')) return false
  const { source } = entry
  if (typeof source === 'string') {
    if (!marketplaceSource) return false
    if (
      marketplaceSource.source !== 'github' &&
      marketplaceSource.source !== 'git'
    ) {
      return false
    }
    return marketplaceSource.ref === undefined
  }
  switch (source.source) {
    case 'npm':
      return (
        typeof source.package === 'string' &&
        source.package.length > 0 &&
        (source.version === undefined ||
          semver.validRange(source.version) !== null)
      )
    case 'github':
    case 'url':
    case 'git-subdir':
      return source.ref === undefined && source.sha === undefined
    default:
      return false
  }
}

function parseGitTagVersions(
  stdout: string,
  pluginName: string,
): Array<{ version: string; ref: string }> {
  const prefixed = `${pluginName}--v`
  const results: Array<{ version: string; ref: string }> = []
  for (const line of stdout.split('\n')) {
    const tab = line.indexOf('\t')
    if (tab === -1) continue
    const ref = line.slice(tab + 1).trim()
    if (!ref.startsWith('refs/tags/')) continue
    const tag = ref.slice('refs/tags/'.length)
    let rawVersion: string | undefined
    if (tag.startsWith(prefixed)) {
      rawVersion = tag.slice(prefixed.length)
    } else if (tag.startsWith('v')) {
      rawVersion = tag.slice(1)
    }
    if (rawVersion && semver.valid(rawVersion) === rawVersion) {
      results.push({ version: rawVersion, ref: tag })
    }
  }
  return results
}

/**
 * Official 2.1.328 `B2o` (`chunk@294254613.js @5366860`):
 * Discover up to 5 older compatible version candidates (newest-first) using
 * `selectOlderCompatibleVersionCandidates`.
 */
export async function listOlderCompatibleVersionCandidates(args: {
  entry: PluginMarketplaceEntry
  marketplaceSource?: MarketplaceSource
  below?: string
  above?: string
  within?: string
  listAvailableVersions?: OlderPluginVersionLister
}): Promise<OlderPluginVersionCandidate[]> {
  const { entry, marketplaceSource, below, above, within } = args
  const { source, name } = entry
  const npmSource =
    typeof source === 'object' && source.source === 'npm' ? source : undefined
  const tagByVersion = new Map<string, string>()
  let rawVersions: string[] = []

  try {
    if (args.listAvailableVersions) {
      rawVersions = [
        ...(await args.listAvailableVersions({ entry, marketplaceSource })),
      ]
    } else if (npmSource) {
      const npmArgs = ['view', npmSource.package, 'versions', '--json']
      if (npmSource.registry) {
        npmArgs.push('--registry', npmSource.registry)
      }
      const res = await execFileNoThrow('npm', npmArgs, {
        timeout: OLDER_VERSION_LIST_TIMEOUT_MS,
      })
      if (res.code === 0 && res.stdout.trim()) {
        const parsed = JSON.parse(res.stdout) as unknown
        if (Array.isArray(parsed)) {
          rawVersions = parsed.filter((v): v is string => typeof v === 'string')
        } else if (typeof parsed === 'string') {
          rawVersions = [parsed]
        }
      }
    } else {
      const gitUrl = getGitUrlForPluginSource(source, marketplaceSource)
      if (gitUrl) {
        const res = await execFileNoThrow(
          'git',
          ['ls-remote', '--tags', '--refs', '--', gitUrl],
          {
            timeout: OLDER_VERSION_LIST_TIMEOUT_MS,
            env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
          },
        )
        if (res.code === 0 && res.stdout) {
          for (const item of parseGitTagVersions(res.stdout, name)) {
            rawVersions.push(item.version)
            if (!tagByVersion.has(item.version)) {
              tagByVersion.set(item.version, item.ref)
            }
          }
        }
      }
    }
  } catch (err) {
    logForDebugging(
      `Could not list older versions of ${name}: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
    return []
  }

  const selected = selectOlderCompatibleVersionCandidates(rawVersions, {
    below,
    above,
    within,
    sourceRange: npmSource?.version,
  })

  return selected.map(version => {
    const tagRef = tagByVersion.get(version)
    let candidateSource: PluginSource = source
    if (npmSource) {
      candidateSource = { ...npmSource, version }
    } else if (
      typeof source === 'object' &&
      (source.source === 'github' ||
        source.source === 'url' ||
        source.source === 'git-subdir')
    ) {
      candidateSource = {
        ...source,
        ref: tagRef ?? `${name}--v${version}`,
      }
    }
    return {
      version,
      entry: {
        ...entry,
        version,
        source: candidateSource,
      },
      ...(tagRef ? { tag: { ref: tagRef, version } } : {}),
    }
  })
}

export async function cacheAndRegisterPlugin(
  pluginId: string,
  entry: PluginMarketplaceEntry,
  scope: PluginScope = 'user',
  projectPath?: string,
  localSourcePath?: string,
  options?: {
    /** densable 2.1.229 #4 — command-source consent for Oxd/d6_ */
    commandSourceConsent?: CommandSourceConsent
    /**
     * densable 2.1.238 ayi `explicitInstall` — catalog entry headersHelper
     * only when the caller is an explicit install/update of this plugin.
     * Defaults false (browse / startup / deps leave it unset).
     */
    runEntryHelper?: boolean
    /**
     * SEA ayi `d.consented` — qhi snapshot from CLI shownEntryHelper or
     * pane dwo.pinned(). Compared only when runEntryHelper && archive helper.
     */
    consentedEntryHelper?: HeadersHelperPaneShown | null
    /** Official 2.1.323 #2044 & #2189: callback receiving exit-0 stderr from command source. */
    onCommandStderr?: (stderr: string) => void
    /** Official 2.1.328 `j2o`: older compatible candidate metadata for manifest version verification. */
    olderCandidate?: OlderPluginVersionCandidate
  },
): Promise<string> {
  // For local plugins, we need the resolved absolute path
  // Cast to PluginSource since cachePlugin handles any string path at runtime
  const source: PluginSource =
    typeof entry.source === 'string' && localSourcePath
      ? (localSourcePath as PluginSource)
      : entry.source

  // SEA Fme: marketplace only when exactly one '@' and non-empty right side.
  // Plugin name stays the left segment (or whole id when no '@').
  const pluginIdParts = pluginId.split('@')
  const marketplaceName =
    pluginIdParts.length === 2 && pluginIdParts[1]
      ? pluginIdParts[1]
      : undefined
  const pluginName =
    pluginIdParts.length >= 2 && pluginIdParts[0] ? pluginIdParts[0] : pluginId

  // densable P5r/ayi — policy allowlist matches source object, not name only.
  const known = await loadKnownMarketplacesConfigSafe()
  const marketplaceSource: MarketplaceSource | undefined =
    marketplaceName !== undefined ? known[marketplaceName]?.source : undefined

  // SEA ayi: Ryt → DNt → g5n → fgt → qhi, then P5r/_5n (pluginLoader).
  const runEntryHelper = options?.runEntryHelper === true
  const trustedSettingsEntryAuth = lookupTrustedSettingsEntryAuth(
    marketplaceName,
    pluginName,
  )
  if (
    runEntryHelper &&
    typeof source === 'object' &&
    source !== null &&
    'source' in source &&
    source.source === 'archive'
  ) {
    const overlay = overlayTrustedSettingsEntryAuth({
      entry,
      archiveUrl: source.url,
      marketplaceSource,
      trustedSettingsEntryAuth,
    })
    const helper = getShownArchiveHeadersHelperFromOverlay(overlay, source.url)
    if (helper) {
      const refusal = headersHelperPolicyRefusal(
        marketplaceSource,
        marketplaceName,
      )
      if (refusal !== null) {
        throw new EntryHelperPolicyError(
          formatEntryHelperPolicyRefusalMessage(pluginName, refusal),
          entryHelperPolicyFailureCode(refusal),
        )
      }
    }
    const qhi = compareConsentedEntryHelper({
      consented: options?.consentedEntryHelper,
      helper,
      pluginName,
      kind: 'install',
    })
    if (!qhi.ok) {
      // densable ayi: throw new cwe(E0i(O, name, "install"), v0i[O])
      throw new EntryHelperPolicyError(
        formatHeadersHelperPaneMismatch(qhi),
        entryHelperPaneMismatchFailureCode(qhi.code),
      )
    }
  }

  const { marketplaceHeaders, marketplaceUrl } =
    await resolveMarketplaceArchiveAuth(pluginId)

  // Official 2.1.323 #1965: check catalog entry engines["claude-code"] before caching.
  const entryEngineCheck = checkClaudeCodeEngineRange(
    extractClaudeCodeEngineRange((entry as { engines?: unknown }).engines),
  )
  if (entryEngineCheck.kind === 'outside') {
    throw new PluginEngineRangeError(pluginName, entryEngineCheck.miss)
  }

  const cacheResult = await cachePlugin(source, {
    manifest: entry as PluginMarketplaceEntry,
    marketplaceHeaders,
    marketplaceUrl,
    commandSourceConsent: options?.commandSourceConsent,
    runEntryHelper,
    pluginName,
    marketplaceName,
    marketplaceSource,
    operatorAuthored: trustedSettingsEntryAuth?.origin === 'settings',
    trustedSettingsEntryAuth,
  })

  // Official 2.1.323 #1965: also check manifest engines["claude-code"] after caching.
  const manifestEngineCheck = checkClaudeCodeEngineRange(
    extractClaudeCodeEngineRange(cacheResult.manifest.engines),
  )
  if (manifestEngineCheck.kind === 'outside') {
    throw new PluginEngineRangeError(
      cacheResult.manifest.name || pluginName,
      manifestEngineCheck.miss,
    )
  }

  // Official 2.1.328 `j2o` (chunk@294254613.js @5367460): verify an older
  // candidate's plugin.json version matches the selected candidate version.
  if (options?.olderCandidate !== undefined) {
    const versionMismatch = verifyOlderCandidateManifestVersion(
      options.olderCandidate,
      cacheResult.manifest,
    )
    if (versionMismatch !== undefined) {
      throw new Error(
        `Plugin "${pluginName}" candidate ${options.olderCandidate.version} rejected: ${versionMismatch}`,
      )
    }
  }

  // Official 2.1.323 #2044 & #2189: propagate exit-0 stderr printed by command source.
  if (cacheResult.commandStderr) {
    options?.onCommandStderr?.(cacheResult.commandStderr)
  }

  // For local plugins, use the original source path for Git SHA calculation
  // because the cached temp directory doesn't have .git (it's copied from a
  // subdirectory of the marketplace git repo). For external plugins, use the
  // cached path. For git-subdir sources, cachePlugin already captured the SHA
  // before discarding the ephemeral clone (the extracted subdir has no .git).
  const pathForGitSha = localSourcePath || cacheResult.path
  const gitCommitSha =
    cacheResult.gitCommitSha ?? (await getGitCommitSha(pathForGitSha))

  const now = getCurrentTimestamp()
  const version = await calculatePluginVersion(
    pluginId,
    entry.source,
    cacheResult.manifest,
    pathForGitSha,
    entry.version,
    cacheResult.gitCommitSha,
  )

  // Move the cached plugin to the versioned path: cache/marketplace/plugin/version/
  const versionedPath = getVersionedCachePath(pluginId, version)
  let finalPath = cacheResult.path

  // densable Fjo: always Yjo when path!==versioned. No version==="unknown"
  // skip-rm. Yjo aside-renames dest (BOe/Kjo) then src→dest.
  if (cacheResult.path !== versionedPath) {
    // densable Fjo `x=QT(u)` — QT ≡ isPluginCacheStorageV5
    const storageV5 = copyPluginCacheOptionsFromPin().storageV5
    await movePluginCacheDest(cacheResult.path, versionedPath, {
      pluginId,
      version,
      strictCache: isPluginCacheStorageV5(storageV5),
    })
    finalPath = versionedPath
  }

  // Official nEo/B$y — provision plugin binary assets into bin/ when gated on.
  // Full U$y download stream is denser; gate + hook densable here (pre-zip).
  await maybeProvisionPluginBinaryAssets(finalPath, pluginId)

  // Zip cache mode: convert directory to ZIP and remove the directory
  if (isPluginZipCacheEnabled()) {
    const zipPath = getVersionedZipCachePath(pluginId, version)
    await convertDirectoryToZipInPlace(finalPath, zipPath)
    finalPath = zipPath
  }

  // densable $Tn: for command sources persist HK + producerPath and zvt deny
  const commandSource = isCommandPluginSource(entry.source)
    ? entry.source
    : undefined
  const existingEntry = commandSource
    ? loadInstalledPluginsV2().plugins[pluginId]?.find(
        e => e.scope === scope && e.projectPath === projectPath,
      )
    : undefined
  const producerPath = cacheResult.producerPath
  const sourceCommand = commandSource
    ? commandPluginConsentKey(commandSource)
    : undefined
  const previousProducerPaths =
    commandSource && producerPath !== undefined
      ? mergePreviousProducerPaths(existingEntry, producerPath)
      : undefined

  const parsedPlugin = parsePluginId(pluginId)
  const pinnedListing = snapshotThirdPartyMarketplaceListing(
    parsedPlugin?.marketplace,
    entry as Record<string, unknown>,
    version,
  )

  // Add to both V1 and V2 installed_plugins files with correct scope
  addInstalledPlugin(
    pluginId,
    {
      version,
      installedAt: now,
      lastUpdated: now,
      installPath: finalPath,
      gitCommitSha,
      ...(sourceCommand !== undefined && { sourceCommand }),
      ...(producerPath !== undefined && { sourceProducerPath: producerPath }),
      ...(previousProducerPaths !== undefined &&
        previousProducerPaths.length > 0 && {
          previousProducerPaths,
        }),
      ...(pinnedListing !== undefined && { pinnedListing }),
    },
    scope,
    projectPath,
  )

  // densable zvt after materialize
  if (producerPath !== undefined) {
    denyCommandProducerDir(producerPath)
  }

  return finalPath
}

/**
 * Register a plugin installation without caching
 *
 * Used for local plugins that are already on disk and don't need remote caching.
 * External plugins should use cacheAndRegisterPlugin() instead.
 *
 * @param info - Plugin installation information
 * @param scope - Installation scope (user, project, local, or managed). Defaults to 'user'.
 *                'managed' scope is used for plugins registered from managed settings.
 * @param projectPath - Project path (required for project/local scopes)
 */
export function registerPluginInstallation(
  info: PluginInstallationInfo,
  scope: PluginScope = 'user',
  projectPath?: string,
): void {
  const now = getCurrentTimestamp()
  addInstalledPlugin(
    info.pluginId,
    {
      version: info.version || 'unknown',
      installedAt: now,
      lastUpdated: now,
      installPath: info.installPath,
    },
    scope,
    projectPath,
  )
}

/**
 * Parse plugin ID into components
 *
 * @param pluginId - Plugin ID in "plugin@marketplace" format
 * @returns Parsed components or null if invalid
 */
export function parsePluginId(
  pluginId: string,
): { name: string; marketplace: string } | null {
  const parts = pluginId.split('@')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null
  }

  return {
    name: parts[0],
    marketplace: parts[1],
  }
}

/**
 * Structured result from the install core. Wrappers format messages and
 * handle analytics/error-catching around this.
 */
export type InstallCoreResult =
  | {
      ok: true
      closure: string[]
      depNote: string
      /** Official 2.1.323 #2044 & #2189: stderr printed on exit 0 by a command source */
      commandStderr?: string
      /** Official 2.1.328 `W2o`: notes when an older compatible version was installed. */
      olderVersionNotes?: string[]
    }
  | { ok: false; reason: 'local-source-no-location'; pluginName: string }
  | { ok: false; reason: 'settings-write-failed'; message: string }
  | {
      ok: false
      reason: 'resolution-failed'
      resolution: ResolutionResult & { ok: false }
    }
  | { ok: false; reason: 'blocked-by-policy'; pluginName: string }
  | {
      ok: false
      reason: 'dependency-blocked-by-policy'
      pluginName: string
      blockedDependency: string
    }

/**
 * Format a failed ResolutionResult into a user-facing message. Unified on
 * the richer CLI messages (the "Is the X marketplace added?" hint is useful
 * for UI users too).
 */
export function formatResolutionError(
  r: ResolutionResult & { ok: false },
): string {
  switch (r.reason) {
    case 'cycle':
      return `Dependency cycle: ${r.chain.join(' → ')}`
    case 'cross-marketplace': {
      const depMkt = parsePluginIdentifier(r.dependency).marketplace
      const where = depMkt
        ? `marketplace "${depMkt}"`
        : 'a different marketplace'
      const hint = depMkt
        ? ` Add "${depMkt}" to allowCrossMarketplaceDependenciesOn in the ROOT marketplace's marketplace.json (the marketplace of the plugin you're installing — only its allowlist applies; no transitive trust).`
        : ''
      return `Dependency "${r.dependency}" (required by ${r.requiredBy}) is in ${where}, which is not in the allowlist — cross-marketplace dependencies are blocked by default. Install it manually first.${hint}`
    }
    case 'not-found': {
      const { marketplace: depMkt } = parsePluginIdentifier(r.missing)
      return depMkt
        ? `Dependency "${r.missing}" (required by ${r.requiredBy}) not found. Is the "${depMkt}" marketplace added?`
        : `Dependency "${r.missing}" (required by ${r.requiredBy}) not found in any configured marketplace`
    }
  }
}

/**
 * Core plugin install logic, shared by the CLI path (`installPluginOp`) and
 * the interactive UI path (`installPluginFromMarketplace`). Given a
 * pre-resolved marketplace entry, this:
 *
 *   1. Guards against local-source plugins without a marketplace install
 *      location (would silently no-op otherwise).
 *   2. Resolves the transitive dependency closure (when PLUGIN_DEPENDENCIES
 *      is on; trivial single-plugin closure otherwise).
 *   3. Writes the entire closure to enabledPlugins in one settings update.
 *   4. Caches each closure member (downloads/copies sources as needed).
 *   5. Clears memoization caches.
 *
 * Returns a structured result. Message formatting, analytics, and top-level
 * error wrapping stay in the caller-specific wrappers.
 *
 * @param marketplaceInstallLocation Pass this if the caller already has it
 *   (from a prior marketplace search) to avoid a redundant lookup.
 */
export async function installResolvedPlugin({
  pluginId,
  entry,
  scope,
  marketplaceInstallLocation,
  commandSourceConsent,
  runEntryHelper,
  consentedEntryHelper,
  listAvailableVersions,
}: {
  pluginId: string
  entry: PluginMarketplaceEntry
  scope: 'user' | 'project' | 'local'
  marketplaceInstallLocation?: string
  /** densable 2.1.229 #4 — Pkr.commandSourceConsent (shown/accepted/recorded) */
  commandSourceConsent?: CommandSourceConsent
  /**
   * SEA ayi `explicitInstall` for the install root. Deps always false.
   * Defaults true on this install path (CLI / UI). Hint/startup pass false.
   */
  runEntryHelper?: boolean
  /** SEA ayi `d.consented` — CLI shownEntryHelper / pane pinned snapshot. */
  consentedEntryHelper?: HeadersHelperPaneShown | null
  /** Official 2.1.328 `B2o`: optional version-lister override for older-version fallback. */
  listAvailableVersions?: OlderPluginVersionLister
}): Promise<InstallCoreResult> {
  const settingSource = scopeToSettingSource(scope)

  // ── Policy guard ──
  // Org-blocked plugins (managed-settings.json enabledPlugins: false) cannot
  // be installed. Checked here so all install paths (CLI, UI, hint-triggered)
  // are covered in one place.
  if (isPluginBlockedByPolicy(pluginId)) {
    return { ok: false, reason: 'blocked-by-policy', pluginName: entry.name }
  }

  // ── Resolve dependency closure ──
  // depInfo caches marketplace lookups so the materialize loop doesn't
  // re-fetch. Seed the root if the caller gave us its install location.
  const depInfo = new Map<
    string,
    { entry: PluginMarketplaceEntry; marketplaceInstallLocation: string }
  >()
  // Without this guard, a local-source root with undefined
  // marketplaceInstallLocation falls through: depInfo isn't seeded, the
  // materialize loop's `if (!info) continue` skips the root, and the user
  // sees "Successfully installed" while nothing is cached.
  if (isLocalPluginSource(entry.source) && !marketplaceInstallLocation) {
    return {
      ok: false,
      reason: 'local-source-no-location',
      pluginName: entry.name,
    }
  }
  if (marketplaceInstallLocation) {
    depInfo.set(pluginId, { entry, marketplaceInstallLocation })
  }

  const rootMarketplace = parsePluginIdentifier(pluginId).marketplace
  const allowedCrossMarketplaces = new Set(
    (rootMarketplace
      ? (await getMarketplaceCacheOnly(rootMarketplace))
          ?.allowCrossMarketplaceDependenciesOn
      : undefined) ?? [],
  )
  const lookupDep = async (id: string) => {
    if (depInfo.has(id)) return depInfo.get(id)!.entry
    if (id === pluginId) return entry
    const info = await getPluginById(id)
    if (info) depInfo.set(id, info)
    return info?.entry ?? null
  }
  const enabledForScope = getEnabledPluginIdsForScope(settingSource)
  const resolution = await resolveDependencyClosure(
    pluginId,
    lookupDep,
    enabledForScope,
    allowedCrossMarketplaces,
  )
  if (!resolution.ok) {
    return {
      ok: false,
      reason: 'resolution-failed',
      resolution: resolution as ResolutionResult & { ok: false },
    }
  }

  // Official 2.1.333 (#279): resolve ALL optional dependencies independently
  // and include non-policy-blocked ones in the install closure.
  const optionalResolution = await resolveOptionalDependencies(
    resolution.closure,
    lookupDep,
    new Set([...enabledForScope, ...resolution.closure]),
    allowedCrossMarketplaces,
  )
  const fullClosure = [
    ...resolution.closure,
    ...optionalResolution.installable.filter(
      id => !resolution.closure.includes(id) && !isPluginBlockedByPolicy(id),
    ),
  ]

  // ── Policy guard for transitive dependencies ──
  // The root plugin was already checked above, but any dependency in the
  // closure could also be policy-blocked. Check before writing to settings
  // so a non-blocked plugin can't pull in a blocked dependency.
  for (const id of fullClosure) {
    if (id !== pluginId && isPluginBlockedByPolicy(id)) {
      return {
        ok: false,
        reason: 'dependency-blocked-by-policy',
        pluginName: entry.name,
        blockedDependency: id,
      }
    }
  }

  // ── ACTION: write entire closure to settings in one call ──
  const closureEnabled: Record<string, true> = {}
  for (const id of fullClosure) closureEnabled[id] = true
  const { error } = updateSettingsForSource(settingSource, {
    enabledPlugins: {
      ...getSettingsForSource(settingSource)?.enabledPlugins,
      ...closureEnabled,
    },
  })
  if (error) {
    return {
      ok: false,
      reason: 'settings-write-failed',
      message: error.message,
    }
  }

  // ── Materialize: cache each closure member ──
  const projectPath = scope !== 'user' ? getCwd() : undefined
  let rootCommandStderr: string | undefined
  const olderVersionNotes: string[] = []
  const knownMarketplaces = await loadKnownMarketplacesConfigSafe()
  for (const id of fullClosure) {
    let info = depInfo.get(id)
    // Root wasn't pre-seeded (caller didn't pass marketplaceInstallLocation
    // for a non-local source). Fetch now; it's needed for the cache write.
    if (!info && id === pluginId) {
      const mktLocation = (await getPluginById(id))?.marketplaceInstallLocation
      if (mktLocation) info = { entry, marketplaceInstallLocation: mktLocation }
    }
    if (!info) continue

    let localSourcePath: string | undefined
    const { source } = info.entry
    if (isLocalPluginSource(source)) {
      localSourcePath = validatePathWithinBase(
        info.marketplaceInstallLocation,
        source,
      )
    }
    const cacheOpts = {
      ...(id === pluginId && commandSourceConsent
        ? { commandSourceConsent }
        : {}),
      runEntryHelper: id === pluginId && runEntryHelper !== false,
      ...(id === pluginId && consentedEntryHelper
        ? { consentedEntryHelper }
        : {}),
      ...(id === pluginId
        ? {
            onCommandStderr: (stderr: string) => {
              rootCommandStderr = stderr
            },
          }
        : {}),
    }
    // densable $Tn / ayi + Official 2.1.328 `aXn` (`chunk@294254613.js @5397914`):
    // if `engines["claude-code"]` excludes this Claude Code version, try older
    // compatible published versions newest-first before failing.
    try {
      await cacheAndRegisterPlugin(
        id,
        info.entry,
        scope,
        projectPath,
        localSourcePath,
        cacheOpts,
      )
    } catch (err) {
      const mktName = parsePluginIdentifier(id).marketplace
      const mktSource = mktName ? knownMarketplaces[mktName]?.source : undefined
      if (
        !(err instanceof PluginEngineRangeError) ||
        !isOlderVersionFallbackEligible(id, info.entry, mktSource)
      ) {
        throw err
      }
      const candidates = await listOlderCompatibleVersionCandidates({
        entry: info.entry,
        marketplaceSource: mktSource,
        below: semver.valid(info.entry.version) ?? undefined,
        listAvailableVersions,
      })
      let installedCandidate: OlderPluginVersionCandidate | undefined
      for (const candidate of candidates) {
        try {
          await cacheAndRegisterPlugin(
            id,
            candidate.entry,
            scope,
            projectPath,
            undefined,
            { ...cacheOpts, olderCandidate: candidate },
          )
          installedCandidate = candidate
          break
        } catch (candidateErr) {
          logForDebugging(
            `${id} at ${candidate.version} was not installed: ${candidateErr instanceof Error ? candidateErr.message : String(candidateErr)}`,
            { level: 'warn' },
          )
        }
      }
      if (!installedCandidate) {
        throw err
      }
      olderVersionNotes.push(
        formatOlderCompatibleInstallNote(
          {
            version: installedCandidate.version,
            rejectedVersion: info.entry.version,
            miss: err.miss,
          },
          id === pluginId ? undefined : info.entry.name,
        ),
      )
    }
  }

  clearAllCaches()

  const depNote = formatDependencyCountSuffix(
    resolution.closure.filter(id => id !== pluginId),
  )
  return {
    ok: true,
    closure: resolution.closure,
    depNote,
    ...(rootCommandStderr ? { commandStderr: rootCommandStderr } : {}),
    ...(olderVersionNotes.length > 0 ? { olderVersionNotes } : {}),
  }
}

/**
 * Result of a plugin installation operation
 */
export type InstallPluginResult =
  | {
      success: true
      message: string
      /** densable: full install closure (root + deps) for activate VQS. */
      closure: string[]
      /** Official 2.1.323 #2044 & #2189: stderr printed on exit 0 by a command source */
      commandStderr?: string
      commandPrinted?: boolean
    }
  | { success: false; error: string; failureCode?: string }

/**
 * Parameters for installing a plugin from marketplace
 */
export type InstallPluginParams = {
  pluginId: string
  entry: PluginMarketplaceEntry
  marketplaceName: string
  scope?: 'user' | 'project' | 'local'
  trigger?: 'hint' | 'user'
  /**
   * densable Ikr `commandSourceConsent`. UI callers may omit — when the entry
   * is a command source, this wrapper supplies densable shown HK consent
   * (`{kind:"shown", command:HK(source), pluginId}`).
   */
  commandSourceConsent?: CommandSourceConsent
  /** SEA pane `consentedEntryHelper: pinned()`. */
  consentedEntryHelper?: HeadersHelperPaneShown | null
}

/**
 * densable UI install consent for command sources (Ikr call site).
 * Interactive Ink UI does not clone TTY ptm — densable uses kind "shown" + HK.
 */
export function uiCommandSourceConsentForInstall(
  pluginId: string,
  entry: PluginMarketplaceEntry,
): CommandSourceConsent | undefined {
  if (!isCommandPluginSource(entry.source)) return undefined
  return {
    kind: 'shown',
    command: commandPluginConsentKey(entry.source),
    pluginId,
  }
}

/**
 * Install a single plugin from a marketplace with the specified scope.
 * Interactive-UI wrapper around `installResolvedPlugin` — adds try/catch,
 * analytics, and UI-style message formatting.
 * densable Ikr: command sources get shown HK consent (not interactive ptm).
 */
export async function installPluginFromMarketplace({
  pluginId,
  entry,
  marketplaceName,
  scope = 'user',
  trigger = 'user',
  commandSourceConsent,
  consentedEntryHelper,
}: InstallPluginParams): Promise<InstallPluginResult> {
  try {
    // Look up the marketplace install location for local-source plugins.
    // Without this, plugins with relative-path sources fail from the
    // interactive UI path (/plugin install) even though the CLI path works.
    const pluginInfo = await getPluginById(pluginId)
    const marketplaceInstallLocation = pluginInfo?.marketplaceInstallLocation

    // densable Ikr: UI install path uses shown HK for command sources.
    const consent =
      commandSourceConsent ?? uiCommandSourceConsentForInstall(pluginId, entry)

    const result = await installResolvedPlugin({
      pluginId,
      entry,
      scope,
      marketplaceInstallLocation,
      commandSourceConsent: consent,
      // SEA X5r explicit: trigger==="user"
      runEntryHelper: trigger !== 'hint',
      consentedEntryHelper,
    })

    if (!result.ok) {
      const failedResult = result as Exclude<InstallCoreResult, { ok: true }>
      switch (failedResult.reason) {
        case 'local-source-no-location':
          return {
            success: false,
            error: `Cannot install local plugin "${failedResult.pluginName}" without marketplace install location`,
          }
        case 'settings-write-failed':
          return {
            success: false,
            error: `Failed to update settings: ${failedResult.message}`,
          }
        case 'resolution-failed':
          return {
            success: false,
            error: formatResolutionError(failedResult.resolution),
          }
        case 'blocked-by-policy':
          return {
            success: false,
            error: `Plugin "${failedResult.pluginName}" is blocked by your organization's policy and cannot be installed`,
          }
        case 'dependency-blocked-by-policy':
          return {
            success: false,
            error: `Cannot install "${failedResult.pluginName}": dependency "${failedResult.blockedDependency}" is blocked by your organization's policy`,
          }
      }
    }

    // _PROTO_* routes to PII-tagged plugin_name/marketplace_name BQ columns.
    // plugin_id kept in additional_metadata (redacted to 'third-party' for
    // non-official) because dbt external_claude_code_plugin_installs.sql
    // extracts $.plugin_id for official-marketplace install tracking. Other
    // plugin lifecycle events drop the blob key — no downstream consumers.
    logEvent('tengu_plugin_installed', {
      _PROTO_plugin_name:
        entry.name as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
      _PROTO_marketplace_name:
        marketplaceName as AnalyticsMetadata_I_VERIFIED_THIS_IS_PII_TAGGED,
      plugin_id: (isOfficialMarketplaceName(marketplaceName)
        ? pluginId
        : 'third-party') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      trigger:
        trigger as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      install_source: (trigger === 'hint'
        ? 'ui-suggestion'
        : 'ui-discover') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...buildPluginTelemetryFields(
        entry.name,
        marketplaceName,
        getManagedPluginNames(),
      ),
      ...(entry.version && {
        version:
          entry.version as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      }),
    })

    // densable 2.1.221 #30: base install message — UI appends activate suffix
    // (Plugin is now active. / Run /reload-plugins to activate.) after
    // activatePluginsAfterInstall. Keep bare success text here.
    // Pass full dependency closure so VQS can attribute load errors on deps.
    const ok = result as Extract<InstallCoreResult, { ok: true }>
    const commandPrinted = Boolean(ok.commandStderr)
    const olderVersionSuffix =
      ok.olderVersionNotes && ok.olderVersionNotes.length > 0
        ? ` ${ok.olderVersionNotes.join(' ')}`
        : ''
    const stderrDetails = ok.commandStderr
      ? `\n${formatCommandSourceStderrNote(ok.commandStderr)}\n${formatCommandSourceWarningHint(false)}`
      : ''
    return {
      success: true,
      message: `${commandPrinted ? '⚠' : '✓'} Installed ${entry.name}${ok.depNote}.${olderVersionSuffix}${stderrDetails}`,
      closure: ok.closure,
      ...(ok.commandStderr
        ? { commandStderr: ok.commandStderr, commandPrinted: true }
        : {}),
    }
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err)
    logError(toError(err))
    return {
      success: false,
      error: `Failed to install: ${errorMessage}`,
      ...(err instanceof PluginCommandRefusedError && {
        failureCode: classifyPluginCommandRefusal(err).code,
      }),
    }
  }
}

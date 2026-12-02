/**
 * Marketplace refresh workflows: single refresh, bulk refresh,
 * catalog-miss refresh, and pre-scoped-install refresh.
 */

import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../../services/analytics/growthbook.js'
import { logEvent } from '../../../services/analytics/index.js'
import { logForDebugging } from '../../debug.js'
import { isEnvTruthy } from '../../envUtils.js'
import { errorMessage } from '../../errors.js'
import { isEssentialTrafficOnly } from '../../privacyLevel.js'
import { shouldPreferPluginHttpsOrRemote } from '../../residualMoreEnvGates.js'
import { isHoverRestOn } from '../../storageV5/hoverRestPin.js'
import {
  formatSourceForDisplay,
  isSourceAllowedByPolicy,
} from '../marketplaceHelpers.js'
import { OFFICIAL_MARKETPLACE_NAME } from '../officialMarketplace.js'
import { fetchOfficialMarketplaceFromGcs } from '../officialMarketplaceGcs.js'
import { withMarketplaceCacheLock } from '../marketplaceMoveRetry.js'
import {
  formatMarketplaceLookalikeUpdateRefusal,
  isAsciiLookalikeOfficialName,
  isBlockedOfficialName,
  isLocalMarketplaceSource,
  isMarketplaceAutoUpdate,
  isValidGitHubRepoSlug,
  type KnownMarketplace,
  type MarketplaceSource,
} from '../schemas.js'
import isEqual from 'lodash-es/isEqual.js'
import { resolve, sep } from 'path'
import { getMarketplace } from './catalogLookup.js'
import {
  readCachedMarketplace,
  readCachedMarketplaceZfe,
} from './catalogParser.js'
import {
  cacheMarketplaceFromGit,
  isGitHubSshLikelyConfigured,
} from './gitOps.js'
import {
  checkReservedOfficialMarketplaceCommitShaRef,
  checkUppercaseCommitShaRefError,
} from './gitSubmodules.js'
import {
  getDeclaredMarketplaces,
  loadKnownMarketplacesConfig,
  updateKnownMarketplacesConfig,
} from './knownMarketplaces.js'
import {
  cacheMarketplaceFromUrl,
  loadAndCacheMarketplace,
  publishUrlMarketplaceCatalogRefresh,
} from './sourceLoader.js'
import {
  asKnownMarketplacesStorage,
  formatMarketplaceCliCommand,
  getMarketplacesCacheDir,
  getOwnMarketplaceEntry,
  isCommandSourceRefused,
  type MarketplaceProgressCallback,
  marketplaceUrlOrSettingsCacheKey,
  redactUrlCredentials,
  reservedMarketplaceLoadRefusal,
  safeCallProgress,
  seedDirFor,
  throwIfReservedMarketplaceUntrusted,
} from './types.js'

/**
 * Refresh all marketplace caches
 *
 * Updates all configured marketplaces from their sources.
 * Continues refreshing even if some marketplaces fail.
 * Updates lastUpdated timestamps for successful refreshes.
 *
 * This is useful for:
 * - Periodic updates to get new plugins
 * - Syncing after network connectivity is restored
 * - Ensuring caches are up-to-date before browsing
 *
 * @returns Promise that resolves when all refresh attempts complete
 */
export async function refreshAllMarketplaces(storageV5?: unknown): Promise<{
  policyRefused: string[]
  failed: string[]
  attempted: number
}> {
  // Network/git work stays outside the lock; only the final RMW is under ict
  // so concurrent add/remove cannot be lost to a stale full-file overwrite.
  const config = await loadKnownMarketplacesConfig(storageV5)
  const updates: Record<
    string,
    {
      forSource: MarketplaceSource
      patch: { lastUpdated: string; installLocation?: string }
    }
  > = {}
  const policyRefused: string[] = []
  const failed: string[] = []
  let attempted = 0

  for (const [name, entry] of Object.entries(config)) {
    // Seed-managed marketplaces are controlled by the seed image — refreshing
    // them is pointless (registerSeedMarketplaces overwrites on next startup).
    if (seedDirFor(entry.installLocation)) {
      logForDebugging(
        `Skipping seed-managed marketplace '${name}' in bulk refresh`,
      )
      continue
    }
    // settings-sourced marketplaces have no upstream — see refreshMarketplace.
    if (entry.source.source === 'settings') {
      continue
    }
    if (!isSourceAllowedByPolicy(entry.source)) {
      logForDebugging(
        `Skipping policy-blocked marketplace '${name}' in bulk refresh`,
      )
      continue
    }
    attempted++
    const reserved = reservedMarketplaceLoadRefusal(name, entry)
    if (reserved) {
      logForDebugging(
        `Skipping marketplace '${name}' in bulk refresh: ${reserved}`,
        { level: 'warn' },
      )
      failed.push(name)
      continue
    }
    if (name === OFFICIAL_MARKETPLACE_NAME) {
      const sha = await fetchOfficialMarketplaceFromGcs(
        entry.installLocation,
        getMarketplacesCacheDir(),
        storageV5,
      )
      if (sha !== null) {
        updates[name] = {
          forSource: entry.source,
          patch: { lastUpdated: new Date().toISOString() },
        }
        continue
      }
      if (
        !getFeatureValue_CACHED_MAY_BE_STALE(
          'tengu_plugin_official_mkt_git_fallback',
          true,
        )
      ) {
        logForDebugging(
          `Skipping official marketplace bulk refresh: GCS failed, git fallback disabled`,
        )
        failed.push(name)
        continue
      }
    }
    try {
      const { cachePath } = await loadAndCacheMarketplace(
        entry.source,
        undefined,
        storageV5,
        name,
      )
      updates[name] = {
        forSource: entry.source,
        patch: {
          lastUpdated: new Date().toISOString(),
          installLocation: cachePath,
        },
      }
    } catch (error) {
      if (isCommandSourceRefused(error)) {
        policyRefused.push(name)
        logForDebugging(
          `Marketplace ${name} not refreshed (managed policy): ${errorMessage(error)}`,
        )
        continue
      }
      failed.push(name)
      logForDebugging(
        `Failed to refresh marketplace ${name}: ${errorMessage(error)}`,
        {
          level: 'error',
        },
      )
    }
  }

  await updateKnownMarketplacesConfig(fresh => {
    let changed = false
    for (const [name, { forSource, patch }] of Object.entries(updates)) {
      const entry = fresh[name]
      if (
        !entry ||
        !isEqual(entry.source, forSource) ||
        seedDirFor(entry.installLocation)
      ) {
        continue
      }
      fresh[name] = {
        ...entry,
        ...patch,
      }
      changed = true
    }
    return changed ? fresh : null
  }, storageV5)
  return { policyRefused, failed, attempted }
}

/**
 * densable 2.1.221 zIr outcome for catalog-miss refresh.
 * - refreshed: pull succeeded (or skipIfRecent short-circuit)
 * - refresh-failed: pull threw
 * - ineligible: offline / blocked source / autoUpdate off / missing entry
 */
type CatalogMissRefreshOutcome = 'refreshed' | 'refresh-failed' | 'ineligible'

/**
 * densable 2.1.221 `zIr` — refresh a marketplace on catalog miss when eligible.
 * Eligibility: not essential-traffic-only (unless FORCE_AUTOUPDATE_PLUGINS),
 * source allowed by policy, and autoUpdate enabled (declared or official default).
 */
export async function tryRefreshMarketplaceOnCatalogMiss(
  name: string,
  entry: KnownMarketplace | undefined,
): Promise<CatalogMissRefreshOutcome> {
  if (
    isEssentialTrafficOnly() &&
    !isEnvTruthy(process.env.FORCE_AUTOUPDATE_PLUGINS)
  ) {
    return 'ineligible'
  }
  if (!entry?.source || !isSourceAllowedByPolicy(entry.source)) {
    return 'ineligible'
  }
  // densable V8e: settings-declared autoUpdate overrides entry default
  const declared = getDeclaredMarketplaces()[name]
  const declaredAuto = declared?.autoUpdate
  const autoEnabled =
    declaredAuto !== undefined
      ? declaredAuto
      : isMarketplaceAutoUpdate(name, entry)
  if (!autoEnabled) {
    return 'ineligible'
  }
  try {
    await refreshMarketplace(name, undefined, { skipIfRecent: true })
    getMarketplace.cache?.delete?.(name)
    return 'refreshed'
  } catch (error) {
    logForDebugging(
      `Failed to refresh marketplace '${name}' on catalog miss; using cached data: ${errorMessage(error)}`,
      { level: 'warn' },
    )
    return 'refresh-failed'
  }
}

/**
 * densable 2.1.232 `zqr` outcome for **pre-install** scoped refresh
 * (`/plugin install name@marketplace` always attempts refresh first).
 */
type ScopedInstallRefreshResult =
  | { outcome: 'refreshed' }
  | { outcome: 'refresh-failed'; errorMessage: string }
  | { outcome: 'ineligible' }

/**
 * densable 2.1.232 `zqr` — refresh marketplace **before** scoped plugin install.
 *
 * Gates (stricter / different from catalog-miss `zIr`/`pvm`):
 * - essential-traffic → ineligible (**no** FORCE_AUTOUPDATE_PLUGINS exception)
 * - missing source / policy blocked → ineligible
 * - seed-managed installLocation → ineligible
 * - source not github|git|url → ineligible (local/settings clear memo cache)
 * - else refresh with skipIfRecent; cache cleared on success
 */
export async function tryRefreshMarketplaceBeforeScopedInstall(
  name: string,
  entry: KnownMarketplace | undefined,
): Promise<ScopedInstallRefreshResult> {
  // densable Pa(): essential-traffic only (no FORCE exception)
  if (isEssentialTrafficOnly()) {
    return { outcome: 'ineligible' }
  }
  if (!entry?.source || !isSourceAllowedByPolicy(entry.source)) {
    return { outcome: 'ineligible' }
  }
  if (entry.installLocation && seedDirFor(entry.installLocation)) {
    return { outcome: 'ineligible' }
  }
  const kind = entry.source.source
  if (kind !== 'github' && kind !== 'git' && kind !== 'url') {
    // densable: local or settings → drop memoized marketplace then ineligible
    if (isLocalMarketplaceSource(entry.source) || kind === 'settings') {
      getMarketplace.cache?.delete?.(name)
    }
    return { outcome: 'ineligible' }
  }
  try {
    await refreshMarketplace(name, undefined, { skipIfRecent: true })
    getMarketplace.cache?.delete?.(name)
    return { outcome: 'refreshed' }
  } catch (error) {
    logForDebugging(
      `Failed to refresh marketplace '${name}' before scoped install; using cached data: ${errorMessage(error)}`,
      { level: 'warn' },
    )
    return {
      outcome: 'refresh-failed',
      errorMessage: errorMessage(error),
    }
  }
}

/**
 * densable `jqr` — analytics for pre-install refresh outcome.
 */
export function logScopedInstallRefreshOutcome(
  outcome: ScopedInstallRefreshResult['outcome'],
): void {
  logEvent('plugin_install_refresh_first', {
    refreshed: outcome === 'refreshed',
    refresh_failed: outcome === 'refresh-failed',
    ineligible: outcome === 'ineligible',
  })
}

/**
 * Refresh a single marketplace cache
 *
 * Updates a specific marketplace from its source by doing an in-place update.
 * For git sources, runs git pull in the existing directory.
 * For URL sources, re-downloads to the existing file.
 * Clears the memoization cache and updates the lastUpdated timestamp.
 *
 * @param name - The name of the marketplace to refresh
 * @param onProgress - Optional callback to report progress
 * @throws If marketplace not found or refresh fails
 */
export async function refreshMarketplace(
  name: string,
  onProgress?: MarketplaceProgressCallback,
  options?: {
    disableCredentialHelper?: boolean
    /** densable skipIfRecent — skip pull if lastUpdated within 30s */
    skipIfRecent?: boolean
  },
  storageV5?: unknown,
): Promise<void> {
  const config = await loadKnownMarketplacesConfig(storageV5)
  const entry = getOwnMarketplaceEntry(config, name)

  if (!entry) {
    throw new Error(
      `Marketplace '${name}' not found. Available marketplaces: ${Object.keys(config).join(', ')}`,
    )
  }

  if (isBlockedOfficialName(name)) {
    if (isAsciiLookalikeOfficialName(name)) {
      throw new Error(
        formatMarketplaceLookalikeUpdateRefusal(
          entry.source.source === 'settings',
        ),
      )
    }
    throw new Error(
      `Failed to load marketplace "${name}": its name looks like one of Anthropic's own`,
    )
  }

  if (!isSourceAllowedByPolicy(entry.source)) {
    throw new Error(
      `Marketplace source '${formatSourceForDisplay(entry.source)}' is blocked by enterprise policy.`,
    )
  }

  throwIfReservedMarketplaceUntrusted(name, entry)

  // Clear the memoization cache for this specific marketplace
  getMarketplace.cache?.delete?.(name)

  // densable 2.1.221: skipIfRecent short-circuit (catalog-miss / update paths)
  if (options?.skipIfRecent && entry.lastUpdated) {
    const ageMs = Date.now() - new Date(entry.lastUpdated).getTime()
    if (ageMs >= 0 && ageMs < 30_000) {
      logForDebugging(
        `Skipping refresh for marketplace '${name}' — refreshed ${Math.round(ageMs / 1000)}s ago`,
      )
      return
    }
  }

  // settings-sourced marketplaces have no upstream to pull. Edits to the
  // inline plugins array surface as sourceChanged in the reconciler, which
  // re-materializes via addMarketplaceSource — refresh is not the vehicle.
  if (entry.source.source === 'settings') {
    logForDebugging(
      `Skipping refresh for settings-sourced marketplace '${name}' — no upstream`,
    )
    return
  }

  try {
    // For updates, use the existing installLocation directly (in-place update)
    const installLocation = entry.installLocation
    const source = entry.source

    // Seed-managed marketplaces are controlled by the seed image. Refreshing
    // would be pointless — registerSeedMarketplaces() overwrites installLocation
    // back to seed on next startup. Error with guidance instead.
    const seedDir = seedDirFor(installLocation)
    if (seedDir) {
      throw new Error(
        `Marketplace '${name}' is seed-managed (${seedDir}) and its content is ` +
          `controlled by the seed image. To update: ask your admin to update the seed.`,
      )
    }

    // For remote sources (github/git/url), installLocation must be inside the
    // marketplaces cache dir. A corrupted value (gh-32793, gh-32661 — e.g.
    // Windows path read on WSL, literal tilde, manual edit) can point at the
    // user's project. cacheMarketplaceFromGit would then run git ops with that
    // cwd (git walks up to the user's .git) and fs.rm it on pull failure.
    // Refuse instead of auto-fixing so the user knows their state is corrupted.
    if (!isLocalMarketplaceSource(source)) {
      const cacheDir = resolve(getMarketplacesCacheDir())
      const resolvedLoc = resolve(installLocation)
      if (resolvedLoc !== cacheDir && !resolvedLoc.startsWith(cacheDir + sep)) {
        const removeCmd = formatMarketplaceCliCommand(
          'plugin marketplace remove',
          name,
        )
        throw new Error(
          `Marketplace '${name}' has a corrupted installLocation (${installLocation}) — expected a path inside ${cacheDir}. This can happen after cross-platform path writes or manual edits to known_marketplaces.json. ${removeCmd ? `Run \`${removeCmd}\`` : 'Remove the entry'} and re-add it.`,
        )
      }
    }

    // inc-5046 & 2.1.333 #220: serialize concurrent marketplace refreshes on the
    // same installLocation so two sessions never race or corrupt the cache.
    const runRefresh = async (): Promise<boolean> => {
      if (name === OFFICIAL_MARKETPLACE_NAME) {
        const sha = await fetchOfficialMarketplaceFromGcs(
          installLocation,
          getMarketplacesCacheDir(),
          storageV5,
        )
        if (sha !== null) {
          await updateKnownMarketplacesConfig(fresh => {
            const n = fresh[name]
            if (!n) return null
            fresh[name] = { ...n, lastUpdated: new Date().toISOString() }
            return fresh
          }, storageV5)
          return true
        }
        // GCS failed — fall through to git ONLY if the kill-switch allows.
        // Default true (backend write perms are pending as of inc-5046); flip
        // to false via GrowthBook once the backend is confirmed live so new
        // clients NEVER hit GitHub for the official marketplace.
        if (
          !getFeatureValue_CACHED_MAY_BE_STALE(
            'tengu_plugin_official_mkt_git_fallback',
            true,
          )
        ) {
          throw new Error(
            'Official marketplace GCS fetch failed and git fallback is disabled',
          )
        }
        logForDebugging(
          'Official marketplace GCS failed; falling back to git',
          {
            level: 'warn',
          },
        )
      }
      return false
    }

    const handledByGcs = !isLocalMarketplaceSource(source)
      ? await withMarketplaceCacheLock(installLocation, runRefresh, {
          onWait: () =>
            safeCallProgress(
              onProgress,
              'This marketplace is already being downloaded. Waiting for that to finish…',
            ),
        })
      : await runRefresh()
    if (handledByGcs) {
      return
    }

    // Update based on source type
    if (source.source === 'github' || source.source === 'git') {
      const uppercaseShaError = checkUppercaseCommitShaRefError(source.ref)
      if (uppercaseShaError !== undefined) {
        throw new Error(uppercaseShaError)
      }
      const reservedShaError = checkReservedOfficialMarketplaceCommitShaRef(
        name,
        source.ref,
      )
      if (reservedShaError !== null) {
        throw new Error(reservedShaError)
      }
      // Git sources: do in-place git pull (preserves commit when SHA-pinned)
      if (source.source === 'github') {
        if (!isValidGitHubRepoSlug(source.repo)) {
          throw new Error(`Invalid GitHub repository slug: ${source.repo}`)
        }
        // Same SSH/HTTPS fallback as loadAndCacheMarketplace: if the pull
        // succeeds the remote URL in .git/config is used, but a re-clone
        // needs a URL — pick the right protocol up-front and fall back.
        const sshUrl = `git@github.com:${source.repo}.git`
        const httpsUrl = `https://github.com/${source.repo}.git`

        // Official bZe — REMOTE or PLUGIN_PREFER_HTTPS forces HTTPS.
        if (shouldPreferPluginHttpsOrRemote()) {
          await cacheMarketplaceFromGit(
            httpsUrl,
            installLocation,
            source.ref,
            source.sparsePaths,
            onProgress,
            options,
            asKnownMarketplacesStorage(storageV5),
          )
        } else {
          const sshConfigured = await isGitHubSshLikelyConfigured()
          const primaryUrl = sshConfigured ? sshUrl : httpsUrl
          const fallbackUrl = sshConfigured ? httpsUrl : sshUrl

          try {
            await cacheMarketplaceFromGit(
              primaryUrl,
              installLocation,
              source.ref,
              source.sparsePaths,
              onProgress,
              options,
              asKnownMarketplacesStorage(storageV5),
            )
          } catch {
            logForDebugging(
              `Marketplace refresh failed with ${sshConfigured ? 'SSH' : 'HTTPS'} for ${source.repo}, falling back to ${sshConfigured ? 'HTTPS' : 'SSH'}`,
              { level: 'info' },
            )
            await cacheMarketplaceFromGit(
              fallbackUrl,
              installLocation,
              source.ref,
              source.sparsePaths,
              onProgress,
              options,
              asKnownMarketplacesStorage(storageV5),
            )
          }
        }
      } else {
        // Explicit git URL: use as-is (no fallback available)
        await cacheMarketplaceFromGit(
          source.url,
          installLocation,
          source.ref,
          source.sparsePaths,
          onProgress,
          options,
          asKnownMarketplacesStorage(storageV5),
        )
      }
      // Validate that marketplace.json still exists after update
      // The repo may have been restructured or deprecated
      try {
        await readCachedMarketplace(installLocation)
      } catch {
        const sourceDisplay =
          source.source === 'github'
            ? source.repo
            : redactUrlCredentials(source.url)
        const reason =
          name === 'claude-code-plugins'
            ? `We've deprecated "claude-code-plugins" in favor of "claude-plugins-official".`
            : `This marketplace may have been deprecated or moved to a new location.`
        const removeCmd = formatMarketplaceCliCommand(
          'plugin marketplace remove',
          name,
        )
        throw new Error(
          `The marketplace.json file is no longer present in this repository.  ${reason} Source: ${sourceDisplay}` +
            (removeCmd
              ? `  You can remove this marketplace with: ${removeCmd}`
              : `
You can remove this marketplace from /plugin or by editing known_marketplaces.json.`),
        )
      }
    } else if (source.source === 'url') {
      const { lookupTrustedMarketplaceAuth, resolveUrlMarketplaceHeaders } =
        await import('../marketplaceHeadersHelper.js')
      const headers = await resolveUrlMarketplaceHeaders(source, {
        marketplaceName: name,
        trustedDeclaration: lookupTrustedMarketplaceAuth(source, name),
      })
      const backend = asKnownMarketplacesStorage(storageV5)
      const cacheKey =
        isHoverRestOn() && backend !== undefined
          ? marketplaceUrlOrSettingsCacheKey(name, source, installLocation)
          : null
      if (backend !== undefined && cacheKey !== null) {
        await publishUrlMarketplaceCatalogRefresh(
          backend,
          cacheKey,
          source.url,
          headers,
          onProgress,
        )
      } else {
        await cacheMarketplaceFromUrl(
          source.url,
          installLocation,
          headers,
          onProgress,
        )
      }
    } else if (isLocalMarketplaceSource(source)) {
      safeCallProgress(onProgress, 'Validating local marketplace')
      const backend = asKnownMarketplacesStorage(storageV5)
      await readCachedMarketplaceZfe(
        installLocation,
        backend,
        isHoverRestOn() && backend !== undefined
          ? { kind: 'hostFolder', space: 'workspace' }
          : null,
      )
    } else {
      throw new Error(`Unsupported marketplace source type for refresh`)
    }

    // densable ysa-style lastUpdated bump under ict
    await updateKnownMarketplacesConfig(fresh => {
      const n = fresh[name]
      if (!n) return null
      fresh[name] = { ...n, lastUpdated: new Date().toISOString() }
      return fresh
    }, storageV5)

    logForDebugging(`Successfully refreshed marketplace: ${name}`)
  } catch (error) {
    if (isCommandSourceRefused(error)) {
      throw error
    }
    const refreshError = error instanceof Error ? error.message : String(error)
    logForDebugging(`Failed to refresh marketplace ${name}: ${refreshError}`, {
      level: 'error',
    })
    throw new Error(`Failed to refresh marketplace '${name}': ${refreshError}`)
  }
}

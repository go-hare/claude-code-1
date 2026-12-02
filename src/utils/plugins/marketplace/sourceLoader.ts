/**
 * URL/HTTP marketplace fetching, caching, and unified source loading
 * (GitHub, git URL, npm, local file/directory, settings, hostPattern).
 */

import { logForDebugging } from '../../debug.js'
import {
  ConfigParseError,
  errorMessage,
  isENOENT,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  toError,
} from '../../errors.js'
import { getFsImplementation } from '../../fsOperations.js'
import { logError } from '../../log.js'
import { shouldPreferPluginHttpsOrRemote } from '../../residualMoreEnvGates.js'
import {
  jsonStringify,
  writeFileSync_DEPRECATED,
} from '../../slowOperations.js'
import { isHoverRestOn } from '../../storageV5/hoverRestPin.js'
import {
  classifyFetchError,
  getPluginDownloadProxyOptions,
  logPluginFetch,
} from '../fetchTelemetry.js'
import {
  createSshProbe,
  formatSourceForDisplay,
  isSourceAllowedByPolicy,
  isSshAuthError,
  shouldUseHttpsInsteadOfSsh,
} from '../marketplaceHelpers.js'
import {
  createMarketplaceCatalogBeforeRedirect,
  inheritedMarketplaceHeaderNames,
  MARKETPLACE_CATALOG_MAX_BYTES,
} from '../pluginArchive.js'
import {
  HeldMarketplaceError,
  swapDirectoryWithRetry,
  withMarketplaceCacheLock,
} from '../marketplaceMoveRetry.js'
import {
  isLocalMarketplaceSource,
  isValidGitHubRepoSlug,
  type MarketplaceSource,
  type PluginMarketplace,
  PluginMarketplaceSchema,
  validateOfficialNameSource,
} from '../schemas.js'
import {
  createSsrfGuardedLookup,
  isBlockedHostnameOrIp,
} from '../../hooks/ssrfGuard.js'
import { validatePathWithinBase } from '../pathGuard.js'
import axios from 'axios'
import { realpath, writeFile } from 'fs/promises'
import { dirname, join, resolve, sep } from 'path'
import { z } from 'zod/v4'
import {
  parseMarketplaceCatalogFile,
  parseMarketplaceCatalogText,
  publishUrlMarketplaceCatalog,
  readMarketplaceHostWorkspaceText,
  readMarketplaceTreeTextOrThrow,
} from './catalogParser.js'
import {
  cacheMarketplaceFromGit,
  isGitHubSshLikelyConfigured,
  setMarketplaceGitOriginUrl,
} from './gitOps.js'
import {
  asKnownMarketplacesStorage,
  getCachePathForSource,
  getMarketplacesCacheDir,
  type KnownMarketplacesStorageV5,
  type LoadedPluginMarketplace,
  logMarketplaceHeadersHelperAdvisories,
  marketplaceCacheFormKey,
  marketplaceJsonTreeKey,
  type MarketplaceProgressCallback,
  redactHeaders,
  redactUrlCredentials,
  safeCallProgress,
} from './types.js'

/** densable `ABo` — refresh-path URL catalog write (no RBo retry). */
export async function publishUrlMarketplaceCatalogRefresh(
  storage: KnownMarketplacesStorageV5,
  cacheKey: Record<string, unknown>,
  url: string,
  headers: Record<string, string> | undefined,
  onProgress?: MarketplaceProgressCallback,
): Promise<void> {
  const data = await fetchMarketplaceFromUrl(url, headers, onProgress)
  safeCallProgress(onProgress, 'Saving marketplace to cache')
  if (typeof storage.write !== 'function') {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      'Failed to write marketplace catalog: write is not available',
      'failed to write marketplace catalog (v5 backend error)',
    )
  }
  const written = await storage.write(cacheKey, jsonStringify(data, null, 2), {
    publishDiscipline: 'atomic',
    mode: 438 & ~process.umask(),
  })
  if (!written.ok) {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      `Failed to write marketplace catalog: ${errorMessage(written.error)}`,
      'failed to write marketplace catalog (v5 backend error)',
    )
  }
}

/** densable `$St` — download + schema, no disk write, no pluginRoot. */
async function fetchMarketplaceFromUrl(
  url: string,
  customHeaders?: Record<string, string>,
  onProgress?: MarketplaceProgressCallback,
  urlSource?: Extract<MarketplaceSource, { source: 'url' }>,
  marketplaceName?: string,
): Promise<unknown> {
  const redactedUrl = redactUrlCredentials(url)
  safeCallProgress(onProgress, `Downloading marketplace from ${redactedUrl}`)
  logForDebugging(`Downloading marketplace from URL: ${redactedUrl}`)

  let resolvedHeaders = customHeaders
  if (urlSource) {
    const { lookupTrustedMarketplaceAuth, resolveUrlMarketplaceHeaders } =
      await import('../marketplaceHeadersHelper.js')
    resolvedHeaders = await resolveUrlMarketplaceHeaders(urlSource, {
      marketplaceName,
      trustedDeclaration: lookupTrustedMarketplaceAuth(
        urlSource,
        marketplaceName,
      ),
      label: marketplaceName
        ? `marketplace ${marketplaceName}`
        : `marketplace ${redactedUrl}`,
    })
  }

  if (resolvedHeaders && Object.keys(resolvedHeaders).length > 0) {
    logForDebugging(
      `Using custom headers: ${jsonStringify(redactHeaders(resolvedHeaders))}`,
    )
  }

  const headers = {
    ...resolvedHeaders,
    // User-Agent must come last to prevent override (for consistency with WebFetch)
    'User-Agent': 'Claude-Code-Plugin-Manager',
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(url)
  } catch {
    throw new Error(`Invalid marketplace URL: ${redactedUrl}`)
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new Error(
      `Unsupported marketplace URL protocol (${parsedUrl.protocol}) for ${redactedUrl}. Only https:// and http:// are allowed.`,
    )
  }
  if (isBlockedHostnameOrIp(parsedUrl.hostname, { allowLoopback: false })) {
    throw new Error(
      `Marketplace URL blocked by SSRF guard: ${redactedUrl} points to a loopback, private, link-local, or cloud metadata address.`,
    )
  }
  const marketplaceSsrfLookup = createSsrfGuardedLookup({
    allowLoopback: false,
  })

  let response
  const fetchStarted = performance.now()
  try {
    // SEA n7p: maxContentLength jhi=5MiB + beforeRedirect Y8p(e,k$a(t))
    // Official 2.1.325 #2379: use CONNECT tunnel when ALL_PROXY is sole proxy.
    const proxyOpts = getPluginDownloadProxyOptions(url)
    response = await axios.get(url, {
      timeout: 10000,
      maxRedirects: 5,
      maxContentLength: MARKETPLACE_CATALOG_MAX_BYTES,
      maxBodyLength: MARKETPLACE_CATALOG_MAX_BYTES,
      headers,
      ...(proxyOpts.httpsAgent
        ? {
            httpsAgent: proxyOpts.httpsAgent,
            httpAgent: proxyOpts.httpAgent,
            proxy: proxyOpts.proxy,
          }
        : {
            lookup: marketplaceSsrfLookup,
          }),
      beforeRedirect: createMarketplaceCatalogBeforeRedirect(
        url,
        inheritedMarketplaceHeaderNames(resolvedHeaders),
      ),
    })
  } catch (error) {
    logPluginFetch(
      'marketplace_url',
      url,
      'failure',
      performance.now() - fetchStarted,
      classifyFetchError(error),
    )
    if (axios.isAxiosError(error)) {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') {
        throw new Error(
          `Could not connect to ${redactedUrl}. Please check your internet connection and verify the URL is correct.\n\nTechnical details: ${error.message}`,
        )
      }
      if (error.code === 'ETIMEDOUT') {
        throw new Error(
          `Request timed out while downloading marketplace from ${redactedUrl}. The server may be slow or unreachable.\n\nTechnical details: ${error.message}`,
        )
      }
      if (error.response) {
        throw new Error(
          `HTTP ${error.response.status} error while downloading marketplace from ${redactedUrl}. The marketplace file may not exist at this URL.\n\nTechnical details: ${error.message}`,
        )
      }
    }
    throw new Error(
      `Failed to download marketplace from ${redactedUrl}: ${errorMessage(error)}`,
    )
  }

  safeCallProgress(onProgress, 'Validating marketplace data')
  const result = PluginMarketplaceSchema()
    .extend({ plugins: z.array(z.unknown()) })
    .safeParse(response.data)
  if (!result.success) {
    logPluginFetch(
      'marketplace_url',
      url,
      'failure',
      performance.now() - fetchStarted,
      'invalid_schema',
    )
    throw new ConfigParseError(
      `Invalid marketplace schema from URL: ${result.error.issues.map(e => `${e.path.join('.')}: ${e.message}`).join(', ')}`,
      redactedUrl,
      response.data,
    )
  }
  logPluginFetch(
    'marketplace_url',
    url,
    'success',
    performance.now() - fetchStarted,
  )
  return response.data
}

/**
 * densable `h0n` — `$St` then disk write.
 */
export async function cacheMarketplaceFromUrl(
  url: string,
  cachePath: string,
  customHeaders?: Record<string, string>,
  onProgress?: MarketplaceProgressCallback,
  urlSource?: Extract<MarketplaceSource, { source: 'url' }>,
  marketplaceName?: string,
): Promise<void> {
  const data = await fetchMarketplaceFromUrl(
    url,
    customHeaders,
    onProgress,
    urlSource,
    marketplaceName,
  )
  safeCallProgress(onProgress, 'Saving marketplace to cache')
  const fs = getFsImplementation()
  await fs.mkdir(join(cachePath, '..'))
  writeFileSync_DEPRECATED(cachePath, jsonStringify(data, null, 2), {
    encoding: 'utf-8',
    flush: true,
  })
}

/**
 * Load and cache a marketplace from its source
 *
 * Handles different source types:
 * - URL: Downloads marketplace.json directly
 * - GitHub: Clones repo and looks for .claude-plugin/marketplace.json
 * - Git: Clones repository from git URL
 * - NPM: (Not yet implemented) Would fetch from npm package
 * - File: Reads from local filesystem
 *
 * After loading, validates the marketplace schema and renames the cache
 * to match the marketplace's actual name from the manifest.
 *
 * Cache structure:
 * ~/.claude/plugins/marketplaces/
 *   ├── official-marketplace.json     # From URL source
 *   ├── github-marketplace/          # From GitHub/Git source
 *   │   └── .claude-plugin/
 *   │       └── marketplace.json
 *   └── local-marketplace.json       # From file source
 *
 * @param source - The marketplace source to load from
 * @param onProgress - Optional callback to report progress
 * @returns Object containing the validated marketplace and its cache path
 * @throws If marketplace file not found or validation fails
 */
/**
 * Resolve a marketplace manifest path inside a cloned repository cache,
 * enforcing lexical containment AND realpath containment (blocks `..` traversal
 * and symlinks escaping the cloned marketplace root).
 */
export async function resolveMarketplaceManifestPathInCache(
  cacheRoot: string,
  relPath: string | undefined,
): Promise<string> {
  const effectiveRel = relPath || '.claude-plugin/marketplace.json'
  const candidate = validatePathWithinBase(cacheRoot, effectiveRel)
  // Fail closed if cacheRoot itself cannot be resolved
  const realBase = await realpath(cacheRoot)
  const basePrefix = realBase.endsWith(sep) ? realBase : realBase + sep
  try {
    const realCandidate = await realpath(candidate)
    if (realCandidate !== realBase && !realCandidate.startsWith(basePrefix)) {
      throw new Error(
        `Marketplace path '${effectiveRel}' resolves outside the marketplace repository root`,
      )
    }
    return realCandidate
  } catch (err) {
    if (isENOENT(err)) {
      // File may not exist yet (downstream reports friendly missing-manifest error);
      // walk up to the nearest existing ancestor and verify it stays within realBase.
      let cur = dirname(candidate)
      while (true) {
        try {
          const realAnc = await realpath(cur)
          if (realAnc !== realBase && !realAnc.startsWith(basePrefix)) {
            throw new Error(
              `Marketplace path '${effectiveRel}' traverses a symlink outside the marketplace repository root`,
            )
          }
          return candidate
        } catch (ancErr) {
          if (!isENOENT(ancErr)) {
            throw ancErr
          }
          const parent = dirname(cur)
          if (parent === cur) {
            throw new Error(
              `Marketplace path '${effectiveRel}' could not be verified within the marketplace repository root`,
            )
          }
          cur = parent
        }
      }
    }
    throw err
  }
}

export async function loadAndCacheMarketplace(
  source: MarketplaceSource,
  onProgress?: MarketplaceProgressCallback,
  storageV5?: unknown,
  marketplaceName?: string,
): Promise<LoadedPluginMarketplace> {
  if (!isSourceAllowedByPolicy(source)) {
    throw new Error(
      `Marketplace source '${formatSourceForDisplay(source)}' is blocked by enterprise policy.`,
    )
  }
  const fs = getFsImplementation()
  const cacheDir = getMarketplacesCacheDir()
  const backend = asKnownMarketplacesStorage(storageV5)

  await fs.mkdir(cacheDir)

  let temporaryCachePath: string
  let marketplacePath: string
  let cleanupNeeded = false
  let declinedMarketplace: PluginMarketplace | undefined
  let settingsCatalogText: string | undefined

  const tempName = getCachePathForSource(source)

  try {
    switch (source.source) {
      case 'url': {
        temporaryCachePath = join(cacheDir, `${tempName}.json`)
        if (isHoverRestOn() && backend !== undefined) {
          const data = await fetchMarketplaceFromUrl(
            source.url,
            source.headers,
            onProgress,
            source,
            marketplaceName,
          )
          const catalogText = jsonStringify(data, null, 2)
          const published = await publishUrlMarketplaceCatalog(
            backend,
            source,
            catalogText,
            temporaryCachePath,
            cacheDir,
            onProgress,
          )
          if ('published' in published) {
            return published.published
          }
          cleanupNeeded = true
          safeCallProgress(onProgress, 'Saving marketplace to cache')
          await fs.mkdir(join(temporaryCachePath, '..'))
          writeFileSync_DEPRECATED(temporaryCachePath, catalogText, {
            encoding: 'utf-8',
            flush: true,
          })
          marketplacePath = temporaryCachePath
          declinedMarketplace = published.declined
          break
        }
        cleanupNeeded = true
        await cacheMarketplaceFromUrl(
          source.url,
          temporaryCachePath,
          source.headers,
          onProgress,
          source,
          marketplaceName,
        )
        marketplacePath = temporaryCachePath
        break
      }

      case 'github': {
        if (!isValidGitHubRepoSlug(source.repo)) {
          throw new Error(`Invalid GitHub repository slug: ${source.repo}`)
        }
        // Smart SSH/HTTPS selection: check if SSH is configured before trying it
        // This avoids waiting for timeout on SSH when it's not configured
        const sshUrl = `git@github.com:${source.repo}.git`
        const httpsUrl = `https://github.com/${source.repo}.git`
        temporaryCachePath = join(cacheDir, tempName)
        cleanupNeeded = true

        let lastError: Error | null = null

        // Official bZe — REMOTE or PLUGIN_PREFER_HTTPS forces HTTPS (no SSH).
        if (shouldPreferPluginHttpsOrRemote()) {
          safeCallProgress(onProgress, `Cloning via HTTPS: ${httpsUrl}`)
          try {
            await setMarketplaceGitOriginUrl(temporaryCachePath, httpsUrl)
            await cacheMarketplaceFromGit(
              httpsUrl,
              temporaryCachePath,
              source.ref,
              source.sparsePaths,
              onProgress,
              { skipLfs: source.skipLfs },
              backend,
            )
          } catch (err) {
            lastError = toError(err)
            logError(lastError)
          }
          if (lastError) {
            throw lastError
          }
          marketplacePath = await resolveMarketplaceManifestPathInCache(
            temporaryCachePath,
            source.path,
          )
          break
        }

        // Check if SSH should be bypassed in favor of HTTPS (non-Windows pre-clone)
        const sshProbe = createSshProbe()
        const useHttpsFirst = await shouldUseHttpsInsteadOfSsh(
          sshProbe,
          sshUrl,
          false,
        )
        const sshConfigured =
          !useHttpsFirst && (await isGitHubSshLikelyConfigured())

        if (sshConfigured) {
          // SSH looks good, try it first
          safeCallProgress(onProgress, `Cloning via SSH: ${sshUrl}`)
          try {
            await cacheMarketplaceFromGit(
              sshUrl,
              temporaryCachePath,
              source.ref,
              source.sparsePaths,
              onProgress,
              { skipLfs: source.skipLfs },
              backend,
            )
          } catch (err) {
            lastError = toError(err)

            // Log SSH failure for monitoring
            logError(lastError)

            // On Windows, if SSH failed with an auth/host-key error and git's
            // SSH config points directly at github.com, fall back to HTTPS.
            const winShouldFallback =
              isSshAuthError(lastError.message) &&
              (await shouldUseHttpsInsteadOfSsh(sshProbe, sshUrl, true))

            // SSH failed despite being configured, try HTTPS fallback
            safeCallProgress(
              onProgress,
              winShouldFallback
                ? `SSH not configured, cloning via HTTPS: ${httpsUrl}`
                : `SSH clone failed, retrying with HTTPS: ${httpsUrl}`,
            )

            logForDebugging(
              `SSH clone failed for ${source.repo} despite SSH being configured, falling back to HTTPS`,
              { level: 'info' },
            )

            // Clean up failed SSH attempt if it created anything
            await fs.rm(temporaryCachePath, { recursive: true, force: true })

            // Try HTTPS
            try {
              await cacheMarketplaceFromGit(
                httpsUrl,
                temporaryCachePath,
                source.ref,
                source.sparsePaths,
                onProgress,
                { skipLfs: source.skipLfs },
                backend,
              )
              lastError = null // Success!
            } catch (httpsErr) {
              // HTTPS also failed - use HTTPS error as the final error
              lastError = toError(httpsErr)

              // Log HTTPS failure for monitoring (both SSH and HTTPS failed)
              logError(lastError)
            }
          }
        } else {
          // SSH not configured, go straight to HTTPS
          safeCallProgress(
            onProgress,
            `SSH not configured, cloning via HTTPS: ${httpsUrl}`,
          )

          logForDebugging(
            `SSH not configured for GitHub, using HTTPS for ${source.repo}`,
            { level: 'info' },
          )

          try {
            await cacheMarketplaceFromGit(
              httpsUrl,
              temporaryCachePath,
              source.ref,
              source.sparsePaths,
              onProgress,
              { skipLfs: source.skipLfs },
              backend,
            )
          } catch (err) {
            lastError = toError(err)

            // Always try SSH as fallback for ANY HTTPS failure
            // Log HTTPS failure for monitoring
            logError(lastError)

            // HTTPS failed, try SSH as fallback
            safeCallProgress(
              onProgress,
              `HTTPS clone failed, retrying with SSH: ${sshUrl}`,
            )

            logForDebugging(
              `HTTPS clone failed for ${source.repo} (${lastError.message}), falling back to SSH`,
              { level: 'info' },
            )

            // Clean up failed HTTPS attempt if it created anything
            await fs.rm(temporaryCachePath, { recursive: true, force: true })

            // Try SSH
            try {
              await cacheMarketplaceFromGit(
                sshUrl,
                temporaryCachePath,
                source.ref,
                source.sparsePaths,
                onProgress,
                { skipLfs: source.skipLfs },
                backend,
              )
              lastError = null // Success!
            } catch (sshErr) {
              // SSH also failed - use SSH error as the final error
              lastError = toError(sshErr)

              // Log SSH failure for monitoring (both HTTPS and SSH failed)
              logError(lastError)
            }
          }
        }

        // If we still have an error, throw it
        if (lastError) {
          throw lastError
        }

        marketplacePath = await resolveMarketplaceManifestPathInCache(
          temporaryCachePath,
          source.path,
        )
        break
      }

      case 'git': {
        temporaryCachePath = join(cacheDir, tempName)
        cleanupNeeded = true
        await cacheMarketplaceFromGit(
          source.url,
          temporaryCachePath,
          source.ref,
          source.sparsePaths,
          onProgress,
          { skipLfs: source.skipLfs },
          backend,
        )
        marketplacePath = await resolveMarketplaceManifestPathInCache(
          temporaryCachePath,
          source.path,
        )
        break
      }

      case 'npm': {
        // TODO: Implement npm package support
        throw new Error('NPM marketplace sources not yet implemented')
      }

      case 'file': {
        // For local files, resolve paths relative to marketplace root directory
        // File sources point to .claude-plugin/marketplace.json, so the marketplace
        // root is two directories up (parent of .claude-plugin/)
        // Resolve to absolute so error messages show the actual path checked
        // (legacy known_marketplaces.json entries may have relative paths)
        const absPath = resolve(source.path)
        marketplacePath = absPath
        temporaryCachePath = dirname(dirname(absPath))
        cleanupNeeded = false
        break
      }

      case 'directory': {
        // For directories, look for .claude-plugin/marketplace.json
        // Resolve to absolute so error messages show the actual path checked
        // (legacy known_marketplaces.json entries may have relative paths)
        const absPath = resolve(source.path)
        marketplacePath = join(absPath, '.claude-plugin', 'marketplace.json')
        temporaryCachePath = absPath
        cleanupNeeded = false
        break
      }

      case 'settings': {
        // Inline manifest from settings.json — no fetch. Synthesize the
        // marketplace.json on disk so getMarketplaceCacheOnly reads it
        // like any other source. The plugins array already passed
        // PluginMarketplaceEntrySchema validation when settings were parsed;
        // the post-switch parseFileWithSchema re-validates the full
        // PluginMarketplaceSchema (catches schema drift between the two).
        //
        // Writing to source.name up front means the rename below is a no-op
        // (temporaryCachePath === finalCachePath). known_marketplaces.json
        // stores this source object including the plugins array, so
        // diffMarketplaces detects settings edits via isEqual — no special
        // dirty-tracking needed.
        temporaryCachePath = join(cacheDir, source.name)
        marketplacePath = join(
          temporaryCachePath,
          '.claude-plugin',
          'marketplace.json',
        )
        cleanupNeeded = false
        await fs.mkdir(dirname(marketplacePath))
        const manifestText = jsonStringify(
          {
            name: source.name,
            owner: source.owner ?? { name: 'settings' },
            plugins: source.plugins,
          },
          null,
          2,
        )
        const manifestKey =
          isHoverRestOn() && backend !== undefined
            ? marketplaceCacheFormKey(source.name, 'manifest')
            : null
        if (isHoverRestOn() && backend !== undefined && manifestKey !== null) {
          if (typeof backend.write !== 'function') {
            throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
              'Failed to write marketplace manifest: write is not available',
              'failed to write marketplace manifest (v5 backend error)',
            )
          }
          const written = await backend.write(manifestKey, manifestText, {
            publishDiscipline: 'inPlace',
          })
          if (!written.ok) {
            throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
              `Failed to write marketplace manifest: ${errorMessage(written.error)}`,
              'failed to write marketplace manifest (v5 backend error)',
            )
          }
          settingsCatalogText = manifestText
          break
        }
        await writeFile(marketplacePath, manifestText)
        break
      }

      default:
        throw new Error(`Unsupported marketplace source type`)
    }

    logForDebugging(`Reading marketplace from ${marketplacePath}`)
    const hostStorage =
      isHoverRestOn() &&
      (source.source === 'file' || source.source === 'directory')
        ? backend
        : undefined
    const treeKey =
      isHoverRestOn() &&
      backend !== undefined &&
      (source.source === 'github' || source.source === 'git')
        ? marketplaceJsonTreeKey(marketplacePath)
        : null
    let marketplace: PluginMarketplace
    try {
      if (declinedMarketplace) {
        marketplace = declinedMarketplace
      } else if (settingsCatalogText !== undefined) {
        marketplace = parseMarketplaceCatalogText(
          settingsCatalogText,
          marketplacePath,
        )
      } else if (hostStorage !== undefined) {
        marketplace = parseMarketplaceCatalogText(
          await readMarketplaceHostWorkspaceText(hostStorage, marketplacePath),
          marketplacePath,
        )
      } else if (backend !== undefined && treeKey !== null) {
        marketplace = parseMarketplaceCatalogText(
          await readMarketplaceTreeTextOrThrow(backend, treeKey),
          marketplacePath,
        )
      } else {
        marketplace = await parseMarketplaceCatalogFile(marketplacePath)
      }
    } catch (e) {
      if (isENOENT(e)) {
        throw new Error(`Marketplace file not found at ${marketplacePath}`)
      }
      throw new Error(
        `Failed to parse marketplace file at ${marketplacePath}: ${errorMessage(e)}`,
      )
    }
    const reservedName = validateOfficialNameSource(marketplace.name, source)
    if (reservedName) {
      throw new Error(reservedName)
    }
    logMarketplaceHeadersHelperAdvisories(
      marketplace,
      `marketplace headersHelper advisory (${marketplacePath})`,
    )

    // Now rename the cache path to use the marketplace's actual name
    const finalCachePath = join(cacheDir, marketplace.name)
    // Defense-in-depth: the schema rejects path separators, .., and . in marketplace.name,
    // but verify the computed path is a strict subdirectory of cacheDir before fs.rm.
    // A malicious marketplace.json with a crafted name must never cause us to rm outside
    // cacheDir, nor rm cacheDir itself (e.g. name "." → join normalizes to cacheDir).
    const resolvedFinal = resolve(finalCachePath)
    const resolvedCacheDir = resolve(cacheDir)
    if (!resolvedFinal.startsWith(resolvedCacheDir + sep)) {
      throw new Error(
        `Marketplace name '${marketplace.name}' resolves to a path outside the cache directory`,
      )
    }
    // Don't rename if it's a local file or directory, or already has the right name
    if (
      temporaryCachePath !== finalCachePath &&
      !isLocalMarketplaceSource(source)
    ) {
      let sameInode = false
      try {
        const [tempStat, finalStat] = await Promise.all([
          fs.stat(temporaryCachePath),
          fs.stat(finalCachePath),
        ])
        sameInode =
          tempStat.dev === finalStat.dev &&
          tempStat.ino === finalStat.ino &&
          tempStat.ino !== 0
      } catch {
        // dest missing or unreadable — fall through to rm+rename
      }
      if (sameInode) {
        temporaryCachePath = finalCachePath
        cleanupNeeded = false
      } else {
        try {
          try {
            onProgress?.('Cleaning up old marketplace cache…')
          } catch (callbackError) {
            logForDebugging(
              `Progress callback error: ${errorMessage(callbackError)}`,
              { level: 'warn' },
            )
          }
          // Official 2.1.332 #79, 2.1.333 #220 & #312: serialize concurrent
          // marketplace adds/updates on the same cache directory and retry
          // directory swaps on Windows transient file-lock errors (EPERM/EBUSY/EACCES).
          await withMarketplaceCacheLock(
            finalCachePath,
            () =>
              swapDirectoryWithRetry({
                fetchedPath: temporaryCachePath,
                finalPath: finalCachePath,
                renameFn: (src, dst) => fs.rename(src, dst),
                rmFn: (target, opts) => fs.rm(target, opts),
              }),
            {
              onWait: () => {
                try {
                  onProgress?.(
                    'This marketplace is already being downloaded. Waiting for that to finish…',
                  )
                } catch {
                  // ignore progress callback error
                }
              },
            },
          )
          temporaryCachePath = finalCachePath
          cleanupNeeded = false
        } catch (error) {
          if (error instanceof HeldMarketplaceError) {
            throw error
          }
          const errorMsg = errorMessage(error)
          throw new Error(
            `Failed to finalize marketplace cache. Please manually delete the directory at ${finalCachePath} if it exists and try again.\n\nTechnical details: ${errorMsg}`,
          )
        }
      }
    }

    return { marketplace, cachePath: temporaryCachePath }
  } catch (error) {
    // Clean up any temporary files/directories on error
    if (
      cleanupNeeded &&
      temporaryCachePath! &&
      !isLocalMarketplaceSource(source)
    ) {
      try {
        await fs.rm(temporaryCachePath!, { recursive: true, force: true })
      } catch (cleanupError) {
        logForDebugging(
          `Warning: Failed to clean up temporary marketplace cache at ${temporaryCachePath}: ${errorMessage(cleanupError)}`,
          { level: 'warn' },
        )
      }
    }
    throw error
  }
}

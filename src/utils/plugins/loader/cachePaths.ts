/**
 * Plugin cache path resolution, seed cache probing, recursive copy,
 * and atomic versioned cache staging.
 */

import { logForDebugging } from '../../debug.js'
import {
  errorMessage,
  getErrnoPath,
  isENOENT,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../../errors.js'
import { pathExists } from '../../file.js'
import { getFsImplementation } from '../../fsOperations.js'
import { isHoverRestOn } from '../../storageV5/hoverRestPin.js'
import {
  getPinnedCredentials,
  getPinnedStorageV5,
  type StorageV5,
} from '../../storageV5/index.js'
import {
  assertPluginCacheVersionParentReal,
  clearPluginCacheOccupant,
  decidePluginCacheServe,
  isPluginCacheStorageV5,
  pluginCacheHasPayload,
  type PluginCacheServeDecision,
  type PluginCacheVersionParentProbe,
  probePluginCacheVersionParent,
  publishStagedPluginCache,
  removePluginCacheStaging,
  stagePluginCachePath,
  sweepStalePluginCacheStaging,
} from '../pluginCacheStaging.js'
import {
  hasCommandPluginLinkFarm,
  isCommandPluginLinkMode,
  relinkCommandPluginLinkFarm,
} from '../pluginCommandSource.js'
import { getPluginsDirectory, getPluginSeedDirs } from '../pluginDirectories.js'
import { parsePluginIdentifier } from '../pluginIdentifier.js'
import { validatePathWithinBase } from '../pathGuard.js'
import { pluginVersionHasLiveUsers } from '../pluginInUseMarkers.js'
import type { PluginMarketplaceEntry } from '../schemas.js'
import {
  convertDirectoryToZipInPlace,
  isPluginZipCacheEnabled,
} from '../zipCache.js'
import { copyFile, readdir, realpath, rm, stat, symlink } from 'fs/promises'
import { dirname, join, relative, resolve, sep } from 'path'

/** densable O8 `s` bag. `linkFarm` is leftover eB hint; BLn gates on QU(source). */
type CopyPluginToVersionedCacheOptions = {
  linkFarm?: boolean
  forceOverwrite?: boolean
  storageV5?: StorageV5
  credentials?: unknown
}

/**
 * densable O8 call-site pin: `{storageV5: Be() ? handle : void 0, credentials}`.
 * Official default FromEnv factory is still qb (empty). Do not invent qF.
 */
export function copyPluginCacheOptionsFromPin(
  extra?: CopyPluginToVersionedCacheOptions,
): CopyPluginToVersionedCacheOptions {
  return {
    storageV5: isHoverRestOn() ? getPinnedStorageV5() : undefined,
    credentials: getPinnedCredentials(),
    ...extra,
  }
}

/**
 * Get the path where plugin cache is stored
 */
export function getPluginCachePath(): string {
  return join(getPluginsDirectory(), 'cache')
}

/**
 * Compute the versioned cache path under a specific base plugins directory.
 * Used to probe both primary and seed caches.
 *
 * @param baseDir - Base plugins directory (e.g. getPluginsDirectory() or seed dir)
 * @param pluginId - Plugin identifier in format "name@marketplace"
 * @param version - Version string (semver, git SHA, etc.)
 * @returns Absolute path to versioned plugin directory under baseDir
 */
function sanitizeCacheSegment(
  raw: string,
  allowDots: boolean,
  label: string,
): string {
  if (raw.includes('/') || raw.includes('\\') || raw.includes('\0')) {
    throw new Error(
      `Invalid ${label} for plugin cache path: path separators are not allowed`,
    )
  }
  const trimmed = raw.trim()
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
    throw new Error(
      `Invalid ${label} for plugin cache path: traversal sequence '..' is not allowed`,
    )
  }
  const cleaned = allowDots
    ? raw.replace(/[^a-zA-Z0-9\-_.]/g, '-')
    : raw.replace(/[^a-zA-Z0-9\-_]/g, '-')
  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned === '..' ||
    cleaned.includes('..')
  ) {
    throw new Error(
      `Invalid ${label} for plugin cache path: ${JSON.stringify(raw)}`,
    )
  }
  return cleaned
}

function getVersionedCachePathIn(
  baseDir: string,
  pluginId: string,
  version: string,
): string {
  const { name: pluginName, marketplace } = parsePluginIdentifier(pluginId)
  const sanitizedMarketplace = sanitizeCacheSegment(
    marketplace || 'unknown',
    false,
    'marketplace',
  )
  const sanitizedPlugin = sanitizeCacheSegment(
    pluginName || pluginId,
    false,
    'plugin',
  )
  const sanitizedVersion = sanitizeCacheSegment(version, true, 'version')
  const cacheRoot = join(baseDir, 'cache')
  const pluginDir = validatePathWithinBase(
    cacheRoot,
    join(sanitizedMarketplace, sanitizedPlugin),
  )
  return validatePathWithinBase(pluginDir, sanitizedVersion)
}

/**
 * Get versioned cache path for a plugin under the primary plugins directory.
 * Format: ~/.claude/plugins/cache/{marketplace}/{plugin}/{version}/
 *
 * @param pluginId - Plugin identifier in format "name@marketplace"
 * @param version - Version string (semver, git SHA, etc.)
 * @returns Absolute path to versioned plugin directory
 */
export function getVersionedCachePath(
  pluginId: string,
  version: string,
): string {
  return getVersionedCachePathIn(getPluginsDirectory(), pluginId, version)
}

/**
 * Get versioned ZIP cache path for a plugin.
 * This is the zip cache variant of getVersionedCachePath.
 */
export function getVersionedZipCachePath(
  pluginId: string,
  version: string,
): string {
  return `${getVersionedCachePath(pluginId, version)}.zip`
}

/**
 * Probe seed directories for a populated cache at this plugin version.
 * Seeds are checked in precedence order; first hit wins. Returns null if no
 * seed is configured or none contains a populated directory at this version.
 */
export async function probeSeedCache(
  pluginId: string,
  version: string,
): Promise<string | null> {
  for (const seedDir of getPluginSeedDirs()) {
    const seedPath = getVersionedCachePathIn(seedDir, pluginId, version)
    try {
      const entries = await readdir(seedPath)
      if (entries.length > 0) return seedPath
    } catch {
      // Try next seed
    }
  }
  return null
}

/**
 * When the computed version is 'unknown', probe seed/cache/<m>/<p>/ for an
 * actual version dir. Handles the first-boot chicken-and-egg where the
 * version can only be known after cloning, but seed already has the clone.
 *
 * Per seed, only matches when exactly one version exists (typical BYOC case).
 * Multiple versions within a single seed → ambiguous → try next seed.
 * Seeds are checked in precedence order; first match wins.
 */
export async function probeSeedCacheAnyVersion(
  pluginId: string,
): Promise<string | null> {
  for (const seedDir of getPluginSeedDirs()) {
    // The parent of the version dir — computed the same way as
    // getVersionedCachePathIn, just without the version component.
    const pluginDir = dirname(getVersionedCachePathIn(seedDir, pluginId, '_'))
    try {
      const versions = await readdir(pluginDir)
      if (versions.length !== 1) continue
      const versionDir = join(pluginDir, versions[0]!)
      const entries = await readdir(versionDir)
      if (entries.length > 0) return versionDir
    } catch {
      // Try next seed
    }
  }
  return null
}

/**
 * Official 2.1.334 (#542 / zt, q5r, y4o, Jen): enforce entry and byte disk-space
 * budgets when copying a plugin into cache so runaway trees / symlink amplification
 * are refused with an error instead of filling disk space.
 */
export const PLUGIN_COPY_BUDGET_DEFAULTS = {
  entries: 20_000,
  bytes: 536_870_912, // 512 MiB
} as const

export type PluginCopyBudget = {
  entries: number
  bytes: number
}

export class PluginCopyBudgetExceededError extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  constructor(
    message = 'Its links copy too many files. Its author must remove some',
  ) {
    super(message, 'plugin symlink copy budget exceeded')
    this.name = 'PluginCopyBudgetExceededError'
  }
}

export function createPluginCopyBudget(strict = true): PluginCopyBudget {
  const scale = strict ? 1 : 10
  return {
    entries: PLUGIN_COPY_BUDGET_DEFAULTS.entries * scale,
    bytes: PLUGIN_COPY_BUDGET_DEFAULTS.bytes * scale,
  }
}

function consumePluginCopyBudget(
  budget: PluginCopyBudget,
  entriesDelta: number,
  bytesDelta: number,
): void {
  budget.entries -= entriesDelta
  budget.bytes -= bytesDelta
  if (budget.entries < 0 || budget.bytes < 0) {
    throw new PluginCopyBudgetExceededError()
  }
}

/**
 * Recursively copy a directory, preserving intra-plugin relative symlinks
 * (including across sibling subdirectories) while dropping any symlink whose
 * resolved target escapes the top-level plugin root, and enforcing a disk-space
 * and entry-count budget (Official 2.1.334 #542).
 * Exported for testing purposes.
 */
export async function copyDir(
  src: string,
  dest: string,
  budget: PluginCopyBudget = createPluginCopyBudget(true),
): Promise<void> {
  let resolvedRootSrc: string
  try {
    resolvedRootSrc = await realpath(src)
  } catch {
    resolvedRootSrc = resolve(src)
  }
  await copyDirRecursive(src, dest, resolvedRootSrc, resolve(dest), budget)
}

async function copyDirRecursive(
  src: string,
  dest: string,
  resolvedRootSrc: string,
  rootDest: string,
  budget: PluginCopyBudget,
): Promise<void> {
  await getFsImplementation().mkdir(dest)

  const entries = await readdir(src, { withFileTypes: true })
  const rootPrefix = resolvedRootSrc.endsWith(sep)
    ? resolvedRootSrc
    : resolvedRootSrc + sep

  for (const entry of entries) {
    const srcPath = join(src, entry.name)
    const destPath = join(dest, entry.name)

    // Official 2.1.325 #2362: skip unsafe `.mcpb-cache` entries inside plugin
    // folders when loading/copying plugin trees.
    if (entry.name.toLowerCase().replace(/[. ]+$/, '') === '.mcpb-cache') {
      logForDebugging(
        `copyDir: skipping unsafe .mcpb-cache entry in plugin folder: ${srcPath}`,
      )
      continue
    }
    if (entry.isDirectory()) {
      consumePluginCopyBudget(budget, 1, 0)
      await copyDirRecursive(
        srcPath,
        destPath,
        resolvedRootSrc,
        rootDest,
        budget,
      )
    } else if (entry.isFile()) {
      const fileStat = await stat(srcPath)
      consumePluginCopyBudget(budget, 1, fileStat.size)
      await copyFile(srcPath, destPath)
    } else if (entry.isSymbolicLink()) {
      // Resolve the symlink to get the actual target path
      // This prevents circular symlinks when src and dest overlap (e.g., via symlink chains)
      let resolvedTarget: string
      try {
        resolvedTarget = await realpath(srcPath)
      } catch {
        // Official 2.1.325 #2362: skip broken/circular symlinks during plugin
        // loading instead of copying raw dangling targets into cache.
        logForDebugging(
          `copyDir: skipping broken or unreadable symlink in plugin folder: ${srcPath}`,
        )
        continue
      }

      // Check if target is within the top-level plugin root (preserves
      // intra-plugin sibling symlinks like `skills/a/ref.md -> ../../shared/ref.md`
      // while blocking any escape outside the plugin root).
      if (
        resolvedTarget.startsWith(rootPrefix) ||
        resolvedTarget === resolvedRootSrc
      ) {
        consumePluginCopyBudget(budget, 1, 0)
        const targetRelativeToRoot = relative(resolvedRootSrc, resolvedTarget)
        const destTargetPath = join(rootDest, targetRelativeToRoot)
        const relativeLinkPath = relative(dirname(destPath), destTargetPath)
        await symlink(relativeLinkPath, destPath)
      } else {
        // densable ER: skip symlink whose resolved target leaves the source
        // (containment) root — do not copy an absolute escape into the cache.
        logForDebugging(
          `copyDir: skipping symlink escaping containment root: ${srcPath} -> ${resolvedTarget}`,
        )
      }
    }
  }
}

/**
 * densable O8 @213278204 — copy plugin files to the versioned cache.
 *
 * Zip/dir dual path; in-use defer overwrite; remove superseded/incomplete;
 * seed; stage via r_n `${dest}.tmp~${hex8}` then kue rename when NT(storageV5).
 * Concurrent publish reuses dest ("was cached concurrently").
 *
 * Official QU/AFe/BLn: command+link dest with marker is already-linked;
 * else relink via `${dest}.linking-${pid}`. VFS GG/T0o main path inlined;
 * canServeSymlinkedVersionPath = versionPathIsTrustedForServe && versionDirHasPluginShapeMarkers && kq; FLn=Ut official list.
 */
export async function copyPluginToVersionedCache(
  sourcePath: string,
  pluginId: string,
  version: string,
  entry?: PluginMarketplaceEntry,
  marketplaceDir?: string,
  options?: CopyPluginToVersionedCacheOptions,
): Promise<string> {
  const zipCacheMode = isPluginZipCacheEnabled()
  const forceOverwrite = options?.forceOverwrite ?? false
  const storageV5 = options?.storageV5
  const useStorageV5 = isPluginCacheStorageV5(storageV5)
  const cachePath = getVersionedCachePath(pluginId, version)
  const zipPath = getVersionedZipCachePath(pluginId, version)
  const commandLink = isCommandPluginLinkMode(entry?.source)

  // densable O8 `m = u ? await GG(d) : "real"` — refuse a version path whose
  // parent escapes the cache root before anything else touches it.
  const parentProbe: PluginCacheVersionParentProbe = useStorageV5
    ? await probePluginCacheVersionParent(cachePath)
    : 'real'
  if (parentProbe === 'refused') {
    await assertPluginCacheVersionParentReal(
      cachePath,
      pluginId,
      version,
      'cache',
      'before reuse',
      parentProbe,
    )
  }

  // densable O8 `h = () => g ??= ...` — T0o memoized for the whole call.
  let serveDecision: Promise<PluginCacheServeDecision> | undefined
  const serve = (): Promise<PluginCacheServeDecision> =>
    (serveDecision ??=
      parentProbe === 'absent'
        ? Promise.resolve<PluginCacheServeDecision>('absent')
        : decidePluginCacheServe(cachePath, pluginId, version, commandLink))

  if (commandLink) {
    if (
      useStorageV5 ? (await serve()) !== 'absent' : await pathExists(cachePath)
    ) {
      const complete = useStorageV5
        ? (await serve()) === 'serve'
        : await hasCommandPluginLinkFarm(cachePath)
      if (!forceOverwrite && complete) {
        logForDebugging(
          `Plugin ${pluginId} version ${version} already cached at ${cachePath}`,
        )
        return cachePath
      }
      if (complete) {
        let inUse = false
        try {
          inUse = await pluginVersionHasLiveUsers(cachePath, {
            excludeSelf: true,
          })
        } catch {
          inUse = true
        }
        if (inUse) {
          logForDebugging(
            `Cache for ${pluginId} at ${cachePath} is in use by another session; deferring overwrite until it exits`,
          )
          return cachePath
        }
      }
      if (useStorageV5) {
        await assertPluginCacheVersionParentReal(
          cachePath,
          pluginId,
          version,
          'link',
          'during relink',
        )
      }
      if (
        !useStorageV5 ||
        (await clearPluginCacheOccupant(
          cachePath,
          pluginId,
          version,
          'link',
        )) === 'recurse'
      ) {
        logForDebugging(
          `Removing ${complete ? 'superseded' : 'incomplete'} cache directory for ${pluginId} at ${cachePath}`,
        )
        await rm(cachePath, { recursive: true, force: true })
      }
    }

    const seedPath = await probeSeedCache(pluginId, version)
    if (seedPath) {
      logForDebugging(
        `Using seed cache for ${pluginId}@${version} at ${seedPath}`,
      )
      return seedPath
    }

    await getFsImplementation().mkdir(dirname(cachePath))
    await relinkCommandPluginLinkFarm(sourcePath, cachePath)
    logForDebugging(`Successfully cached plugin ${pluginId} at ${cachePath}`)
    return cachePath
  }

  if (zipCacheMode) {
    if (await pathExists(zipPath)) {
      if (!forceOverwrite) {
        logForDebugging(
          `Plugin ${pluginId} version ${version} already cached at ${zipPath}`,
        )
        if (useStorageV5 && (await pathExists(cachePath))) {
          await Promise.all([
            sweepStalePluginCacheStaging(cachePath),
            sweepStalePluginCacheStaging(zipPath),
          ])
        }
        return zipPath
      }
      await rm(zipPath, { force: true })
    }
  } else if (
    useStorageV5 ? (await serve()) !== 'absent' : await pathExists(cachePath)
  ) {
    const complete = useStorageV5
      ? (await serve()) === 'serve'
      : await pluginCacheHasPayload(cachePath, {
          whenUnreadable: false,
        })
    if (!forceOverwrite && complete) {
      logForDebugging(
        `Plugin ${pluginId} version ${version} already cached at ${cachePath}`,
      )
      return cachePath
    }
    if (complete) {
      let inUse = false
      try {
        inUse = await pluginVersionHasLiveUsers(cachePath, {
          excludeSelf: true,
        })
      } catch {
        inUse = true
      }
      if (inUse) {
        logForDebugging(
          `Cache for ${pluginId} at ${cachePath} is in use by another session; deferring overwrite until it exits`,
        )
        return cachePath
      }
    }
    if (useStorageV5) {
      await assertPluginCacheVersionParentReal(
        cachePath,
        pluginId,
        version,
        'cache',
        'before overwrite',
      )
    }
    if (
      !useStorageV5 ||
      (await clearPluginCacheOccupant(cachePath, pluginId, version)) ===
        'recurse'
    ) {
      logForDebugging(
        `Removing ${complete ? 'superseded' : 'incomplete'} cache directory for ${pluginId} at ${cachePath}`,
      )
      await rm(cachePath, { recursive: true, force: true })
    }
  }

  const seedPath = await probeSeedCache(pluginId, version)
  if (seedPath) {
    logForDebugging(
      `Using seed cache for ${pluginId}@${version} at ${seedPath}`,
    )
    return seedPath
  }

  await getFsImplementation().mkdir(dirname(cachePath))

  const stagingPath = useStorageV5 ? stagePluginCachePath(cachePath) : cachePath
  let published = false
  let usedConcurrent = false
  try {
    if (entry && typeof entry.source === 'string' && marketplaceDir) {
      const sourceDir = validatePathWithinBase(marketplaceDir, entry.source)
      logForDebugging(
        `Copying source directory ${entry.source} for plugin ${pluginId}`,
      )
      try {
        await copyDir(sourceDir, stagingPath)
      } catch (e: unknown) {
        if (isENOENT(e) && getErrnoPath(e) === sourceDir) {
          throw new Error(
            `Plugin source directory not found: ${sourceDir} (from entry.source: ${entry.source})`,
          )
        }
        throw e
      }
    } else {
      logForDebugging(
        `Copying plugin ${pluginId} to versioned cache (fallback to full copy)`,
      )
      await copyDir(sourcePath, stagingPath)
    }

    await rm(join(stagingPath, '.git'), { recursive: true, force: true })

    const cacheEntries = await readdir(stagingPath)
    if (cacheEntries.length === 0) {
      throw new Error(
        `Failed to copy plugin ${pluginId} to versioned cache: destination is empty after copy`,
      )
    }

    if (useStorageV5 && !zipCacheMode) {
      try {
        await publishStagedPluginCache(stagingPath, cachePath)
        published = true
      } catch (error) {
        if (await pluginCacheHasPayload(cachePath, { whenUnreadable: false })) {
          logForDebugging(
            `Plugin ${pluginId} version ${version} was cached concurrently at ${cachePath}; using it (${errorMessage(error)})`,
          )
          usedConcurrent = true
        } else {
          throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
            `Could not publish ${pluginId} ${version} into the plugin cache (${errorMessage(error)}); retry the load or the install.`,
            'plugin cache staged publish could not complete',
          )
        }
      }
    } else {
      published = true
    }
  } finally {
    if (useStorageV5 && !published && !usedConcurrent) {
      await removePluginCacheStaging(stagingPath)
    }
  }

  if (usedConcurrent) {
    return cachePath
  }

  const materialized = useStorageV5 && !zipCacheMode ? cachePath : stagingPath

  if (zipCacheMode) {
    // densable O8 zip arm: convert after staging publish latch. Always clear
    // the `.tmp~` tree when storageV5 (success or convert throw) — published
    // was set true above so the outer finally will not.
    try {
      await convertDirectoryToZipInPlace(materialized, zipPath)
    } finally {
      if (useStorageV5 && stagingPath !== cachePath) {
        await removePluginCacheStaging(stagingPath)
      }
    }
    logForDebugging(
      `Successfully cached plugin ${pluginId} as ZIP at ${zipPath}`,
    )
    return zipPath
  }

  logForDebugging(`Successfully cached plugin ${pluginId} at ${cachePath}`)
  return cachePath
}

/**
 * Plugin source acquisition and caching (npm, git, GitHub, git-subdir,
 * archive, command, and local sources).
 */

import type { PluginManifest } from '../../../types/plugin.js'
import { logForDebugging } from '../../debug.js'
import { errorMessage, isENOENT } from '../../errors.js'
import {
  execFileNoThrow,
  execFileNoThrowWithCwd,
} from '../../execFileNoThrow.js'
import { pathExists } from '../../file.js'
import { getFsImplementation } from '../../fsOperations.js'
import { gitExe } from '../../git.js'
import { stripBOM } from '../../jsonRead.js'
import { githubRepoGitUrl } from '../../residualMoreEnvGates.js'
import { jsonParse, jsonStringify } from '../../slowOperations.js'
import { classifyFetchError, logPluginFetch } from '../fetchTelemetry.js'
import { checkGitAvailable } from '../gitAvailability.js'
import {
  buildSparseCheckoutCommands,
  GIT_LONGPATHS_ARGS,
  isGitSparseConeSetSupported,
  parseGitVersionTuple,
  verifySubmoduleShaPins,
} from '../marketplace/gitSubmodules.js'
import { installFromArchive, isSameOrigin } from '../pluginArchive.js'
import {
  type CommandSourceConsent,
  installCommandPluginSource,
} from '../pluginCommandSource.js'
import { getPluginsDirectory } from '../pluginDirectories.js'
import { validatePathWithinBase } from '../pathGuard.js'
import type {
  MarketplaceSource,
  PluginMarketplaceEntry,
  PluginSource,
} from '../schemas.js'
import { readFile, rename, rm } from 'fs/promises'
import { join } from 'path'
import { copyDir, getPluginCachePath } from './cachePaths.js'
import { parsePluginManifestLenient } from './manifest.js'

/**
 * Validate a git URL using Node.js URL parsing
 */
function validateGitUrl(url: string): string {
  try {
    const parsed = new URL(url)
    if (!['https:', 'http:', 'file:'].includes(parsed.protocol)) {
      if (!/^git@[a-zA-Z0-9.-]+:/.test(url)) {
        throw new Error(
          `Invalid git URL protocol: ${parsed.protocol}. Only HTTPS, HTTP, file:// and SSH (git@) URLs are supported.`,
        )
      }
    }
    return url
  } catch {
    if (/^git@[a-zA-Z0-9.-]+:/.test(url)) {
      return url
    }
    throw new Error(`Invalid git URL: ${url}`)
  }
}

/**
 * Install a plugin from npm using a global cache
 */
async function installFromNpm(
  packageName: string,
  targetPath: string,
  options: { registry?: string; version?: string } = {},
): Promise<void> {
  const npmCachePath = join(getPluginsDirectory(), 'npm-cache')

  await getFsImplementation().mkdir(npmCachePath)

  const packageSpec = options.version
    ? `${packageName}@${options.version}`
    : packageName
  const packagePath = join(npmCachePath, 'node_modules', packageName)
  const needsInstall = !(await pathExists(packagePath))

  if (needsInstall) {
    logForDebugging(`Installing npm package ${packageSpec} to cache`)
    const args = ['install', packageSpec, '--prefix', npmCachePath]
    if (options.registry) {
      args.push('--registry', options.registry)
    }
    const result = await execFileNoThrow('npm', args, { useCwd: false })

    if (result.code !== 0) {
      throw new Error(`Failed to install npm package: ${result.stderr}`)
    }
  }

  await copyDir(packagePath, targetPath)
  logForDebugging(
    `Copied npm package ${packageName} from cache to ${targetPath}`,
  )
}

/**
 * Clone a git repository
 *
 * @param gitUrl - The git URL to clone
 * @param targetPath - Where to clone the repository
 * @param ref - Optional branch or tag to checkout
 * @param sha - Optional specific commit SHA to checkout
 */
async function gitClone(
  gitUrl: string,
  targetPath: string,
  ref?: string,
  sha?: string,
): Promise<void> {
  // Use --recurse-submodules to initialize submodules
  // Always start with shallow clone for efficiency
  // Official 2.1.323 #2050: enable core.longpaths=true for Windows long paths.
  const args = [
    ...GIT_LONGPATHS_ARGS,
    'clone',
    '--depth',
    '1',
    '--recurse-submodules',
    '--shallow-submodules',
  ]

  // Add --branch flag for specific ref (works for both branches and tags)
  if (ref) {
    args.push('--branch', ref)
  }

  // If sha is specified, use --no-checkout since we'll checkout the SHA separately
  if (sha) {
    args.push('--no-checkout')
  }

  args.push(gitUrl, targetPath)

  const cloneStarted = performance.now()
  const cloneResult = await execFileNoThrow(gitExe(), args)

  if (cloneResult.code !== 0) {
    logPluginFetch(
      'plugin_clone',
      gitUrl,
      'failure',
      performance.now() - cloneStarted,
      classifyFetchError(cloneResult.stderr),
    )
    throw new Error(`Failed to clone repository: ${cloneResult.stderr}`)
  }

  // If sha is specified, fetch and checkout that specific commit
  if (sha) {
    // Try shallow fetch of the specific SHA first (most efficient)
    const shallowFetchResult = await execFileNoThrowWithCwd(
      gitExe(),
      ['fetch', '--depth', '1', 'origin', sha],
      { cwd: targetPath },
    )

    if (shallowFetchResult.code !== 0) {
      // Some servers don't support fetching arbitrary SHAs
      // Fall back to unshallow fetch to get full history
      logForDebugging(
        `Shallow fetch of SHA ${sha} failed, falling back to unshallow fetch`,
      )
      const unshallowResult = await execFileNoThrowWithCwd(
        gitExe(),
        ['fetch', '--unshallow'],
        { cwd: targetPath },
      )

      if (unshallowResult.code !== 0) {
        logPluginFetch(
          'plugin_clone',
          gitUrl,
          'failure',
          performance.now() - cloneStarted,
          classifyFetchError(unshallowResult.stderr),
        )
        throw new Error(
          `Failed to fetch commit ${sha}: ${unshallowResult.stderr}`,
        )
      }
    }

    // Checkout the specific commit
    const checkoutResult = await execFileNoThrowWithCwd(
      gitExe(),
      ['checkout', sha],
      { cwd: targetPath },
    )

    if (checkoutResult.code !== 0) {
      logPluginFetch(
        'plugin_clone',
        gitUrl,
        'failure',
        performance.now() - cloneStarted,
        classifyFetchError(checkoutResult.stderr),
      )
      throw new Error(
        `Failed to checkout commit ${sha}: ${checkoutResult.stderr}`,
      )
    }
  }

  // Official 2.1.323 #2185: verify every initialized submodule matches the
  // commit recorded by its parent repository.
  const submodulePinFailure = await verifySubmoduleShaPins(targetPath)
  if (submodulePinFailure !== undefined) {
    logPluginFetch(
      'plugin_clone',
      gitUrl,
      'failure',
      performance.now() - cloneStarted,
      submodulePinFailure.errorKind,
    )
    throw new Error(submodulePinFailure.message)
  }

  // Fire success only after ALL network ops (clone + optional SHA fetch)
  // complete — same telemetry-scope discipline as mcpb and marketplace_url.
  logPluginFetch(
    'plugin_clone',
    gitUrl,
    'success',
    performance.now() - cloneStarted,
  )
}

/**
 * Install a plugin from a git URL
 */
async function installFromGit(
  gitUrl: string,
  targetPath: string,
  ref?: string,
  sha?: string,
): Promise<void> {
  const safeUrl = validateGitUrl(gitUrl)
  await gitClone(safeUrl, targetPath, ref, sha)
  const refMessage = ref ? ` (ref: ${ref})` : ''
  logForDebugging(
    `Cloned repository from ${safeUrl}${refMessage} to ${targetPath}`,
  )
}

/**
 * Install a plugin from GitHub
 */
async function installFromGitHub(
  repo: string,
  targetPath: string,
  ref?: string,
  sha?: string,
): Promise<void> {
  if (!/^[a-zA-Z0-9-_.]+\/[a-zA-Z0-9-_.]+$/.test(repo)) {
    throw new Error(
      `Invalid GitHub repository format: ${repo}. Expected format: owner/repo`,
    )
  }
  // Official OPs/bZe — HTTPS when REMOTE or PLUGIN_PREFER_HTTPS; else SSH.
  const gitUrl = githubRepoGitUrl(repo)
  return installFromGit(gitUrl, targetPath, ref, sha)
}

/**
 * Resolve a git-subdir `url` field to a clonable git URL.
 * Accepts GitHub owner/repo shorthand (converted to ssh or https depending on
 * CLAUDE_CODE_REMOTE) or any URL that passes validateGitUrl (https, http,
 * file, git@ ssh).
 */
function resolveGitSubdirUrl(url: string): string {
  if (/^[a-zA-Z0-9-_.]+\/[a-zA-Z0-9-_.]+$/.test(url)) {
    // Official OPs/bZe densable
    return githubRepoGitUrl(url)
  }
  return validateGitUrl(url)
}

/**
 * Install a plugin from a subdirectory of a git repository.
 *
 * Uses partial clone (--filter=tree:0) + sparse-checkout so only the tree
 * objects along the path and the blobs under it are downloaded. For large
 * monorepos this is dramatically cheaper than a full clone — the tree objects
 * for a million-file repo can be hundreds of MB, all avoided here.
 *
 * Sequence:
 * 1. clone --depth 1 --filter=tree:0 --no-checkout [--branch ref]
 * 2. sparse-checkout set --cone -- <path>
 * 3. If sha: fetch --depth 1 origin <sha> (fallback: --unshallow), then
 *    checkout <sha>. The partial-clone filter is stored in remote config so
 *    subsequent fetches respect it; --unshallow gets all commits but trees
 *    and blobs remain lazy.
 *    If no sha: checkout HEAD (points to ref if --branch was used).
 * 4. Move <cloneDir>/<path> to targetPath and discard the clone.
 *
 * The clone is ephemeral — it goes into a sibling temp directory and is
 * removed after the subdir is extracted. targetPath ends up containing only
 * the plugin files with no .git directory.
 */
async function installFromGitSubdir(
  url: string,
  targetPath: string,
  subdirPath: string,
  ref?: string,
  sha?: string,
): Promise<string | undefined> {
  if (!(await checkGitAvailable())) {
    throw new Error(
      'git-subdir plugin source requires git to be installed and on PATH. ' +
        'Install git (version 2.25 or later for sparse-checkout cone mode) and try again.',
    )
  }

  const gitUrl = resolveGitSubdirUrl(url)
  // Clone into a sibling temp dir (same filesystem → rename works, no EXDEV).
  const cloneDir = `${targetPath}.clone`

  const cloneArgs = [
    ...GIT_LONGPATHS_ARGS,
    'clone',
    '--depth',
    '1',
    '--filter=tree:0',
    '--no-checkout',
  ]
  if (ref) {
    cloneArgs.push('--branch', ref)
  }
  cloneArgs.push(gitUrl, cloneDir)

  const cloneResult = await execFileNoThrow(gitExe(), cloneArgs)
  if (cloneResult.code !== 0) {
    throw new Error(
      `Failed to clone repository for git-subdir source: ${cloneResult.stderr}`,
    )
  }

  try {
    // Official 2.1.325 #2310: support git < 2.35 (e.g. git 2.34) sparse-checkout
    // cone mode while preserving repository root files.
    const gitVer = await execFileNoThrowWithCwd(gitExe(), ['--version'], {
      cwd: cloneDir,
    })
    const supportsConeSet =
      gitVer.code === 0 &&
      isGitSparseConeSetSupported(parseGitVersionTuple(gitVer.stdout))
    for (const sparseArgs of buildSparseCheckoutCommands(
      [subdirPath],
      supportsConeSet,
    )) {
      const sparseResult = await execFileNoThrowWithCwd(gitExe(), sparseArgs, {
        cwd: cloneDir,
      })
      if (sparseResult.code !== 0) {
        throw new Error(
          `git sparse-checkout set failed (git >= 2.25 required for cone mode): ${sparseResult.stderr}`,
        )
      }
    }

    // Capture the resolved commit SHA before discarding the clone. The
    // extracted subdir has no .git, so the caller can't rev-parse it later.
    // If the source specified a full 40-char sha we already know it; otherwise
    // read HEAD (which points to ref's tip after --branch, or the remote
    // default branch if no ref was given).
    let resolvedSha: string | undefined

    if (sha) {
      const fetchSha = await execFileNoThrowWithCwd(
        gitExe(),
        ['fetch', '--depth', '1', 'origin', sha],
        { cwd: cloneDir },
      )
      if (fetchSha.code !== 0) {
        logForDebugging(
          `Shallow fetch of SHA ${sha} failed for git-subdir, falling back to unshallow fetch`,
        )
        const unshallow = await execFileNoThrowWithCwd(
          gitExe(),
          ['fetch', '--unshallow'],
          { cwd: cloneDir },
        )
        if (unshallow.code !== 0) {
          throw new Error(`Failed to fetch commit ${sha}: ${unshallow.stderr}`)
        }
      }
      const checkout = await execFileNoThrowWithCwd(
        gitExe(),
        ['checkout', sha],
        { cwd: cloneDir },
      )
      if (checkout.code !== 0) {
        throw new Error(`Failed to checkout commit ${sha}: ${checkout.stderr}`)
      }
      resolvedSha = sha
    } else {
      // checkout HEAD materializes the working tree (this is where blobs are
      // lazy-fetched — the slow, network-bound step). It doesn't move HEAD;
      // --branch at clone time already positioned it. rev-parse HEAD is a
      // purely read-only ref lookup (no index lock), so it runs safely in
      // parallel with checkout and we avoid waiting on the network for it.
      const [checkout, revParse] = await Promise.all([
        execFileNoThrowWithCwd(gitExe(), ['checkout', 'HEAD'], {
          cwd: cloneDir,
        }),
        execFileNoThrowWithCwd(gitExe(), ['rev-parse', 'HEAD'], {
          cwd: cloneDir,
        }),
      ])
      if (checkout.code !== 0) {
        throw new Error(
          `git checkout after sparse-checkout failed: ${checkout.stderr}`,
        )
      }
      if (revParse.code === 0) {
        resolvedSha = revParse.stdout.trim()
      }
    }

    // Path traversal guard: resolve+verify the subdir stays inside cloneDir
    // before moving it out. rename ENOENT is wrapped with a friendlier
    // message that references the source path, not internal temp dirs.
    const resolvedSubdir = validatePathWithinBase(cloneDir, subdirPath)
    try {
      await rename(resolvedSubdir, targetPath)
    } catch (e: unknown) {
      if (isENOENT(e)) {
        throw new Error(
          `Subdirectory '${subdirPath}' not found in repository ${gitUrl}${ref ? ` (ref: ${ref})` : ''}. ` +
            'Check that the path is correct and exists at the specified ref/sha.',
        )
      }
      throw e
    }

    const refMsg = ref ? ` ref=${ref}` : ''
    const shaMsg = resolvedSha ? ` sha=${resolvedSha}` : ''
    logForDebugging(
      `Extracted subdir ${subdirPath} from ${gitUrl}${refMsg}${shaMsg} to ${targetPath}`,
    )
    return resolvedSha
  } finally {
    await rm(cloneDir, { recursive: true, force: true })
  }
}

/**
 * Install a plugin from a local path
 */
async function installFromLocal(
  sourcePath: string,
  targetPath: string,
): Promise<void> {
  if (!(await pathExists(sourcePath))) {
    throw new Error(`Source path does not exist: ${sourcePath}`)
  }

  await copyDir(sourcePath, targetPath)

  const gitPath = join(targetPath, '.git')
  await rm(gitPath, { recursive: true, force: true })
}

/**
 * Generate a temporary cache name for a plugin
 */
export function generateTemporaryCacheNameForPlugin(
  source: PluginSource,
): string {
  const timestamp = Date.now()
  const random = Math.random().toString(36).substring(2, 8)

  let prefix: string

  if (typeof source === 'string') {
    prefix = 'local'
  } else {
    switch (source.source) {
      case 'npm':
        prefix = 'npm'
        break
      case 'pip':
        prefix = 'pip'
        break
      case 'github':
        prefix = 'github'
        break
      case 'url':
        prefix = 'git'
        break
      case 'git-subdir':
        prefix = 'subdir'
        break
      case 'archive':
        prefix = 'archive'
        break
      case 'command':
        // densable 2.1.229 #4
        prefix = 'command'
        break
      default:
        prefix = 'unknown'
    }
  }

  return `temp_${prefix}_${timestamp}_${random}`
}

/**
 * Cache a plugin from an external source
 */
export async function cachePlugin(
  source: PluginSource,
  options?: {
    manifest?: PluginManifest
    /**
     * densable archive auth: marketplace url-source headers forwarded when
     * archive URL shares the marketplace origin (installFromArchive policy).
     */
    marketplaceHeaders?: Record<string, string>
    marketplaceUrl?: string
    /**
     * densable 2.1.229 #4 / Oxd `n` — command-source consent (d6_).
     * Required for `source: "command"` installs; without matching consent
     * the command is not run.
     */
    commandSourceConsent?: CommandSourceConsent
    /**
     * densable 2.1.238 — when true, catalog entry headersHelper may run
     * (install/update only). Browse/load paths leave this unset/false.
     */
    runEntryHelper?: boolean
    /** Plugin id name (before @) for entry helper env / errors. */
    pluginName?: string
    marketplaceName?: string
    marketplaceSource?: MarketplaceSource
    operatorAuthored?: boolean
    /** SEA `P5r` `trustedSettingsEntryAuth` from `Ryt`. */
    trustedSettingsEntryAuth?: import('../marketplaceHeadersHelper.js').TrustedSettingsEntryAuth
  },
): Promise<{
  path: string
  manifest: PluginManifest
  gitCommitSha?: string
  /** densable Oxd producer directory for command sources */
  producerPath?: string
  /** Official 2.1.323 #2044 & #2189: stderr printed on exit 0 by a command source */
  commandStderr?: string
}> {
  const cachePath = getPluginCachePath()

  await getFsImplementation().mkdir(cachePath)

  const tempName = generateTemporaryCacheNameForPlugin(source)
  const tempPath = join(cachePath, tempName)

  let shouldCleanup = false
  let gitCommitSha: string | undefined
  let producerPath: string | undefined
  let commandStderr: string | undefined

  try {
    logForDebugging(
      `Caching plugin from source: ${jsonStringify(source)} to temporary path ${tempPath}`,
    )

    shouldCleanup = true

    if (typeof source === 'string') {
      await installFromLocal(source, tempPath)
    } else {
      switch (source.source) {
        case 'npm':
          await installFromNpm(source.package, tempPath, {
            registry: source.registry,
            version: source.version,
          })
          break
        case 'github':
          await installFromGitHub(source.repo, tempPath, source.ref, source.sha)
          break
        case 'url':
          await installFromGit(source.url, tempPath, source.ref, source.sha)
          break
        case 'git-subdir':
          gitCommitSha = await installFromGitSubdir(
            source.url,
            tempPath,
            source.path,
            source.ref,
            source.sha,
          )
          break
        case 'archive': {
          // densable Sny — contentSha256 occupies the gitCommitSha slot so
          // calculatePluginVersion can form the 12-char archive version id.
          // SEA P5r: DNt overlay → J8p on overlay entry → same-origin `_5n` → G4S.
          let archiveHeaders = options?.marketplaceHeaders
          // densable mqS n.url: marketplace-only bags compare against marketplace
          // origin; P5r bags stamp the archive URL so entry headers survive
          // when marketplaceUrl is undefined (github / non-url source).
          let headerOriginUrl = options?.marketplaceUrl
          const entryManifest = options?.manifest as
            | PluginMarketplaceEntry
            | undefined
          const archiveUrl = source.url
          const marketplaceSource = options?.marketplaceSource
          const marketplaceUrl = options?.marketplaceUrl
          const helperMod = await import('../marketplaceHeadersHelper.js')
          const pluginName =
            options?.pluginName ??
            (typeof entryManifest?.name === 'string'
              ? entryManifest.name
              : 'plugin')
          const overlay = helperMod.overlayTrustedSettingsEntryAuth({
            entry: entryManifest ?? {
              headers: undefined,
              headersHelper: undefined,
              source,
            },
            archiveUrl,
            marketplaceSource,
            trustedSettingsEntryAuth:
              options?.trustedSettingsEntryAuth !== undefined
                ? options.trustedSettingsEntryAuth
                : helperMod.lookupTrustedSettingsEntryAuth(
                    options?.marketplaceName,
                    pluginName,
                  ),
          })
          const overlayHasHelper = helperMod.entryDeclaresHeadersHelper(
            overlay.entry,
          )
          const overlayHasStaticOrHelper = Boolean(
            overlay.entry.headers || overlay.entry.headersHelper,
          )
          const marketplaceIsUrl =
            marketplaceSource !== undefined &&
            marketplaceSource.source === 'url'
          const needsP5rMint =
            marketplaceIsUrl &&
            typeof marketplaceUrl === 'string' &&
            isSameOrigin(marketplaceUrl, archiveUrl)

          if (overlayHasHelper || needsP5rMint || overlayHasStaticOrHelper) {
            if (overlayHasHelper) {
              helperMod.assertEntryHeadersHelperMayRun(overlay.entry, {
                pluginName,
                runEntryHelper: options?.runEntryHelper === true,
                requireInlinedManifest: overlay.requireInlinedManifest,
                marketplaceSource,
                marketplaceName: options?.marketplaceName,
              })
            }

            let mintedMarketplace: Record<string, string> | undefined
            if (needsP5rMint && marketplaceSource?.source === 'url') {
              mintedMarketplace = await helperMod.resolveUrlMarketplaceHeaders(
                marketplaceSource,
                { marketplaceName: options?.marketplaceName },
              )
            }

            if (overlayHasStaticOrHelper) {
              archiveHeaders = await helperMod.resolvePluginArchiveHeaders(
                overlay.entry,
                {
                  pluginName,
                  archiveUrl,
                  runEntryHelper: options?.runEntryHelper === true,
                  operatorAuthored: overlay.operatorAuthored,
                  requireInlinedManifest: overlay.requireInlinedManifest,
                  marketplaceSource,
                  marketplaceName: options?.marketplaceName,
                  marketplaceHeaders:
                    mintedMarketplace ?? options?.marketplaceHeaders,
                  marketplaceUrl,
                },
              )
              headerOriginUrl = archiveUrl
            } else if (
              mintedMarketplace &&
              Object.keys(mintedMarketplace).length > 0
            ) {
              archiveHeaders = mintedMarketplace
              headerOriginUrl = archiveUrl
            }
          }
          gitCommitSha = await installFromArchive(
            { url: source.url, sha256: source.sha256 },
            tempPath,
            archiveHeaders,
            headerOriginUrl,
          )
          break
        }
        case 'command': {
          // densable 2.1.229 #4 Oxd — run marketplace command → copy/link into
          // temp cache. contentSha256 occupies gitCommitSha like archive.
          const installed = await installCommandPluginSource(source, tempPath, {
            consent: options?.commandSourceConsent,
            copyDir,
          })
          gitCommitSha = installed.contentSha256
          producerPath = installed.producerDirectory
          commandStderr = installed.commandStderr
          break
        }
        case 'pip':
          throw new Error('Python package plugins are not yet supported')
        default:
          throw new Error(`Unsupported plugin source type`)
      }
    }
  } catch (error) {
    if (shouldCleanup && (await pathExists(tempPath))) {
      logForDebugging(`Cleaning up failed installation at ${tempPath}`)
      try {
        await rm(tempPath, { recursive: true, force: true })
      } catch (cleanupError) {
        logForDebugging(`Failed to clean up installation: ${cleanupError}`, {
          level: 'error',
        })
      }
    }
    throw error
  }

  const manifestPath = join(tempPath, '.claude-plugin', 'plugin.json')
  const legacyManifestPath = join(tempPath, 'plugin.json')
  let manifest: PluginManifest

  if (await pathExists(manifestPath)) {
    try {
      const content = await readFile(manifestPath, { encoding: 'utf-8' })
      const parsed = jsonParse(stripBOM(content))
      const result = parsePluginManifestLenient(parsed)

      if (result.ok) {
        manifest = result.manifest
      } else {
        // Manifest exists but is invalid - throw error
        const errors = result.errors.join(', ')

        logForDebugging(`Invalid manifest at ${manifestPath}: ${errors}`, {
          level: 'error',
        })

        throw new Error(
          `Plugin has an invalid manifest file at ${manifestPath}. Validation errors: ${errors}`,
        )
      }
    } catch (error) {
      // Check if this is a validation error we just threw
      if (
        error instanceof Error &&
        error.message.includes('invalid manifest file')
      ) {
        throw error
      }

      // JSON parse error
      const errorMsg = errorMessage(error)
      logForDebugging(
        `Failed to parse manifest at ${manifestPath}: ${errorMsg}`,
        {
          level: 'error',
        },
      )

      throw new Error(
        `Plugin has a corrupt manifest file at ${manifestPath}. JSON parse error: ${errorMsg}`,
      )
    }
  } else if (await pathExists(legacyManifestPath)) {
    try {
      const content = await readFile(legacyManifestPath, {
        encoding: 'utf-8',
      })
      const parsed = jsonParse(stripBOM(content))
      const result = parsePluginManifestLenient(parsed)

      if (result.ok) {
        manifest = result.manifest
      } else {
        // Manifest exists but is invalid - throw error
        const errors = result.errors.join(', ')

        logForDebugging(
          `Invalid legacy manifest at ${legacyManifestPath}: ${errors}`,
          { level: 'error' },
        )

        throw new Error(
          `Plugin has an invalid manifest file at ${legacyManifestPath}. Validation errors: ${errors}`,
        )
      }
    } catch (error) {
      // Check if this is a validation error we just threw
      if (
        error instanceof Error &&
        error.message.includes('invalid manifest file')
      ) {
        throw error
      }

      // JSON parse error
      const errorMsg = errorMessage(error)
      logForDebugging(
        `Failed to parse legacy manifest at ${legacyManifestPath}: ${errorMsg}`,
        {
          level: 'error',
        },
      )

      throw new Error(
        `Plugin has a corrupt manifest file at ${legacyManifestPath}. JSON parse error: ${errorMsg}`,
      )
    }
  } else {
    manifest = options?.manifest || {
      name: tempName,
      description: `Plugin cached from ${typeof source === 'string' ? source : source.source}`,
    }
  }

  const finalName = manifest.name.replace(/[^a-zA-Z0-9-_]/g, '-')
  const finalPath = join(cachePath, finalName)

  if (await pathExists(finalPath)) {
    logForDebugging(`Removing old cached version at ${finalPath}`)
    await rm(finalPath, { recursive: true, force: true })
  }

  await rename(tempPath, finalPath)

  logForDebugging(`Successfully cached plugin ${manifest.name} to ${finalPath}`)

  return {
    path: finalPath,
    manifest,
    ...(gitCommitSha && { gitCommitSha }),
    ...(producerPath !== undefined && { producerPath }),
    ...(commandStderr !== undefined && { commandStderr }),
  }
}

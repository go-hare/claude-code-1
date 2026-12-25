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
  getPluginGitTimeoutMs,
  GIT_HARDENED_CONFIG_ARGS,
  GIT_LONGPATHS_ARGS,
  GIT_NO_FILE_PROTOCOL_ARGS,
  GIT_NO_PROMPT_ENV,
  isGitSparseConeSetSupported,
  parseGitVersionTuple,
  validateGitRefArg,
  validateGitShaArg,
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
import { createHash } from 'crypto'
import { lstat, readFile, realpath, rename, rm } from 'fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'path'
import * as semver from 'semver'
import { isBlockedHostnameOrIp } from '../../hooks/ssrfGuard.js'
import { copyDir, getPluginCachePath } from './cachePaths.js'
import { parsePluginManifestLenient } from './manifest.js'

const SCP_GIT_URL_RE = /^git@[a-zA-Z0-9.-]+:(?!-)(?!.*[\0\r\n\t ]).+$/

/**
 * Validate a git URL using Node.js URL parsing.
 * Disallows `file://` and leading `-` (option injection) to prevent local file
 * disclosure and git flag injection.
 */
export function validateGitUrl(url: string): string {
  const trimmed = url.trim()
  if (
    !trimmed ||
    trimmed !== url ||
    trimmed.startsWith('-') ||
    /[\0\r\n\t ]/.test(trimmed)
  ) {
    throw new Error(`Invalid git URL: ${url}`)
  }
  if (SCP_GIT_URL_RE.test(trimmed)) {
    return trimmed
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid git URL: ${url}`)
  }
  if (!['https:', 'http:', 'ssh:'].includes(parsed.protocol)) {
    throw new Error(
      `Invalid git URL protocol: ${parsed.protocol}. Only HTTPS, HTTP, and SSH (ssh:// or git@) URLs are supported.`,
    )
  }
  if (!parsed.hostname || parsed.hostname.startsWith('-')) {
    throw new Error(`Invalid git URL host: ${url}`)
  }
  if (parsed.username && parsed.username.startsWith('-')) {
    throw new Error(`Invalid git URL username: ${url}`)
  }
  return trimmed
}

const NPM_PACKAGE_NAME_RE =
  /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/

const NPM_DIST_TAG_RE = /^[a-zA-Z][a-zA-Z0-9._-]*$/
const NPM_VERSION_CHARSET_RE = /^[0-9a-zA-Z._^~<>=+*| -]+$/

/**
 * Strictly validate an npm package name, optional version, and optional registry
 * before invoking `npm install`. Rejects CLI flags (leading `-`), shell chars,
 * local filesystem paths, arbitrary git/file/http package URLs, and SSRF / non-HTTPS registries.
 */
export function validateNpmInstallSpec(
  packageName: string,
  options: { registry?: string; version?: string } = {},
): { packageSpec: string; registry?: string } {
  const name = packageName.trim()
  if (
    !name ||
    name !== packageName ||
    name.startsWith('-') ||
    !NPM_PACKAGE_NAME_RE.test(name) ||
    name.includes('..')
  ) {
    throw new Error(
      `Invalid npm package name: ${JSON.stringify(packageName)}. Must be a valid npm package identifier (no flags, URLs, or local paths).`,
    )
  }
  let version: string | undefined
  if (options.version !== undefined && options.version !== '') {
    const v = options.version.trim()
    const hasBarePipe = /(?:^|[^|])\|(?:$|[^|])/.test(v)
    const hasOptionFlag = /(?:^|\s)--?[a-zA-Z]/.test(v)
    const isValidDistTag =
      NPM_DIST_TAG_RE.test(v) && !v.includes('..') && !v.startsWith('-')
    const isValidRange =
      NPM_VERSION_CHARSET_RE.test(v) &&
      !hasBarePipe &&
      !hasOptionFlag &&
      semver.validRange(v) !== null
    if (
      v !== options.version ||
      v.startsWith('-') ||
      /[\0\r\n`$;()\\&]/.test(v) ||
      v.includes('://') ||
      v.includes('..') ||
      /^(?:file|git|github|gitlab|bitbucket):/i.test(v) ||
      (!isValidDistTag && !isValidRange)
    ) {
      throw new Error(
        `Invalid npm package version: ${JSON.stringify(options.version)}`,
      )
    }
    version = v
  }
  let registry: string | undefined
  if (options.registry !== undefined && options.registry !== '') {
    const r = options.registry.trim()
    if (r !== options.registry || r.startsWith('-') || /[\0\r\n\t ]/.test(r)) {
      throw new Error(
        `Invalid npm registry URL: ${JSON.stringify(options.registry)}`,
      )
    }
    let parsed: URL
    try {
      parsed = new URL(r)
    } catch {
      throw new Error(
        `Invalid npm registry URL: ${JSON.stringify(options.registry)}`,
      )
    }
    if (parsed.protocol !== 'https:') {
      throw new Error(
        `Invalid npm registry protocol: ${parsed.protocol}. Only HTTPS registries are supported.`,
      )
    }
    if (isBlockedHostnameOrIp(parsed.hostname, { allowLoopback: false })) {
      throw new Error(
        `Refused npm registry host: ${parsed.hostname} is a private, loopback, or metadata address.`,
      )
    }
    registry = parsed.toString()
  }
  return {
    packageSpec: version ? `${name}@${version}` : name,
    registry,
  }
}

/**
 * #187 (2.1.336): bounded short timeout for npm plugin registry lookups so
 * `claude -p` never stalls 30s at exit when a registry refuses connections
 * or cannot resolve.
 */
export const NPM_REGISTRY_LOOKUP_TIMEOUT_MS = 5_000

/**
 * Official 2.1.354 (#131): minimum npm major version required for installing
 * plugins from npm (npm 7+ on Node.js with `NODE_OPTIONS` forwarded in cwd).
 */
export const MIN_NPM_PLUGIN_MAJOR_VERSION = 7

/**
 * Official 2.1.354 (#131): parse the major version number from `npm --version`
 * output (e.g. `"10.8.2"`, `"v7.24.0"`). Returns `null` if unparseable.
 */
export function parseNpmMajorVersion(rawVersion: string): number | null {
  const firstLine = rawVersion.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  const match = /^v?(\d+)\.\d+\.\d+/.exec(firstLine)
  if (!match?.[1]) return null
  const major = Number(match[1])
  return Number.isSafeInteger(major) ? major : null
}

/**
 * Official 2.1.354 (#131): build the environment passed to `npm` (or a wrapper
 * around `npm`) so `NODE_OPTIONS` is always preserved and forwarded.
 */
export function buildNpmPluginExecEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraNodeOptions?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv }
  const existing = (env.NODE_OPTIONS ?? '').trim()
  const extra = (extraNodeOptions ?? '').trim()
  if (extra) {
    env.NODE_OPTIONS = existing ? `${existing} ${extra}` : extra
  } else if (baseEnv.NODE_OPTIONS !== undefined) {
    env.NODE_OPTIONS = baseEnv.NODE_OPTIONS
  }
  return env
}

export type NpmExecRunner = (
  args: string[],
  opts: {
    cwd: string
    env: NodeJS.ProcessEnv
    timeout: number
    abortSignal?: AbortSignal
  },
) => Promise<{ code: number; stdout: string; stderr: string }>

/**
 * Official 2.1.354 (#131): validate that `npm` is version 7 or later, running
 * in `cwd` with `NODE_OPTIONS` passed through so wrappers around `npm` observe
 * the exact same folder and Node options.
 */
export async function ensureSupportedNpmVersion(options: {
  cwd: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  signal?: AbortSignal
  execNpm?: NpmExecRunner
}): Promise<string> {
  const env = buildNpmPluginExecEnv(options.env)
  const timeout = options.timeoutMs ?? NPM_REGISTRY_LOOKUP_TIMEOUT_MS
  const runner: NpmExecRunner =
    options.execNpm ??
    (async (args, opts) =>
      execFileNoThrowWithCwd('npm', args, {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeout,
        stdin: 'ignore',
        ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
      }))
  const res = await runner(['--version'], {
    cwd: options.cwd,
    env,
    timeout,
    abortSignal: options.signal,
  })
  if (res.code !== 0) {
    throw new Error(
      `Plugins from npm require npm ${MIN_NPM_PLUGIN_MAJOR_VERSION} or later on Node.js, and NODE_OPTIONS must reach it (failed to run \`npm --version\`: ${res.stderr.trim() || `exit code ${res.code}`}).`,
    )
  }
  const versionStr = res.stdout.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  const major = parseNpmMajorVersion(versionStr)
  if (major === null || major < MIN_NPM_PLUGIN_MAJOR_VERSION) {
    throw new Error(
      `Plugins from npm require npm ${MIN_NPM_PLUGIN_MAJOR_VERSION} or later on Node.js (found ${versionStr || 'unknown'}). Update npm to ${MIN_NPM_PLUGIN_MAJOR_VERSION}+ and ensure any wrapper around \`npm\` passes on NODE_OPTIONS and runs in the same folder.`,
    )
  }
  return versionStr
}

/**
 * Install a plugin from npm using a cache keyed by (packageName, version, registry).
 */
export async function installFromNpm(
  packageName: string,
  targetPath: string,
  options: {
    registry?: string
    version?: string
    timeoutMs?: number
    signal?: AbortSignal
  } = {},
): Promise<void> {
  if (options.signal?.aborted) {
    throw new Error('Failed to install npm package: aborted')
  }
  const { packageSpec, registry } = validateNpmInstallSpec(packageName, options)
  const cacheKey = createHash('sha256')
    .update(
      JSON.stringify([packageName, options.version ?? '', registry ?? '']),
    )
    .digest('hex')
    .slice(0, 16)
  const npmCachePath = join(getPluginsDirectory(), 'npm-cache', cacheKey)

  await getFsImplementation().mkdir(npmCachePath)

  const nodeModulesDir = join(npmCachePath, 'node_modules')
  const packagePath = validatePathWithinBase(nodeModulesDir, packageName)
  const needsInstall = !(await pathExists(packagePath))

  if (needsInstall) {
    logForDebugging(`Installing npm package ${packageSpec} to cache`)
    const effectiveTimeout =
      options.timeoutMs ?? Math.min(getPluginGitTimeoutMs(), 15_000)
    const npmEnv = buildNpmPluginExecEnv(process.env)
    await ensureSupportedNpmVersion({
      cwd: npmCachePath,
      env: npmEnv,
      timeoutMs: Math.min(effectiveTimeout, NPM_REGISTRY_LOOKUP_TIMEOUT_MS),
      signal: options.signal,
    })
    const args = [
      'install',
      '--ignore-scripts',
      '--fetch-retries=0',
      `--fetch-timeout=${Math.min(effectiveTimeout, NPM_REGISTRY_LOOKUP_TIMEOUT_MS)}`,
      '--prefix',
      npmCachePath,
    ]
    if (registry) {
      args.push(`--registry=${registry}`)
    }
    args.push('--', packageSpec)
    const result = await execFileNoThrowWithCwd('npm', args, {
      cwd: npmCachePath,
      env: npmEnv,
      timeout: effectiveTimeout,
      stdin: 'ignore',
      ...(options.signal ? { abortSignal: options.signal } : {}),
    })

    if (result.code !== 0) {
      throw new Error(`Failed to install npm package: ${result.stderr}`)
    }
  }

  await copyDir(packagePath, targetPath)
  logForDebugging(
    `Copied npm package ${packageName} from cache to ${targetPath}`,
  )
}

const GITHUB_SSH_SCP_RE = /^git@github\.com:([^/]+\/[^/\s]+?)(?:\.git)?$/i
const GITHUB_SSH_URL_RE =
  /^ssh:\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/([^/]+\/[^/\s]+?)(?:\.git)?$/i

/**
 * #150 (2.1.336, gold `gitHubHttpsFallback` in chunk-stbv3byc.js): convert a
 * GitHub SSH clone URL (`git@github.com:owner/repo.git` or `ssh://git@github.com/owner/repo.git`)
 * to its HTTPS fallback URL (`https://github.com/owner/repo.git`).
 */
export function toGitHubHttpsFallbackUrl(gitUrl: string): string | null {
  const trimmed = gitUrl.trim()
  const match =
    GITHUB_SSH_SCP_RE.exec(trimmed) ?? GITHUB_SSH_URL_RE.exec(trimmed)
  if (!match?.[1]) return null
  return `https://github.com/${match[1]}.git`
}

const SSH_FAILURE_RE =
  /permission denied \(publickey\)|host key verification failed|could not read from remote repository|ssh:|connection refused|connection closed by|no such identity/i

export function isSshAuthOrTransportFailure(stderr: string): boolean {
  return SSH_FAILURE_RE.test(stderr)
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
  options?: { gitHubHttpsFallback?: boolean },
): Promise<void> {
  const safeUrl = validateGitUrl(gitUrl)
  const safeRef = ref !== undefined ? validateGitRefArg(ref, 'ref') : undefined
  const safeSha = sha !== undefined ? validateGitShaArg(sha) : undefined
  const timeoutMs = getPluginGitTimeoutMs()
  const gitEnv = { ...process.env, ...GIT_NO_PROMPT_ENV }
  const hardenedConfigArgs = [
    ...GIT_LONGPATHS_ARGS,
    ...GIT_HARDENED_CONFIG_ARGS,
    ...GIT_NO_FILE_PROTOCOL_ARGS,
  ]

  // Use --recurse-submodules to initialize submodules
  // Always start with shallow clone for efficiency
  // Official 2.1.323 #2050: enable core.longpaths=true for Windows long paths.
  const baseArgs = [
    ...hardenedConfigArgs,
    'clone',
    '--depth',
    '1',
    '--recurse-submodules',
    '--shallow-submodules',
  ]

  // Add --branch flag for specific ref (works for both branches and tags)
  if (safeRef) {
    baseArgs.push('--branch', safeRef)
  }

  // If sha is specified, use --no-checkout since we'll checkout the SHA separately
  if (safeSha) {
    baseArgs.push('--no-checkout')
  }

  const args = [...baseArgs, '--', safeUrl, targetPath]

  const cloneStarted = performance.now()
  let cloneResult = await execFileNoThrowWithCwd(gitExe(), args, {
    timeout: timeoutMs,
    stdin: 'ignore',
    env: gitEnv,
  })

  // #150: Fall back from GitHub SSH to HTTPS when SSH fails (e.g. Permission denied (publickey)).
  if (
    cloneResult.code !== 0 &&
    options?.gitHubHttpsFallback !== false &&
    isSshAuthOrTransportFailure(cloneResult.stderr)
  ) {
    const httpsFallbackUrl = toGitHubHttpsFallbackUrl(safeUrl)
    if (httpsFallbackUrl !== null) {
      logForDebugging(
        `GitHub SSH clone failed for ${safeUrl}; retrying over HTTPS (${httpsFallbackUrl})`,
      )
      cloneResult = await execFileNoThrowWithCwd(
        gitExe(),
        [...baseArgs, '--', httpsFallbackUrl, targetPath],
        {
          timeout: timeoutMs,
          stdin: 'ignore',
          env: gitEnv,
        },
      )
    }
  }

  if (cloneResult.code !== 0) {
    logPluginFetch(
      'plugin_clone',
      safeUrl,
      'failure',
      performance.now() - cloneStarted,
      classifyFetchError(cloneResult.stderr),
    )
    throw new Error(`Failed to clone repository: ${cloneResult.stderr}`)
  }

  // If sha is specified, fetch and checkout that specific commit
  if (safeSha) {
    // Try shallow fetch of the specific SHA first (most efficient)
    const shallowFetchResult = await execFileNoThrowWithCwd(
      gitExe(),
      [...hardenedConfigArgs, 'fetch', '--depth', '1', '--', 'origin', safeSha],
      { cwd: targetPath, timeout: timeoutMs, stdin: 'ignore', env: gitEnv },
    )

    if (shallowFetchResult.code !== 0) {
      // Some servers don't support fetching arbitrary SHAs
      // Fall back to unshallow fetch to get full history
      logForDebugging(
        `Shallow fetch of SHA ${safeSha} failed, falling back to unshallow fetch`,
      )
      const unshallowResult = await execFileNoThrowWithCwd(
        gitExe(),
        [...hardenedConfigArgs, 'fetch', '--unshallow'],
        { cwd: targetPath, timeout: timeoutMs, stdin: 'ignore', env: gitEnv },
      )

      if (unshallowResult.code !== 0) {
        logPluginFetch(
          'plugin_clone',
          safeUrl,
          'failure',
          performance.now() - cloneStarted,
          classifyFetchError(unshallowResult.stderr),
        )
        throw new Error(
          `Failed to fetch commit ${safeSha}: ${unshallowResult.stderr}`,
        )
      }
    }

    // Checkout the specific commit
    const checkoutResult = await execFileNoThrowWithCwd(
      gitExe(),
      [...hardenedConfigArgs, 'checkout', '--end-of-options', safeSha, '--'],
      { cwd: targetPath, timeout: timeoutMs, stdin: 'ignore', env: gitEnv },
    )

    if (checkoutResult.code !== 0) {
      logPluginFetch(
        'plugin_clone',
        safeUrl,
        'failure',
        performance.now() - cloneStarted,
        classifyFetchError(checkoutResult.stderr),
      )
      throw new Error(
        `Failed to checkout commit ${safeSha}: ${checkoutResult.stderr}`,
      )
    }
  }

  // Official 2.1.323 #2185: verify every initialized submodule matches the
  // commit recorded by its parent repository.
  const submodulePinFailure = await verifySubmoduleShaPins(targetPath)
  if (submodulePinFailure !== undefined) {
    logPluginFetch(
      'plugin_clone',
      safeUrl,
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
    safeUrl,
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
/**
 * Verify that `subdirPath` stays strictly inside `cloneDir`, has NO symlink in
 * any path segment from `cloneDir` down to `subdirPath`, is a real directory,
 * and resolves via `realpath` strictly within `realpath(cloneDir)`.
 */
export async function resolveSafeGitSubdirNoSymlinks(
  cloneDir: string,
  subdirPath: string,
): Promise<string> {
  const resolvedBase = resolve(cloneDir)
  const resolvedSubdir = validatePathWithinBase(resolvedBase, subdirPath)
  const relFromBase = relative(resolvedBase, resolvedSubdir)
  if (
    !relFromBase ||
    relFromBase === '.' ||
    relFromBase === '..' ||
    relFromBase.startsWith(`..${sep}`) ||
    isAbsolute(relFromBase)
  ) {
    throw new Error(
      `Invalid git-subdir path '${subdirPath}': must resolve to a subdirectory inside the cloned repository.`,
    )
  }

  const realBase = await realpath(resolvedBase)
  const segments = relFromBase.split(sep).filter(Boolean)
  let current = resolvedBase
  let finalStat: Awaited<ReturnType<typeof lstat>> | undefined
  for (const seg of segments) {
    current = join(current, seg)
    const st = await lstat(current)
    if (st.isSymbolicLink()) {
      throw new Error(
        `Refusing git-subdir path '${subdirPath}': symlink detected at '${relative(resolvedBase, current)}'.`,
      )
    }
    finalStat = st
  }
  if (!finalStat || !finalStat.isDirectory()) {
    throw new Error(
      `Subdirectory '${subdirPath}' is not a directory in the cloned repository.`,
    )
  }

  const realSubdir = await realpath(resolvedSubdir)
  const basePrefix = realBase.endsWith(sep) ? realBase : realBase + sep
  if (!realSubdir.startsWith(basePrefix)) {
    throw new Error(
      `Refusing git-subdir path '${subdirPath}': resolved path escapes the cloned repository.`,
    )
  }
  return realSubdir
}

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
  const safeRef = ref !== undefined ? validateGitRefArg(ref, 'ref') : undefined
  const safeSha = sha !== undefined ? validateGitShaArg(sha) : undefined
  const timeoutMs = getPluginGitTimeoutMs()
  const gitEnv = { ...process.env, ...GIT_NO_PROMPT_ENV }
  const hardenedConfigArgs = [
    ...GIT_LONGPATHS_ARGS,
    ...GIT_HARDENED_CONFIG_ARGS,
    ...GIT_NO_FILE_PROTOCOL_ARGS,
  ]

  // Clone into a sibling temp dir (same filesystem → rename works, no EXDEV).
  const cloneDir = `${targetPath}.clone`

  const cloneArgs = [
    ...hardenedConfigArgs,
    'clone',
    '--depth',
    '1',
    '--filter=tree:0',
    '--no-checkout',
  ]
  if (safeRef) {
    cloneArgs.push('--branch', safeRef)
  }
  cloneArgs.push('--', gitUrl, cloneDir)

  const cloneResult = await execFileNoThrowWithCwd(gitExe(), cloneArgs, {
    timeout: timeoutMs,
    stdin: 'ignore',
    env: gitEnv,
  })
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
      timeout: timeoutMs,
      stdin: 'ignore',
      env: gitEnv,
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
        timeout: timeoutMs,
        stdin: 'ignore',
        env: gitEnv,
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

    if (safeSha) {
      const fetchSha = await execFileNoThrowWithCwd(
        gitExe(),
        [
          ...hardenedConfigArgs,
          'fetch',
          '--depth',
          '1',
          '--',
          'origin',
          safeSha,
        ],
        { cwd: cloneDir, timeout: timeoutMs, stdin: 'ignore', env: gitEnv },
      )
      if (fetchSha.code !== 0) {
        logForDebugging(
          `Shallow fetch of SHA ${safeSha} failed for git-subdir, falling back to unshallow fetch`,
        )
        const unshallow = await execFileNoThrowWithCwd(
          gitExe(),
          [...hardenedConfigArgs, 'fetch', '--unshallow'],
          { cwd: cloneDir, timeout: timeoutMs, stdin: 'ignore', env: gitEnv },
        )
        if (unshallow.code !== 0) {
          throw new Error(
            `Failed to fetch commit ${safeSha}: ${unshallow.stderr}`,
          )
        }
      }
      const checkout = await execFileNoThrowWithCwd(
        gitExe(),
        [...hardenedConfigArgs, 'checkout', '--end-of-options', safeSha, '--'],
        { cwd: cloneDir, timeout: timeoutMs, stdin: 'ignore', env: gitEnv },
      )
      if (checkout.code !== 0) {
        throw new Error(
          `Failed to checkout commit ${safeSha}: ${checkout.stderr}`,
        )
      }
      resolvedSha = safeSha
    } else {
      // checkout HEAD materializes the working tree (this is where blobs are
      // lazy-fetched — the slow, network-bound step). It doesn't move HEAD;
      // --branch at clone time already positioned it. rev-parse HEAD is a
      // purely read-only ref lookup (no index lock), so it runs safely in
      // parallel with checkout and we avoid waiting on the network for it.
      const [checkout, revParse] = await Promise.all([
        execFileNoThrowWithCwd(
          gitExe(),
          [...hardenedConfigArgs, 'checkout', 'HEAD'],
          {
            cwd: cloneDir,
            timeout: timeoutMs,
            stdin: 'ignore',
            env: gitEnv,
          },
        ),
        execFileNoThrowWithCwd(gitExe(), ['rev-parse', 'HEAD'], {
          cwd: cloneDir,
          timeout: timeoutMs,
          stdin: 'ignore',
          env: gitEnv,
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

    // Path traversal + symlink guard: verify every path segment is a real
    // non-symlink inside cloneDir, then copy via copyDir (not raw rename) so
    // any escaping/broken symlinks or .mcpb-cache committed inside subdirPath
    // are stripped before entering the plugin cache.
    try {
      const safeSubdir = await resolveSafeGitSubdirNoSymlinks(
        cloneDir,
        subdirPath,
      )
      await copyDir(safeSubdir, targetPath)
    } catch (e: unknown) {
      if (isENOENT(e)) {
        throw new Error(
          `Subdirectory '${subdirPath}' not found in repository ${gitUrl}${safeRef ? ` (ref: ${safeRef})` : ''}. ` +
            'Check that the path is correct and exists at the specified ref/sha.',
        )
      }
      throw e
    }

    const refMsg = safeRef ? ` ref=${safeRef}` : ''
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

  let manifest: PluginManifest
  let finalPath: string
  try {
    // Download step already ran inside outer try — keep manifest validation and
    // rename under the same temp_* cleanup guard (Official 2.1.332 #43).
    const manifestPath = join(tempPath, '.claude-plugin', 'plugin.json')
    const legacyManifestPath = join(tempPath, 'plugin.json')

    if (await pathExists(manifestPath)) {
      try {
        const content = await readFile(manifestPath, { encoding: 'utf-8' })
        const parsed = jsonParse(stripBOM(content))
        const result = parsePluginManifestLenient(parsed)

        if (result.ok) {
          manifest = result.manifest
        } else {
          const errors = result.errors.join(', ')

          logForDebugging(`Invalid manifest at ${manifestPath}: ${errors}`, {
            level: 'error',
          })

          throw new Error(
            `Plugin has an invalid manifest file at ${manifestPath}. Validation errors: ${errors}`,
          )
        }
      } catch (error) {
        if (
          error instanceof Error &&
          error.message.includes('invalid manifest file')
        ) {
          throw error
        }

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
        if (
          error instanceof Error &&
          error.message.includes('invalid manifest file')
        ) {
          throw error
        }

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
    finalPath = join(cachePath, finalName)

    if (await pathExists(finalPath)) {
      logForDebugging(`Removing old cached version at ${finalPath}`)
      await rm(finalPath, { recursive: true, force: true })
    }

    await rename(tempPath, finalPath)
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

  logForDebugging(`Successfully cached plugin ${manifest.name} to ${finalPath}`)

  return {
    path: finalPath,
    manifest,
    ...(gitCommitSha && { gitCommitSha }),
    ...(producerPath !== undefined && { producerPath }),
    ...(commandStderr !== undefined && { commandStderr }),
  }
}

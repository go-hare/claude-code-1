/**
 * Git clone/pull operations, SSH/HTTPS credential hints, sparse-checkout
 * reconciliation, and git marketplace caching.
 */

import { logForDebugging } from '../../debug.js'
import {
  errorMessage,
  isENOENT,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../../errors.js'
import {
  execFileNoThrow,
  execFileNoThrowWithCwd,
} from '../../execFileNoThrow.js'
import { getFsImplementation } from '../../fsOperations.js'
import { buildHardenedGitArgs, buildHardenedGitEnv, gitExe } from '../../git.js'
import {
  rewritePluginGitUrlPreferHttps,
  shouldKeepMarketplaceOnFailure,
  shouldPreferPluginHttpsOrRemote,
} from '../../residualMoreEnvGates.js'
import { classifyFetchError, logPluginFetch } from '../fetchTelemetry.js'
import {
  renameWithWindowsRetry,
  rmWithWindowsRetry,
  withMarketplaceCacheLock,
} from '../marketplaceMoveRetry.js'
import { isValidGitHubRepoSlug, type MarketplaceSource } from '../schemas.js'
import { execFileSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join } from 'path'
import {
  marketplaceJsonExistsViaV5,
  readCachedMarketplace,
} from './catalogParser.js'
import {
  buildSparseCheckoutCommands,
  checkUppercaseCommitShaRefError,
  detectGitSparseConeSetSupport,
  getPluginGitTimeoutMs,
  GIT_HARDENED_CONFIG_ARGS,
  GIT_LONGPATHS_ARGS,
  GIT_NO_FILE_PROTOCOL_ARGS,
  GIT_NO_PROMPT_ENV,
  gitSubmoduleUpdate,
  isFullLowercaseCommitSha,
  validateGitRefArg,
  verifySubmoduleShaPins,
} from './gitSubmodules.js'
import {
  type KnownMarketplacesStorageV5,
  type MarketplaceProgressCallback,
  redactUrlCredentials,
  safeCallProgress,
} from './types.js'

/**
 * Git pull operation (exported for testing)
 *
 * Pulls latest changes with a configurable timeout (default 120s, override via CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS).
 * Provides helpful error messages for common failure scenarios.
 * If a ref is specified, fetches and checks out that specific branch or tag.
 */
function isRemoteGitUrl(url: string): boolean {
  return /^(?:https?|ssh|git):\/\/|^git@/i.test(url.trim())
}

async function isRemoteOriginRepo(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const originRes = await execFileNoThrowWithCwd(
    gitExe(),
    ['config', '--get', 'remote.origin.url'],
    { cwd, timeout: getPluginGitTimeoutMs(), stdin: 'ignore', env },
  )
  if (originRes.code !== 0) return true
  const originUrl = originRes.stdout.trim()
  if (!originUrl) return true
  return isRemoteGitUrl(originUrl)
}

export async function gitPull(
  cwd: string,
  ref?: string,
  options?: {
    disableCredentialHelper?: boolean
    sparsePaths?: string[]
    skipLfs?: boolean
    storageV5?: KnownMarketplacesStorageV5
  },
): Promise<{ code: number; stderr: string }> {
  logForDebugging(`git pull: cwd=${cwd} ref=${ref ?? 'default'}`)
  const env = buildHardenedGitEnv({
    ...process.env,
    ...GIT_NO_PROMPT_ENV,
    ...(options?.skipLfs ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
  })
  const remoteOrigin = await isRemoteOriginRepo(cwd, env)
  const credentialArgs = buildHardenedGitArgs([
    ...GIT_LONGPATHS_ARGS,
    ...GIT_HARDENED_CONFIG_ARGS,
    ...(remoteOrigin ? GIT_NO_FILE_PROTOCOL_ARGS : []),
    ...(options?.disableCredentialHelper ? ['-c', 'credential.helper='] : []),
  ])

  // Official 2.1.328 SHA-pin preservation (`chunk@284022131.js@78700`):
  // uppercase SHA refs are refused; full lowercase commit SHAs hold the
  // marketplace at that exact commit across refreshes and auto-updates.
  const uppercaseShaError = checkUppercaseCommitShaRefError(ref)
  if (uppercaseShaError !== undefined) {
    return { code: 1, stderr: uppercaseShaError }
  }
  if (ref !== undefined) {
    try {
      validateGitRefArg(ref, 'ref')
    } catch (err) {
      return { code: 1, stderr: errorMessage(err) }
    }
  }
  if (isFullLowercaseCommitSha(ref)) {
    const headResult = await execFileNoThrowWithCwd(
      gitExe(),
      ['rev-parse', '--verify', '-q', 'HEAD'],
      { cwd, timeout: getPluginGitTimeoutMs(), stdin: 'ignore', env },
    )
    if (headResult.code === 0 && headResult.stdout.trim() === ref) {
      logForDebugging(
        `Marketplace at ${cwd} is already pinned to commit ${ref}; preserving exact commit on refresh`,
      )
      return { code: 0, stderr: '' }
    }
    return {
      code: 1,
      stderr: `Marketplace HEAD (${headResult.stdout.trim() || 'unreadable'}) does not match pinned commit ${ref}; re-cloning at pinned commit`,
    }
  }

  if (ref) {
    const fetchResult = await execFileNoThrowWithCwd(
      gitExe(),
      [...credentialArgs, 'fetch', '--', 'origin', ref],
      { cwd, timeout: getPluginGitTimeoutMs(), stdin: 'ignore', env },
    )

    if (fetchResult.code !== 0) {
      return enhanceGitPullErrorMessages(fetchResult)
    }

    const checkoutResult = await execFileNoThrowWithCwd(
      gitExe(),
      [...credentialArgs, 'checkout', '--end-of-options', ref, '--'],
      { cwd, timeout: getPluginGitTimeoutMs(), stdin: 'ignore', env },
    )

    if (checkoutResult.code !== 0) {
      return enhanceGitPullErrorMessages(checkoutResult)
    }

    const pullResult = await execFileNoThrowWithCwd(
      gitExe(),
      [...credentialArgs, 'pull', '--', 'origin', ref],
      { cwd, timeout: getPluginGitTimeoutMs(), stdin: 'ignore', env },
    )
    if (pullResult.code !== 0) {
      return enhanceGitPullErrorMessages(pullResult)
    }
    await gitSubmoduleUpdate(
      cwd,
      credentialArgs,
      env,
      options?.sparsePaths,
      options?.storageV5,
    )
    return pullResult
  }

  const result = await execFileNoThrowWithCwd(
    gitExe(),
    [...credentialArgs, 'pull', '--', 'origin', 'HEAD'],
    { cwd, timeout: getPluginGitTimeoutMs(), stdin: 'ignore', env },
  )
  if (result.code !== 0) {
    return enhanceGitPullErrorMessages(result)
  }
  await gitSubmoduleUpdate(
    cwd,
    credentialArgs,
    env,
    options?.sparsePaths,
    options?.storageV5,
  )
  return result
}

/**
 * Enhance error messages for git pull failures
 */
function enhanceGitPullErrorMessages(result: {
  code: number
  stderr: string
  error?: string
}): { code: number; stderr: string } {
  if (result.code === 0) {
    return result
  }

  // Detect execa timeout kills via the error field (stderr won't contain "timed out"
  // when the process is killed by SIGTERM — the timeout info is only in error)
  if (result.error?.includes('timed out')) {
    const timeoutSec = Math.round(getPluginGitTimeoutMs() / 1000)
    return {
      ...result,
      stderr: `Git pull timed out after ${timeoutSec}s. Try increasing the timeout via CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS environment variable.\n\nOriginal error: ${result.stderr}`,
    }
  }

  // Detect SSH host key verification failures (check before the generic
  // 'Could not read from remote' catch — that string appears in both cases).
  // OpenSSH emits "Host key verification failed" for BOTH host-not-in-known_hosts
  // and host-key-has-changed — the latter also includes the "REMOTE HOST
  // IDENTIFICATION HAS CHANGED" banner, which needs different remediation.
  if (result.stderr.includes('REMOTE HOST IDENTIFICATION HAS CHANGED')) {
    return {
      ...result,
      stderr: `SSH host key for this marketplace's git host has changed (server key rotation or possible MITM). Remove the stale entry with: ssh-keygen -R <host>\nThen connect once manually to accept the new key.\n\nOriginal error: ${result.stderr}`,
    }
  }
  if (result.stderr.includes('Host key verification failed')) {
    return {
      ...result,
      stderr: `SSH host key verification failed while updating marketplace. The host key is not in your known_hosts file. Connect once manually to add it (e.g., ssh -T git@<host>), or remove and re-add the marketplace with an HTTPS URL.\n\nOriginal error: ${result.stderr}`,
    }
  }

  // Detect SSH authentication failures
  if (
    result.stderr.includes('Permission denied (publickey)') ||
    result.stderr.includes('Could not read from remote repository')
  ) {
    return {
      ...result,
      stderr: `SSH authentication failed while updating marketplace. Please ensure your SSH keys are configured.\n\nOriginal error: ${result.stderr}`,
    }
  }

  // Detect network issues
  if (
    result.stderr.includes('timed out') ||
    result.stderr.includes('Could not resolve host')
  ) {
    return {
      ...result,
      stderr: `Network error while updating marketplace. Please check your internet connection.\n\nOriginal error: ${result.stderr}`,
    }
  }

  return result
}

/**
 * Check if SSH is likely to work for GitHub
 * This is a quick heuristic check that avoids the full clone timeout
 *
 * Uses StrictHostKeyChecking=yes (not accept-new) so an unknown github.com
 * host key fails closed rather than being silently added to known_hosts.
 * This prevents a network-level MITM from poisoning known_hosts on first
 * contact. Users who already have github.com in known_hosts see no change;
 * users who don't are routed to the HTTPS clone path.
 *
 * @returns true if SSH auth succeeds and github.com is already trusted
 */
export async function isGitHubSshLikelyConfigured(): Promise<boolean> {
  try {
    // Quick SSH connection test with 2 second timeout
    // This fails fast if SSH isn't configured
    const result = await execFileNoThrow(
      'ssh',
      [
        '-T',
        '-o',
        'BatchMode=yes',
        '-o',
        'ConnectTimeout=2',
        '-o',
        'StrictHostKeyChecking=yes',
        'git@github.com',
      ],
      {
        timeout: 3000, // 3 second total timeout
      },
    )

    // SSH to github.com always returns exit code 1 with "successfully authenticated"
    // or exit code 255 with "Permission denied" - we want the former
    const configured =
      result.code === 1 &&
      (result.stderr?.includes('successfully authenticated') ||
        result.stdout?.includes('successfully authenticated'))
    logForDebugging(
      `SSH config check: code=${result.code} configured=${configured}`,
    )
    return configured
  } catch (error) {
    // Any error means SSH isn't configured properly
    logForDebugging(`SSH configuration check failed: ${errorMessage(error)}`, {
      level: 'warn',
    })
    return false
  }
}

/**
 * Check if a git error indicates authentication failure.
 * Used to provide enhanced error messages for auth failures.
 * Official 2.1.325 #2345 (`Vri`): also matches newer git's
 * `"unable to get password from user"` stderr.
 */
export function isAuthenticationError(stderr: string): boolean {
  return (
    stderr.includes('Authentication failed') ||
    stderr.includes('could not read Username') ||
    stderr.includes('unable to get password from user') ||
    stderr.includes('terminal prompts disabled') ||
    stderr.includes('403') ||
    stderr.includes('401')
  )
}

/**
 * Extract the SSH host from a git URL for error messaging.
 * Matches the SSH format user@host:path (e.g., git@github.com:owner/repo.git).
 * densable `GKd` — returns null for URLs with `://` (HTTPS path uses URL parse).
 */
function extractSshHost(gitUrl: string): string | null {
  if (gitUrl.includes('://')) return null
  const match = gitUrl.match(/^[^@]+@([^:]+):/)
  return match?.[1] ?? null
}

/**
 * densable `Yob`/`EIr` (git-url host only) — hostname for clone error hints.
 * densable `WSr`/backslash host → null (fail closed to generic wording).
 */
function extractGitUrlHostForHint(gitUrl: string): string | null {
  if (gitUrl.includes('://')) {
    // densable OWo/WSr: backslash-in-host → do not trust hostname
    // biome-ignore lint/suspicious/noControlCharactersInRegex: densable WSr strips leading C0/space before scheme
    if (/^[\x00-\x20]*[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*\\/.test(gitUrl)) {
      return null
    }
    try {
      return new URL(gitUrl).hostname || null
    } catch {
      return null
    }
  }
  return extractSshHost(gitUrl)
}

/**
 * densable `sTb` — display name of the git host for auth-failure hints.
 * GitHub → "GitHub"; gitlab.com → "gitlab.com"; unknown → "your git host".
 */
function formatCloneGitHostLabel(gitUrl: string): string {
  const host = extractGitUrlHostForHint(gitUrl)
  if (host === null) return 'your git host'
  let h = host.replace(/[\t\n\r]/g, '').toLowerCase()
  while (h.startsWith('www.')) h = h.slice(4)
  if (h === 'github.com') return 'GitHub'
  return h
}

/**
 * densable `aTb` — HTTPS credential-helper wording names the actual host
 * (GitLab/self-hosted get PAT wording; GitHub keeps `gh auth login`).
 */
function formatHttpsCredentialHelperHint(gitUrl: string): string {
  const host = extractGitUrlHostForHint(gitUrl)
  if (host !== null) {
    let h = host.replace(/[\t\n\r]/g, '').toLowerCase()
    while (h.startsWith('www.')) h = h.slice(4)
    if (h === 'github.com') {
      return 'your credential helper is configured (e.g., gh auth login)'
    }
  }
  return `your git credential helper has valid credentials for ${host ?? 'this host'} (e.g., a personal access token)`
}

/**
 * #305 (2.1.345): Exact official diagnostic when both `bitbucket.org` and
 * `ssh.bitbucket.org` SSH attempts fail after Bitbucket's SSH migration.
 */
export const BITBUCKET_SSH_MIGRATION_DIAGNOSTIC =
  'Bitbucket has moved SSH from bitbucket.org to ssh.bitbucket.org. Claude Code tried both. If this works in your terminal, use ssh.bitbucket.org in the address: ssh -T git@ssh.bitbucket.org'

const BITBUCKET_SCP_RE = /^git@bitbucket\.org:(.+)$/i
const BITBUCKET_SSH_URL_RE =
  /^ssh:\/\/git@(?:altssh\.)?bitbucket\.org(?::\d+)?\/(.+)$/i

/**
 * #305 (2.1.345): Rewrite `bitbucket.org` / `altssh.bitbucket.org` SSH URLs
 * to `ssh.bitbucket.org` for retry during Bitbucket's SSH host migration.
 */
export function rewriteBitbucketSshUrl(gitUrl: string): string | null {
  const trimmed = gitUrl.trim()
  const scp = BITBUCKET_SCP_RE.exec(trimmed)
  if (scp?.[1]) {
    return `git@ssh.bitbucket.org:${scp[1]}`
  }
  const ssh = BITBUCKET_SSH_URL_RE.exec(trimmed)
  if (ssh?.[1]) {
    return `ssh://git@ssh.bitbucket.org/${ssh[1]}`
  }
  return null
}

/**
 * #171 (2.1.340): Inspect a user's git template config (`GIT_TEMPLATE_DIR` /
 * `GIT_CONFIG_PARAMETERS`) for `url.<base>.insteadOf` rules that match `gitUrl`.
 * Because hardened plugin git invocations isolate template config, if a template
 * defines an `insteadOf` rewrite for `gitUrl` that git cannot apply, fail closed
 * instead of silently downloading from the unrewritten URL.
 */
export function checkGitTemplateInsteadOfFailure(
  gitUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  let templateDir = env.GIT_TEMPLATE_DIR?.trim()
  if (!templateDir) {
    try {
      const configured = execFileSync(
        gitExe(),
        ['config', '--get', 'init.templateDir'],
        {
          env,
          encoding: 'utf-8',
          timeout: 2000,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ).trim()
      if (configured) {
        if (configured.startsWith('~/') || configured.startsWith('~\\')) {
          const home = env.HOME || env.USERPROFILE || homedir()
          templateDir = join(home, configured.slice(2))
        } else {
          templateDir = configured
        }
      }
    } catch {
      // init.templateDir not configured or git unavailable — nothing to check
    }
  }
  const configCandidates: string[] = []
  if (templateDir) {
    configCandidates.push(join(templateDir, 'config'))
  }
  const rawParams = env.GIT_CONFIG_PARAMETERS ?? ''
  if (/insteadOf/i.test(rawParams)) {
    const paramMatches = rawParams.matchAll(
      /'url\.([^']+)\.insteadOf=([^']+)'/gi,
    )
    for (const m of paramMatches) {
      const targetPrefix = m[1]
      const matchPrefix = m[2]
      if (matchPrefix && gitUrl.startsWith(matchPrefix)) {
        if (targetPrefix && /^(?:file:|ext::)/i.test(targetPrefix.trim())) {
          return `Plugin download failed: git could not apply url "${matchPrefix}" insteadOf rewrite "${targetPrefix}" from your git config/template.`
        }
      }
    }
  }
  for (const cfgPath of configCandidates) {
    if (!existsSync(cfgPath)) continue
    let text: string
    try {
      text = readFileSync(cfgPath, 'utf-8')
    } catch (err) {
      return `Plugin download failed: could not read git template config at ${cfgPath} to apply insteadOf rewrite (${errorMessage(err)}).`
    }
    let currentUrlBase: string | null = null
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim()
      const section = /^\[url\s+"([^"]+)"\]$/i.exec(line)
      if (section?.[1]) {
        currentUrlBase = section[1]
        continue
      }
      if (line.startsWith('[')) {
        currentUrlBase = null
        continue
      }
      if (!currentUrlBase) continue
      const insteadMatch = /^insteadOf\s*=\s*(.+)$/i.exec(line)
      const prefix = insteadMatch?.[1]?.trim().replace(/^"(.*)"$/, '$1')
      if (prefix && gitUrl.startsWith(prefix)) {
        return `Plugin download failed: git cannot apply the insteadOf address rewrite (${prefix} -> ${currentUrlBase}) from your git template (${cfgPath}). Configure url."${currentUrlBase}".insteadOf in your global git config instead of init.templateDir.`
      }
    }
  }
  return null
}

/**
 * Git clone operation
 *
 * Clones a git repository with a configurable timeout (default 120s, override via CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS)
 * and larger repositories. Provides helpful error messages for common failure scenarios.
 * Optionally checks out a specific branch or tag.
 *
 * Does NOT disable credential helpers — this allows the user's existing auth setup
 * (gh auth, keychain, git-credential-store, etc.) to work natively for private repos.
 * Interactive prompts are still prevented via GIT_TERMINAL_PROMPT=0, GIT_ASKPASS='',
 * stdin: 'ignore', and BatchMode=yes for SSH.
 *
 * Uses StrictHostKeyChecking=yes (not accept-new): unknown SSH hosts fail closed
 * with a clear message rather than being silently trusted on first contact. For
 * the github source type, the preflight check routes unknown-host users to HTTPS
 * automatically; for explicit git@host:… URLs, users see an actionable error.
 */
async function gitClone(
  gitUrl: string,
  targetPath: string,
  ref?: string,
  sparsePaths?: string[],
  skipLfs?: boolean,
  options?: { heldBy?: { ref?: string } },
): Promise<{ code: number; stderr: string }> {
  // Official bZe / CLAUDE_CODE_PLUGIN_PREFER_HTTPS (+ REMOTE) — rewrite git@/ssh/http URLs.
  gitUrl = rewritePluginGitUrlPreferHttps(gitUrl)

  // Official 2.1.325 #2378: reject uppercase commit IDs (git treats them as
  // movable branch names) and recognize full 40-char lowercase commit SHAs.
  const uppercaseShaError = checkUppercaseCommitShaRefError(ref)
  if (uppercaseShaError !== undefined) {
    return { code: 1, stderr: uppercaseShaError }
  }
  // Reject leading `-` on gitUrl and ref before invoking git
  if (gitUrl.trim().startsWith('-')) {
    return { code: 1, stderr: `Invalid git URL: ${gitUrl}` }
  }
  if (ref !== undefined) {
    try {
      validateGitRefArg(ref, 'ref')
    } catch (err) {
      return { code: 1, stderr: errorMessage(err) }
    }
  }
  const isRemoteUrl = isRemoteGitUrl(gitUrl)
  const commitShaPin = isFullLowercaseCommitSha(ref) ? ref : undefined
  const hardenedGitArgs = buildHardenedGitArgs([
    ...GIT_LONGPATHS_ARGS,
    ...GIT_HARDENED_CONFIG_ARGS,
    ...(isRemoteUrl ? GIT_NO_FILE_PROTOCOL_ARGS : []),
  ])

  const useSparse = sparsePaths && sparsePaths.length > 0
  const args = [
    ...hardenedGitArgs,
    'clone',
    ...(commitShaPin === undefined ? ['--depth', '1'] : []),
  ]

  if (useSparse) {
    // Partial clone: skip blob download until checkout, defer checkout until
    // after sparse-checkout is configured. Submodules are intentionally dropped
    // for sparse clones — sparse monorepos rarely need them, and recursing
    // submodules would defeat the partial-clone bandwidth savings.
    args.push('--filter=blob:none', '--no-checkout')
  } else if (commitShaPin !== undefined) {
    args.push('--filter=blob:none', '--no-recurse-submodules')
  } else {
    args.push('--recurse-submodules', '--shallow-submodules')
  }

  if (commitShaPin !== undefined) {
    args.push('--no-checkout', '--origin', 'origin')
  } else if (ref) {
    args.push('--branch', ref)
  }

  args.push('--', gitUrl, targetPath)

  const timeoutMs = getPluginGitTimeoutMs()
  logForDebugging(
    `git clone: url=${redactUrlCredentials(gitUrl)} ref=${ref ?? 'default'} timeout=${timeoutMs}ms`,
  )

  const rawCloneEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...GIT_NO_PROMPT_ENV,
    ...(skipLfs ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
  }

  // #171 (2.1.340): Fail closed if git cannot apply an `insteadOf` rewrite
  // configured in the user's git template instead of silently downloading from
  // the unrewritten URL. Inspect before buildHardenedGitEnv clears GIT_CONFIG_PARAMETERS.
  const templateInsteadOfErr = checkGitTemplateInsteadOfFailure(
    gitUrl,
    rawCloneEnv,
  )
  if (templateInsteadOfErr !== null) {
    return { code: 1, stderr: templateInsteadOfErr }
  }

  const cloneEnv = buildHardenedGitEnv(rawCloneEnv)

  let result = await execFileNoThrowWithCwd(gitExe(), args, {
    timeout: timeoutMs,
    stdin: 'ignore',
    env: cloneEnv,
  })

  // #305 (2.1.345): Bitbucket SSH migration (`bitbucket.org` -> `ssh.bitbucket.org`).
  // Retry once against `ssh.bitbucket.org`, and if both fail return the exact
  // Bitbucket migration diagnostic.
  let bitbucketBothFailed = false
  if (result.code !== 0) {
    const bitbucketRetryUrl = rewriteBitbucketSshUrl(gitUrl)
    if (bitbucketRetryUrl !== null) {
      logForDebugging(
        `Bitbucket SSH clone failed for ${redactUrlCredentials(gitUrl)}; retrying with ${redactUrlCredentials(bitbucketRetryUrl)}`,
        { level: 'warn' },
      )
      await getFsImplementation()
        .rm(targetPath, { recursive: true, force: true })
        .catch(() => {})
      const retryArgs = [...args.slice(0, -2), bitbucketRetryUrl, targetPath]
      const retryResult = await execFileNoThrowWithCwd(gitExe(), retryArgs, {
        timeout: timeoutMs,
        stdin: 'ignore',
        env: cloneEnv,
      })
      if (retryResult.code === 0) {
        result = retryResult
        gitUrl = bitbucketRetryUrl
      } else {
        bitbucketBothFailed = true
        result = {
          ...retryResult,
          stderr: `${BITBUCKET_SSH_MIGRATION_DIAGNOSTIC}\n\nOriginal error: ${retryResult.stderr || result.stderr}`,
        }
      }
    }
  }

  // Official 2.1.325 #2378 (`z7t`): when `ref` is a full commit SHA, fetch
  // all branches and tags, verify that a branch or tag holds the commit via
  // `for-each-ref --count=1 --contains <sha>`, and move HEAD to the commit.
  if (result.code === 0 && commitShaPin !== undefined) {
    const fetchRes = await execFileNoThrowWithCwd(
      gitExe(),
      [
        ...hardenedGitArgs,
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        'origin',
        '+refs/heads/*:refs/remotes/origin/heads/*',
        '+refs/tags/*:refs/remotes/origin/tags/*',
      ],
      { cwd: targetPath, timeout: timeoutMs, stdin: 'ignore', env: cloneEnv },
    )
    if (fetchRes.code !== 0) {
      result = fetchRes
    } else {
      let heldBranchOrTag: string | undefined
      let heldPatterns: string[] | undefined
      if (options?.heldBy !== undefined) {
        let targetRef = options.heldBy.ref
        if (targetRef === undefined) {
          const symRes = await execFileNoThrowWithCwd(
            gitExe(),
            ['symbolic-ref', '-q', 'HEAD'],
            {
              cwd: targetPath,
              timeout: timeoutMs,
              stdin: 'ignore',
              env: cloneEnv,
            },
          )
          targetRef =
            symRes.stdout.trim().replace(/^refs\/heads\//, '') || 'HEAD'
        }
        heldBranchOrTag = targetRef
        heldPatterns = [
          `refs/remotes/origin/heads/${targetRef}`,
          ...(options.heldBy.ref !== undefined
            ? [`refs/remotes/origin/tags/${targetRef}`]
            : []),
        ]
      }
      const containsRes = await execFileNoThrowWithCwd(
        gitExe(),
        [
          'for-each-ref',
          heldPatterns ? '--format=%(refname)' : '--count=1',
          '--contains',
          commitShaPin,
          ...(heldPatterns ?? ['refs/remotes/origin/']),
        ],
        { cwd: targetPath, timeout: timeoutMs, stdin: 'ignore', env: cloneEnv },
      )
      const isContained = heldPatterns
        ? containsRes.stdout
            .split(/\r?\n/)
            .some(line => heldPatterns.includes(line))
        : containsRes.stdout.trim() !== ''
      if (containsRes.code !== 0 && containsRes.code !== 129) {
        result = containsRes
      } else if (containsRes.code === 129 || !isContained) {
        return {
          code: 1,
          stderr: heldPatterns
            ? `Refusing to use commit ${commitShaPin}: \`${heldBranchOrTag}\`, which this marketplace follows, does not hold it.`
            : `Refusing to use commit ${commitShaPin}, set as this marketplace's \`ref\`: no branch or tag of this repository holds it. Check that the id is right and that the commit is still on a branch or tag. If your organization manages this marketplace, ask your administrator.`,
        }
      } else {
        const updateHeadRes = await execFileNoThrowWithCwd(
          gitExe(),
          ['update-ref', '--no-deref', 'HEAD', commitShaPin],
          {
            cwd: targetPath,
            timeout: timeoutMs,
            stdin: 'ignore',
            env: cloneEnv,
          },
        )
        if (updateHeadRes.code !== 0) {
          result = updateHeadRes
        } else {
          const verifyRes = await execFileNoThrowWithCwd(
            gitExe(),
            ['rev-parse', '--verify', '-q', 'HEAD'],
            {
              cwd: targetPath,
              timeout: timeoutMs,
              stdin: 'ignore',
              env: cloneEnv,
            },
          )
          if (
            verifyRes.code !== 0 ||
            verifyRes.stdout.trim() !== commitShaPin
          ) {
            return {
              code: 1,
              stderr: `Refusing to use this repository: git did not read ${commitShaPin}, set as this marketplace's \`ref\`.`,
            }
          }
          if (!useSparse) {
            const checkoutSha = await execFileNoThrowWithCwd(
              gitExe(),
              [...hardenedGitArgs, 'checkout', '--detach', 'HEAD'],
              {
                cwd: targetPath,
                timeout: timeoutMs,
                stdin: 'ignore',
                env: cloneEnv,
              },
            )
            if (checkoutSha.code !== 0) {
              result = checkoutSha
            }
          }
        }
      }
    }
  }

  // Scrub credentials from execa's error/stderr fields before any logging or
  // returning. execa's shortMessage embeds the full command line (including
  // the credentialed URL), and result.stderr may also contain it on some git
  // versions.
  const redacted = redactUrlCredentials(gitUrl)
  if (gitUrl !== redacted) {
    if (result.error) result.error = result.error.replaceAll(gitUrl, redacted)
    if (result.stderr)
      result.stderr = result.stderr.replaceAll(gitUrl, redacted)
  }

  if (result.code === 0) {
    if (useSparse) {
      // Official 2.1.325 #2310 (`b6` + `T6`): preserve repository root files
      // on older git versions (e.g. git 2.34) where `sparse-checkout set --cone`
      // needs `core.sparseCheckoutCone=true` + `sparse-checkout init --cone`.
      const sparseEnv = buildHardenedGitEnv({
        ...process.env,
        ...GIT_NO_PROMPT_ENV,
        ...(skipLfs ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
      })
      const supportsConeSet = await detectGitSparseConeSetSupport(
        targetPath,
        sparseEnv,
      )
      for (const sparseArgs of buildSparseCheckoutCommands(
        sparsePaths,
        supportsConeSet,
      )) {
        const sparseResult = await execFileNoThrowWithCwd(
          gitExe(),
          [...hardenedGitArgs, ...sparseArgs],
          {
            cwd: targetPath,
            timeout: timeoutMs,
            stdin: 'ignore',
            env: sparseEnv,
          },
        )
        if (sparseResult.code !== 0) {
          return {
            code: sparseResult.code,
            stderr: `git sparse-checkout failed: ${sparseResult.stderr}`,
          }
        }
      }

      const checkoutResult = await execFileNoThrowWithCwd(
        gitExe(),
        [...hardenedGitArgs, 'read-tree', '-u', '--reset', 'HEAD'],
        {
          cwd: targetPath,
          timeout: timeoutMs,
          stdin: 'ignore',
          env: sparseEnv,
        },
      )
      if (checkoutResult.code !== 0) {
        return {
          code: checkoutResult.code,
          stderr: `git read-tree after sparse-checkout failed: ${checkoutResult.stderr}`,
        }
      }
    } else {
      // Official 2.1.323 #2185: fail marketplace clone when any initialized
      // git submodule is not on the commit its parent repository records.
      const pinFailure = await verifySubmoduleShaPins(targetPath)
      if (pinFailure !== undefined) {
        return { code: 1, stderr: pinFailure.message }
      }
    }
    logForDebugging(`git clone succeeded: ${redactUrlCredentials(gitUrl)}`)
    return result
  }

  logForDebugging(
    `git clone failed: url=${redactUrlCredentials(gitUrl)} code=${result.code} error=${result.error ?? 'none'} stderr=${result.stderr}`,
    { level: 'warn' },
  )

  // Detect timeout kills — when execFileNoThrowWithCwd kills the process via SIGTERM,
  // stderr may only contain partial output (e.g. "Cloning into '...'") with no
  // "timed out" string. Check the error field from execa which contains the
  // timeout message.
  if (result.error?.includes('timed out')) {
    return {
      ...result,
      stderr: `Git clone timed out after ${Math.round(timeoutMs / 1000)}s. The repository may be too large for the current timeout. Set CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS to increase it (e.g., 300000 for 5 minutes).\n\nOriginal error: ${result.stderr}`,
    }
  }

  // #305: If both Bitbucket SSH hosts failed, preserve the exact migration diagnostic.
  if (bitbucketBothFailed) {
    return result
  }

  // Enhance error messages for common scenarios
  if (result.stderr) {
    // Host key verification failure — check FIRST, before the generic
    // 'Could not read from remote repository' catch (that string appears
    // in both stderr outputs, so order matters). OpenSSH emits
    // "Host key verification failed" for BOTH host-not-in-known_hosts and
    // host-key-has-changed; distinguish them by the key-change banner.
    if (result.stderr.includes('REMOTE HOST IDENTIFICATION HAS CHANGED')) {
      const host = extractSshHost(gitUrl)
      const removeHint = host ? `ssh-keygen -R ${host}` : 'ssh-keygen -R <host>'
      return {
        ...result,
        stderr: `SSH host key has changed (server key rotation or possible MITM). Remove the stale known_hosts entry:\n  ${removeHint}\nThen connect once manually to verify and accept the new key.\n\nOriginal error: ${result.stderr}`,
      }
    }
    if (result.stderr.includes('Host key verification failed')) {
      const host = extractSshHost(gitUrl)
      const connectHint = host ? `ssh -T git@${host}` : 'ssh -T git@<host>'
      return {
        ...result,
        stderr: `SSH host key is not in your known_hosts file. To add it, connect once manually (this will show the fingerprint for you to verify):\n  ${connectHint}\n\nOr use an HTTPS URL instead (recommended for public repos).\n\nOriginal error: ${result.stderr}`,
      }
    }

    if (
      result.stderr.includes('Permission denied (publickey)') ||
      result.stderr.includes('Could not read from remote repository')
    ) {
      // densable sTb: name the actual host (gitlab.com, not always "GitHub")
      return {
        ...result,
        stderr: `SSH authentication failed. Please ensure your SSH keys are configured for ${formatCloneGitHostLabel(gitUrl)}, or use an HTTPS URL instead.\n\nOriginal error: ${result.stderr}`,
      }
    }

    if (isAuthenticationError(result.stderr)) {
      // Official 2.1.325 #2345: explain that terminal prompts and askpass
      // programs are turned off and credential helpers must answer non-interactively.
      return {
        ...result,
        stderr: `HTTPS authentication failed. Please ensure ${formatHttpsCredentialHelperHint(gitUrl)}. Claude Code runs this clone with terminal prompts and askpass programs turned off and tells credential helpers not to prompt, so git needs a credential it can get without asking you, such as one a credential helper already holds.\n\nOriginal error: ${result.stderr}`,
      }
    }

    if (
      result.stderr.includes('timed out') ||
      result.stderr.includes('timeout') ||
      result.stderr.includes('Could not resolve host')
    ) {
      return {
        ...result,
        stderr: `Network error or timeout while cloning repository. Please check your internet connection and try again.\n\nOriginal error: ${result.stderr}`,
      }
    }
  }

  // Fallback for empty stderr — gh-28373: user saw "Failed to clone
  // marketplace repository:" with nothing after the colon. Git CAN fail
  // without writing to stderr (stdout instead, or output swallowed by
  // credential helper / signal). execa's error field has the execa-level
  // message (command, exit code, signal); exit code is the minimum.
  if (!result.stderr) {
    return {
      code: result.code,
      stderr:
        result.error ||
        `git clone exited with code ${result.code} (no stderr output). Run with --debug to see the full command.`,
    }
  }

  return result
}

/**
 * Official 2.1.328 `QLo(source)` (`chunk@294254613.js@5242000`):
 * resolve candidate git clone URLs for a marketplace source.
 */
async function resolveMarketplaceCloneUrls(
  source: MarketplaceSource,
): Promise<string[]> {
  if (source.source === 'git') {
    return [source.url]
  }
  if (source.source !== 'github') {
    return []
  }
  if (!isValidGitHubRepoSlug(source.repo)) {
    throw new Error(`Invalid GitHub repository slug: ${source.repo}`)
  }
  const httpsUrl = `https://github.com/${source.repo}.git`
  if (shouldPreferPluginHttpsOrRemote()) {
    return [httpsUrl]
  }
  const sshUrl = `git@github.com:${source.repo}.git`
  const sshConfigured = await isGitHubSshLikelyConfigured()
  return sshConfigured ? [sshUrl, httpsUrl] : [httpsUrl, sshUrl]
}

/**
 * Official 2.1.328 `H9s` / `cloneMarketplaceAtCommit`
 * (`chunk@294254613.js@5242166`, re-exported by `chunk@324927222.js`):
 * clones a git/github marketplace repository at an exact 40- or 64-char
 * commit SHA, verifying that the commit is held by the source's branch/tag
 * (or matches an explicit SHA pin on the source).
 */
export async function cloneMarketplaceAtCommit(
  source: MarketplaceSource,
  commitSha: string,
  targetPath: string,
): Promise<void> {
  const uppercaseCommitErr = checkUppercaseCommitShaRefError(commitSha)
  if (uppercaseCommitErr !== undefined) {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      uppercaseCommitErr,
      'marketplace clone at a commit failed',
    )
  }
  if (!isFullLowercaseCommitSha(commitSha)) {
    throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
      `Invalid commit SHA "${commitSha}": expected a 40- or 64-character lowercase hexadecimal commit id.`,
      'marketplace clone at a commit failed',
    )
  }

  const gitSource =
    source.source === 'git' || source.source === 'github' ? source : undefined
  const sourceRef = gitSource?.ref
  const sparsePaths = gitSource?.sparsePaths
  const pinnedRef = isFullLowercaseCommitSha(sourceRef?.toLowerCase())
    ? sourceRef!.toLowerCase()
    : undefined

  if (pinnedRef !== undefined && pinnedRef !== commitSha) {
    throw new Error('its source is pinned at another commit')
  }

  const urls = await resolveMarketplaceCloneUrls(source)
  let lastError = 'its marketplace is no git repository'
  const fs = getFsImplementation()
  for (const url of urls) {
    const res = await gitClone(
      url,
      targetPath,
      commitSha,
      sparsePaths,
      gitSource?.skipLfs,
      { heldBy: pinnedRef === undefined ? { ref: sourceRef } : undefined },
    )
    if (res.code === 0) {
      return
    }
    lastError = res.stderr
    await fs.rm(targetPath, { recursive: true, force: true }).catch(() => {})
  }
  throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
    lastError,
    'marketplace clone at a commit failed',
  )
}

/**
 * Reconcile the on-disk sparse-checkout state with the desired config.
 *
 * Runs before gitPull to handle transitions:
 * - Full→Sparse or SparseA→SparseB: run `sparse-checkout set --cone` (idempotent)
 * - Sparse→Full: return non-zero so caller falls back to rm+reclone. Avoids
 *   `sparse-checkout disable` on a --filter=blob:none partial clone, which would
 *   trigger a lazy fetch of every blob in the monorepo.
 * - Full→Full (common case): single local `git config --get` check, no-op.
 *
 * Failures here (ENOENT, not a repo) are harmless — gitPull will also fail and
 * trigger the clone path, which establishes the correct state from scratch.
 */
async function reconcileSparseCheckout(
  cwd: string,
  sparsePaths: string[] | undefined,
): Promise<{ code: number; stderr: string }> {
  const env = buildHardenedGitEnv({ ...process.env, ...GIT_NO_PROMPT_ENV })

  if (sparsePaths && sparsePaths.length > 0) {
    const remoteOrigin = await isRemoteOriginRepo(cwd, env)
    const sparseHardenedArgs = buildHardenedGitArgs([
      ...GIT_LONGPATHS_ARGS,
      ...GIT_HARDENED_CONFIG_ARGS,
      ...(remoteOrigin ? GIT_NO_FILE_PROTOCOL_ARGS : []),
    ])
    // Official 2.1.325 #2310: preserve repository root files on git < 2.35 (e.g. 2.34)
    const supportsConeSet = await detectGitSparseConeSetSupport(cwd, env)
    for (const sparseArgs of buildSparseCheckoutCommands(
      sparsePaths,
      supportsConeSet,
    )) {
      const res = await execFileNoThrowWithCwd(
        gitExe(),
        [...sparseHardenedArgs, ...sparseArgs],
        {
          cwd,
          timeout: getPluginGitTimeoutMs(),
          stdin: 'ignore',
          env,
        },
      )
      if (res.code !== 0) return res
    }
    return { code: 0, stderr: '' }
  }

  const check = await execFileNoThrowWithCwd(
    gitExe(),
    ['config', '--get', 'core.sparseCheckout'],
    { cwd, stdin: 'ignore', env },
  )
  if (check.code === 0 && check.stdout.trim() === 'true') {
    return {
      code: 1,
      stderr:
        'sparsePaths removed from config but repository is sparse; re-cloning for full checkout',
    }
  }
  return { code: 0, stderr: '' }
}

/** densable `m0n` — no-throw `git remote set-url origin` before HTTPS-prefer clone. */
export async function setMarketplaceGitOriginUrl(
  cwd: string,
  url: string,
): Promise<void> {
  if (url.trim().startsWith('-')) {
    throw new Error(`Invalid git remote URL: ${url}`)
  }
  await execFileNoThrowWithCwd(
    gitExe(),
    ['--git-dir=.git', 'remote', 'set-url', '--', 'origin', url],
    { cwd, stdin: 'ignore', timeout: getPluginGitTimeoutMs() },
  )
}

/**
 * Cache a marketplace from a git repository
 *
 * Clones or updates a git repository containing marketplace data.
 * If the repository already exists at cachePath, pulls the latest changes.
 * If pulling fails, removes the directory and re-clones.
 *
 * Example repository structure:
 * ```
 * my-marketplace/
 *   ├── .claude-plugin/
 *   │   └── marketplace.json    # Default location for marketplace manifest
 *   ├── plugins/                # Plugin implementations
 *   └── README.md
 * ```
 *
 * @param gitUrl - The git URL to clone (https or ssh)
 * @param cachePath - Local directory path to clone/update the repository
 * @param ref - Optional git branch or tag to checkout
 * @param onProgress - Optional callback to report progress
 */
export async function cacheMarketplaceFromGit(
  gitUrl: string,
  cachePath: string,
  ref?: string,
  sparsePaths?: string[],
  onProgress?: MarketplaceProgressCallback,
  options?: { disableCredentialHelper?: boolean; skipLfs?: boolean },
  storageV5?: KnownMarketplacesStorageV5,
): Promise<void> {
  const fs = getFsImplementation()

  // Attempt incremental update; fall back to re-clone if the repo is absent,
  // stale, or otherwise not updatable. Using pull-first avoids a stat-before-operate
  // TOCTOU check: gitPull returns non-zero when cachePath is missing or has no .git.
  const timeoutSec = Math.round(getPluginGitTimeoutMs() / 1000)
  safeCallProgress(
    onProgress,
    `Refreshing marketplace cache (timeout: ${timeoutSec}s)…`,
  )

  // Reconcile sparse-checkout config before pulling. If this requires a re-clone
  // (Sparse→Full transition) or fails (missing dir, not a repo), skip straight
  // to the rm+clone fallback.
  const reconcileResult = await reconcileSparseCheckout(cachePath, sparsePaths)
  if (reconcileResult.code === 0) {
    // #303 (2.1.345): Snapshot HEAD before pulling so if the update brings a
    // malformed marketplace.json we can roll back instead of breaking loaded plugins.
    const prevHeadRes = await execFileNoThrowWithCwd(
      gitExe(),
      ['rev-parse', 'HEAD'],
      { cwd: cachePath, timeout: 10_000, stdin: 'ignore' },
    )
    const prevHead =
      prevHeadRes.code === 0 ? prevHeadRes.stdout.trim() : undefined
    const pullStarted = performance.now()
    const pullResult = await gitPull(cachePath, ref, {
      disableCredentialHelper: options?.disableCredentialHelper,
      sparsePaths,
      skipLfs: options?.skipLfs,
      storageV5,
    })
    logPluginFetch(
      'marketplace_pull',
      gitUrl,
      pullResult.code === 0 ? 'success' : 'failure',
      performance.now() - pullStarted,
      pullResult.code === 0 ? undefined : classifyFetchError(pullResult.stderr),
    )
    if (pullResult.code === 0) {
      // #303 (2.1.345): Validate updated marketplace.json before accepting the pull.
      try {
        await readCachedMarketplace(cachePath)
        return
      } catch (validationErr) {
        if (prevHead && /^[0-9a-f]{40}$/i.test(prevHead)) {
          logForDebugging(
            `Updated marketplace.json at ${cachePath} is invalid (${errorMessage(validationErr)}); rolling back to ${prevHead}`,
            { level: 'warn' },
          )
          await execFileNoThrowWithCwd(
            gitExe(),
            ['reset', '--hard', prevHead],
            { cwd: cachePath, timeout: 10_000, stdin: 'ignore' },
          ).catch(() => {})
        }
        throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
          `Marketplace update rejected: invalid marketplace.json (${errorMessage(validationErr)}). Kept previous working marketplace.`,
          'Marketplace update rejected: invalid marketplace.json',
        )
      }
    }
    // Official KEEP_MARKETPLACE_ON_FAILURE — keep existing clone when
    // marketplace.json is still present (skip re-clone wipe).
    if (shouldKeepMarketplaceOnFailure()) {
      const marketplaceJsonPath = join(
        cachePath,
        '.claude-plugin',
        'marketplace.json',
      )
      const exists = await marketplaceJsonExistsViaV5(
        storageV5,
        marketplaceJsonPath,
        async () => {
          try {
            await fs.stat(marketplaceJsonPath)
            return true
          } catch {
            return false
          }
        },
      )
      if (exists) {
        logForDebugging(
          `git pull failed, keeping existing clone (CLAUDE_CODE_PLUGIN_KEEP_MARKETPLACE_ON_FAILURE): ${pullResult.stderr}`,
          { level: 'warn' },
        )
        return
      }
    }
    logForDebugging(`git pull failed, will re-clone: ${pullResult.stderr}`, {
      level: 'warn',
    })
  } else {
    logForDebugging(
      `sparse-checkout reconcile requires re-clone: ${reconcileResult.stderr}`,
    )
  }

  const backupPath = `${cachePath}.bak`
  let movedAside = false
  const renameFn = (src: string, dst: string) => fs.rename(src, dst)
  const rmFn = (target: string, opts: { recursive: boolean; force: boolean }) =>
    fs.rm(target, opts)
  await withMarketplaceCacheLock(cachePath, async () => {
    try {
      await renameWithWindowsRetry(backupPath, cachePath, { renameFn })
    } catch (error) {
      if (!isENOENT(error)) {
        const marketplaceJsonPath = join(
          cachePath,
          '.claude-plugin',
          'marketplace.json',
        )
        const exists = await marketplaceJsonExistsViaV5(
          storageV5,
          marketplaceJsonPath,
          async () => {
            try {
              await fs.stat(marketplaceJsonPath)
              return true
            } catch {
              return false
            }
          },
        )
        if (!exists) {
          await rmWithWindowsRetry(cachePath, { rmFn }).catch(() => {})
          await renameWithWindowsRetry(backupPath, cachePath, { renameFn })
        }
      }
    }
    try {
      await rmWithWindowsRetry(backupPath, { rmFn })
    } catch (error) {
      throw new Error(
        `Failed to clean up stale marketplace backup directory. Please manually delete the directory at ${backupPath} and try again.\n\nTechnical details: ${errorMessage(error)}`,
      )
    }
    try {
      await renameWithWindowsRetry(cachePath, backupPath, { renameFn })
      movedAside = true
      logForDebugging(
        `Found stale marketplace directory at ${cachePath}, moving aside to allow re-clone`,
        { level: 'warn' },
      )
      safeCallProgress(
        onProgress,
        'Found stale directory, cleaning up and re-cloning…',
      )
    } catch (error) {
      if (!isENOENT(error)) {
        throw new Error(
          `Failed to clean up existing marketplace directory. Please manually delete the directory at ${cachePath} and try again.\n\nTechnical details: ${errorMessage(error)}`,
        )
      }
    }

    const refMessage = ref ? ` (ref: ${ref})` : ''
    safeCallProgress(
      onProgress,
      `Cloning repository (timeout: ${timeoutSec}s): ${redactUrlCredentials(gitUrl)}${refMessage}`,
    )
    const cloneStarted = performance.now()
    const result = await gitClone(
      gitUrl,
      cachePath,
      ref,
      sparsePaths,
      options?.skipLfs,
    )
    logPluginFetch(
      'marketplace_clone',
      gitUrl,
      result.code === 0 ? 'success' : 'failure',
      performance.now() - cloneStarted,
      result.code === 0 ? undefined : classifyFetchError(result.stderr),
    )
    if (result.code !== 0) {
      try {
        await rmWithWindowsRetry(cachePath, { rmFn })
      } catch {
        // ignore
      }
      if (movedAside) {
        try {
          await renameWithWindowsRetry(backupPath, cachePath, { renameFn })
        } catch {
          // ignore
        }
      }
      throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
        `Failed to clone marketplace repository: ${result.stderr}`,
        `Failed to clone marketplace repository: ${classifyFetchError(result.stderr)} (exit ${result.code})`,
      )
    }
    // #303 (2.1.345): Validate newly cloned marketplace.json before discarding
    // backupPath so a bad marketplace.json never breaks already-loaded plugins.
    if (movedAside) {
      try {
        await readCachedMarketplace(cachePath)
      } catch (validationErr) {
        logForDebugging(
          `Cloned marketplace.json at ${cachePath} is invalid (${errorMessage(validationErr)}); restoring previous backup`,
          { level: 'warn' },
        )
        await rmWithWindowsRetry(cachePath, { rmFn }).catch(() => {})
        await renameWithWindowsRetry(backupPath, cachePath, { renameFn }).catch(
          () => {},
        )
        throw new TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS(
          `Marketplace update rejected: invalid marketplace.json (${errorMessage(validationErr)}). Kept previous working marketplace.`,
          'Marketplace update rejected: invalid marketplace.json',
        )
      }
      try {
        await rmWithWindowsRetry(backupPath, { rmFn })
      } catch {
        // ignore
      }
    }
  })
  safeCallProgress(onProgress, 'Clone complete, validating marketplace…')
}

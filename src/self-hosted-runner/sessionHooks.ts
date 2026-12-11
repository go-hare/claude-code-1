/**
 * densable 2.1.224 session hooks: checkout (H2h), post-session (M2h),
 * env strip (D2h), resolve hook path (vKn), source map helpers
 * (G7s/dWd/J7s/Ljv/K2h/wjv/Ejv/Cjv/pjv-legacy).
 * 1:1 from SEA hook-*.js + rBh source prep.
 */
import { constants as fsConstants } from 'node:fs'
import { access, lstat, readdir, stat } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { basename, join } from 'node:path'
import { getPostSessionHookInFlight } from './postSessionInFlight.js'
import {
  isAnthropicManagedGitActiveForPhase,
  stripAnthropicManagedGitEnv,
  type WrapperScriptPhase,
} from '../utils/agentProxy/ghShim.js'
import {
  DEFAULT_CHECKOUT_HOOK_TIMEOUT_MS,
  redactLogText,
  withTimeoutMs,
} from './runnerUtils.js'
import { remoteSessionUuidFromId } from './sessionChild.js'

export {
  getPostSessionHookInFlight,
  getPostSessionHookInFlightCount,
  PostSessionHookInFlight,
  resetPostSessionHookInFlightForTests,
} from './postSessionInFlight.js'

/** densable checkout `.git` / path stat timeout (`BUi` / `J2h`) */
const HOOK_STAT_TIMEOUT_MS = 5_000
/** densable `P2h` — post-session SIGTERM→SIGKILL grace (SEA: P2h=2000) */
export const POST_SESSION_SIGKILL_GRACE_MS = 2_000

// ── source map helpers (pjv legacy path; git-proxy/governed invent-ban) ─────

/** densable `G7s` */
export function isCheckoutHookSourceType(type: string): boolean {
  return type === 'github' || type === 'github-ssh' || type === 'test-file'
}

/** densable `K2h` */
export function stripGitSuffix(path: string): string {
  return path.replace(/\.git$/, '').replace(/\/+$/, '')
}

/** densable `Ljv` — extract repo slug path from scp-form or URL pathname */
export function extractRepoSlugFromUrl(url: string): string {
  if (!url.includes('://')) {
    const m = url.match(/^[^@]+@[^:]+:(.+)$/)
    if (m?.[1]) return stripGitSuffix(m[1])
  }
  try {
    const u = new URL(url)
    return stripGitSuffix(u.pathname.replace(/^\/+/, ''))
  } catch {
    return ''
  }
}

/** densable `Cjv` — scp/ssh URL shape */
export function isSshFormGitUrl(url: string): boolean {
  if (url.startsWith('ssh://')) return true
  return !url.includes('://') && /^[^@]+@[^:]+:.+$/.test(url)
}

/** densable `dWd` — checkout dir name under session (segments joined by `-`) */
export function sourceCheckoutSlug(source: { repo: string }): string {
  const parts = source.repo.split('/').filter(r => r.length > 0)
  for (const r of parts) {
    if (r === '.' || r === '..') return ''
  }
  return parts.join('-')
}

/** densable `J7s` — canonical path under baseDir */
export function sourceCanonicalPath(
  baseDir: string,
  source: { type: string; repo: string },
): string {
  if (source.type === 'test-file') {
    const n = basename(source.repo)
    if (!n || n === '.' || n === '..') return ''
    return join(baseDir, n)
  }
  const parts = source.repo.split('/').filter(n => n.length > 0)
  if (parts.length === 0) return ''
  for (const n of parts) {
    if (n === '.' || n === '..') return ''
  }
  return join(baseDir, ...parts)
}

/** densable `wjv` */
export function applyGitHostRewrites(
  url: string,
  rewrites: Map<string, string> | Array<[string, string]>,
  onDebug?: (msg: string) => void,
): string {
  const map =
    rewrites instanceof Map
      ? rewrites
      : new Map(rewrites.map(([a, b]) => [a.toLowerCase(), b]))
  if (map.size === 0) return url
  const m = url.match(/^https:\/\/([^/]+)\/(.+)$/)
  if (!m) return url
  const to = map.get(m[1]!.toLowerCase())
  if (to === undefined) return url
  const next = `https://${to}/${m[2]}`
  onDebug?.(`[runner:git] rewrote ${url} -> ${next} (--git-host-rewrite)`)
  return next
}

const BITBUCKET_CANONICAL_HOST = 'bitbucket.org'
const BITBUCKET_SSH_ALIAS_HOSTS = new Set([
  'ssh.bitbucket.org',
  'altssh.bitbucket.org',
])

/**
 * Official 2.1.335 `hpe(host)` (#82/#86) — canonicalize `ssh.bitbucket.org`
 * and `altssh.bitbucket.org` to `bitbucket.org` (when no explicit `:port`).
 */
export function canonicalizeBitbucketHost(host: string): string {
  if (/:\d+$/.test(host)) return host
  const lower = host.toLowerCase()
  if (
    lower === BITBUCKET_CANONICAL_HOST ||
    BITBUCKET_SSH_ALIAS_HOSTS.has(lower)
  ) {
    return BITBUCKET_CANONICAL_HOST
  }
  return host
}

/** densable `Ejv` / 2.1.335 `WT` (#82/#86) */
export function applyGitSshRewrites(
  url: string,
  hosts: Set<string> | string[],
  onDebug?: (msg: string) => void,
): string {
  const set =
    hosts instanceof Set ? hosts : new Set(hosts.map(h => h.toLowerCase()))
  if (set.size === 0) return url
  const m = url.match(/^https:\/\/([^/]+)\/(.+?)(?:\.git)?$/)
  if (!m) return url
  const rawHost = m[1]!
  const [hostOnly] = rawHost.split(':')
  const lowerHost = rawHost.toLowerCase()
  const bbAliases = [...set]
    .filter(c => canonicalizeBitbucketHost(c) === BITBUCKET_CANONICAL_HOST)
    .map(c => c.toLowerCase())
    .filter(c => c !== BITBUCKET_CANONICAL_HOST)
  const matchedAlias =
    canonicalizeBitbucketHost(rawHost) === BITBUCKET_CANONICAL_HOST &&
    !set.has(lowerHost)
      ? bbAliases.includes(lowerHost)
        ? lowerHost
        : bbAliases[0]
      : undefined
  if (matchedAlias === undefined && !set.has(lowerHost)) return url
  const next = `git@${matchedAlias ?? hostOnly}:${m[2]}`
  onDebug?.(`[runner:git] rewrote ${url} -> ${next} (--git-ssh-rewrite)`)
  return next
}

export type MappedCheckoutSource = {
  type: 'github' | 'github-ssh' | 'test-file'
  repo: string
  ref?: string
  url: string
  governedMount?: boolean
  upstreamUrl?: string
  /** densable getAuthToken for git-proxy / governed mount sources */
  getAuthToken?: () => string
}

/** densable `WUi` — owner/repo path segment for proxy/mount rewrite */
export const GIT_OWNER_REPO_SEGMENT_RE = /^(?!\.{1,2}$)[a-zA-Z0-9._-]+$/

/**
 * densable `fjv` — rewrite https://host/owner/repo to Anthropic git_proxy URL.
 * Returns undefined when not applicable (falls back to customer git auth).
 */
export function rewriteToAnthropicGitProxy(
  url: string,
  proxy:
    | {
        apiBaseUrl: string
        sessionId: string
      }
    | undefined,
  onDebug?: (msg: string) => void,
): { url: string; owner: string; repo: string } | undefined {
  if (!proxy) return undefined
  const n = url.match(/^https:\/\/[^/@]+\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/)
  if (!n) {
    if (url.startsWith('https://')) {
      onDebug?.(
        `[runner:git] git proxy: could not parse owner/repo from ${url}; falling back to customer git auth for this source`,
      )
    }
    return undefined
  }
  const owner = n[1]!
  const repo = n[2]!
  if (
    !GIT_OWNER_REPO_SEGMENT_RE.test(owner) ||
    !GIT_OWNER_REPO_SEGMENT_RE.test(repo)
  ) {
    onDebug?.(
      `[runner:git] git proxy: rejecting unsafe owner/repo in ${url}; falling back to customer git auth for this source`,
    )
    return undefined
  }
  const a = `${proxy.apiBaseUrl.replace(/\/+$/, '')}/v1/session_ingress/session/${proxy.sessionId}/git_proxy/${owner}/${repo}.git`
  onDebug?.(
    `[runner:git] rewrote ${url} -> git_proxy/${owner}/${repo}.git (--use-anthropic-git-proxy)`,
  )
  return { url: a, owner, repo }
}

/**
 * densable `mjv` — rewrite https://host/owner/repo to governed git mount path.
 */
export function rewriteToGovernedGitMount(
  url: string,
  mountBaseUrl: string,
  onDebug?: (msg: string) => void,
):
  | { url: string; owner: string; repo: string; upstreamUrl: string }
  | undefined {
  const n = url.match(/^https:\/\/([^/@:]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/)
  if (!n) {
    if (url.startsWith('https://')) {
      onDebug?.(
        `[runner:git] governed git: could not parse host/owner/repo from ${url}`,
      )
    }
    return undefined
  }
  const host = n[1]!.toLowerCase()
  const owner = n[2]!
  const repo = n[3]!
  if (!/^(?!\.{1,2}$)[a-z0-9.-]+$/.test(host) || host.length > 255) {
    onDebug?.(
      `[runner:git] governed git: rejecting unsafe host in ${url}; falling back to legacy handling for this source`,
    )
    return undefined
  }
  if (
    !GIT_OWNER_REPO_SEGMENT_RE.test(owner) ||
    !GIT_OWNER_REPO_SEGMENT_RE.test(repo)
  ) {
    onDebug?.(
      `[runner:git] governed git: rejecting unsafe owner/repo in ${url}; falling back to legacy handling for this source`,
    )
    return undefined
  }
  const a = `${mountBaseUrl}/${host}/${owner}/${repo}`
  onDebug?.(
    `[runner:git] rewrote ${url} -> git mount /${host}/${owner}/${repo} (governed git)`,
  )
  return {
    url: a,
    owner,
    repo,
    upstreamUrl: `https://${host}/${owner}/${repo}`,
  }
}

/**
 * densable `djv` — parse remote `governed_git` into mount config or undefined.
 */
export function parseGovernedGitConfig(
  governed:
    | {
        git_mount_base_url?: string
        tool_config?: { git_config?: boolean; gh_path_shim?: boolean }
      }
    | null
    | undefined,
  getSessionToken: () => string,
  onStatus: (msg: string) => void,
):
  | {
      mountBaseUrl: string
      toolConfig: { gitConfig: boolean; ghPathShim: boolean }
      getSessionToken: () => string
    }
  | undefined {
  if (!governed) return undefined
  const n = governed.git_mount_base_url
  let o: URL | undefined
  try {
    o = n ? new URL(n) : undefined
  } catch {
    o = undefined
  }
  const localHttp =
    o?.protocol === 'http:' &&
    (o.hostname === 'localhost' ||
      o.hostname === '127.0.0.1' ||
      o.hostname === '[::1]')
  if (!o || (o.protocol !== 'https:' && !localHttp)) {
    onStatus(
      "[runner:warn] the work item's governed-git configuration carried an unusable git mount URL, so this session continues with the legacy git flow. No operator action is needed for the session to work; please report this warning to Anthropic support so the server-side delivery can be fixed.",
    )
    return undefined
  }
  return {
    mountBaseUrl: o.href.replace(/\/+$/, ''),
    toolConfig: {
      gitConfig: governed.tool_config?.git_config === true,
      ghPathShim: governed.tool_config?.gh_path_shim === true,
    },
    getSessionToken,
  }
}

/**
 * densable `pjv` — map remote `git_repository` sources with governed mount /
 * anthropic git-proxy / host+ssh rewrite legacy paths.
 */
export function mapSourcesForCheckout(
  sources: Array<Record<string, unknown>>,
  opts: {
    gitSshRewriteHosts?: string[]
    gitHostRewrites?: Array<[string, string]>
    onDebug?: (msg: string) => void
    /** densable `_t` — anthropic git proxy (api base after qqv) */
    anthropicGitProxy?: { apiBaseUrl: string; sessionId: string }
    /** densable `pt` — governed git mount from djv */
    governedGit?: {
      mountBaseUrl: string
      getSessionToken: () => string
    }
  } = {},
): MappedCheckoutSource[] {
  const sshHosts = new Set(
    (opts.gitSshRewriteHosts ?? []).map(h => h.toLowerCase()),
  )
  const hostRewrites = new Map(
    (opts.gitHostRewrites ?? []).map(([a, b]) => [a.toLowerCase(), b]),
  )
  const out: MappedCheckoutSource[] = []
  for (const raw of sources) {
    if (raw.type !== 'git_repository' || typeof raw.url !== 'string') continue
    const revision = typeof raw.revision === 'string' ? raw.revision : undefined

    if (opts.governedGit) {
      const m = rewriteToGovernedGitMount(
        raw.url,
        opts.governedGit.mountBaseUrl,
        opts.onDebug,
      )
      if (m) {
        out.push({
          type: 'github',
          repo: `${m.owner}/${m.repo}`,
          ref: revision,
          url: m.url,
          getAuthToken: opts.governedGit.getSessionToken,
          governedMount: true,
          upstreamUrl: m.upstreamUrl,
        })
        continue
      }
      opts.onDebug?.(
        `[runner:git] governed git: source ${raw.url} is not mount-routable; using legacy handling for this source`,
      )
    }

    const proxy = rewriteToAnthropicGitProxy(
      raw.url,
      opts.anthropicGitProxy,
      opts.onDebug,
    )
    if (proxy) {
      out.push({
        type: 'github',
        repo: `${proxy.owner}/${proxy.repo}`,
        ref: revision,
        url: proxy.url,
        getAuthToken: () => {
          const tok = process.env.CLAUDE_CODE_SESSION_ACCESS_TOKEN
          if (!tok) {
            throw new Error(
              'git-proxy credential requested but CLAUDE_CODE_SESSION_ACCESS_TOKEN is unset — token issue/refresh failed?',
            )
          }
          return tok
        },
      })
      continue
    }

    let url = applyGitHostRewrites(raw.url, hostRewrites, opts.onDebug)
    url = applyGitSshRewrites(url, sshHosts, opts.onDebug)
    const slug = extractRepoSlugFromUrl(url)
    if (!slug) {
      throw new Error(
        `mapSources: cannot extract repo slug from source URL '${raw.url}' — not scp-form (user@host:path) and not a parseable URL`,
      )
    }
    const type: MappedCheckoutSource['type'] = isSshFormGitUrl(url)
      ? 'github-ssh'
      : 'github'
    out.push({
      type,
      repo: slug,
      ref: revision,
      url,
    })
  }
  return out
}

/** Official 2.1.345 (#368) — 60-second bound for --hooks-dir probing */
export const HOOKS_DIR_PROBE_TIMEOUT_MS = 60_000
/** Official 2.1.345 (#265) — max buffered line bytes & total logged output bytes per hook */
export const MAX_HOOK_LINE_BUFFER_BYTES = 64 * 1024
export const MAX_HOOK_OUTPUT_BYTES = 1024 * 1024
export const POST_SESSION_EXIT_PIPE_GRACE_MS = 1_000

const KNOWN_RUNNER_HOOK_NAMES = [
  'checkout',
  'command',
  'post-session',
  'spawn-runner',
] as const

export class HooksDirProbeError extends Error {
  readonly targetPath: string
  readonly op: string
  constructor(op: string, targetPath: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(`[runner:hook] ${op} ${targetPath} failed: ${detail}`)
    this.name = 'HooksDirProbeError'
    this.targetPath = targetPath
    this.op = op
  }
}

function errnoCode(err: unknown): string | undefined {
  if (
    err !== null &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
  ) {
    return (err as { code: string }).code
  }
  return undefined
}

function isProbeTimeoutErr(err: unknown): boolean {
  return err instanceof Error && err.message.includes('timed out')
}

/**
 * densable `D2h` + Official 2.1.345 (#370) — strip pool secrets, non-active
 * Anthropic-managed git env (#679), and GIT_SSL_NO_VERIFY (when governed git applies)
 * from hook child env.
 */
export function buildHookBaseEnv(
  env: NodeJS.ProcessEnv = process.env,
  phase: WrapperScriptPhase = 'before_session_claude',
  opts?: { stripGitSslNoVerify?: boolean },
): NodeJS.ProcessEnv {
  const managedActive = isAnthropicManagedGitActiveForPhase(phase)
  const baseEnv = managedActive ? env : stripAnthropicManagedGitEnv(env)
  const shouldStripNoVerify = opts?.stripGitSslNoVerify ?? managedActive
  return {
    ...baseEnv,
    ...(shouldStripNoVerify ? { GIT_SSL_NO_VERIFY: undefined } : {}),
    SELF_HOSTED_RUNNER_POOL_SECRET: undefined,
    SELF_HOSTED_RUNNER_ENVIRONMENT_SECRET: undefined,
    CCR_AUTO_MODE_APPLY: undefined,
    CCR_AUTO_MODE_ALLOW: undefined,
    CCR_AUTO_MODE_ENVIRONMENT: undefined,
    CCR_AUTO_MODE_SOFT_DENY: undefined,
  }
}

export type ValidateHooksDirOpts = {
  timeoutMs?: number
  lstatFn?: typeof lstat
  statFn?: typeof stat
  readdirFn?: typeof readdir
  accessFn?: typeof access
}

/**
 * Official 2.1.345 (#261, #368) — validate --hooks-dir at startup with a 60s
 * probe timeout. Emits actionable warnings for missing, non-directory, unreadable,
 * or non-executable hooks, and throws HooksDirProbeError if probing hangs/errors
 * for the timeout window.
 */
export async function validateHooksDirStartup(
  hooksDir: string | undefined,
  onStatus: (msg: string) => void,
  opts?: ValidateHooksDirOpts,
): Promise<void> {
  if (!hooksDir) return
  const timeoutMs = opts?.timeoutMs ?? HOOKS_DIR_PROBE_TIMEOUT_MS
  const lstatFn = opts?.lstatFn ?? lstat
  const statFn = opts?.statFn ?? stat
  const readdirFn = opts?.readdirFn ?? readdir
  const accessFn = opts?.accessFn ?? access

  let lst
  try {
    lst = await withTimeoutMs(
      lstatFn(hooksDir),
      timeoutMs,
      `[runner:hook] lstat ${hooksDir}`,
    )
  } catch (err) {
    const code = errnoCode(err)
    if (code === 'ENOENT') {
      onStatus(
        `[runner:warn] --hooks-dir "${hooksDir}" does not exist, so no hooks are run from it. Correct the directory and restart the runner, or drop --hooks-dir (SELF_HOSTED_RUNNER_HOOKS_DIR) if you use no hooks.`,
      )
      return
    }
    if (code === 'EACCES' || code === 'EPERM') {
      onStatus(
        `[runner:warn] --hooks-dir "${hooksDir}" — the runner may not read it: see the volume's defaultMode and fsGroup`,
      )
      return
    }
    if (code === 'ENOTDIR') {
      onStatus(
        `[runner:warn] --hooks-dir "${hooksDir}" is not a directory, so no hooks are run from it. Correct the directory and restart the runner, or drop --hooks-dir (SELF_HOSTED_RUNNER_HOOKS_DIR) if you use no hooks.`,
      )
      return
    }
    throw new HooksDirProbeError('lstat', hooksDir, err)
  }

  let dirStat = lst
  if (lst.isSymbolicLink()) {
    try {
      dirStat = await withTimeoutMs(
        statFn(hooksDir),
        timeoutMs,
        `[runner:hook] stat ${hooksDir}`,
      )
    } catch (err) {
      const code = errnoCode(err)
      if (code === 'ENOENT') {
        onStatus(
          `[runner:warn] --hooks-dir "${hooksDir}" does not exist, so no hooks are run from it. Correct the directory and restart the runner, or drop --hooks-dir (SELF_HOSTED_RUNNER_HOOKS_DIR) if you use no hooks.`,
        )
        return
      }
      if (code === 'EACCES' || code === 'EPERM') {
        onStatus(
          `[runner:warn] --hooks-dir "${hooksDir}" — the runner may not read it: see the volume's defaultMode and fsGroup`,
        )
        return
      }
      throw new HooksDirProbeError('stat', hooksDir, err)
    }
  }

  if (!dirStat.isDirectory()) {
    onStatus(
      `[runner:warn] --hooks-dir "${hooksDir}" is not a directory, so no hooks are run from it. Correct the directory and restart the runner, or drop --hooks-dir (SELF_HOSTED_RUNNER_HOOKS_DIR) if you use no hooks.`,
    )
    return
  }

  let entries: string[]
  try {
    entries = await withTimeoutMs(
      readdirFn(hooksDir),
      timeoutMs,
      `[runner:hook] readdir ${hooksDir}`,
    )
  } catch (err) {
    const code = errnoCode(err)
    if (code === 'EACCES' || code === 'EPERM') {
      onStatus(
        `[runner:warn] --hooks-dir "${hooksDir}" — the runner may not read it: see the volume's defaultMode and fsGroup`,
      )
      return
    }
    throw new HooksDirProbeError('readdir', hooksDir, err)
  }

  const entrySet = new Set(entries)
  for (const name of KNOWN_RUNNER_HOOK_NAMES) {
    if (!entrySet.has(name)) continue
    const hookPath = join(hooksDir, name)
    try {
      const st = await withTimeoutMs(
        statFn(hookPath),
        timeoutMs,
        `[runner:hook] stat ${hookPath}`,
      )
      if (!st.isFile()) continue
      await withTimeoutMs(
        accessFn(hookPath, fsConstants.X_OK),
        timeoutMs,
        `[runner:hook] access ${hookPath}`,
      )
    } catch (err) {
      const code = errnoCode(err)
      if (code === 'EACCES' || code === 'EPERM') {
        onStatus(
          `[runner:warn] hook "${hookPath}" is not executable (chmod +x ${hookPath}; for Kubernetes mounts set defaultMode: 0755)`,
        )
        continue
      }
      if (code === 'ENOENT') continue
      throw new HooksDirProbeError('access', hookPath, err)
    }
  }
}

/**
 * densable `vKn` + Official 2.1.345 (#261, #368) — resolve executable hook path
 * under hooksDir with bounded 60s probe timeout. Propagates HooksDirProbeError on
 * timeout or fatal I/O failure so session startup fails cleanly instead of hanging.
 */
export async function resolveHookPath(
  hooksDir: string | undefined,
  name: string,
  opts?: {
    timeoutMs?: number
    onStatus?: (msg: string) => void
    statFn?: typeof stat
    accessFn?: typeof access
  },
): Promise<string | null> {
  if (!hooksDir) return null
  const timeoutMs = opts?.timeoutMs ?? HOOKS_DIR_PROBE_TIMEOUT_MS
  const statFn = opts?.statFn ?? stat
  const accessFn = opts?.accessFn ?? access
  const path = join(hooksDir, name)
  try {
    const st = await withTimeoutMs(
      statFn(path),
      timeoutMs,
      `[runner:hook] lstat ${path}`,
    )
    if (!st.isFile()) return null
    await withTimeoutMs(
      accessFn(path, fsConstants.X_OK),
      timeoutMs,
      `[runner:hook] access ${path}`,
    )
    return path
  } catch (err) {
    if (isProbeTimeoutErr(err)) {
      throw new HooksDirProbeError('lstat', path, err)
    }
    const code = errnoCode(err)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null
    }
    if (code === 'EACCES' || code === 'EPERM') {
      opts?.onStatus?.(
        `[runner:warn] hook "${path}" is not executable (chmod +x ${path})`,
      )
      return null
    }
    throw new HooksDirProbeError('lstat', path, err)
  }
}

export { DEFAULT_CHECKOUT_HOOK_TIMEOUT_MS }

const CHECKOUT_HOOK_SIGTERM_GRACE_MS = 5_000
const CHECKOUT_HOOK_ABANDON_SETTLE_MS = 1_000
const CHECKOUT_HOOK_PIPE_WAIT_MS = 1_000

function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms % 60_000 === 0) return `${ms / 60_000}min`
  return ms % 1000 === 0 ? `${ms / 1000}s` : `${(ms / 1000).toFixed(1)}s`
}

export class CheckoutHookFailedError extends Error {
  readonly exitCode: number | null
  constructor(message: string, exitCode: number | null) {
    super(message)
    this.name = 'CheckoutHookFailedError'
    this.exitCode = exitCode
  }
}

export class CheckoutHookTimedOutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CheckoutHookTimedOutError'
  }
}

export type CheckoutHookOpts = {
  hookPath: string
  sessionId: string
  repoUrl: string
  repoRef?: string
  checkoutPath: string
  apiBaseUrl: string
  gitMountUrl: string
  sessionAccessToken: string
  cwd: string
  onStatus: (msg: string) => void
  onDebug: (msg: string) => void
  onStderrLine?: (line: string) => void
  signal?: AbortSignal
  timeoutMs?: number
  /** inject for tests */
  sigtermGraceMs?: number
  /** inject for tests */
  spawnFn?: typeof spawn
  skipGitVerify?: boolean
}

/**
 * Official 2.1.328 `Uan` (#680) — both `CLAUDE_RUNNER_SESSION_UUID` and
 * `CLAUDE_CODE_REMOTE_SESSION_UUID` are set for the session and its `checkout`,
 * `post-session`, and `spawn-runner` hooks.
 */
export function runnerSessionUuidEnv(sessionUuid: string | undefined): {
  CLAUDE_RUNNER_SESSION_UUID?: string
  CLAUDE_CODE_REMOTE_SESSION_UUID?: string
} {
  if (!sessionUuid) return {}
  return {
    CLAUDE_RUNNER_SESSION_UUID: sessionUuid,
    CLAUDE_CODE_REMOTE_SESSION_UUID: sessionUuid,
  }
}

/** Official 2.1.328 `zd` (#638) — 25s final save budget & extended disk-stall probe for post-session hook. */
export const POST_SESSION_FINAL_SAVE_BUDGET_MS = 25_000
export const POST_SESSION_DISK_PROBE_BASE_MS = 10_000
export const POST_SESSION_DISK_PROBE_MAX_MS = 60_000

/**
 * Official 2.1.328 (#638): when a post-session hook or final checkpoint is
 * configured, give the session-folder liveness probe up to
 * `max(10s, min(60s, floor(postSessionTimeoutMs / 2)))` (typically 30s — 25s
 * longer than a 5s probe on a dead disk) so brief disk stalls don't skip the
 * post-session hook.
 */
export function computePostSessionDiskProbeTimeoutMs(
  postSessionTimeoutMs: number,
  hasPostSessionHookOrSave: boolean,
): number {
  const extended = Math.max(
    POST_SESSION_DISK_PROBE_BASE_MS,
    Math.min(
      POST_SESSION_DISK_PROBE_MAX_MS,
      Math.floor(postSessionTimeoutMs / 2),
    ),
  )
  return hasPostSessionHookOrSave ? extended : POST_SESSION_DISK_PROBE_BASE_MS
}

/**
 * densable `H2h` — run checkout hook; require checkoutPath dir (+ .git unless skip).
 */
export async function runCheckoutHook(opts: CheckoutHookOpts): Promise<void> {
  const spawnFn = opts.spawnFn ?? spawn
  const env: NodeJS.ProcessEnv = {
    ...buildHookBaseEnv(process.env, 'before_session_claude'),
    CLAUDE_RUNNER_SESSION_ID: opts.sessionId.replace(/^cse_/, 'session_'),
    ...runnerSessionUuidEnv(remoteSessionUuidFromId(opts.sessionId)),
    CLAUDE_RUNNER_REPO_URL: opts.repoUrl,
    CLAUDE_RUNNER_REPO_REF: opts.repoRef ?? '',
    CLAUDE_RUNNER_CHECKOUT_PATH: opts.checkoutPath,
    CLAUDE_RUNNER_API_BASE_URL: opts.apiBaseUrl,
    CLAUDE_RUNNER_GIT_MOUNT_URL: opts.gitMountUrl,
    CLAUDE_CODE_SESSION_ACCESS_TOKEN: opts.sessionAccessToken,
  }
  opts.onStatus(
    `[runner:hook] checkout ${redactLogText(opts.repoUrl)} -> ${opts.checkoutPath} (via ${opts.hookPath})`,
  )
  const stderrTail: string[] = []
  let aborted = false
  let timedOut = false
  const sigtermGraceMs = opts.sigtermGraceMs ?? CHECKOUT_HOOK_SIGTERM_GRACE_MS
  const timeoutMs = opts.timeoutMs
  await new Promise<void>((resolve, reject) => {
    const child = spawnFn(opts.hookPath, [], {
      cwd: opts.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(process.platform !== 'win32' ? { detached: true } : undefined),
    })
    let finished = false
    let stopping = false
    let sigtermSent = false
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const clearAllTimers = (): void => {
      for (const t of timers.splice(0)) clearTimeout(t)
    }

    let stdoutBuf = ''
    let stderrBuf = ''
    let outputBytes = 0
    let outputCapped = false
    const onLines = (
      prevBuf: string,
      chunk: string,
      keepTail: boolean,
    ): string => {
      if (outputCapped) return ''
      outputBytes += chunk.length
      if (outputBytes > MAX_HOOK_OUTPUT_BYTES) {
        outputCapped = true
        opts.onStatus(
          `[runner:hook:checkout] output exceeded ${MAX_HOOK_OUTPUT_BYTES} bytes — draining remaining output without logging`,
        )
        return ''
      }
      const combined = prevBuf + chunk
      const parts = combined.split('\n')
      let rest = parts.pop() ?? ''
      if (rest.length > MAX_HOOK_LINE_BUFFER_BYTES) {
        parts.push(rest.slice(0, MAX_HOOK_LINE_BUFFER_BYTES))
        rest = ''
      }
      for (const line of parts) {
        const cleaned = redactLogText(line)
        opts.onDebug(`[runner:hook:checkout] ${cleaned}`)
        if (keepTail) {
          stderrTail.push(`${cleaned}\n`)
          opts.onStderrLine?.(cleaned)
        }
      }
      if (keepTail) {
        let total = stderrTail.reduce((n, s) => n + s.length, 0)
        while (total > 4096 && stderrTail.length > 1) {
          total -= stderrTail.shift()!.length
        }
      }
      return rest
    }
    child.stdout?.on('data', (d: Buffer | string) => {
      stdoutBuf = onLines(stdoutBuf, d.toString(), false)
    })
    child.stderr?.on('data', (d: Buffer | string) => {
      stderrBuf = onLines(stderrBuf, d.toString(), true)
    })

    let onAbort = (): void => {}

    const settle = (code: number | null, abandonNote?: string): void => {
      if (finished) return
      finished = true
      clearAllTimers()
      opts.signal?.removeEventListener('abort', onAbort)
      if (abandonNote !== undefined) {
        opts.onStatus(`[runner:hook:checkout] ${abandonNote}`)
        child.stdout?.destroy()
        child.stderr?.destroy()
      }
      if (stdoutBuf) {
        opts.onDebug(`[runner:hook:checkout] ${redactLogText(stdoutBuf)}`)
      }
      if (stderrBuf) {
        const cleaned = redactLogText(stderrBuf)
        opts.onDebug(`[runner:hook:checkout] ${cleaned}`)
        stderrTail.push(cleaned)
        opts.onStderrLine?.(cleaned)
      }
      const tail = stderrTail.join('').slice(-4096)
      if (timedOut) {
        if (tail.trim() !== '') {
          const cleanTail = redactLogText(tail).trimEnd()
          const snippet =
            cleanTail.length > 1500 ? `…${cleanTail.slice(-1500)}` : cleanTail
          opts.onStatus(
            `[runner:hook:checkout] the hook's last output before the time limit: ${snippet.replace(/\s*[\r\n]+\s*/g, ' | ')}`,
          )
        }
        reject(
          new CheckoutHookTimedOutError(
            `checkout hook timed out after ${formatDurationMs(timeoutMs ?? 0)} (the runner's --checkout-hook-timeout-min limit)`,
          ),
        )
      } else if (aborted) {
        reject(new Error('checkout hook aborted'))
      } else if (code === 0) {
        resolve()
      } else {
        reject(
          new CheckoutHookFailedError(
            `checkout hook failed (exit ${code}): ${tail}`,
            code,
          ),
        )
      }
    }

    const isAlive = (): boolean =>
      child.exitCode === null && child.signalCode === null

    const killTree = (sig: 'SIGTERM' | 'SIGKILL', reason: string): void => {
      const pid = child.pid
      if (pid === undefined || !isAlive()) return
      let sent = false
      if (process.platform !== 'win32') {
        try {
          process.kill(-pid, sig)
          sent = true
        } catch {
          /* fall back to direct child.kill */
        }
      }
      if (!sent) {
        try {
          sent = child.kill(sig)
        } catch {
          /* ignore */
        }
      }
      if (sent) sigtermSent = true
      opts.onDebug(
        sent
          ? `[runner:hook:checkout] ${reason}, sending ${sig} to the hook's process tree (pid=${pid})`
          : `[runner:hook:checkout] ${reason}, but the hook process could no longer be sent ${sig}`,
      )
    }

    const abandon = (): void => {
      if (finished) return
      const stillAlive = isAlive()
      if (stillAlive && typeof child.unref === 'function') {
        child.unref()
      }
      settle(
        child.exitCode,
        stillAlive
          ? 'hook process did not exit after SIGTERM and then SIGKILL; abandoning it, and not waiting for its output pipes to close'
          : `hook exited (status ${child.exitCode ?? child.signalCode}) but a process it started still holds its output pipes; not waiting for them to close`,
      )
    }

    const stopHook = (reason: string): void => {
      if (stopping || finished) return
      if (!isAlive()) {
        opts.onStatus(
          `[runner:hook:checkout] ${reason}, but the hook has already exited and there is nothing left to stop; still waiting for its output pipes to close`,
        )
        return
      }
      stopping = true
      killTree('SIGTERM', reason)
      timers.push(
        setTimeout(() => {
          killTree('SIGKILL', 'still running after SIGTERM')
          timers.push(setTimeout(abandon, CHECKOUT_HOOK_ABANDON_SETTLE_MS))
        }, sigtermGraceMs),
      )
    }

    onAbort = (): void => {
      aborted = true
      stopHook('abort received')
    }
    if (opts.signal?.aborted) onAbort()
    else opts.signal?.addEventListener('abort', onAbort, { once: true })

    if (timeoutMs !== undefined && timeoutMs > 0) {
      timers.push(
        setTimeout(
          () => {
            if (finished || aborted || !isAlive()) return
            timedOut = true
            opts.onStatus(
              `[runner:hook:checkout] timed out after ${formatDurationMs(timeoutMs)} (--checkout-hook-timeout-min) — stopping the hook and failing this session's setup`,
            )
            stopHook(`timed out after ${formatDurationMs(timeoutMs)}`)
          },
          Math.min(timeoutMs, 2_147_483_647),
        ),
      )
    }

    child.on('error', err => {
      if (finished) return
      finished = true
      clearAllTimers()
      opts.signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
    child.on('exit', code => {
      if (finished) return
      if (sigtermSent) {
        timers.push(
          setTimeout(
            () =>
              settle(
                code,
                `hook exited (status ${code ?? child.signalCode}) but a process it started still holds its output pipes; not waiting for them to close`,
              ),
            CHECKOUT_HOOK_PIPE_WAIT_MS,
          ),
        )
      }
    })
    child.on('close', code => {
      settle(code)
    })
  })

  let st: Awaited<ReturnType<typeof stat>>
  try {
    st = await withTimeoutMs(
      stat(opts.checkoutPath),
      HOOK_STAT_TIMEOUT_MS,
      `stat ${opts.checkoutPath}`,
    )
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error(
        `checkout hook exited 0 but ${opts.checkoutPath} does not exist`,
      )
    }
    throw err
  }
  if (!st.isDirectory()) {
    throw new Error(
      `checkout hook exited 0 but ${opts.checkoutPath} is not a directory`,
    )
  }
  const skipGit =
    opts.skipGitVerify === true ||
    process.env.CLAUDE_RUNNER_SKIP_GIT_VERIFY === '1'
  if (!skipGit) {
    try {
      await withTimeoutMs(
        stat(join(opts.checkoutPath, '.git')),
        HOOK_STAT_TIMEOUT_MS,
        `stat ${opts.checkoutPath}/.git`,
      )
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(
          `checkout hook succeeded but ${opts.checkoutPath}/.git is missing (for non-git SCMs, set CLAUDE_RUNNER_SKIP_GIT_VERIFY=1 in the runner's environment)`,
        )
      }
      throw err
    }
  }
}

export type PostSessionHookOpts = {
  hookPath: string
  sessionId: string
  exitReason: string
  debugLogPath: string
  workspacePaths: string[]
  apiBaseUrl: string
  sessionAccessToken: string
  cwd: string
  timeoutMs: number
  onStatus: (msg: string) => void
  onDebug: (msg: string) => void
  /**
   * densable `clientPlatform` → `yCr` → `CLAUDE_RUNNER_CLIENT_PLATFORM`.
   * Omitted / rejected values leave the env unset.
   */
  clientPlatform?: string
  /** Optional shutdown signal to terminate hook promptly (#265) */
  signal?: AbortSignal
  /** Override exit pipe grace wait in ms for tests (#265) */
  exitPipeGraceMs?: number
  /** inject for tests */
  spawnFn?: typeof spawn
}

/** densable `Jeu` — charset gate for env-exportable client_platform */
export const CLIENT_PLATFORM_ENV_RE = /^[A-Za-z0-9_.-]{1,64}$/

/**
 * densable `yCr` — exportable client platform for hook env.
 * Returns undefined for empty / "unknown" / charset rejects / leading "-" / "."/"..".
 */
export function formatClientPlatformForEnv(
  platform?: string,
): string | undefined {
  if (
    !platform ||
    platform === 'unknown' ||
    !CLIENT_PLATFORM_ENV_RE.test(platform) ||
    platform.startsWith('-') ||
    /^\.{1,2}$/.test(platform)
  ) {
    return undefined
  }
  return platform
}

/**
 * densable `M2h` / `jxy` — post-session hook (best-effort; never throws to caller).
 * detached process group; SIGTERM then SIGKILL; ignore failures.
 * Increments host inFlight on spawn and decrements on settle (`Bxy`/`Uxy`).
 */
export async function runPostSessionHook(
  opts: PostSessionHookOpts,
): Promise<void> {
  const spawnFn = opts.spawnFn ?? spawn
  const clientPlatformEnv = formatClientPlatformForEnv(opts.clientPlatform)
  const env: NodeJS.ProcessEnv = {
    ...buildHookBaseEnv(process.env, 'after_session_claude'),
    CLAUDE_RUNNER_SESSION_ID: opts.sessionId.replace(/^cse_/, 'session_'),
    ...runnerSessionUuidEnv(remoteSessionUuidFromId(opts.sessionId)),
    CLAUDE_RUNNER_EXIT_REASON: opts.exitReason,
    CLAUDE_RUNNER_DEBUG_LOG_PATH: opts.debugLogPath,
    CLAUDE_RUNNER_WORKSPACE_PATHS: opts.workspacePaths.join(':'),
    CLAUDE_RUNNER_API_BASE_URL: opts.apiBaseUrl,
    ...(clientPlatformEnv !== undefined
      ? { CLAUDE_RUNNER_CLIENT_PLATFORM: clientPlatformEnv }
      : {}),
    CLAUDE_CODE_SESSION_ACCESS_TOKEN: opts.sessionAccessToken,
  }
  opts.onStatus(
    `[runner:hook] post-session hook starting (session exit: ${opts.exitReason}, budget ${opts.timeoutMs}ms, via ${opts.hookPath})`,
  )
  const started = Date.now()
  let settle!: () => void
  const done = new Promise<void>(r => {
    settle = r
  })
  const child = spawnFn(opts.hookPath, [], {
    cwd: opts.cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    detached: true,
  })
  const inFlight = getPostSessionHookInFlight()
  inFlight.increment()
  let finished = false
  let timedOut = false
  let aborted = false
  const timers: Array<ReturnType<typeof setTimeout>> = []
  let onAbort = (): void => {}
  const releaseChildPipes = (): void => {
    try {
      child.stdout?.removeAllListeners('data')
      child.stdout?.destroy()
    } catch {
      /* ignore */
    }
    try {
      child.stderr?.removeAllListeners('data')
      child.stderr?.destroy()
    } catch {
      /* ignore */
    }
    if (typeof child.unref === 'function') {
      child.unref()
    }
  }
  const finish = (releasePipes = false): void => {
    if (finished) return
    finished = true
    inFlight.decrement()
    for (const t of timers) clearTimeout(t)
    opts.signal?.removeEventListener('abort', onAbort)
    if (releasePipes) {
      releaseChildPipes()
    }
    settle()
  }
  const killGroup = (sig: NodeJS.Signals): void => {
    const pid = child.pid
    if (pid === undefined) {
      child.kill(sig)
      return
    }
    if (pid <= 1) return
    try {
      process.kill(-pid, sig)
    } catch {
      child.kill(sig)
    }
  }
  onAbort = (): void => {
    if (finished || aborted) return
    aborted = true
    if (child.exitCode === null && child.signalCode === null) {
      opts.onDebug(
        `[runner:hook:post-session] shutdown signal received, sending SIGTERM to the hook's process group (pgid=${child.pid})`,
      )
      killGroup('SIGTERM')
      timers.push(
        setTimeout(() => {
          if (finished) return
          killGroup('SIGKILL')
          finish(true)
        }, POST_SESSION_SIGKILL_GRACE_MS),
      )
    } else {
      finish(true)
    }
  }
  if (opts.signal?.aborted) onAbort()
  else opts.signal?.addEventListener('abort', onAbort, { once: true })

  const budget = opts.timeoutMs > 0 ? opts.timeoutMs : 1
  timers.push(
    setTimeout(() => {
      if (child.exitCode !== null || child.signalCode !== null) return
      timedOut = true
      opts.onDebug(
        `[runner:hook:post-session] timed out after ${budget}ms, sending SIGTERM to the hook's process group (pgid=${child.pid})`,
      )
      killGroup('SIGTERM')
    }, budget),
  )
  timers.push(
    setTimeout(
      () => {
        if (!timedOut) return
        opts.onDebug(
          `[runner:hook:post-session] still running after SIGTERM, sending SIGKILL to the hook's process group (pgid=${child.pid})`,
        )
        killGroup('SIGKILL')
      },
      Math.min(budget + POST_SESSION_SIGKILL_GRACE_MS, 2_147_483_647),
    ),
  )
  timers.push(
    setTimeout(
      () => {
        opts.onStatus(
          `[runner:hook:post-session] resolved without 'close' (${Date.now() - started}ms, a process it started still holds its output pipe; ignored)`,
        )
        finish(true)
      },
      Math.min(budget + POST_SESSION_SIGKILL_GRACE_MS + 1000, 2_147_483_647),
    ),
  )

  let stdoutBuf = ''
  let stderrBuf = ''
  let outputBytes = 0
  let outputCapped = false
  const onLines = (prevBuf: string, chunk: string): string => {
    if (outputCapped) return ''
    outputBytes += chunk.length
    if (outputBytes > MAX_HOOK_OUTPUT_BYTES) {
      outputCapped = true
      opts.onStatus(
        `[runner:hook:post-session] output exceeded ${MAX_HOOK_OUTPUT_BYTES} bytes — draining remaining output without logging`,
      )
      return ''
    }
    const combined = prevBuf + chunk
    const parts = combined.split('\n')
    let rest = parts.pop() ?? ''
    if (rest.length > MAX_HOOK_LINE_BUFFER_BYTES) {
      parts.push(rest.slice(0, MAX_HOOK_LINE_BUFFER_BYTES))
      rest = ''
    }
    for (const line of parts) {
      opts.onDebug(`[runner:hook:post-session] ${redactLogText(line)}`)
    }
    return rest
  }
  child.stdout?.on('data', (d: Buffer | string) => {
    stdoutBuf = onLines(stdoutBuf, d.toString())
  })
  child.stderr?.on('data', (d: Buffer | string) => {
    stderrBuf = onLines(stderrBuf, d.toString())
  })
  child.on('error', err => {
    opts.onStatus(
      `[runner:hook:post-session] spawn error (ignored): ${redactLogText(err instanceof Error ? err.message : String(err))}`,
    )
    finish(true)
  })
  // Official 2.1.345 (#265): if the hook exits while a background child it
  // started still holds its stdout/stderr pipe, release and unref pipes after
  // a brief grace so the runner never hangs on exit.
  const exitPipeGraceMs =
    opts.exitPipeGraceMs ?? POST_SESSION_EXIT_PIPE_GRACE_MS
  child.on('exit', code => {
    if (finished) return
    timers.push(
      setTimeout(() => {
        if (finished) return
        const ms = Date.now() - started
        opts.onStatus(
          `[runner:hook:post-session] exited ${code ?? 'via signal'} (${ms}ms) but a process it started still holds its output pipe — releasing pipe and continuing`,
        )
        finish(true)
      }, exitPipeGraceMs),
    )
  })
  child.on('close', code => {
    if (stdoutBuf) {
      opts.onDebug(`[runner:hook:post-session] ${redactLogText(stdoutBuf)}`)
    }
    if (stderrBuf) {
      opts.onDebug(`[runner:hook:post-session] ${redactLogText(stderrBuf)}`)
    }
    const ms = Date.now() - started
    if (timedOut) {
      opts.onStatus(
        `[runner:hook:post-session] killed after timeout (${ms}ms, ignored)`,
      )
    } else if (code !== 0) {
      opts.onStatus(
        `[runner:hook:post-session] exited ${code ?? 'via signal'} (${ms}ms, ignored)`,
      )
    } else {
      opts.onStatus(`[runner:hook:post-session] done (exit 0, ${ms}ms)`)
    }
    finish(false)
  })
  await done
}

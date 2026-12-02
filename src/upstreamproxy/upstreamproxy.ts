/**
 * CCR upstreamproxy — container-side wiring.
 *
 * When running inside a CCR session container with upstreamproxy configured,
 * this module:
 *   1. Reads the session token from /run/ccr/session_token
 *   2. Sets prctl(PR_SET_DUMPABLE, 0) to block same-UID ptrace of the heap
 *   3. Downloads the upstreamproxy CA cert and concatenates it with the
 *      system bundle so curl/gh/python trust the MITM proxy
 *   4. Starts a local CONNECT→WebSocket relay (see relay.ts)
 *   5. Unlinks the token file (token stays heap-only; file is gone before
 *      the agent loop can see it, but only after the relay is confirmed up
 *      so a supervisor restart can retry)
 *   6. Exposes HTTPS_PROXY / SSL_CERT_FILE env vars for all agent subprocesses
 *
 * Every step fails open: any error logs a warning and disables the proxy.
 * A broken proxy setup must never break an otherwise-working session.
 *
 * Design doc: api-go/ccr/docs/plans/CCR_AUTH_DESIGN.md § "Week-1 pilot scope".
 */

import { X509Certificate } from 'crypto'
import { lstatSync, readFileSync, realpathSync } from 'fs'
import { mkdir, readFile, unlink, writeFile } from 'fs/promises'
import { createRequire } from 'module'
import { homedir } from 'os'
import { dirname, isAbsolute, join, resolve } from 'path'
import { fileURLToPath } from 'url'
import { registerCleanup } from '../utils/cleanupRegistry.js'
import { logForDebugging } from '../utils/debug.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { isENOENT } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import {
  getBootstrapSessionHost,
  hasActiveSessionAls,
  HostSlot,
  ofDefaultHost,
} from '../utils/sessionHost.js'
import { NO_PROXY_EMBEDDED } from '../utils/agentProxy/noProxy.js'
import {
  agentProxyReadmePath,
  buildAgentProxyEnvNote,
  buildAgentProxyReadme,
  setAgentProxyNote,
} from './agentProxyPrompt.js'
import { startUpstreamProxyRelay } from './relay.js'

export const SESSION_TOKEN_PATH = '/run/ccr/session_token'
const SYSTEM_CA_BUNDLE = '/etc/ssl/certs/ca-certificates.crt'

/**
 * densable 2.1.239 G1s (embedded). Only API anthropic hosts bypass the
 * session proxy — www / docs / apex go through (#56).
 */
const NO_PROXY_LIST = NO_PROXY_EMBEDDED

type UpstreamProxyState = {
  enabled: boolean
  port?: number
  caBundlePath?: string
}

const upstreamProxyHostSlot = new HostSlot<{
  state: UpstreamProxyState | undefined
}>(() => ({
  state: undefined,
}))

function getUpstreamProxyHostState(): {
  state: UpstreamProxyState | undefined
} {
  return upstreamProxyHostSlot.of(getBootstrapSessionHost())
}

function getEffectiveUpstreamProxyState(): UpstreamProxyState {
  const local = upstreamProxyHostSlot.peek(getBootstrapSessionHost())?.state
  if (local !== undefined) return local
  return ofDefaultHost(upstreamProxyHostSlot).state ?? { enabled: false }
}

/**
 * Initialize upstreamproxy. Called once from init.ts. Safe to call when the
 * feature is off or the token file is absent — returns {enabled: false}.
 *
 * Overridable paths are for tests; production uses the defaults.
 */
export async function initUpstreamProxy(opts?: {
  tokenPath?: string
  systemCaPath?: string
  caBundlePath?: string
  ccrBaseUrl?: string
}): Promise<UpstreamProxyState> {
  const hostState = getUpstreamProxyHostState()
  // Official REMOTE densable.
  let isRemote = isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
  try {
    const { isRemoteEnvEnabled } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../utils/residualFinalEnvGates.js') as typeof import('../utils/residualFinalEnvGates.js')
    isRemote = isRemoteEnvEnabled()
  } catch {
    // keep raw env fallback
  }
  if (!isRemote) {
    return hostState.state ?? { enabled: false }
  }
  // CCR evaluates ccr_upstream_proxy_enabled server-side (where GrowthBook is
  // warm) and injects this env var via StartupContext.EnvironmentVariables.
  // Every CCR session is a fresh container with no GB cache, so a client-side
  // GB check here always returned the default (false).
  if (!isEnvTruthy(process.env.CCR_UPSTREAM_PROXY_ENABLED)) {
    return hostState.state ?? { enabled: false }
  }

  const sessionId = process.env.CLAUDE_CODE_REMOTE_SESSION_ID
  if (!sessionId) {
    logForDebugging(
      '[upstreamproxy] CLAUDE_CODE_REMOTE_SESSION_ID unset; proxy disabled',
      { level: 'warn' },
    )
    return hostState.state ?? { enabled: false }
  }

  const tokenPath = opts?.tokenPath ?? SESSION_TOKEN_PATH
  const token = await readToken(tokenPath)
  if (!token) {
    logForDebugging('[upstreamproxy] no session token file; proxy disabled')
    return hostState.state ?? { enabled: false }
  }

  const nonDumpable = setNonDumpable()
  if (
    !nonDumpable.applied &&
    isEnvTruthy(process.env.CLAUDE_CODE_UPSTREAMPROXY_REQUIRE_NONDUMPABLE)
  ) {
    logForDebugging(
      `[upstreamproxy] refusing to enable proxy because PR_SET_DUMPABLE=0 could not be applied (${nonDumpable.reason}) and CLAUDE_CODE_UPSTREAMPROXY_REQUIRE_NONDUMPABLE is set`,
      { level: 'error' },
    )
    return hostState.state ?? { enabled: false }
  }

  // CCR injects ANTHROPIC_BASE_URL via StartupContext (sessionExecutor.ts /
  // sessionHandler.ts). getOauthConfig() is wrong here: it keys off
  // USER_TYPE + USE_{LOCAL,STAGING}_OAUTH, none of which the container sets,
  // so it always returned the prod URL and the CA fetch 404'd.
  const baseUrl = (
    opts?.ccrBaseUrl ??
    process.env.ANTHROPIC_BASE_URL ??
    'https://api.anthropic.com'
  ).replace(/\/+$/, '')
  const caBundlePath =
    opts?.caBundlePath ?? join(homedir(), '.ccr', 'ca-bundle.crt')

  const caOk = await downloadCaBundle(
    baseUrl,
    opts?.systemCaPath ?? SYSTEM_CA_BUNDLE,
    caBundlePath,
  )
  if (!caOk) return hostState.state ?? { enabled: false }

  try {
    const wsUrl = baseUrl.replace(/^http/, 'ws') + '/v1/code/upstreamproxy/ws'
    const relay = await startUpstreamProxyRelay({ wsUrl, sessionId, token })
    registerCleanup(async () => {
      setAgentProxyNote(undefined)
      relay.stop()
    })
    hostState.state = { enabled: true, port: relay.port, caBundlePath }
    logForDebugging(`[upstreamproxy] enabled on 127.0.0.1:${relay.port}`)
    // densable 2.1.251 #48: An README + xe/Ept note (before agent tools run).
    // Gold: Ept(xe(y,void 0)) then ee(U, An(port,y)) then Ept(xe(y,U)).
    setAgentProxyNote(buildAgentProxyEnvNote(caBundlePath))
    const readmePath = agentProxyReadmePath(caBundlePath)
    void writeFile(
      readmePath,
      buildAgentProxyReadme(relay.port, caBundlePath),
      'utf8',
    )
      .then(() => {
        if (!hostState.state?.enabled || hostState.state.port !== relay.port)
          return
        setAgentProxyNote(buildAgentProxyEnvNote(caBundlePath, readmePath))
      })
      .catch((err: unknown) => {
        logForDebugging(
          `[upstreamproxy] README write failed: ${err instanceof Error ? err.message : String(err)}`,
          { level: 'warn' },
        )
        if (!hostState.state?.enabled || hostState.state.port !== relay.port)
          return
        setAgentProxyNote(buildAgentProxyEnvNote(caBundlePath))
      })
    // Only unlink after the listener is up: if CA download or listen()
    // fails, a supervisor restart can retry with the token still on disk.
    await unlink(tokenPath).catch(() => {
      logForDebugging('[upstreamproxy] token file unlink failed', {
        level: 'warn',
      })
    })
  } catch (err) {
    logForDebugging(
      `[upstreamproxy] relay start failed: ${err instanceof Error ? err.message : String(err)}; proxy disabled`,
      { level: 'warn' },
    )
  }

  return hostState.state ?? { enabled: false }
}

/**
 * Env vars to merge into every agent subprocess. Empty when the proxy is
 * disabled. Called from subprocessEnv() so Bash/MCP/LSP/hooks all inherit
 * the same recipe.
 */
export function getUpstreamProxyEnv(): Record<string, string> {
  const state = getEffectiveUpstreamProxyState()
  if (!state.enabled || !state.port || !state.caBundlePath) {
    // Child CLI processes can't re-initialize the relay (token file was
    // unlinked by the parent), but the parent's relay is still running and
    // reachable at 127.0.0.1:<port>. If we inherited proxy vars from the
    // parent (HTTPS_PROXY + SSL_CERT_FILE both set), pass them through so
    // our subprocesses also route through the parent's relay.
    if (process.env.HTTPS_PROXY && process.env.SSL_CERT_FILE) {
      const inherited: Record<string, string> = {}
      for (const key of [
        'HTTPS_PROXY',
        'https_proxy',
        'NO_PROXY',
        'no_proxy',
        'SSL_CERT_FILE',
        'NODE_EXTRA_CA_CERTS',
        'REQUESTS_CA_BUNDLE',
        'CURL_CA_BUNDLE',
      ]) {
        if (process.env[key]) inherited[key] = process.env[key]
      }
      return inherited
    }
    return {}
  }
  const proxyUrl = `http://127.0.0.1:${state.port}`
  // HTTPS only: the relay handles CONNECT and nothing else. Plain HTTP has
  // no credentials to inject, so routing it through the relay would just
  // break the request with a 405.
  return {
    HTTPS_PROXY: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: NO_PROXY_LIST,
    no_proxy: NO_PROXY_LIST,
    SSL_CERT_FILE: state.caBundlePath,
    NODE_EXTRA_CA_CERTS: state.caBundlePath,
    REQUESTS_CA_BUNDLE: state.caBundlePath,
    CURL_CA_BUNDLE: state.caBundlePath,
  }
}

/** Test-only: reset module state between test cases. */
export function resetUpstreamProxyForTests(): void {
  getUpstreamProxyHostState().state = hasActiveSessionAls()
    ? { enabled: false }
    : undefined
  setAgentProxyNote(undefined)
}

async function readToken(path: string): Promise<string | null> {
  try {
    const raw = await readFile(path, 'utf8')
    return raw.trim() || null
  } catch (err) {
    if (isENOENT(err)) return null
    logForDebugging(
      `[upstreamproxy] token read failed: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
    return null
  }
}

export type NonDumpableResult =
  | { applied: true; method: 'bun:ffi' | 'node:native' | 'not_linux' }
  | {
      applied: false
      reason: string
      yamaPtraceRestricted: boolean
    }

const PR_SET_DUMPABLE = 4
const LINUX_LIBC_CANDIDATES = [
  'libc.so.6',
  'libc.musl-x86_64.so.1',
  'libc.musl-aarch64.so.1',
  'libc.so',
] as const
const MAX_CA_BUNDLE_BYTES = 1_048_576

function isYamaPtraceRestricted(): boolean {
  try {
    const raw = readFileSync(
      '/proc/sys/kernel/yama/ptrace_scope',
      'utf8',
    ).trim()
    const scope = Number.parseInt(raw, 10)
    return Number.isFinite(scope) && scope >= 1
  } catch {
    return false
  }
}

function isTrustedNativePath(
  filePath: string,
  opts: { requireNodeExt: boolean; allowSameUidForTests?: boolean },
): boolean {
  if (!filePath || filePath.includes('\0') || !isAbsolute(filePath)) {
    return false
  }
  if (resolve(filePath) !== filePath) return false
  if (opts.requireNodeExt && !filePath.endsWith('.node')) return false
  const allowSameUid = opts.allowSameUidForTests === true
  const currentUid =
    typeof process.getuid === 'function' ? process.getuid() : -1
  if (!allowSameUid && currentUid < 0) return false
  const isTrustedUid = (ownerUid: number): boolean =>
    ownerUid === 0 || (allowSameUid && ownerUid === currentUid)

  try {
    const st = lstatSync(filePath)
    if (!st.isFile() || st.isSymbolicLink()) return false
    if (!isTrustedUid(st.uid)) return false
    if ((st.mode & 0o022) !== 0) return false

    // Walk every ancestor directory up to `/` verifying non-symlink, safe
    // ownership, and non-group/world-writable (except sticky root-owned dirs).
    let cur = dirname(filePath)
    while (true) {
      const dirStat = lstatSync(cur)
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false
      if (!isTrustedUid(dirStat.uid)) return false
      const isStickySystemRoot =
        dirStat.uid === 0 && (dirStat.mode & 0o1000) !== 0
      if ((dirStat.mode & 0o022) !== 0 && !isStickySystemRoot) return false
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
    }

    if (realpathSync(filePath) !== filePath) return false
    return true
  } catch {
    return false
  }
}

export function isTrustedNativeAddonPath(
  addonPath: string,
  opts?: { allowSameUidForTests?: boolean },
): boolean {
  return isTrustedNativePath(addonPath, {
    requireNodeExt: true,
    allowSameUidForTests: opts?.allowSameUidForTests,
  })
}

function resolveTrustedKoffiEntry(
  moduleDir: string,
  allowSameUidForTests: boolean,
): string | undefined {
  const pkgName = ['kof', 'fi'].join('')
  const searchBases: string[] = []
  let cur = moduleDir
  while (true) {
    searchBases.push(join(cur, 'node_modules', pkgName))
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  for (const sysBase of [
    '/usr/lib/node_modules',
    '/usr/local/lib/node_modules',
  ]) {
    const candidate = join(sysBase, pkgName)
    if (!searchBases.includes(candidate)) searchBases.push(candidate)
  }
  for (const pkgDir of searchBases) {
    const pkgJsonPath = join(pkgDir, 'package.json')
    if (
      !isTrustedNativePath(pkgJsonPath, {
        requireNodeExt: false,
        allowSameUidForTests,
      })
    ) {
      continue
    }
    let mainRel = 'index.js'
    try {
      const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        main?: unknown
      }
      if (typeof parsed.main === 'string' && parsed.main.trim() !== '') {
        mainRel = parsed.main.trim()
      }
    } catch {
      continue
    }
    const entryPath = resolve(pkgDir, mainRel)
    if (entryPath !== pkgDir && !entryPath.startsWith(`${pkgDir}/`)) {
      continue
    }
    if (
      isTrustedNativePath(entryPath, {
        requireNodeExt: false,
        allowSameUidForTests,
      })
    ) {
      return entryPath
    }
  }
  return undefined
}

type NativePrctlModule = {
  setNonDumpable?: () => number | boolean
  prctl?: (
    option: number,
    arg2: number,
    arg3: number,
    arg4: number,
    arg5: number,
  ) => number
}

type KoffiLike = {
  load: (libName: string) => {
    func: (
      sig: string,
    ) => (
      option: number,
      arg2: number,
      arg3: number,
      arg4: number,
      arg5: number,
    ) => number
  }
}

function tryNodeNativePrctl(
  nodeRequire: NodeRequire,
  addonPath: string | undefined,
  opts?: {
    hasCustomRequire?: boolean
    allowSameUidForTests?: boolean
  },
): { applied: true } | { applied: false; reason: string } {
  const errors: string[] = []
  const allowSameUid = opts?.allowSameUidForTests === true

  // 1. Optional container-installed native addon (CLAUDE_CODE_PRCTL_ADDON)
  if (addonPath) {
    if (
      !isTrustedNativeAddonPath(addonPath, {
        allowSameUidForTests: allowSameUid,
      })
    ) {
      errors.push(`untrusted CLAUDE_CODE_PRCTL_ADDON path: ${addonPath}`)
    } else {
      try {
        const mod = nodeRequire(addonPath) as NativePrctlModule
        if (typeof mod.setNonDumpable === 'function') {
          const rc = mod.setNonDumpable()
          if (rc === 0 || rc === true) return { applied: true }
          errors.push(`addon.setNonDumpable returned ${String(rc)}`)
        } else if (typeof mod.prctl === 'function') {
          const rc = mod.prctl(PR_SET_DUMPABLE, 0, 0, 0, 0)
          if (rc === 0) return { applied: true }
          errors.push(`addon.prctl returned ${rc}`)
        } else {
          errors.push('addon exports neither setNonDumpable nor prctl')
        }
      } catch (err) {
        errors.push(
          `addon load failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  // 2. Optional koffi FFI binding if installed in the Node runtime environment.
  // In production, never resolve a bare package name through NODE_PATH; locate
  // koffi strictly under trusted ancestor/system node_modules directories.
  try {
    const optionalFfiPkg = ['kof', 'fi'].join('')
    let koffiSpecifier: string | undefined
    if (opts?.hasCustomRequire) {
      koffiSpecifier = optionalFfiPkg
    } else {
      const moduleDir = dirname(fileURLToPath(import.meta.url))
      koffiSpecifier = resolveTrustedKoffiEntry(moduleDir, allowSameUid)
    }
    if (!koffiSpecifier) {
      errors.push('koffi not installed')
    } else {
      const koffi = nodeRequire(koffiSpecifier) as KoffiLike
      if (koffi && typeof koffi.load === 'function') {
        for (const libName of LINUX_LIBC_CANDIDATES) {
          try {
            const lib = koffi.load(libName)
            const prctlFn = lib.func(
              'int prctl(int option, unsigned long arg2, unsigned long arg3, unsigned long arg4, unsigned long arg5)',
            )
            const rc = prctlFn(PR_SET_DUMPABLE, 0, 0, 0, 0)
            if (rc === 0) return { applied: true }
            errors.push(`koffi ${libName} prctl returned ${rc}`)
          } catch (err) {
            errors.push(
              `koffi ${libName}: ${err instanceof Error ? err.message : String(err)}`,
            )
          }
        }
      }
    }
  } catch {
    errors.push('koffi not installed')
  }

  return {
    applied: false,
    reason: errors.join('; ') || 'no Node prctl mechanism available',
  }
}

/**
 * prctl(PR_SET_DUMPABLE, 0) via libc FFI (Bun) or Node native/koffi binding.
 * Blocks same-UID ptrace of this process so a prompt-injected `gdb -p $PPID`
 * can't scrape the token from the heap. On Linux, logs a high-severity warning
 * if dumpability protection cannot be applied instead of silently no-oping.
 */
export function setNonDumpable(opts?: {
  platform?: NodeJS.Platform
  isBun?: boolean
  nodeRequire?: NodeRequire
  addonPath?: string
  checkYama?: () => boolean
  /** Test-only seam: allow current non-root UID to own test addon files. */
  allowSameUidForTests?: boolean
}): NonDumpableResult {
  const platform = opts?.platform ?? process.platform
  if (platform !== 'linux') {
    return { applied: true, method: 'not_linux' }
  }
  const isBun = opts?.isBun ?? typeof Bun !== 'undefined'

  if (isBun) {
    const bunErrors: string[] = []
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const ffi = require('bun:ffi') as typeof import('bun:ffi')
      for (const libName of LINUX_LIBC_CANDIDATES) {
        try {
          const lib = ffi.dlopen(libName, {
            prctl: {
              args: ['int', 'u64', 'u64', 'u64', 'u64'],
              returns: 'int',
            },
          } as const)
          try {
            const rc = lib.symbols.prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n)
            if (rc === 0) {
              return { applied: true, method: 'bun:ffi' }
            }
            bunErrors.push(`${libName} returned ${rc}`)
          } finally {
            lib.close?.()
          }
        } catch (err) {
          bunErrors.push(
            `${libName}: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
    } catch (err) {
      bunErrors.push(
        `bun:ffi unavailable: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    const yamaPtraceRestricted = (opts?.checkYama ?? isYamaPtraceRestricted)()
    const reason = bunErrors.join('; ') || 'prctl(PR_SET_DUMPABLE, 0) failed'
    const msg =
      `[upstreamproxy] SECURITY WARNING: failed to set prctl(PR_SET_DUMPABLE, 0) under Bun (${reason}); ` +
      `yama ptrace_scope restricted=${yamaPtraceRestricted}`
    logForDebugging(msg, { level: 'error' })
    logError(new Error(msg))
    return { applied: false, reason, yamaPtraceRestricted }
  }

  // Node.js path on Linux: attempt optional native addon / koffi binding.
  const hasCustomRequire = opts?.nodeRequire !== undefined
  const nodeReq = opts?.nodeRequire ?? createRequire(import.meta.url)
  const addonPath = opts?.addonPath ?? process.env.CLAUDE_CODE_PRCTL_ADDON
  const nodeResult = tryNodeNativePrctl(nodeReq, addonPath, {
    hasCustomRequire,
    allowSameUidForTests: opts?.allowSameUidForTests,
  })
  if (nodeResult.applied) {
    return { applied: true, method: 'node:native' }
  }

  const yamaPtraceRestricted = (opts?.checkYama ?? isYamaPtraceRestricted)()
  const msg =
    `[upstreamproxy] SECURITY WARNING: prctl(PR_SET_DUMPABLE, 0) could not be applied under Node.js ` +
    `(${nodeResult.reason}); yama ptrace_scope restricted=${yamaPtraceRestricted}. ` +
    `Configure CLAUDE_CODE_PRCTL_ADDON, install koffi, run under Bun, or enforce kernel.yama.ptrace_scope>=1.`
  logForDebugging(msg, { level: 'error' })
  logError(new Error(msg))
  return {
    applied: false,
    reason: nodeResult.reason,
    yamaPtraceRestricted,
  }
}

const CERT_PEM_BLOCK_RE =
  /-----BEGIN CERTIFICATE-----\n([A-Za-z0-9+/=\n]+?)\n-----END CERTIFICATE-----/g

export function isValidCaPemBundle(pem: string): boolean {
  if (
    !pem ||
    pem.includes('\0') ||
    Buffer.byteLength(pem, 'utf8') > MAX_CA_BUNDLE_BYTES
  ) {
    return false
  }
  const normalized = pem.replace(/\r\n/g, '\n')
  if (normalized.includes('\r')) return false

  const blocks: Array<{ full: string; body: string }> = []
  CERT_PEM_BLOCK_RE.lastIndex = 0
  let match = CERT_PEM_BLOCK_RE.exec(normalized)
  while (match !== null) {
    blocks.push({ full: match[0], body: match[1] ?? '' })
    match = CERT_PEM_BLOCK_RE.exec(normalized)
  }
  if (blocks.length === 0) return false

  // Reject any non-whitespace content outside valid CERTIFICATE PEM blocks
  // (e.g. HTML wrappers, private keys, or trailing junk).
  CERT_PEM_BLOCK_RE.lastIndex = 0
  if (normalized.replace(CERT_PEM_BLOCK_RE, '').trim() !== '') {
    return false
  }

  for (const { full, body } of blocks) {
    const b64 = body.replace(/\n/g, '')
    if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
      return false
    }
    try {
      // Strictly parse ASN.1 / DER X.509 certificate structure
      new X509Certificate(full)
    } catch {
      return false
    }
  }
  return true
}

async function readResponseTextBounded(
  resp: Response,
  maxBytes: number,
): Promise<string | null> {
  const contentLength = resp.headers.get('content-length')
  if (contentLength !== null) {
    const parsedLen = Number(contentLength)
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      await resp.body?.cancel().catch(() => {})
      return null
    }
  }
  if (!resp.body) {
    const text = await resp.text()
    return Buffer.byteLength(text, 'utf8') <= maxBytes ? text : null
  }
  const reader = resp.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

export async function downloadCaBundle(
  baseUrl: string,
  systemCaPath: string,
  outPath: string,
): Promise<boolean> {
  try {
    const normalizedBase = baseUrl.replace(/\/+$/, '')
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const resp = await fetch(
      `${normalizedBase}/v1/code/upstreamproxy/ca-cert`,
      {
        // Bun has no default fetch timeout — a hung endpoint would block CLI
        // startup forever. 5s is generous for a small PEM.
        signal: AbortSignal.timeout(5000),
        redirect: 'error',
      },
    )
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {})
      logForDebugging(
        `[upstreamproxy] ca-cert fetch ${resp.status}; proxy disabled`,
        { level: 'warn' },
      )
      return false
    }
    const ccrCa = await readResponseTextBounded(resp, MAX_CA_BUNDLE_BYTES)
    if (ccrCa === null) {
      logForDebugging(
        `[upstreamproxy] ca-cert response exceeded ${MAX_CA_BUNDLE_BYTES} bytes; proxy disabled`,
        { level: 'warn' },
      )
      return false
    }
    if (!isValidCaPemBundle(ccrCa)) {
      logForDebugging(
        '[upstreamproxy] ca-cert response is not a valid PEM certificate bundle; proxy disabled',
        { level: 'warn' },
      )
      return false
    }
    const systemCa = await readFile(systemCaPath, 'utf8').catch(() => '')
    await mkdir(join(outPath, '..'), { recursive: true })
    await writeFile(outPath, systemCa + '\n' + ccrCa, 'utf8')
    return true
  } catch (err) {
    logForDebugging(
      `[upstreamproxy] ca-cert download failed: ${err instanceof Error ? err.message : String(err)}; proxy disabled`,
      { level: 'warn' },
    )
    return false
  }
}

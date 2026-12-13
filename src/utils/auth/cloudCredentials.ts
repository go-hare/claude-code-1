import chalk from 'chalk'
import { exec } from 'child_process'
import { execa } from 'execa'
import { homedir } from 'os'
import { join } from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import {
  type AwsResolvedCredentials,
  AWS_AUTH_REFRESH_COOLDOWN_MS,
  AWS_CHAIN_INVALIDATE_DEBOUNCE_MS,
  awsCredentialCacheTtlMs,
  checkStsCallerIdentity,
  clearAwsIniCache,
  isHostManagedProviderAuth,
  parseAwsCredentialExport,
  resolveWithStallGuard,
} from '../aws.js'
import { AwsAuthStatusManager } from '../awsAuthStatusManager.js'
import { checkHasTrustDialogAccepted } from '../config/trust.js'
import { logAntError, logForDebugging } from '../debug.js'
import { isDisklessActive } from '../disklessGuards.js'
import { getClaudeConfigHomeDir, parsePositiveEnvInt } from '../envUtils.js'
import { getFsImplementation } from '../fsOperations.js'
import { memoizeWithTTLAsync } from '../memoize.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from '../settings/settings.js'
import { sleep } from '../sleep.js'
import { jsonParse } from '../slowOperations.js'

/**
 * Get the configured awsAuthRefresh from settings.
 * Official EEe / Qv: host-managed provider skips settings shell refresh.
 */
function getConfiguredAwsAuthRefresh(): string | undefined {
  if (isHostManagedProviderAuth()) {
    return undefined
  }
  const mergedSettings = getSettings_DEPRECATED() || {}
  return mergedSettings.awsAuthRefresh
}

/**
 * Check if the configured awsAuthRefresh comes from project settings
 */
export function isAwsAuthRefreshFromProjectSettings(): boolean {
  const awsAuthRefresh = getConfiguredAwsAuthRefresh()
  if (!awsAuthRefresh) {
    return false
  }

  const projectSettings = getSettingsForSource('projectSettings')
  const localSettings = getSettingsForSource('localSettings')
  return (
    projectSettings?.awsAuthRefresh === awsAuthRefresh ||
    localSettings?.awsAuthRefresh === awsAuthRefresh
  )
}

/**
 * Get the configured awsCredentialExport from settings.
 * Official pRi / Qv: host-managed provider skips settings credential export.
 */
function getConfiguredAwsCredentialExport(): string | undefined {
  if (isHostManagedProviderAuth()) {
    return undefined
  }
  const mergedSettings = getSettings_DEPRECATED() || {}
  return mergedSettings.awsCredentialExport
}

/**
 * Check if the configured awsCredentialExport comes from project settings
 */
function isAwsCredentialExportFromProjectSettings(): boolean {
  const awsCredentialExport = getConfiguredAwsCredentialExport()
  if (!awsCredentialExport) {
    return false
  }

  const projectSettings = getSettingsForSource('projectSettings')
  const localSettings = getSettingsForSource('localSettings')
  return (
    projectSettings?.awsCredentialExport === awsCredentialExport ||
    localSettings?.awsCredentialExport === awsCredentialExport
  )
}

// Timeout for AWS auth refresh command (3 minutes).
// Long enough for browser-based SSO flows, short enough to prevent indefinite hangs.
const AWS_AUTH_REFRESH_TIMEOUT_MS = 3 * 60 * 1000

/**
 * Official 2.1.332 #120: `awsCredentialExport` times out after 10 minutes
 * instead of waiting forever.
 */
export const AWS_CREDENTIAL_EXPORT_TIMEOUT_MS = 10 * 60 * 1000

/**
 * Official 2.1.333 #215 (`ru`): guard an `awsAuthRefresh` / `gcpAuthRefresh`
 * child process against timeout, abort signal, and shutdown signals.
 * Tracks `signalledWhileRunning` so a command stopped by timeout/cancel/exit
 * that traps SIGTERM and exits with code 0 is NEVER treated as a completed sign-in.
 */
export type AuthRefreshKillReason = 'timeout' | 'abort' | 'shutdown'

export class AuthRefreshProcessGuard {
  killReason: AuthRefreshKillReason | undefined
  signalledWhileRunning = false
  private settled = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly onAbort = (): void => {
    this.kill('abort')
  }
  private readonly onShutdown = (): void => {
    this.kill('shutdown')
  }

  constructor(
    private readonly proc: {
      exitCode: number | null
      signalCode: NodeJS.Signals | null
      stdout?: { destroy?: () => void } | null
      stderr?: { destroy?: () => void } | null
      kill: (signal?: NodeJS.Signals | number) => unknown
    },
    private readonly opts: {
      timeoutMs: number
      signal?: AbortSignal
    },
  ) {
    this.timer = setTimeout(() => this.kill('timeout'), opts.timeoutMs)
    this.timer.unref?.()
    if (opts.signal?.aborted) {
      this.onAbort()
    } else {
      opts.signal?.addEventListener('abort', this.onAbort, { once: true })
    }
    process.once('SIGTERM', this.onShutdown)
    process.once('SIGINT', this.onShutdown)
  }

  kill(reason: AuthRefreshKillReason): void {
    if (this.settled || this.killReason !== undefined) return
    this.killReason = reason
    this.proc.stdout?.destroy?.()
    this.proc.stderr?.destroy?.()
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) return
    try {
      this.proc.kill('SIGTERM')
    } catch {
      // ignore kill error
    }
    this.signalledWhileRunning =
      this.proc.exitCode === null && this.proc.signalCode === null
  }

  settle(): void {
    if (this.settled) return
    this.settled = true
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.opts.signal?.removeEventListener('abort', this.onAbort)
    process.removeListener('SIGTERM', this.onShutdown)
    process.removeListener('SIGINT', this.onShutdown)
  }
}

export function isAuthRefreshCompleted(
  code: number | null,
  guard: Pick<AuthRefreshProcessGuard, 'signalledWhileRunning' | 'killReason'>,
): boolean {
  return (
    code === 0 && !guard.signalledWhileRunning && guard.killReason === undefined
  )
}

/**
 * Cooldown after an interactive awsAuthRefresh / gcpAuthRefresh finishes so
 * every subsequent API call does not re-spawn SSO login when STS is still
 * failing (official 2.1.207 BBn/FTh, 2.1.323 #2007, 2.1.331 [W-080/082/096/097/098]).
 */
type CloudAuthRefreshHostState = {
  awsAuthRefreshLastFinishedAt: number | null
  awsAuthRefreshCooldownEpoch: number
  awsAuthRefreshInflight: Promise<boolean> | null
  gcpAuthRefreshLastFinishedAt: number | null
  gcpAuthRefreshInflight: Promise<boolean> | null
  defaultAwsProviderChainLastInvalidate: Map<string, number>
}

const cloudAuthRefreshHostSlot = new HostSlot<CloudAuthRefreshHostState>(
  () => ({
    awsAuthRefreshLastFinishedAt: null,
    awsAuthRefreshCooldownEpoch: 0,
    awsAuthRefreshInflight: null,
    gcpAuthRefreshLastFinishedAt: null,
    gcpAuthRefreshInflight: null,
    defaultAwsProviderChainLastInvalidate: new Map(),
  }),
)

function getCloudAuthRefreshHostState(): CloudAuthRefreshHostState {
  return cloudAuthRefreshHostSlot.of(getBootstrapSessionHost())
}

const AUTH_REFRESH_LOCK_STALE_MS = 5 * 60 * 1000
const AUTH_REFRESH_LOCK_POLL_MS = 150
const AUTH_REFRESH_LOCK_MAX_WAIT_MS = 3 * 60 * 1000

/**
 * Official 2.1.323 (#2007): Cross-process file lock + completion timestamp
 * marker for `awsAuthRefresh` and `gcpAuthRefresh`.
 *
 * When 3+ Claude Code sessions hit expired credentials simultaneously, every
 * waiter records `waitStartedAt` BEFORE contending for the lock. When the lock
 * is eventually acquired, if another session completed a refresh AFTER
 * `waitStartedAt` (recorded in `<lock>.done`), this session skips spawning the
 * refresh command a second time and returns `true`.
 */
export async function runWithCrossProcessAuthRefreshLock(
  kind: 'aws' | 'gcp',
  run: () => Promise<boolean>,
  opts?: { lockDir?: string; pollMs?: number; maxWaitMs?: number },
): Promise<boolean> {
  if (isDisklessActive()) {
    return await run()
  }
  const lockDir = opts?.lockDir ?? getClaudeConfigHomeDir()
  const lockPath = join(lockDir, `.${kind}-auth-refresh.lock`)
  const donePath = join(lockDir, `.${kind}-auth-refresh.done`)
  const pollMs = opts?.pollMs ?? AUTH_REFRESH_LOCK_POLL_MS
  const maxWaitMs = opts?.maxWaitMs ?? AUTH_REFRESH_LOCK_MAX_WAIT_MS
  const waitStartedAt = Date.now()

  const readDoneAt = (): number => {
    try {
      const raw = getFsImplementation()
        .readFileSync(donePath, { encoding: 'utf8' })
        .trim()
      const parsed = Number(raw)
      return Number.isFinite(parsed) ? parsed : 0
    } catch {
      return 0
    }
  }

  let acquired = false
  try {
    getFsImplementation().mkdirSync(lockDir)
  } catch {
    // ignore mkdir errors — fall through to lock attempt / direct run
  }

  const deadline = waitStartedAt + maxWaitMs
  while (Date.now() < deadline) {
    try {
      const { openSync, closeSync, writeSync } = await import('fs')
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeSync(fd, `${process.pid}\n${Date.now()}\n`)
      } finally {
        closeSync(fd)
      }
      acquired = true
      break
    } catch (e) {
      const code =
        e && typeof e === 'object' && 'code' in e
          ? String((e as { code?: unknown }).code)
          : ''
      if (code !== 'EEXIST') {
        // Lock dir unwritable or unsupported FS — fall back to running directly.
        break
      }
      // Check if lock file is stale (process crashed)
      try {
        const stat = getFsImplementation().statSync(lockPath)
        if (Date.now() - stat.mtimeMs > AUTH_REFRESH_LOCK_STALE_MS) {
          getFsImplementation().unlinkSync(lockPath)
          continue
        }
      } catch (statErr) {
        const statCode =
          statErr && typeof statErr === 'object' && 'code' in statErr
            ? String((statErr as { code?: unknown }).code)
            : ''
        if (statCode === 'ENOENT') {
          continue
        }
        if (statCode === 'EACCES' || statCode === 'EPERM') {
          // Permission denied inspecting/removing lock — fall back to running directly.
          break
        }
        // Other non-ENOENT errors fall through to pollMs sleep instead of busy-spinning.
      }
      await new Promise(resolve => setTimeout(resolve, pollMs))
    }
  }

  try {
    // If another session completed a refresh after we started waiting, skip
    // running the refresh command a second time!
    if (readDoneAt() >= waitStartedAt) {
      logForDebugging(
        `Skipping duplicate ${kind}AuthRefresh — another session refreshed after we started waiting`,
      )
      return true
    }
    const ok = await run()
    if (ok) {
      try {
        const { writeFileSync } = await import('fs')
        writeFileSync(donePath, String(Date.now()), { mode: 0o600 })
      } catch {
        // best-effort marker
      }
    }
    return ok
  } finally {
    if (acquired) {
      try {
        getFsImplementation().unlinkSync(lockPath)
      } catch {
        // ignore cleanup error
      }
    }
  }
}

/** Cache key for default provider chain: AWS_PROFILE + region. */
function defaultAwsProviderChainCacheKey(region: string): string {
  return `${process.env.AWS_PROFILE ?? ''}\0${region}`
}

/**
 * Run awsAuthRefresh to perform interactive authentication (e.g., aws sso login)
 * Streams output in real-time for user visibility.
 *
 * Official 2.1.207: STS success skips refresh; failure is single-flight + 30s
 * cooldown so Bedrock does not re-request SSO credentials on every API call.
 */
async function runAwsAuthRefresh(): Promise<boolean> {
  const cloudState = getCloudAuthRefreshHostState()
  const awsAuthRefresh = getConfiguredAwsAuthRefresh()
  const cooldownEpoch = cloudState.awsAuthRefreshCooldownEpoch

  if (!awsAuthRefresh) {
    return false // Not configured, treat as success
  }

  // SECURITY: Check if awsAuthRefresh is from project settings
  if (isAwsAuthRefreshFromProjectSettings()) {
    // Check if trust has been established for this project
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !getIsNonInteractiveSession()) {
      const error = new Error(
        `Security: awsAuthRefresh executed before workspace trust is confirmed. If you see this message, post in ${MACRO.FEEDBACK_CHANNEL}.`,
      )
      logAntError('awsAuthRefresh invoked before trust check', error)
      logEvent('tengu_awsAuthRefresh_missing_trust', {})
      return false
    }
  }

  if (cloudState.awsAuthRefreshInflight) {
    return cloudState.awsAuthRefreshInflight
  }

  try {
    logForDebugging('Fetching AWS caller identity for AWS auth refresh command')
    await checkStsCallerIdentity()
    logForDebugging(
      'Fetched AWS caller identity, skipping AWS auth refresh command',
    )
    return false
  } catch {
    if (cloudState.awsAuthRefreshInflight) {
      return cloudState.awsAuthRefreshInflight
    }
    if (
      cloudState.awsAuthRefreshLastFinishedAt !== null &&
      Date.now() - cloudState.awsAuthRefreshLastFinishedAt <
        AWS_AUTH_REFRESH_COOLDOWN_MS
    ) {
      return false
    }
    cloudState.awsAuthRefreshInflight = (async () => {
      try {
        return await runWithCrossProcessAuthRefreshLock('aws', () =>
          refreshAwsAuth(awsAuthRefresh),
        )
      } finally {
        if (cooldownEpoch === cloudState.awsAuthRefreshCooldownEpoch) {
          cloudState.awsAuthRefreshLastFinishedAt = Date.now()
        }
        cloudState.awsAuthRefreshInflight = null
      }
    })()
    return cloudState.awsAuthRefreshInflight
  }
}

function getSanitizedCredentialHelperEnv(): Record<string, string | undefined> {
  try {
    const { stripAdminConsoleBaseUrlFromSubprocessEnv } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../managedEnv.js') as typeof import('../managedEnv.js')
    return stripAdminConsoleBaseUrlFromSubprocessEnv(process.env)
  } catch {
    return { ...process.env }
  }
}

function refreshAwsAuth(
  awsAuthRefresh: string,
  signal?: AbortSignal,
): Promise<boolean> {
  logForDebugging('Running AWS auth refresh command')
  // Start tracking authentication status
  const authStatusManager = AwsAuthStatusManager.getInstance()
  authStatusManager.startAuthentication()

  return new Promise(resolve => {
    const refreshProc = exec(awsAuthRefresh, {
      // Hide the console window on Windows so SSO browser spawn is not noisy
      windowsHide: true,
      env: getSanitizedCredentialHelperEnv() as NodeJS.ProcessEnv,
    })
    const guard = new AuthRefreshProcessGuard(refreshProc, {
      timeoutMs: AWS_AUTH_REFRESH_TIMEOUT_MS,
      signal,
    })
    refreshProc.stdout?.on('data', data => {
      const output = data.toString().trim()
      if (output) {
        // Add output to status manager for UI display
        authStatusManager.addOutput(output)
        // Also log for debugging
        logForDebugging(output, { level: 'debug' })
      }
    })

    refreshProc.stderr?.on('data', data => {
      const error = data.toString().trim()
      if (error) {
        authStatusManager.setError(error)
        logForDebugging(error, { level: 'error' })
      }
    })

    refreshProc.on('close', (code, signalName) => {
      guard.settle()
      if (isAuthRefreshCompleted(code, guard)) {
        logForDebugging('AWS auth refresh completed successfully')
        authStatusManager.endAuthentication(true)
        void resolve(true)
      } else {
        const aborted = guard.killReason === 'abort' || signal?.aborted === true
        const shutdown =
          guard.killReason === 'shutdown' ||
          ((signalName === 'SIGINT' ||
            signalName === 'SIGHUP' ||
            signalName === 'SIGTERM') &&
            guard.killReason === undefined)
        const timedOut = guard.killReason === 'timeout'
        const message =
          aborted || shutdown
            ? null
            : timedOut
              ? chalk.red(
                  'AWS auth refresh timed out after 3 minutes. Run your auth command manually in a separate terminal.',
                )
              : chalk.red(
                  'Error running awsAuthRefresh (in settings or ~/.claude.json):',
                )
        if (message) {
          console.error(message)
        }
        authStatusManager.endAuthentication(false)
        void resolve(false)
      }
    })
  })
}

/**
 * Run awsCredentialExport to get credentials.
 * Official 2.1.207: always runs when configured (no ambient-STS skip) so
 * cross-account export is not skipped when ambient creds still resolve.
 * Accepts flat or nested STS JSON; captures Expiration for cache TTL.
 * Official 2.1.332 #120: times out after 10 minutes instead of waiting forever.
 */
async function getAwsCredsFromCredentialExport(): Promise<AwsResolvedCredentials | null> {
  const awsCredentialExport = getConfiguredAwsCredentialExport()

  if (!awsCredentialExport) {
    return null
  }

  // SECURITY: Check if awsCredentialExport is from project settings
  if (isAwsCredentialExportFromProjectSettings()) {
    // Check if trust has been established for this project
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !getIsNonInteractiveSession()) {
      const error = new Error(
        `Security: awsCredentialExport executed before workspace trust is confirmed. If you see this message, post in ${MACRO.FEEDBACK_CHANNEL}.`,
      )
      logAntError('awsCredentialExport invoked before trust check', error)
      logEvent('tengu_awsCredentialExport_missing_trust', {})
      return null
    }
  }

  try {
    logForDebugging('Running AWS credential export command')
    const result = await execa(awsCredentialExport, {
      shell: true,
      env: getSanitizedCredentialHelperEnv(),
      extendEnv: false,
      timeout: AWS_CREDENTIAL_EXPORT_TIMEOUT_MS,
      reject: false,
    })
    if (result.timedOut) {
      throw new Error('awsCredentialExport timed out after 10 minutes')
    }
    if (result.exitCode !== 0 || !result.stdout) {
      throw new Error('awsCredentialExport did not return a valid value')
    }

    const awsOutput = jsonParse(result.stdout.trim())
    const creds = parseAwsCredentialExport(awsOutput)
    if (!creds) {
      throw new Error(
        'awsCredentialExport did not return valid AWS STS output structure',
      )
    }

    logForDebugging('AWS credentials retrieved from awsCredentialExport')
    const expRaw = creds.Expiration
    const expiration =
      typeof expRaw === 'string' ? Date.parse(expRaw) : Number.NaN
    return {
      accessKeyId: creds.AccessKeyId,
      secretAccessKey: creds.SecretAccessKey,
      sessionToken: creds.SessionToken,
      expiration: Number.isFinite(expiration) ? expiration : undefined,
    }
  } catch (e) {
    const message = chalk.red(
      'Error getting AWS credentials from awsCredentialExport (in settings or ~/.claude.json):',
    )
    if (e instanceof Error) {
      console.error(message, e.message)
    } else {
      console.error(message, e)
    }
    return null
  }
}

/**
 * Refresh AWS authentication and get credentials with cache clearing.
 * Official 2.1.207: TTL follows credential Expiration when present; after a
 * successful interactive refresh, clears the default-chain cache + INI cache.
 * Official 2.1.331: per-host memoized instance on SessionHost.
 */
const refreshAndGetAwsCredentialsHostSlot = new HostSlot(() =>
  memoizeWithTTLAsync(
    async (): Promise<AwsResolvedCredentials | null> => {
      const started = performance.now()
      logForDebugging('[API:auth] AWS credential resolve start')
      // First run auth refresh if needed
      const refreshed = await runAwsAuthRefresh()

      // Get credentials from export (always when configured)
      const credentials = await getAwsCredsFromCredentialExport()

      // Clear AWS INI + default-chain caches so ambient chain sees fresh SSO
      if (refreshed) {
        await clearAwsIniCache()
        getDefaultAwsProviderChain.cache.clear?.()
        getCloudAuthRefreshHostState().defaultAwsProviderChainLastInvalidate.clear()
      }

      logForDebugging(
        `[API:auth] AWS credential resolve done in ${Math.round(performance.now() - started)}ms`,
      )
      return credentials
    },
    value => awsCredentialCacheTtlMs(value?.expiration),
  ),
)

function refreshAndGetAwsCredentialsImpl(): Promise<AwsResolvedCredentials | null> {
  return refreshAndGetAwsCredentialsHostSlot.of(getBootstrapSessionHost())()
}

Object.defineProperty(refreshAndGetAwsCredentialsImpl, 'cache', {
  get: () =>
    refreshAndGetAwsCredentialsHostSlot.of(getBootstrapSessionHost()).cache,
  set: (next: { clear: () => void; delete: (key: string) => boolean }) => {
    refreshAndGetAwsCredentialsHostSlot.of(getBootstrapSessionHost()).cache =
      next
  },
  configurable: true,
  enumerable: true,
})

export const refreshAndGetAwsCredentials =
  refreshAndGetAwsCredentialsImpl as unknown as (() => Promise<AwsResolvedCredentials | null>) & {
    cache: {
      clear: () => void
      delete: (key: string) => boolean
    }
  }

/**
 * Official 2.1.325 #2294: AWS `credential_process` helpers and Google Cloud
 * default credentials fail when Claude Code is started without a `HOME`
 * environment variable. Fall back to `os.homedir()` (reads `/etc/passwd` on
 * POSIX) and populate `process.env.HOME` when missing on non-Windows so child
 * `credential_process` helpers and SDK ADC lookups succeed.
 */
export function ensureHomeEnvForCloudCredentials(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  resolveHomedir: () => string = homedir,
): string | undefined {
  if (platform === 'win32') {
    return env.HOME || env.USERPROFILE || undefined
  }
  const existing = env.HOME?.trim()
  if (existing) {
    return existing
  }
  try {
    const resolved = resolveHomedir()?.trim()
    if (resolved) {
      env.HOME = resolved
      return resolved
    }
  } catch {
    // ignore homedir lookup failure
  }
  return undefined
}

type DefaultAwsProviderChainResult = Promise<
  () => Promise<AwsResolvedCredentials>
>

const defaultAwsProviderChainCacheSlot = new HostSlot<{
  cache: Map<string, DefaultAwsProviderChainResult>
}>(() => ({ cache: new Map() }))

function getDefaultAwsProviderChainUncached(
  region: string,
): DefaultAwsProviderChainResult {
  return (async (): Promise<() => Promise<AwsResolvedCredentials>> => {
    const resolveOnce = memoizeWithTTLAsync(
      async (): Promise<AwsResolvedCredentials> => {
        ensureHomeEnvForCloudCredentials()
        logForDebugging(
          `[API:auth] resolving default AWS provider chain (region: ${region})`,
        )
        // densable 2.1.218 $5 / iEp family: parentClientConfig.region +
        // requestHandler on BOTH parentClientConfig and clientConfig so
        // assume-role STS uses wizard/runtime region (partition fix) and
        // proxy-only networks (fYt) instead of default us-east-1 bare STS.
        // Official 2.1.341 (#225): Pass proxy requestHandler (and
        // CLAUDE_CODE_AWS_CHAIN_RESOLVE_TIMEOUT_MS) into AWS SDK STSClient /
        // fromNodeProviderChain role assumption so Desktop & CLI work behind
        // HTTP proxies when an AWS profile assumes a role.
        const chainTimeoutMs =
          parsePositiveEnvInt(
            process.env.CLAUDE_CODE_AWS_CHAIN_RESOLVE_TIMEOUT_MS,
          ) ?? 30_000
        const [{ fromNodeProviderChain }, { NodeHttpHandler }, proxyHandler] =
          await Promise.all([
            import('@aws-sdk/credential-providers'),
            import('@smithy/node-http-handler'),
            import('../proxy.js').then(m =>
              m.getAwsSdkProxyRequestHandler({
                url: `https://sts.${region}.amazonaws.com`,
                requestTimeoutMs: Math.max(
                  chainTimeoutMs,
                  m.AWS_SDK_REQUEST_TIMEOUT_MS,
                ),
              }),
            ),
          ])
        const requestHandler =
          proxyHandler ??
          new NodeHttpHandler({
            requestTimeout: chainTimeoutMs,
          })
        const provider = fromNodeProviderChain({
          ignoreCache: true,
          parentClientConfig: {
            region,
            requestHandler,
          },
          clientConfig: {
            region,
            requestHandler,
          },
        })
        const identity = await resolveWithStallGuard(provider())
        return {
          accessKeyId: identity.accessKeyId,
          secretAccessKey: identity.secretAccessKey,
          sessionToken: identity.sessionToken ?? '',
          expiration: identity.expiration
            ? identity.expiration.getTime()
            : undefined,
        }
      },
      value => awsCredentialCacheTtlMs(value.expiration),
    )
    return () => resolveOnce()
  })()
}

function getDefaultAwsProviderChainImpl(
  region: string,
): DefaultAwsProviderChainResult {
  const key = defaultAwsProviderChainCacheKey(region)
  const map = defaultAwsProviderChainCacheSlot.of(
    getBootstrapSessionHost(),
  ).cache
  const cached = map.get(key)
  if (cached !== undefined || map.has(key)) {
    return cached as DefaultAwsProviderChainResult
  }
  const result = getDefaultAwsProviderChainUncached(region)
  map.set(key, result)
  return result
}

Object.defineProperty(getDefaultAwsProviderChainImpl, 'cache', {
  get: () =>
    defaultAwsProviderChainCacheSlot.of(getBootstrapSessionHost()).cache,
  set: (next: Map<string, DefaultAwsProviderChainResult>) => {
    defaultAwsProviderChainCacheSlot.of(getBootstrapSessionHost()).cache = next
  },
  configurable: true,
  enumerable: true,
})

/**
 * Memoized AWS default provider chain for Bedrock when awsCredentialExport
 * is not configured. Official 2.1.207 A4 + resolveWithStallGuard: cache
 * resolved credentials by profile+region and hard-timeout the resolve so
 * Windows Credential Manager stalls cannot block every API call.
 */
export const getDefaultAwsProviderChain =
  getDefaultAwsProviderChainImpl as unknown as ((
    region: string,
  ) => DefaultAwsProviderChainResult) & {
    cache: Map<string, DefaultAwsProviderChainResult>
  }

/**
 * Debounced invalidation of the default-chain cache for a region
 * (official invalidateDefaultAwsProviderChainDebounced / mjt).
 */
export function invalidateDefaultAwsProviderChainDebounced(
  region: string,
): boolean {
  const { defaultAwsProviderChainLastInvalidate } =
    getCloudAuthRefreshHostState()
  const key = defaultAwsProviderChainCacheKey(region)
  const now = Date.now()
  if (
    now - (defaultAwsProviderChainLastInvalidate.get(key) ?? 0) <
    AWS_CHAIN_INVALIDATE_DEBOUNCE_MS
  ) {
    return false
  }
  defaultAwsProviderChainLastInvalidate.set(key, now)
  getDefaultAwsProviderChain.cache.delete(key)
  return true
}

export function clearAwsCredentialsCache(): void {
  refreshAndGetAwsCredentials.cache.clear()
  getDefaultAwsProviderChain.cache.clear?.()
  getCloudAuthRefreshHostState().defaultAwsProviderChainLastInvalidate.clear()
}

/** Clear only the export/refresh memo (keep default-chain cache). */
export function clearAwsCredentialExportCache(): void {
  refreshAndGetAwsCredentials.cache.clear()
}

/**
 * Reset SSO refresh cooldown so the next failed STS probe may re-run
 * awsAuthRefresh immediately (official resetAwsAuthRefreshCooldown / WTt).
 */
export function resetAwsAuthRefreshCooldown(): void {
  const cloudState = getCloudAuthRefreshHostState()
  cloudState.awsAuthRefreshLastFinishedAt = null
  cloudState.awsAuthRefreshCooldownEpoch++
}

/**
 * Get the configured gcpAuthRefresh from settings
 */
function getConfiguredGcpAuthRefresh(): string | undefined {
  const mergedSettings = getSettings_DEPRECATED() || {}
  return mergedSettings.gcpAuthRefresh
}

/**
 * Check if the configured gcpAuthRefresh comes from project settings
 */
export function isGcpAuthRefreshFromProjectSettings(): boolean {
  const gcpAuthRefresh = getConfiguredGcpAuthRefresh()
  if (!gcpAuthRefresh) {
    return false
  }

  const projectSettings = getSettingsForSource('projectSettings')
  const localSettings = getSettingsForSource('localSettings')
  return (
    projectSettings?.gcpAuthRefresh === gcpAuthRefresh ||
    localSettings?.gcpAuthRefresh === gcpAuthRefresh
  )
}

/** Short timeout for the GCP credentials probe. Without this, when no local
 *  credential source exists (no ADC file, no env var), google-auth-library falls
 *  through to the GCE metadata server which hangs ~12s outside GCP. */
const GCP_CREDENTIALS_CHECK_TIMEOUT_MS = 5_000

class GcpCredentialsTimeoutError extends Error {}

/**
 * Official 2.1.333 #254 (`I2t`): suppress GCE metadata server probing on macOS
 * Claude Desktop sessions when no explicit `GCE_METADATA_HOST` / `GCE_METADATA_IP`
 * is set and `METADATA_SERVER_DETECTION` is unset or `'none'`, preventing macOS
 * Local Network permission prompts.
 */
export function shouldSuppressMacosDesktopGceMetadata(opts?: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}): boolean {
  const platform = opts?.platform ?? process.platform
  const env = opts?.env ?? process.env
  const isDesktop =
    env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop' ||
    env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop-3p'
  if (platform !== 'darwin' || !isDesktop) return false
  if (env.GCE_METADATA_HOST || env.GCE_METADATA_IP) return false
  return (env.METADATA_SERVER_DETECTION ?? 'none').toLowerCase() === 'none'
}

const PLUGGABLE_AUTH_PATCHED_SYMBOL = Symbol.for(
  'claude_code.google_auth_pluggable_patched',
)

type PluggableHandlerProto = {
  [PLUGGABLE_AUTH_PATCHED_SYMBOL]?: boolean
  retrieveResponseFromExecutable?: (
    envMap: Map<string, string>,
  ) => Promise<unknown>
}

/**
 * Official 2.1.333 #265: patch `google-auth-library`'s `PluggableAuthHandler`
 * so a missing executable (`ENOENT`) or signal-killed executable (`code === null`)
 * rejects cleanly instead of hanging indefinitely.
 */
export async function patchGoogleAuthPluggableAuthHandler(): Promise<void> {
  try {
    const mod = (await import(
      'google-auth-library/build/src/auth/pluggable-auth-handler.js'
    )) as {
      PluggableAuthHandler?: { prototype: PluggableHandlerProto }
      ExecutableError?: new (message: string, code: string) => Error
    }
    const proto = mod.PluggableAuthHandler?.prototype
    if (!proto || proto[PLUGGABLE_AUTH_PATCHED_SYMBOL]) return
    proto[PLUGGABLE_AUTH_PATCHED_SYMBOL] = true

    const ExecutableErrorCtor =
      mod.ExecutableError ??
      class FallbackExecutableError extends Error {
        code: string
        constructor(message: string, code: string) {
          super(
            `The executable failed with exit code: ${code} and error message: ${message}.`,
          )
          this.code = code
        }
      }
    const { ExecutableResponse, ExecutableResponseError } = (await import(
      'google-auth-library/build/src/auth/executable-response.js'
    )) as unknown as {
      ExecutableResponse: new (json: Record<string, unknown>) => unknown
      ExecutableResponseError: new (message: string) => Error
    }
    const { spawn } = await import('child_process')

    proto.retrieveResponseFromExecutable = function (
      this: { commandComponents: string[]; timeoutMillis: number },
      envMap: Map<string, string>,
    ): Promise<unknown> {
      return new Promise((resolve, reject) => {
        const child = spawn(
          this.commandComponents[0]!,
          this.commandComponents.slice(1),
          {
            env: { ...process.env, ...Object.fromEntries(envMap) },
          },
        )
        let output = ''
        child.stdout?.on('data', (chunk: Buffer | string) => {
          output += String(chunk)
        })
        child.stderr?.on('data', (chunk: Buffer | string) => {
          output += String(chunk)
        })
        const timeout = setTimeout(() => {
          child.removeAllListeners()
          child.on('error', () => {})
          child.kill()
          reject(
            new Error(
              'The executable failed to finish within the timeout specified.',
            ),
          )
        }, this.timeoutMillis)
        child.on('error', (err: Error) => {
          clearTimeout(timeout)
          reject(err)
        })
        child.on(
          'close',
          (code: number | null, signal: NodeJS.Signals | null) => {
            clearTimeout(timeout)
            if (code === 0) {
              try {
                const json = JSON.parse(output) as Record<string, unknown>
                resolve(new ExecutableResponse(json))
              } catch (err) {
                if (err instanceof ExecutableResponseError) {
                  reject(err)
                  return
                }
                reject(
                  new ExecutableResponseError(
                    `The executable returned an invalid response: ${output}`,
                  ),
                )
              }
            } else {
              reject(
                signal
                  ? new ExecutableErrorCtor('', signal)
                  : new ExecutableErrorCtor(output, String(code)),
              )
            }
          },
        )
      })
    }
  } catch {
    // Non-fatal if google-auth-library internal path differs
  }
}

/**
 * Official 2.1.341 (#224): Validate Google external-account credential file
 * STS/token URLs against `googleapis.com` OR hosts listed in
 * `CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS` (launch env or machine managed settings).
 */
export const GOOGLE_CREDENTIAL_HOST_ERROR_HINT =
  "must be googleapis.com, or a universe whose sts host an administrator lists in CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS, in the launch environment or this machine's managed settings"

export function getAllowedGoogleCredentialHosts(
  env: NodeJS.ProcessEnv = process.env,
): Set<string> {
  const hosts = new Set<string>()
  const sources = [
    env.CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS,
    getSettingsForSource('policySettings')?.env
      ?.CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS,
  ]
  for (const raw of sources) {
    if (typeof raw !== 'string') continue
    for (const part of raw.split(/[,\s]+/)) {
      const cleaned = part.trim().toLowerCase().replace(/\.$/, '')
      if (cleaned.length > 0) {
        hosts.add(cleaned)
      }
    }
  }
  return hosts
}

export function validateGoogleCredentialTokenUrl(
  tokenUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): { allowed: boolean; hostname?: string; error?: string } {
  let parsed: URL
  try {
    parsed = new URL(tokenUrl)
  } catch {
    return {
      allowed: false,
      error: `Invalid Google credential token URL "${tokenUrl}": ${GOOGLE_CREDENTIAL_HOST_ERROR_HINT}`,
    }
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '')
  if (hostname === 'googleapis.com' || hostname.endsWith('.googleapis.com')) {
    return { allowed: true, hostname }
  }
  const allowedHosts = getAllowedGoogleCredentialHosts(env)
  for (const allowed of allowedHosts) {
    if (hostname === allowed || hostname.endsWith(`.${allowed}`)) {
      return { allowed: true, hostname }
    }
  }
  return {
    allowed: false,
    hostname,
    error: `Refused Google credential token host "${hostname}": ${GOOGLE_CREDENTIAL_HOST_ERROR_HINT}`,
  }
}

/**
 * Official 2.1.333 #254 + #265 (`I2t`): construct a `GoogleAuth` instance with
 * the macOS Desktop local-network metadata guard and the executable-credential
 * hang fix applied.
 */
export async function buildVertexGoogleAuth(opts?: {
  projectId?: string
  keyFilename?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}): Promise<import('google-auth-library').GoogleAuth> {
  // Official 2.1.341 (#224): If an external_account credentials file specifies
  // a custom token_url, validate its host against googleapis.com or
  // CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS before initializing GoogleAuth.
  const env = opts?.env ?? process.env
  const credFile = opts?.keyFilename ?? env.GOOGLE_APPLICATION_CREDENTIALS
  if (credFile) {
    try {
      const raw = getFsImplementation().readFileSync(credFile, {
        encoding: 'utf-8',
      })
      const parsed = jsonParse(raw) as Record<string, unknown> | null
      if (parsed && typeof parsed === 'object') {
        const tokenUrl =
          typeof parsed.token_url === 'string' ? parsed.token_url : undefined
        if (tokenUrl) {
          const check = validateGoogleCredentialTokenUrl(tokenUrl, env)
          if (!check.allowed) {
            throw new Error(check.error)
          }
        }
      }
    } catch (err) {
      if (
        err instanceof Error &&
        err.message.includes('CLAUDE_CODE_GOOGLE_CREDENTIAL_HOSTS')
      ) {
        throw err
      }
    }
  }
  await patchGoogleAuthPluggableAuthHandler()
  const { GoogleAuth } = await import('google-auth-library')
  const auth = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    ...(opts?.keyFilename ? { keyFilename: opts.keyFilename } : {}),
    ...(opts?.projectId ? { projectId: opts.projectId } : {}),
  })
  if (
    shouldSuppressMacosDesktopGceMetadata({
      env: opts?.env,
      platform: opts?.platform,
    })
  ) {
    Object.assign(auth, {
      _checkIsGCE: async () => false,
      getGCEProjectId: async () => null,
    })
  }
  return auth
}

/**
 * Check if GCP credentials are currently valid by attempting to get an access token.
 * This uses the same authentication chain that the Vertex SDK uses.
 */
export async function checkGcpCredentialsValid(): Promise<boolean> {
  try {
    ensureHomeEnvForCloudCredentials()
    const auth = await buildVertexGoogleAuth()
    const probe = (async () => {
      const client = await auth.getClient()
      await client.getAccessToken()
    })()
    const timeout = sleep(GCP_CREDENTIALS_CHECK_TIMEOUT_MS).then(() => {
      throw new GcpCredentialsTimeoutError('GCP credentials check timed out')
    })
    await Promise.race([probe, timeout])
    return true
  } catch {
    return false
  }
}

/** Default GCP credential TTL - 1 hour to match typical ADC token lifetime */
const DEFAULT_GCP_CREDENTIAL_TTL = 60 * 60 * 1000

/**
 * Run gcpAuthRefresh to perform interactive authentication (e.g., gcloud auth application-default login)
 * Streams output in real-time for user visibility
 */
async function runGcpAuthRefresh(): Promise<boolean> {
  const cloudState = getCloudAuthRefreshHostState()
  const gcpAuthRefresh = getConfiguredGcpAuthRefresh()

  if (!gcpAuthRefresh) {
    return false // Not configured, treat as success
  }

  // SECURITY: Check if gcpAuthRefresh is from project settings
  if (isGcpAuthRefreshFromProjectSettings()) {
    // Check if trust has been established for this project
    // Pass true to indicate this is a dangerous feature that requires trust
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !getIsNonInteractiveSession()) {
      const error = new Error(
        `Security: gcpAuthRefresh executed before workspace trust is confirmed. If you see this message, post in ${MACRO.FEEDBACK_CHANNEL}.`,
      )
      logAntError('gcpAuthRefresh invoked before trust check', error)
      logEvent('tengu_gcpAuthRefresh_missing_trust', {})
      return false
    }
  }

  if (cloudState.gcpAuthRefreshInflight) {
    return cloudState.gcpAuthRefreshInflight
  }

  try {
    logForDebugging('Checking GCP credentials validity for auth refresh')
    const isValid = await checkGcpCredentialsValid()
    if (isValid) {
      logForDebugging(
        'GCP credentials are valid, skipping auth refresh command',
      )
      return false
    }
  } catch {
    // Credentials check failed, proceed with refresh
  }

  if (cloudState.gcpAuthRefreshInflight) {
    return cloudState.gcpAuthRefreshInflight
  }
  if (
    cloudState.gcpAuthRefreshLastFinishedAt !== null &&
    Date.now() - cloudState.gcpAuthRefreshLastFinishedAt <
      AWS_AUTH_REFRESH_COOLDOWN_MS
  ) {
    return false
  }

  cloudState.gcpAuthRefreshInflight = (async () => {
    try {
      return await runWithCrossProcessAuthRefreshLock('gcp', () =>
        refreshGcpAuth(gcpAuthRefresh),
      )
    } finally {
      cloudState.gcpAuthRefreshLastFinishedAt = Date.now()
      cloudState.gcpAuthRefreshInflight = null
    }
  })()
  return cloudState.gcpAuthRefreshInflight
}

// Timeout for GCP auth refresh command (3 minutes).
// Long enough for browser-based auth flows, short enough to prevent indefinite hangs.
const GCP_AUTH_REFRESH_TIMEOUT_MS = 3 * 60 * 1000

function refreshGcpAuth(
  gcpAuthRefresh: string,
  signal?: AbortSignal,
): Promise<boolean> {
  logForDebugging('Running GCP auth refresh command')
  // Start tracking authentication status. AwsAuthStatusManager is cloud-provider-agnostic
  // despite the name — print.ts emits its updates as generic SDK 'auth_status' messages.
  const authStatusManager = AwsAuthStatusManager.getInstance()
  authStatusManager.startAuthentication()

  return new Promise(resolve => {
    const refreshProc = exec(gcpAuthRefresh, {
      windowsHide: true,
      env: getSanitizedCredentialHelperEnv() as NodeJS.ProcessEnv,
    })
    const guard = new AuthRefreshProcessGuard(refreshProc, {
      timeoutMs: GCP_AUTH_REFRESH_TIMEOUT_MS,
      signal,
    })
    refreshProc.stdout?.on('data', data => {
      const output = data.toString().trim()
      if (output) {
        // Add output to status manager for UI display
        authStatusManager.addOutput(output)
        // Also log for debugging
        logForDebugging(output, { level: 'debug' })
      }
    })

    refreshProc.stderr?.on('data', data => {
      const error = data.toString().trim()
      if (error) {
        authStatusManager.setError(error)
        logForDebugging(error, { level: 'error' })
      }
    })

    refreshProc.on('close', (code, signalName) => {
      guard.settle()
      if (isAuthRefreshCompleted(code, guard)) {
        logForDebugging('GCP auth refresh completed successfully')
        authStatusManager.endAuthentication(true)
        void resolve(true)
      } else {
        const aborted = guard.killReason === 'abort' || signal?.aborted === true
        const shutdown =
          guard.killReason === 'shutdown' ||
          ((signalName === 'SIGINT' ||
            signalName === 'SIGHUP' ||
            signalName === 'SIGTERM') &&
            guard.killReason === undefined)
        const timedOut = guard.killReason === 'timeout'
        const message =
          aborted || shutdown
            ? null
            : timedOut
              ? chalk.red(
                  'GCP auth refresh timed out after 3 minutes. Run your auth command manually in a separate terminal.',
                )
              : chalk.red(
                  'Error running gcpAuthRefresh (in settings or ~/.claude.json):',
                )
        if (message) {
          console.error(message)
        }
        authStatusManager.endAuthentication(false)
        void resolve(false)
      }
    })
  })
}

/**
 * Refresh GCP authentication if needed.
 * This function checks if credentials are valid and runs the refresh command if not.
 * Memoized with TTL per SessionHost to avoid excessive refresh attempts.
 */
const refreshGcpCredentialsIfNeededHostSlot = new HostSlot(() =>
  memoizeWithTTLAsync(async (): Promise<boolean> => {
    // Run auth refresh if needed
    const refreshed = await runGcpAuthRefresh()
    return refreshed
  }, DEFAULT_GCP_CREDENTIAL_TTL),
)

function refreshGcpCredentialsIfNeededImpl(): Promise<boolean> {
  return refreshGcpCredentialsIfNeededHostSlot.of(getBootstrapSessionHost())()
}

Object.defineProperty(refreshGcpCredentialsIfNeededImpl, 'cache', {
  get: () =>
    refreshGcpCredentialsIfNeededHostSlot.of(getBootstrapSessionHost()).cache,
  set: (next: { clear: () => void; delete: (key: string) => boolean }) => {
    refreshGcpCredentialsIfNeededHostSlot.of(getBootstrapSessionHost()).cache =
      next
  },
  configurable: true,
  enumerable: true,
})

export const refreshGcpCredentialsIfNeeded =
  refreshGcpCredentialsIfNeededImpl as unknown as (() => Promise<boolean>) & {
    cache: {
      clear: () => void
      delete: (key: string) => boolean
    }
  }

export function clearGcpCredentialsCache(): void {
  refreshGcpCredentialsIfNeeded.cache.clear()
}

/**
 * Prefetches GCP credentials only if workspace trust has already been established.
 * This allows us to start the potentially slow GCP commands early for trusted workspaces
 * while maintaining security for untrusted ones.
 *
 * Returns void to prevent misuse - use refreshGcpCredentialsIfNeeded() to actually refresh.
 */
export function prefetchGcpCredentialsIfSafe(): void {
  // Check if gcpAuthRefresh is configured
  const gcpAuthRefresh = getConfiguredGcpAuthRefresh()

  if (!gcpAuthRefresh) {
    return
  }

  // Check if gcpAuthRefresh is from project settings
  if (isGcpAuthRefreshFromProjectSettings()) {
    // Only prefetch if trust has already been established
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !getIsNonInteractiveSession()) {
      // Don't prefetch - wait for trust to be established first
      return
    }
  }

  // Safe to prefetch - either not from project settings or trust already established
  void refreshGcpCredentialsIfNeeded()
}

/**
 * Prefetches AWS credentials only if workspace trust has already been established.
 * This allows us to start the potentially slow AWS commands early for trusted workspaces
 * while maintaining security for untrusted ones.
 *
 * Returns void to prevent misuse - use refreshAndGetAwsCredentials() to actually retrieve credentials.
 */
export function prefetchAwsCredentialsAndBedRockInfoIfSafe(): void {
  // Check if either AWS command is configured
  const awsAuthRefresh = getConfiguredAwsAuthRefresh()
  const awsCredentialExport = getConfiguredAwsCredentialExport()

  if (!awsAuthRefresh && !awsCredentialExport) {
    return
  }

  // Check if either command is from project settings
  if (
    isAwsAuthRefreshFromProjectSettings() ||
    isAwsCredentialExportFromProjectSettings()
  ) {
    // Only prefetch if trust has already been established
    const hasTrust = checkHasTrustDialogAccepted()
    if (!hasTrust && !getIsNonInteractiveSession()) {
      // Don't prefetch - wait for trust to be established first
      return
    }
  }

  // Safe to prefetch - either not from project settings or trust already established
  void refreshAndGetAwsCredentials()
  void import('../model/modelStrings.js')
    .then(({ getModelStrings }) => {
      getModelStrings()
    })
    .catch(() => {})
}

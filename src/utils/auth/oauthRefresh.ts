import axios from 'axios'
import * as nodeFs from 'fs'
import { rmSync } from 'fs'
import { mkdir, readdir, rm, stat, unlink } from 'fs/promises'
import { join, resolve } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { refreshOAuthToken } from '../../services/oauth/client.js'
import {
  getOAuthRefreshAccountOnHoldUrl,
  isOAuthRefreshAccountOnHoldError,
  isOAuthRefreshDeadInvalidGrant,
  isOAuthRefreshTokenDead,
  isOAuthRefreshTokenKnownDead,
  isOAuthRefreshTokenOnHold,
  isStoredOAuthRefreshTokenCleared,
  markDeadOAuthRefreshToken,
  OAuthRefreshLockTimeoutError,
  rememberOAuthAccountOnHold,
} from '../accountOnHold.js'
import { getOAuthTokenFromFileDescriptor } from '../authFileDescriptor.js'
import { isHostManagedProviderAuth } from '../aws.js'
import { logForDebugging } from '../debug.js'
import { isDisklessActive, logDisklessWriteSkipped } from '../disklessGuards.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { errorMessage, getErrnoCode } from '../errors.js'
import * as lockfile from '../lockfile.js'
import { logError } from '../log.js'
import {
  evaluateRemoteAuthFailExit,
  resolveOauth401WaitMsOrDefault,
  waitForRotatedOauthToken,
} from '../residualMsEnvGates.js'
import { getSdkOauthTokenRefreshCallback } from '../sdkOauthTokenRefresh.js'
import { getSecureStorage } from '../secureStorage/index.js'
import { clearKeychainCache } from '../secureStorage/macOsKeychainHelpers.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import { sleep } from '../sleep.js'
import {
  claudeAiOauthHostCache,
  clearOAuthTokenCache,
  getClaudeAIOAuthTokens,
  getClaudeAIOAuthTokensAsync,
  invalidateOAuthCacheIfDiskChanged,
  type OAuth401ForcedRefreshOutcome,
  type Pending401HandlerEntry,
  saveOAuthTokensIfNeeded,
  saveOAuthTokensWithCas,
} from './oauthTokens.js'
import {
  isDiskFullError,
  isOAuthTokenExpired,
  OAuthRefreshDiskFullError,
  shouldUseClaudeAIAuth,
  WeakOwnerCache,
} from './shared.js'

/** Official YPr densable — first unrecovered remote OAuth 401 timestamp (per host). */
const remoteAuthFailStateByHost = new HostSlot<{
  firstAtMs: number | null
}>(() => ({
  firstAtMs: null,
}))

function recordRemoteAuthFailExit(recovered: boolean): 'continue' | 'exit' {
  const slot = remoteAuthFailStateByHost.of(getBootstrapSessionHost())
  const result = evaluateRemoteAuthFailExit(
    { firstFailAtMs: slot.firstAtMs },
    { recovered },
  )
  slot.firstAtMs = result.state.firstFailAtMs
  return result.decision
}

/**
 * densable T9r — clear the remote OAuth 401 fail-exit timer after a
 * successful sideQuery recover+retry (or any recovered auth path that
 * should reset the zombie-exit clock without going through WYt).
 */
export function clearRemoteAuthFailExitTimer(): void {
  const slot = remoteAuthFailStateByHost.peek(getBootstrapSessionHost())
  if (slot) slot.firstAtMs = null
}

// In-flight dedup: when N claude.ai proxy connectors hit 401 with the same
// token simultaneously (common at startup — #20930), only one should clear
// caches and re-read the keychain. Without this, each call's clearOAuthTokenCache()
// nukes readInFlight in macOsKeychainStorage and triggers a fresh spawn —
// sync spawns stacked to 800ms+ of blocked render frames.
/**
 * Handle a 401 "OAuth token has expired" error from the API.
 *
 * This function forces a token refresh when the server says the token is expired,
 * even if our local expiration check disagrees (which can happen due to clock
 * issues when the token was issued).
 *
 * Safety: We compare the failed token with what's in keychain. If another tab
 * already refreshed (different token in keychain), we use that instead of
 * refreshing again. Concurrent calls with the same failedAccessToken are
 * deduplicated to a single keychain read.
 *
 * Official post-183 densable path (XTh/dbc/cjt): when no refresh token is
 * available but an env/FD OAuth token is pinned (bg worker / remote child),
 * wait for host rotation then zombie-exit past AUTH_FAIL_EXIT_MS.
 *
 * @param failedAccessToken - The access token that was rejected with 401
 * @returns true if we now have a valid token, false otherwise
 */
type HandleOAuth401Options = {
  /**
   * Official 2.1.319 (#1722): when true, only adopt a fresher token already
   * stored on disk/keychain/host — do NOT issue another forced refresh_token
   * request (prevents repeated 401 retries from rotating tokens and causing
   * 401s in sibling sessions).
   */
  adoptOnly?: boolean
  onForcedRefreshOutcome?: (
    outcome: 'refreshed' | 'unchanged' | 'failed',
  ) => void
}

export function handleOAuth401Error(
  failedAccessToken: string,
  options?: HandleOAuth401Options,
): Promise<boolean> {
  if (options?.adoptOnly) {
    return handleOAuth401ErrorImpl(failedAccessToken, options)
  }
  const handlers = claudeAiOauthHostCache().pending401Handlers
  const pending = handlers.get(failedAccessToken)
  if (pending) {
    if (options?.onForcedRefreshOutcome) {
      if (pending.outcome !== undefined) {
        options.onForcedRefreshOutcome(pending.outcome)
      } else {
        pending.callbacks.push(options.onForcedRefreshOutcome)
      }
    }
    return pending.promise
  }

  const entry: Pending401HandlerEntry = {
    promise: undefined as unknown as Promise<boolean>,
    callbacks: options?.onForcedRefreshOutcome
      ? [options.onForcedRefreshOutcome]
      : [],
  }
  const notifyOutcome = (outcome: OAuth401ForcedRefreshOutcome): void => {
    entry.outcome = outcome
    const cbs = entry.callbacks.splice(0)
    for (const cb of cbs) {
      try {
        cb(outcome)
      } catch {
        // ignore listener errors
      }
    }
  }
  entry.promise = handleOAuth401ErrorImpl(failedAccessToken, {
    ...options,
    onForcedRefreshOutcome: notifyOutcome,
  }).finally(() => {
    handlers.delete(failedAccessToken)
  })
  handlers.set(failedAccessToken, entry)
  return entry.promise
}

async function handleOAuth401ErrorImpl(
  failedAccessToken: string,
  options?: HandleOAuth401Options,
): Promise<boolean> {
  // Clear caches and re-read from keychain (async — sync read blocks ~100ms/call)
  clearOAuthTokenCache()
  const currentTokens = await getClaudeAIOAuthTokensAsync()

  if (!currentTokens?.refreshToken) {
    // Official QTh: SDK getOAuthToken callback when host owns refresh.
    const sdkRefresh = getSdkOauthTokenRefreshCallback()
    if (sdkRefresh) {
      try {
        const next = await sdkRefresh()
        if (next && next !== failedAccessToken) {
          process.env.CLAUDE_CODE_OAUTH_TOKEN = next
          clearOAuthTokenCache()
          logEvent('tengu_oauth_401_sdk_callback_refreshed', {})
          recordRemoteAuthFailExit(true)
          return true
        }
        if (next === null) {
          logForDebugging(
            'SDK getOAuthToken callback returned null (no token available)',
          )
        } else {
          logForDebugging(
            'SDK getOAuthToken callback returned the same expired token; treating as no refresh',
            { level: 'error' },
          )
        }
      } catch (e) {
        logEvent('tengu_oauth_401_sdk_callback_failed', {})
        logForDebugging(
          `SDK getOAuthToken callback failed: ${e instanceof Error ? e.message : String(e)}`,
          { level: 'error' },
        )
      }
    }

    // densable 2.1.225 QTh: long-lived user-supplied CLAUDE_CODE_OAUTH_TOKEN
    // must NOT be overwritten by a short-lived disk credential on 401.
    // SEA: n = Boolean(env token) && !REMOTE_SESSION_ID && !ANTHROPIC_UNIX_SOCKET
    // → keep env, log, skip disk adopt; still allow wait-for-rotation / zombie exit.
    if (!isHostManagedProviderAuth()) {
      const hasEnvToken = Boolean(process.env.CLAUDE_CODE_OAUTH_TOKEN)
      const hasFdToken = Boolean(getOAuthTokenFromFileDescriptor())
      // densable oDa = CLAUDE_CODE_REMOTE_SESSION_ID (remote child may adopt disk)
      const isRemoteSession = Boolean(process.env.CLAUDE_CODE_REMOTE_SESSION_ID)
      const keepUserSuppliedEnvToken =
        hasEnvToken && !isRemoteSession && !process.env.ANTHROPIC_UNIX_SOCKET

      // Official 2.1.309 (#1136): desktop/IDE app sessions launched with
      // CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR must not fall back to local
      // secureStorage credentials on 401 (may belong to a different account).
      const isAppOAuthRefreshSession =
        Boolean(process.env.CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH) &&
        new Set(['claude-desktop', 'local-agent', 'claude-vscode']).has(
          process.env.CLAUDE_CODE_ENTRYPOINT ?? '',
        )
      const keepInjectedAppSessionToken =
        !hasEnvToken &&
        isAppOAuthRefreshSession &&
        hasFdToken &&
        !isRemoteSession

      if (keepUserSuppliedEnvToken) {
        logForDebugging(
          'OAuth 401: keeping the user-supplied CLAUDE_CODE_OAUTH_TOKEN instead of adopting the stored credential. Mint a fresh token with `claude setup-token` and restart with it, or unset the variable and run /login.',
          { level: 'error' },
        )
      } else if (keepInjectedAppSessionToken) {
        logForDebugging(
          'OAuth 401: the login this session is using was refused. The login saved on this machine was not used because it may be a different account. Sign in again in the app that started this session, or run /login.',
          { level: 'error' },
        )
      } else if (hasEnvToken || hasFdToken) {
        // densable: disk recover only when not keeping user-supplied env token.
        // Also refuse expired stored tokens (Sbe / isOAuthTokenExpired).
        try {
          const secureStorage = getSecureStorage()
          const storageData = await secureStorage.readAsync()
          const oauthData = storageData?.claudeAiOauth
          if (
            oauthData?.accessToken &&
            oauthData.accessToken !== failedAccessToken &&
            !isOAuthTokenExpired(oauthData.expiresAt ?? null)
          ) {
            if (process.env.CLAUDE_CODE_OAUTH_TOKEN) {
              process.env.CLAUDE_CODE_OAUTH_TOKEN = oauthData.accessToken
            }
            clearOAuthTokenCache()
            logEvent('tengu_oauth_401_recovered_from_disk', {})
            recordRemoteAuthFailExit(true)
            return true
          }
        } catch {
          // densable fe("oauth_401_recovery","oauth_401_disk_read_failed")
          logEvent('oauth_401_disk_read_failed', {})
        }
      }

      if (hasEnvToken || hasFdToken) {
        const waitMs = resolveOauth401WaitMsOrDefault()
        if (waitMs > 0) {
          logForDebugging(
            `OAuth 401 recovery: waiting up to ${waitMs}ms for a rotated env token`,
          )
          const rotated = await waitForRotatedOauthToken({
            failedAccessToken,
            timeoutMs: waitMs,
            readToken: () =>
              process.env.CLAUDE_CODE_OAUTH_TOKEN ||
              getOAuthTokenFromFileDescriptor() ||
              undefined,
          })
          if (rotated) {
            clearOAuthTokenCache()
            logEvent('tengu_oauth_401_recovered_from_rotation', {})
            recordRemoteAuthFailExit(true)
            return true
          }
        }
      }

      // densable fe("oauth_401_recovery", n?"oauth_401_skipped_user_env_token":…)
      if (keepUserSuppliedEnvToken) {
        logEvent('oauth_401_skipped_user_env_token', {})
      } else if (hasEnvToken || hasFdToken) {
        logEvent(
          isRemoteSession
            ? 'oauth_401_no_refresh_token_bg_worker'
            : 'oauth_401_no_refresh_token_interactive',
          {},
        )
      }
    }
    if (recordRemoteAuthFailExit(false) === 'exit') {
      logEvent('tengu_oauth_401_zombie_exit', {})
      logForDebugging(
        'OAuth 401 unrecovered past CLAUDE_CODE_AUTH_FAIL_EXIT_MS — exiting so the runner recycles this session with fresh credentials',
        { level: 'error' },
      )
      setTimeout(() => process.exit(1), 2000)
    }
    return false
  }

  // If keychain has a different token, another tab already refreshed - use it
  if (currentTokens.accessToken !== failedAccessToken) {
    logEvent('tengu_oauth_401_recovered_from_keychain', {})
    recordRemoteAuthFailExit(true)
    return true
  }

  // Official 2.1.319 (#1722): when adoptOnly is true, do not issue another
  // forced refresh request on repeated 401 retries.
  if (options?.adoptOnly) {
    logForDebugging(
      'OAuth 401: adoptOnly active — skipping repeat forced token refresh',
    )
    options.onForcedRefreshOutcome?.('unchanged')
    return false
  }

  // Same token that failed - force refresh, bypassing local expiration check
  const refreshed = await checkAndRefreshOAuthTokenIfNeeded(0, true)
  options?.onForcedRefreshOutcome?.(refreshed ? 'refreshed' : 'failed')
  return refreshed
}

export const OAUTH_CLOCK_JUMP_THRESHOLD_MS = 10_000
export const OAUTH_POST_SLEEP_DEFER_WINDOW_MS = 5_000

export type WallClockJumpResult = {
  jumped: boolean
  driftMs: number
}

/**
 * Official 2.1.354 (#87): compare wall-clock elapsed time against monotonic
 * `performance.now()` elapsed time to detect system sleep / clock jumps during
 * an OAuth refresh.
 */
export function detectWallClockJump(
  wallStartMs: number,
  monoStartMs: number,
  wallEndMs: number = Date.now(),
  monoEndMs: number = performance.now(),
  thresholdMs: number = OAUTH_CLOCK_JUMP_THRESHOLD_MS,
): WallClockJumpResult {
  const wallElapsed = wallEndMs - wallStartMs
  const monoElapsed = monoEndMs - monoStartMs
  const driftMs = wallElapsed - monoElapsed
  return {
    jumped: Math.abs(driftMs) >= thresholdMs,
    driftMs,
  }
}

type OAuthClockMonitorState = {
  lastWallMs: number
  lastMonoMs: number
  lastSleepDetectedAtMonoMs: number | null
}

const oauthClockMonitorStates = new WeakOwnerCache<OAuthClockMonitorState>(
  () => ({
    lastWallMs: Date.now(),
    lastMonoMs: performance.now(),
    lastSleepDetectedAtMonoMs: null,
  }),
)

/**
 * Official 2.1.354 (#87): detect whether the host recently woke from sleep
 * (sudden wall-clock jump relative to monotonic clock) so idle sessions defer
 * single-use refresh token rotation during a brief DarkWake / Power Nap window.
 */
export function detectRecentSystemSleep(
  nowWallMs: number = Date.now(),
  nowMonoMs: number = performance.now(),
  thresholdMs: number = OAUTH_CLOCK_JUMP_THRESHOLD_MS,
  deferWindowMs: number = OAUTH_POST_SLEEP_DEFER_WINDOW_MS,
): { sleepDetected: boolean; driftMs: number } {
  const state = oauthClockMonitorStates.of(getBootstrapSessionHost())
  const jump = detectWallClockJump(
    state.lastWallMs,
    state.lastMonoMs,
    nowWallMs,
    nowMonoMs,
    thresholdMs,
  )
  state.lastWallMs = nowWallMs
  state.lastMonoMs = nowMonoMs
  if (jump.jumped) {
    state.lastSleepDetectedAtMonoMs = nowMonoMs
    return { sleepDetected: true, driftMs: jump.driftMs }
  }
  const withinDeferWindow =
    state.lastSleepDetectedAtMonoMs !== null &&
    nowMonoMs - state.lastSleepDetectedAtMonoMs < deferWindowMs
  return { sleepDetected: withinDeferWindow, driftMs: jump.driftMs }
}

/**
 * Official 2.1.354 (#87) & 2.1.353 (#197): identify transient network, timeout,
 * or abort/cancellation errors during OAuth refresh that must NEVER invalidate
 * or clear stored credentials.
 */
export function isTransientOrAbortedOAuthRefreshError(error: unknown): boolean {
  if (!error) return false
  if (axios.isCancel(error)) return true
  if (typeof error === 'object') {
    const e = error as {
      name?: unknown
      code?: unknown
      message?: unknown
      cause?: { code?: unknown; name?: unknown }
    }
    const name = typeof e.name === 'string' ? e.name : ''
    if (
      name === 'AbortError' ||
      name === 'CanceledError' ||
      name === 'TimeoutError'
    ) {
      return true
    }
    const code =
      typeof e.code === 'string'
        ? e.code
        : typeof e.cause?.code === 'string'
          ? e.cause.code
          : ''
    if (
      code === 'ERR_CANCELED' ||
      code === 'ECONNABORTED' ||
      code === 'ETIMEDOUT' ||
      code === 'ENOTFOUND' ||
      code === 'EAI_AGAIN' ||
      code === 'ECONNREFUSED' ||
      code === 'ECONNRESET' ||
      code === 'ENETUNREACH' ||
      code === 'EHOSTUNREACH' ||
      code === 'EPIPE' ||
      code === 'UND_ERR_CONNECT_TIMEOUT' ||
      code === 'UND_ERR_SOCKET'
    ) {
      return true
    }
    const msg = typeof e.message === 'string' ? e.message : ''
    if (/\b(?:aborted|canceled|cancelled|timed out)\b/i.test(msg)) {
      return true
    }
  }
  return false
}

/**
 * Official 2.1.352 (#291), 2.1.353 (#197), 2.1.354 (#87): decide whether an
 * OAuth refresh failure truly represents a dead refresh token that should be
 * cleared on disk. Returns `false` if the process is shutting down, the request
 * was aborted/transient, or a sleep/wall-clock jump occurred during the refresh.
 */
export function shouldMarkOAuthRefreshTokenDead(params: {
  error: unknown
  wallStartMs: number
  monoStartMs: number
  wallEndMs?: number
  monoEndMs?: number
  shuttingDown?: boolean
  aborted?: boolean
}): boolean {
  if (params.shuttingDown || params.aborted) return false
  if (isTransientOrAbortedOAuthRefreshError(params.error)) return false
  const jump = detectWallClockJump(
    params.wallStartMs,
    params.monoStartMs,
    params.wallEndMs,
    params.monoEndMs,
  )
  if (jump.jumped) return false
  return isOAuthRefreshDeadInvalidGrant(params.error)
}

export type CheckAndRefreshOAuthOptions = {
  /** True for idle / background proactive refreshes (deferred right after sleep wake). */
  idle?: boolean
  signal?: AbortSignal
}

export function checkAndRefreshOAuthTokenIfNeeded(
  retryCount = 0,
  force = false,
  // densable `aO({credentials, storageV5})` / fk `Op({credentials:i,storageV5:a})`
  credentials?: unknown,
  storageV5?: unknown,
  options?: CheckAndRefreshOAuthOptions,
): Promise<boolean> {
  // Official 2.1.352 (#291) & 2.1.353 (#197): never initiate a new token
  // refresh once process shutdown has started (burning a single-use refresh token).
  if (isOAuthRefreshShuttingDown() || options?.signal?.aborted) {
    return Promise.resolve(false)
  }
  // Official 2.1.354 (#87): defer idle proactive refreshes right after a
  // detected system sleep / wall-clock jump (e.g. macOS DarkWake).
  if (options?.idle && !force) {
    const sleepCheck = detectRecentSystemSleep()
    if (sleepCheck.sleepDetected) {
      logEvent('tengu_oauth_refresh_deferred_after_sleep', {
        drift_ms: Math.round(sleepCheck.driftMs),
      })
      logForDebugging(
        `OAuth idle refresh deferred after detected sleep/clock jump (${Math.round(sleepCheck.driftMs)}ms)`,
      )
      return Promise.resolve(false)
    }
  }
  // Deduplicate concurrent non-retry, non-force calls
  if (retryCount === 0 && !force) {
    const slot = claudeAiOauthHostCache()
    if (slot.pendingRefreshCheck) {
      return slot.pendingRefreshCheck
    }

    const promise = checkAndRefreshOAuthTokenIfNeededImpl(
      retryCount,
      force,
      credentials,
      storageV5,
      0,
      undefined,
      false,
      options,
    )
    slot.pendingRefreshCheck = promise.finally(() => {
      slot.pendingRefreshCheck = null
    })
    return slot.pendingRefreshCheck
  }

  return checkAndRefreshOAuthTokenIfNeededImpl(
    retryCount,
    force,
    credentials,
    storageV5,
    0,
    undefined,
    false,
    options,
  )
}

/**
 * densable 2.1.246 `dl` / fk `_F(i)` — dead refresh on the credentials handle.
 * `qR(await J(e))`, else `XR(await ne().readAsync(e))`.
 */
export async function isOAuthRefreshDead(
  credentials?: unknown,
): Promise<boolean> {
  const tokens = await getClaudeAIOAuthTokensAsync(credentials)
  const sync = isOAuthRefreshTokenDead(tokens)
  if (sync !== undefined) return sync
  try {
    return isStoredOAuthRefreshTokenCleared(
      await getSecureStorage().readAsync(),
    )
  } catch {
    return false
  }
}

const ALIVE_HOLDER_WAIT_MS = 7500
const OAUTH_REFRESH_LOCK_FILENAME = '.oauth_refresh.lock'
const OAUTH_REFRESH_LOCK_OWNER_TMP_PREFIX = '.oauth_refresh.lock.owner.tmp.'

/**
 * Official 2.1.325 #2284 — sweep leftover `.oauth_refresh.lock.owner.tmp.*`
 * files in the config directory so abandoned atomic-write temp files do not
 * pile up over time. Removes matching temp files older than `minAgeMs`
 * (default 60s, matching the lock stale window).
 */
export async function cleanupStaleOAuthRefreshLockTmpFiles(
  claudeDir: string,
  minAgeMs = 60_000,
): Promise<number> {
  let removed = 0
  try {
    const entries = await readdir(claudeDir)
    const now = Date.now()
    for (const entry of entries) {
      if (!entry.startsWith(OAUTH_REFRESH_LOCK_OWNER_TMP_PREFIX)) {
        continue
      }
      const fullPath = join(claudeDir, entry)
      try {
        if (minAgeMs > 0) {
          const info = await stat(fullPath)
          if (now - info.mtimeMs < minAgeMs) {
            continue
          }
        }
        await unlink(fullPath)
        removed++
      } catch {
        // Ignore ENOENT / permission errors for individual tmp files
      }
    }
  } catch {
    // Config directory unreadable or absent
  }
  return removed
}

type OAuthRefreshLockSnapshot = {
  contendedLock: 'current' | 'legacy'
  lockAgeMs: number | undefined
  mtimeMs: number | undefined
}

/**
 * Official 2.1.354 (#88): Remove a stale `.oauth_refresh.lock` directory using
 * `rmSync(..., { recursive: true, force: true })` instead of `rmdirSync`, which
 * throws `ENOTEMPTY` when a leftover file sits inside the lock folder.
 */
export function removeStaleOAuthRefreshLockDir(lockfilePath: string): void {
  rmSync(lockfilePath, { recursive: true, force: true })
}

/**
 * Official 2.1.354 (#88): Wrap lockfile fs so `rmdir` / `rmdirSync` recover
 * from `ENOTEMPTY` on a stale `.oauth_refresh.lock` directory containing a
 * leftover file (instead of causing every prompt to fail with 401).
 */
export function createOAuthRefreshLockFs(
  baseFs: typeof nodeFs = nodeFs,
): typeof nodeFs {
  const tolerant = lockfile.createTimestampTolerantLockFs(baseFs)

  const isOAuthLockPath = (p: nodeFs.PathLike): boolean =>
    String(p).endsWith(OAUTH_REFRESH_LOCK_FILENAME)

  const rmdir = ((path: nodeFs.PathLike, callback: nodeFs.NoParamCallback) => {
    tolerant.rmdir(path, err => {
      if (
        err &&
        (err.code === 'ENOTEMPTY' || err.code === 'EEXIST') &&
        isOAuthLockPath(path)
      ) {
        try {
          removeStaleOAuthRefreshLockDir(String(path))
          callback(null)
          return
        } catch (rmErr) {
          callback(rmErr as NodeJS.ErrnoException)
          return
        }
      }
      callback(err)
    })
  }) as typeof nodeFs.rmdir

  const rmdirSync = ((path: nodeFs.PathLike) => {
    try {
      tolerant.rmdirSync(path)
    } catch (err) {
      const code = getErrnoCode(err)
      if (
        (code === 'ENOTEMPTY' || code === 'EEXIST') &&
        isOAuthLockPath(path)
      ) {
        removeStaleOAuthRefreshLockDir(String(path))
        return
      }
      throw err
    }
  }) as typeof nodeFs.rmdirSync

  return {
    ...tolerant,
    rmdir,
    rmdirSync,
  }
}

function getOAuthRefreshLockOptions(
  claudeDir: string,
  onCompromisedCb?: () => void,
) {
  return {
    lockfilePath: join(claudeDir, OAUTH_REFRESH_LOCK_FILENAME),
    realpath: false as const,
    stale: 60_000,
    update: 5_000,
    fs: createOAuthRefreshLockFs(),
    onCompromised: (err: Error) => {
      logForDebugging(`OAuth refresh lock compromised: ${err.message}`, {
        level: 'error',
      })
      onCompromisedCb?.()
    },
  }
}

export async function inspectOAuthRefreshLock(
  err: unknown,
  claudeDir: string,
): Promise<OAuthRefreshLockSnapshot> {
  const rawFile =
    typeof err === 'object' &&
    err !== null &&
    'file' in err &&
    typeof (err as { file?: unknown }).file === 'string'
      ? (err as { file: string }).file
      : undefined
  const isCurrent =
    rawFile === undefined || resolve(rawFile) === resolve(claudeDir)
  const targetPath = isCurrent
    ? join(claudeDir, OAUTH_REFRESH_LOCK_FILENAME)
    : rawFile
  let mtimeMs: number | undefined
  let lockAgeMs: number | undefined
  try {
    const s = await stat(targetPath)
    mtimeMs = s.mtimeMs
    lockAgeMs = Math.max(0, Math.round(Date.now() - s.mtimeMs))
  } catch {
    lockAgeMs = undefined
  }
  return {
    contendedLock: isCurrent ? 'current' : 'legacy',
    lockAgeMs,
    mtimeMs,
  }
}

export function isSameOAuthRefreshLockSnapshot(
  a: OAuthRefreshLockSnapshot,
  b: OAuthRefreshLockSnapshot,
): boolean {
  return (
    a.mtimeMs !== undefined &&
    b.mtimeMs !== undefined &&
    a.contendedLock === b.contendedLock &&
    a.mtimeMs === b.mtimeMs
  )
}

async function tryTakeOverDeadOAuthRefreshLock(
  lockfilePath: string,
  watchedMtimeMs: number,
): Promise<'taken_over' | 'lock_changed' | 'failed'> {
  try {
    const current = await stat(lockfilePath)
    if (current.mtimeMs !== watchedMtimeMs) {
      return 'lock_changed'
    }
    await rm(lockfilePath, { recursive: true, force: true })
    return 'taken_over'
  } catch (e) {
    if ((e as { code?: string }).code === 'ENOENT') {
      return 'lock_changed'
    }
    return 'failed'
  }
}

async function checkAndRefreshOAuthTokenIfNeededImpl(
  retryCount: number,
  force: boolean,
  credentials?: unknown,
  storageV5?: unknown,
  totalWaitMs = 0,
  firstObservedLock?: OAuthRefreshLockSnapshot,
  takenOver = false,
  options?: CheckAndRefreshOAuthOptions,
): Promise<boolean> {
  void storageV5
  const MAX_RETRIES = 5

  if (isOAuthRefreshShuttingDown() || options?.signal?.aborted) {
    return false
  }
  if (options?.idle && !force && detectRecentSystemSleep().sleepDetected) {
    return false
  }

  await invalidateOAuthCacheIfDiskChanged()

  // densable Al: the fast check is `await il(credentials)`, not sync `mn()`.
  // A hover-rest handle can hold an expired token the sync cache never sees.
  const tokens = await getClaudeAIOAuthTokensAsync(credentials)
  if (!force) {
    if (tokens && !isOAuthTokenExpired(tokens.expiresAt)) {
      return false
    }
    if (!tokens?.refreshToken) {
      return false
    }
  }

  if (!tokens?.refreshToken) {
    return false
  }

  if (!shouldUseClaudeAIAuth(tokens.scopes)) {
    return false
  }

  // densable `if ($s.has(s.refreshToken)) return "known_dead_refresh_token"`
  if (isOAuthRefreshTokenKnownDead(tokens.refreshToken)) {
    return false
  }

  // densable `if (Hs.has(s.refreshToken)) return "account_on_hold"`
  if (isOAuthRefreshTokenOnHold(tokens.refreshToken)) {
    return false
  }

  // Re-read tokens async to check if they're still expired
  // Another process might have refreshed them
  getClaudeAIOAuthTokens.cache?.clear?.()
  clearKeychainCache()
  const freshTokens = await getClaudeAIOAuthTokensAsync(credentials)
  if (
    !freshTokens?.refreshToken ||
    !isOAuthTokenExpired(freshTokens.expiresAt)
  ) {
    return false
  }

  if (isOAuthRefreshTokenKnownDead(freshTokens.refreshToken)) {
    return false
  }

  if (isOAuthRefreshTokenOnHold(freshTokens.refreshToken)) {
    return false
  }

  // Official 2.1.331: skip disk OAuth refresh lock/write in diskless sessions.
  if (isDisklessActive()) {
    logForDebugging(
      'oauth_refresh_diskless: skipping disk OAuth refresh lock/write in diskless session',
    )
    logDisklessWriteSkipped('oauth_refresh_diskless', 'oauth-refresh.lock')
    return false
  }

  // Tokens are still expired, try to acquire lock and refresh
  const claudeDir = getClaudeConfigHomeDir()
  try {
    await mkdir(claudeDir, { recursive: true })
  } catch (err) {
    if (isDiskFullError(err)) {
      logError(err)
      logEvent('tengu_oauth_token_refresh_lock_error', {
        error: errorMessage(
          err,
        ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      throw new OAuthRefreshDiskFullError()
    }
    throw err
  }

  let release
  let isCompromised = false
  const releaseHold = beginOAuthRefreshLockHold()
  const lockOpts = getOAuthRefreshLockOptions(claudeDir, () => {
    isCompromised = true
  })
  try {
    logEvent('tengu_oauth_token_refresh_lock_acquiring', {})
    release = await lockfile.lock(claudeDir, lockOpts)
    logEvent('tengu_oauth_token_refresh_lock_acquired', {})
    void cleanupStaleOAuthRefreshLockTmpFiles(claudeDir)
  } catch (err) {
    releaseHold()
    if ((err as { code?: string }).code === 'ELOCKED') {
      const observed =
        firstObservedLock ?? (await inspectOAuthRefreshLock(err, claudeDir))
      // Another process has the lock, let's retry if we haven't exceeded max retries
      if (retryCount < MAX_RETRIES) {
        logEvent('tengu_oauth_token_refresh_lock_retry', {
          retryCount: retryCount + 1,
        })
        const waitMs = 1000 + Math.random() * 1000
        await sleep(waitMs)
        return checkAndRefreshOAuthTokenIfNeededImpl(
          retryCount + 1,
          force,
          credentials,
          storageV5,
          totalWaitMs + waitMs,
          observed,
          takenOver,
          options,
        )
      }
      // densable 2.1.314 (#1366): wait up to ALIVE_HOLDER_WAIT_MS (7.5s) to
      // distinguish an alive holder updating lock mtime from a dead holder.
      let latest = await inspectOAuthRefreshLock(err, claudeDir)
      if (
        isSameOAuthRefreshLockSnapshot(observed, latest) &&
        totalWaitMs < ALIVE_HOLDER_WAIT_MS
      ) {
        await sleep(ALIVE_HOLDER_WAIT_MS - totalWaitMs)
        latest = await inspectOAuthRefreshLock(err, claudeDir)
      }
      const holderAlive = !isSameOAuthRefreshLockSnapshot(observed, latest)
      if (
        !holderAlive &&
        !takenOver &&
        latest.contendedLock === 'current' &&
        latest.mtimeMs !== undefined
      ) {
        const takeoverOutcome = await tryTakeOverDeadOAuthRefreshLock(
          lockOpts.lockfilePath,
          latest.mtimeMs,
        )
        logEvent('tengu_oauth_token_refresh_lock_dead_holder_takeover', {
          outcome:
            takeoverOutcome as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          lockAgeMs: latest.lockAgeMs,
        })
        if (
          takeoverOutcome === 'taken_over' ||
          takeoverOutcome === 'lock_changed'
        ) {
          return checkAndRefreshOAuthTokenIfNeededImpl(
            0,
            force,
            credentials,
            storageV5,
            0,
            undefined,
            true,
            options,
          )
        }
      }
      logEvent('tengu_oauth_token_refresh_lock_retry_limit_reached', {
        maxRetries: MAX_RETRIES,
        contendedLock:
          latest.contendedLock as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        lockAgeMs: latest.lockAgeMs,
        holderAlive,
      })
      // densable 2.1.248 vp → "lock_timeout"; leftover boolean API throws Zye
      throw new OAuthRefreshLockTimeoutError()
    }
    // Official 2.1.354 (#88): If a leftover non-empty `.oauth_refresh.lock`
    // directory triggers ENOTEMPTY, recursively remove it and retry once.
    if (getErrnoCode(err) === 'ENOTEMPTY' && !takenOver) {
      try {
        removeStaleOAuthRefreshLockDir(lockOpts.lockfilePath)
        logForDebugging(
          'OAuth refresh lock: removed non-empty stale .oauth_refresh.lock directory and retrying',
        )
        return checkAndRefreshOAuthTokenIfNeededImpl(
          0,
          force,
          credentials,
          storageV5,
          totalWaitMs,
          undefined,
          true,
          options,
        )
      } catch (cleanupErr) {
        logError(cleanupErr)
      }
    }
    logError(err)
    logEvent('tengu_oauth_token_refresh_lock_error', {
      error: errorMessage(
        err,
      ) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    if (isDiskFullError(err)) {
      throw new OAuthRefreshDiskFullError()
    }
    // Official 2.1.326 (#60) `$Ye`: on drives that reject folder timestamp
    // updates or advisory lock files, proceed without the lock rather than
    // breaking token refresh.
    if (lockfile.isTimestampRejectionError(err)) {
      logForDebugging(
        `OAuth refresh lock unsupported on filesystem (${getErrnoCode(err) ?? errorMessage(err)}); proceeding unlocked`,
        { level: 'warn' },
      )
      release = async () => {}
    } else {
      return false
    }
  }
  let refreshToken: string | undefined
  let refreshWallStartMs = Date.now()
  let refreshMonoStartMs = performance.now()
  try {
    // Check one more time after acquiring lock
    getClaudeAIOAuthTokens.cache?.clear?.()
    clearKeychainCache()
    const lockedTokens = await getClaudeAIOAuthTokensAsync(credentials)
    if (
      !lockedTokens?.refreshToken ||
      !isOAuthTokenExpired(lockedTokens.expiresAt)
    ) {
      logEvent('tengu_oauth_token_refresh_race_resolved', {})
      return false
    }

    // densable `if ($s.has(y.refreshToken)) return "known_dead_refresh_token"`
    if (isOAuthRefreshTokenKnownDead(lockedTokens.refreshToken)) {
      return false
    }

    // densable `if (Hs.has(y.refreshToken)) return "account_on_hold"`
    if (isOAuthRefreshTokenOnHold(lockedTokens.refreshToken)) {
      return false
    }

    if (isCompromised) {
      logEvent('tengu_oauth_token_refresh_lock_compromised_pre_post', {})
      return false
    }

    // Official 2.1.352 (#291) & 2.1.353 (#197): do NOT send the single-use
    // refresh_token over the network if process shutdown or abort has started
    // while we were waiting on the lock.
    if (isOAuthRefreshShuttingDown() || options?.signal?.aborted) {
      logEvent('tengu_oauth_refresh_skipped_shutting_down', {})
      logForDebugging(
        'OAuth refresh skipped before POST because process is shutting down or aborted',
      )
      return false
    }

    logEvent('tengu_oauth_token_refresh_starting', {})
    const lockedRefreshToken = lockedTokens.refreshToken
    refreshToken = lockedRefreshToken
    const initialAccessToken = lockedTokens.accessToken
    const postedRefreshToken = lockedRefreshToken
    refreshWallStartMs = Date.now()
    refreshMonoStartMs = performance.now()
    // Official 2.1.352 (#291) & 2.1.353 (#197): mark the HTTP POST + CAS write
    // window as in-flight so gracefulShutdown / Ctrl+C waits for the rotated
    // refresh token to be persisted instead of signing the user out.
    const releasePost = beginOAuthRefreshPost()
    try {
      const refreshedTokens = await refreshOAuthToken(postedRefreshToken, {
        // For Claude.ai subscribers, omit scopes so the default
        // CLAUDE_AI_OAUTH_SCOPES applies — this allows scope expansion
        // (e.g. adding user:file_upload) on refresh without re-login.
        scopes: shouldUseClaudeAIAuth(lockedTokens.scopes)
          ? undefined
          : lockedTokens.scopes,
        signal: options?.signal,
      })
      // Official 2.1.337 (#332 `bOi`): compare-and-swap write guarded by
      // `postedRefreshToken` and `isCompromised` so a slow token renewal never
      // overwrites a newer `claude auth login`.
      saveOAuthTokensWithCas({
        isCompromised,
        postedRefreshToken,
        refreshedTokens,
      })
    } finally {
      releasePost()
    }

    // Clear the cache after refreshing token
    getClaudeAIOAuthTokens.cache?.clear?.()
    clearKeychainCache()
    return true
  } catch (error) {
    if (isCompromised) {
      logForDebugging(
        `OAuth refresh failed while lock compromised: ${errorMessage(error)}`,
        { level: 'error' },
      )
      logEvent('tengu_oauth_token_refresh_lock_compromised_in_catch', {})
      getClaudeAIOAuthTokens.cache?.clear?.()
      clearKeychainCache()
      const recovered = await getClaudeAIOAuthTokensAsync(credentials)
      if (
        recovered &&
        (recovered.accessToken !== freshTokens.accessToken ||
          !isOAuthTokenExpired(recovered.expiresAt))
      ) {
        logEvent('tengu_oauth_token_refresh_race_recovered', {})
        return true
      }
      return false
    }

    logError(error)

    getClaudeAIOAuthTokens.cache?.clear?.()
    clearKeychainCache()
    const currentTokens = await getClaudeAIOAuthTokensAsync(credentials)
    if (
      currentTokens &&
      (currentTokens.accessToken !== freshTokens.accessToken ||
        !isOAuthTokenExpired(currentTokens.expiresAt))
    ) {
      logEvent('tengu_oauth_token_refresh_race_recovered', {})
      return true
    }

    // densable `if (Ms(m) && g) await Vk(g, r)`
    // Official 2.1.352 (#291), 2.1.353 (#197), 2.1.354 (#87): NEVER mark/clear
    // stored credentials when a refresh failed during shutdown, Ctrl+C/abort,
    // transient network error, or a laptop sleep/clock jump.
    if (refreshToken && isOAuthRefreshDeadInvalidGrant(error)) {
      if (
        shouldMarkOAuthRefreshTokenDead({
          error,
          wallStartMs: refreshWallStartMs,
          monoStartMs: refreshMonoStartMs,
          shuttingDown: isOAuthRefreshShuttingDown(),
          aborted: options?.signal?.aborted === true,
        })
      ) {
        await markDeadOAuthRefreshToken(refreshToken)
      } else {
        logEvent('tengu_oauth_refresh_dead_mark_suppressed', {})
        logForDebugging(
          'OAuth refresh: suppressed clearing credentials because refresh failed during shutdown, abort, transient network error, or clock jump',
          { level: 'warn' },
        )
      }
    }

    // densable `if (Xl(m) && g) return Hs.set(g, uT(m)), E(...), "account_on_hold"`
    if (isOAuthRefreshAccountOnHoldError(error) && refreshToken) {
      rememberOAuthAccountOnHold(
        refreshToken,
        getOAuthRefreshAccountOnHoldUrl(error),
      )
      logEvent('tengu_oauth_refresh_token_account_on_hold', {})
    }

    if (isDiskFullError(error)) {
      throw new OAuthRefreshDiskFullError()
    }

    return false
  } finally {
    try {
      logEvent('tengu_oauth_token_refresh_lock_releasing', {})
      await release()
      logEvent('tengu_oauth_token_refresh_lock_released', {})
    } finally {
      releaseHold()
    }
  }
}

/**
 * Official gO / V4r / O4t / Sjo / I4t (#860) — track in-flight OAuth refresh locks
 * so short-lived commands (e.g. `claude auth status`, `claude plugin list`) can
 * wait briefly for an active refresh to finish before exiting.
 */
type OAuthRefreshHoldState = {
  held: number
  postInFlight: number
  shuttingDown: boolean
  released: PromiseWithResolvers<void> | null
}

const oauthRefreshHoldStates = new WeakOwnerCache<OAuthRefreshHoldState>(
  () => ({ held: 0, postInFlight: 0, shuttingDown: false, released: null }),
)

export function setOAuthRefreshShuttingDown(active: boolean): void {
  oauthRefreshHoldStates.of(getBootstrapSessionHost()).shuttingDown = active
}

export function isOAuthRefreshShuttingDown(): boolean {
  return oauthRefreshHoldStates.of(getBootstrapSessionHost()).shuttingDown
}

export function beginOAuthRefreshPost(): () => void {
  const state = oauthRefreshHoldStates.of(getBootstrapSessionHost())
  state.postInFlight++
  let active = true
  return () => {
    if (!active) return
    active = false
    state.postInFlight = Math.max(0, state.postInFlight - 1)
  }
}

export function isOAuthRefreshPostInFlight(): boolean {
  return oauthRefreshHoldStates.of(getBootstrapSessionHost()).postInFlight > 0
}

const OAUTH_REFRESH_EXIT_WAIT_BASE_MS = 2000
const OAUTH_REFRESH_EXIT_WAIT_DEADLINE_MS = 8500

export function beginOAuthRefreshLockHold(): () => void {
  const state = oauthRefreshHoldStates.of(getBootstrapSessionHost())
  state.held++
  let active = true
  return () => {
    if (!active) return
    active = false
    if (--state.held === 0) {
      state.released?.resolve()
      state.released = null
    }
  }
}

export function getHeldOAuthRefreshPromise(): Promise<void> | null {
  const state = oauthRefreshHoldStates.of(getBootstrapSessionHost())
  if (state.held === 0) return null
  state.released ??= Promise.withResolvers<void>()
  return state.released.promise
}

export function getOAuthRefreshExitWaitMs(untilDeadline = false): number {
  return untilDeadline
    ? Math.max(
        OAUTH_REFRESH_EXIT_WAIT_BASE_MS,
        OAUTH_REFRESH_EXIT_WAIT_DEADLINE_MS - process.uptime() * 1000,
      )
    : OAUTH_REFRESH_EXIT_WAIT_BASE_MS
}

export async function waitForHeldOAuthRefresh(
  timeoutMs: number = getOAuthRefreshExitWaitMs(),
): Promise<boolean> {
  try {
    const held = getHeldOAuthRefreshPromise()
    if (held === null) return true
    let timer: ReturnType<typeof setTimeout> | undefined
    const settled = await Promise.race([
      held.then(() => true),
      new Promise<boolean>(resolve => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs), false)
        timer.unref?.()
      }),
    ])
    if (timer !== undefined) clearTimeout(timer)
    if (!settled) {
      logForDebugging(
        `OAuth refresh still in flight after ${timeoutMs}ms; exiting without waiting further`,
      )
    }
    return settled
  } catch {
    return false
  }
}

export function resetOAuthRefreshHoldForTesting(): void {
  const state = oauthRefreshHoldStates.of(getBootstrapSessionHost())
  state.held = 0
  state.postInFlight = 0
  state.shuttingDown = false
  state.released?.resolve()
  state.released = null
  const clock = oauthClockMonitorStates.of(getBootstrapSessionHost())
  clock.lastWallMs = Date.now()
  clock.lastMonoMs = performance.now()
  clock.lastSleepDetectedAtMonoMs = null
}

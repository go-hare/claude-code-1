/**
 * densable 2.1.243 #24 WIF CI token share — official H / Ee / y / pe / me / lt.
 * Wrap chain: user_oauth `y(H(Ee(p), after-recorded-401), fail-closed)`;
 * OIDC env-quad `y(H(p, always), fail-open)`.
 */

import { readFile } from 'fs/promises'
import { dirname } from 'path'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../services/analytics/index.js'
import { AnthropicProfileOauthError } from './anthropicProfileError.js'
import { registerCleanup } from './cleanupRegistry.js'
import { logForDebugging } from './debug.js'
import { errorMessage, getErrnoCode } from './errors.js'
import * as lockfile from './lockfile.js'
import { logError } from './log.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'
import { sleep } from './sleep.js'

/** Match densable B / OIDC_CACHE_BACKGROUND_SEC without importing anthropicOidc. */
const WIF_CACHE_BACKGROUND_SEC = 30

export const WIF_FAILED_ACCESS_TOKENS_MAX = 20

/** Official `ue`. */
export const WIF_LOCK_RETRIES = {
  'fail-closed': 5,
  'fail-open': 15,
} as const

const WIF_LOCK_STALE_MS = 60_000
const WIF_LOCK_UPDATE_MS = 5_000

type WifCredentialRaceHostState = {
  failedAccessTokens: Set<string>
  /**
   * Official 2.1.325 #2289 (`D9s` / `renewsToken`) — short commands like
   * `claude auth status` disable WIF token renewal so they never acquire/strand
   * a credentials lock when exiting quickly.
   */
  wifTokenRenewalAllowed: boolean
  /** Active WIF lock release callbacks so short commands / exit release locks immediately. */
  activeWifLockReleases: Set<() => Promise<void>>
  wifExitCleanupRegistered: boolean
}

const wifStateByHost = new HostSlot<WifCredentialRaceHostState>(() => ({
  failedAccessTokens: new Set<string>(),
  wifTokenRenewalAllowed: true,
  activeWifLockReleases: new Set<() => Promise<void>>(),
  wifExitCleanupRegistered: false,
}))

function getWifHostState(): WifCredentialRaceHostState {
  return wifStateByHost.of(getBootstrapSessionHost())
}

export function declareNoWifTokenRenewal(): void {
  getWifHostState().wifTokenRenewalAllowed = false
}

export function isWifTokenRenewalAllowed(): boolean {
  return getWifHostState().wifTokenRenewalAllowed
}

async function releaseHeldWifLocksForState(
  hostState: WifCredentialRaceHostState,
): Promise<void> {
  const releases = Array.from(hostState.activeWifLockReleases)
  hostState.activeWifLockReleases.clear()
  await Promise.allSettled(
    releases.map(async rel => {
      try {
        await rel()
      } catch (err) {
        if (!isIgnorableLockRelease(err)) {
          logForDebugging(`wif: exit lock release failed: ${err}`)
        }
      }
    }),
  )
}

export async function releaseAllHeldWifLocks(): Promise<void> {
  const hostState = wifStateByHost.peek(getBootstrapSessionHost())
  if (!hostState) return
  await releaseHeldWifLocksForState(hostState)
}

function ensureWifExitCleanupRegistered(
  hostState: WifCredentialRaceHostState,
): void {
  if (hostState.wifExitCleanupRegistered) return
  hostState.wifExitCleanupRegistered = true
  const stateRef = new WeakRef(hostState)
  registerCleanup(async () => {
    const liveState = stateRef.deref()
    if (!liveState) return
    await releaseHeldWifLocksForState(liveState)
    liveState.wifExitCleanupRegistered = false
  })
}

export type WifSiblingAdoptionMode = 'always' | 'after-recorded-401'
export type WifLockMode = keyof typeof WIF_LOCK_RETRIES

export type WifAccessToken = {
  token: string
  expiresAt: number | null
}

export type WifTokenProviderOpts = { forceRefresh?: boolean }

export type WifTokenProvider = (
  opts?: WifTokenProviderOpts,
) => Promise<WifAccessToken>

type LockFn = (
  file: string,
  options?: {
    stale?: number
    update?: number
    onCompromised?: (err: Error) => void
  },
) => Promise<() => Promise<void>>

let lockForTests: LockFn | undefined
let sleepForTests: ((ms: number) => Promise<void>) | undefined

function analyticsMode(
  mode: string,
): AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  return mode as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
}

function nowUnixSec(): number {
  return Math.floor(Date.now() / 1000)
}

/** densable lt(e) — record rejected exchange token before cache invalidate. */
export function recordWifFailedAccessToken(token: string | undefined): void {
  if (!token) return
  const { failedAccessTokens } = getWifHostState()
  failedAccessTokens.add(token)
  if (failedAccessTokens.size <= WIF_FAILED_ACCESS_TOKENS_MAX) return
  for (const stale of failedAccessTokens) {
    failedAccessTokens.delete(stale)
    if (failedAccessTokens.size <= WIF_FAILED_ACCESS_TOKENS_MAX) break
  }
}

export function clearWifCredentialRaceStateForTests(): void {
  const hostState = getWifHostState()
  hostState.failedAccessTokens.clear()
  hostState.wifTokenRenewalAllowed = true
  hostState.activeWifLockReleases.clear()
  lockForTests = undefined
  sleepForTests = undefined
}

export function setWifCredentialsLockForTests(
  next: {
    lock?: LockFn
    sleep?: (ms: number) => Promise<void>
  } | null,
): void {
  lockForTests = next?.lock
  sleepForTests = next?.sleep
}

export function getWifFailedAccessTokensForTests(): ReadonlySet<string> {
  return getWifHostState().failedAccessTokens
}

/** densable `o.has(c)` — skip pinning a bearer `lt` already rejected. */
export function isWifFailedAccessToken(token: string | undefined): boolean {
  return Boolean(token && getWifHostState().failedAccessTokens.has(token))
}

async function readCredentialsRecord(
  credentialsPath: string,
): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(credentialsPath, 'utf-8')) as Record<
      string,
      unknown
    >
  } catch {
    return null
  }
}

/**
 * densable H(e,t,r,o) — on forceRefresh, adopt sibling-written access_token
 * when `r==="always" || o.size>0` and the file token is still in-band.
 */
export function wrapWifSiblingRotatedTokenAdoption(
  provider: WifTokenProvider,
  credentialsPath: string,
  mode: WifSiblingAdoptionMode,
  rejectedTokens?: ReadonlySet<string>,
): WifTokenProvider {
  return async opts => {
    if (!opts?.forceRefresh) return provider(opts)
    const activeRejected =
      rejectedTokens ?? getWifHostState().failedAccessTokens
    if (mode === 'always' || activeRejected.size > 0) {
      try {
        const parsed = await readCredentialsRecord(credentialsPath)
        const token = parsed?.access_token
        const expiresAt = parsed?.expires_at
        if (
          typeof token === 'string' &&
          token &&
          !activeRejected.has(token) &&
          (typeof expiresAt !== 'number' ||
            nowUnixSec() < expiresAt - WIF_CACHE_BACKGROUND_SEC)
        ) {
          logEvent('tengu_wif_user_oauth_refresh_race_resolved', {
            mode: analyticsMode(mode),
          })
          logForDebugging(
            'wif: adopting sibling-rotated access token from credentials file; skipping refresh grant',
          )
          return {
            token,
            expiresAt: typeof expiresAt === 'number' ? expiresAt : null,
          }
        }
      } catch (err) {
        logForDebugging(
          `wif: rotated-token adoption check failed: ${errorMessage(err)}`,
        )
      }
    }
    return provider(opts)
  }
}

function isInvalidGrantWithoutAccountHold(err: unknown): boolean {
  if (!(err instanceof AnthropicProfileOauthError)) return false
  if (err.statusCode !== 400 && err.statusCode !== 401) return false
  const body = err.body
  const bodyStr = typeof body === 'string' ? body : JSON.stringify(body ?? '')
  if (bodyStr.includes('account_on_hold')) return false
  if (typeof body === 'string' && body.includes('"invalid_grant"')) return true
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const error = (body as Record<string, unknown>).error
    return error === 'invalid_grant'
  }
  return false
}

/**
 * densable Ee(e,t) — stale refresh_token in credentials file → clear on invalid_grant.
 */
export function wrapWifInvalidGrantRefreshCleanup(
  provider: WifTokenProvider,
  credentialsPath: string,
  writeCredentials: (
    path: string,
    value: Record<string, unknown>,
  ) => Promise<void>,
): WifTokenProvider {
  return async opts => {
    const before = await readCredentialsRecord(credentialsPath)
    const refreshBefore =
      typeof before?.refresh_token === 'string' ? before.refresh_token : null
    try {
      return await provider(opts)
    } catch (err) {
      if (
        isInvalidGrantWithoutAccountHold(err) &&
        typeof refreshBefore === 'string' &&
        refreshBefore
      ) {
        try {
          const after = await readCredentialsRecord(credentialsPath)
          if (after && after.refresh_token === refreshBefore) {
            await writeCredentials(credentialsPath, {
              ...after,
              refresh_token: undefined,
            })
            logEvent('tengu_wif_user_oauth_refresh_token_cleared', {})
          }
        } catch (writeErr) {
          if (writeErr instanceof AnthropicProfileOauthError) {
            logForDebugging(
              `wif: refresh-token cleanup write failed: ${writeErr.message}`,
              { level: 'warn' },
            )
          } else {
            logError(
              new Error(
                `WIF: failed to clear stale user_oauth refresh_token: ${errorMessage(writeErr)}`,
              ),
            )
          }
        }
      }
      throw err
    }
  }
}

/** Official `O` — already-released proper-lockfile handle. */
function isIgnorableLockRelease(err: unknown): boolean {
  const code = getErrnoCode(err)
  return code === 'ERELEASED' || code === 'ENOTACQUIRED'
}

/**
 * Official `me` — lock the credentials directory; ELOCKED retries then `d`.
 */
async function acquireWifCredentialsDirLock(
  dir: string,
  retries: number,
  mode: WifLockMode,
): Promise<() => Promise<void>> {
  const lockFn = lockForTests ?? lockfile.lock
  const wait = sleepForTests ?? ((ms: number) => sleep(ms))
  for (let attempt = 0; ; attempt++) {
    try {
      return await lockFn(dir, {
        stale: WIF_LOCK_STALE_MS,
        update: WIF_LOCK_UPDATE_MS,
        onCompromised: err =>
          logForDebugging(`WIF credentials lock compromised: ${err}`, {
            level: 'error',
          }),
      })
    } catch (err) {
      if (getErrnoCode(err) !== 'ELOCKED') throw err
      if (attempt >= retries) {
        logEvent('tengu_wif_user_oauth_lock_retry_limit', {
          attempt,
          mode: analyticsMode(mode),
        })
        throw new AnthropicProfileOauthError(
          `Could not acquire credentials lock at ${dir} after ${retries} retries`,
        )
      }
      logEvent('tengu_wif_user_oauth_lock_retry', {
        attempt,
        mode: analyticsMode(mode),
      })
      await wait(1000 + Math.random() * 1000)
    }
  }
}

/**
 * Official 2.1.325 #2343 (`ie`) — lockless read of a still-valid cached WIF
 * access token from the credentials file before waiting for the directory lock.
 */
export async function readValidCachedWifToken(
  credentialsPath: string,
  rejectedTokens: ReadonlySet<string> = getWifHostState().failedAccessTokens,
): Promise<WifAccessToken | null> {
  const parsed = await readCredentialsRecord(credentialsPath)
  if (!parsed) return null
  const token = parsed.access_token
  const rawExpires = parsed.expires_at
  const expiresAt = rawExpires == null ? null : Number(rawExpires)
  if (
    typeof token === 'string' &&
    token.length > 0 &&
    !rejectedTokens.has(token) &&
    (expiresAt === null ||
      (Number.isFinite(expiresAt) &&
        nowUnixSec() < expiresAt - WIF_CACHE_BACKGROUND_SEC))
  ) {
    return { token, expiresAt }
  }
  return null
}

/**
 * Official `y` / `pe` + 2.1.325 #2343 (`G`) + #2289 (`D9s`):
 * 1. When `!opts?.forceRefresh`, read a still-valid cached token from disk
 *    WITHOUT waiting for the credentials directory lock.
 * 2. When `declareNoWifTokenRenewal()` is active (e.g. `claude auth status`),
 *    refuse to acquire the lock / renew the token.
 * 3. Track active lock release handle so exit/short commands release it cleanly.
 */
export function wrapWifCredentialsLock(
  provider: WifTokenProvider,
  credentialsPath: string,
  mode: WifLockMode,
): WifTokenProvider {
  return async opts => {
    const hostState = getWifHostState()
    if (!opts?.forceRefresh) {
      try {
        const cached = await readValidCachedWifToken(
          credentialsPath,
          hostState.failedAccessTokens,
        )
        if (cached !== null) {
          return cached
        }
      } catch {
        // Fall through to locked refresh
      }
    }
    if (!hostState.wifTokenRenewalAllowed) {
      throw new AnthropicProfileOauthError(
        'The saved sign-in token has expired, was refused or cannot be read. This command does not renew it; a session does.',
      )
    }

    ensureWifExitCleanupRegistered(hostState)
    const dir = dirname(credentialsPath)
    let release: (() => Promise<void>) | undefined
    try {
      release = await acquireWifCredentialsDirLock(
        dir,
        WIF_LOCK_RETRIES[mode],
        mode,
      )
    } catch (err) {
      if (mode === 'fail-closed' || err instanceof AnthropicProfileOauthError) {
        throw err
      }
      logForDebugging(
        `wif: credentials lock unavailable at ${dir} (${errorMessage(err)}); refreshing without cross-process serialization`,
      )
      return provider(opts)
    }
    hostState.activeWifLockReleases.add(release)
    try {
      logEvent('tengu_wif_user_oauth_lock_acquired', {
        mode: analyticsMode(mode),
      })
      return await provider(opts)
    } finally {
      hostState.activeWifLockReleases.delete(release)
      logEvent('tengu_wif_user_oauth_lock_released', {
        mode: analyticsMode(mode),
      })
      try {
        await release()
      } catch (err) {
        if (isIgnorableLockRelease(err)) {
          logForDebugging(`wif: lock release failed: ${err}`)
        } else {
          logError(err)
        }
      }
    }
  }
}

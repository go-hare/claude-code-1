/**
 * Official 2.1.335 (#79) `Hp` / `Nn` / `hs` (`chunk-5764e5e4.js@309928`):
 * Computer Use approval TTL expiry.
 * - App grants expire after 2h idle (`appIdleMs = 7_200_000`) or 24h max age.
 * - `clipboardRead`, `clipboardWrite`, and `systemKeyCombos` expire after 30m
 *   idle (`otherIdleMs = 1_800_000`) or 24h max age (`maxAgeMs = 86_400_000`).
 */
import type { AppGrant, CuGrantFlags } from './types.js'

export interface ComputerUseGrantTtlConfig {
  readonly appIdleMs: number
  readonly otherIdleMs: number
  readonly maxAgeMs: number
}

export const COMPUTER_USE_GRANT_TTL: ComputerUseGrantTtlConfig = {
  appIdleMs: 7_200_000,
  otherIdleMs: 1_800_000,
  maxAgeMs: 86_400_000,
}

export const COMPUTER_USE_EXPIRING_GRANT_FLAGS = [
  'clipboardRead',
  'clipboardWrite',
  'systemKeyCombos',
] as const

export type ExpiringCuGrantFlag =
  (typeof COMPUTER_USE_EXPIRING_GRANT_FLAGS)[number]

/**
 * Official `Nn(lastUseAt, now, cfg = Hp)`:
 * Computes expiry timestamp cutoffs for app grants and sensitive flag grants.
 * When the session has used CU within the idle window (`now - lastUseAt < idle`),
 * only grants older than `maxAgeMs` expire; otherwise grants older than
 * `min(idle, maxAgeMs)` expire.
 */
export interface GrantExpiryCutoffOptions {
  /**
   * Official 2.1.345 (#355): on macOS, when the user submits a new prompt,
   * apps granted within the last 24 hours (`maxAgeMs`) remain usable again
   * even if more than `appIdleMs` (2h) elapsed since the last Computer Use call.
   */
  readonly onNewUserPrompt?: boolean
  readonly platform?: NodeJS.Platform
}

export function computeGrantExpiryCutoffs(
  lastUseAt: number | undefined,
  now: number = Date.now(),
  cfg: ComputerUseGrantTtlConfig = COMPUTER_USE_GRANT_TTL,
  options?: GrantExpiryCutoffOptions,
): { apps: number; others: number } {
  const cutoff = (idle: number): number =>
    lastUseAt !== undefined && now - lastUseAt < idle
      ? now - cfg.maxAgeMs
      : now - Math.min(idle, cfg.maxAgeMs)
  const effectivePlatform = options?.platform ?? process.platform
  const appsCutoff =
    options?.onNewUserPrompt === true && effectivePlatform === 'darwin'
      ? now - cfg.maxAgeMs
      : cutoff(cfg.appIdleMs)
  return {
    apps: appsCutoff,
    others: cutoff(cfg.otherIdleMs),
  }
}

export interface ComputerUseGrantSnapshot {
  allowedApps: readonly AppGrant[]
  grantFlags: CuGrantFlags
  grantFlagTimestamps?: Partial<Record<ExpiringCuGrantFlag, number>>
  lastComputerUseAt?: number
}

export interface PrunedComputerUseGrants {
  allowedApps: AppGrant[]
  grantFlags: CuGrantFlags
  grantFlagTimestamps: Partial<Record<ExpiringCuGrantFlag, number>>
  expiredAppBundleIds: string[]
  expiredFlags: ExpiringCuGrantFlag[]
}

/**
 * Prune expired app grants and sensitive flag grants (`clipboardRead`,
 * `clipboardWrite`, `systemKeyCombos`) based on `computeGrantExpiryCutoffs`.
 * Apps/flags without a recorded `grantedAt` timestamp are preserved until
 * stamped (matching legacy-grant compatibility).
 */
export function pruneExpiredComputerUseGrants(
  snapshot: ComputerUseGrantSnapshot,
  now: number = Date.now(),
  cfg: ComputerUseGrantTtlConfig = COMPUTER_USE_GRANT_TTL,
  options?: GrantExpiryCutoffOptions,
): PrunedComputerUseGrants {
  const cutoffs = computeGrantExpiryCutoffs(
    snapshot.lastComputerUseAt,
    now,
    cfg,
    options,
  )
  const keptApps: AppGrant[] = []
  const expiredAppBundleIds: string[] = []

  const MIN_REAL_EPOCH_MS = 1_000_000_000_000
  const isRealEpochNow = now >= MIN_REAL_EPOCH_MS
  const isComparableTimestamp = (ts: number | undefined): ts is number =>
    typeof ts === 'number' && (!isRealEpochNow || ts >= MIN_REAL_EPOCH_MS)

  for (const app of snapshot.allowedApps) {
    if (isComparableTimestamp(app.grantedAt) && app.grantedAt <= cutoffs.apps) {
      expiredAppBundleIds.push(app.bundleId)
    } else {
      keptApps.push(app)
    }
  }

  const nextFlags: CuGrantFlags = { ...snapshot.grantFlags }
  const nextTimestamps: Partial<Record<ExpiringCuGrantFlag, number>> = {
    ...(snapshot.grantFlagTimestamps ?? {}),
  }
  const expiredFlags: ExpiringCuGrantFlag[] = []

  for (const flag of COMPUTER_USE_EXPIRING_GRANT_FLAGS) {
    if (!nextFlags[flag]) continue
    const ts = nextTimestamps[flag]
    if (isComparableTimestamp(ts) && ts <= cutoffs.others) {
      nextFlags[flag] = false
      delete nextTimestamps[flag]
      expiredFlags.push(flag)
    }
  }

  return {
    allowedApps: keptApps,
    grantFlags: nextFlags,
    grantFlagTimestamps: nextTimestamps,
    expiredAppBundleIds,
    expiredFlags,
  }
}

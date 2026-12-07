import axios from 'axios'
import { z } from 'zod/v4'
import { getOauthConfig } from '../../constants/oauth.js'
import {
  getOauthAccountInfo,
  getSubscriptionType,
  isClaudeAISubscriber,
} from '../../utils/auth.js'
import { getGlobalConfig, saveGlobalConfig } from '../../utils/config.js'
import { logForDebugging } from '../../utils/debug.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { logError } from '../../utils/log.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { getBootstrapSessionHost, HostSlot } from '../../utils/sessionRoot.js'
import { getOAuthHeaders, prepareApiRequest } from '../../utils/teleport/api.js'
import type {
  ReferralCampaign,
  ReferralEligibilityResponse,
  ReferralRedemptionsResponse,
  ReferrerRewardInfo,
} from '../oauth/types.js'

/**
 * densable 2.1.236 `VsT` — malformed ~/.claude.json referrer_reward must
 * safeParse→null so spinner tips keep working (guest-pass-malformed).
 */
const referrerRewardSchema = lazySchema(() =>
  z.object({
    amount_minor_units: z.number(),
    currency: z.string().regex(/^[A-Za-z]{3}$/),
  }),
)

function parseReferrerReward(value: unknown): ReferrerRewardInfo | null {
  const parsed = referrerRewardSchema().safeParse(value)
  return parsed.success ? (parsed.data as ReferrerRewardInfo) : null
}

// Cache expiration time: 24 hours (eligibility changes only on subscription/experiment changes)
const CACHE_EXPIRATION_MS = 24 * 60 * 60 * 1000

// Official 2.1.331 [W-436]: track in-flight eligibility fetch per SessionHost
// to prevent duplicate API calls without sharing across isolated hosts.
const referralHostSlot = new HostSlot<{
  fetchInProgress: Promise<ReferralEligibilityResponse | null> | null
}>(() => ({ fetchInProgress: null }))

export async function fetchReferralEligibility(
  campaign: ReferralCampaign = 'claude_code_guest_pass',
): Promise<ReferralEligibilityResponse> {
  const { accessToken, orgUUID } = await prepareApiRequest()

  const headers = {
    ...getOAuthHeaders(accessToken),
    'x-organization-uuid': orgUUID,
  }

  const url = `${getOauthConfig().BASE_API_URL}/api/oauth/organizations/${orgUUID}/referral/eligibility`

  const response = await axios.get(url, {
    headers,
    params: { campaign },
    timeout: 5000, // 5 second timeout for background fetch
  })

  return response.data
}

export async function fetchReferralRedemptions(
  campaign: string = 'claude_code_guest_pass',
): Promise<ReferralRedemptionsResponse> {
  const { accessToken, orgUUID } = await prepareApiRequest()

  const headers = {
    ...getOAuthHeaders(accessToken),
    'x-organization-uuid': orgUUID,
  }

  const url = `${getOauthConfig().BASE_API_URL}/api/oauth/organizations/${orgUUID}/referral/redemptions`

  const response = await axios.get<ReferralRedemptionsResponse>(url, {
    headers,
    params: { campaign },
    timeout: 10000, // 10 second timeout
  })

  return response.data
}

/**
 * Prechecks for if user can access guest passes feature
 */
function shouldCheckForPasses(): boolean {
  return !!(
    getOauthAccountInfo()?.organizationUuid &&
    isClaudeAISubscriber() &&
    getSubscriptionType() === 'max'
  )
}

/**
 * Check cached passes eligibility from GlobalConfig
 * Returns current cached state and cache status
 */
export function checkCachedPassesEligibility(): {
  eligible: boolean
  needsRefresh: boolean
  hasCache: boolean
} {
  if (!shouldCheckForPasses()) {
    return {
      eligible: false,
      needsRefresh: false,
      hasCache: false,
    }
  }

  const orgId = getOauthAccountInfo()?.organizationUuid
  if (!orgId) {
    return {
      eligible: false,
      needsRefresh: false,
      hasCache: false,
    }
  }

  const config = getGlobalConfig()
  const cachedEntry = config.passesEligibilityCache?.[orgId]

  if (!cachedEntry) {
    // No cached entry, needs fetch
    return {
      eligible: false,
      needsRefresh: true,
      hasCache: false,
    }
  }

  const { eligible, timestamp } = cachedEntry
  const now = Date.now()
  const needsRefresh = now - timestamp > CACHE_EXPIRATION_MS

  return {
    eligible,
    needsRefresh,
    hasCache: true,
  }
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  BRL: 'R$',
  CAD: 'CA$',
  AUD: 'A$',
  NZD: 'NZ$',
  SGD: 'S$',
}

export function formatCreditAmount(reward: ReferrerRewardInfo): string {
  const symbol = CURRENCY_SYMBOLS[reward.currency] ?? `${reward.currency} `
  const amount = reward.amount_minor_units / 100
  const formatted = amount % 1 === 0 ? amount.toString() : amount.toFixed(2)
  return `${symbol}${formatted}`
}

/**
 * Get cached referrer reward info from eligibility cache
 * Returns the reward info if the user is in a v1 campaign, null otherwise
 */
export function getCachedReferrerReward(): ReferrerRewardInfo | null {
  const orgId = getOauthAccountInfo()?.organizationUuid
  if (!orgId) return null
  const config = getGlobalConfig()
  const cachedEntry = config.passesEligibilityCache?.[orgId]
  // densable Efr→wgm(VsT.safeParse): malformed reward → null (tip stays up).
  return parseReferrerReward(cachedEntry?.referrer_reward)
}

const DEFAULT_PASSES_LIMIT = 3

export type PassesLastSeenEntry = {
  remaining: number
  limit: number | null
}

type ConfigWithPassesLastSeen = ReturnType<typeof getGlobalConfig> & {
  passesLastSeenByOrg?: Record<string, PassesLastSeenEntry>
}

/**
 * Official 2.1.336 (#183) `Ll`: validate a non-negative safe integer count.
 */
export function toSafeNonNegativeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : null
}

/**
 * Official 2.1.336 (#183) `bmt`: get the cached remaining passes count from
 * eligibility cache (validated as a safe non-negative integer, or null).
 */
export function getCachedRemainingPasses(): number | null {
  const orgId = getOauthAccountInfo()?.organizationUuid
  if (!orgId) return null
  const config = getGlobalConfig()
  const cachedEntry = config.passesEligibilityCache?.[orgId]
  return toSafeNonNegativeInt(cachedEntry?.remaining_passes)
}

/**
 * Official 2.1.336 (#183) `Cui`: reconcile per-org `passesLastSeenByOrg`
 * against the cached eligibility entry. Resets `passesUpsellSeenCount` and
 * `hasVisitedPasses` only when `remaining > prevRemaining` OR
 * (`remaining > 0 && limit > prevLimit`).
 */
export function reconcilePassesLastSeenByOrg<
  T extends ConfigWithPassesLastSeen,
>(config: T, orgId: string | undefined): T {
  if (!orgId) return config
  const cached = config.passesEligibilityCache?.[orgId] as
    | { remaining_passes?: unknown; limit?: unknown }
    | undefined
  const remaining = toSafeNonNegativeInt(cached?.remaining_passes)
  if (remaining === null) return config
  const limit = toSafeNonNegativeInt(cached?.limit)
  const prev = config.passesLastSeenByOrg?.[orgId]
  if (prev?.remaining === remaining && prev.limit === limit) {
    return config
  }
  const prevRemaining =
    toSafeNonNegativeInt(prev?.remaining) ?? config.passesLastSeenRemaining ?? 0
  const prevLimit =
    toSafeNonNegativeInt(prev?.limit) ??
    Math.max(DEFAULT_PASSES_LIMIT, prevRemaining)
  const refreshed =
    remaining > prevRemaining || (remaining > 0 && (limit ?? 0) > prevLimit)
  return {
    ...config,
    ...(refreshed && {
      passesUpsellSeenCount: 0,
      hasVisitedPasses: false,
      passesLastSeenRemaining: remaining,
    }),
    passesLastSeenByOrg: {
      ...config.passesLastSeenByOrg,
      [orgId]: { remaining, limit },
    },
  }
}

/**
 * Fetch passes eligibility and store in GlobalConfig
 * Returns the fetched response or null on error
 */
export async function fetchAndStorePassesEligibility(): Promise<ReferralEligibilityResponse | null> {
  const state = referralHostSlot.of(getBootstrapSessionHost())
  // Return existing promise if fetch is already in progress
  if (state.fetchInProgress) {
    logForDebugging('Passes: Reusing in-flight eligibility fetch')
    return state.fetchInProgress
  }

  const orgId = getOauthAccountInfo()?.organizationUuid

  if (!orgId) {
    return null
  }

  // Store the promise to share with concurrent calls
  let inFlight: Promise<ReferralEligibilityResponse | null> | null = null
  inFlight = (async () => {
    try {
      const response = await fetchReferralEligibility()

      const cacheEntry = {
        ...response,
        timestamp: Date.now(),
      }

      saveGlobalConfig(current =>
        reconcilePassesLastSeenByOrg(
          {
            ...current,
            passesEligibilityCache: {
              ...current.passesEligibilityCache,
              [orgId]: cacheEntry,
            },
          },
          orgId,
        ),
      )

      logForDebugging(
        `Passes eligibility cached for org ${orgId}: ${response.eligible}`,
      )

      return response
    } catch (error) {
      logForDebugging('Failed to fetch and cache passes eligibility')
      logError(error as Error)
      return null
    } finally {
      // Clear the promise when done
      if (state.fetchInProgress === inFlight) {
        state.fetchInProgress = null
      }
    }
  })()

  state.fetchInProgress = inFlight
  return inFlight
}

/**
 * Get cached passes eligibility data or fetch if needed
 * Main entry point for all eligibility checks
 *
 * This function never blocks on network - it returns cached data immediately
 * and fetches in the background if needed. On cold start (no cache), it returns
 * null and the passes command won't be available until the next session.
 */
export async function getCachedOrFetchPassesEligibility(): Promise<ReferralEligibilityResponse | null> {
  if (!shouldCheckForPasses()) {
    return null
  }

  const orgId = getOauthAccountInfo()?.organizationUuid
  if (!orgId) {
    return null
  }

  const config = getGlobalConfig()
  const cachedEntry = config.passesEligibilityCache?.[orgId]
  const now = Date.now()

  // No cache - trigger background fetch and return null (non-blocking)
  // The passes command won't be available this session, but will be next time
  if (!cachedEntry) {
    logForDebugging(
      'Passes: No cache, fetching eligibility in background (command unavailable this session)',
    )
    void fetchAndStorePassesEligibility()
    return null
  }

  // Cache exists but is stale - return stale cache and trigger background refresh
  if (now - cachedEntry.timestamp > CACHE_EXPIRATION_MS) {
    logForDebugging(
      'Passes: Cache stale, returning cached data and refreshing in background',
    )
    void fetchAndStorePassesEligibility() // Background refresh
    const { timestamp, ...response } = cachedEntry
    return response as ReferralEligibilityResponse
  }

  // Cache is fresh - return it immediately
  logForDebugging('Passes: Using fresh cached eligibility data')
  const { timestamp, ...response } = cachedEntry
  return response as ReferralEligibilityResponse
}

/**
 * Prefetch passes eligibility on startup
 */
export async function prefetchPassesEligibility(): Promise<void> {
  // Skip network requests if nonessential traffic is disabled
  if (isEssentialTrafficOnly()) {
    return
  }

  void getCachedOrFetchPassesEligibility()
}

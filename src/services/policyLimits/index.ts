/**
 * Policy Limits Service
 *
 * Fetches organization-level policy restrictions from the API and uses them
 * to disable CLI features. Follows the same patterns as remote managed settings
 * (fail open, ETag caching, background polling, retry logic).
 *
 * Eligibility:
 * - Console users (API key): All eligible
 * - OAuth users (Claude.ai): Only Team and Enterprise/C4E subscribers are eligible
 * - API fails open (non-blocking) - if fetch fails, continues without restrictions
 * - API returns empty restrictions for users without policy limits
 */

import axios from 'axios'
import { createHash } from 'crypto'
import { readFileSync as fsReadFileSync } from 'fs'
import { unlink, writeFile } from 'fs/promises'
import { join } from 'path'
import { getOauthConfig, OAUTH_BETA_HEADER } from '../../constants/oauth.js'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  getAnthropicApiKeyWithSource,
  getClaudeAIOAuthTokens,
  shouldSkipPolicyLimitsForProMaxStartup,
} from '../../utils/auth.js'
import { registerCleanup } from '../../utils/cleanupRegistry.js'
import { logForDebugging } from '../../utils/debug.js'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { classifyAxiosError } from '../../utils/errors.js'
import { safeParseJSON } from '../../utils/json.js'
import { isFirstPartyAnthropicBaseUrl } from '../../utils/model/providers.js'
import { isEssentialTrafficOnly } from '../../utils/privacyLevel.js'
import { getOrgPolicyAxiosProxyConfig } from '../../utils/proxy.js'
import {
  getBootstrapSession,
  getBootstrapSessionHost,
  HostSlot,
  runWithSession,
} from '../../utils/sessionHost.js'
import { sleep } from '../../utils/sleep.js'
import { jsonStringify } from '../../utils/slowOperations.js'
import { getClaudeCodeUserAgent } from '../../utils/userAgent.js'
import { getRetryDelay } from '../api/withRetry.js'
import {
  type PolicyLimitsFetchResult,
  type PolicyLimitsResponse,
  PolicyLimitsResponseSchema,
} from './types.js'
import {
  dropLeftoverPolicyHints,
  hintFromRefusedPolicyBody,
  isPolicyLimitsAllowed,
  isPolicyLimitsEligible,
  leftoverBuildHipaaStamp,
  leftoverHipaaEvidence,
  leftoverPersistHipaaStamp,
  leftoverPolicyLimitsHost,
  leftoverPolicyLimitsPrincipal,
  policyLimitsFeatureCopy,
  recordPolicyLimitsSettledWithoutVerdict,
  verifyDiskPolicyCache,
  type DiskPolicyCacheVerification,
  type PolicyLimitsFetchOutcome,
} from '../../utils/policyLimitsCore.js'

export { isPolicyLimitsEligible }

function stampPolicyLimitsFetchOutcome(e: PolicyLimitsFetchOutcome): void {
  leftoverPolicyLimitsHost().lastFetchOutcome = e
}

// Constants
const CACHE_FILENAME = 'policy-limits.json'
const FETCH_TIMEOUT_MS = 10000 // 10 seconds
const DEFAULT_MAX_RETRIES = 5
const POLLING_INTERVAL_MS = 60 * 60 * 1000 // 1 hour
export const REVALIDATE_IN_FULL_AFTER_MS = 6 * 60 * 60 * 1000 // 6 hours (Official BVa)

// Timeout for the loading promise to prevent deadlocks
const LOADING_PROMISE_TIMEOUT_MS = 30000 // 30 seconds

// Official 2.1.331 [W-247 Zod]: per-host policy limits state (`HostSlot` on `getBootstrapSessionHost()`).
type PolicyLimitsHostState = {
  pollingIntervalId: ReturnType<typeof setInterval> | null
  cleanupRegistered: boolean
  loadingCompletePromise: Promise<void> | null
  loadingCompleteResolve: (() => void) | null
  sessionCache: PolicyLimitsResponse['restrictions'] | null
  sessionArtifactCreateNotice: PolicyLimitsResponse['artifact_create_notice']
}

const policyLimitsStateByHost = new HostSlot<PolicyLimitsHostState>(() => ({
  pollingIntervalId: null,
  cleanupRegistered: false,
  loadingCompletePromise: null,
  loadingCompleteResolve: null,
  sessionCache: null,
  sessionArtifactCreateNotice: null,
}))

function getPolicyLimitsHostState(): PolicyLimitsHostState {
  return policyLimitsStateByHost.of(getBootstrapSessionHost())
}

function resetLeftoverPolicyLimitsSessionState(options?: {
  resetPrincipalAndEvidence?: boolean
}): void {
  const leftoverHost = leftoverPolicyLimitsHost()
  leftoverHost.sessionCache = null
  leftoverHost.complianceTaints = []
  leftoverHost.sessionCoreSkills = null
  leftoverHost.lastServedCoreSkills = null
  leftoverHost.sessionFromServerFetch = false
  leftoverHost.sessionAttributed = false
  leftoverHost.failOpenVerdict = false
  leftoverHost.diskAdoptionSuppressed = false
  leftoverHost.settledWithoutVerdictFor = null
  leftoverHost.attributedBearerDigest = null
  leftoverHost.evidenceRereadForBearer = null
  leftoverHost.lastFetchOutcome = null
  if (options?.resetPrincipalAndEvidence) {
    leftoverHost.oauthPrincipalMemo = null
    leftoverHost.hipaaEvidenceLoaded = false
  }
  dropLeftoverPolicyHints()
}

/**
 * Test-only sync reset. clearPolicyLimitsCache() does file I/O and is too
 * expensive for preload beforeEach; this only clears the host-scoped
 * singleton so downstream tests in the same shard see a clean slate.
 */
export function _resetPolicyLimitsForTesting(): void {
  stopBackgroundPolling()
  const state = policyLimitsStateByHost.peek(getBootstrapSessionHost())
  if (state) {
    state.sessionCache = null
    state.sessionArtifactCreateNotice = null
    state.loadingCompletePromise = null
    state.loadingCompleteResolve = null
  }
  resetLeftoverPolicyLimitsSessionState({ resetPrincipalAndEvidence: true })
}

export function _setArtifactCreateNoticeForTesting(
  notice: NonNullable<PolicyLimitsResponse['artifact_create_notice']> | null,
): void {
  getPolicyLimitsHostState().sessionArtifactCreateNotice = notice
}

/**
 * Initialize the loading promise for policy limits
 * This should be called early (e.g., in init.ts) to allow other systems
 * to await policy limits loading even if loadPolicyLimits() hasn't been called yet.
 *
 * Only creates the promise if the user is eligible for policy limits.
 * Includes a timeout to prevent deadlocks if loadPolicyLimits() is never called.
 */
export function initializePolicyLimitsLoadingPromise(): void {
  const state = getPolicyLimitsHostState()
  if (state.loadingCompletePromise) {
    return
  }

  if (isPolicyLimitsEligible() && !shouldSkipPolicyLimitsForProMaxStartup()) {
    state.loadingCompletePromise = new Promise(resolve => {
      state.loadingCompleteResolve = resolve

      const timer = setTimeout(() => {
        if (state.loadingCompleteResolve) {
          logForDebugging(
            'Policy limits: Loading promise timed out, resolving anyway',
          )
          state.loadingCompleteResolve()
          state.loadingCompleteResolve = null
        }
      }, LOADING_PROMISE_TIMEOUT_MS)
      timer.unref?.()
    })
  }
}

/**
 * Get the path to the policy limits cache file
 */
function getCachePath(): string {
  return join(getClaudeConfigHomeDir(), CACHE_FILENAME)
}

/**
 * Get the policy limits API endpoint
 */
function getPolicyLimitsEndpoint(): string {
  return `${getOauthConfig().BASE_API_URL}/api/claude_code/policy_limits`
}

/**
 * Recursively sort all keys in an object for consistent hashing
 */
function sortKeysDeep(obj: unknown): unknown {
  if (Array.isArray(obj)) {
    return obj.map(sortKeysDeep)
  }
  if (obj !== null && typeof obj === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      sorted[key] = sortKeysDeep(value)
    }
    return sorted
  }
  return obj
}

/**
 * Compute a checksum from restrictions content for HTTP caching
 */
function computeChecksum(
  restrictions: PolicyLimitsResponse['restrictions'],
): string {
  const sorted = sortKeysDeep(restrictions)
  const normalized = jsonStringify(sorted)
  const hash = createHash('sha256').update(normalized).digest('hex')
  return `sha256:${hash}`
}

const POLICY_LIMITS_V5_MAX_BYTES = 1_048_576

/**
 * densable ct / primePolicyLimitsCache @209394709.
 * Official: if (!C() || e === void 0 || !u()) return;
 * then storageV5.read(ie.state("policy-limits")).
 */
export async function primePolicyLimitsCache(
  storageV5: unknown,
): Promise<void> {
  const { isHoverRestOn } = await import(
    '../../utils/storageV5/hoverRestPin.js'
  )
  if (
    !isHoverRestOn() ||
    storageV5 === undefined ||
    !isPolicyLimitsEligible()
  ) {
    return
  }
  const host = storageV5 as {
    read?: (
      reqs: Array<{ key: unknown; offset: number; length: number }>,
    ) => Promise<
      | {
          ok: true
          value: {
            items: Array<{
              found: boolean
              totalBytes: number
              value?: Uint8Array | string
            }>
          }
        }
      | { ok: false; error: { code: string } }
    >
  }
  if (typeof host.read !== 'function') return
  try {
    const result = await host.read([
      {
        key: { namespace: 'state', id: 'policy-limits' },
        offset: 0,
        length: POLICY_LIMITS_V5_MAX_BYTES + 1,
      },
    ])
    if (!result.ok) {
      logForDebugging(
        `Policy limits: prime read failed: ${result.error.code}; raw cache read stays`,
      )
      return
    }
    const item = result.value.items[0]
    if (!item?.found) {
      return
    }
    if (item.totalBytes > POLICY_LIMITS_V5_MAX_BYTES) {
      logForDebugging(
        'Policy limits: prime skipped (oversize cache); raw cache read stays',
      )
      return
    }
    const raw =
      typeof item.value === 'string'
        ? item.value
        : item.value
          ? Buffer.from(item.value).toString('utf-8')
          : ''
    const parsed = PolicyLimitsResponseSchema().safeParse(
      safeParseJSON(raw, false),
    )
    if (parsed.success) {
      const complianceTaints = parsed.data.compliance_taints ?? []
      const coreSkills = parsed.data.core_skills ?? null
      const verification = verifyDiskPolicyCache(raw, getCachePath())
      if (verification.verified) {
        const hostState = getPolicyLimitsHostState()
        const leftoverHost = leftoverPolicyLimitsHost()
        hostState.sessionCache = parsed.data.restrictions
        hostState.sessionArtifactCreateNotice =
          parsed.data.artifact_create_notice ?? null
        leftoverHost.sessionCache = parsed.data.restrictions
        leftoverHost.complianceTaints = [...complianceTaints]
        leftoverHost.sessionCoreSkills = coreSkills
        leftoverHost.sessionFromServerFetch = false
        leftoverHost.sessionAttributed = true
        leftoverHost.attributedBearerDigest = verification.bearerDigest
      } else {
        hintFromRefusedPolicyBody({
          restrictions: parsed.data.restrictions,
          compliance_taints: complianceTaints,
        })
      }
    }
  } catch (error) {
    logForDebugging(`Policy limits: prime failed: ${String(error)}`)
  }
}

/**
 * Wait for the initial policy limits loading to complete
 * Returns immediately if user is not eligible or loading has already completed
 */
export async function waitForPolicyLimitsToLoad(): Promise<void> {
  const promise = policyLimitsStateByHost.peek(
    getBootstrapSessionHost(),
  )?.loadingCompletePromise
  if (promise) {
    await promise
  }
}

const FIRST_PARTY_ANTHROPIC_API_KEY_RE = /^(sk-ant-|sk-[\w-]{86}$)/

/**
 * Official BNa — true when the key matches Anthropic's first-party key format.
 */
function isFirstPartyAnthropicApiKey(apiKey: string): boolean {
  return FIRST_PARTY_ANTHROPIC_API_KEY_RE.test(apiKey.trim())
}

/**
 * Official `ose` (2.1.299 #634): when `ANTHROPIC_BASE_URL` is a custom
 * third-party host, do not send a non-Anthropic gateway API key to Anthropic
 * endpoints (`bootstrap`, `policy_limits`, etc.). First-party Anthropic keys
 * (`sk-ant-...` / `sk-<86>`) are still sent.
 */
export function filterAnthropicSendableApiKey(
  apiKey: string | null | undefined,
): string | null {
  if (!apiKey) {
    return null
  }
  if (!isFirstPartyAnthropicBaseUrl() && !isFirstPartyAnthropicApiKey(apiKey)) {
    return null
  }
  return apiKey
}

/**
 * Get auth headers for policy limits without calling getSettings()
 * Supports both API key and OAuth authentication.
 */
export function getAuthHeaders(): {
  headers: Record<string, string>
  error?: string
} {
  // Try API key first (for Console users)
  try {
    const { key: rawApiKey } = getAnthropicApiKeyWithSource({
      skipRetrievingKeyFromApiKeyHelper: true,
    })
    const apiKey = filterAnthropicSendableApiKey(rawApiKey)
    if (apiKey) {
      return {
        headers: {
          'x-api-key': apiKey,
        },
      }
    }
  } catch {
    // No API key available - continue to check OAuth
  }

  // Fall back to OAuth tokens (for Claude.ai users)
  const oauthTokens = getClaudeAIOAuthTokens()
  if (oauthTokens?.accessToken) {
    return {
      headers: {
        Authorization: `Bearer ${oauthTokens.accessToken}`,
        'anthropic-beta': OAUTH_BETA_HEADER,
      },
    }
  }

  return {
    headers: {},
    error: 'No authentication available',
  }
}

import {
  type AbortableAttempt,
  hedgeStalledRequest,
  STALLED_POLICY_FETCH_HEDGE_DELAY_MS,
  startAbortableAttempt,
} from './stalledPolicyRetry.js'

export {
  type AbortableAttempt,
  fetchPolicyLimits as _fetchPolicyLimitsForTesting,
  fetchWithRetry as _fetchWithRetryForTesting,
  hedgeStalledRequest,
  STALLED_POLICY_FETCH_HEDGE_DELAY_MS,
  startAbortableAttempt,
}

/**
 * Fetch policy limits with retry logic and exponential backoff
 */
async function fetchWithRetry(
  cachedChecksum?: string,
  options?: { hedge?: boolean; hedgeDelayMs?: number },
): Promise<PolicyLimitsFetchResult> {
  let lastResult: PolicyLimitsFetchResult | null = null
  const useHedge = options?.hedge ?? true

  for (let attempt = 1; attempt <= DEFAULT_MAX_RETRIES + 1; attempt++) {
    if (useHedge && attempt === 1) {
      const hedged = await hedgeStalledRequest({
        first: startAbortableAttempt(signal =>
          fetchPolicyLimits(cachedChecksum, signal),
        ),
        send: signal => fetchPolicyLimits(cachedChecksum, signal),
        isAnswer: (res, otherInFlight) =>
          res.success ||
          (res.skipRetry === true &&
            !(otherInFlight && res.httpStatus === 401)),
        delayMs: options?.hedgeDelayMs,
        retryFollows: DEFAULT_MAX_RETRIES > 0,
      })
      lastResult = hedged.result
    } else {
      lastResult = await fetchPolicyLimits(cachedChecksum)
    }

    if (lastResult.success) {
      return lastResult
    }

    if (lastResult.skipRetry) {
      return lastResult
    }

    if (attempt > DEFAULT_MAX_RETRIES) {
      return lastResult
    }

    const outcome = leftoverPolicyLimitsHost().lastFetchOutcome
    if (outcome !== null && !outcome.success) {
      leftoverPolicyLimitsHost().lastFetchOutcome = {
        ...outcome,
        retrying: true,
      }
    }

    const delayMs = getRetryDelay(attempt)
    logForDebugging(
      `Policy limits: Retry ${attempt}/${DEFAULT_MAX_RETRIES} after ${delayMs}ms`,
    )
    await sleep(delayMs)
  }

  return lastResult!
}

/**
 * Fetch policy limits (single attempt, no retries)
 */
async function fetchPolicyLimits(
  cachedChecksum?: string,
  signal?: AbortSignal,
): Promise<PolicyLimitsFetchResult> {
  try {
    await checkAndRefreshOAuthTokenIfNeeded()

    const authHeaders = getAuthHeaders()
    if (authHeaders.error) {
      stampPolicyLimitsFetchOutcome({
        success: false,
        errorCode: 'auth_failed',
        retrying: false,
        httpStatus: null,
      })
      return {
        success: false,
        error: 'Authentication required for policy limits',
        skipRetry: true,
      }
    }

    const endpoint = getPolicyLimitsEndpoint()
    const headers: Record<string, string> = {
      ...authHeaders.headers,
      'User-Agent': getClaudeCodeUserAgent(),
    }

    if (cachedChecksum) {
      headers['If-None-Match'] = `"${cachedChecksum}"`
    }

    const response = await axios.get(endpoint, {
      headers,
      timeout: FETCH_TIMEOUT_MS,
      ...getOrgPolicyAxiosProxyConfig(),
      ...(signal ? { signal } : {}),
      validateStatus: status =>
        status === 200 || status === 304 || status === 404,
    })

    // Handle 304 Not Modified - cached version is still valid
    if (response.status === 304) {
      stampPolicyLimitsFetchOutcome({
        success: true,
        httpStatus: 304,
      })
      logForDebugging('Policy limits: Using cached restrictions (304)')
      return {
        success: true,
        restrictions: null, // Signal that cache is valid
        etag: cachedChecksum,
        httpStatus: 304,
      }
    }

    // Handle 404 Not Found - proxy/gateway is not forwarding /api/claude_code/policy_limits.
    // Do NOT return `{ success: true, restrictions: {} }`: fail closed so
    // `onCacheMiss: 'deny'/'hold'` policies remain enforced and
    // `leftoverPolicyLimitsUie()` surfaces `route_missing` guidance.
    if (response.status === 404) {
      stampPolicyLimitsFetchOutcome({
        success: false,
        httpStatus: 404,
        errorCode: 'request_failed',
        retrying: false,
      })
      logForDebugging('Policy limits: Endpoint returned 404 (route missing)')
      return {
        success: false,
        error: 'Policy limits endpoint returned 404',
        skipRetry: true,
        httpStatus: 404,
      }
    }

    const parsed = PolicyLimitsResponseSchema().safeParse(response.data)
    if (!parsed.success) {
      logForDebugging(
        `Policy limits: Invalid response format - ${parsed.error.message}`,
      )
      stampPolicyLimitsFetchOutcome({
        success: false,
        httpStatus: response.status,
        errorCode: 'request_failed',
        retrying: false,
      })
      return {
        success: false,
        error: 'Invalid policy limits format',
        httpStatus: response.status,
      }
    }

    stampPolicyLimitsFetchOutcome({
      success: true,
      httpStatus: 200,
    })
    logForDebugging('Policy limits: Fetched successfully')
    return {
      success: true,
      restrictions: parsed.data.restrictions,
      complianceTaints: parsed.data.compliance_taints ?? [],
      coreSkills: parsed.data.core_skills ?? null,
      artifactCreateNotice: parsed.data.artifact_create_notice ?? null,
      httpStatus: 200,
    }
  } catch (error) {
    // 404 is handled above via validateStatus, so it won't reach here
    const { kind, status, message } = classifyAxiosError(error)
    const httpStatus = status ?? null
    const errorCode =
      kind === 'auth'
        ? 'auth_failed'
        : kind === 'timeout'
          ? 'timeout'
          : kind === 'network'
            ? 'network_error'
            : 'request_failed'
    stampPolicyLimitsFetchOutcome({
      success: false,
      httpStatus,
      errorCode,
      retrying: false,
    })
    switch (kind) {
      case 'auth':
        return {
          success: false,
          error: 'Not authorized for policy limits',
          skipRetry: true,
          httpStatus: status,
        }
      case 'timeout':
        return { success: false, error: 'Policy limits request timeout' }
      case 'network':
        return { success: false, error: 'Cannot connect to server' }
      default:
        return { success: false, error: message }
    }
  }
}

type LoadedDiskPolicyCache = {
  payload: PolicyLimitsResponse
  rawContent: string
  verification: DiskPolicyCacheVerification
}

/**
 * Load policy limits payload from cache file along with companion stamp verification.
 */
// sync IO: called from sync context (getRestrictionsFromCache -> isPolicyAllowed)
function loadCachedPolicyLimitsWithVerification(): LoadedDiskPolicyCache | null {
  try {
    const cachePath = getCachePath()
    const content = fsReadFileSync(cachePath, 'utf-8')
    const data = safeParseJSON(content, false)
    const parsed = PolicyLimitsResponseSchema().safeParse(data)
    if (!parsed.success) {
      return null
    }
    const verification = verifyDiskPolicyCache(content, cachePath)
    return {
      payload: parsed.data,
      rawContent: content,
      verification,
    }
  } catch {
    return null
  }
}

async function persistStampForSerializedBody(
  serializedBody: string,
  complianceTaints: readonly string[],
): Promise<void> {
  let principal: ReturnType<typeof leftoverPolicyLimitsPrincipal> = null
  try {
    principal = leftoverPolicyLimitsPrincipal()
  } catch {
    principal = null
  }
  if (!principal) {
    return
  }
  const bodySha = createHash('sha256')
    .update(serializedBody, 'utf8')
    .digest('hex')
  const stamp = leftoverBuildHipaaStamp({
    principal,
    bodySha,
    confirmedAt: Date.now(),
    bodyTaints: complianceTaints,
    previous: leftoverHipaaEvidence(),
  })
  const persisted = await leftoverPersistHipaaStamp(stamp)
  if (persisted) {
    const leftoverHost = leftoverPolicyLimitsHost()
    leftoverHost.hipaaEvidence = {
      seen: stamp.hipaa_seen,
      incomplete: stamp.hipaa_seen_incomplete === true,
      ruledOut: stamp.hipaa_ruled_out ?? [],
    }
    leftoverHost.hipaaEvidenceLoaded = true
  }
}

function applyVerifiedCacheToHosts(
  cached: LoadedDiskPolicyCache & {
    verification: Extract<DiskPolicyCacheVerification, { verified: true }>
  },
  options: { fromServerFetch: boolean; failOpenVerdict: boolean },
): PolicyLimitsResponse['restrictions'] {
  const hostState = getPolicyLimitsHostState()
  const leftoverHost = leftoverPolicyLimitsHost()
  const complianceTaints = cached.payload.compliance_taints ?? []
  const coreSkills = cached.payload.core_skills ?? null
  hostState.sessionCache = cached.payload.restrictions
  hostState.sessionArtifactCreateNotice =
    cached.payload.artifact_create_notice ?? null
  leftoverHost.sessionCache = cached.payload.restrictions
  leftoverHost.complianceTaints = [...complianceTaints]
  leftoverHost.sessionCoreSkills = coreSkills
  if (options.fromServerFetch && coreSkills !== null) {
    leftoverHost.lastServedCoreSkills = coreSkills
  }
  leftoverHost.sessionFromServerFetch = options.fromServerFetch
  leftoverHost.sessionAttributed = true
  leftoverHost.failOpenVerdict = options.failOpenVerdict
  leftoverHost.diskAdoptionSuppressed = false
  leftoverHost.attributedBearerDigest = cached.verification.bearerDigest
  if (options.fromServerFetch) {
    leftoverHost.settledWithoutVerdictFor = null
    dropLeftoverPolicyHints()
  }
  return cached.payload.restrictions
}

/**
 * Save restrictions (and optional compliance_taints, core_skills,
 * artifact_create_notice) to cache file, and update companion HIPAA stamp.
 */
async function saveCachedRestrictions(
  restrictions: PolicyLimitsResponse['restrictions'],
  artifactCreateNotice?: PolicyLimitsResponse['artifact_create_notice'],
  complianceTaints: readonly string[] = [],
  coreSkills: unknown[] | null = null,
): Promise<void> {
  try {
    const path = getCachePath()
    const data: PolicyLimitsResponse = {
      restrictions,
      ...(complianceTaints.length > 0
        ? { compliance_taints: [...complianceTaints] }
        : {}),
      ...(coreSkills !== null ? { core_skills: coreSkills } : {}),
      ...(artifactCreateNotice
        ? { artifact_create_notice: artifactCreateNotice }
        : {}),
    }
    const serialized = jsonStringify(data, null, 2)
    await writeFile(path, serialized, {
      encoding: 'utf-8',
      mode: 0o600,
    })
    await persistStampForSerializedBody(serialized, complianceTaints)
    logForDebugging(`Policy limits: Saved to ${path}`)
  } catch (error) {
    logForDebugging(
      `Policy limits: Failed to save - ${error instanceof Error ? error.message : 'unknown error'}`,
    )
  }
}

/**
 * Fetch and load policy limits with file caching
 * Fails open for non-critical policies while keeping fail-closed catalog
 * policies (`onCacheMiss: 'deny'/'hold'`, `onFailOpenVerdict: 'deny'`) enforced.
 */
async function fetchAndLoadPolicyLimits(): Promise<
  PolicyLimitsResponse['restrictions'] | null
> {
  if (!isPolicyLimitsEligible() || shouldSkipPolicyLimitsForProMaxStartup()) {
    return null
  }

  const cached = loadCachedPolicyLimitsWithVerification()
  const verifiedCached =
    cached && cached.verification.verified
      ? (cached as LoadedDiskPolicyCache & {
          verification: Extract<DiskPolicyCacheVerification, { verified: true }>
        })
      : null
  if (cached && !cached.verification.verified) {
    hintFromRefusedPolicyBody({
      restrictions: cached.payload.restrictions,
      compliance_taints: cached.payload.compliance_taints ?? undefined,
    })
  }

  const cachedChecksum = verifiedCached
    ? computeChecksum(verifiedCached.payload.restrictions)
    : undefined

  try {
    const result = await fetchWithRetry(cachedChecksum)
    const hostState = getPolicyLimitsHostState()
    const leftoverHost = leftoverPolicyLimitsHost()

    if (!result.success) {
      leftoverHost.failOpenVerdict = true
      if (result.httpStatus === 404) {
        // HTTP 404 (route missing): never populate sessionCache = {} or delete
        // the disk cache. Suppress disk adoption so `onCacheMiss: 'deny'/'hold'`
        // stays fail-closed and `leftoverPolicyLimitsUie()` fires `route_missing`,
        // while still latching any restrictive cached hints/taints.
        hostState.sessionCache = null
        hostState.sessionArtifactCreateNotice = null
        leftoverHost.sessionCache = null
        leftoverHost.complianceTaints = []
        leftoverHost.sessionCoreSkills = null
        leftoverHost.sessionFromServerFetch = false
        leftoverHost.sessionAttributed = false
        leftoverHost.diskAdoptionSuppressed = true
        if (cached) {
          hintFromRefusedPolicyBody({
            restrictions: cached.payload.restrictions,
            compliance_taints: cached.payload.compliance_taints ?? undefined,
          })
        }
        return null
      }
      recordPolicyLimitsSettledWithoutVerdict()
      if (verifiedCached) {
        logForDebugging(
          'Policy limits: Using verified cache after fetch failure',
        )
        return applyVerifiedCacheToHosts(verifiedCached, {
          fromServerFetch: false,
          failOpenVerdict: true,
        })
      }
      return null
    }

    // Handle 304 Not Modified (only reachable when verifiedCached was used for ETag)
    if (result.restrictions === null && verifiedCached) {
      logForDebugging('Policy limits: Cache still valid (304 Not Modified)')
      const restrictions = applyVerifiedCacheToHosts(verifiedCached, {
        fromServerFetch: true,
        failOpenVerdict: false,
      })
      await persistStampForSerializedBody(
        verifiedCached.rawContent,
        verifiedCached.payload.compliance_taints ?? [],
      )
      return restrictions
    }

    const newRestrictions = result.restrictions ?? {}
    const newNotice = result.artifactCreateNotice ?? null
    const newComplianceTaints = result.complianceTaints ?? []
    const newCoreSkills = result.coreSkills ?? null
    let principal: ReturnType<typeof leftoverPolicyLimitsPrincipal> = null
    try {
      principal = leftoverPolicyLimitsPrincipal()
    } catch {
      principal = null
    }

    hostState.sessionCache = newRestrictions
    hostState.sessionArtifactCreateNotice = newNotice
    leftoverHost.sessionCache = newRestrictions
    leftoverHost.complianceTaints = [...newComplianceTaints]
    leftoverHost.sessionCoreSkills = newCoreSkills
    if (newCoreSkills !== null) {
      leftoverHost.lastServedCoreSkills = newCoreSkills
    }
    leftoverHost.sessionFromServerFetch = true
    leftoverHost.sessionAttributed = true
    leftoverHost.failOpenVerdict = false
    leftoverHost.diskAdoptionSuppressed = false
    leftoverHost.settledWithoutVerdictFor = null
    leftoverHost.attributedBearerDigest = principal?.bearerDigest ?? null
    dropLeftoverPolicyHints()

    await saveCachedRestrictions(
      newRestrictions,
      newNotice,
      newComplianceTaints,
      newCoreSkills,
    )
    logForDebugging('Policy limits: Applied new restrictions successfully')
    return newRestrictions
  } catch {
    leftoverPolicyLimitsHost().failOpenVerdict = true
    recordPolicyLimitsSettledWithoutVerdict()
    if (verifiedCached) {
      logForDebugging('Policy limits: Using verified cache after error')
      return applyVerifiedCacheToHosts(verifiedCached, {
        fromServerFetch: false,
        failOpenVerdict: true,
      })
    }
    return null
  }
}

/**
 * Official 2.1.323 (#2070): policy-level denial metadata overrides.
 * `allow_claude_browser_extension` sets `denialNamesNoRemedy: true` so org
 * policy denial messages do not mislead users into contacting an admin when no
 * admin toggle exists to re-enable Claude in Chrome.
 */
export type PolicyDenialMetadata = {
  readonly denialNamesNoRemedy?: boolean
}

export const POLICY_DENIAL_METADATA: Readonly<
  Record<string, PolicyDenialMetadata>
> = {
  allow_claude_browser_extension: {
    denialNamesNoRemedy: true,
  },
}

export function policyDenialNamesNoRemedy(policy: string): boolean {
  return POLICY_DENIAL_METADATA[policy]?.denialNamesNoRemedy === true
}

export function formatPolicyOrgDenialMessage(
  policy: string,
  options?: {
    featureLabel?: string
    verb?: string
    adminRemedy?: string
  },
): string {
  const copy = policyLimitsFeatureCopy(policy)
  const label = options?.featureLabel ?? copy.featureLabel
  const verb = options?.verb ?? copy.verb
  const base = `${label} ${verb} disabled by your organization's policy.`
  if (policyDenialNamesNoRemedy(policy) || !options?.adminRemedy) {
    return base
  }
  return `${base} ${options.adminRemedy}`
}

/**
 * Policies that default to denied when essential-traffic-only mode is active
 * and the policy cache is unavailable. Without this, a cache miss or network
 * timeout would silently re-enable these features for HIPAA orgs.
 */
const ESSENTIAL_TRAFFIC_DENY_ON_MISS = new Set(['allow_product_feedback'])

/**
 * Check if a specific policy is allowed
 * Returns true if the policy is unknown, unavailable, or explicitly allowed (fail open).
 * Exception: policies in ESSENTIAL_TRAFFIC_DENY_ON_MISS fail closed when
 * essential-traffic-only mode is active and the cache is unavailable.
 */
/**
 * densable eya — `restrictions[policy].allowed === true`.
 * No cache / unknown key is not enforced (fail-closed), unlike isPolicyAllowed.
 */
export function isPolicyEnforced(policy: string): boolean {
  const restrictions = getRestrictionsFromCache()
  return restrictions?.[policy]?.allowed === true
}

export function isPolicyAllowed(policy: string): boolean {
  getRestrictionsFromCache()
  if (
    isEssentialTrafficOnly() &&
    ESSENTIAL_TRAFFIC_DENY_ON_MISS.has(policy) &&
    leftoverPolicyLimitsHost().sessionCache === null
  ) {
    return false
  }
  return isPolicyLimitsAllowed(policy)
}

/**
 * densable `QD(e)`: `Ot(e) ? null : cw()===null ? "cache_miss" : "org_denied"`.
 *
 * `allow_remote_control` / `allow_remote_sessions` are in gold `S` — eligible
 * + empty cache is Ot=false, not fail-open. Other keys stay fail-open.
 */
const GOLD_S_FAIL_CLOSED_ON_ELIGIBLE_MISS = new Set([
  'allow_remote_control',
  'allow_remote_sessions',
])

export type PolicyDenyKind = 'cache_miss' | 'org_denied'

export function getPolicyDenyKind(policy: string): PolicyDenyKind | null {
  const restrictions = getRestrictionsFromCache()
  if (!restrictions) {
    if (
      isPolicyLimitsEligible() &&
      GOLD_S_FAIL_CLOSED_ON_ELIGIBLE_MISS.has(policy)
    ) {
      return 'cache_miss'
    }
    return null
  }
  if (isPolicyAllowed(policy)) return null
  return 'org_denied'
}

/**
 * densable `Ot` for gold `S` keys (`allow_remote_control` /
 * `allow_remote_sessions`): QD null → allowed. Eligible + empty cache is
 * cache_miss (denied), not isPolicyAllowed fail-open.
 */
export function isRemotePolicyAllowed(policy: string): boolean {
  return getPolicyDenyKind(policy) === null
}

/**
 * Get restrictions synchronously from session cache or verified disk cache.
 */
function getRestrictionsFromCache():
  | PolicyLimitsResponse['restrictions']
  | null {
  if (!isPolicyLimitsEligible() || shouldSkipPolicyLimitsForProMaxStartup()) {
    return null
  }

  const hostState = getPolicyLimitsHostState()
  if (hostState.sessionCache) {
    return hostState.sessionCache
  }

  const leftoverHost = leftoverPolicyLimitsHost()
  if (leftoverHost.sessionCache) {
    hostState.sessionCache = leftoverHost.sessionCache
    return leftoverHost.sessionCache
  }

  if (leftoverHost.diskAdoptionSuppressed) {
    return null
  }

  const cached = loadCachedPolicyLimitsWithVerification()
  if (cached) {
    if (cached.verification.verified) {
      return applyVerifiedCacheToHosts(
        cached as LoadedDiskPolicyCache & {
          verification: Extract<DiskPolicyCacheVerification, { verified: true }>
        },
        { fromServerFetch: false, failOpenVerdict: false },
      )
    }
    hintFromRefusedPolicyBody({
      restrictions: cached.payload.restrictions,
      compliance_taints: cached.payload.compliance_taints ?? undefined,
    })
  }

  return null
}

/**
 * Official 2.1.328 `len()` (chunk@288232181.js @43131):
 * `(yC() ?? a().sessionCache)?.artifact_create_notice?.text ?? null`
 * Return the organization's `artifact_create_notice` text from eligible disk/memory
 * cache, falling back to an already-populated in-memory session notice.
 */
export function getArtifactCreateNotice(): string | null {
  getRestrictionsFromCache()
  const inMemory =
    policyLimitsStateByHost.peek(getBootstrapSessionHost())
      ?.sessionArtifactCreateNotice?.text ?? null
  if (inMemory !== null) {
    return inMemory
  }
  if (!isPolicyLimitsEligible() || shouldSkipPolicyLimitsForProMaxStartup()) {
    return null
  }
  // Fail-closed for artifact_create_notice: an unstamped/unattributed disk
  // cache still surfaces an org approval requirement unless its stamp belongs
  // to a different principal.
  const disk = loadCachedPolicyLimitsWithVerification()
  if (
    disk &&
    (disk.verification.verified ||
      disk.verification.reason === 'stamp_absent' ||
      disk.verification.reason === 'principal_unavailable')
  ) {
    return disk.payload.artifact_create_notice?.text ?? null
  }
  return null
}

/**
 * Load policy limits during CLI initialization
 * Fails open - if fetch fails, continues without restrictions
 * Also starts background polling to pick up changes mid-session
 */
export async function loadPolicyLimits(): Promise<void> {
  const hostState = getPolicyLimitsHostState()
  if (isPolicyLimitsEligible() && !hostState.loadingCompletePromise) {
    hostState.loadingCompletePromise = new Promise(resolve => {
      hostState.loadingCompleteResolve = resolve
    })
  }

  try {
    await fetchAndLoadPolicyLimits()

    if (isPolicyLimitsEligible() && !shouldSkipPolicyLimitsForProMaxStartup()) {
      startBackgroundPolling()
    }
  } finally {
    if (hostState.loadingCompleteResolve) {
      hostState.loadingCompleteResolve()
      hostState.loadingCompleteResolve = null
    }
  }
}

/**
 * Refresh policy limits asynchronously (for auth state changes)
 * Used when login occurs
 */
export async function refreshPolicyLimits(): Promise<void> {
  await clearPolicyLimitsCache()

  if (!isPolicyLimitsEligible()) {
    return
  }

  await fetchAndLoadPolicyLimits()
  logForDebugging('Policy limits: Refreshed after auth change')
}

/**
 * Clear all policy limits (session, persistent, and stop polling)
 */
export async function clearPolicyLimitsCache(): Promise<void> {
  stopBackgroundPolling()

  const hostState = policyLimitsStateByHost.peek(getBootstrapSessionHost())
  if (hostState) {
    hostState.sessionCache = null
    hostState.sessionArtifactCreateNotice = null
    hostState.loadingCompletePromise = null
    hostState.loadingCompleteResolve = null
  }
  resetLeftoverPolicyLimitsSessionState({ resetPrincipalAndEvidence: true })

  try {
    await unlink(getCachePath())
  } catch {
    // Ignore errors (including ENOENT when file doesn't exist)
  }
}

/**
 * Background polling callback
 */
async function pollPolicyLimits(): Promise<void> {
  if (!isPolicyLimitsEligible()) {
    return
  }

  const hostState = getPolicyLimitsHostState()
  const previousCache = hostState.sessionCache
    ? jsonStringify(hostState.sessionCache)
    : null

  try {
    await fetchAndLoadPolicyLimits()

    const newCache = hostState.sessionCache
      ? jsonStringify(hostState.sessionCache)
      : null
    if (newCache !== previousCache) {
      logForDebugging('Policy limits: Changed during background poll')
    }
  } catch {
    // Don't fail closed for background polling
  }
}

/**
 * Start background polling for policy limits
 */
export function startBackgroundPolling(): void {
  const hostState = getPolicyLimitsHostState()
  if (hostState.pollingIntervalId !== null) {
    return
  }

  if (!isPolicyLimitsEligible()) {
    return
  }

  const sessionRef = new WeakRef(getBootstrapSession().root)
  const intervalId = setInterval(() => {
    const rootSession = sessionRef.deref()
    if (!rootSession) {
      clearInterval(intervalId)
      if (hostState.pollingIntervalId === intervalId) {
        hostState.pollingIntervalId = null
      }
      return
    }
    runWithSession(rootSession, () => {
      void pollPolicyLimits()
    })
  }, POLLING_INTERVAL_MS)
  intervalId.unref()
  hostState.pollingIntervalId = intervalId

  if (!hostState.cleanupRegistered) {
    hostState.cleanupRegistered = true
    registerCleanup(async () => {
      const rootSession = sessionRef.deref()
      if (!rootSession) {
        if (hostState.pollingIntervalId !== null) {
          clearInterval(hostState.pollingIntervalId)
          hostState.pollingIntervalId = null
        }
        return
      }
      runWithSession(rootSession, () => {
        stopBackgroundPolling()
      })
    })
  }
}

/**
 * Stop background polling for policy limits
 */
export function stopBackgroundPolling(): void {
  const hostState = policyLimitsStateByHost.peek(getBootstrapSessionHost())
  if (hostState && hostState.pollingIntervalId !== null) {
    clearInterval(hostState.pollingIntervalId)
    hostState.pollingIntervalId = null
  }
}

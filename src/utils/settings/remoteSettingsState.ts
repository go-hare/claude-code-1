/**
 * Official 2.1.325 (#1371 & #1429):
 * - `forceRemoteSettingsRefresh` blocking & `storedCopyRefusal` runtime state
 * - `droppedHelperTier` & MDM / remote-settings base URL + `apiKeyHelper` reconciliation
 */

import { existsSync, readFileSync } from 'fs'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import {
  getRemoteSettingsPath,
  isMockRemoteSettingsEnabled,
} from '../residualFinalEnvGates.js'
import {
  getGatewayAuth,
  isGatewayAuthExpired,
  isGatewayAuthPinned,
} from '../gatewayEnv.js'
import { isPluginOnlyManagedSettings } from './dangerousManagedSettings.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import { createSignal, type Signal } from '../signal.js'
import type { SettingsJson } from './types.js'

export type StoredCopyRefusal = {
  atMs: number
  reason: string
  forcesRefresh: boolean
}

export type StoredCopyTrust =
  | 'not_asked'
  | { trusted: true; reason?: string }
  | { trusted: false; reason: string }

export type HelperTier = {
  apiKeyHelper: string
  env: Record<string, string>
}

export type RemoteHelperTierStatus =
  | 'settings_unloaded'
  | 'restart_needed'
  | null

const BASE_URL_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_API_BASE_URL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_FOUNDRY_BASE_URL',
] as const

export type RemoteSettingsLoadStatus =
  | { state: 'ok'; hasSettings: boolean }
  | {
      state: 'failed'
      failure: { errorKind: string; httpStatus?: number }
      restrictionsOnly?: boolean
    }
  | {
      state: 'stale_cache'
      failure: { errorKind: string; httpStatus?: number }
      transportEnvWithheld: boolean
    }
  | { state: 'ineligible' }

export type RemoteSettingsNoticeWord = 'pending' | 'missing' | 'answered'

export type RemoteSettingsNoticeSaid = {
  word: RemoteSettingsNoticeWord
  epoch: number
}

export type RemoteSettingsNoticeResult = {
  said: RemoteSettingsNoticeSaid | undefined
  message: string | null
  severity: 'notice' | 'warning'
}

/**
 * Official 2.1.339 (#62): Startup managed-settings consent defaults to
 * `"No, exit Claude Code"` (`cancelFirst` + `initialFocus: 'cancel'`) with
 * key-drop arm delay so accidental Enter presses never accept managed settings.
 */
export const MANAGED_SETTINGS_CONSENT_DEFAULTS = {
  cancelFirst: true,
  initialFocus: 'cancel' as const,
  cancelLabel: 'No, exit Claude Code',
  confirmSelectArmMs: 500,
} as const

export type RemoteSettingsConsentOutcome =
  | 'approved'
  | 'first_party_silent'
  | 'no_check_needed'
  | 'rejected'
  | 'deferred_non_interactive'
  | 'deferred_no_consent_surface'
  | 'superseded'

type RemoteSettingsRuntimeState = {
  sessionCache: SettingsJson | null
  verifiedPayload: SettingsJson | null
  storedCopyTrust: StoredCopyTrust
  storedCopyRefusal: StoredCopyRefusal | null
  refusedCopyHelperTier: HelperTier | null
  droppedHelperTier: HelperTier | null
  lastLoadStatus: RemoteSettingsLoadStatus | undefined
  loadCycleBegun: boolean
  loadCycleEnded: boolean
  loadBackstopReleased: boolean
  eligibilityMemo: boolean | undefined
  loadEpoch: number
  loadStatusChanged: Signal<[]>
  partlyAppliedManagedSources: string[]
  skippedManagedSources: string[]
}

const remoteSettingsStateSlot = new HostSlot<RemoteSettingsRuntimeState>(
  () => ({
    sessionCache: null,
    verifiedPayload: null,
    storedCopyTrust: 'not_asked',
    storedCopyRefusal: null,
    refusedCopyHelperTier: null,
    droppedHelperTier: null,
    lastLoadStatus: undefined,
    loadCycleBegun: false,
    loadCycleEnded: false,
    loadBackstopReleased: false,
    eligibilityMemo: undefined,
    loadEpoch: 0,
    loadStatusChanged: createSignal<[]>(),
    partlyAppliedManagedSources: [],
    skippedManagedSources: [],
  }),
)

function getRemoteSettingsHostState(): RemoteSettingsRuntimeState {
  return remoteSettingsStateSlot.of(getBootstrapSessionHost())
}

function stringOnlyEnv(
  env: Record<string, unknown> | undefined,
): Record<string, string> {
  if (!env || typeof env !== 'object') return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === 'string') {
      out[k] = v
    }
  }
  return out
}

/**
 * Official `gdt` (#1429): extract `{ apiKeyHelper, env }` from a settings object
 * when `apiKeyHelper` is a non-empty string.
 */
export function extractHelperTier(
  settings: SettingsJson | null | undefined,
): HelperTier | null {
  if (!settings) return null
  const helper = settings.apiKeyHelper
  if (typeof helper !== 'string' || helper.trim() === '') {
    return null
  }
  return {
    apiKeyHelper: helper,
    env: stringOnlyEnv(settings.env as Record<string, unknown> | undefined),
  }
}

/**
 * Official `Xd` (#1371): record refusal of an untrusted or stale stored
 * remote-settings copy, propagating `forcesRefresh` when `forceRemoteSettingsRefresh` is true.
 */
export function recordStoredCopyRefusal(
  settings: SettingsJson | null | undefined,
  reason: string,
  isRefreshable: boolean,
  nowMs: number = Date.now(),
): StoredCopyRefusal {
  const state = getRemoteSettingsHostState()
  const forcesRefresh =
    isRefreshable && settings?.forceRemoteSettingsRefresh === true
  const refusal: StoredCopyRefusal = {
    atMs: nowMs,
    reason,
    forcesRefresh,
  }
  state.storedCopyTrust = { trusted: false, reason }
  state.storedCopyRefusal = refusal
  state.refusedCopyHelperTier = isRefreshable
    ? extractHelperTier(settings)
    : null
  logForDebugging(
    `Remote settings: the stored copy is not trusted at rest (${reason}); treating it as absent`,
  )
  return refusal
}

export function getStoredCopyRefusal(): StoredCopyRefusal | null {
  return getRemoteSettingsHostState().storedCopyRefusal
}

export function getStoredCopyTrust(): StoredCopyTrust {
  return getRemoteSettingsHostState().storedCopyTrust
}

export function isForceRemoteSettingsRefreshBlocking(
  settings: SettingsJson | null | undefined,
  refusal: StoredCopyRefusal | null = getRemoteSettingsHostState()
    .storedCopyRefusal,
): boolean {
  return (
    settings?.forceRemoteSettingsRefresh === true ||
    refusal?.forcesRefresh === true
  )
}

/**
 * Evaluate a stored remote-settings copy against trust/staleness checks (#1371).
 * When `trusted` is false, records `storedCopyRefusal` and returns `{ admitted: false, refusal }`.
 */
export function evaluateStoredRemoteSettingsCopy(
  storedSettings: SettingsJson | null | undefined,
  opts: {
    trusted: boolean
    reason?: string
    isRefreshable?: boolean
    nowMs?: number
  },
):
  | { admitted: true; settings: SettingsJson | null }
  | { admitted: false; refusal: StoredCopyRefusal; blocked: boolean } {
  const state = getRemoteSettingsHostState()
  if (opts.trusted && storedSettings) {
    state.storedCopyTrust = { trusted: true, reason: opts.reason }
    state.storedCopyRefusal = null
    state.refusedCopyHelperTier = null
    state.sessionCache = storedSettings
    state.verifiedPayload = storedSettings
    return { admitted: true, settings: storedSettings }
  }
  const refusal = recordStoredCopyRefusal(
    storedSettings,
    opts.reason ?? 'untrusted',
    opts.isRefreshable ?? true,
    opts.nowMs,
  )
  return {
    admitted: false,
    refusal,
    blocked: isForceRemoteSettingsRefreshBlocking(storedSettings, refusal),
  }
}

/**
 * Official `keepHelperLeaving` (#1429): preserve verified `apiKeyHelper` + env
 * in `droppedHelperTier` when resetting the remote settings session cache.
 */
export function resetRemoteSettingsSessionCache(): void {
  const state = getRemoteSettingsHostState()
  if (
    state.sessionCache !== null &&
    state.sessionCache === state.verifiedPayload
  ) {
    const tier = extractHelperTier(state.sessionCache)
    if (tier !== null) {
      state.droppedHelperTier = {
        ...tier,
        env: {
          ...(state.droppedHelperTier?.env ?? {}),
          ...tier.env,
        },
      }
    }
  }
  state.sessionCache = null
  state.verifiedPayload = null
  state.storedCopyTrust = 'not_asked'
  state.storedCopyRefusal = null
  state.refusedCopyHelperTier = null
}

export function setVerifiedRemoteSettingsForTesting(
  settings: SettingsJson | null,
): void {
  const state = getRemoteSettingsHostState()
  state.sessionCache = settings
  state.verifiedPayload = settings
  state.storedCopyTrust = settings ? { trusted: true } : 'not_asked'
  state.storedCopyRefusal = null
  state.refusedCopyHelperTier = null
}

/**
 * Official `nb` (#1429): retain only base URL env vars from `droppedHelperTier`
 * that match the active `process.env[k]` and are not overridden by `currentSessionCache`.
 */
export function retainDroppedHelperBaseUrlEnv(
  dropped: HelperTier,
  currentSessionCache: SettingsJson | null,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const droppedEnv = dropped.env ?? {}
  const currentEnv =
    currentSessionCache?.env && typeof currentSessionCache.env === 'object'
      ? currentSessionCache.env
      : {}
  const retained: Record<string, string> = {}
  for (const key of BASE_URL_ENV_KEYS) {
    const val = droppedEnv[key]?.trim()
    if (val && val === env[key]?.trim() && currentEnv[key] === undefined) {
      retained[key] = val
    }
  }
  return retained
}

/**
 * Official `Rsi` (#1429): resolve the effective remote `HelperTier` across
 * verified session cache, refused-copy tier, and `droppedHelperTier`.
 */
export function resolveRemoteHelperTier(
  env: NodeJS.ProcessEnv = process.env,
): HelperTier | null {
  const state = getRemoteSettingsHostState()
  const active = extractHelperTier(state.sessionCache)
  if (active !== null) {
    return active
  }
  if (state.sessionCache === null && state.refusedCopyHelperTier !== null) {
    return state.refusedCopyHelperTier
  }
  if (state.droppedHelperTier === null) {
    return null
  }
  const retainedEnv = retainDroppedHelperBaseUrlEnv(
    state.droppedHelperTier,
    state.sessionCache,
    env,
  )
  if (Object.keys(retainedEnv).length === 0) {
    return null
  }
  return {
    ...state.droppedHelperTier,
    env: retainedEnv,
  }
}

/**
 * Official `Psi` (#1429): report whether helper tier requires reload or restart.
 */
export function getRemoteHelperTierStatus(): RemoteHelperTierStatus {
  const state = getRemoteSettingsHostState()
  const active = extractHelperTier(state.sessionCache)
  if (active !== null) {
    return state.sessionCache === state.verifiedPayload
      ? null
      : 'settings_unloaded'
  }
  if (state.sessionCache === null && state.refusedCopyHelperTier !== null) {
    return 'settings_unloaded'
  }
  return state.droppedHelperTier === null ? null : 'restart_needed'
}

export function getDroppedHelperTier(): HelperTier | null {
  return getRemoteSettingsHostState().droppedHelperTier
}

/**
 * Reconcile MDM and `remote-settings.json` when both specify base URLs or
 * `apiKeyHelper` (#1429). Remote wins over MDM for conflicting keys; if remote
 * is absent/untrusted, MDM values are retained and any `droppedHelperTier` base
 * URL matching `process.env` is preserved.
 */
export function reconcileMdmAndRemoteSettings(
  mdmSettings: SettingsJson | null | undefined,
  remoteSettings: SettingsJson | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): {
  apiKeyHelper: string | undefined
  baseUrlEnv: Record<string, string>
  source: 'remote' | 'mdm' | 'dropped' | 'none'
} {
  const remoteHelper = extractHelperTier(remoteSettings)
  const mdmHelper = extractHelperTier(mdmSettings)
  const dropped = resolveRemoteHelperTier(env)

  const baseUrlEnv: Record<string, string> = {}
  const mdmEnv = stringOnlyEnv(
    mdmSettings?.env as Record<string, unknown> | undefined,
  )
  const remoteEnv = stringOnlyEnv(
    remoteSettings?.env as Record<string, unknown> | undefined,
  )

  for (const key of BASE_URL_ENV_KEYS) {
    if (remoteEnv[key] !== undefined) {
      baseUrlEnv[key] = remoteEnv[key]
    } else if (mdmEnv[key] !== undefined) {
      baseUrlEnv[key] = mdmEnv[key]
    } else if (dropped?.env[key] !== undefined) {
      baseUrlEnv[key] = dropped.env[key]
    }
  }

  if (remoteHelper !== null) {
    return {
      apiKeyHelper: remoteHelper.apiKeyHelper,
      baseUrlEnv,
      source: 'remote',
    }
  }
  if (mdmHelper !== null) {
    return {
      apiKeyHelper: mdmHelper.apiKeyHelper,
      baseUrlEnv,
      source: 'mdm',
    }
  }
  if (dropped !== null) {
    return {
      apiKeyHelper: dropped.apiKeyHelper,
      baseUrlEnv,
      source: 'dropped',
    }
  }
  return {
    apiKeyHelper: undefined,
    baseUrlEnv,
    source: 'none',
  }
}

/**
 * Official #1531: Remote managed settings load cycle & status notifications.
 */
export const REMOTE_SETTINGS_STILL_LOADING_MSG =
  'Remote managed settings are still loading'
export const REMOTE_SETTINGS_DID_NOT_LOAD_MSG =
  'Remote managed settings did not load'
export const REMOTE_SETTINGS_HAVE_LOADED_MSG =
  'Remote managed settings have now loaded'

/**
 * Subscribe to remote managed settings load status / lifecycle transitions
 * (Official `Wye` / `ysi`, #1531).
 */
export function onRemoteSettingsLoadStatusChanged(
  listener: () => void,
): () => void {
  return getRemoteSettingsHostState().loadStatusChanged.subscribe(listener)
}

export function getActiveRemoteSettings(): SettingsJson | null {
  return getRemoteSettingsHostState().sessionCache
}

/**
 * Official 2.1.337 `chunk-0tke9r7c.js@415175` & `chunk-2qfqm5kw.js@33770`:
 * returns the local override path from `CLAUDE_CODE_REMOTE_SETTINGS_PATH`, if set.
 */
export function resolveRemoteSettingsOverrideFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  return getRemoteSettingsPath(env)
}

/**
 * Official 2.1.337 `chunk-0tke9r7c.js@415175`: skip storageV5 priming when
 * `CLAUDE_CODE_REMOTE_SETTINGS_PATH` override is configured.
 */
export function shouldSkipRemoteSettingsStoragePrime(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return getRemoteSettingsPath(env) !== undefined
}

/**
 * Official 2.1.337 `chunk-0tke9r7c.js` / `chunk-2qfqm5kw.js`:
 * whether `CLAUDE_CODE_MOCK_REMOTE_SETTINGS` mock mode is enabled.
 */
export function isMockRemoteSettingsActive(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isMockRemoteSettingsEnabled(env)
}

/**
 * Official 2.1.337 `chunk-2qfqm5kw.js@33770`:
 * when `CLAUDE_CODE_REMOTE_SETTINGS_PATH` is configured, load remote managed
 * settings from the local override file instead of issuing an API fetch.
 */
export function loadRemoteSettingsFromOverrideFile(
  env: NodeJS.ProcessEnv = process.env,
): {
  settings: SettingsJson | null
  fetchSucceeded: boolean
  resolution: 'local' | 'mock' | 'none'
} {
  const overridePath = getRemoteSettingsPath(env)
  if (!overridePath) {
    if (isMockRemoteSettingsEnabled(env)) {
      logForDebugging(
        'Remote settings: CLAUDE_CODE_MOCK_REMOTE_SETTINGS is enabled; skipping live API fetch',
      )
      return {
        settings: getRemoteSettingsHostState().sessionCache,
        fetchSucceeded: true,
        resolution: 'mock',
      }
    }
    return { settings: null, fetchSucceeded: false, resolution: 'none' }
  }
  logForDebugging(
    `Remote settings: Using override file ${overridePath} (CLAUDE_CODE_REMOTE_SETTINGS_PATH), skipping API fetch`,
  )
  try {
    if (!existsSync(overridePath)) {
      setRemoteSettingsLoadStatus({ state: 'ok', hasSettings: false })
      return { settings: null, fetchSucceeded: true, resolution: 'local' }
    }
    const parsed = JSON.parse(
      readFileSync(overridePath, 'utf8'),
    ) as SettingsJson
    const settings =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed
        : null
    setVerifiedRemoteSettingsForTesting(settings)
    setRemoteSettingsLoadStatus({
      state: 'ok',
      hasSettings: settings !== null && Object.keys(settings).length > 0,
    })
    return { settings, fetchSucceeded: true, resolution: 'local' }
  } catch (err) {
    logForDebugging(
      `Remote settings: Failed to read override file ${overridePath}: ${String(err)}`,
      { level: 'warn' },
    )
    setRemoteSettingsLoadStatus({
      state: 'failed',
      failure: { errorKind: 'override_read_failed' },
    })
    return { settings: null, fetchSucceeded: false, resolution: 'local' }
  }
}

export function setRemoteSettingsLoadStatus(
  status: RemoteSettingsLoadStatus | undefined,
): void {
  const state = getRemoteSettingsHostState()
  state.lastLoadStatus = status
  state.loadStatusChanged.emit()
}

export function getRemoteSettingsLoadStatus():
  | RemoteSettingsLoadStatus
  | undefined {
  return getRemoteSettingsHostState().lastLoadStatus
}

export function markRemoteSettingsLoadCycleBegun(): void {
  const state = getRemoteSettingsHostState()
  state.loadCycleBegun = true
  state.loadStatusChanged.emit()
}

export function markRemoteSettingsLoadCycleEnded(): void {
  const state = getRemoteSettingsHostState()
  state.loadCycleEnded = true
  state.loadStatusChanged.emit()
}

export function releaseRemoteSettingsLoadBackstop(): void {
  const state = getRemoteSettingsHostState()
  state.loadBackstopReleased = true
  state.loadStatusChanged.emit()
}

export function setRemoteSettingsEligibilityMemo(
  eligible: boolean | undefined,
): void {
  const state = getRemoteSettingsHostState()
  state.eligibilityMemo = eligible
  state.loadStatusChanged.emit()
}

export function bumpRemoteSettingsLoadEpoch(): number {
  const state = getRemoteSettingsHostState()
  state.loadEpoch += 1
  state.loadStatusChanged.emit()
  return state.loadEpoch
}

export function isRemoteSettingsNoticeRelevant(): boolean {
  const state = getRemoteSettingsHostState()
  const status = state.lastLoadStatus
  switch (status?.state) {
    case 'failed':
      return true
    case 'stale_cache':
      return status.transportEnvWithheld
    case undefined:
      return (
        state.eligibilityMemo === true &&
        (state.loadCycleEnded || state.loadBackstopReleased)
      )
    default:
      return false
  }
}

export function formatRemoteSettingsFailureReason(
  errorKind: string,
  httpStatus?: number,
): string {
  switch (errorKind) {
    case 'no_auth_available':
      return 'no credentials available'
    case 'profile_credential_error':
      return 'the profile credential could not authenticate the fetch (details in the debug log)'
    case 'api_key_not_sent':
    case 'http_401':
      return 'authentication rejected (401)'
    case 'network_edge_blocked':
    case 'nonorigin_cf':
      return 'blocked before reaching Anthropic (403) — signing in again will not help; check your VPN, proxy, or firewall'
    case 'http_403':
      return 'access denied (403)'
    case 'http_4xx':
      if (httpStatus === 204 || httpStatus === 404) {
        return `answered by a network intermediary, not Anthropic (${httpStatus}); check this network's proxy`
      }
      return `client error${httpStatus ? ` (${httpStatus})` : ''}`
    case 'http_5xx':
      return `server error${httpStatus ? ` (${httpStatus})` : ''}`
    case 'timeout':
      return 'request timed out'
    default:
      return errorKind
  }
}

export function buildRemoteSettingsLoadNotice(
  prevSaid: RemoteSettingsNoticeSaid | undefined,
): RemoteSettingsNoticeResult | null {
  const state = getRemoteSettingsHostState()
  const status = state.lastLoadStatus
  const epoch = state.loadEpoch
  const relevant = isRemoteSettingsNoticeRelevant()

  if (!relevant) {
    if (prevSaid === undefined) return null
    if (status?.state === 'ineligible') {
      return { said: undefined, message: null, severity: 'notice' }
    }
    if (
      prevSaid.word === 'answered' ||
      (status?.state !== 'ok' && status?.state !== 'stale_cache')
    ) {
      return null
    }
  }

  const word: RemoteSettingsNoticeWord = !relevant
    ? 'answered'
    : status === undefined && state.loadCycleBegun && !state.loadCycleEnded
      ? 'pending'
      : 'missing'

  if (prevSaid?.epoch === epoch && prevSaid.word === word) {
    return null
  }

  let message: string
  if (status === undefined) {
    message =
      word === 'pending'
        ? REMOTE_SETTINGS_STILL_LOADING_MSG
        : REMOTE_SETTINGS_DID_NOT_LOAD_MSG
  } else {
    switch (status.state) {
      case 'failed':
        message = `Remote managed settings failed to load (${formatRemoteSettingsFailureReason(status.failure.errorKind, status.failure.httpStatus)}) · ${status.restrictionsOnly ? "the cached policy's restrictions still apply" : 'no remote policy applied'}`
        break
      case 'stale_cache':
        message = `Remote managed settings failed to load (${formatRemoteSettingsFailureReason(status.failure.errorKind, status.failure.httpStatus)}) · using cached policy${status.transportEnvWithheld ? ' (proxy/CA/provider env withheld)' : ''}`
        break
      case 'ok':
        message = `${REMOTE_SETTINGS_HAVE_LOADED_MSG} · ${status.hasSettings ? 'remote policy applied' : 'no remote policy to apply'}`
        break
      case 'ineligible':
        return null
    }
  }

  return {
    said: { word, epoch },
    message,
    severity: word === 'answered' ? 'notice' : 'warning',
  }
}

/**
 * Official #1512: Team/Enterprise first-party API pull consent-free apply check.
 * When `isFirstPartyTrusted` is true, there is no open interactive consent
 * review, and no untrusted stored-copy refusal is active, remote settings can
 * be applied silently without an interactive approval prompt (`first_party_silent`).
 */
export function shouldApplyRemoteSettingsConsentFree(opts: {
  isFirstPartyTrusted: boolean
  hasOpenReview?: boolean
  hasDangerousSettingsChanged?: boolean
}): boolean {
  if (opts.hasOpenReview) return false
  if (getRemoteSettingsHostState().storedCopyRefusal !== null) return false
  if (!opts.hasDangerousSettingsChanged) return true
  return opts.isFirstPartyTrusted
}

/**
 * Official 2.1.337 (#203): skip Enterprise Admin Console remote settings
 * fetch/consent when running sandboxed non-interactive print mode
 * (`SANDBOX_RUNTIME` or `CLAUDE_CODE_SANDBOXED` + non-interactive).
 */
export function isSandboxedNonInteractiveRemoteSettingsSkip(opts?: {
  isInteractive?: boolean
  env?: NodeJS.ProcessEnv
}): boolean {
  const isInteractive =
    opts?.isInteractive ??
    getBootstrapSessionHost().launchOptions.isInteractive()
  if (isInteractive) return false
  const env = opts?.env ?? process.env
  return (
    isEnvTruthy(env.SANDBOX_RUNTIME) || isEnvTruthy(env.CLAUDE_CODE_SANDBOXED)
  )
}

export function resolveRemoteSettingsConsentOutcome(opts: {
  isFirstPartyTrusted: boolean
  isInteractive: boolean
  hasOpenReview?: boolean
  hasDangerousSettingsChanged?: boolean
  settings?: SettingsJson | null
  promptResult?: 'approved' | 'rejected' | 'deferred_no_consent_surface'
}): RemoteSettingsConsentOutcome {
  if (
    isSandboxedNonInteractiveRemoteSettingsSkip({
      isInteractive: opts.isInteractive,
    })
  ) {
    return 'deferred_non_interactive'
  }
  // Official 2.1.335 (#78): skip dangerous-settings consent dialog when the
  // organization's managed settings only enable/configure plugins.
  if (
    opts.settings &&
    isPluginOnlyManagedSettings(opts.settings as Record<string, unknown>)
  ) {
    return 'no_check_needed'
  }
  if (!opts.hasDangerousSettingsChanged) {
    return 'no_check_needed'
  }
  if (
    shouldApplyRemoteSettingsConsentFree({
      isFirstPartyTrusted: opts.isFirstPartyTrusted,
      hasOpenReview: opts.hasOpenReview,
      hasDangerousSettingsChanged: opts.hasDangerousSettingsChanged,
    })
  ) {
    return 'first_party_silent'
  }
  if (!opts.isInteractive) {
    return 'deferred_non_interactive'
  }
  return opts.promptResult ?? 'deferred_no_consent_surface'
}

export function applyRemoteSettingsConsentFreeIfEligible(
  settings: SettingsJson,
  opts: {
    isFirstPartyTrusted: boolean
    isInteractive: boolean
    hasOpenReview?: boolean
    hasDangerousSettingsChanged?: boolean
    promptResult?: 'approved' | 'rejected' | 'deferred_no_consent_surface'
  },
): {
  applied: boolean
  outcome: RemoteSettingsConsentOutcome
  persistedConsent: boolean
} {
  if (
    isSandboxedNonInteractiveRemoteSettingsSkip({
      isInteractive: opts.isInteractive,
    })
  ) {
    return {
      applied: false,
      outcome: 'deferred_non_interactive',
      persistedConsent: false,
    }
  }
  const outcome = resolveRemoteSettingsConsentOutcome({ ...opts, settings })
  if (
    outcome === 'approved' ||
    outcome === 'first_party_silent' ||
    outcome === 'no_check_needed'
  ) {
    const appliedPayload = applyAdminConsoleExecutableSettings(settings, {
      admitted: true,
    })
    setVerifiedRemoteSettingsForTesting(appliedPayload)
    setRemoteSettingsLoadStatus({
      state: 'ok',
      hasSettings: Object.keys(appliedPayload).length > 0,
    })
    return { applied: true, outcome, persistedConsent: true }
  }
  if (outcome === 'deferred_non_interactive') {
    getRemoteSettingsHostState().sessionCache =
      applyAdminConsoleExecutableSettings(settings, { admitted: false })
    return { applied: true, outcome, persistedConsent: false }
  }
  return { applied: false, outcome, persistedConsent: false }
}

export function resetRemoteSettingsStateForTesting(): void {
  const state = getRemoteSettingsHostState()
  state.sessionCache = null
  state.verifiedPayload = null
  state.storedCopyTrust = 'not_asked'
  state.storedCopyRefusal = null
  state.refusedCopyHelperTier = null
  state.droppedHelperTier = null
  state.lastLoadStatus = undefined
  state.loadCycleBegun = false
  state.loadCycleEnded = false
  state.loadBackstopReleased = false
  state.eligibilityMemo = undefined
  state.loadEpoch = 0
  state.partlyAppliedManagedSources = []
  state.skippedManagedSources = []
}

/**
 * Official 2.1.336 (#196 `bpl()` / `J_r()` in `chunk-whq6dad7.js@110501`):
 * Track which local managed sources partly apply beside Enterprise Admin
 * Console org settings vs which sources are truly skipped.
 */
export function getPartlyAppliedManagedSources(): string[] {
  return [...getRemoteSettingsHostState().partlyAppliedManagedSources]
}

export function getSkippedManagedSources(): string[] {
  const state = getRemoteSettingsHostState()
  const partly = new Set(state.partlyAppliedManagedSources)
  return state.skippedManagedSources.filter(src => !partly.has(src))
}

export function setManagedSourceClassification(opts: {
  partlyApplied?: readonly string[]
  skipped?: readonly string[]
}): void {
  const state = getRemoteSettingsHostState()
  state.partlyAppliedManagedSources = [...(opts.partlyApplied ?? [])]
  const partlySet = new Set(state.partlyAppliedManagedSources)
  state.skippedManagedSources = (opts.skipped ?? []).filter(
    src => !partlySet.has(src),
  )
}

/**
 * Official 2.1.336 (#126 `obr = ["hooks", "statusLine"]`):
 * Enterprise Admin Console remote managed settings may include `hooks` and
 * `statusLine`. When admitted/consented, keep them; otherwise strip `obr`.
 */
export const ADMIN_CONSOLE_EXECUTABLE_SETTINGS_KEYS = [
  'hooks',
  'statusLine',
] as const

export function applyAdminConsoleExecutableSettings(
  payload: SettingsJson,
  opts: { admitted: boolean },
): SettingsJson {
  if (opts.admitted) {
    return { ...payload }
  }
  const stripped: Record<string, unknown> = { ...payload }
  for (const key of ADMIN_CONSOLE_EXECUTABLE_SETTINGS_KEYS) {
    delete stripped[key]
  }
  return stripped as SettingsJson
}

/**
 * Official 2.1.336 (#127 `bze`, `Yit`, `Vuc`, `R5n`):
 * Map Enterprise Admin Console 3P connection `base_url` to provider base-URL
 * env vars (`ANTHROPIC_{BEDROCK,BEDROCK_MANTLE,VERTEX,FOUNDRY}_BASE_URL`),
 * inject `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = "1"` when a custom
 * non-default provider URL is configured, and detect/clear conflicting local
 * credential pins.
 */
export const ADMIN_CONSOLE_PROVIDER_BASE_URL_ENV_KEYS = {
  bedrock: 'ANTHROPIC_BEDROCK_BASE_URL',
  mantle: 'ANTHROPIC_BEDROCK_MANTLE_BASE_URL',
  vertex: 'ANTHROPIC_VERTEX_BASE_URL',
  foundry: 'ANTHROPIC_FOUNDRY_BASE_URL',
} as const

export type AdminConsole3PProvider =
  keyof typeof ADMIN_CONSOLE_PROVIDER_BASE_URL_ENV_KEYS

const DEFAULT_PROVIDER_SERVICE_HOST_PATTERNS: Record<
  AdminConsole3PProvider,
  RegExp
> = {
  bedrock: /^bedrock-runtime(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com$/i,
  mantle: /^bedrock-mantle\.[a-z0-9-]+\.api\.aws$/i,
  vertex: /^[a-z0-9-]+-aiplatform\.googleapis\.com$/i,
  foundry: /^[a-z0-9-]+\.services\.ai\.azure\.com$/i,
}

const CONFLICTING_LOCAL_CREDENTIAL_ENV_KEYS: Record<
  AdminConsole3PProvider,
  readonly string[]
> = {
  bedrock: [
    'AWS_BEARER_TOKEN_BEDROCK',
    'AWS_PROFILE',
    'AWS_CONFIG_FILE',
    'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
  ],
  mantle: [
    'AWS_BEARER_TOKEN_BEDROCK',
    'AWS_PROFILE',
    'AWS_CONFIG_FILE',
    'AWS_SHARED_CREDENTIALS_FILE',
    'AWS_ACCESS_KEY_ID',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SESSION_TOKEN',
  ],
  vertex: ['GOOGLE_APPLICATION_CREDENTIALS'],
  foundry: ['ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN'],
}

export function isCustomAdminConsoleProviderBaseUrl(
  provider: AdminConsole3PProvider,
  baseUrl: string | undefined | null,
): boolean {
  const trimmed = baseUrl?.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return !DEFAULT_PROVIDER_SERVICE_HOST_PATTERNS[provider].test(
      parsed.hostname,
    )
  } catch {
    return true
  }
}

export function resolveAdminConsoleProviderBaseUrlEnv(opts: {
  provider: AdminConsole3PProvider
  baseUrl?: string | null
  userEnv?: Record<string, string | undefined>
}): {
  env: Record<string, string>
  clearedLocalCredentialKeys: string[]
  isCustomBaseUrl: boolean
} {
  const envKey = ADMIN_CONSOLE_PROVIDER_BASE_URL_ENV_KEYS[opts.provider]
  const trimmed = opts.baseUrl?.trim()
  if (!trimmed) {
    return { env: {}, clearedLocalCredentialKeys: [], isCustomBaseUrl: false }
  }
  const isCustomBaseUrl = isCustomAdminConsoleProviderBaseUrl(
    opts.provider,
    trimmed,
  )
  const env: Record<string, string> = {
    [envKey]: trimmed,
    ...(isCustomBaseUrl && { CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1' }),
  }
  const clearedLocalCredentialKeys: string[] = []
  if (isCustomBaseUrl && opts.userEnv) {
    const conflictSet = new Set(
      CONFLICTING_LOCAL_CREDENTIAL_ENV_KEYS[opts.provider],
    )
    for (const [k, v] of Object.entries(opts.userEnv)) {
      if (v && v.trim() !== '' && conflictSet.has(k.toUpperCase())) {
        clearedLocalCredentialKeys.push(k)
      }
    }
  }
  return { env, clearedLocalCredentialKeys, isCustomBaseUrl }
}

/**
 * Official 2.1.337 (#395 `Bo` / `machineBeneathPolicyOnly` in `chunk-k7ks53ad.js@117429`):
 * Layer computer's local managed settings beneath Enterprise Admin Console org
 * settings so local `permissions.allow`, `disabledMcpjsonServers`, and sandbox
 * deny rules merge, while local `permissions.defaultMode`, `agent`,
 * `allowedMcpServers`, `managedMcpServers`, `statusLine`, and `subagentStatusLine`
 * are preserved unless the Enterprise Admin Console defines its own.
 */
export function layerMachineBeneathAdminConsolePolicy(
  machinePolicy: SettingsJson | null | undefined,
  adminConsolePolicy: SettingsJson | null | undefined,
): SettingsJson {
  if (!machinePolicy) return { ...(adminConsolePolicy ?? {}) }
  if (!adminConsolePolicy) return { ...machinePolicy }

  const merged: SettingsJson = { ...adminConsolePolicy }

  // 1. Merge additive/restrictive lists (`kvc`)
  const machinePerms = machinePolicy.permissions
  const consolePerms = adminConsolePolicy.permissions
  if (machinePerms || consolePerms) {
    const mergedAllow = Array.from(
      new Set([...(machinePerms?.allow ?? []), ...(consolePerms?.allow ?? [])]),
    )
    const mergedDeny = Array.from(
      new Set([...(machinePerms?.deny ?? []), ...(consolePerms?.deny ?? [])]),
    )
    const mergedAsk = Array.from(
      new Set([...(machinePerms?.ask ?? []), ...(consolePerms?.ask ?? [])]),
    )
    merged.permissions = {
      ...machinePerms,
      ...consolePerms,
      ...(mergedAllow.length > 0 && { allow: mergedAllow }),
      ...(mergedDeny.length > 0 && { deny: mergedDeny }),
      ...(mergedAsk.length > 0 && { ask: mergedAsk }),
      // Preserve machine defaultMode unless admin console specifies its own
      defaultMode: consolePerms?.defaultMode ?? machinePerms?.defaultMode,
    }
  }

  // Merge disabledMcpjsonServers
  if (
    machinePolicy.disabledMcpjsonServers ||
    adminConsolePolicy.disabledMcpjsonServers
  ) {
    merged.disabledMcpjsonServers = Array.from(
      new Set([
        ...(machinePolicy.disabledMcpjsonServers ?? []),
        ...(adminConsolePolicy.disabledMcpjsonServers ?? []),
      ]),
    )
  }

  // Merge sandbox deny lists
  if (machinePolicy.sandbox || adminConsolePolicy.sandbox) {
    const mFs = machinePolicy.sandbox?.filesystem
    const cFs = adminConsolePolicy.sandbox?.filesystem
    const mNet = machinePolicy.sandbox?.network
    const cNet = adminConsolePolicy.sandbox?.network
    merged.sandbox = {
      ...machinePolicy.sandbox,
      ...adminConsolePolicy.sandbox,
      ...(mFs || cFs
        ? {
            filesystem: {
              ...mFs,
              ...cFs,
              ...(mFs?.denyRead || cFs?.denyRead
                ? {
                    denyRead: Array.from(
                      new Set([
                        ...(mFs?.denyRead ?? []),
                        ...(cFs?.denyRead ?? []),
                      ]),
                    ),
                  }
                : {}),
              ...(mFs?.denyWrite || cFs?.denyWrite
                ? {
                    denyWrite: Array.from(
                      new Set([
                        ...(mFs?.denyWrite ?? []),
                        ...(cFs?.denyWrite ?? []),
                      ]),
                    ),
                  }
                : {}),
            },
          }
        : {}),
      ...(mNet || cNet
        ? {
            network: {
              ...mNet,
              ...cNet,
              ...(mNet?.deniedDomains || cNet?.deniedDomains
                ? {
                    deniedDomains: Array.from(
                      new Set([
                        ...(mNet?.deniedDomains ?? []),
                        ...(cNet?.deniedDomains ?? []),
                      ]),
                    ),
                  }
                : {}),
            },
          }
        : {}),
    }
  }

  // 2. Fallback keys (`ui`): keep computer's managed value unless console defines its own
  if (
    merged.allowedMcpServers === undefined &&
    machinePolicy.allowedMcpServers !== undefined
  ) {
    merged.allowedMcpServers = machinePolicy.allowedMcpServers
  }
  if (
    merged.statusLine === undefined &&
    machinePolicy.statusLine !== undefined
  ) {
    merged.statusLine = machinePolicy.statusLine
  }
  const mergedRec = merged as Record<string, unknown>
  const machineRec = machinePolicy as Record<string, unknown>
  for (const key of ['agent', 'subagentStatusLine', 'managedMcpServers']) {
    if (mergedRec[key] === undefined && machineRec[key] !== undefined) {
      mergedRec[key] = machineRec[key]
    }
  }

  return merged
}

/**
 * Official 2.1.319 (#1761, `Qe` @19204739):
 * Before polling remote managed settings in the background, refresh/check
 * whether the pinned Claude apps gateway sign-in has expired. If expired,
 * skip the request so the terminal does not send requests that the gateway
 * refuses and logs as `invalid_token`.
 */
export async function shouldSkipRemoteManagedSettingsPollForExpiredGateway(
  refreshGatewayAuth?: () => Promise<unknown>,
): Promise<boolean> {
  const gatewayAuth = getGatewayAuth()
  if (!isGatewayAuthPinned(gatewayAuth)) {
    return false
  }
  if (isGatewayAuthExpired(gatewayAuth) && refreshGatewayAuth) {
    try {
      await refreshGatewayAuth()
    } catch {
      // Refresh failed; fall through to re-check expiry below.
    }
  }
  const latest = getGatewayAuth()
  if (isGatewayAuthPinned(latest) && isGatewayAuthExpired(latest)) {
    logForDebugging(
      'Remote settings: Background poll skipped because the gateway sign-in has expired',
    )
    return true
  }
  return false
}

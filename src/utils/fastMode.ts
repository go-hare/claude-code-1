import axios from 'axios'
import { getOauthConfig, OAUTH_BETA_HEADER } from 'src/constants/oauth.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import {
  getIsNonInteractiveSession,
  getKairosActive,
  preferThirdPartyAuthentication,
} from '../bootstrap/state.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import {
  getAnthropicApiKey,
  getClaudeAIOAuthTokens,
  handleOAuth401Error,
  hasProfileScope,
} from './auth.js'
import { isProfileAuthActive } from './anthropicProfile.js'
import { isInBundledMode } from './bundledMode.js'
import { getGlobalConfig, saveGlobalConfig } from './config.js'
import { logForDebugging } from './debug.js'
import {
  DRAWS_FROM_USAGE_CREDITS_SUFFIX,
  drawsFromUsageCredits,
  type DrawsFromUsageCreditsEnv,
} from './extraUsage.js'
import { isFastModeEnabled } from './fastModeGate.js'
import {
  getDefaultMainLoopModelSetting,
  isOpus1mMergeEnabled,
  type ModelSetting,
  parseUserSpecifiedModel,
} from './model/model.js'
import { modelHasCatalogCapability } from './model/modelCatalogCapabilities.js'
import { getAPIProvider } from './model/providers.js'
import { isEssentialTrafficOnly } from './privacyLevel.js'
import {
  shouldSkipFastModeNetworkErrors,
  shouldSkipFastModeOrgCheck,
} from './residualMoreEnvGates.js'
import {
  getBootstrapSession,
  getBootstrapSessionHost,
  getSessionOnceLatches,
  HostSlot,
  RootSessionSlot,
} from './sessionRoot.js'
import {
  getInitialSettings,
  getSettingsForSource,
  updateSettingsForSource,
} from './settings/settings.js'
import { createSignal } from './signal.js'

export { isFastModeEnabled }

export function isFastModeAvailable(): boolean {
  if (!isFastModeEnabled()) {
    return false
  }
  return getFastModeUnavailableReason() === null
}

/**
 * Official 2.1.341 (#212): True only when fast mode is actually active for
 * `activeModel` right now (enabled, available, not in cooldown, and supported
 * by the active model).
 */
export function isFastModeEffectivelyActive(
  fastMode: boolean | undefined,
  activeModel: ModelSetting,
): boolean {
  return Boolean(
    fastMode &&
      isFastModeEnabled() &&
      isFastModeAvailable() &&
      !isFastModeCooldown() &&
      isFastModeSupportedByModel(activeModel),
  )
}

type AuthType = 'oauth' | 'api-key'

function getDisabledReasonMessage(
  disabledReason: FastModeDisabledReason,
  authType: AuthType,
): string {
  switch (disabledReason) {
    case 'free':
      return authType === 'oauth'
        ? 'Fast mode requires a paid subscription'
        : 'Fast mode unavailable during evaluation. Please purchase credits.'
    case 'preference':
      return 'Fast mode has been disabled by your organization'
    case 'extra_usage_disabled':
      // Only OAuth users can have extra_usage_disabled; console users don't have this concept
      return 'Fast mode requires extra usage billing · /extra-usage to enable'
    case 'network_error':
      return 'Fast mode unavailable due to network connectivity issues'
    case 'unknown':
      return 'Fast mode is currently unavailable'
  }
}

export function getFastModeUnavailableReason(): string | null {
  if (!isFastModeEnabled()) {
    return 'Fast mode is not available'
  }

  const statigReason = getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_penguins_off',
    null,
  )
  // Statsig reason has priority over other reasons.
  if (statigReason !== null) {
    logForDebugging(`Fast mode unavailable: ${statigReason}`)
    return statigReason
  }

  // Previously, fast mode required the native binary (bun build). This is no
  // longer necessary, but we keep this option behind a flag just in case.
  if (
    !isInBundledMode() &&
    getFeatureValue_CACHED_MAY_BE_STALE('tengu_marble_sandcastle', false)
  ) {
    return 'Fast mode requires the native binary · Install from: https://claude.com/product/claude-code'
  }

  // Not available in the SDK unless explicitly opted in via --settings.
  // Assistant daemon mode is exempt — it's first-party orchestration, and
  // kairosActive is set before this check runs (main.tsx:~1626 vs ~3249).
  if (
    getIsNonInteractiveSession() &&
    preferThirdPartyAuthentication() &&
    !getKairosActive()
  ) {
    const flagFastMode = getSettingsForSource('flagSettings')?.fastMode
    if (!flagFastMode) {
      const reason = 'Fast mode is not available in the Agent SDK'
      logForDebugging(`Fast mode unavailable: ${reason}`)
      return reason
    }
  }

  // Only available for 1P and Vertex (#1963: Vertex fast mode in global/us/eu)
  const provider = getAPIProvider()
  if (provider !== 'firstParty' && provider !== 'vertex') {
    const reason = 'Fast mode is not available on this provider'
    logForDebugging(`Fast mode unavailable: ${reason}`)
    return reason
  }

  if (provider === 'vertex') {
    const vertexRegionIssue = getVertexFastModeRegionUnavailableReason()
    if (vertexRegionIssue !== null) {
      logForDebugging(`Fast mode unavailable: ${vertexRegionIssue}`)
      return vertexRegionIssue
    }
    return null
  }

  const orgStatus = getFastModeHostState().orgStatus
  if (orgStatus.status === 'disabled') {
    // Official CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK — bypass org disable.
    if (shouldSkipFastModeOrgCheck()) {
      return null
    }
    if (
      orgStatus.reason === 'network_error' ||
      orgStatus.reason === 'unknown'
    ) {
      // The org check can fail behind corporate proxies that block the
      // endpoint. We add CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS=1 to
      // bypass this check in the CC binary. This is OK since we have
      // another check in the API to error out when disabled by org.
      if (shouldSkipFastModeNetworkErrors()) {
        return null
      }
    }
    const authType: AuthType =
      getClaudeAIOAuthTokens() !== null ? 'oauth' : 'api-key'
    const reason = getDisabledReasonMessage(orgStatus.reason, authType)
    logForDebugging(`Fast mode unavailable: ${reason}`)
    return reason
  }

  return null
}

/**
 * Official 2.1.322 `jG` (#1963): Vertex regions where fast mode is supported.
 */
export const VERTEX_FAST_MODE_REGIONS = new Set(['global', 'us', 'eu'])

/**
 * Official 2.1.322 `Lfe` / `$Ua` (#1963): resolve the configured Vertex region
 * and its controlling env var for a model.
 */
export function resolveVertexRegionForModel(
  model: string,
  env: NodeJS.ProcessEnv = process.env,
): { region: string | undefined; envVar: string } {
  const lower = model.toLowerCase()
  const perModelEnvVars: Array<[string, string]> = [
    ['claude-fable-5-2', 'VERTEX_REGION_CLAUDE_FABLE_5_2'],
    ['claude-fable-5-1', 'VERTEX_REGION_CLAUDE_FABLE_5_1'],
    ['claude-fable-5', 'VERTEX_REGION_CLAUDE_FABLE_5'],
    ['claude-sonnet-5-6', 'VERTEX_REGION_CLAUDE_5_6_SONNET'],
    ['claude-opus-5-6', 'VERTEX_REGION_CLAUDE_5_6_OPUS'],
    ['claude-opus-5-5', 'VERTEX_REGION_CLAUDE_5_5_OPUS'],
    ['claude-opus-5', 'VERTEX_REGION_CLAUDE_5_OPUS'],
    ['claude-opus-4-8', 'VERTEX_REGION_CLAUDE_4_8_OPUS'],
    ['claude-opus-4-7', 'VERTEX_REGION_CLAUDE_4_7_OPUS'],
    ['claude-opus-4-6', 'VERTEX_REGION_CLAUDE_4_6_OPUS'],
  ]
  for (const [prefix, envVar] of perModelEnvVars) {
    if (lower.includes(prefix)) {
      const val = env[envVar]?.trim()
      if (val) return { region: val, envVar }
      return { region: env.CLOUD_ML_REGION?.trim() || undefined, envVar }
    }
  }
  return {
    region: env.CLOUD_ML_REGION?.trim() || undefined,
    envVar: 'CLOUD_ML_REGION',
  }
}

/**
 * Official 2.1.322 `zG` (#1963): check whether Vertex region blocks fast mode.
 */
export function getVertexFastModeRegionUnavailableReason(
  modelSetting?: ModelSetting,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (getAPIProvider() !== 'vertex') return null
  const candidate =
    modelSetting !== undefined
      ? (modelSetting ?? getDefaultMainLoopModelSetting())
      : getFastModeModel()
  const parsed = parseUserSpecifiedModel(candidate)
  const { region, envVar } = resolveVertexRegionForModel(parsed, env)
  if (region && VERTEX_FAST_MODE_REGIONS.has(region.toLowerCase())) {
    return null
  }
  return `Fast mode needs Vertex region global, us or eu · set ${envVar} to one of them and restart`
}

// @[MODEL LAUNCH]: Update supported Fast Mode models.
// densable 2.1.219 m5() — display name for /fast + model-switch copy.
export const FAST_MODE_MODEL_DISPLAY = 'Opus 5'

export function getFastModeModel(): string {
  if (getAPIProvider() === 'vertex') {
    return 'claude-fable-5-2'
  }
  return 'opus' + (isOpus1mMergeEnabled() ? '[1m]' : '')
}

export function getInitialFastModeSetting(model: ModelSetting): boolean {
  if (!isFastModeEnabled()) {
    return false
  }
  if (!isFastModeAvailable()) {
    return false
  }
  if (!isFastModeSupportedByModel(model)) {
    return false
  }
  return settingsWantFastModeOn()
}

/**
 * densable `AUi` — settings/policy want fast mode on (ignores model support).
 */
function settingsWantFastModeOn(): boolean {
  const settings = getInitialSettings()
  if (settings.fastMode !== true) {
    return false
  }
  // Official 2.1.322 (#1963): on Vertex, saved fastMode in user settings is
  // ignored — users opt in per session via /fast (or flagSettings).
  if (getAPIProvider() === 'vertex') {
    return getSettingsForSource('flagSettings')?.fastMode === true
  }
  // Per-session opt-in: each session starts off unless flagSettings forces on.
  if (settings.fastModePerSessionOptIn) {
    if (
      getSettingsForSource('policySettings')?.fastModePerSessionOptIn === true
    ) {
      return false
    }
    return getSettingsForSource('flagSettings')?.fastMode === true
  }
  return true
}

/**
 * densable `d9r` — auto-enable fast on model switch when settings want it and
 * the model supports + org allows fast mode.
 */
export function shouldAutoEnableFastModeForModel(
  modelSetting: ModelSetting,
): boolean {
  if (!isFastModeEnabled()) return false
  if (!isFastModeAvailable()) return false
  if (!isFastModeSupportedByModel(modelSetting)) return false
  return settingsWantFastModeOn()
}

/**
 * densable 2.1.219 pv(e) model matrix for fast mode.
 * densable:
 *   if (ON(lo(r),"fast_mode")) return true
 *   string fallthrough: opus-4-7 | opus-4-8 | opus-5
 * ON via full catalog table in modelCatalogCapabilities (true|undefined).
 * Changelog "Removed Opus 4.7" conflicts binary — extract densable first.
 * opus-4-6 is NOT in fallthrough; fable has no fast_mode in catalog.
 */
/**
 * Official 2.1.354 (#60): Per-session fast-mode toggle-off latch so switching
 * fast mode off clears it immediately for the rest of the turn and for any
 * subagents spawned from this session.
 */
const sessionFastModeDisabledSlot = new RootSessionSlot<{ disabled: boolean }>(
  () => ({ disabled: false }),
)

export function setSessionFastModeDisabled(disabled: boolean): void {
  sessionFastModeDisabledSlot.of(getBootstrapSession()).disabled = disabled
}

export function isSessionFastModeDisabled(): boolean {
  return (
    sessionFastModeDisabledSlot.peek(getBootstrapSession())?.disabled === true
  )
}

export function isFastModeSupportedByModel(
  modelSetting: ModelSetting,
): boolean {
  if (!isFastModeEnabled()) {
    return false
  }
  const provider = getAPIProvider()
  if (
    provider !== 'firstParty' &&
    provider !== 'vertex' &&
    provider !== 'anthropicGoogleCloud'
  ) {
    return false
  }
  const model = modelSetting ?? getDefaultMainLoopModelSetting()
  const parsedModel = parseUserSpecifiedModel(model)
  if (isModelFastModeRejectedForSession(parsedModel)) {
    return false
  }
  // Official 2.1.322 (#1963) + 2.1.354: Vertex and Claude Models on Google
  // Cloud require the `vertex_fast_mode` capability (e.g. claude-fable-5-2,
  // claude-opus-5-6) and do not fall back to first-party Opus strings.
  if (provider === 'vertex' || provider === 'anthropicGoogleCloud') {
    return modelHasCatalogCapability(parsedModel, 'vertex_fast_mode') === true
  }
  // densable ON(lo(r), "fast_mode") short-circuit — only adds positives
  if (modelHasCatalogCapability(parsedModel, 'fast_mode') === true) {
    return true
  }
  const n = parsedModel.toLowerCase()
  // Official 2.1.354: Opus 5.6 runs fast ONLY on vertex and anthropicGoogleCloud,
  // never on firstParty — prevent `'claude-opus-5-6'` from matching `'opus-5'`.
  if (n.includes('opus-5-6')) {
    return false
  }
  return (
    n.includes('opus-4-7') || n.includes('opus-4-8') || n.includes('opus-5')
  )
}

/**
 * densable `qs` — remote session or live REPL Remote Control bridge.
 * Remote model switches do not auto-enable fast from settings (`uU` branch).
 */
export function isRemoteModelSwitchSession(): boolean {
  try {
    const { getIsRemoteMode, isReplBridgeActive } =
      require('../bootstrap/state.js') as typeof import('../bootstrap/state.js')
    return getIsRemoteMode() || isReplBridgeActive()
  } catch {
    return false
  }
}

/**
 * densable `uU(model, prevFast)` — next fastMode after a model switch.
 * - Remote: keep prev only if new model still supports; null model keeps prev.
 * - Local: unsupported → off; supported → prev || settings auto-enable.
 */
export function resolveFastModeAfterModelSwitch(
  model: ModelSetting,
  prevFastMode: boolean | undefined,
  opts?: { remoteSession?: boolean },
): boolean {
  if (!isFastModeEnabled()) {
    return false
  }
  const prev = !!prevFastMode
  const remote = opts?.remoteSession ?? isRemoteModelSwitchSession()
  if (remote) {
    if (model === null) return prev
    return prev && isFastModeSupportedByModel(model)
  }
  if (!isFastModeSupportedByModel(model)) {
    return false
  }
  return prev || shouldAutoEnableFastModeForModel(model)
}

/**
 * densable `dU(prev, next)` — analytics when model switch flips fast mode.
 */
export function logFastModeModelSwitchToggle(
  prevFastMode: boolean,
  nextFastMode: boolean,
): void {
  if (!!prevFastMode === !!nextFastMode) return
  logEvent('tengu_fast_mode_toggled', {
    enabled: nextFastMode,
    source: (nextFastMode
      ? 'model_switch_restore'
      : 'model_switch_downgrade') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    remote: isRemoteModelSwitchSession(),
  })
}

export type FormatModelSwitchFastModeOptions = {
  /** densable `announceKeptOn` — also emit ON when fast stayed on. */
  announceKeptOn?: boolean
  /**
   * densable `KSl(r, t, l3())` override. When omitted, computed from `model`.
   * Gold copy is ` · Draws from usage credits` (not the older local
   * `Billed as extra usage` string).
   */
  billedAsExtraUsage?: boolean
  /** densable `r` — model passed to KSl / ASm. */
  model?: ModelSetting
  /** Optional KSl test/override bag. */
  ksl?: DrawsFromUsageCreditsEnv
}

function resolveDrawsFromUsageCredits(
  nextFastMode: boolean,
  opts?: FormatModelSwitchFastModeOptions,
): boolean {
  if (opts?.billedAsExtraUsage !== undefined) return opts.billedAsExtraUsage
  const model = opts?.model ?? null
  return drawsFromUsageCredits(
    model,
    nextFastMode,
    isOpus1mMergeEnabled(),
    opts?.ksl,
  )
}

/**
 * densable `qjt(e,t,r,n)` / `Rft` — announcement suffixes for model-switch
 * feedback. Order: ON → ` · Draws from usage credits` → OFF.
 */
export function formatModelSwitchFastModeSuffix(
  prevFastMode: boolean,
  nextFastMode: boolean,
  opts?: FormatModelSwitchFastModeOptions,
): string {
  const billed = resolveDrawsFromUsageCredits(nextFastMode, opts)
  if (!isFastModeEnabled()) {
    return billed ? DRAWS_FROM_USAGE_CREDITS_SUFFIX : ''
  }
  const announceOn =
    !!nextFastMode && (!prevFastMode || opts?.announceKeptOn === true)
  const announceOff = !!prevFastMode && !nextFastMode
  let out = ''
  if (announceOn) out += ' · Fast mode ON'
  if (billed) out += DRAWS_FROM_USAGE_CREDITS_SUFFIX
  if (announceOff) out += ' · Fast mode OFF'
  return out
}

/**
 * densable `ASm(e,t,r)` — REPL bridge toast body.
 * `!!e===t` → null; ON branch appends KSl(r, true, l3()) suffix; OFF is plain.
 */
export function formatBridgeFastModeToast(
  prevFastMode: boolean,
  nextFastMode: boolean,
  model?: ModelSetting,
  ksl?: DrawsFromUsageCreditsEnv,
): string | null {
  if (!!prevFastMode === nextFastMode) return null
  if (!nextFastMode) return 'Fast mode OFF'
  const billed = drawsFromUsageCredits(
    model ?? null,
    true,
    isOpus1mMergeEnabled(),
    ksl,
  )
  return billed
    ? `Fast mode ON${DRAWS_FROM_USAGE_CREDITS_SUFFIX}`
    : 'Fast mode ON'
}

export function applyFastModeOnModelSwitch(
  model: ModelSetting,
  prevFastMode: boolean | undefined,
  opts?: {
    remoteSession?: boolean
    announceKeptOn?: boolean
    billedAsExtraUsage?: boolean
    ksl?: DrawsFromUsageCreditsEnv
  },
): { nextFastMode: boolean; suffix: string; changed: boolean } {
  const prev = !!prevFastMode
  const next = resolveFastModeAfterModelSwitch(model, prevFastMode, {
    remoteSession: opts?.remoteSession,
  })
  logFastModeModelSwitchToggle(prev, next)
  const suffix = formatModelSwitchFastModeSuffix(prev, next, {
    announceKeptOn: opts?.announceKeptOn,
    billedAsExtraUsage: opts?.billedAsExtraUsage,
    model,
    ksl: opts?.ksl,
  })
  return { nextFastMode: next, suffix, changed: prev !== next }
}

// --- Fast mode runtime state ---
// Separate from user preference (settings.fastMode). This tracks the actual
// operational state: whether we're actively sending fast speed or in cooldown
// after a rate limit.

export type FastModeRuntimeState =
  | { status: 'active' }
  | { status: 'cooldown'; resetAt: number; reason: CooldownReason }

// --- Cooldown event listeners ---
export type CooldownReason =
  | 'rate_limit'
  | 'overloaded'
  | 'server_error'
  | 'timeout'
  | 'refused'

/**
 * Official 2.1.321/322 `YVr` / `d7n` / `l4t` (#1880, #1963):
 * Models for which fast mode was refused (e.g. 400 on Vertex or API) fall back
 * to standard speed on the same model for the rest of the session.
 */
class FastModeSessionState {
  fastRejectedSessionModels = new Set<string>()
  overageRejection = createSignal<[message: string]>()
}

const fallbackFastModeSession = { root: {} as object }
const fastModeSessionStateBySession = new RootSessionSlot<FastModeSessionState>(
  () => new FastModeSessionState(),
)

function getFastModeSessionState(): FastModeSessionState {
  try {
    const session = getBootstrapSession()
    if (session?.root) return fastModeSessionStateBySession.of(session)
  } catch {
    // Fall back when sessionHost is mocked
  }
  return fastModeSessionStateBySession.of(fallbackFastModeSession)
}

export function markModelFastModeRejectedForSession(model: string): void {
  const fastRejectedSessionModels =
    getFastModeSessionState().fastRejectedSessionModels
  const key = model.replace(/\[1m\]$/i, '').toLowerCase()
  if (fastRejectedSessionModels.has(key)) return
  fastRejectedSessionModels.add(key)
  logForDebugging(
    `Fast mode rejected for ${model}; using standard speed for it this session`,
  )
}

export function isModelFastModeRejectedForSession(model: string): boolean {
  const key = model.replace(/\[1m\]$/i, '').toLowerCase()
  return getFastModeSessionState().fastRejectedSessionModels.has(key)
}

export function clearSessionFastModeRejections(): void {
  getFastModeSessionState().fastRejectedSessionModels.clear()
}

/**
 * Official 2.1.322 `nht(err)` (#1963): detect Vertex or API refusal of fast
 * mode (speed: 'fast') so the request immediately retries at standard speed.
 */
export function isFastModeRefusalError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const status = (error as { status?: unknown }).status
  if (status !== 400 && status !== 403 && status !== 404) return false
  const message =
    typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : ''
  return /fast[_\s-]?mode|speed.*fast|fast.*speed|fast_mode_not_supported|service_tier/i.test(
    message,
  )
}

export function onCooldownTriggered(
  listener: (resetAt: number, reason: CooldownReason) => void,
): () => void {
  return getSessionOnceLatches().fastModeCooldown.cooldownTriggered.subscribe(
    listener,
  )
}
export function onCooldownExpired(listener: () => void): () => void {
  return getSessionOnceLatches().fastModeCooldownExpired.subscribe(listener)
}

export function getFastModeRuntimeState(): FastModeRuntimeState {
  const slot = getSessionOnceLatches().fastModeCooldown
  if (
    slot.runtimeState.status === 'cooldown' &&
    Date.now() >= slot.runtimeState.resetAt
  ) {
    if (isFastModeEnabled() && !slot.hasLoggedCooldownExpiry) {
      logForDebugging('Fast mode cooldown expired, re-enabling fast mode')
      slot.hasLoggedCooldownExpiry = true
      getSessionOnceLatches().fastModeCooldownExpired.emit()
    }
    slot.runtimeState = { status: 'active' }
  }
  return slot.runtimeState
}

export function triggerFastModeCooldown(
  resetTimestamp: number,
  reason: CooldownReason,
): void {
  if (!isFastModeEnabled()) {
    return
  }
  const slot = getSessionOnceLatches().fastModeCooldown
  const latchReason: 'rate_limit' | 'overloaded' =
    reason === 'rate_limit' ? 'rate_limit' : 'overloaded'
  slot.runtimeState = {
    status: 'cooldown',
    resetAt: resetTimestamp,
    reason: latchReason,
  }
  slot.hasLoggedCooldownExpiry = false
  const cooldownDurationMs = resetTimestamp - Date.now()
  logForDebugging(
    `Fast mode cooldown triggered (${reason}), duration ${Math.round(cooldownDurationMs / 1000)}s`,
  )
  logEvent('tengu_fast_mode_fallback_triggered', {
    cooldown_duration_ms: cooldownDurationMs,
    cooldown_reason:
      reason as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  slot.cooldownTriggered.emit(resetTimestamp, latchReason)
}

export function clearFastModeCooldown(): void {
  getSessionOnceLatches().fastModeCooldown.runtimeState = { status: 'active' }
}

/**
 * Called when the API rejects a fast mode request (e.g., 400 "Fast mode is
 * not enabled for your organization"). Permanently disables fast mode using
 * the same flow as when the prefetch discovers the org has it disabled.
 */
export function handleFastModeRejectedByAPI(): void {
  const hostState = getFastModeHostState()
  if (hostState.orgStatus.status === 'disabled') {
    return
  }
  hostState.orgStatus = { status: 'disabled', reason: 'preference' }
  updateSettingsForSource('userSettings', { fastMode: undefined })
  saveGlobalConfig(current => ({
    ...current,
    penguinModeOrgEnabled: false,
  }))
  hostState.orgFastModeChange.emit(false)
}

// --- Overage rejection listeners ---
// Fired when a 429 indicates fast mode was rejected because extra usage
// (overage billing) is not available. Distinct from org-level disabling.
export function onFastModeOverageRejection(
  listener: (message: string) => void,
): () => void {
  return getFastModeSessionState().overageRejection.subscribe(listener)
}

function getOverageDisabledMessage(reason: string | null): string {
  switch (reason) {
    case 'out_of_credits':
      return 'Fast mode disabled · extra usage credits exhausted'
    case 'org_level_disabled':
    case 'org_service_level_disabled':
      return 'Fast mode disabled · extra usage disabled by your organization'
    case 'org_level_disabled_until':
      return 'Fast mode disabled · extra usage spending cap reached'
    case 'member_level_disabled':
      return 'Fast mode disabled · extra usage disabled for your account'
    case 'seat_tier_level_disabled':
    case 'seat_tier_zero_credit_limit':
    case 'member_zero_credit_limit':
      return 'Fast mode disabled · extra usage not available for your plan'
    case 'overage_not_provisioned':
    case 'no_limits_configured':
      return 'Fast mode requires extra usage billing · /extra-usage to enable'
    default:
      return 'Fast mode disabled · extra usage not available'
  }
}

function isOutOfCreditsReason(reason: string | null): boolean {
  return reason === 'org_level_disabled_until' || reason === 'out_of_credits'
}

/**
 * Called when a 429 indicates fast mode was rejected because extra usage
 * is not available. Permanently disables fast mode (unless the user has
 * ran out of credits) and notifies with a reason-specific message.
 */
export function handleFastModeOverageRejection(reason: string | null): void {
  const message = getOverageDisabledMessage(reason)
  logForDebugging(
    `Fast mode overage rejection: ${reason ?? 'unknown'} — ${message}`,
  )
  logEvent('tengu_fast_mode_overage_rejected', {
    overage_disabled_reason: (reason ??
      'unknown') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  // Disable fast mode permanently unless the user has ran out of credits
  if (!isOutOfCreditsReason(reason)) {
    updateSettingsForSource('userSettings', { fastMode: undefined })
    saveGlobalConfig(current => ({
      ...current,
      penguinModeOrgEnabled: false,
    }))
  }
  getFastModeSessionState().overageRejection.emit(message)
}

export function isFastModeCooldown(): boolean {
  return getFastModeRuntimeState().status === 'cooldown'
}

export function getFastModeState(
  model: ModelSetting,
  fastModeUserEnabled: boolean | undefined,
): 'off' | 'cooldown' | 'on' {
  const enabled =
    isFastModeEnabled() &&
    isFastModeAvailable() &&
    !!fastModeUserEnabled &&
    isFastModeSupportedByModel(model)
  if (enabled && isFastModeCooldown()) {
    return 'cooldown'
  }
  if (enabled) {
    return 'on'
  }
  return 'off'
}

// Disabled reason returned by the API. The API is the canonical source for why
// fast mode is disabled (free account, admin preference, extra usage not enabled).
export type FastModeDisabledReason =
  | 'free'
  | 'preference'
  | 'extra_usage_disabled'
  | 'network_error'
  | 'unknown'

// In-memory cache of the fast mode status from the API.
// Distinct from the user's fastMode app state — this represents
// whether the org *allows* fast mode and why it may be disabled.
// Modeled as a discriminated union so the invalid state
// (disabled without a reason) is unrepresentable.
type FastModeOrgStatus =
  | { status: 'pending' }
  | { status: 'enabled' }
  | { status: 'disabled'; reason: FastModeDisabledReason }

class FastModeHostState {
  orgStatus: FastModeOrgStatus = { status: 'pending' }
  orgFastModeChange = createSignal<[orgEnabled: boolean]>()
  lastPrefetchAt = 0
  inflightPrefetch: Promise<void> | null = null
}

const fallbackFastModeHost: object = {}
const fastModeHostStateByHost = new HostSlot<FastModeHostState>(
  () => new FastModeHostState(),
)

function getFastModeHostState(): FastModeHostState {
  try {
    const host = getBootstrapSessionHost()
    if (host) return fastModeHostStateByHost.of(host)
  } catch {
    // Fall back when sessionHost is mocked
  }
  return fastModeHostStateByHost.of(fallbackFastModeHost)
}

// Listeners notified when org-level fast mode status changes
export function onOrgFastModeChanged(
  listener: (orgEnabled: boolean) => void,
): () => void {
  return getFastModeHostState().orgFastModeChange.subscribe(listener)
}

type FastModeResponse = {
  enabled: boolean
  disabled_reason: FastModeDisabledReason | null
}

async function fetchFastModeStatus(
  auth: { accessToken: string } | { apiKey: string },
): Promise<FastModeResponse> {
  const endpoint = `${getOauthConfig().BASE_API_URL}/api/claude_code_penguin_mode`
  const headers: Record<string, string> =
    'accessToken' in auth
      ? {
          Authorization: `Bearer ${auth.accessToken}`,
          'anthropic-beta': OAUTH_BETA_HEADER,
        }
      : { 'x-api-key': auth.apiKey }

  const response = await axios.get<FastModeResponse>(endpoint, { headers })
  return response.data
}

const PREFETCH_MIN_INTERVAL_MS = 30_000

/**
 * Resolve orgStatus from the persisted cache without making any API calls.
 * Used when startup prefetches are throttled to avoid hitting the network
 * while still making fast mode availability checks work.
 */
export function resolveFastModeStatusFromCache(): void {
  if (!isFastModeEnabled()) {
    return
  }
  const hostState = getFastModeHostState()
  if (hostState.orgStatus.status !== 'pending') {
    return
  }
  const isAnt = process.env.USER_TYPE === 'ant'
  const cachedEnabled = getGlobalConfig().penguinModeOrgEnabled === true
  hostState.orgStatus =
    isAnt || cachedEnabled
      ? { status: 'enabled' }
      : { status: 'disabled', reason: 'unknown' }
}

export async function prefetchFastModeStatus(): Promise<void> {
  // Skip network requests if nonessential traffic is disabled
  if (isEssentialTrafficOnly()) {
    return
  }

  if (!isFastModeEnabled()) {
    return
  }

  const hostState = getFastModeHostState()
  if (hostState.inflightPrefetch) {
    logForDebugging(
      'Fast mode prefetch in progress, returning in-flight promise',
    )
    return hostState.inflightPrefetch
  }

  // Service key OAuth sessions lack user:profile scope → endpoint 403s.
  // Keyless Console sign-in (user_oauth profile) does not query this endpoint
  // either; official 2.1.325 #2285 (`c9e`): never report reason 'preference'
  // ("Fast mode has been disabled by your organization") when Claude Code has
  // not asked the server under keyless Console sign-in — use 'unknown' instead.
  const apiKey = getAnthropicApiKey()
  const hasUsableOAuth =
    getClaudeAIOAuthTokens()?.accessToken && hasProfileScope()
  if (!hasUsableOAuth && !apiKey) {
    const isAnt = process.env.USER_TYPE === 'ant'
    const cachedEnabled = getGlobalConfig().penguinModeOrgEnabled === true
    const isKeylessConsole = isProfileAuthActive()
    hostState.orgStatus =
      isAnt || cachedEnabled
        ? { status: 'enabled' }
        : {
            status: 'disabled',
            reason: isKeylessConsole ? 'unknown' : 'preference',
          }
    return
  }

  const now = Date.now()
  if (now - hostState.lastPrefetchAt < PREFETCH_MIN_INTERVAL_MS) {
    logForDebugging('Skipping fast mode prefetch, fetched recently')
    return
  }
  hostState.lastPrefetchAt = now

  const fetchWithCurrentAuth = async (): Promise<FastModeResponse> => {
    const currentTokens = getClaudeAIOAuthTokens()
    const auth =
      currentTokens?.accessToken && hasProfileScope()
        ? { accessToken: currentTokens.accessToken }
        : apiKey
          ? { apiKey }
          : null
    if (!auth) {
      throw new Error('No auth available')
    }
    return fetchFastModeStatus(auth)
  }

  async function doFetch(): Promise<void> {
    try {
      let status: FastModeResponse
      try {
        status = await fetchWithCurrentAuth()
      } catch (err) {
        const isAuthError =
          axios.isAxiosError(err) &&
          (err.response?.status === 401 ||
            (err.response?.status === 403 &&
              typeof err.response?.data === 'string' &&
              err.response.data.includes('OAuth token has been revoked')))
        if (isAuthError) {
          const failedAccessToken = getClaudeAIOAuthTokens()?.accessToken
          if (failedAccessToken) {
            await handleOAuth401Error(failedAccessToken)
            status = await fetchWithCurrentAuth()
          } else {
            throw err
          }
        } else {
          throw err
        }
      }

      const previousEnabled =
        hostState.orgStatus.status !== 'pending'
          ? hostState.orgStatus.status === 'enabled'
          : getGlobalConfig().penguinModeOrgEnabled
      hostState.orgStatus = status.enabled
        ? { status: 'enabled' }
        : {
            status: 'disabled',
            reason: status.disabled_reason ?? 'preference',
          }
      if (previousEnabled !== status.enabled) {
        // When org disables fast mode, permanently turn off the user's fast mode setting
        if (!status.enabled) {
          updateSettingsForSource('userSettings', { fastMode: undefined })
        }
        saveGlobalConfig(current => ({
          ...current,
          penguinModeOrgEnabled: status.enabled,
        }))
        hostState.orgFastModeChange.emit(status.enabled)
      }
      logForDebugging(
        `Org fast mode: ${status.enabled ? 'enabled' : `disabled (${status.disabled_reason ?? 'preference'})`}`,
      )
    } catch (err) {
      // On failure: ants default to enabled (don't block internal users).
      // External users: fall back to the cached penguinModeOrgEnabled value;
      // if no positive cache, disable with network_error reason.
      const isAnt = process.env.USER_TYPE === 'ant'
      const cachedEnabled = getGlobalConfig().penguinModeOrgEnabled === true
      hostState.orgStatus =
        isAnt || cachedEnabled
          ? { status: 'enabled' }
          : { status: 'disabled', reason: 'network_error' }
      logForDebugging(
        `Failed to fetch org fast mode status, defaulting to ${hostState.orgStatus.status === 'enabled' ? 'enabled (cached)' : 'disabled (network_error)'}: ${err}`,
        { level: 'error' },
      )
      logEvent('tengu_org_penguin_mode_fetch_failed', {})
    } finally {
      hostState.inflightPrefetch = null
    }
  }

  hostState.inflightPrefetch = doFetch()
  return hostState.inflightPrefetch
}

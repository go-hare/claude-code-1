import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { logForDebugging } from './debug.js'
import type { ModelCosts } from './modelCost.js'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'
import {
  getPolicySettingsOrigin,
  getSettingsForSource,
} from './settings/settings.js'

function toBuiltinKey(model: string): string | null {
  // Lazy to avoid model.ts ↔ modelCost import cycle.
  const { getCanonicalName } =
    require('./model/model.js') as typeof import('./model/model.js')
  const name = getCanonicalName(model)
  return name || null
}

const DEFAULT_WEB_SEARCH = 0.01

export type CompiledOrgPricing = {
  multiplier: number
  exact: Map<string, ModelCosts>
  builtin: Map<string, ModelCosts>
}

export type ModelPricingLongPromptRow = {
  abovePromptTokens: number
  input: number
  output: number
  cacheRead: number
  cacheWrite5m: number
  cacheWrite1h: number
}

export type ModelPricingOverrideRow = {
  input: number
  output: number
  cacheRead?: number
  cacheWrite?: number
  cacheWrite5m?: number
  cacheWrite1h?: number
  longPrompt?: ModelPricingLongPromptRow
}

type ModelPricingSetting = {
  multiplier?: number
  overrides?: Record<string, ModelPricingOverrideRow>
}

/**
 * Official 2.1.334 (#424) `Fir`: resolve 5m and 1h cache-write prices from
 * `cacheWrite5m`, `cacheWrite1h`, and legacy `cacheWrite` fallback.
 */
export function resolveModelPricingCacheWriteRates(row: {
  cacheWrite?: number
  cacheWrite5m?: number
  cacheWrite1h?: number
}): { cacheWrite5m: number; cacheWrite1h: number } | undefined {
  const hasAny =
    row.cacheWrite5m !== undefined ||
    row.cacheWrite1h !== undefined ||
    row.cacheWrite !== undefined
  if (!hasAny) {
    return { cacheWrite5m: 0, cacheWrite1h: 0 }
  }
  const cacheWrite5m = row.cacheWrite5m ?? row.cacheWrite
  const cacheWrite1h = row.cacheWrite1h ?? row.cacheWrite
  if (cacheWrite5m === undefined || cacheWrite1h === undefined) {
    return undefined
  }
  return { cacheWrite5m, cacheWrite1h }
}

const orgPricingHostSlot = new HostSlot<{
  cachedOrgPricing: { value: CompiledOrgPricing | undefined } | undefined
}>(() => ({
  cachedOrgPricing: undefined,
}))

function getOrgPricingHostState(): {
  cachedOrgPricing: { value: CompiledOrgPricing | undefined } | undefined
} {
  return orgPricingHostSlot.of(getBootstrapSessionHost())
}

export function resetOrgPricingCache(): void {
  getOrgPricingHostState().cachedOrgPricing = undefined
}

/**
 * densable `ou` analog — machine-admin origins are trusted. Remote is trusted
 * only when the verified remote-managed cache is present (`J_ || Q_`).
 */
function isModelPricingOriginTrusted(
  origin: ReturnType<typeof getPolicySettingsOrigin>,
): boolean {
  return origin === 'file' || origin === 'plist' || origin === 'hklm'
}

/** densable `Rx(e, t)` — compile managed modelPricing overrides. */
export function compileModelPricing(
  setting: ModelPricingSetting,
): CompiledOrgPricing | undefined {
  const exact = new Map<string, ModelCosts>()
  const builtin = new Map<string, ModelCosts>()

  for (const [rawKey, row] of Object.entries(setting.overrides ?? {})) {
    const cacheWrites = resolveModelPricingCacheWriteRates(row)
    if (cacheWrites === undefined) {
      continue
    }
    const lp = row.longPrompt
    const costs: ModelCosts = {
      inputTokens: row.input,
      outputTokens: row.output,
      promptCacheReadTokens: row.cacheRead ?? 0,
      promptCacheWriteTokens: cacheWrites.cacheWrite5m,
      ...(row.cacheWrite1h !== undefined || row.cacheWrite5m !== undefined
        ? { promptCacheWrite1hTokens: cacheWrites.cacheWrite1h }
        : {}),
      webSearchRequests: DEFAULT_WEB_SEARCH,
      ...(lp
        ? {
            longPrompt: {
              abovePromptTokens: lp.abovePromptTokens,
              inputTokens: lp.input,
              outputTokens: lp.output,
              promptCacheReadTokens: lp.cacheRead,
              promptCacheWriteTokens: lp.cacheWrite5m,
              promptCacheWrite1hTokens: lp.cacheWrite1h,
              webSearchRequests: DEFAULT_WEB_SEARCH,
            },
          }
        : {}),
    }
    const exactKey = rawKey.trim().toLowerCase()
    if (exact.has(exactKey)) {
      logForDebugging(
        `modelPricing: override '${rawKey}' repeats an earlier row's key; the earlier row is used`,
        { level: 'warn' },
      )
      continue
    }
    exact.set(exactKey, costs)

    const builtinKey = toBuiltinKey(exactKey)
    if (!builtinKey) continue
    if (builtin.has(builtinKey)) {
      logForDebugging(
        `modelPricing: override '${rawKey}' spells the same built-in model as an earlier row; it prices only its exact spelling, other spellings use the earlier row`,
        { level: 'warn' },
      )
      continue
    }
    builtin.set(builtinKey, costs)
  }

  const multiplier = setting.multiplier ?? 1
  if (exact.size === 0 && multiplier === 1) {
    return undefined
  }
  return { multiplier, exact, builtin }
}

/** densable `xx(e, t)` — exact spelling first, then builtin canonical. */
export function lookupOrgModelCosts(
  compiled: CompiledOrgPricing,
  model: string,
): ModelCosts | undefined {
  const exact = compiled.exact.get(model.trim().toLowerCase())
  if (exact) return exact
  if (compiled.builtin.size === 0) return undefined
  return compiled.builtin.get(toBuiltinKey(model) ?? '')
}

/**
 * densable `sy()` — latch compiled org pricing on policy settings.
 */
export function getCompiledOrgPricing(): CompiledOrgPricing | undefined {
  const hostState = getOrgPricingHostState()
  if (hostState.cachedOrgPricing !== undefined) {
    return hostState.cachedOrgPricing.value
  }

  hostState.cachedOrgPricing = { value: undefined }
  try {
    const origin = getPolicySettingsOrigin()
    const policy = getSettingsForSource('policySettings')
    const trusted = isModelPricingOriginTrusted(origin)
    const raw = trusted ? policy?.modelPricing : undefined
    const compiled = raw ? compileModelPricing(raw) : undefined
    hostState.cachedOrgPricing.value = compiled
    if (compiled) {
      logEvent('settings_model_pricing', {
        rows: compiled.exact.size,
        multiplier: compiled.multiplier,
      })
    } else if (!trusted && policy?.modelPricing) {
      logEvent('settings_model_pricing', {
        reason: (origin === 'remote'
          ? 'unverified_remote_cache'
          : 'untrusted_origin') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }
    return compiled
  } catch (error) {
    logForDebugging(
      `modelPricing: ${error instanceof Error ? error.message : String(error)}; pricing at list`,
      { level: 'error' },
    )
    logEvent('settings_model_pricing', {
      reason:
        'compile_threw' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return undefined
  }
}

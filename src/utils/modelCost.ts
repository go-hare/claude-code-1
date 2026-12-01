import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from 'src/services/analytics/index.js'
import { logEvent } from 'src/services/analytics/index.js'
import { setHasUnknownModelCost } from '../bootstrap/state.js'
import {
  getDefaultMainLoopModelSetting,
  type ModelShortName,
} from './model/model.js'
import {
  DEFAULT_UNKNOWN_MODEL_COST,
  getFastModeCostTier,
  MODEL_COSTS,
  type ModelCosts,
  toCostCanonical,
} from './modelCostTiers.js'

export {
  COST_HAIKU_35,
  COST_HAIKU_45,
  COST_HAIKU_55,
  COST_TIER_10_50,
  COST_TIER_15_75,
  COST_TIER_16_80,
  COST_TIER_2_10,
  COST_TIER_2_10_CACHE_READ_0_10,
  COST_TIER_30_150,
  COST_TIER_3_15,
  COST_TIER_5_25,
  COST_TIER_8_40,
  DENSABLE_PRICING_TIERS,
  formatModelPricing,
  getModelPricingString,
  getOpus46CostTier,
  MODEL_COSTS,
  type ModelCosts,
  TIG_MODEL_COSTS,
} from './modelCostTiers.js'

/**
 * densable Cig(e,t) — split cache-write cost between 1h and 5m rates.
 */
function cacheCreationUSDCost(modelCosts: ModelCosts, usage: Usage): number {
  const totalWrite = usage.cache_creation_input_tokens ?? 0
  const oneHourRate = modelCosts.promptCacheWrite1hTokens
  const oneHourTokens = Math.min(
    usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
    totalWrite,
  )
  if (oneHourRate === undefined || oneHourTokens <= 0) {
    return (totalWrite / 1_000_000) * modelCosts.promptCacheWriteTokens
  }
  return (
    (oneHourTokens / 1_000_000) * oneHourRate +
    ((totalWrite - oneHourTokens) / 1_000_000) *
      modelCosts.promptCacheWriteTokens
  )
}

/** densable eWb — US-only-inference premium (data-residency). */
export const US_ONLY_INFERENCE_PREMIUM = 1.1

/**
 * densable tWb(e) — 1.1× when usage.inference_geo === "us", else 1.
 */
function usOnlyInferenceMultiplier(usage: Usage): number {
  return usage.inference_geo === 'us' ? US_ONLY_INFERENCE_PREMIUM : 1
}

/** Official i$(e, n) — switch to longPrompt tier when total prompt tokens exceed abovePromptTokens. */
function resolveLongPromptCosts(
  modelCosts: ModelCosts,
  usage: Usage,
): ModelCosts {
  const longPrompt = modelCosts.longPrompt
  if (longPrompt === undefined) {
    return modelCosts
  }
  const totalPromptTokens =
    usage.input_tokens +
    (usage.cache_read_input_tokens ?? 0) +
    (usage.cache_creation_input_tokens ?? 0)
  return totalPromptTokens > longPrompt.abovePromptTokens
    ? longPrompt
    : modelCosts
}

/**
 * densable ima(e,t) — token USD * tWb(usage) + web search.
 * Web search is not multiplied (official `r*tWb(t)+n`).
 */
function tokensToUSDCost(modelCosts: ModelCosts, usage: Usage): number {
  const effective = resolveLongPromptCosts(modelCosts, usage)
  const tokenCost =
    (usage.input_tokens / 1_000_000) * effective.inputTokens +
    (usage.output_tokens / 1_000_000) * effective.outputTokens +
    ((usage.cache_read_input_tokens ?? 0) / 1_000_000) *
      effective.promptCacheReadTokens +
    cacheCreationUSDCost(effective, usage)
  const webSearch =
    (usage.server_tool_use?.web_search_requests ?? 0) *
    effective.webSearchRequests
  return tokenCost * usOnlyInferenceMultiplier(usage) + webSearch
}

/**
 * densable Pji(e,t) — usage billing tier from model + usage.speed.
 *   speed===fast:
 *     opus-5 | opus-4-8 → u7n
 *     opus-4-6 | opus-4-7 → LIc
 *     else → Uot table (not LIc — GHt is picker-only)
 *   else → Uot / MODEL_COSTS
 */
export function getModelCosts(model: string, usage: Usage): ModelCosts {
  // Official 2.1.328 Pji / Yv: resolve short name, apply fast-mode tier override.
  const shortName = toCostCanonical(model)
  const isFast = usage.speed === 'fast'

  if (isFast) {
    const fastTier = getFastModeCostTier(shortName)
    if (fastTier) {
      return fastTier
    }
  }

  const costs = MODEL_COSTS[shortName]
  if (!costs) {
    trackUnknownModelCost(model, shortName)
    try {
      return (
        MODEL_COSTS[
          toCostCanonical(String(getDefaultMainLoopModelSetting() ?? ''))
        ] ?? DEFAULT_UNKNOWN_MODEL_COST
      )
    } catch {
      return DEFAULT_UNKNOWN_MODEL_COST
    }
  }
  return costs
}

function trackUnknownModelCost(model: string, shortName: ModelShortName): void {
  logEvent('tengu_unknown_model_cost', {
    model: model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    shortName:
      shortName as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
  setHasUnknownModelCost()
}

// Calculate the cost of a query in US dollars.
// If the model's costs are not found, use the default model's costs.
export function calculateUSDCost(resolvedModel: string, usage: Usage): number {
  // densable 2.1.243 `Px` — managed modelPricing * multiplier when trusted.
  const { getCompiledOrgPricing, lookupOrgModelCosts } =
    require('./modelPricing.js') as typeof import('./modelPricing.js')
  const compiled = getCompiledOrgPricing()
  if (!compiled) {
    return tokensToUSDCost(getModelCosts(resolvedModel, usage), usage)
  }
  const override = lookupOrgModelCosts(compiled, resolvedModel)
  const billedUsage = override
    ? ({ ...usage, inference_geo: null } as Usage)
    : usage
  const costs = override ?? getModelCosts(resolvedModel, billedUsage)
  return tokensToUSDCost(costs, billedUsage) * compiled.multiplier
}

/**
 * Calculate cost from raw token counts without requiring a full BetaUsage object.
 * Useful for side queries (e.g. classifier) that track token counts independently.
 */
export function calculateCostFromTokens(
  model: string,
  tokens: {
    inputTokens: number
    outputTokens: number
    cacheReadInputTokens: number
    cacheCreationInputTokens: number
    /** densable ephemeral_1h_input_tokens subset of cache creation */
    cacheCreation1hInputTokens?: number
  },
): number {
  const usage: Usage = {
    input_tokens: tokens.inputTokens,
    output_tokens: tokens.outputTokens,
    cache_read_input_tokens: tokens.cacheReadInputTokens,
    cache_creation_input_tokens: tokens.cacheCreationInputTokens,
    cache_creation:
      tokens.cacheCreation1hInputTokens !== undefined
        ? {
            ephemeral_1h_input_tokens: tokens.cacheCreation1hInputTokens,
            ephemeral_5m_input_tokens: Math.max(
              0,
              tokens.cacheCreationInputTokens -
                tokens.cacheCreation1hInputTokens,
            ),
          }
        : null,
  } as Usage
  return calculateUSDCost(model, usage)
}

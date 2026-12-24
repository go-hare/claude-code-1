// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
/**
 * Ensure that any model codenames introduced here are also added to
 * scripts/excluded-strings.txt to avoid leaking them. Wrap any codename string
 * literals with process.env.USER_TYPE === 'ant' for Bun to remove the codenames
 * during dead code elimination
 */
import { getMainLoopModelOverride } from '../../bootstrap/state.js'
import { resolveAntModel, getAntModelOverrideConfig } from './antModels.js'
import {
  getSubscriptionType,
  isClaudeAISubscriber,
  isMaxSubscriber,
  isProSubscriber,
  isTeamPremiumSubscriber,
} from '../auth.js'
import {
  has1mContext,
  is1mContextDisabled,
  modelSupports1M,
} from '../context1m.js'
import { resolveCatalogFamilyModelString } from './catalogFamilyDefault.js'
import { getModelStrings } from './modelStrings.js'
import { formatModelPricing, getOpus46CostTier } from '../modelCostTiers.js'
import { getSettings_DEPRECATED } from '../settings/settings.js'
import type { PermissionMode } from '../permissions/PermissionMode.js'
import {
  getAPIProvider,
  isCustomAnthropicBaseUrlProxy,
  isFirstPartyAnthropicBaseUrl,
} from './providers.js'
import { LIGHTNING_BOLT } from '../../constants/figures.js'
import {
  isModelAllowed,
  stepDownBlockedDefaultModel,
} from './modelAllowlist.js'
import { getModelPickerLabel } from './modelPickerSetting.js'
import { isModelAlias, type ModelAlias } from './aliases.js'
import { capitalize } from '../stringUtils.js'
import { CHATGPT_CODEX_FAST_MODEL, isChatGPTAuthMode } from './chatgptModels.js'
import {
  getBestModel,
  getDefaultFableModel,
  getDefaultHaikuModel,
  getDefaultOpusModel,
  getDefaultSonnetModel,
  isLegacyModelRemapEnabled,
  type ModelName,
  type ModelSetting,
  type ModelShortName,
  modelSupports1mSuffixEffect,
  parseUserSpecifiedModel,
  registerUserSpecifiedModelSettingGetter,
  with1mSuffix,
} from './parseUserModel.js'

import {
  firstPartyNameToCanonical,
  normalizeDotVersionedModelName,
} from './canonicalName.js'
import { getCanonicalName } from './getCanonicalName.js'
export {
  firstPartyNameToCanonical,
  getBestModel,
  getCanonicalName,
  getDefaultFableModel,
  getDefaultHaikuModel,
  getDefaultOpusModel,
  getDefaultSonnetModel,
  isLegacyModelRemapEnabled,
  type ModelName,
  type ModelSetting,
  type ModelShortName,
  modelSupports1mSuffixEffect,
  normalizeDotVersionedModelName,
  parseUserSpecifiedModel,
}

export function getSmallFastModel(): ModelName {
  const provider = getAPIProvider()
  if (provider === 'openai' && isChatGPTAuthMode()) {
    return process.env.OPENAI_SMALL_FAST_MODEL ?? CHATGPT_CODEX_FAST_MODEL
  }
  // Provider-specific small fast model
  if (provider === 'openai' && process.env.OPENAI_SMALL_FAST_MODEL) {
    return process.env.OPENAI_SMALL_FAST_MODEL
  }
  if (provider === 'gemini') {
    return process.env.GEMINI_SMALL_FAST_MODEL || getDefaultHaikuModel()
  }
  // Anthropic-specific or fallback
  return process.env.ANTHROPIC_SMALL_FAST_MODEL || getDefaultHaikuModel()
}

export function isNonCustomOpusModel(model: ModelName): boolean {
  return (
    model === getModelStrings().opus40 ||
    model === getModelStrings().opus41 ||
    model === getModelStrings().opus45 ||
    model === getModelStrings().opus46 ||
    model === getModelStrings().opus47 ||
    model === getModelStrings().opus48 ||
    model === getModelStrings().opus5 ||
    model === getModelStrings().opus55 ||
    model === getModelStrings().opus56
  )
}

/**
 * Helper to get the model from /model (including via /config), the --model flag, environment variable,
 * or the saved settings. The returned value can be a model alias if that's what the user specified.
 * Undefined if the user didn't configure anything, in which case we fall back to
 * the default (null).
 *
 * Priority order within this function:
 * 1. Model override during session (from /model command) - highest priority
 * 2. Model override at startup (from --model flag)
 * 3. ANTHROPIC_MODEL environment variable
 * 4. Settings (from user's saved settings)
 * 5. Org default with override_user_selection (official 2.1.196)
 */
export function getUserSpecifiedModelSetting(): ModelSetting | undefined {
  let specifiedModel: ModelSetting | undefined

  const modelOverride = getMainLoopModelOverride()
  if (modelOverride !== undefined) {
    specifiedModel = modelOverride
  } else if (process.env.ANTHROPIC_MODEL) {
    specifiedModel = process.env.ANTHROPIC_MODEL
  } else {
    // Official: when org default has override_user_selection, ignore user pin.
    // Lazy require to avoid bootstrap cycles (model ↔ orgDefaultModel ↔ config).
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { shouldOrgDefaultOverrideUserSelection, resolveOrgDefaultSetting } =
      require('./orgDefaultModel.js') as typeof import('./orgDefaultModel.js')
    if (shouldOrgDefaultOverrideUserSelection()) {
      const orgDefault = resolveOrgDefaultSetting()
      if (orgDefault) {
        specifiedModel = orgDefault
      }
    }
    if (specifiedModel === undefined) {
      const settings = getSettings_DEPRECATED() || {}
      specifiedModel = settings.model || undefined
    }
  }

  // Ignore the user-specified model if it's not in the availableModels allowlist.
  if (specifiedModel && !isModelAllowed(specifiedModel)) {
    return undefined
  }

  return specifiedModel
}

registerUserSpecifiedModelSettingGetter(getUserSpecifiedModelSetting)

/**
 * Get the main loop model to use for the current session.
 *
 * Model Selection Priority Order:
 * 1. Model override during session (from /model command) - highest priority
 * 2. Model override at startup (from --model flag)
 * 3. ANTHROPIC_MODEL environment variable
 * 4. Settings (from user's saved settings)
 * 5. Built-in default
 *
 * @returns The resolved model name to use
 */
export function getMainLoopModel(): ModelName {
  const model = getUserSpecifiedModelSetting()
  if (model !== undefined && model !== null) {
    return parseUserSpecifiedModel(model)
  }
  return getDefaultMainLoopModel()
}

/**
 * Official 2.1.345 (#308): When resuming a conversation behind a custom
 * `ANTHROPIC_BASE_URL` gateway, preserve the session's recorded gateway model
 * ID verbatim instead of canonicalizing/remapping it to a first-party model ID
 * that the gateway may reject.
 */
export function resolveResumedSessionModelForGateway(
  recordedModel: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null | undefined {
  if (!recordedModel || typeof recordedModel !== 'string') {
    return recordedModel
  }
  const trimmed = recordedModel.trim()
  if (!trimmed) return recordedModel
  if (isCustomAnthropicBaseUrlProxy(env) || getAPIProvider() === 'gateway') {
    return trimmed
  }
  return parseUserSpecifiedModel(trimmed)
}

/**
 * densable bl/xt — default opus setting for gold aw's Bedrock/Vertex arm.
 * bl: ANTHROPIC_DEFAULT_OPUS_MODEL if defined, else xt.
 * xt: Hs("opus") ?? catalog opus5. Not 3P-lag opus47, not [1m].
 */
function getBuiltinDefaultOpusSetting(): ModelName {
  const envOpus = process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
  if (envOpus !== undefined) {
    return envOpus
  }
  const strings = getModelStrings()
  return (
    resolveCatalogFamilyModelString('opus', strings, getAPIProvider()) ??
    strings.opus56
  )
}

/**
 * Official 2.1.354: Opus 5.6 supports fast mode on Google Cloud's Agent
 * Platform (Vertex) and Claude Models on Google Cloud (Anthropic managed),
 * but not on first-party or other providers yet.
 */
export function canOpus56RunFastOnProvider(
  provider = getAPIProvider(),
): boolean {
  return provider === 'vertex' || provider === 'anthropicGoogleCloud'
}

/**
 * Official 2.1.354: New sessions with fast mode on stay on Opus 5.5 where
 * Opus 5.6 cannot run fast; on Vertex/GCP where Opus 5.6 runs fast, keep 5.6.
 */
export function resolveOpusDefaultForFastMode(
  defaultOpus: ModelName,
  opts?: {
    fastModeOn?: boolean
    provider?: ReturnType<typeof getAPIProvider>
  },
): ModelName {
  const fastModeOn =
    opts?.fastModeOn ?? (getSettings_DEPRECATED() || {}).fastMode === true
  if (!fastModeOn) return defaultOpus
  const provider = opts?.provider ?? getAPIProvider()
  if (canOpus56RunFastOnProvider(provider)) return defaultOpus
  const has1m = /\[1m\]$/i.test(defaultOpus)
  const base = defaultOpus.replace(/\[1m\]$/i, '')
  if (firstPartyNameToCanonical(base) === 'claude-opus-5-6') {
    const opus55 = getModelStrings().opus55
    return has1m ? `${opus55}[1m]` : opus55
  }
  return defaultOpus
}

/**
 * Get the model to use for runtime, depending on the runtime context.
 * @param params Subset of the runtime context to determine the model to use.
 * @returns The model to use
 */
export function getRuntimeMainLoopModel(params: {
  permissionMode: PermissionMode
  mainLoopModel: string
  exceeds200kTokens?: boolean
  /**
   * Official 2.1.325 #2263 (`Zw` / `gat`): explicit model setting governing
   * plan-mode upgrades (`opusplan` / `haiku`), or `null` when a subagent has
   * its own model and must not be upgraded to the plan-mode model.
   */
  setting?: ModelSetting | undefined
  /**
   * True when invoked for a subagent. If the subagent's `mainLoopModel`
   * differs from the main session's resolved model (i.e. it specifies its own
   * model), plan-mode upgrades for `opusplan`/`haiku` are skipped.
   */
  isSubagent?: boolean
}): ModelName {
  const {
    permissionMode,
    mainLoopModel,
    exceeds200kTokens = false,
    setting,
    isSubagent = false,
  } = params

  if (permissionMode !== 'plan') {
    return mainLoopModel
  }

  let effectiveSetting: ModelSetting | undefined
  if (setting !== undefined) {
    effectiveSetting = setting
  } else if (isSubagent) {
    // Subagent with its own model must not be moved to the main session's
    // plan-mode model when the main setting is `opusplan` or `haiku`.
    const sessionModel = normalizeModelStringForAPI(
      getMainLoopModel(),
    ).toLowerCase()
    const subagentModel =
      normalizeModelStringForAPI(mainLoopModel).toLowerCase()
    if (subagentModel !== sessionModel) {
      return mainLoopModel
    }
    effectiveSetting = getUserSpecifiedModelSetting()
  } else {
    effectiveSetting = getUserSpecifiedModelSetting()
  }

  if (effectiveSetting === null || effectiveSetting === undefined) {
    return mainLoopModel
  }

  // opusplan uses Opus in plan mode without [1m] suffix (opusplan[1m] keeps [1m]).
  if (
    (effectiveSetting === 'opusplan' || effectiveSetting === 'opusplan[1m]') &&
    !exceeds200kTokens
  ) {
    const opus = getDefaultOpusModel()
    return effectiveSetting === 'opusplan[1m]' ? with1mSuffix(opus) : opus
  }

  // sonnetplan by default
  if (effectiveSetting === 'haiku') {
    return getDefaultSonnetModel()
  }

  return mainLoopModel
}

/**
 * Get the default main loop model setting.
 *
 * This handles the built-in default:
 * - Opus for Max, Team Premium, and Enterprise (opus5 via getDefaultOpusModel)
 * - Sonnet for Team Standard, Pro, and PAYG
 * - Enterprise with a sonnet-only catalog and enforcement off stays on Sonnet
 *
 * @returns The default model setting to use
 */
export function getDefaultMainLoopModelSetting(): ModelName | ModelAlias {
  if (getAPIProvider() === 'gemini') {
    const geminiDefault = getDefaultSonnetModel()
    return stepDownBlockedDefaultModel(geminiDefault) ?? geminiDefault
  }
  // densable idt(): org → ANTHROPIC_DEFAULT_MODEL (env) → tier.
  // Lazy require avoids cycles (model ↔ orgDefaultModel ↔ config).
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { resolveOrgDefaultSetting, resolveAnthropicDefaultModelEnv } =
    require('./orgDefaultModel.js') as typeof import('./orgDefaultModel.js')
  let setting: ModelName | ModelAlias
  const orgDefault = resolveOrgDefaultSetting()
  if (orgDefault) {
    setting = orgDefault
  } else {
    const envDefault = resolveAnthropicDefaultModelEnv()
    if (envDefault) {
      setting = envDefault
    } else if (process.env.USER_TYPE === 'ant') {
      // Ants default to defaultModel from flag config, or Opus 1M if not configured
      setting =
        (getAntModelOverrideConfig()?.defaultModel as string) ??
        getDefaultOpusModel() + '[1m]'
    } else if (isMaxSubscriber()) {
      setting =
        resolveOpusDefaultForFastMode(getDefaultOpusModel()) +
        (isOpus1mMergeEnabled() ? '[1m]' : '')
    } else if (isTeamPremiumSubscriber()) {
      setting =
        resolveOpusDefaultForFastMode(getDefaultOpusModel()) +
        (isOpus1mMergeEnabled() ? '[1m]' : '')
    } else {
      // densable aw — Bedrock/Vertex/Mantle default opus unless sonnet-only catalog.
      const provider = getAPIProvider()
      if (
        provider === 'bedrock' ||
        provider === 'vertex' ||
        provider === 'mantle'
      ) {
        const sonnetOnly =
          resolveCatalogFamilyModelString(
            'sonnet',
            getModelStrings(),
            provider,
          ) !== undefined &&
          resolveCatalogFamilyModelString(
            'opus',
            getModelStrings(),
            provider,
          ) === undefined
        setting = sonnetOnly
          ? getDefaultSonnetModel()
          : getBuiltinDefaultOpusSetting()
      } else {
        // PAYG (1P and 3P), Team Standard, and Pro get Sonnet as default.
        setting = getDefaultSonnetModel()
      }
    }
  }
  // densable Gu: deniedModels / exact availableModels step the default down
  // (RH at bootstrap fatals only when no substitute remains).
  return stepDownBlockedDefaultModel(setting) ?? setting
}

/**
 * Synchronous operation to get the default main loop model to use
 * (bypassing any user-specified values).
 */
export function getDefaultMainLoopModel(): ModelName {
  return parseUserSpecifiedModel(getDefaultMainLoopModelSetting())
}

// firstPartyNameToCanonical, normalizeDotVersionedModelName, and
// getCanonicalName live in ./canonicalName.ts and ./getCanonicalName.ts
// (leaf modules) and are re-exported at the top of this file.

// @[MODEL LAUNCH]: Update the default model description strings shown to users.
/**
 * densable C7n(e) — Default row marketing for Claude.ai tier users.
 * Max/Team Premium/Enterprise opus default: marketing(defaultOpus) +
 * "Best for everyday, complex tasks"
 * (+ optional bGr when e && pv(o) — fastMode and model supports fast).
 * Org/enforced attribution is handled by getDefaultOptionForUser (badge arm).
 */
export function getClaudeAiUserDefaultModelDescription(
  fastMode = false,
): string {
  // Official 2.1.326 (#128) `vls`: describe the user's plan default model
  // (ignoring any saved user `settings.model` override) so "Default (recommended)"
  // always names the actual default model for their subscription plan.
  const planDefault = getDefaultMainLoopModelSetting()
  const canonicalPlanDefault = getCanonicalName(
    parseUserSpecifiedModel(planDefault),
  )
  const isOpusPlanDefault =
    isMaxSubscriber() ||
    isTeamPremiumSubscriber() ||
    canonicalPlanDefault.includes('opus')

  if (isOpusPlanDefault) {
    // densable o=bE() default opus; i=mb(Gu(o))??"Opus"; slogan always everyday.
    const defaultOpus = canonicalPlanDefault.includes('opus')
      ? parseUserSpecifiedModel(planDefault)
      : getDefaultOpusModel()
    const marketing =
      getMarketingNameForModel(defaultOpus.replace(/\[1m\]/gi, '')) ?? 'Opus'
    const slogan = 'Best for everyday, complex tasks'
    const has1m =
      planDefault.toLowerCase().includes('[1m]') || isOpus1mMergeEnabled()
    const base = has1m
      ? `${marketing} with 1M context · ${slogan}`
      : `${marketing} · ${slogan}`
    // densable s=e&&pv(o): only append GHt pricing when fastMode AND model supports fast
    if (fastMode) {
      // Lazy require avoids model ↔ fastMode cycles at module load.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { isFastModeSupportedByModel } =
        require('../fastMode.js') as typeof import('../fastMode.js')
      if (isFastModeSupportedByModel(defaultOpus)) {
        return base + getOpusPricingSuffix(true, defaultOpus)
      }
    }
    return base
  }
  // densable: marketing(defaultSonnet) · Efficient for routine tasks
  const sonnet = getMarketingNameForModel(getDefaultSonnetModel()) ?? 'Sonnet'
  return `${sonnet} · Efficient for routine tasks`
}

export function renderDefaultModelSetting(
  setting: ModelName | ModelAlias,
): string {
  // densable IGr(e): version-agnostic (defaults move; do not pin 4.7/5)
  if (setting === 'opusplan') {
    return 'Opus in plan mode, else Sonnet'
  }
  return renderModelName(parseUserSpecifiedModel(setting))
}

/**
 * densable bGr(e,t) pricing suffix for Opus picker rows.
 * @param fastMode densable e — show fast column / lightning
 * @param model densable t — row model id for GHt(QO(t)); omit → Opus 5 (u7n when fast)
 */
export function getOpusPricingSuffix(
  fastMode: boolean,
  model?: string,
): string {
  if (getAPIProvider() !== 'firstParty') return ''
  const pricing = formatModelPricing(getOpus46CostTier(fastMode, model))
  const fastModeIndicator = fastMode ? ` (${LIGHTNING_BOLT})` : ''
  return ` ·${fastModeIndicator} ${pricing}`
}

export function isOpus1mMergeEnabled(): boolean {
  if (
    is1mContextDisabled() ||
    isProSubscriber() ||
    getAPIProvider() !== 'firstParty' ||
    !isFirstPartyAnthropicBaseUrl()
  ) {
    return false
  }
  // Fail closed when a subscriber's subscription type is unknown. The VS Code
  // config-loading subprocess can have OAuth tokens with valid scopes but no
  // subscriptionType field (stale or partial refresh). Without this guard,
  // isProSubscriber() returns false for such users and the merge leaks
  // opus[1m] into the model dropdown — the API then rejects it with a
  // misleading "rate limit reached" error.
  if (isClaudeAISubscriber() && getSubscriptionType() === null) {
    return false
  }
  return true
}

export function renderModelSetting(setting: ModelName | ModelAlias): string {
  if (setting === 'opusplan') {
    return 'Opus Plan'
  }
  if (isModelAlias(setting)) {
    return capitalize(setting)
  }
  return renderModelName(setting)
}

// @[MODEL LAUNCH]: Add display name cases for the new model (base + [1m] variant if applicable).
/**
 * Returns a human-readable display name for known public models, or null
 * if the model is not recognized as a public model.
 */
export function getPublicModelDisplayName(model: ModelName): string | null {
  switch (model) {
    case getModelStrings().opus56:
    case getModelStrings().opus56 + '[1m]':
      return 'Opus 5.6'
    case getModelStrings().opus55:
    case getModelStrings().opus55 + '[1m]':
      return 'Opus 5.5'
    case getModelStrings().opus5:
    case getModelStrings().opus5 + '[1m]':
      return 'Opus 5'
    case getModelStrings().opus48:
    case getModelStrings().opus48 + '[1m]':
      return 'Opus 4.8'
    case getModelStrings().opus47:
    case getModelStrings().opus47 + '[1m]':
      return 'Opus 4.7'
    case getModelStrings().opus46:
      return 'Opus 4.6'
    case getModelStrings().opus46 + '[1m]':
      return 'Opus 4.6 (1M context)'
    case getModelStrings().opus45:
      return 'Opus 4.5'
    case getModelStrings().opus41:
      return 'Opus 4.1'
    case getModelStrings().opus40:
      return 'Opus 4'
    case getModelStrings().sonnet56:
    case getModelStrings().sonnet56 + '[1m]':
      return 'Sonnet 5.6'
    case getModelStrings().sonnet55:
    case getModelStrings().sonnet55 + '[1m]':
      return 'Sonnet 5.5'
    case getModelStrings().sonnet5:
    case getModelStrings().sonnet5 + '[1m]':
      return 'Sonnet 5'
    case getModelStrings().sonnet46 + '[1m]':
      return 'Sonnet 4.6 (1M context)'
    case getModelStrings().sonnet46:
      return 'Sonnet 4.6'
    case getModelStrings().sonnet45 + '[1m]':
      return 'Sonnet 4.5 (1M context)'
    case getModelStrings().sonnet45:
      return 'Sonnet 4.5'
    case getModelStrings().sonnet40:
      return 'Sonnet 4'
    case getModelStrings().sonnet40 + '[1m]':
      return 'Sonnet 4 (1M context)'
    case getModelStrings().sonnet37:
      return 'Sonnet 3.7'
    case getModelStrings().sonnet35:
      return 'Sonnet 3.5'
    case getModelStrings().haiku55:
    case getModelStrings().haiku55 + '[1m]':
      return 'Haiku 5.5'
    case getModelStrings().haiku45:
      return 'Haiku 4.5'
    case getModelStrings().haiku35:
      return 'Haiku 3.5'
    case getModelStrings().fable52:
    case getModelStrings().fable52 + '[1m]':
      return 'Fable 5.2'
    case getModelStrings().fable51:
    case getModelStrings().fable51 + '[1m]':
      return 'Fable 5.1'
    case getModelStrings().fable5:
    case getModelStrings().fable5 + '[1m]':
      return 'Fable 5'
    default:
      return null
  }
}

function maskModelCodename(baseName: string): string {
  // Mask only the first dash-separated segment (the codename), preserve the rest
  // e.g. capybara-v2-fast → cap*****-v2-fast
  const [codename = '', ...rest] = baseName.split('-')
  const masked =
    codename.slice(0, 3) + '*'.repeat(Math.max(0, codename.length - 3))
  return [masked, ...rest].join('-')
}

/**
 * densable $o/Jb path: `[1m]` on the source id must survive display.
 * Catalog marketing "(1M context)" is not a substitute for the suffix.
 */
function keep1mSuffix(display: string, source: string): string {
  if (
    !/\[1m\]/i.test(source) ||
    /\[1m\]/i.test(display) ||
    !modelSupports1mSuffixEffect(source)
  ) {
    return display
  }
  return `${display.replace(/\s*\((?:with )?1M context\)/gi, '').trim()}[1m]`
}

export function renderModelName(model: ModelName): string {
  const publicName = getPublicModelDisplayName(model)
  if (publicName) {
    return keep1mSuffix(publicName, model)
  }
  if (process.env.USER_TYPE === 'ant') {
    const resolved = parseUserSpecifiedModel(model)
    const antModel = resolveAntModel(model)
    if (antModel) {
      const baseName = antModel.model.replace(/\[1m\]$/i, '')
      const masked = maskModelCodename(baseName)
      const suffix = has1mContext(resolved) || has1mContext(model) ? '[1m]' : ''
      return masked + suffix
    }
    if (resolved !== model) {
      return keep1mSuffix(`${model} (${resolved})`, model)
    }
    return keep1mSuffix(resolved, model)
  }
  return keep1mSuffix(model, model)
}

/**
 * Returns a safe author name for public display (e.g., in git commit trailers).
 * Returns "Claude {ModelName}" for publicly known models, or "Claude ({model})"
 * for unknown/internal models so the exact model name is preserved.
 *
 * @param model The full model name
 * @returns "Claude {ModelName}" for public models, or "Claude ({model})" for non-public models
 */
export function getPublicModelName(model: ModelName): string {
  const publicName = getPublicModelDisplayName(model)
  if (publicName) {
    return `Claude ${publicName}`
  }
  return `Claude (${model})`
}

/**
 * Resolves a skill's `model:` frontmatter against the current model, carrying
 * the `[1m]` suffix over when the target family supports it.
 *
 * A skill author writing `model: opus` means "use opus-class reasoning" — not
 * "downgrade to 200K". If the user is on opus[1m] at 230K tokens and invokes a
 * skill with `model: opus`, passing the bare alias through drops the effective
 * context window from 1M to 200K, which trips autocompact at 23% apparent usage
 * and surfaces "Context limit reached" even though nothing overflowed.
 *
 * We only carry [1m] when the target actually supports it (sonnet/opus). A skill
 * with `model: haiku` on a 1M session still downgrades — haiku has no 1M variant,
 * so the autocompact that follows is correct. Skills that already specify [1m]
 * are left untouched.
 */
export function resolveSkillModelOverride(
  skillModel: string,
  currentModel: string,
): string {
  if (has1mContext(skillModel) || !has1mContext(currentModel)) {
    return skillModel
  }
  // modelSupports1M matches on canonical IDs ('claude-opus-4-6', 'claude-sonnet-4');
  // a bare 'opus' alias falls through getCanonicalName unmatched. Resolve first.
  if (modelSupports1M(parseUserSpecifiedModel(skillModel))) {
    return skillModel + '[1m]'
  }
  return skillModel
}

export function modelDisplayString(model: ModelSetting): string {
  if (model === null) {
    if (process.env.USER_TYPE === 'ant') {
      return `Default for Ants (${renderDefaultModelSetting(getDefaultMainLoopModelSetting())})`
    } else if (isClaudeAISubscriber()) {
      return `Default (${getClaudeAiUserDefaultModelDescription()})`
    }
    return `Default (${getDefaultMainLoopModel()})`
  }
  const resolvedModel = parseUserSpecifiedModel(model)
  const display =
    model === resolvedModel ? resolvedModel : `${model} (${resolvedModel})`
  return keep1mSuffix(display, model)
}

// @[MODEL LAUNCH]: Add a marketing name mapping for the new model below.
export function getMarketingNameForModel(modelId: string): string | undefined {
  // densable 2.1.243 `gP` — curated modelPicker label wins over built-in names.
  const curatedLabel = getModelPickerLabel(modelId)
  if (curatedLabel !== undefined) {
    return curatedLabel
  }

  if (getAPIProvider() === 'foundry') {
    // deployment ID is user-defined in Foundry, so it may have no relation to the actual model
    return undefined
  }

  const has1m = modelId.toLowerCase().includes('[1m]')
  const canonical = getCanonicalName(modelId)

  // Official 2.1.354 catalog display_name; gx 1M set includes opus-5 / 5-5 / 5-6
  if (canonical.includes('claude-opus-5-6')) {
    return has1m ? 'Opus 5.6 (1M context)' : 'Opus 5.6'
  }
  if (canonical.includes('claude-opus-5-5')) {
    return has1m ? 'Opus 5.5 (1M context)' : 'Opus 5.5'
  }
  // densable 2.1.219: Opus 5 marketing; merged 1M row is "Opus (1M context)"
  if (canonical.includes('claude-opus-5')) {
    return has1m ? 'Opus (1M context)' : 'Opus 5'
  }
  if (canonical.includes('claude-opus-4-8')) {
    return has1m ? 'Opus 4.8 (with 1M context)' : 'Opus 4.8'
  }
  if (canonical.includes('claude-opus-4-7')) {
    return has1m ? 'Opus 4.7 (with 1M context)' : 'Opus 4.7'
  }
  if (canonical.includes('claude-opus-4-6')) {
    return has1m ? 'Opus 4.6 (with 1M context)' : 'Opus 4.6'
  }
  if (canonical.includes('claude-opus-4-5')) {
    return 'Opus 4.5'
  }
  if (canonical.includes('claude-opus-4-1')) {
    return 'Opus 4.1'
  }
  if (canonical.includes('claude-opus-4')) {
    return 'Opus 4'
  }
  if (canonical.includes('claude-sonnet-5-6')) {
    return has1m ? 'Sonnet 5.6 (1M context)' : 'Sonnet 5.6'
  }
  if (canonical.includes('claude-sonnet-5-5')) {
    return has1m ? 'Sonnet 5.5 (1M context)' : 'Sonnet 5.5'
  }
  if (canonical.includes('claude-sonnet-5')) {
    return has1m ? 'Sonnet 5 (with 1M context)' : 'Sonnet 5'
  }
  if (canonical.includes('claude-sonnet-4-6')) {
    return has1m ? 'Sonnet 4.6 (with 1M context)' : 'Sonnet 4.6'
  }
  if (canonical.includes('claude-sonnet-4-5')) {
    return has1m ? 'Sonnet 4.5 (with 1M context)' : 'Sonnet 4.5'
  }
  if (canonical.includes('claude-sonnet-4')) {
    return has1m ? 'Sonnet 4 (with 1M context)' : 'Sonnet 4'
  }
  if (canonical.includes('claude-3-7-sonnet')) {
    return 'Claude 3.7 Sonnet'
  }
  if (canonical.includes('claude-3-5-sonnet')) {
    return 'Claude 3.5 Sonnet'
  }
  if (canonical.includes('claude-haiku-5-5')) {
    return has1m ? 'Haiku 5.5 (1M context)' : 'Haiku 5.5'
  }
  if (canonical.includes('claude-haiku-4-5')) {
    return 'Haiku 4.5'
  }
  if (canonical.includes('claude-3-5-haiku')) {
    return 'Claude 3.5 Haiku'
  }
  if (canonical.includes('claude-fable-5-2')) {
    return has1m ? 'Fable 5.2 (with 1M context)' : 'Fable 5.2'
  }
  if (canonical.includes('claude-fable-5-1')) {
    return has1m ? 'Fable 5.1 (with 1M context)' : 'Fable 5.1'
  }
  if (canonical.includes('claude-fable-5')) {
    return has1m ? 'Fable 5 (with 1M context)' : 'Fable 5'
  }

  return undefined
}

export function normalizeModelStringForAPI(model: string): string {
  return model.replace(/\[(1|2)m\]/gi, '')
}

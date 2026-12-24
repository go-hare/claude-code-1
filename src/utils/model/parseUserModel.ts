/**
 * Lower-layer model alias resolution & family default helpers extracted from
 * `src/utils/model/model.ts` so `src/utils/model/modelAllowlist.ts` statically
 * imports `parseUserSpecifiedModel` and `getDefault*Model` with zero
 * `require('./model.js')` cycles.
 */
import { getMainLoopModelOverride } from '../../bootstrap/state.js'
import { has1mContext } from '../context1m.js'
import { isEnvTruthy } from '../envUtils.js'
import { getSettings_DEPRECATED } from '../settings/settings.js'
import { isModelAlias, type ModelAlias } from './aliases.js'
import { resolveAntModel } from './antModels.js'
import { firstPartyNameToCanonical } from './canonicalName.js'
import { resolveCatalogFamilyModelString } from './catalogFamilyDefault.js'
import {
  CHATGPT_CODEX_DEFAULT_MODEL,
  CHATGPT_CODEX_FAST_MODEL,
  isChatGPTAuthMode,
} from './chatgptModels.js'
import { DENSABLE_EHL_CATALOG } from './densableEhlCatalog.219.js'
import {
  GEMINI_DEFAULT_HAIKU_MODEL,
  GEMINI_DEFAULT_OPUS_MODEL,
  GEMINI_DEFAULT_SONNET_MODEL,
} from './geminiModels.js'
import { getModelStrings } from './modelStrings.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
  isFirstPartyProviderWithFirstPartyBase,
} from './providers.js'

export type ModelShortName = string
export type ModelName = string
export type ModelSetting = ModelName | ModelAlias | null

type ModelAllowlistCheck = (model: string) => boolean
type UserSpecifiedModelSettingGetter = () => ModelSetting | undefined

let modelAllowlistCheck: ModelAllowlistCheck | undefined
let userSpecifiedModelSettingGetter: UserSpecifiedModelSettingGetter | undefined

/**
 * Registers `isModelAllowed` from `src/utils/model/modelAllowlist.ts` so
 * `getBestModel()` checks allowlist eligibility without creating a static cycle.
 */
export function registerModelAllowlistCheck(
  check: ModelAllowlistCheck | undefined,
): void {
  modelAllowlistCheck = check
}

/**
 * Registers `getUserSpecifiedModelSetting` from `src/utils/model/model.ts` so
 * custom-host family remapping uses the full override/org-default/allowlist
 * resolution without creating a static cycle.
 */
export function registerUserSpecifiedModelSettingGetter(
  getter: UserSpecifiedModelSettingGetter | undefined,
): void {
  userSpecifiedModelSettingGetter = getter
}

function getEffectiveUserSpecifiedModelSetting(): ModelSetting | undefined {
  if (userSpecifiedModelSettingGetter) {
    return userSpecifiedModelSettingGetter()
  }
  let specified: ModelSetting | undefined
  const modelOverride = getMainLoopModelOverride()
  if (modelOverride !== undefined) {
    specified = modelOverride
  } else if (process.env.ANTHROPIC_MODEL) {
    specified = process.env.ANTHROPIC_MODEL
  } else {
    try {
      const {
        shouldOrgDefaultOverrideUserSelection,
        resolveOrgDefaultSetting,
      } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./orgDefaultModel.js') as typeof import('./orgDefaultModel.js')
      if (shouldOrgDefaultOverrideUserSelection()) {
        const orgDefault = resolveOrgDefaultSetting()
        if (orgDefault) {
          specified = orgDefault
        }
      }
    } catch {
      // Cannot verify org-default overrides before model.ts/orgDefaultModel.ts
      // is available — fail closed rather than silently bypassing org overrides.
      return undefined
    }
    if (specified === undefined) {
      specified = (getSettings_DEPRECATED() || {}).model || undefined
    }
  }
  if (specified) {
    if (!modelAllowlistCheck || !modelAllowlistCheck(specified)) {
      return undefined
    }
  }
  return specified
}

export function getBestModel(): ModelName {
  // Official 2.1.328 kj() / $C(): respect catalog.best (currently 'opus' -> opus55).
  const bestFamily: string = DENSABLE_EHL_CATALOG.best
  if (bestFamily === 'fable') {
    const fable = getDefaultFableModel()
    // Fail closed when modelAllowlistCheck is unregistered so early callers
    // cannot bypass availableModels / deniedModels policy.
    if (modelAllowlistCheck?.(fable)) {
      return fable
    }
  }
  return getDefaultOpusModel()
}

/**
 * Resolve the provider's primary model from its env var (e.g. OPENAI_MODEL).
 * Returns undefined for providers that don't have a primary-model env var
 * (Bedrock, Vertex, Foundry, firstParty).
 */
function getProviderPrimaryModel(): ModelName | undefined {
  const provider = getAPIProvider()
  if (provider === 'openai') return process.env.OPENAI_MODEL
  if (provider === 'gemini') return process.env.GEMINI_MODEL
  if (provider === 'grok') return process.env.GROK_MODEL
  return undefined
}

const CLAUDE_FAMILY_ALIASES = new Set([
  'haiku',
  'sonnet',
  'opus',
  'opusplan',
  'fable',
])

/** Claude catalog / alias ids written as leftover proxy special markers. */
function isClaudeFamilySpecialId(model: string): boolean {
  const raw = model
    .trim()
    .toLowerCase()
    .replace(/\[1m\]$/i, '')
  return CLAUDE_FAMILY_ALIASES.has(raw) || raw.startsWith('claude-')
}

let resolvingCustomHostFamily = false

/**
 * Leftover custom-host remap. Official first-party keeps Claude family
 * ids. Anthropic-compatible proxies often write ANTHROPIC_DEFAULT_*_MODEL
 * as Claude special ids while settings.model / ANTHROPIC_MODEL is the
 * real upstream id (e.g. grok-4.6). Title and other Haiku side queries
 * that honor the special id 404 and the tab stays "Claude Code".
 */
function resolveCustomHostFamilyModel(
  familyEnvModel: string,
): ModelName | undefined {
  if (resolvingCustomHostFamily) return undefined
  if (isFirstPartyAnthropicBaseUrl()) return undefined
  if (!isClaudeFamilySpecialId(familyEnvModel)) return undefined
  resolvingCustomHostFamily = true
  try {
    const specified = getEffectiveUserSpecifiedModelSetting()
    if (specified == null) return undefined
    if (isClaudeFamilySpecialId(String(specified))) return undefined
    return parseUserSpecifiedModel(specified)
  } finally {
    resolvingCustomHostFamily = false
  }
}

// @[MODEL LAUNCH]: Update the default Opus model (3P providers may lag so keep defaults unchanged).
export function getDefaultOpusModel(): ModelName {
  const provider = getAPIProvider()
  if (provider === 'openai' && isChatGPTAuthMode()) {
    return CHATGPT_CODEX_DEFAULT_MODEL
  }
  // For OpenAI provider, check OPENAI_DEFAULT_OPUS_MODEL first
  if (provider === 'openai' && process.env.OPENAI_DEFAULT_OPUS_MODEL) {
    return process.env.OPENAI_DEFAULT_OPUS_MODEL
  }
  // For Gemini provider, resolve via GEMINI_MODEL -> GEMINI_DEFAULT_OPUS_MODEL -> gemini-4-argon
  if (provider === 'gemini') {
    return (
      process.env.GEMINI_MODEL ||
      process.env.GEMINI_DEFAULT_OPUS_MODEL ||
      GEMINI_DEFAULT_OPUS_MODEL
    )
  }
  // Anthropic-specific override (for first-party and other 3P providers)
  const envOpus = process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
  if (envOpus) {
    const resolved = resolveCustomHostFamilyModel(envOpus)
    if (resolved) return resolved
    return envOpus
  }
  // 3P providers: if user set a primary model (e.g. OPENAI_MODEL=glm-5.1),
  // fall back to it instead of a hardcoded Anthropic model. This prevents
  // sideQuery / background tasks from sending requests to Anthropic's API
  // when the user configured a third-party provider.
  const primaryModel = getProviderPrimaryModel()
  if (primaryModel) return primaryModel
  // Official 2.1.354: resolve per-provider catalog alias target (e.g. 1P/Bedrock/Vertex/Foundry → opus-5-6, Mantle/Gateway → opus-5-5).
  const strings = getModelStrings()
  return (
    resolveCatalogFamilyModelString('opus', strings, provider) ?? strings.opus56
  )
}

// @[MODEL LAUNCH]: Update the default Sonnet model (3P providers may lag so keep defaults unchanged).
export function getDefaultSonnetModel(): ModelName {
  const provider = getAPIProvider()
  if (provider === 'openai' && isChatGPTAuthMode()) {
    return CHATGPT_CODEX_DEFAULT_MODEL
  }
  // For OpenAI provider, check OPENAI_DEFAULT_SONNET_MODEL first
  if (provider === 'openai' && process.env.OPENAI_DEFAULT_SONNET_MODEL) {
    return process.env.OPENAI_DEFAULT_SONNET_MODEL
  }
  // For Gemini provider, resolve via GEMINI_MODEL -> GEMINI_DEFAULT_SONNET_MODEL -> gemini-3.8-flash
  if (provider === 'gemini') {
    return (
      process.env.GEMINI_MODEL ||
      process.env.GEMINI_DEFAULT_SONNET_MODEL ||
      GEMINI_DEFAULT_SONNET_MODEL
    )
  }
  // Anthropic-specific override (for first-party and other 3P providers)
  const envSonnet = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
  if (envSonnet) {
    const resolved = resolveCustomHostFamilyModel(envSonnet)
    if (resolved) return resolved
    return envSonnet
  }
  // 3P providers: fall back to user's primary model instead of a hardcoded
  // Anthropic model name. Prevents background API calls from being routed to
  // Anthropic when the user configured a third-party endpoint.
  const primaryModel = getProviderPrimaryModel()
  if (primaryModel) return primaryModel
  // Official 2.1.354: resolve per-provider sonnet alias:
  //   firstParty/bedrock/vertex/foundry/anthropicAws/anthropicGoogleCloud → sonnet56,
  //   mantle/gateway → sonnet55.
  const strings = getModelStrings()
  return (
    resolveCatalogFamilyModelString('sonnet', strings, provider) ??
    strings.sonnet56
  )
}

// @[MODEL LAUNCH]: Update the default Haiku model (3P providers may lag so keep defaults unchanged).
export function getDefaultHaikuModel(): ModelName {
  const provider = getAPIProvider()
  if (provider === 'openai' && isChatGPTAuthMode()) {
    return CHATGPT_CODEX_FAST_MODEL
  }
  // For OpenAI provider, check OPENAI_DEFAULT_HAIKU_MODEL first
  if (provider === 'openai' && process.env.OPENAI_DEFAULT_HAIKU_MODEL) {
    return process.env.OPENAI_DEFAULT_HAIKU_MODEL
  }
  // For Gemini provider, resolve via GEMINI_SMALL_FAST_MODEL -> GEMINI_DEFAULT_HAIKU_MODEL -> gemini-3.8-flash
  if (provider === 'gemini') {
    return (
      process.env.GEMINI_SMALL_FAST_MODEL ||
      process.env.GEMINI_DEFAULT_HAIKU_MODEL ||
      GEMINI_DEFAULT_HAIKU_MODEL
    )
  }
  // Anthropic-specific override (for first-party and other 3P providers)
  const envHaiku = process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
  if (envHaiku) {
    const resolved = resolveCustomHostFamilyModel(envHaiku)
    if (resolved) return resolved
    return envHaiku
  }
  // 3P providers: fall back to user's primary model instead of a hardcoded
  // Anthropic model name.
  const primaryModel = getProviderPrimaryModel()
  if (primaryModel) return primaryModel

  // Custom Anthropic-compatible host (not api.anthropic.com): Haiku IDs
  // usually 404. Title / side queries must use the model the user actually
  // configured — official auto-title works because it always has Haiku.
  if (!resolvingCustomHostFamily && !isFirstPartyAnthropicBaseUrl()) {
    resolvingCustomHostFamily = true
    try {
      const specified = getEffectiveUserSpecifiedModelSetting()
      if (specified) return parseUserSpecifiedModel(specified)
    } finally {
      resolvingCustomHostFamily = false
    }
  }

  // Official 2.1.293 #285: Haiku 5.5 is the default Haiku on first-party API;
  // 3P providers (Bedrock, Vertex, Foundry, Mantle, Gateway, etc.) keep Haiku 4.5.
  if (provider !== 'firstParty') {
    return getModelStrings().haiku45
  }
  return getModelStrings().haiku55
}

/**
 * Official XNn / Ema — default Fable family model.
 *   env ANTHROPIC_DEFAULT_FABLE_MODEL ?? Ema()
 *   Ema: SZo("fable", zv()) ?? zv().fable51; UV strips `[1m]` (tle)
 *   Gateway catalog alias still pins fable-5 (283 WC / aliases.per_provider).
 */
export function getDefaultFableModel(): ModelName {
  const resolved =
    process.env.ANTHROPIC_DEFAULT_FABLE_MODEL ?? getBuiltinDefaultFableModel()
  return isFirstPartyProviderWithFirstPartyBase()
    ? resolved.replace(/\[1m\]/gi, '')
    : resolved
}

/** Official Fu — SZo("fable") ?? modelStrings.fable52 (#1845); UV strips `[1m]`. */
function getBuiltinDefaultFableModel(): ModelName {
  const strings = getModelStrings()
  const fromCatalog = resolveCatalogFamilyModelString(
    'fable',
    strings,
    getAPIProvider(),
  )
  const builtin = fromCatalog ?? strings.fable52
  return isFirstPartyProviderWithFirstPartyBase()
    ? builtin.replace(/\[1m\]/gi, '')
    : builtin
}

/**
 * Models for which a `[1m]` suffix has no effect on context window
 * (either native 1M or 200k-only without 1M beta support).
 */
const MODELS_WITHOUT_1M_SUFFIX_EFFECT = new Set([
  'claude-opus-4-7',
  'claude-opus-4-8',
  'claude-opus-5',
  'claude-opus-5-5',
  'claude-opus-5-6',
  'claude-sonnet-5',
  'claude-sonnet-5-5',
  'claude-sonnet-5-6',
  'claude-fable-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
  'claude-haiku-4-5',
  'claude-haiku-5-5',
  'claude-opus-4-0',
  'claude-opus-4-1',
  'claude-opus-4-5',
  'claude-3-7-sonnet',
  'claude-3-5-sonnet',
  'claude-3-5-haiku',
  'claude-3-opus',
  'claude-3-sonnet',
  'claude-3-haiku',
])

export function modelSupports1mSuffixEffect(model: string): boolean {
  const base = model.replace(/(\[1m\])+$/i, '').trim()
  const canonical = firstPartyNameToCanonical(base)
  return !MODELS_WITHOUT_1M_SUFFIX_EFFECT.has(canonical)
}

export function with1mSuffix(model: string): string {
  return model.replace(/(\[1m\])+$/i, '') + '[1m]'
}

const LEGACY_OPUS_FIRSTPARTY = [
  'claude-opus-4-20250514',
  'claude-opus-4-1-20250805',
  'claude-opus-4-0',
  'claude-opus-4-1',
]

function isLegacyOpusFirstParty(model: string): boolean {
  return LEGACY_OPUS_FIRSTPARTY.includes(model)
}

/**
 * Opt-out for the legacy Opus 4.0/4.1 → current Opus remap.
 */
export function isLegacyModelRemapEnabled(): boolean {
  return !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP)
}

/**
 * Returns a full model name for use in this session, possibly after resolving
 * a model alias.
 *
 * This function intentionally does not support version numbers to align with
 * the model switcher.
 *
 * Supports [1m] suffix on any model alias (e.g., haiku[1m], sonnet[1m]) to enable
 * 1M context window without requiring each variant to be in MODEL_ALIASES.
 *
 * @param modelInput The model alias or name provided by the user.
 */
export function parseUserSpecifiedModel(
  modelInput: ModelName | ModelAlias,
): ModelName {
  const modelInputTrimmed = modelInput.trim()
  const normalizedModel = modelInputTrimmed.toLowerCase()

  const has1mTag = has1mContext(normalizedModel)
  const has1mSuffix = /(\[1m\])+$/i.test(normalizedModel)
  const modelString = has1mSuffix
    ? normalizedModel.replace(/(\[1m\])+$/i, '').trim()
    : normalizedModel

  if (isModelAlias(modelString)) {
    switch (modelString) {
      case 'fable': {
        // Official: XNn() + (n && !UV() && !H0(i) ? "[1m]" : "")
        const resolved = getDefaultFableModel()
        const append1m =
          has1mTag &&
          !isFirstPartyProviderWithFirstPartyBase() &&
          !has1mContext(resolved)
        return resolved + (append1m ? '[1m]' : '')
      }
      case 'opusplan': {
        const resolved = getDefaultSonnetModel()
        return has1mTag && modelSupports1mSuffixEffect(resolved)
          ? with1mSuffix(resolved)
          : resolved // Sonnet is default, Opus in plan mode
      }
      case 'sonnet': {
        const resolved = getDefaultSonnetModel()
        return has1mTag && modelSupports1mSuffixEffect(resolved)
          ? with1mSuffix(resolved)
          : resolved
      }
      case 'haiku': {
        const resolved = getDefaultHaikuModel()
        return has1mTag && modelSupports1mSuffixEffect(resolved)
          ? with1mSuffix(resolved)
          : resolved
      }
      case 'opus': {
        const resolved = getDefaultOpusModel()
        return has1mTag && modelSupports1mSuffixEffect(resolved)
          ? with1mSuffix(resolved)
          : resolved
      }
      case 'best':
        return getBestModel()
      default:
    }
  }

  // Opus 4/4.1 are no longer available on the first-party API (same as
  // Claude.ai) — silently remap to the current Opus default. The 'opus'
  // alias resolves to the current default Opus (4.7), so the only users
  // on these explicit strings pinned them in settings/env/--model/SDK
  // before 4.5 launched. 3P providers may not yet have 4.6/4.7 capacity,
  // so pass through unchanged.
  if (
    getAPIProvider() === 'firstParty' &&
    isLegacyOpusFirstParty(modelString) &&
    isLegacyModelRemapEnabled()
  ) {
    return has1mTag
      ? with1mSuffix(getDefaultOpusModel())
      : getDefaultOpusModel()
  }

  if (process.env.USER_TYPE === 'ant') {
    const has1mAntTag = has1mContext(normalizedModel)
    const baseAntModel = normalizedModel.replace(/(\[1m\])+$/i, '').trim()

    const antModel = resolveAntModel(baseAntModel)
    if (antModel) {
      const suffix = has1mAntTag ? '[1m]' : ''
      return antModel.model + suffix
    }

    // Fall through to the alias string if we cannot load the config. The API calls
    // will fail with this string, but we should hear about it through feedback and
    // can tell the user to restart/wait for flag cache refresh to get the latest values.
  }

  // Preserve original case for custom model names (e.g., Azure Foundry deployment IDs)
  // Only strip [1m] suffix if present, maintaining case of the base model
  if (has1mTag) {
    return modelInputTrimmed.replace(/(\[1m\])+$/i, '').trim() + '[1m]'
  }
  return modelInputTrimmed
}

// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import { getInitialMainLoopModel } from '../../bootstrap/state.js'
import {
  isClaudeAISubscriber,
  isMaxSubscriber,
  isTeamPremiumSubscriber,
} from '../auth.js'
import { getModelStrings } from './modelStrings.js'
import { getAntModels } from './antModels.js'
import {
  COST_TIER_2_10,
  COST_TIER_3_15,
  COST_HAIKU_35,
  COST_HAIKU_45,
  formatModelPricing,
} from '../modelCost.js'
import { getModelPickerSetting } from './modelPickerSetting.js'
import {
  getInitialSettings,
  getSettings_DEPRECATED,
} from '../settings/settings.js'
import { checkOpus1mAccess, checkSonnet1mAccess } from './check1mAccess.js'
import { getAPIProvider, isFirstPartyAnthropicBaseUrl } from './providers.js'
import { ALL_MODEL_CONFIGS } from './configs.js'
import { isModelDenied } from './entitlementOverlay.js'
import { isModelRetired } from './deprecation.js'
import { FABLE_SLOGAN } from './fablePicker.js'
import { isModelAllowed } from './modelAllowlist.js'
import {
  getGatewayModelsCachePath,
  parseGatewayModelOptionsFromCache,
} from '../residualMoreEnvGates.js'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { readFileSync } from 'node:fs'
import {
  getCanonicalName,
  getClaudeAiUserDefaultModelDescription,
  getDefaultSonnetModel,
  getDefaultOpusModel,
  getDefaultHaikuModel,
  getDefaultFableModel,
  getDefaultMainLoopModelSetting,
  getMarketingNameForModel,
  getUserSpecifiedModelSetting,
  isOpus1mMergeEnabled,
  getOpusPricingSuffix,
  parseUserSpecifiedModel,
  renderDefaultModelSetting,
  type ModelSetting,
} from './model.js'
import { isModelAlias } from './aliases.js'
import { applyFableCreditsLabel } from './fableCreditsLabel.js'
import {
  applyPinnedFablePickerValue,
  getFable5Option,
  insertFablePickerOption,
  isFablePickerInsertValue,
  isSameFablePickerRow,
  maybeInsertFablePickerRow,
} from './fablePicker.js'
import { DRAWS_FROM_USAGE_CREDITS_SUFFIX } from '../extraUsage.js'
import { has1mContext } from '../context.js'
import { getGlobalConfig } from '../config.js'
import {
  CHATGPT_CODEX_DEFAULT_MODEL,
  CHATGPT_CODEX_MODEL_OPTIONS,
  isChatGPTAuthMode,
} from './chatgptModels.js'
import { GROK_MODEL_OPTIONS } from './grokModels.js'
import { GEMINI_MODEL_OPTIONS } from './geminiModels.js'

// @[MODEL LAUNCH]: Update all the available and default model option strings below.

export type ModelOption = {
  value: ModelSetting
  label: string
  description: string
  descriptionForModel?: string
  disabled?: boolean
}

export function getDefaultOptionForUser(fastMode = false): ModelOption {
  if (getAPIProvider() === 'gemini') {
    const currentModel = renderDefaultModelSetting(
      getDefaultMainLoopModelSetting(),
    )
    return {
      value: null,
      label: 'Default (recommended)',
      description: `Use the default Gemini model (currently ${currentModel})`,
      descriptionForModel: `Default Gemini model (currently ${currentModel})`,
    }
  }
  // densable idt/aRn: org → env (ANTHROPIC_DEFAULT_MODEL) → tier badge.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const {
    resolveOrgDefaultSetting,
    resolveAnthropicDefaultModelEnv,
    getDefaultModelAttributionBadge,
  } = require('./orgDefaultModel.js') as typeof import('./orgDefaultModel.js')
  const orgDefault = resolveOrgDefaultSetting()
  const envDefault = !orgDefault ? resolveAnthropicDefaultModelEnv() : null
  const attributionBadge = orgDefault
    ? getDefaultModelAttributionBadge('org')
    : envDefault
      ? getDefaultModelAttributionBadge('env')
      : ''

  if (process.env.USER_TYPE === 'ant') {
    const currentModel = renderDefaultModelSetting(
      getDefaultMainLoopModelSetting(),
    )
    return {
      value: null,
      label: 'Default (recommended)',
      description: `Use the default model for Ants (currently ${currentModel})${attributionBadge}`,
      descriptionForModel: `Default model (currently ${currentModel})`,
    }
  }

  // Subscribers
  if (isClaudeAISubscriber()) {
    // When org/env default is set, show the resolved model name + badge
    // instead of the generic tier marketing string (official N1n org/env arm).
    if (orgDefault) {
      return {
        value: null,
        label: 'Default (recommended)',
        description: `${renderDefaultModelSetting(orgDefault)}${attributionBadge}`,
      }
    }
    if (envDefault) {
      return {
        value: null,
        label: 'Default (recommended)',
        description: `${renderDefaultModelSetting(envDefault)}${attributionBadge}`,
      }
    }
    return {
      value: null,
      label: 'Default (recommended)',
      description: getClaudeAiUserDefaultModelDescription(fastMode),
    }
  }

  // PAYG
  const is3P = getAPIProvider() !== 'firstParty'
  return {
    value: null,
    label: is3P ? 'Default' : 'Default (recommended)',
    description: `Use the default model (currently ${renderDefaultModelSetting(getDefaultMainLoopModelSetting())})${is3P ? '' : ` · ${formatModelPricing(COST_TIER_3_15)}`}${attributionBadge}`,
  }
}

function getCustomSonnetOption(): ModelOption | undefined {
  const is3P = getAPIProvider() !== 'firstParty'
  const provider = getAPIProvider()
  // Use provider-specific DEFAULT_SONNET_MODEL
  const customSonnetModel =
    provider === 'openai'
      ? process.env.OPENAI_DEFAULT_SONNET_MODEL
      : provider === 'gemini'
        ? process.env.GEMINI_DEFAULT_SONNET_MODEL
        : process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
  // When a 3P user has a custom sonnet model string, show it directly
  if (is3P && customSonnetModel) {
    const is1m = has1mContext(customSonnetModel)
    // Use appropriate NAME/DESCRIPTION env vars based on provider
    const nameEnv =
      provider === 'openai'
        ? process.env.OPENAI_DEFAULT_SONNET_MODEL_NAME
        : provider === 'gemini'
          ? process.env.GEMINI_DEFAULT_SONNET_MODEL_NAME
          : process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_NAME
    const descEnv =
      provider === 'openai'
        ? process.env.OPENAI_DEFAULT_SONNET_MODEL_DESCRIPTION
        : provider === 'gemini'
          ? process.env.GEMINI_DEFAULT_SONNET_MODEL_DESCRIPTION
          : process.env.ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION
    return {
      value: 'sonnet',
      label: nameEnv ?? customSonnetModel,
      description:
        descEnv ?? `Custom Sonnet model${is1m ? ' (1M context)' : ''}`,
      descriptionForModel: `${descEnv ?? `Custom Sonnet model${is1m ? ' with 1M context' : ''}`} (${customSonnetModel})`,
    }
  }
}

// @[MODEL LAUNCH]: Update or add model option functions (getSonnetXXOption, getOpusXXOption, etc.)
// with the new model's label and description. These appear in the /model picker.
function getSonnet56Option(): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  // When the default sonnet alias already resolves to Sonnet 5.6, use the alias.
  const defaultIsSonnet56 =
    !is3P && getCanonicalName(getDefaultSonnetModel()) === 'claude-sonnet-5-6'
  return {
    value: is3P
      ? getModelStrings().sonnet56
      : defaultIsSonnet56
        ? 'sonnet'
        : getModelStrings().sonnet56,
    label: 'Sonnet',
    description: `Sonnet 5.6 · Most efficient for simpler tasks${is3P ? '' : ` · ${formatModelPricing(COST_TIER_2_10)}`}`,
    descriptionForModel:
      'Sonnet 5.6 - most efficient for simpler tasks. Generally recommended for most coding tasks',
  }
}

function getSonnet55Option(): ModelOption {
  return {
    value: getModelStrings().sonnet55,
    label: 'Sonnet 5.5',
    description: 'Sonnet 5.5 · Previous Sonnet version',
    descriptionForModel: 'Sonnet 5.5 - previous Sonnet version',
  }
}

function getSonnet5Option(): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  return {
    value: is3P ? getModelStrings().sonnet5 : getModelStrings().sonnet5,
    label: 'Sonnet 5',
    description: 'Sonnet 5 · Previous Sonnet version',
    descriptionForModel: 'Sonnet 5 - previous Sonnet version',
  }
}

function getSonnet46Option(): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  return {
    value: is3P ? getModelStrings().sonnet46 : getModelStrings().sonnet46,
    label: 'Sonnet 4.6',
    description: 'Sonnet 4.6 · Previous Sonnet version',
    descriptionForModel: 'Sonnet 4.6 - previous Sonnet version',
  }
}

function getCustomOpusOption(): ModelOption | undefined {
  const is3P = getAPIProvider() !== 'firstParty'
  const provider = getAPIProvider()
  // Use provider-specific DEFAULT_OPUS_MODEL
  const customOpusModel =
    provider === 'openai'
      ? process.env.OPENAI_DEFAULT_OPUS_MODEL
      : provider === 'gemini'
        ? process.env.GEMINI_DEFAULT_OPUS_MODEL
        : process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
  // When a 3P user has a custom opus model string, show it directly
  if (is3P && customOpusModel) {
    const is1m = has1mContext(customOpusModel)
    // Use appropriate NAME/DESCRIPTION env vars based on provider
    const nameEnv =
      provider === 'openai'
        ? process.env.OPENAI_DEFAULT_OPUS_MODEL_NAME
        : provider === 'gemini'
          ? process.env.GEMINI_DEFAULT_OPUS_MODEL_NAME
          : process.env.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME
    const descEnv =
      provider === 'openai'
        ? process.env.OPENAI_DEFAULT_OPUS_MODEL_DESCRIPTION
        : provider === 'gemini'
          ? process.env.GEMINI_DEFAULT_OPUS_MODEL_DESCRIPTION
          : process.env.ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION
    return {
      value: 'opus',
      label: nameEnv ?? customOpusModel,
      description: descEnv ?? `Custom Opus model${is1m ? ' (1M context)' : ''}`,
      descriptionForModel: `${descEnv ?? `Custom Opus model${is1m ? ' with 1M context' : ''}`} (${customOpusModel})`,
    }
  }
}

/** Official 2.1.354: default Opus row (Opus 5.6). */
function getOpus5Option(fastMode = false): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  const model = getModelStrings().opus56
  return {
    value: is3P ? model : 'opus',
    label: 'Opus',
    description: `Opus 5.6 · Best for everyday, complex tasks${getOpusPricingSuffix(fastMode, model)}`,
    descriptionForModel: 'Opus 5.6 - best for everyday, complex tasks',
  }
}

function getOpus55Option(fastMode = false): ModelOption {
  const model = getModelStrings().opus55
  return {
    value: model,
    label: 'Opus 5.5',
    description: `Opus 5.5 · Previous Opus version${getOpusPricingSuffix(fastMode, model)}`,
    descriptionForModel: 'Opus 5.5 - previous Opus version',
  }
}

function getOpus47Option(fastMode = false): ModelOption {
  const model = getModelStrings().opus47
  return {
    value: model,
    label: 'Opus 4.7',
    description: `Opus 4.7 · Legacy${getOpusPricingSuffix(fastMode, model)}`,
    descriptionForModel: 'Opus 4.7 - legacy Opus version',
  }
}

/** densable previous Opus version row. */
function getOpus48Option(fastMode = false): ModelOption {
  const model = getModelStrings().opus48
  return {
    value: model,
    label: 'Opus 4.8',
    description: `Opus 4.8 · Previous Opus version${getOpusPricingSuffix(fastMode, model)}`,
    descriptionForModel: 'Opus 4.8 - previous Opus version',
  }
}

export function getOpus46Option(fastMode = false): ModelOption {
  // Always use the canonical 4.6 model string (not the 'opus' alias, which
  // resolves via getDefaultOpusModel() to opus47 on firstParty). Users
  // selecting "Opus 4.6" must get 4.6 actually dispatched, not alias-routed
  // to 4.7. The same string is correct for 3P (getModelStrings maps per
  // provider).
  const model = getModelStrings().opus46
  return {
    value: model,
    label: 'Opus 4.6',
    description: `Opus 4.6 · Previous generation Opus${getOpusPricingSuffix(fastMode, model)}`,
    descriptionForModel: 'Opus 4.6 - previous generation Opus model',
  }
}

export function getSonnet56_1MOption(): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  return {
    value: is3P ? getModelStrings().sonnet56 + '[1m]' : 'sonnet[1m]',
    label: 'Sonnet 5.6 (1M context)',
    description: `Sonnet 5.6 for long sessions${is3P ? '' : ` · ${formatModelPricing(COST_TIER_2_10)}`}`,
    descriptionForModel:
      'Sonnet 5.6 with 1M context window - for long sessions with large codebases',
  }
}

export function getSonnet55_1MOption(): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  return {
    value: getModelStrings().sonnet55 + '[1m]',
    label: 'Sonnet 5.5 (1M context)',
    description: `Sonnet 5.5 for long sessions${is3P ? '' : ` · ${formatModelPricing(COST_TIER_2_10)}`}`,
    descriptionForModel:
      'Sonnet 5.5 with 1M context window - for long sessions with large codebases',
  }
}

export function getSonnet5_1MOption(): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  return {
    value: is3P
      ? getModelStrings().sonnet5 + '[1m]'
      : getModelStrings().sonnet5 + '[1m]',
    label: 'Sonnet 5 (1M context)',
    description: `Sonnet 5 for long sessions${is3P ? '' : ` · ${formatModelPricing(COST_TIER_2_10)}`}`,
    descriptionForModel:
      'Sonnet 5 with 1M context window - for long sessions with large codebases',
  }
}

export function getSonnet46_1MOption(): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  return {
    value: is3P
      ? getModelStrings().sonnet46 + '[1m]'
      : getModelStrings().sonnet46 + '[1m]',
    label: 'Sonnet 4.6 (1M context)',
    description: `Sonnet 4.6 for long sessions${is3P ? '' : ` · ${formatModelPricing(COST_TIER_3_15)}`}`,
    descriptionForModel:
      'Sonnet 4.6 with 1M context window - for long sessions with large codebases',
  }
}

export function getOpus47_1MOption(fastMode = false): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  const model = getModelStrings().opus56
  return {
    value: is3P ? model + '[1m]' : 'opus[1m]',
    // Official 2.1.354 live Opus 5.6
    label: 'Opus (1M context)',
    description: `Opus 5.6 for long sessions${getOpusPricingSuffix(fastMode, model)}`,
    descriptionForModel:
      'Opus 5.6 with 1M context window - for long sessions with large codebases',
  }
}

export function getOpus46_1MOption(fastMode = false): ModelOption {
  const model = getModelStrings().opus46
  return {
    value: model + '[1m]',
    label: 'Opus 4.6 (1M context)',
    description: `Opus 4.6 with 1M context${getOpusPricingSuffix(fastMode, model)}`,
    descriptionForModel:
      'Opus 4.6 with 1M context window - for long sessions with large codebases',
  }
}

function getCustomHaikuOption(): ModelOption | undefined {
  const is3P = getAPIProvider() !== 'firstParty'
  const provider = getAPIProvider()
  // Use provider-specific DEFAULT_HAIKU_MODEL
  const customHaikuModel =
    provider === 'openai'
      ? process.env.OPENAI_DEFAULT_HAIKU_MODEL
      : provider === 'gemini'
        ? process.env.GEMINI_DEFAULT_HAIKU_MODEL
        : process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL
  // When a 3P user has a custom haiku model string, show it directly
  if (is3P && customHaikuModel) {
    // Use appropriate NAME/DESCRIPTION env vars based on provider
    const nameEnv =
      provider === 'openai'
        ? process.env.OPENAI_DEFAULT_HAIKU_MODEL_NAME
        : provider === 'gemini'
          ? process.env.GEMINI_DEFAULT_HAIKU_MODEL_NAME
          : process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME
    const descEnv =
      provider === 'openai'
        ? process.env.OPENAI_DEFAULT_HAIKU_MODEL_DESCRIPTION
        : provider === 'gemini'
          ? process.env.GEMINI_DEFAULT_HAIKU_MODEL_DESCRIPTION
          : process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION
    return {
      value: 'haiku',
      label: nameEnv ?? customHaikuModel,
      description: descEnv ?? 'Custom Haiku model',
      descriptionForModel: `${descEnv ?? 'Custom Haiku model'} (${customHaikuModel})`,
    }
  }
}

function getHaiku55Option(): ModelOption {
  const provider = getAPIProvider()
  const is3P = provider !== 'firstParty'
  return {
    value: is3P ? getModelStrings().haiku55 : 'haiku',
    label: 'Haiku 5.5',
    description: `Claude Haiku 5.5 · Fastest for quick answers${is3P ? '' : ` · ${formatModelPricing(COST_HAIKU_45)}`}`,
    descriptionForModel:
      'Claude Haiku 5.5 - fastest for quick answers with 1M context.',
  }
}

function getHaiku45Option(): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  return {
    value: 'haiku',
    label: 'Haiku',
    description: `Haiku 4.5 · Fastest for quick answers${is3P ? '' : ` · ${formatModelPricing(COST_HAIKU_45)}`}`,
    descriptionForModel:
      'Haiku 4.5 - fastest for quick answers. Lower cost but less capable than Sonnet 5.',
  }
}

function getHaiku35Option(): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  return {
    value: 'haiku',
    label: 'Haiku',
    description: `Haiku 3.5 for simple tasks${is3P ? '' : ` · ${formatModelPricing(COST_HAIKU_35)}`}`,
    descriptionForModel:
      'Haiku 3.5 - faster and lower cost, but less capable than Sonnet. Use for simple tasks.',
  }
}

function getHaikuOption(): ModelOption {
  // Return correct Haiku option based on provider
  const haikuModel = getDefaultHaikuModel()
  return haikuModel === getModelStrings().haiku45
    ? getHaiku45Option()
    : getHaiku35Option()
}

function getMaxOpusOption(fastMode = false): ModelOption {
  // Official 2.1.354: alias "opus" → Opus 5.6
  const model = getModelStrings().opus56
  return {
    value: 'opus',
    label: 'Opus',
    description: `Opus 5.6 · Best for everyday, complex tasks${fastMode ? getOpusPricingSuffix(true, model) : ''}`,
  }
}

export function getMaxSonnet5_1MOption(): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  const billingInfo = isClaudeAISubscriber()
    ? DRAWS_FROM_USAGE_CREDITS_SUFFIX
    : ''
  return {
    value: 'sonnet[1m]',
    label: 'Sonnet 5.6 (1M context)',
    description: `Sonnet 5.6 with 1M context${billingInfo}${is3P ? '' : ` · ${formatModelPricing(COST_TIER_2_10)}`}`,
  }
}

/** @deprecated Use getMaxSonnet5_1MOption — kept as alias for existing callers. */
export function getMaxSonnet46_1MOption(): ModelOption {
  return getMaxSonnet5_1MOption()
}

export function getMaxOpus47_1MOption(fastMode = false): ModelOption {
  const billingInfo = isClaudeAISubscriber()
    ? DRAWS_FROM_USAGE_CREDITS_SUFFIX
    : ''
  const model = getModelStrings().opus56
  return {
    value: 'opus[1m]',
    // Official 2.1.354 live Opus 5.6
    label: 'Opus (1M context)',
    description: `Opus 5.6 with 1M context${billingInfo}${getOpusPricingSuffix(fastMode, model)}`,
  }
}

function getMergedOpus1MOption(fastMode = false): ModelOption {
  const is3P = getAPIProvider() !== 'firstParty'
  const model = getModelStrings().opus56
  return {
    // Official 2.1.354: merged default Opus 1M = opus56[1m] / opus[1m]
    value: is3P ? model + '[1m]' : 'opus[1m]',
    label: 'Opus (1M context)',
    description: `Opus 5.6 for long sessions${!is3P && fastMode ? getOpusPricingSuffix(fastMode, model) : ''}`,
    descriptionForModel:
      'Opus 5.6 with 1M context window - for long sessions with large codebases',
  }
}

const MaxSonnet56Option: ModelOption = {
  value: 'sonnet',
  label: 'Sonnet',
  description: 'Sonnet 5.6 · Most efficient for simpler tasks',
}

const MaxHaiku45Option: ModelOption = {
  value: 'haiku',
  label: 'Haiku',
  description: 'Haiku 4.5 · Fastest for quick answers',
}

function getOpusPlanOption(): ModelOption {
  // densable Tug(): label/desc version-agnostic (not pinned to 4.7/5)
  return {
    value: 'opusplan',
    label: 'Opus Plan Mode',
    description: 'Use Opus in plan mode, Sonnet otherwise',
  }
}

function getChatGPTCodexModelOptions(): ModelOption[] {
  return [
    {
      value: null,
      label: 'Default (recommended)',
      description: `Use the default ChatGPT Codex model (currently ${CHATGPT_CODEX_DEFAULT_MODEL})`,
      descriptionForModel: `Default ChatGPT Codex model (currently ${CHATGPT_CODEX_DEFAULT_MODEL})`,
    },
    ...CHATGPT_CODEX_MODEL_OPTIONS.map(model => ({
      value: model.value,
      label: model.label,
      description: model.description,
      descriptionForModel: `${model.description} (${model.value})`,
    })),
  ]
}

function mapVendorPickerRows(
  rows: readonly { value: string; label: string; description: string }[],
): ModelOption[] {
  return rows.map(model => ({
    value: model.value,
    label: model.label,
    description: model.description,
    descriptionForModel: `${model.description} (${model.value})`,
  }))
}

function getGrokModelPickerOptions(): ModelOption[] {
  const options = [
    getDefaultOptionForUser(),
    ...mapVendorPickerRows(GROK_MODEL_OPTIONS),
  ]
  const grokEnv = process.env.GROK_MODEL
  if (grokEnv && !options.some(existing => existing.value === grokEnv)) {
    options.push({
      value: grokEnv,
      label: grokEnv,
      description: `Custom model (${grokEnv})`,
    })
  }
  // densable 2.1.289 grok picker: env custom rows + Fable (PAYG insert).
  maybeInsertFablePickerRow(options, { isSubscriber: false })
  return options
}

function getGeminiModelPickerOptions(): ModelOption[] {
  const options = [
    getDefaultOptionForUser(),
    ...mapVendorPickerRows(GEMINI_MODEL_OPTIONS),
  ]
  const geminiEnv = process.env.GEMINI_MODEL
  if (geminiEnv && !options.some(existing => existing.value === geminiEnv)) {
    options.push({
      value: geminiEnv,
      label: geminiEnv,
      description: `Custom model (${geminiEnv})`,
    })
  }
  return options
}

function getOpenAIApiModelPickerOptions(): ModelOption[] {
  return [
    getDefaultOptionForUser(),
    ...mapVendorPickerRows(CHATGPT_CODEX_MODEL_OPTIONS),
  ]
}

// @[MODEL LAUNCH]: Update the model picker lists below to include/reorder options for the new model.
// Each user tier (ant, Max/Team Premium, Pro/Team Standard/Enterprise, PAYG 1P, PAYG 3P) has its own list.
function getModelOptionsBase(fastMode = false): ModelOption[] {
  if (process.env.USER_TYPE === 'ant') {
    // Build options from antModels config
    const antModelOptions: ModelOption[] = getAntModels().map(m => ({
      value: m.alias,
      label: m.label,
      description: m.description ?? `[ANT-ONLY] ${m.label} (${m.model})`,
    }))

    return [
      getDefaultOptionForUser(),
      ...antModelOptions,
      getMergedOpus1MOption(fastMode),
      getOpus55Option(fastMode),
      getSonnet56Option(),
      getSonnet56_1MOption(),
      getSonnet55Option(),
      getSonnet5Option(),
      getSonnet46Option(),
      getHaiku45Option(),
    ]
  }

  if (getAPIProvider() === 'openai' && isChatGPTAuthMode()) {
    return getChatGPTCodexModelOptions()
  }

  if (getAPIProvider() === 'grok') {
    return getGrokModelPickerOptions()
  }

  if (getAPIProvider() === 'gemini') {
    return getGeminiModelPickerOptions()
  }

  if (getAPIProvider() === 'openai') {
    return getOpenAIApiModelPickerOptions()
  }

  if (isClaudeAISubscriber()) {
    if (isMaxSubscriber() || isTeamPremiumSubscriber()) {
      // Max and Team Premium users: Default = Opus 4.7 1M (merged), plus Opus 4.6 1M
      const premiumOptions = [getDefaultOptionForUser(fastMode)]
      premiumOptions.push(getOpus46_1MOption(fastMode))

      premiumOptions.push(MaxSonnet56Option)
      if (checkSonnet1mAccess()) {
        premiumOptions.push(getMaxSonnet5_1MOption())
      }

      premiumOptions.push(MaxHaiku45Option)
      return premiumOptions
    }

    // Pro/Team Standard/Enterprise users: Sonnet is default, show Opus 4.7 1M + Opus 4.6 1M
    const standardOptions = [getDefaultOptionForUser(fastMode)]

    if (isOpus1mMergeEnabled()) {
      standardOptions.push(getMergedOpus1MOption(fastMode))
    } else {
      standardOptions.push(getMaxOpusOption(fastMode))
      if (checkOpus1mAccess()) {
        standardOptions.push(getMaxOpus47_1MOption(fastMode))
      }
    }
    standardOptions.push(getOpus46_1MOption(fastMode))

    if (checkSonnet1mAccess()) {
      standardOptions.push(getMaxSonnet5_1MOption())
    }

    standardOptions.push(MaxHaiku45Option)
    return standardOptions
  }

  // PAYG 1P API densable 2.1.289: Default + Opus 5 / Opus (1M) + Opus 4.8 + Opus 4.6 1M + Sonnet 5.5 1M + previous Sonnet 5 + Haiku
  // Official 2.1.327 (#436): when ANTHROPIC_BASE_URL points to a custom LLM
  // gateway (e.g. from project .claude/settings.json), do NOT fall into the
  // direct first-party Anthropic API catalog; use the 3P/gateway-safe options.
  if (getAPIProvider() === 'firstParty' && isFirstPartyAnthropicBaseUrl()) {
    const payg1POptions = [getDefaultOptionForUser(fastMode)]
    if (isOpus1mMergeEnabled()) {
      payg1POptions.push(getMergedOpus1MOption(fastMode))
    } else {
      payg1POptions.push(getOpus5Option(fastMode))
      if (checkOpus1mAccess()) {
        payg1POptions.push(getOpus47_1MOption(fastMode))
      }
    }
    payg1POptions.push(getOpus55Option(fastMode))
    payg1POptions.push(getOpus48Option(fastMode))
    payg1POptions.push(getOpus46_1MOption(fastMode))
    if (checkSonnet1mAccess()) {
      payg1POptions.push(getSonnet56_1MOption())
    }
    // Keep previous Sonnet versions as pin-able concrete versions.
    payg1POptions.push(getSonnet55Option())
    payg1POptions.push(getSonnet5Option())
    payg1POptions.push(getHaiku45Option())
    // Official C0v R_() arm: wyp, else URa only when BZ (anthropicAws).
    maybeInsertFablePickerRow(payg1POptions, { isSubscriber: false })
    return payg1POptions
  }

  // PAYG 3P: Default + Sonnet + Opus + Haiku (Official 2.1.339 #1 + 2.1.345 #306/#353)
  const payg3pOptions: ModelOption[] = [getDefaultOptionForUser(fastMode)]
  const provider3p = getAPIProvider()
  const isBedrockOrVertex = provider3p === 'bedrock' || provider3p === 'vertex'
  const is3PCloudWithHaiku55 =
    provider3p === 'bedrock' ||
    provider3p === 'vertex' ||
    provider3p === 'foundry'
  const pushUnique3p = (opt: ModelOption): void => {
    if (!payg3pOptions.some(existing => existing.value === opt.value)) {
      payg3pOptions.push(opt)
    }
  }

  const customSonnet = getCustomSonnetOption()
  if (customSonnet !== undefined) {
    pushUnique3p(customSonnet)
  }
  // Official 2.1.345 (#353, #306): on Bedrock and Vertex, keep older built-in
  // family versions listed alongside a pinned ANTHROPIC_DEFAULT_*_MODEL setting
  // (admins who want a custom-only list use `modelPicker.replaceBuiltInOptions`).
  if (customSonnet === undefined || isBedrockOrVertex) {
    pushUnique3p(getSonnet56Option())
    if (checkSonnet1mAccess()) {
      pushUnique3p(getSonnet56_1MOption())
    }
    pushUnique3p(getSonnet55Option())
    pushUnique3p(getSonnet5Option())
  }

  const customOpus = getCustomOpusOption()
  if (customOpus !== undefined) {
    pushUnique3p(customOpus)
  }
  if (customOpus === undefined || isBedrockOrVertex) {
    // Add Opus 5.6 1M + Opus 5.5 + Opus 4.6 1M
    pushUnique3p(getOpus47_1MOption(fastMode))
    pushUnique3p(getOpus55Option(fastMode))
    pushUnique3p(getOpus46_1MOption(fastMode))
  }

  const customHaiku = getCustomHaikuOption()
  if (customHaiku !== undefined) {
    pushUnique3p(customHaiku)
  }
  if (is3PCloudWithHaiku55) {
    // Official 2.1.339 (#1): Expose Haiku 5.5 in `/model` on Bedrock, Vertex, and Foundry.
    pushUnique3p(getHaiku55Option())
  }
  if (customHaiku === undefined || isBedrockOrVertex) {
    pushUnique3p(getHaikuOption())
  }
  // Official C0v: R_() uses wyp / BZ+URa; true 3P uses wyp ?? URa.
  maybeInsertFablePickerRow(payg3pOptions, { isSubscriber: false })
  return payg3pOptions
}

/** Official xci. */
const SONNET_SLOGAN = 'Most efficient for simpler tasks'
/** Official gzn. */
const OPUS_SLOGAN = 'Best for everyday, complex tasks'
/** Official BRa. */
const HAIKU_SLOGAN = 'Fastest for quick answers'

/**
 * Official Cci family arm — `$o(e).includes(...)` then aliasModel + slogan.
 * fable → sonnet → opus → haiku. Unknown family → custom row.
 */
function getCciFamily(canonical: string): {
  alias: string
  aliasModel: string
  slogan: string
} | null {
  if (canonical.includes('fable')) {
    return {
      alias: 'Fable',
      aliasModel: getDefaultFableModel(),
      slogan: FABLE_SLOGAN,
    }
  }
  if (canonical.includes('sonnet')) {
    return {
      alias: 'Sonnet',
      aliasModel: getDefaultSonnetModel(),
      slogan: SONNET_SLOGAN,
    }
  }
  if (canonical.includes('opus')) {
    return {
      alias: 'Opus',
      aliasModel: getDefaultOpusModel(),
      slogan: OPUS_SLOGAN,
    }
  }
  if (canonical.includes('haiku')) {
    return {
      alias: 'Haiku',
      aliasModel: getDefaultHaikuModel(),
      slogan: HAIKU_SLOGAN,
    }
  }
  return null
}

/**
 * Official Cci — `/model` known-model row.
 * Newer hint only when catalog index of this id is before the alias target
 * (`s < indexOf($o(aliasModel))`) and `Gu(aliasModel)`.
 * Otherwise description is `${slogan} (${id})`, not an arbitrary highlight.
 */
export function getKnownModelOption(model: string): ModelOption | null {
  const lower = model.trim().toLowerCase()
  // Official 2.1.345 (#334 / #89690): support opusplan / opusplan[1m] in modelPicker.options
  if (lower === 'opusplan') {
    return getOpusPlanOption()
  }
  if (lower === 'opusplan[1m]') {
    const base = getOpusPlanOption()
    return {
      ...base,
      value: 'opusplan[1m]',
      label: `${base.label} (1M context)`,
    }
  }
  const label = getMarketingNameForModel(model)
  if (!label) return null

  const canonical = getCanonicalName(model)
  const family = getCciFamily(canonical)
  if (!family) {
    return {
      value: model,
      label,
      description: `Custom model (${model})`,
    }
  }

  const aliasLabel = getMarketingNameForModel(family.aliasModel)
  const catalog = Object.values(ALL_MODEL_CONFIGS).map(c =>
    getCanonicalName(c.firstParty),
  )
  const index = catalog.indexOf(canonical)
  const aliasIndex = catalog.indexOf(getCanonicalName(family.aliasModel))
  if (
    aliasLabel &&
    index !== -1 &&
    index < aliasIndex &&
    isModelAllowed(family.aliasModel) &&
    !isModelDenied(family.aliasModel)
  ) {
    return {
      value: model,
      label,
      description: `Newer version available · select ${family.alias} for ${aliasLabel}`,
    }
  }

  return {
    value: model,
    label,
    description: `${family.slogan} (${model})`,
  }
}

function applyCuratedModelPickerOptions(options: ModelOption[]): ModelOption[] {
  const picker = getModelPickerSetting()
  if (!picker || picker.options.length === 0) {
    return options
  }

  // Official 2.1.337 (#218 `Jn` in `chunk-y1h1wpsy.js@30726`):
  // Filter every curated entry through `isModelOptionEligibleForPicker` (which
  // rejects retired and disallowed models) and deduplicate trimmed model IDs.
  const seen = new Set<string>()
  const curated: ModelOption[] = []
  for (const row of picker.options) {
    const trimmed = row.model.trim()
    if (
      !trimmed ||
      seen.has(trimmed) ||
      !isModelOptionEligibleForPicker(trimmed)
    ) {
      continue
    }
    seen.add(trimmed)
    const known = getKnownModelOption(trimmed)
    curated.push({
      value: trimmed,
      label: row.label?.trim() || known?.label || trimmed,
      description:
        row.description?.trim() ||
        known?.description ||
        `Custom model (${trimmed})`,
    })
  }
  if (curated.length === 0) {
    return options
  }

  // densable: replaceBuiltInOptions keeps only Default (value===null) + curated.
  if (picker.replaceBuiltInOptions === true) {
    return [...options.filter(opt => opt.value === null), ...curated]
  }

  const next = [...options]
  for (const row of curated) {
    const existingIndex = next.findIndex(existing =>
      isSameFablePickerRow(existing, row),
    )
    const existing = existingIndex === -1 ? undefined : next[existingIndex]
    if (existing === undefined) {
      next.push(row)
    } else if (existing.disabled === true && row.disabled !== true) {
      next[existingIndex] = row
    }
  }
  return next
}

function gatewayModelFamilySortKey(value: string | null): number {
  if (value === null) return 0
  const lower = value.toLowerCase()
  if (lower.includes('opus')) return 1
  if (lower.includes('sonnet')) return 2
  if (lower.includes('haiku')) return 3
  if (lower.includes('fable')) return 4
  return 5
}

/**
 * Official 2.1.352 (#335): When running behind a Claude apps gateway, show
 * the Opus, Sonnet, and Haiku versions that the gateway actually offers
 * (from gateway catalog cache and/or `availableModels`), preserving the
 * Default row and known model labels/descriptions.
 */
export function resolveGatewayOfferedModelOptions(params: {
  baseOptions: readonly ModelOption[]
  gatewayCachedOptions: readonly ModelOption[]
  availableModels?: readonly string[]
}): ModelOption[] {
  const defaultRow = params.baseOptions.find(opt => opt.value === null)
  const offered: ModelOption[] = []
  const seenValues = new Set<string>()

  const pushOffered = (opt: ModelOption): void => {
    if (opt.value === null) return
    const key = opt.value.trim().toLowerCase()
    if (!key || seenValues.has(key)) return
    seenValues.add(key)
    const known = getKnownModelOption(opt.value)
    offered.push({
      ...opt,
      label: opt.label || known?.label || opt.value,
      description:
        opt.description || known?.description || `Gateway model (${opt.value})`,
    })
  }

  for (const cached of params.gatewayCachedOptions) {
    pushOffered(applyFableCreditsLabel(cached))
  }

  if (Array.isArray(params.availableModels)) {
    for (const rawModel of params.availableModels) {
      const trimmed = rawModel.trim()
      if (!trimmed) continue
      const lower = trimmed.toLowerCase()
      const isClaudeFamily =
        lower.includes('opus') ||
        lower.includes('sonnet') ||
        lower.includes('haiku') ||
        isFablePickerInsertValue(trimmed)
      if (!isClaudeFamily) continue
      const builtIn =
        getKnownModelOption(trimmed) ??
        (isFablePickerInsertValue(trimmed)
          ? getFable5Option('gateway')
          : {
              value: trimmed,
              label: trimmed,
              description: `Gateway model (${trimmed})`,
            })
      pushOffered(builtIn)
    }
  }

  if (offered.length === 0) {
    return [...params.baseOptions]
  }

  offered.sort(
    (a, b) =>
      gatewayModelFamilySortKey(a.value) - gatewayModelFamilySortKey(b.value),
  )

  return defaultRow ? [defaultRow, ...offered] : offered
}

export function getModelOptions(fastMode = false): ModelOption[] {
  const options = getModelOptionsBase(fastMode)

  // Add the custom model from the ANTHROPIC_CUSTOM_MODEL_OPTION env var
  const envCustomModel = process.env.ANTHROPIC_CUSTOM_MODEL_OPTION
  if (
    envCustomModel &&
    !options.some(existing => existing.value === envCustomModel)
  ) {
    options.push({
      value: envCustomModel,
      label: process.env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME ?? envCustomModel,
      description:
        process.env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION ??
        `Custom model (${envCustomModel})`,
    })
  }

  // Official I0v: $Nn via W4r, then pZe via f0v+W4r. z4r Iyp treats fable
  // aliases and claude-fable-5 as the same row.
  // densable 2.1.219 #9: hug() strip/reapply so stale cache cannot bake P5i.
  // Official 2.1.327 (#436): on firstParty with a custom LLM gateway base URL
  // (e.g. project .claude/settings.json ANTHROPIC_BASE_URL), omit disabled
  // first-party server rows and skip direct-API-only cached options unless
  // on direct firstParty or gateway.
  const currentProvider = getAPIProvider()
  const allowFirstPartyServerDisabledRows =
    currentProvider === 'gateway' || isFirstPartyAnthropicBaseUrl()
  if (currentProvider === 'firstParty' || currentProvider === 'gateway') {
    for (const opt of getGlobalConfig().additionalModelOptionsCache ?? []) {
      const refreshed = applyFableCreditsLabel(opt)
      if (refreshed.disabled && !allowFirstPartyServerDisabledRows) {
        continue
      }
      if (
        !options.some(existing => isSameFablePickerRow(existing, refreshed))
      ) {
        insertFablePickerOption(options, refreshed)
      }
    }
  }

  const gatewayCachedOptions = readGatewayModelOptionsFromCache()
  const provider = getAPIProvider()
  const availableModels = getInitialSettings().availableModels
  if (
    provider === 'gateway' &&
    (gatewayCachedOptions.length > 0 ||
      (Array.isArray(availableModels) && availableModels.length > 0))
  ) {
    // Official 2.1.352 (#335): behind a Claude apps gateway, show the Opus,
    // Sonnet, and Haiku versions that the gateway actually offers.
    const gatewayResolved = resolveGatewayOfferedModelOptions({
      baseOptions: options,
      gatewayCachedOptions,
      availableModels,
    })
    options.length = 0
    options.push(...gatewayResolved)
  } else {
    for (const opt of gatewayCachedOptions) {
      const refreshed = applyFableCreditsLabel(opt)
      if (
        !options.some(existing => isSameFablePickerRow(existing, refreshed))
      ) {
        insertFablePickerOption(options, refreshed)
      }
    }
  }

  // Official 2.1.336 (#218 `chunk-y1h1wpsy.js@30726`): omit retired models
  // from `/model` options, apply curated `modelPicker.options` BEFORE active
  // model insertion so the active model is preserved even when
  // `replaceBuiltInOptions: true`.
  const activeModel =
    getUserSpecifiedModelSetting() ?? getInitialMainLoopModel() ?? null
  const activeFilteredOptions = applyCuratedModelPickerOptions(
    options.filter(
      opt =>
        opt.value === null ||
        opt.value === activeModel ||
        isModelOptionEligibleForPicker(opt.value),
    ),
  )
  options.length = 0
  options.push(...activeFilteredOptions)

  // Add custom model from either the current model value or the initial one
  // if it is not already in the options.
  let customModel: ModelSetting = null
  const currentMainLoopModel = getUserSpecifiedModelSetting()
  const initialMainLoopModel = getInitialMainLoopModel()
  if (currentMainLoopModel !== undefined && currentMainLoopModel !== null) {
    customModel = currentMainLoopModel
  } else if (initialMainLoopModel !== null) {
    customModel = initialMainLoopModel
  }

  // Official 2.1.354 (#55): on third-party providers, preserve a saved alias
  // (e.g. `sonnet`, `opus[1m]`) on its matching built-in row instead of
  // replacing it with a fixed model ID when Enter is pressed on that row.
  const preservedOptions = preserveSavedModelAliasOn3P(
    options,
    customModel,
    currentProvider,
  )
  if (preservedOptions !== options) {
    options.length = 0
    options.push(...preservedOptions)
  }

  if (customModel == null || options.some(opt => opt.value === customModel)) {
    return filterModelOptionsByAllowlist(options)
  } else if (customModel === 'opusplan') {
    return filterModelOptionsByAllowlist([...options, getOpusPlanOption()])
  } else if (
    typeof customModel === 'string' &&
    isFablePickerInsertValue(customModel)
  ) {
    // Official I0v G4r(s): rewrite Iyp-same row, else W4r({...URa(), value:s}).
    applyPinnedFablePickerValue(options, customModel)
    return filterModelOptionsByAllowlist(options)
  } else if (customModel === 'opus' && getAPIProvider() === 'firstParty') {
    return filterModelOptionsByAllowlist([
      ...options,
      getMaxOpusOption(fastMode),
    ])
  } else if (customModel === 'opus[1m]' && getAPIProvider() === 'firstParty') {
    return filterModelOptionsByAllowlist([
      ...options,
      getMergedOpus1MOption(fastMode),
    ])
  } else {
    // Try to show a human-readable label for known Anthropic models, with an
    // upgrade hint if the alias now resolves to a newer version.
    const knownOption =
      typeof customModel === 'string' ? getKnownModelOption(customModel) : null
    if (knownOption) {
      options.push(knownOption)
    } else {
      options.push({
        value: customModel,
        label: customModel,
        description: 'Custom model',
      })
    }
    return filterModelOptionsByAllowlist(options)
  }
}

function isOpusPlanAllowedByPolicy(): boolean {
  return (
    isModelAllowed(getDefaultOpusModel()) &&
    isModelAllowed(getDefaultSonnetModel())
  )
}

/**
 * Official 2.1.354 (#55): On third-party providers, when the user's saved
 * model setting is an alias (such as `sonnet`, `sonnet[1m]`, `opus`,
 * `opus[1m]`, or `haiku`), keep that alias as the `value` of its matching
 * built-in picker row so confirming the row does not overwrite the alias with
 * a fixed model ID.
 */
export function preserveSavedModelAliasOn3P(
  options: readonly ModelOption[],
  savedModel: ModelSetting | undefined,
  provider = getAPIProvider(),
): ModelOption[] {
  if (provider === 'firstParty' || typeof savedModel !== 'string') {
    return options as ModelOption[]
  }
  const trimmed = savedModel.trim()
  if (!trimmed) return options as ModelOption[]
  const baseAlias = trimmed.toLowerCase().replace(/(\[1m\])+$/i, '')
  if (!isModelAlias(baseAlias)) {
    return options as ModelOption[]
  }
  if (options.some(opt => opt.value === trimmed)) {
    return options as ModelOption[]
  }
  const savedHas1m = /\[1m\]$/i.test(trimmed)
  const resolvedTarget = parseUserSpecifiedModel(trimmed)
  const targetCanonical = getCanonicalName(
    resolvedTarget.replace(/(\[1m\])+$/i, ''),
  )
  let replaced = false
  const next = options.map(opt => {
    if (replaced || typeof opt.value !== 'string') return opt
    const optHas1m = /\[1m\]$/i.test(opt.value)
    if (optHas1m !== savedHas1m) return opt
    const optCanonical = getCanonicalName(opt.value.replace(/(\[1m\])+$/i, ''))
    if (optCanonical === targetCanonical) {
      replaced = true
      return { ...opt, value: trimmed }
    }
    return opt
  })
  return replaced ? next : (options as ModelOption[])
}

/**
 * Official 2.1.336 (#218 `rGa(e)`) + 2.1.345 (#334): whether a model candidate
 * is eligible to appear in the `/model` picker (omits retired models; allows
 * `opusplan` / `opusplan[1m]` when underlying opus & sonnet are allowed).
 */
export function isModelOptionEligibleForPicker(modelId: string): boolean {
  if (!modelId || isModelRetired(modelId)) return false
  const lower = modelId.trim().toLowerCase()
  if (lower === 'opusplan' || lower === 'opusplan[1m]') {
    return isOpusPlanAllowedByPolicy()
  }
  return isModelAllowed(modelId)
}

/**
 * Official mkr consumer — read gateway-models.json cache if present.
 * Pure parse lives in residualMoreEnvGates; full q5l fetch denser.
 */
function readGatewayModelOptionsFromCache(): ModelOption[] {
  let raw: string | null = null
  try {
    raw = readFileSync(
      getGatewayModelsCachePath(getClaudeConfigHomeDir()),
      'utf-8',
    )
  } catch {
    raw = null
  }
  return parseGatewayModelOptionsFromCache({ raw }) as ModelOption[]
}

/**
 * Filter model options by the availableModels allowlist.
 * Always preserves the "Default" option (value: null).
 */
function filterModelOptionsByAllowlist(options: ModelOption[]): ModelOption[] {
  const settings = getSettings_DEPRECATED() || {}
  if (!settings.availableModels) {
    return options
  }
  return options.filter(
    opt =>
      opt.value === null ||
      (opt.value !== null &&
        (opt.value.toLowerCase() === 'opusplan' ||
        opt.value.toLowerCase() === 'opusplan[1m]'
          ? isOpusPlanAllowedByPolicy()
          : isModelAllowed(opt.value))),
  )
}

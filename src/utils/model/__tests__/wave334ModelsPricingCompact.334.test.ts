import { afterEach, describe, expect, test } from 'bun:test'
import {
  clearRefusalFallbackModelLatch,
  getActiveRefusalFallbackModel,
  getMainLoopModelOverride,
  setMainLoopModelOverride,
  setRefusalFallbackModelLatch,
} from '../../../bootstrap/state/modelSelection.js'
import { isContextBufferCategoryName } from '../../../components/ContextVisualization.js'
import {
  filterModelPickerOptions,
  MODEL_PICKER_SEARCH_THRESHOLD,
  shouldShowModelPickerSearch,
} from '../../../components/ModelPicker.js'
import {
  formatRefusalFallbackFooterText,
  formatRefusalFallbackReason,
} from '../../../components/PromptInput/PromptInputFooter.js'
import { buildAutoCompactWindowConfigRow } from '../../../components/Settings/config/catalogSessionAndModelRows.js'
import { formatContextAsMarkdownTable } from '../../../commands/context/context-noninteractive.js'
import {
  isAuxiliaryBackgroundQuerySource,
  isValidAdvisorModel,
  modelSupportsAdvisor,
  shouldWithdrawAdvisorForRequest,
} from '../../advisor.js'
import { splitSysPromptPrefix } from '../../api.js'
import {
  carryEffortTableAcrossRemoteModelSwitch,
  resolveHeldRefusalFallbackEffort,
} from '../../effort.js'
import { getVertexRegionForModel } from '../../envUtils.js'
import {
  clearSessionModelProgramBadges,
  formatProgramBadgeSuffix,
  getModelProgramBadge,
  setSessionModelProgramBadges,
} from '../../logoV2Utils.js'
import {
  compileModelPricing,
  lookupOrgModelCosts,
  resolveModelPricingCacheWriteRates,
} from '../../modelPricing.js'
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from '../../../constants/prompts.js'
import { hasVisibleSystemPromptText } from '../../systemPrompt.js'
import { getAgentModel } from '../agent.js'
import { setSettledBedrockInferenceProfilesForTest } from '../bedrock.js'
import { resolveCatalogAlias } from '../modelCatalogCapabilities.js'
import { getDeprecatedModelInfo, isModelRetired } from '../deprecation.js'
import {
  newestAllowedModelInFamily,
  resolveFallbackModelList,
  stepDownUnavailableDefaultModel,
} from '../modelAllowlist.js'
import {
  getDefaultOpusModel,
  getDefaultSonnetModel,
} from '../parseUserModel.js'
import { findBedrockUpgradeCandidates } from '../thirdPartyModelUpgrade.js'
import { resolveFoundryFamilyFallbackModel } from '../../foundryCapabilities.js'
import {
  buildRelaunchProcessEnv,
  RELAUNCH_ALWAYS_DROP_ENV,
} from '../../cliRelaunch.js'
import { resolveBackgroundLaunchModelRequest } from '../../../components/BackgroundAndExit.js'
import { planModelSupportsAutoMode } from '../../betas.js'
import { asSystemPrompt } from '../../systemPromptType.js'

const SAVED_ENV_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'VERTEX_REGION_CLAUDE_5_5_SONNET',
  'VERTEX_REGION_CLAUDE_4_5_SONNET',
  'CLOUD_ML_REGION',
  'CLAUDE_BG_LAUNCH_MODEL_REQUEST',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
] as const

const savedEnv: Partial<
  Record<(typeof SAVED_ENV_KEYS)[number], string | undefined>
> = {}
for (const k of SAVED_ENV_KEYS) {
  savedEnv[k] = process.env[k]
}

afterEach(() => {
  for (const k of SAVED_ENV_KEYS) {
    if (savedEnv[k] === undefined) {
      delete process.env[k]
    } else {
      process.env[k] = savedEnv[k]
    }
  }
  setSettledBedrockInferenceProfilesForTest(undefined)
  clearRefusalFallbackModelLatch('test_cleanup')
  setMainLoopModelOverride(undefined)
  clearSessionModelProgramBadges()
})

describe('Wave 1A (2.1.332–2.1.334) — Models, Pricing, Effort, Boundary & UI', () => {
  test('#34 & #98 & #99: provider aliases — Mantle sonnet -> sonnet-5, Vertex/Foundry sonnet -> sonnet-5-5, Foundry opus -> opus-5-5, Bedrock sonnet stays sonnet-4-5', () => {
    expect(resolveCatalogAlias('sonnet', 'mantle')).toBe('claude-sonnet-5')
    expect(resolveCatalogAlias('sonnet', 'vertex')).toBe('claude-sonnet-5-5')
    expect(resolveCatalogAlias('sonnet', 'foundry')).toBe('claude-sonnet-5-5')
    expect(resolveCatalogAlias('opus', 'foundry')).toBe('claude-opus-5-5')
    expect(resolveCatalogAlias('sonnet', 'bedrock')).toBe('claude-sonnet-4-5')

    process.env.CLAUDE_CODE_USE_FOUNDRY = '1'
    delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL
    delete process.env.ANTHROPIC_DEFAULT_OPUS_MODEL
    expect(getDefaultSonnetModel()).toBe('claude-sonnet-5-5')
    expect(getDefaultOpusModel()).toBe('claude-opus-5-5')
  })

  test('#97: Sonnet 5 and Sonnet 5.5 support auto mode on Mantle, Vertex and Foundry', () => {
    expect(planModelSupportsAutoMode('claude-sonnet-5', 'mantle')).toBe(true)
    expect(planModelSupportsAutoMode('claude-sonnet-5-5', 'vertex')).toBe(true)
    expect(planModelSupportsAutoMode('claude-sonnet-5-5', 'foundry')).toBe(true)
    expect(planModelSupportsAutoMode('claude-sonnet-4-5', 'bedrock')).toBe(
      false,
    )
  })

  test('#100: Vertex region reads VERTEX_REGION_CLAUDE_5_5_SONNET; 4_5 env does not hijack 5_5', () => {
    process.env.VERTEX_REGION_CLAUDE_4_5_SONNET = 'europe-west1'
    process.env.CLOUD_ML_REGION = 'us-central1'
    delete process.env.VERTEX_REGION_CLAUDE_5_5_SONNET
    expect(getVertexRegionForModel('claude-sonnet-5-5@20260601')).toBe(
      'us-central1',
    )

    process.env.VERTEX_REGION_CLAUDE_5_5_SONNET = 'us-east5'
    expect(getVertexRegionForModel('claude-sonnet-5-5@20260601')).toBe(
      'us-east5',
    )
  })

  test('#102: Foundry retires Sonnet 4, Opus 4 and Opus 4.1 and step-downs stop above them', () => {
    const afterRetireMs = Date.parse('2026-09-01T00:00:00Z')
    expect(
      isModelRetired('claude-sonnet-4-20250514', afterRetireMs, 'foundry'),
    ).toBe(true)
    expect(
      isModelRetired('claude-opus-4-20250514', afterRetireMs, 'foundry'),
    ).toBe(true)
    expect(
      isModelRetired('claude-opus-4-1-20250805', afterRetireMs, 'foundry'),
    ).toBe(true)

    const info = getDeprecatedModelInfo(
      'claude-sonnet-4-20250514',
      afterRetireMs,
      'foundry',
    )
    expect(info.isDeprecated).toBe(true)
    if (info.isDeprecated) {
      expect(info.isPast).toBe(true)
      expect(info.retirementDate).toBe('June 15, 2026')
    }

    // Stepping down from claude-sonnet-4-5 on Foundry after June 15, 2026 stops above retired sonnet-4-0
    expect(
      resolveFoundryFamilyFallbackModel('claude-sonnet-4-5', afterRetireMs),
    ).toBeUndefined()
  })

  test('#26 & #33 & #101: family alias fallback, newest allowed in family, and unavailable default step-down', () => {
    const allowed = new Set(['claude-sonnet-4-6'])
    expect(newestAllowedModelInFamily('sonnet', m => allowed.has(m))).toBe(
      'claude-sonnet-4-6',
    )
    // Also verify Foundry family step-down stays in family under built-in name before retirement
    const beforeRetireMs = Date.parse('2026-06-01T00:00:00Z')
    expect(
      newestAllowedModelInFamily('sonnet', m => m === 'claude-sonnet-4-5', {
        provider: 'foundry',
        nowMs: beforeRetireMs,
      }),
    ).toBe('claude-sonnet-4-5')

    const fallbackList = resolveFallbackModelList(['sonnet'], {
      isAllowed: m => allowed.has(m),
    })
    expect(fallbackList).toEqual(['claude-sonnet-4-6'])

    const stepped = stepDownUnavailableDefaultModel('claude-sonnet-5-5', {
      isAllowed: m => m === 'claude-sonnet-5' || m === 'claude-sonnet-4-6',
      isAutoMode: true,
    })
    expect(stepped).toBe('claude-sonnet-5')
  })

  test('#31: startup upgrade offer skips models excluded by availableModels or deny check', async () => {
    const candidates = await findBedrockUpgradeCandidates({
      isModelDenied: () => true,
    })
    expect(candidates).toEqual([])
  })

  test('#32: Bedrock subagent keeps its own profile when parent region profile is absent from settled profiles', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '1'
    setSettledBedrockInferenceProfilesForTest([
      'us.anthropic.claude-sonnet-4-6',
      'global.anthropic.claude-haiku-4-5-20251001-v1:0',
    ])
    const resolved = getAgentModel(
      'global.anthropic.claude-haiku-4-5-20251001-v1:0',
      'us.anthropic.claude-sonnet-4-6',
    )
    expect(resolved).toBe('global.anthropic.claude-haiku-4-5-20251001-v1:0')
  })

  test('#203: background launch model request env is tracked and dropped on relaunch', () => {
    expect(RELAUNCH_ALWAYS_DROP_ENV).toContain('CLAUDE_BG_LAUNCH_MODEL_REQUEST')
    process.env.CLAUDE_BG_LAUNCH_MODEL_REQUEST = 'default'
    expect(resolveBackgroundLaunchModelRequest()).toBe('default')
    const env = buildRelaunchProcessEnv({
      processEnv: process.env,
      dropEnv: RELAUNCH_ALWAYS_DROP_ENV,
    })
    expect(env.CLAUDE_BG_LAUNCH_MODEL_REQUEST).toBeUndefined()
  })

  test('#118: remote model switch carries previous model effort when new model has no saved entry', () => {
    const nextTable = carryEffortTableAcrossRemoteModelSwitch(
      {
        sessionEffort: { kind: 'inherit' },
        settingsEffortTable: {
          default: undefined,
          byModel: { 'claude-opus-4-6': 'high' },
        },
      },
      'claude-opus-4-6',
      'claude-sonnet-5-5',
    )
    expect(nextTable.byModel?.['claude-sonnet-5-5']).toBe('high')
    expect(nextTable.keptKeys).toContain('claude-sonnet-5-5')
  })

  test('#210: subagents do NOT inherit main conversation refusal-fallback carried effort', () => {
    setMainLoopModelOverride('claude-sonnet-4-6')
    setRefusalFallbackModelLatch({
      fallbackModel: 'claude-sonnet-4-6',
      previousOverride: 'claude-opus-4-6',
      carriedEffort: 'max',
    })
    expect(
      resolveHeldRefusalFallbackEffort('claude-sonnet-4-6', {
        isMainThread: true,
      }),
    ).toBe('max')
    expect(
      resolveHeldRefusalFallbackEffort('claude-sonnet-4-6', {
        isMainThread: false,
      }),
    ).toBeUndefined()
  })

  test('#273: background requests withdraw advisor on Opus 4.8 / Sonnet 5.5+', () => {
    expect(modelSupportsAdvisor('claude-opus-4-8')).toBe(true)
    expect(modelSupportsAdvisor('claude-sonnet-5-5')).toBe(true)
    expect(isValidAdvisorModel('claude-opus-4-8')).toBe(true)
    expect(isAuxiliaryBackgroundQuerySource('prompt_suggestion')).toBe(true)
    expect(isAuxiliaryBackgroundQuerySource('side_question')).toBe(true)
    expect(isAuxiliaryBackgroundQuerySource('away_summary')).toBe(true)
    expect(isAuxiliaryBackgroundQuerySource('repl_main_thread')).toBe(false)
    expect(
      shouldWithdrawAdvisorForRequest({ querySource: 'prompt_suggestion' }),
    ).toBe(true)
    expect(
      shouldWithdrawAdvisorForRequest({ querySource: 'repl_main_thread' }),
    ).toBe(false)
  })

  test('#424: modelPricing supports cacheWrite5m, cacheWrite1h, longPrompt and legacy cacheWrite', () => {
    const compiled = compileModelPricing({
      overrides: {
        'claude-haiku-5-5': {
          input: 1,
          output: 5,
          cacheRead: 0.1,
          cacheWrite5m: 1.25,
          cacheWrite1h: 2.0,
          longPrompt: {
            abovePromptTokens: 200_000,
            input: 2,
            output: 7.5,
            cacheRead: 0.2,
            cacheWrite5m: 2.5,
            cacheWrite1h: 4.0,
          },
        },
        'legacy-model': {
          input: 3,
          output: 15,
          cacheRead: 0.3,
          cacheWrite: 3.75,
        },
      },
    })
    expect(compiled).toBeDefined()
    const haikuCost = lookupOrgModelCosts(compiled!, 'claude-haiku-5-5')
    expect(haikuCost?.promptCacheWriteTokens).toBe(1.25)
    expect(haikuCost?.promptCacheWrite1hTokens).toBe(2.0)
    expect(haikuCost?.longPrompt?.abovePromptTokens).toBe(200_000)

    const legacyRates = resolveModelPricingCacheWriteRates({
      cacheWrite: 3.75,
    })
    expect(legacyRates?.cacheWrite5m).toBe(3.75)
    expect(legacyRates?.cacheWrite1h).toBe(3.75)
  })

  test('#551: --system-prompt with dynamic boundary gets its own cache breakpoint on 3P/non-global-cache path', () => {
    expect(hasVisibleSystemPromptText('   \n\t  ')).toBe(false)
    expect(hasVisibleSystemPromptText('hello')).toBe(true)

    process.env.CLAUDE_CODE_USE_BEDROCK = '1'
    const blocks = splitSysPromptPrefix(
      asSystemPrompt([
        'Static instructions above boundary',
        SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
        'Dynamic instructions below boundary',
      ]),
    )
    expect(blocks.length).toBe(2)
    expect(blocks[0]?.text).toBe('Static instructions above boundary')
    expect(blocks[0]?.cacheScope).toBe('org')
    expect(blocks[1]?.text).toBe('\n\nDynamic instructions below boundary')
    expect(blocks[1]?.cacheScope).toBe('org')
  })

  test('#4: refusal-fallback latch surfaces persistent footer line until cleared by /model', () => {
    setMainLoopModelOverride('claude-sonnet-4-6')
    setRefusalFallbackModelLatch({
      fallbackModel: 'claude-sonnet-4-6',
      previousOverride: 'claude-opus-4-6',
      previousAppStateModel: 'claude-opus-4-6',
    })
    const active = getActiveRefusalFallbackModel()
    expect(active?.fallbackModel).toBe('claude-sonnet-4-6')
    expect(getMainLoopModelOverride()).toBe('claude-sonnet-4-6')
    expect(formatRefusalFallbackFooterText('claude-sonnet-4-6')).toContain(
      'after a flagged message · /model',
    )
    expect(formatRefusalFallbackReason('Opus 4.6')).toBe(
      'automatically switched from Opus 4.6 after a message was flagged — run /model to switch back',
    )

    clearRefusalFallbackModelLatch('model_pick')
    expect(getActiveRefusalFallbackModel()).toBeUndefined()
  })

  test('#8: Cyber Verification Program access tier shows beside model name on claude.ai first-party account', () => {
    setSessionModelProgramBadges({
      'claude-opus-4-7': { message: 'Defense Access', variant: 'default' },
    })
    const badge = getModelProgramBadge('claude-opus-4-7', {
      provider: 'firstParty',
      isSubscriber: true,
    })
    expect(badge).toEqual({ text: 'Defense Access', isWarning: false })
    expect(formatProgramBadgeSuffix(badge)).toBe(' · Defense Access')

    // Hidden for non-subscriber or third-party provider
    expect(
      getModelProgramBadge('claude-opus-4-7', {
        provider: 'bedrock',
        isSubscriber: true,
      }),
    ).toBeUndefined()
    expect(
      getModelProgramBadge('claude-opus-4-7', {
        provider: 'firstParty',
        isSubscriber: false,
      }),
    ).toBeUndefined()
  })

  test('#419: ModelPicker enables search box when >25 primary models and matches names + model IDs', () => {
    const twentyFive = Array.from(
      { length: MODEL_PICKER_SEARCH_THRESHOLD },
      (_, i) => ({
        value: `model-${i}`,
        label: `Model ${i}`,
        description: '',
      }),
    )
    expect(shouldShowModelPickerSearch(twentyFive)).toBe(false)
    expect(
      shouldShowModelPickerSearch([
        ...twentyFive,
        { value: 'model-26', label: 'Model 26', description: '' },
      ]),
    ).toBe(true)

    const filtered = filterModelPickerOptions(
      [
        {
          value: 'claude-sonnet-5-5',
          label: 'Sonnet 5.5',
          description: '$3/$15 per Mtok',
        },
        {
          value: 'claude-opus-4-7',
          label: 'Opus 4.7',
          description: '$5/$25 per Mtok',
        },
      ],
      '5.5',
    )
    expect(filtered.map(o => o.value)).toEqual(['claude-sonnet-5-5'])

    const byId = filterModelPickerOptions(
      [
        {
          value: 'us.anthropic.claude-sonnet-5-5-v1:0',
          label: 'Work Sonnet',
          description: '',
        },
        {
          value: 'us.anthropic.claude-opus-4-7-v1:0',
          label: 'Work Opus',
          description: '',
        },
      ],
      'opus-4-7',
    )
    expect(byId.map(o => o.value)).toEqual([
      'us.anthropic.claude-opus-4-7-v1:0',
    ])
  })

  test('#421: /config includes Auto-compact window enum row matching /autocompact', () => {
    delete process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW
    const row = buildAutoCompactWindowConfigRow({
      effectiveModel: 'claude-sonnet-5-5',
      settingsData: {},
      setSettingsData: () => {},
    })
    expect(row).toBeDefined()
    expect(row?.id).toBe('autoCompactWindow')
    expect(row?.label).toBe('Auto-compact window')
    expect(row?.pickToCommit).toBe(true)
    expect(row?.options[0]).toBe('auto')
    expect(row?.optionLabel?.('400000')).toBe('400k tokens')
  })

  test('#437 & #84: Compact buffer (auto-compact off) is classified as buffer, not used space', () => {
    expect(isContextBufferCategoryName('Autocompact buffer')).toBe(true)
    expect(isContextBufferCategoryName('Compact buffer')).toBe(true)
    expect(isContextBufferCategoryName('Messages')).toBe(false)

    const md = formatContextAsMarkdownTable({
      model: 'claude-sonnet-4-6',
      totalTokens: 50_000,
      maxTokens: 200_000,
      rawMaxTokens: 200_000,
      percentage: 25,
      categories: [
        { name: 'Messages', tokens: 50_000, color: 'claude' },
        { name: 'Free space', tokens: 147_000, color: 'promptBorder' },
        { name: 'Compact buffer', tokens: 3_000, color: 'inactive' },
      ],
      gridRows: [],
      memoryFiles: [],
      mcpTools: [],
      agents: [],
      apiUsage: null,
      isAutoCompactEnabled: false,
    })
    expect(md).toContain('| Compact buffer | 3k | 1.5% |')
    // Compact buffer appears only once (as the buffer row, not duplicated in used categories)
    expect(md.split('| Compact buffer |').length - 1).toBe(1)
  })
})

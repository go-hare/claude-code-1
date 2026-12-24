import { APIError } from '@anthropic-ai/sdk/error'
import { SpanStatusCode, trace } from '@opentelemetry/api'
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { resetModelStringsForTestingOnly } from 'src/bootstrap/state.js'
import { shouldResetStreamIdleOnPing } from 'src/services/api/claude.js'
import {
  clearNoImageInputModelsForTests,
  createApiErrorAdapter,
  isModelMarkedNoImageInput,
  stripAllImageBlocksFromMessages,
} from 'src/services/api/claude/apiErrorAdaptation.js'
import {
  getAPIMetadata,
  getNonstreamingFallbackTimeoutMs,
} from 'src/services/api/claude/requestParams.js'
import {
  createParamsFromContext,
  normalizeSystemPromptBlocksForAPI,
} from 'src/services/api/claude/requestParamsBuilder.js'
import {
  isSessionFastModeDisabled,
  resolveEffectiveFastModeForRequest,
  setSessionFastModeDisabled,
} from 'src/services/api/claude/requestPrep.js'
import {
  buildCutShortErrorForMessage,
  buildSystemPromptBlocks,
} from 'src/services/api/claude/toolAndMediaHelpers.js'
import type {
  ApiRequestAdaptationState,
  NormalizedApiMessage,
  Options,
} from 'src/services/api/claude/types.js'
import { resolveFirstResponseTimeoutMs } from 'src/services/api/client.js'
import {
  getErrorMessageIfSchemaEnforcementFailed,
  isModelDoesNotSupportImageInputError,
  isSchemaEnforcementFailedStopReason,
} from 'src/services/api/errors.js'
import { resolveWebSearchModel } from 'src/tools/WebSearchTool/adapters/apiAdapter.js'
import {
  createOAuthRefreshLockFs,
  removeStaleOAuthRefreshLockDir,
} from 'src/utils/auth/oauthRefresh.js'
import { resolveCACertStoreSelection } from 'src/utils/caCerts.js'
import { getModelMaxOutputTokens } from 'src/utils/context.js'
import {
  stripNulBytes,
  stripNulBytesFromToolResultContent,
  stripNulBytesInPlace,
} from 'src/utils/messages/stripNulBytes.js'
import { asSystemPrompt } from 'src/utils/systemPromptType.js'
import {
  buildOTelToolNameMetadata,
  collectorTelemetryRoad,
  isSystemPromptLoggingEnabled,
  isToolNamesLoggingEnabled,
  type OTelCollectorLogEntry,
} from 'src/utils/telemetry/events.js'
import {
  logPluginsEnabledForSession,
  logSkillActivatedOTelEvent,
  sanitizeAttributionForOTel,
} from 'src/utils/telemetry/pluginTelemetry.js'
import {
  endInteractionSpan,
  endLLMRequestSpan,
  startInteractionSpan,
  startLLMRequestSpan,
} from 'src/utils/telemetry/sessionTracing.js'
import { resolveBedrockRegionPrefix } from '../bedrock.js'
import { firstPartyNameToCanonical } from '../canonicalName.js'
import { ALL_MODEL_CONFIGS, getOfficialMantleModelId } from '../configs.js'
import { getCatalogDefaultEffort } from '../effortCatalog.js'
import {
  canOpus56RunFastOnProvider,
  getDefaultOpusModel,
  getDefaultSonnetModel,
  getMarketingNameForModel,
  getPublicModelDisplayName,
  isNonCustomOpusModel,
  resolveOpusDefaultForFastMode,
} from '../model.js'
import {
  expandTigModelCosts,
  getDensableCatalogModel,
  modelHasCatalogCapability,
  resolveCatalogAlias,
} from '../modelCatalogCapabilities.js'
import { getModelFacts } from '../modelFacts.js'
import { preserveSavedModelAliasOn3P } from '../modelOptions.js'
import { getModelStrings } from '../modelStrings.js'

const SAVED_ENV_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_GATEWAY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_BEDROCK_REGION_PREFIX',
  'AWS_REGION',
  'CLAUDE_CODE_WEB_SEARCH_MODEL',
  'CLAUDE_CODE_ATTRIBUTION_HEADER',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_STREAM_IDLE_TIMEOUT_MS',
  'API_TIMEOUT_MS',
  'OTEL_LOG_SYSTEM_PROMPTS',
  'OTEL_LOG_TOOL_NAMES',
  'OTEL_LOG_TOOL_DETAILS',
  'CLAUDE_CODE_ENHANCED_TELEMETRY_BETA',
  'ENABLE_BETA_TRACING_DETAILED',
  'BETA_TRACING_ENDPOINT',
  'USER_TYPE',
  'CLAUDE_CODE_CERT_STORE',
  'NODE_OPTIONS',
] as const

const envBackup: Partial<Record<(typeof SAVED_ENV_KEYS)[number], string>> = {}
for (const key of SAVED_ENV_KEYS) {
  envBackup[key] = process.env[key]
}

afterEach(() => {
  for (const key of SAVED_ENV_KEYS) {
    if (envBackup[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = envBackup[key]
    }
  }
  resetModelStringsForTestingOnly()
  clearNoImageInputModelsForTests()
  setSessionFastModeDisabled(false)
  collectorTelemetryRoad.setRoad(null)
})

describe('2.1.354: Claude Opus 5.6 & Sonnet 5.6 catalog, pricing, Bedrock global prefix, schema_enforcement_failed', () => {
  test('catalog defines claude-opus-5-6 and claude-sonnet-5-6 with exact pricing, 1M context, 128K output, and medium default effort', () => {
    const opus56 = getDensableCatalogModel('claude-opus-5-6')
    const sonnet56 = getDensableCatalogModel('claude-sonnet-5-6')
    expect(opus56).toBeDefined()
    expect(sonnet56).toBeDefined()

    expect(opus56?.context?.window).toBe(1_000_000)
    expect(opus56?.context?.native_1m).toBe(true)
    expect(opus56?.max_output_tokens).toEqual({
      default: 128_000,
      upper: 128_000,
    })
    expect(opus56?.default_effort).toBe('medium')
    expect(opus56?.provider_ids.bedrock).toBe('us.anthropic.claude-opus-5-6')
    expect(opus56?.provider_ids.vertex).toBe('claude-opus-5-6')
    expect(opus56?.provider_ids.foundry).toBe('claude-opus-5-6')
    expect(opus56?.provider_ids.mantle).toBeNull()

    expect(sonnet56?.context?.window).toBe(1_000_000)
    expect(sonnet56?.context?.native_1m).toBe(true)
    expect(sonnet56?.max_output_tokens).toEqual({
      default: 128_000,
      upper: 128_000,
    })
    expect(sonnet56?.default_effort).toBe('medium')
    expect(sonnet56?.provider_ids.bedrock).toBe(
      'us.anthropic.claude-sonnet-5-6',
    )
    expect(sonnet56?.provider_ids.vertex).toBe('claude-sonnet-5-6')
    expect(sonnet56?.provider_ids.foundry).toBe('claude-sonnet-5-6')
    expect(sonnet56?.provider_ids.mantle).toBeNull()

    const costs = expandTigModelCosts()
    expect(costs['claude-opus-5-6']).toMatchObject({
      inputTokens: 4,
      outputTokens: 20,
      promptCacheReadTokens: 0.2,
    })
    expect(costs['claude-sonnet-5-6']).toMatchObject({
      inputTokens: 2,
      outputTokens: 10,
      promptCacheReadTokens: 0.1,
    })

    expect(getModelMaxOutputTokens('claude-opus-5-6').default).toBe(128_000)
    expect(getModelMaxOutputTokens('claude-sonnet-5-6').default).toBe(128_000)
    expect(getCatalogDefaultEffort('claude-opus-5-6')).toBe('medium')
    expect(getCatalogDefaultEffort('claude-sonnet-5-6')).toBe('medium')
    expect(
      modelHasCatalogCapability('claude-opus-5-6', 'adaptive_thinking'),
    ).toBe(true)
    expect(
      modelHasCatalogCapability('claude-opus-5-6', 'rejects_disabled_thinking'),
    ).toBe(true)
    expect(
      modelHasCatalogCapability('claude-opus-5-6', 'vertex_fast_mode'),
    ).toBe(true)
    expect(
      modelHasCatalogCapability(
        'claude-sonnet-5-6',
        'rejects_disabled_thinking',
      ),
    ).toBe(true)
  })

  test('provider aliases route default/bedrock/vertex/foundry to 5.6 while mantle and gateway stay on 5.5', () => {
    expect(ALL_MODEL_CONFIGS.opus56.firstParty).toBe('claude-opus-5-6')
    expect(ALL_MODEL_CONFIGS.sonnet56.firstParty).toBe('claude-sonnet-5-6')
    expect(getOfficialMantleModelId('opus56')).toBeNull()
    expect(getOfficialMantleModelId('sonnet56')).toBeNull()

    expect(resolveCatalogAlias('opus')).toBe('claude-opus-5-6')
    expect(resolveCatalogAlias('sonnet')).toBe('claude-sonnet-5-6')
    expect(resolveCatalogAlias('opus', 'bedrock')).toBe('claude-opus-5-6')
    expect(resolveCatalogAlias('sonnet', 'bedrock')).toBe('claude-sonnet-5-6')
    expect(resolveCatalogAlias('sonnet', 'foundry')).toBe('claude-sonnet-5-6')
    expect(resolveCatalogAlias('opus', 'mantle')).toBe('claude-opus-5-5')
    expect(resolveCatalogAlias('sonnet', 'mantle')).toBe('claude-sonnet-5-5')
    expect(resolveCatalogAlias('opus', 'gateway')).toBe('claude-opus-5-5')
    expect(resolveCatalogAlias('sonnet', 'gateway')).toBe('claude-sonnet-5-5')

    expect(getDefaultOpusModel()).toBe('claude-opus-5-6')
    expect(getDefaultSonnetModel()).toBe('claude-sonnet-5-6')
    expect(firstPartyNameToCanonical('global.anthropic.claude-opus-5-6')).toBe(
      'claude-opus-5-6',
    )
    expect(firstPartyNameToCanonical('anthropic.claude-sonnet-5-6')).toBe(
      'claude-sonnet-5-6',
    )
    expect(getPublicModelDisplayName('claude-opus-5-6')).toBe('Opus 5.6')
    expect(getPublicModelDisplayName('claude-sonnet-5-6')).toBe('Sonnet 5.6')
    expect(getMarketingNameForModel('claude-opus-5-6')).toBe('Opus 5.6')
    expect(getMarketingNameForModel('claude-sonnet-5-6')).toBe('Sonnet 5.6')
    expect(isNonCustomOpusModel('claude-opus-5-6')).toBe(true)
    expect(getModelFacts('claude-opus-5-6').unclampedButBilledPast200k).toBe(
      true,
    )
  })

  test('Opus 5.6 fast mode supported on Vertex/GCP and falls back to Opus 5.5 on 1P when fast mode is on', () => {
    expect(canOpus56RunFastOnProvider('vertex')).toBe(true)
    expect(canOpus56RunFastOnProvider('anthropicGoogleCloud')).toBe(true)
    expect(canOpus56RunFastOnProvider('firstParty')).toBe(false)

    expect(
      resolveOpusDefaultForFastMode('claude-opus-5-6', {
        fastModeOn: true,
        provider: 'firstParty',
      }),
    ).toBe('claude-opus-5-5')
    expect(
      resolveOpusDefaultForFastMode('claude-opus-5-6[1m]', {
        fastModeOn: true,
        provider: 'firstParty',
      }),
    ).toBe('claude-opus-5-5[1m]')
    expect(
      resolveOpusDefaultForFastMode('claude-opus-5-6', {
        fastModeOn: true,
        provider: 'vertex',
      }),
    ).toBe('claude-opus-5-6')
    expect(
      resolveOpusDefaultForFastMode('claude-opus-5-6', {
        fastModeOn: false,
        provider: 'firstParty',
      }),
    ).toBe('claude-opus-5-6')
  })

  test('ANTHROPIC_BEDROCK_REGION_PREFIX=global moves Bedrock model strings to global profiles', () => {
    process.env.CLAUDE_CODE_USE_BEDROCK = '1'
    process.env.AWS_REGION = 'eu-central-1'
    process.env.ANTHROPIC_BEDROCK_REGION_PREFIX = 'global'
    resetModelStringsForTestingOnly()

    expect(resolveBedrockRegionPrefix('eu-central-1')).toBe('global')
    const strings = getModelStrings()
    expect(strings.opus56).toBe('global.anthropic.claude-opus-5-6')
    expect(strings.sonnet56).toBe('global.anthropic.claude-sonnet-5-6')
  })

  test('stop_reason schema_enforcement_failed is handled cleanly without crashing or returning undefined', () => {
    expect(
      isSchemaEnforcementFailedStopReason('schema_enforcement_failed'),
    ).toBe(true)
    expect(isSchemaEnforcementFailedStopReason('end_turn')).toBe(false)

    const errMsg = getErrorMessageIfSchemaEnforcementFailed(
      'schema_enforcement_failed',
    )
    expect(errMsg).toBeDefined()
    expect(errMsg?.isApiErrorMessage).toBe(true)
    expect(JSON.stringify(errMsg?.message.content)).toContain(
      'schema_enforcement_failed',
    )

    const cutShort = buildCutShortErrorForMessage(
      'schema_enforcement_failed',
      128_000,
      500,
    )
    expect(cutShort).toBeDefined()
    expect(cutShort?.isApiErrorMessage).toBe(true)
  })
})

describe('2.1.349: CLAUDE_CODE_WEB_SEARCH_MODEL override', () => {
  test('uses CLAUDE_CODE_WEB_SEARCH_MODEL when set (explicit ID or alias)', () => {
    const explicit = resolveWebSearchModel({
      CLAUDE_CODE_WEB_SEARCH_MODEL: 'claude-sonnet-5-6',
    })
    expect(explicit).toEqual({
      model: 'claude-sonnet-5-6',
      useHaiku: false,
      fromEnvOverride: true,
    })

    const alias = resolveWebSearchModel({
      CLAUDE_CODE_WEB_SEARCH_MODEL: 'opus',
    })
    expect(alias.model).toBe('claude-opus-5-6')
    expect(alias.fromEnvOverride).toBe(true)
  })
})

describe('2.1.346 / 2.1.347 / 2.1.352: OpenTelemetry & Gateway attribution enhancements', () => {
  test('llm_request span strips [1m], logs OTEL_LOG_SYSTEM_PROMPTS & OTEL_LOG_TOOL_DETAILS, sets messageId as gen_ai.response.id on success, and records error.type + ERROR status on failure', () => {
    process.env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA = '1'
    process.env.ENABLE_BETA_TRACING_DETAILED = '1'
    process.env.BETA_TRACING_ENDPOINT = 'http://127.0.0.1:4318'
    process.env.USER_TYPE = 'ant'
    process.env.OTEL_LOG_SYSTEM_PROMPTS = '1'
    process.env.OTEL_LOG_TOOL_DETAILS = '1'

    const recordedSpans: Array<{
      name: string
      attrs: Record<string, unknown>
      status?: { code: number; message?: string }
    }> = []

    const origGetTracer = trace.getTracer.bind(trace)
    ;(trace as { getTracer: typeof trace.getTracer }).getTracer = (() => ({
      startSpan(name: string, opts?: { attributes?: Record<string, unknown> }) {
        const entry: {
          name: string
          attrs: Record<string, unknown>
          status?: { code: number; message?: string }
        } = {
          name,
          attrs: { ...(opts?.attributes ?? {}) },
        }
        recordedSpans.push(entry)
        const spanId = `span-${recordedSpans.length}`
        return {
          spanContext: () => ({
            traceId: '1234567890abcdef1234567890abcdef',
            spanId,
            traceFlags: 1,
          }),
          setAttribute(k: string, v: unknown) {
            entry.attrs[k] = v
          },
          setAttributes(a: Record<string, unknown>) {
            Object.assign(entry.attrs, a)
          },
          setStatus(s: { code: number; message?: string }) {
            entry.status = s
          },
          addEvent() {},
          addLink() {},
          end() {},
        }
      },
    })) as unknown as typeof trace.getTracer

    try {
      // Successful LLM request
      const okSpan = startLLMRequestSpan('claude-opus-5-6[1m]', {
        customSystemPrompt: 'Be concise.',
        appendSystemPrompt: 'Always cite line numbers.',
        toolNames: ['Bash', 'Read', 'mcp__github__list_issues'],
      })
      endLLMRequestSpan(okSpan, {
        success: true,
        requestId: 'req_123',
        messageId: 'msg_abc999',
        inputTokens: 100,
        outputTokens: 50,
      })

      const ok = recordedSpans.find(s => s.name === 'claude_code.llm_request')
      expect(ok?.attrs['gen_ai.request.model']).toBe('claude-opus-5-6')
      expect(ok?.attrs['gen_ai.response.id']).toBe('msg_abc999')
      expect(ok?.attrs['request_id']).toBe('req_123')
      expect(ok?.attrs['system_prompt.custom']).toBe('Be concise.')
      expect(ok?.attrs['system_prompt.append']).toBe(
        'Always cite line numbers.',
      )
      expect(ok?.attrs['tool_names']).toEqual([
        'Bash',
        'Read',
        'mcp__github__list_issues',
      ])

      // Failed LLM request: gen_ai.response.id must be absent, error.type + ERROR status set
      delete process.env.OTEL_LOG_SYSTEM_PROMPTS
      delete process.env.OTEL_LOG_TOOL_DETAILS
      const failSpan = startLLMRequestSpan('claude-sonnet-5-6[1m]', {
        customSystemPrompt: 'Should NOT log when off',
        toolNames: ['Bash'],
      })
      endLLMRequestSpan(failSpan, {
        success: false,
        statusCode: 529,
        requestId: 'req_fail',
        messageId: 'msg_should_not_appear',
        error: 'Overloaded',
        errorType: 'overloaded_error',
      })
      const fail = recordedSpans[1]
      expect(fail?.attrs['gen_ai.request.model']).toBe('claude-sonnet-5-6')
      expect(fail?.attrs['gen_ai.response.id']).toBeUndefined()
      expect(fail?.attrs['error.type']).toBe('overloaded_error')
      expect(fail?.status?.code).toBe(SpanStatusCode.ERROR)
      expect(fail?.attrs['system_prompt.custom']).toBeUndefined()
      expect(fail?.attrs['tool_names']).toBeUndefined()

      // Failed interaction turn records error.type + ERROR status
      startInteractionSpan('hello')
      endInteractionSpan({
        success: false,
        error: 'API error',
        errorType: 'api_error',
      })
      const interaction = recordedSpans.find(
        s => s.name === 'claude_code.interaction',
      )
      expect(interaction?.attrs['error.type']).toBe('api_error')
      expect(interaction?.status?.code).toBe(SpanStatusCode.ERROR)
    } finally {
      ;(trace as { getTracer: typeof trace.getTracer }).getTracer =
        origGetTracer
    }
  })

  test('OTEL_LOG_TOOL_NAMES logs MCP/skill/plugin names without tool inputs on tool, skill_activated, and plugin_loaded events', async () => {
    expect(isSystemPromptLoggingEnabled({})).toBe(false)
    expect(isSystemPromptLoggingEnabled({ OTEL_LOG_SYSTEM_PROMPTS: '1' })).toBe(
      true,
    )
    expect(isToolNamesLoggingEnabled({})).toBe(false)
    expect(isToolNamesLoggingEnabled({ OTEL_LOG_TOOL_NAMES: '1' })).toBe(true)

    expect(buildOTelToolNameMetadata('mcp__github__create_issue', {})).toEqual(
      {},
    )
    expect(
      buildOTelToolNameMetadata('mcp__github__create_issue', {
        OTEL_LOG_TOOL_NAMES: '1',
      }),
    ).toEqual({
      mcp_server_name: 'github',
      mcp_tool_name: 'create_issue',
    })

    const captured: OTelCollectorLogEntry[] = []
    collectorTelemetryRoad.setRoad({
      send: async entry => {
        captured.push(entry)
      },
    })

    // Without OTEL_LOG_TOOL_NAMES: third-party names are redacted
    await logSkillActivatedOTelEvent(
      {
        skillName: 'acme:deploy',
        pluginName: 'acme',
        isOfficial: false,
      },
      {},
    )
    expect(captured.at(-1)?.event).toBe('skill_activated')
    expect(captured.at(-1)?.attributes.skill_name).toBe('custom')
    expect(captured.at(-1)?.attributes.plugin_name).toBe('third-party')

    // With OTEL_LOG_TOOL_NAMES=1: real names logged without inputs
    process.env.OTEL_LOG_TOOL_NAMES = '1'
    await logSkillActivatedOTelEvent({
      skillName: 'acme:deploy',
      pluginName: 'acme',
      isOfficial: false,
    })
    expect(captured.at(-1)?.event).toBe('skill_activated')
    expect(captured.at(-1)?.attributes.skill_name).toBe('acme:deploy')
    expect(captured.at(-1)?.attributes.plugin_name).toBe('acme')

    logPluginsEnabledForSession(
      [
        {
          name: 'acme-tools',
          path: '/tmp/acme-tools',
          source: 'acme-tools@corp-mkt',
          repository: 'acme-tools@corp-mkt',
          enabled: true,
          manifest: { name: 'acme-tools', description: 'test' },
        } as never,
      ],
      null,
      [],
    )
    await new Promise(r => setTimeout(r, 10))
    const pluginLoaded = captured.find(e => e.event === 'plugin_loaded')
    expect(pluginLoaded).toBeDefined()
    expect(pluginLoaded?.attributes.plugin_name).toBe('acme-tools')
    expect(pluginLoaded?.attributes.marketplace_name).toBe('corp-mkt')

    expect(
      sanitizeAttributionForOTel('agent:custom:acme:worker', {
        attributionPlugin: 'acme',
        attributionSkill: 'acme:deploy',
      }),
    ).toMatchObject({
      attributionPlugin: 'acme',
      attributionSkill: 'acme:deploy',
    })
  })

  test('Gateway metadata.user_id includes cc_entrypoint unless CLAUDE_CODE_ATTRIBUTION_HEADER=0', () => {
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.corp.internal'
    process.env.CLAUDE_CODE_ENTRYPOINT = 'claude-vscode'
    delete process.env.CLAUDE_CODE_ATTRIBUTION_HEADER

    const withAttr = JSON.parse(getAPIMetadata().user_id) as Record<
      string,
      unknown
    >
    expect(withAttr.cc_entrypoint).toBe('claude-vscode')

    process.env.CLAUDE_CODE_ATTRIBUTION_HEADER = '0'
    const withoutAttr = JSON.parse(getAPIMetadata().user_id) as Record<
      string,
      unknown
    >
    expect(withoutAttr.cc_entrypoint).toBeUndefined()
  })
})

describe('#61/#62: Stream idle timeout & keep-alive pings', () => {
  test('Foundry, Vertex, and Bedrock keep resetting idle timer on keep-alive pings past 30', () => {
    expect(
      shouldResetStreamIdleOnPing({
        provider: 'foundry',
        consecutivePingCount: 100,
      }),
    ).toBe(true)
    expect(
      shouldResetStreamIdleOnPing({
        provider: 'vertex',
        consecutivePingCount: 100,
      }),
    ).toBe(true)
    expect(
      shouldResetStreamIdleOnPing({
        provider: 'bedrock',
        consecutivePingCount: 100,
      }),
    ).toBe(true)
    expect(
      shouldResetStreamIdleOnPing({
        provider: 'firstParty',
        consecutivePingCount: 30,
      }),
    ).toBe(true)
    expect(
      shouldResetStreamIdleOnPing({
        provider: 'firstParty',
        consecutivePingCount: 31,
      }),
    ).toBe(false)
  })

  test('first-response timeout defaults to 5 minutes on custom base URLs/gateways/3P and honors CLAUDE_STREAM_IDLE_TIMEOUT_MS', () => {
    expect(
      resolveFirstResponseTimeoutMs({ provider: 'bedrock', env: {} }),
    ).toBe(300_000)
    expect(resolveFirstResponseTimeoutMs({ provider: 'vertex', env: {} })).toBe(
      300_000,
    )
    expect(
      resolveFirstResponseTimeoutMs({ provider: 'foundry', env: {} }),
    ).toBe(300_000)
    expect(
      resolveFirstResponseTimeoutMs({ provider: 'gateway', env: {} }),
    ).toBe(300_000)
    expect(
      resolveFirstResponseTimeoutMs({
        provider: 'firstParty',
        env: { ANTHROPIC_BASE_URL: 'https://proxy.example.com' },
      }),
    ).toBe(300_000)
    expect(
      resolveFirstResponseTimeoutMs({
        provider: 'vertex',
        env: { CLAUDE_STREAM_IDLE_TIMEOUT_MS: '600000' },
      }),
    ).toBe(600_000)
    expect(
      resolveFirstResponseTimeoutMs({ provider: 'firstParty', env: {} }),
    ).toBe(600_000)

    process.env.CLAUDE_CODE_USE_BEDROCK = '1'
    expect(getNonstreamingFallbackTimeoutMs()).toBe(900_000)
    process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS = '300000'
    expect(getNonstreamingFallbackTimeoutMs()).toBe(300_000)
  })
})

describe('#63, #65, #173: Image input rejection recovery, NUL byte stripping, whitespace-only system prompt', () => {
  test('#63: strips images and retries when model returns "does not support image input"', () => {
    const err = new APIError(
      400,
      {
        type: 'error',
        error: {
          type: 'invalid_request_error',
          message: 'This model does not support image input.',
        },
      },
      '400 This model does not support image input.',
      new Headers(),
    )
    expect(isModelDoesNotSupportImageInputError(err)).toBe(true)

    const initialMessages = [
      {
        type: 'user',
        uuid: 'u1',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'Look at this screenshot' },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'AAAA',
              },
            },
            {
              type: 'tool_result',
              tool_use_id: 't1',
              content: [
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: 'image/png',
                    data: 'BBBB',
                  },
                },
              ],
            },
          ],
        },
      },
    ] as unknown as NormalizedApiMessage[]

    const direct = stripAllImageBlocksFromMessages(initialMessages)
    expect(direct.removedCount).toBe(2)
    expect(JSON.stringify(direct.messages)).not.toContain('"type":"image"')

    const state = {
      messagesForAPI: initialMessages,
      midConvFallback: null,
      system: [],
      betas: [],
      strippedBedrockBetas: new Set<string>(),
      lastRequestBedrockBetas: [],
      effort: undefined,
      loggedEffortClamp: false,
      lastSentBindingControls: false,
      lastSentTokenCount: false,
      lastBindingControlsOnThirdParty: false,
      lastSentDisabledThinking: false,
      lastSentClearToolUses: false,
      clearToolUsesDisabledForRequest: false,
      prefixLockStripAttempt: 0,
      context1mBetaRetryPhase: 'idle',
      targetedMediaStripCounts: new Map<string, number>(),
      toolSchemaResolver: { resolve: () => undefined },
    } as unknown as ApiRequestAdaptationState

    const adapter = createApiErrorAdapter({
      options: {
        model: 'text-only-gateway-model',
        querySource: 'repl_main_thread',
      } as Options,
      resolvedModel: 'text-only-gateway-model',
      sessionIdForMediaCap: 'sess-1',
      mediaTakenOut: [],
      useSearchExtraTools: false,
      filteredTools: [],
      buildSystem: () => [],
      state,
    })

    expect(adapter(err)).toBe('retry:strip-unsupported-images')
    expect(isModelMarkedNoImageInput('text-only-gateway-model')).toBe(true)
    expect(JSON.stringify(state.messagesForAPI)).not.toContain('"type":"image"')
  })

  test('#65: strips NUL bytes from tool outputs and wire API messages', () => {
    expect(stripNulBytes('a.txt\0b.txt\0c.txt')).toBe('a.txtb.txtc.txt')
    expect(stripNulBytes('clean text')).toBe('clean text')

    expect(stripNulBytesFromToolResultContent('foo\0bar')).toBe('foobar')
    const blocks = [
      { type: 'text', text: 'file1\0file2' },
      { type: 'image', source: { type: 'base64', data: 'abc' } },
    ]
    const cleanedBlocks = stripNulBytesFromToolResultContent(blocks)
    expect((cleanedBlocks[0] as { text: string }).text).toBe('file1file2')

    const wire = [
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: '1', content: 'x\0y\0z' },
        ],
      },
    ]
    stripNulBytesInPlace(wire)
    expect((wire[0]!.content[0] as { content: string }).content).toBe('xyz')
  })

  test('#173: normalizes/omits whitespace-only system prompts so API never receives empty blocks', () => {
    expect(normalizeSystemPromptBlocksForAPI('   \n\t  ')).toBeUndefined()
    expect(
      normalizeSystemPromptBlocksForAPI([{ type: 'text', text: '   \n  ' }]),
    ).toBeUndefined()
    expect(
      normalizeSystemPromptBlocksForAPI([
        { type: 'text', text: '   ' },
        { type: 'text', text: 'Real prompt' },
      ]),
    ).toEqual([{ type: 'text', text: 'Real prompt' }])

    const built = buildSystemPromptBlocks(asSystemPrompt(['   \n\t  ']), true)
    expect(built).toEqual([])

    const paramsBuilder = createParamsFromContext({
      messages: [],
      thinkingConfig: { type: 'disabled' },
      options: {
        model: 'claude-sonnet-5-6',
        querySource: 'repl_main_thread',
      } as Options,
      resolvedModel: 'claude-sonnet-5-6',
      isAgenticQuery: false,
      useBetas: false,
      allTools: [],
      afkHeaderLatched: false,
      fastModeHeaderLatched: false,
      state: {
        messagesForAPI: [
          {
            type: 'user',
            uuid: 'u1',
            message: {
              role: 'user',
              content: [
                {
                  type: 'tool_result',
                  tool_use_id: 't1',
                  content: 'find\0output\0here',
                },
              ],
            },
          },
        ] as unknown as NormalizedApiMessage[],
        midConvFallback: null,
        system: [{ type: 'text', text: '   \t\n ' }],
        betas: [],
        strippedBedrockBetas: new Set<string>(),
        lastRequestBedrockBetas: [],
        effort: undefined,
        loggedEffortClamp: false,
        lastSentBindingControls: false,
        lastSentTokenCount: false,
        lastBindingControlsOnThirdParty: false,
        lastSentDisabledThinking: false,
        lastSentClearToolUses: false,
        clearToolUsesDisabledForRequest: false,
        prefixLockStripAttempt: 0,
        context1mBetaRetryPhase: 'idle',
        targetedMediaStripCounts: new Map<string, number>(),
        toolSchemaResolver: { resolve: () => undefined },
      } as unknown as ApiRequestAdaptationState,
    })

    const wireParams = paramsBuilder({
      model: 'claude-sonnet-5-6',
      thinkingConfig: { type: 'disabled' },
    })
    expect('system' in wireParams).toBe(false)
    expect(JSON.stringify(wireParams.messages)).not.toContain('\\u0000')
    expect(JSON.stringify(wireParams.messages)).toContain('findoutputhere')
  })
})

describe('#88, #93, #55/#60: OAuth lock cleanup, CA cert store, 3P alias preservation, fast mode off', () => {
  test('#88: removes non-empty stale .oauth_refresh.lock directory without ENOTEMPTY', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oauth-lock-357-'))
    const lockPath = join(dir, '.oauth_refresh.lock')
    try {
      mkdirSync(lockPath, { recursive: true })
      writeFileSync(join(lockPath, 'leftover.owner'), 'pid=99999')
      expect(existsSync(lockPath)).toBe(true)

      const lockFs = createOAuthRefreshLockFs()
      lockFs.rmdirSync(lockPath)
      expect(existsSync(lockPath)).toBe(false)

      // Also verify async rmdir callback path
      mkdirSync(lockPath, { recursive: true })
      writeFileSync(join(lockPath, 'leftover2.owner'), 'pid=88888')
      await new Promise<void>((resolve, reject) => {
        lockFs.rmdir(lockPath, err => (err ? reject(err) : resolve()))
      })
      expect(existsSync(lockPath)).toBe(false)

      // Direct helper
      mkdirSync(lockPath, { recursive: true })
      writeFileSync(join(lockPath, 'leftover3.owner'), 'pid=77777')
      removeStaleOAuthRefreshLockDir(lockPath)
      expect(existsSync(lockPath)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('#93: NODE_OPTIONS=--use-system-ca keeps bundled roots unless CLAUDE_CODE_CERT_STORE=system is explicitly set', () => {
    const withUseSystemCa = resolveCACertStoreSelection({
      NODE_OPTIONS: '--use-system-ca',
    })
    expect(withUseSystemCa.includeSystem).toBe(true)
    expect(withUseSystemCa.includeBundled).toBe(true)
    expect(withUseSystemCa.explicitSystemOnly).toBe(false)

    const explicitSystemOnly = resolveCACertStoreSelection({
      NODE_OPTIONS: '--use-system-ca',
      CLAUDE_CODE_CERT_STORE: 'system',
    })
    expect(explicitSystemOnly.includeSystem).toBe(true)
    expect(explicitSystemOnly.includeBundled).toBe(false)
    expect(explicitSystemOnly.explicitSystemOnly).toBe(true)

    const bothExplicit = resolveCACertStoreSelection({
      CLAUDE_CODE_CERT_STORE: 'bundled,system',
    })
    expect(bothExplicit.includeSystem).toBe(true)
    expect(bothExplicit.includeBundled).toBe(true)
    expect(bothExplicit.explicitSystemOnly).toBe(false)
  })

  test('#55: preserveSavedModelAliasOn3P preserves saved sonnet / opus[1m] aliases on 3P providers', () => {
    const base3POptions = [
      { value: null, label: 'Default', description: 'Default' },
      {
        value: 'us.anthropic.claude-sonnet-5-6',
        label: 'Sonnet',
        description: 'Sonnet 5.6',
      },
      {
        value: 'us.anthropic.claude-opus-5-6[1m]',
        label: 'Opus (1M context)',
        description: 'Opus 5.6',
      },
    ]

    process.env.CLAUDE_CODE_USE_BEDROCK = '1'
    resetModelStringsForTestingOnly()

    const withSonnetAlias = preserveSavedModelAliasOn3P(
      base3POptions,
      'sonnet',
      'bedrock',
    )
    expect(withSonnetAlias[1]?.value).toBe('sonnet')
    expect(withSonnetAlias[2]?.value).toBe('us.anthropic.claude-opus-5-6[1m]')

    const withOpus1mAlias = preserveSavedModelAliasOn3P(
      base3POptions,
      'opus[1m]',
      'bedrock',
    )
    expect(withOpus1mAlias[2]?.value).toBe('opus[1m]')

    // First-party leaves options untouched
    expect(
      preserveSavedModelAliasOn3P(base3POptions, 'sonnet', 'firstParty'),
    ).toBe(base3POptions)
  })

  test('#60: toggling fast mode off immediately clears fast mode for rest of turn and subagents', () => {
    expect(isSessionFastModeDisabled()).toBe(false)
    expect(resolveEffectiveFastModeForRequest(true)).toBe(true)
    expect(resolveEffectiveFastModeForRequest(true, () => false)).toBe(false)

    setSessionFastModeDisabled(true)
    expect(isSessionFastModeDisabled()).toBe(true)
    expect(resolveEffectiveFastModeForRequest(true)).toBe(false)
    expect(resolveEffectiveFastModeForRequest(true, () => true)).toBe(false)

    setSessionFastModeDisabled(false)
    expect(resolveEffectiveFastModeForRequest(true)).toBe(true)
  })
})

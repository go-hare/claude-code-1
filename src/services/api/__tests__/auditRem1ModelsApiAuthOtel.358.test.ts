import { SpanStatusCode, trace } from '@opentelemetry/api'
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import type { BetaUsage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import {
  getOptionalApiFeaturesDisabledUntilClear,
  markOptionalApiFeaturesDisabledUntilClear,
  resetRequestLatches,
} from 'src/bootstrap/state/requestAndLatches.js'
import { resetModelStringsForTestingOnly } from 'src/bootstrap/state.js'
import { readSessionCwdFromTranscript } from 'src/cli/handlers/purgeProject.js'
import {
  addToTotalSessionCost,
  getTotalCost,
  getTotalInputTokens,
  getTotalOutputTokens,
  resetCostState,
  resetCountedResponseUsage,
} from 'src/cost-tracker.js'
import { logPermissionDecision } from 'src/hooks/toolPermission/permissionLogging.js'
import {
  getBedrockLongRequestMaxRetries,
  getNonstreamingFallbackTimeoutMs,
} from 'src/services/api/claude/requestParams.js'
import { createParamsFromContext } from 'src/services/api/claude/requestParamsBuilder.js'
import {
  isSessionFastModeDisabled,
  resolveEffectiveFastModeForRequest,
  setSessionFastModeDisabled,
} from 'src/services/api/claude/requestPrep.js'
import type {
  ApiRequestAdaptationState,
  NormalizedApiMessage,
  Options,
} from 'src/services/api/claude/types.js'
import type { Tool, ToolUseContext } from 'src/Tool.js'
import {
  beginOAuthRefreshPost,
  checkAndRefreshOAuthTokenIfNeeded,
  resetOAuthRefreshHoldForTesting,
} from 'src/utils/auth/oauthRefresh.js'
import { warnIfUnexpandedClaudeConfigDir } from 'src/utils/config/storage.js'
import { getVertexRegionForModel } from 'src/utils/envUtils.js'
import {
  isFastModeSupportedByModel,
  resolveVertexRegionForModel,
} from 'src/utils/fastMode.js'
import { writeFileSyncAndFlush_DEPRECATED } from 'src/utils/file.js'
import {
  getFsImplementation,
  setFsImplementation,
  setOriginalFsImplementation,
} from 'src/utils/fsOperations.js'
import {
  getHeldOAuthRefreshTimeoutMs,
  OAUTH_REFRESH_SHORT_CMD_CAP_MS,
  OAUTH_REFRESH_WAIT_MS,
} from 'src/utils/gracefulShutdown.js'
import {
  ImageResizeError,
  maybeResizeAndDownsampleImageBuffer,
} from 'src/utils/imageResizer.js'
import {
  isGenuineBedrockEndpoint,
  isGovCloudBedrockEndpoint,
} from 'src/utils/model/providers.js'
import {
  COST_TIER_8_40,
  getModelCosts,
  getOpus46CostTier,
} from 'src/utils/modelCost.js'
import { getFastModeCostTier } from 'src/utils/modelCostTiers.js'
import { createSessionHost, runWithSession } from 'src/utils/sessionHost.js'
import { createRootSession } from 'src/utils/sessionRoot.js'
import { resolveStreamIdleTimeoutMs } from 'src/utils/streamWatchdogGates.js'
import {
  collectorTelemetryRoad,
  type OTelCollectorLogEntry,
} from 'src/utils/telemetry/events.js'
import { parseOtlpEndpointAuth } from 'src/utils/telemetry/otlpHttpAgent.js'
import { logSkillActivatedOTelEvent } from 'src/utils/telemetry/pluginTelemetry.js'
import {
  endInteractionSpan,
  startInteractionSpan,
  startLLMRequestSpan,
} from 'src/utils/telemetry/sessionTracing.js'

const SAVED_ENV_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_DISABLE_FAST_MODE',
  'CLAUDE_CODE_EXTRA_BODY',
  'CLAUDE_CODE_RETRY_WATCHDOG',
  'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
  'CLAUDE_STREAM_IDLE_TIMEOUT_MS',
  'API_TIMEOUT_MS',
  'OTEL_LOG_TOOL_NAMES',
  'OTEL_LOG_TOOL_DETAILS',
  'OTEL_LOG_SYSTEM_PROMPTS',
  'CLAUDE_CODE_ENHANCED_TELEMETRY_BETA',
  'ENABLE_BETA_TRACING_DETAILED',
  'BETA_TRACING_ENDPOINT',
  'USER_TYPE',
] as const

const envBackup: Partial<Record<(typeof SAVED_ENV_KEYS)[number], string>> = {}
for (const key of SAVED_ENV_KEYS) {
  envBackup[key] = process.env[key]
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function clearProviderEnvs(): void {
  delete process.env.CLAUDE_CODE_USE_BEDROCK
  delete process.env.CLAUDE_CODE_USE_VERTEX
  delete process.env.CLAUDE_CODE_USE_FOUNDRY
  delete process.env.CLAUDE_CODE_USE_MANTLE
  delete process.env.CLAUDE_CODE_USE_GATEWAY
  delete process.env.CLAUDE_CODE_USE_ANTHROPIC_AWS
  delete process.env.CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD
  delete process.env.CLAUDE_CODE_DISABLE_FAST_MODE
}

afterEach(() => {
  for (const key of SAVED_ENV_KEYS) {
    if (envBackup[key] === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = envBackup[key]
    }
  }
  setOriginalFsImplementation()
  resetModelStringsForTestingOnly()
  resetRequestLatches()
  setSessionFastModeDisabled(false)
  resetCostState()
  resetCountedResponseUsage()
  resetOAuthRefreshHoldForTesting()
  collectorTelemetryRoad.setRoad(null)
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      chmodSync(dir, 0o755)
    } catch {
      // ignore
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Rem-1 P0-1: Opus 5.6 fast mode routing & $8/$40 pricing', () => {
  test('isFastModeSupportedByModel blocks Opus 5.6 on firstParty and allows it on vertex and anthropicGoogleCloud', () => {
    clearProviderEnvs()
    // firstParty: Opus 5.6 must NOT match the 'opus-5' fallthrough
    expect(isFastModeSupportedByModel('claude-opus-5-6')).toBe(false)
    expect(isFastModeSupportedByModel('claude-opus-5-6[1m]')).toBe(false)
    // Opus 5.5 and Opus 5 still support fast mode on firstParty
    expect(isFastModeSupportedByModel('claude-opus-5-5')).toBe(true)
    expect(isFastModeSupportedByModel('claude-opus-5')).toBe(true)

    // vertex: Opus 5.6 has vertex_fast_mode capability
    process.env.CLAUDE_CODE_USE_VERTEX = '1'
    expect(isFastModeSupportedByModel('claude-opus-5-6')).toBe(true)
    expect(isFastModeSupportedByModel('claude-opus-5-5')).toBe(false)

    // anthropicGoogleCloud: Opus 5.6 also runs fast
    delete process.env.CLAUDE_CODE_USE_VERTEX
    process.env.CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD = '1'
    expect(isFastModeSupportedByModel('claude-opus-5-6')).toBe(true)
    expect(isFastModeSupportedByModel('claude-opus-5-5')).toBe(false)

    // bedrock: never fast
    delete process.env.CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD
    process.env.CLAUDE_CODE_USE_BEDROCK = '1'
    expect(isFastModeSupportedByModel('claude-opus-5-6')).toBe(false)
  })

  test('getFastModeCostTier, getOpus46CostTier, and getModelCosts all price Opus 5.6 fast mode at $8/$40', () => {
    expect(getFastModeCostTier('claude-opus-5-6')).toEqual(COST_TIER_8_40)
    expect(getOpus46CostTier(true, 'claude-opus-5-6')).toEqual(COST_TIER_8_40)
    expect(getOpus46CostTier(true, 'claude-opus-5-6[1m]')).toEqual(
      COST_TIER_8_40,
    )
    const fastUsage = {
      input_tokens: 1000,
      output_tokens: 500,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      speed: 'fast',
    } as unknown as BetaUsage
    expect(getModelCosts('claude-opus-5-6', fastUsage)).toEqual(COST_TIER_8_40)
    expect(getModelCosts('claude-opus-5-6[1m]', fastUsage)).toEqual(
      COST_TIER_8_40,
    )
  })
})

describe('Rem-1 P0-2: Vertex 5.6 region overrides', () => {
  test('VERTEX_REGION_CLAUDE_5_6_OPUS and VERTEX_REGION_CLAUDE_5_6_SONNET win over generic 5 entries', () => {
    const env: NodeJS.ProcessEnv = {
      CLOUD_ML_REGION: 'global',
      VERTEX_REGION_CLAUDE_5_OPUS: 'europe-west1',
      VERTEX_REGION_CLAUDE_5_6_OPUS: 'us-east5',
      VERTEX_REGION_CLAUDE_5_SONNET: 'asia-east1',
      VERTEX_REGION_CLAUDE_5_6_SONNET: 'us-central1',
    }
    expect(getVertexRegionForModel('claude-opus-5-6', env)).toBe('us-east5')
    expect(getVertexRegionForModel('claude-sonnet-5-6', env)).toBe(
      'us-central1',
    )
    expect(resolveVertexRegionForModel('claude-opus-5-6', env)).toEqual({
      region: 'us-east5',
      envVar: 'VERTEX_REGION_CLAUDE_5_6_OPUS',
    })
    expect(resolveVertexRegionForModel('claude-sonnet-5-6', env)).toEqual({
      region: 'us-central1',
      envVar: 'VERTEX_REGION_CLAUDE_5_6_SONNET',
    })
  })
})

describe('Rem-1 P0-3: writeFileSyncAndFlush_DEPRECATED mid-write EROFS/EPERM protection', () => {
  test('mid-write EROFS after temp file creation rethrows and preserves original target untouched', () => {
    const dir = makeTempDir('rem1-erofs-')
    const targetPath = join(dir, 'settings.json')
    writeFileSync(targetPath, '{"keep":"ORIGINAL_DATA"}', 'utf-8')

    const baseFs = getFsImplementation()
    setFsImplementation({
      ...baseFs,
      statSync(p: string) {
        if (p.includes('.tmp.')) {
          const err = new Error(
            'EROFS: read-only file system (simulated mid-write)',
          ) as NodeJS.ErrnoException
          err.code = 'EROFS'
          throw err
        }
        return baseFs.statSync(p)
      },
    })

    expect(() =>
      writeFileSyncAndFlush_DEPRECATED(
        targetPath,
        '{"corrupt":"OVERWRITTEN"}',
        {
          encoding: 'utf-8',
        },
      ),
    ).toThrow(/EROFS/)

    setOriginalFsImplementation()
    expect(readFileSync(targetPath, 'utf-8')).toBe('{"keep":"ORIGINAL_DATA"}')
  })

  test('mid-write EPERM after temp file creation rethrows and preserves original target untouched', () => {
    const dir = makeTempDir('rem1-eperm-')
    const targetPath = join(dir, 'claude.json')
    writeFileSync(targetPath, '{"token":"INTACT"}', 'utf-8')

    const baseFs = getFsImplementation()
    setFsImplementation({
      ...baseFs,
      statSync(p: string) {
        if (p.includes('.tmp.')) {
          const err = new Error(
            'EPERM: operation not permitted (simulated mid-write)',
          ) as NodeJS.ErrnoException
          err.code = 'EPERM'
          throw err
        }
        return baseFs.statSync(p)
      },
    })

    expect(() =>
      writeFileSyncAndFlush_DEPRECATED(targetPath, '{"token":"WIPED"}', {
        encoding: 'utf-8',
      }),
    ).toThrow(/EPERM/)

    setOriginalFsImplementation()
    expect(readFileSync(targetPath, 'utf-8')).toBe('{"token":"INTACT"}')
  })

  test('read-only parent dir with writable file still falls back to in-place write when temp creation fails', () => {
    if (process.getuid?.() === 0) return
    const dir = makeTempDir('rem1-rodir-')
    const targetPath = join(dir, 'writable.json')
    writeFileSync(targetPath, '{"v":1}', 'utf-8')
    chmodSync(targetPath, 0o644)
    chmodSync(dir, 0o555)

    try {
      writeFileSyncAndFlush_DEPRECATED(targetPath, '{"v":2}', {
        encoding: 'utf-8',
      })
      expect(readFileSync(targetPath, 'utf-8')).toBe('{"v":2}')
    } finally {
      chmodSync(dir, 0o755)
    }
  })
})

describe('Rem-1 P0-4: #585 unexplained 400 recovery strips betas, effort, context_management, and Bedrock anthropic_beta', () => {
  test('createParamsFromContext omits betas, output_config.effort, context_management, and Bedrock anthropic_beta when disabled until /clear', () => {
    clearProviderEnvs()
    process.env.CLAUDE_CODE_USE_BEDROCK = '1'
    markOptionalApiFeaturesDisabledUntilClear()
    expect(getOptionalApiFeaturesDisabledUntilClear()).toBe(true)

    const state: ApiRequestAdaptationState = {
      messagesForAPI: [
        {
          type: 'user',
          uuid: 'u-1',
          message: { role: 'user', content: 'hello' },
        },
      ] as unknown as NormalizedApiMessage[],
      midConvFallback: null,
      system: [{ type: 'text', text: 'System prompt' }],
      betas: ['effort-2025-11-24', 'context-management-2025-06-27'],
      rejectedBetas: new Set(),
      strippedBedrockBetas: new Set(),
      effort: 'high',
      context1mBetaRetryPhase: 'idle',
      clearToolUsesDisabledForRequest: false,
      lastSentClearToolUses: false,
      lastRequestBetas: [],
      lastRequestBedrockBetas: [],
      lastSentToolSchemas: [],
      lastSentWireMessages: [],
      serverClassifierRequest: undefined,
      pendingMediaStrippedNotice: undefined,
      replacedImagesCount: 0,
    } as unknown as ApiRequestAdaptationState

    const buildParams = createParamsFromContext({
      messages: [],
      thinkingConfig: { type: 'disabled' },
      options: {
        model: 'us.anthropic.claude-sonnet-4-6',
        querySource: 'repl_main_thread',
      } as Options,
      resolvedModel: 'us.anthropic.claude-sonnet-4-6',
      isAgenticQuery: true,
      useBetas: true,
      allTools: [],
      afkHeaderLatched: false,
      fastModeHeaderLatched: false,
      state,
    })

    const params = buildParams({
      model: 'us.anthropic.claude-sonnet-4-6',
      thinkingConfig: { type: 'disabled' },
    }) as unknown as Record<string, unknown>

    expect(params.betas).toBeUndefined()
    expect(params.anthropic_beta).toBeUndefined()
    expect(params.context_management).toBeUndefined()
    expect(
      (params.output_config as { effort?: unknown } | undefined)?.effort,
    ).toBeUndefined()
    expect(state.effort).toBeUndefined()
    expect(state.lastRequestBedrockBetas).toEqual([])
  })
})

describe('Rem-1 P0-5 & P1-12: Session cost deduplication, RootSessionSlot isolation, resetCostState, and advisor delta safety', () => {
  function makeUsage(
    input: number,
    output: number,
    extra?: Record<string, unknown>,
  ): BetaUsage {
    return {
      input_tokens: input,
      output_tokens: output,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      ...extra,
    } as unknown as BetaUsage
  }

  test('deduplicates repeated messageId, does not double-count advisor iterations on delta update, and resets on resetCostState()', () => {
    resetCostState()
    const advisorIteration = {
      type: 'advisor_message',
      model: 'claude-opus-5-6',
      input_tokens: 100,
      output_tokens: 50,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    }

    const firstTotal = addToTotalSessionCost(
      0.01,
      makeUsage(500, 40, { iterations: [advisorIteration] }),
      'claude-sonnet-5-6',
      { messageId: 'msg_dedup_1', requestId: 'req_1' },
    )
    expect(firstTotal).toBeGreaterThan(0.01)
    const afterFirstCost = getTotalCost()
    const afterFirstIn = getTotalInputTokens()
    const afterFirstOut = getTotalOutputTokens()

    // Exact duplicate call returns 0 and adds nothing
    const dupTotal = addToTotalSessionCost(
      0.01,
      makeUsage(500, 40, { iterations: [advisorIteration] }),
      'claude-sonnet-5-6',
      { messageId: 'msg_dedup_1', requestId: 'req_1' },
    )
    expect(dupTotal).toBe(0)
    expect(getTotalCost()).toBeCloseTo(afterFirstCost, 8)

    // Delta update with same advisorIteration must add ONLY the main output delta (60 tokens, $0.005), NOT re-credit advisorIteration
    const deltaTotal = addToTotalSessionCost(
      0.015,
      makeUsage(500, 100, { iterations: [advisorIteration] }),
      'claude-sonnet-5-6',
      { messageId: 'msg_dedup_1', requestId: 'req_1' },
    )
    expect(deltaTotal).toBeCloseTo(0.005, 8)
    expect(getTotalInputTokens()).toBe(afterFirstIn)
    expect(getTotalOutputTokens()).toBe(afterFirstOut + 60)

    // resetCostState() clears dedup state so the same messageId can be credited in a fresh session
    resetCostState()
    expect(getTotalCost()).toBe(0)
    const freshCost = addToTotalSessionCost(
      0.01,
      makeUsage(500, 40),
      'claude-sonnet-5-6',
      { messageId: 'msg_dedup_1', requestId: 'req_1' },
    )
    expect(freshCost).toBeCloseTo(0.01, 8)
    expect(getTotalCost()).toBeCloseTo(0.01, 8)
  })

  test('isolates counted response usage across separate root sessions/hosts', () => {
    const hostA = createSessionHost()
    const hostB = createSessionHost()
    const sessA = createRootSession({
      host: hostA,
      id: 'same-sid',
      project: {
        originalCwd: process.cwd(),
        projectRoot: process.cwd(),
        cwd: process.cwd(),
      },
    })
    const sessB = createRootSession({
      host: hostB,
      id: 'same-sid',
      project: {
        originalCwd: process.cwd(),
        projectRoot: process.cwd(),
        cwd: process.cwd(),
      },
    })

    const costA = runWithSession(sessA, () =>
      addToTotalSessionCost(0.02, makeUsage(100, 20), 'claude-sonnet-5-6', {
        messageId: 'msg_shared_id',
      }),
    )
    const costB = runWithSession(sessB, () =>
      addToTotalSessionCost(0.02, makeUsage(100, 20), 'claude-sonnet-5-6', {
        messageId: 'msg_shared_id',
      }),
    )
    expect(costA).toBeCloseTo(0.02, 8)
    expect(costB).toBeCloseTo(0.02, 8)
  })
})

describe('Rem-1 P0-6: #60 fast-mode mid-turn disable latch & live getFastMode', () => {
  test('setSessionFastModeDisabled(true) and live getFastMode()=false immediately suppress speed=fast', () => {
    clearProviderEnvs()
    expect(resolveEffectiveFastModeForRequest(true, () => true)).toBe(true)
    expect(resolveEffectiveFastModeForRequest(true, () => false)).toBe(false)

    setSessionFastModeDisabled(true)
    expect(isSessionFastModeDisabled()).toBe(true)
    expect(resolveEffectiveFastModeForRequest(true, () => true)).toBe(false)

    setSessionFastModeDisabled(false)
    expect(isSessionFastModeDisabled()).toBe(false)
    expect(resolveEffectiveFastModeForRequest(true, () => true)).toBe(true)
  })
})

describe('Rem-1 P0-7: OTel skill_activated and OTEL_LOG_TOOL_NAMES wiring', () => {
  test('logPermissionDecision includes mcp_server_name/mcp_tool_name when OTEL_LOG_TOOL_NAMES=1 and omits them when unset', async () => {
    const captured: OTelCollectorLogEntry[] = []
    collectorTelemetryRoad.setRoad({
      send: async entry => {
        captured.push(entry)
      },
    })

    const mcpTool = {
      name: 'mcp__github__list_issues',
      mcpInfo: { serverName: 'github', toolName: 'list_issues' },
    } as unknown as Tool
    const toolUseContext = {
      getAppState: () => ({ toolPermissionContext: { mode: 'default' } }),
    } as unknown as ToolUseContext

    delete process.env.OTEL_LOG_TOOL_NAMES
    delete process.env.OTEL_LOG_TOOL_DETAILS
    logPermissionDecision(
      {
        tool: mcpTool,
        input: { repo: 'secret/repo' },
        toolUseContext,
        messageId: 'm1',
        toolUseID: 'tu1',
      },
      { decision: 'accept', source: 'config' },
    )
    await new Promise(r => setTimeout(r, 10))
    const withoutFlag = captured.find(e => e.event === 'tool_decision')
    expect(withoutFlag).toBeDefined()
    expect(withoutFlag?.attributes.mcp_server_name).toBeUndefined()
    expect(withoutFlag?.attributes.mcp_tool_name).toBeUndefined()

    captured.length = 0
    process.env.OTEL_LOG_TOOL_NAMES = '1'
    logPermissionDecision(
      {
        tool: mcpTool,
        input: { repo: 'secret/repo' },
        toolUseContext,
        messageId: 'm2',
        toolUseID: 'tu2',
      },
      { decision: 'accept', source: 'config' },
    )
    await new Promise(r => setTimeout(r, 10))
    const withFlag = captured.find(e => e.event === 'tool_decision')
    expect(withFlag).toBeDefined()
    expect(withFlag?.attributes.mcp_server_name).toBe('github')
    expect(withFlag?.attributes.mcp_tool_name).toBe('list_issues')
  })

  test('logSkillActivatedOTelEvent logs skill_name with OTEL_LOG_TOOL_NAMES=1 and redacts third-party when unset', async () => {
    const captured: OTelCollectorLogEntry[] = []
    collectorTelemetryRoad.setRoad({
      send: async entry => {
        captured.push(entry)
      },
    })

    delete process.env.OTEL_LOG_TOOL_NAMES
    delete process.env.OTEL_LOG_TOOL_DETAILS
    await logSkillActivatedOTelEvent({
      skillName: 'my-private-skill',
      pluginName: 'my-plugin',
      isOfficial: false,
      trigger: 'user-slash',
    })
    expect(captured[0]?.event).toBe('skill_activated')
    expect(captured[0]?.attributes.skill_name).toBe('custom')
    expect(captured[0]?.attributes.plugin_name).toBe('third-party')

    captured.length = 0
    process.env.OTEL_LOG_TOOL_NAMES = '1'
    await logSkillActivatedOTelEvent({
      skillName: 'my-private-skill',
      pluginName: 'my-plugin',
      isOfficial: false,
      trigger: 'user-slash',
    })
    expect(captured[0]?.attributes.skill_name).toBe('my-private-skill')
    expect(captured[0]?.attributes.plugin_name).toBe('my-plugin')
  })
})

describe('Rem-1 P0-8: Tightened BEDROCK_GOVCLOUD_HOST_RE', () => {
  test('accepts genuine GovCloud Bedrock hosts and rejects arbitrary *.amazonaws-us-gov.com hosts', () => {
    expect(
      isGovCloudBedrockEndpoint({
        ANTHROPIC_BEDROCK_BASE_URL:
          'https://bedrock-runtime.us-gov-west-1.amazonaws-us-gov.com',
      }),
    ).toBe(true)
    expect(
      isGovCloudBedrockEndpoint({
        ANTHROPIC_BEDROCK_BASE_URL:
          'https://bedrock-runtime.us-gov-east-1.amazonaws.com',
      }),
    ).toBe(true)
    expect(
      isGovCloudBedrockEndpoint({
        ANTHROPIC_BEDROCK_BASE_URL: 'https://evil.amazonaws-us-gov.com',
      }),
    ).toBe(false)
    expect(
      isGovCloudBedrockEndpoint({
        ANTHROPIC_BEDROCK_BASE_URL:
          'https://s3.us-gov-west-1.amazonaws-us-gov.com',
      }),
    ).toBe(false)
    expect(
      isGenuineBedrockEndpoint({
        ANTHROPIC_BEDROCK_BASE_URL: 'https://evil.amazonaws-us-gov.com',
      }),
    ).toBe(false)
  })
})

describe('Rem-1 P1-9 & P1-10: OAuth idle/abort refresh & in-flight POST shutdown wait', () => {
  test('checkAndRefreshOAuthTokenIfNeeded honors aborted signal without throwing', async () => {
    const controller = new AbortController()
    controller.abort()
    const refreshed = await checkAndRefreshOAuthTokenIfNeeded(
      0,
      false,
      undefined,
      undefined,
      { idle: true, signal: controller.signal },
    )
    expect(refreshed).toBe(false)
  })

  test('getHeldOAuthRefreshTimeoutMs grants full 8.5s cap while OAuth POST is in flight even at high process uptime', () => {
    const origUptime = process.uptime
    process.uptime = () => 600 // 10 minutes uptime (well past 6.5s)
    try {
      expect(getHeldOAuthRefreshTimeoutMs()).toBe(OAUTH_REFRESH_WAIT_MS)
      const endPost = beginOAuthRefreshPost()
      try {
        expect(getHeldOAuthRefreshTimeoutMs()).toBe(
          OAUTH_REFRESH_SHORT_CMD_CAP_MS,
        )
      } finally {
        endPost()
      }
      expect(getHeldOAuthRefreshTimeoutMs()).toBe(OAUTH_REFRESH_WAIT_MS)
    } finally {
      process.uptime = origUptime
    }
  })
})

describe('Rem-1 P1-11: OTLP Basic auth literal % password does not throw URIError', () => {
  test('parseOtlpEndpointAuth strips credentials and preserves literal % in password', () => {
    const parsed = parseOtlpEndpointAuth(
      'http://alice:p%ss%ZZ100%@collector.example:4318/v1/logs',
    )
    expect(parsed).not.toBeNull()
    expect(parsed?.url).toBe('http://collector.example:4318/v1/logs')
    expect(parsed?.authorization?.startsWith('Basic ')).toBe(true)
    const decoded = Buffer.from(
      parsed!.authorization!.slice('Basic '.length),
      'base64',
    ).toString('utf8')
    expect(decoded).toBe('alice:p%ss%ZZ100%')

    // Valid percent-encoded characters still decode properly
    const encoded = parseOtlpEndpointAuth(
      'https://alice:p%40ss@collector.example:4318/v1/traces',
    )
    expect(encoded?.url).toBe('https://collector.example:4318/v1/traces')
    const decodedEncoded = Buffer.from(
      encoded!.authorization!.slice('Basic '.length),
      'base64',
    ).toString('utf8')
    expect(decodedEncoded).toBe('alice:p@ss')
  })
})

describe('Rem-1 P1-13: #130 Bedrock 15-min watchdog honors CLAUDE_CODE_RETRY_WATCHDOG on both streaming & non-streaming', () => {
  test('Bedrock betas-off waits 15 min unless CLAUDE_CODE_RETRY_WATCHDOG or CLAUDE_STREAM_IDLE_TIMEOUT_MS=300000 is set', () => {
    expect(
      getNonstreamingFallbackTimeoutMs({
        provider: 'bedrock',
        betasOff: true,
        afterFailedStream: false,
        env: {},
      }),
    ).toBe(900_000)
    expect(
      getNonstreamingFallbackTimeoutMs({
        provider: 'bedrock',
        betasOff: true,
        afterFailedStream: false,
        env: { CLAUDE_CODE_RETRY_WATCHDOG: '1' },
      }),
    ).toBe(300_000)
    expect(
      getBedrockLongRequestMaxRetries({
        provider: 'bedrock',
        betasOff: true,
        afterFailedStream: false,
        env: { CLAUDE_CODE_RETRY_WATCHDOG: '1' },
      }),
    ).toBeUndefined()

    expect(
      resolveStreamIdleTimeoutMs({}, { provider: 'bedrock', betasOff: true }),
    ).toBe(900_000)
    expect(
      resolveStreamIdleTimeoutMs(
        { CLAUDE_CODE_RETRY_WATCHDOG: '1' },
        { provider: 'bedrock', betasOff: true },
      ),
    ).toBe(300_000)
    expect(
      resolveStreamIdleTimeoutMs(
        { CLAUDE_STREAM_IDLE_TIMEOUT_MS: '300000' },
        { provider: 'bedrock', betasOff: true },
      ),
    ).toBe(300_000)
  })
})

describe('Rem-1 P1-14: endInteractionSpan error attributes & customSystemPrompt tracing', () => {
  test('endInteractionSpan records error.type, error, success=false, and ERROR status; startLLMRequestSpan records customSystemPrompt', () => {
    process.env.CLAUDE_CODE_ENHANCED_TELEMETRY_BETA = '1'
    process.env.ENABLE_BETA_TRACING_DETAILED = '1'
    process.env.BETA_TRACING_ENDPOINT = 'http://127.0.0.1:4318'
    process.env.USER_TYPE = 'ant'
    process.env.OTEL_LOG_SYSTEM_PROMPTS = '1'

    const recordedSpans: Array<{
      name: string
      attrs: Record<string, unknown>
      status?: { code: number; message?: string }
    }> = []

    const origGetTracer = trace.getTracer
    trace.getTracer = (() => ({
      startSpan(name: string, opts?: { attributes?: Record<string, unknown> }) {
        const entry = {
          name,
          attrs: { ...(opts?.attributes ?? {}) },
          status: undefined as { code: number; message?: string } | undefined,
        }
        recordedSpans.push(entry)
        return {
          spanContext: () => ({
            traceId: '11111111111111111111111111111111',
            spanId: `span-${recordedSpans.length}`,
            traceFlags: 1,
          }),
          setAttribute(k: string, v: unknown) {
            entry.attrs[k] = v
          },
          setAttributes(map: Record<string, unknown>) {
            Object.assign(entry.attrs, map)
          },
          setStatus(st: { code: number; message?: string }) {
            entry.status = st
          },
          end() {},
        }
      },
    })) as unknown as typeof trace.getTracer

    try {
      startInteractionSpan('hello')
      startLLMRequestSpan('claude-opus-5-6[1m]', {
        querySource: 'repl_main_thread',
        customSystemPrompt: 'CUSTOM_SYS_PROMPT_TEXT',
      })
      endInteractionSpan({
        success: false,
        error: 'turn exploded',
        errorType: 'TurnFailure',
      })

      const interaction = recordedSpans.find(
        s => s.name === 'claude_code.interaction',
      )
      expect(interaction?.attrs.success).toBe(false)
      expect(interaction?.attrs.error).toBe('turn exploded')
      expect(interaction?.attrs['error.type']).toBe('TurnFailure')
      expect(interaction?.status?.code).toBe(SpanStatusCode.ERROR)

      const llm = recordedSpans.find(s => s.name === 'claude_code.llm_request')
      expect(llm?.attrs['system_prompt.custom']).toBe('CUSTOM_SYS_PROMPT_TEXT')
    } finally {
      trace.getTracer = origGetTracer
    }
  })
})

describe('Rem-1 P1-15: unexpandedConfigDirWarningEmitted isolated per HostSlot', () => {
  test('each SessionHost emits the tilde CLAUDE_CONFIG_DIR warning once independently', () => {
    const hostA = createSessionHost()
    const hostB = createSessionHost()
    const sessA = createRootSession({
      host: hostA,
      id: 'host-a',
      project: {
        originalCwd: process.cwd(),
        projectRoot: process.cwd(),
        cwd: process.cwd(),
      },
    })
    const sessB = createRootSession({
      host: hostB,
      id: 'host-b',
      project: {
        originalCwd: process.cwd(),
        projectRoot: process.cwd(),
        cwd: process.cwd(),
      },
    })

    const stderrWrites: string[] = []
    const origWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrWrites.push(String(chunk))
      return true
    }) as typeof process.stderr.write

    try {
      runWithSession(sessA, () => {
        warnIfUnexpandedClaudeConfigDir({ CLAUDE_CONFIG_DIR: '~/.claude' })
        warnIfUnexpandedClaudeConfigDir({ CLAUDE_CONFIG_DIR: '~/.claude' })
      })
      expect(stderrWrites.length).toBe(1)

      runWithSession(sessB, () => {
        warnIfUnexpandedClaudeConfigDir({ CLAUDE_CONFIG_DIR: '~/.claude' })
        warnIfUnexpandedClaudeConfigDir({ CLAUDE_CONFIG_DIR: '~/.claude' })
      })
      expect(stderrWrites.length).toBe(2)
    } finally {
      process.stderr.write = origWrite
    }
  })
})

describe('Rem-1 P2-16 & P2-17: Corrupt image decode errors & bounded 32 KiB transcript read', () => {
  test('oversized truncated JPEG with premature end throws ImageResizeError instead of falling back to raw bytes', async () => {
    // Minimal JPEG SOI + SOF0 header declaring 3000x3000 (triggers resize/decode) truncated before EOI → sharp/vips fails with premature end
    const truncatedJpeg = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
      0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b,
      0x08, 0x0b, 0xb8, 0x0b, 0xb8, 0x01, 0x01, 0x11, 0x00, 0xff, 0xda, 0x00,
      0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0xaa, 0xbb,
    ])
    await expect(
      maybeResizeAndDownsampleImageBuffer(
        truncatedJpeg,
        truncatedJpeg.length,
        'jpeg',
      ),
    ).rejects.toThrow(ImageResizeError)
  })

  test('readSessionCwdFromTranscript reads only the first 32 KiB via bounded open/read', async () => {
    const dir = makeTempDir('rem1-purge-')
    const headFile = join(dir, 'head.jsonl')
    const tailFile = join(dir, 'tail.jsonl')

    writeFileSync(
      headFile,
      `${JSON.stringify({ cwd: '/tmp/demo-project' })}\n${'x'.repeat(64_000)}\n`,
      'utf-8',
    )
    expect(await readSessionCwdFromTranscript(headFile)).toBe(
      resolve('/tmp/demo-project'),
    )

    // Entry beyond the 32 KiB cap is not read into memory
    writeFileSync(
      tailFile,
      `${JSON.stringify({ pad: 'a'.repeat(40_000) })}\n${JSON.stringify({ cwd: '/tmp/too-far' })}\n`,
      'utf-8',
    )
    expect(await readSessionCwdFromTranscript(tailFile)).toBeNull()
  })
})

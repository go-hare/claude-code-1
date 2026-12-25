import type { BetaUsage as Usage } from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import chalk from 'chalk'
import {
  addToTotalCostState,
  addToTotalLinesChanged,
  getCostCounter,
  getModelUsage,
  getSdkBetas,
  getSessionId,
  getTokenCounter,
  getTotalAPIDuration,
  getTotalAPIDurationWithoutRetries,
  getTotalCacheCreationInputTokens,
  getTotalCacheReadInputTokens,
  getTotalCostUSD,
  getTotalDuration,
  getTotalInputTokens,
  getTotalLinesAdded,
  getTotalLinesRemoved,
  getTotalOutputTokens,
  getTotalToolDuration,
  getTotalWebSearchRequests,
  getUsageForModel,
  hasUnknownModelCost,
  resetCostState as bootstrapResetCostState,
  resetStateForTests,
  setCostStateForRestore,
  setHasUnknownModelCost,
} from './bootstrap/state.js'
import type { ModelUsage } from './entrypoints/agentSdkTypes.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from './services/analytics/index.js'
import { getAdvisorUsage } from './utils/advisor.js'
import {
  getCurrentProjectConfig,
  saveCurrentProjectConfig,
} from './utils/config.js'
import {
  getContextWindowForModel,
  getModelMaxOutputTokens,
} from './utils/context.js'
import { isFastModeEnabled } from './utils/fastMode.js'
import { redactMcpServerNameForOtel } from './utils/mcpUsageAttribution.js'
import { formatDuration, formatNumber } from './utils/format.js'
import type { FpsMetrics } from './utils/fpsTracker.js'
import { getCanonicalName } from './utils/model/model.js'
import { calculateUSDCost } from './utils/modelCost.js'
import { getBootstrapSession, RootSessionSlot } from './utils/sessionRoot.js'

export function resetCostState(): void {
  bootstrapResetCostState()
  resetCountedResponseUsage()
}
export {
  getTotalCostUSD as getTotalCost,
  getTotalDuration,
  getTotalAPIDuration,
  getTotalAPIDurationWithoutRetries,
  addToTotalLinesChanged,
  getTotalLinesAdded,
  getTotalLinesRemoved,
  getTotalInputTokens,
  getTotalOutputTokens,
  getTotalCacheReadInputTokens,
  getTotalCacheCreationInputTokens,
  getTotalWebSearchRequests,
  formatCost,
  hasUnknownModelCost,
  resetStateForTests,
  setHasUnknownModelCost,
  getModelUsage,
  getUsageForModel,
}

type StoredCostState = {
  totalCostUSD: number
  totalAPIDuration: number
  totalAPIDurationWithoutRetries: number
  totalToolDuration: number
  totalLinesAdded: number
  totalLinesRemoved: number
  lastDuration: number | undefined
  modelUsage: { [modelName: string]: ModelUsage } | undefined
}

/**
 * Gets stored cost state from project config for a specific session.
 * Returns the cost data if the session ID matches, or undefined otherwise.
 * Use this to read costs BEFORE overwriting the config with saveCurrentSessionCosts().
 */
export function getStoredSessionCosts(
  sessionId: string,
): StoredCostState | undefined {
  const projectConfig = getCurrentProjectConfig()

  // Only return costs if this is the same session that was last saved
  if (projectConfig.lastSessionId !== sessionId) {
    return undefined
  }

  // Build model usage with context windows
  let modelUsage: { [modelName: string]: ModelUsage } | undefined
  if (projectConfig.lastModelUsage) {
    modelUsage = Object.fromEntries(
      Object.entries(projectConfig.lastModelUsage).map(([model, usage]) => [
        model,
        {
          ...usage,
          contextWindow: getContextWindowForModel(model, getSdkBetas()),
          maxOutputTokens: getModelMaxOutputTokens(model).default,
        },
      ]),
    )
  }

  return {
    totalCostUSD: projectConfig.lastCost ?? 0,
    totalAPIDuration: projectConfig.lastAPIDuration ?? 0,
    totalAPIDurationWithoutRetries:
      projectConfig.lastAPIDurationWithoutRetries ?? 0,
    totalToolDuration: projectConfig.lastToolDuration ?? 0,
    totalLinesAdded: projectConfig.lastLinesAdded ?? 0,
    totalLinesRemoved: projectConfig.lastLinesRemoved ?? 0,
    lastDuration: projectConfig.lastDuration,
    modelUsage,
  }
}

/**
 * Restores cost state from project config when resuming a session.
 * Only restores if the session ID matches the last saved session.
 * @returns true if cost state was restored, false otherwise
 */
export function restoreCostStateForSession(sessionId: string): boolean {
  const data = getStoredSessionCosts(sessionId)
  if (!data) {
    return false
  }
  setCostStateForRestore(data)
  return true
}

/**
 * Saves the current session's costs to project config.
 * Call this before switching sessions to avoid losing accumulated costs.
 * Official ZFn(e,t) / eUn(e) — optional storageV5 is densable cc second arg.
 */
export function saveCurrentSessionCosts(
  fpsMetrics?: FpsMetrics,
  _storageV5?: unknown,
): void {
  saveCurrentProjectConfig(
    current => ({
      ...current,
      lastCost: getTotalCostUSD(),
      lastAPIDuration: getTotalAPIDuration(),
      lastAPIDurationWithoutRetries: getTotalAPIDurationWithoutRetries(),
      lastToolDuration: getTotalToolDuration(),
      lastDuration: getTotalDuration(),
      lastLinesAdded: getTotalLinesAdded(),
      lastLinesRemoved: getTotalLinesRemoved(),
      lastTotalInputTokens: getTotalInputTokens(),
      lastTotalOutputTokens: getTotalOutputTokens(),
      lastTotalCacheCreationInputTokens: getTotalCacheCreationInputTokens(),
      lastTotalCacheReadInputTokens: getTotalCacheReadInputTokens(),
      lastTotalWebSearchRequests: getTotalWebSearchRequests(),
      lastFpsAverage: fpsMetrics?.averageFps,
      lastFpsLow1Pct: fpsMetrics?.low1PctFps,
      lastModelUsage: Object.fromEntries(
        Object.entries(getModelUsage()).map(([model, usage]) => [
          model,
          {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            cacheReadInputTokens: usage.cacheReadInputTokens,
            cacheCreationInputTokens: usage.cacheCreationInputTokens,
            webSearchRequests: usage.webSearchRequests,
            costUSD: usage.costUSD,
          },
        ]),
      ),
      lastSessionId: getSessionId(),
    }),
    _storageV5,
  )
}

function formatCost(cost: number, maxDecimalPlaces: number = 4): string {
  return `$${cost > 0.5 ? round(cost, 100).toFixed(2) : cost.toFixed(maxDecimalPlaces)}`
}

function formatModelUsage(): string {
  const modelUsageMap = getModelUsage()
  if (Object.keys(modelUsageMap).length === 0) {
    return 'Usage:                 0 input, 0 output, 0 cache read, 0 cache write'
  }

  // Accumulate usage by short name
  const usageByShortName: { [shortName: string]: ModelUsage } = {}
  for (const [model, usage] of Object.entries(modelUsageMap)) {
    const shortName = getCanonicalName(model)
    if (!usageByShortName[shortName]) {
      usageByShortName[shortName] = {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        webSearchRequests: 0,
        costUSD: 0,
        contextWindow: 0,
        maxOutputTokens: 0,
      }
    }
    const accumulated = usageByShortName[shortName]
    accumulated.inputTokens += usage.inputTokens
    accumulated.outputTokens += usage.outputTokens
    accumulated.cacheReadInputTokens += usage.cacheReadInputTokens
    accumulated.cacheCreationInputTokens += usage.cacheCreationInputTokens
    accumulated.webSearchRequests += usage.webSearchRequests
    accumulated.costUSD += usage.costUSD
  }

  let result = 'Usage by model:'
  for (const [shortName, usage] of Object.entries(usageByShortName)) {
    const usageString =
      `  ${formatNumber(usage.inputTokens)} input, ` +
      `${formatNumber(usage.outputTokens)} output, ` +
      `${formatNumber(usage.cacheReadInputTokens)} cache read, ` +
      `${formatNumber(usage.cacheCreationInputTokens)} cache write` +
      (usage.webSearchRequests > 0
        ? `, ${formatNumber(usage.webSearchRequests)} web search`
        : '') +
      ` (${formatCost(usage.costUSD)})`
    result += `\n` + `${shortName}:`.padStart(21) + usageString
  }
  return result
}

export function formatTotalCost(): string {
  const costDisplay =
    formatCost(getTotalCostUSD()) +
    (hasUnknownModelCost()
      ? ' (costs may be inaccurate due to usage of unknown models)'
      : '')

  const modelUsageDisplay = formatModelUsage()

  return chalk.dim(
    `Total cost:            ${costDisplay}\n` +
      `Total duration (API):  ${formatDuration(getTotalAPIDuration())}
Total duration (wall): ${formatDuration(getTotalDuration())}
Total code changes:    ${getTotalLinesAdded()} ${getTotalLinesAdded() === 1 ? 'line' : 'lines'} added, ${getTotalLinesRemoved()} ${getTotalLinesRemoved() === 1 ? 'line' : 'lines'} removed
${modelUsageDisplay}`,
  )
}

function round(number: number, precision: number): number {
  return Math.round(number * precision) / precision
}

function addToTotalModelUsage(
  cost: number,
  usage: Usage,
  model: string,
): ModelUsage {
  const modelUsage = getUsageForModel(model) ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    webSearchRequests: 0,
    costUSD: 0,
    contextWindow: 0,
    maxOutputTokens: 0,
  }

  modelUsage.inputTokens += usage.input_tokens ?? 0
  modelUsage.outputTokens += usage.output_tokens ?? 0
  modelUsage.cacheReadInputTokens += usage.cache_read_input_tokens ?? 0
  modelUsage.cacheCreationInputTokens += usage.cache_creation_input_tokens ?? 0
  modelUsage.webSearchRequests +=
    usage.server_tool_use?.web_search_requests ?? 0
  modelUsage.costUSD += cost
  modelUsage.contextWindow = getContextWindowForModel(model, getSdkBetas())
  modelUsage.maxOutputTokens = getModelMaxOutputTokens(model).default
  return modelUsage
}

export type SessionCostAttribution = {
  /** densable 2.1.222 #6 — only set when this request consumed MCP tool results */
  activeMcpServer?: string
  activeMcpTool?: string
  /**
   * densable 2.1.251 `D6e` gate — main-thread prompt-cache tracker.
   * When set (and agent is main), records cache hit/miss into `xhe`.
   */
  querySource?: string
  /** Request intended TTL (`Sr`) when ephemeral buckets are absent. */
  intendedPromptCacheTtl?: '5m' | '1h'
  agentContext?: { agentType?: string } | null
  /** Official 2.1.354 (#90): API response message ID for usage deduplication. */
  messageId?: string
  /** Official 2.1.354 (#90): API request ID fallback for usage deduplication. */
  requestId?: string
  /**
   * Official 2.1.347 (#549): true when recording nested advisor tool usage so
   * advisor sub-calls do not overwrite main-thread prompt cache hit/miss state
   * in `/cost` and the status line.
   */
  isAdvisorSubCall?: boolean
}

type CountedResponseUsage = {
  costUSD: number
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  webSearchRequests: number
  countedAdvisorCount: number
}

const countedResponseUsageSlot = new RootSessionSlot<{
  epoch: number
  bySession: Map<string, Map<string, CountedResponseUsage>>
}>(() => ({
  epoch: -1,
  bySession: new Map(),
}))

function getCountedResponseUsageBySession(): Map<
  string,
  Map<string, CountedResponseUsage>
> {
  const session = getBootstrapSession()
  const slot = countedResponseUsageSlot.of(session)
  const epoch = session.costLedger.resetEpoch()
  if (slot.epoch !== epoch) {
    slot.bySession.clear()
    slot.epoch = epoch
  }
  return slot.bySession
}

export function resetCountedResponseUsage(sessionId?: string): void {
  const slot = countedResponseUsageSlot.peek(getBootstrapSession())
  if (!slot) return
  if (sessionId !== undefined) {
    slot.bySession.delete(sessionId)
  } else {
    slot.bySession.clear()
  }
}

export type ResponseUsageEntryLike = {
  messageId?: string
  requestId?: string
  message?: {
    id?: string
    usage?: {
      input_tokens?: number
      output_tokens?: number
      cache_read_input_tokens?: number | null
      cache_creation_input_tokens?: number | null
    }
  }
  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_read_input_tokens?: number | null
    cache_creation_input_tokens?: number | null
  }
}

function getResponseDedupKey(
  entry: ResponseUsageEntryLike,
): string | undefined {
  const msgId = entry.messageId ?? entry.message?.id
  if (typeof msgId === 'string' && msgId.length > 0) return `msg:${msgId}`
  if (typeof entry.requestId === 'string' && entry.requestId.length > 0) {
    return `req:${entry.requestId}`
  }
  return undefined
}

function getEntryTotalTokens(entry: ResponseUsageEntryLike): number {
  const u = entry.usage ?? entry.message?.usage
  if (!u) return 0
  return (
    (u.input_tokens ?? 0) +
    (u.output_tokens ?? 0) +
    (u.cache_read_input_tokens ?? 0) +
    (u.cache_creation_input_tokens ?? 0)
  )
}

/**
 * Official 2.1.354 (#90): deduplicate API response usage entries by message ID
 * (or request ID) so each API response is counted once instead of 2–3x when
 * streaming transcripts record multiple blocks for the same response.
 * When duplicates exist for the same response ID, retains the final entry with
 * the highest token total (preserving order of first appearance).
 */
export function deduplicateResponseUsageEntries<
  T extends ResponseUsageEntryLike,
>(entries: readonly T[]): T[] {
  const result: T[] = []
  const indexByKey = new Map<string, number>()

  for (const entry of entries) {
    const key = getResponseDedupKey(entry)
    if (key === undefined) {
      result.push(entry)
      continue
    }
    const existingIdx = indexByKey.get(key)
    if (existingIdx === undefined) {
      indexByKey.set(key, result.length)
      result.push(entry)
    } else {
      const prev = result[existingIdx]!
      const prevOutput =
        prev.usage?.output_tokens ?? prev.message?.usage?.output_tokens ?? 0
      const nextOutput =
        entry.usage?.output_tokens ?? entry.message?.usage?.output_tokens ?? 0
      if (
        nextOutput > prevOutput ||
        (nextOutput === prevOutput &&
          getEntryTotalTokens(entry) >= getEntryTotalTokens(prev))
      ) {
        result[existingIdx] = entry
      }
    }
  }
  return result
}

export function addToTotalSessionCost(
  cost: number,
  usage: Usage,
  model: string,
  attribution?: SessionCostAttribution,
): number {
  let effectiveCost = cost
  let effectiveUsage: Usage = usage
  const allAdvisorUsages = getAdvisorUsage(usage)
  let advisorUsagesToCredit = allAdvisorUsages

  // Official 2.1.354 (#90): deduplicate session cost & token accumulation by
  // response messageId / requestId so repeated chunks for the same API
  // response are counted once (or only by positive delta if output grew).
  const responseKey =
    attribution?.messageId && attribution.messageId.length > 0
      ? `msg:${attribution.messageId}`
      : attribution?.requestId && attribution.requestId.length > 0
        ? `req:${attribution.requestId}`
        : undefined
  if (responseKey !== undefined) {
    const sid = getSessionId()
    const bySession = getCountedResponseUsageBySession()
    let seen = bySession.get(sid)
    if (!seen) {
      seen = new Map()
      bySession.set(sid, seen)
    }
    const nextSnapshot: CountedResponseUsage = {
      costUSD: cost,
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
      cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
      webSearchRequests: usage.server_tool_use?.web_search_requests ?? 0,
      countedAdvisorCount: allAdvisorUsages.length,
    }
    const prev = seen.get(responseKey)
    if (prev) {
      const deltaCost = Math.max(0, nextSnapshot.costUSD - prev.costUSD)
      const deltaIn = Math.max(0, nextSnapshot.inputTokens - prev.inputTokens)
      const deltaOut = Math.max(
        0,
        nextSnapshot.outputTokens - prev.outputTokens,
      )
      const deltaCacheRead = Math.max(
        0,
        nextSnapshot.cacheReadInputTokens - prev.cacheReadInputTokens,
      )
      const deltaCacheCreate = Math.max(
        0,
        nextSnapshot.cacheCreationInputTokens - prev.cacheCreationInputTokens,
      )
      const deltaWebSearch = Math.max(
        0,
        nextSnapshot.webSearchRequests - prev.webSearchRequests,
      )
      advisorUsagesToCredit = allAdvisorUsages.slice(prev.countedAdvisorCount)
      if (
        deltaCost === 0 &&
        deltaIn === 0 &&
        deltaOut === 0 &&
        deltaCacheRead === 0 &&
        deltaCacheCreate === 0 &&
        deltaWebSearch === 0 &&
        advisorUsagesToCredit.length === 0
      ) {
        return 0
      }
      seen.set(responseKey, {
        costUSD: Math.max(prev.costUSD, nextSnapshot.costUSD),
        inputTokens: Math.max(prev.inputTokens, nextSnapshot.inputTokens),
        outputTokens: Math.max(prev.outputTokens, nextSnapshot.outputTokens),
        cacheReadInputTokens: Math.max(
          prev.cacheReadInputTokens,
          nextSnapshot.cacheReadInputTokens,
        ),
        cacheCreationInputTokens: Math.max(
          prev.cacheCreationInputTokens,
          nextSnapshot.cacheCreationInputTokens,
        ),
        webSearchRequests: Math.max(
          prev.webSearchRequests,
          nextSnapshot.webSearchRequests,
        ),
        countedAdvisorCount: Math.max(
          prev.countedAdvisorCount,
          allAdvisorUsages.length,
        ),
      })
      effectiveCost = deltaCost
      effectiveUsage = {
        ...usage,
        input_tokens: deltaIn,
        output_tokens: deltaOut,
        cache_read_input_tokens: deltaCacheRead,
        cache_creation_input_tokens: deltaCacheCreate,
        server_tool_use: usage.server_tool_use
          ? {
              ...usage.server_tool_use,
              web_search_requests: deltaWebSearch,
            }
          : usage.server_tool_use,
      }
    } else {
      seen.set(responseKey, nextSnapshot)
    }
  }

  const modelUsage = addToTotalModelUsage(effectiveCost, effectiveUsage, model)
  addToTotalCostState(effectiveCost, modelUsage, model)

  // densable 2.1.251 D6e — live prompt-cache accumulate on main-thread credit
  // Official 2.1.347 (#549): exclude advisor sub-calls so `/cost` and the
  // status line do not report a false prompt cache miss after asking advisor.
  if (
    attribution?.querySource !== undefined &&
    attribution.isAdvisorSubCall !== true
  ) {
    try {
      const { recordPromptCacheFromUsage } =
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('./commands/cost/promptCacheTracker.js') as typeof import('./commands/cost/promptCacheTracker.js')
      recordPromptCacheFromUsage(usage, {
        querySource: attribution.querySource,
        agentContext: attribution.agentContext,
        intendedTtl: attribution.intendedPromptCacheTtl,
      })
    } catch {
      // tracker must never break cost path
    }
  }

  // densable sge/qur: mcp_server.name only when this request attributed MCP
  const mcpAttrs =
    attribution?.activeMcpServer !== undefined
      ? {
          'mcp_server.name': redactMcpServerNameForOtel(
            attribution.activeMcpServer,
          ),
          ...(attribution.activeMcpTool !== undefined
            ? { 'mcp_tool.name': attribution.activeMcpTool }
            : {}),
        }
      : {}

  // Official 2.1.348 (#498): Include plugin/skill/agent OTel attribution on
  // cost and token counters (naming third-party plugins & skills when signed
  // in to Claude, unless OTEL_LOG_TOOL_DETAILS=0).
  let otelPluginAttrs: Record<string, string> = {}
  try {
    // Lazy require avoids pulling pluginTelemetry into the cost-tracker SCC.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { buildOTelAttributionAttributes, deriveAttributionFromQuerySource } =
      require('./utils/telemetry/pluginTelemetry.js') as typeof import('./utils/telemetry/pluginTelemetry.js')
    const derivedAttribution = deriveAttributionFromQuerySource(
      attribution?.querySource,
    )
    otelPluginAttrs = buildOTelAttributionAttributes(attribution?.querySource, {
      ...derivedAttribution,
      ...(attribution?.activeMcpServer !== undefined
        ? {
            attributionMcpServer: redactMcpServerNameForOtel(
              attribution.activeMcpServer,
            ),
            ...(attribution.activeMcpTool !== undefined
              ? { attributionMcpTool: attribution.activeMcpTool }
              : {}),
          }
        : {}),
    })
  } catch {
    // Optional OTel attribution
  }

  const attrs =
    isFastModeEnabled() && usage.speed === 'fast'
      ? { model, speed: 'fast', ...otelPluginAttrs, ...mcpAttrs }
      : { model, ...otelPluginAttrs, ...mcpAttrs }

  getCostCounter()?.add(effectiveCost, attrs)
  getTokenCounter()?.add(effectiveUsage.input_tokens, {
    ...attrs,
    type: 'input',
  })
  getTokenCounter()?.add(effectiveUsage.output_tokens, {
    ...attrs,
    type: 'output',
  })
  getTokenCounter()?.add(effectiveUsage.cache_read_input_tokens ?? 0, {
    ...attrs,
    type: 'cacheRead',
  })
  getTokenCounter()?.add(effectiveUsage.cache_creation_input_tokens ?? 0, {
    ...attrs,
    type: 'cacheCreation',
  })

  // Official 2.1.333 (#186) + 2.1.347 (#549): emit `session.measure` with cost
  // and promptCache status, omitting `promptCache` for advisor sub-calls so
  // advisor turns never clobber the main thread's prompt cache warmth state.
  const isAdvisorSubCall = attribution?.isAdvisorSubCall === true
  const cacheReadTokens = effectiveUsage.cache_read_input_tokens ?? 0
  const cacheCreateTokens = effectiveUsage.cache_creation_input_tokens ?? 0
  const cacheWarm = cacheReadTokens > 0 || cacheCreateTokens > 0
  const ttlMs =
    attribution?.intendedPromptCacheTtl === '1h' ? 3_600_000 : 300_000
  const measureTopics: Array<'cost' | 'promptCache'> = isAdvisorSubCall
    ? ['cost']
    : ['cost', 'promptCache']
  void import('./utils/plugins/functionHooks/promptAndSession.js')
    .then(({ dispatchSessionMeasure }) =>
      dispatchSessionMeasure(measureTopics, {
        cost: {
          usd: effectiveCost,
          model,
          inputTokens: effectiveUsage.input_tokens,
          outputTokens: effectiveUsage.output_tokens,
        },
        ...(!isAdvisorSubCall
          ? {
              promptCache: {
                isWarm: cacheWarm,
                ...(cacheWarm ? { expiresAt: Date.now() + ttlMs } : {}),
              },
            }
          : {}),
      }),
    )
    .catch(() => {})

  let totalCost = effectiveCost
  for (const advisorUsage of advisorUsagesToCredit) {
    const advisorCost = calculateUSDCost(advisorUsage.model, advisorUsage)
    logEvent('tengu_advisor_tool_token_usage', {
      advisor_model:
        advisorUsage.model as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      input_tokens: advisorUsage.input_tokens,
      output_tokens: advisorUsage.output_tokens,
      cache_read_input_tokens: advisorUsage.cache_read_input_tokens ?? 0,
      cache_creation_input_tokens:
        advisorUsage.cache_creation_input_tokens ?? 0,
      cost_usd_micros: Math.round(advisorCost * 1_000_000),
    })
    // densable: advisor recursion keeps same skill/mcp attribution bag (without parent responseId)
    // Official 2.1.347 (#549): mark as advisor sub-call so prompt cache tracker skips it.
    const advisorAttribution: SessionCostAttribution = attribution
      ? {
          ...attribution,
          messageId: undefined,
          requestId: undefined,
          isAdvisorSubCall: true,
        }
      : { isAdvisorSubCall: true }
    totalCost += addToTotalSessionCost(
      advisorCost,
      advisorUsage,
      advisorUsage.model,
      advisorAttribution,
    )
  }
  return totalCost
}

/**
 * Official 2.1.325 #2370: credit a plugin mod's `$.model.complete` or
 * `$.model.classify` API call to the session's cost & token totals so `/cost`,
 * `$.session.usage()`, `--max-budget-usd`, and OTEL cost/token metrics count
 * mod model calls.
 */
export function recordModModelUsage(
  model: string,
  usage: {
    input_tokens: number
    output_tokens: number
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
  },
  querySource:
    | 'plugin_model_complete'
    | 'plugin_model_classify' = 'plugin_model_complete',
): number {
  const normalizedUsage: Usage = {
    input_tokens: usage.input_tokens,
    output_tokens: usage.output_tokens,
    cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
    server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
    service_tier: null,
    cache_creation: {
      ephemeral_1h_input_tokens: 0,
      ephemeral_5m_input_tokens: 0,
    },
    inference_geo: null,
    iterations: null,
    speed: null,
  }
  const costUSD = calculateUSDCost(model, normalizedUsage)
  return addToTotalSessionCost(costUSD, normalizedUsage, model, {
    querySource,
  })
}

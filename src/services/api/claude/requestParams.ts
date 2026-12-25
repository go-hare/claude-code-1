import type {
  BetaMessageStreamParams,
  BetaOutputConfig,
} from '@anthropic-ai/sdk/resources/beta/messages/messages.mjs'
import { getSessionId, isEffortUnsupported } from 'src/bootstrap/state.js'
import {
  EFFORT_BETA_HEADER,
  TASK_BUDGETS_BETA_HEADER,
} from 'src/constants/betas.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import { shouldIncludeFirstPartyOnlyBetas } from 'src/utils/betas.js'
import { logForDebugging } from 'src/utils/debug.js'
import {
  type EffortValue,
  modelSupportsEffort,
  supportsCachePreservingEffortSwitch,
} from 'src/utils/effort.js'
import { getOauthAccountInfo } from '../../../utils/auth.js'
import { getOrCreateUserID } from '../../../utils/config.js'
import {
  CAPPED_DEFAULT_MAX_TOKENS,
  getModelMaxOutputTokens,
} from '../../../utils/context.js'
import {
  isEnvDefinedFalsy,
  isEnvTruthy,
  parsePositiveEnvInt,
} from '../../../utils/envUtils.js'
import {
  getAPIProvider,
  isCustomAnthropicBaseUrlProxy,
} from '../../../utils/model/providers.js'
import { validateBoundedIntEnvVar } from '../../../utils/envValidation.js'
import { errorMessage } from '../../../utils/errors.js'
import { safeParseJSON } from '../../../utils/json.js'
import { jsonStringify } from '../../../utils/slowOperations.js'

import {
  resolveMaxOutputTokensOverride,
  clampMaxOutputTokensOverride,
  isRemoteEnvEnabled,
} from '../../../utils/residualFinalEnvGates.js'
/**
 * densable 2.1.219 zie — network-down codes (no route / refuse / DNS).
 * Mid-stream: cause=network_down when finalizing partial content.
 * densable 2.1.238 #17: SEA `rhe` 仍含 ERR_PROXY_TUNNEL — 不从本集合移除。
 * 点名文案在 formatAPIError（T9r），不是新 cause enum / F4y。
 */
export const STREAM_NETWORK_DOWN_CODES = new Set([
  'ECONNREFUSED',
  'ConnectionRefused',
  'ENOTFOUND',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'EAI_AGAIN',
  'FailedToOpenSocket',
  'ERR_PROXY_TUNNEL',
])

/**
 * densable 2.1.219 Kie — stale keep-alive / dead pooled socket codes.
 * Mid-stream: cause=stale_connection when not in zie.
 */
export const STREAM_STALE_CONNECTION_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ConnectionClosed',
  'ETIMEDOUT',
  'ECONNABORTED',
  'ERR_SOCKET_CLOSED',
  'StreamSuspended',
])

// Define a type that represents valid JSON values
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonObject
  | JsonArray
export type JsonObject = { [key: string]: JsonValue }
export type JsonArray = JsonValue[]

/**
 * Assemble the extra body parameters for the API request, based on the
 * CLAUDE_CODE_EXTRA_BODY environment variable if present and on any beta
 * headers (primarily for Bedrock requests).
 *
 * @param betaHeaders - An array of beta headers to include in the request.
 * @returns A JSON object representing the extra body parameters.
 */
export function getExtraBodyParams(betaHeaders?: string[]): JsonObject {
  // Parse user's extra body parameters first
  const extraBodyStr = process.env.CLAUDE_CODE_EXTRA_BODY
  let result: JsonObject = {}

  if (extraBodyStr) {
    try {
      // Parse as JSON, which can be null, boolean, number, string, array or object
      const parsed = safeParseJSON(extraBodyStr)
      // We expect an object with key-value pairs to spread into API parameters
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        // Shallow clone — safeParseJSON is LRU-cached and returns the same
        // object reference for the same string. Mutating `result` below
        // would poison the cache, causing stale values to persist.
        result = { ...(parsed as JsonObject) }
      } else {
        logForDebugging(
          `CLAUDE_CODE_EXTRA_BODY env var must be a JSON object, but was given ${extraBodyStr}`,
          { level: 'error' },
        )
      }
    } catch (error) {
      logForDebugging(
        `Error parsing CLAUDE_CODE_EXTRA_BODY: ${errorMessage(error)}`,
        { level: 'error' },
      )
    }
  }

  // Handle beta headers if provided
  if (betaHeaders && betaHeaders.length > 0) {
    if (result.anthropic_beta && Array.isArray(result.anthropic_beta)) {
      // Add to existing array, avoiding duplicates
      const existingHeaders = result.anthropic_beta as string[]
      const newHeaders = betaHeaders.filter(
        header => !existingHeaders.includes(header),
      )
      result.anthropic_beta = [...existingHeaders, ...newHeaders]
    } else {
      // Create new array with the beta headers
      result.anthropic_beta = betaHeaders
    }
  }

  return result
}

/**
 * Official 2.1.337 (`chunk-872997pb.js@4747120` `q$o`):
 * Protected request fields that `CLAUDE_CODE_EXTRA_BODY` must not overwrite or
 * inject when auto mode's server safeguard check is active (and `safeguards`
 * must never be injected via extra body even when server classifier is off).
 */
export const AUTO_MODE_PROTECTED_EXTRA_BODY_FIELDS = [
  'safeguards',
  'messages',
  'tools',
  'tool_choice',
] as const

export function stripProtectedExtraBodyFields(
  extraBodyParams: Record<string, unknown>,
  opts: {
    autoModeServerCheckActive: boolean
  },
): string[] {
  const keysToCheck: readonly string[] = opts.autoModeServerCheckActive
    ? AUTO_MODE_PROTECTED_EXTRA_BODY_FIELDS
    : AUTO_MODE_PROTECTED_EXTRA_BODY_FIELDS
  const stripped = keysToCheck.filter(key => key in extraBodyParams)
  if (stripped.length === 0) {
    return []
  }
  for (const key of stripped) {
    delete extraBodyParams[key]
  }
  if (opts.autoModeServerCheckActive) {
    logForDebugging(
      `Leaving ${stripped.join(', ')} out of CLAUDE_CODE_EXTRA_BODY for this request, because auto mode's server check reads these fields or depends on them.`,
      { level: 'warn' },
    )
  } else {
    logForDebugging(
      `Leaving ${stripped.join(', ')} out of CLAUDE_CODE_EXTRA_BODY for this request, because core request fields and safeguards cannot be overridden via CLAUDE_CODE_EXTRA_BODY.`,
      { level: 'warn' },
    )
  }
  return stripped
}

/**
 * Configure effort parameters for API request.
 */
export function configureEffortParams(
  effortValue: EffortValue | undefined,
  outputConfig: BetaOutputConfig,
  extraBodyParams: Record<string, unknown>,
  betas: string[],
  model: string,
): void {
  if (!modelSupportsEffort(model) || 'effort' in outputConfig) {
    return
  }
  if (isEffortUnsupported(model)) {
    return
  }

  // Official 2.1.347 (#568): On newer models (4.6+/5.x+) across first-party,
  // Bedrock, Google Cloud (Vertex), and Claude apps gateway, effort is GA so
  // we keep `betas` stable (do not push/toggle `effort-2025-11-24`) when
  // changing `/effort` to preserve the prompt cache.
  const keepCacheStable = supportsCachePreservingEffortSwitch(model)

  if (effortValue === undefined) {
    if (!keepCacheStable && !betas.includes(EFFORT_BETA_HEADER)) {
      betas.push(EFFORT_BETA_HEADER)
    }
  } else if (typeof effortValue === 'string') {
    // densable: string effort levels including xhigh pass through as-is.
    // resolveAppliedEffort already clamped unsupported max/xhigh → high.
    // SDK BetaOutputConfig.effort types lag wire (no xhigh yet) — cast.
    ;(outputConfig as { effort?: EffortValue }).effort = effortValue
    if (!keepCacheStable && !betas.includes(EFFORT_BETA_HEADER)) {
      betas.push(EFFORT_BETA_HEADER)
    }
  } else if (process.env.USER_TYPE === 'ant') {
    // Numeric effort override - ant-only (uses anthropic_internal)
    const existingInternal =
      (extraBodyParams.anthropic_internal as Record<string, unknown>) || {}
    extraBodyParams.anthropic_internal = {
      ...existingInternal,
      effort_override: effortValue,
    }
  }
}

// output_config.task_budget — API-side token budget awareness for the model.
// Stainless SDK types don't yet include task_budget on BetaOutputConfig, so we
// define the wire shape locally and cast. The API validates on receipt; see
// api/api/schemas/messages/request/output_config.py:12-39 in the monorepo.
// Beta: task-budgets-2026-03-13 (EAP, claude-strudel-eap only as of Mar 2026).
export type TaskBudgetParam = {
  type: 'tokens'
  total: number
  remaining?: number
}

export function configureTaskBudgetParams(
  taskBudget: { total: number; remaining?: number } | undefined,
  outputConfig: BetaOutputConfig & { task_budget?: TaskBudgetParam },
  betas: string[],
): void {
  if (
    !taskBudget ||
    'task_budget' in outputConfig ||
    !shouldIncludeFirstPartyOnlyBetas()
  ) {
    return
  }
  outputConfig.task_budget = {
    type: 'tokens',
    total: taskBudget.total,
    ...(taskBudget.remaining !== undefined && {
      remaining: taskBudget.remaining,
    }),
  }
  if (!betas.includes(TASK_BUDGETS_BETA_HEADER)) {
    betas.push(TASK_BUDGETS_BETA_HEADER)
  }
}

export function getAPIMetadata() {
  // https://docs.google.com/document/d/1dURO9ycXXQCBS0V4Vhl4poDBRgkelFc5t2BNPoEgH5Q/edit?tab=t.0#heading=h.5g7nec5b09w5
  let extra: JsonObject = {}
  const extraStr = process.env.CLAUDE_CODE_EXTRA_METADATA
  if (extraStr) {
    const parsed = safeParseJSON(extraStr, false)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      extra = parsed as JsonObject
    } else {
      logForDebugging(
        `CLAUDE_CODE_EXTRA_METADATA env var must be a JSON object, but was given ${extraStr}`,
        { level: 'error' },
      )
    }
  }

  // Official 2.1.346: include `cc_entrypoint` in `metadata.user_id` for
  // requests routed through an LLM gateway unless CLAUDE_CODE_ATTRIBUTION_HEADER=0.
  const isGatewayRouted =
    getAPIProvider() === 'gateway' || isCustomAnthropicBaseUrlProxy()
  const includeEntrypoint =
    isGatewayRouted &&
    !isEnvDefinedFalsy(process.env.CLAUDE_CODE_ATTRIBUTION_HEADER)
  const ccEntrypoint = process.env.CLAUDE_CODE_ENTRYPOINT || 'cli'

  return {
    user_id: jsonStringify({
      ...extra,
      device_id: getOrCreateUserID(),
      // Only include OAuth account UUID when actively using OAuth authentication
      account_uuid: getOauthAccountInfo()?.accountUuid ?? '',
      session_id: getSessionId(),
      ...(includeEntrypoint ? { cc_entrypoint: ccEntrypoint } : {}),
    }),
  }
}

/**
 * Per-attempt timeout for non-streaming fallback requests, in milliseconds.
 * Reads API_TIMEOUT_MS when set so slow backends and the streaming path
 * share the same ceiling.
 *
 * Remote sessions default to 120s to stay under CCR's container idle-kill
 * (~5min) so a hung fallback to a wedged backend surfaces a clean
 * APIConnectionTimeoutError instead of stalling past SIGKILL.
 *
 * Otherwise defaults to 300s — long enough for slow backends without
 * approaching the API's 10-minute non-streaming boundary.
 */
export const BEDROCK_LONG_WAIT_TIMEOUT_MS = 900_000
export const BEDROCK_REDUCED_MAX_RETRIES = 2

/**
 * Official 2.1.354 (#135): extract `inference_geo` from `CLAUDE_CODE_EXTRA_BODY`
 * when present as a non-empty string.
 */
export function getExtraBodyInferenceGeo(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const extraBodyStr = env.CLAUDE_CODE_EXTRA_BODY
  if (!extraBodyStr) return undefined
  try {
    const parsed = safeParseJSON(extraBodyStr)
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).inference_geo === 'string'
    ) {
      const geo = (
        (parsed as Record<string, unknown>).inference_geo as string
      ).trim()
      return geo.length > 0 ? geo : undefined
    }
  } catch {
    // Ignore invalid JSON; logged by getExtraBodyParams
  }
  return undefined
}

/**
 * Official 2.1.354 (#135): true when the model identifier refers to Haiku 4.5,
 * which cannot honor `inference_geo` for status summaries or `--bg` names.
 */
export function isHaiku45Model(model: string | undefined): boolean {
  if (!model) return false
  return /haiku[-_. ]?4[-_.]5/i.test(model)
}

/**
 * Official 2.1.354 (#135): when `inference_geo` is set in
 * `CLAUDE_CODE_EXTRA_BODY` and the small model (`ANTHROPIC_DEFAULT_HAIKU_MODEL`)
 * is Haiku 4.5, fall back to the session's model so `inference_geo` is sent.
 */
export function resolveSmallTaskModelWithInferenceGeo(opts: {
  smallModel: string
  sessionModel?: string
  env?: NodeJS.ProcessEnv
}): { model: string; inferenceGeo: string | undefined } {
  const inferenceGeo = getExtraBodyInferenceGeo(opts.env)
  if (inferenceGeo && isHaiku45Model(opts.smallModel) && opts.sessionModel) {
    return { model: opts.sessionModel, inferenceGeo }
  }
  return { model: opts.smallModel, inferenceGeo }
}

function isRetryWatchdogEnvActive(env: NodeJS.ProcessEnv): boolean {
  const raw = env.CLAUDE_CODE_RETRY_WATCHDOG
  if (!raw) return false
  if (isEnvTruthy(raw)) return true
  const parsed = Number.parseInt(raw, 10)
  return !Number.isNaN(parsed) && parsed > 0
}

/**
 * Official 2.1.354 (#130): Bedrock requests with betas off or after a failed
 * stream wait up to 15 minutes (`900_000` ms) and retry less (`2`), unless
 * `CLAUDE_CODE_RETRY_WATCHDOG` is set; `CLAUDE_STREAM_IDLE_TIMEOUT_MS=300000`
 * undoes both the longer wait and reduced retry cap.
 */
export function getBedrockLongRequestMaxRetries(opts?: {
  provider?: ReturnType<typeof getAPIProvider>
  env?: NodeJS.ProcessEnv
  betasOff?: boolean
  afterFailedStream?: boolean
}): number | undefined {
  const env = opts?.env ?? process.env
  const provider = opts?.provider ?? getAPIProvider()
  if (provider !== 'bedrock') return undefined
  const applies =
    opts?.afterFailedStream !== false ||
    opts?.betasOff === true ||
    isEnvTruthy(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS)
  if (!applies) return undefined
  if (isRetryWatchdogEnvActive(env)) return undefined
  const streamIdleOverride = parsePositiveEnvInt(
    env.CLAUDE_STREAM_IDLE_TIMEOUT_MS,
  )
  if (streamIdleOverride !== undefined && streamIdleOverride <= 300_000) {
    return undefined
  }
  return BEDROCK_REDUCED_MAX_RETRIES
}

export function getNonstreamingFallbackTimeoutMs(opts?: {
  provider?: ReturnType<typeof getAPIProvider>
  env?: NodeJS.ProcessEnv
  betasOff?: boolean
  afterFailedStream?: boolean
}): number {
  const env = opts?.env ?? process.env
  const override = parsePositiveEnvInt(env.API_TIMEOUT_MS)
  if (override !== undefined) return override
  const provider = opts?.provider ?? getAPIProvider()
  // Official 2.1.354 (#62/#130): Bedrock requests with betas off or after a
  // failed stream wait up to 15 minutes unless CLAUDE_CODE_RETRY_WATCHDOG is
  // set or CLAUDE_STREAM_IDLE_TIMEOUT_MS overrides (e.g. =300000 undoes it).
  if (
    provider === 'bedrock' &&
    !isRetryWatchdogEnvActive(env) &&
    (opts?.afterFailedStream !== false ||
      opts?.betasOff === true ||
      isEnvTruthy(env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS))
  ) {
    const streamIdleOverride = parsePositiveEnvInt(
      env.CLAUDE_STREAM_IDLE_TIMEOUT_MS,
    )
    if (streamIdleOverride !== undefined) {
      return streamIdleOverride
    }
    return BEDROCK_LONG_WAIT_TIMEOUT_MS
  }
  // Official REMOTE densable — shorter non-streaming timeout under CCR.
  const isRemote = opts?.env
    ? isEnvTruthy(env.CLAUDE_CODE_REMOTE)
    : isRemoteEnvEnabled()
  return isRemote ? 120_000 : 300_000
}

// Non-streaming requests have a 10min max per the docs:
// https://platform.claude.com/docs/en/api/errors#long-requests
// The SDK's 21333-token cap is derived from 10min × 128k tokens/hour, but we
// bypass it by setting a client-level timeout, so we can cap higher.
export const MAX_NON_STREAMING_TOKENS = 64_000

/**
 * Adjusts thinking budget when max_tokens is capped for non-streaming fallback.
 * Ensures the API constraint: max_tokens > thinking.budget_tokens
 *
 * @param params - The parameters that will be sent to the API
 * @param maxTokensCap - The maximum allowed tokens (MAX_NON_STREAMING_TOKENS)
 * @returns Adjusted parameters with thinking budget capped if needed
 */
export function adjustParamsForNonStreaming<
  T extends {
    max_tokens: number
    thinking?: BetaMessageStreamParams['thinking']
  },
>(params: T, maxTokensCap: number): T {
  const cappedMaxTokens = Math.min(params.max_tokens, maxTokensCap)

  // Adjust thinking budget if it would exceed capped max_tokens
  // to maintain the constraint: max_tokens > thinking.budget_tokens
  const adjustedParams = { ...params }
  if (
    adjustedParams.thinking?.type === 'enabled' &&
    adjustedParams.thinking.budget_tokens
  ) {
    adjustedParams.thinking = {
      ...adjustedParams.thinking,
      budget_tokens: Math.min(
        adjustedParams.thinking.budget_tokens,
        cappedMaxTokens - 1, // Must be at least 1 less than max_tokens
      ),
    }
  }

  return {
    ...adjustedParams,
    max_tokens: cappedMaxTokens,
  }
}

function isMaxTokensCapEnabled(): boolean {
  // 3P default: false (not validated on Bedrock/Vertex)
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_otk_slot_v1', false)
}

export function getMaxOutputTokensForModel(model: string): number {
  const maxOutputTokens = getModelMaxOutputTokens(model)

  // Slot-reservation cap: drop default to 8k for all models. BQ p99 output
  // = 4,911 tokens; 32k/64k defaults over-reserve 8-16× slot capacity.
  // Requests hitting the cap get one clean retry at 64k (query.ts
  // max_output_tokens_escalate). Math.min keeps models with lower native
  // defaults (e.g. claude-3-opus at 4k) at their native value. Applied
  // before the env-var override so CLAUDE_CODE_MAX_OUTPUT_TOKENS still wins.
  const defaultTokens = isMaxTokensCapEnabled()
    ? Math.min(maxOutputTokens.default, CAPPED_DEFAULT_MAX_TOKENS)
    : maxOutputTokens.default

  // Official MAX_OUTPUT_TOKENS densable: pure parse + bounded clamp, with
  // validateBoundedIntEnvVar fallback for logging side effects.
  try {
    const override = resolveMaxOutputTokensOverride()
    if (override === null) {
      return defaultTokens
    }
    return clampMaxOutputTokensOverride(
      override,
      defaultTokens,
      maxOutputTokens.upperLimit,
    ).effective
  } catch {
    const result = validateBoundedIntEnvVar(
      'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
      process.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS,
      defaultTokens,
      maxOutputTokens.upperLimit,
    )
    return result.effective
  }
}

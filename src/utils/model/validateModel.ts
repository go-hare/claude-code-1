// biome-ignore-all assist/source/organizeImports: ANT-ONLY import markers must not be reordered
import { MODEL_ALIASES } from './aliases.js'
import { isModelAllowed } from './modelAllowlist.js'
import { getAPIProvider } from './providers.js'
import { sideQuery } from '../sideQuery.js'
import {
  NotFoundError,
  APIError,
  APIConnectionError,
  AuthenticationError,
} from '@anthropic-ai/sdk'
import { getModelStrings } from './modelStrings.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionRoot.js'

// Cache valid models per SessionHost to avoid repeated API calls
const validModelCacheHostSlot = new HostSlot<Map<string, boolean>>(
  () => new Map(),
)

/** Official 2.1.333 (#213) `T = 2500`: max retry window for overloaded 529 answers. */
export const OVERLOADED_RETRY_WINDOW_MS = 2500

export type ValidateModelOptions = {
  /** Skip overloaded retry loop for automatic background probes. */
  automatic?: boolean
  signal?: AbortSignal
  /** Override retry window (ms) for tests. Defaults to 2500ms. */
  retryWindowMs?: number
  /** Override sleep implementation for tests. */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** Override now() clock for tests. */
  nowFn?: () => number
}

export type ValidateModelResult = {
  valid: boolean
  error?: string
  /** Official 2.1.325 #2286: true when model availability could not be checked due to network/offline failure. */
  checkFailed?: boolean
  /** Official 2.1.333 #213: present when the API answered with a retryable 529 overloaded error. */
  overloaded?: { retryAfter: string | null }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function computeOverloadedRetryDelayMs(
  attempt: number,
  retryAfterHeader: string | null,
): number {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader)
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.round(seconds * 1000)
    }
  }
  const baseMs = 500 * 2 ** Math.max(0, attempt - 1)
  return Math.min(baseMs, 2000)
}

/**
 * Official 2.1.325 #2286: classify whether a `/model <name>` check failure is
 * an inability to verify availability (e.g. offline/network error) vs an
 * actual organization restriction.
 */
export function formatModelRestrictionOrCheckError(
  model: string,
  probeResult?: ValidateModelResult,
): { code: 'check_failed' | 'restricted_by_org'; message: string } {
  if (probeResult?.checkFailed) {
    return {
      code: 'check_failed',
      message:
        probeResult.error ||
        `Could not check whether model '${model}' is available — check your network connection and try again.`,
    }
  }
  return {
    code: 'restricted_by_org',
    message: `Model '${model}' is not available. Your organization restricts model selection.`,
  }
}

/**
 * Validates a model by attempting an actual API call.
 * Official 2.1.333 (#213): retries overloaded (529) answers for up to 2.5s
 * unless `options.automatic` is true or `options.signal` is aborted.
 */
export async function validateModel(
  model: string,
  options: ValidateModelOptions = {},
): Promise<ValidateModelResult> {
  const normalizedModel = model.trim()

  // Empty model is invalid
  if (!normalizedModel) {
    return { valid: false, error: 'Model name cannot be empty' }
  }

  // Check against availableModels allowlist before any API call
  if (!isModelAllowed(normalizedModel)) {
    return {
      valid: false,
      error: `Model '${normalizedModel}' is not in the list of available models`,
    }
  }

  // Check if it's a known alias (these are always valid)
  const lowerModel = normalizedModel.toLowerCase()
  if ((MODEL_ALIASES as readonly string[]).includes(lowerModel)) {
    return { valid: true }
  }

  // Check if it matches ANTHROPIC_CUSTOM_MODEL_OPTION (pre-validated by the user)
  if (normalizedModel === process.env.ANTHROPIC_CUSTOM_MODEL_OPTION) {
    return { valid: true }
  }

  // Check cache first
  const validModelCache = validModelCacheHostSlot.of(getBootstrapSessionHost())
  if (validModelCache.has(normalizedModel)) {
    return { valid: true }
  }

  const nowFn = options.nowFn ?? Date.now
  const sleepFn = options.sleepFn ?? defaultSleep
  const retryWindowMs = options.retryWindowMs ?? OVERLOADED_RETRY_WINDOW_MS
  const startedAt = nowFn()

  // Try to make an actual API call with minimal parameters, retrying overloaded
  // (529) responses within the 2.5s window (official `eMs` loop).
  let lastResult: ValidateModelResult
  for (let attempt = 0; ; attempt++) {
    try {
      await sideQuery({
        model: normalizedModel,
        max_tokens: 1,
        maxRetries: 0,
        querySource: 'model_validation',
        ...(options.signal ? { signal: options.signal } : {}),
        messages: [
          {
            role: 'user',
            content: [
              {
                type: 'text',
                text: 'Hi',
                cache_control: { type: 'ephemeral' },
              },
            ],
          },
        ],
      })

      validModelCache.set(normalizedModel, true)
      return { valid: true }
    } catch (error) {
      lastResult = handleValidationError(error, normalizedModel)
    }

    if (lastResult.valid || !lastResult.overloaded || options.automatic) {
      break
    }
    const delayMs = computeOverloadedRetryDelayMs(
      attempt + 1,
      lastResult.overloaded.retryAfter,
    )
    if (nowFn() - startedAt + delayMs >= retryWindowMs) {
      break
    }
    await sleepFn(delayMs, options.signal)
    if (options.signal?.aborted) {
      break
    }
  }

  return lastResult
}

function handleValidationError(
  error: unknown,
  modelName: string,
): ValidateModelResult {
  // NotFoundError (404) means the model doesn't exist
  if (error instanceof NotFoundError) {
    const fallback = get3PFallbackSuggestion(modelName)
    const suggestion = fallback ? `. Try '${fallback}' instead` : ''
    return {
      valid: false,
      error: `Model '${modelName}' not found${suggestion}`,
    }
  }

  // Official 2.1.325 #2286: distinguish connectivity failures (unable to check)
  // from organization/account model restrictions.
  if (error instanceof APIConnectionError) {
    const causeStatus = (
      error.cause as { status?: number; retryAfter?: string | null } | undefined
    )?.status
    const causeRetryAfter =
      (error.cause as { retryAfter?: string | null } | undefined)?.retryAfter ??
      null
    return {
      valid: false,
      checkFailed: true,
      error: `Could not check whether model '${modelName}' is available — check your network connection and try again.`,
      ...(causeStatus === 529
        ? { overloaded: { retryAfter: causeRetryAfter } }
        : {}),
    }
  }

  // For other API errors, provide context-specific messages
  if (error instanceof APIError) {
    if (error instanceof AuthenticationError) {
      return {
        valid: false,
        error: 'Authentication failed. Please check your API credentials.',
      }
    }

    // Check error body for model-specific errors
    const errorBody = error.error as unknown
    if (
      errorBody &&
      typeof errorBody === 'object' &&
      'type' in errorBody &&
      errorBody.type === 'not_found_error' &&
      'message' in errorBody &&
      typeof errorBody.message === 'string' &&
      errorBody.message.includes('model:')
    ) {
      return { valid: false, error: `Model '${modelName}' not found` }
    }

    const isOverloaded =
      error.status === 529 && error.headers?.get?.('x-should-retry') !== 'false'

    // Generic API error
    return {
      valid: false,
      error: `API error: ${error.message}`,
      ...(isOverloaded
        ? {
            overloaded: {
              retryAfter: error.headers?.get?.('retry-after') ?? null,
            },
          }
        : {}),
    }
  }

  // For unknown errors, be safe and reject
  const errorMessage = error instanceof Error ? error.message : String(error)
  return {
    valid: false,
    error: `Unable to validate model: ${errorMessage}`,
  }
}

// @[MODEL LAUNCH]: Add a fallback suggestion chain for the new model → previous version
/**
 * Suggest a fallback model for 3P users when the selected model is unavailable.
 */
function get3PFallbackSuggestion(model: string): string | undefined {
  if (getAPIProvider() === 'firstParty') {
    return undefined
  }
  const lowerModel = model.toLowerCase()
  if (lowerModel.includes('opus-4-7') || lowerModel.includes('opus_4_7')) {
    return getModelStrings().opus46
  }
  if (lowerModel.includes('opus-4-6') || lowerModel.includes('opus_4_6')) {
    return getModelStrings().opus41
  }
  if (lowerModel.includes('sonnet-4-6') || lowerModel.includes('sonnet_4_6')) {
    return getModelStrings().sonnet45
  }
  if (lowerModel.includes('sonnet-4-5') || lowerModel.includes('sonnet_4_5')) {
    return getModelStrings().sonnet40
  }
  return undefined
}

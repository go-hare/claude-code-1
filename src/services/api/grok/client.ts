import OpenAI from 'openai'
import { getProxyFetchOptions } from 'src/utils/proxy.js'
import { getBootstrapSessionHost, HostSlot } from 'src/utils/sessionRoot.js'

/**
 * Environment variables:
 *
 * GROK_API_KEY (or XAI_API_KEY): Required. API key for the xAI Grok endpoint.
 * GROK_BASE_URL: Optional. Defaults to https://api.x.ai/v1.
 */

const DEFAULT_BASE_URL = 'https://api.x.ai/v1'

const grokClientHostSlot = new HostSlot<{ cachedClient: OpenAI | null }>(
  () => ({ cachedClient: null }),
)

export function getGrokClient(options?: {
  maxRetries?: number
  fetchOverride?: typeof fetch
  source?: string
}): OpenAI {
  const canUseCache =
    !options?.fetchOverride && options?.maxRetries === undefined
  const hostState = grokClientHostSlot.of(getBootstrapSessionHost())
  if (canUseCache && hostState.cachedClient) return hostState.cachedClient

  const apiKey = process.env.GROK_API_KEY || process.env.XAI_API_KEY || ''
  const baseURL = process.env.GROK_BASE_URL || DEFAULT_BASE_URL

  const client = new OpenAI({
    apiKey,
    baseURL,
    maxRetries: options?.maxRetries ?? 0,
    timeout: parseInt(process.env.API_TIMEOUT_MS || String(600 * 1000), 10),
    dangerouslyAllowBrowser: true,
    fetchOptions: getProxyFetchOptions({ forAnthropicAPI: false }),
    ...(options?.fetchOverride && { fetch: options.fetchOverride }),
  })

  if (canUseCache) {
    hostState.cachedClient = client
  }

  return client
}

export function clearGrokClientCache(): void {
  const hostState = grokClientHostSlot.peek(getBootstrapSessionHost())
  if (hostState) {
    hostState.cachedClient = null
  }
}

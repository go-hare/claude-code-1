import Anthropic, { type ClientOptions } from '@anthropic-ai/sdk'
import { createHash, randomUUID } from 'crypto'
import type { GoogleAuth } from 'google-auth-library'
import {
  checkAndRefreshOAuthTokenIfNeeded,
  detectActiveConsoleFallbackCredential,
  ensureHomeEnvForCloudCredentials,
  getAnthropicApiKey,
  getAnthropicApiKeyWithSource,
  getApiKeyFromApiKeyHelper,
  getAuthTokenSource,
  getActiveProfileWire,
  getClaudeAIOAuthTokens,
  getDefaultAwsProviderChain,
  hostManagedAwsSdkCredentials,
  isClaudeAISubscriber,
  isHostManagedProviderAuth,
  isOAuthRefreshDead,
  refreshAndGetAwsCredentials,
  refreshGcpCredentialsIfNeeded,
} from 'src/utils/auth.js'
import {
  getOAuthAccountOnHold,
  OAuthAccountOnHoldError,
  OAuthRefreshDeadError,
  OAuthRefreshLockTimeoutError,
} from 'src/utils/accountOnHold.js'
import type { AgentContext } from 'src/utils/agentContext.js'
import { getUserAgent } from 'src/utils/http.js'
import { getMainLoopModel, getSmallFastModel } from 'src/utils/model/model.js'
import { firstPartyNameToCanonical } from 'src/utils/model/canonicalName.js'
import {
  resolveAwsRegionForModel,
  resolveOrganizationBedrockFipsUrl,
} from 'src/utils/model/bedrock.js'
import {
  getAPIProvider,
  isFirstPartyAnthropicBaseUrl,
} from 'src/utils/model/providers.js'
import { wrapFetchWithBedrockContentTypeGuard } from './bedrockContentTypeGuard.js'
import { wrapFetchWithBodyIdleWatchdog } from 'src/utils/bodyIdleWatchdog.js'
import { wrapFetchWithFirstByteWatchdog } from 'src/utils/firstByteWatchdog.js'
import { getProxyFetchOptions } from 'src/utils/proxy.js'
import {
  resolveByteStreamIdleTimeoutMs,
  resolveRaisedConnectionIdleTimeoutMs,
  shouldEnableBodyIdleWatchdog,
} from 'src/utils/streamWatchdogGates.js'
import { getSettingsForSource } from 'src/utils/settings/settings.js'
import { refusePinnedFoundryKeyOffItsResource } from 'src/utils/auth/foundryPinnedKey.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from 'src/services/analytics/growthbook.js'
import {
  getIsNonInteractiveSession,
  getSessionId,
} from 'src/bootstrap/state.js'
import { getOauthConfig } from '../../constants/oauth.js'
import { isDebugToStdErr, logForDebugging } from '../../utils/debug.js'
import {
  getAWSRegion,
  getVertexRegionForModel,
  isEnvTruthy,
  parsePositiveEnvInt,
} from '../../utils/envUtils.js'
import { applyGzipRequestBodyInit } from '../../utils/gzipRequestBodies.js'
import {
  formatGatewaySessionExpiredError,
  getGatewayAuth,
  isGatewayAuthExpired,
  resolveGatewayFromEnv,
} from '../../utils/gatewayEnv.js'
import {
  extractAuthorizationHeader,
  isAnthropicGoogleCloudProviderEnabled,
  shouldSkipAnthropicGoogleCloudAuth,
  isAnthropicAwsProviderEnabled,
  isMantleProviderEnabled,
  shouldSkipAnthropicAwsAuth,
  shouldSkipMantleAuth,
  apiKeyFromAuthorizationHeader as apiKeyFromAuthorizationHeaderGate,
  getHfiBearerToken,
  isUseBedrockEnvEnabled,
  isUseFoundryEnvEnabled,
  isUseVertexEnvEnabled,
  isSkipBedrockAuthEnvEnabled,
  isSkipFoundryAuthEnvEnabled,
  isSkipVertexAuthEnvEnabled,
  isSkipAwsCredCacheEnvEnabled,
  isAdditionalProtectionEnabled,
} from '../../utils/residualFinalEnvGates.js'
import { shouldPropagateTraceparent } from '../../utils/propagateTraceparent.js'
import { assertValidOutgoingHeaders } from './invalidRequestHeader.js'
import {
  applyResponseCompressionPolicy,
  wrapFetchWithModelRedirectGuard,
} from './modelRedirectGuard.js'
export {
  applyResponseCompressionPolicy,
  createRedirectRefusedError,
  extractFetchMethodAndUrl,
  hasAnyProxyConfigured,
  inspectAndFollowModelRedirects,
  isAnthropicApiHost,
  isRedirectCheckEnabled,
  isRedirectRefusedError,
  isUnexpectedRedirectError,
  MAX_SAFE_REDIRECT_HOPS,
  noteModelCallRefused,
  parseTriBoolEnv,
  recordApiRedirect,
  REDIRECT_CHECK_KILLSWITCH_FLAG,
  resetApiRedirectCountsForTests,
  RESPONSE_COMPRESSION_DISABLE_FLAG,
  runWithModelRedirectTracking,
  shouldDisableResponseCompression,
  wrapFetchWithModelRedirectGuard,
} from './modelRedirectGuard.js'

/**
 * Environment variables for different client types:
 *
 * Direct API:
 * - ANTHROPIC_API_KEY: Required for direct API access
 *
 * AWS Bedrock:
 * - AWS credentials configured via aws-sdk defaults
 * - AWS_REGION or AWS_DEFAULT_REGION: Sets the AWS region for all models (default: us-east-1)
 * - ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION: Optional. Override AWS region specifically for the small fast model (Haiku)
 *
 * Foundry (Azure):
 * - ANTHROPIC_FOUNDRY_RESOURCE: Your Azure resource name (e.g., 'my-resource')
 *   For the full endpoint: https://{resource}.services.ai.azure.com/anthropic/v1/messages
 * - ANTHROPIC_FOUNDRY_BASE_URL: Optional. Alternative to resource - provide full base URL directly
 *   (e.g., 'https://my-resource.services.ai.azure.com')
 *
 * Authentication (one of the following):
 * - ANTHROPIC_FOUNDRY_API_KEY: Your Microsoft Foundry API key (if using API key auth)
 * - Azure AD authentication: If no API key is provided, uses DefaultAzureCredential
 *   which supports multiple auth methods (environment variables, managed identity,
 *   Azure CLI, etc.). See: https://docs.microsoft.com/en-us/javascript/api/@azure/identity
 *
 * Vertex AI:
 * - Model-specific region variables (highest priority):
 *   - VERTEX_REGION_CLAUDE_3_5_HAIKU: Region for Claude 3.5 Haiku model
 *   - VERTEX_REGION_CLAUDE_HAIKU_4_5: Region for Claude Haiku 4.5 model
 *   - VERTEX_REGION_CLAUDE_3_5_SONNET: Region for Claude 3.5 Sonnet model
 *   - VERTEX_REGION_CLAUDE_3_7_SONNET: Region for Claude 3.7 Sonnet model
 * - CLOUD_ML_REGION: Optional. The default GCP region to use for all models
 *   If specific model region not specified above
 * - ANTHROPIC_VERTEX_PROJECT_ID: Required. Your GCP project ID
 * - Standard GCP credentials configured via google-auth-library
 *
 * Priority for determining region:
 * 1. Hardcoded model-specific environment variables
 * 2. Global CLOUD_ML_REGION variable
 * 3. Default region from config
 * 4. Fallback region (us-east5)
 */

export const MANAGED_SETTINGS_CHECKSUM_HEADER =
  'x-claude-code-managed-settings-checksum'
export const REQUEST_CLASS_HEADER = 'x-claude-code-request-class'

function canonicalizeForChecksum(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeForChecksum)
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeForChecksum(
        (value as Record<string, unknown>)[key],
      )
    }
    return out
  }
  return value
}

/**
 * Official 2.1.327 `l2` (#373): deterministic `sha256:<hex>` checksum computed
 * over canonically key-sorted JSON of loaded managed settings.
 */
export function computeManagedSettingsChecksum(settings: unknown): string {
  const canonicalJson = JSON.stringify(canonicalizeForChecksum(settings))
  return `sha256:${createHash('sha256').update(canonicalJson).digest('hex')}`
}

/**
 * Official 2.1.327 `fQr` (#373): whether gateway hint headers are enabled.
 */
export function shouldSendGatewayHintHeaders(
  provider: ReturnType<typeof getAPIProvider> = getAPIProvider(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const explicit = env.CLAUDE_CODE_GATEWAY_HINT_HEADERS
  if (explicit !== undefined) {
    return isEnvTruthy(explicit)
  }
  if (provider === 'gateway') return true
  if (provider !== 'firstParty') return false
  return getFeatureValue_CACHED_MAY_BE_STALE('tengu_splendid_sutton', false)
}

/**
 * Official 2.1.327 `NA` / `Ms` (#373): return
 * `{ 'x-claude-code-managed-settings-checksum': 'sha256:...' }` when managed
 * settings set `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`, gateway hint headers are
 * active, the request goes to a gateway or custom base URL (not direct
 * api.anthropic.com and not `ANTHROPIC_UNIX_SOCKET`), and `policySettings` are
 * loaded.
 */
export function getManagedSettingsChecksumHeader(opts?: {
  provider?: ReturnType<typeof getAPIProvider>
  env?: NodeJS.ProcessEnv
  policySettings?: Record<string, unknown> | null
}): Record<string, string> {
  const env = opts?.env ?? process.env
  const provider = opts?.provider ?? getAPIProvider()
  if (provider !== 'gateway' && provider !== 'firstParty') return {}
  if (env.ANTHROPIC_UNIX_SOCKET) return {}
  if (provider === 'firstParty' && isFirstPartyAnthropicBaseUrl(env)) {
    return {}
  }
  if (!shouldSendGatewayHintHeaders(provider, env)) return {}
  const policySettings =
    opts?.policySettings !== undefined
      ? opts.policySettings
      : (getSettingsForSource('policySettings') as Record<
          string,
          unknown
        > | null)
  if (!policySettings) return {}
  const policyEnv =
    typeof policySettings.env === 'object' && policySettings.env !== null
      ? (policySettings.env as Record<string, unknown>)
      : undefined
  const policyHintHeader = policyEnv?.CLAUDE_CODE_GATEWAY_HINT_HEADERS
  if (
    !isEnvTruthy(
      typeof policyHintHeader === 'string' ||
        typeof policyHintHeader === 'boolean' ||
        typeof policyHintHeader === 'number'
        ? String(policyHintHeader)
        : undefined,
    )
  ) {
    return {}
  }
  return {
    [MANAGED_SETTINGS_CHECKSUM_HEADER]:
      computeManagedSettingsChecksum(policySettings),
  }
}

/**
 * Official 2.1.347 (#591): resolve `x-claude-code-request-class` gateway hint
 * header value. Teammates (in-process AND out-of-process panes in tmux or
 * iTerm2) and subagents send `'subagent'`; standalone main sessions send `'main'`.
 */
export function resolveGatewayRequestClass(opts?: {
  agentId?: string
  agentType?: string
  isTeammate?: boolean
  env?: NodeJS.ProcessEnv
}): 'subagent' | 'main' {
  if (opts?.agentId) return 'subagent'
  if (opts?.agentType === 'subagent' || opts?.agentType === 'teammate') {
    return 'subagent'
  }
  if (opts?.isTeammate === true) return 'subagent'
  if (opts?.isTeammate === undefined) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { isTeammate } =
      require('../../utils/teammate.js') as typeof import('../../utils/teammate.js')
    if (isTeammate()) return 'subagent'
  }
  const env = opts?.env ?? process.env
  const inPane = Boolean(env.TMUX || env.ITERM_SESSION_ID)
  if (
    inPane &&
    (Boolean(env.CLAUDE_CODE_TEAM_NAME) ||
      Boolean(env.CLAUDE_CODE_AGENT_ID) ||
      Boolean(env.CLAUDE_CODE_TEAMMATE_NAME))
  ) {
    return 'subagent'
  }
  return 'main'
}

/**
 * Official 2.1.347 (#591): return `{ 'x-claude-code-request-class': ... }`
 * gateway hint header when gateway hint headers are active for a gateway or
 * custom proxy endpoint.
 */
export function getGatewayRequestClassHeader(opts?: {
  provider?: ReturnType<typeof getAPIProvider>
  env?: NodeJS.ProcessEnv
  agentId?: string
  agentType?: string
  isTeammate?: boolean
}): Record<string, string> {
  const env = opts?.env ?? process.env
  const provider = opts?.provider ?? getAPIProvider()
  if (provider !== 'gateway' && provider !== 'firstParty') return {}
  if (env.ANTHROPIC_UNIX_SOCKET) return {}
  if (provider === 'firstParty' && isFirstPartyAnthropicBaseUrl(env)) {
    return {}
  }
  if (!shouldSendGatewayHintHeaders(provider, env)) return {}
  return {
    [REQUEST_CLASS_HEADER]: resolveGatewayRequestClass({
      agentId: opts?.agentId,
      agentType: opts?.agentType,
      isTeammate: opts?.isTeammate,
      env,
    }),
  }
}

/**
 * Official 2.1.327 `Dls` (#374): decode unverified JWT payload and extract
 * `billing_group_tag` claim if present as a non-empty string.
 */
export function extractBillingGroupTagFromJwt(
  jwt: string | undefined,
): string | undefined {
  if (!jwt) return undefined
  const firstDot = jwt.indexOf('.')
  const secondDot = firstDot >= 0 ? jwt.indexOf('.', firstDot + 1) : -1
  if (firstDot < 0 || secondDot < 0) return undefined
  try {
    const payload = JSON.parse(
      Buffer.from(jwt.slice(firstDot + 1, secondDot), 'base64url').toString(
        'utf8',
      ),
    ) as Record<string, unknown>
    const tag = payload?.billing_group_tag
    return typeof tag === 'string' && tag.trim().length > 0
      ? tag.trim()
      : undefined
  } catch {
    return undefined
  }
}

const ATTRIBUTION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const BASE58_ALPHABET =
  '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const TAGGED_ID_BODY_LENGTH = 22
const TAGGED_ID_RE =
  /^(?:claude_proj|chan)_(?:staging_|local_)?01[1-9A-HJ-NP-Za-km-z]{22}$/
const TAGGED_ID_MAX = (1n << 128n) - 1n

/**
 * Official 2.1.328 `uYo` (@292329xxx): normalize an attributionProject value to
 * its tagged id — a UUID is encoded as `claude_proj_01<base58-22>`; an existing
 * `claude_proj[_staging_|_local_]_01…`/`chan_…` tagged id is accepted verbatim
 * when its base58 body decodes within 128 bits. Anything else returns undefined
 * and the caller records the source in `ignored`.
 */
export function normalizeAttributionProjectId(
  value: string,
): string | undefined {
  const trimmed = value.trim()
  if (ATTRIBUTION_UUID_RE.test(trimmed)) {
    let n = BigInt(`0x${trimmed.replaceAll('-', '')}`)
    let body = ''
    while (n > 0n) {
      body = BASE58_ALPHABET[Number(n % 58n)] + body
      n /= 58n
    }
    return `claude_proj_01${body.padStart(
      TAGGED_ID_BODY_LENGTH,
      BASE58_ALPHABET[0],
    )}`
  }
  if (!TAGGED_ID_RE.test(trimmed)) return undefined
  let decoded = 0n
  for (const ch of trimmed.slice(-TAGGED_ID_BODY_LENGTH)) {
    decoded = decoded * 58n + BigInt(BASE58_ALPHABET.indexOf(ch))
  }
  return decoded <= TAGGED_ID_MAX ? trimmed : undefined
}

export type AttributionProjectSource =
  | 'harness'
  | 'user'
  | 'project'
  | 'local'
  | 'flag'
  | 'managed'
  | 'admin_default'

export type AttributionProjectResolution = {
  project?: { taggedId: string; source: AttributionProjectSource }
  written: string | undefined
  ignored: AttributionProjectSource[]
  serverStated?: true
  source?: string
}

/**
 * Official 2.1.328 `vCn` (@292329208): resolve `attributionProject` from a
 * server-stated tagged id, `CLAUDE_CODE_ATTRIBUTION_PROJECT`, the settings
 * cascade in highest-to-lowest precedence
 * (`policySettings > flagSettings > localSettings > projectSettings > userSettings`),
 * or `policySettings.attributionProjectPolicy.default`. A valid value normalizes
 * to a tagged id via `uYo`; an invalid one is ignored and its source recorded.
 */
export function resolveAttributionProject(opts?: {
  env?: NodeJS.ProcessEnv
  serverStatedTaggedId?: string
  getSourceSettings?: (
    source:
      | 'policySettings'
      | 'flagSettings'
      | 'localSettings'
      | 'projectSettings'
      | 'userSettings',
  ) => Record<string, unknown> | null
  normalizeId?: (value: string) => string | undefined
}): AttributionProjectResolution {
  const normalize = opts?.normalizeId ?? normalizeAttributionProjectId
  const ignored: AttributionProjectSource[] = []
  if (opts?.serverStatedTaggedId !== undefined) {
    return {
      project: { taggedId: opts.serverStatedTaggedId, source: 'harness' },
      written: opts.serverStatedTaggedId,
      ignored,
      serverStated: true,
      source: 'harness',
    }
  }
  const env = opts?.env ?? process.env
  const fromEnv = env.CLAUDE_CODE_ATTRIBUTION_PROJECT
  if (fromEnv !== undefined && fromEnv.trim() !== '') {
    const taggedId = normalize(fromEnv)
    if (taggedId !== undefined) {
      return {
        project: { taggedId, source: 'harness' },
        written: fromEnv.trim(),
        ignored,
        source: 'harness',
      }
    }
    ignored.push('harness')
  }
  const readSource =
    opts?.getSourceSettings ??
    (src => getSettingsForSource(src) as Record<string, unknown> | null)
  // Official 2.1.328 `vCn` walks `zo()` (`Gs`) from highest to lowest precedence:
  // policySettings > flagSettings > localSettings > projectSettings > userSettings.
  const cascade = [
    'policySettings',
    'flagSettings',
    'localSettings',
    'projectSettings',
    'userSettings',
  ] as const
  const sourceNames: Record<
    (typeof cascade)[number],
    AttributionProjectSource
  > = {
    userSettings: 'user',
    projectSettings: 'project',
    localSettings: 'local',
    flagSettings: 'flag',
    policySettings: 'managed',
  }
  for (const src of cascade) {
    const val = readSource(src)?.attributionProject
    if (val === undefined) continue
    if (typeof val === 'string' && val.trim() !== '') {
      const taggedId = normalize(val)
      if (taggedId !== undefined) {
        return {
          project: { taggedId, source: sourceNames[src] },
          written: val.trim(),
          ignored,
          source: src,
        }
      }
      ignored.push(sourceNames[src])
      // Official vCn: an invalid value in a source is ignored and the cascade
      // stops — lower-precedence settings files cannot name a project.
      break
    }
    // Official vCn: an explicitly set empty string stops lower-precedence
    // settings files from naming a project while still allowing admin_default.
    break
  }
  const policyDefault = (
    readSource('policySettings')?.attributionProjectPolicy as
      | { default?: unknown }
      | undefined
  )?.default
  if (typeof policyDefault === 'string' && policyDefault.trim() !== '') {
    const taggedId = normalize(policyDefault)
    if (taggedId !== undefined) {
      return {
        project: { taggedId, source: 'admin_default' },
        written: policyDefault.trim(),
        ignored,
        source: 'admin_default',
      }
    }
    ignored.push('admin_default')
  }
  return { project: undefined, written: undefined, ignored }
}

/**
 * Official 2.1.327 `RQ()` (#374): when the active Claude apps gateway JWT
 * carries `billing_group_tag` and `attributionProject` is resolved, return
 * `{ tags: { [billingGroupTag]: attributionProject } }` for Messages requests.
 */
export function getBillingGroupRequestTags(opts?: {
  jwt?: string
  env?: NodeJS.ProcessEnv
  getSourceSettings?: (
    source:
      | 'localSettings'
      | 'projectSettings'
      | 'userSettings'
      | 'flagSettings'
      | 'policySettings',
  ) => Record<string, unknown> | null
}): { tags?: Record<string, string> } {
  const jwt = opts?.jwt ?? getGatewayAuth()?.jwt
  const billingGroupTag = extractBillingGroupTagFromJwt(jwt)
  if (!billingGroupTag) return {}
  try {
    const { written } = resolveAttributionProject({
      env: opts?.env,
      getSourceSettings: opts?.getSourceSettings,
    })
    return written ? { tags: { [billingGroupTag]: written } } : {}
  } catch (err) {
    logForDebugging(
      `Billing group not sent: ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
    return {}
  }
}

function createStderrLogger(): ClientOptions['logger'] {
  return {
    error: (msg, ...args) =>
      console.error('[Anthropic SDK ERROR]', msg, ...args),
    warn: (msg, ...args) => console.error('[Anthropic SDK WARN]', msg, ...args),
    info: (msg, ...args) => console.error('[Anthropic SDK INFO]', msg, ...args),
    debug: (msg, ...args) =>
      console.error('[Anthropic SDK DEBUG]', msg, ...args),
  }
}

export function getClientTargetUrl(
  provider: ReturnType<typeof getAPIProvider>,
  model: string | undefined,
): string | undefined {
  switch (provider) {
    case 'bedrock': {
      let bedrockGatewayIdpUrl: string | undefined
      if (!process.env.ANTHROPIC_BEDROCK_BASE_URL) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { getActiveGatewayIdpSession } =
            require('../oauth/gatewayIdp.js') as typeof import('../oauth/gatewayIdp.js')
          bedrockGatewayIdpUrl =
            getActiveGatewayIdpSession('bedrock')?.connection.url
        } catch (err) {
          logForDebugging(
            `[API:auth] Bedrock gatewayIdp URL lookup failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      return (
        process.env.ANTHROPIC_BEDROCK_BASE_URL ||
        bedrockGatewayIdpUrl ||
        `https://bedrock-runtime.${getAWSRegion()}.amazonaws.com`
      )
    }
    case 'mantle':
      return (
        process.env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL ||
        `https://bedrock-mantle.${getAWSRegion()}.api.aws`
      )
    case 'anthropicAws':
      return (
        process.env.ANTHROPIC_AWS_BASE_URL ||
        `https://aws-external-anthropic.${getAWSRegion()}.api.aws`
      )
    case 'anthropicGoogleCloud':
      return (
        process.env.ANTHROPIC_GOOGLE_CLOUD_BASE_URL ||
        'https://claude.googleapis.com'
      )
    case 'vertex': {
      if (process.env.ANTHROPIC_VERTEX_BASE_URL) {
        return process.env.ANTHROPIC_VERTEX_BASE_URL
      }
      const region = getVertexRegionForModel(model)
      return region === 'global'
        ? 'https://aiplatform.googleapis.com'
        : `https://${region}-aiplatform.googleapis.com`
    }
    case 'foundry':
      return (
        process.env.ANTHROPIC_FOUNDRY_BASE_URL ||
        (process.env.ANTHROPIC_FOUNDRY_RESOURCE
          ? `https://${process.env.ANTHROPIC_FOUNDRY_RESOURCE}.services.ai.azure.com/anthropic`
          : undefined)
      )
    case 'gateway':
      return getGatewayAuth()?.url
    case 'firstParty': {
      let firstPartyGatewayIdpUrl: string | undefined
      if (!getGatewayAuth()) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { getActiveGatewayIdpBearerToken, getActiveGatewayIdpSession } =
            require('../oauth/gatewayIdp.js') as typeof import('../oauth/gatewayIdp.js')
          if (getActiveGatewayIdpBearerToken('firstParty')) {
            firstPartyGatewayIdpUrl =
              getActiveGatewayIdpSession('firstParty')?.connection.url
          }
        } catch (err) {
          logForDebugging(
            `[API:auth] First-party gatewayIdp URL lookup failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
      return (
        firstPartyGatewayIdpUrl ||
        process.env.ANTHROPIC_BASE_URL ||
        getOauthConfig().BASE_API_URL
      )
    }
    default:
      return undefined
  }
}

/**
 * Official 2.1.347 / 2.1.354 (#61/#62): Default first-response wait on custom
 * base URLs, gateways, Bedrock, Vertex, and Foundry is 5 minutes (300_000ms),
 * overridden by `CLAUDE_STREAM_IDLE_TIMEOUT_MS` or `API_TIMEOUT_MS`. Direct
 * first-party Anthropic keeps the 10-minute default (600_000ms).
 */
export function resolveFirstResponseTimeoutMs(opts: {
  provider: string
  env?: NodeJS.ProcessEnv
}): number {
  const env = opts.env ?? process.env
  const apiTimeoutOverride = parsePositiveEnvInt(env.API_TIMEOUT_MS)
  if (apiTimeoutOverride !== undefined) {
    return apiTimeoutOverride
  }
  const streamIdleOverride = parsePositiveEnvInt(
    env.CLAUDE_STREAM_IDLE_TIMEOUT_MS,
  )
  if (streamIdleOverride !== undefined) {
    return Math.min(streamIdleOverride, 1_800_000)
  }
  const isCustomOr3P =
    opts.provider === 'gateway' ||
    opts.provider === 'bedrock' ||
    opts.provider === 'vertex' ||
    opts.provider === 'foundry' ||
    !isFirstPartyAnthropicBaseUrl(env)
  return isCustomOr3P ? 300_000 : 600_000
}

export function resolveFirstPartyClientApiKey(opts?: {
  explicitApiKey?: string
  env?: NodeJS.ProcessEnv
  getApiKeyWithSource?: typeof getAnthropicApiKeyWithSource
}): string | null {
  if (opts?.explicitApiKey) {
    return opts.explicitApiKey
  }
  const env = opts?.env ?? process.env
  const getWithSource =
    opts?.getApiKeyWithSource ?? getAnthropicApiKeyWithSource
  const { key, source } = getWithSource()
  // Official 2.1.353 (#242): when ANTHROPIC_AUTH_TOKEN and a custom
  // ANTHROPIC_BASE_URL are set, only ANTHROPIC_API_KEY, apiKeyHelper, or a
  // custom header may set x-api-key — never send a saved /login managed key.
  if (
    env.ANTHROPIC_AUTH_TOKEN &&
    Boolean(env.ANTHROPIC_BASE_URL) &&
    !isFirstPartyAnthropicBaseUrl(env)
  ) {
    return source === 'ANTHROPIC_API_KEY' || source === 'apiKeyHelper'
      ? key
      : null
  }
  return key
}

export async function getAnthropicClient({
  apiKey,
  maxRetries,
  model,
  fetchOverride,
  source,
  agentContext,
  credentials,
  storageV5,
}: {
  apiKey?: string
  maxRetries: number
  model?: string
  fetchOverride?: ClientOptions['fetch']
  source?: string
  /** densable fk `s` — omit headers when kf(s) (main / no ALS). */
  agentContext?: AgentContext
  /** densable fk `i` — host credentials handle (official Ce). */
  credentials?: unknown
  /** densable fk `a` — persist handle for Op + YOo. */
  storageV5?: unknown
}): Promise<Anthropic> {
  const containerId = process.env.CLAUDE_CODE_CONTAINER_ID
  const remoteSessionId = process.env.CLAUDE_CODE_REMOTE_SESSION_ID
  const clientApp = process.env.CLAUDE_AGENT_SDK_CLIENT_APP
  const customHeaders = getCustomHeaders()
  // Official 2.1.341 (#199): Merge headers from `customHeadersHelper` (cached
  // by CLAUDE_CODE_CUSTOM_HEADERS_HELPER_TTL_MS) and disable redirects when set.
  const {
    createNoRedirectFetchForCustomHeadersHelper,
    resolveCustomHeadersFromHelper,
  } = await import('../../utils/auth/customHeadersHelper.js')
  const helperCustomHeaders = resolveCustomHeadersFromHelper()
  const mergedCustomHeaders: Record<string, string> = {
    ...customHeaders,
    ...(helperCustomHeaders ?? {}),
  }
  // densable kf(s)?void 0:s — no store / agentType==="main" ⇒ drop agent headers
  const headerAgent =
    agentContext && (agentContext.agentType as string) !== 'main'
      ? agentContext
      : undefined
  const parentAgentId =
    headerAgent &&
    'parentAgentId' in headerAgent &&
    typeof (headerAgent as { parentAgentId?: unknown }).parentAgentId ===
      'string'
      ? (headerAgent as { parentAgentId: string }).parentAgentId
      : undefined
  const defaultHeaders: { [key: string]: string } = {
    'x-app': 'cli',
    'User-Agent': getUserAgent(),
    'X-Claude-Code-Session-Id': getSessionId(),
    ...mergedCustomHeaders,
    ...(containerId ? { 'x-claude-remote-container-id': containerId } : {}),
    ...(remoteSessionId
      ? { 'x-claude-remote-session-id': remoteSessionId }
      : {}),
    // SDK consumers can identify their app/library for backend analytics
    ...(clientApp ? { 'x-client-app': clientApp } : {}),
    ...(headerAgent?.agentId
      ? { 'x-claude-code-agent-id': headerAgent.agentId }
      : {}),
    ...(parentAgentId
      ? { 'x-claude-code-parent-agent-id': parentAgentId }
      : {}),
    // SSH auth proxy nonce — tunneled API requests must carry this header
    ...(process.env.ANTHROPIC_AUTH_NONCE
      ? { 'x-auth-nonce': process.env.ANTHROPIC_AUTH_NONCE }
      : {}),
  }

  // Log API client configuration for HFI debugging
  logForDebugging(
    `[API:request] Creating client, ANTHROPIC_CUSTOM_HEADERS present: ${!!process.env.ANTHROPIC_CUSTOM_HEADERS}, has Authorization header: ${!!customHeaders['Authorization']}`,
  )

  // Official ADDITIONAL_PROTECTION densable — x-anthropic-additional-protection.
  let additionalProtectionEnabled = isAdditionalProtectionEnabled()
  if (additionalProtectionEnabled) {
    defaultHeaders['x-anthropic-additional-protection'] = 'true'
  }

  // Official CLAUDE_CODE_PROPAGATE_TRACEPARENT — forward W3C trace context.
  if (shouldPropagateTraceparent() && process.env.TRACEPARENT) {
    defaultHeaders['traceparent'] = process.env.TRACEPARENT
  }
  if (shouldPropagateTraceparent() && process.env.TRACESTATE) {
    defaultHeaders['tracestate'] = process.env.TRACESTATE
  }

  logForDebugging('[API:auth] OAuth token check starting')
  // densable 2.1.248 fk `Q` — leftover boolean refresh throws Zye on lock
  // exhaustion; remember it and throw at the official site after hold.
  let oauthRefreshLockTimeout = false
  try {
    await checkAndRefreshOAuthTokenIfNeeded(0, false, credentials, storageV5)
  } catch (error) {
    if (!(error instanceof OAuthRefreshLockTimeoutError)) {
      throw error
    }
    oauthRefreshLockTimeout = true
  }
  logForDebugging('[API:auth] OAuth token check complete')

  // Official uRi first branch: resolve + apply gateway BEFORE getAPIProvider()
  // and before cloud client branches. Env/secure-storage session must be
  // visible to getAPIProvider() (gateway ranks above BEDROCK/VERTEX/etc.).
  // Env pin / secure-storage restore must share ensureGatewayAuthApplied
  // priority: explicit USE_GATEWAY env (even expired JWT) must NEVER be
  // overwritten by secure-storage — that silently swaps ANTHROPIC_BASE_URL /
  // ANTHROPIC_AUTH_TOKEN for enterprise credentials.
  const gatewayFromEnvEarly = resolveGatewayFromEnv()
  // Missing-token warn is densable vl(), inside resolveGatewayFromEnv.
  if (gatewayFromEnvEarly.status === 'invalid_url') {
    throw new Error(gatewayFromEnvEarly.message)
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ensureGatewayAuthApplied, maybeRefreshGatewayIdp } =
      require('../../utils/gatewayEnv.js') as typeof import('../../utils/gatewayEnv.js')
    // Pins env when present (including expired unpinned JWT); only falls
    // through to secure-storage when USE_GATEWAY env session is absent.
    ensureGatewayAuthApplied()
    // Official lXe: await IdP refresh BEFORE provider/expired checks so a
    // cold-restored expired JWT + idpRefreshToken can renew before Wzo throw.
    // In-flight coalesced inside maybeRefreshGatewayIdp (store path).
    // Skipped for env-unpinned sessions without idpRefreshToken.
    await maybeRefreshGatewayIdp()
  } catch (err) {
    // densable optional — invalid_url already thrown above the try.
    // Transient ensure/refresh failures must not block client build;
    // isGatewayAuthExpired check below still surfaces permanent failure.
    logForDebugging(
      `[API:auth] Gateway auth apply/IdP refresh failed (continuing): ${err instanceof Error ? err.message : String(err)}`,
      { level: 'warn' },
    )
  }

  // densable NMh → J_({ forAnthropicAPI: true, hasBodyIdleWatchdog: NMh(provider) })
  // Provider for this client request matches current session provider (getAPIProvider).
  // Must run AFTER env/secure-storage gateway apply so first cold start with
  // CLAUDE_CODE_USE_GATEWAY does not mis-route to BedrockClient.
  const requestProvider = getAPIProvider()

  // Official 2.1.337 (#5/#331 `CZl`): proactively refresh an expiring
  // organization gateway / Bedrock proxy OIDC IdP bearer BEFORE proxy URL
  // lookup and client auth header assembly.
  if (requestProvider === 'firstParty' || requestProvider === 'bedrock') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { maybeRefreshGatewayIdpSession } =
        require('../oauth/gatewayIdp.js') as typeof import('../oauth/gatewayIdp.js')
      await maybeRefreshGatewayIdpSession(requestProvider)
    } catch (err) {
      // Transient IdP refresh failure must not block client construction
      logForDebugging(
        `[API:auth] Gateway IdP session refresh failed for ${requestProvider} (continuing): ${err instanceof Error ? err.message : String(err)}`,
        { level: 'warn' },
      )
    }
  }

  // Official 2.1.327 (#373): send x-claude-code-managed-settings-checksum
  // gateway hint header when managed settings set CLAUDE_CODE_GATEWAY_HINT_HEADERS=1.
  Object.assign(
    defaultHeaders,
    getManagedSettingsChecksumHeader({ provider: requestProvider }),
  )
  // Official 2.1.347 (#591): send x-claude-code-request-class gateway hint
  // header ('subagent' for subagents and tmux/iTerm2 teammates, else 'main').
  Object.assign(
    defaultHeaders,
    getGatewayRequestClassHeader({
      provider: requestProvider,
      agentId: headerAgent?.agentId,
      agentType: headerAgent?.agentType,
    }),
  )

  // Skip apiKeyHelper headers when a gateway JWT session is active.
  // densable `g` — GMo return value, used by FTn as authorizationSource.
  let authorizationSource: string | null = null
  if (!isClaudeAISubscriber() && requestProvider !== 'gateway') {
    authorizationSource = await configureApiKeyHeaders(
      defaultHeaders,
      getIsNonInteractiveSession(),
    )
  }
  const hasBodyIdleWatchdog = shouldEnableBodyIdleWatchdog({
    requestProvider,
    currentProvider: requestProvider,
  })
  // densable zPi/HAi — only resolve when NMh is on; consumer wraps response body.
  const bodyIdleTimeoutMs = hasBodyIdleWatchdog
    ? resolveByteStreamIdleTimeoutMs({ provider: requestProvider })
    : 0

  // Base fetch (gzip / client-request-id / redirect refusal / response
  // compression policy), then byte-body idle watchdog when NMh is on so
  // J_ timeout:false is not a hang hole.
  let resolvedFetch = buildFetch(
    fetchOverride,
    source,
    storageV5,
    requestProvider,
  )
  // densable 2.1.239: default missing Bedrock eventstream Content-Type,
  // then throw (no retry) when a proxy transformed it.
  resolvedFetch = wrapFetchWithBedrockContentTypeGuard(
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    (resolvedFetch ?? globalThis.fetch) as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>,
    () => requestProvider,
  ) as ClientOptions['fetch']
  if (hasBodyIdleWatchdog && bodyIdleTimeoutMs > 0) {
    resolvedFetch = wrapFetchWithBodyIdleWatchdog(
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      (resolvedFetch ?? globalThis.fetch) as (
        input: RequestInfo | URL,
        init?: RequestInit,
      ) => Promise<Response>,
      () => ({
        enabled: true,
        idleTimeoutMs: bodyIdleTimeoutMs,
        // densable FMh: only re-wrap SSE / bedrock eventstream bodies
        provider: requestProvider,
      }),
    ) as ClientOptions['fetch']
  }
  // densable 2.1.243 #22 nOo — first-byte / StreamNoResponse (3 min + one retry).
  resolvedFetch = wrapFetchWithFirstByteWatchdog(
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    (resolvedFetch ?? globalThis.fetch) as (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => Promise<Response>,
    () => ({
      provider: requestProvider,
      routedProvider: requestProvider,
    }),
  ) as ClientOptions['fetch']

  // Official 2.1.341 (#199): Disable HTTP redirects when customHeadersHelper is set.
  if (helperCustomHeaders !== null) {
    resolvedFetch = createNoRedirectFetchForCustomHeadersHelper(
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      (resolvedFetch ?? globalThis.fetch) as typeof fetch,
    ) as ClientOptions['fetch']
  }

  // Official 2.1.340 (#168): When a Team/Enterprise hybrid organization lock is
  // active and claude.ai OAuth expired, stop instead of silently continuing on
  // saved Console API-key or Console profile credentials.
  if (requestProvider === 'firstParty') {
    const [
      { isAnthropicCredentialSetAsideForHybrid },
      { isProfileAuthActive },
    ] = await Promise.all([
      import('../../utils/auth/hybridOrgLock.js'),
      import('../../utils/anthropicProfile.js'),
    ])
    const oauthTokens = getClaudeAIOAuthTokens()
    const oauthValid =
      Boolean(oauthTokens?.accessToken) &&
      !(
        typeof oauthTokens?.expiresAt === 'number' &&
        oauthTokens.expiresAt <= Date.now()
      )
    const hasConsoleFallback =
      Boolean(detectActiveConsoleFallbackCredential()) ||
      Boolean(
        getAnthropicApiKeyWithSource({
          skipRetrievingKeyFromApiKeyHelper: true,
        }).key,
      ) ||
      isProfileAuthActive({ storedClaudeAiLogin: oauthValid })
    const hybridCheck = isAnthropicCredentialSetAsideForHybrid({
      oauthValid,
      hasConsoleFallbackCredential: hasConsoleFallback,
    })
    if (hybridCheck.setAside && hybridCheck.message) {
      throw new Error(hybridCheck.message)
    }
  }

  // densable J_: proxy / unix / mTLS fetchOptions only.
  // Enterprise TLS pin (densable uIc / B_c) is NOT on the Anthropic SDK path —
  // densable applies pin only to managed-settings axios (Cad + httpsAgent).
  // Official 2.1.328 (#566): pass raisedBodyIdleTimeoutMs when
  // CLAUDE_STREAM_IDLE_TIMEOUT_MS > 300s so gateways, custom base URLs, and
  // cloud providers lengthen their connection idle timeout up to 30 min.
  const baseFetchOptions = getProxyFetchOptions({
    forAnthropicAPI: true,
    hasBodyIdleWatchdog,
    raisedBodyIdleTimeoutMs: resolveRaisedConnectionIdleTimeoutMs(),
    url: getClientTargetUrl(requestProvider, model),
  }) as ClientOptions['fetchOptions'] & {
    dispatcher?: unknown
  }

  const ARGS: {
    defaultHeaders: typeof defaultHeaders
    maxRetries: number
    timeout: number
    dangerouslyAllowBrowser: boolean
    fetchOptions: ClientOptions['fetchOptions']
    fetch?: ClientOptions['fetch']
  } = {
    defaultHeaders,
    maxRetries,
    timeout: resolveFirstResponseTimeoutMs({ provider: requestProvider }),
    dangerouslyAllowBrowser: true,
    fetchOptions: baseFetchOptions,
    ...(resolvedFetch && {
      fetch: resolvedFetch,
    }),
  }
  // Official USE_*/SKIP_* densables for cloud provider client selection.
  // IMPORTANT: Client construction must follow getAPIProvider() (requestProvider),
  // not raw env alone. Gateway session ranks above BEDROCK/VERTEX/etc. in
  // getAPIProvider(); building BedrockClient while provider==="gateway" sends
  // gateway-mapped models to the wrong endpoint with wrong auth.
  let useBedrock = isEnvTruthy(process.env.CLAUDE_CODE_USE_BEDROCK)
  let useFoundry = isEnvTruthy(process.env.CLAUDE_CODE_USE_FOUNDRY)
  let useVertex = isEnvTruthy(process.env.CLAUDE_CODE_USE_VERTEX)
  let skipBedrockAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_BEDROCK_AUTH)
  let skipFoundryAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_FOUNDRY_AUTH)
  let skipVertexAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_VERTEX_AUTH)
  let skipAwsCredCache = isEnvTruthy(
    process.env.CLAUDE_CODE_SKIP_AWS_CRED_CACHE,
  )
  useBedrock = isUseBedrockEnvEnabled()
  useFoundry = isUseFoundryEnvEnabled()
  useVertex = isUseVertexEnvEnabled()
  skipBedrockAuth = isSkipBedrockAuthEnvEnabled()
  skipFoundryAuth = isSkipFoundryAuthEnvEnabled()
  skipVertexAuth = isSkipVertexAuthEnvEnabled()
  skipAwsCredCache = isSkipAwsCredCacheEnvEnabled()
  // Only construct cloud clients when getAPIProvider selected that provider.
  // Gateway / firstParty fall through past these branches.
  if (requestProvider === 'bedrock' && useBedrock) {
    const { BedrockClient } = await import('./bedrockClient.js')
    // Official 2.1.335 (#88 `na`): use small-fast region override ONLY when
    // model matches small-fast under canonical identity AND differs from main model.
    const awsRegion = resolveAwsRegionForModel({
      model,
      smallFastModel: getSmallFastModel(),
      mainLoopModel: getMainLoopModel(),
      defaultRegion: getAWSRegion(),
      smallFastRegion: process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION,
      isBedrockOrMantle: true,
      canonicalize: firstPartyNameToCanonical,
    })

    // Official 2.1.336 (#213): AWS GovCloud (`us-gov-*`) Bedrock defaults to
    // FIPS runtime endpoint when no custom ANTHROPIC_BEDROCK_BASE_URL is set.
    const govCloudFipsBaseUrl = resolveOrganizationBedrockFipsUrl(
      awsRegion,
      process.env.ANTHROPIC_BEDROCK_BASE_URL,
    )

    // Official 2.1.337 (#5/#331): Enterprise Admin Console Bedrock proxy IdP
    // session supplies both bearer token and proxy baseURL unless
    // ANTHROPIC_BEDROCK_BASE_URL is explicitly overridden.
    let bedrockGatewayIdpUrl: string | undefined
    let bedrockBearerToken = process.env.AWS_BEARER_TOKEN_BEDROCK?.trim()
    try {
      const { getActiveGatewayIdpBearerToken, getActiveGatewayIdpSession } =
        await import('../oauth/gatewayIdp.js')
      if (!bedrockBearerToken) {
        bedrockBearerToken = getActiveGatewayIdpBearerToken('bedrock')
      }
      if (!process.env.ANTHROPIC_BEDROCK_BASE_URL) {
        bedrockGatewayIdpUrl =
          getActiveGatewayIdpSession('bedrock')?.connection.url
      }
    } catch (err) {
      logForDebugging(
        `[API:auth] Optional bedrock gatewayIdp lookup failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    const effectiveBedrockBaseUrl = bedrockGatewayIdpUrl ?? govCloudFipsBaseUrl
    const bedrockArgs: Record<string, unknown> = {
      ...ARGS,
      awsRegion,
      ...(effectiveBedrockBaseUrl &&
        !(ARGS as { baseURL?: string }).baseURL && {
          baseURL: effectiveBedrockBaseUrl,
        }),
      ...(skipBedrockAuth && {
        skipAuth: true,
      }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    if (bedrockBearerToken) {
      bedrockArgs.skipAuth = true
      // Add the Bearer token for Bedrock API key or proxy IdP authentication
      bedrockArgs.defaultHeaders = {
        ...(bedrockArgs.defaultHeaders as Record<string, string> | undefined),
        Authorization: `Bearer ${bedrockBearerToken}`,
      }
    } else if (!skipBedrockAuth) {
      // Official 2.1.207: host-managed desktop credentials (Qv/vpe) skip
      // settings awsAuthRefresh/export and use env keys or fromIni only.
      if (isHostManagedProviderAuth()) {
        bedrockArgs.providerChainResolver =
          hostManagedAwsSdkCredentials('Bedrock').providerChainResolver
      } else {
        // Export path when configured; else stall-guarded default chain via
        // providerChainResolver (avoids re-resolving SSO / Windows Cred
        // Manager on every request without a 60s hang).
        const cachedCredentials = await refreshAndGetAwsCredentials()
        if (cachedCredentials) {
          bedrockArgs.awsAccessKey = cachedCredentials.accessKeyId
          bedrockArgs.awsSecretKey = cachedCredentials.secretAccessKey
          bedrockArgs.awsSessionToken = cachedCredentials.sessionToken
        } else if (!skipAwsCredCache) {
          const resolveChain = await getDefaultAwsProviderChain(awsRegion)
          bedrockArgs.providerChainResolver = async () => {
            return async () => {
              const creds = await resolveChain()
              return {
                accessKeyId: creds.accessKeyId,
                secretAccessKey: creds.secretAccessKey,
                sessionToken: creds.sessionToken || undefined,
              }
            }
          }
        }
      }
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return new BedrockClient(bedrockArgs) as unknown as Anthropic
  }
  if (requestProvider === 'foundry' && useFoundry) {
    const { AnthropicFoundry } = await import('@anthropic-ai/foundry-sdk')
    // Official 2.1.340 (#125, #153, #293): Wire Enterprise Admin Console
    // Microsoft Entra / Foundry IdP session token and baseURL before falling
    // back to DefaultAzureCredential / az CLI.
    let foundryIdpToken: string | undefined
    let foundryIdpBaseUrl: string | undefined
    let foundryHasIdpSession = false
    let getFoundryIdpBearer: (() => string | undefined) | undefined
    let refreshFoundryIdp: (() => Promise<string | undefined>) | undefined
    try {
      const {
        getActiveGatewayIdpBearerToken,
        getActiveGatewayIdpSession,
        maybeRefreshGatewayIdpSession,
      } = await import('../oauth/gatewayIdp.js')
      const session = getActiveGatewayIdpSession('foundry')
      foundryIdpToken = getActiveGatewayIdpBearerToken('foundry')
      foundryHasIdpSession = Boolean(session || foundryIdpToken)
      if (
        !process.env.ANTHROPIC_FOUNDRY_BASE_URL &&
        !process.env.ANTHROPIC_FOUNDRY_RESOURCE &&
        session
      ) {
        foundryIdpBaseUrl =
          session.connection.entra?.foundryBaseUrl || session.connection.url
      }
      getFoundryIdpBearer = () => getActiveGatewayIdpBearerToken('foundry')
      refreshFoundryIdp = () => maybeRefreshGatewayIdpSession('foundry')
    } catch (err) {
      logForDebugging(
        `[API:auth] Optional foundry gatewayIdp lookup failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    // Official 2.1.337 (`chunk-r9zbbyn5.js@287970`): Determine Azure AD token
    // provider based on configuration. Support `ANTHROPIC_FOUNDRY_AUTH_TOKEN`
    // when `ANTHROPIC_FOUNDRY_API_KEY` is unset before falling back to
    // skipFoundryAuth / IdP / DefaultAzureCredential.
    // SDK reads ANTHROPIC_FOUNDRY_API_KEY by default.
    let azureADTokenProvider: (() => Promise<string>) | undefined
    if (!process.env.ANTHROPIC_FOUNDRY_API_KEY) {
      if (process.env.ANTHROPIC_FOUNDRY_AUTH_TOKEN) {
        azureADTokenProvider = async () =>
          process.env.ANTHROPIC_FOUNDRY_AUTH_TOKEN ?? ''
      } else if (skipFoundryAuth) {
        // Mock token provider for testing/proxy scenarios (similar to Vertex mock GoogleAuth)
        azureADTokenProvider = () => Promise.resolve('')
      } else if (foundryHasIdpSession) {
        azureADTokenProvider = async () => {
          const live = getFoundryIdpBearer?.()
          if (live) return live
          const refreshed = await refreshFoundryIdp?.()
          if (refreshed) return refreshed
          return foundryIdpToken ?? ''
        }
      } else {
        // Use real Azure AD authentication with DefaultAzureCredential
        const {
          DefaultAzureCredential: AzureCredential,
          getBearerTokenProvider,
        } = await import('@azure/identity')
        azureADTokenProvider = getBearerTokenProvider(
          new AzureCredential(),
          'https://cognitiveservices.azure.com/.default',
        )
      }
    }

    // Official 2.1.337 (`chunk-rxvreb7g.js@2304,4915` `refusePinnedFoundryKeyOffItsResource`):
    // Prevent a machine-local managed Foundry key or auth token from being sent
    // to an arbitrary user/project/admin-console Foundry resource or base URL
    // when org pinning (`forceLoginOrgUUID` / `allowedAdminConsoleOrgUUIDs`) or
    // an admin-console Foundry resource is enforced.
    const foundryResource = process.env.ANTHROPIC_FOUNDRY_RESOURCE
    const effectiveFoundryBaseUrl =
      process.env.ANTHROPIC_FOUNDRY_BASE_URL ||
      (ARGS as { baseURL?: string }).baseURL ||
      foundryIdpBaseUrl
    const pinnedFoundryOpts = {
      baseUrl: effectiveFoundryBaseUrl,
      hasAdminConsoleFoundryResource: Boolean(foundryIdpBaseUrl),
    }
    refusePinnedFoundryKeyOffItsResource(foundryResource, pinnedFoundryOpts)
    if (azureADTokenProvider !== undefined) {
      const baseTokenProvider = azureADTokenProvider
      azureADTokenProvider = async () => {
        refusePinnedFoundryKeyOffItsResource(foundryResource, pinnedFoundryOpts)
        return baseTokenProvider()
      }
    }

    const foundryArgs: ConstructorParameters<typeof AnthropicFoundry>[0] = {
      ...ARGS,
      ...(foundryResource !== undefined && { resource: foundryResource }),
      ...(foundryIdpBaseUrl &&
        !(ARGS as { baseURL?: string }).baseURL &&
        !process.env.ANTHROPIC_FOUNDRY_RESOURCE && {
          baseURL: foundryIdpBaseUrl,
        }),
      ...(azureADTokenProvider && { azureADTokenProvider }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return new AnthropicFoundry(foundryArgs) as unknown as Anthropic
  }
  if (requestProvider === 'vertex' && useVertex) {
    // Official 2.1.325 #2294: fall back to os.homedir() when HOME is unset so
    // Google Cloud ADC (~/.config/gcloud/application_default_credentials.json) works.
    ensureHomeEnvForCloudCredentials()

    // Official 2.1.340 (#125, #153, #293): Wire Enterprise Admin Console
    // Vertex Workforce Identity IdP bearer/STS token before falling back to
    // gcloud ADC.
    let vertexIdpToken: string | undefined
    let vertexIdpSession:
      | Awaited<
          ReturnType<
            typeof import('../oauth/gatewayIdp.js')['getActiveGatewayIdpSession']
          >
        >
      | undefined
    let vertexIdpModule: typeof import('../oauth/gatewayIdp.js') | undefined
    try {
      vertexIdpModule = await import('../oauth/gatewayIdp.js')
      vertexIdpSession = vertexIdpModule.getActiveGatewayIdpSession('vertex')
      vertexIdpToken = vertexIdpModule.getActiveGatewayIdpBearerToken('vertex')
    } catch (err) {
      logForDebugging(
        `[API:auth] Optional vertex gatewayIdp lookup failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    const useVertexIdpAuth = Boolean(vertexIdpToken || vertexIdpSession)

    // Refresh GCP credentials if gcpAuthRefresh is configured and credentials are expired
    // This is similar to how we handle AWS credential refresh for Bedrock
    if (!skipVertexAuth && !useVertexIdpAuth) {
      await refreshGcpCredentialsIfNeeded()
    }

    const [{ AnthropicVertex }, { buildVertexGoogleAuth }] = await Promise.all([
      import('@anthropic-ai/vertex-sdk'),
      import('../../utils/auth/cloudCredentials.js'),
    ])
    // Check project environment variables in same order as google-auth-library
    // See: https://github.com/googleapis/google-auth-library-nodejs/blob/main/src/auth/googleauth.ts
    const hasProjectEnvVar =
      process.env['GCLOUD_PROJECT'] ||
      process.env['GOOGLE_CLOUD_PROJECT'] ||
      process.env['gcloud_project'] ||
      process.env['google_cloud_project']

    // Check for credential file paths (service account or ADC)
    const hasKeyFile =
      process.env['GOOGLE_APPLICATION_CREDENTIALS'] ||
      process.env['google_application_credentials']

    let cachedVertexSts: {
      token: string
      expiresAtMs: number
      subject: string
    } | null = null

    const resolvedVertexIdpProjectId =
      hasProjectEnvVar ||
      process.env.ANTHROPIC_VERTEX_PROJECT_ID ||
      vertexIdpSession?.connection.wif?.projectNumber

    const googleAuth = skipVertexAuth
      ? ({
          // Mock GoogleAuth for testing/proxy scenarios
          getClient: () => ({
            getRequestHeaders: () => ({}),
          }),
        } as unknown as GoogleAuth)
      : useVertexIdpAuth
        ? ({
            getClient: async () => ({
              projectId: resolvedVertexIdpProjectId,
              getRequestHeaders: async () => {
                let bearer =
                  vertexIdpModule?.getActiveGatewayIdpBearerToken('vertex')
                if (!bearer && vertexIdpModule) {
                  const refreshed =
                    await vertexIdpModule.maybeRefreshGatewayIdpSession(
                      'vertex',
                    )
                  if (refreshed) {
                    bearer = refreshed
                  }
                }
                bearer = bearer ?? vertexIdpToken
                const liveSession =
                  vertexIdpModule?.getActiveGatewayIdpSession('vertex') ??
                  vertexIdpSession
                if (
                  bearer &&
                  vertexIdpModule &&
                  liveSession?.connection.wif &&
                  liveSession.connection.oidc.bearerTokenType === 'id_token'
                ) {
                  if (
                    cachedVertexSts &&
                    cachedVertexSts.subject === bearer &&
                    cachedVertexSts.expiresAtMs - Date.now() > 60_000
                  ) {
                    bearer = cachedVertexSts.token
                  } else {
                    const sts =
                      await vertexIdpModule.exchangeWorkforceIdentityStsToken({
                        subjectToken: bearer,
                        wif: liveSession.connection.wif,
                      })
                    cachedVertexSts = {
                      token: sts.accessToken,
                      expiresAtMs: Date.now() + sts.expiresInSec * 1000,
                      subject: bearer,
                    }
                    bearer = sts.accessToken
                  }
                }
                return bearer ? { Authorization: `Bearer ${bearer}` } : {}
              },
            }),
          } as unknown as GoogleAuth)
        : await buildVertexGoogleAuth({
            ...(hasProjectEnvVar || hasKeyFile
              ? {}
              : {
                  projectId: process.env.ANTHROPIC_VERTEX_PROJECT_ID,
                }),
          })

    const vertexArgs: ConstructorParameters<typeof AnthropicVertex>[0] = {
      ...ARGS,
      region: getVertexRegionForModel(model),
      ...(useVertexIdpAuth &&
        resolvedVertexIdpProjectId && {
          projectId: resolvedVertexIdpProjectId,
        }),
      // Boundary cast required: @anthropic-ai/vertex-sdk declares GoogleAuth<JSONClient>
      // from its bundled google-auth-library types (distinct `#private` brand) whereas
      // root installs google-auth-library v10 (GoogleAuth<AuthClient>).
      googleAuth: googleAuth as unknown as NonNullable<
        ConstructorParameters<typeof AnthropicVertex>[0]
      >['googleAuth'],
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    // we have always been lying about the return type - this doesn't support batching or models
    return new AnthropicVertex(vertexArgs) as unknown as Anthropic
  }

  // Official anthropicAws / mantle client densables (after bedrock/foundry/vertex).
  let useAnthropicAws = isEnvTruthy(process.env.CLAUDE_CODE_USE_ANTHROPIC_AWS)
  let useMantle = isEnvTruthy(process.env.CLAUDE_CODE_USE_MANTLE)
  let skipAnthropicAwsAuth = isEnvTruthy(
    process.env.CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH,
  )
  let skipMantleAuth = isEnvTruthy(process.env.CLAUDE_CODE_SKIP_MANTLE_AUTH)
  type PeelAuth = (headers: Record<string, string>) => {
    value: string | undefined
    rest: Record<string, string>
  }
  let peelAuth: PeelAuth = headers => ({
    value: headers.Authorization ?? headers.authorization,
    rest: Object.fromEntries(
      Object.entries(headers).filter(
        ([k]) => k.toLowerCase() !== 'authorization',
      ),
    ),
  })
  let apiKeyFromAuthorizationHeader = (
    authorization: string | undefined,
  ): string | undefined => {
    if (!authorization) return undefined
    const m = authorization.match(/^Bearer (.+)$/i)
    return m?.[1] ?? authorization
  }
  useAnthropicAws = isAnthropicAwsProviderEnabled()
  useMantle = isMantleProviderEnabled()
  skipAnthropicAwsAuth = shouldSkipAnthropicAwsAuth()
  skipMantleAuth = shouldSkipMantleAuth()
  peelAuth = extractAuthorizationHeader
  apiKeyFromAuthorizationHeader = apiKeyFromAuthorizationHeaderGate

  if (requestProvider === 'anthropicAws' && useAnthropicAws) {
    const { AnthropicAwsClient } = await import('./anthropicAwsClient.js')
    const peeled = peelAuth(
      (ARGS.defaultHeaders ?? {}) as Record<string, string>,
    )
    const skipAuthBearer = skipAnthropicAwsAuth ? peeled.value : undefined
    const awsArgs: ConstructorParameters<typeof AnthropicAwsClient>[0] = {
      ...ARGS,
      defaultHeaders: {
        ...peeled.rest,
        Authorization: null as unknown as string,
      },
      ...(skipAnthropicAwsAuth &&
        !skipAuthBearer && {
          skipAuth: true,
        }),
      ...(skipAuthBearer && {
        apiKey: apiKeyFromAuthorizationHeader(skipAuthBearer) ?? skipAuthBearer,
        defaultHeaders: {
          ...peeled.rest,
          Authorization: skipAuthBearer,
        },
      }),
      ...(isDebugToStdErr() && { logger: createStderrLogger() }),
    }
    // Official: when no ANTHROPIC_AWS_API_KEY and not skipAuth, inject AWS creds.
    if (!process.env.ANTHROPIC_AWS_API_KEY && !skipAnthropicAwsAuth) {
      if (isHostManagedProviderAuth()) {
        awsArgs.providerChainResolver =
          hostManagedAwsSdkCredentials('AnthropicAws').providerChainResolver
      } else {
        const cachedCredentials = await refreshAndGetAwsCredentials()
        if (cachedCredentials) {
          awsArgs.awsAccessKey = cachedCredentials.accessKeyId
          awsArgs.awsSecretAccessKey = cachedCredentials.secretAccessKey
          awsArgs.awsSessionToken = cachedCredentials.sessionToken
        } else if (!skipAwsCredCache) {
          const resolveChain = await getDefaultAwsProviderChain(getAWSRegion())
          awsArgs.providerChainResolver = async () => {
            return async () => {
              const creds = await resolveChain()
              return {
                accessKeyId: creds.accessKeyId,
                secretAccessKey: creds.secretAccessKey,
                sessionToken: creds.sessionToken || undefined,
              }
            }
          }
        }
      }
    }
    return new AnthropicAwsClient(awsArgs) as unknown as Anthropic
  }

  let useAnthropicGoogleCloud = isEnvTruthy(
    process.env.CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD,
  )
  let skipAnthropicGoogleCloudAuth = isEnvTruthy(
    process.env.CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH,
  )
  useAnthropicGoogleCloud = isAnthropicGoogleCloudProviderEnabled()
  skipAnthropicGoogleCloudAuth = shouldSkipAnthropicGoogleCloudAuth()

  if (requestProvider === 'anthropicGoogleCloud' && useAnthropicGoogleCloud) {
    ensureHomeEnvForCloudCredentials()
    if (!skipAnthropicGoogleCloudAuth && !isHostManagedProviderAuth()) {
      await refreshGcpCredentialsIfNeeded()
    }
    const [{ AnthropicGoogleCloudClient }, { buildVertexGoogleAuth }] =
      await Promise.all([
        import('./anthropicGoogleCloudClient.js'),
        import('../../utils/auth/cloudCredentials.js'),
      ])
    const peeled = peelAuth(
      (ARGS.defaultHeaders ?? {}) as Record<string, string>,
    )
    const skipAuthBearer = skipAnthropicGoogleCloudAuth
      ? peeled.value
      : undefined
    const agcGoogleAuth =
      skipAnthropicGoogleCloudAuth || skipAuthBearer
        ? undefined
        : await buildVertexGoogleAuth({
            projectId: process.env.ANTHROPIC_GOOGLE_CLOUD_PROJECT,
          })
    const agcArgs: ConstructorParameters<typeof AnthropicGoogleCloudClient>[0] =
      {
        ...ARGS,
        defaultHeaders: peeled.rest,
        ...(agcGoogleAuth ? { googleAuth: agcGoogleAuth } : {}),
        ...(skipAnthropicGoogleCloudAuth &&
          !skipAuthBearer && {
            skipAuth: true,
          }),
        ...(skipAuthBearer && {
          defaultHeaders: {
            ...peeled.rest,
            Authorization: skipAuthBearer,
          },
          skipAuth: true,
        }),
        ...(isDebugToStdErr() && { logger: createStderrLogger() }),
      }
    return new AnthropicGoogleCloudClient(agcArgs) as unknown as Anthropic
  }

  if (requestProvider === 'mantle' && useMantle) {
    const { AnthropicBedrockMantle } = await import('@anthropic-ai/bedrock-sdk')
    const peeled = peelAuth(
      (ARGS.defaultHeaders ?? {}) as Record<string, string>,
    )
    const skipAuthBearer = skipMantleAuth ? peeled.value : undefined
    const bearerToken = process.env.AWS_BEARER_TOKEN_BEDROCK?.trim()
    let awsCreds: {
      accessKeyId: string
      secretAccessKey: string
      sessionToken?: string
    } | null = null
    if (!bearerToken && !skipMantleAuth) {
      if (!isHostManagedProviderAuth()) {
        const cached = await refreshAndGetAwsCredentials()
        if (cached) {
          awsCreds = {
            accessKeyId: cached.accessKeyId,
            secretAccessKey: cached.secretAccessKey,
            sessionToken: cached.sessionToken,
          }
        }
      }
    }
    const mantleAwsRegion = resolveAwsRegionForModel({
      model,
      smallFastModel: getSmallFastModel(),
      mainLoopModel: getMainLoopModel(),
      defaultRegion: getAWSRegion(),
      smallFastRegion: process.env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION,
      isBedrockOrMantle: true,
      canonicalize: firstPartyNameToCanonical,
    })
    const mantleArgs: ConstructorParameters<typeof AnthropicBedrockMantle>[0] =
      {
        ...ARGS,
        awsRegion: mantleAwsRegion,
        defaultHeaders: bearerToken
          ? {
              ...peeled.rest,
              Authorization: `Bearer ${bearerToken}`,
            }
          : {
              ...peeled.rest,
              Authorization: null as unknown as string,
            },
        ...(skipMantleAuth &&
          !skipAuthBearer && {
            skipAuth: true,
          }),
        ...(skipAuthBearer && {
          apiKey:
            apiKeyFromAuthorizationHeader(skipAuthBearer) ?? skipAuthBearer,
          defaultHeaders: {
            ...peeled.rest,
            Authorization: skipAuthBearer,
          },
        }),
        ...(awsCreds && {
          awsAccessKey: awsCreds.accessKeyId,
          awsSecretAccessKey: awsCreds.secretAccessKey,
          awsSessionToken: awsCreds.sessionToken,
        }),
        ...(isHostManagedProviderAuth() &&
          !bearerToken &&
          !skipMantleAuth &&
          !awsCreds && {
            providerChainResolver:
              hostManagedAwsSdkCredentials('Mantle').providerChainResolver,
          }),
        ...(isDebugToStdErr() && { logger: createStderrLogger() }),
      }
    return new AnthropicBedrockMantle(mantleArgs) as unknown as Anthropic
  }

  // Gateway session was applied + IdP-refreshed (official lXe) before
  // requestProvider resolution. Official Wzo: pure expiresAt check after await.
  const gatewaySession = getGatewayAuth()
  if (requestProvider === 'gateway') {
    if (!gatewaySession || isGatewayAuthExpired(gatewaySession)) {
      throw new Error(formatGatewaySessionExpiredError())
    }
  }

  // Official 2.1.335 (#5): Enterprise Admin Console first-party gateway IdP bearer
  let firstPartyGatewayIdpBearer: string | undefined
  let firstPartyGatewayIdpUrl: string | undefined
  if (!gatewaySession && requestProvider === 'firstParty') {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getActiveGatewayIdpBearerToken, getActiveGatewayIdpSession } =
        require('../oauth/gatewayIdp.js') as typeof import('../oauth/gatewayIdp.js')
      const bearer = getActiveGatewayIdpBearerToken('firstParty')
      if (bearer) {
        firstPartyGatewayIdpBearer = bearer
        firstPartyGatewayIdpUrl =
          getActiveGatewayIdpSession('firstParty')?.connection.url
      }
    } catch {
      // Optional gatewayIdp module
    }
  }

  // Official gateway client: kTt peel Authorization then set Bearer jwt.
  const gatewayDefaultHeaders = gatewaySession
    ? {
        ...extractAuthorizationHeader(
          (ARGS.defaultHeaders ?? {}) as Record<string, string>,
        ).rest,
        Authorization: `Bearer ${gatewaySession.jwt}`,
      }
    : firstPartyGatewayIdpBearer
      ? {
          ...extractAuthorizationHeader(
            (ARGS.defaultHeaders ?? {}) as Record<string, string>,
          ).rest,
          Authorization: `Bearer ${firstPartyGatewayIdpBearer}`,
        }
      : undefined

  // leftover 239 hct/uD / zqt — credentials/<profile>.json is a parallel
  // bearer, not ua()/keychain. Expired-no-refresh throws oRr/DUr.
  const profileWire =
    gatewaySession || firstPartyGatewayIdpBearer
      ? null
      : await getActiveProfileWire()
  if (profileWire) {
    Object.assign(defaultHeaders, profileWire.extraHeaders)
  }

  let cachedResolvedFirstPartyApiKey: string | null | undefined
  const getResolvedFirstPartyApiKey = (): string | null => {
    if (cachedResolvedFirstPartyApiKey === undefined) {
      cachedResolvedFirstPartyApiKey = resolveFirstPartyClientApiKey({
        explicitApiKey: apiKey,
      })
    }
    return cachedResolvedFirstPartyApiKey
  }

  // Determine authentication method based on available tokens
  const clientConfig: ConstructorParameters<typeof Anthropic>[0] = {
    apiKey: gatewaySession
      ? null
      : firstPartyGatewayIdpBearer
        ? null
        : profileWire
          ? null
          : isClaudeAISubscriber()
            ? null
            : getResolvedFirstPartyApiKey(),
    authToken: gatewaySession
      ? gatewaySession.jwt
      : firstPartyGatewayIdpBearer
        ? firstPartyGatewayIdpBearer
        : profileWire
          ? profileWire.token
          : isClaudeAISubscriber()
            ? getClaudeAIOAuthTokens()?.accessToken
            : undefined,
    // Gateway session wins; else firstParty IdP gateway URL; else profile base_url; else staging OAuth.
    ...(gatewaySession
      ? { baseURL: gatewaySession.url }
      : firstPartyGatewayIdpUrl
        ? { baseURL: firstPartyGatewayIdpUrl }
        : profileWire?.baseURL
          ? { baseURL: profileWire.baseURL }
          : process.env.USER_TYPE === 'ant' &&
              isEnvTruthy(process.env.USE_STAGING_OAUTH)
            ? { baseURL: getOauthConfig().BASE_API_URL }
            : {}),
    ...ARGS,
    ...(gatewayDefaultHeaders ? { defaultHeaders: gatewayDefaultHeaders } : {}),
    ...(isDebugToStdErr() && { logger: createStderrLogger() }),
  }

  // densable fk: after provider returns, if(!E&&!h&&!Ex(m).value&&await _F(i)) throw Z9
  if (
    !gatewaySession &&
    !firstPartyGatewayIdpBearer &&
    !profileWire &&
    !getResolvedFirstPartyApiKey() &&
    !getClaudeAIOAuthTokens() &&
    !extractAuthorizationHeader(defaultHeaders).value &&
    (await isOAuthRefreshDead(credentials))
  ) {
    throw new OAuthRefreshDeadError()
  }

  // densable 2.1.243 `FTn` — reject bad headers before `new Anthropic`.
  const oauthSubscriber = isClaudeAISubscriber()
  // densable `if (y) { const C = f$e(); if (C) throw new yz(C.url) }`
  if (oauthSubscriber) {
    const hold = getOAuthAccountOnHold()
    if (hold) throw new OAuthAccountOnHoldError(hold.url)
    // densable 2.1.248 fk: Q==="lock_timeout" && expired → throw Zye
    const oauthTokens = getClaudeAIOAuthTokens()
    if (
      oauthRefreshLockTimeout &&
      oauthTokens?.expiresAt != null &&
      Date.now() >= oauthTokens.expiresAt
    ) {
      throw new OAuthRefreshLockTimeoutError()
    }
  }
  assertValidOutgoingHeaders({
    apiKey:
      gatewaySession ||
      firstPartyGatewayIdpBearer ||
      profileWire ||
      oauthSubscriber
        ? null
        : getResolvedFirstPartyApiKey(),
    getApiKeySource: () => {
      const { source } = getAnthropicApiKeyWithSource({
        skipRetrievingKeyFromApiKeyHelper: true,
      })
      return source === 'none' ? 'unknown' : source
    },
    authToken: gatewaySession
      ? gatewaySession.jwt
      : firstPartyGatewayIdpBearer
        ? firstPartyGatewayIdpBearer
        : profileWire
          ? profileWire.token
          : oauthSubscriber
            ? (getClaudeAIOAuthTokens()?.accessToken ?? null)
            : null,
    getAuthTokenSource: () => {
      const { source } = getAuthTokenSource()
      return source === 'CLAUDE_CODE_OAUTH_TOKEN' ||
        source === 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR' ||
        source === 'CCR_OAUTH_TOKEN_FILE'
        ? source
        : 'claude.ai'
    },
    defaultHeaders: gatewayDefaultHeaders ?? defaultHeaders,
    authorizationSource,
    customHeaderNames: Object.keys(customHeaders),
    envSuppliedHeaderNames: new Set(
      [
        containerId && 'x-claude-remote-container-id',
        remoteSessionId && 'x-claude-remote-session-id',
        clientApp && 'x-client-app',
      ].filter((name): name is string => Boolean(name)),
    ),
  })

  return new Anthropic(clientConfig)
}

async function configureApiKeyHeaders(
  headers: Record<string, string>,
  isNonInteractiveSession: boolean,
): Promise<string | null> {
  // Official HFI densable — trajectory runner injects bearer via env.
  const hfi = getHfiBearerToken()
  if (hfi) {
    headers['Authorization'] = `Bearer ${hfi}`
    return null
  }
  // densable GMo: env AUTH_TOKEN wins; else apiKeyHelper. Return source for FTn.
  const fromEnv = process.env.ANTHROPIC_AUTH_TOKEN
  const token =
    fromEnv || (await getApiKeyFromApiKeyHelper(isNonInteractiveSession))
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
    return fromEnv ? 'ANTHROPIC_AUTH_TOKEN' : 'apiKeyHelper'
  }
  return null
}

function getCustomHeaders(): Record<string, string> {
  const customHeaders: Record<string, string> = {}
  const customHeadersEnv = process.env.ANTHROPIC_CUSTOM_HEADERS

  if (!customHeadersEnv) return customHeaders

  // Split by newlines to support multiple headers
  const headerStrings = customHeadersEnv.split(/\n|\r\n/)

  for (const headerString of headerStrings) {
    if (!headerString.trim()) continue

    // Parse header in format "Name: Value" (curl style). Split on first `:`
    // then trim — avoids regex backtracking on malformed long header lines.
    const colonIdx = headerString.indexOf(':')
    if (colonIdx === -1) continue
    const name = headerString.slice(0, colonIdx).trim()
    const value = headerString.slice(colonIdx + 1).trim()
    if (name) {
      customHeaders[name] = value
    }
  }

  return customHeaders
}

export const CLIENT_REQUEST_ID_HEADER = 'x-client-request-id'

function buildFetch(
  fetchOverride: ClientOptions['fetch'],
  source: string | undefined,
  storageV5?: unknown,
  routedProvider: ReturnType<typeof getAPIProvider> = getAPIProvider(),
): ClientOptions['fetch'] {
  // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
  const rawInner = (fetchOverride ?? globalThis.fetch) as (
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>
  // Official 2.1.331 `qo`: refuse unexpected redirects on model API POSTs
  // unless `CLAUDE_CODE_DISABLE_REDIRECT_CHECK` is set.
  const guardedInner = wrapFetchWithModelRedirectGuard(rawInner)
  // Only send to the first-party API — Bedrock/Vertex/Foundry don't log it
  // and unknown headers risk rejection by strict proxies (inc-4029 class).
  const injectClientRequestId =
    routedProvider === 'firstParty' && isFirstPartyAnthropicBaseUrl()
  return async (input, init) => {
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    const headers = new Headers(init?.headers)
    // Generate a client-side request ID so timeouts (which return no server
    // request ID) can still be correlated with server logs by the API team.
    // Callers that want to track the ID themselves can pre-set the header.
    if (injectClientRequestId && !headers.has(CLIENT_REQUEST_ID_HEADER)) {
      headers.set(CLIENT_REQUEST_ID_HEADER, randomUUID())
    }
    // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
    let url = ''
    try {
      // eslint-disable-next-line eslint-plugin-n/no-unsupported-features/node-builtins
      url = input instanceof Request ? input.url : String(input)
      const id = headers.get(CLIENT_REQUEST_ID_HEADER)
      logForDebugging(
        `[API REQUEST] ${new URL(url).pathname}${id ? ` ${CLIENT_REQUEST_ID_HEADER}=${id}` : ''} source=${source ?? 'unknown'}`,
      )
    } catch {
      // never let logging crash the fetch
    }
    const nextInit: RequestInit & { unix?: string } = { ...init, headers }
    // Official 2.1.331 (`28_response_compression.js`): set `accept-encoding: identity`
    // on HTTPS proxied requests when `CLAUDE_CODE_DISABLE_RESPONSE_COMPRESSION`
    // is enabled or `tengu_velvety_duckling` is enabled for firstParty.
    if (url) {
      applyResponseCompressionPolicy(url, headers, {
        unix: nextInit.unix,
        provider: routedProvider,
      })
    }
    // densable En_ — real path/body; before gzip so webhook sees JSON.
    // Official x_h: compress eligible first-party request bodies with gzip
    // and pad JSON body whitespace for length fingerprint resistance.
    const withGzip = applyGzipRequestBodyInit(url, nextInit, { storageV5 })
    const finalInit = withGzip ?? nextInit
    const response = await guardedInner(input, finalInit)
    // Official 2.1.337 (#5/#331 `gPc`): on HTTP 401 when using an active
    // Gateway IdP bearer, force a reactive refresh and retry once.
    if (
      response.status === 401 &&
      (routedProvider === 'firstParty' || routedProvider === 'bedrock')
    ) {
      const authHeader = headers.get('authorization')
      const sentToken = authHeader?.startsWith('Bearer ')
        ? authHeader.slice('Bearer '.length).trim()
        : undefined
      if (sentToken) {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { getActiveGatewayIdpSession, refreshGatewayIdpOn401 } =
            require('../oauth/gatewayIdp.js') as typeof import('../oauth/gatewayIdp.js')
          const activeSession = getActiveGatewayIdpSession(routedProvider)
          if (activeSession) {
            const refreshedBearer = await refreshGatewayIdpOn401(
              routedProvider,
              sentToken,
            )
            if (refreshedBearer && refreshedBearer !== sentToken) {
              const retryHeaders = new Headers(finalInit.headers)
              retryHeaders.set('Authorization', `Bearer ${refreshedBearer}`)
              return guardedInner(input, {
                ...finalInit,
                headers: retryHeaders,
              })
            }
          }
        } catch {
          // Return original 401 response if reactive refresh fails
        }
      }
    }
    return response
  }
}

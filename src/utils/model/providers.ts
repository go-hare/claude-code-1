import type { AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS } from '../../services/analytics/index.js'
import { ensureGatewayAuthApplied, getGatewayAuth } from '../gatewayEnv.js'
import {
  isAnthropicAwsProviderEnabled,
  isAnthropicGoogleCloudProviderEnabled,
  isMantleProviderEnabled,
  isUseBedrockEnvEnabled,
  isUseFoundryEnvEnabled,
  isUseGeminiEnvEnabled,
  isUseGrokEnvEnabled,
  isUseOpenAIEnvEnabled,
  isUseVertexEnvEnabled,
} from '../residualFinalEnvGates.js'
import { getInitialSettings } from '../settings/settings.js'
import type { SettingsJson } from '../settings/types.js'

export type APIProvider =
  | 'firstParty'
  | 'bedrock'
  | 'vertex'
  | 'foundry'
  | 'anthropicAws'
  | 'anthropicGoogleCloud'
  | 'mantle'
  | 'gateway'
  | 'openai'
  | 'gemini'
  | 'grok'

export function getAPIProvider(
  settings: Pick<SettingsJson, 'modelType'> = getInitialSettings(),
): APIProvider {
  const modelType = settings.modelType
  // Explicit third-party modelType always pins (beats gateway + env).
  if (modelType === 'openai') return 'openai'
  if (modelType === 'gemini') return 'gemini'
  if (modelType === 'grok') return 'grok'

  // Cold start: apply USE_GATEWAY env / secure-storage before ranking so
  // callers that never hit getAnthropicClient() still see gateway session.
  ensureGatewayAuthApplied()

  // Official xn(): if (o_()) return "gateway" — pinned gatewayAuth session wins.
  // Still above modelType=anthropic so OAuth+gateway users keep gateway routing.
  if (getGatewayAuth()) return 'gateway'

  // Official He(): bedrock → foundry → anthropicAws → anthropicGoogleCloud
  // → mantle → vertex → firstParty
  if (isUseBedrockEnvEnabled()) return 'bedrock'
  if (isUseFoundryEnvEnabled()) return 'foundry'
  if (isAnthropicAwsProviderEnabled()) {
    return 'anthropicAws'
  }
  if (isAnthropicGoogleCloudProviderEnabled()) {
    return 'anthropicGoogleCloud'
  }
  if (isMantleProviderEnabled()) return 'mantle'
  if (isUseVertexEnvEnabled()) return 'vertex'

  // modelType=anthropic means Anthropic stack. Do NOT honor leftover
  // CLAUDE_CODE_USE_OPENAI/GEMINI/GROK from a previous /login or settings.env
  // (OAuth login sets modelType anthropic but often leaves those env flags).
  if (modelType === 'anthropic') {
    return 'firstParty'
  }

  if (isUseOpenAIEnvEnabled()) return 'openai'
  if (isUseGeminiEnvEnabled()) return 'gemini'
  if (isUseGrokEnvEnabled()) return 'grok'

  return 'firstParty'
}

/**
 * Official ad / h$ — firstParty / anthropicAws / anthropicGoogleCloud / gateway
 * share Anthropic-style API.
 */
export function isAnthropicStyleApiProvider(
  provider: APIProvider = getAPIProvider(),
): boolean {
  return (
    provider === 'firstParty' ||
    provider === 'anthropicAws' ||
    provider === 'anthropicGoogleCloud' ||
    provider === 'gateway'
  )
}

/**
 * Official Cxr densable — when bedrock is selected and USE_MANTLE is also
 * on, some model IDs route via mantle. Full model-map rematerialization denser.
 */
export function getBedrockMantleOverrideProvider(
  env: NodeJS.ProcessEnv = process.env,
): 'mantle' | null {
  if (!isUseBedrockEnvEnabled(env)) return null
  if (!isMantleProviderEnabled(env)) return null
  return 'mantle'
}

export function getAPIProviderForStatsig(): AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  return getAPIProvider() as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS
}

/**
 * Official `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL` — force first-party base
 * semantics (Gd short-circuit) even when ANTHROPIC_BASE_URL is a custom host.
 */
export const ASSUME_FIRST_PARTY_BASE_URL_ENV_KEY =
  '_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL'

/**
 * Official Gd assume branch: any non-empty env value forces true
 * (`if (be._CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL) return true`).
 */
export function isAssumeFirstPartyBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env[ASSUME_FIRST_PARTY_BASE_URL_ENV_KEY]
  return typeof raw === 'string' ? raw.length > 0 : Boolean(raw)
}

/**
 * Official Gd / hDn / _Ie — first-party Anthropic API base URL.
 * Returns true when:
 * - `_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL` is set (any non-empty), or
 * - ANTHROPIC_BASE_URL is unset (default API), or
 * - host is api.anthropic.com (api-staging.anthropic.com for ant users).
 */
export function isFirstPartyAnthropicBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  // Official Gd()
  if (isAssumeFirstPartyBaseUrl(env)) {
    return true
  }
  const baseUrl = env.ANTHROPIC_BASE_URL
  // TODO: 这里会有问题, 只配置了 openai 协议的用户, 按理说会为 true 导致问题
  if (!baseUrl) {
    return true
  }
  try {
    const host = new URL(baseUrl).host
    const allowedHosts = ['api.anthropic.com']
    // Local ant staging extension (official _Ie only allows api.anthropic.com)
    if (env.USER_TYPE === 'ant') {
      allowedHosts.push('api-staging.anthropic.com')
    }
    return allowedHosts.includes(host)
  } catch {
    return false
  }
}

/**
 * Official Rpe densable — firstParty provider AND first-party base (Gd).
 * Used for model-id rewrites that only apply on real Anthropic first-party.
 */
export function isFirstPartyProviderWithFirstPartyBase(
  provider: APIProvider = getAPIProvider(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return provider === 'firstParty' && isFirstPartyAnthropicBaseUrl(env)
}

/**
 * densable `MV` @188544837 — classifier-facing provider kind.
 * Cloud / gateway / unix-socket (except ssh-remote) collapse to `"thirdParty"`.
 * `openai` / `gemini` / `grok` stay as themselves (do not map onto thirdParty).
 */
export type ClassifierProviderKind = APIProvider | 'thirdParty'

export function classifyClassifierProviderKind(
  provider: APIProvider = getAPIProvider(),
  env: NodeJS.ProcessEnv = process.env,
): ClassifierProviderKind {
  switch (provider) {
    case 'firstParty':
      if (env.ANTHROPIC_UNIX_SOCKET !== undefined) {
        return env.CLAUDE_CODE_ENTRYPOINT === 'ssh-remote'
          ? 'firstParty'
          : 'thirdParty'
      }
      return isFirstPartyAnthropicBaseUrl(env) ? 'firstParty' : 'thirdParty'
    case 'bedrock':
    case 'mantle':
    case 'vertex':
    case 'foundry':
    case 'anthropicAws':
    case 'anthropicGoogleCloud':
    case 'gateway':
      return 'thirdParty'
    default:
      return provider
  }
}

const AWS_REGION_RE = '[a-z]{2,4}(?:-[a-z]{2,5})?-[a-z]+-\\d+'
const BEDROCK_DOMAINS_RE =
  'amazonaws\\.com|amazonaws-us-gov\\.com|api\\.aws|amazonaws\\.com\\.cn|amazonaws\\.eu|c2s\\.ic\\.gov|sc2s\\.sgov\\.gov|cloud\\.adc-e\\.uk|csp\\.hci\\.ic\\.gov'
const BEDROCK_OWN_HOST_RE = new RegExp(
  `^(?:vpce-[a-z0-9-]+\\.)?bedrock(?:-runtime)?(?:-fips)?\\.${AWS_REGION_RE}\\.(?:vpce\\.)?(?:${BEDROCK_DOMAINS_RE})$`,
)
const BEDROCK_COMMERCIAL_HOST_RE = new RegExp(
  `\\.(?!us-gov-)${AWS_REGION_RE}\\.(?:vpce\\.)?(?:amazonaws\\.com|api\\.aws)$`,
)
const BEDROCK_GOVCLOUD_HOST_RE =
  /^(?:vpce-[a-z0-9-]+\.)?bedrock(?:-runtime)?(?:-fips)?\.us-gov-[a-z]+-\d+\.(?:vpce\.)?(?:amazonaws\.com|amazonaws-us-gov\.com|api\.aws)$|(?:^|\.)amazonaws-us-gov\.com$/

/**
 * Official 2.1.346 (#658): true when `ANTHROPIC_BEDROCK_BASE_URL` names an AWS
 * GovCloud host (e.g. `*.amazonaws-us-gov.com` or `bedrock-runtime.us-gov-*.amazonaws.com`),
 * or when no custom base URL is set and the AWS region is a `us-gov-*` GovCloud region.
 */
export function isGovCloudBedrockEndpoint(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const url = env.ANTHROPIC_BEDROCK_BASE_URL?.trim()
  if (!url) {
    const region = (env.AWS_REGION || env.AWS_DEFAULT_REGION || '')
      .trim()
      .toLowerCase()
    return region.startsWith('us-gov-')
  }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '')
  return BEDROCK_GOVCLOUD_HOST_RE.test(hostname)
}

/**
 * Official z5r() (2.1.309 #1154) + 2.1.346 (#658) — true when
 * ANTHROPIC_BEDROCK_BASE_URL is unset or points to a commercial or AWS GovCloud
 * HTTPS Bedrock endpoint (e.g. https://bedrock-runtime.<region>.amazonaws.com
 * or https://bedrock-runtime.us-gov-west-1.amazonaws-us-gov.com).
 */
export function isGenuineBedrockEndpoint(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const url = env.ANTHROPIC_BEDROCK_BASE_URL
  if (url === undefined) return true
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '')
  return (
    parsed.protocol === 'https:' &&
    ((BEDROCK_OWN_HOST_RE.test(hostname) &&
      BEDROCK_COMMERCIAL_HOST_RE.test(hostname)) ||
      BEDROCK_GOVCLOUD_HOST_RE.test(hostname))
  )
}

/**
 * Official 2.1.345 (#345, #308): Returns true when `ANTHROPIC_BASE_URL` points
 * to a custom proxy/gateway (non-Anthropic host) while running on firstParty
 * or gateway routing. Used to preserve recorded gateway model IDs on resume
 * (#308) and enforce low-token short-notes subagent summaries (#345).
 */
export function isCustomAnthropicBaseUrlProxy(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.ANTHROPIC_BASE_URL?.trim()
  if (!raw) return false
  if (isAssumeFirstPartyBaseUrl(env)) return false
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/\.$/, '')
    return host !== 'api.anthropic.com' && !host.endsWith('.anthropic.com')
  } catch {
    return true
  }
}

export type CloudRegionAnd1mWarning = {
  code:
    | 'bedrock_region_mismatch'
    | 'vertex_region_mismatch'
    | 'partial_1m_config'
  message: string
}

/**
 * Official 2.1.345 (#298): Detect Bedrock/Vertex region mismatches against the
 * configured model AND detect partial `[1m]` model settings where only some
 * model settings carry `[1m]`.
 */
export function detectCloudModelConfigWarnings(opts?: {
  provider?: APIProvider
  env?: NodeJS.ProcessEnv
  configuredModel?: string | null
}): CloudRegionAnd1mWarning[] {
  const env = opts?.env ?? process.env
  const provider = opts?.provider ?? getAPIProvider()
  const warnings: CloudRegionAnd1mWarning[] = []
  if (provider !== 'bedrock' && provider !== 'vertex') {
    return warnings
  }

  const modelValues: Array<{ key: string; value: string }> = []
  for (const key of [
    'ANTHROPIC_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  ] as const) {
    const v = env[key]?.trim()
    if (v) modelValues.push({ key, value: v })
  }
  if (opts?.configuredModel?.trim()) {
    modelValues.push({ key: 'model', value: opts.configuredModel.trim() })
  }

  // Check partial [1m] across configured model settings
  if (modelValues.length >= 2) {
    const with1m = modelValues.filter(m => /\[1m\]/i.test(m.value))
    const without1m = modelValues.filter(m => !/\[1m\]/i.test(m.value))
    if (with1m.length > 0 && without1m.length > 0) {
      warnings.push({
        code: 'partial_1m_config',
        message: `Only some of your model settings include [1m] (${with1m.map(m => m.key).join(', ')}); others do not (${without1m.map(m => m.key).join(', ')}). This can cause unexpected context window differences.`,
      })
    }
  }

  const activeModel = opts?.configuredModel ?? env.ANTHROPIC_MODEL ?? ''
  if (provider === 'bedrock') {
    const awsRegion = (env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? '').trim()
    const prefixMatch = /^(us|eu|apac|jp|au|us-gov)\.anthropic\./i.exec(
      activeModel,
    )
    if (awsRegion && prefixMatch) {
      const prefix = prefixMatch[1]!.toLowerCase()
      const regionLower = awsRegion.toLowerCase()
      const mismatch =
        (prefix === 'us' && !regionLower.startsWith('us-')) ||
        (prefix === 'eu' && !regionLower.startsWith('eu-')) ||
        (prefix === 'apac' && !regionLower.startsWith('ap-')) ||
        (prefix === 'jp' && !regionLower.startsWith('ap-northeast-')) ||
        (prefix === 'au' && !regionLower.startsWith('ap-southeast-')) ||
        (prefix === 'us-gov' && !regionLower.startsWith('us-gov-'))
      if (mismatch) {
        warnings.push({
          code: 'bedrock_region_mismatch',
          message: `Bedrock region ${awsRegion} does not match the inference profile prefix "${prefix}." in model "${activeModel}".`,
        })
      }
    }
  }

  if (provider === 'vertex') {
    const mlRegion = (env.CLOUD_ML_REGION ?? '').trim()
    if (
      mlRegion &&
      mlRegion !== 'global' &&
      /claude-(?:opus-4-[678]|opus-5|sonnet-5|haiku-5)/i.test(activeModel) &&
      !env.VERTEX_REGION_CLAUDE_5_6_OPUS &&
      !env.VERTEX_REGION_CLAUDE_5_6_SONNET &&
      !env.VERTEX_REGION_CLAUDE_5_5_OPUS &&
      !env.VERTEX_REGION_CLAUDE_5_5_SONNET &&
      !env.VERTEX_REGION_CLAUDE_HAIKU_5_5 &&
      !env.VERTEX_REGION_CLAUDE_4_5_SONNET &&
      !env.VERTEX_REGION_CLAUDE_4_1_OPUS &&
      !/^(?:us-east5|us-central1|europe-west1|global)$/i.test(mlRegion)
    ) {
      warnings.push({
        code: 'vertex_region_mismatch',
        message: `Vertex AI region "${mlRegion}" may not support model "${activeModel}". Consider setting CLOUD_ML_REGION=global or a model-specific VERTEX_REGION_CLAUDE_* override.`,
      })
    }
  }

  return warnings
}

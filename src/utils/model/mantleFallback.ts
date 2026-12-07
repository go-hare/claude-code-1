/**
 * Official 2.1.337 (#364 `chunk-dmbbd5b1.js@15365`, `chunk-9ssbqhzn.js`):
 * Headless and interactive `--model default` fallback on Amazon Bedrock (Mantle)
 * when the newest default Opus model is not enabled on the user's account/org.
 */

import type { BedrockMantleClientOptions } from '@anthropic-ai/bedrock-sdk'
import { setMainLoopModelOverride } from '../../bootstrap/state.js'
import { logForDebugging } from '../debug.js'
import { getAWSRegion, isEnvTruthy } from '../envUtils.js'
import { apiKeyFromAuthorizationHeader } from '../residualFinalEnvGates.js'
import { getSettings_DEPRECATED } from '../settings/settings.js'
import { getAPIProvider } from './providers.js'

export type MantleProbeStatus =
  | 'accessible'
  | 'outdated'
  | 'refuted'
  | 'unknown'

export type MantleOpusCandidate = {
  key: string
  name: string
  mantleId: string
}

export type MantleFallbackResult =
  | {
      kind: 'accessible'
      tier: 'opus'
      defaultKey: string
      workingMantleId: string
    }
  | {
      kind: 'fallback'
      tier: 'opus'
      envVar: 'ANTHROPIC_DEFAULT_OPUS_MODEL'
      defaultKey: string
      defaultName: string
      fallbackKey: string
      fallbackName: string
      fallbackMantleId: string
    }
  | {
      kind: 'exhausted'
      tier: 'opus'
      defaultName: string
      triedNames: string[]
    }

export const MANTLE_OPUS_FALLBACK_CANDIDATES: readonly MantleOpusCandidate[] = [
  {
    key: 'claude-opus-4-7',
    name: 'Claude Opus 4.7',
    mantleId: 'claude-opus-4-7',
  },
  {
    key: 'claude-opus-4-6',
    name: 'Claude Opus 4.6',
    mantleId: 'claude-opus-4-6',
  },
  {
    key: 'claude-opus-4-5',
    name: 'Claude Opus 4.5',
    mantleId: 'claude-opus-4-5-20251101',
  },
  {
    key: 'claude-opus-4-1',
    name: 'Claude Opus 4.1',
    mantleId: 'claude-opus-4-1-20250805',
  },
] as const

const rememberedAccessibleMantleModels = new Map<string, Set<string>>()

export function clearMantleProbeCacheForTests(): void {
  rememberedAccessibleMantleModels.clear()
}

export function rememberAccessibleMantleModel(
  cacheScopeKey: string,
  mantleId: string,
): void {
  let set = rememberedAccessibleMantleModels.get(cacheScopeKey)
  if (!set) {
    set = new Set()
    rememberedAccessibleMantleModels.set(cacheScopeKey, set)
  }
  set.add(mantleId)
}

export function isMantleModelRememberedAccessible(
  cacheScopeKey: string,
  mantleId: string,
): boolean {
  return (
    rememberedAccessibleMantleModels.get(cacheScopeKey)?.has(mantleId) === true
  )
}

/**
 * Classify an HTTP error returned by a Mantle model probe.
 * 429 means the model exists & is accessible (rate-limited only).
 * 400/403/404 means refuted unless it's a credential error.
 */
export function classifyMantleProbeError(err: unknown): MantleProbeStatus {
  const status =
    typeof err === 'object' && err !== null && 'status' in err
      ? (err as { status?: unknown }).status
      : undefined
  if (status === 429) return 'accessible'
  const msg = err instanceof Error ? err.message : String(err ?? '')
  if (/newer.*claude code|outdated|unsupported.*version/i.test(msg)) {
    return 'outdated'
  }
  if (status === 400 || status === 403 || status === 404) {
    if (
      /credential|unrecognizedclient|expiredtoken|signaturedoesnotmatch/i.test(
        msg,
      )
    ) {
      return 'unknown'
    }
    return 'refuted'
  }
  return 'unknown'
}

export type DefaultMantleProbeOptions = {
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  signal?: AbortSignal
  fetch?: typeof globalThis.fetch
}

const DEFAULT_MANTLE_PROBE_TIMEOUT_MS = 8000

function parseCustomProbeHeaders(
  raw: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {}
  if (!raw) return headers
  for (const line of raw.split(/\r?\n/)) {
    const colonIdx = line.indexOf(':')
    if (colonIdx <= 0) continue
    const key = line.slice(0, colonIdx).trim()
    const value = line.slice(colonIdx + 1).trim()
    if (key) headers[key] = value
  }
  return headers
}

function peelAuthorizationHeader(headers: Record<string, string>): {
  authorization?: string
  rest: Record<string, string>
} {
  let authorization: string | undefined
  const rest: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'authorization') {
      authorization = v
    } else {
      rest[k] = v
    }
  }
  return { authorization, rest }
}

/**
 * Official 2.1.337 (#364 `C`/`R` in `chunk-dmbbd5b1.js@13675`):
 * Performs a real 1-token Messages API probe against Amazon Bedrock (Mantle)
 * using the configured Mantle base URL, region, proxy fetch options, and
 * bearer / SigV4 / skipAuth credentials, classifying errors with
 * `classifyMantleProbeError`.
 */
export async function defaultMantleProbeModel(
  mantleId: string,
  opts: DefaultMantleProbeOptions = {},
): Promise<MantleProbeStatus> {
  if (opts.signal?.aborted) {
    return 'unknown'
  }
  const env = opts.env ?? process.env
  const region = getAWSRegion(env)
  const baseURL = env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL?.trim() || undefined
  const targetUrl = baseURL || `https://bedrock-mantle.${region}.api.aws`
  const timeoutMs = opts.timeoutMs ?? DEFAULT_MANTLE_PROBE_TIMEOUT_MS

  try {
    const [{ AnthropicBedrockMantle }, { getProxyFetchOptions }] =
      await Promise.all([
        import('@anthropic-ai/bedrock-sdk'),
        import('../proxy.js'),
      ])

    const customHeaders = parseCustomProbeHeaders(env.ANTHROPIC_CUSTOM_HEADERS)
    const { authorization: customAuth, rest: nonAuthHeaders } =
      peelAuthorizationHeader(customHeaders)
    const bearerToken = env.AWS_BEARER_TOKEN_BEDROCK?.trim()
    const skipMantleAuth = isEnvTruthy(env.CLAUDE_CODE_SKIP_MANTLE_AUTH)

    const clientOpts: BedrockMantleClientOptions = {
      awsRegion: region,
      ...(baseURL ? { baseURL } : {}),
      maxRetries: 0,
      timeout: timeoutMs,
      fetchOptions: getProxyFetchOptions({ url: targetUrl }),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    }

    if (bearerToken) {
      clientOpts.apiKey = bearerToken
      clientOpts.defaultHeaders = {
        ...nonAuthHeaders,
        Authorization: `Bearer ${bearerToken}`,
      }
    } else if (skipMantleAuth) {
      if (customAuth) {
        clientOpts.apiKey =
          apiKeyFromAuthorizationHeader(customAuth) ?? customAuth
        clientOpts.defaultHeaders = {
          ...nonAuthHeaders,
          Authorization: customAuth,
        }
      } else {
        clientOpts.skipAuth = true
        clientOpts.defaultHeaders = { ...nonAuthHeaders }
      }
    } else {
      const { refreshAndGetAwsCredentials } = await import(
        '../auth/cloudCredentials.js'
      )
      const awsCreds = await refreshAndGetAwsCredentials()
      if (awsCreds) {
        clientOpts.awsAccessKey = awsCreds.accessKeyId
        clientOpts.awsSecretAccessKey = awsCreds.secretAccessKey
        clientOpts.awsSessionToken = awsCreds.sessionToken
      }
      clientOpts.defaultHeaders = { ...nonAuthHeaders }
    }

    const client = new AnthropicBedrockMantle(clientOpts)
    await client.messages.create(
      {
        model: mantleId,
        max_tokens: 1,
        messages: [{ role: 'user', content: '.' }],
      },
      opts.signal ? { signal: opts.signal } : undefined,
    )
    return 'accessible'
  } catch (err) {
    if (opts.signal?.aborted) {
      return 'unknown'
    }
    const status = classifyMantleProbeError(err)
    if (status === 'outdated') {
      logForDebugging(
        `[mantle-probe] ${mantleId}: needs a newer Claude Code; keeping it so the first request shows the update message`,
      )
    }
    return status
  }
}

export type CheckMantleDefaultOptions = {
  defaultCandidate?: MantleOpusCandidate
  fallbackCandidates?: readonly MantleOpusCandidate[]
  availableModels?: readonly string[]
  adminConfiguredModel?: string
  cacheScopeKey?: string
  probeModel?: (mantleId: string) => Promise<MantleProbeStatus>
}

/**
 * Official 2.1.337 (#364 `checkMantleDefaultAvailability`):
 * Probes default Opus on Bedrock Mantle; if refuted, tries older Opus models
 * (filtered by org `availableModels` when set) and returns either a working
 * fallback or an exhausted verdict.
 */
export async function checkMantleDefaultAvailability(
  opts: CheckMantleDefaultOptions = {},
): Promise<MantleFallbackResult[]> {
  const candidates =
    opts.fallbackCandidates && opts.fallbackCandidates.length > 0
      ? opts.fallbackCandidates
      : MANTLE_OPUS_FALLBACK_CANDIDATES
  const defaultCand = opts.defaultCandidate ?? candidates[0]
  if (!defaultCand) return []

  const probeModel = opts.probeModel ?? defaultMantleProbeModel
  const cacheScope = opts.cacheScopeKey ?? 'default'
  const probeCached = async (mantleId: string): Promise<MantleProbeStatus> => {
    if (isMantleModelRememberedAccessible(cacheScope, mantleId)) {
      logForDebugging(`[mantle-probe] ${mantleId}: accessible (remembered)`)
      return 'accessible'
    }
    const verdict = await probeModel(mantleId)
    if (verdict === 'accessible') {
      rememberAccessibleMantleModel(cacheScope, mantleId)
    }
    return verdict
  }

  const allowSet =
    opts.availableModels && opts.availableModels.length > 0
      ? new Set(opts.availableModels.map(m => m.trim().toLowerCase()))
      : null
  const isAllowedByOrg = (cand: MantleOpusCandidate): boolean => {
    if (!allowSet) return true
    return (
      allowSet.has(cand.key.toLowerCase()) ||
      allowSet.has(cand.mantleId.toLowerCase())
    )
  }

  if (isAllowedByOrg(defaultCand)) {
    const verdict = await probeCached(defaultCand.mantleId)
    if (verdict === 'accessible' || verdict === 'outdated') {
      return [
        {
          kind: 'accessible',
          tier: 'opus',
          defaultKey: defaultCand.key,
          workingMantleId: defaultCand.mantleId,
        },
      ]
    }
    if (verdict === 'unknown') {
      return []
    }
  }

  const olderCandidates = candidates
    .filter(c => c.key !== defaultCand.key)
    .filter(isAllowedByOrg)

  for (const cand of olderCandidates) {
    const verdict = await probeCached(cand.mantleId)
    if (verdict === 'accessible' || verdict === 'outdated') {
      logForDebugging(
        `[mantle-fallback] default=${defaultCand.key} falling back to ${cand.mantleId}`,
      )
      return [
        {
          kind: 'fallback',
          tier: 'opus',
          envVar: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
          defaultKey: defaultCand.key,
          defaultName: defaultCand.name,
          fallbackKey: cand.key,
          fallbackName: cand.name,
          fallbackMantleId: cand.mantleId,
        },
      ]
    }
  }

  if (opts.adminConfiguredModel !== undefined && allowSet !== null) {
    logForDebugging(
      `[mantle-fallback] opus: the administrator's model ${opts.adminConfiguredModel} is not available, the default ${defaultCand.mantleId} is not on the organization's model list, and no older Opus on that list is available; nothing was changed`,
    )
    return []
  }

  const triedNames = [
    ...(opts.adminConfiguredModel !== undefined
      ? [`the admin-configured model (${opts.adminConfiguredModel})`]
      : []),
    defaultCand.name,
    ...olderCandidates.map(c => c.name),
  ]
  logForDebugging(
    `[mantle-fallback] default=${defaultCand.key} exhausted — no working Opus`,
  )
  return [
    {
      kind: 'exhausted',
      tier: 'opus',
      defaultName: defaultCand.name,
      triedNames,
    },
  ]
}

export type Apply3PDefaultFallbacksOptions = {
  requestedModel?: string | null
  headless?: boolean
  provider?: string
  env?: NodeJS.ProcessEnv
  availableModels?: readonly string[]
  timeoutMs?: number
  signal?: AbortSignal
  fetch?: typeof globalThis.fetch
  probeModel?: (mantleId: string) => Promise<MantleProbeStatus>
  applyEnvOverride?: (envVar: string, value: string) => void
}

export type Apply3PDefaultFallbacksResult = {
  lines: string[]
  hasHardFailure: boolean
  mantleOverride?: string
}

/**
 * Official 2.1.337 (#364 `apply3PDefaultFallbacks`):
 * Runs for both interactive and headless (`--model default`) Bedrock Mantle
 * sessions when `!CLAUDE_CODE_SKIP_MANTLE_AUTH` and `ANTHROPIC_DEFAULT_OPUS_MODEL`
 * is not explicitly pinned by the user.
 */
export async function apply3PDefaultFallbacks(
  opts: Apply3PDefaultFallbacksOptions = {},
): Promise<Apply3PDefaultFallbacksResult> {
  const env = opts.env ?? process.env
  const provider = opts.provider ?? getAPIProvider()
  if (provider !== 'mantle') {
    return { lines: [], hasHardFailure: false }
  }
  if (isEnvTruthy(env.CLAUDE_CODE_SKIP_MANTLE_AUTH)) {
    return { lines: [], hasHardFailure: false }
  }
  const requested = opts.requestedModel?.trim().toLowerCase()
  const isDefaultRequest =
    requested === undefined || requested === '' || requested === 'default'
  if (opts.headless && !isDefaultRequest) {
    return { lines: [], hasHardFailure: false }
  }
  if (env.ANTHROPIC_DEFAULT_OPUS_MODEL?.trim()) {
    return { lines: [], hasHardFailure: false }
  }

  const probeModel =
    opts.probeModel ??
    (mantleId =>
      defaultMantleProbeModel(mantleId, {
        env,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal,
        fetch: opts.fetch,
      }))

  const availableModels =
    opts.availableModels ?? getSettings_DEPRECATED()?.availableModels
  const results = await checkMantleDefaultAvailability({
    availableModels,
    probeModel,
    cacheScopeKey: `mantle:${env.ANTHROPIC_BEDROCK_MANTLE_BASE_URL ?? 'default'}:${getAWSRegion(env)}`,
  })

  const lines: string[] = []
  let hasHardFailure = false
  let mantleOverride: string | undefined
  for (const res of results) {
    if (res.kind === 'fallback') {
      mantleOverride = res.fallbackMantleId
      if (opts.applyEnvOverride) {
        opts.applyEnvOverride(res.envVar, res.fallbackMantleId)
      } else {
        env[res.envVar] = res.fallbackMantleId
      }
      if (isDefaultRequest) {
        setMainLoopModelOverride(res.fallbackMantleId)
      }
      lines.push(
        `${res.defaultName} is not enabled on Amazon Bedrock (Mantle); using ${res.fallbackName} (${res.fallbackMantleId}) instead.`,
      )
    } else if (res.kind === 'exhausted') {
      hasHardFailure = true
      lines.push(
        `None of the Opus models (${res.triedNames.join(', ')}) are enabled on Amazon Bedrock (Mantle).`,
      )
    }
  }
  return { lines, hasHardFailure, mantleOverride }
}

/**
 * Official 2.1.325 (#1370 & #1295): Bedrock / Vertex model upgrade detection,
 * managed-pinned model skip check (`H2n`), and 3P published catalog startup.
 */

import { logEvent } from '../../services/analytics/index.js'
import {
  getGlobalConfig,
  saveGlobalConfig,
  type GlobalConfig,
} from '../config.js'
import { logForDebugging } from '../debug.js'
import { isEnvTruthy } from '../envUtils.js'
import {
  getSettingsForSource,
  updateSettingsForSource,
} from '../settings/settings.js'
import type { EditableSettingSource } from '../settings/constants.js'
import {
  ensurePublishedModelCatalogLoaded,
  getDensableModelCatalog,
  type DensableModelCatalog,
} from './modelCatalogCapabilities.js'
import { isModelAllowed } from './modelAllowlist.js'
import { isModelDenied } from './entitlementOverlay.js'
import {
  isHostManagedProviderFlag,
  listBedrockFallbackCandidates,
  listVertexFallbackCandidates,
  readHostManagedAdminPin,
} from './hostManagedProfileLists.js'
import { detectCloudModelConfigWarnings, getAPIProvider } from './providers.js'

export type ThirdPartyModelTier = 'opus' | 'sonnet' | 'haiku'

export type ThirdPartyTierConfig = {
  tier: ThirdPartyModelTier
  envVarPriority: readonly string[]
  defaultKey: string
}

export type StalePinnedModelTier = {
  tier: ThirdPartyModelTier
  envVar: string
  pinnedKey: string
  defaultKey: string
}

export type ThirdPartyUpgradeCandidate = {
  tier: ThirdPartyModelTier
  envVar: string
  fromKey: string
  fromMarketingName: string
  toKey: string
  toMarketingName: string
  toModelId: string
}

export function formatUpgradeKey(candidate: {
  fromKey: string
  toKey: string
}): string {
  return `${candidate.fromKey}-to-${candidate.toKey}`
}

/**
 * Official `H2n` (#1370) — find tiers whose env var is pinned to an older
 * model than `defaultKey`, skipping any tier pinned in `policySettings.env`
 * (managed settings) or excluded by `excludeValue`.
 */
export function findStalePinnedModelTiers(
  tierConfigs: Readonly<Record<string, ThirdPartyTierConfig>>,
  opts?: {
    policySettingsEnv?: Record<string, string | undefined>
    env?: NodeJS.ProcessEnv
    orderedModelKeys?: readonly string[]
    resolveModelKey?: (modelId: string) => string | undefined
    resolveTierForKey?: (modelKey: string) => ThirdPartyModelTier | undefined
    isTierManagedPinned?: (envVar: string) => boolean
    excludeValue?: (value: string) => boolean
  },
): StalePinnedModelTier[] {
  const env = opts?.env ?? process.env
  const policyEnv =
    opts?.policySettingsEnv ?? getSettingsForSource('policySettings')?.env ?? {}
  const resolveKey =
    opts?.resolveModelKey ??
    ((val: string) => {
      const catalog = getDensableModelCatalog()
      const lower = val.toLowerCase()
      for (const m of catalog.models) {
        if (m.id.toLowerCase() === lower) return m.id
        for (const pid of Object.values(m.provider_ids)) {
          if (typeof pid === 'string' && pid.toLowerCase() === lower) {
            return m.id
          }
        }
      }
      return undefined
    })
  const resolveTier =
    opts?.resolveTierForKey ??
    ((key: string): ThirdPartyModelTier | undefined => {
      const lower = key.toLowerCase()
      if (lower.includes('opus')) return 'opus'
      if (lower.includes('sonnet')) return 'sonnet'
      if (lower.includes('haiku')) return 'haiku'
      return undefined
    })
  const orderedKeys =
    opts?.orderedModelKeys ?? getDensableModelCatalog().models.map(m => m.id)

  const results: StalePinnedModelTier[] = []
  for (const tierName of Object.keys(tierConfigs)) {
    const config = tierConfigs[tierName]
    if (!config) continue
    let foundEnvVar: string | undefined
    let foundKey: string | undefined
    for (const envVar of config.envVarPriority) {
      const raw = readHostManagedAdminPin(env[envVar], env)
      if (!raw) continue
      // Skip tiers pinned by managed policySettings.env (#1370)
      if (Object.hasOwn(policyEnv, envVar)) break
      if (opts?.isTierManagedPinned?.(envVar)) continue
      if (opts?.excludeValue?.(raw)) continue
      const key = resolveKey(raw)
      if (
        !key ||
        resolveTier(key) !== config.tier ||
        key === config.defaultKey
      ) {
        continue
      }
      foundEnvVar = envVar
      foundKey = key
      break
    }
    if (!foundEnvVar || !foundKey) continue
    const pinnedIdx = orderedKeys.indexOf(foundKey)
    const defaultIdx = orderedKeys.indexOf(config.defaultKey)
    if (pinnedIdx === -1 || defaultIdx === -1 || pinnedIdx >= defaultIdx) {
      continue
    }
    results.push({
      tier: config.tier,
      envVar: foundEnvVar,
      pinnedKey: foundKey,
      defaultKey: config.defaultKey,
    })
  }
  return results
}

function defaultTierConfigsForProvider(
  provider: 'bedrock' | 'vertex',
): Record<ThirdPartyModelTier, ThirdPartyTierConfig> {
  const catalog = getDensableModelCatalog()
  const findDefault = (family: ThirdPartyModelTier, fallback: string) =>
    catalog.latest_per_family?.[family] ??
    catalog.defaults?.[family] ??
    fallback
  return {
    opus: {
      tier: 'opus',
      envVarPriority: ['ANTHROPIC_DEFAULT_OPUS_MODEL'],
      defaultKey: findDefault('opus', 'claude-opus-4-6'),
    },
    sonnet: {
      tier: 'sonnet',
      envVarPriority: ['ANTHROPIC_DEFAULT_SONNET_MODEL'],
      defaultKey: findDefault('sonnet', 'claude-sonnet-4-6'),
    },
    haiku: {
      tier: 'haiku',
      envVarPriority: [
        'ANTHROPIC_DEFAULT_HAIKU_MODEL',
        'ANTHROPIC_SMALL_FAST_MODEL',
      ],
      defaultKey: findDefault('haiku', 'claude-haiku-5-5'),
    },
  }
}

async function findProviderUpgradeCandidates(
  provider: 'bedrock' | 'vertex',
  opts?: {
    env?: NodeJS.ProcessEnv
    policySettingsEnv?: Record<string, string | undefined>
    probeModel?: (
      modelId: string,
      tier: ThirdPartyModelTier,
    ) => Promise<boolean>
    isModelDenied?: (modelId: string) => boolean
    resolveProviderModelId?: (catalogKey: string) => string | undefined
  },
): Promise<ThirdPartyUpgradeCandidate[]> {
  const env = opts?.env ?? process.env
  if (getAPIProvider() !== provider) return []
  if (isHostManagedProviderFlag(env)) return []

  const staleTiers = findStalePinnedModelTiers(
    defaultTierConfigsForProvider(provider),
    {
      env,
      policySettingsEnv: opts?.policySettingsEnv,
      excludeValue:
        provider === 'bedrock'
          ? v => v.includes('application-inference-profile')
          : undefined,
    },
  )
  if (staleTiers.length === 0) return []

  logEvent(
    provider === 'bedrock'
      ? 'tengu_bedrock_upgrade_check'
      : 'tengu_vertex_upgrade_check',
    { stale_tiers: staleTiers.length },
  )

  const catalog = getDensableModelCatalog()
  const resolveModelId =
    opts?.resolveProviderModelId ??
    ((key: string) => {
      const entry = catalog.models.find(m => m.id === key)
      return entry?.provider_ids[provider] ?? undefined
    })

  const candidates: ThirdPartyUpgradeCandidate[] = []
  for (const stale of staleTiers) {
    const toModelId = resolveModelId(stale.defaultKey)
    if (!toModelId) continue
    if (opts?.isModelDenied?.(toModelId) || !isModelAllowed(toModelId)) {
      logForDebugging(
        `[${provider}-upgrade] ${stale.tier}: not offering an upgrade to ${toModelId} because managed settings do not allow this id`,
      )
      continue
    }
    const fromEntry = catalog.models.find(m => m.id === stale.pinnedKey)
    const toEntry = catalog.models.find(m => m.id === stale.defaultKey)
    candidates.push({
      tier: stale.tier,
      envVar: stale.envVar,
      fromKey: stale.pinnedKey,
      fromMarketingName: fromEntry?.display_name ?? stale.pinnedKey,
      toKey: stale.defaultKey,
      toMarketingName: toEntry?.display_name ?? stale.defaultKey,
      toModelId,
    })
  }

  if (!opts?.probeModel) {
    return candidates
  }

  const probed = await Promise.all(
    candidates.map(async c => {
      const accessible = await opts.probeModel!(c.toModelId, c.tier)
      logEvent(
        provider === 'bedrock'
          ? 'tengu_bedrock_probe_result'
          : 'tengu_vertex_probe_result',
        { tier: c.tier, accessible },
      )
      return accessible ? c : null
    }),
  )
  return probed.filter((c): c is ThirdPartyUpgradeCandidate => c !== null)
}

export async function findBedrockUpgradeCandidates(opts?: {
  env?: NodeJS.ProcessEnv
  policySettingsEnv?: Record<string, string | undefined>
  probeModel?: (modelId: string, tier: ThirdPartyModelTier) => Promise<boolean>
  isModelDenied?: (modelId: string) => boolean
  resolveProviderModelId?: (catalogKey: string) => string | undefined
}): Promise<ThirdPartyUpgradeCandidate[]> {
  return findProviderUpgradeCandidates('bedrock', opts)
}

export async function findVertexUpgradeCandidates(opts?: {
  env?: NodeJS.ProcessEnv
  policySettingsEnv?: Record<string, string | undefined>
  probeModel?: (modelId: string, tier: ThirdPartyModelTier) => Promise<boolean>
  isModelDenied?: (modelId: string) => boolean
  resolveProviderModelId?: (catalogKey: string) => string | undefined
}): Promise<ThirdPartyUpgradeCandidate[]> {
  return findProviderUpgradeCandidates('vertex', opts)
}

export type ThirdPartyDeclinedUpgradesConfig = {
  bedrockDeclinedUpgrades?: Record<string, string>
  vertexDeclinedUpgrades?: Record<string, string>
}

type GlobalConfigWithDeclinedUpgrades = GlobalConfig &
  ThirdPartyDeclinedUpgradesConfig

/**
 * Official 2.1.328 (`chunk@308207798.js @18373`):
 * Filter upgrade candidates against previously declined upgrades persisted in
 * GlobalConfig (`~/.claude.json`).
 */
export function filterUndecidedUpgradeCandidates(
  provider: 'bedrock' | 'vertex',
  candidates: readonly ThirdPartyUpgradeCandidate[],
  globalConfig: ThirdPartyDeclinedUpgradesConfig = getGlobalConfig() as unknown as ThirdPartyDeclinedUpgradesConfig,
): ThirdPartyUpgradeCandidate[] {
  const declined =
    (provider === 'bedrock'
      ? globalConfig.bedrockDeclinedUpgrades
      : globalConfig.vertexDeclinedUpgrades) ?? {}
  return candidates.filter(c => declined[c.tier] !== formatUpgradeKey(c))
}

/**
 * Official 2.1.328 (`chunk@308207798.js @18373`):
 * Persist declined upgrades in GlobalConfig (`~/.claude.json`) via
 * `saveGlobalConfig`, and persist accepted upgrades in `settings.json` +
 * `process.env`.
 */
export function applyThirdPartyUpgradeChoice(
  provider: 'bedrock' | 'vertex',
  candidate: ThirdPartyUpgradeCandidate,
  accepted: boolean,
  source: EditableSettingSource = 'userSettings',
): boolean {
  const events =
    provider === 'bedrock'
      ? {
          accepted: 'tengu_bedrock_upgrade_accepted',
          declined: 'tengu_bedrock_upgrade_declined',
          saveFailed: 'tengu_bedrock_upgrade_save_failed',
        }
      : {
          accepted: 'tengu_vertex_upgrade_accepted',
          declined: 'tengu_vertex_upgrade_declined',
          saveFailed: 'tengu_vertex_upgrade_save_failed',
        }

  if (!accepted) {
    const field =
      provider === 'bedrock'
        ? 'bedrockDeclinedUpgrades'
        : 'vertexDeclinedUpgrades'
    saveGlobalConfig(current => {
      const typed = current as unknown as GlobalConfigWithDeclinedUpgrades
      return {
        ...typed,
        [field]: {
          ...(typed[field] ?? {}),
          [candidate.tier]: formatUpgradeKey(candidate),
        },
      } as unknown as GlobalConfig
    })
    logEvent(
      events.declined as never,
      {
        tier: candidate.tier,
        from_key: candidate.fromKey,
        to_key: candidate.toKey,
      } as never,
    )
    return false
  }
  const envPatch: Record<string, string> =
    candidate.tier === 'haiku'
      ? {
          ANTHROPIC_DEFAULT_HAIKU_MODEL: candidate.toModelId,
          ...(candidate.envVar === 'ANTHROPIC_SMALL_FAST_MODEL' && {
            ANTHROPIC_SMALL_FAST_MODEL: candidate.toModelId,
          }),
        }
      : { [candidate.envVar]: candidate.toModelId }
  const current = getSettingsForSource(source) ?? {}
  const { error } = updateSettingsForSource(source, {
    env: {
      ...(current.env ?? {}),
      ...envPatch,
    },
  })
  if (error) {
    logEvent(events.saveFailed as never, { tier: candidate.tier } as never)
    return false
  }
  for (const [k, v] of Object.entries(envPatch)) {
    process.env[k] = v
  }
  logEvent(
    events.accepted as never,
    {
      tier: candidate.tier,
      from_key: candidate.fromKey,
      to_key: candidate.toKey,
    } as never,
  )
  return true
}

/**
 * Official 2.1.328 (`chunk@308207798.js @18373`):
 * Discover Bedrock / Vertex model upgrade candidates and filter out any
 * previously declined in GlobalConfig (`~/.claude.json`).
 */
export async function discoverUndecidedThirdPartyUpgradeCandidates(
  provider: 'bedrock' | 'vertex',
  opts?: {
    env?: NodeJS.ProcessEnv
    policySettingsEnv?: Record<string, string | undefined>
    probeModel?: (
      modelId: string,
      tier: ThirdPartyModelTier,
    ) => Promise<boolean>
    isModelDenied?: (modelId: string) => boolean
    resolveProviderModelId?: (catalogKey: string) => string | undefined
    globalConfig?: ThirdPartyDeclinedUpgradesConfig
  },
): Promise<ThirdPartyUpgradeCandidate[]> {
  const candidates =
    provider === 'bedrock'
      ? await findBedrockUpgradeCandidates(opts)
      : await findVertexUpgradeCandidates(opts)
  return filterUndecidedUpgradeCandidates(
    provider,
    candidates,
    opts?.globalConfig,
  )
}

/**
 * Official 2.1.325 (#1295): load & verify published model catalog during
 * Bedrock / Mantle / Vertex / Foundry startup before resolving 3P defaults.
 */
export async function initThirdPartyModelCatalogStartup(opts?: {
  headless?: boolean
  env?: NodeJS.ProcessEnv
  managedUrl?: string
  managedPublicKeyPem?: string
}): Promise<DensableModelCatalog> {
  return ensurePublishedModelCatalogLoaded(opts)
}

/**
 * Official 2.1.345 (#306): 3P probe/seed env keys used when probing model
 * availability on Bedrock, Vertex, and Foundry so `/model` never leaves users
 * stuck on an unusable model.
 */
export const THIRD_PARTY_PROBE_ENV_KEYS = {
  probeWroteHaiku: 'CLAUDE_CODE_3P_PROBE_WROTE_HAIKU_DEFAULT',
  probeWroteOpus: 'CLAUDE_CODE_3P_PROBE_WROTE_OPUS_DEFAULT',
  probeWroteSonnet: 'CLAUDE_CODE_3P_PROBE_WROTE_SONNET_DEFAULT',
  seededOpus: 'CLAUDE_CODE_3P_SEEDED_OPUS_DEFAULT',
  seededSonnet: 'CLAUDE_CODE_3P_SEEDED_SONNET_DEFAULT',
} as const

export type ThirdPartyProbeFallbackResult = {
  modelId: string
  steppedDown: boolean
  probeRefutedDocumentDefaults: boolean
  refutedModelIds: string[]
}

/**
 * Official 2.1.345 (#306): Probe ordered candidate models on Bedrock, Vertex,
 * or Foundry and step down to the first usable model if the selected/default
 * model cannot be used by the account.
 */
export async function resolveUsable3PModelFallback(opts: {
  candidates: readonly string[]
  probeModel: (modelId: string) => Promise<boolean>
}): Promise<ThirdPartyProbeFallbackResult> {
  const refutedModelIds: string[] = []
  for (let i = 0; i < opts.candidates.length; i++) {
    const candidate = opts.candidates[i]!
    let usable = false
    try {
      usable = await opts.probeModel(candidate)
    } catch {
      usable = false
    }
    if (usable) {
      return {
        modelId: candidate,
        steppedDown: i > 0,
        probeRefutedDocumentDefaults: refutedModelIds.length > 0,
        refutedModelIds,
      }
    }
    refutedModelIds.push(candidate)
  }
  return {
    modelId: opts.candidates[0] ?? '',
    steppedDown: false,
    probeRefutedDocumentDefaults: refutedModelIds.length > 0,
    refutedModelIds,
  }
}

const TIER_TO_PROBE_WROTE_ENV: Record<ThirdPartyModelTier, string> = {
  opus: THIRD_PARTY_PROBE_ENV_KEYS.probeWroteOpus,
  sonnet: THIRD_PARTY_PROBE_ENV_KEYS.probeWroteSonnet,
  haiku: THIRD_PARTY_PROBE_ENV_KEYS.probeWroteHaiku,
}

const TIER_TO_DEFAULT_MODEL_ENV: Record<ThirdPartyModelTier, string> = {
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
}

export const THIRD_PARTY_LIVE_PROBE_TIMEOUT_MS = 3_000

/**
 * Official 2.1.345 (#306): Check whether minimal credentials/config exist for
 * a bounded startup live probe on a 3P cloud provider.
 */
export function hasThirdPartyLiveProbeCredentials(
  provider: 'bedrock' | 'vertex' | 'foundry',
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  switch (provider) {
    case 'bedrock':
      return (
        !isEnvTruthy(env.CLAUDE_CODE_SKIP_BEDROCK_AUTH) &&
        Boolean(
          env.AWS_ACCESS_KEY_ID ||
            env.AWS_SECRET_ACCESS_KEY ||
            env.AWS_SESSION_TOKEN ||
            env.AWS_BEARER_TOKEN_BEDROCK ||
            env.AWS_PROFILE ||
            env.AWS_WEB_IDENTITY_TOKEN_FILE ||
            env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI,
        )
      )
    case 'vertex':
      return (
        !isEnvTruthy(env.CLAUDE_CODE_SKIP_VERTEX_AUTH) &&
        Boolean(
          env.ANTHROPIC_VERTEX_PROJECT_ID ||
            env.GOOGLE_CLOUD_PROJECT ||
            env.GCLOUD_PROJECT ||
            env.GOOGLE_APPLICATION_CREDENTIALS,
        )
      )
    case 'foundry':
      return (
        !isEnvTruthy(env.CLAUDE_CODE_SKIP_FOUNDRY_AUTH) &&
        Boolean(
          env.ANTHROPIC_FOUNDRY_API_KEY ||
            env.ANTHROPIC_FOUNDRY_BASE_URL ||
            env.ANTHROPIC_FOUNDRY_RESOURCE ||
            env.AZURE_CLIENT_ID,
        )
      )
  }
}

export type ThirdPartyLiveProbeClient = {
  beta?: {
    messages?: {
      countTokens?: (
        body: {
          model: string
          messages: Array<{ role: 'user'; content: string }>
        },
        options?: { signal?: AbortSignal },
      ) => Promise<unknown>
      create: (
        body: {
          model: string
          max_tokens: number
          messages: Array<{ role: 'user'; content: string }>
        },
        options?: { signal?: AbortSignal },
      ) => Promise<unknown>
    }
  }
}

/**
 * Official 2.1.345 (#306): Real lightweight provider availability/config probe
 * for Bedrock, Vertex, and Foundry startup. Checks allowlist/denylist, cloud
 * region/config compatibility, catalog provider IDs, and optional live probe
 * when credentials/live probing are active (using `beta.messages.create` with
 * `max_tokens: 1` for Bedrock or clients lacking `countTokens`, and
 * `beta.messages.countTokens` otherwise).
 */
export async function probeThirdPartyModelAvailability(
  provider: 'bedrock' | 'vertex' | 'foundry',
  modelId: string,
  opts?: {
    env?: NodeJS.ProcessEnv
    liveProbe?: boolean
    timeoutMs?: number
    getClient?: (params: {
      maxRetries: number
      model: string
      source: string
    }) => Promise<ThirdPartyLiveProbeClient>
  },
): Promise<boolean> {
  const trimmed = modelId.trim()
  if (!trimmed) return false
  const env = opts?.env ?? process.env
  if (!isModelAllowed(trimmed) || isModelDenied(trimmed)) {
    return false
  }
  if (provider === 'bedrock' || provider === 'vertex') {
    const warnings = detectCloudModelConfigWarnings({
      provider,
      configuredModel: trimmed,
      env,
    })
    if (
      warnings.some(
        w =>
          w.code === 'bedrock_region_mismatch' ||
          w.code === 'vertex_region_mismatch',
      )
    ) {
      return false
    }
  }
  const catalog = getDensableModelCatalog()
  const catalogProviderIds = new Set(
    catalog.models
      .map(m => m.provider_ids[provider])
      .filter((id): id is string => typeof id === 'string' && id.length > 0),
  )
  // For Foundry, accept configured deployments or catalog IDs; for Bedrock/Vertex
  // verify provider-specific ID format or catalog membership.
  const baseId = trimmed.replace(/\[1m\]$/i, '')
  const looksValidForProvider =
    catalogProviderIds.has(baseId) ||
    (provider === 'bedrock' &&
      (baseId.includes('anthropic.claude') ||
        baseId.includes('application-inference-profile'))) ||
    (provider === 'vertex' && /^claude-/i.test(baseId)) ||
    (provider === 'foundry' && /^[A-Za-z0-9._:@/-]+$/.test(baseId))
  if (!looksValidForProvider) {
    return false
  }
  if (
    opts?.liveProbe === true &&
    (opts?.getClient !== undefined || process.env.NODE_ENV !== 'test') &&
    !isEnvTruthy(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC) &&
    hasThirdPartyLiveProbeCredentials(provider, env)
  ) {
    const timeoutMs = Math.max(
      1,
      opts.timeoutMs ?? THIRD_PARTY_LIVE_PROBE_TIMEOUT_MS,
    )
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const probePromise = (async () => {
        const client: ThirdPartyLiveProbeClient = opts?.getClient
          ? await opts.getClient({
              maxRetries: 0,
              model: trimmed,
              source: '3p_startup_probe',
            })
          : await (
              await import('../../services/api/client.js')
            ).getAnthropicClient({
              maxRetries: 0,
              model: trimmed,
              source: '3p_startup_probe',
            })
        if (
          provider === 'bedrock' ||
          typeof client.beta?.messages?.countTokens !== 'function'
        ) {
          await client.beta?.messages?.create(
            {
              model: baseId,
              max_tokens: 1,
              messages: [{ role: 'user', content: 'ping' }],
            },
            { signal: controller.signal },
          )
        } else {
          await client.beta.messages.countTokens(
            {
              model: baseId,
              messages: [{ role: 'user', content: 'ping' }],
            },
            { signal: controller.signal },
          )
        }
      })()
      // Attach rejection sink so a late-rejecting probe after timeout never
      // surfaces an unhandled rejection.
      probePromise.catch(() => {})
      const timeoutPromise = new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => {
          controller.abort()
          resolve('timeout')
        }, timeoutMs)
        timer.unref?.()
      })
      await Promise.race([probePromise, timeoutPromise])
    } catch (err) {
      const errObj = err as {
        status?: number
        $metadata?: { httpStatusCode?: number }
      } | null
      const status = errObj?.status ?? errObj?.$metadata?.httpStatusCode
      if (status === 400 || status === 403 || status === 404) {
        return false
      }
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    }
  }
  return true
}

/**
 * Official 2.1.345 (#306): Build ordered fallback candidates for a 3P provider
 * tier (seeded/configured -> catalog default -> older catalog models in same
 * family), probe them, and write `CLAUDE_CODE_3P_PROBE_WROTE_*` + stepped-down
 * default env var when the initial candidate is unusable.
 */
export async function probeAndApplyThirdPartyTierDefaults(
  provider: 'bedrock' | 'vertex' | 'foundry',
  opts?: {
    env?: NodeJS.ProcessEnv
    extraCandidatesByTier?: Partial<Record<ThirdPartyModelTier, string[]>>
    probeModel?: (modelId: string) => Promise<boolean>
    liveProbe?: boolean
    timeoutMs?: number
    getClient?: (params: {
      maxRetries: number
      model: string
      source: string
    }) => Promise<ThirdPartyLiveProbeClient>
  },
): Promise<
  Partial<Record<ThirdPartyModelTier, ThirdPartyProbeFallbackResult>>
> {
  const env = opts?.env ?? process.env
  // Official 2.1.337 `CMc`/`TMc` (`chunk-0stpmjaj.js`): skip 3P default fallback
  // probing when the host manages the provider configuration.
  if (isHostManagedProviderFlag(env)) {
    return {}
  }
  const catalog = getDensableModelCatalog()
  const probe =
    opts?.probeModel ??
    ((id: string) =>
      probeThirdPartyModelAvailability(provider, id, {
        env,
        liveProbe: opts?.liveProbe,
        timeoutMs: opts?.timeoutMs,
        getClient: opts?.getClient,
      }))
  const results: Partial<
    Record<ThirdPartyModelTier, ThirdPartyProbeFallbackResult>
  > = {}
  const tiers: readonly ThirdPartyModelTier[] = ['opus', 'sonnet', 'haiku']
  for (const tier of tiers) {
    const seededKey =
      tier === 'opus'
        ? THIRD_PARTY_PROBE_ENV_KEYS.seededOpus
        : tier === 'sonnet'
          ? THIRD_PARTY_PROBE_ENV_KEYS.seededSonnet
          : undefined
    const hostFallbackCandidates =
      provider === 'bedrock'
        ? await listBedrockFallbackCandidates(env, { tier })
        : provider === 'vertex'
          ? await listVertexFallbackCandidates(env, { tier })
          : []
    const rawCandidates: Array<string | null | undefined> = [
      ...(opts?.extraCandidatesByTier?.[tier] ?? []),
      seededKey ? env[seededKey] : undefined,
      env[TIER_TO_DEFAULT_MODEL_ENV[tier]],
      ...hostFallbackCandidates,
      ...catalog.models
        .filter(m => m.id.toLowerCase().includes(tier))
        .map(m => m.provider_ids[provider]),
    ]
    const seen = new Set<string>()
    const candidates: string[] = []
    for (const c of rawCandidates) {
      const trimmed = c?.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        candidates.push(trimmed)
      }
    }
    if (candidates.length === 0) continue
    const fallbackResult = await resolveUsable3PModelFallback({
      candidates,
      probeModel: probe,
    })
    results[tier] = fallbackResult
    if (fallbackResult.probeRefutedDocumentDefaults && fallbackResult.modelId) {
      env[TIER_TO_PROBE_WROTE_ENV[tier]] = fallbackResult.modelId
      env[TIER_TO_DEFAULT_MODEL_ENV[tier]] = fallbackResult.modelId
      logForDebugging(
        `[${provider}-probe] ${tier}: refuted (${fallbackResult.refutedModelIds.join(', ')}); stepped down to ${fallbackResult.modelId} (${TIER_TO_PROBE_WROTE_ENV[tier]})`,
      )
    }
  }
  return results
}

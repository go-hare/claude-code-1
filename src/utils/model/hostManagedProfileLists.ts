/**
 * Official 2.1.337 (`chunk-0stpmjaj.js` `AMc`/`CMc`/`TMc` + 2.1.251 #53) —
 * host-managed provider short-circuits for Bedrock/Vertex/Mantle profile list
 * functions and admin-pin reads.
 *
 * When `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` is truthy, upgrade/fallback
 * profile list queries short-circuit to `[]` and `readHostManagedAdminPin`
 * returns `undefined`. When not host-managed and the active provider matches,
 * returns catalog-backed (or caller-provided) provider model IDs.
 */
import { isEnvTruthy } from '../envUtils.js'
import { getDensableModelCatalog } from './modelCatalogCapabilities.js'
import { getAPIProvider } from './providers.js'

export type HostManagedProfileListOptions = {
  tier?: 'opus' | 'sonnet' | 'haiku'
  candidates?: readonly string[]
}

export function isHostManagedProviderFlag(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isEnvTruthy(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST)
}

function collectCatalogProviderIds(
  provider: 'bedrock' | 'vertex' | 'mantle',
  opts?: HostManagedProfileListOptions,
): string[] {
  if (opts?.candidates !== undefined) {
    return [...opts.candidates]
  }
  const catalog = getDensableModelCatalog()
  const seen = new Set<string>()
  const out: string[] = []
  for (const model of catalog.models) {
    if (opts?.tier && !model.id.toLowerCase().includes(opts.tier)) {
      continue
    }
    const providerId =
      provider === 'mantle'
        ? (model.provider_ids.mantle ?? model.provider_ids.bedrock)
        : model.provider_ids[provider]
    if (
      typeof providerId === 'string' &&
      providerId.length > 0 &&
      !seen.has(providerId)
    ) {
      seen.add(providerId)
      out.push(providerId)
    }
  }
  return out
}

/** Official AMc / densable S — bedrock upgrade list. */
export async function listBedrockUpgradeCandidates(
  env: NodeJS.ProcessEnv = process.env,
  opts?: HostManagedProfileListOptions,
): Promise<string[]> {
  if (getAPIProvider() !== 'bedrock') return []
  if (isHostManagedProviderFlag(env)) return []
  return collectCatalogProviderIds('bedrock', opts)
}

/** Official CMc / densable F — bedrock fallback list. */
export async function listBedrockFallbackCandidates(
  env: NodeJS.ProcessEnv = process.env,
  opts?: HostManagedProfileListOptions,
): Promise<string[]> {
  if (getAPIProvider() !== 'bedrock') return []
  if (isHostManagedProviderFlag(env)) return []
  return collectCatalogProviderIds('bedrock', opts)
}

/** densable R — vertex upgrade list. */
export async function listVertexUpgradeCandidates(
  env: NodeJS.ProcessEnv = process.env,
  opts?: HostManagedProfileListOptions,
): Promise<string[]> {
  if (getAPIProvider() !== 'vertex') return []
  if (isHostManagedProviderFlag(env)) return []
  return collectCatalogProviderIds('vertex', opts)
}

/** densable U — vertex fallback list. */
export async function listVertexFallbackCandidates(
  env: NodeJS.ProcessEnv = process.env,
  opts?: HostManagedProfileListOptions,
): Promise<string[]> {
  if (getAPIProvider() !== 'vertex') return []
  if (isHostManagedProviderFlag(env)) return []
  return collectCatalogProviderIds('vertex', opts)
}

/** densable B — mantle default/fallback list. */
export async function listMantleFallbackCandidates(
  env: NodeJS.ProcessEnv = process.env,
  opts?: HostManagedProfileListOptions,
): Promise<string[]> {
  if (getAPIProvider() !== 'mantle') return []
  if (isHostManagedProviderFlag(env)) return []
  return collectCatalogProviderIds('mantle', opts)
}

/**
 * densable zje — host flag returns undefined, not [].
 * Empty / blank raw values are also undefined.
 */
export function readHostManagedAdminPin(
  raw: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  if (isHostManagedProviderFlag(env)) return undefined
  return trimmed
}

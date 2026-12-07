import { createHash } from 'node:crypto'
import axios from 'axios'
import memoize from 'lodash-es/memoize.js'
import { getOauthConfig } from 'src/constants/oauth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { getClaudeAIOAuthTokens } from 'src/utils/auth.js'
import { getGlobalConfig, saveGlobalConfig } from 'src/utils/config.js'
import { logForDebugging } from 'src/utils/debug.js'
import { isEnvDefinedFalsy } from 'src/utils/envUtils.js'
import { HostSlot, getBootstrapSessionHost } from 'src/utils/sessionRoot.js'
import { clearMcpAuthCache } from './authCache.js'
import { claudeAiMcpInitProjectionHeaders } from './claudeAiProxyStateless.js'
import { normalizeNameForMCP } from './normalization.js'
import type { ScopedMcpServerConfig } from './types.js'

type ClaudeAIMcpServerTool = {
  name: string
  /** Official org/admin ceiling: allow | ask | blocked */
  effective_max_permission?: string
}

type ClaudeAIMcpServer = {
  type: 'mcp_server'
  id: string
  display_name: string
  url: string
  created_at: string
  icon_url?: string
  tools?: ClaudeAIMcpServerTool[]
  stateless?: boolean
  cached_init_response?: Record<string, unknown> | null
  discover_support?: 'legacy' | 'supported'
  cached_discover_response?: Record<string, unknown> | null
  /** densable: whether the connector is connected/authorized in claude.ai */
  eligible?: boolean
  eligibility_reason?: string
  /** densable 2.1.243 #7: org manages this connector's authentication */
  enterprise_managed?: boolean
}

function createHostCacheProxy<C extends object>(getTarget: () => C): C {
  const proxy: C = new Proxy(new Map() as unknown as C, {
    get(_dummy, prop) {
      const target = getTarget()
      const value: unknown = Reflect.get(target, prop, target)
      if (typeof value === 'function') {
        const fn = value as (this: C, ...args: unknown[]) => unknown
        return (...args: unknown[]) => {
          const result = fn.apply(target, args)
          return result === target ? proxy : result
        }
      }
      return value
    },
    set(_dummy, prop, value) {
      const target = getTarget()
      return Reflect.set(target, prop, value, target)
    },
    has(_dummy, prop) {
      return Reflect.has(getTarget(), prop)
    },
    ownKeys() {
      return Reflect.ownKeys(getTarget())
    },
    getOwnPropertyDescriptor(_dummy, prop) {
      const desc = Object.getOwnPropertyDescriptor(getTarget(), prop)
      if (!desc) return undefined
      return { ...desc, configurable: true }
    },
  })
  return proxy
}

function createFetchClaudeAiMcpConfigsMemo() {
  const fn = memoize(fetchClaudeAIMcpConfigsIfEligibleImpl)
  fn.cache = new Map() as unknown as typeof fn.cache
  return fn
}

export type ClaudeAiConnectorListStatus =
  | 'idle'
  | 'settled'
  | 'fetch_failed'
  | 'ineligible'

type HostClaudeAiMcpState = {
  sessionClaudeAiMcpConnected: Set<string>
  fetchConfigsMemo: ReturnType<typeof createFetchClaudeAiMcpConfigsMemo>
  connectorListStatus: ClaudeAiConnectorListStatus
}

const hostClaudeAiMcpSlot = new HostSlot<HostClaudeAiMcpState>(() => ({
  sessionClaudeAiMcpConnected: new Set<string>(),
  fetchConfigsMemo: createFetchClaudeAiMcpConfigsMemo(),
  connectorListStatus: 'idle',
}))

export function getClaudeAiConnectorListStatus(): ClaudeAiConnectorListStatus {
  return getHostClaudeAiMcpState().connectorListStatus
}

function setConnectorListStatus(status: ClaudeAiConnectorListStatus): void {
  getHostClaudeAiMcpState().connectorListStatus = status
}

export type ClaudeAiConnectorDirectoryMatch = {
  id: string
  slug?: string
  name: string
  url: string
  connectUrl: string
}

const DIRECTORY_SLUG_RE = /^[A-Za-z0-9._-]+$/

/**
 * Official `OGn(url)` (`chunk-nabrdj4y.js`): normalize URL by stripping query
 * string, hash, and trailing slash before SHA-256 hashing for directory lookup.
 */
export function normalizeUrlForDirectoryHash(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    parsed.search = ''
    parsed.hash = ''
    parsed.pathname = parsed.pathname.replace(/\/$/, '') || '/'
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return rawUrl.replace(/\/$/, '')
  }
}

/**
 * Official 2.1.335 (#1, `chunk-4emvr1d8.js@622619` `r0a`):
 * Build the claude.ai directory connector handoff URL (`?needed=<slug_or_id>&return=terminal`).
 */
export function buildDirectoryConnectorHandoffUrl(
  slugOrId: string,
  baseOrigin?: string,
): string {
  const origin =
    baseOrigin || getOauthConfig().CLAUDE_AI_ORIGIN || 'https://claude.ai'
  const params = new URLSearchParams({
    needed: slugOrId,
    return: 'terminal',
  })
  return `${origin}/customize/connectors?${params}`
}

/** Official 2.1.335 (#1, `chunk-ebt0ws25.js` `Ye` / `xe`): trusted directory tiers & 1 MiB response cap. */
const DIRECTORY_VERIFIED_TIERS = new Set(['anthropic', 'partner'])
const DIRECTORY_MAX_CONTENT_LENGTH = 1048576

/**
 * Official 2.1.335 (#1, `chunk-ebt0ws25.js` `Ae(url)`): best-effort unauthenticated
 * lookup of a connector URL hash in `/api/directory/servers` (`url_hash=<sha256>`,
 * `visibility=...`, NO Bearer token, NO plaintext URL leak).
 */
export async function lookupClaudeAiConnectorDirectory(
  url: string,
  opts?: { visibility?: readonly string[] },
): Promise<ClaudeAiConnectorDirectoryMatch | undefined> {
  const visibility = opts?.visibility ?? ['public']
  if (visibility.length === 0) return undefined
  const oauthConfig = getOauthConfig()
  const baseOrigin = oauthConfig.CLAUDE_AI_ORIGIN || 'https://claude.ai'
  const normalizedTarget = normalizeUrlForDirectoryHash(url)
  const urlHash = createHash('sha256').update(normalizedTarget).digest('hex')
  const query = new URLSearchParams({
    url_hash: urlHash,
    visibility: visibility.join(','),
  })
  try {
    const resp = await axios.get<{
      servers?: Array<{
        id?: string
        slug?: string
        name?: string
        display_name?: string
        verified_tier?: string | null
        remote?: { url?: string } | null
      }>
    }>(`${baseOrigin}/api/directory/servers?${query}`, {
      timeout: FETCH_TIMEOUT_MS,
      maxContentLength: DIRECTORY_MAX_CONTENT_LENGTH,
      maxRedirects: 0,
      validateStatus: () => true,
    })
    if (resp.status < 200 || resp.status >= 300) {
      return undefined
    }
    const servers = Array.isArray(resp.data?.servers) ? resp.data.servers : []
    if (servers.length !== 1) {
      return undefined
    }
    const item = servers[0]
    if (!item) return undefined
    const slugOrId = [item.slug, item.id].find(
      (v): v is string => typeof v === 'string' && DIRECTORY_SLUG_RE.test(v),
    )
    const name = item.name || item.display_name
    const remoteUrl = item.remote?.url
    if (
      !slugOrId ||
      !name ||
      typeof item.verified_tier !== 'string' ||
      !DIRECTORY_VERIFIED_TIERS.has(item.verified_tier) ||
      typeof remoteUrl !== 'string' ||
      normalizeUrlForDirectoryHash(remoteUrl) !== normalizedTarget
    ) {
      return undefined
    }
    return {
      id: item.id ?? slugOrId,
      ...(typeof item.slug === 'string' ? { slug: item.slug } : {}),
      name,
      url: remoteUrl,
      connectUrl: buildDirectoryConnectorHandoffUrl(slugOrId, baseOrigin),
    }
  } catch {
    return undefined
  }
}

function getHostClaudeAiMcpState(): HostClaudeAiMcpState {
  return hostClaudeAiMcpSlot.of(getBootstrapSessionHost())
}

/**
 * Official Kdg: map claude.ai connector tools → toolPermissions.
 * Invalid values fall back to "blocked" (fail closed).
 */
export function toolPermissionsFromClaudeAiTools(
  tools: ClaudeAIMcpServerTool[] | undefined,
): Record<string, 'allow' | 'ask' | 'blocked'> | undefined {
  if (!tools?.length) return undefined
  // Null-proto: tool names may be Object.prototype keys (`constructor`).
  const out = Object.create(null) as Record<string, 'allow' | 'ask' | 'blocked'>
  for (const t of tools) {
    if (t.effective_max_permission === undefined) continue
    if (
      t.effective_max_permission === 'allow' ||
      t.effective_max_permission === 'ask' ||
      t.effective_max_permission === 'blocked'
    ) {
      out[t.name] = t.effective_max_permission
    } else {
      out[t.name] = 'blocked'
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

type ClaudeAIMcpServersResponse = {
  data: ClaudeAIMcpServer[]
  has_more: boolean
  next_page: string | null
}

const FETCH_TIMEOUT_MS = 5000
const MCP_SERVERS_BETA_HEADER = 'mcp-servers-2025-12-04'

/**
 * Fetches MCP server configurations from Claude.ai org configs.
 * These servers are managed by the organization via Claude.ai.
 *
 * Results are memoized for the session lifetime (fetch once per CLI session).
 */
async function fetchClaudeAIMcpConfigsIfEligibleImpl(): Promise<
  Record<string, ScopedMcpServerConfig>
> {
  try {
    if (isEnvDefinedFalsy(process.env.ENABLE_CLAUDEAI_MCP_SERVERS)) {
      logForDebugging('[claudeai-mcp] Disabled via env var')
      setConnectorListStatus('ineligible')
      logEvent('tengu_claudeai_mcp_eligibility', {
        state:
          'disabled_env_var' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return {}
    }

    // Official Ryt densable — any settings source disableClaudeAiConnectors.
    try {
      const { getSettingsForSource } = await import(
        '../../utils/settings/settings.js'
      )
      const { SETTING_SOURCES } = await import(
        '../../utils/settings/constants.js'
      )
      const { isClaudeAiConnectorsDisabledBySources } = await import(
        '../../utils/residualFinalEnvGates.js'
      )
      const disabled = isClaudeAiConnectorsDisabledBySources(
        SETTING_SOURCES.map(
          source => getSettingsForSource(source)?.disableClaudeAiConnectors,
        ),
      )
      if (disabled) {
        logForDebugging(
          '[claudeai-mcp] Disabled via disableClaudeAiConnectors setting',
        )
        setConnectorListStatus('ineligible')
        logEvent('tengu_claudeai_mcp_eligibility', {
          state:
            'disabled_setting' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        return {}
      }
    } catch {
      // Settings optional — fall through to fetch.
    }

    const tokens = getClaudeAIOAuthTokens()
    if (!tokens?.accessToken) {
      logForDebugging('[claudeai-mcp] No access token')
      setConnectorListStatus('ineligible')
      logEvent('tengu_claudeai_mcp_eligibility', {
        state:
          'no_oauth_token' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return {}
    }

    // Check for user:mcp_servers scope directly instead of isClaudeAISubscriber().
    // In non-interactive mode, isClaudeAISubscriber() returns false when ANTHROPIC_API_KEY
    // is set (even with valid OAuth tokens) because preferThirdPartyAuthentication() causes
    // isAnthropicAuthEnabled() to return false. Checking the scope directly allows users
    // with both API keys and OAuth tokens to access claude.ai MCPs in print mode.
    if (!tokens.scopes?.includes('user:mcp_servers')) {
      logForDebugging(
        `[claudeai-mcp] Missing user:mcp_servers scope (scopes=${tokens.scopes?.join(',') || 'none'})`,
      )
      setConnectorListStatus('ineligible')
      logEvent('tengu_claudeai_mcp_eligibility', {
        state:
          'missing_scope' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return {}
    }

    const baseUrl = getOauthConfig().BASE_API_URL
    const url = `${baseUrl}/v1/mcp_servers?limit=1000`

    logForDebugging(`[claudeai-mcp] Fetching from ${url}`)

    const response = await axios.get<ClaudeAIMcpServersResponse>(url, {
      headers: {
        Authorization: `Bearer ${tokens.accessToken}`,
        'Content-Type': 'application/json',
        'anthropic-beta': MCP_SERVERS_BETA_HEADER,
        'anthropic-version': '2023-06-01',
        ...claudeAiMcpInitProjectionHeaders(),
      },
      timeout: FETCH_TIMEOUT_MS,
    })

    const configs: Record<string, ScopedMcpServerConfig> = {}
    // Track used normalized names to detect collisions and assign (2), (3), etc. suffixes.
    // We check the final normalized name (including suffix) to handle edge cases where
    // a suffixed name collides with another server's base name (e.g., "Example Server 2"
    // colliding with "Example Server! (2)" which both normalize to claude_ai_Example_Server_2).
    const usedNormalizedNames = new Set<string>()

    for (const server of response.data.data) {
      const baseName = `claude.ai ${server.display_name}`

      // Try without suffix first, then increment until we find an unused normalized name
      let finalName = baseName
      let finalNormalized = normalizeNameForMCP(finalName)
      let count = 1
      while (usedNormalizedNames.has(finalNormalized)) {
        count++
        finalName = `${baseName} (${count})`
        finalNormalized = normalizeNameForMCP(finalName)
      }
      usedNormalizedNames.add(finalNormalized)

      const toolPermissions = toolPermissionsFromClaudeAiTools(server.tools)
      configs[finalName] = {
        type: 'claudeai-proxy',
        url: server.url,
        id: server.id,
        displayName: server.display_name,
        iconUrl: server.icon_url,
        scope: 'claudeai',
        ...(toolPermissions ? { toolPermissions } : {}),
        ...(server.stateless !== undefined
          ? { stateless: server.stateless }
          : {}),
        ...(server.cached_init_response !== undefined
          ? { cachedInitResponse: server.cached_init_response }
          : {}),
        ...(server.discover_support !== undefined
          ? { discoverSupport: server.discover_support }
          : {}),
        ...(server.cached_discover_response !== undefined
          ? { cachedDiscoverResponse: server.cached_discover_response }
          : {}),
        // densable: plumb eligible / eligibility_reason for DYo filter
        ...(server.eligible !== undefined ? { eligible: server.eligible } : {}),
        ...(server.eligibility_reason !== undefined
          ? { ineligibleReason: server.eligibility_reason }
          : {}),
        ...(server.enterprise_managed !== undefined
          ? { enterpriseManaged: server.enterprise_managed }
          : {}),
      }
    }

    logForDebugging(
      `[claudeai-mcp] Fetched ${Object.keys(configs).length} servers`,
    )
    setConnectorListStatus('settled')
    logEvent('tengu_claudeai_mcp_eligibility', {
      state:
        'eligible' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    return configs
  } catch {
    logForDebugging(`[claudeai-mcp] Fetch failed`)
    setConnectorListStatus('fetch_failed')
    return {}
  }
}

export const fetchClaudeAIMcpConfigsIfEligible: ReturnType<
  typeof createFetchClaudeAiMcpConfigsMemo
> = Object.assign(
  (): Promise<Record<string, ScopedMcpServerConfig>> =>
    getHostClaudeAiMcpState().fetchConfigsMemo(),
  {
    cache: createHostCacheProxy(
      () => getHostClaudeAiMcpState().fetchConfigsMemo.cache,
    ),
  },
)

/**
 * Clears the memoized cache for fetchClaudeAIMcpConfigsIfEligible.
 * Call this after login so the next fetch will use the new auth tokens.
 */
export function clearClaudeAIMcpConfigsCache(): void {
  fetchClaudeAIMcpConfigsIfEligible.cache.clear?.()
  getHostClaudeAiMcpState().connectorListStatus = 'idle'
  // Also clear the auth cache so freshly-authorized servers get re-connected
  clearMcpAuthCache()
}

/**
 * densable `Wsr` — record that a claude.ai connector successfully connected.
 * Idempotent. Updates densable `Pgs` (session) + persisted ever-connected.
 *
 * Gates the "N connectors unavailable/need auth" startup notifications: a
 * connector that was working yesterday and is now failed is a state change
 * worth surfacing; an org-configured connector that's been needs-auth since
 * it showed up is one the user has demonstrably ignored.
 */
export function markClaudeAiMcpConnected(name: string): void {
  getHostClaudeAiMcpState().sessionClaudeAiMcpConnected.add(name)
  saveGlobalConfig(current => {
    const seen = current.claudeAiMcpEverConnected ?? []
    if (seen.includes(name)) return current
    return { ...current, claudeAiMcpEverConnected: [...seen, name] }
  })
}

/** densable `Vsr` — persisted ever-connected list. */
export function hasClaudeAiMcpEverConnected(name: string): boolean {
  return (getGlobalConfig().claudeAiMcpEverConnected ?? []).includes(name)
}

/** densable `Gsr` — connected successfully this session host. */
export function hasClaudeAiMcpSessionConnected(name: string): boolean {
  return getHostClaudeAiMcpState().sessionClaudeAiMcpConnected.has(name)
}

/** densable `$9u` — clear session set (tests / logout). */
export function clearClaudeAiMcpSessionConnected(): void {
  getHostClaudeAiMcpState().sessionClaudeAiMcpConnected.clear()
}

export const CLAUDE_AI_CONNECTOR_CAPABILITY = 'anthropic/claudeAiConnector'
export const CLAUDEAI_CONNECTORS_DISABLED_ERROR_CODE =
  'CLAUDEAI_CONNECTORS_DISABLED'

/**
 * Official `Iri` — whether managed policy settings set `disableClaudeAiConnectors`.
 */
export function isManagedDisableClaudeAiConnectorsSet(): boolean {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { getSettingsForSource } = require('../../utils/settings/settings.js')
  return (
    getSettingsForSource('policySettings')?.disableClaudeAiConnectors === true
  )
}

function isDesktopConnectorsDisabled(): boolean {
  return (
    process.env.CLAUDE_CODE_ENTRYPOINT === 'claude-desktop' &&
    isManagedDisableClaudeAiConnectorsSet()
  )
}

/**
 * Official `Igs` — true when a claude-desktop SDK server advertises
 * `capabilities.experimental['anthropic/claudeAiConnector'].showsConnectorsOff === true`
 * while managed `disableClaudeAiConnectors` is set.
 */
export function isSdkServerWithConnectorsOff(
  config: { type?: string },
  capabilities?: { experimental?: Record<string, unknown> },
): boolean {
  const ext = capabilities?.experimental?.[CLAUDE_AI_CONNECTOR_CAPABILITY]
  return (
    config.type === 'sdk' &&
    typeof ext === 'object' &&
    ext !== null &&
    'showsConnectorsOff' in ext &&
    (ext as { showsConnectorsOff?: unknown }).showsConnectorsOff === true &&
    isDesktopConnectorsDisabled()
  )
}

/**
 * Official `Kbr` — classify whether a server was left out due to
 * `disableClaudeAiConnectors` in claude-desktop.
 */
export function classifyConnectorsOffServer(server: {
  name: string
  config: { type?: string }
  errorCode?: string
  capabilities?: { experimental?: Record<string, unknown> }
}): 'left_out' | 'kept' | 'unreadable' {
  try {
    const leftOut =
      server.errorCode === CLAUDEAI_CONNECTORS_DISABLED_ERROR_CODE
        ? isDesktopConnectorsDisabled()
        : isSdkServerWithConnectorsOff(server.config, server.capabilities)
    return leftOut ? 'left_out' : 'kept'
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    logForDebugging(
      `MCP server "${server.name}": could not read disableClaudeAiConnectors from the managed sources: ${msg}`,
      { level: 'warn' },
    )
    return 'unreadable'
  }
}

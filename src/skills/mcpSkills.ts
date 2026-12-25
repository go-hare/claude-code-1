import { LRUCache } from 'lru-cache'
import { getIsNonInteractiveSession } from '../bootstrap/state.js'
import type { Command } from '../commands.js'
import { normalizeNameForMCP } from '../services/mcp/normalization.js'
import type { MCPServerConnection } from '../services/mcp/types.js'
import { errorMessage } from '../utils/errors.js'
import { parseFrontmatter } from '../utils/frontmatterParser.js'
import { logMCPDebug, logMCPError } from '../utils/log.js'
import { type APIProvider, getAPIProvider } from '../utils/model/providers.js'
import { recursivelySanitizeUnicode } from '../utils/sanitization.js'
import { getBootstrapSessionHost, HostSlot } from '../utils/sessionHost.js'
import { getSettingsForSource } from '../utils/settings/settings.js'
import { getMCPSkillBuilders } from './mcpSkillBuilders.js'

const SKILL_URI_PREFIX = 'skill://'
const MCP_FETCH_CACHE_SIZE = 20

/**
 * Official 2.1.347 (#519) & 2.1.353 (#147): Skills from MCP servers are GA by
 * default on first-party Anthropic, and enabled on Bedrock, Vertex, Foundry,
 * and other third-party clouds (not in `claude -p` / non-interactive mode) when
 * `disableDirectMcpSkills` is explicitly `false` in managed (`policySettings`)
 * settings. Setting `disableDirectMcpSkills: true` in managed settings turns
 * them off everywhere.
 */
export function isMcpSkillsEnabled(options?: {
  provider?: APIProvider
  isNonInteractive?: boolean
  managedDisableDirectMcpSkills?: boolean
}): boolean {
  const managedDisable =
    options && 'managedDisableDirectMcpSkills' in options
      ? options.managedDisableDirectMcpSkills
      : getSettingsForSource('policySettings')?.disableDirectMcpSkills
  if (managedDisable === true) {
    return false
  }
  const provider = options?.provider ?? getAPIProvider()
  if (provider === 'firstParty') {
    return true
  }
  const isNonInteractive =
    options?.isNonInteractive ?? getIsNonInteractiveSession()
  if (isNonInteractive) {
    return false
  }
  return managedDisable === false
}

export type McpSkillsCache = {
  get: (key: string) => Promise<Command[]> | undefined
  set: (key: string, value: Promise<Command[]>) => McpSkillsCache
  has: (key: string) => boolean
  delete: (key: string) => boolean
  clear: () => void
  readonly size: number
  keys: () => IterableIterator<string>
  values: () => IterableIterator<Promise<Command[]>>
  entries: () => IterableIterator<[string, Promise<Command[]>]>
  [Symbol.iterator]: () => IterableIterator<[string, Promise<Command[]>]>
}

type HostMcpSkillsBackingCache = {
  get: (key: string) => Promise<Command[]> | undefined
  peek?: (key: string) => Promise<Command[]> | undefined
  set: (key: string, value: Promise<Command[]>) => unknown
  has: (key: string) => boolean
  delete: (key: string) => boolean
  clear: () => void
  readonly size: number
  keys: () => IterableIterator<string>
  values: () => IterableIterator<Promise<Command[]>>
  entries: () => IterableIterator<[string, Promise<Command[]>]>
  [Symbol.iterator]: () => IterableIterator<[string, Promise<Command[]>]>
}

type HostMcpSkillsState = {
  cache: HostMcpSkillsBackingCache
  /** Official 2.1.337 #355: retain last successfully loaded skills per server on 429/transient errors. */
  lastGoodSkills: Map<string, Command[]>
}

const mcpSkillsHostSlot = new HostSlot<HostMcpSkillsState>(() => ({
  cache: new LRUCache<string, Promise<Command[]>>({
    max: MCP_FETCH_CACHE_SIZE,
  }),
  lastGoodSkills: new Map(),
}))

function getHostMcpSkillsState(): HostMcpSkillsState {
  return mcpSkillsHostSlot.of(getBootstrapSessionHost())
}

function getHostMcpSkillsCache(): HostMcpSkillsBackingCache {
  return getHostMcpSkillsState().cache
}

const MCP_SKILLS_TRANSIENT_ERROR_CODES = new Set<string | number>([
  429,
  -32603,
  -32001,
  -32000,
  'REQUEST_TIMEOUT',
  'CONNECTION_CLOSED',
])

/**
 * Official 2.1.337 #355 (`chunk-6xr59sr7.js@4027`):
 * Detect HTTP 429 rate-limiting or transient MCP RPC errors so a second
 * startup request failing with 429 does not wipe previously fetched skills.
 */
export function isRateLimitOrTransientMcpSkillsError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const rec = error as {
      status?: unknown
      statusCode?: unknown
      code?: unknown
      response?: { status?: unknown }
    }
    for (const candidate of [
      rec.status,
      rec.statusCode,
      rec.code,
      rec.response?.status,
    ]) {
      if (
        (typeof candidate === 'number' || typeof candidate === 'string') &&
        MCP_SKILLS_TRANSIENT_ERROR_CODES.has(candidate)
      ) {
        return true
      }
    }
  }
  const msg = errorMessage(error).toLowerCase()
  return (
    msg.includes('429') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('request_timeout') ||
    msg.includes('connection_closed')
  )
}

/**
 * Official 2.1.337 #355 (`chunk-5yzcb73j.js@172977` `invalidateMcpSkillsExcept`):
 * Evict cached MCP skills only for servers that are no longer connected.
 */
export function invalidateMcpSkillsExcept(
  connectedServerNames: ReadonlySet<string>,
): void {
  const state = getHostMcpSkillsState()
  for (const key of [...state.cache.keys()]) {
    if (!connectedServerNames.has(key)) {
      state.cache.delete(key)
    }
  }
  for (const key of [...state.lastGoodSkills.keys()]) {
    if (!connectedServerNames.has(key)) {
      state.lastGoodSkills.delete(key)
    }
  }
}

const mcpSkillsCacheProxy: McpSkillsCache = {
  get(key: string): Promise<Command[]> | undefined {
    const cache = getHostMcpSkillsCache()
    return typeof cache.peek === 'function' ? cache.peek(key) : cache.get(key)
  },
  set(key: string, value: Promise<Command[]>): McpSkillsCache {
    getHostMcpSkillsCache().set(key, value)
    return mcpSkillsCacheProxy
  },
  has(key: string): boolean {
    return getHostMcpSkillsCache().has(key)
  },
  delete(key: string): boolean {
    return getHostMcpSkillsCache().delete(key)
  },
  clear(): void {
    invalidateMcpSkillsExcept(new Set())
  },
  get size(): number {
    return getHostMcpSkillsCache().size
  },
  keys(): IterableIterator<string> {
    return getHostMcpSkillsCache().keys()
  },
  values(): IterableIterator<Promise<Command[]>> {
    return getHostMcpSkillsCache().values()
  },
  entries(): IterableIterator<[string, Promise<Command[]>]> {
    return getHostMcpSkillsCache().entries()
  },
  [Symbol.iterator](): IterableIterator<[string, Promise<Command[]>]> {
    return getHostMcpSkillsCache()[Symbol.iterator]()
  },
}

async function fetchMcpSkillsForClientImpl(
  client: MCPServerConnection,
  signal: AbortSignal | undefined,
  cache: HostMcpSkillsBackingCache,
): Promise<Command[]> {
  if (!isMcpSkillsEnabled()) {
    return []
  }
  if (client.type !== 'connected') {
    getHostMcpSkillsState().lastGoodSkills.delete(client.name)
    return []
  }
  if (signal?.aborted) {
    cache.delete(client.name)
    return []
  }

  const requestOptions = signal ? { signal } : undefined

  try {
    if (!client.capabilities?.resources) {
      return []
    }

    // List all resources and filter to skill:// URIs
    // v2 Client exposes typed listResources/readResource (no ResultSchema arg)
    const result = await client.client.listResources(undefined, requestOptions)

    if (!result.resources) return []

    const skillResources = result.resources.filter((r: { uri: string }) =>
      r.uri.startsWith(SKILL_URI_PREFIX),
    )

    if (skillResources.length === 0) return []

    logMCPDebug(client.name, `Found ${skillResources.length} skill resource(s)`)

    const { createSkillCommand, parseSkillFrontmatterFields } =
      getMCPSkillBuilders()

    const commands: Command[] = []

    for (const resource of skillResources) {
      if (signal?.aborted) {
        cache.delete(client.name)
        return []
      }
      try {
        // Read the skill resource content
        const readResult = await client.client.readResource(
          {
            uri: resource.uri,
          },
          requestOptions,
        )

        // Extract text content from the resource
        const textContent = readResult.contents
          ?.map(c => ('text' in c ? c.text : undefined))
          .filter((t): t is string => typeof t === 'string' && t.length > 0)
          .join('\n')

        if (!textContent) {
          logMCPDebug(
            client.name,
            `Skill resource ${resource.uri} returned no text content, skipping`,
          )
          continue
        }

        const sanitizedContent = recursivelySanitizeUnicode(textContent)

        // Parse the markdown frontmatter
        const { frontmatter, content: markdownContent } =
          parseFrontmatter(sanitizedContent)

        // Official 2.1.332 (#1): MCP skills show as `server:skill` in the `/` menu
        // while other skills keep their names. Keep the canonical `mcp__server__skill`
        // name for legacy `skill://` resource compatibility while surfacing `server:skill`
        // via `displayName` (`userFacingName()`) and `aliases` so `/` menu and `/server:skill`
        // dispatch use `server:skill`.
        const rawName = resource.uri.slice(SKILL_URI_PREFIX.length)
        const normalizedServer = normalizeNameForMCP(client.name)
        const colonDisplayName = formatMcpSkillMenuName(client.name, rawName)
        const skillName = `mcp__${normalizedServer}__${rawName}`

        const parsed = parseSkillFrontmatterFields(
          frontmatter,
          markdownContent,
          colonDisplayName,
        )

        const cmd = createSkillCommand({
          ...parsed,
          skillName,
          displayName: colonDisplayName,
          markdownContent,
          source: 'mcp',
          loadedFrom: 'mcp',
          baseDir: undefined,
          paths: undefined,
        })
        const existingAliases = cmd.aliases ?? []
        if (!existingAliases.includes(colonDisplayName)) {
          cmd.aliases = [...existingAliases, colonDisplayName]
        }
        commands.push(cmd)
      } catch (error) {
        logMCPError(
          client.name,
          `Failed to load skill resource ${resource.uri}: ${errorMessage(error)}`,
        )
      }
    }

    logMCPDebug(
      client.name,
      `Loaded ${commands.length} skill(s) from resources`,
    )

    getHostMcpSkillsState().lastGoodSkills.set(client.name, commands)
    return commands
  } catch (error) {
    if (signal?.aborted) {
      cache.delete(client.name)
      return []
    }
    const previous = getHostMcpSkillsState().lastGoodSkills.get(client.name)
    if (isRateLimitOrTransientMcpSkillsError(error)) {
      // Official 2.1.337 #355: evict failed promise so a later refresh can retry,
      // while returning previously fetched skills so rate-limiting never drops them.
      cache.delete(client.name)
      if (previous && previous.length > 0) {
        logMCPDebug(
          client.name,
          `Rate-limited/transient error fetching skills (${errorMessage(error)}); keeping ${previous.length} cached skill(s)`,
        )
        return previous
      }
    }
    logMCPError(
      client.name,
      `Failed to fetch skill resources: ${errorMessage(error)}`,
    )
    return []
  }
}

type FetchMcpSkillsFn = {
  (client: MCPServerConnection, signal?: AbortSignal): Promise<Command[]>
  cache: McpSkillsCache
}

const fetchMcpSkillsForClientFn = (
  client: MCPServerConnection,
  signal?: AbortSignal,
): Promise<Command[]> => {
  const cache = getHostMcpSkillsCache()
  const key = client.name
  const cached = cache.get(key)
  if (cached !== undefined) {
    return cached
  }
  if (signal?.aborted) {
    return Promise.resolve([])
  }
  const promise = fetchMcpSkillsForClientImpl(client, signal, cache)
  cache.set(key, promise)
  return promise
}

Object.defineProperty(fetchMcpSkillsForClientFn, 'cache', {
  configurable: true,
  enumerable: true,
  get(): McpSkillsCache {
    return mcpSkillsCacheProxy
  },
  set(next: HostMcpSkillsBackingCache): void {
    if (next === mcpSkillsCacheProxy) return
    mcpSkillsHostSlot.of(getBootstrapSessionHost()).cache = next
  },
})

/**
 * Discovers skills exposed as `skill://` resources by an MCP server.
 *
 * Each matching resource is read, its markdown content is parsed for
 * frontmatter, and the result is converted into a Command that the skill
 * system can index and invoke just like a local `.md` skill file.
 *
 * Memoized per SessionHost by server name via a HostSlot-scoped LRU cache so
 * repeated calls within a connection lifecycle return the cached result and
 * concurrent hosts never share or evict each other's skill caches.
 * Callers invalidate via `.cache.delete(name)`.
 */
/**
 * Official 2.1.332 (#1): format an MCP server skill name as `server:skill`
 * for the `/` slash menu (other skills keep their names).
 */
export function formatMcpSkillMenuName(
  serverName: string,
  skillName: string,
): string {
  return `${normalizeNameForMCP(serverName)}:${skillName}`
}

export const fetchMcpSkillsForClient: FetchMcpSkillsFn =
  fetchMcpSkillsForClientFn as unknown as FetchMcpSkillsFn

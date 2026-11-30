import { mkdir, readFile, unlink, writeFile } from 'fs/promises'
import { dirname, join } from 'path'
import { getClaudeConfigHomeDir } from '../../utils/envUtils.js'
import { HostSlot, getBootstrapSessionHost } from '../../utils/sessionRoot.js'
import { jsonParse, jsonStringify } from '../../utils/slowOperations.js'

const MCP_AUTH_CACHE_TTL_MS = 15 * 60 * 1000 // 15 min

type McpAuthCacheData = Record<string, { timestamp: number }>

function getMcpAuthCachePath(): string {
  return join(getClaudeConfigHomeDir(), 'mcp-needs-auth-cache.json')
}

type HostMcpAuthCacheState = {
  // Memoized so N concurrent isMcpAuthCached() calls during batched connection
  // share a single file read instead of N reads of the same file. Invalidated
  // on write (setMcpAuthCacheEntry) and clear (clearMcpAuthCache). Not using
  // lodash memoize because we need to null out the cache, not delete by key.
  authCachePromise: Promise<McpAuthCacheData> | null
  // Serialize cache writes through a promise chain to prevent concurrent
  // read-modify-write races when multiple servers return 401 in the same batch
  writeChain: Promise<void>
}

const hostMcpAuthCacheSlot = new HostSlot<HostMcpAuthCacheState>(() => ({
  authCachePromise: null,
  writeChain: Promise.resolve(),
}))

function getHostMcpAuthCacheState(): HostMcpAuthCacheState {
  return hostMcpAuthCacheSlot.of(getBootstrapSessionHost())
}

function getMcpAuthCache(
  state: HostMcpAuthCacheState = getHostMcpAuthCacheState(),
): Promise<McpAuthCacheData> {
  if (!state.authCachePromise) {
    state.authCachePromise = readFile(getMcpAuthCachePath(), 'utf-8')
      .then(data => jsonParse(data) as McpAuthCacheData)
      .catch(() => ({}))
  }
  return state.authCachePromise
}

export async function isMcpAuthCached(serverId: string): Promise<boolean> {
  const cache = await getMcpAuthCache()
  const entry = cache[serverId]
  if (!entry) {
    return false
  }
  return Date.now() - entry.timestamp < MCP_AUTH_CACHE_TTL_MS
}

export function setMcpAuthCacheEntry(serverId: string): void {
  const state = getHostMcpAuthCacheState()
  const cachePath = getMcpAuthCachePath()
  state.writeChain = state.writeChain
    .then(async () => {
      const cache = await getMcpAuthCache(state)
      cache[serverId] = { timestamp: Date.now() }
      await mkdir(dirname(cachePath), { recursive: true })
      await writeFile(cachePath, jsonStringify(cache))
      // Invalidate the read cache so subsequent reads see the new entry.
      // Safe because writeChain serializes writes: the next write's
      // getMcpAuthCache() call will re-read the file with this entry present.
      state.authCachePromise = null
    })
    .catch(() => {
      // Best-effort cache write
    })
}

export function clearMcpAuthCache(): void {
  const state = hostMcpAuthCacheSlot.peek(getBootstrapSessionHost())
  if (state) {
    state.authCachePromise = null
  }
  void unlink(getMcpAuthCachePath()).catch(() => {
    // Cache file may not exist
  })
}

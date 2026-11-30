import { onSessionSwitch } from '../../../bootstrap/state.js'
import { getBootstrapSessionHost, HostSlot } from '../../sessionHost.js'

export type FilesystemHostState = {
  claudeTempDirCache: Map<undefined, string>
  bundledSkillsRootCache: Map<undefined, string>
  resolvedWorkingDirPathsCache: Map<string, string[]>
  workingDirPathsHeldAsNamed: Set<string>
  resolvedWorkingDirPaths: Map<string, string[]>
}

const fallbackFilesystemHostKey: object = {}

function getActiveFilesystemHost(): object {
  try {
    const host = getBootstrapSessionHost()
    if (
      host !== null &&
      (typeof host === 'object' || typeof host === 'function')
    ) {
      return host
    }
  } catch {
    // Fall back to module-local sentinel when sessionHost is mocked in tests
  }
  return fallbackFilesystemHostKey
}

// Official 2.1.331 [W-166]: per-host filesystem memo caches & named working-dir registries.
const filesystemHostStateByHost = new HostSlot<FilesystemHostState>(() => ({
  claudeTempDirCache: new Map<undefined, string>(),
  bundledSkillsRootCache: new Map<undefined, string>(),
  resolvedWorkingDirPathsCache: new Map<string, string[]>(),
  workingDirPathsHeldAsNamed: new Set<string>(),
  resolvedWorkingDirPaths: new Map<string, string[]>(),
}))

export function getFilesystemHostState(): FilesystemHostState {
  return filesystemHostStateByHost.of(getActiveFilesystemHost())
}

export type HostMemoizedFn<Args extends unknown[], Result, Key = Args[0]> = ((
  ...args: Args
) => Result) & {
  cache: Map<Key, Result>
}

export function createHostMemoized<
  Args extends unknown[],
  Result,
  Key = Args[0],
>(
  getCache: () => Map<Key, Result>,
  fn: (...args: Args) => Result,
): HostMemoizedFn<Args, Result, Key> {
  const wrapped = ((...args: Args): Result => {
    const cache = getCache()
    const key = args[0] as Key
    if (cache.has(key)) {
      return cache.get(key) as Result
    }
    const result = fn(...args)
    cache.set(key, result)
    return result
  }) as HostMemoizedFn<Args, Result, Key>
  Object.defineProperty(wrapped, 'cache', {
    configurable: true,
    enumerable: true,
    get(): Map<Key, Result> {
      return getCache()
    },
  })
  return wrapped
}

// Official 2.1.331 `scratchpadDirBySessionId` (@5334013 / @6239271):
// per-host (`WeakMap<object, Map<string, string>>` keyed on `getBootstrapSessionHost()`)
// per-session scratchpad path cache reset on session switch (`onSessionSwitch`).
const scratchpadDirBySessionIdByHost = new WeakMap<
  object,
  Map<string, string>
>()
const fallbackScratchpadHostKey: object = {}

export function getScratchpadDirCacheForHost(
  host: object,
): Map<string, string> {
  let map = scratchpadDirBySessionIdByHost.get(host)
  if (map === undefined) {
    map = new Map<string, string>()
    scratchpadDirBySessionIdByHost.set(host, map)
  }
  return map
}

export function getScratchpadDirBySessionId(): Map<string, string> {
  let hostKey: object = fallbackScratchpadHostKey
  try {
    const host = getBootstrapSessionHost()
    if (
      host !== null &&
      (typeof host === 'object' || typeof host === 'function')
    ) {
      hostKey = host
    }
  } catch {
    // Fall back to module-local sentinel when sessionHost is mocked in tests
  }
  return getScratchpadDirCacheForHost(hostKey)
}

/**
 * Reset cached per-session scratchpad paths and memoized working-dir paths.
 * Invoked automatically on `onSessionSwitch` and exported for tests.
 */
export function resetScratchpadDirCache(): void {
  getScratchpadDirBySessionId().clear()
  getFilesystemHostState().resolvedWorkingDirPathsCache.clear()
}

onSessionSwitch(
  () => {
    resetScratchpadDirCache()
  },
  { scope: 'global' },
)

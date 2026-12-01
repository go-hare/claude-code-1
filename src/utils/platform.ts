import { readFileSync } from 'fs'
import { readdir, readFile } from 'fs/promises'
import { release as osRelease } from 'os'
import { getBootstrapSessionHost, HostSlot } from './sessionHost.js'

export type PlatformFs = {
  readFileSync(path: string, options: { encoding: BufferEncoding }): string
  cwd(): string
}

type PlatformFsProvider = () => PlatformFs
type PlatformErrorLogger = (error: unknown) => void

const defaultPlatformFs: PlatformFs = {
  readFileSync: (path, options) => readFileSync(path, options),
  cwd: () => process.cwd(),
}

let platformFsProvider: PlatformFsProvider | undefined
let platformFsProviderVersion = 0
let platformErrorLogger: PlatformErrorLogger | undefined

/**
 * Registers `getFsImplementation` from `src/utils/fsOperations.ts` so
 * `platform.ts` respects virtual/mock FS implementations without creating a
 * `platform ↔ fsOperations` cycle.
 *
 * Invalidates `getPlatform` / `getWslVersion` memoization across all hosts so
 * early calls made before `fsOperations.ts` loads never poison the memo cache.
 */
export function registerPlatformFsProvider(
  provider: PlatformFsProvider | undefined,
): void {
  platformFsProvider = provider
  platformFsProviderVersion += 1
  getPlatform.cache.clear()
  getWslVersion.cache.clear()
}

/**
 * Registers `logError` from `src/utils/log.ts` so `platform.ts` logs platform
 * probe errors without creating a cycle through `log.ts`.
 */
export function registerPlatformErrorLogger(
  logger: PlatformErrorLogger | undefined,
): void {
  platformErrorLogger = logger
}

function getPlatformFs(): PlatformFs {
  return platformFsProvider ? platformFsProvider() : defaultPlatformFs
}

function logPlatformError(error: unknown): void {
  platformErrorLogger?.(error)
}

type HostMemoized<Args extends unknown[], Result> = ((
  ...args: Args
) => Result) & {
  cache: Map<unknown, Result>
}

function memoizePerHost<Args extends unknown[], Result>(
  fn: (...args: Args) => Result,
  getVersion?: () => number,
): HostMemoized<Args, Result> {
  const slot = new HostSlot<{ cache: Map<unknown, Result>; version: number }>(
    () => ({
      cache: new Map<unknown, Result>(),
      version: getVersion?.() ?? 0,
    }),
  )
  const getHostCache = (): Map<unknown, Result> => {
    const entry = slot.of(getBootstrapSessionHost())
    const version = getVersion?.() ?? 0
    if (entry.version !== version) {
      entry.cache.clear()
      entry.version = version
    }
    return entry.cache
  }
  const memoized = (...args: Args): Result => {
    const key = args[0]
    const cache = getHostCache()
    if (cache.has(key)) {
      return cache.get(key) as Result
    }
    const result = fn(...args)
    cache.set(key, result)
    return result
  }
  Object.defineProperty(memoized, 'cache', {
    get: () => getHostCache(),
    set: (next: Map<unknown, Result>) => {
      const entry = slot.of(getBootstrapSessionHost())
      entry.cache = next
      entry.version = getVersion?.() ?? 0
    },
    configurable: true,
    enumerable: true,
  })
  return memoized as unknown as HostMemoized<Args, Result>
}

export type Platform = 'macos' | 'windows' | 'wsl' | 'linux' | 'unknown'

export const SUPPORTED_PLATFORMS: Platform[] = ['macos', 'wsl']

export const getPlatform = memoizePerHost(
  (): Platform => {
    try {
      if (process.platform === 'darwin') {
        return 'macos'
      }

      if (process.platform === 'win32') {
        return 'windows'
      }

      if (process.platform === 'linux') {
        // Check if running in WSL (Windows Subsystem for Linux)
        try {
          const procVersion = getPlatformFs().readFileSync('/proc/version', {
            encoding: 'utf8',
          })
          if (
            procVersion.toLowerCase().includes('microsoft') ||
            procVersion.toLowerCase().includes('wsl')
          ) {
            return 'wsl'
          }
        } catch (error) {
          // Error reading /proc/version, assume regular Linux
          logPlatformError(error)
        }

        // Regular Linux
        return 'linux'
      }

      // Unknown platform
      return 'unknown'
    } catch (error) {
      logPlatformError(error)
      return 'unknown'
    }
  },
  () => platformFsProviderVersion,
)

export const getWslVersion = memoizePerHost(
  (): string | undefined => {
    // Only check for WSL on Linux systems
    if (process.platform !== 'linux') {
      return undefined
    }
    try {
      const procVersion = getPlatformFs().readFileSync('/proc/version', {
        encoding: 'utf8',
      })

      // First check for explicit WSL version markers (e.g., "WSL2", "WSL3", etc.)
      const wslVersionMatch = procVersion.match(/WSL(\d+)/i)
      if (wslVersionMatch && wslVersionMatch[1]) {
        return wslVersionMatch[1]
      }

      // If no explicit WSL version but contains Microsoft, assume WSL1
      // This handles the original WSL1 format: "4.4.0-19041-Microsoft"
      if (procVersion.toLowerCase().includes('microsoft')) {
        return '1'
      }

      // Not WSL or unable to determine version
      return undefined
    } catch (error) {
      logPlatformError(error)
      return undefined
    }
  },
  () => platformFsProviderVersion,
)

export type LinuxDistroInfo = {
  linuxDistroId?: string
  linuxDistroVersion?: string
  linuxKernel?: string
}

export const getLinuxDistroInfo = memoizePerHost(
  async (): Promise<LinuxDistroInfo | undefined> => {
    if (process.platform !== 'linux') {
      return undefined
    }

    const result: LinuxDistroInfo = {
      linuxKernel: osRelease(),
    }

    try {
      const content = await readFile('/etc/os-release', 'utf8')
      for (const line of content.split('\n')) {
        const match = line.match(/^(ID|VERSION_ID)=(.*)$/)
        if (match && match[1] && match[2]) {
          const value = match[2].replace(/^"|"$/g, '')
          if (match[1] === 'ID') {
            result.linuxDistroId = value
          } else {
            result.linuxDistroVersion = value
          }
        }
      }
    } catch {
      // /etc/os-release may not exist on all Linux systems
    }

    return result
  },
)

const VCS_MARKERS: Array<[string, string]> = [
  ['.git', 'git'],
  ['.hg', 'mercurial'],
  ['.svn', 'svn'],
  ['.p4config', 'perforce'],
  ['$tf', 'tfs'],
  ['.tfvc', 'tfs'],
  ['.jj', 'jujutsu'],
  ['.sl', 'sapling'],
]

export async function detectVcs(dir?: string): Promise<string[]> {
  const detected = new Set<string>()

  // Check for Perforce via env var
  if (process.env.P4PORT) {
    detected.add('perforce')
  }

  try {
    const targetDir = dir ?? getPlatformFs().cwd()
    const entries = new Set(await readdir(targetDir))
    for (const [marker, vcs] of VCS_MARKERS) {
      if (entries.has(marker)) {
        detected.add(vcs)
      }
    }
  } catch {
    // Directory may not be readable
  }

  return [...detected]
}

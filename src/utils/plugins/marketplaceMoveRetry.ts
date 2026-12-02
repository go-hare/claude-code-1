/**
 * Windows transient file-lock retry and per-marketplace cache locking helpers.
 *
 * Official 2.1.332 #79, 2.1.333 #220 & #312, 2.1.334 #476:
 * - Retries directory swaps / renames / removals when another program (e.g. a
 *   Windows antivirus scanner) briefly holds freshly downloaded files
 *   (`EPERM`, `EBUSY`, `EACCES`).
 * - Serializes concurrent marketplace add/update operations per marketplace
 *   cache path so two sessions downloading the same marketplace never delete
 *   each other's files or leave the marketplace incomplete.
 */

import { createHash } from 'crypto'
import { mkdir, rename, rm, stat } from 'fs/promises'
import { basename, dirname, join } from 'path'
import { logForDebugging } from '../debug.js'
import {
  errorMessage,
  getErrnoCode,
  isENOENT,
  TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from '../errors.js'

export const DEFAULT_WINDOWS_RETRY_DELAYS_MS = [100, 250, 500, 1000, 2000]
const WINDOWS_TRANSIENT_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const MARKETPLACE_LOCK_POLL_MS = 100
const MARKETPLACE_LOCK_STALE_MS = 30_000
const MARKETPLACE_LOCK_TIMEOUT_MS = 60_000

export class HeldMarketplaceError extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  readonly pluginCommandErrorCategory = 'in-use'
  constructor(finalPath: string, cause: unknown) {
    super(
      `Failed to finalize marketplace cache: couldn't move the download to ${finalPath}. Another program may be using its files. Try again.\n\nTechnical details: ${errorMessage(cause)}`,
      'marketplace fetch: the downloaded marketplace could not be moved to its final name (held by another program, or not renamable by this account)',
    )
    this.name = 'HeldMarketplaceError'
  }
}

export class BusyMarketplaceError extends TelemetrySafeError_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS {
  readonly pluginCommandErrorCategory = 'in-use'
  constructor() {
    super(
      'Another download of this marketplace is still running. Try again when it has finished.',
      'marketplace fetch: another fetch holds the folder',
    )
    this.name = 'BusyMarketplaceError'
  }
}

export function isWindowsTransientLockError(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false
  const code = getErrnoCode(error)
  return code !== undefined && WINDOWS_TRANSIENT_LOCK_CODES.has(code)
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export type WindowsRetryOptions = {
  platform?: NodeJS.Platform
  retryDelaysMs?: readonly number[]
  sleep?: (ms: number) => Promise<void>
}

export async function retryOnWindowsTransientLock<T>(
  operation: () => Promise<T>,
  label: string,
  options?: WindowsRetryOptions,
): Promise<T> {
  const platform = options?.platform ?? process.platform
  const delays = options?.retryDelaysMs ?? DEFAULT_WINDOWS_RETRY_DELAYS_MS
  const sleepFn = options?.sleep ?? defaultSleep
  let attempt = 0

  while (true) {
    try {
      return await operation()
    } catch (error) {
      if (!isWindowsTransientLockError(error, platform)) {
        throw error
      }
      const delay = delays[attempt]
      if (delay === undefined) {
        throw error
      }
      attempt += 1
      if (attempt === 1) {
        logForDebugging(
          `Windows refused to ${label} (${getErrnoCode(error)}); trying again`,
          { level: 'warn' },
        )
      }
      await sleepFn(delay)
    }
  }
}

export async function renameWithWindowsRetry(
  from: string,
  to: string,
  options?: WindowsRetryOptions & {
    renameFn?: (src: string, dst: string) => Promise<void>
  },
): Promise<void> {
  const renameFn = options?.renameFn ?? rename
  await retryOnWindowsTransientLock(
    () => renameFn(from, to),
    `rename ${from} -> ${to}`,
    options,
  )
}

export async function rmWithWindowsRetry(
  target: string,
  options?: WindowsRetryOptions & {
    rmFn?: (
      p: string,
      opts: { recursive: boolean; force: boolean },
    ) => Promise<void>
  },
): Promise<void> {
  const rmFn = options?.rmFn ?? rm
  await retryOnWindowsTransientLock(
    () => rmFn(target, { recursive: true, force: true }),
    `remove ${target}`,
    options,
  )
}

export type SwapDirectoryOptions = WindowsRetryOptions & {
  fetchedPath: string
  finalPath: string
  asidePath?: string
  renameFn?: (src: string, dst: string) => Promise<void>
  rmFn?: (
    p: string,
    opts: { recursive: boolean; force: boolean },
  ) => Promise<void>
}

/**
 * Atomically replace `finalPath` with `fetchedPath`:
 * 1. Move any existing `finalPath` aside to `asidePath` (retrying on Windows lock).
 * 2. Move `fetchedPath` into `finalPath` (retrying on Windows lock).
 * 3. On failure, restore `asidePath -> finalPath` so the existing marketplace is
 *    never deleted or left incomplete.
 * 4. Remove `asidePath` best-effort after a successful swap.
 */
export async function swapDirectoryWithRetry(
  options: SwapDirectoryOptions,
): Promise<void> {
  const {
    fetchedPath,
    finalPath,
    asidePath = `${finalPath}.aside-${process.pid}-${Date.now()}`,
    platform = process.platform,
    retryDelaysMs = DEFAULT_WINDOWS_RETRY_DELAYS_MS,
    sleep = defaultSleep,
    renameFn = rename,
    rmFn = rm,
  } = options

  await rmWithWindowsRetry(asidePath, {
    platform,
    retryDelaysMs,
    sleep,
    rmFn,
  }).catch(() => {})

  let movedAside = false
  try {
    await retryOnWindowsTransientLock(
      async () => {
        try {
          await renameFn(finalPath, asidePath)
          movedAside = true
        } catch (err) {
          if (isENOENT(err)) {
            movedAside = false
            return
          }
          throw err
        }
      },
      `move aside existing marketplace at ${finalPath}`,
      { platform, retryDelaysMs, sleep },
    )

    await retryOnWindowsTransientLock(
      () => renameFn(fetchedPath, finalPath),
      `rename the downloaded marketplace to ${finalPath}`,
      { platform, retryDelaysMs, sleep },
    )
  } catch (error) {
    if (movedAside) {
      await retryOnWindowsTransientLock(
        () => renameFn(asidePath, finalPath),
        `restore marketplace at ${finalPath}`,
        { platform, retryDelaysMs, sleep },
      ).catch(() => {})
    }
    if (isWindowsTransientLockError(error, platform)) {
      throw new HeldMarketplaceError(finalPath, error)
    }
    throw error
  }

  if (movedAside) {
    await rmWithWindowsRetry(asidePath, {
      platform,
      retryDelaysMs,
      sleep,
      rmFn,
    }).catch(() => {})
  }
}

export function getMarketplaceLockDirPath(finalCachePath: string): string {
  const normalizedName = basename(finalCachePath).normalize('NFC').toLowerCase()
  const hash = createHash('sha256')
    .update(normalizedName)
    .digest('hex')
    .slice(0, 16)
  return join(dirname(finalCachePath), `.marketplace-move-${hash}.lock`)
}

export type MarketplaceLockOptions = {
  timeoutMs?: number
  staleMs?: number
  pollMs?: number
  sleep?: (ms: number) => Promise<void>
  onWait?: () => void
}

/**
 * Official 2.1.333 (#220 / aDn): serialize concurrent marketplace downloads /
 * updates targeting the same marketplace cache directory across processes and
 * sessions using an atomic lock directory with stale-lock recovery.
 */
export async function withMarketplaceCacheLock<T>(
  finalCachePath: string,
  fn: () => Promise<T>,
  options?: MarketplaceLockOptions,
): Promise<T> {
  const lockPath = getMarketplaceLockDirPath(finalCachePath)
  const timeoutMs = options?.timeoutMs ?? MARKETPLACE_LOCK_TIMEOUT_MS
  const staleMs = options?.staleMs ?? MARKETPLACE_LOCK_STALE_MS
  const pollMs = options?.pollMs ?? MARKETPLACE_LOCK_POLL_MS
  const sleepFn = options?.sleep ?? defaultSleep
  const deadline = Date.now() + timeoutMs
  let notifiedWait = false

  await mkdir(dirname(lockPath), { recursive: true })

  while (true) {
    try {
      await mkdir(lockPath)
      break
    } catch (error) {
      const code = getErrnoCode(error)
      if (code !== 'EEXIST') {
        throw error
      }
      // Recover stale lock left behind by a crashed session
      try {
        const lockStat = await stat(lockPath)
        if (Date.now() - lockStat.mtimeMs > staleMs) {
          await rm(lockPath, { recursive: true, force: true }).catch(() => {})
          continue
        }
      } catch (statErr) {
        if (isENOENT(statErr)) {
          continue
        }
      }

      if (Date.now() >= deadline) {
        throw new BusyMarketplaceError()
      }
      if (!notifiedWait) {
        notifiedWait = true
        options?.onWait?.()
      }
      await sleepFn(pollMs)
    }
  }

  try {
    return await fn()
  } finally {
    await rm(lockPath, { recursive: true, force: true }).catch(() => {})
  }
}

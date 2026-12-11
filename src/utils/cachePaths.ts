import envPaths from 'env-paths'
import { mkdirSync } from 'fs'
import { join } from 'path'
import { getOriginalCwd } from '../bootstrap/state.js'
import { getFsImplementation } from './fsOperations.js'
import { djb2Hash } from './hash.js'
import {
  ECRYPTFS_MAX_FILENAME_BYTES,
  getShortenedProjectDirNameForEncryptedHome,
  isNameTooLongError,
} from './sessionStoragePortable.js'

const paths = envPaths('claude-cli')

// Local sanitizePath using djb2Hash — NOT the shared version from
// sessionStoragePortable.ts which uses Bun.hash (wyhash) when available.
// Cache directory names must remain stable across upgrades so existing cache
// data (error logs, MCP logs) is not orphaned.
const MAX_SANITIZED_LENGTH = 200
function sanitizePath(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9]/g, '-')
  if (sanitized.length <= MAX_SANITIZED_LENGTH) {
    return sanitized
  }
  return `${sanitized.slice(0, MAX_SANITIZED_LENGTH)}-${Math.abs(djb2Hash(name)).toString(36)}`
}

const cacheDirShortenedFallbacks = new Map<string, string>()

function getProjectDir(cwd: string): string {
  const sanitized = sanitizePath(cwd)
  return cacheDirShortenedFallbacks.get(sanitized) ?? sanitized
}

/**
 * Official 2.1.339 (#16): resolve a cache directory under `paths.cache`,
 * catching `ENAMETOOLONG` on encrypted home folders (eCryptfs 143-byte limit)
 * and falling back to a deterministic `<=143`-byte shortened hash name.
 */
export function ensureCacheProjectDirSync(
  cwd: string,
  baseCacheDir: string = paths.cache,
  mkdirFn: typeof mkdirSync = mkdirSync,
): string {
  const sanitized = sanitizePath(cwd)
  const existing = cacheDirShortenedFallbacks.get(sanitized)
  if (existing) {
    const existingDir = join(baseCacheDir, existing)
    mkdirFn(existingDir, { recursive: true, mode: 0o700 })
    return existingDir
  }
  const primaryDir = join(baseCacheDir, sanitized)
  try {
    mkdirFn(primaryDir, { recursive: true, mode: 0o700 })
    return primaryDir
  } catch (err) {
    if (!isNameTooLongError(err)) throw err
    const shortened = getShortenedProjectDirNameForEncryptedHome(sanitized)
    if (shortened === sanitized) throw err
    cacheDirShortenedFallbacks.set(sanitized, shortened)
    const fallbackDir = join(baseCacheDir, shortened)
    mkdirFn(fallbackDir, { recursive: true, mode: 0o700 })
    return fallbackDir
  }
}

/**
 * densable `IHn` — cache-path slug from live `Cr().cwd()`; `$n()`
 * (`getOriginalCwd`) when the switched-into directory is gone (ENOENT).
 * `getCwd()` cannot substitute: it reads bootstrap state and never throws.
 */
export function getCachePathCwd(): string {
  try {
    return getFsImplementation().cwd()
  } catch {
    return getOriginalCwd()
  }
}

/**
 * densable IHn sibling for spawn / clipboard — live `process.cwd()`;
 * `$n()` (`getOriginalCwd`) when the switched-into directory is gone.
 */
export function tryProcessCwd(): string {
  try {
    return process.cwd()
  } catch {
    return getOriginalCwd()
  }
}

function resolveCacheProjectDir(cwd: string): string {
  const sanitized = sanitizePath(cwd)
  const cached = cacheDirShortenedFallbacks.get(sanitized)
  if (cached) {
    return join(paths.cache, cached)
  }
  if (Buffer.byteLength(sanitized, 'utf8') > ECRYPTFS_MAX_FILENAME_BYTES) {
    try {
      return ensureCacheProjectDirSync(cwd)
    } catch {
      // Read-only or inaccessible cache dir: fall back to unsynced path.
    }
  }
  return join(paths.cache, getProjectDir(cwd))
}

export const CACHE_PATHS = {
  baseLogs: () => resolveCacheProjectDir(getCachePathCwd()),
  errors: () => join(resolveCacheProjectDir(getCachePathCwd()), 'errors'),
  messages: () => join(resolveCacheProjectDir(getCachePathCwd()), 'messages'),
  mcpLogs: (serverName: string) =>
    join(
      resolveCacheProjectDir(getCachePathCwd()),
      // Sanitize server name for Windows compatibility (colons are reserved for drive letters)
      `mcp-logs-${sanitizePath(serverName)}`,
    ),
}

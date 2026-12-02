import { constants as fsConstants } from 'fs'
import {
  getAppliedGlobalConfigEnv,
  getFrozenStartupEnv,
} from '../managedEnv.js'
import { getPlatform } from '../platform.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'

class SeedGitEnvSnapshotHostState {
  preSettingsEnvSnapshot: NodeJS.ProcessEnv | undefined = undefined
  preSettingsEnvDropped = false
}

const fallbackEnvSnapshotHost: object = {}
const envSnapshotStateByHost = new HostSlot<SeedGitEnvSnapshotHostState>(
  () => new SeedGitEnvSnapshotHostState(),
)

function getEnvSnapshotHostState(): SeedGitEnvSnapshotHostState {
  try {
    const host = getBootstrapSessionHost()
    if (host) return envSnapshotStateByHost.of(host)
  } catch {
    // Fall back when sessionHost is mocked
  }
  return envSnapshotStateByHost.of(fallbackEnvSnapshotHost)
}

function envGetCompat(
  env: NodeJS.ProcessEnv,
  name: string,
): string | undefined {
  if (name in env) return env[name]
  if (getPlatform() !== 'windows') return
  const upper = name.toUpperCase()
  const key = Object.keys(env).find(k => k.toUpperCase() === upper)
  return key === undefined ? undefined : env[key]
}

function hasEnvKeyCompat(env: NodeJS.ProcessEnv, name: string): boolean {
  if (name in env) return true
  if (getPlatform() !== 'windows') return false
  const upper = name.toUpperCase()
  return Object.keys(env).some(k => k.toUpperCase() === upper)
}

/**
 * POSIX safe open flags (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`) matching
 * `seedGitHe()` without pulling in the teleport bundle/hardened cycle.
 */
export function seedGitReadOnlyNoFollowFlags(): number {
  if (getPlatform() === 'windows') return fsConstants.O_RDONLY
  return (
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0)
  )
}

/**
 * densable `OYb` / `Ge` — first call captures process-start env.
 * Export so settings/bootstrap can import later.
 */
export function getPreSettingsEnvSnapshot(): NodeJS.ProcessEnv {
  const hostState = getEnvSnapshotHostState()
  hostState.preSettingsEnvDropped = false
  return (hostState.preSettingsEnvSnapshot ??= Object.freeze({
    ...process.env,
  }))
}

/** densable `PYb` / `ot` / `j()` */
export function peekPreSettingsEnvSnapshot(): NodeJS.ProcessEnv | undefined {
  return getEnvSnapshotHostState().preSettingsEnvSnapshot
}

/** densable `RYb` / `SYb` / `st` / `it` */
export function dropPreSettingsEnvSnapshot(): void {
  const hostState = getEnvSnapshotHostState()
  hostState.preSettingsEnvSnapshot = undefined
  hostState.preSettingsEnvDropped = true
}

/**
 * Returns the explicit pre-settings snapshot captured by
 * `getPreSettingsEnvSnapshot()`, or falls back to `getFrozenStartupEnv()` when
 * CLI startup already applied managed env (`getAppliedGlobalConfigEnv() !== undefined`)
 * and the snapshot was not explicitly dropped for tests.
 */
export function resolvePreSettingsEnvSnapshot(): NodeJS.ProcessEnv | undefined {
  const hostState = getEnvSnapshotHostState()
  if (hostState.preSettingsEnvSnapshot !== undefined) {
    return hostState.preSettingsEnvSnapshot
  }
  if (
    !hostState.preSettingsEnvDropped &&
    getAppliedGlobalConfigEnv() !== undefined
  ) {
    return getFrozenStartupEnv()
  }
  return undefined
}

/**
 * Checks whether any key in `keys` drifted in `currentEnv` compared to the
 * pre-settings startup snapshot. When `allowTrustedOverlay` is true, non-strict
 * keys matching `trustedOverlay` (defaulting to `getAppliedGlobalConfigEnv()`)
 * are permitted.
 */
export function findDriftedEnvKey(
  keys: readonly string[],
  opts?: {
    currentEnv?: NodeJS.ProcessEnv
    allowTrustedOverlay?: boolean
    trustedOverlay?: NodeJS.ProcessEnv
    strictKeys?: readonly string[]
  },
): string | undefined {
  const snap = resolvePreSettingsEnvSnapshot()
  if (snap === undefined) return undefined
  const currentEnv = opts?.currentEnv ?? process.env
  const strictSet = new Set((opts?.strictKeys ?? []).map(k => k.toUpperCase()))
  const trustedOverlay = opts?.allowTrustedOverlay
    ? (opts.trustedOverlay ?? getAppliedGlobalConfigEnv())
    : undefined
  for (const key of keys) {
    const current = envGetCompat(currentEnv, key)
    const baseline = envGetCompat(snap, key)
    if (current === baseline) continue
    if (
      trustedOverlay !== undefined &&
      !strictSet.has(key.toUpperCase()) &&
      current !== undefined &&
      hasEnvKeyCompat(trustedOverlay, key) &&
      envGetCompat(trustedOverlay, key) === current
    ) {
      continue
    }
    return key
  }
  return undefined
}

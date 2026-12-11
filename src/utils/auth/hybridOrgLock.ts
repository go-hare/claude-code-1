/**
 * Official 2.1.340 (#168): `hybrid-organization-lock.json` — when a Team or
 * Enterprise claude.ai login expires, set aside saved Console API-key/sign-in
 * credentials and stop with an auth-expired prompt instead of silently falling
 * back to Console billing.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { getClaudeConfigHomeDir } from '../envUtils.js'
import { logForDebugging } from '../debug.js'

export const HYBRID_ORG_LOCK_FILENAME = 'hybrid-organization-lock.json'

export type HybridOrganizationLock = {
  organizationUuid: string
  organizationName?: string
  subscriptionType: 'team' | 'enterprise'
  accountUuid?: string
  lockedAtMs: number
}

export function getHybridOrganizationLockPath(
  configDir: string = getClaudeConfigHomeDir(),
): string {
  return join(configDir, HYBRID_ORG_LOCK_FILENAME)
}

export function readHybridOrganizationLock(
  configDir: string = getClaudeConfigHomeDir(),
): HybridOrganizationLock | null {
  const lockPath = getHybridOrganizationLockPath(configDir)
  if (!existsSync(lockPath)) return null
  try {
    const raw = JSON.parse(readFileSync(lockPath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const rec = raw as Record<string, unknown>
    if (
      typeof rec.organizationUuid !== 'string' ||
      rec.organizationUuid.length === 0 ||
      (rec.subscriptionType !== 'team' && rec.subscriptionType !== 'enterprise')
    ) {
      return null
    }
    return {
      organizationUuid: rec.organizationUuid,
      organizationName:
        typeof rec.organizationName === 'string'
          ? rec.organizationName
          : undefined,
      subscriptionType: rec.subscriptionType,
      accountUuid:
        typeof rec.accountUuid === 'string' ? rec.accountUuid : undefined,
      lockedAtMs:
        typeof rec.lockedAtMs === 'number' ? rec.lockedAtMs : Date.now(),
    }
  } catch (err) {
    logForDebugging(`Failed to read ${HYBRID_ORG_LOCK_FILENAME}: ${err}`, {
      level: 'warn',
    })
    return null
  }
}

export function writeHybridOrganizationLock(
  lock: HybridOrganizationLock,
  configDir: string = getClaudeConfigHomeDir(),
): void {
  const lockPath = getHybridOrganizationLockPath(configDir)
  mkdirSync(dirname(lockPath), { recursive: true })
  writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  })
}

export function clearHybridOrganizationLock(
  configDir: string = getClaudeConfigHomeDir(),
): void {
  const lockPath = getHybridOrganizationLockPath(configDir)
  try {
    rmSync(lockPath, { force: true })
  } catch {
    // ignore cleanup error
  }
}

/**
 * Returns true when a Team/Enterprise hybrid organization lock is present and
 * the claude.ai OAuth session is expired/missing, meaning any saved Console
 * sign-in credential must be set aside instead of silently billed.
 */
export function isAnthropicCredentialSetAsideForHybrid(opts: {
  oauthValid: boolean
  hasConsoleFallbackCredential: boolean
  configDir?: string
}): {
  setAside: boolean
  lock: HybridOrganizationLock | null
  message?: string
} {
  if (opts.oauthValid || !opts.hasConsoleFallbackCredential) {
    return { setAside: false, lock: null }
  }
  const lock = readHybridOrganizationLock(opts.configDir)
  if (!lock) {
    return { setAside: false, lock: null }
  }
  const orgLabel = lock.organizationName ?? lock.organizationUuid
  return {
    setAside: true,
    lock,
    message: `Your ${lock.subscriptionType === 'enterprise' ? 'Enterprise' : 'Team'} login (${orgLabel}) has expired. Saved Console credentials were set aside to prevent unintended Console billing. Run /login to sign in again.`,
  }
}

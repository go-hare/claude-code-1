/**
 * Official 2.1.337 (`chunk-rxvreb7g.js@2304,4915` `sTc`/`QNc`):
 * Refuse sending a machine-local managed Microsoft Foundry API key or auth
 * token (`ANTHROPIC_FOUNDRY_API_KEY` / `ANTHROPIC_FOUNDRY_AUTH_TOKEN`) to a
 * Foundry resource or base URL that was NOT also pinned in machine-local
 * managed settings when an org pin (`forceLoginOrgUUID` or
 * `allowedAdminConsoleOrgUUIDs`) or admin-console Foundry resource is active.
 */
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import {
  getAdminManagedPolicyUnreadableError,
  getSettingsForSource,
} from '../settings/settings.js'

export const FOUNDRY_CREDENTIAL_ENV_KEYS = [
  'ANTHROPIC_FOUNDRY_API_KEY',
  'ANTHROPIC_FOUNDRY_AUTH_TOKEN',
] as const

export type FoundryPinnedKeyRefusalReason =
  | 'not_its_resource'
  | 'settings_unread'

type PinnedFoundryState = {
  credentials: Set<string>
  resources: Set<string>
  baseUrls: Set<string>
}

const pinnedFoundrySlot = new HostSlot<PinnedFoundryState>(() => ({
  credentials: new Set<string>(),
  resources: new Set<string>(),
  baseUrls: new Set<string>(),
}))

function getPinnedFoundryState(): PinnedFoundryState {
  return pinnedFoundrySlot.of(getBootstrapSessionHost())
}

export function resetPinnedFoundryKeyStateForTests(): void {
  const state = getPinnedFoundryState()
  state.credentials.clear()
  state.resources.clear()
  state.baseUrls.clear()
}

function readEnvCaseInsensitive(
  env: Record<string, string | undefined>,
  key: string,
): string | undefined {
  const upper = key.toUpperCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && typeof v === 'string') {
      const trimmed = v.trim()
      if (trimmed !== '') {
        return trimmed
      }
    }
  }
  return undefined
}

function collectManagedEnvValues(
  managedEnv: Record<string, string | undefined> | undefined,
  keys: readonly string[],
): string[] {
  if (!managedEnv) return []
  const upperKeys = new Set(keys.map(k => k.toUpperCase()))
  const values: string[] = []
  for (const [k, v] of Object.entries(managedEnv)) {
    if (upperKeys.has(k.toUpperCase()) && typeof v === 'string') {
      const trimmed = v.trim()
      if (trimmed !== '') {
        values.push(trimmed)
      }
    }
  }
  return values
}

function normalizeBaseUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  return trimmed.replace(/\/+$/, '').toLowerCase()
}

export type PinnedFoundryKeyCheckOptions = {
  /** Override environment map (defaults to `process.env`). */
  env?: Record<string, string | undefined>
  /** Explicit Foundry base URL in use (defaults to `env.ANTHROPIC_FOUNDRY_BASE_URL`). */
  baseUrl?: string
  /** Whether an admin-console / IdP Foundry resource or base URL is configured. */
  hasAdminConsoleFoundryResource?: boolean
  /** Override policy settings for testing without global settings side effects. */
  policySettings?: {
    env?: Record<string, string | undefined>
    forceLoginOrgUUID?: string | string[]
    allowedAdminConsoleOrgUUIDs?: unknown
  } | null
  /** Override managed settings unreadability state for testing. */
  managedSettingsUnreadable?: boolean
}

/**
 * Official `sTc`: returns `'not_its_resource'`, `'settings_unread'`, or
 * `undefined` when the active Foundry request is permitted.
 */
export function checkPinnedFoundryKeyOffItsResource(
  resource: string | undefined,
  opts?: PinnedFoundryKeyCheckOptions,
): FoundryPinnedKeyRefusalReason | undefined {
  const env = opts?.env ?? process.env
  const normalizedResource = resource?.trim().toLowerCase() || undefined
  const normalizedBaseUrl = normalizeBaseUrl(
    opts?.baseUrl ?? readEnvCaseInsensitive(env, 'ANTHROPIC_FOUNDRY_BASE_URL'),
  )

  const activeCredentials = FOUNDRY_CREDENTIAL_ENV_KEYS.map(key =>
    readEnvCaseInsensitive(env, key),
  ).filter((v): v is string => v !== undefined)

  if (
    (!normalizedResource && !normalizedBaseUrl) ||
    activeCredentials.length === 0
  ) {
    return undefined
  }

  const policy =
    opts?.policySettings !== undefined
      ? opts.policySettings
      : getSettingsForSource('policySettings')
  const managedEnv = policy?.env
  const settingsUnreadable =
    opts?.managedSettingsUnreadable ??
    getAdminManagedPolicyUnreadableError() !== null

  const state = getPinnedFoundryState()
  const managedCredentials = collectManagedEnvValues(
    managedEnv,
    FOUNDRY_CREDENTIAL_ENV_KEYS,
  )
  for (const cred of managedCredentials) {
    state.credentials.add(cred)
  }

  if (managedCredentials.length > 0 || !settingsUnreadable) {
    state.resources = new Set(
      collectManagedEnvValues(managedEnv, ['ANTHROPIC_FOUNDRY_RESOURCE']).map(
        r => r.toLowerCase(),
      ),
    )
    state.baseUrls = new Set(
      collectManagedEnvValues(managedEnv, ['ANTHROPIC_FOUNDRY_BASE_URL'])
        .map(u => normalizeBaseUrl(u))
        .filter((u): u is string => u !== undefined),
    )
  }

  const hasOrgPin =
    policy?.forceLoginOrgUUID !== undefined ||
    policy?.allowedAdminConsoleOrgUUIDs !== undefined
  const hasAdminConsoleResource = Boolean(opts?.hasAdminConsoleFoundryResource)

  if (!hasAdminConsoleResource && !hasOrgPin) {
    return undefined
  }

  if (activeCredentials.some(cred => state.credentials.has(cred))) {
    if (normalizedResource !== undefined) {
      return state.resources.has(normalizedResource)
        ? undefined
        : 'not_its_resource'
    }
    if (normalizedBaseUrl !== undefined) {
      return state.baseUrls.has(normalizedBaseUrl)
        ? undefined
        : 'not_its_resource'
    }
    return 'not_its_resource'
  }

  if (settingsUnreadable && (hasAdminConsoleResource || hasOrgPin)) {
    return 'settings_unread'
  }

  return undefined
}

/**
 * Official `QNc` (`refusePinnedFoundryKeyOffItsResource`): throws if a
 * machine-local managed Foundry key or auth token is about to be sent to a
 * Foundry resource/base URL not pinned alongside it in managed settings.
 */
export function refusePinnedFoundryKeyOffItsResource(
  resource: string | undefined,
  opts?: PinnedFoundryKeyCheckOptions,
): void {
  const refusal = checkPinnedFoundryKeyOffItsResource(resource, opts)
  if (refusal === 'settings_unread') {
    throw new Error(
      "Claude Code did not send this request. This computer's managed settings could not be read, so the Microsoft Foundry key or token in use may be theirs, for another Foundry resource than the one in use. Ask your IT administrator to repair the managed settings.",
    )
  }
  if (refusal === 'not_its_resource') {
    throw new Error(
      "Claude Code did not send this request. This computer's managed settings set the Microsoft Foundry key or token in use, which goes only to a Foundry resource that they set too. The resource in use comes from elsewhere, such as your organization's admin console or your own settings. Ask your IT administrator to set ANTHROPIC_FOUNDRY_RESOURCE to that resource beside the key, or to remove the key. If they have changed these settings, or you have signed out, start Claude Code again.",
    )
  }
}

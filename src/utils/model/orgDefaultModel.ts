/**
 * Official 2.1.196 densable: organization default model.
 *
 * Bootstrap response may include `org_model_default` (name + timestamps +
 * override_user_selection). When present and the session is first-party, the
 * /model Default row shows " · Org default" and that model is used when the
 * user has not pinned one (or when override_user_selection forces it).
 *
 * densable 2.1.236 adds `ANTHROPIC_DEFAULT_MODEL` (`zxt` / attribution `"env"`)
 * between org default and tier default — unlike `ANTHROPIC_MODEL`, it does not
 * pin/persist; `/model` still overrides.
 */

import {
  getInitialEnvDefaultModel,
  getResolvedOrgDefault,
  setResolvedOrgDefault,
} from '../../bootstrap/state.js'
import { getGlobalConfig } from '../config.js'
import { getBootstrapSessionHost, HostSlot } from '../sessionHost.js'
import {
  getSettings_DEPRECATED,
  getSettingsForSource,
} from '../settings/settings.js'
import {
  isModelAllowed,
  stepDownBlockedDefaultModel,
} from './modelAllowlist.js'
import { getAPIProvider } from './providers.js'
import { getCanonicalName, parseUserSpecifiedModel } from './model.js'
import type { EffortLevel } from 'src/entrypoints/sdk/runtimeTypes.js'

export type OrgModelDefaultCache = {
  name: string
  updated_at: string
  data_source: string
  override_user_selection: boolean
  default_effort_level?: string | null
  override_user_effort?: boolean | null
  /** Bound at cache-write time so a different org cannot inherit the value. */
  orgUuid?: string
}

export type ModelDefaultAttribution =
  | 'org'
  | 'enforced'
  | 'entitlement'
  | 'managed_deny'
  | 'env'
  | 'tier'

export type ResolvedDefaultModel = {
  setting: string
  attribution: ModelDefaultAttribution
}

/**
 * Read + validate the disk cache of org_model_default (official t_i).
 */
export function getOrgModelDefaultCache(): OrgModelDefaultCache | null {
  let config: ReturnType<typeof getGlobalConfig>
  try {
    config = getGlobalConfig()
  } catch {
    return null
  }
  const cached = config.orgModelDefaultCache
  if (
    cached == null ||
    typeof cached !== 'object' ||
    typeof cached.name !== 'string' ||
    typeof cached.updated_at !== 'string' ||
    typeof cached.data_source !== 'string' ||
    typeof cached.override_user_selection !== 'boolean'
  ) {
    return null
  }
  const orgUuid = config.oauthAccount?.organizationUuid
  // densable JQe rejects a different known tenant, while accepting legacy
  // unbound caches and sessions whose organization identity is not available.
  if (cached.orgUuid != null && orgUuid != null && cached.orgUuid !== orgUuid) {
    return null
  }
  // Strip control characters from the model name (official densable).
  const cleaned = cached.name.replace(
    // biome-ignore lint/complexity/useRegexLiterals: control ranges as string avoid noControlCharactersInRegex
    new RegExp('[\\u0000-\\u001f\\u007f-\\u009f]', 'g'),
    '',
  )
  if (cleaned !== cached.name) {
    return { ...cached, name: cleaned }
  }
  return cached
}

/** densable bIe — valid organization effort default for the matching model. */
export function getOrgDefaultEffort(model: string): EffortLevel | null {
  if (getAPIProvider() !== 'firstParty') return null
  const cached = getOrgModelDefaultCache()
  if (cached === null) return null
  const level = cached.default_effort_level
  if (
    level !== 'low' &&
    level !== 'medium' &&
    level !== 'high' &&
    level !== 'xhigh' &&
    level !== 'max'
  ) {
    return null
  }
  const identity = (name: string) =>
    getCanonicalName(
      parseUserSpecifiedModel(name.trim().toLowerCase()),
    ).replace(/\[1m\]$/i, '')
  return identity(cached.name) === identity(model) ? level : null
}

/** densable YQn — only a usable org effort default masks user settings. */
export function shouldOrgDefaultOverrideUserEffort(model: string): boolean {
  return (
    getOrgModelDefaultCache()?.override_user_effort === true &&
    getOrgDefaultEffort(model) !== null
  )
}

/**
 * Resolve the org default model name for first-party sessions (official zUe).
 * Returns null when unset / non-firstParty / invalid.
 */
export function getResolvedOrgDefaultModel(): string | null {
  if (getAPIProvider() !== 'firstParty') {
    return null
  }
  const cached = getOrgModelDefaultCache()
  if (!cached) {
    return null
  }
  const name = cached.name.trim()
  if (name.length === 0) return null
  // densable Z_: Gu(n) ?? n — keep the org spelling when no substitute exists
  // (bootstrap RH then fatals). Do not drop the org default here.
  return stepDownBlockedDefaultModel(name) ?? name
}

/**
 * Session-level resolved org default with lazy cache (official KVo/wgt/G5t org arm).
 */
export function resolveOrgDefaultSetting(): string | null {
  const existing = getResolvedOrgDefault()
  if (existing !== undefined) {
    return existing
  }
  const resolved = getResolvedOrgDefaultModel()
  setResolvedOrgDefault(resolved)
  return resolved
}

/**
 * Attribution badge for the Default row in /model (official Elh/Urc/N1n + 236 aRn).
 * - org → " · Org default"
 * - enforced/entitlement → " · Set by your organization"
 * - env → " · Set by ANTHROPIC_DEFAULT_MODEL"
 * - tier → no badge
 */
export function getDefaultModelAttributionBadge(
  attribution: ModelDefaultAttribution,
): string {
  if (attribution === 'org') {
    return ' · Org default'
  }
  if (
    attribution === 'enforced' ||
    attribution === 'entitlement' ||
    attribution === 'managed_deny'
  ) {
    return ' · Set by your organization'
  }
  if (attribution === 'env') {
    return ' · Set by ANTHROPIC_DEFAULT_MODEL'
  }
  return ''
}

/**
 * densable 2.1.236 `zxt()` — resolve ANTHROPIC_DEFAULT_MODEL for Default row /
 * new-session start. Portable guards only (no invent of SEA A7e catalog /
 * allowlist-cascade `lRn`).
 *
 * Returns null when unset / inert (`default`/`inherit` / plan aliases /
 * enforceAvailableModels / not allowlisted).
 */
export function resolveAnthropicDefaultModelEnv(): string | null {
  const latched = getInitialEnvDefaultModel()
  const raw =
    latched === undefined ? process.env.ANTHROPIC_DEFAULT_MODEL : latched
  if (raw == null) return null
  const trimmed = String(raw).trim()
  if (trimmed.length === 0) return null
  const lower = trimmed.toLowerCase()
  if (lower === 'default' || lower === 'inherit') return null
  // densable Z0e — plan-mode aliases are not valid DEFAULT_MODEL values.
  if (lower === 'opusplan' || lower === 'haiku') return null
  const settings = getSettings_DEPRECATED() || {}
  // densable: lRn active OR enforceAvailableModels → inert for env default.
  if (settings.enforceAvailableModels === true) return null
  if (!isModelAllowed(trimmed)) return null
  return trimmed
}

/**
 * Official 2.1.345 (#307): Track which settings layer supplied the initial
 * `model` setting (`policySettings` | `flagSettings` | `localSettings` |
 * `projectSettings` | `userSettings` | `none`) so Enterprise org defaults
 * never clash with a user's previously saved model in `/model` or runtime
 * default resolution.
 */
export type InitialModelSettingLayer =
  | 'policySettings'
  | 'flagSettings'
  | 'localSettings'
  | 'projectSettings'
  | 'userSettings'
  | 'none'

const initialModelSettingLayerSlot = new HostSlot<{
  layer: InitialModelSettingLayer | null
}>(() => ({ layer: null }))

export function getInitialModelSettingLayer(): InitialModelSettingLayer {
  const hostState = initialModelSettingLayerSlot.of(getBootstrapSessionHost())
  if (hostState.layer !== null) {
    return hostState.layer
  }
  try {
    const order: readonly Exclude<InitialModelSettingLayer, 'none'>[] = [
      'policySettings',
      'flagSettings',
      'localSettings',
      'projectSettings',
      'userSettings',
    ]
    for (const source of order) {
      const m = getSettingsForSource(source)?.model
      if (typeof m === 'string' && m.trim().length > 0) {
        hostState.layer = source
        return source
      }
    }
  } catch {
    // ignore bootstrap/mock failures
  }
  hostState.layer = 'none'
  return 'none'
}

export function replaceInitialModelSettingLayer(
  layer: InitialModelSettingLayer | null,
): void {
  initialModelSettingLayerSlot.of(getBootstrapSessionHost()).layer = layer
}

/**
 * Whether the org default should override a user-pinned model selection.
 * Official 2.1.345 (#307): When the admin configured an org default with
 * `override_user_selection` (or when only a user-layer pin conflicts with an
 * org default), return true unless policy/flag explicitly pinned a model.
 */
export function shouldOrgDefaultOverrideUserSelection(): boolean {
  const cached = getOrgModelDefaultCache()
  if (!cached) return false
  const layer = getInitialModelSettingLayer()
  if (layer === 'policySettings' || layer === 'flagSettings') {
    return false
  }
  return cached.override_user_selection === true
}

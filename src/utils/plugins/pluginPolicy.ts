/**
 * Plugin policy checks backed by managed settings (policySettings).
 *
 * Kept as a leaf module (only imports settings + marketplaceHelpers equality
 * helpers) to avoid circular dependencies — marketplaceHelpers.ts imports
 * marketplaceManager.ts which transitively reaches most of the plugin subsystem.
 */

import { getSettingsForSource } from '../settings/settings.js'
import {
  buildHostOverlayManagedSettings,
  extractHostOverlayPolicyModConfigs,
  getNestedPolicyRecordValue,
  HOST_OVERLAY_MANAGED_SETTINGS,
  HOST_OVERLAY_POLICY_MOD_OPTIONS,
  LEGACY_POLICY_MOD_PLUGIN_IDS,
  mergeManagedSettingsWithHostOverlay,
  POLICY_MOD_PLUGIN_ID,
} from './hostOverlayPolicy.js'
import type { MarketplaceSource } from './schemas.js'

/**
 * Check if a plugin is force-disabled by org policy (managed-settings.json).
 * Policy-blocked plugins cannot be installed or enabled by the user at any
 * scope. Used as the single source of truth for policy blocking across the
 * install chokepoint, enable op, and UI filters.
 */
export function isPluginBlockedByPolicy(pluginId: string): boolean {
  const policyEnabled = getSettingsForSource('policySettings')?.enabledPlugins
  return policyEnabled?.[pluginId] === false
}

/**
 * densable `q9` — same gate as `areCommandPluginSourcesDisabledByPolicy`:
 * `policySettings.disableCommandPluginSources` wins; else `allowManagedHooksOnly`.
 */
export function areHeadersHelperCommandsDisabledByPolicy(): boolean {
  const policy = getSettingsForSource('policySettings') as
    | {
        disableCommandPluginSources?: boolean
        allowManagedHooksOnly?: boolean
      }
    | null
    | undefined
  if (policy?.disableCommandPluginSources !== undefined) {
    return policy.disableCommandPluginSources === true
  }
  return policy?.allowManagedHooksOnly === true
}

export type HeadersHelperPolicyRefusal =
  | 'lockdown'
  | 'remote_policy_unconsented'

/**
 * densable `fgt` / `headersHelperPolicyRefusal`.
 * Returns null when helper may run; otherwise refusal kind.
 */
export function headersHelperPolicyRefusal(
  source: MarketplaceSource | undefined,
  marketplaceName?: string,
): HeadersHelperPolicyRefusal | null {
  if (!areHeadersHelperCommandsDisabledByPolicy()) {
    return null
  }
  if (source === undefined) {
    return 'lockdown'
  }
  // densable fgt: when command sources are disabled, a concrete marketplace
  // source is remote-policy-unconsented (extraKnownMarketplaces compare is
  // unreachable after Anthropic remote consent was product-cut).
  return 'remote_policy_unconsented'
}

/**
 * densable `YLa` / `isHeadersHelperDisabledByPolicy`.
 */
export function isHeadersHelperDisabledByPolicy(
  source: MarketplaceSource | undefined,
  marketplaceName?: string,
): boolean {
  return headersHelperPolicyRefusal(source, marketplaceName) !== null
}

/**
 * Official 2.1.328 (#546) — host-overlay support for apps that embed Claude
 * Code to switch on the policy plugin's `allowManagedModsOnly` option while
 * ensuring an admin's managed settings still win (`bbt` / `Yyr` / `xr`).
 */
export {
  buildHostOverlayManagedSettings,
  extractHostOverlayPolicyModConfigs,
  HOST_OVERLAY_MANAGED_SETTINGS,
  HOST_OVERLAY_POLICY_MOD_OPTIONS,
  LEGACY_POLICY_MOD_PLUGIN_IDS,
  mergeManagedSettingsWithHostOverlay,
  POLICY_MOD_PLUGIN_ID,
}

/**
 * Resolve the effective `allowManagedModsOnly` boolean given admin managed
 * settings and an optional embedding host overlay (admin always wins).
 */
export function isAllowManagedModsOnlyEffective(
  adminManagedSettings?: Record<string, unknown> | null,
  hostOverlaySettings?: Record<string, unknown> | null,
): boolean {
  const effectiveAdmin =
    adminManagedSettings !== undefined
      ? adminManagedSettings
      : (getSettingsForSource('policySettings') as Record<
          string,
          unknown
        > | null)
  const merged = mergeManagedSettingsWithHostOverlay(
    effectiveAdmin,
    hostOverlaySettings,
  )
  const val =
    getNestedPolicyRecordValue(merged, [
      'pluginConfigs',
      POLICY_MOD_PLUGIN_ID,
      'options',
      'allowManagedModsOnly',
    ]) ??
    getNestedPolicyRecordValue(merged, [
      'pluginConfigs',
      LEGACY_POLICY_MOD_PLUGIN_IDS[0],
      'options',
      'allowManagedModsOnly',
    ])
  return val === true
}

// ---------------------------------------------------------------------------
// #10 & #40: Managed `enabledPlugins` precedence & `requiredByOrganization`
// ---------------------------------------------------------------------------

/**
 * #10 (gold `sC` in chunk-3w20byn1.js): true when managed policy requires this
 * plugin (`policySettings.enabledPlugins[pluginId] === true` or
 * `installationPreference === 'required'`).
 */
export function isPluginRequiredByOrganization(
  pluginId: string,
  installationPreference?: string,
  policyEnabledPlugins?: Record<string, boolean | string[] | undefined> | null,
): boolean {
  if (installationPreference === 'required') return true
  const policyEnabled =
    policyEnabledPlugins !== undefined
      ? policyEnabledPlugins
      : getSettingsForSource('policySettings')?.enabledPlugins
  return policyEnabled?.[pluginId] === true
}

/**
 * #40 (gold `resolvePluginEnabled` / `A9e` in chunk-0bm7dhtf.js & chunk-872997pb.js):
 * Single source of truth for effective plugin on/off state across
 * `claude plugin list`, `/plugin` ManagePlugins, and IDE/VS Code bridges.
 * Managed `policySettings.enabledPlugins` takes precedence (`false` disables,
 * `true` enables); otherwise falls back to user/project/local setting.
 */
export function resolvePluginEnabled(
  pluginId: string,
  fallbackEnabled: boolean,
  policyEnabledPlugins?: Record<string, boolean | string[] | undefined> | null,
): boolean {
  const policyEnabled =
    policyEnabledPlugins !== undefined
      ? policyEnabledPlugins
      : getSettingsForSource('policySettings')?.enabledPlugins
  if (policyEnabled && Object.hasOwn(policyEnabled, pluginId)) {
    const val = policyEnabled[pluginId]
    if (val === false) return false
    if (val === true) return true
  }
  return fallbackEnabled
}

// ---------------------------------------------------------------------------
// #78: Exclude `enabledPlugins` from dangerous managed settings consent check
// ---------------------------------------------------------------------------
export {
  type DangerousManagedSettingsSummary,
  extractDangerousManagedSettings,
  hasDangerousManagedSettings,
  isPluginOnlyManagedSettings,
} from '../settings/dangerousManagedSettings.js'

// ---------------------------------------------------------------------------
// #186: Normalize marketplace URLs with `?query` strings for user-owned mod trust
// ---------------------------------------------------------------------------

/**
 * #186 (gold `mcr`/`S` in chunk-nzk5x8eh.js): strips `?query` and `#fragment`
 * from HTTP(S) marketplace URLs when comparing user-owned marketplace trust
 * sources so user-scope mods from URLs with query parameters load normally in
 * untrusted VS Code workspaces.
 */
export function normalizeMarketplaceUrlForTrust(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      parsed.search = ''
      parsed.hash = ''
      return parsed.toString().replace(/\/+$/, '').toLowerCase()
    }
  } catch {
    // Non-URL (e.g. git@host:owner/repo or owner/repo) — strip trailing query/hash if present
  }
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed
  return withoutQuery.replace(/\/+$/, '').toLowerCase()
}

export function marketplaceUrlsMatchForTrust(a: string, b: string): boolean {
  return (
    normalizeMarketplaceUrlForTrust(a) === normalizeMarketplaceUrlForTrust(b)
  )
}

// ---------------------------------------------------------------------------
// #392: Org-blocked plugin refusal before prompting/writing options
// ---------------------------------------------------------------------------

/**
 * #392 (gold `Pbr`/`Ifc` in chunk-0tke9r7c.js): check whether a plugin is
 * blocked by organization policy BEFORE prompting for or writing options in
 * `claude plugin configure`, `claude plugin install --config`, `/plugin install`,
 * and `/plugin configure`.
 */
export function getOrgBlockedPluginRefusal(
  pluginId: string,
  policyEnabledPlugins?: Record<string, boolean | string[] | undefined> | null,
): string | null {
  const policyEnabled =
    policyEnabledPlugins !== undefined
      ? policyEnabledPlugins
      : getSettingsForSource('policySettings')?.enabledPlugins
  if (policyEnabled?.[pluginId] === false) {
    return `"${pluginId}" is blocked by your organization. Options cannot be configured for a blocked plugin.`
  }
  return null
}

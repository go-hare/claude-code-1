/**
 * Official 2.1.349 (#414, #415): Project plugin & marketplace trust boundaries.
 *
 * #414: Interactive sessions stop loading uninstalled plugins from a project's
 *       `enabledPlugins` when its `extraKnownMarketplaces` are set up.
 * #415: Startup stops downloading a plugin from your own `enabledPlugins` when
 *       only the project declares its marketplace or the project sets custom
 *       environment variables.
 */

import { getSettingsForSource } from '../settings/settings.js'
import type { SettingsJson } from '../settings/types.js'
import { OFFICIAL_MARKETPLACE_NAME } from './officialMarketplace.js'
import { parsePluginIdentifier } from './pluginIdentifier.js'

export type ProjectPluginTrustSettings = {
  userSettings?: SettingsJson | null
  projectSettings?: SettingsJson | null
  localSettings?: SettingsJson | null
  flagSettings?: SettingsJson | null
  policySettings?: SettingsJson | null
}

function readTrustSettings(
  overrides?: ProjectPluginTrustSettings,
): Required<ProjectPluginTrustSettings> {
  return {
    userSettings:
      overrides && 'userSettings' in overrides
        ? (overrides.userSettings ?? null)
        : (getSettingsForSource('userSettings') ?? null),
    projectSettings:
      overrides && 'projectSettings' in overrides
        ? (overrides.projectSettings ?? null)
        : (getSettingsForSource('projectSettings') ?? null),
    localSettings:
      overrides && 'localSettings' in overrides
        ? (overrides.localSettings ?? null)
        : (getSettingsForSource('localSettings') ?? null),
    flagSettings:
      overrides && 'flagSettings' in overrides
        ? (overrides.flagSettings ?? null)
        : (getSettingsForSource('flagSettings') ?? null),
    policySettings:
      overrides && 'policySettings' in overrides
        ? (overrides.policySettings ?? null)
        : (getSettingsForSource('policySettings') ?? null),
  }
}

function hasNonEmptyRecord(obj: unknown): boolean {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    Object.keys(obj as Record<string, unknown>).length > 0
  )
}

/**
 * Official 2.1.349 (#414): Determine whether an interactive session should
 * skip loading / materializing an uninstalled plugin that is enabled only by
 * the project's `enabledPlugins` when the project configures
 * `extraKnownMarketplaces`.
 */
export function shouldSkipUninstalledProjectEnabledPlugin(opts: {
  pluginId: string
  isInteractive: boolean
  isInstalled: boolean
  settings?: ProjectPluginTrustSettings
}): boolean {
  if (!opts.isInteractive || opts.isInstalled) {
    return false
  }
  const s = readTrustSettings(opts.settings)
  const enabledInTrustedSource =
    s.userSettings?.enabledPlugins?.[opts.pluginId] === true ||
    s.flagSettings?.enabledPlugins?.[opts.pluginId] === true ||
    s.policySettings?.enabledPlugins?.[opts.pluginId] === true
  if (enabledInTrustedSource) {
    return false
  }
  const enabledInProject =
    s.projectSettings?.enabledPlugins?.[opts.pluginId] === true ||
    s.localSettings?.enabledPlugins?.[opts.pluginId] === true
  if (!enabledInProject) {
    return false
  }
  const projectHasExtraMarketplaces =
    hasNonEmptyRecord(s.projectSettings?.extraKnownMarketplaces) ||
    hasNonEmptyRecord(s.localSettings?.extraKnownMarketplaces)
  return projectHasExtraMarketplaces
}

/**
 * Official 2.1.349 (#415): Determine whether startup must refuse to download
 * a plugin listed in the user's own `enabledPlugins` because either:
 * 1. Only the project (`projectSettings`/`localSettings`) declares its
 *    marketplace under `extraKnownMarketplaces` (not user/flag/policy or the
 *    official marketplace), OR
 * 2. The project sets custom `env` variables (which could redirect git/proxy/
 *    TLS/PATH during startup download).
 */
export function evaluateUserEnabledPluginStartupDownload(
  pluginId: string,
  settings?: ProjectPluginTrustSettings,
): {
  allowed: boolean
  reason?: 'project_only_marketplace' | 'project_custom_env'
} {
  const s = readTrustSettings(settings)
  // Managed policy plugins follow managed-policy trust rules, not user-only guard
  if (s.policySettings?.enabledPlugins?.[pluginId] === true) {
    return { allowed: true }
  }
  const enabledInUser = s.userSettings?.enabledPlugins?.[pluginId] === true
  if (!enabledInUser) {
    return { allowed: true }
  }

  // Condition 2: project sets custom environment variables
  if (
    hasNonEmptyRecord(s.projectSettings?.env) ||
    hasNonEmptyRecord(s.localSettings?.env)
  ) {
    return { allowed: false, reason: 'project_custom_env' }
  }

  // Condition 1: only the project declares this plugin's marketplace
  const { marketplace } = parsePluginIdentifier(pluginId)
  if (!marketplace || marketplace === OFFICIAL_MARKETPLACE_NAME) {
    return { allowed: true }
  }
  const declaredInTrusted =
    Boolean(s.policySettings?.extraKnownMarketplaces?.[marketplace]) ||
    Boolean(s.flagSettings?.extraKnownMarketplaces?.[marketplace]) ||
    Boolean(s.userSettings?.extraKnownMarketplaces?.[marketplace])
  const declaredInProject =
    Boolean(s.projectSettings?.extraKnownMarketplaces?.[marketplace]) ||
    Boolean(s.localSettings?.extraKnownMarketplaces?.[marketplace])

  if (declaredInProject && !declaredInTrusted) {
    return { allowed: false, reason: 'project_only_marketplace' }
  }

  return { allowed: true }
}

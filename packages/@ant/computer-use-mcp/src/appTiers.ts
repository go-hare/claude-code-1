/**
 * Official 2.1.336 (#212) `iso` / `Ur` / `nWt` / `L6r` / `Wma` / `jma`
 * (`chunk-fz57an77.js@38723-39600`):
 *
 * 3-tier safety clamping (`read: 0, click: 1, full: 2`) for:
 * - Browsers & trading platforms -> `'read'`
 * - Remote desktops / VMs / mirrored phones when `holdRemoteDesktops` -> `'read'`
 * - `com.anthropic.claudefordesktop.artifact-app.*` -> `'read'`
 * - Terminals / IDEs -> `'click'`
 */
import {
  categoryToTier,
  type DeniedCategory,
  getDeniedCategoryForApp,
  isPolicyDenied,
} from './deniedApps.js'
import type { AppGrant, CuAppPermTier } from './types.js'

export const APP_TIER_RANK: Readonly<Record<CuAppPermTier, number>> = {
  read: 0,
  click: 1,
  full: 2,
}

export const ARTIFACT_APP_BUNDLE_PREFIX =
  'com.anthropic.claudefordesktop.artifact-app.'

export type ExtendedAppCategory = DeniedCategory | 'remote_desktop'

const REMOTE_DESKTOP_BUNDLE_IDS = new Set([
  'com.apple.screensharing',
  'com.apple.remotedesktop',
  'com.apple.screenmirroring',
  'com.apple.iphone.mirroring',
  'com.microsoft.rdc.macos',
  'com.microsoft.rdc.osx',
  'com.teamviewer.teamviewer',
  'com.philandro.anydesk',
  'com.realvnc.vncviewer',
  'com.parsec.client',
  'com.parallels.desktop.console',
  'com.vmware.fusion',
  'com.utmapp.utm',
  'org.virtualbox.app.virtualboxvm',
  'com.citrix.receiver.nomas',
  'com.rustdesk.rustdesk',
  'com.splashtop.splashtop-business',
  'com.chrome.remote-desktop',
])

const REMOTE_DESKTOP_NAME_SUBSTRINGS = [
  'screen sharing',
  'remote desktop',
  'iphone mirroring',
  'teamviewer',
  'anydesk',
  'vnc viewer',
  'realvnc',
  'tigervnc',
  'parsec',
  'parallels desktop',
  'vmware fusion',
  'virtualbox',
  'citrix workspace',
  'rustdesk',
  'splashtop',
  'mstsc',
  'windows app',
]

export function isRemoteDesktopApp(
  bundleId: string | undefined,
  displayName: string,
): boolean {
  if (bundleId) {
    const lowerId = bundleId.toLowerCase()
    if (REMOTE_DESKTOP_BUNDLE_IDS.has(lowerId)) return true
  }
  const lowerName = displayName.toLowerCase()
  const compactName = lowerName.replace(/\s+/g, '')
  return REMOTE_DESKTOP_NAME_SUBSTRINGS.some(
    sub =>
      lowerName.includes(sub) || compactName.includes(sub.replace(/\s+/g, '')),
  )
}

/**
 * Official `nWt(bundleId, displayName, holdRemoteDesktops = false)`:
 * Classifies an app including `'remote_desktop'` when `holdRemoteDesktops` is enabled.
 */
export function classifyAppSafetyCategory(
  bundleId: string | undefined,
  displayName: string,
  holdRemoteDesktops = false,
): ExtendedAppCategory | null {
  if (holdRemoteDesktops && isRemoteDesktopApp(bundleId, displayName)) {
    return 'remote_desktop'
  }
  return getDeniedCategoryForApp(bundleId, displayName)
}

/**
 * Official `L6r(bundleId, displayName, holdRemoteDesktops = false)`:
 * Computes the maximum permissible tier for an app.
 */
export function getMaxTierForApp(
  bundleId: string | undefined,
  displayName: string,
  holdRemoteDesktops = false,
): CuAppPermTier {
  if (bundleId?.startsWith(ARTIFACT_APP_BUNDLE_PREFIX)) {
    return 'read'
  }
  const category = classifyAppSafetyCategory(
    bundleId,
    displayName,
    holdRemoteDesktops,
  )
  if (category === 'remote_desktop') {
    return 'read'
  }
  return categoryToTier(category)
}

/**
 * Official `Wma(a, b)`: return the lower (more restrictive) of two tiers.
 */
export function clampAppTier(
  requested: CuAppPermTier | undefined,
  maxAllowed: CuAppPermTier | undefined,
): CuAppPermTier {
  const a: CuAppPermTier = requested ?? 'full'
  const b: CuAppPermTier = maxAllowed ?? 'full'
  return APP_TIER_RANK[a] <= APP_TIER_RANK[b] ? a : b
}

export interface ClampAllowedAppsOptions {
  holdRemoteDesktops?: boolean
  forceFullTier?: boolean
  isOutsideAllowedApps?: (bundleId: string) => boolean
}

/**
 * Official `jma(allowedApps, userDeniedBundleIds, opts)`:
 * Filters out user-denied & policy-denied apps and clamps every remaining
 * grant's tier down to `getMaxTierForApp` (never upgrading an existing lower tier).
 */
export function clampAllowedAppGrants(
  apps: readonly AppGrant[],
  userDeniedBundleIds: readonly string[],
  opts: ClampAllowedAppsOptions = {},
): {
  allowedApps: AppGrant[]
  policyDeniedBundleIds: string[]
} {
  const userDeniedSet = new Set(userDeniedBundleIds.map(id => id.toLowerCase()))
  const isUserDenied = (bundleId: string): boolean =>
    userDeniedSet.has(bundleId.toLowerCase()) ||
    opts.isOutsideAllowedApps?.(bundleId) === true

  const policyDeniedBundleIds: string[] = []
  const clamped: AppGrant[] = []

  for (const app of apps) {
    if (isUserDenied(app.bundleId)) {
      continue
    }
    if (isPolicyDenied(app.bundleId, app.displayName)) {
      policyDeniedBundleIds.push(app.bundleId)
      continue
    }
    if (opts.forceFullTier) {
      clamped.push({ ...app, tier: 'full' })
      continue
    }
    const maxTier = getMaxTierForApp(
      app.bundleId,
      app.displayName,
      opts.holdRemoteDesktops === true,
    )
    const nextTier = clampAppTier(app.tier, maxTier)
    clamped.push(nextTier === app.tier ? app : { ...app, tier: nextTier })
  }

  return {
    allowedApps: clamped,
    policyDeniedBundleIds,
  }
}

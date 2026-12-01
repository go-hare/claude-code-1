import { getDynamicConfig_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  formatGrantAmount,
  getCachedOverageCreditGrant,
} from '../services/api/overageCreditGrant.js'
import { getGlobalConfig } from './config.js'

export type DesktopUpsellConfig = {
  enable_shortcut_tip: boolean
  enable_startup_dialog: boolean
}

const DESKTOP_UPSELL_DEFAULT: DesktopUpsellConfig = {
  enable_shortcut_tip: false,
  enable_startup_dialog: false,
}

export function getDesktopUpsellConfig(): DesktopUpsellConfig {
  return getDynamicConfig_CACHED_MAY_BE_STALE(
    'tengu_desktop_upsell',
    DESKTOP_UPSELL_DEFAULT,
  )
}

const OVERAGE_CREDIT_MAX_IMPRESSIONS = 3

/**
 * Whether to show the overage credit upsell on any surface.
 *
 * Eligibility comes entirely from the backend GET /overage_credit_grant
 * response — the CLI doesn't replicate tier/threshold/role checks. The
 * backend returns available: false for Team members who aren't admins,
 * so they don't see an upsell they can't act on.
 *
 * isEligibleForOverageCreditGrant — just the backend eligibility. Use for
 *   persistent reference surfaces (/usage) where the info should show
 *   whenever eligible, no impression cap.
 * shouldShowOverageCreditUpsell — adds the 3-impression cap and
 *   hasVisitedExtraUsage dismiss. Use for promotional surfaces
 *   (welcome feed, tips).
 */
export function isEligibleForOverageCreditGrant(): boolean {
  const info = getCachedOverageCreditGrant()
  if (!info || !info.available || info.granted) return false
  return formatGrantAmount(info) !== null
}

export function shouldShowOverageCreditUpsell(): boolean {
  if (!isEligibleForOverageCreditGrant()) return false

  const config = getGlobalConfig()
  if (config.hasVisitedExtraUsage) return false
  if (
    (config.overageCreditUpsellSeenCount ?? 0) >= OVERAGE_CREDIT_MAX_IMPRESSIONS
  ) {
    return false
  }

  return true
}

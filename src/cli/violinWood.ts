/**
 * densable 2.1.283 violin GrowthBook gates (`SB`, `f_n`, `_kr`, `ykr`, `S9`).
 *
 * Core `Wd` / `es` (`tengu_violin_wood` + `tengu_violin_pegbox`) gates live in
 * `src/utils/violinWoodCore.ts` and are re-exported below.
 *
 * `x(flag, false)` twin: getFeatureValue_CACHED_MAY_BE_STALE.
 * `Bu(flag)` twin: checkGate_CACHED_OR_BLOCKING.
 * `SB` @180782560 = `Wd()&&u()` — `u` is `tengu_violin_strad`.
 * `f_n` @202311992 = `Wd()&&Bu("tengu_violin_chinrest")`.
 * `_kr` @181393695 = `x("tengu_violin_bassbar", true) !== false`.
 * `ykr` @181393596 = `x("tengu_eventual_haven", true) !== false`.
 * `S9` @200268182 = `es()&&x("tengu_violin_bridgepin", false)` — rXe repository-trust poll.
 * Do not land amati (iGo/bzn).
 */

import {
  checkGate_CACHED_OR_BLOCKING,
  getFeatureValue_CACHED_MAY_BE_STALE,
} from '../services/analytics/growthbook.js'
import {
  isViolinWoodEnabled,
  isViolinWoodEnabledSync,
} from '../utils/violinWoodCore.js'

export { isViolinWoodEnabled, isViolinWoodEnabledSync }

const VIOLIN_STRAD = 'tengu_violin_strad'
const VIOLIN_CHINREST = 'tengu_violin_chinrest'
const VIOLIN_BASSBAR = 'tengu_violin_bassbar'
const VIOLIN_HAVEN = 'tengu_eventual_haven'
const VIOLIN_BRIDGEPIN = 'tengu_violin_bridgepin'

/** gold `u` @180782279 — `Bu("tengu_violin_strad")`. */
export async function isViolinStradEnabled(): Promise<boolean> {
  try {
    return await checkGate_CACHED_OR_BLOCKING(VIOLIN_STRAD)
  } catch {
    return false
  }
}

/** gold `s` @180782320 — sync strad. */
export function isViolinStradEnabledSync(): boolean {
  try {
    return getFeatureValue_CACHED_MAY_BE_STALE(VIOLIN_STRAD, false)
  } catch {
    return false
  }
}

/** gold `SB` @180782560 — `Wd()&&u()`. */
export async function isSettingsToCloudEnabled(): Promise<boolean> {
  return (await isViolinWoodEnabled()) && (await isViolinStradEnabled())
}

/** gold `Bu("tengu_violin_chinrest")`. */
export async function isViolinChinrestEnabled(): Promise<boolean> {
  try {
    return await checkGate_CACHED_OR_BLOCKING(VIOLIN_CHINREST)
  } catch {
    return false
  }
}

/** gold `f_n` @202311992 — `Wd()&&Bu("tengu_violin_chinrest")`. */
export async function isHostedServeDialogsEnabled(): Promise<boolean> {
  try {
    return (await isViolinWoodEnabled()) && (await isViolinChinrestEnabled())
  } catch {
    return false
  }
}

/** gold `_kr` @181393695 — `x("tengu_violin_bassbar", true) !== false`. */
export function isViolinBassbarEnabledSync(): boolean {
  try {
    return (
      getFeatureValue_CACHED_MAY_BE_STALE(VIOLIN_BASSBAR, true as boolean) !==
      false
    )
  } catch {
    return false
  }
}

/** gold `ykr` @181393596 — `x("tengu_eventual_haven", true) !== false`. */
export function isEventualHavenEnabledSync(): boolean {
  try {
    return (
      getFeatureValue_CACHED_MAY_BE_STALE(VIOLIN_HAVEN, true as boolean) !==
      false
    )
  } catch {
    return false
  }
}

/** gold `o` @200268150 — `x("tengu_violin_bridgepin", false)`. */
export function isViolinBridgepinEnabledSync(): boolean {
  try {
    return getFeatureValue_CACHED_MAY_BE_STALE(VIOLIN_BRIDGEPIN, false)
  } catch {
    return false
  }
}

/** gold `S9` @200268182 — `es()&&o()` for rXe. */
export function isRepositoryTrustPollEnabled(): boolean {
  return isViolinWoodEnabledSync() && isViolinBridgepinEnabledSync()
}

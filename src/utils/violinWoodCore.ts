/**
 * densable 2.1.283 `Wd` / `es` @180782505 — `tengu_violin_wood` GB gate.
 * Extracted from `src/cli/violinWood.ts` so `src/utils/` and `src/services/`
 * callers do not depend on `src/cli/`.
 *
 * Gold SEA `/tmp/official-283/package/claude`:
 *   async function Wd(){try{return await Bu("tengu_violin_wood")&&(!n()||await i())}catch{return!1}}
 *   function es(){try{return x("tengu_violin_wood",!1)&&(!n()||l())}catch{return!1}}
 *   n() = CLAUDE_CODE_ENTRYPOINT==="remote_desktop"
 *   i()/l() = Bu/x("tengu_violin_pegbox")
 *
 * `x(flag, false)` twin: getFeatureValue_CACHED_MAY_BE_STALE.
 * `Bu(flag)` twin: checkGate_CACHED_OR_BLOCKING.
 */

import {
  checkGate_CACHED_OR_BLOCKING,
  getFeatureValue_CACHED_MAY_BE_STALE,
} from '../services/analytics/growthbook.js'

const VIOLIN_WOOD = 'tengu_violin_wood'
const VIOLIN_PEGBOX = 'tengu_violin_pegbox'

function isRemoteDesktopEntrypoint(): boolean {
  return process.env.CLAUDE_CODE_ENTRYPOINT === 'remote_desktop'
}

/** gold `es` @180782505 — sync `x("tengu_violin_wood", false)`. */
export function isViolinWoodEnabledSync(): boolean {
  try {
    return (
      getFeatureValue_CACHED_MAY_BE_STALE(VIOLIN_WOOD, false) &&
      (!isRemoteDesktopEntrypoint() ||
        getFeatureValue_CACHED_MAY_BE_STALE(VIOLIN_PEGBOX, false))
    )
  } catch {
    return false
  }
}

/** gold `Wd` @180782399 — async `Bu("tengu_violin_wood")`. */
export async function isViolinWoodEnabled(): Promise<boolean> {
  try {
    return (
      (await checkGate_CACHED_OR_BLOCKING(VIOLIN_WOOD)) &&
      (!isRemoteDesktopEntrypoint() ||
        (await checkGate_CACHED_OR_BLOCKING(VIOLIN_PEGBOX)))
    )
  } catch {
    return false
  }
}

import { isEnvTruthy } from './envUtils.js'
import { getCanonicalName } from './model/getCanonicalName.js'

import { is1mContextEnvDisabled } from './residualFinalEnvGates.js'
/**
 * Check if 1M context is disabled via environment variable.
 * Used by C4E admins to disable 1M context for HIPAA compliance.
 */
export function is1mContextDisabled(): boolean {
  // Official DISABLE_1M_CONTEXT densable.
  return is1mContextEnvDisabled()
}

export function has1mContext(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  return /\[1m\]/i.test(model)
}

// @[MODEL LAUNCH]: Update this pattern if the new model supports 1M context
// densable $q / supports_1m_beta catalog: opus-4-6/4-7/4-8 + sonnet 4/5 family
// densable 2.1.223 #16: not only this list — capability / [1m] / ant windows
// also clamp under DISABLE_1M via getContextWindowForModel final clamp.
export function modelSupports1M(model: string): boolean {
  if (is1mContextDisabled()) {
    return false
  }
  const canonical = getCanonicalName(model)
  return (
    canonical.includes('claude-sonnet-5') ||
    canonical.includes('claude-sonnet-4') ||
    canonical.includes('opus-4-6') ||
    canonical.includes('opus-4-7') ||
    canonical.includes('opus-4-8') ||
    // densable 2.1.223 #16 — newer native 1M Claude families beyond fixed 4.x list
    canonical.includes('opus-5') ||
    canonical.includes('fable')
  )
}

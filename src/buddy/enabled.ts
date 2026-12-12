import { feature } from 'bun:bundle'
import { isEnvTruthy } from '../utils/envUtils.js'

import { resolveBuddyEnvOverride } from '../utils/residualFinalEnvGates.js'
export const BUDDY_ENABLE_ENV_VAR = 'CLAUDE_CODE_ENABLE_BUDDY'

export function isBuddyEnabled(): boolean {
  // Official ENABLE_BUDDY densable pure env half.
  let envOverride: boolean | null = resolveBuddyEnvOverride()
  if (envOverride === false) return false

  if (feature('BUDDY')) return true

  if (process.env.USER_TYPE !== 'ant') {
    return true
  }

  return envOverride === true
}

import { isEnvTruthy } from './envUtils.js'
import { isOpus47FastModeEnabled } from './residualMoreEnvGates.js'

import { isFastModeDisabled } from './residualFinalEnvGates.js'
export function isFastModeEnabled(): boolean {
  // Official DISABLE_FAST_MODE densable.
  if (isFastModeDisabled()) return false
  // Official CLAUDE_CODE_ENABLE_OPUS_4_7_FAST_MODE documents force-on;
  // default is already on when not disabled (env string kept for inventory).
  void isOpus47FastModeEnabled()
  return true
}

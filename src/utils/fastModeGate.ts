import { isEnvTruthy } from './envUtils.js'
import { isOpus47FastModeEnabled } from './residualMoreEnvGates.js'

export function isFastModeEnabled(): boolean {
  // Official DISABLE_FAST_MODE densable.
  try {
    const { isFastModeDisabled } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./residualFinalEnvGates.js') as typeof import('./residualFinalEnvGates.js')
    if (isFastModeDisabled()) return false
  } catch {
    if (isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_FAST_MODE)) {
      return false
    }
  }
  // Official CLAUDE_CODE_ENABLE_OPUS_4_7_FAST_MODE documents force-on;
  // default is already on when not disabled (env string kept for inventory).
  void isOpus47FastModeEnabled()
  return true
}

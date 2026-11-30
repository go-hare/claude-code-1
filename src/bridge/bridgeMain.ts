import { printHelp } from './main/cliArgs.js'
import { runBridgeHeadlessImpl } from './main/headlessMain.js'
import { bridgeMainImpl } from './main/interactiveMain.js'
import type { HeadlessBridgeOpts } from './main/types.js'

export {
  formatForkSessionTitle,
  resolveForkSessionTitle,
} from './createSession.js'
export { runBridgeLoop } from './main/bridgeLoop.js'
export {
  askRemoteControlQuestion,
  formatUnansweredRemoteControlQuestion,
  parseArgs,
} from './main/cliArgs.js'
export {
  buildShutdownActiveSessionsSnapshot,
  computeSecretRenewalAtMs,
  ForcedStopRateTracker,
  requeueCarriedSessionsOnStart,
  shouldKeepWorktreeOnBridgeShutdown,
} from './main/restartAndShutdown.js'
export {
  createBridgeSessionsWatch,
  parseBridgeWatchFrame,
} from './main/sessionsWatch.js'
export {
  BRIDGE_EXIT_CODE_REGISTRATION_FAILED,
  BRIDGE_EXIT_CODE_SELF_STOP,
  BridgeHeadlessPermanentError,
  type BridgeRestartConfig,
  type HeadlessBridgeOpts,
  resolveBridgeExitCode,
} from './main/types.js'

export async function printRemoteControlHelp(): Promise<void> {
  return printHelp()
}

export async function bridgeMain(args: string[]): Promise<void> {
  return bridgeMainImpl(args)
}

export async function runBridgeHeadless(
  opts: HeadlessBridgeOpts,
  signal: AbortSignal,
): Promise<void> {
  return runBridgeHeadlessImpl(opts, signal)
}

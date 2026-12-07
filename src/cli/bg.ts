/**
 * Re-export barrel for background session CLI helpers & handlers.
 * Implementations live in `src/daemon/bg/` and `src/daemon/bgHandlers.ts`.
 */
import { registerAgentsViewOpener } from '../daemon/bg/agentsViewOpener.js'

registerAgentsViewOpener?.(async () => {
  const { agentsMain } = await import('./agents.js')
  await agentsMain([])
})

export {
  backgroundSessionVerbIndex,
  eagerFirstOperand,
  findRootFlagIndex,
  hasBackgroundFlag,
  hasRootFlag,
  mayDispatchSubcommand,
} from '../daemon/bg/argv.js'
export {
  attachHandler,
  extractAddDirValues,
  f6e,
  findSession,
  findUntrustedBgAddDir,
  gP,
  handleBgStart,
  killHandler,
  listLiveSessions,
  logsHandler,
  psHandler,
  rankJobNameMatch,
  respawnHandler,
  rewriteBgAddDirArgv,
  rmHandler,
  type SessionEntry,
  stopBgJobHandler,
} from '../daemon/bgHandlers.js'

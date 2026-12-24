/**
 * Official print-mode background wait ceiling (dEf / pEf / ONb / B6o).
 *
 * When `-p` drains commands and background agents are still running, wait up to
 * CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS (default 600_000). Set to 0 to wait
 * indefinitely. After the ceiling, official winds down with a 5s grace (B6o)
 * then stops waiting / kills shells.
 *
 * Pure core helpers live in `src/utils/printBgWaitCore.ts` and are re-exported
 * here for 100% backwards compatibility.
 */

export {
  advanceSharedPrintBgWaitFirstIdle,
  canReportSessionIdleWithBgActivity,
  classifyPrintWindDownKind,
  collectPendingPrintBgTasks,
  createThrottledHostProbe,
  findStaleFallbackWakeupIds,
  formatPrintBgWaitCeilingMessage,
  formatPrintBgWaitHostGoneMessage,
  formatPrintWindDownMessage,
  formatPrintWindDownObserverMessage,
  formatPrintWindDownOtherMessage,
  formatPrintWindDownShellMessage,
  getPrintBgWaitCeilingMs,
  hasPendingSessionWakeup,
  isArmedMonitorTask,
  isBackgroundedLocalBashTask,
  isBgTasksReportRunningEnabled,
  isPrintBgTaskStillPending,
  isPrintBgWaitForeverTask,
  isPrintHostGoneDetectionEnabled,
  nextPrintBgWaitGate,
  type PendingPrintBgTaskCandidate,
  PRINT_BG_WAIT_CEILING_MS_DEFAULT,
  PRINT_BG_WAIT_GRACE_MS,
  PRINT_HOST_PROBE_INTERVAL_MS,
  type PrintBgWaitGateInput,
  type PrintBgWaitGateResult,
  type PrintBgWaitTask,
  type PrintWindDownKind,
  SCHEDULED_WAKEUP_HOLD_GRACE_MS,
  shouldApplyPrintBgWaitCeiling,
  shouldGiveUpForHostGone,
  shouldKeepSessionRunningOnDrain,
} from '../utils/printBgWaitCore.js'

/**
 * Official 2.1.328 (#670) `tengu_print_ceiling_stop_agents` (default `true`):
 * whether exceeding `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` actively stops
 * remaining background subagents (and those they are waiting for).
 */
export function shouldStopAgentsOnPrintBgCeiling(gbValue?: boolean): boolean {
  if (gbValue !== undefined) return gbValue
  try {
    const { getFeatureValue_CACHED_MAY_BE_STALE } =
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('../services/analytics/growthbook.js') as typeof import('../services/analytics/growthbook.js')
    return getFeatureValue_CACHED_MAY_BE_STALE(
      'tengu_print_ceiling_stop_agents',
      true,
    )
  } catch {
    return true
  }
}

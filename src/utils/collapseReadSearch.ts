/**
 * Read/search/bash/MCP tool collapsing, thinking narration & clock helpers,
 * spinner store (`Ihr`), client-data capability cache (`D2`/`Qrr`), silent-turn
 * reminder, and collapsed summary formatting.
 *
 * Thin facade re-exporting cohesive submodules under `src/utils/collapseReadSearch/`.
 */

export {
  commandAsHint,
  getDisplayMessageFromCollapsed,
  getSearchExtraToolsOrReadInfo,
  getSearchOrReadFromContent,
  getToolSearchOrReadInfo,
  getToolUseIdsFromCollapsedGroup,
  hasAnyToolInProgress,
  MAX_HINT_LINES,
} from './collapseReadSearch/toolClassification.js'

export {
  LEFTOVER_HX_GUTTER,
  LEFTOVER_HX_MAX_LINES,
  LEFTOVER_SS_HOLD_MS,
  leftoverHx,
  leftoverJg,
  leftoverJle,
  leftoverLastThinkingAtMs,
  leftoverTr,
  leftoverTut,
  leftoverXut,
  leftoverZcMs,
  THOUGHT_FOR_MS_CAP,
} from './collapseReadSearch/thinking.js'

export type { LeftoverIhrSlice } from './collapseReadSearch/spinnerStore.js'
export {
  LEFTOVER_IHR_SESSION_START,
  leftoverHhr,
  leftoverHhrSetMode,
  leftoverIhr,
  leftoverIhrApplyCompactProgress,
  leftoverIhrApplyEvent,
  leftoverIhrBind,
  leftoverIhrEvict,
  leftoverIhrGet,
  leftoverIhrHas,
  leftoverIhrMarkStoreMounted,
  leftoverIhrPeek,
  leftoverIhrPhn,
  leftoverIhrReleaseStore,
  leftoverIhrRequireStore,
  leftoverIhrRetainStore,
  leftoverIhrSanitizeRetry,
  leftoverIhrStampTurnEffort,
  leftoverIhrStartXe,
  leftoverIhrSubscribe,
  leftoverIhrUxe,
} from './collapseReadSearch/spinnerStore.js'

export {
  clearClientDataFetches,
  fetchesClientDataEnabled,
  leftoverBe,
  leftoverD2,
  leftoverD2HydrateFromDisk,
  leftoverD2SetClientData,
  leftoverGrr,
  leftoverQrr,
  leftoverQrrCacheKeyNow,
  leftoverQrrHasTimedSlot,
  leftoverQrrInstallCacheKey,
  leftoverQrrInstallClientData,
  leftoverQrrInstallOverride,
  leftoverQrrInstallReadGate,
  leftoverQrrInstallStaleMatch,
  leftoverQrrInstallStrictReadGate,
  leftoverQrrSeedWindow,
  leftoverQrrSetCacheKey,
  leftoverQrrSetOverride,
  leftoverQrrSetReadGate,
  leftoverQrrSetSlots,
  leftoverQrrSetStaleMatchGetter,
  leftoverQrrSetStrictReadGate,
  leftoverQrrSetWindowSeed,
  leftoverQrrStrict,
  leftoverQuizzicalShore,
  peekClientDataFetch,
  setFetchesClientData,
  trackClientDataFetch,
} from './collapseReadSearch/clientData.js'

export {
  leftoverSilentTurnFocusOff,
  leftoverSilentTurnReminder,
  leftoverSilentTurnReminderAttachments,
  leftoverSilentTurnReminderText,
} from './collapseReadSearch/silentTurnReminder.js'

export {
  collapseReadSearchGroups,
  LeftoverCollapseCache,
} from './collapseReadSearch/collapseGroups.js'

export {
  getSearchReadSummaryText,
  summarizeRecentActivities,
} from './collapseReadSearch/summaryText.js'

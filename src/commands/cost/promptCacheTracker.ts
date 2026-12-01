/**
 * Re-export barrel for live prompt-cache tracker.
 * Implementation lives in `src/utils/promptCacheTrackerCore.ts`.
 */
export {
  clearPromptCacheOnSessionSwitch,
  estimatePromptCacheRecacheTokens,
  expectPromptCacheDrop,
  getPromptCacheSessionBag,
  MAIN_PROMPT_CACHE_SCOPE,
  PROMPT_CACHE_TTL_MS,
  type PromptCacheEntry,
  type PromptCacheOutcome,
  type PromptCacheRecordInput,
  PromptCacheSessionBag,
  type PromptCacheSummary,
  PromptCacheTracker,
  type PromptCacheTtlLabel,
  recordPromptCacheFromUsage,
  recordPromptCacheUsage,
  resetPromptCacheSessionBagForTests,
  resolvePromptCacheRecordTtl,
  shouldRecordMainPromptCache,
  summarizePromptCache,
  touchPromptCache,
} from '../../utils/promptCacheTrackerCore.js'

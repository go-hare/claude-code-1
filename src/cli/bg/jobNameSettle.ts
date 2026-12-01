/**
 * Re-export barrel for background job-name settle helpers.
 * Implementation lives in `src/utils/bgJobNameSettle.ts`.
 */
export {
  allocateNumberedJobName,
  JOB_NAME_GENERATION_RE,
  type JobNameGeneration,
  parseJobNameGeneration,
  SEED_NAME_SETTLE_TIMEOUT_MS,
  type SettleBackgroundSeedNameDeps,
  settleBackgroundSeedName,
} from '../../utils/bgJobNameSettle.js'

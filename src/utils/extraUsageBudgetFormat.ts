import { formatResetTime } from './format.js'

/**
 * Official 2.1.326 (#264) `Z7s`: format the reset-time suffix for a pooled
 * group budget (`overageScope === 'group_pool'`) when `overageResetsAt` is in
 * the future and the rate limit is overage/unset.
 */
export function formatGroupPoolBudgetResetSuffix(
  info: {
    overageScope?: string
    rateLimitType?: string
    overageResetsAt?: number
  },
  nowMs: number = Date.now(),
): string {
  if (info.overageScope !== 'group_pool') return ''
  if (info.rateLimitType && info.rateLimitType !== 'overage') return ''
  if (
    typeof info.overageResetsAt !== 'number' ||
    !Number.isFinite(info.overageResetsAt) ||
    info.overageResetsAt * 1000 <= nowMs
  ) {
    return ''
  }
  const formatted = formatResetTime(info.overageResetsAt, false)
  return formatted ? ` · resets ${formatted}` : ''
}

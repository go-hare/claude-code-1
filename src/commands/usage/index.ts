import { getIsNonInteractiveSession } from '../../bootstrap/state.js'
import type { Command } from '../../commands.js'
import {
  deduplicateResponseUsageEntries,
  type ResponseUsageEntryLike,
} from '../../cost-tracker.js'
import type { LocalCommandCall } from '../../types/command.js'

export type DeduplicatedUsageTotals = {
  responseCount: number
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
}

/**
 * Official 2.1.354 (#90): aggregate `/usage` Stats token totals with response
 * deduplication by message/request ID so each API response counts once.
 */
export function aggregateDeduplicatedUsageStats(
  entries: readonly ResponseUsageEntryLike[],
): DeduplicatedUsageTotals {
  const unique = deduplicateResponseUsageEntries(entries)
  const totals: DeduplicatedUsageTotals = {
    responseCount: unique.length,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  }
  for (const entry of unique) {
    const u = entry.usage ?? entry.message?.usage
    if (!u) continue
    totals.inputTokens += u.input_tokens ?? 0
    totals.outputTokens += u.output_tokens ?? 0
    totals.cacheReadInputTokens += u.cache_read_input_tokens ?? 0
    totals.cacheCreationInputTokens += u.cache_creation_input_tokens ?? 0
  }
  return totals
}

export type UsageRateLimitEntry = {
  utilization: number | null
  resets_at?: string | number | null
}

export type UsageRateLimitsInput = {
  five_hour?: UsageRateLimitEntry | null
  seven_day?: UsageRateLimitEntry | null
  seven_day_sonnet?: UsageRateLimitEntry | null
  model_scoped?: Array<UsageRateLimitEntry & { display_name: string }>
}

function formatUtilizationPct(utilization: number): string {
  const pct =
    utilization <= 1 ? Math.round(utilization * 100) : Math.round(utilization)
  return `${pct}% used`
}

/**
 * Official 2.1.337 (`chunk-pbtz7kjz.js` `formatRateLimits`):
 * Format non-interactive rate limit summary lines.
 */
export function formatUsageRateLimitsText(
  rateLimits: UsageRateLimitsInput | null | undefined,
  subscriptionType?: string | null,
): string | null {
  if (!rateLimits) return null
  const includeSonnet =
    subscriptionType === 'max' ||
    subscriptionType === 'team' ||
    subscriptionType === null ||
    subscriptionType === undefined
  const entries: Array<{ title: string; limit?: UsageRateLimitEntry | null }> =
    [
      { title: 'Current session', limit: rateLimits.five_hour },
      { title: 'Current week (all models)', limit: rateLimits.seven_day },
      ...(includeSonnet
        ? [
            {
              title: 'Current week (Sonnet only)',
              limit: rateLimits.seven_day_sonnet,
            },
          ]
        : []),
      ...(rateLimits.model_scoped ?? []).map(item => ({
        title: `Current week (${item.display_name})`,
        limit: item,
      })),
    ]
  const lines: string[] = []
  for (const { title, limit } of entries) {
    if (
      !limit ||
      limit.utilization === null ||
      !Number.isFinite(limit.utilization)
    ) {
      continue
    }
    const resetSuffix =
      limit.resets_at !== undefined && limit.resets_at !== null
        ? ` · resets ${String(limit.resets_at)}`
        : ''
    lines.push(
      `${title}: ${formatUtilizationPct(limit.utilization)}${resetSuffix}`,
    )
  }
  return lines.length > 0 ? lines.join('\n') : null
}

/**
 * Official 2.1.337 (`chunk-pbtz7kjz.js` `V` + prompt-cache cost line):
 * Non-interactive `/usage` (`/cost`, `/stats`) text formatter.
 */
export const runUsageNonInteractive: LocalCommandCall = async () => {
  const [
    { formatTotalCost },
    { currentLimits },
    { isClaudeAISubscriber },
    { formatPromptCacheCostLine },
  ] = await Promise.all([
    import('../../cost-tracker.js'),
    import('../../services/claudeAiLimits.js'),
    import('../../utils/auth.js'),
    import('../../utils/promptCacheStatusCore.js'),
  ])

  const appendPromptCacheLine = (text: string): string => {
    const line = formatPromptCacheCostLine()
    return line === null ? text : `${text}\n${line}`
  }

  if (isClaudeAISubscriber()) {
    let value = currentLimits.isUsingOverage
      ? 'You are currently using your overages to power your Claude Code usage. We will automatically switch you back to your subscription rate limits when they reset'
      : 'You are currently using your subscription to power your Claude Code usage'
    if (
      typeof currentLimits.utilization === 'number' &&
      Number.isFinite(currentLimits.utilization)
    ) {
      const rateLimitText = formatUsageRateLimitsText(
        currentLimits.rateLimitType === 'seven_day'
          ? {
              seven_day: {
                utilization: currentLimits.utilization,
                resets_at: currentLimits.resetsAt ?? null,
              },
            }
          : {
              five_hour: {
                utilization: currentLimits.utilization,
                resets_at: currentLimits.resetsAt ?? null,
              },
            },
      )
      if (rateLimitText) {
        value += `\n\n${rateLimitText}`
      }
    }
    if (process.env.USER_TYPE === 'ant') {
      value += `\n\n[ANT-ONLY] Showing cost anyway:\n ${formatTotalCost()}`
    }
    return { type: 'text', value: appendPromptCacheLine(value) }
  }

  return { type: 'text', value: appendPromptCacheLine(formatTotalCost()) }
}

/** Official 2.1.337 `R1e` — interactive `/usage` (`/cost`, `/stats`) command. */
const usage = {
  type: 'local-jsx',
  name: 'usage',
  aliases: ['cost', 'stats'],
  description: 'Show session cost, plan usage, and activity stats',
  immediate: true,
  requires: { ink: true },
  load: () => import('./usage.js'),
} satisfies Command

/** Official 2.1.337 `VCt` — non-interactive `/usage` (`/cost`, `/stats`) text command. */
export const usageNonInteractive = {
  type: 'local',
  name: 'usage',
  aliases: ['cost', 'stats'],
  supportsNonInteractive: true,
  description: 'Show session cost, plan usage, and activity stats',
  menuDescription: 'Show session cost and plan usage',
  isEnabled: () => getIsNonInteractiveSession(),
  get isHidden() {
    return !getIsNonInteractiveSession()
  },
  load: async () => ({ call: runUsageNonInteractive }),
} satisfies Command

export default usage

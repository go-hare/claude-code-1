/**
 * Official 2.1.335 (#85) `chunk-y9t67bh5.js` (`describeHybridCollector`):
 * Format the `/status` Telemetry row describing what the current session is
 * configured to send to an organization's OpenTelemetry collector (or why
 * telemetry is withheld).
 */
import { isEnvTruthy } from '../envUtils.js'

export type HybridCollectorHelperFailureReason =
  | 'not_allowed'
  | 'program_not_verified'
  | 'timed-out'
  | 'non-zero-exit'
  | 'empty'
  | 'unusable_output'
  | (string & {})

export type HybridCollectorConfig = {
  endpoint: string
  organizationUuid?: string
  helperRun?: {
    failure?: {
      reason: HybridCollectorHelperFailureReason
    }
  }
  /** Optional explicit withheld reason (overrides default org/credential check). */
  withheldReason?: string
}

export type DescribeHybridCollectorOpts = {
  env?: NodeJS.ProcessEnv
  /** Override withheld-reason check in callers/tests (`d(collector)`). */
  getWithheldReason?: (collector: HybridCollectorConfig) => string | undefined
}

const HELPER_FAILURE_REASONS: Record<string, string> = {
  not_allowed: "isn't allowed to run here",
  program_not_verified: "isn't allowed to run here",
  'timed-out': 'took too long',
  'non-zero-exit': 'exited with an error',
  empty: 'printed nothing',
  unusable_output: "printed something that can't be used as headers",
}

const OTEL_LOG_CONTENT_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['OTEL_LOG_USER_PROMPTS', 'your prompts'],
  ['OTEL_LOG_ASSISTANT_RESPONSES', "Claude's responses"],
  ['OTEL_LOG_SYSTEM_PROMPTS', 'system prompts'],
  ['OTEL_LOG_TOOL_NAMES', 'tool names'],
  ['OTEL_LOG_TOOL_DETAILS', 'tool details'],
  ['OTEL_LOG_TOOL_CONTENT', 'tool content'],
  ['OTEL_LOG_RAW_API_BODIES', 'full API requests and responses'],
]

/**
 * Official 2.1.335 `se(collector)` (`describeHybridCollector` in `chunk-y9t67bh5.js`):
 * Returns a concise human-readable summary for the `/status` `Telemetry` row.
 */
export function describeHybridCollector(
  collector: HybridCollectorConfig,
  opts?: DescribeHybridCollectorOpts,
): string {
  const host = new URL(collector.endpoint).host
  const withheld =
    collector.withheldReason ?? opts?.getWithheldReason?.(collector)
  if (withheld !== undefined) {
    return `not sent to ${host}: ${withheld}`
  }
  const env = opts?.env ?? process.env
  const included = OTEL_LOG_CONTENT_LABELS.filter(([key]) =>
    isEnvTruthy(env[key]),
  ).map(([, label]) => label)

  const failure = collector.helperRun?.failure
  const parts: string[] = [
    `configured to send to ${host} (set by your organization)`,
    included.length > 0
      ? `including ${included.join(', ')}`
      : 'logging of prompts, responses and tool content is off',
  ]
  if (failure !== undefined) {
    const why = HELPER_FAILURE_REASONS[failure.reason] ?? "couldn't be run"
    parts.push(
      `your organization's headers helper ${why}, so the collector may refuse what is sent; ask your administrator`,
    )
  }
  return parts.join(' \xB7 ')
}

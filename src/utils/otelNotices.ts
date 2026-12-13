import { isEnvTruthy } from './envUtils.js'

const OTEL_SIGNALS = ['metrics', 'logs', 'traces'] as const
type OtelSignal = (typeof OTEL_SIGNALS)[number]

const OTEL_SIGNAL_ENV_SEGMENT: Record<OtelSignal, string> = {
  metrics: 'METRICS',
  logs: 'LOGS',
  traces: 'TRACES',
}

function formatEnList(items: readonly string[]): string {
  return new Intl.ListFormat('en').format(items)
}

function formatOtelMissingEndpointFix(signals: readonly OtelSignal[]): string {
  const endpointVars = signals.map(
    sig => `OTEL_EXPORTER_OTLP_${OTEL_SIGNAL_ENV_SEGMENT[sig]}_ENDPOINT`,
  )
  const exporterVars = signals.map(
    sig => `OTEL_${OTEL_SIGNAL_ENV_SEGMENT[sig]}_EXPORTER`,
  )
  return `Set OTEL_EXPORTER_OTLP_ENDPOINT or ${formatEnList(endpointVars)}, or take otlp out of ${formatEnList(exporterVars)}. Then restart Claude Code.`
}

/**
 * Official 2.1.328 (#544) `O()`: detect when an enabled OpenTelemetry OTLP
 * exporter has no endpoint (or neither endpoint nor protocol), so its data
 * would fail to start or go to localhost and likely be lost.
 */
export function detectOtelMissingEndpointNotices(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!isEnvTruthy(env.CLAUDE_CODE_ENABLE_TELEMETRY)) return []
  if (isEnvTruthy(env.ENABLE_BETA_TRACING_DETAILED)) return []
  if (env.DISABLE_TELEMETRY || isEnvTruthy(env.DO_NOT_TRACK)) return []

  const tracesEnabled =
    isEnvTruthy(env.CLAUDE_CODE_ENABLE_TRACES) ||
    Boolean(env.OTEL_TRACES_EXPORTER?.trim())
  const otlpSignals = OTEL_SIGNALS.filter(
    sig =>
      (sig !== 'traces' || tracesEnabled) &&
      (env[`OTEL_${OTEL_SIGNAL_ENV_SEGMENT[sig]}_EXPORTER`] ?? '')
        .split(',')
        .some(part => part.trim() === 'otlp'),
  )
  if (otlpSignals.length === 0) return []

  const hasSignalEndpoint = (sig: OtelSignal): boolean =>
    Boolean(
      env[
        `OTEL_EXPORTER_OTLP_${OTEL_SIGNAL_ENV_SEGMENT[sig]}_ENDPOINT`
      ]?.trim(),
    )
  const hasGlobalEndpoint = Boolean(env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim())
  const hasGlobalProtocol = Boolean(env.OTEL_EXPORTER_OTLP_PROTOCOL?.trim())

  const missingEndpoint = hasGlobalEndpoint
    ? []
    : otlpSignals.filter(sig => !hasSignalEndpoint(sig))
  if (missingEndpoint.length === 0) return []

  const missingEndpointAndProtocol = hasGlobalProtocol
    ? []
    : missingEndpoint.filter(
        sig =>
          !env[
            `OTEL_EXPORTER_OTLP_${OTEL_SIGNAL_ENV_SEGMENT[sig]}_PROTOCOL`
          ]?.trim(),
      )

  if (missingEndpointAndProtocol.length > 0) {
    const impact =
      missingEndpointAndProtocol[0] === 'traces'
        ? "metrics and traces aren't sent"
        : "telemetry can't start"
    return [
      `OpenTelemetry: No endpoint or protocol is set for ${formatEnList(missingEndpointAndProtocol)}, so ${impact}. ${formatOtelMissingEndpointFix(missingEndpointAndProtocol)}`,
    ]
  }

  return [
    `OpenTelemetry: No endpoint is set for ${formatEnList(missingEndpoint)}, so they go to localhost, where they're lost unless a collector is running. ${formatOtelMissingEndpointFix(missingEndpoint)}`,
  ]
}

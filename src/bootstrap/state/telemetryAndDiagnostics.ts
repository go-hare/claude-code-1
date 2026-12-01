import type { Attributes, Meter, MetricOptions } from '@opentelemetry/api'
import type { logs } from '@opentelemetry/api-logs'
import type { LoggerProvider } from '@opentelemetry/sdk-logs'
import type { MeterProvider } from '@opentelemetry/sdk-metrics'
import type { BasicTracerProvider } from '@opentelemetry/sdk-trace-base'
import { getBootstrapSessionHost } from 'src/utils/sessionHost.js'

export type AttributedCounter = {
  add(value: number, additionalAttributes?: Attributes): void
}

export function getStatsStore(): {
  observe(name: string, value: number): void
} | null {
  return getBootstrapSessionHost().telemetryHandles.statsStore() as {
    observe(name: string, value: number): void
  } | null
}

export function setStatsStore(
  store: { observe(name: string, value: number): void } | null,
): void {
  getBootstrapSessionHost().telemetryHandles.replaceStatsStore(store)
}

export function setMeter(
  meter: Meter,
  createCounter: (name: string, options: MetricOptions) => AttributedCounter,
): void {
  // official mEn  - n().host.telemetryHandles.installMeter(e,t,o)
  getBootstrapSessionHost().telemetryHandles.installMeter(
    meter,
    createCounter as (
      name: string,
      options: Record<string, unknown>,
    ) => unknown,
  )
}

export function getMeter(): Meter | null {
  return getBootstrapSessionHost().telemetryHandles.meter() as Meter | null
}

export function getSessionCounter(): AttributedCounter | null {
  return getBootstrapSessionHost().telemetryHandles.sessionCounter() as AttributedCounter | null
}

export function getLocCounter(): AttributedCounter | null {
  return getBootstrapSessionHost().telemetryHandles.locCounter() as AttributedCounter | null
}

export function getPrCounter(): AttributedCounter | null {
  return getBootstrapSessionHost().telemetryHandles.prCounter() as AttributedCounter | null
}

export function getCommitCounter(): AttributedCounter | null {
  return getBootstrapSessionHost().telemetryHandles.commitCounter() as AttributedCounter | null
}

export function getCostCounter(): AttributedCounter | null {
  return getBootstrapSessionHost().telemetryHandles.costCounter() as AttributedCounter | null
}

export function getTokenCounter(): AttributedCounter | null {
  return getBootstrapSessionHost().telemetryHandles.tokenCounter() as AttributedCounter | null
}

export function getCodeEditToolDecisionCounter(): AttributedCounter | null {
  return getBootstrapSessionHost().telemetryHandles.codeEditToolDecisionCounter() as AttributedCounter | null
}

export function getActiveTimeCounter(): AttributedCounter | null {
  return getBootstrapSessionHost().telemetryHandles.activeTimeCounter() as AttributedCounter | null
}

export function getLoggerProvider(): LoggerProvider | null {
  return getBootstrapSessionHost().telemetryHandles.loggerProvider() as LoggerProvider | null
}

export function setLoggerProvider(provider: LoggerProvider | null): void {
  getBootstrapSessionHost().telemetryHandles.replaceLoggerProvider(provider)
}

export function getEventLogger(): ReturnType<typeof logs.getLogger> | null {
  return getBootstrapSessionHost().telemetryHandles.eventLogger() as ReturnType<
    typeof logs.getLogger
  > | null
}

export function setEventLogger(
  logger: ReturnType<typeof logs.getLogger> | null,
): void {
  // official DGt  - attachEventLogger(e, t="org")
  getBootstrapSessionHost().telemetryHandles.attachEventLogger(logger, 'org')
}

export function getMeterProvider(): MeterProvider | null {
  return getBootstrapSessionHost().telemetryHandles.meterProvider() as MeterProvider | null
}

export function setMeterProvider(provider: MeterProvider | null): void {
  getBootstrapSessionHost().telemetryHandles.replaceMeterProvider(provider)
}
export function getTracerProvider(): BasicTracerProvider | null {
  return getBootstrapSessionHost().telemetryHandles.tracerProvider() as BasicTracerProvider | null
}
export function setTracerProvider(provider: BasicTracerProvider | null): void {
  getBootstrapSessionHost().telemetryHandles.replaceTracerProvider(provider)
}

export function addToInMemoryErrorLog(errorInfo: {
  error: string
  timestamp: string
}): void {
  // Official He.recordError  - bag is SoT (cut STATE dual-write).
  getBootstrapSessionHost().diagnostics.recordError(errorInfo)
}

/**
 * Official xEr/CEr @178579251  - n().host.diagnostics.
 * recordSlowOperation official body is empty; getter filters #t (never filled).
 */
export function addSlowOperation(operation: string, durationMs: number): void {
  getBootstrapSessionHost().diagnostics.recordSlowOperation(
    operation,
    durationMs,
  )
}

export function getSlowOperations(): ReadonlyArray<{
  operation: string
  durationMs: number
  timestamp: number
}> {
  return getBootstrapSessionHost().diagnostics.slowOperations() as ReadonlyArray<{
    operation: string
    durationMs: number
    timestamp: number
  }>
}

/** Official REr @178579251  - n().host.diagnostics.recordDevBarAlert (empty body). */
export function addDevBarAlert(alert: unknown): void {
  getBootstrapSessionHost().diagnostics.recordDevBarAlert(alert)
}

/** Official IEr  - n().host.diagnostics.devBarAlert. */
export function getDevBarAlert(): { timestamp: number } | undefined {
  return getBootstrapSessionHost().diagnostics.devBarAlert()
}

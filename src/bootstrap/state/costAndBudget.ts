import type { ModelUsage } from 'src/entrypoints/agentSdkTypes.js'
import { getBootstrapSession } from 'src/utils/sessionHost.js'

export function addToTotalDurationState(
  duration: number,
  durationWithoutRetries: number,
): void {
  getBootstrapSession().costLedger.recordApiDuration(
    duration,
    durationWithoutRetries,
  )
}

export function resetTotalDurationStateAndCost_FOR_TESTS_ONLY(): void {
  getBootstrapSession().costLedger.zeroDurationsAndCostForTests()
}

export function addToTotalCostState(
  cost: number,
  modelUsage: ModelUsage,
  model: string,
): void {
  getBootstrapSession().costLedger.recordCost(
    cost,
    modelUsage as unknown as Record<string, unknown>,
    model,
  )
}

export function getTotalCostUSD(): number {
  return getBootstrapSession().costLedger.totalCostUSD()
}

export function getTotalAPIDuration(): number {
  return getBootstrapSession().costLedger.totalAPIDuration()
}

export function getTotalDuration(): number {
  return getBootstrapSession().costLedger.totalDuration()
}

/** densable `GZt`  - costLedger.sessionStartTime(). */
export function getSessionStartTime(): number {
  return getBootstrapSession().costLedger.sessionStartTime()
}

export function getTotalAPIDurationWithoutRetries(): number {
  return getBootstrapSession().costLedger.totalAPIDurationWithoutRetries()
}

export function getTotalToolDuration(): number {
  return getBootstrapSession().costLedger.totalToolDuration()
}

export function addToToolDuration(duration: number): void {
  const session = getBootstrapSession()
  session.costLedger.recordToolDuration(duration)
  session.turnBudget.recordTurnToolDuration(duration)
}

export function getTurnHookDurationMs(): number {
  return getBootstrapSession().turnBudget.turnHookDurationMs()
}

export function addToTurnHookDuration(duration: number): void {
  getBootstrapSession().turnBudget.recordTurnHookDuration(duration)
}

export function resetTurnHookDuration(): void {
  getBootstrapSession().turnBudget.resetTurnHookDuration()
}

export function getTurnHookCount(): number {
  return getBootstrapSession().turnBudget.turnHookCount()
}

export function getTurnToolDurationMs(): number {
  return getBootstrapSession().turnBudget.turnToolDurationMs()
}

export function resetTurnToolDuration(): void {
  getBootstrapSession().turnBudget.resetTurnToolDuration()
}

export function getTurnToolCount(): number {
  return getBootstrapSession().turnBudget.turnToolCount()
}

export function getTurnClassifierDurationMs(): number {
  return getBootstrapSession().turnBudget.turnClassifierDurationMs()
}

export function addToTurnClassifierDuration(duration: number): void {
  getBootstrapSession().turnBudget.recordTurnClassifierDuration(duration)
}

export function resetTurnClassifierDuration(): void {
  getBootstrapSession().turnBudget.resetTurnClassifierDuration()
}

export function getTurnClassifierCount(): number {
  return getBootstrapSession().turnBudget.turnClassifierCount()
}

export function addToTotalLinesChanged(added: number, removed: number): void {
  getBootstrapSession().costLedger.recordLinesChanged(added, removed)
}

export function getTotalLinesAdded(): number {
  return getBootstrapSession().costLedger.totalLinesAdded()
}

export function getTotalLinesRemoved(): number {
  return getBootstrapSession().costLedger.totalLinesRemoved()
}

export function getTotalInputTokens(): number {
  return getBootstrapSession().costLedger.totalInputTokens()
}

export function getTotalOutputTokens(): number {
  return getBootstrapSession().costLedger.totalOutputTokens()
}

export function getTotalCacheReadInputTokens(): number {
  return getBootstrapSession().costLedger.totalCacheReadInputTokens()
}

export function getTotalCacheCreationInputTokens(): number {
  return getBootstrapSession().costLedger.totalCacheCreationInputTokens()
}

export function getTotalWebSearchRequests(): number {
  return getBootstrapSession().costLedger.totalWebSearchRequests()
}

/** Official FLe/ULe/oEr/iEr/sEr  - n().turnBudget (me @178526864). */
export function getTurnOutputTokens(): number {
  return (
    getTotalOutputTokens() -
    getBootstrapSession().turnBudget.outputTokensAtTurnStart()
  )
}
export function getCurrentTurnTokenBudget(): number | null {
  return getBootstrapSession().turnBudget.budget()
}
export function snapshotOutputTokensForTurn(budget: number | null): void {
  getBootstrapSession().turnBudget.snapshotForTurn(
    getTotalOutputTokens(),
    budget,
  )
}
export function getBudgetContinuationCount(): number {
  return getBootstrapSession().turnBudget.continuationCount()
}
export function incrementBudgetContinuationCount(): void {
  getBootstrapSession().turnBudget.incrementContinuation()
}

export function setHasUnknownModelCost(): void {
  getBootstrapSession().costLedger.markUnknownModelCost()
}

export function hasUnknownModelCost(): boolean {
  return getBootstrapSession().costLedger.hasUnknownModelCost()
}

export function getModelUsage(): { [modelName: string]: ModelUsage } {
  return getBootstrapSession().costLedger.modelUsage() as {
    [modelName: string]: ModelUsage
  }
}

export function getUsageForModel(model: string): ModelUsage | undefined {
  return getBootstrapSession().costLedger.usageForModel(model) as
    | ModelUsage
    | undefined
}

export function resetCostState(): void {
  const s = getBootstrapSession()
  s.costLedger.reset(s.id)
  s.requestJournal.replacePromptId(null)
}

/**
 * Sets cost state values for session restore.
 * Called by restoreCostStateForSession in cost-tracker.ts.
 */
export function setCostStateForRestore({
  totalCostUSD,
  totalAPIDuration,
  totalAPIDurationWithoutRetries,
  totalToolDuration,
  totalLinesAdded,
  totalLinesRemoved,
  lastDuration,
  modelUsage,
}: {
  totalCostUSD: number
  totalAPIDuration: number
  totalAPIDurationWithoutRetries: number
  totalToolDuration: number
  totalLinesAdded: number
  totalLinesRemoved: number
  lastDuration: number | undefined
  modelUsage: { [modelName: string]: ModelUsage } | undefined
}): void {
  getBootstrapSession().costLedger.restore({
    totalCostUSD,
    totalAPIDuration,
    totalAPIDurationWithoutRetries,
    totalToolDuration,
    totalLinesAdded,
    totalLinesRemoved,
    lastDuration,
    modelUsage: modelUsage as
      | Record<string, Record<string, unknown>>
      | undefined,
  })
}

import { randomBytes } from 'crypto'
import { getGlobalConfig, saveGlobalConfig } from './storage.js'

export function getCustomApiKeyStatus(
  truncatedApiKey: string,
): 'approved' | 'rejected' | 'new' {
  const config = getGlobalConfig()
  if (config.customApiKeyResponses?.approved?.includes(truncatedApiKey)) {
    return 'approved'
  }
  if (config.customApiKeyResponses?.rejected?.includes(truncatedApiKey)) {
    return 'rejected'
  }
  return 'new'
}

export function getOrCreateUserID(): string {
  const config = getGlobalConfig()
  if (config.userID) {
    return config.userID
  }

  const userID = randomBytes(32).toString('hex')
  saveGlobalConfig(current => ({ ...current, userID }))
  return userID
}

export function recordFirstStartTime(): void {
  const config = getGlobalConfig()
  if (!config.firstStartTime) {
    const firstStartTime = new Date().toISOString()
    saveGlobalConfig(current => {
      // densable mzo: only persist on a truly first start
      if (current.firstStartTime) return current
      return {
        ...current,
        firstStartTime,
        firstStartVersion: MACRO.VERSION,
      }
    })
  }
}

const MAX_SEEN_SECURITY_WARNINGS = 256

/** Official 2.1.319 (#1728): 7-day TTL for persisted server feedback refusal. */
const FEEDBACK_REFUSAL_MEMORY_TTL_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Official 2.1.319 `upr` (#1728): persist that the server refused feedback for
 * `principal` so drafted feedback, surveys, and /feedback stay suppressed.
 */
export function recordFeedbackRefusedByServer(
  principal: string | null | undefined,
  nowMs: number = Date.now(),
): { principal: string; at: number } | null {
  if (!principal) return null
  const record = { principal, at: nowMs }
  saveGlobalConfig(current => ({
    ...current,
    feedbackRefusedByServer: record,
  }))
  return record
}

/**
 * Official 2.1.319 `ee("allow_product_feedback")` (#1728): returns true when
 * the server previously refused feedback for the active `principal` within TTL.
 */
export function isFeedbackRefusedByServer(
  principal: string | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  if (!principal) return false
  const stored = getGlobalConfig().feedbackRefusedByServer
  if (
    !stored ||
    typeof stored.principal !== 'string' ||
    typeof stored.at !== 'number'
  ) {
    return false
  }
  const age = nowMs - stored.at
  return (
    age >= 0 &&
    age < FEEDBACK_REFUSAL_MEMORY_TTL_MS &&
    stored.principal === principal
  )
}

/**
 * Gold `qCi` @299967319 — filter security warnings to those whose `seenKey`
 * has not yet been recorded in `GlobalConfig.seenSecurityWarnings`.
 */
export function filterUnseenSecurityWarnings<T extends { seenKey?: string }>(
  warnings: readonly T[],
): T[] {
  const seen = new Set(getGlobalConfig().seenSecurityWarnings ?? [])
  return warnings.filter(w => w.seenKey === undefined || !seen.has(w.seenKey))
}

/**
 * Gold `KCi` @299967411 — persist newly-seen security warning keys,
 * deduplicated and capped to the latest 256 entries.
 */
export function markSecurityWarningsSeen(seenKeys: readonly string[]): void {
  if (seenKeys.length === 0) return
  saveGlobalConfig(prev => {
    const existing = prev.seenSecurityWarnings ?? []
    const seen = new Set(existing)
    const fresh = Array.from(new Set(seenKeys)).filter(k => !seen.has(k))
    if (fresh.length === 0) return prev
    return {
      ...prev,
      seenSecurityWarnings: [...existing, ...fresh].slice(
        -MAX_SEEN_SECURITY_WARNINGS,
      ),
    }
  })
}

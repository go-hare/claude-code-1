import { summarizePromptCache } from '../../commands/cost/promptCacheTracker.js'
import { logEvent } from '../../services/analytics/index.js'
import { currentLimits } from '../../services/claudeAiLimits.js'
import { isAutoCompactEnabled } from '../../services/compact/autoCompact.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { logError } from '../../utils/log.js'
import {
  getActiveSessionFromAls,
  getBootstrapSession,
  RootSessionSlot,
  runWithSession,
} from '../../utils/sessionRoot.js'
import { getSettings_DEPRECATED } from '../../utils/settings/settings.js'

/** Official 2.1.325 constants for idle compaction (`n1r`, `o1r`, `s1r`, `l1r`). */
export const IDLE_COMPACT_DEFAULT_MIN_TOKENS = 200_000
export const IDLE_COMPACT_FLOOR_MIN_TOKENS = 100_000
/**
 * Official 2.1.353 (#185): minimum net compactable tokens / savings required
 * above the fixed session baseline (tools + instruction files) or prior
 * post-compaction token floor before re-triggering idle compaction.
 */
export const IDLE_COMPACT_MIN_SAVINGS_TOKENS = 50_000
export const IDLE_COMPACT_CACHE_FRACTION = 0.9
export const IDLE_COMPACT_MAX_LATE_MS = 60_000
/** Official 2.1.325 `fy` / `gy` (#1357 / #1446). */
export const IDLE_RETURN_MIN_MS = 1_800_000
export const IDLE_RETURN_MIN_TOKENS = 100_000

const IDLE_COMPACT_SETTINGS_HINT =
  ' · turn off with "idleCompaction": false in settings.json'
export const IDLE_COMPACT_COMPLETED_MESSAGE = `Compacted while idle, before the prompt cache expired${IDLE_COMPACT_SETTINGS_HINT}`
export const IDLE_COMPACT_SUMMARIZED_MESSAGE = `Compacted using a summary written while you were away${IDLE_COMPACT_SETTINGS_HINT}`

export type IdleCompactionSkipReason =
  | 'compaction_off'
  | 'idle_compaction_off'
  | 'precompute_compaction_off'
  | 'swap_unsupported'
  | 'prefix_changed'
  | 'not_one_hour'
  | 'lapsed'
  | 'small'
  | 'newer_request'
  | 'near_limit'

export type IdleCompactionRecord =
  | { timer: 'not_tried' }
  | { timer: 'unattended' | 'no_cache_record' | 'not_one_hour' | 'pending' }
  | {
      timer: 'fired'
      outcome: IdleCompactionSkipReason | 'started' | 'no_host' | string
      result?:
        | 'summarized'
        | 'compacted'
        | 'not_compacted'
        | 'cancelled'
        | 'failed'
    }

export type IdleCompactionSizes = {
  tokensBefore?: number
  tokensAfter?: number
}

export type IdleCompactionHost = {
  compact: (
    signal?: AbortSignal,
  ) => Promise<IdleCompactionSizes | null> | IdleCompactionSizes | null
  refusal?: () => Promise<string | undefined> | string | undefined
  abort?: () => void
}

/** Official 2.1.325 `hRn` (#1446). */
export function getIdleCompactMinTokens(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS
  const parsed = raw !== undefined ? Number(raw) : Number.NaN
  return Math.max(
    IDLE_COMPACT_FLOOR_MIN_TOKENS,
    Number.isFinite(parsed) ? parsed : IDLE_COMPACT_DEFAULT_MIN_TOKENS,
  )
}

export function isIdleCompactionSettingEnabled(): boolean {
  return getSettings_DEPRECATED()?.idleCompaction ?? true
}

/** Official 2.1.332 `ve` (#47): utilization threshold below which an
 * `allowed_warning` (without `surpassedThreshold`) does NOT block idle compaction. */
export const IDLE_COMPACT_RATE_LIMIT_UTILIZATION_THRESHOLD = 0.7

/**
 * Official 2.1.332 `xBr` (#47): returns true when rate-limit status indicates
 * the subscriber is actually near/at their limit and should skip idle compaction.
 * Subscribers with `status === 'allowed_warning'` who have no `surpassedThreshold`
 * and whose utilization is still well under 70% (`< 0.7`) are NOT skipped.
 */
export function isNearRateLimitForIdleCompaction(limits: {
  status?: string
  utilization?: number
  surpassedThreshold?: unknown
}): boolean {
  const status = limits.status ?? 'allowed'
  return (
    status !== 'allowed' &&
    !(
      status === 'allowed_warning' &&
      limits.surpassedThreshold === undefined &&
      limits.utilization !== undefined &&
      limits.utilization < IDLE_COMPACT_RATE_LIMIT_UTILIZATION_THRESHOLD
    )
  )
}

export type IdleCompactionEligibilityContext = {
  autoCompactEnabled?: boolean
  idleCompactionEnabled?: boolean
  precomputeCompactionEnabled?: boolean
  swapSupported?: boolean
  cacheTtl?: '5m' | '1h' | null
  cacheWarm?: boolean
  lastRequestAt?: number | null
  rateLimitStatus?: string
  rateLimitUtilization?: number
  rateLimitSurpassedThreshold?: number | undefined
  /**
   * Official 2.1.328 (`chunk@294254613.js:2206365` `QRe(y)`): fixed-load window
   * baseline tokens (`autoCompactWindow.loadTokens`). When present, idle
   * compaction requires `contextTokens - loadTokens >= 100_000`.
   */
  autoCompactWindow?: { loadTokens?: number }
  autoCompactWindowLoadTokens?: number
  /**
   * Official 2.1.353 (#185): fixed baseline tokens from tools, system prompt,
   * and instruction files (CLAUDE.md), plus the post-compaction token floor
   * from the most recent idle compaction so sessions with large fixed overhead
   * do not re-compact after every pause while freeing almost nothing.
   */
  fixedBaselineTokens?: number
  lastCompactedTokensAfter?: number
  lastCompactionSavedTokens?: number
  minSavingsTokens?: number
}

/**
 * Official 2.1.353 (#185): compute the effective fixed baseline token floor
 * from loadTokens, tool/instruction baseline estimates, and the last
 * post-compaction size.
 */
export function resolveIdleCompactBaselineTokens(input: {
  autoCompactWindowLoadTokens?: number
  autoCompactWindow?: { loadTokens?: number }
  fixedBaselineTokens?: number
  lastCompactedTokensAfter?: number
}): number {
  const candidates = [
    input.autoCompactWindowLoadTokens,
    input.autoCompactWindow?.loadTokens,
    input.fixedBaselineTokens,
    input.lastCompactedTokensAfter,
  ]
  let baseline = 0
  for (const value of candidates) {
    if (
      typeof value === 'number' &&
      Number.isFinite(value) &&
      value > baseline
    ) {
      baseline = value
    }
  }
  return baseline
}

/**
 * Official 2.1.353 (#185): estimate fixed baseline tokens from loaded tools
 * and instruction files (e.g. CLAUDE.md / system context) using ~4 chars/token.
 */
export function estimateFixedBaselineTokensFromSession(input: {
  tools?: ReadonlyArray<{
    name?: string
    description?: unknown
    inputJSONSchema?: unknown
  }>
  instructionTexts?: ReadonlyArray<string | undefined>
}): number {
  let chars = 0
  if (input.tools) {
    for (const tool of input.tools) {
      if (typeof tool.name === 'string') chars += tool.name.length + 32
      if (typeof tool.description === 'string') chars += tool.description.length
      if (tool.inputJSONSchema && typeof tool.inputJSONSchema === 'object') {
        try {
          chars += JSON.stringify(tool.inputJSONSchema).length
        } catch {
          chars += 256
        }
      } else {
        // Conservative per-tool schema baseline when JSON schema isn't materialized
        chars += 400
      }
    }
  }
  if (input.instructionTexts) {
    for (const text of input.instructionTexts) {
      if (typeof text === 'string') chars += text.length
    }
  }
  return Math.floor(chars / 4)
}

/**
 * Official 2.1.328 `Wus(isPrecompute, lateMs, contextTokens, turnEndMs, prefixIntact)`
 * (`chunk@294254613.js:2206350-2206420`).
 */
export function checkIdleCompactionEligibility(
  isPrecompute: boolean,
  lateMs: number,
  contextTokens: number,
  turnEndMs: number,
  prefixIntact: boolean,
  ctx: IdleCompactionEligibilityContext = {},
): IdleCompactionSkipReason | null {
  const autoCompact = ctx.autoCompactEnabled ?? isAutoCompactEnabled()
  if (!autoCompact) return 'compaction_off'

  const idleEnabled =
    ctx.idleCompactionEnabled ?? isIdleCompactionSettingEnabled()
  if (!idleEnabled) return 'idle_compaction_off'

  const precomputeEnabled = ctx.precomputeCompactionEnabled ?? true
  if (isPrecompute && !precomputeEnabled) return 'precompute_compaction_off'

  const swapSupported =
    ctx.swapSupported ?? !isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
  if (isPrecompute && !swapSupported) return 'swap_unsupported'

  if (!prefixIntact) return 'prefix_changed'

  const cache = summarizePromptCache()
  const ttl = ctx.cacheTtl ?? cache.lastRequest?.ttl ?? null
  if (ttl !== '1h') return 'not_one_hour'

  const warm = ctx.cacheWarm ?? cache.warm
  if (!warm || lateMs > IDLE_COMPACT_MAX_LATE_MS) return 'lapsed'

  const loadTokens =
    ctx.autoCompactWindowLoadTokens ?? ctx.autoCompactWindow?.loadTokens
  const fixedBaseline = resolveIdleCompactBaselineTokens(ctx)
  const minSavings = ctx.minSavingsTokens ?? IDLE_COMPACT_MIN_SAVINGS_TOKENS
  if (
    contextTokens < getIdleCompactMinTokens() ||
    (typeof loadTokens === 'number' &&
      Number.isFinite(loadTokens) &&
      contextTokens - loadTokens < IDLE_COMPACT_FLOOR_MIN_TOKENS) ||
    (fixedBaseline > 0 &&
      contextTokens - fixedBaseline < IDLE_COMPACT_FLOOR_MIN_TOKENS) ||
    (typeof ctx.lastCompactedTokensAfter === 'number' &&
      Number.isFinite(ctx.lastCompactedTokensAfter) &&
      ctx.lastCompactedTokensAfter > 0 &&
      contextTokens - ctx.lastCompactedTokensAfter <
        Math.max(minSavings, IDLE_COMPACT_FLOOR_MIN_TOKENS)) ||
    (typeof ctx.lastCompactionSavedTokens === 'number' &&
      Number.isFinite(ctx.lastCompactionSavedTokens) &&
      ctx.lastCompactionSavedTokens < minSavings &&
      typeof ctx.lastCompactedTokensAfter === 'number' &&
      Number.isFinite(ctx.lastCompactedTokensAfter) &&
      contextTokens - ctx.lastCompactedTokensAfter <
        IDLE_COMPACT_FLOOR_MIN_TOKENS)
  ) {
    return 'small'
  }

  const lastReqAt = ctx.lastRequestAt ?? cache.lastRequest?.at ?? 0
  if (lastReqAt > turnEndMs) return 'newer_request'

  // Official 2.1.332 `xBr` (#47): only skip idle compaction when actually near
  // or at the limit; `allowed_warning` without `surpassedThreshold` and under
  // 70% utilization does NOT skip idle compaction.
  const limitStatus = ctx.rateLimitStatus ?? currentLimits.status ?? 'allowed'
  const limitUtilization =
    ctx.rateLimitUtilization ??
    (currentLimits as { utilization?: number }).utilization
  const limitSurpassedThreshold =
    ctx.rateLimitSurpassedThreshold ??
    (currentLimits as { surpassedThreshold?: unknown }).surpassedThreshold
  if (
    isNearRateLimitForIdleCompaction({
      status: limitStatus,
      utilization: limitUtilization,
      surpassedThreshold: limitSurpassedThreshold,
    })
  ) {
    return 'near_limit'
  }

  return null
}

async function runSafe(fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
  } catch (err) {
    logError(err instanceof Error ? err : new Error(String(err)))
  }
}

async function settleCompactionPromise(
  promise: Promise<IdleCompactionSizes | null>,
  successLabel: 'summarized' | 'compacted',
): Promise<{
  result: 'summarized' | 'compacted' | 'not_compacted' | 'cancelled' | 'failed'
  sizes: IdleCompactionSizes | null
}> {
  try {
    const sizes = await promise
    return {
      result: sizes === null ? 'not_compacted' : successLabel,
      sizes,
    }
  } catch (err) {
    const isAbort =
      err instanceof Error &&
      (err.name === 'AbortError' || err.message.includes('aborted'))
    return {
      result: isAbort ? 'cancelled' : 'failed',
      sizes: null,
    }
  }
}

/** Official 2.1.325 `f1r` (#1446). */
export async function settleIdleCompaction(
  promise: Promise<IdleCompactionSizes | null>,
  startedAtMs: number,
  successLabel: 'summarized' | 'compacted',
): Promise<
  'summarized' | 'compacted' | 'not_compacted' | 'cancelled' | 'failed'
> {
  const { result, sizes } = await settleCompactionPromise(promise, successLabel)
  logEvent('tengu_idle_compact_settled', {
    result,
    durationMs: Date.now() - startedAtMs,
    tokensBefore: sizes?.tokensBefore,
    tokensAfter: sizes?.tokensAfter,
  })
  return result
}

/**
 * Official 2.1.325 `yRn` (#1446) — schedules idle compaction at 90% of the
 * 1h prompt-cache TTL window after a turn ends.
 */
export class IdleCompactionRunner {
  host: IdleCompactionHost | null = null
  summarize:
    | ((
        token: unknown,
      ) => Promise<IdleCompactionSizes | null> | IdleCompactionSizes | null)
    | null = null
  record: IdleCompactionRecord = { timer: 'not_tried' }
  lastTurnEnd: number | undefined = undefined
  lastTurnEndInfo:
    | { reason?: string; at: number; monotonicAt: number }
    | undefined = undefined
  private heldSummaryMessages: unknown[] | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private inFlightAbort: AbortController | null = null
  /**
   * Official 2.1.353 (#185): track post-compaction token floor and savings
   * from the last idle compaction so sessions with large fixed overhead
   * (many tools or large instruction files) do not repeatedly re-compact
   * after every idle pause while freeing almost nothing.
   */
  lastCompactedTokensAfter: number | undefined = undefined
  lastCompactionSavedTokens: number | undefined = undefined

  recordTurnEnd(reason?: string): void {
    this.lastTurnEndInfo = {
      reason,
      at: Date.now(),
      monotonicAt: performance.now(),
    }
  }

  recordCompactionSizes(sizes: IdleCompactionSizes | null): void {
    if (!sizes) return
    if (
      typeof sizes.tokensAfter === 'number' &&
      Number.isFinite(sizes.tokensAfter) &&
      sizes.tokensAfter > 0
    ) {
      this.lastCompactedTokensAfter = sizes.tokensAfter
      if (
        typeof sizes.tokensBefore === 'number' &&
        Number.isFinite(sizes.tokensBefore)
      ) {
        this.lastCompactionSavedTokens = Math.max(
          0,
          sizes.tokensBefore - sizes.tokensAfter,
        )
      }
    }
  }

  resetCompactionBaseline(): void {
    this.lastCompactedTokensAfter = undefined
    this.lastCompactionSavedTokens = undefined
  }

  setHeldSummary(messages: unknown[] | null): void {
    // Official 2.1.349 (#367): never hold a precomputed summary when idle
    // compaction or auto-compaction has been turned off.
    if (
      messages !== null &&
      (!isIdleCompactionSettingEnabled() || !isAutoCompactEnabled())
    ) {
      this.heldSummaryMessages = null
      return
    }
    this.heldSummaryMessages = messages
  }

  consumeHeldSummary(opts?: {
    idleCompactionEnabled?: boolean
    autoCompactEnabled?: boolean
  }): unknown[] | null {
    const summary = this.heldSummaryMessages
    this.heldSummaryMessages = null
    // Official 2.1.349 (#367): if the user turned idle compaction (or
    // auto-compaction) off before returning, discard any previously held
    // summary instead of replacing the conversation on their next turn.
    const idleEnabled =
      opts?.idleCompactionEnabled ?? isIdleCompactionSettingEnabled()
    const autoEnabled = opts?.autoCompactEnabled ?? isAutoCompactEnabled()
    if (!idleEnabled || !autoEnabled) {
      return null
    }
    return summary
  }

  consumeReturnAfterIdle(
    lastMessageAtMs: number | undefined,
    contextTokens: number,
  ): {
    idleSeconds: number
    contextTokens: number
    record: IdleCompactionRecord
  } | null {
    const prevRecord = this.record
    const prevTurnEnd = this.lastTurnEndInfo
    this.record = { timer: 'not_tried' }
    this.lastTurnEndInfo = undefined
    if (lastMessageAtMs === undefined) return null
    const now = Date.now()
    const idleMs = now - lastMessageAtMs
    const compacted =
      prevRecord.timer === 'fired' && prevRecord.result === 'compacted'
    if (
      !Number.isFinite(idleMs) ||
      idleMs < IDLE_RETURN_MIN_MS ||
      (contextTokens < IDLE_RETURN_MIN_TOKENS && !compacted)
    ) {
      return null
    }
    const idleSeconds = Math.round(idleMs / 1000)
    const sleptMs =
      prevTurnEnd !== undefined
        ? Math.max(
            0,
            Math.round(
              now -
                prevTurnEnd.at -
                (performance.now() - prevTurnEnd.monotonicAt),
            ),
          )
        : undefined
    logEvent('tengu_return_after_idle', {
      idle_seconds: idleSeconds,
      contextTokens,
      slept_ms: sleptMs,
      terminal_reason: prevTurnEnd?.reason,
      timer: prevRecord.timer,
      outcome: prevRecord.timer === 'fired' ? prevRecord.outcome : undefined,
      result: prevRecord.timer === 'fired' ? prevRecord.result : undefined,
      is_idle_compaction_on:
        isAutoCompactEnabled() &&
        isIdleCompactionSettingEnabled() &&
        this.host !== null,
    })
    return { idleSeconds, contextTokens, record: prevRecord }
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.inFlightAbort !== null) {
      this.inFlightAbort.abort('idle_compaction_cancelled')
      this.inFlightAbort = null
    }
    this.host?.abort?.()
  }

  arm(
    turnEndMs: number,
    getPrefixToken: () => unknown | null,
    options?: {
      isInteractive?: boolean
      getContextTokens?: () => number
      getAutoCompactWindowLoadTokens?: () => number | undefined
      getFixedBaselineTokens?: () => number | undefined
    },
  ): void {
    this.lastTurnEnd = turnEndMs
    void runSafe(() => {
      this.record = {
        timer: this.schedule(turnEndMs, getPrefixToken, options),
      }
    })
  }

  private schedule(
    turnEndMs: number,
    getPrefixToken: () => unknown | null,
    options?: {
      isInteractive?: boolean
      getContextTokens?: () => number
      getAutoCompactWindowLoadTokens?: () => number | undefined
      getFixedBaselineTokens?: () => number | undefined
    },
  ): 'unattended' | 'no_cache_record' | 'not_one_hour' | 'pending' {
    this.clear()
    if (options?.isInteractive === false) return 'unattended'
    const cache = summarizePromptCache()
    const ttl = cache.lastRequest?.ttl ?? null
    if (ttl === null) return 'no_cache_record'
    if (ttl !== '1h') return 'not_one_hour'
    if (cache.lastActivityAt === null || cache.expiresAt === null) {
      return 'no_cache_record'
    }
    const fireAtMs =
      cache.lastActivityAt +
      (cache.expiresAt - cache.lastActivityAt) * IDLE_COMPACT_CACHE_FRACTION
    const delayMs = Math.max(0, fireAtMs - Date.now())
    const captured = getActiveSessionFromAls()
    this.timer = setTimeout(() => {
      const run = () => {
        void runSafe(() =>
          this.fire(
            turnEndMs,
            fireAtMs,
            getPrefixToken,
            options?.getContextTokens,
            options?.getAutoCompactWindowLoadTokens,
            options?.getFixedBaselineTokens,
          ),
        )
      }
      if (captured !== undefined && getActiveSessionFromAls() !== captured) {
        runWithSession(captured, run)
      } else {
        run()
      }
    }, delayMs)
    this.timer.unref?.()
    return 'pending'
  }

  private async fire(
    turnEndMs: number,
    fireAtMs: number,
    getPrefixToken: () => unknown | null,
    getContextTokens?: () => number,
    getAutoCompactWindowLoadTokens?: () => number | undefined,
    getFixedBaselineTokens?: () => number | undefined,
  ): Promise<void> {
    this.timer = null
    const now = Date.now()
    const lateMs = Math.max(0, now - fireAtMs)
    const cache = summarizePromptCache()
    const cacheLeftMs = (cache.expiresAt ?? now) - now
    const contextTokens = getContextTokens ? getContextTokens() : 0
    const prefixToken = getPrefixToken()
    const isPrecompute = this.host === null
    const hostRef = this.host
    const hasAction =
      hostRef !== null || (this.summarize !== null && prefixToken !== null)

    const tokenLoad =
      getAutoCompactWindowLoadTokens?.() ??
      (prefixToken &&
      typeof prefixToken === 'object' &&
      'autoCompactWindow' in prefixToken
        ? (prefixToken as { autoCompactWindow?: { loadTokens?: number } })
            .autoCompactWindow?.loadTokens
        : undefined)
    const fixedBaselineTokens = getFixedBaselineTokens?.()
    const skip = checkIdleCompactionEligibility(
      isPrecompute,
      lateMs,
      contextTokens,
      turnEndMs,
      prefixToken !== null,
      {
        ...(tokenLoad !== undefined
          ? { autoCompactWindowLoadTokens: tokenLoad }
          : {}),
        ...(fixedBaselineTokens !== undefined ? { fixedBaselineTokens } : {}),
        ...(this.lastCompactedTokensAfter !== undefined
          ? { lastCompactedTokensAfter: this.lastCompactedTokensAfter }
          : {}),
        ...(this.lastCompactionSavedTokens !== undefined
          ? { lastCompactionSavedTokens: this.lastCompactionSavedTokens }
          : {}),
      },
    )
    const outcome =
      skip ??
      (hasAction ? ((await hostRef?.refusal?.()) ?? 'started') : 'no_host')
    this.record = { timer: 'fired', outcome }

    logEvent('tengu_idle_compact_fired', {
      outcome,
      cacheLeftMs,
      contextTokens,
      minTokens: getIdleCompactMinTokens(),
      lateMs,
      sinceTurnEndMs: now - turnEndMs,
    })

    if (outcome === 'started' && hasAction) {
      const ac = new AbortController()
      this.inFlightAbort = ac
      const action = hostRef
        ? () => hostRef.compact(ac.signal)
        : () => this.summarize!(prefixToken)
      try {
        const settled = await settleCompactionPromise(
          Promise.resolve().then(action),
          isPrecompute ? 'summarized' : 'compacted',
        )
        if (settled.result === 'compacted' || settled.result === 'summarized') {
          this.recordCompactionSizes(settled.sizes)
        }
        logEvent('tengu_idle_compact_settled', {
          result: settled.result,
          durationMs: Date.now() - now,
          tokensBefore: settled.sizes?.tokensBefore,
          tokensAfter: settled.sizes?.tokensAfter,
        })
        this.record.result = settled.result
      } finally {
        if (this.inFlightAbort === ac) {
          this.inFlightAbort = null
        }
      }
    }
  }
}

const idleCompactionRunnerBySession = new RootSessionSlot<IdleCompactionRunner>(
  () => new IdleCompactionRunner(),
)

export function getIdleCompactionRunner(): IdleCompactionRunner {
  return idleCompactionRunnerBySession.of(getBootstrapSession())
}

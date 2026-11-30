import { getMainThreadAgentId } from '../../bootstrap/state.js'
import { getBootstrapSession, RootSessionSlot } from '../sessionHost.js'

/**
 * densable `Ihr` `y` slice. Gold freeze:
 * mode responding, override/colors/compact/retry null, thinkingStartedAt null.
 */
export type LeftoverIhrSlice = {
  /** Empty until setMode. The freeze default 'responding' must not paint. */
  mode: string
  overrideMessage: string | null
  overrideColor: string | null
  overrideShimmerColor: string | null
  isCompacting: boolean
  compactingHintText: string | null
  compactingStartTime: number | null
  turnEffort: unknown
  turnModel: unknown
  retryStatus: unknown
  thinkingStartedAt: number | null
  outputLimitRecovery: unknown
  defaultVerb: string
}

/** densable `hN(DTt())` — random spinner verb. */
function leftoverIhrPickVerb(): string {
  try {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { getSpinnerVerbs } =
      require('../../constants/spinnerVerbs.js') as typeof import('../../constants/spinnerVerbs.js')
    /* eslint-enable @typescript-eslint/no-require-imports */
    const verbs = getSpinnerVerbs()
    if (verbs.length === 0) return ''
    return verbs[Math.floor(Math.random() * verbs.length)] ?? ''
  } catch {
    return ''
  }
}

/** densable `y` freeze — `hN(DTt())` at module init, not `''`. */
const leftoverIhrDefault: LeftoverIhrSlice = Object.freeze({
  mode: 'responding',
  overrideMessage: null,
  overrideColor: null,
  overrideShimmerColor: null,
  isCompacting: false,
  compactingHintText: null,
  compactingStartTime: null,
  turnEffort: null,
  turnModel: null,
  retryStatus: null,
  thinkingStartedAt: null,
  outputLimitRecovery: null,
  defaultVerb: leftoverIhrPickVerb(),
})

class LeftoverMalformedRetryStatusError extends Error {
  override name = 'MalformedRetryStatusError'
}

function defaultLeftoverIhrOnMalformed(kind: string): void {
  throw new LeftoverMalformedRetryStatusError(
    `Spinner ignored an API retry status it could not draw (session unaffected): ${kind}`,
  )
}

class CollapseIhrSessionState {
  leftoverIhrState: Record<string, LeftoverIhrSlice> = {}
  leftoverIhrListeners = new Set<() => void>()
  leftoverXeListeners = new Set<(event: LeftoverXeEvent) => void>()
  leftoverXeStarted = false
  leftoverIhrMalformedSeen = new Set<string>()
  leftoverIhrOnMalformed: (kind: string) => void = defaultLeftoverIhrOnMalformed
  leftoverIhrStoreMounts = 0
}

const fallbackCollapseIhrSession = { root: {} as object }
const collapseIhrBySession = new RootSessionSlot<CollapseIhrSessionState>(
  () => new CollapseIhrSessionState(),
)

function getCollapseIhrState(): CollapseIhrSessionState {
  try {
    const session = getBootstrapSession()
    if (session?.root) return collapseIhrBySession.of(session)
  } catch {
    // Fall back when sessionHost is mocked
  }
  return collapseIhrBySession.of(fallbackCollapseIhrSession)
}

function leftoverIhrNotify(
  state: CollapseIhrSessionState = getCollapseIhrState(),
): void {
  for (const listener of state.leftoverIhrListeners) listener()
}

export function leftoverIhrSubscribe(listener: () => void): () => void {
  const listeners = getCollapseIhrState().leftoverIhrListeners
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function leftoverIhrGetSnapshot(): Record<string, LeftoverIhrSlice> {
  return getCollapseIhrState().leftoverIhrState
}

function leftoverIhrFreshSlice(): LeftoverIhrSlice {
  return {
    ...leftoverIhrDefault,
    mode: '',
    defaultVerb: leftoverIhrPickVerb(),
  }
}

function leftoverIhrPatch(
  sessionId: string,
  update: (prev: LeftoverIhrSlice) => LeftoverIhrSlice,
  materialize = true,
): void {
  const state = getCollapseIhrState()
  const has = Object.hasOwn(state.leftoverIhrState, sessionId)
  if (!has && !materialize) return
  const prev = state.leftoverIhrState[sessionId] ?? leftoverIhrFreshSlice()
  const next = update(prev)
  if (next === prev && has) return
  state.leftoverIhrState = { ...state.leftoverIhrState, [sessionId]: next }
  leftoverIhrNotify(state)
}

/** densable `Phn` / `$xe` / `Uxe` — teammate spinner bus. */
type LeftoverXeEvent = LeftoverIhrEvent

function leftoverIhrXeSubscribe(
  listener: (event: LeftoverXeEvent) => void,
): () => void {
  const listeners = getCollapseIhrState().leftoverXeListeners
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function leftoverIhrXeEmit(event: LeftoverXeEvent): void {
  leftoverIhrStartXe()
  for (const listener of getCollapseIhrState().leftoverXeListeners) {
    listener(event)
  }
}

/** densable `$xe.subscribe(this._spinnerStore.applyEvent)`. */
export function leftoverIhrStartXe(): void {
  const state = getCollapseIhrState()
  if (state.leftoverXeStarted) return
  state.leftoverXeStarted = true
  leftoverIhrXeSubscribe(event => {
    leftoverIhrApplyEvent(event)
  })
}

export function leftoverIhrPhn(agentId: string): {
  setMode: (mode: string, outputLimitRecovery?: unknown) => void
  setRetryStatus: (status: unknown) => void
  setTurnEffort: (effort: unknown, model?: unknown) => void
} {
  leftoverIhrStartXe()
  return {
    setMode(mode, outputLimitRecovery) {
      leftoverIhrXeEmit({
        kind: 'agent-mode',
        agentId,
        mode,
        outputLimitRecovery,
      })
    },
    setRetryStatus(status) {
      leftoverIhrXeEmit({
        kind: 'agent-retry-status',
        agentId,
        retryStatus: status,
      })
    },
    setTurnEffort(effort, model = null) {
      leftoverIhrXeEmit({
        kind: 'agent-turn-effort',
        agentId,
        turnEffort: effort,
        turnModel: model,
      })
    },
  }
}

/**
 * Stamp turn effort without materializing a spinner slice.
 * setTurnEffort creates the slice at default mode 'responding'. A viewed
 * agent then ignores live props.mode until a later setMode. Write the
 * effort fields only when the slice already exists.
 */
export function leftoverIhrStampTurnEffort(
  agentId: string | undefined,
  effort: unknown,
  model: unknown,
): void {
  if (agentId === undefined) return
  if (!Object.hasOwn(getCollapseIhrState().leftoverIhrState, agentId)) return
  leftoverIhrPhn(agentId).setTurnEffort(effort, model)
}

/** densable `Uxe`. */
export const leftoverIhrUxe = {
  setSpinnerMessage(message: string | null): void {
    leftoverIhrXeEmit({ kind: 'main-message', message })
  },
  setSpinnerColors(color: string | null, shimmerColor: string | null): void {
    leftoverIhrXeEmit({ kind: 'main-colors', color, shimmerColor })
  },
}

const LEFTOVER_IHR_RETRY_KINDS: Record<string, boolean> = {
  retrying: true,
  stalled: false,
  auto_mode_unavailable: false,
  low_priority_waiting: false,
}

const LEFTOVER_IHR_RETRY_ERROR_STUB = {
  message: 'API error',
  status: undefined as number | undefined,
  requestId: undefined as string | undefined,
  formatted: 'API error',
  connection: null,
  isNetworkDown: false,
  rateLimits: null,
  noResponse: null,
}

function leftoverIhrSetOnMalformed(
  handler: ((kind: string) => void) | null,
): void {
  getCollapseIhrState().leftoverIhrOnMalformed =
    handler ?? defaultLeftoverIhrOnMalformed
}

/** densable `Y` then `w` — sanitize retry status. */
export function leftoverIhrSanitizeRetry(status: unknown): {
  status: unknown
  malformed: string | null
} {
  try {
    const malformed = leftoverIhrRetryMalformedKind(status)
    if (
      malformed === null ||
      malformed === 'not_a_retry_status' ||
      status === null ||
      typeof status !== 'object' ||
      (status as { kind?: unknown }).kind !== 'retrying'
    ) {
      return {
        status: malformed === null ? status : null,
        malformed,
      }
    }
    const row = status as {
      attempt?: unknown
      maxRetries?: unknown
      deadline?: unknown
      error?: unknown
      kind: string
    }
    if (
      ![row.attempt, row.maxRetries, row.deadline].every(n =>
        Number.isFinite(n),
      )
    ) {
      return { status: null, malformed: 'counters_are_not_numbers' }
    }
    const err = row.error
    const httpStatus =
      typeof err === 'object' && err !== null && 'status' in err
        ? (err as { status?: unknown }).status
        : undefined
    return {
      status: {
        ...row,
        error: {
          ...LEFTOVER_IHR_RETRY_ERROR_STUB,
          status:
            typeof httpStatus === 'number' && Number.isFinite(httpStatus)
              ? httpStatus
              : undefined,
        },
      },
      malformed,
    }
  } catch {
    return { status: null, malformed: 'unreadable' }
  }
}

function leftoverIhrRetryMalformedKind(status: unknown): string | null {
  if (status === null) return null
  const kind =
    typeof status === 'object' && status !== null && 'kind' in status
      ? (status as { kind?: unknown }).kind
      : undefined
  if (
    typeof kind !== 'string' ||
    !Object.hasOwn(LEFTOVER_IHR_RETRY_KINDS, kind)
  ) {
    return 'not_a_retry_status'
  }
  if (!LEFTOVER_IHR_RETRY_KINDS[kind]) return null
  const error =
    typeof status === 'object' && status !== null && 'error' in status
      ? (status as { error?: unknown }).error
      : undefined
  if (error === undefined || error === null) return 'error_is_nullish'
  if (typeof error === 'string') return 'error_is_a_string'
  if (typeof error !== 'object') return 'error_is_not_an_object'
  const formatted = 'formatted' in error ? error.formatted : undefined
  if (typeof formatted === 'string') {
    const rateLimits =
      'rateLimits' in error
        ? (error as { rateLimits?: unknown }).rateLimits
        : undefined
    const rateLimitType =
      (typeof rateLimits === 'object' || typeof rateLimits === 'function') &&
      rateLimits !== null &&
      'rateLimitType' in rateLimits
        ? (rateLimits as { rateLimitType?: unknown }).rateLimitType
        : undefined
    return rateLimitType === undefined ||
      rateLimitType === null ||
      typeof rateLimitType === 'string'
      ? null
      : 'rate_limit_type_is_not_a_string'
  }
  if (formatted !== undefined) return 'formatted_is_not_a_string'
  if (error instanceof Error) return 'error_is_an_error_instance'
  if (Object.keys(error).length === 0) return 'error_has_no_keys'
  if ('headers' in error || 'requestID' in error)
    return 'error_has_api_error_keys'
  if ('connection' in error || 'isNetworkDown' in error) {
    return 'error_has_snapshot_keys'
  }
  return 'error_is_another_object'
}

// Several AppStateProviders can be mounted at once (exportRenderer renders a
// throwaway tree while the REPL is live), so mounted-ness is a count.
/** densable `GMn` — Xae throws outside AppStateProvider. */
export function leftoverIhrRetainStore(): void {
  getCollapseIhrState().leftoverIhrStoreMounts++
}

export function leftoverIhrReleaseStore(): void {
  const state = getCollapseIhrState()
  state.leftoverIhrStoreMounts = Math.max(0, state.leftoverIhrStoreMounts - 1)
}

/** Test hook: force the mounted state regardless of provider count. */
export function leftoverIhrMarkStoreMounted(on: boolean): void {
  getCollapseIhrState().leftoverIhrStoreMounts = on ? 1 : 0
}

export function leftoverIhrRequireStore(): void {
  if (getCollapseIhrState().leftoverIhrStoreMounts === 0) {
    throw new ReferenceError(
      'useSpinnerStore cannot be called outside of a SpinnerStoreContext provider (mounted by <AppStateProvider />)',
    )
  }
}

type LeftoverIhrCompactProgress =
  | { type: 'hooks_start'; hookType?: string }
  | { type: 'compact_start'; hintText?: string | null }
  | { type: 'compact_end' }

/** densable `Ihr` `bind(a)` — per-session setters. */
export function leftoverIhrBind(sessionId: string): {
  setMode: (mode: string, outputLimitRecovery?: unknown) => void
  setMessage: (message: string | null) => void
  setColors: (color: string | null, shimmer: string | null) => void
  setTurnEffort: (effort: unknown, model?: unknown) => void
  setRetryStatus: (status: unknown) => void
  setCompacting: (on: boolean, hint?: string | null) => void
  resetOverrides: () => void
  applyCompactProgress: (event: LeftoverIhrCompactProgress) => void
} {
  return {
    setMode(mode, outputLimitRecovery = null) {
      leftoverIhrPatch(sessionId, prev => {
        if (
          prev.mode === mode &&
          prev.outputLimitRecovery === outputLimitRecovery
        ) {
          return prev
        }
        return {
          ...prev,
          mode,
          thinkingStartedAt: mode === 'thinking' ? Date.now() : null,
          outputLimitRecovery,
        }
      })
    },
    setMessage(message) {
      leftoverIhrPatch(sessionId, prev =>
        prev.overrideMessage === message
          ? prev
          : { ...prev, overrideMessage: message },
      )
    },
    setColors(color, shimmer) {
      leftoverIhrPatch(sessionId, prev =>
        prev.overrideColor === color && prev.overrideShimmerColor === shimmer
          ? prev
          : { ...prev, overrideColor: color, overrideShimmerColor: shimmer },
      )
    },
    setTurnEffort(effort, model = null) {
      leftoverIhrPatch(
        sessionId,
        prev =>
          prev.turnEffort === effort && prev.turnModel === model
            ? prev
            : { ...prev, turnEffort: effort, turnModel: model },
        effort !== null || model !== null,
      )
    },
    setRetryStatus(status) {
      const { status: next, malformed } = leftoverIhrSanitizeRetry(status)
      const state = getCollapseIhrState()
      if (
        malformed !== null &&
        !state.leftoverIhrMalformedSeen.has(malformed)
      ) {
        state.leftoverIhrMalformedSeen.add(malformed)
        try {
          state.leftoverIhrOnMalformed(malformed)
        } catch {
          // gold: session unaffected
        }
      }
      leftoverIhrPatch(sessionId, prev =>
        prev.retryStatus === next ? prev : { ...prev, retryStatus: next },
      )
    },
    setCompacting(on, hint = null) {
      leftoverIhrPatch(sessionId, prev => {
        if (prev.isCompacting === on && prev.compactingHintText === hint) {
          return prev
        }
        return {
          ...prev,
          isCompacting: on,
          compactingHintText: hint,
          compactingStartTime: on
            ? (prev.compactingStartTime ?? Date.now())
            : null,
        }
      })
    },
    resetOverrides() {
      leftoverIhrPatch(sessionId, prev => ({
        ...prev,
        overrideMessage: null,
        overrideColor: null,
        overrideShimmerColor: null,
        isCompacting: false,
        compactingHintText: null,
        compactingStartTime: null,
        turnEffort: null,
        turnModel: null,
        retryStatus: null,
        outputLimitRecovery: null,
        defaultVerb: leftoverIhrPickVerb(),
      }))
    },
    applyCompactProgress(event) {
      leftoverIhrApplyCompactProgress(sessionId, event)
    },
  }
}

export const LEFTOVER_IHR_SESSION_START = 'Running SessionStart hooks…'

/** densable `Ihr` `I(r)` applyCompactProgress. */
export function leftoverIhrApplyCompactProgress(
  sessionId: string,
  event: LeftoverIhrCompactProgress,
): void {
  const bind = leftoverIhrBind(sessionId)
  switch (event.type) {
    case 'hooks_start':
      bind.setColors(
        'claudeBlue_FOR_SYSTEM_SPINNER',
        'claudeBlueShimmer_FOR_SYSTEM_SPINNER',
      )
      bind.setMessage(
        event.hookType === 'pre_compact'
          ? 'Running PreCompact hooks…'
          : event.hookType === 'post_compact'
            ? 'Running PostCompact hooks…'
            : LEFTOVER_IHR_SESSION_START,
      )
      return
    case 'compact_start':
      bind.setMessage('Compacting conversation')
      bind.setCompacting(true, event.hintText ?? null)
      return
    case 'compact_end':
      leftoverIhrPatch(sessionId, prev => {
        if (
          prev.overrideMessage === null &&
          prev.overrideColor === null &&
          prev.overrideShimmerColor === null &&
          !prev.isCompacting &&
          prev.compactingHintText === null &&
          prev.compactingStartTime === null
        ) {
          return prev
        }
        return {
          ...prev,
          overrideMessage: null,
          overrideColor: null,
          overrideShimmerColor: null,
          isCompacting: false,
          compactingHintText: null,
          compactingStartTime: null,
        }
      })
  }
}

/** densable `Ihr` `d` — `a(Ve())` each method. Optional id for tests. */
function leftoverIhrMain(mainSessionId?: string) {
  const bind = leftoverIhrBind(mainSessionId ?? getMainThreadAgentId())
  return {
    setMode: bind.setMode,
    setMessage: bind.setMessage,
    setColors: bind.setColors,
    setTurnEffort: bind.setTurnEffort,
    setRetryStatus: bind.setRetryStatus,
    setCompacting: bind.setCompacting,
    resetOverrides: bind.resetOverrides,
    applyCompactProgress: bind.applyCompactProgress,
  }
}

function leftoverIhrSetMode(
  sessionId: string,
  mode: string,
  outputLimitRecovery: unknown = null,
): void {
  leftoverIhrBind(sessionId).setMode(mode, outputLimitRecovery)
}

/** densable `Ihr` `setMode` on the session — Spinner `mode` effect. */
export function leftoverHhrSetMode(
  sessionId: string,
  mode: string,
  outputLimitRecovery?: unknown,
): void {
  leftoverIhrBind(sessionId).setMode(mode, outputLimitRecovery ?? null)
}

/** densable `Hhr(e)` — `xe(Xae(), …)` throws outside GMn. */
export function leftoverHhr(sessionId: string): number | null {
  leftoverIhrRequireStore()
  return leftoverIhrGet(sessionId).thinkingStartedAt
}

/** densable `Ohr` — `xe(Xae(), …)` throws outside GMn. */
export function leftoverIhrGet(sessionId: string): LeftoverIhrSlice {
  leftoverIhrRequireStore()
  return getCollapseIhrState().leftoverIhrState[sessionId] ?? leftoverIhrDefault
}

/**
 * densable `Ihr.get(t)` — `n.getState()[t??Ve()]??y`.
 * vdt `N.get()` / spinnerStore.get. No Xae throw.
 */
export function leftoverIhrPeek(sessionId?: string): LeftoverIhrSlice {
  const id = sessionId ?? getMainThreadAgentId()
  return getCollapseIhrState().leftoverIhrState[id] ?? leftoverIhrDefault
}

/** True when Ihr has materialized this session (not freeze `y`). */
export function leftoverIhrHas(sessionId: string): boolean {
  leftoverIhrRequireStore()
  return Object.hasOwn(getCollapseIhrState().leftoverIhrState, sessionId)
}

/** densable `Ihr` `evict(t)`. */
export function leftoverIhrEvict(sessionId: string): void {
  const state = getCollapseIhrState()
  if (!Object.hasOwn(state.leftoverIhrState, sessionId)) return
  const { [sessionId]: _dropped, ...rest } = state.leftoverIhrState
  state.leftoverIhrState = rest
  leftoverIhrNotify(state)
}

/** densable `Ihr` `applyEvent(t)`. */
type LeftoverIhrEvent =
  | {
      kind: 'agent-mode'
      agentId: string
      mode: string
      outputLimitRecovery?: unknown
    }
  | {
      kind: 'agent-retry-status'
      agentId: string
      retryStatus: unknown
    }
  | {
      kind: 'agent-turn-effort'
      agentId: string
      turnEffort: unknown
      turnModel?: unknown
    }
  | { kind: 'main-message'; message: string | null }
  | {
      kind: 'main-colors'
      color: string | null
      shimmerColor: string | null
    }

export function leftoverIhrApplyEvent(
  event: LeftoverIhrEvent,
  mainSessionId?: string,
): void {
  switch (event.kind) {
    case 'agent-mode':
      leftoverIhrBind(event.agentId).setMode(
        event.mode,
        event.outputLimitRecovery,
      )
      return
    case 'agent-retry-status':
      leftoverIhrBind(event.agentId).setRetryStatus(event.retryStatus)
      return
    case 'agent-turn-effort':
      leftoverIhrBind(event.agentId).setTurnEffort(
        event.turnEffort,
        event.turnModel,
      )
      return
    case 'main-message':
      leftoverIhrMain(mainSessionId).setMessage(event.message)
      return
    case 'main-colors':
      leftoverIhrMain(mainSessionId).setColors(event.color, event.shimmerColor)
  }
}

/** densable Ihr instance `Wr` — REPL `spinnerStore`. */
export const leftoverIhr = {
  get: leftoverIhrPeek,
  bind: leftoverIhrBind,
  subscribe: leftoverIhrSubscribe,
  getSnapshot: leftoverIhrGetSnapshot,
  evict: leftoverIhrEvict,
  applyEvent: leftoverIhrApplyEvent,
  get main() {
    return leftoverIhrMain()
  },
}

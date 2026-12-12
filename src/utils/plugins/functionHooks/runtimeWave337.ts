/**
 * Function hooks submodule: 2.1.335–2.1.337 runtime state, coordinators & helpers.
 *
 * Covers:
 * - #8:  Late `on()` registration inside a running `session.start` hook (`Hc` / `nNi`)
 * - #41: Critical-path wait & yield coordinator (`Ver` / `givesWay` / `beginUserDecision`)
 * - #62: Non-fullscreen toast-behind-warning deferral metadata & `fullPaneClosedAt` / panel guard
 * - #133: `view.isScrolledBack` boolean-flip store
 * - #182: Mod tool activity heartbeat callback for cloud turn stall watchdog
 * - #374: `Hwe` ahead-of-render input/focus router & `Phd` focus holder retention
 * - #384: Per-pane scroll offset persistence across tab switches
 */
import { logForDebugging } from '../../debug.js'
import { RootSessionSlot, getBootstrapSession } from '../../sessionHost.js'
import {
  beginUserDecision as beginSessionUserDecision,
  endUserDecision as endSessionUserDecision,
  getCriticalPathWaitKeys as getSessionCriticalPathWaitKeys,
  getMainLoopRefcount as getSessionMainLoopRefcount,
  getNestedBlockedChainCount as getSessionNestedBlockedChainCount,
  getNestedBlockedChains as getSessionNestedBlockedChains,
  getSessionState,
  getUserDecisionsPendingCount as getSessionUserDecisionsPendingCount,
  isUserDecisionPending as isSessionUserDecisionPending,
  isWaitingOnUser as isSessionWaitingOnUser,
  notifyCriticalPathWaitBlocking as notifySessionCriticalPathWaitBlocking,
  notifyCriticalPathWaitUnblocking as notifySessionCriticalPathWaitUnblocking,
  notifyNestedPromptBlocking as notifySessionNestedPromptBlocking,
  notifyNestedPromptUnblocking as notifySessionNestedPromptUnblocking,
  resetCriticalPathState as resetSessionCriticalPathState,
  setMainLoopRefcount as setSessionMainLoopRefcount,
  setSessionTrackerState,
  sweepOrphanedCriticalPathWaits as sweepSessionOrphanedCriticalPathWaits,
} from '../../sessionState.js'
import {
  functionHookPatternMatches,
  parseFunctionHookPattern,
} from './constants.js'

// ---------------------------------------------------------------------------
// #8: Late `on()` inside running `session.start` hook (`Hc` / `nNi`)
// ---------------------------------------------------------------------------

/** Gold `Hc` — events that may only be registered in `register()`, never late in `session.start`. */
export const LATE_REGISTER_BANNED_EVENTS = [
  'engine.create',
  'plugin.register',
  'session.start',
] as const

export type LateRegisterScanInfo = {
  pluginName: string
  scan?: {
    hooks?: readonly string[]
  }
}

/**
 * Gold `nNi({ pluginName, scan }, patterns)` — validates late `on()` calls
 * made during a running `session.start` hook.
 */
export function validateLateSessionStartHooks(
  info: LateRegisterScanInfo,
  patterns: readonly string[],
): void {
  const { pluginName, scan } = info
  for (const pattern of patterns) {
    const parsed = parseFunctionHookPattern(pattern)
    if (!parsed.ok) {
      throw new Error(`${pluginName}: registered ${parsed.reason}`)
    }
    if (scan?.hooks !== undefined) {
      const seenInScan = scan.hooks.some(
        scanned =>
          scanned === pattern || functionHookPatternMatches(scanned, pattern),
      )
      if (!seenInScan) {
        throw new Error(
          `${pluginName}: registered ${pattern}, which the scan of its hooks module did not see (host check)`,
        )
      }
    }
    const banned = LATE_REGISTER_BANNED_EVENTS.find(evt =>
      functionHookPatternMatches(pattern, evt),
    )
    if (banned !== undefined) {
      throw new Error(
        `${pluginName}: on("${pattern}") in a session.start hook: a hook on ${banned} is for register()`,
      )
    }
  }
}

export type SessionStartLiveFrame = {
  pluginName: string
  isLive: boolean
  onLateRegistered?: (pattern: string) => void
}

// ---------------------------------------------------------------------------
// #41: Critical-path wait & yield coordinator (gold `Ver` / `His` / `D`)
// ---------------------------------------------------------------------------

export const CRITICAL_PATH_WAIT_TIMEOUT_MS = 60_000
export const CRITICAL_PATH_WAIT_REGISTERED_EVENT =
  'critical_path_wait_registered'

export type CriticalPathSessionState = 'idle' | 'running' | 'requires_action'

/**
 * Facade over `sessionState.ts` (single owner of `mainLoopRefcount`,
 * `nestedBlockedChains`, `criticalPathWaitKeys`, `userDecisionsPending`, and
 * `waitingOnUser`). Eliminates state split between plugin critical-path waits
 * and the real session loop refcount / orphan sweep.
 */
export class PluginCriticalPathCoordinator {
  lastWaitingOnUser = false
  chainExcessLogged = false
  refusedLeads = new WeakSet<object>()
  writtenSlim = new WeakSet<object>()

  onWaitingOnUserChanged?: (waiting: boolean) => void
  onUserDecisionPendingChanged?: (pending: boolean) => void
  onEvent?: (
    level: 'info' | 'warn',
    event: string,
    meta: Record<string, unknown>,
  ) => void

  constructor(_options?: { forwardToSessionState?: boolean }) {}

  get userDecisionsPending(): number {
    return getSessionUserDecisionsPendingCount()
  }

  get currentState(): CriticalPathSessionState {
    return getSessionState()
  }

  get mainLoopRefcount(): number {
    return getSessionMainLoopRefcount()
  }

  get nestedBlockedChainCount(): number {
    return getSessionNestedBlockedChainCount()
  }

  get nestedBlockedChains(): Record<string, boolean> {
    const out: Record<string, boolean> = Object.create(null)
    for (const key of Object.keys(getSessionNestedBlockedChains())) {
      out[key] = true
    }
    return out
  }

  get criticalPathWaitKeys(): Record<string, boolean> {
    const out: Record<string, boolean> = Object.create(null)
    for (const key of getSessionCriticalPathWaitKeys()) {
      out[key] = true
    }
    return out
  }

  beginUserDecision(): void {
    const prev = getSessionUserDecisionsPendingCount()
    beginSessionUserDecision()
    if (prev === 0 && getSessionUserDecisionsPendingCount() === 1) {
      this.onUserDecisionPendingChanged?.(true)
    }
    this.emitIfWaitingChanged()
  }

  endUserDecision(): void {
    if (getSessionUserDecisionsPendingCount() === 0) return
    endSessionUserDecision()
    if (getSessionUserDecisionsPendingCount() === 0) {
      this.onUserDecisionPendingChanged?.(false)
    }
    this.emitIfWaitingChanged()
  }

  get userDecisionPending(): boolean {
    return isSessionUserDecisionPending()
  }

  getState(): CriticalPathSessionState {
    return getSessionState()
  }

  setState(state: CriticalPathSessionState): void {
    setSessionTrackerState(state)
    this.emitIfWaitingChanged()
  }

  get waitingOnUser(): boolean {
    return isSessionWaitingOnUser()
  }

  setMainLoopRefcount(count: number): void {
    const hadCriticalWaits =
      count === 0 ? getSessionCriticalPathWaitKeys().length : 0
    setSessionMainLoopRefcount(count)
    if (hadCriticalWaits > 0) {
      this.emitLog('warn', 'critical_path_wait_outlived_brackets', {
        swept: hadCriticalWaits,
        nested_blocked_chain_count: getSessionNestedBlockedChainCount(),
        session_state: getSessionState(),
      })
    }
    this.emitIfWaitingChanged()
  }

  sweepOrphanedCriticalPathWaits(): number {
    const swept = sweepSessionOrphanedCriticalPathWaits()
    if (swept === 0) return 0
    this.emitLog('warn', 'critical_path_wait_outlived_brackets', {
      swept,
      nested_blocked_chain_count: getSessionNestedBlockedChainCount(),
      session_state: getSessionState(),
    })
    this.emitIfWaitingChanged()
    return swept
  }

  emitIfWaitingChanged(): void {
    this.checkChainInvariant()
    const waiting = isSessionWaitingOnUser()
    if (waiting !== this.lastWaitingOnUser) {
      this.lastWaitingOnUser = waiting
      this.onWaitingOnUserChanged?.(waiting)
    }
  }

  checkChainInvariant(): void {
    const blockedCount = getSessionNestedBlockedChainCount()
    const refcount = getSessionMainLoopRefcount()
    if (blockedCount - refcount > 0) {
      if (!this.chainExcessLogged) {
        this.chainExcessLogged = true
        this.emitLog('warn', 'nested_chain_count_exceeds_refcount', {
          nested_blocked_chain_count: blockedCount,
          main_loop_refcount: refcount,
          session_state: getSessionState(),
        })
      }
    } else {
      this.chainExcessLogged = false
    }
  }

  notifyNestedPromptBlocking(key: string): boolean {
    return this.registerBlockedChain(key, true)
  }

  notifyNestedPromptUnblocking(key: string): boolean {
    if (getSessionNestedBlockedChains()[key] === undefined) return false
    notifySessionNestedPromptUnblocking(key)
    this.emitIfWaitingChanged()
    return true
  }

  notifyCriticalPathWaitBlocking(key: string): boolean {
    const registered = notifySessionCriticalPathWaitBlocking(key)
    if (registered) {
      this.emitIfWaitingChanged()
      this.emitLog('info', CRITICAL_PATH_WAIT_REGISTERED_EVENT, {
        nested_blocked_chain_count: getSessionNestedBlockedChainCount(),
        main_loop_refcount: getSessionMainLoopRefcount(),
        session_state: getSessionState(),
      })
      return true
    }
    return false
  }

  notifyCriticalPathWaitUnblocking(key: string): void {
    notifySessionCriticalPathWaitUnblocking(key)
    this.emitIfWaitingChanged()
  }

  registerBlockedChain(key: string, _isPrompt: boolean): boolean {
    if (process.env.CLAUDE_CODE_DISABLE_NESTED_CHAIN_IDLE) return false
    if (getSessionNestedBlockedChains()[key] !== undefined) return false
    notifySessionNestedPromptBlocking(key)
    if (getSessionNestedBlockedChains()[key] === undefined) return false
    this.emitIfWaitingChanged()
    return true
  }

  /**
   * Gold `Ver.givesWay(reason)`: true when a plugin's unanswered `ui.ask` or
   * waiting pane is holding the critical path, so queued IDE/Desktop client
   * turns yield immediately instead of waiting up to `CRITICAL_PATH_WAIT_TIMEOUT_MS` (60s).
   */
  givesWay(reason?: string): boolean {
    if (reason === 'force') return true
    return (
      isSessionUserDecisionPending() ||
      getSessionCriticalPathWaitKeys().length > 0 ||
      isSessionWaitingOnUser()
    )
  }

  markRefusedLead(lead: object): void {
    this.refusedLeads.add(lead)
  }

  isSlimOnceRefused(lead: object): boolean {
    if (!this.refusedLeads.has(lead)) return false
    if (this.writtenSlim.has(lead)) return false
    this.writtenSlim.add(lead)
    return true
  }

  reset(): void {
    resetSessionCriticalPathState()
    this.lastWaitingOnUser = false
    this.chainExcessLogged = false
  }

  private emitLog(
    level: 'info' | 'warn',
    event: string,
    meta: Record<string, unknown>,
  ): void {
    this.onEvent?.(level, event, meta)
    logForDebugging(`[plugin-critical-path] ${event} ${JSON.stringify(meta)}`, {
      level,
    })
  }
}

// ---------------------------------------------------------------------------
// #62: Toast-behind-warning deferral metadata & fullPaneClosedAt
// ---------------------------------------------------------------------------

export type DeferredToastMetadata = {
  plugin: string
  text: string
  timeoutMs?: number
  place?: 'bar'
  key?: string
  priority?: 'low' | 'medium'
  /** Outside fullscreen, unplaced plugin toasts wait behind active warnings; timer starts only when shown. */
  deferBehindWarning: boolean
  enqueuedAt: number
  shownAt?: number
}

// ---------------------------------------------------------------------------
// #374: `Hwe` ahead-of-render input/focus router & `Phd` focus holder retention
// ---------------------------------------------------------------------------

export type FocusableTargetRef = {
  plugin: string
  element?: unknown
  tag?: string
  key?: string
  isAutoFocus?: boolean
}

export type FocusHolderState = {
  holder: FocusableTargetRef | null
  index: number | null
}

/**
 * Gold `Phd` — preserves focus holder identity across in-flight hook redraws
 * when the same `(plugin, element)` (or unique key) still exists in the new tree.
 */
export function retainFocusHolderAcrossRedraw(
  prev: FocusHolderState,
  prevTargets: readonly FocusableTargetRef[],
  nextTargets: readonly FocusableTargetRef[],
): {
  indexNow: number | null
  holderNow: FocusableTargetRef | null
  isHeldNow: boolean
  kept: boolean
  land: (nextIndex: number | null) => FocusHolderState
} {
  const land = (nextIndex: number | null): FocusHolderState => {
    if (
      nextIndex === null ||
      nextIndex < 0 ||
      nextIndex >= nextTargets.length
    ) {
      return { holder: null, index: null }
    }
    return { holder: nextTargets[nextIndex] ?? null, index: nextIndex }
  }
  if (nextTargets.length === 0) {
    return {
      indexNow: null,
      holderNow: null,
      isHeldNow: false,
      kept: false,
      land,
    }
  }
  const target =
    prev.holder ??
    (prev.index !== null ? (prevTargets[prev.index] ?? null) : null)
  if (target === null) {
    return {
      indexNow: null,
      holderNow: null,
      isHeldNow: false,
      kept: false,
      land,
    }
  }
  const atSameIndex = prev.index !== null ? nextTargets[prev.index] : undefined
  if (
    atSameIndex !== undefined &&
    atSameIndex.plugin === target.plugin &&
    atSameIndex.element === target.element
  ) {
    return {
      indexNow: prev.index,
      holderNow: atSameIndex,
      isHeldNow: true,
      kept: true,
      land,
    }
  }
  const matches: number[] = []
  for (let i = 0; i < nextTargets.length; i += 1) {
    const candidate = nextTargets[i]!
    if (
      candidate.plugin === target.plugin &&
      candidate.element === target.element
    ) {
      matches.push(i)
    }
  }
  if (matches.length === 1) {
    const idx = matches[0]!
    return {
      indexNow: idx,
      holderNow: nextTargets[idx] ?? null,
      isHeldNow: true,
      kept: true,
      land,
    }
  }
  if (target.key !== undefined) {
    const byKey = nextTargets.findIndex(
      candidate =>
        candidate.plugin === target.plugin && candidate.key === target.key,
    )
    if (byKey >= 0) {
      return {
        indexNow: byKey,
        holderNow: nextTargets[byKey] ?? null,
        isHeldNow: true,
        kept: true,
        land,
      }
    }
  }
  return {
    indexNow: null,
    holderNow: null,
    isHeldNow: false,
    kept: false,
    land,
  }
}

export type AheadOfRenderRouterConfig<TContext = string> = {
  isAhead: () => boolean
  contextNow: TContext
  focusedNow: FocusableTargetRef | null
  contextRendered: TContext
  focusedRendered: FocusableTargetRef | null
  handlers?: Partial<Record<string, () => void>>
  inputs?: {
    onText?: (text: string, target: FocusableTargetRef) => boolean | undefined
    onAction?: (
      action: string,
      target: FocusableTargetRef,
    ) => boolean | undefined
  }
  selectKeys?: {
    intercept?: (key: string, target: FocusableTargetRef) => boolean | undefined
  }
}

/**
 * Gold `Hwe` — routes button presses, typed text, and select picks against the
 * latest live (`focusedNow`/`contextNow`) target when the rendered frame lags
 * behind an in-flight hook redraw (`isAhead() === true`), preventing lost input.
 */
export function createAheadOfRenderInputRouter<TContext = string>(
  config: AheadOfRenderRouterConfig<TContext>,
): {
  readonly isAhead: boolean
  readonly activeContext: TContext
  readonly activeFocused: FocusableTargetRef | null
  dispatchAction: (action: string) => boolean
  dispatchText: (text: string) => boolean
  dispatchSelectKey: (key: string) => boolean
} {
  const ahead = config.isAhead()
  const activeContext = ahead ? config.contextNow : config.contextRendered
  const activeFocused = ahead ? config.focusedNow : config.focusedRendered
  return {
    isAhead: ahead,
    activeContext,
    activeFocused,
    dispatchAction(action: string): boolean {
      const target = config.isAhead()
        ? config.focusedNow
        : config.focusedRendered
      if (target !== null && config.inputs?.onAction) {
        const handled = config.inputs.onAction(action, target)
        if (handled === true) return true
      }
      const handler = config.handlers?.[action]
      if (handler !== undefined) {
        handler()
        return true
      }
      return false
    },
    dispatchText(text: string): boolean {
      const target = config.isAhead()
        ? config.focusedNow
        : config.focusedRendered
      if (target === null || !config.inputs?.onText) return false
      return config.inputs.onText(text, target) !== false
    },
    dispatchSelectKey(key: string): boolean {
      const target = config.isAhead()
        ? config.focusedNow
        : config.focusedRendered
      if (target === null || !config.selectKeys?.intercept) return false
      return config.selectKeys.intercept(key, target) !== false
    },
  }
}

// ---------------------------------------------------------------------------
// Per-session runtime state (RootSessionSlot)
// ---------------------------------------------------------------------------

export type ModToolActivityHeartbeatCallback = (meta: {
  plugin?: string
  op: string
  at: number
}) => void

type Wave337Runtime = {
  sessionStartFrames: Map<string, SessionStartLiveFrame[]>
  criticalPath: PluginCriticalPathCoordinator
  toolActivityHeartbeat: ModToolActivityHeartbeatCallback | undefined
  isScrolledBack: boolean | undefined
  scrolledBackListeners: Set<(isScrolledBack: boolean) => void>
  fullPaneClosedAt: Map<string, number>
  paneScrollOffsets: Map<string, number>
  deferredToasts: DeferredToastMetadata[]
}

function createInitialWave337Runtime(): Wave337Runtime {
  return {
    sessionStartFrames: new Map(),
    criticalPath: new PluginCriticalPathCoordinator({
      forwardToSessionState: true,
    }),
    toolActivityHeartbeat: undefined,
    isScrolledBack: undefined,
    scrolledBackListeners: new Set(),
    fullPaneClosedAt: new Map(),
    paneScrollOffsets: new Map(),
    deferredToasts: [],
  }
}

const wave337Slot = new RootSessionSlot<Wave337Runtime>(
  createInitialWave337Runtime,
)

function w337State(): Wave337Runtime {
  return wave337Slot.of(getBootstrapSession())
}

export function resetWave337RuntimeForTests(): void {
  const cur = w337State()
  cur.criticalPath.reset()
  Object.assign(cur, createInitialWave337Runtime())
}

// --- #8: Live session.start frame tracking ---

export function enterSessionStartFrame(
  pluginName: string,
  onLateRegistered?: (pattern: string) => void,
): SessionStartLiveFrame {
  const frame: SessionStartLiveFrame = {
    pluginName,
    isLive: true,
    onLateRegistered,
  }
  const map = w337State().sessionStartFrames
  const stack = map.get(pluginName) ?? []
  stack.push(frame)
  map.set(pluginName, stack)
  return frame
}

export function exitSessionStartFrame(frame: SessionStartLiveFrame): void {
  frame.isLive = false
  const map = w337State().sessionStartFrames
  const stack = map.get(frame.pluginName)
  if (!stack) return
  const idx = stack.lastIndexOf(frame)
  if (idx >= 0) stack.splice(idx, 1)
  if (stack.length === 0) map.delete(frame.pluginName)
}

export function getActiveSessionStartFrame(
  pluginName: string,
): SessionStartLiveFrame | undefined {
  const stack = w337State().sessionStartFrames.get(pluginName)
  if (!stack || stack.length === 0) return undefined
  for (let i = stack.length - 1; i >= 0; i -= 1) {
    if (stack[i]?.isLive) return stack[i]
  }
  return undefined
}

// --- #41: Critical path coordinator accessor ---

export function getPluginCriticalPathCoordinator(): PluginCriticalPathCoordinator {
  return w337State().criticalPath
}

// --- #182: Mod tool activity heartbeat ---

export function setModToolActivityHeartbeat(
  cb: ModToolActivityHeartbeatCallback | undefined,
): void {
  w337State().toolActivityHeartbeat = cb
}

export function emitModToolActivityHeartbeat(
  op: string,
  plugin?: string,
): void {
  const cb = w337State().toolActivityHeartbeat
  if (!cb) return
  try {
    cb({ plugin, op, at: Date.now() })
  } catch {
    // Watchdog reset callback must never fail a mod tool call
  }
}

// --- #133: `view.isScrolledBack` boolean-flip tracking ---

export function getUiViewScrolledBack(): boolean | undefined {
  return w337State().isScrolledBack
}

/**
 * Sets `view.isScrolledBack` and fires listeners ONLY when the boolean flips
 * (not on every scrolled row), matching gold `Nuo` / `zC`.
 */
export function setUiViewScrolledBack(isScrolledBack: boolean): boolean {
  const state = w337State()
  if (state.isScrolledBack === isScrolledBack) return false
  state.isScrolledBack = isScrolledBack
  for (const listener of [...state.scrolledBackListeners]) {
    try {
      listener(isScrolledBack)
    } catch {
      // ignore listener errors
    }
  }
  return true
}

export function subscribeUiViewScrolledBack(
  listener: (isScrolledBack: boolean) => void,
): () => void {
  const set = w337State().scrolledBackListeners
  set.add(listener)
  return () => {
    set.delete(listener)
  }
}

// --- #62: `fullPaneClosedAt` & deferred toast-behind-warning ---

export function recordFullPaneClosedAt(
  paneId: string,
  at: number = Date.now(),
): void {
  w337State().fullPaneClosedAt.set(paneId, at)
}

export function getFullPaneClosedAt(paneId: string): number | undefined {
  return w337State().fullPaneClosedAt.get(paneId)
}

export function clearFullPaneClosedAt(paneId?: string): void {
  if (paneId === undefined) {
    w337State().fullPaneClosedAt.clear()
  } else {
    w337State().fullPaneClosedAt.delete(paneId)
  }
}

export type PluginToastQueueEntry = {
  key: string
  priority?: 'low' | 'medium' | 'high' | 'immediate'
}

export type NonFullscreenPluginToastPlan = {
  isWaiting: boolean
  givesWay?: string
  isCutShort: boolean
}

const PLUGIN_TOAST_QUEUE_CAP = 50

/**
 * Official 2.1.337 (#62) `Bwc` (`chunk-872997pb.js@1913250`): decide whether a
 * non-fullscreen mod toast must wait behind an active/queued warning or another
 * plugin's toast, and which older toast from the same plugin gives way.
 */
export function planNonFullscreenPluginToast(
  state: {
    current: PluginToastQueueEntry | null
    queue: readonly PluginToastQueueEntry[]
    isHeld: boolean
    isWarningShown: boolean
    isWarningWaiting: boolean
  },
  plugin: string,
  ownerOfKey: (key: string | undefined) => string | undefined,
): NonFullscreenPluginToastPlan {
  if (state.isHeld) {
    const samePlugin = state.queue.filter(
      item => ownerOfKey(item.key) === plugin,
    )
    return {
      isWaiting: false,
      givesWay:
        samePlugin.length < PLUGIN_TOAST_QUEUE_CAP
          ? undefined
          : samePlugin[0]?.key,
      isCutShort: false,
    }
  }
  const currentOwner = ownerOfKey(state.current?.key)
  const samePluginShown = currentOwner === plugin
  const isWaiting =
    state.isWarningShown ||
    state.isWarningWaiting ||
    (currentOwner !== undefined && !samePluginShown) ||
    state.queue.some(item => ownerOfKey(item.key) !== undefined)
  const isCutShort = !isWaiting && samePluginShown
  let givesWay: string | undefined
  if (isCutShort) {
    givesWay = state.current?.key
  } else {
    for (let i = state.queue.length - 1; i >= 0; i--) {
      if (ownerOfKey(state.queue[i]?.key) === plugin) {
        givesWay = state.queue[i]?.key
        break
      }
    }
  }
  return { isWaiting, givesWay, isCutShort }
}

export function recordDeferredToastBehindWarning(
  meta: Omit<DeferredToastMetadata, 'enqueuedAt' | 'deferBehindWarning'>,
  opts: { isFullscreen?: boolean; hasActiveWarning?: boolean } = {},
): DeferredToastMetadata {
  const deferBehindWarning =
    opts.isFullscreen !== true &&
    meta.place === undefined &&
    opts.hasActiveWarning === true
  const entry: DeferredToastMetadata = {
    ...meta,
    deferBehindWarning,
    enqueuedAt: Date.now(),
    ...(deferBehindWarning ? {} : { shownAt: Date.now() }),
  }
  if (deferBehindWarning) {
    w337State().deferredToasts.push(entry)
  }
  return entry
}

export function releaseDeferredToastsAfterWarning(): DeferredToastMetadata[] {
  const state = w337State()
  const now = Date.now()
  const released = state.deferredToasts.map(item => ({
    ...item,
    shownAt: now,
  }))
  state.deferredToasts.length = 0
  return released
}

export function getDeferredToastsBehindWarning(): readonly DeferredToastMetadata[] {
  return w337State().deferredToasts
}

// --- #384: Per-pane scroll offset persistence across tab switches ---

export function getPaneScrollOffset(paneId: string): number {
  return w337State().paneScrollOffsets.get(paneId) ?? 0
}

export function setPaneScrollOffset(paneId: string, offset: number): number {
  const clamped = Math.max(0, Math.floor(offset))
  w337State().paneScrollOffsets.set(paneId, clamped)
  return clamped
}

export function clearPaneScrollOffset(paneId?: string): void {
  if (paneId === undefined) {
    w337State().paneScrollOffsets.clear()
  } else {
    w337State().paneScrollOffsets.delete(paneId)
  }
}

import {
  getActiveSubconversation,
  getBootstrapSession,
  RootSessionSlot,
} from 'src/utils/sessionHost.js'

/**
 * Marks that an interaction occurred.
 *
 * By default the actual Date.now() call is deferred until the next Ink render
 * frame (via flushInteractionTime()) so we avoid calling Date.now() on every
 * single keypress.
 *
 * Pass `immediate = true` when calling from React useEffect callbacks or
 * other code that runs *after* the Ink render cycle has already flushed.
 * Without it the timestamp stays stale until the next render, which may never
 * come if the user is idle (e.g. permission dialog waiting for input).
 */
export function updateLastInteractionTime(immediate?: boolean): void {
  // Official Dq  - n().userPresence.recordInteraction(e)
  getBootstrapSession().userPresence.recordInteraction(immediate)
}

/**
 * If an interaction was recorded since the last flush, update the timestamp
 * now. Called by Ink before each render cycle so we batch many keypresses into
 * a single Date.now() call.
 * Official Mq  - n().userPresence.flushIfDirty()
 */
export function flushInteractionTime(): void {
  getBootstrapSession().userPresence.flushIfDirty()
}

/**
 * Official A4  - n().userPresence.interactionFired.subscribe(e).
 * Fires when user interaction is flushed (keypress/click  - update  - flush).
 * useReplBridge uses this as the A.current latch for ready-push suppression.
 */
export function onInteraction(listener: () => void): () => void {
  return getBootstrapSession().userPresence.interactionFired.subscribe(listener)
}

export function getLastInteractionTime(): number {
  return getBootstrapSession().userPresence.lastInteractionTime()
}

/** Official qGo  - main query loop is mid-turn. */
export function getMainLoopBusy(): boolean {
  return getBootstrapSession().surfaceCapabilities.mainLoopBusy()
}

const mainLoopBusyListeners = new RootSessionSlot(() => new Set<() => void>())

/** useSyncExternalStore subscribe for densable vou() live busy. */
export function subscribeMainLoopBusy(listener: () => void): () => void {
  const listeners = mainLoopBusyListeners.of(getBootstrapSession())
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Official jGo  - set while REPL onQuery owns the queryGuard. */
export function setMainLoopBusy(value: boolean): void {
  const session = getBootstrapSession()
  if (session.surfaceCapabilities.mainLoopBusy() === value) return
  session.surfaceCapabilities.replaceMainLoopBusy(value)
  for (const listener of mainLoopBusyListeners.of(session)) {
    listener()
  }
}

/**
 * official mde @178556584
 * `function mde(){return n().userPresence.scrollDraining()}`
 */
export function getIsScrollDraining(): boolean {
  return getBootstrapSession().userPresence.scrollDraining()
}

/**
 * official JYe @178556646
 * `async function JYe(){return n().userPresence.waitForScrollIdle()}`
 */
export async function waitForScrollIdle(): Promise<void> {
  return getBootstrapSession().userPresence.waitForScrollIdle()
}

export function getSdkBetas(): string[] | undefined {
  const sub = getActiveSubconversation()
  if (sub && 'sdkBetas' in sub) {
    return sub.sdkBetas
  }
  return getBootstrapSession().surfaceCapabilities.sdkBetas()
}

export function setSdkBetas(betas: string[] | undefined): void {
  const sub = getActiveSubconversation()
  if (sub && 'sdkBetas' in sub) {
    sub.sdkBetas = betas
    return
  }
  getBootstrapSession().surfaceCapabilities.replaceSdkBetas(betas)
}

/**
 * Official hht  - declared request_user_dialog kinds the SDK host supports.
 */
export function getSdkSupportedDialogKinds(): string[] | undefined {
  return getBootstrapSession().surfaceCapabilities.sdkSupportedDialogKinds()
}

/**
 * Official xyn  - set declared dialog kinds + source ('initialize' | 'restored').
 * Pass undefined to clear.
 */
export function setSdkSupportedDialogKinds(
  kinds: string[] | undefined,
  source?: string,
): void {
  getBootstrapSession().surfaceCapabilities.declareDialogKinds(
    kinds,
    kinds === undefined ? undefined : (source ?? 'initialize'),
  )
}

/** Official Z8o  - source of declared kinds, or 'none' when unset. */
export function getSdkSupportedDialogKindsSource(): string {
  const kinds =
    getBootstrapSession().surfaceCapabilities.sdkSupportedDialogKinds()
  if (kinds === undefined) return 'none'
  return (
    getBootstrapSession().surfaceCapabilities.sdkSupportedDialogKindsSource() ??
    'none'
  )
}

/** Official Q8o  - mark print requestDialog host active. */
export function setSdkDialogHostActive(active: boolean): void {
  getBootstrapSession().surfaceCapabilities.markSdkDialogHostActive(active)
}

/** Official mht  - whether createPrintRequestDialog host is armed. */
export function isSdkDialogHostActive(): boolean {
  return getBootstrapSession().surfaceCapabilities.sdkDialogHostActive()
}

/**
 * densable uE  - truthy when a terminal is attached to this bg session.
 */
export function getAttacherCaps(): Record<string, unknown> | null {
  return getBootstrapSession().surfaceCapabilities.attacherCaps()
}

/** densable Tci listeners  - REt = Tci.subscribe; Eci setAttacherCaps emits. */
const attacherCapsListeners = new RootSessionSlot(() => new Set<() => void>())

/**
 * densable REt / Tci.subscribe  - fire when attacher caps change (attach/detach).
 * Used by CUt park restore: when SB() becomes false (terminal attached),
 * clear the parked needs and restore prior tempo.
 */
export function subscribeAttacherCaps(listener: () => void): () => void {
  const listeners = attacherCapsListeners.of(getBootstrapSession())
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/**
 * densable tii / Eci  - set/clear attacher caps from rendezvous `attacher-caps`.
 * Emits Tci so parked CUt restores prior job tempo on attach.
 */
export function setAttacherCaps(
  caps: Record<string, unknown> | null | undefined,
): void {
  const session = getBootstrapSession()
  session.surfaceCapabilities.replaceAttacherCaps(caps ?? null)
  for (const l of attacherCapsListeners.of(session)) {
    try {
      l()
    } catch {
      // ignore listener errors
    }
  }
}

/**
 * Official On @178580174  - `n().surfaceCapabilities.caps().workspace==="remote"`
 * (export alias getIsRemoteMode). Not a STATE latch.
 */
export function getIsRemoteMode(): boolean {
  return getBootstrapSession().surfaceCapabilities.caps().workspace === 'remote'
}

/**
 * Official P4 @178580241  - `n().surfaceCapabilities.markRemote(e)`
 * (export alias setIsRemoteMode).
 */
export function setIsRemoteMode(value: boolean): void {
  getBootstrapSession().surfaceCapabilities.markRemote(value)
}

// System prompt section accessors

export function getSystemPromptSectionCache(): Map<string, string | null> {
  return getBootstrapSession().promptAssembly.sections() as Map<
    string,
    string | null
  >
}

/**
 * Official Jkn @178580352  - `n().promptAssembly.recordSection(e,t)`
 * (no size cap; no STATE dual-write).
 */
export function setSystemPromptSectionCacheEntry(
  name: string,
  value: string | null,
): void {
  getBootstrapSession().promptAssembly.recordSection(name, value)
}

/**
 * Official A7e @178580408  - `forgetAllSections(),Ivt()` where
 * Ivt=`noteInvalidation()`.
 */
export function clearSystemPromptSectionState(): void {
  const pa = getBootstrapSession().promptAssembly
  pa.forgetAllSections()
  pa.noteInvalidation()
}

/**
 * Official `tte` @179328951 — `n().promptAssembly.epoch()`.
 * Capture before fetchSystemPromptParts / REPL context Promise.all.
 */
export function getPromptRenderEpoch(): number {
  return getBootstrapSession().promptAssembly.epoch()
}

// Last emitted date accessors (for detecting midnight date changes)

export function getLastEmittedDate(): string | null {
  return getBootstrapSession().promptAssembly.lastEmittedDate()
}

export function setLastEmittedDate(date: string | null): void {
  getBootstrapSession().promptAssembly.replaceLastEmittedDate(date)
}

/** densable FC  - true while REPL Remote Control bridge is live. */
export function isReplBridgeActive(): boolean {
  return getBootstrapSession().surfaceCapabilities.replBridgeActive()
}

/** densable eDe  - set when bridge connects / fails / tears down. */
export function setReplBridgeActive(active: boolean): void {
  if (getBootstrapSession().surfaceCapabilities.replBridgeActive() === active) {
    return
  }
  getBootstrapSession().surfaceCapabilities.replaceReplBridgeActive(active)
  // Do NOT clear replBridgeSessionId here  - failed→ready reconnect must
  // keep the cse_* so teleport/G7 still match. Clear only on teardown via
  // setReplBridgeSessionId(undefined).
}

/** densable bridge cse_* id for G7 teleport mark + remint suppress. */
export function getReplBridgeSessionId(): string | undefined {
  return getBootstrapSession().surfaceCapabilities.replBridgeSessionId()
}

export function setReplBridgeSessionId(sessionId: string | undefined): void {
  getBootstrapSession().surfaceCapabilities.replaceReplBridgeSessionId(
    sessionId,
  )
}

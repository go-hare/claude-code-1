/**
 * densable 2.1.224 #5 — cross-session inbound peer message gate.
 *
 * SEA: TPr / lya / Bqp / jqp / PRn / vPr·zqp / Kei / xRn·dya / hold buffer
 * (hqb=100) / peer_inbound_gate / Wei (tengu_harbor_kite_mode_emit).
 *
 * Pure decision + hold buffer + mode-getter registry + release-on-change.
 * Wire UDS/bridge drain through gatePeerInboundMessage / gatePeerInboundQueuedCommand.
 */

import type { MessageOrigin } from '../types/message.js'
import type { PermissionMode } from '../types/permissions.js'
import { isSessionBypassClass } from './permissions/planBypass.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import { logForDebugging } from './debug.js'
import { errorMessage } from './errors.js'
import { getBootstrapSession, RootSessionSlot } from './sessionHost.js'
import {
  type CrossSessionInbound,
  type CrossSessionInboundDecidedBy,
  resolveCrossSessionInbound,
  resolveCrossSessionInboundDecision,
} from './settings/settings.js'

export type PermissionModeClass = 'bypass' | 'prompting'

export type PeerInboundHoldCause =
  | 'explicit-setting'
  | 'bypass-default'
  | 'mode-mismatch'
  | 'mode-unknown'
  | 'no-mode-asserted'
  | 'invalid-setting'

export type PeerInboundPolicyDecision = {
  policy: CrossSessionInbound
  holdCause: PeerInboundHoldCause
}

export type PeerInboundGateResult = 'accept' | 'held' | 'refused'

export type PeerInboundReleaseReason =
  | 'mode-changed'
  | 'policy-accepts'
  | 'approved'
  | 'always-deliver'

export type AlwaysDeliverScope = 'mine' | 'anyone'

export type AlwaysDeliverState = {
  scope: AlwaysDeliverScope
  madeIn: PermissionModeClass
}

export type PeerModeSnapshot = {
  mode: PermissionMode
  /** densable: plan + isBypassPermissionsModeAvailable counts as bypass. */
  isBypassPermissionsModeAvailable?: boolean
  /** Plan inherited from bypass — densable plan+bypass, not merely listable. */
  prePlanMode?: PermissionMode
}

export type PeerOriginMeta = {
  fromMode?: PermissionModeClass
  selfSent?: boolean
}

/** densable cya — is this session's permission mode class "bypass"? */
export function isBypassPermissionModeClass(
  snap: PeerModeSnapshot | null | undefined,
): boolean {
  if (!snap) return false
  return isSessionBypassClass(snap)
}

/** densable uya — map session mode → class. */
export function permissionModeClassOf(
  snap: PeerModeSnapshot,
): PermissionModeClass {
  return isBypassPermissionModeClass(snap) ? 'bypass' : 'prompting'
}

const KNOWN_MODES = new Set<PermissionMode>([
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'default',
  'dontAsk',
  'plan',
  'bubble',
])

/**
 * densable Wei / tengu_harbor_kite_mode_emit — honor origin.fromMode when true.
 * Default false (fail closed on mode parity until the emit gate is on).
 */
export function shouldHonorPeerFromMode(): boolean {
  return getFeatureValue_CACHED_MAY_BE_STALE(
    'tengu_harbor_kite_mode_emit',
    false as boolean,
  )
}

/**
 * densable Bqp(e) — decide accept/hold/refuse for one peer-origin message.
 *
 *   explicit crossSessionInbound → that policy
 *   selfSent → accept
 *   local mode unknown → hold (fail-closed)
 *   if sender asserted fromMode (feature-gated emit): class match → accept else hold
 *   else if local is bypass → hold (no-mode-asserted)
 *   else → accept
 */
export function decidePeerInboundPolicy(opts: {
  explicit?: CrossSessionInbound
  /** densable 2.1.248 #37 w().decidedBy — O() maps invalidSetting → invalid-setting. */
  decidedBy?: CrossSessionInboundDecidedBy
  selfMode: PeerModeSnapshot | null
  origin?: PeerOriginMeta | null
  /** densable Wei / tengu_harbor_kite_mode_emit — honor origin.fromMode when true. */
  honorFromMode?: boolean
}): PeerInboundPolicyDecision {
  const explicit = opts.explicit
  if (explicit !== undefined) {
    return {
      policy: explicit,
      holdCause:
        explicit === 'hold' && opts.decidedBy === 'invalidSetting'
          ? 'invalid-setting'
          : 'explicit-setting',
    }
  }
  if (opts.origin?.selfSent) {
    return { policy: 'accept', holdCause: 'bypass-default' }
  }
  const self = opts.selfMode
  if (self === null || !KNOWN_MODES.has(self.mode)) {
    if (self !== null && self.mode !== undefined) {
      logForDebugging(
        `[cross-session-inbound] unrecognized permission mode '${String(self.mode)}' (fail-closed → hold)`,
      )
    }
    return { policy: 'hold', holdCause: 'mode-unknown' }
  }
  const selfClass = permissionModeClassOf(self)
  const honorFromMode = opts.honorFromMode === true
  const fromMode = honorFromMode ? opts.origin?.fromMode : undefined
  if (fromMode !== undefined) {
    if (fromMode === selfClass) {
      return { policy: 'accept', holdCause: 'bypass-default' }
    }
    return { policy: 'hold', holdCause: 'mode-mismatch' }
  }
  if (selfClass === 'bypass') {
    return { policy: 'hold', holdCause: 'no-mode-asserted' }
  }
  return { policy: 'accept', holdCause: 'bypass-default' }
}

/**
 * densable lya() — session-level default policy when no per-message origin
 * is available (used for buffer release / UI).
 */
export function decideSessionInboundPolicy(opts: {
  explicit?: CrossSessionInbound
  decidedBy?: CrossSessionInboundDecidedBy
  selfMode: PeerModeSnapshot | null
}): PeerInboundPolicyDecision {
  const explicit = opts.explicit
  if (explicit !== undefined) {
    return {
      policy: explicit,
      holdCause:
        explicit === 'hold' && opts.decidedBy === 'invalidSetting'
          ? 'invalid-setting'
          : 'explicit-setting',
    }
  }
  const self = opts.selfMode
  if (self === null || !KNOWN_MODES.has(self.mode)) {
    if (self !== null && self.mode !== undefined) {
      logForDebugging(
        `[cross-session-inbound] unrecognized permission mode '${String(self.mode)}' (fail-closed → hold)`,
      )
    }
    return { policy: 'hold', holdCause: 'mode-unknown' }
  }
  return {
    policy: isBypassPermissionModeClass(self) ? 'hold' : 'accept',
    holdCause: 'bypass-default',
  }
}

// ---------------------------------------------------------------------------
// Mode getter (densable oya / xRn / dya)
// ---------------------------------------------------------------------------

type PeerModeGetter = () => PeerModeSnapshot | null

type CrossSessionInboundSessionState = {
  modeGetter: PeerModeGetter | null
  holdBuffer: HeldPeerInboundMessage[]
  holdListeners: HoldListeners<unknown>
  alwaysDeliver: AlwaysDeliverState | undefined
  sessionSendLimiter: CrossSessionSendLimiter
  sessionRelayCounters: CrossSessionRelayCounters
}

const crossSessionInboundSessionSlot =
  new RootSessionSlot<CrossSessionInboundSessionState>(() => ({
    modeGetter: null,
    holdBuffer: [],
    holdListeners: {},
    alwaysDeliver: undefined,
    sessionSendLimiter: new CrossSessionSendLimiter(),
    sessionRelayCounters: {
      forwardsSincePrompt: 0,
      localSends: 0,
      bridgeSends: 0,
    },
  }))

function getCrossSessionInboundState(): CrossSessionInboundSessionState {
  return crossSessionInboundSessionSlot.of(getBootstrapSession())
}

/**
 * densable xRn — register session permission-mode getter.
 * When non-null, immediately attempts release of held messages (mode-changed).
 */
export function setPeerInboundModeGetter(getter: PeerModeGetter | null): void {
  getCrossSessionInboundState().modeGetter = getter
  if (getter !== null) {
    releaseHeldPeerInboundMessages('mode-changed')
  }
}

/** densable dya — read current self mode via getter (fail-closed → null). */
export function getPeerInboundSelfMode(): PeerModeSnapshot | null {
  const { modeGetter } = getCrossSessionInboundState()
  if (modeGetter === null) {
    logForDebugging(
      '[cross-session-inbound] permission-mode getter not wired (fail-closed → hold)',
    )
    return null
  }
  try {
    return modeGetter()
  } catch (e) {
    logForDebugging(
      `[cross-session-inbound] mode getter threw (${errorMessage(e)}; fail-closed → hold)`,
    )
    return null
  }
}

/**
 * densable Uqp — extract PeerOriginMeta from a queued command / message origin.
 */
export function peerOriginMetaFromMessage(
  message: unknown,
): PeerOriginMeta | null {
  if (!message || typeof message !== 'object') return null
  const origin = (message as { origin?: MessageOrigin | null }).origin
  if (!origin || origin.kind !== 'peer') return null
  const raw = origin.fromMode
  const fromMode: PermissionModeClass | undefined =
    raw === 'bypass' || raw === 'prompting' ? raw : undefined
  return {
    ...(fromMode !== undefined ? { fromMode } : {}),
    ...(origin.selfSent === true ? { selfSent: true } : {}),
  }
}

// ---------------------------------------------------------------------------
// Hold buffer (densable q0e / hqb=100)
// ---------------------------------------------------------------------------

export const PEER_INBOUND_HOLD_BUFFER_MAX = 100

export type HeldPeerInboundMessage<T = unknown> = {
  message: T
  heldAt: number
  holdCause: PeerInboundHoldCause
}

type HoldListeners<T> = {
  onHeld?: (
    entry: HeldPeerInboundMessage<T>,
    size: number,
    cause: PeerInboundHoldCause,
  ) => void
  onState?: (
    entry: HeldPeerInboundMessage<T>,
    state: 'held' | 'delivered' | 'denied' | 'expired',
  ) => void
  onReleased?: (entries: HeldPeerInboundMessage<T>[], reason: string) => void
}

export function setPeerInboundHoldListeners<T = unknown>(
  listeners: HoldListeners<T>,
): void {
  getCrossSessionInboundState().holdListeners =
    listeners as HoldListeners<unknown>
}

/**
 * Official 2.1.332 #3 (`rqt` / `Pyn` / `Cje` / `jCr`): session-scoped "Always deliver" state.
 * If enabled while prompting and the session later enters bypass mode, returns `'paused'`
 * so bypass mode is not silently opened by a prompting-mode grant.
 */
export function getPeerInboundCurrentModeClass(): PermissionModeClass {
  const self = getPeerInboundSelfMode()
  return self === null ? 'bypass' : permissionModeClassOf(self)
}

export function getPeerInboundAlwaysDeliverState():
  | AlwaysDeliverState
  | undefined {
  return getCrossSessionInboundState().alwaysDeliver
}

export function getPeerInboundAlwaysDeliverScope():
  | AlwaysDeliverScope
  | 'paused'
  | undefined {
  const entry = getCrossSessionInboundState().alwaysDeliver
  if (!entry) return undefined
  if (
    entry.madeIn === 'prompting' &&
    getPeerInboundCurrentModeClass() === 'bypass'
  ) {
    return 'paused'
  }
  return entry.scope
}

export function setPeerInboundAlwaysDeliver(
  next: AlwaysDeliverState | undefined,
): void {
  getCrossSessionInboundState().alwaysDeliver = next
  if (next !== undefined) {
    releaseHeldPeerInboundMessages('always-deliver')
  }
}

export function clearPeerInboundAlwaysDeliver(): void {
  getCrossSessionInboundState().alwaysDeliver = undefined
}

/**
 * Official 2.1.332 #3 (`jCr`): determine whether a held peer message qualifies
 * for `'mine'` (verified local process running as this user) or `'anyone'`.
 */
export function getPeerInboundAlwaysDeliverScopeForMessage(
  message: unknown,
): AlwaysDeliverScope {
  if (message && typeof message === 'object') {
    const origin = (
      message as {
        origin?: { kind?: string; verifiedPeerPid?: number; sender?: string }
      }
    ).origin
    if (origin?.kind === 'peer') {
      if (origin.sender === 'mine') return 'mine'
      if (
        typeof origin.verifiedPeerPid === 'number' &&
        Number.isInteger(origin.verifiedPeerPid) &&
        origin.verifiedPeerPid > 0
      ) {
        return 'mine'
      }
    }
  }
  return 'anyone'
}

/**
 * Official 2.1.332 #3 (`YTl`): return held messages that would be delivered
 * immediately if the user chooses the given always-deliver scope (`'mine'`,
 * `'anyone'`, or `'accept'` for computer-wide).
 */
export function getHeldPeerMessagesForAlwaysDeliverScope(
  scope: AlwaysDeliverScope | 'accept',
): HeldPeerInboundMessage[] {
  const { holdBuffer } = getCrossSessionInboundState()
  return holdBuffer.filter(entry => {
    if (scope === 'accept') return true
    if (
      entry.holdCause === 'explicit-setting' ||
      entry.holdCause === 'invalid-setting'
    ) {
      return false
    }
    if (scope === 'mine') {
      return (
        getPeerInboundAlwaysDeliverScopeForMessage(entry.message) === 'mine'
      )
    }
    return true
  })
}

export function clearPeerInboundHoldBuffer(): void {
  const state = getCrossSessionInboundState()
  state.holdBuffer.length = 0
  state.alwaysDeliver = undefined
}

/** Test / teardown helper — drop mode getter without release. */
export function clearPeerInboundModeGetter(): void {
  getCrossSessionInboundState().modeGetter = null
}

export function getHeldPeerInboundMessages<
  T = unknown,
>(): HeldPeerInboundMessage<T>[] {
  return [
    ...getCrossSessionInboundState().holdBuffer,
  ] as HeldPeerInboundMessage<T>[]
}

/** densable sendPeerReceipt — lazy to keep this module free of UDS/pacer imports. */
function firePeerReceipt(
  message: unknown,
  status: 'held' | 'denied' | 'expired' | 'delivered' | 'refused',
): void {
  try {
    const { sendPeerReceipt } =
      require('./peerReceipts.js') as typeof import('./peerReceipts.js')
    sendPeerReceipt(message as never, status)
  } catch {
    // optional — UDS inbox may not be bound
  }
}

function summarizeHeld(entry: HeldPeerInboundMessage): string {
  const m = entry.message as
    | {
        from?: string
        value?: string
        origin?: { from?: string }
      }
    | undefined
  const from =
    m && typeof m === 'object'
      ? typeof m.origin?.from === 'string'
        ? m.origin.from
        : typeof m.from === 'string'
          ? m.from
          : 'unknown'
      : 'unknown'
  const value =
    m && typeof m === 'object' && typeof m.value === 'string'
      ? m.value.slice(0, 60)
      : '[blocks]'
  return `from=${from} "${value}"`
}

/**
 * densable jqp — apply policy: accept | refuse | hold (buffer, cap 100).
 * accept also flushes held messages that now pass (zqp "policy-accepts").
 */
export function applyPeerInboundPolicy<T>(
  message: T,
  decision: PeerInboundPolicyDecision,
): PeerInboundGateResult {
  switch (decision.policy) {
    case 'accept':
      // densable jqp accept → zqp("policy-accepts") then accept the new message
      releaseHeldPeerInboundMessages('policy-accepts')
      return 'accept'
    case 'refuse':
      logForDebugging(
        `[cross-session-inbound] refused inbound peer message (crossSessionInbound=refuse: ${summarizeHeld({ message, heldAt: Date.now(), holdCause: decision.holdCause })})`,
      )
      firePeerReceipt(message, 'refused')
      return 'refused'
    case 'hold': {
      const { holdBuffer, holdListeners } = getCrossSessionInboundState()
      if (holdBuffer.length >= PEER_INBOUND_HOLD_BUFFER_MAX) {
        const evicted = holdBuffer.shift()
        if (evicted) {
          logForDebugging(
            `[cross-session-inbound] hold buffer full — evicted oldest as expired: ${summarizeHeld(evicted)}`,
          )
          holdListeners.onState?.(evicted, 'expired')
          firePeerReceipt(evicted.message, 'expired')
        }
      }
      const entry: HeldPeerInboundMessage<T> = {
        message,
        heldAt: Date.now(),
        holdCause: decision.holdCause,
      }
      holdBuffer.push(entry as HeldPeerInboundMessage)
      logForDebugging(
        `[cross-session-inbound] held inbound peer message (${holdBuffer.length} held, cause=${decision.holdCause}): ${summarizeHeld(entry as HeldPeerInboundMessage)}`,
      )
      holdListeners.onHeld?.(
        entry as HeldPeerInboundMessage,
        holdBuffer.length,
        decision.holdCause,
      )
      holdListeners.onState?.(entry as HeldPeerInboundMessage, 'held')
      firePeerReceipt(message, 'held')
      return 'held'
    }
  }
}

/**
 * densable PRn / decide+apply with current settings + self mode.
 * selfMode defaults to mode getter (dya); origin defaults to Uqp(message).
 */
export function gatePeerInboundMessage<T>(
  message: T,
  opts: {
    selfMode?: PeerModeSnapshot | null
    origin?: PeerOriginMeta | null
    honorFromMode?: boolean
    /**
     * When the key is present (including `undefined`), use it as TPr result.
     * When omitted, call resolveCrossSessionInbound(). Tests pass
     * `explicit: undefined` to force the densable "unset" path.
     */
    explicit?: CrossSessionInbound
  } = {},
): PeerInboundGateResult {
  let explicit: CrossSessionInbound | undefined
  let decidedBy: CrossSessionInboundDecidedBy | undefined
  if (Object.hasOwn(opts, 'explicit')) {
    explicit = opts.explicit
  } else {
    const resolved = resolveCrossSessionInboundDecision()
    explicit = resolved.value
    decidedBy = resolved.decidedBy
  }
  const selfMode =
    opts.selfMode !== undefined ? opts.selfMode : getPeerInboundSelfMode()
  const origin =
    opts.origin !== undefined ? opts.origin : peerOriginMetaFromMessage(message)
  const honorFromMode =
    opts.honorFromMode !== undefined
      ? opts.honorFromMode
      : shouldHonorPeerFromMode()
  const decision = decidePeerInboundPolicy({
    explicit,
    decidedBy,
    selfMode,
    origin,
    honorFromMode,
  })
  if (
    decision.policy === 'hold' &&
    decision.holdCause !== 'explicit-setting' &&
    decision.holdCause !== 'invalid-setting' &&
    decision.holdCause !== 'mode-unknown'
  ) {
    const alwaysScope = getPeerInboundAlwaysDeliverScope()
    const msgScope = getPeerInboundAlwaysDeliverScopeForMessage(message)
    if (
      alwaysScope === 'anyone' ||
      (alwaysScope === 'mine' && msgScope === 'mine')
    ) {
      return applyPeerInboundPolicy(message, {
        policy: 'accept',
        holdCause: decision.holdCause,
      })
    }
  }
  return applyPeerInboundPolicy(message, decision)
}

/**
 * densable PRn convenience for queued commands with origin.kind === 'peer'.
 */
export function gatePeerInboundQueuedCommand<
  T extends { origin?: MessageOrigin | null },
>(
  command: T,
  opts: {
    selfMode?: PeerModeSnapshot | null
    honorFromMode?: boolean
    explicit?: CrossSessionInbound
  } = {},
): PeerInboundGateResult {
  return gatePeerInboundMessage(command, {
    ...opts,
    origin: peerOriginMetaFromMessage(command),
  })
}

/**
 * densable vPr / zqp — re-evaluate held buffer; deliver accept, drop refuse, keep hold.
 * Returns count of messages released for delivery (via onReleased).
 *
 * opts.explicit / opts.selfMode / opts.honorFromMode: when the key is present,
 * use that value instead of live TPr/dya/Wei (tests + deterministic re-eval).
 */
export function releaseHeldPeerInboundMessages(
  reason: PeerInboundReleaseReason,
  opts: {
    explicit?: CrossSessionInbound
    selfMode?: PeerModeSnapshot | null
    honorFromMode?: boolean
  } = {},
): number {
  const { holdBuffer, holdListeners } = getCrossSessionInboundState()
  if (holdBuffer.length === 0) return 0

  let explicit: CrossSessionInbound | undefined
  let decidedBy: CrossSessionInboundDecidedBy | undefined
  if (Object.hasOwn(opts, 'explicit')) {
    explicit = opts.explicit
  } else {
    const resolved = resolveCrossSessionInboundDecision()
    explicit = resolved.value
    decidedBy = resolved.decidedBy
  }
  const selfMode = Object.hasOwn(opts, 'selfMode')
    ? (opts.selfMode ?? null)
    : getPeerInboundSelfMode()
  const honorFromMode = Object.hasOwn(opts, 'honorFromMode')
    ? opts.honorFromMode === true
    : shouldHonorPeerFromMode()
  // densable gqb() === "refuse" → drop all held
  const sessionPolicy = decideSessionInboundPolicy({
    explicit,
    decidedBy,
    selfMode,
  })
  const dropAll = sessionPolicy.policy === 'refuse'

  const kept: HeldPeerInboundMessage[] = []
  const released: HeldPeerInboundMessage[] = []
  let dropped = 0

  for (const entry of holdBuffer) {
    if (dropAll) {
      dropped += 1
      holdListeners.onState?.(entry, 'denied')
      firePeerReceipt(entry.message, 'denied')
      continue
    }
    const decision = decidePeerInboundPolicy({
      explicit,
      decidedBy,
      selfMode,
      origin: peerOriginMetaFromMessage(entry.message),
      honorFromMode,
    })
    let effectivePolicy = decision.policy
    if (
      effectivePolicy === 'hold' &&
      decision.holdCause !== 'explicit-setting' &&
      decision.holdCause !== 'invalid-setting' &&
      decision.holdCause !== 'mode-unknown'
    ) {
      const alwaysScope = getPeerInboundAlwaysDeliverScope()
      const msgScope = getPeerInboundAlwaysDeliverScopeForMessage(entry.message)
      if (
        alwaysScope === 'anyone' ||
        (alwaysScope === 'mine' && msgScope === 'mine')
      ) {
        effectivePolicy = 'accept'
      }
    }
    if (effectivePolicy === 'accept') {
      released.push(entry)
    } else if (effectivePolicy === 'refuse') {
      dropped += 1
      holdListeners.onState?.(entry, 'denied')
      firePeerReceipt(entry.message, 'denied')
    } else {
      kept.push(entry)
    }
  }

  holdBuffer.length = 0
  holdBuffer.push(...kept)

  if (dropped > 0) {
    logForDebugging(
      `[cross-session-inbound] dropped ${dropped} held peer message(s) — policy is now refuse`,
    )
  }
  if (released.length === 0) return 0

  // densable: qqp each, then aya(n, reason), then rwt delivered
  holdListeners.onReleased?.(released, reason)
  for (const entry of released) {
    holdListeners.onState?.(entry, 'delivered')
    firePeerReceipt(entry.message, 'delivered')
  }
  logForDebugging(
    `[cross-session-inbound] released ${released.length} held peer message(s) (${reason}); ${holdBuffer.length} still held`,
  )
  return released.length
}

/**
 * densable Kei — user approves/denies one held message.
 */
export function resolveHeldPeerInboundMessage(
  entry: HeldPeerInboundMessage,
  action: 'approve' | 'deny' | 'expire',
): 'delivered' | 'dropped' | 'gone' {
  const { holdBuffer, holdListeners } = getCrossSessionInboundState()
  const idx = holdBuffer.indexOf(entry)
  if (idx === -1) return 'gone'
  const [removed] = holdBuffer.splice(idx, 1)
  if (!removed) return 'gone'
  if (action === 'approve') {
    holdListeners.onReleased?.([removed], 'approved')
    holdListeners.onState?.(removed, 'delivered')
    firePeerReceipt(removed.message, 'delivered')
    logForDebugging(
      '[cross-session-inbound] held peer message APPROVED — released to queue',
    )
    return 'delivered'
  }
  logForDebugging(
    `[cross-session-inbound] held peer message ${action === 'deny' ? 'DENIED' : 'EXPIRED/CANCELLED'} — dropped with denial receipt`,
  )
  const terminal = action === 'deny' ? 'denied' : 'expired'
  holdListeners.onState?.(removed, terminal)
  firePeerReceipt(removed.message, terminal)
  return 'dropped'
}

// ---------------------------------------------------------------------------
// densable hold-cause / release-reason copy (cxv / lxv) — for UI / warnings
// ---------------------------------------------------------------------------

/** densable cxv — short hold-cause explanation. */
export function peerInboundHoldCauseMessage(
  cause: PeerInboundHoldCause,
): string {
  switch (cause) {
    case 'bypass-default':
      return 'It is being reviewed before delivery.'
    case 'explicit-setting':
      return 'Your "crossSessionInbound" setting is "hold"; set it to "accept" to deliver held messages.'
    case 'invalid-setting':
      return (
        'A settings file has an unrecognized "crossSessionInbound" value ' +
        '(the settings warning names the file); messages are held while it ' +
        'is present — set it to "accept", "hold", or "refuse".'
      )
    case 'mode-unknown':
      return 'It will be delivered once the session finishes starting up.'
    case 'mode-mismatch':
      return `The sending session's permission mode class doesn't match this session's. Review it below, or set "crossSessionInbound" to "accept".`
    case 'no-mode-asserted':
      return 'The sender did not attest its permission mode and this session bypasses prompts. Review it below, or set "crossSessionInbound" to "accept".'
  }
}

/** densable lxv — reason string when held messages auto-release. */
export function peerInboundReleaseReasonMessage(
  reason: PeerInboundReleaseReason | string,
): string {
  switch (reason) {
    case 'mode-changed':
      return 'permissions are prompting again'
    case 'policy-accepts':
      return 'crossSessionInbound now accepts'
    case 'approved':
      return 'you approved it'
    case 'always-deliver':
      return 'always deliver is on for this session'
    default:
      return String(reason)
  }
}

/**
 * densable pya — true when unset policy + local bypass class (UI may warn).
 */
export function isPeerInboundBypassDefaultHold(): boolean {
  if (resolveCrossSessionInbound() !== undefined) return false
  const self = getPeerInboundSelfMode()
  if (self === null || !KNOWN_MODES.has(self.mode)) return false
  return isBypassPermissionModeClass(self)
}

// ---------------------------------------------------------------------------
// #1882 — Cross-session outbound loop / send counter reset on personWrote()
// Official `vt` + `S` (forwardsSincePrompt) + `m` (localSends / bridgeSends)
// ---------------------------------------------------------------------------

/**
 * Official `vt` (2.1.321 #1882) — tracks outbound cross-session sends since the
 * last time a human wrote a message (even if typed while Claude was still working).
 */
export class CrossSessionSendLimiter {
  #limit: number | undefined
  #taken = 0
  #seeded = 0
  #toldOfFinishedTask = false
  #tookAny = false
  #exhaustedFired = false
  #onExhausted: () => void = () => {}

  set(limit: number, onExhausted: () => void, seeded = 0): void {
    this.#limit = limit
    this.#taken = 0
    this.#seeded = Math.min(seeded, limit)
    this.#toldOfFinishedTask = false
    this.#tookAny = false
    this.#exhaustedFired = false
    this.#onExhausted = onExhausted
  }

  sinceAPersonWrote(): number {
    return Math.min(
      this.#taken +
        (this.#toldOfFinishedTask || !this.#tookAny ? this.#seeded : 0),
      this.#limit ?? 0,
    )
  }

  personWrote(): void {
    this.#taken = 0
    this.#seeded = 0
    this.#exhaustedFired = false
  }

  toldOfAFinishedTask(): void {
    this.#toldOfFinishedTask = true
  }

  take(): number | undefined {
    if (this.#limit === undefined) return undefined
    this.#tookAny = true
    if (this.usedUpAt() === undefined) {
      this.#taken++
      return undefined
    }
    this.#fireExhausted()
    return this.#limit
  }

  mayOffer(): boolean {
    if (this.usedUpAt() === undefined) return true
    this.#fireExhausted()
    return false
  }

  usedUpAt(): number | undefined {
    return this.#limit !== undefined &&
      this.#taken + (this.#toldOfFinishedTask ? this.#seeded : 0) >= this.#limit
      ? this.#limit
      : undefined
  }

  #fireExhausted(): void {
    if (!this.#exhaustedFired) {
      this.#exhaustedFired = true
      this.#onExhausted()
    }
  }
}

export type CrossSessionRelayCounters = {
  forwardsSincePrompt: number
  localSends: number
  bridgeSends: number
}

export function getCrossSessionSendLimiter(): CrossSessionSendLimiter {
  return getCrossSessionInboundState().sessionSendLimiter
}

export function getCrossSessionRelayCounters(): CrossSessionRelayCounters {
  return getCrossSessionInboundState().sessionRelayCounters
}

/**
 * #1882: Called whenever a human user submits or queues input — including while
 * Claude is still working — to reset cross-session rate-limit / loop-pause
 * counters so outbound cross-session sends do not remain paused.
 */
export function personWrote(): void {
  const { sessionSendLimiter, sessionRelayCounters } =
    getCrossSessionInboundState()
  sessionSendLimiter.personWrote()
  sessionRelayCounters.forwardsSincePrompt = 0
  sessionRelayCounters.localSends = 0
  sessionRelayCounters.bridgeSends = 0
}

/** Reset cross-session send limiter and relay counters (for tests). */
export function resetCrossSessionRateLimitStateForTests(): void {
  const { sessionSendLimiter, sessionRelayCounters } =
    getCrossSessionInboundState()
  sessionSendLimiter.personWrote()
  sessionRelayCounters.forwardsSincePrompt = 0
  sessionRelayCounters.localSends = 0
  sessionRelayCounters.bridgeSends = 0
}

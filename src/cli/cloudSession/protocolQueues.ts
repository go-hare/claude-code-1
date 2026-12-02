import { isDeepStrictEqual } from 'util'
import { logForDebugging } from 'src/utils/debug.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
} from 'src/services/analytics/index.js'
import { headlessCloudWatchdogMs } from '../cloudWatchdog.js'
import {
  PEER_HELD_FOR_INIT_CAP,
  notePeerFrameBeforeInit,
} from '../headlessFramesDrop.js'
import { createServedAskLimiter } from '../servedAskLimiter.js'
import {
  stripEdeDiagnosticErrors,
  stripCloudSessionKey,
} from './consentAndDialogs.js'
import { describeCloudHostedControlRoute } from './controlRouting.js'

export const MAX_AGENT_REQUEST_TRACKED_IDS = 4096
export const WORKER_HELD_FOR_INIT_CAP = 512

function boundedSetAdd(set: Set<string>, value: string, cap: number): void {
  if (set.has(value)) return
  while (set.size >= cap) {
    const oldest = set.values().next().value
    if (oldest === undefined) break
    set.delete(oldest)
  }
  set.add(value)
}

/**
 * densable `class Ke` @202327093 — agent→host permission/dialog queue.
 */
export class HeadlessCloudAgentRequests {
  inFlight = new Map<string, AbortController>()
  askedOfHost = new Set<string>()
  derivedIds = new Set<string>()
  retiredIds = new Set<string>()
  settledTotal = 0
  tearingDown = false
  askLimiter = createServedAskLimiter()
  get pendingCount(): number {
    return this.inFlight.size
  }
  get settledCount(): number {
    return this.settledTotal
  }
  markAskedOfHost(id: string): void {
    boundedSetAdd(this.askedOfHost, id, MAX_AGENT_REQUEST_TRACKED_IDS)
  }
  markDerivedId(id: string): void {
    boundedSetAdd(this.derivedIds, id, MAX_AGENT_REQUEST_TRACKED_IDS)
  }
  cancel(id: string): void {
    boundedSetAdd(this.retiredIds, id, MAX_AGENT_REQUEST_TRACKED_IDS)
    this.inFlight.get(id)?.abort()
  }
  cancelAll(): void {
    this.tearingDown = true
    for (const c of this.inFlight.values()) c.abort()
    this.inFlight.clear()
  }
}

/**
 * densable `class at` @202352750 — host control_request router (Feo/D).
 */
export class HeadlessCloudHostRequests {
  pendingInterrupt: string | null = null
  announcedCancelled = new Set<string>()
  markAnnouncedCancelled(id: string): void {
    boundedSetAdd(this.announcedCancelled, id, MAX_AGENT_REQUEST_TRACKED_IDS)
  }
  handleControlRequest(
    request: { subtype?: string; mode?: string; settings?: unknown },
    { strict }: { strict: boolean },
  ): 'dropped' | 'rejected' | 'forwarded' | 'local' {
    const { route, telemetrySubtype } = describeCloudHostedControlRoute(
      request,
      { strict },
    )
    void telemetrySubtype
    if (route.kind === 'reject') return 'rejected'
    if (route.kind === 'forward') return 'forwarded'
    return 'local'
  }
}

/** densable `Qt` @202374243 */
export const HEADLESS_CLOUD_QUEUE_CAP = 100

export type HeadlessCloudOutboundItem = {
  kind: 'message' | 'control'
  uuid?: string
  content?: unknown
  request?: { subtype?: string }
  holdsLaterSends?: boolean
}

type HeadlessCloudOwedEcho = { uuid: string; content: unknown }

type HeadlessCloudLedgerPhase =
  | 'queued'
  | 'posting'
  | 'delivered'
  | 'seeded'
  | 'withdrawn'
  | 'given_up'
  | 'failed'

type HeadlessCloudLedgerEntry = {
  kind: string
  phase: HeadlessCloudLedgerPhase
  content?: unknown
  stored?: unknown
  owed: number
  pendingEchoes: number
  delivered: boolean
  echoMayBeLost: boolean
  hadBefore: boolean
}

/**
 * densable `class dt` @202358643 — outbound uuid ledger.
 * Gold ct: `this.ledger=new dt(n*4+8, e.replayUserMessages)`.
 */
export class HeadlessCloudSendLedger {
  cap: number
  replay: boolean
  entries = new Map<string, HeadlessCloudLedgerEntry>()
  constructor(cap: number, replay: boolean) {
    this.cap = cap
    this.replay = replay
  }
  get size(): number {
    return this.entries.size
  }
  phaseOf(uuid: string): HeadlessCloudLedgerPhase | undefined {
    return this.entries.get(uuid)?.phase
  }
  wasTaken(uuid: string): boolean {
    const n = this.phaseOf(uuid)
    return (
      n === 'queued' || n === 'posting' || n === 'delivered' || n === 'seeded'
    )
  }
  accept(
    uuid: string,
    kind: string,
    content?: unknown,
  ): HeadlessCloudOwedEcho[] {
    const r = this.entries.get(uuid)
    const h = this.replay && kind === 'message' ? 1 : 0
    this.entries.delete(uuid)
    return this.set(uuid, {
      kind,
      phase: 'queued',
      content,
      stored: undefined,
      owed: (r?.owed ?? 0) + h,
      pendingEchoes: r?.pendingEchoes ?? 0,
      delivered: false,
      echoMayBeLost: r?.echoMayBeLost ?? false,
      hadBefore: false,
    })
  }
  seed(
    uuid: string,
    content?: unknown,
    stored?: unknown,
  ): HeadlessCloudOwedEcho[] {
    const r = this.entries.get(uuid)
    const h: HeadlessCloudOwedEcho[] =
      r !== undefined && r.owed > 0 && r.content !== undefined
        ? [{ uuid, content: r.content }]
        : []
    const g = stored !== undefined && content !== undefined
    return [
      ...this.set(uuid, {
        kind: 'message',
        phase: 'seeded',
        content: content ?? r?.content,
        stored: g ? content : undefined,
        owed: this.replay && !g ? 1 : 0,
        pendingEchoes: g ? 0 : 1,
        delivered: true,
        echoMayBeLost: false,
        hadBefore: false,
      }),
      ...h,
      ...(g && this.replay ? [{ uuid, content }] : []),
    ]
  }
  postStart(uuid: string): void {
    const n = this.entries.get(uuid)
    if (n === undefined) return
    n.phase = 'posting'
    if (n.kind === 'message') n.pendingEchoes += 1
  }
  hadBefore(uuid: string): boolean {
    return this.entries.get(uuid)?.hadBefore ?? false
  }
  postOk(
    uuid: string,
    kind: 'duplicate' | 'never' | 'streams' | 'ok' = 'ok',
  ): { echo: boolean } {
    const s = this.entries.get(uuid)
    if (s === undefined) return { echo: false }
    s.phase = 'delivered'
    s.delivered = true
    if (kind === 'duplicate') s.hadBefore = true
    if (kind === 'never') s.pendingEchoes = 0
    if (kind !== 'streams') s.stored ??= s.content
    return kind !== 'streams' || s.echoMayBeLost
      ? { echo: this.takeOwed(s) }
      : { echo: false }
  }
  postFail(uuid: string, posted?: boolean): { echo: boolean; error: boolean } {
    const s = this.entries.get(uuid)
    if (s === undefined) return { echo: false, error: true }
    if (s.delivered) return { echo: false, error: false }
    s.phase = 'failed'
    if (!posted) s.pendingEchoes = Math.max(0, s.pendingEchoes - 1)
    return { echo: this.takeOwed(s), error: true }
  }
  giveUp(uuid: string): { echo: boolean } {
    const n = this.entries.get(uuid)
    if (n === undefined) return { echo: false }
    n.phase = 'given_up'
    return { echo: this.takeOwed(n) }
  }
  streamEcho(
    uuid: string,
    content: unknown,
  ): {
    verdict: 'not_own' | 'claim' | 'consume' | 'peer'
    dequeue: boolean
    sent?: unknown
  } {
    const s = this.entries.get(uuid)
    if (s === undefined || s.kind !== 'message') {
      return { verdict: 'not_own', dequeue: false }
    }
    if (s.pendingEchoes > 0) {
      s.pendingEchoes = 0
      s.echoMayBeLost = false
      s.stored = content
      const h = s.phase === 'queued'
      s.delivered = true
      if (s.phase !== 'posting' && s.phase !== 'seeded') s.phase = 'delivered'
      if (s.owed > 0) {
        s.owed -= 1
        return { verdict: 'claim', sent: s.content, dequeue: h }
      }
      return { verdict: 'consume', dequeue: h }
    }
    return {
      verdict:
        s.delivered &&
        s.owed === 0 &&
        s.stored !== undefined &&
        isDeepStrictEqual(content, s.stored)
          ? 'consume'
          : 'peer',
      dequeue: false,
    }
  }
  settleOwed(): HeadlessCloudOwedEcho[] {
    return [...this.entries].flatMap(([e, n]) => {
      if (
        (n.phase !== 'delivered' && n.phase !== 'seeded') ||
        n.owed === 0 ||
        n.content === undefined
      ) {
        return []
      }
      n.owed -= 1
      return [{ uuid: e, content: n.content }]
    })
  }
  truncation(): HeadlessCloudOwedEcho[] {
    return [...this.entries].flatMap(([e, n]) => {
      if (n.pendingEchoes === 0) return []
      n.echoMayBeLost = true
      if (n.owed === 0 || n.content === undefined) return []
      n.owed -= 1
      return [{ uuid: e, content: n.content }]
    })
  }
  withdraw(uuid: string): boolean {
    const n = this.entries.get(uuid)
    if (n === undefined) return true
    if (n.phase === 'posting') {
      n.pendingEchoes = Math.max(0, n.pendingEchoes - 1)
      if (n.delivered) {
        n.phase = 'delivered'
        return false
      }
    }
    n.phase = 'withdrawn'
    n.owed = Math.max(0, n.owed - 1)
    return true
  }
  private takeOwed(e: HeadlessCloudLedgerEntry): boolean {
    if (e.owed === 0) return false
    e.owed -= 1
    return true
  }
  private set(
    uuid: string,
    n: HeadlessCloudLedgerEntry,
  ): HeadlessCloudOwedEcho[] {
    const s =
      !this.entries.has(uuid) && this.entries.size >= this.cap
        ? this.evictOne()
        : []
    this.entries.set(uuid, n)
    return s
  }
  private evictOne(): HeadlessCloudOwedEcho[] {
    const live = (w: HeadlessCloudLedgerEntry) =>
      w.phase === 'queued' || w.phase === 'posting'
    const h =
      this.oldestWhere(
        w => !live(w) && w.owed === 0 && w.pendingEchoes === 0,
      ) ??
      this.oldestWhere(w => !live(w) && w.owed === 0) ??
      this.oldestWhere(w => !live(w))
    if (h === null) return []
    const [g, v] = h
    this.entries.delete(g)
    return v.owed > 0 && v.content !== undefined
      ? [{ uuid: g, content: v.content }]
      : []
  }
  private oldestWhere(
    pred: (w: HeadlessCloudLedgerEntry) => boolean,
  ): [string, HeadlessCloudLedgerEntry] | null {
    return [...this.entries].find(([, n]) => pred(n)) ?? null
  }
}

/**
 * densable `class ct` @202362314 wrap on StructuredIO outbound.
 * Ledger is `dt`. postsInFlight / forwardsWaiting / abandonPostsInFlight
 * BODY; flush compositor stays off.
 */
export class HeadlessCloudOutbound {
  queueCap: number
  queue: HeadlessCloudOutboundItem[] = []
  flushing = false
  closedWhy: string | null = null
  closedCause: string | null = null
  ledger: HeadlessCloudSendLedger
  postsInFlight = new Set<HeadlessCloudOutboundItem>()
  forwardsInFlight = new Map<string, AbortController>()
  sendOutstanding = false
  outstandingSend: Promise<unknown> = Promise.resolve()
  forwardsWaiting = new Map<AbortController, HeadlessCloudOutboundItem>()
  renewalParked = new Set<HeadlessCloudOutboundItem>()
  sendCount = 0
  forwardCount = 0
  maxQueued = 0
  constructor(queueCap = HEADLESS_CLOUD_QUEUE_CAP, replay = false) {
    this.queueCap = queueCap
    this.ledger = new HeadlessCloudSendLedger(queueCap * 4 + 8, replay)
  }
  get queuedCount(): number {
    return this.queue.length + this.forwardsWaiting.size
  }
  get isFlushing(): boolean {
    return this.flushing
  }
  get stats(): { sends: number; forwards: number; maxQueued: number } {
    return {
      sends: this.sendCount,
      forwards: this.forwardCount,
      maxQueued: this.maxQueued,
    }
  }
  submit(item: HeadlessCloudOutboundItem): 'new' | 'refused' | 'redelivered' {
    if (
      item.kind !== 'control' &&
      item.uuid &&
      this.ledger.wasTaken(item.uuid)
    ) {
      return 'redelivered'
    }
    if (this.closedWhy !== null) return 'refused'
    if (this.queue.length >= this.queueCap) {
      this.failItem(
        item,
        'too many messages are waiting for the cloud session',
        {
          outcome: 'overflow',
        },
      )
      logEvent('tengu_remote_headless_client_queue_overflow', {
        kind: item.kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return 'refused'
    }
    if (item.kind !== 'control' && item.uuid) {
      this.ledger.accept(item.uuid, item.kind, item.content)
    }
    this.queue.push(item)
    this.maxQueued = Math.max(this.maxQueued, this.queue.length)
    return 'new'
  }
  shift(): HeadlessCloudOutboundItem | undefined {
    const item = this.queue.shift()
    if (item?.kind === 'control') this.forwardCount += 1
    else if (item) {
      this.sendCount += 1
      this.postsInFlight.add(item)
      if (item.uuid) this.ledger.postStart(item.uuid)
    }
    return item
  }
  confirmPosted(item: HeadlessCloudOutboundItem): boolean {
    if (!this.postsInFlight.delete(item)) {
      this.logSend(item.kind, 'abandoned')
      return false
    }
    if (item.uuid) this.ledger.postOk(item.uuid)
    return true
  }
  abandonPostsInFlight(why: string): number {
    const n = [...this.postsInFlight]
    this.postsInFlight.clear()
    this.renewalParked.clear()
    n.forEach(s => this.failItem(s, why, { posted: true, unconfirmed: true }))
    this.ledger.settleOwed()
    return n.length
  }
  failItem(
    item: HeadlessCloudOutboundItem,
    why: string,
    {
      posted = false,
      unconfirmed = false,
      outcome = 'closed',
    }: { posted?: boolean; unconfirmed?: boolean; outcome?: string } = {},
  ): void {
    if (item.kind === 'control') {
      logEvent('tengu_remote_headless_client_host_request', {
        subtype: (item.request?.subtype ??
          'control') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        outcome:
          outcome as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      return
    }
    if (item.uuid) {
      if (posted) {
        const { error } = this.ledger.postFail(item.uuid, unconfirmed)
        if (!error) {
          logForDebugging(
            `[headlessCloudClient] POST for ${item.uuid} failed after its echo; treating it as delivered`,
          )
          return
        }
      } else {
        this.ledger.giveUp(item.uuid)
      }
    }
    this.logSend(item.kind, outcome)
    void why
  }
  logSend(
    kind: string,
    outcome: string,
    extra: Record<string, unknown> = {},
  ): void {
    logEvent('tengu_remote_headless_client_send', {
      kind: kind as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      outcome:
        outcome as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      ...extra,
    })
  }
  close(why: string, cause?: string): number {
    if (this.closedWhy === null) {
      this.closedWhy = why
      this.closedCause = cause ?? null
    }
    this.abandonPostsInFlight(why)
    const n = this.queue.length + this.forwardsWaiting.size
    this.queue = []
    this.forwardsWaiting.clear()
    if (n > 0) {
      logEvent('tengu_remote_headless_client_queue_dropped', {
        count: n as never,
        cause: (cause ??
          why) as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }
    return n
  }
}

export type HeadlessCloudFeaturePack = {
  feature?: string
  homeSeed?: unknown
  status?: unknown
  sessionCallbacks?: Record<string, unknown>
  report?: () => unknown
  beforeSend?: () => unknown
  dispose?: () => unknown
  onSession?: (session: unknown) => void
  onStreamConnected?: () => void
  onWorkerLive?: () => void
  onWorkerInit?: (init: unknown) => void
  onWorkerUp?: (up: unknown) => void
  onTurnInFlight?: () => void
  onTurnEnded?: () => void
  onSessionCleared?: (why: unknown) => void
  onMessageSent?: (msg: unknown) => void
  afterFirstReply?: (reply: unknown) => void
  onSettled?: (cb: () => void) => void
  onReportChanged?: (cb: () => void) => void
}

function containedFeature(run: () => unknown): void {
  try {
    const n = run()
    if (n instanceof Promise) void n.catch(() => undefined)
  } catch {
    /* gold Pe/ge swallow */
  }
}

/**
 * densable `class Ce` @202301495 — feature pack adopt/homeSeed/statusFeeds.
 */
export class HeadlessCloudFeatureHandles {
  attached: HeadlessCloudFeaturePack[] = []
  replied = false
  adopt(features: HeadlessCloudFeaturePack[]): void {
    this.attached = [...this.attached, ...features]
  }
  handles(): HeadlessCloudFeaturePack[] {
    return this.attached
  }
  homeSeed(): unknown {
    return this.attached.find(e => e.homeSeed !== undefined)?.homeSeed
  }
  statusFeeds(): unknown[] {
    return this.attached.flatMap(e =>
      e.status === undefined ? [] : [e.status],
    )
  }
  reports(): Record<string, unknown> {
    return Object.fromEntries(
      this.attached.flatMap(e => {
        if (e.report === undefined || e.feature === undefined) return []
        try {
          return [[e.feature, e.report()]] as Array<[string, unknown]>
        } catch {
          return []
        }
      }),
    )
  }
  noteSession(session: unknown): void {
    this.each(n => n.onSession?.(session))
  }
  noteStreamConnected(): void {
    this.each(e => e.onStreamConnected?.())
  }
  noteWorkerLive(): void {
    this.each(e => e.onWorkerLive?.())
  }
  noteWorkerInit(init: unknown): void {
    this.each(n => n.onWorkerInit?.(init))
  }
  noteWorkerUp(up: unknown): void {
    this.each(n => n.onWorkerUp?.(up))
  }
  noteTurnInFlight(): void {
    this.each(e => e.onTurnInFlight?.())
  }
  noteTurnEnded(): void {
    this.each(e => e.onTurnEnded?.())
  }
  sendWait(): (() => Promise<void>) | null {
    const e = this.attached.filter(n => n.beforeSend !== undefined)
    if (e.length === 0) return null
    return async () => {
      await Promise.all(
        e.map(n =>
          Promise.resolve()
            .then(() => n.beforeSend?.())
            .catch(() => undefined),
        ),
      )
    }
  }
  noteSessionCleared(why: unknown): void {
    this.each(n => n.onSessionCleared?.(why))
  }
  noteMessageSent(msg: unknown): void {
    this.each(n => n.onMessageSent?.(msg))
  }
  noteReply(reply: unknown): void {
    if (this.replied) return
    this.replied = true
    this.each(n => n.afterFirstReply?.(reply))
  }
  async dispose(): Promise<void> {
    const e = this.attached
    this.attached = []
    await Promise.all(
      e.map(n =>
        Promise.resolve()
          .then(() => n.dispose?.())
          .catch(() => undefined),
      ),
    )
  }
  each(fn: (pack: HeadlessCloudFeaturePack) => void): void {
    this.attached.forEach(n => containedFeature(() => fn(n)))
  }
  onEachSettled(cb: () => void): void {
    this.each(n => n.onSettled?.(() => containedFeature(cb)))
  }
  onEachReportChanged(cb: () => void): void {
    this.each(n => n.onReportChanged?.(() => containedFeature(cb)))
  }
}

/** densable `Ns` @202348499 */
export const HEADLESS_CLOUD_STALL_MS = 60_000

export const HEADLESS_CLOUD_STALL_WARNING =
  'Still waiting for the cloud session to start; what you sent will be delivered when it is ready.'

export const HEADLESS_CLOUD_WATCHDOG_WARNING =
  'Cloud session may be unresponsive. Attempting to reconnect…'

/**
 * densable `class st` @202335343 — hold worker frames until init (create).
 */
export class HeadlessCloudFrames {
  closed = false
  holdingForInit: boolean
  workerReady: boolean
  heldForInit: unknown[] = []
  /** gold `class st` @202335343 */
  peerFramesDroppedBeforeInitCount = 0
  peerHeldForInit = 0
  maxHeldForInit = 0
  turnCount = 0
  initCount = 0
  stamped: string
  entry: 'create' | 'attach'
  constructor(opts: {
    entry: 'create' | 'attach'
    sessionId: string
  }) {
    this.entry = opts.entry
    this.stamped = opts.sessionId
    this.workerReady = opts.entry === 'attach'
    this.holdingForInit = true
  }
  get stampedSessionId(): string {
    return this.stamped
  }
  /** gold `counts.peerFramesDroppedBeforeInit` aliases the Count field */
  get counts(): { peerFramesDroppedBeforeInit: number } {
    return {
      peerFramesDroppedBeforeInit: this.peerFramesDroppedBeforeInitCount,
    }
  }
  close(): void {
    this.closed = true
    this.heldForInit = []
  }
  releaseHeld(): unknown[] {
    this.holdingForInit = false
    const held = this.heldForInit
    this.heldForInit = []
    this.peerHeldForInit = 0
    for (const frame of held) {
      if (
        frame !== null &&
        typeof frame === 'object' &&
        (frame as { type?: unknown }).type === 'result'
      ) {
        this.turnCount += 1
      }
    }
    return held
  }
  sanitize(event: Record<string, unknown>): Record<string, unknown> {
    return stripEdeDiagnosticErrors(stripCloudSessionKey(event))
  }
  handle(
    event: { type?: string; subtype?: string },
    source: 'worker' | 'host' = 'worker',
  ): 'drop' | 'hold' | 'emit' | 'init' {
    if (this.closed) return 'drop'
    if (event.type === 'system' && event.subtype === 'cloud_session_delta') {
      return 'drop'
    }
    if (event.type === 'system' && event.subtype === 'init') {
      this.initCount += 1
      this.workerReady = true
      return 'init'
    }
    if (this.holdingForInit && source === 'host') {
      if (this.peerHeldForInit >= PEER_HELD_FOR_INIT_CAP) {
        notePeerFrameBeforeInit(this, {
          holdingForInit: true,
          dropped: true,
          held: false,
        })
        return 'drop'
      }
      notePeerFrameBeforeInit(this, {
        holdingForInit: true,
        dropped: false,
        held: true,
      })
      this.heldForInit.push(this.sanitize(event as Record<string, unknown>))
      return 'hold'
    }
    if (this.holdingForInit && source === 'worker' && event.type !== 'user') {
      if (this.entry === 'attach') {
        // Transition out of holding mode WITHOUT discarding held host frames
        // so the caller can drain them via `releaseHeld()`.
        this.holdingForInit = false
        if (event.type === 'result') this.turnCount += 1
        return 'emit'
      }
      if (this.heldForInit.length >= WORKER_HELD_FOR_INIT_CAP) {
        return 'drop'
      }
      this.heldForInit.push(this.sanitize(event as Record<string, unknown>))
      this.maxHeldForInit = Math.max(
        this.maxHeldForInit,
        this.heldForInit.length,
      )
      return 'hold'
    }
    if (event.type === 'result') this.turnCount += 1
    return 'emit'
  }
}

/**
 * densable `class ot` @202348530 — stall + response watchdog on CCR poll host.
 */
export class HeadlessCloudLiveness {
  compacting = false
  workerReady = false
  stopped = false
  watchdogFires = 0
  linesWritten = 0
  title: 'none' | 'skipped' | 'set' = 'none'
  lastLine: string | null = null
  cancelStall: (() => void) | null = null
  cancelWatchdog: (() => void) | null = null
  private stallTimer: ReturnType<typeof setTimeout> | null = null
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null
  constructor(
    readonly ports: {
      controlOnly: boolean
      queuedSendCount: () => number
      reconnect: () => void
      line: (level: 'notice' | 'warning', text: string) => void
    },
    readonly options: { titleFromFirstMessage: boolean },
  ) {}
  armStallWarning(): void {
    this.cancelStall?.()
    this.stallTimer = setTimeout(() => {
      this.stallTimer = null
      this.cancelStall = null
      if (this.workerReady || this.stopped) return
      const queued = this.ports.queuedSendCount()
      if (queued === 0) {
        this.armStallWarning()
        return
      }
      logEvent('tengu_remote_headless_client_bootstrap_stalled', {
        queued: queued as never,
      })
      this.line('warning', HEADLESS_CLOUD_STALL_WARNING)
    }, HEADLESS_CLOUD_STALL_MS)
    this.cancelStall = () => {
      if (this.stallTimer) clearTimeout(this.stallTimer)
      this.stallTimer = null
    }
  }
  noteWorkerReady(): void {
    this.workerReady = true
    this.cancelStall?.()
    this.cancelStall = null
  }
  noteDelivered(content: unknown): void {
    this.maybeTitle(content)
  }
  noteSendOk({ afterStop }: { afterStop: boolean }): void {
    if (
      this.ports.controlOnly ||
      !this.workerReady ||
      this.stopped ||
      !afterStop
    ) {
      return
    }
    this.armWatchdog()
  }
  noteInbound(e: { type?: string; subtype?: string; status?: string }): void {
    this.clearWatchdog()
    if (e.type === 'system' && e.subtype === 'status') {
      this.compacting = e.status === 'compacting'
    } else if (
      e.type === 'result' ||
      (e.type === 'system' && e.subtype === 'compact_boundary')
    ) {
      this.compacting = false
    }
  }
  noteInterrupt(): void {
    this.clearWatchdog()
  }
  halt(): void {
    this.clearWatchdog()
    this.cancelStall?.()
    this.cancelStall = null
  }
  async stop(): Promise<void> {
    if (this.stopped) return
    this.stopped = true
    this.halt()
  }
  armWatchdog(): void {
    this.clearWatchdog()
    const timeout = headlessCloudWatchdogMs(this.compacting)
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null
      this.cancelWatchdog = null
      if (this.stopped) return
      this.watchdogFires += 1
      logEvent('tengu_remote_headless_client_watchdog_fired', {
        timeout: (this.compacting
          ? 'compacting'
          : 'response') as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      logForDebugging('[headlessCloudClient] response timeout; reconnecting')
      this.line('warning', HEADLESS_CLOUD_WATCHDOG_WARNING)
      this.ports.reconnect()
    }, timeout)
    this.cancelWatchdog = () => {
      if (this.watchdogTimer) clearTimeout(this.watchdogTimer)
      this.watchdogTimer = null
    }
  }
  clearWatchdog(): void {
    this.cancelWatchdog?.()
    this.cancelWatchdog = null
  }
  maybeTitle(content: unknown): void {
    if (
      this.stopped ||
      !this.options.titleFromFirstMessage ||
      this.title !== 'none'
    ) {
      return
    }
    const text =
      typeof content === 'string'
        ? content
        : Array.isArray(content)
          ? content
              .flatMap(block =>
                typeof block === 'object' &&
                block !== null &&
                'type' in block &&
                (block as { type: unknown }).type === 'text' &&
                'text' in block &&
                typeof (block as { text: unknown }).text === 'string'
                  ? [(block as { text: string }).text]
                  : [],
              )
              .join('')
          : ''
    if (text.trim() !== '') this.title = 'set'
  }
  line(level: 'notice' | 'warning', text: string): void {
    this.linesWritten += 1
    this.lastLine = text
    this.ports.line(level, text)
  }
}

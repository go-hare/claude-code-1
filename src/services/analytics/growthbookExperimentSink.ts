import { HostSlot } from '../../utils/hostSlot.js'
import {
  getBootstrapSession,
  getBootstrapSessionHost,
  runWithSession,
  type Session,
} from '../../utils/sessionRoot.js'
import type { GitHubActionsMetadata } from '../../utils/user.js'

/**
 * User attributes sent to GrowthBook for targeting.
 * Uses UUID suffix (not Uuid) to align with GrowthBook conventions.
 */
export type GrowthBookUserAttributes = {
  id: string
  sessionId: string
  deviceID: string
  platform: 'win32' | 'darwin' | 'linux'
  apiBaseUrlHost?: string
  organizationUUID?: string
  accountUUID?: string
  userType?: string
  subscriptionType?: string
  rateLimitTier?: string
  firstTokenTime?: number
  email?: string
  appVersion?: string
  github?: GitHubActionsMetadata
  /** densable GB cacheKeyAttributes / targeting. */
  slackTagConnected?: boolean
  atisPin?: string | boolean
  ccrDerivedSurface?: string
}

/**
 * GrowthBook experiment event data for logging.
 */
export type GrowthBookExperimentData = {
  experimentId: string
  variationId: number
  userAttributes?: GrowthBookUserAttributes
  experimentMetadata?: Record<string, unknown>
}

type GrowthBookExperimentSink = (data: GrowthBookExperimentData) => void

const MAX_PENDING_EXPERIMENTS = 64

type PendingExperimentsHostState = {
  queue: GrowthBookExperimentData[]
  sessionRef?: WeakRef<Session>
}

let experimentSink: GrowthBookExperimentSink | null = null
const pendingExperimentsHostSlot = new HostSlot<PendingExperimentsHostState>(
  () => ({ queue: [] }),
)
const trackedExperimentSessions = new Set<WeakRef<Session>>()

function flushPendingExperimentsForCurrentHost(
  sink: GrowthBookExperimentSink,
): void {
  const state = pendingExperimentsHostSlot.peek(getBootstrapSessionHost())
  if (!state || state.queue.length === 0) {
    return
  }
  if (state.sessionRef) {
    trackedExperimentSessions.delete(state.sessionRef)
    state.sessionRef = undefined
  }
  const queued = state.queue.splice(0, state.queue.length)
  for (const data of queued) {
    sink(data)
  }
}

/**
 * Register the 1P experiment logger callback so `growthbook.ts` can emit
 * experiment exposure events without statically importing `firstPartyEventLogger.ts`.
 *
 * Pre-registration exposures are buffered per `SessionHost` via `HostSlot` and
 * flushed inside each host's own ALS `Session` context on registration.
 */
export function registerGrowthBookExperimentSink(
  sink: GrowthBookExperimentSink | null,
): void {
  experimentSink = sink
  if (!sink) {
    return
  }
  flushPendingExperimentsForCurrentHost(sink)
  for (const ref of [...trackedExperimentSessions]) {
    trackedExperimentSessions.delete(ref)
    const session = ref.deref()
    if (!session) continue
    const state = pendingExperimentsHostSlot.peek(session.host)
    if (state?.sessionRef === ref) {
      state.sessionRef = undefined
    }
    if (!state || state.queue.length === 0 || experimentSink !== sink) {
      continue
    }
    runWithSession(session, () => {
      flushPendingExperimentsForCurrentHost(sink)
    })
  }
}

/**
 * Emit a GrowthBook experiment assignment event to the registered 1P sink, if any.
 */
export function emitGrowthBookExperimentTo1P(
  data: GrowthBookExperimentData,
): void {
  if (experimentSink) {
    flushPendingExperimentsForCurrentHost(experimentSink)
    experimentSink(data)
    return
  }
  const session = getBootstrapSession().root
  const state = pendingExperimentsHostSlot.of(session.host)
  if (state.queue.length >= MAX_PENDING_EXPERIMENTS) {
    state.queue.shift()
  }
  state.queue.push(data)
  if (state.sessionRef?.deref() !== session) {
    if (state.sessionRef) {
      trackedExperimentSessions.delete(state.sessionRef)
    }
    const ref = new WeakRef(session)
    state.sessionRef = ref
    trackedExperimentSessions.add(ref)
  }
}

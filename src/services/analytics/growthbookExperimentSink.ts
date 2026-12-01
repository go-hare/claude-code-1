import { HostSlot } from '../../utils/hostSlot.js'
import { getBootstrapSessionHost } from '../../utils/sessionRoot.js'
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

let experimentSink: GrowthBookExperimentSink | null = null
const pendingExperimentsHostSlot = new HostSlot<GrowthBookExperimentData[]>(
  () => [],
)

function flushPendingExperimentsForCurrentHost(
  sink: GrowthBookExperimentSink,
): void {
  const pending = pendingExperimentsHostSlot.peek(getBootstrapSessionHost())
  if (!pending || pending.length === 0) {
    return
  }
  const queued = pending.splice(0, pending.length)
  for (const data of queued) {
    sink(data)
  }
}

/**
 * Register the 1P experiment logger callback so `growthbook.ts` can emit
 * experiment exposure events without statically importing `firstPartyEventLogger.ts`.
 *
 * Pre-registration exposures are buffered per `SessionHost` via `HostSlot` and
 * flushed only for the active host so multi-tenant exposures never leak across hosts.
 */
export function registerGrowthBookExperimentSink(
  sink: GrowthBookExperimentSink | null,
): void {
  experimentSink = sink
  if (experimentSink) {
    flushPendingExperimentsForCurrentHost(experimentSink)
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
  const pending = pendingExperimentsHostSlot.of(getBootstrapSessionHost())
  if (pending.length >= MAX_PENDING_EXPERIMENTS) {
    pending.shift()
  }
  pending.push(data)
}

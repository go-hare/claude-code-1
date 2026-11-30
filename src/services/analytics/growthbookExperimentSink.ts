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

let experimentSink: GrowthBookExperimentSink | null = null

/**
 * Register the 1P experiment logger callback so `growthbook.ts` can emit
 * experiment exposure events without statically importing `firstPartyEventLogger.ts`.
 */
export function registerGrowthBookExperimentSink(
  sink: GrowthBookExperimentSink | null,
): void {
  experimentSink = sink
}

/**
 * Emit a GrowthBook experiment assignment event to the registered 1P sink, if any.
 */
export function emitGrowthBookExperimentTo1P(
  data: GrowthBookExperimentData,
): void {
  experimentSink?.(data)
}

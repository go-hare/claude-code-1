import type { createCapacityWake } from '../capacityWake.js'
import type { createTokenRefreshScheduler } from '../jwtUtils.js'
import type { createTitleWriteScheduler } from '../titleWriteScheduler.js'
import type {
  BridgeApiClient,
  BridgeConfig,
  BridgeLogger,
  SessionHandle,
  SessionSpawner,
} from '../types.js'
import type {
  BackoffConfig,
  BridgeRestartConfig,
  WorktreeEntry,
} from './types.js'

export type StatusDisplayController = {
  updateStatusDisplay(): void
  startStatusUpdates(): void
  stopStatusUpdates(): void
}

export type BridgeLoopContext = {
  config: BridgeConfig
  restartConfig: BridgeRestartConfig
  environmentId: string
  api: BridgeApiClient
  spawner: SessionSpawner
  logger: BridgeLogger
  controller: AbortController
  loopSignal: AbortSignal
  backoffConfig: BackoffConfig
  initialSessionId: string | undefined
  loopStartTime: number

  currentEnvironmentSecret: string
  sessionCrashed: boolean
  fatalExit: boolean

  activeSessions: Map<string, SessionHandle>
  sessionLastHeartbeatWall: Map<string, number>
  sessionStartTimes: Map<string, number>
  sessionWorkIds: Map<string, string>
  sessionCompatIds: Map<string, string>
  sessionIngressTokens: Map<string, string>
  sessionTimers: Map<string, ReturnType<typeof setTimeout>>
  completedWorkIds: Set<string>
  sessionWorktrees: Map<string, WorktreeEntry>
  timedOutSessions: Set<string>
  titledSessions: Set<string>
  derivedTitles: Map<string, Set<string>>
  v2Sessions: Set<string>
  pendingCleanups: Set<Promise<unknown>>
  carriedSessionIds: Set<string>
  boundedResumeSessionIds: Set<string>
  busySessionIds: Set<string>
  crashedSessionIds: Set<string>
  keptOfflineWorktrees: Set<string>
  initialPendingRequeues: Map<string, number>

  titleWriter: ReturnType<typeof createTitleWriteScheduler>
  capacityWake: ReturnType<typeof createCapacityWake>
  tokenRefresh: ReturnType<typeof createTokenRefreshScheduler> | null

  settleInitialRequeue: (sid: string, dropped: boolean) => void
  trackCleanup: (p: Promise<unknown>) => void
}

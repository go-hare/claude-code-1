import type {
  AgentSideConnection,
  ClientCapabilities,
  NewSessionRequest,
  NewSessionResponse,
  SessionModeState,
  SessionModelState,
  SessionConfigOption,
} from '@agentclientprotocol/sdk'
import type { QueryEngine } from '../../../QueryEngine.js'
import type { Command } from '../../../types/command.js'
import type { Message } from '../../../types/message.js'
import type { AppState } from '../../../state/AppStateStore.js'
import type { Session } from '../../../utils/sessionRoot.js'
import type { ToolUseCache } from '../bridge.js'

// ── Session state ─────────────────────────────────────────────────

export type AcpSession = {
  hostSession: Session
  queryEngine: QueryEngine
  cancelled: boolean
  cancelGeneration: number
  cwd: string
  sessionFingerprint: string
  modes: SessionModeState
  models: SessionModelState
  configOptions: SessionConfigOption[]
  promptRunning: boolean
  pendingMessages: Map<string, PendingPrompt>
  pendingQueue: string[]
  pendingQueueHead: number
  toolUseCache: ToolUseCache
  clientCapabilities?: ClientCapabilities
  appState: AppState
  commands: Command[]
}

export type PendingPrompt = {
  resolve: (cancelled: boolean) => void
}

export type CreateSessionOptions = {
  forceNewId?: boolean
  sessionId?: string
  parentSessionId?: string
  initialMessages?: Message[]
  hostSession?: Session
  projectDir?: string | null
}

/**
 * Explicit typed context passed from `AcpAgent` methods to pure helper
 * functions in `./createSessionMethod.ts`, `./sessionLifecycle.ts`, and
 * `./promptFlow.ts`. Avoids prototype monkey-patching and private-field casts.
 */
export type AcpAgentContext = {
  readonly conn: AgentSideConnection
  readonly sessions: Map<string, AcpSession>
  readonly getClientCapabilities: () => ClientCapabilities | undefined
  readonly applySessionMode: (sessionId: string, modeId: string) => void
  readonly cancelSession: (session: AcpSession) => void
  readonly createSession: (
    params: NewSessionRequest,
    opts?: CreateSessionOptions,
  ) => Promise<NewSessionResponse>
  readonly teardownSession: (sessionId: string) => Promise<void>
  readonly replaySessionHistory: (params: {
    sessionId: string
    cwd: string
  }) => Promise<void>
  /** Stable identity key for per-agent WeakMaps (shared-backend lease & env rollback). */
  readonly ownerKey: object
}

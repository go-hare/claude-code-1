import { log, error as logError } from '../logger'
import {
  storeCreateWorkItem,
  storeGetWorkItem,
  storeGetPendingWorkItem,
  storeHasActiveWorkItemForSession,
  storeUpdateWorkItem,
  storeListSessionsByEnvironment,
  storeGetEnvironment,
} from '../store'
import { config } from '../config'
import { getBaseUrl } from '../config'
import { generateWorkerJwt, hasJwtSigningKey } from '../auth/jwt'
import type { WorkResponse } from '../types/api'

export type WorkDispatchErrorCode =
  | 'env_not_found'
  | 'env_inactive'
  | 'missing_api_key'

export class WorkDispatchError extends Error {
  readonly code: WorkDispatchErrorCode

  constructor(code: WorkDispatchErrorCode, message: string) {
    super(message)
    this.name = 'WorkDispatchError'
    this.code = code
  }
}

/** Encode work secret as base64url JSON with a session-scoped worker JWT */
function encodeWorkSecret(sessionId: string): string {
  if (!hasJwtSigningKey()) {
    throw new WorkDispatchError(
      'missing_api_key',
      'No API key configured (RCS_API_KEYS) for worker JWT signing',
    )
  }
  const token = generateWorkerJwt(sessionId, config.jwtExpiresIn)
  const payload = {
    version: 1,
    session_ingress_token: token,
    api_base_url: getBaseUrl(),
    sources: [] as string[],
    auth: [] as string[],
    use_code_sessions: false,
  }
  return Buffer.from(JSON.stringify(payload)).toString('base64url')
}

/**
 * Pre-validate that `environmentId` exists, is active, and a JWT signing key
 * (`RCS_API_KEYS`) is configured BEFORE creating a session row so invalid
 * dispatch requests never leave orphaned archived sessions behind.
 */
export function validateWorkDispatchTarget(environmentId: string): void {
  const env = storeGetEnvironment(environmentId)
  if (!env) {
    throw new WorkDispatchError(
      'env_not_found',
      `Environment ${environmentId} not found`,
    )
  }
  if (env.status !== 'active') {
    throw new WorkDispatchError(
      'env_inactive',
      `Environment ${environmentId} is not active (status: ${env.status})`,
    )
  }
  if (!hasJwtSigningKey()) {
    throw new WorkDispatchError(
      'missing_api_key',
      'No API key configured (RCS_API_KEYS) for worker JWT signing',
    )
  }
}

export async function createWorkItem(
  environmentId: string,
  sessionId: string,
): Promise<string> {
  validateWorkDispatchTarget(environmentId)

  const secret = encodeWorkSecret(sessionId)
  const record = storeCreateWorkItem({ environmentId, sessionId, secret })
  log(
    `[RCS] Work item created: ${record.id} for env=${environmentId} session=${sessionId}`,
  )
  return record.id
}

/** Long-poll for work — blocks until work is available or timeout.
 *  Returns null when no work is available, matching the CLI bridge client protocol. */
export async function pollWork(
  environmentId: string,
  timeoutSeconds = config.pollTimeout,
): Promise<WorkResponse | null> {
  const deadline = Date.now() + timeoutSeconds * 1000

  while (Date.now() < deadline) {
    const item = storeGetPendingWorkItem(environmentId)

    if (item) {
      storeUpdateWorkItem(item.id, { state: 'dispatched' })

      return {
        id: item.id,
        type: 'work',
        environment_id: environmentId,
        state: 'dispatched',
        data: {
          type: 'session',
          id: item.sessionId,
        },
        secret: item.secret,
        created_at: item.createdAt.toISOString(),
      }
    }

    await new Promise(r => setTimeout(r, 500))
  }

  return null
}

export function ackWork(workId: string) {
  storeUpdateWorkItem(workId, { state: 'acked' })
}

export function stopWork(workId: string) {
  storeUpdateWorkItem(workId, { state: 'completed' })
}

export function heartbeatWork(workId: string): {
  lease_extended: boolean
  state: string
  last_heartbeat: string
  ttl_seconds: number
} {
  storeUpdateWorkItem(workId, {}) // just bump updatedAt
  const item = storeGetWorkItem(workId)
  const now = new Date()
  return {
    lease_extended: true,
    state: item?.state ?? 'acked',
    last_heartbeat: now.toISOString(),
    ttl_seconds: config.heartbeatInterval * 2,
  }
}

/** Reconnect: re-queue sessions associated with an environment */
export function reconnectWorkForEnvironment(envId: string) {
  const activeSessions = storeListSessionsByEnvironment(envId).filter(
    s =>
      s.status === 'idle' &&
      s.source !== 'acp' &&
      !storeHasActiveWorkItemForSession(envId, s.id),
  )
  const promises = activeSessions.map(s => createWorkItem(envId, s.id))
  return Promise.all(promises)
}

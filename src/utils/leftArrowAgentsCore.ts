/**
 * Pure left-arrow / bridge-reattach helpers extracted from
 * `src/cli/bg/leftArrowAgents.ts` so `src/utils/` and `src/commands/` callers
 * do not invert into `src/cli/`.
 */

/**
 * densable q5o(handle, ownerMeta) — owner identity + noHistoryBackfill for rit.
 *
 * When owner meta exists but its bridge id ≠ handle.bridgeSessionId, force
 * noHistoryBackfill so a non-owner reattach cannot flush title/history into
 * the connected RC session (2.1.228 #5). Owner uuids only pass through when
 * the owner pointer matches the handle's bridge session.
 */
export type BridgeReattachOwnerMeta = {
  ownerAccountUuid?: string
  ownerOrganizationUuid?: string
  noHistoryBackfill?: boolean
}

export type BridgeSessionOwnerPointer = {
  id?: string
  ownerAccountUuid?: string
  ownerOrganizationUuid?: string
  noHistoryBackfill?: boolean
}

export function resolveBridgeReattachOwnerMeta(
  handle:
    | {
        bridgeSessionId?: string | null
        noHistoryBackfill?: boolean
      }
    | null
    | undefined,
  owner: BridgeSessionOwnerPointer | null | undefined,
): BridgeReattachOwnerMeta {
  const ownerMatches =
    owner !== undefined &&
    owner !== null &&
    owner.id !== undefined &&
    owner.id === handle?.bridgeSessionId
  return {
    ownerAccountUuid: ownerMatches ? owner.ownerAccountUuid : undefined,
    ownerOrganizationUuid: ownerMatches
      ? owner.ownerOrganizationUuid
      : undefined,
    noHistoryBackfill:
      handle?.noHistoryBackfill === true ||
      (owner !== undefined && owner !== null && !ownerMatches
        ? true
        : owner?.noHistoryBackfill === true),
  }
}

/**
 * densable EAt / official rit(session, seq, outboundOnly, grouping, ownerMeta)
 * → CLAUDE_BRIDGE_REATTACH_*.
 */
export function buildBridgeReattachEnv(
  bridgeSessionId: string | undefined | null,
  opts?: {
    seq?: number
    outboundOnly?: boolean
    grouping?: string
    ownerAccountUuid?: string
    ownerOrganizationUuid?: string
    noHistoryBackfill?: boolean
  },
): Record<string, string> | undefined {
  if (!bridgeSessionId) return undefined
  const env: Record<string, string> = {
    CLAUDE_BRIDGE_REATTACH_SESSION: bridgeSessionId,
  }
  if (opts?.seq !== undefined && opts.seq > 0) {
    env.CLAUDE_BRIDGE_REATTACH_SEQ = String(opts.seq)
  }
  if (opts?.grouping) {
    env.CLAUDE_BRIDGE_REATTACH_GROUPING = opts.grouping
  }
  if (opts?.ownerAccountUuid) {
    env.CLAUDE_BRIDGE_REATTACH_OWNER_ACCT = opts.ownerAccountUuid
  }
  if (opts?.ownerOrganizationUuid) {
    env.CLAUDE_BRIDGE_REATTACH_OWNER_ORG = opts.ownerOrganizationUuid
  }
  if (opts?.noHistoryBackfill) {
    env.CLAUDE_BRIDGE_REATTACH_NO_BACKFILL = '1'
  }
  // Official: outboundOnly defaults true when r !== false
  if (opts?.outboundOnly !== false) {
    env.CLAUDE_BRIDGE_REATTACH_OUTBOUND_ONLY = '1'
  }
  return env
}

/** Official pqb task-list carry cap (ms). */
const TASK_LIST_CARRY_CAP_MS = 2000

/**
 * Official pqb portable — copy `~/.claude/tasks/<fromSession>` entries into
 * the fork session task list when neither CLAUDE_CODE_TASK_LIST_ID nor a
 * non-session id is already active. Best-effort; aborts after cap.
 */
export async function carryTaskListToFork(
  toSessionId: string,
  fromSessionId: string | undefined | null,
  opts?: { signal?: AbortSignal; capMs?: number },
): Promise<void> {
  if (!fromSessionId || fromSessionId === toSessionId) return
  if (process.env.CLAUDE_CODE_TASK_LIST_ID) return

  const { readdir, copyFile, mkdir } = await import('fs/promises')
  const { join } = await import('path')
  const { getTasksDir, ensureTasksDir } = await import('./tasks.js')

  const fromDir = getTasksDir(fromSessionId)
  const toDir = getTasksDir(toSessionId)
  let entries: string[]
  try {
    entries = await readdir(fromDir)
  } catch {
    return
  }
  if (entries.length === 0) return

  await ensureTasksDir(toSessionId)
  // ensureTasksDir already mkdir; keep explicit mkdir for race-safety
  await mkdir(toDir, { recursive: true }).catch(() => {})

  const signal = opts?.signal
  const capMs = opts?.capMs ?? TASK_LIST_CARRY_CAP_MS
  const deadline = Date.now() + capMs
  for (const name of entries) {
    if (signal?.aborted || Date.now() > deadline) break
    // Official: only file entries; skip lock/high-water special files by name.
    if (name === '.lock' || name === '.high-water-mark') continue
    try {
      await copyFile(join(fromDir, name), join(toDir, name))
    } catch {
      // skip individual failures
    }
  }
}

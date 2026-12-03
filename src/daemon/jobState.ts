/**
 * Job State — persistent state for background sessions.
 *
 * Upstream equivalent: `o7` (readJobState) / `nf` (writeJobState) in the official binary.
 *
 * Each bg session has a job directory at `~/.claude/jobs/<short>/state.json`.
 * The daemon writes state transitions; FleetView polls these files for display.
 *
 * State machine:
 *   starting → working → done | failed | stopped
 *                      → blocked → working (when user replies)
 */

import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  existsSync,
} from 'fs'
import { readdir, readFile, rm } from 'fs/promises'
import { join } from 'path'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type BgSessionState =
  | 'starting'
  | 'working'
  | 'blocked'
  | 'stopped'
  | 'failed'
  | 'done'
  | 'crashed'
  | 'resuming'

export type BgSessionTempo = 'active' | 'idle' | 'blocked'

export interface BgJobState {
  state: BgSessionState
  detail: string
  tempo: BgSessionTempo
  intent: string
  name?: string
  nameSource?: 'user' | 'auto' | 'collision'
  initialPrompt?: string
  sessionId: string
  resumeSessionId?: string
  daemonShort?: string
  cwd: string
  template: string
  routine?: string
  agent?: string
  color?: string
  createdAt: string
  updatedAt: string
  firstTerminalAt: string | null
  output: Record<string, string> | null
  children: Array<{ id: string; href: string; kind?: string }> | null
  linkScanOffset?: number
  linkScanPath?: string
  /** Flags to pass on respawn */
  respawnFlags: string[]
  /**
   * Worktree isolation mode.
   * densable keepParent /fork writes `default` (not a handoff of the parent's
   * owned worktree); left-arrow may write `worktree` when handing off.
   */
  bgIsolation?: 'none' | 'worktree' | 'default'
  /** Origin CWD (before worktree) */
  originCwd?: string
  /** Worktree path if using worktree isolation */
  worktreePath?: string
  worktreeBranch?: string
  worktreeHookBased?: boolean
  /** Bridge session */
  bridgeSessionId?: string
  bridgeOutboundOnly?: boolean
  bridgeSessionSeq?: number
  /**
   * densable bridgeSessionGroupingId → CLAUDE_BRIDGE_REATTACH_GROUPING (rit n).
   * Pattern in gold: /^sgrp_[A-Za-z0-9_]{1,128}$/
   */
  bridgeSessionGroupingId?: string
  /**
   * densable bridgeOwnerAccountUuid → CLAUDE_BRIDGE_REATTACH_OWNER_ACCT (EAt o).
   */
  bridgeOwnerAccountUuid?: string
  /**
   * densable bridgeOwnerOrganizationUuid → CLAUDE_BRIDGE_REATTACH_OWNER_ORG.
   */
  bridgeOwnerOrganizationUuid?: string
  /**
   * densable bridgeNoHistoryBackfill → CLAUDE_BRIDGE_REATTACH_NO_BACKFILL (2.1.228 #5).
   */
  bridgeNoHistoryBackfill?: boolean
  /** Backend that manages this job */
  backend?: 'daemon' | 'peer'
  /** PTY socket path */
  sock?: string
  /** Worker PID */
  pid?: number
  /** CLI version that wrote this state */
  cliVersion?: string
  /** Sort order override */
  sortOrder?: number
  stateSortOrder?: number
  /** Pinned in FleetView */
  pinned?: boolean
  /**
   * Custom FleetView group label (official job.state.group).
   * Used by group mode / Ctrl+E assign — local daemon jobs only.
   */
  group?: string
  /**
   * Soft-removed from main FleetView list (official archive).
   * Archived jobs can reappear under "Earlier" without hard delete.
   */
  archived?: boolean
  /** In-flight operations (densable tDt stamp) */
  inFlight?: {
    tasks: number
    queued: number
    kinds: string[]
    drainableMonitors?: number
  }
  /**
   * densable u7u `fan` — fan-out item roster from t7r.items when non-empty.
   * Compared via densable Jat() before write.
   */
  fan?: Array<Record<string, unknown>>
  /**
   * densable u7u `budget` — token/budget snapshot from t7r.budget.
   * Compared via densable Xat() before write.
   */
  budget?: { spent: number; target: number } | Record<string, unknown>
  /** What the session needs from the user */
  needs?: string
  /**
   * densable interactiveLineage — left-arrow / interactive → bg lineage.
   * Used by retireIfSettled empty-prompt special case (needs===YP).
   */
  interactiveLineage?: boolean
  /** Permission/question block */
  block?: {
    questions: Array<{
      question: string
      options: Array<{ label: string; description: string }>
    }>
  }
  /** Suggested reply for blocked sessions */
  suggestedReply?: string
  /**
   * densable gpn / Xyr `queuedPrompt` — prompt queued while respawn was refused
   * or spawn failed. Successful job_respawn consumes it as `$` (`--` arg) then
   * clears to void 0: `$ = initialPrompt ?? queuedPrompt ?? intent`.
   */
  queuedPrompt?: string
  /** Provider environment overrides */
  providerEnv?: Record<string, string>
  /** Session permission rules */
  sessionPermissionRules?: { allow: string[]; deny: string[] }
  /** Memory toggled off */
  memoryToggledOff?: boolean
  /**
   * densable keepParent /fork (D$t): parent REPL still owns the source
   * transcript — child resume uses a job-local snapshot; do not treat parent
   * as handed-off/dead for live-parent protection.
   */
  forkSourceAlive?: boolean
  /** densable forkBoundaryAt — ISO timestamp of last parent message at fork. */
  forkBoundaryAt?: string
  /** densable forkSessionId — child session id allocated for the fork. */
  forkSessionId?: string
  /** densable forkParentSessionId — parent session that stayed live. */
  forkParentSessionId?: string
  /**
   * densable 2.1.248 #17 uae — ISO time when a stale auto-resume reap
   * marked the row stopped (dead-epoch).
   */
  deadEpochReapedAt?: string
  /** densable uae — mid-work reap timestamp (auto-resume, not stale). */
  reapedMidWorkAt?: string
  /** densable uae — wake-only roster-gap reap timestamp. */
  reapedUnsettledAt?: string
  /**
   * Official 2.1.326 #33: true when a newer background session has resumed
   * this job's conversation `sessionId`, so opening, stopping, or removing this
   * older job must not kill the newer live background session.
   */
  sessionIdTaken?: boolean
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export function getJobsBaseDir(): string {
  return join(getClaudeConfigHomeDir(), 'jobs')
}

export function getJobDirPath(short: string): string {
  return join(getJobsBaseDir(), short)
}

// ---------------------------------------------------------------------------
// Read / Write
// ---------------------------------------------------------------------------

export function readBgJobState(short: string): BgJobState | null {
  const stateFile = join(getJobDirPath(short), 'state.json')
  try {
    const raw = readFileSync(stateFile, 'utf-8')
    return jsonParse(raw) as BgJobState
  } catch {
    return null
  }
}

export function writeBgJobState(short: string, state: BgJobState): void {
  const dir = getJobDirPath(short)
  mkdirSync(dir, { recursive: true })
  const dest = join(dir, 'state.json')
  const tmp = join(
    dir,
    `state.json.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`,
  )
  writeFileSync(tmp, jsonStringify(state), 'utf-8')
  try {
    renameSync(tmp, dest)
  } catch {
    // Fallback if atomic rename fails (e.g. mocked fs in unit tests)
    writeFileSync(dest, jsonStringify(state), 'utf-8')
    try {
      unlinkSync(tmp)
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Official 2.1.334 (#523) `kie` (`ct.run("own-state.json", fn)`): serialize
 * async read-modify-write operations on a background session's `state.json`
 * so saving a `suggestedReply` cannot interleave with answering a question
 * and overwrite `tempo: 'active'` back to `tempo: 'blocked'` ("needs input").
 */
const ownJobStateQueues = new Map<string, Promise<unknown>>()

export function withOwnJobStateLock<T>(
  short: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const key = short || 'own-state.json'
  const prev = ownJobStateQueues.get(key)
  // Register a deferred placeholder lock entry BEFORE invoking `fn()` so
  // synchronous re-entrant calls on the same `key` queue behind this entry
  // instead of executing concurrently and clobbering the queue tail.
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  ownJobStateQueues.set(key, gate)

  const cleanup = () => {
    if (ownJobStateQueues.get(key) === gate) {
      ownJobStateQueues.delete(key)
    }
    release()
  }

  let next: Promise<T>
  if (!prev) {
    try {
      const immediate = fn()
      next = Promise.resolve(immediate)
    } catch (err) {
      next = Promise.reject(err)
    }
  } else {
    next = prev.then(() => fn())
  }
  // Use a non-rejecting tail (`then(cleanup, cleanup)`) instead of
  // `finally(cleanup)` so rejecting callers never trigger `unhandledRejection`.
  next.then(cleanup, cleanup)
  return next
}

/**
 * Official 2.1.334 (#523) `N` in `chunk-7jb3neny.js`: persist a suggested reply
 * under `withOwnJobStateLock` so it never races with a concurrent reply that
 * transitions `tempo` away from `'blocked'` or changes `needs`.
 */
export async function saveBgSuggestedReply(
  short: string,
  suggestion: string,
  expectedNeeds: string | undefined,
): Promise<boolean> {
  const trimmed = suggestion.trim()
  if (!trimmed || !short) return false
  let saved = false
  await patchBgJobStateLocked(short, current => {
    if (
      current.tempo !== 'blocked' ||
      current.needs !== expectedNeeds ||
      current.suggestedReply === suggestion
    ) {
      return null
    }
    saved = true
    return { suggestedReply: suggestion }
  })
  return saved
}

export function patchBgJobState(
  short: string,
  patch: Partial<BgJobState>,
): BgJobState | null {
  const current = readBgJobState(short)
  if (!current) return null
  // Explicit undefined clears optional fields (JSON.stringify drops them on write).
  const updated: BgJobState = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  }
  for (const key of Object.keys(patch) as Array<keyof BgJobState>) {
    if (patch[key] === undefined) {
      delete updated[key]
    }
  }
  writeBgJobState(short, updated)
  return updated
}

/**
 * Official 2.1.334 (#528) atomic locked field merge under `withOwnJobStateLock`
 * (`kie`): re-reads fresh `state.json` inside the per-job lock, merges only
 * the fields returned by `patchOrUpdater`, and writes atomically so a `/clear`
 * or `/cd` save never undoes a concurrent status/tempo transition.
 */
export function patchBgJobStateLocked(
  short: string,
  patchOrUpdater:
    | Partial<BgJobState>
    | ((current: BgJobState) => Partial<BgJobState> | null | undefined),
): Promise<BgJobState | null> {
  return withOwnJobStateLock(short, () => {
    const current = readBgJobState(short)
    if (!current) return null
    const patch =
      typeof patchOrUpdater === 'function'
        ? patchOrUpdater(current)
        : patchOrUpdater
    if (!patch) return current
    const updated: BgJobState = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    }
    for (const key of Object.keys(patch) as Array<keyof BgJobState>) {
      if (patch[key] === undefined) {
        delete updated[key]
      }
    }
    writeBgJobState(short, updated)
    return updated
  })
}

/**
 * Official 2.1.334 (#528) `JWo` (`chunk-tapxtwep.js @42256`): update a
 * background session's `cwd` (and `originCwd` when not in a worktree) inside
 * `withOwnJobStateLock` so `/cd` never clobbers a concurrent status save.
 */
export function updateJobCwdLocked(
  short: string,
  cwd: string,
): Promise<BgJobState | null> {
  return patchBgJobStateLocked(short, current => {
    const nextOriginCwd = current.worktreePath ? current.originCwd : cwd
    if (current.cwd === cwd && current.originCwd === nextOriginCwd) {
      return null
    }
    return {
      cwd,
      originCwd: nextOriginCwd,
    }
  })
}

/**
 * Official 2.1.334 (#528) `$la` (`chunk-tapxtwep.js @42450`): update a
 * background session's `resumeSessionId` and `linkScanPath` inside
 * `withOwnJobStateLock` so `/clear` never clobbers a concurrent status save.
 */
export function updateJobResumeSessionIdLocked(
  short: string,
  resumeSessionId: string,
  linkScanPath?: string,
): Promise<BgJobState | null> {
  return patchBgJobStateLocked(short, current => {
    if (
      current.resumeSessionId === resumeSessionId &&
      current.linkScanPath === linkScanPath
    ) {
      return null
    }
    return {
      resumeSessionId,
      linkScanPath,
      linkScanOffset: 0,
    }
  })
}

/**
 * Official 2.1.333/2.1.334 (#294) `hit` (`chunk-tapxtwep.js @42682`): update
 * `inFlight` inside `withOwnJobStateLock`, optionally including settled
 * sessions (`includeSettled: true`) so a finished task updates `inFlight` and
 * lets `retireIfSettled` reclaim an idle background worker.
 */
export function updateJobInFlightLocked(
  short: string,
  next: {
    count: number
    kinds: readonly string[]
    drainableMonitors?: number
    queued?: number
  },
  opts?: { includeSettled?: boolean },
): Promise<BgJobState | null> {
  const includeSettled = opts?.includeSettled ?? false
  return patchBgJobStateLocked(short, current => {
    if (!current.inFlight) return null
    if (isBhSettled(current) && !includeSettled) return null
    if (current.tempo === 'active') return null
    const prev = current.inFlight
    const nextQueued = next.queued ?? prev.queued
    if (
      next.count === prev.tasks &&
      nextQueued === prev.queued &&
      (next.drainableMonitors ?? 0) === (prev.drainableMonitors ?? 0) &&
      next.kinds.length === prev.kinds.length &&
      next.kinds.every(k => prev.kinds.includes(k))
    ) {
      return null
    }
    return {
      inFlight: {
        tasks: next.count,
        queued: nextQueued,
        kinds: [...next.kinds],
        ...(next.drainableMonitors !== undefined && next.drainableMonitors > 0
          ? { drainableMonitors: next.drainableMonitors }
          : {}),
      },
    }
  })
}

// ---------------------------------------------------------------------------
// Terminal / settle helpers (densable cF / bh / retireIfSettled)
// ---------------------------------------------------------------------------

export function isTerminalState(state: BgJobState): boolean {
  return (
    state.state === 'done' ||
    state.state === 'failed' ||
    state.state === 'stopped'
  )
}

/**
 * densable bh(e) = cF(e.state) && e.tempo !== "active"
 * Terminal session states that are not actively streaming.
 */
export function isBhSettled(state: BgJobState): boolean {
  return isTerminalState(state) && state.tempo !== 'active'
}

/** densable sS — exec template with empty respawnFlags. */
export function isExecJob(
  state: Pick<BgJobState, 'template' | 'respawnFlags'>,
): boolean {
  return state.template === 'exec' && state.respawnFlags.length === 0
}

/** densable yIe — blocked and not exec. */
export function isBlockedNonExec(state: BgJobState): boolean {
  return state.state === 'blocked' && !isExecJob(state)
}

/** densable H1t @182995128 */
export const DEAD_EPOCH_STALE_MS = 172_800_000

/** densable mcr @182995142 */
export const DEAD_EPOCH_DETAIL = 'ended while the background service was off'

export type ReapResumable = 'auto-resume' | 'wake-only'

export type ReapedJobSettlePlan =
  | { verdict: 'none' }
  | { verdict: 'dead-epoch' | 'settled'; next: BgJobState }

/**
 * densable 2.1.248 #17 uae @182998858 — plan the reap write.
 * Stale auto-resume failed non-exec → stopped + deadEpochReapedAt + mcr.
 */
export function planReapedJobSettle(
  current: BgJobState,
  outcomeState: string,
  outcomeDetail: string,
  opts: { resumable?: ReapResumable } | undefined,
  nowMs: number,
): ReapedJobSettlePlan {
  if (
    isBhSettled(current) ||
    (outcomeState === 'failed' && isBlockedNonExec(current))
  ) {
    return { verdict: 'none' }
  }
  const nowIso = new Date(nowMs).toISOString()
  const stale =
    opts?.resumable === 'auto-resume' &&
    outcomeState === 'failed' &&
    !isExecJob(current) &&
    nowMs - Date.parse(current.updatedAt) > DEAD_EPOCH_STALE_MS
  const next: BgJobState = {
    ...current,
    state: stale
      ? 'stopped'
      : outcomeState === 'crashed'
        ? 'failed'
        : (outcomeState as BgJobState['state']),
    detail: stale
      ? DEAD_EPOCH_DETAIL
      : outcomeState === 'stopped'
        ? 'stopped'
        : outcomeState === 'failed'
          ? (current.detail || outcomeDetail).replace(/; respawning$/, '')
          : outcomeDetail,
    tempo: 'idle',
    inFlight: undefined,
    needs: undefined,
    updatedAt: nowIso,
    firstTerminalAt:
      current.firstTerminalAt ?? (stale ? current.updatedAt : nowIso),
    ...(opts?.resumable === 'auto-resume' && outcomeState === 'failed'
      ? stale
        ? { deadEpochReapedAt: nowIso }
        : { reapedMidWorkAt: current.updatedAt }
      : {}),
    ...(opts?.resumable === 'wake-only' && outcomeState === 'failed'
      ? { reapedUnsettledAt: nowIso }
      : {}),
  }
  return { verdict: stale ? 'dead-epoch' : 'settled', next }
}

/**
 * densable uae — read job, plan, write. Returns none|dead-epoch|settled.
 */
export function applyReapedJobSettle(
  short: string,
  outcomeState: string,
  outcomeDetail: string,
  opts?: { resumable?: ReapResumable; nowMs?: number },
): ReapedJobSettlePlan['verdict'] {
  const current = readBgJobState(short)
  if (!current) return 'none'
  const plan = planReapedJobSettle(
    current,
    outcomeState,
    outcomeDetail,
    opts,
    opts?.nowMs ?? Date.now(),
  )
  if (plan.verdict === 'none') return 'none'
  writeBgJobState(short, plan.next)
  return plan.verdict
}

/** densable YP — empty interactive bg waiting for first prompt. */
export const EMPTY_PROMPT_NEEDS = 'send a prompt to start'

/**
 * densable L4d — inFlight kinds that do not block retire when session is
 * otherwise bh-settled (detritus-only background noise).
 */
export const RETIRE_DETRITUS_KINDS = [
  'local_bash',
  'in_process_teammate',
  'dream',
  'auto_mode_scan',
] as const

/**
 * densable retireIfSettled settle predicate (non-exec path):
 *   bh(n) || tempo==="idle" || (state==="blocked" && tempo==="blocked") ||
 *   interactiveLineage empty-prompt special
 *
 * #27: idle/blocked non-exec workers must be reclaimable — terminal-only
 * settle left ←/`/background` park sessions holding daemon+worker forever.
 */
export function isEligibleForRetire(
  state: BgJobState,
  opts: {
    launchMode: 'prompt' | 'resume' | 'exec'
    workerCliVersion?: string
    hostCliVersion?: string
  },
): boolean {
  if (isBhSettled(state)) return true
  if (opts.launchMode === 'exec') return false
  if (state.tempo === 'idle') return true
  if (state.state === 'blocked' && state.tempo === 'blocked') return true
  // densable i: same VERSION + working/blocked + needs===YP + interactiveLineage
  if (
    opts.workerCliVersion !== undefined &&
    opts.hostCliVersion !== undefined &&
    opts.workerCliVersion === opts.hostCliVersion &&
    state.state === 'working' &&
    state.tempo === 'blocked' &&
    state.needs === EMPTY_PROMPT_NEEDS &&
    state.interactiveLineage === true
  ) {
    return true
  }
  return false
}

/**
 * densable inflight gate with detritus exception:
 * queued always blocks; tasks block unless bh-settled and every kind ∈ L4d.
 */
export function hasBlockingInFlight(state: BgJobState): boolean {
  const kinds = state.inFlight?.kinds ?? []
  const detritusOnly =
    isBhSettled(state) &&
    kinds.length > 0 &&
    kinds.every(k => (RETIRE_DETRITUS_KINDS as readonly string[]).includes(k))
  if ((state.inFlight?.queued ?? 0) > 0) return true
  if ((state.inFlight?.tasks ?? 0) > 0 && !detritusOnly) return true
  if (kinds.includes('session_cron')) return true
  return false
}

// ---------------------------------------------------------------------------
// List all jobs
// ---------------------------------------------------------------------------

const TRANSIENT_FS_READ_ERRORS = new Set([
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'EAGAIN',
  'EINTR',
])

/** densable `nU` — transient fs read error (EMFILE/ENFILE/EBUSY/EAGAIN/EINTR) */
export function isTransientFsReadError(err: unknown): boolean {
  const code =
    err !== null && typeof err === 'object' && 'code' in err
      ? String((err as { code: unknown }).code)
      : undefined
  if (code === undefined) return false
  return (
    TRANSIENT_FS_READ_ERRORS.has(code) ||
    (code === 'EPERM' && process.platform === 'win32')
  )
}

export async function listAllJobs(opts?: {
  onTransientReadError?: () => void
}): Promise<Array<{ short: string; state: BgJobState }>> {
  const baseDir = getJobsBaseDir()
  let dirs: string[]
  try {
    dirs = await readdir(baseDir)
  } catch (err) {
    if (isTransientFsReadError(err)) {
      opts?.onTransientReadError?.()
    }
    return []
  }

  const results: Array<{ short: string; state: BgJobState }> = []
  for (const short of dirs) {
    if (short.startsWith('.')) continue
    const stateFile = join(baseDir, short, 'state.json')
    try {
      const raw = await readFile(stateFile, 'utf-8')
      const state = jsonParse(raw) as BgJobState
      // If detail is empty, try to read last assistant message from transcript
      if (!state.detail && state.sessionId) {
        const detail = await readLastAssistantLine(state.sessionId, state.cwd)
        if (detail) state.detail = detail
      }
      results.push({ short, state })
    } catch {
      // Corrupt or missing state file — skip
    }
  }
  return results
}

/**
 * Read the last assistant text line from a session's transcript file.
 * Used to populate detail when the classifier hasn't written it yet.
 */
async function readLastAssistantLine(
  sessionId: string,
  cwd: string,
): Promise<string | undefined> {
  try {
    const { getClaudeConfigHomeDir } = await import('../utils/envUtils.js')
    const { readdirSync, statSync } = await import('fs')
    const projectsDir = join(getClaudeConfigHomeDir(), 'projects')
    // Find the transcript file — it's at ~/.claude/projects/<project-hash>/<sessionId>.jsonl
    let transcriptPath: string | undefined
    try {
      const projectDirs = readdirSync(projectsDir)
      for (const pd of projectDirs) {
        const candidate = join(projectsDir, pd, `${sessionId}.jsonl`)
        try {
          // densable 2.1.214 #30: only regular files (skip *.jsonl dirs)
          if (statSync(candidate).isFile()) {
            transcriptPath = candidate
            break
          }
        } catch {}
      }
    } catch {}
    if (!transcriptPath) return undefined

    // Read last 8KB of the file to find the last assistant message
    const fs = await import('fs')
    const fd = fs.openSync(transcriptPath, 'r')
    let buf: Buffer
    try {
      const st = fs.fstatSync(fd)
      const readSize = Math.min(8192, st.size)
      buf = Buffer.alloc(readSize)
      fs.readSync(fd, buf, 0, readSize, Math.max(0, st.size - readSize))
    } finally {
      fs.closeSync(fd)
    }

    const lines = buf
      .toString('utf-8')
      .split('\n')
      .filter(l => l.trim())
    // Find last assistant message with text content
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const msg = jsonParse(lines[i]!) as Record<string, unknown>
        if (msg.type !== 'assistant') continue
        const content = (msg.message as Record<string, unknown>)?.content
        if (!Array.isArray(content)) continue
        for (let j = content.length - 1; j >= 0; j--) {
          const block = content[j] as Record<string, unknown>
          if (block.type === 'text' && typeof block.text === 'string') {
            const textLines = (block.text as string)
              .split('\n')
              .filter((l: string) => l.trim())
            if (textLines.length > 0) {
              return textLines[textLines.length - 1]!.slice(0, 120)
            }
          }
        }
      } catch {
        // Skip malformed or truncated JSONL tail line
      }
    }
  } catch {
    // Transcript file missing or unreadable — omit last-line preview
  }
  return undefined
}

/**
 * Remove a job directory entirely.
 */
export async function removeJob(short: string): Promise<void> {
  const dir = getJobDirPath(short)
  await rm(dir, { recursive: true, force: true })
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createInitialJobState(opts: {
  intent: string
  name?: string
  nameSource?: 'user' | 'auto' | 'collision'
  sessionId: string
  cwd: string
  template?: string
  agent?: string
  respawnFlags?: string[]
  short?: string
  detail?: string
  color?: string
  /** Resume/fork source transcript (left-arrow / exit handoff). */
  resumeSessionId?: string
  /** Worktree isolation (official hcn/A8q / densable keepParent). */
  bgIsolation?: 'none' | 'worktree' | 'default'
  originCwd?: string
  worktreePath?: string
  worktreeBranch?: string
  worktreeHookBased?: boolean
  bridgeSessionId?: string
  bridgeOutboundOnly?: boolean
  bridgeSessionSeq?: number
  bridgeSessionGroupingId?: string
  bridgeOwnerAccountUuid?: string
  bridgeOwnerOrganizationUuid?: string
  bridgeNoHistoryBackfill?: boolean
  /** Official hcn/aAf session permission allow/deny rules. */
  sessionPermissionRules?: { allow: string[]; deny: string[] }
  /** Official hcn memoryToggledOff when auto-memory is off. */
  memoryToggledOff?: boolean
  /** densable keepParent live-parent fields (D$t). */
  forkSourceAlive?: boolean
  forkBoundaryAt?: string
  forkSessionId?: string
  forkParentSessionId?: string
}): BgJobState {
  const now = new Date().toISOString()
  // Official A8q/tHH: empty intent+detail → idle blocked needs prompt.
  const empty = opts.intent === '' && !opts.detail
  return {
    state: empty ? 'working' : 'starting',
    detail:
      opts.detail ?? (empty ? '(idle \u2014 send a prompt to start)' : ''),
    tempo: empty ? 'blocked' : 'active',
    intent: opts.intent,
    name: opts.name,
    nameSource: opts.nameSource,
    sessionId: opts.sessionId,
    resumeSessionId: opts.resumeSessionId,
    daemonShort: opts.short,
    cwd: opts.cwd,
    template: opts.agent ?? opts.template ?? 'bg',
    agent: opts.agent,
    color: opts.color,
    createdAt: now,
    updatedAt: now,
    firstTerminalAt: null,
    output: null,
    children: null,
    respawnFlags: opts.respawnFlags ?? [],
    needs: empty ? 'send a prompt to start' : undefined,
    backend: 'daemon',
    cliVersion: MACRO.VERSION,
    bgIsolation: opts.bgIsolation,
    originCwd: opts.originCwd,
    worktreePath: opts.worktreePath,
    worktreeBranch: opts.worktreeBranch,
    worktreeHookBased: opts.worktreeHookBased,
    bridgeSessionId: opts.bridgeSessionId,
    bridgeOutboundOnly: opts.bridgeOutboundOnly,
    bridgeSessionSeq: opts.bridgeSessionSeq,
    bridgeSessionGroupingId: opts.bridgeSessionGroupingId,
    bridgeOwnerAccountUuid: opts.bridgeOwnerAccountUuid,
    bridgeOwnerOrganizationUuid: opts.bridgeOwnerOrganizationUuid,
    bridgeNoHistoryBackfill: opts.bridgeNoHistoryBackfill,
    sessionPermissionRules: opts.sessionPermissionRules,
    memoryToggledOff: opts.memoryToggledOff,
    forkSourceAlive: opts.forkSourceAlive,
    forkBoundaryAt: opts.forkBoundaryAt,
    forkSessionId: opts.forkSessionId,
    forkParentSessionId: opts.forkParentSessionId,
  }
}

/**
 * Official A8q / hcn — write job dir + state.json for left-arrow open before spawn.
 * densable keepParent /fork also uses this with forkSourceAlive + snapshot resume.
 * Returns short + jobDir for CLAUDE_AGENTS_SELECT / FleetView origin.
 */
export function writeA8qJobState(opts: {
  sessionId: string
  cwd: string
  intent: string
  name?: string
  nameSource?: 'user' | 'auto' | 'collision'
  detail?: string
  color?: string
  resumeSessionId?: string
  worktree?: {
    path: string
    branch?: string
    hookBased?: boolean
    originCwd?: string
  }
  /**
   * densable keepParent: `default` (parent keeps worktree).
   * When omitted: `worktree` if worktree meta present, else `none`.
   */
  bgIsolation?: 'none' | 'worktree' | 'default'
  bridgeSessionId?: string
  bridgeOutboundOnly?: boolean
  bridgeSessionSeq?: number
  /** densable bridgeSessionGroupingId for rit GROUPING on respawn. */
  bridgeSessionGroupingId?: string
  /** densable bridgeOwnerAccountUuid for EAt OWNER_ACCT on respawn. */
  bridgeOwnerAccountUuid?: string
  bridgeOwnerOrganizationUuid?: string
  /** densable bridgeNoHistoryBackfill for EAt NO_BACKFILL (2.1.228 #5). */
  bridgeNoHistoryBackfill?: boolean
  /** Official aAf → hcn sessionPermissionRules. */
  sessionPermissionRules?: { allow: string[]; deny: string[] }
  /** Official aAf → hcn memoryToggledOff. */
  memoryToggledOff?: boolean
  /** densable keepParent live-parent protection fields. */
  forkSourceAlive?: boolean
  forkBoundaryAt?: string
  forkSessionId?: string
  forkParentSessionId?: string
}): { short: string; jobDir: string } {
  const short = opts.sessionId.slice(0, 8)
  const jobDir = getJobDirPath(short)
  const bgIsolation = opts.bgIsolation ?? (opts.worktree ? 'worktree' : 'none')
  const state = createInitialJobState({
    intent: opts.intent,
    name: opts.name,
    nameSource: opts.nameSource,
    sessionId: opts.sessionId,
    cwd: opts.cwd,
    detail: opts.detail,
    color: opts.color,
    short,
    template: 'bg',
    resumeSessionId: opts.resumeSessionId,
    bgIsolation,
    originCwd: opts.worktree?.originCwd,
    worktreePath: opts.worktree?.path,
    worktreeBranch: opts.worktree?.branch,
    worktreeHookBased: opts.worktree?.hookBased,
    bridgeSessionId: opts.bridgeSessionId,
    bridgeOutboundOnly: opts.bridgeOutboundOnly,
    bridgeSessionSeq: opts.bridgeSessionSeq,
    bridgeSessionGroupingId: opts.bridgeSessionGroupingId,
    bridgeOwnerAccountUuid: opts.bridgeOwnerAccountUuid,
    bridgeOwnerOrganizationUuid: opts.bridgeOwnerOrganizationUuid,
    bridgeNoHistoryBackfill: opts.bridgeNoHistoryBackfill,
    sessionPermissionRules: opts.sessionPermissionRules,
    memoryToggledOff: opts.memoryToggledOff,
    forkSourceAlive: opts.forkSourceAlive,
    forkBoundaryAt: opts.forkBoundaryAt,
    forkSessionId: opts.forkSessionId,
    forkParentSessionId: opts.forkParentSessionId,
  })
  writeBgJobState(short, state)
  return { short, jobDir }
}

/**
 * Official 2.1.325 `CLASSIFIER_HAND_OFF_ADDENDUM` (#1325) — distinguishes
 * "handed over for the user's own merge or review" (done) from tails that
 * still await a user answer, go-ahead, or follow-up agent work (blocked).
 */
export const CLASSIFIER_HAND_OFF_ADDENDUM = `HANDED OVER FOR THE USER'S OWN MERGE OR REVIEW

One exception to the user-addressed gate above; every other tail is judged exactly as before. When a PR, branch or release is finished and the tail only says that the next step is the user's own ("ready for you to merge", "waiting on you to merge", "awaiting your merge", "needs your review", "merging is your call", "over to you"), no reply would set the agent going again: that is "done", with the step in output.result and no needs. So is a later report that nothing has changed on it.

Not an exception, so still judged as above: the tail asks the user a question, or for a go-ahead, choice, value or access; the step is one the work needs before it is complete ("run the backfill", "grant push access", "review the plan before I build it"); or the agent says what it will do or check afterwards.

"Nothing new on PR #212: it is still green, approved and free of conflicts, waiting on you to merge. Check-ins have stopped; a message from you will bring me back."
\u2192 {"state":"done","detail":"PR #212 green and approved; ready to merge","tempo":"idle","output":{"result":"PR #212 is green, approved and conflict-free; merge it when ready"}}
  (finished, and the merge is the user's own step \u2192 done)

"PR #212 is green and approved. Want me to merge it, or will you?"
\u2192 {"state":"blocked","detail":"PR #212 green and approved; awaiting who merges","tempo":"blocked","needs":"want me to merge it, or will you?","output":{}}
  (a question to the user \u2192 blocked, as above)

"PR #212 is waiting on you to merge. Once it is in, tell me and I will rebase #213 onto it."
\u2192 {"state":"blocked","detail":"PR #212 awaits merge; #213 rebase follows","tempo":"blocked","needs":"merge PR #212 and tell me","output":{}}
  (the agent has more to do once the user acts \u2192 blocked, as above)

"Nothing new on PR #212: still green, approved and ready for you to merge. The two decisions from my last message are still open."
\u2192 {"state":"blocked","detail":"PR #212 ready to merge; two decisions open","tempo":"blocked","needs":"the two decisions from the last message","output":{}}
  (an earlier question still waits for an answer \u2192 blocked, as above)`

const HAND_OFF_MERGE_OR_REVIEW_RE =
  /\b(?:ready for (?:you to|your) (?:merge|review)|waiting on you to (?:merge|review)|awaiting your (?:merge|review)|needs your (?:review|merge)|merging is your call|over to you)\b/i

const HAND_OFF_CONTINUES_OR_ASKS_RE =
  /\?|\b(?:once it is|tell me and i will|afterwards|still open|before i build|run the backfill|grant push access|want me to)\b/i

/**
 * Classify a tail containing "waiting on you" / merge-or-review hand-off copy.
 * Returns `'done'` only when the next step is purely the user's own merge or
 * review with no open questions or promised follow-up work; otherwise `'blocked'`
 * when user-addressed, or `null` when no hand-off/waiting phrase is present.
 */
export function classifyWaitingOnYouContext(
  text: string | undefined,
): 'done' | 'blocked' | null {
  if (!text) return null
  const hasHandOff = HAND_OFF_MERGE_OR_REVIEW_RE.test(text)
  const hasWaitingOnYou = /\bwaiting on you\b/i.test(text)
  if (!hasHandOff && !hasWaitingOnYou) return null
  if (HAND_OFF_CONTINUES_OR_ASKS_RE.test(text)) return 'blocked'
  return hasHandOff ? 'done' : 'blocked'
}

export function isHandedOverForUserMergeOrReview(
  text: string | undefined,
): boolean {
  return classifyWaitingOnYouContext(text) === 'done'
}

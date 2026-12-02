import { randomBytes } from 'crypto'
import { constants as fsConstants } from 'fs'
import { lstat, open, realpath, unlink } from 'fs/promises'
import { join } from 'path'
import { logEvent } from 'src/services/analytics/index.js'
import { logForDebugging } from '../debug.js'
import { errorMessage, getErrnoCode, isENOENT } from '../errors.js'
import { execFileNoThrowWithCwd } from '../execFileNoThrow.js'
import {
  getCommonDir,
  isSafeRefName,
  resolveGitDir,
  resolveRef,
} from '../git/gitFilesystem.js'
import {
  findCanonicalGitRoot,
  findGitRoot,
  getDefaultBranchForDir,
  gitExe,
} from '../git.js'
import {
  buildProcessStartIdentityFields,
  isProcessGone,
  isProcessRunning,
  isSameProcess,
  ownProcStartAsync,
  processLstartMatches,
  provenSameProcessAsync,
} from '../genericProcessUtils.js'
import { sleep } from '../sleep.js'
import {
  CLAUDE_WORKTREE_LOCK_REASON,
  ENABLED_WORKTREE_CONFIG_KEY,
  type PorcelainWorktree,
  STALE_LOCK_RELEASE_CAP,
  deleteHostOwnedWorktreeLockToken,
  getActiveWorktreeHost,
  getCurrentWorktreeSession,
  getHostOwnedWorktreeLockToken,
  getWorktreeHostLockId,
  gitWorktreeEnv,
  setHostOwnedWorktreeLockToken,
} from './constantsAndState.js'
import {
  isRefusedWorktreeSweepPath,
  isWorktreePathRemovable,
  worktreePathIdentityKey,
} from './pathAndSymlinkSafety.js'
import {
  isUpstreamGoneWithNoUniqueCommits,
  listPorcelainWorktrees,
  porcelainLockReason,
  resolveOriginHeadRef,
  resolveWorktreeGitAdminDir,
  unlinkDanglingWorktreeGitPointer,
  writeWorktreeBaseline,
} from './gitRefsAndInspection.js'

type InProcessWorktreeLockEntry = {
  ownerToken: string
  host: object
  worktreeKey: string
  kind: 'session' | 'agent'
}

const activeInProcessLocks = new Map<string, InProcessWorktreeLockEntry>()
const inProcessLockOpTails = new Map<string, Promise<void>>()

const LOCK_OP_GUARD_FILE = 'claude-lock-op.lock'
const LOCK_OP_GUARD_TIMEOUT_MS = 5_000
const LOCK_OP_GUARD_MIN_RETRY_MS = 25
const LOCK_OP_GUARD_MAX_RETRY_MS = 120
const LOCK_OP_GUARD_STALE_MS = 10_000

class WorktreeLockGuardError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorktreeLockGuardError'
  }
}

type LockOpGuardPayload = {
  pid?: number
  procStart?: string
}

function parseLockOpGuardPayload(raw: string): LockOpGuardPayload {
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed = JSON.parse(trimmed) as {
      pid?: unknown
      procStart?: unknown
    }
    if (parsed && typeof parsed === 'object') {
      return {
        ...(typeof parsed.pid === 'number' &&
        Number.isInteger(parsed.pid) &&
        parsed.pid > 0
          ? { pid: parsed.pid }
          : {}),
        ...(typeof parsed.procStart === 'string' && parsed.procStart.length > 0
          ? { procStart: parsed.procStart }
          : {}),
      }
    }
  } catch {
    const num = Number(trimmed)
    if (Number.isInteger(num) && num > 0) {
      return { pid: num }
    }
  }
  return {}
}

async function tryReapStaleLockOpGuard(
  candidateGuard: string,
): Promise<boolean> {
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0
  let fh: Awaited<ReturnType<typeof open>> | null = null
  let ino: number | bigint
  let mtimeMs: number
  let raw = ''
  try {
    fh = await open(candidateGuard, fsConstants.O_RDONLY | noFollowFlag)
    const st = await fh.stat()
    if (!st.isFile()) return false
    ino = st.ino
    mtimeMs = st.mtimeMs
    raw = await fh.readFile({ encoding: 'utf8' })
  } catch {
    return false
  } finally {
    await fh?.close().catch(() => {})
  }

  const ageMs = Date.now() - mtimeMs
  const { pid, procStart } = parseLockOpGuardPayload(raw)
  let isStale = false
  if (pid !== undefined) {
    if (pid !== process.pid) {
      if (isProcessGone(pid)) {
        isStale = true
      } else if (
        procStart !== undefined &&
        (await provenSameProcessAsync(pid, procStart)) === false
      ) {
        isStale = true
      } else if (ageMs > LOCK_OP_GUARD_STALE_MS) {
        const stillSameLive =
          isProcessRunning(pid) &&
          (procStart === undefined ||
            (await processLstartMatches(pid, procStart)))
        if (!stillSameLive) {
          isStale = true
        }
      }
    }
  } else if (ageMs > LOCK_OP_GUARD_STALE_MS) {
    isStale = true
  }

  if (!isStale) return false

  // Verify the guard file's inode & mtime did not change before unlinking so
  // racing reapers cannot delete a freshly-created guard owned by a 3rd process.
  const beforeUnlink = await lstat(candidateGuard).catch(() => null)
  if (
    !beforeUnlink ||
    !beforeUnlink.isFile() ||
    beforeUnlink.ino !== ino ||
    beforeUnlink.mtimeMs !== mtimeMs
  ) {
    return false
  }
  await unlink(candidateGuard).catch(() => {})
  return true
}

type ParsedWorktreeLock = {
  pid: number
  procStart: string | undefined
  ownerToken: string | undefined
}

function parseWorktreeLock(
  lockReason: string | undefined,
): ParsedWorktreeLock | null {
  if (lockReason === undefined || lockReason.length > 512) return null
  const match = lockReason.match(CLAUDE_WORKTREE_LOCK_REASON)
  if (!match) return null
  return {
    pid: Number(match[1]),
    procStart: match[2],
    ownerToken: match[3],
  }
}

function unregisterInProcessLockToken(ownerToken: string | undefined): void {
  if (!ownerToken) return
  const entry = activeInProcessLocks.get(ownerToken)
  if (entry) {
    activeInProcessLocks.delete(ownerToken)
    if (entry.host === getActiveWorktreeHost()) {
      deleteHostOwnedWorktreeLockToken(entry.worktreeKey, ownerToken)
    }
  }
}

async function resolveWorktreeIdentityKey(
  worktreePath: string,
): Promise<string> {
  return worktreePathIdentityKey(
    await realpath(worktreePath).catch(() => worktreePath),
  )
}

async function readAdminDirLockReason(
  adminDir: string | null,
): Promise<{ ok: true; reason: string | undefined } | { ok: false }> {
  if (!adminDir) return { ok: false }
  const lockedFile = join(adminDir, 'locked')
  const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0
  let fh: Awaited<ReturnType<typeof open>> | null = null
  try {
    fh = await open(lockedFile, fsConstants.O_RDONLY | noFollowFlag)
    const st = await fh.stat()
    if (!st.isFile()) return { ok: false }
    const content = await fh.readFile({ encoding: 'utf8' })
    return { ok: true, reason: content.trim() }
  } catch (err) {
    if (isENOENT(err)) return { ok: true, reason: undefined }
    return { ok: false }
  } finally {
    await fh?.close().catch(() => {})
  }
}

async function readCurrentWorktreeLockReason(
  worktreePath: string,
  gitRoot: string,
  adminDir: string | null,
): Promise<string | undefined> {
  const direct = await readAdminDirLockReason(adminDir)
  if (direct.ok) {
    return direct.reason
  }
  return porcelainLockReason(worktreePath, gitRoot)
}

/**
 * Serialize lock inspection + unlock/re-lock operations per worktree across
 * both in-process hosts/tasks and concurrent processes via an exclusive
 * `O_CREAT|O_EXCL` advisory guard file inside the worktree's git admin dir.
 * Fails closed (`WorktreeLockGuardError`) when the guard cannot be acquired
 * within the retry window so callers never run unlocked concurrently.
 */
async function withWorktreeLockOp<T>(
  worktreePath: string,
  fn: (ctx: { worktreeKey: string; adminDir: string | null }) => Promise<T>,
  opts?: { guardTimeoutMs?: number },
): Promise<T> {
  const worktreeKey = await resolveWorktreeIdentityKey(worktreePath)
  const prev = inProcessLockOpTails.get(worktreeKey) ?? Promise.resolve()
  let releaseInProcess!: () => void
  const next = new Promise<void>(resolve => {
    releaseInProcess = resolve
  })
  inProcessLockOpTails.set(worktreeKey, next)
  await prev
  let guardPath: string | null = null
  let guardIno: number | bigint | undefined
  try {
    const adminDir = await resolveWorktreeGitAdminDir(worktreePath)
    if (adminDir) {
      const candidateGuard = join(adminDir, LOCK_OP_GUARD_FILE)
      const noFollowFlag = fsConstants.O_NOFOLLOW ?? 0
      const timeoutMs = opts?.guardTimeoutMs ?? LOCK_OP_GUARD_TIMEOUT_MS
      const deadline = Date.now() + timeoutMs
      const ownProcStart = buildProcessStartIdentityFields(
        await ownProcStartAsync(),
      ).procStart
      const payload = JSON.stringify({
        pid: process.pid,
        ...(ownProcStart ? { procStart: ownProcStart } : {}),
      })
      let attempt = 0
      for (;;) {
        try {
          const fh = await open(
            candidateGuard,
            fsConstants.O_CREAT |
              fsConstants.O_EXCL |
              fsConstants.O_WRONLY |
              noFollowFlag,
            0o600,
          )
          try {
            const st = await fh.stat()
            guardIno = st.ino
            await fh.writeFile(`${payload}\n`, 'utf8')
          } finally {
            await fh.close().catch(() => {})
          }
          guardPath = candidateGuard
          break
        } catch (err) {
          const code = getErrnoCode(err)
          if (code === 'ENOENT' || code === 'ENOTDIR') {
            // Admin directory vanished concurrently; proceed without guard so
            // caller sees the missing worktree/admin dir cleanly.
            break
          }
          if (code !== 'EEXIST') {
            throw new WorktreeLockGuardError(
              `failed to acquire worktree lock guard ${candidateGuard}: ${errorMessage(err)}`,
            )
          }
          const reaped = await tryReapStaleLockOpGuard(candidateGuard)
          if (reaped) {
            continue
          }
          const remaining = deadline - Date.now()
          if (remaining <= 0) {
            throw new WorktreeLockGuardError(
              `timed out waiting for worktree lock guard ${candidateGuard}`,
            )
          }
          const baseDelay = Math.min(
            LOCK_OP_GUARD_MAX_RETRY_MS,
            LOCK_OP_GUARD_MIN_RETRY_MS + attempt * 10,
          )
          const jitter = Math.floor(Math.random() * 25)
          await sleep(Math.min(remaining, baseDelay + jitter))
          attempt++
        }
      }
    }
    return await fn({ worktreeKey, adminDir })
  } finally {
    if (guardPath) {
      const cur = await lstat(guardPath).catch(() => null)
      if (
        cur &&
        cur.isFile() &&
        (guardIno === undefined || cur.ino === guardIno)
      ) {
        await unlink(guardPath).catch(() => {})
      }
    }
    releaseInProcess()
    if (inProcessLockOpTails.get(worktreeKey) === next) {
      inProcessLockOpTails.delete(worktreeKey)
    }
  }
}

function isSameProcessForeignOwner(
  ownerToken: string | undefined,
  opts?: { expectedOwnerToken?: string; allowSameHostAgent?: boolean },
): boolean {
  if (ownerToken === undefined) {
    return false
  }
  const active = activeInProcessLocks.get(ownerToken)
  if (active) {
    if (opts?.expectedOwnerToken !== undefined) {
      return ownerToken !== opts.expectedOwnerToken
    }
    if (active.host !== getActiveWorktreeHost()) {
      return true
    }
    if (!opts?.allowSameHostAgent && active.kind === 'agent') {
      return true
    }
    return false
  }
  if (opts?.expectedOwnerToken !== undefined) {
    return ownerToken !== opts.expectedOwnerToken
  }
  return false
}

/**
 * densable Tjr — lock belongs to some other live process, or to another live
 * host / concurrent owner in this same process. Honors the `start` token to
 * defeat PID reuse and the `owner` token to prevent same-process collisions.
 */
function isForeignLiveWorktreeLock(
  lockReason: string,
  opts?: { expectedOwnerToken?: string; allowSameHostAgent?: boolean },
): boolean {
  const parsed = parseWorktreeLock(lockReason)
  if (!parsed) return false
  if (parsed.pid === process.pid) {
    if (
      parsed.procStart !== undefined &&
      !isSameProcess(process.pid, parsed.procStart)
    ) {
      return false
    }
    return isSameProcessForeignOwner(parsed.ownerToken, {
      expectedOwnerToken: opts?.expectedOwnerToken,
      allowSameHostAgent: opts?.allowSameHostAgent ?? false,
    })
  }
  if (!isProcessRunning(parsed.pid)) return false
  if (
    parsed.procStart !== undefined &&
    !isSameProcess(parsed.pid, parsed.procStart)
  ) {
    return false
  }
  return true
}

/**
 * densable WHt — foreign live lock whose start token still matches, OR a live
 * lock held by another host/agent owner in this same process.
 */
async function isForeignLiveWorktreeLockWithStart(
  lockReason: string | undefined,
  opts?: { expectedOwnerToken?: string; allowSameHostAgent?: boolean },
): Promise<boolean> {
  const parsed = parseWorktreeLock(lockReason)
  if (!parsed) return false
  if (parsed.pid === process.pid) {
    if (
      parsed.procStart !== undefined &&
      !(await processLstartMatches(process.pid, parsed.procStart))
    ) {
      return false
    }
    return isSameProcessForeignOwner(parsed.ownerToken, {
      expectedOwnerToken: opts?.expectedOwnerToken,
      allowSameHostAgent: opts?.allowSameHostAgent ?? false,
    })
  }
  return (
    isProcessRunning(parsed.pid) &&
    (await processLstartMatches(parsed.pid, parsed.procStart))
  )
}

/**
 * densable One — ok to remove: no lock, or our/dead `fH` lock.
 * Unknown lock reason → false (keep).
 * Defaults `allowSameHostAgent: false` so background sweeps never delete a
 * live same-host background agent's worktree; owning teardown passes
 * `expectedOwnerToken` (or explicit `allowSameHostAgent: true`).
 */
export function canReapDespiteLock(
  lockReason: string | undefined,
  opts?: { expectedOwnerToken?: string; allowSameHostAgent?: boolean },
): boolean {
  if (lockReason === undefined) return true
  if (!CLAUDE_WORKTREE_LOCK_REASON.test(lockReason)) return false
  return !isForeignLiveWorktreeLock(lockReason, {
    expectedOwnerToken: opts?.expectedOwnerToken,
    allowSameHostAgent: opts?.allowSameHostAgent ?? false,
  })
}

export async function canReapDespiteLockAsync(
  lockReason: string | undefined,
  opts?: { expectedOwnerToken?: string; allowSameHostAgent?: boolean },
): Promise<boolean> {
  if (lockReason === undefined) return true
  if (!CLAUDE_WORKTREE_LOCK_REASON.test(lockReason)) return false
  return !(await isForeignLiveWorktreeLockWithStart(lockReason, {
    expectedOwnerToken: opts?.expectedOwnerToken,
    allowSameHostAgent: opts?.allowSameHostAgent ?? false,
  }))
}

/** densable ajr — fH lock whose pid is gone (`$ee`) or whose start token proves PID reuse. */
async function isDeadClaudeWorktreeLockAsync(
  lockReason: string | undefined,
): Promise<boolean> {
  const parsed = parseWorktreeLock(lockReason)
  if (!parsed) return false
  if (isProcessGone(parsed.pid)) return true
  if (parsed.pid !== process.pid && parsed.procStart !== undefined) {
    const same = await provenSameProcessAsync(parsed.pid, parsed.procStart)
    if (same === false) return true
  }
  return false
}

/** densable ylu / claudeWorktreeLockPid — parse Claude lock pid from porcelain. */
export function parseClaudeWorktreeLockPid(
  lockReason: string | undefined,
): number | null {
  const match = lockReason?.match(CLAUDE_WORKTREE_LOCK_REASON)
  if (!match) return null
  return Number(match[1])
}

export function parseClaudeWorktreeLockOwner(
  lockReason: string | undefined,
): string | null {
  const match = lockReason?.match(CLAUDE_WORKTREE_LOCK_REASON)
  return match?.[3] ?? null
}

/** densable ylu — export-table alias of parseClaudeWorktreeLockPid. */
export const claudeWorktreeLockPid = parseClaudeWorktreeLockPid

/**
 * densable qHt @216890812 — git root for unlock/lock when leaving a session.
 * Official: `if (!sK(originalCwd)) return originalCwd; return d6(worktree) ?? bMs()`.
 */
export function resolveWorktreeLockGitRoot(
  originalCwd: string,
  worktreePath: string,
): string {
  if (
    findCanonicalGitRoot(originalCwd) === null &&
    findGitRoot(originalCwd) === null
  ) {
    return originalCwd
  }
  return (
    findCanonicalGitRoot(worktreePath) ??
    findGitRoot(worktreePath) ??
    originalCwd
  )
}

/**
 * densable Cjr @216881038 / lockAgentWorktree — `git worktree lock --reason`.
 * Returns true when this host/caller owns (or re-took) the lock; false → guest.
 */
export async function lockClaudeWorktree(
  worktreePath: string,
  gitRoot: string,
  name: string,
  kind: 'session' | 'agent',
  opts?: {
    onAcquired?: (ownerToken: string) => void
    guardTimeoutMs?: number
  },
): Promise<boolean> {
  try {
    // densable HF(await ZC()).procStart — only `.procStart` (not procStartFt).
    const procStart = buildProcessStartIdentityFields(
      await ownProcStartAsync(),
    ).procStart
    const ownerToken = `${getWorktreeHostLockId()}-${randomBytes(6).toString('hex')}`
    const baseReason = procStart
      ? `claude ${kind} ${name} (pid ${process.pid} start ${procStart})`
      : `claude ${kind} ${name} (pid ${process.pid})`
    const reason = `${baseReason.slice(0, -1)} owner ${ownerToken})`
    const currentHost = getActiveWorktreeHost()

    const tryLock = () =>
      execFileNoThrowWithCwd(
        gitExe(),
        ['worktree', 'lock', '--reason', reason, '--', worktreePath],
        { cwd: gitRoot, env: gitWorktreeEnv() },
      )

    const recordAcquired = async (worktreeKey: string): Promise<void> => {
      activeInProcessLocks.set(ownerToken, {
        ownerToken,
        host: currentHost,
        worktreeKey,
        kind,
      })
      if (kind === 'session') {
        setHostOwnedWorktreeLockToken(worktreeKey, ownerToken)
      }
      opts?.onAcquired?.(ownerToken)
    }

    return await withWorktreeLockOp(
      worktreePath,
      async ({ worktreeKey, adminDir }) => {
        const first = await tryLock()
        if (first.code === 0) {
          await recordAcquired(worktreeKey)
          return true
        }
        let existing: string | undefined
        try {
          existing = await readCurrentWorktreeLockReason(
            worktreePath,
            gitRoot,
            adminDir,
          )
        } catch (error) {
          logForDebugging(
            `[worktree] failed to lock ${kind} worktree ${worktreePath} and could not read the registry (${errorMessage(error)}); treating this session as a guest`,
          )
          return false
        }
        if (existing === undefined) {
          // Lock failed and porcelain shows no lock — do not claim ownership
          // (would unlock on exit via releaseOwnWorktreeLock / enteredExisting).
          logForDebugging(
            `[worktree] failed to lock ${kind} worktree ${worktreePath}: ${first.stderr.trim()}; treating this session as a guest`,
          )
          return false
        }
        if (
          !CLAUDE_WORKTREE_LOCK_REASON.test(existing) ||
          (await isForeignLiveWorktreeLockWithStart(existing, {
            allowSameHostAgent: false,
          }))
        ) {
          logForDebugging(
            `[worktree] ${worktreePath} is already locked (${existing || 'no reason'}); leaving the existing lock in place — this session is a guest, not the owner`,
          )
          return false
        }
        const parsedExisting = parseWorktreeLock(existing)
        if (parsedExisting && parsedExisting.pid === process.pid) {
          const sameProc =
            parsedExisting.procStart === undefined ||
            (await processLstartMatches(process.pid, parsedExisting.procStart))
          if (sameProc) {
            if (parsedExisting.ownerToken === undefined) {
              // Legacy same-process lock without owner token: only session re-entry
              // may treat it as already ours; concurrent agents remain guests.
              return kind === 'session'
            }
            const active = activeInProcessLocks.get(parsedExisting.ownerToken)
            if (
              active &&
              active.host === currentHost &&
              active.kind === 'session' &&
              kind === 'session' &&
              getHostOwnedWorktreeLockToken(worktreeKey) ===
                parsedExisting.ownerToken
            ) {
              opts?.onAcquired?.(parsedExisting.ownerToken)
              return true
            }
            // Active lock belongs to another host or another agent in this process.
            if (active) {
              logForDebugging(
                `[worktree] ${worktreePath} is already locked by another in-process owner (${existing}); leaving the existing lock in place — this session is a guest, not the owner`,
              )
              return false
            }
          }
        }
        // Existing lock is stale/dead — re-verify atomically before unlocking and re-locking.
        const latest = await readCurrentWorktreeLockReason(
          worktreePath,
          gitRoot,
          adminDir,
        )
        if (latest !== existing) {
          logForDebugging(
            `[worktree] lock on ${worktreePath} changed concurrently during stale-lock recovery; treating this session as a guest`,
          )
          return false
        }
        await unlockAgentWorktree(worktreePath, gitRoot)
        unregisterInProcessLockToken(parsedExisting?.ownerToken)
        const second = await tryLock()
        if (second.code !== 0) {
          logForDebugging(
            `[worktree] failed to re-lock ${kind} worktree ${worktreePath} after clearing a stale lock: ${second.stderr.trim()}; treating this session as a guest`,
          )
          return false
        }
        await recordAcquired(worktreeKey)
        return true
      },
      opts?.guardTimeoutMs !== undefined
        ? { guardTimeoutMs: opts.guardTimeoutMs }
        : undefined,
    )
  } catch (error) {
    logForDebugging(
      `[worktree] failed to lock ${kind} worktree ${worktreePath}: ${errorMessage(error)}; treating this session as a guest`,
    )
    return false
  }
}

/**
 * densable U @204223670 — porcelain lock belongs to this process (and this host
 * when an owner token is present).
 */
export async function worktreeLockNamesThisProcess(
  worktreePath: string,
  gitRoot: string,
): Promise<boolean> {
  try {
    const reason = await porcelainLockReason(worktreePath, gitRoot)
    if (parseClaudeWorktreeLockPid(reason) !== process.pid) {
      return false
    }
    const parsed = parseWorktreeLock(reason)
    if (!parsed) return false
    if (
      parsed.procStart !== undefined &&
      !(await processLstartMatches(process.pid, parsed.procStart))
    ) {
      return false
    }
    if (parsed.ownerToken !== undefined) {
      const active = activeInProcessLocks.get(parsed.ownerToken)
      if (active && active.host !== getActiveWorktreeHost()) {
        return false
      }
    }
    return true
  } catch {
    return false
  }
}

/**
 * Atomically verify lock ownership inside the per-worktree lock-op guard and
 * unlock only if the lock is absent or confirmed reapable / owned by caller.
 * Returns `true` if unlocked (or already unlocked), `false` if held by a
 * foreign live owner or unknown reason.
 */
export async function releaseWorktreeLockIfReapable(
  worktreePath: string,
  gitRoot: string,
  opts?: {
    expectedOwnerToken?: string
    requireDead?: boolean
    allowSameHostAgent?: boolean
    guardTimeoutMs?: number
  },
): Promise<{ unlocked: boolean; lockReason?: string; unreadable?: boolean }> {
  try {
    return await withWorktreeLockOp(
      worktreePath,
      async ({ worktreeKey, adminDir }) => {
        let reason: string | undefined
        try {
          reason = await readCurrentWorktreeLockReason(
            worktreePath,
            gitRoot,
            adminDir,
          )
        } catch {
          return { unlocked: false, unreadable: true }
        }
        if (reason === undefined) {
          deleteHostOwnedWorktreeLockToken(
            worktreeKey,
            opts?.expectedOwnerToken,
          )
          return { unlocked: true }
        }
        if (opts?.requireDead) {
          if (
            !(await isDeadClaudeWorktreeLockAsync(reason)) ||
            !(await canReapDespiteLockAsync(reason))
          ) {
            return { unlocked: false, lockReason: reason }
          }
        } else if (
          !(await canReapDespiteLockAsync(reason, {
            expectedOwnerToken: opts?.expectedOwnerToken,
            allowSameHostAgent: opts?.allowSameHostAgent ?? false,
          }))
        ) {
          return { unlocked: false, lockReason: reason }
        }
        await unlockAgentWorktree(worktreePath, gitRoot)
        const ownerToken = parseClaudeWorktreeLockOwner(reason) ?? undefined
        unregisterInProcessLockToken(ownerToken)
        deleteHostOwnedWorktreeLockToken(
          worktreeKey,
          opts?.expectedOwnerToken ?? ownerToken,
        )
        return { unlocked: true, lockReason: reason }
      },
      opts?.guardTimeoutMs !== undefined
        ? { guardTimeoutMs: opts.guardTimeoutMs }
        : undefined,
    )
  } catch (error) {
    if (error instanceof WorktreeLockGuardError) {
      logForDebugging(`[worktree] ${error.message}; leaving lock in place`, {
        level: 'warn',
      })
      return { unlocked: false, unreadable: true }
    }
    throw error
  }
}

/**
 * densable Ejr / releaseOwnWorktreeLock @216880667.
 * Unlock atomically when the lock is ours (matching owner token) or dead.
 */
export async function releaseOwnWorktreeLock(
  worktreePath: string,
  gitRoot: string,
  expectedOwnerToken?: string,
): Promise<void> {
  try {
    const worktreeKey = await resolveWorktreeIdentityKey(worktreePath)
    const token =
      expectedOwnerToken ?? getHostOwnedWorktreeLockToken(worktreeKey)
    const result = await releaseWorktreeLockIfReapable(worktreePath, gitRoot, {
      expectedOwnerToken: token,
    })
    if (result.unreadable) {
      logForDebugging(
        `[worktree] left the lock on ${worktreePath} — cannot read the worktree registry to verify ownership`,
      )
    }
  } catch (error) {
    logForDebugging(
      `[worktree] left the lock on ${worktreePath} — cannot read the worktree registry to verify ownership (${errorMessage(error)})`,
    )
  }
}

/** densable One / mayReleaseWorktreeLock — async check honoring start & owner tokens. */
export async function mayReleaseWorktreeLock(
  lockReason: string | undefined,
): Promise<boolean> {
  return canReapDespiteLockAsync(lockReason)
}

/** densable OI / unlockAgentWorktree. */
export async function unlockAgentWorktree(
  worktreePath: string,
  gitRoot: string,
): Promise<void> {
  const worktreeKey = await resolveWorktreeIdentityKey(worktreePath)
  const adminDir = await resolveWorktreeGitAdminDir(worktreePath).catch(
    () => null,
  )
  const before = await readAdminDirLockReason(adminDir).catch(() => ({
    ok: false as const,
  }))
  const res = await execFileNoThrowWithCwd(
    gitExe(),
    ['worktree', 'unlock', '--', worktreePath],
    {
      cwd: gitRoot,
      env: gitWorktreeEnv(),
    },
  )
  if (res.code === 0) {
    const beforeToken =
      before.ok && before.reason !== undefined
        ? (parseClaudeWorktreeLockOwner(before.reason) ?? undefined)
        : undefined
    if (beforeToken !== undefined) {
      unregisterInProcessLockToken(beforeToken)
    }
    for (const [token, entry] of [...activeInProcessLocks.entries()]) {
      if (entry.worktreeKey === worktreeKey) {
        unregisterInProcessLockToken(token)
      }
    }
  }
}

/**
 * densable BMs / releaseStaleClaudeWorktreeLocks @216908202.
 * blu starts with `await BMs(t)`.
 */
export async function releaseStaleClaudeWorktreeLocks(
  gitRoot: string,
): Promise<number> {
  const listed = await listPorcelainWorktrees(gitRoot).catch(
    (error: unknown) => {
      logForDebugging(
        `releaseStaleClaudeWorktreeLocks: skipped — cannot read the worktree registry for ${gitRoot} (${errorMessage(error)})`,
      )
      return [] as PorcelainWorktree[]
    },
  )
  const currentPath = getCurrentWorktreeSession()?.worktreePath
  const currentKey =
    currentPath === undefined
      ? undefined
      : worktreePathIdentityKey(
          await realpath(currentPath).catch(() => currentPath),
        )
  let attempted = 0
  for (const row of listed) {
    if (
      currentKey !== undefined &&
      worktreePathIdentityKey(row.worktreePath) === currentKey
    ) {
      continue
    }
    if (isRefusedWorktreeSweepPath(row.worktreePath)) continue
    if (!(await isDeadClaudeWorktreeLockAsync(row.lockReason))) continue
    const hasGit = await lstat(join(row.worktreePath, '.git')).then(
      () => true,
      () => false,
    )
    if (!hasGit) continue
    if (attempted >= STALE_LOCK_RELEASE_CAP) {
      logForDebugging(
        `releaseStaleClaudeWorktreeLocks: per-sweep cap of ${STALE_LOCK_RELEASE_CAP} reached for ${gitRoot}; remaining stale locks will be reconciled on later sweeps`,
      )
      break
    }
    let resolved: string
    try {
      resolved = await realpath(row.worktreePath)
    } catch {
      continue
    }
    if (isRefusedWorktreeSweepPath(resolved)) continue
    if (
      currentKey !== undefined &&
      worktreePathIdentityKey(resolved) === currentKey
    ) {
      continue
    }
    const released = await releaseWorktreeLockIfReapable(
      row.worktreePath,
      gitRoot,
      { requireDead: true },
    )
    if (released.unreadable) {
      logForDebugging(
        `releaseStaleClaudeWorktreeLocks: kept ${row.worktreePath} — cannot re-read the worktree registry at release time`,
      )
      continue
    }
    if (!released.unlocked || released.lockReason === undefined) {
      continue
    }
    attempted++
  }
  if (attempted > 0) {
    logForDebugging(
      `releaseStaleClaudeWorktreeLocks: attempted release of ${attempted} stale liveness lock(s) in ${gitRoot}`,
    )
    logEvent('tengu_worktree_stale_lock_released', { attempted })
  }
  return attempted
}

/**
 * densable Mne / restoreWorktreeConfigExtension @216904043.
 * blu: readdir fail → `return await Mne(t),0`; end → `return await Mne(t),a`.
 * W7 also calls Mne after remove / left_in_place.
 */
export async function restoreWorktreeConfigExtension(
  gitRoot: string,
): Promise<void> {
  try {
    const gitDir = await resolveGitDir(gitRoot)
    const common = gitDir ? ((await getCommonDir(gitDir)) ?? gitDir) : null
    if (!common) return
    const marker = await execFileNoThrowWithCwd(
      gitExe(),
      ['config', '--local', '--get', ENABLED_WORKTREE_CONFIG_KEY],
      { cwd: gitRoot, env: gitWorktreeEnv() },
    )
    if (marker.code !== 0) return
    try {
      if ((await lstat(join(common, 'config.worktree'))).size > 0) return
    } catch (error) {
      if (!isENOENT(error) && getErrnoCode(error) !== 'ENOTDIR') return
    }
    let remaining = 0
    for (const row of await listPorcelainWorktrees(gitRoot)) {
      if (isRefusedWorktreeSweepPath(row.worktreePath)) {
        remaining++
        continue
      }
      const missing = await lstat(row.worktreePath).then(
        () => false,
        (error: unknown) =>
          isENOENT(error) || getErrnoCode(error) === 'ENOTDIR',
      )
      if (missing && (await canReapDespiteLockAsync(row.lockReason))) continue
      remaining++
    }
    if (remaining > 1) return
    const unset = await execFileNoThrowWithCwd(
      gitExe(),
      ['config', '--local', '--unset-all', 'extensions.worktreeConfig'],
      { cwd: gitRoot, env: gitWorktreeEnv() },
    )
    if (unset.code !== 0 && unset.code !== 5) return
    await execFileNoThrowWithCwd(
      gitExe(),
      ['config', '--local', '--unset-all', ENABLED_WORKTREE_CONFIG_KEY],
      { cwd: gitRoot, env: gitWorktreeEnv() },
    )
    logForDebugging(
      `Restored extensions.worktreeConfig in ${gitRoot} after removing its last linked worktree`,
    )
  } catch (error) {
    logForDebugging(
      `Could not restore extensions.worktreeConfig for ${gitRoot}: ${errorMessage(error)}`,
      { level: 'warn' },
    )
  }
}

/**
 * densable xMs @216867314 — reset a resumed worktree to origin when
 * previous work is fully upstream. vjr after reset.
 */
export async function resetResumedWorktreeIfFullyUpstream(
  gitRoot: string,
  worktreePath: string,
  worktreeBranch: string,
  currentHead: string,
  baseline: string | null,
): Promise<string | null> {
  // Official 2.1.334 (#429): use `getDefaultBranchForDir(gitRoot)` instead of
  // `getDefaultBranch()` (which reads process.cwd()).
  const [defaultBranch, gitDir] = await Promise.all([
    getDefaultBranchForDir(gitRoot),
    resolveGitDir(gitRoot),
  ])
  const branch =
    defaultBranch && !defaultBranch.startsWith('-') ? defaultBranch : null
  const originSha =
    branch && gitDir
      ? await resolveRef(gitDir, `refs/remotes/origin/${branch}`)
      : null
  if (!originSha || originSha === currentHead) return null
  const symbolic = await execFileNoThrowWithCwd(
    gitExe(),
    ['symbolic-ref', '--short', '-q', 'HEAD'],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  if (symbolic.code !== 0 || symbolic.stdout.trim() !== worktreeBranch) {
    return null
  }
  const status = await execFileNoThrowWithCwd(
    gitExe(),
    ['--no-optional-locks', 'status', '--porcelain'],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  if (status.code !== 0 || status.stdout.trim().length > 0) return null
  if (baseline !== null && currentHead === baseline) {
    // Official 2.1.334 (#430 in `chunk-gd6s5pqh.js` @1410771): even when a
    // resumed worktree is unchanged (`HEAD === baseline`), never reset if no
    // other non-worktree branch or remote holds its starting commit (otherwise
    // an unpushed commit that only this worktree's branch still had is dropped).
    const otherRefCheck = await execFileNoThrowWithCwd(
      gitExe(),
      [
        'rev-list',
        '--max-count=1',
        'HEAD',
        '--not',
        '--exclude=worktree-*',
        '--branches',
        '--remotes',
        '--',
      ],
      { cwd: worktreePath, env: gitWorktreeEnv() },
    )
    if (otherRefCheck.code !== 0 || otherRefCheck.stdout.trim() !== '') {
      logForDebugging(
        `[worktree] fast-resume reset skipped for ${worktreePath}: no other branch has its starting commit (or git could not say)`,
      )
      return null
    }
  } else {
    const originHead = await resolveOriginHeadRef(gitRoot)
    if (
      originHead === null ||
      !(await isUpstreamGoneWithNoUniqueCommits(worktreePath, originHead))
    ) {
      return null
    }
  }
  try {
    if (
      await isForeignLiveWorktreeLockWithStart(
        await porcelainLockReason(worktreePath, gitRoot),
      )
    ) {
      return null
    }
  } catch {
    return null
  }
  if (!isSafeRefName(originSha)) return null
  const reset = await execFileNoThrowWithCwd(
    gitExe(),
    ['reset', '--hard', '--end-of-options', originSha],
    { cwd: worktreePath, env: gitWorktreeEnv() },
  )
  if (reset.code !== 0) return null
  await writeWorktreeBaseline(worktreePath, originSha)
  logForDebugging(
    `[worktree] reset resumed worktree ${worktreePath} to ${originSha} — its previous work was fully upstream`,
  )
  return originSha
}

/**
 * densable create-fail teardown: M4 → `worktree remove --force` [+ prune];
 * else EHt EINVAL/ENOENT → CHt `.git`. Sparse also runs Mne afterwards.
 */
export async function teardownFailedWorktreeCreate(
  worktreePath: string,
  repoRoot: string,
  opts?: { prune?: boolean; restoreConfig?: boolean },
): Promise<void> {
  if (await isWorktreePathRemovable(worktreePath)) {
    await execFileNoThrowWithCwd(
      gitExe(),
      ['worktree', 'remove', '--force', '--', worktreePath],
      { cwd: repoRoot, env: gitWorktreeEnv() },
    )
    if (opts?.prune) {
      await execFileNoThrowWithCwd(gitExe(), ['worktree', 'prune'], {
        cwd: repoRoot,
        env: gitWorktreeEnv(),
      })
    }
  } else {
    await unlinkDanglingWorktreeGitPointer(worktreePath)
  }
  if (opts?.restoreConfig) {
    await restoreWorktreeConfigExtension(repoRoot)
  }
}

/**
 * densable 2.1.212 Xyr client-side ceremony helpers (hLp / D9e / Zxe / gLp).
 *
 * Full Xyr lives in the fleet/respawn client; the daemon already has `has`/`kill`.
 * This module is the ENOJOB reopen path used by AgentView (and any CLI respawn).
 *
 * extract: docs/upstream-extraction/v2.1.212/xyr_full.extract.md
 */

import { randomUUID } from 'node:crypto'
import { sendControlRequest } from './controlSocket.js'

export type AliveProbe = {
  alive: boolean
  present: boolean
  daemonUp: boolean
}

/**
 * densable hLp — probe whether the short is still in the daemon worker map.
 * Falls back to `{alive:false,present:false,daemonUp:false}` on ENOCONN.
 */
export async function probeJobAlive(short: string): Promise<AliveProbe> {
  try {
    const resp = await sendControlRequest(
      { proto: 1, op: 'has', short },
      { timeoutMs: 3000 },
    )
    if (resp.ok && resp.op === 'has') {
      const alive = resp.alive === true
      const present = typeof resp.present === 'boolean' ? resp.present : alive
      return { alive, present, daemonUp: true }
    }
  } catch {
    // fall through
  }
  return { alive: false, present: false, daemonUp: false }
}

/**
 * densable gLp — present-only poll (used while waiting for kill to clear).
 */
export async function probeJobPresent(short: string): Promise<boolean> {
  const p = await probeJobAlive(short)
  return p.present
}

export type KillConfirm = {
  confirmed: boolean
  error?: string
  noWorkerFound?: boolean
}

export type KillJobConfirmedOpts = {
  force?: boolean
  handoff?: boolean
  evict?: boolean
  knownGone?: boolean
  state?: { state: string; tempo?: string }
  /** Test hooks for deterministic unit verification */
  sendRequestImpl?: typeof sendControlRequest
  yiaFallbackImpl?: typeof killJobYiaFallback
  readRosterImpl?: () => Promise<{
    workers: Record<string, { pid: number; procStart?: string }>
    parseFailed?: boolean
  }>
  updateRosterImpl?: (
    fn: (roster: {
      workers: Record<string, unknown>
    }) => { workers: Record<string, unknown> } | undefined,
  ) => Promise<void>
  probePidStateImpl?: (
    pid: number,
    procStart?: string,
  ) => Promise<'live' | 'zombie' | 'gone'>
  killPidImpl?: (pid: number, sig: NodeJS.Signals) => void
  sleepImpl?: (ms: number) => Promise<void>
}

async function defaultProbePidState(
  pid: number,
  procStart?: string,
): Promise<'live' | 'zombie' | 'gone'> {
  if (!Number.isInteger(pid) || pid <= 0) return 'gone'
  try {
    process.kill(pid, 0)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ESRCH') return 'gone'
    // EPERM means process exists
  }
  if (procStart !== undefined) {
    const { getProcessStartTime, processStartIdentityEquals } = await import(
      '../utils/genericProcessUtils.js'
    )
    const currentStart = getProcessStartTime(pid)
    if (
      currentStart !== undefined &&
      !processStartIdentityEquals(procStart, currentStart)
    ) {
      return 'gone'
    }
  }
  // Check zombie state on POSIX via `ps -o stat= -p <pid>`
  if (process.platform !== 'win32') {
    try {
      const { execFileNoThrow } = await import('../utils/execFileNoThrow.js')
      const res = await execFileNoThrow('ps', [
        '-o',
        'stat=',
        '-p',
        String(pid),
      ])
      if (res.code === 0 && res.stdout.trim().startsWith('Z')) {
        return 'zombie'
      }
    } catch {
      // fall through as live
    }
  }
  return 'live'
}

/**
 * densable D9e / 2.1.335 `Glt` (#27) — ask daemon to kill short; retry up to
 * 10x200ms on ESTARTING; on ENOJOB/ENOCONN/ETIMEOUT fall back to live-session
 * scan + direct roster PID/zombie verification so `claude stop` / `claude rm`
 * never silently succeed when the background service just died.
 */
export async function killJobConfirmed(
  short: string,
  opts?: KillJobConfirmedOpts,
): Promise<KillConfirm> {
  const sendReq = opts?.sendRequestImpl ?? sendControlRequest
  const runYia = opts?.yiaFallbackImpl ?? killJobYiaFallback
  const sleepFn = opts?.sleepImpl ?? sleep
  const killPid =
    opts?.killPidImpl ??
    ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig))
  const handoff = opts?.handoff ? true : undefined
  const evict = opts?.evict ? true : undefined

  let resp: { ok: boolean; code?: unknown; error?: unknown } = opts?.knownGone
    ? {
        ok: false,
        code: 'ENOJOB',
        error: 'job already gone (caller-verified)',
      }
    : await sendReq(
        {
          proto: 1,
          op: 'kill',
          short,
          signal: 'SIGTERM',
          ...(handoff ? { handoff: true } : {}),
          ...(evict ? { evict: true } : {}),
        },
        { timeoutMs: 5000 },
      )

  for (
    let attempt = 0;
    !resp.ok && resp.code === 'ESTARTING' && attempt < 10;
    attempt++
  ) {
    await sleepFn(200)
    resp = await sendReq(
      {
        proto: 1,
        op: 'kill',
        short,
        signal: 'SIGTERM',
        ...(handoff ? { handoff: true } : {}),
        ...(evict ? { evict: true } : {}),
      },
      { timeoutMs: 5000 },
    )
  }

  if (resp.ok) return { confirmed: true }

  const code = typeof resp.code === 'string' ? resp.code : undefined
  if (code === 'ENOJOB' || code === 'ENOCONN' || code === 'ETIMEOUT') {
    const yia = await runYia(short)
    if (yia.anyMatch && code === 'ENOJOB') {
      return { confirmed: yia.confirmed }
    }
    if (code === 'ENOCONN' || code === 'ETIMEOUT') {
      let confirmed = false
      let terminalNoWorker = false
      let noWorkerFound = false
      if (yia.anyMatch) {
        confirmed = yia.confirmed
      } else {
        const readRosterFn =
          opts?.readRosterImpl ??
          (async () => {
            const { readRoster } = await import('./bgWorker.js')
            return readRoster({ silent: true })
          })
        const roster = await readRosterFn()
        const entry = roster.workers[short]
        if (entry !== undefined) {
          const probe = opts?.probePidStateImpl ?? defaultProbePidState
          const state = await probe(entry.pid, entry.procStart)
          if (state === 'zombie') {
            if (entry.procStart !== undefined) {
              try {
                killPid(-entry.pid, 'SIGKILL')
              } catch {
                try {
                  killPid(entry.pid, 'SIGKILL')
                } catch {
                  // already reaped
                }
              }
              confirmed = true
            } else {
              confirmed = false
            }
          } else {
            confirmed = state !== 'live'
          }
        } else {
          const scanClean = !yia.scanFailed && !roster.parseFailed
          const isTerm =
            opts?.state?.state === 'done' ||
            opts?.state?.state === 'failed' ||
            opts?.state?.state === 'stopped'
          terminalNoWorker = code === 'ENOCONN' && scanClean && isTerm
          confirmed = terminalNoWorker
          noWorkerFound = scanClean && !confirmed
        }
      }
      if (evict && confirmed && code === 'ENOCONN' && !terminalNoWorker) {
        const updateRosterFn =
          opts?.updateRosterImpl ??
          (async fn => {
            const { updateRoster } = await import('./bgWorker.js')
            await updateRoster(r => {
              fn(r)
              return r
            })
          })
        await updateRosterFn(r => {
          delete r.workers[short]
          return r
        }).catch(() => {})
      }
      return noWorkerFound
        ? {
            confirmed,
            noWorkerFound: true,
            error:
              typeof resp.error === 'string'
                ? resp.error
                : 'the background service may be restarting. Try again in a moment.',
          }
        : { confirmed }
    }
    return { confirmed: true }
  }

  return {
    confirmed: false,
    error:
      typeof resp.error === 'string'
        ? resp.error
        : "Couldn't stop the previous worker — supervisor may be starting, retry in a moment",
  }
}

/**
 * densable Yia subset — scan concurrent live bg sessions matching jobId/session
 * prefix and SIGTERM them. Returns anyMatch + confirmed (all died) + scanFailed.
 */
export async function killJobYiaFallback(
  short: string,
): Promise<{ confirmed: boolean; anyMatch: boolean; scanFailed?: boolean }> {
  try {
    const { listAllLiveSessions } = await import('../utils/udsClient.js')
    const live = await listAllLiveSessions()
    let anyMatch = false
    let confirmed = true
    for (const s of live) {
      if (s.kind !== 'bg') continue
      const jobId = (s as { jobId?: string }).jobId
      const sid = s.sessionId ?? ''
      // Official 2.1.326 #33: if a live background session has its own `jobId`
      // different from `short`, NEVER kill it just because its resumed
      // `sessionId` starts with `short` (the older session's id).
      if (jobId !== undefined) {
        if (jobId !== short) continue
      } else if (!sid.startsWith(short)) {
        continue
      }
      // Official 2.1.326 #15: if the live session record carries `procStart`,
      // verify the PID has not been reused before sending SIGTERM.
      const recordedProcStart = (s as { procStart?: string }).procStart
      if (recordedProcStart) {
        const { getProcessStartTime, processStartIdentityEquals } =
          await import('../utils/genericProcessUtils.js')
        const currentStart = getProcessStartTime(s.pid)
        if (
          currentStart !== undefined &&
          !processStartIdentityEquals(recordedProcStart, currentStart)
        ) {
          continue
        }
      }
      anyMatch = true
      try {
        process.kill(s.pid, 'SIGTERM')
      } catch {
        // already dead
      }
      const deadline = Date.now() + 3000
      while (Date.now() < deadline) {
        try {
          process.kill(s.pid, 0)
          await sleep(100)
        } catch {
          break
        }
      }
      try {
        process.kill(s.pid, 0)
        confirmed = false
      } catch {
        // dead
      }
    }
    return { confirmed, anyMatch }
  } catch {
    return { confirmed: true, anyMatch: false, scanFailed: true }
  }
}

/**
 * densable 2.1.248 #19 v$e — interactive holder owns resume sessionId.
 * Gold @189584464 / respawn `ie.kind==="interactive"?v$e:…`.
 */
export const RESUME_SESSION_LIVE_ELSEWHERE_INTERACTIVE =
  "Can't open \u2014 this session is running in another terminal"

/**
 * densable 2.1.248 #19 non-interactive spawn-refuse fallback.
 * Gold @189673903 — same sentence when holder is not interactive.
 */
export const RESUME_SESSION_LIVE_ELSEWHERE_FALLBACK =
  'This conversation is already open in another running Claude session — use that one, or close it and try again'

/** Official `ie.kind==="interactive"?v$e:fallback`. */
export function formatResumeSessionLiveElsewhereError(kind: string): string {
  return kind === 'interactive'
    ? RESUME_SESSION_LIVE_ELSEWHERE_INTERACTIVE
    : RESUME_SESSION_LIVE_ELSEWHERE_FALLBACK
}

/**
 * densable Zxe / Rqt — live sessions owning this resume sessionId.
 * Prefer interactive (official `J.find(se=>se.kind==="interactive")??J[0]`).
 * Own jobIds are filtered by the caller (official filter before find).
 */
export async function findResumeSessionConflict(
  resumeSessionId: string,
  opts?: { excludeJobIds?: readonly string[] },
): Promise<{ kind: string; jobId?: string } | null> {
  try {
    const { listAllLiveSessions } = await import('../utils/udsClient.js')
    const live = await listAllLiveSessions()
    const matches: { kind: string; jobId?: string }[] = []
    for (const s of live) {
      if (s.sessionId !== resumeSessionId) continue
      if (s.pid === process.pid) continue
      const jobId = (s as { jobId?: string }).jobId
      if (
        jobId !== undefined &&
        opts?.excludeJobIds !== undefined &&
        opts.excludeJobIds.includes(jobId)
      ) {
        continue
      }
      matches.push({
        kind: typeof s.kind === 'string' ? s.kind : 'unknown',
        jobId,
      })
    }
    return matches.find(m => m.kind === 'interactive') ?? matches[0] ?? null
  } catch {
    // ignore
  }
  return null
}

/**
 * Official 2.1.326 #33 / 2.1.328: when a job's persisted `sessionIdTaken`
 * flag is true, allocate a fresh UUID and clear `sessionIdTaken: undefined`
 * on the job state so reopening does not collide with the live holder.
 */
export async function resolveRespawnSessionIdOnTaken(
  short: string,
  currentSessionId: string,
): Promise<{ sessionId: string; replaced: boolean }> {
  const { readBgJobState, writeBgJobState } = await import('./jobState.js')
  const state = readBgJobState(short)
  if (state?.sessionIdTaken !== true) {
    return { sessionId: currentSessionId, replaced: false }
  }
  const freshSessionId = randomUUID()
  writeBgJobState(short, {
    ...state,
    sessionId: freshSessionId,
    resumeSessionId: freshSessionId,
    sessionIdTaken: undefined,
    updatedAt: new Date().toISOString(),
  })
  return { sessionId: freshSessionId, replaced: true }
}

export type XyrPreflightResult = {
  error: string | null
  resumeSessionId: string
  rotated: boolean
}

/**
 * densable Xyr preflight before dispatch on ENOJOB reopen:
 * 1) hLp alive → already running (unless force)
 * 2) D9e kill + wait present clear when was alive
 * 3) Allocate fresh sessionId if `state.sessionIdTaken === true`
 * 4) Zxe conflict when hasMessages resume
 *
 * Returns `{ error, resumeSessionId, rotated }` so callers propagate any
 * rotated `sessionId` to transcript gating, conflict checks, and dispatch.
 */
export async function xyrPreflightBeforeRespawn(opts: {
  short: string
  resumeSessionId: string
  hasMessages: boolean
  force?: boolean
  forceRefusalRetry?: boolean
}): Promise<XyrPreflightResult> {
  const force = opts.force === true || opts.forceRefusalRetry === true
  const probe = await probeJobAlive(opts.short)
  if (!force && probe.alive) {
    return {
      error: `Session ${opts.short} is already running`,
      resumeSessionId: opts.resumeSessionId,
      rotated: false,
    }
  }

  // densable 2.1.246 Kn: present && !alive is a booting worker. Killing it
  // is the Windows "stopped while the respawn was in flight" race.
  if (!force && probe.present && !probe.alive) {
    return {
      error: null,
      resumeSessionId: opts.resumeSessionId,
      rotated: false,
    }
  }

  const { readBgJobState } = await import('./jobState.js')
  const stateBefore = readBgJobState(opts.short)

  // densable: when daemonUp && !alive && !present && same short → skip kill (parallel Yia)
  const skipKill = probe.daemonUp && !probe.alive && !probe.present
  if (!skipKill) {
    if (probe.alive || probe.present) {
      const kill = await killJobConfirmed(opts.short, { force })
      if (probe.alive && !kill.confirmed) {
        return {
          error:
            kill.error ??
            "Couldn't stop the previous worker — supervisor may be starting, retry in a moment",
          resumeSessionId: opts.resumeSessionId,
          rotated: false,
        }
      }
      const waitEnd = Date.now() + 3000
      while (Date.now() < waitEnd) {
        if (!(await probeJobPresent(opts.short))) break
        await sleep(100)
      }
    }
  }

  // densable Kn: if(!force && i.state!=="stopped") { re-read; if stopped → bail }
  if (!force && stateBefore && stateBefore.state !== 'stopped') {
    const stateAfter = readBgJobState(opts.short)
    if (stateAfter?.state === 'stopped') {
      return {
        error: `Session ${opts.short} was stopped while the respawn was in flight`,
        resumeSessionId: opts.resumeSessionId,
        rotated: false,
      }
    }
  }

  // Official 2.1.326 #33 / 2.1.328: if a newer session took over this job's
  // sessionId, allocate a fresh UUID and clear `sessionIdTaken`.
  const { sessionId: effectiveResumeSessionId, replaced: sessionIdReplaced } =
    await resolveRespawnSessionIdOnTaken(opts.short, opts.resumeSessionId)

  // densable R path: resume conflict only when hasMessages.
  // Official: prefer interactive holder → v$e; else long fallback.
  // Own jobId is OK (filtered via excludeJobIds).
  if (opts.hasMessages && !sessionIdReplaced) {
    const conflict = await findResumeSessionConflict(effectiveResumeSessionId, {
      excludeJobIds: [opts.short],
    })
    if (conflict) {
      return {
        error: formatResumeSessionLiveElsewhereError(conflict.kind),
        resumeSessionId: effectiveResumeSessionId,
        rotated: sessionIdReplaced,
      }
    }
  }

  return {
    error: null,
    resumeSessionId: effectiveResumeSessionId,
    rotated: sessionIdReplaced,
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms))
}

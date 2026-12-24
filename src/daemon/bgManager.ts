/**
 * Bg Manager — orchestrates background session lifecycle.
 *
 * Upstream equivalent: `BG4` (createBgManager) in the official 2.1.153 binary.
 *
 * Responsibilities:
 *   - Accept dispatch requests (via control socket or file watcher)
 *   - Spawn Worker instances (PTY host processes for each session)
 *   - Adopt workers from previous supervisor (roster.json)
 *   - Handle control socket ops (list/has/dispatch/attach/subscribe/kill/reply/resize)
 *   - Manage spare pool (pre-warmed sessions)
 *   - Periodic retirement of idle/settled workers
 *   - Roster persistence for crash recovery
 */

import { spawn as nodeSpawn } from 'child_process'
import { mkdir, unlink, readdir, rm, lstat } from 'fs/promises'
import { closeSync, mkdirSync, openSync } from 'fs'
import { join } from 'path'
import { isInBundledMode } from '../utils/bundledMode.js'
import {
  connectAuthenticatedPtyHost,
  encodeCtrlFrame,
  mintPtyAuthToken,
} from './ptyHost.js'
import {
  ATTACH_WAITING_REDRAW,
  COLD_ATTACH_ONCE_READY,
  formatColdAttachTranscriptPreview,
  paintColdAttachPreview,
} from './attachTranscriptPreview.js'
import { getClaudeConfigHomeDir } from '../utils/envUtils.js'
import { StringDecoder } from 'string_decoder'
import type { Socket } from 'net'
import { freemem } from 'os'
import {
  BgWorker,
  PersistentPtyAuthMap,
  type DispatchRequest,
  type AttacherEntry,
  type SpawnPtyFn,
  type RosterFile,
  buildPtyHostSpawnArgs,
  createDefaultSpawnPty,
  createSignal,
  encodeDetachMsg,
  getDaemonInstanceDir,
  getPtyDir,
  getRvDir,
  getSpareDir,
  getRendezvousSockPath,
  getPtySockPath,
  getPtyErrPath,
  getControlSocketPath,
  getDispatchDir,
  readRoster,
  updateRoster,
  createEmptyRoster,
  isSocketAlive,
  killPtyHost,
  PROTO_VERSION,
  MIN_PROTO_VERSION,
  RETIRE_GRACE_MS,
  RETIRE_GRACE_LONG_MS,
  RETIRE_GRACE_AGENTS_VIEW_MS,
  CLAUDE_BG_CARRIED_PROMPTS_SHA256_ENV,
  hashCarriedPrompts,
  shouldSuppressReplayedRespawnPrompt,
  TICK_INTERVAL_MS,
  shouldMarkGatewayRouted,
  writeGatewayMark,
  clearGatewayMark,
  hydrateGatewayMark,
} from './bgWorker.js'
import {
  applyWorkerCredentialSwitchCleanup,
  isBgGatewayMarkEnabled,
  isShellExportedGatewayEnv,
} from './bgHostManagedEnv.js'
import {
  BG_PROFILE_MIN_DAEMON_CAP,
  computeBgSessionCredentialAnchor,
  reconcileBgJobCredentialAnchor,
  verifyRuntimeBgCredentialAnchor,
} from './bgSessionCredential.js'
import {
  type BgJobState,
  readBgJobState,
  writeBgJobState,
  getJobDirPath,
  isTerminalState,
  applyReapedJobSettle,
} from './jobState.js'
import {
  startControlSocket,
  respond,
  writeJsonLine,
  type ControlRequest,
  type ControlResponse,
  type ControlSocketInstance,
  type LeaseInfo,
} from './controlSocket.js'
import {
  type HeldSpare,
  spawnSpare,
  claimSpare,
  reapOrphanSpares,
  getBgLowMemThresholdBytes,
} from './bgSpare.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../services/analytics/growthbook.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { errorMessage } from '../utils/errors.js'
import { EHOSTDEAD, hostDeadAttachError } from './hostDeath.js'
// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type { DispatchRequest } from './bgWorker.js'

/** densable BG4 close(V): {displaced, skipPathCleanup} */
export type BgManagerCloseOpts = {
  /** Yield/handover: successor already owns the slot — do not unlink control sock / rm instance dir */
  displaced?: boolean
  /** densable skipPathCleanup — same unlink/rm skip as displaced for path cleanup */
  skipPathCleanup?: boolean
}

export interface BgManagerInstance {
  handles: Map<string, BgWorker>
  dispatch(req: DispatchRequest): void
  leaseCount(): number
  liveHandleCount(): number
  snapshotConsumerCount(): number
  killAll(reap?: boolean, sig?: string): number
  close(opts?: BgManagerCloseOpts): Promise<void>
}

// ---------------------------------------------------------------------------
// Pinned sessions — official GJ_ / if8
// ---------------------------------------------------------------------------

async function readPinnedSessions(): Promise<Set<string>> {
  try {
    const { getClaudeConfigHomeDir } = await import('../utils/envUtils.js')
    const pinsPath = join(getClaudeConfigHomeDir(), 'pins.json')
    const { readFile } = await import('fs/promises')
    const raw = await readFile(pinsPath, 'utf-8')
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((s: unknown) => typeof s === 'string'))
  } catch {
    return new Set()
  }
}

// ---------------------------------------------------------------------------
// Dispatch watcher — official PmO / uG4
// ---------------------------------------------------------------------------

async function startDispatchWatcher(
  onDispatch: (req: DispatchRequest) => void,
): Promise<{ close(): void }> {
  const dir = getDispatchDir()
  await mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {})

  // Use polling-based watcher (chokidar-like) for cross-platform support
  let closed = false
  const seen = new Set<string>()

  const poll = async () => {
    if (closed) return
    try {
      const files = await readdir(dir)
      for (const file of files) {
        if (!file.endsWith('.json') || seen.has(file)) continue
        seen.add(file)
        const filePath = join(dir, file)
        try {
          const { readFile } = await import('fs/promises')
          const raw = await readFile(filePath, 'utf-8')
          const req = JSON.parse(raw) as DispatchRequest
          await unlink(filePath).catch(() => {})
          if (req && req.short && req.sessionId) {
            onDispatch(req)
          }
        } catch (e) {
          // Move to rejected
          const rejDir = join(dir, 'rejected')
          await mkdir(rejDir, { recursive: true }).catch(() => {})
          const { rename } = await import('fs/promises')
          await rename(filePath, join(rejDir, file)).catch(() =>
            unlink(filePath).catch(() => {}),
          )
        }
      }
    } catch {}
  }

  // Initial scan
  await poll()

  // Watch for new files
  let watcher: { close(): void } | undefined
  try {
    const { watch } = await import('fs')
    const fsWatcher = watch(dir, { persistent: false }, (event, filename) => {
      if (event === 'rename' && filename?.endsWith('.json')) {
        poll()
      }
    })
    watcher = fsWatcher
  } catch {
    // Fallback to polling
    const timer = setInterval(poll, 500)
    timer.unref()
    watcher = { close: () => clearInterval(timer) }
  }

  return {
    close() {
      closed = true
      watcher?.close()
    },
  }
}

// ---------------------------------------------------------------------------
// Worker settle handler — official R3q
// Wires up onSettle/onState listeners for a worker to update job state,
// roster, and clean up sockets.
// ---------------------------------------------------------------------------

/** Official 2.1.333 (#308) `Dt = 2000` in `chunk-w50001e3.js`. */
const DAEMON_STARTUP_OUTPUT_MAX_CHARS = 2000

export { formatDaemonSettleLogLine } from './bgWorker.js'
import { formatDaemonSettleLogLine } from './bgWorker.js'

function wireWorkerLifecycle(
  handles: Map<string, BgWorker>,
  worker: BgWorker,
  onKeepAliveChange: () => void,
  pendingSettleWrites: Set<Promise<unknown>>,
  log: (msg: string) => void,
  ptyAuthBySock?: Map<string, string>,
): void {
  const trackWrite = (p: Promise<unknown>) => {
    pendingSettleWrites.add(p)
    p.finally(() => pendingSettleWrites.delete(p))
  }

  worker.onSettle.subscribe((outcome: string) => {
    log(
      formatDaemonSettleLogLine({
        short: worker.record.short,
        outcome,
        detail: worker.record.detail,
        preInitOutput: worker.preInitOutput,
      }),
    )
    const jobDir = getJobDirPath(worker.record.short)
    const finalState =
      outcome === 'done' ? 'done' : outcome === 'killed' ? 'stopped' : 'failed'
    const detail = worker.record.detail

    // Delete job dir if flagged
    if (worker.shouldDeleteJobDir) {
      trackWrite(rm(jobDir, { recursive: true, force: true }).catch(() => {}))
    } else {
      // Update job state to terminal
      trackWrite(
        (async () => {
          const state = readBgJobState(worker.record.short)
          if (!state) {
            if (outcome === 'crashed') return
          } else if (
            isTerminalState(state) &&
            !(outcome === 'crashed' && state.state === 'failed')
          ) {
            return
          } else if (
            outcome === 'done' &&
            state.state === 'blocked' &&
            worker.dispatch.launch.mode !== 'exec'
          ) {
            return
          }
          const now = new Date().toISOString()
          const base = state ?? {
            state: 'working' as const,
            detail: '',
            tempo: 'active' as const,
            output: null,
            children: null,
            linkScanOffset: 0,
            template:
              worker.dispatch.launch.mode === 'exec'
                ? 'exec'
                : (worker.dispatch.agent ?? worker.dispatch.routine ?? 'bg'),
            routine: worker.dispatch.routine,
            respawnFlags: [...worker.dispatch.respawnFlags],
            intent: worker.record.intent,
            name: worker.record.name,
            sessionId: worker.record.sessionId,
            cwd: worker.record.cwd,
            worktreePath:
              worker.dispatch.worktree?.path ?? worker.record.worktreePath,
            createdAt: new Date(worker.dispatch.createdAt).toISOString(),
            updatedAt: now,
            firstTerminalAt: null,
            backend: 'daemon' as const,
          }
          writeBgJobState(worker.record.short, {
            ...base,
            state: finalState,
            detail:
              finalState === 'stopped'
                ? 'stopped'
                : (detail || base.detail).replace(/; respawning$/, ''),
            tempo: 'idle',
            inFlight: undefined,
            ...(worker.sessionIdTaken ? { sessionIdTaken: true } : {}),
            updatedAt: now,
            firstTerminalAt: base.firstTerminalAt ?? now,
          })
        })().catch(() => {}),
      )
    }

    // Update roster (remove worker)
    trackWrite(
      updateRoster(r => {
        delete r.workers[worker.record.short]
      }).catch(() => {}),
    )

    // Clean up sockets
    if (process.platform !== 'win32') {
      const entry = worker.rosterEntry()
      trackWrite(
        unlink(getRendezvousSockPath(worker.record.short)).catch(() => {}),
      )
      if (entry.ptySock) {
        ptyAuthBySock?.delete(entry.ptySock)
        trackWrite(unlink(entry.ptySock).catch(() => {}))
        trackWrite(unlink(getPtyErrPath(entry.ptySock)).catch(() => {}))
      }
    }

    // Exec mode: keep handle around for 5 min for late attachers
    if (worker.dispatch.launch.mode === 'exec' && outcome !== 'killed') {
      onKeepAliveChange()
      setTimeout(
        (h, short, w) => {
          if (h.get(short) === w) h.delete(short)
        },
        300_000,
        handles,
        worker.record.short,
        worker,
      ).unref()
      return
    }

    handles.delete(worker.record.short)
    onKeepAliveChange()
  })

  worker.onState.subscribe((patch: Record<string, unknown>) => {
    // Update roster when PID changes
    if (patch.pid) {
      updateRoster(r => {
        r.workers[worker.record.short] = worker.rosterEntry()
      }).catch(() => {})
    }
    // Update job state on crash/resume
    if (patch.state === 'crashed' || patch.state === 'resuming') {
      const state = patch.state as string
      const detail = worker.record.detail
      const tempo = state === 'crashed' ? 'idle' : 'active'
      const jobDir = getJobDirPath(worker.record.short)
      const current = readBgJobState(worker.record.short)
      if (!current || isTerminalState(current)) return
      if (state === 'resuming' && current.state !== 'crashed') return
      writeBgJobState(worker.record.short, {
        ...current,
        state: state as BgJobState['state'],
        detail,
        tempo: tempo as BgJobState['tempo'],
        inFlight: undefined,
        updatedAt: new Date().toISOString(),
      })
    }
  })
}

// ---------------------------------------------------------------------------
// Orphan reaping — official GmO / f3q
// ---------------------------------------------------------------------------

async function reapOrphanPtyHosts(
  handles: Map<string, BgWorker>,
  log: (msg: string) => void,
  ptyAuthBySock?: Map<string, string>,
): Promise<void> {
  if (process.platform === 'win32') return

  const ptyDir = getPtyDir()
  const knownSocks = new Set<string>()
  for (const w of handles.values()) {
    const entry = w.rosterEntry()
    if (entry.ptySock) knownSocks.add(entry.ptySock)
  }

  let files: string[]
  try {
    files = await readdir(ptyDir)
  } catch {
    return
  }

  let reaped = 0
  for (const file of files) {
    if (!file.endsWith('.sock')) continue
    const sockPath = join(ptyDir, file)
    if (knownSocks.has(sockPath)) continue
    reaped++
    // Capture auth token synchronously before async connect so post-reap pruning
    // cannot race with the connect callback.
    const authToken = ptyAuthBySock?.get(sockPath)
    // Try to kill the orphan PTY host
    const sock = (await import('net')).connect(sockPath)
    sock.on('error', () => {
      ptyAuthBySock?.delete(sockPath)
      unlink(sockPath).catch(() => {})
    })
    sock.once('connect', () => {
      sock.resume()
      if (authToken) {
        sock.write(encodeCtrlFrame({ t: 'auth', token: authToken }))
      }
      sock.write(encodeCtrlFrame({ t: 'kill', sig: 'SIGTERM' }))
      sock.end()
      setTimeout((s: typeof sock) => s.destroy(), 2000, sock).unref()
    })
  }

  // Clean up orphan .err files
  for (const file of files) {
    if (file.endsWith('.sock.err')) {
      const sockFile = file.slice(0, -4)
      if (!files.includes(sockFile)) {
        unlink(join(ptyDir, file)).catch(() => {})
      }
    }
  }

  if (reaped) log(`bg orphan-reap: ${reaped} roster-less pty host(s)`)
}

/** Clean up stale daemon instance directories — official FvK */
async function cleanStaleDaemonDirs(): Promise<void> {
  if (process.platform === 'win32') return
  const instanceDir = getDaemonInstanceDir()
  const parentDir = join(instanceDir, '..')
  const myName = instanceDir.split('/').pop()!

  try {
    const entries = await readdir(parentDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === myName) continue
      const dir = join(parentDir, entry.name)
      // Check if control socket is alive
      const controlSock = join(dir, 'control.sock')
      if (await isSocketAlive(controlSock)) continue
      // Check if recently modified
      const stat = await lstat(dir).catch(() => null)
      if (!stat || Date.now() - stat.mtimeMs < 10_000) continue
      // Check if any sockets remain
      const rv = await readdir(join(dir, 'rv')).catch(() => [])
      const pty = await readdir(join(dir, 'pty')).catch(() => [])
      const spare = await readdir(join(dir, 'spare')).catch(() => [])
      if (rv.length || pty.length || spare.length) continue
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Ensure daemon directories — official aL6 / UvK
// ---------------------------------------------------------------------------

async function ensureDaemonDirs(): Promise<void> {
  if (process.platform === 'win32') return

  const instanceDir = getDaemonInstanceDir()
  await mkdir(instanceDir, { recursive: true, mode: 0o700 }).catch(() => {})

  // Touch mtime
  const { utimes } = await import('fs/promises')
  const now = new Date()
  await utimes(instanceDir, now, now).catch(() => {})

  // Verify ownership
  const uid = process.getuid?.()
  const parentDir = join(instanceDir, '..')
  for (const dir of [parentDir, instanceDir]) {
    const stat = await lstat(dir)
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error(`refusing to bind: ${dir} is owned by uid ${stat.uid}`)
    }
    if ((stat.mode & 0o777) !== 0o700) {
      const { chmod } = await import('fs/promises')
      await chmod(dir, 0o700)
    }
  }
}

// ---------------------------------------------------------------------------
// BG Manager — official BG4
// ---------------------------------------------------------------------------

/**
 * Authenticated default PTY spawner (`chunk@302131078.js @9867` + `chunk@308385766.js`):
 * Mints a fresh per-socket `CLAUDE_BG_PTY_AUTH` token, passes it to the PTY host
 * subprocess, and connects using `connectAuthenticatedPtyHost` which sends
 * `{ t: 'auth', token }` and replies `{ t: 'pong' }` to host heartbeats.
 */
export function createAuthenticatedDefaultSpawnPty(
  ptyAuthBySock?: Map<string, string>,
): SpawnPtyFn {
  return (cmd, args, opts) => {
    const ptyAuth = mintPtyAuthToken()
    ptyAuthBySock?.set(opts.ptySock, ptyAuth)
    const authEnv: Record<string, string | undefined> = {
      ...opts.env,
      CLAUDE_BG_PTY_AUTH: ptyAuth,
    }
    const spawnArgs = buildPtyHostSpawnArgs(cmd, args, {
      cols: opts.cols,
      rows: opts.rows,
      ptySock: opts.ptySock,
      runtimeFlags: process.execArgv ?? [],
      bundled: isInBundledMode(),
    })

    if (process.platform === 'win32') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { spawnViaWmiSync, waitForPidExit } =
        require('../utils/wmiSpawn.js') as typeof import('../utils/wmiSpawn.js')
      const wmi = spawnViaWmiSync(spawnArgs, authEnv as NodeJS.ProcessEnv, {
        cwd: opts.cwd,
      })
      if (wmi.ok) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getProcessLstartString } =
          require('../utils/genericProcessUtils.js') as typeof import('../utils/genericProcessUtils.js')
        const expectedStart = getProcessLstartString(wmi.pid).catch(
          () => undefined,
        )
        const handle = {
          exited: waitForPidExit(wmi.pid, { expectedStart }),
          signalCode: null as string | null,
        }
        return connectAuthenticatedPtyHost(
          opts.ptySock,
          wmi.pid,
          ptyAuth,
          handle,
        )
      }
      const child = nodeSpawn(spawnArgs[0]!, spawnArgs.slice(1), {
        cwd: opts.cwd,
        env: authEnv as NodeJS.ProcessEnv,
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      })
      const handle = {
        exited: Promise.resolve(-1) as Promise<number>,
        signalCode: null as string | null,
      }
      handle.exited = new Promise<number>((resolve, reject) => {
        child.once('error', reject)
        child.once('exit', (code, signal) => {
          child.removeListener('error', reject)
          handle.signalCode = signal ?? null
          resolve(code ?? (signal ? 1 : 0))
        })
      }).catch(() => -1)
      child.unref()
      if (child.pid == null) {
        throw new Error(
          `spawned bg pty host has no pid on Windows (WMI: ${wmi.reason})`,
        )
      }
      return connectAuthenticatedPtyHost(
        opts.ptySock,
        child.pid,
        ptyAuth,
        handle,
      )
    }

    let errFd: number | undefined
    let child: ReturnType<typeof nodeSpawn>
    const spawnOptsBase = {
      cwd: opts.cwd,
      env: authEnv as NodeJS.ProcessEnv,
      detached: true,
      windowsHide: true,
    }
    try {
      const errPath = getPtyErrPath(opts.ptySock)
      errFd = openSync(errPath, 'a')
      child = nodeSpawn(spawnArgs[0]!, spawnArgs.slice(1), {
        ...spawnOptsBase,
        stdio: ['ignore', 'ignore', errFd],
      })
    } catch {
      child = nodeSpawn(spawnArgs[0]!, spawnArgs.slice(1), {
        ...spawnOptsBase,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
    } finally {
      if (errFd !== undefined) {
        try {
          closeSync(errFd)
        } catch {}
      }
    }
    const handle = {
      exited: Promise.resolve(-1) as Promise<number>,
      signalCode: null as string | null,
    }
    handle.exited = new Promise<number>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code, signal) => {
        child.removeListener('error', reject)
        handle.signalCode = signal ?? null
        resolve(code ?? (signal ? 1 : 0))
      })
    }).catch(() => -1)
    child.unref()
    if (child.pid == null) {
      throw new Error('spawned bg pty host has no pid')
    }
    return connectAuthenticatedPtyHost(opts.ptySock, child.pid, ptyAuth, handle)
  }
}

export async function startBgManager(opts?: {
  onLog?: (msg: string) => void
  spawnPty?: SpawnPtyFn
  getAuthSnapshot?: () => Promise<string | undefined>
  /** Official 2.1.328 (#387): current account identity (`accountUuid orgUuid`) for spare invalidation. */
  getAccountKey?: () => Promise<string | null>
  onKeepAliveChange?: () => void
  onShutdown?: () => void
  onNudge?: () => Promise<boolean>
  onYield?: () => boolean
}): Promise<BgManagerInstance> {
  const log = opts?.onLog ?? (() => {})
  const handles = new Map<string, BgWorker>()
  // P1-E7: Persist per-socket PTY auth tokens to a mode-0600 store inside the
  // daemon's 0700 auth directory so tokens survive supervisor restarts.
  const ptyAuthBySock = new PersistentPtyAuthMap()
  const pendingSettleWrites = new Set<Promise<unknown>>()
  // Official: O = _.spawnPty ?? nqq(); j = _.spawnPty === void 0
  // Spare only uses the default node:child_process spawn path when caller did not inject spawnPty.
  const usingDefaultSpawnPty = opts?.spawnPty === undefined
  const spawnPty =
    opts?.spawnPty ?? createAuthenticatedDefaultSpawnPty(ptyAuthBySock)
  void createDefaultSpawnPty
  const onKeepAliveChange = opts?.onKeepAliveChange ?? (() => {})
  let closed = false
  let adoptionComplete = false
  let hasDispatched = false
  // Official Y / A / E — held spare, in-flight refill, and account key at spawn (#387)
  let heldSpare: HeldSpare | null = null
  let heldSpareAccountPromise: Promise<string | null> | null = null
  let spareRefilling = false
  const getCurrentAccountKey: () => Promise<string | null> =
    opts?.getAccountKey ??
    (async () => {
      try {
        const { getOauthAccountInfoFromDisk } = await import('../utils/auth.js')
        const info = getOauthAccountInfoFromDisk()
        if (!info?.accountUuid && !info?.organizationUuid) return null
        return `${info.accountUuid ?? ''} ${info.organizationUuid ?? ''}`
      } catch {
        return null
      }
    })
  /**
   * Local product: shorts with in-flight claimSpare (await sendClaim, no
   * handles entry yet). densable D3q registers handle first so oAp sees a
   * pid; we await sendClaim before register, so without this set:
   *   - concurrent dispatch for same short can cold-spawn in parallel
   *   - awaitWorkerAck 5s timeout races sendClaim's 5s retry budget →
   *     ETIMEOUT while claim still succeeds (ghost left-arrow / double work)
   */
  const claimingShorts = new Set<string>()

  /**
   * Official J() — refill single held spare when eligible.
   * Gates: tengu_bg_spare_enable, low-mem, hasDispatched, adoptionComplete ($),
   * no held/refilling, not closed, default spawnPty, not Windows.
   */
  const refillSpare = (): void => {
    if (
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_bg_spare_enable', true) !==
      true
    ) {
      if (heldSpare) {
        ptyAuthBySock.delete(heldSpare.ptySock)
        heldSpare.dispose()
        heldSpare = null
      }
      return
    }
    const lowMemThreshold = getBgLowMemThresholdBytes()
    if (lowMemThreshold > 0 && freemem() < lowMemThreshold) {
      if (heldSpare) {
        ptyAuthBySock.delete(heldSpare.ptySock)
        heldSpare.dispose()
        heldSpare = null
      }
      return
    }
    // Official: !w || Y || A || z || !$ || !O || !j || windows
    if (
      !hasDispatched ||
      heldSpare ||
      spareRefilling ||
      closed ||
      !adoptionComplete ||
      !spawnPty ||
      !usingDefaultSpawnPty ||
      process.platform === 'win32'
    ) {
      return
    }
    spareRefilling = true
    const accountAtSpawnPromise = getCurrentAccountKey().catch(() => null)
    let spawned: HeldSpare | null = null
    let exitedBeforeAssign = false
    void spawnSpare({
      log,
      onExit: () => {
        if (spawned === null) {
          exitedBeforeAssign = true
          return
        }
        if (heldSpare === spawned) {
          ptyAuthBySock.delete(spawned.ptySock)
          heldSpare = null
          heldSpareAccountPromise = null
          // Official: only refill if spare lived ≥2s (avoid crash loops)
          if (Date.now() - spawned.startedAt >= 2000) refillSpare()
        }
      },
    })
      .then(spare => {
        spawned = spare
        if (!spare || closed || exitedBeforeAssign) {
          if (spare) ptyAuthBySock.delete(spare.ptySock)
          spare?.dispose()
          return
        }
        heldSpare = spare
        heldSpareAccountPromise = accountAtSpawnPromise
        if (spare.ptyAuthToken) {
          ptyAuthBySock.set(spare.ptySock, spare.ptyAuthToken)
        }
        logEvent('tengu_bg_spare_spawn', {})
      })
      .catch((err: unknown) => {
        // Official Pw(C) soft-fail for spawn errno; otherwise rethrow path → log
        log(`bg-spare spawn failed: ${errorMessage(err)}`)
      })
      .finally(() => {
        spareRefilling = false
      })
  }

  // Seed state.json for a dispatch (shared by claim + cold spawn paths).
  const seedJobState = (req: DispatchRequest): void => {
    const jobDir = getJobDirPath(req.short)
    mkdirSync(jobDir, { recursive: true })
    const now = new Date().toISOString()
    const existingState = readBgJobState(req.short)
    if (existingState) {
      const flags = req.respawnFlags ?? []
      if (flags.length > 0 && existingState.respawnFlags.length === 0) {
        writeBgJobState(req.short, {
          ...existingState,
          respawnFlags: flags,
          sessionId: req.sessionId,
          resumeSessionId:
            req.launch.mode === 'resume'
              ? req.sessionId
              : (existingState.resumeSessionId ?? req.sessionId),
          daemonShort: req.short,
          updatedAt: now,
        })
      } else if (existingState.sessionId !== req.sessionId) {
        writeBgJobState(req.short, {
          ...existingState,
          sessionId: req.sessionId,
          resumeSessionId:
            req.launch.mode === 'resume'
              ? req.sessionId
              : (existingState.resumeSessionId ?? req.sessionId),
          daemonShort: req.short,
          updatedAt: now,
        })
      }
    } else {
      writeBgJobState(req.short, {
        // Official sr() seed: working + rPt so z8n startup wedge can arm.
        state: 'working',
        detail: 'starting\u2026',
        tempo: 'active',
        output: null,
        children: null,
        linkScanOffset: 0,
        template: req.agent ?? req.routine ?? 'bg',
        routine: req.routine,
        respawnFlags: req.respawnFlags ?? [],
        intent: req.intent ?? '',
        name: req.name,
        sessionId: req.sessionId,
        resumeSessionId: req.sessionId,
        daemonShort: req.short,
        cwd: req.cwd,
        originCwd: req.cwd,
        worktreePath: req.worktree?.path,
        createdAt: now,
        updatedAt: now,
        firstTerminalAt: null,
      })
    }
  }

  // --- Dispatch handler (official M) ---
  const handleDispatch = (
    req: DispatchRequest,
    retryCount = 0,
    afterUpgrade?: boolean,
  ): void => {
    void handleDispatchAsync(req, retryCount, afterUpgrade)
  }

  const handleDispatchAsync = async (
    req: DispatchRequest,
    retryCount = 0,
    afterUpgrade?: boolean,
  ): Promise<void> => {
    if (closed) return
    hasDispatched = true

    if (retryCount === 0) {
      if (isBgGatewayMarkEnabled() && shouldMarkGatewayRouted(req)) {
        req.gatewayRouted = true
        void writeGatewayMark(req.short)
      }
      // Official 2.1.326 #33: when a new background session resumes an older
      // session's conversation ID, mark the older job `sessionIdTaken: true`
      // so opening, stopping, or removing the older job never kills the new
      // live background session.
      if (req.launch.mode === 'resume') {
        const resumedSid = req.launch.sessionId
        const olderShort = resumedSid?.slice(0, 8)
        if (olderShort && olderShort !== req.short) {
          const olderWorker = handles.get(olderShort)
          if (olderWorker) {
            olderWorker.markSessionIdTaken()
          }
          const olderState = readBgJobState(olderShort)
          if (olderState && !olderState.sessionIdTaken) {
            writeBgJobState(olderShort, {
              ...olderState,
              sessionIdTaken: true,
              updatedAt: new Date().toISOString(),
            })
          }
        }
      }
    }

    // Official 2.1.326 #14 & 2.1.328 #387: perform async gateway-mark hydration
    // and held-spare account-key validation BEFORE checking `handles` /
    // `claimingShorts` and BEFORE `seedJobState(req)` so no async yield sits
    // between duplicate-dispatch checks and handle/claim registration.
    if (isBgGatewayMarkEnabled() && !req.gatewayRouted) {
      await hydrateGatewayMark(req)
      if (closed) return
    }
    if (heldSpare) {
      const spare = heldSpare
      const spareAccountP = heldSpareAccountPromise
      const currentAccount = await getCurrentAccountKey().catch(() => null)
      const spareAccount = spareAccountP
        ? await spareAccountP.catch(() => null)
        : null
      if (currentAccount === null || currentAccount !== spareAccount) {
        log("bg: the account may differ from the spare's, discarding the spare")
        if (heldSpare === spare) {
          ptyAuthBySock.delete(spare.ptySock)
          spare.dispose()
          heldSpare = null
          heldSpareAccountPromise = null
        }
      }
      if (closed) return
    }

    const existingHandle = handles.get(req.short)
    if (existingHandle) {
      if (
        (existingHandle.isKilling ||
          existingHandle.isRetiring ||
          existingHandle.record.outcome) &&
        retryCount < 30
      ) {
        if (
          retryCount === 15 &&
          (existingHandle.isKilling || existingHandle.isRetiring)
        ) {
          existingHandle.kill('SIGKILL')
        }
        setTimeout(handleDispatch, 100, req, retryCount + 1, afterUpgrade)
        return
      }
      if (req.gatewayRouted && !existingHandle.dispatch.gatewayRouted) {
        void clearGatewayMark(req.short)
      }
      const isDying =
        existingHandle.isKilling ||
        existingHandle.isRetiring ||
        existingHandle.record.outcome
      log(
        isDying
          ? `bg: dispatch ${req.short} dropped — retry budget exhausted (handle still settling)`
          : `bg: dup dispatch ${req.short} dropped (existing handle still live)`,
      )
      return
    }
    // Claim in flight (no handle yet) — retry like settling, never cold-parallel.
    if (claimingShorts.has(req.short)) {
      if (retryCount < 30) {
        setTimeout(handleDispatch, 100, req, retryCount + 1, afterUpgrade)
        return
      }
      log(
        `bg: dispatch ${req.short} dropped — spare claim still in flight after retries`,
      )
      return
    }

    // Official: low-mem with live handles → retire settled before spawn
    const free = freemem()
    const lowMemThreshold = getBgLowMemThresholdBytes()
    if (lowMemThreshold > 0 && free < lowMemThreshold && handles.size > 0) {
      const freeMb = Math.round(free / 1024 / 1024)
      log(
        `bg: low memory (${freeMb}MB free) — retiring settled workers before spawning ${req.short}`,
      )
      logEvent('tengu_bg_dispatch_low_mem', {
        free_mb: freeMb,
        handles: handles.size,
      })
      void readPinnedSessions()
        .catch(() => new Set<string>())
        .then(pinned => {
          for (const w of handles.values()) {
            void w.retireIfSettled(RETIRE_GRACE_MS, pinned).catch(() => {})
          }
        })
    }
    // Official: spare-source dispatch under low-mem is skipped entirely
    if (
      req.source === 'spare' &&
      lowMemThreshold > 0 &&
      free < lowMemThreshold
    ) {
      log(`bg: low memory — skipping spare dispatch ${req.short}`)
      return
    }

    seedJobState(req)

    // Spare claim path (local: await sendClaim before register handle).
    // densable D3q is fire-and-forget; we await so fail → cold spawn and
    // awaitWorkerAck never acks a dead spare pid (ghost left-arrow job).
    if (
      heldSpare &&
      !afterUpgrade &&
      req.launch.mode !== 'exec' &&
      heldSpare.cliVersion === MACRO.VERSION &&
      getFeatureValue_CACHED_MAY_BE_STALE('tengu_bg_spare_enable', true) ===
        true
    ) {
      const spare = heldSpare
      heldSpare = null
      heldSpareAccountPromise = null
      // Occupy short before await sendClaim so concurrent dispatch + oAp
      // see "in flight" rather than empty (product vs densable fire-and-forget).
      claimingShorts.add(req.short)
      if (spare.ptyAuthToken) {
        ptyAuthBySock.set(spare.ptySock, spare.ptyAuthToken)
      }
      void claimSpare(req, spare, spawnPty, opts?.getAuthSnapshot)
        .then(worker => {
          if (closed) {
            claimingShorts.delete(req.short)
            ptyAuthBySock.delete(spare.ptySock)
            try {
              worker.kill('SIGTERM')
            } catch {
              /* ignore */
            }
            try {
              spare.dispose()
            } catch {
              /* ignore */
            }
            return
          }
          // Race: cold path or prior handle may own short already
          if (handles.has(req.short)) {
            claimingShorts.delete(req.short)
            ptyAuthBySock.delete(spare.ptySock)
            log(
              `bg claimed-spare ${req.short} dropped — handle already present`,
            )
            // sendClaim already started the spare session — must kill worker,
            // not just spare.dispose() (host may already be the claimed job).
            try {
              worker.kill('SIGTERM')
            } catch {
              /* ignore */
            }
            try {
              spare.dispose()
            } catch {
              /* ignore */
            }
            return
          }
          // Register before clearing claiming so waiters never see a gap.
          handles.set(req.short, worker)
          claimingShorts.delete(req.short)
          wireWorkerLifecycle(
            handles,
            worker,
            onKeepAliveChange,
            pendingSettleWrites,
            log,
            ptyAuthBySock,
          )
          onKeepAliveChange()
          logEvent('tengu_bg_spare_claim', {
            age_ms: Date.now() - spare.startedAt,
          })
          log(`bg claimed-spare ${req.short} (${req.source})`)
          refillSpare()
        })
        .catch((err: unknown) => {
          // sendClaim failed (spare killed in claimSpare) → cold spawn.
          // Keep claimingShorts until coldSpawn registers handle (or we abort)
          // so awaitWorkerAck never sees an empty gap after deadline.
          const code =
            err && typeof err === 'object' && 'code' in err
              ? String((err as { code?: unknown }).code)
              : undefined
          const reason =
            code === 'ENOENT'
              ? 'enoent'
              : code === 'ECONNREFUSED'
                ? 'econnrefused'
                : err instanceof Error
                  ? 'error'
                  : 'unknown'
          logEvent('tengu_bg_spare_claim_fail', {})
          log(`bg-spare claim failed (${reason}): ${errorMessage(err)}`)
          ptyAuthBySock.delete(spare.ptySock)
          try {
            spare.dispose()
          } catch {
            /* already killed */
          }
          if (closed || handles.has(req.short)) {
            claimingShorts.delete(req.short)
            return
          }
          coldSpawn(req, afterUpgrade)
          claimingShorts.delete(req.short)
        })
      return
    }

    coldSpawn(req, afterUpgrade)
  }

  /** Cold spawn (official zF.spawn) + wire lifecycle. */
  function coldSpawn(req: DispatchRequest, afterUpgrade?: boolean): void {
    if (closed || handles.has(req.short)) return
    const worker = BgWorker.spawn(
      req,
      spawnPty,
      opts?.getAuthSnapshot,
      afterUpgrade ? { afterUpgrade: true } : undefined,
    )
    handles.set(req.short, worker)
    wireWorkerLifecycle(
      handles,
      worker,
      onKeepAliveChange,
      pendingSettleWrites,
      log,
      ptyAuthBySock,
    )
    onKeepAliveChange()
    refillSpare()
    log(`bg spawned ${req.short} (${req.source})`)
  }

  // --- Kill all workers ---
  const killAll = (reap?: boolean, sig: string = 'SIGTERM'): number => {
    let count = 0
    for (const w of handles.values()) {
      if (!w.record.outcome) {
        w.kill(sig as 'SIGTERM' | 'SIGKILL')
        count++
      }
    }
    return count
  }

  // --- Ensure directories ---
  await ensureDaemonDirs()

  // P1-E7: Reload persisted per-socket PTY auth tokens before adoption & orphan reap.
  ptyAuthBySock.reload()

  // Create pty/ rv/ spare/ directories (official non-windows)
  if (process.platform !== 'win32') {
    await mkdir(getRvDir(), { recursive: true, mode: 0o700 }).catch(() => {})
    await mkdir(getPtyDir(), { recursive: true, mode: 0o700 }).catch(() => {})
    await mkdir(getSpareDir(), { recursive: true, mode: 0o700 }).catch(() => {})
  }

  // --- Clean stale dirs ---
  cleanStaleDaemonDirs()

  // --- Start control socket (SG4) ---
  const controlSocket = await startControlSocket(
    async (req, socket, remainder, addLease) => {
      return handleControlRequest(
        handles,
        handleDispatch,
        opts?.onNudge ?? (async () => false),
        killAll,
        () => adoptionComplete,
        opts?.onYield ?? (() => false),
        addLease,
        req,
        socket,
        remainder,
        log,
        claimingShorts,
      )
    },
  )

  controlSocket.onLeaseChange.subscribe(onKeepAliveChange)
  // Official: first lease arms hasDispatched then J() refill
  controlSocket.onLeaseChange.subscribe(() => {
    if (controlSocket.leaseCount() > 0 && !hasDispatched) {
      hasDispatched = true
      refillSpare()
    }
  })

  // --- Adopt workers from roster ---
  const roster = await readRoster()
  let adopted = 0
  let dead = 0
  let respawned = 0

  await Promise.all(
    Object.entries(roster.workers).map(async ([short, entry]) => {
      let worker: BgWorker | null = null
      const persistedPtyAuth = entry.ptySock
        ? ptyAuthBySock.get(entry.ptySock)
        : undefined
      try {
        worker = await BgWorker.adopt(
          short,
          entry,
          spawnPty,
          opts?.getAuthSnapshot,
          persistedPtyAuth,
        )
      } catch (e) {
        console.error('[bg] adopt error:', e)
        dead++
        return
      }

      // If adopt failed but PTY socket is alive, try unverified
      if (
        !worker &&
        entry.procStart === undefined &&
        entry.ptySock &&
        (await isSocketAlive(entry.ptySock))
      ) {
        worker = BgWorker.unverified(short, entry, persistedPtyAuth)
      }

      if (worker) {
        handles.set(short, worker)
        wireWorkerLifecycle(
          handles,
          worker,
          onKeepAliveChange,
          pendingSettleWrites,
          log,
          ptyAuthBySock,
        )
        adopted++
      } else if (entry.pendingRespawn === 'upgrade') {
        if (entry.ptySock) ptyAuthBySock.delete(entry.ptySock)
        respawned++
        handleDispatch(entry.dispatch, 0, true)
      } else {
        dead++
        // densable 2.1.248 #17 uae: process gone while supervisor was down
        // with auto-resume (no exec-exit snapshot on this leftover path).
        applyReapedJobSettle(
          short,
          'failed',
          'process gone while supervisor was down',
          { resumable: 'auto-resume' },
        )
        // Clean up sockets
        if (process.platform !== 'win32') {
          unlink(getRendezvousSockPath(short)).catch(() => {})
          if (entry.ptySock) {
            ptyAuthBySock.delete(entry.ptySock)
            unlink(entry.ptySock).catch(() => {})
            unlink(getPtyErrPath(entry.ptySock)).catch(() => {})
          }
        }
      }
    }),
  )

  if (adopted + dead + respawned > 0) {
    log(`bg adopt: adopted=${adopted} respawned=${respawned} dead=${dead}`)
  }

  // Reap orphan PTY hosts not in roster (official GmO)
  if (!roster.parseFailed) {
    await reapOrphanPtyHosts(handles, log, ptyAuthBySock)
  }
  // Reap orphan spare socks (official f3q) — only when roster parse ok.
  // Adoption finishes before refillSpare is eligible (needs adoptionComplete),
  // so heldSpare is always null here; spare socks are not yet held.
  if (!roster.parseFailed) {
    await reapOrphanSpares(handles, log, undefined, ptyAuthBySock)
    // Prune dead/reaped socket entries from the persisted PTY auth store.
    const liveSocks = new Set<string>()
    for (const w of handles.values()) {
      const entry = w.rosterEntry()
      if (entry.ptySock) liveSocks.add(entry.ptySock)
    }
    ptyAuthBySock.pruneToLiveSockets(liveSocks)
  }

  // Write initial roster
  await updateRoster(r => {
    r.workers = {}
    for (const [short, w] of handles) {
      r.workers[short] = w.rosterEntry()
    }
  }).catch(() => {})

  // --- Start dispatch watcher ---
  const watcher = await startDispatchWatcher(handleDispatch)

  adoptionComplete = true
  onKeepAliveChange()
  // Official: if (q.size > 0) w = !0; J()
  if (handles.size > 0) hasDispatched = true
  refillSpare()

  // --- Periodic tick: retire idle workers; pass refillSpare like official J ---
  let lastTickAt = Date.now()
  const tickTimer = setInterval(async () => {
    const now = Date.now()
    const drift = now - lastTickAt - TICK_INTERVAL_MS
    lastTickAt = now

    // If machine was suspended (drift > tick interval), shift grace clocks
    if (drift > TICK_INTERVAL_MS) {
      for (const w of handles.values()) {
        w.shiftGraceClocksForward(drift)
      }
      onKeepAliveChange()
      // Official still calls E() (J/refill) after clock shift
      refillSpare()
      return
    }

    const agentsViewOpen = controlSocket.hasAgentsViewLease()
    const graceMs = resolveBgRetireGraceMs({
      isAgentsViewOpen: agentsViewOpen,
      lowMem: false,
    })
    const pinned = await readPinnedSessions().catch(() => new Set<string>())

    // Respawn stale workers (version mismatch)
    for (const w of handles.values()) {
      if (pinned.has(w.dispatch.short)) {
        w.respawnIfIdleStale(pinned).catch(() => {})
      }
    }

    // Retire settled workers (with SEA #155 low-mem shedMonitoringOnly + pinned last resort)
    const isLowMem = (): boolean => {
      const thresh = getBgLowMemThresholdBytes()
      return thresh > 0 && freemem() < thresh
    }
    const lowMem = isLowMem()
    const effectiveGrace = resolveBgRetireGraceMs({
      isAgentsViewOpen: agentsViewOpen,
      lowMem,
    })
    const retireResults = await Promise.all(
      [...handles.values()].map(w =>
        w
          .retireIfSettled(effectiveGrace, pinned)
          .then(r => r.retired)
          .catch(() => false),
      ),
    )
    let retiredCount = retireResults.filter(Boolean).length
    if (retiredCount > 0) {
      log(
        `bg: retired ${retiredCount} settled worker(s) (hold window=${getBgRetireHoldHours(agentsViewOpen)}h, lowMem=${lowMem})`,
      )
    }

    if (lowMem && retiredCount === 0 && isLowMem()) {
      const shedResults = await Promise.all(
        [...handles.values()].map(w =>
          w
            .retireIfSettled(graceMs, pinned, graceMs, {
              shedMonitoringOnly: true,
            })
            .then(r => r.retired)
            .catch(() => false),
        ),
      )
      retiredCount += shedResults.filter(Boolean).length
    }

    if (lowMem && retiredCount === 0 && isLowMem()) {
      const pinnedWorkers = [...handles.values()].filter(w =>
        pinned.has(w.dispatch.short),
      )
      if (pinnedWorkers.length > 0) {
        log(
          'bg: low memory persists after shedding non-pinned — retiring pinned settled workers as a last resort',
        )
        logEvent('tengu_bg_retire_pinned_low_mem', {})
        for (const w of pinnedWorkers) {
          void w.retireIfSettled(effectiveGrace, undefined).catch(() => {})
        }
      }
    }

    onKeepAliveChange()
    // Official: E() = J at end of tick
    refillSpare()
  }, TICK_INTERVAL_MS)
  tickTimer.unref()

  log('bg manager: ready')

  return {
    handles,
    dispatch: handleDispatch,
    leaseCount: () => controlSocket.leaseCount(),
    liveHandleCount: () => {
      let count = 0
      for (const w of handles.values()) {
        if (!w.record.outcome) count++
      }
      return count
    },
    /** Official 2.1.336 (#166): count active non-settled sessions/leases (blocks macOS launchd auto-upgrade). */
    snapshotConsumerCount: () => {
      let count = controlSocket.leaseCount()
      for (const w of handles.values()) {
        if (!w.record.outcome) count++
      }
      return count
    },
    killAll,
    // densable:
    //   close:async(V)=>{let G=V?.displaced??!1;...;w.close({skipUnlink:G||V?.skipPathCleanup});
    //     ... if(!G&&o.size===0&&!x.parseFailed&&!V?.skipPathCleanup&&!windows) rm(instanceDir)
    async close(opts?: BgManagerCloseOpts) {
      const displaced = opts?.displaced ?? false
      const skipPathCleanup = opts?.skipPathCleanup ?? false
      const skipUnlink = displaced || skipPathCleanup
      closed = true
      clearInterval(tickTimer)
      watcher.close()
      // Official: dispose held spare on close
      if (heldSpare) {
        ptyAuthBySock.delete(heldSpare.ptySock)
        heldSpare.dispose()
        heldSpare = null
      }
      await controlSocket.close({ skipUnlink })
      for (const w of handles.values()) w.stop()
      await Promise.allSettled([...pendingSettleWrites])
      // Clean up instance dir if empty — densable skips when displaced/skipPathCleanup
      if (
        !displaced &&
        !skipPathCleanup &&
        handles.size === 0 &&
        !roster.parseFailed &&
        process.platform !== 'win32'
      ) {
        await rm(getDaemonInstanceDir(), {
          recursive: true,
          force: true,
        }).catch(() => {})
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Control request handler — official JmO
// ---------------------------------------------------------------------------

/** Cursor home + erase display */
const CLEAR_SCREEN = '\x1B[H\x1B[2J'
/** Erase display + cursor home (Ink's forceRedraw order) */
const CLEAR_SCREEN_ALT = '\x1B[2J\x1B[H'
/** Erase line */
const ERASE_LINE = '\x1B[2K'

async function handleControlRequest(
  handles: Map<string, BgWorker>,
  dispatch: (
    req: DispatchRequest,
    retryCount?: number,
    afterUpgrade?: boolean,
  ) => void,
  onNudge: () => Promise<boolean>,
  killAll: (reap?: boolean, sig?: string) => number,
  isReady: () => boolean,
  onYield: () => boolean,
  addLease: (socket: Socket, info: LeaseInfo | null) => void,
  req: ControlRequest,
  socket: Socket,
  remainder: Buffer,
  log: (msg: string) => void,
  /** In-flight spare claims (no handle yet) — gates awaitWorkerAck ETIMEOUT. */
  claimingShorts?: Set<string>,
): Promise<ControlResponse | null | undefined> {
  const op = req.op

  // --- Pre-adoption ops (no proto check) ---
  if (op === 'ping') {
    return {
      ok: true,
      op: 'ping',
      version: MACRO.VERSION,
      proto: PROTO_VERSION,
      profileAnchorCap: BG_PROFILE_MIN_DAEMON_CAP,
      hasGateway: isShellExportedGatewayEnv(process.env),
    }
  }
  // Official 2.1.326 #61 & #335 & #14: allow clients (`xSeSpawn`, agent view
  // resume, `claude --bare --bg`) to verify whether the running daemon carries
  // the same shell credential fingerprint / LLM gateway without exposing secrets.
  if (op === 'check-credential') {
    const requestedCred =
      typeof req.credential === 'string' ? req.credential : undefined
    const daemonAnchor = computeBgSessionCredentialAnchor(process.env)
    return {
      ok: true,
      op: 'check-credential',
      matches:
        requestedCred !== undefined &&
        daemonAnchor.credential === requestedCred,
      hasGateway: isShellExportedGatewayEnv(process.env),
    }
  }
  if (op === 'nudge') {
    return {
      ok: true,
      op: 'nudge',
      restarting: await onNudge(),
      version: MACRO.VERSION,
    }
  }
  if (op === 'yield') {
    return { ok: true, op: 'yield', yielding: onYield() }
  }
  if (op === 'lease') {
    addLease(socket, { label: req.client as string | undefined })
    socket.write(JSON.stringify({ ok: true, op: 'lease' }) + '\n')
    return null // Keep socket open
  }
  if (op === 'leases') {
    return { ok: true, op: 'leases' }
  }
  if (op === 'shutdown') {
    const reapWorkers = req.reapWorkers !== false
    const reaped = reapWorkers ? killAll(true) : 0
    return { ok: true, op: 'shutdown', reaped }
  }

  // --- Check adoption complete ---
  if (!isReady()) {
    return {
      ok: false,
      error: 'daemon starting (adoption in progress)',
      code: 'ESTARTING',
    }
  }

  // --- Proto version check ---
  const clientProto = req.proto
  if (
    typeof clientProto !== 'number' ||
    !Number.isInteger(clientProto) ||
    clientProto < MIN_PROTO_VERSION ||
    clientProto > PROTO_VERSION
  ) {
    return {
      ok: false,
      error: `proto mismatch (server=${PROTO_VERSION}, client=${clientProto}) — daemon and CLI versions differ; restart claude`,
      code: 'EPROTO',
      serverProto: PROTO_VERSION,
      serverVersion: MACRO.VERSION,
    }
  }

  // --- Dispatch ops ---
  switch (op) {
    case 'list':
      return {
        ok: true,
        op: 'list',
        jobs: Array.from(handles.values()).map(w =>
          w.isKilling || w.isRetiring ? { ...w.record, dying: true } : w.record,
        ),
      }

    case 'has': {
      const short = req.short as string
      const worker = handles.get(short)
      return {
        ok: true,
        op: 'has',
        alive: worker !== undefined && !worker.record.outcome,
        present: worker !== undefined,
      }
    }

    case 'dispatch': {
      const d = req.d as DispatchRequest
      if (!d || !d.short || !d.sessionId) {
        return { ok: false, error: 'missing dispatch fields' }
      }
      // Official 2.1.323 #1993/#1994/#1995/#2000: reconcile persisted credential
      // anchor before starting or resuming a background session so it never
      // drifts across sign-ins or named Anthropic profiles.
      if (d.launch?.mode !== 'exec') {
        const credReq = {
          short: d.short,
          source: d.source,
          launch: d.launch,
          env: { ...(d.env ?? {}) },
        }
        const credCheck = await reconcileBgJobCredentialAnchor(credReq)
        if (credCheck.refusal) {
          return {
            ok: false,
            error: credCheck.refusal,
            code: 'EAUTHANCHOR',
            reason: 'credential-anchor-refused',
          }
        }
        const effectiveWorkerEnv: Record<string, string | undefined> = {
          ...process.env,
          ...credReq.env,
        }
        applyWorkerCredentialSwitchCleanup(
          effectiveWorkerEnv,
          process.env,
          credReq.env,
        )
        const runtimeCredErr = verifyRuntimeBgCredentialAnchor(
          effectiveWorkerEnv,
          undefined,
          d.source === 'respawn' || d.launch?.mode === 'resume',
        )
        if (runtimeCredErr) {
          return {
            ok: false,
            error: runtimeCredErr,
            code: 'EAUTHANCHOR',
            reason: 'credential-anchor-refused',
          }
        }
        if (Object.keys(credReq.env).length > 0) {
          d.env = credReq.env
        }
      }
      // Official #49: forceUnresponsive kills an alive unresponsive worker before respawn
      if (d.forceUnresponsive) {
        const existing = handles.get(d.short)
        if (existing && !existing.record.outcome && !existing.isKilling) {
          existing.kill('SIGTERM', 'killed')
          const deadline = Date.now() + 3000
          while (Date.now() < deadline && handles.has(d.short)) {
            await new Promise(r => setTimeout(r, 100))
          }
          if (handles.has(d.short)) {
            return {
              ok: false,
              alive: true,
              short: d.short,
              error:
                "Couldn't stop the previous worker — supervisor may be starting, retry in a moment",
              errorCode: 'kill_unconfirmed',
            }
          }
        }
      }
      // densable Xyr core: refuse fork handoff with no materialized transcript
      // on respawn / resume before cold spawn (forceRefusalRetry bypasses).
      // Non-refuse empty path runs BJe orphan rename inside the gate; refuse
      // path may densable-gpn queue initialPrompt.
      if (
        d.source === 'respawn' ||
        d.launch?.mode === 'resume' ||
        d.forceRefusalRetry
      ) {
        const state = readBgJobState(d.short)
        const {
          evaluateRespawnTranscriptGate,
          probeResumeTranscript,
          queueRespawnInitialPrompt,
          resolveRespawnLaunchPrompt,
          sanitizeQueuedPrompt,
          clearQueuedPrompt,
        } = await import('./transcriptProbe.js')
        const jobSessionId = state?.sessionId ?? d.sessionId
        const storedResumeSessionId =
          state?.resumeSessionId ??
          (d.launch?.mode === 'resume'
            ? (d.launch.sessionId ?? d.sessionId)
            : d.sessionId)
        // Official 2.1.352 (#287): for a background copy created with
        // `claude --bg --resume <origId>` (`storedResumeSessionId !== jobSessionId`),
        // probe the copy's OWN transcript first:
        // - If it HAS messages, resume the copy's own sessionId (no fork).
        // - If it has NOT materialized yet (restarted before its first turn),
        //   resume `storedResumeSessionId` WITH `fork: true` so the copy keeps
        //   the full source conversation under its own session ID.
        const isBgResumeCopy =
          storedResumeSessionId !== undefined &&
          storedResumeSessionId !== jobSessionId
        const ownCopyProbe = isBgResumeCopy
          ? await probeResumeTranscript(
              jobSessionId,
              state?.cwd ?? d.cwd,
              state?.linkScanPath,
            )
          : undefined
        const ownCopyMaterialized = ownCopyProbe?.hasMessages === true
        const resumeSessionId = ownCopyMaterialized
          ? jobSessionId
          : storedResumeSessionId
        const gate = await evaluateRespawnTranscriptGate({
          short: d.short,
          sessionId: jobSessionId,
          resumeSessionId,
          cwd: state?.cwd ?? d.cwd,
          bgIsolation: state?.bgIsolation ?? d.isolation ?? 'none',
          linkScanPath: state?.linkScanPath,
          force: d.force === true,
          forceRefusalRetry: d.forceRefusalRetry === true,
          forceFreshPrompt: d.launch?.mode === 'prompt',
          deadEpochReapedAt: state?.deadEpochReapedAt,
        })
        if (!gate.allow) {
          const deadEpoch = gate.errorCode === 'dead_epoch_transcript_gone'
          log(
            deadEpoch
              ? `bg: respawn of ${d.short} refused — dead-epoch row whose transcript is gone`
              : `bg: respawn of ${d.short} refused — fork handoff whose own transcript never materialized`,
          )
          // densable gpn: queue initialPrompt on fork refuse only (not dead-epoch)
          let queued = false
          const initialPrompt =
            d.initialPrompt ??
            (typeof d.intent === 'string' && d.intent.trim()
              ? d.intent
              : undefined)
          if (!deadEpoch && initialPrompt && state) {
            queued = await queueRespawnInitialPrompt(
              d.short,
              state,
              initialPrompt,
            )
          }
          return {
            ok: false,
            error: gate.error,
            errorCode: gate.errorCode,
            code: gate.errorCode,
            queued,
          }
        }

        // densable Xyr `$` / gpn consume (job_respawn path only — not /resume picker):
        //   w = hasMessages; N = resumeSessionId !== job.sessionId
        //   $ = initialPrompt ?? queuedPrompt ?? (w||N ? undefined : intent)
        //   D = [...R?["--resume",id]:[], ...$?["--",$]:[]]
        //   success → queuedPrompt: void 0
        if (d.source === 'respawn' || d.forceRefusalRetry || d.force) {
          const hasMessages = gate.probe.hasMessages
          // SEA N: resume id points at a different session than the job's own
          const resumePointsElsewhere =
            state?.resumeSessionId !== undefined &&
            state.resumeSessionId !== jobSessionId
          // SEA oe / Ee: empty-transcript fresh respawn (bgIsolation==="none" & !exec & !resumePointsElsewhere)
          const execIntent =
            state?.template === 'exec' &&
            (state.respawnFlags?.length ?? 0) === 0
              ? state.intent
              : undefined
          // Official 2.1.345 (#150): never replay an exec shell command that has
          // already run (bail with tengu_bg_respawn_unconfirmed_bail).
          if (
            execIntent &&
            (state?.firstTerminalAt || state?.state === 'done')
          ) {
            log(
              `bg: respawn of ${d.short} bailed — exec command already ran (preventing duplicate shell execution)`,
            )
            logEvent('tengu_bg_respawn_unconfirmed_bail', {
              reason:
                'exec_already_ran' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
            })
            return {
              ok: false,
              error:
                'Shell command already ran — refusing to replay on respawn',
              errorCode: 'exec_already_ran',
            }
          }
          const isolation = state?.bgIsolation ?? d.isolation ?? 'none'
          const freshNoTranscript =
            !hasMessages &&
            (d.forceRefusalRetry === true ||
              (!execIntent && isolation === 'none' && !resumePointsElsewhere))
          const skipIntentReplay =
            hasMessages || resumePointsElsewhere || freshNoTranscript
          const sanitizedQueued = state
            ? sanitizeQueuedPrompt(state)
            : undefined
          if (sanitizedQueued !== state?.queuedPrompt) {
            log(
              `bg: respawn of ${d.short} — the saved reply starts with / or !, so no restart sends it`,
            )
          }
          const rawResolvedPrompt = resolveRespawnLaunchPrompt({
            initialPrompt: d.initialPrompt,
            queuedPrompt: sanitizedQueued,
            intent:
              typeof d.intent === 'string' && d.intent.trim()
                ? d.intent
                : state?.intent,
            skipIntentReplay,
            keepQueuedPrompt: Boolean(
              (d as unknown as Record<string, unknown>).keepQueuedPrompt,
            ),
          })
          // Official 2.1.345 (#150, #206): suppress replay if prompt matches
          // CLAUDE_BG_CARRIED_PROMPTS_SHA256 or job was parked_at_restart.
          const extraMeta = d as unknown as Record<string, unknown>
          const carriedSha =
            typeof extraMeta.carriedPromptsSha256 === 'string'
              ? extraMeta.carriedPromptsSha256
              : d.env?.[CLAUDE_BG_CARRIED_PROMPTS_SHA256_ENV]
          const parkedAtRestart = extraMeta.parked_at_restart === true
          const suppressCheck = shouldSuppressReplayedRespawnPrompt({
            candidatePrompt: rawResolvedPrompt,
            carriedPromptsSha256: carriedSha,
            parkedAtRestart,
            isExecMode: Boolean(execIntent),
            hasExecutedBefore: Boolean(state?.firstTerminalAt),
          })
          const resolvedPrompt = suppressCheck.suppress
            ? undefined
            : rawResolvedPrompt
          if (resolvedPrompt) {
            d.env = {
              ...(d.env ?? {}),
              [CLAUDE_BG_CARRIED_PROMPTS_SHA256_ENV]: hashCarriedPrompts([
                resolvedPrompt,
              ]),
            }
          }
          // densable R = w && !x (x=exec). Local: resume when messages and not force-fresh.
          const useResume = hasMessages && !d.forceRefusalRetry && !d.force
          // densable D: only append `-- $` when $ is defined. Never trust
          // client launch.args for intent replay when $ is void 0 (w||N).
          const promptArgs = resolvedPrompt
            ? (['--', resolvedPrompt] as string[])
            : []
          if (useResume) {
            const baseFlags = d.launch?.flagArgs ?? d.respawnFlags ?? []
            const shouldReplyOnResume =
              Boolean(d.replyOnResume) &&
              !resolvedPrompt &&
              !baseFlags.includes('--reply-on-resume')
            d.launch = resolveBgCopyRespawnLaunch({
              jobSessionId,
              storedResumeSessionId,
              ownCopyMaterialized,
              existingLaunch: d.launch,
              baseFlags,
              shouldReplyOnResume,
              promptArgs,
            })
          } else {
            d.launch = {
              mode: 'prompt',
              args: promptArgs,
              flagArgs: d.launch?.flagArgs ?? d.respawnFlags,
            }
          }
          if (state?.queuedPrompt !== undefined) {
            await clearQueuedPrompt(d.short)
          }
        }
        // Official 2.1.323 #2127: clear stale earlier-turn blocked/needs/detail
        // status when a background session is resumed or respawned.
        const currentState = readBgJobState(d.short)
        if (
          currentState &&
          (currentState.tempo === 'blocked' ||
            currentState.needs !== undefined ||
            currentState.block !== undefined ||
            currentState.state !== 'working')
        ) {
          writeBgJobState(d.short, {
            ...currentState,
            state: 'working',
            tempo: 'active',
            needs: undefined,
            block: undefined,
            detail: 'starting\u2026',
            updatedAt: new Date().toISOString(),
          })
        }
      }
      dispatch(d)
      // Wait for worker to acknowledge (await-ack pattern)
      return awaitWorkerAck(
        handles,
        socket,
        'dispatch',
        d.short,
        d.nonce,
        req.timeoutMs as number | undefined,
        claimingShorts,
      )
    }

    case 'await-ack':
      return awaitWorkerAck(
        handles,
        socket,
        'await-ack',
        req.short as string,
        req.nonce as string | undefined,
        req.timeoutMs as number | undefined,
        claimingShorts,
      )

    case 'reply': {
      const short = req.short as string
      const nextTurn = req.nextTurn === true
      const worker = handles.get(short)
      if (
        !worker ||
        worker.isRetiring ||
        worker.isKilling ||
        worker.record.outcome
      ) {
        return {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
        }
      }
      if (nextTurn && worker.record.cliVersion !== MACRO.VERSION) {
        return {
          ok: false,
          error: 'it runs a different Claude Code build',
          code: 'ESKEW',
        }
      }
      if (!(await worker.reply(req.text as string, { nextTurn }))) {
        return {
          ok: false,
          error:
            "job isn't accepting replies — it may be in a non-interactive state",
          code: 'ENOREPLY',
        }
      }
      return { ok: true, op: 'reply' }
    }

    case 'kill': {
      const short = req.short as string
      const worker = handles.get(short)
      if (!worker) {
        return {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
        }
      }
      if (worker.dispatch.launch.mode === 'exec' && worker.record.outcome) {
        handles.delete(short)
        return { ok: true, op: 'kill' }
      }
      worker.kill((req.signal as 'SIGTERM' | 'SIGKILL') ?? 'SIGTERM')
      return { ok: true, op: 'kill' }
    }

    case 'respawn-stale': {
      const short = req.short as string
      const worker = handles.get(short)
      if (!worker) {
        return {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
        }
      }
      const result = await worker.respawnIfIdleStale(undefined, 'attach')
      return { ok: true, op: 'respawn-stale', ...result }
    }

    case 'resize': {
      const short = req.short as string
      const worker = handles.get(short)
      if (!worker) {
        return {
          ok: false,
          error: 'job not found — it may have already exited',
          code: 'ENOJOB',
        }
      }
      if (req.attachId) {
        const attacher = worker.attachers.get(req.attachId as string)
        if (!attacher) return { ok: true, op: 'resize' }
        attacher.cols = req.cols as number
        attacher.rows = req.rows as number
        if (attacher.repaint) attacher.repaint()
        return { ok: true, op: 'resize' }
      }
      worker.resize(req.cols as number, req.rows as number)
      return { ok: true, op: 'resize' }
    }

    case 'stop': {
      const short = req.short as string
      const worker = handles.get(short)
      if (!worker) return { ok: false, error: 'job not found', code: 'ENOJOB' }
      worker.kill('SIGTERM')
      return { ok: true, op: 'stop' }
    }

    case 'retire-empty-quit': {
      // Official 2.1.326 #340: immediately retire an empty conversation on
      // Ctrl+C×2, Ctrl+D×2, or `/exit` after `←` instead of waiting 5 minutes.
      const short = req.short as string
      const worker = handles.get(short)
      if (!worker) return { ok: false, error: 'job not found', code: 'ENOJOB' }
      const res = await worker.retireIfSettled(0, undefined, 0, {
        immediateOnEmptyQuit: true,
      })
      return { ok: true, op: 'retire-empty-quit', ...res }
    }

    case 'attach':
      return await handleAttachOp(
        handles,
        dispatch,
        req,
        socket,
        remainder,
        addLease,
        log,
      )

    case 'subscribe':
      return handleSubscribeOp(handles, req, socket, addLease)

    case 'ensure-spare':
      return { ok: true, op: 'ensure-spare' }

    case 'permission-response':
      return { ok: true, op: 'permission-response' }

    default:
      return { ok: false, error: `unknown op: ${op}`, code: 'EUNKNOWN' }
  }
}

// ---------------------------------------------------------------------------
// Attach op handler — official case "attach" in JmO
// ---------------------------------------------------------------------------

/**
 * densable liveTranscriptPath / resume launch.transcriptPath resolution.
 * Prefer projects/<hash>/<sessionId>.jsonl under CLAUDE_CONFIG_DIR.
 *
 * densable 2.1.214 #30: only accept regular files — a directory named
 * `*.jsonl` (or unreadable non-file) must not shadow the real transcript.
 */
function isRegularTranscriptFile(path: string): boolean {
  try {
    const { statSync } = require('fs') as typeof import('fs')
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function resolveAttachTranscriptPath(worker: BgWorker): string | undefined {
  const launch = worker.dispatch.launch
  // densable: resume launch may carry explicit transcriptPath (typed loosely)
  const launchAny = launch as {
    mode: string
    sessionId?: string
    transcriptPath?: string
  }
  if (
    typeof launchAny.transcriptPath === 'string' &&
    launchAny.transcriptPath.length > 0 &&
    isRegularTranscriptFile(launchAny.transcriptPath)
  ) {
    return launchAny.transcriptPath
  }
  const sessionId =
    (launch.mode === 'resume' ? launch.sessionId : undefined) ||
    worker.record.sessionId ||
    worker.dispatch.sessionId
  if (!sessionId) return undefined
  // Absolute snapshot path (keepParent fork)
  if (
    sessionId.endsWith('.jsonl') ||
    sessionId.includes('/') ||
    sessionId.includes('\\')
  ) {
    return isRegularTranscriptFile(sessionId) ? sessionId : undefined
  }
  try {
    const projectsDir = join(getClaudeConfigHomeDir(), 'projects')
    // Synchronous scan — attach path must not await.
    const { readdirSync } = require('fs') as typeof import('fs')
    for (const d of readdirSync(projectsDir)) {
      const candidate = join(projectsDir, d, `${sessionId}.jsonl`)
      if (isRegularTranscriptFile(candidate)) return candidate
    }
  } catch {
    // ignore
  }
  return undefined
}

async function handleAttachOp(
  handles: Map<string, BgWorker>,
  dispatch: (
    req: DispatchRequest,
    retryCount?: number,
    afterUpgrade?: boolean,
  ) => void,
  req: ControlRequest,
  socket: Socket,
  remainder: Buffer,
  addLease: (socket: Socket, info: LeaseInfo | null) => void,
  log: (msg: string) => void,
): Promise<ControlResponse | null> {
  const short = req.short as string
  const worker = handles.get(short)

  if (
    !worker ||
    worker.isKilling ||
    (worker.record.outcome && worker.dispatch.launch.mode !== 'exec')
  ) {
    return {
      ok: false,
      error: 'job not found — it may have already exited',
      code: 'ENOJOB',
    }
  }
  if (worker.isUnverified) {
    return {
      ok: false,
      error:
        'worker is live but supervisor could not verify its identity — try restarting the supervisor to re-adopt',
      code: 'EUNVERIFIED',
    }
  }
  if (worker.isRetiring) {
    return {
      ok: false,
      error: 'job is retiring; retry attach',
      code: 'ERESPAWNING',
    }
  }
  // densable 2.1.247: failIfHostExited("attach") → EHOSTDEAD (fn/pn).
  if (await worker.failIfHostExited('attach')) {
    return {
      ok: false,
      error: hostDeadAttachError(worker.dispatch.launch.mode),
      code: EHOSTDEAD,
    }
  }

  const cols = (req.cols as number) || 120
  const rows = (req.rows as number) || 30
  const attachId = (req.attachId as string) ?? socket
  const holdingFrame = req.holdingFrame as boolean | undefined
  const caps = req.caps as
    | { colorLevel?: number; systemTheme?: string }
    | undefined

  // densable: cold-attach Nia preview while worker is still booting.
  // isBooting ≈ phase not running / pid 0 / state starting|resuming|adopted.
  const isBooting =
    worker.getPhase().kind !== 'running' ||
    worker.record.pid === 0 ||
    worker.record.state === 'starting' ||
    worker.record.state === 'resuming' ||
    worker.record.state === 'adopted'
  const liveTranscriptPath = resolveAttachTranscriptPath(worker)
  let cachedPreview: string | null = null
  if (holdingFrame !== true && isBooting && liveTranscriptPath) {
    // densable Nia(path, cols, rows, { colorLevel, theme })
    cachedPreview = formatColdAttachTranscriptPreview(
      liveTranscriptPath,
      cols,
      rows,
      {
        colorLevel: caps?.colorLevel,
        theme: caps?.systemTheme,
        systemTheme: caps?.systemTheme,
      },
    )
  }

  // Send ack with initial state (densable includes cached flag)
  addLease(socket, null)
  socket.write(
    JSON.stringify({
      ok: true,
      op: 'attach',
      decModes: worker.decModeSnapshot(),
      via: worker.via,
      tempo: worker.record.tempo,
      state: worker.record.state,
      cached: cachedPreview !== null,
    }) + '\n',
  )
  if (cachedPreview !== null && !socket.destroyed) {
    socket.write(paintColdAttachPreview(cachedPreview))
  }
  void caps

  // Buffering: collect output until we see clear-screen or timeout
  let outputBuffer: string[] | null = []
  let bufferBytes = 0
  let lastChunk = ''
  let cancelRepaint = () => {}
  let stallTimer: ReturnType<typeof setInterval> | undefined
  let stallCount = 0
  let gotOutput = false

  const flushBuffer = (send: boolean) => {
    if (outputBuffer === null) return
    const buf = outputBuffer
    outputBuffer = null
    clearTimeout(flushTimeout)
    if (send && !socket.destroyed) {
      for (const chunk of buf) socket.write(chunk)
    }
  }

  const flushTimeout = setTimeout(() => {
    const isEmpty = outputBuffer !== null && bufferBytes === 0
    // densable: hold stall text when holdingFrame OR cached preview already painted
    const shouldHold =
      isEmpty && (holdingFrame === true || cachedPreview !== null)

    if (!shouldHold) flushBuffer(true)

    if (isEmpty && !socket.destroyed) {
      // Session hasn't produced output yet — show waiting message
      if (!shouldHold) {
        const state = worker.record.state
        const msg =
          state === 'starting' ||
          state === 'resuming' ||
          state === 'adopted' ||
          state === 'crashed'
            ? COLD_ATTACH_ONCE_READY
            : ATTACH_WAITING_REDRAW
        socket.write(`${CLEAR_SCREEN}${ERASE_LINE}\n  \x1B[2m${msg}\x1B[0m\n`)
      }

      // Periodic repaint attempts + Official 2.1.337 (#318) attach stall watchdog
      const stallTickMs = 1000
      const stallThresholdMs = (() => {
        const envVal = process.env.CLAUDE_CODE_BG_ATTACH_STALL_MS
        if (envVal !== undefined) {
          const parsed = Number(envVal)
          if (Number.isFinite(parsed) && parsed >= 0) return parsed
        }
        return getFeatureValue_CACHED_MAY_BE_STALE(
          'tengu_bg_attach_stall_ms',
          5000,
        )
      })()
      const stallThresholdTicks =
        stallThresholdMs === 0
          ? 0
          : Math.max(
              2,
              Math.ceil(Math.max(2000, stallThresholdMs) / stallTickMs),
            )
      const ATTACH_STALL_MAX_RESPAWNS = 2
      const stallWatchdog: AttachStallWatchdogState = {
        stallCount: 0,
        lastTickAt: Date.now(),
        wasBootingOrSpawnPending: worker.isBooting || worker.isSpawnPending,
      }
      stallTimer = setInterval(() => {
        const { shouldRespawn } = stepAttachStallWatchdog(stallWatchdog, {
          nowMs: Date.now(),
          tickMs: stallTickMs,
          threshold: stallThresholdTicks,
          isBooting: worker.isBooting,
          isSpawnPending: worker.isSpawnPending,
          isKilling: worker.isKilling,
          isRetiring: worker.isRetiring,
          heldOnSignIn: worker.heldOnSignIn,
          isExecMode: worker.dispatch.launch.mode === 'exec',
        })
        stallCount = stallWatchdog.stallCount
        if (shouldRespawn) {
          clearStall()
          cancelRepaint()
          const prevRespawns = worker.dispatch.attachStallRespawns ?? 0
          if (prevRespawns >= ATTACH_STALL_MAX_RESPAWNS) {
            logEvent('tengu_bg_attach_stall_gave_up', {
              stall_count: stallCount,
              respawns: prevRespawns,
            })
            if (!socket.destroyed) {
              socket.write(
                encodeDetachMsg(
                  'ESTALLED: Session stopped responding after respawn attempts',
                ),
              )
              socket.end()
            }
            return
          }
          logEvent('tengu_bg_attach_stall_respawn', {
            stall_count: stallCount,
            attempt: prevRespawns + 1,
          })
          if (!socket.destroyed) {
            socket.write(
              encodeDetachMsg('ERESPAWNING: Respawning stalled session'),
            )
            socket.end()
          }
          worker.kill('SIGTERM')
          dispatch({
            ...worker.dispatch,
            source: 'respawn',
            attachStallRespawns: prevRespawns + 1,
          })
          return
        }
        const attacher = worker.attachers.get(attachId)
        cancelRepaint()
        cancelRepaint = worker.resizeForRepaint(
          attacher?.cols ?? cols,
          attacher?.rows ?? rows,
        )
      }, stallTickMs)
      stallTimer.unref()
    }
  }, 500)

  const clearStall = () => {
    if (stallTimer) {
      clearInterval(stallTimer)
      stallTimer = undefined
    }
  }

  // Stream output to attacher
  const unsubStream = worker.onStream.subscribe((data: string) => {
    if (socket.destroyed) return
    gotOutput = true

    if (outputBuffer !== null) {
      const combined = lastChunk + data
      if (
        combined.includes(CLEAR_SCREEN) ||
        combined.includes(CLEAR_SCREEN_ALT) ||
        combined.includes(CLEAR_SCREEN.slice(0, 3) + ERASE_LINE)
      ) {
        clearStall()
        cancelRepaint()
        flushBuffer(false)
        if (socket.writableLength <= MAX_REQUEST_SIZE) socket.write(data)
        else socket.destroy()
        return
      }
      outputBuffer.push(data)
      bufferBytes += data.length
      lastChunk = combined.slice(-6)
      if (bufferBytes > 65536) flushBuffer(true)
      return
    }

    clearStall()
    if (socket.writableLength > MAX_REQUEST_SIZE) {
      socket.destroy()
      return
    }
    socket.write(data)
  })

  const unsubRepaintDone = worker.onRepaintDone.subscribe(() => {
    cancelRepaint()
    flushBuffer(true)
  })

  // Kick existing attacher with same ID (Windows)
  if (process.platform === 'win32') {
    for (const a of worker.attachers.values()) a.kick()
  }

  // Register this attacher
  worker.attachers.set(attachId, {
    cols,
    rows,
    caps: req.caps as Record<string, unknown> | undefined,
    kick: () => {
      if (stallTimer) clearInterval(stallTimer)
      cancelRepaint()
      unsubStream()
      unsubRepaintDone()
      socket.removeAllListeners('data')
      if (!socket.destroyed) {
        socket.write(
          encodeDetachMsg('EKICKED: Session opened in another window'),
        )
        socket.end()
      }
      worker.attachers.delete(attachId)
    },
  })

  worker.noteActivity()
  worker.seedFocus(true)
  worker.sendAttacherCaps((req.caps as Record<string, unknown>) ?? null)

  // Exec mode: replay ring immediately
  let onSettleHandler: (() => void) | undefined
  if (worker.dispatch.launch.mode === 'exec') {
    socket.write(CLEAR_SCREEN + ERASE_LINE)
    for (const chunk of worker.ringSnapshot()) socket.write(chunk)
    flushBuffer(false)

    onSettleHandler = () => {
      const attacher = worker.attachers.get(attachId)
      if (socket.destroyed || !attacher) return
      const label =
        worker.record.outcome === 'done'
          ? 'done'
          : worker.record.outcome === 'killed'
            ? 'stopped'
            : 'failed'
      const footer = `\r\n\x1B[2m— ${label} · Ctrl+Z to return —\x1B[0m\r\n`
      socket.write(footer)
      attacher.repaint = () => {
        if (socket.destroyed) return
        socket.write(CLEAR_SCREEN + ERASE_LINE)
        for (const chunk of worker.ringSnapshot()) socket.write(chunk)
        socket.write(footer)
      }
    }

    if (worker.record.outcome) {
      onSettleHandler()
      socket.once('close', () => {
        clearTimeout(flushTimeout)
        unsubStream()
        unsubRepaintDone()
        worker.attachers.delete(attachId)
      })
      return null
    }
  }

  // Trigger initial repaint
  cancelRepaint = worker.resizeForRepaint(cols, rows)

  // Subscribe to settle
  const unsubSettle = worker.onSettle.subscribe(() => {
    if (onSettleHandler && worker.record.outcome !== 'killed') {
      onSettleHandler()
      return
    }
    socket.end()
  })

  // Forward input from attacher to worker
  const decoder = new StringDecoder('utf8')
  if (remainder.length) worker.write(decoder.write(remainder))
  socket.on('data', (chunk: Buffer) => worker.write(decoder.write(chunk)))

  // Handle attacher disconnect
  socket.once('close', () => {
    if (stallTimer) clearInterval(stallTimer)
    cancelRepaint()
    flushBuffer(false)
    unsubStream()
    unsubSettle()
    unsubRepaintDone()
    if (!worker.attachers.delete(attachId)) return
    const trailing = decoder.end()
    if (trailing) worker.write(trailing)

    if (worker.attachers.size > 0) {
      const last = [...worker.attachers.values()].at(-1)!
      worker.resizeForRepaint(last.cols, last.rows)
      worker.sendAttacherCaps(last.caps ?? null)
    } else {
      worker.seedFocus(false)
      worker.sendAttacherCaps(null)
    }
  })

  return null // Socket ownership transferred
}

// ---------------------------------------------------------------------------
// Subscribe op handler — official case "subscribe" in JmO
// ---------------------------------------------------------------------------

function handleSubscribeOp(
  handles: Map<string, BgWorker>,
  req: ControlRequest,
  socket: Socket,
  addLease: (socket: Socket, info: LeaseInfo | null) => void,
): ControlResponse | null {
  const short = req.short as string
  const worker = handles.get(short)
  if (!worker) {
    return {
      ok: false,
      error: 'job not found — it may have already exited',
      code: 'ENOJOB',
    }
  }

  addLease(socket, null)

  // Send snapshot
  writeJsonLine(socket, {
    type: 'snapshot',
    record: worker.record,
    streamTail: worker.tail((req.tail as number) ?? 200),
  })

  // If already settled, send immediately and close
  if (worker.record.outcome) {
    writeJsonLine(socket, { type: 'settled', outcome: worker.record.outcome })
    socket.end()
    return null
  }

  // Stream updates
  const unsubs = [
    worker.onStream.subscribe((line: string) => {
      writeJsonLine(socket, { type: 'stream', line })
    }),
    worker.onState.subscribe((patch: Record<string, unknown>) => {
      writeJsonLine(socket, { type: 'state', patch })
    }),
    worker.onSettle.subscribe((outcome: string) => {
      writeJsonLine(socket, { type: 'settled', outcome })
      socket.end()
    }),
  ]

  socket.on('close', () => {
    for (const u of unsubs) u()
  })

  return null // Socket ownership transferred
}

// ---------------------------------------------------------------------------
// Await-ack helper — official yG4
// Waits for a worker to appear and emit its first state update.
// ---------------------------------------------------------------------------

/**
 * Default ack budget must cover local claimSpare await sendClaim (~5s retries)
 * + cold spawn / wire. densable oAp sees a handle immediately (fire-and-forget
 * D3q); our product await needs headroom past sendClaim alone.
 */
const DEFAULT_WORKER_ACK_TIMEOUT_MS = 12_000

function awaitWorkerAck(
  handles: Map<string, BgWorker>,
  socket: Socket,
  op: string,
  short: string,
  nonce: string | undefined,
  timeoutMs: number | undefined,
  /** Local product: shorts with claimSpare in flight (no handle yet). */
  claimingShorts?: Set<string>,
): ControlResponse | null {
  // densable oAp polls for handle. Local used to return ok:true immediately
  // when worker missing — that ghost-acked claimSpare before sendClaim, so
  // left-arrow disowned while spare never started. Poll until handle or timeout.
  // While claimingShorts has short, treat as "in flight" (do not ETIMEOUT early
  // solely because handles is empty mid-sendClaim).
  const timeout = timeoutMs ?? DEFAULT_WORKER_ACK_TIMEOUT_MS
  const deadline = Date.now() + timeout
  let done = false
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let unsub: (() => void) | undefined
  let unsubSettle: (() => void) | undefined

  const finish = (resp: ControlResponse) => {
    if (done) return
    done = true
    if (pollTimer !== undefined) clearTimeout(pollTimer)
    unsub?.()
    unsubSettle?.()
    respond(socket, resp)
  }

  const checkNonceConflict = (worker: BgWorker): ControlResponse | null => {
    const workerNonce = (worker.record as { nonce?: string }).nonce
    if (
      nonce !== undefined &&
      workerNonce !== undefined &&
      workerNonce !== nonce
    ) {
      const live =
        !worker.record.outcome && !worker.isKilling && !worker.isRetiring
      if (live) {
        return {
          ok: false,
          op,
          short,
          code: 'EALIVE',
          alive: true,
          error: `Session ${short} is already running — \`claude attach ${short}\` to join it`,
        }
      }
      return {
        ok: false,
        op,
        short,
        code: 'ESTALE',
        error:
          'a previous dispatch with this id is still being cleaned up — retry in a moment',
      }
    }
    return null
  }

  const attachToWorker = (worker: BgWorker): void => {
    const conflict = checkNonceConflict(worker)
    if (conflict) {
      finish(conflict)
      return
    }

    if (worker.record.pid > 0) {
      finish({ ok: true, op, short, pid: worker.record.pid })
      return
    }

    unsub = worker.onState.subscribe((patch: Record<string, unknown>) => {
      if (patch.pid) {
        finish({ ok: true, op, short, pid: patch.pid as number })
      }
    })

    unsubSettle = worker.onSettle.subscribe(() => {
      finish({
        ok: true,
        op,
        short,
        settled: worker.record.outcome,
      })
    })

    if (worker.record.pid > 0) {
      finish({ ok: true, op, short, pid: worker.record.pid })
    }
  }

  const poll = (): void => {
    if (done || socket.destroyed) return
    const worker = handles.get(short)
    if (worker) {
      attachToWorker(worker)
      return
    }
    const stillClaiming = claimingShorts?.has(short) === true
    if (Date.now() >= deadline && !stillClaiming) {
      finish({
        ok: false,
        op,
        short,
        timeout: true,
        code: 'ETIMEOUT',
        error: 'worker ack timeout',
      })
      return
    }
    // Mid-claim past nominal deadline: keep polling a bit, hard-cap +5s so a
    // stuck claimingShort never hangs the control socket forever.
    if (Date.now() >= deadline + 5_000) {
      finish({
        ok: false,
        op,
        short,
        timeout: true,
        code: 'ETIMEOUT',
        error: 'worker ack timeout (claim still in flight)',
      })
      return
    }
    pollTimer = setTimeout(poll, 25)
    pollTimer.unref?.()
  }

  socket.once('close', () => {
    if (done) return
    done = true
    if (pollTimer !== undefined) clearTimeout(pollTimer)
    unsub?.()
    unsubSettle?.()
  })

  const existing = handles.get(short)
  if (existing) {
    attachToWorker(existing)
  } else {
    pollTimer = setTimeout(poll, 25)
    pollTimer.unref?.()
  }

  return null // Always async respond via finish()
}

// ---------------------------------------------------------------------------
// Max request size constant (shared with attach)
// ---------------------------------------------------------------------------

const MAX_REQUEST_SIZE = 1_048_576

// ---------------------------------------------------------------------------
// Public dispatch helper (for FleetView / CLI)
// ---------------------------------------------------------------------------

/**
 * densable BF_ / yNo failure shape — `alive:true` when short is already
 * running (short-alive / EALIVE). Left-arrow queues only when `!alive`.
 */
export type AttachStallWatchdogState = {
  stallCount: number
  lastTickAt: number
  wasBootingOrSpawnPending: boolean
}

export type AttachStallTickInput = {
  nowMs: number
  tickMs: number
  threshold: number
  isBooting: boolean
  isSpawnPending: boolean
  isKilling: boolean
  isRetiring: boolean
  heldOnSignIn: boolean
  isExecMode: boolean
}

/**
 * Official 2.1.337 (#318) `chunk-z0kf9brn.js@31300`:
 * - Reset stall count on clock jump (`elapsed > tickMs * 3`).
 * - Track `wasBootingOrSpawnPending` (`we`) so slow-starting workers keep
 *   `stallCount === 0` while booting/spawning AND on the grace tick right after.
 * - Never trigger stall respawn when `heldOnSignIn`, killing, retiring, or exec mode.
 */
export function stepAttachStallWatchdog(
  state: AttachStallWatchdogState,
  input: AttachStallTickInput,
): { shouldRespawn: boolean } {
  const elapsed = input.nowMs - state.lastTickAt
  state.lastTickAt = input.nowMs
  if (elapsed > input.tickMs * 3) {
    state.stallCount = 0
  }
  const bootingNow = input.isBooting || input.isSpawnPending
  state.stallCount =
    bootingNow || state.wasBootingOrSpawnPending ? 0 : state.stallCount + 1
  state.wasBootingOrSpawnPending = bootingNow

  const shouldRespawn =
    input.threshold > 0 &&
    state.stallCount >= input.threshold &&
    !input.isKilling &&
    !input.isRetiring &&
    !input.heldOnSignIn &&
    !input.isExecMode

  return { shouldRespawn }
}

export type SubmitDispatchError = Error & {
  alive?: boolean
  reason?: string
  short?: string
  code?: string
}

export function isSubmitDispatchAliveError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'alive' in err &&
    (err as { alive?: unknown }).alive === true
  )
}

function throwSubmitDispatchError(
  message: string,
  opts?: {
    alive?: boolean
    reason?: string
    short?: string
    code?: string
  },
): never {
  const err = new Error(message) as SubmitDispatchError
  err.name = 'SubmitDispatchError'
  if (opts?.alive !== undefined) err.alive = opts.alive
  if (opts?.reason !== undefined) err.reason = opts.reason
  if (opts?.short !== undefined) err.short = opts.short
  if (opts?.code !== undefined) err.code = opts.code
  throw err
}

/**
 * Create and submit a dispatch request.
 * densable xSe/Uq_ shell (gate → mkdir tmp → seed → isa → rescue).
 * On short-alive (EALIVE) throws with `alive:true` — no file fallback.
 */
export async function submitDispatch(opts: {
  intent: string
  name?: string
  agent?: string
  /**
   * densable routine field (separate from agent/template) — Fleet @routine.
   */
  routine?: string
  /**
   * densable n.exec — bash `!cmd` body. When set, launch.mode=exec via $F_.
   * Mutually exclusive with resumeSessionId for launch shape.
   */
  exec?: string
  cwd?: string
  extraArgs?: string[]
  /** densable argv for e6_ gate (shell `--bg` path). */
  argv?: string[]
  source?: string
  sessionId?: string
  /** Resume an existing transcript in a newly forked background session. */
  resumeSessionId?: string
  forkSession?: boolean
  /**
   * Official Sj4 providedSessionId — use this as the new forked job id so
   * A8q-written state (short = id.slice(0,8)) matches the spawn.
   */
  providedSessionId?: string
  /** Official isolation / worktree handoff for left-arrow adopt. */
  isolation?: 'worktree' | 'none'
  worktree?: { path: string }
  /** Bridge reattach env (CLAUDE_BRIDGE_REATTACH_*) — official rit(). */
  env?: Record<string, string>
  reattachEnv?: Record<string, string>
  /**
   * Official aAf → BF_ env: CLAUDE_BG_SESSION_PERMISSION_RULES JSON +
   * CLAUDE_BG_MEMORY_TOGGLED_OFF=1 for bg worker inherit.
   */
  sessionPermissionRules?: { allow: string[]; deny: string[] }
  memoryToggledOff?: boolean
  bgIsolation?: 'none' | 'worktree' | 'default'
}): Promise<{ short: string; sessionId: string }> {
  const { xSeSpawn } = await import('./xSeSpawn.js')
  const result = await xSeSpawn({
    intent: opts.intent,
    name: opts.name,
    agent: opts.agent,
    routine: opts.routine,
    exec: opts.exec,
    cwd: opts.cwd,
    extraArgs: opts.extraArgs,
    argv: opts.argv,
    source: opts.source || 'fleet',
    sessionId: opts.sessionId,
    resumeSessionId: opts.resumeSessionId,
    forkSession: opts.forkSession,
    providedSessionId: opts.providedSessionId,
    isolation: opts.isolation,
    worktree: opts.worktree,
    env: opts.env,
    reattachEnv: opts.reattachEnv,
    sessionPermissionRules: opts.sessionPermissionRules,
    memoryToggledOff: opts.memoryToggledOff,
    bgIsolation: opts.bgIsolation,
    ackTimeoutMs: DEFAULT_WORKER_ACK_TIMEOUT_MS,
  })

  if (result.ok) {
    return { short: result.short, sessionId: result.sessionId }
  }

  throwSubmitDispatchError(result.error, {
    alive: result.alive,
    reason: result.reason,
    short: result.short,
    code:
      result.reason === 'short_alive'
        ? 'EALIVE'
        : result.reason === 'stale_short'
          ? 'ESTALE'
          : result.reason === 'ack_timeout'
            ? 'ETIMEOUT'
            : undefined,
  })
}

/**
 * Official 2.1.345 (#241) — resolve finished-agent warm retire grace window:
 * - Low memory: `RETIRE_GRACE_MS` (1 min)
 * - While AgentView is open: `RETIRE_GRACE_AGENTS_VIEW_MS` (4 hours)
 * - Otherwise: `RETIRE_GRACE_LONG_MS` (1 hour)
 */
export function resolveBgRetireGraceMs(opts: {
  isAgentsViewOpen: boolean
  lowMem: boolean
}): number {
  if (opts.lowMem) return RETIRE_GRACE_MS
  return opts.isAgentsViewOpen
    ? RETIRE_GRACE_AGENTS_VIEW_MS
    : RETIRE_GRACE_LONG_MS
}

export function getBgRetireHoldHours(isAgentsViewOpen: boolean): 1 | 4 {
  return isAgentsViewOpen ? 4 : 1
}

/**
 * Official 2.1.352 (#287): build the respawn `launch` spec for a background
 * session — including a background copy made with `claude --bg --resume <id>`
 * that is restarted before its first turn.
 *
 * When `storedResumeSessionId !== jobSessionId` and the copy's own transcript
 * has not materialized yet (`!ownCopyMaterialized`), launch with
 * `mode: 'resume', sessionId: storedResumeSessionId, fork: true` so the worker
 * passes `--session-id <jobSessionId> --fork-session --resume <storedResumeSessionId>`
 * instead of losing the source conversation or hijacking the original session.
 * Once the copy's own transcript has messages (`ownCopyMaterialized`), resume
 * `jobSessionId` directly without forking again.
 */
export function resolveBgCopyRespawnLaunch(params: {
  jobSessionId: string
  storedResumeSessionId: string | undefined
  ownCopyMaterialized: boolean
  existingLaunch?: DispatchRequest['launch']
  baseFlags: string[]
  shouldReplyOnResume: boolean
  promptArgs: string[]
}): NonNullable<DispatchRequest['launch']> {
  const isBgResumeCopy =
    params.storedResumeSessionId !== undefined &&
    params.storedResumeSessionId !== params.jobSessionId
  const flagArgs = params.shouldReplyOnResume
    ? [...params.baseFlags, '--reply-on-resume']
    : params.baseFlags

  if (isBgResumeCopy && !params.ownCopyMaterialized) {
    return {
      ...params.existingLaunch,
      mode: 'resume',
      sessionId: params.storedResumeSessionId,
      fork: true,
      flagArgs,
      args: params.promptArgs,
    }
  }
  if (isBgResumeCopy && params.ownCopyMaterialized) {
    return {
      ...params.existingLaunch,
      mode: 'resume',
      sessionId: params.jobSessionId,
      fork: false,
      flagArgs,
      args: params.promptArgs,
    }
  }
  return {
    ...params.existingLaunch,
    mode: 'resume',
    sessionId:
      params.existingLaunch?.sessionId ??
      params.storedResumeSessionId ??
      params.jobSessionId,
    flagArgs,
    args: params.promptArgs,
  }
}
